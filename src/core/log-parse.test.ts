/**
 * Tests for `core/log-parse.ts` and the decision-log writer next to it.
 *
 * The three logs the audit runs on are one JSON object per line, and every test
 * here is about how a file that is not quite what it claims is read: a corrupt
 * line is the whole file's problem rather than a line to skip, a key that is not
 * a key is an error rather than a key to drop, and a log nothing has written yet
 * is a file that does not exist rather than a file with nothing in it.
 *
 * The last describe block is the round trip: a line `decision-log.ts` writes must
 * come back out of the parser as the record that went in, because the writer and
 * the reader are two halves of one format.
 */

import { describe, expect, it } from "vitest";

import {
  effectiveDecision,
  parseDecisionLog,
  parseOutcomeLog,
  parseRegressionCases,
} from "./log-parse.js";
import { appendDecisionRecord, formatDecisionRecord } from "./decision-log.js";
import type { DecisionRecord } from "../types.js";

/** A line of a decision log, as JSON. */
function decisionLine(record: Partial<DecisionRecord> = {}): string {
  return JSON.stringify({
    pr: 100,
    decision: "merge",
    exitCode: 0,
    packages: [],
    reportOnly: false,
    checkedAt: "2026-02-10T09:00:00.000Z",
    ...record,
  });
}

/** A decision line: a merged-eligible security upgrade unless overridden. */
function decision(overrides: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    repository: "acme/app",
    pr: 100,
    security: true,
    decision: "merge",
    verdict: "tested",
    exitCode: 0,
    packages: [{ name: "express", fromVersion: "4.21.2", toVersion: "5.0.1" }],
    reportOnly: false,
    checkedAt: "2026-02-10T09:00:00.000Z",
    ...overrides,
  };
}

describe("parseDecisionLog", () => {
  it("reads one record per line and ignores blank lines", () => {
    const parsed = parseDecisionLog(`${decisionLine()}\n\n${decisionLine({ pr: 101 })}\n`);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.records).toHaveLength(2);
    expect(parsed.lines).toBe(2);
    expect(parsed.records[0]?.pr).toBe(100);
    expect(parsed.records[1]?.pr).toBe(101);
  });

  it("refuses a line that is not valid JSON, naming the line", () => {
    const parsed = parseDecisionLog(`${decisionLine()}\n{not json\n`);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.reasons.join("\n")).toContain("line 2");
  });

  it("refuses an unknown key rather than ignoring it", () => {
    const parsed = parseDecisionLog(
      `${decisionLine({ wrongKey: 1 } as Partial<DecisionRecord>)}\n`,
    );
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.reasons.join("\n")).toContain("unknown key");
  });

  it("refuses a decision that is not merge or review", () => {
    const parsed = parseDecisionLog(`${decisionLine({ decision: "maybe" as never })}\n`);
    expect(parsed.ok).toBe(false);
  });

  it("refuses a line without a parsable checkedAt", () => {
    const parsed = parseDecisionLog(`${decisionLine({ checkedAt: "yesterday" as never })}\n`);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.reasons.join("\n")).toContain("checkedAt");
  });

  it("refuses a pr that is not a whole number", () => {
    const parsed = parseDecisionLog(`${decisionLine({ pr: 1.5 })}\n`);
    expect(parsed.ok).toBe(false);
  });

  it("reads the decision the checks made before the switches, when there is one", () => {
    const parsed = parseDecisionLog(
      `${decisionLine({ decision: "review", reportOnly: true, decisionBeforeSwitches: "merge" })}\n`,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.records[0]?.decisionBeforeSwitches).toBe("merge");
    expect(parsed.records[0]?.decision).toBe("review");
  });

  it("refuses a decisionBeforeSwitches that is not merge or review", () => {
    const parsed = parseDecisionLog(
      `${decisionLine({ decisionBeforeSwitches: "ship-it" as never })}\n`,
    );
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.reasons.join("\n")).toContain("decisionBeforeSwitches");
  });

  it("leaves the field off a record that never stated it, rather than defaulting it", () => {
    const parsed = parseDecisionLog(`${decisionLine()}\n`);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.records[0]).not.toHaveProperty("decisionBeforeSwitches");
  });
});

