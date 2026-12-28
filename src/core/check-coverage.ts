/**
 * The coverage check: did the application's tests actually run
 * the code this dependency change touched?
 *
 * The question is narrow on purpose. A version bump can change a thousand lines
 * of a package; what matters is whether the handful of lines *this change*
 * moved were executed by the app's own test run. So the check:
 *
 *  1. reads the changed package at both versions and lists its units of code —
 *     every function, plus the top-level statements (`coverage-source.ts`);
 *  2. pairs them up and keeps the ones that differ (`coverage-diff.ts`);
 *  3. narrows that set to the files the application can reach, by walking the
 *     package's entry points — or, when the entry points cannot be worked out,
 *     by keeping every file, which is the safe direction;
 *  4. runs the application's tests twice, on the base version and on the new
 *     one, with `NODE_V8_COVERAGE` on (`coverage-run.ts`);
 *  5. asks V8, per changed unit, whether a range over it executed
 *     (`coverage-judge.ts`, which holds the whole decision and no I/O).
 *
 * How the answer is reached, and what it is worth:
 *
 *  - a unit that **ran** had at least one recorded range over it executed at
 *    least once. That is all. It says nothing about whether the code is correct:
 *    a line that runs on the wrong input, or with no assertion after it, is a
 *    `run`. Coverage says what was looked at, never what is right. For a
 *    **top-level** unit the only range V8 records is the module's whole top
 *    level, so the claim there is "the module's top level executed" — the code
 *    ran, at a coarser granularity than a single statement.
 *  - a unit that did **not** run is evidence the change went unexercised.
 *  - a changed package whose changed code **none of which the application can
 *    reach** is `unknown`: nothing was measured about the change, and an empty
 *    list of units is not the same as a clean bill for all of them.
 *  - a unit whose coverage **cannot be mapped** — the file ran from a bundle, a
 *    transpiled or minified build, or a path this package does not describe —
 *    counts as uncovered. Guessing "probably fine" is how a real gap hides.
 *  - a changed file the scanner **could not parse** yields no units at all, so
 *    nothing in it can be matched to a range. The file is reported as one entry
 *    of state `unknown`, which is uncovered: a file this package cannot read is
 *    a hole in the measurement, never a clean bill.
 *  - **removed** code counts as uncovered unless the *base* test run executed
 *    it: deleting code the tests never touched is not a covered deletion.
 *
 * The whole check is fail-closed. No test script, no lockfile, an interrupted
 * run, an unreadable package, or a run that recorded nothing for the package are
 * `unknown`, and an `unknown` in the coverage category blocks both `proven` and
 * `tested` — so nothing merges on the strength of a check that did not happen.
 *
 * Changed code that ran is a `pass` with an empty `uncovered` list. Changed code
 * that did not run is still a `pass`, but with a non-empty `uncovered` list:
 * `verdict.ts` refuses to merge that and reports `tested` + review, because unrun
 * code is a review reason and not a break. Only the check itself failing answers
 * `fail`.
 */

import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";

import { isPresenceChange, unknown, unversionedChange, type CheckContext } from "./checks.js";
import { changedUnparsedFiles, changedUnits } from "./coverage-diff.js";
import { emptyReport, inReach, judgeCoverageResult, reachabilityOf } from "./coverage-judge.js";
import { scanPackage, type ScannedPackage } from "./coverage-source.js";
import { runCoverageRuns, testCommandAvailable, type CoverageRunOptions } from "./coverage-run.js";
import { DEFAULT_COMMAND_TIMEOUT_MS } from "./build-test.js";
import { gitShowFile } from "./git.js";
import { readWorkspaceManifests } from "./workspace-manifests.js";
import { releasePackage, resolvePackage } from "./package-source.js";
import type { CheckResult } from "../types.js";

/**
 * How long one command may run: an install and a test run, on each side.
 *
 * The coverage check gives every command the same limit rather than reading
 * `FLAMA_BUILD_TEST_TIMEOUT_MS`, because {@link COVERAGE_TIMEOUT_MS} below
 * is derived from it: the limit on a command and the limit around it have to be
 * changed together or one of them is a lie.
 */
export const COVERAGE_COMMAND_TIMEOUT_MS = DEFAULT_COMMAND_TIMEOUT_MS;

