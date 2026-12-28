/**
 * Type-checking an app with the compiler Flama ships.
 *
 * The app's own `node_modules/typescript` is never used: running a dependency's
 * compiler means executing the code being judged, which the check exists to
 * avoid. Everything here goes through the compiler `ts-morph` bundles, in this
 * process, with nothing written to disk — the programs are built for diagnostics
 * only and no emit is ever asked for.
 *
 * A monorepo is checked the way `tsc -b` checks it: every project the app's
 * `references` reach gets a program of its own, built from that project's own
 * config and its own options, holding that project's own files. The findings are
 * joined afterwards. Compiling them under one config instead — the shape a
 * single `tsconfig.json` suggests — reports errors that no project has: the Vite
 * layout, where the app is checked against the DOM and `vite.config.ts` against
 * Node with `"types": []`, would come back as a wall of complaints about both.
 *
 * A result is either the errors the app has, or a typed problem saying why no
 * answer could be had. An app whose dependencies are not installed, or whose
 * configuration the compiler cannot work from, comes back as a problem rather
 * than as "no errors", because both look exactly like a clean app otherwise.
 */
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Project, ts } from "ts-morph";
import { toAppPath } from "./ts-config-read.js";
import {
  type TsProject,
  type TsProjectProblem,
  type TsProjectUnit,
  languageOf,
  loadTsProject,
} from "./ts-project.js";

/** One error the compiler reported. */
export interface TsCompileError {
  /**
   * Where the error is, relative to the app directory, so the same error reads
   * the same on every machine. Errors with no file — a broken `tsconfig.json`,
   * say — are reported under `"."`.
   */
  readonly file: string;
  /** 1-based, and `undefined` when the position is not inside the file. */
  readonly line: number | undefined;
  /** 1-based, for the same reason. */
  readonly column: number | undefined;
  /** The error code as TypeScript spells it, without the `TS` prefix. */
  readonly code: string;
  readonly message: string;
}

/**
 * Why Flama could not type-check the app.
 *
 * - `not-type-script` — there is no TypeScript project to check.
 * - `config-unusable` — the config is missing, unreadable, or the compiler
 *   rejected the options it holds.
 * - `incomplete-source-list` — the app holds more source than Flama reads,
 *   so any answer would be about part of it.
 * - `no-source-files` — the config's `include`/`files` covers nothing.
 * - `dependencies-missing` — nothing is installed, so imports would not resolve
 *   and every import would look broken.
 * - `compiler-failed` — the compiler itself could not build the program.
 */
export type TsCompileProblemKind =
  | "not-type-script"
  | "config-unusable"
  | "incomplete-source-list"
  | "no-source-files"
  | "dependencies-missing"
  | "compiler-failed";

/** A typed problem about checking one app. */
export interface TsCompileProblem {
  readonly kind: TsCompileProblemKind;
  /** App-relative path the problem is about, or `"."` for the app itself. */
  readonly file: string;
  readonly reason: string;
}

/**
 * The errors the app has, once it was checked.
 *
 * `problems` are the ones that stopped *one project* from being read while the
 * others were checked — a linked project whose config is not there, say. They
 * ride along with the errors rather than replacing them: a break in a project
 * that could be read is a break whoever else could not be read.
 */
export interface TsCompileSuccess {
  readonly status: "compiled";
  readonly errors: readonly TsCompileError[];
  readonly problems: readonly TsCompileProblem[];
}

/** Why the app was not checked. */
export interface TsCompileFailure {
  readonly status: "problem";
  readonly problems: readonly TsCompileProblem[];
}

/** Either an answer, or a typed reason for not having one. */
export type TsCompileOutcome = TsCompileSuccess | TsCompileFailure;

/**
 * One project's program, built from the config that project declares.
 *
 * A monorepo's projects build separately, so each one is checked separately and
 * under its own rules. An error found here is an error in that project's files.
 */
