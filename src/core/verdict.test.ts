/**
 * Unit tests for the pure verdict mapping of `flama check`.
 *
 * Every row of the verdict table in `docs/exit-codes.md` is asserted here, plus
 * every entry of `UNKNOWN_BLOCKS`: an `unknown` that matters must prevent the
 * verdict it bears on, and one that does not must still be reported.
 */

import { describe, expect, it } from "vitest";

import {
  checkExitCode,
  deriveCheckVerdict,
  derivePullRequestVerdict,
  UNKNOWN_BLOCKS,
} from "./verdict.js";
import type {
  CheckCategory,
  CheckId,
  CheckResult,
  CheckStatus,
  CheckVerdict,
  CoverageReport,
  UpgradeVerdict,
} from "../types.js";

const ALL_CATEGORIES: readonly CheckCategory[] = [
  "compatibility",
  "build-test",
  "reachability",
  "build-output",
  "coverage",
  "trust",
  "pr-contents",
];

const CODE_CATEGORIES = ALL_CATEGORIES.filter(
  (category) => category !== "trust" && category !== "pr-contents",
);

/** Builds a check result; the id doubles as the evidence text. */
function result(
  check: CheckId,
  category: CheckCategory,
  status: CheckStatus,
  overrides: Partial<CheckResult> = {},
): CheckResult {
  return { check, category, status, evidence: `${check} said something`, ...overrides };
}

/** A pass on every code category and a pass on both gates. */
function allPassing(): CheckResult[] {
  return [
    result("api-surface", "compatibility", "pass", { evidence: "no API break" }),
    result("build-test", "build-test", "pass"),
    result("reachability", "reachability", "pass", { evidence: "no reachable app code changed" }),
    result("build-output", "build-output", "pass"),
    result("coverage", "coverage", "pass", { evidence: "tests ran all changed reachable code" }),
    result("trust", "trust", "pass"),
    result("pr-contents", "pr-contents", "pass"),
  ];
}

describe("deriveCheckVerdict — no results", () => {
  it("is inconclusive and review when no check ran", () => {
    const verdict = deriveCheckVerdict([]);

    expect(verdict.verdict).toBe("inconclusive");
    expect(verdict.decision).toBe("review");
    expect(verdict.reasons.join(" ")).toMatch(/no check ran/i);
  });
});

describe("deriveCheckVerdict — proven", () => {
  it("merges when the reachability check passes and nothing about the code is unknown", () => {
    const verdict = deriveCheckVerdict(allPassing());

    expect(verdict.verdict).toBe("proven");
    expect(verdict.decision).toBe("merge");
    expect(checkExitCode(verdict)).toBe(0);
  });

  it("lists one reason per check so a reader can follow the verdict", () => {
    const verdict = deriveCheckVerdict(allPassing());

    expect(verdict.reasons).toHaveLength(allPassing().length);
    expect(verdict.reasons.join("\n")).toContain("no API break");
  });
});

