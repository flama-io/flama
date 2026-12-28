/**
 * The one comparison a run shares.
 *
 * Compiling the application against both ends of a version range means two
 * installs of the whole dependency tree, which is the most expensive thing
 * `check` does. Every changed package in a run asks the same question of the
 * same working tree at the same base ref, so the first package to ask pays for
 * it and the rest read the answer.
 *
 * What is cached is a **promise**, not a result: a second caller that arrives
 * while the first install is still running awaits the same run instead of
 * starting a second one. Note what that leaves for a caller that wants an
 * answer *now* — see {@link settledTypeCompileComparison}.
 */

import {
  compareSides,
  type TypeCompileComparison,
  type TypeCompileOptions,
} from "./type-compile-compare.js";
import type { CheckContext } from "./checks.js";

// ---------------------------------------------------------------------------
// One comparison per pull request
// ---------------------------------------------------------------------------

interface CacheEntry {
  comparison: TypeCompileComparison | undefined;
  readonly promise: Promise<TypeCompileComparison>;
}

const cache = new Map<string, CacheEntry>();

function cacheKey(context: CheckContext): string {
  return `${context.cwd}\u0000${context.baseRef}`;
}

/**
 * The comparison for this pull request, running it when it has not run yet.
 *
 * Keyed on the app directory and the base ref, because those decide what the two
 * sides are. A comparison that throws becomes an `unknown` rather than a
 * rejected promise: a check that fails to run is evidence of nothing.
 */
export function typeCompileComparison(
  context: CheckContext,
  options: TypeCompileOptions = {},
): Promise<TypeCompileComparison> {
  const key = cacheKey(context);
  const existing = cache.get(key);
  if (existing !== undefined) return existing.promise;

  const promise = compareSides(context, options)
    .then((comparison) => {
      entry.comparison = comparison;
      return comparison;
    })
    .catch((error: unknown) => {
      const comparison: TypeCompileComparison = {
        status: "unknown",
        reasons: [
          error instanceof Error
            ? error.message
            : `the two sides could not be compared: ${String(error)}`,
        ],
        diff: undefined,
        typeChanges: [],
        changedPackages: [],
        totals: undefined,
        unread: [],
      };
      entry.comparison = comparison;
      return comparison;
    });
  const entry: CacheEntry = { comparison: undefined, promise };
  cache.set(key, entry);
  return promise;
}

/**
 * The comparison this app already has, without starting one.
 *
 * Read by the app-usage check: a type-only break it found in a used export is
 * only worth calling breaking when the whole-app comparison did not show a new
 * error either. A caller that has not run this check gets `undefined` and keeps
 * deciding on its own.
 */
export function settledTypeCompileComparison(cwd: string): TypeCompileComparison | undefined {
  for (const [key, entry] of cache) {
    if (key.startsWith(`${cwd}\u0000`)) return entry.comparison;
  }
  return undefined;
}

/** Forgets every comparison. Only the tests and one-shot runs need this. */
export function resetTypeCompileCache(): void {
  cache.clear();
}
