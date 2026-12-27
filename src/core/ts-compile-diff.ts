/**
 * Comparing an app's compile errors before and after a dependency upgrade.
 *
 * Both sides are the same app source, checked with Flama's own compiler, with
 * only the dependencies different. What is compared is therefore a difference in
 * what the compiler says, not a difference in the app.
 *
 * An error is matched on file, position and code. The message is not part of the
 * match: TypeScript rewords messages between releases, and a reworded message is
 * not a new error. Position is, though, which means an error that merely moved is
 * reported as both new and gone — a guess about "the same error, elsewhere" would
 * hide real breakage.
 *
 * A new error is then linked to one of the changed packages, by the symbols and
 * imports at the position where the compiler reported it, with the type of the
 * symbol before and after. When no single changed package is involved, the error
 * comes back unattributed rather than pinned on whichever package was looked at
 * first.
 *
 * Some errors name no symbol at all: `TS2305`, "module has no exported member",
 * is about a member that is *gone*, so there is nothing to resolve and no
 * declaration whose path names a package. For those the link is the module the
 * statement imports, asked of `type-only-package.ts` — which is also what makes
 * an error caused by `@types/node` name `@types/node` rather than `fs`.
 */
import { relative, resolve, sep } from "node:path";
import { ts } from "ts-morph";
import { toAppPath } from "./ts-config-read.js";
import {
  type TsCompileError,
  type TsCompileOutcome,
  type TsCompileProblem,
  type TsCompileProgram,
  type TsCompileSuccess,
  openTsCompileProgram,
  packageNameOfFile,
} from "./ts-compile.js";
import { type TsProject } from "./ts-project.js";
import { specifiersOwnedBy } from "./type-only-package.js";

/** How a symbol's type changed across the two runs. */
export interface SymbolChange {
  /** The name as TypeScript spells it, e.g. `render`. */
  readonly name: string;
  /**
   * App-relative path of the declaration the symbol comes from, e.g.
   * `node_modules/widget/index.d.ts`. `undefined` when the symbol has no
   * declaration the compiler could name.
   */
  readonly declaration: string | undefined;
  /** The symbol's type before the upgrade, or `undefined` when it could not be read. */
  readonly oldType: string | undefined;
  /** The symbol's type after the upgrade. */
  readonly newType: string | undefined;
}

/** Where a new error is linked. */
export type CompileErrorAttribution =
  | {
      readonly status: "attributed";
      readonly packageName: string;
      readonly symbol: SymbolChange;
      /**
       * How the link was made:
       * - `"symbol"`: a symbol at the position resolves into the package.
       * - `"module-specifier"`: nothing resolved, and the statement imports a
       *   module the package declares — `express` for `@types/express`, `node:fs`
       *   for `@types/node`. {@link CompileErrorAttribution.linkReason} says it.
       */
      readonly linkedBy: "symbol" | "module-specifier";
      /**
       * Why a `"module-specifier"` link can be trusted, for a reader deciding
       * whether to act on it. Absent for a `"symbol"` link, where the symbol's
       * own declaration is the evidence.
       */
      readonly linkReason?: string;
    }
  /**
   * No single changed package explains the error. `candidates` are the changed
   * packages that are used at the position — empty when none is — and the reason
   * says why the error stayed unattributed.
   */
  | {
      readonly status: "unattributed";
      readonly reason: string;
      readonly candidates: readonly string[];
    };

/** A dependency's own declaration file, where an error sits inside the package. */
export interface PackageDeclaration {
  readonly packageName: string;
  /** App-relative path of the declaration file. */
  readonly file: string;
}

/** A new error, with what is known about who caused it. */
export interface NewCompileError extends TsCompileError {
  readonly attribution: CompileErrorAttribution;
  /**
   * Set when the error is reported inside a package's own `.d.ts`, and Flama's
   * options make the compiler report it — `skipLibCheck: false`, or no
   * `skipLibCheck` at all. The app's source did not change; the package's own
   * declaration is where the problem is.
   */
  readonly inPackageDeclaration: PackageDeclaration | undefined;
}

