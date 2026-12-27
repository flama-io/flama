/**
 * The coverage check's preconditions: the answers it gives without measuring
 * anything. What the measurement itself concludes is in `coverage-judge.test.ts`.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { runCoverageCheck } from "./check-coverage.js";
import type { CheckContext } from "./checks.js";
import type { PackageChange } from "./lockfile-diff.js";

const tempDirs: string[] = [];

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "check-coverage-"));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("runCoverageCheck preconditions", () => {
  function context(overrides: Partial<PackageChange> & { cwd?: string } = {}): CheckContext {
    const { cwd, ...change } = overrides;
    return {
      change: {
        name: "dep",
        kind: "changed",
        role: "production",
        scope: "direct",
        workspace: false,
        fromVersion: "1.0.0",
        toVersion: "1.1.0",
        lockfilePath: "package-lock.json",
        alias: undefined,
        integrityChanged: true,
        ...change,
      } satisfies PackageChange,
      baseRef: "main",
      cwd: cwd ?? temp(),
      log: () => undefined,
    };
  }

  /** An npm project with `dep` installed, whose tests load it and call `used`. */
  function project(): { cwd: string; options: Parameters<typeof runCoverageCheck>[1] } {
    const cwd = temp();
    const files = {
      "package.json": JSON.stringify({ name: "app", scripts: { test: "node test.js" } }),
      "package-lock.json": JSON.stringify({ name: "app", lockfileVersion: 3, packages: {} }),
      "node_modules/dep/package.json": '{ "name": "dep", "version": "1.1.0" }',
      "node_modules/dep/index.js":
        "exports.used = function used() { return 1; };\nexports.idle = function idle() { return 2; };\n",
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), text);
    }
    const readBaseFile = async (path: string) => {
      const value = files[path as keyof typeof files];
      return Promise.resolve({ ok: true, value });
    };
    // Installing and testing are replaced; no command here writes a coverage dump.
    const runCommand = async () =>
      Promise.resolve({
        exitCode: 0,
        signal: null,
        timedOut: false,
        crashed: false,
        durationMs: 1,
        stdout: "",
        stderr: "",
      });
    return { cwd, options: { env: {}, readBaseFile, runCommand } as never };
  }

  it("counts all the code of a new package as changed", async () => {
    const { cwd, options } = project();
    const result = await runCoverageCheck(
      context({ cwd, kind: "added", fromVersion: undefined }),
      options,
    );
    // None of it ran, and that is said instead of passed over.
    expect(result.status === "unknown" || (result.uncovered ?? []).length > 0).toBe(true);
    expect(result.coverage?.entries.length).toBeGreaterThanOrEqual(2);
  });

  it("answers unknown without a lockfile to install from", async () => {
    const result = await runCoverageCheck(context(), { env: {} });
    expect(result.status).toBe("unknown");
    expect(result.evidence).toContain("no package-lock.json");
  });

  it("answers unknown when the base manifests cannot be read", async () => {
    const cwd = temp();
    writeFileSync(join(cwd, "package-lock.json"), "{}\n", "utf8");
    const result = await runCoverageCheck(context({ cwd }), {
      env: {},
      readBaseFile: async () => ({ ok: false, detail: "bad ref" }),
    });
    expect(result.status).toBe("unknown");
    expect(result.evidence).toContain("base ref's manifests could not be read");
  });

  it("answers unknown when no test command exists anywhere", async () => {
    const cwd = temp();
    writeFileSync(join(cwd, "package-lock.json"), "{}\n", "utf8");
    const result = await runCoverageCheck(context({ cwd }), {
      env: {},
      readBaseFile: async () => ({ ok: true, value: '{"name":"app","version":"1.0.0"}' }),
    });
    expect(result.status).toBe("unknown");
    expect(result.evidence).toContain("no test command");
  });
});
