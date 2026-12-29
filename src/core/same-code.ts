/**
 * Whether two versions of a package hold the same code.
 *
 * Many releases change only a version number, a readme or comments. Nothing a
 * project runs can then behave differently, whatever the project looks like:
 * this answer needs no entry points, no install and no tests, and reading the
 * two published archives is all it takes.
 *
 * It is a proof, so whatever is not understood counts as a difference:
 *
 * - every file has to be there on both sides, with the same content. Only
 *   scripts and type declarations may differ in comments and formatting;
 * - the manifest may differ in the fields of {@link DESCRIPTIVE_FIELDS} and in
 *   the versions it asks its dependencies for. Those are packages of their own
 *   in the lockfile, and get their own answer;
 * - a package that runs a script when it is installed, or whose code mentions
 *   its `package.json`, can behave differently because of the version alone.
 */

import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { extname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { CheckContext } from "./checks.js";
import { unversionedChange } from "./checks.js";
import { isSameProgram } from "./module-scan.js";
import { fetchPackageTarball } from "./resolver.js";
import { removeTempDir } from "./tarball-extract.js";
import type { CheckResult } from "../types.js";

/** How long downloading either version may take. */
const DOWNLOAD_TIMEOUT_MS = 60_000;

/** Manifest fields that describe a package to people and to its own developers. */
const DESCRIPTIVE_FIELDS = new Set([
  "version",
  "description",
  "keywords",
  "author",
  "contributors",
  "maintainers",
  "license",
  "homepage",
  "bugs",
  "repository",
  "funding",
  "scripts",
  "files",
  "devDependencies",
  "devEngines",
  "packageManager",
  "publishConfig",
  "gitHead",
]);

/** Dependencies whose version is the lockfile's business. Peers are not: they are a demand. */
const DEPENDENCY_FIELDS = new Set(["dependencies", "optionalDependencies"]);

const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall"];

/** Files at the top of a package that are written for people. */
const DOCUMENTS =
  /^(readme|changelog|changes|history|licen[cs]e|notice|authors|contributing|security)(\.(md|markdown|txt|rst))?$/i;

const SCRIPTS = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"]);

/** Comments that compilers, bundlers and Node act on. */
const DIRECTIVES =
  /^#!.*|^\s*\/\/\/\s*<.*|[@#]__(?:PURE|NO_SIDE_EFFECTS|INLINE|NOINLINE|KEY)__|\bwebpack[A-Z]\w*\s*:[^*]*|@vite-ignore|@jsx\w*\s+\S+|@ts-\w+|[@#] sourceURL=\S*/gm;

/** Code that may read the manifest of its own package; `require("../package")` does too. */
const READS_MANIFEST = /package\.json|["'`/]package["'`]/;

/** The first difference found, or that there is none. */
export type CodeComparison =
  { readonly same: true } | { readonly same: false; readonly difference: string };

type Manifest = Readonly<Record<string, unknown>>;

const differs = (difference: string): CodeComparison => ({ same: false, difference });

/** Compares two unpacked packages. Reads files and runs nothing. */
export function compareCode(before: string, after: string): CodeComparison {
  const manifests = [before, after].map(readManifestFile);
  const [from, to] = manifests;
  if (from === undefined || to === undefined) return differs("a package.json cannot be read");
  const field = changedField(from, to);
  if (field !== undefined) return differs(`"${field}" of package.json changed`);
  for (const manifest of [from, to]) {
    const scripts = manifest["scripts"];
    if (isRecord(scripts) && INSTALL_SCRIPTS.some((name) => name in scripts)) {
      return differs("the package runs a script when it is installed");
    }
  }

  const left = listFiles(before);
  const right = listFiles(after);
  if (typeof left === "string") return differs(left);
  if (typeof right === "string") return differs(right);
  for (const file of new Set([...left, ...right])) {
    if (!right.has(file)) return differs(`${file} is gone`);
    if (!left.has(file)) return differs(`${file} is new`);
  }
  if (left.has("binding.gyp")) return differs("the package is compiled when it is installed");
  for (const file of left) {
    const [old, now] = [readFileSync(join(before, file)), readFileSync(join(after, file))];
    const script = SCRIPTS.has(extname(file).toLowerCase());
    const text = old.toString("utf8");
    // Its version is in there, and that did change.
    if (script && !isDeclaration(file) && READS_MANIFEST.test(text)) {
      return differs(`${file} may read package.json, where the version changed`);
    }
    if (old.equals(now)) continue;
    if (!script || !isSameScript(file, text, now.toString("utf8"))) {
      return differs(`${file} changed`);
    }
  }
  return { same: true };
}

/**
 * The answer of the reachability check when the package's code did not change.
 *
 * `undefined` when it did, or when that could not be found out: then the
 * question is what the project loads, and the check goes on to look.
 */
export async function sameCodeResult(context: CheckContext): Promise<CheckResult | undefined> {
  const { change, registryUrl, cacheDir, log } = context;
  const { fromVersion, toVersion } = change;
  if (unversionedChange("reachability", change) !== undefined) return undefined;
  if (fromVersion === undefined || toVersion === undefined) return undefined;
  if (process.env["FLAMA_OFFLINE"] !== undefined) return undefined;

  const options = {
    timeoutMs: DOWNLOAD_TIMEOUT_MS,
    ...(registryUrl === undefined ? {} : { registryUrl }),
    ...(cacheDir === undefined ? {} : { cacheDir }),
  };
  const unpacked: string[] = [];
  try {
    // The published files, never the installed ones: those may have been edited.
    const directories: string[] = [];
    for (const version of [fromVersion, toVersion]) {
      const { packageDir, tempDir } = await fetchPackageTarball(change.name, version, options);
      unpacked.push(tempDir);
      directories.push(packageDir);
    }
    const [before = "", after = ""] = directories;
    const compared = compareCode(before, after);
    if (!compared.same) {
      log(`${change.name}: not the same code (${compared.difference})`);
      return undefined;
    }
    return {
      check: "reachability",
      category: "reachability",
      status: "pass",
      evidence: `${change.name} ${fromVersion} and ${toVersion} contain the same code`,
      sameCode: true,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`${change.name}: the code of both versions could not be compared (${message})`);
    return undefined;
  } finally {
    unpacked.forEach(removeTempDir);
  }
}

function isDeclaration(file: string): boolean {
  return /\.d\.[cm]?ts$/.test(file);
}

function isSameScript(file: string, before: string, after: string): boolean {
  const directives = (text: string): readonly string[] =>
    [...text.matchAll(DIRECTIVES)].map(([found]) => found.trim());
  return (
    isDeepStrictEqual(directives(before), directives(after)) && isSameProgram(file, before, after)
  );
}

/** The first field that matters and differs. */
function changedField(before: Manifest, after: Manifest): string | undefined {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].find((field) => {
    if (DESCRIPTIVE_FIELDS.has(field)) return false;
    const [old, now] = [before[field], after[field]];
    // The order counts: the first matching condition of `exports` wins.
    if (JSON.stringify(old) === JSON.stringify(now)) return false;
    return !(
      DEPENDENCY_FIELDS.has(field) &&
      isRecord(old) &&
      isRecord(now) &&
      isDeepStrictEqual(Object.keys(old).sort(), Object.keys(now).sort())
    );
  });
}

/** Every file that can matter, or why the package cannot be listed. */
function listFiles(top: string): Set<string> | string {
  const files = new Set<string>();
  const walk = (folder: string): string | undefined => {
    for (const name of readdirSync(join(top, folder)).sort()) {
      const file = folder === "" ? name : `${folder}/${name}`;
      const found = lstatSync(join(top, file));
      if (found.isDirectory()) {
        const problem = walk(file);
        if (problem !== undefined) return problem;
      } else if (!found.isFile()) {
        return `${file} is not a regular file`;
      } else if (!isBesideTheCode(file)) {
        files.add(file);
      }
    }
    return undefined;
  };
  return walk("") ?? files;
}

function isBesideTheCode(file: string): boolean {
  return file === "package.json" || DOCUMENTS.test(file) || file.endsWith(".map");
}

function readManifestFile(directory: string): Manifest | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Manifest {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
