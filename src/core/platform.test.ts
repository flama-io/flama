import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, it } from "vitest";

import type { PackageChange } from "./lockfile-diff.js";
import { packagesForOtherMachines } from "./platform.js";

const LINUX = { platform: "linux", arch: "x64" };
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "flama-platform-test-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function isElsewhere(entry: object): boolean {
  const lockfilePath = "node_modules/native";
  writeFileSync(
    join(root, "package-lock.json"),
    JSON.stringify({ packages: { [lockfilePath]: entry } }),
  );
  const change = { name: "native", lockfilePath } as PackageChange;
  return packagesForOtherMachines(root, [change], LINUX).has(lockfilePath);
}

it.each([
  ["another system", { optional: true, os: ["darwin"] }, true],
  ["another processor", { optional: true, os: ["linux"], cpu: ["arm64"] }, true],
  ["this system, excluded", { optional: true, os: ["!linux"] }, true],
  ["this machine", { optional: true, os: ["linux"], cpu: ["x64"] }, false],
  ["every system but another", { optional: true, os: ["!win32"] }, false],
  ["any processor", { optional: true, cpu: ["any"] }, false],
  ["no limits", { optional: true }, false],
  ["a required package", { os: ["darwin"] }, false],
  ["an unreadable limit", { optional: true, os: "darwin" }, false],
])("%s", (_what, entry, expected) => {
  expect(isElsewhere(entry)).toBe(expected);
});

it("knows a removed package was made for another machine", () => {
  writeFileSync(join(root, "package-lock.json"), JSON.stringify({ packages: {} }));
  const removed = (os: string): boolean => {
    const lockfilePath = "node_modules/native";
    const change = { name: "native", lockfilePath, madeFor: { os: [os], cpu: undefined } };
    return packagesForOtherMachines(root, [change as unknown as PackageChange], LINUX).has(
      lockfilePath,
    );
  };
  expect(removed("darwin")).toBe(true);
  expect(removed("linux")).toBe(false);
});

it("leaves nothing out when the lockfile cannot be read", () => {
  const change = { name: "native", lockfilePath: "node_modules/native" } as PackageChange;
  expect(packagesForOtherMachines(root, [change], LINUX).size).toBe(0);
});
