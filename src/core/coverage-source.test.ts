/**
 * Tests for the source reader behind the coverage check.
 *
 * The rules these prove:
 * - a package's JavaScript files are all found, and its `node_modules`, its
 *   TypeScript declarations and its source maps are not mistaken for code;
 * - every function in a file is located by the offsets V8 will later use, and
 *   so is the top-level code;
 * - the entry-point walk decides which files the application can reach, and says
 *   "unknown" rather than "none" when it cannot work the entry points out.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Project } from "ts-morph";

import { afterAll, describe, expect, it } from "vitest";

import {
  CODE_EXTENSIONS,
  MAX_IMPORT_DEPTH,
  extractUnits,
  importSpecifiers,
  normalizedText,
  reachableFiles,
  resolveRelative,
  scanPackage,
  toPackagePath,
} from "./coverage-source.js";

const tempDirs: string[] = [];

/** Parse `source` the way the scanner does, so offsets mean the same thing. */
function parse(source: string, file = "lib.js") {
  const project = new Project({ useInMemoryFileSystem: true, skipAddingFilesFromTsConfig: true });
  return project.createSourceFile(file, source, { overwrite: true });
}

/** A private directory holding `files`, keyed by their path inside it. */
function fixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "flama-coverage-source-"));
  tempDirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  return dir;
}

describe("the file walk", () => {
  it("collects JavaScript of every extension the package actually ships", () => {
    const dir = fixture({
      "lib.js": "module.exports = 1;\n",
      "esm.mjs": "export const a = 1;\n",
      "legacy.cjs": "module.exports = 2;\n",
    });

    const scanned = scanPackage(dir);

    expect(scanned.files.map((file) => file.file).sort()).toEqual([
      "esm.mjs",
      "legacy.cjs",
      "lib.js",
    ]);
    expect(CODE_EXTENSIONS).toEqual([".js", ".mjs", ".cjs"]);
  });

  it("skips installed dependencies, source maps, declarations and hidden directories", () => {
    const dir = fixture({
      "lib.js": "export const a = 1;\n",
      "lib.js.map": "{}\n",
      "types.d.ts": "export declare const a: number;\n",
      "nested/other.js": "export const b = 2;\n",
      "nested/node_modules/dep/index.js": "export const c = 3;\n",
      ".hidden/internal.js": "export const d = 4;\n",
      "notes.md": "# not code\n",
      "package.json": '{"name":"p"}\n',
    });

    const names = scanPackage(dir)
      .files.map((file) => file.file)
      .sort();

    expect(names).toEqual(["lib.js", "nested/other.js"]);
  });

  it("reads a file as text with no trailing newline surprises", () => {
    const dir = fixture({ "lib.js": "export const a = 1;" });
    const file = scanPackage(dir).files[0];

    expect(file?.text).toBe("export const a = 1;");
  });

  it("reports paths relative to the package, with forward slashes", () => {
    expect(toPackagePath("/root/node_modules/lib", "/root/node_modules/lib/other.js")).toBe(
      "other.js",
    );
    expect(toPackagePath("/root/node_modules/lib", "/root/node_modules/lib/nested/deep.js")).toBe(
      "nested/deep.js",
    );
  });

  it("refuses a directory that is not a package at all", () => {
    const dir = fixture({ "lib.js": "export const a = 1;\n" });

    // A missing directory yields no files rather than a fake empty package that
    // could be diffed as "nothing changed".
    expect(scanPackage(join(dir, "missing")).files).toEqual([]);
  });
});

describe("the units of a file", () => {
  it("finds a named function with the offsets V8 reports", () => {
    const source = "export function pad(value) {\n  return value;\n}\n";
    const units = extractUnits(parse(source));

    expect(units).toHaveLength(1);
    expect(units[0]).toMatchObject({ kind: "function", name: "pad", startLine: 1, endLine: 3 });
    expect(source.slice(units[0]?.startOffset, units[0]?.endOffset)).toContain("return value");
  });

  it("names an anonymous function by the statement it belongs to", () => {
    const source = "export const handler = (value) => value;\n";
    const units = extractUnits(parse(source));

    const functions = units.filter((unit) => unit.kind === "function");

    expect(functions.map((unit) => unit.name).join(" ")).toContain("handler");
  });

  it("keeps nested functions apart from their parent", () => {
    const source = [
      "export function outer() {",
      "  function inner() { return 1; }",
      "  return inner();",
      "}",
      "",
    ].join("\n");
    const units = extractUnits(parse(source));

    expect(units.map((unit) => unit.name).sort()).toEqual(["inner", "outer"]);
    expect(units.find((unit) => unit.name === "inner")?.startLine).toBe(2);
  });

  it("reports the top-level code separately from any function", () => {
    const source =
      "import other from './other.js';\n\nexport const shared = 1;\n\nexport function go() { return shared; }\n";
    const units = extractUnits(parse(source));

    // Two top-level units, not three: `export function go() {}` is one statement
    // whose whole text is the function's own range, so it is the function.
    expect(units.filter((unit) => unit.kind === "top-level")).toHaveLength(2);
    expect(units.filter((unit) => unit.kind === "function").map((unit) => unit.name)).toEqual([
      "go",
    ]);
  });

  it("gives a file that parses to nothing no units at all", () => {
    const scanned = scanPackage(fixture({ "lib.js": "this is not javascript ((" }));

    expect(scanned.files[0]?.units).toEqual([]);
    expect(scanned.files[0]?.parseError).toBeTruthy();
  });
});

