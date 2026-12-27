import { afterEach, describe, expect, it } from "vitest";

import {
  clearCache,
  getCachedSurface,
  getCachedVerification,
  getCacheStats,
  listCachedPackages,
  setCachedSurface,
  setCachedVerification,
  type JsonValue,
} from "./cache.js";
import { type Database, openDatabase } from "./database.js";

function freshDatabase(): Database {
  return openDatabase(":memory:");
}

const sampleSurface: JsonValue = {
  exports: {
    functions: ["alpha", "beta"],
    classes: [],
  },
};

const sampleResult: JsonValue = {
  safe: true,
  breakingChanges: [],
};

describe("cached package surfaces", () => {
  let db: Database;

  afterEach(() => {
    db.close();
  });

  it("returns null for a cache miss", () => {
    db = freshDatabase();
    expect(getCachedSurface(db, "left-pad", "1.0.0")).toBeNull();
  });

  it("round-trips a surface", () => {
    db = freshDatabase();
    setCachedSurface(db, "left-pad", "1.0.0", sampleSurface, "2026-01-01T00:00:00.000Z");
    expect(getCachedSurface(db, "left-pad", "1.0.0")).toEqual({
      surface: sampleSurface,
      analyzedAt: "2026-01-01T00:00:00.000Z",
    });
  });

  it("keeps different versions separate", () => {
    db = freshDatabase();
    setCachedSurface(db, "left-pad", "1.0.0", sampleSurface);
    expect(getCachedSurface(db, "left-pad", "2.0.0")).toBeNull();
  });

  it("overwrites a previously cached surface for the same name and version", () => {
    db = freshDatabase();
    setCachedSurface(db, "left-pad", "1.0.0", sampleSurface, "2026-01-01T00:00:00.000Z");
    const updated: JsonValue = { exports: { functions: ["alpha"] } };
    setCachedSurface(db, "left-pad", "1.0.0", updated, "2026-02-02T00:00:00.000Z");

    expect(getCachedSurface(db, "left-pad", "1.0.0")).toEqual({
      surface: updated,
      analyzedAt: "2026-02-02T00:00:00.000Z",
    });

    const rows = db.prepare("SELECT COUNT(*) AS count FROM packages").get() as {
      count: number;
    };
    expect(rows.count).toBe(1);
  });

  it("defaults analyzedAt to the current time", () => {
    db = freshDatabase();
    const before = new Date().toISOString();
    setCachedSurface(db, "left-pad", "1.0.0", sampleSurface);
    const cached = getCachedSurface(db, "left-pad", "1.0.0");
    expect(cached).not.toBeNull();
    if (cached === null) {
      throw new Error("expected a cached surface");
    }
    expect(cached.analyzedAt >= before).toBe(true);
    expect(new Date(cached.analyzedAt).toISOString()).toBe(cached.analyzedAt);
  });

  it("treats a corrupt cache entry as a miss", () => {
    db = freshDatabase();
    db.prepare(
      "INSERT INTO packages (name, version, api_surface_json, analyzed_at) VALUES (?, ?, ?, ?)",
    ).run("left-pad", "1.0.0", "{not json", "2026-01-01T00:00:00.000Z");
    expect(getCachedSurface(db, "left-pad", "1.0.0")).toBeNull();
  });
});

