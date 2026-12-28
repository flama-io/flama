/**
 * Verification analyzer — orchestrates the full verification pipeline.
 *
 * `verifyUpgrade` is the entry point the CLI command calls. It runs, in
 * order:
 *
 * 1. **Cache lookup** — a previously stored verification result for the
 *    same (package, current version, target version) triple short-circuits
 *    the whole pipeline (unless `skipCache` is set).
 * 2. **Package resolution** — locates the directory of both the current and
 *    the candidate version (`./package-source.js`). `node_modules` is used
 *    when it holds exactly the requested version; otherwise that version is
 *    downloaded from the registry, integrity-checked, and extracted into a
 *    private temporary directory that is removed again afterwards. Tests and
 *    callers can override the directories via `packageDirs`.
 * 3. **Surface extraction** — extracts the API surface of both versions,
 *    consulting the per-version surface cache before doing any extraction
 *    and storing freshly extracted surfaces afterwards.
 * 4. **Comparison** — compares the two surfaces with the comparator.
 * 5. **Verdict** — an upgrade is only reported `'safe'` when the comparison
 *    actually covered something. Anything that could not be compared
 *    (same version on both sides, a package version that does not match what
 *    was asked for, an empty or partially extracted surface, a type the
 *    extractor could not read, a registry that is private or unreachable)
 *    makes the whole result `'inconclusive'`, with one reason per gap.
 *    `'unsafe'` still wins when breakage was found.
 * 6. **Result caching** — stores the completed result so repeat runs are
 *    instant. Cached payloads are stamped with the analyzer version, so a
 *    result produced by older extraction logic is never reused.
 *
 * Errors are never thrown to the caller: resolution failures, extraction
 * (parse) errors, and storage failures are caught and returned as a
 * `VerificationResult` whose verdict is `{ outcome: "error", message }` — or
 * `'inconclusive'` when nothing at all could be learned about the package
 * because the registry would not answer.
 */

import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

import { describeSurroundings, nodeModulesFor, placeAmongDependencies } from "./surroundings.js";
import { ANALYZER_VERSION } from "../analyzer-version.js";
import { getDatabase } from "../storage/database.js";
import {
  getCachedSurface,
  getCachedVerification,
  setCachedSurface,
  setCachedVerification,
  type JsonValue,
} from "../storage/cache.js";
import type { Database } from "../storage/database.js";
import { buildInconclusiveMessage } from "./inconclusive.js";
import { compareSurfaces, isBreakingChange } from "./comparator.js";
import { extractApiSurface, extractJavaScriptSurface } from "./extractor.js";
import { UNKNOWN_VALUE } from "./js-surface.js";
import {
  releasePackage,
  resolvePackage,
  type PackageResolution,
  type PackagePhase,
  type PackageSourceOptions,
} from "./package-source.js";
import {
  DownloadLimitError,
  InvalidPackageNameError,
  NetworkError,
  RegistryAuthError,
  ResolverError,
} from "./resolver-errors.js";
import type { TarballCache } from "./resolver.js";
import type {
  ApiSurface,
  BreakingChange,
  ComparisonSide,
  InconclusiveReason,
  SkippedExport,
  VerificationResult,
} from "../types.js";