describe("deriveCheckVerdict — tested", () => {
  /** Only coverage passes: no reachability, so the verdict cannot be proven. */
  function coverageOnly(overrides: Partial<CheckResult> = {}): CheckResult[] {
    return [
      result("api-surface", "compatibility", "pass", { evidence: "no API break" }),
      result("build-test", "build-test", "pass"),
      result("build-output", "build-output", "pass"),
      result("coverage", "coverage", "pass", {
        evidence: "tests ran the changed code",
        ...overrides,
      }),
      result("trust", "trust", "pass"),
      result("pr-contents", "pr-contents", "pass"),
    ];
  }

  it("merges when every check passes and the tests ran all changed reachable code", () => {
    const verdict = deriveCheckVerdict(coverageOnly());

    expect(verdict.verdict).toBe("tested");
    expect(verdict.decision).toBe("merge");
    expect(checkExitCode(verdict)).toBe(0);
  });

  it("sends changed reachable code the tests did not run to review, not merge", () => {
    const verdict = deriveCheckVerdict(
      coverageOnly({ uncovered: ["src/legacy.ts", "src/other.ts"] }),
    );

    expect(verdict.verdict).toBe("untested");
    expect(verdict.decision).toBe("review");
    expect(checkExitCode(verdict)).toBe(3);
  });

  it("names the unrun code in the reasons", () => {
    const verdict = deriveCheckVerdict(coverageOnly({ uncovered: ["src/legacy.ts"] }));

    expect(verdict.reasons.join("\n")).toContain("not exercised by the tests: src/legacy.ts");
  });

  it("merges the uncovered case only when the repository opted in", () => {
    const results = coverageOnly({ uncovered: ["src/legacy.ts"] });

    expect(deriveCheckVerdict(results, { allowUncoveredMerge: true }).decision).toBe("merge");
    expect(deriveCheckVerdict(results, { allowUncoveredMerge: false }).decision).toBe("review");
  });

  it("treats unrun code named by a check other than coverage as untested, not proven", () => {
    const verdict = deriveCheckVerdict([
      result("api-surface", "compatibility", "pass"),
      result("reachability", "reachability", "pass", { evidence: "nothing reachable changed" }),
      result("coverage", "coverage", "pass", { evidence: "tests ran the changed code" }),
      result("build-test", "build-test", "pass", { uncovered: ["src/legacy.ts"] }),
    ]);

    expect(verdict.verdict).toBe("untested");
    expect(verdict.decision).toBe("review");
    expect(verdict.reasons.join(" ")).toContain("src/legacy.ts");
  });

  it("explains the opt-in when it refuses to merge the uncovered case", () => {
    const verdict = deriveCheckVerdict(coverageOnly({ uncovered: ["src/legacy.ts"] }));

    expect(verdict.reasons.join(" ")).toContain("FLAMA_ALLOW_UNCOVERED_MERGE=1");
  });
});

describe("deriveCheckVerdict — breaking", () => {
  it("is breaking and review when a code check fails, with the evidence as the reason", () => {
    const verdict = deriveCheckVerdict(
      allPassing().map((entry) =>
        entry.check === "api-surface"
          ? result("api-surface", "compatibility", "fail", { evidence: "removed export parse" })
          : entry,
      ),
    );

    expect(verdict.verdict).toBe("breaking");
    expect(verdict.decision).toBe("review");
    expect(verdict.reasons).toContain("removed export parse");
    expect(checkExitCode(verdict)).toBe(1);
  });

  it("outranks an unknown: a proven failure is not inconclusive", () => {
    const verdict = deriveCheckVerdict([
      ...allPassing(),
      result("api-surface", "compatibility", "fail", { evidence: "removed export parse" }),
      result("reachability", "reachability", "unknown", { evidence: "could not analyze" }),
    ]);

    expect(verdict.verdict).toBe("breaking");
    expect(checkExitCode(verdict)).toBe(1);
  });

  it("reports every failing code check, not just the first", () => {
    const verdict = deriveCheckVerdict([
      result("build-test", "build-test", "fail", { evidence: "build failed" }),
      result("coverage", "coverage", "fail", { evidence: "tests failed" }),
    ]);

    expect(verdict.verdict).toBe("breaking");
    expect(verdict.reasons).toEqual(["build failed", "tests failed"]);
  });
});

describe("deriveCheckVerdict — inconclusive", () => {
  it("is inconclusive when a check that matters answered unknown", () => {
    const verdict = deriveCheckVerdict([
      result("api-surface", "compatibility", "unknown", { evidence: "shallow clone" }),
      result("reachability", "reachability", "pass"),
    ]);

    expect(verdict.verdict).toBe("inconclusive");
    expect(verdict.decision).toBe("review");
    expect(verdict.reasons.join(" ")).toContain("shallow clone");
    expect(checkExitCode(verdict)).toBe(2);
  });

  it("is inconclusive when only the gates answered and nothing about the code was checked", () => {
    const verdict = deriveCheckVerdict([
      result("trust", "trust", "pass"),
      result("pr-contents", "pr-contents", "pass"),
    ]);

    expect(verdict.verdict).toBe("inconclusive");
    expect(verdict.reasons.join(" ")).toContain("no check compared how the project uses");
  });

  it("never merges an inconclusive run", () => {
    const verdicts: CheckResult[][] = [
      [],
      [result("api-surface", "compatibility", "unknown")],
      [result("reachability", "reachability", "fail", { evidence: "boom" })],
      [result("coverage", "coverage", "pass"), result("reachability", "reachability", "unknown")],
    ];

    for (const results of verdicts) {
      const verdict = deriveCheckVerdict(results, { allowUncoveredMerge: true });
      expect(verdict.decision).toBe("review");
    }
  });
});

