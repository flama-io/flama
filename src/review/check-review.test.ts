/** `flama check --review` from the command to the exit code, with a model that is made up. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { EXIT_MERGE, EXIT_INCONCLUSIVE, runCheckCommand } from "../commands/check.js";
import { contextFor, makeApp } from "../core/app-tree.test-helper.js";
import { startFakeRegistry } from "../core/fake-registry.js";
import type { Answer } from "./review.js";

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function run(...verdicts: Answer["verdict"][]) {
  const cacheDir = mkdtempSync(join(tmpdir(), "flama-check-review-"));
  vi.stubEnv("FLAMA_CACHE_DIR", cacheDir);
  const cwd = makeApp(
    { "app.js": 'require("dep")();' },
    { "node_modules/dep": "1.0.0" },
    { "node_modules/dep": "1.0.1" },
  );
  dirs.push(cacheDir, cwd);
  const registry = await startFakeRegistry();
  for (const [version, value] of [
    ["1.0.0", 1],
    ["1.0.1", 2],
  ] as const) {
    const files = {
      "package.json": JSON.stringify({ name: "dep", version }),
      "index.js": `module.exports = () => ${String(value)};`,
    };
    await registry.addVersion("dep", { version, files });
  }
  const prompts: string[] = [];
  let out = "";
  let err = "";
  const { change } = contextFor(cwd, "dep");
  try {
    const exitCode = await runCheckCommand(
      { base: "HEAD", review: true, registry: registry.url },
      {
        cwd,
        io: { stdout: (text) => (out += text), stderr: (text) => (err += text) },
        detect: async () => ({ outcome: "compared", lockfileVersion: 3, changes: [change] }),
        check: async () => [
          { check: "app-usage", category: "compatibility", status: "pass", evidence: "no break" },
        ],
        reviewer: {
          model: "made-up",
          ask: async (prompt) => {
            prompts.push(prompt);
            return { verdict: verdicts[prompts.length - 1] ?? "none", reason: "because" };
          },
        },
      },
    );
    return { exitCode, out, err, prompts };
  } finally {
    await registry.close();
  }
}

it("merges when both reviews say safe, and says what was sent", async () => {
  const { exitCode, out, err, prompts } = await run("safe", "safe");
  expect(exitCode).toBe(EXIT_MERGE);
  expect(out).toContain("PR verdict: reviewed — merge (exit 0)");
  expect(out).toContain("model review by made-up: safe");
  expect(err).toContain(
    "asking made-up, which is sent its diff and the parts that use it of app.js",
  );
  expect(prompts).toHaveLength(2);
  expect(prompts[0]).toContain("+module.exports = () => 2;");
});

it("does not merge when one of them does not", async () => {
  const { exitCode, out } = await run("safe", "unsure");
  expect(exitCode).toBe(EXIT_INCONCLUSIVE);
  expect(out).toContain("model review by made-up: unsure");
});
