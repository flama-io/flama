/**
 * Tests for `core/decision-audit.ts`: the comparison, and the bar measured against it.
 *
 * The audit is the thing a repository reads to find out it was wrong, so the tests
 * hold it to the rules the module states:
 * - a merge decision is wrong only when what happened undid it;
 * - a line recorded under report-only is judged on what the checks decided before
 *   the switch, and still reads as the capped decision the log reported;
 * - "not merged" is not wrong and "unknown" is never right;
 * - an unset bar is never met;
 * - where two outcome lines match, the worse one decides.
 *
 * The comparison is pure: two arrays in, a comparison out. Reading the files is
 * `log-parse.ts`, and what follows from a wrong decision is
 * `auto-merge-assessment.ts`.
 */

import { describe, expect, it } from "vitest";

import { type AuditBar, compareDecisions, evaluateBar } from "./decision-audit.js";
import type { DecisionOutcome, DecisionRecord, OutcomeRecord } from "../types.js";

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

describe("compareDecisions", () => {
  it("counts a merge that stayed merged as right", () => {
    const comparison = compareDecisions([decision()], [outcome()]);
    const entry = comparison.decisions[0];
    expect(entry?.status).toBe("right");
    expect(entry?.matchedBy).toBe("pull-request");
    expect(comparison.counts.right).toBe(1);
    expect(comparison.counts.securityMergeTrials).toBe(1);
  });

  it.each<DecisionOutcome>(["fixed-by-hand", "reverted", "rolled-back"])(
    "counts a merge that had to be %s as wrong",
    (result) => {
      const comparison = compareDecisions([decision()], [outcome({ outcome: result })]);
      expect(comparison.decisions[0]?.status).toBe("wrong");
      expect(comparison.counts.wrong).toBe(1);
    },
  );

  it("counts a merge the pull request never acted on, without calling it wrong", () => {
    const comparison = compareDecisions([decision()], [outcome({ outcome: "not-merged" })]);
    expect(comparison.decisions[0]?.status).toBe("not-acted-on");
    expect(comparison.counts.notActedOn).toBe(1);
    expect(comparison.counts.wrong).toBe(0);
  });

  it("leaves a merge with an unknown outcome unresolved, never right", () => {
    const comparison = compareDecisions([decision()], [outcome({ outcome: "unknown" })]);
    expect(comparison.decisions[0]?.status).toBe("unresolved");
    expect(comparison.counts.right).toBe(0);
    expect(comparison.counts.securityMergeTrials).toBe(0);
  });

  it("leaves a merge with no outcome line at all unresolved", () => {
    const comparison = compareDecisions([decision()], []);
    expect(comparison.decisions[0]?.status).toBe("unresolved");
    expect(comparison.counts.unresolved).toBe(1);
  });

  it("says nothing can be wrong about a review, even one that was reverted", () => {
    const comparison = compareDecisions(
      [decision({ decision: "review", exitCode: 3 })],
      [outcome({ outcome: "reverted" })],
    );
    expect(comparison.decisions[0]?.status).toBe("not-a-merge");
    expect(comparison.counts.wrong).toBe(0);
  });

  it("judges a report-only line on the decision it recorded before the switch", () => {
    // Under reportOnly the reported decision is `review` whatever the checks
    // thought, so a line that only held the reported decision would compare
    // nothing and a trial could never earn its bar.
    const comparison = compareDecisions(
      [
        decision({
          decision: "review",
          exitCode: 3,
          reportOnly: true,
          decisionBeforeSwitches: "merge",
        }),
      ],
      [outcome({ outcome: "merged" })],
    );
    expect(comparison.decisions[0]?.status).toBe("right");
    expect(comparison.counts.securityMergeTrials).toBe(1);
  });

  it("counts a report-only merge the repository reverted as wrong", () => {
    const comparison = compareDecisions(
      [
        decision({
          decision: "review",
          exitCode: 3,
          reportOnly: true,
          decisionBeforeSwitches: "merge",
        }),
      ],
      [outcome({ outcome: "reverted" })],
    );
    expect(comparison.decisions[0]?.status).toBe("wrong");
    expect(comparison.counts.wrong).toBe(1);
    expect(comparison.decisions[0]?.reasons.join(" ")).toContain("reported as `review`");
  });

  it("keeps reporting the capped decision the line recorded, in the reasons", () => {
    const comparison = compareDecisions(
      [
        decision({
          decision: "review",
          exitCode: 3,
          reportOnly: true,
          decisionBeforeSwitches: "merge",
        }),
      ],
      [outcome({ outcome: "merged" })],
    );
    expect(comparison.decisions[0]?.record.decision).toBe("review");
    expect(comparison.decisions[0]?.record.decisionBeforeSwitches).toBe("merge");
  });

  it("judges an old report-only line on the decision it holds, which is the capped one", () => {
    // A line written before the field existed carries only the capped decision,
    // and the fallback must not read a merge into it.
    const comparison = compareDecisions(
      [decision({ decision: "review", exitCode: 3, reportOnly: true })],
      [outcome({ outcome: "merged" })],
    );
    expect(comparison.decisions[0]?.status).toBe("not-a-merge");
    expect(comparison.counts.securityMergeTrials).toBe(0);
  });

  it("lets the worst of two outcome lines decide", () => {
    const comparison = compareDecisions(
      [decision()],
      [outcome({ outcome: "reverted" }), outcome({ outcome: "merged" })],
    );
    expect(comparison.decisions[0]?.status).toBe("wrong");
  });

  it("matches a decision without a pr number by package and version", () => {
    const { pr: _dropped, ...noPr } = decision();
    const { pr: _droppedOutcome, ...noOutcomePr } = outcome();
    const comparison = compareDecisions(
      [noPr],
      [{ ...noOutcomePr, name: "express", toVersion: "5.0.1" } as OutcomeRecord],
    );
    expect(comparison.decisions[0]?.status).toBe("right");
    expect(comparison.decisions[0]?.matchedBy).toBe("package");
  });

  it("lists outcome lines that matched no decision", () => {
    const comparison = compareDecisions([decision()], [outcome(), outcome({ pr: 999 })]);
    expect(comparison.unmatchedOutcomes).toHaveLength(1);
    expect(comparison.unmatchedOutcomes[0]?.pr).toBe(999);
  });
});

