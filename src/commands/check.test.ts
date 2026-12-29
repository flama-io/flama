/**
 * Tests for the `check` command: stdout, stderr and exit code.
 *
 * These run the real command with the diff and the checks injected, so every
 * exit code of the verdict table is exercised without git, a registry or the
 * network. The wiring to the real detection and registry is covered separately
 * by `cli-integration.test.ts` and the git-backed lockfile-diff tests.
 *
 * Acceptance criteria covered here:
 * - `--base <ref>` drives the comparison and the report names the ref;
 * - the verdict, the decision and the reasons appear per package and for the
 *   pull request, in the terminal report and in `--json`;
 * - exit `0` merge, `1` breaking, `2` inconclusive or a failed run, `3` other
 *   review;
 * - no dependency changes is a clear message and exit `0`;
 * - data goes to stdout, progress to stderr.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ALLOW_UNCOVERED_MERGE_ENV } from "../core/env.js";
import { DEFAULT_MERGE_POLICY, POLICY_FILE_NAME } from "../core/policy.js";
import { main } from "../cli.js";
import { parseDecisionLog } from "../core/log-parse.js";

import {
  EXIT_BREAKING,
  EXIT_INCONCLUSIVE,
  EXIT_MERGE,
  EXIT_REVIEW,
  runCheckCommand,
  type CheckDeps,
  type CheckIo,
} from "./check.js";
import type { CheckContext } from "../core/checks.js";
import type { PolicyReadOutcome } from "../core/policy-read.js";
import type { PrContentsReport } from "../core/check-pr-contents.js";
import type { ChangedPackagesResult, PackageChange } from "../core/lockfile-diff.js";
import type { CheckCategory, CheckId, CheckRunReport, CheckStatus } from "../types.js";

/** Collects the streams a command writes to. */
function makeIo(): CheckIo & { out(): string; err(): string } {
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

/** One lockfile change. */
function change(name: string, overrides: Partial<PackageChange> = {}): PackageChange {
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
    ...overrides,
  };
}

/** A check result, in the shape the registry returns. */
function result(
  check: CheckId,
  category: CheckCategory,
  status: CheckStatus,
  extra: { evidence?: string; reasons?: string[]; uncovered?: string[] } = {},
): ReturnType<typeof contentsResult> {
  return contentsResult(check, category, status, extra);
}

/** The same result, named separately so the contents stub below stays typed. */
function contentsResult(
  check: CheckId,
  category: CheckCategory,
  status: CheckStatus,
  extra: { evidence?: string; reasons?: string[]; uncovered?: string[] } = {},
) {
  return {
    check,
    category,
    status,
    evidence: extra.evidence ?? `${check} ${status}`,
    ...(extra.reasons === undefined ? {} : { reasons: extra.reasons }),
    ...(extra.uncovered === undefined ? {} : { uncovered: extra.uncovered }),
  };
}

/** What a run sees when the repository states no policy and only lockfiles changed. */
const QUIET_POLICY: PolicyReadOutcome = {
  status: "absent",
  policy: DEFAULT_MERGE_POLICY,
  path: POLICY_FILE_NAME,
  detail: `no ${POLICY_FILE_NAME} at main: the default policy is in force`,
};

const IN_POLICY_CONTENTS = {
  result: result("pr-contents", "pr-contents", "pass", {
    evidence: "the pull request changes only package-lock.json",
  }),
  changedFiles: ["package-lock.json"],
};

/** The seven answers a fully checked package would give. */
function allPass(extra: Partial<Record<CheckId, ReturnType<typeof result>>> = {}) {
  const answers: Parameters<typeof result>[] = [
    ["api-surface", "compatibility", "pass", { evidence: "no API breakage found in left-pad" }],
    ["build-test", "build-test", "pass", { evidence: "the build and the tests pass" }],
    [
      "reachability",
      "reachability",
      "pass",
      { evidence: "the app loads none of the changed code" },
    ],
    ["build-output", "build-output", "pass", { evidence: "the build is unchanged" }],
    ["coverage", "coverage", "pass", { evidence: "the tests ran every changed file" }],
    ["trust", "trust", "pass", { evidence: "provenance verified" }],
    ["pr-contents", "pr-contents", "pass", { evidence: "only dependency files changed" }],
  ];
  const built = answers.map((args) => result(...(args as [CheckId, CheckCategory, CheckStatus])));
  return built.map((entry) => extra[entry.check] ?? entry);
}

/** The answers of a package the app does load: its tests have to decide. */
function reachable(extra: Parameters<typeof allPass>[0] = {}) {
  return allPass({
    reachability: result("reachability", "reachability", "differs", {
      evidence: "the app can load the changed code",
    }),
    ...extra,
  });
}

/** Dependencies whose detection reports the given changes. */
function deps(
  changes: PackageChange[],
  answers: (context: CheckContext) => ReturnType<typeof result>[],
  io = makeIo(),
  extra: Partial<CheckDeps> = {},
): CheckDeps & { io: CheckIo & { out(): string; err(): string } } {
  const injected: CheckDeps = {
    cwd: "/repo",
    io,
    detect: async () =>
      ({ outcome: "compared", lockfileVersion: 3, changes }) satisfies ChangedPackagesResult,
    check: async () => answers({} as CheckContext),
    // The real policy reader wants git; these tests are about the command, so
    // both git-backed readers are injected and the interesting cases override
    // them with `extra`.
    readPolicy: async () => QUIET_POLICY,
    checkContents: async () => IN_POLICY_CONTENTS,
    ...extra,
  };
  // The streams are the tracking ones unless `extra` replaced them.
  return injected as CheckDeps & { io: CheckIo & { out(): string; err(): string } };
}

