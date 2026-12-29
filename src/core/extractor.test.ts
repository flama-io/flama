/**
 * Tests for the API surface extractor.
 *
 * The extractor is verified against two fixture packages under
 * `tests/fixtures/`:
 * - `fixture-typed`: a package with TypeScript declarations (`.d.ts`)
 *   covering re-exports, alias chains, interfaces, classes with inheritance
 *   and statics, constants and enums.
 * - `fixture-jsdoc`: a plain JavaScript package whose types come entirely
 *   from JSDoc comments.
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ExtractionError, extractApiSurface } from "./extractor.js";
import type {
  ApiExport,
  ApiSurface,
  ClassSignature,
  ConstantSignature,
  EnumSignature,
  FunctionSignature,
  InterfaceSignature,
  PropertySignature,
  TypeAliasSignature,
} from "../types.js";

const FIXTURES_DIR = resolve(import.meta.dirname, "../../tests/fixtures");
const TYPED_FIXTURE = resolve(FIXTURES_DIR, "fixture-typed");
const JSDOC_FIXTURE = resolve(FIXTURES_DIR, "fixture-jsdoc");

/** Finds an export by name and narrows it to the expected kind. */
function getExport<K extends ApiExport["kind"]>(
  surface: ApiSurface,
  kind: K,
  name: string,
): Extract<ApiExport, { kind: K }> {
  const found = surface.exports.find((api) => api.kind === kind && api.name === name);
  if (found === undefined) {
    throw new Error(
      `Expected ${kind} export "${name}" but it was not found in: ${surface.exports.map((e) => `${e.kind}:${e.name}`).join(", ")}`,
    );
  }
  return found as Extract<ApiExport, { kind: K }>;
}

function getProperty(
  signature: ClassSignature | InterfaceSignature,
  name: string,
): PropertySignature {
  const list = "members" in signature ? signature.members : signature.properties;
  const found = list.find((property) => property.name === name);
  if (found === undefined) {
    throw new Error(`Property "${name}" not found`);
  }
  return found;
}

