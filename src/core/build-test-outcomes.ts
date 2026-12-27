/**
 * The outcome files of the build-and-test check.
 *
 * The verdict is read back from these files and never from the process that is
 * still holding the result in memory: what decides is what Flama wrote and
 * can read again. A file that is missing, malformed, or does not read back as
 * the very record it was written for is not repaired and not guessed around —
 * {@link OutcomeStore.read} answers `undefined`, and the caller turns that into
 * an {@link StepRecord.unreadable} record, which classifies as `unknown`.
 *
 * The store is an interface so a test can stand in for a disk that misbehaves
 * without pretending the file system is trustworthy.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { StepRecord } from "./build-test-classify.js";

/** Where the outcome files live, under the run's temp root. */
const OUTCOMES_DIR = "flama-outcomes";

/** Writes and reads back one run's outcome. */
export interface OutcomeStore {
  /** Persists one record under `root`. */
  write(root: string, record: StepRecord): void;
  /** The record as written, or `undefined` when that cannot be established. */
  read(root: string, record: StepRecord): StepRecord | undefined;
}

/** Where one record's outcome file lives. */
export function outcomePath(root: string, record: StepRecord): string {
  const safeStep = record.step.replace(/[^A-Za-z0-9_-]/g, "_");
  return join(root, OUTCOMES_DIR, `${record.side}.${safeStep}.${String(record.attempt)}.json`);
}

/** The shape one record has; anything else is not a record. */
function shapeOf(parsed: unknown): Record<string, unknown> | undefined {
  if (typeof parsed !== "object" || parsed === null) {
    return undefined;
  }
  const value = parsed as Record<string, unknown>;
  return (value["side"] === "base" || value["side"] === "pr") &&
    typeof value["step"] === "string" &&
    typeof value["attempt"] === "number" &&
    typeof value["command"] === "string" &&
    typeof value["timedOut"] === "boolean" &&
    typeof value["crashed"] === "boolean" &&
    typeof value["outputBytes"] === "number" &&
    (value["exitCode"] === null || typeof value["exitCode"] === "number")
    ? value
    : undefined;
}

/** Reads one record back from a text blob, or `undefined` when it is not one. */
function parse(text: string): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  return shapeOf(parsed);
}

/**
 * The real store: one JSON file per run under `<root>/flama-outcomes`.
 *
 * The record read back must be the record asked for — same side, same step,
 * same attempt — so a file left over from a different run can never be passed
 * off as this run's evidence.
 */
export const fileOutcomeStore: OutcomeStore = {
  write(root, record) {
    const path = outcomePath(root, record);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(record)}\n`);
  },
  read(root, record) {
    let value: Record<string, unknown> | undefined;
    try {
      value = parse(readFileSync(outcomePath(root, record), "utf8"));
    } catch {
      return undefined;
    }
    if (
      value === undefined ||
      value["side"] !== record.side ||
      value["step"] !== record.step ||
      value["attempt"] !== record.attempt
    ) {
      return undefined;
    }
    return value as unknown as StepRecord;
  },
};
