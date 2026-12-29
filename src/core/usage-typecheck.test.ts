/**
 * Tests for the two-run typecheck overlay.
 *
 * The whole check rests on one claim: the "new version" run really typechecked
 * the *new* version. If the substitution in `linkEntries` ever stops working —
 * for unscoped packages, for scoped ones, or because a candidate directory was
 * never fetched — both runs read the same declarations, the difference is
 * empty, and the check reports a pass it never earned. So these tests assert
 * that the two runs *differ*, not merely that the function returns something.
 *
 * The app is a real temp directory with a real `tsconfig.json` and a real
 * `node_modules` (the repo's own `typescript`, symlinked), and the package under
 * test is a fixture published at two versions whose `.d.ts` genuinely differ.
 * Every path that cannot carry out a run must come back `inconclusive` or
 * `not-applicable` — never `compared` with an empty difference.
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { typecheckApp, type TypecheckPackage } from "./usage-typecheck.js";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const TYPESCRIPT_DIR = join(REPO_ROOT, "node_modules", "typescript");
const FIXTURES = join(REPO_ROOT, "tests", "fixtures");
const WIDGET_V1 = join(FIXTURES, "typecheck-widget-v1");
const WIDGET_V2 = join(FIXTURES, "typecheck-widget-v2");

/** Wall-clock budget for the compiler runs; generous, they are one small file. */
const TIMEOUT_MS = 120_000;

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempApp(): string {
  const root = mkdtempSync(join(tmpdir(), "flama-typecheck-app-"));
  tempDirs.push(root);
  return root;
}

const TSCONFIG = {
  compilerOptions: {
    target: "ES2022",
    module: "NodeNext",
    moduleResolution: "NodeNext",
    strict: true,
    noEmit: true,
    skipLibCheck: true,
  },
  include: ["src"],
};

/**
 * Builds an app that imports `name`, with `typescript` symlinked in from this
 * repo and `installedVersion`'s package content placed at `node_modules/<name>`.
 *
 * `linkInstalled` controls how the installed entry is placed: `true` copies it
 * (npm and yarn layout), `"symlink"` links it into a directory outside the app
 * (pnpm layout, where the entry is a link into the store).
 */
function appWith(options: {
  readonly name: string;
  readonly installedVersion: string;
  readonly installedFrom: string;
  readonly linkInstalled?: boolean | "symlink";
  readonly source?: string;
  readonly tsconfig?: boolean;
  readonly nodeModules?: boolean;
  readonly typescript?: boolean;
}): string {
  const root = tempApp();
  if (options.tsconfig !== false) {
    writeFileSync(join(root, "tsconfig.json"), `${JSON.stringify(TSCONFIG, null, 2)}\n`);
  }
  writeFileSync(
    join(root, "package.json"),
    `${JSON.stringify({ name: "typecheck-app", private: true, version: "1.0.0" }, null, 2)}\n`,
  );
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(
    join(root, "src", "index.ts"),
    options.source ??
      [
        // line 1: `render` disappears in 2.0.0 -> a new TS2305
        `import { render, LEGACY_LIMIT } from "${options.name}";`,
        // line 2: valid against 1.0.0, an unresolved import against 2.0.0
        'export const drawn: string = render("node");',
        // line 3: a number is not a string — wrong in *both* runs, so the diff
        // against the old version must drop it rather than report it as new
        "export const broken: string = LEGACY_LIMIT;",
        "",
      ].join("\n"),
  );
  const nodeModules = join(root, "node_modules");
  if (options.nodeModules !== false) {
    mkdirSync(nodeModules, { recursive: true });
    if (options.typescript !== false) {
      symlinkSync(TYPESCRIPT_DIR, join(nodeModules, "typescript"), "dir");
    }
    const entry = join(nodeModules, ...options.name.split("/"));
    if (options.linkInstalled === "symlink") {
      const store = join(root, "store", ...options.name.split("/"));
      mkdirSync(dirname(store), { recursive: true });
      cpSync(options.installedFrom, store, { recursive: true });
      mkdirSync(dirname(entry), { recursive: true });
      symlinkSync(store, entry, "dir");
    } else {
      mkdirSync(dirname(entry), { recursive: true });
      cpSync(options.installedFrom, entry, { recursive: true });
    }
  }
  return root;
}

function packagesOf(
  name: string,
  overrides: Partial<TypecheckPackage> = {},
): [TypecheckPackage, TypecheckPackage] {
  return [
    { name, version: "1.0.0", packageDir: WIDGET_V1, ...overrides },
    { name, version: "2.0.0", packageDir: WIDGET_V2, ...overrides },
  ];
}

