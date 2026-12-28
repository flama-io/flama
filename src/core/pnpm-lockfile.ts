/**
 * Reading a `pnpm-lock.yaml` into the same shape an npm lockfile becomes.
 *
 * pnpm records a **dependency graph**, not an installation layout: versions
 * live in a `packages` map (v6) or in `packages` plus `snapshots` (v9), and
 * which directories they belong to is only implied by the edges. This module
 * walks those edges from every importer and restores the two things a diff
 * needs:
 *
 * - an entry per installed *instance*, keyed by the `node_modules` path it is
 *   found at, so the diff and everything downstream (`packageNameFromPath`,
 *   `ownerManifestPath`, the checks that report a path) behave as they do for
 *   npm;
 * - whether an instance is production, development or optional, and whether
 *   something in the repository asked for it by name.
 *
 * Two decisions are worth stating, because pnpm does not answer them:
 *
 * - **A peer-dependency suffix identifies a build, not a package.**
 *   `left-pad@1.0.0(react@18.0.0)` and `left-pad@1.0.0(react@19.0.0)` are one
 *   package at one version, resolved twice. What a pull request changes is the
 *   *package*, so instances are keyed by name and version and peer variants of
 *   one version collapse into a single entry.
 * - **Only an importer's edge makes a package direct.** A package reached only
 *   through another package is transitive wherever it sits, which is the rule
 *   `lockfile-snapshot.ts` already applies to npm.
 *
 * A lockfile of a version this does not read is `unsupported-version`, and one
 * that cannot be read at all is `malformed` — never an empty snapshot, which
 * would diff as "nothing changed".
 */

import type { LockfileEntry, LockfileSnapshot } from "./lockfile-snapshot.js";
import { compareVersions, satisfies } from "./semver-range.js";
import { parseYamlDocument, type YamlValue } from "./yaml-subset.js";

/** The `lockfileVersion` values this module reads. */
export type PnpmLockfileVersion = 6 | 9;

/** Why a `pnpm-lock.yaml` could not be read. */
export type PnpmParseFailure =
  | { readonly ok: false; readonly kind: "unsupported-version"; readonly lockfileVersion: number }
  | { readonly ok: false; readonly kind: "malformed"; readonly detail: string };

/** {@link parsePnpmLockfile} result. */
export type PnpmParseResult =
  | {
      readonly ok: true;
      readonly snapshot: LockfileSnapshot;
      readonly lockfileVersion: PnpmLockfileVersion;
    }
  | PnpmParseFailure;

