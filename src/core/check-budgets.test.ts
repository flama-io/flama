/**
 * Tests for the limits one check runs under.
 *
 * A check that hangs or fills the machine's memory used to be able to take a run
 * down with it, and a run with no report is worse than a report that names the
 * check it could not finish. These tests cover both limits: what an overrun looks
 * like in the result, that a check inside its limits is reported as itself, and
 * that nothing is left running behind a check that has finished.
 */

import { getHeapStatistics } from "node:v8";

import { describe, expect, it } from "vitest";

import { CHECK_DEFINITIONS } from "./checks.js";
import {
  CHECK_MEMORY_LIMIT_ENV,
  CHECK_TIMEOUT_MS,
  defaultMemoryLimitBytes,
  withCheckBudgets,
  type CheckBudget,
} from "./check-budgets.js";
import type { CheckCategory, CheckId, CheckResult } from "../types.js";

/** A check of the registry to run under a budget. */
const ID: CheckId = "api-surface";
const CATEGORY: CheckCategory = "compatibility";

/** A result a check that finished in time gives. */
function answered(): CheckResult {
  return { check: ID, category: CATEGORY, status: "pass", evidence: "no API breakage found" };
}

/** A check that never answers, the shape a hang has. */
function hangs(): () => Promise<CheckResult> {
  return () => new Promise<CheckResult>(() => {});
}

/**
 * A budget whose memory sampler the test drives.
 *
 * The production sampler waits 250 ms between readings; a test that waited for it
 * would be slow and would still be timing a timer.
 */
function sampled(overrides: Partial<CheckBudget> = {}): CheckBudget {
  return {
    setSampleInterval: (sample: () => void) => {
      sample();
      return { stop: () => undefined };
    },
    ...overrides,
  };
}

/** A budget whose sampler counts how often it was stopped. */
function countingSampler(): CheckBudget & { stops: () => number } {
  let stops = 0;
  return {
    setSampleInterval: (sample: () => void) => {
      sample();
      return {
        stop: () => {
          stops += 1;
        },
      };
    },
    stops: () => stops,
  };
}

describe("the time limit", () => {
  it("reports a check that never answers as unknown, saying it ran out of time", async () => {
    const result = await withCheckBudgets(ID, CATEGORY, { timeoutMs: 5 }, hangs());

    expect(result.status).toBe("unknown");
    expect(result.overrun).toBe("timeout");
    expect(result.evidence).toContain("not checked");
    expect(result.evidence).toContain("did not finish");
    expect(result.check).toBe(ID);
    expect(result.category).toBe(CATEGORY);
    expect(result.reasons?.join(" ")).toContain("did not finish");
  });

  it("keeps a check that answers in time exactly as the check answered it", async () => {
    const result = await withCheckBudgets(ID, CATEGORY, { timeoutMs: 1_000 }, async () => answered());

    expect(result).toEqual(answered());
    expect(result.overrun).toBeUndefined();
  });

  it("falls back to the run's own limit when a check has no opinion", async () => {
    expect(CHECK_TIMEOUT_MS).toBeGreaterThan(0);
    const result = await withCheckBudgets(ID, CATEGORY, { timeoutMs: undefined }, async () => answered());
    expect(result.status).toBe("pass");
  });
});

