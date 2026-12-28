/**
 * Reading an app's `tsconfig.json`: its compiler options, and which of the
 * app's files the config claims.
 *
 * This is the only place the config file itself is interpreted. TypeScript's
 * own config parser does the work — it follows `extends`, resolves `baseUrl`
 * and `paths`, and merges what the extended configs set — so a project that
 * builds locally is read the same way here. One deliberate exception: this
 * loader's `include`/`exclude` matching (in `ts-glob.ts`) expands `{a,b}`
 * groups, which TypeScript itself reads literally
 * (microsoft/TypeScript#451d0), so it is a superset of TypeScript's own
 * matching. What TypeScript answers with a list
 * of diagnostics is turned into this repository's typed problems, each naming a
 * file and what to do about it.
 *
 * The host handed to TypeScript reads the real file system and nothing else: no
 * program is created, so no app or dependency code runs.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { ts } from "ts-morph";

import type { TsCompilerOptions, TsPathMapping, TsProjectProblem } from "./ts-project.js";
import { matchesAny } from "./ts-glob.js";

/** Directories `tsconfig.json` never includes by default. */
const DEFAULT_EXCLUDES: readonly string[] = ["node_modules", "bower_components", "jspm_packages"];

/** Diagnostic codes TypeScript reports for an `extends` it cannot read. */
const EXTENDS_ERROR_CODES = new Set([5083, 5084, 6053, 6258]);

/**
 * Diagnostic codes this loader does not report.
 *
 * 18003 is "no inputs were found in config file", and here it is always true:
 * the host below reads no directories, so TypeScript expands no `include`. The
 * app's sources are found by this repository's own discovery, which is the list
 * a report names.
 */
const IGNORED_DIAGNOSTIC_CODES = new Set([18003]);

/** A tsconfig.json, read, and what came out of it. */
export interface TsConfigRead {
  /** The config's raw JSON, or `undefined` when it is missing or unreadable. */
  readonly rawConfig: Record<string, unknown> | undefined;
  readonly compilerOptions: TsCompilerOptions;
  /** Absolute path of the config that was read, or `undefined` when there is none. */
  readonly configPath: string | undefined;
  /** Every project this config's `references` reach, read the same way. */
  readonly referencedProjects: readonly TsReferencedProject[];
  readonly problems: readonly TsProjectProblem[];
}

/**
 * One project a config's `references` links to, read in its own right.
 *
 * `tsc --build` checks a linked project under its own `tsconfig.json`, and this
 * is that other config: its directory says which of the linked project's files
 * belong to it, and its options are the ones its own sources were written for.
 */
export interface TsReferencedProject {
  /** Absolute path of the referenced project's own `tsconfig.json`. */
  readonly configPath: string;
  /** The path as `references` spells it. */
  readonly reference: string;
  readonly rawConfig: Record<string, unknown> | undefined;
  readonly compilerOptions: TsCompilerOptions;
}

/** Compiler options of an app whose config could not be read. */
export const UNREADABLE_COMPILER_OPTIONS: TsCompilerOptions = {
  strict: false,
  allowJs: false,
  checkJs: false,
  target: undefined,
  module: undefined,
  moduleResolution: undefined,
  jsx: undefined,
  lib: undefined,
  outDir: undefined,
  rootDir: undefined,
  verbatimModuleSyntax: false,
  baseUrl: undefined,
  paths: [],
};

/** `src/util.ts` style path, so reports read the same on every platform. */
export function toAppPath(root: string, absolutePath: string): string {
  return relative(root, absolutePath).split(sep).join("/");
}

