/**
 * The `check` command: finds what a pull request changed and runs every
 * available check on each changed package.
 *
 * Pipeline:
 * 1. Read the merge policy from the **base ref** (`core/policy.ts`). A policy
 *    that is there but unusable is an error: the run stops inconclusive rather
 *    than falling back to defaults the repository did not ask for.
 * 2. Read the two lockfiles — the base ref's copy from git, the working tree's
 *    own copy — and list every added, removed or changed dependency instance
 *    (`core/lockfile-diff.ts`). No `package.json` guessing: the lockfiles are
 *    the record the pull request carries.
 * 3. Run the check registry (`core/checks.ts`) on each changed package. Checks
 *    share one interface and answer `pass`, `fail` or `unknown`; a check that
 *    cannot answer says so. The pull-request contents check is one of them, so a
 *    pull request that changes a file it may not touch is a review whatever the
 *    dependency checks made of the upgrade.
 * 4. Map the results to a verdict and a decision with the pure function
 *    `core/verdict.ts`, take the worst one for the pull request, and print the
 *    report (or `--json`).
 * 5. Exit with the code the verdict table prescribes: `0` merge, `1` breaking,
 *    `2` inconclusive or a failed run, `3` review for any other reason.
 *
 * A changed package reaches `merge` in two ways: `proven`, when the reachability
 * or the build-output check shows that nothing the application runs has changed,
 * and `tested`, when every check passed and the coverage check's list of unrun
 * changed code is empty.
 *
 * Two switches decide what a passing run does, and both are read from the
 * base-ref policy when the repository has one, and from the environment when it
 * does not:
 * - `reportOnly` in the policy is a **launch mode, not a permission**. A run in
 *   it reports what it would have decided and never exits with a merge: every
 *   `merge` decision becomes `review` (exit `3`) and the report says so. It
 *   never takes a refusal away — a gate that failed, a `breaking` finding and an
 *   unreadable pull request keep their exit code.
 * - `autoMerge.enabled` says whether auto-merge may act on this repository's
 *   decisions. It is turned on by a human, per repository, and `false` is the
 *   quick off (`docs/auto-merge.md`). A `merge` decision out of a repository that
 *   has switched auto-merge off is reported as a review too, for the same reason:
 *   the switch that turns a merge away is never the one a pull request wrote.
 * - `allowUncoveredMerge` merges the uncovered `tested` case, also available as
 *   `FLAMA_ALLOW_UNCOVERED_MERGE` (`core/env.ts`). The default is no.
 *
 * Whatever the switches do, the run states its mode in the report and in
 * `--json` (`runMode`): the decision before the switches, what capped it, and the
 * auto-merge state the run saw. A decision on record cannot then be read later as
 * a claim it did not make.
 *
 * `--record <path>` appends the decision to a JSONL log (`core/decision-log.ts`),
 * which is what `flama audit` compares with what happened afterwards.
 *
 * A run that does not finish still ends with a report. Every check result is
 * written to a journal the moment it is earned (`core/check-journal.ts`), each
 * check runs under a time and a memory limit (`core/check-budgets.ts`), and if the
 * process is nevertheless cut short — a kill, a signal, a check that takes the
 * runtime down with it — the guard in `commands/check-crash-guard.ts` prints the
 * answers the run has, with every check it did not answer named `unknown`. The
 * report of a run that stopped is `inconclusive` and exits `2`.
 *
 * The command is dependency-injected (policy, detection, checks, output streams)
 * so tests can exercise every exit code without git, a registry or the network.
 */

