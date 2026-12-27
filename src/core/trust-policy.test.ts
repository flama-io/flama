/**
 * The trust policy values: how old a release must be, and which releases an
 * urgent fix may merge sooner.
 *
 * The rule these prove is that a broken policy is an error, never a default. A
 * repository that asked for ninety days must not silently get seven because the
 * value had a typo in it, and an exception that cannot be parsed must not be
 * dropped from the list the check consults.
 */

import { describe, expect, it } from "vitest";

import {
  DEFAULT_MIN_RELEASE_AGE_DAYS,
  isUrgentException,
  readMinimumReleaseAge,
  readUrgentExceptions,
} from "./trust-policy.js";

describe("FLAMA_MIN_RELEASE_AGE_DAYS", () => {
  it("defaults to seven days when unset, empty or blank", () => {
    for (const env of [
      {},
      { FLAMA_MIN_RELEASE_AGE_DAYS: undefined },
      { FLAMA_MIN_RELEASE_AGE_DAYS: "   " },
    ]) {
      expect(readMinimumReleaseAge(env)).toEqual({
        status: "configured",
        days: DEFAULT_MIN_RELEASE_AGE_DAYS,
      });
      expect(DEFAULT_MIN_RELEASE_AGE_DAYS).toBe(7);
    }
  });

  it("reads a whole number of days", () => {
    expect(readMinimumReleaseAge({ FLAMA_MIN_RELEASE_AGE_DAYS: " 30 " })).toEqual({
      status: "configured",
      days: 30,
    });
  });

  it("refuses zero, because it would waive the age rule for every release", () => {
    const age = readMinimumReleaseAge({ FLAMA_MIN_RELEASE_AGE_DAYS: "0" });

    expect(age.status).toBe("invalid");
    if (age.status === "invalid") {
      // The reason says what to do instead, so a repository that really does
      // need one fresh release names it in the exception list.
      expect(age.reason).toContain("FLAMA_URGENT_TRUST_EXCEPTIONS");
    }
  });

  it("refuses anything that is not a whole number of days", () => {
    for (const value of ["nine", "-1", "1.5", "7d", "0x10", "Infinity", "1e3", "+7", "07.5"]) {
      const age = readMinimumReleaseAge({ FLAMA_MIN_RELEASE_AGE_DAYS: value });
      expect(age.status, `expected "${value}" to be refused`).toBe("invalid");
      if (age.status === "invalid") {
        expect(age.reason).toContain("FLAMA_MIN_RELEASE_AGE_DAYS");
      }
    }
  });

  it("refuses an absurdly large minimum instead of reasoning about it", () => {
    const age = readMinimumReleaseAge({ FLAMA_MIN_RELEASE_AGE_DAYS: "99999999" });

    expect(age.status).toBe("invalid");
  });
});

describe("FLAMA_URGENT_TRUST_EXCEPTIONS", () => {
  it("reads no exceptions when unset", () => {
    expect(readUrgentExceptions({})).toEqual({ status: "read", releases: [] });
  });

  it("reads a comma-separated list and trims it", () => {
    expect(
      readUrgentExceptions({
        FLAMA_URGENT_TRUST_EXCEPTIONS: " left-pad@1.0.1 , @scope/dep@2.0.0 ",
      }),
    ).toEqual({
      status: "read",
      releases: ["left-pad@1.0.1", "@scope/dep@2.0.0"],
    });
  });

  it("reads an empty value as no exceptions", () => {
    expect(readUrgentExceptions({ FLAMA_URGENT_TRUST_EXCEPTIONS: "  ,,  " })).toEqual({
      status: "read",
      releases: [],
    });
  });

  it("refuses an entry that is not a name@version instead of guessing", () => {
    for (const value of [
      "left-pad",
      "@1.0.1",
      "left-pad@",
      "left-pad@^1.0.1",
      "left-pad@~1.0.1",
      "a b@1.0.0",
      "left pad@1.0.0",
    ]) {
      const exceptions = readUrgentExceptions({ FLAMA_URGENT_TRUST_EXCEPTIONS: value });
      expect(exceptions.status, `expected "${value}" to be refused`).toBe("invalid");
      if (exceptions.status === "invalid") {
        expect(exceptions.reasons.join(" ")).toContain("name@version");
      }
    }
  });

  it("matches only the exact release an entry names", () => {
    const exceptions = readUrgentExceptions({
      FLAMA_URGENT_TRUST_EXCEPTIONS: "left-pad@1.0.1",
    });

    expect(isUrgentException(exceptions, "left-pad", "1.0.1")).toBe(true);
    expect(isUrgentException(exceptions, "left-pad", "1.0.2")).toBe(false);
    expect(isUrgentException(exceptions, "other-pad", "1.0.1")).toBe(false);
  });

  it("waives nothing when the policy is unreadable", () => {
    const exceptions = readUrgentExceptions({ FLAMA_URGENT_TRUST_EXCEPTIONS: "nonsense" });

    expect(isUrgentException(exceptions, "left-pad", "1.0.1")).toBe(false);
  });
});
