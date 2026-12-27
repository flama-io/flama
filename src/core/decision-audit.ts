/**
 * `core/decision-audit.ts` — comparing what Flama decided with what
 * happened afterwards.
 *
 * A decision is a claim about the future: "merge this" says that the pull request
 * will be all right after it merges. The only way to find out whether the claim
 * was any good is to look at what happened, and looking is this module.
 *
 * It compares the two append-only logs — the decision log `flama check --record`
 * writes and the outcome log whoever keeps the repository writes — counts what came
 * of it, and measures that against the bar the repository set before the trial
 * started. Whether auto-merge may be switched on is one step further and lives in
 * `auto-merge-assessment.ts`; reading the files themselves is `log-parse.ts`.
 *
 * Rules this module holds to:
 * - **Only a `merge` decision can be wrong.** A review asked a human to look, so
 *   what the human made of it says nothing about the decision.
 * - **A merge decision is judged on what the checks decided.** Under `reportOnly`
 *   the reported decision is `review` whatever the checks thought, so a line is
 *   judged on `decisionBeforeSwitches` and still says what was reported.
 * - **A merge that had to be undone is wrong.** `fixed-by-hand`, `reverted` and
 *   `rolled-back` all mean the merge did not hold; `merged` on its own means it
 *   did.
 * - **Not knowing is not knowing.** An outcome that is missing or `unknown`
 *   leaves the decision unresolved. It is never counted as right, never counted
 *   toward the bar, and the audit says how many there are.
 * - **Where two outcome lines match, the worse one decides.** A later line that
 *   says `merged` cannot hide an earlier one that says `reverted`; the audit is
 *   the thing a repository reads to find out it was wrong, so it errs that way.
 * - **Nothing here reads git, the network or the clock.** Every function is pure,
 *   so a decision can be re-judged from the same two files any time.
 */

import {
  UNDONE_OUTCOMES,
  type DecisionOutcome,
  type DecisionRecord,
  type OutcomeRecord,
} from "../types.js";
import { effectiveDecision } from "./log-parse.js";

/**
 * How a decision line matched an outcome line.
 *
 * A pull request number is the join the repository means; a package and a version
 * are the fallback for runs recorded without one.
 */
export type MatchedBy = "pull-request" | "package" | undefined;

/** What became of one decision. */
export type DecisionStatus =
  /** The pull request merged and stayed merged. */
  | "right"
  /** The merge had to be patched, reverted or rolled back. */
  | "wrong"
  /** The decision was a review: nothing about the merge can be wrong. */
  | "not-a-merge"
  /** The pull request never merged, so the decision was never acted on. */
  | "not-acted-on"
  /** Nobody has said what happened yet. */
  | "unresolved";

/** One decision line, judged. */
export interface AuditedDecision {
  /** The line, as recorded. */
  readonly record: DecisionRecord;
  /** Which line of the log it was, counted from 1, for a reader going to look. */
  readonly line: number;
  /** How it was matched, or `undefined` when no outcome line spoke about it. */
  readonly matchedBy: MatchedBy;
  /** The verdict about this decision. */
  readonly status: DecisionStatus;
  /** Why, in the wording the report prints. */
  readonly reasons: readonly string[];
}

/** A whole decision log, judged. */
export interface DecisionComparison {
  /** Every decision line, in the order they were recorded. */
  readonly decisions: readonly AuditedDecision[];
  /** Outcome lines that matched no decision, so a reader can see what was missed. */
  readonly unmatchedOutcomes: readonly OutcomeRecord[];
  /** How the log adds up. */
  readonly counts: AuditCounts;
}