/** A typed problem about part of a project. */
export function problem(
  kind: TsProjectProblem["kind"],
  file: string,
  reason: string,
  line: number | undefined = undefined,
): TsProjectProblem {
  return { kind, file, line, reason };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A string list from a config field, ignoring entries that are not strings. */
function stringList(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

/** The `extends` targets a config declares, as written. */
export function extendsTargets(rawConfig: Record<string, unknown> | undefined): readonly string[] {
  const declared = rawConfig?.["extends"];
  if (typeof declared === "string") return [declared];
  return stringList(declared);
}

/** The `references` a config declares, as written. */
export function projectReferences(
  rawConfig: Record<string, unknown> | undefined,
): readonly string[] {
  const declared: unknown = rawConfig?.["references"];
  if (!Array.isArray(declared)) return [];
  return declared.map((reference) =>
    isRecord(reference) && typeof reference["path"] === "string"
      ? reference["path"]
      : String(reference),
  );
}

/**
 * Whether an `extends` value is a path rather than a package name.
 *
 * Only a path can be checked for existence here: a package name (`@tsconfig/node22/tsconfig.json`)
 * lives in `node_modules`, which this loader never searches.
 */
function isPathLike(target: string): boolean {
  return /^[./]/.test(target) || /^[a-zA-Z]:[/\\]/.test(target);
}

/**
 * The name of a compiler option whose value is an enum.
 *
 * Numbers reach a report as noise (`4` instead of `react-jsx`), and the enum
 * objects TypeScript exports are the only place the names live.
 */
function enumName(
  enumeration: Record<string, string | number>,
  value: unknown,
): string | undefined {
  if (typeof value !== "number") return undefined;
  for (const [name, candidate] of Object.entries(enumeration)) {
    if (candidate === value) return name;
  }
  return undefined;
}

/** 1-based line of a position inside `text`. */
function lineOfPosition(text: string, position: number): number {
  let line = 1;
  for (let index = 0; index < Math.min(position, text.length); index += 1) {
    if (text[index] === "\n") line += 1;
  }
  return line;
}

/**
 * The config-parsing host TypeScript needs, over the real file system.
 *
 * `readDirectory` is empty on purpose: file discovery is this repository's job
 * (one set of rules for every check), and the loader reports against its own
 * list rather than TypeScript's.
 */
function createConfigHost(directory: string): ts.ParseConfigFileHost {
  return {
    fileExists: (path) => existsSync(path),
    // A failure to read an extended config is reported from `readTsConfig`
    // instead: TypeScript's diagnostic for it does not say which `extends`
    // entry it belonged to, and a report that names one is worth more.
    readFile: (path) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return undefined;
      }
    },
    directoryExists: (path) => existsSync(path),
    getDirectories: () => [],
    realpath: (path) => path,
    getCurrentDirectory: () => directory,
    useCaseSensitiveFileNames: true,
    readDirectory: () => [],
    onUnRecoverableConfigFileDiagnostic: () => undefined,
  };
}

/** Maps TypeScript's parsed options onto the subset this repository reads. */
function toCompilerOptions(parsed: ts.ParsedCommandLine, configDir: string): TsCompilerOptions {
  const options = parsed.options;
  const baseUrl = typeof options.baseUrl === "string" ? options.baseUrl : undefined;
  const outDir =
    typeof options.outDir === "string" ? resolve(configDir, options.outDir) : undefined;
  // `rootDir` says where the sources sit, which is the other half of turning
  // build output back into the file it was built from. Resolved against the
  // config directory, as every path in a config is.
  const rootDir =
    typeof options.rootDir === "string" ? resolve(configDir, options.rootDir) : undefined;
  const rawPaths = isRecord(options.paths) ? options.paths : undefined;
  // Without `baseUrl`, TypeScript resolves `paths` against the directory of the
  // config that declared it — the config directory here, unless an extended
  // config set a `baseUrl` of its own.
  const pathsBase = baseUrl ?? configDir;
  const paths: TsPathMapping[] = [];
  for (const [pattern, targets] of Object.entries(rawPaths ?? {})) {
    const list = stringList(targets);
    if (list.length === 0) continue;
    paths.push({ pattern, targets: list.map((target) => resolve(pathsBase, target)) });
  }
  return {
    strict: options.strict === true,
    // TypeScript turns `allowJs` on with `checkJs`, unless it is set to false.
    allowJs: options.allowJs ?? options.checkJs === true,
    checkJs: options.checkJs === true,
    target: enumName(ts.ScriptTarget, options.target),
    module: enumName(ts.ModuleKind, options.module),
    moduleResolution: enumName(ts.ModuleResolutionKind, options.moduleResolution),
    jsx: enumName(ts.JsxEmit, options.jsx),
    // Parsed, so already worked out through `target` when the config names no
    // `lib` of its own: two configs whose parsed libraries differ differ in
    // what their files may use, whatever set them.
    lib: Array.isArray(options.lib) ? [...options.lib] : undefined,
    outDir,
    rootDir,
    verbatimModuleSyntax: options.verbatimModuleSyntax === true,
    baseUrl,
    paths,
  };
}

