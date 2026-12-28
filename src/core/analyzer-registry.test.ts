/**
 * End-to-end tests for the analyzer's registry path.
 *
 * `verifyUpgrade` is the command the user runs; these tests prove that it can
 * verify a version that is not installed, without `node_modules` and without
 * the network: every package arrives from a fake registry on `127.0.0.1`, so
 * the whole suite passes with the network unplugged.
 *
 * The acceptance criteria covered here:
 * - a target version that is not installed is downloaded and compared;
 * - both sides can be downloaded, so `node_modules` is not needed at all;
 * - missing integrity data is an error, never a skipped check;
 * - cached tarballs are re-checked before use;
 * - a lockfile integrity hash is honoured, and a mismatch fails;
 * - archive entries cannot escape the extraction directory;
 * - temporary directories are always removed;
 * - a private or unreachable registry reports `inconclusive`, not a verdict.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { openDatabase } from "../storage/database.js";
import type { Database } from "../storage/database.js";
import type { VerificationResult } from "../types.js";
import { verifyUpgrade, type VerifyOptions } from "./analyzer.js";
import { openTarballCache, type TarballCache } from "./tarball-cache.js";
import { unremovedTempDirs } from "./tarball-extract.js";
import {
  integrityOf,
  makeTarball,
  makeTarballFromEntries,
  startFakeRegistry,
  type FakeRegistry,
} from "./fake-registry.js";

const openRegistries: FakeRegistry[] = [];
const cacheDirs: string[] = [];
const caches: TarballCache[] = [];
let db: Database;

beforeEach(() => {
  db = openDatabase(":memory:");
});

afterEach(async () => {
  for (const cache of caches.splice(0)) {
    cache.close();
  }
  for (const registry of openRegistries.splice(0)) {
    await registry.close().catch(() => undefined);
  }
  for (const dir of cacheDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  db.close();
});

/** A registry, a tarball cache in a private directory, and analyzer options. */
async function setUp(): Promise<{
  registry: FakeRegistry;
  options: (extra?: Partial<VerifyOptions>) => VerifyOptions;
}> {
  const registry = await startFakeRegistry();
  openRegistries.push(registry);
  const cacheDir = mkdtempSync(join(tmpdir(), "flama-verify-cache-"));
  cacheDirs.push(cacheDir);
  const project = mkdtempSync(join(tmpdir(), "flama-verify-host-"));
  cacheDirs.push(project);
  writeFileSync(
    join(project, "package.json"),
    `${JSON.stringify({ name: "host", version: "1.0.0" }, null, 2)}\n`,
  );

  return {
    registry,
    options: (extra = {}) => {
      const base: VerifyOptions = {
        db,
        cwd: project,
        registryUrl: registry.url,
        cacheDir,
        // Fail fast instead of waiting out retry backoff on the loopback server.
        maxRetries: 1,
        baseDelayMs: 1,
        timeoutMs: 2_000,
      };
      return { ...base, ...extra };
    },
  };
}

/** Two versions of `left-pad`: 2.0.0 drops `trim`, which breaks callers. */
async function addVersionPair(registry: FakeRegistry): Promise<void> {
  await registry.addVersion("left-pad", {
    version: "1.0.0",
    files: filesFor("1.0.0"),
  });
  await registry.addVersion("left-pad", {
    version: "2.0.0",
    files: filesFor("2.0.0"),
  });
}

/** Files of one version; the `package/` root is added by the fake registry. */
function filesFor(version: string): Record<string, string> {
  // 2.0.0 (and 1.3.0) drop `trim`, so the comparison between 1.0.0 and 2.0.0
  // finds a removed export and the comparison with 1.3.0 finds none.
  const declarations =
    version === "2.0.0"
      ? "export declare function pad(value: string): string;\n"
      : "export declare function pad(value: string): string;\nexport declare function trim(value: string): string;\n";
  return {
    "package.json": `{"name":"left-pad","version":"${version}","main":"index.js","types":"index.d.ts"}`,
    "index.js": "export function pad(value) { return value; }\n",
    "index.d.ts": declarations,
  };
}

/** Names of the symbols that broke, whatever the shape of the change. */
function brokenSymbols(result: VerificationResult): string[] {
  return result.breakingChanges.map((change) =>
    change.category === "renamed" ? change.previousName : change.symbol,
  );
}

/** Writes a `package-lock.json` pinning `integrity` for `name` at `version`. */
function writeLockfile(project: string, name: string, version: string, integrity: string): void {
  writeFileSync(
    join(project, "package-lock.json"),
    `${JSON.stringify(
      {
        name: "host",
        lockfileVersion: 3,
        packages: {
          [`node_modules/${name}`]: { version, integrity },
        },
      },
      null,
      2,
    )}\n`,
  );
}

