/**
 * The report a `check` run ends with when it did not get to finish.
 *
 * A run that died half way through still owes a report: the answers the finished
 * checks earned are worth printing, and every check that did not answer has to be
 * named rather than quietly left out. This module turns what a run holds — or, for
 * a run that cannot get any further, what the journal on disk holds — into that
 * report.
 *
 * Nothing here can turn a partial run into a verdict. Every check without a
 * recorded answer is `unknown` with the reason, and the decision is `review`
 * whatever the finished checks said, because a half-checked pull request has not
 * been checked.
 */

import type { CheckId, CheckResult, CheckRunReport, EcosystemId } from "../types.js";
import type { PackageChange } from "../core/lockfile-diff.js";
import { categoryOf } from "../core/check-categories.js";
import { CHECK_DEFINITIONS } from "../core/checks.js";
import { deriveCheckVerdict, derivePullRequestVerdict } from "../core/verdict.js";
import { EXIT_INCONCLUSIVE } from "./exit-codes.js";

/** The registry's own order, which is the order a report lists its checks in. */
const CHECK_IDS: readonly CheckId[] = CHECK_DEFINITIONS.map((definition) => definition.id);

/** A report entry for one package, however far the run got with it. */
export type PartialPackageReport = CheckRunReport["packages"][number];

/** A package the run did not finish checking, with whatever answers it earned. */
export interface UnfinishedPackage {
  readonly change: PackageChange;
  /** The results the journal holds for this package, in any order. */
  readonly recorded: readonly CheckResult[];
  /**
   * Why the answers stop here. Defaults to a reason about the run having ended;
   * a package the run never reached is named as such.
   */
  readonly reason?: string;
}

/** Why a check has no answer, for a package the run never reached. */
export const NEVER_REACHED = "the run stopped before this package was checked";

/**
 * What tells two packages of a run apart.
 *
 * The name alone is not enough: one lockfile can hold the same package twice —
 * `node_modules/left-pad` and `node_modules/a/node_modules/left-pad` — and a
 * report keyed by name would merge their answers and drop one of the two entries
 * out of the report altogether. The lockfile path is the identity of an instance,
 * so the pair of them is the identity of a package.
 */
export function packageKey(change: Pick<PackageChange, "name" | "lockfilePath">): string {
  return `${change.lockfilePath}\u0000${change.name}`;
}

/**
 * Fills in the checks that never answered.
 *
 * @param recorded The results the run has, in any order.
 * @param reason Why the rest have no answer, in the words a report should use.
 * @returns One result per registered check, in registry order: the recorded
 *   answer where there is one, `unknown` naming `reason` where there is not.
 */
export function withUnanswered(
  recorded: readonly CheckResult[],
  reason: string,
  expected: readonly CheckId[] = CHECK_IDS,
): CheckResult[] {
  const answers = new Map(recorded.map((result) => [result.check, result]));
  return expected.map((id) => {
    const answer = answers.get(id);
    return (
      answer ?? {
        check: id,
        category: categoryOf(id),
        status: "unknown" as const,
        evidence: `not checked: ${reason}`,
        reasons: [reason],
      }
    );
  });
}

/**
 * The report entry for one package that did not finish being checked.
 *
 * @param entry The package, and what the run recorded for it.
 */
export function partialPackage(entry: UnfinishedPackage): PartialPackageReport {
  const checks = withUnanswered(entry.recorded, entry.reason ?? "the run ended before it answered");
  return {
    change: entry.change,
    checks,
    verdict: deriveCheckVerdict(checks),
  };
}

/**
 * One result as the journal holds it: the answer, and the package it was about.
 *
 * The package name is what lets a journal read back after a crash say which
 * answers belong together, and which packages have none.
 */
export interface JournalEntry {
  readonly name: string;
  readonly change: PackageChange;
  readonly result: CheckResult;
}

/**
 * The packages of a run that did not finish, rebuilt from its journal.
 *
 * @param entries What the journal holds, in the order it was written.
 * @param changes Every package the run set out to check, in order.
 * @param reason Why the answers stop where they do.
 * @returns One entry per package with an answer, then one per package it never
 *   reached — the ones the run was up to when it stopped, and those behind them.
 *   Results for packages the run had no business checking are left out.
 */
export function unfinishedFromJournal(input: {
  entries: readonly JournalEntry[];
  changes: readonly PackageChange[];
  reason: string;
}): UnfinishedPackage[] {
  const planned = new Set(input.changes.map((change) => packageKey(change)));
  const byKey = new Map<string, UnfinishedPackage>();
  for (const entry of input.entries) {
    const key = packageKey(entry.change);
    if (!planned.has(key)) continue;
    const existing = byKey.get(key);
    if (existing === undefined) {
      byKey.set(key, {
        change: entry.change,
        recorded: [entry.result],
        reason: input.reason,
      });
      continue;
    }
    byKey.set(key, {
      ...existing,
      recorded: [...existing.recorded, entry.result],
    });
  }
  const rest = input.changes
    .filter((change) => !byKey.has(packageKey(change)))
    .map((change) => ({ change, recorded: [] as readonly CheckResult[], reason: NEVER_REACHED }));
  return [...byKey.values(), ...rest];
}

/** What {@link buildPartialReport} needs: what finished, and how the run ended. */
export interface PartialReportInput {
  readonly ecosystem: EcosystemId;
  readonly baseRef: string;
  /** The packages whose checks all finished, as the run reported them. */
  readonly finished: readonly PartialPackageReport[];
  /** The packages that did not finish, with whatever answers they earned. */
  readonly unfinished?: readonly UnfinishedPackage[];
  /** Why the run ended early, in the words a report should use. */
  readonly reason: string;
  /** Where the finished results are on disk, so a reader can find them. */
  readonly journalPath?: string | undefined;
}

/**
 * Assembles the report of a run that did not finish.
 *
 * The report is always valid: it parses, it names every package and every
 * check, and no check it has no answer for is ever anything but `unknown`. The
 * decision is `review` and the exit code the one for a run that could not be
 * completed, whatever the finished checks said.
 */
export function buildPartialReport(input: PartialReportInput): CheckRunReport {
  const packages = [...input.finished, ...(input.unfinished ?? []).map(partialPackage)];
  const pullRequest = derivePullRequestVerdict(packages.map((entry) => entry.verdict));
  return {
    ecosystem: input.ecosystem,
    status: "inconclusive",
    baseRef: input.baseRef,
    packages,
    verdict: pullRequest.verdict,
    decision: "review",
    reasons: [
      input.reason,
      ...pullRequest.reasons,
      ...(input.journalPath === undefined
        ? []
        : [`the checks that did finish are recorded in ${input.journalPath}`]),
    ],
    exitCode: EXIT_INCONCLUSIVE,
  };
}
