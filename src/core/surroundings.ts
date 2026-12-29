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
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** One version of a package, unpacked. */
interface Candidate {
  readonly name: string;
  readonly version: string;
  readonly packageDir: string;
}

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

/**
 * Recreates a `node_modules` tree with every entry symlinked except the one
 * under test.
 *
 * Three things need care.
 * - A scoped package `@scope/name` lives in a directory that also holds other
 *   packages, so the scope directory is created for real and its members are
 *   linked one by one — including the one under test.
 * - The package under test is never symlinked. A symlink would keep pointing at
 *   the version the app installed, and one version would be compared with itself.
 * - Nothing is ever written through a symlink. Under pnpm, `node_modules/name`
 *   is a link into the store, so copying into the linked directory would land
 *   in the store and rewrite a package the app really depends on. The installed
 *   entry is therefore left unlinked and the candidate copied in its place.
 */
function linkEntries(sourceDir: string, destinationDir: string, candidate: Candidate): void {
  mkdirSync(destinationDir, { recursive: true });
  const separator = candidate.name.indexOf("/");
  const scope = separator === -1 ? undefined : candidate.name.slice(0, separator);
  const member = separator === -1 ? undefined : candidate.name.slice(separator + 1);
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const source = join(sourceDir, entry.name);
    const destination = join(destinationDir, entry.name);
    if (member === undefined && entry.name === candidate.name) {
      installCandidate(destination, candidate);
      continue;
    }
    if (scope !== undefined && entry.name === scope) {
      // The scope directory is read through if it is itself a link, so its
      // members are linked from where they really live.
      mkdirSync(destination, { recursive: true });
      for (const sub of readdirSync(source, { withFileTypes: true })) {
        const subSource = join(source, sub.name);
        const subDestination = join(destination, sub.name);
        if (sub.name === member) {
          installCandidate(subDestination, candidate);
          continue;
        }
        symlinkSync(subSource, subDestination, sub.isDirectory() ? "dir" : "file");
      }
      continue;
    }
    symlinkSync(source, destination, entry.isDirectory() ? "dir" : "file");
  }
}

/**
 * Puts one candidate version where the app's installed copy would have been.
 *
 * Throws when the candidate holds no `package.json`: a fetch that came back
 * empty must not turn into an empty API.
 *
 * The copy is dereferenced: the directory a candidate lives in may itself be a
 * link — an app installed with pnpm, or one whose dependency is linked for
 * development, has `node_modules/name` pointing somewhere else — and reading
 * through that link is fine. Only *writing* through it is not, which is why the
 * candidate is copied out into a directory of the overlay's own.
 */
function installCandidate(destination: string, candidate: Candidate): void {
  const manifest = join(candidate.packageDir, "package.json");
  if (!existsSync(manifest)) {
    throw new Error(
      `${candidate.name} ${candidate.version} was fetched to ${candidate.packageDir}, which holds no package.json`,
    );
  }
  mkdirSync(destination, { recursive: true });
  cpSync(candidate.packageDir, destination, { recursive: true, dereference: true });
}
