/**
 * How a TypeScript app uses one of its dependencies.
 *
 * `app-usage.ts` answers the same question for any app, but it decides what a
 * specifier means by looking at its text: `@/lib` is a package to it, and a
 * name the app takes behind a re-export is invisible. A TypeScript app has
 * already written down how its imports resolve, so this scanner asks the app's
 * own project instead of guessing:
 *
 * - which files are the app's source comes from `ts-project.ts`, read out of
 *   the app's `tsconfig.json`;
 * - what a specifier means comes from `ts-import-facts.ts`, which applies the
 *   `paths` shortcuts and the extension rules the compiler applies, so an
 *   import of `@/lib` is followed into `src/lib.ts`;
 * - what a chain of the app's own re-exports delivers comes from
 *   `ts-reexport-chain.ts`, so a use written behind `@/lib` is found and
 *   reported where the app writes it.
 *
 * This file is the orchestration: read the project, read every file's facts,
 * follow the chains, and turn everything that could not be read into reasons.
 *
 * Nothing here decides whether a use *breaks*: that join belongs to
 * `compat-differences.ts`. What this module adds is the honesty of the answer.
 * A file that will not parse, a `tsconfig.json` that is missing or unreadable,
 * a specifier that resolves nowhere, a dynamic `import(someVariable)` — each
 * becomes a reason, each makes the scan `undetermined`, and a caller must not
 * turn that into "the app does not use it". A break found in a file that *was*
 * read still counts, whatever else was missed.
 */

import { Project } from "ts-morph";

import type { UsageImport, UsageScan } from "./app-usage.js";
import { createSourcePositionMap } from "./source-position.js";
import {
  factsAbout,
  readResolvedImports,
  type FileFacts,
  type ResolvedImports,
} from "./ts-import-facts.js";
import { collectImports, forwardsOfPackage, MAX_PASSES } from "./ts-reexport-chain.js";
import { loadTsProject, type TsProject } from "./ts-project.js";

/** Options for {@link scanTsAppUsage}. */
export interface TsAppUsageOptions {
  /** App root. Defaults to the working directory. */
  readonly root?: string;
  /** Package name the app imports. */
  readonly packageName: string;
  /** Additional names the package is installed as (`npm alias`). */
  readonly aliases?: readonly string[];
  /**
   * What {@link readTsAppImports} read. Reading every source file is the slow part
   * and is the same for every package, so a caller that asks about several passes
   * it in.
   */
  readonly imports?: TsAppImports;
}

/** Every import of a TypeScript app's own files. */
export interface TsAppImports {
  readonly project: TsProject;
  readonly files: ReadonlyMap<string, ResolvedImports>;
  /** Files that could not be parsed. */
  readonly failed: ReadonlySet<string>;
}

/** A line of the scan, addressed to the file it is about. */
function reasonFor(file: string, reason: string): string {
  return `${file}: ${reason}`;
}

/**
 * A reason about one line of a file the scan read.
 *
 * `line` is `undefined` for a reason about a whole file, which is how a file
 * that will not parse reads: the line of a syntax error is not a place the app
 * wrote anything.
 */
function reasonAt(file: string, line: number | undefined, reason: string): string {
  return reasonFor(line === undefined ? file : `${file}:${String(line)}`, reason);
}

/** Reads the imports of all the app's sources, and says which files could not be read. */
export function readTsAppImports(project: TsProject): TsAppImports {
  const files = new Map<string, ResolvedImports>();
  const failed = new Set<string>();
  const parsed = new Project({ useInMemoryFileSystem: false, skipAddingFilesFromTsConfig: true });
  for (const file of project.files) {
    if (file.language === "declaration") {
      // A declaration file describes another file's types; it imports nothing
      // the app runs.
      continue;
    }
    try {
      files.set(
        file.file,
        readResolvedImports(project, parsed.addSourceFileAtPath(file.absolutePath)),
      );
    } catch {
      failed.add(file.file);
    }
  }
  return { project, files, failed };
}

/**
 * Scans a TypeScript app for imports of `packageName`.
 *
 * @param options - App root, package name, and optionally the imports already read.
 * @returns Every use found, plus a reason for everything that could not be read.
 */
