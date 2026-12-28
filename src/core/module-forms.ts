/**
 * The module forms a package can publish that are not plain ESM exports.
 *
 * A CommonJS-flavoured declaration file carries the package's real API without
 * a single `export` statement, so reading only `sourceFile.getExportedDeclarations()`
 * reports zero exports for it — which is indistinguishable from "this package
 * has no API" and makes an upgrade look safe. The forms handled here:
 *
 * - `export = symbol`, including the merged `declare function f()` +
 *   `declare namespace f` shape that `p-limit` and `chalk` publish;
 * - `export default`, including anonymous ones;
 * - `export declare namespace X { ... }`, flattened to `X.member` names.
 *
 * Anything else CommonJS-shaped (`module.exports = { ... }`, `exports.foo =`)
 * is reported rather than guessed at: a surface invented from an assignment
 * pattern compares equal to itself no matter what the package does.
 */

import { Node, SyntaxKind, ts } from "ts-morph";
import type { ExportAssignment, ExportDeclaration, ModuleDeclaration, SourceFile } from "ts-morph";

import type { ApiExport, SkippedExport } from "../types.js";

import {
  interfaceSignatureFromDeclarations,
  named,
  toApiExport,
  withExportName,
  type RenderContext,
} from "./signatures.js";

/**
 * Reads an `export = <symbol>` assignment.
 *
 * `export =` *replaces* the module's export shape: the assigned symbol is the
 * whole public surface, so nothing else in the file may be reported alongside
 * it. The exported name is the symbol's own name (`export = chalk` yields
 * `chalk`), because that is how a consumer reaches it.
 *
 * @returns The exports of the assigned symbol, `undefined` when the file has no
 *   `export =`, or `[]` when the assignment targets something that is not a
 *   declaration (an object literal, a call) — reported by the caller.
 */
export function collectExportAssignment(
  sourceFile: SourceFile,
  checker: ts.TypeChecker,
  context: RenderContext,
): ApiExport[] | undefined {
  const assignment = sourceFile
    .getStatements()
    .find(
      (statement): statement is ExportAssignment =>
        Node.isExportAssignment(statement) && statement.isExportEquals(),
    );
  if (assignment === undefined) {
    return undefined;
  }
  const expression = assignment.getExpression();
  const symbol = expression.getSymbol();
  const declarations = symbol?.getDeclarations() ?? [];
  if (declarations.length === 0) {
    return [];
  }
  const name = symbol?.getName() ?? "default";
  const result: ApiExport[] = [];
  for (const declaration of declarations) {
    // A namespace merged into the assigned symbol contributes its members as
    // `name.member` — that is how a consumer reaches them (`chalk.red`) — so
    // they are flattened under the assigned name rather than dropped.
    if (Node.isModuleDeclaration(declaration)) {
      result.push(...namespaceExports(declaration, name, checker, named(context, name)));
      continue;
    }
    const api = toApiExport(declaration, name, checker, named(context, name));
    if (api !== undefined) {
      result.push(api);
    } else {
      context.log.add({
        kind: "unsupported-declaration",
        name,
        declaration: declaration.getKindName(),
      });
    }
  }
  return result;
}

/**
 * Reads `export default`, naming the export after the name it is exported under.
 *
 * A default export has no name in the module's own namespace: consumers reach
 * it as the default import. Naming it `default` keeps two versions that renamed
 * the underlying function comparable (a default export was never reachable by
 * name, so renaming it is not a breaking change), while an anonymous
 * `export default function () {}` still gets a name instead of being dropped.
 *
 * More than one default declaration can only be overloads of one name; the
 * first renderable one is extracted and the rest are recorded as skipped, so
 * the surface reports the dropped overloads instead of hiding them.
 *
 * A namespace contributes its members as `default.member`, which is how a
 * consumer reaches them.
 *
 * @returns The renamed exports; empty when no declaration can be rendered.
 */