/** The numbers a comparison adds up to. */
export interface AuditCounts {
  /** Decision lines read. */
  readonly total: number;
  /** Lines whose decision was `merge`. */
  readonly mergeDecisions: number;
  /** Lines whose decision was `review`. */
  readonly reviewDecisions: number;
  /** `merge` decisions that held. */
  readonly right: number;
  /** `merge` decisions that had to be undone. */
  readonly wrong: number;
  /** `merge` decisions nobody has said anything about yet. */
  readonly unresolved: number;
  /** `merge` decisions the pull request never acted on. */
  readonly notActedOn: number;
  /** Security pull requests with a `merge` decision and a known outcome. */
  readonly securityMergeTrials: number;
  /** Security pull requests the log says anything about, whatever was decided. */
  readonly securityResolved: number;
  /** Security pull requests the log says nothing about. */
  readonly securityUnknown: number;
}

/** The bar a repository set for itself before the trial started. */
export interface AuditBar {
  /** Security pull requests the trial has to run on. Unset means unset, not zero. */
  readonly minSecurityPrs: number | undefined;
  /** Wrong `merge` decisions tolerated; zero unless the repository said otherwise. */
  readonly maxWrongMergeDecisions: number;
}

/** How the bar stood after the comparison. */
export interface BarResult {
  /** Whether the bar is met. False for an unset minimum and for any wrong decision. */
  readonly met: boolean;
  readonly minSecurityPrs: number | undefined;
  readonly maxWrongMergeDecisions: number;
  readonly securityMergeTrials: number;
  readonly wrongMergeDecisions: number;
  /** Wrong `merge` decisions the regression suite does not cover. */
  readonly blockingWrongDecisions: number;
  /** One line per reason, said whether the bar was met or not. */
  readonly reasons: readonly string[];
}

/**
 * Whether a repository has earned auto-merge.
 *
 * Two things are measured, and both have to hold:
 * - **the minimum**: enough security pull requests with a `merge` decision whose
 *   outcome is known. An unset minimum is never met: a repository that set no bar
 *   has not decided what it would take, and "no wrong decisions" out of three pull
 *   requests is not the same claim as "no wrong decisions" out of a hundred.
 * - **the wrong-decision budget**: no more wrong `merge` decisions than the
 *   repository allowed, counted over the ones the regression suite does not yet
 *   cover (`assessAutoMerge` decides which those are).
 *
 * Unresolved decisions are reported but never counted either way: not knowing what
 * happened is not evidence a decision was right.
 */
export function evaluateBar(
  comparison: DecisionComparison,
  bar: AuditBar,
  blockingWrong: number = comparison.counts.wrong,
): BarResult {
  const { counts } = comparison;
  const reasons: string[] = [];
  const wrongOver = blockingWrong > bar.maxWrongMergeDecisions;
  const enoughTrials =
    bar.minSecurityPrs !== undefined && counts.securityMergeTrials >= bar.minSecurityPrs;

  if (wrongOver) {
    reasons.push(
      `${String(blockingWrong)} merge ${blockingWrong === 1 ? "decision" : "decisions"} had to be undone, ${blockingWrong === 1 ? "which the regression suite does not cover" : "none of which the regression suite covers"}, and the bar allows ${String(bar.maxWrongMergeDecisions)}: auto-merge stays off until each case is in the suite`,
    );
  }
  if (bar.minSecurityPrs === undefined) {
    reasons.push(
      "the repository set no minimum number of security pull requests, so there is no bar to meet: set autoMerge.minSecurityPrs before the trial starts",
    );
  } else if (!enoughTrials) {
    reasons.push(
      `${String(counts.securityMergeTrials)} of the ${String(bar.minSecurityPrs)} security pull requests the bar needs have a merge decision with a known outcome`,
    );
  }
  if (counts.unresolved > 0) {
    reasons.push(
      `${String(counts.unresolved)} ${counts.unresolved === 1 ? "merge decision" : "merge decisions"} ${counts.unresolved === 1 ? "has" : "have"} no known outcome yet, and none of them is counted as right`,
    );
  }
  if (counts.securityUnknown > 0) {
    reasons.push(
      `${String(counts.securityUnknown)} decision ${counts.securityUnknown === 1 ? "line" : "lines"} ${counts.securityUnknown === 1 ? "does" : "do"} not say whether the pull request was a security one, so ${counts.securityUnknown === 1 ? "it" : "they"} cannot count toward the bar`,
    );
  }

  const met = !wrongOver && enoughTrials;
  return {
    met,
    minSecurityPrs: bar.minSecurityPrs,
    maxWrongMergeDecisions: bar.maxWrongMergeDecisions,
    securityMergeTrials: counts.securityMergeTrials,
    wrongMergeDecisions: counts.wrong,
    blockingWrongDecisions: blockingWrong,
    reasons,
  };
}

