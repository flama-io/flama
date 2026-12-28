/**
 * Tests for sorting compile errors into new / already there / gone.
 *
 * The fixture app is the same source in both runs; only the installed packages
 * differ, and they genuinely differ: one test asserts that the declarations the
 * two runs read are not the same file contents. Without that, a broken
 * substitution would silently compare an app with itself and every diff would be
 * empty.
 *
 * Every verdict here is checked against a specific case: a parameter type change
 * that breaks the call (with the old and new type of the changed symbol), an error
 * that is there before and after, two changed packages where only one of them can
 * be linked to an error, a type change that breaks nothing, and an error inside a
 * package's own declaration file.
 */

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { compileApp, type TsCompileError, type TsCompileOutcome } from "./ts-compile.js";
import {
  changedSymbolTypes,
  compareReadings,
  oldTypeQuestions,
  readBaseSide,
  readTargetSide,
  type NewCompileError,
} from "./ts-compile-diff.js";

const FIXTURES = resolve(import.meta.dirname, "../../tests/fixtures/ts-compile");

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface Side {
  readonly appDir: string;
  readonly result: TsCompileOutcome;
}

/** A copy of the fixture app with the given package versions installed. */
function side(packages: Readonly<Record<string, string>>): Side {
  const appDir = mkdtempSync(join(tmpdir(), "flama-diff-side-"));
  tempDirs.push(appDir);
  cpSync(join(FIXTURES, "app"), appDir, { recursive: true });
  for (const [name, version] of Object.entries(packages)) {
    cpSync(join(FIXTURES, `${name}-${version}`), join(appDir, "node_modules", name), {
      recursive: true,
    });
  }
  const outcome = compileApp({ appDir });
  expect(outcome.status, `the fixture side should typecheck: ${appDir}`).toBe("compiled");
  return { appDir, result: outcome };
}

const ALL_V1 = { widget: "v1", other: "v1", quiet: "v1" };
const ALL_V2 = { widget: "v2", other: "v2", quiet: "v2" };

/**
 * An app importing a package whose declarations ship as `@types/*`.
 *
 * The app writes `import ... from "shop"` and the lockfile names
 * `@types/shop`, so nothing in the error text names the package either: a member
 * that is gone produces TS2305, which has no symbol to resolve. The only thing
 * left to link the error with is the module the statement imports.
 */
function typesOnlySide(version: "v1" | "v2"): Side {
  const appDir = mkdtempSync(join(tmpdir(), "flama-diff-typesonly-"));
  tempDirs.push(appDir);
  cpSync(join(FIXTURES, "module-link", "app"), appDir, { recursive: true });
  cpSync(
    join(FIXTURES, "module-link", `types-${version}`, "@types", "shop"),
    join(appDir, "node_modules", "@types", "shop"),
    { recursive: true },
  );
  const outcome = compileApp({ appDir });
  expect(outcome.status, `the fixture side should typecheck: ${appDir}`).toBe("compiled");
  return { appDir, result: outcome };
}

function errorsOf(outcome: TsCompileOutcome): readonly TsCompileError[] {
  expect(outcome.status).toBe("compiled");
  return outcome.status === "compiled" ? outcome.errors : [];
}

function compared(base: Side, target: Side, changedPackages: readonly string[]) {
  return compareReadings(...readings(base, target, changedPackages));
}

/** Both sides as the comparison sees them: plain data, once through JSON. */
function readings(base: Side, target: Side, changedPackages: readonly string[]) {
  const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
  const after = json(readTargetSide({ appDir: target.appDir }, changedPackages));
  if (after.status !== "read") throw new Error("the target side should have been read");
  const questions = oldTypeQuestions(after.errors);
  const before = json(
    readBaseSide({ appDir: base.appDir }, changedPackages, questions, after.uses),
  );
  if (before.status !== "read") throw new Error("the base side should have been read");
  return [before, after] as const;
}

function findNew(errors: readonly NewCompileError[], line: number): NewCompileError {
  const found = errors.filter((error) => error.line === line);
  expect(found).toHaveLength(1);
  return found[0] as NewCompileError;
}