/**
 * The first `'…'`-quoted path inside a TypeScript diagnostic message.
 *
 * Every `extends`-failure message (5083, 5084, 6053, 6258) quotes the offending
 * path, and none of them sets `diagnostic.file` — this is how the report can
 * name the `extends` target that could not be read rather than the config that
 * named it.
 */
function quotedPath(message: string): string | undefined {
  return /'([^']+)'/.exec(message)?.[1];
}

/**
 * The files under `configDir` the config's own `include`/`files` covers.
 *
 * `include` and `exclude` are matched by hand rather than taken from TypeScript:
 * the host above reads no directories, so TypeScript expands nothing, and this
 * repository's discovered files are the ones a report may name.
 *
 * The result holds only files that were discovered in the first place. A `files`
 * entry discovery skipped — a bundle under `dist/`, say, or a `.css` file — is
 * not returned: those are not the app's source, so naming them as included
 * would be a claim no file list backs. Such an entry is not a fault either.
 */
export function filesCoveredByConfig(
  files: readonly string[],
  rawConfig: Record<string, unknown> | undefined,
  configDir: string,
  allowJs: boolean,
  outDir: string | undefined,
): readonly string[] {
  if (rawConfig === undefined) return [];
  const declared = stringList(rawConfig["include"]);
  const declaredFiles = stringList(rawConfig["files"]);
  const excluded = [
    ...stringList(rawConfig["exclude"]),
    ...DEFAULT_EXCLUDES,
    ...(outDir === undefined ? [] : [toAppPath(configDir, outDir)]),
  ];
  // TypeScript's default `include` is every source file under the directory, and
  // it stands in only when the config names neither `files` nor `include`: a
  // `files` list — even an empty one — says exactly which files the project
  // holds, and the `{ "files": [] }` root of a Vite monorepo holds none.
  const declaresInclude = Array.isArray(rawConfig["include"]);
  const declaresFiles = Array.isArray(rawConfig["files"]);
  const explicit =
    declaresInclude || declaresFiles
      ? [...(declaresInclude ? declared : []), ...(declaresFiles ? declaredFiles : [])]
      : undefined;
  const covered = files.filter((absolutePath) => {
    const path = toAppPath(configDir, absolutePath);
    const included = explicit === undefined ? true : matchesAny(explicit, path, allowJs);
    return included && !matchesAny(excluded, path, allowJs);
  });
  return covered;
}

/**
 * Whether every path-like `extends` target is one the existence check reported.
 *
 * Only then is TypeScript's own report of an unreadable `extends` a duplicate.
 * A target that exists but that TypeScript refuses to read — a directory, say —
 * still comes through.
 */
function everyExtendsTargetReported(
  targets: readonly string[],
  configDir: string,
  reported: ReadonlySet<string>,
): boolean {
  const pathLike = targets.filter((target) => isPathLike(target));
  return (
    pathLike.length > 0 && pathLike.every((target) => reported.has(resolve(configDir, target)))
  );
}

/** Whether `path` is an existing file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Whether `path` sits inside `root`, the root itself included. */
function inside(root: string, path: string): boolean {
  const from = relative(root, path);
  return from === "" || (!from.startsWith("..") && !isAbsolute(from));
}

/**
 * The `tsconfig.json` a `references` entry names, or `undefined` when there is
 * none to read.
 *
 * The entry is a path relative to the config that declares it, and TypeScript
 * reads either a `tsconfig.json` inside it or the JSON file it names itself.
 */
