import { readFileSync } from "node:fs";
import { join } from "node:path";

import { readAppImports, scanAppUsage, type AppImports, type UsageScan } from "./app-usage.js";
import type { CheckContext } from "./checks.js";
import { isPresenceChange, unversionedChange, unknown } from "./checks.js";
import { gitWorkingFiles } from "./git.js";
import type { PackageChange } from "./lockfile-diff.js";
import { isPrivateCopy } from "./lockfile-snapshot.js";
import { assessRemoval } from "./presence.js";
import {
  commandRun,
  mentionInFiles,
  mentionOutsideImports,
  settleBlindSpots,
} from "./api-usage.js";
import { assessCompatibility, type AppContext, type CompatFinding } from "./compat-assessment.js";
import {
  comparePackageFacts,
  packageFacts,
  parseManifest,
  type PackageFacts,
} from "./package-facts.js";
import { releasePackage, resolvePackage, type PackageResolution } from "./package-source.js";
import type { SharedWork } from "./shared-work.js";
import { readTsAppImports, scanTsAppUsage, type TsAppImports } from "./ts-app-usage.js";
import { loadTsProject } from "./ts-project.js";
import { usageAliasesFor } from "./type-only-package.js";
import { typecheckApp, type UsageTypecheck } from "./usage-typecheck.js";
import { settledTypeCompileComparison } from "./type-compile-cache.js";
import type { CheckFinding, CheckResult } from "../types.js";

/**
 * Whether the whole-app compile comparison found no new error for this app.
 *
 * `undefined` when the compile check has not run for this app yet, so that the
 * compatibility check keeps deciding on its own instead of reading silence as a
 * clean compile. A comparison that left a project unchecked is not one either:
 * the break this check found may be in the part that was never read.
 */
function wholeAppSeesNoNewError(cwd: string): boolean {
  const comparison = settledTypeCompileComparison(cwd);
  return (
    comparison?.status === "compared" &&
    comparison.diff !== undefined &&
    comparison.diff.newErrors.length === 0 &&
    comparison.unread.length === 0
  );
}

/**
 * The `app-usage` check: what a package change does to the *application*.
 *
 * It lives apart from the check registry in `checks.ts` because it is the only
 * check that reads the application's own source and typechecks it; the registry
 * file holds the shared interface, the timeouts and the guards both
 * compatibility checks use.
 */

/**
 * How long the two compiler runs of the app-usage check may take together.
 *
 * Typechecking an application twice is the slowest thing `check` does, and it
 * gets less of the per-check budget than the whole check has: the manifest
 * comparison, the import scan and the release of downloaded tarballs still have
 * to finish and be reported.
 */
const APP_USAGE_TYPECHECK_TIMEOUT_MS = 120_000;

/** How long downloading either version of the package may take. */
const SOURCE_TIMEOUT_MS = 180_000;

/** The `package.json` fields the app's own use of a package is read against. */
const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
];

function isManifestRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * What the app declares about itself.
 *
 * `engines.node` is the range of Node versions it supports, and the declared
 * ranges are what a new peer requirement has to be compared against. Both are
 * `undefined` rather than assumed when the app does not declare them.
 */
function appContextOf(cwd: string): { context: AppContext | undefined; reason: string } {
  let text: string;
  try {
    text = readFileSync(join(cwd, "package.json"), "utf8");
  } catch (error) {
    return {
      context: undefined,
      reason: `${join(cwd, "package.json")} could not be read (${error instanceof Error ? error.message : String(error)}), so the app's declared Node and dependency ranges are unknown`,
    };
  }
  const manifest = parseManifest(text);
  if (!isManifestRecord(manifest)) {
    return {
      context: undefined,
      reason: `the app's package.json is not a JSON object, so its declared Node and dependency ranges are unknown`,
    };
  }
  const engines = isManifestRecord(manifest["engines"]) ? manifest["engines"] : undefined;
  const enginesNode = typeof engines?.["node"] === "string" ? engines["node"] : undefined;
  const declaredRanges: Record<string, string> = {};
  for (const field of DEPENDENCY_FIELDS) {
    const declared = manifest[field];
    if (!isManifestRecord(declared)) {
      continue;
    }
    for (const [name, range] of Object.entries(declared)) {
      if (typeof range === "string" && declaredRanges[name] === undefined) {
        declaredRanges[name] = range;
      }
    }
  }
  return { context: { enginesNode, declaredRanges }, reason: "" };
}

