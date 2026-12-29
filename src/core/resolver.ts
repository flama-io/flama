/**
 * Package resolver for Flama.
 *
 * The registry client: everything Flama knows about talking to npm lives
 * here (or in the two modules it delegates to — {@link openTarballCache} for
 * the on-disk cache and `tarball-extract` for putting an archive on disk).
 *
 * - {@link fetchPackument} fetches the package metadata (packument).
 * - {@link fetchPackageTarball} downloads a package tarball, verifies its
 *   integrity and extracts it into a temporary directory. Nothing is compared
 *   and nothing is reported as safe unless the bytes on disk were the bytes the
 *   registry published: an unreadable or missing integrity hash is an error, not
 *   a skipped check, and a cached tarball is re-hashed before it is used.
 * - {@link getInstalledVersion} detects the installed version of a package by
 *   inspecting `node_modules` or `package-lock.json`.
 *
 * Assumptions this module makes about the service on the other end:
 *
 * - The registry is the npm registry protocol: a packument at `/{name}` and a
 *   tarball URL in `versions[x].dist.tarball` with an `algorithm-base64`
 *   integrity hash in `versions[x].dist.integrity`. A registry that publishes
 *   no integrity hash cannot be verified against and is refused.
 * - Every request is bounded: its own timeout (see {@link DEFAULT_TIMEOUT_MS}),
 *   bounded retries on network errors, `429` and `5xx` with exponential
 *   backoff, so a hung or hostile registry cannot stall the CLI. `Retry-After`
 *   is honoured when a `429` sends it.
 * - Every download is bounded twice more (see `download-limits`): a response
 *   larger than {@link DEFAULT_MAX_DOWNLOAD_BYTES} is refused instead of read,
 *   and one package download — the packument and the archive that follow it —
 *   has an overall budget of {@link DEFAULT_DOWNLOAD_DEADLINE_MS}.
 * - A package name is checked before it is used: a name that is not a package
 *   name (and the lockfile diff that supplies one is pull request content) is
 *   refused here, before a request URL or a filesystem path is built from it.
 * - No credentials are ever sent or stored. A registry that answers `401`/`403`
 *   is a registry Flama cannot see into, reported as such.
 * - URLs are redacted before they reach a message or a log line, so a registry
 *   that embeds a token in its URL cannot leak it.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import {
  createDownloadDeadline,
  DEFAULT_MAX_DOWNLOAD_BYTES,
  readBoundedBody,
  type DownloadDeadline,
} from "./download-limits.js";
import { assertPackageName } from "./package-name.js";
import {
  IntegrityError,
  NetworkError,
  PackageNotFoundError,
  RegistryAuthError,
  ResolverError,
  VersionNotFoundError,
} from "./resolver-errors.js";
import {
  extractTarballToTempDir,
  extractVerifiedBytesToTempDir,
  type ExtractedTarball,
} from "./tarball-extract.js";
import {
  isReadableFile,
  openTarballCache,
  resolveTarballCacheDir,
  type TarballCache,
} from "./tarball-cache.js";

export {
  DownloadLimitError,
  IntegrityError,
  InvalidPackageNameError,
  NetworkError,
  PackageNotFoundError,
  RegistryAuthError,
  ResolverError,
  UnsafeTarballError,
  VersionNotFoundError,
} from "./resolver-errors.js";
export {
  DEFAULT_DOWNLOAD_DEADLINE_MS,
  DEFAULT_MAX_DOWNLOAD_BYTES,
  type DownloadDeadline,
} from "./download-limits.js";
export { isValidPackageName } from "./package-name.js";
export { resolveTarballCacheDir, type CachedTarball, type TarballCache } from "./tarball-cache.js";
export type { ExtractedTarball } from "./tarball-extract.js";

/**
 * Resolves the directory Flama keeps its caches in.
 *
 * Precedence: the `cacheDir` option, `FLAMA_CACHE_DIR`,
 * `$XDG_CACHE_HOME/flama`, then `~/.flama`.
 */
export function resolveCacheDir(options: ResolverOptions = {}): string {
  return resolveTarballCacheDir(options.cacheDir);
}

/** Default npm registry endpoint. */
export const DEFAULT_REGISTRY_URL = "https://registry.npmjs.org";

/** Maximum number of retries after the first failed attempt. */
export const DEFAULT_MAX_RETRIES = 3;

/** Base delay for exponential backoff, in milliseconds. */
export const DEFAULT_BASE_DELAY_MS = 250;

