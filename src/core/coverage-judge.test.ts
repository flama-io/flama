/**
 * The coverage decision, case by case.
 *
 * `judgeCoverageResult` is pure, so each of these hands it a coverage directory
 * and a list of changed units and checks the answer — including the awkward ones
 * a real test suite makes hard to arrange: a run that timed out, a deleted
 * function with no baseline, a file that cannot be parsed, coverage from a bundle
 * that no longer matches the source on disk.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { judgeCoverageResult } from "./coverage-judge.js";
import { scanPackage } from "./coverage-source.js";
import type { CoverageSideRun } from "./coverage-run.js";
import type { ChangedUnit, UnparsedFile } from "./coverage-diff.js";
import type { RunResult } from "./build-test-classify.js";

const tempDirs: string[] = [];

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "coverage-judge-"));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** The current version of the package under test, one added function. */
const CURRENT = "function added(x) {\n  return x * 2;\n}\nmodule.exports = { added };\n";
/** The version that holds the deleted function. */
const REMOVED_SOURCE = "function gone(x) {\n  return x;\n}\nmodule.exports = {};\n";

/** A unit spanning the whole `added` function in `CURRENT`. */
function addedUnit(): ChangedUnit {
  const end = CURRENT.indexOf("}") + 1;
  return {
    kind: "function",
    name: "added",
    file: "lib/index.js",
    change: "added",
    line: 1,
    unit: {
      kind: "function",
      name: "added",
      startOffset: 0,
      endOffset: end,
      startLine: 1,
      endLine: 3,
      text: CURRENT.slice(0, end),
    },
  };
}

/** The unit spanning the whole `gone` function in `REMOVED_SOURCE`. */
function goneUnit(): ChangedUnit {
  const end = REMOVED_SOURCE.indexOf("}") + 1;
  return {
    kind: "function",
    name: "gone",
    file: "lib/index.js",
    change: "removed",
    line: 1,
    unit: {
      kind: "function",
      name: "gone",
      startOffset: 0,
      endOffset: end,
      startLine: 1,
      endLine: 3,
      text: REMOVED_SOURCE.slice(0, end),
    },
  };
}

/** A unit for the `module.exports = { added };` line of `CURRENT`. */
function exportUnit(): ChangedUnit {
  const start = CURRENT.indexOf("module.exports");
  const end = CURRENT.indexOf(";", start) + 1;
  return {
    kind: "top-level",
    name: undefined,
    file: "lib/index.js",
    change: "modified",
    line: 4,
    unit: {
      kind: "top-level",
      name: undefined,
      startOffset: start,
      endOffset: end,
      startLine: 4,
      endLine: 4,
      text: CURRENT.slice(start, end),
    },
  };
}

/** The copy of the application every made-up run happened in. */
const APP_DIR = join(tmpdir(), "coverage-judge-app");

/** A scanned package holding `files`, as scanPackage would return it. */
function scannedWith(files: Record<string, string>) {
  const dir = temp();
  writeFileSync(join(dir, "package.json"), '{"name":"dep","version":"1.0.0"}\n', "utf8");
  for (const [file, text] of Object.entries(files)) {
    const full = join(dir, file);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text, "utf8");
  }
  return scanPackage(dir);
}

function runResult(overrides: Partial<RunResult> = {}): RunResult {
  return { exitCode: 0, timedOut: false, crashed: false, outputBytes: 0, ...overrides };
}

/**
 * A coverage directory holding one dump for `<appDir>/node_modules/dep/lib/index.js`,
 * the way Node writes it: the top-level range records the source length, and
 * `fnRanges` are the per-function ranges (top level never decides "ran").
 */
function coverageDirFor(
  script: string,
  fnRanges: readonly { start: number; end: number; count: number }[],
): string {
  const dir = temp();
  const url = pathToFileURL(join(APP_DIR, "node_modules", "dep", "lib", "index.js")).href;
  mkdirSync(join(dir, "sub"), { recursive: true });
  writeFileSync(
    join(dir, "sub", "coverage-0.json"),
    JSON.stringify({
      result: [
        {
          url,
          functions: [
            { functionName: "", ranges: [{ startOffset: 0, endOffset: script.length, count: 1 }] },
            ...fnRanges.map((range, index) => ({
              functionName: `fn${String(index)}`,
              ranges: [{ startOffset: range.start, endOffset: range.end, count: range.count }],
            })),
          ],
        },
      ],
    }),
    "utf8",
  );
  return dir;
}

/** A directory with no dumps in it at all. */
function emptyCoverageDir(): string {
  const dir = temp();
  mkdirSync(join(dir, "sub"), { recursive: true });
  return dir;
}

function sideRun(
  side: "base" | "pr",
  coverageDir: string,
  result: RunResult = runResult(),
): CoverageSideRun {
  return { side, appDir: APP_DIR, coverageDir, result, problem: undefined };
}

type JudgeInput = Parameters<typeof judgeCoverageResult>[0];

