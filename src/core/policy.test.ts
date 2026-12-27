/**
 * Unit tests for the merge policy reader (`core/policy.ts`).
 *
 * The rules asserted here are the ones that keep a policy file from being a
 * second door into the pipeline:
 *
 * - a value is validated, never coerced — `"false"` is not `false`;
 * - an unknown key is an error, so a misspelled knob is never read as a default;
 * - the defaults are the strict ones, and every one of them is asserted;
 * - a command is one command, not a line a shell would interpret;
 * - prototype-walking keys are refused.
 */

import { describe, expect, it } from "vitest";

import { DEFAULT_MERGE_POLICY, parseMergePolicy, POLICY_FILE_NAME } from "./policy.js";

/** Parses a policy written inline, so a test reads like the file it means. */
function parse(text: string) {
  return parseMergePolicy(text);
}

describe("the policy in force when nothing is stated", () => {
  it("refuses to merge an uncovered upgrade and enforces the report", () => {
    expect(DEFAULT_MERGE_POLICY.allowUncoveredMerge).toBe(false);
    expect(DEFAULT_MERGE_POLICY.reportOnly).toBe(false);
  });

  it("holds an age rule, and no exceptions, scripts, entry points or commands", () => {
    expect(DEFAULT_MERGE_POLICY.minimumReleaseAgeDays).toBe(7);
    expect(DEFAULT_MERGE_POLICY.urgentExceptions).toEqual([]);
    expect(DEFAULT_MERGE_POLICY.allowedInstallScripts).toEqual([]);
    expect(DEFAULT_MERGE_POLICY.entryPoints).toEqual([]);
    expect(DEFAULT_MERGE_POLICY.deployedOutput).toEqual([]);
    expect(DEFAULT_MERGE_POLICY.build).toBeUndefined();
    expect(DEFAULT_MERGE_POLICY.test).toBeUndefined();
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
    const parsed = parse(`{ "reportOnly": "false", "allowUncoveredMerge": "yes" }`);

    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.reasons).toHaveLength(2);
    }
  });
});

describe("booleans", () => {
  it("refuses a string where a boolean belongs", () => {
    const parsed = parse(`{ "allowUncoveredMerge": "false" }`);

    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.reasons.join(" ")).toMatch(/allowUncoveredMerge.*must be true or false/);
    }
  });

  it("refuses a number, a list and null", () => {
    for (const text of [`{ "reportOnly": 0 }`, `{ "reportOnly": [] }`, `{ "reportOnly": null }`]) {
      expect(parse(text).ok, text).toBe(false);
    }
  });

  it("reads the booleans it was given", () => {
    const parsed = parse(`{ "reportOnly": true, "allowUncoveredMerge": true }`);

    expect(parsed).toEqual({
      ok: true,
      policy: { ...DEFAULT_MERGE_POLICY, reportOnly: true, allowUncoveredMerge: true },
    });
  });
});

describe("minimumReleaseAgeDays", () => {
  it("reads a whole number of days", () => {
    const parsed = parse(`{ "minimumReleaseAgeDays": 30 }`);

    expect(parsed.ok && parsed.policy.minimumReleaseAgeDays).toBe(30);
  });

  it("refuses zero, which would waive the age rule without naming a release", () => {
    const parsed = parse(`{ "minimumReleaseAgeDays": 0 }`);

    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.reasons.join(" ")).toMatch(/at least 1 day/);
    }
  });

  it("refuses a fraction, a string and a negative", () => {
    for (const text of [
      `{ "minimumReleaseAgeDays": 1.5 }`,
      `{ "minimumReleaseAgeDays": "7" }`,
      `{ "minimumReleaseAgeDays": -1 }`,
      `{ "minimumReleaseAgeDays": null }`,
    ]) {
      expect(parse(text).ok, text).toBe(false);
    }
  });

  it("refuses an age no check could reason about", () => {
    const parsed = parse(`{ "minimumReleaseAgeDays": 40000 }`);

    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.reasons.join(" ")).toMatch(/more than the 36500 days/);
    }
  });
});

describe("urgentExceptions", () => {
  it("reads name@version entries", () => {
    const parsed = parse(`{ "urgentExceptions": ["left-pad@1.2.3", "@scope/pkg@0.0.1"] }`);

    expect(parsed.ok && parsed.policy.urgentExceptions).toEqual([
      "left-pad@1.2.3",
      "@scope/pkg@0.0.1",
    ]);
  });

  it("refuses an entry that is not one release", () => {
    for (const entry of ["left-pad", "left-pad@^1.0.0", "left-pad@1.0.0 extra", ""]) {
      const parsed = parse(`{ "urgentExceptions": ["${entry}"] }`);

      expect(parsed.ok, entry).toBe(false);
    }
  });

  it("refuses a list that is not a list of strings", () => {
    for (const text of [
      `{ "urgentExceptions": "left-pad@1.0.0" }`,
      `{ "urgentExceptions": ["left-pad@1.0.0", 3] }`,
      `{ "urgentExceptions": null }`,
    ]) {
      expect(parse(text).ok, text).toBe(false);
    }
  });
});

