/**
 * Tests for the journal a check run writes into as it goes.
 *
 * The journal is what a run that died still leaves behind, so what it must
 * survive is the interesting part: a process killed mid-write, a path that does
 * not exist yet, and a run that finished and has nothing to apologise for.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join as joinPath } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openResultJournal, openResultJournalAt, readResultJournal } from "./check-journal.js";

interface Entry {
  readonly name: string;
  readonly answer: string;
}

let scratch: string;

afterEach(() => {
  if (scratch !== undefined) {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/** A fresh directory to journal into. */
function tempDir(): string {
  const dir = mkdtempSync(joinPath(tmpdir(), "flama-journal-test-"));
  scratch = dir;
  return dir;
}

describe("writing results as they finish", () => {
  it("keeps every result the moment it is written, not at the end", () => {
    const path = joinPath(tempDir(), "nested", "results.jsonl");
    const journal = openResultJournalAt<Entry>(path);

    journal.record({ name: "one", answer: "pass" });
    // Read without closing: a run that dies never closes anything.
    expect(readResultJournal<Entry>(path).map((entry) => entry.name)).toEqual(["one"]);

    journal.record({ name: "two", answer: "differs" });
    expect(readResultJournal<Entry>(path)).toEqual([
      { name: "one", answer: "pass" },
      { name: "two", answer: "differs" },
    ]);
    expect(journal.recorded()).toEqual([
      { name: "one", answer: "pass" },
      { name: "two", answer: "differs" },
    ]);
  });

  it("opens a journal in a temporary directory when there is no path to give", () => {
    const journal = openResultJournal<Entry>();
    journal.record({ name: "one", answer: "pass" });

    expect(existsSync(journal.path)).toBe(true);
    expect(readResultJournal<Entry>(journal.path)).toEqual([{ name: "one", answer: "pass" }]);
    journal.discard();
    expect(existsSync(journal.path)).toBe(false);
  });

  it("throws away the folder a run made for its own journal", () => {
    // A journal is one file in a folder the run created for it alone, so throwing
    // the file away and leaving the folder would leave an empty flama-check-XXXXXX
    // behind in the temp dir, one per run.
    const journal = openResultJournal<Entry>();
    const directory = dirname(journal.path);
    journal.record({ name: "one", answer: "pass" });

    journal.discard();

    expect(existsSync(directory)).toBe(false);
  });

  it("leaves the folder a caller chose alone", () => {
    // The other half of the rule: the folder around a caller-chosen path belongs to
    // whoever chose it, so throwing a journal away may only take its own file.
    const path = joinPath(tempDir(), "mine", "results.jsonl");
    const journal = openResultJournalAt<Entry>(path);
    journal.record({ name: "one", answer: "pass" });

    journal.discard();

    expect(existsSync(path)).toBe(false);
    expect(existsSync(dirname(path))).toBe(true);
  });

  it("writes one result per line, so a killed run leaves whole results", () => {
    const path = joinPath(tempDir(), "results.jsonl");
    const journal = openResultJournalAt<Entry>(path);
    journal.record({ name: "one", answer: "pass" });
    journal.record({ name: "two", answer: "fail" });

    expect(readFileSync(path, "utf8").trimEnd().split("\n")).toEqual([
      '{"name":"one","answer":"pass"}',
      '{"name":"two","answer":"fail"}',
    ]);
  });
});

describe("reading back what a dead run left", () => {
  it("keeps the results it can read when the last write was cut in half", () => {
    const dir = tempDir();
    const path = joinPath(dir, "results.jsonl");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, '{"name":"one","answer":"pass"}\n{"name":"tw', "utf8");

    expect(readResultJournal<Entry>(path)).toEqual([{ name: "one", answer: "pass" }]);
  });

  it("has nothing to say about a path that was never written", () => {
    expect(readResultJournal<Entry>(joinPath(tempDir(), "missing", "results.jsonl"))).toEqual([]);
  });

  it("starts empty, so a retry never inherits an earlier attempt's answers", () => {
    const path = joinPath(tempDir(), "results.jsonl");
    openResultJournalAt<Entry>(path).record({ name: "first attempt", answer: "pass" });
    openResultJournalAt<Entry>(path).record({ name: "second attempt", answer: "fail" });

    expect(readResultJournal<Entry>(path).map((entry) => entry.name)).toEqual(["second attempt"]);
  });
});

describe("a run that finished", () => {
  it("throws the journal away, because there is nothing to apologise for", () => {
    const path = joinPath(tempDir(), "results.jsonl");
    const journal = openResultJournalAt<Entry>(path);
    journal.record({ name: "one", answer: "pass" });

    journal.discard();

    expect(existsSync(path)).toBe(false);
  });

  it("does not fail when there is nothing to throw away", () => {
    const journal = openResultJournalAt<Entry>(joinPath(tempDir(), "untouched.jsonl"));
    expect(() => {
      journal.discard();
    }).not.toThrow();
  });
});
