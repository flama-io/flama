/**
 * Reading the coverage a run recorded, one changed unit at a time.
 *
 * `check-coverage.ts` gets the two versions of a package and the two test runs;
 * this module turns them into an answer. It is pure — no git, no registry, no
 * child process — which is the point: the decision is where a wrong answer does
 * the most damage, and a decision that can be handed a coverage directory and a
 * list of units can be tested against every awkward case without a test suite.
 *
 * The three answers it can give, and what each is worth:
 *
 *  - **run** — at least one recorded range over the unit executed at least once.
 *    That is the whole claim. It says nothing about correctness: a line that ran
 *    on the wrong input, or with no assertion after it, is a `run`. For a
 *    **top-level** unit the only recorded range is the module's whole top level,
 *    so the claim is the coarser "the module's top level executed": V8 does not
 *    report which statement of it ran.
 *  - **not-run** — the file was measured and nothing in this unit executed. The
 *    change went unexercised.
 *  - **unknown** — the coverage cannot say: the file ran from a bundle or a
 *    transpiled build, the version that holds the unit produced no index, the
 *    base run failed, or the scanner could not parse the file at all. Unknown is
 *    counted with the unrun, never with the run: a measurement that cannot speak
 *    is not a pass.
 *
 * A `pass` with a non-empty `uncovered` list is the interesting outcome. It is
 * not a `fail` — nothing broke — but `verdict.ts` refuses to merge it and turns
 * it into `tested` plus a review, with every unrun unit named in the reasons.
 */

import { reachableFiles, type ScannedPackage } from "./coverage-source.js";
import type { ChangedUnit, UnparsedFile } from "./coverage-diff.js";
import { indexCoverage, unitCoverage, type CoverageIndex } from "./coverage-v8.js";
import { runDidNotFinish, type CoverageSideRun } from "./coverage-run.js";
import { unknown } from "./checks.js";
import type { CheckResult, CoverageEntry, CoverageReport } from "../types.js";

export function emptyReport(): CoverageReport {
  return { entries: [], run: 0, notRun: 0, unknown: 0, reachabilityNarrowed: false, dumps: 0 };
}

/** Which files of the package the application can reach. */
export interface Reachability {
  /** Package-relative paths, or `undefined` for "all of them". */
  readonly files: ReadonlySet<string> | undefined;
  readonly narrowed: boolean;
}

/**
 * What the application can reach, in both versions.
 *
 * A file reachable only from the base version still counts: the base run is what
 * decides whether its deleted code ever executed. When neither scan could work
 * out an entry point the answer is "all of them", which is the safe direction —
 * a wider scope can only ask more questions, never fewer.
 */
export function reachabilityOf(
  current: ScannedPackage,
  base: ScannedPackage | undefined,
): Reachability {
  const currentReach = reachableFiles(current);
  const baseReach = base === undefined ? undefined : reachableFiles(base);
  if (currentReach === undefined && baseReach === undefined) {
    return { files: undefined, narrowed: false };
  }
  return {
    files: new Set<string>([...(currentReach ?? []), ...(baseReach ?? [])]),
    narrowed: true,
  };
}

/** Drops the entries in files the application provably cannot reach. */
export function inReach<T extends { readonly file: string }>(
  entries: readonly T[],
  reachability: Reachability,
): readonly T[] {
  return reachability.files === undefined
    ? entries
    : entries.filter((entry) => reachability.files?.has(entry.file) === true);
}

function findFile(scanned: ScannedPackage | undefined, file: string) {
  return scanned?.files.find((candidate) => candidate.file === file);
}

/**
 * Turns the runs that happened into a result.
 *
 * Exported and pure on purpose: the decision is the part worth testing case by
 * case, and the runs that feed it need a registry, a git ref and a test suite.
 */
