const test = require("node:test");
const assert = require("node:assert");
const { id } = require("./index.js");
test("id", () => assert.equal(id().length, 10));
