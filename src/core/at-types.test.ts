/**
 * Tests for the DefinitelyTyped (`@types/*`) lookup.
 *
 * The policy under test: a package that ships no types falls back to its
 * `@types` package, but only one whose major version matches — the types of
 * a different major describe a different API, so a wrong-major package must
 * be reported as "not found" rather than accepted.
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { findAtTypesPackage } from "./at-types.js";

describe("findAtTypesPackage", () => {
  let scratch: string;
  let packageDir: string;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "flama-at-types-test-"));
    packageDir = join(scratch, "node_modules", "some-pkg");
  });

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  /** Writes a `@types/<name>` package with the given version. */
  function writeAtTypes(name: string, version: string | undefined): void {
    const dir = join(scratch, "node_modules", "@types", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: `@types/${name}`, version, types: "index.d.ts" }),
      "utf8",
    );
    writeFileSync(join(dir, "index.d.ts"), "export declare function typed(): void;\n", "utf8");
  }

  it("finds a @types package next to the untyped package", () => {
    writeAtTypes("some-pkg", "1.2.3");
    expect(findAtTypesPackage("some-pkg", "1.2.0", [packageDir])).toBe(
      join(scratch, "node_modules", "@types", "some-pkg"),
    );
  });

  it("accepts any major when the package's own version is unknown", () => {
    writeAtTypes("some-pkg", "7.0.0");
    expect(findAtTypesPackage("some-pkg", undefined, [packageDir])).toBe(
      join(scratch, "node_modules", "@types", "some-pkg"),
    );
  });

  it("rejects a @types package whose major version does not match", () => {
    writeAtTypes("some-pkg", "1.9.9");
    expect(findAtTypesPackage("some-pkg", "2.0.0", [packageDir])).toBeUndefined();
  });

  it("accepts a @types package whose major version matches despite minor drift", () => {
    writeAtTypes("some-pkg", "1.9.9");
    expect(findAtTypesPackage("some-pkg", "1.2.0", [packageDir])).toBe(
      join(scratch, "node_modules", "@types", "some-pkg"),
    );
  });

  it("maps @scope/pkg to @types/scope__pkg but also tries @scope/pkg itself", () => {
    writeAtTypes("scope__pkg", "1.0.0");
    expect(findAtTypesPackage("@scope/pkg", "1.0.0", [packageDir])).toBe(
      join(scratch, "node_modules", "@types", "scope__pkg"),
    );
    expect(findAtTypesPackage("@scope/pkg", "2.0.0", [packageDir])).toBeUndefined();
  });

  it("searches ancestor node_modules when the package directory has none", () => {
    mkdirSync(join(packageDir, "deeply", "nested"), { recursive: true });
    writeAtTypes("some-pkg", "1.0.0");
    expect(findAtTypesPackage("some-pkg", "1.0.0", [join(packageDir, "deeply", "nested")])).toBe(
      join(scratch, "node_modules", "@types", "some-pkg"),
    );
  });

  it("returns undefined when no @types package exists", () => {
    expect(findAtTypesPackage("some-pkg", "1.0.0", [packageDir])).toBeUndefined();
  });

  it("treats a @types manifest without a version as matching", () => {
    const dir = join(scratch, "node_modules", "@types", "some-pkg");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@types/some-pkg" }), "utf8");
    expect(resolve(findAtTypesPackage("some-pkg", "1.0.0", [packageDir]) ?? "")).toBe(resolve(dir));
  });
});
