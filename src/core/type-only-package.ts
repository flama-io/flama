/** Declaration files, and the names that `@types/*` packages answer to. */

/** Extensions whose files only declare. */
const DECLARATION_SUFFIXES = [".d.ts", ".d.mts", ".d.cts"] as const;

/**
 * Whether one file is a declaration file.
 *
 * Declarations declare; they do not run. Only a declaration file can carry the
 * ambient API (`declare module` blocks, globals) that `ambient-surface.ts`
 * reads, so this is the extractor's guard against reading a package's
 * JavaScript top level as if it were declarations.
 */
export function isDeclarationFile(filePath: string): boolean {
  return DECLARATION_SUFFIXES.some((suffix) => filePath.endsWith(suffix));
}

/**
 * Whether a set of entry points is made only of declaration files.
 *
 * The extractor asks this to decide when a package's ambient declarations have
 * to be read: a package whose entry points are all declarations may still be
 * declaring part of its API through `declare module` blocks or globals, and a
 * reference it could not follow is a hole in the surface. A `.ts` entry point
 * makes the set *not* declaration-shaped, because such a file also runs.
 */
export function declarationShaped(entries: readonly { readonly filePath: string }[]): boolean {
  if (entries.length === 0) {
    return false;
  }
  return entries.every((entry) =>
    DECLARATION_SUFFIXES.some((suffix) => entry.filePath.endsWith(suffix)),
  );
}

/**
 * The names an app-side usage scan has to look for as well.
 *
 * An app never imports a `@types/*` package by its own name: it writes `express`
 * while the lockfile names `@types/express`. Without the link, the scan reports that
 * the app does not use it.
 *
 * `@types/node` has no such name. It declares Node itself, mostly as globals.
 */
export function usageAliasesFor(packageName: string): string[] {
  const declared = /^@types\/(.+)$/.exec(packageName)?.[1];
  if (declared === undefined || declared === "node") return [];
  // npm renames the types of a scoped package to `scope__name`.
  return [declared.includes("__") ? `@${declared.replace("__", "/")}` : declared];
}