/**
 * Judges every decision line against the outcome lines.
 *
 * Pure: the same two logs always give the same comparison, so a repository can
 * re-read its history and get the answer it got last time.
 */
export function compareDecisions(
  decisions: readonly DecisionRecord[],
  outcomes: readonly OutcomeRecord[],
): DecisionComparison {
  const audited: AuditedDecision[] = [];
  const matched = new Set<number>();

  decisions.forEach((record, index) => {
    const line = index + 1;
    const byPr =
      record.pr === undefined ? [] : outcomesWhere(outcomes, (entry) => entry.pr === record.pr);
    const matches =
      byPr.length > 0
        ? byPr
        : outcomesWhere(
            outcomes,
            (entry) =>
              entry.pr === undefined &&
              record.packages.some(
                (change) => change.name === entry.name && change.toVersion === entry.toVersion,
              ),
          );
    for (const match of matches) {
      const at = outcomes.indexOf(match);
      if (at >= 0) {
        matched.add(at);
      }
    }

    if (effectiveDecision(record) === "review") {
      audited.push({
        record,
        line,
        matchedBy:
          matches.length > 0 ? (record.pr === undefined ? "package" : "pull-request") : undefined,
        status: "not-a-merge",
        reasons: [
          "the decision was a review: a human looked, so what happened afterwards is not a verdict on the decision",
        ],
      });
      return;
    }

    if (matches.length === 0) {
      audited.push({
        record,
        line,
        matchedBy: undefined,
        status: "unresolved",
        reasons: [
          record.pr === undefined
            ? "no outcome was recorded for this decision, and it carries no pull request number to match one by"
            : `nothing was recorded about pull request ${describePr(record)} afterwards`,
        ],
      });
      return;
    }

    const outcome = worstOutcome(matches.map((entry) => entry.outcome));
    const judged = judgeMerge(record, outcome);
    audited.push({
      record,
      line,
      matchedBy: record.pr !== undefined && byPr.length > 0 ? "pull-request" : "package",
      status: judged.status,
      reasons: judged.reasons,
    });
  });

  const unmatchedOutcomes = outcomes.filter((_, index) => !matched.has(index));
  return { decisions: audited, unmatchedOutcomes, counts: countDecisions(audited) };
}

/**
 * The clause a capped decision carries, when it carries one.
 *
 * A report-only line reads `review` while the checks decided `merge`, and every
 * reason here is about what the checks decided. Without the clause a reader would
 * see a line saying `review` and reasons about a merge decision, and could only
 * conclude the log was inconsistent.
 */
function cappedBy(record: DecisionRecord): string {
  return record.reportOnly && record.decision !== effectiveDecision(record)
    ? ` (reported as \`${record.decision}\` because the repository is report-only)`
    : "";
}

