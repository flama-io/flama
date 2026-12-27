/**
 * Type-only packages and the names their declarations answer to.
 *
 * A **type-only package** ships declarations and no runtime code: installing it
 * changes what the compiler accepts and nothing else. `@types/*` is the obvious
 * case, but plenty of packages are type-only without that prefix (`@internal/
 * orders-types`, a generated client that only emits `.d.ts`, a package whose
 * `main` points at nothing). Recognising them by name alone is wrong in both
 * directions, so this module decides **from the contents**: a package whose
 * tree holds declaration files and no runnable JavaScript is type-only.
 *
 * What follows from that, and is why the rest of the tool asks this module:
 *
 * - A type-only package has no runtime behaviour to break. "The upgrade removed
 *   the code" is not a finding; only "the app no longer compiles" is.
 * - A missing runtime file is expected, never a warning.
 * - A changed or removed *type* is breaking only if it makes the app fail to
 *   compile. Otherwise it is information: the surface moved, the app did not.
 *
 * The other half is **name links**. A `@types/*` package is not the package the
 * app imports:
 *
 * | declared by        | the app writes                    |
 * | ------------------ | --------------------------------- |
 * | `@types/express`   | `express`                         |
 * | `@types/mime__types` | `@mime/types`                   |
 * | `@types/node`      | `node:fs`, `fs`, `Buffer`, `process` |
 *
 * Without these links a compile error caused by `@types/node` gets pinned on
 * whichever package happened to be looked at first, and an app usage scan that
 * matches imports by name finds no usage of `express` in `@types/express`.
 * `@types/node` is special: it declares Node's built-in modules and its globals,
 * none of which are npm package names at all.
 *
 * The links are used in exactly two places, and both ask one question — "is this
 * import this package?":
 *
 * - {@link usageAliasesFor}, from `check-app-usage.ts`, for the app-side usage
 *   scan.
 * - {@link specifiersOwnedBy}, from `ts-compile-diff.ts`, to link a new compile
 *   error to a package when the symbol at the position resolved to nothing (a
 *   missing export names no declaration to read the package name from). Globals
 *   such as `Buffer` need no link there: the declaration the compiler resolved
 *   lives under `node_modules/@types/node`, and `packageNameOfFile` names it.
 */

import { builtinModules } from "node:module";

import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** Extensions whose files run. Their presence means the package has runtime code. */
const RUNTIME_EXTENSIONS = new Set([".js", ".cjs", ".mjs"]);

/** Extensions whose files only declare. */
const DECLARATION_SUFFIXES = [".d.ts", ".d.mts", ".d.cts"] as const;

/** Files this scan never descends into. */
const IGNORED_DIRECTORIES = new Set(["node_modules", ".git", ".cache", "coverage"]);

/** How deep a directory walk goes before it stops looking for runtime code. */
const MAX_SCAN_DEPTH = 6;

/**
 * What the contents of a package directory say about it.
 *
 * `typeOnly` is `false` whenever the answer could not be established: a package
 * that might carry runtime code is treated as if it did, because guessing
 * "type-only" is what would let a removed runtime file pass unnoticed.
 */
export interface TypeOnlyFacts {
  /** True when the package declares types and ships no runtime code. */
  readonly typeOnly: boolean;
  /** One line saying how this was decided, for evidence. */
  readonly detail: string;
}

/**
 * Decides from the package's files whether it is type-only.
 *
 * Reads `package.json` only to explain the answer; the decision itself is about
 * files on disk, because a manifest can advertise a `main` that was never
 * packed and can omit one that was.
 *
 * @param packageDir - Directory containing the package's `package.json`.
 */
export function readTypeOnlyFacts(packageDir: string): TypeOnlyFacts {
  if (!existsSync(packageDir)) {
    return {
      typeOnly: false,
      detail: `${packageDir} does not exist, so nothing is known about it`,
    };
  }
  let runtime: string | undefined;
  let declaration: string | undefined;
  try {
    const seen = scan(packageDir, "", 0, { runtime: undefined, declaration: undefined });
    runtime = seen.runtime;
    declaration = seen.declaration;
  } catch (error) {
    return {
      typeOnly: false,
      detail: `the package directory could not be read (${String(error)}), so it is treated as if it had runtime code`,
    };
  }
  if (runtime !== undefined) {
    return { typeOnly: false, detail: `the package ships runtime code (${runtime})` };
  }
  if (declaration !== undefined) {
    return { typeOnly: true, detail: `the package ships only declarations (${declaration})` };
  }
  return { typeOnly: false, detail: "the package ships neither runtime code nor declarations" };
}

interface ScanState {
  runtime: string | undefined;
  declaration: string | undefined;
}

