/**
 * Unit tests for the merge policy reader (`core/policy.ts`).
 *
 * The rules asserted here are the ones that keep a policy file from being a
 * second door into the pipeline:
 *
 * - a value is validated, never coerced — `"false"` is not `false`;
 * - an unknown key is an error, so a misspelled knob is never read as a default;
 * - the defaults are the strict ones, and every one of them is asserted;
 * - prototype-walking keys are refused.
 */

import { describe, expect, it } from "vitest";

import { DEFAULT_MERGE_POLICY, parseMergePolicy, POLICY_FILE_NAME } from "./policy.js";

/** Parses a policy written inline, so a test reads like the file it means. */
function parse(text: string) {
  return parseMergePolicy(text);
}

describe("the policy in force when nothing is stated", () => {
  it("reports as usual, and leaves auto-merge undecided", () => {
    expect(DEFAULT_MERGE_POLICY).toEqual({ reportOnly: false, autoMerge: undefined });
  });

  it("reads an empty object as every default", () => {
    const parsed = parse("{}");

    expect(parsed).toEqual({ ok: true, policy: DEFAULT_MERGE_POLICY });
  });
});

describe("a policy file that is not one", () => {
  it("refuses text that is not JSON, and says why", () => {
    const parsed = parse("reportOnly: true");

    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.reasons.join(" ")).toMatch(/not valid JSON/);
    }
  });

  it("refuses a document that is not an object", () => {
    for (const text of ["[]", "null", "true", '"reportOnly"']) {
      const parsed = parse(text);

      expect(parsed.ok, text).toBe(false);
    }
  });

  it("refuses an unknown key rather than ignoring it", () => {
    // The point of the rule: a misspelled `reportOnly` would otherwise read as
    // "not set", i.e. as the safe-looking default, and nobody would notice.
    const parsed = parse(`{ "reportOlny": true }`);

    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.reasons.join(" ")).toContain("reportOlny");
    }
  });

  it("refuses a key that would walk into a prototype", () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const parsed = parse(`{ "${key}": {} }`);

      expect(parsed.ok, key).toBe(false);
      if (!parsed.ok) {
        expect(parsed.reasons.join(" ")).toContain(key);
      }
    }
  });

  it("never replaces a bad policy with the defaults", () => {
    // An invalid policy has to be an error the caller stops on, not a fallback:
    // a repository that stated a policy it got wrong gets no policy silently.
    const parsed = parse(`{ "reportOnly": "false", "autoMerge": "yes" }`);

    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.reasons).toHaveLength(2);
    }
  });
});

describe("booleans", () => {
  it("refuses a string where a boolean belongs", () => {
    const parsed = parse(`{ "reportOnly": "false" }`);

    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.reasons.join(" ")).toMatch(/reportOnly.*must be true or false/);
    }
  });

  it("refuses a number, a list and null", () => {
    for (const text of [`{ "reportOnly": 0 }`, `{ "reportOnly": [] }`, `{ "reportOnly": null }`]) {
      expect(parse(text).ok, text).toBe(false);
    }
  });

  it("reads the booleans it was given", () => {
    const parsed = parse(`{ "reportOnly": true }`);

    expect(parsed).toEqual({
      ok: true,
      policy: { ...DEFAULT_MERGE_POLICY, reportOnly: true },
    });
  });
});

describe("settings of earlier versions", () => {
  it("are refused by name, so that nobody relies on one that does nothing", () => {
    for (const key of ["allowUncoveredMerge", "minimumReleaseAgeDays", "entryPoints", "test"]) {
      const parsed = parse(`{ "${key}": true }`);
      expect(parsed.ok, key).toBe(false);
      if (!parsed.ok) expect(parsed.reasons.join(" ")).toContain(key);
    }
  });
});

describe("every key at once", () => {
  it("reads a policy that states all of it", () => {
    const autoMerge = { enabled: true, minSecurityPrs: 30, maxWrongMergeDecisions: 0 };
    expect(parse(JSON.stringify({ reportOnly: true, autoMerge }))).toEqual({
      ok: true,
      policy: { reportOnly: true, autoMerge },
    });
  });

  it("collects every reason rather than stopping at the first", () => {
    const parsed = parse(`{
      "nope": true,
      "reportOnly": "yes",
      "autoMerge": { "enabled": 1, "minSecurityPrs": -1 }
    }`);

    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.reasons).toHaveLength(4);
    }
  });

  it("names the file in every reason, so the reader knows where to look", () => {
    const parsed = parse(`{ "reportOnly": 1 }`);

    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      for (const reason of parsed.reasons) {
        expect(reason).toContain(POLICY_FILE_NAME);
      }
    }
  });
});
