/**
 * What an upgrade of a NuGet package does to a .NET project, told by the C# compiler.
 *
 * `type-compile` compiles the project's source against the packages before and after
 * the upgrade: an error that only the new version gives is a break. `app-usage` looks
 * at the calls themselves: which exist, and which now reach another method although
 * nothing fails. `api-surface` compares what the package offers, and checks that every
 * other installed package still finds what it takes from it.
 *
 * Nothing is restored, built or run. What was not read, such as a Razor page, leaves
 * the answer `unknown`.
 */

import { basename, join, relative, sep } from "node:path";

import { unknown, type CheckContext } from "./checks.js";
import {
  checkDotnetLinks,
  compareDotnet,
  compareDotnetApi,
  usedAssemblies,
  type DotnetApi,
  type DotnetComparison,
  type DotnetFinding,
  type DotnetLinks,
} from "./dotnet-facts.js";
import { dotnetTarget, readDotnetProject, type DotnetProjectSettings } from "./dotnet-project.js";
import { prepareDotnetHelper } from "./dotnet-sdk.js";
import { gitRepoRoot, gitWorkingFiles } from "./git.js";
import type { HelperTool } from "./helper.js";
import type { PackageChange } from "./lockfile-diff.js";
import type { CheckFinding, CheckResult } from "../types.js";

/** What the project is compiled against for one of its target frameworks. */
export interface DotnetTargetPackages {
  /** As the lockfile writes it, such as `net8.0`. */
  readonly framework: string;
  /** The assemblies of the changed package. */
  readonly before: readonly string[];
  readonly after: readonly string[];
  /** The assemblies of every other package, as they are after the upgrade. */
  readonly others: readonly string[];
  /** Packages whose assemblies are not in `others`, each with the reason. */
  readonly missing: readonly string[];
}

/** The assemblies for every target framework in which the package changed, or why there are none. */
export type DotnetPackages =
  | {
      readonly ok: true;
      /** The project file the lockfile belongs to. */
      readonly project: string;
      readonly targets: readonly DotnetTargetPackages[];
      /**
       * A folder with the reference assemblies of a framework such as `Microsoft.NETCore.App`
       * for a target such as `net8.0`. NuGet has them as packages. Without it, those of the
       * SDK on this machine are used, which only fit one version of .NET.
       */
      readonly framework?: (name: string, target: string) => Promise<string | undefined>;
    }
  | { readonly ok: false; readonly reason: string };

/** Gets the assemblies without running or restoring anything. */
export type DotnetPackageSource = (
  change: PackageChange,
  context: CheckContext,
) => Promise<DotnetPackages>;

type Asked<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; reason: string };

/** The project's source compiled for one target framework, with what was not read. */
export interface DotnetCompiled {
  readonly facts: DotnetComparison;
  readonly settings: DotnetProjectSettings;
  readonly missing: readonly string[];
}

const SHOWN = 5;
const PLACES = 20;

const plural = (count: number, one: string, many = `${one}s`): string =>
  `${String(count)} ${count === 1 ? one : many}`;
const step = (change: PackageChange): string =>
  `${change.name} ${change.fromVersion ?? "?"} -> ${change.toVersion ?? "?"}`;

function shortList(items: readonly string[], separator = ", "): string {
  const rest = items.length - SHOWN;
  return items.slice(0, SHOWN).join(separator) + (rest > 0 ? ` and ${String(rest)} more` : "");
}

/** A target with the assemblies that a program really uses, some of which .NET itself brings. */
interface UsedTarget extends DotnetTargetPackages {
  /** Set when .NET's own copy is used before and after, so that the package plays no part. */
  readonly byFramework: boolean;
}

/** The three checks for one package. They share the helper and the compilation. */
export class DotnetChecks {
  private compiling: Promise<Asked<readonly DotnetCompiled[]>> | undefined;
  private preparing: Promise<Asked<HelperTool>> | undefined;
  private readonly cleanups: (() => void)[] = [];

