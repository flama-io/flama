/**
 * What the Python helper reads out of a `uv.lock`.
 *
 * `uv.lock` is TOML, and reading TOML is not this project's job: `src/core/helper.ts`
 * asks `helpers/python/uv_lock.py`, which uses the `tomllib` reader Python has
 * shipped since 3.11. Nothing here parses the file — it checks that what came
 * back has the shape it was asked for, and turns it into the facts the rest of
 * Flama works with.
 */
import type { HelperAnswer, HelperOptions } from "./helper.js";
import { PYTHON_HELPER, askHelper } from "./helper.js";

/** The question this module asks. */
export const READ_UV_LOCK = "read-uv-lock";

/**
 * Where a package came from. Only `registry` is a package on PyPI, so only it has
 * a version that can be checked against a published release.
 */
export type UvSourceKind = "registry" | "editable" | "virtual" | "git" | "directory" | "url";

/** One edge of the dependency graph: a name, and the marker that holds it. */
export interface UvDependencyFacts {
  readonly name: string;
  readonly marker?: string | undefined;
}

/** One `[[package]]` table, as the helper read it. */
export interface UvPackageFacts {
  readonly name: string;
  /** Missing for the project itself, which is not a release of anything. */
  readonly version: string | undefined;
  readonly source: {
    readonly kind: UvSourceKind;
    readonly url: string | undefined;
    /** The revision the requirement asked for: a git `rev`, `tag` or `branch`. */
    readonly ref: string | undefined;
    /** The commit uv resolved it to, which is what a build will actually get. */
    readonly commit: string | undefined;
  };
  /** The source distribution it resolved to: a fingerprint for the same version. */
  readonly artifact: { readonly url: string; readonly hash: string | undefined } | undefined;
  /** What makes uv hold two entries for one name: the Pythons each is for. */
  readonly resolutionMarkers: readonly string[];
  readonly dependencies: readonly UvDependencyFacts[];
  readonly optionalDependencies: Readonly<Record<string, readonly UvDependencyFacts[]>>;
  readonly devDependencies: Readonly<Record<string, readonly UvDependencyFacts[]>>;
}

/** A whole `uv.lock`, as the helper read it. */
export interface UvLockFacts {
  readonly lockVersion: number;
  readonly revision: number | undefined;
  readonly requiresPython: string | undefined;
  readonly packages: readonly UvPackageFacts[];
}

/**
 * Reads a uv lockfile with the Python helper.
 *
 * @param path An absolute path: the helper runs in a folder of its own, so a
 *   relative path would not find the file.
 */
export async function readUvLock(
  path: string,
  options: HelperOptions = {},
): Promise<HelperAnswer<UvLockFacts>> {
  return askHelper(PYTHON_HELPER, { question: READ_UV_LOCK, path }, readUvLockFacts, options);
}

const SOURCE_KINDS: readonly string[] = [
  "registry",
  "editable",
  "virtual",
  "git",
  "directory",
  "url",
];

/**
 * Checks the form of the facts.
 *
 * What a helper writes is not trusted to have the right type, so anything that is
 * missing, oddly typed or from a source this has never seen makes the answer
 * unusable rather than half true.
 */
export function readUvLockFacts(value: unknown): UvLockFacts | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const facts = value as Record<string, unknown>;
  if (typeof facts["lockVersion"] !== "number") return undefined;
  const revision = facts["revision"];
  if (revision !== null && revision !== undefined && typeof revision !== "number") return undefined;
  const packages = facts["packages"];
  if (!Array.isArray(packages)) return undefined;
  const read: UvPackageFacts[] = [];
  for (const entry of packages) {
    const parsed = readPackage(entry);
    if (parsed === undefined) return undefined;
    read.push(parsed);
  }
  return {
    lockVersion: facts["lockVersion"],
    revision: typeof revision === "number" ? revision : undefined,
    requiresPython: optionalString(facts["requiresPython"]),
    packages: read,
  };
}

function readPackage(entry: unknown): UvPackageFacts | undefined {
  if (entry === null || typeof entry !== "object") return undefined;
  const value = entry as Record<string, unknown>;
  const name = value["name"];
  if (typeof name !== "string" || name === "") return undefined;
  const version = value["version"];
  if (version !== null && version !== undefined && typeof version !== "string") return undefined;
  const source = readSource(value["source"]);
  if (source === undefined) return undefined;
  const artifact = readArtifact(value["artifact"]);
  if (artifact === "invalid") return undefined;
  const dependencies = readDependencies(value["dependencies"]);
  if (dependencies === undefined) return undefined;
  const optional = readGroups(value["optionalDependencies"]);
  const dev = readGroups(value["devDependencies"]);
  if (optional === undefined || dev === undefined) return undefined;
  const markers = value["resolutionMarkers"];
  return {
    name,
    version: typeof version === "string" ? version : undefined,
    source,
    artifact,
    resolutionMarkers: Array.isArray(markers)
      ? markers.filter((marker): marker is string => typeof marker === "string")
      : [],
    dependencies,
    optionalDependencies: optional,
    devDependencies: dev,
  };
}

function readSource(value: unknown):
  | {
      readonly kind: UvSourceKind;
      readonly url: string | undefined;
      readonly ref: string | undefined;
      readonly commit: string | undefined;
    }
  | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const source = value as Record<string, unknown>;
  const kind = source["kind"];
  if (typeof kind !== "string" || !SOURCE_KINDS.includes(kind)) return undefined;
  const url = source["url"];
  const ref = source["ref"];
  const commit = source["commit"];
  if (url !== null && url !== undefined && typeof url !== "string") return undefined;
  if (ref !== null && ref !== undefined && typeof ref !== "string") return undefined;
  if (commit !== null && commit !== undefined && typeof commit !== "string") return undefined;
  return {
    kind: kind as UvSourceKind,
    url: typeof url === "string" ? url : undefined,
    ref: typeof ref === "string" ? ref : undefined,
    commit: typeof commit === "string" ? commit : undefined,
  };
}

/** `"invalid"` is a third answer: the value is there but its shape is wrong. */
function readArtifact(
  value: unknown,
): { readonly url: string; readonly hash: string | undefined } | undefined | "invalid" {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== "object") return "invalid";
  const artifact = value as Record<string, unknown>;
  const url = artifact["url"];
  if (typeof url !== "string" || url === "") return "invalid";
  const hash = artifact["hash"];
  if (hash !== null && hash !== undefined && typeof hash !== "string") return "invalid";
  return { url, hash: typeof hash === "string" ? hash : undefined };
}

function readDependencies(value: unknown): readonly UvDependencyFacts[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return undefined;
  const edges: UvDependencyFacts[] = [];
  for (const edge of value) {
    if (edge === null || typeof edge !== "object") return undefined;
    const detail = edge as Record<string, unknown>;
    const name = detail["name"];
    if (typeof name !== "string" || name === "") return undefined;
    const marker = detail["marker"];
    if (marker !== null && marker !== undefined && typeof marker !== "string") return undefined;
    edges.push({ name, ...(typeof marker === "string" ? { marker } : {}) });
  }
  return edges;
}

function readGroups(
  value: unknown,
): Readonly<Record<string, readonly UvDependencyFacts[]>> | undefined {
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const groups: Record<string, readonly UvDependencyFacts[]> = {};
  for (const [group, edges] of Object.entries(value as Record<string, unknown>)) {
    const read = readDependencies(edges);
    if (read === undefined) return undefined;
    groups[group] = read;
  }
  return groups;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
