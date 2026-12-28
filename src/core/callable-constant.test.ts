/**
 * A function that becomes a constant holding a function is no break by itself.
 *
 * Seen in `@vitejs/plugin-react` 6.4.0, whose default export went from a
 * function merged with a namespace to `typeof viteReact & { preambleCode }`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { compareSurfaces } from "./comparator.js";
import { extractApiSurface } from "./extractor.js";

let scratch = "";
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "flama-callable-"));
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** The breaks between two versions of a package's declarations. */
async function breaks(before: string, after: string): Promise<string[]> {
  const surface = async (name: string, text: string) => {
    const dir = join(scratch, name);
    mkdirSync(dir);
    writeFileSync(
      join(dir, "package.json"),
      '{"name":"pkg","version":"1.0.0","types":"index.d.ts","main":"index.js"}',
    );
    writeFileSync(join(dir, "index.d.ts"), text);
    writeFileSync(join(dir, "index.js"), "");
    return await extractApiSurface(dir);
  };
  return compareSurfaces(await surface("before", before), await surface("after", after))
    .filter((change) => change.category !== "added")
    .map((change) => change.description ?? "");
}

const OPTIONS = "interface Options { jsx?: string }\n";
const BEFORE = `${OPTIONS}declare function react(options?: Options): string[];
declare namespace react { var code: string; }
export { react as default };\n`;

describe("a function that became a constant", () => {
  it("is no break when it is called the same way and keeps its properties", async () => {
    const after = `${OPTIONS}declare function react(options?: Options): string[];
declare const held: typeof react & { code: string };
export { held as default };\n`;
    expect(await breaks(BEFORE, after)).toEqual([]);
  });

  it("is a break when a parameter is new and required", async () => {
    const after = `${OPTIONS}declare const held: ((options: Options | undefined, mode: string) => string[]) & { code: string };
export { held as default };\n`;
    expect((await breaks(BEFORE, after)).join()).toContain("gained required parameter 2");
  });

  it("is a break when it returns something else", async () => {
    const after = `${OPTIONS}declare const held: ((options?: Options) => Promise<string[]>) & { code: string };
export { held as default };\n`;
    expect((await breaks(BEFORE, after)).join()).toContain("return type changed");
  });

  it("still reports a property that is gone, or has another type", async () => {
    const gone = `${OPTIONS}export declare const held: (options?: Options) => string[];
export { held as default };\n`;
    expect(await breaks(BEFORE, gone)).toEqual(['Export "default.code" (constant) was removed']);
    rmSync(scratch, { recursive: true, force: true });
    mkdirSync(scratch);
    const other = gone
      .replace("=> string[]", "=> string[]) & { code: number }")
      .replace("held: (", "held: ((");
    expect(await breaks(BEFORE, other)).toEqual(['Export "default.code" (constant) was removed']);
  });

  it("stays a break when there is more than one way to call it", async () => {
    const after = `declare const held: { (a?: string): string; (a: number): number };
export { held as default };\n`;
    expect((await breaks(BEFORE, after)).join()).toContain(
      "changed kind from function to constant",
    );
  });
});
