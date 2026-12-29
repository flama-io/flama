/**
 * Tests for type-checking an app with Flama's own compiler.
 *
 * Three claims carry the whole check, so each gets a test of its own:
 *
 * - the answer is about the app's source and nothing else — no file is written and
 *   the app's own `typescript` is never executed;
 * - the errors carry a file, a position and a code, because the comparison in
 *   `ts-compile-diff.ts` matches on exactly those;
 * - everything that stops an answer is a typed problem, never "no errors": an app
 *   with nothing installed, a missing config or a config the compiler rejects all
 *   come back as problems, not as clean results.
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  compileApp,
  compiledSourceFiles,
  openTsCompileProgram,
  packageNameOfFile,
} from "./ts-compile.js";
import { type TsProject, loadTsProject } from "./ts-project.js";

const FIXTURES = resolve(import.meta.dirname, "../../tests/fixtures/ts-compile");

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A copy of the fixture app, with the given package versions installed. */
function installedApp(
  packages: Readonly<Record<string, string>> = {
    widget: "v1",
    other: "v1",
    quiet: "v1",
  },
): string {
  const dir = mkdtempSync(join(tmpdir(), "flama-compile-app-"));
  tempDirs.push(dir);
  cpSync(join(FIXTURES, "app"), dir, { recursive: true });
  for (const [name, version] of Object.entries(packages)) {
    cpSync(join(FIXTURES, `${name}-${version}`), join(dir, "node_modules", name), {
      recursive: true,
    });
  }
  return dir;
}

interface AppConfig {
  compilerOptions: Record<string, unknown>;
  include?: string[];
}

function readConfig(appDir: string): AppConfig {
  return JSON.parse(readFileSync(join(appDir, "tsconfig.json"), "utf8")) as AppConfig;
}

describe("compileApp", () => {
  it("reports the errors the compiler found, with file, line, column and code", () => {
    const outcome = compileApp({ appDir: installedApp() });

    expect(outcome.status).toBe("compiled");
    if (outcome.status !== "compiled") return;
    const paths = outcome.errors.map((error) => `${error.file}:${error.line}:${error.column}`);
    // The app's own mistake, and the broken declaration the package shipped.
    expect(paths).toContain("src/index.ts:15:7");
    expect(paths.some((path) => path.startsWith("node_modules/widget/index.d.ts:"))).toBe(true);
    for (const error of outcome.errors) {
      expect(error.code).toMatch(/^\d+$/);
      expect(error.message.length).toBeGreaterThan(0);
    }
  });

  it("writes nothing into the app, even when the config asks for output", () => {
    const appDir = installedApp();
    // The app's own config would emit; Flama must still not write a file.
    const config = readConfig(appDir);
    delete config.compilerOptions["noEmit"];
    writeFileSync(join(appDir, "tsconfig.json"), `${JSON.stringify(config, null, 2)}\n`);

    const outcome = compileApp({ appDir });

    expect(outcome.status).toBe("compiled");
    expect(existsSync(join(appDir, "src", "index.js"))).toBe(false);
    expect(existsSync(join(appDir, "tsconfig.tsbuildinfo"))).toBe(false);
  });

  it.each([
    ["with a rootDir", { rootDir: "src" }],
    ["with an outDir and no rootDir", { rootDir: undefined, outDir: "lib", noEmit: false }],
  ])("answers the same for a copy of the app as for the app itself, %s", (_what, options) => {
    const appDir = installedApp();
    // `rootDir` is the option a copy trips over: the config is read from where
    // the app lives, so it resolves `rootDir` there, and a copy sitting
    // somewhere else holds none of its files.
    const config = readConfig(appDir);
    Object.assign(config.compilerOptions, options);
    writeFileSync(join(appDir, "tsconfig.json"), `${JSON.stringify(config, null, 2)}\n`);
    const project = loadTsProject(appDir);
    const fromTheApp = compileApp({ appDir, project });

    const root = mkdtempSync(join(tmpdir(), "flama-compile-copy-"));
    tempDirs.push(root);
    const copyDir = join(root, "pr");
    cpSync(appDir, copyDir, { recursive: true });
    const fromTheCopy = compileApp({ appDir: copyDir, project });

    expect(fromTheApp.status).toBe("compiled");
    // Same errors, and no "not under 'rootDir'" problem in place of them.
    expect(fromTheCopy).toEqual(fromTheApp);
  });

  it.each([
    ["an option TypeScript 7 drops", { baseUrl: "." }, []],
    ["a JavaScript file in `include`", {}, ["tool.config.mjs"]],
  ])("answers for the source in spite of %s", (_what, options, extra) => {
    const appDir = installedApp();
    const plain = compileApp({ appDir });
    const config = readConfig(appDir) as ReturnType<typeof readConfig> & { include?: string[] };
    Object.assign(config.compilerOptions, options);
    config.include = [...(config.include ?? ["src"]), ...extra];
    for (const file of extra) writeFileSync(join(appDir, file), "export default {};\n");
    writeFileSync(join(appDir, "tsconfig.json"), `${JSON.stringify(config, null, 2)}\n`);

    expect(plain.status).toBe("compiled");
    expect(compileApp({ appDir })).toEqual(plain);
  });

  it("never runs the TypeScript the app ships", () => {
    const appDir = installedApp();
    const shipped = join(appDir, "node_modules", "typescript");
    mkdirSync(join(shipped, "lib"), { recursive: true });
    writeFileSync(
      join(shipped, "package.json"),
      `${JSON.stringify({ name: "typescript", version: "9.9.9", main: "lib/typescript.js" })}\n`,
    );
    writeFileSync(
      join(shipped, "lib", "typescript.js"),
      'throw new Error("the app compiler was executed");\n',
    );

    const outcome = compileApp({ appDir });

    // A crash while loading the app's compiler would surface here as a problem.
    expect(outcome.status).toBe("compiled");
  });

  it("comes back empty, and not a problem, for an app with no errors", () => {
    const appDir = installedApp();
    writeFileSync(join(appDir, "src", "index.ts"), "export const limit: number = 1;\n");

    const outcome = compileApp({ appDir });

    expect(outcome).toEqual({ status: "compiled", errors: [], problems: [] });
  });

  it("reports a problem when nothing is installed, rather than clean", () => {
    const appDir = installedApp();
    rmSync(join(appDir, "node_modules"), { recursive: true, force: true });

    const outcome = compileApp({ appDir });

    expect(outcome.status).toBe("problem");
    if (outcome.status !== "problem") return;
    expect(outcome.problems.map((found) => found.kind)).toContain("dependencies-missing");
    expect(outcome).not.toHaveProperty("errors");
  });

  it("reports a problem when the app has no tsconfig to read its options from", () => {
    const appDir = installedApp();
    rmSync(join(appDir, "tsconfig.json"));

    const outcome = compileApp({ appDir });

    expect(outcome.status).toBe("problem");
    if (outcome.status !== "problem") return;
    expect(outcome.problems[0]?.kind).toBe("config-unusable");
    expect(outcome.problems[0]?.reason).toMatch(/tsconfig/i);
  });

  it("reports a problem when the compiler rejects the app's options", () => {
    const appDir = installedApp();
    const config = readConfig(appDir);
    config.compilerOptions["emitDeclarationOnly"] = true;
    writeFileSync(join(appDir, "tsconfig.json"), `${JSON.stringify(config, null, 2)}\n`);

    const outcome = compileApp({ appDir });

    expect(outcome.status).toBe("problem");
    if (outcome.status !== "problem") return;
    expect(outcome.problems[0]?.kind).toBe("config-unusable");
    expect(outcome.problems[0]?.reason).toMatch(/emitDeclarationOnly/);
    // It is a problem with the config, not an error inside the app's source.
    expect(outcome.problems[0]?.file).toBe(".");
  });

  it("reports a problem for a config that covers no source", () => {
    const appDir = installedApp();
    const config = readConfig(appDir);
    config.include = ["nowhere"];
    writeFileSync(join(appDir, "tsconfig.json"), `${JSON.stringify(config, null, 2)}\n`);

    const outcome = compileApp({ appDir });

    expect(outcome.status).toBe("problem");
    if (outcome.status !== "problem") return;
    expect(outcome.problems[0]?.kind).toBe("no-source-files");
  });

  it("reports a problem for an app that is not a TypeScript project", () => {
    const appDir = mkdtempSync(join(tmpdir(), "flama-compile-js-"));
    tempDirs.push(appDir);
    mkdirSync(join(appDir, "src"), { recursive: true });
    writeFileSync(join(appDir, "package.json"), '{"name":"js-app","version":"1.0.0"}\n');
    writeFileSync(join(appDir, "src", "index.js"), "module.exports = {};\n");

    const outcome = compileApp({ appDir });

    expect(outcome.status).toBe("problem");
    if (outcome.status !== "problem") return;
    expect(outcome.problems[0]?.kind).toBe("not-type-script");
  });
});