describe("comparing two sides", () => {
  it("shows that the two sides really were substituted", () => {
    const base = side(ALL_V1);
    const target = side(ALL_V2);

    const oldTypes = readFileSync(join(base.appDir, "node_modules/widget/index.d.ts"), "utf8");
    const newTypes = readFileSync(join(target.appDir, "node_modules/widget/index.d.ts"), "utf8");

    expect(newTypes).not.toBe(oldTypes);
    expect(newTypes).toContain("readonly width: number");
    // Same app source in both runs.
    const source = readFileSync(join(target.appDir, "src/index.ts"), "utf8");
    expect(source).toBe(readFileSync(join(base.appDir, "src/index.ts"), "utf8"));
    // And the two runs therefore disagree about the app.
    expect(errorsOf(base.result).map((e) => `${e.file}:${e.code}`)).not.toEqual(
      errorsOf(target.result).map((e) => `${e.file}:${e.code}`),
    );
  });

  it("reports a changed parameter type as one new error, with the symbol behind it", () => {
    const base = side(ALL_V1);
    const target = side(ALL_V2);

    const diff = compared(base, target, ["widget", "other", "quiet"]);
    const broken = findNew(diff.newErrors, 6);

    expect(broken.file).toBe("src/index.ts");
    expect(broken.code).toBe("2345");
    expect(broken.message).toMatch(/string/);
    expect(broken.attribution).toEqual({
      status: "attributed",
      packageName: "widget",
      linkedBy: "symbol",
      symbol: {
        name: "render",
        declaration: "node_modules/widget/index.d.ts",
        oldType: "(node: string) => string",
        newType: "(node: { readonly width: number; }) => string",
      },
    });
  });

  it("counts an error inside a package's own declaration, and says where it is", () => {
    const diff = compared(side(ALL_V1), side(ALL_V2), ["widget", "other", "quiet"]);

    const broken = findNew(diff.newErrors, 3);

    expect(broken.file).toBe("node_modules/other/index.d.ts");
    expect(broken.code).toBe("2304");
    expect(broken.inPackageDeclaration?.packageName).toBe("other");
    expect(broken.inPackageDeclaration?.file).toBe(broken.file);
    expect(broken.attribution).toEqual({
      status: "attributed",
      packageName: "other",
      linkedBy: "symbol",
      symbol: {
        name: "measure",
        declaration: "node_modules/other/index.d.ts",
        oldType: undefined,
        newType: "(box: { readonly width: number; }) => Absent",
      },
    });
  });

  it("links an error to one package when two changed packages meet at it, not to a guess", () => {
    const diff = compared(side(ALL_V1), side(ALL_V2), ["widget", "other", "quiet"]);

    const widthOf = findNew(diff.newErrors, 9);
    expect(widthOf.attribution).toEqual({
      status: "attributed",
      packageName: "other",
      linkedBy: "symbol",
      symbol: {
        name: "widthOf",
        declaration: "node_modules/other/index.d.ts",
        oldType: "(name: string) => string",
        newType: "(name: string) => number",
      },
    });

    const both = findNew(diff.newErrors, 12);
    expect(both.attribution).toEqual({
      status: "unattributed",
      reason: expect.stringMatching(/would be a guess/),
      candidates: ["other", "widget"],
    });
  });

  it("leaves an error alone when there is nothing to attribute it to", () => {
    // Both packages changed, but nothing is declared as changed: no attribution.
    const diff = compared(side(ALL_V1), side(ALL_V2), []);

    expect(diff.newErrors).toHaveLength(4);
    for (const error of diff.newErrors) {
      expect(error.attribution.status).toBe("unattributed");
      // Nothing was declared as changed, so nothing can be blamed.
      expect(error.attribution.status === "unattributed" && error.attribution.candidates).toEqual(
        [],
      );
      expect(error.attribution.status === "unattributed" && error.attribution.reason).toMatch(
        /changed package/,
      );
    }
  });

  it("keeps an error that is there before and after out of the new list", () => {
    const diff = compared(side(ALL_V1), side(ALL_V2), ["widget", "other", "quiet"]);

    const already = diff.alreadyThere.filter(
      (error) => error.file === "src/index.ts" && error.code === "2322",
    );
    expect(already).toHaveLength(1);
    expect(already[0]?.line).toBe(15);
    // It was there before the upgrade, so no package is blamed for it.
    expect(already[0]).not.toHaveProperty("attribution");
    // And the error the old package shipped, now fixed, is reported as gone.
    expect(diff.gone).toHaveLength(1);
    expect(diff.gone[0]).toMatchObject({
      file: "node_modules/widget/index.d.ts",
      code: "2304",
    });
  });

  it("reports nothing new when a type change breaks no code", () => {
    // `quiet` goes from number to string; the app wraps it, so nothing breaks.
    const base = side({ widget: "v1", other: "v1", quiet: "v1" });
    const target = side({ widget: "v1", other: "v1", quiet: "v2" });

    const diff = compared(base, target, ["quiet"]);

    expect(diff.newErrors).toEqual([]);
    // Everything that was already wrong is still reported as such.
    expect(diff.alreadyThere.map((error) => `${error.file}:${error.code}`)).toEqual(
      errorsOf(base.result).map((error) => `${error.file}:${error.code}`),
    );
  });

  it("names a @types package when the error links by the module it imports", () => {
    // `Order` is gone in the candidate, so the app's import of `shop` fails with
    // TS2305: the error names no symbol, and `shop` is not a package on disk — it
    // is the module name `@types/shop` answers to.
    const diff = compared(typesOnlySide("v1"), typesOnlySide("v2"), ["@types/shop"]);

    const broken = findNew(diff.newErrors, 1);

    expect(broken.file).toBe("src/index.ts");
    expect(broken.code).toBe("2305");
    expect(broken.attribution).toEqual({
      status: "attributed",
      packageName: "@types/shop",
      linkedBy: "module-specifier",
      linkReason: expect.stringContaining('imports "shop"'),
      symbol: { name: "shop", declaration: undefined, oldType: undefined, newType: undefined },
    });
  });

  it("comes back as a problem when a side cannot be typechecked", () => {
    const broken = mkdtempSync(join(tmpdir(), "flama-diff-nodeps-"));
    tempDirs.push(broken);
    cpSync(join(FIXTURES, "app"), broken, { recursive: true });
    rmSync(join(broken, "node_modules"), { recursive: true, force: true });

    // Never an empty reading standing in for "the side could not run".
    for (const outcome of [
      readTargetSide({ appDir: broken }, ["widget"]),
      readBaseSide({ appDir: broken }, ["widget"], [], []),
    ]) {
      expect(outcome).toMatchObject({
        status: "problem",
        problems: [{ kind: "dependencies-missing" }],
      });
    }
  });

  it("reports a type that changed and broke nothing, with every place that uses it", () => {
    const base = side(ALL_V1);
    const target = side({ widget: "v1", other: "v1", quiet: "v2" });
    const [before, after] = readings(base, target, ["quiet"]);

    const [change, ...rest] = changedSymbolTypes(before, after);
    expect(rest).toEqual([]);
    expect(change).toMatchObject({
      packageName: "quiet",
      declaration: "node_modules/quiet/index.d.ts",
    });
    expect(change?.oldType).not.toBe(change?.newType);
    expect(change?.locations.length).toBeGreaterThan(1);
    expect(change?.locations.every((place) => /^src\/index\.ts:\d+$/.test(place))).toBe(true);
  });

  it("does not take the folder of the copy for a change of type", () => {
    const [base, target] = [side(ALL_V1), side(ALL_V1)];
    for (const { appDir } of [base, target]) {
      writeFileSync(
        join(appDir, "src/whole.ts"),
        'import * as all from "quiet";\nexport { all };\n',
      );
    }
    const [before, after] = readings(base, target, ["quiet"]);

    const whole = after.uses.filter(({ file }) => file === "src/whole.ts");
    expect(whole.map(({ reading }) => reading.type)).toContain(
      'typeof import("node_modules/quiet/index")',
    );
    expect(changedSymbolTypes(before, after)).toEqual([]);
  });
});
