import type {
  CheckResult,
  CheckRunReport,
  CheckVerdict,
  MergeDecision,
  ModelReview,
  PackageCheckReport,
  UpgradeVerdict,
} from "../types.js";
import { isGateCategory } from "../types.js";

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
 * The `lockfile-source`, `install-scripts` and `pr-contents` checks are *gates*: their outcome can force a
 * review but can never invent or improve a verdict about the code. A gate that
 * failed or could not answer always forces the review — there is no option that
 * turns a gate off, because a gate is what keeps a dependency pull request from
 * carrying source code.
 */

const VERDICT_RANK: Readonly<Record<UpgradeVerdict, number>> = {
  breaking: 0,
  inconclusive: 1,
  reviewed: 2,
  proven: 3,
};

/**
 * Maps check results onto a verdict and the decision that follows from it.
 *
 * - any failed check about the code means `breaking`, whatever else happened;
 * - a proof that nothing in use changed means `proven`. It leaves nothing for another
 *   check to find, so no unknown weakens it;
 * - anything else is `inconclusive`. That no break was found is not a proof.
 *
 * A gate that failed or could not answer leaves the verdict alone and forces a review.
 *
 * @param results Every check result for one changed package. An empty set has
 *   nothing to say and yields `inconclusive`.
 */
export function deriveCheckVerdict(results: readonly CheckResult[]): CheckVerdict {
  if (results.length === 0) {
    return inconclusive(["no check ran, so nothing is known about this package"]);
  }
  const code = results.filter(({ category }) => !isGateCategory(category));
  const gates = results
    .filter(({ category, status }) => isGateCategory(category) && status !== "pass")
    .map(({ evidence }) => evidence);

  const failed = code.filter(({ status }) => status === "fail");
  if (failed.length > 0) {
    return {
      verdict: "breaking",
      decision: "review",
      reasons: [...failed.map(({ evidence }) => evidence), ...gates],
    };
  }
  const passed = results.filter(({ status }) => status === "pass").map(evidenceLine);
  if (code.some(isProof)) {
    return {
      verdict: "proven",
      decision: gates.length > 0 ? "review" : "merge",
      reasons: [...passed, ...gates],
    };
  }
  const open = code.filter(({ status }) => status === "unknown").map(({ evidence }) => evidence);
  return inconclusive(
    dedupe([
      ...(open.length === 0 ? ["nothing shows that what the project uses is unchanged"] : open),
      ...passed,
      ...gates,
    ]),
  );
}

/** Whether this result alone shows that nothing the project uses has changed. */
const isProof = ({ status, sameCode, unused }: CheckResult): boolean =>
  status === "pass" && (sameCode === true || unused === true);

const evidenceLine = ({ status, check, evidence }: CheckResult): string =>
  `${status} ${check}: ${evidence}`;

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
 * Takes the worst verdict among a pull request's packages: a pull request takes
 * the worst decision of its packages, and `review` beats `merge`.
 *
 * @param packages One verdict per changed package, in report order.
 * @returns The pull request's verdict, decision and the reasons behind it.
 */
export function derivePullRequestVerdict(packages: readonly CheckVerdict[]): CheckVerdict {
  if (packages.length === 0) {
    return inconclusive(["no changed package was checked"]);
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
 * out `proven`, and no gate asked for a review. A model's opinion is not enough. A report-only repository, or one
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
    report.verdict === "proven" &&
    (report.runMode?.decisionBeforeSwitches ?? report.decision) === "merge"
  );
}

/**
 * The exit code a `check` run ends with.
 *
 * - `0` the verdict is merge;
 * - `1` breaking;
 * - `2` inconclusive, or the run itself failed;
 * - `3` a proven upgrade that a person should still look at.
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

function inconclusive(reasons: readonly string[]): CheckVerdict {
  return { verdict: "inconclusive", decision: "review", reasons };
}

/** Drops repeats while keeping the order reasons were added in. */
function dedupe(reasons: readonly string[]): string[] {
  return [...new Set(reasons.filter((reason) => reason.length > 0))];
}
