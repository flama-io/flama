/**
 * Human-readable terminal reporter for `flama check`.
 *
 * Prints one block per changed package, then the pull request's verdict. The
 * wording never claims a pass for something that was not checked: a check that
 * did not answer is shown as `? unknown` with the reason it stayed unknown.
 *
 * Flama never merges. A `merge` decision here means "nothing in the checks
 * asks for a human", which is not the same as "this is safe".
 */

import chalk from "chalk";
import type { ChalkInstance } from "chalk";

import { DISABLE_AUTO_MERGE_ENV } from "../core/env.js";
import { isFlama } from "../core/verdict.js";
import type { AutoMergeSummary } from "../types.js";
import type {
  CheckResult,
  CheckRunReport,
  CheckStatus,
  CoverageEntry,
  UpgradeVerdict,
} from "../types.js";

/** Colors and markers for a verdict. */
const VERDICT_STYLE: Readonly<Record<UpgradeVerdict, ChalkInstance>> = {
  proven: chalk.green,
  tested: chalk.green,
  reviewed: chalk.green,
  untested: chalk.yellow,
  breaking: chalk.red,
  inconclusive: chalk.yellow,
};

/** Colors and markers for a check status. */
const STATUS_STYLE: Readonly<Record<CheckStatus, ChalkInstance>> = {
  pass: chalk.green,
  fail: chalk.red,
  differs: chalk.cyan,
  unknown: chalk.yellow,
};

/** Marker shown next to a check status. */
const STATUS_MARKER: Readonly<Record<CheckStatus, string>> = {
  pass: "✓",
  fail: "✗",
  differs: "≠",
  unknown: "?",
};

/** What the lockfile diff found for one package. */
function changeLabel(change: CheckRunReport["packages"][number]["change"]): string {
  const from = change.fromVersion ?? "absent";
  const to = change.toVersion ?? "absent";
  const kind = change.kind === "changed" ? "" : ` (${change.kind})`;
  return `${change.name} ${from} -> ${to}${kind} [${change.lockfilePath}]`;
}

/** Marker and color for one finding about the application. */
const FINDING_STYLE: Readonly<Record<"breaking" | "information" | "unknown", ChalkInstance>> = {
  breaking: chalk.red,
  information: chalk.dim,
  unknown: chalk.yellow,
};

const FINDING_MARKER: Readonly<Record<"breaking" | "information" | "unknown", string>> = {
  breaking: "!",
  information: "·",
  unknown: "?",
};

/**
 * One line per finding, then one line per reason it could not decide on.
 *
 * A finding is always shown, whatever the check's own status: a difference in a
 * file the app does not import is worth reading on a passing run, and hiding it
 * behind `--verbose` would let a wrong guess about "unused" pass unnoticed.
 */
function findingLines(check: CheckResult): string[] {
  const lines: string[] = [];
  for (const finding of check.findings ?? []) {
    const style = FINDING_STYLE[finding.status];
    const where = finding.locations.length > 0 ? ` (${finding.locations.join(", ")})` : "";
    lines.push(
      style(`      ${FINDING_MARKER[finding.status]} ${finding.kind}: ${finding.message}${where}`),
    );
    for (const reason of finding.reasons) {
      lines.push(chalk.dim(`          - ${reason}`));
    }
  }
  return lines;
}

/** How many development dependencies the report names. */
const NOT_CHECKED_SHOWN = 10;

/** How many changed units the coverage check lists before it stops. */
const COVERAGE_LIST_LIMIT = 20;

const COVERAGE_STATE_STYLE: Readonly<Record<"run" | "not-run" | "unknown", ChalkInstance>> = {
  run: chalk.dim,
  "not-run": chalk.yellow,
  unknown: chalk.yellow,
};

const COVERAGE_STATE_LABEL: Readonly<Record<"run" | "not-run" | "unknown", string>> = {
  run: "ran",
  "not-run": "NOT run",
  unknown: "unknown",
};

/**
 * Where to find one entry and what it is.
 *
 * An unparsed file has no unit to point at: the whole file is the entry, which
 * is why it carries no line of its own beyond the top.
 */
function describeCoverageEntry(entry: CoverageEntry): string {
  const where = entry.kind === "unparsed-file" ? entry.file : `${entry.file}:${String(entry.line)}`;
  const name =
    entry.kind === "unparsed-file"
      ? " unparsed file"
      : entry.kind === "function"
        ? ` ${entry.name ?? "(anonymous function)"}`
        : " top-level code";
  return `${where}${name} (${entry.change})`;
}

/**
 * One line per changed unit, whether it ran or not, with where to find it.
 *
 * A passing coverage check prints its list too. "The tests ran everything" is
 * only useful if the reader can see which lines that claim covers — and the
 * check does not claim those lines are correct, only that they executed.
 */
