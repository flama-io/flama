/**
 * DefinitelyTyped (`@types/*`) lookup for packages that ship no types.
 *
 * When a package declares no types of its own, the matching `@types` package
 * is the only source left. The policy here is deliberately strict: only a
 * `@types` package whose major version matches is accepted, because
 * DefinitelyTyped publishes one line per major and the types of a different
 * major describe a different API. A wrong-major `@types` package is not a
 * match, so the caller reports the package as untyped instead of comparing
 * the wrong API.
 */

import { dirname, join, resolve } from "node:path";

import { isDirectory, readInnerManifest } from "./entry-points.js";

/**
 * Finds the `@types/*` package that declares the types of `packageName`.
 *
 * @param packageName Name of the package that ships no types.
 * @param version Version of that package (`undefined` accepts any major).
 * @param searchFrom Directories to start the `node_modules` walk from —
 *   normally the package's own directory, whose ancestors are then searched.
 *   Package *names* are not accepted here: only directories can be resolved
 *   without guessing a working directory.
 * @returns The matching `@types` package directory, or `undefined`.
 */
export function findAtTypesPackage(
  packageName: string,
  version: string | undefined,
  searchFrom: readonly string[],
): string | undefined {
  for (const root of searchRoots(searchFrom)) {
    for (const name of atTypeNames(packageName)) {
      const packageDir = join(root, "node_modules", "@types", ...name.split("/"));
      if (!isDirectory(packageDir)) {
        continue;
      }
      const manifest = readInnerManifest(packageDir);
      const declared = manifest?.["version"];
      const declaredVersion = typeof declared === "string" ? declared : undefined;
      if (majorVersionMatches(version, declaredVersion)) {
        return packageDir;
      }
    }
  }
  return undefined;
}

/**
 * Candidate directory names to look for under `@types/`.
 *
 * A scoped package is tried under its DefinitelyTyped name (`@scope/pkg` as
 * `@types/scope__pkg`, the flat name DefinitelyTyped publishes) and under the
 * nested form as well; plain names are the same in both.
 */
function atTypeNames(packageName: string): string[] {
  const own = packageName.startsWith("@") ? packageName.slice(1).replace("/", "__") : packageName;
  return [...new Set([packageName, own])];
}

/** Every ancestor directory of `paths`, nearest first. */
function searchRoots(paths: readonly string[]): string[] {
  const roots: string[] = [];
  const seen = new Set<string>();
  for (const start of paths) {
    let dir = resolve(start);
    for (;;) {
      if (!seen.has(dir)) {
        seen.add(dir);
        roots.push(dir);
      }
      const parent = dirname(dir);
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
  }
  return roots;
}

/** Compares major versions; an unknown side matches anything. */
function majorVersionMatches(expected: string | undefined, actual: string | undefined): boolean {
  if (expected === undefined || actual === undefined) {
    return true;
  }
  return expected.split(".")[0] === actual.split(".")[0];
}
