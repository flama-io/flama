/**
 * Tests for the reachability walk.
 *
 * The question these answer is the one a merge verdict turns on: does running
 * this app load this package? So the tests are about the paths that decide it —
 * through a `.tsx` file and an `@/` shortcut, through an `import type` that the
 * compiler throws away, from a `dist/` entry point back to its source — and
 * about the answers the walk owes instead of a guess when it cannot tell.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { analyzeTsReachability } from "./ts-reachability.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A TypeScript app directory with the given files. */
function app(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), "flama-reach-"));
  tempDirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  return root;
}

/** The `@/` shortcut an app with `src/` commonly configures. */
const ALIASES = JSON.stringify({
  compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] }, jsx: "react-jsx" },
  include: ["src"],
});

/** The reachability of `name`, as `{ loaded, sites }`. */
function reachOf(root: string, name: string) {
  const reach = analyzeTsReachability({ root });
  const found = reach.packages.find((entry) => entry.name === name);
  return { reach, entry: found };
}

describe("analyzeTsReachability", () => {
  it("follows an import through a .tsx file and a @/ shortcut", () => {
    const root = app({
      "package.json": JSON.stringify({ name: "shop", type: "module", main: "src/index.ts" }),
      "tsconfig.json": ALIASES,
      "src/index.ts": [
        'import { Orders } from "./routes/orders";', // line 1
        "export const start = (): Orders => new Orders();",
      ].join("\n"),
      "src/routes/orders.ts": [
        'import { Cart } from "@/components/cart";', // line 1
        "export class Orders {",
        "  cart = new Cart();",
        "}",
      ].join("\n"),
      "src/components/cart.tsx": [
        'import widget from "widget";', // line 1
        "export function Cart() {",
        "  return <widget.Pad />;",
        "}",
      ].join("\n"),
    });

    const { entry } = reachOf(root, "widget");

    expect(entry?.loaded).toBe(true);
    // The chain is a path of TypeScript source files, each with the line the
    // import is written on: a reader can follow it instead of trusting it.
    expect(entry?.route).toEqual([
      { file: "src/index.ts", line: 1, specifier: "./routes/orders" },
      { file: "src/routes/orders.ts", line: 1, specifier: "@/components/cart" },
      { file: "src/components/cart.tsx", line: 1, specifier: "widget" },
    ]);
  });

  it("does not load a package reached only through import type", () => {
    const root = app({
      "package.json": JSON.stringify({ name: "shop", type: "module", main: "src/index.ts" }),
      "tsconfig.json": ALIASES,
      "src/index.ts": [
        'import type { Widget } from "types-only";', // line 1
        'import "side-effects";', // line 2
        'import { Unused } from "elided";', // line 3: never used, so erased
        "export type View = Widget;",
      ].join("\n"),
    });

    expect(reachOf(root, "types-only").entry?.loaded).toBe(false);
    expect(reachOf(root, "types-only").entry?.sites).toEqual([
      { file: "src/index.ts", line: 1, specifier: "types-only" },
    ]);
    // A side-effect import has no bindings and no compiler to erase it.
    expect(reachOf(root, "side-effects").entry?.loaded).toBe(true);
    // Every binding of this one is unused, so the statement is not emitted.
    expect(reachOf(root, "elided").entry?.loaded).toBe(false);
  });

  it("loads a package whose name is used as a value but never as a type", () => {
    const root = app({
      "package.json": JSON.stringify({ name: "shop", type: "module", main: "src/index.ts" }),
      "tsconfig.json": ALIASES,
      "src/index.ts": [
        'import { pad } from "used-as-value";', // line 1
        "export const width = pad(3);",
      ].join("\n"),
    });

    expect(reachOf(root, "used-as-value").entry?.loaded).toBe(true);
  });

  it("keeps every import when the project sets verbatimModuleSyntax", () => {
    const root = app({
      "package.json": JSON.stringify({ name: "shop", type: "module", main: "src/index.ts" }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          verbatimModuleSyntax: true,
          module: "esnext",
          moduleResolution: "bundler",
        },
        include: ["src"],
      }),
      "src/index.ts": ['import { Unused } from "verbatim";', "export const width = 1;"].join("\n"),
    });

    // The compiler emits the import, so the app does load it. `import type` is
    // still erased: it is a type import by writing.
    expect(reachOf(root, "verbatim").entry?.loaded).toBe(true);
  });

  it("maps a dist/ entry point back to the source it was built from", () => {
    const root = app({
      "package.json": JSON.stringify({ name: "shop", type: "module", main: "dist/index.js" }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: { outDir: "dist", rootDir: "src" },
        include: ["src"],
      }),
      "src/index.ts": ['import widget from "widget";', "export const start = () => widget;"].join(
        "\n",
      ),
    });

    const { reach, entry } = reachOf(root, "widget");

    expect(reach.entries).toEqual([
      {
        field: "main",
        declared: "dist/index.js",
        mapping: "mapped",
        file: "src/index.ts",
        reason: undefined,
      },
    ]);
    expect(entry?.loaded).toBe(true);
    expect(entry?.route).toEqual([{ file: "src/index.ts", line: 1, specifier: "widget" }]);
  });

  it("answers unknown for an entry point with no source behind it", () => {
    const root = app({
      "package.json": JSON.stringify({
        name: "shop",
        type: "module",
        exports: { ".": { import: "./dist/index.js" } },
      }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: { outDir: "dist", rootDir: "src" },
        include: ["src"],
      }),
      "src/other.ts": "export const other = 1;\n",
    });

    const { reach } = reachOf(root, "widget");

    expect(reach.entries[0]).toMatchObject({
      field: "exports.import",
      declared: "./dist/index.js",
      mapping: "unknown",
      file: undefined,
    });
    expect(reach.status).toBe("undetermined");
    // The unknown names the file the manifest asked for, not just the entry.
    expect(reach.unknowns.map((unknown) => unknown.reason).join("\n")).toContain("dist/index.js");
  });

  it("follows an exports condition written as a fallback list", () => {
    const root = app({
      "package.json": JSON.stringify({
        name: "shop",
        type: "module",
        main: "dist/index.js",
        // Node reads a list as a chain of candidates: each element names a file
        // the app may run, so each one has to be mapped or reported.
        exports: { ".": ["./dist/index.js", "./dist/legacy.mjs"] },
      }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: { outDir: "dist", rootDir: "src" },
        include: ["src"],
      }),
      "src/index.ts": ['import widget from "widget";', "export const start = () => widget;"].join(
        "\n",
      ),
      "src/legacy.ts": ['import other from "other";', "export const start = () => other;"].join(
        "\n",
      ),
    });

    const { reach, entry } = reachOf(root, "other");

    // The list is walked, element by element, with the position in the field name.
    expect(reach.entries.map((each) => [each.field, each.declared])).toEqual([
      ["main", "dist/index.js"],
      ["exports.0", "./dist/index.js"],
      ["exports.1", "./dist/legacy.mjs"],
    ]);
    // src/legacy.ts was never entered, so `other` is not reported as loaded at
    // all — the walk does not get to answer for a file it did not read.
    expect(entry).toBeUndefined();
    // `./dist/legacy.mjs` has no source behind it, so this is a gap in the
    // answer and not a settled one — even though `main` was followed.
    expect(reach.status).toBe("undetermined");
    expect(reach.unknowns).toContainEqual(
      expect.objectContaining({ reason: expect.stringContaining("dist/legacy.mjs") }),
    );
  });

  it("answers unknown for an exports value that is no kind of path", () => {
    const root = app({
      "package.json": JSON.stringify({
        name: "shop",
        type: "module",
        main: "src/index.ts",
        exports: { ".": 7 },
      }),
      "tsconfig.json": ALIASES,
      "src/index.ts": ['import widget from "widget";', "export const start = () => widget;"].join(
        "\n",
      ),
    });

    const { reach } = reachOf(root, "widget");

    // A manifest shape this cannot read is reported, not skipped: otherwise the
    // walk would call itself determined while never reading that entry.
    expect(reach.status).toBe("undetermined");
    expect(reach.unknowns).toContainEqual(
      expect.objectContaining({ file: "package.json", reason: expect.stringContaining("exports") }),
    );
  });

  it("answers unknown when a build output name has no rootDir to map back from", () => {
    const root = app({
      "package.json": JSON.stringify({ name: "shop", type: "module", main: "dist/index.js" }),
      // outDir alone: TypeScript works out the source directory itself, and
      // guessing the project root for it would be this module's guess.
      "tsconfig.json": JSON.stringify({ compilerOptions: { outDir: "dist" }, include: ["src"] }),
      "src/index.ts": ['import widget from "widget";', "export const start = () => widget;"].join(
        "\n",
      ),
    });

    const { reach } = reachOf(root, "widget");

    expect(reach.entries[0]).toMatchObject({ field: "main", mapping: "unknown", file: undefined });
    expect(reach.status).toBe("undetermined");
    expect(reach.unknowns.map((each) => each.reason).join("\n")).toContain("rootDir");
  });

  it("answers unknown for a file it cannot read", () => {
    const root = app({
      "package.json": JSON.stringify({ name: "shop", type: "module", main: "src/index.ts" }),
      "tsconfig.json": ALIASES,
      "src/index.ts": [
        'import { broken } from "./broken";',
        "export const start = () => broken;",
      ].join("\n"),
      "src/broken.ts": "export const start = (;",
    });

    const { reach } = reachOf(root, "widget");

    expect(reach.status).toBe("undetermined");
    const unknown = reach.unknowns.find((entry) => entry.file === "src/broken.ts");
    expect(unknown).toBeDefined();
    expect(unknown?.reason).toContain("src/broken.ts");
  });

  it("answers unknown for a specifier it cannot resolve", () => {
    const root = app({
      "package.json": JSON.stringify({ name: "shop", type: "module", main: "src/index.ts" }),
      "tsconfig.json": ALIASES,
      "src/index.ts": 'import { gone } from "@/nowhere";',
    });

    const { reach } = reachOf(root, "widget");

    expect(reach.status).toBe("undetermined");
    expect(reach.unknowns).toContainEqual(
      expect.objectContaining({ file: "src/index.ts", line: 1 }),
    );
  });

  it("answers determined for an app it can follow all the way through", () => {
    const root = app({
      "package.json": JSON.stringify({ name: "shop", type: "module", main: "src/index.ts" }),
      "tsconfig.json": ALIASES,
      "src/index.ts": ['import widget from "widget";', "export const start = () => widget;"].join(
        "\n",
      ),
    });

    expect(analyzeTsReachability({ root })).toMatchObject({
      status: "determined",
      unknowns: [],
      packages: [{ name: "widget", subpath: ".", loaded: true }],
    });
  });

  it("gives the same answer for the same app written in JavaScript", () => {
    const typescript = app({
      "package.json": JSON.stringify({ name: "shop", type: "module", main: "src/index.ts" }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] }, jsx: "react-jsx" },
        include: ["src"],
      }),
      "src/index.ts": [
        'import { Orders } from "./routes/orders";',
        "export const start = (): Orders => new Orders();",
      ].join("\n"),
      "src/routes/orders.ts": [
        'import { Cart } from "@/components/cart";',
        "export class Orders {",
        "  cart = new Cart();",
        "}",
      ].join("\n"),
      "src/components/cart.tsx": [
        'import widget from "widget";',
        "export function Cart() {",
        "  return <widget.Pad />;",
        "}",
      ].join("\n"),
    });
    const javascript = app({
      "package.json": JSON.stringify({ name: "shop", type: "module", main: "src/index.js" }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: { "@/*": ["src/*"] },
          jsx: "react-jsx",
          allowJs: true,
          checkJs: false,
        },
        include: ["src"],
      }),
      "src/index.js": [
        'import { Orders } from "./routes/orders.js";',
        "export const start = () => new Orders();",
      ].join("\n"),
      "src/routes/orders.js": [
        'import { Cart } from "@/components/cart.jsx";',
        "export class Orders {",
        "  cart = new Cart();",
        "}",
      ].join("\n"),
      "src/components/cart.jsx": [
        'import widget from "widget";',
        "export function Cart() {",
        "  return <widget.Pad />;",
        "}",
      ].join("\n"),
    });

    const ofTs = analyzeTsReachability({ root: typescript });
    const ofJs = analyzeTsReachability({ root: javascript });

    // The same package, reached the same way, loading the same thing: what the
    // chain is called differs because the app is written differently, and the
    // chain names the files the app has.
    expect(
      ofJs.packages.map((entry) => ({
        name: entry.name,
        subpath: entry.subpath,
        loaded: entry.loaded,
        chain: entry.route.length,
      })),
    ).toEqual(
      ofTs.packages.map((entry) => ({
        name: entry.name,
        subpath: entry.subpath,
        loaded: entry.loaded,
        chain: entry.route.length,
      })),
    );
    expect(ofJs.status).toBe(ofTs.status);
  });

  it("pins how a JavaScript app has to spell an import of a .jsx file today", () => {
    // A JavaScript app that writes `./cart.js` when the file is `cart.jsx` is
    // not resolved: the shared resolver does not rewrite a `.js` specifier onto
    // `.jsx`. The walk says so rather than pretending the file is absent, and
    // this pins that behaviour so a fix to the resolver turns this test red —
    // the parity test above works around the same gap by spelling `.jsx` out.
    const root = app({
      "package.json": JSON.stringify({ name: "shop", type: "module", main: "src/index.js" }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: { allowJs: true, checkJs: false, jsx: "react-jsx" },
        include: ["src"],
      }),
      "src/index.js": ['import "./cart.js";', "export const start = () => 1;"].join("\n"),
      "src/cart.jsx": [
        'import widget from "widget";',
        "export function Cart() {",
        "  return <widget.Pad />;",
        "}",
      ].join("\n"),
    });

    const { reach, entry } = reachOf(root, "widget");

    expect(reach.status).toBe("undetermined");
    // Nothing was followed into cart.jsx, so its import is not on the list.
    expect(entry).toBeUndefined();
    expect(reach.unknowns).toContainEqual(
      expect.objectContaining({
        file: "src/index.js",
        line: 1,
        reason: expect.stringContaining("cart.js"),
      }),
    );
  });

  it("stops at a cycle instead of following it for ever", () => {
    const root = app({
      "package.json": JSON.stringify({ name: "shop", type: "module", main: "src/index.ts" }),
      "tsconfig.json": ALIASES,
      "src/index.ts": ['import { b } from "./b";', "export const start = () => b;"].join("\n"),
      "src/a.ts": ['import { b } from "./b";', "export const a = () => b;"].join("\n"),
      "src/b.ts": ['import { a } from "./a";', "export const b = () => a;"].join("\n"),
    });

    expect(analyzeTsReachability({ root }).status).toBe("determined");
  });
});
