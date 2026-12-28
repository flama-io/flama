/**
 * Package source: where the bytes of a package version come from.
 *
 * The analyzer needs a directory holding exactly one version of a package.
 * There are three places that can provide it, in this order:
 *
 * 1. `--candidate-dir`, handled by the caller (an explicit override of the
 *    target side, never a registry request);
 * 2. the local `node_modules` — searched in `cwd` and then in every ancestor
 *    directory, since a workspace hoists most packages to the root (checked
 *    against the package's own manifest, not by trusting a path);
 * 3. the registry — downloaded, integrity-checked and extracted into a private
 *    temporary directory that the caller must remove with
 *    {@link releasePackage}.
 *
 * A version that is *not* installed therefore never silently degrades to
 * "whatever is on disk": either the exact version arrives from the registry, or
 * the caller gets a failure it can report. And because the registry is a real
 * fallback, `node_modules` is only needed for the side whose version is not
 * known yet.
 *
 * Nothing here invents an API surface: a failure to obtain the package is a
 * failure, never an empty result that could be compared as "no changes".
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { ResolverError } from "./resolver-errors.js";
import { assertPackageName } from "./package-name.js";
import { fetchPackageTarball, type ResolverOptions, type TarballCache } from "./resolver.js";
import { removeTempDir, type ExtractedTarball } from "./tarball-extract.js";

/** Which side of the comparison is being resolved. */
export type PackagePhase = "current" | "target";

/**
 * Where a resolved package came from.
 *
 * Worth reporting: a comparison of two `node_modules` copies says something
 * different from a comparison of two published tarballs.
 */
export type PackageOrigin = "node_modules" | "registry";

/** One resolved package directory. */
export interface PackageResolution {
  /** Directory holding the package: its `package.json` sits directly inside. */
  readonly packageDir: string;
  readonly origin: PackageOrigin;
  /**
   * Private extraction directory holding `packageDir`, when the package was
   * downloaded. The caller must hand this to {@link releasePackage}; it is
   * removed as soon as the comparison is done.
   */
  readonly tempDir?: string;
}

/** Everything the package source needs to know. */
export interface PackageSourceOptions {
  /** Directory whose `node_modules` and lockfile are read. Defaults to `cwd`. */
  readonly cwd?: string;
  /** Base registry URL. */
  readonly registryUrl?: string;
  /** Cache of downloaded tarballs and their integrity hashes. */
  readonly tarballCache?: TarballCache;
  /** Directory the tarball cache lives in. */
  readonly cacheDir?: string;
  /** Per-request timeout in milliseconds. */
  readonly timeoutMs?: number;
  /** How often a network failure is retried before giving up. */
  readonly maxRetries?: number;
  /** Delay between the first and second attempt, in milliseconds. */
  readonly baseDelayMs?: number;
  /** Most bytes one download may be; see `download-limits.ts`. */
  readonly maxDownloadBytes?: number;
  /** Overall time budget for one download, in milliseconds. */
  readonly downloadDeadlineMs?: number;
  /**
   * Never contact the network, even when a version is missing locally.
   *
   * Used by `FLAMA_OFFLINE=1` and by the test suite, which points at a
   * local fake registry (or none at all) instead of registry.npmjs.org. A
   * missing package stays a reported failure — offline mode never turns into a
   * pass.
   */
  readonly offline?: boolean;
  /** Reports recoverable conditions (cache failures, unparsable lockfile). */
  readonly onWarning?: (message: string) => void;
}

/** An entry of a lockfile that can carry an integrity hash. */
interface LockfileEntry {
  readonly version?: string;
  readonly integrity?: string;
  readonly resolved?: string;
}