export function judgeCoverageResult(input: {
  readonly name: string;
  /** `1.0.0 -> 1.1.0`, with `absent` for a side without the package. */
  readonly versions: string;
  readonly inScope: readonly ChangedUnit[];
  readonly outOfScope: number;
  /** Changed files the scanner could not parse: nothing inside them is measured. */
  readonly unparsed: readonly UnparsedFile[];
  readonly reachability: Reachability;
  readonly scannedCurrent: ScannedPackage;
  /** The base version's scan; only the base run's units are asked about it. */
  readonly scannedBase: ScannedPackage | undefined;
  /** The version under test's run; it always happened by the time we get here. */
  readonly pr: CoverageSideRun;
  /** The base run, when the base side could be set up at all. */
  readonly base: CoverageSideRun | undefined;
}): CheckResult {
  const { name, pr } = input;
  const scopeNote =
    input.outOfScope > 0
      ? ` (${String(input.outOfScope)} further changed unit(s) are in files the app cannot reach)`
      : "";

  if (runDidNotFinish(pr.result)) {
    return unknown(
      "coverage",
      `the test run did not finish, so the changed code of ${name} was not measured`,
      ["the test command timed out, crashed, or could not be started"],
    );
  }
  if (pr.problem !== undefined) {
    // The install on the PR side failed, so the tests never ran against the new
    // version. Whatever coverage the directory holds, it is not this package's.
    return unknown("coverage", `the version under test could not be installed: ${pr.problem}`, [
      pr.problem,
    ]);
  }

  const prIndex = indexCoverage(pr.coverageDir, name, pr.appDir);
  const base = input.base;
  // Asymmetric on purpose. The PR side is judged on its *recorded coverage*, so a
  // test suite that ran and then failed still leaves coverage of what it managed
  // to run — and the changed code it covered did execute. The base side is only
  // ever asked to *excuse* removed code, and an excuse needs a run that finished
  // successfully: a base run that died halfway proves nothing about the code it
  // deleted.
  const baseUsable =
    base !== undefined && !runDidNotFinish(base.result) && base.result.exitCode === 0;
  const baseIndex =
    base === undefined ? undefined : indexCoverage(base.coverageDir, name, base.appDir);

  const measured = input.inScope.map((unit) =>
    judgeUnit(unit, input.scannedCurrent, input.scannedBase, prIndex, baseIndex, baseUsable),
  );
  const entries = [...measured, ...unparsedEntries(input.unparsed)];
  const run = entries.filter((entry) => entry.state === "run").length;
  const notRun = entries.filter((entry) => entry.state === "not-run").length;
  const undetermined = entries.filter((entry) => entry.state === "unknown").length;
  const report: CoverageReport = {
    entries,
    run,
    notRun,
    unknown: undetermined,
    reachabilityNarrowed: input.reachability.narrowed,
    dumps: prIndex.readable + (baseIndex?.readable ?? 0),
  };

  if (entries.length === 0) {
    // Nothing to ask coverage about. Claiming "the tests ran every changed unit"
    // over an empty list is true the way an empty box is full, so it is not said:
    // with no in-scope unit there is no measurement, and an empty reachability
    // answer is a question nobody asked, not a clean bill.
    return unknown(
      "coverage",
      input.inScope.length === 0 && input.outOfScope === 0
        ? `no changed unit of ${name} could be matched to code the test run measured, so nothing about it was covered`
        : `${name} changed ${String(input.outOfScope)} unit(s), none of them in a file the ` +
            "application can reach, so the test run measured nothing about the change",
      [
        ...(input.reachability.narrowed
          ? ["the application's reachable files were worked out from the package's entry points"]
          : []),
        ...unreadableReasons(prIndex.unreadable),
        ...(input.outOfScope === 0
          ? []
          : [
              `${String(input.outOfScope)} changed unit(s) sit in files the application provably cannot reach`,
              "a changed unit in a file nothing imports may still run at runtime (a bin, a plugin, a dynamic import)",
            ]),
      ],
      report,
    );
  }

  if (prIndex.scripts.size === 0 && notRun === 0) {
    // Nothing at all was recorded for this package: the check did not happen.
    return {
      check: "coverage",
      category: "coverage",
      status: "unknown",
      evidence: `the test run recorded no coverage for ${name}, so nothing about its changed code can be said`,
      reasons: [
        `${String(prIndex.readable)} coverage dump(s) were read and none mentioned ${name}`,
        ...unreadableReasons(prIndex.unreadable),
      ],
      coverage: report,
    };
  }

  const uncovered = entries
    .filter((entry) => entry.state !== "run")
    .map((entry) =>
      // An unparsed file has no line of its own: naming one would point at a
      // line that was never part of the change.
      entry.kind === "unparsed-file"
        ? entry.file
        : `${entry.file}:${String(entry.line)}${entry.name === undefined ? "" : ` ${entry.name}`}`,
    );
  const { versions } = input;

  if (uncovered.length === 0) {
    return {
      check: "coverage",
      category: "coverage",
      status: "pass",
      evidence:
        `the tests ran all ${String(entries.length)} changed unit(s) of ${name} ${versions}${scopeNote}; ` +
        "that code executed, which is not the same as being correct",
      coverage: report,
    };
  }

  return {
    check: "coverage",
    category: "coverage",
    // A `pass` with a non-empty `uncovered` list, not a `fail`: `verdict.ts`
    // turns that into `tested` + review, and unrun code is a review reason,
    // not a break.
    status: "pass",
    evidence:
      `${String(uncovered.length)} of ${String(entries.length)} changed unit(s) of ${name} ${versions} ` +
      `were not run by the tests${scopeNote}; a unit that ran is not proof it is correct`,
    reasons: [
      ...unreadableReasons(prIndex.unreadable),
      ...unreadCodeReasons(input.unparsed),
      ...(baseUsable
        ? []
        : [
            "the base test run did not produce usable coverage, so removed code counts as uncovered",
          ]),
    ],
    uncovered,
    coverage: report,
  };
}

