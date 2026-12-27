/**
 * The code a dependency ships, as units coverage can be asked about.
 *
 * Coverage is only meaningful against a question like "did the tests run
 * `parseOptions`?". Answering that needs two things: a list of the *units* of
 * a file — every function, plus the top-level code — and a way to tell which of
 * those units a version changed. This module produces the first;
 * `coverage-diff.ts` produces the second.
 *
 * Two limits are baked in and reported rather than hidden:
 *
 * - a **top-level unit** is one top-level statement, not one statement inside
 *   it. V8 reports whether a module's top level ran; it does not report which
 *   line of it ran, so a `console.log` next to a changed `if` is covered by the
 *   same fact. A changed top-level statement is therefore reported as run when
 *   the module loaded, which is a coarser claim than a function unit gets — and
 *   it is still the honest one, where reporting it as unrun would be wrong.
 * - a file with a **parse error** yields no units at all, and the caller reports
 *   the whole file as unknown rather than as covered.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { Diagnostic } from "ts-morph";

import {
  ArrowFunction,
  BinaryExpression,
  ClassDeclaration,
  ClassStaticBlockDeclaration,
  FunctionDeclaration,
  FunctionExpression,
  GetAccessorDeclaration,
  MethodDeclaration,
  DiagnosticMessageChain,
  Project,
  SetAccessorDeclaration,
  SourceFile,
  VariableDeclaration,
} from "ts-morph";

import type { CodeUnit } from "../types.js";

/** JavaScript files a published package ships. */
export const CODE_EXTENSIONS = [".js", ".mjs", ".cjs"];

/** Files below a directory that never hold a package's own code. */
const SKIP_DIRECTORIES = ["node_modules", ".git"];

/** Files ts-morph must not try to parse as part of the scan. */
const SKIP_FILE_SUFFIXES = [".d.ts", ".map", ".json"];

/**
 * TypeScript diagnostic codes that mean "this is not parseable JavaScript".
 *
 * The range covers the syntax errors (1xxx) rather than type errors: a type
 * error says nothing about whether V8 will run the file, a syntax error says it
 * will not.
 */
const SYNTAX_ERROR_FIRST = 1000;
const SYNTAX_ERROR_LAST = 1999;

/** Depth limit for the reachability walk, so a cycle cannot hang the check. */
export const MAX_IMPORT_DEPTH = 32;

/** One file of a package: where its units are, and how long the source is. */
export interface ScannedFile {
  /** Package-relative path, with `/` separators. */
  readonly file: string;
  readonly absolutePath: string;
  readonly text: string;
  readonly units: readonly CodeUnit[];
  /** Why the file has no units, when it has none to report. */
  readonly parseError?: string;
}

/** Everything the scanner found in one package directory. */
export interface ScannedPackage {
  readonly root: string;
  readonly files: readonly ScannedFile[];
}

function isCodeFile(name: string): boolean {
  if (SKIP_FILE_SUFFIXES.some((suffix) => name.endsWith(suffix))) return false;
  return CODE_EXTENSIONS.some((extension) => name.endsWith(extension));
}

function listCodeFiles(root: string): string[] {
  const found: string[] = [];
  const walk = (directory: string): void => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRECTORIES.includes(entry.name)) continue;
        walk(path);
      } else if (entry.isFile() && isCodeFile(entry.name)) {
        found.push(path);
      }
    }
  };
  walk(root);
  return found.sort();
}

/** `src/util.js` style path, so the report reads the same on every platform. */
export function toPackagePath(root: string, absolutePath: string): string {
  return relative(root, absolutePath).split(sep).join("/");
}

/**
 * The name a declaration goes by, for reports and for matching versions.
 *
 * A computed member name (`obj["key"]`) has no identifier; the literal it is
 * written as is more useful than nothing.
 */
