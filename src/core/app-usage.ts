/**
 * How the app imports a package.
 *
 * The lockfile says which versions changed; only the app's own sources say
 * whether the change reaches it. This module answers two questions with the
 * evidence a reader can follow up on:
 *
 * - where does the app import this package (`file:line` for every import);
 * - which exports does it take (`default`, named, whole-module, type-only).
 *
 * Every import form that can reach a package is read: static `import`
 * declarations, `export ... from` re-exports (including `export * from`, which
 * forwards the whole module), `require()` calls, and dynamic `import()` calls
 * with a literal specifier. `import type` counts as usage too: a type the app
 * names is a name the upgrade has to keep.
 *
 * The scan reports what it could *not* see as loudly as what it did. A dynamic
 * `import(someVariable)` may or may not be this package, a file that will not
 * parse was skipped, and a tree too large to read was not read at all; any of
 * those makes {@link UsageScan.status} `undetermined`, and the caller must not
 * turn that into "the app does not use it".
 *
 * Only files are read and parsed. Nothing in the app is executed, and no module
 * resolution is attempted: an import of `left-pad/deep` is recorded as the
 * subpath `./deep`, which is exactly what the `exports` map is compared
 * against.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

import { type SourceFile, Node, Project, SyntaxKind } from "ts-morph";

/** Files this scanner reads. */
export const SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]);

/** Directories never worth walking: dependencies, build output, tooling. */
const SKIPPED_DIRECTORIES = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".nuxt",
  "vendor",
  ".cache",
]);

/** Largest source file read, in bytes. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;

/**
 * Above this many source files the scan stops and reports `undetermined`.
 *
 * Reading a very large repository would make `flama check` a build; a scan
 * that quietly covered half the tree would be worse than one that says so.
 */
export const MAX_SOURCE_FILES = 4000;

/** One import of the changed package. */
export interface UsageImport {
  /** Path relative to the app root, with `/` separators. */
  readonly file: string;
  /** 1-based line the import sits on. */
  readonly line: number;
  /** Specifier exactly as written. */
  readonly specifier: string;
  /** Subpath the app reaches: `.` for the package itself, `./deep` otherwise. */
  readonly subpath: string;
  readonly form: "static-import" | "re-export" | "require" | "dynamic-import";
  /** The module system the *importing* file uses. */
  readonly importerForm: "esm" | "cjs";
  /** True for `import type` / `export type`, which is compile-time only. */
  readonly typeOnly: boolean;
  /** True when the default binding is taken, or a `require()`/`import()` call takes everything. */
  readonly usesDefault: boolean;
  /** True for `import * as ns`. */
  readonly usesWholeModule: boolean;
  /** Named bindings, in source order; empty when none are named. */
  readonly named: readonly string[];
}

/** The result of scanning one app. */
export interface UsageScan {
  /** `determined` only when every import of the package was seen. */
  readonly status: "determined" | "undetermined";
  readonly imports: readonly UsageImport[];
  /** How many source files were read. */
  readonly filesRead: number;
  /** Why the scan is undetermined, one entry per cause. */
  readonly reasons: readonly string[];
  /**
   * What the scan could not follow, once a search of every project file showed
   * that nothing there names the package. The scan is `determined` then.
   */
  readonly blindSpots?: readonly string[];
}

/** Options for {@link scanAppUsage}. */
export interface UsageScanOptions {
  /** App root to scan. */
  readonly root: string;
  /** Package name the app imports. */
  readonly packageName: string;
  /**
   * Additional names the app imports this package under (`npm alias` installs
   * a package as another name).
   */
  readonly aliases?: readonly string[];
}

/** One package name and the subpath it resolves to. */
interface SpecifierMatch {
  readonly name: string;
  readonly subpath: string;
}

/** Source files under a directory, in stable order. */
export function collectSourceFiles(root: string): { files: readonly string[]; truncated: boolean } {
  const files: string[] = [];
  let truncated = false;
  const walk = (directory: string): void => {
    if (truncated) {
      return;
    }
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (truncated) {
        return;
      }
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith(".") && !SKIPPED_DIRECTORIES.has(entry.name)) {
          walk(path);
        }
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      const extension = path.slice(path.lastIndexOf("."));
      if (!SOURCE_EXTENSIONS.has(extension)) {
        continue;
      }
      try {
        if (statSync(path).size > MAX_FILE_BYTES) {
          truncated = true;
          return;
        }
      } catch {
        continue;
      }
      files.push(path);
      if (files.length >= MAX_SOURCE_FILES) {
        truncated = true;
        return;
      }
    }
  };
  walk(root);
  files.sort();
  return { files, truncated };
}

