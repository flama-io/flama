/**
 * Reading a package's ambient declarations.
 *
 * An ordinary entry point exports what the file exports. A declaration-only
 * package often does not work that way at all: `@types/node`'s `index.d.ts`
 * contains no export whatsoever, it is a list of `/// <reference path>`
 * directives, and everything it declares lives in other files, inside
 * `declare module "node:fs"` blocks or as plain globals (`declare var process`).
 *
 * Reading only the entry point of such a package yields an empty surface —
 * which reads as "this package has no API, so nothing it changed can break".
 * That is the one false "safe" this tool must never produce, so this module
 * reads the declarations the package actually declares:
 *
 * - the `/// <reference path>` closure of every entry point,
 * - every `declare module "<name>"` block, member by member, named
 *   `<name>::<member>` so the module it belongs to survives into the surface,
 * - `declare global` blocks and the top-level declarations of a script-shaped
 *   declaration file, named `global::<name>`, because those are the globals the
 *   app names without importing (`Buffer`, `process`).
 *
 * Anything that could not be read is reported in {@link AmbientReading.skipped}
 * and in {@link AmbientReading.unread}: a surface that is missing part of the
 * package is not a surface that is safe.
 */

import { dirname, relative, resolve } from "node:path";

import { Node, Project, ts, type Node as MorphNode, type SourceFile } from "ts-morph";
import type { InterfaceDeclaration } from "ts-morph";

import type { ApiExport, SkippedExport } from "../types.js";

import { ambientExportName, globalExportName } from "./ambient-names.js";
import {
  interfaceSignatureFromDeclarations,
  toApiExport,
  withExportName,
  type RenderContext,
} from "./signatures.js";

/**
 * How many declaration files the reference closure may reach before it is
 * called truncated.
 *
 * A real package (`@types/node`) reaches eighty-odd files; the cap exists so a
 * pathological closure cannot make an extraction run forever. Reaching it is
 * reported, never swallowed.
 */
export const MAX_REFERENCE_FILES = 400;

/** One reference target that could not be turned into a readable declaration file. */
export interface AmbientReading {
  /** Declarations read, in the order the files were read. */
  readonly exports: readonly ApiExport[];
  /** What could not be read, and why. */
  readonly skipped: readonly SkippedExport[];
  /** Declaration files that were read, package-relative. */
  readonly files: readonly string[];
  /** Reference targets that were not read at all, package-relative or absolute. */
  readonly unread: readonly string[];
}

/**
 * Reads every ambient declaration reachable from the package's entry points.
 *
 * @param project - The analysis project the entry points were loaded into.
 * @param entryPaths - Absolute paths of the entry declaration files.
 * @param checker - The project's type checker.
 * @param packageDir - Package root; references that leave it are not read.
 */
export function readAmbientSurface(
  project: Project,
  entryPaths: readonly string[],
  checker: ts.TypeChecker,
  packageDir: string,
): AmbientReading {
  const root = resolve(packageDir);
  const exports: ApiExport[] = [];
  const skipped: SkippedExport[] = [];
  const unread: string[] = [];
  const files: SourceFile[] = [];
  const visited = new Set<string>();
  const queue = [...entryPaths];

  while (queue.length > 0) {
    const path = queue.shift();
    if (path === undefined || visited.has(path)) {
      continue;
    }
    visited.add(path);
    if (visited.size > MAX_REFERENCE_FILES) {
      // Truncation is a gap, and a gap is reported rather than passed off as
      // "the rest of the package has nothing in it".
      unread.push(path);
      continue;
    }
    const sourceFile = loadFile(project, path);
    if (sourceFile === undefined) {
      unread.push(path);
      continue;
    }
    files.push(sourceFile);
    const context: RenderContext = {
      name: sourceFile.getBaseName(),
      log: { add: (skip) => skipped.push(skip) },
    };
    exports.push(...ambientExportsOf(sourceFile, checker, context));
    for (const target of referenceTargets(sourceFile)) {
      // A `/// <reference path>` is relative to the file that writes it, not to
      // wherever the tool was started.
      const resolved = resolve(dirname(sourceFile.getFilePath()), target);
      if (!isInside(root, resolved)) {
        unread.push(target);
        continue;
      }
      if (!visited.has(resolved)) {
        queue.push(resolved);
      }
    }
  }

  skipped.push(
    ...unread.map<SkippedExport>((path) => ({
      kind: "unreadable-type",
      name: path,
      detail:
        "a declaration file this package references could not be read, so its declarations are missing from the surface",
    })),
  );

  return {
    exports,
    skipped,
    files: files.map((file) => relative(root, file.getFilePath())),
    unread,
  };
}

