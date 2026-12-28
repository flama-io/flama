import { appendFileSync, writeFileSync, mkdtempSync, mkdirSync, symlinkSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadTsProject } from "./ts-project.js";
import { compileApp } from "./ts-compile.js";

const OUT = join(import.meta.dirname, "../../scratch-out.txt");
function log(...values: unknown[]): void {
  appendFileSync(OUT, `${values.map((v) => JSON.stringify(v)).join(" ")}\n`);
}

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "../../tests/fixtures/ts-compile");

function write(root: string, relative: string, text: string): void {
  const target = join(root, relative);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
}

function tree(name: string): string {
  return mkdtempSync(join(tmpdir(), `scratch-${name}-`));
}

describe("scratch", () => {
  it("vite shape", () => {
    writeFileSync(OUT, "");
    const root = tree("vite");
    write(root, "package.json", JSON.stringify({ name: "app", private: true }, null, 2));
    write(
      root,
      "tsconfig.json",
      JSON.stringify({
        files: [],
        references: [{ path: "./tsconfig.app.json" }, { path: "./tsconfig.node.json" }],
      }, null, 2),
    );
    write(
      root,
      "tsconfig.app.json",
      JSON.stringify(
        {
          compilerOptions: {
            tsBuildInfoFile: "./node_modules/.tmp/tsconfig.app.tsbuildinfo",
            target: "ES2020",
            lib: ["ES2020", "DOM", "DOM.Iterable"],
            module: "ESNext",
            skipLibCheck: true,
            moduleResolution: "bundler",
            allowImportingTsExtensions: true,
            isolatedModules: true,
            moduleDetection: "force",
            noEmit: true,
            jsx: "react-jsx",
            strict: true,
            types: [],
          },
          include: ["src"],
        },
        null,
        2,
      ),
    );
    write(
      root,
      "tsconfig.node.json",
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            lib: ["ES2023"],
            module: "ESNext",
            skipLibCheck: true,
            moduleResolution: "bundler",
            isolatedModules: true,
            noEmit: true,
            strict: true,
            types: [],
          },
          include: ["vite.config.ts"],
        },
        null,
        2,
      ),
    );
    write(root, "src/main.ts", "export const element = document.title;\n");
    write(root, "vite.config.ts", "export const define = document.body.innerHTML;\n");
    mkdirSync(join(root, "node_modules"), { recursive: true });
    symlinkSync(join(FIXTURES, "widget-v2"), join(root, "node_modules", "widget"), "dir");

    const project = loadTsProject(root);
    log(
      "included",
      project.includedFiles,
      project.referencedProjects.map((p) => [
        p.configPath,
        p.files.map((f) => [f.file, f.included]),
        p.compilerOptions.lib,
      ]),
    );
    log("problems", project.problems.map((p) => `${p.kind} ${p.file}: ${p.reason}`));
    log("compiled", compileApp({ appDir: root, project }));
    expect(true).toBe(true);
  });

  it("composite", () => {
    const root = tree("composite");
    write(root, "package.json", JSON.stringify({ name: "app", private: true }, null, 2));
    write(
      root,
      "tsconfig.json",
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            types: [],
            noEmit: true,
          },
          include: ["src"],
          references: [{ path: "./packages/lib" }],
        },
        null,
        2,
      ),
    );
    write(root, "src/index.ts", 'import { helper } from "@acme/lib";\nexport const used = helper(1);\n');
    write(
      root,
      "packages/lib/tsconfig.json",
      JSON.stringify(
        {
          compilerOptions: {
            composite: true,
            declaration: true,
            outDir: "dist",
            rootDir: "src",
            target: "ES2022",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            types: [],
          },
          include: ["src"],
        },
        null,
        2,
      ),
    );
    write(
      root,
      "packages/lib/package.json",
      JSON.stringify({ name: "@acme/lib", version: "1.0.0", main: "./dist/index.js", types: "./src/index.ts" }, null, 2),
    );
    write(root, "packages/lib/src/index.ts", "export function helper(n: number): string {\n  return String(n);\n}\n");
    mkdirSync(join(root, "node_modules", "@acme"), { recursive: true });
    symlinkSync(join(root, "packages", "lib"), join(root, "node_modules", "@acme", "lib"), "dir");

    const project = loadTsProject(root);
    log("c included", project.includedFiles, project.referencedProjects.map((p) => [p.configPath, p.files]));
    log("c problems", project.problems.map((p) => `${p.kind} ${p.file}: ${p.reason}`));
    log("c compiled", compileApp({ appDir: root, project }));
    expect(true).toBe(true);
  });
});