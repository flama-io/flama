/**
 * Reads the public API of a package from its JavaScript.
 *
 * Used when there are no declarations to read, or when only one of the two
 * versions has them: comparing a declaration file with a JavaScript file would
 * invent changes, so then both sides are read here.
 *
 * What is read: exported names, functions and their parameters, classes and
 * their methods, primitive kinds (`string`, `number`), and the names inside an
 * exported plain object, one level deep. What is not: types, return values and
 * names that start with `_`. The result is marked `basis: "javascript"` so that
 * a report can say what was compared.
 *
 * TypeScript's checker does the reading, because it already understands
 * `module.exports = x`, `exports.a = b`, `x.member = y` and chains of `require`.
 * It cannot see exports that are built at run time (`exports[name] = …`,
 * `Object.assign(module.exports, …)`). Those are looked for separately and
 * reported as gaps: a name that was silently missed on one side would read as
 * "removed", and one missed on both as "nothing changed".
 *
 * Only the package's own files are followed. A dependency may be installed next
 * to one version and not next to the other, so anything that comes from one is
 * `any` on both sides.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";

import { Project, ts } from "ts-morph";

import type {
  ApiExport,
  FunctionSignature,
  Parameter,
  ResolvedEntryPoint,
  SkippedExport,
} from "../types.js";

/** What reading the JavaScript entry points produced. */
export interface JavaScriptSurface {
  readonly exports: readonly ApiExport[];
  readonly skipped: readonly SkippedExport[];
}

/** The type of a value whose kind could not be read. */
export const UNKNOWN_VALUE = "any";

const SCRIPT_EXTENSIONS = [".js", ".cjs", ".mjs"] as const;

/** Calls that receive an object and do not add members to it. */
const READ_ONLY_CALLS =
  /^(Object\.(keys|values|entries|freeze|seal|create|getOwnPropertyNames|getPrototypeOf|isFrozen)|console\.\w+|(util\.)?inherits|require\('util'\)\.inherits|require\("util"\)\.inherits)$/;

/** Whether a file can hold JavaScript this reader understands. */
export function isScriptFile(path: string): boolean {
  return (SCRIPT_EXTENSIONS as readonly string[]).includes(extname(path));
}

/** Whether a JavaScript file is written without `import` and `export`. */
export function isCommonJsFile(path: string): boolean {
  if (!isScriptFile(path) || extname(path) === ".mjs") return false;
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.ESNext);
  return !source.statements.some(
    (statement) =>
      ts.isImportDeclaration(statement) ||
      ts.isExportDeclaration(statement) ||
      ts.isExportAssignment(statement) ||
      (ts.canHaveModifiers(statement) &&
        (ts.getModifiers(statement) ?? []).some(
          (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
        )),
  );
}

/** Reads every JavaScript entry point into one flat list of exports. */
export function readJavaScriptSurface(entries: readonly ResolvedEntryPoint[]): JavaScriptSurface {
  const scripts = entries.filter((entry) => isScriptFile(entry.filePath));
  const exports = new Map<string, ApiExport>();
  const skipped: SkippedExport[] = [];
  if (scripts.length === 0) {
    skipped.push({ kind: "commonjs-export", name: "module.exports" });
    return { exports: [], skipped };
  }

  const reader = new Reader();
  for (const entry of scripts) {
    const qualify = (name: string): string =>
      entry.subpath === "." ? name : `${entry.subpath}:${name}`;
    const read = reader.readEntry(entry.filePath);
    for (const api of read.exports) {
      const name = qualify(api.name);
      if (!exports.has(name)) exports.set(name, { ...api, name });
    }
    for (const gap of read.gaps) {
      skipped.push({ kind: "commonjs-export", name: qualify(gap) });
    }
  }
  return { exports: [...exports.values()], skipped };
}

/** Collects what reading one entry point found. */
interface Findings {
  /** Names that may hide exports the reader could not see. */
  readonly gaps: Set<string>;
  /** `x.member = value` on the exported object, by member name. */
  readonly written: Map<string, ts.Expression>;
  /** Files and variables already looked at. */
  readonly seen: Set<unknown>;
}