describe("typecheckApp", () => {
  it("typechecks the app against both versions and reports only the added error", async () => {
    const appDir = appWith({
      name: "typecheck-widget",
      installedVersion: "1.0.0",
      installedFrom: WIDGET_V1,
    });

    const result = await typecheckApp({
      appDir,
      packages: packagesOf("typecheck-widget"),
      timeoutMs: TIMEOUT_MS,
    });

    // The two runs really did differ: the old version has the one pre-existing
    // error, the new one has it plus the removed export.
    expect(result.status).toBe("compared");
    expect(result.reasons).toEqual([]);
    expect(result.totals.base).toBe(1);
    expect(result.totals.target).toBe(2);
    expect(result.newErrors).toHaveLength(1);
    const [added] = result.newErrors;
    expect(added?.code).toBe("2305");
    expect(added?.message).toContain("render");
    // Findings point at the app's own files, relative to the app root.
    expect(added?.file).toBe("src/index.ts");
    expect(added?.line).toBe(1);
  });

  /** The layout of a new Vite project: a root config without files, and two linked ones. */
  function linkedApp(app: object = {}): string {
    const appDir = appWith({
      name: "typecheck-widget",
      installedVersion: "1.0.0",
      installedFrom: WIDGET_V1,
    });
    const write = (file: string, value: object): void =>
      writeFileSync(join(appDir, file), `${JSON.stringify(value, null, 2)}\n`);
    write("tsconfig.json", {
      files: [],
      references: [{ path: "./tsconfig.app.json" }, { path: "./tsconfig.node.json" }],
    });
    write("tsconfig.app.json", { ...TSCONFIG, ...app });
    write("tsconfig.node.json", { ...TSCONFIG, include: ["tool.config.ts"] });
    writeFileSync(join(appDir, "tool.config.ts"), "export const port: number = 1;\n");
    return appDir;
  }

  it("typechecks the projects that a root config without files links to", async () => {
    const result = await typecheckApp({
      appDir: linkedApp(),
      packages: packagesOf("typecheck-widget"),
      timeoutMs: TIMEOUT_MS,
    });

    // `tsc --noEmit` in the root reads nothing here and would find no error.
    expect(result.status).toBe("compared");
    expect(result.totals).toEqual({ base: 1, target: 2 });
    expect(result.newErrors.map((one) => `${one.file}:${one.code}`)).toEqual(["src/index.ts:2305"]);
  });

  it("is inconclusive when a linked project cannot be read or needs a build", async () => {
    const harmless = "export const nothing = 1;\n";
    const missing = linkedApp();
    rmSync(join(missing, "tsconfig.node.json"));
    // A break in the project that can be read counts all the same.
    const broken = await typecheckApp({
      appDir: missing,
      packages: packagesOf("typecheck-widget"),
      timeoutMs: TIMEOUT_MS,
    });
    expect(broken.newErrors.map((one) => one.code)).toEqual(["2305"]);

    writeFileSync(join(missing, "src", "index.ts"), harmless);
    const needsBuild = linkedApp({ references: [{ path: "./lib" }] });
    writeFileSync(join(needsBuild, "src", "index.ts"), harmless);
    mkdirSync(join(needsBuild, "lib"));
    writeFileSync(
      join(needsBuild, "lib", "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          ...TSCONFIG.compilerOptions,
          noEmit: false,
          composite: true,
          outDir: "out",
        },
      }),
    );
    writeFileSync(join(needsBuild, "lib", "part.ts"), "export const part = 1;\n");
    writeFileSync(
      join(needsBuild, "src", "more.ts"),
      'import { part } from "../lib/part.js";\nexport const more: number = part;\n',
    );

    for (const [appDir, reason] of [
      [missing, "tsconfig.node.json"],
      [needsBuild, "has to be built first"],
    ] as const) {
      const result = await typecheckApp({
        appDir,
        packages: packagesOf("typecheck-widget"),
        timeoutMs: TIMEOUT_MS,
      });
      expect(result, reason).toMatchObject({ status: "inconclusive" });
      expect(result.reasons.join()).toContain(reason);
    }
  });

  it("leaves the app's own node_modules untouched", async () => {
    const appDir = appWith({
      name: "typecheck-widget",
      installedVersion: "1.0.0",
      installedFrom: WIDGET_V1,
    });

    const result = await typecheckApp({
      appDir,
      packages: packagesOf("typecheck-widget"),
      timeoutMs: TIMEOUT_MS,
    });

    expect(result.status).toBe("compared");
    const manifest = JSON.parse(
      readFileSync(join(appDir, "node_modules", "typecheck-widget", "package.json"), "utf8"),
    ) as { version?: unknown };
    expect(manifest["version"]).toBe("1.0.0");
    expect(existsSync(join(appDir, "node_modules", "typecheck-widget", "index.d.ts"))).toBe(true);
  });

  it("substitutes a scoped package under pnpm and does not touch the store", async () => {
    const appDir = appWith({
      name: "@acme/typecheck-widget",
      installedVersion: "1.0.0",
      installedFrom: WIDGET_V1,
      linkInstalled: "symlink",
      source: [
        'import { render, LEGACY_LIMIT } from "@acme/typecheck-widget";',
        'export const drawn: string = render("node");',
        "export const broken: string = LEGACY_LIMIT;",
        "",
      ].join("\n"),
    });
    const storeManifest = join(appDir, "store", "@acme", "typecheck-widget", "package.json");
    const before = readFileSync(storeManifest, "utf8");

    const result = await typecheckApp({
      appDir,
      packages: packagesOf("@acme/typecheck-widget"),
      timeoutMs: TIMEOUT_MS,
    });

    // Same substitution, other branch of the scope handling: the store keeps
    // 1.0.0 while the target run compiles against 2.0.0.
    expect(result.status).toBe("compared");
    expect(result.totals.base).toBe(1);
    expect(result.totals.target).toBe(2);
    expect(result.newErrors.map((diagnostic) => diagnostic.code)).toEqual(["2305"]);
    expect(readFileSync(storeManifest, "utf8")).toBe(before);
  });

  it("is inconclusive when the app has no tsconfig.json", async () => {
    const appDir = appWith({
      name: "typecheck-widget",
      installedVersion: "1.0.0",
      installedFrom: WIDGET_V1,
      tsconfig: false,
    });

    const result = await typecheckApp({
      appDir,
      packages: packagesOf("typecheck-widget"),
      timeoutMs: TIMEOUT_MS,
    });

    expect(result.status).toBe("not-applicable");
    expect(result.newErrors).toEqual([]);
    expect(result.reasons.join(" ")).toContain("no tsconfig.json");
  });

  it("is inconclusive when the app has no node_modules", async () => {
    const appDir = appWith({
      name: "typecheck-widget",
      installedVersion: "1.0.0",
      installedFrom: WIDGET_V1,
      nodeModules: false,
    });

    const result = await typecheckApp({
      appDir,
      packages: packagesOf("typecheck-widget"),
      timeoutMs: TIMEOUT_MS,
    });

    expect(result.status).toBe("inconclusive");
    expect(result.reasons.join(" ")).toContain("no node_modules");
  });

  it("is inconclusive when the app has no typescript installed", async () => {
    const appDir = appWith({
      name: "typecheck-widget",
      installedVersion: "1.0.0",
      installedFrom: WIDGET_V1,
      typescript: false,
    });

    const result = await typecheckApp({
      appDir,
      packages: packagesOf("typecheck-widget"),
      timeoutMs: TIMEOUT_MS,
    });

    expect(result.status).toBe("inconclusive");
    expect(result.reasons.join(" ")).toContain("typescript");
  });

  it("is inconclusive when the installed version is not the one the lockfile records", async () => {
    const appDir = appWith({
      name: "typecheck-widget",
      installedVersion: "1.0.0",
      installedFrom: WIDGET_V1,
    });
    // The lockfile says the app is on 1.2.3; node_modules disagrees.
    const manifestPath = join(appDir, "node_modules", "typecheck-widget", "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { version: string };
    manifest.version = "1.2.3";
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const result = await typecheckApp({
      appDir,
      packages: packagesOf("typecheck-widget"),
      timeoutMs: TIMEOUT_MS,
    });

    expect(result.status).toBe("inconclusive");
    expect(result.newErrors).toEqual([]);
    expect(result.reasons.join(" ")).toContain("1.2.3");
  });

  it("is inconclusive when the package is not installed at all", async () => {
    const appDir = appWith({
      name: "typecheck-widget",
      installedVersion: "1.0.0",
      installedFrom: WIDGET_V1,
    });

    const result = await typecheckApp({
      appDir,
      packages: packagesOf("some-other-package"),
      timeoutMs: TIMEOUT_MS,
    });

    expect(result.status).toBe("inconclusive");
    expect(result.reasons.join(" ")).toContain("not installed");
  });

  it("is inconclusive when a candidate version was not fetched", async () => {
    const appDir = appWith({
      name: "typecheck-widget",
      installedVersion: "1.0.0",
      installedFrom: WIDGET_V1,
    });
    const empty = tempApp();

    const result = await typecheckApp({
      appDir,
      packages: packagesOf("typecheck-widget", { packageDir: empty }),
      timeoutMs: TIMEOUT_MS,
    });

    // A missing candidate must not quietly degrade into "no new errors".
    expect(result.status).toBe("inconclusive");
    expect(result.newErrors).toEqual([]);
    expect(result.reasons.join(" ")).toContain("package.json");
  });

  it("is inconclusive when the compiler run times out", async () => {
    const appDir = appWith({
      name: "typecheck-widget",
      installedVersion: "1.0.0",
      installedFrom: WIDGET_V1,
    });

    const result = await typecheckApp({
      appDir,
      packages: packagesOf("typecheck-widget"),
      // Zero milliseconds: the compiler is killed before it can answer.
      timeoutMs: 0,
    });

    expect(result.status).toBe("inconclusive");
    expect(result.newErrors).toEqual([]);
    expect(result.reasons.join(" ")).toContain("timed out");
  });

  it("logs which version each run typechecked", async () => {
    const appDir = appWith({
      name: "typecheck-widget",
      installedVersion: "1.0.0",
      installedFrom: WIDGET_V1,
    });
    const lines: string[] = [];

    const result = await typecheckApp({
      appDir,
      packages: packagesOf("typecheck-widget"),
      timeoutMs: TIMEOUT_MS,
      log: (message) => lines.push(message),
    });

    expect(result.status).toBe("compared");
    expect(lines).toContain("typechecked the app against typecheck-widget 1.0.0");
    expect(lines).toContain("typechecked the app against typecheck-widget 2.0.0");
  });
});