/** One dependency declaration, resolved to an instance or a link. */
interface Edge {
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
interface Importer {
  readonly dir: string;
  readonly edges: readonly Edge[];
}

/** A package the lockfile names, keyed by `name@version`. */
interface Package {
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
interface Graph {
  readonly packages: ReadonlyMap<string, Package>;
  readonly importers: readonly Importer[];
  /** A package's own edges, keyed by `name@version`. */
  readonly edges: ReadonlyMap<string, readonly Edge[]>;
}

/** One package, installed once however many peers resolve it. */
interface Instance {
  readonly id: string;
  path: string;
  prod: boolean;
  directFrom: Set<string>;
  alias: string | undefined;
}

/** Reads a `pnpm-lock.yaml` document. Never throws. */
export function parsePnpmLockfile(raw: string): PnpmParseResult {
  const document = parseYamlDocument(raw);
  if (!document.ok) {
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
  if (version !== 6 && version !== 9) {
    return { ok: false, kind: "unsupported-version", lockfileVersion: version };
  }

  let graph: Graph;
  try {
    graph = version === 6 ? readV6(root) : readV9(root);
  } catch (cause) {
    return {
      ok: false,
      kind: "malformed",
      detail: cause instanceof Error ? cause.message : String(cause),
    };
  }
  return { ok: true, lockfileVersion: version, snapshot: walk(version, graph) };
}

/** The major version a `lockfileVersion` names, from `9`, `9.0` or `"9.0"`. */
function lockfileVersionOf(value: YamlValue | undefined): number | undefined {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value : "";
  const major = /^(\d+)/u.exec(text.trim());
  return major === null ? undefined : Number(major[1]);
}

/** The dependency maps pnpm writes. */
const DEP_FIELDS = ["dependencies", "devDependencies", "optionalDependencies"] as const;

/** The v6 document: one `packages` map with resolution and the whole graph. */
function readV6(root: Record<string, YamlValue>): Graph {
  const packages = new Map<string, Package>();
  const edges = new Map<string, readonly Edge[]>();
  for (const [key, value] of Object.entries(asObject(root["packages"]) ?? {})) {
    const identity = splitKey(key);
    if (identity === undefined) {
      continue;
    }
    const id = `${identity.name}@${identity.version}`;
    const node = asObject(value) ?? {};
    packages.set(id, {
      name: identity.name,
      version: identity.version,
      integrity: textOf(asObject(node["resolution"])?.["integrity"]),
      resolved: remoteSource(node),
      optional: node["optional"] === true,
      dev: node["dev"] === true,
      os: node["os"],
      cpu: node["cpu"],
    });
    edges.set(id, readEdges(node, "version", packages));
  }

  // A single project writes its dependency maps at the top level; a workspace
  // root writes them under `importers`, so the two are not both read as the
  // project root's own.
  const importers: Importer[] = [];
  for (const [dir, value] of Object.entries(asObject(root["importers"]) ?? {})) {
    importers.push({
      dir: normalizeDir(dir),
      edges: readEdges(asObject(value) ?? {}, "specifier", packages),
    });
  }
  if (!importers.some((importer) => importer.dir === "")) {
    const own = readEdges(root, "specifier", packages);
    if (own.length > 0) {
      importers.push({ dir: "", edges: own });
    }
  }
  if (importers.length === 0) {
    // A v6 document with no dependency map anywhere names no install layout at
    // all; diffing it would read as "nothing changed".
    throw new Error("the document has no `importers` and no dependency maps");
  }
  return { packages, importers, edges };
}

/** The v9 document: `packages` holds resolution, `snapshots` the graph. */
function readV9(root: Record<string, YamlValue>): Graph {
  const packages = new Map<string, Package>();
  for (const [key, value] of Object.entries(asObject(root["packages"]) ?? {})) {
    const identity = splitKey(key);
    if (identity === undefined) {
      continue;
    }
    const node = asObject(value) ?? {};
    packages.set(`${identity.name}@${identity.version}`, {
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

  const edges = new Map<string, readonly Edge[]>();
  for (const [key, value] of Object.entries(asObject(root["snapshots"]) ?? {})) {
    const identity = splitKey(key);
    if (identity === undefined) {
      continue;
    }
    edges.set(
      `${identity.name}@${identity.version}`,
      readEdges(asObject(value) ?? {}, "version", packages),
    );
  }

  const importers: Importer[] = [];
  for (const [dir, value] of Object.entries(asObject(root["importers"]) ?? {})) {
    importers.push({
      dir: normalizeDir(dir),
      edges: readImporterEdges(asObject(value) ?? {}, packages),
    });
  }
  if (importers.length === 0) {
    throw new Error("the `importers` map is missing");
  }
  return { packages, importers, edges };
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
  node: Record<string, YamlValue>,
  kind: "version" | "specifier",
  packages: ReadonlyMap<string, Package>,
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
      edges.push(edge(declared, field, { specifier, version }, packages));
    }
  }
  return edges;
}

/** The dependency maps of a v9 importer, where each entry carries both fields. */
function readImporterEdges(
  node: Record<string, YamlValue>,
  packages: ReadonlyMap<string, Package>,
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
          declared,
          field,
          { specifier: textOf(entry["specifier"]), version: textOf(entry["version"]) },
          packages,
        ),
      );
    }
  }
  return edges;
}