/** The name and subpath `specifier` reaches for one of `names`, if either. */
function matchSpecifier(specifier: string, names: ReadonlySet<string>): SpecifierMatch | undefined {
  for (const name of names) {
    if (specifier === name) {
      return { name, subpath: "." };
    }
    if (specifier.startsWith(`${name}/`)) {
      return { name, subpath: `./${specifier.slice(name.length + 1)}` };
    }
  }
  return undefined;
}

/** Whether a file is loaded as CommonJS by its extension alone.
 *
 * Node's own rule: `.ts` (and `.js`) follow the nearest `package.json`'s `type`
 * field, and a manifest without one means CommonJS. That makes this a guess
 * about the *bundler's* resolution rather than Node's, so an app with no `type`
 * field whose bundler resolves ESM would be reported as importing the CJS form.
 * The typecheck run in `check-app-usage.ts` is the backstop: it compiles what
 * the app really writes and reports the new errors, which is where a wrong
 * guess here would otherwise survive.
 */
export function importerFormOf(
  file: string,
  packageType: "module" | "commonjs" | "unspecified",
): "esm" | "cjs" {
  if (file.endsWith(".cjs")) {
    return "cjs";
  }
  if (file.endsWith(".mjs")) {
    return "esm";
  }
  return packageType === "module" ? "esm" : "cjs";
}

/**
 * The `type` field of the `package.json` that governs a directory.
 *
 * Node applies the *nearest* `package.json` walking up the tree, so a
 * `package.json` at the app root governs every file under it. Reading only the
 * file's own directory would classify every `src/*.ts` file as CommonJS in a
 * standard layout — which would then turn an ESM-only upgrade into a reported
 * breakage the app does not have.
 */
function createPackageTypeReader(): (directory: string) => "module" | "commonjs" | "unspecified" {
  const cache = new Map<string, "module" | "commonjs" | "unspecified">();
  function typeOf(directory: string): "module" | "commonjs" | "unspecified" {
    let type: "module" | "commonjs" | "unspecified" = "unspecified";
    try {
      const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as {
        type?: unknown;
      };
      if (manifest.type === "module" || manifest.type === "commonjs") {
        type = manifest.type;
      }
    } catch {
      // No readable manifest here.
    }
    return type;
  }
  const resolve = (directory: string): "module" | "commonjs" | "unspecified" => {
    const cached = cache.get(directory);
    if (cached !== undefined) {
      return cached;
    }
    let resolved = typeOf(directory);
    const parent = dirname(directory);
    if (resolved === "unspecified" && parent !== directory) {
      // The walk stops at the first manifest found (or the filesystem root).
      resolved = resolve(parent);
    }
    cache.set(directory, resolved);
    return resolved;
  };
  return resolve;
}

/** One reader for every scan, so a manifest is read once, not once per file. */
const PACKAGE_TYPES = createPackageTypeReader();

/**
 * The module system `file`'s directory tree resolves to.
 *
 * `file` is an absolute path; the answer is the `type` of the nearest
 * `package.json`, which is the question {@link importerFormOf} then answers.
 */
export function packageTypeOf(file: string): "module" | "commonjs" | "unspecified" {
  return PACKAGE_TYPES(dirname(file));
}

/** Reads the module specifier of a declaration, tolerating a non-literal one. */
function specifierOf(node: { getModuleSpecifierValue(): string | undefined }): string | undefined {
  try {
    return node.getModuleSpecifierValue();
  } catch {
    return undefined;
  }
}

/** One import as the app writes it, before anyone asks which package it is. */
type AnyImport = Omit<UsageImport, "subpath">;

/** An import whose specifier is built while the app runs. */
interface ComputedImport {
  readonly file: string;
  readonly line: number;
  readonly kind: string;
}

/** Every import of an app's own files. Reading them is the slow part of a scan. */
export interface AppImports {
  readonly imports: readonly AnyImport[];
  readonly computed: readonly ComputedImport[];
  readonly unreadable: readonly string[];
  readonly filesRead: number;
  readonly truncated: boolean;
}

