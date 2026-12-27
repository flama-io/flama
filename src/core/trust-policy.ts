/**
 * `core/trust-policy.ts` — the two configuration values the trust check reads.
 *
 * They are: how old a release must be before a pull request may merge it, and
 * which releases an urgent fix is allowed to merge sooner. Both are **policy**,
 * not analysis: they change what the trust check is willing to accept, never how
 * it measures anything.
 *
 * The policy comes from the merge policy file read from the base ref
 * (`core/policy.ts`, read by `core/check-pr-contents.ts`) when the repository
 * has one, and from the environment Flama itself runs in when it does not —
 * never from the pull request being checked. A pull request must not be able to
 * grant itself an exception, which is why neither source is the working tree.
 *
 * Fail-safe on malformed input. A broken minimum-age value is reported as an
 * invalid policy, and the caller turns that into `unknown` for the whole trust
 * check — never into "no minimum". The same for an exception entry that is not
 * a `name@version`: an unreadable exception is a policy problem, and the check
 * stops rather than guessing which release it meant. A policy file is validated
 * as a whole before it reaches here, so the policy path cannot produce an
 * invalid value; the environment path can, and that is what this module catches.
 */

import { MIN_RELEASE_AGE_DAYS_ENV, URGENT_TRUST_EXCEPTIONS_ENV } from "./env.js";
import type { MergePolicy } from "./policy.js";

/** How old a release must be, in days, when nothing says otherwise. */
export const DEFAULT_MIN_RELEASE_AGE_DAYS = 7;

/** One day, in milliseconds, as every age arithmetic below converts to. */
export const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * The minimum age, or the reason the configured one cannot be used.
 *
 * `invalid` exists so a typo is a hard stop rather than a silent fallback to the
 * default: a repository that asked for ninety days must not quietly get seven.
 * `0` is invalid for the same reason in the other direction — it would remove the
 * age rule everywhere without any report saying so.
 */
export type MinimumAge =
  | { readonly status: "configured"; readonly days: number }
  | { readonly status: "invalid"; readonly reason: string };

/** Reads the minimum release age from the environment. */
export function readMinimumReleaseAge(env: NodeJS.ProcessEnv): MinimumAge {
  // Read by literal name so a source scan for environment reads sees it.
  const raw = env["FLAMA_MIN_RELEASE_AGE_DAYS"];
  if (raw === undefined || raw.trim() === "") {
    return { status: "configured", days: DEFAULT_MIN_RELEASE_AGE_DAYS };
  }
  const text = raw.trim();
  const days = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(days)) {
    return {
      status: "invalid",
      reason: `${MIN_RELEASE_AGE_DAYS_ENV} must be a whole number of days, got "${truncate(text)}"`,
    };
  }
  if (days > MAX_MIN_RELEASE_AGE_DAYS) {
    return {
      status: "invalid",
      reason: `${MIN_RELEASE_AGE_DAYS_ENV} of ${days} days is more than the ${MAX_MIN_RELEASE_AGE_DAYS} days this check can reason about`,
    };
  }
  if (days === 0) {
    // Zero would switch the age rule off for every release in the repository,
    // with nothing in any report saying so. The only way to merge a release
    // sooner than the policy wants is to name it, so that the report can name
    // it too.
    return {
      status: "invalid",
      reason: `${MIN_RELEASE_AGE_DAYS_ENV} must be at least 1 day: 0 would waive the age rule for every release without naming one — name the release in ${URGENT_TRUST_EXCEPTIONS_ENV} instead`,
    };
  }
  return { status: "configured", days };
}

/**
 * The largest minimum age the check reasons about.
 *
 * Above this, a release could have been published before JavaScript dates reach
 * back, and the arithmetic stops meaning anything. A bound is not a knob: it is
 * here to make a nonsense value an error instead of a pass.
 */
const MAX_MIN_RELEASE_AGE_DAYS = 36_500;

/**
 * A release an urgent fix may merge before it is old enough.
 *
 * `unknown` is a value the policy itself could not be parsed into: the trust
 * check turns that into an unknown result, because it cannot know which releases
 * it is allowed to waive.
 */
export type UrgentExceptions =
  | { readonly status: "read"; readonly releases: readonly string[] }
  | { readonly status: "invalid"; readonly reasons: readonly string[] };

/** Reads the urgent exceptions from the environment. */
export function readUrgentExceptions(env: NodeJS.ProcessEnv): UrgentExceptions {
  const raw = env["FLAMA_URGENT_TRUST_EXCEPTIONS"];
  if (raw === undefined) {
    return { status: "read", releases: [] };
  }
  const entries = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const malformed = entries.filter((entry) => !isReleaseRef(entry));
  if (malformed.length > 0) {
    return {
      status: "invalid",
      reasons: [
        "FLAMA_URGENT_TRUST_EXCEPTIONS entries must be written as name@version",
        ...malformed.map((entry) => `unreadable exception: "${truncate(entry)}"`),
      ],
    };
  }
  return { status: "read", releases: entries };
}

/**
 * The minimum release age the base-ref policy states.
 *
 * The policy bounds its own value (`core/policy.ts` refuses fewer than one day
 * and more than 36 500), so this cannot go invalid on a policy that parsed. It
 * returns the same shape as the environment reader so the trust check has one
 * thing to reason about.
 */
export function policyMinimumReleaseAge(policy: MergePolicy): MinimumAge {
  return { status: "configured", days: policy.minimumReleaseAgeDays };
}

/**
 * The urgent exceptions the base-ref policy states.
 *
 * Same reasoning: the policy validated each entry as a `name@version` when it
 * read the file, so an excepted release is one a human wrote in the base ref.
 */
export function policyUrgentExceptions(policy: MergePolicy): UrgentExceptions {
  return { status: "read", releases: policy.urgentExceptions };
}

/** Whether a policy entry names a release, and nothing else. */
export function isReleaseRef(entry: string): boolean {
  const at = entry.lastIndexOf("@");
  if (at <= 0 || at === entry.length - 1) {
    return false;
  }
  const name = entry.slice(0, at);
  const version = entry.slice(at + 1);
  // No whitespace anywhere, no range specifier: an entry names exactly one
  // release, so anything looser would be the check guessing what was meant.
  if (/\s/.test(entry) || version.startsWith("^") || version.startsWith("~")) {
    return false;
  }
  return name.length > 0 && version.length > 0;
}

/** Whether this release is the one the policy excepts. */
export function isUrgentException(
  exceptions: UrgentExceptions,
  name: string,
  version: string,
): boolean {
  if (exceptions.status !== "read") {
    return false;
  }
  return exceptions.releases.includes(`${name}@${version}`);
}

/** One line about the policy, so a report can name what it applied. */
export function describeMinimumAge(minimumAge: MinimumAge): string {
  if (minimumAge.status === "invalid") {
    return "minimum release age unreadable";
  }
  return `minimum release age ${String(minimumAge.days)} day${minimumAge.days === 1 ? "" : "s"}`;
}

/** A short value, for a message that must not echo a long or hostile string. */
function truncate(value: string, max = 40): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}
