import { describe, expect, it } from "vitest";

import { ECOSYSTEMS, ecosystemFor } from "./index.js";

describe("the ecosystem registry", () => {
  it("gives every ecosystem its own id", () => {
    const ids = ECOSYSTEMS.map((ecosystem) => ecosystem.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("never lets two ecosystems claim the same lockfile", () => {
    const lockfiles = ECOSYSTEMS.flatMap((ecosystem) => ecosystem.lockfiles);
    expect(new Set(lockfiles).size).toBe(lockfiles.length);
  });

  it("recognises a lockfile by its name, wherever it is in the repository", () => {
    expect(ecosystemFor("package-lock.json").id).toBe("npm");
    expect(ecosystemFor("services/api/package-lock.json").id).toBe("npm");
    expect(ecosystemFor("uv.lock").id).toBe("python");
    expect(ecosystemFor("packages/api/uv.lock").id).toBe("python");
  });

  it("knows what it can read for each ecosystem it supports", () => {
    expect(ECOSYSTEMS.map((ecosystem) => ecosystem.id)).toEqual(["npm", "python"]);
    for (const ecosystem of ECOSYSTEMS) {
      expect(ecosystem.lockfiles.length, ecosystem.id).toBeGreaterThan(0);
      expect(typeof ecosystem.detectChanges, ecosystem.id).toBe("function");
      expect(typeof ecosystem.runChecks, ecosystem.id).toBe("function");
    }
  });

  it("falls back to the default ecosystem, which reports what it cannot read", () => {
    expect(ecosystemFor().id).toBe("npm");
    expect(ecosystemFor("yarn.lock").id).toBe("npm");
    expect(ecosystemFor("requirements.txt").id).toBe("npm");
  });
});
