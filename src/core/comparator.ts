/**
 * API surface comparator.
 *
 * Compares two {@link ApiSurface} snapshots (old/installed vs new/candidate
 * version) and reports every difference that matters for existing callers:
 *
 * - **removed** exports — symbols present in the old surface but gone;
 * - **modified** exports — same name, but a signature change that is no
 *   longer compatible for existing callers (parameters, return types,
 *   type constraints, class members, enum members, ...);
 * - **renamed** exports — a removal + addition heuristic: one removed and
 *   one added export of the same kind with an identical signature (ignoring
 *   the export name and parameter names);
 * - **added** exports — reported for information; never breaking.
 *
 * Compatibility model (TypeScript-flavoured, syntactic):
 *
 * - *Parameters*: adding a required parameter, removing a parameter, making
 *   an optional parameter required, or changing a parameter's type are
 *   breaking. Adding an optional parameter is not. Parameter type changes
 *   are only reported when the new type is not a strict widening of the old
 *   one (`string` -> `string | number` is safe; `string` -> `number` or
 *   `string` -> `string | null` is breaking).
 * - *Return types*: a strict narrowing (`string | number` -> `string`) is
 *   safe for callers; a widening (`string` -> `string | number`) or an
 *   unrelated change is breaking.
 * - *Properties*: making a required property optional, or a readonly
 *   property mutable, is breaking; the reverse is not. A property type that
 *   loses union members is breaking (callers may rely on the wider type);
 *   gaining union members is not.
 * - *Enums*: removing a member is breaking; adding one is not (exhaustive
 *   switches are out of scope — behavioral analysis).
 * - *Type aliases*: expression changes are reported with the same
 *   narrowing/widening logic as return types.
 * - *Heritage*: changes to `extends`/`implements` lists are breaking.
 *
 * Type comparison is textual over the rendered type strings produced by the
 * extractor; unions are parsed at the top level (`|` outside `<`, `(`, `[`,
 * `{`). This is a heuristic, not a full type-theoretic subtyping check —
 * anything it cannot prove safe is reported as breaking.
 *
 * Out of scope (see docs/architecture.md): semantic versioning interpretation,
 * behavioral analysis, transitive dependency changes.
 */

import type {
  AddedChange,
  ApiExport,
  ApiSurface,
  BreakingChange,
  ClassSignature,
  ConstantSignature,
  EnumSignature,
  FunctionSignature,
  InterfaceSignature,
  Parameter,
  PropertySignature,
  RenamedChange,
  SurfaceChange,
  TypeAliasSignature,
  TypeSignature,
} from "../types.js";

/**
 * Compares two API surfaces and returns every detected difference.
 *
 * The result mixes {@link BreakingChange} entries (removed, modified,
 * renamed) with informational {@link AddedChange} entries; filter with
 * {@link isBreakingChange} to get only the breaking subset.
 *
 * Removed/modified/renamed changes follow the old surface's declaration
 * order; added changes follow the new surface's declaration order.
 *
 * @param oldSurface - The surface extracted from the installed version.
 * @param newSurface - The surface extracted from the candidate version.
 * @returns All detected changes (empty when the surfaces are compatible).
 */