/**
 * Per-request timeout in milliseconds.
 *
 * A registry that accepts the connection but never answers would otherwise
 * hang the process forever: `fetch` has no timeout of its own. Every attempt
 * is aborted after this long and counted as a failed attempt.
 */
export const DEFAULT_TIMEOUT_MS = 10_000;

/** A single version entry inside a packument. */
export interface PackumentVersion {
  readonly name?: string;
  readonly version: string;
  readonly dist?: {
    readonly tarball?: string;
    readonly shasum?: string;
    readonly integrity?: string;
    /**
     * Registry signatures published for this version, as `{ keyid, sig }` entries.
     * Read by the trust check, which reports the shape and never verifies a
     * signature (docs/security-model.md).
     */
    readonly signatures?: readonly { readonly keyid?: string; readonly sig?: string }[];
    /** Provenance attestation published for this version, if any. */
    readonly attestations?: {
      readonly provenance?: { readonly bundleUrl?: string };
    };
  };
  readonly dependencies?: Readonly<Record<string, string>>;
  /**
   * The scripts the package defines. The trust check reads the lifecycle names
   * and commands out of it: an install script is code that runs on the
   * installing machine, and a change to its command is new unreviewed code.
   */
  readonly scripts?: Readonly<Record<string, string>>;
}

/** The subset of the npm packument that Flama consumes. */
export interface Packument {
  readonly name: string;
  readonly "dist-tags"?: Readonly<Record<string, string>>;
  /**
   * Publish timestamps by version, in ISO 8601. The real full packument carries
   * it; a registry that publishes none leaves the trust check's age rule
   * `unknown` rather than letting it assume a release is old enough.
   */
  readonly time?: Readonly<Record<string, string>>;
  readonly versions: Readonly<Record<string, PackumentVersion>>;
}

/** Shared options for the resolver functions. All fields are optional. */
export interface ResolverOptions {
  /** Registry base URL. Defaults to {@link DEFAULT_REGISTRY_URL}. */
  readonly registryUrl?: string;
  /** Maximum number of retries after the first failed attempt. */
  readonly maxRetries?: number;
  /** Base delay (ms) for exponential backoff between retries. */
  readonly baseDelayMs?: number;
  /** Per-request timeout in milliseconds; defaults to {@link DEFAULT_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /**
   * Most bytes one download may be, in total. Defaults to
   * {@link DEFAULT_MAX_DOWNLOAD_BYTES}; a response over it is refused, not read.
   */
  readonly maxDownloadBytes?: number;
  /**
   * Overall time budget for one package download, in milliseconds: that
   * package's packument and its archive share it. Defaults to
   * {@link DEFAULT_DOWNLOAD_DEADLINE_MS}. Each further download — another
   * version, the trust check's packument — gets a budget of its own.
   */
  readonly downloadDeadlineMs?: number;
  /** Cache directory override; falls back to `FLAMA_CACHE_DIR`. */
  readonly cacheDir?: string;
  /**
   * Integrity hash the tarball must match, e.g. the one in a lockfile. When
   * given, a download that does not match it is an error even if it matches the
   * hash the registry published.
   */
  readonly expectedIntegrity?: string;
  /** Working directory for {@link getInstalledVersion}. Defaults to `process.cwd()`. */
  readonly cwd?: string;
  /** Tarball cache to use; opened from {@link ResolverOptions.cacheDir} when omitted. */
  readonly tarballCache?: TarballCache;
  /** Called when the cache cannot be used, so a degraded run is visible. */
  readonly onWarning?: (message: string) => void;
  /** fetch implementation override, mainly for tests. */
  readonly fetchImpl?: typeof globalThis.fetch;
}

/**
 * Redacts a URL so that it is safe to include in error messages and logs.
 *
 * Keeps the scheme and host (useful for diagnosing "which registry is this?") and
 * drops everything that could carry a secret or reveal private routing: user info
 * (`https://user:token@host/…`), the path, the query string and the fragment.
 *
 * Input that is not a parseable URL is replaced by a placeholder instead of being
 * echoed back, because a malformed URL may still contain raw credentials.
 *
 * @param url The URL to redact. Never throws.
 * @returns A credential-free `scheme://host` string, or a placeholder.
 */
export function redactUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "<redacted-url>";
  }
  return `${parsed.protocol}//${parsed.host}`;
}

