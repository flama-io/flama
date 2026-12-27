/**
 * Which incompatible changes exist when the code runs.
 *
 * Types are erased. `Uint8Array<ArrayBuffer>` in place of
 * `Uint8Array<ArrayBufferLike>` is a different text and the same program, while
 * a missing export or a new required parameter reaches every caller. The
 * comparison reports both, because it reads types as text; this module tells
 * them apart, so that the compiler can settle the first kind.
 */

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
  // A value of another type, or of the same type spelled another way: the text
  // does not say which.
  return false;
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