class Reader {
  private readonly project: Project;

  constructor() {
    this.project = new Project({
      skipAddingFilesFromTsConfig: true,
      compilerOptions: {
        allowJs: true,
        checkJs: true,
        noEmit: true,
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        types: [],
      },
      resolutionHost: () => ({
        resolveModuleNames: (names, containingFile) =>
          names.map((name) => {
            const file = resolveOwnFile(name, containingFile);
            return file === undefined ? undefined : { resolvedFileName: file };
          }),
      }),
    });
  }

  private get checker(): ts.TypeChecker {
    return this.project.getTypeChecker().compilerObject;
  }

  readEntry(path: string): { exports: ApiExport[]; gaps: string[] } {
    this.project.addSourceFileAtPath(path);
    this.project.resolveSourceFileDependencies();
    const source = this.source(path);
    // `getSymbolAtLocation` answers for ES modules only; the binder's own symbol
    // is there for CommonJS too, once the checker has bound the file.
    const checker = this.checker;
    const module =
      source && (checker.getSymbolAtLocation(source) ?? (source as { symbol?: ts.Symbol }).symbol);
    if (source === undefined || module === undefined) {
      return { exports: [], gaps: ["module.exports"] };
    }

    const found: Findings = { gaps: new Set(), written: new Map(), seen: new Set() };
    const exports: ApiExport[] = [];
    const add = (api: ApiExport): void => {
      if (!exports.some((existing) => existing.name === api.name)) exports.push(api);
    };
    this.lookAtModule(source, found);

    const assigned = module.exports?.get(ts.InternalSymbolName.ExportEquals);
    if (assigned !== undefined) this.addRoot(assigned, source, found, add);
    for (const member of checker.getExportsOfModule(module)) {
      if (member.name !== ts.InternalSymbolName.ExportEquals && member.name !== "prototype") {
        this.addMember(member, "", source, found, add);
      }
    }
    // Members the checker does not connect to the export, as in
    // `const Socket = require("./socket"); Socket.Server = …`.
    for (const [name, value] of found.written) {
      if (isPublicName(name)) {
        add(this.describe(name, this.valueType(checker.getTypeAtLocation(value))));
      }
    }
    if (exports.length === 0) found.gaps.add("module.exports");
    return { exports, gaps: [...found.gaps] };
  }

  private source(path: string): ts.SourceFile | undefined {
    return this.project.getProgram().compilerObject.getSourceFile(path);
  }

  /** Adds what `module.exports = value` makes available. */
  private addRoot(
    assigned: ts.Symbol,
    source: ts.SourceFile,
    found: Findings,
    add: (api: ApiExport) => void,
  ): void {
    const type = this.valueType(this.checker.getTypeOfSymbol(assigned));
    if (isUnknown(type)) {
      found.gaps.add("module.exports");
      return;
    }
    this.lookAtValue(type, found);
    const parts = type.isUnion() ? type.types : [type];
    // `if (production) module.exports = a; else module.exports = b;`: only what
    // both have is certain to be there.
    const names = parts.map((part) => new Set(this.certainNames(part)));
    if (
      parts.some((part) => !isPrimitive(part)) &&
      names.some((own) => names.some((other) => [...own].some((name) => !other.has(name))))
    ) {
      found.gaps.add("module.exports");
    }
    const callable = parts.some(isCallable);
    const instance = !callable && parts.every((part) => this.isInstance(part));
    if (callable || (!instance && !this.isPlainObject(type))) {
      // What a default import or `require()` returns.
      add(this.describe("default", type));
    }
    if (!callable && !instance && !this.isPlainObject(type)) {
      if (!parts.every(isPrimitive)) found.gaps.add("module.exports");
      return;
    }
    for (const member of this.checker.getPropertiesOfType(type)) {
      if (member.name !== "prototype") this.addMember(member, "", source, found, add);
    }
  }

  /** Member names, without the ones the checker adds as "possibly missing". */
  private certainNames(type: ts.Type): string[] {
    return this.checker
      .getPropertiesOfType(type)
      .filter((member) => (member.flags & ts.SymbolFlags.Optional) === 0)
      .map(nameOf);
  }

