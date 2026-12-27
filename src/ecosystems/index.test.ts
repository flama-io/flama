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
  });

  it("falls back to the default ecosystem, which reports what it cannot read", () => {
    expect(ecosystemFor().id).toBe("npm");
    expect(ecosystemFor("yarn.lock").id).toBe("npm");
  });
});
