/**
 * `core/snyk-file.ts` — reading a `.snyk` policy file.
 *
 * A `.snyk` file is the repository's instruction to the vulnerability scanner:
 * "stop telling me about this issue". Every rule in it is a claim Flama has
 * to take on trust, which is why this module exists rather than a regex: the
 * pull-contents check has to be able to say, with reasons, when a pull request
 * adds or changes an ignore rule, and it must never read "I could not read this
 * file" as "this file asks for nothing".
 *
 * Two shapes are read: JSON (Snyk accepts it) and the YAML subset Snyk's own
 * `snyk init` writes — top-level keys, one level of nested mapping, `#`
 * comments, quoted keys, and block scalars. Everything is kept as the raw text
 * of the entry, because the question is never "what does this rule mean" but
 * "did this rule change": a rule nested three levels down is read as its lines,
 * and any of those lines changing is a change.
 *
 * What the line reader cannot follow — a sequence where a mapping is expected,
 * flow-style mappings, a document indented before its first top-level key —
 * comes back as `{ ok: false }`. The caller turns that into `unknown`, i.e.
 * review, not into a pass.
 *
 * **A key that appears twice is a refusal, not a last-one-wins.** A repeated
 * top-level key is how a pull request hides rules from this parser: write
 * `ignore:` twice, put the new rule in the copy the parser drops, and the file
 * looks unchanged to a reader that keeps the last. Snyk's loader and
 * `JSON.parse` both keep the last key silently, so the only safe answer for a
 * file whose text disagrees with itself is that Flama could not read it.
 */

/** One section of a `.snyk` file (`ignore`, `patch`, ...), keyed by rule id. */
export interface SnykSection {
  /** The rule id (`SNYK-JS-LEFT-PAD-123`, `*`), unquoted. */
  readonly id: string;
  /** The rule as written, with indentation and comments removed. */
  readonly text: string;
}

/** What was read out of a `.snyk` file. */
export interface SnykFile {
  /** Top-level keys other than the sections, e.g. `version`, in order. */
  readonly scalars: ReadonlyMap<string, string>;
  /** Every top-level mapping key, in file order. */
  readonly sections: ReadonlyMap<string, readonly SnykSection[]>;
}

/** The result of reading a `.snyk` file. */
export type SnykParseOutcome =
  { readonly ok: true; readonly file: SnykFile } | { readonly ok: false; readonly reason: string };

/** A line of the file, with what was lost when it was normalised kept aside. */
interface Line {
  readonly indent: number;
  readonly text: string;
}

/**
 * Reads a `.snyk` file.
 *
 * An empty or comment-only file parses as an empty one: a repository with no
 * ignore rules is a fact, not a failure to read.
 */
export function parseSnykFile(text: string): SnykParseOutcome {
  const lines = visibleLines(text);
  if (lines.length === 0) {
    return { ok: true, file: { scalars: new Map(), sections: new Map() } };
  }
  // Flow style (`ignore: {SNYK-JS-X-1: {...}}`) and JSON in one branch: both
  // are one document on one or more lines, which the line reader cannot follow.
  if (looksLikeJsonDocument(text)) {
    return parseFlowDocument(text);
  }

  const scalars = new Map<string, string>();
  const sections = new Map<string, readonly SnykSection[]>();
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.indent !== 0) {
      // A line indented before any top-level key has no meaning in YAML.
      return { ok: false, reason: `a line is indented before any top-level key: "${line.text}"` };
    }
    const match = /^([^:\s]+)\s*:(?:\s*(.*))?$/.exec(line.text);
    if (match === null) {
      return { ok: false, reason: `a top-level line is not "key: value": "${line.text}"` };
    }
    const key = unquote(match[1]!);
    // Repeated keys are refused rather than resolved: see the module note.
    if (sections.has(key) || scalars.has(key)) {
      return { ok: false, reason: `"${key}" appears more than once in the file` };
    }
    const inline = match[2] ?? "";
    if (inline.length > 0) {
      if (inline.startsWith("{") || inline.startsWith("[")) {
        return {
          ok: false,
          reason: `"${key}" is written in flow style, which Flama cannot read without a YAML parser`,
        };
      }
      scalars.set(key, stripComment(inline).trim());
      continue;
    }
    // A nested block: read the entries at the first indentation level below it.
    const body: Line[] = [];
    let cursor = index + 1;
    while (cursor < lines.length && lines[cursor]!.indent > 0) {
      body.push(lines[cursor]!);
      cursor += 1;
    }
    const parsed = readSection(key, body);
    if (!parsed.ok) {
      return parsed;
    }
    sections.set(key, parsed.entries);
    index = cursor - 1;
  }
  return { ok: true, file: { scalars, sections } };
}

