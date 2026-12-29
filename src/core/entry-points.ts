/**
 * Entry-point resolution for the API surface extractor.
 *
 * A package's type entry point is not one path: it is a map of public
 * subpaths, each of which may declare different types for `import` and
 * `require`. Reading only the first file that looks like a declaration is how
 * a package with a dozen subpaths ends up compared on one of them.
 *
 * This module answers two questions:
 *
 * 1. {@link planEntryPoints} — which manifest field or `exports` condition
 *    *could* hold the types of which public subpath, in the order TypeScript
 *    itself would try them.
 * 2. {@link selectEntryPoints} — which of those candidates is a file that
 *    actually exists, one record per (subpath, condition) so the types reached
 *    through `import` and through `require` stay separate.
 *
 * When a package ships no types of its own, the matching `@types/*` package
 * is the only source left; see `at-types.ts`.
 */

import { readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import type {
  EntryPointCondition,
  EntryPointSource,
  EntryPointTarget,
  ResolvedEntryPoint,
} from "../types.js";

/** Subset of `package.json` the entry-point planner reads. */
export interface EntryManifest {
  readonly name?: unknown;
  readonly version?: unknown;
  readonly main?: unknown;
  readonly types?: unknown;
  readonly typings?: unknown;
  readonly exports?: unknown;
}

/** One candidate location, before checking that anything exists there. */
export interface EntryPointCandidate {
  readonly subpath: string;
  readonly condition: EntryPointCondition;
  readonly source: EntryPointSource;
  /** Raw value from the manifest, e.g. `"./dist/index.js"`. */
  readonly target: string;
  /** Whether the manifest says this location holds declarations. */
  readonly declares: EntryPointTarget;
}

/** One branch of an `exports` node: the target and the condition that won. */
interface Branch {
  readonly target: string;
  readonly condition: EntryPointCondition;
}

/** A candidate together with the file it resolved to. */
interface Resolution {
  readonly candidate: EntryPointCandidate;
  readonly path: string;
}

/** Extension suffixes that hold type declarations, most preferred first. */
const DECLARATION_EXTENSIONS = [".d.ts", ".d.mts", ".d.cts", ".ts", ".mts", ".cts"] as const;

/** Extension suffixes that hold JavaScript, whose types may live in JSDoc. */
const RUNTIME_EXTENSIONS = [".js", ".mjs", ".cjs"] as const;

/** Condition keys walked inside an `exports` node, in TypeScript's priority. */
const NESTED_CONDITIONS = ["node", "browser", "default"] as const;

/** True when `path` exists and is a file (never a directory). */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** True when `path` exists and is a directory. Shared with `at-types.ts`. */
export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** True when `path` is a file TypeScript reads as a type declaration. */
function isDeclarationFile(path: string): boolean {
  return DECLARATION_EXTENSIONS.some((extension) => path.endsWith(extension));
}

/**
 * Plans every entry point the manifest can describe, in the order the types
 * should be preferred.
 *
 * Order: `exports` conditions that declare types, then `types`/`typings`,
 * then the `exports` runtime paths, then `main`, then the `index.*`
 * fallbacks. Within the `exports` map, both the `import` and the `require`
 * branch are planned so the two are never collapsed into one another.
 */
export function planEntryPoints(manifest: EntryManifest): EntryPointCandidate[] {
  const candidates: EntryPointCandidate[] = [];
  const typed: EntryPointCandidate[] = [];

  const addExports = (subpath: string, node: unknown): void => {
    if (node === undefined) {
      return;
    }
    // Both module systems are planned: a package may declare different types
    // for `import` and `require`, and only one of them is ever correct.
    for (const condition of ["import", "require"] as const) {
      const branch = resolveBranch(node, condition);
      if (branch === undefined) {
        continue;
      }
      const candidate: EntryPointCandidate = {
        subpath,
        condition: branch.condition,
        source: "exports",
        target: branch.target,
        declares: candidateDeclares(branch.condition, branch.target),
      };
      (candidate.condition === "types" ? typed : candidates).push(candidate);
    }
  };

  const exportsField = manifest.exports;
  if (typeof exportsField === "string") {
    addExports(".", exportsField);
  } else if (Array.isArray(exportsField)) {
    addExports(".", exportsField[0]);
  } else if (typeof exportsField === "object" && exportsField !== null) {
    const record = exportsField as Record<string, unknown>;
    const subpathKeys = Object.keys(record).filter((key) => key.startsWith("."));
    if (subpathKeys.length > 0) {
      for (const key of subpathKeys) {
        addExports(key, record[key]);
      }
    } else {
      // Top-level conditions with no "." entry: `{ "import": "./x.js" }`.
      addExports(".", record);
    }
  }

  const declared = [manifest.types, manifest.typings].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  for (const target of declared) {
    typed.push({
      subpath: ".",
      condition: "types",
      source: "types-field",
      target,
      declares: "types",
    });
  }

  if (typeof manifest.main === "string" && manifest.main.length > 0) {
    candidates.push({
      subpath: ".",
      condition: "default",
      source: "main",
      target: manifest.main,
      declares: isDeclarationTarget(manifest.main) ? "types" : "runtime",
    });
  }
  const indexTargets: ReadonlyArray<[string, EntryPointSource]> = [
    ["index.js", "index"],
    ["index.mjs", "index"],
    ["index.cjs", "index"],
  ];
  for (const [target, source] of indexTargets) {
    candidates.push({ subpath: ".", condition: "default", source, target, declares: "runtime" });
  }
  for (const extension of DECLARATION_EXTENSIONS) {
    const target = extension === ".ts" ? "index.ts" : `index${extension}`;
    typed.push({ subpath: ".", condition: "types", source: "index", target, declares: "types" });
  }

  return [...typed, ...candidates];
}

/** Whether a manifest value names a declaration file rather than code. */
function isDeclarationTarget(target: string): boolean {
  return DECLARATION_EXTENSIONS.some((extension) => target.endsWith(extension));
}

/**
 * What a manifest target declares, given the condition it was reached under.
 *
 * A `types` condition is a promise of declarations; a runtime condition is not,
 * but a declaration may still sit next to the file it describes.
 */
function candidateDeclares(condition: EntryPointCondition, target: string): EntryPointTarget {
  if (condition === "types" || isDeclarationTarget(target)) {
    return "types";
  }
  return "runtime";
}

/**
 * Resolves one branch of an `exports` node to a single target.
 *
 * Mirrors TypeScript: a `types` key wins over everything, then the condition
 * itself (`import`/`require`), then platform conditions, then `default`. The
 * condition that actually won is returned with the target, so a package whose
 * `types` key serves both module systems is recorded as one typed entry rather
 * than two.
 */
function resolveBranch(node: unknown, condition: EntryPointCondition): Branch | undefined {
  if (typeof node === "string") {
    return { target: node, condition };
  }
  if (Array.isArray(node)) {
    const first = node[0];
    return typeof first === "string" ? { target: first, condition } : undefined;
  }
  if (typeof node !== "object" || node === null) {
    return undefined;
  }
  const record = node as Record<string, unknown>;

  if (record["types"] !== undefined) {
    const found = resolveBranch(record["types"], "types");
    if (found !== undefined) {
      return found;
    }
  }
  if (condition !== "types" && record[condition] !== undefined) {
    const found = resolveBranch(record[condition], condition);
    if (found !== undefined) {
      return found;
    }
  }
  for (const key of NESTED_CONDITIONS) {
    if (record[key] === undefined) {
      continue;
    }
    // Falling through to `default` is not an `import`/`require` promise any
    // more; the condition is recorded as the fallback it is.
    const found = resolveBranch(record[key], key === "default" ? "default" : condition);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

/**
 * Resolves one manifest target to a file inside the package.
 *
 * Declaration files are preferred over the runtime file they describe: a
 * `main` of `index.js` with a sibling `index.d.ts` is a TypeScript package,
 * and a directory entry (`main: "source"`) is resolved through its own
 * `package.json` and then `index.d.ts` — the shape chalk 4 uses.
 */
function resolveCandidate(
  packageDir: string,
  candidate: EntryPointCandidate,
): Resolution | undefined {
  const base = resolve(packageDir, candidate.target);
  // `main: "./lib/index"` with no declarations anywhere: the code is all there is.
  const bare = RUNTIME_EXTENSIONS.map((extension) => base + extension).find(isFile);

  if (isFile(base)) {
    if (isDeclarationFile(base)) {
      return { candidate, path: base };
    }
    // `main: "./dist/index.js"` next to `./dist/index.d.ts`.
    for (const extension of RUNTIME_EXTENSIONS) {
      if (base.endsWith(extension)) {
        const declaration = `${base.slice(0, -extension.length)}.d.ts`;
        if (isFile(declaration)) {
          return { candidate, path: declaration };
        }
      }
    }
    // No declarations beside it: the runtime file is all there is, and its
    // JSDoc types are still worth reading.
    return { candidate, path: base };
  }

  if (isDirectory(base)) {
    return resolveDirectory(packageDir, base, candidate);
  }

  // Extensionless target: try every known extension, declarations first.
  for (const extension of DECLARATION_EXTENSIONS) {
    if (isFile(base + extension)) {
      return { candidate, path: base + extension };
    }
  }
  for (const extension of RUNTIME_EXTENSIONS) {
    const withExtension = base + extension;
    if (!isFile(withExtension)) {
      continue;
    }
    const declaration = `${base}${extension.slice(0, -1)}d.ts`;
    if (isFile(declaration)) {
      return { candidate, path: declaration };
    }
  }
  return bare === undefined ? undefined : { candidate, path: bare };
}

/** Resolves a directory entry point: its own manifest, then `index.*`. */
function resolveDirectory(
  packageDir: string,
  directory: string,
  candidate: EntryPointCandidate,
): Resolution | undefined {
  const inner = readInnerManifest(directory);
  for (const field of [inner?.["types"], inner?.["typings"]] as const) {
    if (typeof field === "string" && field.length > 0) {
      const path = resolve(directory, field);
      if (isFile(path)) {
        return { candidate, path };
      }
    }
  }
  if (typeof inner?.["main"] === "string" && inner["main"].length > 0) {
    const nested = resolveCandidate(packageDir, {
      ...candidate,
      target: join(candidate.target, inner["main"]),
    });
    if (nested !== undefined) {
      return nested;
    }
  }
  for (const extension of DECLARATION_EXTENSIONS) {
    const index = join(directory, `index${extension}`);
    if (isFile(index)) {
      return { candidate, path: index };
    }
  }
  for (const extension of RUNTIME_EXTENSIONS) {
    const index = join(directory, `index${extension}`);
    if (isFile(index)) {
      return { candidate, path: index };
    }
  }
  return undefined;
}

/**
 * Reads a nested `package.json`, or `undefined` when absent or malformed.
 * Shared with `at-types.ts`.
 */
export function readInnerManifest(directory: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Priority of a condition when picking the entry point of a subpath. */
const CONDITION_PRIORITY: Record<EntryPointCondition, number> = {
  types: 0,
  import: 1,
  require: 2,
  default: 3,
};

/**
 * Turns planned candidates into the entry points that exist on disk.
 *
 * Every (subpath, condition) pair that resolves is kept, so a package whose
 * `import` and `require` branches declare different types is read twice rather
 * than once. The same declaration reached through both conditions of a subpath
 * is kept once, under the higher-priority condition, and a runtime file is dropped for
 * any subpath that also declares types: reading both would compare the same
 * API twice and let an untyped `.js` file mask a typed one.
 *
 * @param packageDir Directory the manifest was read from, for relative paths.
 * @param candidates Output of {@link planEntryPoints}, in preference order.
 * @returns Entry points sorted by subpath, then condition priority.
 */
export function selectEntryPoints(
  packageDir: string,
  candidates: readonly EntryPointCandidate[],
): ResolvedEntryPoint[] {
  const seenDeclarations = new Map<string, ResolvedEntryPoint>();

  for (const candidate of candidates) {
    const resolution = resolveCandidate(packageDir, candidate);
    if (resolution === undefined) {
      continue;
    }
    // Two subpaths may share a file, and an import of either has to keep working.
    const key = entryKey(candidate.subpath, resolution.path);
    const existing = seenDeclarations.get(key);
    if (existing !== undefined) {
      // Same file reached twice (both branches share one declaration file):
      // keep the record with the higher-priority condition.
      if (CONDITION_PRIORITY[existing.condition] <= CONDITION_PRIORITY[candidate.condition]) {
        continue;
      }
      seenDeclarations.delete(key);
    }
    seenDeclarations.set(key, {
      subpath: candidate.subpath,
      condition: candidate.condition,
      source: candidate.source,
      target: candidate.target,
      declares: candidate.declares,
      path: relative(packageDir, resolution.path),
      filePath: resolution.path,
      relativePath: relative(packageDir, resolution.path),
    });
  }

  return [...seenDeclarations.values()]
    .filter((entry) => !isShadowedByDeclarations(entry, seenDeclarations.values()))
    .sort(
      (a, b) =>
        a.subpath.localeCompare(b.subpath) ||
        CONDITION_PRIORITY[a.condition] - CONDITION_PRIORITY[b.condition] ||
        a.relativePath.localeCompare(b.relativePath),
    );
}

/** Identifies one file as the entry point of one subpath. */
function entryKey(subpath: string, path: string): string {
  return `${subpath}\0${path}`;
}

/**
 * True when a runtime entry is redundant: the same subpath declares types.
 *
 * The declaration file is the package's public contract; its `.js` twin is an
 * implementation detail that happens to be listed in the manifest.
 */
function isShadowedByDeclarations(
  entry: ResolvedEntryPoint,
  entries: Iterable<ResolvedEntryPoint>,
): boolean {
  if (entry.declares === "types") {
    return false;
  }
  for (const other of entries) {
    if (other !== entry && other.subpath === entry.subpath && other.declares === "types") {
      return true;
    }
  }
  return false;
}

/**
 * The JavaScript files behind the public subpaths, ignoring every declaration.
 *
 * Used to read two versions the same way when only one of them ships types.
 */
export function selectRuntimeEntryPoints(
  packageDir: string,
  manifest: EntryManifest,
): ResolvedEntryPoint[] {
  const entries = new Map<string, ResolvedEntryPoint>();
  const { name, version, main } = manifest;
  const plan = planEntryPoints({
    name,
    version,
    main,
    exports: withoutTypes(manifest.exports),
  }).filter((candidate) => candidate.declares === "runtime");
  // `main` and `index.js` only count when there is no `exports` map to obey.
  const mapped = plan.some((candidate) => candidate.source === "exports");
  for (const candidate of plan) {
    if (mapped && candidate.source !== "exports") continue;
    const filePath = runtimeFile(resolve(packageDir, candidate.target));
    if (filePath === undefined) continue;
    const key = entryKey(candidate.subpath, filePath);
    if (entries.has(key)) continue;
    const path = relative(packageDir, filePath);
    entries.set(key, { ...candidate, path, filePath, relativePath: path });
    if (!mapped) break;
  }
  return [...entries.values()];
}

/** An `exports` node without its `types` conditions. */
function withoutTypes(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(withoutTypes);
  if (typeof node !== "object" || node === null) return node;
  return Object.fromEntries(
    Object.entries(node)
      .filter(([key]) => key !== "types" && !key.startsWith("types@"))
      .map(([key, value]) => [key, withoutTypes(value)]),
  );
}

/** The script a manifest path names, trying extensions and a directory's index. */
function runtimeFile(target: string): string | undefined {
  if (isFile(target)) {
    return RUNTIME_EXTENSIONS.some((extension) => target.endsWith(extension)) ? target : undefined;
  }
  const inner = isDirectory(target) ? readInnerManifest(target)?.["main"] : undefined;
  const bases = [
    target,
    ...(typeof inner === "string" ? [resolve(target, inner), resolve(target, inner, "index")] : []),
    join(target, "index"),
  ];
  return bases
    .flatMap((base) => [base, ...RUNTIME_EXTENSIONS.map((extension) => base + extension)])
    .find((path) => isFile(path) && RUNTIME_EXTENSIONS.some((end) => path.endsWith(end)));
}

/** Whether any of these entry points carries type declarations. */
export function hasTypeDeclarations(entryPoints: readonly ResolvedEntryPoint[]): boolean {
  return entryPoints.some((entry) => entry.declares === "types");
}

/** Reads a package's declared version, or `undefined`. */
export function declaredVersion(manifest: EntryManifest): string | undefined {
  return typeof manifest.version === "string" ? manifest.version : undefined;
}
