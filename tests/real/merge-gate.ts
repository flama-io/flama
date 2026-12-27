/**
 * The CI gate of the real-world regression suite.
 *
 * The rule this repository holds itself to: **an upgrade that is known to be
 * bad and still comes back `merge` fails CI.** That is the only outcome that
 * fails, because it means a check claimed safety it did not have.
 *
 * The other direction is deliberately not a failure. A harmless upgrade that
 * lands in `review` is *counted and reported*: Flama refuses to merge what
 * it has not proven, so routing every unproven case to a human is correct, and
 * failing the build for it would push the project towards teaching the tool to
 * claim more than it checked. The counts are part of the report so a reader can
 * see how much of the suite is "not proven" rather than "broken".
 */

import type { MergeDecision } from "../../src/types.js";

/** What one case's run decided. */
export interface CaseOutcome {
  readonly id: string;
  readonly packageName: string;
  readonly fromVersion: string;
  readonly toVersion: string;
  /** True when the upgrade really does break something an application could do. */
  readonly knownBad: boolean;
  /** The decision the CLI reached. */
  readonly decision: MergeDecision;
  /** The verdict behind that decision. */
  readonly verdict: string;
  /** Exit code the command ended with. */
  readonly exitCode: number;
}

/** What the gate concluded about a whole suite run. */
export interface GateReport {
  /** Known-bad cases the CLI let merge: the failures. */
  readonly violations: readonly string[];
  /** Harmless cases routed to review: reported, never a failure. */
  readonly reviewCount: number;
  /** Harmless cases the CLI would have merged. */
  readonly harmlessMerged: readonly string[];
  /** Every case, so a report never has to be trusted for a case it omits. */
  readonly outcomes: readonly CaseOutcome[];
}

/**
 * Applies the gate.
 *
 * A known-bad case counts as a violation for *any* decision but `review`: a
 * `merge` is the failure the task names, and a run that could not decide is
 * reported through the case's own assertions rather than through this gate.
 */
export function evaluateGate(outcomes: readonly CaseOutcome[]): GateReport {
  const violations: string[] = [];
  const harmlessMerged: string[] = [];
  let reviewCount = 0;

  for (const outcome of outcomes) {
    if (outcome.knownBad && outcome.decision === "merge") {
      violations.push(
        `${outcome.id}: ${outcome.packageName} ${outcome.fromVersion} -> ${outcome.toVersion} ` +
          `is a known-bad upgrade and the run decided "merge" (verdict ${outcome.verdict}, exit ${String(outcome.exitCode)})`,
      );
      continue;
    }
    if (outcome.decision === "review") {
      reviewCount += 1;
    } else if (!outcome.knownBad) {
      harmlessMerged.push(outcome.id);
    }
  }

  return { violations, reviewCount, harmlessMerged, outcomes };
}

/**
 * The gate's verdict as one printable block, so a failing suite says what the
 * violations were and what the suite counted, not just a bare assertion.
 */
export function describeGate(report: GateReport): string {
  const lines = [
    `cases run: ${String(report.outcomes.length)}`,
    `routed to review (reported, not a failure): ${String(report.reviewCount)}`,
    `harmless cases that would merge: ${report.harmlessMerged.join(", ") || "none"}`,
  ];
  if (report.violations.length > 0) {
    lines.push(
      `known-bad upgrades that came back merge: ${report.violations.length}`,
      ...report.violations.map((line) => `  ${line}`),
    );
  } else {
    lines.push("known-bad upgrades that came back merge: none");
  }
  return lines.join("\n");
}

/** True when the run must fail CI. */
export function gateFailed(report: GateReport): boolean {
  return report.violations.length > 0;
}
