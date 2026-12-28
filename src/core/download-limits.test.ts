/**
 * Registry downloads are bounded: they stop being too large or too slow, and a
 * name that is not a package name never reaches the network at all.
 *
 * Each of these is an attack path with a different shape:
 *
 * - an endless response: a registry (or anything answering for one) that keeps
 *   sending, so a client that buffers what it reads grows without limit;
 * - a very slow response: the same connection kept alive with a trickle, which
 *   no per-request timeout sees, because every individual read succeeds;
 * - an oversized archive: a download past the cap, where reading it whole is the
 *   damage;
 * - an invalid package name: input that is not a name, which would otherwise be
 *   pasted into a request URL and a filesystem path.
 *
 * The tests run against the local fake registry rather than a stub, so the real
 * `fetch`, the real streaming body reader and the real retry loop are the code
 * under test. The happy-path test at the end is what makes the other four mean
 * anything: the bounds must refuse the hostile cases and nothing else.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createDownloadDeadline,
  DEFAULT_MAX_DOWNLOAD_BYTES,
  readBoundedBody,
} from "./download-limits.js";
import { startFakeRegistry, type FakeRegistry, integrityOf, makeTarball } from "./fake-registry.js";
import { isValidPackageName } from "./package-name.js";
import { formatBytes } from "./format-size.js";
import { fetchPackageTarball, fetchPackument } from "./resolver.js";
import { DownloadLimitError, InvalidPackageNameError, ResolverError } from "./resolver-errors.js";

let registry: FakeRegistry;
/**
 * A private tarball cache for this suite.
 *
 * The download limits are the code under test, not the cache: a suite that
 * reused the developer's `~/.flama` would read back a tarball a previous run
 * stored under the same name, and an integrity check against bytes this run
 * built would then fail for a reason that has nothing to do with any limit.
 */
let cacheDir: string;

beforeAll(async () => {
  registry = await startFakeRegistry();
  cacheDir = mkdtempSync(join(tmpdir(), "flama-limits-cache-"));
});

afterAll(async () => {
  await registry.close();
  rmSync(cacheDir, { recursive: true, force: true });
});

/**
 * Options for a download that is expected to hit a limit quickly.
 *
 * `maxRetries: 0` keeps the test from watching the retry loop run out its budget
 * on a limit that is not retryable; the bounds themselves stay at their defaults
 * unless the case needs a small one.
 */
function options() {
  return { registryUrl: registry.url, cacheDir, baseDelayMs: 1, maxRetries: 0 };
}

