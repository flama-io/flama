/**
 * Tests for extraction against the shapes real packages actually ship.
 *
 * express, uuid, semver, strip-ansi, node-fetch, p-limit
 * and chalk must each give a non-empty surface for the versions the regression
 * suite upgrades between — or a specific reason why they cannot.
 * Those packages were inspected by hand over the network, and every
 * observation had to be turned into a fixture so the claim stays testable
 * offline: each directory under `tests/fixtures/real/` is a trimmed copy of a
 * published package (declaration forms and manifest shape preserved, member
 * lists shortened) whose extraction this file pins down.
 *
 * The fixtures deliberately cover both halves of that requirement:
 * - packages with declarations the extractor can read (chalk 4 and 5,
 *   strip-ansi 6 and 7, p-limit 3 and 6, uuid 8) produce a non-empty surface;
 * - packages that ship no types at all (express 4, semver 6, node-fetch 2)
 *   produce an empty surface *and* a named reason, so `verify` reports
 *   `inconclusive` instead of comparing nothing with nothing;
 * - express 4 with the DefinitelyTyped package installed next to it is read
 *   through the `@types/*` fallback.
 */

import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { extractApiSurface } from "./extractor.js";
import type { ApiSurface } from "../types.js";

const REAL_FIXTURES_DIR = resolve(import.meta.dirname, "../../tests/fixtures/real");

/** `express 4 + @types/express` lives under a nested `node_modules` layout. */
function fixturePath(fixture: string, inner = ""): string {
  return resolve(REAL_FIXTURES_DIR, fixture, inner);
}

const surfaces = new Map<string, Promise<ApiSurface>>();

/** Extracts a fixture once per run and caches it for the assertions below. */
async function extractFixture(fixture: string, inner = ""): Promise<ApiSurface> {
  const key = `${fixture}/${inner}`;
  const cached = surfaces.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const pending = extractApiSurface(fixturePath(fixture, inner));
  surfaces.set(key, pending);
  return pending;
}

