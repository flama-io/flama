import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { indexCoverage, packageRelative, unitCoverage } from "./coverage-v8.js";
import type { CodeUnit } from "../types.js";

const tempDirs: string[] = [];

/** A coverage directory holding `dumps`, named the way Node names its files. */
function coverageDir(dumps: readonly unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), "coverage-v8-"));
  tempDirs.push(dir);
  dumps.forEach((dump, index) => {
    mkdirSync(join(dir, `sub-${index}`), { recursive: true });
    writeFileSync(
      join(dir, `sub-${index}`, `coverage-${index}.json`),
      typeof dump === "string" ? dump : JSON.stringify(dump),
      "utf8",
    );
  });
  return dir;
}

/**
 * A dump as Node writes it, for a file at `path` inside `node_modules/lib`.
 *
 * `top` overrides the module's top-level entry: `{ count }` for a count to
 * report, `"none"` to leave the entry out entirely (the shape a dump has when
 * only part of a file's coverage was written).
 */
function dump(
  path: string,
  script: string,
  ranges: readonly { start: number; end: number; count: number }[],
  top: { readonly count: number } | "none" = { count: 1 },
): unknown {
  const topLevel =
    top === "none"
      ? []
      : [
          {
            functionName: "",
            isBlockFunction: false,
            ranges: [{ startOffset: 0, endOffset: script.length, count: top.count }],
          },
        ];
  return {
    result: [
      {
        scriptId: "1",
        url: pathToFileURL(path).href,
        functions: [
          ...topLevel,
          ...ranges.map((range) => ({
            functionName: "fn",
            isBlockFunction: false,
            ranges: [{ startOffset: range.start, endOffset: range.end, count: range.count }],
          })),
        ],
      },
    ],
  };
}

function unit(text: string, startOffset: number): CodeUnit {
  return {
    kind: "function",
    name: "fn",
    startOffset,
    endOffset: startOffset + text.length,
    startLine: 1,
    endLine: 1,
    text,
  };
}

