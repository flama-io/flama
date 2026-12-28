import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  applySchema,
  closeDatabase,
  DEFAULT_CACHE_DIR_NAME,
  DATABASE_FILE_NAME,
  getDatabase,
  openDatabase,
  resolveCacheDir,
  resolveDatabasePath,
} from "./database.js";
import { CacheDirError } from "../core/cache-dir.js";

describe("resolveCacheDir", () => {
  it("uses ~/.flama by default", () => {
    expect(resolveCacheDir({})).toBe(join(homedir(), DEFAULT_CACHE_DIR_NAME));
  });

  it("prefers FLAMA_CACHE_DIR when set", () => {
    expect(resolveCacheDir({ FLAMA_CACHE_DIR: "/tmp/custom-cache" })).toBe("/tmp/custom-cache");
  });

  it("refuses an empty or whitespace-only FLAMA_CACHE_DIR instead of falling back", () => {
    expect(() => resolveCacheDir({ FLAMA_CACHE_DIR: "" })).toThrow(CacheDirError);
    expect(() => resolveCacheDir({ FLAMA_CACHE_DIR: "   " })).toThrow(CacheDirError);
  });
});

describe("resolveDatabasePath", () => {
  it("appends the database file name to the cache directory", () => {
    expect(resolveDatabasePath("/tmp/cache")).toBe(join("/tmp/cache", DATABASE_FILE_NAME));
    expect(resolveDatabasePath()).toBe(join(resolveCacheDir(), DATABASE_FILE_NAME));
  });
});

describe("openDatabase", () => {
  it("creates the schema automatically on an in-memory database", () => {
    const db = openDatabase(":memory:");
    try {
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as { name: string }[];
      expect(tables.map((t) => t.name)).toContain("packages");
      expect(tables.map((t) => t.name)).toContain("verifications");
    } finally {
      db.close();
    }
  });

  it("is idempotent: opening an existing database does not fail", () => {
    const db = openDatabase(":memory:");
    try {
      expect(() => applySchema(db)).not.toThrow();
    } finally {
      db.close();
    }
  });

  it("creates parent directories and the database file for file paths", () => {
    const dir = mkdtempSync(join(tmpdir(), "flama-test-"));
    try {
      const dbPath = join(dir, "nested", "cache", DATABASE_FILE_NAME);
      const db = openDatabase(dbPath);
      db.close();
      expect(existsSync(dbPath)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("default database singleton", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "flama-cache-"));
    vi.stubEnv("FLAMA_CACHE_DIR", dir);
  });

  afterEach(() => {
    closeDatabase();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it("honors FLAMA_CACHE_DIR and reuses the same connection", () => {
    const db = getDatabase();
    expect(getDatabase()).toBe(db);
    expect(existsSync(join(dir, DATABASE_FILE_NAME))).toBe(true);
  });

  it("reads FLAMA_CACHE_DIR at first access, not at import time", () => {
    getDatabase(); // open one connection against the first directory
    closeDatabase();
    vi.stubEnv("FLAMA_CACHE_DIR", join(dir, "other"));
    getDatabase();
    expect(existsSync(join(dir, "other", DATABASE_FILE_NAME))).toBe(true);
  });
});
