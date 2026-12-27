/**
 * The decision layer of the build-and-test check: what the
 * recorded runs mean, with nothing else in the picture.
 *
 * Everything here is pure. The input is a list of {@link StepRecord}s — one per
 * command the check ran — plus the single PR-side re-run when there was one. A
 * record carries only what the verdict is allowed to be built from: an exit
 * code, the timeout/crash flags, and a *byte count* of the output. The output
 * itself is never part of a record and never looked at, so no test's stdout
 * can talk a verdict out of this module.
 *
 * Two rules fail closed, and they are the whole point of this file:
 *
 *  - a record whose outcome could not be established (its file would not write
 *    or read back, a crash, a kill by the time limit) is **unknown**, never a
 *    pass. Such a record is marked {@link StepRecord.unreadable} or
 *    {@link RunResult.crashed} and stops both the run and the verdict;
 *  - a side that never reached its test step has not been checked, so a `pass`
 *    is refused even when every recorded step happened to exit `0`.
 */

/** Which side of the comparison a run belongs to. */
export type Side = "base" | "pr";

/** What one command run produced, as far as the verdict is concerned. */
export interface RunResult {
  /** Exit code, or `null` when the process died from a signal or never started. */
  readonly exitCode: number | null;
  /** True when the time limit killed the process. */
  readonly timedOut: boolean;
  /** True when the process could not start or died from a signal. */
  readonly crashed: boolean;
  /** Bytes written to stdout and stderr; the text itself is never kept. */
  readonly outputBytes: number;
  /** npm's own code for a failed install, such as `ERESOLVE`, when it gave one. */
  readonly npmCode?: string;
}

/** One recorded run: a result plus what ran and when. */
export interface StepRecord extends RunResult {
  readonly side: Side;
  /** `install`, `rebuild:<name>`, `build` or `test`. */
  readonly step: string;
  /** 1 for the first run, 2 for the single re-run of a PR-side failure. */
  readonly attempt: number;
  /** What ran, for the evidence strings; never used to decide anything. */
  readonly command: string;
  /**
   * True when the run happened but its outcome could not be established — its
   * outcome file was missing, malformed, or would not read back as written.
   * Nothing is assumed about it: it is a hole in the evidence.
   */
  readonly unreadable?: boolean;
}

/** The verdict the records add up to. */
export type BuildTestVerdict =
  | { readonly status: "pass"; readonly evidence: string; readonly reasons: readonly string[] }
  | { readonly status: "fail"; readonly evidence: string; readonly reasons: readonly string[] }
  | { readonly status: "unknown"; readonly evidence: string; readonly reasons: readonly string[] };

/** Everything the classifier is allowed to look at. */
export interface BuildTestRecords {
  /** The base side's first-attempt records, install through test. */
  readonly base: readonly StepRecord[];
  /** The PR side's first-attempt records. */
  readonly pr: readonly StepRecord[];
  /** The PR side's single re-run, when a first attempt failed. */
  readonly prRerun?: readonly StepRecord[];
}

/** A step whose outcome could not be established: a hole, never a pass. */
export const isUnreadable = (record: StepRecord): boolean => record.unreadable === true;

/** A run that did not exit `0`, however it did not. */
export const isFailed = (record: StepRecord): boolean =>
  record.timedOut || record.crashed || isUnreadable(record) || record.exitCode !== 0;

/** A run whose outcome is unknown: not a break, and not evidence of anything. */
export const isInterrupted = (record: StepRecord): boolean =>
  record.timedOut || record.crashed || isUnreadable(record);

/** A test step that exited `0` without producing a single byte: zero tests ran. */
export const isSilentTest = (record: StepRecord): boolean =>
  record.step === "test" && !isFailed(record) && record.outputBytes === 0;

/**
 * Why an install failed, for the codes that are about the packages themselves.
 *
 * Every other code can come from the network, the registry or this machine, and
 * then the upgrade is not to blame.
 */
const INSTALL_CAUSES: Readonly<Record<string, string>> = {
  ERESOLVE: "their peer dependencies do not fit together",
  ETARGET: "a version they ask for does not exist",
  EUSAGE: "the lockfile does not match package.json",
};

