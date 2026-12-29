/**
 * Reading a `pnpm-lock.yaml` *document*: the YAML in, the graph out.
 *
 * pnpm records a dependency graph, not an installation layout. This module
 * reads the shapes pnpm has written — v6 (pnpm 8), where one `packages` map
 * holds both the resolutions and the graph, and v9 (pnpm 9+), where `packages`
 * holds resolution and `snapshots` the graph — and returns the two maps the
 * layout half needs: every package by `name@version`, and every importer's and
 * package's dependency declarations resolved to instances or to workspace links.
 *
 * What it deliberately does *not* do is decide where anything is installed; that
 * is `pnpm-lockfile-layout.ts`, and keeping the two apart is why the document
 * here never mentions a `node_modules` path.
 *
 * Nothing in here throws at a bad document: `readDocument` reports `malformed`,
 * `unsupported-version` or `unresolved-dependency`, because an unreadable
 * lockfile must never become an empty graph, which would diff as "nothing
 * changed" — nor a graph with a dependency quietly missing from it.
 */

import {
  plainVersion,
  splitAtKey,
  splitKey,
  splitSlashedKey,
  versionOf,
  type PackageKey,
} from "./pnpm-lockfile-keys.js";
import { normalizeDir } from "./pnpm-lockfile-paths.js";
import { compareVersions, satisfies } from "./semver-range.js";
import { parseYamlDocument, type YamlValue } from "./yaml-subset.js";

/** The `lockfileVersion` values this module reads. */
export type PnpmLockfileVersion = 6 | 9;

/** Why a `pnpm-lock.yaml` could not be read. */
export type PnpmParseFailure =
  | { readonly ok: false; readonly kind: "unsupported-version"; readonly lockfileVersion: number }
  | { readonly ok: false; readonly kind: "malformed"; readonly detail: string }
  | {
      readonly ok: false;
      readonly kind: "unresolved-dependency";
      readonly name: string;
      readonly value: string;
      readonly detail: string;
    };

/** One dependency declaration, resolved to an instance or a link. */
export interface Edge {
  /** The name the manifest declares, which is an alias when it is one. */
  readonly declared: string;
  /** The package the declaration points at. */
  readonly target: string;
  /** The `name@version` instance the edge reaches, once resolved. */
  readonly id: string | undefined;
  /** The directory a workspace link points at, relative to the importer. */
  readonly link: string | undefined;
  readonly dev: boolean;
  readonly optional: boolean;
}

/** A manifest of the repository: the project root, or one workspace. */
export interface Importer {
  readonly dir: string;
  readonly edges: readonly Edge[];
}

/** A package the lockfile names, keyed by `name@version`. */
export interface Package {
  readonly name: string;
  readonly version: string;
  readonly integrity: string | undefined;
  readonly resolved: string | undefined;
  readonly optional: boolean;
  readonly dev: boolean;
  readonly os: unknown;
  readonly cpu: unknown;
}

/** What a document contributed, before the walk. */
export interface Graph {
  readonly packages: ReadonlyMap<string, Package>;
  readonly importers: readonly Importer[];
  /** A package's own edges, keyed by `name@version`. */
  readonly edges: ReadonlyMap<string, readonly Edge[]>;
}

/** A `pnpm-lock.yaml` document that read as the graph it describes. */
export type PnpmDocument =
  | { readonly ok: true; readonly graph: Graph; readonly lockfileVersion: PnpmLockfileVersion }
  | PnpmParseFailure;

/** A declaration this reader could not resolve to anything in the document. */
interface Problem {
  /** The package the declaration names. */
  readonly name: string;
  /** The version or range the document records for it. */
  readonly value: string;
  /** Which manifest or package the declaration was read from. */
  readonly where: string;
}

/**
 * The document's resolutions, plus what could not be resolved against them.
 *
 * Resolution problems are collected rather than thrown or dropped: an edge to a
 * package the file does not contain is a lockfile this reader cannot describe,
 * and the caller has to be told which name and value went missing.
 */
