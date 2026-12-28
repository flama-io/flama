/**
 * Running the application's tests with V8 coverage switched on.
 *
 * Coverage is a property of a *run*, so this module produces the runs the
 * coverage check reads: one for the base side and one for the version under
 * test. Both happen in throwaway copies under the OS temp dir, never in the
 * working tree, and both are removed afterwards — coverage directories included.
 *
 * Each side is a clean `npm ci --ignore-scripts` install, then the app's build
 * command when one is planned, then the test command, exactly as the
 * build-and-test check does it, with one difference: the test command runs with
 * `NODE_V8_COVERAGE=<dir>`, so Node writes what its
 * functions executed into that directory — including in the child processes the
 * test framework spawns, which is where a dependency's code normally runs.
 *
 * The build step is what lets a TypeScript app be covered at all: its tests run
 * the compiled output, so without the build the test command would fail for a
 * reason that has nothing to do with the dependency change. The build itself
 * runs without `NODE_V8_COVERAGE` — the dump belongs to the test run, and the
 * build's own scripts are not what the check measures.
 *
 * The environment handed to the test command is the allowlist from
 * `child-env.ts` plus `NODE_V8_COVERAGE` and nothing else. A parent's own
 * `NODE_V8_COVERAGE` is deliberately *not* inherited: coverage would land
 * wherever an unrelated variable said, and the check would read an empty or
 * someone else's directory.
 *
 * Nothing here decides anything. A run that failed, timed out or was interrupted
 * is returned as it is, and the caller decides what that means for the verdict.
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

import { childEnvironment } from "./child-env.js";
import type { RunResult } from "./build-test-classify.js";
import type { CommandRunner } from "./build-test-spawn.js";
import { spawnRunner } from "./build-test-spawn.js";
import { DEFAULT_COMMAND_TIMEOUT_MS, planFor } from "./build-test.js";
import { writeWorkspaceManifests, type WorkspaceManifests } from "./workspace-manifests.js";
import { testCommand } from "./env.js";

/** Directory names never copied into the throwaway trees. */
const COPY_EXCLUSIONS = new Set(["node_modules", ".git"]);

/**
 * Whether a run's outcome is unknown rather than a result.
 *
 * `isInterrupted` from the build-test classifier needs a full `StepRecord`; a
 * coverage run only ever has a bare {@link RunResult}, so the same question is
 * asked here.
 */
export const runDidNotFinish = (result: RunResult): boolean => result.timedOut || result.crashed;

/** One side's run: where the coverage landed, and how the test command went. */
export interface CoverageSideRun {
  readonly side: "base" | "pr";
  /** The copy the tests ran in. */
  readonly appDir: string;
  /** Where `NODE_V8_COVERAGE` pointed for this side. */
  readonly coverageDir: string;
  readonly result: RunResult;
  /** Why the side never reached its test command, when it did not. */
  readonly problem: string | undefined;
}

/** Everything the two runs need. */
export interface CoverageRuns {
  readonly base: CoverageSideRun | undefined;
  readonly pr: CoverageSideRun | undefined;
}

/** Pointers for the coverage check; every one of them is replaceable in tests. */
export interface CoverageRunOptions {
  readonly runCommand?: CommandRunner;
  readonly env?: NodeJS.ProcessEnv;
  readonly workRoot?: string;
  /** How long one command may run before it is killed. */
  readonly timeoutMs?: number;
}

function mkdtempSafe(workRoot: string | undefined): string {
  const parent = workRoot ?? tmpdir();
  mkdirSync(parent, { recursive: true });
  return mkdtempSync(join(parent, "flama-coverage-"));
}

/** The `scripts` object of a manifest, or `undefined` when it is not valid JSON. */
export function scriptsOf(manifestText: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(manifestText);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    const scripts = (parsed as Record<string, unknown>)["scripts"];
    return typeof scripts === "object" && scripts !== null && !Array.isArray(scripts)
      ? (scripts as Record<string, unknown>)
      : {};
  } catch {
    return undefined;
  }
}

/**
 * The test command for these runs, or `undefined` when there is none.
 *
 * `FLAMA_TEST_COMMAND` wins; otherwise a `test` script in either manifest.
 * No test script means no run, and the caller reports `unknown` rather than
 * calling an empty directory a coverage result.
 */
export function coverageTestCommand(input: {
  readonly baseScripts: Readonly<Record<string, unknown>> | undefined;
  readonly prScripts: Readonly<Record<string, unknown>> | undefined;
  readonly env: NodeJS.ProcessEnv;
}): string | undefined {
  const configured = testCommand(input.env);
  if (configured !== undefined) return configured;
  return planFor({
    baseScripts: input.baseScripts ?? {},
    prScripts: input.prScripts ?? {},
    env: input.env,
  })?.testCommand;
}

/**
 * Whether *any* test command could be determined for this application: a `test`
 * script in the base manifest, the environment's override, or a `test` script in
 * the manifest on disk.
 *
 * This is the cheap half of the question, asked before anything is fetched,
 * installed or run. It cannot decide *which* command runs — that needs both
 * manifests — so it only says whether to try at all.
 */