import type {
  ChangedPackagesOptions,
  ChangedPackagesResult,
  PackageChange,
} from "../core/lockfile-diff.js";
import { categoryOf } from "../core/check-categories.js";
import type { CheckContext, CheckOverrides } from "../core/checks.js";
import { packagesForOtherMachines } from "../core/platform.js";
import { SharedWork } from "../core/shared-work.js";
import { ecosystemFor } from "../ecosystems/index.js";
import { allowUncoveredMerge, autoMergeDisabled } from "../core/env.js";
import { readMergePolicy, type PolicyReadOutcome } from "../core/policy-read.js";
import type { MergePolicy } from "../core/policy.js";
import { DEFAULT_MERGE_POLICY } from "../core/policy.js";
import { appendDecisionRecord } from "../core/decision-log.js";
import {
  checkExitCode,
  deriveCheckVerdict,
  derivePullRequestVerdict,
  isOpenQuestion,
  withReview,
} from "../core/verdict.js";
import { anthropicReviewer } from "../review/anthropic.js";
import { reviewChange, type Reviewer } from "../review/review.js";
import {
  openResultJournal,
  openResultJournalAt,
  type ResultJournal,
} from "../core/check-journal.js";
import {
  buildPartialReport,
  packageKey,
  unfinishedFromJournal,
  NEVER_REACHED,
  type JournalEntry,
  type UnfinishedPackage,
} from "./check-partial.js";
import { installCheckCrashGuard, writeErr, writeOut } from "./check-crash-guard.js";
import {
  checkPullRequestContents,
  type PrContentsInputs,
  type PrContentsReport,
} from "../core/check-pr-contents.js";
import { describePolicy } from "../core/policy-read.js";
import { renderCheckJson } from "../output/json.js";
import { renderCheckReport } from "../output/check-reporter.js";
import { isGateCategory } from "../types.js";
import type {
  AutoMergeSummary,
  DecisionRecord,
  CheckId,
  CheckResult,
  CheckRunReport,
  CheckVerdict,
  DecisionPackage,
  EcosystemId,
  MergeDecision,
  PackageCheckReport,
  RunModeSummary,
} from "../types.js";

/**
 * The exit codes, re-exported from `commands/exit-codes.ts`.
 *
 * They live in a module of their own because the report of a run that did not
 * finish needs them without importing this file, which imports it back.
 */
import { EXIT_BREAKING, EXIT_INCONCLUSIVE, EXIT_MERGE, EXIT_REVIEW } from "./exit-codes.js";

export { EXIT_BREAKING, EXIT_INCONCLUSIVE, EXIT_MERGE, EXIT_REVIEW };

/** Flags accepted by the `check` command. */
export interface CheckFlags {
  /** Git ref to compare the working tree's lockfiles against. */
  readonly base: string;
  /** Emit the report as JSON instead of the terminal report. */
  readonly json?: boolean;
  /** Print per-step progress on stderr. */
  readonly verbose?: boolean;
  /**
   * Lockfile path relative to the repository root. Defaults to the lockfile the
   * repository has: the ecosystem's own first one (`package-lock.json` for npm,
   * `pnpm-lock.yaml` for pnpm).
   */
  readonly lockfile?: string;
  /** npm registry base URL a check may download from. */
  readonly registry?: string;
  /**
   * Ask a model about what the checks leave open: `true` for the default one, or
   * its name. Never on by itself, because it sends code to the model's provider.
   */
  readonly review?: boolean | string;
  /**
   * Append the run's decision to this JSONL file instead of only reporting it.
   *
   * The log is what `flama audit` compares with what happened afterwards, so
   * it is written when the decision is made and never edited later.
   */
  readonly record?: string;
  /** Pull request number the decision is about, so an outcome can be matched to it. */
  readonly pr?: number;
  /** Whether the pull request is a security one, `undefined` when the run was not told. */
  readonly security?: boolean;
  /** Repository the decision is about, recorded so a log can hold several. */
  readonly repository?: string;
}

/** Output streams used by the command (injectable for tests). */
export interface CheckIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

/** Injectable dependencies of {@link runCheckCommand}; all have defaults. */
export interface CheckDeps {
  /** Directory to read the repository from. */
  readonly cwd?: string;
  /** Reads the changed packages; defaults to the ecosystem's own reader. */
  readonly detect?: (options: ChangedPackagesOptions) => Promise<ChangedPackagesResult>;
  /** Runs the checks; defaults to the ecosystem's own checks. */
  readonly check?: (
    context: CheckContext,
    overrides?: CheckOverrides,
    only?: (check: { readonly id: CheckId }) => boolean,
  ) => Promise<CheckResult[]>;
  /** Per-check runner replacements; used by tests to answer with known data. */
  readonly checkOverrides?: CheckOverrides;
  /** The model that `--review` asks; tests answer in its place. */
  readonly reviewer?: Reviewer;
  /** Where report/JSON output and progress messages go. */
  readonly io?: CheckIo;
  /**
   * Merges the uncovered `tested` case. Read from
   * `FLAMA_ALLOW_UNCOVERED_MERGE` when omitted; the default is `false`.
   *
   * A base-ref policy overrides this: see {@link CheckDeps.readPolicy}.
   */
  readonly allowUncoveredMerge?: boolean;
  /**
   * Reads the merge policy at the base ref; defaults to
   * {@link readMergePolicy}. Replaced in tests, and never pointed at the
   * working tree: the policy a run honours is the one the base branch holds.
   */
  readonly readPolicy?: (baseRef: string, cwd: string) => Promise<PolicyReadOutcome>;
  /**
   * Reads what the pull request changes; defaults to
   * {@link checkPullRequestContents}. Run once even when no dependency changed,
   * because "no dependency changed" is not a reason to skip the contents gate.
   */
  readonly checkContents?: (inputs: PrContentsInputs) => Promise<PrContentsReport>;
  /**
   * Whether `FLAMA_DISABLE_AUTO_MERGE` is set. Read from the environment when
   * omitted; the quick off for auto-merge, which needs no commit.
   */
  readonly autoMergeDisabled?: boolean;
  /**
   * When the run was made, as an ISO timestamp. Defaults to now; tests pass a
   * fixed value so a recorded line is byte-identical every run.
   */
  readonly now?: () => Date;
  /**
   * Where the run writes each check result as it finishes.
   *
   * Defaults to a journal in a temporary directory, which is thrown away when the
   * run finishes normally and read back when it does not. Set by a test, and by a
   * caller that wants the answers on a disk it controls.
   */
  readonly journalPath?: string;
}

