import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { defaultEcosystem, ECOSYSTEMS, ecosystemFor } from "./index.js";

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
    expect(ECOSYSTEMS.map((ecosystem) => ecosystem.id)).toEqual(["npm", "pnpm", "python"]);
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

describe("the repository's own ecosystem", () => {
  let repo = "";

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "flama-ecosystem-"));
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it("reads a pnpm-lock.yaml as pnpm", () => {
    writeFileSync(join(repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    expect(defaultEcosystem(repo).id).toBe("pnpm");
  });

  it("reads a package-lock.json as npm", () => {
    writeFileSync(join(repo, "package-lock.json"), '{"lockfileVersion": 3}');
    expect(defaultEcosystem(repo).id).toBe("npm");
  });

  it("falls back to npm when the repository holds no lockfile at all", () => {
    expect(defaultEcosystem(repo).id).toBe("npm");
  });

  it("takes npm when a checkout holds both, which is the registry's order", () => {
    writeFileSync(join(repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    writeFileSync(join(repo, "package-lock.json"), '{"lockfileVersion": 3}');
    expect(defaultEcosystem(repo).id).toBe("npm");
    // ...and `--lockfile` is how the other one is reached, which is the rule
    // `docs/cli.md` states.
    expect(ecosystemFor("pnpm-lock.yaml", repo).id).toBe("pnpm");
    expect(ecosystemFor("package-lock.json", repo).id).toBe("npm");
  });

  it("reads the repository when no lockfile is named", () => {
    writeFileSync(join(repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    expect(ecosystemFor(undefined, repo).id).toBe("pnpm");
    expect(ecosystemFor(undefined, join(repo, "missing")).id).toBe("npm");
  });
});