/** Sleeps for the given number of milliseconds. */
function delay(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

/** `true` when an error is the abort produced by a per-request timeout. */
function isTimeoutError(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === "TimeoutError";
}

/**
 * Reads a `Retry-After` header value in seconds or HTTP-date form.
 *
 * Returns `undefined` when the header is missing, malformed or absurdly long:
 * a registry must be able to ask us to back off, not to pin the CLI in place.
 */
const MAX_RETRY_AFTER_MS = 30_000;

function retryAfterMs(response: Response): number | undefined {
  const header = response.headers.get("retry-after");
  if (header === null) {
    return undefined;
  }
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(Number(trimmed) * 1000, MAX_RETRY_AFTER_MS);
  }
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) {
    return undefined;
  }
  return Math.min(Math.max(date - Date.now(), 0), MAX_RETRY_AFTER_MS);
}

/**
 * Fetches a URL, retrying network failures and 429/5xx responses with
 * exponential backoff (delay grows as `baseDelayMs * 2^attempt`, or the
 * registry's `Retry-After` when a 429 sends one and it is sane). Each attempt
 * is given its own {@link AbortSignal} so a request that never answers is
 * aborted after `timeoutMs` instead of hanging forever. Every attempt also
 * lives under the caller's `deadline`: an attempt is cut short when the overall
 * budget runs out, and the deadline is never retried, because spending more time
 * on it is what the budget exists to prevent.
 *
 * @throws {RegistryAuthError} On 401/403 — Flama sends no credentials, so
 *   retrying a registry that demands them cannot succeed.
 * @throws {DownloadLimitError} When the overall deadline runs out.
 * @throws {NetworkError} When all attempts fail.
 */
export async function fetchWithRetry(
  url: string,
  options: ResolverOptions,
  deadline?: DownloadDeadline,
): Promise<Response> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  let lastCause: unknown;
  let attempts = 0;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (deadline?.expired() === true) {
      throw deadline.reason;
    }
    attempts += 1;
    const controller = new AbortController();
    // The overall deadline ends the attempt too, so a slow sequence of requests
    // that each stay under `timeoutMs` still cannot outlast the budget.
    const onDeadline = (): void => controller.abort(deadline?.reason);
    deadline?.signal.addEventListener("abort", onDeadline, { once: true });
    // Not ref'd: a pending timer must never keep the process alive on its own.
    const timer = setTimeout(
      () =>
        controller.abort(
          new DOMException(
            `Request to ${redactUrl(url)} timed out after ${String(timeoutMs)}ms`,
            "TimeoutError",
          ),
        ),
      timeoutMs,
    );
    timer.unref?.();
    let retryDelayMs = baseDelayMs * 2 ** attempt;
    try {
      const response = await fetchFn(url, {
        headers: { accept: "application/json" },
        signal: controller.signal,
      });
      if (response.status === 401 || response.status === 403) {
        // No credentials are ever sent, so a private registry will answer the
        // same way on every retry. Give up immediately with a distinguishable
        // error instead of burning the retry budget.
        await response.body?.cancel().catch(() => undefined);
        throw new RegistryAuthError(
          `The registry at ${redactUrl(url)} answered HTTP ${String(response.status)}: it requires authentication, and Flama reads public registries only`,
          { statusCode: response.status, registryUrl: redactUrl(url) },
        );
      }
      if (response.status === 429 || response.status >= 500) {
        lastCause = new Error(`HTTP ${String(response.status)} from ${redactUrl(url)}`);
        retryDelayMs = retryAfterMs(response) ?? baseDelayMs * 2 ** attempt;
        // Discard the body so the connection can be reused.
        await response.body?.cancel().catch(() => undefined);
      } else {
        return response;
      }
    } catch (error: unknown) {
      // An auth failure is a decision, not a retryable attempt.
      if (error instanceof RegistryAuthError) {
        throw error;
      }
      // Running out of time is not a failed attempt: it is the budget being spent.
      if (deadline?.expired() === true) {
        throw deadline.reason;
      }
      lastCause = error;
    } finally {
      deadline?.signal.removeEventListener("abort", onDeadline);
      clearTimeout(timer);
    }
    if (attempt < maxRetries) {
      await delay(retryDelayMs);
    }
  }

  if (deadline?.expired() === true) {
    throw deadline.reason;
  }
  throw new NetworkError(
    // The URL may carry registry credentials (private/mirrored registries), so it is redacted
    // before it reaches an error message. See docs/security-model.md.
    `Request to ${redactUrl(url)} ${isTimeoutError(lastCause) ? "timed out" : "failed"} after ${String(attempts)} attempt(s)`,
    { attempts, registryUrl: redactUrl(url), cause: lastCause },
  );
}

