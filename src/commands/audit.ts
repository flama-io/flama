/**
 * `flama audit` — compares recorded decisions with what happened afterwards.
 *
 * A report-only trial is only worth running if somebody reads the answer. Each
 * `flama check --record <path>` run appends one line saying what it decided;
 * the outcome log says what happened to those pull requests afterwards: merged,
 * fixed by hand, reverted, rolled back, never merged, or not known. This command
 * puts the two logs next to each other and reports what follows.
 *
 * It is a read-only command: it never merges, never turns auto-merge on, and
 * never writes to either log. The switch it reports on is set by a human, in the
 * policy file on the base branch, from what it prints (`docs/auto-merge.md`).
 *
 * The audit answers a narrower question than "were the decisions right". A merge
 * decision is wrong only when what happened afterwards undid it — fixed by hand,
 * reverted or rolled back. "Not merged" is not a wrong decision: a human may have
 * read a correct decision and disagreed, and calling that a failure would punish
 * the checks for a human's judgement. "Unknown" is never counted as right either:
 * a decision nobody followed up on has earned nothing.
 *
 * The bar it judges on is the one the repository states for itself: it is read
 * from `.flama.json` at the ref given by `--base`, the same file and ref
 * `flama check` reads, and the command line only overrides it when a number is
 * stated there (`core/bar-source.ts`).
 */

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import chalk from "chalk";
import { Command } from "commander";

import {
  type AuditedDecision,
  type DecisionComparison,
  compareDecisions,
  describeSubject,
} from "../core/decision-audit.js";
import {
  type AutoMergeAssessment,
  type WrongDecision,
  assessAutoMerge,
} from "../core/auto-merge-assessment.js";
import {
  type RegressionCase,
  parseDecisionLog,
  parseOutcomeLog,
  parseRegressionCases,
} from "../core/log-parse.js";
import { DECISION_LOG_SUGGESTION, OUTCOME_LOG_SUGGESTION } from "../core/decision-log.js";
import { type OutcomeRecord } from "../types.js";
import { type PolicyReadOutcome, readMergePolicy } from "../core/policy-read.js";
import { parseBarFlag, resolveAuditBar } from "../core/bar-source.js";

/** Exit code when nothing blocks auto-merge. */
export const EXIT_AUDIT_CLEAR = 0;
/** Exit code when a wrong merge decision is not in the regression suite yet. */
export const EXIT_AUDIT_BLOCKED = 1;
/** Exit code when a log could not be read or the command line was wrong. */
export const EXIT_AUDIT_ERROR = 2;

/** Where the audit looks for the regression suite by default. */
export const REGRESSION_CASES_PATH = "tests/real/cases.json";

/** The options `flama audit` accepts. */
export interface AuditFlags {
  /** Decision log written by `flama check --record`. */
  decisions?: string;
  /** Outcome log: what happened to those pull requests afterwards. */
  outcomes?: string;
  /** Regression suite used to decide which wrong decisions are already covered. */
  cases?: string;
  /**
   * The base ref whose policy states the bar, e.g. `origin/main`.
   *
   * The bar a maintainer sets lives in `.flama.json` on the base branch, so
   * this is where the audit reads it from; without it the bar comes from the two
   * flags below alone, and the report says so.
   */
  base?: string;
  /** How many security pull requests the bar needs before auto-merge may go on. */
  minSecurityPrs?: string;
  /** How many wrong merge decisions the bar allows (default: 0). */
  maxWrongMergeDecisions?: string;
  /** Print the assessment as JSON on stdout instead of the terminal report. */
  json?: boolean;
}

/** Everything the audit command needs from the outside world. */
export interface AuditDeps {
  /** Reads a file, relative paths resolved against `cwd`. */
  read?: (path: string, cwd: string) => Promise<string>;
  /** Reads the merge policy at a ref; defaults to the same git reader `check` uses. */
  readPolicy?: (baseRef: string, cwd: string) => Promise<PolicyReadOutcome>;
  /** Working directory for relative paths. */
  cwd?: string;
  /** Where the report goes. */
  stdout?: (line: string) => void;
  /** Where problems go. */
  stderr?: (line: string) => void;
}

/** The document `--json` prints, and the whole answer of a terminal run. */
export interface AuditLogEntry {
  readonly path: string;
  readonly lines: number;
  readonly kind: "decisions" | "outcomes" | "cases";
}

