/**
 * Tests for the range arithmetic behind the compatibility check.
 *
 * The rule this suite protects: an unreadable range is `undefined`, never
 * `false`. A fabricated "no overlap" would either break a working upgrade or,
 * worse in the other direction, hide a real one.
 */

import { describe, expect, it } from "vitest";

import { compareVersions, parseRange, rangesOverlap, satisfies } from "./semver-range.js";

describe("compareVersions", () => {
  it("orders versions the way npm does", () => {
    expect(compareVersions("1.0.0", "1.0.1")).toBeLessThan(0);
    expect(compareVersions("2.0.0", "10.0.0")).toBeLessThan(0);
    expect(compareVersions("1.2.3", "1.2.3")).toBe(0);
    expect(compareVersions("1.10.0", "1.9.0")).toBeGreaterThan(0);
    expect(compareVersions("1.0.1", "1.0.0")).toBeGreaterThan(0);
  });

  it("accepts a leading v and ignores a build tag", () => {
    expect(compareVersions("v1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("1.0.0+build.5", "1.0.0")).toBe(0);
  });

  it("puts a prerelease below the release it precedes", () => {
    expect(compareVersions("1.0.0-beta.1", "1.0.0")).toBeLessThan(0);
    expect(compareVersions("1.0.0-beta.2", "1.0.0-beta.1")).toBeGreaterThan(0);
  });

  it("returns undefined for text that is not a version", () => {
    expect(compareVersions("latest", "1.0.0")).toBeUndefined();
    expect(compareVersions("^1.0.0", "1.0.0")).toBeUndefined();
  });
});

describe("satisfies", () => {
  const cases: readonly (readonly [string, string, boolean])[] = [
    ["18.19.0", "^18.0.0", true],
    ["19.0.0", "^18.0.0", false],
    ["18.0.0", "^18.0.0", true],
    ["1.2.9", "~1.2.3", true],
    ["1.3.0", "~1.2.3", false],
    ["1.2.3", ">=1.2.3", true],
    ["1.2.2", ">=1.2.3", false],
    ["1.2.3", ">1.2.3", false],
    ["1.2.4", ">1.2.3", true],
    ["1.2.3", "<=1.2.3", true],
    ["1.2.4", "<=1.2.3", false],
    ["1.2.3", "=1.2.3", true],
    ["1.2.3", "1.2.3", true],
    ["1.2.4", "1.2.3", false],
    ["20.1.0", "*", true],
    ["20.1.0", "x", true],
    ["18.0.0", "18", true],
    ["19.0.0", "18", false],
    ["18.0.0", ">= 18", true],
    ["17.0.0", ">= 18 < 20", false],
    ["0.2.5", "^0.2.3", true],
    ["0.3.0", "^0.2.3", false],
    ["0.0.3", "^0.0.3", true],
    ["0.0.4", "^0.0.3", false],
    ["0.9.0", "^0", true],
    ["0.0.9", "^0.0", true],
    ["18.9.0", "~18", true],
    ["18.3.0", "~18.2", false],
    ["18.5.0", ">18", false],
    ["19.0.0", ">18", true],
    ["18.5.0", "<=18", true],
    ["19.0.0", "<=18", false],
    ["18.0.0", ">18.0.0 >=18.0.0", false],
    ["18.2.5", "18.2", true],
    ["18.3.0", "18.2", false],
    ["18.19.0", ">=18 <20", true],
    ["20.0.0", ">=18 <20", false],
    ["17.9.0", "^16 || ^18 || >=20", false],
    ["22.0.0", "^16 || ^18 || >=20", true],
    ["19.0.0", "^16 || ^18 || >=20", false],
  ];

  for (const [version, range, expected] of cases) {
    it(`${version} ${expected ? "satisfies" : "does not satisfy"} ${range}`, () => {
      expect(satisfies(version, range)).toBe(expected);
    });
  }

  it("reports an unsupported range as unknown rather than false", () => {
    expect(satisfies("18.0.0", "workspace:*")).toBeUndefined();
    expect(satisfies("18.0.0", "npm:other@^1")).toBeUndefined();
  });
});

describe("rangesOverlap", () => {
  it("finds a shared version when one exists", () => {
    expect(rangesOverlap(">=18", "<20")).toBe(true);
    expect(rangesOverlap("^18.0.0", ">=18.10.0")).toBe(true);
  });

  it("reports no overlap when the ranges are disjoint", () => {
    expect(rangesOverlap("^16.0.0", ">=18")).toBe(false);
    expect(rangesOverlap(">=20", ">=18 <20")).toBe(false);
    expect(rangesOverlap(">=18 <19", ">=20")).toBe(false);
    expect(rangesOverlap("~1.2.3", "~1.3.0")).toBe(false);
  });

  it("treats an open range as overlapping everything", () => {
    expect(rangesOverlap("*", "^18.0.0")).toBe(true);
    expect(rangesOverlap("", "^18.0.0")).toBe(true);
  });

  it("is unknown when either side cannot be read", () => {
    expect(rangesOverlap("^18.0.0", "latest")).toBeUndefined();
    expect(rangesOverlap("not a range", "^18.0.0")).toBeUndefined();
  });

  it("is symmetric", () => {
    for (const [a, b] of [
      ["^18.0.0", ">=18.10.0"],
      ["^16.0.0", ">=18"],
      ["latest", "^18.0.0"],
    ] as const) {
      expect(rangesOverlap(a, b)).toBe(rangesOverlap(b, a));
    }
  });
});

describe("parseRange", () => {
  it("keeps the raw text so a report can quote what the manifest said", () => {
    expect(parseRange(">=18 <20")?.raw).toBe(">=18 <20");
  });

  it("splits a union into one interval per term", () => {
    expect(parseRange("^16 || >=20")?.intervals).toHaveLength(2);
  });

  it("treats an empty range as unbounded", () => {
    expect(parseRange("")?.intervals).toEqual([{ lower: undefined, upper: undefined }]);
  });

  it("returns undefined for a range it cannot read", () => {
    expect(parseRange("latest")).toBeUndefined();
  });
});

describe("prereleases", () => {
  // The answers are those of npm's own `semver` package.
  it.each([
    ["2.0.0-rc.24", "2.0.0-rc.24", true],
    ["2.0.0-beta.3", "^1.7.1 || 2.0.0-beta.2 || 2.0.0-beta.3", true],
    ["1.2.3-beta.4", "^1.2.3-beta.2", true],
    ["1.2.3-beta.1", "^1.2.3-beta.2", false],
    ["1.3.0-beta.4", "^1.2.3-beta.2", false],
    ["2.0.0-beta.1", "^1.2.3", false],
    ["2.0.0-beta.1", "*", false],
    ["2.0.0", "^2.0.0-rc.1", true],
    ["7.29.7", "^7.4.0 || ^8.0.0-0 <8.0.0", true],
    ["8.0.0-rc.1", "^7.4.0 || ^8.0.0-0 <8.0.0", true],
    ["8.0.0", "^7.4.0 || ^8.0.0-0 <8.0.0", false],
  ])("%s in %s is %s", (version, range, expected) => {
    expect(satisfies(version, range)).toBe(expected);
  });

  it("still says nothing about a range it cannot read", () => {
    expect(satisfies("1.0.0", "latest")).toBeUndefined();
    expect(satisfies("2.0.0", "latest || ^2.0.0")).toBe(true);
  });
});

describe("a range from one version to another", () => {
  it.each([
    ["3.0.0", "2 - 3", true],
    ["3.9.9", "2 - 3", true],
    ["4.0.0", "2 - 3", false],
    ["0.88.2", "0.86 - 0.88", true],
    ["2.3.5", "1.2.3 - 2.3.4", false],
    ["1.2.2", "1.2.3 - 2.3.4", false],
    ["5.0.0", "1 - 2 || 5", true],
  ])("%s in %s is %s", (version, range, expected) => {
    expect(satisfies(version, range)).toBe(expected);
  });
});
