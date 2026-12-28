/**
 * Integration tests that run the **compiled CLI** as a real subprocess.
 *
 * Everything below goes through `node dist/cli.js`: argument parsing, package
 * resolution against fixture packages, API-surface extraction, comparison,
 * cache handling, output rendering and the process exit code. Nothing is
 * stubbed or dependency-injected — if the wiring between the command layer and
 * the pipeline is wrong, these tests fail even though the unit tests pass.
 *
 * Hermeticity rules:
 * - every test runs in its own host project under the OS temp directory, with
 *   fixture packages copied into its `node_modules`;
 * - every test runs in its own cache directory via `FLAMA_CACHE_DIR`, so no
 *   run can read (or poison) another run's cache;
 * - no test touches the network: every invocation runs with `FLAMA_OFFLINE=1`,
 *   so a version that is not installed in the host project's `node_modules`
 *   cannot reach registry.npmjs.org — it is reported instead (candidates are
 *   local directories, passed with `--candidate-dir`). The one exception is the
 *   `registry downloads` section at the bottom, which points `--registry` at the
 *   loopback fake registry from `core/fake-registry.ts`: still no real network.
 *
 * Runtime budget: one CLI invocation costs ~150-400 ms (module startup,
 * better-sqlite3 and ts-morph dominate), so each test performs at most two
 * invocations and stays well under a second.
 *
 * These tests exercise `dist/cli.js`, which the vitest global setup keeps
 * current (see `src/test-global-setup.ts`): editing a source file and running
 * `npx vitest run` rebuilds first, so a green run always describes the code in
 * this checkout.
 */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startFakeRegistry, type TarballFiles } from "./core/fake-registry.js";
import type { CheckRunReport } from "./types.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const FIXTURES_DIR = resolve(REPO_ROOT, "tests", "fixtures");
const CLI_SCRIPT = resolve(REPO_ROOT, "dist", "cli.js");

/** Temp root holding the CLI shim and every host project. */
let sandbox: string;
/** Path to the executable shim used for every invocation. */
let cliShim: string;

beforeAll(() => {
  // The build is handled by the vitest global setup (see src/test-global-setup.ts);
  // this guard only covers the case where that setup did not run.
  if (!existsSync(CLI_SCRIPT)) {
    const build = spawnSync("npm", ["run", "build"], { cwd: REPO_ROOT, encoding: "utf8" });
    if (build.status !== 0) {
      throw new Error(`npm run build failed:\n${build.stdout}\n${build.stderr}`);
    }
  }
  sandbox = mkdtempSync(join(tmpdir(), "flama-it-"));
  // Run through a symlink, like the shim npm creates on install, so the
  // "was I invoked directly?" detection is exercised as well.
  cliShim = join(sandbox, "flama");
  symlinkSync(CLI_SCRIPT, cliShim);
  chmodSync(CLI_SCRIPT, 0o755);
  createHostProjects();
}, 60_000);

afterAll(() => {
  rmSync(sandbox ?? "", { recursive: true, force: true });
});

