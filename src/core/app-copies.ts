/**
 * Clean, installed copies of the application, for the checks that compare them.
 *
 * Both sides are the working tree's own files with either the base ref's
 * manifests or the pull request's, installed with `npm ci --ignore-scripts`. A
 * copy holds only what git would check out — never an ignored file — because a
 * stale `dist/` or an incremental build state carried into both copies would
 * make two builds look identical when neither had run.
 *
 * The working tree is only ever read from.
 */

import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { RunResult } from "./build-test-classify.js";
import type { CommandRunner } from "./build-test-spawn.js";
import { DEFAULT_COMMAND_TIMEOUT_MS } from "./build-test.js";
import { childEnvironment } from "./child-env.js";
import { scriptsOf } from "./coverage-run.js";
import { buildTestTimeoutMs } from "./env.js";
import { gitShowFile, gitWorkingFiles } from "./git.js";
import { diffLockfiles } from "./lockfile-diff.js";
import { parseLockfile } from "./lockfile-snapshot.js";
import type { MergePolicy } from "./policy.js";
import {
  readWorkspaceManifests,
  writeWorkspaceManifests,
  type WorkspaceManifests,
} from "./workspace-manifests.js";

export type Side = "base" | "pr";

/** Pointers for the checks that install; replaceable in tests. */
export interface AppCopyOptions {
  readonly runCommand?: CommandRunner;
  readonly env?: NodeJS.ProcessEnv;
  /** Parent of the throwaway trees; defaults to the OS temp dir. */
  readonly workRoot?: string;
}

/** What the two copies are made of. */
export interface AppSource {
  readonly cwd: string;
  readonly files: readonly string[];
  readonly lockfileName: string;
  readonly manifests: Readonly<Record<Side, { readonly manifest: string; readonly lock: string }>>;
  /** The base branch's manifests of the project's workspaces. */
  readonly workspaces: WorkspaceManifests;
  readonly scripts: Readonly<Record<Side, Readonly<Record<string, unknown>>>>;
  /** Lockfile paths of every package this pull request changes. */
  readonly changedPaths: ReadonlySet<string>;
}

/** Why there is nothing to compare, phrased as a check's evidence. */
export class AppCopyError extends Error {}

/**
 * Reads both sides' manifests and the list of files to copy.
 *
 * @throws AppCopyError when either side cannot be established.
 */
export async function readAppSource(cwd: string, baseRef: string): Promise<AppSource> {
  const lockfileName = ["package-lock.json", "npm-shrinkwrap.json"].find((name) =>
    existsSync(join(cwd, name)),
  );
  if (lockfileName === undefined) {
    throw new AppCopyError(
      "there is no package-lock.json, so `npm ci` has nothing to install from",
    );
  }
  const readBase = async (path: string): Promise<string> => {
    const found = await gitShowFile(path, baseRef, cwd);
    if (!found.ok) throw new AppCopyError(`${path} could not be read at ${baseRef}`);
    return found.value;
  };
  const files = await gitWorkingFiles(cwd);
  if (!files.ok) throw new AppCopyError(`git could not list the application's files`);

  const manifests = {
    base: { manifest: await readBase("package.json"), lock: await readBase(lockfileName) },
    pr: {
      manifest: readFileSync(join(cwd, "package.json"), "utf8"),
      lock: readFileSync(join(cwd, lockfileName), "utf8"),
    },
  };
  const base = parseLockfile(manifests.base.lock);
  const pr = parseLockfile(manifests.pr.lock);
  if (!base.ok || !pr.ok) throw new AppCopyError(`${lockfileName} is not a v2 or v3 lockfile`);
  const baseScripts = scriptsOf(manifests.base.manifest);
  const prScripts = scriptsOf(manifests.pr.manifest);
  if (baseScripts === undefined || prScripts === undefined) {
    throw new AppCopyError("package.json is not valid JSON");
  }
  return {
    cwd,
    files: files.value,
    lockfileName,
    manifests,
    workspaces: await readWorkspaceManifests(manifests.base.lock, manifests.pr.lock, (path) =>
      gitShowFile(path, baseRef, cwd),
    ),
    scripts: { base: baseScripts, pr: prScripts },
    changedPaths: new Set(
      diffLockfiles(base.snapshot, pr.snapshot).map((change) => change.lockfilePath),
    ),
  };
}

/** Writes one side into `target`, which must not exist yet. */
export function copyApp(source: AppSource, side: Side, target: string): void {
  mkdirSync(target, { recursive: true });
  for (const file of source.files) {
    if (file.split("/").includes("node_modules")) continue;
    const from = join(source.cwd, file);
    const stat = lstatSync(from, { throwIfNoEntry: false });
    if (stat === undefined) continue; // Deleted in the working tree, still in the index.
    if (stat.isDirectory()) {
      throw new AppCopyError(`${file} is a git submodule, which a clean copy cannot reproduce`);
    }
    const to = join(target, file);
    mkdirSync(dirname(to), { recursive: true });
    cpSync(from, to, { verbatimSymlinks: true });
  }
  const { manifest, lock } = source.manifests[side];
  writeFileSync(join(target, "package.json"), manifest);
  writeFileSync(join(target, source.lockfileName), lock);
  if (side === "base") writeWorkspaceManifests(target, source.workspaces);
}

/** The per-command time limit, from the same places the build-test check reads. */
export function commandTimeoutMs(policy: MergePolicy | undefined, env: NodeJS.ProcessEnv): number {
  return policy?.build?.timeoutMs ?? buildTestTimeoutMs(env) ?? DEFAULT_COMMAND_TIMEOUT_MS;
}

/**
 * Installs a copy with `npm ci`, lifecycle scripts off.
 *
 * @throws AppCopyError when the install does not finish cleanly.
 */
export async function installApp(
  directory: string,
  side: Side,
  runCommand: CommandRunner,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<void> {
  const offline = env["FLAMA_OFFLINE"] !== undefined;
  const result = await runCommand({
    command: "npm",
    args: ["ci", "--ignore-scripts", "--no-audit", "--no-fund", ...(offline ? ["--offline"] : [])],
    cwd: directory,
    env: childEnvironment(env),
    timeoutMs,
  });
  requireSuccess(result, `the ${side} side's install`);
}

/** @throws AppCopyError naming what a command that did not succeed was. */
export function requireSuccess(result: RunResult, what: string): void {
  if (result.timedOut) throw new AppCopyError(`${what} did not finish in time`);
  if (result.crashed || result.exitCode !== 0) throw new AppCopyError(`${what} did not succeed`);
}