/** Reads a manifest from disk, or `undefined` when it cannot be read or parsed. */
function factsFromDisk(packageDir: string, name: string): PackageFacts | undefined {
  try {
    return packageFacts(
      parseManifest(readFileSync(join(packageDir, "package.json"), "utf8")),
      name,
    );
  } catch {
    return undefined;
  }
}

/** Turns assessment findings into the check result's finding list. */
function toCheckFindings(findings: readonly CompatFinding[]): CheckFinding[] {
  return findings.map((finding) => ({
    status: finding.status,
    kind: finding.kind,
    message: finding.message,
    locations: finding.locations.map((usage) => `${usage.file}:${String(usage.line)}`),
    reasons: [...finding.reasons],
  }));
}

/**
 * The names an import of this package change is written under.
 *
 * The lockfile alias covers a renamed dependency. It does not cover a
 * `@types/*` package, which the app never imports by name: `@types/express`
 * declares `express`, and a scan that only knew the lockfile alias would report
 * "the app does not use this package" for a real import.
 */
export function namesToScan(name: string, alias: string | undefined): string[] {
  const names = new Set<string>();
  if (alias !== undefined) {
    names.add(alias);
  }
  for (const linked of usageAliasesFor(name)) {
    names.add(linked);
  }
  return [...names];
}

/** Every import the app writes, read the way its kind of project needs. */
function readImportsOf(cwd: string): TsAppImports | AppImports {
  const project = loadTsProject(cwd);
  return project.isTypeScript ? readTsAppImports(project) : readAppImports(cwd);
}

/**
 * Where the app imports the changed package, and what it takes there.
 *
 * A TypeScript app answers that question better than a text scan can: it has a
 * `tsconfig.json` saying which files are its source and which shortcuts its
 * imports take, so the files come from the app's own project and every specifier
 * is resolved the way the compiler resolves it (`@/lib` is a file, not a
 * package). A JavaScript app has neither, and the general scan is the honest
 * answer there.
 */
export async function scanAppUsageForApp(
  cwd: string,
  name: string,
  alias: string | undefined,
  shared?: SharedWork,
): Promise<UsageScan> {
  // Every package asks about the same files, so they are read once for a run.
  const read = async (): Promise<ReturnType<typeof readImportsOf>> => readImportsOf(cwd);
  const app = await (shared?.once("app-imports", read) ?? read());
  const names = namesToScan(name, alias);
  const options = {
    root: cwd,
    packageName: name,
    ...(names.length === 0 ? {} : { aliases: names }),
  };
  const scan = await ("project" in app
    ? scanTsAppUsage({ ...options, imports: app })
    : scanAppUsage(options, app));
  if (scan.status === "determined") return scan;
  const files = await gitWorkingFiles(cwd);
  return settleBlindSpots({
    cwd,
    packageName: name,
    names,
    files: files.ok ? files.value : undefined,
    scan,
  });
}

/** The project's use of one changed instance: none, when it cannot import that copy. */
export async function scanAppUsageForChange(
  cwd: string,
  change: PackageChange,
  shared?: SharedWork,
): Promise<UsageScan> {
  return isPrivateCopy(change.lockfilePath)
    ? { status: "determined", imports: [], filesRead: 0, reasons: [] }
    : scanAppUsageForApp(cwd, change.name, change.alias, shared);
}

/** The answer when a command went away that the project still runs. */
async function lostCommandResult({ change, cwd }: CheckContext): Promise<CheckResult | undefined> {
  const lost = change.lostCommands ?? [];
  if (lost.length === 0) return undefined;
  const files = await gitWorkingFiles(cwd);
  const run = files.ok ? commandRun(cwd, files.value, lost) : undefined;
  if (run === undefined) return undefined;
  const gone =
    change.toVersion === undefined
      ? `${change.name} is no longer installed`
      : `${change.name} ${change.toVersion} has no \`${run.command}\` command any more`;
  // A script of the project's own dependency has nowhere else to get it from. Any
  // other use may mean a program of the machine that happens to share the name.
  const certain = run.script && change.scope === "direct";
  const evidence = `${gone}, and ${run.place} runs \`${run.command}\``;
  return certain
    ? { check: "app-usage", category: "compatibility", status: "fail", evidence, findings: [] }
    : unknown("app-usage", evidence, [evidence]);
}

