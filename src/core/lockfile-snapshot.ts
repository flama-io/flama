/**
 * Reading an npm lockfile into something a diff can be built from.
 *
 * Only `package-lock.json` **v2 and v3** are parsed. Those share the `packages`
 * map, keyed by the `node_modules` path of every *installed instance* of a
 * package, which is what makes the awkward cases representable at all:
 *
 * - a package held at two versions (`node_modules/a` and
 *   `node_modules/b/node_modules/a`) is two entries, not one;
 * - an alias (`"foo": "npm:bar@1"`) is an entry whose path name (`foo`) differs
 *   from the package it holds (`entry.name === "bar"`);
 * - a workspace is an entry with `link: true` at its directory path
 *   (`packages/app`), not under `node_modules` at all.
 *
 * Nothing here touches `node_modules` on disk: the lockfile is the record of
 * what the tree *should* contain, and reading installed copies would report the
 * state of whoever last ran `npm install`, not the state the pull request asks
 * for. A lockfile that is not v2/v3 is a parse failure, not an empty snapshot —
 * an empty snapshot would diff as "nothing changed".
 */

/** Why a dependency is installed. */
export type DependencyRole = "production" | "development" | "optional";

/** Whether the app's own manifest asked for the package. */
export type DependencyScope = "direct" | "transitive";

/** One `packages` entry of a `package-lock.json`. */
export interface LockfileEntry {
  /** The package the entry holds, when the lockfile says so explicitly. */
  readonly name: string | undefined;
  readonly version: string | undefined;
  readonly integrity: string | undefined;
  readonly resolved: string | undefined;
  /** True for workspace links (`"packages/app": { "link": true }`). */
  readonly link: boolean;
  /** npm's own flag: reachable only through a `devDependencies` edge. */
  readonly dev: boolean;
  readonly optional: boolean;
  /**
   * Manifest keys this entry depends on (`dependencies`,
   * `devDependencies` and `optionalDependencies` together).
   *
   * Used to decide whether an installed instance is one the project asked for
   * by name or one something else pulled in.
   */
  readonly dependencies: ReadonlySet<string>;
  /** Packages it expects its user to install. */
  readonly peers?: ReadonlySet<string>;
  /** The commands the package installs in `node_modules/.bin`. */
  readonly commands: ReadonlySet<string>;
  /** npm's `os` and `cpu` fields, as written. */
  readonly os: unknown;
  readonly cpu: unknown;
}

/**
 * The lockfile formats a snapshot may come from.
 *
 * npm writes 2 and 3; pnpm writes 6 and 9. A version outside this set is an
 * unsupported-version result, never a snapshot.
 */
export type LockfileVersion = 2 | 3 | 6 | 9;

/** A parsed lockfile: every installed instance, keyed by its path. */
export interface LockfileSnapshot {
  readonly lockfileVersion: LockfileVersion;
  /** Keyed by the `packages` path; `""` is the project itself. */
  readonly entries: ReadonlyMap<string, LockfileEntry>;
}

/** Why a lockfile could not be read as one this supports. */
export type LockfileParseFailure =
  | { readonly ok: false; readonly kind: "unsupported-version"; readonly lockfileVersion: number }
  | { readonly ok: false; readonly kind: "malformed"; readonly detail: string };

/** {@link parseLockfile} result. */
export type LockfileParseResult =
  { readonly ok: true; readonly snapshot: LockfileSnapshot } | LockfileParseFailure;

/** Reads a `package-lock.json` document. Never throws. */
export function parseLockfile(raw: string): LockfileParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (cause) {
    return { ok: false, kind: "malformed", detail: describeCause(cause) };
  }

  if (typeof parsed !== "object" || parsed === null) {
    return { ok: false, kind: "malformed", detail: "the document is not a JSON object" };
  }
  const document = parsed as { lockfileVersion?: unknown; packages?: unknown };

  const version = document.lockfileVersion;
  if (typeof version !== "number" || !Number.isInteger(version)) {
    return { ok: false, kind: "malformed", detail: "`lockfileVersion` is missing or not a number" };
  }
  // v1 has no `packages` map and v4+ is not written by the npm this reads for.
  if (version !== 2 && version !== 3) {
    return { ok: false, kind: "unsupported-version", lockfileVersion: version };
  }

  const packages = document.packages;
  if (typeof packages !== "object" || packages === null || Array.isArray(packages)) {
    return { ok: false, kind: "malformed", detail: "the `packages` map is missing" };
  }

  const entries = new Map<string, LockfileEntry>();
  for (const [path, value] of Object.entries(packages as Record<string, unknown>)) {
    const entry = readEntry(value);
    if (entry === undefined) {
      return {
        ok: false,
        kind: "malformed",
        detail: `the \`${path}\` entry is not a JSON object`,
      };
    }
    entries.set(path, entry);
  }

  return { ok: true, snapshot: { lockfileVersion: version, entries } };
}