function topLevelUnit(text: string): CodeUnit {
  return {
    kind: "top-level",
    name: undefined,
    startOffset: 0,
    endOffset: text.length,
    startLine: 1,
    endLine: 4,
    text,
  };
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("V8 coverage of a package", () => {
  it("finds the package's own files inside the run", () => {
    const path = join("/tmp/app", "node_modules", "lib", "dist", "index.js");

    expect(packageRelative(path, "lib")).toBe(["dist", "index.js"].join("/"));
  });

  it("refuses a file that is not inside the package it asks about", () => {
    expect(packageRelative("/tmp/app/node_modules/other/index.js", "lib")).toBeUndefined();
    expect(packageRelative("/tmp/app/src/index.js", "lib")).toBeUndefined();
  });

  it("counts a unit whose range executed at least once", () => {
    const script = "function fn() { return 1; }\n";
    const path = join("/tmp/app", "node_modules", "lib", "index.js");
    const index = indexCoverage(
      coverageDir([dump(path, script, [{ start: 0, end: script.length, count: 3 }])]),
      "lib",
      "/tmp/app",
    );

    expect(unitCoverage(index.scripts, "index.js", script.length, unit(script, 0))).toEqual({
      state: "run",
    });
  });

  it("says so plainly when the file was recorded but the unit did not run", () => {
    const script = "function fn() { return 1; }\n";
    const path = join("/tmp/app", "node_modules", "lib", "index.js");
    const index = indexCoverage(
      coverageDir([dump(path, script, [{ start: 0, end: 5, count: 3 }])]),
      "lib",
      "/tmp/app",
    );

    expect(unitCoverage(index.scripts, "index.js", script.length, unit(script, 10))).toEqual({
      state: "not-run",
    });
  });

  it("counts a zero count as not having run", () => {
    const script = "function fn() { return 1; }\n";
    const path = join("/tmp/app", "node_modules", "lib", "index.js");
    const index = indexCoverage(
      coverageDir([dump(path, script, [{ start: 0, end: script.length, count: 0 }])]),
      "lib",
      "/tmp/app",
    );

    expect(unitCoverage(index.scripts, "index.js", script.length, unit(script, 0))).toEqual({
      state: "not-run",
    });
  });

  it("treats a package the run never touched as unknown, not as absent", () => {
    const index = indexCoverage(coverageDir([]), "lib", "/tmp/app");

    expect(index.scripts.size).toBe(0);
    expect(index.readable).toBe(0);
    expect(index.unreadable).toBe(0);
    expect(unitCoverage(index.scripts, "index.js", 10, unit("x", 0)).state).toBe("unknown");
  });

  it("refuses offsets from source that is not the source it read", () => {
    const script = "function fn() { return 1; }\n";
    const bundled = "function fn(){return 1}function other(){return 2}";
    const path = join("/tmp/app", "node_modules", "lib", "index.js");
    const index = indexCoverage(
      coverageDir([dump(path, bundled, [{ start: 0, end: bundled.length, count: 1 }])]),
      "lib",
      "/tmp/app",
    );

    const verdict = unitCoverage(index.scripts, "index.js", script.length, unit(script, 0));

    expect(verdict.state).toBe("unknown");
    expect(verdict.why).toContain("not the");
  });

  it("merges the dumps of several processes", () => {
    const script = "function a() { return 1; }\nfunction b() { return 2; }\n";
    const path = join("/tmp/app", "node_modules", "lib", "index.js");
    const dir = mkdtempSync(join(tmpdir(), "coverage-merged-"));
    tempDirs.push(dir);
    // One process ran `a`, the other ran `b`.
    writeFileSync(
      join(dir, "a.json"),
      JSON.stringify(dump(path, script, [{ start: 0, end: 10, count: 1 }])),
      "utf8",
    );
    writeFileSync(
      join(dir, "b.json"),
      JSON.stringify(dump(path, script, [{ start: 26, end: 40, count: 1 }])),
      "utf8",
    );

    const index = indexCoverage(dir, "lib", "/tmp/app");

    expect(index.readable).toBe(2);
    expect(unitCoverage(index.scripts, "index.js", script.length, unit(script, 0)).state).toBe(
      "run",
    );
    expect(unitCoverage(index.scripts, "index.js", script.length, unit(script, 26)).state).toBe(
      "run",
    );
    expect(unitCoverage(index.scripts, "index.js", script.length, unit(script, 50)).state).toBe(
      "not-run",
    );
  });

  it("answers a top-level unit from the module's top level range", () => {
    // V8 records no smaller range for a top-level statement, so the module's top
    // level is the only evidence there is. Reporting a change to it as `NOT run`
    // when the module loaded would be reporting a run as a miss.
    const script = 'const VERSION = "1.0.0";\nfunction fn() { return 1; }\n';
    const path = join("/tmp/app", "node_modules", "lib", "index.js");
    const index = indexCoverage(
      coverageDir([dump(path, script, [{ start: 20, end: script.length - 1, count: 0 }])]),
      "lib",
      "/tmp/app",
    );

    expect(unitCoverage(index.scripts, "index.js", script.length, topLevelUnit(script))).toEqual({
      state: "run",
    });
    // The same range must not make the function a run: it covers the whole file.
    expect(unitCoverage(index.scripts, "index.js", script.length, unit(script, 20))).toEqual({
      state: "not-run",
    });
  });

  it("says a module whose top level never ran left its top-level code unrun", () => {
    const script = 'const VERSION = "1.0.0";\nfunction fn() { return 1; }\n';
    const path = join("/tmp/app", "node_modules", "lib", "index.js");
    const index = indexCoverage(
      coverageDir([dump(path, script, [], { count: 0 })]),
      "lib",
      "/tmp/app",
    );

    expect(unitCoverage(index.scripts, "index.js", script.length, topLevelUnit(script))).toEqual({
      state: "not-run",
    });
  });

  it("cannot claim a top-level unit ran when the dump has no top level", () => {
    const script = 'const VERSION = "1.0.0";\nfunction fn() { return 1; }\n';
    const path = join("/tmp/app", "node_modules", "lib", "index.js");
    const index = indexCoverage(coverageDir([dump(path, script, [], "none")]), "lib", "/tmp/app");

    const verdict = unitCoverage(index.scripts, "index.js", script.length, topLevelUnit(script));

    expect(verdict.state).toBe("unknown");
    expect(verdict.why).toContain("not its top level");
  });

  it("counts a top level that ran in one process as run overall", () => {
    const script = 'const VERSION = "1.0.0";\n';
    const path = join("/tmp/app", "node_modules", "lib", "index.js");
    const dir = mkdtempSync(join(tmpdir(), "coverage-toplevel-"));
    tempDirs.push(dir);
    writeFileSync(
      join(dir, "a.json"),
      JSON.stringify(dump(path, script, [], { count: 0 })),
      "utf8",
    );
    writeFileSync(
      join(dir, "b.json"),
      JSON.stringify(dump(path, script, [], { count: 1 })),
      "utf8",
    );

    const index = indexCoverage(dir, "lib", "/tmp/app");

    expect(unitCoverage(index.scripts, "index.js", script.length, topLevelUnit(script))).toEqual({
      state: "run",
    });
  });

  it("reads recorded offsets as code units, not bytes", () => {
    // A source with anything non-ASCII is longer in bytes than in UTF-16 code
    // units. The offsets in a dump and the offsets of the scanner are both code
    // units; treating them as bytes would make every non-ASCII file fail its
    // length check and read as unmapped forever.
    const script = 'const GREETING = "héllo — 世界 🎉";\nmodule.exports = { GREETING };\n';
    expect(Buffer.byteLength(script, "utf8")).toBeGreaterThan(script.length);
    const path = join("/tmp/app", "node_modules", "lib", "index.js");
    // Node reports the source's length in code units, which is what a length
    // check against the file has to be compared to.
    const index = indexCoverage(coverageDir([dump(path, script, [])]), "lib", "/tmp/app");

    expect(index.scripts.get("index.js")?.length).toBe(script.length);
    expect(unitCoverage(index.scripts, "index.js", script.length, topLevelUnit(script))).toEqual({
      state: "run",
    });
  });

  it("counts a dump it cannot read as unreadable rather than as nothing", () => {
    const dir = coverageDir(["{ this is not json"]);

    const index = indexCoverage(dir, "lib", "/tmp/app");

    expect(index.readable).toBe(0);
    expect(index.unreadable).toBe(1);
  });

  it("ignores the run's own modules", () => {
    const path = join("/tmp/app", "node_modules", "lib", "index.js");
    const notAFile = {
      result: [{ scriptId: "2", url: "node:internal/process/task_queues", functions: [] }],
    };

    const index = indexCoverage(coverageDir([notAFile, dump(path, "x", [])]), "lib", "/tmp/app");

    expect([...index.scripts.keys()]).toEqual(["index.js"]);
  });
});