afterEach(() => {
  delete process.env[ALLOW_UNCOVERED_MERGE_ENV];
});

describe("no dependency changes", () => {
  it("exits 0 and says so, with nothing claimed as checked", async () => {
    const io = makeIo();
    const exitCode = await runCheckCommand(
      { base: "main" },
      deps([], () => [], io),
    );

    expect(exitCode).toBe(EXIT_MERGE);
    expect(io.out()).toContain("No dependency changes since main.");
    expect(io.out()).toContain("nothing to check — merge");
    expect(io.out()).not.toMatch(/pass/);
    // The only thing on stderr is which policy the run applied: a run that
    // silently used the defaults would not say so.
    expect(io.err()).toContain("the default policy is in force");
  });

  it("reports the same in JSON", async () => {
    const io = makeIo();
    await runCheckCommand(
      { base: "main", json: true },
      deps([], () => [], io),
    );

    const json = JSON.parse(io.out()) as CheckRunReport;
    expect(json.status).toBe("no-changes");
    expect(json.verdict).toBeNull();
    expect(json.decision).toBe("merge");
    expect(json.exitCode).toBe(EXIT_MERGE);
    expect(json.packages).toEqual([]);
  });
});

describe("development dependencies", () => {
  const eslint = change("eslint", { role: "development", developmentOnly: true });
  /** Fails the test when a check runs on anything but `left-pad`. */
  const onlyLeftPad: CheckDeps["check"] = async (context) => {
    expect(context.change.name).toBe("left-pad");
    return allPass();
  };

  it("are named as not checked and do not hold back the merge", async () => {
    const io = makeIo();
    const exitCode = await runCheckCommand(
      { base: "main" },
      deps([eslint], () => [], io, { check: onlyLeftPad }),
    );
    expect(exitCode).toBe(EXIT_MERGE);
    expect(io.out()).toContain("not checked, development only: eslint");
    expect(io.out()).toContain("not checked — merge");
    expect(io.out()).not.toMatch(/proven|tested|No dependency changes|This PR is flama/);
  });

  it("have no part in the verdict about the other packages", async () => {
    const io = makeIo();
    const exitCode = await runCheckCommand(
      { base: "main", json: true },
      deps([eslint, change("left-pad")], () => [], io, { check: onlyLeftPad }),
    );
    const json = JSON.parse(io.out()) as CheckRunReport;
    expect(exitCode).toBe(EXIT_MERGE);
    expect(json).toMatchObject({ status: "compared", verdict: "proven" });
    expect(json.packages.map((entry) => entry.change.name)).toEqual(["left-pad"]);
    expect(json.notChecked?.map((entry) => entry.name)).toEqual(["eslint"]);
  });

  it("are named in the report of a run that broke off", async () => {
    const io = makeIo();
    await runCheckCommand(
      { base: "main", json: true },
      deps([eslint, change("left-pad")], () => [], io, {
        check: async () => Promise.reject(new Error("out of memory")),
      }),
    );
    const json = JSON.parse(io.out()) as CheckRunReport;
    expect(json.exitCode).toBe(EXIT_INCONCLUSIVE);
    expect(json.notChecked?.map((entry) => entry.name)).toEqual(["eslint"]);
  });

  it("do not merge a pull request that also changes other files", async () => {
    const io = makeIo();
    const exitCode = await runCheckCommand(
      { base: "main" },
      deps([eslint], () => [], io, {
        checkContents: async () => ({
          result: result("pr-contents", "pr-contents", "fail", { reasons: ["src/a.ts changed"] }),
          changedFiles: ["src/a.ts"],
        }),
      }),
    );
    expect(exitCode).toBe(EXIT_REVIEW);
    expect(io.out()).toContain("src/a.ts changed");
  });
});

describe("packages made for another machine", () => {
  const here = change("left-pad", { lockfilePath: "node_modules/left-pad" });
  const native = change("@native/other", { lockfilePath: "node_modules/@native/other" });
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(joinPath(tmpdir(), "flama-check-machine-"));
    writeFileSync(
      joinPath(cwd, "package-lock.json"),
      JSON.stringify({
        packages: { [native.lockfilePath]: { optional: true, os: [`!${process.platform}`] } },
      }),
    );
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  /** Runs the command, answering only the checks each package is asked for. */
  async function run(changes: PackageChange[], answers = allPass()) {
    const io = makeIo();
    const asked = new Map<string, string[]>();
    const check: CheckDeps["check"] = async (context, _overrides, only) => {
      const wanted = answers.filter((entry) => only?.({ id: entry.check }) ?? true);
      asked.set(
        context.change.name,
        wanted.map((entry) => entry.check),
      );
      return Promise.resolve(wanted);
    };
    const exitCode = await runCheckCommand(
      { base: "main" },
      deps(changes, () => [], io, { cwd, check }),
    );
    return { exitCode, asked, out: io.out() };
  }

  it("checks only their origin, says so, and decides on the others", async () => {
    const { exitCode, asked, out } = await run([here, native]);
    expect(asked.get("@native/other")).toEqual(["trust", "pr-contents"]);
    expect(asked.get("left-pad")).toHaveLength(7);
    expect(exitCode).toBe(EXIT_MERGE);
    expect(out).toContain("not compared on this machine");
    expect(out).toContain("made for another operating system or processor: @native/other");
  });

  it("asks for a review when their origin is in doubt", async () => {
    const doubt = allPass({ trust: result("trust", "trust", "fail", { evidence: "too new" }) });
    const { exitCode, out } = await run([native, here], doubt);
    expect(exitCode).not.toBe(EXIT_MERGE);
    expect(out).toContain("too new");
  });

  it("never passes a pull request in which nothing was compared", async () => {
    expect((await run([native])).exitCode).toBe(EXIT_INCONCLUSIVE);
  });
});