describe("cached verification results", () => {
  let db: Database;

  afterEach(() => {
    db.close();
  });

  it("returns null for a cache miss", () => {
    db = freshDatabase();
    expect(getCachedVerification(db, "left-pad", "1.0.0", "2.0.0")).toBeNull();
  });

  it("round-trips a result", () => {
    db = freshDatabase();
    setCachedVerification(
      db,
      "left-pad",
      "1.0.0",
      "2.0.0",
      sampleResult,
      "2026-01-01T00:00:00.000Z",
    );
    expect(getCachedVerification(db, "left-pad", "1.0.0", "2.0.0")).toEqual({
      result: sampleResult,
      verifiedAt: "2026-01-01T00:00:00.000Z",
    });
  });

  it("does not mix up version pairs", () => {
    db = freshDatabase();
    setCachedVerification(db, "left-pad", "1.0.0", "2.0.0", sampleResult);
    expect(getCachedVerification(db, "left-pad", "1.0.0", "3.0.0")).toBeNull();
    expect(getCachedVerification(db, "left-pad", "2.0.0", "3.0.0")).toBeNull();
  });

  it("overwrites a previous result for the same triple", () => {
    db = freshDatabase();
    setCachedVerification(db, "left-pad", "1.0.0", "2.0.0", sampleResult);
    const breaking: JsonValue = { safe: false, breakingChanges: ["alpha"] };
    setCachedVerification(db, "left-pad", "1.0.0", "2.0.0", breaking, "2026-03-03T00:00:00.000Z");

    expect(getCachedVerification(db, "left-pad", "1.0.0", "2.0.0")).toEqual({
      result: breaking,
      verifiedAt: "2026-03-03T00:00:00.000Z",
    });

    const rows = db.prepare("SELECT COUNT(*) AS count FROM verifications").get() as {
      count: number;
    };
    expect(rows.count).toBe(1);
  });

  it("defaults verifiedAt to the current time", () => {
    db = freshDatabase();
    const before = new Date().toISOString();
    setCachedVerification(db, "left-pad", "1.0.0", "2.0.0", sampleResult);
    const cached = getCachedVerification(db, "left-pad", "1.0.0", "2.0.0");
    expect(cached).not.toBeNull();
    if (cached === null) {
      throw new Error("expected a cached verification");
    }
    expect(cached.verifiedAt >= before).toBe(true);
  });

  it("treats a corrupt cache entry as a miss", () => {
    db = freshDatabase();
    db.prepare(
      `INSERT INTO verifications (package_name, from_version, to_version, result_json, verified_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run("left-pad", "1.0.0", "2.0.0", "definitely not json", "2026-01-01T00:00:00.000Z");
    expect(getCachedVerification(db, "left-pad", "1.0.0", "2.0.0")).toBeNull();
  });
});

describe("cache management helpers", () => {
  let db: Database;

  afterEach(() => {
    db.close();
  });

  it("reports zeroed stats on an empty cache", () => {
    db = freshDatabase();
    expect(getCacheStats(db)).toEqual({
      packageCount: 0,
      verificationCount: 0,
      lastVerificationDate: null,
    });
  });

  it("counts packages and verifications and finds the latest verification", () => {
    db = freshDatabase();
    setCachedSurface(db, "left-pad", "1.0.0", sampleSurface, "2026-01-01T00:00:00.000Z");
    setCachedSurface(db, "chalk", "5.0.0", sampleSurface, "2026-01-02T00:00:00.000Z");
    setCachedVerification(
      db,
      "left-pad",
      "1.0.0",
      "2.0.0",
      sampleResult,
      "2026-01-03T00:00:00.000Z",
    );
    setCachedVerification(db, "chalk", "5.0.0", "6.0.0", sampleResult, "2026-01-04T00:00:00.000Z");

    expect(getCacheStats(db)).toEqual({
      packageCount: 2,
      verificationCount: 2,
      lastVerificationDate: "2026-01-04T00:00:00.000Z",
    });
  });

  it("lists cached packages newest analysis first with versions and dates", () => {
    db = freshDatabase();
    setCachedSurface(db, "left-pad", "1.0.0", sampleSurface, "2026-01-01T00:00:00.000Z");
    setCachedSurface(db, "chalk", "5.0.0", sampleSurface, "2026-02-02T00:00:00.000Z");

    expect(listCachedPackages(db)).toEqual([
      { name: "chalk", version: "5.0.0", analyzedAt: "2026-02-02T00:00:00.000Z" },
      { name: "left-pad", version: "1.0.0", analyzedAt: "2026-01-01T00:00:00.000Z" },
    ]);
  });

  it("clears packages, verifications and reclaims space", () => {
    db = freshDatabase();
    setCachedSurface(db, "left-pad", "1.0.0", sampleSurface, "2026-01-01T00:00:00.000Z");
    setCachedVerification(
      db,
      "left-pad",
      "1.0.0",
      "2.0.0",
      sampleResult,
      "2026-01-02T00:00:00.000Z",
    );

    clearCache(db);

    expect(getCacheStats(db)).toEqual({
      packageCount: 0,
      verificationCount: 0,
      lastVerificationDate: null,
    });
  });

  it("is safe to clear an empty cache", () => {
    db = freshDatabase();
    expect(() => clearCache(db)).not.toThrow();
  });
});