/** Collects every import in one parsed file, whichever package it names. */
function readImports(
  sourceFile: SourceFile,
  root: string,
  packageType: "module" | "commonjs" | "unspecified",
): Pick<AppImports, "imports" | "computed"> {
  const imports: AnyImport[] = [];
  const computed: ComputedImport[] = [];
  const file = relative(root, sourceFile.getFilePath()).split(sep).join("/");
  const importerForm = importerFormOf(sourceFile.getFilePath(), packageType);
  const lineOf = (node: Node): number => sourceFile.getLineAndColumnAtPos(node.getStart()).line;

  for (const declaration of sourceFile.getImportDeclarations()) {
    const specifier = specifierOf(declaration);
    if (specifier === undefined) {
      continue;
    }
    imports.push({
      file,
      line: lineOf(declaration),
      specifier,
      form: "static-import",
      importerForm,
      typeOnly: declaration.isTypeOnly(),
      usesDefault: declaration.getDefaultImport() !== undefined,
      usesWholeModule: declaration.getNamespaceImport() !== undefined,
      named: declaration.getNamedImports().map((binding) => binding.getName()),
    });
  }

  for (const declaration of sourceFile.getExportDeclarations()) {
    const specifier = specifierOf(declaration);
    if (specifier === undefined) {
      continue;
    }
    const named = declaration.getNamedExports();
    imports.push({
      file,
      line: lineOf(declaration),
      specifier,
      form: "re-export",
      importerForm,
      typeOnly: declaration.isTypeOnly(),
      usesDefault: false,
      // `export * from "widget"` (and `export * as ns from`) names no bindings,
      // but it forwards *every* export, including ones the app never writes the
      // name of. Counting that as "no named exports" would grade a removed
      // export as provably unused.
      usesWholeModule: !declaration.hasNamedExports(),
      named: named.map((entry) => entry.getName()),
    });
  }

  for (const call of sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const expression = call.getExpression();
    const argument = call.getArguments()[0];
    if (argument === undefined) {
      continue;
    }
    const isRequire =
      expression.getKind() === SyntaxKind.Identifier && expression.getText() === "require";
    const isDynamicImport = expression.getKind() === SyntaxKind.ImportKeyword;
    if (!isRequire && !isDynamicImport) {
      continue;
    }
    const kind = isRequire ? "require" : "dynamic import";
    const literal =
      argument.asKind(SyntaxKind.StringLiteral) ??
      argument.asKind(SyntaxKind.NoSubstitutionTemplateLiteral);
    if (literal === undefined) {
      // A specifier built at runtime may be this package, and nothing in the
      // file says whether it is. That is an unknown, not a clean bill.
      computed.push({ file, line: lineOf(call), kind });
      continue;
    }
    const specifier = literal.getLiteralText();
    imports.push({
      file,
      line: lineOf(call),
      specifier,
      form: isRequire ? "require" : "dynamic-import",
      importerForm: isRequire ? "cjs" : "esm",
      typeOnly: false,
      usesDefault: true,
      usesWholeModule: true,
      named: [],
    });
  }

  return { imports, computed };
}

/** Reads every import of the app at `root`, for any number of {@link scanAppUsage} calls. */
export function readAppImports(root: string): AppImports {
  const { files, truncated } = collectSourceFiles(root);
  const imports: AnyImport[] = [];
  const computed: ComputedImport[] = [];
  const unreadable: string[] = [];
  const packageTypeOf = createPackageTypeReader();
  const project = new Project();
  for (const file of files) {
    let sourceFile: SourceFile;
    try {
      sourceFile = project.addSourceFileAtPath(file);
    } catch {
      unreadable.push(relative(root, file).split(sep).join("/"));
      continue;
    }
    const found = readImports(sourceFile, root, packageTypeOf(dirname(file)));
    imports.push(...found.imports);
    computed.push(...found.computed);
  }
  return { imports, computed, unreadable, filesRead: files.length, truncated };
}

/**
 * Scans the app for imports of `packageName`.
 *
 * @param options - App root, package name and any aliases it is installed as.
 * @param read - The app's imports, when the caller already has them.
 * @returns Every import found, and why the scan cannot claim to have seen them all.
 */
export async function scanAppUsage(
  options: UsageScanOptions,
  read: AppImports = readAppImports(options.root),
): Promise<UsageScan> {
  const names = new Set([options.packageName, ...(options.aliases ?? [])]);
  const reasons = [
    ...(read.truncated
      ? [
          `the app has ${String(MAX_SOURCE_FILES)} or more source files, or one larger than ${String(MAX_FILE_BYTES)} bytes; the scan stopped before covering the tree`,
        ]
      : []),
    ...read.unreadable.map((file) => `${file}: the file could not be parsed and was skipped`),
    ...read.computed.map(
      ({ file, line, kind }) =>
        `${file}:${String(line)}: a ${kind} with a computed specifier; the app may load ${[...names].join(", ")} at runtime`,
    ),
  ];
  const imports = read.imports.flatMap((found): UsageImport[] => {
    const match = matchSpecifier(found.specifier, names);
    return match === undefined ? [] : [{ ...found, subpath: match.subpath }];
  });
  return {
    status: reasons.length === 0 ? "determined" : "undetermined",
    imports,
    filesRead: read.filesRead,
    reasons,
  };
}
