/**
 * What a `package.json` says about *how* a package can be loaded.
 *
 * The API-surface check answers "did the exported shapes change?". This module
 * answers the other half: "can the app still load the package the way it
 * loads it?". Four fields decide that, and each is read here as a fact rather
 * than compared as raw JSON:
 *
 * - `type` plus the `exports` map — whether the package is ESM, CommonJS or
 *   both, and which condition each subpath answers with;
 * - `exports` subpaths — which import specifiers the package answers at all;
 * - `engines.node` — which Node versions the package asks for;
 * - `peerDependencies` (and `peerDependenciesMeta.optional`) — which packages
 *   the host has to provide.
 *
 * {@link comparePackageFacts} turns the two manifests into a list of tagged
 * differences. It only says *what changed*; whether a change matters is decided
 * in `compat-assessment.ts`, which knows how the app imports the package.
 *
 * Nothing is inferred from the file system: a manifest that says nothing about
 * a field yields `undefined`, and the caller reports that as "not declared"
 * instead of assuming a default.
 */

/** The two module systems a host can load a package through. */
export type ModuleForm = "esm" | "cjs";

/** One file an `exports` subpath can resolve to, and the condition that picks it. */
export interface ExportsTarget {
  /** Condition name (`import`, `require`, `node`, `default`, ...). */
  readonly condition: string;
  /** Target as written in the manifest, e.g. `./dist/index.mjs`. */
  readonly target: string;
}

/** One public subpath of a package's `exports` map. */
export interface ExportsSubpath {
  /** Subpath as written (`"."`, `"./deep"`, `"./lib/*.js"`). */
  readonly subpath: string;
  /** Whether the subpath contains a `*` pattern. */
  readonly wildcard: boolean;
  /** Every condition/target pair the subpath answers with. */
  readonly targets: readonly ExportsTarget[];
}

/** The loading-relevant facts of one `package.json`. */
export interface PackageFacts {
  readonly name: string;
  readonly version: string | undefined;
  /** `type` field: `module` when the package's `.js` files are ESM. */
  readonly moduleType: "module" | "commonjs" | "unspecified";
  /** Whether an `exports` map exists at all. */
  readonly hasExports: boolean;
  /** Public subpaths of the `exports` map, in manifest order. */
  readonly exports: readonly ExportsSubpath[];
  readonly main: string | undefined;
  readonly module: string | undefined;
  /** `types`, or `typings` when only that is declared. */
  readonly types: string | undefined;
  /** `engines` as written; `engines.node` is the one compared. */
  readonly engines: Readonly<Record<string, string>>;
  readonly peerDependencies: Readonly<Record<string, string>>;
  /** Peers listed under `peerDependenciesMeta` with `optional: true`. */
  readonly optionalPeers: readonly string[];
}

/** Which module forms a package can be loaded through. */
export interface ModuleForms {
  readonly esm: boolean;
  readonly cjs: boolean;
  /** Why the answer is what it is, for the report. */
  readonly note: string;
}

/**
 * A difference between two versions' manifests.
 *
 * Tagged so the assessment step can switch on `kind` and the report can print
 * the difference without re-deriving it.
 */
export type PackageDifference =
  | {
      readonly kind: "module-form";
      readonly form: ModuleForm;
      readonly change: "removed" | "added";
      readonly from: ModuleForms;
      readonly to: ModuleForms;
    }
  | {
      readonly kind: "exports-subpath";
      readonly subpath: string;
      readonly change: "removed" | "added" | "changed";
      readonly from: readonly ExportsTarget[] | undefined;
      readonly to: readonly ExportsTarget[] | undefined;
    }
  | {
      readonly kind: "entry-point";
      readonly field: "main" | "module" | "types";
      readonly from: string | undefined;
      readonly to: string | undefined;
    }
  | {
      readonly kind: "engines-node";
      readonly from: string | undefined;
      readonly to: string | undefined;
    }
  | {
      readonly kind: "peer-dependency";
      readonly name: string;
      readonly change: "added" | "removed" | "changed";
      readonly from: string | undefined;
      readonly to: string | undefined;
      readonly optional: boolean;
    };

const MODULE_TYPES = new Set(["module", "commonjs"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(manifest: Record<string, unknown>, key: string): string | undefined {
  const value = manifest[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function stringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") {
      out[key] = entry;
    }
  }
  return out;
}

/** Collects the leaves of an `exports` subtree into `targets`. */
function collectExports(
  value: unknown,
  subpath: string,
  condition: string,
  targets: ExportsTarget[],
): void {
  if (typeof value === "string") {
    targets.push({ condition, target: value });
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (typeof entry === "string") {
        targets.push({ condition, target: entry });
      }
    }
    return;
  }
  if (isRecord(value)) {
    for (const [key, nested] of Object.entries(value)) {
      // `{"require": {"default": "./a.cjs"}}`: the file is reached through
      // `require`, which `default` alone would not say.
      const inherited = LOADER_CONDITIONS.has(condition) && GENERIC_CONDITIONS.has(key);
      collectExports(nested, subpath, inherited ? condition : key, targets);
    }
  }
}

