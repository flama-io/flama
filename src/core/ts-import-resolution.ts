/**
 * Resolving an import specifier against an app's TypeScript project.
 *
 * One function answers the question every check keeps asking: does this import
 * point at a file of this app, or at a package? The app's own `paths` shortcuts
 * are tried before the package reading, which is what keeps `@/orders` a file
 * of this app rather than a package called `@/orders` — and a bare specifier
 * that no `paths` entry covers and that could not be a package name comes back
 * `unresolved` instead of pretending to be a package.
 *
 * Everything here is file-system lookups over the app's own config. Nothing is
 * imported, `node_modules` is not searched, and so an `own-file` answer is a
 * claim about this app's sources, which is the only claim worth making.
 */

import { isBuiltin } from "node:module";
import { statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import type { TsProject, TsPathMapping } from "./ts-project.js";
import { toAppPath } from "./ts-config-read.js";
import { languageOf } from "./ts-project.js";

/** A `.d.ts` is a declaration file, not a file the app writes code in. */
const DECLARATION_SUFFIX = ".d.ts";

/** Extension order TypeScript itself tries, then the JavaScript ones. */
const RESOLVE_EXTENSIONS: readonly string[] = [".ts", ".tsx", DECLARATION_SUFFIX, ".mts", ".cts"];
const RESOLVE_JS_EXTENSIONS: readonly string[] = [".js", ".jsx", ".mjs", ".cjs"];

/**
 * The emitted extensions a specifier may be written with.
 *
 * A TypeScript app under `moduleResolution: NodeNext` writes the file it is
 * going to *emit*, so `import { order } from "../src/app.js"` in a test is how
 * the app reaches `src/app.ts`. Reading the specifier literally looks for a
 * file that will never exist and reports a use as unresolvable.
 */
const EMITTED_EXTENSIONS = new Set([".js", ".jsx", ".mjs", ".cjs"]);

/** Where an import specifier ends up. */
export type ImportResolution =
  | {
      readonly kind: "own-file";
      readonly specifier: string;
      /** App-relative path, `/` separators. */
      readonly file: string;
      readonly absolutePath: string;
    }
  | {
      readonly kind: "package";
      readonly specifier: string;
      /** The npm package name, scoped names included: `@scope/pkg`. */
      readonly name: string;
      /** `.` for the package itself, `./deep` for a subpath. */
      readonly subpath: string;
    }
  | { readonly kind: "builtin"; readonly specifier: string; readonly name: string }
  | { readonly kind: "unresolved"; readonly specifier: string; readonly reason: string };

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Extension candidates for a specifier with no extension: the file, then `index`. */
function candidatesOf(base: string, allowJs: boolean): readonly string[] {
  const extensions = allowJs
    ? [...RESOLVE_EXTENSIONS, ...RESOLVE_JS_EXTENSIONS]
    : RESOLVE_EXTENSIONS;
  return [
    ...extensions.map((extension) => `${base}${extension}`),
    ...extensions.map((extension) => join(base, `index${extension}`)),
  ];
}

/** The first candidate that is a source file the app would compile, or `undefined`. */
function firstExistingFile(candidates: readonly string[], allowJs: boolean): string | undefined {
  for (const candidate of candidates) {
    if (!isFile(candidate)) continue;
    const language = languageOf(candidate);
    if (language === undefined) continue;
    if (language === "javascript" && !allowJs) continue;
    return candidate;
  }
  return undefined;
}

/**
 * The files TypeScript would read for a specifier written with an emitted
 * extension: the same name with a source extension instead.
 *
 * Only for a specifier whose extension is one the compiler emits, and only
 * after the file as written has been looked for, so a project with `allowJs`
 * still reads the `.js` file when there is one.
 */
function emittedExtensionCandidates(base: string): readonly string[] {
  const dot = base.lastIndexOf(".");
  const separator = Math.max(base.lastIndexOf("/"), base.lastIndexOf("\\"));
  const extension = base.slice(dot + 1);
  if (dot <= separator || !EMITTED_EXTENSIONS.has(`.${extension}`)) return [];
  const without = base.slice(0, dot);
  return RESOLVE_EXTENSIONS.map((candidate) => `${without}${candidate}`);
}

/**
 * The npm package name and subpath a bare specifier reaches.
 *
 * `undefined` for something that cannot be a package name at all — a scope with
 * no name after it, like the `@/orders` of a `paths` shortcut nobody mapped.
 */
function packageOf(specifier: string): { name: string; subpath: string } | undefined {
  const segments = specifier.split("/");
  if (specifier.startsWith("@")) {
    const [scope, name, ...rest] = segments;
    if (scope === undefined || name === undefined || scope.length < 2 || name === "")
      return undefined;
    return { name: `${scope}/${name}`, subpath: subpathOf(rest) };
  }
  const [name, ...rest] = segments;
  if (name === undefined || name === "") return undefined;
  return { name, subpath: subpathOf(rest) };
}

function subpathOf(rest: readonly string[]): string {
  return rest.length === 0 ? "." : `./${rest.join("/")}`;
}

/** Turns `@/orders` into the absolute paths one `paths` entry offers for it. */
function pathCandidates(mapping: TsPathMapping, specifier: string): readonly string[] {
  const star = mapping.pattern.indexOf("*");
  if (star === -1) return mapping.pattern === specifier ? mapping.targets : [];
  const prefix = mapping.pattern.slice(0, star);
  const suffix = mapping.pattern.slice(star + 1);
  if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) return [];
  const matched = specifier.slice(prefix.length, specifier.length - suffix.length);
  return mapping.targets.map((target) => target.replace(/\*/gu, matched));
}