/** Installs `filesFor(version)` into the host project's `node_modules`. */
function install(project: string, version: string): void {
  const installed = join(project, "node_modules", "left-pad");
  mkdirSync(installed, { recursive: true });
  writeFileSync(join(installed, "package.json"), filesFor(version)["package.json"] as string);
  writeFileSync(join(installed, "index.js"), filesFor(version)["index.js"] as string);
  writeFileSync(join(installed, "index.d.ts"), filesFor(version)["index.d.ts"] as string);
}

/** The directory Flama reads `node_modules` and the lockfile from. */
function projectOf(options: VerifyOptions): string {
  expect(options.cwd).toBeDefined();
  return options.cwd as string;
}

describe("verifyUpgrade — versions that are not installed", () => {
  it("downloads both versions when neither is installed and compares them", async () => {
    const { registry, options } = await setUp();
    await addVersionPair(registry);

    const result = await verifyUpgrade("left-pad", "1.0.0", "2.0.0", options());

    expect(result.verdict.outcome).toBe("unsafe");
    expect(brokenSymbols(result)).toContain("trim");
    // Neither version was installed: both had to come from the registry.
    expect(registry.requestCount("/left-pad/-/")).toBe(2);
  });

  it("downloads only the target when the current version is installed", async () => {
    const { registry, options } = await setUp();
    await addVersionPair(registry);
    install(projectOf(options()), "1.0.0");

    const result = await verifyUpgrade("left-pad", "1.0.0", "2.0.0", options());

    expect(result.verdict.outcome).toBe("unsafe");
    expect(brokenSymbols(result)).toContain("trim");
    // The installed copy was used as-is; only 2.0.0 was fetched.
    expect(registry.requestCount("/left-pad/-/")).toBe(1);
  });

  it("never substitutes a local copy of a different version for the target", async () => {
    const { registry, options } = await setUp();
    await addVersionPair(registry);
    // 1.0.0 is installed but the run asks about 1.3.0, which is published with
    // an identical API: comparing the installed copy would silently pass.
    install(projectOf(options()), "1.0.0");
    await registry.addVersion("left-pad", { version: "1.3.0", files: filesFor("1.3.0") });

    const result = await verifyUpgrade("left-pad", "1.0.0", "1.3.0", options());

    expect(result.verdict.outcome).toBe("safe");
    expect(registry.requestCount("/left-pad/-/")).toBe(1);
  });

  it("refuses to compare when the registry publishes no integrity hash", async () => {
    const { registry, options } = await setUp();
    await addVersionPair(registry);
    // Republish 2.0.0 without a hash: an unchecked download is not a pass.
    await registry.addVersion("left-pad", {
      version: "2.0.0",
      files: filesFor("2.0.0"),
      integrity: null,
    });

    const result = await verifyUpgrade("left-pad", "1.0.0", "2.0.0", options());

    expect(result.verdict.outcome).toBe("error");
    expect(result.verdict.outcome === "error" && result.verdict.message).toMatch(/integrity/i);
    expect(result.breakingChanges).toEqual([]);
  });
});

describe("verifyUpgrade — integrity", () => {
  it("honours a lockfile hash that matches the download", async () => {
    const { registry, options } = await setUp();
    await addVersionPair(registry);
    const options1 = options();
    const bytes = await makeTarball(filesFor("2.0.0"));
    writeLockfile(projectOf(options1), "left-pad", "2.0.0", integrityOf(bytes));

    const result = await verifyUpgrade("left-pad", "1.0.0", "2.0.0", options1);

    expect(result.verdict.outcome).toBe("unsafe");
  });

  it("fails when the download does not match the lockfile hash", async () => {
    const { registry, options } = await setUp();
    await addVersionPair(registry);
    const options1 = options();
    const other = await makeTarball(filesFor("1.0.0"));
    // The lockfile pins bytes that are not what the registry serves for 2.0.0.
    writeLockfile(projectOf(options1), "left-pad", "2.0.0", integrityOf(other));

    const result = await verifyUpgrade("left-pad", "1.0.0", "2.0.0", options1);

    expect(result.verdict.outcome).toBe("error");
    expect(result.verdict.outcome === "error" && result.verdict.message).toMatch(/integrity/i);
    expect(result.breakingChanges).toEqual([]);
  });

  it("re-checks a cached tarball before using it", async () => {
    const { registry, options } = await setUp();
    await addVersionPair(registry);
    const options1 = options();
    const cacheDir = options1.cacheDir as string;
    const cache = openTarballCache({ cacheDir });
    caches.push(cache);

    // Poison the cache: the entry claims to be 2.0.0 but holds different bytes.
    const honest = await makeTarball(filesFor("2.0.0"));
    const other = await makeTarball(filesFor("1.0.0"));
    cache.store("left-pad", "2.0.0", other, integrityOf(honest), "http://127.0.0.1/lie.tgz");

    const result = await verifyUpgrade("left-pad", "1.0.0", "2.0.0", {
      ...options1,
      tarballCache: cache,
    });

    // The cached bytes were rejected on re-check and the honest ones fetched
    // over them, so the cache now holds the bytes the registry published.
    expect(result.verdict.outcome).toBe("unsafe");
    expect(cache.get("left-pad", "2.0.0")?.integrity).toBe(integrityOf(honest));
  });
});