/** Options accepted by {@link verifyUpgrade}. */
export interface VerifyOptions {
  /** Bypass cache reads and writes; always re-extract and re-compare. */
  readonly skipCache?: boolean;
  /** Emit pipeline progress messages on stderr. */
  readonly verbose?: boolean;
  /**
   * Directory to start the `node_modules` search from.
   *
   * @defaultValue `process.cwd()`
   */
  readonly cwd?: string;
  /**
   * Explicit package directories, bypassing the `node_modules` resolver and
   * any registry download.
   *
   * Used by integration tests to simulate the installed and candidate
   * versions with fixture packages.
   */
  readonly packageDirs?: {
    readonly current?: string;
    readonly target?: string;
  };
  /**
   * Directory to use as the candidate package, instead of resolving the
   * candidate version from `node_modules` or the registry.
   *
   * Pointing it at a directory (a freshly extracted tarball, a `git worktree`,
   * a vendored copy, ...) verifies a candidate that is not installed. Only the
   * candidate phase is affected: the installed version is still read from
   * `node_modules`, or downloaded when it is not installed there.
   *
   * The directory is trusted as-is: Flama does not check that its
   * `package.json` declares the requested version. The comparison itself is
   * unchanged — everything the analyzer would check is still checked.
   *
   * Known limitation: API surfaces are cached per (package, version), so a
   * candidate directory whose contents differ from an installed copy of the
   * same version can collide with that cache entry. Verify against a
   * different version, or use `--skip-cache` / a fresh `FLAMA_CACHE_DIR`,
   * when comparing against such a directory.
   */
  readonly candidateDir?: string;
  /**
   * SQLite database to use for the cache.
   *
   * When omitted, the process-wide default database is used. The caller
   * remains responsible for closing an injected database.
   */
  readonly db?: Database;
  /** Registry base URL for downloads; defaults to npm. */
  readonly registryUrl?: string;
  /** Cache directory for downloaded tarballs. */
  readonly cacheDir?: string;
  /**
   * Per-registry-request timeout in milliseconds. Only affects runs that
   * download something.
   */
  readonly timeoutMs?: number;
  /**
   * How often a network failure is retried before it is reported. Only affects
   * runs that download something.
   */
  readonly maxRetries?: number;
  /** Delay between the first and second attempt, in milliseconds. */
  readonly baseDelayMs?: number;
  /**
   * Most bytes one download may be, in total. Defaults to
   * {@link DEFAULT_MAX_DOWNLOAD_BYTES} (`download-limits.ts`); a response over
   * it is refused, not read, and the check reports `unknown`.
   */
  readonly maxDownloadBytes?: number;
  /**
   * Overall time budget for one package download, in milliseconds: the
   * packument and the archive share it. Defaults to
   * {@link DEFAULT_DOWNLOAD_DEADLINE_MS} (`download-limits.ts`).
   */
  readonly downloadDeadlineMs?: number;
  /**
   * Never contact the network: a version that is not installed becomes a
   * reported failure instead of a download. Set by `FLAMA_OFFLINE=1`.
   */
  readonly offline?: boolean;
  /**
   * Tarball cache for downloads; one is opened per download when omitted.
   * Sharing a cache across a multi-package run avoids re-downloading.
   */
  readonly tarballCache?: TarballCache;
  /**
   * Called with a human-readable note about recoverable conditions (a degraded
   * tarball cache, a lockfile that could not be read, a download that started).
   */
  readonly onWarning?: (message: string) => void;
}

/** Reads the `version` field from a package.json, or `undefined` when unusable. */
async function readManifestVersion(manifestPath: string): Promise<string | undefined> {
  const parsed: unknown = JSON.parse(await readFile(manifestPath, "utf8"));
  if (typeof parsed === "object" && parsed !== null) {
    const version = (parsed as { version?: unknown }).version;
    if (typeof version === "string" && version.length > 0) {
      return version;
    }
  }
  return undefined;
}

/** Logger that writes to stderr so stdout stays available for JSON output. */
interface Logger {
  log(message: string): void;
}

function createLogger(verbose: boolean): Logger {
  return {
    log(message: string) {
      if (verbose) {
        process.stderr.write(`[flama] ${message}\n`);
      }
    },
  };
}

/**
 * Type guard for a cached verification payload.
 *
 * Cache rows can be written by older versions or be hand-edited, so the
 * shape is re-checked before trusting the stored result.
 */
function isVerificationResult(value: unknown): value is VerificationResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Partial<VerificationResult>;
  return (
    typeof candidate.packageName === "string" &&
    typeof candidate.currentVersion === "string" &&
    typeof candidate.candidateVersion === "string" &&
    typeof candidate.verdict === "object" &&
    candidate.verdict !== null &&
    "outcome" in candidate.verdict &&
    typeof candidate.verdict.outcome === "string" &&
    Array.isArray(candidate.breakingChanges)
  );
}

