import { homedir } from "node:os";
import { dirname, join } from "node:path";

import BetterSqlite3 from "better-sqlite3";

import { cacheDirFromEnv, ensureCacheDir } from "../core/cache-dir.js";

/** Default directory name (inside the user's home) used for the local cache. */
export const DEFAULT_CACHE_DIR_NAME = ".flama";

/** File name of the SQLite database inside the cache directory. */
export const DATABASE_FILE_NAME = "flama.db";

/** A better-sqlite3 database instance. */
export type Database = BetterSqlite3.Database;

/**
 * Resolves the cache directory.
 *
 * Precedence: the `FLAMA_CACHE_DIR` environment variable, otherwise
 * `~/.flama`. The environment is read on every call (not cached at module
 * load) so callers and tests can change it at runtime. A set-but-invalid
 * value is an error ({@link CacheDirError}), never a silent fallback — the
 * validation lives in `src/core/cache-dir.ts`, shared with the tarball cache.
 */
export function resolveCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = cacheDirFromEnv(env);
  if (fromEnv !== undefined) {
    return fromEnv;
  }
  return join(homedir(), DEFAULT_CACHE_DIR_NAME);
}

/** Resolves the full path of the SQLite database file inside the cache directory. */
export function resolveDatabasePath(cacheDir: string = resolveCacheDir()): string {
  return join(cacheDir, DATABASE_FILE_NAME);
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS packages (
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  api_surface_json TEXT NOT NULL,
  analyzed_at TEXT NOT NULL,
  PRIMARY KEY (name, version)
);

CREATE TABLE IF NOT EXISTS verifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  package_name TEXT NOT NULL,
  from_version TEXT NOT NULL,
  to_version TEXT NOT NULL,
  result_json TEXT NOT NULL,
  verified_at TEXT NOT NULL,
  UNIQUE (package_name, from_version, to_version)
);

CREATE INDEX IF NOT EXISTS idx_verifications_package
  ON verifications (package_name);
`;

/**
 * Creates (or updates) the database schema. Idempotent: safe to call on every
 * open, which is how the schema is created automatically on first use.
 */
export function applySchema(db: Database): void {
  db.exec(SCHEMA_SQL);
}

/**
 * Opens a SQLite database at `path`, creating parent directories when needed,
 * and applies the schema. Passing `":memory:"` yields an in-memory database,
 * which is what the tests use.
 */
export function openDatabase(path: string = resolveDatabasePath()): Database {
  if (path !== ":memory:") {
    // Creates the cache directory owner-only (0o700) when missing, and
    // validates the location (see src/core/cache-dir.ts).
    ensureCacheDir(dirname(path), "cache directory");
  }
  const db = new BetterSqlite3(path);
  try {
    applySchema(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

let database: Database | undefined;

/**
 * Returns the process-wide default database, opening it lazily on first use.
 * Honors `FLAMA_CACHE_DIR` at the moment of first access.
 */
export function getDatabase(): Database {
  database ??= openDatabase();
  return database;
}

/** Closes the process-wide default database, if one is open. */
export function closeDatabase(): void {
  database?.close();
  database = undefined;
}
