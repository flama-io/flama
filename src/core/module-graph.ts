/**
 * Every file a program can load, and whether two installs load the same ones.
 *
 * {@link traceModules} walks from the entry points through relative imports,
 * packages and JSON files, by Node's rules (`node-resolve.ts`), and records what
 * it could not follow. {@link compareGraphs} then compares the graph of the base
 * install with that of the pull request's:
 *
 * - `same`: the same files, reached through the same edges, each identical or
 *   differing only in comments and formatting. Nothing that runs has changed.
 * - `differs`: something reachable changed. Not a defect: an upgrade the app
 *   uses is supposed to change what runs.
 * - `unknown`: part of the graph could not be followed, so neither is claimed.
 *
 * `unknown` outranks `differs` on purpose. The verdict lets a tested upgrade
 * merge once the changed, reachable code is known, and with a hole in the graph
 * it is not known.
 *
 * A difference is attributed to the installed package that owns the file, so a
 * grouped pull request can prove one package while another one changes. When the
 * lockfile does not say the owner changed, the difference counts for every
 * package: an unexplained change is not somebody else's problem.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";

import {
  LOADER_BUILTINS,
  isSameProgram,
  scanModule,
  type Hazard,
  type ModuleReference,
} from "./module-scan.js";
import { isInNodeModules, packageScope, readManifest, resolveSpecifier } from "./node-resolve.js";

/** Past this many files the walk stops and says so. */
export const MAX_GRAPH_FILES = 20_000;

