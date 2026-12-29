/**
 * A uv lockfile as a set of packages Flama can compare.
 *
 * A `uv.lock` holds one `[[package]]` table per *resolution*, not per name: uv
 * resolves a package once per Python version and per platform, so the same
 * package can appear twice at two versions in one file. The entries here are
 * therefore kept apart by identity — name, version, where it came from and the
 * markers it was resolved for — rather than collapsed into a map keyed by name.
 * What a name holds across entries is kept beside them, because comparing a
 * package that appears twice has to be done name by name.
 *
 * This module holds no I/O. It turns the facts the Python helper read
 * (`uv-lock-facts.ts`) into entries, and works out for each one whether the
 * project depends on it directly or through another package, and whether it is
 * there to run the project or only to test it.
 */
import type { DependencyRole, DependencyScope } from "./lockfile-snapshot.js";
import type { UvDependencyFacts, UvLockFacts, UvPackageFacts } from "./uv-lock-facts.js";

/**
 * One package as the lockfile holds it: a name, a version, a source and the
 * markers that made uv resolve it.
 */
export interface UvLockEntry {
  /** The name as the lockfile writes it, which is not always the canonical one. */
  readonly name: string;
  /** The PEP 503 name, which is how two spellings of one package are compared. */
  readonly normalized: string;
  readonly version: string | undefined;
  readonly sourceKind: string;
  readonly sourceUrl: string | undefined;
  /** The revision the requirement asked for, when the source is a git one. */
  readonly ref: string | undefined;
  /** The commit uv resolved a git source to: what the build actually gets. */
  readonly commit: string | undefined;
  readonly artifactHash: string | undefined;
  readonly markers: readonly string[];
  /** True when it comes from PyPI, so a published version exists to compare. */
  readonly published: boolean;
  /** True for the project itself: a package of the lockfile, not a dependency. */
  readonly project: boolean;
  /** True for a workspace member: the project's own code, in another folder. */
  readonly workspace: boolean;
  /** What makes this entry one of the file's entries, and another entry its twin. */
  readonly identity: string;
  /** How an entry names itself in a sentence, markers and all. */
  readonly label: string;
  /**
   * How the project reaches it, and whether it runs the project or only tests it.
   *
   * These are never unknown: uv leaves out the edges it does not need to write,
   * so a package can sit in the file with nothing naming it. Reporting such an
   * entry as reached nowhere would be a claim the file does not make, so it keeps
   * the ordinary reading — a package of the project, reached through another one.
   */
  readonly role: DependencyRole;
  readonly scope: DependencyScope;
  /** The packages it needs, by PEP 503 name. */
  readonly needs: readonly string[];
}

/** Every entry of a lockfile, and how each was reached from the project. */
export interface UvLockSnapshot {
  readonly entries: ReadonlyMap<string, UvLockEntry>;
  readonly byName: ReadonlyMap<string, readonly UvLockEntry[]>;
  /**
   * The project's own packages — the root project and its workspace members —
   * which is where the dependency walk starts.
   *
   * A workspace does not always have a package at `.`: a virtual workspace root
   * holds no code, and the members are what depends on what. So the walk starts
   * from every entry that is the project's own, not only from `.`.
   */
  readonly roots: readonly UvLockEntry[];
  readonly packageCount: number;
}

/** One step of the walk: a name reached from the project, and why. */
interface Reach {
  readonly name: string;
  readonly role: DependencyRole;
  readonly depth: number;
}

/**
 * What an entry is reported as before the walk says otherwise, and for one the
 * walk reaches nowhere: the project's own package, through another package.
 */
const NOT_RECORD: Readonly<{ role: DependencyRole; scope: DependencyScope }> = {
  role: "production",
  scope: "transitive",
};

/** How far a role goes: a package the project runs beats one it only tests with. */
const ROLE_RANK: Record<DependencyRole, number> = { development: 0, optional: 1, production: 2 };

/**
 * The name PyPI compares on (PEP 503).
 *
 * `Flask-Ext`, `flask_ext` and `FLASK.ext` are one package: the name is
 * lowercased, and runs of `-`, `_` and `.` stand for one another.
 */
export function normalizeName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[-_.]+/g, "-");
}

/** Turns what the helper read into entries, and works out how each is used. */
export function toSnapshot(facts: UvLockFacts): UvLockSnapshot {
  const held = new Map<string, UvLockEntry>();
  const reads = new Map<string, UvPackageFacts>();
  const seeds: string[] = [];
  for (const read of facts.packages) {
    const entry = toEntry(read);
    // Two tables that name the same package at the same version, from the same
    // place, for the same markers and pointing at the same bytes, are one entry
    // however many times the file writes them. uv does not write them, so a
    // second copy is noise.
    if (held.has(entry.identity)) continue;
    held.set(entry.identity, entry);
    reads.set(entry.identity, read);
    if (entry.project || entry.workspace) seeds.push(entry.identity);
  }
  const reached = walk(
    byNormalizedName(held.values()),
    seeds.flatMap((identity) => seedsOf(reads.get(identity))),
  );
  const entries = new Map<string, UvLockEntry>();
  for (const [identity, entry] of held) {
    const way = reached.get(identity);
    entries.set(
      identity,
      way === undefined
        ? entry
        : { ...entry, role: way.role, scope: way.direct ? "direct" : "transitive" },
    );
  }
  return {
    entries,
    byName: byNormalizedName(entries.values()),
    roots: [...entries.values()].filter((entry) => entry.project || entry.workspace),
    packageCount: facts.packages.length,
  };
}

