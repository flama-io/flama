/**
 * Tests for the glob and brace engine behind `include`/`exclude` matching.
 *
 * These pin the engine in isolation; the same rules seen through a real
 * `tsconfig.json` are covered by `ts-project.test.ts`.
 */

import { describe, expect, it } from "vitest";

import { expandBraces, matchesIncludeEntry } from "./ts-glob.js";

describe("expandBraces", () => {
  it("returns the pattern itself when no brace group pairs up", () => {
    expect(expandBraces("src/index.ts")).toEqual(["src/index.ts"]);
    expect(expandBraces("src/**/*.{ts")).toEqual(["src/**/*.{ts"]);
    expect(expandBraces("src/**/index}.ts")).toEqual(["src/**/index}.ts"]);
  });

  it("emits one pattern per alternative", () => {
    expect(expandBraces("src/*.{ts,tsx}")).toEqual(["src/*.ts", "src/*.tsx"]);
  });

  it("expands nested groups into every combination", () => {
    expect(expandBraces("src/*.{ts,{tsx,mts}}")).toEqual(["src/*.ts", "src/*.tsx", "src/*.mts"]);
  });
});

describe("matchesIncludeEntry", () => {
  it("reads a directory entry as every source file below it", () => {
    expect(matchesIncludeEntry("src", "src/index.ts", false)).toBe(true);
    expect(matchesIncludeEntry("src", "src/deep/util.ts", false)).toBe(true);
    expect(matchesIncludeEntry("src", "src", false)).toBe(true);
    expect(matchesIncludeEntry("", "src/index.ts", false)).toBe(false);
  });

  it("leaves JavaScript out of a directory entry unless allowJs is set", () => {
    expect(matchesIncludeEntry("src", "src/helper.js", false)).toBe(false);
    expect(matchesIncludeEntry("src", "src/helper.js", true)).toBe(true);
  });

  it("treats a plain file entry as exactly that file", () => {
    expect(matchesIncludeEntry("shims.d.ts", "shims.d.ts", false)).toBe(true);
    expect(matchesIncludeEntry("shims.d.ts", "src/shims.d.ts", false)).toBe(false);
  });

  it("matches `**`, `*` and `?` as the only wildcards", () => {
    expect(matchesIncludeEntry("src/**/util.ts", "src/a/b/util.ts", false)).toBe(true);
    expect(matchesIncludeEntry("src/**/util.ts", "src/util.ts", false)).toBe(true);
    expect(matchesIncludeEntry("src/*.ts", "src/a/util.ts", false)).toBe(false);
    expect(matchesIncludeEntry("src/?ndex.ts", "src/index.ts", false)).toBe(true);
    expect(matchesIncludeEntry("src/index.ts", "srcX/index.ts", false)).toBe(false);
  });

  it("matches a brace group as its alternatives", () => {
    expect(matchesIncludeEntry("src/**/*.{ts,tsx}", "src/app.tsx", false)).toBe(true);
    expect(matchesIncludeEntry("src/**/*.{test,spec}.ts", "src/a.spec.ts", false)).toBe(true);
    expect(matchesIncludeEntry("src/**/*.{test,spec}.ts", "src/a.ts", false)).toBe(false);
  });

  it("reads an unmatched brace as the character it is", () => {
    // The same literal reading TypeScript gives it: matches nothing real.
    expect(matchesIncludeEntry("src/**/*.{ts", "src/index.ts", false)).toBe(false);
    expect(matchesIncludeEntry("src/index}.ts", "src/index}.ts", false)).toBe(true);
  });
});
