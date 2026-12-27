/**
 * Tests for the `flama audit` command.
 *
 * The command is read-only by construction: it never merges, never turns
 * auto-merge on and never writes to a log. These tests run it with the file
 * reads and the streams injected, so they cover the exit-code table and the
 * answer it gives without touching disk:
 *
 * - a clean trial whose bar is met says auto-merge may be turned on, exit 0;
 * - a wrong merge decision the suite does not cover blocks it, exit 1;
 * - the same wrong decision covered by `tests/real/cases.json` no longer blocks,
 *   exit 0;
 * - a log that cannot be read is exit 2 and never a met bar;
 * - a missing decision log says so and counts nothing;
 * - a bar the command has to guess is an error, not a default.
 */

import { describe, expect, it } from "vitest";

import { DEFAULT_MERGE_POLICY, POLICY_FILE_NAME } from "../core/policy.js";
import type { PolicyReadOutcome } from "../core/policy-read.js";

import {
  EXIT_AUDIT_BLOCKED,
  EXIT_AUDIT_CLEAR,
  EXIT_AUDIT_ERROR,
  runAuditCommand,
  type AuditDeps,
} from "./audit.js";

/** Paths the tests pass explicitly, so no default reaches the real tree. */
const DECISIONS = "decisions.jsonl";
const OUTCOMES = "outcomes.jsonl";
const CASES = "cases.json";

/** Collects the streams a run writes to. */
function makeIo(): AuditDeps & { out(): string; err(): string } {
  let out = "";
  let err = "";
  return {
    stdout: (line) => {
      out += `${line}\n`;
    },
    stderr: (line) => {
      err += `${line}\n`;
    },
    out: () => out,
    err: () => err,
  };
}

/** A file-map reader: a missing path is ENOENT, like the real one. */
function makeDeps(files: Record<string, string>): AuditDeps & { out(): string; err(): string } {
  const io = makeIo();
  return {
    ...io,
    cwd: "/repo",
    read: async (path: string) => {
      const text = files[path];
      if (text === undefined) {
        const error = new Error(
          `ENOENT: no such file or directory, open '${path}'`,
        ) as NodeJS.ErrnoException;
        error.code = "ENOENT";
        throw error;
      }
      return text;
    },
  };
}

/** One line of a decision log. */
function decisionLine(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    repository: "acme/app",
    pr: 100,
    security: true,
    decision: "merge",
    verdict: "tested",
    exitCode: 0,
    packages: [{ name: "express", fromVersion: "4.21.2", toVersion: "5.0.1" }],
    reportOnly: false,
    checkedAt: "2026-02-10T09:00:00.000Z",
    ...overrides,
  });
}

/** One line of an outcome log. */
function outcomeLine(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ pr: 100, outcome: "merged", ...overrides });
}

/** A file map with one good decision, its outcome, and an empty suite. */
function cleanTrial(extraOutcome = ""): Record<string, string> {
  return {
    [DECISIONS]: `${decisionLine()}\n`,
    [OUTCOMES]: `${outcomeLine()}${extraOutcome}`,
    [CASES]: "[]",
  };
}

