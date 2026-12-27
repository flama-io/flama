import { describe, expect, it } from "vitest";

import { checkScriptsOf } from "./project-scripts.js";

describe("checkScriptsOf", () => {
  it("takes the lint and type-check scripts that both sides define", () => {
    const base = { lint: "eslint .", typecheck: "tsc --noEmit", test: "vitest run", deploy: "x" };
    expect(checkScriptsOf(base, { ...base, "check-types": "tsc" })).toEqual(["lint", "typecheck"]);
  });

  it("leaves out scripts that are empty, not text, or keep watching", () => {
    const scripts = { lint: "  ", eslint: 3, tsc: "tsc -w", typecheck: "tsc --watch --noEmit" };
    expect(checkScriptsOf(scripts, scripts)).toEqual([]);
  });

  it("keeps a script that turns watching off", () => {
    const scripts = { typecheck: "tsc --watch=false" };
    expect(checkScriptsOf(scripts, scripts)).toEqual(["typecheck"]);
  });
});