export function compareSurfaces(oldSurface: ApiSurface, newSurface: ApiSurface): SurfaceChange[] {
  const oldByName = indexByName(oldSurface.exports);
  const newByName = indexByName(newSurface.exports);

  const changes: SurfaceChange[] = [];

  // Pass 1: walk the old surface in declaration order.
  for (const oldExport of oldSurface.exports) {
    const newExport = newByName.get(oldExport.name);
    if (newExport === undefined) {
      if (isMemberOfConstant(oldExport, newByName)) continue;
      changes.push(removedChange(oldExport));
      continue;
    }
    const description = describeSignatureDifference(oldExport, newExport);
    if (description !== undefined) {
      changes.push({
        category: "modified",
        symbol: oldExport.name,
        exportKind: newExport.kind,
        before: oldExport,
        after: newExport,
        description,
      });
    }
  }

  // Pass 2: additions, minus anything consumed as a rename in pass 3.
  const renamedNewNames = new Set<string>();
  const additions: AddedChange[] = [];
  for (const newExport of newSurface.exports) {
    if (oldByName.has(newExport.name) || renamedNewNames.has(newExport.name)) {
      continue;
    }
    additions.push(addedChange(newExport));
  }

  // Pass 3: rename heuristic — pair a removed export with an added export
  // of the same kind whose signatures are identical (ignoring the export
  // name and parameter names). Each side is consumed at most once; the
  // first match wins, so ambiguous renames degrade to remove + add.
  const removedChanges = changes.filter(
    (change): change is BreakingChange & { category: "removed" } => change.category === "removed",
  );
  // Signatures read from JavaScript carry no types, so most of them are identical.
  const comparable = oldSurface.basis === "javascript" ? [] : additions;
  const availableAdditions = new Map(comparable.map((change) => [change.symbol, change] as const));
  for (const removed of removedChanges) {
    for (const [name, added] of availableAdditions) {
      if (
        added.after.kind === removed.before.kind &&
        signaturesIdenticalForRename(removed.before, added.after)
      ) {
        const renamed: RenamedChange = {
          category: "renamed",
          previousName: removed.symbol,
          newName: name,
          exportKind: removed.before.kind,
          before: removed.before,
          after: added.after,
          description: `Export "${removed.symbol}" was renamed to "${name}" (identical signature)`,
        };
        renamedNewNames.add(name);
        availableAdditions.delete(name);
        const index = changes.indexOf(removed);
        if (index >= 0) {
          changes.splice(index, 1, renamed);
        }
        break;
      }
    }
  }

  return [...changes, ...additions.filter((change) => !renamedNewNames.has(change.symbol))];
}

/** True when a change is one of the breaking categories. */
export function isBreakingChange(change: SurfaceChange): change is BreakingChange {
  return change.category !== "added";
}

/** Splits a comparison result into breaking changes and informational additions. */
export function splitBreaking(changes: readonly SurfaceChange[]): {
  breaking: BreakingChange[];
  added: AddedChange[];
} {
  const breaking: BreakingChange[] = [];
  const added: AddedChange[] = [];
  for (const change of changes) {
    if (change.category === "added") {
      added.push(change);
    } else {
      breaking.push(change);
    }
  }
  return { breaking, added };
}

/** Counts the breaking changes in a comparison result. */
export function countBreakingChanges(changes: readonly SurfaceChange[]): number {
  return changes.filter(isBreakingChange).length;
}

// --- Change construction ---------------------------------------------------

function removedChange(exported: ApiExport): BreakingChange {
  return {
    category: "removed",
    symbol: exported.name,
    exportKind: exported.kind,
    before: exported,
    description: `Export "${exported.name}" (${exported.kind}) was removed`,
  };
}

function addedChange(exported: ApiExport): AddedChange {
  return {
    category: "added",
    symbol: exported.name,
    exportKind: exported.kind,
    after: exported,
    description: `Export "${exported.name}" (${exported.kind}) was added`,
  };
}

function indexByName(exports: readonly ApiExport[]): Map<string, ApiExport> {
  const map = new Map<string, ApiExport>();
  for (const exported of exports) {
    // Duplicate export names should not occur in a valid surface; keep the
    // first occurrence so comparisons stay deterministic.
    if (!map.has(exported.name)) {
      map.set(exported.name, exported);
    }
  }
  return map;
}

// --- Per-kind signature comparison -----------------------------------------

/**
 * Returns a human-readable description when `after` is not compatible with
 * `before` for existing callers, or `undefined` when the change is safe
 * (identical, or a provably non-breaking modification such as an added
 * optional parameter).
 */
function describeSignatureDifference(before: ApiExport, after: ApiExport): string | undefined {
  if (before.kind !== after.kind) {
    const called = calledAlike(before, after);
    if (called !== undefined) return joinDetails(before.name, called);
    return `Export "${before.name}" changed kind from ${before.kind} to ${after.kind}`;
  }
  switch (before.kind) {
    case "function": {
      const afterFn = after as FunctionSignature;
      // Empty subject: joinDetails already prefixes the export name.
      const details = describeFunctionDifference(before, afterFn, "");
      return joinDetails(before.name, details);
    }
    case "class": {
      const afterClass = after as ClassSignature;
      const details = describeClassDifference(before, afterClass);
      return joinDetails(before.name, details);
    }
    case "type": {
      const details = describeTypeDifference(before as TypeSignature, after as TypeSignature);
      return joinDetails(before.name, details);
    }
    case "constant": {
      const details = describeConstantDifference(
        before as ConstantSignature,
        after as ConstantSignature,
      );
      return joinDetails(before.name, details);
    }
  }
}

