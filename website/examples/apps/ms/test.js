const test = require("node:test");
const assert = require("node:assert");
const { wait } = require("./index.js");
test("wait", () => assert.equal(wait("2 days"), 172800000));