export interface TsCompileProjectProgram {
  /** Absolute path of the project's own `tsconfig.json`. */
  readonly configPath: string;
  /** The project's directory, app-relative, `/` separators. */
  readonly projectDir: string;
  /** The program holding that project's sources, under that project's options. */
  readonly program: ts.Program;
}

/** A loaded program, ready to be asked for diagnostics or symbol types. */
export interface TsCompileProgram {
  readonly appDir: string;
  /** The config the app's own options were read from. */
  readonly tsConfigPath: string;
  /**
   * Every project that has sources to compile, the app's own config first. A
   * project whose config covers nothing — the `{ "files": [] }` root of a Vite
   * monorepo — is not here, because there is nothing to check.
   */
  readonly projects: readonly TsCompileProjectProgram[];
  /** Projects that could not be read at all, so their files went unchecked. */
  readonly unread: readonly TsCompileProblem[];
}

/** A program that is ready, or the problems that stopped it. */
export type TsCompileProgramOpen =
  | { readonly status: "ready"; readonly project: TsCompileProgram }
  | { readonly status: "problem"; readonly problems: readonly TsCompileProblem[] };

/** What to check. */
export interface TsCompileRequest {
  /** The app directory, with its dependencies installed. */
  readonly appDir: string;
  /**
   * A project already loaded by {@link loadTsProject}. Pass the same one to both
   * sides of a comparison so one read serves both; without it the app is loaded
   * here.
   */
  readonly project?: TsProject | undefined;
}

/**
 * Problem kinds that mean the program cannot be built from this config. A
 * source file that cannot be read or parsed is deliberately absent: the compiler
 * reports those itself, as errors in that file.
 */
const CONFIG_PROBLEM_KINDS: ReadonlySet<TsProjectProblem["kind"]> = new Set([
  "tsconfig-missing",
  "tsconfig-unreadable",
  "tsconfig-malformed",
  "extends-unresolved",
  "project-references",
]);

function problem(kind: TsCompileProblemKind, file: string, reason: string): TsCompileProblem {
  return { kind, file, reason };
}

function failure(...problems: readonly TsCompileProblem[]): TsCompileFailure {
  return { status: "problem", problems };
}

function detailOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * True when a `node_modules` directory sits at or above `directory`.
 *
 * Anything above the app counts, so an app inside a monorepo package is not told
 * its dependencies are missing when the workspace root holds them.
 */