/** One side of the comparison. */
export interface TsCompileDiffSide {
  /** The app directory, with this side's dependencies installed. */
  readonly appDir: string;
  /** The result of checking it. */
  readonly result: TsCompileOutcome;
  /** A project already loaded for this app, passed on to the compiler if needed. */
  readonly project?: TsProject | undefined;
}

/** What to compare. */
export interface TsCompileDiffRequest {
  /**
   * The packages whose versions differ between the two runs. An error can only be
   * attributed to one of these; a package that did not change cannot have caused a
   * new error.
   */
  readonly changedPackages: readonly string[];
  readonly base: TsCompileDiffSide;
  readonly target: TsCompileDiffSide;
}

/** What the two runs differ in. */
export interface TsCompileDiff {
  readonly newErrors: readonly NewCompileError[];
  /** Errors both runs have, at the same file, position and code. */
  readonly alreadyThere: readonly TsCompileError[];
  /** Errors only the first run had. */
  readonly gone: readonly TsCompileError[];
}

/** Why the two runs could not be compared. */
export type TsCompileDiffProblemKind = "side-not-checked" | "side-not-comparable";

/** A typed problem about the comparison itself. */
export interface TsCompileDiffProblem {
  readonly kind: TsCompileDiffProblemKind;
  readonly side: "base" | "target";
  /** App-relative path the problem is about, or `"."` for the side itself. */
  readonly file: string;
  readonly reason: string;
}

export type TsCompileDiffOutcome =
  | { readonly status: "compared"; readonly diff: TsCompileDiff }
  | { readonly status: "problem"; readonly problem: TsCompileDiffProblem };

/** A loaded side, or why it could not be loaded. */
type SidePrograms =
  | { readonly status: "ready"; readonly base: TsCompileProgram; readonly target: TsCompileProgram }
  | {
      readonly status: "problem";
      readonly base: TsCompileProgram | undefined;
      readonly target: TsCompileProgram | undefined;
      readonly reason: string;
    };

/**
 * An error's identity across the two runs.
 *
 * File, position and code, and deliberately not the message: TypeScript rewords
 * messages between versions, and treating a rewording as a new error would make
 * every upgrade look like it broke something.
 */
function keyOf(error: TsCompileError): string {
  return [error.file, error.line ?? "", error.column ?? "", error.code].join("\u0000");
}

const SIDE_WORDS: Record<"base" | "target", string> = {
  base: "before the upgrade",
  target: "after the upgrade",
};

/**
 * Both sides narrowed to the ones that were checked, or the problem about the side
 * that was not.
 */
function checkedSides(
  request: TsCompileDiffRequest,
):
  | { readonly ok: true; readonly base: TsCompileSuccess; readonly target: TsCompileSuccess }
  | { readonly ok: false; readonly problem: TsCompileDiffProblem } {
  const sides: ReadonlyArray<[keyof typeof SIDE_WORDS, TsCompileDiffSide]> = [
    ["base", request.base],
    ["target", request.target],
  ];
  for (const [side, entry] of sides) {
    const result = entry.result;
    if (result.status === "problem") {
      return {
        ok: false,
        problem: {
          kind: "side-not-checked",
          side,
          file: result.problems[0]?.file ?? ".",
          reason: `the app was not checked ${SIDE_WORDS[side]} (${describeProblems(result.problems)}), so there is nothing to compare against`,
        },
      };
    }
  }
  // Every side came back above, so the two results are both "compiled".
  return {
    ok: true,
    base: request.base.result as TsCompileSuccess,
    target: request.target.result as TsCompileSuccess,
  };
}

function describeProblems(problems: readonly TsCompileProblem[]): string {
  return problems.map((found) => `${found.kind}: ${found.reason}`).join("; ");
}

