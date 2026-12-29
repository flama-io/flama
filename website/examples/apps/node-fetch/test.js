const test = require("node:test");
const assert = require("node:assert");
const { get } = require("./index.js");
const http = require("node:http");
test("get", async () => {
  const s = http.createServer((q, r) => r.end("hi")).listen(0);
  await new Promise((r) => s.on("listening", r));
  try {
    assert.equal(await get("http://127.0.0.1:" + s.address().port), "hi");
  } finally {
    s.close();
    s.closeAllConnections();
  }
});