function dependenciesInstalled(directory: string): boolean {
  let current = resolve(directory);
  for (;;) {
    if (existsSync(join(current, "node_modules"))) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * The problems that stop the app being checked at all.
 *
 * A problem about the app's own config, or about the app as a whole, is one of
 * these: nothing can be concluded about a source tree that was not read. A
 * problem about one *linked* project is not — that project is left out and its
 * absence is reported next to whatever the other projects found, because a break
 * in a project that was read is a break whoever was not.
 */
function blockers(project: TsProject): readonly TsCompileProblem[] {
  const problems: TsCompileProblem[] = [];
  if (!project.isTypeScript) {
    problems.push(
      problem(
        "not-type-script",
        ".",
        "the app holds no TypeScript source and no tsconfig.json, so there is no project to type-check — compile checks only apply to TypeScript apps",
      ),
    );
  }
  if (project.isTypeScript && !dependenciesInstalled(project.root)) {
    problems.push(
      problem(
        "dependencies-missing",
        ".",
        "no node_modules directory was found at or above the app, so its imports cannot resolve and every import would be reported as broken — install the app's dependencies first",
      ),
    );
  }
  for (const found of project.problems) {
    // Problems about a linked project are not the app's own: they are reported
    // beside the findings of the projects that were read.
    if (found.file !== ".") continue;
    if (found.kind === "source-tree-limit") {
      problems.push(
        problem(
          "incomplete-source-list",
          found.file,
          `${found.reason} — an answer about part of an app is not an answer about the app`,
        ),
      );
    } else if (CONFIG_PROBLEM_KINDS.has(found.kind)) {
      problems.push(problem("config-unusable", found.file, found.reason));
    }
  }
  return problems;
}

/**
 * Whether a problem is filed under a project the app links to.
 *
 * A problem about a config is filed under the file at fault, which is that
 * project's `tsconfig.json` or the file its `extends` names — so it sits inside
 * that project's directory. Anything else is the app's own: the app was compiled
 * either way, and what is missing is only what that config would have inherited.
 */
function inLinkedProject(file: string, linkedDirs: readonly string[]): boolean {
  return linkedDirs.some((dir) => file === dir || file.startsWith(`${dir}/`));
}

/**
 * The problems about the projects that could not be read.
 *
 * A problem about a project the app links to does not stop the others from being
 * checked, so it comes back beside their findings, naming the project that went
 * unchecked: `tsc -b` builds each project on its own, and a break found in one
 * of them is a break whoever else was left out.
 */
function problemsOfUnreadProjects(project: TsProject): TsCompileProblem[] {
  const linkedDirs = project.projects
    .slice(1)
    .map((unit) => unit.projectDir)
    .filter((dir) => dir !== ".");
  const found: TsCompileProblem[] = [];
  for (const problemFound of project.problems) {
    // The app's own walk already reported its own truncation, under `"."`, and
    // that one is a blocker rather than something to ride along with.
    if (problemFound.file === ".") continue;
    if (problemFound.kind === "source-tree-limit") {
      // A linked project's walk is its own — it walks its own directory with the
      // same rules, and the app's walk skips `dist`, `build` and dot-directories
      // that this one may sit in. So the project being compiled says nothing here:
      // what was compiled is the part of the tree that was found, and the rest was
      // never read.
      found.push(
        problem(
          "incomplete-source-list",
          problemFound.file,
          `${problemFound.reason} — this project went unchecked, so what the projects that were read say is only part of the app`,
        ),
      );
    } else if (CONFIG_PROBLEM_KINDS.has(problemFound.kind)) {
      // Whose config this is decides what went missing with it. A linked project
      // whose config could not be read was never compiled at all. The app's own
      // `extends` that could not be resolved left the app compiled, but under
      // fewer options than the file it names — so what the check says about the
      // app is part of what the app says, and only part.
      const inherited =
        problemFound.kind === "extends-unresolved" &&
        !inLinkedProject(problemFound.file, linkedDirs);
      const detail =
        problemFound.kind === "project-references"
          ? "the project that reference reaches was not type-checked at all, so what it contributes stays unjudged"
          : inherited
            ? "the app was compiled anyway, but without the options and `paths` this file inherits"
            : "this project was not type-checked at all";
      const lost = inherited
        ? "so what the check says about the app is only part of it"
        : "so what the projects that were read say is only part of the app";
      found.push(
        problem(
          "config-unusable",
          problemFound.file,
          `${problemFound.reason} — ${detail}, ${lost}`,
        ),
      );
    }
  }
  return found;
}

/**
 * The source files one project's program is built over.
 *
 * Only the files that project's own `tsconfig.json` claims, under that project's
 * own options: TypeScript follows an `import` from there into the rest of the
 * tree, so a file the project leaves out — a package's source reached through a
 * workspace link, say — is still compiled, but as an import of this project
 * rather than as a file it claims.
 *
 * `allowJs` is then the project's setting for its own files: handed over by
 * name, a `.js` file the compiler will not read is an error about the config
 * rather than a file that is silently absent.
 */
function compileRoots(unit: TsProjectUnit, appDir: string): readonly string[] {
  return unit.files
    .filter((file) => file.included)
    .filter((file) => unit.compilerOptions.allowJs || languageOf(file.file) !== "javascript")
    .map((file) => join(appDir, file.file));
}

/** The directory one project sits in, inside the copy being checked. */
function copiedProjectDir(unit: TsProjectUnit, appDir: string): string {
  return join(appDir, unit.projectDir);
}

/** Opens one project's program, or throws what the compiler said. */
function openProject(unit: TsProjectUnit, appDir: string, roots: readonly string[]): ts.Program {
  // `skipAddingFilesFromTsConfig` keeps ts-morph from adding a second set of
  // files on top of the ones Flama resolved; the config itself still
  // decides the options.
  const morph = new Project({
    tsConfigFilePath: unit.configPath,
    skipAddingFilesFromTsConfig: true,
    compilerOptions: {
      ...rootDirOverride(unit, appDir),
      // Flama's compiler can be newer than the project's. That an option goes away
      // in TypeScript 7 says nothing about whether the project type-checks today.
      ignoreDeprecations: "6.0",
    },
  });
  const configDirectory = dirname(resolve(unit.configPath));
  const projectDirectory = copiedProjectDir(unit, appDir);
  if (configDirectory !== projectDirectory) {
    const options = morph.compilerOptions.get();
    morph.compilerOptions.set({
      ...(moveOptions(options, configDirectory, projectDirectory) as ts.CompilerOptions),
      // Already inside the copy.
      ...(options.rootDir === undefined ? {} : { rootDir: options.rootDir }),
    });
  }
  for (const root of roots) morph.addSourceFileAtPath(root);
  return morph.getProgram().compilerObject;
}

/** Opens every project's program, or says why none could be. */
export function openTsCompileProgram(request: TsCompileRequest): TsCompileProgramOpen {
  const appDir = resolve(request.appDir);
  const project = request.project ?? loadTsProject(appDir);
  const stopped = blockers(project);
  if (stopped.length > 0) return { status: "problem", problems: stopped };

  const tsConfigPath = project.tsConfigPath;
  if (tsConfigPath === undefined) {
    return {
      status: "problem",
      problems: [
        problem(
          "config-unusable",
          ".",
          "there is no tsconfig.json to read the app's options from, so Flama would have to guess them — add one",
        ),
      ],
    };
  }

  const units = project.projects
    .map((unit) => ({ unit, roots: compileRoots(unit, appDir) }))
    .filter((entry) => entry.roots.length > 0);
  if (units.length === 0) {
    return {
      status: "problem",
      problems: [
        problem(
          "no-source-files",
          ".",
          "the config's `include`/`files` covers none of the app's source, and no project its `references` link to holds any either, so nothing would be checked — widen `include` to the directory the app builds from",
        ),
      ],
    };
  }

  try {
    const projects = units.map(({ unit, roots }) => ({
      configPath: unit.configPath,
      projectDir: unit.projectDir,
      program: openProject(unit, appDir, roots),
    }));
    return {
      status: "ready",
      project: {
        appDir,
        tsConfigPath,
        projects,
        unread: problemsOfUnreadProjects(project),
      },
    };
  } catch (error) {
    return {
      status: "problem",
      problems: [
        problem(
          "compiler-failed",
          ".",
          `Flama could not build a program for this app (${detailOf(error)}); nothing was checked`,
        ),
      ],
    };
  }
}

/**
 * The source file an absolute path belongs to, in whichever project holds it.
 *
 * A monorepo has several programs and a file is read by the compiler once per
 * program that holds it, so a caller asking about one file has to say which
 * program it means; this finds the first that has it.
 */
export function sourceFileAt(
  loaded: TsCompileProgram,
  absolutePath: string,
): ts.SourceFile | undefined {
  for (const entry of loaded.projects) {
    const source = entry.program.getSourceFile(absolutePath);
    if (source !== undefined) return source;
  }
  return undefined;
}

/** The checker of the program a file belongs to, or `undefined` when it is in none. */
export function checkerAt(
  loaded: TsCompileProgram,
  absolutePath: string,
): ts.TypeChecker | undefined {
  for (const entry of loaded.projects) {
    if (entry.program.getSourceFile(absolutePath) !== undefined) {
      return entry.program.getTypeChecker();
    }
  }
  return undefined;
}

/** Every source file the check compiled, as absolute paths. */
export function compiledSourceFiles(loaded: TsCompileProgram): readonly ts.SourceFile[] {
  return loaded.projects.flatMap((entry) => entry.program.getSourceFiles());
}

/**
 * A config's options with every path in `from` pointing at the same place in `to`.
 *
 * The config of a copy is read from the working tree, so that an `extends` that
 * leaves the app still works. Its options must not stay there: `paths` would
 * read the working tree's sources, and `types` the packages installed next to
 * them. Two copies of one package's types do not match each other, and the app
 * gets errors that the upgrade did not cause.
 *
 * `configFilePath` and `pathsBasePath`, which TypeScript adds to the options, are
 * where it starts looking for `types` and for relative `paths`.
 */
function moveOptions(options: ts.CompilerOptions, from: string, to: string): unknown {
  const base = options.baseUrl ?? options["pathsBasePath"];
  const paths =
    options.paths === undefined || typeof base !== "string"
      ? {}
      : {
          paths: Object.fromEntries(
            Object.entries(options.paths).map(([pattern, targets]) => [
              pattern,
              targets.map((target) => resolve(base, target)),
            ]),
          ),
        };
  const move = (value: unknown): unknown => {
    if (typeof value === "string") {
      if (!isAbsolute(value)) return value;
      const inside = relative(from, value);
      return inside.startsWith("..") || isAbsolute(inside) ? value : join(to, inside);
    }
    if (Array.isArray(value)) return value.map(move);
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, move(entry)]));
  };
  return move({ ...options, ...paths });
}

