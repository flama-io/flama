/**
 * A run's results, written down one at a time as they are earned.
 *
 * A report that is assembled at the end of a run is worth nothing when the run
 * ends early: a check that runs out of time or memory can take the process with
 * it, and then five finished checks are lost along with the unfinished one. The
 * journal writes each result to a file the moment it exists, in JSON Lines, so
 * the answers a run has already earned survive a crash, a kill, and a machine
 * running out of memory.
 *
 * The file is append-only and flushed synchronously on every write, which is the
 * only way "written" can mean "still there when the process dies". A journal
 * whose last line is half written — the process died mid-append — is read back
 * up to the last whole line, because a truncated tail is not a reason to throw
 * away the results above it.
 */

import {
  appendFileSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** The journal a run writes its results to. */
export interface ResultJournal<T> {
  /** Where the results are on disk, for a report to name. */
  readonly path: string;
  /** Writes one result, synchronously, so a crash cannot lose it. */
  record(entry: T): void;
  /** Every entry written so far, re-read from the file. */
  recorded(): readonly T[];
  /** Deletes the journal, for a run whose results are not worth keeping. */
  discard(): void;
}

/**
 * Opens the journal at `path`, creating the directory it needs.
 *
 * The file starts empty. A journal that carried an earlier attempt's answers would
 * let a retry report results it never earned, and a report is only worth reading
 * if everything in it came from the run that printed it.
 */
export function openResultJournalAt<T>(path: string): ResultJournal<T> {
  mkdirSync(dirname(path), { recursive: true });
  closeSync(openSync(path, "w"));
  return {
    path,
    record(entry: T): void {
      appendFileSync(path, `${JSON.stringify(entry)}\n`, "utf8");
    },
    recorded(): readonly T[] {
      return readResultJournal<T>(path);
    },
    discard(): void {
      rmSync(path, { force: true });
    },
  };
}

/**
 * Opens a journal in a fresh temporary directory.
 *
 * Used where the caller does not choose a location: every check run gets its own
 * journal, and a run that finishes normally throws its away, since its results
 * are in the report it printed. Throwing it away takes the folder with it, because
 * the run made that folder for this journal alone; a caller-chosen path is left
 * alone beyond its own file, since the folder around it belongs to whoever chose it.
 */
export function openResultJournal<T>(): ResultJournal<T> {
  const directory = mkdtempSync(join(tmpdir(), "flama-check-"));
  const journal = openResultJournalAt<T>(join(directory, "results.jsonl"));
  return {
    ...journal,
    discard(): void {
      journal.discard();
      // Emptying a run's journal but leaving its folder behind would leave one
      // `flama-check-XXXXXX` directory in the temp dir per run, for ever.
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

/**
 * Reads back what the journal holds.
 *
 * @throws Nothing: an unreadable or missing file is an empty journal, and a
 *   half-written last line is dropped, because the point of reading a journal is
 *   to salvage what a dead run left rather than to fail on its way out.
 */
export function readResultJournal<T>(path: string): readonly T[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const entries: T[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      entries.push(JSON.parse(line) as T);
    } catch {
      // The last line was being written when the process died. Keep the rest.
      break;
    }
  }
  return entries;
}
