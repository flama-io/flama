/**
 * Extracting a downloaded tarball onto disk.
 *
 * A tarball is untrusted input: it comes off the network and is produced by
 * whoever published the package. Extraction is therefore a two-step operation
 * that never trusts the archive to behave:
 *
 * 1. **Every entry is inspected before anything is written.** An entry whose
 *    name would escape the extraction directory (`../evil`, `/etc/passwd`, an
 *    absolute path), a link of any kind, or a special file is refused with an
 *    {@link UnsafeTarballError} and the archive is left untouched.
 * 2. **The result is placed in a directory this process created**
 *    ({@link TEMP_DIR_PREFIX} under the OS temp directory), so extraction can
 *    never write into the project, and {@link removeTempDir} can always clean
 *    it up again without risk of deleting something the user owns.
 *
 * Assumption worth stating: only regular files and directories are needed to
 * read a package's code, so links and special files are refused outright rather
 * than followed. No real npm package tarball needs them to be analyzed.
 */

import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

import { entries, x as extract } from "tar";

import { UnsafeTarballError } from "./resolver-errors.js";

/** Prefix of the temporary directory a tarball is extracted into. */
export const TEMP_DIR_PREFIX = "flama-";

/** A tarball extracted into a temporary directory. */
export interface ExtractedTarball {
  /** Directory holding the package's own files (usually `<temp>/package`). */
  readonly packageDir: string;
  /** The temporary directory created for this extraction. */
  readonly tempDir: string;
}

/** Builds the refusal error for an entry that must not be extracted. */
function unsafe(entryName: string, reason: string): UnsafeTarballError {
  return new UnsafeTarballError(
    `Tarball entry '${entryName}' is unsafe and was refused: ${reason}`,
    { entryName, reason },
  );
}

/** Splits a tar entry name into path segments. */
function segmentsOf(name: string): string[] {
  return name.split(/[/\\]+/).filter((segment) => segment.length > 0);
}

/**
 * Throws an {@link UnsafeTarballError} unless `name` stays inside the
 * extraction directory.
 *
 * Exported so the refusals can be checked directly: tar's own writer silently
 * normalises some names (`/etc/x` becomes `etc/x`), so a hostile archive can
 * only be built for those cases by hand.
 */
export function assertEntryNameInside(entryPath: string, destDir: string): void {
  const trimmed = entryPath.trim();
  if (trimmed.length === 0) {
    throw unsafe(entryPath, "the entry has no name");
  }
  if (trimmed.startsWith("/") || /^[a-zA-Z]:/.test(trimmed)) {
    throw unsafe(entryPath, "the entry uses an absolute path");
  }
  if (segmentsOf(trimmed).includes("..")) {
    throw unsafe(entryPath, "the entry contains a '..' path segment");
  }
  // Belt and braces: resolve against the destination and check the result is
  // still inside it, so unusual-but-equivalent spellings are caught too.
  const resolved = resolve(destDir, trimmed);
  const root = resolve(destDir);
  if (resolved !== root && !resolved.startsWith(root.endsWith(sep) ? root : root + sep)) {
    throw unsafe(entryPath, "the entry resolves outside the extraction directory");
  }
}

/**
 * Reads the archive and refuses it if any entry could escape `destDir`.
 *
 * Nothing is written to disk by this function.
 */
export async function assertTarballEntriesAreSafe(
  tarballPath: string,
  destDir: string,
): Promise<void> {
  let sawEntry = false;
  const bytes = new Uint8Array(await readFile(tarballPath));
  for await (const entry of entries(bytes)) {
    sawEntry = true;
    assertEntryNameInside(entry.path, destDir);
    if (entry.type !== "File" && entry.type !== "Directory") {
      throw unsafe(
        entry.path,
        `the entry is a ${entry.type} entry, and Flama extracts regular files only`,
      );
    }
    if (entry.linkpath !== undefined) {
      assertEntryNameInside(entry.linkpath, destDir);
    }
  }
  if (!sawEntry) {
    throw unsafe("(no entry)", "the tarball is empty");
  }
}

