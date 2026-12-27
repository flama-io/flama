/**
 * The coverage check's preconditions: the answers it gives without measuring
 * anything. What the measurement itself concludes is in `coverage-judge.test.ts`.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

  it("refuses to measure a package that was removed", async () => {
    const result = await runCoverageCheck(context({ kind: "removed", toVersion: undefined }), {
      env: {},
    });
    expect(result.status).toBe("unknown");
    expect(result.evidence).toContain("was removed");
  });

  it("refuses to measure a versionless change", async () => {
    const result = await runCoverageCheck(context({ kind: "added", fromVersion: undefined }), {
      env: {},
    });
    expect(result.status).toBe("unknown");
    expect(result.evidence).toContain("no version pair");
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
