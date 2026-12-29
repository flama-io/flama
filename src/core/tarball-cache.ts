/**
 * The on-disk tarball cache.
 *
 * Isolated from the registry client so the two concerns do not leak into each
 * other: this module knows how downloaded tarballs are named, keyed and
 * re-checked, and nothing about HTTP.
 *
 * Cache assumptions (stated here, not only in the README):
 *
 * - A cached tarball is only used after it is re-hashed and compared against
 *   the integrity hash recorded when it was first downloaded. A hit with no
 *   recorded hash is treated as untrustworthy and re-downloaded, because a
 *   cache hit is not proof of content.
 * - The cache holds only data derived from public package metadata, and never
 *   holds credentials: there is no token here, and the registry URL is stored
 *   redacted by the caller.
 * - Opening or writing the index can fail (read-only home directory, a file
 *   owned by another user, a locked database). That is not a verification
 *   failure: the cache degrades to memory-only for the run, a warning is
 *   reported, and verification continues — slower but still complete.
 *
 * The index is `better-sqlite3`, the driver the rest of the tool already uses
 * (`src/storage/database.ts`), and not the built-in `node:sqlite`: that module
 * is still experimental on the Node versions this tool supports, and Node
 * prints an `ExperimentalWarning` to stderr for it on first import, which would
 * put Node's own notice on every run's stderr.
 */

import BetterSqlite3 from "better-sqlite3";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { CACHE_DIR_MODE, cacheDirFromEnv, CacheDirError, validateCacheDir } from "./cache-dir.js";

/** Name of the SQLite index file inside the cache directory. */
export const CACHE_DB_NAME = "resolver.db";

/** Name of the subdirectory holding the tarball files. */
export const TARBALL_DIR_NAME = "tarballs";

/** Options accepted by {@link openTarballCache}. */
export interface TarballCacheOptions {
  /**
   * Cache directory to use. Defaults to {@link resolveTarballCacheDir} when set, then
   * `$XDG_CACHE_HOME/flama`, then `~/.cache/flama`.
   */
  readonly cacheDir?: string;
  /** Called when the index cannot be opened or written. */
  readonly onWarning?: (message: string) => void;
}

/** A cached tarball and the integrity hash it was stored with. */
export interface CachedTarball {
  /** Absolute path of the `.tgz` file. */
  readonly path: string;
  /** `algorithm-base64` hash recorded at download time, when there is one. */
  readonly integrity: string | undefined;
}

/** Read/write access to cached tarballs. */
export interface TarballCache {
  /** The cached tarball for a package version, or `undefined` on a miss. */
  get(name: string, version: string): CachedTarball | undefined;
  /**
   * Writes `bytes` into the cache and records them under `(name, version)`.
   *
   * @param tarballUrl Registry URL of the tarball, stored as given; the caller
   *   is responsible for redacting it first (see `redactUrl`).
   * @returns The path the tarball was written to, or `undefined` when it could
   *   not be stored (the download itself is still usable).
   */
  store(
    name: string,
    version: string,
    bytes: Uint8Array,
    integrity: string | undefined,
    tarballUrl: string,
  ): string | undefined;
  /** Forgets the cache entry, e.g. after a failed integrity re-check. */
  drop(name: string, version: string): void;
  /** Releases the index database, if one is open. */
  close(): void;
}

/**
 * Resolves the directory the tarball cache lives in.
 *
 * Precedence: an explicit override, `FLAMA_CACHE_DIR`, `$XDG_CACHE_HOME/flama`,
 * then `~/.flama` — the same precedence the verification cache in
 * `src/storage/database.ts` uses, with XDG inserted so a sandboxed run does not
 * have to point at the home directory explicitly.
 *
 * Every caller-supplied or environment value is validated by the shared
 * function in `src/core/cache-dir.ts` (absolute after `~` expansion, real or
 * creatable directory, symlinks resolved) and an invalid one raises
 * {@link CacheDirError} — never a silent fallback. Only the built-in defaults
 * need no validation.
 *
 * Does not create the directory: creating it is the cache's job, so a
 * read-only location surfaces as a degraded cache rather than a thrown error
 * here.
 *
 * @param cacheDir Explicit override, usually from resolver options. An empty
 *   string is an error, the same answer an empty `FLAMA_CACHE_DIR` value gets:
 *   one variable, one interpretation.
 * @returns An absolute path to the tarball cache directory.
 */