/**
 * The `rootDir` to compile with, when it is not the one the config resolves.
 *
 * `rootDir` says where the project's sources sit, and a config resolves it
 * against its own directory. A check that compiles a *copy* of the app — the
 * base side and the working side of a comparison, each in a temporary directory
 * of its own — passes the config from the working tree, so the resolved `rootDir`
 * names a directory none of the files being compiled are in. The compiler then
 * answers "File ... is not under 'rootDir'", which is a fact about the copy and
 * not about the app, and a whole check comes back `unknown`.
 *
 * So the directory the sources sit in follows the directory being compiled: the
 * same directory inside the project, inside the copy of the app, or the
 * project's own directory when the config's `rootDir` sits outside it. A config
 * with an `outDir` and no `rootDir` gets the project's directory: TypeScript 6
 * stops with TS5011 there, about where output would go, which says nothing about
 * whether the project type-checks.
 */
function rootDirOverride(unit: TsProjectUnit, appDir: string): { rootDir?: string } {
  const { rootDir, outDir } = unit.compilerOptions;
  const projectDirectory = join(appDir, unit.projectDir);
  if (rootDir === undefined) {
    // Only a config that emits somewhere has to state it. Nothing is emitted here.
    return outDir === undefined ? {} : { rootDir: projectDirectory };
  }
  const inside = relative(dirname(unit.configPath), rootDir);
  if (inside === "" || isAbsolute(inside) || inside.startsWith("..")) {
    return { rootDir: projectDirectory };
  }
  return { rootDir: join(projectDirectory, inside) };
}

