/**
 * The `package.json` files of a project's workspaces, for the base side's copy.
 *
 * Every check that installs the base version starts from the working tree and
 * puts the base branch's manifests back. In a project with workspaces the root
 * manifest is one of several: npm refuses to install when any of them does not
 * match the lockfile, and an upgrade usually changes one inside a workspace.
 */

import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";

import { parseLockfile } from "./lockfile-snapshot.js";

/** What each manifest has to become: the base branch's text, or `undefined` for none. */
export type WorkspaceManifests = ReadonlyMap<string, string | undefined>;

/** Reads a file at the base ref. */
export type ReadBase = (
  path: string,
) => Promise<{ readonly ok: boolean; readonly value?: string | undefined }>;

/** The folders of a lockfile's own packages, apart from the root. */
function foldersIn(lockfile: string): string[] {
  const parsed = parseLockfile(lockfile);
  if (!parsed.ok) return [];
  return [...parsed.snapshot.entries.keys()].filter((path) => {
    const parts = path.split("/");
    return (
      path !== "" && !isAbsolute(path) && !parts.some((p) => p === "node_modules" || p === "..")
    );
  });
}

/**
 * Reads the base branch's manifest of every workspace on either side.
 *
 * A workspace the pull request adds has none, and must not be there: npm would
 * find a package that the base branch's lockfile does not have.
 */
export async function readWorkspaceManifests(
  baseLockfile: string,
  prLockfile: string,
  readBase: ReadBase,
): Promise<WorkspaceManifests> {
  const inBase = new Set(foldersIn(baseLockfile));
  const manifests = new Map<string, string | undefined>();
  for (const folder of new Set([...inBase, ...foldersIn(prLockfile)])) {
    const path = `${folder}/package.json`;
    const found = await readBase(path);
    if (found.ok && found.value !== undefined) manifests.set(path, found.value);
    else if (!inBase.has(folder)) manifests.set(path, undefined);
  }
  return manifests;
}

/**
 * Puts the manifests in `copy`.
 *
 * The folder names come from the repository, and so do the links in it. A
 * manifest that would land outside the copy is left alone.
 */
export function writeWorkspaceManifests(copy: string, manifests: WorkspaceManifests): void {
  const root = realpathSync(copy);
  for (const [path, text] of manifests) {
    const target = join(root, path);
    let folder = dirname(target);
    while (!existsSync(folder)) folder = dirname(folder);
    const real = realpathSync(folder);
    if (real !== root && !real.startsWith(root + sep)) continue;
    // Removed first, so that a link is replaced and never written through.
    rmSync(target, { force: true });
    if (text === undefined) continue;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
}