/**
 * What changed for a caller when a function became a constant that holds one.
 *
 * `undefined` when that is not what happened. The other way round stays a
 * break: a constant can have properties that the function does not have.
 */
function calledAlike(before: ApiExport, after: ApiExport): readonly string[] | undefined {
  if (before.kind !== "function" || after.kind !== "constant") return undefined;
  if (after.callable === undefined) return undefined;
  const { parameters, returnType } = after.callable;
  // `async` is how a function is written; the type it returns is compared.
  return describeFunctionDifference(before, { ...before, parameters, returnType }, "");
}

/** `f.version` of a namespace, now a property with the same type of the constant `f`. */
function isMemberOfConstant(before: ApiExport, after: ReadonlyMap<string, ApiExport>): boolean {
  const dot = before.name.lastIndexOf(".");
  if (dot === -1 || before.kind !== "constant") return false;
  const holder = after.get(before.name.slice(0, dot));
  if (holder?.kind !== "constant") return false;
  const members = holder.callable?.members ?? {};
  const name = before.name.slice(dot + 1);
  return Object.hasOwn(members, name) && members[name] === before.valueType;
}

function joinDetails(subject: string, details: readonly string[]): string | undefined {
  if (details.length === 0) {
    return undefined;
  }
  return `${subject}: ${details.join("; ")}`;
}

function describeFunctionDifference(
  before: FunctionSignature,
  after: FunctionSignature,
  subject: string,
): string[] {
  const prefix = subject.length > 0 ? `${subject} ` : "";
  const details: string[] = [];
  details.push(...describeParametersDifference(before.parameters, after.parameters, subject));

  if (before.isAsync !== after.isAsync) {
    details.push(
      `${prefix}async changed from ${before.isAsync} to ${after.isAsync} (return value shape changes)`,
    );
  }

  if (before.returnType !== after.returnType) {
    const relation = classifyTypeChange(before.returnType, after.returnType);
    if (relation === "widened" || relation === "changed") {
      details.push(
        `${prefix}return type changed from \`${before.returnType}\` to \`${after.returnType}\``,
      );
    }
    // A strict narrowing of the return type is safe for callers.
  }
  return details;
}

/**
 * Compares parameter lists positionally.
 *
 * Breaking: a removed parameter, a new required parameter, an optional
 * parameter becoming required, a rest-flag change, or a parameter type that
 * is not a strict widening. Safe: added optional parameters and widened
 * parameter types. Parameter names are ignored (callers use positions).
 *
 * @param subject - Prefix for each message (e.g. `method "resize"`,
 *   `constructor`); empty for top-level functions, where the caller already
 *   prefixes the export name.
 */
function describeParametersDifference(
  before: readonly Parameter[],
  after: readonly Parameter[],
  subject: string,
): string[] {
  const prefix = subject.length > 0 ? `${subject} ` : "";
  const details: string[] = [];
  const shared = Math.min(before.length, after.length);

  for (let i = 0; i < shared; i++) {
    const oldParam = before[i];
    const newParam = after[i];
    if (oldParam === undefined || newParam === undefined) {
      continue;
    }
    if (Boolean(oldParam.rest) !== Boolean(newParam.rest)) {
      details.push(
        `${prefix}parameter ${i + 1} changed from ${oldParam.rest ? "rest" : "positional"} to ${newParam.rest ? "rest" : "positional"}`,
      );
    }
    if (oldParam.optional && !newParam.optional) {
      details.push(`${prefix}parameter ${i + 1} ("${oldParam.name}") became required`);
    }
    if (oldParam.type !== newParam.type) {
      const relation = classifyTypeChange(oldParam.type, newParam.type);
      if (relation === "narrowed" || relation === "changed") {
        details.push(
          `${prefix}parameter ${i + 1} type changed from \`${oldParam.type}\` to \`${newParam.type}\``,
        );
      }
    }
  }

  if (after.length > before.length) {
    for (let i = before.length; i < after.length; i++) {
      const newParam = after[i];
      if (newParam !== undefined && !newParam.optional) {
        details.push(`${prefix}gained required parameter ${i + 1} ("${newParam.name}")`);
      }
    }
  } else if (before.length > after.length) {
    for (let i = after.length; i < before.length; i++) {
      const oldParam = before[i];
      if (oldParam !== undefined) {
        details.push(`${prefix}lost parameter ${i + 1} ("${oldParam.name}")`);
      }
    }
  }
  return details;
}

