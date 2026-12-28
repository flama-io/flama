/**
 * The build-and-test check: does the application still build,
 * and do its tests still pass, with the new dependency versions?
 *
 * The check answers one question per pull request — not per package — and it
 * does so by running, in throwaway directories under the OS temp dir:
 *
 *  1. a clean `npm ci --ignore-scripts` install of the **base** side: the
 *     working tree's sources with the base ref's `package.json` and lockfile
 *     written over the copies', and
 *  2. the same install of the **PR** side: the working tree as it is.
 *
 * Your working tree is never the run directory and is never written to: both
 * sides are copies, and the copies are removed when the check finishes. The
 * base side uses the base ref's manifests only — nothing is read from the pull
 * request to decide what the base is.
 *
 * The rules the verdict follows (each one fail-closed):
 *
 *  - lifecycle scripts are **off** by default (`--ignore-scripts`); a package
 *    that needs one must be named in `FLAMA_ALLOWED_INSTALL_SCRIPTS`, a
 *    value from the trusted environment, never from the pull request;
 *  - the build and test commands come from `FLAMA_BUILD_COMMAND` /
 *    `FLAMA_TEST_COMMAND`, defaulting to `npm run build` / `npm run test`
 *    when either manifest defines the script;
 *  - every command runs under a time limit (`FLAMA_BUILD_TEST_TIMEOUT_MS`,
 *    default ten minutes) and is killed when it outlives it;
 *  - a failure that only happens on the PR side is re-run once: failing again
 *    is `breaking`, passing on the re-run is `inconclusive` (a flaky suite is
 *    not evidence of a fix, and not evidence of a break);
 *  - an install that fails on the PR side is `breaking` only when npm's own
 *    error code says the packages are the cause; a lost connection is not;
 *  - the project's lint and type-check scripts are run on both sides too, and a
 *    failure that is new in the PR is `breaking` (`project-scripts.ts`);
 *  - the packages the project imports are loaded on both sides, without network,
 *    and one that stops loading is `breaking` (`package-loads.ts`);
 *  - the base side failing, no test script existing anywhere, a test command
 *    that exits `0` without producing any output (zero tests ran), a run that
 *    times out or crashes, and an outcome file that cannot be read back are
 *    all `inconclusive`.
 *
 * Test output is **not** evidence: stdout and stderr are counted in bytes and
 * discarded. The verdict is derived only from exit codes and the JSON outcome
 * files this check writes itself under the run's temp root (see
 * `build-test-outcomes.ts`) — a test that prints `verdict: merge` changes
 * nothing. An outcome that cannot be read back becomes an explicitly
 * `unreadable` record, never a silently dropped one: the side stops and the
 * verdict is `unknown`. Child processes receive the allowlisted environment
 * from `child-env.ts`, so a build or test that needs a secret cannot be
 * satisfied; that shows up as a failure or a timeout, which is a review, never
 * a pass.
 *
 * The rest of the pieces live in their own modules: the decision logic in
 * `build-test-classify.ts`, the real child process in `build-test-spawn.ts`,
 * and the outcome files in `build-test-outcomes.ts`.
 *
 * Known limitations:
 *  - the time limit kills a direct child only, not its grandchildren.
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import {
  classifyBuildTest,
  isFailed,
  isInterrupted,
  isSideClean,
  isUnreadable,
  unreadableRecord,
  type BuildTestRecords,
  type BuildTestVerdict,
  type Side,
  type StepRecord,
} from "./build-test-classify.js";
import { fileOutcomeStore, type OutcomeStore } from "./build-test-outcomes.js";
import { spawnRunner, type CommandRunner } from "./build-test-spawn.js";
import { childEnvironment } from "./child-env.js";
import { unknown, type CheckContext } from "./checks.js";
import type { CheckResult } from "../types.js";
import { allowedInstallScripts, buildCommand, buildTestTimeoutMs, testCommand } from "./env.js";
import {
  canCutNetwork,
  compareLoads,
  loadPackage,
  LOAD_TIMEOUT_MS,
  packagesToLoad,
  packagesWithoutTheirScript,
} from "./package-loads.js";
import type { MergePolicy } from "./policy.js";
import { gitShowFile, type GitOutcome } from "./git.js";
import { checkScriptsOf, compareScripts } from "./project-scripts.js";
import { readWorkspaceManifests, writeWorkspaceManifests } from "./workspace-manifests.js";

export {
  classifyBuildTest,
  isFailed,
  isInterrupted,
  isSilentTest,
  isSideClean,
  isUnreadable,
  unreadableRecord,
  type BuildTestRecords,
  type BuildTestVerdict,
  type RunResult,
  type Side,
  type StepRecord,
} from "./build-test-classify.js";
export { fileOutcomeStore, outcomePath, type OutcomeStore } from "./build-test-outcomes.js";
export { spawnRunner, type CommandRunner, type RunRequest } from "./build-test-spawn.js";

/** How long the whole check may take before the registry reports it `unknown`. */
export const BUILD_TEST_TIMEOUT_MS = 1_800_000;

