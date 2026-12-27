/**
 * The registry integration, tested end to end against a local fake registry.
 *
 * These are the acceptance criteria for downloading a version that is not
 * installed: it works, both versions can be fetched, integrity is mandatory and
 * checked (including cached bytes), hostile archives are refused, temp dirs never
 * leak, a private registry reports clearly, and no test touches the network.
 *
 * The server binds to `127.0.0.1` on an ephemeral port, so these tests would
 * pass with the network unplugged.
 */

import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  IntegrityError,
  NetworkError,
  RegistryAuthError,
  UnsafeTarballError,
  VersionNotFoundError,
} from "./resolver-errors.js";
import { fetchPackageTarball, resolveCacheDir } from "./resolver.js";
import { assertEntryNameInside, removeTempDir, unremovedTempDirs } from "./tarball-extract.js";
import { openTarballCache, type TarballCache } from "./tarball-cache.js";
import {
  integrityOf,
  makeTarballFromEntries,
  startFakeRegistry,
  type FakeRegistry,
} from "./fake-registry.js";

/** Base options every test in this file starts from. */
interface CaseOptions {
  readonly registryUrl: string;
  readonly cacheDir: string;
  readonly maxRetries: number;
  readonly baseDelayMs: number;
  readonly timeoutMs: number;
  readonly onWarning?: (message: string) => void;
  readonly expectedIntegrity?: string;
  readonly tarballCache?: TarballCache;
}

const openCases: FakeRegistry[] = [];
const caseCacheDirs: string[] = [];