/** Reads the entries of one nested block. */
function readSection(
  key: string,
  body: readonly Line[],
): { ok: true; entries: readonly SnykSection[] } | { ok: false; reason: string } {
  const entries: SnykSection[] = [];
  if (body.length === 0) {
    // `ignore:` with nothing under it: an empty section, not a missing one.
    return { ok: true, entries };
  }
  const indent = body[0]!.indent;
  for (let index = 0; index < body.length; index += 1) {
    const line = body[index]!;
    if (line.indent !== indent) {
      return {
        ok: false,
        reason: `"${key}" holds a line at an indentation Flama cannot read: "${line.text}"`,
      };
    }
    const match = /^([^:\s]+)\s*:(?:\s*(.*))?$/.exec(line.text);
    if (match === null) {
      return {
        ok: false,
        reason: `"${key}" holds a line that is not "key: value": "${line.text}"`,
      };
    }
    const id = unquote(match[1]!);
    if (entries.some((entry) => entry.id === id)) {
      // The same trick one level down: repeat a rule id so the rule that was
      // really added sits in the copy a `Map` throws away.
      return {
        ok: false,
        reason: `"${id}" appears more than once under "${key}"`,
      };
    }
    const collected: string[] = [];
    const first = stripComment(match[2] ?? "").trim();
    if (first.length > 0) {
      collected.push(`${id}: ${first}`);
    } else {
      collected.push(`${id}:`);
    }
    let cursor = index + 1;
    while (cursor < body.length && body[cursor]!.indent > indent) {
      collected.push(body[cursor]!.text.trim());
      cursor += 1;
    }
    entries.push({ id, text: collected.join("\n") });
    index = cursor - 1;
  }
  return { ok: true, entries };
}

/** Reads a `.snyk` file written as JSON or as flow-style YAML. */
function parseFlowDocument(text: string): SnykParseOutcome {
  // `JSON.parse` keeps the last of a repeated key and says nothing, so the raw
  // text is scanned for repeats before it is parsed.
  const repeated = findDuplicateKey(text);
  if (repeated !== null) {
    return { ok: false, reason: `"${repeated}" appears more than once in the file` };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return {
      ok: false,
      reason: "the file is written in flow style and is not valid JSON, so Flama cannot read it",
    };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, reason: "a JSON .snyk file must hold an object" };
  }
  const scalars = new Map<string, string>();
  const sections = new Map<string, readonly SnykSection[]>();
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
      const rules = Object.entries(entry as Record<string, unknown>).map(([id, rule]) => ({
        id,
        text: `${id}: ${JSON.stringify(rule)}`,
      }));
      sections.set(key, rules);
    } else {
      scalars.set(key, JSON.stringify(entry));
    }
  }
  return { ok: true, file: { scalars, sections } };
}

/** Whether the document looks like JSON or flow-style YAML rather than YAML. */
function looksLikeJsonDocument(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.startsWith("{") || trimmed.startsWith("[");
}

/**
 * Walks a JSON document and names the first key it holds twice, as a dotted
 * path (`ignore.SNYK-JS-X-1`); `null` when no repeat was found.
 *
 * This is a duplicate detector, not a validator. Anything it cannot walk —
 * trailing commas, unquoted keys, an unterminated string — is not reported as
 * a repeat, and `JSON.parse` gives the reader the real error a moment later.
 */
