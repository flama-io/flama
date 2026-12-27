import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, it } from "vitest";

import { scanAppUsage } from "./app-usage.js";
import { assessRemoval, type RemovalAnswer } from "./presence.js";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "flama-presence-test-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function assess(
  files: Record<string, string>,
  options: { name?: string; path?: string; remaining?: string[] } = {},
): Promise<RemovalAnswer> {
  const { name = "dep", remaining = [] } = options;
  const packages = Object.fromEntries(["", ...remaining].map((path) => [path, {}]));
  const all = {
    "package.json": '{ "name": "app" }',
    "package-lock.json": JSON.stringify({ packages }),
    ...files,
  };
  for (const [path, text] of Object.entries(all)) writeFileSync(join(root, path), text);
  return assessRemoval({
    cwd: root,
    packageName: name,
    names: [],
    lockfilePath: options.path ?? `node_modules/${name}`,
    scan: await scanAppUsage({ root, packageName: name }),
    files: Object.keys(all),
  });
}

const USES = { "index.js": '\nimport { a } from "dep";\na();' };

it("breaks a project that still imports it, and says where", async () => {
  const answer = await assess(USES);
  expect(answer.status).toBe("fail");
  expect(answer.detail).toContain("index.js:2");
});

it.each([
  ["nothing imports it", { "index.js": "" }, {}, "pass"],
  [
    "it was nested inside another package",
    USES,
    { path: "node_modules/a/node_modules/dep" },
    "pass",
  ],
  [
    "another package keeps a private copy",
    USES,
    { remaining: ["node_modules/a/node_modules/dep"] },
    "fail",
  ],
  ["a workspace keeps a copy", USES, { remaining: ["apps/a/node_modules/dep"] }, "unknown"],
  ["another package's name ends the same", USES, { remaining: ["node_modules/@x/dep"] }, "fail"],
  ["a config file names it", { "tool.json": '{ "use": "dep" }' }, {}, "unknown"],
  [
    "Node has a module of that name",
    { "index.js": 'import "events";' },
    { name: "events" },
    "unknown",
  ],
  ["the lockfile cannot be read", { "package-lock.json": "{" }, {}, "unknown"],
])("%s", async (_what, files, options, status) => {
  expect((await assess(files, options)).status).toBe(status);
});
