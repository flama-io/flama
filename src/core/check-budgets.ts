/**
 * The limits one check runs under: how long it may take and how much memory it
 * may use.
 *
 * A check that crosses either limit has not been checked, and says so: it is
 * reported `unknown` with the reason, and the result carries which limit it hit
 * (`timeout` or `memory`) so a machine reader does not have to parse the
 * sentence. The limits exist because a run that hangs or fills the machine's
 * memory can end without a report at all, which is worse than a report that
 * names the check it could not finish.
 *
 * Both limits are enforced from this process, which is a limit worth stating
 * plainly. A check that is one long synchronous call — compiling a large app is
 * — blocks the very timers that would catch it, so the watchdog can only act
 * once control returns; and a check that reaches the runtime's memory ceiling is
 * aborted by the runtime, which runs no handler at all. So the budget is the
 * first line, not the last: every result is appended to the journal as it is
 * earned (`core/check-journal.ts`) and every write of the report is a synchronous
 * one (`commands/check-crash-guard.ts`), so a run that is killed for any of these
 * reasons still leaves the answers it had. What is stopped in the background is
 * never reported: a check that overran its budget has not been checked.
 *
 * The memory budget covers this process and nothing else. The sampler reads
 * `process.memoryUsage().heapUsed`, which is flama's own V8 heap; the memory the
 * checks that do the heavy lifting actually spend — the `npm ci`, `npm test`,
 * `tsc` and coverage runs they spawn — is neither sampled nor capped, so a
 * memory-hungry child is bounded only by that check's time limit. A child that
 * fills the machine can have flama OOM-killed by the kernel, with no handler
 * running: what survives is the journal named on stderr when the run started, and
 * the report is not printed. `FLAMA_CHECK_MEMORY_MB` is this process's heap
 * budget, not a container limit. Passing the budget down to the spawned commands
 * and sampling their RSS is open work (`docs/checks.md`, "When a run ends
 * early").
 */

import { getHeapStatistics } from "node:v8";

import { checkMemoryLimitMb } from "./env.js";
import type { CheckCategory, CheckId, CheckOverrun, CheckResult } from "../types.js";

/** How long a single check may take before it is reported as `unknown`. */
export const CHECK_TIMEOUT_MS = 300_000;

/**
 * The environment variable that sets how much memory one check may use, in
 * megabytes.
 *
 * The default is derived from the runtime's heap ceiling rather than fixed, so
 * the knob is for the case where that ceiling is the wrong number: a container
 * with a 512 MB limit whose Node reports a far higher ceiling would be
 * OOM-killed by the kernel long before any in-process watchdog could fire, and
 * the report would be lost with the process. Read through the literal name in
 * `core/env.ts`, like every other variable, so `.env.example` stays honest.
 */
export const CHECK_MEMORY_LIMIT_ENV = "FLAMA_CHECK_MEMORY_MB";

/**
 * How much of the runtime's heap ceiling the memory budget leaves free.
 *
 * Not the whole ceiling: the check that overran is still running, and the run
 * still has to assemble and print its report. A budget equal to the ceiling
 * would make the run itself the thing that gets killed at the moment the
 * watchdog fires.
 */
const MEMORY_HEADROOM_RATIO = 0.9;

/** How often a running check's memory use is sampled. */
export const CHECK_MEMORY_SAMPLE_MS = 250;

/** The knobs {@link withCheckBudgets} reads, all optional. */
export interface CheckBudget {
  /**
   * How long the check may take; defaults to {@link CHECK_TIMEOUT_MS} when it is
   * absent or `undefined`, because a caller that has no opinion passes `undefined`.
   */
  readonly timeoutMs?: number | undefined;
  /**
   * How much heap the check may use, in bytes. Defaults to
   * {@link defaultMemoryLimitBytes}, which reads the runtime's own ceiling.
   */
  readonly memoryLimitBytes?: number;
  /** How often memory is sampled while the check runs. */
  readonly sampleIntervalMs?: number;
  /**
   * Reads memory use; `process.memoryUsage` in production, injected in tests.
   *
   * This reads *this* process's heap. The children a check spawns are not measured
   * and not capped, so this budget says nothing about the memory a test or a
   * compiler child takes.
   */
  readonly memoryUsage?: () => { readonly heapUsed: number };
  /** Schedules the sampler; `setInterval` in production, injected in tests. */
  readonly setSampleInterval?: (sample: () => void, intervalMs: number) => { stop: () => void };
}