const DEFAULT_IO: CheckIo = {
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
};

/**
 * Builds the report for a comparison that could not be made.
 *
 * A diff that could not be read is `inconclusive`: nothing was checked, so
 * nothing may merge.
 */
function inconclusiveReport(
  ecosystem: EcosystemId,
  baseRef: string,
  message: string,
): CheckRunReport {
  return {
    ecosystem,
    status: "inconclusive",
    baseRef,
    packages: [],
    verdict: "inconclusive",
    decision: "review",
    reasons: [message],
    exitCode: EXIT_INCONCLUSIVE,
  };
}

/** Each review is two requests. */
const REVIEWS_AT_ONCE = 4;

/** Everything {@link checkPackage} needs beyond the change itself. */
interface PackageCheckDeps {
  readonly shared: SharedWork;
  /** How many of the changed packages this machine can compare. */
  readonly packagesTogether: number;
  /** False for a package made for another operating system or processor. */
  readonly installable: boolean;
  readonly check: NonNullable<CheckDeps["check"]>;
  readonly checkOverrides: CheckOverrides;
  readonly io: CheckIo;
  readonly verbose: boolean;
  readonly allowUncoveredMerge: boolean;
  readonly policy: MergePolicy;
  readonly registryUrl?: string;
  /**
   * Called with every result the moment the check earns it, so the run can write
   * it down before the next check starts.
   */
  readonly record?: (result: CheckResult) => void;
}

/** Runs every check on one changed package and derives its verdict. */
/** The check categories that ask about a package's origin, not about its code. */
const isGate = (check: { readonly id: CheckId }): boolean => isGateCategory(categoryOf(check.id));

/**
 * The run's verdict: about the packages this machine can install, with a review
 * whenever the origin of any other one raised a question.
 */
function pullRequestVerdict(packages: readonly PackageCheckReport[]): CheckVerdict {
  const here = packages.filter((entry) => entry.notInstallable === undefined);
  const elsewhere = packages.filter((entry) => entry.notInstallable !== undefined);
  const verdict = derivePullRequestVerdict(here.map((entry) => entry.verdict));
  if (elsewhere.length === 0) return verdict;
  const suspicious = elsewhere.flatMap((entry) =>
    entry.checks.filter((check) => check.status !== "pass").map((check) => check.evidence),
  );
  return {
    verdict: verdict.verdict,
    decision: suspicious.length > 0 ? "review" : verdict.decision,
    reasons: [
      ...verdict.reasons,
      ...suspicious,
      `not compared, because they are made for another operating system or processor: ${elsewhere
        .map((entry) => entry.change.name)
        .join(", ")}`,
    ],
  };
}

/**
 * Asks the model about the packages that the checks left open.
 *
 * One package that cannot merge holds the whole pull request, so then there is
 * nothing to gain from an opinion about the others, and none is paid for.
 */