describe("deriveCheckVerdict — gates", () => {
  it("forces review on a failed trust check without changing the code verdict", () => {
    const verdict = deriveCheckVerdict(
      allPassing().map((entry) =>
        entry.category === "trust"
          ? { ...entry, status: "fail" as const, evidence: "unsigned release" }
          : entry,
      ),
    );

    expect(verdict.verdict).toBe("proven");
    expect(verdict.decision).toBe("review");
    expect(verdict.reasons).toContain("unsigned release");
  });

  it("forces review on a failed PR-contents check", () => {
    const verdict = deriveCheckVerdict(
      allPassing().map((entry) =>
        entry.category === "pr-contents"
          ? { ...entry, status: "fail" as const, evidence: "unexpected file" }
          : entry,
      ),
    );

    expect(verdict.verdict).toBe("proven");
    expect(verdict.decision).toBe("review");
    expect(verdict.reasons).toContain("unexpected file");
  });

  it("forces review on an unknown gate but keeps the code verdict", () => {
    const verdict = deriveCheckVerdict(
      allPassing().map((entry) =>
        entry.category === "trust"
          ? { ...entry, status: "unknown" as const, evidence: "policy unreadable" }
          : entry,
      ),
    );

    expect(verdict.verdict).toBe("proven");
    expect(verdict.decision).toBe("review");
  });

  it("cannot improve a verdict: a failing gate on a broken upgrade stays breaking", () => {
    const verdict = deriveCheckVerdict([
      result("api-surface", "compatibility", "fail", { evidence: "removed export parse" }),
      result("trust", "trust", "fail", { evidence: "unsigned release" }),
    ]);

    expect(verdict.verdict).toBe("breaking");
    expect(verdict.decision).toBe("review");
    expect(verdict.reasons).toEqual(["removed export parse", "unsigned release"]);
  });
});

/**
 * A gate is a gate: nothing in this layer lets a run merge over one that spoke
 * up.
 *
 * `reportOnly` in the merge policy is a *launch mode*, not a permission. In that
 * mode the check reports what it would have decided and never allows a merge
 * (`docs/auto-merge.md`), so the report-only rule lives in the command
 * that turns results into an exit code, and it only ever takes a `merge` away.
 * These tests hold the other half: there is no option that hands a `merge` back.
 */
describe("deriveCheckVerdict — a gate cannot be reported through", () => {
  /** A failing `pr-contents` check, i.e. a pull request touching source. */
  const failingContents = (status: "fail" | "unknown" = "fail"): CheckResult[] =>
    allPassing().map((entry) =>
      entry.category === "pr-contents"
        ? {
            ...entry,
            status,
            evidence:
              status === "fail"
                ? "unexpected file: src/server.ts"
                : "the manifest could not be read",
          }
        : entry,
    );

  it("refuses a proven package whose only failure is the contents gate", () => {
    const verdict = deriveCheckVerdict(failingContents());

    expect(verdict.verdict).toBe("proven");
    expect(verdict.decision).toBe("review");
    expect(verdict.reasons).toContain("unexpected file: src/server.ts");
  });

  it("refuses on a gate that could not answer, not only on one that failed", () => {
    const verdict = deriveCheckVerdict(failingContents("unknown"));

    expect(verdict.decision).toBe("review");
    expect(verdict.reasons).toContain("the manifest could not be read");
  });

  it("does not let the trust gate merge over a broken upgrade either", () => {
    const verdict = deriveCheckVerdict(
      allPassing().map((entry) =>
        entry.category === "trust"
          ? { ...entry, status: "fail" as const, evidence: "unsigned" }
          : entry,
      ),
    );

    expect(verdict.decision).toBe("review");
    expect(verdict.reasons).toContain("unsigned");
  });

  it("is inert on a pull request the gates accept", () => {
    const verdict = deriveCheckVerdict(allPassing());

    expect(verdict.decision).toBe("merge");
  });
});

