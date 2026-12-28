/**
 * A registry that answers on `127.0.0.1` and nothing else.
 *
 * The resolver talks to an HTTP registry, and a test suite must never depend on
 * a real one: real registries rate-limit, change, go down, and — worst — make a
 * suite's result depend on the network. So the tests run against this instead.
 *
 * It speaks the part of the npm protocol Flama uses:
 *
 * - `GET /<name>` → a packument built from the registered versions;
 * - `GET /<name>/-/<name>-<version>.tgz` → the exact bytes registered;
 * - per-path response overrides (status codes, `Retry-After`) so failure paths
 *   can be exercised on demand;
 * - responses that never usefully finish ({@link HostileMode}), because a client
 *   that only ever meets cooperative registries has never been tested against a
 *   byte cap or a deadline;
 * - and overrides that answer slowly but completely ({@link RouteOverride.dribble}),
 *   because a bound that is only ever tested against a response that never ends
 *   has never been tested against a sequence of polite ones.
 *
 * Assumptions:
 * - It binds to `127.0.0.1` on an ephemeral port: no elevated privileges, and no
 *   collision with a registry that happens to be running on the host.
 * - Tarballs are real gzipped tar archives with the npm `package/` root, so the
 *   integrity and extraction paths under test are the real ones, not a stub.
 */

import { createHash } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import { type AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { c as create, WriteEntry } from "tar";

/** Files of one published version, keyed by their path inside the archive. */
export type TarballFiles = Record<string, string>;

/** A version as the fake registry publishes it. */
export interface RegisteredVersion {
  readonly version: string;
  /** Files of the archive; the `package/` root is added by the fake registry. */
  readonly files: TarballFiles;
  /**
   * Integrity hash to publish in `dist.integrity`. Defaults to the real hash of
   * the bytes served; pass a wrong value to publish a mismatching hash, or
   * `null` to publish none at all.
   */
  readonly integrity?: string | null;
  /** Bytes actually served, to simulate a corrupt or swapped download. */
  readonly servedBytes?: Uint8Array;
  /**
   * Publish timestamp of this version, as the real packument's `time` map carries
   * it. Read by the trust check's minimum-release-age rule; omit it to publish a
   * packument with no timestamp at all (the check must then report `unknown`).
   */
  readonly publishedAt?: string;
  /**
   * `dist.signatures` of this version, as the registry publishes it: a list of
   * `{ keyid, sig }` entries. Flama reads the shape and the key ids, it does
   * not verify the signatures (docs/security-model.md).
   */
  readonly signatures?: readonly { readonly keyid?: string; readonly sig?: string }[];
  /**
   * `dist.attestations` of this version. `undefined` publishes no attestation at
   * all, which is what most packages have; pass an object with a `provenance`
   * bundle URL to publish provenance.
   */
  readonly attestations?: { readonly provenance?: { readonly bundleUrl?: string } };
  /**
   * `dependencies` of this version, as the registry publishes them in the version
   * manifest. Read by the trust check's new-dependency rule; omit it for a version
   * with none.
   */
  readonly dependencies?: Readonly<Record<string, string>>;
  /**
   * `scripts` of this version. Only the lifecycle scripts matter to the trust
   * check (`preinstall`, `install`, `postinstall`, `prepare`, ...); they are
   * published in the packument, never run here.
   */
  readonly scripts?: Readonly<Record<string, string>>;
  /**
   * `dist.tarball` to publish instead of the URL the fake registry serves from.
   * For the trust check's "changed package source" case: a release whose download
   * points somewhere other than the configured registry. The check reads this
   * URL as text and never fetches it.
   */
  readonly tarballUrl?: string;
}

/**
 * A fixed response for every request whose path starts with a prefix.
 *
 * `dribble` sends the same body a piece at a time instead of at once, so the
 * response *finishes* — just slowly. A download made of several such responses
 * takes several times as long as one of them, which is the only way to see
 * whether they share one overall budget or each start a fresh one.
 */
export interface RouteOverride {
  readonly status: number;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  /** Sends `body` in `chunks` pieces, `intervalMs` apart, before ending it. */
  readonly dribble?: { readonly intervalMs: number; readonly chunks: number };
}

/**
 * A response designed to outlast a client that does not bound what it reads.
 *
 * - `"endless"`: keeps sending bytes for as long as anyone is listening, so a
 *   client without a byte cap buffers more and more and never gives up.
 * - `"slow"`: a slow trickle — enough to stay connected and look alive, never
 *   enough to finish. This is the case a per-request timeout cannot see, because
 *   every individual read succeeds; only an overall deadline catches it.
 *
 * Both stop when the registry closes, which drops the connection.
 */
export type HostileMode = "endless" | "slow";

/** One request the fake registry answered. */
export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string | string[] | undefined>;
}

