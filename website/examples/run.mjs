/**
 * Runs `flama check` on real upgrades from npm and writes what it answers to
 * `src/data/examples.json`, for the page at /examples.
 *
 * Each upgrade happens in a small app that has one test. The app's own test, run with
 * the old and the new version, tells whether the upgrade really breaks it. Nothing on
 * the page is typed in by hand: a wrong answer shows up there like a right one.
 *
 * This installs and runs packages from npm, so use a container:
 *
 *   npm run build
 *   podman run --rm --tmpfs /tmp:exec -v "$PWD:/flama" -w /flama node:24 node website/examples/run.mjs
 */

import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { EXAMPLES } from "./examples.mjs";

const AT_ONCE = 5;
const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const DATA = fileURLToPath(new URL("../src/data/examples.json", import.meta.url));

function run(cwd, command, ...args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let [stdout, stderr] = ["", ""];
    child.stdout.on("data", (text) => (stdout += text));
    child.stderr.on("data", (text) => (stderr += text));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function mustRun(cwd, command, ...args) {
  const result = await run(cwd, command, ...args);
  if (result.code !== 0)
    throw new Error(`${command} ${args.join(" ")}: ${result.stdout}${result.stderr}`);
  return result;
}

function writeManifest(cwd, example, version) {
  const typed = example.file.endsWith(".ts");
  const manifest = {
    name: "app",
    version: "1.0.0",
    private: true,
    ...(typed ? { type: "module" } : {}),
    scripts: typed
      ? { build: "tsc", test: "tsc && node --test dist/" }
      : { test: "node --test test.js" },
    dependencies: { [example.name]: version },
    ...(typed ? { devDependencies: { typescript: "5.9.3", "@types/node": "22.10.0" } } : {}),
  };
  writeFileSync(join(cwd, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

/** The finding that explains the verdict: what failed, or else what stayed open. */
function reason(checks) {
  const order = ["type-compile", "app-usage", "api-surface", "build-test", "coverage"];
  const by = (status) =>
    order
      .map((id) => checks.find((one) => one.check === id && one.status === status))
      .find(Boolean);
  const same = checks.find((one) => one.sameCode === true);
  const check =
    same ?? by("fail") ?? by("unknown") ?? checks.find((one) => one.check === "coverage");
  const errors = (check.findings ?? [])
    .filter((one) => one.status === "breaking")
    .map((one) => `${one.message} (${one.locations.join(", ")})`);
  // The rest of a long sentence is detail that the full report has.
  const [first] = check.evidence.split(/; |\. (?=the app |[A-Z])/u);
  return { check: check.check, evidence: first, errors: errors.slice(0, 3) };
}

async function answer(example) {
  const cwd = mkdtempSync(join(tmpdir(), "flama-example-"));
  try {
    cpSync(new URL(`./apps/${example.name}/`, import.meta.url), cwd, { recursive: true });
    writeFileSync(join(cwd, ".gitignore"), "node_modules\ndist\n");
    writeManifest(cwd, example, example.from);
    await mustRun(cwd, "npm", "install", "--no-audit", "--no-fund");
    // An app that fails before the upgrade would show nothing.
    await mustRun(cwd, "npm", "test");
    await mustRun(cwd, "git", "init", "-q", "-b", "main");
    await mustRun(cwd, "git", "add", ".");
    const who = ["-c", "user.name=example", "-c", "user.email=example@example.com"];
    await mustRun(cwd, "git", ...who, "commit", "-qm", "before");

    writeManifest(cwd, example, example.to);
    await mustRun(cwd, "npm", "install", "--no-audit", "--no-fund");
    const after = await run(cwd, "npm", "test");
    const checked = await run(cwd, "node", CLI, "check", "--base", "main", "--json");
    const report = JSON.parse(checked.stdout);
    const own = report.packages.find((one) => one.change.name === example.name);
    const { name, from, to, file } = example;
    const errors = /^.*(?:Error(?: \[Error\])?|error TS\d+): .*$/gmu;
    return {
      name,
      from,
      to,
      code: readFileSync(join(cwd, file), "utf8").trim(),
      file,
      breaks: after.code !== 0,
      error: ((after.stdout + after.stderr).match(errors)?.[0] ?? "")
        .replace(" [Error]", "")
        .trim(),
      packages: report.packages.length,
      verdict: typeof own.verdict === "string" ? own.verdict : own.verdict.verdict,
      reason: reason(own.checks),
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const results = [];
const waiting = [...EXAMPLES.entries()];
await Promise.all(
  Array.from({ length: AT_ONCE }, async () => {
    for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) {
      const [index, example] = next;
      results[index] = await answer(example);
      const { name, breaks, verdict } = results[index];
      console.log(`${name}: ${breaks ? "breaks" : "works"}, Flama says ${verdict}`);
    }
  }),
);
const data = { date: new Date().toISOString().slice(0, 10), node: process.version, results };
writeFileSync(DATA, `${JSON.stringify(data, null, 2)}\n`);
