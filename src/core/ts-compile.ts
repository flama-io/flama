/**
 * Type-checking an app with the compiler Flama ships.
 *
 * The app's own `node_modules/typescript` is never used: running a dependency's
 * compiler means executing the code being judged, which the check exists to
 * avoid. Everything here goes through the compiler `ts-morph` bundles, in this
 * process, with nothing written to disk — the program is built for diagnostics
 * only and no emit is ever asked for.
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
import { type TsProject, type TsProjectProblem, languageOf, loadTsProject } from "./ts-project.js";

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

/** The errors the app has, once it was checked. */
export interface TsCompileSuccess {
  readonly status: "compiled";
  readonly errors: readonly TsCompileError[];
}

/** Why the app was not checked. */
export interface TsCompileFailure {
  readonly status: "problem";
  readonly problems: readonly TsCompileProblem[];
}

/** Either an answer, or a typed reason for not having one. */
export type TsCompileOutcome = TsCompileSuccess | TsCompileFailure;

/** A loaded program, ready to be asked for diagnostics or symbol types. */
export interface TsCompileProgram {
  readonly appDir: string;
  /** The config the app's options were read from. */
  readonly tsConfigPath: string;
  /**
   * The app's program, built with the app's own options. It owns every file the
   * compiler looked at, dependencies' declarations included, which is what lets
   * a caller ask what a symbol's type was on this side.
   */
  readonly program: ts.Program;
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

/** The problems that stop the app being checked at all. */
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
  for (const found of project.problems) {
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
  if (project.isTypeScript && !dependenciesInstalled(project.root)) {
    problems.push(
      problem(
        "dependencies-missing",
        ".",
        "no node_modules directory was found at or above the app, so its imports cannot resolve and every import would be reported as broken — install the app's dependencies first",
      ),
    );
  }
  return problems;
}

/**
 * The source files a program is built over: the app's own, plus the ones the
 * projects `references` link to.
 *
 * TypeScript follows an `import` of a linked project into its sources, so a
 * program that left them out would report a module that builds locally as
 * missing, and a type error inside the linked project would go unseen.
 *
 * It is one program, built from the app's config, and every file here is
 * checked under the app's options. That is only honest because the loader
 * refuses a linked project whose compile-relevant options differ from the app's:
 * such a project comes back as a `project-references` problem, and the problem
 * stops the program before it is built. `allowJs` is then the app's setting
 * for its own files and for the linked ones alike: handed over by name, a `.js`
 * file the compiler will not read is an error about the config rather than a
 * file that is silently absent.
 */
function compileRoots(project: TsProject, appDir: string): readonly string[] {
  const covered = [
    ...project.includedFiles,
    ...project.referencedProjects.flatMap((source) =>
      source.files.filter((file) => file.included).map((file) => file.file),
    ),
  ];
  return covered
    .filter((file) => project.compilerOptions.allowJs || languageOf(file) !== "javascript")
    .map((file) => join(appDir, file));
}

/** Opens the app's program, or says why it could not. */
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

  const roots = compileRoots(project, appDir);
  if (roots.length === 0) {
    return {
      status: "problem",
      problems: [
        problem(
          "no-source-files",
          ".",
          "the config's `include`/`files` covers none of the app's source, so nothing would be checked — widen `include` to the directory the app builds from",
        ),
      ],
    };
  }

  try {
    // `skipAddingFilesFromTsConfig` keeps ts-morph from adding a second set of
    // files on top of the ones Flama resolved; the config itself still
    // decides the options.
    const morph = new Project({
      tsConfigFilePath: tsConfigPath,
      skipAddingFilesFromTsConfig: true,
      compilerOptions: {
        ...rootDirOverride(project, tsConfigPath, appDir),
        // Flama's compiler can be newer than the project's. That an option goes away
        // in TypeScript 7 says nothing about whether the project type-checks today.
        ignoreDeprecations: "6.0",
      },
    });
    const configDirectory = dirname(resolve(tsConfigPath));
    if (configDirectory !== appDir) {
      const options = morph.compilerOptions.get();
      morph.compilerOptions.set({
        ...(moveOptions(options, configDirectory, appDir) as ts.CompilerOptions),
        // Already inside the copy.
        ...(options.rootDir === undefined ? {} : { rootDir: options.rootDir }),
      });
    }
    for (const root of roots) morph.addSourceFileAtPath(root);
    return {
      status: "ready",
      project: {
        appDir,
        tsConfigPath,
        program: morph.getProgram().compilerObject,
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
 * `rootDir` says where the app's sources sit, and a config resolves it against
 * its own directory. A check that compiles a *copy* of the app — the base side
 * and the working side of a comparison, each in a temporary directory of its
 * own — passes the config from the working tree, so the resolved `rootDir`
 * names a directory none of the files being compiled are in. The compiler then
 * answers "File ... is not under 'rootDir'", which is a fact about the copy and
 * not about the app, and a whole check comes back `unknown`.
 *
 * So the directory the sources sit in follows the directory being compiled:
 * the same relative directory inside it, or the app directory itself when the
 * config's `rootDir` sits outside the app. A config with an `outDir` and no
 * `rootDir` gets the app directory: TypeScript 6 stops with TS5011 there, about
 * where output would go, which says nothing about whether the app type-checks.
 */
function rootDirOverride(
  project: TsProject,
  tsConfigPath: string,
  appDir: string,
): { rootDir?: string } {
  const rootDir = project.compilerOptions.rootDir;
  const configDirectory = dirname(resolve(tsConfigPath));
  if (rootDir === undefined) {
    // Only a config that emits somewhere has to state it. Nothing is emitted here.
    return project.compilerOptions.outDir === undefined ? {} : { rootDir: appDir };
  }
  if (appDir === configDirectory) return {};
  const inside = relative(configDirectory, rootDir);
  if (inside === "" || isAbsolute(inside) || inside.startsWith("..")) {
    return { rootDir: appDir };
  }
  return { rootDir: join(appDir, inside) };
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

/** Reads the program's diagnostics as errors, plus the problems among them. */
function readDiagnostics(loaded: TsCompileProgram): {
  errors: TsCompileError[];
  problems: TsCompileProblem[];
} {
  const { program, tsConfigPath } = loaded;
  const diagnostics: readonly ts.Diagnostic[] = [
    ...program.getOptionsDiagnostics(),
    ...program.getSyntacticDiagnostics(),
    ...program.getGlobalDiagnostics(),
    ...program.getSemanticDiagnostics(),
  ];

  const errors: TsCompileError[] = [];
  const problems: TsCompileProblem[] = [];
  for (const diagnostic of diagnostics) {
    // A diagnostic about the config is a problem with the config, not an error in
    // the app's source, and reporting it as a source error would point at the
    // wrong file.
    if (isConfigFile(diagnostic, tsConfigPath)) {
      problems.push(problem("config-unusable", ".", `${messageOf(diagnostic)}`));
      continue;
    }
    const file = diagnostic.file;
    const { line, column } =
      file === undefined
        ? { line: undefined, column: undefined }
        : positionOf(file, diagnostic.start);
    errors.push({
      file: file === undefined ? "." : toAppPath(loaded.appDir, file.fileName),
      line,
      column,
      code: String(diagnostic.code),
      message: messageOf(diagnostic),
    });
  }
  return { errors, problems };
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

/** What the compiler says about a program that is already open. */
export function checkProgram(loaded: TsCompileProgram): TsCompileOutcome {
  const { problems, errors } = readDiagnostics(loaded);
  if (problems.length > 0) return failure(...problems);
  return { status: "compiled", errors: [...errors].sort(compareErrors) };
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