/** Type guard for a cached API surface payload. */
function isApiSurface(value: unknown): value is ApiSurface {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Partial<ApiSurface>;
  return (
    typeof candidate.packageName === "string" &&
    typeof candidate.version === "string" &&
    Array.isArray(candidate.exports) &&
    // Surfaces written before the extractor reported its gaps carry no
    // `skipped` list; they cannot be trusted and must be re-extracted.
    Array.isArray(candidate.skipped)
  );
}

/**
 * Wraps a payload in the cache envelope.
 *
 * Every cached surface and verdict is stamped with the analyzer version that
 * produced it, so entries written by older extraction logic are never reused
 * (see `ANALYZER_VERSION`). The surroundings are what the package was read among:
 * its types read differently next to other dependencies.
 */
function wrapCacheEntry(payload: unknown, surroundings: string): JsonValue {
  return { analyzerVersion: ANALYZER_VERSION, surroundings, value: payload as JsonValue };
}

/**
 * Unwraps a cache envelope, returning `null` for anything that is not a
 * payload produced by the current analyzer version and passes `isValid`.
 *
 * Entries written by another analyzer version are a miss, not an error: the
 * caller re-extracts and overwrites them.
 */
function unwrapCacheEntry<T>(
  stored: JsonValue,
  surroundings: string,
  isValid: (value: unknown) => value is T,
): T | null {
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) {
    return null;
  }
  const entry = stored as { analyzerVersion?: unknown; surroundings?: unknown; value?: unknown };
  if (entry.analyzerVersion !== ANALYZER_VERSION || entry.surroundings !== surroundings) {
    return null;
  }
  const payload: unknown = entry.value;
  if (payload === undefined || !isValid(payload)) {
    return null;
  }
  return payload;
}

/** Reads the version a package directory declares, or `undefined` when unreadable. */
async function declaredVersionOf(packageDir: string): Promise<string | undefined> {
  try {
    return await readManifestVersion(join(packageDir, "package.json"));
  } catch {
    return undefined;
  }
}

/**
 * The entries in a surface whose type the extractor could not read.
 *
 * They are kept apart from the other skipped exports because "this export
 * could not be typed" is a different gap from "this export form is not
 * extracted yet": both block a `safe` verdict, but the first is a problem
 * with the package's own declarations, while the second is one the extractor
 * can fix.
 */
function unreadableExports(surface: ApiSurface): readonly SkippedExport[] {
  return surface.skipped.filter((skipped) => skipped.kind === "unreadable-type");
}

/**
 * Whether a surface was read completely, so far as the reader could tell.
 *
 * A part that could not be read — a declaration file with no permissions, a
 * `/// <reference>` to a file that was never shipped, a type the compiler could
 * not render — leaves the reader knowing less than the package declares.
 */
function surfaceWasFullyRead(surface: ApiSurface): boolean {
  // In JavaScript any gap may hide a name: exports can be added in a loop.
  return surface.basis === "javascript"
    ? surface.skipped.length === 0
    : unreadableExports(surface).length === 0;
}

/**
 * Whether a change is only that a value could be read on one side and not on the
 * other, as when an export starts to come from a dependency.
 */
function involvesUnknownValue(change: BreakingChange): boolean {
  return (
    change.category === "modified" &&
    [change.before, change.after].some(
      (api) => api.kind === "constant" && api.valueType === UNKNOWN_VALUE,
    )
  );
}

/**
 * Splits the breaking changes into the ones the comparison proved and the ones
 * it only appeared to prove.
 *
 * "This export was removed" is a claim about the candidate, and it can only be
 * made when nothing about the candidate went unread. A package whose declarations
 * could not all be read would otherwise look like it removed everything it never
 * showed — exactly the wrong answer for a package that ships types only, whose
 * entry references a file that is not there. Those removals are dropped and the
 * gaps in the comparison are reported instead: the run then says "cannot tell"
 * rather than "breaking".
 *
 * Changes that are not removals survive: a signature that changed or a member
 * that was narrowed was seen on both sides, whatever else was unread.
 */
function provenBreakingChanges(
  breaking: readonly BreakingChange[],
  targetSurface: ApiSurface,
): readonly BreakingChange[] {
  const known =
    targetSurface.basis === "javascript"
      ? breaking.filter((change) => !involvesUnknownValue(change))
      : breaking;
  if (surfaceWasFullyRead(targetSurface)) {
    return known;
  }
  return known.filter((change) => change.category !== "removed");
}

