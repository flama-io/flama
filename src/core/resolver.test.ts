import BetterSqlite3 from "better-sqlite3";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { c as createTarball } from "tar";

import { removeTempDir } from "./tarball-extract.js";
import {
  DEFAULT_MAX_RETRIES,
  DEFAULT_TIMEOUT_MS,
  fetchPackageTarball,
  fetchPackument,
  getInstalledVersion,
  IntegrityError,
  NetworkError,
  PackageNotFoundError,
  resolveCacheDir,
  redactUrl,
  versionFromLockfile,
  VersionNotFoundError,
  type Packument,
  type ResolverOptions,
} from "./resolver.js";

/** Creates a real gzipped npm-style tarball (files under a `package/` root) and returns its bytes. */
async function makeTarball(files: Record<string, string>): Promise<Buffer> {
  const staging = mkdtempSync(join(tmpdir(), "flama-fixture-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      const path = join(staging, name);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, content);
    }
    const archivePath = join(staging, "..", "fixture.tgz");
    await createTarball(
      {
        cwd: staging,
        gzip: true,
        file: archivePath,
      },
      ["package"],
    );
    return readFileSync(archivePath);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function integrityOf(bytes: Uint8Array): string {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

const samplePackument: Packument = {
  name: "left-pad",
  "dist-tags": { latest: "1.3.0" },
  versions: {
    "1.3.0": {
      name: "left-pad",
      version: "1.3.0",
      dist: { tarball: "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz" },
    },
  },
};

let tmpRoot: string;
let cacheDir: string;
let fetchMock: ReturnType<typeof vi.fn>;

/** Builds resolver options wired to the mocked fetch and an isolated cache dir. */
function options(overrides: Partial<ResolverOptions> = {}): ResolverOptions {
  return {
    fetchImpl: fetchMock as unknown as typeof globalThis.fetch,
    cacheDir,
    baseDelayMs: 1,
    ...overrides,
  };
}

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "flama-test-"));
  cacheDir = join(tmpRoot, "cache");
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env["FLAMA_CACHE_DIR"];
});

/**
 * A fetch implementation that never answers, the way a hung registry or a
 * black-holed connection behaves: it only settles when the caller aborts it.
 */
function hangingFetch(_url: string, init?: { signal?: AbortSignal }): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    if (signal === undefined) {
      reject(new Error("no abort signal was passed to fetch"));
      return;
    }
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

