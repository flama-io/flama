/**
 * Tests for the build-and-test check: the orchestration — the
 * plan, the throwaway copies, the command sequence, the re-run, and the
 * outcome files the verdict is read back from.
 *
 * The real command runner is replaced by a recorder throughout, and the
 * outcome store can be replaced too, so a misbehaving disk can be exercised
 * without touching the file system. The classifier's rules live in
 * `build-test-classify.test.ts` and the real child process in
 * `build-test-spawn.test.ts`.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  fileOutcomeStore,
  DEFAULT_COMMAND_TIMEOUT_MS,
  planFor,
  runBuildTestCheck,
  type CommandRunner,
  type OutcomeStore,
  type RunRequest,
  type RunResult,
} from "./build-test.js";
import type { CheckContext } from "./checks.js";
import type { GitOutcome } from "./git.js";
import type { PackageChange } from "./lockfile-diff.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A private "app" directory with a manifest, and a lockfile unless told not to. */
function project(input: { scripts?: Record<string, string>; lockfile?: boolean } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "flama-build-test-app-"));
  tempDirs.push(dir);
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify(
      {
        name: "host",
        version: "1.0.0",
        ...(input.scripts === undefined ? {} : { scripts: input.scripts }),
      },
      null,
      2,
    )}\n`,
  );
  if (input.lockfile !== false) {
    writeFileSync(
      join(dir, "package-lock.json"),
      `${JSON.stringify({ name: "host", lockfileVersion: 3, packages: {} }, null, 2)}\n`,
    );
  }
  return dir;
}

const BASE_SCRIPTS = { build: "tsc -p .", test: "vitest run --base" };

function baseManifest(scripts: Record<string, string> = BASE_SCRIPTS): string {
  return `${JSON.stringify({ name: "host", version: "1.0.0", scripts }, null, 2)}\n`;
}

const BASE_LOCKFILE = `${JSON.stringify(
  { name: "host", lockfileVersion: 3, packages: { "": { name: "host" } } },
  null,
  2,
)}\n`;

type BaseFileReader = (path: string, ref: string, cwd: string) => Promise<GitOutcome<string>>;

/** A `git show` fake serving fixed contents for both base-ref files. */
function readBaseFrom(input: { manifest?: string; lockfile?: string } = {}): BaseFileReader {
  return async (path: string): Promise<GitOutcome<string>> => {
    if (path === "package.json") {
      return { ok: true, value: input.manifest ?? baseManifest() };
    }
    return { ok: true, value: input.lockfile ?? BASE_LOCKFILE };
  };
}

function contextFor(cwd: string): CheckContext {
  return {
    change: {
      name: "left-pad",
      kind: "changed",
      role: "production",
      scope: "direct",
      workspace: false,
      fromVersion: "1.0.0",
      toVersion: "1.3.0",
      lockfilePath: "package-lock.json",
      alias: undefined,
      integrityChanged: true,
    } satisfies PackageChange,
    baseRef: "main",
    cwd,
    log: () => undefined,
  };
}

const passed: RunResult = { exitCode: 0, timedOut: false, crashed: false, outputBytes: 1024 };
const failed: RunResult = { exitCode: 1, timedOut: false, crashed: false, outputBytes: 1024 };
const timedOut: RunResult = { exitCode: null, timedOut: true, crashed: false, outputBytes: 0 };
const crashed: RunResult = { exitCode: null, timedOut: false, crashed: true, outputBytes: 0 };

/** A silent zero exit: the process ran, but no test produced any output. */
const silent: RunResult = { exitCode: 0, timedOut: false, crashed: false, outputBytes: 0 };

/** A command runner that records every request and answers with the sequence. */
function sequenceRunner(results: readonly RunResult[]): {
  run: CommandRunner;
  requests: RunRequest[];
} {
  const requests: RunRequest[] = [];
  let next = 0;
  return {
    requests,
    run: async (request: RunRequest): Promise<RunResult> => {
      requests.push(request);
      const result = results[next];
      next += 1;
      return result ?? passed;
    },
  };
}

/** A runner that records every request and decides by a predicate. */
function conditionalRunner(script: (request: RunRequest, call: number) => RunResult | undefined): {
  run: CommandRunner;
  requests: RunRequest[];
} {
  const requests: RunRequest[] = [];
  let call = 0;
  return {
    requests,
    run: async (request: RunRequest): Promise<RunResult> => {
      call += 1;
      requests.push(request);
      return script(request, call) ?? passed;
    },
  };
}

/** The step a request ran, derived from the command it carries. */
const stepOf = (request: RunRequest): string =>
  request.args?.[0] === "ci"
    ? "install"
    : request.args?.[0] === "rebuild"
      ? `rebuild:${String(request.args[1])}`
      : request.command;

const stepsOf = (requests: readonly RunRequest[]): string[] => requests.map(stepOf);

const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  PATH: "/usr/bin",
  HOME: "/home/tester",
  ...extra,
});

describe("planFor", () => {
  it("defaults to npm run build and npm run test when a manifest defines them", () => {
    const plan = planFor({ baseScripts: BASE_SCRIPTS, prScripts: {}, env: {} });
    expect(plan?.buildCommand).toBe("npm run build");
    expect(plan?.testCommand).toBe("npm run test");
    expect(plan?.timeoutMs).toBe(DEFAULT_COMMAND_TIMEOUT_MS);
    expect(plan?.allowedInstallScripts).toEqual([]);
  });

  it("reports no plan when no manifest defines a test script", () => {
    const plan = planFor({ baseScripts: { build: "tsc" }, prScripts: {}, env: {} });
    expect(plan).toBeUndefined();
  });

  it("lets a configured test command stand in for a missing test script", () => {
    const plan = planFor({
      baseScripts: {},
      prScripts: {},
      env: { FLAMA_TEST_COMMAND: "make check" },
    });
    expect(plan?.testCommand).toBe("make check");
    expect(plan?.buildCommand).toBeUndefined();
  });

  it("honours the configured commands and time limit from the environment", () => {
    const plan = planFor({
      baseScripts: BASE_SCRIPTS,
      prScripts: {},
      env: {
        FLAMA_BUILD_COMMAND: "make build",
        FLAMA_TEST_COMMAND: "make check",
        FLAMA_BUILD_TEST_TIMEOUT_MS: "1234",
        FLAMA_ALLOWED_INSTALL_SCRIPTS: "esbuild, sharp",
      },
    });
    expect(plan?.buildCommand).toBe("make build");
    expect(plan?.testCommand).toBe("make check");
    expect(plan?.timeoutMs).toBe(1234);
    expect(plan?.allowedInstallScripts).toEqual(["esbuild", "sharp"]);
  });

  it("ignores a nonsensical time limit and falls back to the default", () => {
    const plan = planFor({
      baseScripts: BASE_SCRIPTS,
      prScripts: {},
      env: { FLAMA_BUILD_TEST_TIMEOUT_MS: "not-a-number" },
    });
    expect(plan?.timeoutMs).toBe(DEFAULT_COMMAND_TIMEOUT_MS);
  });
});

describe("runBuildTestCheck", () => {
  it("passes when both sides install, build and test cleanly", async () => {
    const cwd = project({ scripts: { build: "tsc -p .", test: "vitest run --pr" } });
    const { run, requests } = sequenceRunner([]);
    const result = await runBuildTestCheck(contextFor(cwd), {
      runCommand: run,
      readBaseFile: readBaseFrom(),
    });
    expect(result.status).toBe("pass");
    expect(result.check).toBe("build-test");
    expect(result.evidence.length).toBeGreaterThan(0);
    expect(stepsOf(requests)).toEqual([
      "install",
      "npm run build",
      "npm run test",
      "install",
      "npm run build",
      "npm run test",
    ]);
  });

  it("copies the working tree, and gives the base copy only the base ref's manifests", async () => {
    const cwd = project({ scripts: { test: "vitest run --pr" } });
    writeFileSync(join(cwd, "src"), "app source\n");
    const baseText = baseManifest({ test: "vitest run --base" });
    const seen = new Map<string, { manifest: string; source: string }>();
    const { run } = conditionalRunner((request) => {
      if (request.args?.[0] === "ci" && !seen.has(request.cwd)) {
        seen.set(request.cwd, {
          manifest: readFileSync(join(request.cwd, "package.json"), "utf8"),
          source: readFileSync(join(request.cwd, "src"), "utf8"),
        });
      }
      return undefined;
    });
    const result = await runBuildTestCheck(contextFor(cwd), {
      runCommand: run,
      readBaseFile: readBaseFrom({ manifest: baseText }),
    });
    expect(result.status).toBe("pass");
    expect(seen.size).toBe(2);
    const manifests = [...seen.values()].map((entry) => entry.manifest);
    // Exactly one copy carries the base branch's manifest; the other is the
    // working tree's own. Neither is the other.
    expect(manifests.filter((text) => text === baseText)).toHaveLength(1);
    expect(manifests.filter((text) => text.includes("vitest run --pr"))).toHaveLength(1);
    expect(manifests[0]).not.toBe(manifests[1]);
    // The app's own source made it into both copies.
    expect([...seen.values()].every((entry) => entry.source === "app source\n")).toBe(true);
  });

  it("never writes into the working tree and removes both copies afterwards", async () => {
    const cwd = project({ scripts: { test: "vitest run" } });
    const workRoot = mkdtempSync(join(tmpdir(), "flama-build-test-work-"));
    tempDirs.push(workRoot);
    const { run } = sequenceRunner([]);
    await runBuildTestCheck(contextFor(cwd), {
      runCommand: run,
      readBaseFile: readBaseFrom(),
      workRoot,
    });
    // The app itself gained nothing, and the run directories are gone.
    expect(readdirSync(cwd).sort()).toEqual(["package-lock.json", "package.json"]);
    expect(readdirSync(workRoot)).toEqual([]);
  });

  it("runs the PR side in a different directory from the base side", async () => {
    const cwd = project({ scripts: { test: "vitest run" } });
    const { run, requests } = sequenceRunner([]);
    await runBuildTestCheck(contextFor(cwd), {
      runCommand: run,
      readBaseFile: readBaseFrom(),
    });
    const installs = requests.filter((request) => request.args?.[0] === "ci");
    expect(installs).toHaveLength(2);
    expect(installs[0]?.cwd).not.toBe(installs[1]?.cwd);
    expect(installs.every((request) => request.cwd !== cwd)).toBe(true);
    expect(installs.every((request) => request.cwd.startsWith(tmpdir()))).toBe(true);
  });

  it("installs with lifecycle scripts off unless a package is allowed", async () => {
    const cwd = project({ scripts: { test: "vitest run" } });
    const { run, requests } = sequenceRunner([]);
    await runBuildTestCheck(contextFor(cwd), {
      runCommand: run,
      readBaseFile: readBaseFrom(),
    });
    const installs = requests.filter((request) => request.args?.[0] === "ci");
    expect(installs.every((request) => request.args?.includes("--ignore-scripts"))).toBe(true);
    expect(requests.filter((request) => stepOf(request).startsWith("rebuild:"))).toEqual([]);
  });

  it("rebuilds exactly the allowed packages, on both sides", async () => {
    const cwd = project({ scripts: { test: "vitest run" } });
    const { run, requests } = conditionalRunner((request) => {
      if (request.args?.[0] === "ci") {
        // The install "produced" both packages in whichever copy this is.
        mkdirSync(join(request.cwd, "node_modules", "esbuild"), { recursive: true });
        mkdirSync(join(request.cwd, "node_modules", "sharp"), { recursive: true });
      }
      return undefined;
    });
    const result = await runBuildTestCheck(contextFor(cwd), {
      runCommand: run,
      readBaseFile: readBaseFrom(),
      env: env({ FLAMA_ALLOWED_INSTALL_SCRIPTS: "esbuild" }),
    });
    expect(result.status).toBe("pass");
    const rebuilds = requests.filter((request) => request.args?.[0] === "rebuild");
    expect(rebuilds.map((request) => request.args)).toEqual([
      ["rebuild", "esbuild"],
      ["rebuild", "esbuild"],
    ]);
    // Only the allowed package is rebuilt; the other is left as installed.
    expect(rebuilds.some((request) => request.args?.includes("sharp"))).toBe(false);
  });

  it("rejects an invalid allowed install script name instead of running it", async () => {
    const cwd = project({ scripts: { test: "vitest run" } });
    const { run, requests } = sequenceRunner([]);
    const result = await runBuildTestCheck(contextFor(cwd), {
      runCommand: run,
      readBaseFile: readBaseFrom(),
      env: env({ FLAMA_ALLOWED_INSTALL_SCRIPTS: "esbuild; rm -rf /" }),
    });
    expect(result.status).toBe("unknown");
    expect(result.evidence).toContain("invalid package name");
    expect(requests).toEqual([]);
  });

  it("does not run the PR side when the base side's install fails", async () => {
    const cwd = project({ scripts: { test: "vitest run" } });
    const { run, requests } = conditionalRunner((request, call) =>
      call === 1 ? failed : undefined,
    );
    const result = await runBuildTestCheck(contextFor(cwd), {
      runCommand: run,
      readBaseFile: readBaseFrom(),
    });
    expect(result.status).toBe("unknown");
    expect(result.evidence).toContain("base branch already fails");
    expect(requests).toHaveLength(1);
  });

  it("reports the base side timing out as inconclusive without touching the PR side", async () => {
    const cwd = project({ scripts: { test: "vitest run" } });
    const { run, requests } = conditionalRunner(() => timedOut);
    const result = await runBuildTestCheck(contextFor(cwd), {
      runCommand: run,
      readBaseFile: readBaseFrom(),
    });
    expect(result.status).toBe("unknown");
    expect(result.evidence).toContain("time limit");
    expect(requests).toHaveLength(1);
  });

  it("reports a base-side test crash as inconclusive", async () => {
    const cwd = project({ scripts: { test: "vitest run" } });
    // The base test is the third run (install, build, test).
    const { run, requests } = conditionalRunner((_request, call) =>
      call === 3 ? crashed : undefined,
    );
    const result = await runBuildTestCheck(contextFor(cwd), {
      runCommand: run,
      readBaseFile: readBaseFrom(),
    });
    expect(result.status).toBe("unknown");
    expect(result.reasons?.join(" ")).toContain("crashed");
    // The fourth is the PR's install, which the base tests have no say in.
    expect(requests).toHaveLength(4);
  });

  it.each([
    ["fails twice", [failed, failed], "fail"],
    ["fails once", [failed, passed], "unknown"],
    ["works", [passed], "unknown"],
  ])("with failing base tests and a PR install that %s", async (_what, installs, status) => {
    const cwd = project({ scripts: { test: "vitest run" } });
    const { run, requests } = sequenceRunner([passed, passed, failed, ...installs]);
    const result = await runBuildTestCheck(contextFor(cwd), {
      runCommand: run,
      readBaseFile: readBaseFrom(),
    });
    expect(result.status).toBe(status);
    expect(requests).toHaveLength(3 + installs.length);
  });

  it("re-runs a PR-only failure once and reports breaking when it fails again", async () => {
    const cwd = project({ scripts: { test: "vitest run" } });
    const { run, requests } = sequenceRunner([
      passed, // base install
      passed, // base build
      passed, // base test
      passed, // pr install
      passed, // pr build
      failed, // pr test, attempt 1
      passed, // pr install (re-run)
      passed, // pr build (re-run)
      failed, // pr test (re-run), attempt 2
    ]);
    const result = await runBuildTestCheck(contextFor(cwd), {
      runCommand: run,
      readBaseFile: readBaseFrom(),
    });
    expect(result.status).toBe("fail");
    expect(result.evidence).toContain("fails again on the single re-run");
    // Base test, PR test attempt 1, PR test re-run.
    expect(requests.filter((request) => stepOf(request) === "npm run test")).toHaveLength(3);
  });

  it("reports a PR failure that passes on the re-run as inconclusive", async () => {
    const cwd = project({ scripts: { test: "vitest run" } });
    const { run, requests } = sequenceRunner([
      passed, // base install
      passed, // base build
      passed, // base test
      passed, // pr install
      passed, // pr build
      failed, // pr test, attempt 1
      passed, // pr install (re-run)
      passed, // pr build (re-run)
      passed, // pr test (re-run) passes: flaky
    ]);
    const result = await runBuildTestCheck(contextFor(cwd), {
      runCommand: run,
      readBaseFile: readBaseFrom(),
    });
    expect(result.status).toBe("unknown");
    expect(result.evidence).toContain("flaky");
    expect(requests.filter((request) => stepOf(request) === "npm run test")).toHaveLength(3);
  });

  it("does not re-run a PR run that timed out", async () => {
    const cwd = project({ scripts: { test: "vitest run" } });
    const { run, requests } = sequenceRunner([
      passed, // base install
      passed, // base build
      passed, // base test
      passed, // pr install
      passed, // pr build
      timedOut, // pr test: killed by the limit
    ]);
    const result = await runBuildTestCheck(contextFor(cwd), {
      runCommand: run,
      readBaseFile: readBaseFrom(),
    });
    expect(result.status).toBe("unknown");
    expect(result.evidence).toContain("time limit");
    // Base test and PR test only: a timed-out run is not re-run.
    expect(requests.filter((request) => stepOf(request) === "npm run test")).toHaveLength(2);
  });

  it("reports zero tests as inconclusive, and does not re-run", async () => {
    const cwd = project({ scripts: { test: "vitest run" } });
    const { run, requests } = sequenceRunner([
      passed, // base install
      passed, // base build
      passed, // base test: produced output
      passed, // pr install
      passed, // pr build
      silent, // pr test: exit 0, no output at all
    ]);
    const result = await runBuildTestCheck(contextFor(cwd), {
      runCommand: run,
      readBaseFile: readBaseFrom(),
    });
    expect(result.status).toBe("unknown");
    expect(result.evidence).toContain("zero tests ran");
    expect(requests.filter((request) => stepOf(request) === "npm run test")).toHaveLength(2);
  });

  it("reports an app with no test script anywhere as inconclusive, without running", async () => {
    const cwd = project({ scripts: { build: "tsc -p ." } });
    const { run, requests } = sequenceRunner([]);
    const result = await runBuildTestCheck(contextFor(cwd), {
      runCommand: run,
      readBaseFile: readBaseFrom({ manifest: baseManifest({ build: "tsc -p ." }) }),
    });
    expect(result.status).toBe("unknown");
    expect(result.evidence).toContain("no tests to run");
    expect(requests).toEqual([]);
  });

  it("reports a missing base-ref manifest as inconclusive", async () => {
    const cwd = project({ scripts: { test: "vitest run" } });
    const { run, requests } = sequenceRunner([]);
    const result = await runBuildTestCheck(contextFor(cwd), {
      runCommand: run,
      readBaseFile: async () => ({ ok: false, detail: "path does not exist in main" }),
    });
    expect(result.status).toBe("unknown");
    expect(result.evidence).toContain("could not be read");
    expect(requests).toEqual([]);
  });

  it("reports a missing lockfile as inconclusive", async () => {
    const cwd = project({ scripts: { test: "vitest run" }, lockfile: false });
    const { run, requests } = sequenceRunner([]);
    const result = await runBuildTestCheck(contextFor(cwd), {
      runCommand: run,
      readBaseFile: readBaseFrom(),
    });
    expect(result.status).toBe("unknown");
    expect(result.evidence).toContain("npm ci");
    expect(requests).toEqual([]);
  });

  it("runs the configured commands, with the configured time limit", async () => {
    const cwd = project({ scripts: { test: "vitest run" } });
    const { run, requests } = sequenceRunner([]);
    await runBuildTestCheck(contextFor(cwd), {
      runCommand: run,
      readBaseFile: readBaseFrom(),
      env: env({
        FLAMA_BUILD_COMMAND: "make build",
        FLAMA_TEST_COMMAND: "make check",
        FLAMA_BUILD_TEST_TIMEOUT_MS: "4321",
      }),
    });
    expect(requests.filter((request) => request.command === "make build")).toHaveLength(2);
    expect(requests.filter((request) => request.command === "make check")).toHaveLength(2);
    expect(requests.every((request) => request.timeoutMs === 4321)).toBe(true);
  });

  it("gives child processes the allowlisted environment, and nothing else", async () => {
    const cwd = project({ scripts: { test: "vitest run" } });
    const { run, requests } = sequenceRunner([]);
    await runBuildTestCheck(contextFor(cwd), {
      runCommand: run,
      readBaseFile: readBaseFrom(),
      env: env({
        FLAMA_CACHE_DIR: "/home/tester/.cache/flama",
        FLAMA_OFFLINE: "1",
        NPM_TOKEN: "npm-secret",
        NODE_AUTH_TOKEN: "node-secret",
        GITHUB_TOKEN: "gh-secret",
        AWS_SECRET_ACCESS_KEY: "aws-secret",
        SSH_AUTH_SOCK: "/tmp/ssh-agent",
      }),
    });
    for (const request of requests) {
      expect(request.env["PATH"]).toBe("/usr/bin");
      expect(request.env["HOME"]).toBe("/home/tester");
      expect(request.env["NPM_TOKEN"]).toBeUndefined();
      expect(request.env["NODE_AUTH_TOKEN"]).toBeUndefined();
      expect(request.env["GITHUB_TOKEN"]).toBeUndefined();
      expect(request.env["AWS_SECRET_ACCESS_KEY"]).toBeUndefined();
      expect(request.env["SSH_AUTH_SOCK"]).toBeUndefined();
      // Not even Flama's own switches leak into the child.
      expect(Object.keys(request.env).every((key) => !key.startsWith("FLAMA"))).toBe(true);
    }
  });

  it("writes outcomes as files, holds no output text, and derives from the files", async () => {
    const cwd = project({ scripts: { test: "vitest run" } });
    const workRoot = mkdtempSync(join(tmpdir(), "flama-build-test-work-"));
    tempDirs.push(workRoot);
    let outcomeKeys: string[] | undefined;
    let testCalls = 0;
    const { run } = conditionalRunner((request) => {
      // On the PR's test command (the second `npm run test`), every earlier
      // outcome file exists: read them back the way the verdict is.
      if (stepOf(request) === "npm run test" && outcomeKeys === undefined) {
        testCalls += 1;
        if (testCalls === 2) {
          const runDir = join(workRoot, readdirSync(workRoot)[0] as string);
          const outcomes = join(runDir, "flama-outcomes");
          const files = readdirSync(outcomes).sort();
          // base install/build/test + pr install/build = five by now.
          expect(files.length).toBeGreaterThanOrEqual(5);
          outcomeKeys = Object.keys(
            JSON.parse(readFileSync(join(outcomes, files[0] as string), "utf8")) as object,
          ).sort();
        }
      }
      return undefined;
    });
    const result = await runBuildTestCheck(contextFor(cwd), {
      runCommand: run,
      readBaseFile: readBaseFrom(),
      workRoot,
    });
    expect(result.status).toBe("pass");
    // The outcome file carries exactly the verdict's inputs: exit code and
    // flags. There is no field any test output could land in.
    expect(outcomeKeys).toEqual([
      "attempt",
      "command",
      "crashed",
      "exitCode",
      "outputBytes",
      "side",
      "step",
      "timedOut",
    ]);
  });

  it("passes with the working tree copied into both throwaway trees", async () => {
    const cwd = project({ scripts: { test: "vitest run" } });
    writeFileSync(join(cwd, "index.js"), "module.exports = 1;\n");
    const copies: string[] = [];
    const { run } = conditionalRunner((request) => {
      if (request.args?.[0] === "ci" && !copies.includes(request.cwd)) {
        copies.push(request.cwd);
        expect(existsSync(join(request.cwd, "index.js"))).toBe(true);
      }
      return undefined;
    });
    const result = await runBuildTestCheck(contextFor(cwd), {
      runCommand: run,
      readBaseFile: readBaseFrom(),
    });
    expect(result.status).toBe("pass");
    expect(copies).toHaveLength(2);
  });

  it("reports unknown when an outcome file cannot be read back", async () => {
    const cwd = project({ scripts: { test: "vitest run" } });
    const workRoot = mkdtempSync(join(tmpdir(), "flama-build-test-work-"));
    tempDirs.push(workRoot);
    // A store that writes to the real disk and then cannot read anything back.
    const unreadable: OutcomeStore = {
      write: (dir, record) => fileOutcomeStore.write(dir, record),
      read: () => undefined,
    };
    const { run, requests } = sequenceRunner([]);
    const result = await runBuildTestCheck(contextFor(cwd), {
      runCommand: run,
      readBaseFile: readBaseFrom(),
      outcomes: unreadable,
      workRoot,
    });
    // Not a pass: nothing was verified, and the base side stopped at its
    // install, so the PR side is not even run.
    expect(result.status).toBe("unknown");
    expect(result.evidence).toContain("could not be read back");
    expect(requests).toHaveLength(1);
  });

  it("reports unknown when the outcome file on disk is corrupt", async () => {
    const cwd = project({ scripts: { test: "vitest run" } });
    const workRoot = mkdtempSync(join(tmpdir(), "flama-build-test-work-"));
    tempDirs.push(workRoot);
    // Writes for real, then damages the file the way a truncated or half
    // flushed disk would.
    const corrupting: OutcomeStore = {
      write: (dir, record) => {
        fileOutcomeStore.write(dir, record);
        writeFileSync(
          join(
            dir,
            "flama-outcomes",
            `${record.side}.${record.step}.${String(record.attempt)}.json`,
          ),
          '{"side": "pr", "step": "te',
        );
      },
      read: (dir, record) => fileOutcomeStore.read(dir, record),
    };
    const { run, requests } = sequenceRunner([]);
    const result = await runBuildTestCheck(contextFor(cwd), {
      runCommand: run,
      readBaseFile: readBaseFrom(),
      outcomes: corrupting,
      workRoot,
    });
    expect(result.status).toBe("unknown");
    expect(result.evidence).toContain("could not be read back");
    expect(requests).toHaveLength(1);
  });

  it("reports unknown when the PR side's test outcome is lost, and does not re-run", async () => {
    const cwd = project({ scripts: { test: "vitest run" } });
    const workRoot = mkdtempSync(join(tmpdir(), "flama-build-test-work-"));
    tempDirs.push(workRoot);
    // Everything reads back until the PR's test step, whose file goes missing.
    const losingOne: OutcomeStore = {
      write: (dir, record) => fileOutcomeStore.write(dir, record),
      read: (dir, record) =>
        record.side === "pr" && record.step === "test"
          ? undefined
          : fileOutcomeStore.read(dir, record),
    };
    const { run, requests } = sequenceRunner([]);
    const result = await runBuildTestCheck(contextFor(cwd), {
      runCommand: run,
      readBaseFile: readBaseFrom(),
      outcomes: losingOne,
      workRoot,
    });
    // The base side passed, so the PR ran; the lost outcome is a hole, not a
    // pass, and not a break either — and it is not re-run.
    expect(result.status).toBe("unknown");
    expect(result.evidence).toContain("could not be read back");
    expect(requests.filter((request) => stepOf(request) === "npm run test")).toHaveLength(2);
  });

  it("reports unknown when the outcome file cannot be written at all", async () => {
    const cwd = project({ scripts: { test: "vitest run" } });
    const refusing: OutcomeStore = {
      write: () => {
        throw new Error("ENOSPC: no space left on device");
      },
      read: () => undefined,
    };
    const { run, requests } = sequenceRunner([]);
    const result = await runBuildTestCheck(contextFor(cwd), {
      runCommand: run,
      readBaseFile: readBaseFrom(),
      outcomes: refusing,
    });
    expect(result.status).toBe("unknown");
    expect(result.evidence).toContain("could not be read back");
    expect(requests).toHaveLength(1);
  });

  it("records what a lost outcome looked like in the log, and never claims a pass", async () => {
    const cwd = project({ scripts: { test: "vitest run" } });
    const lines: string[] = [];
    const { run } = sequenceRunner([]);
    const result = await runBuildTestCheck(
      { ...contextFor(cwd), log: (line: string) => lines.push(line) },
      {
        runCommand: run,
        readBaseFile: readBaseFrom(),
        outcomes: { write: () => undefined, read: () => undefined },
      },
    );
    expect(result.status).toBe("unknown");
    expect(lines.some((line) => line.includes("could not be read back"))).toBe(true);
  });
});
