/**
 * `core/policy.ts` — the merge policy a repository states for itself.
 *
 * The policy is the repository's own statement of what Flama may and may
 * not decide on its own: how new a release must be, which install scripts are
 * expected, what the app builds and what it ships, and which pull-request
 * contents may merge without a human. It lives in a file at the root of the
 * repository, and **it is read from the base ref, never from the working tree**
 * — see `core/check-pr-contents.ts` for the reading side. That is the whole
 * point of a policy file: a pull request that could grant itself a wider
 * policy would let the least trusted actor in the pipeline write the rules.
 *
 * Three rules this module holds to:
 *
 * - **An unknown key is an error.** A misspelled `reportOlny` would otherwise be
 *   read as "not set", i.e. as the safe-looking default, and nobody would notice
 *   that the knob they meant to turn was ignored. Every key has to be one this
 *   module knows.
 * - **A value is validated, not coerced.** `"false"` is not `false`, `0` days is
 *   not "no age rule". Anything that is not the type and shape described here
 *   makes the whole policy invalid, and an invalid policy is an *error* — the
 *   command exits inconclusive rather than quietly falling back to the
 *   defaults.
 * - **The defaults are the strict ones.** `allowUncoveredMerge` is `false`, so
 *   an upgrade whose changed files no check covered is reviewed unless the
 *   repository says otherwise; nothing here grants a merge by omission.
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
 * Which fields are consumed today is written down per field below. A field that
 * is parsed, validated and documented but not yet read by a check says so: it
 * is a promise about the shape of the file, not a claim that behaviour exists.
 *
 * Where the environment and the policy both speak, **the policy wins**: it is a
 * reviewed file in the repository that a pull request cannot edit, and the
 * environment variables stay as the source for repositories that have no policy
 * file yet.
 */

import { isReleaseRef } from "./trust-policy.js";

/** The file, at the repository root, that holds the policy. */
export const POLICY_FILE_NAME = ".flama.json";

/** The most days the age rule can reason about, same bound as the env reader. */
const MAX_MIN_RELEASE_AGE_DAYS = 36_500;
/** The smallest and largest timeout a configured command may ask for. */
const MIN_TIMEOUT_MS = 1_000;
/**
 * The most a single command may ask for: the build-and-test check's own budget.
 *
 * The registry gives up on the whole check at `BUILD_TEST_TIMEOUT_MS`
 * (`src/core/build-test.ts`) and reports `unknown`, so a per-command timeout
 * longer than that could never be honoured — it would only turn a clean
 * timeout-kill into a run that hangs past its budget and answers nothing. The
 * bound is the check's, not the policy's: a policy cannot widen it.
 */
const MAX_TIMEOUT_MS = 1_800_000;

/**
 * A package name the install-script allowlist may name.
 *
 * The same pattern the build-test check applies, so a policy file and the
 * environment are held to one rule rather than to whichever is more lenient.
 */
const PACKAGE_NAME_PATTERN = /^(@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * One command the policy lets the build and test checks run.
 *
 * `timeoutMs` is optional because the checks have their own default
 * (`CHECK_TIMEOUT_MS` and the build-test budget).
 */
export interface PolicyCommand {
  readonly command: string;
  readonly timeoutMs: number | undefined;
}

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
  /**
   * Whether an upgrade whose changed files no check covered may merge anyway.
   *
   * Default `false`, the refusal by default: an upgrade with files nobody read
   * is one nobody can say anything about.
   */
  readonly allowUncoveredMerge: boolean;
  /**
   * How old a release has to be before it may merge (days). Read by the trust
   * check; default seven.
   */
  readonly minimumReleaseAgeDays: number;
  /** Releases excepted from the age rule, as `name@version`. Read by the trust check. */
  readonly urgentExceptions: readonly string[];
  /**
   * Install scripts the build and test checks will let a tarball run. Read by
   * the build-test check; empty by default, which is why `--ignore-scripts` is
   * always passed.
   */
  readonly allowedInstallScripts: readonly string[];
  /**
   * Where the application's code starts, for the reachability check.
   *
   * Empty means "work it out from `package.json`", which only succeeds for the
   * plain cases. A list has to be complete: code started from an entry point it
   * leaves out is code the check never looks at.
   */
  readonly entryPoints: readonly string[];
  /**
   * What is deployed, for the build-output check.
   *
   * Everything the build produces and production serves or runs. Never guessed:
   * with a build step and an empty list the check answers `unknown`.
   */
  readonly deployedOutput: readonly string[];
  /** The build command, when it is not `npm run build`. Read by the build-test check. */
  readonly build: PolicyCommand | undefined;
  /** The test command, when it is not `npm run test`. Read by the build-test check. */
  readonly test: PolicyCommand | undefined;
}

