/**
 * Typechecking the app against an old and a new package version.
 *
 * Reading two `package.json` files cannot say whether the app still compiles,
 * and a diff of exported signatures cannot say it either: TypeScript is the
 * only thing that resolves the app's imports against the package's real
 * declarations. This module runs the app's own typecheck twice — once with the
 * old version installed, once with the new — and reports only the errors the
 * second run adds. Pre-existing errors are the app's business, not the upgrade's.
 *
 * The two runs happen in throwaway directories under the OS temp directory, so
 * the working tree is never touched and the installed dependency tree is left
 * exactly as it was. The app's own sources are copied (so the compiler reports
 * paths inside the overlay, which is what makes findings point at real files),
 * while `node_modules` is *not* copied: each installed entry is symlinked and
 * only the package under test is replaced by a real copy of that candidate's
 * own directory. That keeps pnpm and yarn layouts working, keeps a 400 MB
 * `node_modules` out of `/tmp`, and costs a few dozen symlinks instead.
 *
 * Substituting the package under test is the whole point: a run whose
 * `node_modules` still holds the installed version would typecheck the old
 * declarations twice and report an empty difference as a pass. {@link
 * assertSubstituted} checks the overlay afterwards rather than trusting that
 * every layout was thought of.
 *
 * A run that cannot be carried out is reported, not skipped: no TypeScript in
 * the app, no `tsconfig.json`, no installed dependencies, a dependency tree out
 * of step with the lockfile, a compiler that will not start, or a run that
 * times out all come back as {@link UsageTypecheck.status} `inconclusive` with
 * a reason. `tsc` writing to stdout and exiting non-zero because the app does
 * not typecheck is the normal case here, not a failure.
 */

import { spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";

import { loadTsProject } from "./ts-project.js";

/** One diagnostic the compiler produced. */
export interface TypecheckDiagnostic {
  /** TypeScript error code without the `TS` prefix, e.g. `2305`. */
  readonly code: string;
  /** Full message, without the file prefix. */
  readonly message: string;
  /** Path relative to the app root, with `/` separators. */
  readonly file: string;
  /** 1-based line, or `undefined` when the compiler did not say. */
  readonly line: number | undefined;
}

/** One package the two runs differ over. */
export interface TypecheckPackage {
  readonly name: string;
  readonly version: string;
  /** Directory holding that version's package contents. */
  readonly packageDir: string;
}

/** The outcome of typechecking the app against both versions. */
export interface UsageTypecheck {
  /**
   * - `compared` — both runs completed and the difference is meaningful;
   * - `not-applicable` — the app is not a TypeScript app, so nothing to prove;
   * - `inconclusive` — a run could not be completed.
   */
  readonly status: "compared" | "not-applicable" | "inconclusive";
  /** Errors present in the new-version run that the old-version run did not have. */
  readonly newErrors: readonly TypecheckDiagnostic[];
  /** How many errors each run produced. */
  readonly totals: { readonly base: number; readonly target: number };
  readonly reasons: readonly string[];
}

/** Options for {@link typecheckApp}. */
export interface UsageTypecheckOptions {
  /** App root, the directory holding `tsconfig.json` and `node_modules`. */
  readonly appDir: string;
  /** The package in both versions. */
  readonly packages: readonly [TypecheckPackage, TypecheckPackage];
  /** Wall-clock budget for both compiler runs together. */
  readonly timeoutMs: number;
  readonly log?: (message: string) => void;
}

/** `path(line,col): error TS1234: message` */
const DIAGNOSTIC =
  /^(?<path>[^(]+)\((?<line>\d+),(?<column>\d+)\): (?:error|warning) TS(?<code>\d+): (?<message>.*)$/;

function toRelative(appDir: string, file: string): string {
  // tsc prints paths relative to its working directory, so a printed path is
  // resolved against the overlay before being made relative to the app root.
  return relative(appDir, resolve(appDir, file)).split(sep).join("/");
}

/** Key used to tell two diagnostics apart across runs. */
function diagnosticKey(diagnostic: TypecheckDiagnostic): string {
  return `${diagnostic.file}:${diagnostic.code}:${diagnostic.message}`;
}

function parseDiagnostics(text: string, appDir: string): TypecheckDiagnostic[] {
  const out: TypecheckDiagnostic[] = [];
  for (const raw of text.split("\n")) {
    const match = DIAGNOSTIC.exec(raw.trim());
    if (match === null || match.groups === undefined) {
      continue;
    }
    const line = Number(match.groups["line"]);
    out.push({
      code: match.groups["code"] ?? "",
      // Each version has a copy of its own, and its path would make every error new.
      message: (match.groups["message"] ?? "").replaceAll(`${appDir}${sep}`, ""),
      file: toRelative(appDir, match.groups["path"] ?? ""),
      line: Number.isFinite(line) && line > 0 ? line : undefined,
    });
  }
  return out;
}

/**
 * The configs `tsc` has to be started with to see all of the app.
 *
 * The root config of a Vite project is `{ "files": [], "references": [...] }`:
 * `tsc --noEmit` there reads no file and finds no error, whatever the upgrade
 * broke. So each linked project that has files gets a run of its own.
 *
 * `undefined` stands for the app's own config, as `tsc` finds it.
 */
function configsToRun(appDir: string): {
  readonly configs: readonly (string | undefined)[];
  readonly unread: string | undefined;
} {
  const project = loadTsProject(appDir);
  const [own, ...linked] = project.projects;
  if (linked.length === 0 && !project.problems.some((one) => one.kind === "project-references")) {
    return { configs: [undefined], unread: undefined };
  }
  const unread = project.problems.find(
    (found) => found.file !== "." && found.kind !== "file-syntax-error",
  );
  const hasFiles = (unit: typeof own): boolean => unit?.files.some((f) => f.included) ?? false;
  const configs = [
    ...(hasFiles(own) ? [undefined] : []),
    ...linked.filter(hasFiles).map((unit) => relative(project.root, unit.configPath)),
  ];
  if (unread !== undefined) return { configs, unread: `${unread.file}: ${unread.reason}` };
  return {
    configs,
    unread:
      configs.length === 0
        ? "no project that tsconfig.json links to holds a source file"
        : undefined,
  };
}

/**
 * What `tsc` says when a project needs the built output of another one. The
 * imports from there then have no types, and a break behind them stays unseen.
 */
const NEEDS_BUILD: ReadonlySet<string> = new Set(["6305", "6306", "6310"]);

/** Runs `tsc --noEmit` and collects stdout and stderr. */
function runTsc(
  tsc: string,
  appDir: string,
  config: string | undefined,
  timeoutMs: number,
): Promise<{ text: string; timedOut: boolean; crashed: boolean }> {
  return new Promise((resolveRun) => {
    const child = spawn(
      process.execPath,
      [
        tsc,
        "--noEmit",
        "--pretty",
        "false",
        ...(config === undefined ? [] : ["--project", config]),
      ],
      {
        cwd: appDir,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let text = "";
    let timedOut = false;
    let crashed = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      text += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      text += chunk;
    });
    child.on("error", () => {
      crashed = true;
    });
    child.on("close", () => {
      clearTimeout(timer);
      resolveRun({ text, timedOut, crashed });
    });
  });
}

/**
 * Directories never copied into an overlay.
 *
 * `node_modules` gets the symlink treatment instead (see {@link linkEntries}),
 * and `.git` is not part of any TypeScript program.
 */
const NOT_COPIED = new Set(["node_modules", ".git"]);

/** Copies the app tree, skipping what the overlay must not contain. */
function copyAppTree(appDir: string, destination: string): void {
  cpSync(appDir, destination, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (source) => source === appDir || !NOT_COPIED.has(basename(source)),
  });
}

/**
 * Recreates a `node_modules` tree with every entry symlinked except the one
 * under test.
 *
 * Three things need care.
 * - A scoped package `@scope/name` lives in a directory that also holds other
 *   packages, so the scope directory is created for real and its members are
 *   linked one by one — including the one under test.
 * - The package under test is never symlinked, in either case. A symlink would
 *   keep pointing at the version the app installed, and the two runs would then
 *   be the same run twice: an empty difference, reported as a pass.
 * - Nothing is ever written through a symlink. Under pnpm, `node_modules/name`
 *   is a link into the store, so copying into the linked directory would land
 *   in the store and rewrite a package the app really depends on. The installed
 *   entry is therefore left unlinked and the candidate copied in its place.
 */
export function linkEntries(
  sourceDir: string,
  destinationDir: string,
  candidate: TypecheckPackage,
): void {
  mkdirSync(destinationDir, { recursive: true });
  const separator = candidate.name.indexOf("/");
  const scope = separator === -1 ? undefined : candidate.name.slice(0, separator);
  const member = separator === -1 ? undefined : candidate.name.slice(separator + 1);
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const source = join(sourceDir, entry.name);
    const destination = join(destinationDir, entry.name);
    if (member === undefined && entry.name === candidate.name) {
      installCandidate(destination, candidate);
      continue;
    }
    if (scope !== undefined && entry.name === scope) {
      // The scope directory is read through if it is itself a link, so its
      // members are linked from where they really live.
      mkdirSync(destination, { recursive: true });
      for (const sub of readdirSync(source, { withFileTypes: true })) {
        const subSource = join(source, sub.name);
        const subDestination = join(destination, sub.name);
        if (sub.name === member) {
          installCandidate(subDestination, candidate);
          continue;
        }
        symlinkSync(subSource, subDestination, sub.isDirectory() ? "dir" : "file");
      }
      continue;
    }
    symlinkSync(source, destination, entry.isDirectory() ? "dir" : "file");
  }
}

