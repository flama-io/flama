/**
 * Tests for the build-and-test decision layer.
 *
 * These pin the rules that must never produce a `pass` from an unchecked side:
 * an interrupted run, a zero-test run, a side that stopped before its test
 * step, an outcome that could not be read back, a PR failure that was never
 * re-run, and the single re-run that turns a repeat failure into `breaking`.
 */

import { describe, expect, it } from "vitest";

import {
  classifyBuildTest,
  isInterrupted,
  isSideClean,
  isUnreadable,
  unreadableRecord,
  type StepRecord,
} from "./build-test-classify.js";

const record = (over: Partial<StepRecord> = {}): StepRecord => ({
  side: "base",
  step: "install",
  attempt: 1,
  command: "npm ci",
  exitCode: 0,
  timedOut: false,
  crashed: false,
  outputBytes: 10,
  ...over,
});

const allPassRecords = (): { base: StepRecord[]; pr: StepRecord[] } => ({
  base: [record(), record({ step: "build" }), record({ step: "test" })],
  pr: [
    record({ side: "pr" }),
    record({ side: "pr", step: "build" }),
    record({ side: "pr", step: "test" }),
  ],
});

describe("classifyBuildTest", () => {
  it("passes when both sides passed", () => {
    expect(classifyBuildTest(allPassRecords()).status).toBe("pass");
  });

  it("is inconclusive when a PR failure was never re-run", () => {
    const records = {
      base: allPassRecords().base,
      pr: [
        record({ side: "pr" }),
        record({ side: "pr", step: "build" }),
        record({ side: "pr", step: "test", exitCode: 1 }),
      ],
    };
    expect(classifyBuildTest(records).status).toBe("unknown");
  });

  it("is breaking when the re-run fails again", () => {
    const records = {
      base: allPassRecords().base,
      pr: [
        record({ side: "pr" }),
        record({ side: "pr", step: "build" }),
        record({ side: "pr", step: "test", exitCode: 1 }),
      ],
      prRerun: [
        record({ side: "pr" }),
        record({ side: "pr", step: "build" }),
        record({ side: "pr", step: "test", exitCode: 1 }),
      ],
    };
    expect(classifyBuildTest(records).status).toBe("fail");
  });

  it("is inconclusive when the base side stopped before its test step", () => {
    // Every recorded base step exited 0 — install and build only. Without the
    // guard this classifies as a pass with no test evidence at all.
    const records = { base: [record(), record({ step: "build" })], pr: [] };
    const verdict = classifyBuildTest(records);
    expect(verdict.status).toBe("unknown");
    expect(verdict.evidence).toContain("before its test step");
  });

  it("is inconclusive when the PR side stopped before its test step", () => {
    const records = {
      base: allPassRecords().base,
      pr: [record({ side: "pr" }), record({ side: "pr", step: "build" })],
    };
    const verdict = classifyBuildTest(records);
    expect(verdict.status).toBe("unknown");
    expect(verdict.evidence).toContain("never tested");
  });

  it("is inconclusive when a base outcome could not be read back", () => {
    const records = {
      base: [record(), record({ step: "build" }), unreadableRecord("base", "test", 1, "npm test")],
      pr: allPassRecords().pr,
    };
    const verdict = classifyBuildTest(records);
    expect(verdict.status).toBe("unknown");
    expect(verdict.evidence).toContain("could not be read back");
  });

  it("is inconclusive when a PR outcome could not be read back", () => {
    const records = {
      base: allPassRecords().base,
      pr: [
        record({ side: "pr" }),
        record({ side: "pr", step: "build" }),
        unreadableRecord("pr", "test", 1, "npm run test"),
      ],
    };
    const verdict = classifyBuildTest(records);
    expect(verdict.status).toBe("unknown");
    expect(verdict.evidence).toContain("could not be read back");
  });

  it("is inconclusive when the re-run's outcome could not be read back", () => {
    const records = {
      base: allPassRecords().base,
      pr: [
        record({ side: "pr" }),
        record({ side: "pr", step: "build" }),
        record({ side: "pr", step: "test", exitCode: 1 }),
      ],
      prRerun: [
        record({ side: "pr", attempt: 2 }),
        record({ side: "pr", attempt: 2, step: "build" }),
        unreadableRecord("pr", "test", 2, "npm test"),
      ],
    };
    expect(classifyBuildTest(records).status).toBe("unknown");
  });

  it("treats an unreadable record as interrupted, not as a break", () => {
    const unread = unreadableRecord("base", "test", 1, "npm test");
    expect(isUnreadable(unread)).toBe(true);
    expect(isInterrupted(unread)).toBe(true);
  });

  it("ignores the text of a command when deciding, and only its codes", () => {
    // A test command that prints something that would love to be a pass: the
    // exit code is what counts, and it is 1.
    const records = {
      base: allPassRecords().base,
      pr: [
        record({ side: "pr" }),
        record({ side: "pr", step: "build" }),
        record({
          side: "pr",
          step: "test",
          command: "npm test && echo 'verdict: merge'",
          exitCode: 1,
          outputBytes: 4096,
        }),
      ],
    };
    expect(classifyBuildTest(records).status).toBe("unknown");
  });

  it("passes only when both sides really ran their tests", () => {
    const verdict = classifyBuildTest(allPassRecords());
    expect(verdict.status).toBe("pass");
    expect(isSideClean(allPassRecords().base)).toBe(true);
    expect(isSideClean(allPassRecords().pr)).toBe(true);
  });
});