describe("endless registry responses", () => {
  it("stops a packument that never ends at the byte cap", async () => {
    registry.streamPath("/never-ends", "endless");
    const error = await fetchPackument("never-ends", {
      ...options(),
      maxDownloadBytes: 256 * 1024,
      downloadDeadlineMs: 60_000,
    }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(DownloadLimitError);
    expect((error as DownloadLimitError).limit).toEqual({
      kind: "size",
      limitBytes: 256 * 1024,
      part: "record",
    });
  });

  it("stops a tarball that never ends at the byte cap", async () => {
    await registry.addVersion("grows-forever", { version: "1.0.0", files: { "index.js": "" } });
    registry.streamPath("/grows-forever/-/", "endless");

    const error = await fetchPackageTarball("grows-forever", "1.0.0", {
      ...options(),
      maxDownloadBytes: 512 * 1024,
      downloadDeadlineMs: 60_000,
    }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(DownloadLimitError);
    // Which half grew is part of the report: this is the archive that overflows.
    expect((error as DownloadLimitError).limit).toMatchObject({ kind: "size", part: "archive" });
  });
});

describe("very slow registry responses", () => {
  it("stops a download that stays connected but never finishes", async () => {
    registry.streamPath("/slowpoke", "slow");

    const error = await fetchPackument("slowpoke", {
      ...options(),
      // A per-request timeout cannot see this response: it is always answering.
      // Only the overall budget stops it.
      timeoutMs: 60_000,
      downloadDeadlineMs: 600,
    }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(DownloadLimitError);
    expect((error as DownloadLimitError).limit).toEqual({
      kind: "deadline",
      limitMs: 600,
    });
  });

  it("does not retry a download that ran out of time", async () => {
    registry.streamPath("/slowpoke", "slow");
    const before = registry.requestCount("/slowpoke");

    await fetchPackument("slowpoke", {
      registryUrl: registry.url,
      cacheDir,
      baseDelayMs: 1,
      maxRetries: 5,
      downloadDeadlineMs: 400,
    }).catch(() => undefined);

    // Retrying a budget that ran out would spend a second budget on it.
    expect(registry.requestCount("/slowpoke")).toBe(before + 1);
  });

  it("reports the deadline of a slow download as an unknown, not a pass", async () => {
    const deadline = createDownloadDeadline(600);
    registry.streamPath("/slowpoke", "slow");
    const response = await fetch(`${registry.url}/slowpoke`);

    const error = await readBoundedBody(response, { maxBytes: 1024 * 1024, deadline }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(DownloadLimitError);
    // The reason the abort carries is the reportable one: same object, no re-wrap.
    expect(error).toBe(deadline.reason);
    deadline.cancel();
  });

  /**
   * A download is a packument *and* an archive, and each response on the way is
   * polite here: it finishes, and it finishes inside any per-request timeout. A
   * deadline built per request would therefore never fire — only one deadline
   * covering both responses does.
   */
  it("spends one budget on a download whose two responses are each slow", async () => {
    await registry.addVersion("two-slow-responses", {
      version: "1.0.0",
      files: { "index.js": "" },
    });
    // One response takes about 5 * 150 ms; the budget sits between one response
    // and the two that follow each other.
    const dribble = { intervalMs: 150, chunks: 5 };
    const budgetMs = 1000;
    // The archive's override is registered first: the lookup takes the first
    // matching prefix, and the packument's prefix also matches the archive's
    // path, so the wider one has to come second.
    registry.overridePath("/two-slow-responses/-/", { status: 200, body: "nope", dribble });
    const packument = await fetchPackument("two-slow-responses", options());
    registry.overridePath("/two-slow-responses", {
      status: 200,
      body: JSON.stringify(packument),
      dribble,
    });

    const startedAt = Date.now();
    const error = await fetchPackageTarball("two-slow-responses", "1.0.0", {
      ...options(),
      // The per-request timeout must not be what stops this: every response
      // finishes well inside it.
      timeoutMs: 60_000,
      downloadDeadlineMs: budgetMs,
    }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    const elapsedMs = Date.now() - startedAt;

    expect(error).toBeInstanceOf(DownloadLimitError);
    expect((error as DownloadLimitError).limit).toEqual({ kind: "deadline", limitMs: budgetMs });
    // The whole download ended inside one budget. A client that started a fresh
    // one for the archive would have run past the second and a half.
    expect(elapsedMs).toBeLessThan(budgetMs + 250);
  });
});

describe("oversized downloads", () => {
  it("refuses a download far larger than the cap before reading it whole", async () => {
    const bytes = await makeTarball({ "package/index.js": "export const a = 1;\n" });
    await registry.addVersion("heavy", { version: "1.0.0", files: { "index.js": "" } });
    expect(bytes.byteLength).toBeGreaterThan(0);

    // The cap is small rather than the archive being huge: the point is that a
    // cap exists and is applied, not that this fixture is big. It is far below
    // the packument as well, so the record is the body that never arrives.
    const error = await fetchPackageTarball("heavy", "1.0.0", {
      ...options(),
      maxDownloadBytes: 32,
    }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(DownloadLimitError);
    expect((error as DownloadLimitError).message).toContain("download cap");
    expect((error as DownloadLimitError).limit).toMatchObject({ part: "record" });
  });

  it("refuses a body that lies about its own length", async () => {
    // `content-length` is checked first as a cheap refusal, so a registry that
    // under-reports the body has to be caught by counting bytes instead.
    const response = new Response(new Uint8Array(4096).fill(0x61), {
      headers: { "content-length": "1" },
    });

    const error = await readBoundedBody(response, { maxBytes: 128 }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(DownloadLimitError);
  });

  it("pins the default download cap at 256 MiB", () => {
    // The registry's record of `@prisma/client` is 68,714,943 bytes today and
    // grows with every release, so a 64 MiB cap refuses a package that exists.
    // The largest real records are in the tens of MB (prisma 42 MB, next 30 MB,
    // firebase 29 MB) and the largest archives close (workerd-linux-64 51 MB,
    // next 46 MB); 256 MiB takes all of them with room, and still stops an
    // endless response far short of exhausting the machine.
    expect(DEFAULT_MAX_DOWNLOAD_BYTES).toBe(256 * 1024 * 1024);
    // ...and it is reported in a unit that says so: "256.0 MB download cap".
    expect(formatBytes(DEFAULT_MAX_DOWNLOAD_BYTES)).toBe("256.0 MB");
  });

  it("reads a body just over the old 64 MiB cap under the default limit", async () => {
    const chunkBytes = 1024 * 1024;
    const totalBytes = 65 * chunkBytes;
    const body = new ReadableStream<Uint8Array>({
      start(controller): void {
        for (let sent = 0; sent < totalBytes; sent += chunkBytes) {
          controller.enqueue(new Uint8Array(chunkBytes).fill(0x61));
        }
        controller.close();
      },
    });

    const bytes = await readBoundedBody(new Response(body), {
      maxBytes: DEFAULT_MAX_DOWNLOAD_BYTES,
    });

    expect(bytes.byteLength).toBe(totalBytes);
  });
});

describe("package names", () => {
  const invalid = ["../evil", "..", ".hidden", "", "a/b", "a/b/c", "PAD", "pkg name", "@bad/Name"];

  for (const name of invalid) {
    it(`refuses ${JSON.stringify(name)} before any request is made`, async () => {
      const before = registry.requests.length;

      const error = await fetchPackument(name, options()).then(
        () => undefined,
        (thrown: unknown) => thrown,
      );

      expect(error).toBeInstanceOf(InvalidPackageNameError);
      expect((error as InvalidPackageNameError).reason).toBeDefined();
      // Refused before the request, not after: no bytes left the process.
      expect(registry.requests.length).toBe(before);
    });
  }

  it("refuses an invalid name for the tarball download too", async () => {
    const before = registry.requests.length;

    const error = await fetchPackageTarball("../../etc/passwd", "1.0.0", options()).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(InvalidPackageNameError);
    expect(registry.requests.length).toBe(before);
  });

  it("keeps the names npm actually publishes", () => {
    for (const name of ["left-pad", "@flama-io/cli", "vue", "estree-toolkit", "a-b_c~d"]) {
      expect(isValidPackageName(name)).toBe(true);
    }
  });
});

describe("ordinary downloads", () => {
  it("still fetches a packument and a tarball the same way", async () => {
    const bytes = await makeTarball({
      "index.js": "export const value = 1;\n",
      "package.json": '{"name":"ordinary","version":"1.0.0"}\n',
    });
    // Serve the exact bytes we hash, so the packument's published integrity and
    // the expected integrity are the same string; two independent gzip builds
    // differ (the gzip header carries an mtime), so the registry must not rebuild.
    await registry.addVersion("ordinary", {
      version: "1.0.0",
      files: {},
      servedBytes: bytes,
    });
    registry.clearOverride("/ordinary");

    const packument = await fetchPackument("ordinary", options());
    expect(packument.name).toBe("ordinary");
    expect(packument.versions["1.0.0"]?.dist?.integrity).toBe(integrityOf(bytes));

    const tarball = await fetchPackageTarball("ordinary", "1.0.0", {
      ...options(),
      expectedIntegrity: integrityOf(bytes),
    });
    expect(tarball.packageDir).toBeDefined();
  });

  it("does not report a limit for a package that arrived whole", async () => {
    const error = await fetchPackument("ordinary", options()).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeUndefined();
    expect(error).not.toBeInstanceOf(ResolverError);
  });
});