  constructor(
    private readonly context: CheckContext,
    private readonly packages: DotnetPackages,
  ) {}

  async typeCompile(): Promise<CheckResult> {
    const compiled = await this.compiled();
    if (!compiled.ok) return unknown("type-compile", compiled.reason, [compiled.reason]);
    return compileResult(this.context.change, this.context.cwd, compiled.value);
  }

  async appUsage(): Promise<CheckResult> {
    const compiled = await this.compiled();
    if (!compiled.ok) return unknown("app-usage", compiled.reason, [compiled.reason]);
    return usageResult(this.context.change, this.context.cwd, compiled.value);
  }

  /** The least good answer among the target frameworks. */
  async apiSurface(): Promise<CheckResult> {
    const { packages } = this;
    if (!packages.ok) return unknown("api-surface", packages.reason, [packages.reason]);
    const tool = await this.tool();
    if (!tool.ok) return unknown("api-surface", tool.reason, [tool.reason]);
    const answers = new Map<string, CheckResult>();
    for (const target of packages.targets) {
      // Most packages have the same assembly for several frameworks.
      const key = JSON.stringify([target.before, target.after, target.others]);
      if (!answers.has(key)) answers.set(key, await this.targetApi(tool.value, target));
    }
    const results = [...answers.values()];
    return (
      results.find((one) => one.status === "fail") ??
      results.find((one) => one.status !== "pass") ??
      results[0] ??
      unknown("api-surface", "no target framework to compare", ["no target framework to compare"])
    );
  }

  /** Removes the compiled helper, unless the whole run shares it. */
  dispose(): void {
    for (const cleanup of this.cleanups.splice(0)) cleanup();
  }

  private async targetApi(tool: HelperTool, given: DotnetTargetPackages): Promise<CheckResult> {
    const { change, cwd } = this.context;
    const root = await gitRepoRoot(cwd);
    // Only for the frameworks it uses, so its files do not matter here.
    const project =
      this.packages.ok && root.ok
        ? readDotnetProject(this.packages.project, root.value, [], given.framework)
        : undefined;
    const names = project?.ok === true ? project.settings.frameworks : ["Microsoft.NETCore.App"];
    const frameworks = await this.frameworks(names, given.framework);
    const read = await used(tool, given, frameworks);
    if (!read.ok) return unknown("api-surface", read.reason, [read.reason]);
    const target = read.value;
    if (target.byFramework) {
      return {
        check: "api-surface",
        category: "compatibility",
        status: "pass",
        evidence: `${change.name} plays no part for ${target.framework}: .NET brings the same assembly in the same or a newer version, and uses that one`,
        findings: [],
      };
    }
    const versions = { before: target.before, after: target.after };
    const api = await compareDotnetApi(tool, {
      ...versions,
      with: target.others,
      frameworks,
    });
    if (!api.ok) return unknown("api-surface", api.reason, [api.reason]);
    let links: DotnetLinks = { checked: 0, notKnown: 0, missing: [] };
    if (target.others.length > 0) {
      const answer = await checkDotnetLinks(tool, { ...versions, users: target.others });
      if (!answer.ok) return unknown("api-surface", answer.reason, [answer.reason]);
      links = answer.facts;
    }
    return apiResult(change, api.facts, links, target.missing);
  }

  private async frameworks(names: readonly string[], target: string): Promise<string[]> {
    const { packages } = this;
    const folderOf = packages.ok ? packages.framework : undefined;
    const found: string[] = [];
    for (const name of names) found.push((await folderOf?.(name, target)) ?? name);
    return found;
  }

  private tool(): Promise<Asked<HelperTool>> {
    const { shared } = this.context;
    const prepare = async (): Promise<Asked<HelperTool>> => {
      const prepared = await prepareDotnetHelper();
      if (!prepared.ok) return prepared;
      if (shared === undefined) this.cleanups.push(prepared.value.dispose);
      else shared.whenDone(prepared.value.dispose);
      return { ok: true, value: prepared.value.tool };
    };
    return (this.preparing ??= shared === undefined ? prepare() : shared.once("dotnet", prepare));
  }

