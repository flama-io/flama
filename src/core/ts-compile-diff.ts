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
 *
 * A checked program of a large app takes gigabytes, so two are never open at once.
 * {@link readTargetSide} takes everything it needs out of the side after the
 * upgrade as plain data, with the questions only the other side can answer;
 * {@link readBaseSide} answers those; {@link compareReadings} needs no program.
 */
import { relative, resolve, sep } from "node:path";
import { ts } from "ts-morph";
import { toAppPath } from "./ts-config-read.js";
import {
  type TsCompileError,
  type TsCompileProblem,
  type TsCompileProgram,
  type TsCompileRequest,
  checkerAt,
  checkProgram,
  compiledSourceFiles,
  openTsCompileProgram,
  packageNameOfFile,
  sourceFileAt,
} from "./ts-compile.js";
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

/** What the two runs differ in. */
export interface TsCompileDiff {
  readonly newErrors: readonly NewCompileError[];
  /** Errors both runs have, at the same file, position and code. */
  readonly alreadyThere: readonly TsCompileError[];
  /** Errors only the first run had. */
  readonly gone: readonly TsCompileError[];
}

/** Asks for the type a symbol had before the upgrade, where a new error is. */
export interface OldTypeQuestion {
  readonly error: TsCompileError;
  readonly name: string;
  readonly packageName: string;
}

/** What one identifier in one side says about the symbol it names. */
export interface SymbolReading {
  readonly packageName: string;
  readonly declaration: string;
  readonly name: string;
  readonly type: string;
}

/** A place where the app names a symbol of a changed package. */
export interface SymbolUse {
  /** App-relative path. */
  readonly file: string;
  /** Offset of the identifier; both sides hold the same source. */
  readonly position: number;
  readonly line: number;
  /** The identifier as written. */
  readonly text: string;
}

/** Everything the comparison needs from the side after the upgrade. */
export interface TargetReading {
  readonly status: "read";
  /** Linked as far as this side alone can: no old type yet, and not all are new. */
  readonly errors: readonly NewCompileError[];
  readonly uses: readonly (SymbolUse & { readonly reading: SymbolReading })[];
  /** Projects that went unchecked on this side, each naming itself. */
  readonly unread: readonly TsCompileProblem[];
}

/** Everything the comparison needs from the side before it. */
export interface BaseReading {
  readonly status: "read";
  readonly errors: readonly TsCompileError[];
  /** One answer per question, `null` when the type could not be read. */
  readonly oldTypes: readonly (string | null)[];
  /** One reading per use, `null` when nothing of a changed package is there. */
  readonly readings: readonly (SymbolReading | null)[];
  /** Projects that went unchecked on this side, each naming itself. */
  readonly unread: readonly TsCompileProblem[];
}

/** A side that could not be read. */
export interface UnreadSide {
  readonly status: "problem";
  readonly problems: readonly TsCompileProblem[];
}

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

/**
 * A text of the compiler without the directory of the copy it was read in.
 *
 * TypeScript names a module by its full path, as in `typeof import("/tmp/…/pr/node_modules/x")`.
 * The two copies have different paths, so without this every such type would look changed.
 */
function withoutAppDir(side: TsCompileProgram, text: string): string {
  return text.replaceAll(`${side.appDir.split(sep).join("/")}/`, "");
}

/**
 * The checker that read one of the app's files.
 *
 * A monorepo is several programs, each with its own options, and a checker only
 * answers for the files of the program it belongs to. The file names an error,
 * so the checker is looked up by it rather than taken from one program in
 * particular — a type read from a checker that never saw the file would be a
 * guess.
 */
function checkerOfFile(
  side: TsCompileProgram,
  appRelativeFile: string,
): ts.TypeChecker | undefined {
  return checkerAt(side, resolve(side.appDir, appRelativeFile));
}

/** The source file of one of the app's files, in whichever project holds it. */
function fileOf(side: TsCompileProgram, appRelativeFile: string): ts.SourceFile | undefined {
  return sourceFileAt(side, resolve(side.appDir, appRelativeFile));
}