/**
 * Runs one check under the time and memory limits, turning an overrun into an
 * `unknown` result.
 *
 * @param id Which check is running, for the wording of the result.
 * @param category The check's category, so the fallback result is complete.
 * @param budget The limits to enforce.
 * @param run The check itself.
 * @returns The check's own result, or `unknown` naming the limit it hit.
 */
export async function withCheckBudgets(
  id: CheckId,
  category: CheckCategory,
  budget: CheckBudget,
  run: () => Promise<CheckResult>,
): Promise<CheckResult> {
  const timeoutMs = budget.timeoutMs ?? CHECK_TIMEOUT_MS;
  const memoryLimitBytes = budget.memoryLimitBytes ?? defaultMemoryLimitBytes();
  const sampleIntervalMs = budget.sampleIntervalMs ?? CHECK_MEMORY_SAMPLE_MS;
  const memoryUsage = budget.memoryUsage ?? processMemoryUsage;
  const schedule = budget.setSampleInterval ?? defaultInterval;

  let exceeded: CheckOverrun | undefined;
  let stopSampling: (() => void) | undefined;
  // Held out here rather than inside the promise so the `finally` can clear it:
  // a timer that outlives its check keeps firing at whatever runs next.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => settle("timeout"), timeoutMs);
    const sampler = schedule(() => {
      if (memoryUsage().heapUsed > memoryLimitBytes) {
        settle("memory");
      }
    }, sampleIntervalMs);
    stopSampling = sampler.stop;

    // Only the first word of the check's death counts: the sampler keeps
    // running until `finally`, and a check that timed out is often also using
    // all the memory it could get.
    function settle(kind: CheckOverrun): void {
      if (exceeded !== undefined) return;
      exceeded = kind;
      reject(new Error(overrunReason(id, kind, timeoutMs, memoryLimitBytes)));
    }
  });

  try {
    return await Promise.race([run(), stopped]);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    // Node's own heap exhaustion is the memory limit too, just reached by a
    // different route: the runtime stopped the check rather than the watchdog.
    const kind: CheckOverrun | undefined =
      exceeded ?? (isOutOfMemory(detail) ? "memory" : undefined);
    return {
      check: id,
      category,
      status: "unknown",
      evidence: `not checked: ${detail}`,
      reasons: [detail],
      ...(kind === undefined ? {} : { overrun: kind }),
    };
  } finally {
    stopSampling?.();
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * The per-check memory budget in bytes: {@link CHECK_MEMORY_LIMIT_ENV} when it
 * holds a usable number, otherwise the runtime's heap ceiling minus headroom.
 *
 * A fixed number of megabytes is wrong in both directions. Node started with
 * `--max-old-space-size=512` can never reach a 2 GB budget, so the watchdog
 * would never fire and the runtime would kill the process instead; a container
 * with a 1 GB limit would be OOM-killed long before a 2 GB budget was reached.
 * Reading the ceiling makes the watchdog agree with the runtime that is actually
 * there, and the variable is there for when it does not.
 */
export function defaultMemoryLimitBytes(env: NodeJS.ProcessEnv = process.env): number {
  const megabytes = checkMemoryLimitMb(env);
  if (megabytes !== undefined) {
    return Math.floor(megabytes * 1024 * 1024);
  }
  return Math.floor(getHeapStatistics().heap_size_limit * MEMORY_HEADROOM_RATIO);
}

/** Whether an error is the runtime running out of memory. */
function isOutOfMemory(message: string): boolean {
  return /out of memory|allocation failed|heap exhausted/i.test(message);
}

/** The sentence a check that overran its budget answers with. */
function overrunReason(
  id: CheckId,
  kind: CheckOverrun,
  timeoutMs: number,
  memoryLimitBytes: number,
): string {
  if (kind === "memory") {
    return (
      `the ${id} check was stopped: it used more than ` +
      `${String(Math.round(memoryLimitBytes / 1024 / 1024))} MB of memory`
    );
  }
  return `the ${id} check did not finish within ${String(timeoutMs / 1000)}s`;
}

/** The memory read the production watchdog samples. */
function processMemoryUsage(): { readonly heapUsed: number } {
  return process.memoryUsage();
}

/** `setInterval`, in the shape a test can replace. */
function defaultInterval(sample: () => void, intervalMs: number): { stop: () => void } {
  const timer = setInterval(sample, intervalMs);
  timer.unref?.();
  return {
    stop: () => {
      clearInterval(timer);
    },
  };
}