export function resolveTarballCacheDir(cacheDir?: string): string {
  if (cacheDir !== undefined) {
    return validateCacheDir(cacheDir, "cacheDir option");
  }
  const fromEnv = cacheDirFromEnv();
  if (fromEnv !== undefined) {
    return fromEnv;
  }
  const xdg = process.env["XDG_CACHE_HOME"];
  if (xdg !== undefined && xdg !== "") {
    // Not a setting of Flama, so a strange value here is no reason to stop a run.
    return resolve(xdg, "flama");
  }
  return resolve(homedir(), ".flama");
}

/** A cache that never persists anything, used when the index is unusable. */
function ephemeralCache(
  onWarning: ((message: string) => void) | undefined,
  why: string,
): TarballCache {
  onWarning?.(`Tarball cache disabled (${why}); every run re-downloads its tarballs`);
  return {
    get: () => undefined,
    store: () => undefined,
    drop: () => {},
    close: () => {},
  };
}

/**
 * Opens the tarball cache for a directory.
 *
 * Never throws for an unusable index: it degrades to a memory-only cache.
 * An invalid cache directory is the exception — that raises
 * {@link CacheDirError}, because degrading would hide a misconfiguration.
 */
export function openTarballCache(options: TarballCacheOptions = {}): TarballCache {
  const onWarning = options.onWarning;
  let db: BetterSqlite3.Database;
  let tarballDir: string;
  try {
    const dir = resolveTarballCacheDir(options.cacheDir);
    // Creates the cache directory owner-only (0o700) when missing.
    // A valid place that cannot be written, such as a read-only home, only
    // means no cache.
    mkdirSync(dir, { recursive: true, mode: CACHE_DIR_MODE });
    tarballDir = join(dir, TARBALL_DIR_NAME);
    mkdirSync(tarballDir, { recursive: true });
    db = new BetterSqlite3(join(dir, CACHE_DB_NAME));
    db.exec(
      `CREATE TABLE IF NOT EXISTS tarballs (
         name TEXT NOT NULL,
         version TEXT NOT NULL,
         file_path TEXT NOT NULL,
         tarball_url TEXT NOT NULL,
         integrity TEXT,
         fetched_at TEXT NOT NULL,
         PRIMARY KEY (name, version)
       )`,
    );
  } catch (err) {
    if (err instanceof CacheDirError) {
      throw err;
    }
    return ephemeralCache(onWarning, err instanceof Error ? err.message : String(err));
  }

  return {
    get(name, version) {
      try {
        const row = db
          .prepare("SELECT file_path, integrity FROM tarballs WHERE name = ? AND version = ?")
          .get(name, version) as { file_path: string; integrity: string | null } | undefined;
        if (row === undefined) return undefined;
        return { path: row.file_path, integrity: row.integrity ?? undefined };
      } catch (err) {
        onWarning?.(`Tarball cache read failed: ${describe(err)}`);
        return undefined;
      }
    },
    store(name, version, bytes, integrity, tarballUrl) {
      const fileName = `${encodeURIComponent(name)}-${encodeURIComponent(version)}.tgz`;
      const filePath = join(tarballDir, fileName);
      try {
        writeFileSync(filePath, bytes);
        db.prepare(
          `INSERT INTO tarballs (name, version, file_path, tarball_url, integrity, fetched_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(name, version) DO UPDATE SET
             file_path = excluded.file_path,
             tarball_url = excluded.tarball_url,
             integrity = excluded.integrity,
             fetched_at = excluded.fetched_at`,
        ).run(name, version, filePath, tarballUrl, integrity ?? null, new Date().toISOString());
        return filePath;
      } catch (err) {
        onWarning?.(`Tarball cache write failed: ${describe(err)}`);
        return undefined;
      }
    },
    drop(name, version) {
      try {
        db.prepare("DELETE FROM tarballs WHERE name = ? AND version = ?").run(name, version);
      } catch (err) {
        onWarning?.(`Tarball cache update failed: ${describe(err)}`);
      }
    },
    close() {
      try {
        db.close();
      } catch {
        // Closing is best effort; a leaked handle must not fail a run.
      }
    },
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** True when `path` points at something on disk. */
export function isReadableFile(path: string): boolean {
  return existsSync(path);
}
