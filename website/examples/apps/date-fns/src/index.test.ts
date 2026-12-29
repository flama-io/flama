import test from "node:test";
import assert from "node:assert";
import { due } from "./index.js";
test("due", () => assert.equal(due(new Date(2026, 0, 1)), "2026-01-15"));