describe("a comparison that could not be made", () => {
  it("exits 2 and reports the blocker instead of guessing", async () => {
    const io = makeIo();
    const exitCode = await runCheckCommand(
      { base: "origin/main" },
      {
        ...deps([], () => [], io),
        detect: async () => ({
          outcome: "inconclusive",
          blockers: [
            {
              kind: "base-ref-unavailable",
              ref: "origin/main",
              detail: "the base ref origin/main is not in this repository",
              shallow: false,
            },
          ],
          message: "the base ref origin/main is not in this repository",
        }),
      },
    );

    expect(exitCode).toBe(EXIT_INCONCLUSIVE);
    expect(io.out()).toContain("base ref origin/main is not in this repository");
    expect(io.out()).toContain("inconclusive — review");
  });
});

describe("one changed package", () => {
  it("exits 0 when every check passes, and names the checks it ran", async () => {
    const io = makeIo();
    const exitCode = await runCheckCommand(
      { base: "main" },
      deps([change("left-pad")], () => allPass(), io),
    );

    expect(exitCode).toBe(EXIT_MERGE);
    expect(io.out()).toContain("left-pad 1.0.0 -> 1.1.0");
    expect(io.out()).toContain("api-surface");
    expect(io.out()).toContain("coverage");
    expect(io.out()).toContain("proven — merge");
    expect(io.out()).toContain("PR verdict: proven — merge (exit 0)");
    expect(io.err()).toContain("1 changed package since main");
    expect(io.err()).toContain("checking left-pad (changed)...");
  });

  it("exits 1 when a check found the upgrade breaking", async () => {
    const io = makeIo();
    const answers = allPass();
    const broken = answers.map((entry) =>
      entry.check === "api-surface"
        ? result("api-surface", "compatibility", "fail", {
            evidence: "left-pad 2.0.0 breaks 1 export the project may use (trim)",
          })
        : entry,
    );
    const exitCode = await runCheckCommand(
      { base: "main" },
      deps([change("left-pad")], () => broken, io),
    );

    expect(exitCode).toBe(EXIT_BREAKING);
    expect(io.out()).toContain("breaking — review");
    expect(io.out()).toContain("trim");
    expect(io.out()).toContain("PR verdict: breaking — review (exit 1)");
  });

  it("exits 2 when a check could not answer", async () => {
    const io = makeIo();
    const answers = reachable().map((entry) =>
      entry.check === "api-surface"
        ? result("api-surface", "compatibility", "unknown", {
            evidence: "not checked: the api-surface check is not implemented yet",
            reasons: ["this check is not implemented yet; nothing was verified"],
          })
        : entry,
    );
    const exitCode = await runCheckCommand(
      { base: "main" },
      deps([change("left-pad")], () => answers, io),
    );

    expect(exitCode).toBe(EXIT_INCONCLUSIVE);
    expect(io.out()).toContain("inconclusive — review");
    expect(io.out()).toContain("this check is not implemented yet");
  });

  it("exits 3 when the tests did not run all changed reachable code", async () => {
    const io = makeIo();
    const answers = reachable({
      coverage: result("coverage", "coverage", "pass", {
        evidence: "the tests ran part of the changed code",
        uncovered: ["src/legacy.ts"],
      }),
    });
    const exitCode = await runCheckCommand(
      { base: "main" },
      deps([change("left-pad")], () => answers, io),
    );

    expect(exitCode).toBe(EXIT_REVIEW);
    expect(io.out()).toContain("untested — review");
    expect(io.out()).toContain("not exercised by the tests: src/legacy.ts");
    expect(io.out()).toContain("PR verdict: untested — review (exit 3)");
  });

  it("exits 3 when a gate check fails, without changing the code verdict", async () => {
    const io = makeIo();
    const answers = allPass({
      trust: result("trust", "trust", "fail", {
        evidence: "the new version publishes an install script the allowlist does not permit",
      }),
    });
    const exitCode = await runCheckCommand(
      { base: "main" },
      deps([change("left-pad")], () => answers, io),
    );

    expect(exitCode).toBe(EXIT_REVIEW);
    expect(io.out()).toContain("proven — review");
    expect(io.out()).not.toContain("proven — merge");
  });

  it("exits 3 when the trust data could not be fetched, and says it was not checked", async () => {
    const io = makeIo();
    const answers = allPass({
      trust: result("trust", "trust", "unknown", {
        evidence:
          "the trust data for left-pad could not be fetched: registry did not answer (the age is unknown)",
        reasons: ["the age is unknown"],
      }),
    });
    const exitCode = await runCheckCommand(
      { base: "main" },
      deps([change("left-pad")], () => answers, io),
    );

    expect(exitCode).toBe(EXIT_REVIEW);
    // An unanswerable trust check is not a pass, and not a merge.
    expect(io.out()).toContain("registry did not answer");
    expect(io.out()).not.toContain("proven — merge");
  });

  it("prints the urgent-release waiver a trust pass came with", async () => {
    const io = makeIo();
    const answers = allPass({
      trust: result("trust", "trust", "pass", {
        evidence:
          "nothing in the trust metadata of left-pad changed — urgent-release exception used for " +
          "left-pad@1.1.0: only the minimum-age rule was waived, and every other trust rule still applied",
      }),
    });
    const exitCode = await runCheckCommand(
      { base: "main" },
      deps([change("left-pad")], () => answers, io),
    );

    expect(exitCode).toBe(EXIT_MERGE);
    // The merge is allowed, and the report says a waiver was spent to get it.
    expect(io.out()).toContain("urgent-release exception used for left-pad@1.1.0");
    expect(io.out()).toContain("only the minimum-age rule was waived");
  });

  it("shows the verdict, the decision and the reasons in JSON", async () => {
    const io = makeIo();
    const exitCode = await runCheckCommand(
      { base: "main", json: true },
      deps(
        [change("left-pad")],
        () =>
          reachable({
            coverage: result("coverage", "coverage", "pass", {
              evidence: "the tests ran part of the changed code",
              uncovered: ["src/legacy.ts"],
            }),
          }),
        io,
      ),
    );

    expect(exitCode).toBe(EXIT_REVIEW);
    const json = JSON.parse(io.out()) as CheckRunReport;
    expect(json.status).toBe("compared");
    expect(json.baseRef).toBe("main");
    expect(json.packages).toHaveLength(1);
    expect(json.packages[0]?.verdict.verdict).toBe("untested");
    expect(json.packages[0]?.verdict.decision).toBe("review");
    expect(json.packages[0]?.verdict.reasons.length).toBeGreaterThan(0);
    expect(json.verdict).toBe("untested");
    expect(json.decision).toBe("review");
    expect(json.exitCode).toBe(EXIT_REVIEW);
    expect(json.packages[0]?.checks.map((entry) => entry.check)).toHaveLength(7);
  });

  it("writes the report to stdout and the progress to stderr", async () => {
    const io = makeIo();
    await runCheckCommand(
      { base: "main", verbose: true },
      {
        ...deps([change("left-pad")], () => [], io),
        check: async (context) => {
          // The stub answers like the registry does: it logs what it is about
          // to check, which the command forwards to stderr.
          context.log("checking api-surface: the public API of the new version breaks nothing");
          return allPass();
        },
      },
    );

    expect(io.err()).toContain("checking api-surface");
    expect(io.err()).not.toContain("PR verdict");
    expect(io.out()).not.toContain("checking left-pad");
  });

  it("keeps stdout machine-readable without --verbose progress", async () => {
    const io = makeIo();
    await runCheckCommand(
      { base: "main" },
      deps([change("left-pad")], () => allPass(), io),
    );

    // The journal is named on stderr between the two progress lines, and changes
    // neither: a check that fills the memory aborts the process without a handler,
    // so nothing printed later could point at where the answers are going.
    expect(io.err()).toMatch(
      /1 changed package since main\nrecording check results in .+\nchecking left-pad \(changed\)\.\.\.\n/,
    );
    expect(io.out()).toContain("PR verdict: proven — merge (exit 0)");
  });

  it("passes the base ref and the lockfile path to the comparison", async () => {
    const seen: unknown[] = [];
    const io = makeIo();
    await runCheckCommand(
      { base: "origin/main", lockfile: "apps/host/package-lock.json" },
      {
        ...deps([], () => [], io),
        detect: async (options) => {
          seen.push(options);
          return {
            outcome: "compared",
            lockfileVersion: 3,
            changes: [],
          } satisfies ChangedPackagesResult;
        },
      },
    );

    expect(seen).toEqual([
      { baseRef: "origin/main", cwd: "/repo", lockfile: "apps/host/package-lock.json" },
    ]);
  });
});