/** Loads both sides, keeping whatever loaded when one does not. */
function loadSides(request: TsCompileDiffRequest): SidePrograms {
  const base = openTsCompileProgram({
    appDir: request.base.appDir,
    project: request.base.project,
  });
  const target = openTsCompileProgram({
    appDir: request.target.appDir,
    project: request.target.project,
  });
  const baseProgram = base.status === "ready" ? base.project : undefined;
  const targetProgram = target.status === "ready" ? target.project : undefined;
  if (baseProgram !== undefined && targetProgram !== undefined) {
    return { status: "ready", base: baseProgram, target: targetProgram };
  }
  const failed = [
    ...(base.status === "problem" ? base.problems : []),
    ...(target.status === "problem" ? target.problems : []),
  ];
  return {
    status: "problem",
    base: baseProgram,
    target: targetProgram,
    reason: describeProblems(failed),
  };
}

/** The position of an error inside a source file, or `undefined`. */
function positionOf(error: TsCompileError, source: ts.SourceFile): number | undefined {
  if (error.line === undefined || error.column === undefined) return undefined;
  try {
    return source.getPositionOfLineAndCharacter(error.line - 1, error.column - 1);
  } catch {
    return undefined;
  }
}

/** The innermost node holding `position`. */
function nodeAtPosition(source: ts.SourceFile, position: number | undefined): ts.Node | undefined {
  if (position === undefined) return undefined;
  let found: ts.Node | undefined;
  const visit = (node: ts.Node): void => {
    if (position < node.getStart() || position >= node.getEnd()) return;
    if (
      found === undefined ||
      node.getEnd() - node.getStart() < found.getEnd() - found.getStart()
    ) {
      found = node;
    }
    node.forEachChild(visit);
  };
  visit(source);
  return found;
}

/**
 * The statement the position belongs to.
 *
 * Symbols are gathered from the whole statement rather than the single innermost
 * node: the type that broke a call can be named by the variable receiving it, and
 * a statement is small enough that gathering from it rarely pulls in an unrelated
 * package.
 */
function statementOf(node: ts.Node): ts.Node {
  let current: ts.Node | undefined = node;
  while (current !== undefined && !ts.isStatement(current)) current = current.parent;
  return current ?? node;
}

function distanceOf(node: ts.Node, position: number | undefined): number {
  if (position === undefined) return 0;
  const start = node.getStart();
  const end = node.getEnd();
  if (position >= start && position < end) return 0;
  return Math.min(Math.abs(position - start), Math.abs(position - end));
}

/** One identifier and the symbol it resolves to. */
interface LocatedSymbol {
  readonly node: ts.Identifier;
  readonly symbol: ts.Symbol;
  /** True when the symbol declares something the position sits inside. */
  readonly declaresHere: boolean;
}

/**
 * The identifiers in `scope` that name something, most likely to be the cause first.
 *
 * A symbol that declares what the position sits inside comes first: an error inside
 * a package's own declaration is about the declaration it is written in, not about
 * whatever the nearest identifier happened to name. The rest keep their distance to
 * the position, because the type that broke a call is usually named next to it.
 */
function symbolsIn(
  checker: ts.TypeChecker,
  scope: ts.Node,
  position: number | undefined,
): LocatedSymbol[] {
  const found: LocatedSymbol[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(node);
      if (symbol !== undefined) {
        found.push({
          node,
          symbol,
          declaresHere:
            position !== undefined &&
            (symbol.getDeclarations() ?? []).some(
              (declaration) =>
                position >= declaration.getStart() && position < declaration.getEnd(),
            ),
        });
      }
    }
    node.forEachChild(visit);
  };
  visit(scope);
  return found.sort(
    (left, right) =>
      Number(right.declaresHere) - Number(left.declaresHere) ||
      distanceOf(left.node, position) - distanceOf(right.node, position),
  );
}

/**
 * The symbol a location names, following an import to what it imports.
 *
 * Following the alias matters: `import { render } from "widget"` gives an identifier
 * whose own declaration is the app's import line, and the package the type really
 * comes from is only visible after the alias is followed.
 */
function resolvedSymbolOf(checker: ts.TypeChecker, node: ts.Node): ts.Symbol | undefined {
  const symbol = checker.getSymbolAtLocation(node);
  if (symbol === undefined) return undefined;
  try {
    return checker.getAliasedSymbol(symbol) ?? symbol;
  } catch {
    return symbol;
  }
}