/**
 * Puts one candidate version where the app's installed copy would have been.
 *
 * Throws when the candidate holds no `package.json`: a fetch that came back
 * empty must not turn into "no new errors", which reads as a pass.
 *
 * The copy is dereferenced: the directory a candidate lives in may itself be a
 * link — an app installed with pnpm, or one whose dependency is linked for
 * development, has `node_modules/name` pointing somewhere else — and reading
 * through that link is fine. Only *writing* through it is not, which is why the
 * candidate is copied out into a directory of the overlay's own.
 */
export function installCandidate(destination: string, candidate: TypecheckPackage): void {
  const manifest = join(candidate.packageDir, "package.json");
  if (!existsSync(manifest)) {
    throw new Error(
      `${candidate.name} ${candidate.version} was fetched to ${candidate.packageDir}, which holds no package.json`,
    );
  }
  mkdirSync(destination, { recursive: true });
  cpSync(candidate.packageDir, destination, { recursive: true, dereference: true });
}

/** The `version` in a `package.json`, or `undefined` when unreadable. */
function readVersion(packageJson: string): string | undefined {
  try {
    return readManifestVersion(readFileSync(packageJson, "utf8"));
  } catch {
    return undefined;
  }
}

function readManifestVersion(contents: string): string | undefined {
  const parsed: unknown = JSON.parse(contents);
  if (typeof parsed !== "object" || parsed === null || !("version" in parsed)) {
    return undefined;
  }
  const version: unknown = (parsed as { version: unknown }).version;
  return typeof version === "string" ? version : undefined;
}

/** The version installed in the app, or `undefined` when it is not installed. */
function installedVersion(appDir: string, name: string): string | undefined {
  return readVersion(join(appDir, "node_modules", ...name.split("/"), "package.json"));
}

/**
 * Confirms the overlay really holds the version under test.
 *
 * A layout not thought of here — a package hoisted into a nested
 * `node_modules`, say — would leave the app's own installation linked, and the
 * two runs would then compare a version with itself. Refusing is the only
 * honest answer; an empty difference is not one.
 */
function assertSubstituted(overlay: string, candidate: TypecheckPackage): string | undefined {
  const expected = readVersion(join(candidate.packageDir, "package.json"));
  const installed = installedVersion(overlay, candidate.name);
  if (installed === undefined || installed !== expected) {
    return `node_modules/${candidate.name} in the overlay holds ${installed ?? "no package.json"}, not the ${expected ?? "unreadable"} version under test`;
  }
  return undefined;
}

function inconclusive(...reasons: readonly string[]): UsageTypecheck {
  return { status: "inconclusive", newErrors: [], totals: { base: 0, target: 0 }, reasons };
}

/**
 * Typechecks the app against both versions of a package.
 *
 * @param options - App root, the two package copies and a time budget.
 */
