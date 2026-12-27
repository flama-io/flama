/**
 * Compiling the application twice: once against the base ref, once against the
 * working tree.
 *
 * Both sides are copies of one working tree under the OS temp directory, each
 * with its own installed dependencies — the base copy with the base ref's
 * lockfile, the working copy with the pull request's. Only the dependencies
 * differ, so a difference in what the compiler says is a difference in what the
 * upgrade did to the app.
 *
 * Never installing into, or running anything from, the working tree: lifecycle
 * scripts are never run at all — this comparison needs the package files, not a
 * compiled native module — so `FLAMA_ALLOWED_INSTALL_SCRIPTS` does not apply
 * here.
 *
 * Every failure comes back as a {@link TypeCompileStatus} of `unknown` with a
 * reason: there is no exception path out of here, because a check that throws
 * tells a reader nothing.
 *
 * This module stops at the comparison. Turning it into findings is
 * `check-type-compile.ts`, and remembering it for the rest of the run is
 * `type-compile-cache.ts`.
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { childEnvironment } from "./child-env.js";
import { spawnRunner, type CommandRunner } from "./build-test-spawn.js";
import { gitShowFile, type GitOutcome } from "./git.js";
import { readWorkspaceManifests, writeWorkspaceManifests } from "./workspace-manifests.js";
import { detectChangedPackages, type ChangedPackagesResult } from "./lockfile-diff.js";
import { loadTsProject, type TsProject } from "./ts-project.js";
import { compileApp, type TsCompileOutcome } from "./ts-compile.js";
import {
  changedSymbolTypes,
  diffTsCompile,
  type ChangedSymbolType,
  type TsCompileDiff,
} from "./ts-compile-diff.js";
import type { CheckContext } from "./checks.js";

/** How long the whole comparison may take before it is reported `unknown`. */
export const TYPE_COMPILE_TIMEOUT_MS = 1_800_000;

/** How long one `npm ci` may run before it is killed. */
export const TYPE_COMPILE_INSTALL_TIMEOUT_MS = 600_000;

/** Directory names never copied into the throwaway trees. */
const COPY_EXCLUSIONS = new Set(["node_modules", ".git"]);

/** Lockfile names this check installs from, in the order they are looked for. */
const LOCKFILES = ["package-lock.json", "npm-shrinkwrap.json"] as const;

/** How the comparison ended. */
export type TypeCompileStatus =
  /** Both sides were compiled and compared. */
  | "compared"
  /** One side could not be compiled, installed, or read: nothing is known. */
  | "unknown"
  /** The app is not a TypeScript app, so there is nothing to compile. */
  | "not-applicable";

/** What the two sides said about the app. */
export interface TypeCompileComparison {
  readonly status: TypeCompileStatus;
  /** Why nothing could be compared, when nothing was. */
  readonly reasons: readonly string[];
  /** The comparison itself; `undefined` unless `status` is `compared`. */
  readonly diff: TsCompileDiff | undefined;
  /** Type changes of the changed packages that caused no new error. */
  readonly typeChanges: readonly ChangedSymbolType[];
  /** The changed packages every finding is attributed against. */
  readonly changedPackages: readonly string[];
  /** Errors on each side, for the evidence line. */
  readonly totals: { readonly base: number; readonly target: number } | undefined;
}

/** Injection points, so tests can drive this without npm or a compiler. */
export interface TypeCompileOptions {
  /** Replaces the child process runner used for the two installs. */
  readonly runCommand?: CommandRunner;
  /** Replaces the lockfile diff; used by tests. */
  readonly readChangedPackages?: (
    cwd: string,
    baseRef: string,
    lockfile: string,
  ) => Promise<ChangedPackagesResult>;
  /** Replaces `git show <ref>:<path>`; used by tests. */
  readonly readBaseFile?: (path: string, ref: string, cwd: string) => Promise<GitOutcome<string>>;
  /** The parent environment; defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Where the throwaway trees are made; defaults to the OS temp directory. */
  readonly workRoot?: string;
  /** How long one install may run. */
  readonly installTimeoutMs?: number;
}

/** One install, and whether it succeeded. */
interface InstallOutcome {
  readonly ok: boolean;
  readonly detail: string;
}

