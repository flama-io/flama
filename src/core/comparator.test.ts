/**
 * Tests for the API surface comparator.
 *
 * Every scenario is expressed as a *pair* of fixture surfaces (old vs new),
 * covering all change categories: no change, removal, addition, parameter
 * change, return-type change, type-constraint change, class member changes,
 * enum changes, constant changes, renames, and narrowing/widening.
 */

import { describe, expect, it } from "vitest";

import {
  classifyTypeChange,
  compareSurfaces,
  countBreakingChanges,
  isBreakingChange,
  splitBreaking,
  splitTopLevelUnion,
} from "./comparator.js";
import type {
  ApiExport,
  ApiSurface,
  ClassSignature,
  ConstantSignature,
  EnumSignature,
  FunctionSignature,
  InterfaceSignature,
  PropertySignature,
  SurfaceChange,
  TypeAliasSignature,
} from "../types.js";

// --- Fixture builders ---------------------------------------------------------

function fn(
  name: string,
  parameters: FunctionSignature["parameters"],
  returnType: string,
  isAsync = false,
): FunctionSignature {
  return { kind: "function", name, parameters, returnType, isAsync };
}

function p(
  name: string,
  type: string,
  optional = false,
  rest = false,
): FunctionSignature["parameters"][number] {
  return { name, type, optional, rest };
}

function iface(
  name: string,
  members: InterfaceSignature["members"],
  extendsList: string[] = [],
): InterfaceSignature {
  return { kind: "type", declaration: "interface", name, members, extends: extendsList };
}

function alias(name: string, expression: string): TypeAliasSignature {
  return { kind: "type", declaration: "type-alias", name, expression };
}

function enm(name: string, members: string[], isConst = false): EnumSignature {
  return { kind: "type", declaration: "enum", name, members, isConst };
}

function konst(name: string, valueType: string, isMutable = false): ConstantSignature {
  return { kind: "constant", name, valueType, isMutable };
}

type ClassFields = {
  /** Renamed from `constructor`: an object literal's implicit prototype
   * `constructor` (Function) would otherwise conflict with the field type. */
  readonly ctor?: FunctionSignature | undefined;
  readonly properties?: readonly PropertySignature[];
  readonly methods?: readonly FunctionSignature[];
  readonly extends?: readonly string[];
  readonly implements?: readonly string[];
};

function cls(name: string, fields: ClassFields = {}): ClassSignature {
  return {
    kind: "class",
    name,
    constructor: fields.ctor,
    properties: fields.properties ?? [],
    methods: fields.methods ?? [],
    extends: fields.extends ?? [],
    implements: fields.implements ?? [],
  };
}

/** Name a change refers to (renames carry both the old and the new name). */
function nameOf(change: SurfaceChange): string {
  switch (change.category) {
    case "renamed":
      return change.newName;
    case "removed":
    case "modified":
    case "added":
      return change.symbol;
  }
}

function surface(packageName: string, version: string, exports: ApiExport[]): ApiSurface {
  return {
    packageName,
    version,
    exports,
    entryPoints: [],
    skipped: [],
    basis: "declarations",
  };
}

function pair(oldExports: ApiExport[], newExports: ApiExport[]) {
  return compareSurfaces(surface("pkg", "1.0.0", oldExports), surface("pkg", "2.0.0", newExports));
}

// --- Fixtures -----------------------------------------------------------------

const stableApi = [
  fn("greet", [p("name", "string")], "string"),
  iface("User", [
    { name: "id", type: "number", readonly: false, optional: false },
    { name: "email", type: "string", readonly: false, optional: true },
  ]),
  enm("Color", ["Red", "Green"]),
  konst("VERSION", "string"),
];

const identicalApi: ApiExport[] = [
  fn("greet", [p("name", "string")], "string"),
  iface("User", [
    { name: "id", type: "number", readonly: false, optional: false },
    { name: "email", type: "string", readonly: false, optional: true },
  ]),
  enm("Color", ["Red", "Green"]),
  konst("VERSION", "string"),
];

// --- Scenarios ----------------------------------------------------------------