/** Builds the record for a step that ran but whose outcome cannot be trusted. */
export function unreadableRecord(
  side: Side,
  step: string,
  attempt: number,
  command: string,
): StepRecord {
  return {
    side,
    step,
    attempt,
    command,
    exitCode: null,
    timedOut: false,
    crashed: false,
    outputBytes: 0,
    unreadable: true,
  };
}

/**
 * Whether one side is clean enough to compare against.
 *
 * Used before the other side runs: a base that stopped early, failed, timed
 * out, ran no tests, or lost an outcome file makes any comparison
 * meaningless, so the PR side is not run at all.
 */
export function isSideClean(records: readonly StepRecord[]): boolean {
  if (records.some(isInterrupted) || records.some(isFailed) || records.some(isSilentTest)) {
    return false;
  }
  // A side whose steps all passed but that never reached its test step has
  // nothing to compare: installing and building are not testing.
  return records.some((record) => record.step === "test");
}

const describeRecord = (record: StepRecord): string =>
  `\`${record.step}\` on the ${record.side === "base" ? "base" : "PR"} side` +
  ` (attempt ${String(record.attempt)}) exited ${record.exitCode ?? "without a code"}` +
  (record.timedOut
    ? " after the time limit"
    : record.crashed
      ? " after crashing"
      : isUnreadable(record)
        ? " and its outcome could not be read back"
        : "");

const stepsOf = (records: readonly StepRecord[]): string =>
  records.map((record) => record.step).join(", ");

/** Words for an interrupted run: killed, crashed, or unreadable. */
const describeInterrupted = (record: StepRecord): string =>
  record.timedOut
    ? "hit the time limit"
    : record.crashed
      ? "crashed or could not be completed"
      : "ran but its outcome could not be read back";

/**
 * Decides what the recorded runs mean. Pure: it reads exit codes, flags and
 * output byte counts, never output text.
 */
