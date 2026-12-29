/**
 * Comparing the code of two versions.
 *
 * "Same" is a proof that the upgrade changes nothing, so most cases here are
 * differences that are easy to overlook.
 */

import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { contextFor, makeTree, type Files } from "./app-tree.test-helper.js";
import { runChecks } from "./checks.js";
import { startFakeRegistry, type FakeRegistry } from "./fake-registry.js";
import { compareCode, sameCodeResult } from "./same-code.js";
import { deriveCheckVerdict } from "./verdict.js";
import type { CheckResult } from "../types.js";

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const manifest = (version: string, more: object = {}): string =>
  JSON.stringify({ name: "dep", version, main: "index.js", ...more });

const BASE: Files = { "package.json": manifest("1.0.0"), "index.js": "exports.a = 1;\n" };

function compare(after: Files, before: Files = {}): ReturnType<typeof compareCode> {
  const [from, to] = [
    makeTree({ ...BASE, ...before }),
    makeTree({ ...BASE, "package.json": manifest("1.0.1"), ...after }),
  ];
  dirs.push(from, to);
  return compareCode(from, to);
}

/** The same extra file on both sides, with other content. */
const changed = (file: string, before: string, after: string): [Files, Files] => [
  { [file]: after },
  { [file]: before },
];

describe("two versions hold the same code", () => {
  it.each<[string, Files, Files?]>([
    ["only the version changed", {}],
    ["comments and formatting", { "index.js": "// note\nexports.a  =  1\n" }],
    ["comments in declarations", ...changed("index.d.ts", "/** a */ export {};", "export {};")],
    ["the readme and the changelog", { "README.md": "new", CHANGELOG: "new" }],
    ["source maps", ...changed("index.js.map", "{}", "{ }")],
    [
      "what describes the package",
      {
        "package.json": manifest("1.0.1", { scripts: { test: "x" }, devDependencies: { a: "1" } }),
      },
    ],
    [
      "the versions of its dependencies",
      { "package.json": manifest("1.0.1", { dependencies: { a: "^1.0.1" } }) },
      { "package.json": manifest("1.0.0", { dependencies: { a: "^1.0.0" } }) },
    ],
  ])("when they differ in %s", (_, after, before) => {
    expect(compare(after, before)).toEqual({ same: true });
  });
});