describe("compareSurfaces", () => {
  it("reports nothing when the surfaces are identical", () => {
    expect(
      compareSurfaces(surface("pkg", "1.0.0", stableApi), surface("pkg", "2.0.0", identicalApi)),
    ).toEqual([]);
  });

  it("reports nothing when both surfaces are empty", () => {
    expect(pair([], [])).toEqual([]);
  });

  describe("removed exports", () => {
    it("detects a removed function and keeps its old signature", () => {
      const changes = pair(
        [fn("legacy", [p("id", "string")], "boolean"), fn("keep", [], "void")],
        [fn("keep", [], "void")],
      );
      expect(changes).toHaveLength(1);
      const [change] = changes;
      expect(change?.category).toBe("removed");
      expect(change).toMatchObject({ symbol: "legacy", exportKind: "function" });
      expect(change?.description).toContain("legacy");
      if (change?.category === "removed") {
        expect(change.before.kind).toBe("function");
      }
      expect(isBreakingChange(change!)).toBe(true);
    });

    it("detects removed types, constants and classes", () => {
      const changes = pair([iface("Old", []), konst("OLD_VERSION", "string"), cls("OldClass")], []);
      expect(changes.map((c) => [c.category, nameOf(c)])).toEqual([
        ["removed", "Old"],
        ["removed", "OLD_VERSION"],
        ["removed", "OldClass"],
      ]);
      expect(changes.every(isBreakingChange)).toBe(true);
    });
  });

  describe("added exports", () => {
    it("reports additions as informational, non-breaking changes", () => {
      const changes = pair(
        [fn("greet", [p("name", "string")], "string")],
        [
          fn("greet", [p("name", "string")], "string"),
          fn("shout", [p("name", "string")], "string"),
          alias("UserId", "string"),
        ],
      );
      expect(changes.map((c) => [c.category, nameOf(c)])).toEqual([
        ["added", "shout"],
        ["added", "UserId"],
      ]);
      expect(changes.every((c) => !isBreakingChange(c))).toBe(true);
      expect(countBreakingChanges(changes)).toBe(0);
      for (const change of changes) {
        if (change.category === "added") {
          expect(change.description).toContain(change.symbol);
          expect(change.after.kind).toBe(change.exportKind);
        }
      }
    });

    it("reports every export as added when the old surface was empty", () => {
      const changes = pair([], stableApi);
      expect(changes).toHaveLength(stableApi.length);
      expect(changes.every((c) => c.category === "added")).toBe(true);
    });
  });

  describe("parameter changes", () => {
    it("detects a gained required parameter", () => {
      const changes = pair(
        [fn("fetch", [p("url", "string")], "string")],
        [fn("fetch", [p("url", "string"), p("opts", "FetchOptions")], "string")],
      );
      expect(changes).toHaveLength(1);
      expect(changes[0]).toMatchObject({ category: "modified", symbol: "fetch" });
      expect(changes[0]?.description).toContain("gained required parameter");
      expect(isBreakingChange(changes[0]!)).toBe(true);
    });

    it("treats a gained optional parameter as safe", () => {
      const changes = pair(
        [fn("fetch", [p("url", "string")], "string")],
        [fn("fetch", [p("url", "string"), p("opts", "FetchOptions", true)], "string")],
      );
      expect(changes).toEqual([]);
    });

    it("detects a removed parameter", () => {
      const changes = pair(
        [fn("move", [p("x", "number"), p("y", "number")], "void")],
        [fn("move", [p("x", "number")], "void")],
      );
      expect(changes).toHaveLength(1);
      expect(changes[0]?.description).toContain("lost parameter");
    });

    it("detects an optional parameter becoming required", () => {
      const changes = pair(
        [fn("render", [p("node", "Node"), p("opts", "Opts", true)], "string")],
        [fn("render", [p("node", "Node"), p("opts", "Opts")], "string")],
      );
      expect(changes).toHaveLength(1);
      expect(changes[0]?.description).toContain("became required");
    });

    it("detects a narrowed parameter type but allows widening", () => {
      const narrowed = pair(
        [fn("parse", [p("input", "string | number")], "string")],
        [fn("parse", [p("input", "string")], "string")],
      );
      expect(narrowed).toHaveLength(1);
      expect(narrowed[0]?.description).toContain("parameter 1 type changed");

      const widened = pair(
        [fn("parse", [p("input", "string")], "string")],
        [fn("parse", [p("input", "string | number")], "string")],
      );
      expect(widened).toEqual([]);
    });

    it("detects an unrelated parameter type change", () => {
      const changes = pair(
        [fn("parse", [p("input", "string")], "void")],
        [fn("parse", [p("input", "Date")], "void")],
      );
      expect(changes).toHaveLength(1);
      expect(changes[0]?.description).toContain("parameter 1 type changed");
    });

    it("detects a rest-flag change", () => {
      const changes = pair(
        [fn("log", [p("parts", "string", false, true)], "void")],
        [fn("log", [p("parts", "string")], "void")],
      );
      expect(changes).toHaveLength(1);
      expect(changes[0]?.description).toContain("rest");
    });

    it("ignores parameter renames (positional arguments)", () => {
      const changes = pair(
        [fn("set", [p("key", "string")], "void")],
        [fn("set", [p("field", "string")], "void")],
      );
      expect(changes).toEqual([]);
    });
  });

  describe("return-type changes", () => {
    it("detects a widened return type", () => {
      const changes = pair([fn("load", [], "string")], [fn("load", [], "string | null")]);
      expect(changes).toHaveLength(1);
      expect(changes[0]?.description).toContain("return type changed");
      expect(isBreakingChange(changes[0]!)).toBe(true);
    });

    it("detects an unrelated return type change", () => {
      const changes = pair([fn("load", [], "string")], [fn("load", [], "number")]);
      expect(changes).toHaveLength(1);
    });

    it("treats a narrowed return type as safe", () => {
      const changes = pair([fn("load", [], "string | number")], [fn("load", [], "string")]);
      expect(changes).toEqual([]);
    });

    it("detects an async flip", () => {
      const changes = pair([fn("load", [], "string")], [fn("load", [], "string", true)]);
      expect(changes).toHaveLength(1);
      expect(changes[0]?.description).toContain("async");
    });
  });

  describe("type-constraint changes", () => {
    it("detects interface member removal", () => {
      const changes = pair(
        [
          iface("User", [
            { name: "id", type: "number", readonly: false, optional: false },
            { name: "email", type: "string", readonly: false, optional: false },
          ]),
        ],
        [iface("User", [{ name: "id", type: "number", readonly: false, optional: false }])],
      );
      expect(changes).toHaveLength(1);
      expect(changes[0]).toMatchObject({ category: "modified", symbol: "User" });
      expect(changes[0]?.description).toContain('member "email" was removed');
    });

    it("detects a changed member type", () => {
      const changes = pair(
        [iface("User", [{ name: "id", type: "number", readonly: false, optional: false }])],
        [iface("User", [{ name: "id", type: "string", readonly: false, optional: false }])],
      );
      expect(changes).toHaveLength(1);
      expect(changes[0]?.description).toContain('member "id" type changed');
    });

    it("detects a member becoming optional", () => {
      const changes = pair(
        [iface("User", [{ name: "id", type: "number", readonly: false, optional: false }])],
        [iface("User", [{ name: "id", type: "number", readonly: false, optional: true }])],
      );
      expect(changes).toHaveLength(1);
      expect(changes[0]?.description).toContain("became optional");
    });

    it("detects a required member being added", () => {
      const changes = pair(
        [iface("User", [{ name: "id", type: "number", readonly: false, optional: false }])],
        [
          iface("User", [
            { name: "id", type: "number", readonly: false, optional: false },
            { name: "role", type: "string", readonly: false, optional: false },
          ]),
        ],
      );
      expect(changes).toHaveLength(1);
      expect(changes[0]?.description).toContain('member "role" was added as required');
    });

    it("treats an optional member addition as safe", () => {
      const changes = pair(
        [iface("User", [{ name: "id", type: "number", readonly: false, optional: false }])],
        [
          iface("User", [
            { name: "id", type: "number", readonly: false, optional: false },
            { name: "email", type: "string", readonly: false, optional: true },
          ]),
        ],
      );
      expect(changes).toEqual([]);
    });

    it("detects changed interface heritage", () => {
      const changes = pair([iface("User", [], ["Base"])], [iface("User", [], ["Base", "Named"])]);
      expect(changes).toHaveLength(1);
      expect(changes[0]?.description).toContain("extends changed");
    });

    it("detects a widened type alias", () => {
      const changes = pair([alias("Id", "string")], [alias("Id", "string | number")]);
      expect(changes).toHaveLength(1);
      expect(changes[0]?.description).toContain("expression changed");
    });

    it("reports a narrowed type alias too (aliases flow both ways)", () => {
      const changes = pair([alias("Id", "string | number")], [alias("Id", "string")]);
      expect(changes).toHaveLength(1);
    });

    it("detects an interface turning into a type alias", () => {
      const changes = pair([iface("User", [])], [alias("User", "object")]);
      expect(changes).toHaveLength(1);
      expect(changes[0]?.description).toContain("declaration changed");
    });
  });

  describe("class changes", () => {
    const widgetConstructor: FunctionSignature = {
      kind: "function",
      name: "constructor",
      parameters: [p("size", "number")],
      returnType: "Widget",
      isAsync: false,
    };
    const widgetProperties: ClassSignature["properties"] = [
      { name: "label", type: "string", readonly: false, optional: false },
    ];
    const widgetMethods: FunctionSignature[] = [fn("resize", [p("size", "number")], "void", false)];

    const widgetV1 = cls("Widget", {
      ctor: widgetConstructor,
      properties: widgetProperties,
      methods: widgetMethods,
      extends: ["Base"],
      implements: ["Drawable"],
    });
    const widgetV2 = cls("Widget", {
      ctor: widgetConstructor,
      properties: widgetProperties,
      methods: [fn("resize", [p("size", "number"), p("mode", "string")], "void", false)],
      extends: ["Base"],
      implements: ["Drawable"],
    });

    it("detects a class method gaining a required parameter", () => {
      const changes = pair([widgetV1], [widgetV2]);
      expect(changes).toHaveLength(1);
      expect(changes[0]).toMatchObject({ category: "modified", symbol: "Widget" });
      expect(changes[0]?.description).toContain('method "resize"');
      expect(changes[0]?.description).toContain("gained required parameter");
    });

    it("detects a removed method", () => {
      const changes = pair(
        [widgetV1],
        [
          cls("Widget", {
            ctor: widgetV1.constructor,
            properties: widgetV1.properties,
            methods: [],
            extends: ["Base"],
            implements: ["Drawable"],
          }),
        ],
      );
      expect(changes).toHaveLength(1);
      expect(changes[0]?.description).toContain('method "resize" was removed');
    });

    it("detects a changed constructor signature", () => {
      const changes = pair(
        [widgetV1],
        [
          cls("Widget", {
            ctor: {
              kind: "function",
              name: "constructor",
              parameters: [p("size", "string")],
              returnType: "Widget",
              isAsync: false,
            },
            properties: widgetV1.properties,
            methods: widgetV1.methods,
            extends: ["Base"],
            implements: ["Drawable"],
          }),
        ],
      );
      expect(changes).toHaveLength(1);
      expect(changes[0]?.description).toContain("constructor");
      expect(changes[0]?.description).toContain("parameter 1 type changed");
    });

    it("detects a class gaining required constructor parameters", () => {
      const noCtor = cls("Widget");
      const withCtor = cls("Widget", {
        ctor: {
          kind: "function",
          name: "constructor",
          parameters: [p("id", "string")],
          returnType: "Widget",
          isAsync: false,
        },
      });
      const changes = pair([noCtor], [withCtor]);
      expect(changes).toHaveLength(1);
      expect(changes[0]?.description).toContain("constructor gained 1 required parameter");
    });

    it("detects property removal, optionality and readonly changes", () => {
      const changes = pair(
        [
          cls("Cfg", {
            properties: [
              { name: "host", type: "string", readonly: false, optional: false },
              { name: "port", type: "number", readonly: false, optional: false },
            ],
          }),
        ],
        [
          cls("Cfg", {
            properties: [
              { name: "host", type: "string", readonly: false, optional: true },
              { name: "extra", type: "boolean", readonly: true, optional: false },
            ],
          }),
        ],
      );
      const description = changes[0]?.description ?? "";
      expect(description).toContain('property "port" was removed');
      expect(description).toContain('property "host" became optional');
      expect(description).toContain('property "extra" was added as required');
    });

    it("detects readonly being dropped", () => {
      const changes = pair(
        [
          cls("Cfg", {
            properties: [{ name: "host", type: "string", readonly: true, optional: false }],
          }),
        ],
        [
          cls("Cfg", {
            properties: [{ name: "host", type: "string", readonly: false, optional: false }],
          }),
        ],
      );
      expect(changes).toHaveLength(1);
      expect(changes[0]?.description).toContain("no longer readonly");
    });

    it("detects changed heritage", () => {
      const changes = pair(
        [widgetV1],
        [
          cls("Widget", {
            ctor: widgetV1.constructor,
            properties: widgetV1.properties,
            methods: widgetV1.methods,
            extends: ["Other"],
            implements: ["Drawable"],
          }),
        ],
      );
      expect(changes).toHaveLength(1);
      expect(changes[0]?.description).toContain("extends changed");
    });

    it("treats an added method as safe", () => {
      const changes = pair(
        [widgetV1],
        [
          cls("Widget", {
            ctor: widgetV1.constructor,
            properties: widgetV1.properties,
            methods: [...widgetV1.methods, fn("clone", [], "Widget")],
            extends: ["Base"],
            implements: ["Drawable"],
          }),
        ],
      );
      expect(changes).toEqual([]);
    });
  });

  describe("enum and constant changes", () => {
    it("detects a removed enum member but allows additions", () => {
      const removed = pair([enm("Color", ["Red", "Green"])], [enm("Color", ["Red"])]);
      expect(removed).toHaveLength(1);
      expect(removed[0]?.description).toContain('enum member "Green" was removed');

      const added = pair([enm("Color", ["Red"])], [enm("Color", ["Red", "Green"])]);
      expect(added).toEqual([]);
    });

    it("detects const-ness changes on enums", () => {
      const changes = pair([enm("Color", ["Red"])], [enm("Color", ["Red"], true)]);
      expect(changes).toHaveLength(1);
      expect(changes[0]?.description).toContain("const-ness changed");
    });

    it("detects a changed constant value type", () => {
      const changes = pair([konst("PORT", "number")], [konst("PORT", "string")]);
      expect(changes).toHaveLength(1);
      expect(changes[0]?.description).toContain("value type changed");
    });

    it("detects a constant becoming mutable", () => {
      const changes = pair([konst("PORT", "number")], [konst("PORT", "number", true)]);
      expect(changes).toHaveLength(1);
      expect(changes[0]?.description).toContain("mutability changed");
    });
  });

  describe("kind changes", () => {
    it("detects a function turning into a constant", () => {
      const changes = pair([fn("flag", [], "boolean")], [konst("flag", "boolean")]);
      expect(changes).toHaveLength(1);
      expect(changes[0]?.description).toContain("changed kind from function to constant");
    });
  });

  describe("rename heuristic", () => {
    it("reports a renamed function as a single rename, not remove + add", () => {
      const changes = pair(
        [fn("fetchUser", [p("id", "string")], "User")],
        [fn("getUser", [p("identifier", "string")], "User")],
      );
      expect(changes).toHaveLength(1);
      expect(changes[0]).toMatchObject({
        category: "renamed",
        previousName: "fetchUser",
        newName: "getUser",
        exportKind: "function",
      });
      expect(changes[0]?.description).toContain("fetchUser");
      expect(isBreakingChange(changes[0]!)).toBe(true);
    });

    it("pairs renames by kind only across mixed additions", () => {
      const changes = pair(
        [fn("oldHelper", [], "void"), iface("OldType", [])],
        [fn("newHelper", [], "void"), iface("NewType", [])],
      );
      expect(changes.map((c) => c.category).sort()).toEqual(["renamed", "renamed"]);
    });

    it("does not rename when the signatures differ", () => {
      const changes = pair(
        [fn("fetchUser", [p("id", "string")], "User")],
        [fn("getUser", [p("id", "number")], "User")],
      );
      expect(changes.map((c) => c.category)).toEqual(["removed", "added"]);
    });

    it("does not rename across different kinds", () => {
      const changes = pair([fn("thing", [], "void")], [konst("thing", "void")]);
      expect(changes.map((c) => c.category)).toEqual(["modified"]);
    });

    it("does not consume an addition twice for ambiguous renames", () => {
      // Two identical removals, one identical addition: the first removal
      // pairs with the addition; the second removal stays a removal.
      const changes = pair(
        [fn("oldA", [], "void"), fn("oldB", [], "void")],
        [fn("newA", [], "void")],
      );
      const categories = changes.map((c) => c.category).sort();
      expect(categories).toEqual(["removed", "renamed"]);
      const removed = changes.find((c) => c.category === "removed");
      expect(removed).toMatchObject({ symbol: "oldB" });
    });
  });

  describe("ordering and splitting helpers", () => {
    it("keeps old-surface order for breaking changes and new-surface order for additions", () => {
      // Distinct signatures, so the rename heuristic does not fire.
      const changes = pair(
        [fn("alpha", [p("x", "string")], "void"), fn("zulu", [], "void")],
        [fn("zulu", [], "void"), fn("beta", [], "boolean")],
      );
      expect(changes.map((c) => [c.category, nameOf(c)])).toEqual([
        ["removed", "alpha"],
        ["added", "beta"],
      ]);
    });

    it("splits results into breaking and added buckets", () => {
      const changes = pair([fn("gone", [p("x", "string")], "void")], [fn("new", [], "boolean")]);
      const { breaking, added } = splitBreaking(changes);
      expect(breaking.map((c) => (c.category === "renamed" ? c.newName : c.symbol))).toEqual([
        "gone",
      ]);
      expect(added.map((c) => c.symbol)).toEqual(["new"]);
      expect(countBreakingChanges(changes)).toBe(1);
    });

    it("returns zero breaking changes for an addition-only diff", () => {
      const changes = pair([], [fn("brandNew", [], "void")]);
      expect(countBreakingChanges(changes)).toBe(0);
    });
  });
});