/** Why changed files the scanner could not read are named in the reasons. */
function unreadCodeReasons(unparsed: readonly UnparsedFile[]): string[] {
  return unparsed.length === 0
    ? []
    : [
        `${String(unparsed.length)} changed file(s) could not be parsed, so none of their code counts as run: ` +
          unparsed.map((file) => `${file.file} (${file.change})`).join(", "),
        ...unparsed.map((file) => `${file.file}: ${file.error}`),
      ];
}

function unreadableReasons(count: number): string[] {
  return count === 0
    ? []
    : [`${String(count)} coverage file(s) could not be read and count as nothing ran`];
}

/**
 * One `unknown` entry per changed file the scanner could not parse.
 *
 * The scanner found no units in such a file, so there is nothing to pair with a
 * coverage range. Saying "nothing changed" would be the wrong answer; saying
 * "uncovered" is the honest one, and it names the file and the parse error.
 */
function unparsedEntries(unparsed: readonly UnparsedFile[]): CoverageEntry[] {
  return unparsed.map((file) => ({
    kind: "unparsed-file" as const,
    name: undefined,
    file: file.file,
    line: 1,
    change: file.change,
    state: "unknown" as const,
    why: `the file could not be parsed, so none of its code could be matched against the test run: ${file.error}`,
  }));
}

/** Asks coverage about one changed unit, in the version that holds it. */
function judgeUnit(
  unit: ChangedUnit,
  scannedCurrent: ScannedPackage,
  scannedBase: ScannedPackage | undefined,
  prIndex: CoverageIndex,
  baseIndex: CoverageIndex | undefined,
  baseUsable: boolean,
): CoverageEntry {
  const removed = unit.change === "removed";
  const scanned = removed ? scannedBase : scannedCurrent;
  const index = removed ? baseIndex : prIndex;
  const where = {
    file: unit.file,
    line: unit.line,
    kind: unit.kind,
    name: unit.name,
    change: unit.change,
  };

  if (removed && !baseUsable) {
    // A deleted unit is only shown to have run by the *base* run, and only when
    // that run finished successfully: a crashed or failing run proves nothing.
    return {
      ...where,
      state: "unknown",
      why: "the base test run did not happen or did not succeed, so deleted code cannot be shown to have run",
    };
  }
  if (index === undefined) {
    // Defensive: every side that can hold this unit produced an index.
    return {
      ...where,
      state: "unknown",
      why: "no coverage index was available for the version that holds this unit",
    };
  }
  const file = findFile(scanned, unit.file);
  const text = file?.text ?? unit.unit.text;
  // Character count, not byte count: V8 records offsets in UTF-16 code units,
  // which is what the parser reports too. A file with anything non-ASCII in it
  // would otherwise never match its own length and read as unmapped forever.
  const verdict = unitCoverage(index.scripts, unit.file, text.length, unit.unit);
  if (verdict.state === "run") return { ...where, state: "run" };
  if (verdict.state === "not-run") return { ...where, state: "not-run" };
  return verdict.why === undefined
    ? { ...where, state: "unknown", why: "coverage could not be mapped onto this unit" }
    : { ...where, state: "unknown", why: verdict.why };
}