/**
 * How long the whole check may take before the registry reports it `unknown`.
 *
 * The arithmetic: `runCoverageRuns` runs **three commands per side** — install,
 * build when the app has one, then the tests — on **two sides**, the base version
 * and the one under test. That is up to six commands, each allowed
 * `COVERAGE_COMMAND_TIMEOUT_MS` (600 s), so 3600 s, or 60 minutes. Add slack for
 * copying the tree twice, removing both copies, and starting Node:
 *
 *     6 x 600 s + 300 s = 3900 s = 65 minutes.
 *
 * The check around a command has to outlive everything that command can take.
 * A limit set to one command's worth would kill a slow but perfectly healthy run
 * and report `unknown` for good.
 */
export const COVERAGE_TIMEOUT_MS = 6 * COVERAGE_COMMAND_TIMEOUT_MS + 300_000;

/** How long one version's code may take to fetch before the check gives up. */
const PACKAGE_TIMEOUT_MS = 120_000;

/** Everything the coverage check can be pointed somewhere else than defaults. */
export interface CoverageOptions extends CoverageRunOptions {
  /** Replaces `git show <ref>:<path>`, which supplies the base manifests. */
  readonly readBaseFile?: (path: string, ref: string, cwd: string) => Promise<GitFile>;
}

/** The side a package is not installed on. */
const NO_CODE: ScannedPackage = { root: "", files: [] };

/** The outcome of reading one file out of a git ref. */
export interface GitFile {
  readonly ok: boolean;
  readonly value?: string;
  readonly detail?: string;
}