/**
 * Fetches the packument (full package metadata) for a package from the registry.
 *
 * The response is read under the download limits: a packument larger than
 * {@link DEFAULT_MAX_DOWNLOAD_BYTES} or slower than
 * {@link DEFAULT_DOWNLOAD_DEADLINE_MS} is refused rather than read whole.
 *
 * @param name A package name; anything else is refused before any request.
 * @throws {InvalidPackageNameError} When the name is not a package name.
 * @throws {PackageNotFoundError} When the package does not exist (HTTP 404).
 * @throws {RegistryAuthError} When the registry demands credentials.
 * @throws {DownloadLimitError} When the download is too large or too slow.
 * @throws {NetworkError} When all retries are exhausted.
 */
export async function fetchPackument(
  name: string,
  options: ResolverOptions = {},
): Promise<Packument> {
  const deadline = createDownloadDeadline(options.downloadDeadlineMs);
  try {
    return await readPackument(name, options, deadline);
  } finally {
    deadline.cancel();
  }
}

async function readPackument(
  name: string,
  options: ResolverOptions,
  deadline: DownloadDeadline,
): Promise<Packument> {
  assertPackageName(name);
  const registryUrl = options.registryUrl ?? DEFAULT_REGISTRY_URL;
  const url = `${registryUrl}/${encodeURIComponent(name)}`;
  const response = await fetchWithRetry(url, options, deadline);

  if (response.status === 404) {
    throw new PackageNotFoundError(`Package '${name}' was not found in the registry`);
  }
  if (!response.ok) {
    throw new ResolverError(
      `Registry request for '${name}' failed with HTTP ${String(response.status)}`,
    );
  }

  const data: unknown = await parseBoundedJson(response, name, options, deadline);
  if (
    typeof data !== "object" ||
    data === null ||
    !("name" in data) ||
    !("versions" in data) ||
    typeof data["versions"] !== "object"
  ) {
    throw new ResolverError(`Registry returned an invalid packument for '${name}'`);
  }
  return data as Packument;
}

/**
 * Reads a JSON response under the download limits.
 *
 * `response.json()` buffers the whole body, which is exactly what a registry
 * that never stops talking is for. The body is read in chunks and parsed only
 * once it is known to be small enough.
 *
 * @throws {DownloadLimitError} When the body is too large or too slow.
 * @throws {ResolverError} When the body is not the JSON a packument is.
 */
async function parseBoundedJson(
  response: Response,
  name: string,
  options: ResolverOptions,
  deadline: DownloadDeadline,
): Promise<unknown> {
  const bytes = await readBoundedBody(response, {
    maxBytes: options.maxDownloadBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES,
    deadline,
    // The message has to name the half that grew: a record and an archive of the
    // same package are not remotely the same size.
    part: "record",
  });
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch (error: unknown) {
    throw new ResolverError(`Registry returned an invalid packument for '${name}'`, {
      cause: error,
    });
  }
}

/** Integrity algorithms Flama can verify a tarball with. */
const SUPPORTED_INTEGRITY_ALGORITHMS = new Set(["sha512", "sha384", "sha256"]);

/**
 * Splits an SRI-style integrity string such as `sha512-<base64>`.
 *
 * Returns `undefined` when the string is missing, malformed or uses an
 * algorithm Flama will not verify with — the caller treats that as "the
 * integrity of this tarball cannot be proven", never as "nothing to check".
 */
function parseIntegrity(
  integrity: string | undefined,
): { algorithm: string; digest: string } | undefined {
  if (integrity === undefined) {
    return undefined;
  }
  const separator = integrity.indexOf("-");
  if (separator <= 0) {
    return undefined;
  }
  const algorithm = integrity.slice(0, separator).toLowerCase();
  const digest = integrity.slice(separator + 1);
  if (digest.length === 0 || !SUPPORTED_INTEGRITY_ALGORITHMS.has(algorithm)) {
    return undefined;
  }
  return { algorithm, digest };
}

/** Hashes bytes the way an SRI integrity string does. */
function hashOf(bytes: Uint8Array, algorithm: string): string {
  return createHash(algorithm).update(bytes).digest("base64");
}

/**
 * Compares bytes against a required integrity hash.
 *
 * @param source Where the requirement came from, for the error message.
 */
