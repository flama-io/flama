/**
 * Tests for the terminal report of `flama check`.
 *
 * The report has one job: a reader can see, per package and for the pull
 * request, what was checked, what the verdict is, what the decision is, and why.
 * The rule these tests enforce hardest is that a check which did not answer is
 * never drawn as a pass — no `✓`, no green, and the reason it stayed unknown is
 * printed next to it.
 */

import { describe, expect, it } from "vitest";

import { renderCheckReport } from "./check-reporter.js";
import { REPORT_SCHEMA_VERSION, renderCheckJson } from "./json.js";
import type { CheckId, CheckResult, CheckRunReport, PackageCheckReport } from "../types.js";
import type { PackageChange } from "../core/lockfile-diff.js";

/** One lockfile change, as the reporter shows it. */
function change(overrides: Partial<PackageChange> = {}): PackageChange {
  return {
    name: "left-pad",
    kind: "changed",
    role: "production",
    scope: "direct",
    workspace: false,
    fromVersion: "1.0.0",
    toVersion: "1.1.0",
    lockfilePath: "package-lock.json",
    alias: undefined,
    integrityChanged: true,
    ...overrides,
  };
}

/** One check result. */
function result(
  check: CheckId,
  status: CheckResult["status"],
  evidence: string,
  extra: { reasons?: string[]; uncovered?: string[] } = {},
): CheckResult {
  return {
    check,
    category: "compatibility",
    status,
    evidence,
    ...(extra.reasons === undefined ? {} : { reasons: extra.reasons }),
    ...(extra.uncovered === undefined ? {} : { uncovered: extra.uncovered }),
  };
}

/** One package block of a report. */
function entry(
  checks: CheckResult[],
  verdict: PackageCheckReport["verdict"],
  overrides: Partial<PackageCheckReport> = {},
): PackageCheckReport {
  return { change: change(), checks, verdict, ...overrides };
}

/** A verdict with the fields the reporter prints. */
function verdictOf(
  verdict: PackageCheckReport["verdict"]["verdict"],
  decision: PackageCheckReport["verdict"]["decision"],
  reasons: string[] = [],
): PackageCheckReport["verdict"] {
  return { verdict, decision, reasons };
}

/** A full run over one package. */
function report(entryValue: PackageCheckReport, verdict = entryValue.verdict): CheckRunReport {
  return {
    ecosystem: "npm",
    status: "compared",
    baseRef: "origin/main",
    packages: [entryValue],
    verdict: verdict.verdict,
    decision: verdict.decision,
    reasons: verdict.reasons,
    exitCode: verdict.decision === "merge" ? 0 : verdict.verdict === "breaking" ? 1 : 3,
  };
}

describe("renderCheckReport — one package", () => {
  it("names the ref, the package and the versions it moved between", () => {
    const output = renderCheckReport(
      report(
        entry(
          [result("api-surface", "pass", "no API breakage found in left-pad 1.0.0 -> 1.1.0")],
          verdictOf("proven", "merge"),
        ),
      ),
    );

    expect(output).toContain("1 changed package since origin/main");
    expect(output).toContain("left-pad 1.0.0 -> 1.1.0 [package-lock.json]");
  });

  it("shows a passing check with a pass marker", () => {
    const output = renderCheckReport(
      report(
        entry(
          [result("coverage", "pass", "the tests ran every changed file")],
          verdictOf("tested", "merge"),
        ),
      ),
    );

    expect(output).toContain("✓ coverage: the tests ran every changed file");
  });

  it("shows an unknown check as unknown, with the reason it stayed unknown", () => {
    const output = renderCheckReport(
      report(
        entry(
          [
            result(
              "coverage",
              "unknown",
              "not checked: the coverage check is not implemented yet",
              {
                reasons: ["this check is not implemented yet; nothing was verified"],
              },
            ),
          ],
          verdictOf("inconclusive", "review"),
        ),
      ),
    );

    expect(output).toContain("? coverage: not checked: the coverage check is not implemented yet");
    expect(output).toContain("this check is not implemented yet; nothing was verified");
    expect(output).not.toContain("✓");
  });

  it("shows a failing check as a failure", () => {
    const output = renderCheckReport(
      report(
        entry(
          [
            result(
              "api-surface",
              "fail",
              "left-pad 2.0.0 breaks 1 export the project may use (trim)",
            ),
          ],
          verdictOf("breaking", "review", ["left-pad 2.0.0 breaks 1 export"]),
        ),
      ),
    );

    expect(output).toContain("✗ api-surface");
    expect(output).toContain("trim");
    expect(output).not.toContain("✓");
  });

  it("lists the code the tests did not exercise", () => {
    const output = renderCheckReport(
      report(
        entry(
          [
            result("coverage", "pass", "the tests ran part of the changed code", {
              uncovered: ["src/legacy.ts"],
            }),
          ],
          verdictOf("tested", "review", ["not exercised by the tests: src/legacy.ts"]),
        ),
      ),
    );

    expect(output).toContain("not exercised by the tests: src/legacy.ts");
  });

  it("prints the package's verdict, decision and reasons", () => {
    const output = renderCheckReport(
      report(
        entry(
          [result("api-surface", "pass", "nothing broke")],
          verdictOf("proven", "review", [
            "the trust check did not answer: the provenance is unknown",
          ]),
        ),
      ),
    );

    expect(output).toContain("proven — review");
    expect(output).toContain("the trust check did not answer: the provenance is unknown");
    expect(output).not.toContain("proven — merge");
  });

  it("does not repeat a check's own evidence as a package reason", () => {
    const evidence = "left-pad 2.0.0 breaks 1 export the project may use";
    const output = renderCheckReport(
      report(
        entry(
          [result("api-surface", "fail", evidence)],
          verdictOf("breaking", "review", [evidence]),
        ),
      ),
    );

    // The package block prints the evidence once, next to the check. The pull
    // request's summary repeats it, because it is the reason the run needs a
    // human.
    expect(output).not.toContain(`    - ${evidence}`);
    expect(output.match(new RegExp(evidence, "g"))).toHaveLength(2);
  });

  it("prints the pull request's verdict and exit code last", () => {
    const output = renderCheckReport(
      report(entry([result("api-surface", "pass", "nothing broke")], verdictOf("proven", "merge"))),
    );

    expect(output.trimEnd().endsWith("PR verdict: proven — merge (exit 0)")).toBe(true);
  });
});

