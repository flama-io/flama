/**
 * The part of YAML that a lockfile is written in, read without a YAML library.
 *
 * Flama has no YAML dependency and adds none for one file: `pnpm-lock.yaml` is
 * written by pnpm from a fixed grammar, not composed by people, so the subset
 * needed is small and known:
 *
 * - block mappings and block sequences, nested by indentation;
 * - inline (flow) mappings and sequences on one line — `{integrity: sha512-…}`
 *   — which may be wrapped over following lines while the brackets stay open;
 * - single- and double-quoted strings, plain scalars, and the `|`/`>` block
 *   scalars;
 * - `#` comments, only where one starts a line or follows whitespace, so a `#`
 *   inside a git fragment (`github:owner/repo#semver:^1`) survives.
 *
 * Anything outside that subset is a parse failure rather than a best guess: a
 * lockfile that could not be read must not be mistaken for one that changed
 * nothing. Anchors, aliases and tags are not supported.
 *
 * A stream of several documents *is* read: newer pnpm writes a first document
 * with pnpm itself and the project's own lockfile after a `---`, so
 * {@link parseYamlDocument} returns the **last** document of the stream. Merging
 * the documents instead would read the first one's keys as the project's
 * whenever the project does not override them.
 */

/** A decoded YAML value. */
export type YamlValue =
  string | number | boolean | null | readonly YamlValue[] | { readonly [key: string]: YamlValue };

/** {@link parseYamlDocument} result. */
export type YamlParseResult =
  | { readonly ok: true; readonly value: YamlValue }
  | { readonly ok: false; readonly detail: string };

/** One significant line: its indentation, its text and where it came from. */
interface RawLine {
  readonly indent: number;
  readonly body: string;
  readonly number: number;
}

/** Where a block ended, and with what. */
interface Block {
  readonly value: YamlValue;
  readonly index: number;
}

/** Reads a YAML document. Never throws. */
export function parseYamlDocument(text: string): YamlParseResult {
  const documents = splitYamlDocuments(text);
  let lines: RawLine[];
  try {
    lines = significantLines(documents[documents.length - 1] ?? "");
  } catch (cause) {
    return { ok: false, detail: detailOf(cause) };
  }
  if (lines.length === 0) {
    return { ok: true, value: null };
  }
  try {
    const document = parseBlock(lines, 0, lines[0]!.indent);
    if (document.index < lines.length) {
      const stray = lines[document.index]!;
      return { ok: false, detail: `line ${stray.number}: unexpected content` };
    }
    return { ok: true, value: document.value };
  } catch (cause) {
    return { ok: false, detail: detailOf(cause) };
  }
}

/**
 * Splits a YAML stream into its documents on the `---` markers.
 *
 * Only a marker at column zero starts a new document: a block scalar deeper in
 * a document can hold a line that reads `---` and is part of that value. A
 * stream that begins with `---`, and any document that carries no lines, leaves
 * no document of its own, so those chunks are dropped rather than parsed as
 * empty.
 */
export function splitYamlDocuments(text: string): string[] {
  const chunks: string[] = [];
  let current: string[] = [];
  for (const row of text.split(/\r?\n/u)) {
    if (/^---(?:\s|$)/u.test(row)) {
      chunks.push(current.join("\n"));
      current = [];
      continue;
    }
    current.push(row);
  }
  chunks.push(current.join("\n"));
  return chunks.filter((chunk) => chunk.trim() !== "");
}

function detailOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** The lines that carry meaning: blanks, comments and document markers removed. */
function significantLines(text: string): RawLine[] {
  const lines: RawLine[] = [];
  const rows = text.split(/\r?\n/u);
  for (const [offset, row] of rows.entries()) {
    const indent = row.length - row.trimStart().length;
    const rest = row.slice(indent);
    if (rest === "" || rest.startsWith("#")) {
      continue;
    }
    if (rest === "---" || rest === "..." || rest.startsWith("--- ") || rest.startsWith("... ")) {
      continue;
    }
    if (rest.startsWith("\t")) {
      throw new Error(`line ${offset + 1}: indentation uses a tab`);
    }
    lines.push({ indent, body: stripComment(rest.trimEnd()), number: offset + 1 });
  }
  return lines;
}

/** Drops a trailing `#` comment, keeping one that is part of the value. */
function stripComment(value: string): string {
  let quote: string | undefined;
  const characters = [...value];
  for (let index = 0; index < characters.length; index += 1) {
    const character = characters[index]!;
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === "#" && (index === 0 || /\s/u.test(characters[index - 1]!))) {
      return characters.slice(0, index).join("").trimEnd();
    }
  }
  return value;
}

