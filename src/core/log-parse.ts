/**
 * `core/log-parse.ts` — reading the three append-only files the audit runs on.
 *
 * The parsers live next to the writers: `decision-log.ts` writes the decision log
 * and imports the reader from here, and the audit command reads through the same
 * functions. What one file writes and another reads is therefore one format by
 * construction, not by agreement between two of them.
 *
 * All three files are one JSON object per line, and all three are read by the same
 * rule: a blank line is not a record, but any other line that does not read is the
 * whole file's problem rather than a line to skip. A log the audit reads as "four
 * decisions" when the fifth is corrupt would report a bar it has not earned.
 *
 * Nothing here reads the network, git or the clock: parsing is pure, so the same
 * file always parses the same way.
 */

import {
  DECISION_OUTCOMES,
  type DecisionOutcome,
  type DecisionPackage,
  type DecisionRecord,
  type MergeDecision,
  type OutcomeRecord,
} from "../types.js";

/** Keys a decision line may hold. Anything else is a typo, never a default. */
const DECISION_KEYS: readonly string[] = [
  "repository",
  "pr",
  "security",
  "decision",
  "decisionBeforeSwitches",
  "verdict",
  "exitCode",
  "packages",
  "reportOnly",
  "checkedAt",
];

/** Keys an outcome line may hold. */
const OUTCOME_KEYS: readonly string[] = ["pr", "name", "toVersion", "outcome", "source", "at"];

/** A case in the regression suite, as far as the audit needs to know it. */
export interface RegressionCase {
  /** The case id, e.g. `express-4-5`. */
  readonly id: string;
  readonly packageName: string;
  readonly fromVersion: string | undefined;
  readonly toVersion: string | undefined;
}

/** A parsed log: the records it holds, or the reasons it is not one. */
export interface ParseOutcome<T> {
  readonly ok: true;
  readonly records: readonly T[];
  readonly lines: number;
}

/** A log that is not a log, and every reason why. */
export interface ParseFailure {
  readonly ok: false;
  readonly reasons: readonly string[];
}

/**
 * Reads a decision log: one JSON object per line.
 *
 * A line that is not one is the whole file's problem, not a line to skip: a log
 * the audit reads as "four decisions" when the fifth line is corrupt would report
 * a bar it has not earned.
 */
export function parseDecisionLog(text: string): ParseOutcome<DecisionRecord> | ParseFailure {
  return parseLog(text, "decision", readDecisionRecord);
}

/** Reads an outcome log, by the same rule as a decision log. */
export function parseOutcomeLog(text: string): ParseOutcome<OutcomeRecord> | ParseFailure {
  return parseLog(text, "outcome", readOutcomeRecord);
}

/**
 * Reads a log line by line.
 *
 * Blank lines are ignored — a trailing newline should not make a file unreadable —
 * and every other bad line stops the read.
 */
function parseLog<T>(
  text: string,
  what: string,
  read: (value: unknown, line: number) => { ok: true; value: T } | { ok: false; reason: string },
): ParseOutcome<T> | ParseFailure {
  const reasons: string[] = [];
  const records: T[] = [];
  let lines = 0;
  const raw = text.split("\n");
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index] as string;
    if (entry.trim().length === 0) {
      continue;
    }
    lines += 1;
    const number = index + 1;
    let value: unknown;
    try {
      value = JSON.parse(entry);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      reasons.push(`${what} log line ${number} is not valid JSON: ${truncate(message)}`);
      continue;
    }
    const parsed = read(value, number);
    if (parsed.ok) {
      records.push(parsed.value);
    } else {
      reasons.push(parsed.reason);
    }
  }
  if (reasons.length > 0) {
    return { ok: false, reasons };
  }
  return { ok: true, records, lines };
}

