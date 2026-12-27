/**
 * API surface extractor.
 *
 * Loads a package's public entry points with ts-morph and converts their
 * exported declarations into the normalized {@link ApiSurface} model used for
 * compatibility comparison.
 *
 * Which files are read is decided in `entry-points.ts`: every public subpath of
 * the `exports` map is read, the `import` and `require` branches stay separate,
 * a directory entry point (`main: "source"`, as chalk 4 uses) is resolved
 * through its own manifest, and a package that ships no types at all falls back
 * to the matching `@types/*` package.
 *
 * Understood declaration forms: TypeScript declaration files (`.d.ts`) and
 * implementation files (`.ts`), plain JavaScript with JSDoc types, function
 * exports (including `async`, and the first overload of an overloaded name),
 * classes, interfaces (merged across declarations), type aliases (resolved
 * through alias chains), enums, JSDoc `@typedef` types, constants,
 * `export default`, `export =` assignments (including the function merged with
 * a namespace) and `export declare namespace` (flattened to `Namespace.member`).
 *
 * A declaration-only package that exports nothing — `@types/node`'s
 * `index.d.ts` is a list of `/// <reference path>` directives over
 * `declare module "node:fs"` blocks and `declare var process` — would come back
 * empty from the module reader above, and an empty surface reads as "nothing
 * here can break". Such a package is also read through `ambient-surface.ts`,
 * which follows the reference closure and names each declaration after the
 * module or the global scope it belongs to. A package whose entry points are all
 * declaration files is read ambiently too, even when the module reader found
 * exports: a `/// <reference path>` it could not follow is a hole in the
 * surface, and only the ambient read can see it.
 *
 * Signatures are normalized for comparison: types are rendered through the
 * TypeScript checker, alias chains are resolved to their final expression
 * (`type UserRef = UserId` renders `string | number`), and trailing
 * `| undefined` is stripped from optional parameters and properties so
 * TypeScript and JSDoc spellings agree.
 *
 * Nothing is dropped silently. Anything that cannot be turned into a
 * comparable signature is returned in {@link ApiSurface.skipped} with the
 * reason, and the CommonJS `module.exports` object form is reported rather than
 * guessed at. Callers must treat a non-empty `skipped` as "the surface is
 * incomplete" rather than as "no API".
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

import { Node, Project, ts } from "ts-morph";
import type { InterfaceDeclaration, SourceFile } from "ts-morph";

import type {
  ApiExport,
  ApiSurface,
  EntryPointRecord,
  InterfaceSignature,
  ResolvedEntryPoint,
  SkippedExport,
} from "../types.js";

import {
  declaredVersion,
  hasTypeDeclarations,
  planEntryPoints,
  selectEntryPoints,
  selectRuntimeEntryPoints,
  type EntryManifest,
} from "./entry-points.js";
import { findAtTypesPackage } from "./at-types.js";
import { isCommonJsFile, readJavaScriptSurface } from "./js-surface.js";
import { readAmbientSurface } from "./ambient-surface.js";
import { declarationShaped, isDeclarationFile } from "./type-only-package.js";
import {
  collectCommonJsExports,
  collectDefaultExport,
  collectExportAssignment,
  dedupeSkips,
  namespaceExports,
} from "./module-forms.js";
import {
  interfaceSignatureFromDeclarations,
  named,
  toApiExport,
  withExportName,
  type RenderContext,
} from "./signatures.js";

/** Error thrown when a package cannot be located, parsed, or analyzed. */
export class ExtractionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExtractionError";
  }
}

/**
 * Extracts the public API surface of the package rooted at `packagePath`.
 *
 * Every public entry point is read and merged into one surface; the entry
 * points that were read are recorded in {@link ApiSurface.entryPoints} so a
 * reader can tell "no API" from "read the wrong file".
 *
 * @param packagePath - Directory containing the package's `package.json`.
 * @throws {ExtractionError} When the package or any of its entry points is missing.
 */