describe("verifyUpgrade — hostile archives", () => {
  it("refuses an archive whose entry escapes the extraction directory", async () => {
    const { registry, options } = await setUp();
    await registry.addVersion("left-pad", { version: "1.0.0", files: filesFor("1.0.0") });
    const host = mkdtempSync(join(tmpdir(), "flama-hostile-"));
    cacheDirs.push(host);

    const bytes = await makeTarballFromEntries([
      {
        path: "package/package.json",
        type: "File",
        contents: filesFor("2.0.0")["package.json"] ?? "",
      },
      { path: "../escaped.txt", type: "File", contents: "escaped\n" },
    ]);
    await registry.addVersion("left-pad", {
      version: "2.0.0",
      files: filesFor("2.0.0"),
      servedBytes: bytes,
      // Signed with the right hash, so the archive itself is the problem.
      integrity: integrityOf(bytes),
    });

    const result = await verifyUpgrade("left-pad", "1.0.0", "2.0.0", options());

    expect(result.verdict.outcome).toBe("error");
    expect(result.verdict.outcome === "error" && result.verdict.message).toMatch(
      /escape|unsafe|outside/i,
    );
    expect(existsSync(join(host, "escaped.txt"))).toBe(false);
    expect(existsSync(join(projectOf(options()), "..", "escaped.txt"))).toBe(false);
  });
});

describe("verifyUpgrade — registries that cannot be reached", () => {
  it("reports a private registry as inconclusive, not as an error or a pass", async () => {
    const { registry, options } = await setUp();
    await addVersionPair(registry);
    registry.overridePath("/left-pad", { status: 401, body: "restricted" });

    const result = await verifyUpgrade("left-pad", "1.0.0", "2.0.0", options());

    expect(result.verdict.outcome).toBe("inconclusive");
    expect(result.verdict.outcome === "inconclusive" && result.verdict.reasons).toContainEqual({
      kind: "registry-auth",
      registry: registry.url,
    });
    expect(result.breakingChanges).toEqual([]);
  });

  it("reports an unreachable registry as inconclusive", async () => {
    const { registry, options } = await setUp();
    await addVersionPair(registry);
    // A port nothing listens on any more: the request fails before any answer.
    await registry.close().catch(() => undefined);
    const deadUrl = registry.url;

    const result = await verifyUpgrade("left-pad", "1.0.0", "2.0.0", {
      ...options(),
      registryUrl: deadUrl,
    });

    expect(result.verdict.outcome).toBe("inconclusive");
    expect(
      result.verdict.outcome === "inconclusive" &&
        result.verdict.reasons.some((reason) => reason.kind === "registry-unreachable"),
    ).toBe(true);
    expect(result.breakingChanges).toEqual([]);
  });
});