describe("UNKNOWN_BLOCKS — every category and verdict it governs", () => {
  it("has one entry per check category", () => {
    expect(Object.keys(UNKNOWN_BLOCKS).sort()).toEqual([...ALL_CATEGORIES].sort());
  });

  it("prevents the verdicts whose claim rests on that check, and no other", () => {
    expect(UNKNOWN_BLOCKS).toMatchObject({
      compatibility: ["proven", "tested", "untested"],
      "build-test": ["proven", "tested"],
      reachability: ["proven"],
      "build-output": ["proven"],
      coverage: ["tested"],
    });
  });

  it("prevents neither verdict for the gates, which never produce a code verdict", () => {
    expect(UNKNOWN_BLOCKS.trust).toEqual([]);
    expect(UNKNOWN_BLOCKS["pr-contents"]).toEqual([]);
  });

  for (const category of CODE_CATEGORIES.filter((entry) => entry !== "coverage")) {
    it(`a ${category} unknown blocks the proven verdict`, () => {
      const verdict = deriveCheckVerdict([
        ...allPassing(),
        result("reachability", category, "unknown", { evidence: `${category} could not answer` }),
      ]);

      expect(verdict.verdict).not.toBe("proven");
    });

    it(`a ${category} unknown keeps a package only reachability vouches for from merging`, () => {
      const verdict = deriveCheckVerdict([
        result("reachability", "reachability", "pass", { evidence: "nothing reachable changed" }),
        result("api-surface", category, "unknown", { evidence: `${category} could not answer` }),
      ]);

      expect(verdict.verdict).toBe("inconclusive");
      expect(verdict.decision).toBe("review");
      expect(verdict.reasons.join(" ")).toContain(`${category} could not answer`);
    });
  }

  for (const gate of ["trust", "pr-contents"] as const) {
    it(`a ${gate} unknown leaves a proven package mergeable but reported`, () => {
      const verdict = deriveCheckVerdict([
        ...allPassing().map((entry) =>
          entry.category === gate
            ? { ...entry, status: "unknown" as const, evidence: `${gate} did not run` }
            : entry,
        ),
      ]);

      expect(verdict.verdict).toBe("proven");
      expect(verdict.decision).toBe("review");
      expect(verdict.reasons).toContain(`${gate} did not run`);
    });
  }
});

describe("deriveCheckVerdict — statuses that must not look like a pass", () => {
  for (const status of ["unknown"] as const) {
    it(`treats an empty check result set with status ${status} as inconclusive`, () => {
      expect(deriveCheckVerdict([result("coverage", "coverage", status)]).verdict).toBe(
        "inconclusive",
      );
    });
  }

  it("does not count a passing build check as reachability or coverage evidence", () => {
    const verdict = deriveCheckVerdict([
      result("build-test", "build-test", "pass"),
      result("build-output", "build-output", "pass"),
    ]);

    expect(verdict.verdict).toBe("inconclusive");
  });

  it("reports unrun code named by a check that is not coverage instead of dropping it", () => {
    const verdict = deriveCheckVerdict([
      result("reachability", "reachability", "pass"),
      result("api-surface", "compatibility", "pass", { uncovered: ["src/x.ts"] }),
    ]);

    expect(verdict).toMatchObject({ verdict: "untested", decision: "review" });
    expect(verdict.reasons.join(" ")).toContain("src/x.ts");
  });
});