export interface AuditReport {
  /** Where each log was read from, and how many lines each had. */
  readonly logs: readonly AuditLogEntry[];
  /** Every decision, with the outcome it was matched to and what that means. */
  readonly decisions: readonly AuditedDecision[];
  /** Counts over the comparison. */
  readonly counts: DecisionComparison["counts"];
  /** Outcome lines that matched no decision, with everything known about them. */
  readonly unmatchedOutcomes: readonly OutcomeRecord[];
  /** The bar the audit was given, and whether it was met. */
  readonly bar: AutoMergeAssessment["bar"];
  /** The wrong decisions, split by whether the regression suite covers them. */
  readonly wrong: readonly WrongDecision[];
  /** How many wrong decisions the regression suite does not cover yet. */
  readonly blockingWrong: number;
  /** How many wrong decisions the suite already covers. */
  readonly coveredWrong: number;
  /** Whether this repository may have auto-merge on. */
  readonly active: boolean;
  /** Every reason the audit has, in the order they matter. */
  readonly reasons: readonly string[];
  readonly exitCode: number;
}

/** Default reader: a real file, resolved against the working directory. */
async function defaultRead(path: string, cwd: string): Promise<string> {
  return await readFile(resolve(cwd, path), "utf8");
}

/**
 * Runs the `flama audit` command and returns the process exit code.
 *
 * Never throws for a problem it can name: an unreadable or corrupt log becomes a
 * reason on stderr and exit code `2`, because an audit that could not read the
 * decisions has not audited anything and must not report a met bar.
 */
export async function runAuditCommand(flags: AuditFlags, deps: AuditDeps = {}): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const read = deps.read ?? defaultRead;
  const stdout = deps.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const stderr = deps.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));

  const decisionsPath = flags.decisions ?? DECISION_LOG_SUGGESTION;
  const outcomesPath = flags.outcomes ?? OUTCOME_LOG_SUGGESTION;
  const casesPath = flags.cases ?? REGRESSION_CASES_PATH;

  const reasons: string[] = [];
  const logs: AuditLogEntry[] = [];

  const decisionRead = await readLog(decisionsPath, cwd, read, stderr);
  const outcomeRead = await readLog(outcomesPath, cwd, read, stderr);
  const caseText = await readCases(casesPath, cwd, read, stderr);

  const minSecurityPrs = parseBarFlag(flags.minSecurityPrs, "min-security-prs");
  const maxWrong = parseBarFlag(flags.maxWrongMergeDecisions, "max-wrong-merge-decisions");
  for (const reason of [minSecurityPrs.reason, maxWrong.reason]) {
    if (reason !== undefined) {
      stderr(reason);
      return EXIT_AUDIT_ERROR;
    }
  }

  // The bar is a line in the repository's policy, on the base branch: the audit
  // reads it there rather than from whoever ran the command (core/bar-source.ts).
  const resolution = await resolveAuditBar(
    {
      base: flags.base,
      minSecurityPrs: minSecurityPrs.value,
      maxWrongMergeDecisions: maxWrong.value,
    },
    deps.readPolicy ?? readMergePolicy,
    cwd,
  );
  if (!resolution.ok) {
    for (const reason of resolution.reasons) {
      stderr(reason);
    }
    return EXIT_AUDIT_ERROR;
  }
  const bar = resolution.bar;
  reasons.push(resolution.source);

  // A log the audit could not read is not a log with nothing in it. Reading it as
  // "no decisions" would compare nothing, find nothing wrong, and report a bar it
  // had not audited, so a file that is there but unreadable stops the run instead.
  for (const [path, entry] of [
    [decisionsPath, decisionRead],
    [outcomesPath, outcomeRead],
  ] as const) {
    if (entry.state === "unreadable") {
      stderr(`could not read ${path}: ${entry.message}`);
      stderr(
        "an audit that could not read its logs has audited nothing, so nothing here is a verdict",
      );
      return EXIT_AUDIT_ERROR;
    }
  }

  const decisionText = decisionRead.state === "read" ? decisionRead.text : undefined;
  const outcomeText = outcomeRead.state === "read" ? outcomeRead.text : undefined;
  const decisions = decisionText === undefined ? undefined : parseDecisionLog(decisionText);
  const outcomes = outcomeText === undefined ? undefined : parseOutcomeLog(outcomeText);
  for (const outcome of [decisions, outcomes]) {
    if (outcome !== undefined && !outcome.ok) {
      for (const reason of outcome.reasons) {
        stderr(reason);
      }
      return EXIT_AUDIT_ERROR;
    }
  }

  let cases: RegressionCase[] = [];
  if (caseText === undefined) {
    reasons.push(
      `the regression suite at ${casesPath} could not be read, so no wrong decision can be called covered`,
    );
  } else {
    const parsed = parseRegressionCases(caseText);
    if (Array.isArray(parsed)) {
      cases = parsed;
      logs.push({ path: casesPath, lines: parsed.length, kind: "cases" });
    } else {
      for (const reason of parsed) {
        reasons.push(reason);
      }
    }
  }

  if (decisions === undefined || !decisions.ok) {
    reasons.push(
      `no decision log at ${decisionsPath}: run 'flama check --base origin/main --record ${DECISION_LOG_SUGGESTION}' to start one`,
    );
  }
  if (outcomes === undefined || !outcomes.ok) {
    reasons.push(
      `no outcome log at ${outcomesPath}: nothing was compared with what happened, so no decision is counted as right`,
    );
  }

  const comparison = compareDecisions(
    decisions?.ok ? decisions.records : [],
    outcomes?.ok ? outcomes.records : [],
  );
  if (decisions?.ok) {
    logs.push({ path: decisionsPath, lines: decisions.lines, kind: "decisions" });
  }
  if (outcomes?.ok) {
    logs.push({ path: outcomesPath, lines: outcomes.lines, kind: "outcomes" });
  }

  const assessment = assessAutoMerge(comparison, bar, cases);

  const report: AuditReport = {
    logs,
    decisions: comparison.decisions,
    counts: comparison.counts,
    unmatchedOutcomes: comparison.unmatchedOutcomes,
    bar: assessment.bar,
    wrong: assessment.wrong,
    blockingWrong: assessment.blocking.length,
    coveredWrong: assessment.covered.length,
    active: assessment.active,
    reasons: [...reasons, ...assessment.reasons],
    exitCode: assessment.blocking.length > 0 ? EXIT_AUDIT_BLOCKED : EXIT_AUDIT_CLEAR,
  };

  if (flags.json === true) {
    stdout(JSON.stringify(report, null, 2));
  } else {
    stdout(renderAuditReport(report));
  }
  return report.exitCode;
}

