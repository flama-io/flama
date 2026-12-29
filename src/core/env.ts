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

/**
 * Whether the quick-off switch for auto-merge is set.
 *
 * Read through the literal name so the source scan in `env-example.test.ts` sees
 * the read and keeps `.env.example` honest.
 */
export function autoMergeDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isTruthy(env["FLAMA_DISABLE_AUTO_MERGE"]);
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
