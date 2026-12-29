/** The parts of a file that show how it uses a package. */

/** A file up to this length is shown whole. */
const WHOLE = 16_000;
/** Lines kept on each side of a line that matters. */
const AROUND = 20;
const LONGEST_LINE = 2_000;
const LEFT_OUT = "[... left out ...]";

/** Matches the package's name, or a path into it, as a string. */
export function spelledAsString(name: string): string {
  return `["'\`]${escaped(name)}(?:/[^"'\`\\n]*)?["'\`]`;
}

export function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The whole file, or for a long one the lines around every use of the package
 * and of the names it is bound to. What is left out is marked.
 */
export function excerpt(text: string, name: string): string {
  if (text.length <= WHOLE) return text;
  const bound = boundNames(text, name);
  // Without a name to follow, any line could be a use.
  if (bound.length === 0) return clip(text.split("\n"));
  const uses = new RegExp(
    `${spelledAsString(name)}|(?<![\\w$])(?:${bound.map(escaped).join("|")})(?![\\w$])`,
  );
  const lines = text.split("\n");
  const keep = new Set<number>();
  lines.forEach((line, at) => {
    if (!uses.test(line)) return;
    for (let near = at - AROUND; near <= at + AROUND; near++) keep.add(near);
  });
  const shown: string[] = [];
  lines.forEach((line, at) => {
    if (keep.has(at)) shown.push(line);
    else if (shown.at(-1) !== LEFT_OUT) shown.push(LEFT_OUT);
  });
  return clip(shown);
}

function clip(lines: readonly string[]): string {
  return lines
    .map((line) => (line.length > LONGEST_LINE ? line.slice(0, LONGEST_LINE) + LEFT_OUT : line))
    .join("\n");
}

/** The names that imports of the package introduce. */
function boundNames(text: string, name: string): string[] {
  const string = spelledAsString(name);
  const statements = [
    new RegExp(`\\bimport\\s+(?<names>[^"'\`;]+?)\\s+from\\s*${string}`, "g"),
    new RegExp(
      `(?<names>[\\w$]+|\\{[^{}]*\\})\\s*=\\s*[^;\\n]{0,80}?(?:require|import)\\(\\s*${string}`,
      "g",
    ),
  ];
  const names = statements.flatMap((statement) =>
    [...text.matchAll(statement)].flatMap(
      (found) => found.groups?.["names"]?.match(/[\w$]+/g) ?? [],
    ),
  );
  return [...new Set(names)].filter((one) => !["as", "type", "default"].includes(one));
}
