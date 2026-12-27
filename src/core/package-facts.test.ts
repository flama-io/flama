/**
 * Tests for the manifest facts and their diff.
 *
 * The rule these prove: only real differences are reported, and each one is
 * tagged with the kind the assessment step switches on. A field that says
 * nothing in both versions produces nothing — a fabricated difference would
 * show up as a finding the app never had to look at.
 */

import { describe, expect, it } from "vitest";

import {
  comparePackageFacts,
  moduleFormsOf,
  packageFacts,
  parseManifest,
  type PackageFacts,
} from "./package-facts.js";

function factsOf(manifest: unknown, name = "widget"): PackageFacts {
  const facts = packageFacts(manifest, name);
  expect(facts).toBeDefined();
  return facts as PackageFacts;
}

describe("packageFacts", () => {
  it("reads the loading-relevant fields of a manifest", () => {
    const facts = factsOf({
      name: "widget",
      version: "2.0.0",
      type: "module",
      main: "./dist/index.js",
      types: "./dist/index.d.ts",
      exports: { ".": { import: "./dist/index.js" }, "./deep": "./dist/deep.js" },
      engines: { node: ">=18" },
      peerDependencies: { react: "^18" },
      peerDependenciesMeta: { react: { optional: true } },
    });

    expect(facts.version).toBe("2.0.0");
    expect(facts.moduleType).toBe("module");
    expect(facts.hasExports).toBe(true);
    expect(facts.exports.map((entry) => entry.subpath)).toEqual([".", "./deep"]);
    expect(facts.engines["node"]).toBe(">=18");
    expect(facts.peerDependencies["react"]).toBe("^18");
    expect(facts.optionalPeers).toEqual(["react"]);
  });

  it("falls back to the given name and reports unreadable manifests as undefined", () => {
    expect(factsOf({}, "fallback").name).toBe("fallback");
    expect(packageFacts("not an object")).toBeUndefined();
    expect(packageFacts(null)).toBeUndefined();
    expect(parseManifest("{ broken json")).toBeUndefined();
  });
});

describe("moduleFormsOf", () => {
  it("answers both forms when there is no exports map and no type field", () => {
    const forms = moduleFormsOf(factsOf({ main: "./index.js" }));
    expect(forms).toMatchObject({ esm: true, cjs: true });
  });

  it("answers ESM only for type module without an exports map", () => {
    const forms = moduleFormsOf(factsOf({ type: "module", main: "./index.js" }));
    expect(forms).toMatchObject({ esm: true, cjs: false });
  });

  it("answers the conditions the exports root declares", () => {
    const dual = moduleFormsOf(
      factsOf({ exports: { ".": { import: "./index.mjs", require: "./index.cjs" } } }),
    );
    expect(dual).toMatchObject({ esm: true, cjs: true });

    const esmOnly = moduleFormsOf(factsOf({ exports: { ".": { import: "./index.js" } } }));
    expect(esmOnly).toMatchObject({ esm: true, cjs: false });

    const cjsDefault = moduleFormsOf(
      factsOf({ type: "commonjs", exports: { ".": { default: "./index.js" } } }),
    );
    // `import` loads a CommonJS file too.
    expect(cjsDefault).toMatchObject({ esm: true, cjs: true });
  });

  it.each([
    ["a string", { type: "module", exports: "./index.js" }, { esm: true, cjs: false }],
    ["a string to a CommonJS file", { exports: "./index.js" }, { esm: true, cjs: true }],
    [
      "conditions without a subpath",
      { type: "module", exports: { types: "./index.d.ts", default: "./index.js" } },
      { esm: true, cjs: false },
    ],
    [
      "files nested under a condition",
      {
        type: "module",
        exports: { ".": { import: { default: "./a.js" }, require: { default: "./a.cjs" } } },
      },
      { esm: true, cjs: true },
    ],
    ["no entry point, which means index.js", {}, { esm: true, cjs: true }],
  ])("reads %s", (_what, manifest, forms) => {
    const facts = factsOf(manifest);
    expect(moduleFormsOf(facts)).toMatchObject(forms);
    if ("exports" in manifest) {
      expect(facts.exports.map((entry) => entry.subpath)).toEqual(["."]);
    }
  });
});

