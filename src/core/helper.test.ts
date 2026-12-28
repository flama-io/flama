/** Every way a helper can fail has to come back as a reason, never as an answer. */

import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { askHelper, PYTHON_HELPER, type HelperTool } from "./helper.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A helper written in JavaScript: `job` and `answer(text)` are there for its body. */
function helper(body: string): HelperTool {
  const dir = mkdtempSync(join(tmpdir(), "flama-helper-test-"));
  dirs.push(dir);
  const file = join(dir, "helper.cjs");
  writeFileSync(
    file,
    `const fs = require("node:fs"); const [input, output] = process.argv.slice(2);
     const job = JSON.parse(fs.readFileSync(input, "utf8"));
     const answer = (text) => fs.writeFileSync(output, text);
     ${body}`,
  );
  return { needs: "a test", command: process.execPath, args: [file] };
}

const text = (facts: unknown): string | undefined =>
  typeof facts === "string" ? facts : undefined;
const job = { question: "greet", name: "Ada" };

describe("asking a helper", () => {
  it("hands over the job and gives back the facts", async () => {
    const tool = helper('answer(JSON.stringify({ ok: true, facts: "hello " + job.name }));');
    expect(await askHelper(tool, job, text)).toEqual({ ok: true, facts: "hello Ada" });
  });

  it("passes on the helper's own reason", async () => {
    const tool = helper('answer(JSON.stringify({ ok: false, reason: "line 3 is not valid" }));');
    expect(await askHelper(tool, job, text)).toEqual({ ok: false, reason: "line 3 is not valid" });
  });

  it.each([
    ["it fails", "process.exit(3);", /failed \(exit 3\); it needs a test/],
    ["it is killed", 'process.kill(process.pid, "SIGKILL");', /could not be run/],
    ["it writes nothing", "", /no readable answer/],
    ["it only prints its answer", 'console.log(\'{"ok":true,"facts":"x"}\');', /no readable/],
    ["it writes something else than JSON", 'answer("hello");', /no readable answer/],
    ["its answer has another form", 'answer(\'{"facts":"x"}\');', /no readable answer/],
    ["its facts have another form", 'answer(\'{"ok":true,"facts":7}\');', /does not understand/],
  ])("gives a reason when %s", async (_case, body, reason) => {
    const answer = await askHelper(helper(body), job, text);
    expect(answer).toEqual({ ok: false, reason: expect.stringMatching(reason) as string });
  });

  it("gives a reason when the tool is not installed", async () => {
    const tool = { needs: "Python 3.11 or newer", command: "flama-no-such-tool", args: [] };
    const answer = await askHelper(tool, job, text);
    expect(answer).toMatchObject({ ok: false });
    expect(answer).toHaveProperty("reason", expect.stringContaining("it needs Python 3.11"));
  });

  it("stops a helper that does not finish", async () => {
    const answer = await askHelper(helper("setInterval(() => {}, 1000);"), job, text, {
      timeoutMs: 300,
    });
    expect(answer).toHaveProperty("reason", expect.stringContaining("within 0.3s"));
  });

  it("gives it no secrets, and an empty folder of its own that is removed", async () => {
    process.env["FLAMA_TEST_TOKEN"] = "secret";
    try {
      const tool = helper(
        `answer(JSON.stringify({ ok: true, facts: JSON.stringify(
          { token: process.env.FLAMA_TEST_TOKEN, cwd: process.cwd(), files: fs.readdirSync(".") }) }));`,
      );
      const answer = await askHelper(tool, job, text);
      const seen = JSON.parse(answer.ok ? answer.facts : "{}") as { cwd: string };
      expect(seen).toEqual({ cwd: expect.any(String) as string, files: ["job.json"] });
      expect(() => readdirSync(seen.cwd)).toThrow();
    } finally {
      delete process.env["FLAMA_TEST_TOKEN"];
    }
  });
});

describe("the Python helper", () => {
  const version = (facts: unknown): string | undefined =>
    typeof facts === "object" && facts !== null && "python" in facts
      ? text(facts.python)
      : undefined;

  it("says which Python it runs on", async () => {
    const answer = await askHelper(PYTHON_HELPER, { question: "about" }, version);
    expect(answer).toEqual({ ok: true, facts: expect.stringMatching(/^3\.\d+\.\d+$/) as string });
  });

  it("gives a reason for a question it does not know", async () => {
    const answer = await askHelper(PYTHON_HELPER, { question: "nonsense" }, version);
    expect(answer).toHaveProperty("reason", expect.stringContaining("'nonsense'"));
  });
});
