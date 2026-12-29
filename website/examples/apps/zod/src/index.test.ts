import test from "node:test";
import assert from "node:assert";
import { issues } from "./index.js";
test("issues", () => assert.deepEqual(issues({ a: "b" }), []));