/**
 * The integrity hash a lockfile pins for `name` at `version`.
 *
 * Returns `undefined` when there is no lockfile, no entry for the package, or —
 * importantly — when the entry describes a *different* version: a lockfile
 * pinned for 4.1.0 says nothing trustworthy about 5.0.0, and applying its hash
 * to the wrong tarball would fail the download for the wrong reason.
 *
 * Only the top-level `node_modules/<name>` entry is honoured. A nested copy of
 * the package has its own integrity hash at its own path, and guessing which
 * one applies would be worse than not checking.
 */
export function lockfileIntegrityFor(
  cwd: string,
  name: string,
  version: string,
  onWarning?: (message: string) => void,
): string | undefined {
  // Walk up: the lockfile belongs to the project, not to the current directory,
  // and a package may be verified from inside a subdirectory.
  let directory = resolve(cwd);
  const root = dirname(directory);
  for (;;) {
    const lockfilePath = join(directory, "package-lock.json");
    if (existsSync(lockfilePath)) {
      return readLockfileIntegrity(lockfilePath, name, version, onWarning);
    }
    if (directory === root) {
      return undefined;
    }
    directory = dirname(directory);
  }
}

/** Reads one lockfile and returns the pinned integrity hash, if it matches. */
function readLockfileIntegrity(
  lockfilePath: string,
  name: string,
  version: string,
  onWarning?: (message: string) => void,
): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(lockfilePath, "utf8")) as unknown;
  } catch {
    onWarning?.(
      `Lockfile ${lockfilePath} could not be read; the download is checked against the registry's integrity hash only.`,
    );
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return undefined;
  }
  const lockfile = parsed as {
    packages?: Record<string, LockfileEntry>;
    dependencies?: Record<string, LockfileEntry>;
  };

  const entries: readonly (LockfileEntry | undefined)[] = [
    lockfile.packages?.[`node_modules/${name}`],
    lockfile.dependencies?.[name],
  ];
  for (const entry of entries) {
    if (entry === undefined || typeof entry !== "object") {
      continue;
    }
    if (entry.version !== version) {
      continue;
    }
    const integrity = entry.integrity;
    if (typeof integrity === "string" && integrity.trim() !== "") {
      return integrity;
    }
    // The lockfile pins this version but carries no hash: that is a gap in the
    // verification data, not a licence to skip. The download still has to be
    // checked against whatever the registry advertises, and the resolver
    // reports a missing hash as an error rather than an unchecked download.
    return undefined;
  }
  return undefined;
}

/**
 * Resolves `name@version` to a directory, downloading it when it is not
 * installed.
 *
 * A local copy of a *different* version is not the requested package, so it is
 * replaced by a download. That is the normal case on a pull request: once its
 * dependencies are installed, `node_modules` holds the new version, and the old
 * one has to come from the registry.
 *
 * @throws ResolverError when the package cannot be obtained at all, including
 *   when the name is not a package name — which is refused here, before
 *   anything on disk is walked for it or any request is made with it.
 */
