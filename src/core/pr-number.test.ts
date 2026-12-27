/**
 * Tests for the `--pr` parser.
 *
 * The point of these cases is the audit's own rule: a decision log line whose
 * `"pr"` is not a whole number cannot be read back, so a number that would end up
 * in such a line has to be refused where it is typed rather than in the log.
 */

import { describe, expect, it } from "vitest";

import { parseDecisionLog } from "./log-parse.js";
import { parsePullRequestNumber } from "./pr-number.js";

/** One decision record with a parsed pull request number in it. */
function decisionLine(pr: number): string {
  return JSON.stringify({
    repository: "acme/app",
    pr,
    security: true,
    decision: "merge",
    verdict: "tested",
    exitCode: 0,
    packages: [{ name: "express", fromVersion: "4.21.2", toVersion: "5.0.1" }],
    reportOnly: false,
    checkedAt: "2026-02-10T09:00:00.000Z",
  });
}

describe("a pull request number", () => {
  it("parses the text a shell gives it", () => {
    expect(parsePullRequestNumber("42")).toEqual({ ok: true, value: 42 });
  });

  it("reads a number the audit's parser writes back unchanged", () => {
    const parsed = parsePullRequestNumber("7");
    if (!parsed.ok) {
      throw new Error("expected a number");
    }
    const read = parseDecisionLog(`${decisionLine(parsed.value)}\n`);

    // The failure this prevents is the quiet one: the check runs and records, and
    // the audit later says the log it was asked to read cannot be read.
    expect(read.ok, read.ok ? "" : read.reasons.join("; ")).toBe(true);
    if (!read.ok) {
      return;
    }
    expect(read.records[0]?.pr).toBe(7);
  });

  it("ignores surrounding whitespace", () => {
    expect(parsePullRequestNumber(" 42 ")).toEqual({ ok: true, value: 42 });
  });
});

describe("a --pr that is not a pull request number", () => {
  it.each([["not-a-number"], ["4.2"], ["pr-42"], ["0"], ["-1"], ["1e3"], [""]])(
    "refuses '%s' with a reason that names what was wrong",
    (raw) => {
      const parsed = parsePullRequestNumber(raw);

      expect(parsed.ok).toBe(false);
      if (parsed.ok) {
        return;
      }
      expect(parsed.reason).toContain("--pr");
      if (raw !== "") {
        expect(parsed.reason).toContain(raw);
      }
    },
  );

  it("refuses a number too large to be one", () => {
    expect(parsePullRequestNumber("9007199254740993").ok).toBe(false);
  });
});
