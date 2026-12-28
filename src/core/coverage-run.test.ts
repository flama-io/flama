/**
 * The two runs of the coverage check, with the commands stubbed out.
 *
 * Everything this module does to the machine is observable: which commands run,
 * in which directory, with which environment, and against which manifests. Those
 * are the things a wrong answer would hide behind, so they are what these tests
 * pin down — most of all that `NODE_V8_COVERAGE` is set on every command and
 * never inherited from the parent.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import {
  coverageTestCommand,
  runCoverageRuns,
  runDidNotFinish,
  testCommandAvailable,
} from "./coverage-run.js";
import type { CommandRunner, RunRequest } from "./build-test-spawn.js";
import type { RunResult } from "./build-test-classify.js";

const tempDirs: string[] = [];

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "coverage-run-"));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const BASE_MANIFEST = '{"name":"app","version":"1.0.0","scripts":{"test":"node test.js"}}\n';
const PR_MANIFEST = '{"name":"app","version":"1.1.0","scripts":{"test":"node test.js"}}\n';
const BASE_LOCKFILE = '{"lockfileVersion":3,"name":"app"}\n';

/** An application on disk: a manifest, a lockfile, and a test that passes. */
function app(): string {
  const cwd = temp();
  writeFileSync(join(cwd, "package.json"), PR_MANIFEST, "utf8");
  writeFileSync(join(cwd, "package-lock.json"), BASE_LOCKFILE, "utf8");
  return cwd;
}

function ok(overrides: Partial<RunResult> = {}): RunResult {
  return { exitCode: 0, timedOut: false, crashed: false, outputBytes: 0, ...overrides };
}

/** What one stubbed command saw while it "ran". */
interface Observed {
  readonly side: "base" | "pr";
  readonly command: string;
  readonly coverageDir: string | undefined;
  readonly manifest: string | undefined;
  readonly lockfile: string | undefined;
  readonly secret: string | undefined;
}

/**
 * A runner that records every command and succeeds.
 *
 * The tree it is handed is removed when the check cleans up, so anything worth
 * asserting about the copy has to be read here, while the copy still exists.
 */
function stubRunner(
  result: (request: RunRequest) => RunResult = () => ok(),
  into: Observed[],
): CommandRunner {
  return async (request) => {
    const manifestPath = join(request.cwd, "package.json");
    const lockfilePath = join(request.cwd, "package-lock.json");
    into.push({
      side: basename(request.cwd) === "base" ? "base" : "pr",
      command: [request.command, ...(request.args ?? [])].join(" "),
      coverageDir: request.env["NODE_V8_COVERAGE"],
      manifest: existsSync(manifestPath) ? readFileSync(manifestPath, "utf8") : undefined,
      lockfile: existsSync(lockfilePath) ? readFileSync(lockfilePath, "utf8") : undefined,
      secret: request.env["NPM_TOKEN"],
    });
    return result(request);
  };
}

