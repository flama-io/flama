/**
 * Tests for reading an API from CommonJS JavaScript.
 *
 * Two promises matter most: a name the package exports is either read or the
 * surface has a gap, and a version is never compared with another one that was
 * read a different way.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ApiSurface, VerificationResult } from "../types.js";
import { verifyUpgrade } from "./analyzer.js";
import { extractApiSurface } from "./extractor.js";

type Files = Readonly<Record<string, string>>;

let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "flama-js-surface-"));
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function write(directory: string, version: string, files: Files): string {
  const manifest = { name: "dep", version, main: "index.js" };
  const all = { "package.json": JSON.stringify(manifest), ...files };
  for (const [path, contents] of Object.entries(all)) {
    const target = join(scratch, directory, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, contents);
  }
  return join(scratch, directory);
}

const read = (files: Files): Promise<ApiSurface> => extractApiSurface(write("pkg", "1.0.0", files));

const index = (source: string): Promise<ApiSurface> => read({ "index.js": source });

const namesOf = (surface: ApiSurface): string[] => surface.exports.map((api) => api.name).sort();

function compare(before: Files, after: Files): Promise<VerificationResult> {
  return verifyUpgrade("dep", "1.0.0", "1.1.0", {
    cwd: scratch,
    skipCache: true,
    packageDirs: { current: write("old", "1.0.0", before), target: write("new", "1.1.0", after) },
  });
}

const compareIndex = (before: string, after: string): Promise<VerificationResult> =>
  compare({ "index.js": before }, { "index.js": after });

describe("reading module.exports", () => {
  it.each([
    ["a function", "module.exports = function (val, options) {};", ["default"]],
    ["an object", "module.exports = { a: 1, b() {} };", ["a", "b"]],
    ["single names", "exports.a = 1; exports.b = function () {};", ["a", "b"]],
    [
      "both at once",
      "exports = module.exports = f; function f() {} exports.a = 1;",
      ["a", "default"],
    ],
    ["a function with members", "function f() {} f.a = 1; module.exports = f;", ["a", "default"]],
    ["the bracket spelling", "module['exports'] = { a: 1 };", ["a"]],
    ["a second name for exports", "var lib = exports; lib.a = 1; lib.b = 2;", ["a", "b"]],
    [
      "compiled exports",
      "exports.a = exports.b = void 0; exports.a = 1; exports.b = 2;",
      ["a", "b"],
    ],
    ["a primitive", "module.exports = '1.2.3';", ["default"]],
    ["a nested object", "exports.utils = { a() {}, b() {} };", ["utils", "utils.a", "utils.b"]],
    ["private names", "exports.a = 1; exports._secret = 2;", ["a"]],
  ])("reads %s", async (_what, source, names) => {
    const surface = await index(source);
    expect(namesOf(surface)).toEqual(names);
    expect(surface.skipped).toEqual([]);
    expect(surface.basis).toBe("javascript");
  });

  it("follows require to the package's own files, with members added on the way", async () => {
    const surface = await read({
      "index.js":
        "const Socket = require('./lib/socket'); Socket.Server = class {}; module.exports = Socket;",
      "lib/socket.js": "class Socket { send(data) {} } module.exports = Socket;",
    });
    expect(namesOf(surface)).toEqual(["Server", "default"]);
    expect(surface.skipped).toEqual([]);
  });

  it("finds a main without an extension", async () => {
    const surface = await read({
      "package.json": JSON.stringify({ name: "dep", version: "1.0.0", main: "./lib/main" }),
      "lib/main.js": "exports.a = 1;",
    });
    expect(namesOf(surface)).toEqual(["a"]);
  });
});

describe("exports that cannot be listed are reported, never missed", () => {
  it.each([
    ["names written in a loop", "for (const n of ['a']) exports[n] = 1; exports.b = 2;"],
    [
      "names written to the exported object",
      "const o = { a: 1 }; o[key()] = 1; module.exports = o;",
    ],
    ["Object.assign", "exports.a = 1; Object.assign(module.exports, load());"],
    ["exports handed to a function", "exports.a = 1; fill(exports);"],
    ["module handed to a function", "exports.a = 1; fill(module);"],
    ["the result of an unknown call", "module.exports = build();"],
    ["another package", "module.exports = require('other');"],
    ["a file that is missing", "module.exports = require('./missing');"],
    [
      "a swapped prototype",
      "const f = () => {}; Object.setPrototypeOf(f, extra); module.exports = f;",
    ],
    [
      "an instance that fills itself",
      "class A { constructor() { this[k] = 1; } } module.exports = new A();",
    ],
    [
      "different exports per environment",
      "if (production) module.exports = { a: 1 }; else module.exports = { a: 1, b: 2 };",
    ],
    [
      "methods added to a class in a loop",
      "function A() {} A.prototype[k] = f; module.exports = A;",
    ],
    ["no exports at all", "console.log('hi');"],
  ])("%s", async (_what, source) => {
    expect((await index(source)).skipped).not.toEqual([]);
  });
});

describe("comparing two versions of a CommonJS package", () => {
  it("passes when only comments and values changed, and says what was compared", async () => {
    const result = await compareIndex(
      "exports.version = '1.0.0'; exports.a = function (x) { return 1; };",
      "// new\nexports.version = '1.1.0'; exports.a = function (value) { return 'one'; };",
    );
    expect(result.verdict.outcome).toBe("safe");
    expect(result.basis).toBe("javascript");
  });

  it.each([
    ["a removed export", "exports.a = 1; exports.b = 2;", "exports.a = 1;", "b"],
    ["a removed nested name", "exports.u = { a() {}, b() {} };", "exports.u = { a() {} };", "u.b"],
    [
      "a function that lost a parameter",
      "exports.a = (x, y) => {};",
      "exports.a = (x) => {};",
      "a",
    ],
    [
      "a function that became an object",
      "module.exports = () => {};",
      "module.exports = { a: 1 };",
      "default",
    ],
    ["a removed method", "exports.A = class { b() {} };", "exports.A = class {};", "A"],
    ["a string that became a number", "exports.a = 'x';", "exports.a = 1;", "a"],
  ])("finds %s", async (_what, before, after, symbol) => {
    const result = await compareIndex(before, after);
    expect(result.verdict.outcome).toBe("unsafe");
    expect(
      result.breakingChanges.map((change) =>
        change.category === "renamed" ? change.previousName : change.symbol,
      ),
    ).toEqual([symbol]);
  });

  it.each([
    ["1.0.0", "2.0.0", "inconclusive"],
    ["0.1.0", "0.2.0", "inconclusive"],
    ["0.1.0", "0.1.1", "safe"],
    ["1.0.0", "1.1.0", "safe"],
  ])("answers %s -> %s with %s when no name changed", async (from, to, outcome) => {
    const source = { "index.js": "exports.a = 1;" };
    const result = await verifyUpgrade("dep", from, to, {
      cwd: scratch,
      skipCache: true,
      packageDirs: { current: write("old", from, source), target: write("new", to, source) },
    });
    expect(result.verdict.outcome).toBe(outcome);
  });

  it("does not take two untyped functions for a rename", async () => {
    const result = await compareIndex("exports.a = () => {};", "exports.b = () => {};");
    expect(result.breakingChanges.map((change) => change.category)).toEqual(["removed"]);
  });

  it("does not call a name removed when the new version adds names in a loop", async () => {
    const result = await compareIndex(
      "exports.a = 1; exports.b = 2;",
      "exports.a = 1; for (const n of names) exports[n] = 1;",
    );
    expect(result.verdict.outcome).toBe("inconclusive");
  });

  it("does not guess when an export starts to come from a dependency", async () => {
    const result = await compareIndex("exports.a = () => {};", "exports.a = require('other');");
    expect(result.verdict.outcome).toBe("inconclusive");
  });

  const typed: Files = {
    "index.js": "exports.a = function (x) {};",
    "index.d.ts": "export function a(x: string, y?: number): string;",
  };

  it("reads the code of both when only the new version ships types", async () => {
    const same = await compare({ "index.js": "exports.a = function (x) {};" }, typed);
    expect(same.verdict.outcome).toBe("safe");
    expect(same.basis).toBe("javascript");

    const removed = await compare(
      { "index.js": "exports.a = function (x) {}; exports.b = 1;" },
      typed,
    );
    expect(removed.verdict.outcome).toBe("unsafe");
  });

  it("does not compare a @types package with itself", async () => {
    write("node_modules/@types/dep", "1.0.0", {
      "package.json": JSON.stringify({ name: "@types/dep", version: "1.0.0", types: "index.d.ts" }),
      "index.d.ts": "export const a: number; export const b: number;",
    });
    const result = await compareIndex("exports.a = 1; exports.b = 2;", "exports.a = 1;");
    expect(result.verdict.outcome).toBe("unsafe");
  });
});