export async function extractApiSurface(packagePath: string): Promise<ApiSurface> {
  const packageDir = resolve(packagePath);
  if (!existsSync(packageDir)) {
    throw new ExtractionError(`Package directory does not exist: ${packageDir}`);
  }
  const manifest = readManifest(packageDir);
  const packageName = typeof manifest.name === "string" ? manifest.name : basename(packageDir);
  const version = declaredVersion(manifest) ?? "0.0.0";

  const own = selectEntryPoints(packageDir, planEntryPoints(manifest));
  // A package with no declarations of its own is typed by `@types/*` or not at
  // all; its runtime file is then only worth reading for JSDoc types.
  const entries = hasTypeDeclarations(own)
    ? own
    : (atTypesEntryPoints(packageName, version, packageDir) ?? own);
  if (entries.length === 0) {
    throw new ExtractionError(`Could not resolve an entry point for the package in ${packageDir}`);
  }
  const typed = hasTypeDeclarations(entries);
  if (!typed && entries.some((entry) => isCommonJsFile(entry.filePath))) {
    return extractJavaScriptSurface(packageDir);
  }

  const { project, cleanup } = createAnalysisProject(entries.map((entry) => entry.filePath));
  try {
    const checker = project.getTypeChecker().compilerObject;
    const skipped: SkippedExport[] = [];
    const exports: ApiExport[] = [];
    const read = new Set<string>();

    for (const entry of entries) {
      const sourceFile = project.getSourceFile(entry.filePath);
      if (sourceFile === undefined) {
        throw new ExtractionError(`Could not load entry point ${entry.filePath}`);
      }
      const log: RenderContext["log"] = { add: (skip) => skipped.push(skip) };
      const context: RenderContext = { name: entry.subpath, log };
      const collected = collectExports(sourceFile, checker, context);
      for (const api of collected) {
        // Two subpaths may export the same name; keeping both is the only way a
        // change in one of them stays visible in a flat surface.
        const prefixed = withExportName(api, qualifyName(entry.subpath, api.name));
        if (!read.has(prefixed.name)) {
          read.add(prefixed.name);
          exports.push(prefixed);
        }
      }
    }

    if (!typed && exports.length === 0) {
      skipped.push({
        kind: "unreadable-type",
        name: packageName,
        detail: `package ships no type declarations and no matching @types/${packageName} was found`,
      });
    }

    // A package that declares its API ambiently exports nothing the module reader
    // above can see. Reading the reference closure is the difference between a
    // surface that says "this package has no API" and one that says so because
    // nothing could be read — so the ambient read runs whenever the ordinary one
    // came back with nothing, and for a package that ships declarations only.
    // Only declaration files are read: a JavaScript file is not an ambient
    // declaration, and its top-level names belong to the module reader above,
    // not to the package's declared surface.
    // Whatever it could not read stays a gap here too.
    const declarationEntries = entries.filter((entry) => isDeclarationFile(entry.filePath));
    if (declarationEntries.length > 0 && (exports.length === 0 || declarationShaped(entries))) {
      const ambient = readAmbientSurface(
        project,
        declarationEntries.map((entry) => entry.filePath),
        checker,
        packageDir,
      );
      for (const api of ambient.exports) {
        if (read.has(api.name)) {
          continue;
        }
        read.add(api.name);
        exports.push(api);
      }
      skipped.push(...ambient.skipped);
    }

    skipped.sort((a, b) => a.name.localeCompare(b.name) || a.kind.localeCompare(b.kind));
    return {
      packageName,
      version,
      exports,
      entryPoints: toEntryPointRecords(entries),
      skipped: dedupeSkips(skipped),
      basis: !typed
        ? "jsdoc"
        : entries.some((entry) => entry.source === "at-types")
          ? "at-types"
          : "declarations",
    };
  } finally {
    cleanup();
  }
}

/**
 * Extracts the API from the package's JavaScript, whatever types it ships.
 *
 * @param packagePath - Directory containing the package's `package.json`.
 */
export function extractJavaScriptSurface(packagePath: string): ApiSurface {
  const packageDir = resolve(packagePath);
  const manifest = readManifest(packageDir);
  const packageName = typeof manifest.name === "string" ? manifest.name : basename(packageDir);
  const entries = selectRuntimeEntryPoints(packageDir, manifest);
  const { exports, skipped: gaps } = readJavaScriptSurface(entries);
  const skipped = [...gaps].sort((a, b) => a.name.localeCompare(b.name));
  return {
    packageName,
    version: declaredVersion(manifest) ?? "0.0.0",
    exports,
    entryPoints: toEntryPointRecords(entries),
    skipped: dedupeSkips(skipped),
    basis: "javascript",
  };
}

/**
 * Prefixes an export name with its subpath, so two subpaths exporting the same
 * name do not shadow each other in the flat surface.
 *
 * The root entry point keeps its names: it *is* the package, and `greet` is
 * what every consumer writes.
 */
function qualifyName(subpath: string, name: string): string {
  return subpath === "." ? name : `${subpath}:${name}`;
}

/** Records the entry points that were read, without the resolved file handles. */
function toEntryPointRecords(entries: readonly ResolvedEntryPoint[]): EntryPointRecord[] {
  return entries.map((entry) => ({
    subpath: entry.subpath,
    condition: entry.condition,
    source: entry.source,
    path: entry.relativePath,
  }));
}

/**
 * Reads a package's entry points from its `@types/*` package, if there is one.
 *
 * Only used for a package that ships no declarations itself. The `@types`
 * package is a *different artifact*, so its entry points are recorded with
 * `source: "at-types"` rather than passed off as the package's own.
 */
function atTypesEntryPoints(
  packageName: string,
  version: string | undefined,
  packageDir: string,
): ResolvedEntryPoint[] | undefined {
  const typesDir = findAtTypesPackage(packageName, version, [packageDir]);
  if (typesDir === undefined) {
    return undefined;
  }
  const manifest = readManifest(typesDir);
  const entries = selectEntryPoints(typesDir, planEntryPoints(manifest));
  if (entries.length === 0) {
    return undefined;
  }
  return entries.map((entry) => ({ ...entry, source: "at-types" as const }));
}

