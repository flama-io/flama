/**
 * Unit tests for {@link resolvePackage}: which copy of a package is used, and
 * when the registry is contacted at all.
 *
 * The registry is the loopback fake in `fake-registry.ts`, never npm. Every
 * test that expects "no download" asserts `registry.requests.length === 0`,
 * which is the only way to notice a resolution that quietly stopped looking at
 * the disk.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { integrityOf, makeTarball, startFakeRegistry, type FakeRegistry } from "./fake-registry.js";
import { resolvePackage } from "./package-source.js";
import type { TarballCache } from "./tarball-cache.js";

const registries: FakeRegistry[] = [];
const tempDirs: string[] = [];
const caches: TarballCache[] = [];

afterEach(async () => {
  for (const cache of caches.splice(0)) {
    cache.close();
  }
  for (const registry of registries.splice(0)) {
    await registry.close().catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A fresh directory tree to build host projects in. */
function tempProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "flama-source-"));
  tempDirs.push(dir);
  return dir;
}

/** Writes `version` of `name` into `<project>/<relative>/node_modules`. */
function install(project: string, name: string, version: string, relative = ""): string {
  const packageDir = join(project, relative, "node_modules", ...name.split("/"));
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(
    join(packageDir, "package.json"),
    `${JSON.stringify({ name, version, main: "index.js" }, null, 2)}\n`,
  );
  writeFileSync(join(packageDir, "index.js"), "export function pad() {}\n");
  return packageDir;
}

/** A fresh tarball-cache directory, so no run reads another's cached tarballs. */
function tempCacheDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "flama-source-cache-"));
  tempDirs.push(dir);
  return dir;
}

async function openRegistry(): Promise<FakeRegistry> {
  const registry = await startFakeRegistry();
  registries.push(registry);
  return registry;
}

/** Publishes one version of `name` whose tarball holds a real `package.json`. */
async function publish(registry: FakeRegistry, name: string, version: string): Promise<void> {
  await registry.addVersion(name, {
    version,
    files: {
      "package.json": `{"name":"${name}","version":"${version}","main":"index.js"}`,
      "index.js": "export function pad() {}\n",
    },
  });
}

describe("resolvePackage — the local copy", () => {
  it("uses the installed copy when it declares the asked-for version", async () => {
    const registry = await openRegistry();
    const project = tempProject();
    const installed = install(project, "left-pad", "1.0.0");

    const resolution = await resolvePackage("left-pad", "1.0.0", "target", { cwd: project });

    expect(resolution.packageDir).toBe(installed);
    expect(resolution.origin).toBe("node_modules");
    expect(resolution.tempDir).toBeUndefined();
    expect(registry.requests).toHaveLength(0);
  });

  it("finds the copy in an ancestor node_modules without touching the registry", async () => {
    // A workspace: the run happens in packages/app, the package was hoisted to
    // the repository root. The old code only looked at cwd/node_modules and
    // would have downloaded (or failed under FLAMA_OFFLINE=1) a version
    // that is plainly on disk.
    const registry = await openRegistry();
    const project = tempProject();
    const hoisted = install(project, "left-pad", "1.0.0");
    const subPackage = join(project, "packages", "app");
    mkdirSync(subPackage, { recursive: true });

    const resolution = await resolvePackage("left-pad", "1.0.0", "target", {
      cwd: subPackage,
      registryUrl: registry.url,
    });

    expect(resolution.packageDir).toBe(hoisted);
    expect(resolution.origin).toBe("node_modules");
    expect(registry.requests).toHaveLength(0);
  });

  it("prefers the nearest node_modules over an ancestor's", async () => {
    const registry = await openRegistry();
    const project = tempProject();
    install(project, "left-pad", "1.0.0");
    const nested = install(project, "left-pad", "2.0.0", "packages/app");

    const resolution = await resolvePackage("left-pad", "2.0.0", "target", {
      cwd: join(project, "packages", "app"),
      registryUrl: registry.url,
    });

    expect(resolution.packageDir).toBe(nested);
    expect(registry.requests).toHaveLength(0);
  });

  it("reports a failure instead of accepting another version for the target", async () => {
    const registry = await openRegistry();
    const project = tempProject();
    install(project, "left-pad", "1.0.0");

    await expect(
      resolvePackage("left-pad", "2.0.0", "target", {
        cwd: project,
        offline: true,
        registryUrl: registry.url,
      }),
    ).rejects.toThrow(/the installed copy declares 1\.0\.0/);
    expect(registry.requests).toHaveLength(0);
  });

  it("never downloads when offline mode is on", async () => {
    const registry = await openRegistry();
    const project = tempProject();

    await expect(
      resolvePackage("left-pad", "1.0.0", "target", {
        cwd: project,
        offline: true,
        registryUrl: registry.url,
      }),
    ).rejects.toThrow(/FLAMA_OFFLINE=1/);
    expect(registry.requests).toHaveLength(0);
  });
});