function coverageLines(check: CheckResult): string[] {
  const coverage = check.coverage;
  if (coverage === undefined) return [];
  const lines: string[] = [];
  const listed = coverage.entries.slice(0, COVERAGE_LIST_LIMIT);
  for (const entry of listed) {
    const style = COVERAGE_STATE_STYLE[entry.state];
    lines.push(
      style(`      ${COVERAGE_STATE_LABEL[entry.state]}: ${describeCoverageEntry(entry)}`),
    );
    if (entry.why !== undefined) {
      lines.push(chalk.dim(`          - ${entry.why}`));
    }
  }
  const hidden = coverage.entries.length - listed.length;
  if (hidden > 0) {
    lines.push(
      chalk.dim(
        `      ... and ${String(hidden)} more changed unit(s); see --json for the full list`,
      ),
    );
  }
  return lines;
}

/** One indented line per check result, plus the code the tests did not run. */
function checkLines(checks: readonly CheckResult[]): string[] {
  const lines: string[] = [];
  for (const check of checks) {
    const style = STATUS_STYLE[check.status];
    lines.push(style(`  ${STATUS_MARKER[check.status]} ${check.check}: ${check.evidence}`));
    lines.push(...findingLines(check));
    for (const reason of check.reasons ?? []) {
      lines.push(chalk.dim(`      - ${reason}`));
    }
    lines.push(...coverageLines(check));
  }
  return lines;
}

/** What the model said, named as such: it is an opinion and not a check. */
function reviewLines({ review }: CheckRunReport["packages"][number]): string[] {
  if (review === undefined) return [];
  const answer = review.verdict === "none" ? "no answer" : review.verdict;
  const style = review.verdict === "safe" ? chalk.green : chalk.yellow;
  return [
    style(`  ${review.verdict === "safe" ? "✓" : "?"} model review by ${review.model}: ${answer}`),
    ...review.reasons.map((reason) => chalk.dim(`      - ${reason}`)),
  ];
}

/** The verdict line of one package block. */
function packageVerdictLine(report: CheckRunReport["packages"][number]): string {
  if (report.notInstallable !== undefined) return chalk.dim("  not compared on this machine");
  const { verdict } = report.verdict;
  const style = VERDICT_STYLE[verdict];
  return `${style.bold(`  ${verdict} — ${report.verdict.decision}`)}`;
}

/**
 * The trailing verdict line of the whole run, with the exit code.
 *
 * A capped `merge` says so on the same line: "this would have merged" is the
 * claim the reader is entitled to see, and a line that reads only `merge` in a
 * report-only repository is a line a maintainer would misread.
 */
function reportVerdictLine(report: CheckRunReport): string {
  if (report.status === "not-checked") {
    // Not green: nothing was found to be safe.
    return chalk.bold(`not checked — ${report.decision} (exit ${String(report.exitCode)})`);
  }
  if (report.verdict === null) {
    return chalk.green.bold(`nothing to check — ${report.decision}`);
  }
  const style = VERDICT_STYLE[report.verdict];
  return style.bold(`PR verdict: ${report.verdict} — ${report.decision} (exit ${report.exitCode})`);
}

/**
 * The mode lines: report-only, the auto-merge switch, and what capped the run.
 *
 * Every line here is a limitation rather than a claim of safety, and all of them
 * print: a maintainer skimming a report needs to see whether this repository
 * would merge anything today, without opening the policy file. A capped run says
 * what it *would* have done, so a report-only launch still shows the answer the
 * trial is about.
 */
function modeLines(report: CheckRunReport): string[] {
  const mode = report.runMode;
  if (mode === undefined) return [];
  const lines: string[] = [];
  if (mode.reportOnly) {
    lines.push(chalk.bold("report-only: this repository never merges, whatever the checks say."));
  }
  lines.push(...autoMergeLines(mode.autoMerge));
  const cappedBy = mode.cappedBy;
  if (cappedBy !== undefined) {
    lines.push(
      chalk.bold(
        `capped by ${cappedBy}: the checks asked for \`${mode.decisionBeforeSwitches}\`, ` +
          `so the decision is \`${report.decision}\` and nothing merges on it`,
      ),
    );
  }
  return lines;
}

/** The auto-merge state, as lines a maintainer can act on. */
function autoMergeLines(autoMerge: AutoMergeSummary): string[] {
  if (!autoMerge.enabled) {
    const lines = [chalk.bold("auto-merge: off")];
    if (!autoMerge.stated) {
      lines.push(
        chalk.dim("- the policy does not state it, so nothing is switched on for this repository"),
      );
    }
    if (autoMerge.killSwitch) {
      lines.push(
        chalk.dim(
          `- ${DISABLE_AUTO_MERGE_ENV} is set, which outvotes a policy that says on; set it to 0 to turn auto-merge back on`,
        ),
      );
    }
    return lines;
  }
  const bar =
    autoMerge.minSecurityPrs === undefined
      ? "no minimum security-pull-request trial is set"
      : `after at least ${String(autoMerge.minSecurityPrs)} security ${
          autoMerge.minSecurityPrs === 1 ? "pull request" : "pull requests"
        }`;
  const wrong =
    autoMerge.maxWrongMergeDecisions === undefined
      ? ""
      : `, at most ${String(autoMerge.maxWrongMergeDecisions)} wrong ${
          autoMerge.maxWrongMergeDecisions === 1 ? "merge decision" : "merge decisions"
        }`;
  return [chalk.bold(`auto-merge: on (${bar}${wrong})`)];
}