export async function scanTsAppUsage(options: TsAppUsageOptions): Promise<UsageScan> {
  const root = options.root ?? process.cwd();
  const { project, files, failed } = options.imports ?? readTsAppImports(loadTsProject(root));
  const names = new Set([options.packageName, ...(options.aliases ?? [])]);
  // Where a line the scan read was really written. Build output — a `.js` file
  // inside the app's `outDir` — is read for what it imports and reported at the
  // source line its map names; see `reasonAbout` for why it is never the subject
  // of a reason.
  const positions = createSourcePositionMap({
    root: root,
    ...(project.compilerOptions.outDir === undefined
      ? {}
      : { outputDirectory: project.compilerOptions.outDir }),
  });
  const reasons: string[] = project.problems.map((problem) =>
    problem.line === undefined || problem.file === "."
      ? problem.reason
      : `${problem.file}:${String(problem.line)}: ${problem.reason}`,
  );

  const facts = new Map<string, FileFacts>();
  for (const [file, imports] of files) {
    facts.set(file, factsAbout(imports, names, file));
  }

  const { exportsOf, wildcards, settled } = forwardsOfPackage(facts);
  if (!settled) {
    reasons.push(
      `a re-export chain longer than ${String(MAX_PASSES)} files could not be followed; some uses may be missing`,
    );
  }

  /**
   * Records a reason about a line, or nothing when the line is build output.
   *
   * A reason sends a reviewer to a line they can read and edit, and a line in
   * the app's `outDir` is neither: `lib/test/app.test.js:4` is a copy of
   * `test/app.test.ts:4`, and the copy's own imports are the source's. Reporting
   * the copy's reads alongside the source's doubles every reason and — because a
   * generated file resolves its imports from `lib/`, where the source layout does
   * not exist — adds ones that are not true of the source. So build output is
   * read for its uses and skipped for its reasons, and `untraced` says so when a
   * use there could not be reported at a source position at all.
   */
  function reasonAbout(file: string, line: number | undefined, reason: string): void {
    if (positions.isGenerated(file)) return;
    reasons.push(reasonAt(file, line, reason));
  }

  // Set once a use, or a file the scan could not read, is build output whose
  // source position is not known.
  let untraced = false;
  for (const file of failed) {
    if (positions.isGenerated(file)) {
      // Nothing was lost by not reading it: whatever it holds was compiled from a
      // source file this scan did read. A generated file with no source at all is
      // the exception, and the reason below is what says so.
      untraced = true;
      continue;
    }
    reasons.push(reasonFor(file, "could not be parsed and was skipped; its imports were not seen"));
  }

  for (const [file, own] of facts) {
    for (const line of own.computed) {
      reasonAbout(
        file,
        line,
        `a dynamic import with a computed specifier; the app may load ${options.packageName} at runtime`,
      );
    }
    for (const unresolved of own.unresolved) {
      reasonAbout(
        file,
        unresolved.line,
        `the import of "${unresolved.specifier}" resolves to neither a file of this app nor a package — ${unresolved.reason}; it may hide a use of ${options.packageName}`,
      );
    }
    // An edge into a file this scan did not read — a declaration file, or one
    // that failed to parse — forwards names nobody could look up.
    for (const edge of own.edges) {
      if (!facts.has(edge.target) && !failed.has(edge.target)) {
        reasonAbout(
          file,
          edge.line,
          `the import of "${edge.specifier}" points at ${edge.target}, which this scan did not read, so the names it forwards are unknown`,
        );
      }
    }
  }

  const imports: UsageImport[] = [];
  const counted = new Set<string>();
  for (const usage of collectImports(facts, exportsOf, wildcards)) {
    const answer = positions.locate(usage.file, usage.line);
    if (answer.status === "unknown") {
      untraced = true;
      continue;
    }
    const moved: UsageImport = { ...usage, file: answer.file, line: answer.line };
    const key = `${moved.file}:${String(moved.line)}:${moved.specifier}:${moved.subpath}:${moved.form}`;
    if (counted.has(key)) continue;
    counted.add(key);
    imports.push(moved);
  }
  if (untraced) {
    reasons.push(
      reasonFor(
        ".",
        `holds generated build output that Flama reads as build output rather than as source: a use found in it is reported at the source position its source map names, and a use whose position could not be traced was not checked`,
      ),
    );
  }

  return {
    status: reasons.length === 0 ? "determined" : "undetermined",
    imports,
    filesRead: files.size,
    reasons,
  };
}