function mkdtempSafe(workRoot: string | undefined): string {
  const parent = workRoot ?? tmpdir();
  mkdirSync(parent, { recursive: true });
  return mkdtempSync(join(parent, "flama-type-compile-"));
}

/** The lockfile the working tree installs from, when there is one. */
function lockfileIn(directory: string): string | undefined {
  return LOCKFILES.find((name) => existsSync(join(directory, name)));
}

/**
 * Compares the app on both sides.
 *
 * Reads the working tree, installs both sides into throwaway copies, and removes
 * the copies however it ends. Every failure comes back as a reason: there is no
 * exception path out of here, because a check that throws tells a reader nothing.
 */
export async function compareSides(
  context: CheckContext,
  options: TypeCompileOptions,
): Promise<TypeCompileComparison> {
  const { cwd, baseRef, log } = context;
  const env = options.env ?? process.env;
  const runCommand = options.runCommand ?? spawnRunner;
  const readChangedPackages =
    options.readChangedPackages ??
    ((cwd: string, baseRef: string, lockfile: string) =>
      detectChangedPackages({ cwd, baseRef, lockfile }));
  const readBaseFile = options.readBaseFile ?? gitShowFile;
  const installTimeoutMs = options.installTimeoutMs ?? TYPE_COMPILE_INSTALL_TIMEOUT_MS;

  // 1. A TypeScript app only. A JavaScript app has no compiler to compare, and
  //    "nothing to check" is not the same as "nothing wrong".
  const project = loadTsProject(cwd);
  if (!project.isTypeScript) {
    return {
      status: "not-applicable",
      reasons: [
        `${cwd} is not a TypeScript app: no tsconfig.json and no TypeScript source, so there is nothing to compile`,
      ],
      diff: undefined,
      typeChanges: [],
      changedPackages: [],
      totals: undefined,
    };
  }

  // 2. The changed packages, so an error can be linked to one of them. The
  //    lockfiles are the record of what the pull request changed.
  const lockfileName = lockfileIn(cwd);
  if (lockfileName === undefined) {
    return {
      status: "unknown",
      reasons: [
        "there is no package-lock.json or npm-shrinkwrap.json in the working tree, so `npm ci` has nothing to install from",
      ],
      diff: undefined,
      typeChanges: [],
      changedPackages: [],
      totals: undefined,
    };
  }
  const changed = await readChangedPackages(cwd, baseRef, lockfileName);
  if (changed.outcome !== "compared") {
    return {
      status: "unknown",
      reasons: [changed.message],
      diff: undefined,
      typeChanges: [],
      changedPackages: [],
      totals: undefined,
    };
  }
  const changedPackages = [...new Set(changed.changes.map((entry) => entry.name))];

  // 3. The base side's manifest and lockfile, from the base ref only. The
  //    working tree's own copies stay as they are: they are what the pull request
  //    proposes. Both files, because `npm ci` verifies the lockfile against the
  //    manifest beside it — a pull request that bumps a range would otherwise fail
  //    the base install on the mismatch, and the check would answer `unknown` on
  //    an ordinary upgrade.
  const baseLockfile = await readBaseFile(lockfileName, baseRef, cwd);
  if (!baseLockfile.ok) {
    return {
      status: "unknown",
      reasons: [`the base ref's ${lockfileName} could not be read: ${baseLockfile.detail}`],
      diff: undefined,
      typeChanges: [],
      changedPackages,
      totals: undefined,
    };
  }
  const baseManifest = await readBaseFile("package.json", baseRef, cwd);
  if (!baseManifest.ok) {
    return {
      status: "unknown",
      reasons: [`the base ref's package.json could not be read: ${baseManifest.detail}`],
      diff: undefined,
      typeChanges: [],
      changedPackages,
      totals: undefined,
    };
  }

  const workspaces = await readWorkspaceManifests(
    baseLockfile.value,
    readFileSync(join(cwd, lockfileName), "utf8"),
    (path) => readBaseFile(path, baseRef, cwd),
  );

  // 4. Two copies of the working tree. The tree itself is only ever read from.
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
    // The base copy gets the base ref's manifest and lockfile together, so
    // `npm ci` there installs the versions being upgraded from and finds a
    // lockfile that matches its manifest.
    writeFileSync(join(baseDir, "package.json"), baseManifest.value);
    writeFileSync(join(baseDir, lockfileName), baseLockfile.value);
    writeWorkspaceManifests(baseDir, workspaces);

    const installArgs = ["ci", "--ignore-scripts", "--no-audit", "--no-fund"];
    if (env["FLAMA_OFFLINE"] !== undefined) installArgs.push("--offline");

    const install = async (side: string, dir: string): Promise<InstallOutcome> => {
      log(`installing the ${side} side's dependencies in the ${side} copy`);
      const result = await runCommand({
        command: "npm",
        args: installArgs,
        cwd: dir,
        env: childEnvironment(env),
        timeoutMs: installTimeoutMs,
      });
      if (result.timedOut) {
        return {
          ok: false,
          detail: `the ${side} side's install timed out after ${String(installTimeoutMs)}ms`,
        };
      }
      if (result.crashed || result.exitCode !== 0) {
        return {
          ok: false,
          detail: `the ${side} side's install did not succeed (exit ${String(result.exitCode)}, timed out: ${String(result.timedOut)})`,
        };
      }
      return { ok: true, detail: "" };
    };

    const baseInstall = await install("base", baseDir);
    if (!baseInstall.ok) {
      return {
        status: "unknown",
        reasons: [baseInstall.detail],
        diff: undefined,
        typeChanges: [],
        changedPackages,
        totals: undefined,
      };
    }
    const prInstall = await install("pr", prDir);
    if (!prInstall.ok) {
      return {
        status: "unknown",
        reasons: [prInstall.detail],
        diff: undefined,
        typeChanges: [],
        changedPackages,
        totals: undefined,
      };
    }

    // 5. Both sides through the same compiler, then the comparison. The file list
    //    is app-relative, so one load serves both copies; only the root differs,
    //    and it is what decides whether the side has its dependencies.
    const sides = {
      base: {
        appDir: baseDir,
        result: compileApp({ appDir: baseDir, project: inSide(project, baseDir) }),
      },
      target: {
        appDir: prDir,
        result: compileApp({ appDir: prDir, project: inSide(project, prDir) }),
      },
    };
    const base = sides.base.result;
    const target = sides.target.result;
    if (base.status !== "compiled" || target.status !== "compiled") {
      const problems = [
        ...(base.status === "problem" ? base.problems : []),
        ...(target.status === "problem" ? target.problems : []),
      ];
      return {
        status: "unknown",
        reasons: problems.map((found) => `${found.file}: ${found.reason}`),
        diff: undefined,
        typeChanges: [],
        changedPackages,
        totals: undefined,
      };
    }

    const request = { changedPackages, base: sides.base, target: sides.target };
    const diff = diffTsCompile(request);
    if (diff.status !== "compared") {
      return {
        status: "unknown",
        reasons: [`${diff.problem.side}: ${diff.problem.reason}`],
        diff: undefined,
        typeChanges: [],
        changedPackages,
        totals: undefined,
      };
    }
    const types = changedSymbolTypes(request);

    return {
      status: "compared",
      reasons: types.status === "problem" ? [types.reason] : [],
      diff: diff.diff,
      typeChanges: types.status === "compared" ? types.symbols : [],
      changedPackages,
      totals: {
        base: countErrors(sides.base.result),
        target: countErrors(sides.target.result),
      },
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * The same project, read as if it were loaded from `directory`.
 *
 * One load serves both copies because the source list is app-relative; the root
 * is the part that differs, and it is what decides whether a side has its
 * dependencies installed.
 *
 * `tsConfigPath` stays absolute in the working tree, so anything the config
 * resolves against its own directory — `extends`, `paths`, an alias like `@/*` —
 * is read from there, not from the copy. Both sides then compile the same sources,
 * which is what this check wants: the only thing that differs between them is the
 * versions of the dependencies each one installed.
 */
function inSide(project: TsProject, directory: string): TsProject {
  return { ...project, root: directory };
}

/** How many errors one side reported, or `undefined` when it reported none. */
function countErrors(result: TsCompileOutcome): number {
  return result.status === "compiled" ? result.errors.length : 0;
}