/** Adds a declaration file to the project, or returns `undefined` if it cannot be read. */
function loadFile(project: Project, path: string): SourceFile | undefined {
  try {
    return project.addSourceFileAtPath(path);
  } catch {
    return undefined;
  }
}

function isInside(root: string, path: string): boolean {
  const from = relative(root, path);
  return from !== "" && !from.startsWith("..");
}

/**
 * The `/// <reference path="..." />` targets of a declaration file.
 *
 * Only the leading directive block counts, which is where TypeScript itself
 * reads them from; a reference written after the first statement is a comment.
 * A file that is nothing *but* directives — the common shape of an index that
 * only pulls in other files — has no statement to hang those comments on, so the
 * leading comments of the file itself are read instead.
 */
export function referenceTargets(sourceFile: SourceFile): string[] {
  const text = sourceFile.getFullText();
  const targets: string[] = [];
  // The leading trivia of the first statement is the leading trivia of the file, so
  // this reads the directives whether or not the file has any statement.
  const directives = ts.getLeadingCommentRanges(text, 0) ?? [];
  for (const range of directives) {
    const comment = text.slice(range.pos, range.end);
    const match = /^\s*\/\/\/\s*<reference\s+path\s*=\s*"([^"]+)"\s*\/?>/.exec(comment);
    if (match?.[1] !== undefined) {
      targets.push(match[1]);
    }
  }
  return targets;
}

/** Reads one declaration file's ambient modules and globals. */
function ambientExportsOf(
  sourceFile: SourceFile,
  checker: ts.TypeChecker,
  context: RenderContext,
): ApiExport[] {
  const result: ApiExport[] = [];
  const seen = new Set<string>();
  const push = (api: ApiExport): void => {
    if (seen.has(api.name)) {
      return;
    }
    seen.add(api.name);
    result.push(api);
  };

  for (const declaration of sourceFile.getModules()) {
    // `getModules()` returns every `ModuleDeclaration`, which is also how the
    // compiler spells `namespace semver { ... }`. Only a string-literal name
    // makes a `declare module` block, and only such a block is a module the
    // app can import; a namespace belongs to the file that declares it.
    const nameNode = declaration.getNameNode();
    if (!Node.isStringLiteral(nameNode)) {
      continue;
    }
    const name = nameNode.getLiteralValue();
    if (name === "global") {
      for (const api of membersOf(
        declaration.getStatements(),
        checker,
        context,
        globalExportName,
      )) {
        push(api);
      }
      continue;
    }
    for (const api of membersOf(declaration.getStatements(), checker, context, (member) =>
      ambientExportName(name, member),
    )) {
      push(api);
    }
  }

  // A declaration file with no top-level import or export is a script: its
  // top-level declarations *are* globals, whether or not they say `declare global`.
  if (!isModuleShaped(sourceFile)) {
    for (const statement of sourceFile.getStatements()) {
      // A `declare module` block in such a file was already read above, under the
      // name it declares. Treating it here as well would report it as a
      // declaration the reader cannot handle, which is a gap that does not exist.
      if (Node.isModuleDeclaration(statement)) {
        continue;
      }
      for (const api of membersOf([statement], checker, context, globalExportName)) {
        push(api);
      }
    }
  }
  return result;
}

