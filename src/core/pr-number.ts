/**
 * `core/pr-number.ts` — the pull request number `--pr` labels a decision with.
 *
 * `flama check --pr <number>` records which pull request a decision was
 * about, and `flama audit` matches decisions to outcomes by that number.
 * Commander hands an option's value over as a **string**, so the number is parsed
 * here rather than trusted: a decision recorded as `"pr": "42"` is one the audit's
 * own parser refuses (`log-parse.ts`), which would turn every documented
 * `--record … --pr 42` into a failed run.
 *
 * A value the audit would refuse is refused here, at the command line, with a
 * message that names the value: that is a use of the command, not a failure of
 * the checks, and it must not be discovered hours later when a log cannot be read.
 */

/**
 * Parses the text `--pr` was given.
 *
 * @returns the number, or one line saying what was wrong and what to write
 *   instead. A pull request number is a whole number of 1 or more: `042`, `-1`
 *   and `4.2` are all refused, because a log holding them cannot be matched to an
 *   outcome.
 */
export function parsePullRequestNumber(
  raw: string,
): { readonly ok: true; readonly value: number } | { readonly ok: false; readonly reason: string } {
  const text = raw.trim();
  if (!/^\d+$/.test(text)) {
    return {
      ok: false,
      reason: `--pr must be a pull request number, got '${raw}': write the number alone, e.g. --pr 42`,
    };
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 1) {
    return {
      ok: false,
      reason: `--pr must be a pull request number of 1 or more, got '${raw}'`,
    };
  }
  return { ok: true, value };
}
