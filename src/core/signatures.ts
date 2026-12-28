/**
 * Signature builders for the API surface extractor.
 *
 * One declaration form in, one normalized {@link ApiExport} out. Keeping the
 * builders apart from the traversal in `extractor.ts` is what lets the
 * non-standard module forms in `module-forms.ts` (`export =`, CommonJS
 * `module.exports`, namespaces, default exports) reuse the exact same
 * normalization as ordinary ESM exports — a `export = fn` and an
 * `export function fn` must not look like two different APIs.
 *
 * Types are always rendered through the TypeScript checker, and a rendering
 * failure is reported in the {@link SkippedExportLog} rather than silently
 * becoming `unknown` (which would compare equal to everything).
 */

import { Node, SyntaxKind, ts } from "ts-morph";
import type {
  ClassDeclaration,
  EnumDeclaration,
  FunctionDeclaration,
  InterfaceDeclaration,
  JSDocTypedefTag,
  MethodDeclaration,
  MethodSignature,
  ParameterDeclaration,
  TypeAliasDeclaration,
  VariableDeclaration,
} from "ts-morph";

import type {
  ApiExport,
  CallableConstant,
  ClassSignature,
  ConstantSignature,
  EnumSignature,
  FunctionSignature,
  InterfaceSignature,
  Parameter,
  PropertySignature,
  SkippedExport,
  TypeAliasSignature,
} from "../types.js";

/**
 * Sink for the exports that could not be extracted.
 *
 * Threading a log instead of returning `undefined` on failure is what keeps a
 * partially-read package from looking like an empty — and therefore "safe" —
 * one.
 */
export interface SkippedExportLog {
  /** Records one export that was seen but not extracted. */
  readonly add: (entry: SkippedExport) => void;
}

/**
 * What is currently being rendered, so a rendering failure can name the
 * export it belongs to.
 */
export interface RenderContext {
  /** Name of the symbol whose type is being rendered. */
  readonly name: string;
  readonly log: SkippedExportLog;
  /** The namespaces being read right now, so that one that exports itself ends. */
  readonly within?: readonly Node[];
}

/** Derives a context for a differently-named symbol, keeping the same log. */
export function named(context: RenderContext, name: string | undefined): RenderContext {
  return { ...context, name: name ?? context.name };
}

export function toApiExport(
  declaration: Node | undefined,
  exportName: string,
  checker: ts.TypeChecker,
  context: RenderContext,
): ApiExport | undefined {
  if (Node.isFunctionDeclaration(declaration)) {
    return functionSignature(declaration, checker, named(context, nameOf(declaration)));
  }
  if (Node.isClassDeclaration(declaration)) {
    return classSignature(declaration, checker, context);
  }
  if (Node.isVariableDeclaration(declaration)) {
    // A `const`/`let` export is the one form whose exported name comes only
    // from the export statement (`export { value as NAME }`), so the exported
    // name wins over the declaration's own.
    return constantSignature(declaration, checker, named(context, exportName));
  }
  if (Node.isTypeAliasDeclaration(declaration)) {
    return typeAliasSignature(declaration, checker, context);
  }
  if (Node.isEnumDeclaration(declaration)) {
    return enumSignature(declaration);
  }
  if (Node.isJSDocTypedefTag(declaration)) {
    return jsdocTypedefSignature(declaration, exportName, checker, context);
  }
  return undefined;
}

/**
 * Renames an export to the name it is exported under.
 *
 * The builders name a signature after its declaration, which is right for
 * `export function greet` and wrong for `export { greet as hello }`,
 * `export default function greet` and every namespace member: the comparator
 * matches on the exported name, so that is the name the entry must carry.
 */
export function withExportName(api: ApiExport, name: string): ApiExport {
  return api.name === name ? api : ({ ...api, name } as ApiExport);
}

export function functionSignature(
  fn: FunctionDeclaration | MethodDeclaration | MethodSignature,
  checker: ts.TypeChecker,
  context: RenderContext,
  overrides: { name?: string; isMethod?: boolean; isStatic?: boolean } = {},
): FunctionSignature {
  const name = overrides.name ?? nameOf(fn) ?? "anonymous";
  const own = named(context, name);
  return {
    kind: "function",
    name,
    parameters: fn.getParameters().map((parameter) => parameterSignature(parameter, checker, own)),
    returnType: returnTypeText(fn, checker, own),
    isAsync: hasModifier(fn, SyntaxKind.AsyncKeyword),
    ...(overrides.isMethod === undefined ? {} : { isMethod: overrides.isMethod }),
    ...(overrides.isStatic === undefined ? {} : { isStatic: overrides.isStatic }),
  };
}

