/**
 * What one source file loads, and what it does that cannot be followed.
 *
 * Purely syntactic: the file is parsed, never run. {@link scanModule} returns
 * the specifiers it names and its *hazards* — constructs through which it could
 * load or read something no specifier names: a computed `require`, `eval`,
 * `createRequire`, a child process. One hazard in reachable code is enough to
 * make "nothing that changed is reachable" unprovable.
 *
 * *Anchors* (`__dirname`, `import.meta.url`) are kept apart. They are how a
 * package finds its own files at runtime, which only matters when that package
 * is one that changed; the caller knows that, this module does not.
 *
 * The limit of the method, stated plainly: JavaScript can hide a load from any
 * static reader (`const g = globalThis; g["ev" + "al"](code)`). Such code would
 * have to be reachable in the version already installed, because new reachable
 * code is itself a difference the comparison reports.
 */

import { ts } from "ts-morph";

import type { ResolveMode } from "./node-resolve.js";

/** One specifier, with every loader that may be asked for it. */
export interface ModuleReference {
  readonly specifier: string;
  readonly modes: readonly ResolveMode[];
  readonly line: number;
}

export interface Hazard {
  readonly line: number;
  readonly what: string;
}

export interface ModuleScan {
  readonly references: readonly ModuleReference[];
  readonly hazards: readonly Hazard[];
  /** Where the file asks for its own location. */
  readonly anchors: readonly Hazard[];
  /** The most `..` steps the file's string literals could climb. */
  readonly climbs: number;
}

/** Built-in modules that load or run code no specifier names. */
export const LOADER_BUILTINS: ReadonlySet<string> = new Set([
  "module",
  "vm",
  "child_process",
  "worker_threads",
  "cluster",
  "repl",
  "inspector",
  "inspector/promises",
  "test",
]);

/** Property names that reach Node's loader whatever object they hang off. */
const LOADER_PROPERTIES = new Set([
  "dlopen",
  "mainModule",
  "getBuiltinModule",
  "_linkedBinding",
  "createRequire",
  "_load",
  "_compile",
  "_resolveFilename",
]);

/** Objects whose computed members could be any of the above. */
const GLOBAL_OBJECTS = new Set([
  "globalThis",
  "global",
  "window",
  "self",
  "process",
  "module",
  "require",
]);

const SCRIPT_KINDS: Readonly<Record<string, ts.ScriptKind>> = {
  ".ts": ts.ScriptKind.TS,
  ".mts": ts.ScriptKind.TS,
  ".cts": ts.ScriptKind.TS,
  ".tsx": ts.ScriptKind.TSX,
  ".jsx": ts.ScriptKind.JSX,
};

function parse(fileName: string, text: string): ts.SourceFile {
  const extension = /\.[^./\\]+$/.exec(fileName)?.[0] ?? "";
  return ts.createSourceFile(
    fileName,
    text,
    ts.ScriptTarget.Latest,
    true,
    SCRIPT_KINDS[extension] ?? ts.ScriptKind.JS,
  );
}

/** The first syntax error, or `undefined`. The field is internal to the parser. */
function syntaxError(source: ts.SourceFile): string | undefined {
  const { parseDiagnostics } = source as unknown as {
    readonly parseDiagnostics?: readonly ts.DiagnosticWithLocation[];
  };
  if (parseDiagnostics === undefined) return "the parser did not report whether it succeeded";
  const first = parseDiagnostics[0];
  return first === undefined ? undefined : ts.flattenDiagnosticMessageText(first.messageText, " ");
}

/**
 * Scans one file.
 *
 * @param fileName Used for its extension, which selects the syntax.
 * @param text The file's content.
 * @param compiled Whether a compiler may sit between this file and Node, so an
 *   `import` may end up as a `require` and both sets of conditions apply.
 */
