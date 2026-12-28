/**
 * V8 coverage, as recorded by `NODE_V8_COVERAGE`.
 *
 * Running the tests with `NODE_V8_COVERAGE=<dir>` makes Node write one JSON
 * dump per process — including the child processes a test framework spawns,
 * which is where a dependency's code usually runs — into that directory. Each
 * dump lists scripts by URL, and each script by ranges with the number of times
 * they executed. A range with a count above zero ran.
 *
 * Offsets are UTF-16 code units, which is what the scanner reports too — not
 * bytes. A file with anything non-ASCII in it is longer in bytes than in code
 * units, so mixing the two would make it never match its own length and read as
 * unmapped forever.
 *
 * This module turns those dumps into a lookup that answers one question: did a
 * given range of a given package file execute? It refuses to answer when the
 * offsets cannot be trusted, because a wrong "it ran" is worse than "unknown":
 *
 * - the source that ran is not the source we read (a transpiled, bundled, or
 *   minified build): the recorded script length does not match the file, so the
 *   offsets do not describe our lines;
 * - the file is not in the coverage at all: nothing ran that we can point at.
 *
 * One thing about the shape of the data is worth knowing before reading this
 * file: V8 records a module's top level as a single range spanning the whole
 * source, with the empty function name. That range is answered with a count, so
 * it *does* say whether the module's top level executed — but only at module
 * granularity. It is therefore the evidence for a top-level unit and nothing
 * more: used to answer "did this function run" it would mark every unit of every
 * loaded file as run, so functions ignore it.
 *
 * Both cases above are *unmapped*, and unmapped counts as uncovered.
 */

import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

import type { CodeUnit } from "../types.js";

/** One recorded range with the number of times it executed. */
export interface CoverageRange {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly count: number;
}

/** Everything recorded about one executed file. */
export interface ScriptRecord {
  /** Length of the source V8 executed, from its top-level range. */
  readonly length: number | undefined;
  readonly ranges: readonly CoverageRange[];
  /**
   * How many times the module's top level ran, or `undefined` when no dump
   * recorded a top-level range for this file.
   *
   * V8 reports a module's top level as one range over the whole source, so this
   * says whether the top level ran at all — not which statement of it ran.
   */
  readonly topLevelCount: number | undefined;
}

/** Merged contents of a coverage directory. */
export interface CoverageIndex {
  /** Package-relative path (`dist/index.js`) to what was recorded. */
  readonly scripts: ReadonlyMap<string, ScriptRecord>;
  /** Dumps that were present but could not be understood. */
  readonly unreadable: number;
  /** Dumps that were read, so a caller can tell "none" from "not written". */
  readonly readable: number;
}

/** Whether a unit ran, and why if that cannot be settled. */
export type UnitState = "run" | "not-run" | "unknown";

export interface UnitCoverage {
  readonly state: UnitState;
  /** Only for `unknown`: what could not be settled. */
  readonly why?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRanges(value: unknown): CoverageRange[] {
  if (!Array.isArray(value)) return [];
  const ranges: CoverageRange[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const { startOffset, endOffset, count } = entry;
    if (
      typeof startOffset !== "number" ||
      typeof endOffset !== "number" ||
      typeof count !== "number"
    )
      continue;
    ranges.push({ startOffset, endOffset, count });
  }
  return ranges;
}

interface ParsedDump {
  readonly url: string;
  readonly ranges: CoverageRange[];
  /**
   * The empty-named function is the module's top level; its range's count is how
   * many times that top level ran.
   */
  readonly topLevel: CoverageRange | undefined;
}

function parseDump(text: string): readonly ParsedDump[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed["result"])) return undefined;
  const dumps: ParsedDump[] = [];
  for (const entry of parsed["result"]) {
    if (!isRecord(entry) || typeof entry["url"] !== "string") continue;
    const functions = Array.isArray(entry["functions"]) ? entry["functions"] : [];
    let topLevel: CoverageRange | undefined;
    const ranges: CoverageRange[] = [];
    for (const fn of functions) {
      if (!isRecord(fn)) continue;
      const fnRanges = readRanges(fn["ranges"]);
      const isTopLevel = typeof fn["functionName"] === "string" && fn["functionName"].length === 0;
      for (const range of fnRanges) {
        // The module's top level is recorded as one range over the whole file.
        // It answers "did this file's top level execute" and nothing finer; it
        // must not decide whether a *function* ran: it covers everything, so
        // counting it would report every unit of every loaded file as run.
        if (isTopLevel && range.startOffset === 0 && topLevel === undefined) {
          topLevel = range;
          continue;
        }
        ranges.push(range);
      }
      if (isTopLevel && topLevel === undefined && fnRanges.length > 0) topLevel = fnRanges[0];
    }
    dumps.push({ url: entry["url"], ranges, topLevel });
  }
  return dumps;
}