describe("extractApiSurface: typed fixture (TypeScript declarations)", () => {
  it("reads package name and version from package.json", async () => {
    const surface = await extractApiSurface(TYPED_FIXTURE);
    expect(surface.packageName).toBe("fixture-typed");
    expect(surface.version).toBe("1.2.3");
  });

  it("extracts function signatures with parameter names, types and optionality", async () => {
    const surface = await extractApiSurface(TYPED_FIXTURE);
    const greet = getExport(surface, "function", "greet") as FunctionSignature;
    expect(greet.parameters).toEqual([
      { name: "name", type: "string", optional: false },
      { name: "greeting", type: "string", optional: true },
    ]);
    expect(greet.returnType).toBe("string");
    expect(greet.isAsync).toBe(false);
  });

  it("extracts functions with object and promise types", async () => {
    const surface = await extractApiSurface(TYPED_FIXTURE);
    const fetchUser = getExport(surface, "function", "fetchUser") as FunctionSignature;
    expect(fetchUser.parameters).toEqual([
      { name: "id", type: "number", optional: false },
      { name: "opts", type: "FetchOptions", optional: false },
    ]);
    expect(fetchUser.returnType).toBe("Promise<User>");
  });

  it("marks rest parameters", async () => {
    const surface = await extractApiSurface(TYPED_FIXTURE);
    const formatValue = getExport(surface, "function", "formatValue") as FunctionSignature;
    expect(formatValue.parameters).toEqual([
      { name: "value", type: "string", optional: false },
      { name: "rest", type: "number[]", optional: true, rest: true },
    ]);
  });

  it("extracts class constructors, members, inheritance and statics", async () => {
    const surface = await extractApiSurface(TYPED_FIXTURE);
    const calculator = getExport(surface, "class", "Calculator") as ClassSignature;
    expect(calculator.name).toBe("Calculator");
    expect(calculator.extends).toEqual(["BaseMath"]);
    expect(calculator.implements).toEqual(["Named"]);

    // Constructor
    expect(calculator.constructor).toBeDefined();
    expect(calculator.constructor?.name).toBe("constructor");
    expect(calculator.constructor?.parameters).toEqual([
      { name: "precision", type: "number", optional: true },
    ]);
    expect(calculator.constructor?.returnType).toBe("Calculator");
    expect(calculator.constructor?.isMethod).toBe(true);

    // Own + inherited instance properties
    const name = getProperty(calculator, "name");
    expect(name.type).toBe("string");
    expect(name.optional).toBe(false);
    expect(name.isStatic).toBe(false);
    const count = getProperty(calculator, "count");
    expect(count.type).toBe("number");
    const version = getProperty(calculator, "version");
    expect(version.readonly).toBe(true);
    expect(version.type).toBe("string");
    // Inherited from BaseMath
    const base = getProperty(calculator, "base");
    expect(base.readonly).toBe(true);
    expect(base.type).toBe("number");

    // Instance and static methods
    const add = calculator.methods.find((method) => method.name === "add");
    expect(add).toBeDefined();
    expect(add?.parameters).toEqual([
      { name: "a", type: "number", optional: false },
      { name: "b", type: "number", optional: false },
    ]);
    expect(add?.returnType).toBe("number");
    expect(add?.isMethod).toBe(true);
    expect(add?.isStatic).toBe(false);

    // Inherited method
    const scale = calculator.methods.find((method) => method.name === "scale");
    expect(scale).toBeDefined();
    expect(scale?.returnType).toBe("number");

    const reset = calculator.methods.find((method) => method.name === "reset");
    expect(reset?.returnType).toBe("void");

    const create = calculator.methods.find((method) => method.name === "create");
    expect(create).toBeDefined();
    expect(create?.isStatic).toBe(true);
    expect(create?.parameters).toEqual([{ name: "precision", type: "number", optional: true }]);
  });

  it("extracts interface members with optional and readonly flags", async () => {
    const surface = await extractApiSurface(TYPED_FIXTURE);
    const user = getExport(surface, "type", "User") as InterfaceSignature;
    expect(user.declaration).toBe("interface");

    const id = getProperty(user, "id");
    expect(id.type).toBe("number");
    expect(id.optional).toBe(false);

    const email = getProperty(user, "email");
    expect(email.type).toBe("string");
    expect(email.optional).toBe(true);
    // Trailing `| undefined` from the optional marker is normalized away.
    expect(email.type).not.toContain("undefined");

    const createdAt = getProperty(user, "createdAt");
    expect(createdAt.readonly).toBe(true);
    expect(createdAt.type).toBe("Date");
  });

  it("resolves type aliases through alias chains", async () => {
    const surface = await extractApiSurface(TYPED_FIXTURE);
    const userId = getExport(surface, "type", "UserId") as TypeAliasSignature;
    expect(userId.declaration).toBe("type-alias");
    expect(userId.expression).toBe("string | number");

    // `UserRef = UserId` resolves all the way to `string | number`.
    const userRef = getExport(surface, "type", "UserRef") as TypeAliasSignature;
    expect(userRef.expression).toBe("string | number");
  });

  it("extracts constants with mutability flags", async () => {
    const surface = await extractApiSurface(TYPED_FIXTURE);
    const version = getExport(surface, "constant", "VERSION") as ConstantSignature;
    expect(version.valueType).toBe("string");
    expect(version.isMutable).toBe(false);

    const mutableCount = getExport(surface, "constant", "mutableCount") as ConstantSignature;
    expect(mutableCount.valueType).toBe("number");
    expect(mutableCount.isMutable).toBe(true);
  });

  it("extracts plain and const enums", async () => {
    const surface = await extractApiSurface(TYPED_FIXTURE);
    const color = getExport(surface, "type", "Color") as EnumSignature;
    expect(color.declaration).toBe("enum");
    expect(color.isConst).toBe(false);
    expect(color.members).toEqual(["Red", "Green"]);

    const direction = getExport(surface, "type", "Direction") as EnumSignature;
    expect(direction.isConst).toBe(true);
    expect(direction.members).toEqual(["Up", "Down"]);
  });

  it("follows basic re-exports (export * from)", async () => {
    const surface = await extractApiSurface(TYPED_FIXTURE);
    const helperFn = getExport(surface, "function", "helperFn") as FunctionSignature;
    expect(helperFn.parameters).toEqual([
      { name: "a", type: "string", optional: false },
      { name: "verbose", type: "boolean", optional: true },
    ]);
    expect(helperFn.returnType).toBe("boolean");

    const helperConfig = getExport(surface, "type", "HelperConfig") as InterfaceSignature;
    expect(getProperty(helperConfig, "verbose").type).toBe("boolean");
  });

  it("does not include private or protected members", async () => {
    const surface = await extractApiSurface(TYPED_FIXTURE);
    const calculator = getExport(surface, "class", "Calculator") as ClassSignature;
    for (const method of calculator.methods) {
      expect(method.name).not.toBe("secret");
    }
    for (const property of calculator.properties) {
      expect(property.name).not.toBe("hidden");
    }
  });
});

