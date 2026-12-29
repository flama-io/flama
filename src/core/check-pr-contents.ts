/**
 * `core/check-pr-contents.ts` — the pull-request contents check: the reading side of `core/pr-contents.ts`.
 *
 * Three things happen here:
 *
 * - **The policy is read from the base ref** (by `core/policy-read.ts`, which
 *   this module no longer owns). Not from the working tree, not from the pull
 *   request: a pull request that could rewrite the rules it is judged by would
 *   let the least trusted actor in the pipeline write them. That reading lives in
 *   its own module because this one is part of the check registry, and a module
 *   that only reads a policy file should not have to import the registry to get
 *   it.
 * - **Both sides of every file are read from where they belong**: the base copy
 *   with `git show <ref>:<path>`, the pull request's from the working tree. A
 *   path git will not accept, or a file that cannot be read, becomes `unknown`.
 * - **The findings become a {@link CheckResult}** in the `pr-contents` gate
 *   category: `pass` only when every changed file is on the allowlist *and*
 *   nothing in the allowed ones went further than a dependency version.
 *
 * The check runs per changed package like the others, but the question it asks
 * is about the pull request, not about a package, so the answer is the same for
 * all of them — and `core/check.ts` also runs it once when a pull request
 * changes no dependency at all, because "no dependency changed" must not be a
 * way to sneak an unrelated file past the gate.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { CheckResult } from "../types.js";
import {
  gitChangedFiles,
  gitFileExists,
  gitRepoRoot,
  gitShowFile,
  gitUntrackedFiles,
  isSafeRef,
} from "./git.js";
import type { CheckContext, CheckRunner } from "./checks.js";
import { unknown } from "./checks.js";
import {
  classifyFiles,
  compareManifest,
  compareSnyk,
  baseName,
  DEFAULT_LOCKFILE,
  type Comparison,
  type Finding,
} from "./pr-contents.js";

/** The inputs the contents check needs. */
export interface PrContentsInputs {
  readonly baseRef: string;
  readonly cwd: string;
  /** The lockfile the run compares, the only one that may change. npm's by default. */
  readonly lockfile?: string | undefined;
}

/** What the contents check found, beyond the check result. */
export interface PrContentsReport {
  readonly result: CheckResult;
  /** Every file the pull request changes, in git's order. */
  readonly changedFiles: readonly string[];
}

/** Reads the files a pull request changes and answers whether they are allowed. */
export async function checkPullRequestContents(
  inputs: PrContentsInputs,
): Promise<PrContentsReport> {
  const { baseRef, cwd, lockfile = DEFAULT_LOCKFILE } = inputs;
  if (!isSafeRef(baseRef)) {
    return report(
      unknown(
        "pr-contents",
        `the base ref "${baseRef}" cannot be read as a revision, so the changed files are unknown`,
        ["the base ref is not one git can compare against"],
      ),
      [],
    );
  }
  const root = await gitRepoRoot(cwd);
  if (!root.ok) {
    return report(
      unknown(
        "pr-contents",
        "the changed files are unknown: the repository root could not be found",
        [root.detail],
      ),
      [],
    );
  }
  const tracked = await gitChangedFiles(baseRef, root.value);
  if (!tracked.ok) {
    return report(
      unknown("pr-contents", `the files changed against ${baseRef} could not be listed`, [
        tracked.detail,
      ]),
      [],
    );
  }
  // A file the pull request *adds* is not in a diff until it is committed, and
  // a new `package.json` is exactly the sort of thing this check has to see, so
  // the untracked files join the list. Failing to list them is `unknown` rather
  // than a smaller list: a shorter list is a pass nobody earned.
  const untracked = await gitUntrackedFiles(root.value);
  if (!untracked.ok) {
    return report(
      unknown("pr-contents", "the files the pull request adds could not be listed", [
        untracked.detail,
      ]),
      [],
    );
  }

  const files = [...new Set([...tracked.value, ...untracked.value])].sort();
  const { mergeable, outside } = classifyFiles(files, lockfile);
  const findings: Finding[] = [];
  const notes: string[] = [];

  for (const path of outside) {
    findings.push({
      level: "fail",
      detail: `${path} is not a file a dependency pull request may change`,
    });
  }
  if (outside.length > 0) {
    notes.push(
      `${outside.length} of ${files.length} changed files are outside the allowlist (${outside.slice(0, 3).join(", ")}${outside.length > 3 ? ", …" : ""})`,
    );
  }

  for (const path of mergeable) {
    const name = baseName(path);
    if (name === baseName(lockfile)) {
      notes.push(`${path} changed, which is the dependency change itself`);
      continue;
    }
    const comparison = await compareOne(root.value, baseRef, path);
    findings.push(...comparison.findings);
    notes.push(...comparison.notes);
  }

  return report(toCheckResult(files, findings, notes), files);
}