  private compiled(): Promise<Asked<readonly DotnetCompiled[]>> {
    return (this.compiling ??= this.compile());
  }

  private async compile(): Promise<Asked<readonly DotnetCompiled[]>> {
    const { packages } = this;
    if (!packages.ok) return packages;
    const root = await gitRepoRoot(this.context.cwd);
    const listed = root.ok ? await gitWorkingFiles(root.value) : root;
    if (!root.ok || !listed.ok) {
      return { ok: false, reason: "git could not list the project's files" };
    }
    const files = listed.value.map((file) => join(root.value, file));
    const compiled: DotnetCompiled[] = [];
    const reasons: string[] = [];
    for (const target of packages.targets) {
      const one = await this.compileTarget(packages.project, target, root.value, files);
      if (one.ok) compiled.push(one.value);
      else reasons.push(one.reason);
    }
    const [first, ...rest] = compiled;
    if (first === undefined) {
      return { ok: false, reason: [...new Set(reasons)].join("; ") || "nothing to compile" };
    }
    const notSeen = [...first.settings.notSeen, ...reasons];
    return { ok: true, value: [{ ...first, settings: { ...first.settings, notSeen } }, ...rest] };
  }

  private async compileTarget(
    project: string,
    target: DotnetTargetPackages,
    root: string,
    files: readonly string[],
  ): Promise<Asked<DotnetCompiled>> {
    const read = readDotnetProject(project, root, files, target.framework);
    if (!read.ok) return read;
    const { settings } = read;
    const tool = await this.tool();
    if (!tool.ok) return tool;
    const frameworks = await this.frameworks(settings.frameworks, target.framework);
    const effective = await used(tool.value, target, frameworks);
    if (!effective.ok) return effective;
    const { languageVersion } = settings;
    const answer = await compareDotnet(tool.value, {
      sources: settings.sources,
      before: [...target.before, ...target.others],
      after: [...target.after, ...target.others],
      changed: [...target.before, ...target.after].map((file) => basename(file, ".dll")),
      usings: settings.usings,
      defines: settings.defines,
      frameworks,
      ...(languageVersion === undefined ? {} : { languageVersion }),
      nullable: settings.nullable,
      unsafe: settings.unsafe,
    });
    if (!answer.ok) return answer;
    return { ok: true, value: { facts: answer.facts, settings, missing: target.missing } };
  }
}

/**
 * The assemblies a program uses for the changed package.
 *
 * .NET has its own copy of some packages and takes it unless the package's is newer. The
 * copies in the SDK belong to one version of .NET. For a project that targets another
 * one they do not tell which copy it takes.
 */
async function used(
  tool: HelperTool,
  target: DotnetTargetPackages,
  frameworks: readonly string[],
): Promise<Asked<UsedTarget>> {
  const sides: (readonly string[])[] = [];
  for (const packages of [target.before, target.after]) {
    const answer = await usedAssemblies(tool, { packages, frameworks });
    if (!answer.ok) return answer;
    const { files, shared, version } = answer.facts;
    const wanted = dotnetTarget(target.framework)?.version;
    if (
      shared.length > 0 &&
      version !== "" &&
      wanted !== undefined &&
      Math.trunc(wanted) !== parseInt(version, 10)
    ) {
      return {
        ok: false,
        reason: `.NET has its own copy of ${shared.join(", ")}, and whether ${target.framework} uses it is not known: this machine only has the assemblies of .NET ${version}`,
      };
    }
    sides.push(files);
  }
  const [before = [], after = []] = sides;
  const byFramework =
    before.length > 0 && before.join("\n") === after.join("\n") && before[0] !== target.before[0];
  return { ok: true, value: { ...target, before, after, byFramework } };
}

