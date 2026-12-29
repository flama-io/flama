/**
 * Whether anything the project uses changed.
 *
 * "Nothing" lets an upgrade merge, so most cases are uses that are easy to miss.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { contextFor, makeApp, writeFiles, type Files } from "./app-tree.test-helper.js";
import { runChecks } from "./checks.js";
import { startFakeRegistry, type FakeRegistry } from "./fake-registry.js";
import { deriveCheckVerdict } from "./verdict.js";
import { unusedChangesResult } from "./unused-changes.js";
import type { CheckResult } from "../types.js";

let registry: FakeRegistry;
let cacheDir: string;
const dirs: string[] = [];

beforeEach(async () => {
  cacheDir = mkdtempSync(join(tmpdir(), "flama-unused-test-"));
  dirs.push(cacheDir);
  registry = await startFakeRegistry();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await registry.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** `a.js` stays the same, `b.js` changes, `index.js` loads both. */
const DEP: Files = {
  "index.js": "exports.a = require('./a'); exports.b = require('./b');",
  "a.js": "module.exports = 1;",
  "b.js": "module.exports = 1;",
};

interface Setup {
  readonly app?: Files;
  /** Extra files of the dependency in both versions, and in the new one only. */
  readonly dep?: Files;
  readonly after?: Files;
  readonly manifest?: object;
  /** Files of `user`, an installed package that depends on `dep`. */
  readonly user?: Files;
  readonly userEntry?: object;
}

async function ask({ app = {}, dep = {}, after = {}, manifest = {}, user, userEntry }: Setup) {
  for (const version of ["1.0.0", "1.1.0"]) {
    const changed = version === "1.0.0" ? {} : { "b.js": "module.exports = 2;", ...after };
    const files = {
      ...DEP,
      ...dep,
      ...changed,
      "package.json": JSON.stringify({ name: "dep", version, main: "index.js", ...manifest }),
    };
    const published = Object.entries(files).filter(([, text]) => text !== undefined);
    await registry.addVersion("dep", {
      version,
      files: Object.fromEntries(published) as Record<string, string>,
    });
  }
  const packages = (version: string): object => ({
    "": { dependencies: { dep: "^1.0.0" } },
    "node_modules/dep": { version },
    ...(user && {
      "node_modules/user": { version: "3.0.0", dependencies: { dep: "^1.0.0" }, ...userEntry },
    }),
  });
  if (user !== undefined) {
    const files = { "package.json": '{"name":"user","version":"3.0.0"}', ...user };
    await registry.addVersion("user", { version: "3.0.0", files: files as Record<string, string> });
  }
  const cwd = makeApp(app, { "node_modules/dep": "1.0.0" }, { "node_modules/dep": "1.1.0" });
  dirs.push(cwd);

  writeFiles(cwd, { "package-lock.json": { lockfileVersion: 3, packages: packages("1.1.0") } });
  const base = contextFor(cwd, "dep");
  const log: string[] = [];
  const context = {
    ...base,
    change: { ...base.change, fromVersion: "1.0.0", toVersion: "1.1.0" },
    registryUrl: registry.url,
    cacheDir,
    log: (line: string) => log.push(line),
  };
  return { context, result: await unusedChangesResult(context), log: log.join("\n") };
}

const uses = (specifier: string): Files => ({ "app.js": `require("${specifier}");` });

describe("nothing that is used changed", () => {
  it("when the project loads only a file that stayed the same", async () => {
    const { result } = await ask({ app: uses("dep/a") });
    expect(result).toMatchObject({ status: "pass", unused: true });
    expect(result?.evidence).toBe(
      "dep 1.0.0 -> 1.1.0 changed nothing that is used here: the project loads dep/a, and those files are the same",
    );
  });

  it("when nothing loads the package", async () => {
    const { result } = await ask({ user: { "index.js": "// dep is no longer needed" } });
    expect(result).toMatchObject({
      status: "pass",
      reasons: ["user depends on it and never loads it"],
    });
  });

  it("when an installed package loads only what stayed the same", async () => {
    const { result } = await ask({ user: { "dist/index.js": 'require("dep/a.js")' } });
    expect(result?.evidence).toContain("user loads dep/a.js");
  });

  it("when only types changed that no one sees", async () => {
    const setup = { after: { "index.d.ts": "export type A = string;" } };
    const typescript = { "app.ts": "export const a = 1;\n" };
    expect((await ask({ ...setup, app: typescript })).result?.status).toBe("pass");
    // JavaScript has no use for types.
    const user = { "index.js": "", "index.d.ts": 'export type { A } from "dep";' };
    expect((await ask({ ...setup, user })).result?.status).toBe("pass");
  });

  it("when only a development tool loads what changed", async () => {
    const user = { "index.js": 'require("dep")' };
    expect((await ask({ user, userEntry: { dev: true } })).result?.status).toBe("pass");
  });

  it("and the upgrade can merge, whatever the other checks could not find out", async () => {
    const { context } = await ask({ app: uses("dep/a") });
    const results = await runChecks(context, {}, ({ id }) => id === "reachability");
    const others: CheckResult[] = [
      { check: "api-surface", category: "compatibility", status: "unknown", evidence: "?" },
      { check: "app-usage", category: "compatibility", status: "unknown", evidence: "?" },
    ];
    expect(deriveCheckVerdict([...results, ...others])).toMatchObject({
      verdict: "proven",
      decision: "merge",
    });
  });
});