/** Where the project names a package that none of its files import. */
async function namedElsewhere(
  { change, cwd }: CheckContext,
  scan: UsageScan,
): Promise<string | undefined> {
  if (isPrivateCopy(change.lockfilePath)) return undefined;
  const files = await gitWorkingFiles(cwd);
  // A plugin another package brought in is that package's to load.
  const find = change.scope === "direct" ? mentionOutsideImports : mentionInFiles;
  return find({
    cwd,
    packageName: change.name,
    names: namesToScan(change.name, change.alias),
    files: files.ok ? files.value : undefined,
    scan,
    commands: change.commands,
  });
}

/** The answer for a package that was added or removed. */
async function presenceResult({ change, cwd, shared }: CheckContext): Promise<CheckResult> {
  const scan = await scanAppUsageForChange(cwd, change, shared);
  const imported = scan.imports.length > 0 || scan.status !== "determined";
  const answer = (status: "pass" | "fail", evidence: string): CheckResult => ({
    check: "app-usage",
    category: "compatibility",
    status,
    evidence,
    findings: [],
    imported,
  });
  if (change.kind === "added") {
    return answer("pass", `${change.name} is new here, so no use of it can have broken`);
  }
  const files = await gitWorkingFiles(cwd);
  const { status, detail } = assessRemoval({
    cwd,
    packageName: change.name,
    names: namesToScan(change.name, change.alias),
    lockfilePath: change.lockfilePath,
    scan,
    files: files.ok ? files.value : undefined,
  });
  return status === "unknown" ? unknown("app-usage", detail, [detail]) : answer(status, detail);
}

/**
 * Compares what a package change does to the *application*, not to its exports.
 *
 * The `api-surface` check reads the package's own API. This one reads the app:
 * which of ESM/CJS, `exports` subpaths, entry points, `engines` and peer
 * dependencies moved between the two versions, where the app imports the
 * package and which exports it takes, whether the two Node ranges overlap, and
 * what the app's compiler says when the new version is installed.
 *
 * The verdict rule is the repository's: breakage in something the app uses is a
 * `fail`, breakage in something the app provably does not use is shown as
 * information on a passing check, and usage that cannot be determined makes the
 * whole check `unknown`. Every finding names the app files and lines involved.
 */
