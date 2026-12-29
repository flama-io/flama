/**
 * Tests for loading an app's TypeScript project from its own `tsconfig.json`.
 *
 * The rules these prove: detection needs no flag and does not mistake a stray
 * `.d.ts` for a project; `paths` shortcuts reach the app's own files, also
 * through an `extends`; a config that is missing, malformed, unreadable or
 * split across `references` each comes back as its own actionable problem; a
 * syntax error names a file and a line without costing the other files; and a
 * file with a problem is never dropped from the list of app sources.
 */

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { loadTsProject, resolveImport, type TsProjectUnit } from "./ts-project.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A private app directory with the given files. */
function app(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), "flama-ts-project-"));
  tempDirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  return root;
}

/**
 * Whether making a file unreadable would actually work here.
 *
 * Mode bits mean nothing to root, so a permission test run as root would test
 * nothing; those cases skip instead of passing vacuously.
 */
function permissionsAreEnforced(): boolean {
  return process.getuid !== undefined && process.getuid() !== 0;
}

/** The relative paths of a project's files, for a one-line assertion. */
function namesOf(root: string, files: readonly { file: string }[]): string[] {
  return files.map((entry) => entry.file);
}

describe("detecting a TypeScript app", () => {
  it("finds the four TypeScript extensions next to the JavaScript ones", () => {
    const root = app({
      "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true } }),
      "src/index.ts": "export const index = 1;\n",
      "src/component.tsx": "export const view = () => null;\n",
      "src/worker.mts": "export const worker = 1;\n",
      "src/legacy.cts": "export const legacy = 1;\n",
      "src/helper.js": "export const helper = 1;\n",
      "src/style.css": "body {}\n",
    });

    const project = loadTsProject(root);

    expect(project.isTypeScript).toBe(true);
    expect(namesOf(root, project.files)).toEqual([
      "src/component.tsx",
      "src/helper.js",
      "src/index.ts",
      "src/legacy.cts",
      "src/worker.mts",
    ]);
    expect(project.files.map((file) => file.language)).toEqual([
      "typescript",
      "javascript",
      "typescript",
      "typescript",
      "typescript",
    ]);
    expect(project.compilerOptions.strict).toBe(true);
    expect(project.problems).toEqual([]);
  });

  it("reports a JavaScript-only app as not TypeScript", () => {
    const root = app({
      "package.json": JSON.stringify({ name: "plain-js" }),
      "src/index.js": "export const index = 1;\n",
      "src/cli.mjs": "console.log(index);\n",
    });

    const project = loadTsProject(root);

    expect(project.isTypeScript).toBe(false);
    expect(project.files).toEqual([]);
    expect(project.problems).toEqual([]);
  });

  it("does not call an app TypeScript because of a stray .d.ts", () => {
    const root = app({
      "src/index.js": "export const index = 1;\n",
      "types/globals.d.ts": "export declare const globals: unknown;\n",
    });

    expect(loadTsProject(root).isTypeScript).toBe(false);
  });

  it("counts a lone .d.ts plus a tsconfig.json as a TypeScript app", () => {
    const root = app({
      "tsconfig.json": JSON.stringify({ include: ["types"] }),
      "types/globals.d.ts": "export declare const globals: unknown;\n",
    });

    const project = loadTsProject(root);

    expect(project.isTypeScript).toBe(true);
    expect(namesOf(root, project.files)).toEqual(["types/globals.d.ts"]);
  });

  it("treats a tsconfig.json as enough on its own", () => {
    const root = app({
      "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true } }),
      "README.md": "no source at all\n",
    });

    const project = loadTsProject(root);

    expect(project.isTypeScript).toBe(true);
    expect(project.files).toEqual([]);
  });

  it("ignores node_modules and build output", () => {
    const root = app({
      "tsconfig.json": JSON.stringify({ compilerOptions: {} }),
      "src/index.ts": "export const index = 1;\n",
      "node_modules/dep/index.ts": "export const dep = 1;\n",
      "dist/index.js": "export const built = 1;\n",
      "build/index.js": "export const built = 1;\n",
      "coverage/index.js": "export const covered = 1;\n",
    });

    expect(namesOf(root, loadTsProject(root).files)).toEqual(["src/index.ts"]);
  });
});

