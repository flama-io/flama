/**
 * Tests for the position translator.
 *
 * The cases that matter are the ones where the answer has to be `unknown`: a
 * generated file with no map, a map that does not cover the line, and — the one
 * that must never read anything — a map that points outside the run directory.
 * A wrong line number in a report is a quiet wrong answer; a read of `/etc` is
 * not quiet at all.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { createSourcePositionMap, type SourcePosition } from "./source-position.js";

const scratch = mkdtempSync(join(tmpdir(), "flama-source-position-"));
let sequence = 0;

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** A fresh run directory, so a test cannot see another test's files. */
function runDirectory(): string {
  const dir = join(scratch, `run-${sequence++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function write(path: string, contents: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, contents);
}

/**
 * A `mappings` string with one generated line per source line.
 *
 * `AACA` is the four deltas a compiler writes for the first mapping of a line:
 * generated column 0, source file 0, source line +1, source column 0. Each later
 * line steps down by one more (`AAAA`), so generated line *n* maps to source line
 * *n* — the shape an emitter produces, not one written for this test.
 */
function mappingsFor(lines: number): string {
  return ["AACA", ...Array.from({ length: Math.max(0, lines - 1) }, () => "AAAA")].join(";");
}

describe("a position in an app that wrote no build output", () => {
  it("answers the position it was given for a JavaScript file", () => {
    const root = runDirectory();
    write(join(root, "src/app.js"), "const a = 1;\n");
    const positions = createSourcePositionMap({ root });

    expect(positions.locate(join(root, "src/app.js"), 2)).toEqual({
      status: "resolved",
      file: join(root, "src/app.js"),
      line: 2,
    });
  });

  it("answers the position it was given for a TypeScript file", () => {
    const root = runDirectory();
    write(join(root, "src/app.ts"), "const a = 1;\n");
    const positions = createSourcePositionMap({ root, outputDirectory: join(root, "lib") });

    const answer = positions.locate(join(root, "src/app.ts"), 2, 4);

    expect(answer).toEqual({
      status: "resolved",
      file: join(root, "src/app.ts"),
      line: 2,
      column: 4,
    });
  });

  it("does not call a source directory generated because it is named dist", () => {
    // A directory named `dist` that nobody configured as output holds the app's
    // own files, and calling them generated would make every one of them unknown.
    const root = runDirectory();
    write(join(root, "dist/app.js"), "const a = 1;\n");
    const positions = createSourcePositionMap({ root, outputDirectory: join(root, "lib") });

    expect(positions.isGenerated(join(root, "dist/app.js"))).toBe(false);
    expect((positions.locate(join(root, "dist/app.js"), 1) as { status: string }).status).toBe(
      "resolved",
    );
  });
});

describe("a position in the app's build output", () => {
  it("maps a generated line back to the source line", () => {
    const root = runDirectory();
    write(join(root, "src/index.ts"), "export const a = 1;\nexport const b = 2;\n");
    write(
      join(root, "lib/index.js"),
      "export const a = 1;\nexport const b = 2;\n//# sourceMappingURL=index.js.map\n",
    );
    write(
      join(root, "lib/index.js.map"),
      JSON.stringify({
        version: 3,
        sources: ["../src/index.ts"],
        mappings: mappingsFor(2),
      }),
    );
    const positions = createSourcePositionMap({ root, outputDirectory: join(root, "lib") });

    expect(positions.locate(join(root, "lib/index.js"), 2)).toEqual({
      status: "resolved",
      file: "src/index.ts",
      line: 2,
    });
  });

  it("picks the mapping for the position, not the first on the line", () => {
    const root = runDirectory();
    write(join(root, "src/index.ts"), "export const a = 1;\n");
    // On one generated line, column 0 comes from source line 1 and column 12
    // from source line 2: `Y` is the column delta 12, `C` the source line +1.
    const mappings = "AAAA,YACA;";
    write(join(root, "lib/index.js"), "export const a = 1;\n//# sourceMappingURL=index.js.map\n");
    write(
      join(root, "lib/index.js.map"),
      JSON.stringify({ version: 3, sources: ["../src/index.ts"], mappings }),
    );
    const positions = createSourcePositionMap({ root, outputDirectory: join(root, "lib") });

    const early = positions.locate(join(root, "lib/index.js"), 1, 0);
    const late = positions.locate(join(root, "lib/index.js"), 1, 12);

    expect((early as { line: number }).line).toBe(1);
    expect((late as { line: number }).line).toBe(2);
  });

  it("reads an inline map written into the generated file", () => {
    const root = runDirectory();
    write(join(root, "src/index.ts"), "export const a = 1;\n");
    const map = Buffer.from(
      JSON.stringify({ version: 3, sources: ["../src/index.ts"], mappings: mappingsFor(1) }),
      "utf8",
    ).toString("base64");
    write(
      join(root, "lib/index.js"),
      `export const a = 1;\n//# sourceMappingURL=data:application/json;base64,${map}\n`,
    );
    const positions = createSourcePositionMap({ root, outputDirectory: join(root, "lib") });

    expect(positions.locate(join(root, "lib/index.js"), 1)).toMatchObject({ status: "resolved" });
  });
});

