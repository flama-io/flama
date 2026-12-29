/**
 * `core/policy.ts` — the merge policy a repository states for itself.
 *
 * The policy is the repository's own statement of what Flama may and may
 * not decide on its own. It lives in a file at the root of the
 * repository, and **it is read from the base ref, never from the working tree**
 * — see `core/check-pr-contents.ts` for the reading side. That is the whole
 * point of a policy file: a pull request that could grant itself a wider
 * policy would let the least trusted actor in the pipeline write the rules.
 *
 * Two rules this module holds to:
 *
 * - **An unknown key is an error.** A misspelled `reportOlny` would otherwise be
 *   read as "not set", i.e. as the safe-looking default, and nobody would notice
 *   that the knob they meant to turn was ignored. Every key has to be one this
 *   module knows.
 * - **A value is validated, not coerced.** `"false"` is not `false`.
 *   Anything that is not the type and shape described here
 *   makes the whole policy invalid, and an invalid policy is an *error* — the
 *   command exits inconclusive rather than quietly falling back to the
 *   defaults.
 *
 * One more field decides whether a decision may be acted on by auto-merge at
 * all: `autoMerge`. A repository turns it on itself, by a human, in the file on
 * its base branch — Flama never turns it on for anybody, and the pull
 * request under check cannot turn it on for itself. It carries the bar the
 * repository sets for itself before the trial starts, and setting `enabled` to
 * `false` is the quick off: `merge` decisions become reviews until a human turns
 * it back on. An absent `autoMerge` states nothing and changes nothing — the
 * repository has simply not decided yet. See `docs/auto-merge.md`.
 *
 */

/** The file, at the repository root, that holds the policy. */
export const POLICY_FILE_NAME = ".flama.json";

/**
 * Whether auto-merge may act on this repository's decisions, and on what proof.
 *
 * A human writes and reads it in {@link POLICY_FILE_NAME} on the base branch —
 * the same reviewed file the rest of the policy lives in, never something the
 * pull request under check can change for itself.
 */
export interface AutoMergePolicy {
  /**
   * Whether auto-merge is turned on for this repository.
   *
   * `false` is the quick off: a `merge` decision is reported as a review, so
   * nothing merges until a human sets it back to `true`. It never takes a
   * refusal away — a `breaking` finding, a failed gate and an unreadable pull
   * request keep their exit code either way.
   */
  readonly enabled: boolean;
  /**
   * Security pull requests the trial has to run on before the bar is met.
   *
   * Set before the trial starts and counted by `flama audit`, which reads
   * what actually happened. `undefined` means the repository set no minimum, so
   * the bar can never be reported as met: an unset bar is not a met bar.
   */
  readonly minSecurityPrs: number | undefined;
  /**
   * Wrong `merge` decisions the trial tolerates. The audit is the one that
   * decides whether a decision was wrong; it reads zero as zero, not as unset.
   */
  readonly maxWrongMergeDecisions: number | undefined;
}

/** Keys {@link AutoMergePolicy} may hold. Anything else is a typo, never a default. */
const AUTO_MERGE_KEYS: readonly string[] = ["enabled", "minSecurityPrs", "maxWrongMergeDecisions"];

/** What a repository stated about itself, read from the base ref. */
export interface MergePolicy {
  /**
   * Report what the checks would have decided and never say merge.
   *
   * Default `false`. Set to `true` to run Flama alongside a merge queue
   * without handing it the wheel: the run reports what it *would* have decided
   * and every `merge` decision becomes `review`, so a human merges. It is a
   * launch mode, not a permission — it never takes a refusal away: a gate that
   * failed, a `breaking` finding and an unreadable pull request keep their exit
   * codes, and the checks about the code still decide.
   */
  readonly reportOnly: boolean;
  /**
   * Whether auto-merge is turned on for this repository, and the bar it set.
   *
   * `undefined` when the file says nothing about it, which is not the same as
   * `false`: the repository has not decided. A stated `enabled: false` turns
   * every `merge` decision into a review; see {@link AutoMergePolicy}.
   */
  readonly autoMerge: AutoMergePolicy | undefined;
}

/** The policy in force when a repository states nothing. */
export const DEFAULT_MERGE_POLICY: MergePolicy = {
  reportOnly: false,
  autoMerge: undefined,
};

/** The result of reading a policy: a policy, or the reasons it is not one. */
export type PolicyParseOutcome =
  | { readonly ok: true; readonly policy: MergePolicy }
  | { readonly ok: false; readonly reasons: readonly string[] };

/** Every key the policy may hold. Anything else is a typo or a smuggle. */
const KNOWN_KEYS: readonly string[] = ["reportOnly", "autoMerge"];