describe("verifyUpgrade — downloads that outgrow their limits", () => {
  it("reports an endless packument as inconclusive at the size cap", async () => {
    const { registry, options } = await setUp();
    await addVersionPair(registry);
    // A registry that keeps sending: the byte cap stops the read, not patience.
    registry.streamPath("/left-pad", "endless");

    const result = await verifyUpgrade(
      "left-pad",
      "1.0.0",
      "2.0.0",
      options({
        maxDownloadBytes: 128 * 1024,
        downloadDeadlineMs: 60_000,
      }),
    );

    expect(result.verdict.outcome).toBe("inconclusive");
    expect(
      result.verdict.outcome === "inconclusive" &&
        result.verdict.reasons.some(
          (reason) =>
            reason.kind === "download-size-cap" &&
            reason.packageName === "left-pad" &&
            reason.maxBytes === 128 * 1024,
        ),
    ).toBe(true);
    expect(result.breakingChanges).toEqual([]);
  });

  it("names the half of the download that grew and the cap in MB", async () => {
    const { registry, options } = await setUp();
    await addVersionPair(registry);
    registry.streamPath("/left-pad", "endless");

    const result = await verifyUpgrade(
      "left-pad",
      "1.0.0",
      "2.0.0",
      options({ maxDownloadBytes: 128 * 1024, downloadDeadlineMs: 60_000 }),
    );

    // "the 131072 byte download cap" says nothing a user can act on; which half
    // overflowed and how big the cap is in MB does.
    const message = result.verdict.outcome === "inconclusive" ? result.verdict.message : "";
    expect(message).toContain("registry record of left-pad");
    // Sizes are shown in a unit a reader can judge, never in raw bytes: with the
    // default cap this reads "256.0 MB download cap".
    expect(message).toContain("128.0 KB download cap");
    expect(message).not.toContain(String(128 * 1024));
  });

  it("reports a very slow download as inconclusive at the deadline", async () => {
    const { registry, options } = await setUp();
    await addVersionPair(registry);
    // A slow trickle: every individual read succeeds, so only the overall
    // budget can stop it.
    registry.streamPath("/left-pad", "slow");

    const result = await verifyUpgrade(
      "left-pad",
      "1.0.0",
      "2.0.0",
      options({
        downloadDeadlineMs: 600,
      }),
    );

    expect(result.verdict.outcome).toBe("inconclusive");
    expect(
      result.verdict.outcome === "inconclusive" &&
        result.verdict.reasons.some(
          (reason) =>
            reason.kind === "download-deadline" &&
            reason.packageName === "left-pad" &&
            reason.limitMs === 600,
        ),
    ).toBe(true);
    expect(result.breakingChanges).toEqual([]);
  });

  it("reports an oversized archive as inconclusive at the size cap", async () => {
    const { registry, options } = await setUp();
    await addVersionPair(registry);
    // The packument is fine; only the tarball stream is endless, so this is the
    // archive download that runs into the cap.
    registry.streamPath("/left-pad/-/", "endless");

    const result = await verifyUpgrade(
      "left-pad",
      "1.0.0",
      "2.0.0",
      options({
        maxDownloadBytes: 64 * 1024,
        downloadDeadlineMs: 60_000,
      }),
    );

    expect(result.verdict.outcome).toBe("inconclusive");
    expect(
      result.verdict.outcome === "inconclusive" &&
        result.verdict.reasons.some(
          (reason) => reason.kind === "download-size-cap" && reason.maxBytes === 64 * 1024,
        ),
    ).toBe(true);
    expect(result.breakingChanges).toEqual([]);
  });

  it("refuses a name that is not a package name before any request", async () => {
    const { registry, options } = await setUp();
    await addVersionPair(registry);
    const before = registry.requests.length;

    const result = await verifyUpgrade("../evil", "1.0.0", "2.0.0", options());

    expect(result.verdict.outcome).toBe("inconclusive");
    expect(
      result.verdict.outcome === "inconclusive" &&
        result.verdict.reasons.some(
          (reason) => reason.kind === "invalid-package-name" && reason.packageName === "../evil",
        ),
    ).toBe(true);
    // Refused at the edge: no bytes left the process.
    expect(registry.requests.length).toBe(before);
    expect(result.breakingChanges).toEqual([]);
  });

  it("still verifies a normal download while the limits are in place", async () => {
    const { registry, options } = await setUp();
    await addVersionPair(registry);

    const result = await verifyUpgrade(
      "left-pad",
      "1.0.0",
      "2.0.0",
      options({
        // Small and tight, yet everything arrives inside them.
        maxDownloadBytes: 4 * 1024 * 1024,
        downloadDeadlineMs: 10_000,
      }),
    );

    expect(result.verdict.outcome).toBe("unsafe");
    expect(brokenSymbols(result)).toContain("trim");
  });
});

describe("verifyUpgrade — temporary directories", () => {
  it("removes every extraction directory, after success and after failure", async () => {
    const { registry, options } = await setUp();
    await addVersionPair(registry);

    const ok = await verifyUpgrade("left-pad", "1.0.0", "2.0.0", options());
    expect(ok.verdict.outcome).toBe("unsafe");

    const missing = await verifyUpgrade("left-pad", "1.0.0", "3.0.0", options());
    expect(missing.verdict.outcome).toBe("error");

    expect(unremovedTempDirs()).toEqual([]);
  });
});