describe("deriveCheckVerdict — the two proofs", () => {
  /** Results where only the four checks below decide. */
  function decide(
    reachability: CheckStatus,
    buildOutput: CheckStatus | "standalone",
    coverage: CheckStatus | "uncovered" = "unknown",
  ): CheckVerdict {
    return deriveCheckVerdict([
      result("api-surface", "compatibility", "pass"),
      result("build-test", "build-test", "pass"),
      result("reachability", "reachability", reachability),
      buildOutput === "standalone"
        ? result("build-output", "build-output", "pass", { standalone: true })
        : result("build-output", "build-output", buildOutput),
      coverage === "uncovered"
        ? result("coverage", "coverage", "pass", { uncovered: ["dep/index.js:1"] })
        : result("coverage", "coverage", coverage),
    ]);
  }

  it("does not ask the tests to run changed code the app never loads", () => {
    for (const coverage of ["unknown", "uncovered", "pass"] as const) {
      expect(decide("pass", "pass", coverage)).toMatchObject({
        verdict: "proven",
        decision: "merge",
      });
    }
  });

  it("accepts an identical, self-contained output whatever the sources can reach", () => {
    for (const reachability of ["pass", "differs", "unknown"] as const) {
      expect(decide(reachability, "standalone").verdict).toBe("proven");
    }
  });

  it("does not let reachability alone vouch for an app with a build", () => {
    // A changed build tool alters the output without the app ever loading it.
    expect(decide("pass", "differs")).toMatchObject({
      verdict: "untested",
      decision: "review",
    });
    expect(decide("pass", "unknown").decision).toBe("review");
  });

  it("never proves an app that can load the changed code", () => {
    expect(decide("differs", "pass").verdict).toBe("untested");
    expect(decide("differs", "differs").verdict).toBe("untested");
  });

  it("treats `differs` as neither a break nor a gap: the tests decide", () => {
    for (const output of ["differs", "unknown", "pass"] as const) {
      expect(decide("differs", output, "pass")).toMatchObject({
        verdict: "tested",
        decision: "merge",
      });
    }
    expect(decide("differs", "differs", "uncovered")).toMatchObject({
      verdict: "untested",
      decision: "review",
    });
  });

  it("does not merge a tested upgrade when what the app loads is unknown", () => {
    // Coverage is about code. A changed data file or binary would not show there.
    expect(decide("unknown", "differs", "pass")).toMatchObject({
      verdict: "tested",
      decision: "review",
    });
  });

  it("reports a break over any proof", () => {
    const verdict = deriveCheckVerdict([
      result("build-output", "build-output", "pass", { standalone: true }),
      result("build-test", "build-test", "fail"),
    ]);
    expect(verdict.verdict).toBe("breaking");
  });

  it("still blocks a proof on every other unknown", () => {
    const verdict = deriveCheckVerdict([
      result("build-output", "build-output", "pass", { standalone: true }),
      result("api-surface", "compatibility", "unknown"),
    ]);
    expect(verdict.verdict).toBe("inconclusive");
  });
});

describe("deriveCheckVerdict — untested", () => {
  const settled = [
    result("app-usage", "compatibility", "pass", { imported: true }),
    result("type-compile", "compatibility", "pass"),
    result("api-surface", "compatibility", "pass"),
  ];

  it("says nothing used broke when the tests could not show it", () => {
    for (const evidence of [
      result("build-test", "build-test", "unknown", { evidence: "the base already fails" }),
      result("coverage", "coverage", "unknown", { evidence: "no coverage was recorded" }),
    ]) {
      const verdict = deriveCheckVerdict([...settled, evidence], { allowUncoveredMerge: true });
      expect(verdict).toMatchObject({ verdict: "untested", decision: "review" });
      expect(verdict.reasons[0]).toBe(evidence.evidence);
      expect(checkExitCode(verdict)).toBe(3);
    }
  });

  it("needs an answer about the API only of a package the project imports", () => {
    const verdictFor = (imported: boolean | undefined, status: CheckStatus = "pass") =>
      deriveCheckVerdict([
        result("app-usage", "compatibility", status, imported === undefined ? {} : { imported }),
        result("api-surface", "compatibility", "unknown", { evidence: "not readable" }),
        result("type-compile", "compatibility", "unknown"),
      ]);

    expect(verdictFor(false).verdict).toBe("untested");
    expect(verdictFor(false).reasons).toContain("not readable");
    expect(verdictFor(true).verdict).toBe("inconclusive");
    expect(verdictFor(undefined).verdict).toBe("inconclusive");
    // Without an answer about the imports, "not imported" is not known either.
    expect(verdictFor(false, "unknown").verdict).toBe("inconclusive");
  });

  it("keeps the question open when something may use what broke", () => {
    const verdictFor = (usage: Partial<CheckResult>, api: Partial<CheckResult>) =>
      deriveCheckVerdict([
        result("app-usage", "compatibility", "pass", { imported: false, ...usage }),
        result("api-surface", "compatibility", "unknown", api),
      ]).verdict;

    expect(verdictFor({}, {})).toBe("untested");
    expect(verdictFor({}, { knownBreak: true })).toBe("inconclusive");
    expect(verdictFor({ named: "a script in package.json runs `tool`" }, {})).toBe("inconclusive");
  });

  it("does not call an upgrade tested when its API could not be read", () => {
    const verdict = deriveCheckVerdict([
      result("app-usage", "compatibility", "pass", { imported: false }),
      result("api-surface", "compatibility", "unknown"),
      result("build-test", "build-test", "pass"),
      result("coverage", "coverage", "pass"),
    ]);
    expect(verdict).toMatchObject({ verdict: "untested", decision: "review" });
  });

  it("does not call an upgrade tested when there was no changed code to run", () => {
    const verdictFor = (entries: CoverageReport["entries"]) =>
      deriveCheckVerdict([
        ...settled,
        result("build-test", "build-test", "pass"),
        result("coverage", "coverage", "pass", {
          coverage: {
            entries,
            run: entries.length,
            notRun: 0,
            unknown: 0,
            reachabilityNarrowed: false,
            dumps: 1,
          },
        }),
      ]);
    expect(verdictFor([])).toMatchObject({ verdict: "untested", decision: "review" });
    expect(verdictFor([{} as CoverageReport["entries"][number]]).verdict).toBe("tested");
  });

  it("is still breaking when a check of a package nobody imports fails", () => {
    const verdict = deriveCheckVerdict([
      result("app-usage", "compatibility", "pass", { imported: false }),
      result("type-compile", "compatibility", "fail"),
    ]);
    expect(verdict.verdict).toBe("breaking");
  });
});

