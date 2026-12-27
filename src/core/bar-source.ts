/**
 * `core/bar-source.ts` — where the bar a `flama audit` judges on comes from.
 *
 * The bar is what a maintainer set for themselves before the trial: how many
 * security pull requests have to be behind the decision, and how many wrong merge
 * decisions they will tolerate. It lives in `.flama.json` **on the base
 * branch**, which is the same file and the same ref `check` reads its policy
 * from — a branch being judged cannot set its own bar by editing it, and a bar
 * typed on a command line is one person's number rather than the repository's.
 *
 * So the audit reads the policy, and the command line only overrides it when the
 * person running the audit states a number explicitly. Every source produces one
 * line saying where the bar came from, because "the bar is met" means something
 * different depending on whose bar it was.
 *
 * A policy that is there but cannot be read stops the run: an audit that could not
 * read the bar has not judged against anything.
 */

import { type AuditBar } from "./decision-audit.js";
import { describePolicy, readMergePolicy, type PolicyReadOutcome } from "./policy-read.js";
import { type AutoMergePolicy } from "./policy.js";

/** The bar the caller asked for on the command line, with the ref to read from. */
export interface BarRequest {
  /** Base ref whose policy states the bar; absent when the caller gave no `--base`. */
  readonly base?: string | undefined;
  /** `--min-security-prs`, when it was stated. Overrides the policy. */
  readonly minSecurityPrs: number | undefined;
  /** `--max-wrong-merge-decisions`, when it was stated. Overrides the policy. */
  readonly maxWrongMergeDecisions: number | undefined;
}

/**
 * Reads a number the way the command line gives it.
 *
 * A value that is not a whole number of 0 or more is `undefined` with a reason
 * attached rather than a coerced default: a bar of `0` and a bar of `abc` must not
 * end up saying the same thing.
 */
export function parseBarFlag(
  value: string | undefined,
  what: string,
): { value: number | undefined; reason: string | undefined } {
  if (value === undefined) {
    return { value: undefined, reason: undefined };
  }
  if (!/^\d+$/.test(value.trim())) {
    return {
      value: undefined,
      reason: `--${what} must be a whole number of 0 or more, got '${value}'; a bar the audit has to guess is not a bar`,
    };
  }
  return { value: Number(value.trim()), reason: undefined };
}

/** The bar to judge on, one line about where it came from, or the reasons there is none. */
export type BarResolution =
  | { readonly ok: true; readonly bar: AuditBar; readonly source: string }
  | { readonly ok: false; readonly reasons: readonly string[] };

/**
 * Resolves the bar from the base-ref policy and the command line.
 *
 * `readPolicy` is injected so tests (and callers without a git repository) can say
 * what the policy states; it defaults to the same reader `check` uses.
 */
export async function resolveAuditBar(
  request: BarRequest,
  readPolicy: (baseRef: string, cwd: string) => Promise<PolicyReadOutcome> = readMergePolicy,
  cwd = "",
): Promise<BarResolution> {
  if (request.base === undefined) {
    return {
      ok: true,
      bar: {
        minSecurityPrs: request.minSecurityPrs,
        maxWrongMergeDecisions: request.maxWrongMergeDecisions ?? 0,
      },
      source:
        "no --base ref was given, so the bar was read from the command line only: the policy on the base branch is where a repository states its bar, and it was not read",
    };
  }

  const outcome = await readPolicy(request.base, cwd);
  if (outcome.status === "invalid") {
    const reasons = outcome.reasons.length > 0 ? [...outcome.reasons] : [describePolicy(outcome)];
    reasons.push(
      "the bar an audit judges on is the one stated in the policy at the base ref, and that policy could not be read",
    );
    return { ok: false, reasons };
  }

  return {
    ok: true,
    bar: barFrom(request, outcome.policy.autoMerge),
    source: describeSource(request, outcome),
  };
}

/** The policy's bar, with the command line overriding what it states. */
function barFrom(request: BarRequest, stated: AutoMergePolicy | undefined): AuditBar {
  return {
    minSecurityPrs: request.minSecurityPrs ?? stated?.minSecurityPrs,
    maxWrongMergeDecisions: request.maxWrongMergeDecisions ?? stated?.maxWrongMergeDecisions ?? 0,
  };
}

/** One line saying which of the two sources the numbers came from. */
function describeSource(request: BarRequest, outcome: PolicyReadOutcome): string {
  // Every line names the ref: "the base ref" is not a place anybody can look at,
  // while `origin/main` is one command away.
  if (outcome.status !== "base-ref") {
    return (
      `there is no ${outcome.path} at ${request.base} yet, so the bar came from the command line only: ` +
      "set autoMerge.minSecurityPrs in .flama.json on the base branch before the trial starts"
    );
  }
  if (outcome.policy.autoMerge === undefined) {
    return (
      `the policy at ${outcome.path} on ${request.base} states no autoMerge block, so the bar came from the command line only: ` +
      "a repository that sets no bar has not decided what it would take"
    );
  }
  const overridden =
    request.minSecurityPrs !== undefined || request.maxWrongMergeDecisions !== undefined
      ? "; the numbers given on the command line overrode what it states"
      : "";
  return `the bar was read from ${outcome.path} at ${request.base}${overridden}`;
}
