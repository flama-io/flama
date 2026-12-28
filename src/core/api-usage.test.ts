/**
 * Tests for deciding whether a project uses what an upgrade broke.
 *
 * The answer that matters most is `unused`: every test under "never says
 * unused" is a way a real break could be hidden.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ApiExport, BreakingChange } from "../types.js";
import {
  assessApiUse,
  commandRun,
  dependentsOf,
  mentionOutsideImports,
  type ApiUse,
} from "./api-usage.js";
import type { UsageScan } from "./app-usage.js";
import { scanAppUsageForApp } from "./check-app-usage.js";

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "flama-api-usage-"));
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

const before: ApiExport = {
  kind: "constant",
  name: "gone",
  valueType: "string",
  isMutable: false,
};

const removed = (symbol: string): BreakingChange => ({
  category: "removed",
  symbol,
  exportKind: "constant",
  before,
});

const LOCK = { packages: { "": {}, "node_modules/dep": { version: "2.0.0" } } };

async function assess(
  files: Record<string, string>,
  options: {
    compiles?: boolean;
    lock?: object;
    name?: string;
    gone?: string;
    changes?: BreakingChange[];
    readFromTypes?: boolean;
  } = {},
): Promise<ApiUse> {
  const name = options.name ?? "dep";
  const all = {
    "package.json": JSON.stringify({ name: "app", dependencies: { [name]: "2.0.0" } }),
    "package-lock.json": JSON.stringify(options.lock ?? LOCK),
    ...files,
  };
  for (const [path, contents] of Object.entries(all)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), contents);
  }
  return assessApiUse({
    cwd,
    packageName: name,
    names: [],
    lockfilePath: `node_modules/${name}`,
    changes: options.changes ?? [removed(options.gone ?? "gone")],
    readFromTypes: options.readFromTypes ?? true,
    scan: await scanAppUsageForApp(cwd, name, undefined),
    files: Object.keys(all),
    compilesClean: () => Promise.resolve(options.compiles ?? false),
  });
}

describe("finds a use of what broke", () => {
  it.each([
    ["a named import", 'import { gone } from "dep"; gone;'],
    ["a renamed import", 'import { gone as kept } from "dep"; kept;'],
    ["a re-export", 'export { gone } from "dep";'],
    ["a namespace import", 'import * as dep from "dep"; dep.gone;'],
    ["a member of a default import", 'import dep from "dep"; dep.gone;'],
    ["require and a member", 'const dep = require("dep"); dep.gone();'],
    ["require taken apart", 'const { gone: g } = require("dep"); g;'],
    ["require used on the spot", 'require("dep").gone();'],
    ["a dynamic import", 'async function f() { const { gone } = await import("dep"); gone; }'],
    ["a use next to an unreadable one", 'const d = require("dep"); d.gone; send(d);'],
  ])("%s", async (_what, source) => {
    const use = await assess({ "index.js": source });
    expect(use).toEqual({ status: "used", symbols: ["gone"], locations: ["index.js:1"] });
  });

  it("the package itself, when its callable root broke", async () => {
    const use = await assess({ "index.js": 'const d = require("dep"); d();' }, { gone: "default" });
    expect(use.status).toBe("used");
  });
});

describe("says unused only when nothing can reach what broke", () => {
  it("the project does not import the package", async () => {
    expect((await assess({ "index.js": "console.log(1);" })).status).toBe("unused");
  });

  it("the project imports something else and compiles against the new version", async () => {
    const files = {
      "index.ts": '// dep is fine\nimport {\n  kept,\n} from "dep";\nconst dep = kept;',
      "tsconfig.json": '{ "include": ["*.ts"] }',
    };
    expect((await assess(files, { compiles: true })).status).toBe("unused");
  });
});

describe("never says unused when", () => {
  it.each([
    [
      "an export in use may return what changed",
      { "index.ts": 'import { kept } from "dep"; kept;' },
    ],
    ["a JavaScript file imports it", { "index.js": 'import { kept } from "dep"; kept;' }, true],
    ["the module is passed on", { "index.js": 'const d = require("dep"); send(d);' }, true],
    ["the module is indexed", { "index.js": 'const d = require("dep"); d[key];' }, true],
    ["the package is called", { "index.js": 'const d = require("dep"); d();' }, true],
    ["everything is forwarded", { "index.js": 'export * from "dep";' }, true],
    ["a specifier is computed", { "index.js": "require(name);" }],
    ["a script runs it", { "package.json": '{"scripts":{"build":"dep src"}}' }],
    ["a config script names it", { "tool.config.js": 'export default { use: ["dep"] };' }],
    ["a config file names it", { ".toolrc.json": '{"use":["dep"]}' }],
    ["a file the scan does not read imports it", { "App.vue": 'import { gone } from "dep";' }],
    ["a skipped directory imports it", { "vendor/a.js": 'require("dep").gone;' }],
  ] as [string, Record<string, string>, boolean?][])("%s", async (_what, files, compiles) => {
    const use = await assess(files, { compiles: compiles ?? false });
    expect(use.status).toBe("unknown");
  });

  it("another installed package depends on it", async () => {
    const lock = {
      packages: { ...LOCK.packages, "node_modules/tool": { dependencies: { dep: "^2.0.0" } } },
    };
    const use = await assess({ "index.js": "" }, { lock });
    expect(use).toMatchObject({ status: "unknown", detail: expect.stringContaining("tool") });
  });

  it("tools load it by convention", async () => {
    const use = await assess({ "index.js": "" }, { name: "eslint-plugin-dep" });
    expect(use.status).toBe("unknown");
  });

  it("the lockfile cannot be read", async () => {
    expect((await assess({ "package-lock.json": "{" })).status).toBe("unknown");
  });
});

describe("tells a change in types from a change at run time", () => {
  const fn = (type: string, optional = true): ApiExport => ({
    kind: "function",
    name: "run",
    parameters: [{ name: "x", type, optional }],
    returnType: "void",
    isAsync: false,
  });
  const modified = (from: ApiExport, to: ApiExport): BreakingChange => ({
    category: "modified",
    symbol: "run",
    exportKind: "function",
    before: from,
    after: to,
    description: "run changed",
  });
  const typesOnly = [modified(fn("Buffer"), fn("Uint8Array"))];
  const required = [modified(fn("string"), fn("string", false))];
  const ts = {
    "index.ts": 'import { run } from "dep"; run();',
    "tsconfig.json": '{ "include": ["*.ts"] }',
  };
  const js = { "index.js": 'const { run } = require("dep"); run();' };

  it.each([
    ["types changed and the project compiles", ts, typesOnly, true, "unused"],
    ["types changed and it does not compile", ts, typesOnly, false, "unknown"],
    ["types changed under a JavaScript project", js, typesOnly, true, "unknown"],
    ["a parameter became required, and the project compiles", ts, required, true, "unused"],
    ["a parameter became required under JavaScript", js, required, true, "used"],
  ])("%s", async (_what, files, changes, compiles, status) => {
    expect((await assess(files, { changes, compiles })).status).toBe(status);
  });

  it("does not let a clean compile excuse an export that is gone", async () => {
    const files = { ...ts, "index.ts": 'import { gone } from "dep"; gone;' };
    expect((await assess(files, { compiles: true })).status).toBe("used");
  });

  it("ignores other packages when only types changed", async () => {
    const lock = {
      packages: { ...LOCK.packages, "node_modules/tool": { dependencies: { dep: "^2.0.0" } } },
    };
    const files = { "index.js": "" };
    expect((await assess(files, { lock, changes: typesOnly })).status).toBe("unused");
    expect((await assess(files, { lock, changes: required })).status).toBe("unknown");
  });

  describe("a function that only takes fewer arguments than before", () => {
    const takes = (...names: string[]): ApiExport => ({
      kind: "function",
      name: "run",
      parameters: names.map((name) => ({ name, type: "unknown", optional: false })),
      returnType: "void",
      isAsync: false,
    });
    const shorter = [modified(takes("a", "b", "c"), takes("a", "b"))];
    const other = [
      modified(takes("a", "b", "c"), { ...takes("a"), returnType: "string" } as ApiExport),
    ];

    it.each([
      [
        "calls that never passed it",
        'import { run } from "dep"; run(1, 2); run(1);',
        shorter,
        "unknown",
      ],
      [
        "calls through a new name",
        'import { run as go } from "dep"; go(1, 2);',
        shorter,
        "unknown",
      ],
      ["calls through the module", 'import * as dep from "dep"; dep.run(1);', shorter, "unknown"],
      ["a call that passes it", 'import { run } from "dep"; run(1, 2, 3);', shorter, "used"],
      [
        "a call through a new name",
        'import { run as go } from "dep"; go(1, 2, 3);',
        shorter,
        "used",
      ],
      [
        "a call through the module",
        'import * as dep from "dep"; dep.run(1, 2, 3);',
        shorter,
        "used",
      ],
      ["a spread", 'import { run } from "dep"; run(...list);', shorter, "used"],
      ["a callback", 'import { run } from "dep"; list.map(run);', shorter, "used"],
      ["a re-export", 'export { run } from "dep";', shorter, "used"],
      ["another difference as well", 'import { run } from "dep"; run(1);', other, "used"],
    ])("%s", async (_what, source, changes, status) => {
      const use = await assess({ "index.js": source }, { changes, readFromTypes: false });
      expect(use.status).toBe(status);
    });
  });

  it("takes every change read from JavaScript as real", async () => {
    const options = { changes: typesOnly, readFromTypes: false };
    expect((await assess(js, options)).status).toBe("used");
  });
});

describe("places the scan cannot follow", () => {
  const LOST = 'import "./generated.js"; const name = process.argv[2]; await import(name);';

  /** Only tracked files are searched, so the project has to be a repository. */
  async function scanOf(files: Record<string, string>): Promise<UsageScan> {
    for (const [path, text] of Object.entries({ "package.json": "{}", ...files })) {
      writeFileSync(join(cwd, path), text);
    }
    execFileSync("git", ["init", "-q"], { cwd });
    execFileSync("git", ["add", "."], { cwd });
    return scanAppUsageForApp(cwd, "dep", undefined);
  }

  it("do not matter to a package that no file names", async () => {
    const scan = await scanOf({ "index.mjs": LOST, "broken.js": "f(" });
    expect(scan.status).toBe("determined");
    expect(scan.blindSpots?.length).toBeGreaterThan(0);
  });

  it("still find an import in a file that does not parse", async () => {
    const scan = await scanOf({ "index.mjs": LOST, "bad.js": 'f( require("dep")' });
    expect(scan.imports.map((found) => found.file)).toEqual(["bad.js"]);
  });

  it.each([
    ["a string names it", { "index.mjs": `${LOST}\nconst tools = ["dep"];` }],
    ["a config file names it", { "index.mjs": LOST, "tool.yml": "use: dep" }],
  ])("matter when %s", async (_what, files) => {
    expect((await scanOf(files as unknown as Record<string, string>)).status).toBe("undetermined");
  });
});

