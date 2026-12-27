/**
 * Where a position in an app's build output actually is in its source.
 *
 * A build-and-test, coverage or build-output report that names an app file has
 * to name the file a person can open. When a test runner or a bundler runs
 * *generated* JavaScript — `lib/index.js` out of `src/index.ts` — the line the
 * report saw belongs to that generated file, and printing it as though it were
 * source sends the reader to the wrong line of a file they did not write.
 *
 * This module is the translation. It answers one question — "where is this
 * position in the TypeScript source?" — and it answers `unknown` rather than
 * approximating:
 *
 * - a TypeScript file needs no translation, and says so;
 * - a JavaScript file that is not build output needs no translation either. It
 *   is the app's own source, and a JavaScript app has no maps to read — treating
 *   its files as generated would change what those apps are told;
 * - a generated file with a usable source map gives the mapped source position;
 * - a generated file with no map, an unreadable one, a map that does not cover
 *   the line, or a map that points outside the run directory gives `unknown`,
 *   because a generated line number dressed up as a source line number is worse
 *   than admitting the position is unknown.
 *
 * A source map is input from whatever built the app, so it is not trusted:
 *
 * - only maps that live **inside the run directory** are read. A
 *   `sourceMappingURL` pointing at `/etc/...`, at a parent directory, or at a
 *   path that resolves out of the run directory is refused without being opened,
 *   so a map cannot be used to read a file the check was never given;
 * - `sourceRoot` and each entry of `sources` go through the same containment
 *   check, because a map is free to name a source anywhere;
 * - the resolved path is checked again after `realpath`, so a symlink inside the
 *   run directory pointing at a file outside it does not smuggle a read through;
 * - both the file and every map have a size cap, and a map over it is `unknown`.
 *
 * Nothing here runs the app, the build, or anything in the map.
 *
 * ## Who asks, and who does not
 *
 * Today exactly one check uses this: `app-usage` on a TypeScript app
 * (`ts-app-usage.ts`), because it is the only check that reports a position it
 * read out of the app's files — the file and line of every use of the package —
 * and a TypeScript app can leave compiled output in its tree next to the sources
 * it was read from.
 *
 * The other three checks that could run a build do not, and for a reason worth
 * writing down rather than re-deriving:
 *
 * - `build-test` (`build-test-classify.ts`) reports what its two commands did —
 *   whether the build and test run passed on both branches, or whether the
 *   failure is a flake. It has no `locations` at all: it never names a line, and
 *   a test failure is reported as the test that failed, which is what the runner
 *   named and what the app's test script names.
 * - `coverage` (`coverage-judge.ts`) attributes a coverage *number* to a package
 *   version and a run. Its answers are about the package, not about a line.
 * - `build-output` (`check-build-output.ts`) compares whole output files by hash,
 *   so it has no positions to translate.
 *
 * So there is one caller, and it is the check that reads positions. Adding a
 * second caller means adding a position to a report, not a new map reader.
 */

import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

/** Largest generated file or source map read, in bytes. */
export const MAX_SOURCE_POSITION_BYTES = 8 * 1024 * 1024;

/** How much of a generated file's tail is searched for a `sourceMappingURL`. */
const SOURCEMAP_COMMENT_WINDOW = 4 * 1024;

/** Largest number of decoded mapping segments kept for one map. */
const MAX_SEGMENTS = 400_000;

/** The TypeScript extensions, where a position is already a source position. */
const TYPESCRIPT_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts"]);

/** Where a position in the app tree ended up. */
export type SourcePosition =
  | {
      readonly status: "resolved";
      /** Path as the caller gave it, or the mapped source path. */
      readonly file: string;
      readonly line: number;
      readonly column?: number;
    }
  /** No usable answer. `reason` says why, and is fit to be reported. */
  | { readonly status: "unknown"; readonly reason: string };

/** One decoded `mappings` segment. */
interface Segment {
  /** Column in the generated file this segment starts at, 0-based. */
  readonly column: number;
  /** Absolute path of the source file, already checked to be inside the root. */
  readonly source: string;
  /** 1-based line in the source file. */
  readonly line: number;
  /** 0-based column in the source file. */
  readonly sourceColumn: number;
}

/** A parsed, validated and already-contained source map. */
interface ParsedMap {
  readonly lines: readonly (readonly Segment[])[];
}

