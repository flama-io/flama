/**
 * What one file of a TypeScript app says about one module specifier.
 *
 * This is the reading half of the app-usage scan. Every import form a
 * TypeScript file can write — named, default, namespace and renamed imports,
 * `import type`, `import x = require(...)`, `require()`, dynamic `import()`,
 * `export ... from` re-exports — comes back in one shape, with the line the
 * file writes it on, and each specifier is then resolved through the app's own
 * `tsconfig.json` (`ts-project.ts`) into one of three answers: a use of the
 * package ready to report, an edge to another app file that may forward the
 * package, or something that could not be read at all.
 *
 * Following an edge through a chain of the app's own re-exports is the next
 * half's job, and lives in `ts-reexport-chain.ts`.
 */

import {
  Node,
  SyntaxKind,
  type ExportSpecifier,
  type ImportSpecifier,
  type SourceFile,
} from "ts-morph";

import { importerFormOf, packageTypeOf, type UsageImport } from "./app-usage.js";
import { resolveImport, type ImportResolution, type TsProject } from "./ts-project.js";

/**
 * Extensions that name an asset rather than code.
 *
 * `import "./styles.css"` cannot reach a function, so it is the one unresolved
 * specifier that is *proved* not to be a use of the package, and leaving it out
 * keeps a front-end app's build-time imports from turning every scan
 * `undetermined`. Everything else that resolves nowhere — an unmapped `@/lib`
 * over a stale `paths` entry, a relative path out of the tree — stays a reason
 * (`ts-app-usage.test.ts` pins both sides).
 */
const ASSET_EXTENSIONS = new Set([
  "css",
  "scss",
  "sass",
  "less",
  "styl",
  "svg",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "avif",
  "ico",
  "json",
  "wasm",
  "woff",
  "woff2",
  "ttf",
  "eot",
  "mp3",
  "mp4",
  "webm",
]);

/**
 * True when a specifier ends in an extension that names an asset, not code.
 *
 * Such an import is a use of the app and never of a package, so a reachability
 * walk has to let it pass without counting it as a broken import.
 */
export function isAssetSpecifier(specifier: string): boolean {
  const dot = specifier.lastIndexOf(".");
  const slash = specifier.lastIndexOf("/");
  return dot > slash + 1 && ASSET_EXTENSIONS.has(specifier.slice(dot + 1).toLowerCase());
}

/**
 * One `import {a as b}` binding, in the direction it points.
 *
 * The two names answer different questions: `imported` is what the upgrade has
 * to keep exporting, `alias` is what a consumer of the importing file writes
 * and what the next hop looks up.
 */
export interface Binding {
  readonly imported: string;
  readonly alias: string;
}

/** One import of some specifier, before it is known to be the package. */
export interface RawImport {
  readonly line: number;
  readonly specifier: string;
  readonly form: UsageImport["form"];
  readonly importerForm: "esm" | "cjs";
  readonly typeOnly: boolean;
  readonly usesDefault: boolean;
  readonly usesWholeModule: boolean;
  readonly bindings: readonly Binding[];
}

/** An import of the app's own files, which may forward the package. */
export interface OwnEdge {
  readonly line: number;
  readonly specifier: string;
  /** The app source file the specifier resolved to. */
  readonly target: string;
  readonly form: UsageImport["form"];
  readonly importerForm: "esm" | "cjs";
  readonly typeOnly: boolean;
  readonly usesWholeModule: boolean;
  readonly bindings: readonly Binding[];
}

/**
 * What this file forwards out of the package.
 *
 * `name` is what a consumer of this file writes; `names` are the names the
 * package exports behind it, so `export { trim as cut } from "widget"` is
 * `name: "cut"`, `names: ["trim"]`.
 *
 * An empty `names` is `export * from`, which forwards every name the package
 * exports and none of them by name.
 */
export interface Delivery {
  readonly name: string;
  readonly subpath: string;
  readonly names: readonly string[];
}

/** A specifier that resolved to nothing the scan can read. */
export interface Unresolved {
  readonly line: number;
  readonly specifier: string;
  readonly reason: string;
}

/** Everything one source file says about the package. */
export interface FileFacts {
  /** Imports of the package itself, ready to report. */
  readonly direct: UsageImport[];
  /** Imports of the app's own files. */
  readonly edges: OwnEdge[];
  /** `export ... from "<package>"`, in this file. */
  readonly forwarded: readonly Delivery[];
  /** `export {x} from "<own file>"`, in this file. */
  readonly ownForwards: readonly { readonly alias: string; readonly target: string }[];
  /** Targets of `export * from "<own file>"`, in this file. */
  readonly starTargets: readonly string[];
  /**
   * Subpaths of the package a file forwards wholesale with `export * from`.
   *
   * They are kept apart from `starTargets` because there is no file of ours to
   * read their exports from: what the package exports is what they forward.
   */
  readonly packageStars: readonly string[];
  /** Lines where the module specifier was not a string literal. */
  readonly computed: readonly number[];
  /** Specifiers that resolved to no file and to no package. */
  readonly unresolved: readonly Unresolved[];
}

