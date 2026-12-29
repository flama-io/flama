import type {
  CheckCategory,
  CheckResult,
  CheckRunReport,
  CheckStatus,
  CheckVerdict,
  MergeDecision,
  ModelReview,
  PackageCheckReport,
  UpgradeVerdict,
} from "../types.js";
import { isGateCategory } from "../types.js";
import { ALLOW_UNCOVERED_MERGE_ENV } from "./env.js";

/**
 * Turns a set of check results into the verdict and the decision that follow
 * from them.
 *
 * This module is deliberately free of git, the filesystem, the network and the
 * cache: it is a pure function, so every row of the verdict table can be
 * asserted in a unit test.
 *
 * Two rules from `docs/exit-codes.md` decide everything here:
 *
 * 1. A check that did not run is not a pass. `unknown` prevents the verdicts
 *    it bears on, and the reason is reported either way.
 * 2. Nothing here reports a pass for something that was not checked.
 *
 * The `trust` and `pr-contents` checks are *gates*: their outcome can force a
 * review but can never invent or improve a verdict about the code. A gate that
 * failed or could not answer always forces the review — there is no option that
 * turns a gate off, because a gate is what keeps a dependency pull request from
 * carrying source code.
 */

/** Whether the repository opted in to merging the uncovered `tested` case. */
export interface DeriveVerdictOptions {
  /**
   * When `true`, a `tested` verdict whose tests left reachable code unrun is
   * allowed to merge. The default is `false`: the uncovered case needs a
   * human.
   */
  readonly allowUncoveredMerge?: boolean;
}

/**
 * Which verdicts an `unknown` in each category prevents.
 *
 * An `unknown` prevents every verdict whose claim it leaves a hole in:
 *
 * - `proven` claims nothing the app runs has changed. Whether the tests ran the
 *   changed code has no bearing on that, so `coverage` does not block it;
 * - `tested` claims nothing the project uses broke and its tests ran the changed
 *   code. What the app can load and what it deploys are other questions;
 * - `untested` claims only that nothing the project uses broke, so only the
 *   compatibility checks block it.
 *
 * The gates prevent nothing, because a gate never produces a code verdict.
 */
export const UNKNOWN_BLOCKS: Readonly<Record<CheckCategory, readonly UpgradeVerdict[]>> = {
  compatibility: ["proven", "tested", "untested"],
  "build-test": ["proven", "tested"],
  reachability: ["proven"],
  "build-output": ["proven"],
  coverage: ["tested"],
  trust: [],
  "pr-contents": [],
};

const VERDICT_RANK: Readonly<Record<UpgradeVerdict, number>> = {
  breaking: 0,
  inconclusive: 1,
  untested: 2,
  reviewed: 3,
  tested: 4,
  proven: 5,
};

/**
 * Maps check results onto a verdict and the decision that follows from it.
 *
 * Precedence:
 * - any failed check about the code means `breaking`, whatever else happened;
 * - otherwise, a `proven` verdict needs a proof (see {@link isProven}), no
 *   unknown that blocks `proven`, and no check other than coverage naming code
 *   that went unrun. Coverage is expected to: tests cannot run changed code the
 *   app never loads;
 * - otherwise an unknown about compatibility is `inconclusive`: whether
 *   something the project uses broke is the question, and it has no answer. An
 *   API that could not be read is not part of it when the project neither imports
 *   nor names the package, though it still rules out `tested`;
 * - otherwise `tested` needs a passing build and tests that ran all the changed
 *   code. It merges when what the app loads was traced too, because code is not
 *   all a package can change;
 * - anything else is `untested`, which is a review (the repository can opt in to
 *   merging it when the tests passed and only left code unrun).
 *
 * A failed gate (`trust`, `pr-contents`) leaves the verdict alone and forces
 * the decision to `review`. Whatever the mode a run is in, nothing here merges
 * over a gate that spoke up.
 *
 * @param results Every check result for one changed package. An empty set has
 *   nothing to say and yields `inconclusive`.
 * @param options Verdict-table options; see {@link DeriveVerdictOptions}.
 * @returns The verdict, the decision and one reason per check that mattered.
 */