/** The resolution of a file the resolver found, when it is this app's own. */
function ownFileOf(project: TsProject, specifier: string, absolutePath: string): ImportResolution {
  const file = toAppPath(project.root, absolutePath);
  if (file === "" || file.startsWith("..")) {
    return {
      kind: "unresolved",
      specifier,
      reason: `${absolutePath} is outside the app root, so it is not one of this app's own files`,
    };
  }
  return { kind: "own-file", specifier, file, absolutePath };
}

/** The relative branch: a path written from some file inside the app. */
function resolveRelative(
  project: TsProject,
  specifier: string,
  from: string | undefined,
  allowJs: boolean,
): ImportResolution {
  // `from` is app-relative, as every file in a report is.
  const fromFile =
    from === undefined ? join(project.root, "index.ts") : resolve(project.root, from);
  const base = resolve(dirname(fromFile), specifier);
  // The specifier used as written, then the source files it names when it was
  // written with an emitted extension (`../src/app.js` for `src/app.ts`), then
  // the extension and `index` candidates.
  // All of them go through the same rule, so a `.js` file is not offered from a
  // relative import when `allowJs` is off while it is from a `paths` target.
  const found = firstExistingFile(
    [base, ...emittedExtensionCandidates(base), ...candidatesOf(base, allowJs)],
    allowJs,
  );
  if (found === undefined) {
    return {
      kind: "unresolved",
      specifier,
      reason: `no TypeScript or JavaScript file matches ${specifier} from ${toAppPath(project.root, fromFile)}`,
    };
  }
  return ownFileOf(project, specifier, found);
}

/** Where `specifier`, written in `from`, points. */
export function resolveImport(
  project: TsProject,
  specifier: string,
  from?: string,
): ImportResolution {
  if (specifier.startsWith("node:")) return { kind: "builtin", specifier, name: specifier };
  if (isBuiltin(specifier)) return { kind: "builtin", specifier, name: specifier };
  if (specifier.startsWith("#")) {
    return {
      kind: "unresolved",
      specifier,
      reason:
        "a package.json `imports` shortcut, which this loader does not read: it lives in the manifest, not in a source file",
    };
  }

  const allowJs = project.compilerOptions.allowJs;
  if (specifier.startsWith(".") || specifier.startsWith("/")) {
    return resolveRelative(project, specifier, from, allowJs);
  }

  for (const mapping of project.compilerOptions.paths) {
    for (const target of pathCandidates(mapping, specifier)) {
      const found = firstExistingFile(
        [target, ...emittedExtensionCandidates(target), ...candidatesOf(target, allowJs)],
        allowJs,
      );
      if (found === undefined) continue;
      const own = ownFileOf(project, specifier, found);
      if (own.kind === "own-file") return own;
    }
  }

  const pack = packageOf(specifier);
  if (pack === undefined) {
    return {
      kind: "unresolved",
      specifier,
      reason:
        "it is neither a relative path nor a package name, and no `paths` entry maps it to a file of this app",
    };
  }
  return { kind: "package", specifier, name: pack.name, subpath: pack.subpath };
}
