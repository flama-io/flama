/**
 * Loading an app's TypeScript project from its own `tsconfig.json`.
 *
 * Every check that reads an app's source has to answer the same two questions:
 * which files are this app's source, and where does an import point? For a
 * TypeScript app that answer already exists, written down, in the project's own
 * `tsconfig.json`. This module reads it once so checks cannot disagree about
 * it, and reports what it could not use as typed problems instead of guessing:
 * a config that is missing, unreadable or malformed, an `extends` that points
 * nowhere, a project split across `references`, and a source file that cannot
 * be read or parsed all come back with a file, a line where there is one, and
 * what to do about it. A file with a problem stays in the list of app sources,
 * because "Flama did not read this file" is a different claim from "this
 * file is not there", and only the first one is ever true.
 *
 * Detection needs no flag. An app is a TypeScript app when it has a
 * `tsconfig.json` or at least one own `.ts`, `.tsx`, `.mts` or `.cts` file; a
 * stray `.d.ts` on its own does not make one. `node_modules` and build output
 * are never the app's source — the file discovery `app-usage.ts` provides says
 * which files those are, and it is the same list used here.
 *
 * A project that links others through tsconfig `references` is read the way
 * `tsc --build` reads it: every project the references reach — directly, or
 * through the projects they name in turn — comes back under `projects` with its
 * own config, its own options and its own files, and each is compiled once under
 * the rules it declares. The Vite layout is the everyday case: the root config
 * is `{ "files": [], "references": [...] }` and holds no source at all, while
 * `tsconfig.app.json` compiles the app against the DOM and `tsconfig.node.json`
 * compiles `vite.config.ts` against Node with `"types": []`. Reading those under
 * one config would report a wall of errors that no project has. So the projects
 * are never compared with each other — they build separately, and what each one
 * says about its own files is the answer.
 *
 * A reference that cannot be read — no `tsconfig.json` there, or one outside the
 * app directory — comes back as a problem naming it, so the app is never
 * reported as checked when a linked project was not.
 *
 * Parsing only: the config is parsed, the sources are parsed, and nothing in
 * the app or in `node_modules` is run.
 */

import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { Project } from "ts-morph";

import { collectSourceFiles, SOURCE_EXTENSIONS } from "./app-usage.js";
import {
  filesCoveredByConfig,
  problem,
  readTsConfig,
  toAppPath,
  UNREADABLE_COMPILER_OPTIONS,
  type TsConfigRead,
  type TsReferencedProject,
} from "./ts-config-read.js";

export { type ImportResolution, resolveImport } from "./ts-import-resolution.js";

/** The TypeScript extensions an app's own source uses. */
export const TYPESCRIPT_EXTENSIONS: readonly string[] = [".ts", ".tsx", ".mts", ".cts"];

const TYPESCRIPT_EXTENSION_SET = new Set(TYPESCRIPT_EXTENSIONS);

/**
 * The JavaScript extensions read alongside them.
 *
 * Taken from the set `app-usage.ts` already scans, so the two never drift: a
 * TypeScript app may well hold `.js` files next to its `.ts` ones.
 */
export const JAVASCRIPT_EXTENSIONS: readonly string[] = [...SOURCE_EXTENSIONS].filter(
  (extension) => !TYPESCRIPT_EXTENSION_SET.has(extension),
);

/** What kind of source a file is, for reports and for callers that branch. */
export type TsSourceLanguage = "typescript" | "declaration" | "javascript";

/** The extension of `filePath`, including the dot, or `""` when it has none. */
export function extensionOf(filePath: string): string {
  const dot = filePath.lastIndexOf(".");
  return dot === -1 ? "" : filePath.slice(dot);
}

/** What kind of source `filePath` is, or `undefined` when it is not source. */
export function languageOf(filePath: string): TsSourceLanguage | undefined {
  const extension = extensionOf(filePath);
  if (filePath.endsWith(".d.ts")) return "declaration";
  if (TYPESCRIPT_EXTENSION_SET.has(extension)) return "typescript";
  if (JAVASCRIPT_EXTENSIONS.includes(extension)) return "javascript";
  return undefined;
}

/**
 * Why part of a project could not be used.
 *
 * Every problem names a file (relative to the app root, `/` separators, or
 * `"."` for the app as a whole) and says what to do about it, because a report
 * nobody can act on is a log line.
 */
export interface TsProjectProblem {
  readonly kind:
    | "tsconfig-missing"
    | "tsconfig-unreadable"
    | "tsconfig-malformed"
    | "extends-unresolved"
    | "project-references"
    | "source-tree-limit"
    | "file-unreadable"
    | "file-syntax-error";
  /** App-relative path, or `"."` for a problem about the whole app. */
  readonly file: string;
  /** 1-based line inside `file`, or `undefined` when the problem has no line. */
  readonly line: number | undefined;
  readonly reason: string;
}

