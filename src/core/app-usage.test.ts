/**
 * Tests for the app-usage scan.
 *
 * The rules these prove: every import form that can reach a package is
 * recorded with its file and line, and anything the scan could not see is
 * reported as `undetermined` — never silently turned into "the app does not
 * use it".
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { scanAppUsage } from "./app-usage.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A private app directory with the given files. */
function app(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), "flama-usage-"));
  tempDirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  return root;
}

describe("scanAppUsage", () => {
  it("records static imports with their file, line and named bindings", async () => {
    const root = app({
      "src/index.ts": [
        'import widget from "widget";', // line 1: default
        'import { pad, trim } from "widget";', // line 2: named
        'import * as everything from "widget";', // line 3: whole module
        'import type { Widget } from "widget";', // line 4: type-only
        'import "widget/deep";', // line 5: subpath, side-effect
      ].join("\n"),
    });

    const scan = await scanAppUsage({ root, packageName: "widget" });

    expect(scan.status).toBe("determined");
    expect(scan.imports).toHaveLength(5);
    const [def, named, whole, typeOnly, deep] = scan.imports;
    expect(def).toMatchObject({
      file: "src/index.ts",
      line: 1,
      subpath: ".",
      usesDefault: true,
      named: [],
    });
    expect(named).toMatchObject({ line: 2, named: ["pad", "trim"], usesDefault: false });
    expect(whole).toMatchObject({ line: 3, usesWholeModule: true });
    expect(typeOnly).toMatchObject({ line: 4, typeOnly: true });
    expect(deep).toMatchObject({ line: 5, specifier: "widget/deep", subpath: "./deep" });
  });

  it("records re-exports and require() calls", async () => {
    const root = app({
      "src/reexport.ts": 'export { pad } from "widget";',
      "src/load.cjs": 'const w = require("widget");\nconst deep = require("widget/deep");',
    });

    const scan = await scanAppUsage({ root, packageName: "widget" });

    expect(scan.status).toBe("determined");
    const reexport = scan.imports.find((usage) => usage.form === "re-export");
    expect(reexport).toMatchObject({ file: "src/reexport.ts", line: 1, named: ["pad"] });
    const requires = scan.imports.filter((usage) => usage.form === "require");
    expect(requires).toHaveLength(2);
    expect(requires.map((usage) => usage.line)).toEqual([1, 2]);
    expect(requires.every((usage) => usage.importerForm === "cjs")).toBe(true);
  });

  it("counts a star re-export as whole-module usage", async () => {
    const root = app({
      "src/index.ts": [
        'export * from "widget";', // line 1: forwards every export
        'export * as everything from "widget";', // line 2: forwards the namespace
        'export { pad } from "widget";', // line 3: names one binding
      ].join("\n"),
    });

    const scan = await scanAppUsage({ root, packageName: "widget" });

    expect(scan.status).toBe("determined");
    const [star, namespace, named] = scan.imports;
    // Without `usesWholeModule` on the star forms, a removed export would grade
    // as "provably not used" for an app that re-exports the whole module.
    expect(star).toMatchObject({ line: 1, form: "re-export", named: [], usesWholeModule: true });
    expect(namespace).toMatchObject({ line: 2, named: [], usesWholeModule: true });
    expect(named).toMatchObject({ line: 3, named: ["pad"], usesWholeModule: false });
  });

  it("tells an ESM file from a CommonJS one by the package type field", async () => {
    const root = app({
      "package.json": JSON.stringify({ name: "host", type: "module" }),
      "src/esm.ts": 'import "widget";',
    });

    const scan = await scanAppUsage({ root, packageName: "widget" });

    expect(scan.imports[0]).toMatchObject({ importerForm: "esm" });
  });

  it("records dynamic imports with a literal specifier", async () => {
    const root = app({
      "src/lazy.ts": 'async function load() {\n  const w = await import("widget");\n}',
    });

    const scan = await scanAppUsage({ root, packageName: "widget" });

    const [only] = scan.imports;
    expect(only).toMatchObject({ form: "dynamic-import", line: 2, usesWholeModule: true });
  });

  it("marks a computed specifier undetermined instead of assuming", async () => {
    const root = app({
      "src/runtime.ts": 'const w = await import("widget/" + name);',
    });

    const scan = await scanAppUsage({ root, packageName: "widget" });

    expect(scan.status).toBe("undetermined");
    expect(scan.imports).toHaveLength(0);
    expect(scan.reasons.join(" ")).toContain("src/runtime.ts:1");
  });

  it("matches names under an npm alias too", async () => {
    const root = app({
      "src/index.ts": 'import { pad } from "my-widget";',
    });

    const scan = await scanAppUsage({ root, packageName: "widget", aliases: ["my-widget"] });

    expect(scan.imports).toHaveLength(1);
    expect(scan.imports[0]?.specifier).toBe("my-widget");
  });

  it("skips node_modules and reports nothing for an app that never imports it", async () => {
    const root = app({
      "node_modules/widget/index.js": 'import { pad } from "widget";',
      "src/other.ts": 'import chalk from "chalk";',
    });

    const scan = await scanAppUsage({ root, packageName: "widget" });

    expect(scan.status).toBe("determined");
    expect(scan.imports).toHaveLength(0);
  });
});