  /** Adds one named member, and the names inside it when it is a plain object. */
  private addMember(
    member: ts.Symbol,
    prefix: string,
    at: ts.Node,
    found: Findings,
    add: (api: ApiExport) => void,
  ): void {
    const name = nameOf(member);
    if (!isPublicName(name)) return;
    const target =
      member.flags & ts.SymbolFlags.Alias ? this.checker.getAliasedSymbol(member) : member;
    const typeOnly = ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Interface;
    if (target.flags & typeOnly && !(target.flags & ts.SymbolFlags.Value)) return;

    const type = this.valueType(this.checker.getTypeOfSymbolAtLocation(target, at));
    const full = prefix + name;
    add(this.describe(full, type));
    if (prefix === "" && !isUnknown(type) && this.isPlainObject(type)) {
      const inner: Findings = { gaps: new Set(), written: new Map(), seen: new Set() };
      this.lookAtValue(type, inner);
      if (inner.gaps.size > 0) found.gaps.add(full);
      for (const child of this.checker.getPropertiesOfType(type)) {
        this.addMember(child, `${full}.`, at, found, add);
      }
    }
  }

  /** Drops the `undefined` of `exports.a = void 0; exports.a = a;`. */
  private valueType(type: ts.Type): ts.Type {
    const present = this.checker.getNonNullableType(type);
    return present.flags & ts.TypeFlags.Never ? this.checker.getAnyType() : present;
  }

  /** An object that only groups members: not callable, not an array, not an instance. */
  private isPlainObject(type: ts.Type): boolean {
    const parts = type.isUnionOrIntersection() ? type.types : [type];
    return parts.every(
      (part) =>
        (part.flags & ts.TypeFlags.Object) !== 0 &&
        !isCallable(part) &&
        (part.symbol?.declarations ?? []).some(
          (node) => ts.isObjectLiteralExpression(node) || ts.isSourceFile(node),
        ),
    );
  }

  /** `module.exports = new Thing()`, where `Thing` is the package's own class. */
  private isInstance(type: ts.Type): boolean {
    return (type.symbol?.declarations ?? []).some(
      (node) => ts.isClassLike(node) || ts.isFunctionLike(node),
    );
  }

  private describe(name: string, type: ts.Type): ApiExport {
    if (isUnknown(type)) {
      return { kind: "constant", name, valueType: UNKNOWN_VALUE, isMutable: false };
    }
    const [construct] = type.getConstructSignatures();
    const [call] = type.getCallSignatures();
    const instance = construct?.getReturnType() ?? this.instanceOfFunction(type);
    if (instance !== undefined) {
      const constructor = construct ?? call;
      return {
        kind: "class",
        name,
        constructor:
          constructor === undefined ? undefined : this.signature("constructor", constructor, true),
        properties: [],
        methods: this.methodsOf(instance),
        extends: [],
        implements: [],
      };
    }
    if (call !== undefined) return this.signature(name, call, false);
    return { kind: "constant", name, valueType: primitiveKind(type), isMutable: false };
  }

  /** `function Foo() { this.a = 1 }` with `Foo.prototype.b = …` is a class too. */
  private instanceOfFunction(type: ts.Type): ts.Symbol | undefined {
    const symbol = type.symbol as ts.Symbol | undefined;
    const isFunction = type.getCallSignatures().length > 0;
    return isFunction && symbol?.members !== undefined && symbol.members.size > 0
      ? symbol
      : undefined;
  }

  private methodsOf(instance: ts.Type | ts.Symbol): FunctionSignature[] {
    const members =
      "getProperties" in instance
        ? this.checker.getPropertiesOfType(instance)
        : [...(instance.members?.values() ?? [])];
    const methods: FunctionSignature[] = [];
    for (const member of members) {
      const name = nameOf(member);
      if (name === "constructor" || !isPublicName(name)) continue;
      const [call] = this.valueType(this.checker.getTypeOfSymbol(member)).getCallSignatures();
      if (call !== undefined) methods.push(this.signature(name, call, true));
    }
    return methods;
  }

