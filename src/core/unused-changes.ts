/**
 * Whether an upgrade changed anything that the project uses, by reading only.
 *
 * The question is asked from the package's side, so it needs no entry points of
 * the application and no install:
 *
 * 1. Who loads the package? The project's own files, and the installed packages
 *    that depend on it, whose published code is downloaded and read.
 * 2. Which files of the package do they reach, in the old and the new version?
 * 3. Did any of those files change?
 *
 * "No" is a proof, so whatever cannot be followed leaves the question open: a
 * file that names the package outside an import, a package that is not in the
 * registry, code that loads files by a computed name. What a bundler for browsers
 * would load counts as reached too, next to what Node loads.
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, posix } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { SOURCE_EXTENSIONS, type UsageScan } from "./app-usage.js";
import { mentionInFiles } from "./api-usage.js";
import { namesToScan, scanAppUsageForChange } from "./check-app-usage.js";
import { unversionedChange, type CheckContext } from "./checks.js";
import { gitWorkingFiles } from "./git.js";
import { isPrivateCopy, packageNameFromPath, parseLockfile } from "./lockfile-snapshot.js";
import type { LockfileEntry } from "./lockfile-snapshot.js";
import { compareGraphs, packageFiles, traceModules } from "./module-graph.js";
import { scanModule } from "./module-scan.js";
import { readManifest, resolveSpecifier } from "./node-resolve.js";
import { fetchPackageTarball, type ResolverOptions } from "./resolver.js";
import { removeTempDir } from "./tarball-extract.js";
import type { CheckResult } from "../types.js";

export const DOWNLOAD_TIMEOUT_MS = 60_000;
/** More packages than this are not downloaded to be read. */
const MAX_PACKAGES = 800;
export const DOWNLOADS_AT_ONCE = 16;
const REGISTRY = /^https:\/\/registry\.(npmjs\.org|yarnpkg\.com)\//;
/** A command file has no extension. */
const CODE = new Set([...SOURCE_EXTENSIONS, "", ".vue", ".svelte"]);
const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall"];
/** Text that can load a file of a package without an import. */
const STYLES_AND_TEMPLATES =
  /\.(css|scss|sass|less|styl|pcss|mdx|html?|ejs|hbs|pug|njk|liquid|php|twig|vue|svelte|astro)$/i;
const DOCUMENTS = /(^|\/)(readme|changelog|contributing|license|security)[^/]*$/i;

/** Why the question stays open, or the answer. */
export type UnusedAnswer =
  | { readonly unused: true; readonly evidence: string; readonly details: readonly string[] }
  | { readonly unused: false; readonly reason: string };

const open = (reason: string): UnusedAnswer => ({ unused: false, reason });

/** One installed package that would get this copy if it asked for it. */
export interface Dependent {
  readonly name: string;
  readonly version: string;
  /** Whether its manifest names the changed package. */
  readonly declares: boolean;
  /** Whether it comes from the npm registry, so that its code can be read. */
  readonly published: boolean;
}

/** The reachability answer when nothing the project uses changed, or `undefined`. */
export async function unusedChangesResult(context: CheckContext): Promise<CheckResult | undefined> {
  const { change, log } = context;
  if (unversionedChange("reachability", change) !== undefined) return undefined;
  if ((context.ecosystem ?? "npm") !== "npm" || process.env["FLAMA_OFFLINE"] !== undefined) {
    return undefined;
  }
  const temporary: string[] = [];
  try {
    const answer = await findUnusedChanges(context, temporary);
    if (!answer.unused) {
      log(`${change.name}: the project may use what changed (${answer.reason})`);
      return undefined;
    }
    return {
      check: "reachability",
      category: "reachability",
      status: "pass",
      evidence: answer.evidence,
      unused: true,
      ...(answer.details.length === 0 ? {} : { reasons: answer.details }),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`${change.name}: what the project uses of it could not be read (${message})`);
    return undefined;
  } finally {
    temporary.forEach(removeTempDir);
  }
}

