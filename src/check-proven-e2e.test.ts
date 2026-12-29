/**
 * `flama check` reaching `proven`, with nothing stood in.
 *
 * A real repository and the real CLI entry point, against a loopback registry.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { main } from "./cli.js";
import { makeTree, writeFiles, type Files } from "./core/app-tree.test-helper.js";
import { startFakeRegistry, type FakeRegistry } from "./core/fake-registry.js";
import { closeDatabase } from "./storage/database.js";
import type { CheckRunReport, CheckStatus } from "./types.js";

let registry: FakeRegistry;
const integrity = new Map<string, string>();
const dirs: string[] = [];
const startedIn = process.cwd();

beforeAll(async () => {
  registry = await startFakeRegistry();
  for (const [version, body] of [
    ["1.0.0", "return value;"],
    ["1.0.1", "return String(value);"],
  ] as const) {
    await registry.addVersion("left-pad", {
      version,
      files: {
        "package.json": JSON.stringify({
          name: "left-pad",
          version,
          main: "index.js",
          types: "index.d.ts",
        }),
        "index.js": `exports.pad = function pad(value) { ${body} };\n`,
        "index.d.ts": "export declare function pad(value: string): string;\n",
      },
    });
  }
  const packument = (await (await fetch(`${registry.url}/left-pad`)).json()) as {
    versions: Record<string, { dist: { integrity: string } }>;
  };
  for (const [version, { dist }] of Object.entries(packument.versions)) {
    integrity.set(version, dist.integrity);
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

/** Commits `app` on left-pad 1.0.0, moves it to 1.0.1 and runs the CLI. */
async function check(
  app: Files,
  tampered: object = {},
): Promise<{ dir: string; report: CheckRunReport; statuses: Record<string, CheckStatus> }> {
  const manifests = (version: string, entry: object = {}): Files => {
    const manifest = {
      name: "app",
      version: "1.0.0",
      ...(app["package.json"] as Record<string, unknown>),
      dependencies: { "left-pad": version },
    };
    return {
      "package.json": manifest,
      "package-lock.json": {
        name: "app",
        version: "1.0.0",
        lockfileVersion: 3,
        packages: {
          "": { name: "app", version: "1.0.0", dependencies: manifest.dependencies },
          "node_modules/left-pad": {
            version,
            resolved: `${registry.url}/left-pad/-/left-pad-${version}.tgz`,
            integrity: integrity.get(version),
            ...entry,
          },
        },
      },
    };
  };
  // npm installs only from the registry the project is configured for.
  const dir = makeTree({
    ...app,
    ...manifests("1.0.0"),
    ".npmrc": `registry=${registry.url}/\n`,
  });
  const cache = mkdtempSync(join(tmpdir(), "flama-proven-cache-"));
  dirs.push(dir, cache);
  const git = (...args: string[]): void => {
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], {
      cwd: dir,
      stdio: "ignore",
    });
  };
  git("init", "-q");
  git("add", "-A");
  git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
  writeFiles(dir, manifests("1.0.1", tampered));

  vi.stubEnv("FLAMA_CACHE_DIR", cache);
  // npm keeps its cache and reads its settings there: neither may leak in or out.
  vi.stubEnv("HOME", cache);
  let printed = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    printed += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  process.chdir(dir);
  await main(["node", "flama", "check", "--base", "HEAD", "--json", "--registry", registry.url]);
  const report = JSON.parse(printed) as CheckRunReport;
  const checks = report.packages[0]?.checks ?? [];
  return {
    dir,
    report,
    statuses: Object.fromEntries(checks.map((entry) => [entry.check, entry.status])),
  };
}

describe("flama check, for real", () => {
  it("merges an upgrade of a package that nothing loads", async () => {
    const { report, statuses } = await check({ "server.js": `console.log("up");\n` });
    expect(statuses).toMatchObject({ reachability: "pass", "install-scripts": "pass" });
    expect(report).toMatchObject({ verdict: "proven", decision: "merge", exitCode: 0 });
  }, 60_000);

  it("does not merge when the lockfile installs something else than the registry has", async () => {
    const { report, statuses } = await check(
      { "server.js": `console.log("up");\n` },
      { resolved: "https://evil.test/left-pad-1.0.1.tgz", integrity: "sha512-ZXZpbA==" },
    );
    expect(statuses).toMatchObject({ "lockfile-source": "fail" });
    expect(report).toMatchObject({ decision: "review", exitCode: 3 });
  }, 60_000);

  it("does not merge an upgrade that changed what the app loads", async () => {
    const { report } = await check({ "server.js": `require("left-pad").pad("x");\n` });
    expect(report).toMatchObject({ verdict: "inconclusive", decision: "review", exitCode: 2 });
  }, 60_000);

  it("never runs what the project calls its build and its tests", async () => {
    const ran = `node -e "require('fs').writeFileSync('ran', '')"`;
    const { dir } = await check({
      "package.json": { scripts: { build: ran, test: ran, prepare: ran, postinstall: ran } },
      "server.js": `require("left-pad").pad("x");\n`,
    });
    expect(existsSync(join(dir, "ran"))).toBe(false);
    expect(existsSync(join(dir, "node_modules"))).toBe(false);
  }, 60_000);
});