/** Reads one decision line. */
function readDecisionRecord(
  value: unknown,
  line: number,
): { ok: true; value: DecisionRecord } | { ok: false; reason: string } {
  const prefix = `decision log line ${line}`;
  if (!isRecord(value)) {
    return { ok: false, reason: `${prefix} is ${describeKind(value)}, expected an object` };
  }
  for (const key of Object.keys(value)) {
    if (!DECISION_KEYS.includes(key)) {
      return {
        ok: false,
        reason: `${prefix} has an unknown key "${key}": the audit would ignore it`,
      };
    }
  }
  if (value["decision"] !== "merge" && value["decision"] !== "review") {
    return {
      ok: false,
      reason: `${prefix} "decision" must be "merge" or "review", got ${describeKind(value["decision"])}`,
    };
  }
  // Optional, and read as the capped decision when absent: a line written before
  // the field existed carries nothing else, and inventing one for it would say the
  // checks decided a merge on a line that never claimed to.
  if (
    value["decisionBeforeSwitches"] !== undefined &&
    value["decisionBeforeSwitches"] !== "merge" &&
    value["decisionBeforeSwitches"] !== "review"
  ) {
    return {
      ok: false,
      reason: `${prefix} "decisionBeforeSwitches" must be "merge" or "review", got ${describeKind(value["decisionBeforeSwitches"])}`,
    };
  }
  if (typeof value["exitCode"] !== "number" || !Number.isInteger(value["exitCode"])) {
    return { ok: false, reason: `${prefix} "exitCode" must be a whole number` };
  }
  const checkedAt = value["checkedAt"];
  if (typeof checkedAt !== "string" || Number.isNaN(Date.parse(checkedAt))) {
    return {
      ok: false,
      reason: `${prefix} "checkedAt" must be an ISO timestamp, so a decision can be put in order against what happened`,
    };
  }
  const pr = readOptionalNumber(value["pr"]);
  if (value["pr"] !== undefined && pr === undefined) {
    return { ok: false, reason: `${prefix} "pr" must be a whole pull request number` };
  }
  const security = value["security"];
  if (security !== undefined && typeof security !== "boolean") {
    return {
      ok: false,
      reason: `${prefix} "security" must be true or false, got ${describeKind(security)}`,
    };
  }
  if (typeof value["reportOnly"] !== "boolean") {
    return { ok: false, reason: `${prefix} "reportOnly" must be true or false` };
  }
  const repository = readOptionalString(value["repository"]);
  const verdict = readOptionalString(value["verdict"]);
  const packages = readPackages(value["packages"]);
  if (packages === undefined) {
    return {
      ok: false,
      reason: `${prefix} "packages" must be a list of name and, when there is one, fromVersion and toVersion`,
    };
  }
  return {
    ok: true,
    value: {
      ...(repository === undefined ? {} : { repository }),
      ...(pr === undefined ? {} : { pr }),
      ...(typeof security === "boolean" ? { security } : {}),
      decision: value["decision"],
      ...(value["decisionBeforeSwitches"] === undefined
        ? {}
        : { decisionBeforeSwitches: value["decisionBeforeSwitches"] as MergeDecision }),
      ...(verdict === undefined ? {} : { verdict }),
      exitCode: value["exitCode"] as number,
      packages,
      reportOnly: value["reportOnly"] === true,
      checkedAt,
    },
  };
}

/** Reads one outcome line. */
function readOutcomeRecord(
  value: unknown,
  line: number,
): { ok: true; value: OutcomeRecord } | { ok: false; reason: string } {
  const prefix = `outcome log line ${line}`;
  if (!isRecord(value)) {
    return { ok: false, reason: `${prefix} is ${describeKind(value)}, expected an object` };
  }
  for (const key of Object.keys(value)) {
    if (!OUTCOME_KEYS.includes(key)) {
      return {
        ok: false,
        reason: `${prefix} has an unknown key "${key}": the audit would ignore it`,
      };
    }
  }
  const outcome = value["outcome"];
  if (typeof outcome !== "string" || !DECISION_OUTCOMES.includes(outcome as DecisionOutcome)) {
    return {
      ok: false,
      reason: `${prefix} "outcome" must be one of ${DECISION_OUTCOMES.join(", ")}, got ${describeKind(outcome)}`,
    };
  }
  const pr = readOptionalNumber(value["pr"]);
  if (value["pr"] !== undefined && pr === undefined) {
    return { ok: false, reason: `${prefix} "pr" must be a whole pull request number` };
  }
  const name = readOptionalString(value["name"]);
  const toVersion = readOptionalString(value["toVersion"]);
  if ((name === undefined) !== (toVersion === undefined)) {
    return {
      ok: false,
      reason: `${prefix} "name" and "toVersion" are read together: an outcome matched to a package needs both`,
    };
  }
  const source = readOptionalString(value["source"]);
  const at = readOptionalString(value["at"]);
  if (value["at"] !== undefined && at === undefined) {
    return {
      ok: false,
      reason: `${prefix} "at" must be a timestamp string, so two outcome lines can be put in order`,
    };
  }
  if (pr === undefined && name === undefined) {
    return {
      ok: false,
      reason: `${prefix} needs a "pr" or a "name" with a "toVersion": an outcome the audit cannot match to a decision says nothing`,
    };
  }
  return {
    ok: true,
    value: {
      ...(pr === undefined ? {} : { pr }),
      ...(name === undefined ? {} : { name }),
      ...(toVersion === undefined ? {} : { toVersion }),
      outcome: outcome as DecisionOutcome,
      ...(source === undefined ? {} : { source }),
      ...(at === undefined ? {} : { at }),
    },
  };
}