interface Read {
  readonly packages: Map<string, Package>;
  readonly problems: Problem[];
}

/**
 * Reads a `pnpm-lock.yaml` document into the graph it describes. Never throws.
 *
 * The layout of the install is `pnpm-lockfile-layout.ts`'s job; this stops at
 * "what the document says".
 */
export function readDocument(raw: string): PnpmDocument {
  const document = parseYamlDocument(raw);
  if (!document.ok) {
    // A future pnpm is expected to write a v13 document as JSON with trailing
    // commas, which the YAML subset here does not read — but the version is
    // still recognisable in the text, and "v13 is not supported yet" is the
    // true answer where "malformed" would send the user looking for a broken
    // file. Only a version of pnpm's that this does not read is answered that
    // way: an npm v3 lockfile, or a v6/v9 file with something wrong in it, is
    // still malformed.
    const sniffed = sniffLockfileVersion(raw);
    if (sniffed !== undefined && sniffed >= 6 && !isReadVersion(sniffed)) {
      return { ok: false, kind: "unsupported-version", lockfileVersion: sniffed };
    }
    return { ok: false, kind: "malformed", detail: document.detail };
  }
  const root = asObject(document.value);
  if (root === undefined) {
    return { ok: false, kind: "malformed", detail: "the document is not a mapping" };
  }

  const version = lockfileVersionOf(root["lockfileVersion"]);
  if (version === undefined) {
    return { ok: false, kind: "malformed", detail: "`lockfileVersion` is missing or not a number" };
  }
  if (!isReadVersion(version)) {
    return { ok: false, kind: "unsupported-version", lockfileVersion: version };
  }

  const read: Read = { packages: new Map(), problems: [] };
  try {
    const graph = version === 6 ? readV6(root, read) : readV9(root, read);
    if (read.problems.length > 0) {
      return unresolved(read.problems);
    }
    return { ok: true, graph, lockfileVersion: version };
  } catch (cause) {
    return {
      ok: false,
      kind: "malformed",
      detail: cause instanceof Error ? cause.message : String(cause),
    };
  }
}

/**
 * The answer when a declaration names nothing the document contains.
 *
 * The dependency set is unknown, so the lockfile cannot be diffed against
 * anything: reporting the packages around it as unchanged would be a claim
 * about a file whose dependencies are only partly read.
 */
function unresolved(problems: readonly Problem[]): PnpmParseFailure {
  const [first, ...rest] = problems;
  const more = rest.length > 0 ? ` (${rest.length} more)` : "";
  return {
    ok: false,
    kind: "unresolved-dependency",
    name: first!.name,
    value: first!.value,
    detail:
      `${first!.where} depends on ${first!.name} '${first!.value}', and no version of ` +
      `${first!.name} in this lockfile satisfies that${more}`,
  };
}

/** The major version a `lockfileVersion` names, from `9`, `9.0` or `"9.0"`. */
export function lockfileVersionOf(value: YamlValue | undefined): number | undefined {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value : "";
  const major = /^(\d+)/u.exec(text.trim());
  return major === null ? undefined : Number(major[1]);
}

/**
 * The version the raw text names, for a document that would not parse at all.
 *
 * The last mention wins, so a version written into a later document of a stream
 * is the one reported. This is a last resort and reads nothing but the version:
 * it exists to answer "this version is not supported yet" for a document whose
 * shape this subset cannot read.
 */
function sniffLockfileVersion(raw: string): number | undefined {
  let found: number | undefined;
  for (const match of raw.matchAll(/["']?lockfileVersion["']?\s*:\s*["']?(\d+)/gu)) {
    found = Number(match[1]);
  }
  return found;
}

/** The dependency maps pnpm writes. */
const DEP_FIELDS = ["dependencies", "devDependencies", "optionalDependencies"] as const;

