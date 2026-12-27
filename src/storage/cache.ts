import type { Database } from "./database.js";

/** A JSON value as stored in the cache columns. */
export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** A cached API surface together with the time it was analyzed. */
export interface CachedSurface {
  surface: JsonValue;
  analyzedAt: string;
}

/** A cached verification result together with the time it was verified. */
export interface CachedVerification {
  result: JsonValue;
  verifiedAt: string;
}

/** Parses a JSON cache column, returning `null` for corrupt payloads. */
function parseJsonColumn(json: string): JsonValue | null {
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed as JsonValue;
  } catch {
    return null;
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Stores (or replaces) the cached API surface for a package version.
 *
 * The most recent write wins; `analyzedAt` defaults to the current UTC time.
 */
export function setCachedSurface(
  db: Database,
  packageName: string,
  version: string,
  surface: JsonValue,
  analyzedAt: string = nowIso(),
): void {
  const stmt = db.prepare(`
    INSERT INTO packages (name, version, api_surface_json, analyzed_at)
    VALUES (@name, @version, @apiSurfaceJson, @analyzedAt)
    ON CONFLICT (name, version) DO UPDATE SET
      api_surface_json = excluded.api_surface_json,
      analyzed_at = excluded.analyzed_at
  `);
  stmt.run({
    name: packageName,
    version,
    apiSurfaceJson: JSON.stringify(surface),
    analyzedAt,
  });
}

/**
 * Returns the cached API surface for a package version, or `null` when there
 * is no (or a corrupt) cache entry.
 */
export function getCachedSurface(
  db: Database,
  packageName: string,
  version: string,
): CachedSurface | null {
  const row = db
    .prepare("SELECT api_surface_json, analyzed_at FROM packages WHERE name = ? AND version = ?")
    .get(packageName, version) as { api_surface_json: string; analyzed_at: string } | undefined;
  if (row === undefined) {
    return null;
  }
  const surface = parseJsonColumn(row.api_surface_json);
  if (surface === null) {
    // Corrupt entry: treat as a cache miss so callers refetch and overwrite it.
    return null;
  }
  return { surface, analyzedAt: row.analyzed_at };
}

/**
 * Stores (or replaces) the cached verification result for a package version
 * pair. Re-verifying the same triple overwrites the previous result.
 * `verifiedAt` defaults to the current UTC time.
 */
export function setCachedVerification(
  db: Database,
  packageName: string,
  fromVersion: string,
  toVersion: string,
  result: JsonValue,
  verifiedAt: string = nowIso(),
): void {
  const stmt = db.prepare(`
    INSERT INTO verifications (package_name, from_version, to_version, result_json, verified_at)
    VALUES (@packageName, @fromVersion, @toVersion, @resultJson, @verifiedAt)
    ON CONFLICT (package_name, from_version, to_version) DO UPDATE SET
      result_json = excluded.result_json,
      verified_at = excluded.verified_at
  `);
  stmt.run({
    packageName,
    fromVersion,
    toVersion,
    resultJson: JSON.stringify(result),
    verifiedAt,
  });
}

/**
 * Returns the cached verification result for a package version pair, or
 * `null` when there is no (or a corrupt) cache entry.
 */
export function getCachedVerification(
  db: Database,
  packageName: string,
  fromVersion: string,
  toVersion: string,
): CachedVerification | null {
  const row = db
    .prepare(
      "SELECT result_json, verified_at FROM verifications WHERE package_name = ? AND from_version = ? AND to_version = ?",
    )
    .get(packageName, fromVersion, toVersion) as
    { result_json: string; verified_at: string } | undefined;
  if (row === undefined) {
    return null;
  }
  const result = parseJsonColumn(row.result_json);
  if (result === null) {
    // Corrupt entry: treat as a cache miss so callers re-verify and overwrite it.
    return null;
  }
  return { result, verifiedAt: row.verified_at };
}

/** A cached package version together with when its API surface was analyzed. */
export interface CachedPackageInfo {
  name: string;
  version: string;
  analyzedAt: string;
}

/** Aggregate cache statistics, shown by `flama cache status`. */
export interface CacheStats {
  /** Number of cached (package, version) surfaces. */
  packageCount: number;
  /** Number of cached verification results. */
  verificationCount: number;
  /** ISO timestamp of the most recent verification, or `null` if none was cached. */
  lastVerificationDate: string | null;
}

/** All cached package versions with their analysis dates, newest analysis first. */
export function listCachedPackages(db: Database): CachedPackageInfo[] {
  const rows = db
    .prepare(
      "SELECT name, version, analyzed_at FROM packages ORDER BY analyzed_at DESC, name ASC, version ASC",
    )
    .all() as Array<{ name: string; version: string; analyzed_at: string }>;
  return rows.map((row) => ({
    name: row.name,
    version: row.version,
    analyzedAt: row.analyzed_at,
  }));
}

/** Aggregate statistics over the cached packages and verifications. */
export function getCacheStats(db: Database): CacheStats {
  const packages = db.prepare("SELECT COUNT(*) AS count FROM packages").get() as
    { count: number } | undefined;
  const verifications = db
    .prepare("SELECT COUNT(*) AS count, MAX(verified_at) AS last FROM verifications")
    .get() as { count: number; last: string | null } | undefined;
  return {
    packageCount: packages?.count ?? 0,
    verificationCount: verifications?.count ?? 0,
    lastVerificationDate: verifications?.last ?? null,
  };
}

/**
 * Removes all cached data (surfaces, verifications) and reclaims the space
 * with VACUUM. Idempotent: safe on an empty cache.
 */
export function clearCache(db: Database): void {
  db.exec("DELETE FROM packages;");
  db.exec("DELETE FROM verifications;");
  db.exec("VACUUM;");
}