/**
 * Reads the `exports` field into one record per public subpath.
 *
 * `"exports": "./index.js"` and `"exports": {"import": "./index.js"}` are short
 * for the same thing under `"."`.
 */
function readExports(value: unknown): ExportsSubpath[] {
  if (value === undefined || value === null) {
    return [];
  }
  const short = !isRecord(value) || Object.keys(value).every((key) => !key.startsWith("."));
  const map: Record<string, unknown> = short ? { ".": value } : value;
  const subpaths: ExportsSubpath[] = [];
  for (const [subpath, nested] of Object.entries(map)) {
    const targets: ExportsTarget[] = [];
    collectExports(nested, subpath, "default", targets);
    if (targets.length > 0) {
      subpaths.push({ subpath, wildcard: subpath.includes("*"), targets });
    }
  }
  return subpaths;
}

/** The condition names that mean "this file is CommonJS" / "this file is ESM". */
const CJS_CONDITIONS = new Set(["require", "node-require"]);
const ESM_CONDITIONS = new Set(["import", "node-import", "module"]);
/** Conditions that say how a file is loaded, whatever is nested under them. */
const LOADER_CONDITIONS = new Set([...CJS_CONDITIONS, ...ESM_CONDITIONS]);
/** Conditions Node follows for both `import` and `require`. */
const GENERIC_CONDITIONS = new Set(["default", "node"]);

/** Whether a file is ES module code, by the rules Node applies to its name. */
function isEsmFile(target: string, facts: PackageFacts): boolean {
  if (target.endsWith(".mjs")) return true;
  if (target.endsWith(".cjs")) return false;
  return facts.moduleType === "module";
}

/**
 * Which module forms the manifest can be loaded through.
 *
 * An `exports` map decides this exactly. Without one, the package is loaded
 * through `main`: Node can `import` a CommonJS file (its default export and
 * whatever `cjs-module-lexer` finds), so both forms answer, and the named
 * exports that survive that import are the API check's business, not this one.
 *
 * The `note` says which rule produced the answer, so the report can quote it.
 */
export function moduleFormsOf(facts: PackageFacts): ModuleForms {
  if (facts.hasExports) {
    const subpath = facts.exports.find((entry) => entry.subpath === ".");
    const targets = subpath?.targets ?? [];
    const cjs = targets.some(
      (target) =>
        (CJS_CONDITIONS.has(target.condition) && !target.target.endsWith(".mjs")) ||
        (GENERIC_CONDITIONS.has(target.condition) && !isEsmFile(target.target, facts)),
    );
    const esm =
      targets.some(
        (target) =>
          // `import` loads CommonJS files too.
          ESM_CONDITIONS.has(target.condition) || GENERIC_CONDITIONS.has(target.condition),
      ) ||
      (facts.moduleType === "module" && cjs === false && targets.length > 0);
    return {
      esm,
      cjs,
      note:
        targets.length === 0
          ? "the exports map has no root subpath"
          : `the exports map root answers ${targets.map((target) => target.condition).join(", ")}`,
    };
  }
  if (facts.moduleType === "module") {
    // `type: module` with a `main`: Node loads it as ESM; `require()` of it
    // throws ERR_REQUIRE_ESM before Node 22, and only works from 22.12 on when
    // the file has no top-level await. Treated as ESM-only.
    return { esm: true, cjs: false, note: 'type is "module"' };
  }
  if (facts.main === undefined && facts.module === undefined) {
    // Node then loads `index.js`. A package that only names its types may have
    // nothing to load at all, so nothing is claimed about it.
    return facts.types !== undefined || facts.name.startsWith("@types/")
      ? { esm: false, cjs: false, note: "the manifest declares no entry point" }
      : { esm: true, cjs: true, note: "loaded through index.js" };
  }
  return {
    esm: true,
    cjs: true,
    note: `loaded through ${facts.main ?? facts.module ?? "index.js"}`,
  };
}

/**
 * Reads a manifest into {@link PackageFacts}.
 *
 * @param manifest - Parsed `package.json`; anything else yields `undefined`.
 */