/** Files compiled or run as JavaScript. */
const CODE = new Set(["", ".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".tsx", ".jsx"]);
const COMPILED = new Set([".ts", ".mts", ".cts", ".tsx", ".jsx"]);
/** Files that hold data and load nothing. */
const INERT =
  /^\.(json|txt|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|mp[34]|webm|ogg|wav|pdf)$/;
const STYLES = new Set([".css", ".scss", ".sass", ".less", ".styl", ".pcss"]);
/** A style sheet holding none of these pulls in nothing else. */
const STYLE_LOADS =
  /@(import|use|forward|plugin|config|reference|source|tailwind|apply|require)|node_modules|url\(|~/;

/** One loadable file. */
interface GraphNode {
  /** Path below the root, with `/` separators. */
  readonly id: string;
  /** How Node would read it: a changed `type` changes the program. */
  readonly format: string;
  readonly hash: string;
  /** The source, kept for code so it can be compared as a program. */
  readonly text: string | undefined;
  readonly anchors: readonly Hazard[];
  /** Who loaded it first, for the import path a report shows. */
  readonly from: { readonly id: string; readonly line: number } | undefined;
  /** `mode specifier` to where it led. */
  readonly edges: ReadonlyMap<string, string>;
}

/** The files reachable from a set of entry points in one installed tree. */
export interface ModuleGraph {
  readonly nodes: ReadonlyMap<string, GraphNode>;
  /** What could not be followed, one sentence each. */
  readonly unknowns: readonly string[];
}

/** The installed package a path belongs to, or `undefined` for the app's own. */
export function ownerOf(id: string): string | undefined {
  const match = /^(.*(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+)(?:\/|$)/.exec(id);
  return match?.[1];
}

/**
 * Walks everything reachable from `entries`.
 *
 * @param directory The installed application.
 * @param entries Paths below it.
 */
export function traceModules(directory: string, entries: readonly string[]): ModuleGraph {
  const root = realpathSync(directory);
  const nodes = new Map<string, GraphNode>();
  const unknowns: string[] = [];
  const queue: { path: string; from: GraphNode["from"] }[] = [];
  const idOf = (path: string): string => relative(root, path).split(sep).join("/");

  for (const entry of entries) {
    const found = resolveSpecifier(`./${entry}`, join(root, "package.json"), "import", root);
    if (found.kind !== "files") {
      unknowns.push(`the entry point ${entry} does not exist in a clean checkout`);
      continue;
    }
    queue.push(...found.paths.map((path) => ({ path, from: undefined })));
  }

  // Breadth first, so the import path reported for a file is a shortest one.
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const { path, from } = next;
    const id = idOf(path);
    if (nodes.has(id)) continue;
    if (nodes.size >= MAX_GRAPH_FILES) {
      unknowns.push(`more than ${String(MAX_GRAPH_FILES)} files are reachable`);
      break;
    }

    const bytes = readFileSync(path);
    const extension = extname(path);
    // `require` runs a file of a kind it does not know as JavaScript.
    const isCode =
      CODE.has(extension) ||
      (isInNodeModules(path, root) && ![".json", ".node", ".wasm", ".css"].includes(extension));
    const text = isCode ? bytes.toString("utf8") : undefined;
    const edges = new Map<string, string>();
    let anchors: readonly Hazard[] = [];

    if (text !== undefined) {
      const app = !isInNodeModules(path, root);
      const scan = scanModule(path, text, app);
      anchors = scan.anchors;
      unknowns.push(...scan.hazards.map((found) => `${id}:${String(found.line)}: ${found.what}`));
      const climb = climbOutOfPackage(id, scan.climbs);
      if (climb && anchors[0] !== undefined) {
        unknowns.push(
          `${id}:${String(anchors[0].line)}: ${anchors[0].what} with a path that may leave the package`,
        );
      }
      for (const reference of withCompilerHelpers(scan.references, extension, path, root)) {
        follow(reference, app, path, id, edges);
      }
    } else if (STYLES.has(extension)) {
      if (STYLE_LOADS.test(bytes.toString("utf8"))) {
        unknowns.push(`${id}: a style sheet that may load other files`);
      }
    } else if (!INERT.test(extension)) {
      // Native addons, WebAssembly, component formats, anything unheard of.
      unknowns.push(`${id}: what a ${extension} file loads cannot be followed`);
    }

    nodes.set(id, {
      id,
      format: isCode ? formatOf(path, extension, root) : "data",
      hash: createHash("sha256").update(bytes).digest("hex"),
      text,
      anchors,
      from,
      edges,
    });
  }
  return { nodes, unknowns: [...new Set(unknowns)] };

  function follow(
    reference: ModuleReference,
    app: boolean,
    path: string,
    id: string,
    edges: Map<string, string>,
  ): void {
    const { specifier, line } = reference;
    const problems: string[] = [];
    let followed = false;
    for (const mode of reference.modes) {
      const found = resolveSpecifier(specifier, path, mode, root);
      const key = `${mode} ${specifier}`;
      if (found.kind === "files") {
        followed = true;
        edges.set(key, found.paths.map(idOf).join(" | "));
        queue.push(...found.paths.map((target) => ({ path: target, from: { id, line } })));
      } else if (found.kind === "builtin") {
        followed = true;
        edges.set(key, `node:${found.name}`);
        if (LOADER_BUILTINS.has(found.name)) {
          problems.push(`uses node:${found.name}, which can run code no import names`);
        }
      } else if (found.kind === "absent" && !app) {
        // An optional dependency that is not installed. If one side has it, the
        // edges differ; the application's own imports are expected to resolve.
        followed = true;
        edges.set(key, "(not installed)");
      } else {
        edges.set(key, "(unresolved)");
        problems.push(found.kind === "absent" ? `"${specifier}" is not installed` : found.reason);
      }
    }
    // Two loaders were tried because a compiler may choose either; one that
    // cannot resolve the name is simply the one that is not used.
    const real = followed ? problems.filter((problem) => problem.startsWith("uses ")) : problems;
    unknowns.push(...real.slice(0, 1).map((problem) => `${id}:${String(line)}: ${problem}`));
  }
}

/** `tslib` is imported by compiled TypeScript and named by none of its sources. */
function withCompilerHelpers(
  references: readonly ModuleReference[],
  extension: string,
  path: string,
  root: string,
): readonly ModuleReference[] {
  if (!COMPILED.has(extension)) return references;
  return resolveSpecifier("tslib", path, "import", root).kind === "files"
    ? [...references, { specifier: "tslib", modes: ["import", "require"], line: 1 }]
    : references;
}

/** Whether `climbs` steps up from a dependency's file could leave its package. */
function climbOutOfPackage(id: string, climbs: number): boolean {
  const owner = ownerOf(id);
  if (owner === undefined) return false;
  const depth = id.slice(owner.length + 1).split("/").length - 1;
  return climbs > depth;
}

function formatOf(path: string, extension: string, root: string): string {
  if (extension === ".mjs" || extension === ".mts") return "module";
  if (extension === ".cjs" || extension === ".cts") return "commonjs";
  const scope = packageScope(path, root);
  const type = scope === undefined ? undefined : readManifest(scope)?.["type"];
  return type === "module" || type === "commonjs" ? type : "unstated";
}

/** What the lockfiles say about the installed packages. */
export interface InstalledChanges {
  /** The lockfile path the check is about. */
  readonly subject: string;
  /** Every lockfile path whose entry differs, the subject's included. */
  readonly changed: ReadonlySet<string>;
}

export interface GraphComparison {
  readonly outcome: "same" | "differs" | "unknown";
  /** One line per difference that counts for the subject, or per unknown. */
  readonly details: readonly string[];
}

/** Compares what the two installs can load; see the module comment. */
export function compareGraphs(
  base: ModuleGraph,
  pr: ModuleGraph,
  installed: InstalledChanges,
): GraphComparison {
  // The same construct on both sides is one finding, not two.
  const unknowns = new Set([
    ...pr.unknowns,
    ...base.unknowns
      .filter((entry) => !pr.unknowns.includes(entry))
      .map((entry) => `${entry} (before the upgrade)`),
  ]);
  for (const graph of [base, pr]) {
    for (const node of graph.nodes.values()) {
      const [anchor] = node.anchors;
      const owner = changedOwner(node.id, installed.changed);
      if (anchor !== undefined && owner !== undefined) {
        unknowns.add(
          `${node.id}:${String(anchor.line)}: ${anchor.what} in a changed package, which may read its other files at runtime`,
        );
      }
    }
  }
  if (unknowns.size > 0) return { outcome: "unknown", details: [...unknowns] };

  const details: string[] = [];
  const report = (ids: readonly string[], text: string): void => {
    const owners = ids.map((id) => changedOwner(id, installed.changed));
    const explained = owners.some((owner) => owner !== undefined);
    if (!explained || owners.includes(installed.subject)) details.push(text);
  };

  for (const id of new Set([...base.nodes.keys(), ...pr.nodes.keys()])) {
    const before = base.nodes.get(id);
    const after = pr.nodes.get(id);
    if (before === undefined || after === undefined) {
      const [graph, what] =
        before === undefined ? [pr, "is loaded now"] : [base, "was loaded before"];
      report([id], `${id} ${what}: ${importPath(graph, id)}`);
    } else if (before.format !== after.format) {
      report([id], `${id} is now read as ${after.format}: ${importPath(pr, id)}`);
    } else if (!isSameContent(before, after)) {
      report([id], `${id} changed: ${importPath(pr, id)}`);
    } else {
      for (const [key, target] of before.edges) {
        const now = after.edges.get(key);
        if (now !== target) {
          report(
            [target, now ?? ""].flatMap((ends) => ends.split(" | ")),
            `${id} resolves "${key.slice(key.indexOf(" ") + 1)}" to ${now ?? "nothing"} instead of ${target}`,
          );
        }
      }
    }
  }
  return { outcome: details.length > 0 ? "differs" : "same", details };
}

function isSameContent(before: GraphNode, after: GraphNode): boolean {
  if (before.hash === after.hash) return true;
  return (
    before.text !== undefined &&
    after.text !== undefined &&
    isSameProgram(before.id, before.text, after.text)
  );
}

/** The innermost changed package holding `id`, or `undefined`. */
function changedOwner(id: string, changed: ReadonlySet<string>): string | undefined {
  const owner = ownerOf(id);
  return owner !== undefined && changed.has(owner) ? owner : undefined;
}

/** `server.js:3 -> node_modules/a/index.js:10 -> node_modules/b/index.js`. */
function importPath(graph: ModuleGraph, id: string): string {
  const steps = [id];
  for (let from = graph.nodes.get(id)?.from; from !== undefined;) {
    steps.unshift(`${from.id}:${String(from.line)}`);
    from = graph.nodes.get(from.id)?.from;
  }
  return steps.join(" -> ");
}

/** Every file of one installed package by content, without nested packages. */
export function packageFiles(directory: string, path: string): Map<string, string> {
  const files = new Map<string, string>();
  const top = join(directory, path);
  if (!existsSync(top)) return files;
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const child = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") walk(child);
      } else if (entry.isFile()) {
        files.set(
          relative(top, child).split(sep).join("/"),
          createHash("sha256").update(readFileSync(child)).digest("hex"),
        );
      }
    }
  };
  walk(top);
  return files;
}
