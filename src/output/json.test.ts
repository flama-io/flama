import { describe, expect, it } from "vitest";

import { renderJson, renderJsonList } from "./json.js";
import type { VerificationResult } from "../types.js";

describe("renderJson", () => {
  it("serializes the raw VerificationResult as valid JSON", () => {
    const result: VerificationResult = {
      packageName: "fixture-pkg",
      currentVersion: "1.0.0",
      candidateVersion: "2.0.0",
      verdict: { outcome: "unsafe", breakingChangeCount: 1 },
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
        },
      ],
    };

    const output = renderJson(result);
    const parsed: unknown = JSON.parse(output);

    expect(parsed).toEqual(result);
    expect(output.endsWith("\n")).toBe(true);
  });

  it("round-trips an error verdict without loss", () => {
    const result: VerificationResult = {
      packageName: "fixture-pkg",
      currentVersion: "unknown",
      candidateVersion: "2.0.0",
      verdict: { outcome: "error", message: "boom" },
      breakingChanges: [],
    };

    const parsed: unknown = JSON.parse(renderJson(result));

    expect(parsed).toEqual(result);
  });
});

describe("renderJsonList", () => {
  it("serializes a list of results as a JSON array", () => {
    const results: VerificationResult[] = [
      {
        packageName: "first-pkg",
        currentVersion: "1.0.0",
        candidateVersion: "2.0.0",
        verdict: { outcome: "safe" },
        breakingChanges: [],
      },
      {
        packageName: "second-pkg",
        currentVersion: "unknown",
        candidateVersion: "2.0.0",
        verdict: { outcome: "error", message: "boom" },
        breakingChanges: [],
      },
    ];

    const output = renderJsonList(results);
    const parsed: unknown = JSON.parse(output);

    expect(parsed).toEqual(results);
    expect(output.endsWith("\n")).toBe(true);
  });

  it("serializes an empty list as an empty array", () => {
    expect(JSON.parse(renderJsonList([]))).toEqual([]);
  });
});