export async function runAppUsageCheck(context: CheckContext): Promise<CheckResult> {
  const { change, cwd, log, registryUrl, cacheDir, shared } = context;

  const lost = await lostCommandResult(context);
  if (lost !== undefined) return lost;
  if (isPresenceChange(change)) {
    return presenceResult(context);
  }
  const guard = unversionedChange("app-usage", change);
  if (guard !== undefined) {
    return guard;
  }
  const fromVersion = change.fromVersion;
  const toVersion = change.toVersion;
  if (fromVersion === undefined || toVersion === undefined) {
    // Unreachable after the guard above; the compiler cannot know that.
    return unknown("app-usage", `${change.name} has no version pair to compare`, [
      "the guard that guarantees both versions did not hold",
    ]);
  }

  const app = appContextOf(cwd);
  if (app.context === undefined) {
    return unknown("app-usage", `the app's own manifest could not be read`, [app.reason]);
  }

  const scan = await scanAppUsageForChange(cwd, change, shared);
  log(
    `read ${String(scan.filesRead)} source file(s) and found ${String(scan.imports.length)} import(s) of ${change.name}`,
  );

  const sourceOptions = {
    cwd,
    timeoutMs: SOURCE_TIMEOUT_MS,
    onWarning: (message: string) => log(message),
    offline: process.env["FLAMA_OFFLINE"] !== undefined,
    ...(registryUrl === undefined ? {} : { registryUrl }),
    ...(cacheDir === undefined ? {} : { cacheDir }),
  };

  let base: PackageResolution | undefined;
  let target: PackageResolution | undefined;
  try {
    base = await resolvePackage(change.name, fromVersion, "current", sourceOptions);
    target = await resolvePackage(change.name, toVersion, "target", sourceOptions);

    const from = factsFromDisk(base.packageDir, change.name);
    const to = factsFromDisk(target.packageDir, change.name);
    if (from === undefined || to === undefined) {
      const missing = from === undefined ? fromVersion : toVersion;
      return unknown(
        "app-usage",
        `${change.name} ${missing} has no readable package.json, so its manifests could not be compared`,
        [`node_modules/${change.name}/package.json of version ${missing} could not be read`],
      );
    }

    // A project that does not import the package has no use of it to check here.
    // The type-compile check covers what reaches it through other packages.
    const imported = scan.imports.length > 0 || scan.status !== "determined";
    const typecheck: UsageTypecheck = !imported
      ? { status: "not-applicable", newErrors: [], totals: { base: 0, target: 0 }, reasons: [] }
      : await typecheckApp({
          appDir: cwd,
          packages: [
            { name: change.name, version: fromVersion, packageDir: base.packageDir },
            { name: change.name, version: toVersion, packageDir: target.packageDir },
          ],
          timeoutMs: APP_USAGE_TYPECHECK_TIMEOUT_MS,
          // Progress goes to `log` like every other progress message here; `verbose`
          // adds detail, it does not silence the steps that ran.
          log,
        });

    const assessment = assessCompatibility({
      packageName: change.name,
      from,
      to,
      differences: comparePackageFacts(from, to),
      scan,
      typecheck,
      // A private copy gets its peers next to it, not the versions the app declares.
      app: isPrivateCopy(change.lockfilePath)
        ? { ...app.context, declaredRanges: {} }
        : app.context,
      // The compile check over the app's real project, when it has
      // run for this pull request already. Its "no new error" is what lets an
      // error this isolated typecheck invented be shown as information instead of
      // a break. `undefined` when it has not run, which changes nothing.
      wholeAppSeesNoNewError: wholeAppSeesNoNewError(cwd),
    });

    const findings = toCheckFindings(assessment.findings);
    const breaking = findings.filter((finding) => finding.status === "breaking");
    const unknownFindings = findings.filter((finding) => finding.status === "unknown");
    const summary = `${change.name} ${fromVersion} -> ${toVersion}`;
    // The usage lines are part of the evidence, not a detail: "the new version
    // breaks how the app uses it" only means something next to where the app
    // imports it and what it takes.
    const usage = assessment.usageLines.join("; ");
    // A typecheck that did not run must not read as "typechecked and clean".
    // A JS-only app legitimately passes on the manifest half alone, and the
    // evidence has to say which half ran.
    const typecheckNote =
      typecheck.status === "compared" || !imported
        ? ""
        : ` The typecheck of the app did not run (${typecheck.status}${
            typecheck.reasons.length > 0 ? `: ${typecheck.reasons.join("; ")}` : ""
          }), so only the manifest comparison was checked.`;
    const evidence =
      breaking.length > 0
        ? `${summary} breaks how the app uses it: ${breaking.map((finding) => finding.message).join("; ")}. ${usage}.${typecheckNote}`
        : unknownFindings.length > 0
          ? `${summary}: what the app uses could not be fully decided - ${unknownFindings.map((finding) => finding.message).join("; ")}. ${usage}.${typecheckNote}`
          : `${summary} changes nothing about how the app uses it. ${usage}.${typecheckNote}`;

    const reasons = unknownFindings.flatMap((finding) => finding.reasons);
    const named = imported ? undefined : await namedElsewhere(context, scan);

    return {
      check: "app-usage",
      category: "compatibility",
      status: assessment.status,
      evidence,
      findings,
      imported,
      ...(named === undefined ? {} : { named }),
      ...(reasons.length > 0 ? { reasons } : {}),
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return unknown(
      "app-usage",
      `how the app uses ${change.name} could not be compared: ${detail}`,
      [detail],
    );
  } finally {
    releasePackage(base);
    releasePackage(target);
  }
}
