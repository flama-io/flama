/**
 * What a pull request changed in a `uv.lock`, as a list of packages.
 *
 * This is the pure half of the comparison: two snapshots in, a list of changes
 * out. Reading a lockfile (`uv-lock-facts.ts`, `uv-lock-snapshot.ts`) and asking
 * git for the base ref (`uv-lock-changes.ts`) happen elsewhere, so this can be
 * read and tested without a repository, a file or a Python.
 *
 * Entries are matched by name, because that is what a package is: `sphinx` going
 * from 8.2.3 to 8.3.0 is one change, not a package removed and another added.
 * Names are compared per PEP 503, so `Flama-Server`, `flama_server` and
 * `flama.server` are one package and not three.
 *
 * A name uv resolved more than once — an entry per platform or Python version —
 * keeps its entries apart. Each side's entries are paired by the resolution they
 * were made for (`slotOf`), so a platform's upgrade is still one upgrade and not
 * an entry removed and another added; what cannot be paired is reported as added
 * or removed, which is the truth when the shape of the resolution changed.
 */
import type { DependencyRole, DependencyScope } from "./lockfile-snapshot.js";
import type { PackageChangeKind } from "./lockfile-diff.js";
import type { UvLockEntry, UvLockSnapshot } from "./uv-lock-snapshot.js";

/** One entry of a `uv.lock` that the pull request changed. */
export interface UvLockChange {
  /** The name as the working tree writes it, which is the one a reader would type. */
  readonly name: string;
  readonly kind: PackageChangeKind;
  /**
   * How the project uses it, as the lockfile's own dependency graph says, or
   * `undefined` when nothing in the file depends on this package: the lockfile
   * then disagrees with the project, which `uv-lock-changes.ts` reports rather
   * than guesses at.
   */
  readonly role: DependencyRole | undefined;
  readonly scope: DependencyScope | undefined;
  /** One of the project's own packages rather than someone else's. */
  readonly workspace: boolean;
  readonly fromVersion: string | undefined;
  readonly toVersion: string | undefined;
  /** Which entry of the lockfile this is, markers and all. */
  readonly identity: string;
  readonly markers: readonly string[];
  /** False for a package that comes from a git, path or workspace source. */
  readonly published: boolean;
  /** True when the version held still but what it points at moved. */
  readonly integrityChanged: boolean;
}

/**
 * Compares two lockfiles.
 *
 * The project's own package is left out: it is the app, not a dependency of it,
 * and its version moving says nothing about what the app installed.
 */
export function diffUvLocks(base: UvLockSnapshot, head: UvLockSnapshot): readonly UvLockChange[] {
  const names = new Set<string>([...base.byName.keys(), ...head.byName.keys()]);
  const changes: UvLockChange[] = [];
  for (const name of [...names].sort()) {
    const before = base.byName.get(name) ?? [];
    const after = head.byName.get(name) ?? [];

    // Entries with the very same identity are the same entry in both files: the
    // version, the source and the resolution it was made for all held still.
    const leftBefore: UvLockEntry[] = [];
    const leftAfter = after.slice();
    for (const entry of before) {
      const same = leftAfter.findIndex((other) => other.identity === entry.identity);
      if (same === -1) leftBefore.push(entry);
      else leftAfter.splice(same, 1);
    }

    // What is left is a change: paired entry by entry across the resolutions, so
    // an upgrade keeps its markers instead of becoming an add and a remove.
    for (const entry of leftBefore) {
      const slot = slotOf(entry);
      const paired = leftAfter.findIndex((other) => slotOf(other) === slot);
      if (paired === -1) {
        changes.push(describe(entry, "removed"));
        continue;
      }
      const [other] = leftAfter.splice(paired, 1);
      changes.push(describe(entry, "changed", other));
    }
    for (const entry of leftAfter) changes.push(describe(entry, "added"));
  }
  return changes;
}

/** The resolution an entry was made for: the markers it holds for, and its kind of source. */
function slotOf(entry: UvLockEntry): string {
  return `${entry.sourceKind}:${[...entry.markers].sort().join(",")}`;
}

/**
 * One change, read from the entry the lockfile is being read at.
 *
 * `other` is the entry the same resolution resolved to in the other file, when
 * there is one: an added entry has no entry to read from.
 */
function describe(entry: UvLockEntry, kind: PackageChangeKind, other?: UvLockEntry): UvLockChange {
  const paired = kind === "added" ? undefined : other;
  return {
    name: entry.name,
    kind,
    role: entry.role,
    scope: entry.scope,
    workspace: entry.workspace,
    fromVersion: kind === "added" ? undefined : entry.version,
    toVersion: kind === "removed" ? undefined : (paired?.version ?? entry.version),
    identity: entry.identity,
    markers: entry.markers,
    published: entry.published,
    // A different version is an upgrade whatever it points at. The artifact is
    // only compared for the entries whose version held still: the same version
    // serving different bytes, or the same commit moving.
    integrityChanged:
      paired !== undefined &&
      paired.version === entry.version &&
      (paired.artifactHash !== entry.artifactHash || paired.ref !== entry.ref),
  };
}
