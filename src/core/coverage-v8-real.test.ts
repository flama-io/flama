/**
 * Coverage reading, checked against coverage Node really writes.
 *
 * The other `coverage-v8` tests hand `indexCoverage` dumps built by hand, which
 * can only prove the module agrees with its own idea of the format. These tests
 * run the actual Node this project runs with `NODE_V8_COVERAGE` on, and read
 * what comes back — the shape of a real dump (which range is the module's top
 * level, how a required file's offsets line up with the file on disk, whether
 * those offsets are code units rather than bytes, what a child process
 * contributes) is exactly the part a hand-written fixture gets wrong while still
 * passing.
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { changedUnits } from "./coverage-diff.js";
import { indexCoverage, unitCoverage } from "./coverage-v8.js";
import { scanPackage } from "./coverage-source.js";
import type { CodeUnit } from "../types.js";

const tempDirs: string[] = [];

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "coverage-real-"));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** A dependency the tests of a fake application would import. */
const DEP_SOURCE = [
  'const GREETING = "v1";',
  "function used() {",
  "  return GREETING.length;",
  "}",
  "function unused() {",
  "  return 2;",
  "}",
  "module.exports = { used, unused };",
  "",
].join("\n");

/** The same dependency one version earlier, differing only in the top level. */
const DEP_SOURCE_V0 = DEP_SOURCE.replace('const GREETING = "v1";', 'const GREETING = "v0";');

/**
 * A directory holding an application with `dep` installed in its
 * `node_modules`, which is the only layout `packageRelative` recognises.
 */
function installedApp(root: string): { readonly appDir: string; readonly file: string } {
  const appDir = join(root, "app");
  const file = join(appDir, "node_modules", "dep", "lib", "index.js");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(join(appDir, "package.json"), '{"name":"app","version":"1.0.0"}\n', "utf8");
  writeFileSync(file, DEP_SOURCE, "utf8");
  return { appDir, file };
}

/** Run a line of Node with coverage recording into `coverageDir`. */
function runNode(appDir: string, coverageDir: string, code: string) {
  const result = spawnSync(process.execPath, ["-e", code], {
    cwd: appDir,
    env: { ...process.env, NODE_V8_COVERAGE: coverageDir },
    encoding: "utf8",
    timeout: 60_000,
  });
  // The fixture must be sound before its output means anything: a Node that
  // failed to start would otherwise read as "the code did not run".
  expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
}

/** The unit of `function <name>` in a source text, offsets and all. */
function functionUnit(source: string, name: string): CodeUnit {
  const start = source.indexOf(`function ${name}`);
  const end = source.indexOf("}", start) + 1;
  expect(start).toBeGreaterThan(-1);
  return {
    kind: "function",
    name,
    startOffset: start,
    endOffset: end,
    startLine: 1,
    endLine: 3,
    text: source.slice(start, end),
  };
}

function countDumps(coverageDir: string): number {
  const files = readdirSync(coverageDir, { recursive: true, encoding: "utf8" }) as string[];
  return files.filter((file) => file.endsWith(".json")).length;
}

/** Write a version of `dep` under `root/versions/<name>/`, for the scanner to read. */
function versionSource(root: string, name: string, source: string): string {
  const dir = join(root, "versions", name, "lib");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.js"), source, "utf8");
  return join(root, "versions", name);
}

