/**
 * The handful of git reads Flama needs.
 *
 * Everything here is a *read*: nothing in this module writes to the repository,
 * checks anything out, or changes the index. It exists so the callers in
 * `src/core/` never assemble git command lines themselves — those arguments end
 * up running in a child process, and the ref comes from a pull request.
 *
 * Two rules the callers depend on:
 *
 * - `git` is invoked through `execFile` with an argument array, never through a
 *   shell, so a ref such as `origin/main; rm -rf /` is an argument, not a
 *   command. {@link isSafeRef} additionally refuses refs git would read as one
 *   of its own options (`-…`) or as a range.
 * - A git command that fails is a value (`{ ok: false, detail }`), never a
 *   thrown error and never empty output that a caller could read as "no
 *   changes". Reporting "nothing changed" after a failed read would be exactly
 *   the false pass this project must never produce.
 */

import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";

import type { LockfileBlocker } from "./lockfile-blockers.js";

const execFile = promisify(execFileCallback);

/** Lockfile diffing lists every changed file; a large lockfile churn is big. */
const MAX_BUFFER_BYTES = 64 * 1024 * 1024;

/** The result of one git command: its output, or why there is none. */
export type GitOutcome<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly detail: string };

/**
 * Whether `ref` can be handed to git as a revision.
 *
 * Rejects the empty ref, anything starting with `-` (git would read it as an
 * option), whitespace, the characters git reserves in a revision expression,
 * and `..`/`//` ranges. A rejected ref is not an error to throw: the caller
 * reports it as an unreadable base ref.
 */
export function isSafeRef(ref: string): boolean {
  if (ref.trim() === "" || ref.startsWith("-")) {
    return false;
  }
  if (/[\s~^:?*\\]/u.test(ref)) {
    return false;
  }
  return !ref.includes("..") && !ref.includes("//") && !ref.endsWith("/") && !ref.endsWith(".lock");
}

/** Runs `git` in `cwd` and captures its standard output. */
async function runGit(args: readonly string[], cwd: string): Promise<GitOutcome<string>> {
  try {
    const { stdout } = await execFile("git", [...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: MAX_BUFFER_BYTES,
    });
    return { ok: true, value: stdout };
  } catch (cause) {
    return { ok: false, detail: describeFailure(cause) };
  }
}

/** Splits `-z` output into entries, dropping the empty trailing field. */
function splitNul(stdout: string): string[] {
  return stdout.split("\0").filter((entry) => entry !== "");
}

/**
 * The repository root containing `cwd`, or a failure.
 *
 * Lockfile paths in a `package-lock.json` `packages` map are relative to the
 * repository root, so every read below is anchored there rather than at
 * whatever subdirectory the CLI happened to start in.
 */
export async function gitRepoRoot(cwd: string): Promise<GitOutcome<string>> {
  const result = await runGit(["rev-parse", "--show-toplevel"], cwd);
  if (!result.ok) {
    return { ok: false, detail: result.detail };
  }
  const root = result.value.trim();
  return root === ""
    ? { ok: false, detail: "git reported an empty repository root" }
    : { ok: true, value: root };
}

/**
 * Whether `ref` resolves to a commit in this repository.
 *
 * False covers both "no such ref" and "the object is not here" — a shallow
 * clone answers exactly that way for a base commit that exists upstream.
 */
export async function gitRefExists(ref: string, cwd: string): Promise<boolean> {
  const result = await runGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], cwd);
  return result.ok && result.value.trim() !== "";
}

/** Whether the repository is a shallow clone (`git clone --depth`). */
export async function gitIsShallow(cwd: string): Promise<boolean> {
  const result = await runGit(["rev-parse", "--is-shallow-repository"], cwd);
  return result.ok && result.value.trim() === "true";
}

/**
 * The content of `path` (repository-relative) at `ref`.
 *
 * Fails when the ref, the path, or the object is missing; the caller decides
 * whether that is "the base ref is unavailable" or "the base had no such file".
 */
export async function gitShowFile(
  path: string,
  ref: string,
  cwd: string,
): Promise<GitOutcome<string>> {
  return runGit(["show", `${ref}:${path}`], cwd);
}

/** The root-level entries of `ref` (file and directory names, no recursion). */
export async function gitListRootEntries(
  ref: string,
  cwd: string,
): Promise<GitOutcome<readonly string[]>> {
  const result = await runGit(["ls-tree", "--name-only", "-z", ref], cwd);
  return result.ok
    ? { ok: true, value: splitNul(result.value) }
    : { ok: false, detail: result.detail };
}

