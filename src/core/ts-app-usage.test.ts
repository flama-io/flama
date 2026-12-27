/**
 * Tests for the TypeScript half of the app-usage scan.
 *
 * These prove the two things the general scan cannot: that a use is found where
 * the app writes it rather than where a re-export hides it, and that anything
 * the app's own TypeScript project could not answer is reported as
 * `undetermined` with a file and a reason — never as "the app does not use it".
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { scanTsAppUsage } from "./ts-app-usage.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A TypeScript app directory with the given files. */
function app(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), "flama-ts-usage-"));
  tempDirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  return root;
}

const TSCONFIG = JSON.stringify({
  compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] }, jsx: "react-jsx" },
  include: ["src"],
});

describe("scanTsAppUsage", () => {
  it("records every import form with the file and line it is written on", async () => {
    const root = app({
      "tsconfig.json": TSCONFIG,
      "src/index.ts": [
        'import widget from "widget";', // line 1: default
        'import { pad, trim } from "widget";', // line 2: named
        'import * as everything from "widget";', // line 3: namespace
        'import { pad as rightPad } from "widget";', // line 4: renamed
        'import type { Widget } from "widget";', // line 5: type-only
        'import "widget/deep";', // line 6: subpath, side-effect
      ].join("\n"),
    });

    const scan = await scanTsAppUsage({ root, packageName: "widget" });

    expect(scan.status).toBe("determined");
    expect(scan.filesRead).toBe(1);
    const [def, named, whole, renamed, typeOnly, deep] = scan.imports;
    expect(def).toMatchObject({ line: 1, usesDefault: true, named: [] });
    expect(named).toMatchObject({ line: 2, named: ["pad", "trim"], usesWholeModule: false });
    expect(whole).toMatchObject({ line: 3, usesWholeModule: true });
    // The binding the app writes is renamed; the name the package exports is
    // the one a removed-export report has to name.
    expect(renamed).toMatchObject({ line: 4, named: ["pad"], usesDefault: false });
    expect(typeOnly).toMatchObject({ line: 5, typeOnly: true, named: ["Widget"] });
    expect(deep).toMatchObject({ line: 6, subpath: "./deep" });
  });

  it("records require(), import type and dynamic import()", async () => {
    const root = app({
      "tsconfig.json": TSCONFIG,
      "src/index.ts": [
        'import widget = require("widget");', // line 1: CommonJS import-equals
        'import type { Widget } from "widget/deep";', // line 2: type import of a subpath
        "async function load() {", // line 3
        '  const w = await import("widget");', // line 4: dynamic
        "}",
      ].join("\n"),
    });

    const scan = await scanTsAppUsage({ root, packageName: "widget" });

    expect(scan.status).toBe("determined");
    const [equals, typeImport, dynamic] = scan.imports;
    expect(equals).toMatchObject({ line: 1, form: "require", usesWholeModule: true });
    expect(typeImport).toMatchObject({
      line: 2,
      form: "static-import",
      typeOnly: true,
      subpath: "./deep",
    });
    expect(dynamic).toMatchObject({ line: 4, form: "dynamic-import", usesWholeModule: true });
  });

  it("records a name used in JSX", async () => {
    const root = app({
      "tsconfig.json": TSCONFIG,
      "src/Cart.tsx": [
        'import { Button } from "widget";', // line 1
        "export function Cart() {",
        "  return (",
        "    <div>",
        '      <Button label="buy" />', // line 5: the use is here
        "    </div>",
        "  );",
        "}",
      ].join("\n"),
    });

    const scan = await scanTsAppUsage({ root, packageName: "widget" });

    // The import line is the only place a text scan can see; the check reports
    // the file either way, and the JSX file has to be read at all.
    expect(scan.status).toBe("determined");
    expect(scan.imports).toEqual([
      expect.objectContaining({
        file: "src/Cart.tsx",
        line: 1,
        named: ["Button"],
        importerForm: "cjs",
      }),
    ]);
  });

  it("follows a re-export through a tsconfig path shortcut", async () => {
    const root = app({
      "tsconfig.json": TSCONFIG,
      "src/lib.ts": 'export { trim as cut } from "widget";',
      "src/orders.ts": 'import { cut } from "@/lib";\nexport function order() { return cut("x"); }',
    });

    const scan = await scanTsAppUsage({ root, packageName: "widget" });

    expect(scan.status).toBe("determined");
    // Reported against the line the app writes — that is the line a reader
    // changes — but naming the package's export, not the local alias.
    expect(scan.imports).toEqual([
      expect.objectContaining({ file: "src/orders.ts", line: 1, named: ["trim"] }),
    ]);
  });

  it("follows a re-export chain and reports every name it delivers", async () => {
    const root = app({
      "tsconfig.json": TSCONFIG,
      "src/lib.ts": 'export { pad } from "widget";\nexport { trim } from "widget";',
      "src/reexport.ts": 'export { pad, trim } from "./lib";',
      "src/orders.ts": 'import { pad, trim } from "@/reexport";',
    });

    const scan = await scanTsAppUsage({ root, packageName: "widget" });

    expect(scan.status).toBe("determined");
    expect(scan.imports).toEqual([
      expect.objectContaining({ file: "src/orders.ts", line: 1, named: ["pad", "trim"] }),
    ]);
  });

  it("counts a whole-module re-export as whole-module usage", async () => {
    const root = app({
      "tsconfig.json": TSCONFIG,
      "src/lib.ts": 'export * from "widget";',
      "src/orders.ts": 'import * as lib from "@/lib";',
    });

    const scan = await scanTsAppUsage({ root, packageName: "widget" });

    expect(scan.status).toBe("determined");
    // Without `usesWholeModule` here, "no named bindings" would read as
    // "uses nothing" for an app that re-exports the whole module.
    expect(scan.imports).toEqual([
      expect.objectContaining({ file: "src/orders.ts", line: 1, usesWholeModule: true, named: [] }),
    ]);
  });

  it("is undetermined when the app has TypeScript source but no tsconfig.json", async () => {
    const root = app({
      "src/orders.ts": 'import { pad } from "widget";',
    });

    const scan = await scanTsAppUsage({ root, packageName: "widget" });

    expect(scan.status).toBe("undetermined");
    // The use is still reported: a break found in one file outranks a project
    // that could not be loaded in full.
    expect(scan.imports).toEqual([
      expect.objectContaining({ file: "src/orders.ts", line: 1, named: ["pad"] }),
    ]);
    expect(scan.reasons.join(" ")).toContain("tsconfig.json");
  });

  it("is undetermined when one file cannot be parsed, naming the file and the reason", async () => {
    const root = app({
      "tsconfig.json": TSCONFIG,
      "src/orders.ts": 'import { pad } from "widget";',
      "src/broken.ts": "export const x = (;\n",
    });

    const scan = await scanTsAppUsage({ root, packageName: "widget" });

    expect(scan.status).toBe("undetermined");
    expect(scan.imports).toHaveLength(1);
    expect(scan.reasons.join(" ")).toContain("src/broken.ts:1");
  });

  it("folds a named and a whole-module use of one line into one record", async () => {
    // A barrel that both re-exports a name and stars the package: the line
    // `import * as lib from "@/lib"` then reaches the package both by name and
    // wholesale. Reporting only the first record would lose the half it did not
    // read, and reporting both would name the same line twice.
    const root = app({
      "tsconfig.json": TSCONFIG,
      "src/lib.ts": 'export { trim } from "widget";\nexport * from "widget";',
      "src/orders.ts": 'import * as lib from "@/lib";',
    });

    const scan = await scanTsAppUsage({ root, packageName: "widget" });

    expect(scan.status).toBe("determined");
    expect(scan.imports).toEqual([
      expect.objectContaining({
        file: "src/orders.ts",
        line: 1,
        named: ["trim"],
        usesWholeModule: true,
      }),
    ]);
  });

  it("is undetermined when an import resolves to no file and no package", async () => {
    // A `paths` entry that no longer matches the tree: `@/lib` maps to
    // `missing/lib`, so the file the app re-exports through cannot be found.
    // The app *is* using `widget` behind it, and the scan cannot see that.
    const root = app({
      "tsconfig.json": JSON.stringify({
        compilerOptions: { baseUrl: ".", paths: { "@/*": ["missing/*"] } },
        include: ["src"],
      }),
      "src/orders.ts": 'import { cut } from "@/lib";',
    });

    const scan = await scanTsAppUsage({ root, packageName: "widget" });

    expect(scan.status).toBe("undetermined");
    expect(scan.imports).toHaveLength(0);
    expect(scan.reasons).toEqual([
      expect.stringMatching(
        /^src\/orders\.ts:1: the import of "@\/lib" resolves to neither a file/,
      ),
    ]);
    expect(scan.reasons[0]).toContain("may hide a use of widget");
  });

  it("is undetermined when a re-export points at a file the scan did not read", async () => {
    // The target is a declaration file: nothing to read the forwarded names from.
    const root = app({
      "tsconfig.json": TSCONFIG,
      "src/orders.ts": 'import { cut } from "./lib";',
      "src/lib.d.ts": "export declare const cut: () => string;",
    });

    const scan = await scanTsAppUsage({ root, packageName: "widget" });

    expect(scan.status).toBe("undetermined");
    expect(scan.reasons).toEqual([
      expect.stringMatching(
        /^src\/orders\.ts:1: the import of "\.\/lib" points at src\/lib\.d\.ts/,
      ),
    ]);
    expect(scan.reasons[0]).toContain("the names it forwards are unknown");
  });

  it("does not treat an asset import as an unknown", async () => {
    // `import "./styles.css"` cannot reach a function, so a front-end app's
    // build-time imports must not turn every scan undetermined.
    const root = app({
      "tsconfig.json": TSCONFIG,
      "src/index.ts": 'import "./styles.css";\nimport { pad } from "widget";',
    });

    const scan = await scanTsAppUsage({ root, packageName: "widget" });

    expect(scan.status).toBe("determined");
    expect(scan.reasons).toEqual([]);
    expect(scan.imports).toEqual([
      expect.objectContaining({ file: "src/index.ts", line: 2, named: ["pad"] }),
    ]);
  });

  it("marks a computed specifier undetermined instead of assuming", async () => {
    const root = app({
      "tsconfig.json": TSCONFIG,
      "src/runtime.ts": 'const w = await import("widget/" + name);',
    });

    const scan = await scanTsAppUsage({ root, packageName: "widget" });

    expect(scan.status).toBe("undetermined");
    expect(scan.imports).toHaveLength(0);
    expect(scan.reasons.join(" ")).toContain("src/runtime.ts:1");
  });

  it("does not report the package for an app that never imports it", async () => {
    const root = app({
      "tsconfig.json": TSCONFIG,
      "src/index.ts": 'import chalk from "chalk";\nexport const ok = chalk;',
    });

    const scan = await scanTsAppUsage({ root, packageName: "widget" });

    expect(scan.status).toBe("determined");
    expect(scan.imports).toHaveLength(0);
    expect(scan.filesRead).toBe(1);
  });

  // A TypeScript app that builds leaves its own JavaScript behind. The scan reads
  // it — a use written only in the output is still a use — and reports it where
  // the app wrote it. Two tests: the map present, and the map gone.
  const BUILD_CONFIG = JSON.stringify({
    compilerOptions: { outDir: "lib", sourceMap: true, strict: true },
    include: ["src", "test"],
  });

  /**
   * An identity source map for one generated file, the shape `tsc --sourceMap`
   * writes: every generated line names the same source line.
   */
  function identityMap(generated: string, source: string): Record<string, unknown> {
    return {
      version: 3,
      file: basename(generated),
      sourceRoot: "",
      // `sources` is relative to the map's own directory, as `tsc` writes it.
      sources: [relative(dirname(generated), source).split("\\").join("/")],
      names: [],
      mappings: "AAAA",
    };
  }

  it("reports a use found in build output at the source line its map names", async () => {
    const root = app({
      "tsconfig.json": BUILD_CONFIG,
      "src/index.ts": 'import { pad } from "widget";\nexport const text = pad("a");',
      "lib/index.js": 'import { pad } from "widget";\nexport const text = pad("a");',
      "lib/index.js.map": JSON.stringify(identityMap("lib/index.js", "src/index.ts")),
    });

    const scan = await scanTsAppUsage({ root, packageName: "widget" });

    // One use, at the line the app wrote — not one for the source and one for the
    // generated copy.
    expect(scan.status).toBe("determined");
    expect(scan.reasons).toEqual([]);
    expect(scan.imports).toEqual([
      expect.objectContaining({ file: "src/index.ts", line: 1, named: ["pad"] }),
    ]);
  });

  it("drops a use found only in build output whose map is gone, and says so", async () => {
    // The build was run with `--sourceMap` off, or the maps were never copied.
    // The generated file's imports resolve from `lib/`, where the source layout
    // does not exist, so what it reports is a fact about the build and not about
    // the app: the app's own `src/index.ts` is scanned in its own right.
    const root = app({
      "tsconfig.json": BUILD_CONFIG,
      "src/index.ts": 'import { pad } from "widget";\nexport const text = pad("a");',
      "lib/index.js": 'import { pad } from "widget";\nexport const text = pad("a");',
    });

    const scan = await scanTsAppUsage({ root, packageName: "widget" });

    expect(scan.status).toBe("undetermined");
    expect(scan.imports).toEqual([
      expect.objectContaining({ file: "src/index.ts", line: 1, named: ["pad"] }),
    ]);
    expect(scan.reasons).toHaveLength(1);
    expect(scan.reasons[0]).toContain("generated build output");
    // Nothing a reviewer could act on names the generated file.
    expect(scan.reasons.join("\n")).not.toContain("lib/index.js");
    expect(scan.reasons.join("\n")).not.toContain("resolves to neither");
  });

  it("does not read build output as a reason when the source is the only copy", async () => {
    // A generated file the map covers, whose only reading is an unresolved import
    // of the source layout: `lib/test/app.test.js` importing `../src/app.js`.
    const root = app({
      "tsconfig.json": BUILD_CONFIG,
      "src/app.ts": "export const pad = (text: string): string => text;",
      "lib/test/app.test.js": 'import { pad } from "../src/app.js";\nvoid pad;',
      "lib/test/app.test.js.map": JSON.stringify(
        identityMap("lib/test/app.test.js", "test/app.test.ts"),
      ),
    });

    const scan = await scanTsAppUsage({ root, packageName: "widget" });

    expect(scan.status).toBe("determined");
    expect(scan.reasons).toEqual([]);
    expect(scan.imports).toEqual([]);
  });
});