function samePackage(
  checker: ts.TypeChecker,
  symbol: ts.Symbol,
  packageName: string | undefined,
): boolean {
  if (packageName === undefined) return true;
  for (const declaration of symbol.getDeclarations() ?? []) {
    if (packageNameOfFile(declaration.getSourceFile().fileName)?.toLowerCase() === packageName) {
      return true;
    }
  }
  return false;
}

/** What the changed packages contribute at one error. */
interface AttributionFacts {
  /** Changed packages used at the position, as they were named by the caller. */
  readonly candidates: readonly string[];
  readonly symbol: ts.Symbol | undefined;
  readonly declaration: string | undefined;
  readonly newType: string | undefined;
}

function factsAt(
  side: TsCompileProgram,
  error: TsCompileError,
  changed: ReadonlySet<string>,
): AttributionFacts {
  const source = side.program.getSourceFile(resolve(side.appDir, error.file));
  if (source === undefined) {
    return { candidates: [], symbol: undefined, declaration: undefined, newType: undefined };
  }
  const checker = side.program.getTypeChecker();
  const position = positionOf(error, source);
  const scope = statementOf(nodeAtPosition(source, position) ?? source);
  // Changed package name as found on disk, keyed by a lower-cased form so the
  // comparison cannot be thrown off by casing.
  const wanted = new Map<string, { name: string; located: LocatedSymbol }>();
  for (const located of symbolsIn(checker, scope, position)) {
    const symbol = resolvedSymbolOf(checker, located.node);
    if (symbol === undefined) continue;
    for (const declaration of symbol.getDeclarations() ?? []) {
      const packageName = packageNameOfFile(declaration.getSourceFile().fileName);
      if (packageName === undefined) continue;
      const key = packageName.toLowerCase();
      if (!changed.has(key) || wanted.has(key)) continue;
      wanted.set(key, { name: packageName, located });
    }
  }
  const candidates = [...wanted.values()].map((entry) => entry.name);
  const sole = candidates.length === 1 ? [...wanted.values()][0] : undefined;
  const symbol = sole === undefined ? undefined : resolvedSymbolOf(checker, sole.located.node);
  if (symbol === undefined || sole === undefined) {
    return { candidates, symbol: undefined, declaration: undefined, newType: undefined };
  }
  const declaration = symbol
    .getDeclarations()
    ?.map((entry) => entry.getSourceFile().fileName)
    .find((file) => packageNameOfFile(file)?.toLowerCase() === candidates[0]?.toLowerCase());
  return {
    candidates,
    symbol,
    declaration: declaration === undefined ? undefined : toAppPath(side.appDir, declaration),
    newType: checker.typeToString(checker.getTypeOfSymbol(symbol)),
  };
}

function unattributed(
  changedPackages: readonly string[],
  reason: string,
  candidates: readonly string[] = [],
): CompileErrorAttribution {
  return { status: "unattributed", reason, candidates };
}

/** The old type of the symbol named at the same place before the upgrade. */
function oldTypeAt(
  side: TsCompileProgram | undefined,
  error: TsCompileError,
  name: string,
  packageName: string,
): string | undefined {
  if (side === undefined) return undefined;
  const source = side.program.getSourceFile(resolve(side.appDir, error.file));
  if (source === undefined) return undefined;
  const checker = side.program.getTypeChecker();
  const position = positionOf(error, source);
  const scope = statementOf(nodeAtPosition(source, position) ?? source);
  for (const located of symbolsIn(checker, scope, position)) {
    if (located.node.getText() !== name) continue;
    const symbol = resolvedSymbolOf(checker, located.node);
    if (symbol === undefined || symbol.getName() !== name) continue;
    if (!samePackage(checker, symbol, packageName.toLowerCase())) continue;
    return checker.typeToString(checker.getTypeOfSymbol(symbol));
  }
  return undefined;
}

/** Where the error sits, when it sits inside a package's own declaration. */
function inPackageDeclarationOf(
  side: TsCompileProgram | undefined,
  error: TsCompileError,
): PackageDeclaration | undefined {
  if (side === undefined || !error.file.endsWith(".d.ts")) return undefined;
  const absolute = resolve(side.appDir, error.file);
  const packageName = packageNameOfFile(absolute);
  return packageName === undefined ? undefined : { packageName, file: error.file };
}

