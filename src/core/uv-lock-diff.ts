/**
 * What a pull request changed in a `uv.lock`, as a list of packages.
 *
 * This is the pure half of the comparison: two snapshots in, a list of changes
 * out. Reading a lockfile (`uv-lock-facts.ts`, `uv-lock-snapshot.ts`) and asking
 * git for the base ref (`uv-lock-changes.ts`) happen elsewhere, so this can be
 * read and tested without a repository, a file or a Python.
 *
 * Entries are matched by name, because that is what a package is: `sphinx` going
 * from 8.2.3 to 8.3.0 is one change, not a package removed and another added. A
 * name uv resolved more than once — one entry per Python version or platform —
 * is matched entry by entry where the two files agree, and reported as added or
 * removed where they do not, because with two entries on each side there is no
 * way to say which new entry is the upgrade of which old one.
 */
import type { DependencyRole, DependencyScope, PackageChangeKind } from "./lockfile-snapshot.js";
import type { UvLockEntry, UvLockSnapshot } from "./uv-lock-snapshot.js";

/** One entry of a `uv.lock` that the pull request changed. */
export interface UvLockChange {
  /** The name as the working tree writes it, which is the one a reader would type. */
  readonly name: string;
  readonly kind: PackageChangeKind;
  /** How the project uses it, when the lockfile's own graph says so. */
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
export function diffUvLocks(
  base: UvLockSnapshot,
  head: UvLockSnapshot,
): readonly UvLockChange[] {
  const names = new Set<string>([...base.byName.keys(), ...head.byName.keys()]);
  const changes: UvLockChange[] = [];
  for (const name of [...names].sort()) {
    const before = base.byName.get(name) ?? [];
    const after = head.byName.get(name) ?? [];
    const paired = pairUp(before, after, changes);
    const leftBefore = before.filter((entry) => !paired.has(entry.identity));
    const leftAfter = after.filter((entry) => !paired.has(entry.identity));
    for (const entry of leftBefore) changes.push(removed(entry));
    for (const entry of leftAfter) changes.push(added(entry));
  }
  return changes;
}

/**
 * Matches the entries the two files hold for one name.
 *
 * An entry the other file holds at the same version from the same kind of source
 * is the same package, whether or not the bytes it points at moved. What is left
 * over is returned by the caller as added or removed.
 */
function pairUp(
  before: readonly UvLockEntry[],
  after: readonly UvLockEntry[],
  changes: UvLockChange[],
): ReadonlySet<string> {
  const paired = new Set<string>();
  for (const entry of after) {
    const at = before.findIndex(
      (one) =>
        !paired.has(one.identity) &&
        one.sourceKind === entry.sourceKind &&
        one.version === entry.version,
    );
    if (at < 0) continue;
    const twin = before[at];
    if (twin === undefined) continue;
    paired.add(twin.identity);
    if (moved(twin, entry)) {
      changes.push({
        name: entry.name,
        kind: "changed",
        role: entry.role ?? twin.role,
        scope: entry.scope ?? twin.scope,
        workspace: entry.workspace || twin.workspace,
        fromVersion: twin.version,
        toVersion: entry.version,
        identity: entry.identity,
        markers: entry.markers,
        published: entry.published,
        integrityChanged: true,
      });
    }
  }
  return paired;
}

/** True when two entries hold the same version but point at different bytes. */
function moved(before: UvLockEntry, after: UvLockEntry): boolean {
  return before.artifactHash !== after.artifactHash || before.ref !== after.ref;
}

function added(entry: UvLockEntry): UvLockChange {
  return change(entry, entry, "added", false);
}

function removed(entry: UvLockEntry): UvLockChange {
  return change(entry, entry, "removed", false);
}

function change(
  from: UvLockEntry,
  to: UvLockEntry,
  kind: PackageChangeKind,
  integrityChanged: boolean,
): UvLockChange {
  return {
    name: to.name,
    kind,
    role: to.role ?? from.role,
    scope: to.scope ?? from.scope,
    workspace: to.workspace || from.workspace,
    fromVersion: kind === "added" ? undefined : from.version,
    toVersion: kind === "removed" ? undefined : to.version,
    identity: kind === "removed" ? from.identity : to.identity,
    markers: to.markers.length > 0 ? to.markers : from.markers,
    published: to.published,
    integrityChanged,
  };
}

/** The changes a name's leftover entries make: an upgrade, or entries added and removed. */
function leftovers(
  leftBefore: readonly UvLockEntry[],
  leftAfter: readonly UvLockEntry[],
  changes: UvLockChange[],
): void {
  const slots = new Map<string, { readonly before?: UvLockEntry; readonly after?: UvLockEntry }>();
  const taken = new Set<string>();
  for (const entry of leftBefore) {
    const key = slotOf(entry);
    const slot = slots.get(key);
    if (slot?.before !== undefined) {
      // Two entries were made for one place: nothing can be said about which is which.
      changes.push(removed(entry));
      continue;
    }
    slots.set(key, { ...slot, before: entry });
  }
  for (const entry of leftAfter) {
    const key = slotOf(entry);
    const slot = slots.get(key);
    if (slot?.before !== undefined && !taken.has(key)) {
      taken.add(key);
      changes.push(change(slot.before, entry, "changed", false));
      continue;
    }
    changes.push(added(entry));
  }
}

/** The resolution an entry was made for: the markers it holds for, and its kind of source. */
function slotOf(entry: UvLockEntry): string {
  return `${entry.sourceKind}|${[...entry.markers].sort().join(",")}`;
}