describe("comparePackageFacts", () => {
  it("reports nothing when nothing changed", () => {
    const manifest = {
      name: "widget",
      version: "1.0.0",
      main: "./index.js",
      engines: { node: ">=18" },
    };
    const differences = comparePackageFacts(
      factsOf(manifest),
      factsOf({ ...manifest, version: "1.1.0" }),
    );
    expect(differences).toEqual([]);
  });

  it("detects an ESM-only package dropping CommonJS support", () => {
    // A package with a plain `main` and no `type` loads both ways; `type: module`
    // turns it into ESM-only, which is the removal the check must catch.
    const from = factsOf({ main: "./index.js" });
    const to = factsOf({ type: "module", main: "./index.mjs" });
    const differences = comparePackageFacts(from, to);

    expect(differences).toContainEqual(
      expect.objectContaining({ kind: "module-form", form: "cjs", change: "removed" }),
    );
  });

  it("detects CommonJS being re-added to an ESM-only package", () => {
    const from = factsOf({ type: "module", main: "./index.mjs" });
    const to = factsOf({ exports: { ".": { import: "./index.mjs", require: "./index.cjs" } } });
    const differences = comparePackageFacts(from, to);

    expect(differences).toContainEqual(
      expect.objectContaining({ kind: "module-form", form: "cjs", change: "added" }),
    );
  });

  it("detects an exports subpath being removed, added and changed", () => {
    const from = factsOf({
      exports: { ".": "./index.js", "./legacy": "./legacy.js", "./deep": { import: "./deep.mjs" } },
    });
    const to = factsOf({
      exports: { ".": "./index.js", "./deep": { import: "./deep.js" }, "./new": "./new.js" },
    });
    const differences = comparePackageFacts(from, to);

    expect(differences).toContainEqual(
      expect.objectContaining({ kind: "exports-subpath", subpath: "./legacy", change: "removed" }),
    );
    expect(differences).toContainEqual(
      expect.objectContaining({ kind: "exports-subpath", subpath: "./new", change: "added" }),
    );
    expect(differences).toContainEqual(
      expect.objectContaining({ kind: "exports-subpath", subpath: "./deep", change: "changed" }),
    );
    // The root subpath did not move, so it is not a difference.
    expect(
      differences.some(
        (difference) => difference.kind === "exports-subpath" && difference.subpath === ".",
      ),
    ).toBe(false);
  });

  it("detects entry-point moves", () => {
    const from = factsOf({ main: "./old.js", types: "./old.d.ts" });
    const to = factsOf({ main: "./new.js", types: "./new.d.ts" });
    const differences = comparePackageFacts(from, to);

    expect(differences).toContainEqual(
      expect.objectContaining({
        kind: "entry-point",
        field: "main",
        from: "./old.js",
        to: "./new.js",
      }),
    );
    expect(differences).toContainEqual(
      expect.objectContaining({ kind: "entry-point", field: "types" }),
    );
  });

  it("detects engines.node moving, including from nothing", () => {
    const from = factsOf({ main: "./index.js" });
    const to = factsOf({ main: "./index.js", engines: { node: ">=20" } });
    expect(comparePackageFacts(from, to)).toContainEqual({
      kind: "engines-node",
      from: undefined,
      to: ">=20",
    });

    const back = comparePackageFacts(to, from);
    expect(back).toContainEqual({ kind: "engines-node", from: ">=20", to: undefined });
  });

  it("detects peer dependencies being added, changed, removed and made optional", () => {
    const from = factsOf({ main: "./index.js", peerDependencies: { react: "^17", old: "^1" } });
    const to = factsOf({
      main: "./index.js",
      peerDependencies: { react: "^18", fresh: "^2" },
      peerDependenciesMeta: { fresh: { optional: true } },
    });
    const differences = comparePackageFacts(from, to);

    expect(differences).toContainEqual(
      expect.objectContaining({
        kind: "peer-dependency",
        name: "react",
        change: "changed",
        from: "^17",
        to: "^18",
        optional: false,
      }),
    );
    expect(differences).toContainEqual(
      expect.objectContaining({
        kind: "peer-dependency",
        name: "fresh",
        change: "added",
        to: "^2",
        optional: true,
      }),
    );
    expect(differences).toContainEqual(
      expect.objectContaining({
        kind: "peer-dependency",
        name: "old",
        change: "removed",
        from: "^1",
      }),
    );
    // A peer at the same range is not a difference.
    expect(
      differences.some(
        (difference) =>
          difference.kind === "peer-dependency" &&
          difference.name === "react" &&
          difference.change === "added",
      ),
    ).toBe(false);
  });
});