function attribute(
  error: TsCompileError,
  sides: SidePrograms,
  changedPackages: readonly string[],
): CompileErrorAttribution {
  const changed = new Set(changedPackages.map((name) => name.toLowerCase()));
  const where = `${error.file}:${error.line ?? "?"}:${error.column ?? "?"}`;
  if (sides.status === "problem" || sides.target === undefined) {
    return unattributed(
      changedPackages,
      `Flama could not read the app after the upgrade (${sides.status === "problem" ? sides.reason : "no program"}), so no symbol at ${where} could be resolved to a package`,
    );
  }
  const facts = factsAt(sides.target, error, changed);
  if (facts.candidates.length === 0) {
    return (
      byModuleSpecifier(sides.target, error, changedPackages, where) ??
      unattributed(
        changedPackages,
        `nothing at ${where} resolves to a changed package — either the error is not caused by one of them, or the symbol it names could not be resolved`,
      )
    );
  }
  if (facts.candidates.length > 1) {
    return unattributed(
      changedPackages,
      `more than one changed package is used at ${where} (${facts.candidates.join(", ")}), so linking the error to one of them would be a guess`,
      facts.candidates,
    );
  }
  const packageName = facts.candidates[0];
  if (packageName === undefined || facts.symbol === undefined) {
    return unattributed(
      changedPackages,
      `${packageName} is used at ${where}, but Flama could not read the symbol there, so the type it changed cannot be named`,
      facts.candidates,
    );
  }
  return {
    status: "attributed",
    packageName,
    linkedBy: "symbol",
    symbol: {
      name: facts.symbol.getName(),
      declaration: facts.declaration,
      oldType: oldTypeAt(sides.base, error, facts.symbol.getName(), packageName),
      newType: facts.newType,
    },
  };
}

/**
 * Links an error whose symbol resolved to nothing, by the module it imports.
 *
 * A missing export has no declaration to read, so the only thing left that names
 * a package is the module specifier the statement imports from — and that is what
 * the name links in `type-only-package.ts` are for: `express` belongs to
 * `@types/express`, `node:fs` and `fs` to `@types/node`. `undefined` when no
 * changed package owns the module, or when more than one does.
 */
function byModuleSpecifier(
  side: TsCompileProgram,
  error: TsCompileError,
  changedPackages: readonly string[],
  where: string,
): CompileErrorAttribution | undefined {
  const specifier = moduleSpecifierOf(side, error);
  if (specifier === undefined) return undefined;
  const owners = changedPackages.filter((name) => specifiersOwnedBy(name, specifier));
  if (owners.length === 1) {
    const packageName = owners[0];
    if (packageName === undefined) return undefined;
    return {
      status: "attributed",
      packageName,
      linkedBy: "module-specifier",
      linkReason: `nothing at ${where} resolved to a package — the symbol the error names does not exist any more — and the statement imports "${specifier}", a module ${packageName} declares`,
      symbol: { name: specifier, declaration: undefined, oldType: undefined, newType: undefined },
    };
  }
  if (owners.length > 1) {
    return unattributed(
      changedPackages,
      `more than one changed package declares the module "${specifier}" imported at ${where} (${owners.join(", ")}), so linking the error to one of them would be a guess`,
      owners,
    );
  }
  return undefined;
}

/**
 * The module a statement imports, when it imports exactly one.
 *
 * Every module form that can carry the error is read: `import`/`export ... from`,
 * `require(...)`, and `import("...")` in a type position. More than one distinct
 * module means the error is not about one of them, so the answer is `undefined`
 * rather than the first.
 */
function moduleSpecifierOf(side: TsCompileProgram, error: TsCompileError): string | undefined {
  const source = side.program.getSourceFile(resolve(side.appDir, error.file));
  if (source === undefined) return undefined;
  const position = positionOf(error, source);
  const hit = nodeAtPosition(source, position);
  const scope = statementOf(hit ?? source);
  const found = new Set<string>();
  const collect = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const specifier = node.moduleSpecifier;
      if (specifier !== undefined && ts.isStringLiteralLike(specifier)) {
        found.add(specifier.text);
      }
    }
    if (ts.isCallExpression(node)) {
      const argument = node.arguments[0];
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      if (
        (isRequire || isDynamicImport) &&
        argument !== undefined &&
        ts.isStringLiteralLike(argument)
      ) {
        found.add(argument.text);
      }
    }
    if (ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal)) {
      found.add(node.literal.text);
    }
    ts.forEachChild(node, collect);
  };
  collect(scope);
  return found.size === 1 ? [...found][0] : undefined;
}