describe("resolvePackage — the registry", () => {
  it("downloads a version that is not installed and leaves a temp directory", async () => {
    const registry = await openRegistry();
    await publish(registry, "left-pad", "2.0.0");
    const project = tempProject();

    const resolution = await resolvePackage("left-pad", "2.0.0", "target", {
      cwd: project,
      registryUrl: registry.url,
      cacheDir: tempCacheDir(),
    });

    expect(resolution.origin).toBe("registry");
    expect(existsSync(join(resolution.packageDir, "package.json"))).toBe(true);
    expect(resolution.tempDir).toBeDefined();
    expect(registry.requestCount("/left-pad/-/")).toBe(1);
  });

  it("fails when the lockfile pins a different integrity hash", async () => {
    const registry = await openRegistry();
    await publish(registry, "left-pad", "2.0.0");
    const project = tempProject();
    writeFileSync(
      join(project, "package-lock.json"),
      `${JSON.stringify({
        lockfileVersion: 3,
        packages: { "node_modules/left-pad": { version: "2.0.0", integrity: "sha512-nope" } },
      })}\n`,
    );

    await expect(
      resolvePackage("left-pad", "2.0.0", "target", {
        cwd: project,
        registryUrl: registry.url,
        cacheDir: tempCacheDir(),
      }),
    ).rejects.toThrow(/integrity/i);
  });

  it.each(["react", "node v24.19"])("reads an archive whose folder is %s", async (folder) => {
    // How DefinitelyTyped publishes every `@types` package.
    const registry = await openRegistry();
    const files = {
      "package.json": '{"name":"typed","version":"2.0.0","types":"index.d.ts"}',
      "lib/deep.d.ts": "",
      "index.d.ts": "export {};\n",
    };
    const bytes = await makeTarball(files, folder);
    await registry.addVersion("typed", {
      version: "2.0.0",
      files,
      integrity: integrityOf(bytes),
      servedBytes: bytes,
    });

    const { packageDir } = await resolvePackage("typed", "2.0.0", "target", {
      cwd: tempProject(),
      registryUrl: registry.url,
      cacheDir: tempCacheDir(),
    });

    expect(existsSync(join(packageDir, "package.json"))).toBe(true);
  });

  it("accepts a download that matches the lockfile's pinned hash", async () => {
    const registry = await openRegistry();
    const project = tempProject();
    const files: Record<string, string> = {
      "package.json": `{"name":"left-pad","version":"2.0.0","main":"index.js"}`,
      "index.js": "export function pad() {}\n",
    };
    const bytes = await makeTarball(files);
    await registry.addVersion("left-pad", {
      version: "2.0.0",
      files,
      integrity: integrityOf(bytes),
      // Serve exactly the bytes that were hashed: a gzip archive carries a
      // timestamp, so building it twice yields different bytes.
      servedBytes: bytes,
    });
    writeFileSync(
      join(project, "package-lock.json"),
      `${JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "node_modules/left-pad": { version: "2.0.0", integrity: integrityOf(bytes) },
        },
      })}\n`,
    );

    const resolution = await resolvePackage("left-pad", "2.0.0", "target", {
      cwd: project,
      registryUrl: registry.url,
      cacheDir: tempCacheDir(),
    });

    expect(resolution.origin).toBe("registry");
    expect(existsSync(join(resolution.packageDir, "package.json"))).toBe(true);
  });
});