const placeOf =
  (cwd: string) =>
  ({ file, line }: { readonly file: string; readonly line: number }): string =>
    `${relative(cwd, file).split(sep).join("/")}:${String(line)}`;

const breakOf =
  (at: ReturnType<typeof placeOf>) =>
  (one: DotnetFinding): CheckFinding => ({
    status: "breaking",
    kind: one.code,
    message: one.message,
    locations: [at(one)],
    reasons: [],
  });

/** What was not read or not understood, so that nothing can be said about it. */
function gapsOf({ facts, settings, missing }: DotnetCompiled, cwd: string): CheckFinding[] {
  const at = placeOf(cwd);
  const findings: CheckFinding[] = settings.notSeen.map((message) => ({
    status: "unknown",
    kind: "source",
    message,
    locations: [],
    reasons: ["code that was not read can use the package too"],
  }));
  const errors = new Map<string, DotnetFinding[]>();
  for (const one of facts.notUnderstood) {
    const same = errors.get(one.message);
    if (same === undefined) errors.set(one.message, [one]);
    else same.push(one);
  }
  const why = [...settings.notUnderstood, ...missing];
  for (const [message, places] of errors) {
    findings.push({
      status: "unknown",
      kind: places[0]?.code ?? "",
      message: `does not compile with the old version either: ${message}`,
      locations: places.slice(0, PLACES).map(at),
      reasons:
        why.length > 0
          ? why
          : ["Flama runs no source generator and no build step, and this may need one"],
    });
  }
  return findings;
}

/** The same finding in two target frameworks is one. */
function unique(findings: readonly CheckFinding[]): CheckFinding[] {
  return [...new Map(findings.map((one) => [JSON.stringify(one), one])).values()];
}

const gaps = (compiled: readonly DotnetCompiled[], cwd: string): CheckFinding[] =>
  unique(compiled.flatMap((one) => gapsOf(one, cwd)));

function breaksOf(compiled: readonly DotnetCompiled[], cwd: string): CheckFinding[] {
  return unique(compiled.flatMap((one) => one.facts.breaks.map(breakOf(placeOf(cwd)))));
}

const filesOf = (compiled: readonly DotnetCompiled[]): number =>
  new Set(compiled.flatMap((one) => one.settings.sources)).size;

function openQuestions(
  check: "app-usage" | "type-compile",
  change: PackageChange,
  findings: readonly CheckFinding[],
): CheckResult {
  const open = findings.filter((one) => one.status === "unknown");
  return {
    ...unknown(
      check,
      `${step(change)}: no break found, but a part of the project could not be checked`,
      open
        .slice(0, SHOWN)
        .map(
          (one) => one.message + (one.locations[0] === undefined ? "" : ` (${one.locations[0]})`),
        ),
    ),
    findings,
  };
}

/** Whether the project still compiles. */
export function compileResult(
  change: PackageChange,
  cwd: string,
  compiled: readonly DotnetCompiled[],
): CheckResult {
  const breaks = breaksOf(compiled, cwd);
  const findings = [...breaks, ...gaps(compiled, cwd)];
  const base = { check: "type-compile", category: "compatibility", findings } as const;
  if (breaks.length > 0) {
    const shown = breaks.map((one) => `${one.message} (${one.locations.join()})`);
    return {
      ...base,
      status: "fail",
      evidence: `${step(change)} gives ${plural(breaks.length, "new compiler error")}: ${shortList(shown, "; ")}`,
    };
  }
  if (findings.length > 0) return openQuestions("type-compile", change, findings);
  return {
    ...base,
    status: "pass",
    evidence: `${plural(filesOf(compiled), "C# file")} compiled for ${compiled.map((one) => one.settings.targetFramework).join(", ")} against both versions, and no new error came up`,
  };
}