function findDuplicateKey(text: string): string | null {
  let position = 0;

  const skipSpace = (): void => {
    while (position < text.length && /\s/.test(text[position]!)) {
      position += 1;
    }
  };

  /** Consumes a string literal; `null` when what is there is not one. */
  const string = (): string | null => {
    if (text[position] !== '"') {
      return null;
    }
    position += 1;
    let value = "";
    while (position < text.length) {
      const character = text[position]!;
      if (character === '"') {
        position += 1;
        return value;
      }
      if (character === "\\") {
        position += 2;
        continue;
      }
      value += character;
      position += 1;
    }
    return null;
  };

  /** Skips past a value that is not an object or an array. */
  const scalar = (): void => {
    skipSpace();
    if (text[position] === '"') {
      string();
      return;
    }
    // A number, `true`, `false` or `null` ends at the next structural character.
    while (position < text.length && ",}]".indexOf(text[position]!) === -1) {
      position += 1;
    }
  };

  const value = (path: readonly string[]): string | null => {
    skipSpace();
    if (text[position] === "{") {
      return object(path);
    }
    if (text[position] === "[") {
      return array(path);
    }
    // A scalar holds nothing that can repeat, but it still has to be stepped
    // over or the walk loses its place and reads the closing brace as a key.
    scalar();
    return null;
  };

  const object = (path: readonly string[]): string | null => {
    position += 1; // "{"
    const seen = new Set<string>();
    skipSpace();
    if (text[position] === "}") {
      position += 1;
      return null;
    }
    for (;;) {
      skipSpace();
      const key = string();
      if (key === null) {
        return null;
      }
      skipSpace();
      if (text[position] !== ":") {
        return null;
      }
      position += 1;
      const nested = [...path, key];
      if (seen.has(key)) {
        return nested.join(".");
      }
      seen.add(key);
      const inner = value(nested);
      if (inner !== null) {
        return inner;
      }
      skipSpace();
      if (text[position] === ",") {
        position += 1;
        continue;
      }
      if (text[position] === "}") {
        position += 1;
        return null;
      }
      return null;
    }
  };

  const array = (path: readonly string[]): string | null => {
    position += 1; // "["
    skipSpace();
    if (text[position] === "]") {
      position += 1;
      return null;
    }
    for (;;) {
      const inner = value(path);
      if (inner !== null) {
        return inner;
      }
      skipSpace();
      if (text[position] === ",") {
        position += 1;
        continue;
      }
      if (text[position] === "]") {
        position += 1;
        return null;
      }
      return null;
    }
  };

  skipSpace();
  return text[position] === "{" ? object([]) : null;
}

/** Drops comments and blank lines, keeping the indentation that remains. */
function visibleLines(text: string): Line[] {
  const lines: Line[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const withoutTrailing = raw.replace(/\s+$/, "");
    const indent = withoutTrailing.length - withoutTrailing.trimStart().length;
    const body = withoutTrailing.trim();
    if (body.length === 0 || body.startsWith("#")) {
      continue;
    }
    lines.push({ indent, text: stripComment(body) });
  }
  return lines;
}

/**
 * Removes a trailing `#` comment.
 *
 * A `#` inside quotes is part of the value, so the search only counts quotes
 * that are not escaped and stops at the closing one.
 */
function stripComment(text: string): string {
  let quote = "";
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!;
    if (quote.length > 0) {
      if (character === quote) {
        quote = "";
      }
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === "#" && (index === 0 || /\s/.test(text[index - 1]!))) {
      return text.slice(0, index);
    }
  }
  return text;
}

/** Removes matching quotes from a key. */
function unquote(text: string): string {
  const trimmed = text.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** Whether a section holds no rules at all. */
export function isEmptySection(entries: readonly SnykSection[] | undefined): boolean {
  return entries === undefined || entries.length === 0;
}
