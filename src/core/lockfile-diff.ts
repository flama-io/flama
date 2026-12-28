/**
 * Which packages a pull request changed, read from the two lockfiles.
 *
 * The base side comes from git (`git show <ref>:package-lock.json`), the PR side
 * from the working tree. Nothing here looks at `node_modules`: the installed
 * tree is whoever's `npm install` ran last, while the lockfiles are the record
 * the pull request itself carries.
 *
 * Two halves:
 *
 * - {@link diffLockfiles} is pure — two parsed snapshots in, a list of changes
 *   out. Every added, removed and changed instance is reported, including
 *   transitive packages, two versions of one package, aliases and workspaces.
 * - {@link detectChangedPackages} does the reading, and every way the reading
 *   can fail becomes an `inconclusive` result with a fix in the message: a base
 *   ref a shallow clone does not have, a lockfile of a version it does not read,
 *   a git or file dependency, or a `package.json` that changed while its
 *   lockfile did not. A failure is never an empty change list, because an empty
 *   list is what a caller reads as "nothing to check".
 *
 * Two lockfile formats are read: npm's `package-lock.json` (v2 and v3) and
 * pnpm's `pnpm-lock.yaml` (v6 and v9). Which one a document is, is decided by
 * its file name, and a name neither manager writes is the caller's problem.
 */

import { existsSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import { describeLockfileBlocker, type LockfileBlocker } from "./lockfile-blockers.js";
import {
  gitChangedFiles,
  gitIsShallow,
  gitListRootEntries,
  gitRefExists,
  gitRepoRoot,
  gitShowFile,
  isSafeRef,
} from "./git.js";
import { pairInstances } from "./lockfile-instances.js";
import {
  aliasOf,
  isRemoteDependency,
  ownerManifestPath,
  packageNameFromPath,
  parseLockfile,
  roleOf,
  type DependencyRole,
  type DependencyScope,
  type LockfileEntry,
  type LockfileSnapshot,
} from "./lockfile-snapshot.js";
import { parsePnpmLockfile } from "./pnpm-lockfile.js";

export type { DependencyRole, DependencyScope } from "./lockfile-snapshot.js";
export { describeLockfileBlocker } from "./lockfile-blockers.js";
export type { LockfileBlocker } from "./lockfile-blockers.js";

/** How an installed instance differs between the base ref and the working tree. */
export type PackageChangeKind = "added" | "removed" | "changed";

/**
 * One package instance that the pull request changed.
 *
 * Keyed by lockfile path, so a package held at two versions produces two
 * entries rather than one that hides the other.
 */
export interface PackageChange {
  /** The package the instance holds (`entry.name` when the lockfile says so). */
  readonly name: string;
  readonly kind: PackageChangeKind;
  readonly role: DependencyRole;
  readonly scope: DependencyScope;
  /** True for workspace links — the app's own packages. */
  readonly workspace: boolean;
  /** Version at the base ref. `undefined` when the package was added. */
  readonly fromVersion: string | undefined;
  /** Version in the working tree. `undefined` when the package was removed. */
  readonly toVersion: string | undefined;
  /** `packages` path of the instance, e.g. `"node_modules/left-pad"`. */
  readonly lockfilePath: string;
  /** The name the manifest asked for, when it differs (an npm alias). */
  readonly alias: string | undefined;
  /** True when the version held still but the pinned bytes moved. */
  readonly integrityChanged: boolean;
  /** Commands the project can run from this instance, in either version. */
  readonly commands?: readonly string[];
  /** The ones no installed package provides any more. */
  readonly lostCommands?: readonly string[];
  /** For a removed optional package: the `os` and `cpu` it was made for. */
  readonly madeFor?: { readonly os: unknown; readonly cpu: unknown };
}

/** The comparison: a list of changes, or why there is no list. */
export type ChangedPackagesResult =
  | {
      readonly outcome: "compared";
      /** As the lockfile writes it; every package manager counts in its own way. */
      readonly lockfileVersion: number | string;
      readonly changes: readonly PackageChange[];
    }
  | {
      readonly outcome: "inconclusive";
      /** Never empty: every blocker is reported, not just the first. */
      readonly blockers: readonly LockfileBlocker[];
      readonly message: string;
    };

/** What {@link detectChangedPackages} needs to know. */
export interface ChangedPackagesOptions {
  /** Base git ref to compare against; a branch, tag or commit. */
  readonly baseRef: string;
  /** Repository to read. Defaults to the current directory. */
  readonly cwd?: string;
  /** Lockfile path relative to the repository root. Defaults to `package-lock.json`. */
  readonly lockfile?: string;
}

/** Lockfile names of the package managers Flama does not read yet. */
const OTHER_MANAGERS: readonly (readonly [file: string, manager: string])[] = [
  ["yarn.lock", "yarn"],
];

/** The lockfile pnpm writes, which is the one manager besides npm that Flama reads. */
const PNPM_LOCKFILE = "pnpm-lock.yaml";

/**
 * Compares the lockfile at the base ref with the one in the working tree.
 *
 * Returns `inconclusive` rather than an empty list whenever the comparison
 * could not be made: a missing or unavailable base ref, an unsupported
 * lockfile, a git or file dependency, or a manifest change the lockfile does
 * not reflect.
 */
export async function detectChangedPackages(
  options: ChangedPackagesOptions,
): Promise<ChangedPackagesResult> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const lockfile = options.lockfile ?? "package-lock.json";

  const repository = await gitRepoRoot(cwd);
  if (!repository.ok) {
    return inconclusive([{ kind: "not-a-repository", cwd, detail: repository.detail }]);
  }
  const root = repository.value;

  const refBlocker = await readBaseRefBlocker(options.baseRef, root);
  if (refBlocker !== undefined) {
    return inconclusive([refBlocker]);
  }

  const headPath = join(root, lockfile);
  if (!existsSync(headPath)) {
    const other = otherManagerIn(root);
    return inconclusive([
      other === undefined
        ? { kind: "lockfile-missing", path: lockfile, hint: pnpmHint(root) }
        : {
            kind: "lockfile-unsupported",
            path: other[0],
            detail: `${other[1]} lockfiles are not supported yet; Flama reads package-lock.json v2 and v3 and pnpm-lock.yaml v6 and v9`,
          },
    ]);
  }
  const head = parseLockfileOrBlocker(readFileSync(headPath, "utf8"), lockfile);
  if (!head.ok) {
    return inconclusive([head.blocker]);
  }

  const baseLockfile = await gitShowFile(lockfile, options.baseRef, root);
  if (!baseLockfile.ok) {
    const baseEntries = await gitListRootEntries(options.baseRef, root);
    const other = baseEntries.ok ? otherManagerAt(baseEntries.value) : undefined;
    return inconclusive([
      other === undefined
        ? { kind: "base-lockfile-missing", ref: options.baseRef, path: lockfile }
        : {
            kind: "lockfile-unsupported",
            path: other[0],
            detail: `the base ref has ${other[0]} (${other[1]}), which Flama does not read yet`,
          },
    ]);
  }
  const base = parseLockfileOrBlocker(baseLockfile.value, lockfile);
  if (!base.ok) {
    return inconclusive([base.blocker]);
  }

  const remoteNames = unpublishableNames(base.snapshot, head.snapshot);
  const changes = diffLockfiles(
    base.snapshot,
    head.snapshot,
    manifestKeysAt(join(root, "package.json")),
  );

  const blockers: LockfileBlocker[] = [];
  if (remoteNames.length > 0) {
    blockers.push({ kind: "unpublishable-dependency", names: remoteNames });
  }
  if (changes.length === 0) {
    const manifests = await changedManifests(options.baseRef, root);
    if (manifests !== undefined && manifests.length > 0) {
      blockers.push({ kind: "manifest-without-lockfile", manifests, path: lockfile });
    }
  }
  if (blockers.length > 0) {
    return inconclusive(blockers);
  }

  return {
    outcome: "compared",
    lockfileVersion: head.snapshot.lockfileVersion,
    changes,
  };
}