async function reviewOpenQuestions(
  packages: readonly PackageCheckReport[],
  contextOf: (change: PackageChange) => CheckContext,
  reviewer: Reviewer,
  io: CheckIo,
): Promise<readonly PackageCheckReport[]> {
  const open = packages.filter(isOpenQuestion);
  const held = packages.some(
    (entry) =>
      entry.notInstallable === undefined &&
      entry.verdict.decision === "review" &&
      !open.includes(entry),
  );
  if (held || open.length === 0) return packages;
  const reviewed = new Map<PackageCheckReport, PackageCheckReport>();
  for (let at = 0; at < open.length; at += REVIEWS_AT_ONCE) {
    await Promise.all(
      open.slice(at, at + REVIEWS_AT_ONCE).map(async (entry) => {
        const review = await reviewChange(contextOf(entry.change), reviewer, (line) => {
          io.stderr(`${line}\n`);
        });
        reviewed.set(entry, { ...entry, review, verdict: withReview(entry.verdict, review) });
      }),
    );
  }
  return packages.map((entry) => reviewed.get(entry) ?? entry);
}

async function checkPackage(
  change: PackageChange,
  baseRef: string,
  cwd: string,
  ecosystem: { readonly id: EcosystemId; readonly lockfile: string | undefined },
  deps: PackageCheckDeps,
): Promise<PackageCheckReport> {
  const context: CheckContext = {
    change,
    baseRef,
    cwd,
    ecosystem: ecosystem.id,
    lockfile: ecosystem.lockfile,
    policy: deps.policy,
    verbose: deps.verbose,
    shared: deps.shared,
    packagesTogether: deps.packagesTogether,
    ...(deps.registryUrl === undefined ? {} : { registryUrl: deps.registryUrl }),
    log: (message) => {
      if (deps.verbose) {
        deps.io.stderr(`${message}\n`);
      }
    },
    ...(deps.record === undefined ? {} : { onResult: deps.record }),
  };
  if (!deps.installable) {
    const gates = await deps.check(context, deps.checkOverrides, isGate);
    const open = gates.filter((check) => check.status !== "pass");
    const reason = `made for another machine than this one (${process.platform}-${process.arch}), so its code was not compared`;
    return {
      change,
      checks: gates,
      verdict: {
        verdict: "inconclusive",
        decision: "review",
        reasons: [reason, ...open.map((check) => check.evidence)],
      },
      notInstallable: reason,
    };
  }
  const checks = await deps.check(context, deps.checkOverrides);
  return {
    change,
    checks,
    verdict: deriveCheckVerdict(checks, { allowUncoveredMerge: deps.allowUncoveredMerge }),
  };
}

/**
 * What a run says when the repository's policy is `reportOnly`.
 *
 * Report-only is the mode a repository is launched in while it adopts the
 * checks: it reports, and a human merges. The wording is deliberately about what
 * *would* have happened, never about a merge being allowed.
 */
const REPORT_ONLY_NOTE =
  "the merge policy is report-only: this run reports what it would have decided and never allows a merge, so a human does it";

/**
 * What a run says when auto-merge is switched off for the repository.
 *
 * Auto-merge is a switch a human turns on per repository, so the absence of that
 * statement — or the kill switch — means nothing acts on the decision. The run
 * still says what it would have done.
 */
const AUTO_MERGE_OFF_NOTE =
  "auto-merge is off for this repository: the decision is reported for a human to act on, and nothing merges on its own";

/** What a run says when the quick-off switch is what turned auto-merge off. */
const KILL_SWITCH_NOTE =
  "FLAMA_DISABLE_AUTO_MERGE is set, so auto-merge is off for this run whatever the policy says; unset it to turn auto-merge back on";

/** Which switch capped a merge decision, if one did. */
export type CappedBy = "report-only" | "auto-merge off";

/**
 * Applies the switches that can take a merge away, and says which one did.
 *
 * Both switches only ever take a merge away. A `breaking` verdict, a failed gate
 * and an unreadable pull request keep the decision and the exit code they had,
 * because "we do not know" and "this is wrong" are not the same answer and a
 * launch mode is not a reason to soften either.
 */
function applySwitches(
  candidate: MergeDecision,
  reportOnly: boolean,
  autoMergeOff: boolean,
): { decision: MergeDecision; cappedBy: CappedBy | undefined; notes: readonly string[] } {
  if (candidate !== "merge") {
    return { decision: candidate, cappedBy: undefined, notes: [] };
  }
  if (reportOnly) {
    return { decision: "review", cappedBy: "report-only", notes: [REPORT_ONLY_NOTE] };
  }
  if (autoMergeOff) {
    return { decision: "review", cappedBy: "auto-merge off", notes: [AUTO_MERGE_OFF_NOTE] };
  }
  return { decision: "merge", cappedBy: undefined, notes: [] };
}

