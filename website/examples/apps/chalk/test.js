const test = require("node:test");
const assert = require("node:assert");
const { ok } = require("./index.js");
test("ok", () => assert.match(ok("yes"), /yes/));