describe("the coverage runs", () => {
  it("installs and tests both sides with coverage recording on", async () => {
    const cwd = app();
    const observed: Observed[] = [];
    const { runs, cleanup, command } = await runCoverageRuns(
      {
        cwd,
        baseManifest: { name: "package.json", text: BASE_MANIFEST },
        baseLockfile: { name: "package-lock.json", text: BASE_LOCKFILE },
      },
      { runCommand: stubRunner(() => ok(), observed), env: { PATH: process.env["PATH"] ?? "" } },
    );
    try {
      // Both sides run the version of the script their own manifest declares.
      expect(command).toBe("npm run test");
      expect(observed.map((entry) => `${entry.side}:${entry.command}`)).toEqual([
        "pr:npm ci --ignore-scripts --git=git --no-audit --no-fund",
        "pr:npm run test",
        "base:npm ci --ignore-scripts --git=git --no-audit --no-fund",
        "base:npm run test",
      ]);
      // Each test run gets its own directory, created before it starts, and the two
      // sides never share one: coverage from the baseline would be the new
      // version's and vice versa. The installs are not recorded: they are npm's work.
      const [prInstall, prTest, baseInstall, baseTest] = observed;
      expect(prInstall?.coverageDir).toBeUndefined();
      expect(prTest?.coverageDir).toBe(runs.pr?.coverageDir);
      expect(baseInstall?.coverageDir).toBeUndefined();
      expect(baseTest?.coverageDir).toBe(runs.base?.coverageDir);
      expect(runs.pr?.coverageDir).not.toBe(runs.base?.coverageDir);
      for (const entry of [prTest, baseTest]) {
        expect(entry?.coverageDir).toBeDefined();
        expect(existsSync(entry?.coverageDir ?? "")).toBe(true);
      }
    } finally {
      cleanup();
    }
    // The trees are the check's own scratch space and go with it.
    expect(existsSync(runs.pr?.appDir ?? "/")).toBe(false);
    expect(existsSync(runs.base?.coverageDir ?? "/")).toBe(false);
  });

  it("never lets the parent's NODE_V8_COVERAGE or a token reach the test command", async () => {
    const cwd = app();
    const observed: Observed[] = [];
    const { cleanup } = await runCoverageRuns(
      {
        cwd,
        baseManifest: { name: "package.json", text: BASE_MANIFEST },
        baseLockfile: undefined,
      },
      {
        runCommand: stubRunner(() => ok(), observed),
        // A parent already recording coverage would otherwise send the run's
        // output somewhere the check never looks, and a token would ride along.
        env: { NODE_V8_COVERAGE: "/tmp/somebody-elses-coverage", NPM_TOKEN: "secret", PATH: "" },
      },
    );
    try {
      expect(observed.map((entry) => entry.command)).toEqual([
        "npm ci --ignore-scripts --git=git --no-audit --no-fund",
        "npm run test",
        "npm ci --ignore-scripts --git=git --no-audit --no-fund",
        "npm run test",
      ]);
      for (const entry of observed) {
        expect(entry.coverageDir).not.toBe("/tmp/somebody-elses-coverage");
        expect(entry.secret).toBeUndefined();
      }
    } finally {
      cleanup();
    }
  });

  it("installs the base version's manifests on the base side and the new ones on the other", async () => {
    const cwd = app();
    const observed: Observed[] = [];
    const { cleanup } = await runCoverageRuns(
      {
        cwd,
        baseManifest: { name: "package.json", text: BASE_MANIFEST },
        baseLockfile: { name: "package-lock.json", text: BASE_LOCKFILE },
      },
      { runCommand: stubRunner(() => ok(), observed), env: {} },
    );
    try {
      const bySide = (side: "base" | "pr") => observed.filter((entry) => entry.side === side);
      expect(bySide("base")[0]?.manifest).toBe(BASE_MANIFEST);
      expect(bySide("base")[0]?.lockfile).toBe(BASE_LOCKFILE);
      // The version under test is the working tree's own, untouched.
      expect(bySide("pr").every((entry) => entry.manifest === PR_MANIFEST)).toBe(true);
      expect(bySide("pr").every((entry) => entry.lockfile === BASE_LOCKFILE)).toBe(true);
    } finally {
      cleanup();
    }
  });

  it("builds each side before its tests, and records no coverage for the build", async () => {
    // A TypeScript app's tests run the compiled output, so the build is part of
    // getting the app into a runnable state — but the dump belongs to the test
    // run, so the build itself runs without `NODE_V8_COVERAGE`.
    const cwd = temp();
    writeFileSync(
      join(cwd, "package.json"),
      '{"name":"app","version":"1.1.0","scripts":{"build":"node build.mjs","test":"node test.js"}}\n',
      "utf8",
    );
    writeFileSync(join(cwd, "package-lock.json"), BASE_LOCKFILE, "utf8");
    const builtManifest =
      '{"name":"app","version":"1.0.0","scripts":{"build":"node build.mjs","test":"node test.js"}}\n';
    const observed: Observed[] = [];
    const { cleanup } = await runCoverageRuns(
      {
        cwd,
        baseManifest: { name: "package.json", text: builtManifest },
        baseLockfile: { name: "package-lock.json", text: BASE_LOCKFILE },
      },
      { runCommand: stubRunner(() => ok(), observed), env: { PATH: process.env["PATH"] ?? "" } },
    );
    try {
      // The build step is the plan's build command, the same one the
      // build-and-test check runs: `npm run build` rather than the script text,
      // so the app's own `bin` directory is on the path the way npm puts it.
      expect(observed.map((entry) => `${entry.side}:${entry.command}`)).toEqual([
        "pr:npm ci --ignore-scripts --git=git --no-audit --no-fund",
        "pr:npm run build",
        "pr:npm run test",
        "base:npm ci --ignore-scripts --git=git --no-audit --no-fund",
        "base:npm run build",
        "base:npm run test",
      ]);
      const builds = observed.filter((entry) => entry.command === "npm run build");
      expect(builds.length).toBe(2);
      for (const build of builds) {
        expect(build.coverageDir).toBeUndefined();
      }
      for (const entry of observed) {
        if (entry.command === "npm run test") expect(entry.coverageDir).toBeDefined();
      }
    } finally {
      cleanup();
    }
  });

  it("stops at the failed build and runs no tests", async () => {
    const cwd = temp();
    writeFileSync(
      join(cwd, "package.json"),
      '{"name":"app","version":"1.1.0","scripts":{"build":"node build.mjs","test":"node test.js"}}\n',
      "utf8",
    );
    const observed: Observed[] = [];
    const { runs, cleanup } = await runCoverageRuns(
      {
        cwd,
        baseManifest: undefined,
        baseLockfile: undefined,
      },
      {
        runCommand: stubRunner(
          (request) => (request.command === "npm run build" ? ok({ exitCode: 1 }) : ok()),
          observed,
        ),
        env: {},
      },
    );
    try {
      // No tests run against an app that was never built, so there must not be a
      // test command after the failing build.
      expect(observed.map((entry) => entry.command)).toEqual([
        "npm ci --ignore-scripts --git=git --no-audit --no-fund",
        "npm run build",
      ]);
      expect(runs.pr?.problem).toContain("build did not succeed");
    } finally {
      cleanup();
    }
  });

  it("runs no command and reports no run when there is no test command", async () => {
    const cwd = temp();
    writeFileSync(join(cwd, "package.json"), '{"name":"app","version":"1.0.0"}\n', "utf8");
    const observed: Observed[] = [];
    const { runs, cleanup, command } = await runCoverageRuns(
      {
        cwd,
        baseManifest: { name: "package.json", text: '{"name":"app"}' },
        baseLockfile: undefined,
      },
      { runCommand: stubRunner(() => ok(), observed), env: {} },
    );
    try {
      expect(command).toBeUndefined();
      expect(observed).toEqual([]);
      expect(runs).toEqual({ base: undefined, pr: undefined });
    } finally {
      cleanup();
    }
  });

  it("stops at the failed install and says what went wrong", async () => {
    const cwd = app();
    const observed: Observed[] = [];
    const { runs, cleanup } = await runCoverageRuns(
      {
        cwd,
        baseManifest: { name: "package.json", text: BASE_MANIFEST },
        baseLockfile: undefined,
      },
      {
        runCommand: stubRunner(
          (request) => (request.command === "npm" ? ok({ exitCode: 1 }) : ok()),
          observed,
        ),
        env: {},
      },
    );
    try {
      // No tests run against a version that was never installed, so there must
      // not be a test command after the failing install — on either side.
      expect(observed.map((entry) => `${entry.side}:${entry.command}`)).toEqual([
        "pr:npm ci --ignore-scripts --git=git --no-audit --no-fund",
        "base:npm ci --ignore-scripts --git=git --no-audit --no-fund",
      ]);
      expect(runs.pr?.problem).toContain("install did not succeed");
    } finally {
      cleanup();
    }
  });
});

