/** The difference between two unpacked versions, as a reviewer reads it. */

import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";

import { gitDiffFolders } from "../core/git.js";
import { packageFiles } from "../core/module-graph.js";
import { removeTempDir } from "../core/tarball-extract.js";

/** A longer diff is not read as carefully, and costs more than it is worth. */
export const MAX_DIFF = 800_000;

const DOCUMENTS =
  /(^|\/)(readme|changelog|changes|history|licen[cs]e|notice|authors|contributing|security)[^/]*$|\.(md|markdown|map|flow)$/i;
const DECLARATION = /\.d\.[cm]?ts$/;
/** Data that a program shows and does not run. */
const PICTURES = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".avif",
  ".ico",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
]);

export type PackageDiff =
  | { readonly ok: true; readonly text: string; readonly notes: readonly string[] }
  | { readonly ok: false; readonly reason: string };

export interface DiffOptions {
  /** Files that are loaded in either version; `undefined` when that is not known. */
  readonly loaded: ReadonlySet<string> | undefined;
  /** Whether type declarations matter: the project is compiled against them. */
  readonly types: boolean;
}

export async function diffPackages(
  before: string,
  after: string,
  { loaded, types }: DiffOptions,
): Promise<PackageDiff> {
  const [old, now] = [packageFiles(before, ""), packageFiles(after, "")];
  const changed = [...new Set([...old.keys(), ...now.keys()])]
    .filter((file) => old.get(file) !== now.get(file))
    .sort();
  const shown: string[] = [];
  const aside: string[] = [];
  for (const file of changed) {
    if (DOCUMENTS.test(file) && loaded?.has(file) !== true) continue;
    if (PICTURES.has(extname(file).toLowerCase())) continue;
    const counts = DECLARATION.test(file)
      ? types
      : file === "package.json" || loaded === undefined || loaded.has(file);
    (counts ? shown : aside).push(file);
  }

  const work = mkdtempSync(join(tmpdir(), "flama-review-"));
  try {
    for (const [side, directory] of [
      ["old", before],
      ["new", after],
    ] as const) {
      mkdirSync(join(work, side));
      for (const file of shown) {
        const source = join(directory, file);
        if (!existsSync(source)) continue;
        if (readFileSync(source).includes(0)) {
          return { ok: false, reason: `${file} changed and is not text` };
        }
        mkdirSync(dirname(join(work, side, file)), { recursive: true });
        cpSync(source, join(work, side, file));
      }
    }
    const diff = await gitDiffFolders(work, "old", "new");
    if (!diff.ok)
      return { ok: false, reason: `the versions could not be compared: ${diff.detail}` };
    const text = withoutRepeats(diff.value);
    if (text.length > MAX_DIFF) {
      const size = Math.round(text.length / 1000);
      return { ok: false, reason: `${String(size)} KB of its code changed, too much for a review` };
    }
    const notes =
      aside.length === 0
        ? []
        : [`Changed too, but loaded by nothing here: ${aside.slice(0, 200).join(", ")}`];
    return { ok: true, text, notes };
  } finally {
    removeTempDir(work);
  }
}

/** Lines of context that must match too before a change counts as a repeat. */
const CONTEXT = 2;

/**
 * Shows a change once that a package ships in several builds.
 *
 * A hunk is left out only when each of its changes was shown before, between the
 * same lines; indentation aside. Its place is marked with the file to look in.
 */
export function withoutRepeats(diff: string): string {
  const shown = new Map<string, string>();
  return diff
    .split(/^(?=diff --git )/m)
    .map((section) => {
      const [head = "", ...hunks] = section.split(/^(?=@@ )/m);
      const file = /^diff --git \S+ [^\n/]*\/?new\/(.+)$/m.exec(head)?.[1] ?? "a file above";
      const kept = hunks.map((hunk) => {
        const keys = changesIn(hunk);
        const [first = ""] = keys;
        const where = keys.every((key) => shown.has(key)) ? shown.get(first) : undefined;
        keys.forEach((key) => shown.has(key) || shown.set(key, file));
        const [line = ""] = hunk.split("\n", 1);
        return where === undefined ? hunk : `${line}\n[the same change as in ${where}]\n`;
      });
      return head + kept.join("");
    })
    .join("");
}

/** Each run of changed lines with the lines around it. */
function changesIn(hunk: string): string[] {
  const lines = hunk.split("\n").slice(1);
  const isChange = (at: number): boolean => /^[-+]/.test(lines[at] ?? "");
  const changes: string[] = [];
  for (let at = 0; at < lines.length; at++) {
    if (!isChange(at)) continue;
    let end = at;
    while (isChange(end + 1)) end++;
    const run = lines.slice(Math.max(0, at - CONTEXT), end + 1 + CONTEXT);
    changes.push(run.map((line) => line.slice(0, 1) + line.slice(1).trim()).join("\n"));
    at = end;
  }
  return changes;
}
