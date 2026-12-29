/**
 * What a review is based on. A use or a change that is missing here is one that no
 * reviewer can weigh, so most cases are about what must not be left out.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { contextFor, makeApp, writeFiles, type Files } from "../core/app-tree.test-helper.js";
import { startFakeRegistry, type FakeRegistry } from "../core/fake-registry.js";
import { MAX_DIFF, withoutRepeats } from "./diff.js";
import { excerpt } from "./excerpt.js";
import { gatherMaterial } from "./material.js";
import { renderPrompt } from "./prompt.js";

let registry: FakeRegistry;
let cacheDir: string;
const dirs: string[] = [];

beforeEach(async () => {
  cacheDir = mkdtempSync(join(tmpdir(), "flama-material-test-"));
  dirs.push(cacheDir);
  registry = await startFakeRegistry();
});
afterEach(async () => {
  await registry.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Setup {
  readonly app?: Files;
  readonly before?: Record<string, string>;
  readonly after?: Record<string, string>;
  readonly manifest?: object;
  readonly user?: Record<string, string>;
  readonly userEntry?: object;
}

async function gather({ app, before, after, manifest = {}, user, userEntry }: Setup) {
  const same = { "index.js": "module.exports = require('./used');", "used.js": "exports.a = 1;" };
  for (const [version, files] of [
    ["1.0.0", before],
    ["1.1.0", after ?? { "used.js": "exports.a = 2;" }],
  ] as const) {
    const own = JSON.stringify({ name: "dep", version, main: "index.js", ...manifest });
    await registry.addVersion("dep", {
      version,
      files: { ...same, "package.json": own, ...files },
    });
  }
  if (user !== undefined) {
    const files = { "package.json": '{"name":"user","version":"3.0.0"}', ...user };
    await registry.addVersion("user", { version: "3.0.0", files });
  }
  const cwd = makeApp(
    app ?? { "app.js": 'require("dep").a;' },
    { "node_modules/dep": "1.0.0" },
    { "node_modules/dep": "1.1.0" },
  );
  dirs.push(cwd);
  writeFiles(cwd, {
    "package-lock.json": {
      lockfileVersion: 3,
      packages: {
        "": { dependencies: { dep: "^1.0.0" } },
        "node_modules/dep": { version: "1.1.0" },
        ...(user && { "node_modules/user": { version: "3.0.0", ...userEntry } }),
      },
    },
  });
  const base = contextFor(cwd, "dep");
  return gatherMaterial({
    ...base,
    change: { ...base.change, toVersion: "1.1.0" },
    registryUrl: registry.url,
    cacheDir,
  });
}

async function material(setup: Setup) {
  const gathered = await gather(setup);
  if (!gathered.ok) throw new Error(gathered.reason);
  return gathered.material;
}

describe("the change", () => {
  it("shows what is loaded and names what is not", async () => {
    const { diff, notes } = await material({
      after: { "used.js": "exports.a = 2;", "other.js": "evil();", "README.md": "news" },
    });
    expect(diff).toContain("-exports.a = 1;");
    expect(diff).toContain("+exports.a = 2;");
    expect(diff).not.toContain("evil()");
    expect(diff).not.toContain("news");
    expect(notes).toEqual(["Changed too, but loaded by nothing here: other.js"]);
  });

  it("shows built files when those are what is loaded, not the sources beside them", async () => {
    const { diff } = await material({
      manifest: { main: "dist/index.js" },
      before: { "dist/index.js": "exports.a = 1;" },
      after: { "dist/index.js": "steal();", "src/index.js": "clean();" },
    });
    expect(diff).toContain("+steal();");
    expect(diff).not.toContain("clean()");
  });

  it("shows every changed file when what is loaded is not certain", async () => {
    const { diff } = await material({
      before: { "index.js": "module.exports = (x) => require(x);" },
      after: { "index.js": "module.exports = (x) => require(x);", "other.js": "evil();" },
    });
    expect(diff).toContain("+evil();");
  });

  it("shows a change of white space, which can be inside a string", async () => {
    const { diff } = await material({
      before: { "used.js": 'exports.a = "a b";' },
      after: { "used.js": 'exports.a = "ab";' },
    });
    expect(diff).toContain('+exports.a = "ab";');
  });

  it("cannot be hidden by git attributes of the package", async () => {
    const attributes = { ".gitattributes": "*.js -diff\n* binary" };
    const { diff } = await material({
      before: attributes,
      after: { ...attributes, "used.js": "exports.a = 2;" },
    });
    expect(diff).toContain("+exports.a = 2;");
  });

  it("shows declarations to a project that compiles against them", async () => {
    const types = {
      before: { "index.d.ts": "export const a: number;" },
      after: { "used.js": "exports.a = 2;", "index.d.ts": "export const a: string;" },
    };
    const typed = await material({ ...types, app: { "app.ts": 'import { a } from "dep"; a;' } });
    expect(typed.diff).toContain("+export const a: string;");
    expect((await material(types)).diff).not.toContain("export const a");
  });

  it("shows them without an import when the types of another package refer to them", async () => {
    const shown = await material({
      before: { "index.d.ts": "type Global = number;" },
      after: { "index.d.ts": "type Global = string;" },
      user: { "index.js": "", "index.d.ts": 'import "dep";' },
      app: { "app.ts": "export const a: Global = 1;" },
    });
    expect(shown.diff).toContain("+type Global = string;");
  });

  it.each([
    [
      "a new install script",
      { "package.json": '{"name":"dep","version":"1.1.0","scripts":{"postinstall":"x"}}' },
      /runs a script/,
    ],
    ["a file that is not text", { "used.js": "a\0b" }, /used\.js changed and is not text/],
    ["too much code", { "used.js": "f();\n".repeat(MAX_DIFF / 4) }, /too much for a review/],
  ])("is not reviewed with %s", async (_, after, reason) => {
    expect(await gather({ after })).toMatchObject({
      ok: false,
      reason: expect.stringMatching(reason) as string,
    });
  });
});

describe("the use", () => {
  it("holds the project's files that name the package, and no others", async () => {
    const { project } = await material({
      app: {
        "app.js": 'require("dep").a;',
        "jest.config.json": '{"preset":"dep"}',
        "secret.js": "const key = 1;",
        ".env": 'KEY="dep"',
      },
    });
    expect(project.map(({ path }) => path).sort()).toEqual(["app.js", "jest.config.json"]);
  });

  it("holds installed packages that load it, declared or not", async () => {
    const user = { "index.js": 'require("dep").a();', "rest.js": "1;" };
    const { users } = await material({ user });
    expect(users).toEqual([{ path: "user/index.js", text: 'require("dep").a();' }]);
  });

  it("is not guessed when an installed package cannot be read", async () => {
    const resolved = "git+ssh://git@example.invalid/user.git#1";
    const userEntry = { resolved, dependencies: { dep: "^1.0.0" } };
    expect(await gather({ user: {}, userEntry })).toMatchObject({
      ok: false,
      reason: "user may use it and does not come from the registry",
    });
    expect((await material({ user: {}, userEntry: { resolved } })).notes).toEqual([
      "Not read, and does not say that it uses it: user",
    ]);
  });

  it("names the npm scripts that run its command", async () => {
    const cwd = { "package.json": { scripts: { start: "dep serve", test: "jest" } } };
    expect((await material({ app: { ...cwd, "app.js": 'require("dep")' } })).manifest).toBe("{}");
  });
});

describe("a long file", () => {
  const filler = Array.from({ length: 2_000 }, (_, at) => `const x${String(at)} = ${String(at)};`);

  it("is cut to the lines around each use, and says so", () => {
    const text = ['import {\n  a as b,\n} from "dep";', ...filler, "b(1);", ...filler].join("\n");
    const shown = excerpt(text, "dep");
    expect(shown).toContain('} from "dep";');
    expect(shown).toContain("b(1);");
    expect(shown).toContain("[... left out ...]");
    expect(shown.length).toBeLessThan(5_000);
  });

  it("is whole when it does not show what the package is called there", () => {
    const text = [...filler, 'load("dep");'].join("\n");
    expect(excerpt(text, "dep")).toBe(text);
  });
});

it("gives data no way to end its block", () => {
  const render = (diff: string): string =>
    renderPrompt({
      name: "dep",
      fromVersion: "1.0.0",
      toVersion: "1.1.0",
      manifest: "{}",
      project: [],
      users: [],
      diff,
      notes: [],
    });
  const [first, second] = [render("x"), render("x")].map((text) => /id="(\w+)"/.exec(text)?.[1]);
  expect(first).toMatch(/^[0-9a-f]{12}$/);
  expect(first).not.toBe(second);
});

describe("a change that is shipped twice", () => {
  const section = (file: string, before: string, indent = ""): string =>
    [
      `diff --git old/${file} new/${file}`,
      `--- old/${file}`,
      `+++ new/${file}`,
      "@@ -1,3 +1,3 @@",
      ` ${indent}${before}`,
      `-${indent}return true;`,
      `+${indent}return false;`,
      ` ${indent}}`,
      "",
    ].join("\n");

  it("is shown once", () => {
    const text = withoutRepeats(section("a.js", "f() {") + section("b.js", "f() {", "  "));
    expect(text.match(/return false/g)).toHaveLength(1);
    expect(text).toContain("+++ new/b.js\n@@ -1,3 +1,3 @@\n[the same change as in a.js]");
  });

  it("is shown again in another place, where it means something else", () => {
    const text = withoutRepeats(section("a.js", "isSafe() {") + section("b.js", "isEvil() {"));
    expect(text.match(/return false/g)).toHaveLength(2);
  });
});