function assertIntegrity(
  name: string,
  version: string,
  bytes: Uint8Array,
  required: string,
  source: string,
): void {
  const parsed = parseIntegrity(required);
  if (parsed === undefined) {
    throw new IntegrityError(
      `Cannot verify '${name}@${version}': the ${source} integrity value '${required}' is missing or uses an unsupported algorithm`,
    );
  }
  const actual = hashOf(bytes, parsed.algorithm);
  if (actual !== parsed.digest) {
    throw new IntegrityError(
      `Integrity mismatch for '${name}@${version}': expected ${parsed.algorithm}-${parsed.digest} (${source}), got ${parsed.algorithm}-${actual}`,
    );
  }
}

/**
 * Downloads the tarball for `name@version` from the registry and extracts it
 * into a fresh temporary directory.
 *
 * The returned {@link ExtractedTarball} names both the directory holding the
 * package and the temporary directory that was created for it; the caller owns
 * the temporary directory and must remove it when it is done (see
 * `removeTempDir`).
 *
 * Integrity is mandatory, never optional:
 *
 * - a version whose `dist.integrity` is missing or unsupported is an error —
 *   Flama will not analyze bytes it cannot prove;
 * - the bytes must match that hash, and must also match
 *   {@link ResolverOptions.expectedIntegrity} when a lockfile supplied one;
 * - a cached tarball is re-hashed against the hash it was stored with before it
 *   is used, and a cached file that fails that check is dropped and re-fetched.
 *
 * One time budget covers the whole download — the packument that names the
 * archive and the archive itself — because a registry that stays just under a
 * bound per response would otherwise spend a fresh budget on every request.
 *
 * @throws {InvalidPackageNameError} When the name is not a package name.
 * @throws {PackageNotFoundError} When the package does not exist.
 * @throws {VersionNotFoundError} When the version is not published.
 * @throws {IntegrityError} When the integrity of the tarball cannot be proven.
 * @throws {UnsafeTarballError} When an archive entry could escape the temp dir.
 * @throws {RegistryAuthError} When the registry demands credentials.
 * @throws {DownloadLimitError} When the download is too large or too slow.
 * @throws {NetworkError} When all retries are exhausted.
 */
export async function fetchPackageTarball(
  name: string,
  version: string,
  options: ResolverOptions = {},
): Promise<ExtractedTarball> {
  assertPackageName(name);
  const ownsCache = options.tarballCache === undefined;
  const cache =
    options.tarballCache ??
    openTarballCache({
      ...(options.cacheDir === undefined ? {} : { cacheDir: options.cacheDir }),
      ...(options.onWarning === undefined ? {} : { onWarning: options.onWarning }),
    });
  const deadline = createDownloadDeadline(options.downloadDeadlineMs);
  try {
    const cached = await reuseCachedTarball(name, version, cache, options);
    if (cached !== undefined) {
      return cached;
    }

    // The packument is read under the same deadline as the archive: one package
    // download is both requests, and each must not start a budget of its own.
    const packument = await readPackument(name, options, deadline);
    // Exact version first, then dist-tags (e.g. "latest") as a convenience.
    const entry = packument.versions[version] ?? resolveByDistTag(packument, version);
    const tarballUrl = entry?.dist?.tarball;
    if (entry === undefined || tarballUrl === undefined) {
      throw new VersionNotFoundError(
        `Version '${version}' of package '${name}' was not found in the registry`,
      );
    }

    const response = await fetchWithRetry(tarballUrl, options, deadline);
    if (!response.ok) {
      throw new ResolverError(
        `Download of '${name}@${version}' failed with HTTP ${String(response.status)}`,
      );
    }
    const bytes = await readBoundedBody(response, {
      maxBytes: options.maxDownloadBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES,
      deadline,
      part: "archive",
    });

    // The published hash is the one that proves what the registry shipped. A
    // missing or unsupported value is an error: the check is not skipped.
    const published = entry.dist?.integrity;
    if (parseIntegrity(published) === undefined) {
      throw new IntegrityError(
        `The registry publishes no usable integrity hash for '${name}@${version}', so the tarball cannot be verified; refusing to analyze unverified bytes`,
      );
    }
    assertIntegrity(name, version, bytes, published ?? "", "published by the registry");
    if (options.expectedIntegrity !== undefined) {
      assertIntegrity(name, version, bytes, options.expectedIntegrity, "recorded in the lockfile");
    }

    cache.store(name, version, bytes, published, redactUrl(tarballUrl));
    // Extract the verified bytes themselves, so nothing is re-read from a cache
    // path that another process could have swapped in the meantime.
    return await extractVerifiedBytesToTempDir(bytes);
  } finally {
    deadline.cancel();
    if (ownsCache) {
      cache.close();
    }
  }
}

