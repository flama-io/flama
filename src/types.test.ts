import { describe, expect, it } from "vitest";
import type {
  ApiExport,
  ApiSurface,
  BreakingChange,
  CacheEntry,
  ClassSignature,
  CliOptions,
  ConstantSignature,
  EnumSignature,
  FunctionSignature,
  InconclusiveReason,
  InterfaceSignature,
  PropertySignature,
  RemovedChange,
  ModifiedChange,
  RenamedChange,
  SkippedExport,
  TypeAliasSignature,
  TypeSignature,
  VerificationResult,
  Verdict,
} from "./types.js";

// --- Sample data -----------------------------------------------------------

const parseOptions: InterfaceSignature = {
  kind: "type",
  declaration: "interface",
  name: "ParseOptions",
  members: [
    { name: "strict", type: "boolean", readonly: false, optional: true },
    {
      name: "reviver",
      type: "(key: string, value: unknown) => unknown",
      readonly: false,
      optional: true,
    },
  ],
  extends: [],
};

const parseResultAlias: TypeAliasSignature = {
  kind: "type",
  declaration: "type-alias",
  name: "ParseResult",
  expression: "{ value: unknown; error: Error | null }",
};

const colorEnum: EnumSignature = {
  kind: "type",
  declaration: "enum",
  name: "Color",
  isConst: false,
  members: ["Red", "Green", "Blue"],
};

const parseFn: FunctionSignature = {
  kind: "function",
  name: "parse",
  parameters: [
    { name: "input", type: "string", optional: false },
    { name: "options", type: "ParseOptions", optional: true },
  ],
  returnType: "ParseResult",
  isAsync: false,
};

const parserClass: ClassSignature = {
  kind: "class",
  name: "Parser",
  constructor: {
    kind: "function",
    name: "constructor",
    parameters: [{ name: "options", type: "ParseOptions", optional: true }],
    returnType: "Parser",
    isAsync: false,
    isMethod: false,
  },
  properties: [{ name: "version", type: "string", readonly: true, optional: false }],
  methods: [
    {
      kind: "function",
      name: "reset",
      parameters: [],
      returnType: "void",
      isAsync: false,
      isMethod: true,
    },
  ],
  extends: [],
  implements: [],
};

const versionConstant: ConstantSignature = {
  kind: "constant",
  name: "VERSION",
  valueType: '"1.2.3"',
  isMutable: false,
};

const surfaceV1: ApiSurface = {
  packageName: "example-pkg",
  version: "1.2.3",
  exports: [parseFn, parserClass, parseOptions, parseResultAlias, colorEnum, versionConstant],
  entryPoints: [],
  skipped: [],
  basis: "declarations",
};

/** A surface where the extractor saw exports it could not extract. */
const surfaceWithGaps: ApiSurface = {
  ...surfaceV1,
  version: "1.2.4",
  skipped: [
    { kind: "unsupported-declaration", name: "weird", declaration: "ClassExpression" },
    { kind: "commonjs-export", name: "module.exports" },
    { kind: "unreadable-type", name: "parse", detail: "Type is not readable" },
  ],
};

const removedChange: RemovedChange = {
  category: "removed",
  symbol: "parse",
  exportKind: "function",
  before: parseFn,
};

const modifiedChange: ModifiedChange = {
  category: "modified",
  symbol: "Parser",
  exportKind: "class",
  before: parserClass,
  after: {
    ...parserClass,
    methods: [
      ...parserClass.methods,
      {
        kind: "function",
        name: "reset",
        parameters: [{ name: "hard", type: "boolean", optional: false }],
        returnType: "void",
        isAsync: false,
        isMethod: true,
      },
    ],
  },
  description: 'Method "Parser#reset" gained a required parameter',
};

const renamedChange: RenamedChange = {
  category: "renamed",
  previousName: "VERSION",
  newName: "PKG_VERSION",
  exportKind: "constant",
  before: versionConstant,
  after: { ...versionConstant, name: "PKG_VERSION" },
};

const safeResult: VerificationResult = {
  packageName: "example-pkg",
  currentVersion: "1.2.3",
  candidateVersion: "1.2.4",
  verdict: { outcome: "safe" },
  breakingChanges: [],
};

const unsafeResult: VerificationResult = {
  packageName: "example-pkg",
  currentVersion: "1.2.3",
  candidateVersion: "2.0.0",
  verdict: { outcome: "unsafe", breakingChangeCount: 3 },
  breakingChanges: [removedChange, modifiedChange, renamedChange],
};

const errorResult: VerificationResult = {
  packageName: "example-pkg",
  currentVersion: "1.2.3",
  candidateVersion: "2.0.0",
  verdict: { outcome: "error", message: "Could not resolve candidate version" },
  breakingChanges: [],
};