describe("which files the app's config includes", () => {
  it("lists own source files outside `include` too, and says which are included", () => {
    const root = app({
      "tsconfig.json": JSON.stringify({ include: ["src"] }),
      "src/index.ts": "export const index = 1;\n",
      "src/deep/util.ts": "export const util = 1;\n",
      "tests/index.test.ts": "export const test = 1;\n",
    });

    const project = loadTsProject(root);

    expect(namesOf(root, project.files)).toEqual([
      "src/deep/util.ts",
      "src/index.ts",
      "tests/index.test.ts",
    ]);
    expect(project.includedFiles).toEqual(["src/deep/util.ts", "src/index.ts"]);
    expect(project.files.find((file) => file.file === "tests/index.test.ts")?.included).toBe(false);
  });

  it("keeps a file named by `files` even where discovery would skip it", () => {
    const root = app({
      "tsconfig.json": JSON.stringify({ files: ["src/index.ts", "shims.d.ts"] }),
      "src/index.ts": "export const index = 1;\n",
      "shims.d.ts": "declare module '*.css';\n",
    });

    const project = loadTsProject(root);

    expect(project.includedFiles).toEqual(["shims.d.ts", "src/index.ts"]);
  });

  it("leaves out a `files` entry that is not the app's source, on purpose", () => {
    // `includedFiles` only ever names a file this loader listed as app source.
    // Build output is not the app's source, so a `files` entry pointing into it
    // is not included and not a fault: the loader claims nothing about it.
    const root = app({
      "tsconfig.json": JSON.stringify({
        compilerOptions: { outDir: "dist" },
        files: ["src/index.ts", "dist/bundle.js"],
      }),
      "src/index.ts": "export const index = 1;\n",
      "dist/bundle.js": "export const built = 1;\n",
    });

    const project = loadTsProject(root);

    expect(namesOf(root, project.files)).toEqual(["src/index.ts"]);
    expect(project.includedFiles).toEqual(["src/index.ts"]);
    expect(project.problems).toEqual([]);
  });

  it("honours `exclude`, including the output directory", () => {
    const root = app({
      "tsconfig.json": JSON.stringify({
        compilerOptions: { outDir: "dist" },
        exclude: ["src/generated", "dist"],
      }),
      "src/index.ts": "export const index = 1;\n",
      "src/generated/api.ts": "export const api = 1;\n",
      "dist/index.js": "export const built = 1;\n",
    });

    const project = loadTsProject(root);

    // `dist` is build output: not the app's source at all.
    expect(namesOf(root, project.files)).toEqual(["src/generated/api.ts", "src/index.ts"]);
    expect(project.includedFiles).toEqual(["src/index.ts"]);
  });
});

describe("brace patterns in `include` and `exclude`", () => {
  it("matches every extension a `{ts,tsx}` group names", () => {
    const root = app({
      "tsconfig.json": JSON.stringify({ include: ["src/**/*.{ts,tsx}"] }),
      "src/index.ts": "export const index = 1;\n",
      "src/app.tsx": "export const app = 1;\n",
      "src/worker.mts": "export const worker = 1;\n",
    });

    const project = loadTsProject(root);

    expect(project.includedFiles).toEqual(["src/app.tsx", "src/index.ts"]);
  });

  it("matches nested groups, and reads them as alternatives", () => {
    const root = app({
      "tsconfig.json": JSON.stringify({ include: ["src/*.{ts,{tsx,mts}}"] }),
      "src/index.ts": "export const index = 1;\n",
      "src/app.tsx": "export const app = 1;\n",
      "src/worker.mts": "export const worker = 1;\n",
      "src/skip.cts": "export const skip = 1;\n",
    });

    expect(loadTsProject(root).includedFiles).toEqual([
      "src/app.tsx",
      "src/index.ts",
      "src/worker.mts",
    ]);
  });

  it("reads a brace in `exclude` the same way", () => {
    const root = app({
      "tsconfig.json": JSON.stringify({
        include: ["src"],
        exclude: ["src/**/*.{test,spec}.ts"],
      }),
      "src/index.ts": "export const index = 1;\n",
      "src/index.test.ts": "export const test = 1;\n",
      "src/index.spec.ts": "export const spec = 1;\n",
    });

    expect(loadTsProject(root).includedFiles).toEqual(["src/index.ts"]);
  });

  it("reads an unmatched brace as the character it is, so it matches nothing", () => {
    // The blind spot, stated rather than guessed at: TypeScript reads an
    // unclosed `{` or a lone `}` literally, and so does this loader.
    const unclosed = app({
      "tsconfig.json": JSON.stringify({ include: ["src/**/*.{ts"] }),
      "src/index.ts": "export const index = 1;\n",
    });
    expect(loadTsProject(unclosed).includedFiles).toEqual([]);

    const loneClose = app({
      "tsconfig.json": JSON.stringify({ include: ["src/**/index}.ts"] }),
      "src/index.ts": "export const index = 1;\n",
    });
    expect(loadTsProject(loneClose).includedFiles).toEqual([]);
  });
});