/** The policy in force when a repository states nothing. */
export const DEFAULT_MERGE_POLICY: MergePolicy = {
  reportOnly: false,
  autoMerge: undefined,
  allowUncoveredMerge: false,
  minimumReleaseAgeDays: 7,
  urgentExceptions: [],
  allowedInstallScripts: [],
  entryPoints: [],
  deployedOutput: [],
  build: undefined,
  test: undefined,
};

/** The result of reading a policy: a policy, or the reasons it is not one. */
export type PolicyParseOutcome =
  | { readonly ok: true; readonly policy: MergePolicy }
  | { readonly ok: false; readonly reasons: readonly string[] };

/** Every key the policy may hold. Anything else is a typo or a smuggle. */
const KNOWN_KEYS: readonly string[] = [
  "reportOnly",
  "autoMerge",
  "allowUncoveredMerge",
  "minimumReleaseAgeDays",
  "urgentExceptions",
  "allowedInstallScripts",
  "entryPoints",
  "deployedOutput",
  "build",
  "test",
];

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
  readBoolean(value, "allowUncoveredMerge", reasons);
  readMinimumReleaseAge(value, reasons);
  readStringList(value, "urgentExceptions", reasons, { isReleaseRef: true });
  readStringList(value, "allowedInstallScripts", reasons, { isPackageName: true });
  readStringList(value, "entryPoints", reasons, { relativePath: true });
  readStringList(value, "deployedOutput", reasons, { relativePath: true });
  readCommand(value, "build", reasons);
  readCommand(value, "test", reasons);

  if (reasons.length > 0) {
    return { ok: false, reasons };
  }
  return {
    ok: true,
    policy: {
      reportOnly: value["reportOnly"] === true,
      autoMerge: autoMergeOf(value),
      allowUncoveredMerge: value["allowUncoveredMerge"] === true,
      minimumReleaseAgeDays:
        typeof value["minimumReleaseAgeDays"] === "number"
          ? value["minimumReleaseAgeDays"]
          : DEFAULT_MERGE_POLICY.minimumReleaseAgeDays,
      urgentExceptions: stringList(value, "urgentExceptions"),
      allowedInstallScripts: stringList(value, "allowedInstallScripts"),
      entryPoints: stringList(value, "entryPoints"),
      deployedOutput: stringList(value, "deployedOutput"),
      build: command(value, "build"),
      test: command(value, "test"),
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

/** Whether the age rule is stated as a whole number of days it can use. */
function readMinimumReleaseAge(record: Record<string, unknown>, reasons: string[]): void {
  const value = record["minimumReleaseAgeDays"];
  if (value === undefined) {
    return;
  }
  if (typeof value !== "number" || !Number.isInteger(value)) {
    reasons.push(
      `${POLICY_FILE_NAME} "minimumReleaseAgeDays" must be a whole number of days, got ${describeKind(value)}`,
    );
    return;
  }
  if (value < 1) {
    reasons.push(
      `${POLICY_FILE_NAME} "minimumReleaseAgeDays" must be at least 1 day: 0 would waive the age rule for every release without naming one`,
    );
  } else if (value > MAX_MIN_RELEASE_AGE_DAYS) {
    reasons.push(
      `${POLICY_FILE_NAME} "minimumReleaseAgeDays" of ${value} is more than the ${MAX_MIN_RELEASE_AGE_DAYS} days this check can reason about`,
    );
  }
}

/** Options for reading a list of strings out of the policy. */
interface ListRules {
  /** Entries have to name exactly one release, `name@version`. */
  readonly isReleaseRef?: boolean;
  /** Entries have to name a package, plain or `@scope/name`, and nothing else. */
  readonly isPackageName?: boolean;
  /** Entries have to be relative paths inside the repository. */
  readonly relativePath?: boolean;
}

/** Whether a string list is present, and the right shape. */
function readStringList(
  record: Record<string, unknown>,
  key: string,
  reasons: string[],
  rules: ListRules,
): void {
  const value = record[key];
  if (value === undefined) {
    return;
  }
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    reasons.push(
      `${POLICY_FILE_NAME} "${key}" must be a list of strings, got ${describeKind(value)}`,
    );
    return;
  }
  for (const entry of value) {
    if (entry.trim().length === 0) {
      reasons.push(`${POLICY_FILE_NAME} "${key}" holds an empty entry`);
    } else if (rules.isReleaseRef && !isReleaseRef(entry)) {
      reasons.push(
        `${POLICY_FILE_NAME} "${key}" entry "${entry}" is not a release: it has to be written as name@version`,
      );
    } else if (rules.isPackageName && !PACKAGE_NAME_PATTERN.test(entry)) {
      reasons.push(
        `${POLICY_FILE_NAME} "${key}" entry "${entry}" is not a package name: it has to be name or @scope/name, and nothing more`,
      );
    } else if (rules.relativePath && !isRelativePath(entry)) {
      reasons.push(
        `${POLICY_FILE_NAME} "${key}" entry "${entry}" is not a path inside the repository: Flama reads relative paths only`,
      );
    }
  }
}

/** Whether a command is present, and one command Flama can run. */
function readCommand(record: Record<string, unknown>, key: string, reasons: string[]): void {
  const value = record[key];
  if (value === undefined) {
    return;
  }
  if (!isRecord(value)) {
    reasons.push(
      `${POLICY_FILE_NAME} "${key}" must be an object with a "command", got ${describeKind(value)}`,
    );
    return;
  }
  const commandText = value["command"];
  if (typeof commandText !== "string" || commandText.trim().length === 0) {
    reasons.push(`${POLICY_FILE_NAME} "${key}" needs a "command" written as a non-empty string`);
  } else if (!isSingleCommand(commandText)) {
    reasons.push(
      `${POLICY_FILE_NAME} "${key}" must be one command, not a line: "${commandText}" would be handed to a shell, and a policy that can run anything is not a policy`,
    );
  }
  const timeout = value["timeoutMs"];
  if (timeout !== undefined) {
    if (typeof timeout !== "number" || !Number.isInteger(timeout)) {
      reasons.push(
        `${POLICY_FILE_NAME} "${key}" "timeoutMs" must be a whole number of milliseconds`,
      );
    } else if (timeout < MIN_TIMEOUT_MS || timeout > MAX_TIMEOUT_MS) {
      reasons.push(
        `${POLICY_FILE_NAME} "${key}" "timeoutMs" of ${timeout} is outside the ${MIN_TIMEOUT_MS}–${MAX_TIMEOUT_MS} milliseconds a command may be given`,
      );
    }
  }
}

/** The policy's list, empty when the key is absent. */
function stringList(record: Record<string, unknown>, key: string): readonly string[] {
  const value = record[key];
  return Array.isArray(value) ? (value as readonly string[]) : [];
}

/** The policy's command, `undefined` when the key is absent. */
function command(record: Record<string, unknown>, key: string): PolicyCommand | undefined {
  const value = record[key];
  if (!isRecord(value) || typeof value["command"] !== "string") {
    return undefined;
  }
  const timeout = value["timeoutMs"];
  return {
    command: value["command"],
    timeoutMs: typeof timeout === "number" && Number.isInteger(timeout) ? timeout : undefined,
  };
}

/**
 * Whether the text is one command rather than a line a shell would interpret.
 *
 * The policy is read from the base ref, which a human controls, so this is not
 * the only thing standing between a policy and an arbitrary process — but a
 * policy file is also the sort of thing people paste, and a pasted
 * `npm ci && rm -rf /` should be refused rather than run.
 */
function isSingleCommand(text: string): boolean {
  if (/[\n\r;|&$`<>\\]/.test(text) || text.trim() !== text) {
    return false;
  }
  return !text.startsWith("-");
}

/** Whether a path stays inside the repository it is written in. */
function isRelativePath(text: string): boolean {
  if (text.length === 0 || text.startsWith("/") || text.startsWith("\\") || text.includes("\\")) {
    return false;
  }
  const segments = text.split("/");
  if (segments.some((segment) => segment === ".." || segment.length === 0)) {
    return false;
  }
  // eslint-disable-next-line no-control-regex
  return !/[\u0000-\u001f]/.test(text);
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