export async function typecheckApp(options: UsageTypecheckOptions): Promise<UsageTypecheck> {
  const { appDir, packages } = options;
  const [base, target] = packages;
  if (!existsSync(join(appDir, "tsconfig.json"))) {
    return {
      status: "not-applicable",
      newErrors: [],
      totals: { base: 0, target: 0 },
      reasons: ["the app has no tsconfig.json, so there is no TypeScript program to compare"],
    };
  }
  if (!existsSync(join(appDir, "node_modules"))) {
    return inconclusive(
      "the app has no node_modules, so neither version could be typechecked against it",
    );
  }
  const tsc = join(appDir, "node_modules", "typescript", "bin", "tsc");
  if (!existsSync(tsc)) {
    return inconclusive(
      "the app does not have typescript installed, so the app could not be typechecked",
    );
  }
  const installed = installedVersion(appDir, base.name);
  if (installed === undefined) {
    return inconclusive(
      `${base.name} is not installed in the app's node_modules, so the old version could not be typechecked against the app`,
    );
  }
  // Both runs put their own copy in place, so either side of the upgrade may be
  // installed: a pull request's own install holds the new version.
  if (installed !== base.version && installed !== target.version) {
    return inconclusive(
      `node_modules holds ${base.name} ${installed}, which is neither ${base.version} nor ${target.version}, so the app's other dependencies are not the ones this upgrade was resolved with`,
    );
  }

  const toRun = configsToRun(appDir);
  let unread = toRun.unread;

  const overlayRoot = mkdtempSync(join(tmpdir(), "flama-typecheck-"));
  const appNodeModules = join(appDir, "node_modules");
  const results: TypecheckDiagnostic[][] = [];
  try {
    for (const candidate of [base, target]) {
      const appCopy = join(overlayRoot, candidate.version);
      copyAppTree(appDir, appCopy);
      linkEntries(appNodeModules, join(appCopy, "node_modules"), candidate);
      const notSubstituted = assertSubstituted(appCopy, candidate);
      if (notSubstituted !== undefined) {
        return inconclusive(
          `the overlay of the app's dependencies could not be built (${notSubstituted}), so neither version was typechecked against it`,
        );
      }
      const found: TypecheckDiagnostic[] = [];
      for (const config of toRun.configs) {
        const run = await runTsc(tsc, appCopy, config, options.timeoutMs);
        if (run.timedOut) {
          return inconclusive(
            `the typecheck against ${candidate.name} ${candidate.version} timed out`,
          );
        }
        if (run.crashed) {
          return inconclusive(
            `the typecheck against ${candidate.name} ${candidate.version} could not be started`,
          );
        }
        const errors = parseDiagnostics(run.text, appCopy);
        const others = errors.filter((error) => !NEEDS_BUILD.has(error.code));
        if (others.length < errors.length) {
          unread ??= `${config ?? "tsconfig.json"} uses another project that has to be built first`;
        }
        found.push(...others);
      }
      options.log?.(`typechecked the app against ${candidate.name} ${candidate.version}`);
      // Two projects can hold the same file, and that is still one error.
      results.push([
        ...new Map(found.map((one) => [`${diagnosticKey(one)}:${String(one.line)}`, one])).values(),
      ]);
    }
  } catch (error) {
    // Building the overlay failed: nothing was compared, and that is said.
    return inconclusive(
      `the overlay of the app's dependencies could not be built (${error instanceof Error ? error.message : String(error)}), so neither version was typechecked against it`,
    );
  } finally {
    rmSync(overlayRoot, { recursive: true, force: true });
  }

  const [baseDiagnostics, targetDiagnostics] = results as [
    TypecheckDiagnostic[],
    TypecheckDiagnostic[],
  ];
  const known = new Set(baseDiagnostics.map(diagnosticKey));
  const newErrors = targetDiagnostics.filter((diagnostic) => !known.has(diagnosticKey(diagnostic)));
  for (const diagnostic of newErrors) {
    const where = `${diagnostic.file}${diagnostic.line === undefined ? "" : `:${String(diagnostic.line)}`}`;
    options.log?.(
      `new type error after ${base.name} ${base.version} -> ${target.name} ${target.version}: ${where}: TS${diagnostic.code} ${diagnostic.message}`,
    );
  }
  // An error that was found counts, whatever else could not be read. Finding none
  // says nothing about a project that nobody looked at.
  if (newErrors.length === 0 && unread !== undefined) {
    return inconclusive(
      `the projects that tsconfig.json links to could not all be typechecked: ${unread}`,
    );
  }
  return {
    status: "compared",
    newErrors,
    totals: { base: baseDiagnostics.length, target: targetDiagnostics.length },
    reasons: [],
  };
}