/** Whether the version number announces a breaking change: `1.x -> 2`, `0.1 -> 0.2`. */
function isBreakingRelease(from: string, to: string): boolean {
  const significant = (version: string): string => {
    const [major = "", minor = "", patch = ""] = version.split(/[.+-]/);
    if (major !== "0") return major;
    return minor !== "0" ? `0.${minor}` : `0.0.${patch}`;
  };
  return significant(from) !== significant(to);
}

/**
 * Collects every reason this comparison did not prove anything.
 *
 * An empty array means the comparison was complete: both versions were read,
 * both surfaces were fully extracted and comparable, and every type could be
 * read. Anything else is reported so the caller cannot mistake it for a pass.
 */
function collectInconclusiveReasons(context: {
  readonly currentVersion: string;
  readonly targetVersion: string;
  readonly currentSurface: ApiSurface;
  readonly targetSurface: ApiSurface;
  readonly installedVersion: string | undefined;
  readonly candidateVersion: string | undefined;
}): InconclusiveReason[] {
  const reasons: InconclusiveReason[] = [];

  if (context.currentVersion === context.targetVersion) {
    reasons.push({ kind: "same-version", version: context.currentVersion });
  }

  const versionChecks: ReadonlyArray<{
    readonly side: ComparisonSide;
    readonly expected: string;
    readonly actual: string | undefined;
  }> = [
    { side: "installed", expected: context.currentVersion, actual: context.installedVersion },
    { side: "candidate", expected: context.targetVersion, actual: context.candidateVersion },
  ];
  for (const check of versionChecks) {
    if (check.actual !== undefined && check.actual !== check.expected) {
      reasons.push({
        kind: "version-mismatch",
        side: check.side,
        expected: check.expected,
        actual: check.actual,
      });
    }
  }

  if (
    context.targetSurface.basis === "javascript" &&
    isBreakingRelease(context.currentVersion, context.targetVersion)
  ) {
    reasons.push({
      kind: "breaking-release",
      from: context.currentVersion,
      to: context.targetVersion,
    });
  }

  const surfaces: ReadonlyArray<{ readonly side: ComparisonSide; readonly surface: ApiSurface }> = [
    { side: "installed", surface: context.currentSurface },
    { side: "candidate", surface: context.targetSurface },
  ];
  for (const { side, surface } of surfaces) {
    if (surface.exports.length === 0) {
      reasons.push({ kind: "empty-surface", side });
    }
    for (const skipped of surface.skipped) {
      if (skipped.kind === "unreadable-type") {
        continue; // reported as its own, more specific reason below
      }
      reasons.push({ kind: "skipped-export", side, name: skipped.name, skipped: skipped.kind });
    }
    for (const skipped of unreadableExports(surface)) {
      reasons.push({ kind: "unreadable-type", side, name: skipped.name });
    }
  }

  return reasons;
}

/**
 * Derives the verdict for a comparison that produced `breaking` changes.
 *
 * Found breakage outranks everything: if a breaking change was seen, the
 * result is `'unsafe'` even when other parts of the API were not compared.
 * Otherwise any gap in the comparison makes the result `'inconclusive'`, and
 * only a complete comparison with no breakage is `'safe'`.
 */
function deriveVerdict(
  packageName: string,
  currentVersion: string,
  targetVersion: string,
  breakingCount: number,
  reasons: readonly InconclusiveReason[],
): VerificationResult["verdict"] {
  if (breakingCount > 0) {
    return { outcome: "unsafe", breakingChangeCount: breakingCount };
  }
  if (reasons.length > 0) {
    return {
      outcome: "inconclusive",
      reasons,
      message: buildInconclusiveMessage(packageName, currentVersion, targetVersion, reasons),
    };
  }
  return { outcome: "safe" };
}

/**
 * Verifies that upgrading `packageName` from `currentVersion` to
 * `targetVersion` is safe for existing callers.
 *
 * Runs the full pipeline (cache lookup, resolution, extraction,
 * comparison, result caching) and always resolves: failures are reported
 * as an `'error'` verdict with a user-friendly message instead of being
 * thrown.
 */