function readManifest(packageDir: string): EntryManifest {
  const manifestPath = join(packageDir, "package.json");
  if (!existsSync(manifestPath)) {
    throw new ExtractionError(`No package.json found in ${packageDir}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new ExtractionError(`Could not parse ${manifestPath}: ${String(error)}`);
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new ExtractionError(`package.json in ${packageDir} is not a JSON object`);
  }
  return parsed as EntryManifest;
}

/**
 * Creates a ts-morph project for the package's entry points.
 *
 * JSDoc types in plain JavaScript files are only resolved by the TypeScript
 * checker when `checkJs` is enabled, and ts-morph ignores compiler options
 * passed as project settings — they must go through a real tsconfig file.
 * The tsconfig lives in a temporary directory so the analysis never writes to
 * or resolves through the package under analysis.
 *
 * @param entryPaths Absolute paths of every file the surface is read from.
 */
function createAnalysisProject(entryPaths: readonly string[]): {
  project: Project;
  cleanup: () => void;
} {
  const tempDir = mkdtempSync(join(tmpdir(), "flama-extract-"));
  const tsconfigPath = join(tempDir, "tsconfig.json");
  writeFileSync(
    tsconfigPath,
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          allowJs: true,
          checkJs: true,
          noEmit: true,
          skipLibCheck: true,
        },
        files: [...entryPaths],
      },
      null,
      2,
    ),
    "utf8",
  );
  const project = new Project({ tsConfigFilePath: tsconfigPath });
  return {
    project,
    cleanup: () => {
      rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

/**
 * Reads every export of one entry point file.
 *
 * The module forms that carry an API without ESM export statements
 * (`export =`, `export default`, namespaces) are handled in `module-forms.ts`
 * with the very same signature builders as ordinary exports, so an `export =`
 * function and an `export function` are recognized as the same API.
 */
function collectExports(
  sourceFile: SourceFile,
  checker: ts.TypeChecker,
  context: RenderContext,
): ApiExport[] {
  const result: ApiExport[] = [];
  /** Names already emitted, so an overloaded name contributes one entry. */
  const seen = new Set<string>();
  const push = (api: ApiExport): void => {
    if (seen.has(api.name)) {
      return;
    }
    seen.add(api.name);
    result.push(api);
  };

  const assignment = collectExportAssignment(sourceFile, checker, context);
  if (assignment !== undefined) {
    for (const api of assignment) {
      push(api);
    }
    if (assignment.length === 0) {
      context.log.add({
        kind: "unsupported-declaration",
        name: "<module>",
        declaration: exportAssignmentExpression(sourceFile),
      });
    }
    // `export = X` *is* the module's export shape: nothing else in the file is
    // public, and reporting both would double every name.
    return result;
  }

  for (const skip of collectCommonJsExports(sourceFile)) {
    context.log.add(skip);
  }

  const defaultExport = collectDefaultExport(sourceFile, checker, context);
  if (defaultExport !== undefined) {
    push(defaultExport);
  }

  /** Interface name -> merged declarations, recorded at first occurrence. */
  const interfaceGroups: Array<{ index: number; declarations: InterfaceDeclaration[] }> = [];
  const interfaceIndexByName = new Map<string, number>();

  for (const [name, declarations] of sourceFile.getExportedDeclarations()) {
    if (name === "default") {
      // Handled above, under the name it is exported under.
      continue;
    }
    for (const declaration of declarations) {
      if (Node.isModuleDeclaration(declaration)) {
        for (const api of namespaceExports(declaration, name, checker, named(context, name))) {
          push(api);
        }
        continue;
      }
      if (Node.isInterfaceDeclaration(declaration)) {
        const existingIndex = interfaceIndexByName.get(name);
        if (existingIndex === undefined) {
          interfaceIndexByName.set(name, result.length);
          interfaceGroups.push({ index: result.length, declarations: [declaration] });
          seen.add(name);
          // Placeholder keeps declaration order stable until merge time.
          const placeholder: InterfaceSignature = {
            kind: "type",
            declaration: "interface",
            name,
            members: [],
            extends: [],
          };
          result.push(placeholder);
        } else {
          interfaceGroups[existingIndex]?.declarations.push(declaration);
        }
        continue;
      }
      const api = toApiExport(declaration, name, checker, named(context, name));
      if (api === undefined) {
        context.log.add({
          kind: "unsupported-declaration",
          name,
          declaration: declaration?.getKindName() ?? "unknown",
        });
        continue;
      }
      push(withExportName(api, name));
    }
  }

  for (const group of interfaceGroups) {
    const [first] = group.declarations;
    if (first === undefined) {
      continue;
    }
    result[group.index] = interfaceSignatureFromDeclarations(
      first.getName(),
      group.declarations,
      checker,
      {
        name: first.getName(),
        log: context.log,
      },
    );
  }
  return result;
}

/** Names the expression of an `export =` that is not a declared symbol. */
function exportAssignmentExpression(sourceFile: SourceFile): string {
  for (const statement of sourceFile.getStatements()) {
    if (Node.isExportAssignment(statement) && statement.isExportEquals()) {
      return statement.getExpression().getKindName();
    }
  }
  return "ExportAssignment";
}
