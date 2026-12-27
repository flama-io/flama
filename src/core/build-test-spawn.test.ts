/**
 * Tests for the real child process runner of the build-and-test check. These are the only tests in the set that run real
 * processes: everything else injects a fake runner.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { npmCodeIn, spawnRunner } from "./build-test-spawn.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("spawnRunner", () => {
  /** A fresh workspace per test: the shared cleanup must not delete it mid-suite. */
  const workspace = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "flama-build-test-spawn-"));
    tempDirs.push(dir);
    return dir;
  };

  it("reports the exit code of a real process", async () => {
    const result = await spawnRunner({
      command: process.execPath,
      args: ["-e", "process.exit(3)"],
      cwd: workspace(),
      env: {},
      timeoutMs: 10_000,
    });
    expect(result.exitCode).toBe(3);
    expect(result.timedOut).toBe(false);
    expect(result.crashed).toBe(false);
  });

  it("counts output in bytes without keeping any of it", async () => {
    const result = await spawnRunner({
      command: process.execPath,
      args: ["-e", "console.log('x'.repeat(2000)); console.error('y'.repeat(1000));"],
      cwd: workspace(),
      env: {},
      timeoutMs: 10_000,
    });
    expect(result.exitCode).toBe(0);
    expect(result.outputBytes).toBeGreaterThanOrEqual(3000);
  });

  it("reads npm's error code only when it is asked to, and only from a failure", async () => {
    const answer = async (exit: number, readNpmCode: boolean): Promise<string | undefined> => {
      const script = `console.error("npm warn x\\nnpm error code ERESOLVE"); process.exitCode = ${String(exit)};`;
      const result = await spawnRunner({
        command: process.execPath,
        args: ["-e", script],
        cwd: workspace(),
        env: {},
        timeoutMs: 10_000,
        readNpmCode,
      });
      return result.npmCode;
    };
    expect(await answer(1, true)).toBe("ERESOLVE");
    expect(await answer(1, false)).toBeUndefined();
    expect(await answer(0, true)).toBeUndefined();
  });

  it("knows how older and newer versions of npm write the code", () => {
    expect(npmCodeIn("npm ERR! code ETARGET\nnpm ERR! notarget")).toBe("ETARGET");
    expect(npmCodeIn("npm error code ECONNRESET\r\nnpm error network")).toBe("ECONNRESET");
    expect(npmCodeIn("npm warn deprecated: error code ERESOLVE")).toBeUndefined();
  });

  it("kills a command that outlives its limit", async () => {
    const result = await spawnRunner({
      command: process.execPath,
      args: ["-e", "setTimeout(() => undefined, 60_000)"],
      cwd: workspace(),
      env: {},
      timeoutMs: 200,
    });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBe(null);
  });

  it("reports a command that cannot start as a crash", async () => {
    const result = await spawnRunner({
      command: "flama-not-a-real-command",
      args: [],
      cwd: workspace(),
      env: {},
      timeoutMs: 10_000,
    });
    expect(result.crashed).toBe(true);
    // Node reports a failed spawn with a negative errno (ENOENT is -2);
    // either way, there is no exit code to build a verdict on.
    expect(result.exitCode === null || result.exitCode < 0).toBe(true);
  });

  it("hands the child exactly the environment it was given", async () => {
    const dir = workspace();
    const result = await spawnRunner({
      command: process.execPath,
      args: [
        "-e",
        "require('node:fs').writeFileSync('seen-env.json', JSON.stringify(process.env))",
      ],
      cwd: dir,
      env: { PATH: "/usr/bin", CI: "true" },
      timeoutMs: 10_000,
    });
    expect(result.exitCode).toBe(0);
    const seen = JSON.parse(readFileSync(join(dir, "seen-env.json"), "utf8")) as Record<
      string,
      string
    >;
    expect(Object.keys(seen).sort()).toEqual(["CI", "PATH"]);
    expect(seen["PATH"]).toBe("/usr/bin");
  });
});