/** Whether a line is an item of a block sequence. */
function isSequenceItem(body: string): boolean {
  return body === "-" || body.startsWith("- ");
}

/**
 * Parses the block starting at `start`, whose lines are indented by `indent`.
 *
 * Throws on anything it cannot place: the caller turns the throw into a
 * `malformed` result, so a broken lockfile is never an empty document.
 */
function parseBlock(lines: readonly RawLine[], start: number, indent: number): Block {
  const first = lines[start];
  if (first === undefined) {
    throw new Error(`line ${start + 1}: expected a value`);
  }
  return isSequenceItem(first.body)
    ? parseSequence(lines, start, indent)
    : parseMapping(lines, start, indent);
}

/** Parses block mappings at one indentation level. */
function parseMapping(lines: readonly RawLine[], start: number, indent: number): Block {
  const map: Record<string, YamlValue> = {};
  let index = start;
  while (index < lines.length && lines[index]!.indent === indent) {
    const line = lines[index]!;
    if (isSequenceItem(line.body)) {
      break;
    }
    const { key, rest } = splitKey(line.body, line.number);
    const value = readMappingValue(lines, index, indent, rest);
    map[key] = value.value;
    index = value.index;
  }
  if (index === start) {
    throw new Error(`line ${lines[start]!.number}: expected \`name: value\``);
  }
  return { value: map, index };
}

/** Parses block sequences at one indentation level. */
function parseSequence(lines: readonly RawLine[], start: number, indent: number): Block {
  const items: YamlValue[] = [];
  let index = start;
  while (
    index < lines.length &&
    lines[index]!.indent === indent &&
    isSequenceItem(lines[index]!.body)
  ) {
    const line = lines[index]!;
    const body = line.body.slice(1).trim();
    const next = lines[index + 1];
    if (body === "" && next !== undefined && next.indent > indent) {
      const value = parseBlock(lines, index + 1, next.indent);
      items.push(value.value);
      index = value.index;
      continue;
    }
    if (body === "") {
      items.push(null);
      index += 1;
      continue;
    }
    if (hasKeySeparator(body)) {
      throw new Error(`line ${line.number}: a sequence of mappings is not supported`);
    }
    const value = readInlineValue(lines, index, indent, body);
    items.push(value.value);
    index = value.index;
  }
  return { value: items, index };
}

/**
 * Reads a key's value: the text after the colon, or a block indented below it.
 *
 * A sequence written at the key's own indentation belongs to the key, which is
 * the one YAML convention a lockfile depends on.
 */
function readMappingValue(
  lines: readonly RawLine[],
  index: number,
  indent: number,
  rest: string,
): Block {
  if (rest !== "") {
    return readInlineValue(lines, index, indent, rest);
  }
  const next = lines[index + 1];
  if (next === undefined) {
    return { value: null, index: index + 1 };
  }
  if (next.indent > indent || (next.indent === indent && isSequenceItem(next.body))) {
    return parseBlock(lines, index + 1, next.indent);
  }
  return { value: null, index: index + 1 };
}

/** Reads a value written on the same line as the key or the dash. */
function readInlineValue(
  lines: readonly RawLine[],
  index: number,
  indent: number,
  rest: string,
): Block {
  const line = lines[index]!;
  if (isBlockScalar(rest)) {
    return readBlockScalar(lines, index, indent);
  }
  if (rest.startsWith("{") || rest.startsWith("[")) {
    let raw = rest;
    let end = index;
    while (!isBalanced(raw) && end + 1 < lines.length && lines[end + 1]!.indent > indent) {
      end += 1;
      raw = `${raw} ${lines[end]!.body}`;
    }
    return { value: parseFlow(raw, line.number), index: end + 1 };
  }
  return { value: parseScalar(rest, line.number), index: index + 1 };
}

/** Whether a scalar starts a `|` or `>` block scalar. */
function isBlockScalar(rest: string): boolean {
  return /^[|>][+-]?\d*$/u.test(rest);
}

/** Reads a `|`/`>` block scalar: every line indented below the key. */
function readBlockScalar(lines: readonly RawLine[], index: number, indent: number): Block {
  const header = lines[index]!.body;
  const folded = header.startsWith(">");
  const kept = header.includes("-");
  const rows: string[] = [];
  let end = index;
  let blockIndent: number | undefined;
  while (end + 1 < lines.length && lines[end + 1]!.indent > indent) {
    end += 1;
    const next = lines[end]!;
    blockIndent ??= next.indent;
    rows.push(" ".repeat(Math.max(0, next.indent - blockIndent)) + next.body);
  }
  const text = folded ? rows.join(" ") : rows.join("\n");
  return { value: kept ? text : `${text}\n`, index: end + 1 };
}