/** Normalizes a resolved subpath the way `exports` is written. */
export function subpathOf(subpath: string): string {
  return subpath === "." ? "." : `./${subpath.replace(/^\.?\//, "")}`;
}

/** The line `node` starts on. */
function lineOf(sourceFile: SourceFile, node: { getStart(): number }): number {
  return sourceFile.getLineAndColumnAtPos(node.getStart()).line;
}

/**
 * The name in the imported module and the name the importing file writes.
 *
 * `export { trim as cut } from "widget"` forwards the package's `trim` as
 * `cut`, so the two names are different questions and TypeScript keeps the
 * renamed-away name in `propertyName`.
 */
function bindingOf(element: ImportSpecifier | ExportSpecifier): Binding {
  const imported = element.compilerNode.propertyName ?? element.compilerNode.name;
  return { imported: imported.getText(), alias: element.compilerNode.name.getText() };
}

/** The text of a string literal, or `undefined` for anything computed. */
function literalText(
  node: { getKind(): SyntaxKind; getText(): string } | undefined,
): string | undefined {
  if (node === undefined) {
    return undefined;
  }
  const kind = node.getKind();
  if (kind !== SyntaxKind.StringLiteral && kind !== SyntaxKind.NoSubstitutionTemplateLiteral) {
    return undefined;
  }
  return node.getText().slice(1, -1);
}

/**
 * Reads every import one file writes, with its bindings.
 *
 * Import declarations, `export ... from`, `import x = require(...)`, `require()`
 * calls, dynamic `import()` and type-position `import("...")` all come back in
 * the same shape, so the caller resolves the specifier once and decides what the
 * answer means.
 */
export function readImports(
  sourceFile: SourceFile,
  packageType: "module" | "commonjs" | "unspecified",
): {
  imports: RawImport[];
  computed: number[];
} {
  const imports: RawImport[] = [];
  const computed: number[] = [];
  const file = sourceFile.getFilePath();
  const form = (): "esm" | "cjs" => importerFormOf(file, packageType);

  for (const declaration of sourceFile.getImportDeclarations()) {
    const specifier = declaration.getModuleSpecifierValue();
    const bindings: Binding[] = [];
    const defaultImport = declaration.getDefaultImport();
    if (defaultImport !== undefined) {
      bindings.push({ imported: "default", alias: defaultImport.getText() });
    }
    for (const element of declaration.getNamedImports()) {
      // `import { trim as cut } from "widget"` takes the package's `trim`, and
      // the name it is bound to is the app's own business.
      bindings.push(bindingOf(element));
    }
    imports.push({
      line: lineOf(sourceFile, declaration),
      specifier,
      form: "static-import",
      importerForm: form(),
      typeOnly: declaration.isTypeOnly(),
      usesDefault: defaultImport !== undefined,
      usesWholeModule: declaration.getNamespaceImport() !== undefined,
      bindings,
    });
  }

  for (const declaration of sourceFile.getExportDeclarations()) {
    const specifier = declaration.getModuleSpecifierValue();
    if (specifier === undefined) {
      continue;
    }
    const named = declaration.getNamedExports();
    const bindings = named.map((element) => bindingOf(element));
    imports.push({
      line: lineOf(sourceFile, declaration),
      specifier,
      form: "re-export",
      importerForm: form(),
      typeOnly: declaration.isTypeOnly(),
      usesDefault: false,
      // `export * from "widget"` forwards every export, including names the app
      // never writes; "no named bindings" must not read as "uses nothing".
      usesWholeModule: named.length === 0 || bindings.some((binding) => binding.imported === "*"),
      bindings,
    });
  }

  for (const declaration of sourceFile.getDescendantsOfKind(SyntaxKind.ImportEqualsDeclaration)) {
    // `import widget = require("widget")` — the CommonJS spelling inside a
    // TypeScript file, and a real import of the whole module. An import of a
    // namespace member (`import a = M.a`) names no specifier at all.
    const reference = declaration.getModuleReference();
    if (!Node.isExternalModuleReference(reference)) {
      continue;
    }
    const specifier = literalText(reference.getExpression());
    if (specifier === undefined) {
      computed.push(lineOf(sourceFile, declaration));
      continue;
    }
    imports.push({
      line: lineOf(sourceFile, declaration),
      specifier,
      form: "require",
      importerForm: "cjs",
      typeOnly: false,
      usesDefault: true,
      usesWholeModule: true,
      bindings: [],
    });
  }

  for (const call of sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const argument = call.getArguments()[0];
    if (argument === undefined) {
      continue;
    }
    const expression = call.getExpression();
    const isRequire =
      expression.getKind() === SyntaxKind.Identifier && expression.getText() === "require";
    const isDynamicImport = expression.getKind() === SyntaxKind.ImportKeyword;
    if (!isRequire && !isDynamicImport) {
      continue;
    }
    const specifier = literalText(argument);
    if (specifier === undefined) {
      // A specifier built at runtime may name this package, and nothing in the
      // file says whether it does. That is an unknown, not a clean bill.
      computed.push(lineOf(sourceFile, call));
      continue;
    }
    imports.push({
      line: lineOf(sourceFile, call),
      specifier,
      form: isRequire ? "require" : "dynamic-import",
      importerForm: isRequire ? "cjs" : "esm",
      typeOnly: false,
      usesDefault: true,
      usesWholeModule: true,
      bindings: [],
    });
  }

  for (const importType of sourceFile.getDescendantsOfKind(SyntaxKind.ImportType)) {
    // `const w: import("widget").Widget = ...` names the package's type, and so
    // a name the upgrade has to keep.
    const node = importType.getArgument();
    const specifier = literalText(node);
    if (specifier === undefined) {
      if (node !== undefined) {
        computed.push(lineOf(sourceFile, importType));
      }
      continue;
    }
    imports.push({
      line: lineOf(sourceFile, importType),
      specifier,
      form: "static-import",
      importerForm: form(),
      typeOnly: true,
      usesDefault: false,
      usesWholeModule: false,
      bindings: [],
    });
  }

  return { imports, computed };
}