describe("--review", () => {
  const open = () =>
    reachable({
      coverage: result("coverage", "coverage", "unknown", { evidence: "no tests to measure" }),
    });
  const never = {
    model: "m",
    ask: () => Promise.reject(new Error("asked although it must not be")),
  };

  it("is off by default", async () => {
    const io = makeIo();
    const run = deps([change("left-pad")], open, io, { reviewer: never });
    expect(await runCheckCommand({ base: "main" }, run)).toBe(EXIT_REVIEW);
    expect(io.out()).not.toContain("model review");
  });

  it("does not ask when the checks have an answer, or when something else holds the merge", async () => {
    const failing = () => [result("app-usage", "compatibility", "fail")];
    for (const [answers, extra] of [
      [allPass, {}],
      [failing, {}],
      [
        open,
        {
          checkContents: async () => ({
            ...IN_POLICY_CONTENTS,
            result: result("pr-contents", "pr-contents", "fail"),
          }),
        },
      ],
    ] as const) {
      const io = makeIo();
      const run = deps([change("left-pad")], () => answers(), io, { reviewer: never, ...extra });
      await runCheckCommand({ base: "main", review: true }, run);
      expect(io.out()).not.toContain("model review");
    }
  });

  it("leaves the question open when no review can be made, and says why", async () => {
    const io = makeIo();
    const added = change("left-pad", { fromVersion: undefined, kind: "added" });
    const run = deps([added], open, io, { reviewer: never });
    expect(await runCheckCommand({ base: "main", review: true }, run)).toBe(EXIT_REVIEW);
    expect(io.out()).toContain("? model review by m: no answer");
    expect(io.out()).toContain("there are no two versions to compare");
  });
});

