/**
 * Tests for the verdict logic of the app-usage check.
 *
 * The rules these prove, straight from the acceptance criteria:
 * - breakage in something the app uses is `breaking`;
 * - breakage in something the app provably does not use is information, and
 *   the check still passes;
 * - usage that could not be determined is `unknown`, never a pass;
 * - every breaking finding names the file and line of the affected import.
 *
 * This module is pure, so the fixtures are built by hand — no file system, no
 * registry, no compiler.
 */

import { describe, expect, it } from "vitest";

import { assessCompatibility, type AppContext } from "./compat-assessment.js";
import type { UsageImport, UsageScan } from "./app-usage.js";
import { comparePackageFacts, packageFacts, type PackageFacts } from "./package-facts.js";
import type { UsageTypecheck } from "./usage-typecheck.js";

function factsOf(manifest: unknown): PackageFacts {
  const facts = packageFacts(manifest, "widget");
  expect(facts).toBeDefined();
  return facts as PackageFacts;
}

const NO_DIFFERENCE = {
  status: "compared",
  newErrors: [],
  totals: { base: 0, target: 0 },
  reasons: [],
} satisfies UsageTypecheck;

function scanOf(
  imports: readonly UsageImport[],
  status: UsageScan["status"] = "determined",
  reasons: readonly string[] = [],
): UsageScan {
  return { status, imports, filesRead: 3, reasons };
}

function importAt(overrides: Partial<UsageImport> = {}): UsageImport {
  return {
    file: "src/index.ts",
    line: 1,
    specifier: "widget",
    subpath: ".",
    form: "static-import",
    importerForm: "esm",
    typeOnly: false,
    usesDefault: false,
    usesWholeModule: false,
    named: [],
    ...overrides,
  };
}

const APP: AppContext = { enginesNode: ">=18", declaredRanges: {} };

function assess(options: {
  from: PackageFacts;
  to: PackageFacts;
  scan?: UsageScan;
  typecheck?: UsageTypecheck;
  app?: AppContext;
  wholeAppSeesNoNewError?: boolean;
}) {
  return assessCompatibility({
    packageName: "widget",
    from: options.from,
    to: options.to,
    differences: comparePackageFacts(options.from, options.to),
    scan: options.scan ?? scanOf([]),
    typecheck: options.typecheck ?? NO_DIFFERENCE,
    app: options.app ?? APP,
    ...(options.wholeAppSeesNoNewError === undefined
      ? {}
      : { wholeAppSeesNoNewError: options.wholeAppSeesNoNewError }),
  });
}

describe("module form changes", () => {
  const dual = { name: "widget", version: "1.0.0", main: "./index.js" };
  const esmOnly = { name: "widget", version: "2.0.0", type: "module", main: "./index.mjs" };

  it("marks losing CJS support breaking when the app requires the package", () => {
    const assessment = assess({
      from: factsOf(dual),
      to: factsOf(esmOnly),
      scan: scanOf([
        importAt({
          form: "require",
          specifier: "widget",
          importerForm: "cjs",
          line: 4,
          file: "src/load.cjs",
        }),
      ]),
    });

    const form = assessment.findings.find((finding) => finding.kind === "module-form");
    expect(form?.status).toBe("breaking");
    expect(assessment.status).toBe("fail");
    expect(form?.locations).toHaveLength(1);
    expect(form?.locations[0]).toMatchObject({ file: "src/load.cjs", line: 4 });
  });

  it("does not call gaining CJS support a break", () => {
    const assessment = assess({
      from: factsOf(esmOnly),
      to: factsOf(dual),
      scan: scanOf([importAt({ form: "require", importerForm: "cjs" })]),
    });

    expect(assessment.findings.filter((finding) => finding.status === "breaking")).toEqual([]);
  });

  it("shows losing CJS support as information when the app never loads it that way", () => {
    const assessment = assess({
      from: factsOf(dual),
      to: factsOf(esmOnly),
      scan: scanOf([importAt({ importerForm: "esm" })]),
    });

    expect(assessment.findings.every((finding) => finding.status !== "breaking")).toBe(true);
    const form = assessment.findings.find((finding) => finding.kind === "module-form");
    expect(form?.status).toBe("information");
  });

  it("is unknown when the scan could not be completed", () => {
    const assessment = assess({
      from: factsOf(dual),
      to: factsOf(esmOnly),
      scan: scanOf([], "undetermined", [
        "src/runtime.ts:2: a dynamic import with a computed specifier",
      ]),
    });

    expect(assessment.status).toBe("unknown");
    expect(assessment.findings.some((finding) => finding.status === "unknown")).toBe(true);
  });
});