describe("allowedInstallScripts", () => {
  it("reads package names, scoped or not", () => {
    const parsed = parse(`{ "allowedInstallScripts": ["esbuild", "@sentry/cli"] }`);

    expect(parsed.ok && parsed.policy.allowedInstallScripts).toEqual(["esbuild", "@sentry/cli"]);
  });

  it("refuses anything that is not a package name, so a script cannot be smuggled in", () => {
    for (const entry of [
      "npm install",
      "esbuild postinstall && curl x",
      "-y",
      "@scope/pkg@1.0.0",
    ]) {
      const parsed = parse(`{ "allowedInstallScripts": ["${entry}"] }`);

      expect(parsed.ok, entry).toBe(false);
    }
  });
});

describe("paths", () => {
  it("reads relative paths inside the repository", () => {
    const parsed = parse(`{ "entryPoints": ["src/index.ts"], "deployedOutput": ["dist"] }`);

    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.policy.entryPoints).toEqual(["src/index.ts"]);
      expect(parsed.policy.deployedOutput).toEqual(["dist"]);
    }
  });

  it("refuses a path that escapes the repository, or is absolute, or empty", () => {
    for (const entry of ["../secrets", "/etc/passwd", "src/../x", "a//b", "a\\b", ""]) {
      const parsed = parse(`{ "entryPoints": ["${entry.replace(/\\/g, "\\\\")}"] }`);

      expect(parsed.ok, entry).toBe(false);
    }
  });
});

describe("commands", () => {
  it("reads a command and an optional timeout", () => {
    const parsed = parse(
      `{ "build": { "command": "npm run compile", "timeoutMs": 120000 }, "test": { "command": "vitest run" } }`,
    );

    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.policy.build).toEqual({ command: "npm run compile", timeoutMs: 120000 });
      expect(parsed.policy.test).toEqual({ command: "vitest run", timeoutMs: undefined });
    }
  });

  it("refuses a line that is not one command", () => {
    for (const text of [
      "npm ci && npm test",
      "npm test; rm -rf /",
      "npm test | tee log",
      "npm test > out",
      "npm test `id`",
      "npm test $X",
      "npm test\\nci",
      "npm test &",
    ]) {
      const parsed = parse(`{ "build": { "command": ${JSON.stringify(text)} } }`);

      expect(parsed.ok, text).toBe(false);
      if (!parsed.ok) {
        expect(parsed.reasons.join(" ")).toMatch(/one command, not a line/);
      }
    }
  });

  it("refuses a command that would be read as a flag", () => {
    const parsed = parse(`{ "test": { "command": "--watch" } }`);

    expect(parsed.ok).toBe(false);
  });

  it("refuses a padded command, an empty one and a missing one", () => {
    expect(parse(`{ "test": { "command": " npm test " } }`).ok).toBe(false);
    expect(parse(`{ "test": { "command": "   " } }`).ok).toBe(false);
    expect(parse(`{ "test": {} }`).ok).toBe(false);
    expect(parse(`{ "test": "npm test" }`).ok).toBe(false);
  });

  it("refuses a timeout outside the range a command may be given", () => {
    expect(parse(`{ "test": { "command": "npm test", "timeoutMs": 0 } }`).ok).toBe(false);
    expect(parse(`{ "test": { "command": "npm test", "timeoutMs": 10 } }`).ok).toBe(false);
    expect(parse(`{ "test": { "command": "npm test", "timeoutMs": 4000000 } }`).ok).toBe(false);
    expect(parse(`{ "test": { "command": "npm test", "timeoutMs": 60000.5 } }`).ok).toBe(false);
  });

  it("will not let a command outlast the check that runs it", () => {
    // The build-and-test check reports `unknown` at its own 30-minute budget, so a
    // longer per-command timeout could never be honoured; the policy cannot widen
    // the bound.
    const over = parse(`{ "test": { "command": "npm test", "timeoutMs": 1800001 } }`);
    expect(over.ok).toBe(false);
    if (!over.ok) {
      expect(over.reasons.join(" ")).toMatch(/outside the 1000\u20131800000 milliseconds/);
    }
    expect(parse(`{ "test": { "command": "npm test", "timeoutMs": 1800000 } }`).ok).toBe(true);
  });
});

describe("every key at once", () => {
  it("reads a policy that states all of it", () => {
    const parsed = parse(`{
      "reportOnly": true,
      "allowUncoveredMerge": false,
      "minimumReleaseAgeDays": 14,
      "urgentExceptions": ["left-pad@1.2.3"],
      "allowedInstallScripts": ["esbuild"],
      "entryPoints": ["src/index.ts"],
      "deployedOutput": ["dist"],
      "build": { "command": "npm run compile" },
      "test": { "command": "npm test", "timeoutMs": 300000 }
    }`);

    expect(parsed.ok).toBe(true);
    expect(parsed).toEqual({
      ok: true,
      policy: {
        reportOnly: true,
        allowUncoveredMerge: false,
        minimumReleaseAgeDays: 14,
        urgentExceptions: ["left-pad@1.2.3"],
        allowedInstallScripts: ["esbuild"],
        entryPoints: ["src/index.ts"],
        deployedOutput: ["dist"],
        build: { command: "npm run compile", timeoutMs: undefined },
        test: { command: "npm test", timeoutMs: 300000 },
      },
    });
  });

  it("collects every reason rather than stopping at the first", () => {
    const parsed = parse(`{
      "nope": true,
      "reportOnly": "yes",
      "minimumReleaseAgeDays": 0,
      "urgentExceptions": ["not-a-release"]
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