function isConfigFile(diagnostic: ts.Diagnostic, tsConfigPath: string | undefined): boolean {
  if (diagnostic.file === undefined) return true;
  if (tsConfigPath === undefined) return false;
  return resolve(diagnostic.file.fileName) === resolve(tsConfigPath);
}

/** A diagnostic's text, flattened when TypeScript reports it as a chain. */
function messageOf(diagnostic: ts.Diagnostic): string {
  return ts.flattenDiagnosticMessageText(diagnostic.messageText, " ");
}

/** 1-based line and column of a position, or `undefined` when out of range. */
function positionOf(
  sourceFile: ts.SourceFile,
  start: number | undefined,
): { line: number | undefined; column: number | undefined } {
  if (start === undefined) return { line: undefined, column: undefined };
  try {
    const spot = sourceFile.getLineAndCharacterOfPosition(start);
    return { line: spot.line + 1, column: spot.character + 1 };
  } catch {
    return { line: undefined, column: undefined };
  }
}

/**
 * Reads a project's diagnostics as errors, plus the problems among them.
 *
 * Every project of the reference graph is read, one after another: a break in a
 * package the app links to is a break the owner wants told about, with the file
 * it sits in and the config that reads it. What a project says about its own
 * files stands on its own; no two projects are weighed against each other.
 *
 * A file two projects both claim is read by both, and the same error twice is
 * the same error once — the owner is told about the break, not about how many
 * configs happen to include that file.
 */