function describeClassDifference(before: ClassSignature, after: ClassSignature): string[] {
  const details: string[] = [];

  if (!arraysEqual(before.extends, after.extends)) {
    details.push(
      `extends changed from [${before.extends.join(", ")}] to [${after.extends.join(", ")}]`,
    );
  }
  if (!arraysEqual(before.implements, after.implements)) {
    details.push(
      `implements changed from [${before.implements.join(", ")}] to [${after.implements.join(", ")}]`,
    );
  }

  // Constructors: `new` call sites are the callers, so parameter rules apply.
  const beforeCtor = classConstructor(before);
  const afterCtor = classConstructor(after);
  if (beforeCtor === undefined || afterCtor === undefined) {
    if (beforeCtor !== undefined && afterCtor === undefined) {
      details.push("constructor was removed");
    } else if (beforeCtor === undefined && afterCtor !== undefined) {
      const requiredCount = afterCtor.parameters.filter((p) => !p.optional).length;
      if (requiredCount > 0) {
        details.push(
          `constructor gained ${requiredCount} required parameter(s) (existing \`new\` calls break)`,
        );
      }
    }
  } else {
    details.push(
      ...describeParametersDifference(beforeCtor.parameters, afterCtor.parameters, "constructor"),
    );
  }
  // Properties: keyed by name and static-ness.
  const oldProps = indexProperties(before.properties);
  const newProps = indexProperties(after.properties);
  for (const [key, oldProp] of oldProps) {
    const newProp = newProps.get(key);
    if (newProp === undefined) {
      details.push(`property "${oldProp.name}" was removed`);
      continue;
    }
    if (oldProp.readonly && !newProp.readonly) {
      details.push(`property "${oldProp.name}" is no longer readonly`);
    }
    if (!oldProp.optional && newProp.optional) {
      details.push(`property "${oldProp.name}" became optional`);
    }
    if (oldProp.type !== newProp.type) {
      // Properties sit in both read and write positions: narrowing breaks
      // writers, widening breaks readers. Any change is reported.
      details.push(
        `property "${oldProp.name}" type changed from \`${oldProp.type}\` to \`${newProp.type}\``,
      );
    }
  }
  for (const [key, newProp] of newProps) {
    if (!oldProps.has(key) && !newProp.optional) {
      details.push(`property "${newProp.name}" was added as required`);
    }
  }

  // Methods: keyed by name and static-ness; recurse into the function rules.
  const oldMethods = indexMethods(before.methods);
  const newMethods = indexMethods(after.methods);
  for (const [key, oldMethod] of oldMethods) {
    const newMethod = newMethods.get(key);
    if (newMethod === undefined) {
      details.push(`method "${oldMethod.name}" was removed`);
      continue;
    }
    details.push(...describeFunctionDifference(oldMethod, newMethod, `method "${oldMethod.name}"`));
  }
  // Methods added in `after` are safe for existing callers; nothing to report.
  return details;
}