/**
 * Serves `name@version` from the tarball cache when it can be proven intact.
 *
 * Returns `undefined` on a miss, on a missing file, when no integrity hash was
 * recorded, or when the re-check fails — in the last case the entry is dropped
 * so the next run fetches it again.
 */
async function reuseCachedTarball(
  name: string,
  version: string,
  cache: TarballCache,
  options: ResolverOptions,
): Promise<ExtractedTarball | undefined> {
  const cached = cache.get(name, version);
  if (cached === undefined || !isReadableFile(cached.path)) {
    return undefined;
  }
  const parsed = parseIntegrity(cached.integrity);
  if (parsed === undefined) {
    options.onWarning?.(
      `Cached tarball for '${name}@${version}' has no usable integrity hash; re-downloading it`,
    );
    return undefined;
  }
  const bytes = new Uint8Array(await readFile(cached.path));
  if (hashOf(bytes, parsed.algorithm) !== parsed.digest) {
    options.onWarning?.(
      `Cached tarball for '${name}@${version}' failed its integrity re-check; re-downloading it`,
    );
    cache.drop(name, version);
    return undefined;
  }
  if (options.expectedIntegrity !== undefined) {
    assertIntegrity(name, version, bytes, options.expectedIntegrity, "recorded in the lockfile");
  }
  return await extractTarballToTempDir(cached.path);
}

/** Resolves a dist-tag such as `latest` to its version entry, if present. */
function resolveByDistTag(packument: Packument, tag: string): PackumentVersion | undefined {
  const tags = packument["dist-tags"];
  if (tags === undefined) {
    return undefined;
  }
  const target = Object.hasOwn(tags, tag) ? tags[tag] : undefined;
  return target === undefined ? undefined : packument.versions[target];
}

interface LockfilePackagesEntry {
  readonly version?: string;
}

/** Extracts a package's version from a package-lock.json (v1, v2 and v3 shapes). */
export function versionFromLockfile(lockfile: unknown, packageName: string): string | undefined {
  if (typeof lockfile !== "object" || lockfile === null) {
    return undefined;
  }
  const lock = lockfile as {
    lockfileVersion?: number;
    packages?: Record<string, LockfilePackagesEntry>;
    dependencies?: Record<string, LockfilePackagesEntry>;
  };

  // lockfileVersion 2 and 3 use the "packages" map keyed by node_modules path.
  const packagesEntry = lock.packages?.[`node_modules/${packageName}`];
  if (typeof packagesEntry?.version === "string") {
    return packagesEntry.version;
  }
  // lockfileVersion 1 (and the flat "dependencies" map kept by v2/v3).
  const depEntry = lock.dependencies?.[packageName];
  if (typeof depEntry?.version === "string") {
    return depEntry.version;
  }
  return undefined;
}

/**
 * Detects the installed version of `packageName` for a local project.
 *
 * Walks up from `options.cwd` (default: `process.cwd()`) looking for
 * `node_modules/<packageName>/package.json`; if not found, falls back to the
 * `package-lock.json` entries in the same directories.
 *
 * @throws {PackageNotFoundError} When no installed version can be detected.
 */
export async function getInstalledVersion(
  packageName: string,
  options: ResolverOptions = {},
): Promise<string> {
  let dir = resolve(options.cwd ?? process.cwd());
  const segments = packageName.split("/");

  for (;;) {
    const pkgJsonPath = join(dir, "node_modules", ...segments, "package.json");
    if (existsSync(pkgJsonPath)) {
      const manifest: unknown = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
      if (
        typeof manifest === "object" &&
        manifest !== null &&
        typeof (manifest as { version?: unknown }).version === "string"
      ) {
        return (manifest as { version: string }).version;
      }
    }

    const lockPath = join(dir, "package-lock.json");
    if (existsSync(lockPath)) {
      const version = versionFromLockfile(JSON.parse(readFileSync(lockPath, "utf8")), packageName);
      if (version !== undefined) {
        return version;
      }
    }

    const parent = dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }

  throw new PackageNotFoundError(
    `No installed version of '${packageName}' found from '${resolve(options.cwd ?? process.cwd())}'`,
  );
}