describe("exports subpath changes", () => {
  it("marks a removed subpath breaking when the app imports it, with file and line", () => {
    const assessment = assess({
      from: factsOf({ exports: { ".": "./index.js", "./legacy": "./legacy.js" } }),
      to: factsOf({ exports: { ".": "./index.js" } }),
      scan: scanOf([
        importAt({ specifier: "widget/legacy", subpath: "./legacy", file: "src/old.ts", line: 7 }),
      ]),
    });

    const finding = assessment.findings.find((f) => f.kind === "exports");
    expect(finding?.status).toBe("breaking");
    expect(finding?.message).toContain("./legacy");
    expect(finding?.locations[0]).toMatchObject({ file: "src/old.ts", line: 7 });
    expect(assessment.status).toBe("fail");
  });

  it("reports a subpath the diff named as removed once, not twice", () => {
    // The manifest diff names `./legacy` as removed and `subpathFindings`
    // reports it; the "no longer resolves" sweep at the end covers subpaths the
    // diff did *not* name. Reporting both reads as two problems.
    const assessment = assess({
      from: factsOf({ exports: { ".": "./index.js", "./legacy": "./legacy.js" } }),
      to: factsOf({ exports: { ".": "./index.js" } }),
      scan: scanOf([importAt({ specifier: "widget/legacy", subpath: "./legacy" })]),
    });

    const exportsFindings = assessment.findings.filter((f) => f.kind === "exports");
    expect(exportsFindings).toHaveLength(1);
    expect(exportsFindings[0]?.status).toBe("breaking");
    expect(assessment.status).toBe("fail");
  });

  it("shows a removed subpath as information when the app does not import it", () => {
    const assessment = assess({
      from: factsOf({ exports: { ".": "./index.js", "./legacy": "./legacy.js" } }),
      to: factsOf({ exports: { ".": "./index.js" } }),
      scan: scanOf([importAt({ subpath: "." })]),
    });

    const finding = assessment.findings.find(
      (f) => f.kind === "exports" && f.message.includes("./legacy"),
    );
    expect(finding?.status).toBe("information");
    expect(finding?.locations).toHaveLength(0);
    expect(assessment.status).toBe("pass");
  });

  it("catches a subpath the new exports map no longer resolves even without a single removed entry", () => {
    // A rewritten exports map: the subpath entry was never there to be diffed
    // as removed, but the app's import no longer resolves.
    const assessment = assess({
      from: factsOf({ main: "./index.js" }),
      to: factsOf({ exports: { ".": "./index.js" } }),
      scan: scanOf([importAt({ specifier: "widget/plugins/x", subpath: "./plugins/x" })]),
    });

    const finding = assessment.findings.find(
      (f) => f.kind === "exports" && f.message.includes("./plugins/x"),
    );
    expect(finding?.status).toBe("breaking");
    expect(assessment.status).toBe("fail");
  });

  it("stays unknown for a wildcard pattern it cannot compare", () => {
    const assessment = assess({
      from: factsOf({ exports: { ".": "./index.js", "./features/*.js": "./features/*.js" } }),
      to: factsOf({ exports: { ".": "./index.js" } }),
      scan: scanOf([importAt()]),
    });

    const wildcard = assessment.findings.find(
      (f) => f.kind === "exports" && f.message.includes("*"),
    );
    expect(wildcard?.status).toBe("unknown");
    expect(assessment.status).toBe("unknown");
  });
});

