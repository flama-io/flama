const assert = require("node:assert");
const { createServer } = require("node:http");
const test = require("node:test");

const { load } = require("./index.js");

test("load", async () => {
  const server = createServer((_, response) => response.end("hi"));
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    assert.equal(await load(`http://127.0.0.1:${server.address().port}`), "hi");
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