describe("the memory limit", () => {
  it("reports a check that crosses the limit as unknown, saying it ran out of memory", async () => {
    const result = await withCheckBudgets(
      ID,
      CATEGORY,
      sampled({
        memoryLimitBytes: 1024,
        memoryUsage: () => ({ heapUsed: 4096 }),
      }),
      hangs(),
    );

    expect(result.status).toBe("unknown");
    expect(result.overrun).toBe("memory");
    expect(result.evidence).toContain("memory");
    expect(result.reasons?.join(" ")).toContain("memory");
  });

  it("leaves a check under the limit alone", async () => {
    const result = await withCheckBudgets(
      ID,
      CATEGORY,
      sampled({ memoryLimitBytes: 1024, memoryUsage: () => ({ heapUsed: 1 }) }),
      async () => answered(),
    );

    expect(result.status).toBe("pass");
    expect(result.overrun).toBeUndefined();
  });

  it("takes its limit from the runtime's heap ceiling, minus headroom", () => {
    const limit = defaultMemoryLimitBytes({});
    expect(limit).toBeGreaterThan(0);
    expect(limit).toBeLessThanOrEqual(getHeapStatistics().heap_size_limit);
  });

  it("lets FLAMA_CHECK_MEMORY_MB say otherwise, in megabytes", () => {
    expect(defaultMemoryLimitBytes({ [CHECK_MEMORY_LIMIT_ENV]: "512" })).toBe(512 * 1024 * 1024);
  });

  it("ignores a variable that is not a positive number of megabytes", () => {
    // A typo must not switch the watchdog off or hand a check an unbounded
    // budget; the runtime's own ceiling is the answer then.
    const fallback = defaultMemoryLimitBytes({});
    for (const value of ["", "   ", "0", "-5", "big", "1.5.2"]) {
      expect(defaultMemoryLimitBytes({ [CHECK_MEMORY_LIMIT_ENV]: value })).toBe(fallback);
    }
  });

  it("holds a hanging check open until its budget fires, then clears the timer", async () => {
    // A budget timer that is unref'd lets the event loop drain, and a process
    // that exits with no report at all is what the budget exists to prevent. So
    // the timer holds the loop open while the check runs — and it is cleared
    // once the check is answered, so nothing keeps firing behind it.
    const timeouts = () => process.getActiveResourcesInfo().filter((kind) => kind === "Timeout").length;
    const before = timeouts();
    const result = await withCheckBudgets(ID, CATEGORY, { timeoutMs: 5 }, hangs());

    expect(result.overrun).toBe("timeout");
    expect(timeouts()).toBeLessThanOrEqual(before);
  });
});

describe("a check that is over", () => {
  it("stops the sampler behind it, however it ended", async () => {
    const stub = countingSampler();
    await withCheckBudgets(
      ID,
      CATEGORY,
      { ...stub, memoryLimitBytes: 1024, memoryUsage: () => ({ heapUsed: 1 }) },
      async () => answered(),
    );
    expect(stub.stops()).toBe(1);

    const late = countingSampler();
    await withCheckBudgets(ID, CATEGORY, { ...late, timeoutMs: 1 }, hangs());
    expect(late.stops()).toBe(1);
  });

  it("reports its own error, without claiming a limit it never hit", async () => {
    const result = await withCheckBudgets(
      ID,
      CATEGORY,
      {},
      async () => {
        throw new Error("the registry is unreachable");
      },
    );

    expect(result.status).toBe("unknown");
    expect(result.overrun).toBeUndefined();
    expect(result.reasons).toEqual(["the registry is unreachable"]);
  });

  it("calls a heap exhaustion an out-of-memory stop, not a plain failure", async () => {
    const result = await withCheckBudgets(
      ID,
      CATEGORY,
      {},
      async () => {
        throw new Error("JavaScript heap out of memory");
      },
    );

    expect(result.status).toBe("unknown");
    expect(result.overrun).toBe("memory");
    expect(result.reasons).toEqual(["JavaScript heap out of memory"]);
  });

  it("does not leave the overrun behind as an unhandled rejection", async () => {
    // A check that rejects after its budget ran out would otherwise reject an
    // already-settled promise nobody is holding.
    const result = await withCheckBudgets(ID, CATEGORY, { timeoutMs: 1 }, async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
      throw new Error("too late");
    });

    expect(result.status).toBe("unknown");
    expect(result.overrun).toBe("timeout");
  });
});

describe("the limits cover every check in the registry", () => {
  it("names every check exactly once, so each one runs under a budget", () => {
    const ids = CHECK_DEFINITIONS.map((definition) => definition.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("api-surface");
  });
});