/** Whether a string contains a `key: value` separator outside quotes. */
function hasKeySeparator(body: string): boolean {
  try {
    splitKey(body, 0);
    return true;
  } catch {
    return false;
  }
}

/** Splits `key: value`, or `key` when the value is below it. */
function splitKey(body: string, lineNumber: number): { key: string; rest: string } {
  let quote: string | undefined;
  const characters = [...body];
  for (let index = 0; index < characters.length; index += 1) {
    const character = characters[index]!;
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === ":" && (index + 1 === body.length || body[index + 1] === " ")) {
      const key = parseScalar(body.slice(0, index).trim(), lineNumber);
      return { key: String(key), rest: body.slice(index + 1).trim() };
    }
  }
  throw new Error(`line ${lineNumber}: expected \`name: value\``);
}

/** Whether the flow brackets of an inline collection are all closed. */
function isBalanced(raw: string): boolean {
  let depth = 0;
  let quote: string | undefined;
  for (const character of raw) {
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
    } else if (character === "{" || character === "[") {
      depth += 1;
    } else if (character === "}" || character === "]") {
      depth -= 1;
    }
  }
  return depth <= 0;
}

/** Parses an inline `{…}` or `[…]` collection. */
function parseFlow(raw: string, lineNumber: number): YamlValue {
  const body = raw.trim();
  const open = body[0];
  const close = open === "{" ? "}" : "]";
  if (!body.endsWith(close)) {
    throw new Error(`line ${lineNumber}: an inline collection is left open`);
  }
  const inner = body.slice(1, -1).trim();
  if (inner === "") {
    return open === "{" ? {} : [];
  }
  if (open === "[") {
    return splitTopLevel(inner, lineNumber).map((part) => parseFlowOrScalar(part, lineNumber));
  }
  const map: Record<string, YamlValue> = {};
  for (const part of splitTopLevel(inner, lineNumber)) {
    const { key, rest } = splitKey(part, lineNumber);
    map[key] = parseFlowOrScalar(rest, lineNumber);
  }
  return map;
}

/** Parses one inline value, which may itself be a flow collection. */
function parseFlowOrScalar(raw: string, lineNumber: number): YamlValue {
  const body = raw.trim();
  if (body.startsWith("{") || body.startsWith("[")) {
    return parseFlow(body, lineNumber);
  }
  return parseScalar(body, lineNumber);
}

/** Splits on commas that are not inside quotes or nested brackets. */
function splitTopLevel(value: string, lineNumber: number): string[] {
  const parts: string[] = [];
  let quote: string | undefined;
  let depth = 0;
  let current = "";
  for (const character of value) {
    if (quote !== undefined) {
      current += character;
      if (character === quote) quote = undefined;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
    } else if (character === "{" || character === "[") {
      depth += 1;
    } else if (character === "}" || character === "]") {
      depth -= 1;
    } else if (character === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += character;
  }
  if (current.trim() !== "") {
    parts.push(current.trim());
  }
  if (quote !== undefined) {
    throw new Error(`line ${lineNumber}: a quoted string is left open`);
  }
  return parts;
}

/** A plain, single-quoted, double-quoted, boolean or numeric scalar. */
function parseScalar(raw: string, lineNumber: number): YamlValue {
  const value = raw.trim();
  if (value === "" || value === "~" || value === "null") {
    return null;
  }
  if (value === "true") {
    return true;
  }
  if (value === "false") {
    return false;
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/''/gu, "'");
  }
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    return unescapeDouble(value.slice(1, -1), lineNumber);
  }
  if (/^[+-]?(?:\d+|\d*\.\d+)(?:[eE][+-]?\d+)?$/u.test(value)) {
    return Number(value);
  }
  return value;
}

/** The few escapes a double-quoted YAML string carries. */
function unescapeDouble(value: string, lineNumber: number): string {
  const escapes: Readonly<Record<string, string>> = {
    n: "\n",
    t: "\t",
    r: "\r",
    '"': '"',
    "\\": "\\",
  };
  let out = "";
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (character !== "\\") {
      out += character;
      continue;
    }
    const next = value[index + 1];
    if (next === undefined || escapes[next] === undefined) {
      throw new Error(`line ${lineNumber}: unknown escape \\${next ?? ""}`);
    }
    out += escapes[next];
    index += 1;
  }
  return out;
}