/** A pnpm lockfile version this reads: pnpm 8's v6, pnpm 9+'s v9. */
function isReadVersion(version: number): version is PnpmLockfileVersion {
  return version === 6 || version === 9;
}

/**
 * Adds a package's edges to the graph.
 *
 * Several snapshots can share one `name@version` — a package built against two
 * different peers appears once per peer set — and each may declare its own
 * dependencies, so the edges of *every* variant are kept. Overwriting them
 * would drop the last variant's dependencies out of the install entirely: one
 * real lockfile lost 48 packages that way, `esbuild@0.27.7` and its platform
 * binaries among them.
 */
function addEdges(edges: Map<string, Edge[]>, id: string, added: readonly Edge[]): void {
  const existing = edges.get(id);
  edges.set(id, existing === undefined ? [...added] : [...existing, ...added]);
}

/** The v6 document: one `packages` map with resolution and the whole graph. */
function readV6(root: Record<string, YamlValue>, read: Read): Graph {
  const edges = new Map<string, Edge[]>();
  // A list and not a map by id: the same version is there once for each set of
  // peers, and each of those can depend on other versions.
  const nodes: { readonly id: string; readonly node: Record<string, YamlValue> }[] = [];
  for (const [key, value] of Object.entries(asObject(root["packages"]) ?? {})) {
    const identity = splitKey(key);
    if (identity === undefined) {
      continue;
    }
    const id = `${identity.name}@${identity.version}`;
    const node = asObject(value) ?? {};
    read.packages.set(id, {
      name: identity.name,
      version: identity.version,
      integrity: textOf(asObject(node["resolution"])?.["integrity"]),
      resolved: remoteSource(node),
      optional: node["optional"] === true,
      dev: node["dev"] === true,
      os: node["os"],
      cpu: node["cpu"],
    });
    nodes.push({ id, node });
  }

  // Every resolution first, then the graph: the file lists packages by name,
  // not by what depends on what, so a package's own dependency map usually names
  // packages further down. Resolving as each entry is read would leave those
  // edges pointing at nothing.
  for (const { id, node } of nodes) {
    addEdges(edges, id, readEdges(read, node, "version", `the package ${id}`));
  }

  // A single project writes its dependency maps at the top level; a workspace
  // root writes them under `importers`, so the two are not both read as the
  // project root's own.
  const importers: Importer[] = [];
  for (const [dir, value] of Object.entries(asObject(root["importers"]) ?? {})) {
    importers.push({
      dir: normalizeDir(dir),
      edges: readEdges(read, asObject(value) ?? {}, "specifier", manifestWhere(dir)),
    });
  }
  if (!importers.some((importer) => importer.dir === "")) {
    const own = readEdges(read, root, "specifier", ROOT);
    if (own.length > 0) {
      importers.push({ dir: "", edges: own });
    }
  }
  if (importers.length === 0) {
    // A v6 document with no dependency map anywhere names no install layout at
    // all; diffing it would read as "nothing changed".
    throw new Error("the document has no `importers` and no dependency maps");
  }
  return { packages: read.packages, importers, edges };
}

/** The v9 document: `packages` holds resolution, `snapshots` the graph. */
function readV9(root: Record<string, YamlValue>, read: Read): Graph {
  for (const [key, value] of Object.entries(asObject(root["packages"]) ?? {})) {
    const identity = splitKey(key);
    if (identity === undefined) {
      continue;
    }
    const node = asObject(value) ?? {};
    read.packages.set(`${identity.name}@${identity.version}`, {
      name: identity.name,
      version: identity.version,
      integrity: textOf(asObject(node["resolution"])?.["integrity"]),
      resolved: remoteSource(node),
      optional: node["optional"] === true,
      dev: false,
      os: node["os"],
      cpu: node["cpu"],
    });
  }

  const edges = new Map<string, Edge[]>();
  for (const [key, value] of Object.entries(asObject(root["snapshots"]) ?? {})) {
    const identity = splitKey(key);
    if (identity === undefined) {
      continue;
    }
    const id = `${identity.name}@${identity.version}`;
    addEdges(edges, id, readEdges(read, asObject(value) ?? {}, "version", `the package ${id}`));
  }

  const importers: Importer[] = [];
  for (const [dir, value] of Object.entries(asObject(root["importers"]) ?? {})) {
    importers.push({
      dir: normalizeDir(dir),
      edges: readImporterEdges(read, asObject(value) ?? {}, manifestWhere(dir)),
    });
  }
  if (importers.length === 0) {
    throw new Error("the `importers` map is missing");
  }
  return { packages: read.packages, importers, edges };
}

