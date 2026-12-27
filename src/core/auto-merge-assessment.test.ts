/**
 * Tests for `core/auto-merge-assessment.ts`.
 *
 * The rule under test, which `docs/auto-merge.md` states and this module holds to:
 * a wrong `merge` decision keeps auto-merge off for that repository until the
 * regression suite covers the case. So the tests are about coverage — a case that
 * replays the same packages at the same versions covers it, a case for a different
 * package or a different version does not — and about a comparison with nothing
 * wrong in it, which is clear.
 */

import { describe, expect, it } from "vitest";

import { assessAutoMerge, findCoveringCase } from "./auto-merge-assessment.js";
import { type AuditBar, compareDecisions } from "./decision-audit.js";
import type { DecisionRecord, OutcomeRecord } from "../types.js";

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

/** An outcome line about the decision above, unless overridden. */
function outcome(overrides: Partial<OutcomeRecord> = {}): OutcomeRecord {
  return {
    pr: 100,
    outcome: "merged",
    ...overrides,
  } as OutcomeRecord;
}

/** A bar that has been set, permissively enough to be met by one good trial. */
function bar(overrides: Partial<AuditBar> = {}): AuditBar {
  return { minSecurityPrs: 1, maxWrongMergeDecisions: 0, ...overrides };
}

describe("assessAutoMerge", () => {
  it("holds auto-merge off while a wrong decision is not in the suite", () => {
    const comparison = compareDecisions([decision()], [outcome({ outcome: "reverted" })]);
    const assessment = assessAutoMerge(comparison, bar(), []);
    expect(assessment.active).toBe(false);
    expect(assessment.blocking).toHaveLength(1);
    expect(assessment.covered).toHaveLength(0);
    expect(assessment.reasons.join("\n")).toContain("auto-merge is off");
  });

  it("lets a covered wrong decision stop blocking", () => {
    const comparison = compareDecisions([decision()], [outcome({ outcome: "reverted" })]);
    const cases = [
      { id: "express-4-5", packageName: "express", fromVersion: "4.21.2", toVersion: "5.0.1" },
    ];
    const assessment = assessAutoMerge(comparison, bar(), cases);
    expect(assessment.active).toBe(true);
    expect(assessment.blocking).toHaveLength(0);
    expect(assessment.covered).toHaveLength(1);
    expect(assessment.reasons.join("\n")).toContain("express-4-5");
  });

  it("may be turned on when the bar is met and nothing is outstanding", () => {
    const comparison = compareDecisions([decision()], [outcome()]);
    const assessment = assessAutoMerge(comparison, bar(), []);
    expect(assessment.active).toBe(true);
    expect(assessment.reasons[0]).toContain("may set autoMerge.enabled to true");
  });
});

describe("findCoveringCase", () => {
  const cases = [
    { id: "express-4-5", packageName: "express", fromVersion: "4.21.2", toVersion: "5.0.1" },
    { id: "left-pad-any", packageName: "left-pad", fromVersion: undefined, toVersion: undefined },
  ];

  it("matches a case that names the same versions", () => {
    expect(findCoveringCase(cases, decision())?.id).toBe("express-4-5");
  });

  it("matches a versionless case against any version of the package", () => {
    const record = decision({
      packages: [{ name: "left-pad", fromVersion: "1.0.0", toVersion: "1.0.1" }],
    });
    expect(findCoveringCase(cases, record)?.id).toBe("left-pad-any");
  });

  it("does not cover a different upgrade of the same package", () => {
    const record = decision({
      packages: [{ name: "express", fromVersion: "4.21.2", toVersion: "5.1.0" }],
    });
    expect(findCoveringCase(cases, record)).toBeUndefined();
  });

  it("returns undefined when the suite names no package of the decision", () => {
    expect(findCoveringCase([], decision())).toBeUndefined();
  });
});
