import { describe, expect, it } from "vitest";

import { renderResult, renderSummary, summarizeResults } from "./reporter.js";
import type { VerificationResult } from "../types.js";

function result(overrides: Partial<VerificationResult> = {}): VerificationResult {
  return {
    packageName: "fixture-pkg",
    currentVersion: "1.0.0",
    candidateVersion: "2.0.0",
    verdict: { outcome: "safe" },
    breakingChanges: [],
    ...overrides,
  };
}

describe("renderResult — safe verdict", () => {
  it("reports that no API breakage was found, never 'upgrade safe'", () => {
    const output = renderResult(result());

    expect(output).toContain("fixture-pkg");
    expect(output).toContain("1.0.0 -> 2.0.0");
    expect(output).toMatch(/No API breakage found/i);
    expect(output).not.toMatch(/safe/i);
    expect(output).not.toContain("✗");
  });
});

describe("renderResult — inconclusive verdict", () => {
  it("prints one bullet per reason and says it is not a pass", () => {
    const output = renderResult(
      result({
        verdict: {
          outcome: "inconclusive",
          reasons: [
            { kind: "same-version", version: "1.0.0" },
            { kind: "empty-surface", side: "installed" },
            { kind: "unreadable-type", side: "candidate", name: "parse" },
          ],
          message: "Cannot verify fixture-pkg 1.0.0 -> 2.0.0: ...",
        },
      }),
    );

    expect(output).toContain("fixture-pkg");
    expect(output).toContain("both sides are version 1.0.0");
    expect(output).toContain("exposes no exports at all");
    expect(output).toContain("parse could not be read as a type");
    expect(output).toContain("This is not a pass");
    // An inconclusive run must not read as a pass nor as proven breakage.
    expect(output).not.toContain("✓");
  });

  it("does not print the verdict message, which duplicates the bullets", () => {
    const output = renderResult(
      result({
        verdict: {
          outcome: "inconclusive",
          reasons: [{ kind: "same-version", version: "1.0.0" }],
          message: "Cannot verify fixture-pkg 1.0.0 -> 2.0.0: both sides are version 1.0.0",
        },
      }),
    );

    expect(output).not.toContain("Cannot verify");
  });
});

describe("renderResult — unsafe verdict", () => {
  it("lists every breaking change with its category, symbol and kind", () => {
    const output = renderResult(
      result({
        verdict: { outcome: "unsafe", breakingChangeCount: 2 },
        breakingChanges: [
          {
            category: "removed",
            symbol: "removedFn",
            exportKind: "function",
            before: {
              kind: "function",
              name: "removedFn",
              parameters: [],
              returnType: "void",
              isAsync: false,
            },
            description: "removedFn was removed",
          },
          {
            category: "renamed",
            previousName: "oldName",
            newName: "newName",
            exportKind: "class",
            before: {
              kind: "class",
              name: "oldName",
              constructor: undefined,
              properties: [],
              methods: [],
              extends: [],
              implements: [],
            },
            after: {
              kind: "class",
              name: "newName",
              constructor: undefined,
              properties: [],
              methods: [],
              extends: [],
              implements: [],
            },
          },
        ],
      }),
    );

    expect(output).toMatch(/breaking changes? detected|found/i);
    expect(output).toContain("removed");
    expect(output).toContain("removedFn");
    expect(output).toContain("function");
    expect(output).toContain("renamed");
    expect(output).toContain("oldName -> newName");
    expect(output).toContain("class");
  });

  it("uses the singular form for exactly one breaking change", () => {
    const output = renderResult(
      result({
        verdict: { outcome: "unsafe", breakingChangeCount: 1 },
        breakingChanges: [],
      }),
    );

    expect(output).toContain("1 breaking change found.");
  });
});

describe("renderResult — error verdict", () => {
  it("prints the failure message", () => {
    const output = renderResult(
      result({
        verdict: { outcome: "error", message: "Package 'x' was not found in node_modules" },
      }),
    );

    expect(output).toMatch(/verification failed/i);
    expect(output).toContain("Package 'x' was not found in node_modules");
  });
});

describe("summarizeResults", () => {
  it("counts safe, breaking, inconclusive and error outcomes across results", () => {
    const results = [
      result(),
      result({ verdict: { outcome: "safe" } }),
      result({ verdict: { outcome: "unsafe", breakingChangeCount: 2 } }),
      result({
        verdict: {
          outcome: "inconclusive",
          reasons: [{ kind: "same-version", version: "1.0.0" }],
          message: "Cannot verify",
        },
      }),
      result({ verdict: { outcome: "error", message: "boom" } }),
    ];

    expect(summarizeResults(results)).toEqual({
      total: 5,
      safe: 2,
      breaking: 1,
      inconclusive: 1,
      errors: 1,
    });
  });

  it("returns zero counts for an empty list", () => {
    expect(summarizeResults([])).toEqual({
      total: 0,
      safe: 0,
      breaking: 0,
      inconclusive: 0,
      errors: 0,
    });
  });
});

describe("renderSummary", () => {
  it("shows the aggregate counts and a row per package", () => {
    const results = [
      result({ packageName: "safe-pkg" }),
      result({
        packageName: "breaking-pkg",
        verdict: { outcome: "unsafe", breakingChangeCount: 3 },
      }),
      result({
        packageName: "inconclusive-pkg",
        verdict: {
          outcome: "inconclusive",
          reasons: [
            { kind: "empty-surface", side: "installed" },
            { kind: "empty-surface", side: "candidate" },
          ],
          message: "Cannot verify",
        },
      }),
      result({
        packageName: "error-pkg",
        currentVersion: "unknown",
        verdict: { outcome: "error", message: "boom" },
      }),
    ];

    const output = renderSummary(results);

    expect(output).toMatch(/4 packages checked/);
    expect(output).toMatch(/1 without API breakage/);
    expect(output).toMatch(/1 breaking/);
    expect(output).toMatch(/1 inconclusive/);
    expect(output).toMatch(/1 error\b/);
    expect(output).toContain("safe-pkg");
    expect(output).toContain("breaking-pkg");
    expect(output).toContain("inconclusive-pkg");
    expect(output).toContain("error-pkg");
    expect(output).toContain("breaking (3)");
    expect(output).toContain("inconclusive (2)");
  });

  it("uses the singular form for exactly one package", () => {
    const output = renderSummary([result()]);

    expect(output).toMatch(/1 package checked/);
  });
});