export function classifyBuildTest(records: BuildTestRecords): BuildTestVerdict {
  const unknownVerdict = (evidence: string, reasons: readonly string[]): BuildTestVerdict => ({
    status: "unknown",
    evidence,
    reasons,
  });

  // Whether the packages install is a question of its own: tests that fail on the
  // base branch have no part in it.
  const failureOf = (
    side: readonly StepRecord[] | undefined,
    step: string,
  ): StepRecord | undefined =>
    side?.find((run) => run.step === step && isFailed(run) && !isInterrupted(run));
  const basePasses = (step: string): boolean =>
    records.base.some((run) => run.step === step && !isFailed(run));
  const install = failureOf(records.pr, "install");
  const installAgain = failureOf(records.prRerun, "install");
  if (basePasses("install") && install !== undefined && installAgain !== undefined) {
    const code = install.npmCode;
    const cause = code === undefined ? undefined : INSTALL_CAUSES[code];
    if (code === undefined || cause === undefined || installAgain.npmCode !== code) {
      const codes = [...new Set([code, installAgain.npmCode].map((c) => c ?? "no code"))];
      return unknownVerdict(
        `the PR's packages did not install here, and npm's answer (${codes.join(", ")}) does not ` +
          "show that the upgrade is the cause",
        ["`npm ci` fails on the PR side; run it yourself to see why"],
      );
    }
    return {
      status: "fail",
      evidence:
        `the PR's packages do not install: ${cause} (${code}). ` +
        "It fails again on the single re-run, while the base branch's packages install",
      reasons: ["`npm ci` fails on the PR side only"],
    };
  }
  // A build that only the PR breaks is a break, also without tests to compare.
  if (
    !isSideClean(records.base) &&
    basePasses("build") &&
    failureOf(records.pr, "build") !== undefined &&
    failureOf(records.prRerun, "build") !== undefined
  ) {
    return {
      status: "fail",
      evidence:
        "the PR side does not build and fails again on the single re-run, " +
        "while the base branch builds",
      reasons: ["the build fails on the PR side only"],
    };
  }

  // The base side first: an upgrade cannot be blamed for what already fails
  // there, and a base that cannot be installed, built or tested cleanly says
  // nothing about the PR either way.
  const interruptedBase = records.base.find(isInterrupted);
  if (interruptedBase !== undefined) {
    return unknownVerdict(
      `the base branch's ${interruptedBase.step} run ${describeInterrupted(interruptedBase)}, ` +
        `so the base side was not established`,
      [`the base branch's \`${interruptedBase.step}\` run ${describeInterrupted(interruptedBase)}`],
    );
  }
  const failedBase = records.base.find(isFailed);
  if (failedBase !== undefined) {
    return unknownVerdict(
      `the base branch already fails (${stepsOf(records.base.filter(isFailed))}), ` +
        `so the PR cannot be blamed for it`,
      [`the base branch's \`${failedBase.step}\` run exits ${String(failedBase.exitCode)}`],
    );
  }
  const silentBaseTest = records.base.find(isSilentTest);
  if (silentBaseTest !== undefined) {
    return unknownVerdict(
      "zero tests ran on the base branch: the test command exited 0 without any output",
      ["the base branch's test command produced no output"],
    );
  }
  // No test record at all means the base side stopped before its tests: the
  // steps that did run are not the check, so this is not a pass.
  if (!records.base.some((record) => record.step === "test")) {
    return unknownVerdict(
      "the base branch stopped before its test step ran, so the base side was not established",
      [`the base branch recorded ${stepsOf(records.base) || "no runs"} but no test`],
    );
  }

  // The PR side.
  const interruptedPr = records.pr.find(isInterrupted);
  if (interruptedPr !== undefined) {
    return unknownVerdict(
      `the PR side's ${interruptedPr.step} run ${describeInterrupted(interruptedPr)}, ` +
        `so the run is not evidence of anything`,
      [`the PR side's \`${interruptedPr.step}\` run ${describeInterrupted(interruptedPr)}`],
    );
  }
  const silentPrTest = records.pr.find(isSilentTest);
  if (silentPrTest !== undefined) {
    return unknownVerdict(
      "zero tests ran on the PR side: the test command exited 0 without any output",
      ["the PR side's test command produced no output"],
    );
  }
  const failedPr = records.pr.filter(isFailed);
  if (failedPr.length === 0) {
    // Same rule as the base side: a PR that never reached its test step has
    // not been tested, however clean the steps before it were.
    if (!records.pr.some((record) => record.step === "test")) {
      return unknownVerdict(
        "the PR side stopped before its test step ran, so the PR was never tested",
        [`the PR recorded ${stepsOf(records.pr) || "no runs"} but no test`],
      );
    }
    return {
      status: "pass",
      evidence: "the build and test commands pass on both the base branch and the PR",
      reasons: [],
    };
  }

  // A failure that happens on the PR side only is re-run exactly once.
  if (records.prRerun === undefined) {
    return unknownVerdict(
      `the PR side failed (${stepsOf(failedPr)}) and the failure was not re-run`,
      ["the single re-run of a PR-side failure did not happen"],
    );
  }
  const interruptedRerun = records.prRerun.find(isInterrupted);
  if (interruptedRerun !== undefined) {
    return unknownVerdict(
      `the re-run of the PR side's ${interruptedRerun.step} run ` +
        `${describeInterrupted(interruptedRerun)}`,
      [`the re-run of \`${interruptedRerun.step}\` ${describeInterrupted(interruptedRerun)}`],
    );
  }
  const silentRerunTest = records.prRerun.find(isSilentTest);
  if (silentRerunTest !== undefined) {
    return unknownVerdict(
      "zero tests ran on the re-run of the PR side: the test command exited 0 without any output",
      ["the re-run's test command produced no output"],
    );
  }
  const failedRerun = records.prRerun.filter(isFailed);
  if (failedRerun.length === 0) {
    return unknownVerdict(
      `the PR side failed (${stepsOf(failedPr)}) but passed on the single re-run: ` +
        `a flaky suite is not evidence in either direction`,
      [`the re-run of ${stepsOf(failedPr)} passed`],
    );
  }
  return {
    status: "fail",
    evidence:
      `the PR side fails (${stepsOf(failedPr)}) and fails again on the single re-run, ` +
      `while the base side passes`,
    reasons: [
      `${describeRecord(failedPr[0] as StepRecord)}`,
      `the re-run fails the same way (${stepsOf(failedRerun)})`,
    ],
  };
}
