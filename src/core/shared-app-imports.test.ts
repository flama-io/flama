/**
 * The project's own files are read once for a pull request, however many packages
 * it changes, and every package still gets its own answer.
 */

import { rmSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { makeTree, type Files } from "./app-tree.test-helper.js";
import { scanAppUsageForApp } from "./check-app-usage.js";
import { SharedWork } from "./shared-work.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SOURCE = [
  'import { one } from "pkg-one";',
  'import two from "pkg-two/deep";',
  'const three = require("pkg-three");',
].join("\n");

const APPS: readonly (readonly [string, string, Files])[] = [
  ["JavaScript", "index.js", { "index.js": SOURCE }],
  ["TypeScript", "src/index.ts", { "tsconfig.json": { include: ["src"] }, "src/index.ts": SOURCE }],
];

describe.each(APPS)("a %s app asked about several packages", (_kind, file, files) => {
  const packages = ["pkg-one", "pkg-two", "pkg-three", "pkg-unused"];

  it("reads its files once and answers each package as a reading of its own would", async () => {
    const root = makeTree({ "package.json": { name: "app" }, ...files });
    dirs.push(root);
    const alone = [];
    for (const name of packages) alone.push(await scanAppUsageForApp(root, name, undefined));
    expect(alone.map(({ imports }) => imports.length)).toEqual([1, 1, 1, 0]);

    const shared = new SharedWork();
    const together = [await scanAppUsageForApp(root, "pkg-one", undefined, shared)];
    // Nothing is left to read, so the other answers can only come from the first reading.
    rmSync(join(root, file));
    for (const name of packages.slice(1)) {
      together.push(await scanAppUsageForApp(root, name, undefined, shared));
    }
    expect(together).toEqual(alone);
  });
});
