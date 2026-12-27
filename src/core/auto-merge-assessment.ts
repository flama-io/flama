/**
 * `core/auto-merge-assessment.ts` — may auto-merge be switched on?
 *
 * Switching auto-merge on is a human act, and this module answers the question a
 * human asks before doing it: is anything outstanding that should keep it off? The
 * answer comes from the audit's comparison, never from the tool's own confidence,
 * and nothing here switches anything on: the switch is a line in `.flama.json`
 * on the base branch (`docs/auto-merge.md`).
 *
 * The rule, which `docs/auto-merge.md` states and this module holds to: a wrong
 * `merge` decision turns auto-merge off for that repository until the case is in
 * the regression suite. Coverage is read from `tests/real/cases.json`, the file the
 * real-upgrade tests run, so "it is in the suite" means exactly that — a wrong
 * decision is not cleared by having been remembered, only by being replayed.
 */

import { type DecisionRecord } from "../types.js";
import { type RegressionCase } from "./log-parse.js";
import {
  type AuditedDecision,
  type AuditBar,
  type BarResult,
  type DecisionComparison,
  describeSubject,
  evaluateBar,
} from "./decision-audit.js";

/**
 * A `merge` decision that had to be undone, and whether the suite covers it.
 *
 * `coveredBy` is the regression case that already replays the upgrade, when there
 * is one. A covered case no longer holds auto-merge off: it is in the suite, so
 * the next version of the check is expected to catch it.
 */
export interface WrongDecision extends AuditedDecision {
  /** The regression case that already covers this decision, when there is one. */
  readonly coveredBy: RegressionCase | undefined;
}

/** Whether auto-merge may act on this repository, and why. */
export interface AutoMergeAssessment {
  /** Every wrong `merge` decision, covered or not. */
  readonly wrong: readonly WrongDecision[];
  /** The wrong decisions the regression suite does not cover yet. */
  readonly blocking: readonly WrongDecision[];
  /** The wrong decisions a suite case already replays. */
  readonly covered: readonly WrongDecision[];
  /** How the bar stood. */
  readonly bar: BarResult;
  /**
   * Whether auto-merge may act: the bar met and nothing outstanding.
   *
   * A human still has to turn it on in the base-ref policy — nothing here switches
   * it on — but this is what a repository is allowed to ask for.
   */
  readonly active: boolean;
  /** One line per reason, said whether the standing is on or off. */
  readonly reasons: readonly string[];
}

/**
 * Works out the auto-merge standing of a repository from a comparison and the suite.
 *
 * The rule the audit applies, and the one `docs/auto-merge.md` states: a wrong
 * `merge` decision turns auto-merge off for that repository until the case is in
 * the regression suite. Coverage is read from `tests/real/cases.json`, the file
 * the real-upgrade tests run, so "it is in the suite" means exactly that.
 */
export function assessAutoMerge(
  comparison: DecisionComparison,
  bar: AuditBar,
  cases: readonly RegressionCase[],
): AutoMergeAssessment {
  const wrong: WrongDecision[] = comparison.decisions
    .filter((entry) => entry.status === "wrong")
    .map((entry) => ({ ...entry, coveredBy: findCoveringCase(cases, entry.record) }));
  const blocking = wrong.filter((entry) => entry.coveredBy === undefined);
  const covered = wrong.filter((entry) => entry.coveredBy !== undefined);
  const bar_result = evaluateBar(comparison, bar, blocking.length);

  const reasons = [...bar_result.reasons];
  for (const entry of covered) {
    reasons.push(
      `line ${String(entry.line)} ${describeSubject(entry.record)} is already covered by case ${String(entry.coveredBy?.id)}, so it no longer holds auto-merge off`,
    );
  }
  if (blocking.length > 0) {
    reasons.push(
      "auto-merge is off for this repository: add a case for each decision above to tests/real/cases.json, or set autoMerge.enabled to false in .flama.json on the base branch",
    );
  }
  const active = bar_result.met && blocking.length === 0;
  if (active) {
    reasons.unshift(
      "the bar is met and nothing is outstanding, so this repository may set autoMerge.enabled to true in .flama.json on the base branch",
    );
  }
  return { wrong, blocking, covered, bar: bar_result, active, reasons };
}

/**
 * The regression case that already covers a decision, if there is one.
 *
 * A case covers a decision when it names the same package, and the same versions
 * too when it names them: a case about a different upgrade of the same package is
 * not a case about this one.
 */
export function findCoveringCase(
  cases: readonly RegressionCase[],
  record: DecisionRecord,
): RegressionCase | undefined {
  for (const change of record.packages) {
    const match = cases.find(
      (entry) =>
        entry.packageName === change.name &&
        (entry.toVersion === undefined || entry.toVersion === change.toVersion) &&
        (entry.fromVersion === undefined || entry.fromVersion === change.fromVersion),
    );
    if (match !== undefined) {
      return match;
    }
  }
  return undefined;
}