function describeTypeDifference(before: TypeSignature, after: TypeSignature): string[] {
  const details: string[] = [];
  if (before.declaration !== after.declaration) {
    details.push(`declaration changed from ${before.declaration} to ${after.declaration}`);
    return details;
  }
  switch (before.declaration) {
    case "interface": {
      const oldInterface = before as InterfaceSignature;
      const newInterface = after as InterfaceSignature;
      if (!arraysEqual(oldInterface.extends, newInterface.extends)) {
        details.push(
          `extends changed from [${oldInterface.extends.join(", ")}] to [${newInterface.extends.join(", ")}]`,
        );
      }
      const oldMembers = indexProperties(oldInterface.members);
      const newMembers = indexProperties(newInterface.members);
      for (const [key, oldMember] of oldMembers) {
        const newMember = newMembers.get(key);
        if (newMember === undefined) {
          details.push(`member "${oldMember.name}" was removed`);
          continue;
        }
        if (oldMember.readonly && !newMember.readonly) {
          details.push(`member "${oldMember.name}" is no longer readonly`);
        }
        if (!oldMember.optional && newMember.optional) {
          details.push(`member "${oldMember.name}" became optional`);
        }
        if (oldMember.type !== newMember.type) {
          // Members are read and written: report any change.
          details.push(
            `member "${oldMember.name}" type changed from \`${oldMember.type}\` to \`${newMember.type}\``,
          );
        }
      }
      for (const [key, newMember] of newMembers) {
        if (!oldMembers.has(key) && !newMember.optional) {
          details.push(`member "${newMember.name}" was added as required`);
        }
      }
      return details;
    }
    case "type-alias": {
      const oldAlias = before as TypeAliasSignature;
      const newAlias = after as TypeAliasSignature;
      if (oldAlias.expression !== newAlias.expression) {
        // Aliases flow in both directions (values in, values out); report
        // narrowing and widening alike.
        details.push(
          `expression changed from \`${oldAlias.expression}\` to \`${newAlias.expression}\``,
        );
      }
      return details;
    }
    case "enum": {
      const oldEnum = before as EnumSignature;
      const newEnum = after as EnumSignature;
      for (const member of oldEnum.members) {
        if (!newEnum.members.includes(member)) {
          details.push(`enum member "${member}" was removed`);
        }
      }
      if (oldEnum.isConst !== newEnum.isConst) {
        details.push(`const-ness changed from ${oldEnum.isConst} to ${newEnum.isConst}`);
      }
      return details;
    }
  }
}

function describeConstantDifference(before: ConstantSignature, after: ConstantSignature): string[] {
  const details: string[] = [];
  if (before.valueType !== after.valueType) {
    // Constant values are read by callers; widening the declared type breaks
    // narrower assignments, and mutable (`let`) constants can also be
    // written. Report any change.
    details.push(`value type changed from \`${before.valueType}\` to \`${after.valueType}\``);
  }
  if (before.isMutable !== after.isMutable) {
    details.push(`mutability changed from ${before.isMutable} to ${after.isMutable}`);
  }
  return details;
}

// --- Type narrowing / widening heuristics -----------------------------------

/**
 * How a type string changed.
 *
 * - `"same"`: identical union member sets.
 * - `"narrowed"`: the new type is a strict subset of the old union members
 *   (e.g. `string | number` -> `string`).
 * - `"widened"`: the new type is a strict superset (e.g. `string` ->
 *   `string | null`).
 * - `"changed"`: not a subset relationship in either direction.
 */
export type TypeRelation = "same" | "narrowed" | "widened" | "changed";

/**
 * Classifies a type change by comparing top-level union members.
 *
 * Members are compared as opaque strings; unions are split on `|` characters
 * that sit outside `<...>`, `(...)`, `[...]` and `{...}`. Anything that is
 * not a strict subset/superset relationship is `"changed"`.
 */
export function classifyTypeChange(before: string, after: string): TypeRelation {
  const beforeMembers = new Set(splitTopLevelUnion(before));
  const afterMembers = new Set(splitTopLevelUnion(after));
  const added = [...afterMembers].filter((member) => !beforeMembers.has(member));
  const removed = [...beforeMembers].filter((member) => !afterMembers.has(member));
  if (added.length === 0 && removed.length === 0) {
    // Identical member sets (possibly reordered): unchanged.
    return "same";
  }
  if (removed.length > 0 && added.length === 0) {
    return "narrowed";
  }
  if (added.length > 0 && removed.length === 0) {
    return "widened";
  }
  return "changed";
}

/**
 * Splits a rendered type into top-level union members, respecting nesting
 * in `<`, `(`, `[`, `{` and string/quote characters.
 */