/** One `paths` entry, with its targets already made absolute. */
export interface TsPathMapping {
  /** The pattern as written, e.g. `@/*`. */
  readonly pattern: string;
  /** Absolute targets, `*` still standing for the matched text. */
  readonly targets: readonly string[];
}

/** The compiler options the checks need, in the shape they read them. */
export interface TsCompilerOptions {
  readonly strict: boolean;
  readonly allowJs: boolean;
  /**
   * `verbatimModuleSyntax`, which stops the compiler from dropping imports it
   * can see are only used as types. Every import the app writes is then loaded
   * at run time, so a check that asks what the app loads has to ask this too.
   */
  readonly verbatimModuleSyntax: boolean;
  readonly checkJs: boolean;
  /** Enum names as TypeScript spells them, e.g. `ES2022`, `NodeNext`. */
  readonly target: string | undefined;
  readonly module: string | undefined;
  readonly moduleResolution: string | undefined;
  readonly jsx: string | undefined;
  /**
   * The libraries every file may use, as TypeScript spells them (e.g.
   * `lib.es2022.d.ts`, `lib.dom.d.ts`), already worked out through `target`
   * when the config names no `lib` of its own. `undefined` only when the
   * compiler parsed no options at all.
   */
  readonly lib: readonly string[] | undefined;
  /** Absolute, or `undefined` when the app does not set one. */
  readonly outDir: string | undefined;
  /**
   * Where the inputs to a build sit. `undefined` when the option is absent,
   * which is the case that has to be told apart: TypeScript then works out the
   * common directory of the inputs itself, so a source file found from build
   * output by removing `outDir` is a guess, not what the app configured — and
   * the entry-point mapping answers `unknown` instead of guessing.
   */
  readonly rootDir: string | undefined;
  readonly baseUrl: string | undefined;
  readonly paths: readonly TsPathMapping[];
}

/** One app source file as the loader saw it. */
export interface TsProjectFile {
  /** App-relative path, `/` separators. */
  readonly file: string;
  readonly absolutePath: string;
  readonly language: TsSourceLanguage;
  /**
   * True when the owning `tsconfig.json`'s `include`/`files` covers it: the
   * app's for `files`, the project's for a linked project's sources.
   */
  readonly included: boolean;
}

/**
 * One project of the reference graph: a tsconfig, the options it declares, and
 * the sources it holds.
 *
 * A project is a unit of its own, read and compiled the way `tsc --build`
 * treats it: its own directory says which files it claims, and its own options
 * are the rules its files were written under. A monorepo is a list of these, and
 * the type check compiles each one separately and joins what they said.
 */
export interface TsProjectUnit {
  /** Absolute path of the project's own `tsconfig.json`. */
  readonly configPath: string;
  /** The project's directory, app-relative, `/` separators. */
  readonly projectDir: string;
  /** The options the project declares for itself, `extends` applied. */
  readonly compilerOptions: TsCompilerOptions;
  /**
   * Every source file found in the project's directory, each marked `included`
   * by the project's own `tsconfig.json`. Only the included ones are compiled;
   * the rest are here because the compiler follows an `import` into them.
   */
  readonly files: readonly TsProjectFile[];
}

/** An app's TypeScript project, loaded from its own `tsconfig.json`. */
export interface TsProject {
  readonly root: string;
  /**
   * False for a JavaScript-only app, where there is no TypeScript project to
   * load: `files`, `includedFiles` and `compilerOptions` are then empty, and the
   * problem list stays empty too, because "not TypeScript" is not a fault.
   */
  readonly isTypeScript: boolean;
  /** Absolute path of the config that was read, or `undefined` when there is none. */
  readonly tsConfigPath: string | undefined;
  /** Every app source file, including ones the config does not include. */
  readonly files: readonly TsProjectFile[];
  /**
   * Every project of the reference graph: the app's own config first, then each
   * project the `references` reach, in the order they are reached.
   *
   * A project appears once however many others reference it. One with no source
   * files of its own — the `{ "files": [] }` root of a Vite monorepo — is here
   * with an empty list: it has nothing to compile, and that is not a fault.
   */
  readonly projects: readonly TsProjectUnit[];
  /** The subset of `files` the config's own `include`/`files` covers. */
  readonly includedFiles: readonly string[];
  readonly compilerOptions: TsCompilerOptions;
  readonly problems: readonly TsProjectProblem[];
}

/** Options for {@link loadTsProject}. */
export interface TsProjectOptions {
  /**
   * The config to load, relative to `root` or absolute. Defaults to
   * `root/tsconfig.json`.
   */
  readonly tsConfigPath?: string;
}