describe("the import graph", () => {
  it("reads relative and package specifiers, and ignores builtins", () => {
    const source = [
      "import path from 'node:path';",
      "import sibling from './sibling.js';",
      "import dep from 'some-dep';",
      "export const later = async () => import('./lazy.js');",
      "",
    ].join("\n");

    // Only relative specifiers are followed: a package's own dependencies are
    // other packages, and this check does not compare against them.
    expect(importSpecifiers(source)).toEqual(["./sibling.js", "./lazy.js"]);
  });

  it("resolves a specifier against its file, inside the package", () => {
    const root = fixture({ "lib/other.js": "", "root.js": "" });
    expect(resolveRelative(root, "lib/index.js", "./other.js")).toBe("lib/other.js");
    expect(resolveRelative(root, "lib/index.js", "../root.js")).toBe("root.js");
  });

  it("refuses to walk out of the package", () => {
    const root = fixture({ "lib/index.js": "" });
    expect(resolveRelative(root, "lib/index.js", "../../../escape.js")).toBeUndefined();
    expect(resolveRelative(root, "lib/index.js", "some-dep")).toBeUndefined();
  });

  it("stops at a fixed depth rather than following a cycle forever", () => {
    const dir = fixture({
      "a.js": "import './b.js';\n",
      "b.js": "import './a.js';\nimport './c.js';\n",
      "c.js": "import './b.js';\n",
      "package.json": '{"name":"p","version":"1.0.0","main":"a.js"}\n',
    });

    expect(MAX_IMPORT_DEPTH).toBeGreaterThan(1);
    expect(reachableFiles(scanPackage(dir))).toEqual(["a.js", "b.js", "c.js"]);
  });
});

describe("which files the application can reach", () => {
  it("follows the entry points it is pointed at", () => {
    const dir = fixture({
      "package.json": '{"name":"p","version":"1.0.0","main":"lib/index.js"}\n',
      "lib/index.js": "import './used.js';\nexport * from './other.js';\n",
      "lib/used.js": "export const used = 1;\n",
      "lib/other.js": "export const other = 2;\n",
      "lib/stranded.js": "export const stranded = 3;\n",
    });

    expect(reachableFiles(scanPackage(dir))).toEqual([
      "lib/index.js",
      "lib/other.js",
      "lib/used.js",
    ]);
  });

  it("honours the exports map when there is one", () => {
    const dir = fixture({
      "package.json":
        '{"name":"p","version":"1.0.0","exports":{"./extra":"./lib/extra.js",".":"./lib/index.js"}}\n',
      "lib/index.js": "export const a = 1;\n",
      "lib/extra.js": "export const b = 2;\n",
      "lib/private.js": "export const c = 3;\n",
    });

    expect(reachableFiles(scanPackage(dir))).toEqual(["lib/extra.js", "lib/index.js"]);
  });

  it("says nothing rather than nothing-at-all when the manifest cannot be read", () => {
    const dir = fixture({ "lib.js": "export const a = 1;\n" });

    // No manifest, so the entry points are unknown. An empty set here would let
    // the coverage check claim every changed file is unreachable.
    expect(reachableFiles(scanPackage(dir))).toBeUndefined();
  });

  it("says nothing when the manifest points at a file that is not there", () => {
    const dir = fixture({
      "package.json": '{"name":"p","version":"1.0.0","main":"lib/gone.js"}\n',
      "lib/index.js": "export const a = 1;\n",
    });

    expect(reachableFiles(scanPackage(dir))).toBeUndefined();
  });
});

describe("normalisation", () => {
  it("ignores layout but not content", () => {
    expect(normalizedText("  const a   =   1;  ")).toBe("const a = 1;");
    expect(normalizedText("const a = 1;")).not.toBe(normalizedText("const a = 2;"));
  });
});

afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});
