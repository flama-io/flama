const test = require("node:test");
const assert = require("node:assert");
const { fits } = require("./index.js");
test("fits", () => {
  assert.ok(fits("1.3.0"));
  assert.ok(!fits("2.0.0"));
});