/** Keys that would be dangerous to walk into, however they were spelled. */
const POISONOUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Turns the text of a policy file into a {@link MergePolicy}.
 *
 * @returns the policy, or every reason the file is not one. An empty list of
 *   reasons never accompanies a failure: an invalid policy always says why.
 */
export function parseMergePolicy(text: string): PolicyParseOutcome {
  const reasons: string[] = [];
  const parsed = parseJson(text, POLICY_FILE_NAME);
  if (!parsed.ok) {
    return { ok: false, reasons: parsed.reasons };
  }
  const value = parsed.value;
  if (!isRecord(value)) {
    return {
      ok: false,
      reasons: [`${POLICY_FILE_NAME} must hold a JSON object, got ${describeKind(value)}`],
    };
  }
  for (const key of Object.keys(value)) {
    if (POISONOUS_KEYS.has(key)) {
      reasons.push(`${POLICY_FILE_NAME} contains a key that is not allowed: "${key}"`);
    } else if (!KNOWN_KEYS.includes(key)) {
      reasons.push(
        `${POLICY_FILE_NAME} has an unknown key "${key}": Flama would ignore it, and a knob it ignores is worse than no knob`,
      );
    }
  }
  readBoolean(value, "reportOnly", reasons);
  readAutoMerge(value, reasons);

  if (reasons.length > 0) {
    return { ok: false, reasons };
  }
  return {
    ok: true,
    policy: {
      reportOnly: value["reportOnly"] === true,
      autoMerge: autoMergeOf(value),
    },
  };
}

/** Whether a boolean key is present and the right type. */
function readBoolean(record: Record<string, unknown>, key: string, reasons: string[]): void {
  const value = record[key];
  if (value === undefined) {
    return;
  }
  if (typeof value !== "boolean") {
    reasons.push(
      `${POLICY_FILE_NAME} "${key}" must be true or false, got ${describeKind(value)}; a value Flama has to guess is not a setting`,
    );
  }
}

/**
 * Whether the `autoMerge` block is present and holds nothing Flama would
 * have to guess at.
 *
 * The block is the switch a human flips to let auto-merge act, so an unknown
 * key inside it is an error like any other: `"minSecurityPr": 30` would read as
 * "no minimum" and the trial would be judged against nothing.
 */
function readAutoMerge(record: Record<string, unknown>, reasons: string[]): void {
  const value = record["autoMerge"];
  if (value === undefined) {
    return;
  }
  if (!isRecord(value)) {
    reasons.push(
      `${POLICY_FILE_NAME} "autoMerge" must be an object with an "enabled", got ${describeKind(value)}`,
    );
    return;
  }
  for (const key of Object.keys(value)) {
    if (POISONOUS_KEYS.has(key)) {
      reasons.push(`${POLICY_FILE_NAME} "autoMerge" contains a key that is not allowed: "${key}"`);
    } else if (!AUTO_MERGE_KEYS.includes(key)) {
      reasons.push(
        `${POLICY_FILE_NAME} "autoMerge" has an unknown key "${key}": Flama would ignore it, and a bar it ignores is worse than no bar`,
      );
    }
  }
  readBoolean(value, "enabled", reasons);
  readCount(value, "minSecurityPrs", reasons);
  readCount(value, "maxWrongMergeDecisions", reasons);
}

/** Whether a count is stated as a whole number Flama can compare against. */
function readCount(record: Record<string, unknown>, key: string, reasons: string[]): void {
  const value = record[key];
  if (value === undefined) {
    return;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    reasons.push(
      `${POLICY_FILE_NAME} "autoMerge.${key}" must be a whole number of 0 or more, got ${describeKind(value)}`,
    );
  }
}

/** The auto-merge block as stated, `undefined` when the file says nothing. */
function autoMergeOf(record: Record<string, unknown>): AutoMergePolicy | undefined {
  const value = record["autoMerge"];
  if (!isRecord(value)) {
    return undefined;
  }
  const min = value["minSecurityPrs"];
  const max = value["maxWrongMergeDecisions"];
  return {
    enabled: value["enabled"] === true,
    minSecurityPrs: typeof min === "number" ? min : undefined,
    maxWrongMergeDecisions: typeof max === "number" ? max : undefined,
  };
}

/** Parses JSON and says what is wrong when it is not JSON. */
function parseJson(
  text: string,
  what: string,
): { ok: true; value: unknown } | { ok: false; reasons: readonly string[] } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reasons: [`${what} is not valid JSON: ${truncate(message)}`] };
  }
}

/** Whether the value is a plain object, and not an array or a null. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** What kind of JSON value something is, for a message a human can act on. */
function describeKind(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "a list";
  }
  return typeof value;
}

/** Shortens a value so one enormous field cannot fill the terminal. */
function truncate(text: string, max = 80): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}