/**
 * The auto-merge state a run saw, as the report states it.
 *
 * A repository that said nothing about auto-merge is an undecided one, not a
 * refused one, so `stated` is false rather than `enabled` being quietly false: no
 * report claims a repository switched something on that it never did.
 */
function readAutoMergeState(policy: MergePolicy, killSwitch: boolean): AutoMergeSummary {
  const stated = policy.autoMerge;
  return {
    enabled: stated === undefined ? !killSwitch : stated.enabled && !killSwitch,
    stated: stated !== undefined,
    killSwitch,
    minSecurityPrs: stated?.minSecurityPrs,
    maxWrongMergeDecisions: stated?.maxWrongMergeDecisions,
  };
}

/** The run mode the report states for a decision it reached. */
function runModeSummary(
  decisionBeforeSwitches: MergeDecision,
  cappedBy: CappedBy | undefined,
  reportOnly: boolean,
  autoMerge: AutoMergeSummary,
): RunModeSummary {
  return {
    reportOnly,
    decisionBeforeSwitches,
    ...(cappedBy === undefined ? {} : { cappedBy }),
    autoMerge,
  };
}

/** The decision line for the log: what the run decided, about what. */
function decisionPackages(packages: readonly PackageCheckReport[]): readonly DecisionPackage[] {
  return packages.map((entry) => ({
    name: entry.change.name,
    fromVersion: entry.change.fromVersion,
    toVersion: entry.change.toVersion,
  }));
}

/**
 * Records the run's decision in the log `--record` named.
 *
 * The line carries both decisions a capped run has — what the checks decided and
 * what the switches reported — plus the mode it ran under, so a decision read back
 * months later cannot be mistaken for a claim the run never made, and a report-only
 * trial still leaves a record of what it would have done. Nothing about it is
 * inferred: a run that was not told the pull request was a security one records
 * that it was not told.
 */
function decisionRecord(
  flags: CheckFlags,
  report: CheckRunReport,
  checkedAt: Date,
): DecisionRecord {
  return {
    ...(flags.repository === undefined ? {} : { repository: flags.repository }),
    ...(flags.pr === undefined ? {} : { pr: flags.pr }),
    ...(flags.security === undefined ? {} : { security: flags.security }),
    decision: report.decision,
    ...(report.runMode === undefined
      ? {}
      : { decisionBeforeSwitches: report.runMode.decisionBeforeSwitches }),
    ...(report.verdict === null ? {} : { verdict: report.verdict }),
    exitCode: report.exitCode,
    packages: decisionPackages(report.packages),
    reportOnly: report.runMode?.reportOnly ?? false,
    checkedAt: checkedAt.toISOString(),
  };
}

/**
 * Runs the `check` command and returns the process exit code.
 *
 * Never throws for a problem it can name: a diff that cannot be read becomes an
 * `inconclusive` report, and an unexpected failure is caught by the caller
 * (`main`), which turns it into a message on stderr and exit code `2`.
 */
