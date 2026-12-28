/**
 * Which instance of one lockfile is the same instance as another's.
 *
 * A diff needs a pairing before it can say anything: `diffLockfiles` walks the
 * pairs and asks what changed, and a package matched with the wrong one on
 * either side is reported wrong. Two ways of matching exist, and which one a
 * lockfile wants follows from what its keys mean.
 *
 * - **npm keys an installed instance by its `node_modules` path**, and that
 *   path *is* its identity: `node_modules/a` and `node_modules/b/node_modules/a`
 *   are two installs of a package and both matter. Instances are matched on
 *   their path, and anything left over is reported on its own.
 * - **pnpm's keys are a package's own `name@version`**, with no path at all;
 *   the paths in a pnpm snapshot are ones the layout invented, and a version
 *   bump moves a package between them. Matching on those paths reports a
 *   package that is on both sides as removed and added, and reports an instance
 *   that is still there as changed. So pnpm instances are matched by what they
 *   *are* — name and version — and what is left over is matched by name.
 */

import {
  packageNameFromPath,
  type LockfileEntry,
  type LockfileSnapshot,
} from "./lockfile-snapshot.js";
import { compareVersions } from "./semver-range.js";

/** One instance of one side: what it is, and where the lockfile puts it. */
interface Instance {
  readonly name: string;
  readonly path: string;
  readonly entry: LockfileEntry;
}

/** One instance pair, with the side each half came from. */
export interface InstancePair {
  /** What the two sides were matched on: a path for npm, `name@version` for pnpm. */
  readonly key: string;
  readonly basePath: string | undefined;
  readonly headPath: string | undefined;
  readonly before: LockfileEntry | undefined;
  readonly after: LockfileEntry | undefined;
}

/**
 * Both snapshots' instances, matched with each other.
 *
 * Every pair comes back, including one held on one side only, which is what
 * makes an addition and a removal readable.
 */
export function pairInstances(
  base: LockfileSnapshot,
  head: LockfileSnapshot,
): readonly InstancePair[] {
  const byIdentity = base.lockfileVersion >= 6 && head.lockfileVersion >= 6;
  const before = instances(base, byIdentity);
  const after = instances(head, byIdentity);

  const pairs: InstancePair[] = [];
  const matched = new Set<string>();
  for (const [key, left] of before) {
    const right = after.get(key);
    if (right === undefined) {
      continue;
    }
    matched.add(key);
    pairs.push(pair(key, left, right));
  }
  return [...pairs, ...leftovers(byIdentity, before, after, matched)];
}

/**
 * What is left once the instances both sides hold were paired off, by name.
 *
 * `acorn` at 8.16.0 and 8.18.0 becoming 8.18.0 and 8.19.0 leaves 8.16.0 and
 * 8.19.0: the 8.18.0 in both is one package and drops out here, so what
 * remains is one name that moved rather than a removal and an addition. Where
 * more than one of each is left, the versions are paired in order — lowest with
 * lowest — so a package that gained and lost a version reports the move it
 * actually made, and the version it stopped or started holding stands alone.
 *
 * npm's leftovers are not paired this way: there an unmatched path is a second
 * install of a package that came or went, and calling it a change of one
 * instance would hide that.
 */
function leftovers(
  byIdentity: boolean,
  before: ReadonlyMap<string, Instance>,
  after: ReadonlyMap<string, Instance>,
  matched: ReadonlySet<string>,
): readonly InstancePair[] {
  const unmatched = (entries: ReadonlyMap<string, Instance>): Instance[] =>
    [...entries].filter(([key]) => !matched.has(key)).map(([, instance]) => instance);

  const left = unmatched(before);
  const right = unmatched(after);
  if (!byIdentity) {
    return [
      ...left.map((instance) => pair(instance.path, instance, undefined)),
      ...right.map((instance) => pair(instance.path, undefined, instance)),
    ];
  }

  const byName = new Map<string, { readonly before: Instance[]; readonly after: Instance[] }>();
  const group = (name: string): { before: Instance[]; after: Instance[] } => {
    const found = byName.get(name) ?? { before: [], after: [] };
    byName.set(name, found);
    return found;
  };
  for (const instance of left) group(instance.name).before.push(instance);
  for (const instance of right) group(instance.name).after.push(instance);

  const pairs: InstancePair[] = [];
  for (const [name, held] of byName) {
    const lower = inVersionOrder(held.before);
    const higher = inVersionOrder(held.after);
    const shared = Math.min(lower.length, higher.length);
    for (const [index, instance] of lower.entries()) {
      pairs.push(
        pair(
          `${name}@${instance.entry.version ?? ""}`,
          instance,
          index < shared ? higher[index] : undefined,
        ),
      );
    }
    for (const instance of higher.slice(shared)) {
      pairs.push(pair(`${name}@${instance.entry.version ?? ""}`, undefined, instance));
    }
  }
  return pairs;
}

/**
 * One name's leftovers, lowest version first.
 *
 * A version this cannot read has no place in the order, and keeps where it was
 * rather than being moved to either end.
 */
function inVersionOrder(entries: readonly Instance[]): readonly Instance[] {
  return [...entries].sort((left, right) => {
    const difference = compareVersions(left.entry.version ?? "", right.entry.version ?? "");
    return difference === undefined ? 0 : difference < 0 ? -1 : difference > 0 ? 1 : 0;
  });
}

/**
 * Each side's instances, keyed the way that side's lockfile keys them.
 *
 * A key two entries share — a pnpm package installed at two paths — keeps the
 * first: they are one package at one version, and a diff has nothing to say
 * about the second.
 */
function instances(snapshot: LockfileSnapshot, byIdentity: boolean): Map<string, Instance> {
  const out: Map<string, Instance> = new Map();
  for (const [path, entry] of snapshot.entries) {
    if (path === "") {
      // The project itself: not a dependency of anything.
      continue;
    }
    const name = entry.name ?? packageNameFromPath(path) ?? path;
    const key = byIdentity ? `${name}@${entry.version ?? ""}` : path;
    if (!out.has(key)) {
      out.set(key, { name, path, entry });
    }
  }
  return out;
}

function pair(key: string, left: Instance | undefined, right: Instance | undefined): InstancePair {
  return {
    key,
    basePath: left?.path,
    headPath: right?.path,
    before: left?.entry,
    after: right?.entry,
  };
}