export function deriveCheckVerdict(
  results: readonly CheckResult[],
  options: DeriveVerdictOptions = {},
): CheckVerdict {
  if (results.length === 0) {
    return inconclusive(["no check ran, so nothing is known about this package"], "review");
  }

  const failed = results.filter((result) => result.status === "fail");
  const unknown = results.filter((result) => result.status === "unknown");
  const codeFailures = failed.filter((result) => !isGateCategory(result.category));
  const gateFailures = failed.filter((result) => isGateCategory(result.category));
  const gateUnknown = unknown.filter((result) => isGateCategory(result.category));
  const codeUnknown = unknown.filter((result) => !isGateCategory(result.category));

  const gateEvidence = [...gateFailures, ...gateUnknown].map((result) => result.evidence);
  const gatesForceReview = gateEvidence.length > 0;

  // A failed check about the code outweighs everything else: the upgrade is
  // proven bad, and the reasons say by what.
  if (codeFailures.length > 0) {
    return {
      verdict: "breaking",
      decision: "review",
      reasons: [...codeFailures.map((result) => result.evidence), ...gateEvidence],
    };
  }

  const open = codeUnknown.filter((result) => !isBesideThePoint(result, results));
  const blocked = blockedVerdicts(open);
  // Not a reason to doubt what the project uses, but no basis for a merge.
  if (open.length < codeUnknown.length) blocked.add("tested");
  const coverage = results.find(
    (result) => result.category === "coverage" && result.status === "pass",
  );
  // Code a check named as not exercised. Only the coverage check is expected to
  // carry one, but a list on any other check is evidence about unrun code too:
  // it is reported, and it is never silently dropped.
  const uncovered = results.flatMap((result) => result.uncovered ?? []);

  const unexplained = results.some(
    (result) => result.category !== "coverage" && (result.uncovered ?? []).length > 0,
  );

  if (isProven(results, codeUnknown) && !unexplained) {
    const reasons = evidenceLines(results, gatesForceReview ? gateEvidence : undefined);
    return gatesForceReview
      ? { verdict: "proven", decision: "review", reasons }
      : { verdict: "proven", decision: "merge", reasons };
  }

  const compared = results.some(
    (result) => result.category === "compatibility" && result.status === "pass",
  );
  if (compared && !blocked.has("untested")) {
    const passed = results.some(
      (result) => result.category === "build-test" && result.status === "pass",
    );
    // Tests cannot have run changed code when there was none to run: what changed
    // may be a binary, a data file or a type.
    const measured = coverage !== undefined && coverage.coverage?.entries.length !== 0;
    const ran = passed && measured && !blocked.has("tested");
    const verdict = ran && uncovered.length === 0 ? "tested" : "untested";
    const mayMerge = ran && (uncovered.length === 0 || options.allowUncoveredMerge === true);
    const traced = !codeUnknown.some((result) => result.category === "reachability");
    const reasons = [
      ...codeUnknown.map((result) => result.evidence),
      ...uncoveredLines(uncovered),
      ...evidenceLines(results.filter((result) => result.status !== "unknown")),
      ...gateEvidence,
    ];
    if (mayMerge && traced && !gatesForceReview) return { verdict, decision: "merge", reasons };
    if (ran && !mayMerge) {
      reasons.push(
        `the uncovered case is not merged by default: set ${ALLOW_UNCOVERED_MERGE_ENV}=1 in the environment to allow it`,
      );
    }
    return { verdict, decision: "review", reasons: dedupe(reasons) };
  }

  const reasons = [
    ...unknown.map((result) => result.evidence),
    ...(unknown.length === 0 ? ["no check compared how the project uses the package"] : []),
    ...evidenceLines(
      results.filter((result) => result.status === "pass" || result.status === "differs"),
    ),
    ...gateEvidence,
  ];
  return inconclusive(dedupe(reasons), "review");
}