describe("openTsCompileProgram", () => {
  it("reuses a project that was already loaded", () => {
    const appDir = installedApp();
    const project: TsProject = loadTsProject(appDir);

    const opened = openTsCompileProgram({ appDir, project });

    expect(opened.status).toBe("ready");
    if (opened.status !== "ready") return;
    expect(opened.project.appDir).toBe(resolve(appDir));
    expect(opened.project.tsConfigPath).toBe(join(appDir, "tsconfig.json"));
    expect(compiledSourceFiles(opened.project).length).toBeGreaterThan(0);
  });
});

describe("packageNameOfFile", () => {
  it("reads a copy's own files where the config names a folder", () => {
    // The project's folder keeps the config and has another version installed.
    const original = installedApp();
    const copy = installedApp();
    const config = readConfig(original);
    config.compilerOptions["paths"] = { "@/*": ["./src/*"] };
    config.compilerOptions["types"] = ["ambient"];
    for (const dir of [original, copy]) {
      writeFileSync(join(dir, "tsconfig.json"), JSON.stringify(config));
      writeFileSync(join(dir, "src", "aliased.ts"), "export const value = 1;\n");
      writeFileSync(
        join(dir, "src", "uses-alias.ts"),
        'import { value } from "@/aliased";\nexport const again = value;\n',
      );
      mkdirSync(join(dir, "node_modules", "@types", "ambient"), { recursive: true });
      writeFileSync(
        join(dir, "node_modules", "@types", "ambient", "index.d.ts"),
        "declare const ambient: number;\n",
      );
    }
    const project = { ...loadTsProject(original), root: copy };
    const opened = openTsCompileProgram({ appDir: copy, project });
    if (opened.status !== "ready") throw new Error("the program did not open");
    const files = compiledSourceFiles(opened.project).map((file) => file.fileName);
    expect(files.filter((file) => file.startsWith(original))).toEqual([]);
    expect(files).toContain(join(copy, "src", "aliased.ts"));
    expect(files).toContain(join(copy, "node_modules", "@types", "ambient", "index.d.ts"));
  });

  it("reads the package a declaration file belongs to", () => {
    expect(packageNameOfFile("/app/node_modules/widget/index.d.ts")).toBe("widget");
    expect(packageNameOfFile("/app/node_modules/@scope/name/index.d.ts")).toBe("@scope/name");
    expect(packageNameOfFile("/app/node_modules/@scope/name/x/y.d.ts")).toBe("@scope/name");
    expect(packageNameOfFile("/app/src/index.ts")).toBeUndefined();
  });
});
