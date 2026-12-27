import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, expect, it } from "vitest";

import { verifyUpgrade } from "./analyzer.js";
import { describeSurroundings, nodeModulesFor, placeAmongDependencies } from "./surroundings.js";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "flama-surroundings-test-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(files: Record<string, string>): void {
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), contents);
  }
}

const manifest = (name: string, version: string): string =>
  JSON.stringify({ name, version, types: "index.d.ts" });

it("finds no change when only the place a version is read from differs", async () => {
  const types = 'import { Shape } from "shapes";\nexport declare const shape: Shape | string;\n';
  write({
    "app/node_modules/dep/package.json": manifest("dep", "1.0.0"),
    "app/node_modules/dep/index.d.ts": types,
    "app/node_modules/shapes/package.json": manifest("shapes", "1.0.0"),
    "app/node_modules/shapes/index.d.ts": "export interface Shape { a: string }\n",
    // Where a download lands: nothing it depends on is near.
    "download/package.json": manifest("dep", "1.0.1"),
    "download/index.d.ts": types,
  });

  const result = await verifyUpgrade("dep", "1.0.0", "1.0.1", {
    cwd: join(root, "app"),
    candidateDir: join(root, "download"),
    skipCache: true,
  });

  expect(result.breakingChanges).toEqual([]);
  expect(result.verdict.outcome).toBe("safe");
});

it("places a package that is not installed, without its nested dependencies", () => {
  write({
    "app/node_modules/other/package.json": manifest("other", "1.0.0"),
    "download/package.json": manifest("@scope/dep", "1.0.0"),
    "download/node_modules/nested/package.json": manifest("nested", "1.0.0"),
  });
  const nodeModules = nodeModulesFor("@scope/dep", join(root, "app")) ?? "";
  const placed = placeAmongDependencies("@scope/dep", "1.0.0", join(root, "download"), nodeModules);

  expect(existsSync(join(placed.packageDir, "package.json"))).toBe(true);
  expect(existsSync(join(placed.packageDir, "node_modules"))).toBe(false);
  expect(existsSync(join(placed.tempDir, "node_modules/other/package.json"))).toBe(true);
  rmSync(placed.tempDir, { recursive: true });
  // The project itself was only read.
  expect(existsSync(join(root, "app/node_modules/other/package.json"))).toBe(true);
  expect(existsSync(join(root, "app/node_modules/@scope"))).toBe(false);
});

it("names different sets of dependencies differently", () => {
  write({ "a/node_modules/.package-lock.json": "1", "b/node_modules/.package-lock.json": "2" });
  const a = describeSurroundings(join(root, "a/node_modules"));
  expect(a).not.toBe(describeSurroundings(join(root, "b/node_modules")));
  expect(a).toBe(describeSurroundings(join(root, "a/node_modules")));
  expect(describeSurroundings(undefined)).toBe("none");
});