export async function verifyUpgrade(
  packageName: string,
  currentVersion: string,
  targetVersion: string,
  options: VerifyOptions = {},
): Promise<VerificationResult> {
  const logger = createLogger(options.verbose ?? false);
  const skipCache = options.skipCache ?? false;
  // The caller owns the database lifecycle: when no db is injected we use the
  // process-wide singleton and deliberately never close it here, so later
  // calls in the same process (e.g. multi-package verify runs) keep working.
  const db = options.db ?? getDatabase();
  const resolveDir = createDirectoryResolver(options);
  // Every downloaded package owns a private directory that has to go away once
  // its surface has been read — including on the failure paths.
  const downloads: PackageResolution[] = [];
  // Directories named by the caller are compared exactly as they are.
  const nodeModules =
    options.packageDirs === undefined
      ? nodeModulesFor(packageName, options.cwd ?? process.cwd())
      : undefined;

  try {
    const surroundings = describeSurroundings(nodeModules);
    if (!skipCache) {
      const cached = getCachedVerification(db, packageName, currentVersion, targetVersion);
      if (cached !== null) {
        const stored = unwrapCacheEntry(cached.result, surroundings, isVerificationResult);
        if (stored !== null) {
          logger.log(
            `Cache hit for ${packageName}@${currentVersion} -> ${targetVersion} (verified ${cached.verifiedAt})`,
          );
          return stored;
        }
        logger.log(`Ignoring stale cached verdict for ${packageName} (older analyzer)`);
      }
    }

    logger.log(`Resolving '${packageName}' ${currentVersion} and ${targetVersion}...`);
    // Registered as soon as it is on disk, before the other side is resolved:
    // a failure on the target side must not leak the current side's directory.
    const resolveTracked = async (
      version: string,
      phase: PackagePhase,
    ): Promise<PackageResolution> => {
      const resolution = await resolveDir(packageName, version, phase);
      if (resolution.tempDir !== undefined) {
        downloads.push(resolution);
        logger.log(`Downloaded ${packageName}@${version} into ${resolution.tempDir}`);
      }
      // A directory that holds no package is reported by the extraction itself.
      const readable = existsSync(join(resolution.packageDir, "package.json"));
      if (nodeModules === undefined || !readable) return resolution;
      const placed = placeAmongDependencies(
        packageName,
        version,
        resolution.packageDir,
        nodeModules,
      );
      const moved: PackageResolution = { ...resolution, ...placed };
      downloads.push(moved);
      return moved;
    };
    const currentDir = await resolveTracked(currentVersion, "current");
    const targetDir = await resolveTracked(targetVersion, "target");

    logger.log("Extracting API surfaces...");
    let currentSurface = await surfaceFor(db, packageName, currentVersion, currentDir.packageDir, {
      skipCache,
      logger,
      surroundings,
    });
    let targetSurface = await surfaceFor(db, packageName, targetVersion, targetDir.packageDir, {
      skipCache,
      logger,
      surroundings,
    });
    // Types on one side only, or types from `@types/*`, which describe neither
    // version: read the code of both instead. Not cached, because the cache holds
    // the surface a version is normally read as.
    if (
      currentSurface.basis !== targetSurface.basis ||
      currentSurface.basis === "at-types" ||
      targetSurface.basis === "at-types"
    ) {
      logger.log(
        `Comparing JavaScript: ${currentSurface.basis} and ${targetSurface.basis} are not comparable`,
      );
      currentSurface = extractJavaScriptSurface(currentDir.packageDir);
      targetSurface = extractJavaScriptSurface(targetDir.packageDir);
    }

    // What the directories actually contain, so a candidate that is not the
    // version we asked for cannot be compared as if it were.
    const installedVersion = await declaredVersionOf(currentDir.packageDir);
    const candidateVersion = await declaredVersionOf(targetDir.packageDir);

    logger.log("Comparing API surfaces...");
    const changes = compareSurfaces(currentSurface, targetSurface);
    const breaking = changes.filter(isBreakingChange);
    const proven = provenBreakingChanges(breaking, targetSurface);
    for (const dropped of breaking.filter((change) => !proven.includes(change))) {
      logger.log(
        `Not counted as breaking: ${dropped.description} — the candidate's API was not read completely`,
      );
    }

    const reasons = collectInconclusiveReasons({
      currentVersion,
      targetVersion,
      currentSurface,
      targetSurface,
      installedVersion,
      candidateVersion,
    });
    for (const change of breaking) {
      if (
        currentSurface.basis === "javascript" &&
        change.category === "modified" &&
        involvesUnknownValue(change)
      ) {
        reasons.push({ kind: "unreadable-type", side: "candidate", name: change.symbol });
      }
    }
    if (reasons.length > 0) {
      for (const reason of reasons) {
        logger.log(
          `Not conclusive: ${buildInconclusiveMessage(packageName, currentVersion, targetVersion, [reason])}`,
        );
      }
    }

    const verdict = deriveVerdict(
      packageName,
      currentVersion,
      targetVersion,
      proven.length,
      reasons,
    );
    const result: VerificationResult = {
      packageName,
      currentVersion,
      candidateVersion: targetVersion,
      verdict,
      // Only the removals the comparison could actually prove; the ones an
      // unreadable candidate produced are covered by the reasons instead.
      breakingChanges: proven,
      basis: currentSurface.basis,
    };

    if (!skipCache) {
      setCachedVerification(
        db,
        packageName,
        currentVersion,
        targetVersion,
        wrapCacheEntry(result, surroundings),
      );
      logger.log(`Result cached for ${packageName}@${currentVersion} -> ${targetVersion}`);
    }
    return result;
  } catch (error: unknown) {
    // Nothing about the package could be compared: say so as inconclusive
    // rather than as a failure of the analysis or, worse, as a pass.
    const reason = registryFailureReason(error, packageName);
    if (reason !== undefined) {
      const verdict = {
        outcome: "inconclusive" as const,
        reasons: [reason],
        message: buildInconclusiveMessage(packageName, currentVersion, targetVersion, [reason]),
      };
      return {
        packageName,
        currentVersion,
        candidateVersion: targetVersion,
        verdict,
        breakingChanges: [],
      };
    }
    return {
      packageName,
      currentVersion,
      candidateVersion: targetVersion,
      verdict: { outcome: "error", message: describeError(error) },
      breakingChanges: [],
    };
  } finally {
    for (const resolution of downloads) {
      releasePackage(resolution);
    }
  }
}

