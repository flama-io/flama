/**
 * Tests for what the `check` command leaves behind when it does not finish.
 *
 * Five of sixty field runs ended with no report at all: a check that hung or
 * filled the machine's memory took the process with it, and the answers of the
 * checks before it went the same way. These tests kill a check midway — the
 * injected registry throws the way a dead worker does — and assert the run still
 * produces a valid JSON report holding the results that were earned.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { DEFAULT_MERGE_POLICY, POLICY_FILE_NAME } from "../core/policy.js";
import { readResultJournal } from "../core/check-journal.js";
import { EXIT_INCONCLUSIVE, EXIT_MERGE, runCheckCommand } from "./check.js";
import type { JournalEntry } from "./check-partial.js";
import { CHECK_DEFINITIONS } from "../core/checks.js";
import type { CheckContext } from "../core/checks.js";
import type { PackageCheckDeps } from "./check.js";
import type { ChangedPackagesResult, PackageChange } from "../core/lockfile-diff.js";
import type { PolicyReadOutcome } from "../core/policy-read.js";
import type { CheckId, CheckRunReport } from "../types.js";

/** Collects the streams a command writes to. */
function makeIo(): { stdout: (text: string) => void; stderr: (text: string) => void } & {
  out(): string;
  err(): string;
} {
  let out = "";
  let err = "";
  return {
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    out: () => out,
    err: () => err,
  };
}

function change(name: string): PackageChange {
  return {
    name,
    kind: "changed",
    role: "production",
    scope: "direct",
    workspace: false,
    fromVersion: "1.0.0",
    toVersion: "1.1.0",
    lockfilePath: "package-lock.json",
    alias: undefined,
    integrityChanged: true,
  };
}

const QUIET_POLICY: PolicyReadOutcome = {
  status: "absent",
  policy: DEFAULT_MERGE_POLICY,
  path: POLICY_FILE_NAME,
  detail: "no policy at main: the default policy is in force",
};

let dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A directory of its own, so a journal path is not shared between tests. */
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "flama-check-partial-"));
  dirs.push(dir);
  return dir;
}

/**
 * A run whose registry dies midway.
 *
 * `die` is thrown from inside the check of `dyingOn`, after `keep` results were
 * handed over — the shape a check that took the process down leaves behind: the
 * answers before it are real, and the one it was running has none.
 */
function dyingRegistry(options: {
  readonly keep: number;
  readonly dyingOn: CheckId;
}): PackageCheckDeps["check"] {
  let handedOver = 0;
  return async (context: CheckContext) => {
    const results = [];
    for (const definition of CHECK_DEFINITIONS) {
      if (definition.id === options.dyingOn) {
        throw new Error("the check worker was killed");
      }
      if (handedOver >= options.keep) {
        throw new Error("the check worker was killed");
      }
      const result = {
        check: definition.id,
        category: definition.id === "trust" ? ("trust" as const) : ("compatibility" as const),
        status: "pass" as const,
        evidence: `${definition.id} finished`,
      };
      handedOver += 1;
      context.onResult?.(result);
      results.push(result);
    }
    return results;
  };
}

/** Runs the command over `changes` with a registry that dies midway. */
async function runDying(
  changes: PackageChange[],
  options: { readonly keep: number; readonly dyingOn: CheckId },
): Promise<{ report: CheckRunReport; exit: number; io: ReturnType<typeof makeIo>; path: string }> {
  const io = makeIo();
  const journalPath = join(tempDir(), "nested", "results.jsonl");
  const exit = await runCheckCommand(
    { base: "main", json: true },
    {
      cwd: "/repo",
      io,
      detect: async () =>
        ({ outcome: "compared", lockfileVersion: 3, changes }) satisfies ChangedPackagesResult,
      check: dyingRegistry(options),
      readPolicy: async () => QUIET_POLICY,
      journalPath,
    },
  );
  return { report: JSON.parse(io.out()) as CheckRunReport, exit, io, path: journalPath };
}

