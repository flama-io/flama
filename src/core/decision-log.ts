/**
 * `core/decision-log.ts` — appending one decision to the decision log.
 *
 * The log is the only record of what Flama decided, so it is written at the
 * moment of the decision and never edited afterwards: `flama audit` compares
 * these lines with what happened, and a log that could be corrected would be a
 * claim rather than a record.
 *
 * The line is appended, not rewritten, so concurrent runs add lines instead of
 * clobbering each other and the history stays in the order the runs happened.
 * Before anything is written the line is read back through the same parser the
 * audit uses: a log the audit cannot read is worse than no log, because a run
 * would have claimed a record it never left.
 */

import { appendFile, mkdir } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";

import { parseDecisionLog } from "./log-parse.js";
import type { DecisionRecord } from "../types.js";

/** The file name `flama init` points at, for a repository that wants a default. */
export const DECISION_LOG_SUGGESTION = ".flama/decisions.jsonl";

/**
 * Where the outcome log lives by default: what happened to those pull requests.
 *
 * The audit's other half. It is a name and nothing more — the path is written by
 * whoever records outcomes, and `flama audit --outcomes <path>` reads wherever
 * they put it — but both the audit's default and the docs point here, so it is one
 * constant rather than a spelling repeated in three files.
 */
export const OUTCOME_LOG_SUGGESTION = ".flama/outcomes.jsonl";

/** Where a decision line was written, or every reason it could not be. */
export type AppendOutcome = { ok: true; path: string } | { ok: false; reasons: readonly string[] };

/** The streams the writer reports through. */
export interface DecisionLogIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

/** What the writer needs beyond the line itself. */
export interface AppendDecisionDeps {
  /** Working directory a relative path is resolved against. */
  readonly cwd?: string;
  /** Filesystem hook, so tests can watch what is written without touching disk. */
  readonly append?: (path: string, line: string) => Promise<void>;
  readonly makeDirectory?: (path: string) => Promise<void>;
}

/**
 * Serialises one decision record as a single line of JSON.
 *
 * Keys are written in a fixed order rather than the object's own, so two runs that
 * decided the same thing write byte-identical lines and a reader can diff a log.
 */
export function formatDecisionRecord(record: DecisionRecord): string {
  const line: Record<string, unknown> = {};
  line["repository"] = record.repository;
  line["pr"] = record.pr;
  line["security"] = record.security;
  line["decision"] = record.decision;
  // The pre-switch decision, next to the capped one: the audit counts on the
  // first, a reader of the line needs the second. Absent when the run reported no
  // mode, in which case the two were the same thing.
  if (record.decisionBeforeSwitches !== undefined) {
    line["decisionBeforeSwitches"] = record.decisionBeforeSwitches;
  }
  line["verdict"] = record.verdict;
  line["exitCode"] = record.exitCode;
  line["packages"] = record.packages.map((change) => ({
    name: change.name,
    fromVersion: change.fromVersion,
    toVersion: change.toVersion,
  }));
  line["reportOnly"] = record.reportOnly;
  line["checkedAt"] = record.checkedAt;
  return JSON.stringify(line);
}

/**
 * Appends one decision record to a JSONL file, creating the directory if need be.
 *
 * Nothing is written when the line does not read back, and an unwritable path is a
 * named reason rather than a thrown error: the caller decides what a run that could
 * not record its decision exits with.
 */
export async function appendDecisionRecord(
  path: string,
  record: DecisionRecord,
  deps: AppendDecisionDeps = {},
): Promise<AppendOutcome> {
  const cwd = deps.cwd ?? process.cwd();
  const target = isAbsolute(path) ? path : resolve(cwd, path);
  const line = formatDecisionRecord(record);

  // Read the line back before writing it. The parser is the audit's own, so what
  // this writes and what that reads are one format by construction rather than by
  // agreement between two files.
  const parsed = parseDecisionLog(`${line}\n`);
  if (!parsed.ok) {
    return { ok: false, reasons: [...parsed.reasons] };
  }

  const append = deps.append ?? defaultAppend;
  const makeDirectory = deps.makeDirectory ?? defaultMakeDirectory;
  try {
    const parent = dirname(target);
    if (parent !== cwd) {
      await makeDirectory(parent);
    }
    // One write per line, and a newline so the file stays a log of whole records
    // even when a previous run left it without a trailing one.
    await append(target, `${line}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reasons: [`could not write the decision record to ${path}: ${message}`] };
  }
  return { ok: true, path };
}

/** Appends a line to a file on disk. */
async function defaultAppend(path: string, line: string): Promise<void> {
  await appendFile(path, line, "utf8");
}

/** Creates a directory and anything above it. */
async function defaultMakeDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
}
