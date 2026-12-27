/**
 * `core/text-diff.ts` — the unified diff `flama init` shows before it writes.
 *
 * `init` shows the changes first and asks before it overwrites anything, so it
 * needs a diff. This is the smallest one that is honest about a file: line
 * based, with three lines of context, produced by a standard LCS so the hunks
 * are the minimal edit rather than "delete everything, add everything".
 *
 * It is a display helper. Nothing here decides anything: the plan in
 * `core/init-plan.ts` holds the decisions, and this only renders them.
 */

/** Lines of unchanged context kept around each hunk. */
const CONTEXT_LINES = 3;

/** One line of a unified diff. */
export interface DiffLine {
  readonly kind: "context" | "add" | "remove";
  readonly text: string;
}

/** A hunk: a run of changed lines with its context. */
export interface DiffHunk {
  /** 1-based first line of the hunk in the old file. */
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  readonly lines: readonly DiffLine[];
}

/** Splits text into lines without keeping the line terminators. */
function toLines(text: string): string[] {
  if (text.length === 0) {
    return [];
  }
  const lines = text.split("\n");
  // "a\n" is one line, not one line and an empty one. GNU diff counts it that
  // way, and so does every editor that writes the file back unchanged.
  if (lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

/**
 * The longest common subsequence table of two line lists.
 *
 * O(n·m) on purpose: the files this diffs are a workflow, a policy and a
 * `package.json`, and a diff that runs a second of time on those is fine. A
 * repository-scale diff is not what this is for.
 */
function lcsTable(oldLines: readonly string[], newLines: readonly string[]): number[][] {
  const table: number[][] = Array.from({ length: oldLines.length + 1 }, () =>
    new Array<number>(newLines.length + 1).fill(0),
  );
  for (let i = oldLines.length - 1; i >= 0; i -= 1) {
    for (let j = newLines.length - 1; j >= 0; j -= 1) {
      table[i]![j] =
        oldLines[i] === newLines[j]
          ? (table[i + 1]![j + 1] ?? 0) + 1
          : Math.max(table[i + 1]![j] ?? 0, table[i]![j + 1] ?? 0);
    }
  }
  return table;
}

/** Walks the LCS table and returns the edit as a flat list of lines. */
function editScript(
  oldLines: readonly string[],
  newLines: readonly string[],
  table: readonly (readonly number[])[],
): DiffLine[] {
  const result: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < oldLines.length && j < newLines.length) {
    if (oldLines[i] === newLines[j]) {
      result.push({ kind: "context", text: oldLines[i]! });
      i += 1;
      j += 1;
    } else if ((table[i + 1]?.[j] ?? 0) >= (table[i]?.[j + 1] ?? 0)) {
      result.push({ kind: "remove", text: oldLines[i]! });
      i += 1;
    } else {
      result.push({ kind: "add", text: newLines[j]! });
      j += 1;
    }
  }
  while (i < oldLines.length) {
    result.push({ kind: "remove", text: oldLines[i]! });
    i += 1;
  }
  while (j < newLines.length) {
    result.push({ kind: "add", text: newLines[j]! });
    j += 1;
  }
  return result;
}

/** 1-based line of `index` in the old file (added lines do not exist there). */
function oldPosition(lines: readonly DiffLine[], index: number): number {
  return lines.slice(0, index).filter((line) => line.kind !== "add").length + 1;
}

/** 1-based line of `index` in the new file (removed lines do not exist there). */
function newPosition(lines: readonly DiffLine[], index: number): number {
  return lines.slice(0, index).filter((line) => line.kind !== "remove").length + 1;
}

/** Groups an edit script into hunks, each with `CONTEXT_LINES` of context. */
function groupHunks(lines: readonly DiffLine[]): DiffHunk[] {
  const changed = lines
    .map((line, index) => ({ line, index }))
    .filter((entry) => entry.line.kind !== "context")
    .map((entry) => entry.index);
  if (changed.length === 0) {
    return [];
  }

  const ranges: Array<[number, number]> = [];
  let start = Math.max(0, changed[0]! - CONTEXT_LINES);
  let end = Math.min(lines.length - 1, changed[0]! + CONTEXT_LINES);
  for (const index of changed.slice(1)) {
    if (index - CONTEXT_LINES <= end + 1) {
      // The next change is close enough to be one hunk.
      end = Math.min(lines.length - 1, index + CONTEXT_LINES);
    } else {
      ranges.push([start, end]);
      start = Math.max(0, index - CONTEXT_LINES);
      end = Math.min(lines.length - 1, index + CONTEXT_LINES);
    }
  }
  ranges.push([start, end]);

  const hunks: DiffHunk[] = [];
  for (const [from, to] of ranges) {
    const hunkLines = lines.slice(from, to + 1);
    const removed = hunkLines.filter((line) => line.kind !== "add").length;
    const added = hunkLines.filter((line) => line.kind !== "remove").length;
    hunks.push({
      oldStart: oldPosition(lines, from),
      oldLines: removed,
      newStart: newPosition(lines, from),
      newLines: added,
      lines: hunkLines,
    });
  }
  return hunks;
}

/**
 * The hunks of a unified diff of `oldText` against `newText`.
 *
 * Returns an empty list when the two are the same, which is how the caller
 * tells "nothing to write" from "wrote nothing".
 */
export function unifiedDiff(oldText: string, newText: string): DiffHunk[] {
  const oldLines = toLines(oldText);
  const newLines = toLines(newText);
  if (oldLines.join("\n") === newLines.join("\n")) {
    return [];
  }
  return groupHunks(editScript(oldLines, newLines, lcsTable(oldLines, newLines)));
}

/**
 * Formats one side of a hunk header the way `diff -u` does.
 *
 * A single line is written without a count, and an empty range counts from one
 * line less, so `@@ -0,0 +1 @@` means "a file that does not exist yet".
 */
function headerSide(marker: "-" | "+", start: number, count: number): string {
  if (count === 0) {
    return `${marker}${start - 1},0`;
  }
  return count === 1 ? `${marker}${start}` : `${marker}${start},${count}`;
}

/**
 * Renders a diff the way `diff -u` does, so it is familiar and pasteable.
 *
 * An empty string when there is nothing to show: the caller prints nothing
 * rather than an empty pair of headers.
 */
export function renderUnifiedDiff(
  oldText: string,
  newText: string,
  oldLabel: string,
  newLabel: string,
): string {
  const hunks = unifiedDiff(oldText, newText);
  if (hunks.length === 0) {
    return "";
  }
  const header = [
    `--- ${oldLabel}`,
    `+++ ${newLabel}`,
    ...hunks.map(
      (hunk) =>
        `@@ ${headerSide("-", hunk.oldStart, hunk.oldLines)} ${headerSide(
          "+",
          hunk.newStart,
          hunk.newLines,
        )} @@`,
    ),
  ];
  const body = hunks.flatMap((hunk) =>
    hunk.lines.map(
      (line) => `${line.kind === "add" ? "+" : line.kind === "remove" ? "-" : " "}${line.text}`,
    ),
  );
  return [...header, ...body].join("\n");
}
