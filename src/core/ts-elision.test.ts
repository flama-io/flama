/**
 * Tests for import elision.
 *
 * The whole reachability answer for a type-only package rests on this module
 * saying "this import emits nothing", so the tests are the shapes that decide
 * it: what the compiler always drops, what it always keeps, and the cases where
 * the safe answer is to keep an import that might have been droppable.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { Project } from "ts-morph";

import { elidedImportLines } from "./ts-elision.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** The elided import lines of a file written from these source lines. */
function elided(source: string | readonly string[]): number[] {
  const text = typeof source === "string" ? source : source.join("\n");
  const root = mkdtempSync(join(tmpdir(), "flama-elision-"));
  tempDirs.push(root);
  const path = join(root, "file.ts");
  writeFileSync(path, text, "utf8");
  const project = new Project({ useInMemoryFileSystem: false, skipAddingFilesFromTsConfig: true });
  return [...elidedImportLines(project.addSourceFileAtPath(path))].sort(
    (left, right) => left - right,
  );
}

describe("elidedImportLines", () => {
  it("drops an import type whatever the compiler options say", () => {
    const lines = elided(
      [
        'import type { Widget } from "widgets";',
        'import { type Widget } from "shapes";',
        "export type Kind = Widget | Shape;",
        "type Shape = number;",
        "",
      ].join("\n"),
    );
    expect(lines).toEqual([1, 2]);
  });

  it("elides nothing from an import written for its effects", () => {
    // No bindings, so nothing to erase: this is the import a side-effectful
    // package upgrade could break.
    expect(elided(['import "polyfills";', 'import "./setup.js";', ""])).toEqual([]);
    expect(elided([""])).toEqual([]);
  });

  it("drops an import whose bindings are all used as types", () => {
    const lines = elided(
      [
        'import { type Widget, type Kind } from "widgets";',
        "export type Kinds = Kind[];",
        "type Widget = { id: string };",
        "type Kind = string;",
        "",
      ].join("\n"),
    );
    expect(lines).toEqual([1]);
  });

  it("keeps an import that is also used as a value, or partly so", () => {
    const source = [
      'import { type Widget, makeWidget } from "widgets";',
      'import type * as Shapes from "shapes";',
      "export const w = makeWidget();",
      "type Widget = { id: string };",
      "type Shapes = number;",
      "",
    ].join("\n");
    // Line 3 is mixed: the `Widget` binding is erased, `makeWidget` is not.
    expect(elided(source)).toEqual([2]);
  });

  it("keeps a binding a class extends, which is a value that runs", () => {
    const source = [
      'import { Base } from "base";',
      'import { Type } from "types-only";',
      "export class Thing extends Base {}",
      "type Other = Type;",
      "type Type = string;",
      "",
    ].join("\n");
    expect(elided(source)).toEqual([2]);
  });

  it("drops an unused default import and keeps a namespace import it uses", () => {
    // Nothing here names a value, so the compiler emits nothing: an unused
    // import is not a load whatever it is bound to.
    expect(
      elided(['import widgets, { type Kind } from "widgets";', "type Kind = string;", ""]),
    ).toEqual([1]);
    // A namespace used in a value position stays.
    expect(
      elided(['import * as widgets from "widgets";', "export const w = widgets.make();", ""]),
    ).toEqual([]);
  });

  it("elides nothing from a file with a syntax error in it", () => {
    // The elision of a file that does not parse cannot be decided, so every
    // import in it counts as loaded.
    expect(elided(["import widgets from 'widgets';", "export const broken = ("])).toEqual([]);
  });
});
