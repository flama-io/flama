/**
 * Giving both versions of a package the same surroundings.
 *
 * A package's types mention its dependencies. Read from `node_modules`, `Buffer`
 * and `Readable` resolve; read from a bare download they do not, and the
 * compiler prints `any` instead. Comparing one of each reports every such type as
 * changed, in a release that touched none of them.
 *
 * So each version is copied into a directory of its own whose `node_modules`
 * links to everything the project has installed. What is left to differ is the
 * package.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { installCandidate, linkEntries } from "./usage-typecheck.js";

/** A package placed among the project's dependencies. */
export interface PlacedPackage {
  readonly packageDir: string;
  /** The directory to remove afterwards. */
  readonly tempDir: string;
}

/** The `node_modules` that `name` would be loaded from, or the nearest one. */
export function nodeModulesFor(name: string, cwd: string): string | undefined {
  let nearest: string | undefined;
  for (let directory = resolve(cwd); ; directory = dirname(directory)) {
    const candidate = join(directory, "node_modules");
    if (existsSync(join(candidate, name, "package.json"))) return candidate;
    if (nearest === undefined && existsSync(candidate)) nearest = candidate;
    if (dirname(directory) === directory) return nearest;
  }
}

/** Copies `packageDir` next to links to everything else in `nodeModules`. */
export function placeAmongDependencies(
  name: string,
  version: string,
  packageDir: string,
  nodeModules: string,
): PlacedPackage {
  const tempDir = mkdtempSync(join(tmpdir(), "flama-surroundings-"));
  try {
    const candidate = { name, version, packageDir };
    linkEntries(nodeModules, join(tempDir, "node_modules"), candidate);
    const placed = join(tempDir, "node_modules", ...name.split("/"));
    if (!existsSync(placed)) installCandidate(placed, candidate);
    // Only the installed version has nested dependencies on disk, so they would
    // bring the difference back.
    rmSync(join(placed, "node_modules"), { recursive: true, force: true });
    return { packageDir: placed, tempDir };
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
}

/**
 * A name for what is installed, so that a surface read among one set of
 * dependencies is never reused for another.
 */
export function describeSurroundings(nodeModules: string | undefined): string {
  if (nodeModules === undefined) return "none";
  const hash = createHash("sha256");
  try {
    hash.update(readFileSync(join(nodeModules, ".package-lock.json")));
  } catch {
    // Not installed by npm. The path and names are what is left to go by.
    hash.update(nodeModules);
    for (const entry of readdirSync(nodeModules).sort()) hash.update(`${entry}\n`);
  }
  return hash.digest("hex").slice(0, 16);
}