function judgeInput(overrides: Partial<JudgeInput> = {}): JudgeInput {
  return {
    name: "dep",
    versions: "1.0.0 -> 1.1.0",
    inScope: [addedUnit()],
    outOfScope: 0,
    unparsed: [],
    reachability: { files: undefined, narrowed: false },
    scannedCurrent: scannedWith({ "lib/index.js": CURRENT }),
    scannedBase: undefined,
    pr: sideRun("pr", coverageDirFor(CURRENT, [{ start: 0, end: CURRENT.length, count: 1 }])),
    base: undefined,
    ...overrides,
  };
}

describe("judgeCoverageResult", () => {
  it("passes with an empty uncovered list when the changed code ran", () => {
    const result = judgeCoverageResult(judgeInput());
    expect(result.status).toBe("pass");
    expect(result.uncovered).toBeUndefined();
    expect(result.coverage?.run).toBe(1);
    expect(result.coverage?.notRun).toBe(0);
    expect(result.coverage?.unknown).toBe(0);
    expect(result.coverage?.dumps).toBe(1);
    expect(result.coverage?.entries[0]?.state).toBe("run");
  });

  it("names unrun code in uncovered instead of failing the check", () => {
    const result = judgeCoverageResult(
      judgeInput({
        pr: sideRun("pr", coverageDirFor(CURRENT, [{ start: 0, end: CURRENT.length, count: 0 }])),
      }),
    );
    // Unrun code is a review reason, not a break: the check passes but the
    // uncovered list is what verdict.ts refuses to merge on.
    expect(result.status).toBe("pass");
    expect(result.uncovered).toEqual(["lib/index.js:1 added"]);
    expect(result.coverage?.notRun).toBe(1);
    expect(result.coverage?.entries[0]?.state).toBe("not-run");
  });

  it("counts coverage that cannot be mapped as uncovered", () => {
    // A dump whose source length differs from the file on disk describes
    // different code (a bundle, a transpiled build); guessing would hide a gap.
    const result = judgeCoverageResult(
      judgeInput({
        pr: sideRun(
          "pr",
          coverageDirFor(`${CURRENT}\n`, [{ start: 0, end: CURRENT.length, count: 1 }]),
        ),
      }),
    );
    expect(result.status).toBe("pass");
    expect(result.coverage?.unknown).toBe(1);
    expect(result.uncovered).toEqual(["lib/index.js:1 added"]);
    expect(result.coverage?.entries[0]?.state).toBe("unknown");
    expect(result.coverage?.entries[0]?.why).toContain("not the");
  });

  it("answers unknown when the test run recorded nothing for the package", () => {
    const result = judgeCoverageResult(judgeInput({ pr: sideRun("pr", emptyCoverageDir()) }));
    expect(result.status).toBe("unknown");
    expect(result.evidence).toContain("recorded no coverage");
    expect(result.coverage?.run).toBe(0);
  });

  it("answers unknown when the test run did not finish", () => {
    for (const result of [runResult({ timedOut: true }), runResult({ crashed: true })]) {
      const judged = judgeCoverageResult(
        judgeInput({ pr: sideRun("pr", coverageDirFor(CURRENT, []), result) }),
      );
      expect(judged.status).toBe("unknown");
      expect(judged.evidence).toContain("did not finish");
    }
  });

  it("counts removed code as uncovered when no base run happened", () => {
    const result = judgeCoverageResult(
      judgeInput({
        inScope: [goneUnit()],
        scannedBase: scannedWith({ "lib/index.js": REMOVED_SOURCE }),
      }),
    );
    // The PR run recorded CURRENT, so the check ran; but the deleted unit can
    // only be shown to have run by the base run, which never happened.
    expect(result.status).toBe("pass");
    expect(result.coverage?.entries[0]?.state).toBe("unknown");
    expect(result.coverage?.entries[0]?.why).toContain("base test run");
    expect(result.uncovered).toEqual(["lib/index.js:1 gone"]);
  });

  it("counts removed code as run when the base run executed it", () => {
    const result = judgeCoverageResult(
      judgeInput({
        inScope: [goneUnit()],
        scannedBase: scannedWith({ "lib/index.js": REMOVED_SOURCE }),
        base: sideRun(
          "base",
          coverageDirFor(REMOVED_SOURCE, [{ start: 0, end: REMOVED_SOURCE.length, count: 1 }]),
        ),
      }),
    );
    expect(result.status).toBe("pass");
    expect(result.uncovered).toBeUndefined();
    expect(result.coverage?.run).toBe(1);
    expect(result.coverage?.dumps).toBe(2);
  });

  it("counts removed code as uncovered when the base run failed", () => {
    const result = judgeCoverageResult(
      judgeInput({
        inScope: [goneUnit()],
        scannedBase: scannedWith({ "lib/index.js": REMOVED_SOURCE }),
        base: sideRun(
          "base",
          coverageDirFor(REMOVED_SOURCE, [{ start: 0, end: REMOVED_SOURCE.length, count: 1 }]),
          runResult({ exitCode: 1 }),
        ),
      }),
    );
    // The base run recorded the deleted code as executed, but a failed run is
    // not evidence of anything; the deleted code counts as uncovered.
    expect(result.status).toBe("pass");
    expect(result.coverage?.entries[0]?.state).toBe("unknown");
    expect(result.uncovered).toEqual(["lib/index.js:1 gone"]);
    expect(result.reasons?.join(" ")).toContain("removed code counts as uncovered");
  });

  it("reports a changed file it could not parse as unknown, never as pass", () => {
    // The scanner found no units in this file, so the change list is empty while
    // something did change. Both directions have to say so: an unparseable file
    // that arrived, and one that was edited.
    for (const change of ["added", "modified"] as const) {
      const unparsed: UnparsedFile[] = [
        { file: "lib/broken.js", change, error: "Unexpected token" },
      ];
      // Nothing else changed and everything else ran.
      const result = judgeCoverageResult(judgeInput({ inScope: [], outOfScope: 0, unparsed }));
      expect(result.status).toBe("pass");
      expect(result.uncovered).toEqual(["lib/broken.js"]);
      expect(result.coverage?.entries).toHaveLength(1);
      expect(result.coverage?.entries[0]).toMatchObject({
        file: "lib/broken.js",
        kind: "unparsed-file",
        change,
        state: "unknown",
      });
      expect(result.coverage?.entries[0]?.why).toContain("Unexpected token");
      expect(result.coverage?.unknown).toBe(1);
      expect(result.coverage?.run).toBe(0);
      expect(result.reasons?.join(" ")).toContain(`lib/broken.js (${change})`);
    }
  });

  it("says unknown when the version under test could not be installed", () => {
    // The tests never ran against the new version, so whatever is in the coverage
    // directory is not a measurement of it.
    const result = judgeCoverageResult(
      judgeInput({
        pr: {
          ...sideRun("pr", emptyCoverageDir()),
          problem: "the pr side's install did not succeed",
        },
      }),
    );
    expect(result.status).toBe("unknown");
    expect(result.evidence).toContain("could not be installed");
  });

  it("counts a changed top-level statement as run once the module loaded", () => {
    // V8 records one range for a module's top level and nothing finer, so the
    // only thing coverage can say about a top-level change is whether the module
    // ran. Printing `NOT run` beside code that did run is a wrong claim, so the
    // coarser claim is made instead.
    const result = judgeCoverageResult(judgeInput({ inScope: [exportUnit()] }));
    expect(result.status).toBe("pass");
    expect(result.uncovered).toBeUndefined();
    expect(result.coverage?.entries[0]?.state).toBe("run");
    // The same whole-file range must not make a function nobody called a run.
    const withFunction = judgeCoverageResult(
      judgeInput({
        inScope: [exportUnit(), addedUnit()],
        pr: sideRun("pr", coverageDirFor(CURRENT, [])),
      }),
    );
    expect(withFunction.coverage?.entries[0]?.state).toBe("run");
    expect(withFunction.coverage?.entries[1]?.state).toBe("not-run");
  });

  it("counts a changed top-level statement as unrun when the module never loaded", () => {
    const dir = temp();
    const url = pathToFileURL(join(APP_DIR, "node_modules", "dep", "lib", "index.js")).href;
    mkdirSync(join(dir, "sub"), { recursive: true });
    writeFileSync(
      join(dir, "sub", "coverage-0.json"),
      JSON.stringify({
        result: [
          {
            url,
            functions: [
              {
                functionName: "",
                ranges: [{ startOffset: 0, endOffset: CURRENT.length, count: 0 }],
              },
            ],
          },
        ],
      }),
      "utf8",
    );

    const result = judgeCoverageResult(
      judgeInput({ inScope: [exportUnit()], pr: sideRun("pr", dir) }),
    );

    expect(result.status).toBe("pass");
    expect(result.coverage?.entries[0]?.state).toBe("not-run");
    expect(result.uncovered).toEqual(["lib/index.js:4"]);
  });

  it("says unknown rather than claiming everything ran when nothing is in scope", () => {
    // The package changed, but every changed unit sits in a file the application
    // cannot reach. That is not a clean bill: nothing was measured, and an empty
    // set of units is not the same as all of them having run.
    const result = judgeCoverageResult(
      judgeInput({
        inScope: [],
        outOfScope: 3,
        reachability: { files: new Set(["lib/other.js"]), narrowed: true },
      }),
    );
    expect(result.status).toBe("unknown");
    expect(result.evidence).toContain("none of them in a file the");
    expect(result.coverage?.entries).toEqual([]);
    expect(result.coverage?.run).toBe(0);
    expect(result.reasons?.join(" ")).toContain("cannot reach");
  });

  it("says unknown when there were no measured units and nothing else either", () => {
    const result = judgeCoverageResult(judgeInput({ inScope: [], outOfScope: 0 }));
    expect(result.status).toBe("unknown");
    expect(result.evidence).toContain("no changed unit");
  });

  it("says so when units sit in files the app cannot reach", () => {
    const result = judgeCoverageResult(
      judgeInput({
        outOfScope: 2,
        reachability: { files: new Set(["lib/index.js"]), narrowed: true },
      }),
    );
    expect(result.status).toBe("pass");
    expect(result.evidence).toContain("2 further changed unit(s)");
    expect(result.coverage?.reachabilityNarrowed).toBe(true);
  });
});