/**
 * Sorts two runs' errors into new, already-there and gone, and links every new
 * error to a changed package.
 *
 * Returns a problem rather than an empty diff when either side was not checked: an
 * empty diff and a broken comparison would otherwise look the same to whatever
 * reads the result.
 */
export function diffTsCompile(request: TsCompileDiffRequest): TsCompileDiffOutcome {
  const checked = checkedSides(request);
  if (!checked.ok) return { status: "problem", problem: checked.problem };

  const baseErrors = checked.base.errors;
  const targetErrors = checked.target.errors;
  const baseKeys = new Set(baseErrors.map(keyOf));
  const targetKeys = new Set(targetErrors.map(keyOf));
  const sides = loadSides(request);
  const newErrors: NewCompileError[] = targetErrors
    .filter((error) => !baseKeys.has(keyOf(error)))
    .map((error) => ({
      ...error,
      inPackageDeclaration: inPackageDeclarationOf(sides.target, error),
      attribution: attribute(error, sides, request.changedPackages),
    }));

  return {
    status: "compared",
    diff: {
      newErrors,
      alreadyThere: targetErrors.filter((error) => baseKeys.has(keyOf(error))),
      gone: baseErrors.filter((error) => !targetKeys.has(keyOf(error))),
    },
  };
}

/**
 * A symbol of a changed package whose type differs between the two runs.
 *
 * The type change is reported even when it broke nothing: a caller that stops
 * passing an argument the old type accepted is worth knowing about, and a check
 * that only reports errors has no way to say so.
 */
export interface ChangedSymbolType {
  /** The package that declares the symbol, as the caller named it. */
  readonly packageName: string;
  readonly name: string;
  /** Where the package declares it, relative to the app, when that is known. */
  readonly declaration: string | undefined;
  readonly oldType: string;
  readonly newType: string;
  /** App-relative `file:line` of every place the app names the symbol. */
  readonly locations: readonly string[];
}

export type TsCompileSymbolTypesOutcome =
  | { readonly status: "compared"; readonly symbols: readonly ChangedSymbolType[] }
  | { readonly status: "problem"; readonly reason: string };

/** The app's own source files in a side, as paths relative to its app directory. */
function appSourceFiles(side: TsCompileProgram): readonly string[] {
  const marker = `${sep}node_modules${sep}`;
  return side.program
    .getSourceFiles()
    .map((file) => file.fileName)
    .filter((file) => file.startsWith(side.appDir) && !file.includes(marker))
    .map((file) => relative(side.appDir, file));
}

/**
 * The node starting exactly at `position`, or `undefined`.
 *
 * An identifier is preferred over any other node that begins at the same place:
 * the list `import { a, b }` starts where `a` starts too, and naming the wrong
 * one would send the reading to the wrong symbol.
 */