function resolveReference(target: string): string | undefined {
  if (isFile(target)) return target;
  const nested = join(target, "tsconfig.json");
  return isFile(nested) ? nested : undefined;
}

/** The reason a `references` entry could not be read, for a report. */
function unreadableReference(reference: string): string {
  return `a project reference to \`${reference}\` has no readable \`tsconfig.json\` there — Flama cannot read that project's types, so it cannot say what it makes of this app's; create it, or point \`references\` at a project that exists`;
}

/** The reason a `references` entry outside the app could not be read. */
function outsideAppDirectory(reference: string): string {
  return `a project reference to \`${reference}\` sits outside the app directory, where Flama compiles this directory's files only — run the check in a directory that holds both projects, so the linked one is checked with its own sources and its own errors land in its own files`;
}

/**
 * The projects `configPath` links to, read one level deeper.
 *
 * The walk is depth-first and stops at a project already read, so a reference
 * back to the app, or two projects naming the same third, is read once. A
 * reference that cannot be read is a problem of the config that named it, and
 * it stops there: its sources were never read, so there is nothing to say about
 * them beyond the reason.
 */
function readReferences(
  configPath: string,
  appRoot: string,
  rawConfig: Record<string, unknown> | undefined,
  alreadyRead: Set<string>,
): { projects: readonly TsReferencedProject[]; problems: readonly TsProjectProblem[] } {
  const projects: TsReferencedProject[] = [];
  const problems: TsProjectProblem[] = [];
  const configDir = dirname(configPath);
  for (const reference of projectReferences(rawConfig)) {
    const target = resolve(configDir, reference);
    // Where the reference points is asked before whether it can be read: a project
    // outside the app directory is not compiled either way, and the app has to be
    // told which of the two it is looking at.
    if (!inside(appRoot, target)) {
      problems.push(
        problem(
          "project-references",
          toAppPath(appRoot, configPath),
          outsideAppDirectory(reference),
        ),
      );
      continue;
    }
    const config = resolveReference(target);
    if (config === undefined) {
      problems.push(
        problem(
          "project-references",
          toAppPath(appRoot, configPath),
          unreadableReference(reference),
        ),
      );
      continue;
    }
    if (alreadyRead.has(config)) continue;
    alreadyRead.add(config);
    const nested = readConfig(config, appRoot, undefined, alreadyRead);
    projects.push({
      configPath: config,
      reference,
      rawConfig: nested.rawConfig,
      compilerOptions: nested.compilerOptions,
    });
    projects.push(...nested.referencedProjects);
    problems.push(...nested.problems);
  }
  return { projects, problems };
}

/**
 * Reads one `tsconfig.json` and reports what could not be used.
 *
 * `text` is the config's content when the caller already has it; otherwise the
 * file is read here, and a failure to read it comes back as a problem rather
 * than an exception. `appRoot` is only used to make reported paths relative.
 */
export function readTsConfig(
  configPath: string | undefined,
  appRoot: string,
  text?: string,
): TsConfigRead {
  return readConfig(configPath, appRoot, text, new Set());
}