describe("extractApiSurface: JSDoc fixture (plain JavaScript)", () => {
  it("reads package name and version from package.json", async () => {
    const surface = await extractApiSurface(JSDOC_FIXTURE);
    expect(surface.packageName).toBe("fixture-jsdoc");
    expect(surface.version).toBe("0.4.0");
  });

  it("extracts JSDoc function signatures including optional parameters", async () => {
    const surface = await extractApiSurface(JSDOC_FIXTURE);
    const repeat = getExport(surface, "function", "repeat") as FunctionSignature;
    expect(repeat.parameters).toEqual([
      { name: "message", type: "string", optional: false },
      { name: "times", type: "number", optional: true },
    ]);
    expect(repeat.returnType).toBe("string");
    expect(repeat.isAsync).toBe(false);
  });

  it("extracts parameters with typedef types", async () => {
    const surface = await extractApiSurface(JSDOC_FIXTURE);
    const length = getExport(surface, "function", "length") as FunctionSignature;
    expect(length.parameters).toEqual([{ name: "p", type: "Point", optional: false }]);
    expect(length.returnType).toBe("number");
  });

  it("detects async functions and promise return types", async () => {
    const surface = await extractApiSurface(JSDOC_FIXTURE);
    const loadKey = getExport(surface, "function", "loadKey") as FunctionSignature;
    expect(loadKey.isAsync).toBe(true);
    expect(loadKey.returnType).toBe("Promise<string>");
  });

  it("extracts JSDoc @typedef exports as type aliases", async () => {
    const surface = await extractApiSurface(JSDOC_FIXTURE);
    const point = getExport(surface, "type", "Point") as TypeAliasSignature;
    expect(point.declaration).toBe("type-alias");
    expect(point.expression).toContain("x: number");
    expect(point.expression).toContain("y?");
  });

  it("extracts constants with mutability flags", async () => {
    const surface = await extractApiSurface(JSDOC_FIXTURE);
    const limit = getExport(surface, "constant", "LIMIT") as ConstantSignature;
    expect(limit.valueType).toBe("number");
    expect(limit.isMutable).toBe(false);

    const counter = getExport(surface, "constant", "counter") as ConstantSignature;
    expect(counter.isMutable).toBe(true);
  });

  it("extracts class members typed via JSDoc", async () => {
    const surface = await extractApiSurface(JSDOC_FIXTURE);
    const counterClass = getExport(surface, "class", "Counter") as ClassSignature;
    expect(counterClass.constructor?.parameters).toEqual([
      { name: "label", type: "string", optional: false },
    ]);

    const label = getProperty(counterClass, "label");
    expect(label.type).toBe("string");
    const count = getProperty(counterClass, "count");
    expect(count.type).toBe("number");

    const increment = counterClass.methods.find((method) => method.name === "increment");
    expect(increment).toBeDefined();
    expect(increment?.returnType).toBe("number");
    expect(increment?.isMethod).toBe(true);
  });
});