/**
 * Returns the API surface for `version`, using the surface cache when
 * possible and extracting (and caching) it otherwise.
 */
async function surfaceFor(
  db: Database,
  packageName: string,
  version: string,
  packageDir: string,
  context: { skipCache: boolean; logger: Logger; surroundings: string },
): Promise<ApiSurface> {
  if (!context.skipCache) {
    const cached = getCachedSurface(db, packageName, version);
    if (cached !== null) {
      const stored = unwrapCacheEntry(cached.surface, context.surroundings, isApiSurface);
      if (stored !== null) {
        context.logger.log(`Surface cache hit for ${packageName}@${version}`);
        return stored;
      }
      context.logger.log(`Ignoring stale cached surface for ${packageName}@${version}`);
    }
  }
  context.logger.log(`Extracting surface for ${packageName}@${version} from ${packageDir}`);
  const surface = await extractApiSurface(packageDir);
  if (!context.skipCache) {
    setCachedSurface(db, packageName, version, wrapCacheEntry(surface, context.surroundings));
  }
  return surface;
}

/**
 * Builds the function that turns `(name, version, phase)` into a directory.
 *
 * Resolution order:
 * 1. Explicit {@link VerifyOptions.packageDirs} (used by tests) bypasses both
 *    `node_modules` and the registry.
 * 2. A {@link VerifyOptions.candidateDir} replaces the *candidate* phase only;
 *    the installed version still comes from `node_modules` (or the registry).
 * 3. Otherwise {@link resolvePackage} serves both phases: `node_modules` when
 *    it holds exactly that version, otherwise a verified download.
 */