describe("what the runs can be asked before they happen", () => {
  it("takes the test script from whichever manifest has one", () => {
    // Both sides run the same command: the plan comes from `planFor`, and a
    // version with no test script still runs the other version's.
    expect(
      coverageTestCommand({ baseScripts: { test: "vitest run" }, prScripts: {}, env: {} }),
    ).toBe("npm run test");
    expect(coverageTestCommand({ baseScripts: {}, prScripts: { test: "jest" }, env: {} })).toBe(
      "npm run test",
    );
    expect(
      coverageTestCommand({
        baseScripts: {},
        prScripts: {},
        env: { FLAMA_TEST_COMMAND: "make check" },
      }),
    ).toBe("make check");
    expect(coverageTestCommand({ baseScripts: {}, prScripts: {}, env: {} })).toBeUndefined();
  });

  it("reads a manifest's scripts, or nothing when it is not JSON", () => {
    expect(
      coverageTestCommand({ baseScripts: { test: "  " }, prScripts: {}, env: {} }),
    ).toBeUndefined();
    expect(testCommandAvailable('{"scripts":{"test":"node t.js"}}', temp(), {})).toBe(true);
    expect(testCommandAvailable("{not json", temp(), {})).toBe(false);
    expect(testCommandAvailable("{not json", temp(), { FLAMA_TEST_COMMAND: "x" })).toBe(true);
  });

  it("treats a killed or crashed run as no answer at all", () => {
    expect(runDidNotFinish(ok())).toBe(false);
    expect(runDidNotFinish(ok({ exitCode: 1 }))).toBe(false);
    expect(runDidNotFinish(ok({ timedOut: true }))).toBe(true);
    expect(runDidNotFinish(ok({ crashed: true }))).toBe(true);
  });
});
