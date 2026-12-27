/**
 * Which incompatible changes exist when the code runs.
 *
 * Types are erased. `Uint8Array<ArrayBuffer>` in place of
 * `Uint8Array<ArrayBufferLike>` is a different text and the same program, while
 * a missing export or a new required parameter reaches every caller. The
 * comparison reports both, because it reads types as text; this module tells
 * them apart, so that the compiler can settle the first kind.
 */

import { ts } from "ts-morph";

import type { ApiExport, BreakingChange, FunctionSignature, Parameter } from "../types.js";

/** Whether a change can be seen by code that is already compiled. */
export function changesRuntime(change: BreakingChange): boolean {
  if (change.category !== "modified") {
    // A type has no name left to miss at run time. An enum does.
    return !isErased(change.before);
  }
  const { before, after } = change;
  if (isErased(before) && isErased(after)) return false;
  if (before.kind !== after.kind) return true;
  if (before.kind === "function" && after.kind === "function") return callChanged(before, after);
  if (before.kind === "class" && after.kind === "class") {
    const members = (names: readonly { name: string; isStatic?: boolean }[]): Set<string> =>
      new Set(names.map((member) => `${member.isStatic === true ? "static " : ""}${member.name}`));
    const kept = members([...after.properties, ...after.methods]);
    if ([...members([...before.properties, ...before.methods])].some((name) => !kept.has(name))) {
      return true;
    }
    const later = new Map(
      after.methods.map((method) => [`${String(method.isStatic === true)}${method.name}`, method]),
    );
    return (
      constructorChanged(before.constructor, after.constructor) ||
      before.methods.some((method) => {
        const next = later.get(`${String(method.isStatic === true)}${method.name}`);
        return next !== undefined && callChanged(method, next);
      })
    );
  }
  if (before.kind === "type" && after.kind === "type") {
    // Only enums get here.
    if (before.declaration !== "enum" || after.declaration !== "enum") return true;
    return before.members.some((member) => !after.members.includes(member));
  }
  if (before.kind === "constant" && after.kind === "constant") {
    return valueChanged(before.valueType, after.valueType);
  }
  return false;
}

/**
 * Whether a constant's type says its value is another one.
 *
 * Most differences are the same type spelled another way, and the text does not
 * say which. A member that is gone and a string that became a number are clear.
 */
function valueChanged(before: string, after: string): boolean {
  const [had, has] = [membersOf(before), membersOf(after)];
  if (had !== undefined && has !== undefined) return [...had].some((name) => !has.has(name));
  const [was, is] = [primitiveOf(before), primitiveOf(after)];
  return was !== undefined && is !== undefined && was !== is;
}

/** The names in an object type written out in full, such as `{ a: string }`. */
function membersOf(type: string): ReadonlySet<string> | undefined {
  const source = ts.createSourceFile("type.ts", `type T = ${type};`, ts.ScriptTarget.Latest);
  const [statement] = source.statements;
  if (statement === undefined || !ts.isTypeAliasDeclaration(statement)) return undefined;
  if (!ts.isTypeLiteralNode(statement.type)) return undefined;
  const names = new Set<string>();
  for (const member of statement.type.members) {
    // An index signature or a computed name may stand for any member.
    if (member.name === undefined || ts.isComputedPropertyName(member.name)) return undefined;
    names.add(member.name.getText(source).replace(/^["']|["']$/g, ""));
  }
  return names;
}

/** The primitive a type is, or is a literal of. */
function primitiveOf(type: string): string | undefined {
  const text = type.trim();
  if (/^(string|number|boolean|bigint|symbol)$/.test(text)) return text;
  if (/^("[^"]*"|'[^']*')$/.test(text)) return "string";
  if (/^-?\d[\d.e+-]*$/i.test(text)) return "number";
  return /^(true|false)$/.test(text) ? "boolean" : undefined;
}

/** Interfaces and aliases leave nothing behind when compiled. */
function isErased(api: ApiExport): boolean {
  return api.kind === "type" && api.declaration !== "enum";
}

function callChanged(before: FunctionSignature, after: FunctionSignature): boolean {
  return before.isAsync !== after.isAsync || argumentsChanged(before.parameters, after.parameters);
}

/** `constructor` is also a property of every object, so it is checked for being one of ours. */
function constructorChanged(before: unknown, after: unknown): boolean {
  const parametersOf = (value: unknown): readonly Parameter[] =>
    typeof value === "object" && value !== null && "parameters" in value
      ? (value as FunctionSignature).parameters
      : [];
  return argumentsChanged(parametersOf(before), parametersOf(after));
}

/** Whether arguments an existing call passes, or leaves out, mean something else. */
function argumentsChanged(before: readonly Parameter[], after: readonly Parameter[]): boolean {
  if (after.length < before.length) return true;
  return after.some((parameter, index) => {
    const earlier = before[index];
    if (earlier === undefined) return !parameter.optional && parameter.rest !== true;
    return (
      Boolean(earlier.rest) !== Boolean(parameter.rest) || (earlier.optional && !parameter.optional)
    );
  });
}
