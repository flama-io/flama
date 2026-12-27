/**
 * Following an app's own TypeScript imports, from what it runs to every package
 * that run loads.
 *
 * The app-usage scan answers "does the app import this package?" for one
 * package at a time. This answers the harder question behind a reachability
 * check: which packages does the app actually load when it runs, and by what
 * chain of its own files does it load them?
 *
 * Three things make that a different walk rather than a bigger scan:
 *
 * - It starts from what the app *runs*. The entry points of `package.json`
 *   (`main`, `module`, `browser`, `bin`, `exports`) are names of built files,
 *   so each is mapped back to the TypeScript it was built from through the
 *   compiler's `outDir` and `rootDir`. An entry point with no source behind it
 *   is `unknown`, because a walk that started in the wrong file would be a
 *   claim about the wrong app.
 * - It follows imports of this app's own files. A package imported only from
 *   `src/components/Button.tsx`, reached only through `@/widgets`, is as
 *   reachable as one imported from the entry file: the chain is reported so the
 *   answer can be read rather than trusted.
 * - It knows what the compiler drops. `import type` and an import whose every
 *   binding is used only as a type are erased before the file runs, so they
 *   never load a package. Everything the walk cannot settle — a file it could
 *   not read, a specifier it cannot resolve, an entry point it cannot map — is
 *   an `unknown` naming the file, and the whole answer is `undetermined` while
 *   there is one.
 */

import { resolve } from "node:path";

import { Project, type SourceFile } from "ts-morph";

import { appEntryPoints, type EntryPoint } from "./ts-app-entries.js";
import { elidedImportLines } from "./ts-elision.js";
import { isAssetSpecifier, readImports } from "./ts-import-facts.js";
import { packageTypeOf } from "./app-usage.js";
import { loadTsProject, resolveImport, type TsProject } from "./ts-project.js";
import { toAppPath } from "./ts-config-read.js";

/** One place the app imports something, as it is written. */
export interface ImportSite {
  /** App-relative path with `/` separators. */
  readonly file: string;
  readonly line: number;
  readonly specifier: string;
}

/** What the app loads, and the chain of its own files that loads it. */
export interface PackageReach {
  /** The npm package name, scoped names included. */
  readonly name: string;
  /** `.` for the package itself, `./deep` for a subpath. */
  readonly subpath: string;
  /** Whether running the app loads this package. */
  readonly loaded: boolean;
  /** Every import of it the walk found, whether or not it loads anything. */
  readonly sites: readonly ImportSite[];
  /**
   * The imports, entry point first, ending at the first site that loads this
   * package: `src/index.ts` → `./routes/orders` → `@/widgets`.
   */
  readonly route: readonly ImportSite[];
}

/** Something the walk could not settle. A reachability answer needs none. */
export interface ReachabilityUnknown {
  /** App-relative path of the file the reason is about, when there is one. */
  readonly file: string | undefined;
  readonly line: number | undefined;
  readonly reason: string;
}

/** The whole answer: what the app runs, what it loads, what is unknown. */
export interface TsReachability {
  readonly status: "determined" | "undetermined";
  readonly root: string;
  readonly entries: readonly EntryPoint[];
  readonly packages: readonly PackageReach[];
  readonly unknowns: readonly ReachabilityUnknown[];
}

/** Options of a reachability walk. */
export interface TsReachabilityOptions {
  /** The app directory. Defaults to the working directory. */
  readonly root?: string;
  /**
   * An already-loaded project. Passing one in keeps a caller that has loaded
   * the app's config from loading it twice.
   */
  readonly project?: TsProject;
}

/** One package the walk found, as it is being collected. */
interface PackageCollector {
  name: string;
  subpath: string;
  sites: ImportSite[];
  loadedRoute: readonly ImportSite[] | undefined;
}

/**
 * What an app loads when it runs.
 *
 * The walk is breadth-first from the entry points so that the chain reported
 * for a package is the shortest one: a reader who is told `src/index.ts` →
 * `src/routes/orders.ts` → `@/widgets` can follow it, and a chain that jumped
 * straight to the file that happens to import the package could not be.
 */