export function testCommandAvailable(
  baseManifestText: string,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const hasTest = (text: string): boolean => {
    const script = scriptsOf(text)?.["test"];
    return typeof script === "string" && script.trim() !== "";
  };
  if (hasTest(baseManifestText)) return true;
  if (env["FLAMA_TEST_COMMAND"] !== undefined) return true;
  return hasTest(readText(join(cwd, "package.json")));
}

/** One side: copy, install, build, then test with coverage recording on. */
async function runSide(
  side: "base" | "pr",
  root: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  runCommand: CommandRunner,
  command: string,
  buildCommand: string | undefined,
  timeoutMs: number,
  baseFiles: { readonly name: string; readonly text: string }[],
  offline: boolean,
  workspaces: WorkspaceManifests = new Map(),
): Promise<CoverageSideRun> {
  const appDir = join(root, side);
  const coverageDir = join(root, `${side}-coverage`);
  mkdirSync(coverageDir, { recursive: true });
  cpSync(cwd, appDir, {
    recursive: true,
    filter: (source) => !COPY_EXCLUSIONS.has(basename(source)),
  });
  for (const file of baseFiles) {
    writeFileSync(join(appDir, file.name), file.text);
  }
  writeWorkspaceManifests(appDir, workspaces);

  const childEnv = { ...childEnvironment(env), NODE_V8_COVERAGE: coverageDir };
  const installArgs = [
    "ci",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    ...(offline ? ["--offline"] : []),
  ];
  const install = await runCommand({
    command: "npm",
    args: installArgs,
    cwd: appDir,
    // Not recorded: installing is npm's work, not the tests'.
    env: childEnvironment(env),
    timeoutMs,
  });
  if (install.exitCode !== 0 || install.timedOut || install.crashed) {
    return {
      side,
      appDir,
      coverageDir,
      result: install,
      problem: `the ${side} side's install did not succeed`,
    };
  }

  if (buildCommand !== undefined) {
    // No `NODE_V8_COVERAGE` here: the build is not the run being measured.
    const build = await runCommand({
      command: buildCommand,
      cwd: appDir,
      env: childEnvironment(env),
      timeoutMs,
    });
    if (build.exitCode !== 0 || build.timedOut || build.crashed) {
      return {
        side,
        appDir,
        coverageDir,
        result: build,
        problem: `the ${side} side's build did not succeed`,
      };
    }
  }

  const result = await runCommand({ command, cwd: appDir, env: childEnv, timeoutMs });
  return {
    side,
    appDir,
    coverageDir,
    result,
    problem: runDidNotFinish(result) ? `the ${side} side's test run did not finish` : undefined,
  };
}

/**
 * Runs the tests on both sides with coverage recording on.
 *
 * The base side runs first. When it did not get as far as the test command, the
 * PR side is still run — a coverage result for the new version is worth having
 * even when the baseline could not be established, and the caller reports the
 * missing baseline rather than hiding the half it has.
 *
 * The temp root is removed by the caller through the returned {@link cleanup}.
 */
export async function runCoverageRuns(
  input: {
    readonly cwd: string;
    readonly baseManifest: { readonly name: string; readonly text: string } | undefined;
    readonly baseLockfile: { readonly name: string; readonly text: string } | undefined;
    /** The base branch's manifests of the project's workspaces. */
    readonly workspaces?: WorkspaceManifests;
  },
  options: CoverageRunOptions = {},
): Promise<{
  readonly runs: CoverageRuns;
  readonly cleanup: () => void;
  readonly command: string | undefined;
}> {
  const env = options.env ?? process.env;
  const runCommand = options.runCommand ?? spawnRunner;
  const root = mkdtempSafe(options.workRoot);
  const cleanup = (): void => {
    rmSync(root, { recursive: true, force: true });
  };

  const prManifestPath = join(input.cwd, "package.json");
  const prScripts = existsSync(prManifestPath) ? scriptsOf(readText(prManifestPath)) : undefined;
  const command = coverageTestCommand({
    baseScripts: input.baseManifest === undefined ? undefined : scriptsOf(input.baseManifest.text),
    prScripts,
    env,
  });
  if (command === undefined) {
    cleanup();
    return { runs: { base: undefined, pr: undefined }, cleanup, command: undefined };
  }

  // The build step comes from the same plan as the test command, so the coverage
  // check builds what `build-test` would build — and builds nothing when neither
  // side has a build script.
  const buildCommand = planFor({
    baseScripts: input.baseManifest === undefined ? {} : (scriptsOf(input.baseManifest.text) ?? {}),
    prScripts: prScripts ?? {},
    env,
  })?.buildCommand;

  const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const offline = env["FLAMA_OFFLINE"] !== undefined;
  const baseFiles = [
    ...(input.baseManifest === undefined ? [] : [input.baseManifest]),
    ...(input.baseLockfile === undefined ? [] : [input.baseLockfile]),
  ];

  const pr = await runSide(
    "pr",
    root,
    input.cwd,
    env,
    runCommand,
    command,
    buildCommand,
    timeoutMs,
    [],
    offline,
  );
  const base =
    input.baseManifest === undefined
      ? undefined
      : await runSide(
          "base",
          root,
          input.cwd,
          env,
          runCommand,
          command,
          buildCommand,
          timeoutMs,
          baseFiles,
          offline,
          input.workspaces,
        );

  return { runs: { base, pr }, cleanup, command };
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}