export function scanModule(fileName: string, text: string, compiled: boolean): ModuleScan {
  const source = parse(fileName, text);
  const references: ModuleReference[] = [];
  const hazards: Hazard[] = [];
  const anchors: Hazard[] = [];
  let climbs = 0;

  const lineOf = (node: ts.Node): number =>
    source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const hazard = (node: ts.Node, what: string): void => {
    hazards.push({ line: lineOf(node), what });
  };
  const refer = (node: ts.Node, specifier: string, mode: ResolveMode): void => {
    const modes: ResolveMode[] = compiled && mode === "import" ? ["import", "require"] : [mode];
    references.push({ specifier, modes, line: lineOf(node) });
  };

  const broken = syntaxError(source);
  if (broken !== undefined) {
    return {
      references,
      hazards: [{ line: 1, what: `the file could not be parsed (${broken})` }],
      anchors,
      climbs,
    };
  }

  const visitCall = (node: ts.CallExpression): void => {
    const [first] = node.arguments;
    const callee = node.expression;
    if (callee.kind === ts.SyntaxKind.ImportKeyword) {
      if (first !== undefined && ts.isStringLiteralLike(first)) refer(node, first.text, "import");
      else hazard(node, "a dynamic import() of a computed path");
    } else if (ts.isIdentifier(callee) && callee.text === "require") {
      if (first !== undefined && ts.isStringLiteralLike(first)) refer(node, first.text, "require");
      else hazard(node, "a require() of a computed path");
    } else if (ts.isPropertyAccessExpression(callee) && callee.name.text === "require") {
      hazard(node, "a require() through another object");
    }
  };

  const visitIdentifier = (node: ts.Identifier): void => {
    const { parent, text: name } = node;
    if (isMemberName(node)) return;
    if (name === "require") {
      const called = ts.isCallExpression(parent) && parent.expression === node;
      const main = ts.isPropertyAccessExpression(parent) && parent.name.text === "main";
      if (!called && !main && !ts.isTypeOfExpression(parent)) {
        hazard(node, "`require` used as a value");
      }
    } else if (name === "eval") {
      hazard(node, "eval");
    } else if (name === "Function" && !isHarmlessFunctionUse(node)) {
      hazard(node, "the Function constructor");
    } else if (name === "createRequire") {
      hazard(node, "createRequire");
    } else if ((name === "__dirname" || name === "__filename") && !ts.isTypeOfExpression(parent)) {
      anchors.push({ line: lineOf(node), what: name });
    }
  };

  const visitProperty = (node: ts.PropertyAccessExpression): void => {
    const name = node.name.text;
    const owner = node.expression;
    if (LOADER_PROPERTIES.has(name)) {
      hazard(node, `.${name}`);
    } else if (name === "binding" && ts.isIdentifier(owner) && owner.text === "process") {
      hazard(node, "process.binding");
    } else if (name === "constructor" && isFunctionValue(owner)) {
      hazard(node, "the Function constructor");
    } else if (ts.isMetaProperty(owner) && owner.keywordToken === ts.SyntaxKind.ImportKeyword) {
      if (name === "url" || name === "dirname" || name === "filename") {
        anchors.push({ line: lineOf(node), what: `import.meta.${name}` });
      } else if (name !== "main" && name !== "env") {
        hazard(node, `import.meta.${name}`);
      }
    }
  };

  const visitElement = (node: ts.ElementAccessExpression): void => {
    const owner = node.expression;
    if (!ts.isIdentifier(owner) || !GLOBAL_OBJECTS.has(owner.text)) return;
    const key = node.argumentExpression;
    if (!ts.isStringLiteralLike(key)) {
      hazard(node, `a computed member of ${owner.text}`);
    } else if (
      LOADER_PROPERTIES.has(key.text) ||
      ["eval", "Function", "require", "binding"].includes(key.text)
    ) {
      hazard(node, `${owner.text}["${key.text}"]`);
    }
  };

  const visitLiteral = (node: ts.Node, value: string): void => {
    if (isSpecifier(node)) return;
    if (/(^|[\\/])node_modules([\\/]|$)/.test(value)) {
      hazard(node, "a path into node_modules");
    } else if (/(^|[\\/])(package|package-lock|npm-shrinkwrap)\.json$/.test(value)) {
      hazard(node, `reading ${value} at runtime`);
    }
    climbs += value.split(/[\\/]/).filter((part) => part === "..").length;
  };

  // An explicit stack: minified code nests deeper than the call stack allows.
  const pending: ts.Node[] = [source];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (isErased(node)) continue;
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      if (clause?.isTypeOnly !== true && ts.isStringLiteralLike(node.moduleSpecifier)) {
        refer(node, node.moduleSpecifier.text, "import");
      }
    } else if (ts.isExportDeclaration(node)) {
      const from = node.moduleSpecifier;
      if (!node.isTypeOnly && from !== undefined && ts.isStringLiteralLike(from)) {
        refer(node, from.text, "import");
      }
    } else if (ts.isExternalModuleReference(node) && ts.isStringLiteralLike(node.expression)) {
      refer(node, node.expression.text, "require");
    } else if (ts.isCallExpression(node)) {
      visitCall(node);
    } else if (ts.isIdentifier(node)) {
      visitIdentifier(node);
    } else if (ts.isPropertyAccessExpression(node)) {
      visitProperty(node);
    } else if (ts.isElementAccessExpression(node)) {
      visitElement(node);
    } else if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddleOrTemplateTail(node)
    ) {
      visitLiteral(node, node.text);
    } else if (ts.isMetaProperty(node) && !ts.isPropertyAccessExpression(node.parent)) {
      if (node.keywordToken === ts.SyntaxKind.ImportKeyword) hazard(node, "import.meta as a value");
    } else if (ts.isJsxOpeningLikeElement(node) || ts.isJsxFragment(node)) {
      // The compiler adds an import of a runtime the file never names.
      hazard(node, "JSX, whose runtime import depends on the compiler");
    }
    ts.forEachChild(node, (child) => {
      pending.push(child);
    });
  }
  return { references, hazards, anchors, climbs };
}