describe("the question stays open", () => {
  const cases: readonly [string, RegExp, Setup][] = [
    ["the project loads what changed", /b\.js changed/, { app: uses("dep") }],
    [
      "an installed package loads what changed",
      /b\.js changed/,
      { user: { "dist/index.js": 'require("dep")' } },
    ],
    [
      "a command file of an installed package does",
      /b\.js changed/,
      { user: { "bin/run": '#!/usr/bin/env node\nrequire("dep/b")' } },
    ],
    [
      "an installed package hands the name to a loader",
      /user: index\.js names it outside an import/,
      { user: { "index.js": 'const n = "dep"; load(n);' } },
    ],
    [
      "a peer dependency loads it",
      /b\.js changed/,
      {
        user: { "index.js": 'require("dep")' },
        userEntry: { dependencies: {}, peerDependencies: { dep: "1" } },
      },
    ],
    [
      "a package from somewhere else depends on it",
      /user: it does not come from the registry/,
      { user: {}, userEntry: { resolved: "git+ssh://git@example.com/user.git" } },
    ],
    [
      "a package loads it without declaring it",
      /b\.js changed/,
      { user: { "index.js": 'require("dep")' }, userEntry: { dependencies: {} } },
    ],
    [
      "the project compiles against types that changed",
      /its types changed/,
      {
        app: { "app.ts": 'import type { A } from "dep";\nexport type B = A;\n' },
        after: { "index.d.ts": "export type A = string;" },
      },
    ],
    [
      "it ships only types, which a TypeScript project sees without an import",
      /its types changed/,
      {
        app: { "app.ts": "export const a: Global = 1;\n" },
        dep: { "index.js": undefined, "a.js": undefined, "b.js": undefined },
        after: { "b.js": undefined, "index.d.ts": "type Global = string;" },
      },
    ],
    [
      "the types of another package refer to types that changed",
      /its types changed/,
      {
        app: { "app.ts": "export const a = 1;\n" },
        user: { "index.js": "", "index.d.ts": 'export type { A } from "dep";' },
        after: { "index.d.ts": "export type A = string;" },
      },
    ],
    [
      "browsers get a file that changed",
      /b\.js changed/,
      { app: uses("dep/a"), manifest: { browser: { "./a.js": "./b.js" } } },
    ],
    [
      "a condition only a bundler knows leads to one",
      /b\.js changed/,
      {
        app: uses("dep/a"),
        manifest: { exports: { "./*": { browser: "./b.js", default: "./*.js" } } },
      },
    ],
    [
      "a style sheet names it",
      /site\.scss:1 names it outside an import/,
      { app: { "site.scss": '@import "~dep/b.css";' } },
    ],
    [
      "a page takes a file from node_modules",
      /index\.html:1/,
      { app: { "index.html": '<script src="/node_modules/dep/b.js"></script>' } },
    ],
    [
      "a config takes a file from node_modules",
      /angular\.json:1/,
      { app: { "angular.json": '{"styles":["node_modules/dep/b.css"]}' } },
    ],
    [
      "a web server hands out node_modules",
      /server\.js:1/,
      { app: { "server.js": 'app.use(express.static("node_modules"));' } },
    ],
    [
      "a config file names it",
      /names dep outside an import/,
      { app: { ".babelrc.json": '{"plugins":["dep"]}' } },
    ],
    [
      "a file on the way loads others by a computed name",
      /computed path/,
      { app: uses("dep/a"), dep: { "a.js": "module.exports = (n) => require(n);" } },
    ],
    [
      "it runs a script when it is installed",
      /when it is installed/,
      { manifest: { scripts: { postinstall: "node b.js" } } },
    ],
    [
      "a file it may load did not exist before",
      /"\.\/c" was not found/,
      {
        app: uses("dep/a"),
        dep: { "a.js": "try { require('./c'); } catch {}" },
        after: { "c.js": "" },
      },
    ],
  ];

  it.each(cases)("when %s", async (_, reason, setup) => {
    const { result, log } = await ask(setup);
    expect(log).toMatch(reason);
    expect(result).toBeUndefined();
  });

  it("when a version cannot be downloaded, or may not be", async () => {
    const { context } = await ask({ app: uses("dep/a") });
    const missing = { ...context, change: { ...context.change, toVersion: "9.9.9" } };
    expect(await unusedChangesResult(missing)).toBeUndefined();
    expect(await unusedChangesResult({ ...context, ecosystem: "pnpm" })).toBeUndefined();
    vi.stubEnv("FLAMA_OFFLINE", "1");
    expect(await unusedChangesResult(context)).toBeUndefined();
  });
});
