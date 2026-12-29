const test = require("node:test");
const assert = require("node:assert");
const { settings } = require("./index.js");
test("settings", () => assert.deepEqual(settings({}), { retries: 3 }));
