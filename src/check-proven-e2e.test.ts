/**
 * `flama check` reaching `proven`, with nothing stood in.
 *
 * A real repository, the real CLI entry point, the real `npm ci` and real builds,
 * against a loopback registry. The registry signs nothing, so the trust gate asks
 * for a review every time: the verdict is what these tests are about.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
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
): Promise<{ report: CheckRunReport; statuses: Record<string, CheckStatus> }> {
  const manifests = (version: string): Files => {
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
  writeFiles(dir, manifests("1.0.1"));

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
    report,
    statuses: Object.fromEntries(checks.map((entry) => [entry.check, entry.status])),
  };
}

const TEST_SCRIPT = `node -e "console.log('1 test')"`;

describe("flama check, for real", () => {
  it("proves an upgrade of a package the app never loads", async () => {
    const { report, statuses } = await check({
      "package.json": { scripts: { start: "node server.js", test: TEST_SCRIPT } },
      "server.js": `console.log("up");\n`,
    });
    expect(statuses).toMatchObject({ reachability: "pass", "build-output": "pass" });
    expect(report.verdict).toBe("proven");
  }, 60_000);

  it("proves an upgrade that leaves the deployed build identical", async () => {
    const { report, statuses } = await check({
      "package.json": { scripts: { build: "node build.js", test: TEST_SCRIPT } },
      "build.js": `require("left-pad").pad("x"); require("fs").cpSync("src", "dist", { recursive: true });\n`,
      "src/app.js": `console.log("up");\n`,
      ".flama.json": { deployedOutput: ["dist"], entryPoints: ["src/app.js"] },
      ".gitignore": "dist\n",
    });
    expect(statuses["build-output"]).toBe("pass");
    expect(report.verdict).toBe("proven");
  }, 60_000);

  it("does not prove an upgrade the app loads", async () => {
    const { report, statuses } = await check({
      "package.json": { scripts: { start: "node server.js", test: TEST_SCRIPT } },
      "server.js": `require("left-pad").pad("x");\n`,
    });
    expect(statuses["reachability"]).toBe("differs");
    expect(report.verdict).not.toBe("proven");
    expect(report.decision).toBe("review");
  }, 60_000);
});