/** `readTsConfig`, with the set of configs already read along the reference walk. */
function readConfig(
  configPath: string | undefined,
  appRoot: string,
  text: string | undefined,
  alreadyRead: Set<string>,
): TsConfigRead {
  const problems: TsProjectProblem[] = [];
  const reportedExtends = new Set<string>();
  if (configPath === undefined) {
    return {
      rawConfig: undefined,
      compilerOptions: UNREADABLE_COMPILER_OPTIONS,
      configPath: undefined,
      referencedProjects: [],
      problems,
    };
  }
  alreadyRead.add(configPath);
  const configDir = dirname(configPath);
  let raw: string;
  try {
    raw = text ?? readFileSync(configPath, "utf8");
  } catch (error) {
    // Nothing else is claimed about a config that could not be read: handing
    // an empty string to the JSON parser would add a "malformed" problem for
    // text the app never wrote, and the two would be one fault reported twice.
    return {
      rawConfig: undefined,
      compilerOptions: UNREADABLE_COMPILER_OPTIONS,
      configPath,
      referencedProjects: [],
      problems: [
        problem(
          "tsconfig-unreadable",
          toAppPath(appRoot, configPath),
          `could not be read (${error instanceof Error ? error.message : String(error)}), so the app's compiler options and import shortcuts are unknown — fix the permissions so Flama can read it`,
        ),
      ],
    };
  }

  const read = ts.readConfigFile(configPath, () => raw);
  const config: unknown = read.config;
  const rawConfig = isRecord(config) ? config : undefined;
  if (read.error !== undefined) {
    problems.push(
      problem(
        "tsconfig-malformed",
        toAppPath(appRoot, configPath),
        `is not valid JSON: ${ts.flattenDiagnosticMessageText(read.error.messageText, " ")}; a tsconfig.json may hold comments and trailing commas and nothing else a plain parser refuses — fix it, because the app's project cannot be read until then`,
        read.error.start === undefined ? undefined : lineOfPosition(raw, read.error.start),
      ),
    );
  }

  const references = readReferences(configPath, appRoot, rawConfig, alreadyRead);
  problems.push(...references.problems);

  for (const target of extendsTargets(rawConfig)) {
    // A package name (`@tsconfig/node22/tsconfig.json`) is resolved out of
    // `node_modules`, which this loader never searches: nothing to check here.
    if (!isPathLike(target)) continue;
    const resolved = resolve(configDir, target);
    if (existsSync(resolved)) continue;
    reportedExtends.add(resolved);
    problems.push(
      problem(
        "extends-unresolved",
        toAppPath(appRoot, resolved),
        `does not exist, though \`extends\` names \`${target}\` — create it or point \`extends\` at a config that exists; until then the inherited compiler options and \`paths\` are unknown`,
      ),
    );
  }

  const host = createConfigHost(configDir);
  const parsed = ts.parseJsonConfigFileContent(
    rawConfig ?? {},
    host,
    configDir,
    undefined,
    configPath,
  );
  const compilerOptions = toCompilerOptions(parsed, configDir);
  const extendsAsWritten = extendsTargets(rawConfig);
  for (const diagnostic of parsed.errors) {
    if (IGNORED_DIAGNOSTIC_CODES.has(diagnostic.code)) continue;
    const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, " ");
    if (EXTENDS_ERROR_CODES.has(diagnostic.code)) {
      // TypeScript reports the same missing `extends` again here, with a message
      // that quotes an absolute path; the check above already named the target
      // and the file to create, so a second line would be one fault twice.
      if (everyExtendsTargetReported(extendsAsWritten, configDir, reportedExtends)) continue;
      // The target that exists but that TypeScript refuses to read — an
      // unreadable file or a directory — reaches here: the diagnostic carries no
      // `file`, so the quoted path in its message is the only name of the fault.
      const quoted = quotedPath(message);
      const reported =
        quoted === undefined
          ? toAppPath(appRoot, diagnostic.file?.fileName ?? configPath)
          : toAppPath(appRoot, resolve(configDir, quoted));
      problems.push(
        problem(
          "extends-unresolved",
          reported,
          `cannot be read: ${message}. Its \`extends\` names ${extendsAsWritten.length === 0 ? "something" : extendsAsWritten.map((entry) => `\`${entry}\``).join(", ")}; create the file or point \`extends\` at a config that exists — until then the inherited compiler options and \`paths\` are unknown`,
        ),
      );
    } else {
      problems.push(
        problem(
          "tsconfig-malformed",
          toAppPath(appRoot, diagnostic.file?.fileName ?? configPath),
          `has a setting TypeScript refuses: ${message} (TS${String(diagnostic.code)}); fix it, because the app's project cannot be read until then`,
        ),
      );
    }
  }
  return {
    rawConfig,
    compilerOptions,
    configPath,
    referencedProjects: references.projects,
    problems,
  };
}