function byNormalizedName(
  entries: Iterable<UvLockEntry>,
): ReadonlyMap<string, readonly UvLockEntry[]> {
  const byName = new Map<string, UvLockEntry[]>();
  for (const entry of entries) {
    const group = byName.get(entry.normalized) ?? [];
    group.push(entry);
    byName.set(entry.normalized, group);
  }
  return byName;
}

function toEntry(read: UvPackageFacts): UvLockEntry {
  const kind = read.source.kind;
  const locator = read.source.url ?? "";
  const project = isProjectRoot(kind, locator);
  const markers = read.resolutionMarkers;
  return {
    name: read.name,
    normalized: normalizeName(read.name),
    version: read.version,
    sourceKind: kind,
    sourceUrl: read.source.url,
    ref: read.source.ref,
    commit: read.source.commit,
    artifactHash: read.artifact?.hash,
    markers,
    published: kind === "registry",
    project,
    workspace: !project && (kind === "editable" || kind === "virtual"),
    identity: identityOf(read.name, read.version, kind, markers, read),
    label:
      `${read.name}@${read.version ?? "no version"}` +
      (markers.length > 0 ? ` (${markers.join(" and ")})` : ""),
    role: NOT_RECORD.role,
    scope: NOT_RECORD.scope,
    needs: [...read.dependencies, ...allGroups(read)].map((edge) => normalizeName(edge.name)),
  };
}

/**
 * Whether a source is the project the lockfile belongs to rather than a package of it.
 *
 * uv writes the root project as `virtual = "."` or `editable = "."`, depending on
 * whether the project is packaged. A workspace member gets the same two sources
 * with a path, and is the repository's own code too.
 *
 * A `directory` source is left out of this: uv writes it both for a path
 * dependency and, in some layouts, for a member, and telling the two apart needs
 * the file system rather than the lockfile. It is reported as an off-index source
 * instead, which is the careful answer either way.
 */
function isProjectRoot(kind: string, locator: string): boolean {
  return (kind === "editable" || kind === "virtual") && (locator === "" || locator === ".");
}

/**
 * The name of an entry: what two lockfiles have to agree on for it to be one entry.
 *
 * What it points at belongs in there as well as its name and version. A git entry
 * moving to another commit and a version whose bytes changed are both changes a
 * pull request made, and an identity that only held the name and the version would
 * call the two files the same and report nothing at all. `diffUvLocks` then pairs
 * the two entries by the resolution they were made for and reports the move.
 */
function identityOf(
  name: string,
  version: string | undefined,
  kind: string,
  markers: readonly string[],
  held: UvPackageFacts,
): string {
  const where = markers.length > 0 ? ` [${markers.join(", ")}]` : "";
  // The commit a git package was resolved to, ahead of the revision asked for:
  // two entries differing only in that commit are two different packages.
  const points = held.source.commit ?? held.source.ref ?? held.artifact?.hash ?? "";
  return `${normalizeName(name)}@${version ?? "no version"} (${kind})${where} ${points}`;
}

function allGroups(read: UvPackageFacts): readonly UvDependencyFacts[] {
  return [
    ...Object.values(read.optionalDependencies),
    ...Object.values(read.devDependencies),
  ].flat();
}

/**
 * The packages the project itself asks for, and what each is for.
 *
 * The project's own package holds three kinds of dependency: the ones it needs to
 * run, the extras it offers, and the dependency groups it develops with. Which of
 * them a package came from is only known at this first step; after that a package
 * keeps the reason it was first reached for.
 *
 * The groups are followed for every package, not only the project's: uv resolves
 * an extra or a group of a dependency into the lockfile too, so a package held
 * there is a package this project depends on one way or another.
 */
function seedsOf(read: UvPackageFacts | undefined): readonly Reach[] {
  if (read === undefined) return [];
  const from = (edges: readonly UvDependencyFacts[], role: DependencyRole): readonly Reach[] =>
    edges.map((edge) => ({ name: normalizeName(edge.name), role, depth: 1 }));
  return [
    ...from(read.dependencies, "production"),
    ...from(Object.values(read.optionalDependencies).flat(), "optional"),
    ...from(Object.values(read.devDependencies).flat(), "development"),
  ];
}

/**
 * Walks the dependency graph from the project, and records for every package the
 * strongest way it was reached: production before optional before development,
 * and direct before reached through another package.
 *
 * The lockfile does not say what the app installs — that is in the manifest — so
 * a package is only ever claimed to be depended on, never to be installed.
 */
function walk(
  byName: ReadonlyMap<string, readonly UvLockEntry[]>,
  seeds: readonly Reach[],
): ReadonlyMap<string, { readonly role: DependencyRole; readonly direct: boolean }> {
  const reached = new Map<string, { readonly role: DependencyRole; readonly direct: boolean }>();
  const queue = [...seeds];
  while (queue.length > 0) {
    const next = queue.shift();
    if (next === undefined) break;
    const direct = next.depth === 1;
    for (const entry of byName.get(next.name) ?? []) {
      const held = reached.get(entry.identity);
      const better =
        held === undefined ||
        ROLE_RANK[next.role] > ROLE_RANK[held.role] ||
        (next.role === held.role && direct && !held.direct);
      // Only a stronger way of reaching a package sends the walk on, so a cycle
      // cannot keep it going and an entry expands a bounded number of times.
      if (!better) continue;
      reached.set(entry.identity, { role: next.role, direct });
      for (const needs of entry.needs) {
        queue.push({ name: needs, role: next.role, depth: next.depth + 1 });
      }
    }
  }
  return reached;
}