/** One declaration: which package it names, and which instance it reaches. */
function edge(
  declared: string,
  field: (typeof DEP_FIELDS)[number],
  value: { readonly specifier: string | undefined; readonly version: string | undefined },
  packages: ReadonlyMap<string, Package>,
): Edge {
  const link = linkTarget(value.version) ?? linkTarget(value.specifier);
  const dev = field !== "dependencies";
  const optional = field === "optionalDependencies";
  if (link !== undefined) {
    return { declared, target: declared, id: undefined, link, dev, optional };
  }
  // A v6 declaration of another package's instance is written as a lockfile
  // key, `/name/version[_peer]`, which carries the name the manifest does not.
  const stated = value.version ?? value.specifier;
  const slashed =
    stated !== undefined && stated.startsWith("/") ? splitSlashedKey(stated) : undefined;
  const target = slashed?.name ?? aliasedName(value.specifier) ?? aliasedName(declared) ?? declared;
  const version = slashed?.version ?? stated;
  const id = version === undefined ? undefined : resolveTarget(target, version, packages);
  return { declared, target, id, link: undefined, dev, optional };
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
 * narrow it. That cannot invent a version the lockfile does not contain.
 */
function resolveTarget(
  name: string,
  value: string,
  packages: ReadonlyMap<string, Package>,
): string | undefined {
  const stated = plainVersion(value.replace(/^npm:/u, ""));
  const exact = `${name}@${stated}`;
  if (packages.has(exact)) {
    return exact;
  }
  return resolveRange(name, value, packages);
}

/** The version a recorded value names, without any peer-dependency suffix. */
function plainVersion(value: string): string {
  let text = value.trim();
  for (const marker of ["(", "_"]) {
    const cut = text.indexOf(marker);
    if (cut !== -1) {
      text = text.slice(0, cut);
    }
  }
  return text.trim();
}

/**
 * The instances a range could name, highest first.
 *
 * Every candidate is a real resolution from this same lockfile, so falling
 * back to the highest one when nothing satisfies the range still names a
 * package this document contains rather than a guess from outside it.
 */
function resolveRange(
  name: string,
  range: string | undefined,
  packages: ReadonlyMap<string, Package>,
): string | undefined {
  const candidates = [...packages.keys()].filter((id) => id.slice(0, id.lastIndexOf("@")) === name);
  if (candidates.length === 0) {
    return undefined;
  }
  const matching =
    range === undefined
      ? candidates
      : candidates.filter((id) => satisfies(id.slice(id.lastIndexOf("@") + 1), range));
  const pool = matching.length > 0 ? matching : candidates;
  return [...pool].sort((left, right) => {
    const order = compareVersions(versionOf(right), versionOf(left));
    return order ?? 0;
  })[0];
}

/** The walk: every package the importers reach becomes one instance. */
function walk(version: PnpmLockfileVersion, graph: Graph): LockfileSnapshot {
  const instances = collect(graph);
  const entries = new Map<string, LockfileEntry>();

  for (const importer of graph.importers) {
    const names = new Set<string>();
    for (const edge of importer.edges) {
      names.add(edge.declared);
      names.add(edge.target);
    }
    entries.set(importer.dir, {
      name: importer.dir === "" ? undefined : baseName(importer.dir),
      version: undefined,
      integrity: undefined,
      resolved: undefined,
      link: importer.dir !== "",
      dev: false,
      optional: false,
      dependencies: names,
      commands: new Set<string>(),
      os: undefined,
      cpu: undefined,
    });
  }

  const taken = new Set<string>();
  // A workspace link whose directory pnpm did not list as an importer still
  // belongs to the repository; it is a link entry, with no version of its own.
  for (const importer of graph.importers) {
    for (const edge of importer.edges) {
      const dir = edge.link === undefined ? undefined : resolveFrom(importer.dir, edge.link);
      if (dir === undefined || entries.has(dir) || graph.importers.some((i) => i.dir === dir)) {
        continue;
      }
      entries.set(dir, {
        name: baseName(dir),
        version: undefined,
        integrity: undefined,
        resolved: undefined,
        link: true,
        dev: false,
        optional: false,
        dependencies: new Set<string>(),
        commands: new Set<string>(),
        os: undefined,
        cpu: undefined,
      });
    }
  }
  for (const id of [...instances.keys()].sort()) {
    const instance = instances.get(id)!;
    instance.path = pathFor(instance, graph, taken);
    taken.add(instance.path);

    const pack = graph.packages.get(id);
    const dependencyNames = new Set(graph.edges.get(id)?.map((edge) => edge.target) ?? []);
    entries.set(
      instance.path,
      pack === undefined
        ? {
            name: baseName(instance.path),
            version: undefined,
            integrity: undefined,
            resolved: undefined,
            link: true,
            dev: false,
            optional: false,
            dependencies: dependencyNames,
            commands: new Set<string>(),
            os: undefined,
            cpu: undefined,
          }
        : {
            name: pack.name,
            version: pack.version,
            integrity: pack.integrity,
            resolved: pack.resolved,
            link: false,
            dev: !instance.prod || pack.dev,
            optional: pack.optional,
            dependencies: dependencyNames,
            commands: new Set<string>(),
            os: pack.os,
            cpu: pack.cpu,
          },
    );
  }

  return { lockfileVersion: version, entries };
}

/** The instances the importers reach, with the directories that reach them. */
function collect(graph: Graph): Map<string, Instance> {
  const instances = new Map<string, Instance>();
  const reach = (id: string): Instance => {
    const existing = instances.get(id);
    if (existing !== undefined) {
      return existing;
    }
    const created: Instance = {
      id,
      path: "",
      prod: false,
      directFrom: new Set(),
      alias: undefined,
    };
    instances.set(id, created);
    return created;
  };

  const seeds: string[] = [];
  for (const importer of graph.importers) {
    for (const edge of importer.edges) {
      if (edge.id === undefined) {
        continue;
      }
      const instance = reach(edge.id);
      instance.directFrom.add(importer.dir);
      if (edge.declared !== edge.target && instance.alias === undefined) {
        instance.alias = edge.declared;
      }
      if (!edge.dev) {
        seeds.push(edge.id);
      }
    }
  }

  const production = new Set<string>();
  const pending = [...seeds];
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (production.has(id)) {
      continue;
    }
    production.add(id);
    reach(id).prod = true;
    for (const edge of graph.edges.get(id) ?? []) {
      if (edge.id !== undefined) {
        pending.push(edge.id);
      }
    }
  }

  // Every instance's own dependencies are installed, dev or not: a version
  // moved inside a dev dependency's tree is still a change to report, and a v6
  // single project declares everything under `devDependencies`, so this pass
  // is the whole of the graph there.
  const closure = [...instances.keys()];
  while (closure.length > 0) {
    const id = closure.pop()!;
    for (const edge of graph.edges.get(id) ?? []) {
      if (edge.id !== undefined) {
        closure.push(reach(edge.id).id);
      }
    }
  }
  return instances;
}