describe("a pull request with several changed packages", () => {
  it("checks each package and takes the worst verdict for the pull request", async () => {
    const io = makeIo();
    const checked: string[] = [];
    const exitCode = await runCheckCommand(
      { base: "main" },
      {
        ...deps([change("left-pad"), change("chalk", { toVersion: "5.0.0" })], () => [], io),
        check: async (context) => {
          checked.push(context.change.name);
          expect(context.baseRef).toBe("main");
          expect(context.cwd).toBe("/repo");
          return context.change.name === "left-pad"
            ? allPass()
            : allPass().map((entry) =>
                entry.check === "api-surface"
                  ? result("api-surface", "compatibility", "fail", {
                      evidence: "chalk 5 drops default",
                    })
                  : entry,
              );
        },
      },
    );

    expect(checked).toEqual(["left-pad", "chalk"]);
    expect(exitCode).toBe(EXIT_BREAKING);
    expect(io.out()).toContain("2 changed packages since main");
    expect(io.out()).toContain("left-pad 1.0.0 -> 1.1.0");
    expect(io.out()).toContain("chalk 1.0.0 -> 5.0.0");
    expect(io.out()).toContain("PR verdict: breaking — review (exit 1)");
  });

  it("names the unrun code in the pull request's reasons", async () => {
    const io = makeIo();
    await runCheckCommand(
      { base: "main", json: true },
      {
        ...deps([change("left-pad"), change("chalk")], () => [], io),
        check: async (context) =>
          context.change.name === "chalk"
            ? reachable({
                coverage: result("coverage", "coverage", "pass", {
                  evidence: "part of the code ran",
                  uncovered: ["src/legacy.ts"],
                }),
              })
            : allPass(),
      },
    );

    const json = JSON.parse(io.out()) as CheckRunReport;
    expect(json.verdict).toBe("untested");
    expect(json.decision).toBe("review");
    expect(json.reasons.join(" ")).toContain("src/legacy.ts");
  });

  it("prints the reasons behind a package on the terminal without --verbose", async () => {
    const io = makeIo();
    const answers = reachable({
      coverage: result("coverage", "coverage", "pass", {
        evidence: "the tests ran part of the changed code",
        uncovered: ["src/legacy.ts"],
      }),
    });
    await runCheckCommand(
      { base: "main" },
      deps([change("left-pad")], () => answers, io),
    );

    // The acceptance criteria ask the terminal output to show the reasons per
    // package, so they may not hide behind --verbose.
    expect(io.out()).toContain("Reasons:");
    expect(io.out()).toContain("src/legacy.ts");
    expect(io.out()).toContain(ALLOW_UNCOVERED_MERGE_ENV);
  });
});

describe("the uncovered-merge opt-in", () => {
  /** The answers of a package whose tests left one reachable file unrun. */
  const uncovered: () => ReturnType<typeof result>[] = () =>
    reachable({
      coverage: result("coverage", "coverage", "pass", {
        evidence: "the tests ran part of the changed code",
        uncovered: ["src/legacy.ts"],
      }),
    });

  it("stays on by default, so the uncovered case is reviewed", async () => {
    const io = makeIo();
    const exitCode = await runCheckCommand(
      { base: "main" },
      deps([change("left-pad")], uncovered, io),
    );

    expect(exitCode).toBe(EXIT_REVIEW);
    expect(io.out()).toContain(`${ALLOW_UNCOVERED_MERGE_ENV}=1`);
  });

  it("merges when the environment opts in, and says so in the reasons", async () => {
    process.env[ALLOW_UNCOVERED_MERGE_ENV] = "1";
    const io = makeIo();
    const exitCode = await runCheckCommand(
      { base: "main" },
      deps([change("left-pad")], uncovered, io),
    );

    expect(exitCode).toBe(EXIT_MERGE);
    expect(io.out()).toContain("tested — merge");
    expect(io.out()).not.toContain(`set ${ALLOW_UNCOVERED_MERGE_ENV}`);
  });

  it("reads the opt-in case-insensitively", async () => {
    process.env[ALLOW_UNCOVERED_MERGE_ENV] = " TRUE ";
    const io = makeIo();

    expect(await runCheckCommand({ base: "main" }, deps([change("left-pad")], uncovered, io))).toBe(
      EXIT_MERGE,
    );
  });

  it("does not opt in on a value that is not a switch", async () => {
    process.env[ALLOW_UNCOVERED_MERGE_ENV] = "maybe";
    const io = makeIo();

    expect(await runCheckCommand({ base: "main" }, deps([change("left-pad")], uncovered, io))).toBe(
      EXIT_REVIEW,
    );
  });

  it("lets an explicit dependency win over the environment", async () => {
    process.env[ALLOW_UNCOVERED_MERGE_ENV] = "1";
    const io = makeIo();
    const exitCode = await runCheckCommand(
      { base: "main" },
      { ...deps([change("left-pad")], uncovered, io), allowUncoveredMerge: false },
    );

    expect(exitCode).toBe(EXIT_REVIEW);
  });
});
describe("recording a decision with --record", () => {
  /** A policy read whose report-only switch is on. */
  const REPORT_ONLY: PolicyReadOutcome = {
    status: "base-ref",
    policy: { ...DEFAULT_MERGE_POLICY, reportOnly: true },
    path: POLICY_FILE_NAME,
  };

  /** A directory to record into: the log is appended, so the test needs its own. */
  async function makeTempRepo(): Promise<string> {
    const { mkdtemp } = await import("node:fs/promises");
    return await mkdtemp(joinPath(tmpdir(), "flama-record-"));
  }

  async function cleanupTempRepo(dir: string): Promise<void> {
    const { rm } = await import("node:fs/promises");
    await rm(dir, { recursive: true, force: true });
  }

  /** Reads back the one line written into the log. */
  async function recordedLine(dir: string): Promise<Record<string, unknown>> {
    const { readFile } = await import("node:fs/promises");
    const text = await readFile(joinPath(dir, "decisions.jsonl"), "utf8");
    return JSON.parse(text.trim()) as Record<string, unknown>;
  }

  it("records what the checks decided before the report-only switch capped it", async () => {
    const dir = await makeTempRepo();
    try {
      const io = makeIo();
      const exitCode = await runCheckCommand(
        { base: "main", record: "decisions.jsonl", security: true, pr: 42 },
        deps([change("left-pad")], () => allPass(), io, {
          cwd: dir,
          readPolicy: async () => REPORT_ONLY,
        }),
      );

      // Report-only takes a merge away, so the run's exit code is the review one
      // even though the recorded pre-switch decision is a merge.
      expect(exitCode).toBe(EXIT_REVIEW);
      expect(io.out()).toContain("report-only");
      const line = await recordedLine(dir);
      // The reported decision is the capped one, and the pre-switch decision is
      // recorded beside it: without that the audit reads a report-only trial as a
      // run of reviews and no trial can ever earn its bar.
      expect(line["decision"]).toBe("review");
      expect(line["decisionBeforeSwitches"]).toBe("merge");
      expect(line["reportOnly"]).toBe(true);
      expect(line["security"]).toBe(true);
      expect(line["pr"]).toBe(42);
    } finally {
      await cleanupTempRepo(dir);
    }
  });

  it("records the same decision twice when no switch capped it", async () => {
    const dir = await makeTempRepo();
    try {
      const io = makeIo();
      await runCheckCommand(
        { base: "main", record: "decisions.jsonl" },
        deps([change("left-pad")], () => allPass(), io, { cwd: dir }),
      );

      const line = await recordedLine(dir);
      expect(line["decision"]).toBe("merge");
      expect(line["decisionBeforeSwitches"]).toBe("merge");
      expect(line["reportOnly"]).toBe(false);
    } finally {
      await cleanupTempRepo(dir);
    }
  });
});

