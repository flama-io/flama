/**
 * Reading Flama's environment switches.
 *
 * The project convention is that every environment variable is prefixed with
 * `FLAMA_` (see `docs/configuration.md`) and that a switch is only
 * ever named to the user where code actually reads it. This module is the one
 * place the names live, so a reason string in the verdict table cannot promise
 * an opt-in nothing honours.
 */

/**
 * The variable a repository sets to allow merging the uncovered `tested` case.
 *
 * Read by the `check` command and named by the verdict in
 * `core/verdict.ts`, which refuses to merge a `tested` verdict whose tests left
 * reachable code unrun. Off by default.
 */
export const ALLOW_UNCOVERED_MERGE_ENV = "FLAMA_ALLOW_UNCOVERED_MERGE";

/**
 * The variable that sets the minimum age a release must have before a pull
 * request may merge it.
 *
 * Read by the trust check (`src/core/trust-policy.ts`). Defaults to seven days:
 * a release that has been published for a week has had a week of other people's
 * eyes on it, and a bad one is usually pulled or yanked by then. A freshly
 * published version is a review, never a merge, unless the base-branch policy
 * names it as an urgent exception.
 */
export const MIN_RELEASE_AGE_DAYS_ENV = "FLAMA_MIN_RELEASE_AGE_DAYS";

/**
 * The variable that names releases an urgent fix may waive the age rule for.
 *
 * Comma-separated `name@version` entries, read from the environment Flama
 * itself runs in — never from the pull request it checks. An exception waives
 * **only** the minimum-release-age rule: every other trust rule still applies to
 * an excepted release, and the report says when a waiver was used.
 *
 * This is the same mechanism as {@link ALLOWED_INSTALL_SCRIPTS_ENV}. Both would
 * be better placed in the policy file read from the base ref.
 */
export const URGENT_TRUST_EXCEPTIONS_ENV = "FLAMA_URGENT_TRUST_EXCEPTIONS";

/**
 * The variable that turns auto-merge off for a repository without a commit.
 *
 * The durable off switch is `autoMerge.enabled: false` in `.flama.json` on
 * the base branch, which is reviewed and stays on record. That needs a commit, so
 * there is a faster one for the moment a wrong `merge` decision is found: set this
 * to `1` and every `merge` decision is reported as a review until it is unset.
 * It only ever takes a merge away.
 */
export const DISABLE_AUTO_MERGE_ENV = "FLAMA_DISABLE_AUTO_MERGE";

/**
 * Reads an `FLAMA_` switch out of an environment record.
 *
 * Unset, empty, `0` and `false` are off; `1`, `true` and `yes` are on, in any
 * case. Anything else is off, so a typo in the value never opts a repository
 * into a merge by accident.
 */
export function isTruthy(value: string | undefined): boolean {
  if (value === undefined) {
    return false;
  }
  return ["1", "true", "yes"].includes(value.trim().toLowerCase());
}

/** Whether this environment allows merging the uncovered `tested` case. */
export function allowUncoveredMerge(env: NodeJS.ProcessEnv = process.env): boolean {
  // Read through the literal name rather than the constant, so the source scan
  // in `env-example.test.ts` sees the read and keeps `.env.example` honest.
  // `check.test.ts` sets the variable through the constant, so the two cannot
  // drift apart unnoticed.
  return isTruthy(env["FLAMA_ALLOW_UNCOVERED_MERGE"]);
}

/**
 * Whether the quick-off switch for auto-merge is set.
 *
 * Read through the literal name so the source scan in `env-example.test.ts` sees
 * the read and keeps `.env.example` honest, exactly as above.
 */
export function autoMergeDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isTruthy(env["FLAMA_DISABLE_AUTO_MERGE"]);
}

/**
 * The build command the build-test check runs, or `undefined` for the default.
 *
 * Without an override the check runs `npm run build` when either manifest
 * defines a `build` script. Set in the environment Flama itself runs in —
 * the workflow on the base branch, not the pull request.
 */
export function buildCommand(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return trimmedValue(env["FLAMA_BUILD_COMMAND"]);
}

/** The test command the build-test check runs, or `undefined` for the default. */
export function testCommand(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return trimmedValue(env["FLAMA_TEST_COMMAND"]);
}

/**
 * The package lifecycle scripts an install may run, by package name.
 *
 * Lifecycle scripts are off by default: the install step always passes
 * `--ignore-scripts`. A package that needs one (a native build, say) must be
 * named here, and only then is it rebuilt after the install. The list is
 * comma-separated and read from the trusted environment, never from the pull
 * request.
 */
export function allowedInstallScripts(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const raw = env["FLAMA_ALLOWED_INSTALL_SCRIPTS"];
  if (raw === undefined) {
    return [];
  }
  return raw
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
}

/**
 * How long one build or test command may run, or `undefined` for the default.
 *
 * A command that outlives its limit is killed and reported `inconclusive`,
 * never passed. Must be a positive integer number of milliseconds.
 */
export function buildTestTimeoutMs(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = trimmedValue(env["FLAMA_BUILD_TEST_TIMEOUT_MS"]);
  if (raw === undefined) {
    return undefined;
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return undefined;
  }
  return parsed;
}

/**
 * How much heap one check may use, in megabytes, or `undefined` for the default.
 *
 * The default is the runtime's own heap ceiling less headroom (see
 * `check-budgets.ts`), which is the right number for most machines; this is the
 * override for when it is not — a container whose memory limit is far below the
 * ceiling Node reports would otherwise be killed by the kernel before the
 * watchdog in the process could say anything. Must be a positive number.
 *
 * Read through the literal name, as everywhere else here, so the scan in
 * `env-example.test.ts` sees it.
 */
export function checkMemoryLimitMb(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = trimmedValue(env["FLAMA_CHECK_MEMORY_MB"]);
  if (raw === undefined) {
    return undefined;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return undefined;
  }
  return parsed;
}

/** A string that is present and not whitespace-only, or `undefined`. */
function trimmedValue(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}