export function collectDefaultExport(
  sourceFile: SourceFile,
  checker: ts.TypeChecker,
  context: RenderContext,
): ApiExport[] {
  const declarations = sourceFile.getExportedDeclarations().get("default") ?? [];
  let extracted: ApiExport | undefined;
  const members: ApiExport[] = [];
  for (const declaration of declarations) {
    if (Node.isModuleDeclaration(declaration)) {
      members.push(...namespaceExports(declaration, "default", checker, context));
      continue;
    }
    const api = toApiExport(declaration, "default", checker, context);
    if (api === undefined) {
      context.log.add({
        kind: "unsupported-declaration",
        name: "default",
        declaration: declaration.getKindName(),
      });
      continue;
    }
    if (extracted === undefined) {
      extracted = withExportName(api, "default");
      continue;
    }
    context.log.add({
      kind: "unsupported-declaration",
      name: "default",
      declaration: `dropped default overload (${declaration.getKindName()})`,
    });
  }
  return extracted === undefined ? members : [extracted, ...members];
}

/**
 * Flattens `export declare namespace X { ... }` into `X.member` exports.
 *
 * A namespace is not a value on its own: what a caller uses is `X.Level`,
 * `X.Instance` and so on. Merging the name into the members is also what makes
 * an added or removed namespace member visible in the surface.
 *
 * @returns One export per namespace member, in declaration order.
 */
export function namespaceExports(
  declaration: ModuleDeclaration,
  prefix: string,
  checker: ts.TypeChecker,
  context: RenderContext,
): ApiExport[] {
  const within = context.within ?? [];
  if (within.includes(declaration)) {
    // `namespace iconv { export { iconv as Iconv } }`: what is in there is listed
    // already, without end. The name alone is kept, so that its removal shows.
    return [
      {
        kind: "type",
        declaration: "type-alias",
        name: prefix,
        expression: `typeof ${declaration.getName()}`,
      },
    ];
  }
  const inside: RenderContext = { ...context, within: [...within, declaration] };
  const result: ApiExport[] = [];
  for (const statement of declaration.getStatements()) {
    if (Node.isExportDeclaration(statement)) {
      result.push(...listedExports(statement, prefix, checker, inside));
      continue;
    }
    const members = statementExports(statement, prefix, checker, named(inside, prefix));
    result.push(...members);
  }
  return result;
}

/** Reads `export { a, b as c }` in a namespace, as bundled declarations write it. */
function listedExports(
  statement: ExportDeclaration,
  prefix: string,
  checker: ts.TypeChecker,
  context: RenderContext,
): ApiExport[] {
  return statement.getNamedExports().flatMap((specifier) => {
    const local = specifier.getSymbol();
    const symbol = local?.getAliasedSymbol() ?? local;
    const exportedName = `${prefix}.${specifier.getAliasNode()?.getText() ?? specifier.getName()}`;
    const scoped = named(context, exportedName);
    const declarations = symbol?.getDeclarations() ?? [];
    // An interface can have several declarations, and they are one export.
    const interfaces = declarations.filter((one) => Node.isInterfaceDeclaration(one));
    const found = declarations.flatMap((declaration): ApiExport[] => {
      if (Node.isInterfaceDeclaration(declaration)) {
        return declaration === interfaces[0]
          ? [interfaceSignatureFromDeclarations(exportedName, interfaces, checker, scoped)]
          : [];
      }
      if (Node.isModuleDeclaration(declaration)) {
        return namespaceExports(declaration, exportedName, checker, scoped);
      }
      const api = toApiExport(declaration, exportedName, checker, scoped);
      return api === undefined ? [] : [withExportName(api, exportedName)];
    });
    if (found.length === 0) {
      context.log.add({
        kind: "unsupported-declaration",
        name: exportedName,
        declaration: "ExportSpecifier",
      });
    }
    return found;
  });
}

