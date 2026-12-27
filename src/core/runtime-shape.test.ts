import { expect, it } from "vitest";

import type { ApiExport } from "../types.js";
import { changesRuntime } from "./runtime-shape.js";

const constant = (valueType: string): ApiExport => ({
  kind: "constant",
  name: "value",
  valueType,
  isMutable: false,
});

it.each([
  ["loses a member", "{ pad(): string; trim(): string; }", "{ pad(): string; }", true],
  ["gains a member", "{ pad(): string; }", "{ pad(): string; trim(): string; }", false],
  ["spells a member otherwise", '{ "a": Buffer; }', "{ a: Buffer<ArrayBuffer>; }", false],
  ["becomes a number", "string", "number", true],
  ["is another version string", '"1.0.0"', '"1.0.1"', false],
  ["is spelled another way", "Uint8Array", "Uint8Array<ArrayBufferLike>", false],
])("a constant that %s", (_what, before, after, expected) => {
  const change = {
    category: "modified",
    symbol: "value",
    exportKind: "constant",
    before: constant(before),
    after: constant(after),
    description: "changed",
  } as const;
  expect(changesRuntime(change)).toBe(expected);
});