const inconclusiveResult: VerificationResult = {
  packageName: "example-pkg",
  currentVersion: "1.2.3",
  candidateVersion: "1.2.3",
  verdict: {
    outcome: "inconclusive",
    reasons: [
      { kind: "same-version", version: "1.2.3" },
      { kind: "empty-surface", side: "candidate" },
      {
        kind: "skipped-export",
        side: "installed",
        name: "weird",
        skipped: "unsupported-declaration",
      },
      { kind: "unreadable-type", side: "candidate", name: "parse" },
      {
        kind: "version-mismatch",
        side: "candidate",
        expected: "1.2.3",
        actual: "1.2.4",
      },
    ],
    message: "Cannot verify example-pkg 1.2.3 -> 1.2.3: see reasons",
  },
  breakingChanges: [],
};

const cacheEntry: CacheEntry = {
  packageName: "example-pkg",
  version: "1.2.3",
  surface: surfaceV1,
  analyzedAt: "2024-01-01T00:00:00.000Z",
};

const cliOptions: CliOptions = {
  packages: [
    { name: "example-pkg", version: "2.0.0" },
    { name: "@scope/other", version: "^3.1.0" },
  ],
  json: true,
  cacheDir: "/tmp/flama-cache",
  logLevel: "debug",
};

// --- Compile-time helpers --------------------------------------------------

/**
 * Exhaustive helper: fails to compile if a new BreakingChange category is
 * added without updating this function (the default branch becomes
 * unreachable-but-required). This is a compile-time check that the
 * discriminated union is closed.
 */
function changeCategory(change: BreakingChange): string {
  switch (change.category) {
    case "removed":
      return "removed";
    case "modified":
      return "modified";
    case "renamed":
      return "renamed";
    default: {
      const _exhaustive: never = change;
      return _exhaustive;
    }
  }
}

/** Exhaustive helper for ApiExport's `kind` discriminator. */
function exportKindLabel(exported: ApiExport): string {
  switch (exported.kind) {
    case "function":
      return "function";
    case "class":
      return "class";
    case "type":
      return "type";
    case "constant":
      return "constant";
    default: {
      const _exhaustive: never = exported;
      return _exhaustive;
    }
  }
}

/** Exhaustive helper for Verdict's `outcome` discriminator. */
function verdictLabel(verdict: Verdict): string {
  switch (verdict.outcome) {
    case "safe":
      return "safe";
    case "unsafe":
      return "unsafe";
    case "inconclusive":
      return "inconclusive";
    case "error":
      return "error";
    default: {
      const _exhaustive: never = verdict;
      return _exhaustive;
    }
  }
}

/** Exhaustive helper for InconclusiveReason's `kind` discriminator. */
function reasonKind(reason: InconclusiveReason): string {
  switch (reason.kind) {
    case "same-version":
      return "same-version";
    case "version-mismatch":
      return "version-mismatch";
    case "empty-surface":
      return "empty-surface";
    case "breaking-release":
      return "breaking-release";
    case "skipped-export":
      return "skipped-export";
    case "unreadable-type":
      return "unreadable-type";
    case "registry-auth":
      return "registry-auth";
    case "registry-unreachable":
      return "registry-unreachable";
    case "download-size-cap":
      return "download-size-cap";
    case "download-deadline":
      return "download-deadline";
    case "invalid-package-name":
      return "invalid-package-name";
    default: {
      const _exhaustive: never = reason;
      return _exhaustive;
    }
  }
}

/** Exhaustive helper for SkippedExport's `kind` discriminator. */
function skippedKind(skipped: SkippedExport): string {
  switch (skipped.kind) {
    case "commonjs-export":
      return "commonjs-export";
    case "unsupported-declaration":
      return "unsupported-declaration";
    case "unreadable-type":
      return "unreadable-type";
    default: {
      const _exhaustive: never = skipped;
      return _exhaustive;
    }
  }
}

// --- Tests -----------------------------------------------------------------

