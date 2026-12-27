/**
 * What a package's files say about it, and which names its declarations answer to.
 *
 * Two questions this file is the only source for:
 *
 * 1. *Is this package type-only?* — decided from the files, not the manifest,
 *    because a manifest can advertise a `main` that was never packed and can
 *    omit one that was. Getting this wrong in the optimistic direction is the
 *    dangerous one: calling a package type-only would let a removed runtime file
 *    pass as "types only, nothing breaks".
 * 2. *Which module specifiers are these declarations?* — `@types/express`
 *    answers to `express`, `@types/scope__name` to `@scope/name`, and
 *    `@types/node` to Node's built-ins in both spellings. Without these links an
 *    app's `import { readFile } from "node:fs"` cannot be blamed on
 *    `@types/node`, and the tool reports the error as nobody's fault.
 */

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import {
  declarationShaped,
  isDeclarationFile,
  readTypeOnlyFacts,
  specifiersOwnedBy,
  typePackageLinks,
  usageAliasesFor,
} from "./type-only-package.js";

/** Scratch directories created here, removed once the tests are done. */
const created: string[] = [];

afterAll(() => {
  for (const dir of created) {
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A scratch directory that removes itself afterwards. */
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "type-only-"));
  created.push(dir);
  return dir;
}

/** A package directory holding exactly the named files. */
function packageWith(files: Readonly<Record<string, string>>): string {
  const dir = scratch();
  for (const [name, text] of Object.entries(files)) {
    const target = join(dir, name);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, text, "utf8");
  }
  return dir;
}

describe("deciding from contents whether a package is type-only", () => {
  it("says type-only for a package that ships declarations and nothing else", () => {
    const dir = packageWith({
      "package.json": JSON.stringify({ name: "orders-types", types: "./index.d.ts" }),
      "index.d.ts": "export declare const version: string;\n",
    });

    const facts = readTypeOnlyFacts(dir);

    expect(facts.typeOnly).toBe(true);
    // The decision comes with its evidence, so a reader can check it.
    expect(facts.detail).toContain("index.d.ts");
  });

  it("does not call a package type-only because it ships runtime code", () => {
    const dir = packageWith({
      "package.json": JSON.stringify({ name: "orders-types", types: "./index.d.ts" }),
      "index.d.ts": "export declare const version: string;\n",
      "index.js": "module.exports = {};\n",
    });

    // The manifest says `types` and says nothing about `main`; the files say the
    // package runs. The files win.
    expect(readTypeOnlyFacts(dir).typeOnly).toBe(false);
  });

  it("does not call a package type-only when nothing could be established", () => {
    const missing = join(scratch(), "not-installed");
    expect(readTypeOnlyFacts(missing).typeOnly).toBe(false);

    // A directory that cannot be listed is not a type-only package; it is an
    // unknown one, and unknown means "assume it runs".
    const locked = packageWith({ "index.d.ts": "export declare const a: string;\n" });
    chmodSync(locked, 0o000);
    expect(readTypeOnlyFacts(locked).typeOnly).toBe(false);
  });

  it("tells declaration files from files that run", () => {
    expect(isDeclarationFile("node_modules/x/index.d.ts")).toBe(true);
    expect(isDeclarationFile("node_modules/x/index.d.mts")).toBe(true);
    expect(isDeclarationFile("node_modules/x/types/index.d.cts")).toBe(true);
    expect(isDeclarationFile("node_modules/x/index.ts")).toBe(false);
    expect(isDeclarationFile("node_modules/x/index.js")).toBe(false);

    expect(declarationShaped([{ filePath: "a.d.ts" }, { filePath: "b.d.ts" }])).toBe(true);
    // A `.ts` entry point also runs, so the set is not declaration-shaped.
    expect(declarationShaped([{ filePath: "a.d.ts" }, { filePath: "b.ts" }])).toBe(false);
    // An empty set is not "all declarations": nothing was read at all.
    expect(declarationShaped([])).toBe(false);
  });
});

describe("the names a package's declarations answer to", () => {
  it("links @types/express to the express the app imports", () => {
    expect(typePackageLinks("@types/express")).toEqual({
      packageName: "@types/express",
      runtimePackage: "express",
      moduleSpecifiers: ["express"],
    });
    // The app-side scan asks for the names to look for, and it will never see
    // `@types/express` written in the app's source.
    expect(usageAliasesFor("@types/express")).toEqual(["express"]);
    expect(specifiersOwnedBy("@types/express", "express")).toBe(true);
    expect(specifiersOwnedBy("@types/express", "@types/express")).toBe(true);
    expect(specifiersOwnedBy("@types/express", "lodash")).toBe(false);
  });

  it("unescapes the scoped spelling npm gives types packages", () => {
    expect(typePackageLinks("@types/scope__name")).toEqual({
      packageName: "@types/scope__name",
      runtimePackage: "@scope/name",
      moduleSpecifiers: ["@scope/name"],
    });
    expect(specifiersOwnedBy("@types/scope__name", "@scope/name")).toBe(true);
    // The escaped form is an npm detail; the app never writes it.
    expect(specifiersOwnedBy("@types/scope__name", "@types/scope__name")).toBe(true);
  });

  it("links @types/node to Node's built-ins, in both spellings", () => {
    const links = typePackageLinks("@types/node");

    // `@types/node` declares Node itself, which is not a package to import, so
    // there is no runtime package name for the app's import scan to look for.
    expect(links?.runtimePackage).toBeUndefined();
    expect(usageAliasesFor("@types/node")).toEqual([]);

    expect(links?.moduleSpecifiers).toContain("fs");
    expect(links?.moduleSpecifiers).toContain("node:fs");
    expect(links?.moduleSpecifiers).toContain("node:fs/promises");
    expect(specifiersOwnedBy("@types/node", "node:fs")).toBe(true);
    expect(specifiersOwnedBy("@types/node", "fs")).toBe(true);
    expect(specifiersOwnedBy("@types/node", "express")).toBe(false);
  });

  it("answers to its own name for a package that is not a types package", () => {
    // A type-only package that is not `@types/*` may still declare an ambient
    // module under a name of its own; the link rules above say nothing about it,
    // so the honest answer is the name on the manifest.
    expect(typePackageLinks("orders-types")).toBeUndefined();
    expect(specifiersOwnedBy("orders-types", "orders-types")).toBe(true);
    expect(specifiersOwnedBy("orders-types", "node:fs")).toBe(false);

    // A bare `@types/` declares nothing that can be named.
    expect(typePackageLinks("@types/")).toBeUndefined();
  });
});