describe("compiler options, `extends`, `baseUrl` and `paths`", () => {
  it("inherits the settings of an extended config", () => {
    const root = app({
      "tsconfig.base.json": JSON.stringify({
        compilerOptions: { strict: true, jsx: "react-jsx", target: "ES2022" },
      }),
      "tsconfig.json": JSON.stringify({
        extends: "./tsconfig.base.json",
        compilerOptions: { checkJs: true },
      }),
      "src/index.ts": "export const index = 1;\n",
    });

    const project = loadTsProject(root);

    expect(project.compilerOptions).toMatchObject({
      strict: true,
      checkJs: true,
      // TypeScript's own spelling of the enum member for `"react-jsx"`.
      jsx: "ReactJSX",
      target: "ES2022",
    });
    expect(project.problems).toEqual([]);
  });

  it("resolves `@/orders` to the app's own file", () => {
    const root = app({
      "tsconfig.json": JSON.stringify({
        compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] } },
      }),
      "src/orders/service.ts": "export const orders = 1;\n",
      "src/index.ts": 'import { orders } from "@/orders/service";\n',
    });
    const project = loadTsProject(root);

    const resolution = resolveImport(project, "@/orders/service", "src/index.ts");

    expect(resolution).toEqual({
      kind: "own-file",
      specifier: "@/orders/service",
      file: "src/orders/service.ts",
      absolutePath: join(root, "src/orders/service.ts"),
    });
  });

  it("resolves a shortcut through an extended config's `paths`", () => {
    const root = app({
      "tsconfig.base.json": JSON.stringify({
        compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] } },
      }),
      "tsconfig.json": JSON.stringify({ extends: "./tsconfig.base.json", include: ["src"] }),
      "src/orders/service.ts": "export const orders = 1;\n",
    });
    const project = loadTsProject(root);

    expect(resolveImport(project, "@/orders/service")).toMatchObject({
      kind: "own-file",
      file: "src/orders/service.ts",
    });
    expect(project.compilerOptions.paths).toEqual([
      { pattern: "@/*", targets: [join(root, "src/*")] },
    ]);
  });

  it("reads `paths` without a `baseUrl` against the config directory", () => {
    const root = app({
      "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "~/*": ["./src/*"] } } }),
      "src/orders/service.ts": "export const orders = 1;\n",
    });

    expect(resolveImport(loadTsProject(root), "~/orders/service")).toMatchObject({
      kind: "own-file",
      file: "src/orders/service.ts",
    });
  });

  it("prefers a mapped own file over a package of the same name", () => {
    const root = app({
      "tsconfig.json": JSON.stringify({
        compilerOptions: { paths: { "@scope/orders": ["src/orders/index.ts"] } },
      }),
      "src/orders/index.ts": "export const orders = 1;\n",
    });

    expect(resolveImport(loadTsProject(root), "@scope/orders")).toMatchObject({
      kind: "own-file",
      file: "src/orders/index.ts",
    });
  });
});

describe("resolving an import", () => {
  it("calls a bare specifier an npm package name", () => {
    const root = app({
      "tsconfig.json": JSON.stringify({}),
      "src/index.ts": "export const i = 1;\n",
    });
    const project = loadTsProject(root);

    expect(resolveImport(project, "react")).toEqual({
      kind: "package",
      specifier: "react",
      name: "react",
      subpath: ".",
    });
    expect(resolveImport(project, "react/jsx-runtime")).toMatchObject({
      kind: "package",
      name: "react",
      subpath: "./jsx-runtime",
    });
    expect(resolveImport(project, "@scope/pkg/deep")).toMatchObject({
      kind: "package",
      name: "@scope/pkg",
      subpath: "./deep",
    });
  });

  it("resolves a relative import from the file that writes it", () => {
    const root = app({
      "tsconfig.json": JSON.stringify({}),
      "src/orders/service.ts": 'import { id } from "./id";\n',
      "src/orders/id.ts": "export const id = 1;\n",
      "src/orders/id.test.ts": "export const test = 1;\n",
    });
    const project = loadTsProject(root);

    expect(resolveImport(project, "./id", "src/orders/service.ts")).toMatchObject({
      kind: "own-file",
      file: "src/orders/id.ts",
    });
    // Written from another file in the same directory, it reaches the same file
    // and still not the test.
    expect(resolveImport(project, "./id", "src/orders/other.ts")).toMatchObject({
      kind: "own-file",
      file: "src/orders/id.ts",
    });
  });

  it("reads a specifier written with an emitted extension as its source file", () => {
    const root = app({
      "tsconfig.json": JSON.stringify({ compilerOptions: { module: "NodeNext" } }),
      "src/app.ts": "export const order = 1;\n",
      "src/view.tsx": "export const view = () => null;\n",
      "src/helper.js": "export const helper = 1;\n",
      "test/app.test.ts":
        'import { order } from "../src/app.js";\n' +
        'import { view } from "../src/view.jsx";\n' +
        'import { helper } from "../src/helper.js";\n',
    });
    const project = loadTsProject(root);

    // What a NodeNext app writes: the emitted name, which is the source file.
    expect(resolveImport(project, "../src/app.js", "test/app.test.ts")).toMatchObject({
      kind: "own-file",
      file: "src/app.ts",
    });
    expect(resolveImport(project, "../src/view.jsx", "test/app.test.ts")).toMatchObject({
      kind: "own-file",
      file: "src/view.tsx",
    });
    // The file as written wins when there is one, so `allowJs` still decides.
    expect(resolveImport(project, "../src/helper.js", "test/app.test.ts")).toMatchObject({
      kind: "unresolved",
    });
    // An emitted extension on a file that does not exist stays unresolved.
    expect(resolveImport(project, "../src/missing.js", "test/app.test.ts")).toMatchObject({
      kind: "unresolved",
    });

    const withAllowJs = app({
      "tsconfig.json": JSON.stringify({ compilerOptions: { allowJs: true } }),
      "src/helper.js": "export const helper = 1;\n",
      "src/index.ts": 'import { helper } from "./helper.js";\n',
    });
    expect(resolveImport(loadTsProject(withAllowJs), "./helper.js", "src/index.ts")).toMatchObject({
      kind: "own-file",
      file: "src/helper.js",
    });
  });

  it("reads a directory as its `index` file", () => {
    const root = app({
      "tsconfig.json": JSON.stringify({}),
      "src/orders/index.ts": "export const orders = 1;\n",
      "src/service.ts": 'import { orders } from "./orders";\n',
    });
    const project = loadTsProject(root);

    expect(resolveImport(project, "./orders", "src/service.ts")).toMatchObject({
      kind: "own-file",
      file: "src/orders/index.ts",
    });
  });

  it("does not resolve a JavaScript file the config does not allow", () => {
    const root = app({
      "tsconfig.json": JSON.stringify({ compilerOptions: { allowJs: false } }),
      "src/helper.js": "export const helper = 1;\n",
      "src/index.ts": 'import { helper } from "./helper";\n',
    });
    const project = loadTsProject(root);

    expect(resolveImport(project, "./helper", "src/index.ts")).toMatchObject({
      kind: "unresolved",
    });

    const withAllowJs = app({
      "tsconfig.json": JSON.stringify({ compilerOptions: { allowJs: true } }),
      "src/helper.js": "export const helper = 1;\n",
      "src/index.ts": 'import { helper } from "./helper";\n',
    });
    expect(resolveImport(loadTsProject(withAllowJs), "./helper", "src/index.ts")).toMatchObject({
      kind: "own-file",
      file: "src/helper.js",
    });
  });

  it.each([
    [{ checkJs: true }, true],
    [{ checkJs: true, allowJs: false }, false],
    [{ checkJs: false }, false],
  ])("reads whether JavaScript is part of the project from %j", (compilerOptions, expected) => {
    const root = app({
      "tsconfig.json": JSON.stringify({ compilerOptions }),
      "src/index.ts": "export {};\n",
    });
    expect(loadTsProject(root).compilerOptions.allowJs).toBe(expected);
  });

  it("never maps an unmapped `@/...` shortcut onto a package", () => {
    const root = app({
      "tsconfig.json": JSON.stringify({}),
      "src/index.ts": "export const i = 1;\n",
    });
    const project = loadTsProject(root);

    expect(resolveImport(project, "@/orders")).toEqual({
      kind: "unresolved",
      specifier: "@/orders",
      reason: expect.stringContaining("neither a relative path nor a package name"),
    });
  });

  it("names the Node built-ins", () => {
    const root = app({
      "tsconfig.json": JSON.stringify({}),
      "src/index.ts": "export const i = 1;\n",
    });
    const project = loadTsProject(root);

    expect(resolveImport(project, "node:fs")).toMatchObject({ kind: "builtin", name: "node:fs" });
    expect(resolveImport(project, "fs")).toMatchObject({ kind: "builtin", name: "fs" });
  });

  it("reports a relative import that matches no file", () => {
    const root = app({
      "tsconfig.json": JSON.stringify({}),
      "src/index.ts": "export const i = 1;\n",
    });
    const project = loadTsProject(root);

    expect(resolveImport(project, "./missing", "src/index.ts")).toMatchObject({
      kind: "unresolved",
      reason: expect.stringContaining("src/index.ts"),
    });
  });
});

describe("typed problems", () => {
  const typescriptApp: Readonly<Record<string, string>> = {
    "src/index.ts": "export const index = 1;\n",
  };

  it("reports a missing tsconfig.json", () => {
    const project = loadTsProject(app(typescriptApp));

    expect(project.problems).toHaveLength(1);
    expect(project.problems[0]).toMatchObject({ kind: "tsconfig-missing", line: undefined });
    expect(project.problems[0]?.reason).toContain("tsconfig.json");
    expect(project.files).toHaveLength(1);
  });

  it("reports a malformed tsconfig.json", () => {
    const root = app({ ...typescriptApp, "tsconfig.json": '{ "include": ["src",, ] }' });

    const project = loadTsProject(root);

    // The whole list: a second problem for the same config would be one fault
    // reported twice, and a shorter list would be a dropped fault.
    expect(project.problems.map(({ kind, file }) => [kind, file])).toEqual([
      ["tsconfig-malformed", "tsconfig.json"],
    ]);
    expect(project.problems[0]?.reason).toContain("not valid JSON");
    expect(namesOf(root, project.files)).toEqual(["src/index.ts"]);
    // TypeScript's own parser keeps the part of the config it could read, and so
    // does this loader: the fault is reported, and the sources it still understood
    // are listed rather than lost.
    expect(project.includedFiles).toEqual(["src/index.ts"]);
  });

  it.skipIf(!permissionsAreEnforced())("reports an unreadable tsconfig.json", () => {
    const root = app({ ...typescriptApp, "tsconfig.json": JSON.stringify({ include: ["src"] }) });
    chmodSync(join(root, "tsconfig.json"), 0o000);
    const project = loadTsProject(root);

    // Exactly one: the empty text a failed read leaves behind must not also come
    // back as a malformed config the app never wrote.
    expect(project.problems.map(({ kind, file }) => [kind, file])).toEqual([
      ["tsconfig-unreadable", "tsconfig.json"],
    ]);
    expect(project.compilerOptions.paths).toEqual([]);
    expect(namesOf(root, project.files)).toEqual(["src/index.ts"]);
  });

  it("reports an `extends` that points nowhere", () => {
    const project = loadTsProject(
      app({ ...typescriptApp, "tsconfig.json": JSON.stringify({ extends: "./nope.json" }) }),
    );

    // TypeScript reports this missing file twice; the loader says it once, and
    // names the file to create rather than an absolute path.
    expect(project.problems.map(({ kind, file }) => [kind, file])).toEqual([
      ["extends-unresolved", "nope.json"],
    ]);
    expect(project.problems[0]?.reason).toContain("./nope.json");
  });

  it.skipIf(!permissionsAreEnforced())(
    "reports an `extends` target that exists but cannot be read",
    () => {
      // The test the existence check above cannot reach: `existsSync` sees the
      // file, so only TypeScript's own "cannot read file" diagnostic (TS5083,
      // emitted once) can surface the fault. Were it swallowed, the loader
      // would return `problems: []` and silently fall back to default compiler
      // options — the silent drop this loader must never do.
      const root = app({
        ...typescriptApp,
        "tsconfig.base.json": JSON.stringify({ compilerOptions: { strict: true } }),
        "tsconfig.json": JSON.stringify({ extends: "./tsconfig.base.json" }),
      });
      chmodSync(join(root, "tsconfig.base.json"), 0o000);

      const project = loadTsProject(root);

      expect(project.problems.map(({ kind, file }) => [kind, file])).toEqual([
        ["extends-unresolved", "tsconfig.base.json"],
      ]);
      expect(project.problems[0]?.reason).toContain("Cannot read file");
      expect(namesOf(root, project.files)).toEqual(["src/index.ts"]);
    },
  );

  it("reports a reference that reaches outside the app directory", () => {
    const project = loadTsProject(
      app({
        ...typescriptApp,
        "tsconfig.json": JSON.stringify({ references: [{ path: "../lib" }] }),
      }),
    );

    // Only this directory is copied and compiled, so a project next door is not
    // checked: saying so is the difference between "nothing broke" and "nothing
    // was looked at", and the report has to make the second one clear.
    expect(project.problems).toHaveLength(1);
    expect(project.problems[0]).toMatchObject({
      kind: "project-references",
      file: "tsconfig.json",
    });
    expect(project.problems[0]?.reason).toContain("../lib");
    expect(project.problems[0]?.reason).toContain("outside the app directory");
  });

  it("never calls a linked project read when its config is not there", () => {
    const project = loadTsProject(
      app({
        ...typescriptApp,
        "tsconfig.json": JSON.stringify({ references: [{ path: "./packages/lib" }] }),
        "packages/lib/src/index.ts": "export const lib = 1;\n",
      }),
    );

    expect(project.problems.map(({ kind }) => kind)).toEqual(["project-references"]);
    expect(project.problems[0]?.reason).toContain("./packages/lib");
    // The link that could not be read is not dropped, and the app is not
    // reported as a set of projects it is not: only its own config is here.
    expect(project.projects.map((entry) => entry.projectDir)).toEqual(["."]);
  });
  it.skipIf(!permissionsAreEnforced())(
    "reports an unreadable source file and keeps it in the list",
    () => {
      const root = app({
        ...typescriptApp,
        "tsconfig.json": JSON.stringify({ include: ["src"] }),
        "src/locked.ts": "export const locked = 1;\n",
      });
      chmodSync(join(root, "src/locked.ts"), 0o000);

      const project = loadTsProject(root);

      const locked = project.problems.filter((entry) => entry.file === "src/locked.ts");
      expect(locked).toHaveLength(1);
      expect(locked[0]).toMatchObject({ kind: "file-unreadable", line: undefined });
      expect(namesOf(root, project.files)).toContain("src/locked.ts");
    },
  );
});

describe("a source file with a syntax error", () => {
  it("names the file, the line and the reason, and keeps the other files", () => {
    const root = app({
      "tsconfig.json": JSON.stringify({ include: ["src"] }),
      "src/index.ts": 'import { broken } from "./broken";\nexport const index = broken + 1;\n',
      "src/broken.ts": [
        "export const ok = 1;", // line 1
        "", // line 2
        "export const broken = ;", // line 3: syntax error
        "", // line 4
      ].join("\n"),
    });

    const project = loadTsProject(root);

    const broken = project.problems.find((entry) => entry.file === "src/broken.ts");
    expect(broken).toMatchObject({ kind: "file-syntax-error", line: 3 });
    expect(broken?.reason).toContain("cannot parse");
    expect(namesOf(root, project.files)).toEqual(["src/broken.ts", "src/index.ts"]);
    expect(project.problems.filter((entry) => entry.kind === "file-syntax-error")).toHaveLength(1);
  });

  it("does not report a type error as a problem", () => {
    const root = app({
      "tsconfig.json": JSON.stringify({ include: ["src"], compilerOptions: { strict: true } }),
      "src/index.ts": 'export const index: number = "not a number";\n',
    });

    expect(loadTsProject(root).problems).toEqual([]);
  });
});

describe("a config named by the caller", () => {
  it("loads the config it is pointed at, wherever it sits", () => {
    const root = app({
      "tsconfig.app.json": JSON.stringify({
        compilerOptions: { strict: true, paths: { "@/*": ["./src/*"] } },
      }),
      "src/index.ts": "export const index = 1;\n",
      "src/orders/service.ts": "export const orders = 1;\n",
    });

    const project = loadTsProject(root, { tsConfigPath: "tsconfig.app.json" });

    expect(project.isTypeScript).toBe(true);
    expect(project.compilerOptions.strict).toBe(true);
    expect(project.includedFiles).toEqual(["src/index.ts", "src/orders/service.ts"]);
    expect(resolveImport(project, "@/orders/service")).toMatchObject({
      kind: "own-file",
      file: "src/orders/service.ts",
    });
  });

  it("reports a config that is not there", () => {
    const project = loadTsProject(app(typescriptAppFixture()), {
      tsConfigPath: "tsconfig.app.json",
    });

    expect(project.problems).toHaveLength(1);
    expect(project.problems[0]).toMatchObject({
      kind: "tsconfig-missing",
      file: "tsconfig.app.json",
    });
  });
});

function typescriptAppFixture(): Readonly<Record<string, string>> {
  return { "src/index.ts": "export const index = 1;\n" };
}

describe("a monorepo linked through project references", () => {
  /** A root app over `src` that links two packages, the second one to the first. */
  function monorepo(): Record<string, string> {
    const projectConfig = JSON.stringify({ compilerOptions: { strict: true }, include: ["src"] });
    return {
      ...typescriptAppFixture(),
      "tsconfig.json": JSON.stringify({
        compilerOptions: { strict: true },
        include: ["src"],
        references: [{ path: "./packages/beta" }],
      }),
      "packages/alpha/tsconfig.json": projectConfig,
      "packages/alpha/src/index.ts": "export const alpha = 1;\n",
      "packages/beta/tsconfig.json": JSON.stringify({
        compilerOptions: { strict: true },
        include: ["src"],
        references: [{ path: "../alpha" }],
      }),
      "packages/beta/src/index.ts":
        'import { alpha } from "../alpha/src/index";\nexport const beta = alpha;\n',
      "packages/beta/src/legacy.js": "export const legacy = 1;\n",
    };
  }

  /**
   * The linked projects, without the app's own.
   *
   * `projects` starts with the app's own config — the config the app itself
   * builds from is a project like any other, and the Vite root is one with no
   * files at all — so an assertion about the references reads the rest.
   */
  function linked(project: ReturnType<typeof loadTsProject>): readonly TsProjectUnit[] {
    return project.projects.slice(1);
  }

  it("reads every linked project, however deep the chain goes", () => {
    const project = loadTsProject(app(monorepo()));

    // The app's own config is the first project, then `beta` — what the root
    // names — and then `alpha`, what `beta` names: a chain is followed all the
    // way, so a break in either project is a break of this app.
    expect(project.projects.map((entry) => entry.projectDir)).toEqual([
      ".",
      "packages/beta",
      "packages/alpha",
    ]);
    const sources = linked(project).flatMap((entry) => entry.files);
    expect(namesOf(project.root, sources)).toEqual([
      "packages/beta/src/index.ts",
      "packages/beta/src/legacy.js",
      "packages/alpha/src/index.ts",
    ]);
    // Each linked project claims its own files under its own `tsconfig.json`:
    // `allowJs` is off there, so `legacy.js` is found but not compiled.
    expect(sources.map((file) => [file.file, file.included])).toEqual([
      ["packages/beta/src/index.ts", true],
      ["packages/beta/src/legacy.js", false],
      ["packages/alpha/src/index.ts", true],
    ]);
    // They are not the root app's own sources: its `include` is `src`.
    expect(project.includedFiles).toEqual(["src/index.ts"]);
    expect(project.problems).toEqual([]);
  });

  it("keeps each project's own compiler options", () => {
    const project = loadTsProject(
      app({
        ...typescriptAppFixture(),
        "tsconfig.json": JSON.stringify({
          compilerOptions: { strict: true, target: "ES2022", lib: ["ES2022", "DOM"] },
          include: ["src"],
          references: [{ path: "./packages/lib" }],
        }),
        "packages/lib/tsconfig.json": JSON.stringify({
          compilerOptions: { strict: false, target: "ES5", lib: ["ES5"], types: [] },
          include: ["src"],
        }),
        "packages/lib/src/index.ts": "export const lib = 1;\n",
      }),
    );

    // The two build separately, each under the rules it declares, so the app's
    // `strict` is not a claim about the package and neither's options stand in
    // for the other's. Both come back as they were written, and nothing between
    // them is compared: `tsc -b` does not compare either.
    expect(project.projects.map((entry) => entry.compilerOptions.strict)).toEqual([true, false]);
    expect(project.projects.map((entry) => entry.compilerOptions.target)).toEqual([
      "ES2022",
      "ES5",
    ]);
    expect(linked(project)[0]?.compilerOptions.lib).toEqual(["lib.es5.d.ts"]);
    expect(project.problems).toEqual([]);
  });

  it("stops at a project it has already read, however the references cycle", () => {
    const root = app({
      ...typescriptAppFixture(),
      "tsconfig.json": JSON.stringify({
        include: ["src"],
        references: [{ path: "./packages/beta" }],
      }),
      "packages/beta/tsconfig.json": JSON.stringify({
        include: ["src"],
        references: [{ path: "../alpha" }],
      }),
      "packages/beta/src/index.ts": "export const beta = 1;\n",
      "packages/alpha/tsconfig.json": JSON.stringify({
        include: ["src"],
        references: [{ path: "../beta" }],
      }),
      "packages/alpha/src/index.ts": "export const alpha = 1;\n",
    });

    const cyclic = loadTsProject(root);
    expect(
      namesOf(
        root,
        linked(cyclic).flatMap((entry) => entry.files),
      ).sort(),
    ).toEqual(["packages/alpha/src/index.ts", "packages/beta/src/index.ts"]);
  });

  it("takes the Vite root's empty config as a project with nothing to compile", () => {
    const root = app({
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./packages/lib" }] }),
      "packages/lib/tsconfig.json": JSON.stringify({ include: ["src"] }),
      "packages/lib/src/index.ts": "export const lib = 1;\n",
    });

    const project = loadTsProject(root);

    // The layout every Vite app starts from: the root names the projects and
    // holds no source of its own. It is a project the app builds from, with
    // nothing to compile — not a fault, and not an app with no source.
    expect(project.isTypeScript).toBe(true);
    expect(project.includedFiles).toEqual([]);
    // What each project holds is its `included` files: the app's own walk covers
    // the whole directory, so the root's unit lists the package's file too, with
    // `included` false — the root claims nothing.
    expect(
      project.projects.map((entry) => [
        entry.projectDir,
        namesOf(
          root,
          entry.files.filter((file) => file.included),
        ),
      ]),
    ).toEqual([
      [".", []],
      ["packages/lib", ["packages/lib/src/index.ts"]],
    ]);
    expect(project.problems).toEqual([]);
  });

  it("reads a linked project the app's own walk never entered", () => {
    const root = app({
      ...typescriptAppFixture(),
      "tsconfig.json": JSON.stringify({
        include: ["src"],
        references: [{ path: "./packages/lib" }],
      }),
      "packages/lib/tsconfig.json": JSON.stringify({ include: ["src"] }),
      // `dist` is build output to the app's walk, so the app never sees what is
      // in the package's own `dist`: the package's walk is a walk of its own.
      "packages/lib/src/index.ts": "export const lib = 1;\n",
    });

    const project = loadTsProject(root);

    expect(namesOf(root, linked(project)[0]?.files ?? [])).toEqual(["packages/lib/src/index.ts"]);
  });

  it("reports a linked project whose sources are too many or too large to read", () => {
    const root = app({
      ...typescriptAppFixture(),
      "tsconfig.json": JSON.stringify({
        include: ["src"],
        references: [{ path: "./packages/lib" }],
      }),
      "packages/lib/tsconfig.json": JSON.stringify({ include: ["src"] }),
      "packages/lib/src/index.ts": "export const lib = 1;\n",
      // Over the size limit, so the package's walk stops early and the list of
      // its sources is incomplete: that has to be said, under the project the
      // limit was hit in, not quietly under the app.
      "packages/lib/src/huge.ts": `export const huge = "${"x".repeat(2 * 1024 * 1024 + 1)}";\n`,
    });

    const project = loadTsProject(root);

    // Both walks hit it: the app's walk passes through the package on its way to
    // the rest of the app, and the package's walk is its own. Each says so about
    // itself — the app under `.`, the package under its own directory — so no
    // limit is reported under a walk that did not hit it.
    const limited = project.problems
      .filter((entry) => entry.kind === "source-tree-limit")
      .map((entry) => entry.file);
    expect(limited).toEqual([".", "packages/lib"]);
    expect(project.problems[1]?.reason).toContain("the project linked at packages/lib");
  });

  it("compiles a project the app's config also covers, under both", () => {
    const root = app({
      "tsconfig.json": JSON.stringify({
        include: ["src", "packages"],
        references: [{ path: "./packages/beta" }],
      }),
      "src/index.ts": "export const index = 1;\n",
      "packages/beta/tsconfig.json": JSON.stringify({ include: ["src"] }),
      "packages/beta/src/index.ts": "export const beta = 1;\n",
    });

    const project = loadTsProject(root);

    // A root that names a package *and* compiles it is what `tsc -b` also does:
    // the file is compiled twice, once under each config. Dropping the package
    // here would leave a file neither project claimed; reporting it twice is
    // what the compiler does, and the check reports a file once.
    expect(project.includedFiles).toContain("packages/beta/src/index.ts");
    expect(linked(project).map((entry) => namesOf(root, entry.files))).toEqual([
      ["packages/beta/src/index.ts"],
    ]);
    expect(project.problems).toEqual([]);
  });

  it("never calls a linked project read when its config is not there", () => {
    const project = loadTsProject(
      app({
        ...typescriptAppFixture(),
        "tsconfig.json": JSON.stringify({ references: [{ path: "./packages/lib" }] }),
        "packages/lib/src/index.ts": "export const lib = 1;\n",
      }),
    );

    expect(project.problems.map(({ kind }) => kind)).toEqual(["project-references"]);
    expect(project.problems[0]?.reason).toContain("./packages/lib");
    // Only the app's own config was read: the link that could not be read is
    // not silently dropped, and the app is not reported as fully checked.
    expect(linked(project)).toEqual([]);
  });
});