/**
 * One log read, in one of the three states the audit has to tell apart.
 *
 * A file that is not there is a fact about the trial — nobody has run a check yet,
 * or nobody has recorded an outcome yet — and the report says so. A file that is
 * there and cannot be read is not that: the audit cannot say anything about it, and
 * treating it as "nothing" would report a pass for something unchecked.
 */
type LogRead =
  | { readonly state: "read"; readonly text: string }
  | { readonly state: "missing" }
  | { readonly state: "unreadable"; readonly message: string };

/** Reads a log, saying which of the three states above it came back in. */
async function readLog(
  path: string,
  cwd: string,
  read: (path: string, cwd: string) => Promise<string>,
  stderr: (line: string) => void,
): Promise<LogRead> {
  try {
    return { state: "read", text: await read(path, cwd) };
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return { state: "missing" };
    }
    const message = error instanceof Error ? error.message : String(error);
    stderr(`could not read ${path}: ${message}`);
    return { state: "unreadable", message };
  }
}

/** Reads the regression suite, or `undefined` when it could not be read at all. */
async function readCases(
  path: string,
  cwd: string,
  read: (path: string, cwd: string) => Promise<string>,
  stderr: (line: string) => void,
): Promise<string | undefined> {
  const entry = await readLog(path, cwd, read, stderr);
  return entry.state === "read" ? entry.text : undefined;
}

/** What one audited decision is, in words a maintainer can act on. */
function describeStatus(entry: AuditedDecision): string {
  switch (entry.status) {
    case "right":
      return chalk.green("right");
    case "wrong":
      return chalk.red("WRONG");
    case "not-a-merge":
      return chalk.dim("review");
    case "not-acted-on":
      return chalk.dim("not acted on");
    case "unresolved":
      return chalk.yellow("outcome unknown");
  }
}

/**
 * Renders the audit as a human-readable report.
 *
 * The counts come first and every reason with them, including the ones that only
 * say what could not be counted: "30 of 30 security pull requests were right"
 * from a log of three lines is the claim this report exists to prevent.
 */