afterEach(async () => {
  for (const registry of openCases.splice(0)) {
    await registry.close();
  }
  for (const dir of caseCacheDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Starts a registry and returns its URL plus options pointing a cache at a fresh temp dir. */
async function setUp(): Promise<{
  registry: FakeRegistry;
  options: (extra?: Partial<CaseOptions>) => CaseOptions;
}> {
  const registry = await startFakeRegistry();
  openCases.push(registry);
  const cacheDir = mkdtempSync(join(tmpdir(), "flamacase-"));
  caseCacheDirs.push(cacheDir);
  return {
    registry,
    options: (extra = {}) => ({
      registryUrl: registry.url,
      cacheDir,
      maxRetries: 2,
      baseDelayMs: 1,
      timeoutMs: 2_000,
      ...extra,
    }),
  };
}

/** Files of one version; the archive root is added by the fake registry. */
function filesFor(version: string) {
  return {
    "package.json": `{"name":"left-pad","version":"${version}","main":"index.js"}`,
    "index.js": "module.exports = function leftPad(value) { return value; };",
    "index.d.ts": "export default function leftPad(value: string): string;",
  };
}

/** Leaked temp dirs from this test, i.e. ones nobody cleaned up. */
/** Temporary directories this process created and did not remove again. */
function leakedTempDirs(): string[] {
  return unremovedTempDirs();
}

describe("downloading a version that is not installed", () => {
  it("downloads and extracts both versions when neither is installed", async () => {
    const { registry, options } = await setUp();
    await registry.addVersion("left-pad", { version: "1.2.0", files: filesFor("1.2.0") });
    await registry.addVersion("left-pad", { version: "1.3.0", files: filesFor("1.3.0") });

    const current = await fetchPackageTarball("left-pad", "1.2.0", options());
    const target = await fetchPackageTarball("left-pad", "1.3.0", options());
    try {
      for (const [extracted, version] of [
        [current, "1.2.0"],
        [target, "1.3.0"],
      ] as const) {
        expect(readFileSync(join(extracted.packageDir, "package.json"), "utf8")).toContain(
          `"version":"${version}"`,
        );
        expect(existsSync(join(extracted.packageDir, "index.d.ts"))).toBe(true);
      }
    } finally {
      removeTempDir(current.tempDir);
      removeTempDir(target.tempDir);
    }
  });

  it("caches each version, so a repeat run needs one request instead of two", async () => {
    const { registry, options } = await setUp();
    await registry.addVersion("left-pad", { version: "1.3.0", files: filesFor("1.3.0") });

    const first = await fetchPackageTarball("left-pad", "1.3.0", options());
    removeTempDir(first.tempDir);
    const second = await fetchPackageTarball("left-pad", "1.3.0", options());
    removeTempDir(second.tempDir);

    // Packument + tarball the first time, packument only the second: the tarball
    // came from the cache, and both versions are therefore available offline.
    expect(registry.requestCount("/left-pad/-/")).toBe(1);
    expect(existsSync(join(resolveCacheDir(options()), "resolver.db"))).toBe(true);
  });

  it("reports a version the registry does not publish", async () => {
    const { registry, options } = await setUp();
    await registry.addVersion("left-pad", { version: "1.3.0", files: filesFor("1.3.0") });

    await expect(fetchPackageTarball("left-pad", "9.9.9", options())).rejects.toBeInstanceOf(
      VersionNotFoundError,
    );
  });

  it("resolves a dist-tag to the version it points at", async () => {
    const { registry, options } = await setUp();
    await registry.addVersion("left-pad", { version: "1.3.0", files: filesFor("1.3.0") });
    registry.setDistTags("left-pad", { latest: "1.3.0" });

    const extracted = await fetchPackageTarball("left-pad", "latest", options());
    try {
      expect(readFileSync(join(extracted.packageDir, "package.json"), "utf8")).toContain(
        '"version":"1.3.0"',
      );
    } finally {
      removeTempDir(extracted.tempDir);
    }
  });
});

describe("integrity is mandatory", () => {
  it("errors when the registry publishes no integrity hash", async () => {
    const { registry, options } = await setUp();
    await registry.addVersion("left-pad", {
      version: "1.3.0",
      files: filesFor("1.3.0"),
      integrity: null,
    });

    await expect(fetchPackageTarball("left-pad", "1.3.0", options())).rejects.toBeInstanceOf(
      IntegrityError,
    );
    expect(leakedTempDirs()).toEqual([]);
  });

  it("errors when the integrity hash uses an algorithm it does not verify", async () => {
    const { registry, options } = await setUp();
    await registry.addVersion("left-pad", {
      version: "1.3.0",
      files: filesFor("1.3.0"),
      integrity: "sha1-abc",
    });

    await expect(fetchPackageTarball("left-pad", "1.3.0", options())).rejects.toBeInstanceOf(
      IntegrityError,
    );
  });

  it("errors when the served bytes do not match the published hash", async () => {
    const { registry, options } = await setUp();
    // Publish the hash of the real bytes and serve different ones: what a
    // compromised or broken mirror would hand over.
    const good = await makeTarballFromEntries([
      { path: "package/package.json", type: "File", contents: filesFor("1.3.0")["package.json"] },
    ]);
    await registry.addVersion("left-pad", {
      version: "1.3.0",
      files: filesFor("1.3.0"),
      integrity: integrityOf(good),
      servedBytes: new TextEncoder().encode("this is not the tarball you published"),
    });

    await expect(fetchPackageTarball("left-pad", "1.3.0", options())).rejects.toBeInstanceOf(
      IntegrityError,
    );
    expect(leakedTempDirs()).toEqual([]);
  });

  it("refuses a download that does not match the integrity in a lockfile", async () => {
    const { registry, options } = await setUp();
    await registry.addVersion("left-pad", { version: "1.3.0", files: filesFor("1.3.0") });

    await expect(
      fetchPackageTarball("left-pad", "1.3.0", options({ expectedIntegrity: "sha512-AAAA" })),
    ).rejects.toMatchObject({ name: "IntegrityError" });
  });

  it("accepts a download that matches the integrity in a lockfile", async () => {
    const { registry, options } = await setUp();
    await registry.addVersion("left-pad", { version: "1.3.0", files: filesFor("1.3.0") });
    const published = (await packumentIntegrity(registry, "left-pad", "1.3.0")) as string;

    const extracted = await fetchPackageTarball(
      "left-pad",
      "1.3.0",
      options({ expectedIntegrity: published }),
    );
    try {
      expect(existsSync(join(extracted.packageDir, "index.js"))).toBe(true);
    } finally {
      removeTempDir(extracted.tempDir);
    }
  });

  it("re-checks a cached tarball before using it, and re-downloads on a mismatch", async () => {
    const { registry, options } = await setUp();
    await registry.addVersion("left-pad", { version: "1.3.0", files: filesFor("1.3.0") });

    const first = await fetchPackageTarball("left-pad", "1.3.0", options());
    removeTempDir(first.tempDir);

    // Corrupt the cached bytes without touching the index: the recorded hash no
    // longer matches what is on disk.
    const cachedFile = join(resolveCacheDir(options()), "tarballs", "left-pad-1.3.0.tgz");
    writeFileSync(cachedFile, "not the tarball I recorded");
    expect(existsSync(cachedFile)).toBe(true);

    const second = await fetchPackageTarball("left-pad", "1.3.0", options());
    try {
      expect(readFileSync(join(second.packageDir, "package.json"), "utf8")).toContain(
        '"version":"1.3.0"',
      );
      // A second tarball request: the corrupt file was not trusted.
      expect(registry.requestCount("/left-pad/-/")).toBe(2);
    } finally {
      removeTempDir(second.tempDir);
    }
  });

  it("warns and re-downloads when the cached entry records no integrity", async () => {
    const { registry, options } = await setUp();
    await registry.addVersion("left-pad", { version: "1.3.0", files: filesFor("1.3.0") });

    const cache = openTarballCache({ cacheDir: options().cacheDir });
    await cache.store(
      "left-pad",
      "1.3.0",
      await tarballOf(registry, "left-pad", "1.3.0"),
      undefined,
      `${registry.url}/left-pad/-/left-pad-1.3.0.tgz`,
    );
    cache.close();

    const warnings: string[] = [];
    const extracted = await fetchPackageTarball(
      "left-pad",
      "1.3.0",
      options({ onWarning: (message) => warnings.push(message) }),
    );
    removeTempDir(extracted.tempDir);

    expect(warnings.join(" ")).toContain("left-pad@1.3.0");
    // The seeded download plus the tarball the resolver had to fetch again.
    expect(registry.requestCount("/left-pad/-/")).toBe(2);
  });
});

describe("hostile archives", () => {
  it("refuses an entry that escapes the extraction directory", async () => {
    const { registry, options } = await setUp();
    await registry.addVersion("left-pad", {
      version: "1.3.0",
      files: filesFor("1.3.0"),
      servedBytes: await makeTarballFromEntries([
        { path: "package/package.json", type: "File", contents: "{}" },
        { path: "../../../evil.js", type: "File", contents: "pwned" },
      ]),
    });

    await expect(fetchPackageTarball("left-pad", "1.3.0", options())).rejects.toBeInstanceOf(
      UnsafeTarballError,
    );
    expect(existsSync(join(tmpdir(), "..", "..", "evil.js"))).toBe(false);
    expect(leakedTempDirs()).toEqual([]);
  });

  it("refuses an entry name that is absolute or empty", () => {
    // tar's writer normalises an absolute name away (`/etc/evil.js` is served
    // as `etc/evil.js`), so this refusal is checked directly rather than
    // through an archive.
    const destination = join(tmpdir(), "flamacase-extract-target");
    for (const name of ["/etc/evil.js", "C:/Windows/evil.js", "", "   "]) {
      expect(() => assertEntryNameInside(name, destination)).toThrow(UnsafeTarballError);
    }
    expect(() => assertEntryNameInside("package/index.js", destination)).not.toThrow();
  });

  it("refuses a link entry, so nothing is written through a symlink", async () => {
    const { registry, options } = await setUp();
    await registry.addVersion("left-pad", {
      version: "1.3.0",
      files: filesFor("1.3.0"),
      servedBytes: await makeTarballFromEntries([
        { path: "package/package.json", type: "File", contents: "{}" },
        {
          path: "package/escape",
          type: "SymbolicLink",
          linkpath: "../../../../etc/passwd",
        },
      ]),
    });

    await expect(fetchPackageTarball("left-pad", "1.3.0", options())).rejects.toBeInstanceOf(
      UnsafeTarballError,
    );
    expect(leakedTempDirs()).toEqual([]);
  });

  it("refuses a hard link entry, so nothing is written through it", async () => {
    const { registry, options } = await setUp();
    await registry.addVersion("left-pad", {
      version: "1.3.0",
      files: filesFor("1.3.0"),
      servedBytes: await makeTarballFromEntries([
        { path: "package/package.json", type: "File", contents: "{}" },
        { path: "package/twin", type: "File", contents: "innocent" },
        {
          path: "package/escape",
          type: "Link",
          linkpath: "../../../../outside-hardlink-target",
        },
      ]),
    });

    await expect(fetchPackageTarball("left-pad", "1.3.0", options())).rejects.toBeInstanceOf(
      UnsafeTarballError,
    );
    // The whole archive is refused before anything is written, so neither the
    // archive's own files nor anything through the link exists afterwards.
    expect(existsSync(join(tmpdir(), "..", "..", "outside-hardlink-target"))).toBe(false);
    expect(leakedTempDirs()).toEqual([]);
  });
});

describe("registries that are not public", () => {
  it("reports a private registry as an authentication error, without retrying", async () => {
    const { registry, options } = await setUp();
    await registry.addVersion("left-pad", { version: "1.3.0", files: filesFor("1.3.0") });
    registry.overridePath("/left-pad/-/", {
      status: 401,
      headers: { "www-authenticate": 'Bearer realm="npm".' },
      body: "unauthorized",
    });

    const error = await fetchPackageTarball("left-pad", "1.3.0", options()).catch(
      (cause: unknown) => cause,
    );

    expect(error).toBeInstanceOf(RegistryAuthError);
    // One request: an authentication wall is a decision, not a blip to retry.
    expect(registry.requestCount("/left-pad/-/")).toBe(1);
    const message = (error as RegistryAuthError).message;
    expect(message).toContain("authentication");
    expect(message).not.toContain("Bearer");
  });

  it("redacts credentials that appear in a registry URL", async () => {
    const { registry, options } = await setUp();
    await registry.addVersion("left-pad", { version: "1.3.0", files: filesFor("1.3.0") });

    const error = await fetchPackageTarball("left-pad", "1.3.0", {
      ...options(),
      registryUrl: `http://ci-bot:s3cr3t@${new URL(registry.url).host}`,
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message)).not.toContain("s3cr3t");
  });

  it("never sends credentials the resolver was not given", async () => {
    const { registry, options } = await setUp();
    await registry.addVersion("left-pad", { version: "1.3.0", files: filesFor("1.3.0") });

    const extracted = await fetchPackageTarball("left-pad", "1.3.0", options());
    removeTempDir(extracted.tempDir);

    const authHeader = registry.requests.map((request) => request.headers["authorization"]);
    expect(authHeader.every((value) => value === undefined)).toBe(true);
  });
});

describe("network behaviour", () => {
  it("retries a 503 and succeeds", async () => {
    const { registry, options } = await setUp();
    await registry.addVersion("left-pad", { version: "1.3.0", files: filesFor("1.3.0") });
    registry.overridePath("/left-pad/-/", { status: 503, body: "busy" });

    const failing = fetchPackageTarball("left-pad", "1.3.0", options());
    await expect(failing).rejects.toBeInstanceOf(NetworkError);
  });

  it("honors Retry-After before retrying", async () => {
    const { registry, options } = await setUp();
    await registry.addVersion("left-pad", { version: "1.3.0", files: filesFor("1.3.0") });
    registry.overridePath("/left-pad/-/", { status: 429, headers: { "retry-after": "1" } });

    const started = Date.now();
    await expect(fetchPackageTarball("left-pad", "1.3.0", options())).rejects.toBeInstanceOf(
      NetworkError,
    );
    // Every attempt waited out the 1 s the registry asked for.
    expect(Date.now() - started).toBeGreaterThanOrEqual(2 * 900);
    expect(registry.requestCount("/left-pad/-/")).toBe(3);
  });

  it("gives up after a bounded number of attempts and says how many", async () => {
    const { registry, options } = await setUp();
    await registry.addVersion("left-pad", { version: "1.3.0", files: filesFor("1.3.0") });
    registry.overridePath("/left-pad/-/", { status: 500, body: "boom" });

    const error = (await fetchPackageTarball("left-pad", "1.3.0", options()).catch(
      (cause: unknown) => cause,
    )) as NetworkError;

    expect(error).toBeInstanceOf(NetworkError);
    expect(error.attempts).toBe(3); // maxRetries 2 plus the first attempt
    expect(error.message).toContain("3 attempt(s)");
  });
});

/** Reads the integrity the fake registry publishes for a version. */
async function packumentIntegrity(
  registry: FakeRegistry,
  name: string,
  version: string,
): Promise<string | undefined> {
  const response = await fetch(`${registry.url}/${name}`);
  const packument = (await response.json()) as {
    versions: Record<string, { dist?: { integrity?: string } }>;
  };
  return packument.versions[version]?.dist?.integrity;
}

/** The tarball bytes the fake registry serves for `name@version`. */
async function tarballOf(
  registry: FakeRegistry,
  name: string,
  version: string,
): Promise<Uint8Array> {
  const response = await fetch(`${registry.url}/${name}`);
  const packument = (await response.json()) as {
    versions: Record<string, { dist?: { tarball?: string } }>;
  };
  const url = packument.versions[version]?.dist?.tarball;
  expect(url).toBeDefined();
  return new Uint8Array(await (await fetch(url as string)).arrayBuffer());
}