/**
 * The pure half: what changed between two lockfile snapshots.
 *
 * `rootManifestKeys` supplements the lockfile's own record of the project's
 * direct dependencies, for a lockfile whose root entry carries no dependency
 * maps.
 */
export function diffLockfiles(
  base: LockfileSnapshot,
  head: LockfileSnapshot,
  rootManifestKeys?: ReadonlySet<string>,
): PackageChange[] {
  const groups = pairInstances(base, head);

  const provided = new Set(
    [...head.entries].flatMap(([path, entry]) => (isLinkedPath(path) ? [...entry.commands] : [])),
  );
  const changes: PackageChange[] = [];
  // Head first: an instance that only the base has is looked up there instead.
  const sides: readonly ReadonlyMap<string, LockfileEntry>[] = [head.entries, base.entries];
  for (const group of groups) {
    const { before, after } = group;
    const path = group.headPath ?? group.basePath ?? group.key;
    if (before !== undefined && after !== undefined) {
      const change = changedInstance(path, before, after, sides, rootManifestKeys);
      if (change !== undefined) {
        changes.push({ ...change, ...commandsOf(path, before, after, provided) });
      }
      continue;
    }
    const entry = after ?? before;
    if (entry === undefined) {
      continue;
    }
    changes.push({
      name: nameOf(path, entry),
      kind: after === undefined ? "removed" : "added",
      role: roleOf(entry),
      scope: scopeOf(path, entry, sides, rootManifestKeys),
      workspace: entry.link,
      fromVersion: before?.version,
      toVersion: after?.version,
      lockfilePath: path,
      alias: aliasOf(path, entry),
      integrityChanged: false,
      ...commandsOf(path, before, after, provided),
      ...(after === undefined && entry.optional && (entry.os ?? entry.cpu) !== undefined
        ? { madeFor: { os: entry.os, cpu: entry.cpu } }
        : {}),
    });
  }

  return changes.sort(
    (left, right) =>
      left.lockfilePath.localeCompare(right.lockfilePath) || left.name.localeCompare(right.name),
  );
}

/** Whether npm links the instance's commands where the project's scripts find them. */
function isLinkedPath(path: string): boolean {
  return path.startsWith("node_modules/") && !path.includes("/node_modules/");
}

/** The commands an instance provides, and the ones that went with the change. */
function commandsOf(
  path: string,
  before: LockfileEntry | undefined,
  after: LockfileEntry | undefined,
  provided: ReadonlySet<string>,
): Pick<PackageChange, "commands" | "lostCommands"> {
  if (!isLinkedPath(path)) return {};
  const commands = [...new Set([...(before?.commands ?? []), ...(after?.commands ?? [])])];
  const lostCommands = [...(before?.commands ?? [])].filter((command) => !provided.has(command));
  return {
    ...(commands.length > 0 ? { commands } : {}),
    ...(lostCommands.length > 0 ? { lostCommands } : {}),
  };
}

/** The change to one instance present on both sides, or nothing if identical. */
function changedInstance(
  path: string,
  before: LockfileEntry,
  after: LockfileEntry,
  sides: readonly ReadonlyMap<string, LockfileEntry>[],
  rootManifestKeys: ReadonlySet<string> | undefined,
): PackageChange | undefined {
  const versionChanged = before.version !== after.version;
  const pinsChanged = before.integrity !== after.integrity || before.resolved !== after.resolved;
  if (!versionChanged && !pinsChanged) {
    return undefined;
  }
  return {
    name: nameOf(path, after),
    kind: "changed",
    role: roleOf(after),
    scope: scopeOf(path, after, sides, rootManifestKeys),
    workspace: after.link,
    fromVersion: before.version,
    toVersion: after.version,
    lockfilePath: path,
    alias: aliasOf(path, after),
    integrityChanged: !versionChanged,
  };
}

