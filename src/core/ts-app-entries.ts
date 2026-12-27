/**
 * Which files an app runs, and the source file behind each of them.
 *
 * A reachability walk has to start where the app starts, and the manifest says
 * that in names of *built* files: `"main": "dist/index.js"`, or an `exports`
 * map with a path under a condition. Following the wrong file would be an
 * answer about a different app, so this module maps each declared entry point
 * back to the TypeScript it was built from and reports `unknown` where it
 * cannot.
 *
 * The mapping is evidence, never a guess:
 *
 * - a name that is already one of the app's source files is that file;
 * - otherwise the name must be build output inside `outDir`, and the path
 *   relative to `outDir` is replayed onto `rootDir` with a source extension
 *   (`.js` from `.ts`/`.tsx`/`.js`, `.mjs` from `.mts`, …);
 * - anything else is `unknown`, with the candidates that were tried.
 *
 * `exports` is walked in full rather than read for a `main`-like field, because
 * a modern app points its runtime there and only the `types` condition holds
 * something that is never run. A condition may also hold a *list* of paths —
 * Node's documented fallback form — so the walk recurses into arrays; and a
 * value that is not a path, a map or a list is reported rather than skipped,
 * because a manifest shape this cannot read is a gap in the answer, not an
 * absence of entry points.
 */

import { readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";

import type { TsProject } from "./ts-project.js";
import { toAppPath } from "./ts-config-read.js";

/** Manifest fields that name a file the app runs. */
const ENTRY_FIELDS: readonly string[] = ["main", "module", "browser"];

/** Manifest conditions that only ever name a type declaration. */
const TYPE_CONDITIONS = new Set(["types", "typings"]);

/** Build-output extensions and the source extensions they are built from. */
const SOURCE_OF: Readonly<Record<string, readonly string[]>> = {
  ".js": [".ts", ".tsx", ".js"],
  ".jsx": [".tsx", ".jsx"],
  ".mjs": [".mts", ".mjs"],
  ".cjs": [".cts", ".cjs"],
};

/** Where an entry point landed. */
export type EntryPointMapping = "source" | "mapped" | "unknown";

/** One entry point of the app's manifest, and the file the app runs behind it. */
export interface EntryPoint {
  /** The manifest field it came from: `main`, `exports`, `bin.cli`, … */
  readonly field: string;
  /** Exactly what the manifest writes, `dist/index.js`. */
  readonly declared: string;
  readonly mapping: EntryPointMapping;
  /** App-relative path with `/` separators, when there is a source file. */
  readonly file: string | undefined;
  /** Why the mapping stopped where it did, for `unknown`. */
  readonly reason: string | undefined;
}

/** A manifest entry point, as written and the field it came from. */
export interface DeclaredEntry {
  readonly field: string;
  readonly value: string;
}

/**
 * What a manifest declares, and the parts of it that could not be read as a
 * list of paths. Both are returned: an entry list that silently lost a part of
 * the manifest would look complete.
 */
export interface DeclaredManifest {
  readonly entries: readonly DeclaredEntry[];
  /** One reason per manifest shape this could not read a path from. */
  readonly unreadable: readonly string[];
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when `path` is `directory` or inside it. */
function isInside(directory: string, path: string): boolean {
  return (
    isAbsolute(path) &&
    (path === directory || path.startsWith(`${directory}/`) || path.startsWith(`${directory}\\`))
  );
}

/** The source extensions a build-output file could have been built from. */
function sourceExtensionsOf(artifact: string): readonly string[] {
  return SOURCE_OF[artifact] ?? [artifact];
}

/**
 * Every file the manifest says the app runs.
 *
 * The field name keeps the path where it was written — `bin.cli`,
 * `exports./deep` — so an unknown can say which part of the manifest it came
 * from rather than just "an entry point".
 */
export function declaredEntries(manifest: unknown): DeclaredManifest {
  if (!isRecord(manifest)) return { entries: [], unreadable: [] };
  const declared: DeclaredEntry[] = [];
  const unreadable: string[] = [];

  for (const field of ENTRY_FIELDS) {
    const value = manifest[field];
    if (typeof value === "string" && value !== "") declared.push({ field, value });
  }

  // `bin` is either one path or a map of command names to paths.
  const bin = manifest["bin"];
  if (typeof bin === "string" && bin !== "") {
    declared.push({ field: "bin", value: bin });
  } else if (isRecord(bin)) {
    for (const [name, target] of Object.entries(bin)) {
      if (typeof target === "string" && target !== "")
        declared.push({ field: `bin.${name}`, value: target });
    }
  }

  const exportsField = manifest["exports"];
  if (exportsField !== undefined) collectExportPaths(exportsField, "exports", declared, unreadable);

  return { entries: declared, unreadable };
}

/**
 * The field name of an `exports` entry. A key that starts with `.` is a subpath
 * and is appended as written; any other key is a condition and comes after a dot.
 */
function joinField(prefix: string, key: string): string {
  if (key === ".") return prefix;
  return key.startsWith(".") ? `${prefix}${key}` : `${prefix}.${key}`;
}

/** How a value is named in a reason that has to point at it. */
function describeValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return `a ${typeof value}`;
}

/**
 * Adds every path an `exports` value reaches, conditions and subpaths both.
 *
 * A condition value is a path, a nested map, or a list of those: Node reads a
 * list as a fallback chain, so each element names a file the app may run and
 * the field keeps the position it was written at (`exports.0`). A value of any
 * other shape is recorded as unreadable rather than dropped, so a walk that
 * reports `determined` has read every part of the manifest.
 */
function collectExportPaths(
  value: unknown,
  field: string,
  into: DeclaredEntry[],
  unreadable: string[],
): void {
  if (typeof value === "string") {
    if (value !== "") into.push({ field, value });
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((nested, index) =>
      collectExportPaths(nested, joinField(field, String(index)), into, unreadable),
    );
    return;
  }
  if (!isRecord(value)) {
    unreadable.push(
      `the exports value at ${field} is ${describeValue(value)}, but only a path, a map of conditions and subpaths, or a list of those names a file the app runs`,
    );
    return;
  }
  for (const [key, nested] of Object.entries(value)) {
    // A `types` condition is a declaration file, which is not what the app runs.
    if (TYPE_CONDITIONS.has(key) && !key.startsWith(".")) continue;
    collectExportPaths(nested, joinField(field, key), into, unreadable);
  }
}

/** The app's `package.json`, or `undefined` when there is none to read. */
function readManifest(root: string): { manifest: unknown; reason: string | undefined } {
  const path = join(root, "package.json");
  if (!isFile(path)) {
    return {
      manifest: undefined,
      reason: `${path} does not exist, so there are no entry points to follow`,
    };
  }
  try {
    return { manifest: JSON.parse(readFileSync(path, "utf8")) as unknown, reason: undefined };
  } catch (error) {
    return {
      manifest: undefined,
      reason: `${path} could not be read: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Maps a file the manifest names onto the source file it was built from.
 *
 * A name that is already one of the app's source files is that file. Anything
 * else is build output, and it is only mapped when the project says where its
 * output and its inputs are. Without both, the mapping would be a guess.
 */
function mapEntryPoint(
  project: TsProject,
  entry: DeclaredEntry,
  sourceFiles: ReadonlySet<string>,
): EntryPoint {
  const named = resolve(project.root, entry.value);
  const asWritten = toAppPath(project.root, named);
  const stopped = (mapping: "unknown", reason: string): EntryPoint => ({
    field: entry.field,
    declared: entry.value,
    mapping,
    file: undefined,
    reason,
  });

  if (sourceFiles.has(named)) {
    return {
      field: entry.field,
      declared: entry.value,
      mapping: "source",
      file: asWritten,
      reason: undefined,
    };
  }
  // A directory entry (`"main": "dist"`) is the `index` file inside it.
  for (const extension of sourceExtensionsOf(extname(named))) {
    const index = resolve(named, `index${extension}`);
    if (sourceFiles.has(index)) {
      return {
        field: entry.field,
        declared: entry.value,
        mapping: "source",
        file: toAppPath(project.root, index),
        reason: undefined,
      };
    }
  }

  const { outDir, rootDir } = project.compilerOptions;
  if (outDir === undefined) {
    return stopped(
      "unknown",
      `${asWritten} is not one of this app's source files and the project sets no outDir, so there is no build output to map back from`,
    );
  }
  if (!isInside(outDir, named)) {
    return stopped(
      "unknown",
      `${asWritten} is not one of this app's source files and is outside outDir (${toAppPath(project.root, outDir)}), so it is not build output this could map back`,
    );
  }
  // Without `rootDir` the source directory is one TypeScript works out itself
  // (the common directory of the inputs), and replaying `outDir` onto the
  // project root would be this module guessing which files were the inputs.
  if (rootDir === undefined) {
    return stopped(
      "unknown",
      `${asWritten} is build output under outDir (${toAppPath(project.root, outDir)}) but the project sets no rootDir, so which source directory it was built from is not something this app says`,
    );
  }

  const built = relative(outDir, named);
  const sources = sourceExtensionsOf(extname(built));
  const stems = [basename(built, extname(built)), "index"];
  const tried: string[] = [];
  for (const stem of new Set(stems)) {
    for (const extension of sources) {
      const candidate = join(rootDir, dirname(built), `${stem}${extension}`);
      tried.push(toAppPath(project.root, candidate));
      if (isFile(candidate)) {
        return {
          field: entry.field,
          declared: entry.value,
          mapping: "mapped",
          file: toAppPath(project.root, candidate),
          reason: undefined,
        };
      }
    }
  }

  return stopped(
    "unknown",
    `${asWritten} is build output with no source behind it: ${tried.join(", ")} ${tried.length === 1 ? "does" : "do"} not exist`,
  );
}

/** The app's entry points, and why the manifest could not be read. */
export interface AppEntryPoints {
  readonly entries: readonly EntryPoint[];
  /** Why there are no entry points to follow, when the manifest is unreadable. */
  readonly manifestProblem: string | undefined;
  /** Manifest parts that name no readable path, e.g. an `exports` shape. */
  readonly unreadable: readonly string[];
}

/** The files this app runs, mapped back onto its own source files. */
export function appEntryPoints(
  project: TsProject,
  sourceFiles: ReadonlySet<string>,
): AppEntryPoints {
  const { manifest, reason } = readManifest(project.root);
  if (reason !== undefined) return { entries: [], manifestProblem: reason, unreadable: [] };
  const declared = declaredEntries(manifest);
  const entries = declared.entries.map((entry) => mapEntryPoint(project, entry, sourceFiles));
  return { entries, manifestProblem: undefined, unreadable: declared.unreadable };
}