/**
 * Whether a model may be asked about this package.
 *
 * Only an open question is worth asking. A break that a check found stays one, and
 * so does a gate that asked for a person: no opinion outweighs either.
 */
export function isOpenQuestion({ verdict, checks, notInstallable }: PackageCheckReport): boolean {
  return (
    verdict.decision === "review" &&
    verdict.verdict !== "breaking" &&
    notInstallable === undefined &&
    checks.every(
      ({ status, category }) =>
        status !== "fail" && (status === "pass" || !isGateCategory(category)),
    )
  );
}

/** The verdict once a model has spoken. Only "safe" changes the decision. */
export function withReview(verdict: CheckVerdict, review: ModelReview): CheckVerdict {
  const said = review.reasons.map((reason) => `${review.model}: ${reason}`);
  if (review.verdict === "safe") {
    return { verdict: "reviewed", decision: "merge", reasons: [...said, ...verdict.reasons] };
  }
  const answer = review.verdict === "none" ? "no review" : `the review says "${review.verdict}"`;
  return { ...verdict, reasons: [...said.map((line) => `${answer}, ${line}`), ...verdict.reasons] };
}

/**
 * Whether an unknown about a package's API says nothing about this project.
 *
 * That takes a package the project neither imports nor names anywhere, and a
 * comparison that found no break. A known break that something else may use is
 * an open question, whoever imports the package.
 */
function isBesideThePoint(unknown: CheckResult, results: readonly CheckResult[]): boolean {
  if (unknown.check !== "api-surface" && unknown.check !== "type-compile") return false;
  if (unknown.knownBreak === true) return false;
  return results.some(
    ({ check, status, imported, named }) =>
      check === "app-usage" && status === "pass" && imported === false && named === undefined,
  );
}

/**
 * Takes the worst verdict among a pull request's packages: a pull request takes
 * the worst decision of its packages, and `review` beats `merge`.
 *
 * @param packages One verdict per changed package, in report order.
 * @returns The pull request's verdict, decision and the reasons behind it.
 */
export function derivePullRequestVerdict(packages: readonly CheckVerdict[]): CheckVerdict {
  if (packages.length === 0) {
    return inconclusive(["no changed package was checked"], "review");
  }

  const verdict = packages
    .map((entry) => entry.verdict)
    .reduce<UpgradeVerdict>(
      (worst, current) => (VERDICT_RANK[current] < VERDICT_RANK[worst] ? current : worst),
      "proven",
    );
  const decision: MergeDecision = packages.some((entry) => entry.decision === "review")
    ? "review"
    : "merge";

  return { verdict, decision, reasons: dedupe(packages.flatMap((entry) => entry.reasons)) };
}

/**
 * Whether a pull request passed with flying colours: in Seville, `flama`.
 *
 * It takes more than a merge. Every package was compared on this machine and came
 * out `proven` or `tested`, and no gate asked for a review. An `untested` package
 * that the repository chose to merge is not flama. A report-only repository, or one
 * with auto-merge off, can still have a flama pull request: those switches say who
 * merges, not how good the upgrade is.
 */
export function isFlama(
  report: Pick<CheckRunReport, "status" | "packages" | "verdict" | "decision" | "runMode">,
): boolean {
  return (
    report.status === "compared" &&
    report.packages.length > 0 &&
    report.packages.every((entry) => entry.notInstallable === undefined) &&
    (report.verdict === "proven" || report.verdict === "tested") &&
    (report.runMode?.decisionBeforeSwitches ?? report.decision) === "merge"
  );
}