describe("classifyTypeChange", () => {
  it("reports same for identical or reordered unions", () => {
    expect(classifyTypeChange("string", "string")).toBe("same");
    expect(classifyTypeChange("string | number", "number | string")).toBe("same");
  });

  it("detects narrowing and widening", () => {
    expect(classifyTypeChange("string | number", "string")).toBe("narrowed");
    expect(classifyTypeChange("string", "string | number")).toBe("widened");
    expect(classifyTypeChange("string", "number")).toBe("changed");
    expect(classifyTypeChange("string | number", "string | boolean")).toBe("changed");
  });

  it("compares union members as opaque strings inside generics", () => {
    // Top-level split only: unions nested in <...> stay part of one member.
    expect(classifyTypeChange("Map<string, number | null>", "Map<string, number | null>")).toBe(
      "same",
    );
    expect(classifyTypeChange("Promise<A | B>", "Promise<A | B | C>")).toBe("changed");
    expect(classifyTypeChange("string | number", "string | number | boolean")).toBe("widened");
  });
});

describe("splitTopLevelUnion", () => {
  it("splits simple unions", () => {
    expect(splitTopLevelUnion("string | number | null")).toEqual(["string", "number", "null"]);
  });

  it("keeps nested types intact", () => {
    expect(splitTopLevelUnion("Array<string | number> | undefined")).toEqual([
      "Array<string | number>",
      "undefined",
    ]);
    expect(splitTopLevelUnion("((a: string) => void) | null")).toEqual([
      "((a: string) => void)",
      "null",
    ]);
  });

  it("handles non-union types as a single member", () => {
    expect(splitTopLevelUnion("string")).toEqual(["string"]);
    expect(splitTopLevelUnion("Record<string, unknown>")).toEqual(["Record<string, unknown>"]);
  });
});