async function findUnusedChanges(
  context: CheckContext,
  temporary: string[],
): Promise<UnusedAnswer> {
  const { change, cwd } = context;
  const { fromVersion = "", toVersion = "" } = change;
  const installedAs = packageNameFromPath(change.lockfilePath) ?? change.name;

  const own = await usedByProject(context);
  if (typeof own === "string") return open(own);
  const installed = packagesThatReach(cwd, context.lockfile, change.lockfilePath, installedAs);
  if (typeof installed === "string") return open(installed);

  const options: ResolverOptions = {
    timeoutMs: DOWNLOAD_TIMEOUT_MS,
    ...(context.registryUrl === undefined ? {} : { registryUrl: context.registryUrl }),
    ...(context.cacheDir === undefined ? {} : { cacheDir: context.cacheDir }),
  };
  const download = async (name: string, version: string): Promise<string> => {
    const { packageDir, tempDir } = await fetchPackageTarball(name, version, options);
    temporary.push(tempDir);
    return packageDir;
  };

  const specifiers = new Set(own.specifiers);
  /** Whether the types of a package that depends on this one refer to it. */
  let typesNamed = false;
  const users = own.specifiers.length > 0 ? ["the project"] : [];
  /** Adds what these packages load, or says why that is not known. */
  const read = async (packages: readonly Dependent[]): Promise<string | undefined> => {
    for (let at = 0; at < packages.length; at += DOWNLOADS_AT_ONCE) {
      const batch = await Promise.all(
        packages.slice(at, at + DOWNLOADS_AT_ONCE).map(async (one) => {
          if (!one.published) return { ...one, found: "it does not come from the registry" };
          const folder = await download(one.name, one.version);
          typesNamed ||= own.typescript && typesName(folder, installedAs);
          return { ...one, found: usedByPackage(folder, installedAs) };
        }),
      );
      for (const { name, found } of batch) {
        if (typeof found === "string") return `${name}: ${found}`;
        if (found.length > 0) users.push(name);
        found.forEach((specifier) => specifiers.add(specifier));
      }
    }
    return undefined;
  };
  const declared = installed.filter((one) => one.declares);
  const hidden = await read(declared);
  if (hidden !== undefined) return open(hidden);
  const versions = `${change.name} ${fromVersion} -> ${toVersion}`;

  // Both versions, each as the only package of an otherwise empty application.
  const sides: Side[] = [];
  for (const version of [fromVersion, toVersion]) {
    const published = await download(change.name, version);
    const root = mkdtempSync(join(tmpdir(), "flama-unused-"));
    temporary.push(root);
    const packageDir = join(root, "node_modules", ...installedAs.split("/"));
    mkdirSync(dirname(packageDir), { recursive: true });
    cpSync(published, packageDir, { recursive: true });
    if (runsAtInstall(packageDir)) return open("it runs a script when it is installed");
    sides.push({ root, packageDir });
  }
  const [old, now] = sides;
  if (old === undefined || now === undefined) return open("a version is missing");
  const typesSeen = own.imported || typesNamed || shipsOnlyTypes(now.packageDir);
  if (own.typescript && typesSeen && !sameDeclarations(old.packageDir, now.packageDir)) {
    return open("its types changed, and the project compiles against them");
  }

  const known = compareUsed(specifiers, installedAs, [old, now]);
  if (known !== undefined) return open(known);
  // Nothing so far. A package can also load one that it does not declare, as
  // `@hookform/resolvers` does with `zod`, so now every other one is read as well.
  const before = specifiers.size;
  const undeclared = await read(installed.filter((one) => !one.declares));
  if (undeclared !== undefined) return open(undeclared);
  if (specifiers.size > before) {
    const more = compareUsed(specifiers, installedAs, [old, now]);
    if (more !== undefined) return open(more);
  }
  if (specifiers.size === 0) {
    return {
      unused: true,
      evidence: `${versions}: neither the project nor a package it installs loads it`,
      details: declared.map(({ name }) => `${name} depends on it and never loads it`),
    };
  }
  return {
    unused: true,
    evidence: `${versions} changed nothing that is used here: ${users.join(", ")} ${
      users.length === 1 ? "loads" : "load"
    } ${[...specifiers].sort().join(", ")}, and those files are the same`,
    details: [],
  };
}