export function renderAuditReport(report: AuditReport): string {
  const { counts, bar } = report;
  const lines: string[] = [];

  lines.push(
    chalk.bold(
      `${String(counts.total)} recorded ${counts.total === 1 ? "decision" : "decisions"}, ` +
        `${String(counts.mergeDecisions)} of them merge, ${String(counts.right)} right, ` +
        `${String(counts.wrong)} wrong`,
    ),
  );
  for (const log of report.logs) {
    lines.push(
      chalk.dim(
        `- ${log.path}: ${String(log.lines)} ${log.kind} ${log.lines === 1 ? "line" : "lines"}`,
      ),
    );
  }

  if (report.decisions.length > 0) {
    lines.push("");
    for (const entry of report.decisions) {
      lines.push(
        `  ${describeStatus(entry)}  line ${String(entry.line)}: ${describeSubject(entry.record)}`,
      );
      for (const reason of entry.reasons) {
        lines.push(chalk.dim(`      - ${reason}`));
      }
    }
  }

  lines.push("");
  lines.push(
    bar.met
      ? chalk.green.bold(
          `bar met: ${String(counts.securityMergeTrials)} security ${counts.securityMergeTrials === 1 ? "pull request" : "pull requests"}, ${String(report.blockingWrong)} blocking wrong ${report.blockingWrong === 1 ? "decision" : "decisions"}`,
        )
      : chalk.yellow.bold("bar not met"),
  );
  lines.push(
    chalk.dim(
      `- ${String(counts.securityMergeTrials)} security ${counts.securityMergeTrials === 1 ? "pull request" : "pull requests"} with a merge decision and a known outcome ` +
        `(the bar needs ${bar.minSecurityPrs === undefined ? "a number nobody has set" : String(bar.minSecurityPrs)}); ` +
        `${String(counts.wrong)} wrong, ${String(report.blockingWrong)} of them not in the regression suite yet`,
    ),
  );

  lines.push("");
  lines.push(
    report.active
      ? chalk.green.bold("auto-merge may be turned on for this repository")
      : chalk.bold("auto-merge stays off for this repository"),
  );
  for (const reason of report.reasons) {
    lines.push(chalk.dim(`- ${reason}`));
  }

  return lines.join("\n") + "\n";
}

/**
 * Registers the `audit` command on the given program.
 *
 * `onExit` receives the exit code so the entry point can report it: `audit` has
 * its own table (0 nothing blocks, 1 a wrong decision is still uncovered, 2 a log
 * could not be read) and must not be read as `check`'s.
 */
export function registerAuditCommand(
  program: Command,
  deps: AuditDeps = {},
  onExit: (exitCode: number) => void = () => {},
): Command {
  return program
    .command("audit")
    .description(
      "Compare recorded decisions with what happened afterwards, and report the auto-merge standing.",
    )
    .option(
      "--decisions <path>",
      `decision log written by 'flama check --record' (default: ${DECISION_LOG_SUGGESTION})`,
    )
    .option(
      "--outcomes <path>",
      `outcome log: what happened to those pull requests afterwards (default: ${OUTCOME_LOG_SUGGESTION})`,
    )
    .option(
      "--cases <path>",
      `regression suite consulted for already-covered wrong decisions (default: ${REGRESSION_CASES_PATH})`,
    )
    .option(
      "--base <ref>",
      `base ref whose policy states the bar (default: none, so the bar comes from the flags below)`,
    )
    .option(
      "--min-security-prs <n>",
      "security pull requests the bar needs before auto-merge may go on (unset: no bar)",
    )
    .option("--max-wrong-merge-decisions <n>", "wrong merge decisions the bar allows (default: 0)")
    .option("--json", "print the assessment as JSON on stdout instead of the terminal report")
    .addHelpText(
      "after",
      `
Compares the decisions 'flama check --record' wrote with the outcome log, and
reports whether this repository has earned auto-merge.

A merge decision counts as wrong only when what happened afterwards undid it:
fixed by hand, reverted or rolled back. 'Not merged' is not a failure — a human
disagreeing with a correct decision is not the checks being wrong — and an
outcome nobody recorded is never counted as right either.

A wrong merge decision turns auto-merge off for that repository until a case for
it is in the regression suite (${REGRESSION_CASES_PATH}). This command never
turns the switch on, and never turns it off by itself: the switch is a line in
.flama.json on the base branch, set by a human.

Exit codes:
  0  nothing blocks auto-merge (the bar may still be unmet; the reasons say so)
  1  a wrong merge decision is not in the regression suite yet
  2  a log could not be read, or the command line was invalid

The bar a maintainer sets is read from the policy at the base ref, the same file
and ref 'flama check' reads: pass --base origin/main. The numbers given here
override what it states, and the report says which source each number came from.

Examples:
  $ flama audit --base origin/main
  $ flama audit --decisions .flama/decisions.jsonl --outcomes .flama/outcomes.jsonl --min-security-prs 30
  $ flama audit --json | jq '.counts, .active'
`,
    )
    .action(async (flags: AuditFlags) => {
      onExit(await runAuditCommand(flags, deps));
    });
}