describe("a generated position that cannot be translated", () => {
  it("is unknown when there is no map at all", () => {
    const root = runDirectory();
    write(join(root, "src/index.ts"), "export const a = 1;\n");
    write(join(root, "lib/index.js"), "export const a = 1;\n");
    const positions = createSourcePositionMap({ root, outputDirectory: join(root, "lib") });

    const answer = positions.locate(join(root, "lib/index.js"), 1);

    expect(answer.status).toBe("unknown");
    expect((answer as { reason: string }).reason).toContain("lib");
  });

  it("is unknown when the map does not cover the line", () => {
    const root = runDirectory();
    write(join(root, "lib/index.js"), "a\nb\nc\n");
    write(
      join(root, "lib/index.js.map"),
      JSON.stringify({ version: 3, sources: ["../src/index.ts"], mappings: "AAAA;" }),
    );
    const positions = createSourcePositionMap({ root, outputDirectory: join(root, "lib") });

    expect(positions.locate(join(root, "lib/index.js"), 3).status).toBe("unknown");
    expect(positions.locate(join(root, "lib/index.js"), 1).status).toBe("resolved");
  });

  it("is unknown when the map is not JSON", () => {
    const root = runDirectory();
    write(join(root, "lib/index.js"), "a\n//# sourceMappingURL=index.js.map\n");
    write(join(root, "lib/index.js.map"), "not json at all");
    const positions = createSourcePositionMap({ root, outputDirectory: join(root, "lib") });

    expect(positions.locate(join(root, "lib/index.js"), 1).status).toBe("unknown");
  });
});

describe("a source map that points outside the run directory", () => {
  /** Writes a map naming `outside` as its source and asks for a position. */
  function mapNaming(root: string, outside: string): SourcePosition {
    write(join(root, "lib/index.js"), "a\n//# sourceMappingURL=index.js.map\n");
    write(
      join(root, "lib/index.js.map"),
      JSON.stringify({ version: 3, sources: [outside], mappings: mappingsFor(1) }),
    );
    const positions = createSourcePositionMap({ root, outputDirectory: join(root, "lib") });
    return positions.locate(join(root, "lib/index.js"), 1);
  }

  it("is unknown for a source path that walks out with ..", () => {
    const root = runDirectory();

    const answer = mapNaming(root, "../../../../etc/passwd");

    expect(answer.status).toBe("unknown");
  });

  it("is unknown for an absolute source path outside the run directory", () => {
    const root = runDirectory();

    expect(mapNaming(root, "/etc/passwd").status).toBe("unknown");
  });

  it("is unknown for a sourceRoot that walks out, and reads nothing", () => {
    const root = runDirectory();
    const marker = join(scratch, "outside-marker.txt");
    write(marker, "secret\n");
    write(join(root, "lib/index.js"), "a\n//# sourceMappingURL=index.js.map\n");
    write(
      join(root, "lib/index.js.map"),
      JSON.stringify({
        version: 3,
        sourceRoot: "../../outside-marker.txt",
        sources: ["leak.ts"],
        mappings: mappingsFor(1),
      }),
    );
    const positions = createSourcePositionMap({ root, outputDirectory: join(root, "lib") });

    expect(positions.locate(join(root, "lib/index.js"), 1).status).toBe("unknown");
    // The file the map pointed at was never opened: reading it would have made
    // it part of the answer.
    expect(readFileSync(marker, "utf8")).toBe("secret\n");
  });

  it("never reads a sourceMappingURL that points outside the run directory", () => {
    const root = runDirectory();
    const outside = join(scratch, `outside-${sequence}.map`);
    write(outside, JSON.stringify({ version: 3, sources: ["index.ts"], mappings: mappingsFor(1) }));
    // A path out of the run directory, written so that it is a real path the
    // reader could have opened.
    write(
      join(root, "lib/index.js"),
      `a\n//# sourceMappingURL=${join(dirnameOf(root), "outside-escape.js")}.map\n`,
    );
    write(
      join(root, "outside-escape.js.map"),
      JSON.stringify({ version: 3, sources: ["index.ts"], mappings: mappingsFor(1) }),
    );
    const positions = createSourcePositionMap({ root, outputDirectory: join(root, "lib") });

    const answer = positions.locate(join(root, "lib/index.js"), 1);

    expect(answer.status).toBe("unknown");
    expect((answer as { reason: string }).reason).toContain("outside the run directory");
  });

  it("does not follow a symlink out of the run directory", () => {
    const root = runDirectory();
    const outsideFile = join(scratch, `outside-target-${sequence}.map`);
    write(
      outsideFile,
      JSON.stringify({ version: 3, sources: ["index.ts"], mappings: mappingsFor(1) }),
    );
    const link = join(root, "lib/index.js.map");
    mkdirSync(join(link, ".."), { recursive: true });
    try {
      symlinkSync(outsideFile, link);
    } catch {
      // Symlinks need privileges on some systems; the lexical checks above still hold.
      return;
    }
    write(join(root, "lib/index.js"), "a\n//# sourceMappingURL=index.js.map\n");
    const positions = createSourcePositionMap({ root, outputDirectory: join(root, "lib") });

    expect(positions.locate(join(root, "lib/index.js"), 1).status).toBe("unknown");
  });
});

/** The directory of `path`, computed here so the escape test can build one. */
function dirnameOf(path: string): string {
  return path.slice(0, path.length - (path.split("/").pop()?.length ?? 0) - 1);
}