/** One version, as the only package of an otherwise empty application. */
interface Side {
  readonly root: string;
  readonly packageDir: string;
}

/** What differs between the files that these specifiers reach, or `undefined`. */
function compareUsed(
  specifiers: ReadonlySet<string>,
  installedAs: string,
  sides: readonly [Side, Side],
): string | undefined {
  if (specifiers.size === 0) return undefined;
  const graphs = [];
  for (const { root, packageDir } of sides) {
    const entries = new Set<string>();
    for (const specifier of specifiers) {
      const files = filesBehind(specifier, installedAs, packageDir, root);
      if (files.length === 0) return `"${specifier}" leads to no file that can be read`;
      files.forEach((file) => entries.add(file));
    }
    graphs.push(traceModules(root, [...entries]));
  }
  const [before, after] = graphs;
  if (before === undefined || after === undefined) return "a version is missing";
  const path = `node_modules/${installedAs}`;
  const compared = compareGraphs(before, after, { subject: path, changed: new Set([path]) });
  if (compared.outcome === "same") return undefined;
  return compared.details[0] ?? "a file it loads changed";
}

/** Whether a file is written in TypeScript. */
export const isTypeScript = (file: string): boolean => /\.[cm]?tsx?$/.test(file);

const isDeclaration = (file: string): boolean => /\.d\.[cm]?ts$/.test(file);

/** Whether a package has types and no code, so that a project can use it without an import. */
export function shipsOnlyTypes(packageDir: string): boolean {
  const files = [...packageFiles(packageDir, "").keys()];
  return files.some(isDeclaration) && !files.some((file) => /\.([cm]?js|node|wasm)$/.test(file));
}

/** Whether the type declarations of a package name another one. */
export function typesName(packageDir: string, name: string): boolean {
  const spelled = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const named = new RegExp(`(["'])${spelled}(?:/[^"'\\n]*)?\\1`);
  return readdirSync(packageDir, { recursive: true, encoding: "utf8" }).some(
    (file) => isDeclaration(file) && named.test(readFileSync(join(packageDir, file), "utf8")),
  );
}

/** Whether the type declarations of both versions are equal. */
function sameDeclarations(before: string, after: string): boolean {
  const read = (directory: string): Map<string, string> =>
    new Map([...packageFiles(directory, "")].filter(([file]) => isDeclaration(file)));
  return isDeepStrictEqual(read(before), read(after));
}

/** What the project itself does with the package. */
interface OwnUse {
  readonly specifiers: readonly string[];
  /** Some of it is written in TypeScript. */
  readonly typescript: boolean;
  /** It imports the package or its types. */
  readonly imported: boolean;
}

/** The specifiers the project's own files load, or why they are not all known. */
export async function usedByProject(context: CheckContext): Promise<OwnUse | string> {
  const { change, cwd, shared } = context;
  if (isPrivateCopy(change.lockfilePath)) {
    return { specifiers: [], typescript: false, imported: false };
  }
  const scan = await scanAppUsageForChange(cwd, change, shared);
  if (scan.status !== "determined") {
    return scan.reasons[0] ?? "the project's imports could not be read in full";
  }
  const listed = await gitWorkingFiles(cwd);
  if (!listed.ok) return "the project's files could not be listed";
  const names = namesToScan(change.name, change.alias);
  const mention =
    mentionInFiles({
      cwd,
      packageName: change.name,
      names,
      files: listed.value,
      scan,
      commands: change.commands,
    }) ?? mentionInStyles(cwd, [change.name, ...names], listed.value, scan);
  if (mention !== undefined) return mention;
  const loaded = scan.imports.filter((one) => !one.typeOnly).map((one) => one.specifier);
  return {
    specifiers: [...new Set(loaded)],
    typescript: listed.value.some(isTypeScript),
    imported: scan.imports.length > 0,
  };
}