describe("extractApiSurface: real package shapes", () => {
  it("reads chalk 4 `export =` a function merged with a namespace, via a directory entry point", async () => {
    const surface = await extractFixture("chalk-4.1.2");

    // chalk 4.1.2 has `main: "source"` and no `types` field; the declarations
    // are the package's root `index.d.ts`.
    expect(surface.packageName).toBe("chalk");
    expect(surface.version).toBe("4.1.2");
    expect(surface.entryPoints.map((entry) => entry.path)).toEqual(["index.d.ts"]);
    expect(surface.exports.map((api) => `${api.kind}:${api.name}`).sort()).toEqual([
      "constant:chalk",
      "type:chalk.Chalk",
      "type:chalk.ChalkFunction",
      "type:chalk.ColorSupport",
      "type:chalk.Instance",
      "type:chalk.Level",
      "type:chalk.Options",
    ]);
    expect(surface.skipped).toEqual([]);
  });

  it("reads chalk 5 named exports plus the default export from its `types` field", async () => {
    const surface = await extractFixture("chalk-5.3.0");

    expect(surface.exports.map((api) => `${api.kind}:${api.name}`).sort()).toEqual([
      "constant:Chalk",
      "constant:Level",
      "constant:default",
      "type:ChalkInstance",
      "type:Options",
    ]);
    expect(surface.skipped).toEqual([]);
  });

  it("reads strip-ansi 6, typed only by an `export =` next to the default entry point", async () => {
    const surface = await extractFixture("strip-ansi-6.0.1");

    expect(surface.exports.map((api) => `${api.kind}:${api.name}`)).toEqual(["function:stripAnsi"]);
    expect(surface.skipped).toEqual([]);
  });

  it("reads strip-ansi 7, which replaced `export =` with an ES module default", async () => {
    const surface = await extractFixture("strip-ansi-7.1.0");

    expect(surface.exports.map((api) => api.name)).toEqual(["default"]);
    expect(surface.skipped).toEqual([]);
  });

  it("reads p-limit 3 `export =` a function merged with a namespaced overloaded interface", async () => {
    const surface = await extractFixture("p-limit-3.1.0");

    expect(surface.exports.map((api) => `${api.kind}:${api.name}`).sort()).toEqual([
      "function:pLimit",
      "type:pLimit.Limit",
    ]);
    expect(surface.skipped).toEqual([]);
  });

  it("reads p-limit 6 through the `types` condition of its `exports` map", async () => {
    const surface = await extractFixture("p-limit-6.1.0");

    expect(surface.exports.map((api) => `${api.kind}:${api.name}`).sort()).toEqual([
      "function:default",
      "type:LimitFunction",
    ]);
    expect(surface.entryPoints.map((entry) => entry.source)).toEqual(["exports"]);
    expect(surface.skipped).toEqual([]);
  });

  it("reads the uuid `exports` map for both the import and the require condition", async () => {
    const surface = await extractFixture("uuid-8.3.2");

    // `wrapper.mjs` (import) re-exports names off a CommonJS default, so what
    // can be typed is the shape of each export rather than its signature.
    expect(surface.entryPoints.map((entry) => `${entry.condition}:${entry.path}`)).toEqual([
      "import:wrapper.mjs",
      "require:dist/index.js",
      "import:package.json",
    ]);
    expect(surface.exports.map((api) => api.name).sort()).toEqual([
      "NIL",
      "parse",
      "stringify",
      "v1",
      "v3",
      "v4",
      "v5",
      "validate",
      "version",
    ]);
    expect(surface.exports.every((api) => api.kind === "constant")).toBe(true);
  });

  it("falls back to @types/express for an express install that ships no types", async () => {
    const surface = await extractFixture("express-4.21.2-with-at-types", "node_modules/express");

    expect(surface.packageName).toBe("express");
    expect(surface.entryPoints.map((entry) => entry.source)).toEqual(["at-types"]);
    expect(surface.exports.map((api) => `${api.kind}:${api.name}`).sort()).toEqual([
      "constant:e",
      "type:e.Application",
      "type:e.NextFunction",
      "type:e.Request",
      "type:e.RequestHandler",
      "type:e.Response",
      "type:e.Router",
    ]);
    expect(surface.skipped).toEqual([]);
  });

  it("reports express 4 as unreadable rather than empty, with no @types installed", async () => {
    const surface = await extractFixture("express-4.21.2");

    expect(surface.exports).toEqual([]);
    expect(surface.skipped.map((entry) => `${entry.kind}:${entry.name}`).sort()).toEqual([
      "commonjs-export:module.exports",
      "unreadable-type:express",
    ]);
  });

  it("reports semver 6, which has no declarations at all, as unreadable", async () => {
    const surface = await extractFixture("semver-6.3.1");

    expect(surface.exports).toEqual([]);
    const kinds = new Set(surface.skipped.map((entry) => entry.kind));
    expect(kinds).toContain("commonjs-export");
    expect(surface.skipped.map((entry) => entry.name)).toContain("module.exports");
    expect(surface.skipped.map((entry) => entry.name)).toContain("semver");
  });

  it("reports node-fetch 2 as unreadable because it needs @types/node-fetch", async () => {
    const surface = await extractFixture("node-fetch-2.7.0");

    expect(surface.exports).toEqual([]);
    const unreadable = surface.skipped.find((entry) => entry.kind === "unreadable-type");
    expect(unreadable?.name).toBe("node-fetch");
    expect(unreadable?.detail).toContain("@types/node-fetch");
    // The class assignments are reported too, so the reason is not only
    // "no types": it is also "the shape is a CommonJS assignment".
    expect(surface.skipped.map((entry) => entry.name)).toContain("Headers");
  });

  it.each([
    ["chalk-4.1.2", ""],
    ["chalk-5.3.0", ""],
    ["strip-ansi-6.0.1", ""],
    ["strip-ansi-7.1.0", ""],
    ["p-limit-3.1.0", ""],
    ["p-limit-6.1.0", ""],
    ["uuid-8.3.2", ""],
    ["express-4.21.2-with-at-types", "node_modules/express"],
    ["express-4.21.2", ""],
    ["semver-6.3.1", ""],
    ["node-fetch-2.7.0", ""],
  ])("gives %s a non-empty surface or a named reason, never silence", async (fixture, inner) => {
    const surface = await extractFixture(fixture, inner);

    if (surface.exports.length > 0) {
      return;
    }
    // An empty surface is only acceptable when every reason is recorded,
    // which is what makes the `verify` result `inconclusive` instead of
    // "safe".
    expect(surface.skipped.length).toBeGreaterThan(0);
    for (const entry of surface.skipped) {
      expect(entry.name).not.toBe("");
      expect(entry.kind).toMatch(/^(unreadable-type|commonjs-export|unsupported-declaration)$/);
    }
  });
});
