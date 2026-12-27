import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { changedUnits, changedUnparsedFiles } from "./coverage-diff.js";
import { scanPackage } from "./coverage-source.js";

const tempDirs: string[] = [];

/** Scan `files` as a package with the given manifest. */
function version(files: Record<string, string>): ReturnType<typeof scanPackage> {
  const dir = mkdtempSync(join(tmpdir(), "coverage-diff-"));
  tempDirs.push(dir);
  for (const [path, text] of Object.entries(files)) {
    const target = join(dir, path);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, text, "utf8");
  }
  return scanPackage(dir);
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const MANIFEST = '{"name":"p","version":"1.0.0"}\n';

function summarise(base: Record<string, string> | undefined, current: Record<string, string>) {
  return changedUnits(
    base === undefined ? undefined : version({ "package.json": MANIFEST, ...base }),
    version({ "package.json": MANIFEST, ...current }),
  ).map((change) => `${change.file}:${change.change}:${change.name ?? "top-level"}@${change.line}`);
}

/** The same pair, asked which files could not be parsed. */
function unparsedOf(base: Record<string, string> | undefined, current: Record<string, string>) {
  return changedUnparsedFiles(
    base === undefined ? undefined : version({ "package.json": MANIFEST, ...base }),
    version({ "package.json": MANIFEST, ...current }),
  );
}

describe("which changed files could not be parsed", () => {
  const BROKEN = "export function a( {\n";

  it("has nothing to say about a parseable pair", () => {
    expect(
      unparsedOf(
        { "lib.js": "export function a() {}\n" },
        { "lib.js": "export function b() {}\n" },
      ),
    ).toEqual([]);
  });

  it("reports a file that arrived unreadable", () => {
    const found = unparsedOf(
      { "lib.js": "export function a() {}\n" },
      { "lib.js": "export function a() {}\n", "lib/broken.js": BROKEN },
    );

    expect(found).toHaveLength(1);
    expect(found[0]?.file).toBe("lib/broken.js");
    expect(found[0]?.change).toBe("added");
    expect(found[0]?.error.length).toBeGreaterThan(0);
  });

  it("reports a file that was edited while unreadable", () => {
    expect(
      unparsedOf(
        { "lib/broken.js": BROKEN },
        { "lib/broken.js": `${BROKEN}export function b( {\n` },
      )[0]?.change,
    ).toBe("modified");
  });

  it("stays quiet when both versions hold the same unreadable file", () => {
    // Nothing changed in it, so the coverage check has nothing to say either.
    expect(unparsedOf({ "lib/broken.js": BROKEN }, { "lib/broken.js": BROKEN })).toEqual([]);
  });

  it("reports a file that left unreadable", () => {
    expect(unparsedOf({ "lib/broken.js": BROKEN }, {})[0]?.change).toBe("removed");
  });
});

describe("which units a version changed", () => {
  it("reports nothing when the two versions are the same code", () => {
    expect(
      summarise(
        { "lib.js": "export function a() { return 1; }\n" },
        { "lib.js": "export function a() { return 1; }\n" },
      ),
    ).toEqual([]);
  });

  it("does not care how the code is laid out", () => {
    expect(
      summarise(
        { "lib.js": "export function a() {\n  return 1;\n}\n" },
        { "lib.js": "export function a() {\n  return   1;\n}\n" },
      ),
    ).toEqual([]);
  });

  it("names a modified function once, at the new version's line", () => {
    const before = { "lib.js": "export function a() {\n  return 1;\n}\n" };
    const after = { "lib.js": "export function a() {\n  return 2;\n}\n" };

    expect(summarise(before, after)).toEqual(["lib.js:modified:a@1"]);
  });

  it("leaves the functions below an inserted one alone", () => {
    const before = { "lib.js": "export function a() {}\nexport function b() {}\n" };
    const after = {
      "lib.js": "export function a() {}\nexport function inserted() {}\nexport function b() {}\n",
    };

    expect(summarise(before, after)).toEqual(["lib.js:added:inserted@2"]);
  });

  it("reads a modified top-level statement as one removed and one added unit", () => {
    const changes = summarise(
      { "lib.js": "export const shared = 1;\n" },
      { "lib.js": "export const shared = 2;\n" },
    );

    // Both halves name the same line, so the two read as a pair however they are
    // ordered within it.
    expect(changes.sort()).toEqual(["lib.js:added:top-level@1", "lib.js:removed:top-level@1"]);
  });

  it("tells two functions of the same name apart by their place in the file", () => {
    const before = {
      "lib.js": "export function run() { return 1; }\nexport function stop() { return 2; }\n",
    };
    const after = {
      "lib.js": "export function run() { return 9; }\nexport function stop() { return 2; }\n",
    };

    expect(summarise(before, after)).toEqual(["lib.js:modified:run@1"]);
  });

  it("reports a file that only one version has", () => {
    expect(summarise(undefined, { "lib.js": "export function a() {}\n" })).toEqual([
      "lib.js:added:a@1",
    ]);
    expect(summarise({ "lib.js": "export function a() {}\n" }, {})).toEqual(["lib.js:removed:a@1"]);
  });

  it("reports the file a unit lives in and the line a reader would open", () => {
    const current = version({
      "package.json": MANIFEST,
      "lib/deep.js": "\n\nexport function a() {\n  return 1;\n}\n",
    });

    const change = changedUnits(undefined, current)[0];

    expect(change?.file).toBe("lib/deep.js");
    expect(change?.line).toBe(3);
    expect(change?.unit.startLine).toBe(3);
  });
});
