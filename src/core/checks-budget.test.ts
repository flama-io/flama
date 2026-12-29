/**
 * Tests for how the check registry handles a check that does not come back.
 *
 * The rules these prove, on top of the ones in `checks.test.ts`:
 * - a check that runs out of time is reported `unknown` saying so, and the run
 *   carries on with the checks behind it;
 * - a check that crosses the memory limit is stopped the same way;
 * - every result is handed over the moment it is earned, so a run that dies
 *   half way through still leaves the answers it got;
 * - a run's bookkeeping (the callback that writes results down) never fails the
 *   run it is writing down for.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { categoryOf } from "./check-categories.js";
import { CHECK_DEFINITIONS, runChecks, type CheckContext } from "./checks.js";
import type { CheckId, CheckResult } from "../types.js";
import type { PackageChange } from "./lockfile-diff.js";

const scratch: string[] = [];

beforeEach(() => {
  scratch.push(mkdtempSync(join(tmpdir(), "flama-budgets-")));
});

afterEach(() => {
  for (const dir of scratch.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const CHANGE = {
  name: "left-pad",
  kind: "changed",
  role: "production",
  scope: "direct",
  workspace: false,
  fromVersion: "1.0.0",
  toVersion: "1.1.0",
  lockfilePath: "package-lock.json",
  alias: undefined,
  integrityChanged: true,
} satisfies PackageChange;

/** A minimal context: nothing to install, nowhere to talk to. */
function contextFor(extra: Partial<CheckContext> = {}): CheckContext {
  return {
    change: CHANGE,
    baseRef: "main",
    cwd: scratch[0] as string,
    log: () => undefined,
    registryUrl: "http://127.0.0.1:9",
    ...(extra.checkTimeoutMs === undefined ? {} : { checkTimeoutMs: extra.checkTimeoutMs }),
    ...(extra.checkMemoryLimitBytes === undefined
      ? {}
      : { checkMemoryLimitBytes: extra.checkMemoryLimitBytes }),
    ...(extra.onResult === undefined ? {} : { onResult: extra.onResult }),
  };
}

/** Runs only the checks `only` names, so a test stays about its own check. */
async function run(
  context: CheckContext,
  overrides: Partial<Record<CheckId, (ctx: CheckContext) => Promise<CheckResult>>>,
  only: readonly CheckId[],
): Promise<CheckResult[]> {
  const wanted = new Set(only);
  return runChecks(context, overrides, (definition) => wanted.has(definition.id as CheckId));
}

/** A check that never answers: the shape a hang has. */
function hangs(): (context: CheckContext) => Promise<CheckResult> {
  return () => new Promise<CheckResult>(() => {});
}

/** A check that answers. */
function answers(id: CheckId): (context: CheckContext) => Promise<CheckResult> {
  return async () => ({
    check: id,
    category: categoryOf(id),
    status: "pass" as const,
    evidence: `simulated answer for ${id}`,
  });
}

describe("a check that runs out of time", () => {
  it("is reported unknown with the reason, and the run carries on", async () => {
    const results = await run(
      contextFor({ checkTimeoutMs: 5 }),
      { "api-surface": hangs(), "app-usage": answers("app-usage") },
      ["api-surface", "app-usage"],
    );

    const timedOut = results.find((result) => result.check === "api-surface");
    expect(timedOut?.status).toBe("unknown");
    expect(timedOut?.overrun).toBe("timeout");
    expect(timedOut?.evidence).toContain("did not finish");
    // The check behind it still ran: one slow check is not the end of the run.
    expect(results.find((result) => result.check === "app-usage")?.status).toBe("pass");
  });

  it("hands its unfinished answer to whoever is writing results down", async () => {
    const seen: CheckResult[] = [];
    const results = await run(
      contextFor({ checkTimeoutMs: 5, onResult: (result) => seen.push(result) }),
      { "api-surface": hangs(), "app-usage": answers("app-usage") },
      ["api-surface", "app-usage"],
    );

    expect(seen).toEqual(results);
  });
});

describe("a check that uses too much memory", () => {
  it("is reported unknown with the reason, naming the memory limit", async () => {
    // One byte: any running process is over it, so the watchdog stops the check
    // at its next sample rather than the test allocating a gigabyte.
    const results = await run(
      contextFor({ checkMemoryLimitBytes: 1 }),
      { "api-surface": answers("api-surface"), "app-usage": hangs() },
      ["api-surface", "app-usage"],
    );

    const stopped = results.find((result) => result.check === "app-usage");
    expect(stopped?.status).toBe("unknown");
    expect(stopped?.overrun).toBe("memory");
    expect(stopped?.evidence).toContain("memory");
  }, 10_000);
});

describe("writing results down as they are earned", () => {
  it("hands over one result per check, in the order they finished", async () => {
    const seen: CheckId[] = [];
    await run(
      contextFor({ onResult: (result) => seen.push(result.check) }),
      { "api-surface": answers("api-surface"), "app-usage": answers("app-usage") },
      ["api-surface", "app-usage"],
    );

    expect(seen).toEqual(["api-surface", "app-usage"]);
  });

  it("never fails the run over bookkeeping that cannot be written", async () => {
    const results = await run(
      contextFor({
        onResult: () => {
          throw new Error("the disk is full");
        },
      }),
      { "api-surface": answers("api-surface"), "app-usage": answers("app-usage") },
      ["api-surface", "app-usage"],
    );

    expect(results.map((result) => result.status)).toEqual(["pass", "pass"]);
  });

  it("hands over an answer for every check the registry registers", async () => {
    const seen: CheckId[] = [];
    const overrides: Partial<Record<CheckId, (ctx: CheckContext) => Promise<CheckResult>>> = {};
    for (const definition of CHECK_DEFINITIONS) {
      overrides[definition.id] = answers(definition.id);
    }
    await runChecks(contextFor({ onResult: (result) => seen.push(result.check) }), overrides);

    expect(seen).toEqual(CHECK_DEFINITIONS.map((definition) => definition.id));
  });
});