/** Every import of one file and what it resolves to, whichever package is asked about. */
export interface ResolvedImports {
  readonly imports: readonly { readonly found: RawImport; readonly resolution: ImportResolution }[];
  /** Lines where the module specifier was not a string literal. */
  readonly computed: readonly number[];
}

/**
 * Reads and resolves one file's imports.
 *
 * The answer is plain data that keeps nothing of the parsed file alive, so a run
 * can hold it for a whole application and ask about one package after another.
 */
export function readResolvedImports(project: TsProject, sourceFile: SourceFile): ResolvedImports {
  const path = sourceFile.getFilePath();
  const { imports, computed } = readImports(sourceFile, packageTypeOf(path));
  return {
    imports: imports.map((found) => ({
      found,
      resolution: resolveImport(project, found.specifier, path),
    })),
    computed,
  };
}

/** Sorts one file's imports into direct uses of a package, edges and re-exports. */
export function factsAbout(
  { imports, computed }: ResolvedImports,
  names: ReadonlySet<string>,
  file: string,
): FileFacts {
  const direct: UsageImport[] = [];
  const edges: OwnEdge[] = [];
  const forwarded: Delivery[] = [];
  const ownForwards: { alias: string; target: string }[] = [];
  const starTargets: string[] = [];
  const packageStars: string[] = [];
  const unresolved: Unresolved[] = [];

  for (const { found, resolution } of imports) {
    if (resolution.kind === "package") {
      if (!names.has(resolution.name)) {
        continue;
      }
      const wholeModule =
        found.usesWholeModule || found.bindings.some((binding) => binding.imported === "*");
      if (found.form === "re-export") {
        if (wholeModule) {
          packageStars.push(subpathOf(resolution.subpath));
          continue;
        }
        for (const binding of found.bindings) {
          forwarded.push({
            name: binding.alias,
            subpath: subpathOf(resolution.subpath),
            names: [binding.imported],
          });
        }
        continue;
      }
      direct.push({
        file,
        line: found.line,
        specifier: found.specifier,
        subpath: subpathOf(resolution.subpath),
        form: found.form,
        importerForm: found.importerForm,
        typeOnly: found.typeOnly,
        usesDefault:
          found.usesDefault || found.bindings.some((binding) => binding.imported === "default"),
        usesWholeModule: wholeModule,
        // The default binding is `usesDefault`; listing "default" among the
        // names would have the report name an export the package may not spell.
        named: [...new Set(found.bindings.map((binding) => binding.imported))]
          .filter((name) => name !== "default")
          .sort(),
      });
      continue;
    }
    if (resolution.kind === "unresolved") {
      // A specifier that lands nowhere is not evidence that the app does not
      // use the package: an unmapped `@/lib` or a relative import into the tree
      // may hide a use of it. Only an asset import is proved otherwise.
      if (!isAssetSpecifier(found.specifier)) {
        unresolved.push({
          line: found.line,
          specifier: found.specifier,
          reason: resolution.reason,
        });
      }
      continue;
    }
    if (resolution.kind !== "own-file") {
      // A builtin is not the package, and not a mystery either.
      continue;
    }
    if (found.form === "re-export") {
      if (found.bindings.length === 0) {
        // `export * from "./other"` forwards everything `./other` forwards.
        starTargets.push(resolution.file);
      } else {
        for (const binding of found.bindings) {
          ownForwards.push({ alias: binding.alias, target: resolution.file });
        }
      }
      continue;
    }
    edges.push({
      line: found.line,
      specifier: found.specifier,
      target: resolution.file,
      form: found.form,
      importerForm: found.importerForm,
      typeOnly: found.typeOnly,
      usesWholeModule: found.usesWholeModule,
      bindings: found.bindings,
    });
  }

  return { direct, edges, forwarded, ownForwards, starTargets, packageStars, computed, unresolved };
}