/**
 * Direct when a manifest of the repository itself names the package.
 *
 * The owner is the `node_modules` directory the instance sits in: the project
 * root for `node_modules/left-pad`, `packages/app` for a workspace's own
 * dependency, `node_modules/left-pad` for a copy nested inside a dependency.
 * Only the first two are manifests someone in the repository wrote, so only
 * those make a package something the project asked for by name — everything
 * nested inside another package is transitive, even when that package declares
 * it. Workspaces are the app's own packages and are always direct.
 *
 * `rootManifestKeys` covers a lockfile whose root entry carries no dependency
 * maps, by consulting the root `package.json` instead.
 */
function scopeOf(
  path: string,
  entry: LockfileEntry,
  sides: readonly ReadonlyMap<string, LockfileEntry>[],
  rootManifestKeys: ReadonlySet<string> | undefined,
): DependencyScope {
  if (entry.link) {
    return "direct";
  }
  const name = packageNameFromPath(path);
  if (name === undefined) {
    return "transitive";
  }
  const owner = ownerManifestPath(path);
  if (owner.includes("node_modules/")) {
    return "transitive";
  }
  for (const entries of sides) {
    if (entries.get(owner)?.dependencies.has(name) === true) {
      return "direct";
    }
  }
  return owner === "" && rootManifestKeys?.has(name) === true ? "direct" : "transitive";
}

/** The package an instance holds: its `name`, else the name its path installs. */
function nameOf(path: string, entry: LockfileEntry): string {
  return entry.name ?? packageNameFromPath(path) ?? path;
}

/** The blocker for an unusable base ref, or `undefined` when it is usable. */
async function readBaseRefBlocker(ref: string, root: string): Promise<LockfileBlocker | undefined> {
  if (!isSafeRef(ref)) {
    return {
      kind: "base-ref-unavailable",
      ref,
      detail: "not a usable git revision",
      shallow: false,
    };
  }
  if (await gitRefExists(ref, root)) {
    return undefined;
  }
  const shallow = await gitIsShallow(root);
  return {
    kind: "base-ref-unavailable",
    ref,
    detail: shallow
      ? "this is a shallow clone, which does not contain the base commit"
      : "git cannot resolve it to a commit",
    shallow,
  };
}