/** First runtime file found wins: the answer only needs one counter-example. */
function scan(directory: string, prefix: string, depth: number, state: ScanState): ScanState {
  if (depth > MAX_SCAN_DEPTH) {
    return state;
  }
  for (const entry of readdirSync(directory)) {
    if (IGNORED_DIRECTORIES.has(entry)) {
      continue;
    }
    const path = join(directory, entry);
    const relative = prefix === "" ? entry : `${prefix}/${entry}`;
    let stats;
    try {
      stats = statSync(path);
    } catch {
      continue;
    }
    if (stats.isDirectory()) {
      scan(path, relative, depth + 1, state);
      continue;
    }
    if (!stats.isFile()) {
      continue;
    }
    if (state.runtime === undefined && RUNTIME_EXTENSIONS.has(extensionOf(entry))) {
      state.runtime = relative;
      return state;
    }
    if (
      state.declaration === undefined &&
      DECLARATION_SUFFIXES.some((suffix) => entry.endsWith(suffix))
    ) {
      state.declaration = relative;
    }
  }
  return state;
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot === -1 ? "" : name.slice(dot);
}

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
 * The names a package's declarations answer to.
 *
 * - `runtimePackage` is the package the app installs and imports when there is
 *   one (`@types/express` declares types for `express`). It is `undefined` for
 *   `@types/node`, which declares Node itself, and for any package that is not
 *   a `@types/*` package.
 * - `moduleSpecifiers` lists every module specifier that resolves to these
 *   declarations. For `@types/node` that is Node's built-ins, spelled both with
 *   and without the `node:` prefix.
 */
export interface TypeNameLinks {
  /** The `@types/*` package these declarations ship in. */
  readonly packageName: string;
  /** The runtime package it declares types for, when there is one. */
  readonly runtimePackage: string | undefined;
  /** Module specifiers that resolve to these declarations. */
  readonly moduleSpecifiers: readonly string[];
}

/** `@types/node` is not a package the app imports; it is Node's own declarations. */
const NODE_TYPES = "@types/node";

/**
 * Node's built-in modules, both spellings.
 *
 * Taken from the running Node rather than a hardcoded list: a list would drift
 * from whatever Node the app actually runs against, and `fs/promises` or
 * `node:test/reporters` would silently stop being recognised.
 */
function nodeBuiltins(): readonly string[] {
  return [...builtinModules, ...builtinModules.map((name) => `node:${name}`)];
}

let cachedBuiltins: readonly string[] | undefined;

function builtins(): readonly string[] {
  cachedBuiltins ??= nodeBuiltins();
  return cachedBuiltins;
}

/**
 * The name links of a package, or `undefined` when it declares nothing by a
 * name other than its own.
 *
 * Every package is accepted, not only `@types/*`: a type-only package that
 * declares an ambient module (`declare module "orders"`) also answers to a name
 * that is not its own, and those are read from the surface in
 * {@link specifiersOwnedBy}.
 */
export function typePackageLinks(packageName: string): TypeNameLinks | undefined {
  if (packageName === NODE_TYPES) {
    return {
      packageName,
      runtimePackage: undefined,
      moduleSpecifiers: builtins(),
    };
  }
  if (!packageName.startsWith("@types/")) {
    return undefined;
  }
  const declared = packageName.slice("@types/".length);
  if (declared === "") {
    return undefined;
  }
  // npm renames a scoped package's types to `scope__name`.
  const runtimePackage = declared.includes("__") ? `@${declared.replace("__", "/")}` : declared;
  return {
    packageName,
    runtimePackage,
    moduleSpecifiers: [runtimePackage],
  };
}

/**
 * Whether a module specifier is answered by this package's name links.
 *
 * `false` is the honest answer for anything unknown: a specifier that is not
 * linked is not thereby "not a package use", it is simply not this package.
 */
function linkCoversSpecifier(links: TypeNameLinks, specifier: string): boolean {
  // `fs` and `node:fs` are one module, and both spellings are in the links.
  return links.moduleSpecifiers.includes(specifier);
}

/**
 * The extra names an app-side usage scan has to look for on behalf of a package.
 *
 * The scan matches import specifiers against the names it is given, and a
 * `@types/*` package is never named by the app: the app writes `express` while
 * the lockfile names `@types/express`. Without the link the scan finds no use at
 * all and reports "the app does not use this", which is a safe-looking lie.
 *
 * Node's built-ins are deliberately *not* returned here. `fs` is not a use of
 * `@types/node` in the sense the usage scan answers (what the app imports from
 * the package); matching every built-in import would turn any `@types/node`
 * upgrade into a report about every `fs` call in the app. That link belongs to
 * compile-error attribution instead, where the declarations the error came from
 * are already on disk under `node_modules/@types/node`.
 */
export function usageAliasesFor(packageName: string): string[] {
  const runtimePackage = typePackageLinks(packageName)?.runtimePackage;
  return runtimePackage === undefined ? [] : [runtimePackage];
}

/**
 * Whether a package answers to a module specifier, by name link or by content.
 *
 * This is the question the app-usage scan and the compile-error attribution ask:
 * "is this import this package?". A package always answers to its own name; on
 * top of that the name links catch `express` in `@types/express` and `node:fs` in
 * `@types/node` without a surface being read, which is exactly the case where
 * nothing else can name the package.
 */
export function specifiersOwnedBy(packageName: string, specifier: string): boolean {
  const links = typePackageLinks(packageName);
  if (links !== undefined && linkCoversSpecifier(links, specifier)) {
    return true;
  }
  return specifier === packageName;
}