/** Options for {@link createSourcePositionMap}. */
export interface SourcePositionOptions {
  /**
   * The run directory — the app tree the check is reading. No map outside it is
   * ever opened.
   */
  readonly root: string;
  /**
   * The directory holding generated output, e.g. the app's `outDir`. A file in
   * it is generated, so its positions need translating; the same file outside
   * it is the app's own source. `undefined` when the app has no build output
   * directory, which is the case for most JavaScript apps.
   */
  readonly outputDirectory?: string | undefined;
}

/** Translates positions in an app tree to positions in its source. */
export interface SourcePositionMap {
  /**
   * Where `path:line:column` is in the app's source.
   *
   * @param path - Absolute or `root`-relative path inside the run directory.
   * @param line - 1-based line in that file.
   * @param column - 0-based column, when the caller has one.
   */
  locate(path: string, line: number, column?: number): SourcePosition;
  /** True when `path` sits in the build output directory. */
  isGenerated(path: string): boolean;
}

/** Whether `path` is a path inside `directory`, comparing the two lexically. */
function lexicallyInside(directory: string, path: string): boolean {
  const difference = relative(directory, path);
  return difference !== "" && !difference.startsWith("..") && !isAbsolute(difference);
}

/** Whether `path` is a path inside `directory`. */
function inside(directory: string, path: string): boolean {
  return lexicallyInside(directory, path) || path === directory;
}

/**
 * Whether `candidate` is inside `root` once symlinks are resolved too.
 *
 * The lexical check alone lets a symlink inside the run directory point at
 * `/etc/passwd` and have it read as though it were the app's file. A path that
 * does not exist has no symlink to follow, so the lexical answer stands.
 */
function reallyInside(root: string, candidate: string): boolean {
  if (!inside(root, candidate)) return false;
  let realRoot = root;
  try {
    realRoot = realpathSync(root);
  } catch {
    // The run directory itself cannot be resolved; the lexical answer is all there is.
  }
  try {
    const real = realpathSync(candidate);
    return inside(realRoot, real) || real === realRoot;
  } catch {
    return true;
  }
}

/**
 * Whether `path` reads as generated build output.
 *
 * Only the app's own `outDir` counts. Naming `dist`, `build` or `lib` by string
 * would mark a JavaScript app's own `lib/` directory as generated, which is a
 * claim about a directory nobody configured as output.
 */
function generated(outputDirectory: string | undefined, absolutePath: string): boolean {
  return outputDirectory !== undefined && inside(outputDirectory, absolutePath);
}

const VLQ_DIGITS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** The value of one base-64 character, or `undefined`. */
function vlqValue(character: string): number | undefined {
  const index = VLQ_DIGITS.indexOf(character);
  return index === -1 ? undefined : index;
}

/**
 * Decodes one `mappings` segment into its five deltas.
 *
 * `undefined` when a character is not in the alphabet or a value never ends: a
 * map with a broken `mappings` string is not worth guessing at.
 */
