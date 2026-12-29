import test from "node:test";
import assert from "node:assert";
import { program } from "./index.js";
test("port", () => {
  program.parse(["--port", "1"], { from: "user" });
  assert.equal(program.opts()["port"], "1");
});