/** Style sheets, templates and paths into `node_modules`, which no import names. */
function mentionInStyles(
  cwd: string,
  names: readonly string[],
  files: readonly string[],
  scan: UsageScan,
): string | undefined {
  const spelled = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const anywhere = new RegExp(`(?<![\\w@-])(?:${spelled})(?![\\w-])`);
  // A path to its files, or the whole folder handed to a web server.
  const byPath = new RegExp(
    `node_modules/(?:${spelled})(?![\\w-])|\\bstatic\\([^\\n]*node_modules`,
  );
  const scanned = new Set(scan.imports.map((found) => found.file));
  for (const file of files) {
    if (DOCUMENTS.test(file) || posix.basename(file) === "package-lock.json") continue;
    const styled = STYLES_AND_TEMPLATES.test(file) && !scanned.has(file);
    if (
      !styled &&
      !SOURCE_EXTENSIONS.has(extname(file)) &&
      !/\.(json[c5]?|ya?ml|toml)$/.test(file)
    ) {
      continue;
    }
    const path = join(cwd, file);
    if (!existsSync(path) || statSync(path).isDirectory()) continue;
    const rows = readFileSync(path, "utf8").split("\n");
    const line = rows.findIndex((row) => (styled && anywhere.test(row)) || byPath.test(row));
    if (line !== -1) return `${file}:${String(line + 1)} names it outside an import`;
  }
  return undefined;
}

/** Every package of the application that finds this copy, or why they are not known. */
export function packagesThatReach(
  cwd: string,
  lockfile: string | undefined,
  lockfilePath: string,
  name: string,
  limit = MAX_PACKAGES,
): readonly Dependent[] | string {
  const parsed = parseLockfile(readFileSync(join(cwd, lockfile ?? "package-lock.json"), "utf8"));
  if (!parsed.ok) return "the lockfile could not be read";
  const { entries } = parsed.snapshot;
  const found = new Map<string, Dependent>();
  for (const [path, entry] of entries) {
    if (!path.includes("node_modules/") || entry.dev || entry.link || path === lockfilePath)
      continue;
    if (resolvedFrom(entries, path, name) !== lockfilePath) continue;
    const dependent = entry.name ?? packageNameFromPath(path);
    if (dependent === undefined || entry.version === undefined) return `${path} has no version`;
    const key = `${dependent}@${entry.version}`;
    found.set(key, {
      name: dependent,
      version: entry.version,
      declares: mayLoad(entry, name) || found.get(key)?.declares === true,
      published: entry.resolved === undefined || REGISTRY.test(entry.resolved),
    });
  }
  return found.size > limit
    ? `${String(found.size)} installed packages could load it`
    : [...found.values()];
}

/** Peers are not in the keys that a lockfile entry carries for the diff. */
function mayLoad(entry: LockfileEntry, name: string): boolean {
  return entry.dependencies.has(name) || entry.peers?.has(name) === true;
}

/** Where Node finds `name` for the package installed at `from`. */
function resolvedFrom(
  entries: ReadonlyMap<string, LockfileEntry>,
  from: string,
  name: string,
): string | undefined {
  for (let directory = from; ; directory = posix.dirname(directory)) {
    const at = directory === "." ? "" : directory;
    if (posix.basename(at) !== "node_modules") {
      const candidate = posix.join(at, "node_modules", name);
      if (entries.has(candidate)) return candidate;
    }
    if (at === "") return undefined;
  }
}