function decodeSegment(text: string): number[] | undefined {
  const values: number[] = [];
  let value = 0;
  let shift = 0;
  for (const character of text) {
    const digit = vlqValue(character);
    if (digit === undefined) return undefined;
    value += (digit & 31) << shift;
    if ((digit & 32) === 0) {
      const negative = (value & 1) === 1;
      const magnitude = value >> 1;
      values.push(negative ? -magnitude : magnitude);
      value = 0;
      shift = 0;
    } else {
      shift += 5;
    }
  }
  // A half-written value at the end of the segment means the string is truncated.
  return shift === 0 ? values : undefined;
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

/**
 * The `sourceMappingURL` a generated file declares, if it declares one.
 *
 * Both comment forms are searched for, in the tail of the file where every
 * emitter puts it, and the last one wins: a second one replaces the first.
 */
function declaredMapUrl(text: string): string | undefined {
  const tail = text.slice(Math.max(0, text.length - SOURCEMAP_COMMENT_WINDOW));
  const found = /[#@]\s*sourceMappingURL=([^\s*]+)/g;
  let last: string | undefined;
  for (const match of tail.matchAll(found)) {
    const url = match[1];
    if (url !== undefined && url !== "") last = url;
  }
  return last;
}

/** An inline `data:` map, decoded. */
function inlineMap(url: string): string | undefined {
  const comma = url.indexOf(",");
  if (comma === -1) return undefined;
  const header = url.slice(0, comma);
  const payload = url.slice(comma + 1);
  if (!header.includes(";base64")) {
    try {
      return decodeURIComponent(payload);
    } catch {
      return undefined;
    }
  }
  return Buffer.from(payload, "base64").toString("utf8");
}

/** One `sources` entry, resolved against the map, or `undefined` when unusable. */
function resolveSource(
  mapDirectory: string,
  sourceRoot: string,
  entry: unknown,
): string | undefined {
  if (!isString(entry) || entry === "") return undefined;
  // A `sourceRoot` is a URL prefix in the spec; anything that is not a plain
  // path prefix is not something this reader can stay inside of.
  const root = sourceRoot === "" ? "" : sourceRoot;
  if (root !== "" && /^[a-z][a-z0-9+.-]*:/i.test(root)) return undefined;
  const joined = root === "" ? entry : join(root, entry);
  return isAbsolute(joined) ? resolve(joined) : resolve(mapDirectory, joined);
}

/**
 * Reads and validates the source map for a generated file.
 *
 * @returns The parsed map, or the reason it could not be used.
 */
function readMapFor(
  root: string,
  generatedFile: string,
  text: string,
): { map: ParsedMap } | { reason: string } {
  const url = declaredMapUrl(text);
  if (url !== undefined && url.startsWith("data:")) {
    const decoded = inlineMap(url);
    if (decoded === undefined) {
      return { reason: "its inline source map could not be decoded" };
    }
    return parseMap(root, dirname(generatedFile), decoded, "the source map written into the file");
  }

  const candidates: { path: string; declared: boolean }[] = [];
  if (url !== undefined) {
    if (isAbsolute(url) || /^[a-z][a-z0-9+.-]*:/i.test(url)) {
      return { reason: "its sourceMappingURL points outside the run directory and was not read" };
    }
    candidates.push({ path: resolve(dirname(generatedFile), url), declared: true });
  }
  candidates.push({ path: `${generatedFile}.map`, declared: false });

  const reasons: string[] = [];
  // When the file declared a map, that declaration is the more useful reason to
  // report: it says why the map the file itself asked for could not be used, and
  // the fallback next to it is only a guess.
  let declaredReason: string | undefined;
  for (const candidate of candidates) {
    if (!reallyInside(root, candidate.path)) {
      // Never opened. Saying "unreadable" would be a claim about a file we did
      // not go near, so the reason says where it pointed.
      const reason = candidate.declared
        ? `its sourceMappingURL points outside the run directory (${candidate.path}) and was not read`
        : "no source map was found";
      reasons.push(reason);
      if (candidate.declared) declaredReason ??= reason;
      continue;
    }
    let text2: string;
    try {
      const size = statSync(candidate.path).size;
      if (size > MAX_SOURCE_POSITION_BYTES) {
        reasons.push(`the source map at ${basename(candidate.path)} is larger than Flama reads`);
        continue;
      }
      text2 = readFileSync(candidate.path, "utf8");
    } catch {
      const reason = candidate.declared
        ? "the source map it names could not be read"
        : "no source map was found";
      reasons.push(reason);
      if (candidate.declared) declaredReason ??= reason;
      continue;
    }
    const parsed = parseMap(root, dirname(candidate.path), text2, candidate.path);
    if ("map" in parsed) return parsed;
    const reason = `the source map at ${basename(candidate.path)} ${parsed.reason}`;
    reasons.push(reason);
    if (candidate.declared) declaredReason ??= reason;
  }
  return { reason: declaredReason ?? reasons[reasons.length - 1] ?? "no source map was found" };
}

/** Parses a map document and checks every path in it stays inside the root. */
function parseMap(
  root: string,
  mapDirectory: string,
  text: string,
  label: string,
): { map: ParsedMap } | { reason: string } {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return { reason: `${label} is not valid JSON` };
  }
  if (typeof document !== "object" || document === null || Array.isArray(document)) {
    return { reason: `${label} is not a source map object` };
  }
  const record = document as Record<string, unknown>;
  const mappings = record["mappings"];
  const sources = record["sources"];
  const sourceRoot = record["sourceRoot"];
  if (!isString(mappings) || !Array.isArray(sources)) {
    return { reason: `${label} has no "mappings" or no "sources"` };
  }
  if (sourceRoot !== undefined && !isString(sourceRoot)) {
    return { reason: `${label} has a "sourceRoot" that is not a string` };
  }

  // Every source is resolved up front so a map naming a file outside the run
  // directory is refused as a whole rather than half-trusted per lookup.
  const resolved: string[] = [];
  for (const entry of sources) {
    const target = resolveSource(mapDirectory, sourceRoot ?? "", entry);
    if (target === undefined || !reallyInside(root, target)) {
      return { reason: `${label} names a source outside the run directory, which was not read` };
    }
    resolved.push(target);
  }

  const lines: Segment[][] = [];
  let sourceIndex = 0;
  let sourceLine = 0;
  let sourceColumn = 0;
  let column = 0;
  let count = 0;
  for (const [lineNumber, group] of mappings.split(";").entries()) {
    const segments: Segment[] = [];
    if (group !== "") {
      for (const text2 of group.split(",")) {
        if (text2 === "") continue;
        const fields = decodeSegment(text2);
        if (fields === undefined || fields.length < 4) continue;
        const deltaColumn = fields[0];
        if (deltaColumn === undefined) continue;
        const [, deltaSource = 0, deltaLine = 0, deltaSourceColumn = 0] = fields;
        column += deltaColumn;
        sourceIndex += deltaSource;
        sourceLine += deltaLine;
        sourceColumn += deltaSourceColumn;
        const source = resolved[sourceIndex];
        if (source === undefined || column < 0 || sourceLine < 0 || sourceColumn < 0) continue;
        segments.push({
          column,
          source,
          line: sourceLine + 1,
          sourceColumn,
        });
        count += 1;
        if (count > MAX_SEGMENTS) {
          return { reason: `${label} describes more positions than Flama reads` };
        }
      }
    }
    segments.sort((left, right) => left.column - right.column);
    lines[lineNumber] = segments;
  }
  return { map: { lines } };
}

/**
 * Creates the position translator for one run directory.
 *
 * @param options - The run directory and its build output directory.
 * @returns A translator that never reads a file outside the run directory.
 */
export function createSourcePositionMap(options: SourcePositionOptions): SourcePositionMap {
  const root = resolve(options.root);
  const outputDirectory =
    options.outputDirectory === undefined ? undefined : resolve(options.outputDirectory);
  const cache = new Map<string, { map: ParsedMap } | { reason: string }>();

  function isGenerated(path: string): boolean {
    const absolute = isAbsolute(path) ? path : resolve(root, path);
    return generated(outputDirectory, absolute);
  }

  function locate(path: string, line: number, column: number | undefined): SourcePosition {
    const absolute = isAbsolute(path) ? path : resolve(root, path);
    const dot = absolute.lastIndexOf(".");
    // No dot at all is no extension: `slice(-1)` would hand back the last
    // character of the path and compare it as if it were one.
    const extension = dot === -1 ? "" : absolute.slice(dot);
    // Source needs no translation, and a file the app writes in TypeScript is
    // its source however deep it sits.
    if (TYPESCRIPT_EXTENSIONS.has(extension) || absolute.endsWith(".d.ts")) {
      return { status: "resolved", file: path, line, ...(column === undefined ? {} : { column }) };
    }
    if (!generated(outputDirectory, absolute)) {
      // Not build output: the app's own file, and there is nothing to map back.
      return { status: "resolved", file: path, line, ...(column === undefined ? {} : { column }) };
    }

    let text: string;
    try {
      if (statSync(absolute).size > MAX_SOURCE_POSITION_BYTES) {
        return { status: "unknown", reason: `${path} is larger than Flama reads` };
      }
      text = readFileSync(absolute, "utf8");
    } catch {
      return { status: "unknown", reason: `${path} could not be read` };
    }

    const found = cache.get(absolute) ?? readMapFor(root, absolute, text);
    cache.set(absolute, found);
    if (!("map" in found)) {
      return { status: "unknown", reason: `${path} is generated output and ${found.reason}` };
    }

    const target = found.map.lines[line - 1];
    if (target === undefined || target.length === 0) {
      return { status: "unknown", reason: `${path}:${String(line)} has no source map entry` };
    }
    // The last segment starting at or before the column: that is the mapping the
    // compiler emitted for this position.
    const first = target[0];
    if (first === undefined) {
      return { status: "unknown", reason: `${path}:${String(line)} has no source map entry` };
    }
    let segment = first;
    for (const candidate of target) {
      if (candidate.column > (column ?? 0)) break;
      segment = candidate;
    }
    return {
      status: "resolved",
      file: relative(root, segment.source) || basename(segment.source),
      line: segment.line,
      ...(column === undefined ? {} : { column: segment.sourceColumn }),
    };
  }

  return { locate, isGenerated };
}