describe("renderCheckReport — this PR is flama", () => {
  const passed = [result("api-surface", "pass", "nothing broke")];
  const flama = "This PR is flama";
  const autoMerge = {
    enabled: true,
    stated: false,
    killSwitch: false,
    minSecurityPrs: undefined,
    maxWrongMergeDecisions: undefined,
  };

  it.each(["proven", "tested"] as const)("says so when a merge is %s", (verdict) => {
    const output = renderCheckReport(report(entry(passed, verdictOf(verdict, "merge"))));
    expect(output).toContain(`${flama}\n\nPR verdict: ${verdict} — merge`);
  });

  it("says so when only a switch holds the merge back", () => {
    const output = renderCheckReport({
      ...report(entry(passed, verdictOf("proven", "review"))),
      runMode: {
        reportOnly: true,
        decisionBeforeSwitches: "merge",
        cappedBy: "report-only",
        autoMerge,
      },
    });
    expect(output).toContain(flama);
  });

  it.each([
    ["a check asked for a review", verdictOf("proven", "review"), {}],
    ["the tests missed code, even if it may merge", verdictOf("untested", "merge"), {}],
    ["something broke", verdictOf("breaking", "review"), {}],
    ["Flama could not tell", verdictOf("inconclusive", "review"), {}],
    [
      "a package was not compared on this machine",
      verdictOf("proven", "merge"),
      { notInstallable: "made for another operating system" },
    ],
  ])("stays quiet when %s", (_why, verdict, extra) => {
    expect(renderCheckReport(report(entry(passed, verdict, extra)))).not.toContain(flama);
  });

  it("stays quiet when nothing was checked", () => {
    const output = renderCheckReport({
      ...report(entry(passed, verdictOf("proven", "merge"))),
      status: "no-changes",
      packages: [],
      verdict: null,
    });
    expect(output).not.toContain(flama);
  });
});

describe("renderCheckReport — a run with several packages", () => {
  it("prints one block per package and counts them in the header", () => {
    const first = entry(
      [result("api-surface", "pass", "left-pad is fine")],
      verdictOf("proven", "merge"),
    );
    const second = entry(
      [result("api-surface", "fail", "chalk 5 drops the default export")],
      verdictOf("breaking", "review", ["chalk 5 drops the default export"]),
      { change: change({ name: "chalk", fromVersion: "4.0.0", toVersion: "5.0.0" }) },
    );
    const output = renderCheckReport({
      ecosystem: "npm",
      status: "compared",
      baseRef: "main",
      packages: [first, second],
      verdict: "breaking",
      decision: "review",
      reasons: ["chalk 5 drops the default export"],
      exitCode: 1,
    });

    expect(output).toContain("2 changed packages since main");
    expect(output).toContain("left-pad 1.0.0 -> 1.1.0");
    expect(output).toContain("chalk 4.0.0 -> 5.0.0");
    expect(output).toContain("PR verdict: breaking — review (exit 1)");
  });

  it("marks a removed dependency as removed", () => {
    const output = renderCheckReport(
      report(
        entry(
          [result("api-surface", "unknown", "left-pad was removed")],
          verdictOf("inconclusive", "review"),
          { change: change({ kind: "removed", fromVersion: "1.0.0", toVersion: undefined }) },
        ),
      ),
    );

    expect(output).toContain("left-pad 1.0.0 -> absent (removed)");
  });
});

describe("renderCheckReport — a run with nothing to check", () => {
  it("says there are no changes and claims no verdict", () => {
    const output = renderCheckReport({
      ecosystem: "npm",
      status: "no-changes",
      baseRef: "main",
      packages: [],
      verdict: null,
      decision: "merge",
      reasons: ["no dependency changed since main"],
      exitCode: 0,
    });

    expect(output).toContain("No dependency changes since main.");
    expect(output).toContain("nothing to check — merge");
    expect(output).not.toContain("✓");
    expect(output).not.toContain("PR verdict");
  });
});

describe("renderCheckJson", () => {
  it("emits the report as JSON a machine can read", () => {
    const run = report(
      entry(
        [result("api-surface", "unknown", "the registry did not answer")],
        verdictOf("inconclusive", "review", ["the registry did not answer"]),
      ),
    );
    const json = renderCheckJson(run);

    expect(JSON.parse(json)).toEqual({ schemaVersion: REPORT_SCHEMA_VERSION, ...run });
    expect(json.endsWith("\n")).toBe(true);
  });

  it("keeps the exit code in the JSON, so a caller need not read the report", () => {
    const json = JSON.parse(
      renderCheckJson({
        ecosystem: "npm",
        status: "compared",
        baseRef: "main",
        packages: [entry([result("api-surface", "pass", "fine")], verdictOf("proven", "merge"))],
        verdict: "proven",
        decision: "merge",
        reasons: [],
        exitCode: 0,
      }),
    ) as CheckRunReport;

    expect(json.exitCode).toBe(0);
    expect(json.packages[0]?.checks[0]?.status).toBe("pass");
  });
});
