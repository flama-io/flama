/**
 * `core/policy-read.ts` — reading `.flama.json` out of a git ref.
 *
 * This used to live inside `core/check-pr-contents.ts`, which imports
 * `core/checks.ts` — and `core/checks.ts` imports the contents check. Reading
 * the policy is a *policy* question, not a check, and anything that needs it
 * (`check` and `audit`) now gets it from here instead of dragging the whole
 * check registry in behind it. A module that only reads a file should not
 * depend on the module that runs the checks, or the import order decides
 * whether the process starts at all.
 *
 * The rules the reader keeps are the ones a repository depends on:
 *
 *   - a file that is not there is not an error. A repository that states
 *     nothing is stated to be strict: `DEFAULT_MERGE_POLICY`, with a `detail`
 *     saying so, so the report can tell the difference out loud.
 *   - a file that is there but not usable is `{ status: "invalid" }` with the
 *     reasons, and every caller stops on it. A guess at what a repository meant
 *     is not a policy.
 *   - the ref is validated before it reaches git, so a value like
 *     `--upload-pack=…` is never handed to a subprocess.
 */

import { gitListRootEntries, gitRepoRoot, gitShowFile, isSafeRef } from "./git.js";
import { DEFAULT_MERGE_POLICY, POLICY_FILE_NAME, parseMergePolicy } from "./policy.js";
import type { MergePolicy } from "./policy.js";

/** What a repository states about itself, and where it came from. */
export type PolicyReadOutcome =
  | { readonly status: "base-ref"; readonly policy: MergePolicy; readonly path: string }
  | {
      readonly status: "absent";
      readonly policy: MergePolicy;
      readonly path: string;
      readonly detail: string;
    }
  | { readonly status: "invalid"; readonly path: string; readonly reasons: readonly string[] };

/** One line of the report the command prints. */
export function describePolicy(outcome: PolicyReadOutcome): string {
  switch (outcome.status) {
    case "base-ref":
      return `${outcome.path} read from the base ref`;
    case "absent":
      return outcome.detail;
    case "invalid":
      return `${outcome.path} is not a readable policy`;
  }
}

/**
 * Reads the merge policy at the base ref.
 *
 * A repository without a policy file gets {@link DEFAULT_MERGE_POLICY}, and says
 * so: the defaults are the strict ones, and a repository that states nothing is
 * stated to be strict. A policy file that is there but not one Flama can
 * use is `{ status: "invalid" }` — the command stops on it.
 */
export async function readMergePolicy(baseRef: string, cwd: string): Promise<PolicyReadOutcome> {
  if (!isSafeRef(baseRef)) {
    return {
      status: "invalid",
      path: POLICY_FILE_NAME,
      reasons: [`the base ref "${baseRef}" cannot be read as a revision, so no policy can be read`],
    };
  }
  const root = await gitRepoRoot(cwd);
  if (!root.ok) {
    return {
      status: "invalid",
      path: POLICY_FILE_NAME,
      reasons: [`the repository root could not be found, so no policy can be read: ${root.detail}`],
    };
  }
  const entries = await gitListRootEntries(baseRef, root.value);
  if (!entries.ok) {
    return {
      status: "invalid",
      path: POLICY_FILE_NAME,
      reasons: [
        `the tree of ${baseRef} could not be listed, so no policy can be read: ${entries.detail}`,
      ],
    };
  }
  if (!entries.value.includes(POLICY_FILE_NAME)) {
    return {
      status: "absent",
      policy: DEFAULT_MERGE_POLICY,
      path: POLICY_FILE_NAME,
      detail: `no ${POLICY_FILE_NAME} at ${baseRef}: the default policy is in force`,
    };
  }
  const content = await gitShowFile(POLICY_FILE_NAME, baseRef, root.value);
  if (!content.ok) {
    return {
      status: "invalid",
      path: POLICY_FILE_NAME,
      reasons: [`${POLICY_FILE_NAME} at ${baseRef} could not be read: ${content.detail}`],
    };
  }
  const parsed = parseMergePolicy(content.value);
  if (!parsed.ok) {
    return { status: "invalid", path: POLICY_FILE_NAME, reasons: parsed.reasons };
  }
  return { status: "base-ref", policy: parsed.policy, path: POLICY_FILE_NAME };
}