describe("coverage Node actually writes", () => {
  it("does not count another program's copy of the package", () => {
    const root = temp();
    const { appDir } = installedApp(root);
    // npm ships its own `semver`, `chalk` and more, and records coverage as well
    // when it starts the tests.
    const npm = installedApp(join(root, "npm"));
    const coverageDir = join(root, "coverage");
    mkdirSync(coverageDir, { recursive: true });

    runNode(npm.appDir, coverageDir, `require(${JSON.stringify(npm.file)}).used();`);

    expect(indexCoverage(coverageDir, "dep", npm.appDir).scripts.size).toBe(1);
    expect(indexCoverage(coverageDir, "dep", appDir).scripts.size).toBe(0);
  });

  it("finds the package when the application folder is behind a symbolic link", () => {
    const root = temp();
    const { appDir } = installedApp(root);
    const link = join(root, "link");
    symlinkSync(appDir, link);
    const coverageDir = join(root, "coverage");
    mkdirSync(coverageDir, { recursive: true });

    runNode(link, coverageDir, `require("dep/lib/index.js").used();`);

    expect(indexCoverage(coverageDir, "dep", link).scripts.has("lib/index.js")).toBe(true);
  });

  it("tells a function the tests called from one they did not", () => {
    const root = temp();
    const { appDir, file } = installedApp(root);
    const coverageDir = join(root, "coverage");
    mkdirSync(coverageDir, { recursive: true });

    runNode(appDir, coverageDir, `require(${JSON.stringify(file)}).used();`);

    const index = indexCoverage(coverageDir, "dep", appDir);
    expect(index.scripts.has("lib/index.js")).toBe(true);
    // The source that ran is the source on disk; anything else would make every
    // offset suspect.
    expect(index.scripts.get("lib/index.js")?.length).toBe(DEP_SOURCE.length);

    const record = index.scripts.get("lib/index.js");
    expect(record).toBeDefined();
    expect(
      unitCoverage(
        index.scripts,
        "lib/index.js",
        DEP_SOURCE.length,
        functionUnit(DEP_SOURCE, "used"),
      ),
    ).toEqual({
      state: "run",
    });
    expect(
      unitCoverage(
        index.scripts,
        "lib/index.js",
        DEP_SOURCE.length,
        functionUnit(DEP_SOURCE, "unused"),
      ),
    ).toEqual({
      state: "not-run",
    });
  });

  it("merges the dumps of the child processes a test framework spawns", () => {
    const root = temp();
    const { appDir, file } = installedApp(root);
    const coverageDir = join(root, "coverage");
    mkdirSync(coverageDir, { recursive: true });

    // A test runner normally loads the dependency in a child process, so this is
    // the interesting half: the parent calls `unused`, the child calls `used`,
    // and only a merged index can call both covered.
    const child = `require(${JSON.stringify(file)}).used();`;
    runNode(
      appDir,
      coverageDir,
      `require(${JSON.stringify(file)}).unused();` +
        `require("node:child_process").spawnSync(process.execPath, ["-e", ${JSON.stringify(child)}], { stdio: "inherit" });`,
    );

    expect(countDumps(coverageDir)).toBeGreaterThanOrEqual(2);
    const index = indexCoverage(coverageDir, "dep", appDir);
    const source = DEP_SOURCE;
    expect(
      unitCoverage(index.scripts, "lib/index.js", source.length, functionUnit(source, "used"))
        .state,
    ).toBe("run");
    expect(
      unitCoverage(index.scripts, "lib/index.js", source.length, functionUnit(source, "unused"))
        .state,
    ).toBe("run");
  });

  it("reports a top-level change as run once the module loaded", () => {
    // A change to a top-level statement only — the version constant, the export
    // line — is the case V8 answers at module granularity. It cannot name the
    // statement, but it does record whether the module's top level ran, and the
    // check has to say so instead of printing `NOT run` next to code that ran.
    const root = temp();
    const { appDir, file } = installedApp(root);
    const baseDir = versionSource(root, "1.0.0", DEP_SOURCE_V0);
    const currentDir = versionSource(root, "1.1.0", DEP_SOURCE);

    const changes = changedUnits(scanPackage(baseDir), scanPackage(currentDir));
    // The fixture must differ in nothing but the top level, or the test proves
    // nothing about it.
    expect(changes.length).toBeGreaterThan(0);
    expect([...new Set(changes.map((change) => change.kind))]).toEqual(["top-level"]);

    const coverageDir = join(root, "coverage");
    mkdirSync(coverageDir, { recursive: true });
    runNode(appDir, coverageDir, `require(${JSON.stringify(file)});`);

    const index = indexCoverage(coverageDir, "dep", appDir);
    const source = DEP_SOURCE;
    for (const change of changes) {
      expect(
        unitCoverage(index.scripts, change.file, source.length, change.unit),
        `the changed top-level statement at line ${String(change.line)}`,
      ).toEqual({ state: "run" });
    }
    // The same index must not turn a function nobody called into a run: that is
    // what the top-level range is excluded from.
    expect(
      unitCoverage(index.scripts, "lib/index.js", source.length, functionUnit(source, "unused"))
        .state,
    ).toBe("not-run");
    expect(existsSync(file)).toBe(true);
  });

  it("reads offsets as code units, not bytes, in a file with non-ASCII text", () => {
    // A dep whose source is longer in bytes than in UTF-16 code units. Byte
    // offsets would push every range past the end of the source the scanner read,
    // so the file would read as unmapped forever.
    const root = temp();
    const { appDir, file } = installedApp(root);
    const source = [
      'const GREETING = "héllo — 世界 🎉";',
      "function used() {",
      "  return GREETING.length;",
      "}",
      "function unused() {",
      "  return 2;",
      "}",
      "module.exports = { used, unused };",
      "",
    ].join("\n");
    expect(Buffer.byteLength(source, "utf8")).toBeGreaterThan(source.length);
    writeFileSync(file, source, "utf8");

    const coverageDir = join(root, "coverage");
    mkdirSync(coverageDir, { recursive: true });
    runNode(appDir, coverageDir, `require(${JSON.stringify(file)}).used();`);

    const index = indexCoverage(coverageDir, "dep", appDir);
    expect(index.scripts.get("lib/index.js")?.length).toBe(source.length);
    expect(
      unitCoverage(index.scripts, "lib/index.js", source.length, functionUnit(source, "used"))
        .state,
    ).toBe("run");
    expect(
      unitCoverage(index.scripts, "lib/index.js", source.length, functionUnit(source, "unused"))
        .state,
    ).toBe("not-run");
  });

  it("has nothing to say about a package the run never loaded", () => {
    const root = temp();
    const { appDir, file } = installedApp(root);
    const coverageDir = join(root, "coverage");
    mkdirSync(coverageDir, { recursive: true });

    runNode(appDir, coverageDir, `require("node:path").join("a", "b");`);

    const index = indexCoverage(coverageDir, "dep", appDir);
    expect(index.scripts.has("lib/index.js")).toBe(false);
    expect(
      unitCoverage(
        index.scripts,
        "lib/index.js",
        DEP_SOURCE.length,
        functionUnit(DEP_SOURCE, "used"),
      ).state,
    ).toBe("unknown");
    expect(existsSync(file)).toBe(true);
  });
});
