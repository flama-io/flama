/**
 * Every JSON example in `docs/auto-merge.md`, read back through the real parsers.
 *
 * The mentor's review found the opposite of a typo: two policy examples in that
 * document wrapped their keys in `"merge": { ... }`, which `parseMergePolicy`
 * refuses — so a maintainer who copied the document into `.flama.json` got
 * `unknown key "merge"` and exit `2` on the first run, having done exactly what
 * the documentation told them to do. Nothing else in the suite would have caught
 * it, because tests exercise the parser and the document is not a test.
 *
 * So the document is checked the way a user reads it: every `json` block here is
 * fed to the parser that block claims to be. A policy example must parse as a
 * policy, a log example must parse as the log the audit reads it with. The counts
 * at the end are part of the point — a document with no examples in it would
 * otherwise "pass" this file while teaching nothing.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { parseDecisionLog, parseOutcomeLog } from "./log-parse.js";
import { parseMergePolicy } from "./policy.js";

const DOC_PATH = fileURLToPath(new URL("../../docs/auto-merge.md", import.meta.url));

/** Every fenced `json` block in the document, in the order it appears. */
function jsonBlocks(text: string): readonly string[] {
  return [...text.matchAll(/```json\n([\s\S]*?)```/g)]
    .map((match) => match[1] ?? "")
    .map((body) => body.trim());
}

/**
 * Tells a policy example from a log example the way the parsers would: both a
 * decision line and an outcome line name a pull request, and no policy key does.
 */
function isLogBlock(block: string): boolean {
  return block.includes(`"pr"`);
}

/**
 * Every JSON object in a block, each back on one line.
 *
 * A log block is written one object per line, and the single decision example is
 * printed across lines for reading. Both are read by the parsers as one object
 * per line, so each object is compacted the same way however the document laid it
 * out — what is being checked is the object, not the indentation.
 */
function compactObjects(block: string): readonly string[] {
  try {
    const whole: unknown = JSON.parse(block);
    if (!Array.isArray(whole) && typeof whole === "object" && whole !== null) {
      return [JSON.stringify(whole)];
    }
  } catch {
    // Not one object: it is several, one per line, which is what a log is.
  }
  return block
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.stringify(JSON.parse(line)));
}

describe("the examples in docs/auto-merge.md", () => {
  const blocks = jsonBlocks(readFileSync(DOC_PATH, "utf8"));

  it("shows the policies the tool actually accepts", () => {
    const policies = blocks.filter((block) => !isLogBlock(block));
    expect(policies.length).toBeGreaterThanOrEqual(2);
    for (const block of policies) {
      const parsed = parseMergePolicy(block);
      expect(parsed.ok, `a policy example the parser refuses: ${block}`).toBe(true);
      if (parsed.ok) {
        expect(parsed.policy.autoMerge?.minSecurityPrs ?? 0).toBeGreaterThan(0);
      }
    }
  });

  it("shows log lines the audit reads back", () => {
    const logs = blocks.filter(isLogBlock);
    expect(logs.length).toBeGreaterThanOrEqual(2);
    for (const block of logs) {
      const lines = compactObjects(block);
      expect(lines.length).toBeGreaterThan(0);
      const allDecision = lines.every((line) => parseDecisionLog(line).ok);
      const allOutcome = lines.every((line) => {
        const parsed = parseOutcomeLog(line);
        return "ok" in parsed && parsed.ok;
      });
      expect(allDecision !== allOutcome, `a log example neither parser reads: ${block}`).toBe(true);
    }
  });

  it("shows no policy wrapped in a `merge` key, which the tool rejects", () => {
    for (const block of blocks) {
      expect(block).not.toMatch(/"merge"\s*:/);
    }
  });
});