function nodeStartingAt(source: ts.SourceFile, position: number): ts.Node | undefined {
  let other: ts.Node | undefined;
  const visit = (node: ts.Node): ts.Node | undefined => {
    if (node.getStart() === position) {
      if (ts.isIdentifier(node)) return node;
      other ??= node;
    }
    for (const child of node.getChildren()) {
      const found = visit(child);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return visit(source) ?? other;
}

/** What one identifier in one side says about the symbol it names. */
interface SymbolReading {
  readonly packageName: string | undefined;
  readonly declaration: string | undefined;
  readonly name: string;
  readonly type: string;
}

/**
 * Reads the symbol an identifier of a changed package names, or `undefined` when
 * the identifier names something else.
 *
 * The identifier is resolved through its alias first: `import { render } from
 * "widget"` names the app's import, and the package only shows up once the alias
 * is followed.
 */
function readingOf(
  side: TsCompileProgram,
  source: ts.SourceFile,
  node: ts.Identifier,
  changed: ReadonlySet<string>,
  appDir: string,
): SymbolReading | undefined {
  const checker = side.program.getTypeChecker();
  let symbol = checker.getSymbolAtLocation(node);
  if (symbol === undefined) return undefined;
  try {
    symbol = checker.getAliasedSymbol(symbol) ?? symbol;
  } catch {
    // A symbol that cannot be aliased is read as it stands.
  }
  const declarations = symbol.getDeclarations() ?? [];
  const declaration = declarations
    .map((entry) => entry.getSourceFile().fileName)
    .find((file) => {
      const name = packageNameOfFile(file)?.toLowerCase();
      return name !== undefined && changed.has(name);
    });
  if (declaration === undefined) return undefined;
  let type: string;
  try {
    type = checker.typeToString(checker.getTypeOfSymbol(symbol));
  } catch {
    return undefined;
  }
  return {
    packageName: packageNameOfFile(declaration),
    declaration: toAppPath(appDir, declaration),
    name: symbol.getName(),
    type,
  };
}

/**
 * Every symbol of a changed package whose type differs between the two runs.
 *
 * The two sides hold the same app sources — both are copies of one working tree —
 * so an identifier is found again by its position, and a type that reads
 * differently at the same place is a type the upgrade changed rather than a
 * different piece of code.
 *
 * Returns a problem rather than an empty list when either side could not be
 * loaded: nothing found and nothing found to look at must not read the same.
 */
export function changedSymbolTypes(request: TsCompileDiffRequest): TsCompileSymbolTypesOutcome {
  const checked = checkedSides(request);
  if (!checked.ok) return { status: "problem", reason: checked.problem.reason };
  const sides = loadSides(request);
  if (sides.status === "problem") return { status: "problem", reason: sides.reason };

  const changed = new Set(request.changedPackages.map((name) => name.toLowerCase()));
  if (changed.size === 0) return { status: "compared", symbols: [] };

  interface Gathering {
    readonly packageName: string;
    readonly name: string;
    readonly declaration: string | undefined;
    readonly oldType: string;
    readonly newType: string;
    readonly locations: string[];
  }
  const found = new Map<string, Gathering>();

  for (const relativePath of appSourceFiles(sides.target)) {
    const targetSource = sides.target.program.getSourceFile(
      resolve(sides.target.appDir, relativePath),
    );
    const baseSource = sides.base.program.getSourceFile(resolve(sides.base.appDir, relativePath));
    if (targetSource === undefined || baseSource === undefined) continue;

    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) collect(node);
      node.forEachChild(visit);
    };

    const collect = (node: ts.Identifier): void => {
      const position = node.getStart();
      const after = readingOf(sides.target, targetSource, node, changed, sides.target.appDir);
      if (after === undefined) return;
      // The same position in the other side, checked to hold the same text: an
      // unreadable base symbol means the type before the upgrade is unknown, and
      // guessing at it would put words in the report.
      const beforeNode = nodeStartingAt(baseSource, position);
      if (beforeNode === undefined || !ts.isIdentifier(beforeNode)) return;
      if (beforeNode.getText() !== node.getText()) return;
      const before = readingOf(sides.base, baseSource, beforeNode, changed, sides.base.appDir);
      if (before === undefined) return;
      if (before.type === after.type) return;
      if (before.packageName === undefined || after.packageName === undefined) return;

      const { line } = targetSource.getLineAndCharacterOfPosition(position);
      const key = `${before.packageName.toLowerCase()}\u0000${after.name}`;
      const entry = found.get(key);
      if (entry !== undefined) {
        entry.locations.push(`${relativePath}:${line + 1}`);
        return;
      }
      found.set(key, {
        packageName: before.packageName,
        name: after.name,
        declaration: after.declaration ?? before.declaration,
        oldType: before.type,
        newType: after.type,
        locations: [`${relativePath}:${line + 1}`],
      });
    };

    visit(targetSource);
  }

  return { status: "compared", symbols: [...found.values()] };
}