export function parameterSignature(
  parameter: ParameterDeclaration,
  checker: ts.TypeChecker,
  context: RenderContext,
): Parameter {
  const optional = parameter.isOptional();
  const own = named(context, nameOf(parameter));
  const type = stripTrailingUndefined(renderType(parameter.getType(), checker, own), optional);
  const base = {
    name: nameOf(parameter) ?? "arg",
    type,
    optional,
  };
  return parameter.isRestParameter() ? { ...base, rest: true } : base;
}

export function returnTypeText(
  fn: FunctionDeclaration | MethodDeclaration | MethodSignature,
  checker: ts.TypeChecker,
  context: RenderContext,
): string {
  try {
    return renderType(fn.getReturnType(), checker, context);
  } catch {
    // JavaScript functions without JSDoc (or odd declarations) can make the
    // checker throw; "unknown" keeps the surface comparable but is *not* a
    // real type, so it is reported instead of silently compared.
    context.log.add({
      kind: "unreadable-type",
      name: context.name,
      detail: `return type of ${context.name} could not be rendered`,
    });
    return "unknown";
  }
}

export function classSignature(
  cls: ClassDeclaration,
  checker: ts.TypeChecker,
  context: RenderContext,
): ClassSignature {
  const constructorDecl = cls.getConstructors()[0];
  const constructor =
    constructorDecl === undefined
      ? undefined
      : {
          kind: "function" as const,
          name: "constructor",
          parameters: constructorDecl
            .getParameters()
            .map((parameter) => parameterSignature(parameter, checker, context)),
          returnType: nameOf(cls) ?? "anonymous",
          isAsync: false,
          isMethod: true,
        };

  const staticNames = new Set<string>();
  for (const member of cls.getStaticMembers()) {
    const name = nameOf(member);
    if (name !== undefined) {
      staticNames.add(name);
    }
  }

  const properties: PropertySignature[] = [];
  const methods: FunctionSignature[] = [];

  // Instance members come from the instance type so that members inherited
  // from base classes are included.
  const instanceCompilerType = cls.getType().compilerType;
  for (const prop of cls.getType().getProperties()) {
    const name = prop.getName();
    if (name === "constructor" || name === "prototype") {
      continue;
    }
    const declaration = prop.getValueDeclaration();
    if (isPrivateOrProtected(declaration)) {
      continue;
    }
    // ts-morph's declared-type accessor is unreliable for JavaScript class
    // members, so ask the raw checker for the symbol's type by name.
    const symbol = checker.getPropertyOfType(instanceCompilerType, name);
    const type = symbol === undefined ? undefined : checker.getTypeOfSymbol(symbol);
    if (type === undefined) {
      continue;
    }
    const [callSignature] = type.getCallSignatures();
    if (callSignature !== undefined) {
      methods.push(
        methodSignature(name, declaration, callSignature, checker, staticNames.has(name), context),
      );
    } else {
      properties.push({
        name,
        type: stripTrailingUndefined(
          renderRawType(type, checker, named(context, name)),
          prop.isOptional(),
        ),
        readonly: hasModifier(declaration, SyntaxKind.ReadonlyKeyword),
        optional: prop.isOptional(),
        isStatic: false,
      });
    }
  }

  // Static members are not part of the instance type; read them from the AST.
  for (const member of cls.getStaticMembers()) {
    if (isPrivateOrProtected(member)) {
      continue;
    }
    const name = nameOf(member);
    if (name === undefined) {
      continue;
    }
    if (Node.isMethodDeclaration(member) || Node.isMethodSignature(member)) {
      methods.push(
        functionSignature(member, checker, named(context, name), {
          name,
          isMethod: true,
          isStatic: true,
        }),
      );
    } else if (Node.isPropertyDeclaration(member) || Node.isPropertySignature(member)) {
      properties.push({
        name,
        type: renderType(member.getType(), checker, named(context, name)),
        readonly: hasModifier(member, SyntaxKind.ReadonlyKeyword),
        optional: member.hasQuestionToken(),
        isStatic: true,
      });
    }
  }

  const extendsText = cls.getExtends()?.getText();
  return {
    kind: "class",
    name: nameOf(cls) ?? "anonymous",
    constructor,
    properties,
    methods,
    extends: extendsText === undefined ? [] : [extendsText],
    implements: cls.getImplements().map((expression) => expression.getText()),
  };
}

/**
 * Builds a method signature, preferring the AST declaration (parameter and
 * return-type information is richest there) and falling back to the raw call
 * signature for members that are not declared as methods.
 */