describe("extractApiSurface: error handling", () => {
  it("throws ExtractionError for a missing directory", async () => {
    await expect(extractApiSurface(resolve(FIXTURES_DIR, "does-not-exist"))).rejects.toThrow(
      ExtractionError,
    );
  });

  it("throws ExtractionError for a directory without package.json", async () => {
    await expect(extractApiSurface(FIXTURES_DIR)).rejects.toThrow(/package\.json/);
  });
});

describe("extractApiSurface: reporting what was skipped", () => {
  let scratch: string;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "flama-extract-test-"));
  });

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  /** Writes a minimal package (manifest + entry file) and extracts it. */
  async function extract(manifest: Record<string, unknown>, entryName: string, body: string) {
    const dir = join(scratch, "pkg");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), `${JSON.stringify(manifest)}\n`, "utf8");
    writeFileSync(join(dir, entryName), body, "utf8");
    return extractApiSurface(dir);
  }

  /** Writes a package out of a path -> contents map and extracts its root. */
  async function extractFiles(files: Record<string, string>) {
    for (const [path, contents] of Object.entries(files)) {
      const target = join(scratch, path);
      mkdirSync(resolve(target, ".."), { recursive: true });
      writeFileSync(target, `${contents}\n`, "utf8");
    }
    return extractApiSurface(join(scratch, "pkg"));
  }

  const manifest = { name: "skipped-pkg", version: "1.0.0", main: "index" };

  it("reports an empty surface for a typed package that exports nothing", async () => {
    const surface = await extract(manifest, "index.d.ts", "export {};\n");
    expect(surface.exports).toEqual([]);
    expect(surface.skipped).toEqual([]);
  });

  it("reports a JavaScript package with no types as unreadable, not empty", async () => {
    const surface = await extract(manifest, "index.js", "// runtime code only\n");
    expect(surface.exports).toEqual([]);
    expect(surface.skipped).toEqual([{ kind: "commonjs-export", name: "module.exports" }]);
  });

  it("extracts the default export under the name `default`", async () => {
    const surface = await extract(
      manifest,
      "index.d.ts",
      "export default function hello(name: string): string;\n",
    );
    expect(surface.exports).toEqual([
      {
        kind: "function",
        name: "default",
        parameters: [{ name: "name", type: "string", optional: false }],
        returnType: "string",
        isAsync: false,
      },
    ]);
    expect(surface.skipped).toEqual([]);
  });

  it("records a skipped entry for default declarations beyond the first", async () => {
    // Two overload signatures of one default export: the first is extracted,
    // the rest are reported instead of silently dropped.
    const surface = await extract(
      manifest,
      "index.d.ts",
      [
        "export default function hello(name: string): string;",
        "export default function hello(): void;",
        "",
      ].join("\n"),
    );
    expect(surface.exports.map((api) => api.name)).toEqual(["default"]);
    expect(surface.skipped).toEqual([
      {
        kind: "unsupported-declaration",
        name: "default",
        declaration: "dropped default overload (FunctionDeclaration)",
      },
    ]);
  });

  it("reads `export =` through the namespace it is merged with", async () => {
    const surface = await extract(
      manifest,
      "index.d.ts",
      [
        "export = semver;",
        "declare namespace semver {",
        "  function parse(version: string): unknown;",
        "}",
        "",
      ].join("\n"),
    );
    const parse = getExport(surface, "function", "semver.parse");
    expect(parse.parameters).toEqual([{ name: "version", type: "string", optional: false }]);
    expect(surface.skipped).toEqual([]);
  });

  it("reads the chalk shape: `export =` a function merged with a namespace", async () => {
    const surface = await extract(
      manifest,
      "index.d.ts",
      [
        "declare function chalk(input: string): chalk.Chalk;",
        "declare namespace chalk {",
        "  interface Chalk { readonly bold: Chalk; }",
        "  const red: Chalk;",
        "}",
        "export = chalk;",
        "",
      ].join("\n"),
    );
    expect(surface.exports.map((api) => api.name).sort()).toEqual([
      "chalk",
      "chalk.Chalk",
      "chalk.red",
    ]);
    const bold = surface.exports.find((api) => api.name === "chalk.Chalk");
    const members = bold !== undefined && "members" in bold ? bold.members : [];
    expect(
      members.some(
        (member) => typeof member !== "string" && member.name === "bold" && member.readonly,
      ),
    ).toBe(true);
    expect(surface.skipped).toEqual([]);
  });

  it("reads the first overload of an overloaded name under the exported name", async () => {
    const surface = await extract(
      manifest,
      "index.d.ts",
      [
        "export declare function parse(value: string): string;",
        "export declare function parse(value: number): number;",
        "",
      ].join("\n"),
    );
    expect(surface.exports.map((api) => api.name)).toEqual(["parse"]);
    const parse = getExport(surface, "function", "parse");
    expect(parse.parameters).toEqual([{ name: "value", type: "string", optional: false }]);
    expect(parse.returnType).toBe("string");
  });

  it("reads re-exported declarations under their exported name", async () => {
    const surface = await extractFiles({
      "pkg/package.json": JSON.stringify(manifest),
      "pkg/helper.d.ts":
        "export declare function helperFn(a: string, verbose?: boolean): boolean;\n",
      "pkg/index.d.ts": 'export { helperFn as greet } from "./helper";\n',
    });
    const greet = getExport(surface, "function", "greet");
    expect(greet.parameters).toEqual([
      { name: "a", type: "string", optional: false },
      { name: "verbose", type: "boolean", optional: true },
    ]);
    expect(surface.skipped).toEqual([]);
  });

  it("flattens a top-level `export declare namespace` into member exports", async () => {
    const surface = await extract(
      manifest,
      "index.d.ts",
      [
        "export declare namespace semver {",
        "  function valid(version: string): boolean;",
        "  interface Options { loose?: boolean; }",
        "}",
        "",
      ].join("\n"),
    );
    expect(surface.exports.map((api) => `${api.kind}:${api.name}`).sort()).toEqual([
      "function:semver.valid",
      "type:semver.Options",
    ]);
    expect(surface.skipped).toEqual([]);
  });

  it("reads a namespace exported as the default", async () => {
    const surface = await extract(
      manifest,
      "index.d.ts",
      [
        "declare namespace Undici { const limit: number; function fetch(url: string): void; }",
        "export default Undici;",
        "",
      ].join("\n"),
    );
    expect(surface.exports.map((api) => `${api.kind}:${api.name}`).sort()).toEqual([
      "constant:default.limit",
      "function:default.fetch",
    ]);
    expect(surface.skipped).toEqual([]);
  });

  it("reads what a namespace lists in `export { }`, and says when it cannot", async () => {
    const surface = await extract(
      manifest,
      "index.d.ts",
      [
        "declare function parse(text: string): void;",
        "declare namespace inner { function deep(): void; }",
        "export declare namespace api { export { parse as read, inner, missing }; }",
        "export {};",
        "",
      ].join("\n"),
    );
    expect(surface.exports.map((api) => `${api.kind}:${api.name}`).sort()).toEqual([
      "function:api.inner.deep",
      "function:api.read",
    ]);
    expect(surface.skipped.map((skip) => skip.name)).toEqual(["api.missing"]);
  });

  it("ends at a namespace that exports itself, and keeps the name", async () => {
    // The shape of iconv-lite 0.7.4 and postcss 8.5.35.
    const surface = await extract(
      manifest,
      "index.d.ts",
      [
        "declare namespace iconv {",
        "  export function encode(content: string): void;",
        "  export type { iconv as Iconv };",
        "}",
        "export = iconv;",
        "",
      ].join("\n"),
    );
    expect(surface.exports.map((api) => `${api.kind}:${api.name}`).sort()).toEqual([
      "function:iconv.encode",
      "type:iconv.Iconv",
    ]);
  });

  it("reads an interface that a namespace lists, once for all its declarations", async () => {
    const surface = await extract(
      manifest,
      "index.d.ts",
      [
        "interface Props { a: string }",
        "interface Props { b: string }",
        "export declare namespace api { export { Props }; }",
        "export {};",
        "",
      ].join("\n"),
    );
    expect(surface.exports.map((api) => `${api.kind}:${api.name}`)).toEqual(["type:api.Props"]);
    expect(JSON.stringify(surface.exports)).toContain('"b"');
    expect(surface.skipped).toEqual([]);
  });

  it("reads CommonJS module.exports assignments", async () => {
    const surface = await extract(
      manifest,
      "index.js",
      ["function express() {}", "module.exports = express;", "module.exports.json = {};", ""].join(
        "\n",
      ),
    );
    expect(surface.exports.map((api) => `${api.kind}:${api.name}`)).toEqual([
      "function:default",
      "constant:json",
    ]);
    expect(surface.skipped).toEqual([]);
  });

  it("reports a named export whose declaration form is not modelled", async () => {
    const surface = await extract(
      manifest,
      "index.js",
      "export const { a, b } = obj;\nconst obj = { a: 1, b: 2 };\n",
    );
    expect(surface.skipped.length).toBeGreaterThan(0);
    expect(surface.skipped[0]?.kind).toBe("unsupported-declaration");
  });

  it("orders skipped entries by name so repeated runs are stable", async () => {
    const loop = (name: string): string =>
      `const ${name} = { a: 1 };\n${name}[key()] = 1;\nexports.${name} = ${name};\n`;
    const surface = await extract(manifest, "index.js", loop("zebra") + loop("apple"));
    expect(surface.skipped.map((skipped) => `${skipped.kind}:${skipped.name}`)).toEqual([
      "commonjs-export:apple",
      "commonjs-export:zebra",
    ]);
  });

  it("reports nothing extra for a fully extracted ESM fixture", async () => {
    const surface = await extractApiSurface(TYPED_FIXTURE);
    expect(surface.exports.length).toBeGreaterThan(0);
    expect(surface.skipped).toEqual([]);
  });
});