/** The specifiers a published package loads `name` by, or why they are not all known. */
export function usedByPackage(directory: string, name: string): readonly string[] | string {
  // Published code lies in folders such as `dist`, so none is left out.
  const files = readdirSync(directory, { recursive: true, encoding: "utf8" }).filter(
    (file) => CODE.has(extname(file)) && statSync(join(directory, file)).isFile(),
  );
  const specifiers = new Set<string>();
  const isIt = (text: string): boolean => text === name || text.startsWith(`${name}/`);
  const spelled = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const strings = new RegExp(`(["'\`])${spelled}(?:/[^"'\`\\n]*)?\\1`, "g");
  for (const file of files) {
    if (isDeclaration(file)) continue;
    const text = readFileSync(join(directory, file), "utf8");
    if (!text.includes(name)) continue;
    const written = [...text.matchAll(strings)].length;
    if (written === 0) continue;
    const scan = scanModule(file, text, false);
    const references = scan.references.filter(({ specifier }) => isIt(specifier));
    // Any other string that spells the name could be handed to a loader.
    if (references.length < written) return `${file} names it outside an import`;
    references.forEach(({ specifier }) => specifiers.add(specifier));
  }
  return [...specifiers];
}

export function runsAtInstall(packageDir: string): boolean {
  const scripts = readManifest(packageDir)?.["scripts"];
  const declared =
    typeof scripts === "object" &&
    scripts !== null &&
    INSTALL_SCRIPTS.some((name) => name in scripts);
  return declared || existsSync(join(packageDir, "binding.gyp"));
}

/**
 * The files one specifier may lead to, as paths below `root`.
 *
 * Node's answer, and every file the manifest names for that subpath under any
 * condition: a bundler for browsers follows `browser` and `module`.
 */
export function filesBehind(
  specifier: string,
  name: string,
  packageDir: string,
  root: string,
): readonly string[] {
  const importer = join(root, "package.json");
  const found = new Set<string>();
  for (const mode of ["import", "require"] as const) {
    const answer = resolveSpecifier(specifier, importer, mode, root);
    if (answer.kind === "files") {
      answer.paths.forEach((path) => found.add(path.slice(path.indexOf("node_modules/"))));
    }
  }
  const subpath = `.${specifier.slice(name.length)}`;
  for (const target of targetsOf(readManifest(packageDir) ?? {}, subpath)) {
    const path = posix.join("node_modules", name, target);
    if (existsSync(join(root, path)) && statSync(join(root, path)).isFile()) found.add(path);
  }
  return [...found];
}

/** Every path the manifest names for a subpath, whatever the condition. */
function targetsOf(manifest: Record<string, unknown>, subpath: string): readonly string[] {
  const { exports: map, browser } = manifest;
  // `browser` may swap any file for another one, so all of them count.
  const swapped = typeof browser === "object" ? stringsIn(browser) : [];
  const internal = stringsIn(manifest["imports"]).filter((target) => target.startsWith("./"));
  const fields = subpath === "." ? [manifest["main"], manifest["module"], browser] : [];
  const direct = fields.filter((value): value is string => typeof value === "string");
  const mapped: string[] = [];
  if (typeof map === "object" && map !== null && !Array.isArray(map)) {
    const keys = Object.entries(map);
    if (keys.some(([key]) => key.startsWith("."))) {
      for (const [key, value] of keys) {
        const [prefix = "", suffix] = key.split("*");
        if (suffix === undefined ? key !== subpath : !matches(subpath, prefix, suffix)) continue;
        const star =
          suffix === undefined ? "" : subpath.slice(prefix.length, subpath.length - suffix.length);
        mapped.push(...stringsIn(value).map((target) => target.replaceAll("*", () => star)));
      }
    } else if (subpath === ".") mapped.push(...stringsIn(map));
  }
  return [...direct, ...swapped, ...internal, ...mapped].filter(
    (target) => !/\.d\.[cm]?ts$/.test(target),
  );
}

function matches(subpath: string, prefix: string, suffix: string): boolean {
  return (
    subpath.length > prefix.length + suffix.length &&
    subpath.startsWith(prefix) &&
    subpath.endsWith(suffix)
  );
}

function stringsIn(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(stringsIn);
}
