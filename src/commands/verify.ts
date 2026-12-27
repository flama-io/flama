/**
 * The `verify` command: verifies that upgrading packages to target versions
 * is safe, and prints the results.
 *
 * Pipeline:
 * 1. Determine the currently installed version of each package (from
 *    `node_modules`, falling back to the nearest project `package.json`).
 * 2. Run the analyzer (`core/analyzer.ts`) for each (installed → target)
 *    upgrade, sequentially so rate limits are respected. The candidate may
 *    be read from an explicit directory (`--candidate-dir`); otherwise both
 *    sides come from `node_modules` when the installed copy really is that
 *    version, and from the registry otherwise.
 * 3. Print the results through the reporter (default) or as raw JSON
 *    (`--json`), plus an aggregated summary when multiple packages are
 *    verified.
 * 4. Return the process exit code: 0 no API breakage found, 1 breaking
 *    changes, 2 inconclusive (something was not compared) or error.
 *    For multiple packages the exit code reflects the worst-case result
 *    across all packages: breaking (1) beats inconclusive/error (2).
 *
 * The command is deliberately dependency-injected (analyzer, version
 * reader, and output streams) so tests can exercise the exit-code logic
 * without touching the file system, the SQLite cache, or real packages.
 */

import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { renderJson, renderJsonList } from "../output/json.js";
import { renderResult, renderSummary } from "../output/reporter.js";
import { verifyUpgrade } from "../core/analyzer.js";
import type { PackageTarget, VerificationResult } from "../types.js";

/**
 * Exit code when no API breakage was found.
 *
 * Says nothing about the upgrade being safe overall: only the public API
 * surface of the installed and candidate versions was compared.
 */
export const EXIT_SAFE = 0;
/** Exit code when breaking changes were detected. */
export const EXIT_BREAKING = 1;
/** Exit code when part of the API could not be compared (inconclusive). */
export const EXIT_INCONCLUSIVE = 2;
/** Exit code when verification could not complete. */
export const EXIT_ERROR = 2;

/** Flags accepted by the `verify` command. */
export interface VerifyFlags {
  /** Emit the raw VerificationResult as JSON instead of the report. */
  readonly json?: boolean;
  /** Bypass cache reads and writes. */
  readonly skipCache?: boolean;
  /** Print pipeline progress messages on stderr. */
  readonly verbose?: boolean;
  /**
   * Directory to read the candidate package from, instead of resolving it
   * from `node_modules` (see `VerifyOptions.candidateDir`).
   */
  readonly candidateDir?: string;
  /**
   * Base URL of the registry that missing versions are downloaded from.
   *
   * Defaults to the npm registry. Exposed mostly so a test or a private
   * mirror can point the *real* command at a registry it controls.
   */
  readonly registry?: string;
}

/** Output streams used by the command (injectable for tests). */
export interface VerifyIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

/** Injectable dependencies of {@link runVerifyCommand}; all have defaults. */
export interface VerifyDeps {
  /** Directory to start the `node_modules`/`package.json` search from. */
  readonly cwd?: string;
  /** Reads the installed version; defaults to {@link readInstalledVersion}. */
  readonly readInstalledVersion?: (packageName: string, cwd: string) => Promise<string | undefined>;
  /** Runs the verification pipeline; defaults to {@link verifyUpgrade}. */
  readonly analyze?: typeof verifyUpgrade;
  /** Where to write report/JSON output and verbose logs. */
  readonly io?: VerifyIo;
}

const DEFAULT_IO: VerifyIo = {
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
};

/** Dependency keys that may hold a package in a `package.json`. */
const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

/**
 * Reads the version field from a `package.json` path, or `undefined`
 * when the file is missing or unusable.
 */
async function readManifestVersion(manifestPath: string): Promise<string | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(manifestPath, "utf8"));
    if (typeof parsed === "object" && parsed !== null) {
      const version = (parsed as { version?: unknown }).version;
      if (typeof version === "string" && version.length > 0) {
        return version;
      }
    }
  } catch {
    // Missing or unreadable manifest: treat as "not found".
  }
  return undefined;
}