/** Reads the package list of a decision line. */
function readPackages(value: unknown): readonly DecisionPackage[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const packages: DecisionPackage[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry["name"] !== "string") {
      return undefined;
    }
    // A package that was added has no `fromVersion` and one that was removed has
    // no `toVersion`; those are absent rather than empty strings, so the record
    // keeps saying what kind of change it was.
    if (
      (entry["fromVersion"] !== undefined && typeof entry["fromVersion"] !== "string") ||
      (entry["toVersion"] !== undefined && typeof entry["toVersion"] !== "string")
    ) {
      return undefined;
    }
    packages.push({
      name: entry["name"],
      fromVersion: typeof entry["fromVersion"] === "string" ? entry["fromVersion"] : undefined,
      toVersion: typeof entry["toVersion"] === "string" ? entry["toVersion"] : undefined,
    });
  }
  return packages;
}

/**
 * Reads the regression suite's cases, as far as the audit needs them.
 *
 * The file is `tests/real/cases.json`, the same one the real-upgrade tests run.
 * A shape it does not recognise is a reason, not an empty suite: an empty suite
 * that came from a typo would say every wrong decision is covered.
 */
export function parseRegressionCases(text: string): RegressionCase[] | readonly string[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return [`the regression suite is not valid JSON: ${truncate(message)}`];
  }
  if (!Array.isArray(value)) {
    return ["the regression suite must be a list of cases"];
  }
  const cases: RegressionCase[] = [];
  for (const [index, entry] of value.entries()) {
    if (
      !isRecord(entry) ||
      typeof entry["packageName"] !== "string" ||
      typeof entry["id"] !== "string"
    ) {
      return [`the regression suite case ${String(index + 1)} needs an "id" and a "packageName"`];
    }
    cases.push({
      id: entry["id"],
      packageName: entry["packageName"],
      fromVersion: readOptionalString(entry["fromVersion"]),
      toVersion: readOptionalString(entry["toVersion"]),
    });
  }
  return cases;
}

/**
 * The decision a recorded line is judged on.
 *
 * That is what the checks decided *before* the report-only and auto-merge switches
 * capped it. A trial run under `reportOnly: true` reports `review` on every line,
 * but the question the audit answers is what the checks would have done, so the
 * trial can earn its bar without anything merging.
 *
 * A line written before the field existed carries only the capped decision, and
 * for those the two are the same by necessity: such a line was written when nothing
 * capped the decision, so the fallback reads no more into an old log than it holds.
 */
export function effectiveDecision(record: DecisionRecord): MergeDecision {
  return record.decisionBeforeSwitches ?? record.decision;
}

/** A pull request as a number, or `#?` when there is none. */
function describeKind(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "a list";
  }
  return typeof value;
}

/** A number that is there and whole, or `undefined`. */
function readOptionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

/** A string that is there and not blank, or `undefined`. */
function readOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

/** Whether the value is a plain object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Shortens a message so one enormous line cannot fill the terminal. */
function truncate(text: string, max = 100): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}