/**
 * Extracts a tarball into a fresh temporary directory.
 *
 * On any failure the temporary directory is removed again before the error is
 * re-thrown, so a failed download never leaves files behind.
 */
/** Temporary directories this process has created and not yet removed.
 *
 * Tracked so the cleanup assertions can look at what Flama itself produced
 * instead of scanning the OS temp dir, which other processes (and other tests
 * running in parallel) are also using.
 */
const openTempDirs = new Set<string>();

/** Records a temporary directory as created by this process. */
function trackTempDir(dir: string): string {
  openTempDirs.add(dir);
  return dir;
}

/** The tracked temporary directories that are still on disk. */
export function unremovedTempDirs(): string[] {
  return [...openTempDirs].filter((dir) => existsSync(dir));
}

/**
 * The directory an extracted archive keeps its package in.
 *
 * npm writes `package/`, but it installs whatever the one top-level directory is
 * called: `@types/react` is published under `react/` and `@types/node` under
 * `node v24.19/`. An archive with no such directory is read from its root.
 */
export function payloadDir(root: string): string {
  const named = join(root, "package");
  if (existsSync(named)) return named;
  const directories = readdirSync(root, { withFileTypes: true }).filter((entry) =>
    entry.isDirectory(),
  );
  const [only] = directories;
  if (existsSync(join(root, "package.json")) || only === undefined || directories.length > 1) {
    return root;
  }
  return join(root, only.name);
}

export async function extractTarballToTempDir(
  tarballPath: string,
  prefix: string = TEMP_DIR_PREFIX,
): Promise<ExtractedTarball> {
  const tempDir = trackTempDir(mkdtempSync(join(tmpdir(), prefix)));
  try {
    await assertTarballEntriesAreSafe(tarballPath, tempDir);
    await extract({ file: tarballPath, cwd: tempDir });
    return { packageDir: payloadDir(tempDir), tempDir };
  } catch (err) {
    removeTempDir(tempDir);
    throw err;
  }
}

/**
 * Writes already-verified bytes to disk and extracts them.
 *
 * Used when there is no usable cache to read back from: the bytes were just
 * checked against the registry's integrity hash, so these are the bytes that get
 * extracted — nothing is re-read from a path another process could have swapped
 * in the meantime.
 *
 * The archive lives inside the same temporary directory as the extracted files,
 * in a sibling of the extraction root, so removing the temporary directory
 * removes everything this produced.
 */
export async function extractVerifiedBytesToTempDir(
  bytes: Uint8Array,
  prefix: string = TEMP_DIR_PREFIX,
): Promise<ExtractedTarball> {
  const tempDir = trackTempDir(mkdtempSync(join(tmpdir(), prefix)));
  try {
    const archivePath = join(tempDir, `${TEMP_DIR_PREFIX}payload.tgz`);
    writeFileSync(archivePath, bytes);
    const rootDir = mkdtempSync(join(tempDir, "root-"));
    await assertTarballEntriesAreSafe(archivePath, rootDir);
    await extract({ file: archivePath, cwd: rootDir });
    return { packageDir: payloadDir(rootDir), tempDir };
  } catch (err) {
    removeTempDir(tempDir);
    throw err;
  }
}

/**
 * Removes a temporary directory created by this module.
 *
 * Refuses to remove anything that does not look like an Flama temp
 * directory, so a bug in a caller cannot turn into a recursive delete of a
 * directory the user owns.
 */
export function removeTempDir(dir: string): void {
  const base = dirname(dir);
  const name = dir.slice(base.length + 1);
  if (resolve(dirname(dir)) !== resolve(tmpdir()) || !name.startsWith(TEMP_DIR_PREFIX)) {
    return;
  }
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    openTempDirs.delete(dir);
  } catch {
    // Best effort: leaving a temp directory behind is not worth failing a run.
  }
}