/**
 * The exit code a `check` run ends with.
 *
 * - `0` the verdict is merge;
 * - `1` breaking;
 * - `2` inconclusive, or the run itself failed;
 * - `3` review for another reason, such as unrun reachable code.
 */
export function checkExitCode(verdict: CheckVerdict): number {
  if (verdict.decision === "merge") {
    return 0;
  }
  if (verdict.verdict === "breaking") {
    return 1;
  }
  if (verdict.verdict === "inconclusive") {
    return 2;
  }
  return 3;
}

/**
 * Whether the checks prove that nothing the application runs has changed.
 *
 * Three kinds of proof exist, and each one is complete:
 *
 * - both versions contain the **same code** (`sameCode`), or nothing here loads a
 *   file that changed (`unused`). There is nothing left for another check to
 *   find, so no unknown weakens it;
 * - the **build output** was rebuilt, is identical, and loads nothing changed at
 *   runtime (`standalone`). What the sources can reach no longer matters then,
 *   so neither an `unknown` nor a `differs` from reachability weakens it;
 * - **reachability** passed and there is no build step. With one, a changed build
 *   tool can alter what is deployed without the app ever loading it, so an
 *   output that differs or could not be compared defeats this proof.
 */
function isProven(results: readonly CheckResult[], codeUnknown: readonly CheckResult[]): boolean {
  const answers = (category: CheckCategory, status: CheckStatus): boolean =>
    results.some((result) => result.category === category && result.status === status);

  if (
    results.some(
      ({ status, sameCode, unused }) => status === "pass" && (sameCode === true || unused === true),
    )
  )
    return true;

  const sameOutput = results.some(
    (result) =>
      result.category === "build-output" && result.status === "pass" && result.standalone === true,
  );
  if (sameOutput && !answers("build-output", "unknown") && !answers("build-output", "differs")) {
    const rest = codeUnknown.filter((result) => result.category !== "reachability");
    return !blockedVerdicts(rest).has("proven");
  }
  return (
    answers("reachability", "pass") &&
    !answers("reachability", "differs") &&
    !answers("build-output", "differs") &&
    !blockedVerdicts(codeUnknown).has("proven")
  );
}

/** Which verdicts the given unknown results prevent, per {@link UNKNOWN_BLOCKS}. */
function blockedVerdicts(unknown: readonly CheckResult[]): Set<UpgradeVerdict> {
  const blocked = new Set<UpgradeVerdict>();
  for (const result of unknown) {
    for (const verdict of UNKNOWN_BLOCKS[result.category]) {
      blocked.add(verdict);
    }
  }
  return blocked;
}

/** One line per check result, so a reader can follow the verdict. */
function evidenceLines(results: readonly CheckResult[], extra?: readonly string[]): string[] {
  const lines = results.map(
    (result) =>
      `${describeStatus(result.status)} ${result.check}: ${result.evidence}` +
      describeExtra(result),
  );
  return [...lines, ...(extra ?? [])];
}

/** Appends the unrun code a coverage check named. */
function describeExtra(result: CheckResult): string {
  const uncovered = result.uncovered ?? [];
  return uncovered.length > 0 ? ` (unrun: ${uncovered.join(", ")})` : "";
}

/** Names the changed code the tests did not run, one line each. */
function uncoveredLines(uncovered: readonly string[]): string[] {
  return uncovered.map((entry) => `not exercised by the tests: ${entry}`);
}

function inconclusive(reasons: readonly string[], decision: MergeDecision): CheckVerdict {
  return { verdict: "inconclusive", decision, reasons };
}

function describeStatus(status: CheckStatus): string {
  switch (status) {
    case "pass":
      return "pass";
    case "fail":
      return "fail";
    case "differs":
      return "differs";
    case "unknown":
      return "unknown";
  }
}

/** Drops repeats while keeping the order reasons were added in. */
function dedupe(reasons: readonly string[]): string[] {
  return [...new Set(reasons.filter((reason) => reason.length > 0))];
}
