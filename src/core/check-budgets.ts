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
 * Both limits are enforced from this process. A check that overruns keeps
 * running in the background — JavaScript gives no way to stop a running
 * function — but its answer is never reported, so nothing it eventually
 * produces can be mistaken for a check that finished.
 */

import type { CheckCategory, CheckId, CheckOverrun, CheckResult } from "../types.js";

/** How long a single check may take before it is reported as `unknown`. */
export const CHECK_TIMEOUT_MS = 300_000;

/** How much memory one check may use before it is reported as `unknown`. */
export const CHECK_MEMORY_LIMIT_MB = 2048;

/** How often a running check's memory use is sampled. */
export const CHECK_MEMORY_SAMPLE_MS = 250;

/** The knobs {@link withCheckBudgets} reads, all optional. */
export interface CheckBudget {
  /**
   * How long the check may take; defaults to {@link CHECK_TIMEOUT_MS} when it is
   * absent or `undefined`, because a caller that has no opinion passes `undefined`.
   */
  readonly timeoutMs?: number | undefined;
  /** How much heap the check may use, in bytes. */
  readonly memoryLimitBytes?: number;
  /** How often memory is sampled while the check runs. */
  readonly sampleIntervalMs?: number;
  /** Reads memory use; `process.memoryUsage` in production, injected in tests. */
  readonly memoryUsage?: () => { readonly heapUsed: number };
  /** Schedules the sampler; `setInterval` in production, injected in tests. */
  readonly setSampleInterval?: (
    sample: () => void,
    intervalMs: number,
  ) => { stop: () => void };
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
  const memoryLimitBytes = budget.memoryLimitBytes ?? CHECK_MEMORY_LIMIT_MB * 1024 * 1024;
  const sampleIntervalMs = budget.sampleIntervalMs ?? CHECK_MEMORY_SAMPLE_MS;
  const memoryUsage = budget.memoryUsage ?? processMemoryUsage;
  const schedule = budget.setSampleInterval ?? defaultInterval;

  let exceeded: CheckOverrun | undefined;
  let stopSampling: (() => void) | undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    const timeout = setTimeout(() => settle("timeout"), timeoutMs);
    timeout.unref?.();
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
  }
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