function unitName(
  node:
    | MethodDeclaration
    | FunctionDeclaration
    | ClassDeclaration
    | VariableDeclaration
    | GetAccessorDeclaration
    | SetAccessorDeclaration,
): string | undefined {
  const name = node.getName();
  if (typeof name === "string" && name.length > 0) return name;
  const nameNode = node.getNameNode();
  const literal = nameNode?.getText();
  if (typeof literal === "string" && literal.length > 0) return literal.replace(/^["']|["']$/g, "");
  return undefined;
}

/**
 * Whitespace-collapsed source of a unit, used to decide whether two versions of
 * the same unit differ. Formatting alone is not a change.
 */
export function normalizedText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Extract the units of one parsed file.
 *
 * Functions are reported with the range of their whole declaration, so the
 * offsets line up with what V8 records for the same function. Everything else at
 * the top level becomes one unit per statement.
 */
export function extractUnits(source: SourceFile): CodeUnit[] {
  const text = source.getFullText();
  const units: CodeUnit[] = [];
  const taken = new Set<{ pos: number; end: number }>();

  const isFunctionLike = (node: unknown): boolean =>
    node instanceof FunctionExpression ||
    node instanceof ArrowFunction ||
    node instanceof ClassStaticBlockDeclaration;

  const addFunction = (start: number, end: number, name: string | undefined): void => {
    if (end <= start || end > text.length) return;
    taken.add({ pos: start, end });
    units.push({
      kind: "function",
      name,
      startOffset: start,
      endOffset: end,
      startLine: source.getLineAndColumnAtPos(start).line,
      endLine: source.getLineAndColumnAtPos(Math.max(start, end - 1)).line,
      text: text.slice(start, end),
    });
  };

  // Functions first, so the top-level pass can skip what they already cover.
  source.forEachDescendant((node) => {
    if (node instanceof FunctionDeclaration) {
      addFunction(node.getStart(), node.getEnd(), unitName(node));
      return;
    }
    if (node instanceof ClassDeclaration) {
      // A class is a function of its own, so its body is not top-level code.
      addFunction(node.getStart(), node.getEnd(), unitName(node));
      return;
    }
    if (
      node instanceof MethodDeclaration ||
      node instanceof GetAccessorDeclaration ||
      node instanceof SetAccessorDeclaration
    ) {
      addFunction(node.getStart(), node.getEnd(), unitName(node));
      return;
    }
    if (node instanceof VariableDeclaration) {
      const initializer = node.getInitializer();
      if (initializer === undefined || !isFunctionLike(initializer)) return;
      addFunction(initializer.getStart(), initializer.getEnd(), unitName(node));
      return;
    }
    // `module.exports = function ...`, `exports.foo = () => ...`
    if (node instanceof BinaryExpression) {
      const right = node.getRight();
      if (isFunctionLike(right)) addFunction(node.getStart(), node.getEnd(), undefined);
    }
  });

  // Top-level code: every top-level statement that is not inside a reported
  // function range. A function declaration's own statement is not repeated.
  for (const statement of source.getStatements()) {
    const start = statement.getStart();
    const end = statement.getEnd();
    if (end <= start) continue;
    const insideFunction = [...taken].some((range) => start >= range.pos && end <= range.end);
    if (insideFunction) continue;
    units.push({
      kind: "top-level",
      name: undefined,
      startOffset: start,
      endOffset: end,
      startLine: source.getLineAndColumnAtPos(start).line,
      endLine: source.getLineAndColumnAtPos(Math.max(start, end - 1)).line,
      text: text.slice(start, end),
    });
  }

  return units.sort((left, right) => left.startOffset - right.startOffset);
}

/** A diagnostic as one line of text, however TypeScript chose to nest it. */
function describeDiagnostic(diagnostic: Diagnostic): string {
  const parts: string[] = [];
  const walk = (chain: DiagnosticMessageChain | string): void => {
    if (typeof chain === "string") {
      parts.push(chain);
      return;
    }
    parts.push(chain.getMessageText());
    for (const next of chain.getNext() ?? []) walk(next);
  };
  walk(diagnostic.getMessageText());
  return parts.join(" ");
}

/** Scan every JavaScript file in a package directory. */
export function scanPackage(root: string): ScannedPackage {
  const project = new Project({ useInMemoryFileSystem: true, skipAddingFilesFromTsConfig: true });
  const files: ScannedFile[] = [];

  for (const absolutePath of listCodeFiles(root)) {
    let text;
    try {
      text = readFileSync(absolutePath, "utf8");
    } catch {
      continue;
    }
    const file = toPackagePath(root, absolutePath);
    try {
      const source = project.createSourceFile(file, text, { overwrite: true });
      // Syntactic diagnostics only. Asking for the pre-emit ones runs the type
      // checker too, which crashes inside TypeScript for a plain JavaScript
      // function declaration in an in-memory project, and says nothing here.
      const syntaxError = project
        .getProgram()
        .getSyntacticDiagnostics(source)
        .find(
          (diagnostic) =>
            diagnostic.getCode() >= SYNTAX_ERROR_FIRST && diagnostic.getCode() <= SYNTAX_ERROR_LAST,
        );
      if (syntaxError !== undefined) {
        // Nothing V8 ran here can be matched to units we did not trust, so the
        // file contributes no units and the caller reports it as not measured.
        files.push({
          file,
          absolutePath,
          text,
          units: [],
          parseError: describeDiagnostic(syntaxError),
        });
        continue;
      }
      files.push({ file, absolutePath, text, units: extractUnits(source) });
    } catch (error) {
      files.push({
        file,
        absolutePath,
        text,
        units: [],
        parseError: error instanceof Error ? error.message : "the file could not be parsed",
      });
    }
  }

  return { root, files };
}

/**
 * Package files reachable from its entry points, or `undefined` when the entry
 * points could not be determined.
 *
 * `undefined` is not "nothing is reachable": the caller treats every changed
 * file as reachable, because guessing a small entry set and then calling
 * unreachable code safe is the one mistake this check must not make.
 */
export function reachableFiles(scanned: ScannedPackage): readonly string[] | undefined {
  // Without code there may be no package on disk at all, and nothing to read.
  if (scanned.files.length === 0) return undefined;
  const manifestPath = join(scanned.root, "package.json");
  if (!existsSync(manifestPath)) return undefined;

  let manifest: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    manifest = parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }

  const known = new Set(scanned.files.map((file) => file.file));
  const entries = entryPointTargets(manifest)
    .map((target) => toPackagePath(scanned.root, resolveCandidate(scanned.root, target)))
    .filter((target) => known.has(target));
  if (entries.length === 0) return undefined;

  const seen = new Set<string>();
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.shift();
    if (file === undefined || seen.has(file)) continue;
    seen.add(file);
    if (seen.size + queue.length > MAX_IMPORT_DEPTH * 64) break;
    const entry = scanned.files.find((candidate) => candidate.file === file);
    if (entry === undefined) continue;
    for (const specifier of importSpecifiers(entry.text)) {
      const resolved = resolveRelative(scanned.root, file, specifier);
      if (resolved !== undefined && known.has(resolved) && !seen.has(resolved))
        queue.push(resolved);
    }
  }
  return [...seen].sort();
}