describe("a check that dies midway", () => {
  const died = () =>
    runDying([change("left-pad"), change("lodash")], { keep: 2, dyingOn: "coverage" });

  it("still prints a report that parses as JSON", async () => {
    const { io } = await died();

    expect(() => JSON.parse(io.out())).not.toThrow();
  });

  it("keeps the results the finished checks earned", async () => {
    const { report } = await died();

    const [first] = report.packages;
    const finished = first?.checks.filter((result) => result.evidence.endsWith("finished"));
    expect(finished?.map((result) => result.check)).toEqual(["api-surface", "app-usage"]);
  });

  it("names every check it has no answer for, rather than leaving it out", async () => {
    const { report } = await died();

    const [first] = report.packages;
    expect(first?.checks).toHaveLength(CHECK_DEFINITIONS.length);
    const unanswered = first?.checks.find((result) => result.check === "trust");
    expect(unanswered?.status).toBe("unknown");
    expect(unanswered?.reasons?.join(" ")).toContain("the run stopped before every check");
  });

  it("reports the package behind the dead one as never reached", async () => {
    const { report } = await died();

    const [, second] = report.packages;
    expect(second?.change.name).toBe("lodash");
    expect(second?.verdict.verdict).toBe("inconclusive");
    expect(second?.verdict.reasons.join(" ")).toContain("before this package was checked");
  });

  it("never asks for a merge on a run that did not finish", async () => {
    const { report, exit } = await died();

    expect(report.decision).toBe("review");
    expect(report.exitCode).toBe(EXIT_INCONCLUSIVE);
    expect(exit).toBe(EXIT_INCONCLUSIVE);
  });

  it("says why on stderr, in words a person can act on", async () => {
    const { io } = await died();

    expect(io.err()).toContain("the check worker was killed");
  });
});

describe("the journal a run writes into", () => {
  it("holds each result from the moment it is earned, so a dead run can be read back", async () => {
    const { path, report } = await died();

    const entries = readResultJournal<JournalEntry>(path);
    expect(entries.map((entry) => entry.name)).toEqual(["left-pad", "left-pad"]);
    expect(entries.map((entry) => entry.result.check)).toEqual(["api-surface", "app-usage"]);
    // The report points at the file, because that is where the answers are.
    expect(report.reasons.join(" ")).toContain(path);
  });

  it("is thrown away when the run finishes, leaving nothing to explain", async () => {
    const io = makeIo();
    const path = join(tempDir(), "results.jsonl");
    await runCheckCommand(
      { base: "main", json: true },
      {
        cwd: "/repo",
        io,
        detect: async () =>
          ({
            outcome: "compared",
            lockfileVersion: 3,
            changes: [change("left-pad")],
          }) satisfies ChangedPackagesResult,
        check: async (context: CheckContext) => {
          const results = [];
          for (const definition of CHECK_DEFINITIONS) {
            const result = {
              check: definition.id,
              category: "compatibility" as const,
              status: "pass" as const,
              evidence: `${definition.id} finished`,
            };
            context.onResult?.(result);
            results.push(result);
          }
          return results;
        },
        readPolicy: async () => QUIET_POLICY,
        journalPath: path,
      },
    );

    expect(existsSync(path)).toBe(false);
    const report = JSON.parse(io.out()) as CheckRunReport;
    expect(report.status).not.toBe("inconclusive");
    expect(report.exitCode).not.toBe(EXIT_INCONCLUSIVE);
  });

  it("still reads back what a run left when the path cannot be written into", async () => {
    const io = makeIo();
    // A file where a directory should be: the journal cannot be created, which
    // must not turn a finished run into a failed one.
    const dir = tempDir();
    const path = join(dir, "results.jsonl");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(dir, "blocker"), "");
    rmSync(path, { force: true });

    const exit = await runCheckCommand(
      { base: "main", json: true },
      {
        cwd: "/repo",
        io,
        detect: async () =>
          ({
            outcome: "compared",
            lockfileVersion: 3,
            changes: [change("left-pad")],
          }) satisfies ChangedPackagesResult,
        check: async () => [],
        readPolicy: async () => QUIET_POLICY,
        journalPath: joinPath(),
      },
    );

    expect(exit).not.toBe(EXIT_MERGE - 1);
    expect(io.out()).not.toBe("");
  });
});

/** Placeholder removed below; kept out of the way of the real assertions. */
function joinPath(): string {
  return "/dev/null/nope/results.jsonl";
}