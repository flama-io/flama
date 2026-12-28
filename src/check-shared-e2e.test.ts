/**
 * `flama check` on a pull request that changes several packages at once.
 *
 * The real CLI, the real npm and a loopback registry. An `npm` in front of the real
 * one writes down every call, which is what these tests are about: installing,
 * building and testing is done for the pull request, however many packages it
 * changes.
 */

import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { main } from "./cli.js";
import { makeTree, writeFiles, type Files } from "./core/app-tree.test-helper.js";
import { startFakeRegistry, type FakeRegistry } from "./core/fake-registry.js";
import { closeDatabase } from "./storage/database.js";
import type { CheckRunReport } from "./types.js";

const NAMES = ["pad-a", "pad-b", "pad-c"] as const;

let registry: FakeRegistry;
const integrity = new Map<string, string>();
const dirs: string[] = [];
const startedIn = process.cwd();

beforeAll(async () => {
  registry = await startFakeRegistry();
  for (const name of NAMES) {
    for (const version of ["1.0.0", "1.0.1"]) {
      await registry.addVersion(name, {
        version,
        files: {
          "package.json": JSON.stringify({ name, version, main: "index.js", types: "index.d.ts" }),
          "index.js": `exports.version = function version() { return "${version}"; };\n`,
          "index.d.ts": "export declare function version(): string;\n",
        },
      });
    }
    const packument = (await (await fetch(`${registry.url}/${name}`)).json()) as {
      versions: Record<string, { dist: { integrity: string } }>;
    };
    for (const [version, { dist }] of Object.entries(packument.versions)) {
      integrity.set(`${name}@${version}`, dist.integrity);
    }
  }
});

afterEach(() => {
  closeDatabase();
  process.chdir(startedIn);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
afterAll(() => registry.close());

function temp(files: Files = {}): string {
  const dir = makeTree(files);
  dirs.push(dir);
  return dir;
}

/** Moves the first `count` packages to 1.0.1, runs the CLI and lists the npm calls. */
async function check(
  count: number,
  test: string,
  args: readonly string[] = [],
): Promise<{ report: CheckRunReport; calls: string[] }> {
  const manifests = (changed: number): Files => {
    const versions = NAMES.map((name, index) => [name, index < changed ? "1.0.1" : "1.0.0"]);
    const dependencies = Object.fromEntries(versions) as Record<string, string>;
    const packages = Object.fromEntries(
      Object.entries(dependencies).map(([name, version]) => [
        `node_modules/${name}`,
        {
          version,
          resolved: `${registry.url}/${name}/-/${name}-${version}.tgz`,
          integrity: integrity.get(`${name}@${version}`),
        },
      ]),
    );
    const root = { name: "app", version: "1.0.0", dependencies };
    return {
      "package.json": { ...root, main: "index.js", scripts: { build: "node build.js", test } },
      "package-lock.json": {
        name: "app",
        version: "1.0.0",
        lockfileVersion: 3,
        packages: { "": root, ...packages },
      },
    };
  };
  const requires = NAMES.map((name) => `require("${name}").version()`).join(", ");
  const dir = temp({
    ".npmrc": `registry=${registry.url}/\n`,
    "index.js": `module.exports = [${requires}];\n`,
    "build.js": "",
    "test.js": 'console.log(require("./index.js"));\n',
    "fails-on-new.js":
      'console.log("ran"); if (require("./index.js").includes("1.0.1")) process.exit(1);\n',
    ...manifests(0),
  });
  const git = (...args: string[]): void => {
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], {
      cwd: dir,
      stdio: "ignore",
    });
  };
  git("init", "-q");
  git("add", "-A");
  git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
  writeFiles(dir, manifests(count));

  const realNpm = execFileSync("sh", ["-c", "command -v npm"], { encoding: "utf8" }).trim();
  const front = temp();
  const log = join(front, "calls");
  writeFiles(front, {
    calls: "",
    npm: `#!/bin/sh\necho "$1 $2" >> "${log}"\nexec "${realNpm}" "$@"\n`,
  });
  chmodSync(join(front, "npm"), 0o755);
  const cache = mkdtempSync(join(tmpdir(), "flama-shared-cache-"));
  dirs.push(cache);
  vi.stubEnv("PATH", `${front}${delimiter}${process.env["PATH"] ?? ""}`);
  vi.stubEnv("FLAMA_CACHE_DIR", cache);
  vi.stubEnv("HOME", cache);
  let printed = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    printed += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  process.chdir(dir);
  await main([
    "node",
    "flama",
    "check",
    "--base",
    "HEAD",
    "--json",
    "--registry",
    registry.url,
    ...args,
  ]);
  vi.restoreAllMocks();
  return {
    report: JSON.parse(printed) as CheckRunReport,
    calls: readFileSync(log, "utf8").trim().split("\n").sort(),
  };
}

const buildTest = (report: CheckRunReport) =>
  report.packages.map(({ checks }) => checks.find(({ check }) => check === "build-test"));

describe("a pull request that changes several packages", () => {
  it("installs, builds and tests no more often than one that changes a single package", async () => {
    const one = await check(1, "node test.js");
    closeDatabase();
    process.chdir(startedIn);
    vi.unstubAllEnvs();
    const three = await check(3, "node test.js");

    expect(one.report.packages).toHaveLength(1);
    expect(three.report.packages).toHaveLength(3);
    expect(buildTest(three.report).map((result) => result?.status)).toEqual([
      "pass",
      "pass",
      "pass",
    ]);
    expect(one.calls.filter((call) => call.startsWith("ci ")).length).toBeGreaterThan(0);
    expect(one.calls).toContain("run build");
    expect(one.calls).toContain("run test");
    expect(three.calls).toEqual(one.calls);
  }, 120_000);

  it("says that a shared failure does not show which package caused it", async () => {
    const { report } = await check(3, "node fails-on-new.js");

    expect(report.verdict).toBe("breaking");
    for (const result of buildTest(report)) {
      expect(result?.status).toBe("fail");
      expect(result?.evidence).toContain("The 3 changed packages were tested together");
    }
  }, 120_000);

  it("runs nothing of the project when it only inspects", async () => {
    const { report, calls } = await check(1, "node fails-on-new.js", ["--inspect-only"]);

    // Installing is all npm is asked to do, and never with install scripts.
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((call) => call === "ci --ignore-scripts")).toBe(true);
    const answers = Object.fromEntries(
      report.packages[0]?.checks.map(({ check: id, status }) => [id, status]) ?? [],
    );
    expect(answers).toMatchObject({
      "api-surface": "pass",
      "type-compile": expect.any(String) as string,
      "app-usage": "pass",
      reachability: "differs",
      "build-test": "unknown",
      "build-output": "unknown",
      coverage: "unknown",
    });
    // The tests would have failed. Nobody ran them, so the report may not say that they passed.
    expect(report.verdict).not.toBe("proven");
    expect(report.verdict).not.toBe("tested");
    expect(report.decision).toBe("review");
    expect(JSON.stringify(report)).toContain("this run only inspects");
  }, 120_000);

  it("adds no such note when only one package changed", async () => {
    const { report } = await check(1, "node fails-on-new.js");

    expect(buildTest(report)[0]?.status).toBe("fail");
    expect(buildTest(report)[0]?.evidence).not.toContain("tested together");
  }, 120_000);
});