/** What the upgrade does to the places where the project uses the package. */
export function usageResult(
  change: PackageChange,
  cwd: string,
  compiled: readonly DotnetCompiled[],
): CheckResult {
  const at = placeOf(cwd);
  const breaks = breaksOf(compiled, cwd);
  const noted: CheckFinding[] = [];
  for (const one of compiled.flatMap((target) => target.facts.rebound)) {
    const message = {
      overload: `the call now goes to ${one.after}, and went to ${one.before}, which is still there`,
      replaced: `the call now goes to ${one.after}, because ${one.before} is gone`,
      default: `the call leaves out a value whose default changed: ${one.before} is now ${one.after}`,
    }[one.kind];
    noted.push({
      status: "information",
      kind: one.kind,
      message,
      locations: [at(one)],
      reasons: [],
    });
  }
  for (const one of compiled.flatMap((target) => target.facts.obsolete)) {
    noted.push({
      status: "information",
      kind: "deprecated",
      message: one.message,
      locations: [at(one)],
      reasons: [],
    });
  }
  const notes = unique(noted);
  const findings = [...breaks, ...gaps(compiled, cwd), ...notes];
  // Each target framework sees most of the same places, so the highest count is the honest one.
  const uses = Math.max(
    ...compiled.map(({ facts }) => facts.uses.reduce((sum, one) => sum + one.count, 0)),
  );
  const imported = uses > 0 || breaks.length > 0;
  const base = { check: "app-usage", category: "compatibility", findings, imported } as const;
  if (breaks.length > 0) {
    return {
      ...base,
      status: "fail",
      evidence: `${step(change)} breaks ${plural(breaks.length, "place")} in the project: ${shortList(breaks.flatMap((one) => one.locations))}`,
    };
  }
  if (findings.some((one) => one.status === "unknown")) {
    return { ...openQuestions("app-usage", change, findings), imported };
  }
  const other = notes.filter((one) => one.kind !== "deprecated").length;
  return {
    ...base,
    status: "pass",
    evidence: imported
      ? `${plural(uses, "use")} of ${change.name} in ${plural(filesOf(compiled), "C# file")}, and all of them still fit` +
        (other > 0 ? `; ${plural(other, "call")} may do something else now` : "")
      : `none of the project's ${plural(filesOf(compiled), "C# file")} uses ${change.name}`,
  };
}

/** What the package stopped offering, and whether another installed package needs it. */
export function apiResult(
  change: PackageChange,
  api: DotnetApi,
  links: DotnetLinks,
  missing: readonly string[],
): CheckResult {
  const base = { check: "api-surface", category: "compatibility" } as const;
  if (links.missing.length > 0) {
    const findings = links.missing.map((one): CheckFinding => {
      const what = one.member === null ? one.type : `${one.type}.${one.member}`;
      return {
        status: "breaking",
        kind: one.typeGone ? "type" : "member",
        message: `${one.user} needs ${what}, which is gone`,
        locations: [],
        reasons: ["the program stops when it gets there; no build shows it"],
      };
    });
    const users = [...new Set(links.missing.map((one) => one.user))];
    return {
      ...base,
      status: "fail",
      findings,
      evidence: `${step(change)} removes ${plural(findings.length, "type or member", "types and members")} that ${shortList(users)} still ${users.length === 1 ? "needs" : "need"}: ${shortList(findings.map((one) => one.message))}`,
    };
  }
  const gone = api.changes.length;
  const reasons = [
    ...missing,
    ...(links.notKnown > 0
      ? [`${plural(links.notKnown, "link")} between packages could not be followed`]
      : []),
  ];
  if (reasons.length > 0) {
    return {
      ...unknown(
        "api-surface",
        `${step(change)}: whether other installed packages still fit is not known`,
        reasons,
      ),
      ...(gone > 0 ? { knownBreak: true } : {}),
    };
  }
  return {
    ...base,
    status: "pass",
    findings: [],
    evidence:
      gone === 0
        ? `${step(change)} still offers all ${plural(api.before, "public type or member", "public types and members")}`
        : `${step(change)} removes or changes ${plural(gone, "public type or member", "public types and members")}, and no other installed package uses them (${plural(links.checked, "link")} followed)`,
  };
}