describe("the pull-request contents gate", () => {
  /** The report of a contents check that refuses the pull request. */
  const REFUSED: PrContentsReport = {
    result: {
      check: "pr-contents",
      category: "pr-contents",
      status: "fail",
      evidence: "src/server.ts is not a file this policy lets a dependency pull request touch",
      reasons: ["src/server.ts is not a file this policy lets a dependency pull request touch"],
    },
    changedFiles: ["package-lock.json", "src/server.ts"],
  };

  const failContents = { checkContents: async () => REFUSED };
  const passAll = () => allPass();

  it("forces review when the pull request touches a file it may not, however clean the packages are", async () => {
    const io = makeIo();
    const exitCode = await runCheckCommand(
      { base: "main" },
      deps([change("left-pad")], passAll, io, failContents),
    );

    expect(exitCode).toBe(EXIT_REVIEW);
    expect(io.out()).toContain("src/server.ts is not a file");
    expect(io.out()).toContain("PR verdict: proven — review (exit 3)");
  });

  it("cannot be loosed by an edit to the policy file: the base policy still refuses", async () => {
    // The attack: the pull request edits `.snyk-policy` (or whatever the policy
    // file is) to turn the gate off. The policy the run honours was read from
    // the base ref before the working tree was looked at, and the contents
    // check refuses the policy file itself, so the edit changes nothing.
    const editedPolicy: PrContentsReport = {
      result: {
        check: "pr-contents",
        category: "pr-contents",
        status: "fail",
        evidence: `${POLICY_FILE_NAME} is not a file this policy lets a dependency pull request touch`,
        reasons: [
          `${POLICY_FILE_NAME} is not a file this policy lets a dependency pull request touch`,
        ],
      },
      changedFiles: ["package-lock.json", POLICY_FILE_NAME],
    };
    const io = makeIo();
    const exitCode = await runCheckCommand(
      { base: "main" },
      deps([change("left-pad")], passAll, io, { checkContents: async () => editedPolicy }),
    );

    expect(exitCode).toBe(EXIT_REVIEW);
    expect(io.out()).toContain(POLICY_FILE_NAME);
  });

  it("is inconclusive, and exits 2, when the contents check could not read the pull request", async () => {
    const io = makeIo();
    const unknown: PrContentsReport = {
      result: {
        check: "pr-contents",
        category: "pr-contents",
        status: "unknown",
        evidence: "the base ref could not be listed",
        reasons: ["the base ref could not be listed"],
      },
      changedFiles: [],
    };
    const exitCode = await runCheckCommand(
      { base: "main" },
      deps([change("left-pad")], passAll, io, { checkContents: async () => unknown }),
    );

    expect(exitCode).toBe(EXIT_INCONCLUSIVE);
    expect(io.out()).toContain("PR verdict: proven — review (exit 2)");
  });

  it("forces review even when no dependency changed", async () => {
    const io = makeIo();
    const exitCode = await runCheckCommand({ base: "main" }, deps([], passAll, io, failContents));

    expect(exitCode).toBe(EXIT_REVIEW);
    expect(io.out()).toContain("no dependency changed");
    expect(io.out()).toContain("src/server.ts is not a file");
  });

  /**
   * A pull request the run would have merged, used to show that `reportOnly`
   * takes the merge away rather than granting it.
   */
  const REPORT_ONLY: PolicyReadOutcome = {
    status: "base-ref",
    policy: { ...DEFAULT_MERGE_POLICY, reportOnly: true },
    path: POLICY_FILE_NAME,
  };
  const reportOnlyPolicy = { readPolicy: async () => REPORT_ONLY };

  it("refuses under a report-only policy too: report-only never allows a merge", async () => {
    // `reportOnly` is how a repository is launched before it enforces the gates.
    // It is not a permission: the check reports what it *would* have done, and
    // the pull request still does not merge on its own.
    const io = makeIo();
    const exitCode = await runCheckCommand(
      { base: "main" },
      deps([change("left-pad")], passAll, io, { ...failContents, ...reportOnlyPolicy }),
    );

    expect(exitCode).toBe(EXIT_REVIEW);
    expect(io.out()).toContain("src/server.ts is not a file");
    expect(io.out()).toContain("PR verdict: proven — review (exit 3)");
  });

  it("never merges a clean pull request under a report-only policy", async () => {
    const io = makeIo();
    const exitCode = await runCheckCommand(
      { base: "main" },
      deps([change("left-pad")], passAll, io, {
        checkContents: async () => IN_POLICY_CONTENTS,
        ...reportOnlyPolicy,
      }),
    );

    expect(exitCode).toBe(EXIT_REVIEW);
    // The run's decision is what a caller acts on, and it is review. The
    // per-package line above it still says what the package itself proved.
    expect(io.out()).toContain("PR verdict: proven — review (exit 3)");
    expect(io.out()).toContain("report-only");
    expect(io.out()).not.toContain("PR verdict: proven — merge");
  });

  it("does not soften a breaking finding under a report-only policy", async () => {
    const io = makeIo();
    const exitCode = await runCheckCommand(
      { base: "main" },
      deps(
        [change("left-pad")],
        () =>
          allPass({
            "api-surface": result("api-surface", "compatibility", "fail", {
              evidence: "left-pad removes an export the application calls",
            }),
          }),
        io,
        {
          checkContents: async () => IN_POLICY_CONTENTS,
          ...reportOnlyPolicy,
        },
      ),
    );

    expect(exitCode).toBe(EXIT_BREAKING);
  });

  it("never merges when no dependency changed under a report-only policy", async () => {
    const io = makeIo();
    const exitCode = await runCheckCommand(
      { base: "main" },
      deps([], passAll, io, {
        checkContents: async () => IN_POLICY_CONTENTS,
        ...reportOnlyPolicy,
      }),
    );

    expect(exitCode).toBe(EXIT_REVIEW);
    expect(io.out()).toContain("report-only");
  });

  it("reads the policy and the contents from the base ref, never from the working tree", async () => {
    const seen: string[] = [];
    const io = makeIo();
    await runCheckCommand(
      { base: "release" },
      {
        ...deps([change("left-pad")], passAll, io),
        readPolicy: async (baseRef, cwd) => {
          seen.push(`policy:${baseRef}:${cwd}`);
          return QUIET_POLICY;
        },
        checkContents: async (inputs) => {
          seen.push(`contents:${inputs.baseRef}:${inputs.cwd}`);
          return IN_POLICY_CONTENTS;
        },
      },
    );

    expect(seen).toEqual([`policy:release:/repo`, `contents:release:/repo`]);
  });

  it("stops on an invalid policy and never runs the contents check", async () => {
    const io = makeIo();
    let contentsRan = false;
    const invalid: PolicyReadOutcome = {
      status: "invalid",
      path: POLICY_FILE_NAME,
      reasons: [`${POLICY_FILE_NAME}: "minimumReleaseAgeDays" must be a whole number of days`],
    };
    const exitCode = await runCheckCommand(
      { base: "main" },
      {
        ...deps([change("left-pad")], passAll, io),
        readPolicy: async () => invalid,
        checkContents: async () => {
          contentsRan = true;
          return IN_POLICY_CONTENTS;
        },
      },
    );

    expect(exitCode).toBe(EXIT_INCONCLUSIVE);
    expect(contentsRan).toBe(false);
    expect(io.err()).toContain("minimumReleaseAgeDays");
    expect(io.out()).toContain("could not be used as a merge policy");
    expect(io.out()).not.toContain("— merge");
  });
});