function readDiagnostics(loaded: TsCompileProgram): {
  errors: TsCompileError[];
  problems: TsCompileProblem[];
} {
  const found = new Map<string, { error: TsCompileError; key: string }>();
  const problems: TsCompileProblem[] = [];
  for (const entry of loaded.projects) {
    const diagnostics: readonly ts.Diagnostic[] = [
      ...entry.program.getOptionsDiagnostics(),
      ...entry.program.getSyntacticDiagnostics(),
      ...entry.program.getGlobalDiagnostics(),
      ...entry.program.getSemanticDiagnostics(),
    ];
    for (const diagnostic of diagnostics) {
      // A diagnostic about the config is a problem with the config, not an error in
      // the app's source, and reporting it as a source error would point at the
      // wrong file.
      if (isConfigFile(diagnostic, entry.configPath)) {
        problems.push(problem("config-unusable", entry.projectDir, `${messageOf(diagnostic)}`));
        continue;
      }
      const file = diagnostic.file;
      const { line, column } =
        file === undefined
          ? { line: undefined, column: undefined }
          : positionOf(file, diagnostic.start);
      const error: TsCompileError = {
        file: file === undefined ? "." : toAppPath(loaded.appDir, file.fileName),
        line,
        column,
        code: String(diagnostic.code),
        message: messageOf(diagnostic),
      };
      const key = `${error.file}:${line}:${column}:${error.code}:${error.message}`;
      if (!found.has(key)) found.set(key, { error, key });
    }
  }
  return {
    errors: [...found.values()].map((entry) => entry.error).sort(compareErrors),
    problems,
  };
}

function compareErrors(left: TsCompileError, right: TsCompileError): number {
  return (
    left.file.localeCompare(right.file) ||
    (left.line ?? 0) - (right.line ?? 0) ||
    (left.column ?? 0) - (right.column ?? 0) ||
    left.code.localeCompare(right.code) ||
    left.message.localeCompare(right.message)
  );
}

/**
 * Type-checks an app without emitting, and returns what the compiler said.
 *
 * Only ever called with the app's dependencies installed: the check compares a
 * before and an after of the same source, and both have to have resolved the
 * same imports for the difference to mean anything.
 */
export function compileApp(request: TsCompileRequest): TsCompileOutcome {
  const opened = openTsCompileProgram(request);
  return opened.status === "problem" ? failure(...opened.problems) : checkProgram(opened.project);
}

/**
 * What the compiler says about a program that is already open.
 *
 * A diagnostic about a config goes out as a problem naming the project it is
 * about, and the errors of the projects that were read go out with it: one
 * project's broken config does not hide a break in another's source. The caller
 * decides whether that is enough to answer — a break is a break, while an
 * absence of errors across a monorepo with an unread project is not an answer.
 */
export function checkProgram(loaded: TsCompileProgram): TsCompileOutcome {
  const { problems, errors } = readDiagnostics(loaded);
  // A diagnostic about the app's own config leaves the whole app unreadable; one
  // about a linked project's config leaves that project unread.
  const blocking = problems.filter((found) => found.file === ".");
  if (blocking.length > 0) return failure(...blocking);
  return {
    status: "compiled",
    errors: [...errors].sort(compareErrors),
    problems: [...loaded.unread, ...problems.filter((found) => found.file !== ".")],
  };
}

/** The package a file belongs to, read from the `node_modules` it sits under. */
export function packageNameOfFile(absolutePath: string): string | undefined {
  const segments = resolve(absolutePath).split(sep);
  const index = segments.lastIndexOf("node_modules");
  if (index === -1) return undefined;
  const name = segments[index + 1];
  if (name === undefined || name.startsWith(".")) return undefined;
  // Scoped packages hold one more directory: `@scope/name`.
  return name.startsWith("@") ? `${name}/${segments[index + 2]}` : name;
}