/** The `tsconfig.json` a directory holds, or `undefined`. */
function findTsConfig(directory: string): string | undefined {
  const candidate = join(directory, "tsconfig.json");
  try {
    return statSync(candidate).isFile() ? candidate : undefined;
  } catch {
    return undefined;
  }
}

function detailOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The syntax errors of the app's sources, as problems.
 *
 * Syntactic only: a type error says nothing about whether the file is the app's
 * source, and a typecheck belongs to a check, not to the loader. Each file is
 * parsed on its own, in memory, so a diagnostic about an import cannot be
 * mistaken for a problem with the file that writes it.
 */
function syntaxProblems(texts: ReadonlyMap<string, string>): TsProjectProblem[] {
  if (texts.size === 0) return [];
  const problems: TsProjectProblem[] = [];
  const project = new Project({ useInMemoryFileSystem: true, skipAddingFilesFromTsConfig: true });
  const sources = new Map<string, ReturnType<Project["createSourceFile"]>>();
  for (const [file, text] of texts) {
    try {
      sources.set(file, project.createSourceFile(file, text, { overwrite: true }));
    } catch (error) {
      problems.push(
        problem(
          "file-unreadable",
          file,
          `could not be parsed (${detailOf(error)}); nothing in it was checked`,
        ),
      );
    }
  }
  const program = project.getProgram();
  for (const [file, source] of sources) {
    for (const diagnostic of program.getSyntacticDiagnostics(source)) {
      problems.push(
        problem(
          "file-syntax-error",
          file,
          `TypeScript cannot parse this file: ${flatten(diagnostic.getMessageText())} (TS${String(diagnostic.getCode())}); nothing in it was checked — fix the syntax, or take the file out of the project`,
          diagnostic.getLineNumber(),
        ),
      );
    }
  }
  return problems;
}

/** A ts-morph diagnostic message, which may be a chain of messages. */
function flatten(message: string | { getMessageText(): string }): string {
  return typeof message === "string" ? message : message.getMessageText();
}

/** One app source file, read and reported when it cannot be read. */
function readSource(
  root: string,
  absolutePath: string,
): { text: string | undefined; problems: TsProjectProblem[] } {
  try {
    return { text: readFileSync(absolutePath, "utf8"), problems: [] };
  } catch (error) {
    return {
      text: undefined,
      problems: [
        problem(
          "file-unreadable",
          toAppPath(root, absolutePath),
          `could not be read (${detailOf(error)}); it stays listed as app source, but nothing in it was checked — fix the permissions or the encoding`,
        ),
      ],
    };
  }
}

/**
 * The language of a file `collectSourceFiles` returned.
 *
 * Discovery only returns the extensions in `SOURCE_EXTENSIONS`, and every one
 * of them is one `languageOf` knows, so the fallback never fires; it lives here
 * once, shared by the app's own files and the linked projects', instead of being
 * reinvented at each mapping.
 */
function discoveredLanguage(absolutePath: string): TsSourceLanguage {
  return languageOf(absolutePath) ?? "typescript";
}

/**
 * The projects this app links to through `references`.
 *
 * Every one is read the way `tsc --build` would read it: the project's own
 * directory is walked with this repository's rules, and *its* `tsconfig.json`
 * says which of those files belong to it. What that project claims is compiled
 * under the options that project declares, and never under the app's.
 *
 * Each project's walk is its own: a linked project can sit in a directory the
 * app's walk never enters (`dist`, `build` and dot-directories are skipped), so
 * a truncated walk here is reported as a `source-tree-limit` problem of its own,
 * naming the directory that hit the limit, rather than assumed to have been
 * caught by the app's walk.
 */
function referencedUnits(
  appRoot: string,
  projects: readonly TsReferencedProject[],
): {
  units: readonly TsProjectUnit[];
  problems: readonly TsProjectProblem[];
} {
  const units: TsProjectUnit[] = [];
  const problems: TsProjectProblem[] = [];
  for (const project of projects) {
    const directory = dirname(project.configPath);
    const projectDir = toAppPath(appRoot, directory);
    const { files: discovered, truncated } = collectSourceFiles(directory);
    if (truncated) {
      problems.push(
        problem(
          "source-tree-limit",
          projectDir,
          `the project linked at ${projectDir} holds more source files, or larger ones, than Flama will read, so its list of sources is incomplete — take the generated files out of the tree, or raise the limit`,
        ),
      );
    }
    const covered = new Set(
      filesCoveredByConfig(
        discovered,
        project.rawConfig,
        directory,
        project.compilerOptions.allowJs,
        project.compilerOptions.outDir,
      ),
    );
    const files: TsProjectFile[] = [];
    for (const absolutePath of discovered) {
      files.push({
        file: toAppPath(appRoot, absolutePath),
        absolutePath,
        language: discoveredLanguage(absolutePath),
        included: covered.has(absolutePath),
      });
    }
    units.push({
      configPath: project.configPath,
      projectDir,
      compilerOptions: project.compilerOptions,
      files: files.sort((left, right) => left.file.localeCompare(right.file)),
    });
  }
  return { units, problems };
}