describe("parseOutcomeLog", () => {
  it("reads records including the optional at and source", () => {
    const parsed = parseOutcomeLog(
      `${JSON.stringify({ pr: 100, outcome: "reverted", at: "2026-02-14T08:05:00.000Z", source: "gh pr view" })}\n`,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.records[0]).toMatchObject({
      pr: 100,
      outcome: "reverted",
      at: "2026-02-14T08:05:00.000Z",
      source: "gh pr view",
    });
  });

  it("accepts an outcome line without at", () => {
    const parsed = parseOutcomeLog(`${JSON.stringify({ pr: 100, outcome: "merged" })}\n`);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.records[0]?.at).toBeUndefined();
  });

  it("refuses an outcome that is not one of the six", () => {
    const parsed = parseOutcomeLog(`${JSON.stringify({ pr: 100, outcome: "who-knows" })}\n`);
    expect(parsed.ok).toBe(false);
  });

  it("reads name and toVersion together or not at all", () => {
    expect(parseOutcomeLog(`${JSON.stringify({ name: "express", outcome: "merged" })}\n`).ok).toBe(
      false,
    );
    expect(
      parseOutcomeLog(
        `${JSON.stringify({ name: "express", toVersion: "5.0.1", outcome: "merged" })}\n`,
      ).ok,
    ).toBe(true);
  });

  it("refuses a line the audit could never match to a decision", () => {
    const parsed = parseOutcomeLog(`${JSON.stringify({ outcome: "merged" })}\n`);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.reasons.join("\n")).toContain("pr");
  });

  it("refuses an at that is not a string", () => {
    const parsed = parseOutcomeLog(
      `${JSON.stringify({ pr: 100, outcome: "merged", at: 12345 })}\n`,
    );
    expect(parsed.ok).toBe(false);
  });
});

describe("parseRegressionCases", () => {
  it("reads a list of cases", () => {
    const parsed = parseRegressionCases(JSON.stringify([{ id: "a", packageName: "express" }]));
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toEqual([
      { id: "a", packageName: "express", fromVersion: undefined, toVersion: undefined },
    ]);
  });

  it("reports text that is not JSON as a reason instead of a suite", () => {
    const parsed = parseRegressionCases("{");
    expect(Array.isArray(parsed)).toBe(true);
    expect((parsed as readonly string[]).join("\n")).toContain("not valid JSON");
  });

  it("reports a suite that is not a list as a reason", () => {
    const parsed = parseRegressionCases(JSON.stringify({ id: "a" }));
    expect((parsed as readonly string[]).join("\n")).toContain("must be a list");
  });

  it("reports a case without an id or a package name as a reason", () => {
    const parsed = parseRegressionCases(JSON.stringify([{ toVersion: "5.0.1" }]));
    expect((parsed as readonly string[]).join("\n")).toContain('needs an "id" and a "packageName"');
  });
});

describe("effectiveDecision", () => {
  it("is the pre-switch decision when the line carries one", () => {
    const [record] = (
      parseDecisionLog(
        `${decisionLine({ decision: "review", reportOnly: true, decisionBeforeSwitches: "merge" })}\n`,
      ) as { ok: true; records: readonly DecisionRecord[] }
    ).records;
    expect(record && effectiveDecision(record)).toBe("merge");
  });

  it("is the recorded decision on a line that predates the field", () => {
    const [record] = (
      parseDecisionLog(`${decisionLine({ decision: "review" })}\n`) as {
        ok: true;
        records: readonly DecisionRecord[];
      }
    ).records;
    expect(record && effectiveDecision(record)).toBe("review");
  });
});

describe("the decision log round trip", () => {
  it("writes a line the audit reads back", () => {
    const record = decision();
    const line = formatDecisionRecord(record);
    const parsed = parseDecisionLog(`${line}\n`);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.records[0]).toEqual(record);
  });

  it("writes byte-identical lines for the same record", () => {
    const record = decision();
    expect(formatDecisionRecord(record)).toBe(formatDecisionRecord(decision()));
  });

  it("appends a line to the file, through the injected hooks", async () => {
    const written: string[] = [];
    const outcomeResult = await appendDecisionRecord("decisions.jsonl", decision(), {
      cwd: "/repo",
      append: async (_path, line) => {
        written.push(line);
      },
      makeDirectory: async () => {},
    });
    expect(outcomeResult.ok).toBe(true);
    expect(written).toHaveLength(1);
    expect(parseDecisionLog(written[0] as string).ok).toBe(true);
  });

  it("refuses to write a record the audit could not read", async () => {
    const written: string[] = [];
    const result = await appendDecisionRecord(
      "decisions.jsonl",
      { ...decision(), decision: "maybe" } as unknown as DecisionRecord,
      {
        cwd: "/repo",
        append: async (_path, line) => {
          written.push(line);
        },
        makeDirectory: async () => {},
      },
    );
    expect(result.ok).toBe(false);
    expect(written).toHaveLength(0);
  });
});