/** Reads one side of a file and compares it with the other. */
async function compareOne(root: string, baseRef: string, path: string): Promise<Comparison> {
  if (!isSafeRepoPath(path)) {
    return {
      findings: [
        {
          level: "unknown",
          detail: `${path} is not a path this check will read, so it was not compared`,
        },
      ],
      notes: [],
    };
  }
  const base = await readAtRef(root, baseRef, path);
  if (base.status === "error") {
    return {
      findings: [
        {
          level: "unknown",
          detail: `${path} could not be read at ${baseRef}, so what changed in it cannot be told: ${base.detail}`,
        },
      ],
      notes: [],
    };
  }
  const head = await readInTree(root, path);
  if (head.status === "error") {
    return {
      findings: [
        {
          level: "unknown",
          detail: `${path} in the working tree could not be read, so what changed in it cannot be told: ${head.detail}`,
        },
      ],
      notes: [],
    };
  }
  // A file that is not on one side is `undefined`, not an error: the comparison
  // functions report the addition or the deletion themselves.
  const baseText = base.status === "read" ? base.text : undefined;
  const headText = head.status === "read" ? head.text : undefined;
  if (baseName(path) === ".snyk") {
    return compareSnyk(path, baseText, headText);
  }
  return compareManifest(path, baseText, headText);
}

/** Whether a path is one this check will hand to git and the file system. */
function isSafeRepoPath(path: string): boolean {
  if (path.length === 0 || path.startsWith("/") || path.startsWith("-") || path.includes("\\")) {
    return false;
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(path)) {
    return false;
  }
  return !path.split("/").some((segment) => segment === ".." || segment === "");
}

/** The text of a file at a ref, or why it could not be had. */
type BaseSide =
  | { readonly status: "read"; readonly text: string }
  | { readonly status: "absent" }
  | { readonly status: "error"; readonly detail: string };

async function readAtRef(root: string, ref: string, path: string): Promise<BaseSide> {
  const exists = await gitFileExists(path, ref, root);
  if (!exists) {
    return { status: "absent" };
  }
  const shown = await gitShowFile(path, ref, root);
  return shown.ok
    ? { status: "read", text: shown.value }
    : { status: "error", detail: shown.detail };
}

/** The text of a file in the working tree, or why it could not be had. */
type HeadSide =
  | { readonly status: "read"; readonly text: string }
  | { readonly status: "absent" }
  | { readonly status: "error"; readonly detail: string };

async function readInTree(root: string, path: string): Promise<HeadSide> {
  try {
    return { status: "read", text: await readFile(join(root, path), "utf8") };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { status: "absent" };
    }
    return { status: "error", detail: error instanceof Error ? error.message : String(error) };
  }
}

/** Turns the findings into one {@link CheckResult}. */
function toCheckResult(
  files: readonly string[],
  findings: readonly Finding[],
  notes: readonly string[],
): CheckResult {
  const failures = findings.filter((finding) => finding.level === "fail");
  const unknowns = findings.filter((finding) => finding.level === "unknown");
  if (failures.length > 0) {
    return {
      check: "pr-contents",
      category: "pr-contents",
      status: "fail",
      evidence: summarizeFailures(files, failures),
      reasons: failures.map((finding) => finding.detail),
      findings: notes.map((note) => ({
        status: "information" as const,
        kind: "pull-request-contents",
        message: note,
        locations: [],
        reasons: [],
      })),
    };
  }
  if (unknowns.length > 0) {
    return unknown(
      "pr-contents",
      "what the pull request changes could not be fully read, so whether it stays inside the policy is unknown",
      [...unknowns.map((finding) => finding.detail), ...notes],
    );
  }
  return {
    check: "pr-contents",
    category: "pr-contents",
    status: "pass",
    evidence: summarizePass(files),
  };
}

/** The evidence line for a pull request that is out of policy. */
function summarizeFailures(files: readonly string[], failures: readonly Finding[]): string {
  // The first finding is the one worth reading first: git lists paths in tree
  // order, and a reviewer opening the pull request wants the file name, not a
  // count of files.
  void files;
  return failures[0]!.detail;
}

/** The evidence line for a pull request that stayed inside the policy. */
function summarizePass(files: readonly string[]): string {
  if (files.length === 0) {
    return "nothing differs from the base ref: the pull request changes no file";
  }
  const listed =
    files.length <= 4
      ? files.join(", ")
      : `${files.slice(0, 4).join(", ")} and ${files.length - 4} more`;
  return `the pull request changes only ${listed}`;
}

/** Wraps a check result with the file list. */
function report(result: CheckResult, changedFiles: readonly string[]): PrContentsReport {
  return { result, changedFiles };
}

/**
 * The registry entry for this check.
 *
 * The question is about the pull request rather than the package, so the
 * package's own fields play no part: the same answer comes back for every
 * changed package, and the pull request takes the worst of them, which here is
 * the same one N times over.
 */
export const runPrContentsCheck: CheckRunner = async (context: CheckContext) =>
  (
    await checkPullRequestContents({
      baseRef: context.baseRef,
      cwd: context.cwd,
      lockfile: context.lockfile,
    })
  ).result;