/** How a manifest is named in a problem's reason: the root, or a member. */
const ROOT = "the project root";

function manifestWhere(dir: string): string {
  const directory = normalizeDir(dir);
  return directory === "" ? ROOT : `the workspace member ${directory}`;
}

/**
 * The dependency maps of a package, or of a v6 importer.
 *
 * A package's map resolves to versions; a v6 importer's holds the specifiers
 * it asked for, which is why the caller says which one it is looking at. A v6
 * declaration is written as an `{specifier, version}` pair where a v9 one is;
 * a package's own map is always a bare string.
 */
function readEdges(
  read: Read,
  node: Record<string, YamlValue>,
  kind: "version" | "specifier",
  where: string,
): readonly Edge[] {
  const edges: Edge[] = [];
  for (const field of DEP_FIELDS) {
    const map = asObject(node[field]);
    if (map === undefined) {
      continue;
    }
    for (const [declared, value] of Object.entries(map)) {
      const pair = asObject(value);
      const specifier =
        pair === undefined
          ? kind === "specifier"
            ? textOf(value)
            : undefined
          : textOf(pair["specifier"]);
      const version =
        pair === undefined
          ? kind === "version"
            ? textOf(value)
            : undefined
          : textOf(pair["version"]);
      if (specifier === undefined && version === undefined) {
        continue;
      }
      edges.push(edge(read, declared, field, { specifier, version }, where));
    }
  }
  return edges;
}

/** The dependency maps of a v9 importer, where each entry carries both fields. */
function readImporterEdges(
  read: Read,
  node: Record<string, YamlValue>,
  where: string,
): readonly Edge[] {
  const edges: Edge[] = [];
  for (const field of DEP_FIELDS) {
    const map = asObject(node[field]);
    if (map === undefined) {
      continue;
    }
    for (const [declared, value] of Object.entries(map)) {
      const entry = asObject(value) ?? {};
      edges.push(
        edge(
          read,
          declared,
          field,
          { specifier: textOf(entry["specifier"]), version: textOf(entry["version"]) },
          where,
        ),
      );
    }
  }
  return edges;
}

/** One declaration: which package it names, and which instance it reaches. */
function edge(
  read: Read,
  declared: string,
  field: (typeof DEP_FIELDS)[number],
  value: { readonly specifier: string | undefined; readonly version: string | undefined },
  where: string,
): Edge {
  const link = linkTarget(value.version) ?? linkTarget(value.specifier);
  const dev = field !== "dependencies";
  const optional = field === "optionalDependencies";
  if (link !== undefined) {
    return { declared, target: declared, id: undefined, link, dev, optional };
  }
  // A v6 declaration of another package's instance is written as a lockfile
  // key, `/name@version(peer)`, which carries the name the manifest does not.
  const stated = value.version ?? value.specifier;
  const slashed =
    stated !== undefined && stated.startsWith("/") ? splitSlashedKey(stated) : undefined;
  const aliased = stated === undefined ? undefined : aliasedInstance(stated, read.packages);
  const target =
    slashed?.name ??
    aliased?.name ??
    aliasedName(value.specifier) ??
    aliasedName(declared) ??
    declared;
  const version = slashed?.version ?? aliased?.version ?? stated;
  const id = version === undefined ? undefined : resolveTarget(read, target, version, where);
  return { declared, target, id, link: undefined, dev, optional };
}