export function methodSignature(
  name: string,
  declaration: Node | undefined,
  signature: ts.Signature,
  checker: ts.TypeChecker,
  isStatic: boolean,
  context: RenderContext,
): FunctionSignature {
  const own = named(context, name);
  if (Node.isMethodDeclaration(declaration) || Node.isMethodSignature(declaration)) {
    return functionSignature(declaration, checker, own, { name, isMethod: true, isStatic });
  }
  return {
    kind: "function",
    name,
    parameters: signature.getParameters().map((symbol) => ({
      name: symbol.getName(),
      type: renderRawType(checker.getTypeOfSymbol(symbol), checker, named(own, symbol.getName())),
      optional: false,
    })),
    returnType: renderRawType(signature.getReturnType(), checker, own),
    isAsync: false,
    isMethod: true,
    isStatic,
  };
}

export function interfaceSignatureFromDeclarations(
  name: string,
  declarations: readonly InterfaceDeclaration[],
  checker: ts.TypeChecker,
  context: RenderContext,
): InterfaceSignature {
  const members: PropertySignature[] = [];
  const extendsTexts = new Set<string>();
  for (const declaration of declarations) {
    for (const prop of declaration.getProperties()) {
      const optional = prop.hasQuestionToken();
      members.push({
        name: prop.getName(),
        type: stripTrailingUndefined(
          renderType(prop.getType(), checker, named(context, prop.getName())),
          optional,
        ),
        readonly: hasModifier(prop, SyntaxKind.ReadonlyKeyword),
        optional,
        isStatic: false,
      });
    }
    for (const method of declaration.getMethods()) {
      members.push({
        name: method.getName(),
        type: methodTypeText(method, checker, named(context, method.getName())),
        readonly: false,
        optional: method.hasQuestionToken(),
        isStatic: false,
      });
    }
    for (const heritage of declaration.getExtends()) {
      extendsTexts.add(heritage.getText());
    }
  }
  return { kind: "type", declaration: "interface", name, members, extends: [...extendsTexts] };
}

/** Renders a method as a function-type string, e.g. `"(a: number) => boolean"`. */
export function methodTypeText(
  method: MethodDeclaration | MethodSignature,
  checker: ts.TypeChecker,
  context: RenderContext,
): string {
  const parameters = method.getParameters().map((parameter) => {
    const optional = parameter.isOptional();
    const prefix = parameter.isRestParameter() ? "..." : "";
    const question = optional ? "?" : "";
    const type = stripTrailingUndefined(
      renderType(parameter.getType(), checker, named(context, nameOf(parameter))),
      optional,
    );
    return `${prefix}${nameOf(parameter) ?? "arg"}${question}: ${type}`;
  });
  return `(${parameters.join(", ")}) => ${returnTypeText(method, checker, context)}`;
}

export function typeAliasSignature(
  alias: TypeAliasDeclaration,
  checker: ts.TypeChecker,
  context: RenderContext,
): TypeAliasSignature {
  // `InTypeAlias` renders the alias target instead of the alias name, which
  // also resolves chains (`type A = B; type B = string` -> `"string"`).
  const expression = renderRawType(
    alias.getType().compilerType,
    checker,
    context,
    ts.TypeFormatFlags.InTypeAlias,
  );
  return {
    kind: "type",
    declaration: "type-alias",
    name: nameOf(alias) ?? "anonymous",
    expression,
  };
}

export function enumSignature(declaration: EnumDeclaration): EnumSignature {
  return {
    kind: "type",
    declaration: "enum",
    name: declaration.getName(),
    isConst: declaration.isConstEnum(),
    members: declaration.getMembers().map((member) => member.getName()),
  };
}

export function constantSignature(
  declaration: VariableDeclaration,
  checker: ts.TypeChecker,
  context: RenderContext,
): ConstantSignature {
  const callable = callableOf(declaration, checker, context);
  return {
    kind: "constant",
    name: declaration.getName(),
    valueType: renderType(declaration.getType(), checker, context),
    isMutable: !isConstDeclaration(declaration),
    ...(callable === undefined ? {} : { callable }),
  };
}

/**
 * How a constant is called, when its type is exactly one function.
 *
 * With overloads, type parameters or `new` there is more than one way to use
 * it, and a parameter that cannot be read leaves the answer open. Then there is
 * no answer here, and the constant is compared by its type as before.
 */