  private signature(name: string, signature: ts.Signature, isMethod: boolean): FunctionSignature {
    return {
      kind: "function",
      name,
      parameters: signature.getParameters().map((parameter): Parameter => {
        const node = parameter.valueDeclaration;
        // The checker adds a rest parameter to a function that reads `arguments`.
        const rest =
          node === undefined || (ts.isParameter(node) && node.dotDotDotToken !== undefined);
        const base = {
          name: parameter.name.startsWith("__") ? "options" : parameter.name,
          type: UNKNOWN_VALUE,
          optional: true,
        };
        return rest ? { ...base, rest: true } : base;
      }),
      returnType: UNKNOWN_VALUE,
      isAsync: false,
      ...(isMethod ? { isMethod: true } : {}),
    };
  }

  /** Looks at the files, variables and classes an exported value is made of. */
  private lookAtValue(type: ts.Type, found: Findings): void {
    for (const part of type.isUnionOrIntersection() ? type.types : [type]) {
      for (const node of part.symbol?.declarations ?? []) {
        if (ts.isSourceFile(node)) this.lookAtModule(node, found);
        else this.lookAtHolder(node, found);
        if (ts.isClassLike(node) || ts.isFunctionLike(node)) this.lookForDynamicThis(node, found);
      }
    }
  }

  /** `this[name] = …` in a constructor adds members nobody can list. */
  private lookForDynamicThis(node: ts.Node, found: Findings): void {
    const visit = (child: ts.Node): void => {
      if (
        ts.isElementAccessExpression(child) &&
        child.expression.kind === ts.SyntaxKind.ThisKeyword &&
        !ts.isStringLiteralLike(child.argumentExpression) &&
        isWritten(child)
      ) {
        found.gaps.add("module.exports");
      }
      ts.forEachChild(child, visit);
    };
    visit(node);
  }

  /** Looks at every use of `exports` and `module.exports` in one module. */
  private lookAtModule(source: ts.SourceFile, found: Findings): void {
    if (found.seen.has(source)) return;
    found.seen.add(source);
    const visit = (node: ts.Node): void => {
      if (ts.isExportDeclaration(node) && node.exportClause === undefined) {
        this.follow(node.moduleSpecifier, source, found);
      }
      if (ts.isIdentifier(node) && this.isModuleObject(node)) {
        const { parent } = node;
        const isExports =
          (ts.isPropertyAccessExpression(parent) && parent.name.text === "exports") ||
          (ts.isElementAccessExpression(parent) &&
            ts.isStringLiteralLike(parent.argumentExpression) &&
            parent.argumentExpression.text === "exports");
        if (node.text === "exports") this.lookAtUse(node, "module.exports", found);
        else if (isExports) this.lookAtUse(parent, "module.exports", found);
        else if (isHandedOver(node)) found.gaps.add("module.exports");
      }
      // Members that come from a prototype swapped in at run time.
      if (swapsPrototype(node)) found.gaps.add("module.exports");
      ts.forEachChild(node, visit);
    };
    visit(source);
  }

  private follow(specifier: ts.Node | undefined, from: ts.SourceFile, found: Findings): void {
    if (specifier === undefined || !ts.isStringLiteralLike(specifier)) return;
    const file = resolveOwnFile(specifier.text, from.fileName);
    const next = file === undefined ? undefined : this.source(file);
    if (next === undefined) found.gaps.add(specifier.text);
    else this.lookAtModule(next, found);
  }

  /** Whether `exports` or `module` is Node's, not a parameter of a wrapper. */
  private isModuleObject(node: ts.Identifier): boolean {
    if (node.text !== "exports" && node.text !== "module") return false;
    const { parent } = node;
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
    if (ts.isPropertyAssignment(parent) && parent.name === node) return false;
    const declared = this.checker.getSymbolAtLocation(node)?.valueDeclaration;
    return !(
      declared !== undefined &&
      (ts.isParameter(declared) || ts.isVariableDeclaration(declared))
    );
  }

