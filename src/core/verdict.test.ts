import { describe, expect, it } from "vitest";

import type { CheckResult, CheckVerdict, PackageCheckReport } from "../types.js";
import {
  checkExitCode,
  deriveCheckVerdict,
  derivePullRequestVerdict,
  isFlama,
  isOpenQuestion,
  withReview,
} from "./verdict.js";

const result = (
  check: CheckResult["check"],
  status: CheckResult["status"],
  extra: Partial<CheckResult> = {},
): CheckResult => ({
  check,
  category: check === "api-surface" || check === "app-usage" ? "compatibility" : "reachability",
  status,
  evidence: `${check} says ${status}`,
  ...extra,
});
const gate = (status: CheckResult["status"]): CheckResult =>
  result("install-scripts", status, { category: "install-scripts" });

const same = result("reachability", "pass", { sameCode: true });
const unused = result("reachability", "pass", { unused: true });
const open = result("reachability", "unknown");
const api = result("api-surface", "pass");

describe("the verdict about one package", () => {
  it.each([
    ["the same code", [same], "proven", "merge", 0],
    ["nothing used that changed", [unused, result("app-usage", "pass")], "proven", "merge", 0],
    [
      "a proof, whatever another check could not tell",
      [unused, result("app-usage", "unknown")],
      "proven",
      "merge",
      0,
    ],
    ["a proof and a failure", [unused, result("app-usage", "fail")], "breaking", "review", 1],
    ["a proof and a gate that failed", [same, gate("fail")], "proven", "review", 3],
    ["a proof and a gate that could not tell", [same, gate("unknown")], "proven", "review", 3],
    [
      "a failure and a gate that failed",
      [open, result("api-surface", "fail"), gate("fail")],
      "breaking",
      "review",
      1,
    ],
    [
      "no break found, and no proof",
      [gate("pass"), open, api, result("app-usage", "pass")],
      "inconclusive",
      "review",
      2,
    ],
    ["a pass that proves nothing", [result("reachability", "pass")], "inconclusive", "review", 2],
    [
      "a claim of proof on a check that did not pass",
      [{ ...open, sameCode: true }],
      "inconclusive",
      "review",
      2,
    ],
    ["only gates that passed", [gate("pass")], "inconclusive", "review", 2],
    ["nothing at all", [], "inconclusive", "review", 2],
  ] as const)("%s", (_name, results, verdict, decision, exitCode) => {
    const answer = deriveCheckVerdict(results);
    expect(answer).toMatchObject({ verdict, decision });
    expect(answer.reasons.length).toBeGreaterThan(0);
    expect(checkExitCode(answer)).toBe(exitCode);
  });

  it("names what broke, and what is open before what passed", () => {
    expect(deriveCheckVerdict([api, result("app-usage", "fail"), gate("fail")]).reasons).toEqual([
      "app-usage says fail",
      "install-scripts says fail",
    ]);
    expect(deriveCheckVerdict([api, open]).reasons).toEqual([
      "reachability says unknown",
      "pass api-surface: api-surface says pass",
    ]);
  });
});

describe("the verdict about a pull request", () => {
  const verdict = (
    name: CheckVerdict["verdict"],
    decision: CheckVerdict["decision"],
  ): CheckVerdict => ({ verdict: name, decision, reasons: [name] });
  const proven = verdict("proven", "merge");
  const reviewed = verdict("reviewed", "merge");
  const inconclusive = verdict("inconclusive", "review");

  it("is the worst of its packages", () => {
    expect(derivePullRequestVerdict([proven, proven])).toMatchObject(proven);
    expect(derivePullRequestVerdict([proven, reviewed])).toMatchObject({
      verdict: "reviewed",
      decision: "merge",
    });
    expect(derivePullRequestVerdict([reviewed, inconclusive, proven])).toMatchObject({
      verdict: "inconclusive",
      decision: "review",
    });
    expect(derivePullRequestVerdict([inconclusive, verdict("breaking", "review")]).verdict).toBe(
      "breaking",
    );
    expect(derivePullRequestVerdict([verdict("proven", "review"), proven]).decision).toBe("review");
  });

  it("never merges when nothing was checked", () => {
    expect(derivePullRequestVerdict([])).toMatchObject({
      verdict: "inconclusive",
      decision: "review",
    });
  });

  it("is flama only when every package is proven", () => {
    const entry = { verdict: proven } as PackageCheckReport;
    const report = {
      status: "compared",
      packages: [entry],
      verdict: "proven",
      decision: "merge",
    } as const;
    expect(isFlama(report)).toBe(true);
    expect(isFlama({ ...report, verdict: "reviewed" })).toBe(false);
    expect(isFlama({ ...report, decision: "review" })).toBe(false);
    expect(isFlama({ ...report, packages: [] })).toBe(false);
    expect(isFlama({ ...report, packages: [{ ...entry, notInstallable: "other" }] })).toBe(false);
  });
});

describe("asking a model", () => {
  const entry = (checks: readonly CheckResult[]): PackageCheckReport =>
    ({ checks, verdict: deriveCheckVerdict(checks) }) as PackageCheckReport;

  it("is for open questions only", () => {
    expect(isOpenQuestion(entry([gate("pass"), open, api]))).toBe(true);
    expect(isOpenQuestion(entry([same]))).toBe(false);
    expect(isOpenQuestion(entry([open, result("app-usage", "fail")]))).toBe(false);
    expect(isOpenQuestion(entry([open, gate("fail")]))).toBe(false);
    expect(isOpenQuestion(entry([open, gate("unknown")]))).toBe(false);
  });

  it("merges on safe and changes nothing otherwise", () => {
    const before = deriveCheckVerdict([open]);
    const review = (verdict: "safe" | "breaks" | "unsure" | "none") =>
      withReview(before, { model: "m", verdict, reasons: ["because"] });
    expect(review("safe")).toMatchObject({ verdict: "reviewed", decision: "merge" });
    for (const answer of ["breaks", "unsure", "none"] as const) {
      expect(review(answer)).toMatchObject({ verdict: "inconclusive", decision: "review" });
      expect(review(answer).reasons[0]).toContain("because");
    }
  });
});