export async function runCheckCommand(flags: CheckFlags, deps: CheckDeps = {}): Promise<number> {
  const io = deps.io ?? DEFAULT_IO;
  const cwd = deps.cwd ?? process.cwd();
  const ecosystem = ecosystemFor(flags.lockfile, cwd);
  // The lockfile is named once here, so that what the ecosystem is and what the
  // comparison reads cannot disagree: a `--lockfile` path is read by the ecosystem
  // that owns it, and with no path it is the one the repository actually has.
  const lockfile = flags.lockfile ?? ecosystem.lockfiles[0];
  const detect = deps.detect ?? ecosystem.detectChanges;
  const runChecksFor = deps.check ?? ecosystem.runChecks;
  const checkOverrides = deps.checkOverrides ?? {};
  const fromEnv = deps.allowUncoveredMerge ?? allowUncoveredMergeFromEnv();

  // 1. The policy, read from the base ref before anything is run. A policy that
  //    is there but unusable is an error, not a default to fall back on: the run
  //    stops, and says which lines made it unusable.
  const policyOutcome = await (deps.readPolicy ?? readMergePolicy)(flags.base, cwd);
  if (policyOutcome.status === "invalid") {
    const reasons =
      policyOutcome.reasons.length > 0 ? policyOutcome.reasons : [describePolicy(policyOutcome)];
    for (const reason of reasons) {
      io.stderr(`${reason}\n`);
    }
    const report = inconclusiveReport(
      ecosystem.id,
      flags.base,
      `${policyOutcome.path} could not be used as a merge policy, so nothing was checked against one`,
    );
    const withReasons: CheckRunReport = { ...report, reasons: [...reasons, ...report.reasons] };
    emit(withReasons, flags, io);
    return withReasons.exitCode;
  }
  const policy = policyOutcome.policy;
  const allowUncoveredMerge =
    policy === DEFAULT_MERGE_POLICY ? fromEnv : policy.allowUncoveredMerge;
  // The quick off, read here rather than in the policy: it is the switch that needs
  // no commit, so it has to be able to outvote a file the repository committed.
  const killSwitch = deps.autoMergeDisabled ?? autoMergeDisabled(process.env);
  const autoMerge = readAutoMergeState(policy, killSwitch);
  const autoMergeOff = !autoMerge.enabled;
  const killSwitchNote = killSwitch ? [KILL_SWITCH_NOTE] : [];
  if (policyOutcome.status === "absent") {
    io.stderr(`${policyOutcome.detail}\n`);
  }

  // 2. The contents gate, run once for the pull request whatever the lockfiles
  //    did. A pull request that changes no dependency but touches a source file
  //    is still a pull request this policy has to speak about.
  const contents = await (deps.checkContents ?? checkPullRequestContents)({
    baseRef: flags.base,
    cwd,
    lockfile,
  });

  const detected = await detect({
    baseRef: flags.base,
    cwd,
    ...(lockfile === undefined ? {} : { lockfile }),
  });

  if (detected.outcome === "inconclusive") {
    const report = inconclusiveReport(ecosystem.id, flags.base, detected.message);
    emit(report, flags, io);
    return report.exitCode;
  }

  // Flama judges what the application runs. A development dependency is named in the
  // report and has no part in the decision.
  const changes = detected.changes.filter((change) => change.developmentOnly !== true);
  const development = detected.changes.filter((change) => change.developmentOnly === true);
  const notChecked = development.length === 0 ? {} : { notChecked: development };

  if (changes.length === 0) {
    // Nothing to check, so no verdict about the code is possible — but the
    // contents gate still speaks, and a pull request out of policy does not
    // merge on the strength of having changed nothing a check covers.
    const contentsReasons = contents.result.reasons ?? [];
    const blocked = contents.result.status !== "pass";
    const reportOnly = policy.reportOnly === true;
    // A report-only run reports; it does not merge. So does one from a repository
    // with auto-merge switched off. Nothing else here does either.
    const applied = applySwitches(blocked ? "review" : "merge", reportOnly, autoMergeOff);
    const decision: MergeDecision = applied.decision;
    const reasons = [
      development.length === 0
        ? `no dependency changed since ${flags.base}: the lockfiles hold the same packages and versions`
        : "only development dependencies changed, and Flama does not check those",
      ...contentsReasons,
      ...(blocked ? [] : [...applied.notes, ...killSwitchNote]),
    ];
    const report: CheckRunReport = {
      ecosystem: ecosystem.id,
      status: development.length === 0 ? "no-changes" : "not-checked",
      ...notChecked,
      baseRef: flags.base,
      packages: [],
      verdict: null,
      decision,
      reasons,
      runMode: runModeSummary(
        blocked ? "review" : "merge",
        applied.cappedBy,
        reportOnly,
        autoMerge,
      ),
      exitCode: blocked
        ? contents.result.status === "fail"
          ? EXIT_REVIEW
          : EXIT_INCONCLUSIVE
        : decision === "merge"
          ? EXIT_MERGE
          : EXIT_REVIEW,
      ...(contents.changedFiles.length > 0 ? { contents: contents.result } : {}),
    };
    return await emitAndRecord(report, flags, io, cwd, deps.now, EXIT_INCONCLUSIVE);
  }

  const total = changes.length;
  io.stderr(
    `${String(total)} changed ${total === 1 ? "package" : "packages"} since ${flags.base}\n`,
  );

  let packages: PackageCheckReport[] = [];
  const otherMachines = packagesForOtherMachines(cwd, changes);
  const packagesTogether = changes.filter(
    (change) => !otherMachines.has(change.lockfilePath),
  ).length;
  const shared = new SharedWork();
  // Written down as it is earned: a run that dies half way through a check still
  // leaves the answers of the checks before it, which is all a partial report is
  // made of. See `core/check-journal.ts`. A journal that cannot be created is not
  // a reason to fail the run: the report is then assembled from what the run holds
  // in memory instead.
  const journal = openJournal(deps.journalPath);
  // Named while the run is still alive, because the run that finds it is not:
  // a check that fills the memory is aborted by the runtime without a handler, so
  // nothing that run prints can point at the answers it left behind. This line is
  // the only pointer, and it is written before any check can take the process down.
  if (journal !== undefined) {
    io.stderr(`recording check results in ${journal.path}\n`);
  }
  let current: readonly CheckResult[] = [];
  let stoppedAt = 0;
  /** The packages the run had not finished: the one it stopped on, and those behind it. */
  const stoppedUnfinished = (reason: string): UnfinishedPackage[] => {
    const stopped = changes[stoppedAt];
    return [
      ...(stopped === undefined ? [] : [{ change: stopped, recorded: current, reason }]),
      ...changes.slice(stoppedAt + 1).map((change) => ({
        change,
        recorded: [] as readonly CheckResult[],
        reason: NEVER_REACHED,
      })),
    ];
  };
  // A run cut short from outside — a job killed at its time limit, a runtime that
  // ran out of memory — still owes the caller a report, and the only way to write
  // one is to catch the process on its way out.
  const partialUnfinished = (reason: string): UnfinishedPackage[] => {
    if (journal === undefined) return stoppedUnfinished(reason);
    // The packages that finished already have their report; the journal holds the
    // ones that did not, including the answers of the package the run died on.
    const remaining = changes.filter(
      (change) => !packages.some((entry) => packageKey(entry.change) === packageKey(change)),
    );
    return unfinishedFromJournal({ entries: journal.recorded(), changes: remaining, reason });
  };
  const guard = installCheckCrashGuard((reason) => {
    writeErr(`${reason}\n`);
    // The same shape the run would have printed had it got that far: a machine
    // reading `--json` gets JSON on a crash too, and a person watching a
    // cancelled job gets the report they would have read.
    writeOut(
      (flags.json === true ? renderCheckJson : renderCheckReport)({
        ...buildPartialReport({
          ecosystem: ecosystem.id,
          baseRef: flags.base,
          finished: packages,
          unfinished: partialUnfinished(reason),
          reason,
          journalPath: journal?.path,
        }),
        ...notChecked,
      }),
    );
  });
  try {
    for (const [index, change] of changes.entries()) {
      stoppedAt = index;
      const recorded: CheckResult[] = [];
      current = recorded;
      io.stderr(`checking ${change.name} (${change.kind})...\n`);
      packages.push(
        await checkPackage(
          change,
          flags.base,
          cwd,
          { id: ecosystem.id, lockfile },
          {
            check: runChecksFor,
            checkOverrides,
            io,
            verbose: flags.verbose ?? false,
            allowUncoveredMerge,
            policy,
            shared,
            packagesTogether,
            installable: !otherMachines.has(change.lockfilePath),
            record: (result) => {
              recorded.push(result);
              try {
                journal?.record({ name: change.name, change, result });
              } catch {
                // A journal that cannot be written is not a reason to stop checking.
              }
            },
            ...(flags.registry === undefined ? {} : { registryUrl: flags.registry }),
          },
        ),
      );
    }
    if (flags.review !== undefined && flags.review !== false && contents.result.status === "pass") {
      const reviewer =
        deps.reviewer ??
        anthropicReviewer(typeof flags.review === "string" ? flags.review : undefined);
      const contextOf = (change: PackageChange): CheckContext => ({
        change,
        baseRef: flags.base,
        cwd,
        ecosystem: ecosystem.id,
        lockfile,
        policy,
        shared,
        ...(flags.registry === undefined ? {} : { registryUrl: flags.registry }),
        log: () => undefined,
      });
      packages = [...(await reviewOpenQuestions(packages, contextOf, reviewer, io))];
    }
  } catch (error) {
    // A check took the run down with it. The report is still owed: the packages
    // that finished, the package the run stopped on with what it earned, and every
    // check behind that, named `unknown`.
    guard.restore();
    shared.dispose();
    const reason = describeFailure(error);
    io.stderr(`${reason}\n`);
    const report: CheckRunReport = {
      ...buildPartialReport({
        ecosystem: ecosystem.id,
        baseRef: flags.base,
        finished: packages,
        unfinished: stoppedUnfinished(reason),
        reason,
        journalPath: journal?.path,
      }),
      ...notChecked,
    };
    emit(report, flags, io);
    return report.exitCode;
  } finally {
    guard.restore();
    shared.dispose();
  }
  journal?.discard();

  const pullRequest = pullRequestVerdict(packages);
  // The contents gate is about the pull request as a whole rather than about one
  // package, so it is applied here and not in the per-package verdict. The worst
  // of the two decides: a pull request that ships source code with its dependency
  // bump does not merge because its dependencies were fine. No policy field
  // softens it — `reportOnly` only ever takes a `merge` away, never gives one.
  const contentsFailed = contents.result.status !== "pass";
  const reportOnly = policy.reportOnly === true;
  const applied = applySwitches(pullRequest.decision, reportOnly, autoMergeOff);
  const decision: MergeDecision = contentsFailed ? "review" : applied.decision;
  const reasons = [
    ...(contentsFailed ? (contents.result.reasons ?? []) : []),
    ...applied.notes,
    ...killSwitchNote,
    ...pullRequest.reasons,
  ];
  // A proven-bad upgrade keeps its stronger exit code; a contents check that
  // refused keeps review, one that could not read the pull request keeps
  // inconclusive; anything else is the (possibly capped) verdict's own code.
  const packageExit = checkExitCode({ ...pullRequest, decision });
  const exitCode =
    packageExit === EXIT_BREAKING || packageExit === EXIT_INCONCLUSIVE
      ? packageExit
      : contentsFailed
        ? contents.result.status === "fail"
          ? EXIT_REVIEW
          : EXIT_INCONCLUSIVE
        : packageExit;
  const report: CheckRunReport = {
    ecosystem: ecosystem.id,
    status: "compared",
    baseRef: flags.base,
    packages,
    ...notChecked,
    verdict: pullRequest.verdict,
    decision,
    reasons,
    runMode: runModeSummary(pullRequest.decision, applied.cappedBy, reportOnly, autoMerge),
    exitCode,
    ...(contents.changedFiles.length > 0 ? { contents: contents.result } : {}),
  };
  return await emitAndRecord(report, flags, io, cwd, deps.now, EXIT_INCONCLUSIVE);
}

