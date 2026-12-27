/**
 * Where an import specifier leads, by Node's own resolution rules.
 *
 * The reachability check and the build-output check ask
 * which files a program can load out of a tree that is not the running one, so
 * they cannot ask the running Node: `require.resolve` also looks in global
 * folders and `import.meta.resolve` takes no parent. This is the documented
 * algorithm — `exports` and `imports` maps with conditions and patterns,
 * self-references, `main`, directory indexes, the `node_modules` walk — and its
 * tests compare it with the real `createRequire(...).resolve`.
 *
 * Two answers are not files, and they are not the same answer:
 *
 * - `absent`: no `node_modules` above the importer holds the package. That is
 *   what an uninstalled optional dependency looks like, and it is a fact.
 * - `unresolved`: something is there and these rules could not follow it. The
 *   caller must treat it as "may load anything", never as "loads nothing".
 *
 * Code outside `node_modules` is the application's own and may be written for a
 * compiler, so relative specifiers there also try TypeScript's extension rules.
 * Every candidate that exists is returned: a file too many costs precision, a
 * file too few would be a wrong proof.
 */

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, resolve, sep } from "node:path";

/** Which loader asks: it decides the `exports` conditions that match. */
export type ResolveMode = "import" | "require";

export type Resolution =
  | { readonly kind: "builtin"; readonly name: string }
  | { readonly kind: "files"; readonly paths: readonly string[] }
  | { readonly kind: "absent" }
  | { readonly kind: "unresolved"; readonly reason: string };

/** The conditions Node matches by default, per loader. */
const CONDITIONS: Readonly<Record<ResolveMode, ReadonlySet<string>>> = {
  import: new Set(["node", "import", "module-sync", "node-addons", "default"]),
  require: new Set(["node", "require", "module-sync", "node-addons", "default"]),
};

/** Extensions `require` tries, in Node's order. */
const REQUIRE_EXTENSIONS = [".js", ".json", ".node"];

/** Extensions a compiler or bundler tries for the application's own files. */
const APP_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"];