export function analyzeTsReachability(options: TsReachabilityOptions = {}): TsReachability {
  const root = resolve(options.root ?? process.cwd());
  const project = options.project ?? loadTsProject(root);
  const unknowns: ReachabilityUnknown[] = [
    ...project.problems.map((problem) => ({
      file: problem.file,
      line: problem.line,
      // The file is named in the reason as well as in `file`: a report that
      // quotes reasons has to say which file it could not read.
      reason: `${problem.file ?? "the project"}: ${problem.reason}`,
    })),
  ];

  const sourceFiles = new Set(
    project.files.filter((entry) => entry.included).map((entry) => entry.absolutePath),
  );
  const { entries, manifestProblem, unreadable } = appEntryPoints(project, sourceFiles);

  if (manifestProblem !== undefined)
    unknowns.push({ file: "package.json", line: undefined, reason: manifestProblem });
  // A part of the manifest this could not read is a gap, not an empty list:
  // without it a walk could report `determined` having skipped an entry point.
  for (const problem of unreadable) {
    unknowns.push({ file: "package.json", line: undefined, reason: problem });
  }
  if (manifestProblem === undefined && entries.length === 0) {
    unknowns.push({
      file: "package.json",
      line: undefined,
      reason:
        "the manifest names no file the app runs — no main, module, browser, bin or exports — so there is nothing to follow from",
    });
  }

  const verbatim = project.compilerOptions.verbatimModuleSyntax;
  const parsedFiles = new Map<string, SourceFile | undefined>();
  const morph = new Project({ useInMemoryFileSystem: false, skipAddingFilesFromTsConfig: true });
  /** The file behind `absolutePath`, or `undefined` when it could not be read. */
  const parsed = (absolutePath: string): SourceFile | undefined => {
    if (parsedFiles.has(absolutePath)) return parsedFiles.get(absolutePath);
    let source: SourceFile | undefined;
    try {
      source = morph.addSourceFileAtPath(absolutePath);
    } catch {
      source = undefined;
    }
    parsedFiles.set(absolutePath, source);
    return source;
  };

  const packages = new Map<string, PackageCollector>();
  /**
   * The import that led to each file — keyed by the file itself, holding the
   * file it came from and the import as written — so a chain can be walked
   * backwards over the same keys the walk used.
   */
  const cameFrom = new Map<string, { from: string; step: ImportSite }>();
  const seenEntries = new Set<string>();
  const queue: string[] = [];

  for (const entry of entries) {
    if (entry.file === undefined) {
      unknowns.push({
        // The declared path names the file this could not follow.
        file: entry.declared.replace(/^\.\//, ""),
        line: undefined,
        reason: `${entry.field} (${entry.declared}): ${entry.reason ?? "unmapped entry point"}`,
      });
      continue;
    }
    const absolute = resolve(project.root, entry.file);
    if (seenEntries.has(absolute)) continue;
    seenEntries.add(absolute);
    queue.push(absolute);
  }

  while (queue.length > 0) {
    const absolute = queue.shift();
    if (absolute === undefined) break;
    const file = toAppPath(project.root, absolute);

    if (file.endsWith(".d.ts")) continue;
    const source = parsed(absolute);
    if (source === undefined) {
      unknowns.push({
        file,
        line: undefined,
        reason: "this file could not be read, so the imports it does not show are unknown",
      });
      continue;
    }

    // A file with a syntax error still has imports; the ones the walk does see
    // are followed, and the file is reported as unreadable by the project.
    const elided = verbatim ? new Set<number>() : elidedImportLines(source);
    const { imports, computed } = readImports(source, packageTypeOf(absolute));
    // A specifier the app builds at run time is a specifier this walk cannot
    // resolve, which is a gap in the answer rather than an absence of imports.
    for (const line of computed) {
      unknowns.push({
        file,
        line,
        reason:
          "this import is not written as a literal specifier, so nothing here says which file it reaches",
      });
    }

    for (const found of imports) {
      const step: ImportSite = { file, line: found.line, specifier: found.specifier };
      const resolution = resolveImport(project, found.specifier, file);

      if (resolution.kind === "builtin") continue;

      if (resolution.kind === "unresolved") {
        // An asset import is not a broken import: a bundler hands `./x.css`
        // back as a URL, and it names no file this walk could read.
        if (isAssetSpecifier(found.specifier)) continue;
        unknowns.push({ file, line: found.line, reason: resolution.reason });
        continue;
      }

      if (resolution.kind === "own-file") {
        // A file the project does not include is a file this walk was never
        // given: its imports are not unknown, they are missing.
        if (!sourceFiles.has(resolution.absolutePath)) {
          unknowns.push({
            file,
            line: found.line,
            reason: `${resolution.file} is not part of the project this walk follows, so the imports behind ${found.specifier} are unknown`,
          });
          continue;
        }
        // A type-only import is erased, so it loads nothing and leads nowhere.
        const typeOnly = found.typeOnly || elided.has(found.line);
        if (typeOnly) continue;
        if (!cameFrom.has(resolution.absolutePath)) {
          cameFrom.set(resolution.absolutePath, { from: absolute, step });
          queue.push(resolution.absolutePath);
        }
        continue;
      }

      // A package. Whether it loads is the one question here the walk answers.
      const key = `${resolution.name}\u0000${resolution.subpath}`;
      const collector = packages.get(key) ?? {
        name: resolution.name,
        subpath: resolution.subpath,
        sites: [],
        loadedRoute: undefined,
      };
      const site: ImportSite = { file, line: found.line, specifier: found.specifier };
      collector.sites.push(site);
      if (!found.typeOnly && !elided.has(found.line) && collector.loadedRoute === undefined) {
        collector.loadedRoute = [...routeTo(absolute, cameFrom), step];
      }
      packages.set(key, collector);
    }
  }

  return {
    status: unknowns.length === 0 ? "determined" : "undetermined",
    root: project.root,
    entries,
    packages: [...packages.values()]
      .map((collector) => ({
        name: collector.name,
        subpath: collector.subpath,
        loaded: collector.loadedRoute !== undefined,
        sites: collector.sites,
        route: collector.loadedRoute ?? [],
      }))
      .sort(
        (left, right) =>
          left.name.localeCompare(right.name) || left.subpath.localeCompare(right.subpath),
      ),
    unknowns,
  };
}

/**
 * The imports that led to `file`, entry point first.
 *
 * Walked backwards from `file` to the entry point: the chain starts with the
 * import that left the entry, so a reader is shown the whole path rather than
 * the hop that happens to end at the package.
 */
function routeTo(
  file: string,
  cameFrom: ReadonlyMap<string, { from: string; step: ImportSite }>,
): readonly ImportSite[] {
  const route: ImportSite[] = [];
  const seen = new Set<string>([file]);
  let current = file;
  while (true) {
    const link = cameFrom.get(current);
    if (link === undefined || seen.has(link.from)) break;
    route.unshift(link.step);
    seen.add(link.from);
    current = link.from;
  }
  return route;
}
