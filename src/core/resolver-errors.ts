/**
 * Failures raised while fetching a package from the registry.
 *
 * Kept in their own module so every layer — the registry client, the package
 * source, the analyzer — can classify a failure without importing the registry
 * client itself, and so nothing here can open a socket or touch the disk.
 *
 * The classification matters because the answers differ: an unreachable or
 * private registry means "nothing is known" (inconclusive), while a tarball
 * whose integrity cannot be proven means "what was fetched must not be
 * trusted" (an error, never a skipped check).
 */

/** Base class for every failure the registry layer raises. */
export class ResolverError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ResolverError";
  }
}

/** The package name is not in the registry, or is not installed locally. */
export class PackageNotFoundError extends ResolverError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PackageNotFoundError";
  }
}

/** The package exists but the requested version does not. */
export class VersionNotFoundError extends ResolverError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "VersionNotFoundError";
  }
}

/**
 * The registry could not be reached, answered `429`/`5xx` after every retry,
 * or answered with something Flama cannot act on.
 */
export class NetworkError extends ResolverError {
  /** How many HTTP attempts were made before giving up. */
  readonly attempts: number;
  /** The registry URL, already redacted so it carries no credentials. */
  readonly registryUrl: string | undefined;

  constructor(
    message: string,
    options: { attempts?: number; registryUrl?: string; cause?: unknown } = {},
  ) {
    super(message, options);
    this.name = "NetworkError";
    this.attempts = options.attempts ?? 0;
    this.registryUrl = options.registryUrl;
  }
}

/**
 * The registry answered `401 Unauthorized` or `403 Forbidden`.
 *
 * Flama has no credentials — it reads public metadata and public tarballs
 * only — so a private or token-gated registry cannot be inspected. Callers
 * report this as inconclusive rather than as a failure, because nothing at all
 * is known about the package: it is not the same as "the version does not
 * exist", and it must never be reported as safe.
 */
export class RegistryAuthError extends ResolverError {
  readonly statusCode: number;
  /** The registry URL, already redacted so it carries no credentials. */
  readonly registryUrl: string | undefined;

  constructor(
    message: string,
    options: { statusCode: number; registryUrl?: string; cause?: unknown } = { statusCode: 401 },
  ) {
    super(message, { cause: options.cause });
    this.name = "RegistryAuthError";
    this.statusCode = options.statusCode;
    this.registryUrl = options.registryUrl;
  }
}

/**
 * The tarball's integrity cannot be proven.
 *
 * Raised when the registry publishes no usable integrity hash, when the
 * downloaded bytes do not match the published hash, when the bytes do not match
 * the hash recorded in the lockfile, or when a cached tarball fails its own
 * re-check. Never a reason to skip the check and carry on.
 */
export class IntegrityError extends ResolverError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "IntegrityError";
  }
}

/**
 * A tarball contains an entry that must not be extracted.
 *
 * Paths such as `../evil` or `/etc/passwd`, links, and anything else that would
 * place a file outside the extraction directory are refused before a single
 * byte is written.
 */
export class UnsafeTarballError extends ResolverError {
  /** Name of the offending entry, as published by the registry. */
  readonly entryName: string;
  /** Why the entry was refused, for the user-facing message. */
  readonly reason: string;

  constructor(message: string, options: { entryName: string; reason: string; cause?: unknown }) {
    super(message, options);
    this.name = "UnsafeTarballError";
    this.entryName = options.entryName;
    this.reason = options.reason;
  }
}