/**
 * Renders one declaration inside a namespace (or as a top level export).
 *
 * @param statement A statement of a namespace body.
 * @param prefix Exported name of the enclosing namespace, `""` at top level.
 * @returns The exports for this statement; an empty array for forms with no
 *   exported name of their own (`export { }`, a nested module with no name).
 */
export function statementExports(
  statement: Node,
  prefix: string,
  checker: ts.TypeChecker,
  context: RenderContext,
): ApiExport[] {
  const name = memberName(statement);
  if (name === undefined) {
    return [];
  }
  const exportedName = prefix.length === 0 ? name : `${prefix}.${name}`;
  const scoped = named(context, exportedName);

  if (Node.isInterfaceDeclaration(statement)) {
    return [interfaceSignatureFromDeclarations(exportedName, [statement], checker, scoped)];
  }
  if (Node.isModuleDeclaration(statement)) {
    return namespaceExports(statement, exportedName, checker, scoped);
  }
  if (Node.isVariableStatement(statement)) {
    const declarations = statement.getDeclarationList().getDeclarations();
    return declarations
      .map((declaration) =>
        // A namespace member is exported by its name even without `export`; the
        // signature builders only need the declaration, which is what they get.
        toApiExport(declaration, exportedName, checker, scoped),
      )
      .filter((api): api is ApiExport => api !== undefined)
      .map((api) => withExportName(api, exportedName));
  }

  const api = toApiExport(statement, exportedName, checker, scoped);
  return api === undefined ? [] : [withExportName(api, exportedName)];
}

/**
 * The name a namespace member is exported under.
 *
 * Members of a namespace are exported implicitly, so an interface or function
 * inside one has no `export` keyword to read a name from beyond its own
 * declaration name.
 */
function memberName(statement: Node): string | undefined {
  if (Node.isFunctionDeclaration(statement) || Node.isClassDeclaration(statement)) {
    return statement.getName();
  }
  if (Node.isTypeAliasDeclaration(statement) || Node.isEnumDeclaration(statement)) {
    return statement.getName();
  }
  if (Node.isInterfaceDeclaration(statement)) {
    return statement.getName();
  }
  if (Node.isModuleDeclaration(statement)) {
    const name = statement.getName();
    return name.startsWith('"') || name.startsWith("'") ? name.slice(1, -1) : name;
  }
  if (Node.isVariableStatement(statement)) {
    const declarations = statement.getDeclarationList().getDeclarations();
    const names = declarations
      .map((declaration) => declaration.getName())
      .filter((declarationName) => declarationName.length > 0);
    return names.length === declarations.length ? names.join(".") : undefined;
  }
  return undefined;
}

/**
 * Reports the CommonJS export forms this extractor does not model.
 *
 * `module.exports = { ... }` and `exports.foo = ...` carry an API that only
 * exists at runtime; the declaration file may not describe it at all. Reading
 * nothing from them silently would be the same bug as reading the zero exports
 * of an unextracted `export =`, so they are reported instead.
 */
export function collectCommonJsExports(sourceFile: SourceFile): SkippedExport[] {
  const skips: SkippedExport[] = [];
  for (const statement of sourceFile.getStatements()) {
    if (statement.getKind() !== SyntaxKind.ExpressionStatement) {
      continue;
    }
    const match = /^(module\.exports|exports)(?:\.([A-Za-z_$][\w$]*))?\s*=[^=]/u.exec(
      statement.getText(),
    );
    if (match === null) {
      continue;
    }
    const [, object, property] = match;
    skips.push({
      kind: "commonjs-export",
      name: object === "module.exports" ? (property ?? "module.exports") : (property ?? "exports"),
    });
  }
  return skips;
}

/** Deduplicates skips by kind and name, keeping the first occurrence. */
export function dedupeSkips(skips: readonly SkippedExport[]): SkippedExport[] {
  const seen = new Set<string>();
  return skips.filter((skip) => {
    const key = `${skip.kind}:${skip.name}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}