/** Which other package manager's lockfile the repository root holds, if any. */
function otherManagerIn(root: string): readonly [string, string] | undefined {
  for (const candidate of OTHER_MANAGERS) {
    if (existsSync(join(root, candidate[0]))) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * What to say when the lockfile asked for is not there but pnpm's is: the run
 * is pointing at the wrong manager more often than the repository has none.
 */
function pnpmHint(root: string): string | undefined {
  return existsSync(join(root, PNPM_LOCKFILE))
    ? `this repository is installed with pnpm, so read \`pnpm-lock.yaml\` with \`--lockfile ${PNPM_LOCKFILE}\``
    : undefined;
}

/** The other manager's lockfile among a list of root entries, if any. */
function otherManagerAt(entries: readonly string[]): readonly [string, string] | undefined {
  for (const candidate of OTHER_MANAGERS) {
    if (entries.includes(candidate[0])) {
      return candidate;
    }
  }
  return undefined;
}

/** Parses a lockfile document, turning a failure into a blocker. */
function parseLockfileOrBlocker(
  raw: string,
  path: string,
):
  | { readonly ok: true; readonly snapshot: LockfileSnapshot }
  | { readonly ok: false; readonly blocker: LockfileBlocker } {
  const parsed = basename(path) === PNPM_LOCKFILE ? parsePnpm(raw, path) : parseNpm(raw, path);
  return parsed.ok
    ? { ok: true, snapshot: parsed.snapshot }
    : { ok: false, blocker: parsed.blocker };
}

/**
 * A read that did not produce a snapshot, with the fix in its blocker.
 *
 * The path is part of the blocker, so each reader builds it rather than having
 * the caller guess which kind of failure it got.
 */
type ParsedDocument =
  | { readonly ok: true; readonly snapshot: LockfileSnapshot }
  | { readonly ok: false; readonly blocker: LockfileBlocker };

/**
 * npm's reader, with the two versions npm writes named in the failure.
 *
 * v1 has no `packages` map to read a path from, so the fix is to regenerate it
 * rather than to support it.
 */
function parseNpm(raw: string, path: string): ParsedDocument {
  const parsed = parseLockfile(raw);
  if (parsed.ok) {
    return parsed;
  }
  const detail =
    parsed.kind !== "unsupported-version"
      ? parsed.detail
      : parsed.lockfileVersion === 1
        ? "lockfileVersion 1 has no `packages` map; regenerate it with `npm install --lockfile-version=3` and commit the result"
        : `lockfileVersion ${parsed.lockfileVersion} is not supported yet; Flama reads v2 and v3`;
  return { ok: false, blocker: { kind: "lockfile-unsupported", path, detail } };
}

/** pnpm's reader, with the versions pnpm writes named in the failure. */
function parsePnpm(raw: string, path: string): ParsedDocument {
  const parsed = parsePnpmLockfile(raw);
  if (parsed.ok) {
    return parsed;
  }
  if (parsed.kind === "unresolved-dependency") {
    return { ok: false, blocker: { kind: "unresolved-dependency", path, detail: parsed.detail } };
  }
  const detail =
    parsed.kind !== "unsupported-version"
      ? parsed.detail
      : parsed.lockfileVersion < 6
        ? `pnpm-lock.yaml v${parsed.lockfileVersion} has no workspace or peer-dependency record Flama can read; regenerate it with pnpm 8 or newer and commit the result`
        : `pnpm-lock.yaml v${parsed.lockfileVersion} is not supported yet; Flama reads v6 and v9`;
  return { ok: false, blocker: { kind: "lockfile-unsupported", path, detail } };
}

/**
 * Names of entries that come from a git repository or a file on disk and that
 * this change touches. One pinned to the same source on both sides is not part of
 * the upgrade, so it does not stop the rest from being checked.
 */
function unpublishableNames(base: LockfileSnapshot, head: LockfileSnapshot): string[] {
  const names = new Set<string>();
  const same = (path: string): boolean => {
    const [before, after] = [base.entries.get(path), head.entries.get(path)];
    return (
      before !== undefined &&
      after !== undefined &&
      before.version === after.version &&
      before.resolved === after.resolved &&
      before.integrity === after.integrity
    );
  };
  for (const snapshot of [base, head]) {
    for (const [path, entry] of snapshot.entries) {
      if (isRemoteDependency(entry) && !same(path)) {
        names.add(nameOf(path, entry));
      }
    }
  }
  return [...names].sort((left, right) => left.localeCompare(right));
}

/**
 * Manifests that differ between the base ref and the working tree, or
 * `undefined` when git could not answer.
 *
 * `undefined` is not "none": a caller that cannot ask must not conclude either.
 */
async function changedManifests(ref: string, root: string): Promise<readonly string[] | undefined> {
  const changed = await gitChangedFiles(ref, root);
  if (!changed.ok) {
    return undefined;
  }
  return changed.value.filter(
    (file) => !file.includes("node_modules/") && /(?:^|\/)package\.json$/.test(file),
  );
}

/** The dependency keys the root `package.json` declares, when readable. */
function manifestKeysAt(packageJsonPath: string): ReadonlySet<string> | undefined {
  if (!existsSync(packageJsonPath)) {
    return undefined;
  }
  try {
    const manifest = JSON.parse(readFileSync(packageJsonPath, "utf8")) as Record<string, unknown>;
    const keys = new Set<string>();
    for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
      const map = manifest[field];
      if (typeof map === "object" && map !== null && !Array.isArray(map)) {
        for (const key of Object.keys(map as Record<string, unknown>)) {
          keys.add(key);
        }
      }
    }
    return keys;
  } catch {
    return undefined;
  }
}

/** Wraps blockers into an `inconclusive` result with a readable message. */
function inconclusive(blockers: readonly LockfileBlocker[]): ChangedPackagesResult {
  return {
    outcome: "inconclusive",
    blockers,
    message: `Cannot detect changed packages: ${blockers.map(describeLockfileBlocker).join("; ")}.`,
  };
}