/** Syntax that does not exist at runtime. */
function isErased(node: ts.Node): boolean {
  return (
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node))
  );
}

/** `x.name`, `{ name: … }`, `name() {}`: a label, not a use of the variable. */
function isMemberName(node: ts.Identifier): boolean {
  const { parent } = node;
  return (
    (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
    (ts.isPropertyAssignment(parent) && parent.name === node) ||
    (ts.isMethodDeclaration(parent) && parent.name === node) ||
    (ts.isPropertyDeclaration(parent) && parent.name === node) ||
    (ts.isAccessor(parent) && parent.name === node)
  );
}

/** `Function.prototype`, `x instanceof Function`, and `Function("return this")`. */
function isHarmlessFunctionUse(node: ts.Identifier): boolean {
  const { parent } = node;
  if (ts.isPropertyAccessExpression(parent)) return parent.name.text === "prototype";
  if (ts.isBinaryExpression(parent)) {
    return parent.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword;
  }
  if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) {
    const args = parent.arguments ?? [];
    const [body] = args;
    return (
      parent.expression === node &&
      args.length === 1 &&
      body !== undefined &&
      ts.isStringLiteralLike(body) &&
      body.text === "return this"
    );
  }
  return false;
}

/** An expression whose `.constructor` is `Function`, as far as syntax shows. */
function isFunctionValue(node: ts.Expression): boolean {
  let inner = node;
  while (ts.isParenthesizedExpression(inner)) inner = inner.expression;
  return (
    ts.isFunctionExpression(inner) ||
    ts.isArrowFunction(inner) ||
    (ts.isPropertyAccessExpression(inner) && inner.name.text === "constructor")
  );
}

/** Whether a literal names a module, which {@link ModuleReference} covers. */
function isSpecifier(node: ts.Node): boolean {
  const { parent } = node;
  if (
    ts.isImportDeclaration(parent) ||
    ts.isExportDeclaration(parent) ||
    ts.isExternalModuleReference(parent)
  ) {
    return true;
  }
  if (!ts.isCallExpression(parent) || parent.arguments[0] !== node) return false;
  const callee = parent.expression;
  return (
    callee.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(callee) && callee.text === "require")
  );
}

/**
 * Whether two versions of a file are the same program: equal but for comments
 * and formatting.
 *
 * The syntax trees are compared, not the text with its whitespace removed:
 * `return x` and `return⏎x` hold the same tokens and are different programs.
 * Anything short of certainty — a syntax error, another quote style — is `false`.
 */
export function isSameProgram(fileName: string, before: string, after: string): boolean {
  if (before === after) return true;
  const left = parse(fileName, before);
  const right = parse(fileName, after);
  if (syntaxError(left) !== undefined || syntaxError(right) !== undefined) return false;

  const pending: [ts.Node, ts.Node][] = [[left, right]];
  for (let pair = pending.pop(); pair !== undefined; pair = pending.pop()) {
    const [a, b] = pair;
    if (a.kind !== b.kind) return false;
    const childrenA = codeChildren(a, left);
    const childrenB = codeChildren(b, right);
    if (childrenA.length !== childrenB.length) return false;
    if (childrenA.length === 0 && a.getText(left) !== b.getText(right)) return false;
    for (const [at, child] of childrenA.entries()) {
      const other = childrenB[at];
      if (other === undefined) return false;
      pending.push([child, other]);
    }
  }
  return true;
}

/** Child nodes and tokens, without comments and optional statement semicolons. */
function codeChildren(node: ts.Node, source: ts.SourceFile): ts.Node[] {
  return node
    .getChildren(source)
    .filter(
      (child) =>
        !ts.isJSDoc(child) &&
        !(child.kind === ts.SyntaxKind.SemicolonToken && !ts.isForStatement(node)),
    );
}