/** Coerces one `packages` value, or `undefined` when it is not an object. */
function readEntry(value: unknown): LockfileEntry | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  return {
    name: readString(raw["name"]),
    version: readString(raw["version"]),
    integrity: readString(raw["integrity"]),
    resolved: readString(raw["resolved"]),
    link: raw["link"] === true,
    dev: raw["dev"] === true,
    optional: raw["optional"] === true,
    dependencies: readDependencyKeys(raw),
    peers: new Set(keysOf(raw["peerDependencies"])),
    commands: readCommands(raw["bin"]),
    os: raw["os"],
    cpu: raw["cpu"],
  };
}

/** The keys of a map, or none when it is something else. */
function keysOf(value: unknown): readonly string[] {
  return typeof value === "object" && value !== null ? Object.keys(value) : [];
}

/** npm always writes `bin` to a lockfile as a map from command to file. */
function readCommands(bin: unknown): ReadonlySet<string> {
  return new Set(typeof bin === "object" && bin !== null ? Object.keys(bin) : []);
}

/** A string field, when it is a non-empty string. */
function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** The union of the keys of the three dependency maps an entry may declare. */
function readDependencyKeys(entry: Record<string, unknown>): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
    const map = entry[field];
    if (typeof map !== "object" || map === null || Array.isArray(map)) {
      continue;
    }
    for (const key of Object.keys(map as Record<string, unknown>)) {
      keys.add(key);
    }
  }
  return keys;
}

/**
 * The manifest whose `dependencies` decide an instance's scope: `""` for the
 * project root, `"packages/app"` for a workspace, `"node_modules/left-pad"`
 * for a nested (transitive) dependency.
 */
export function ownerManifestPath(path: string): string {
  const marker = "/node_modules/";
  const index = path.lastIndexOf(marker);
  return index < 0 ? "" : path.slice(0, index);
}

/**
 * Whether an instance is a private copy inside another package, which no file of
 * the project can import: `node_modules/a/node_modules/b`.
 */
export function isPrivateCopy(path: string): boolean {
  return path.split("node_modules/").length > 2;
}

/**
 * The package name a `packages` path installs, or `undefined`.
 *
 * The path is the identity of an installed *instance*; the entry's `name` is
 * the identity of the *package*, which differs for an alias. The innermost
 * `node_modules/` is what separates the owner's directory from the package name,
 * which also covers scoped names (`node_modules/@scope/pkg`).
 */
export function packageNameFromPath(path: string): string | undefined {
  if (path === "") {
    return undefined;
  }
  const marker = "node_modules/";
  const index = path.lastIndexOf(marker);
  const name = index < 0 ? path : path.slice(index + marker.length);
  return name === "" ? undefined : name;
}

/**
 * The alias `name` installs `entry` under, when it is not the package's own.
 *
 * `"node_modules/left-pad": { "name": "right-pad" }` is `"npm:right-pad"`
 * installed as `left-pad`; consumers checking a package by name need both.
 */
export function aliasOf(path: string, entry: LockfileEntry): string | undefined {
  if (!path.includes("node_modules/")) {
    return undefined;
  }
  const installedAs = packageNameFromPath(path);
  if (installedAs === undefined || entry.name === undefined || entry.name === installedAs) {
    return undefined;
  }
  return installedAs;
}

/**
 * Production, development or optional.
 *
 * `optional` wins over `dev` because an optional dependency is the one a
 * consumer may legally never install; `dev` comes from npm's own flag and is
 * only set when the package is reachable through nothing but dev edges.
 */
export function roleOf(entry: LockfileEntry): DependencyRole {
  if (entry.optional) {
    return "optional";
  }
  return entry.dev ? "development" : "production";
}

/**
 * Whether an entry points at bytes that are not a registry tarball: a git
 * repository or a file on disk.
 *
 * Those have no single published version to verify — the same spec can resolve
 * to different code on every install — so a change involving one cannot be
 * reported as a version change. Workspace links are the exception: they are the
 * app's own packages, and their version comes from their own manifest.
 */
export function isRemoteDependency(entry: LockfileEntry): boolean {
  if (entry.link) {
    return false;
  }
  return matchesUnpublishableSpec(entry.version) || matchesUnpublishableSpec(entry.resolved);
}

/** A `version`/`resolved` value that names a git or file source. */
function matchesUnpublishableSpec(spec: string | undefined): boolean {
  if (spec === undefined) {
    return false;
  }
  return (
    /^(?:git[+:]|github:|file:|link:|workspace:)/iu.test(spec) ||
    /^https?:\/\/(?:git@|github\.com|gitlab\.com)/iu.test(spec)
  );
}

/** A short explanation of a JSON failure, without the raw payload. */
function describeCause(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause);
  return message.replace(/\s+/gu, " ").trim();
}
