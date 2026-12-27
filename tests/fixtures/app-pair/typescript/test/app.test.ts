import assert from "node:assert/strict";
import test from "node:test";

import { order } from "../src/app.js";

test("pads a trimmed order code out to ten columns", () => {
  assert.equal(order("  ab  "), "        ab");
});
