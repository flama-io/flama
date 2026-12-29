/**
 * Validation and creation of the Flama cache directory.
 *
 * The cache directory decides where Flama writes API surfaces, verification
 * results, downloaded tarballs and the SQLite indexes: it is the one location
 * another local user or process might try to influence (a shared or
 * pre-seeded directory replays attacker-chosen data — see
 * `docs/security-model.md`). So the value is validated at the edge where it
 * arrives (`FLAMA_CACHE_DIR` or an explicit override) and refused, not
 * silently repaired:
 *
 * - empty or whitespace-only values are an error, never "unset";
 * - after `~` expansion the path must be absolute (no cwd-relative surprise);
 * - symlinks are resolved (`fs.realpathSync.native`) so the path used is the
 *   real path a write lands on, not a link someone can repoint later;
 * - the path must be a directory, or creatable (some existing directory is an
 *   ancestor and no dangling symlink is in the way); a path under a file is
 *   refused;
 * - when the directory is created here, it gets owner-only permissions
 *   (`0o700`), so another user cannot read or pre-seed what Flama writes.
 *
 * Both readers of `FLAMA_CACHE_DIR` — the analysis database
 * (`src/storage/database.ts`) and the tarball cache (`src/core/tarball-cache.ts`)
 * — go through {@link cacheDirFromEnv}, so they cannot disagree about a value
 * again. An invalid value raises {@link CacheDirError}; the CLI maps it to exit
 * code 2 at startup rather than falling back to a default.
 */

import { existsSync, lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";

/** Permissions a cache directory created by Flama gets: owner only. */
export const CACHE_DIR_MODE = 0o700;

/** Raised when the cache directory value is invalid. Never repaired silently. */
export class CacheDirError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CacheDirError";
  }
}

/** Expands a leading `~` or `~/` to the user's home directory. */
export function expandHome(path: string): string {
  if (path === "~") {
    return homedir();
  }
  if (path.startsWith("~/")) {
    return join(homedir(), path.slice(2));
  }
  return path;
}

/**
 * Resolves symlinks in `target`, deepest existing ancestor first, and appends
 * the not-yet-existing tail unchanged. A target that exists gets its full real
 * path; a target that does not exist yet is anchored at the real path of its
 * nearest existing ancestor.
 */
function resolveSymlinks(target: string, label: string): string {
  let current = target;
  const missing: string[] = [];
  for (;;) {
    try {
      return join(realpathSync.native(current), ...missing.reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        throw new CacheDirError(`${label}: path cannot be resolved: ${target}`);
      }
      const parent = dirname(current);
      if (parent === current) {
        throw new CacheDirError(`${label}: path cannot be resolved: ${target}`);
      }
      missing.push(basename(current));
      current = parent;
    }
  }
}

/**
 * True when `path` is creatable: some existing ancestor is a directory.
 * Throws when the nearest existing ancestor is not a directory (a file in the
 * way) or nothing exists at all. A dangling symlink among the ancestors is
 * refused by name: `mkdirSync` would then fail with a raw ENOENT deep down.
 */
function assertCreatable(path: string, label: string): void {
  let ancestor = dirname(path);
  for (;;) {
    let entry;
    try {
      entry = lstatSync(ancestor);
    } catch {
      entry = undefined;
    }
    if (entry !== undefined) {
      if (entry.isSymbolicLink()) {
        // `lstat` sees the link itself; only `stat` tells whether its target
        // is actually there. A dangling link must be refused, not created
        // through.
        try {
          statSync(ancestor);
        } catch {
          throw new CacheDirError(
            `${label}: cannot be created, dangling symlink in the path: ${ancestor}`,
          );
        }
      } else if (!entry.isDirectory()) {
        throw new CacheDirError(`${label}: cannot be created, a file is in the way: ${ancestor}`);
      }
      return;
    }
    const parent = dirname(ancestor);
    if (parent === ancestor) {
      throw new CacheDirError(`${label}: cannot be created, no existing parent directory`);
    }
    ancestor = parent;
  }
}

/**
 * Validates a raw cache directory value and returns the path to use.
 *
 * @param raw The value as given (environment variable or option).
 * @param label Name used in error messages, e.g. `FLAMA_CACHE_DIR`.
 * @throws {CacheDirError} When the value is empty/whitespace-only, not
 *   absolute after `~` expansion, a file instead of a directory, or not
 *   creatable.
 * @returns The absolute, symlink-resolved path.
 */
export function validateCacheDir(raw: string, label = "FLAMA_CACHE_DIR"): string {
  const trimmed = raw.trim();
  if (trimmed === "") {
    throw new CacheDirError(`${label}: must not be empty or whitespace-only`);
  }
  const expanded = expandHome(trimmed);
  if (!isAbsolute(expanded)) {
    throw new CacheDirError(`${label}: must be an absolute path after expansion, got "${raw}"`);
  }
  const resolved = resolveSymlinks(expanded, label);
  let stats;
  try {
    stats = statSync(resolved);
  } catch {
    stats = undefined;
  }
  if (stats !== undefined && !stats.isDirectory()) {
    throw new CacheDirError(`${label}: points to a file, not a directory: ${resolved}`);
  }
  if (stats === undefined) {
    // The path does not exist for `stat`. If `lstat` sees it anyway, it is a
    // dangling symlink: creating it would fail with a raw EEXIST (or ENOENT
    // through the link). Refuse it here, where the value is still named.
    try {
      lstatSync(resolved);
      throw new CacheDirError(`${label}: points to a dangling symlink: ${resolved}`);
    } catch (error) {
      if (error instanceof CacheDirError) {
        throw error;
      }
    }
    assertCreatable(resolved, label);
  }
  return resolved;
}

/**
 * Validates a cache directory value and ensures the directory exists, created
 * with owner-only permissions (`0o700`) when missing. An existing directory
 * keeps its permissions.
 *
 * @throws {CacheDirError} When the value is invalid (see {@link validateCacheDir}).
 * @returns The absolute, symlink-resolved path.
 */
export function ensureCacheDir(raw: string, label = "FLAMA_CACHE_DIR"): string {
  const resolved = validateCacheDir(raw, label);
  if (!existsSync(resolved)) {
    try {
      // `recursive` applies the mode to every directory it creates, so the
      // whole chain Flama adds is owner-only; existing directories keep theirs.
      mkdirSync(resolved, { recursive: true, mode: CACHE_DIR_MODE });
    } catch (error) {
      // Dangling symlinks are refused during validation; this wrap catches
      // anything else creation can hit (permissions, a race), so the CLI
      // still names the problem instead of "unexpected error".
      const reason = error instanceof Error ? error.message : String(error);
      throw new CacheDirError(`${label}: cannot be created: ${reason}`);
    }
  }
  return resolved;
}

/**
 * Reads and validates `FLAMA_CACHE_DIR` from `env`.
 *
 * The single place both cache subsystems read the variable: a set-but-invalid
 * value (empty, whitespace-only, relative, a file, ...) raises
 * {@link CacheDirError} instead of falling back to a default.
 *
 * @returns The validated absolute path, or `undefined` when the variable is
 *   not set at all.
 */
export function cacheDirFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env["FLAMA_CACHE_DIR"];
  if (raw === undefined) {
    return undefined;
  }
  return validateCacheDir(raw);
}