describe("two versions do not hold the same code", () => {
  it.each<[string, RegExp, Files, Files?]>([
    ["a changed statement", /index\.js changed/, { "index.js": "exports.a = 2;\n" }],
    [
      "a line break that ends a return",
      /changed/,
      ...changed("b.js", "()=>{return 1}", "()=>{return\n1}"),
    ],
    ["a script that cannot be parsed", /changed/, ...changed("b.js", "a(", "a( ")],
    ["a new file", /extra\.js is new/, { "extra.js": "" }],
    ["a file that is gone", /extra\.js is gone/, {}, { "extra.js": "" }],
    ["a nested manifest", /changed/, ...changed("esm/package.json", "{}", '{"type":"module"}')],
    ["a data file", /changed/, ...changed("data.json", "[1]", "[2]")],
    ["a readme that is not at the top", /changed/, ...changed("lib/readme.md", "a", "b")],
    ["a bundled dependency", /changed/, ...changed("node_modules/x/i.js", "a()", "b()")],
    ["a comment a bundler reads", /changed/, ...changed("b.js", "/*#__PURE__*/ a()", "a()")],
    [
      "a reference in a declaration",
      /changed/,
      ...changed("i.d.ts", '/// <reference types="a" />', ""),
    ],
    ["another entry point", /"main"/, { "package.json": manifest("1.0.1", { main: "b.js" }) }],
    ["another Node version", /"engines"/, { "package.json": manifest("1.0.1", { engines: {} }) }],
    ["a new peer", /"peerDep/, { "package.json": manifest("1.0.1", { peerDependencies: {} }) }],
    [
      "the order of the exports",
      /"exports"/,
      { "package.json": manifest("1.0.1", { exports: { b: "./b", a: "./a" } }) },
      { "package.json": manifest("1.0.0", { exports: { a: "./a", b: "./b" } }) },
    ],
    [
      "another dependency",
      /"dependencies"/,
      { "package.json": manifest("1.0.1", { dependencies: { b: "1" } }) },
      { "package.json": manifest("1.0.0", { dependencies: { a: "1" } }) },
    ],
    ["a field nobody knows", /"custom"/, { "package.json": manifest("1.0.1", { custom: 1 }) }],
    ["a broken manifest", /cannot be read/, { "package.json": "{" }],
  ])("when there is %s", (_, difference, after, before) => {
    const result = compare(after, before);
    expect(result.same).toBe(false);
    expect("difference" in result && result.difference).toMatch(difference);
  });

  it.each(["require('./package.json').version", 'require("../package")', "read(`${top}/package`)"])(
    "when the code may read its version: %s",
    (code) => {
      expect(compare(...changed("b.js", code, code))).toMatchObject({ same: false });
    },
  );

  it("when it runs a script or a compiler at install time", () => {
    const scripts = { scripts: { postinstall: "node index.js" } };
    const both = (version: string): Files => ({ "package.json": manifest(version, scripts) });
    expect(compare(both("1.0.1"), both("1.0.0"))).toMatchObject({ same: false });
    expect(compare(...changed("binding.gyp", "{}", "{}"))).toMatchObject({ same: false });
  });

  it("when it holds a link", () => {
    const [from, to] = [makeTree(BASE), makeTree(BASE)];
    dirs.push(from, to);
    symlinkSync("/etc/hostname", join(from, "b.js"));
    symlinkSync("/etc/hostname", join(to, "b.js"));
    expect(compareCode(from, to)).toMatchObject({ same: false });
  });
});

describe("the reachability check of a package with the same code", () => {
  let registry: FakeRegistry;
  let cacheDir: string;

  beforeEach(async () => {
    cacheDir = mkdtempSync(join(tmpdir(), "flama-same-code-"));
    dirs.push(cacheDir);
    registry = await startFakeRegistry();
  });
  afterEach(() => registry.close());

  async function context(after: string, ecosystem: "npm" | "pnpm" = "npm") {
    for (const [version, code] of [
      ["1.0.0", "exports.a = 1;"],
      ["1.0.1", after],
    ] as const) {
      const files = { "package.json": manifest(version), "index.js": code };
      await registry.addVersion("dep", { version, files });
    }
    const cwd = makeTree({});
    dirs.push(cwd);
    return { ...contextFor(cwd, "dep"), registryUrl: registry.url, cacheDir, ecosystem };
  }

  const others: readonly CheckResult[] = [
    { check: "api-surface", category: "compatibility", status: "unknown", evidence: "?" },
    { check: "type-compile", category: "compatibility", status: "unknown", evidence: "?" },
    { check: "app-usage", category: "compatibility", status: "unknown", evidence: "?" },
  ];

  it.each(["npm", "pnpm"] as const)(
    "proves the upgrade without an install, with %s",
    async (id) => {
      const results = await runChecks(
        await context("exports.a = 1; // same", id),
        {},
        (one) => one.id === "reachability",
      );
      expect(results).toMatchObject([{ status: "pass", sameCode: true }]);
      expect(results[0]?.evidence).toBe("dep 1.0.0 and 1.0.1 contain the same code");
      expect(deriveCheckVerdict([...results, ...others])).toMatchObject({
        verdict: "proven",
        decision: "merge",
      });
    },
  );

  it("still asks for a review when a gate does, and never hides a failure", async () => {
    const same = await sameCodeResult(await context("exports.a = 1;"));
    if (same === undefined) throw new Error("expected the same code");
    const gate: CheckResult = {
      check: "install-scripts",
      category: "install-scripts",
      status: "fail",
      evidence: "new",
    };
    expect(deriveCheckVerdict([same, gate])).toMatchObject({
      verdict: "proven",
      decision: "review",
    });
    const broken: CheckResult = {
      check: "app-usage",
      category: "compatibility",
      status: "fail",
      evidence: "tests fail",
    };
    expect(deriveCheckVerdict([same, broken]).verdict).toBe("breaking");
  });

  it("leaves the question open when code changed, offline, or without a download", async () => {
    const other = await context("exports.a = 2;");
    expect(await sameCodeResult(other)).toBeUndefined();
    expect(
      await sameCodeResult({ ...other, change: { ...other.change, toVersion: "9.9.9" } }),
    ).toBeUndefined();
    vi.stubEnv("FLAMA_OFFLINE", "1");
    expect(await sameCodeResult(await context("exports.a = 1;"))).toBeUndefined();
  });
});