function callableOf(
  declaration: VariableDeclaration,
  checker: ts.TypeChecker,
  context: RenderContext,
): CallableConstant | undefined {
  const type = declaration.getType();
  const [signature, ...others] = type.getCallSignatures();
  if (
    signature === undefined ||
    others.length > 0 ||
    type.getConstructSignatures().length > 0 ||
    signature.getTypeParameters().length > 0
  ) {
    return undefined;
  }
  let readable = true;
  const own: RenderContext = {
    ...context,
    log: {
      add: () => {
        readable = false;
      },
    },
  };
  const parameters: Parameter[] = [];
  for (const symbol of signature.getParameters()) {
    const parameter = symbol.getValueDeclaration();
    if (!Node.isParameterDeclaration(parameter)) return undefined;
    parameters.push(parameterSignature(parameter, checker, own));
  }
  const returnType = renderType(signature.getReturnType(), checker, own);
  const members: Record<string, string> = {};
  for (const property of type.getProperties()) {
    members[property.getName()] = renderRawType(
      checker.getTypeOfSymbol(property.compilerSymbol),
      checker,
      own,
    );
  }
  return readable ? { parameters, returnType, members } : undefined;
}

/** True when the variable is declared with `let`/`var` instead of `const`. */
export function isConstDeclaration(declaration: VariableDeclaration): boolean {
  try {
    const list = declaration.compilerNode.parent;
    if (list !== undefined && ts.isVariableDeclarationList(list)) {
      return (list.flags & ts.NodeFlags.Const) !== 0;
    }
  } catch {
    // Fall through to the conservative default below.
  }
  return true;
}

/**
 * Converts an exported JSDoc `@typedef` into a type-alias signature. The
 * typedef's type is rendered with `InTypeAlias` so the result matches what a
 * hand-written `type X = ...` alias would produce.
 */
export function jsdocTypedefSignature(
  tag: JSDocTypedefTag,
  name: string,
  checker: ts.TypeChecker,
  context: RenderContext,
): TypeAliasSignature {
  return {
    kind: "type",
    declaration: "type-alias",
    name,
    expression: renderRawType(
      tag.getType().compilerType,
      checker,
      named(context, name),
      ts.TypeFormatFlags.InTypeAlias,
    ),
  };
}

export function renderType(
  type: { compilerType: ts.Type },
  checker: ts.TypeChecker,
  context: RenderContext,
): string {
  return renderRawType(type.compilerType, checker, context);
}

/**
 * Renders a type, recording a failure in the log instead of only hiding it.
 *
 * `unknown` compares equal to every other `unknown`, so a type that could not
 * be rendered must be reported: a caller that only sees `"unknown"` cannot
 * tell a real `unknown` from a rendering failure.
 */
export function renderRawType(
  type: ts.Type,
  checker: ts.TypeChecker,
  context: RenderContext,
  formatFlags?: ts.TypeFormatFlags,
): string {
  try {
    const text = checker.typeToString(
      type,
      undefined,
      formatFlags ?? ts.TypeFormatFlags.NoTruncation,
    );
    // Where a file sits on this machine is not part of its type.
    return text.replace(/import\("[^"]*\/node_modules\//g, 'import("');
  } catch {
    context.log.add({
      kind: "unreadable-type",
      name: context.name,
      detail: `type of ${context.name} could not be rendered`,
    });
    return "unknown";
  }
}

/**
 * Normalization: optional parameters/properties render their type with a
 * trailing `| undefined` in JSDoc (`@param {number} [x]`) but not in
 * TypeScript (`x?: number`). Strip it so both spellings compare equal.
 */
export function stripTrailingUndefined(text: string, whenOptional: boolean): string {
  if (!whenOptional) {
    return text;
  }
  return text.replace(/\s*\|\s*undefined$/, "");
}

export function isPrivateOrProtected(declaration: Node | undefined): boolean {
  if (
    hasModifier(declaration, SyntaxKind.PrivateKeyword) ||
    hasModifier(declaration, SyntaxKind.ProtectedKeyword)
  ) {
    return true;
  }
  // ECMAScript private fields (`#field`) carry no modifier keyword.
  return (nameOf(declaration) ?? "").startsWith("#");
}

/**
 * Structural modifier check: `hasModifier` is available on most declaration
 * nodes but not on every one of them (e.g. `MethodSignature`), so probe for
 * it instead of narrowing on node kinds.
 */
export function hasModifier(declaration: unknown, modifier: ts.SyntaxKind): boolean {
  const candidate = declaration as { hasModifier?: (kind: ts.SyntaxKind) => boolean };
  return typeof candidate.hasModifier === "function" ? candidate.hasModifier(modifier) : false;
}

/** `getName()` throws for computed/symbol names; fall back gracefully. */
export function nameOf(declaration: unknown): string | undefined {
  const candidate = declaration as { getName?: () => string };
  if (typeof candidate.getName !== "function") {
    return undefined;
  }
  try {
    return candidate.getName();
  } catch {
    return undefined;
  }
}