describe("type shapes with sample data", () => {
  it("ApiSurface holds exports of every signature kind", () => {
    expect(surfaceV1.packageName).toBe("example-pkg");
    expect(surfaceV1.version).toBe("1.2.3");
    const kinds = surfaceV1.exports.map(exportKindLabel);
    expect(kinds).toEqual(["function", "class", "type", "type", "type", "constant"]);
  });

  it("FunctionSignature sample data has the expected fields", () => {
    expect(parseFn.kind).toBe("function");
    expect(parseFn.parameters).toHaveLength(2);
    expect(parseFn.parameters[1]?.optional).toBe(true);
    expect(parseFn.returnType).toBe("ParseResult");
    expect(parseFn.isAsync).toBe(false);
  });

  it("ClassSignature sample data carries constructor, members and heritage", () => {
    expect(parserClass.kind).toBe("class");
    expect(parserClass.constructor?.parameters).toHaveLength(1);
    expect(parserClass.properties[0]?.readonly).toBe(true);
    expect(parserClass.methods[0]?.isMethod).toBe(true);
    expect(parserClass.extends).toEqual([]);
  });

  it("TypeSignature variants are distinguishable via the declaration discriminator", () => {
    const typeExports = surfaceV1.exports.filter((e): e is TypeSignature => e.kind === "type");
    expect(typeExports).toHaveLength(3);
    expect(typeExports[0]?.declaration).toBe("interface");
    expect(typeExports[1]?.declaration).toBe("type-alias");
    expect(typeExports[2]?.declaration).toBe("enum");
    if (typeExports[0]?.declaration === "interface") {
      expect(typeExports[0].members).toHaveLength(2);
    }
    if (typeExports[2]?.declaration === "enum") {
      expect(typeExports[2].members).toEqual(["Red", "Green", "Blue"]);
    }
  });

  it("ConstantSignature sample data describes VERSION", () => {
    expect(versionConstant.kind).toBe("constant");
    expect(versionConstant.valueType).toBe('"1.2.3"');
    expect(versionConstant.isMutable).toBe(false);
  });

  it("BreakingChange categories narrow correctly", () => {
    expect(changeCategory(removedChange)).toBe("removed");
    expect(changeCategory(modifiedChange)).toBe("modified");
    expect(changeCategory(renamedChange)).toBe("renamed");
    if (removedChange.category === "removed") {
      expect(removedChange.before.kind).toBe("function");
    }
    if (modifiedChange.category === "modified") {
      expect(modifiedChange.after.kind).toBe("class");
      expect(modifiedChange.description).toContain("reset");
    }
    if (renamedChange.category === "renamed") {
      expect(renamedChange.previousName).toBe("VERSION");
      expect(renamedChange.newName).toBe("PKG_VERSION");
    }
  });

  it("VerificationResult verdicts narrow and carry payload", () => {
    expect(verdictLabel(safeResult.verdict)).toBe("safe");
    expect(safeResult.breakingChanges).toEqual([]);
    expect(verdictLabel(unsafeResult.verdict)).toBe("unsafe");
    expect(unsafeResult.breakingChanges).toHaveLength(3);
    if (unsafeResult.verdict.outcome === "unsafe") {
      expect(unsafeResult.verdict.breakingChangeCount).toBe(3);
    }
    expect(verdictLabel(errorResult.verdict)).toBe("error");
    if (errorResult.verdict.outcome === "error") {
      expect(errorResult.verdict.message).toMatch(/resolve/);
    }
  });

  it("CacheEntry wraps an ApiSurface with a timestamp", () => {
    expect(cacheEntry.surface).toBe(surfaceV1);
    expect(new Date(cacheEntry.analyzedAt).toISOString()).toBe("2024-01-01T00:00:00.000Z");
  });

  it("CliOptions supports multi-package targets and output flags", () => {
    expect(cliOptions.packages).toHaveLength(2);
    expect(cliOptions.packages[0]?.name).toBe("example-pkg");
    expect(cliOptions.json).toBe(true);
    expect(cliOptions.cacheDir).toBe("/tmp/flama-cache");
    expect(cliOptions.logLevel).toBe("debug");
  });

  it("PropertySignature sample data type-checks standalone", () => {
    const prop: PropertySignature = {
      name: "id",
      type: "string",
      readonly: true,
      optional: false,
      isStatic: false,
    };
    expect(prop.name).toBe("id");
  });

  it("verdict union accepts every outcome", () => {
    const verdicts: readonly Verdict[] = [
      { outcome: "safe" },
      { outcome: "unsafe", breakingChangeCount: 1 },
      {
        outcome: "inconclusive",
        reasons: [{ kind: "empty-surface", side: "installed" }],
        message: "why",
      },
      { outcome: "error", message: "boom" },
    ];
    expect(verdicts.map(verdictLabel)).toEqual(["safe", "unsafe", "inconclusive", "error"]);
  });

  it("ApiSurface reports the exports it could not extract", () => {
    expect(surfaceWithGaps.exports).toHaveLength(surfaceV1.exports.length);
    expect(surfaceWithGaps.skipped.map(skippedKind)).toEqual([
      "unsupported-declaration",
      "commonjs-export",
      "unreadable-type",
    ]);
    const unreadable = surfaceWithGaps.skipped.find(
      (skipped): skipped is Extract<SkippedExport, { kind: "unreadable-type" }> =>
        skipped.kind === "unreadable-type",
    );
    expect(unreadable?.detail).toBe("Type is not readable");
  });

  it("an inconclusive verdict carries every reason kind with its payload", () => {
    expect(verdictLabel(inconclusiveResult.verdict)).toBe("inconclusive");
    if (inconclusiveResult.verdict.outcome !== "inconclusive") {
      throw new Error("unreachable");
    }
    expect(inconclusiveResult.verdict.reasons.map(reasonKind)).toEqual([
      "same-version",
      "empty-surface",
      "skipped-export",
      "unreadable-type",
      "version-mismatch",
    ]);
    expect(inconclusiveResult.verdict.message).toContain("example-pkg");
  });
});
