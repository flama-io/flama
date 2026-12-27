/**
 * Which units of a dependency a version changed.
 *
 * Coverage is asked about *changed* code: an unchanged function that the tests
 * never touch is not this pull request's business. This module pairs the units
 * of the base version with those of the version under test and reports the ones
 * that differ.
 *
 * Pairing is by identity, not by line number, because a line number moves the
 * moment anything is inserted above it:
 *
 * - a function is identified by its name and its place among the functions of
 *   the same name in the same file, and counts as changed when its source text
 *   changed;
 * - a top-level statement is identified by its source text, so inserting one
 *   statement does not mark every statement below it as changed. A *modified*
 *   statement therefore reads as one removed unit and one added unit, each
 *   judged against the version that held it.
 *
 * Formatting alone is not a change: text is compared whitespace-insensitively.
 *
 * A file the scanner could not parse holds no units, so nothing inside it can
 * reach a change list. {@link changedUnparsedFiles} covers that hole: a change
 * confined to such a file is reported as unreadable, never as "no changed code".
 */

import type { CodeUnit } from "../types.js";
import { normalizedText, type ScannedPackage, type ScannedFile } from "./coverage-source.js";

/** What a version did to one unit. */
export type UnitChange = "added" | "removed" | "modified";

/**
 * A changed file the scanner could not parse.
 *
 * The scanner yields no units for such a file, so nothing inside it can be
 * matched to the coverage V8 recorded. That is a hole, not a clean bill: a
 * change confined to an unparseable file would otherwise look like "no changed
 * code at all" and pass. The caller reports it as unknown.
 */
export interface UnparsedFile {
  /** Package-relative path. */
  readonly file: string;
  readonly change: UnitChange;
  /** What the scanner said, so the reader can see why nothing was measured. */
  readonly error: string;
}

/** One changed unit, with the location a reader would open. */
export interface ChangedUnit {
  readonly kind: "function" | "top-level";
  readonly name: string | undefined;
  /** Package-relative path. */
  readonly file: string;
  readonly change: UnitChange;
  /** Line in the version that holds the unit: the new one, or the old for `removed`. */
  readonly line: number;
  /** The unit itself, so the caller can ask coverage about its offsets. */
  readonly unit: CodeUnit;
}

function keyOf(unit: CodeUnit, seen: Map<string, number>): string {
  const base =
    unit.kind === "function" ? `${unit.name ?? "<anonymous>"}` : `top:${normalizedText(unit.text)}`;
  const occurrence = seen.get(base) ?? 0;
  seen.set(base, occurrence + 1);
  return `${base}#${occurrence}`;
}

function index(units: readonly CodeUnit[]): Map<string, CodeUnit> {
  const seen = new Map<string, number>();
  const indexed = new Map<string, CodeUnit>();
  for (const unit of units) {
    const key = keyOf(unit, seen);
    if (!indexed.has(key)) indexed.set(key, unit);
  }
  return indexed;
}

function fileUnits(files: readonly ScannedFile[]): Map<string, ScannedFile> {
  return new Map(files.map((file) => [file.file, file]));
}

/**
 * Pair the base package with the current one and return the changed units,
 * ordered by file and then by position.
 *
 * A missing base means the whole package is new, so every unit of the current
 * version is reported as added; that is what it is.
 */
export function changedUnits(
  base: ScannedPackage | undefined,
  current: ScannedPackage,
): readonly ChangedUnit[] {
  const baseFiles = base === undefined ? new Map<string, ScannedFile>() : fileUnits(base.files);
  const currentFiles = fileUnits(current.files);
  const paths = [...new Set([...baseFiles.keys(), ...currentFiles.keys()])].sort();
  const changes: ChangedUnit[] = [];

  for (const path of paths) {
    const before = baseFiles.get(path);
    const after = currentFiles.get(path);
    const beforeUnits = index(before?.units ?? []);
    const afterUnits = index(after?.units ?? []);

    for (const [key, unit] of afterUnits) {
      const previous = beforeUnits.get(key);
      if (previous === undefined) {
        changes.push({
          kind: unit.kind,
          name: unit.name,
          file: path,
          change: "added",
          line: unit.startLine,
          unit,
        });
      } else if (normalizedText(previous.text) !== normalizedText(unit.text)) {
        changes.push({
          kind: unit.kind,
          name: unit.name,
          file: path,
          change: "modified",
          line: unit.startLine,
          unit,
        });
      }
    }
    if (before === undefined) continue;
    for (const [key, unit] of beforeUnits) {
      if (afterUnits.has(key)) continue;
      changes.push({
        kind: unit.kind,
        name: unit.name,
        file: path,
        change: "removed",
        line: unit.startLine,
        unit,
      });
    }
  }

  return changes.sort(
    (left, right) =>
      left.file.localeCompare(right.file) ||
      left.unit.startOffset - right.unit.startOffset ||
      left.change.localeCompare(right.change),
  );
}

/**
 * The changed files the scanner could not parse, in path order.
 *
 * A file that is unparseable in both versions with the same text is not
 * reported: nothing changed in it, so the coverage check has nothing to say.
 * Removed files count too, on the same footing as removed units: code that
 * cannot be read cannot be shown to have run.
 */
export function changedUnparsedFiles(
  base: ScannedPackage | undefined,
  current: ScannedPackage,
): readonly UnparsedFile[] {
  const before = new Map((base?.files ?? []).map((file) => [file.file, file]));
  const found: UnparsedFile[] = [];

  for (const file of current.files) {
    const error = file.parseError;
    if (error === undefined) continue;
    const previous = before.get(file.file);
    if (previous === undefined) {
      found.push({ file: file.file, change: "added", error });
    } else if (normalizedText(previous.text) !== normalizedText(file.text)) {
      found.push({ file: file.file, change: "modified", error });
    }
    before.delete(file.file);
  }

  for (const [file, previous] of before) {
    const error = previous.parseError;
    if (error !== undefined) found.push({ file, change: "removed", error });
  }

  return found.sort((left, right) => left.file.localeCompare(right.file));
}