/**
 * Prints the report, writing the decision log line first when `--record` named one.
 *
 * A run that was asked to record its decision and could not is a failed run: it
 * exits `2` even when the decision itself was a merge, and says on stderr why. The
 * report still goes out on stdout — a repository that needs to know what was
 * decided is owed that, whether or not the log could be written.
 */
async function emitAndRecord(
  report: CheckRunReport,
  flags: CheckFlags,
  io: CheckIo,
  cwd: string,
  now: (() => Date) | undefined,
  failureExitCode: number,
): Promise<number> {
  if (flags.record === undefined) {
    emit(report, flags, io);
    return report.exitCode;
  }
  const outcome = await appendDecisionRecord(
    flags.record,
    decisionRecord(flags, report, (now ?? (() => new Date()))()),
    { cwd },
  );
  if (!outcome.ok) {
    for (const reason of outcome.reasons) {
      io.stderr(`${reason}\n`);
    }
    emit(report, flags, io);
    return failureExitCode;
  }
  io.stderr(`decision recorded in ${flags.record}\n`);
  emit({ ...report, recorded: outcome.path }, flags, io);
  return report.exitCode;
}

/**
 * The words for whatever stopped a run.
 *
 * A run that stopped is reported with its own reason, so the reason a check left
 * behind is worth keeping verbatim when there is one.
 */