export function packageFacts(manifest: unknown, fallbackName = ""): PackageFacts | undefined {
  if (!isRecord(manifest)) {
    return undefined;
  }
  const name = stringField(manifest, "name") ?? fallbackName;
  const optionalPeers: string[] = [];
  const meta = manifest["peerDependenciesMeta"];
  if (isRecord(meta)) {
    for (const [key, entry] of Object.entries(meta)) {
      if (isRecord(entry) && entry["optional"] === true) {
        optionalPeers.push(key);
      }
    }
  }
  const moduleType = stringField(manifest, "type");
  return {
    name,
    version: stringField(manifest, "version"),
    moduleType:
      moduleType !== undefined && MODULE_TYPES.has(moduleType)
        ? (moduleType as "module" | "commonjs")
        : "unspecified",
    hasExports: manifest["exports"] !== undefined,
    exports: readExports(manifest["exports"]),
    main: stringField(manifest, "main"),
    module: stringField(manifest, "module"),
    types: stringField(manifest, "types") ?? stringField(manifest, "typings"),
    engines: stringRecord(manifest["engines"]),
    peerDependencies: stringRecord(manifest["peerDependencies"]),
    optionalPeers,
  };
}

/** Parses `package.json` text, returning `undefined` for invalid JSON. */
export function parseManifest(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Reads and parses the `package.json` inside a package directory. */
export async function readManifest(
  packageJsonPath: string,
  read: (path: string) => Promise<string>,
  fallbackName = "",
): Promise<PackageFacts | undefined> {
  let text: string;
  try {
    text = await read(packageJsonPath);
  } catch {
    return undefined;
  }
  return packageFacts(parseManifest(text), fallbackName);
}

/** Lists the peer names a version declares, optional or not. */
export function peerNames(facts: PackageFacts): readonly string[] {
  return Object.keys(facts.peerDependencies);
}

/**
 * Compares two versions' manifests and reports what a host could notice.
 *
 * Only differences are returned. A field the old version did not declare and
 * the new one does not either produces nothing; `engines.node` moving from
 * absent to a requirement *is* a difference, because the new version now asks
 * for something.
 */
export function comparePackageFacts(
  from: PackageFacts,
  to: PackageFacts,
): readonly PackageDifference[] {
  const differences: PackageDifference[] = [];

  const fromForms = moduleFormsOf(from);
  const toForms = moduleFormsOf(to);
  if (fromForms.cjs !== toForms.cjs) {
    differences.push({
      kind: "module-form",
      form: "cjs",
      change: toForms.cjs ? "added" : "removed",
      from: fromForms,
      to: toForms,
    });
  }
  if (fromForms.esm !== toForms.esm) {
    differences.push({
      kind: "module-form",
      form: "esm",
      change: toForms.esm ? "added" : "removed",
      from: fromForms,
      to: toForms,
    });
  }

  const fromExports = new Map(from.exports.map((entry) => [entry.subpath, entry]));
  const toExports = new Map(to.exports.map((entry) => [entry.subpath, entry]));
  for (const [subpath, entry] of fromExports) {
    const next = toExports.get(subpath);
    if (next === undefined) {
      differences.push({
        kind: "exports-subpath",
        subpath,
        change: "removed",
        from: entry.targets,
        to: undefined,
      });
    } else if (JSON.stringify(entry.targets) !== JSON.stringify(next.targets)) {
      differences.push({
        kind: "exports-subpath",
        subpath,
        change: "changed",
        from: entry.targets,
        to: next.targets,
      });
    }
  }
  // An `exports` map appearing or disappearing changes how every import of
  // this package resolves; the subpath entries below say which ones moved, and
  // the entry-point entries below that say whether `main` moved with it.
  for (const field of ["main", "module", "types"] as const) {
    if (from[field] !== to[field]) {
      differences.push({
        kind: "entry-point",
        field,
        from: from[field],
        to: to[field],
      });
    }
  }
  for (const [subpath, entry] of toExports) {
    if (!fromExports.has(subpath)) {
      differences.push({
        kind: "exports-subpath",
        subpath,
        change: "added",
        from: undefined,
        to: entry.targets,
      });
    }
  }

  const fromNode = from.engines["node"];
  const toNode = to.engines["node"];
  if (fromNode !== toNode) {
    differences.push({ kind: "engines-node", from: fromNode, to: toNode });
  }

  const fromPeers = from.peerDependencies;
  const toPeers = to.peerDependencies;
  for (const name of Object.keys(toPeers)) {
    const previous = fromPeers[name];
    const change = previous === undefined ? "added" : "changed";
    if (previous !== toPeers[name]) {
      differences.push({
        kind: "peer-dependency",
        name,
        change,
        from: previous,
        to: toPeers[name],
        optional: to.optionalPeers.includes(name),
      });
    }
  }
  for (const name of Object.keys(fromPeers)) {
    if (toPeers[name] === undefined) {
      differences.push({
        kind: "peer-dependency",
        name,
        change: "removed",
        from: fromPeers[name],
        to: undefined,
        optional: from.optionalPeers.includes(name),
      });
    }
  }

  return differences;
}