/** Controls returned by {@link startFakeRegistry}. */
export interface FakeRegistry {
  /** Base URL to pass as `registryUrl`. */
  readonly url: string;
  /** Registers a version, building (and hashing) its tarball. */
  addVersion(name: string, registered: RegisteredVersion): Promise<void>;
  /** Overrides every answer for a path prefix. */
  overridePath(prefix: string, override: RouteOverride): void;
  /** Stops overriding a path prefix. */
  clearOverride(prefix: string): void;
  /** Sets the `dist-tags` of a package's packument. */
  setDistTags(name: string, tags: Record<string, string>): void;
  /**
   * Answers a path prefix with a response that never usefully finishes.
   *
   * The stream keeps going until the registry is closed, so a client that counts
   * its bytes and keeps a deadline is stopped by its own limits rather than by
   * anything the test does.
   */
  streamPath(prefix: string, mode: HostileMode): void;
  /** Every request seen so far, in order. */
  readonly requests: readonly RecordedRequest[];
  /** How many requests hit a path prefix. */
  requestCount(prefix: string): number;
  /** Closes the server and drops any keep-alive connection. */
  close(): Promise<void>;
}

/** `sha512-<base64>`, the form npm and the registry use. */
export function integrityOf(bytes: Uint8Array): string {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

/**
 * Builds a real gzipped npm-style tarball (files under a `package/` root).
 *
 * For tests that need archive bytes without a registry in the picture.
 */
export async function makeTarball(files: TarballFiles, root = "package"): Promise<Uint8Array> {
  // The archive lives inside this call's own temp directory: a `Date.now()` name
  // in the shared `/tmp` is not unique, and two suites publishing at the same
  // millisecond would delete each other's archive while it is being read.
  const work = mkdtempSync(join(tmpdir(), "flama-fixture-"));
  const staging = join(work, "stage");
  const archivePath = join(work, "archive.tgz");
  try {
    mkdirSync(staging, { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      // Archive paths are relative to the package root, as in an npm tarball.
      const path = join(staging, root, name);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, content);
    }
    await create({ cwd: staging, gzip: true, file: archivePath }, [root]);
    return new Uint8Array(readFileSync(archivePath));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * An archive entry whose path or link target the test controls, so hostile
 * archives can be built. Use for the unsafe-tarball cases only.
 */
export interface RawEntry {
  readonly path: string;
  readonly type: "File" | "Directory" | "SymbolicLink" | "Link";
  readonly contents?: string;
  readonly linkpath?: string;
}

/** Builds an archive from arbitrary entries, hostile or not. */
export async function makeTarballFromEntries(rawEntries: readonly RawEntry[]): Promise<Uint8Array> {
  const entries = rawEntries.map(
    (raw) =>
      new WriteEntry(
        {
          path: raw.path,
          type: raw.type,
          ...(raw.linkpath === undefined ? {} : { linkpath: raw.linkpath }),
        },
        raw.contents,
      ),
  );
  const stream = create({ gzip: true }, entries);
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

interface StoredVersion {
  readonly version: string;
  readonly bytes: Uint8Array;
  readonly integrity: string | undefined;
  readonly publishedAt: string | undefined;
  readonly signatures: RegisteredVersion["signatures"];
  readonly attestations: RegisteredVersion["attestations"];
  readonly tarballUrl: string | undefined;
  readonly dependencies: RegisteredVersion["dependencies"];
  readonly scripts: RegisteredVersion["scripts"];
}

/**
 * Splits a request path into the package name it refers to.
 *
 * Tarball paths arrive as `/registry/<name>/-/<file>`, packuments as `/<name>`.
 */
function nameOf(pathname: string): string {
  const withoutRegistryPrefix = pathname.startsWith("/registry/")
    ? pathname.slice("/registry/".length)
    : pathname;
  const segments = withoutRegistryPrefix.split("/").filter((segment) => segment.length > 0);
  const decoded = segments.map((segment) => decodeURIComponent(segment));
  if (decoded[0]?.startsWith("@") === true) {
    return `${decoded[0]}/${decoded[1] ?? ""}`;
  }
  return decoded[0] ?? "";
}

/**
 * Starts the fake registry on a loopback port.
 *
 * Resolves once the server is listening, so the port is assigned by then.
 */
export async function startFakeRegistry(): Promise<FakeRegistry> {
  const versions = new Map<string, StoredVersion[]>();
  const distTags = new Map<string, Record<string, string>>();
  /** `time` entries by package and version, as the real packument carries them. */
  const publishedAt = new Map<string, Record<string, string>>();
  const overrides = new Map<string, RouteOverride>();
  const hostileStreams = new Map<string, HostileMode>();
  /** Timers of the streams still running, cleared when the registry closes. */
  const streamTimers = new Set<ReturnType<typeof setInterval>>();
  const requests: RecordedRequest[] = [];
  let port = 0;

  const server: Server = createServer((req, res) => {
    const { pathname } = new URL(req.url ?? "/", "http://127.0.0.1");
    requests.push({ method: req.method ?? "GET", path: pathname, headers: req.headers });

    const hostile = [...hostileStreams.entries()].find(([prefix]) =>
      pathname.startsWith(prefix),
    )?.[1];
    if (hostile !== undefined) {
      startHostileStream(res, hostile);
      return;
    }

    const override = [...overrides.entries()].find(([prefix]) => pathname.startsWith(prefix));
    if (override !== undefined) {
      const [, { status, headers, body, dribble }] = override;
      res.writeHead(status, { "content-type": "application/json", ...headers });
      if (dribble === undefined) {
        res.end(body ?? "");
        return;
      }
      dribbleBody(res, body ?? "", dribble);
      return;
    }

    const name = nameOf(pathname);
    const registered = versions.get(name) ?? [];

    if (!pathname.slice(1).includes("/")) {
      const times = publishedAt.get(name) ?? {};
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          name,
          "dist-tags": distTags.get(name) ?? {
            latest: registered.at(-1)?.version ?? "0.0.0",
          },
          // The real full packument carries a `time` map; a packument with none
          // is the "no release date published" case the trust check has to see.
          ...(Object.keys(times).length === 0 ? {} : { time: times }),
          // A packument keys its versions by version string, as the real one does.
          versions: Object.fromEntries(
            registered.map((entry) => [
              entry.version,
              {
                name,
                version: entry.version,
                dist: {
                  // The npm-canonical download location, which is what a real
                  // registry publishes and what the trust check compares against.
                  tarball:
                    entry.tarballUrl ??
                    `${baseUrl()}/${encodeURIComponent(name)}/-/${name}-${entry.version}.tgz`,
                  ...(entry.integrity === undefined ? {} : { integrity: entry.integrity }),
                  ...(entry.signatures === undefined ? {} : { signatures: entry.signatures }),
                  ...(entry.attestations === undefined ? {} : { attestations: entry.attestations }),
                },
                // A manifest carries the dependency map and scripts of the
                // release, and a packument built for a test carries them too.
                ...(entry.dependencies === undefined ? {} : { dependencies: entry.dependencies }),
                ...(entry.scripts === undefined ? {} : { scripts: entry.scripts }),
              },
            ]),
          ),
        }),
      );
      return;
    }

    const entry = registered.find((candidate) =>
      pathname.endsWith(`/${name}-${candidate.version}.tgz`),
    );
    if (entry === undefined) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.end(Buffer.from(entry.bytes));
  });

  function baseUrl(): string {
    return `http://127.0.0.1:${String(port)}`;
  }

  /**
   * Sends a response that keeps going until the client gives up.
   *
   * `"endless"` writes as fast as it can, which is what a registry with no cap
   * on what it will read runs into. `"slow"` writes a trickle: the client keeps
   * receiving data and is never timed out per read, so only an overall deadline
   * stops it.
   */
  function startHostileStream(res: ServerResponse, mode: HostileMode): void {
    res.writeHead(200, { "content-type": "application/octet-stream" });
    const chunk = Buffer.alloc(mode === "endless" ? 64 * 1024 : 1024, 0x61);
    const timer = setInterval(
      () => {
        if (res.destroyed || res.writableEnded === true) {
          clearInterval(timer);
          streamTimers.delete(timer);
          return;
        }
        // A client that hung up mid-stream makes `write` fail; the connection is
        // dropped either way and the test does not care about the socket.
        // Node calls the callback with `null` — not `undefined` — on success, so
        // only a truthy error stops the stream; an `!== undefined` check would
        // end it after the very first chunk.
        res.write(chunk, (error) => {
          if (error) {
            clearInterval(timer);
            streamTimers.delete(timer);
          }
        });
      },
      mode === "endless" ? 1 : 50,
    );
    // A stream must never keep the test process alive on its own.
    timer.unref();
    streamTimers.add(timer);
    res.on("close", () => {
      clearInterval(timer);
      streamTimers.delete(timer);
    });
  }

  /**
   * Sends a body a piece at a time, and ends it.
   *
   * Every piece arrives, so nothing here looks like an attack on a single
   * request: the response is complete and well behaved, it is only spread over
   * time. A client that bounds a whole download and not just each request is the
   * only one that stops it.
   */
  function dribbleBody(
    res: ServerResponse,
    body: string,
    { intervalMs, chunks }: NonNullable<RouteOverride["dribble"]>,
  ): void {
    const size = Math.max(1, Math.ceil(body.length / chunks));
    let offset = 0;
    const timer = setInterval(() => {
      if (res.destroyed || res.writableEnded === true) {
        clearInterval(timer);
        streamTimers.delete(timer);
        return;
      }
      res.write(Buffer.from(body.slice(offset, offset + size)), (error) => {
        offset += size;
        if (error) {
          clearInterval(timer);
          streamTimers.delete(timer);
          return;
        }
        if (offset >= body.length) {
          clearInterval(timer);
          streamTimers.delete(timer);
          res.end();
        }
      });
    }, intervalMs);
    // A dribble must never keep the test process alive on its own.
    timer.unref();
    streamTimers.add(timer);
    res.on("close", () => {
      clearInterval(timer);
      streamTimers.delete(timer);
    });
  }

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  port = (server.address() as AddressInfo).port;

  return {
    url: baseUrl(),
    async addVersion(name, registered) {
      const bytes = registered.servedBytes ?? (await makeTarball(registered.files));
      const list = versions.get(name) ?? [];
      list.push({
        version: registered.version,
        bytes,
        integrity:
          registered.integrity === null ? undefined : (registered.integrity ?? integrityOf(bytes)),
        publishedAt: registered.publishedAt,
        signatures: registered.signatures,
        attestations: registered.attestations,
        tarballUrl: registered.tarballUrl,
        dependencies: registered.dependencies,
        scripts: registered.scripts,
      });
      versions.set(name, list);
      if (registered.publishedAt !== undefined) {
        const times = publishedAt.get(name) ?? {};
        times[registered.version] = registered.publishedAt;
        publishedAt.set(name, times);
      }
    },
    overridePath(prefix, override) {
      overrides.set(prefix, override);
    },
    clearOverride(prefix) {
      overrides.delete(prefix);
    },
    setDistTags(name, tags) {
      distTags.set(name, tags);
    },
    streamPath(prefix, mode) {
      hostileStreams.set(prefix, mode);
    },
    get requests() {
      return requests;
    },
    requestCount(prefix) {
      return requests.filter((request) => request.path.startsWith(prefix)).length;
    },
    close() {
      for (const timer of streamTimers) {
        clearInterval(timer);
      }
      streamTimers.clear();
      server.closeAllConnections();
      return new Promise<void>((resolveClose, rejectClose) => {
        server.close((error) => (error ? rejectClose(error) : resolveClose()));
      });
    },
  };
}