describe("extractApiSurface: entry points, @types fallback and dependency types", () => {
  let scratch: string;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "flama-entrypoints-test-"));
  });

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  /** Writes a package out of a path -> contents map and extracts `pkg`. */
  async function extractFiles(files: Record<string, string>) {
    for (const [path, contents] of Object.entries(files)) {
      const target = join(scratch, path);
      mkdirSync(resolve(target, ".."), { recursive: true });
      writeFileSync(target, `${contents}\n`, "utf8");
    }
    return extractApiSurface(join(scratch, "pkg"));
  }

  it("reads every public subpath of `exports`, import and require separately", async () => {
    const surface = await extractFiles({
      "pkg/package.json": JSON.stringify({
        name: "subpath-pkg",
        version: "1.0.0",
        exports: {
          ".": { import: { types: "./esm/index.d.ts" }, require: { types: "./cjs/index.d.ts" } },
          "./feature": {
            import: { types: "./esm/feature.d.ts" },
            require: { types: "./cjs/feature.d.ts" },
          },
        },
      }),
      "pkg/esm/index.d.ts": "export declare function fromEsm(): void;\n",
      "pkg/cjs/index.d.ts": "export declare function fromCjs(): void;\n",
      "pkg/esm/feature.d.ts": "export declare function esmFeature(): void;\n",
      "pkg/cjs/feature.d.ts": "export declare function cjsFeature(): void;\n",
    });

    expect(surface.entryPoints.map((entry) => ({ ...entry, target: undefined }))).toEqual([
      {
        subpath: ".",
        condition: "types",
        source: "exports",
        path: "cjs/index.d.ts",
        target: undefined,
      },
      {
        subpath: ".",
        condition: "types",
        source: "exports",
        path: "esm/index.d.ts",
        target: undefined,
      },
      {
        subpath: "./feature",
        condition: "types",
        source: "exports",
        path: "cjs/feature.d.ts",
        target: undefined,
      },
      {
        subpath: "./feature",
        condition: "types",
        source: "exports",
        path: "esm/feature.d.ts",
        target: undefined,
      },
    ]);
    // The root keeps its bare names; subpaths are qualified so two subpaths
    // exporting the same name stay visible side by side.
    expect(surface.exports.map((api) => api.name).sort()).toEqual([
      "./feature:cjsFeature",
      "./feature:esmFeature",
      "fromCjs",
      "fromEsm",
    ]);
  });

  it.each([
    ["types", { types: "./index.d.ts" }, "index.d.ts", "export declare function match(): void;"],
    ["JavaScript", "./index.js", "index.js", "exports.match = function match() {};"],
  ])("reads two subpaths that share a file with %s", async (_, target, file, contents) => {
    const surface = await extractFiles({
      "pkg/package.json": JSON.stringify({
        name: "alias-pkg",
        version: "1.0.0",
        exports: { "./raw": target, ".": target },
      }),
      [`pkg/${file}`]: contents,
    });

    expect(surface.entryPoints.map((entry) => entry.subpath).sort()).toEqual([".", "./raw"]);
    expect(surface.exports.map((api) => api.name).sort()).toEqual(["./raw:match", "match"]);
  });

  it("resolves a directory entry point through its own manifest", async () => {
    const surface = await extractFiles({
      "pkg/package.json": JSON.stringify({ name: "dir-pkg", version: "1.0.0", main: "source" }),
      "pkg/source/index.d.ts": "export declare function fromSource(): void;\n",
    });
    expect(surface.exports.map((api) => api.name)).toEqual(["fromSource"]);
    expect(surface.entryPoints.map((entry) => entry.path)).toEqual(["source/index.d.ts"]);
  });

  it("falls back to the matching @types package when the package ships no types", async () => {
    const surface = await extractFiles({
      "pkg/package.json": JSON.stringify({
        name: "untyped-pkg",
        version: "1.2.0",
        main: "index.js",
      }),
      "pkg/index.js": "// runtime code only, no declarations\n",
      "node_modules/@types/untyped-pkg/package.json": JSON.stringify({
        name: "@types/untyped-pkg",
        version: "1.2.0",
        types: "index.d.ts",
      }),
      "node_modules/@types/untyped-pkg/index.d.ts": "export declare function typed(): void;\n",
    });
    expect(surface.exports.map((api) => api.name)).toEqual(["typed"]);
    expect(surface.entryPoints.map((entry) => entry.source)).toEqual(["at-types"]);
  });

  it("rejects an @types package whose major version does not match", async () => {
    const surface = await extractFiles({
      "pkg/package.json": JSON.stringify({
        name: "stale-types-pkg",
        version: "2.0.0",
        main: "index.js",
      }),
      "pkg/index.js": "// runtime code only, no declarations\n",
      "node_modules/@types/stale-types-pkg/package.json": JSON.stringify({
        name: "@types/stale-types-pkg",
        version: "1.9.9",
        types: "index.d.ts",
      }),
      "node_modules/@types/stale-types-pkg/index.d.ts": "export declare function oldApi(): void;\n",
    });
    expect(surface.exports).toEqual([]);
    expect(surface.skipped).toEqual([{ kind: "commonjs-export", name: "module.exports" }]);
  });

  it("resolves types that come from the package's own dependencies", async () => {
    const surface = await extractFiles({
      "pkg/package.json": JSON.stringify({
        name: "dep-pkg",
        version: "1.0.0",
        main: "index.js",
        types: "index.d.ts",
        dependencies: { "dep-helper": "^1.0.0" },
      }),
      "pkg/index.d.ts":
        'export { Dep } from "dep-helper";\nexport declare function makeDep(input: Dep): Dep;\n',
      "node_modules/dep-helper/package.json": JSON.stringify({
        name: "dep-helper",
        version: "1.0.0",
        types: "index.d.ts",
      }),
      "node_modules/dep-helper/index.d.ts": "export declare interface Dep { id: string; }\n",
    });
    const dep = getExport(surface, "type", "Dep");
    expect(dep.declaration).toBe("interface");
    const makeDep = getExport(surface, "function", "makeDep");
    expect(makeDep.parameters).toEqual([{ name: "input", type: "Dep", optional: false }]);
    expect(makeDep.returnType).toBe("Dep");
  });
});