function describeFailure(error: unknown): string {
  if (error instanceof Error) {
    return `the run stopped before every check had answered: ${error.message}`;
  }
  return `the run stopped before every check had answered: ${String(error)}`;
}

/** Writes the report to the right stream in the requested shape. */
function emit(report: CheckRunReport, flags: CheckFlags, io: CheckIo): void {
  io.stdout(flags.json === true ? renderCheckJson(report) : renderCheckReport(report));
}

/**
 * Opens the run's journal, or `undefined` when it cannot be created.
 *
 * A journal that cannot be written is not a reason to fail a run: the run still
 * checks everything and prints its report, it just cannot be read back after a
 * crash. A report of such a run is then assembled from what the run holds in
 * memory.
 */
function openJournal(path: string | undefined): ResultJournal<JournalEntry> | undefined {
  try {
    return path === undefined
      ? openResultJournal<JournalEntry>()
      : openResultJournalAt<JournalEntry>(path);
  } catch {
    return undefined;
  }
}

/**
 * Reads the uncovered-merge opt-in from the environment.
 *
 * Wrapped so the tests can point `FLAMA_ALLOW_UNCOVERED_MERGE` at a value
 * and see the command honour it.
 */
function allowUncoveredMergeFromEnv(): boolean {
  return allowUncoveredMerge(process.env);
}