describe("the --pr option, as the command line gives it", () => {
  /**
   * `--pr <number>` goes through `main`, not `runCheckCommand`.
   *
   * Commander hands an option's value over as a **string** unless a parser says
   * otherwise, so the string only ever exists at the CLI boundary: the test that
   * matters is the one that runs the program the way a shell does and reads back
   * what was written to the log.
   */
  const argv = (args: string[]): string[] => [process.argv[0] ?? "node", "flama", ...args];

  /** Captures what the program itself writes, such as a usage error. */
  function captureStderr(): string[] {
    const chunks: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    return chunks;
  }

  /** A directory to record into: the log is appended, so the test needs its own. */
  async function makeTempDir(): Promise<string> {
    const { mkdtemp } = await import("node:fs/promises");
    return await mkdtemp(joinPath(tmpdir(), "flama-pr-flag-"));
  }

  async function cleanup(dir: string): Promise<void> {
    const { rm } = await import("node:fs/promises");
    await rm(dir, { recursive: true, force: true });
  }

  it("records --pr 42 as the number 42, in a line the audit can read", async () => {
    const dir = await makeTempDir();
    try {
      const io = makeIo();
      const exitCode = await main(
        argv([
          "check",
          "--base",
          "main",
          "--record",
          "decisions.jsonl",
          "--pr",
          "42",
          "--security",
        ]),
        {
          checkDeps: deps([change("left-pad")], () => allPass(), io, { cwd: dir }),
        },
      );

      expect(exitCode).toBe(EXIT_MERGE);
      const { readFile } = await import("node:fs/promises");
      const text = await readFile(joinPath(dir, "decisions.jsonl"), "utf8");

      // The line is read back through the audit's own parser: a `"pr": "42"` would
      // read back as `ok: false`, and every recorded trial would be unauditable.
      const parsed = parseDecisionLog(text);
      expect(parsed.ok, parsed.ok ? "" : parsed.reasons.join("; ")).toBe(true);
      if (!parsed.ok) {
        return;
      }
      expect(parsed.records[0]?.pr).toBe(42);
      expect(typeof parsed.records[0]?.pr).toBe("number");
    } finally {
      await cleanup(dir);
    }
  });

  it("refuses a --pr the audit would refuse, without writing a line", async () => {
    const dir = await makeTempDir();
    try {
      const stderr = captureStderr();
      const io = makeIo();
      const exitCode = await main(
        argv(["check", "--base", "main", "--record", "decisions.jsonl", "--pr", "not-a-number"]),
        {
          checkDeps: deps([change("left-pad")], () => allPass(), io, { cwd: dir }),
        },
      );

      // A number the log parser would reject is a use of the command, and it has to
      // be caught here rather than recorded and discovered when the log is read.
      expect(exitCode).toBe(2);
      expect(stderr.join("")).toContain("not-a-number");
      const { readFile } = await import("node:fs/promises");
      await expect(readFile(joinPath(dir, "decisions.jsonl"), "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await cleanup(dir);
    }
  });
});

describe("a repository with no --lockfile", () => {
  /**
   * The ecosystem is decided by the repository, so these run the real detection
   * against a real git repository: nothing is injected between the working tree
   * and the comparison. The checks themselves are stubbed because they need a
   * registry and an installed tree, which this test is not about.
   */
  let repo = "";

  beforeEach(() => {
    repo = mkdtempSync(joinPath(tmpdir(), "flama-check-repo-"));
    git(["init", "-q"], repo);
    git(["config", "user.email", "t@example.test"], repo);
    git(["config", "user.name", "Test"], repo);
    writeFileSync(joinPath(repo, "package.json"), JSON.stringify({ name: "app" }));
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  /** Runs git in the repository, ignoring its exit code; the assertions find any. */
  function git(args: readonly string[], cwd: string): string {
    return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  }

  /** A v6 pnpm lockfile holding `version` of left-pad, as pnpm 8 writes one. */
  function pnpmLockfile(version: string): string {
    return `lockfileVersion: '6.0'

dependencies:
  left-pad:
    specifier: ^${version.slice(0, 3)}
    version: ${version}

packages:

  /left-pad@${version}:
    resolution: {integrity: sha512-${version}}
`;
  }

  /** A v3 npm lockfile holding `version` of left-pad. */
  function npmLockfile(version: string): string {
    return JSON.stringify({
      name: "app",
      lockfileVersion: 3,
      packages: {
        "": { name: "app", dependencies: { "left-pad": `^${version}` } },
        "node_modules/left-pad": {
          version,
          resolved: `https://registry.tld/left-pad-${version}.tgz`,
        },
      },
    });
  }

  /** The command's dependencies, with only the git-backed readers stubbed. */
  function repositoryRun(io: CheckIo & { out(): string; err(): string }): CheckDeps {
    return {
      cwd: repo,
      io,
      check: async () => [],
      readPolicy: async () => QUIET_POLICY,
      checkContents: async () => IN_POLICY_CONTENTS,
    };
  }

  /** Runs the command and reads back the report it wrote. */
  async function run(flags: {
    base: string;
    lockfile?: string;
    json: true;
  }): Promise<CheckRunReport> {
    const io = makeIo();
    await runCheckCommand(flags, repositoryRun(io));
    return JSON.parse(io.out()) as CheckRunReport;
  }

  it("reads a pnpm-lock.yaml as pnpm, with no --lockfile to say so", async () => {
    writeFileSync(joinPath(repo, "pnpm-lock.yaml"), pnpmLockfile("1.0.0"));
    git(["add", "-A"], repo);
    git(["commit", "-qm", "base"], repo);
    writeFileSync(joinPath(repo, "pnpm-lock.yaml"), pnpmLockfile("1.1.0"));

    const report = await run({ base: "HEAD", json: true });

    // npm's reader would have found no `package-lock.json` and reported the run
    // inconclusive: a pnpm run over a pnpm change list means the repository
    // decided the ecosystem.
    expect(report.ecosystem).toBe("pnpm");
    expect(report.status).toBe("compared");
    expect(report.packages.map((entry) => entry.change.name)).toContain("left-pad");
  });

  it("reads a package-lock.json as npm, with no --lockfile to say so", async () => {
    writeFileSync(joinPath(repo, "package-lock.json"), npmLockfile("1.0.0"));
    git(["add", "-A"], repo);
    git(["commit", "-qm", "base"], repo);
    writeFileSync(joinPath(repo, "package-lock.json"), npmLockfile("1.1.0"));

    const report = await run({ base: "HEAD", json: true });

    expect(report.ecosystem).toBe("npm");
    expect(report.status).toBe("compared");
    expect(report.packages.map((entry) => entry.change.name)).toContain("left-pad");
  });

  it("is npm when the repository holds both lockfiles, as docs/cli.md states", async () => {
    writeFileSync(joinPath(repo, "package-lock.json"), npmLockfile("1.0.0"));
    writeFileSync(joinPath(repo, "pnpm-lock.yaml"), pnpmLockfile("1.0.0"));
    git(["add", "-A"], repo);
    git(["commit", "-qm", "base"], repo);
    writeFileSync(joinPath(repo, "package-lock.json"), npmLockfile("1.1.0"));
    writeFileSync(joinPath(repo, "pnpm-lock.yaml"), pnpmLockfile("1.1.0"));

    const report = await run({ base: "HEAD", json: true });

    // Neither lockfile can be told from the other, so the registry's order
    // decides and `--lockfile` is how the other one is reached.
    expect(report.ecosystem).toBe("npm");
    expect(report.status).toBe("compared");
  });

  it("takes --lockfile over the repository, when it names the other manager's", async () => {
    writeFileSync(joinPath(repo, "package-lock.json"), npmLockfile("1.0.0"));
    writeFileSync(joinPath(repo, "pnpm-lock.yaml"), pnpmLockfile("1.0.0"));
    git(["add", "-A"], repo);
    git(["commit", "-qm", "base"], repo);
    writeFileSync(joinPath(repo, "pnpm-lock.yaml"), pnpmLockfile("1.1.0"));

    const report = await run({ base: "HEAD", lockfile: "pnpm-lock.yaml", json: true });

    expect(report.ecosystem).toBe("pnpm");
    expect(report.status).toBe("compared");
    expect(report.packages.map((entry) => entry.change.name)).toContain("left-pad");
  });
});
