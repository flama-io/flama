import { describe, expect, it } from "vitest";

import { declarationShaped, isDeclarationFile, usageAliasesFor } from "./type-only-package.js";

describe("declaration files", () => {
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

it.each([
  ["@types/express", ["express"]],
  ["@types/scope__name", ["@scope/name"]],
  ["@types/node", []],
  ["@types/", []],
  ["orders-types", []],
])("looks for the imports of %s under %j", (name, names) => {
  expect(usageAliasesFor(name)).toEqual(names);
});
