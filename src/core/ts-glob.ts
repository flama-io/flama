/**
 * The glob and brace matching an app's `tsconfig.json` `include`/`exclude`
 * entries need, over `/`-separated paths.
 *
 * This is a hand-rolled engine because the config-reading host reads no
 * directories, so TypeScript expands no `include` itself; the files a report
 * may name are the ones this repository discovered.
 *
 * One deliberate difference from TypeScript: `include`/`exclude` patterns here
 * do expand `{a,b}` groups, which TypeScript itself does not
 * (microsoft/TypeScript#451d0 — it reads the braces literally). The result is
 * a superset of TypeScript's own matching: a config whose pattern TypeScript
 * treats as one literal name still finds its files here, because the app's
 * source is found by this repository's own discovery either way.
 */

import { languageOf } from "./ts-project.js";

/**
 * The range of the first brace group of a pattern, or `undefined`.
 *
 * `undefined` for a pattern TypeScript would read literally: a lone `}`, or a
 * `{` that is never closed.
 */
function groupRange(pattern: string): { open: number; close: number } | undefined {
  let open = -1;
  let depth = 0;
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern.charAt(index);
    if (character === "{") {
      if (open === -1) open = index;
      depth += 1;
      continue;
    }
    if (character !== "}") continue;
    if (open === -1) return undefined;
    depth -= 1;
    if (depth === 0) return { open, close: index };
  }
  return undefined;
}

/** The `,`-separated alternatives of one brace group, at its top level. */
function splitAlternatives(inner: string): readonly string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const character of inner) {
    if (character === "{") depth += 1;
    if (character === "}") depth -= 1;
    if (character === "," && depth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += character;
  }
  parts.push(current);
  return parts;
}

/**
 * One pattern per `{a,b}` alternative, nested groups included.
 *
 * A `{ts,tsx}` group in a source glob becomes one pattern per extension, and a
 * nested group becomes its own alternatives, so a group of `{ts,{js,mjs}}`
 * becomes three patterns. A brace that does not pair up is left alone:
 * TypeScript reads such a brace as a literal character, so an unclosed `{` and a
 * lone `}` match files whose names really hold those characters — which is
 * nothing, and a report should not pretend otherwise.
 */
export function expandBraces(pattern: string): readonly string[] {
  const group = groupRange(pattern);
  if (group === undefined) return [pattern];
  const before = pattern.slice(0, group.open);
  const after = pattern.slice(group.close + 1);
  const results: string[] = [];
  for (const alternative of splitAlternatives(pattern.slice(group.open + 1, group.close))) {
    for (const expanded of expandBraces(`${before}${alternative}${after}`)) {
      results.push(expanded);
    }
  }
  return results;
}

/**
 * Turns a brace-free glob into a matcher over `/`-separated paths.
 *
 * `**`, `*` and `?` are the only wildcards; everything else, braces included,
 * stands for itself.
 */
export function globToRegExp(pattern: string): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern.charAt(index);
    if (character === "*") {
      if (pattern.charAt(index + 1) === "*") {
        index += 1;
        if (pattern.charAt(index + 1) === "/") {
          // `**/` also matches nothing at all: `src/**/x.ts` finds `src/x.ts`.
          index += 1;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
      continue;
    }
    if (character === "?") {
      source += "[^/]";
      continue;
    }
    source += character.replace(/[.+^$()|[\]\\{}/-]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
}

function matchesGlob(pattern: string, path: string): boolean {
  const normalized = pattern.replace(/\\/g, "/").replace(/\/+$/, "");
  return expandBraces(normalized).some((candidate) => globToRegExp(candidate).test(path));
}

/** Whether one config `include`/`exclude` entry covers a `/`-separated path. */
export function matchesIncludeEntry(entry: string, path: string, allowJs: boolean): boolean {
  const normalized = entry.replace(/\\/g, "/").replace(/\/+$/, "");
  if (normalized === "") return false;
  if (/[*?{}]/.test(normalized)) return matchesGlob(normalized, path);
  // A pattern with no wildcard names a file or a directory: TypeScript reads it
  // as that file, or as every source file below that directory.
  if (path === normalized) return true;
  if (!path.startsWith(`${normalized}/`)) return false;
  const language = languageOf(path);
  if (language === undefined) return false;
  return allowJs || language !== "javascript";
}

/** Whether any `include`/`exclude` entry covers the path. */
export function matchesAny(entries: readonly string[], path: string, allowJs: boolean): boolean {
  return entries.some((entry) => matchesIncludeEntry(entry, path, allowJs));
}