describe("dependentsOf", () => {
  it("counts only the packages that load this copy", () => {
    const wants = { dependencies: { dep: "*" } };
    const packages = {
      "": wants,
      "node_modules/dep": {},
      "node_modules/a": wants,
      "node_modules/a/node_modules/dep": {},
      "node_modules/@scope/b": { peerDependencies: { dep: "*" } },
      "packages/app": wants,
    };
    writeFileSync(join(cwd, "package-lock.json"), JSON.stringify({ packages }));
    expect(dependentsOf(cwd, "node_modules/dep")).toEqual(["@scope/b", "packages/app"]);
    expect(dependentsOf(cwd, "node_modules/a/node_modules/dep")).toEqual(["a"]);
  });
});

describe("commands the project runs", () => {
  const runs = (file: string, text: string, command = "padder"): boolean => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), text);
    return commandRun(cwd, [file], [command]) !== undefined;
  };
  const script = (text: string): string => JSON.stringify({ scripts: { lint: text } });

  it.each([
    ["package.json", script("padder src")],
    ["package.json", script("tsc && NODE_ENV=test padder")],
    ["package.json", script("npx --yes padder")],
    ["package.json", script("c8 padder")],
    ["package.json", JSON.stringify({ "lint-staged": { "*.js": ["padder --fix"] } })],
    [".husky/pre-commit", "padder --staged\n"],
    ["Makefile", "lint:\n\tpadder src\n"],
    [".github/workflows/ci.yml", "steps:\n  - run: npx padder\n"],
    ["build.mjs", "execSync('padder src');\n"],
    ["build.mjs", "spawn('node_modules/.bin/padder');\n"],
  ])("finds one in %s: %s", (file, text) => {
    expect(runs(file, text)).toBe(true);
  });

  it.each([
    ["package.json", script("npm run padder")],
    ["package.json", script("eslint padder")],
    ["package.json", script("padder-cli src")],
    ["package.json", JSON.stringify({ description: "padder", scripts: { padder: "node a.js" } })],
    ["ci.sh", "# padder src\n"],
    ["a.js", "padder(1);\nconst name = 'padder';\n"],
    ["README.md", "padder src\n"],
  ])("finds none in %s: %s", (file, text) => {
    expect(runs(file, text)).toBe(false);
  });
});

describe("a function that starts to return a promise", () => {
  const pad = (returnType: string) =>
    ({ kind: "function", name: "pad", parameters: [], returnType, isAsync: false }) as const;
  const change: BreakingChange = {
    category: "modified",
    symbol: "pad",
    exportKind: "function",
    before: pad("string"),
    after: pad("Promise<string>"),
    description: "returns a promise",
  };

  it("is not settled by a clean compile", async () => {
    const use = await assess(
      { "a.ts": 'import { pad } from "dep";\nconsole.log(`${pad()}`);\n' },
      { changes: [change], compiles: true },
    );
    expect(use.status).toBe("unknown");
  });
});

it("looks past a link to a directory", () => {
  mkdirSync(join(cwd, "real"));
  symlinkSync("real", join(cwd, "linked"));
  const scan = { status: "determined", imports: [], filesRead: 0, reasons: [] } as const;
  const question = { cwd, packageName: "dep", names: [], files: ["linked"], scan };
  expect(mentionOutsideImports(question)).toBeUndefined();
});
