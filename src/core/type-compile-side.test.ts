/**
 * Tests for the process that checks one side. They run the compiled worker, which
 * the global setup builds, because that is what a user runs.
 */

import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { childEnvironment } from "./child-env.js";
import { readSide, sideHeapMb, sideReader, type TargetJob } from "./type-compile-side.js";

const FIXTURES = resolve(import.meta.dirname, "../../tests/fixtures/ts-compile");
const WORKER = resolve(import.meta.dirname, "../../dist/core/type-compile-worker.js");

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "flama-side-"));
  tempDirs.push(dir);
  return dir;
}

/** The fixture app with its packages installed. */
function job(): TargetJob {
  const appDir = temp();
  cpSync(join(FIXTURES, "app"), appDir, { recursive: true });
  for (const name of ["widget", "other", "quiet"]) {
    cpSync(join(FIXTURES, `${name}-v2`), join(appDir, "node_modules", name), { recursive: true });
  }
  return { side: "target", projectDir: appDir, appDir, changedPackages: ["widget", "quiet"] };
}

/** A worker that does something else. */
function script(text: string): string {
  const path = join(temp(), "worker.mjs");
  writeFileSync(path, text);
  return path;
}

describe("sideReader", () => {
  it("brings back from the process what reading it here gives", async () => {
    const target = job();
    const answer = await sideReader(temp(), childEnvironment(), { worker: WORKER })(target);
    const here = readSide(target);
    expect(here.status).toBe("read");
    expect(answer).toEqual(JSON.parse(JSON.stringify(here)));
  });

  it("answers with a reason when the process runs out of memory", async () => {
    const worker = script("const all = []; for (;;) all.push(new Array(1000).fill(all.length));");
    const answer = await sideReader(temp(), childEnvironment(), { worker, heapMb: 50 })(job());
    expect(answer).toEqual({
      status: "stopped",
      reason: expect.stringMatching(/PR side was cut off.*memory.*50 MB/),
    });
  }, 30_000);

  it("stops a process that is busy past its time", async () => {
    const worker = script("for (;;);");
    const answer = await sideReader(temp(), childEnvironment(), { worker, timeoutMs: 500 })(job());
    expect(answer).toEqual({
      status: "stopped",
      reason: expect.stringContaining("did not finish within 0.5s"),
    });
  });

  it("answers with a reason when the process fails", async () => {
    const worker = script("process.exit(1);");
    const answer = await sideReader(temp(), childEnvironment(), { worker })(job());
    expect(answer).toEqual({ status: "stopped", reason: "type-checking the PR side failed" });
  });
});

describe("sideHeapMb", () => {
  const gb = 1024 ** 3;

  it.each([
    ["three quarters of a small machine", 4 * gb, 2 * gb, 3072],
    ["no more than 8 GB of a large one", 64 * gb, 4 * gb, 8192],
    ["the limit Flama itself was given, when that is higher", 4 * gb, 3.5 * gb, 3584],
  ])("gives %s", (_what, memory, own, expected) => {
    expect(sideHeapMb(memory, own)).toBe(expected);
  });
});