describe("derivePullRequestVerdict", () => {
  function verdictFor(verdict: UpgradeVerdict, decision: "merge" | "review"): CheckVerdict {
    return { verdict, decision, reasons: [`${verdict} ${decision}`] };
  }

  it("is inconclusive when there are no packages", () => {
    const verdict = derivePullRequestVerdict([]);

    expect(verdict.verdict).toBe("inconclusive");
    expect(verdict.decision).toBe("review");
    expect(checkExitCode(verdict)).toBe(2);
  });

  it("takes the worst verdict among the packages", () => {
    const verdict = derivePullRequestVerdict([
      verdictFor("tested", "merge"),
      verdictFor("proven", "merge"),
      verdictFor("breaking", "review"),
    ]);

    expect(verdict.verdict).toBe("breaking");
  });

  it("takes the review decision when any package needs a review", () => {
    const verdict = derivePullRequestVerdict([
      verdictFor("tested", "merge"),
      verdictFor("proven", "review"),
    ]);

    // The verdict names the package that needs attention, not the best one.
    expect(verdict.verdict).toBe("tested");
    expect(verdict.decision).toBe("review");
  });

  it("merges when every package merges", () => {
    const verdict = derivePullRequestVerdict([
      verdictFor("tested", "merge"),
      verdictFor("tested", "merge"),
    ]);

    expect(verdict.verdict).toBe("tested");
    expect(verdict.decision).toBe("merge");
    expect(checkExitCode(verdict)).toBe(0);
  });

  it("ranks inconclusive worse than tested and better than breaking", () => {
    const worst = (first: UpgradeVerdict, second: UpgradeVerdict): UpgradeVerdict => {
      const { verdict } = derivePullRequestVerdict([
        verdictFor(first, "merge"),
        verdictFor(second, "merge"),
      ]);
      return verdict;
    };

    expect(worst("tested", "inconclusive")).toBe("inconclusive");
    expect(worst("inconclusive", "proven")).toBe("inconclusive");
    expect(worst("breaking", "inconclusive")).toBe("breaking");
  });

  it("merges the reasons of every package without repeating them", () => {
    const verdict = derivePullRequestVerdict([
      { verdict: "proven", decision: "merge", reasons: ["shared", "first"] },
      { verdict: "proven", decision: "merge", reasons: ["shared", "second"] },
    ]);

    expect(verdict.reasons).toEqual(["shared", "first", "second"]);
  });
});

describe("checkExitCode", () => {
  it("maps the verdict table to the exit codes", () => {
    expect(checkExitCode({ verdict: "proven", decision: "merge", reasons: [] })).toBe(0);
    expect(checkExitCode({ verdict: "tested", decision: "merge", reasons: [] })).toBe(0);
    expect(checkExitCode({ verdict: "breaking", decision: "review", reasons: [] })).toBe(1);
    expect(checkExitCode({ verdict: "inconclusive", decision: "review", reasons: [] })).toBe(2);
    expect(checkExitCode({ verdict: "tested", decision: "review", reasons: [] })).toBe(3);
  });

  it("never gives a merge decision a non-zero code", () => {
    for (const verdict of ["proven", "tested", "breaking", "inconclusive"] as const) {
      expect(checkExitCode({ verdict, decision: "merge", reasons: [] })).toBe(0);
    }
  });
});