function listDumpFiles(directory: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && entry.name.endsWith(".json")) found.push(path);
    }
  };
  walk(directory);
  return found;
}

/**
 * Turn a `file://` URL into a path, or `undefined` when it is not one.
 *
 * Node's own modules (`node:internal/...`) are not files and are skipped: they
 * are not the dependency under review.
 */
function scriptPath(url: string): string | undefined {
  if (!url.startsWith("file://")) return undefined;
  try {
    return fileURLToPath(url);
  } catch {
    return undefined;
  }
}

/**
 * The path of a file relative to the package it belongs to.
 *
 * The run happens in a copy of the application, so the absolute path is not
 * known ahead of time; what is stable is the `node_modules/<package>` segment.
 * A package that is not installed under `node_modules` (a linked workspace,
 * say) is not matched, and its code therefore reads as unmapped.
 */
export function packageRelative(path: string, packageName: string): string | undefined {
  const normalized = path.split(sep).join("/");
  const needle = `/node_modules/${packageName}/`;
  const at = normalized.lastIndexOf(needle);
  if (at < 0) return undefined;
  return normalized.slice(at + needle.length);
}

/**
 * Read a coverage directory and index it by package-relative path.
 *
 * Dumps from every process are merged: a range counts as run when any dump
 * recorded a non-zero count for it.
 *
 * Only files inside `appDir` count. The test command is usually started by npm,
 * which records coverage too and brings its own copies of common packages
 * (`semver`, `chalk`, `debug`): npm running its copy says nothing about the
 * project's tests.
 */
export function indexCoverage(
  directory: string,
  packageName: string,
  appDir: string,
): CoverageIndex {
  const roots = [appDir, realPath(appDir)].map((root) => root + sep);
  const scripts = new Map<string, ScriptRecord>();
  let unreadable = 0;
  let readable = 0;

  for (const file of listDumpFiles(directory)) {
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      unreadable += 1;
      continue;
    }
    const dumps = parseDump(text);
    if (dumps === undefined) {
      unreadable += 1;
      continue;
    }
    readable += 1;
    for (const dump of dumps) {
      const path = scriptPath(dump.url);
      if (path === undefined || !roots.some((root) => path.startsWith(root))) continue;
      const relativePath = packageRelative(path, packageName);
      if (relativePath === undefined) continue;
      const existing = scripts.get(relativePath);
      const length =
        dump.topLevel === undefined
          ? undefined
          : Math.max(dump.topLevel.endOffset - dump.topLevel.startOffset, 0);
      if (existing === undefined) {
        scripts.set(relativePath, {
          length,
          ranges: [...dump.ranges],
          topLevelCount: dump.topLevel?.count,
        });
        continue;
      }
      const ranges = [...existing.ranges, ...dump.ranges];
      scripts.set(relativePath, {
        length: existing.length ?? length,
        ranges,
        // A top level that ran in one process ran, however many did not.
        topLevelCount: maxCount(existing.topLevelCount, dump.topLevel?.count),
      });
    }
  }

  return { scripts, unreadable, readable };
}

/** The path without symbolic links, which is how Node names a loaded file. */
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** The larger of two counts, where either may be "never recorded". */
function maxCount(left: number | undefined, right: number | undefined): number | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return Math.max(left, right);
}

function overlaps(unit: CodeUnit, range: CoverageRange): boolean {
  return range.startOffset < unit.endOffset && unit.startOffset < range.endOffset;
}

/**
 * Did this unit run?
 *
 * A function unit runs when a recorded range overlaps its own offsets and
 * executed at least once. A top-level unit is answered from the module's top
 * level range, because that is the only thing V8 records for it: if the module's
 * top level ran, its top-level code did, and if it did not, none of it did. The
 * two shares the same "not-run" and "unknown" answers, and both are counted with
 * the unrun by the caller.
 */
export function unitCoverage(
  scripts: ReadonlyMap<string, ScriptRecord>,
  file: string,
  fileLength: number,
  unit: CodeUnit,
): UnitCoverage {
  const script = scripts.get(file);
  if (script === undefined) {
    return {
      state: "unknown",
      why: `no coverage was recorded for ${file}: it runs from a build, a bundle, or somewhere outside this package`,
    };
  }
  if (script.length !== undefined && script.length !== fileLength) {
    return {
      state: "unknown",
      why: `the ${file} that ran is not the ${file} that was read (${String(script.length)} characters recorded, ${String(fileLength)} on disk), so its offsets describe different code`,
    };
  }
  if (unit.kind === "top-level") {
    if (script.topLevelCount === undefined) {
      return {
        state: "unknown",
        why: `the coverage records ${file} but not its top level, so whether its top-level code ran cannot be said`,
      };
    }
    return script.topLevelCount > 0 ? { state: "run" } : { state: "not-run" };
  }
  const ran = script.ranges.some((range) => range.count > 0 && overlaps(unit, range));
  return ran ? { state: "run" } : { state: "not-run" };
}