function entryPointTargets(manifest: Record<string, unknown>): string[] {
  const targets: string[] = [];
  for (const field of ["main", "module"]) {
    const value = manifest[field];
    if (typeof value === "string") targets.push(value);
  }
  const collect = (node: unknown): void => {
    if (typeof node === "string") {
      targets.push(node);
      return;
    }
    if (node === null || typeof node !== "object") return;
    for (const value of Object.values(node as Record<string, unknown>)) collect(value);
  };
  if (manifest["exports"] !== undefined) collect(manifest["exports"]);
  return targets;
}

function resolveCandidate(root: string, target: string): string {
  return resolve(root, target.replace(/^\.\//, ""));
}

/**
 * Where a file can name another module.
 *
 * Several small patterns rather than one clever one: a single pattern with an
 * optional "from" clause backtracks across the whole file, so an `import
 * './a.js';` with no clause swallows everything up to the next `from` and the
 * wrong specifier is read.
 */
const SPECIFIER_PATTERNS: readonly RegExp[] = [
  /\bfrom\s*["']([^"']+)["']/g,
  /\bimport\s*["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']/g,
  /\brequire\s*(?:\.\w+\s*)?\(\s*["']([^"']+)["']/g,
];

/**
 * The relative specifiers a file mentions, in the order it mentions them.
 *
 * Only relative ones: a bare specifier is another package, and this check does
 * not compare a dependency against its own dependencies. Deliberately textual,
 * because it decides which *files* are reachable rather than what ran.
 */
export function importSpecifiers(text: string): string[] {
  const specifiers: string[] = [];
  for (const pattern of SPECIFIER_PATTERNS) {
    pattern.lastIndex = 0;
    let match = pattern.exec(text);
    while (match !== null) {
      const specifier = match[1];
      if (typeof specifier === "string" && specifier.startsWith(".")) specifiers.push(specifier);
      match = pattern.exec(text);
    }
  }
  return specifiers;
}

/**
 * Resolve a relative specifier to a package-relative file, following the ways
 * Node and bundlers agree to be lenient about extensions and directories.
 */
export function resolveRelative(
  root: string,
  fromFile: string,
  specifier: string,
): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const base = resolve(root, dirname(fromFile), specifier);
  const candidates = [base];
  for (const extension of [".mjs", ".cjs", ".js", ".json"]) candidates.push(base + extension);
  for (const extension of CODE_EXTENSIONS) candidates.push(join(base, `index${extension}`));
  for (const candidate of candidates) {
    const relativePath = toPackagePath(root, candidate);
    if (relativePath.startsWith("..")) return undefined;
    if (existsSync(candidate) && statSync(candidate).isFile()) return relativePath;
  }
  return undefined;
}