describe("engines.node changes", () => {
  it("is breaking when the new Node requirement does not overlap the app's", () => {
    const assessment = assess({
      from: factsOf({ main: "./index.js" }),
      to: factsOf({ main: "./index.js", engines: { node: ">=22" } }),
      app: { enginesNode: ">=18 <22", declaredRanges: {} },
    });

    const finding = assessment.findings.find((f) => f.kind === "engines");
    expect(finding?.status).toBe("breaking");
    expect(assessment.status).toBe("fail");
  });

  it("is information when the app's Node range allows the new requirement", () => {
    const assessment = assess({
      from: factsOf({ main: "./index.js", engines: { node: ">=16" } }),
      to: factsOf({ main: "./index.js", engines: { node: ">=18" } }),
      app: { enginesNode: ">=18", declaredRanges: {} },
    });

    expect(assessment.findings.find((f) => f.kind === "engines")?.status).toBe("information");
    expect(assessment.status).toBe("pass");
  });

  it.each([
    [">=18", "information", "pass"],
    [">=999", "unknown", "unknown"],
  ])("asks the running Node when the app declares none: %s", (node, finding, status) => {
    const assessment = assess({
      from: factsOf({ main: "./index.js" }),
      to: factsOf({ main: "./index.js", engines: { node } }),
      app: { enginesNode: undefined, declaredRanges: {} },
    });

    expect(assessment.findings.find((f) => f.kind === "engines")?.status).toBe(finding);
    expect(assessment.status).toBe(status);
  });
});

describe("peer dependency changes", () => {
  it("is breaking when the app's declared range does not overlap the new peer", () => {
    const assessment = assess({
      from: factsOf({ main: "./index.js", peerDependencies: { react: "^17" } }),
      to: factsOf({ main: "./index.js", peerDependencies: { react: "^19" } }),
      app: { enginesNode: undefined, declaredRanges: { react: "^18" } },
    });

    const finding = assessment.findings.find((f) => f.kind === "peer-dependency");
    expect(finding?.status).toBe("breaking");
    expect(assessment.status).toBe("fail");
  });

  it("is information when the app's declared range covers the new peer", () => {
    const assessment = assess({
      from: factsOf({ main: "./index.js" }),
      to: factsOf({ main: "./index.js", peerDependencies: { react: "^18" } }),
      app: { enginesNode: undefined, declaredRanges: { react: ">=17" } },
    });

    expect(assessment.findings.find((f) => f.kind === "peer-dependency")?.status).toBe(
      "information",
    );
    expect(assessment.status).toBe("pass");
  });

  it("leaves a peer the app does not declare to npm", () => {
    const assessment = assess({
      from: factsOf({ main: "./index.js" }),
      to: factsOf({ main: "./index.js", peerDependencies: { react: "^18" } }),
      app: { enginesNode: undefined, declaredRanges: {} },
    });

    expect(assessment.findings.find((f) => f.kind === "peer-dependency")?.status).toBe(
      "information",
    );
    expect(assessment.status).toBe("pass");
  });
});