/**
 * Reads the app's TypeScript project.
 *
 * Never throws for what is wrong with the app: a missing, unreadable, malformed
 * or referencing config, and source files that cannot be read or parsed, all
 * come back as problems, and every readable file still comes back as a file.
 */
export function loadTsProject(root: string, options: TsProjectOptions = {}): TsProject {
  const appRoot = resolve(root);
  const problems: TsProjectProblem[] = [];
  const { files: discovered, truncated } = collectSourceFiles(appRoot);
  if (truncated) {
    problems.push(
      problem(
        "source-tree-limit",
        ".",
        "the app holds more source files, or larger ones, than Flama will read, so this list of app sources is incomplete — take the generated files out of the tree, or raise the limit",
      ),
    );
  }

  const requested = options.tsConfigPath;
  const requestedPath = requested === undefined ? undefined : resolve(appRoot, requested);
  const configPath = requestedPath ?? findTsConfig(appRoot);
  const hasOwnTypeScript = discovered.some((file) => languageOf(file) === "typescript");
  const tsConfigPath = configPath !== undefined && exists(configPath) ? configPath : undefined;

  if (tsConfigPath === undefined && !hasOwnTypeScript) {
    return {
      root: appRoot,
      isTypeScript: false,
      tsConfigPath: undefined,
      files: [],
      projects: [],
      includedFiles: [],
      compilerOptions: UNREADABLE_COMPILER_OPTIONS,
      problems: [],
    };
  }

  let read: TsConfigRead;
  if (tsConfigPath !== undefined) {
    read = readTsConfig(tsConfigPath, appRoot);
  } else {
    // A config named with `tsConfigPath` that is not there is worth saying, and
    // an app with TypeScript source and no config at all is worth more.
    const missing = requestedPath ?? join(appRoot, "tsconfig.json");
    const reason =
      requestedPath === undefined
        ? "the app has TypeScript source but no tsconfig.json, so which files are its source and how `@/...` imports resolve is unknown — add one (for example `npx tsc --init`) that includes its source directory"
        : "does not exist, so the app's compiler options and import shortcuts are unknown — point `tsConfigPath` at the file the app actually builds from";
    read = {
      rawConfig: undefined,
      compilerOptions: UNREADABLE_COMPILER_OPTIONS,
      configPath: undefined,
      referencedProjects: [],
      problems: [problem("tsconfig-missing", missingPath(appRoot, missing), reason)],
    };
  }
  problems.push(...read.problems);

  const configDir = tsConfigPath === undefined ? appRoot : dirname(tsConfigPath);
  const covered = new Set(
    filesCoveredByConfig(
      discovered,
      read.rawConfig,
      configDir,
      read.compilerOptions.allowJs,
      read.compilerOptions.outDir,
    ),
  );
  const files: TsProjectFile[] = discovered.map((absolutePath) => ({
    file: toAppPath(appRoot, absolutePath),
    absolutePath,
    language: discoveredLanguage(absolutePath),
    included: covered.has(absolutePath),
  }));

  const texts = new Map<string, string>();
  for (const absolutePath of discovered) {
    const file = readSource(appRoot, absolutePath);
    problems.push(...file.problems);
    if (file.text !== undefined) texts.set(toAppPath(appRoot, absolutePath), file.text);
  }
  problems.push(...syntaxProblems(texts));

  const linked = referencedUnits(appRoot, read.referencedProjects);
  problems.push(...linked.problems);

  const self: TsProjectUnit = {
    configPath: tsConfigPath ?? join(appRoot, "tsconfig.json"),
    projectDir: toAppPath(appRoot, configDir) || ".",
    compilerOptions: read.compilerOptions,
    files,
  };

  return {
    root: appRoot,
    isTypeScript: true,
    tsConfigPath,
    files,
    projects: [self, ...linked.units],
    includedFiles: files.filter((file) => file.included).map((file) => file.file),
    compilerOptions: read.compilerOptions,
    problems: [...problems].sort(
      (left, right) => left.file.localeCompare(right.file) || left.kind.localeCompare(right.kind),
    ),
  };
}

function exists(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The path a missing config is reported under: app-relative, or as asked for. */
function missingPath(appRoot: string, absolutePath: string): string {
  return toAppPath(appRoot, absolutePath) || absolutePath;
}