function createDirectoryResolver(
  options: VerifyOptions,
): (packageName: string, version: string, phase: PackagePhase) => Promise<PackageResolution> {
  const {
    packageDirs,
    candidateDir,
    cwd,
    registryUrl,
    cacheDir,
    tarballCache,
    timeoutMs,
    maxRetries,
    baseDelayMs,
    maxDownloadBytes,
    downloadDeadlineMs,
    onWarning,
  } = options;
  const offline = options.offline ?? process.env["FLAMA_OFFLINE"] !== undefined;

  if (packageDirs?.current !== undefined || packageDirs?.target !== undefined) {
    return async (packageName, _version, phase) => {
      const dir = phase === "current" ? packageDirs.current : packageDirs.target;
      if (dir === undefined) {
        throw new ResolverError(`No ${phase} package directory provided for '${packageName}'`);
      }
      // Nothing was downloaded, so there is nothing to clean up.
      return { packageDir: resolve(dir), origin: "node_modules" };
    };
  }

  const source: PackageSourceOptions = {
    ...(cwd === undefined ? {} : { cwd }),
    ...(registryUrl === undefined ? {} : { registryUrl }),
    ...(cacheDir === undefined ? {} : { cacheDir }),
    ...(tarballCache === undefined ? {} : { tarballCache }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(maxRetries === undefined ? {} : { maxRetries }),
    ...(baseDelayMs === undefined ? {} : { baseDelayMs }),
    ...(maxDownloadBytes === undefined ? {} : { maxDownloadBytes }),
    ...(downloadDeadlineMs === undefined ? {} : { downloadDeadlineMs }),
    ...(onWarning === undefined ? {} : { onWarning }),
    offline,
  };

  if (candidateDir === undefined) {
    return async (packageName, version, phase) =>
      resolvePackage(packageName, version, phase, source);
  }
  return async (packageName, version, phase) =>
    phase === "target"
      ? { packageDir: resolve(candidateDir), origin: "node_modules" }
      : resolvePackage(packageName, version, phase, source);
}

/**
 * Classifies a download failure that leaves the package completely unknown.
 *
 * A registry that refuses (`401`/`403`) or that cannot be reached says nothing
 * about the package's API: reporting that as a hard error would invite someone
 * to read it as "the upgrade broke something", and reporting it as inconclusive
 * is the honest answer — nothing was compared.
 *
 * The same goes for the two bounds a download runs into — too large, too slow
 * — and for a name that is not a package name. Each of them means the bytes
 * were never compared: the first two because Flama stopped the transfer, the
 * last because it never started one. Reporting them as errors would say the
 * analysis failed on something about the package that was never checked.
 *
 * Everything else (a missing version, a missing integrity hash, bytes that do
 * not match the hash, an unsafe archive) stays an error verdict, because there
 * the tool made a decision about the bytes it got.
 *
 * `packageName` is the package being verified: the download errors carry the
 * limit, not the name of the package the limit was spent on.
 */
function registryFailureReason(
  error: unknown,
  packageName: string,
): InconclusiveReason | undefined {
  for (let current: unknown = error; current !== undefined; current = causeOf(current)) {
    if (current instanceof RegistryAuthError) {
      const registry: string = current.registryUrl ?? "(unknown)";
      return { kind: "registry-auth", registry };
    }
    if (current instanceof NetworkError) {
      const detail: string = current.message;
      return { kind: "registry-unreachable", detail };
    }
    if (current instanceof InvalidPackageNameError) {
      return {
        kind: "invalid-package-name",
        packageName: current.packageName,
        reason: current.reason,
      };
    }
    if (current instanceof DownloadLimitError) {
      return current.limit.kind === "size"
        ? {
            kind: "download-size-cap",
            packageName,
            maxBytes: current.limit.limitBytes,
            ...(current.limit.part === undefined ? {} : { part: current.limit.part }),
          }
        : {
            kind: "download-deadline",
            packageName,
            limitMs: current.limit.limitMs,
          };
    }
  }
  return undefined;
}

/** The `cause` of an error, when it carries one. */
function causeOf(error: unknown): unknown {
  return error instanceof Error && error.cause !== undefined ? error.cause : undefined;
}

/** Turns an unknown caught error into a user-friendly message. */
function describeError(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return `Verification failed: ${String(error)}`;
}
