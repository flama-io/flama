/**
 * Reading the declarations of a package that ships types only.
 *
 * A type-only package is not a module you can require, so its surface is read
 * ambiently: `declare module "node:fs" { … }` blocks and `declare var Buffer`
 * are what an app actually sees when it writes `import { readFile } from
 * "node:fs"` or uses `Buffer` with no import at all. Reading them by module
 * resolution would find nothing and return an empty surface, which looks exactly
 * like "this package declares nothing" — the worst possible wrong answer, since
 * every verdict built on it would be wrong.
 *
 * These tests fix the two things that decide whether the surface can be trusted:
 *
 * - the reference closure is followed, and a declaration file pulled in by
 *   `/// <reference path="..." />` is read as if it were the entry point;
 * - a target that cannot be read is *said*, never quietly dropped.
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";
import { Project } from "ts-morph";

import { ambientExportName, GLOBAL_EXPORT_PREFIX } from "./ambient-names.js";
import { readAmbientSurface, referenceTargets } from "./ambient-surface.js";

/** Scratch directories created here, removed once the tests are done. */
const created: string[] = [];

afterAll(() => {
  for (const dir of created) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A scratch directory that removes itself afterwards. */
function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
  created.push(dir);
  return dir;
}

/** Writes a package's declaration files into a scratch directory. */
function writePackage(dir: string, files: Readonly<Record<string, string>>): string {
  const root = join(dir, "node_modules", "the-package");
  for (const [name, text] of Object.entries(files)) {
    const target = join(root, name);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, text);
  }
  return root;
}

/** Reads a package's declarations from its entry file, ambiently. */
function readFrom(packageRoot: string, entry: string) {
  // The compiler options come from a real tsconfig, exactly as the extractor
  // supplies them: without a lib behind the project the checker cannot even
  // render `number`, and every declaration would be reported unreadable.
  const dir = dirname(packageRoot);
  const entryPath = join(packageRoot, entry);
  const tsconfigPath = join(dir, "tsconfig.json");
  writeFileSync(
    tsconfigPath,
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          noEmit: true,
          skipLibCheck: true,
        },
        files: [entryPath],
      },
      null,
      2,
    ),
    "utf8",
  );
  const project = new Project({ tsConfigFilePath: tsconfigPath });
  // The compiler object, not ts-morph's wrapper: the ambient reader renders types
  // through the TypeScript checker it is handed, and the wrapper cannot.
  return readAmbientSurface(
    project,
    [entryPath],
    project.getTypeChecker().compilerObject,
    packageRoot,
  );
}

/** The names a surface declares. */
function namesOf(surface: { readonly exports: readonly { readonly name: string }[] }): string[] {
  return surface.exports.map((api) => api.name);
}

describe("the ambient surface of a declaration-only package", () => {
  it("reads ambient modules and globals from the whole reference closure", () => {
    const dir = scratch("ambient-closure");
    // An index that only pulls in the real files: nothing but directives, which
    // is the shape of the index of a large hand-written type package.
    const root = writePackage(dir, {
      "package.json": JSON.stringify({ name: "the-package", types: "./index.d.ts" }),
      "index.d.ts": '/// <reference path="./globals.d.ts" />\n/// <reference path="./fs.d.ts" />\n',
      "globals.d.ts": "declare var Buffer: { readonly byteLength: number };\n",
      "fs.d.ts":
        'declare module "node:fs" {\n  export function readFile(path: string): string;\n}\n',
    });

    const surface = readFrom(root, "index.d.ts");

    // All three files were reached, and what they declare is in the surface under
    // the names an app's import — or an app's lack of one — resolves to.
    expect([...surface.files].sort()).toEqual(["fs.d.ts", "globals.d.ts", "index.d.ts"]);
    expect(namesOf(surface)).toContain(ambientExportName("node:fs", "readFile"));
    expect(namesOf(surface)).toContain(`${GLOBAL_EXPORT_PREFIX}Buffer`);
    // Nothing was unread, so nothing is reported as missing.
    expect(surface.unread).toEqual([]);
    expect(surface.skipped).toEqual([]);
  });

  it("reports a declaration file it could not read instead of a small surface", () => {
    const dir = scratch("ambient-unreadable");
    const missing = join(dir, "not-shipped.d.ts");
    const root = writePackage(dir, {
      "package.json": JSON.stringify({ name: "the-package", types: "./index.d.ts" }),
      // The second target is a file that was never published with the package.
      "index.d.ts":
        '/// <reference path="./declared.d.ts" />\n' +
        `/// <reference path="${missing}" />\n` +
        "declare var Buffer: { readonly byteLength: number };\n",
      "declared.d.ts": 'declare module "declared-module" {\n  export const value: number;\n}\n',
    });

    const surface = readFrom(root, "index.d.ts");

    // The part that was readable is still reported...
    expect(namesOf(surface)).toContain("declared-module::value");
    expect(namesOf(surface)).toContain(`${GLOBAL_EXPORT_PREFIX}Buffer`);
    // ...and the missing part is named as an unreadable type, rather than dropped
    // so the surface looks merely small.
    expect(surface.unread).toEqual([missing]);
    expect(surface.skipped).toEqual([
      {
        kind: "unreadable-type",
        name: missing,
        detail:
          "a declaration file this package references could not be read, so its declarations are missing from the surface",
      },
    ]);
  });

  it("reads the directives of a file that has no statement to carry them", () => {
    const project = new Project({ useInMemoryFileSystem: true });
    const source = project.createSourceFile(
      "only-directives.d.ts",
      '/// <reference path="./a.d.ts" />\n/// <reference path="./b.d.ts" />\n',
    );

    // A file of nothing but directives has zero statements, so reading the first
    // statement's leading trivia — the obvious way in — finds nothing at all, and
    // the whole package would look empty.
    expect(source.getStatements()).toHaveLength(0);
    expect(referenceTargets(source)).toEqual(["./a.d.ts", "./b.d.ts"]);
  });

  it("ignores a reference written after the first declaration", () => {
    const project = new Project({ useInMemoryFileSystem: true });
    const source = project.createSourceFile(
      "late-reference.d.ts",
      "declare var Buffer: { readonly byteLength: number };\n" +
        '/// <reference path="./a.d.ts" />\n',
    );

    // TypeScript only reads directives from the leading trivia, and neither does
    // this: a reference the compiler ignores is not a file the package pulls in.
    expect(referenceTargets(source)).toEqual([]);
  });
});
