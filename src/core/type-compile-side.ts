/**
 * Reading one side of the type check in a process of its own.
 *
 * Type-checking a large app takes gigabytes and is one long call that no timer can
 * interrupt. In Flama's own process that ends badly twice over: Node aborts when
 * the memory runs out, which takes the whole report with it, and a time limit is
 * only noticed once the call returns. A separate process can run out of memory, or
 * be killed, and cost the run one answer.
 *
 * The process runs Flama's own code (`type-compile-worker.ts`), and no code of the
 * project. It gets its job as a file and leaves its answer as one.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { totalmem } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getHeapStatistics } from "node:v8";

import { spawnRunner, type CommandRunner } from "./build-test-spawn.js";
import {
  readBaseSide,
  readTargetSide,
  type BaseReading,
  type OldTypeQuestion,
  type SymbolUse,
  type TargetReading,
  type UnreadSide,
} from "./ts-compile-diff.js";
import { loadTsProject } from "./ts-project.js";

/** How long one side may take before its process is killed. */
export const SIDE_TIMEOUT_MS = 300_000;

interface CommonJob {
  /** The working tree, whose `tsconfig.json` and list of files both sides use. */
  readonly projectDir: string;
  /** The installed copy to check. */
  readonly appDir: string;
  readonly changedPackages: readonly string[];
}

export interface TargetJob extends CommonJob {
  readonly side: "target";
}

export interface BaseJob extends CommonJob {
  readonly side: "base";
  readonly questions: readonly OldTypeQuestion[];
  readonly uses: readonly SymbolUse[];
}

/** What to read, and what comes back for it. */
export interface SideReader {
  (job: TargetJob): Promise<TargetReading | UnreadSide | StoppedSide>;
  (job: BaseJob): Promise<BaseReading | UnreadSide | StoppedSide>;
}

/** The process ended without an answer. */
export interface StoppedSide {
  readonly status: "stopped";
  readonly reason: string;
}

/** Reads a side in this process. */
export function readSide(job: TargetJob | BaseJob): TargetReading | BaseReading | UnreadSide {
  // One list of files serves both copies because it is relative to the app; the
  // root is the part that differs. The config stays in the working tree, so that an
  // `extends` that leaves the app still resolves (see `ts-compile.ts`).
  const project = { ...loadTsProject(job.projectDir), root: job.appDir };
  const request = { appDir: job.appDir, project };
  return job.side === "target"
    ? readTargetSide(request, job.changedPackages)
    : readBaseSide(request, job.changedPackages, job.questions, job.uses);
}

/** Most heap the process may use: enough for very large apps, and not a whole server. */
const MAX_HEAP_MB = 8192;

/** The part of the machine's memory for the heap; the rest is for Flama and the system. */
const HEAP_SHARE = 0.75;

/**
 * The heap limit of the process, in megabytes.
 *
 * Node's own default is about half of a small machine, which a large app does not
 * fit in. A limit the user gave Flama itself is never lowered.
 */
export function sideHeapMb(
  memoryBytes = machineMemory(),
  ownLimitBytes = getHeapStatistics().heap_size_limit,
): number {
  const mb = 1024 * 1024;
  return Math.floor(
    Math.max(Math.min((memoryBytes * HEAP_SHARE) / mb, MAX_HEAP_MB), ownLimitBytes / mb),
  );
}

/** The memory there is, which in a container is less than the machine has. */
function machineMemory(): number {
  const limit = process.constrainedMemory();
  return limit > 0 ? Math.min(limit, totalmem()) : totalmem();
}

const WORKER = fileURLToPath(new URL("./type-compile-worker.js", import.meta.url));

/** Replacements for tests. */
export interface SideReaderOptions {
  readonly runCommand?: CommandRunner;
  readonly worker?: string;
  readonly heapMb?: number;
  readonly timeoutMs?: number;
}

/**
 * Reads each side in a new process.
 *
 * @param directory Where the job and the answer are written; removed by the caller.
 */
export function sideReader(
  directory: string,
  env: Readonly<Record<string, string>>,
  options: SideReaderOptions = {},
): SideReader {
  const {
    runCommand = spawnRunner,
    worker = WORKER,
    heapMb = sideHeapMb(),
    timeoutMs = SIDE_TIMEOUT_MS,
  } = options;
  const read = async (
    job: TargetJob | BaseJob,
  ): Promise<TargetReading | BaseReading | UnreadSide | StoppedSide> => {
    // Only when Flama runs from its TypeScript sources, as its unit tests do.
    if (!existsSync(worker)) return readSide(job);
    const input = join(directory, `${job.side}-job.json`);
    const output = join(directory, `${job.side}-answer.json`);
    writeFileSync(input, JSON.stringify(job));
    const result = await runCommand({
      command: process.execPath,
      args: [`--max-old-space-size=${String(heapMb)}`, worker, input, output],
      cwd: directory,
      env,
      timeoutMs,
    });
    const what = `type-checking the ${job.side === "base" ? "base" : "PR"} side`;
    if (result.timedOut) {
      return {
        status: "stopped",
        reason: `${what} did not finish within ${String(timeoutMs / 1000)}s`,
      };
    }
    if (result.crashed) {
      return {
        status: "stopped",
        reason: `${what} was cut off, most likely because it ran out of memory (its limit was ${String(heapMb)} MB)`,
      };
    }
    if (result.exitCode !== 0) return { status: "stopped", reason: `${what} failed` };
    return JSON.parse(readFileSync(output, "utf8")) as TargetReading | BaseReading | UnreadSide;
  };
  return read as SideReader;
}
