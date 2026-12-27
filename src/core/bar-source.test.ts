/**
 * Tests for where the bar `flama audit` judges on comes from.
 *
 * The bar is a line in `.flama.json` on the base branch. These cases cover
 * the three things that can go wrong with that: not asking for the policy at all,
 * asking for one that states no bar, and asking for one that is there but cannot be
 * read — the last of which has to stop the run rather than fall back to a bar the
 * repository never set.
 */

import { describe, expect, it } from "vitest";

import { DEFAULT_MERGE_POLICY, POLICY_FILE_NAME, type MergePolicy } from "./policy.js";
import { parseBarFlag, resolveAuditBar, type BarRequest } from "./bar-source.js";
import type { PolicyReadOutcome } from "./policy-read.js";

/** The request the audit makes, with the command-line numbers it was given. */
function request(overrides: Partial<BarRequest> = {}): BarRequest {
  return {
    base: undefined,
    minSecurityPrs: undefined,
    maxWrongMergeDecisions: undefined,
    ...overrides,
  };
}

/** A policy read at the base ref. */
function read(
  policy: Partial<MergePolicy>,
  status: "base-ref" | "absent" = "base-ref",
): PolicyReadOutcome {
  const full = { ...DEFAULT_MERGE_POLICY, ...policy };
  if (status === "absent") {
    return {
      status: "absent",
      policy: full,
      path: POLICY_FILE_NAME,
      detail: `no ${POLICY_FILE_NAME} at origin/main: the default policy is in force`,
    };
  }
  return { status: "base-ref", policy: full, path: POLICY_FILE_NAME };
}

/** A reader that always says the same thing. */
function says(outcome: PolicyReadOutcome): (baseRef: string) => Promise<PolicyReadOutcome> {
  return async () => outcome;
}

describe("no --base ref", () => {
  it("judges on the command line alone, and says the policy was not read", async () => {
    const resolved = await resolveAuditBar(request({ minSecurityPrs: 5 }), async () => {
      throw new Error("the policy must not be read without a base ref");
    });

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    expect(resolved.bar).toEqual({ minSecurityPrs: 5, maxWrongMergeDecisions: 0 });
    expect(resolved.source).toContain("--base");
    expect(resolved.source).toContain("was not read");
  });
});

describe("the bar in the policy at the base ref", () => {
  it("reads the bar from the policy and says where it came from", async () => {
    const resolved = await resolveAuditBar(
      request({ base: "origin/main" }),
      says(read({ autoMerge: { enabled: true, minSecurityPrs: 30, maxWrongMergeDecisions: 0 } })),
    );

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    // A bar the command line never mentioned, met or not: the repository's own.
    expect(resolved.bar).toEqual({ minSecurityPrs: 30, maxWrongMergeDecisions: 0 });
    expect(resolved.source).toContain(POLICY_FILE_NAME);
    expect(resolved.source).not.toContain("overrode");
  });

  it("lets a number stated on the command line override it, and says so", async () => {
    const resolved = await resolveAuditBar(
      request({ base: "origin/main", minSecurityPrs: 3 }),
      says(read({ autoMerge: { enabled: true, minSecurityPrs: 30, maxWrongMergeDecisions: 2 } })),
    );

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    expect(resolved.bar).toEqual({ minSecurityPrs: 3, maxWrongMergeDecisions: 2 });
    expect(resolved.source).toContain("overrode");
  });

  it("reads a zero wrong-decision budget as zero, not as unset", async () => {
    const resolved = await resolveAuditBar(
      request({ base: "origin/main" }),
      says(read({ autoMerge: { enabled: true, minSecurityPrs: 30, maxWrongMergeDecisions: 0 } })),
    );

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    expect(resolved.bar.maxWrongMergeDecisions).toBe(0);
  });
});

describe("a base ref whose policy states no bar", () => {
  it("falls back to the command line and says the repository set no bar", async () => {
    const resolved = await resolveAuditBar(request({ base: "origin/main" }), says(read({})));

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    expect(resolved.bar.minSecurityPrs).toBeUndefined();
    expect(resolved.source).toContain("states no autoMerge block");
  });

  it("says so when there is no policy file at all", async () => {
    const resolved = await resolveAuditBar(
      request({ base: "origin/main" }),
      says(read({}, "absent")),
    );

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    expect(resolved.source).toContain("at origin/main");
    expect(resolved.source).toContain("yet");
  });
});

describe("a policy that is there but cannot be read", () => {
  it("stops the run instead of judging on a bar the repository never set", async () => {
    const resolved = await resolveAuditBar(
      request({ base: "origin/main", minSecurityPrs: 30 }),
      says({
        status: "invalid",
        path: POLICY_FILE_NAME,
        reasons: [`${POLICY_FILE_NAME}: "autoMerge" must hold an object`],
      }),
    );

    expect(resolved.ok).toBe(false);
    if (resolved.ok) {
      return;
    }
    expect(resolved.reasons.join(" ")).toContain("could not be read");
  });

  it("names the policy even when the reader gave no reasons", async () => {
    const resolved = await resolveAuditBar(
      request({ base: "origin/main" }),
      says({ status: "invalid", path: POLICY_FILE_NAME, reasons: [] }),
    );

    expect(resolved.ok).toBe(false);
    if (resolved.ok) {
      return;
    }
    expect(resolved.reasons.join(" ")).toContain(POLICY_FILE_NAME);
  });
});

describe("the numbers on the command line", () => {
  it("reads a whole number of 0 or more", () => {
    expect(parseBarFlag("30", "min-security-prs")).toEqual({ value: 30, reason: undefined });
    expect(parseBarFlag("0", "max-wrong-merge-decisions").value).toBe(0);
  });

  it("leaves an unstated flag unstated, not zero", () => {
    // A minimum of zero is a bar anybody meets; the difference between the two is
    // the whole point of the bar.
    expect(parseBarFlag(undefined, "min-security-prs")).toEqual({
      value: undefined,
      reason: undefined,
    });
  });

  it("refuses a value a bar cannot be made from", () => {
    const parsed = parseBarFlag("abc", "min-security-prs");

    expect(parsed.value).toBeUndefined();
    expect(parsed.reason).toContain("--min-security-prs");
    expect(parsed.reason).toContain("abc");
  });
});