/**
 * Where an instance is installed.
 *
 * The project root first, then the lowest workspace that declares it, so a path
 * a reader can locate wins over the store path; two packages wanting one path
 * is pnpm's job to have already solved, and the store path is the honest
 * fallback rather than a silent overwrite.
 */
function pathFor(instance: Instance, graph: Graph, taken: ReadonlySet<string>): string {
  const name = instance.alias ?? instance.id.slice(0, instance.id.lastIndexOf("@"));
  const owners = [...instance.directFrom].sort();
  for (const dir of ["", ...owners.filter((owner) => owner !== "")]) {
    if (dir !== "" && !owners.includes(dir)) {
      continue;
    }
    const path = dir === "" ? `node_modules/${name}` : `${dir}/node_modules/${name}`;
    if (!taken.has(path)) {
      return path;
    }
  }
  return `node_modules/.pnpm/${instance.id.replace(/\//gu, "+")}/node_modules/${name}`;
}

/** The directory a link specifier points at, from the importer's own. */
function resolveFrom(dir: string, target: string): string {
  const parts: string[] = [];
  for (const part of `${dir === "" ? "" : `${dir}/`}${target}`.split("/")) {
    if (part === "" || part === ".") {
      continue;
    }
    if (part === "..") {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts.join("/");
}

/** The last segment of a directory path: the name its manifest gives. */
function baseName(path: string): string {
  const parts = path.split("/").filter((part) => part !== "");
  return parts[parts.length - 1] ?? path;
}

/**
 * Splits a lockfile key into a name and a version.
 *
 * Three shapes occur: v9's `name@1.0.0`, v9's peer build
 * `name@1.0.0(react@18.0.0)`, and v6's `/name/1.0.0` — which is what the
 * leading slash means here, because after it a scope's `/` is part of the name.
 */
function splitKey(key: string): { name: string; version: string } | undefined {
  const trimmed = key.trim();
  return trimmed.startsWith("/") ? splitSlashedKey(trimmed) : splitAtKey(trimmed);
}

/** A v6 key: `/left-pad/1.3.0`, `/@acme/lib/1.0.0_react@18.0.0` or `/x/1.0.0(y@2)`. */
function splitSlashedKey(key: string): { name: string; version: string } | undefined {
  const parts = key.slice(1).split("/");
  const last = parts.pop();
  const version = last === undefined ? undefined : plainVersion(last);
  if (version === undefined || version === "" || parts.length === 0) {
    return undefined;
  }
  // A scope is its own segment, so `@acme/lib` is one name and `lib` is not.
  const name =
    parts.length >= 2 && parts[0]!.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
  return { name, version };
}

/** A v9 key: `name@1.0.0`, `@scope/name@1.0.0`, or with a peer suffix. */
function splitAtKey(key: string): { name: string; version: string } | undefined {
  const base = key.split(/[()]/u)[0] ?? "";
  const at = base.lastIndexOf("@");
  if (at <= 0) {
    return undefined;
  }
  const version = plainVersion(base.slice(at + 1));
  return version === "" ? undefined : { name: base.slice(0, at), version };
}

/** The version part of a `name@version` key. */
function versionOf(id: string): string {
  return id.slice(id.lastIndexOf("@") + 1);
}

/** A workspace path without the `./` pnpm sometimes writes. */
function normalizeDir(dir: string): string {
  return resolveFrom("", dir);
}

/** A mapping, when the value is one. */
function asObject(value: YamlValue | undefined): Record<string, YamlValue> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, YamlValue>)
    : undefined;
}

/** A string, when the value is a non-empty one. */
function textOf(value: YamlValue | undefined): string | undefined {
  if (typeof value === "string") {
    return value.trim() === "" ? undefined : value.trim();
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return undefined;
}
