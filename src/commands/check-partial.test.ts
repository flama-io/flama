/**
 * Tests for the report a run that did not finish still produces.
 *
 * A run that died partway has to leave a valid report behind rather than nothing,
 * and that report has to be honest about what it does not know. These tests cover
 * the shape of it: the answers that did arrive are kept, everything else is
 * `unknown` with a reason, and no decision is made on a partial picture.
 */

import { describe, expect, it } from "vitest";

import { CHECK_DEFINITIONS } from "../core/checks.js";
import { renderCheckJson } from "../output/json.js";
import {
  buildPartialReport,
  partialPackage,
  unfinishedFromJournal,
  withUnanswered,
  NEVER_REACHED,
} from "./check-partial.js";
import { EXIT_INCONCLUSIVE, EXIT_MERGE } from "./exit-codes.js";
import type { JournalEntry } from "./check-partial.js";
import type { PackageChange } from "../core/lockfile-diff.js";
import type { CheckId, CheckResult, CheckStatus } from "../types.js";

/** One changed package, in the root lockfile unless another is named. */
function change(name: string, lockfilePath = "package-lock.json"): PackageChange {
  return {
    name,
    kind: "changed",
    role: "production",
    scope: "direct",
    workspace: false,
    fromVersion: "1.0.0",
    toVersion: "1.1.0",
    lockfilePath,
    alias: undefined,
    integrityChanged: true,
  };
}

/** An answer a check that finished gave. */
function answer(check: CheckId, status: CheckStatus): CheckResult {
  return { check, category: "compatibility", status, evidence: `${check} ${status}` };
}

const REASON = "the run was interrupted";

describe("filling in the checks that never answered", () => {
  it("names every check in the registry, in the registry's order", () => {
    const results = withUnanswered([], REASON);

    expect(results.map((entry) => entry.check)).toEqual(
      CHECK_DEFINITIONS.map((definition) => definition.id),
    );
  });

  it("keeps the answers that arrived and says so for the rest", () => {
    const results = withUnanswered([answer("api-surface", "pass")], REASON);

    expect(results).toContainEqual(answer("api-surface", "pass"));
    const rest = results.find((entry) => entry.check === "install-scripts");
    expect(rest?.status).toBe("unknown");
    expect(rest?.reasons).toEqual([REASON]);
    expect(rest?.evidence).toContain("not checked");
  });

  it("keeps a partial answer exactly as the check gave it", () => {
    const partial: CheckResult = {
      check: "reachability",
      category: "reachability",
      status: "unknown",
      evidence: "not checked: the comparison timed out",
      reasons: ["the comparison timed out"],
      overrun: "timeout",
    };

    expect(
      withUnanswered([partial], REASON).find((entry) => entry.check === "reachability"),
    ).toEqual(partial);
  });

  it("counts the checks it had to guess at", () => {
    const results = withUnanswered([answer("api-surface", "pass")], REASON);
    const unknown = results.filter((entry) => entry.status === "unknown");
    expect(unknown).toHaveLength(CHECK_DEFINITIONS.length - 1);
  });
});

describe("turning a journal back into unfinished packages", () => {
  it("gives every package its own results, in the order the run planned", () => {
    const entries: JournalEntry[] = [
      {
        name: "lodash",
        change: change("lodash"),
        result: answer("api-surface", "pass"),
      },
    ];

    const unfinished = unfinishedFromJournal({
      entries,
      changes: [change("lodash"), change("left-pad")],
      reason: REASON,
    });

    expect(unfinished.map((entry) => entry.change.name)).toEqual(["lodash", "left-pad"]);
    expect(unfinished[0]?.recorded.map((entry) => entry.check)).toEqual(["api-surface"]);
    // A package the run never reached is not the same as one it started.
    expect(unfinished[1]?.recorded).toEqual([]);
    expect(unfinished[1]?.reason).toBe(NEVER_REACHED);
  });

  it("keeps the same package in two lockfiles apart", () => {
    const root = change("left-pad");
    const nested = change("left-pad", "node_modules/left-pad/package-lock.json");
    const entries: JournalEntry[] = [
      { name: "left-pad", change: nested, result: answer("api-surface", "pass") },
    ];

    const unfinished = unfinishedFromJournal({ entries, changes: [root, nested], reason: REASON });

    // Keying on the name alone would collapse the two copies into one package and
    // lose whichever answers belonged to the other.
    expect(unfinished).toHaveLength(2);
    expect(unfinished.map((entry) => entry.change.lockfilePath)).toEqual([
      "node_modules/left-pad/package-lock.json",
      "package-lock.json",
    ]);
    expect(unfinished[0]?.recorded.map((entry) => entry.check)).toEqual(["api-surface"]);
    expect(unfinished[1]?.reason).toBe(NEVER_REACHED);
  });

  it("ignores journal entries for packages that are no longer changed", () => {
    const entries: JournalEntry[] = [
      { name: "gone", change: change("gone"), result: answer("api-surface", "pass") },
    ];

    const unfinished = unfinishedFromJournal({ entries, changes: [], reason: REASON });
    expect(unfinished).toEqual([]);
  });
});

describe("the report a partial run leaves behind", () => {
  const built = buildPartialReport({
    ecosystem: "npm",
    baseRef: "main",
    finished: [
      partialPackage({
        change: change("left-pad"),
        recorded: [answer("api-surface", "pass"), answer("install-scripts", "fail")],
      }),
    ],
    unfinished: [{ change: change("lodash"), recorded: [], reason: REASON }],
    reason: REASON,
  });

  it("is a complete report, not a fragment", () => {
    expect(built.status).toBe("inconclusive");
    expect(built.packages).toHaveLength(2);
    expect(built.verdict).not.toBeNull();
    expect(built.exitCode).toBe(EXIT_INCONCLUSIVE);
  });

  it("serialises to valid JSON, which is the whole point", () => {
    const parsed = JSON.parse(renderCheckJson(built)) as {
      packages: Array<{ checks: CheckResult[] }>;
    };
    expect(parsed.packages[0]?.checks.map((entry) => entry.check)).toContain("api-surface");
  });

  it("never asks for a merge on a run that did not finish", () => {
    expect(built.decision).toBe("review");
    expect(built.exitCode).not.toBe(EXIT_MERGE);
    expect(built.reasons.join(" ")).toContain(REASON);
  });

  it("keeps the answers that did arrive and says what is missing", () => {
    const [leftPad, lodash] = built.packages;
    expect(leftPad?.checks.find((entry) => entry.check === "install-scripts")?.status).toBe("fail");
    expect(leftPad?.checks.filter((entry) => entry.status === "unknown")).toHaveLength(
      CHECK_DEFINITIONS.length - 2,
    );
    expect(lodash?.verdict.verdict).toBe("inconclusive");
    expect(lodash?.verdict.reasons.join(" ")).toContain(REASON);
  });

  it("says where the results that did arrive are written", () => {
    const withJournal = buildPartialReport({
      ecosystem: "npm",
      baseRef: "main",
      finished: [],
      unfinished: [],
      reason: REASON,
      journalPath: "/tmp/flama-check-abc/results.jsonl",
    });

    expect(withJournal.reasons.join(" ")).toContain("/tmp/flama-check-abc/results.jsonl");
  });
});