/** How long one build, install or test command may run before it is killed. */
export const DEFAULT_COMMAND_TIMEOUT_MS = 600_000;

/** How long one lint or type-check script may run before it is killed. */
const SCRIPT_TIMEOUT_MS = 300_000;

/** Time kept free at the end, so that a slow script cannot cost the test result. */
const SCRIPT_MARGIN_MS = 60_000;

/** Directory names never copied into the throwaway trees. */
const COPY_EXCLUSIONS = new Set(["node_modules", ".git"]);

/** A package name the allowlist may contain: plain or `@scope/name`. */
export const PACKAGE_NAME_PATTERN = /^(@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The commands and limits the check will run, resolved from manifests and env. */
export interface BuildTestPlan {
  readonly buildCommand: string | undefined;
  readonly testCommand: string;
  readonly allowedInstallScripts: readonly string[];
  readonly timeoutMs: number;
}

/** The same for a project that may have no tests. */
type Commands = Omit<BuildTestPlan, "testCommand"> & { readonly testCommand: string | undefined };

/** What the commands to run are decided from. */
export interface PlanInput {
  readonly baseScripts: Readonly<Record<string, unknown>>;
  readonly prScripts: Readonly<Record<string, unknown>>;
  readonly env: NodeJS.ProcessEnv;
  readonly policy?: MergePolicy;
}

function hasScript(scripts: Readonly<Record<string, unknown>>, name: string): boolean {
  const value = scripts[name];
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * The build command, or `undefined` for an application without a build step.
 *
 * Shared with the build-output check, so both mean the same build.
 */
export function buildCommandFor(input: PlanInput): string | undefined {
  return (
    input.policy?.build?.command ??
    buildCommand(input.env) ??
    (hasScript(input.baseScripts, "build") || hasScript(input.prScripts, "build")
      ? "npm run build"
      : undefined)
  );
}

/**
 * Resolves the plan from the two manifests, the base-ref policy and the env.
 *
 * The base-ref policy wins over the environment: it is a reviewed file in the
 * repository that a pull request cannot change, and `allowedInstallScripts` in
 * particular decides which packages may run code during install. With no policy,
 * the environment is the source, and the defaults are the strict ones — no
 * install script at all, `npm run build` / `npm run test` when a manifest
 * defines them.
 */
export function planFor(input: PlanInput): BuildTestPlan | undefined {
  const commands = commandsFor(input);
  // No test script anywhere: there are no tests to run, and "nothing ran"
  // is not a pass. The caller turns `undefined` into an `unknown` result.
  return commands.testCommand === undefined
    ? undefined
    : { ...commands, testCommand: commands.testCommand };
}

function commandsFor(input: PlanInput): Commands {
  const policy = input.policy;
  const fromPolicyTest = policy === undefined ? undefined : policy.test;
  const test =
    fromPolicyTest?.command ??
    testCommand(input.env) ??
    (hasScript(input.baseScripts, "test") || hasScript(input.prScripts, "test")
      ? "npm run test"
      : undefined);
  return {
    buildCommand: buildCommandFor(input),
    testCommand: test,
    allowedInstallScripts: policy?.allowedInstallScripts ?? allowedInstallScripts(input.env),
    timeoutMs:
      policy?.build?.timeoutMs ??
      policy?.test?.timeoutMs ??
      buildTestTimeoutMs(input.env) ??
      DEFAULT_COMMAND_TIMEOUT_MS,
  };
}

/** Everything `runBuildTestCheck` can be pointed somewhere else than defaults. */
export interface BuildTestOptions {
  /** Replaces the real child process; used by tests. */
  readonly runCommand?: CommandRunner;
  /** Replaces the outcome files; used by tests. Defaults to the disk. */
  readonly outcomes?: OutcomeStore;
  /** Replaces `git show <ref>:<path>`; used by tests. */
  readonly readBaseFile?: (path: string, ref: string, cwd: string) => Promise<GitOutcome<string>>;
  /** The environment the checks read config from; defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Parent of the throwaway trees; defaults to the OS temp dir. */
  readonly workRoot?: string;
}

/** The `scripts` object of a manifest, or `undefined` when there is none. */
function scriptsOf(manifestText: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(manifestText);
    if (typeof parsed !== "object" || parsed === null) {
      return undefined;
    }
    const scripts = (parsed as Record<string, unknown>)["scripts"];
    return typeof scripts === "object" && scripts !== null
      ? (scripts as Record<string, unknown>)
      : {};
  } catch {
    return undefined;
  }
}

/** One side's run through install, allowed rebuilds, build and test. */
interface SideRun {
  readonly records: StepRecord[];
  /** Why the side stopped before finishing, when it did. */
  readonly problem: string | undefined;
}

/** Maps a classified verdict onto the registry's result shape. */
function toCheckResult(verdict: BuildTestVerdict): CheckResult {
  return {
    check: "build-test",
    category: "build-test",
    status: verdict.status,
    evidence: verdict.evidence,
    ...(verdict.reasons.length === 0 ? {} : { reasons: verdict.reasons }),
  };
}

/** A fresh temp root for one check run. */
function mkdtempSafe(workRoot: string | undefined): string {
  const parent = workRoot ?? tmpdir();
  mkdirSync(parent, { recursive: true });
  return mkdtempSync(join(parent, "flama-build-test-"));
}

/**
 * Runs the build-and-test check.
 *
 * @param context The registry's context; `cwd` is the app, `baseRef` the baseline.
 * @param options Injection points for tests.
 * @returns One `CheckResult`: `pass` only when both sides ran clean.
 */
export async function runBuildTestCheck(
  context: CheckContext,
  options: BuildTestOptions = {},
): Promise<CheckResult> {
  const { cwd, baseRef, log } = context;
  const env = options.env ?? process.env;
  const runCommand = options.runCommand ?? spawnRunner;
  const outcomes = options.outcomes ?? fileOutcomeStore;
  const readBaseFile = options.readBaseFile ?? gitShowFile;

  // 1. The PR side's manifests, from the working tree.
  const prManifestPath = join(cwd, "package.json");
  if (!existsSync(prManifestPath)) {
    return unknown(
      "build-test",
      "the app has no package.json, so there is no build or test to run",
      [`no package.json in ${cwd}`],
    );
  }
  let prManifestText: string;
  try {
    prManifestText = readFileSync(prManifestPath, "utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return unknown("build-test", "the app's package.json could not be read", [detail]);
  }
  const prScripts = scriptsOf(prManifestText);
  if (prScripts === undefined) {
    return unknown("build-test", "the app's package.json is not valid JSON", [
      `${prManifestPath} could not be parsed`,
    ]);
  }
  const lockfileName = ["package-lock.json", "npm-shrinkwrap.json"].find((name) =>
    existsSync(join(cwd, name)),
  );
  if (lockfileName === undefined) {
    return unknown(
      "build-test",
      "there is no package-lock.json or npm-shrinkwrap.json, so `npm ci` has nothing to install from",
      [`no lockfile in ${cwd}`],
    );
  }

  // 2. The base side's manifests, from the base ref only.
  const baseManifest = await readBaseFile("package.json", baseRef, cwd);
  if (!baseManifest.ok) {
    return unknown(
      "build-test",
      `the base ref's package.json could not be read: ${baseManifest.detail}`,
      [`git show ${baseRef}:package.json failed`],
    );
  }
  const baseScripts = scriptsOf(baseManifest.value);
  if (baseScripts === undefined) {
    return unknown("build-test", `the base ref's package.json is not valid JSON`, [
      `package.json at ${baseRef} could not be parsed`,
    ]);
  }
  const baseLockfile = await readBaseFile(lockfileName, baseRef, cwd);
  if (!baseLockfile.ok) {
    return unknown(
      "build-test",
      `the base ref has no readable ${lockfileName}: ${baseLockfile.detail}`,
      [`git show ${baseRef}:${lockfileName} failed`],
    );
  }

  // 3. The plan: the base-ref policy first, then the environment, then defaults.
  const plan = commandsFor({
    baseScripts,
    prScripts,
    env,
    ...(context.policy === undefined ? {} : { policy: context.policy }),
  });
  for (const name of plan.allowedInstallScripts) {
    if (!PACKAGE_NAME_PATTERN.test(name)) {
      return unknown(
        "build-test",
        `FLAMA_ALLOWED_INSTALL_SCRIPTS contains an invalid package name: ${name}`,
        ["the allowlist is read from the trusted environment and must name real packages"],
      );
    }
  }

  const scripts = checkScriptsOf(baseScripts, prScripts);
  const prLockfile = readFileSync(join(cwd, lockfileName), "utf8");
  const workspaces = await readWorkspaceManifests(baseLockfile.value, prLockfile, (path) =>
    readBaseFile(path, baseRef, cwd),
  );
  const scriptTimeoutMs = Math.min(plan.timeoutMs, SCRIPT_TIMEOUT_MS);
  const scriptsMustStartBy =
    Date.now() + BUILD_TEST_TIMEOUT_MS - SCRIPT_MARGIN_MS - scriptTimeoutMs;
  const loadsMustStartBy = Date.now() + BUILD_TEST_TIMEOUT_MS - LOAD_TIMEOUT_MS * 2;

  // 4. The throwaway copies. The working tree is only ever read from.
  const root = mkdtempSafe(options.workRoot);
  try {
    const baseDir = join(root, "base");
    const prDir = join(root, "pr");
    for (const dir of [baseDir, prDir]) {
      cpSync(cwd, dir, {
        recursive: true,
        filter: (source) => !COPY_EXCLUSIONS.has(basename(source)),
      });
    }
    // The base copy gets the base branch's manifests, so `npm ci` there
    // installs the versions being upgraded from.
    writeFileSync(join(baseDir, "package.json"), baseManifest.value);
    writeFileSync(join(baseDir, lockfileName), baseLockfile.value);
    writeWorkspaceManifests(baseDir, workspaces);

    const childEnv = childEnvironment(env);
    const offline = env["FLAMA_OFFLINE"] !== undefined;

    /**
     * Runs one command and returns its record.
     *
     * The verdict is read back from the outcome file, not from memory: what
     * decides is what Flama wrote and can read again. When the file will
     * not read back, the record is *not* dropped — a dropped record makes the
     * side look shorter, and a shorter side can classify as a pass. It becomes
     * an explicitly `unreadable` record, which stops the side and classifies as
     * `unknown`.
     */
    const runStep = async (
      side: Side,
      dir: string,
      step: string,
      command: string,
      args: readonly string[] | undefined,
      attempt: number,
      timeoutMs = plan.timeoutMs,
    ): Promise<StepRecord> => {
      const label = args === undefined ? command : [command, ...args].join(" ");
      log(`running ${label} in the ${side} copy (attempt ${String(attempt)})`);
      const result = await runCommand({
        command,
        ...(args === undefined ? {} : { args }),
        cwd: dir,
        env: childEnv,
        timeoutMs,
        ...(step === "install" ? { readNpmCode: true } : {}),
      });
      const record: StepRecord = {
        side,
        step,
        attempt,
        command: label,
        ...result,
      };
      try {
        outcomes.write(root, record);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        log(`the outcome of the ${side} ${step} run could not be written: ${detail}`);
        return unreadableRecord(side, step, attempt, label);
      }
      const readBack = outcomes.read(root, record);
      if (readBack === undefined) {
        log(`the outcome of the ${side} ${step} run could not be read back from its file`);
        return unreadableRecord(side, step, attempt, label);
      }
      return readBack;
    };

    /**
     * Adds what the project's own lint and type-check scripts show.
     *
     * Only for two copies that installed and built, so that a script never fails
     * for want of something the build would have made.
     */
    const withScripts = async (
      verdict: BuildTestVerdict,
      base: readonly StepRecord[],
      pr: readonly StepRecord[],
    ): Promise<BuildTestVerdict> => {
      const ready = [base, pr].every(
        (side) => side.length > 0 && !side.some((run) => run.step !== "test" && isFailed(run)),
      );
      if (verdict.status === "fail" || !ready || scripts.length === 0) return verdict;
      const { broken, passed } = await compareScripts(scripts, async (side, name, attempt) => {
        if (Date.now() > scriptsMustStartBy) {
          log(`there is no time left to run \`npm run ${name}\``);
          return undefined;
        }
        const dir = side === "base" ? baseDir : prDir;
        const args = ["run", name];
        return runStep(side, dir, `script:${name}`, "npm", args, attempt, scriptTimeoutMs);
      });
      const named = (names: readonly string[]): string =>
        names.map((name) => `\`npm run ${name}\``).join(" and ");
      if (broken.length > 0) {
        return {
          status: "fail",
          evidence: `on the PR ${named(broken)} fails, also when run again; on the base branch it passes`,
          reasons: broken.map((name) => `run \`npm run ${name}\` on the PR to see the error`),
        };
      }
      return verdict.status === "pass" && passed.length > 0
        ? { ...verdict, evidence: `${verdict.evidence}, and ${named(passed)} too` }
        : verdict;
    };

    /** Adds the packages that no longer load. Needs two installed copies, nothing more. */
    const withLoads = async (
      verdict: BuildTestVerdict,
      base: readonly StepRecord[],
      pr: readonly StepRecord[],
    ): Promise<BuildTestVerdict> => {
      const installed = [base, pr].every(
        ([install, ...rest]) =>
          install !== undefined &&
          ![install, ...rest.filter((run) => run.step.startsWith("rebuild:"))].some(isFailed),
      );
      if (verdict.status === "fail" || !installed) return verdict;
      const loads = packagesToLoad(cwd, prDir);
      if (loads.length === 0) return verdict;
      const child = { runCommand, env: childEnv };
      if (!(await canCutNetwork(child, root))) {
        log("the project's packages were not loaded: this machine cannot run them without network");
        return verdict;
      }
      log(`loading ${String(loads.length)} imported packages in both copies, without network`);
      const withoutScript = packagesWithoutTheirScript(prLockfile, plan.allowedInstallScripts);
      let reports = 0;
      const broken = await compareLoads(loads, async (side, load) => {
        if (Date.now() > loadsMustStartBy) return undefined;
        const report = join(root, `load-${String(reports++)}.json`);
        return loadPackage(child, side === "base" ? baseDir : prDir, load, report, withoutScript);
      });
      if (broken.length === 0) return verdict;
      const named = broken.map(({ specifier }) => `\`${specifier}\``).join(", ");
      return {
        status: "fail",
        evidence: `on the PR ${named} can no longer be loaded, also when tried again; on the base branch it loads`,
        reasons: broken.map(
          ({ specifier, message }) => `loading \`${specifier}\` fails: ${message}`,
        ),
      };
    };

    /** Runs install, the allowed rebuilds, the build and the test, in order. */
    const runSide = async (
      side: Side,
      dir: string,
      attempt: number,
      until: "install" | "build" | "test" = "test",
    ): Promise<SideRun> => {
      const records: StepRecord[] = [];
      const installArgs = [
        "ci",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        ...(offline ? ["--offline"] : []),
      ];
      /**
       * Runs a step and reports whether the side may go on.
       *
       * A step whose outcome could not be read back stops the side too: its
       * record stays in the list, as an explicitly unreadable one, so the
       * classifier reports a hole instead of an empty side.
       */
      const step = async (
        name: string,
        command: string,
        args: readonly string[] | undefined,
      ): Promise<boolean> => {
        const record = await runStep(side, dir, name, command, args, attempt);
        records.push(record);
        return !isFailed(record);
      };
      const finished = await step("install", "npm", installArgs);
      if (!finished) {
        return { records, problem: stopped(side, records, `the ${side} side's install`) };
      }
      if (until === "install") return { records, problem: undefined };
      for (const name of plan.allowedInstallScripts) {
        if (!existsSync(join(dir, "node_modules", name))) {
          continue;
        }
        const rebuilt = await step(`rebuild:${name}`, "npm", ["rebuild", name]);
        if (!rebuilt) {
          return {
            records,
            problem: stopped(side, records, `the allowed rebuild of ${name}`),
          };
        }
      }
      if (plan.buildCommand !== undefined) {
        const built = await step("build", plan.buildCommand, undefined);
        if (!built) {
          return { records, problem: stopped(side, records, `the ${side} side's build`) };
        }
      }
      if (until === "build" || plan.testCommand === undefined) {
        return { records, problem: undefined };
      }
      // A failing test step is an ordinary outcome, decided by the classifier
      // (and by the one re-run). A test step whose outcome was lost is a hole,
      // and the side says so.
      const last = await runStep(side, dir, "test", plan.testCommand, undefined, attempt);
      records.push(last);
      return {
        records,
        problem: isUnreadable(last) ? stopped(side, records, `the ${side} side's test`) : undefined,
      };
    };

    // 5. The base side first. Tests that fail there, or that do not exist, leave
    //    nothing to compare the PR's tests with, so those are not run.
    const baseRun = await runSide("base", baseDir, 1);
    if (!isSideClean(baseRun.records)) {
      // Whatever the base did, the classifier explains it — a failure, a
      // timeout, a side that stopped before its test, a lost outcome. What the
      // base did finish can still be compared: the install, and the build.
      const [install] = baseRun.records;
      if (install === undefined || isFailed(install)) {
        return toCheckResult(classifyBuildTest({ base: baseRun.records, pr: [] }));
      }
      const built = !baseRun.records.some((run) => run.step !== "test" && isFailed(run));
      const until = built ? "build" : "install";
      const pr = (await runSide("pr", prDir, 1, until)).records;
      const again = pr.some((record) => isFailed(record) && !isInterrupted(record));
      const verdict = await withLoads(
        await withScripts(
          classifyBuildTest({
            base: baseRun.records,
            pr,
            ...(again ? { prRerun: (await runSide("pr", prDir, 2, until)).records } : {}),
          }),
          baseRun.records,
          pr,
        ),
        baseRun.records,
        pr,
      );
      if (plan.testCommand === undefined && built && verdict.status !== "fail" && !again) {
        return unknown(
          "build-test",
          "neither manifest defines a test script and no test command is configured, so there are no tests to run",
          ["no `test` script in the base or the PR package.json", "FLAMA_TEST_COMMAND is not set"],
        );
      }
      return toCheckResult(verdict);
    }
    if (baseRun.problem !== undefined) {
      return unknown("build-test", `${baseRun.problem}, so the base side was not established`, [
        baseRun.problem,
      ]);
    }

    // 6. The PR side, with exactly one re-run when it fails. A run that
    //    timed out or crashed is not evidence of a failure, and re-running it
    //    would only burn another time limit — so only a clean exit-code
    //    failure on the PR side earns the single re-run.
    const prRun = await runSide("pr", prDir, 1);
    const prFailedCleanly = prRun.records.some(
      (record) => !isInterrupted(record) && record.exitCode !== 0,
    );
    const records: BuildTestRecords = prFailedCleanly
      ? {
          base: baseRun.records,
          pr: prRun.records,
          prRerun: (await runSide("pr", prDir, 2)).records,
        }
      : { base: baseRun.records, pr: prRun.records };
    const prVerdict = await withLoads(
      await withScripts(classifyBuildTest(records), baseRun.records, prRun.records),
      baseRun.records,
      prRun.records,
    );
    if (prRun.problem !== undefined && prVerdict.status === "pass") {
      // A side that stopped for a reason is never reported as a pass, whatever
      // the classifier made of the records it did get.
      return unknown("build-test", `${prRun.problem}, so the PR side was not established`, [
        prRun.problem,
      ]);
    }
    return toCheckResult(prVerdict);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Words for a side that stopped, naming the unreadable steps when any ran. */
function stopped(side: Side, records: readonly StepRecord[], what: string): string {
  const unreadable = records.filter(isUnreadable).map((record) => record.step);
  return unreadable.length > 0
    ? `${what} did not succeed and its outcome could not be read back (${unreadable.join(", ")})`
    : `${what} did not succeed`;
}