describe("flama audit", () => {
  it("reports a met bar and exit 0 when the trial is clean", async () => {
    const deps = makeDeps(cleanTrial());
    const exit = await runAuditCommand(
      { decisions: DECISIONS, outcomes: OUTCOMES, cases: CASES, minSecurityPrs: "1" },
      deps,
    );
    expect(exit).toBe(EXIT_AUDIT_CLEAR);
    expect(deps.out()).toContain("auto-merge may be turned on");
  });

  it("blocks with exit 1 on a wrong merge decision the suite does not cover", async () => {
    const deps = makeDeps({
      ...cleanTrial(),
      [OUTCOMES]: `${outcomeLine({ outcome: "reverted" })}\n`,
    });
    const exit = await runAuditCommand(
      { decisions: DECISIONS, outcomes: OUTCOMES, cases: CASES, minSecurityPrs: "1" },
      deps,
    );
    expect(exit).toBe(EXIT_AUDIT_BLOCKED);
    expect(deps.out()).toContain("auto-merge stays off");
    expect(deps.out()).toContain("tests/real/cases.json");
  });

  it("stops blocking once a regression case covers the wrong decision", async () => {
    const deps = makeDeps({
      ...cleanTrial(),
      [OUTCOMES]: `${outcomeLine({ outcome: "reverted" })}\n`,
      [CASES]: JSON.stringify([
        { id: "express-4-5", packageName: "express", fromVersion: "4.21.2", toVersion: "5.0.1" },
      ]),
    });
    const exit = await runAuditCommand(
      { decisions: DECISIONS, outcomes: OUTCOMES, cases: CASES, minSecurityPrs: "1" },
      deps,
    );
    expect(exit).toBe(EXIT_AUDIT_CLEAR);
    expect(deps.out()).toContain("express-4-5");
    expect(deps.out()).toContain("auto-merge may be turned on");
  });

  it("never counts a review decision as wrong, however it turned out", async () => {
    const deps = makeDeps({
      [DECISIONS]: `${decisionLine({ decision: "review", exitCode: 3 })}\n`,
      [OUTCOMES]: `${outcomeLine({ outcome: "reverted" })}\n`,
      [CASES]: "[]",
    });
    const exit = await runAuditCommand(
      { decisions: DECISIONS, outcomes: OUTCOMES, cases: CASES, minSecurityPrs: "1", json: true },
      deps,
    );
    expect(exit).toBe(EXIT_AUDIT_CLEAR);
    const report = JSON.parse(deps.out()) as {
      wrong: readonly unknown[];
      counts: { reviewDecisions: number; wrong: number };
      active: boolean;
    };
    expect(report.wrong).toHaveLength(0);
    expect(report.counts.reviewDecisions).toBe(1);
    expect(report.counts.wrong).toBe(0);
    expect(report.active).toBe(false);
  });

  it("earns the bar on a report-only trial, where every line reports review", async () => {
    // The trial the documentation promises: report-only for a month, the decision
    // log full of `review` lines, and the audit still counting what the checks
    // decided. If the audit read the reported decision, this trial would compare
    // nothing and no repository could ever earn its bar.
    const deps = makeDeps({
      [DECISIONS]: `${decisionLine({ reportOnly: true, decision: "review", exitCode: 3, decisionBeforeSwitches: "merge" })}\n`,
      [OUTCOMES]: `${outcomeLine()}\n`,
      [CASES]: "[]",
    });
    const exit = await runAuditCommand(
      { decisions: DECISIONS, outcomes: OUTCOMES, cases: CASES, minSecurityPrs: "1", json: true },
      deps,
    );
    expect(exit).toBe(EXIT_AUDIT_CLEAR);
    const report = JSON.parse(deps.out()) as {
      active: boolean;
      counts: { securityMergeTrials: number; right: number; reviewDecisions: number };
      decisions: readonly { record: { decision: string; decisionBeforeSwitches?: string } }[];
    };
    expect(report.active).toBe(true);
    expect(report.counts.securityMergeTrials).toBe(1);
    expect(report.counts.right).toBe(1);
    expect(report.decisions[0]?.record.decision).toBe("review");
    expect(report.decisions[0]?.record.decisionBeforeSwitches).toBe("merge");
  });

  it("blocks a report-only trial on a merge the repository reverted", async () => {
    const deps = makeDeps({
      [DECISIONS]: `${decisionLine({ reportOnly: true, decision: "review", exitCode: 3, decisionBeforeSwitches: "merge" })}\n`,
      [OUTCOMES]: `${outcomeLine({ outcome: "reverted" })}\n`,
      [CASES]: "[]",
    });
    const exit = await runAuditCommand(
      { decisions: DECISIONS, outcomes: OUTCOMES, cases: CASES, minSecurityPrs: "1" },
      deps,
    );
    expect(exit).toBe(EXIT_AUDIT_BLOCKED);
  });

  it("exits 2 rather than reporting a met bar when a log cannot be read", async () => {
    // A file that is there and cannot be read is not a file with nothing in it:
    // reading it as "no outcomes" would compare nothing and find nothing wrong.
    const files = cleanTrial();
    const io = makeIo();
    const deps: AuditDeps = {
      ...io,
      cwd: "/repo",
      read: async (path: string) => {
        const text = files[path];
        if (path === OUTCOMES) {
          const error = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
          error.code = "EACCES";
          throw error;
        }
        if (text === undefined) {
          const error = new Error(
            `ENOENT: no such file or directory, open '${path}'`,
          ) as NodeJS.ErrnoException;
          error.code = "ENOENT";
          throw error;
        }
        return text;
      },
    };
    const exit = await runAuditCommand(
      { decisions: DECISIONS, outcomes: OUTCOMES, cases: CASES, minSecurityPrs: "1" },
      deps,
    );
    expect(exit).toBe(EXIT_AUDIT_ERROR);
    expect(io.err()).toContain("could not read");
    expect(io.out()).toBe("");
  });

  it("exits 2 and says why when a log is corrupt", async () => {
    const deps = makeDeps({ ...cleanTrial(), [DECISIONS]: "{not json\n" });
    const exit = await runAuditCommand(
      { decisions: DECISIONS, outcomes: OUTCOMES, cases: CASES },
      deps,
    );
    expect(exit).toBe(EXIT_AUDIT_ERROR);
    expect(deps.err()).toContain("decision log line 1");
  });

  it("exits 2 on a bar it has to guess", async () => {
    const deps = makeDeps(cleanTrial());
    const exit = await runAuditCommand(
      { decisions: DECISIONS, outcomes: OUTCOMES, cases: CASES, minSecurityPrs: "abc" },
      deps,
    );
    expect(exit).toBe(EXIT_AUDIT_ERROR);
    expect(deps.err()).toContain("--min-security-prs");
  });

  it("says so and counts nothing when the decision log is missing", async () => {
    const deps = makeDeps({ [OUTCOMES]: "", [CASES]: "[]" });
    const exit = await runAuditCommand(
      { decisions: DECISIONS, outcomes: OUTCOMES, cases: CASES, minSecurityPrs: "1" },
      deps,
    );
    expect(exit).toBe(EXIT_AUDIT_CLEAR);
    expect(deps.out()).toContain(`no decision log at ${DECISIONS}`);
    expect(deps.out()).not.toContain("may be turned on");
  });

  it("prints the assessment as JSON with --json", async () => {
    const deps = makeDeps(cleanTrial());
    const exit = await runAuditCommand(
      { decisions: DECISIONS, outcomes: OUTCOMES, cases: CASES, minSecurityPrs: "1", json: true },
      deps,
    );
    expect(exit).toBe(EXIT_AUDIT_CLEAR);
    const report = JSON.parse(deps.out()) as {
      active: boolean;
      counts: { right: number };
      exitCode: number;
    };
    expect(report.active).toBe(true);
    expect(report.counts.right).toBe(1);
    expect(report.exitCode).toBe(EXIT_AUDIT_CLEAR);
  });
});
describe("where the bar comes from", () => {
  /** A policy read at the base ref that states a bar the trial can clear. */
  const policyWithBar: PolicyReadOutcome = {
    status: "base-ref",
    policy: {
      ...DEFAULT_MERGE_POLICY,
      autoMerge: { enabled: true, minSecurityPrs: 1, maxWrongMergeDecisions: 0 },
    },
    path: POLICY_FILE_NAME,
  };

  it("judges on the bar the policy at --base states", async () => {
    const io = makeIo();
    const deps: AuditDeps = { ...makeDeps(cleanTrial()), ...io };
    const exit = await runAuditCommand(
      { decisions: DECISIONS, outcomes: OUTCOMES, cases: CASES, base: "origin/main" },
      { ...deps, readPolicy: async () => policyWithBar },
    );

    // No `--min-security-prs`: the bar is a line in the repository's policy, read
    // from the base branch, so a maintainer who states one for the action cannot
    // be out-voted by whoever runs the command.
    expect(exit).toBe(EXIT_AUDIT_CLEAR);
    expect(io.out()).toContain(POLICY_FILE_NAME);
  });

  it("warns that the base-branch policy was not read when no --base is given", async () => {
    const io = makeIo();
    const exit = await runAuditCommand(
      { decisions: DECISIONS, outcomes: OUTCOMES, cases: CASES, minSecurityPrs: "1" },
      { ...makeDeps(cleanTrial()), ...io },
    );

    expect(exit).toBe(EXIT_AUDIT_CLEAR);
    // The bar was met on the command line's numbers; saying so without also saying
    // whose numbers they were would read as though the repository had agreed.
    expect(io.out()).toContain("--base");
  });

  it("exits 2 when the policy at the base ref cannot be read", async () => {
    const io = makeIo();
    const exit = await runAuditCommand(
      { decisions: DECISIONS, outcomes: OUTCOMES, cases: CASES, base: "origin/main" },
      {
        ...makeDeps(cleanTrial()),
        ...io,
        readPolicy: async () => ({
          status: "invalid",
          path: POLICY_FILE_NAME,
          reasons: [`${POLICY_FILE_NAME}: "autoMerge" must hold an object`],
        }),
      },
    );

    // An audit that could not read the bar has not judged against anything.
    expect(exit).toBe(EXIT_AUDIT_ERROR);
    expect(io.err()).toContain(POLICY_FILE_NAME);
    expect(io.out()).toBe("");
  });
});