  /** Looks at the variable an object, function or class is kept in. */
  private lookAtHolder(value: ts.Node, found: Findings): void {
    if (ts.isFunctionDeclaration(value) || ts.isClassDeclaration(value)) {
      if (value.name !== undefined) this.lookAtVariable(value.name, found);
      return;
    }
    // `var app = module.exports = {}`: the variable may be further out.
    for (let node = value.parent; ; node = node.parent) {
      if (ts.isVariableDeclaration(node)) {
        if (ts.isIdentifier(node.name)) this.lookAtVariable(node.name, found);
        return;
      }
      if (ts.isBinaryExpression(node) && ts.isIdentifier(node.left)) {
        this.lookAtVariable(node.left, found);
      } else if (!ts.isBinaryExpression(node) && !ts.isParenthesizedExpression(node)) {
        return;
      }
    }
  }

  /** Looks at every use of one variable that holds the exported value. */
  private lookAtVariable(holder: ts.Identifier, found: Findings): void {
    if (holder.text === "exports") return;
    const symbol = this.checker.getSymbolAtLocation(holder);
    if (symbol === undefined || found.seen.has(symbol)) return;
    found.seen.add(symbol);
    const visit = (node: ts.Node): void => {
      if (
        ts.isIdentifier(node) &&
        node.text === holder.text &&
        this.checker.getSymbolAtLocation(node) === symbol
      ) {
        this.lookAtUse(node, holder.text, found);
      }
      ts.forEachChild(node, visit);
    };
    visit(holder.getSourceFile());
    // `const Socket = require("./socket")`: that module may add members too.
    const declaration = symbol.valueDeclaration;
    if (declaration !== undefined && ts.isVariableDeclaration(declaration)) {
      this.lookAtSource(declaration.initializer, found);
    }
  }

  /** Follows the expression a value came from: a `require` or another variable. */
  private lookAtSource(value: ts.Expression | undefined, found: Findings): void {
    if (value === undefined) return;
    if (ts.isIdentifier(value)) {
      if (value.text !== "undefined" && !this.isModuleObject(value)) {
        this.lookAtVariable(value, found);
      }
    } else if (
      ts.isCallExpression(value) &&
      ts.isIdentifier(value.expression) &&
      value.expression.text === "require"
    ) {
      this.follow(value.arguments[0], value.getSourceFile(), found);
    }
  }

  /** Looks at one use of the exported object for anything that adds members. */
  private lookAtUse(node: ts.Node, name: string, found: Findings): void {
    const { parent } = node;
    if (ts.isElementAccessExpression(parent) && parent.expression === node) {
      if (ts.isStringLiteralLike(parent.argumentExpression)) return;
      if (isWritten(parent)) found.gaps.add(name);
      return;
    }
    if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
      if (parent.name.text === "prototype") this.lookAtUse(parent, `${name}.prototype`, found);
      else if (isWritten(parent) && !name.endsWith(".prototype")) {
        found.written.set(parent.name.text, (parent.parent as ts.BinaryExpression).right);
      }
      return;
    }
    if (ts.isCallExpression(parent) && parent.expression !== node) {
      if (READ_ONLY_CALLS.test(parent.expression.getText())) return;
      if (
        parent.expression.getText() === "Object.defineProperty" &&
        parent.arguments[0] === node &&
        parent.arguments[1] !== undefined &&
        ts.isStringLiteralLike(parent.arguments[1])
      ) {
        return;
      }
      found.gaps.add(name);
      return;
    }
    if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      if (parent.left === node) this.lookAtSource(lastValue(parent), found);
      else if (ts.isIdentifier(parent.left)) this.lookAtVariable(parent.left, found);
      return;
    }
    // A second name for the same object: `var winston = exports`.
    for (let outer: ts.Node = parent; ; outer = outer.parent) {
      if (ts.isVariableDeclaration(outer) && ts.isIdentifier(outer.name)) {
        if (outer.initializer !== undefined && lastOf(outer.initializer) === node) {
          this.lookAtVariable(outer.name, found);
        }
        return;
      }
      if (!ts.isBinaryExpression(outer)) return;
    }
  }
}