function typeTextOf(side: TsCompileProgram, checker: ts.TypeChecker, symbol: ts.Symbol): string {
  return withoutAppDir(side, checker.typeToString(checker.getTypeOfSymbol(symbol)));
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
  const source = fileOf(side, error.file);
  const checker = checkerOfFile(side, error.file);
  if (source === undefined || checker === undefined) {
    return { candidates: [], symbol: undefined, declaration: undefined, newType: undefined };
  }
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
    newType: typeTextOf(side, checker, symbol),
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
  side: TsCompileProgram,
  { error, name, packageName }: OldTypeQuestion,
): string | undefined {
  const source = fileOf(side, error.file);
  const checker = checkerOfFile(side, error.file);
  if (source === undefined || checker === undefined) return undefined;
  const position = positionOf(error, source);
  const scope = statementOf(nodeAtPosition(source, position) ?? source);
  for (const located of symbolsIn(checker, scope, position)) {
    if (located.node.getText() !== name) continue;
    const symbol = resolvedSymbolOf(checker, located.node);
    if (symbol === undefined || symbol.getName() !== name) continue;
    if (!samePackage(checker, symbol, packageName.toLowerCase())) continue;
    return typeTextOf(side, checker, symbol);
  }
  return undefined;
}

/** Where the error sits, when it sits inside a package's own declaration. */
function inPackageDeclarationOf(
  side: TsCompileProgram,
  error: TsCompileError,
): PackageDeclaration | undefined {
  if (!error.file.endsWith(".d.ts")) return undefined;
  const absolute = resolve(side.appDir, error.file);
  const packageName = packageNameOfFile(absolute);
  return packageName === undefined ? undefined : { packageName, file: error.file };
}