describe("typecheck results", () => {
  it("marks a new error in an export the app uses as breaking", () => {
    const assessment = assess({
      from: factsOf({ main: "./index.js" }),
      to: factsOf({ main: "./index.js", version: "2.0.0" }),
      scan: scanOf([importAt({ named: ["trim"], line: 2 })]),
      typecheck: {
        status: "compared",
        newErrors: [
          {
            code: "TS2305",
            message: "Module '\"widget\"' has no exported member 'trim'.",
            file: "src/index.ts",
            line: 2,
          },
        ],
        totals: { base: 0, target: 1 },
        reasons: [],
      },
    });

    const finding = assessment.findings.find((f) => f.kind === "typecheck");
    expect(finding?.status).toBe("breaking");
    expect(finding?.message).toContain("TS2305");
    expect(assessment.status).toBe("fail");
  });

  it("shows an error the whole-app compile did not see as information, not a break", () => {
    // The compile check over the app's real project ran and found no new
    // error, so this isolated typecheck's error is not what the upgrade did.
    const assessment = assess({
      from: factsOf({ main: "./index.js" }),
      to: factsOf({ main: "./index.js", version: "2.0.0" }),
      scan: scanOf([importAt({ named: ["trim"], line: 2 })]),
      wholeAppSeesNoNewError: true,
      typecheck: {
        status: "compared",
        newErrors: [
          {
            code: "TS2305",
            message: "Module '\"widget\"' has no exported member 'trim'.",
            file: "src/index.ts",
            line: 2,
          },
        ],
        totals: { base: 0, target: 1 },
        reasons: [],
      },
    });

    const finding = assessment.findings.find((f) => f.kind === "typecheck");
    expect(finding?.status).toBe("information");
    expect(finding?.reasons.join(" ")).toContain("no new error");
    expect(assessment.status).toBe("pass");
  });

  it("shows a new error in a named export the app provably does not import as information", () => {
    const assessment = assess({
      from: factsOf({ main: "./index.js" }),
      to: factsOf({ main: "./index.js", version: "2.0.0" }),
      scan: scanOf([importAt({ named: ["pad"] })]),
      typecheck: {
        status: "compared",
        newErrors: [
          {
            code: "TS2305",
            message: "Module '\"widget\"' has no exported member 'trim'.",
            file: "src/index.ts",
            line: 2,
          },
        ],
        totals: { base: 0, target: 1 },
        reasons: [],
      },
    });

    const finding = assessment.findings.find((f) => f.kind === "typecheck");
    expect(finding?.status).toBe("information");
    expect(assessment.status).toBe("pass");
  });

  it("degrades that to unknown when the scan was not complete", () => {
    const assessment = assess({
      from: factsOf({ main: "./index.js" }),
      to: factsOf({ main: "./index.js", version: "2.0.0" }),
      scan: scanOf([importAt({ named: ["pad"] })], "undetermined", [
        "src/runtime.ts:1: a require with a computed specifier",
      ]),
      typecheck: {
        status: "compared",
        newErrors: [
          {
            code: "TS2305",
            message: "Module '\"widget\"' has no exported member 'trim'.",
            file: "src/index.ts",
            line: 2,
          },
        ],
        totals: { base: 0, target: 1 },
        reasons: [],
      },
    });

    const finding = assessment.findings.find((f) => f.kind === "typecheck");
    expect(finding?.status).toBe("unknown");
    expect(assessment.status).toBe("unknown");
  });

  it("stays unknown when the message names nothing it can place", () => {
    const assessment = assess({
      from: factsOf({ main: "./index.js" }),
      to: factsOf({ main: "./index.js", version: "2.0.0" }),
      scan: scanOf([importAt({ named: ["pad"] })]),
      typecheck: {
        status: "compared",
        newErrors: [
          {
            code: "TS2345",
            message: "Argument of type 'number' is not assignable to parameter of type 'string'.",
            file: "src/index.ts",
            line: 3,
          },
        ],
        totals: { base: 0, target: 1 },
        reasons: [],
      },
    });

    const finding = assessment.findings.find((f) => f.kind === "typecheck");
    expect(finding?.status).toBe("unknown");
    expect(assessment.status).toBe("unknown");
  });

  it("reports an inconclusive typecheck as unknown, never a pass", () => {
    const assessment = assess({
      from: factsOf({ main: "./index.js" }),
      to: factsOf({ main: "./index.js" }),
      typecheck: {
        status: "inconclusive",
        newErrors: [],
        totals: { base: 0, target: 0 },
        reasons: ["the app has no node_modules"],
      },
    });

    expect(assessment.status).toBe("unknown");
    expect(assessment.findings.some((f) => f.status === "unknown" && f.kind === "typecheck")).toBe(
      true,
    );
  });

  it("passes when both runs produce no new errors", () => {
    const assessment = assess({
      from: factsOf({ main: "./index.js" }),
      to: factsOf({ main: "./index.js" }),
      scan: scanOf([importAt({ named: ["pad"] })]),
    });

    expect(assessment.status).toBe("pass");
  });
});

describe("usage evidence", () => {
  it("describes where the app imports the package and what it takes", () => {
    const assessment = assess({
      from: factsOf({ main: "./index.js" }),
      to: factsOf({ main: "./index.js" }),
      scan: scanOf([
        importAt({ named: ["pad", "trim"], line: 1, file: "src/a.ts" }),
        importAt({ usesDefault: true, line: 5, file: "src/b.ts" }),
      ]),
    });

    const usage = assessment.usageLines.join(" ");
    expect(usage).toContain("src/a.ts:1");
    expect(usage).toContain("src/b.ts:5");
    expect(usage).toContain("pad");
    expect(usage).toContain("trim");
  });
});