/** The lockfile the two runs install from, whichever name this project uses. */
function lockfileName(cwd: string): string | undefined {
  for (const name of ["package-lock.json", "npm-shrinkwrap.json"]) {
    if (existsSync(`${cwd}/${name}`)) return name;
  }
  return undefined;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Runs the coverage check for one changed package.
 *
 * @param context The registry's context; `cwd` is the app, `baseRef` the baseline.
 * @param options Injection points for tests.
 */
export async function runCoverageCheck(
  context: CheckContext,
  options: CoverageOptions = {},
): Promise<CheckResult> {
  const { change, cwd, baseRef, log } = context;
  const guard = isPresenceChange(change) ? undefined : unversionedChange("coverage", change);
  if (guard !== undefined) return guard;

  const fromVersion = change.fromVersion;
  const toVersion = change.toVersion;
  if (fromVersion === undefined && toVersion === undefined) {
    return unknown("coverage", `${change.name} has no version pair to compare`, [
      "the lockfile diff did not yield both versions",
    ]);
  }

  const versions = `${fromVersion ?? "absent"} -> ${toVersion ?? "absent"}`;
  const env = options.env ?? process.env;
  const readBaseFile = options.readBaseFile ?? gitShowFile;
  const offline = env["FLAMA_OFFLINE"] !== undefined;

  // 1. The preconditions that decide whether the check can happen at all. They
  // come first because they are cheap, they are the likeliest reasons for an
  // answer of "not measured", and reporting one does not require reading a
  // single line of the package's code.
  const lockfile = lockfileName(cwd);
  if (lockfile === undefined) {
    return unknown(
      "coverage",
      "there is no package-lock.json, so the test run cannot install the versions it would measure",
      [`no package-lock.json or npm-shrinkwrap.json in ${cwd}`],
    );
  }
  const baseManifest = await readBaseFile("package.json", baseRef, cwd);
  const baseLockfile = await readBaseFile(lockfile, baseRef, cwd);
  if (
    !baseManifest.ok ||
    baseManifest.value === undefined ||
    !baseLockfile.ok ||
    baseLockfile.value === undefined
  ) {
    return unknown(
      "coverage",
      "the base ref's manifests could not be read, so the base test run has nothing to install from",
      [
        ...(baseManifest.ok ? [] : [`git show ${baseRef}:package.json failed`]),
        ...(baseLockfile.ok ? [] : [`git show ${baseRef}:${lockfile} failed`]),
      ],
    );
  }
  if (!testCommandAvailable(baseManifest.value, cwd, env)) {
    return unknown(
      "coverage",
      "there is no test command to run, so nothing about the changed code was measured",
      ["neither manifest defines a `test` script and FLAMA_TEST_COMMAND is not set"],
    );
  }

  // 2. Both versions of the package's own source.
  const sourceOptions = {
    cwd,
    timeoutMs: PACKAGE_TIMEOUT_MS,
    ...(context.registryUrl === undefined ? {} : { registryUrl: context.registryUrl }),
    ...(context.cacheDir === undefined ? {} : { cacheDir: context.cacheDir }),
    ...(offline ? { offline: true } : {}),
  };
  let base;
  let current;
  try {
    if (fromVersion !== undefined) {
      base = await resolvePackage(change.name, fromVersion, "target", sourceOptions);
    }
    if (toVersion !== undefined) {
      current = await resolvePackage(change.name, toVersion, "current", sourceOptions);
    }
  } catch (error) {
    releasePackage(base);
    releasePackage(current);
    return unknown(
      "coverage",
      `the code of ${change.name} (${versions}) could not be read: ${describe(error)}`,
      [describe(error)],
    );
  }

  let scannedCurrent: ScannedPackage;
  let scannedBase: ScannedPackage;
  try {
    // A package that came or went has no code on the other side, so all of it counts
    // as changed.
    scannedCurrent = current === undefined ? NO_CODE : scanPackage(current.packageDir);
    scannedBase = base === undefined ? NO_CODE : scanPackage(base.packageDir);
  } finally {
    // Both scans read eagerly, so the directories they came from can go now.
    releasePackage(current);
    releasePackage(base);
  }

  // 3. What changed, narrowed to what the application can reach.
  const reachability = reachabilityOf(scannedCurrent, scannedBase);
  const changes = changedUnits(scannedBase, scannedCurrent);
  // A file the scanner could not parse holds no units, so a change confined to
  // one would read as "no changed code at all" and pass. It is reported instead.
  const unparsed = inReach(changedUnparsedFiles(scannedBase, scannedCurrent), reachability);
  if (changes.length === 0 && unparsed.length === 0) {
    return {
      check: "coverage",
      category: "coverage",
      status: "pass",
      evidence: `${change.name} ${versions} changed no code at all`,
      coverage: emptyReport(),
    };
  }

  const inScope = changes.filter(
    (unit) => reachability.files === undefined || reachability.files.has(unit.file),
  );
  if (inScope.length === 0 && unparsed.length === 0) {
    // Not a pass: the change is real, but nothing of it is in code the
    // application can reach, so the test runs would measure nothing about it.
    // Saying "the tests ran all changed code" over an empty set would be a claim
    // no run supports, and reachability is only as good as the entry-point walk
    // behind it.
    return unknown(
      "coverage",
      `${change.name} ${versions} changed ${String(changes.length)} unit(s), ` +
        "none of them in a file the application can reach, so nothing about the change was measured",
      [
        "the changed code is in files the entry-point walk placed outside the application's reach",
        "a changed unit in a file nobody imports may still be reached at runtime (a bin, a plugin, a dynamic import)",
      ],
      { ...emptyReport(), reachabilityNarrowed: true },
    );
  }
  const outOfScope = changes.length - inScope.length;

  // 4. The runs, in throwaway copies of the application.
  log(
    `running the tests of both versions with coverage recording on ` +
      `(${String(inScope.length)} changed unit(s) in scope)`,
  );
  const manifestText = baseManifest.value;
  const lockfileText = baseLockfile.value;
  const startRuns = async (): ReturnType<typeof runCoverageRuns> =>
    runCoverageRuns(
      {
        cwd,
        baseManifest: { name: "package.json", text: manifestText },
        baseLockfile: { name: lockfile, text: lockfileText },
        workspaces: await readWorkspaceManifests(
          lockfileText,
          readFileSync(join(cwd, lockfile), "utf8"),
          (path) => readBaseFile(path, baseRef, cwd),
        ),
      },
      // The per-command limit {@link COVERAGE_TIMEOUT_MS} was derived from; a
      // larger override here would be cut off by the check around the runs.
      { ...options, timeoutMs: options.timeoutMs ?? COVERAGE_COMMAND_TIMEOUT_MS },
    );
  const { shared } = context;
  const { runs, cleanup } = await (shared === undefined
    ? startRuns()
    : shared.once("coverage-runs", async () => {
        const started = await startRuns();
        // The recordings are read again for every package.
        shared.whenDone(started.cleanup);
        return started;
      }));
  try {
    if (runs.pr === undefined) {
      return unknown(
        "coverage",
        "the tests could not be run, so nothing about the changed code was measured",
        ["no test run was recorded on either side"],
      );
    }
    return judgeCoverageResult({
      name: change.name,
      versions,
      inScope,
      outOfScope,
      unparsed,
      reachability,
      scannedCurrent,
      scannedBase,
      pr: runs.pr,
      base: runs.base,
    });
  } finally {
    if (shared === undefined) cleanup();
  }
}