describe("evaluateBar", () => {
  it("never meets an unset minimum: no bar set means no bar earned", () => {
    const comparison = compareDecisions([decision()], [outcome()]);
    const result = evaluateBar(comparison, {
      minSecurityPrs: undefined,
      maxWrongMergeDecisions: 0,
    });
    expect(result.met).toBe(false);
    expect(result.reasons.join("\n")).toContain("no minimum");
  });

  it("is met when the minimum ran and nothing was wrong", () => {
    const comparison = compareDecisions([decision()], [outcome()]);
    const result = evaluateBar(comparison, bar({ minSecurityPrs: 1 }));
    expect(result.met).toBe(true);
  });

  it("is not met when the minimum has not run yet", () => {
    const comparison = compareDecisions([decision()], [outcome()]);
    const result = evaluateBar(comparison, bar({ minSecurityPrs: 30 }));
    expect(result.met).toBe(false);
    expect(result.reasons.join("\n")).toContain("1 of the 30");
  });

  it("is not met when a wrong decision is over the budget", () => {
    const comparison = compareDecisions([decision()], [outcome({ outcome: "reverted" })]);
    const result = evaluateBar(comparison, bar());
    expect(result.met).toBe(false);
    expect(result.blockingWrongDecisions).toBe(1);
    expect(result.reasons.join("\n")).toContain("had to be undone");
  });

  it("reports unresolved decisions but never counts them as right", () => {
    const comparison = compareDecisions([decision()], []);
    const result = evaluateBar(comparison, bar({ minSecurityPrs: 1 }), 0);
    expect(result.met).toBe(false);
    expect(result.reasons.join("\n")).toContain("no known outcome yet");
  });
});