/**
 * Whether `path` (repository-relative) exists at `ref`.
 *
 * False means "not in that tree" — including a `ref` git will not resolve,
 * which is why a caller that needs the difference reads the file too: an empty
 * answer here is only meaningful next to the content, and a missing content is
 * an unknown rather than an absence.
 */
export async function gitFileExists(path: string, ref: string, cwd: string): Promise<boolean> {
  const result = await runGit(["ls-tree", "--name-only", "-z", ref, "--", path], cwd);
  return result.ok && result.value.trim() !== "";
}

/**
 * Paths that differ between `ref` and the working tree, staged or not.
 *
 * This is what tells Flama that a pull request touched `package.json`
 * without touching the lockfile — a state that must never read as "nothing
 * changed".
 */
export async function gitChangedFiles(
  ref: string,
  cwd: string,
): Promise<GitOutcome<readonly string[]>> {
  const result = await runGit(["diff", "--name-only", "-z", ref, "--"], cwd);
  return result.ok
    ? { ok: true, value: splitNul(result.value) }
    : { ok: false, detail: result.detail };
}

/**
 * Paths git does not track yet, ignoring the ones the repository ignores.
 *
 * `git diff` cannot see a new file, because a new file is not a difference
 * between two trees until something commits it. A pull request that *adds*
 * `package.json` is not a version bump, so the pull-request contents check has
 * to see it, and this is the only way.
 */
export async function gitUntrackedFiles(cwd: string): Promise<GitOutcome<readonly string[]>> {
  const result = await runGit(["ls-files", "--others", "--exclude-standard", "-z"], cwd);
  return result.ok
    ? { ok: true, value: splitNul(result.value) }
    : { ok: false, detail: result.detail };
}

/**
 * The files a clean checkout of the working tree would hold, relative to `cwd`:
 * tracked ones and new ones, without what the repository ignores.
 *
 * A build must not start from a previous build's output, and what git ignores is
 * exactly that: old output, incremental state, local settings.
 */
export async function gitWorkingFiles(cwd: string): Promise<GitOutcome<readonly string[]>> {
  const result = await runGit(
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    cwd,
  );
  return result.ok
    ? { ok: true, value: [...new Set(splitNul(result.value))] }
    : { ok: false, detail: result.detail };
}

/**
 * The difference between two folders below `cwd`, without the user's settings:
 * a pager, an external diff or an attribute must not change what is shown.
 */
export async function gitDiffFolders(
  cwd: string,
  before: string,
  after: string,
): Promise<GitOutcome<string>> {
  const args = ["diff", "--no-index", "--no-ext-diff", "--no-textconv", "--no-color"];
  try {
    const { stdout } = await execFile(
      "git",
      [...args, "--no-renames", "--text", "--unified=6", "--", before, after],
      {
        cwd,
        encoding: "utf8",
        maxBuffer: MAX_BUFFER_BYTES,
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      },
    );
    return { ok: true, value: stdout };
  } catch (cause) {
    // Exit code 1 says that there is a difference.
    const { code, stdout } = cause as { code?: unknown; stdout?: unknown };
    if (code === 1 && typeof stdout === "string" && stdout !== "")
      return { ok: true, value: stdout };
    return { ok: false, detail: describeFailure(cause) };
  }
}

/**
 * Why a base ref cannot be compared against — or nothing, when it can.
 *
 * Every ecosystem asks the same question of the same repository, so the answer
 * is written once: a ref git will not accept as a revision, a ref a shallow clone
 * does not contain, or a ref that resolves to no commit at all.
 */
export async function baseRefBlocker(
  ref: string,
  root: string,
): Promise<LockfileBlocker | undefined> {
  if (!isSafeRef(ref)) {
    return {
      kind: "base-ref-unavailable",
      ref,
      detail: "not a usable git revision",
      shallow: false,
    };
  }
  if (await gitRefExists(ref, root)) {
    return undefined;
  }
  const shallow = await gitIsShallow(root);
  return {
    kind: "base-ref-unavailable",
    ref,
    detail: shallow
      ? "this is a shallow clone, which does not contain the base commit"
      : "git cannot resolve it to a commit",
    shallow,
  };
}

/** A short, credential-free explanation of a failed git command. */
function describeFailure(cause: unknown): string {
  const message =
    typeof cause === "object" && cause !== null && "message" in cause
      ? String((cause as { message: unknown }).message)
      : String(cause);
  return message.replace(/\s+/gu, " ").trim();
}