/** One dimmed line naming where the decision was recorded. */
function recordedLine(recorded: string): string {
  return chalk.dim(`decision recorded in ${recorded}`);
}

/**
 * Renders a check run as a human-readable report.
 *
 * The report is returned as a string (not printed) so callers decide where it
 * goes: stdout, a test buffer, or `--json` elsewhere.
 */
export function renderCheckReport(report: CheckRunReport): string {
  const sections: string[] = [];

  if (report.status === "no-changes") {
    sections.push(
      chalk.green.bold(`No dependency changes since ${report.baseRef}.`),
      chalk.dim("Nothing to check: the lockfiles match the base ref."),
      // The reasons still print: the pull request's own files were read, and a
      // decision to merge them is a decision a human is entitled to see made.
      reasonsBlock(report.reasons),
      ...modeLines(report),
      reportVerdictLine(report),
    );
    return sections.join("\n") + "\n";
  }

  if (report.status === "not-checked") {
    sections.push(
      chalk.bold(`Only development dependencies changed since ${report.baseRef}.`),
      ...notCheckedLines(report),
      reasonsBlock(report.reasons),
      ...modeLines(report),
      reportVerdictLine(report),
    );
    return sections.join("\n") + "\n";
  }

  if (report.status === "inconclusive") {
    // The comparison never happened, so no package count is claimed: saying
    // "0 changed packages" would report a number for a diff that was not read.
    sections.push(
      chalk.bold(`Could not compare the lockfiles with ${report.baseRef}.`),
      chalk.yellow("Nothing was checked, so no verdict about the code is possible."),
      reasonsBlock(report.reasons),
      ...modeLines(report),
      reportVerdictLine(report),
    );
    return sections.join("\n\n") + "\n";
  }

  const total = report.packages.length;
  sections.push(
    chalk.bold(
      `${String(total)} changed ${total === 1 ? "package" : "packages"} since ${report.baseRef}`,
    ),
  );

  for (const entry of report.packages) {
    const lines = [
      chalk.bold(changeLabel(entry.change)),
      ...checkLines(entry.checks),
      ...reviewLines(entry),
      packageVerdictLine(entry),
      // The reasons for this package are always shown, with or without
      // --verbose: a decision a script or a human has to act on is not a
      // detail, and `--verbose` is for per-step progress on stderr.
      ...reasonsList(entry.verdict.reasons.filter(isNotAlreadyShown(entry.checks)), "    "),
    ];
    sections.push(lines.join("\n"));
  }

  sections.push(
    ...notCheckedLines(report),
    reasonsBlock(report.reasons),
    ...modeLines(report),
    ...(isFlama(report) ? [chalk.green.bold("This PR is flama")] : []),
    reportVerdictLine(report),
    ...(report.recorded === undefined ? [] : [recordedLine(report.recorded)]),
  );

  return sections.join("\n\n") + "\n";
}

/** The development dependencies nothing looked at, on one line. */
function notCheckedLines(report: CheckRunReport): string[] {
  const changes = report.notChecked ?? [];
  if (changes.length === 0) return [];
  const names = [...new Set(changes.map((change) => change.name))];
  const more = names.length - NOT_CHECKED_SHOWN;
  return [
    chalk.dim(
      `not checked, development only: ${names.slice(0, NOT_CHECKED_SHOWN).join(", ")}` +
        (more > 0 ? ` and ${String(more)} more` : ""),
    ),
  ];
}

/** The reasons behind the pull request's verdict, one line each. */
function reasonsBlock(reasons: readonly string[]): string {
  return ["Reasons:", ...reasonsList(reasons)].join("\n");
}

/** One dimmed bullet per reason. */
function reasonsList(reasons: readonly string[], indent = "  "): string[] {
  return reasons.map((reason) => chalk.dim(`${indent}- ${reason}`));
}

/**
 * Keeps a reason that no check line already carries.
 *
 * Per-check reasons are printed under their check, so the verdict block only
 * repeats what is new: gates, and the rules that decided the verdict.
 */
function isNotAlreadyShown(checks: readonly CheckResult[]): (reason: string) => boolean {
  const shown = new Set(checks.map((check) => check.evidence));
  return (reason: string) => !shown.has(reason);
}
