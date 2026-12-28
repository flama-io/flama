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
 * Nothing in here throws at a bad document: `readDocument` reports `malformed`
 * or `unsupported-version`, because an unreadable lockfile must never become an
 * empty graph, which would diff as "nothing changed".
 */

import { normalizeDir } from "./pnpm-lockfile-paths.js";
import { compareVersions, satisfies } from "./semver-range.js";
import { parseYamlDocument, type YamlValue } from "./yaml-subset.js";

/** The `lockfileVersion` values this module reads. */
export type PnpmLockfileVersion = 6 | 9;

/** Why a `pnpm-lock.yaml` could not be read. */
export type PnpmParseFailure =
  | { readonly ok: false; readonly kind: "unsupported-version"; readonly lockfileVersion: number }
  | { readonly ok: false; readonly kind: "malformed"; readonly detail: string };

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

/**
 * Reads a `pnpm-lock.yaml` document into the graph it describes. Never throws.
 *
 * The layout of the install is `pnpm-lockfile-layout.ts`'s job; this stops at
 * "what the document says".
 */
export function readDocument(raw: string): PnpmDocument {
  const document = parseYamlDocument(raw);
  if (!document.ok) {
    // pnpm 12 writes a v13 document as JSON with trailing commas, which the
    // YAML subset here does not read — but the version is still recognisable in
    // the text, and "v13 is not supported yet" is the true answer where
    // "malformed" would send the user looking for a broken file. Only a version
    // of pnpm's that this does not read is answered that way: an npm v3
    // lockfile, or a v6/v9 file with something wrong in it, is still malformed.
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
  return { ok: true, graph, lockfileVersion: version };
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

/** The v6 document: one `packages` map with resolution and the whole graph. */
function readV6(root: Record<string, YamlValue>): Graph {
  const packages = new Map<string, Package>();
  const nodes = new Map<string, Record<string, YamlValue>>();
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
    nodes.set(id, node);
  }

  // Every resolution first, then the graph: the file lists packages by name,
  // not by what depends on what, so a package's own dependency map usually names
  // packages further down. Resolving as each entry is read would leave those
  // edges pointing at nothing.
  const edges = new Map<string, readonly Edge[]>();
  for (const [id, node] of nodes) {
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
 * package this document contains rather than a guess from outside it. The
 * fallback is deliberate: pnpm's v6 keys sometimes carry a peer suffix that
 * makes a recorded version look unsatisfiable for its own range, and dropping
 * the dependency there would report a removal that did not happen.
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