/** Result of one CLI invocation. */
interface CliRun {
  /** Process exit code. */
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs the compiled CLI in `cwd` with a brand-new cache directory. */
function runCli(args: readonly string[], cwd: string): CliRun {
  return runCliWithCache(args, cwd, mkdtempSync(join(sandbox, "cache-")));
}

/** Runs the compiled CLI in `cwd` with an explicitly chosen cache directory. */
function runCliWithCache(
  args: readonly string[],
  cwd: string,
  cacheDir: string,
  extraEnv: Readonly<Record<string, string>> = {},
): CliRun {
  const result = spawnSync(process.execPath, [cliShim, ...args], {
    cwd,
    encoding: "utf8",
    // Colour depends on the TTY; forcing it off keeps assertions stable in a
    // terminal and in CI alike. FLAMA_OFFLINE keeps every run hermetic: the
    // tests that need a candidate pass `--candidate-dir`, and a version that is
    // not installed must be reported rather than downloaded from the real npm.
    env: {
      ...process.env,
      FLAMA_CACHE_DIR: cacheDir,
      FORCE_COLOR: "0",
      NO_COLOR: "1",
      FLAMA_OFFLINE: "1",
      ...extraEnv,
    },
    timeout: 30_000,
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

/**
 * Creates an isolated host project with each fixture copied into its
 * `node_modules`, so the resolver has real packages to read.
 *
 * @param installed maps a package name to the fixture directory to install.
 */
function createHostProject(installed: Readonly<Record<string, string>>): string {
  const project = mkdtempSync(join(sandbox, "host-"));
  const dependencies: Record<string, string> = {};
  for (const [name, fixtureDir] of Object.entries(installed)) {
    const target = join(project, "node_modules", ...name.split("/"));
    mkdirSync(join(target, ".."), { recursive: true });
    cpSync(resolve(FIXTURES_DIR, fixtureDir), target, { recursive: true });
    const manifest = JSON.parse(readFileSync(join(target, "package.json"), "utf8")) as {
      version: string;
    };
    dependencies[name] = `^${manifest.version}`;
  }
  writeFileSync(
    join(project, "package.json"),
    `${JSON.stringify({ name: "host-app", version: "1.0.0", dependencies }, null, 2)}\n`,
  );
  return project;
}

/** Host projects, built once in `beforeAll`: copying fixtures per test would dominate the runtime. */
let hostMinor: string;
let hostPatch: string;
let hostUntyped: string;
let hostGenerics: string;
let hostDefault: string;
let hostUpgrade: string;
let hostMinorAndUpgrade: string;
let hostRename: string;
let hostBrokenManifest: string;
let hostEmpty: string;

/** Builds every host project once. */
function createHostProjects(): void {
  hostMinor = createHostProject({ "fixture-minor": "fixture-minor-v1" });
  hostPatch = createHostProject({ "fixture-patch": "fixture-patch-v1" });
  hostUntyped = createHostProject({ "fixture-untyped": "fixture-untyped-v1" });
  hostGenerics = createHostProject({ "fixture-generics": "fixture-generics-v1" });
  hostDefault = createHostProject({ "fixture-default": "fixture-default-v1" });
  hostUpgrade = createHostProject({ "fixture-upgrade": "fixture-upgrade-v1" });
  hostRename = createHostProject({ "fixture-rename": "fixture-rename-v1" });
  hostBrokenManifest = createHostProject({ "fixture-minor": "fixture-minor-v1" });
  hostMinorAndUpgrade = createHostProject({
    "fixture-minor": "fixture-minor-v1",
    "fixture-upgrade": "fixture-upgrade-v1",
  });
  hostEmpty = createHostProject({});
}

/** Absolute path of a fixture directory. */
function fixtureDir(name: string): string {
  return resolve(FIXTURES_DIR, name);
}

/** `verify <spec>` with `--candidate-dir` pointing at a fixture. */
function verifyAgainst(spec: string, candidate: string, ...extra: readonly string[]): string[] {
  return ["verify", spec, "--candidate-dir", fixtureDir(candidate), ...extra];
}

describe("compiled CLI — safe upgrades exit 0", () => {
  it("reports a minor version bump with no breaking changes as safe", () => {
    const run = runCli(verifyAgainst("fixture-minor@1.1.0", "fixture-minor-v2"), hostMinor);

    expect(run.status).toBe(0);
    expect(run.stdout).toContain("No API breakage found: fixture-minor 1.0.0 -> 1.1.0");
    expect(run.stdout).toContain("No breaking changes were detected");
    expect(run.stderr).toBe("");
  });

  it("reports a patch release containing only type corrections as safe", () => {
    const run = runCli(verifyAgainst("fixture-patch@2.0.1", "fixture-patch-v2"), hostPatch);

    expect(run.status).toBe(0);
    expect(run.stdout).toContain("No API breakage found: fixture-patch 2.0.0 -> 2.0.1");
    expect(run.stdout).toContain("No breaking changes were detected");
  });

  it("handles a package that ships no types at all", () => {
    const run = runCli(verifyAgainst("fixture-untyped@0.2.0", "fixture-untyped-v2"), hostUntyped);

    expect(run.status).toBe(0);
    expect(run.stdout).toContain("No API breakage found: fixture-untyped 0.1.0 -> 0.2.0");
    expect(run.stdout).toContain("No breaking changes were detected");
  });

  it("handles complex generics without reporting additions as breaking", () => {
    const run = runCli(
      verifyAgainst("fixture-generics@3.1.0", "fixture-generics-v2"),
      hostGenerics,
    );

    expect(run.status).toBe(0);
    expect(run.stdout).toContain("No API breakage found: fixture-generics 3.0.0 -> 3.1.0");
    // Additions are informational; a safe report must not contain a table.
    expect(run.stdout).not.toContain("Category");
  });

  it("compares a package whose only export is a default export and exits 0", () => {
    // Default exports are extracted under their own name, so the surfaces are
    // real and the unchanged signature compares as safe.
    const run = runCli(verifyAgainst("fixture-default@1.1.0", "fixture-default-v2"), hostDefault);

    expect(run.status).toBe(0);
    expect(run.stdout).toContain("No API breakage found: fixture-default 1.0.0 -> 1.1.0");
    expect(run.stdout).toContain("No breaking changes were detected");
  });
});

describe("compiled CLI — same-version comparisons exit 2", () => {
  it("exits 2 when the target version is the installed version", () => {
    // Comparing a package with itself proves nothing: "safe" here is a false
    // pass, so the result is inconclusive.
    const run = runCli(["verify", "fixture-upgrade@1.0.0"], hostUpgrade);

    expect(run.status).toBe(2);
    expect(run.stdout).toContain("Could not verify: fixture-upgrade 1.0.0 -> 1.0.0");
    expect(run.stdout).toContain("both sides are version 1.0.0");
    expect(run.stdout).not.toMatch(/no api breakage/i);
  });
});

describe("compiled CLI — breaking changes exit 1", () => {
  it("reports breaking changes for a major version bump and exits 1", () => {
    const run = runCli(verifyAgainst("fixture-upgrade@2.0.0", "fixture-upgrade-v2"), hostUpgrade);

    expect(run.status).toBe(1);
    expect(run.stdout).toContain("Breaking changes detected: fixture-upgrade 1.0.0 -> 2.0.0");
    expect(run.stdout).toContain("3 breaking changes found");
    expect(run.stdout).toContain("removedFn");
    expect(run.stdout).toContain("changedFn");
    expect(run.stdout).toContain("Widget");
    expect(run.stdout).toContain("removed");
    // A breaking run must not be indistinguishable from a safe one.
    expect(run.stdout).not.toContain("No API breakage found");
  });

  it("exits 1 for the whole run when one package of several is breaking", () => {
    const run = runCli(
      [
        "verify",
        "fixture-minor@1.0.0",
        "fixture-upgrade@2.0.0",
        "--candidate-dir",
        fixtureDir("fixture-upgrade-v2"),
      ],
      hostMinorAndUpgrade,
    );

    expect(run.status).toBe(1);
    expect(run.stdout).toContain("Summary:");
    // fixture-minor@1.0.0 is a same-version comparison (inconclusive, never a
    // false "safe"), fixture-upgrade is breaking.
    expect(run.stdout).toContain("Could not verify: fixture-minor 1.0.0 -> 1.0.0");
    expect(run.stdout).toContain("Breaking changes detected: fixture-upgrade 1.0.0 -> 2.0.0");
  });

  it("reports every breaking change, not just the first one", () => {
    const run = runCli(
      verifyAgainst("fixture-upgrade@2.0.0", "fixture-upgrade-v2", "--json"),
      hostUpgrade,
    );
    const parsed = JSON.parse(run.stdout) as {
      breakingChanges: readonly { symbol: string }[];
    };

    expect(run.status).toBe(1);
    expect(parsed.breakingChanges).toHaveLength(3);
  });

  it("reports a renamed export as a breaking change, not as a plain removal", () => {
    // `sendNotification` became `notifyUser` with an identical signature: the
    // comparator must pair the two up instead of reporting a removal *and* an
    // addition, or the report would double-count one real break.
    const run = runCli(
      verifyAgainst("fixture-rename@2.0.0", "fixture-rename-v2", "--json"),
      hostRename,
    );
    const parsed = JSON.parse(run.stdout) as {
      verdict: { outcome: string; breakingChangeCount?: number };
      breakingChanges: readonly { category: string; symbol: string }[];
    };

    expect(run.status).toBe(1);
    expect(parsed.verdict).toEqual({ outcome: "unsafe", breakingChangeCount: 1 });
    expect(parsed.breakingChanges).toEqual([
      expect.objectContaining({
        category: "renamed",
        previousName: "sendNotification",
        newName: "notifyUser",
      }),
    ]);
    // The new name is not a second breaking change.
    expect(JSON.stringify(parsed.breakingChanges)).not.toContain('"added"');

    const human = runCli(verifyAgainst("fixture-rename@2.0.0", "fixture-rename-v2"), hostRename);
    expect(human.stdout).toContain("1 breaking change found.");
    expect(human.stdout).toContain("sendNotification");
    expect(human.stdout).toContain("notifyUser");
  });
});

describe("compiled CLI — broken inputs exit 2", () => {
  it("exits 2 when the installed package's manifest is corrupt", () => {
    // A half-written or hand-edited package.json in node_modules must produce
    // an error verdict, never a "safe" one.
    writeFileSync(join(hostBrokenManifest, "node_modules", "fixture-minor", "package.json"), "{");

    const run = runCli(
      verifyAgainst("fixture-minor@1.1.0", "fixture-minor-v2"),
      hostBrokenManifest,
    );

    expect(run.status).toBe(2);
    expect(run.stdout).toContain("Verification failed: fixture-minor 1.0.0 -> 1.1.0");
    // The parse failure is surfaced instead of being swallowed as "safe".
    expect(run.stdout).toContain("JSON");
    expect(run.stdout).not.toContain("safe");
  });

  it("exits 2 with parseable JSON when the installed manifest is corrupt", () => {
    const run = runCli(
      verifyAgainst("fixture-minor@1.1.0", "fixture-minor-v2", "--json"),
      hostBrokenManifest,
    );
    const parsed = JSON.parse(run.stdout) as {
      verdict: { outcome: string; message?: string };
      breakingChanges: unknown[];
    };

    expect(run.status).toBe(2);
    expect(parsed.verdict.outcome).toBe("error");
    expect(parsed.breakingChanges).toEqual([]);
  });
});

describe("compiled CLI — error handling exits 2", () => {
  it("exits 2 when the installed version cannot be determined", () => {
    const run = runCli(["verify", "not-installed@1.0.0"], hostEmpty);

    expect(run.status).toBe(2);
    expect(run.stdout).toContain("Verification failed: not-installed unknown -> 1.0.0");
    expect(run.stdout).toContain("Could not determine the installed version of 'not-installed'");
    expect(run.stderr).toBe("");
  });

  it("exits 2 (not 1) for an invalid package spec", () => {
    // Exit code 1 is the CI signal for "breaking changes"; a malformed
    // invocation must never look like a completed analysis.
    const run = runCli(["verify", "lodash"], hostEmpty);

    expect(run.status).toBe(2);
    expect(run.stderr).toContain("invalid package spec 'lodash'");
    expect(run.stderr).toContain("--help");
    expect(run.stdout).toBe("");
  });

  it("exits 2 (not 1) for an unknown option", () => {
    const run = runCli(["verify", "--bogus", "lodash@2.0.0"], hostEmpty);

    expect(run.status).toBe(2);
    expect(run.stderr).toContain("unknown option");
  });

  it("exits 2 (not 1) when no package spec is given", () => {
    const run = runCli(["verify"], hostEmpty);

    expect(run.status).toBe(2);
    expect(run.stderr).toContain("missing required argument");
  });

  it("exits 2 when the candidate directory does not exist", () => {
    const run = runCli(verifyAgainst("fixture-minor@1.1.0", "no-such-fixture"), hostMinor);

    expect(run.status).toBe(2);
    expect(run.stdout).toContain("Verification failed: fixture-minor 1.0.0 -> 1.1.0");
    expect(run.stdout).toContain("does not exist");
  });

  it("exits 2 when the candidate version is not installed and may not be fetched", () => {
    // Offline: 9.9.9 does not exist in the host project and may not be
    // downloaded. Nothing was compared, so this must not look like a pass.
    const run = runCli(["verify", "fixture-minor@9.9.9"], hostMinor);

    expect(run.status).toBe(2);
    expect(run.stdout).toContain("no network access is allowed");
    expect(run.stdout).toContain("the installed copy declares 1.0.0");
    expect(run.stdout).toContain("not compared");
    expect(run.stdout).not.toMatch(/safe/);
  });

  it("exits 2 when one package of a multi-package run fails", () => {
    const run = runCli(
      [
        "verify",
        "fixture-minor@1.0.0",
        "not-installed@2.0.0",
        "--candidate-dir",
        fixtureDir("fixture-upgrade-v2"),
      ],
      hostMinor,
    );

    expect(run.status).toBe(2);
    expect(run.stdout).toContain("Could not verify: fixture-minor 1.0.0 -> 1.0.0");
    expect(run.stdout).toContain("Verification failed: not-installed unknown -> 2.0.0");
  });

  it("exits 2 with a clear message when the cache database is corrupted", () => {
    const cacheDir = mkdtempSync(join(sandbox, "corrupt-cache-"));
    writeFileSync(join(cacheDir, "flama.db"), "this is definitely not a sqlite database");

    const run = runCliWithCache(["verify", "fixture-upgrade@1.0.0"], hostUpgrade, cacheDir);

    expect(run.status).toBe(2);
    expect(`${run.stdout}${run.stderr}`).toContain("unexpected error");
  });

  it("recovers when a cache directory is reused after being wiped", () => {
    const cacheDir = mkdtempSync(join(sandbox, "reused-cache-"));
    const args = verifyAgainst("fixture-minor@1.1.0", "fixture-minor-v2");

    const cold = runCliWithCache(args, hostMinor, cacheDir);
    const warm = runCliWithCache(args, hostMinor, cacheDir);
    // Simulate a wiped/expired cache directory.
    rmSync(join(cacheDir, "flama.db"), { force: true });
    const afterWipe = runCliWithCache(args, hostMinor, cacheDir);

    expect(cold.status).toBe(0);
    expect(warm.stdout).toBe(cold.stdout);
    expect(afterWipe.status).toBe(0);
    expect(afterWipe.stdout).toBe(cold.stdout);
  });
});

describe("compiled CLI — machine-readable JSON output", () => {
  it("emits a single parseable result object with --json", () => {
    const run = runCli(
      verifyAgainst("fixture-minor@1.1.0", "fixture-minor-v2", "--json"),
      hostMinor,
    );

    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({
      packageName: "fixture-minor",
      currentVersion: "1.0.0",
      candidateVersion: "1.1.0",
      verdict: { outcome: "safe" },
      breakingChanges: [],
    });
  });

  it("emits parseable JSON describing breaking changes", () => {
    const run = runCli(
      verifyAgainst("fixture-upgrade@2.0.0", "fixture-upgrade-v2", "--json"),
      hostUpgrade,
    );

    expect(run.status).toBe(1);
    const parsed = JSON.parse(run.stdout) as {
      verdict: { outcome: string; breakingChangeCount?: number };
      breakingChanges: readonly { category: string; symbol: string; description: string }[];
    };
    expect(parsed.verdict).toEqual({ outcome: "unsafe", breakingChangeCount: 3 });
    expect(parsed.breakingChanges).toHaveLength(3);
    for (const change of parsed.breakingChanges) {
      expect(change.symbol.length).toBeGreaterThan(0);
      expect(change.description.length).toBeGreaterThan(0);
      expect(["removed", "modified", "renamed"]).toContain(change.category);
    }
    expect(parsed.breakingChanges.map((change) => change.symbol)).toEqual(
      expect.arrayContaining(["removedFn", "changedFn", "Widget"]),
    );
  });

  it("emits parseable JSON for an error verdict", () => {
    const run = runCli(["verify", "not-installed@1.0.0", "--json"], hostEmpty);

    expect(run.status).toBe(2);
    const parsed = JSON.parse(run.stdout) as {
      verdict: { outcome: string; message?: string };
      breakingChanges: unknown[];
    };
    expect(parsed.verdict.outcome).toBe("error");
    expect(parsed.verdict.message?.length).toBeGreaterThan(0);
    expect(parsed.breakingChanges).toEqual([]);
  });

  it("emits a JSON array for a multi-package run", () => {
    // Both targets equal the installed versions, so both results are
    // inconclusive (a same-version comparison proves nothing) and the run
    // exits 2.
    const run = runCli(
      ["verify", "fixture-minor@1.0.0", "fixture-upgrade@1.0.0", "--json"],
      hostMinorAndUpgrade,
    );

    expect(run.status).toBe(2);
    const parsed = JSON.parse(run.stdout) as unknown[];
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(2);
    for (const entry of parsed) {
      expect(entry).toMatchObject({ verdict: { outcome: "inconclusive" } });
    }
  });

  it("writes nothing but JSON to stdout in JSON mode", () => {
    const run = runCli(
      verifyAgainst("fixture-minor@1.1.0", "fixture-minor-v2", "--json"),
      hostMinor,
    );

    expect(run.stdout.startsWith("{")).toBe(true);
    expect(run.stdout.trimEnd().endsWith("}")).toBe(true);
    // No colour escapes, no table borders, no progress noise on stdout.
    expect(run.stdout).not.toContain("\u001b[");
    expect(run.stdout).not.toContain("│");
    expect(run.stderr).toBe("");
    expect(() => JSON.parse(run.stdout)).not.toThrow();
  });
});

describe("compiled CLI — top level behaviour", () => {
  it("prints help and exits 0 for --help", () => {
    const run = runCli(["--help"], hostEmpty);

    expect(run.status).toBe(0);
    expect(run.stdout).toContain("Usage: ");
    expect(run.stdout).toContain("verify");
  });

  it("documents registry downloads and --candidate-dir in the verify help", () => {
    const run = runCli(["verify", "--help"], hostEmpty);

    expect(run.status).toBe(0);
    expect(run.stdout).toContain("--candidate-dir <dir>");
    expect(run.stdout).toMatch(/downloaded from the registry/i);
    expect(run.stdout).toContain("FLAMA_OFFLINE");
    // The stale promise that fetching was unimplemented must be gone.
    expect(run.stdout).not.toMatch(/not implemented/i);

    const lines = run.stdout.split("\n").filter((line) => line.trim() !== "");
    const duplicates = lines.filter((line, i) => lines.indexOf(line) !== i);
    expect(duplicates).toEqual([]);
  });

  it("prints the version and exits 0", () => {
    const run = runCli(["--version"], hostEmpty);

    expect(run.status).toBe(0);
    expect(run.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("prints help and exits 0 with no arguments", () => {
    const run = runCli([], hostEmpty);

    expect(run.status).toBe(0);
    expect(run.stdout).toContain("Usage: ");
  });

  it("prints pipeline progress on stderr when --verbose is used", () => {
    const run = runCli(
      verifyAgainst("fixture-minor@1.1.0", "fixture-minor-v2", "--verbose"),
      hostMinor,
    );

    expect(run.status).toBe(0);
    expect(run.stderr).toContain("Resolving");
    expect(run.stderr).toContain("Comparing");
  });
});

/**
 * Runs the compiled CLI and waits for it asynchronously.
 *
 * Needed for the registry tests: the fake registry lives in *this* process, and
 * {@link runCli}'s `spawnSync` would block the event loop it runs on, so the
 * child's request would never be answered.
 */
function runCliAsync(
  args: readonly string[],
  cwd: string,
  cacheDir: string,
  extraEnv: Readonly<Record<string, string>> = {},
): Promise<CliRun> {
  return new Promise((resolveRun, rejectRun) => {
    // Hermetic: a developer who has FLAMA_OFFLINE=1 exported must not turn
    // the download off here, or these tests would fail for reasons that have
    // nothing to do with what they check.
    const inherited: NodeJS.ProcessEnv = { ...process.env };
    delete inherited["FLAMA_OFFLINE"];
    const child = spawn(process.execPath, [cliShim, ...args], {
      cwd,
      env: {
        ...inherited,
        FLAMA_CACHE_DIR: cacheDir,
        FORCE_COLOR: "0",
        NO_COLOR: "1",
        // Deliberately no FLAMA_OFFLINE: it is presence-based, so a value
        // could not turn it off, and these tests must allow the download.
        ...extraEnv,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectRun(new Error(`flama timed out: ${args.join(" ")}`));
    }, 30_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      rejectRun(error);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolveRun({ status: status ?? -1, stdout, stderr });
    });
  });
}

/** Every file of a fixture directory, ready to be published as a version. */
function fixtureFiles(fixtureName: string): TarballFiles {
  const root = resolve(FIXTURES_DIR, fixtureName);
  const files: TarballFiles = {};
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isFile()) {
      files[entry.name] = readFileSync(join(root, entry.name), "utf8");
    }
  }
  return files;
}

describe("compiled CLI — registry downloads", () => {
  it("downloads a target version that is not installed and reports its breaking changes", async () => {
    const registry = await startFakeRegistry();
    const cacheDir = mkdtempSync(join(sandbox, "cache-registry-"));
    try {
      await registry.addVersion("fixture-upgrade", {
        version: "2.0.0",
        files: fixtureFiles("fixture-upgrade-v2"),
      });

      const run = await runCliAsync(
        ["verify", "fixture-upgrade@2.0.0", "--registry", registry.url],
        hostUpgrade,
        cacheDir,
      );

      // 1.0.0 is installed, 2.0.0 is not: it had to arrive from the registry,
      // and the removal of `removedFn` is a real breaking change.
      expect(run.status).toBe(1);
      expect(run.stdout).toContain("removedFn");
      expect(registry.requestCount("/fixture-upgrade/-/")).toBe(1);

      // The second run must be served from the cache: same verdict, and no
      // second tarball request.
      const cached = await runCliAsync(
        ["verify", "fixture-upgrade@2.0.0", "--registry", registry.url],
        hostUpgrade,
        cacheDir,
      );
      expect(cached.status).toBe(1);
      expect(cached.stdout).toBe(run.stdout);
      expect(registry.requestCount("/fixture-upgrade/-/")).toBe(1);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
      await registry.close().catch(() => undefined);
    }
    // Nothing was injected: the default cache directory glue, retries and
    // timeouts are the ones the real command uses.
  }, 60_000);

  it("reports inconclusive — not an error — when the registry refuses the request", async () => {
    const registry = await startFakeRegistry();
    const cacheDir = mkdtempSync(join(sandbox, "cache-private-"));
    try {
      await registry.addVersion("fixture-upgrade", {
        version: "2.0.0",
        files: fixtureFiles("fixture-upgrade-v2"),
      });
      // A private or token-gated package: every request for it is refused.
      registry.overridePath("/fixture-upgrade", {
        status: 401,
        body: '{"error":"unauthorized"}',
      });

      const run = await runCliAsync(
        ["verify", "fixture-upgrade@2.0.0", "--registry", registry.url],
        hostUpgrade,
        cacheDir,
      );

      // Nothing was compared, and that is the whole message: not a pass, and
      // not "the upgrade broke something" either. docs/output.md quotes this exact
      // rendering, so the header is asserted here.
      expect(run.status).toBe(2);
      expect(run.stdout).toContain("? Could not verify: fixture-upgrade 1.0.0 -> 2.0.0");
      expect(run.stdout).toMatch(/refused the request \(401\/403\)/);
      expect(run.stdout).toContain("This is not a pass");
      expect(run.stdout).not.toContain("Verification failed");
      expect(run.stdout).not.toMatch(/no api breakage/i);
      expect(registry.requestCount("/fixture-upgrade")).toBeGreaterThan(0);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
      await registry.close().catch(() => undefined);
    }
  }, 60_000);

  it("reports inconclusive, not a verdict, when the registry cannot be reached", async () => {
    const cacheDir = mkdtempSync(join(sandbox, "cache-unreachable-"));
    try {
      // Port 1 on the loopback interface refuses connections: nothing was
      // compared, so the run must say so instead of reporting a pass.
      const run = await runCliAsync(
        ["verify", "fixture-upgrade@2.0.0", "--json", "--registry", "http://127.0.0.1:1"],
        hostUpgrade,
        cacheDir,
      );

      expect(run.status).toBe(2);
      expect(run.stdout).not.toMatch(/safe/i);
      expect(JSON.parse(run.stdout)).toMatchObject({ verdict: { outcome: "inconclusive" } });
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  }, 60_000);
});

/**
 * A git repository whose working tree upgrades `count` dependencies against the
 * base commit, so `check --base HEAD` has that many packages to check. Nothing
 * is installed and no network is allowed, which keeps the run to the checks that
 * do not need the packages: enough work to give the run something to be killed
 * between, and nothing that could reach out.
 */
function createUpgradeRepository(count: number): string {
  const repo = mkdtempSync(join(sandbox, "check-repo-"));
  const names = Array.from({ length: count }, (_unused, index) => `pkg-${String(index)}`);
  const git = (...args: readonly string[]): void => {
    execFileSync(
      "git",
      ["-c", "user.email=flama@example.invalid", "-c", "user.name=Flama", ...args],
      { cwd: repo, stdio: "ignore" },
    );
  };
  const commit = (version: string): void => {
    const dependencies = Object.fromEntries(names.map((name) => [name, version]));
    writeFileSync(
      join(repo, "package.json"),
      `${JSON.stringify(
        {
          name: "app",
          version: "1.0.0",
          dependencies,
        },
        null,
        2,
      )}\n`,
    );
    writeFileSync(
      join(repo, "package-lock.json"),
      `${JSON.stringify(
        {
          name: "app",
          lockfileVersion: 3,
          requires: true,
          packages: {
            "": { name: "app", version: "1.0.0", dependencies },
            ...Object.fromEntries(
              names.map((name) => [
                `node_modules/${name}`,
                {
                  version,
                  resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
                  integrity:
                    "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
                },
              ]),
            ),
          },
        },
        null,
        2,
      )}\n`,
    );
  };
  commit("1.0.0");
  git("init", "-q", repo);
  git("add", "-A");
  git("commit", "-qm", "base");
  commit("2.0.0");
  return repo;
}

/**
 * Runs `check` in `cwd` and sends `signal` to the process as soon as its
 * progress output names the `started`-th package — a kill that lands between
 * two checks, which is where a job timeout or an OOM killer really lands.
 *
 * The run cannot be `spawnSync`-ed: watching its output and signalling it needs
 * the event loop free while it runs.
 */
function runCheckSignalled(
  cwd: string,
  args: readonly string[],
  signal: NodeJS.Signals,
  started: number,
  countStarted: (stderr: string) => number = countPackagesStarted,
): Promise<CliRun> {
  return new Promise((settled) => {
    const child = spawn(process.execPath, [cliShim, ...args], {
      cwd,
      env: {
        ...process.env,
        FLAMA_CACHE_DIR: mkdtempSync(join(sandbox, "cache-")),
        FORCE_COLOR: "0",
        NO_COLOR: "1",
        FLAMA_OFFLINE: "1",
      },
    });
    let stdout = "";
    let stderr = "";
    let signalled = false;
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      const packagesStarted = countStarted(stderr);
      if (!signalled && packagesStarted >= started) {
        signalled = true;
        child.kill(signal);
      }
    });
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      settled({ status: -1, stdout, stderr });
    }, 30_000);
    child.on("error", (error: Error) => {
      clearTimeout(timer);
      throw error;
    });
    child.on("close", (status: number | null) => {
      clearTimeout(timer);
      settled({ status: status ?? -1, stdout, stderr });
    });
  });
}

/**
 * A `check` run that is killed — a CI job timeout, an OOM killer, a `Ctrl-C` —
 * has to leave a whole report behind, not half a line of JSON. Nothing else can
 * show that: the guard writes with `writeSync` on a descriptor that is still
 * open, in a process whose event loop is going away, and every one of those is
 * only true in a real process.
 *
 * The run is killed from outside while it is between two packages, which is where
 * these signals really land.
 */
describe("compiled CLI — a check that is killed still reports", () => {
  it("prints a complete JSON report holding the results it had earned", async () => {
    const repo = createUpgradeRepository(60);

    const run = await runCheckSignalled(
      repo,
      ["check", "--base", "HEAD", "--json", "--verbose"],
      "SIGTERM",
      3,
    );

    // The report the run died in the middle of, and it parses: that is the
    // difference between a CI job that can read what was found and one that has
    // to start over.
    const parsed = JSON.parse(run.stdout) as CheckRunReport & { schemaVersion: number };
    expect(run.status).toBe(parsed.exitCode);
    expect(run.status).toBe(2);
    expect(parsed.status).toBe("inconclusive");
    expect(parsed.decision).toBe("review");
    expect(parsed.reasons[0]).toContain("terminated with SIGTERM");

    // Every changed package is in the report, and each one carries an answer for
    // every check: a package missing from the report would read as "nothing to do".
    expect(parsed.packages).toHaveLength(60);
    const checkIds = parsed.packages[0]?.checks.map((result) => result.check);
    for (const pkg of parsed.packages) {
      expect(pkg.checks.map((result) => result.check)).toEqual(checkIds);
    }

    // The results that arrived before the kill are still there...
    const finished = parsed.packages.filter((pkg) =>
      pkg.checks.some((result) => result.status !== "unknown"),
    );
    expect(finished.length).toBeGreaterThan(0);
    expect(finished[0]?.checks.some((result) => result.status === "pass")).toBe(true);
    // ...and nothing that did not run is reported as if it had.
    for (const pkg of finished) {
      for (const result of pkg.checks) {
        if (result.status === "unknown") {
          expect(result.reasons?.join(" ") ?? "").not.toBe("");
        }
      }
    }

    // The packages the run never reached say so, rather than looking checked.
    const unreached = parsed.packages.filter((pkg) =>
      pkg.checks.every((result) => result.status === "unknown"),
    );
    expect(unreached.length).toBeGreaterThan(0);
    expect(unreached[0]?.checks[0]?.reasons?.join(" ")).toContain("stopped before this package");
    expect(unreached[0]?.verdict.verdict).toBe("inconclusive");
  }, 60_000);

  it("prints a report for a reader, not JSON, when the run was not asked for JSON", async () => {
    const repo = createUpgradeRepository(60);

    const run = await runCheckSignalled(repo, ["check", "--base", "HEAD"], "SIGINT", 3);

    // The guard writes what the run would have written for this mode, so a person
    // watching a killed run sees the same report the JSON consumer gets.
    expect(run.status).toBe(2);
    expect(run.stdout).toContain("PR verdict: inconclusive");
    expect(run.stdout).toContain("interrupted with SIGINT");
    expect(run.stdout).not.toContain('"schemaVersion"');
  }, 60_000);

  it("keeps a report for a package it killed half way through", async () => {
    // The kill above lands between packages, which is where a `SIGTERM` usually
    // arrives. This one lands inside the first package, after two of its checks
    // have been answered and journaled: that is the case where the report cannot
    // be built from finished packages alone, and the answers of the package the
    // run died on have to be rebuilt from the journal — a half-checked package
    // that still lists what it did and did not find out.
    const repo = createUpgradeRepository(10);

    const run = await runCheckSignalled(
      repo,
      ["check", "--base", "HEAD", "--json", "--verbose"],
      "SIGTERM",
      2,
      countChecksStarted,
    );

    expect(run.status).toBe(2);
    const parsed = JSON.parse(run.stdout) as CheckRunReport & { schemaVersion: number };
    expect(parsed.status).toBe("inconclusive");
    expect(parsed.reasons[0]).toContain("terminated with SIGTERM");
    expect(parsed.packages).toHaveLength(10);

    // Exactly one package is half answered: the one the signal landed in.
    const half = parsed.packages.filter(
      (pkg) =>
        pkg.checks.some((result) => result.status !== "unknown") &&
        pkg.checks.some((result) => result.status === "unknown"),
    );
    expect(half).toHaveLength(1);
    // At least one answer earned before the signal survived; which check that is
    // depends on how far the run got, and the point is that any of them did.
    expect(
      half[0]?.checks.filter((result) => result.status !== "unknown").length,
    ).toBeGreaterThanOrEqual(1);
    // The answers the run had earned survive the kill; the rest of that package
    // says what stopped it rather than reading as checked.
    for (const result of half[0]?.checks ?? []) {
      if (result.status === "unknown") {
        expect(result.reasons?.join(" ") ?? "").not.toBe("");
      }
    }

    // Every package behind it is named as never reached.
    const unreached = parsed.packages.filter((pkg) =>
      pkg.checks.every((result) => result.status === "unknown"),
    );
    expect(unreached).toHaveLength(9);
    expect(unreached[0]?.checks[0]?.reasons?.join(" ")).toContain("stopped before this package");
  }, 60_000);

  it("keeps the whole report when the pipe's reader is slow to start", async () => {
    // A report of this size is several pipes full. The reader below is a real
    // process that starts two seconds after the run begins, so everything the run
    // writes first lands in a pipe nobody is draining: the descriptor answers
    // `EAGAIN` until the reader catches up. A writer that gives up there leaves a
    // third of the report behind, and a third of a JSON report parses as nothing.
    // It has to be a shell pipeline for the same reason the kill has to be a real
    // process: a Node reader that stops reading has its unread output thrown away
    // when the child exits, which would hide exactly what is being measured.
    const repo = createUpgradeRepository(60);
    const scratch = mkdtempSync(join(sandbox, "pipe-"));
    const file = join(scratch, "report.json");
    const progress = join(scratch, "progress.log");
    const kill = [
      // Killed as soon as it starts checking, so the report is written while the
      // reader is still asleep rather than after it has woken up.
      `node ${shellQuote(cliShim)} check --base HEAD --json --verbose 2>${shellQuote(progress)} &`,
      "cli=$!",
      `{ until grep -q 'checking ' ${shellQuote(progress)}; do sleep 0.05; done; kill -TERM "$cli"; } &`,
      'wait "$cli"',
    ].join("\n");
    const run = spawnSync("sh", ["-c", `( ${kill} ) | ( sleep 2; cat ) > ${shellQuote(file)}`], {
      cwd: repo,
      encoding: "utf8",
      timeout: 90_000,
      env: {
        ...process.env,
        FLAMA_CACHE_DIR: mkdtempSync(join(sandbox, "cache-")),
        FORCE_COLOR: "0",
        NO_COLOR: "1",
        FLAMA_OFFLINE: "1",
      },
    });

    const written = readFileSync(file);
    const report = JSON.parse(written.toString("utf8")) as CheckRunReport & {
      schemaVersion: number;
    };
    // More than one pipe full arrived, which is the whole point: the writer waited
    // out the sleeping reader instead of leaving early.
    expect(written.byteLength).toBeGreaterThan(64 * 1024);
    expect(report.packages).toHaveLength(60);
    expect(report.status).toBe("inconclusive");
    expect(report.reasons[0]).toContain("SIGTERM");
    expect(run.status).toBe(0);
  }, 90_000);
});

/** Counts the packages a run has started, from the line it prints per package. */
function countPackagesStarted(stderr: string): number {
  return (stderr.match(/checking /g) ?? []).length;
}

/**
 * Counts the checks a run has started, from the line `runChecks` prints before
 * each one. Lets a signal land inside a package rather than between packages.
 */
function countChecksStarted(stderr: string): number {
  return (stderr.match(/^checking [a-z][a-z-]*: /gm) ?? []).length;
}

/** Quotes a path for the shell, so spaces and quotes cannot break the command. */
function shellQuote(path: string): string {
  return `'${path.replaceAll("'", `'\\''`)}'`;
}