/**
 * Whether the file is an ES module rather than a global script.
 *
 * Asked of the compiler rather than guessed from the syntax: `export default
 * function hello() {}` in a declaration file is a plain function declaration
 * carrying an `export` modifier, so reading statement kinds misses it — and a
 * module's own declarations are not globals, whatever they are called.
 */
function isModuleShaped(sourceFile: SourceFile): boolean {
  return ts.isExternalModule(sourceFile.compilerNode);
}

/**
 * Turns a list of declarations into surface entries, naming each through
 * `qualify` (the ambient module it sits in, or `global`).
 *
 * Interfaces of the same name are merged, as they are everywhere else in the
 * extractor: `declare module "fs" { interface A {} } declare module "fs" {
 * interface A {} }` is one interface with both member lists.
 */
function membersOf(
  statements: readonly MorphNode[],
  checker: ts.TypeChecker,
  context: RenderContext,
  qualify: (name: string) => string,
): ApiExport[] {
  const result: ApiExport[] = [];
  const seen = new Set<string>();
  const interfaceGroups = new Map<
    string,
    { index: number; declarations: InterfaceDeclaration[] }
  >();

  for (const statement of statements) {
    for (const declaration of declarationsOf(statement)) {
      const name = declaredName(declaration);
      if (name === undefined) {
        context.log.add({
          kind: "unsupported-declaration",
          name: "<ambient>",
          declaration: declaration.getKindName(),
        });
        continue;
      }
      if (Node.isInterfaceDeclaration(declaration)) {
        const existing = interfaceGroups.get(name);
        if (existing === undefined) {
          interfaceGroups.set(name, {
            index: result.length,
            declarations: [declaration],
          });
          seen.add(name);
          result.push({
            kind: "type",
            declaration: "interface",
            name: qualify(name),
            members: [],
            extends: [],
          });
        } else {
          existing.declarations.push(declaration);
        }
        continue;
      }
      const api = toApiExport(declaration, name, checker, {
        name,
        log: context.log,
      });
      if (api === undefined) {
        context.log.add({
          kind: "unsupported-declaration",
          name,
          declaration: declaration.getKindName(),
        });
        continue;
      }
      push(result, seen, withExportName(api, qualify(name)));
    }
  }

  for (const group of interfaceGroups.values()) {
    const [first] = group.declarations;
    if (first === undefined) {
      continue;
    }
    result[group.index] = interfaceSignatureFromDeclarations(
      first.getName(),
      group.declarations,
      checker,
      {
        name: qualify(first.getName()),
        log: context.log,
      },
    );
  }
  return result;
}

/** Splits a statement into the declarations it carries. */
function declarationsOf(statement: MorphNode): readonly MorphNode[] {
  if (Node.isVariableStatement(statement)) {
    return statement
      .getDeclarations()
      .filter((declaration) => declaration.getNameNode() !== undefined);
  }
  if (
    Node.isFunctionDeclaration(statement) ||
    Node.isClassDeclaration(statement) ||
    Node.isTypeAliasDeclaration(statement) ||
    Node.isEnumDeclaration(statement) ||
    Node.isInterfaceDeclaration(statement) ||
    Node.isModuleDeclaration(statement)
  ) {
    return [statement];
  }
  return [];
}

function push(result: ApiExport[], seen: Set<string>, api: ApiExport): void {
  if (seen.has(api.name)) {
    return;
  }
  seen.add(api.name);
  result.push(api);
}

function declaredName(declaration: MorphNode): string | undefined {
  if (Node.isVariableDeclaration(declaration)) {
    return declaration.getName();
  }
  if (
    Node.isFunctionDeclaration(declaration) ||
    Node.isClassDeclaration(declaration) ||
    Node.isTypeAliasDeclaration(declaration) ||
    Node.isEnumDeclaration(declaration) ||
    Node.isInterfaceDeclaration(declaration) ||
    Node.isModuleDeclaration(declaration)
  ) {
    return declaration.getName();
  }
  return undefined;
}