/** `Object.setPrototypeOf(x, …)` and `x.__proto__ = …`, except between classes. */
function swapsPrototype(node: ts.Node): boolean {
  let target: ts.Expression | undefined;
  if (ts.isCallExpression(node) && /(^|\.)setPrototypeOf$/.test(node.expression.getText())) {
    target = node.arguments[0];
  } else if (
    ts.isPropertyAccessExpression(node) &&
    node.name.text === "__proto__" &&
    isWritten(node)
  ) {
    target = node.expression;
  }
  return target !== undefined && !/(^this$|\.prototype$)/.test(target.getText());
}

function nameOf(symbol: ts.Symbol): string {
  return ts.symbolName(symbol);
}

/** A leading underscore says "private" in JavaScript; `_` alone is a name. */
function isPublicName(name: string): boolean {
  return name === "_" || !/^[_#]/.test(name);
}

function isCallable(type: ts.Type): boolean {
  return type.getCallSignatures().length > 0 || type.getConstructSignatures().length > 0;
}

function isPrimitive(type: ts.Type): boolean {
  return primitiveKind(type) !== "object";
}

function lastOf(value: ts.Expression): ts.Expression {
  return ts.isBinaryExpression(value) ? lastValue(value) : value;
}

/** `a = b = value` ends in `value`. */
function lastValue(assignment: ts.BinaryExpression): ts.Expression {
  let value: ts.Expression = assignment.right;
  while (
    ts.isParenthesizedExpression(value) ||
    (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.EqualsToken)
  ) {
    value = ts.isBinaryExpression(value) ? value.right : value.expression;
  }
  return value;
}

function isWritten(node: ts.Expression): boolean {
  return (
    ts.isBinaryExpression(node.parent) &&
    node.parent.left === node &&
    node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
  );
}

/** `f(module)` and `x = module` let other code replace the exports. */
function isHandedOver(node: ts.Identifier): boolean {
  const { parent } = node;
  return (
    (ts.isCallExpression(parent) && parent.expression !== node) ||
    (ts.isVariableDeclaration(parent) && parent.initializer === node) ||
    (ts.isBinaryExpression(parent) &&
      parent.right === node &&
      parent.operatorToken.kind === ts.SyntaxKind.EqualsToken)
  );
}

function isUnknown(type: ts.Type): boolean {
  return (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0;
}

/** `string` for `"1.2.3"`: a new version number is not a new API. */
function primitiveKind(type: ts.Type): string {
  const kinds = new Set(
    (type.isUnion() ? type.types : [type]).map((part) => {
      if (part.flags & ts.TypeFlags.StringLike) return "string";
      if (part.flags & ts.TypeFlags.NumberLike) return "number";
      if (part.flags & ts.TypeFlags.BooleanLike) return "boolean";
      if (part.flags & ts.TypeFlags.BigIntLike) return "bigint";
      if (part.flags & ts.TypeFlags.ESSymbolLike) return "symbol";
      return "object";
    }),
  );
  return [...kinds].sort().join(" | ");
}

/** Resolves a relative specifier the way `require` does; nothing else. */
function resolveOwnFile(specifier: string, importer: string): string | undefined {
  if (!/^\.\.?(\/|$)/.test(specifier)) return undefined;
  const target = resolve(dirname(importer), specifier);
  return asScript(target) ?? asDirectory(target);
}

function asScript(target: string): string | undefined {
  return [target, ...SCRIPT_EXTENSIONS.map((extension) => target + extension)].find(
    (path) => isScriptFile(path) && existsSync(path) && statSync(path).isFile(),
  );
}

function asDirectory(directory: string): string | undefined {
  try {
    const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as {
      main?: unknown;
    };
    if (typeof manifest.main === "string") {
      const main = resolve(directory, manifest.main);
      const file = asScript(main) ?? asScript(join(main, "index"));
      if (file !== undefined) return file;
    }
  } catch {
    // No manifest: the index file is the entry.
  }
  return asScript(join(directory, "index"));
}