export function splitTopLevelUnion(type: string): string[] {
  const members: string[] = [];
  let depth = 0;
  let current = "";
  let quote: string | undefined;
  for (let i = 0; i < type.length; i++) {
    const char = type[i] as string;
    // Function-type arrows: `=>` is not a nesting close.
    if (char === "=" && type[i + 1] === ">") {
      current += "=>";
      i += 1;
      continue;
    }
    if (quote !== undefined) {
      current += char;
      if (char === quote) {
        quote = undefined;
      }
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      current += char;
      continue;
    }
    if (char === "<" || char === "(" || char === "[" || char === "{") {
      depth += 1;
    } else if (char === ">" || char === ")" || char === "]" || char === "}") {
      // Never let depth go negative: stray closers would otherwise
      // desynchronize the nesting count.
      depth = Math.max(0, depth - 1);
    }
    if (char === "|" && depth === 0) {
      members.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  members.push(current.trim());
  return members.filter((member) => member.length > 0);
}

// --- Rename heuristic --------------------------------------------------------

/**
 * True when two exports of the same kind have identical signatures,
 * ignoring the export name and parameter names (which carry no caller
 * semantics for positional arguments).
 */
function signaturesIdenticalForRename(before: ApiExport, after: ApiExport): boolean {
  return stableKey(before) === stableKey(after);
}

/**
 * Renders an export as a canonical string with all name information removed,
 * so two exports that differ only in naming compare equal.
 */
function stableKey(exported: ApiExport): string {
  switch (exported.kind) {
    case "function":
      return JSON.stringify({
        kind: exported.kind,
        parameters: exported.parameters.map((parameter) => ({
          type: parameter.type,
          optional: parameter.optional,
          rest: Boolean(parameter.rest),
        })),
        returnType: exported.returnType,
        isAsync: exported.isAsync,
      });
    case "class": {
      const ctor = classConstructor(exported);
      return JSON.stringify({
        kind: exported.kind,
        constructor:
          ctor === undefined
            ? null
            : {
                parameters: ctor.parameters.map((parameter) => ({
                  type: parameter.type,
                  optional: parameter.optional,
                  rest: Boolean(parameter.rest),
                })),
              },
        properties: exported.properties.map(propertyKey),
        methods: exported.methods.map((method) => ({
          name: method.name,
          parameters: method.parameters.map((parameter) => ({
            type: parameter.type,
            optional: parameter.optional,
            rest: Boolean(parameter.rest),
          })),
          returnType: method.returnType,
          isAsync: method.isAsync,
          isStatic: Boolean(method.isStatic),
        })),
        extends: [...exported.extends],
        implements: [...exported.implements],
      });
    }
    case "type":
      return JSON.stringify({ kind: exported.kind, ...typeBody(exported) });
    case "constant":
      return JSON.stringify({
        kind: exported.kind,
        valueType: exported.valueType,
        isMutable: exported.isMutable,
      });
  }
}

function typeBody(exported: TypeSignature): Record<string, unknown> {
  switch (exported.declaration) {
    case "interface":
      return {
        declaration: exported.declaration,
        members: exported.members.map(propertyKey),
        extends: [...exported.extends],
      };
    case "type-alias":
      return { declaration: exported.declaration, expression: exported.expression };
    case "enum":
      return {
        declaration: exported.declaration,
        isConst: exported.isConst,
        members: [...exported.members],
      };
  }
}

/** Property/member key that keeps the name (it is part of the contract) but drops position. */
function propertyKey(property: PropertySignature): Record<string, unknown> {
  return {
    name: property.name,
    type: property.type,
    readonly: property.readonly,
    optional: property.optional,
    isStatic: Boolean(property.isStatic),
  };
}

// --- Small helpers ------------------------------------------------------------

function arraysEqual(before: readonly string[], after: readonly string[]): boolean {
  return before.length === after.length && before.every((value, i) => value === after[i]);
}

/**
 * Returns a class's constructor signature, or `undefined` when it has none.
 *
 * Plain property access is unsafe here: surfaces that went through a JSON
 * cache round-trip lose `constructor` keys whose value was `undefined` (the
 * serializer drops undefined-valued keys), so `signature.constructor` would
 * resolve through the prototype chain to `Object.prototype.constructor`.
 */
function classConstructor(signature: ClassSignature): FunctionSignature | undefined {
  return Object.hasOwn(signature, "constructor") && signature.constructor !== undefined
    ? signature.constructor
    : undefined;
}

/**
 * Indexes properties/methods by name + static-ness so an instance member and
 * a static member with the same name do not collide.
 */
function indexProperties(properties: readonly PropertySignature[]): Map<string, PropertySignature> {
  const map = new Map<string, PropertySignature>();
  for (const property of properties) {
    map.set(`${property.name}#${Boolean(property.isStatic)}`, property);
  }
  return map;
}

function indexMethods(methods: readonly FunctionSignature[]): Map<string, FunctionSignature> {
  const map = new Map<string, FunctionSignature>();
  for (const method of methods) {
    map.set(`${method.name}#${Boolean(method.isStatic)}`, method);
  }
  return map;
}