describe("fetchPackument", () => {
  it("fetches and parses the packument from the registry", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(samplePackument), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const packument = await fetchPackument("left-pad", options());

    expect(packument.name).toBe("left-pad");
    expect(packument.versions["1.3.0"]?.version).toBe("1.3.0");
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toBe("https://registry.npmjs.org/left-pad");
  });

  it("percent-encodes scoped package names in the URL", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ name: "@scope/pkg", versions: {} })));

    await fetchPackument("@scope/pkg", options());

    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toBe("https://registry.npmjs.org/%40scope%2Fpkg");
  });

  it("uses a custom registry URL when provided", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ name: "x", versions: {} })));

    await fetchPackument("x", options({ registryUrl: "https://registry.example.test" }));

    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toBe("https://registry.example.test/x");
  });

  it("throws PackageNotFoundError on 404 without retrying", async () => {
    fetchMock.mockResolvedValue(new Response("not found", { status: 404 }));

    await expect(fetchPackument("missing-pkg", options())).rejects.toThrow(PackageNotFoundError);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("retries transient 5xx responses and succeeds", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response("boom", { status: 500 }))
      .mockResolvedValueOnce(new Response("boom", { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(samplePackument), { status: 200 }));

    const packument = await fetchPackument("left-pad", options());

    expect(packument.name).toBe("left-pad");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("gives up after DEFAULT_MAX_RETRIES retries and throws NetworkError", async () => {
    fetchMock.mockResolvedValue(new Response("boom", { status: 500 }));

    const error = await fetchPackument("left-pad", options()).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(NetworkError);
    expect((error as NetworkError).attempts).toBe(DEFAULT_MAX_RETRIES + 1);
    expect(fetchMock).toHaveBeenCalledTimes(DEFAULT_MAX_RETRIES + 1);
    expect((error as NetworkError).message).toContain("failed after 4 attempt(s)");
  });

  it("retries on thrown network errors and gives up gracefully", async () => {
    fetchMock.mockRejectedValue(new Error("socket hang up"));

    const error = await fetchPackument("left-pad", options({ maxRetries: 2 })).catch(
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(NetworkError);
    expect(fetchMock).toHaveBeenCalledTimes(3); // initial attempt + 2 retries
    expect((error as NetworkError).cause).toBeInstanceOf(Error);
  });

  it("respects a custom maxRetries value", async () => {
    fetchMock.mockResolvedValue(new Response("boom", { status: 500 }));

    await expect(fetchPackument("left-pad", options({ maxRetries: 0 }))).rejects.toThrow(
      NetworkError,
    );
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

describe("network timeouts", () => {
  it("gives each request an abort signal so a hung request can be cancelled", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify(samplePackument)));

    await fetchPackument("left-pad", options());

    const [, init] = fetchMock.mock.calls[0] as [string, { signal?: AbortSignal }];
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(init?.signal?.aborted).toBe(false);
  });

  it("aborts a request that never answers and reports it as a timeout", async () => {
    fetchMock.mockImplementation(hangingFetch);

    const started = Date.now();
    const error = await fetchPackument("left-pad", options({ timeoutMs: 20, maxRetries: 0 })).catch(
      (e: unknown) => e,
    );
    const elapsed = Date.now() - started;

    expect(error).toBeInstanceOf(NetworkError);
    expect((error as NetworkError).message).toContain("timed out after 1 attempt(s)");
    // The registry URL stays redacted even in a timeout message.
    expect((error as NetworkError).message).toContain("https://registry.npmjs.org");
    expect((error as Error).cause).toBeInstanceOf(DOMException);
    expect(((error as Error).cause as DOMException).name).toBe("TimeoutError");
    expect(fetchMock).toHaveBeenCalledOnce();
    // It gave up when the deadline passed, not at the default 10s.
    expect(elapsed).toBeLessThan(5_000);
  });

  it("retries a timed-out request and succeeds when a later attempt answers", async () => {
    fetchMock
      .mockImplementationOnce(hangingFetch)
      .mockResolvedValue(new Response(JSON.stringify(samplePackument), { status: 200 }));

    const packument = await fetchPackument("left-pad", options({ timeoutMs: 20, maxRetries: 1 }));

    expect(packument.name).toBe("left-pad");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("reports a timeout only after exhausting every attempt", async () => {
    fetchMock.mockImplementation(hangingFetch);

    const error = await fetchPackument("left-pad", options({ timeoutMs: 10, maxRetries: 1 })).catch(
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(NetworkError);
    expect((error as NetworkError).attempts).toBe(2);
    expect((error as NetworkError).message).toContain("timed out after 2 attempt(s)");
  });

  it("does not report a plain connection failure as a timeout", async () => {
    fetchMock.mockRejectedValue(new Error("socket hang up"));

    const error = await fetchPackument("left-pad", options({ maxRetries: 0 })).catch(
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(NetworkError);
    expect((error as Error).message).toContain("failed after 1 attempt(s)");
  });

  it("defaults the per-request timeout to DEFAULT_TIMEOUT_MS", () => {
    expect(DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
    expect(DEFAULT_TIMEOUT_MS).toBeLessThanOrEqual(60_000);
  });
});

describe("redactUrl", () => {
  it("keeps scheme and host but drops user info, path, query and fragment", () => {
    expect(redactUrl("https://user:s3cr3t@registry.example.test/scope/pkg?token=abc#frag")).toBe(
      "https://registry.example.test",
    );
  });

  it("leaves an already credential-free URL unchanged", () => {
    expect(redactUrl("https://registry.npmjs.org/left-pad")).toBe("https://registry.npmjs.org");
  });

  it("does not echo back an unparseable URL", () => {
    expect(redactUrl("not a url with a=secret")).toBe("<redacted-url>");
    expect(redactUrl("")).toBe("<redacted-url>");
  });
});

describe("credential redaction in error messages", () => {
  it("never leaks registry credentials from a packument request URL", async () => {
    fetchMock.mockResolvedValue(new Response("boom", { status: 500 }));

    const error = await fetchPackument(
      "left-pad",
      options({ registryUrl: "https://alice:npm_token123@registry.example.test" }),
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(NetworkError);
    const message = (error as Error).message;
    expect(message).toContain("https://registry.example.test");
    expect(message).not.toContain("npm_token123");
    expect(message).not.toContain("alice");
  });

  it("never leaks credentials from the underlying retry cause", async () => {
    fetchMock.mockResolvedValue(new Response("boom", { status: 503 }));

    const error = await fetchPackument(
      "left-pad",
      options({ registryUrl: "https://:npm_token123@registry.example.test", maxRetries: 0 }),
    ).catch((e: unknown) => e);

    const cause = (error as Error).cause;
    expect(cause).toBeInstanceOf(Error);
    expect((cause as Error).message).toContain("503");
    expect((cause as Error).message).not.toContain("npm_token123");
  });

  it("never leaks a credentialed tarball URL from registry metadata", async () => {
    fetchMock.mockImplementationOnce(
      async () =>
        new Response(
          JSON.stringify({
            ...samplePackument,
            versions: {
              "1.3.0": {
                name: "left-pad",
                version: "1.3.0",
                dist: { tarball: "https://ci-bot:s3cr3t@mirror.example.test/left-pad.tgz" },
              },
            },
          }),
          { status: 200 },
        ),
    );
    fetchMock.mockResolvedValue(new Response("boom", { status: 500 }));

    const error = await fetchPackageTarball("left-pad", "1.3.0", options()).catch(
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(NetworkError);
    const message = (error as Error).message;
    expect(message).toContain("https://mirror.example.test");
    expect(message).not.toContain("s3cr3t");
    expect(message).not.toContain("ci-bot");
  });
});

describe("fetchPackageTarball", () => {
  function mockPackument(dist: Packument["versions"][string]["dist"]): void {
    fetchMock.mockImplementationOnce(
      async () =>
        new Response(
          JSON.stringify({
            ...samplePackument,
            versions: { "1.3.0": { name: "left-pad", version: "1.3.0", dist } },
          }),
          { status: 200 },
        ),
    );
  }

  it("downloads, extracts, and returns a temp directory with the package contents", async () => {
    const tarball = await makeTarball({
      "package/package.json": JSON.stringify({ name: "left-pad", version: "1.3.0" }),
      "package/index.js": "module.exports = () => 'pad';",
    });
    mockPackument({
      tarball: "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz",
      integrity: integrityOf(new Uint8Array(tarball)),
    });
    fetchMock.mockResolvedValueOnce(new Response(tarball));

    const extracted = await fetchPackageTarball("left-pad", "1.3.0", options());
    try {
      expect(extracted.tempDir).toContain("flama-");
      expect(readFileSync(join(extracted.packageDir, "package.json"), "utf8")).toContain(
        '"version":"1.3.0"',
      );
      expect(existsSync(join(extracted.packageDir, "index.js"))).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(2); // packument + tarball
    } finally {
      removeTempDir(extracted.tempDir);
    }
  });

  it("resolves dist-tags when the version is not an exact match", async () => {
    const tarball = await makeTarball({ "package/package.json": "{}" });
    mockPackument({
      tarball: "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz",
      integrity: integrityOf(new Uint8Array(tarball)),
    });
    fetchMock.mockResolvedValueOnce(new Response(tarball));

    const extracted = await fetchPackageTarball("left-pad", "latest", options());
    try {
      expect(existsSync(join(extracted.packageDir, "package.json"))).toBe(true);
    } finally {
      removeTempDir(extracted.tempDir);
    }
  });

  it("throws VersionNotFoundError when the version is not published", async () => {
    mockPackument({ tarball: "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz" });

    await expect(fetchPackageTarball("left-pad", "9.9.9", options())).rejects.toThrow(
      VersionNotFoundError,
    );
    expect(fetchMock).toHaveBeenCalledOnce(); // only the packument request
  });

  it("throws IntegrityError when the download does not match its integrity hash", async () => {
    const tarball = await makeTarball({ "package/package.json": "{}" });
    mockPackument({
      tarball: "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz",
      integrity: "sha512-AAAA",
    });
    fetchMock.mockResolvedValueOnce(new Response(tarball));

    await expect(fetchPackageTarball("left-pad", "1.3.0", options())).rejects.toThrow(
      IntegrityError,
    );
  });

  it("accepts a download matching its integrity hash", async () => {
    const tarball = await makeTarball({
      "package/package.json": JSON.stringify({ name: "left-pad", version: "1.3.0" }),
    });
    mockPackument({
      tarball: "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz",
      integrity: integrityOf(new Uint8Array(tarball)),
    });
    fetchMock.mockResolvedValueOnce(new Response(tarball));

    const extracted = await fetchPackageTarball("left-pad", "1.3.0", options());
    try {
      expect(readFileSync(join(extracted.packageDir, "package.json"), "utf8")).toContain(
        "left-pad",
      );
    } finally {
      removeTempDir(extracted.tempDir);
    }
  });

  it("does not persist registry credentials from the tarball URL into the cache database", async () => {
    const tarball = await makeTarball({
      "package/package.json": JSON.stringify({ name: "left-pad", version: "1.3.0" }),
    });
    mockPackument({
      tarball: "https://ci-bot:s3cr3t@mirror.example.test/left-pad/-/l-1.3.0.tgz",
      integrity: integrityOf(new Uint8Array(tarball)),
    });
    fetchMock.mockResolvedValueOnce(new Response(tarball));

    await fetchPackageTarball("left-pad", "1.3.0", options());

    const db = new BetterSqlite3(join(cacheDir, "resolver.db"));
    try {
      const row = db
        .prepare("SELECT tarball_url FROM tarballs WHERE name = ? AND version = ?")
        .get("left-pad", "1.3.0") as { tarball_url: string } | undefined;
      expect(row?.tarball_url).toBe("https://mirror.example.test");
    } finally {
      db.close();
    }
  });

  it("caches the tarball so a repeated call performs no network requests", async () => {
    const tarball = await makeTarball({
      "package/package.json": JSON.stringify({ name: "left-pad", version: "1.3.0" }),
    });
    mockPackument({
      tarball: "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz",
      integrity: integrityOf(new Uint8Array(tarball)),
    });
    fetchMock.mockImplementation(async () => new Response(tarball));

    const first = await fetchPackageTarball("left-pad", "1.3.0", options());
    const fetchCountAfterFirst = fetchMock.mock.calls.length;
    expect(fetchCountAfterFirst).toBe(2);

    const second = await fetchPackageTarball("left-pad", "1.3.0", options());
    try {
      expect(fetchMock.mock.calls.length).toBe(fetchCountAfterFirst); // no new requests
      expect(second.tempDir).not.toBe(first.tempDir); // fresh temp directory each call
      expect(existsSync(join(second.packageDir, "package.json"))).toBe(true);
      // The tarball itself lives in the cache directory.
      const cached = readFileSync(join(cacheDir, "tarballs", "left-pad-1.3.0.tgz"));
      expect(cached.equals(tarball)).toBe(true);
    } finally {
      removeTempDir(first.tempDir);
      removeTempDir(second.tempDir);
    }
  });

  it("re-downloads when the cached tarball file was deleted", async () => {
    const tarball = await makeTarball({ "package/package.json": "{}" });
    const tarballUrl = "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz";
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith(".tgz")
        ? new Response(tarball)
        : new Response(
            JSON.stringify({
              ...samplePackument,
              versions: {
                "1.3.0": {
                  name: "left-pad",
                  version: "1.3.0",
                  dist: { tarball: tarballUrl, integrity: integrityOf(new Uint8Array(tarball)) },
                },
              },
            }),
          ),
    );

    await fetchPackageTarball("left-pad", "1.3.0", options());
    rmSync(join(cacheDir, "tarballs", "left-pad-1.3.0.tgz"));

    await fetchPackageTarball("left-pad", "1.3.0", options());
    expect(fetchMock).toHaveBeenCalledTimes(4); // packument + tarball, twice
  });
});

describe("getInstalledVersion", () => {
  function makeProject(files: Record<string, string>): string {
    const project = mkdtempSync(join(tmpRoot, "project-"));
    for (const [name, content] of Object.entries(files)) {
      const path = join(project, name);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, content);
    }
    return project;
  }

  it("reads the version from node_modules/<pkg>/package.json", async () => {
    const project = makeProject({
      "package.json": "{}",
      "node_modules/left-pad/package.json": JSON.stringify({ name: "left-pad", version: "1.3.0" }),
    });

    await expect(getInstalledVersion("left-pad", { cwd: project })).resolves.toBe("1.3.0");
  });

  it("reads versions from scoped packages in node_modules", async () => {
    const project = makeProject({
      "package.json": "{}",
      "node_modules/@scope/pkg/package.json": JSON.stringify({ version: "2.0.1" }),
    });

    await expect(getInstalledVersion("@scope/pkg", { cwd: project })).resolves.toBe("2.0.1");
  });

  it("falls back to package-lock.json v3 (packages map)", async () => {
    const project = makeProject({
      "package.json": "{}",
      "package-lock.json": JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": { name: "app" },
          "node_modules/left-pad": { version: "1.3.0" },
        },
      }),
    });

    await expect(getInstalledVersion("left-pad", { cwd: project })).resolves.toBe("1.3.0");
  });

  it("falls back to package-lock.json v1 (dependencies map)", async () => {
    const project = makeProject({
      "package.json": "{}",
      "package-lock.json": JSON.stringify({
        lockfileVersion: 1,
        dependencies: {
          "left-pad": { version: "1.3.0" },
        },
      }),
    });

    await expect(getInstalledVersion("left-pad", { cwd: project })).resolves.toBe("1.3.0");
  });

  it("walks up parent directories to find node_modules", async () => {
    const project = makeProject({
      "node_modules/left-pad/package.json": JSON.stringify({ version: "1.3.0" }),
      "packages/app/package.json": "{}",
    });

    await expect(
      getInstalledVersion("left-pad", { cwd: join(project, "packages", "app") }),
    ).resolves.toBe("1.3.0");
  });

  it("throws PackageNotFoundError when the package is not installed", async () => {
    const project = makeProject({ "package.json": "{}" });

    await expect(getInstalledVersion("nope", { cwd: project })).rejects.toThrow(
      PackageNotFoundError,
    );
  });
});

describe("versionFromLockfile", () => {
  it("returns undefined for malformed lockfiles", () => {
    expect(versionFromLockfile(null, "x")).toBeUndefined();
    expect(versionFromLockfile("nope", "x")).toBeUndefined();
    expect(versionFromLockfile({}, "x")).toBeUndefined();
  });
});

describe("resolveCacheDir", () => {
  it("prefers the explicit option over environment variables", () => {
    process.env["FLAMA_CACHE_DIR"] = "/tmp/from-env";
    expect(resolveCacheDir({ cacheDir: "/tmp/from-option" })).toBe("/tmp/from-option");
  });

  it("falls back to FLAMA_CACHE_DIR", () => {
    process.env["FLAMA_CACHE_DIR"] = "/tmp/from-env";
    expect(resolveCacheDir()).toBe("/tmp/from-env");
  });

  it("falls back to XDG_CACHE_HOME when the env var is unset", () => {
    process.env["XDG_CACHE_HOME"] = "/tmp/xdg";
    expect(resolveCacheDir()).toBe("/tmp/xdg/flama");
  });
});