/** Strips a leading semver range operator (`^`, `~`, `>=`, ...) from a range. */
function stripRangeOperator(range: string): string {
  return range.replace(/^[^\d]*/, "");
}

/** Looks up the package's version range in a project `package.json`, if present. */
async function readVersionFromProjectManifest(
  manifestPath: string,
  packageName: string,
): Promise<string | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(manifestPath, "utf8"));
    if (typeof parsed !== "object" || parsed === null) {
      return undefined;
    }
    for (const field of DEPENDENCY_FIELDS) {
      const deps = (parsed as Record<string, unknown>)[field];
      if (typeof deps === "object" && deps !== null) {
        const range = (deps as Record<string, unknown>)[packageName];
        if (typeof range === "string" && range.length > 0) {
          return stripRangeOperator(range);
        }
      }
    }
  } catch {
    // Missing or unreadable manifest: fall through.
  }
  return undefined;
}

/**
 * Determines the currently installed version of `packageName`.
 *
 * Walks up from `cwd` preferring the exact version in
 * `node_modules/<packageName>/package.json` (the actually installed
 * version). Falls back to the version range declared in the nearest
 * project `package.json` (dependencies, devDependencies, etc.), with the
 * range operator stripped. Returns `undefined` when neither source has it.
 */
export async function readInstalledVersion(
  packageName: string,
  cwd: string = process.cwd(),
): Promise<string | undefined> {
  const segments = packageName.split("/");
  let dir = resolve(cwd);
  for (;;) {
    const installedVersion = await readManifestVersion(
      join(dir, "node_modules", ...segments, "package.json"),
    );
    if (installedVersion !== undefined) {
      return installedVersion;
    }
    const declaredVersion = await readVersionFromProjectManifest(
      join(dir, "package.json"),
      packageName,
    );
    if (declaredVersion !== undefined) {
      return declaredVersion;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

/** Maps a verdict to its process exit code. */
export function exitCodeForVerdict(result: VerificationResult): number {
  switch (result.verdict.outcome) {
    case "safe":
      return EXIT_SAFE;
    case "unsafe":
      return EXIT_BREAKING;
    case "inconclusive":
      return EXIT_INCONCLUSIVE;
    case "error":
      return EXIT_ERROR;
  }
}

/**
 * Parses a `name@version` package spec into a {@link PackageTarget}.
 *
 * The version is taken after the last `@` that is not at the start of the
 * string, so scoped packages work: `@scope/pkg@5.0.0` →
 * `{ name: "@scope/pkg", version: "5.0.0" }`. Returns `undefined` when the
 * spec has no version part (e.g. a bare package name or a bare `@scope/pkg`).
 */
export function parsePackageSpec(spec: string): PackageTarget | undefined {
  const separator = spec.lastIndexOf("@");
  if (separator <= 0 || separator === spec.length - 1) {
    return undefined;
  }
  const name = spec.slice(0, separator);
  const version = spec.slice(separator + 1);
  if (name.length === 0 || version.length === 0) {
    return undefined;
  }
  return { name, version };
}

/**
 * Maps a list of verification results to a process exit code reflecting
 * the worst-case outcome: any breaking change exits {@link EXIT_BREAKING},
 * otherwise any inconclusive or error result exits {@link EXIT_ERROR},
 * otherwise nothing was found.
 *
 * Breaking wins over inconclusive because a *known* problem outranks an
 * unknown one; an inconclusive result is never a pass.
 */
export function exitCodeForResults(results: readonly VerificationResult[]): number {
  if (results.some((result) => result.verdict.outcome === "unsafe")) {
    return EXIT_BREAKING;
  }
  if (
    results.some(
      (result) => result.verdict.outcome === "inconclusive" || result.verdict.outcome === "error",
    )
  ) {
    return EXIT_ERROR;
  }
  return EXIT_SAFE;
}

/** Resolved dependencies used to verify a single target. */
interface ResolvedVerifyDeps {
  readonly io: VerifyIo;
  readonly readVersion: NonNullable<VerifyDeps["readInstalledVersion"]>;
  readonly analyze: NonNullable<VerifyDeps["analyze"]>;
}

function resolveDeps(deps: VerifyDeps): ResolvedVerifyDeps {
  return {
    io: deps.io ?? DEFAULT_IO,
    readVersion: deps.readInstalledVersion ?? readInstalledVersion,
    analyze: deps.analyze ?? verifyUpgrade,
  };
}

/**
 * Verifies one (package, target version) pair and returns the result.
 * Never throws; failures become an `'error'` verdict.
 */
async function verifySingleTarget(
  packageName: string,
  targetVersion: string,
  flags: VerifyFlags,
  cwd: string,
  { readVersion, analyze }: ResolvedVerifyDeps,
): Promise<VerificationResult> {
  const currentVersion = await readVersion(packageName, cwd);
  if (currentVersion === undefined) {
    return {
      packageName,
      currentVersion: "unknown",
      candidateVersion: targetVersion,
      verdict: {
        outcome: "error",
        message:
          `Could not determine the installed version of '${packageName}'. ` +
          "Install the package or add it to your package.json dependencies.",
      },
      breakingChanges: [],
    };
  }

  return analyze(packageName, currentVersion, targetVersion, {
    skipCache: flags.skipCache ?? false,
    verbose: flags.verbose ?? false,
    ...(flags.candidateDir === undefined ? {} : { candidateDir: flags.candidateDir }),
    ...(flags.registry === undefined ? {} : { registryUrl: flags.registry }),
  });
}

/** Emits a `[i/n]` progress line for the package about to be verified. */
function reportProgress(io: VerifyIo, index: number, total: number, target: PackageTarget): void {
  io.stderr(`[${index + 1}/${total}] verifying ${target.name}@${target.version}...\n`);
}

/**
 * Runs the verify command for a single package and returns the process
 * exit code.
 *
 * Never throws: resolution failures and pipeline errors are reported as
 * an `'error'` verdict and exit with {@link EXIT_ERROR}.
 */
export async function runVerifyCommand(
  packageName: string,
  targetVersion: string,
  flags: VerifyFlags = {},
  deps: VerifyDeps = {},
): Promise<number> {
  const resolved = resolveDeps(deps);
  const cwd = deps.cwd ?? process.cwd();

  const result = await verifySingleTarget(packageName, targetVersion, flags, cwd, resolved);

  resolved.io.stdout(flags.json ? renderJson(result) : renderResult(result));
  return exitCodeForVerdict(result);
}

/**
 * Runs the verify command for multiple packages in a single invocation and
 * returns the process exit code.
 *
 * Packages are verified sequentially (to respect rate limits) with a
 * progress line per package on stderr. In report mode the individual
 * reports are followed by an aggregated summary; in `--json` mode the raw
 * list of results is emitted. The exit code reflects the worst-case outcome
 * across all packages (see {@link exitCodeForResults}).
 */
export async function runVerifyManyCommand(
  targets: readonly PackageTarget[],
  flags: VerifyFlags = {},
  deps: VerifyDeps = {},
): Promise<number> {
  const resolved = resolveDeps(deps);
  const cwd = deps.cwd ?? process.cwd();

  const results: VerificationResult[] = [];
  for (let index = 0; index < targets.length; index++) {
    const target = targets[index];
    if (target === undefined) {
      continue;
    }
    reportProgress(resolved.io, index, targets.length, target);
    results.push(await verifySingleTarget(target.name, target.version, flags, cwd, resolved));
  }

  if (flags.json) {
    resolved.io.stdout(renderJsonList(results));
  } else {
    const reports = results.map(renderResult).join("\n\n");
    resolved.io.stdout(`${reports}\n\n${renderSummary(results)}\n`);
  }
  return exitCodeForResults(results);
}