/** Why a merge decision turned out the way it did. */
function judgeMerge(
  record: DecisionRecord,
  outcome: DecisionOutcome,
): { status: DecisionStatus; reasons: readonly string[] } {
  const subject = describeSubject(record);
  const cap = cappedBy(record);
  if (isUndone(outcome)) {
    return {
      status: "wrong",
      reasons: [
        `the decision was merge${cap} and ${subject} was ${outcomeLabel(outcome)} afterwards: the decision was wrong`,
      ],
    };
  }
  if (outcome === "merged") {
    return {
      status: "right",
      reasons: [`the decision was merge${cap} and ${subject} merged and stayed merged`],
    };
  }
  if (outcome === "not-merged") {
    return {
      status: "not-acted-on",
      reasons: [
        `the decision was merge${cap} but ${subject} was never merged, so the decision was never acted on`,
      ],
    };
  }
  return {
    status: "unresolved",
    reasons: [
      `the outcome for ${subject} is not known yet, so the decision is not counted as right`,
    ],
  };
}

/** Whether the outcome means the merge had to be undone. */
function isUndone(outcome: DecisionOutcome): boolean {
  return UNDONE_OUTCOMES.includes(outcome);
}

/** How the comparison adds up. */
function countDecisions(audited: readonly AuditedDecision[]): AuditCounts {
  let mergeDecisions = 0;
  let reviewDecisions = 0;
  let right = 0;
  let wrong = 0;
  let unresolved = 0;
  let notActedOn = 0;
  let securityMergeTrials = 0;
  let securityResolved = 0;
  let securityUnknown = 0;

  for (const entry of audited) {
    if (effectiveDecision(entry.record) === "merge") {
      mergeDecisions += 1;
    } else {
      reviewDecisions += 1;
    }
    if (entry.record.security === undefined) {
      securityUnknown += 1;
    }
    if (entry.status === "right") {
      right += 1;
    } else if (entry.status === "wrong") {
      wrong += 1;
    } else if (entry.status === "unresolved") {
      unresolved += 1;
    } else if (entry.status === "not-acted-on") {
      notActedOn += 1;
    }
    if (entry.record.security === true && entry.status !== "unresolved") {
      securityResolved += 1;
    }
    if (
      entry.record.security === true &&
      effectiveDecision(entry.record) === "merge" &&
      (entry.status === "right" || entry.status === "wrong")
    ) {
      securityMergeTrials += 1;
    }
  }

  return {
    total: audited.length,
    mergeDecisions,
    reviewDecisions,
    right,
    wrong,
    unresolved,
    notActedOn,
    securityMergeTrials,
    securityResolved,
    securityUnknown,
  };
}

/** Every outcome line matching a decision. */
function outcomesWhere(
  outcomes: readonly OutcomeRecord[],
  predicate: (entry: OutcomeRecord) => boolean,
): readonly OutcomeRecord[] {
  return outcomes.filter(predicate);
}

/**
 * The worst outcome among the lines that matched one decision.
 *
 * Order of badness is fixed rather than positional: a `merged` line added later
 * cannot undo an earlier `reverted` one, because the audit exists to find out that
 * a decision was wrong.
 */
function worstOutcome(outcomes: readonly DecisionOutcome[]): DecisionOutcome {
  const rank = (outcome: DecisionOutcome): number => {
    if (isUndone(outcome)) {
      return 3;
    }
    if (outcome === "unknown") {
      return 2;
    }
    if (outcome === "not-merged") {
      return 1;
    }
    return 0;
  };
  return outcomes.reduce(
    (worst, outcome) => (rank(outcome) > rank(worst) ? outcome : worst),
    outcomes[0] as DecisionOutcome,
  );
}

/** How an outcome reads in a sentence. */
function outcomeLabel(outcome: DecisionOutcome): string {
  return outcome === "fixed-by-hand" ? "patched by hand" : outcome.replace(/-/g, " ");
}

/** "pull request #42", or the packages when no number was recorded. */
function describePr(record: DecisionRecord): string {
  return `#${String(record.pr)}`;
}

/** What a decision was about, for a sentence a human reads. */
export function describeSubject(record: DecisionRecord): string {
  if (record.pr !== undefined) {
    return `pull request #${String(record.pr)}`;
  }
  const [first] = record.packages;
  return first === undefined
    ? "the decision"
    : `${first.name} ${first.fromVersion} → ${first.toVersion}`;
}