export async function resolvePackage(
  name: string,
  version: string,
  phase: PackagePhase,
  options: PackageSourceOptions = {},
): Promise<PackageResolution> {
  // First, and before the name is joined into a `node_modules` path or a
  // registry URL: the name comes from the lockfile diff, which is pull request
  // content. A name that is not a name is refused, not sanitised.
  assertPackageName(name);
  const cwd = resolve(options.cwd ?? process.cwd());
  const localDir = findInstalledVersion(name, cwd);

  // A corrupt manifest is handed over as it is, so the comparison reports it.
  const corrupt =
    phase === "current" && localDir !== undefined && readDeclaredVersion(localDir) === undefined;
  if (localDir !== undefined && (corrupt || isSameVersion(localDir, version))) {
    return { packageDir: localDir, origin: "node_modules" };
  }

  const localHint =
    localDir === undefined
      ? `'${name}' is not installed`
      : `the installed copy declares ${readDeclaredVersion(localDir) ?? "an unreadable version"}`;

  if (options.offline === true) {
    throw new ResolverError(
      `Cannot resolve ${name}@${version}: ${localHint}, and no network access is allowed (FLAMA_OFFLINE=1). ` +
        "The package was not compared.",
    );
  }

  const expectedIntegrity = lockfileIntegrityFor(cwd, name, version, options.onWarning);

  options.onWarning?.(
    expectedIntegrity === undefined
      ? `Downloading ${name}@${version} from the registry: it is not installed at that version.`
      : `Downloading ${name}@${version} from the registry, pinned to the lockfile's integrity hash.`,
  );

  const tarballOptions: ResolverOptions = {
    ...(options.registryUrl === undefined ? {} : { registryUrl: options.registryUrl }),
    ...(options.cacheDir === undefined ? {} : { cacheDir: options.cacheDir }),
    ...(options.tarballCache === undefined ? {} : { tarballCache: options.tarballCache }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.maxRetries === undefined ? {} : { maxRetries: options.maxRetries }),
    ...(options.baseDelayMs === undefined ? {} : { baseDelayMs: options.baseDelayMs }),
    ...(options.maxDownloadBytes === undefined
      ? {}
      : { maxDownloadBytes: options.maxDownloadBytes }),
    ...(options.downloadDeadlineMs === undefined
      ? {}
      : { downloadDeadlineMs: options.downloadDeadlineMs }),
    ...(expectedIntegrity === undefined ? {} : { expectedIntegrity }),
  };

  let extracted: ExtractedTarball;
  try {
    extracted = await fetchPackageTarball(name, version, tarballOptions);
  } catch (cause) {
    throw new ResolverError(
      `Cannot resolve ${name}@${version}: ${localHint}; the download failed (${describeCause(cause)}). ` +
        "The package was not compared.",
      { cause },
    );
  }

  return { packageDir: extracted.packageDir, origin: "registry", tempDir: extracted.tempDir };
}

/**
 * Removes the temporary directory a download was extracted into.
 *
 * Downloads live in private directories under the OS temp directory; leaving
 * them behind would leak one directory per verified package into `/tmp`.
 * Removal failures are not worth failing a verification over, and
 * `removeTempDir` already retries and never throws.
 */
export function releasePackage(resolution: PackageResolution | undefined): void {
  if (resolution?.tempDir !== undefined) {
    // `removeTempDir` retries and never throws: a leftover directory is not
    // worth turning a finished comparison into a failure.
    removeTempDir(resolution.tempDir);
  }
}

/**
 * Returns the nearest installed copy of `name` below `cwd`, or `undefined`.
 *
 * Walks up to the filesystem root, exactly like the version reader in
 * `src/commands/verify.ts`: in a workspace the package usually sits in an
 * ancestor's `node_modules`, and a run started from `packages/app` must find it
 * there instead of declaring the version missing and going to the network — or
 * failing outright under `FLAMA_OFFLINE=1`.
 *
 * The nearest copy wins: an ancestor's `node_modules` is the hoisted fallback,
 * not a replacement for a closer one.
 */
function findInstalledVersion(name: string, cwd: string): string | undefined {
  const segments = name.split("/");
  let directory = resolve(cwd);
  for (;;) {
    const packageDir = join(directory, "node_modules", ...segments);
    if (existsSync(join(packageDir, "package.json"))) {
      return packageDir;
    }
    const parent = dirname(directory);
    if (parent === directory) {
      return undefined;
    }
    directory = parent;
  }
}

/** The version a package directory declares, or `undefined` if unreadable. */
function readDeclaredVersion(packageDir: string): string | undefined {
  try {
    const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as {
      version?: unknown;
    };
    return typeof manifest.version === "string" ? manifest.version : undefined;
  } catch {
    return undefined;
  }
}

/** Loose version comparison used only to decide "is this the copy I asked for". */
function isSameVersion(packageDir: string, version: string): boolean {
  return readDeclaredVersion(packageDir) === version;
}

/** A short, credential-free explanation of a failure. */
function describeCause(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause);
  return message.replace(/\s+/g, " ").trim();
}
