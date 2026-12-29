const test = require("node:test");
const assert = require("node:assert");
const app = require("./index.js");
test("app", () => assert.equal(typeof app, "function"));