/** What `./x.js` may be called before a compiler has run. */
const SOURCE_EXTENSIONS: Readonly<Record<string, readonly string[]>> = {
  ".js": [".ts", ".tsx", ".jsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
  ".jsx": [".tsx"],
};

/** Whether `path` lies inside some `node_modules` directory below `root`. */
export function isInNodeModules(path: string, root: string): boolean {
  return path.slice(root.length).split(sep).includes("node_modules");
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** A manifest that exists: its content, or `undefined` when it cannot be read. */
export function readManifest(directory: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The directory whose `package.json` governs `file`, or `undefined`.
 *
 * The walk stops at a `node_modules` directory, as Node's does: a file directly
 * inside one belongs to no package.
 */
export function packageScope(file: string, root: string): string | undefined {
  let directory = dirname(file);
  for (;;) {
    if (directory.endsWith(`${sep}node_modules`)) return undefined;
    if (existsSync(join(directory, "package.json"))) return directory;
    if (directory === root || dirname(directory) === directory) return undefined;
    directory = dirname(directory);
  }
}

/**
 * Resolves one specifier.
 *
 * @param specifier What the source says.
 * @param importer Absolute, real path of the file saying it.
 * @param mode Which loader asks.
 * @param root The tree being analysed; nothing outside it is ever an answer.
 */
export function resolveSpecifier(
  specifier: string,
  importer: string,
  mode: ResolveMode,
  root: string,
): Resolution {
  if (isBuiltin(specifier)) {
    return { kind: "builtin", name: specifier.replace(/^node:/, "") };
  }
  if (specifier === "" || /^[a-z][a-z0-9+.-]*:/i.test(specifier) || specifier.startsWith("/")) {
    return unresolved(`"${specifier}" is not a package or a relative path`);
  }
  if (mode === "import" && /[?%]|.#/.test(specifier)) {
    return unresolved(`"${specifier}" carries a query, a fragment or an escape`);
  }

  const app = !isInNodeModules(importer, root);
  let found: Resolution;
  if (/^\.\.?(\/|$)/.test(specifier)) {
    found = resolveRelative(specifier, dirname(importer), mode, app);
  } else if (specifier.startsWith("#")) {
    found = resolveInternal(specifier, importer, mode, root);
  } else {
    found = resolveBare(specifier, importer, mode, root);
  }
  return found.kind === "files" ? inside(found.paths, root, specifier) : found;
}

/** Follows symlinks, and refuses a target outside the tree. */
function inside(paths: readonly string[], root: string, specifier: string): Resolution {
  const real: string[] = [];
  for (const path of paths) {
    const target = realpathSync(path);
    if (!target.startsWith(root + sep)) {
      return unresolved(`"${specifier}" leads outside the application's directory`);
    }
    if (!real.includes(target)) real.push(target);
  }
  return { kind: "files", paths: real };
}

function resolveRelative(
  specifier: string,
  directory: string,
  mode: ResolveMode,
  app: boolean,
): Resolution {
  const target = resolve(directory, specifier);
  const directoryOnly = /(^|\/)\.{0,2}$/.test(specifier);
  if (app) {
    const candidates = directoryOnly ? [] : appFileCandidates(target);
    const paths = [
      ...candidates.filter(isFile),
      ...(isDirectory(target) ? directoryEntry(target, APP_EXTENSIONS) : []),
    ];
    return paths.length > 0 ? { kind: "files", paths } : unresolved(`"${specifier}" was not found`);
  }
  if (mode === "import") {
    return !directoryOnly && isFile(target)
      ? { kind: "files", paths: [target] }
      : unresolved(`"${specifier}" is not a file`);
  }
  const file = directoryOnly ? undefined : asFile(target);
  const paths = file === undefined ? directoryEntry(target, REQUIRE_EXTENSIONS) : [file];
  return paths.length > 0 ? { kind: "files", paths } : unresolved(`"${specifier}" was not found`);
}

/** Every name an application file may have on disk for one written name. */
function appFileCandidates(target: string): string[] {
  const candidates = [target];
  for (const [written, sources] of Object.entries(SOURCE_EXTENSIONS)) {
    if (target.endsWith(written)) {
      const stem = target.slice(0, -written.length);
      candidates.push(...sources.map((extension) => stem + extension));
    }
  }
  candidates.push(...APP_EXTENSIONS.map((extension) => target + extension));
  return candidates;
}

/** Node's LOAD_AS_FILE: the exact name, then the known extensions. */
function asFile(target: string): string | undefined {
  return [target, ...REQUIRE_EXTENSIONS.map((extension) => target + extension)].find(isFile);
}

/** Node's LOAD_AS_DIRECTORY: `main`, then the index files. */
function directoryEntry(directory: string, extensions: readonly string[]): string[] {
  const main = readManifest(directory)?.["main"];
  if (typeof main === "string" && main !== "") {
    const target = resolve(directory, main);
    const file = asFile(target) ?? indexOf(target, extensions);
    if (file !== undefined) return [file];
  }
  const index = indexOf(directory, extensions);
  return index === undefined ? [] : [index];
}

function indexOf(directory: string, extensions: readonly string[]): string | undefined {
  return extensions.map((extension) => join(directory, `index${extension}`)).find(isFile);
}

/** `#name`, looked up in the `imports` map of the importer's own package. */
function resolveInternal(
  specifier: string,
  importer: string,
  mode: ResolveMode,
  root: string,
): Resolution {
  const scope = packageScope(importer, root);
  const imports = scope === undefined ? undefined : readManifest(scope)?.["imports"];
  if (scope === undefined || !isRecord(imports)) {
    return unresolved(`"${specifier}" has no "imports" map to look it up in`);
  }
  const target = matchTarget(imports, specifier, mode);
  if (typeof target !== "string") return unresolved(`"${specifier}" is not in the "imports" map`);
  if (target.startsWith("./")) return exactTarget(scope, target, specifier);
  if (target.startsWith("#")) return unresolved(`"${specifier}" maps to another internal name`);
  return resolveSpecifier(target, join(scope, "package.json"), mode, root);
}

/** `name` or `name/sub`: a self-reference, or the `node_modules` walk. */
function resolveBare(
  specifier: string,
  importer: string,
  mode: ResolveMode,
  root: string,
): Resolution {
  const segments = specifier.split("/");
  const name = segments.slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
  if (!/^(@[^/\\%]+\/)?[^@./\\%][^/\\%]*$/.test(name)) {
    return unresolved(`"${specifier}" is not a valid package name`);
  }
  const subpath = `.${specifier.slice(name.length)}`;

  const scope = packageScope(importer, root);
  if (scope !== undefined) {
    const own = readManifest(scope);
    if (own?.["name"] === name && own["exports"] !== undefined && own["exports"] !== null) {
      return resolveExports(scope, own["exports"], subpath, mode, specifier);
    }
  }

  for (let directory = dirname(importer); ; directory = dirname(directory)) {
    if (!directory.endsWith(`${sep}node_modules`)) {
      const packageDir = join(directory, "node_modules", ...name.split("/"));
      const found = resolveInPackage(packageDir, subpath, mode, specifier);
      if (found !== undefined) return found;
    }
    if (directory === root || dirname(directory) === directory) return { kind: "absent" };
  }
}

/** One `node_modules` candidate; `undefined` sends the walk one level up. */
function resolveInPackage(
  packageDir: string,
  subpath: string,
  mode: ResolveMode,
  specifier: string,
): Resolution | undefined {
  if (!isDirectory(packageDir)) {
    // `node_modules/name.js` is a legal target for `require("name")`.
    const file = subpath === "." && mode === "require" ? asFile(packageDir) : undefined;
    return file === undefined ? undefined : { kind: "files", paths: [file] };
  }
  const manifest = readManifest(packageDir);
  if (manifest === undefined && existsSync(join(packageDir, "package.json"))) {
    return unresolved(`the package.json behind "${specifier}" could not be read`);
  }
  const exportsMap = manifest?.["exports"];
  if (exportsMap !== undefined && exportsMap !== null) {
    return resolveExports(packageDir, exportsMap, subpath, mode, specifier);
  }
  const target = join(packageDir, subpath);
  if (subpath !== "." && mode === "import") {
    return isFile(target)
      ? { kind: "files", paths: [target] }
      : unresolved(`"${specifier}" is not a file`);
  }
  const file = subpath === "." ? undefined : asFile(target);
  const paths = file === undefined ? directoryEntry(target, REQUIRE_EXTENSIONS) : [file];
  return paths.length > 0
    ? { kind: "files", paths }
    : unresolved(`"${specifier}" is installed but has no file to load`);
}

function resolveExports(
  packageDir: string,
  exportsMap: unknown,
  subpath: string,
  mode: ResolveMode,
  specifier: string,
): Resolution {
  const isSubpathMap =
    isRecord(exportsMap) && Object.keys(exportsMap).some((key) => key.startsWith("."));
  const map = isSubpathMap ? exportsMap : { ".": exportsMap };
  const target = matchTarget(map, subpath, mode);
  return typeof target === "string" && target.startsWith("./")
    ? exactTarget(packageDir, target, specifier)
    : unresolved(`"${specifier}" is not exported by its package`);
}

/** A mapped target is taken literally: no extension or index is tried. */
function exactTarget(packageDir: string, target: string, specifier: string): Resolution {
  if (target.split(/[/\\]/).some((part, at) => at > 0 && /^(\.\.?|node_modules)$/.test(part))) {
    return unresolved(`"${specifier}" maps outside its package`);
  }
  const path = join(packageDir, target);
  return isFile(path)
    ? { kind: "files", paths: [path] }
    : unresolved(`"${specifier}" maps to ${target}, which does not exist`);
}

/** Looks a key up in an `exports`/`imports` map: exact first, then patterns. */
function matchTarget(map: Record<string, unknown>, key: string, mode: ResolveMode): unknown {
  if (Object.hasOwn(map, key) && !key.includes("*")) {
    return pickTarget(map[key], undefined, mode, key.startsWith("#"));
  }
  let best: { readonly pattern: string; readonly match: string } | undefined;
  for (const pattern of Object.keys(map)) {
    const star = pattern.indexOf("*");
    if (star === -1 || star !== pattern.lastIndexOf("*")) continue;
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (key.length < pattern.length || !key.startsWith(prefix) || !key.endsWith(suffix)) continue;
    const bestStar = best?.pattern.indexOf("*") ?? -1;
    if (star > bestStar || (star === bestStar && pattern.length > (best?.pattern.length ?? 0))) {
      best = { pattern, match: key.slice(prefix.length, key.length - suffix.length) };
    }
  }
  return best === undefined
    ? undefined
    : pickTarget(map[best.pattern], best.match, mode, key.startsWith("#"));
}

/**
 * `null` means "explicitly not exported"; `undefined` means "keep looking".
 *
 * In a list Node skips a target that is not valid for the map it is in, and only
 * an `imports` map (`internal`) may name a package.
 */
function pickTarget(
  target: unknown,
  match: string | undefined,
  mode: ResolveMode,
  internal: boolean,
): unknown {
  if (typeof target === "string") {
    return match === undefined ? target : target.replaceAll("*", () => match);
  }
  if (Array.isArray(target)) {
    let last: unknown;
    for (const entry of target as unknown[]) {
      const picked = pickTarget(entry, match, mode, internal);
      if (typeof picked === "string" && (internal || picked.startsWith("./"))) return picked;
      if (picked !== undefined) last = picked;
    }
    return last;
  }
  if (isRecord(target)) {
    for (const [condition, value] of Object.entries(target)) {
      if (!CONDITIONS[mode].has(condition)) continue;
      const picked = pickTarget(value, match, mode, internal);
      if (picked !== undefined) return picked;
    }
    return undefined;
  }
  return target === null ? null : undefined;
}

function unresolved(reason: string): Resolution {
  return { kind: "unresolved", reason };
}