/** Links an error to a changed package. Its old type is still to be asked. */
function attribute(
  error: TsCompileError,
  side: TsCompileProgram,
  changedPackages: readonly string[],
): CompileErrorAttribution {
  const changed = new Set(changedPackages.map((name) => name.toLowerCase()));
  const where = `${error.file}:${error.line ?? "?"}:${error.column ?? "?"}`;
  const facts = factsAt(side, error, changed);
  if (facts.candidates.length === 0) {
    return (
      byModuleSpecifier(side, error, changedPackages, where) ??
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
      oldType: undefined,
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
  const source = fileOf(side, error.file);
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

/** The old types to ask the other side for, in the order of the errors. */
export function oldTypeQuestions(errors: readonly NewCompileError[]): OldTypeQuestion[] {
  return errors.flatMap(({ attribution, inPackageDeclaration: _where, ...error }) =>
    attribution.status === "attributed" && attribution.linkedBy === "symbol"
      ? [{ error, name: attribution.symbol.name, packageName: attribution.packageName }]
      : [],
  );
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

/** The app's own source files in a side, as paths relative to its app directory. */
function appSourceFiles(side: TsCompileProgram): readonly string[] {
  const marker = `${sep}node_modules${sep}`;
  return compiledSourceFiles(side)
    .map((file) => file.fileName)
    .filter((file) => file.startsWith(side.appDir) && !file.includes(marker))
    .map((file) => relative(side.appDir, file));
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
  node: ts.Identifier,
  changed: ReadonlySet<string>,
): SymbolReading | undefined {
  const source = node.getSourceFile();
  const checker = checkerAt(side, source.fileName);
  if (checker === undefined) return undefined;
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
  const packageName = declaration === undefined ? undefined : packageNameOfFile(declaration);
  if (declaration === undefined || packageName === undefined) return undefined;
  let type: string;
  try {
    type = typeTextOf(side, checker, symbol);
  } catch {
    return undefined;
  }
  return {
    packageName,
    declaration: toAppPath(side.appDir, declaration),
    name: withoutAppDir(side, symbol.getName()),
    type,
  };
}

/** The identifiers of a file, each with the place it starts at. */
function identifiersIn(source: ts.SourceFile): Map<number, ts.Identifier> {
  const found = new Map<number, ts.Identifier>();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) {
      const position = node.getStart(source);
      if (!found.has(position)) found.set(position, node);
    }
    node.forEachChild(visit);
  };
  visit(source);
  return found;
}

const lowerCased = (names: readonly string[]): ReadonlySet<string> =>
  new Set(names.map((name) => name.toLowerCase()));

/** Checks the app after the upgrade and reads all that the comparison needs from it. */
export function readTargetSide(
  request: TsCompileRequest,
  changedPackages: readonly string[],
): TargetReading | UnreadSide {
  const opened = openTsCompileProgram(request);
  if (opened.status === "problem") return opened;
  const side = opened.project;
  const checked = checkProgram(side);
  if (checked.status === "problem") return checked;

  const changed = lowerCased(changedPackages);
  const uses: (SymbolUse & { reading: SymbolReading })[] = [];
  for (const file of changed.size === 0 ? [] : appSourceFiles(side)) {
    const source = fileOf(side, file);
    if (source === undefined) continue;
    for (const [position, node] of identifiersIn(source)) {
      const reading = readingOf(side, node, changed);
      if (reading === undefined) continue;
      const line = source.getLineAndCharacterOfPosition(position).line + 1;
      uses.push({ file, position, line, text: node.getText(source), reading });
    }
  }
  return {
    status: "read",
    errors: checked.errors.map((error) => ({
      ...error,
      inPackageDeclaration: inPackageDeclarationOf(side, error),
      attribution: attribute(error, side, changedPackages),
    })),
    uses,
    unread: checked.problems,
  };
}

/** Checks the app before the upgrade and answers what the other side left open. */
export function readBaseSide(
  request: TsCompileRequest,
  changedPackages: readonly string[],
  questions: readonly OldTypeQuestion[],
  uses: readonly SymbolUse[],
): BaseReading | UnreadSide {
  const opened = openTsCompileProgram(request);
  if (opened.status === "problem") return opened;
  const side = opened.project;
  const checked = checkProgram(side);
  if (checked.status === "problem") return checked;

  const changed = lowerCased(changedPackages);
  let current: { file: string; nodes: ReadonlyMap<number, ts.Identifier> } | undefined;
  const readings = uses.map(({ file, position, text }) => {
    if (current?.file !== file) {
      const source = fileOf(side, file);
      current = { file, nodes: source === undefined ? new Map() : identifiersIn(source) };
    }
    // Checked to hold the same text: an unreadable symbol means the type before the
    // upgrade is unknown, and guessing at it would put words in the report.
    const node = current.nodes.get(position);
    return node?.getText() === text ? (readingOf(side, node, changed) ?? null) : null;
  });
  return {
    status: "read",
    errors: checked.errors,
    oldTypes: questions.map((question) => oldTypeAt(side, question) ?? null),
    readings,
    unread: checked.problems,
  };
}

/** Sorts two runs' errors into new, already there and gone. */
export function compareReadings(base: BaseReading, target: TargetReading): TsCompileDiff {
  const baseKeys = new Set(base.errors.map(keyOf));
  const targetKeys = new Set(target.errors.map(keyOf));
  const newErrors: NewCompileError[] = [];
  const alreadyThere: TsCompileError[] = [];
  let answers = 0;
  for (const linked of target.errors) {
    const { attribution, inPackageDeclaration, ...error } = linked;
    // Every question takes its answer, also when the error turns out not to be new.
    const asked = attribution.status === "attributed" && attribution.linkedBy === "symbol";
    const oldType = asked ? (base.oldTypes[answers++] ?? undefined) : undefined;
    if (baseKeys.has(keyOf(error))) {
      alreadyThere.push(error);
      continue;
    }
    newErrors.push({
      ...error,
      inPackageDeclaration,
      attribution: asked
        ? { ...attribution, symbol: { ...attribution.symbol, oldType } }
        : attribution,
    });
  }
  return {
    newErrors,
    alreadyThere,
    gone: base.errors.filter((error) => !targetKeys.has(keyOf(error))),
  };
}

/**
 * Every symbol of a changed package whose type differs between the two runs.
 *
 * The two sides hold the same app sources — both are copies of one working tree —
 * so an identifier is found again by its position, and a type that reads
 * differently at the same place is a type the upgrade changed rather than a
 * different piece of code.
 */
export function changedSymbolTypes(base: BaseReading, target: TargetReading): ChangedSymbolType[] {
  const found = new Map<string, ChangedSymbolType & { readonly locations: string[] }>();
  target.uses.forEach(({ file, line, reading: after }, index) => {
    const before = base.readings[index];
    if (before === undefined || before === null || before.type === after.type) return;
    const key = `${before.packageName.toLowerCase()}\u0000${after.name}`;
    const location = `${file}:${String(line)}`;
    const entry = found.get(key);
    if (entry !== undefined) {
      entry.locations.push(location);
      return;
    }
    found.set(key, {
      packageName: before.packageName,
      name: after.name,
      declaration: after.declaration,
      oldType: before.type,
      newType: after.type,
      locations: [location],
    });
  });
  return [...found.values()];
}
