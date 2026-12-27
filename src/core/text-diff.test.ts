import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { renderUnifiedDiff, unifiedDiff } from "./text-diff.js";

/**
 * Runs the real `diff -u` on two strings.
 *
 * The renderer claims to produce a unified diff, so the test compares it with
 * the thing it claims to be rather than with a snapshot of itself.
 */
function systemDiff(oldText: string, newText: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "flama-diff-"));
  const before = path.join(dir, "before.txt");
  const after = path.join(dir, "after.txt");
  writeFileSync(before, oldText, "utf8");
  writeFileSync(after, newText, "utf8");
  try {
    return execFileSync("diff", ["-u", before, after], { encoding: "utf8" });
  } catch (error) {
    // `diff` exits 1 when the files differ, which is the case being tested.
    const status = (error as { status?: number }).status;
    if (status !== 1) {
      throw error;
    }
    return (error as { stdout?: string }).stdout ?? "";
  }
}

const CASES: Array<[string, string]> = [
  [
    "name: ci\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n",
    "name: ci\non: pull_request\njobs:\n  test:\n    runs-on: ubuntu-latest\n",
  ],
  [
    "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\nm\nn\no\n",
    "a\nb\nc\nd\ne\nf\ng\nX\nh\ni\nj\nk\nl\nm\nn\no\n",
  ],
  ["one\ntwo\nthree\n", "one\n2\nthree\nfour\nfive\n"],
  ["", "created from nothing\n"],
  ["deleted from everything\n", ""],
];

describe("unifiedDiff", () => {
  it("reports no hunk when the text is the same", () => {
    expect(unifiedDiff("a\nb\n", "a\nb\n")).toEqual([]);
    expect(renderUnifiedDiff("a\nb\n", "a\nb\n", "f", "f")).toBe("");
  });

  it("separates additions from removals from context", () => {
    const hunks = unifiedDiff("a\nb\nc\n", "a\nB\nc\nd\n");
    expect(hunks).toHaveLength(1);
    expect(hunks[0]?.lines.map((line) => line.kind)).toEqual([
      "context",
      "remove",
      "add",
      "context",
      "add",
    ]);
  });

  it("splits changes that are far apart into separate hunks", () => {
    const oldText = Array.from({ length: 30 }, (_, index) => `line ${index}`).join("\n");
    const newText = oldText.replace("line 1", "changed 1").replace("line 29", "changed 29");
    const hunks = unifiedDiff(oldText, newText);
    expect(hunks).toHaveLength(2);
    expect(hunks[0]?.oldStart).toBeLessThan(hunks[1]!.oldStart);
  });

  it("matches GNU diff -u, hunk headers included", () => {
    for (const [oldText, newText] of CASES) {
      const ours = renderUnifiedDiff(oldText, newText, "before.txt", "after.txt");
      const theirs = systemDiff(oldText, newText);
      // GNU diff labels the headers with its own paths and a timestamp; the
      // hunk headers and the body are what has to agree. The file labels are
      // covered by their own tests below.
      const body = (text: string) =>
        text
          .split("\n")
          .filter((line) => !line.startsWith("---") && !line.startsWith("+++"))
          // GNU diff ends its output with a newline; the renderer returns the
          // lines without one. The trailing empty entry is not a difference.
          .filter((line, index, all) => line.length > 0 || index < all.length - 1);
      expect(body(ours), oldText).toEqual(body(theirs));
    }
  });
});

describe("renderUnifiedDiff", () => {
  it("marks a file that does not exist yet instead of inventing one", () => {
    const diff = renderUnifiedDiff("", "name: flama\n", "/dev/null", ".github/workflows/x.yml");
    expect(diff.startsWith("--- /dev/null\n")).toBe(true);
    expect(diff).toContain("+++ .github/workflows/x.yml");
    expect(diff).toContain("+name: flama");
  });

  it("shows every added and removed line of a rewrite", () => {
    const diff = renderUnifiedDiff("old\n", "new\n", "a", "a");
    expect(diff).toContain("-old");
    expect(diff).toContain("+new");
  });
});
