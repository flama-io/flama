/**
 * Tests for the manifest-to-source entry point mapping.
 *
 * These are the cases where a reachability walk either starts in the right
 * place or starts in the wrong one and says nothing about it, so the mapping
 * is tested on its own: what the manifest declares, and what happens to a name
 * that has no source behind it.
 */

import { describe, expect, it } from "vitest";

import { declaredEntries } from "./ts-app-entries.js";

describe("declaredEntries", () => {
  it("reads every manifest field that names a file the app runs", () => {
    expect(
      declaredEntries({
        main: "dist/main.js",
        module: "dist/module.mjs",
        browser: "dist/browser.js",
        types: "dist/index.d.ts",
        bin: { cli: "dist/cli.js", gui: "dist/gui.js" },
        exports: {
          ".": {
            types: "./dist/index.d.ts",
            import: "./dist/index.mjs",
            require: "./dist/index.js",
          },
          "./deep": "./dist/deep.js",
          // Node's fallback form: a condition holding a list of candidate paths.
          "./legacy": ["./dist/legacy.mjs", "./dist/legacy.cjs"],
        },
      }),
    ).toEqual({
      entries: [
        { field: "main", value: "dist/main.js" },
        { field: "module", value: "dist/module.mjs" },
        { field: "browser", value: "dist/browser.js" },
        { field: "bin.cli", value: "dist/cli.js" },
        { field: "bin.gui", value: "dist/gui.js" },
        { field: "exports.import", value: "./dist/index.mjs" },
        { field: "exports.require", value: "./dist/index.js" },
        { field: "exports./deep", value: "./dist/deep.js" },
        { field: "exports./legacy.0", value: "./dist/legacy.mjs" },
        { field: "exports./legacy.1", value: "./dist/legacy.cjs" },
      ],
      unreadable: [],
    });
  });

  it("reads nothing from a manifest that is not one", () => {
    expect(declaredEntries(undefined)).toEqual({ entries: [], unreadable: [] });
    // A bare `bin` string is a real manifest shape: the package's own executable.
    expect(declaredEntries({ bin: "nope" })).toEqual({
      entries: [{ field: "bin", value: "nope" }],
      unreadable: [],
    });
  });

  it("reports an exports value it cannot read as a path instead of dropping it", () => {
    // A number and a `null` inside a list are neither a path, a map of
    // conditions, nor a list of those, so the walk has to say so rather than
    // carry on as though the manifest named nothing here.
    const { entries, unreadable } = declaredEntries({
      main: "./dist/index.js",
      exports: { ".": 7, "./weird": [null] },
    });

    expect(entries).toEqual([{ field: "main", value: "./dist/index.js" }]);
    expect(unreadable.join("\n")).toContain("the exports value at exports is a number");
    expect(unreadable.join("\n")).toContain("the exports value at exports./weird.0 is null");
    expect(unreadable).toHaveLength(2);
  });
});