/**
 * The package a recorded version points at when the declaration is an alias.
 *
 * An alias's `version` is not a version of the declared name: pnpm writes the
 * `name@version` of the package it resolved *to* (`typescript57: {specifier:
 * npm:typescript@5.7, version: typescript@5.7.3}`). Read as a version of the
 * declared name it matches nothing, and the range fallback then answers with
 * whichever version of that name sorts highest — the right package at the wrong
 * version, which is worse than not knowing. So the key is recognised, and only
 * when the document really holds that instance.
 */
function aliasedInstance(
  stated: string,
  packages: ReadonlyMap<string, Package>,
): PackageKey | undefined {
  const key = splitAtKey(stated);
  if (key === undefined) {
    return undefined;
  }
  return packages.has(`${key.name}@${key.version}`) ? key : undefined;
}

/** The package behind an `npm:other@^1.0.0` or `here@npm:other@^1.0.0` spec. */
function aliasedName(spec: string | undefined): string | undefined {
  const text = spec ?? "";
  const prefixed = /^npm:(.+)$/u.exec(text);
  const body = prefixed === null ? /@npm:(.+)$/u.exec(text)?.[1] : prefixed[1];
  return body === undefined ? undefined : splitKey(body)?.name;
}

/** A `link:`, `workspace:` or `file:` specifier's target directory. */
function linkTarget(spec: string | undefined): string | undefined {
  const match = /^(?:link|workspace|file):(.+)$/u.exec((spec ?? "").trim());
  return match === null ? undefined : match[1]!.trim();
}

/** A resolution that points at bytes no registry serves. */
function remoteSource(node: Record<string, YamlValue>): string | undefined {
  const resolution = asObject(node["resolution"]) ?? {};
  const type = textOf(resolution["type"]);
  if (type === "git" || type === "hosted") {
    const repo = textOf(resolution["repo"]);
    const commit = textOf(resolution["commit"]);
    return repo === undefined
      ? `git+${type}`
      : `git+${repo}${commit === undefined ? "" : `#${commit}`}`;
  }
  if (type === "file" || type === "directory" || type === "local") {
    return `file:${textOf(resolution["path"]) ?? ""}`;
  }
  return textOf(resolution["tarball"]);
}

/**
 * The instance a declaration names.
 *
 * pnpm v6 records ranges in most places and v9 records versions, so both are
 * read the same way: an exact version wins when this lockfile has it, and
 * otherwise the value is a range and the resolutions in this same document
 * narrow it. When nothing in the document satisfies it there is no answer, and
 * the declaration is recorded as a problem rather than answered with the
 * highest version of that name: that guess names a package version this
 * lockfile does not install.
 */
function resolveTarget(read: Read, name: string, value: string, where: string): string | undefined {
  const stated = plainVersion(value.replace(/^npm:/u, ""));
  const exact = `${name}@${stated}`;
  if (read.packages.has(exact)) {
    return exact;
  }
  const candidates = [...read.packages.keys()]
    .filter((id) => id.slice(0, id.lastIndexOf("@")) === name)
    .map(versionOf);
  const matching = candidates.filter((candidate) => satisfies(candidate, stated));
  if (matching.length > 0) {
    return `${name}@${[...matching].sort((left, right) => compareVersions(right, left) ?? 0)[0]}`;
  }
  read.problems.push({ name, value, where });
  return undefined;
}

/** A mapping, when the value is one. */
export function asObject(value: YamlValue | undefined): Record<string, YamlValue> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, YamlValue>)
    : undefined;
}

/** A string, when the value is a non-empty one. */
export function textOf(value: YamlValue | undefined): string | undefined {
  if (typeof value === "string") {
    return value.trim() === "" ? undefined : value.trim();
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return undefined;
}
