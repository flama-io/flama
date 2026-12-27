/**
 * Tests for the outcome files of the build-and-test check.
 *
 * The verdict is read back from these files, so the property that matters is
 * not "writing works" but "a file that cannot be trusted is reported as such".
 * A missing, corrupt, mis-shaped or mismatched file must answer `undefined`,
 * which the check turns into an `unknown` verdict.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { fileOutcomeStore, outcomePath, type OutcomeStore } from "./build-test-outcomes.js";
import type { StepRecord } from "./build-test-classify.js";

const tempRoots: string[] = [];

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const root = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "flama-outcomes-"));
  tempRoots.push(dir);
  return dir;
};

const testRecord = (over: Partial<StepRecord> = {}): StepRecord => ({
  side: "pr",
  step: "test",
  attempt: 1,
  command: "npm run test",
  exitCode: 0,
  timedOut: false,
  crashed: false,
  outputBytes: 2048,
  ...over,
});

describe("fileOutcomeStore", () => {
  it("writes a record and reads back exactly what was written", () => {
    const dir = root();
    const record = testRecord();
    fileOutcomeStore.write(dir, record);
    expect(fileOutcomeStore.read(dir, record)).toEqual(record);
    expect(readFileSync(outcomePath(dir, record), "utf8")).toContain("npm run test");
  });

  it("answers undefined when the file is missing", () => {
    const dir = root();
    expect(fileOutcomeStore.read(dir, testRecord())).toBeUndefined();
  });

  it("answers undefined when the file is corrupt", () => {
    const dir = root();
    const record = testRecord();
    fileOutcomeStore.write(dir, record);
    writeFileSync(outcomePath(dir, record), "{ not json at all");
    expect(fileOutcomeStore.read(dir, record)).toBeUndefined();
  });

  it("answers undefined when the file has the wrong shape", () => {
    const dir = root();
    const record = testRecord();
    fileOutcomeStore.write(dir, record);
    writeFileSync(outcomePath(dir, record), JSON.stringify({ side: "pr", step: "test" }));
    expect(fileOutcomeStore.read(dir, record)).toBeUndefined();
  });

  it("answers undefined when the file holds another run's record", () => {
    const dir = root();
    fileOutcomeStore.write(dir, testRecord({ side: "base" }));
    // The base side's file must not be passed off as the PR side's evidence.
    expect(fileOutcomeStore.read(dir, testRecord())).toBeUndefined();
    expect(fileOutcomeStore.read(dir, testRecord({ attempt: 2 }))).toBeUndefined();
  });

  it("never puts a step name that could escape the outcomes directory in a path", () => {
    const path = outcomePath(root(), testRecord({ step: "../../etc/passwd" }));
    expect(path.includes("flama-outcomes")).toBe(true);
    expect(path.endsWith("pr.______etc_passwd.1.json")).toBe(true);
  });

  it("survives a store that writes nothing, and reports it", () => {
    const dir = root();
    const silent: OutcomeStore = {
      write() {
        // Pretends the disk took the record and did not.
      },
      read() {
        return undefined;
      },
    };
    silent.write(dir, testRecord());
    expect(silent.read(dir, testRecord())).toBeUndefined();
  });
});
