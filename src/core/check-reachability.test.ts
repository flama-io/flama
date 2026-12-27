/**
 * The reachability check, over real repositories and stand-in installs.
 *
 * The attempts to fool it are the point: each builds an upgrade whose changed
 * code does run, by a route that is easy to miss, and none of them may pass.
 */

import { existsSync, readdirSync, rmSync } from "node:fs";

import { afterEach, describe, expect, it } from "vitest";

import {
  contextFor,
  fakeNpm,
  makeApp,
  makeTree,
  type Files,
  type Installed,
  type Packages,
} from "./app-tree.test-helper.js";
import type { RunRequest } from "./build-test-spawn.js";
import { entryPointsOf, runReachabilityCheck } from "./check-reachability.js";
import type { MergePolicy } from "./policy.js";
import { SharedWork } from "./shared-work.js";
import type { CheckResult } from "../types.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Scenario {
  readonly app: Files;
  readonly packages: Packages;
  readonly base?: Installed;
  readonly pr?: Installed;
  readonly subject?: string;
  readonly path?: string;
  readonly policy?: Partial<MergePolicy>;
  readonly seen?: RunRequest[];
}

const BEFORE: Installed = { "node_modules/dep": "1.0.0" };
const AFTER: Installed = { "node_modules/dep": "1.0.1" };

async function check(scenario: Scenario): Promise<CheckResult> {
  const { app, packages, base = BEFORE, pr = AFTER, subject = "dep" } = scenario;
  const cwd = makeApp(app, base, pr);
  const workRoot = makeTree({});
  dirs.push(cwd, workRoot);
  const result = await runReachabilityCheck(
    contextFor(cwd, subject, { entryPoints: ["app.js"], ...scenario.policy }, scenario.path),
    { runCommand: fakeNpm(packages, scenario.seen), workRoot },
  );
  expect(readdirSync(workRoot), "the throwaway copies were left behind").toEqual([]);
  expect(existsSync(`${cwd}/node_modules`), "the working tree was installed into").toBe(false);
  return result;
}

/** `dep` with one changed file, plus files that did not change. */
const dep = (before: Files, after: Files, shared: Files = {}): Packages => ({
  "dep@1.0.0": { ...shared, ...before },
  "dep@1.0.1": { ...shared, ...after },
});

describe("the reachability check passes", () => {
  it("when the app never loads the package, and lists what changed", async () => {
    const result = await check({
      app: { "app.js": `console.log("hi")` },
      packages: dep({ "index.js": "a()" }, { "index.js": "b()" }),
    });
    expect(result.status).toBe("pass");
    expect(result.evidence).toContain("app.js");
    expect(result.reasons).toContain("node_modules/dep/index.js changed, not loaded");
  });

  it("when only a file the app does not load changed", async () => {
    const result = await check({
      app: { "app.js": `require("dep/used")` },
      packages: dep({ "cli.js": "a()" }, { "cli.js": "b()" }, { "used.js": "ok()" }),
    });
    expect(result.status).toBe("pass");
  });

  it("when a loaded file differs only in comments and formatting", async () => {
    const result = await check({
      app: { "app.js": `require("dep")` },
      packages: dep({ "index.js": "a(1);" }, { "index.js": "// new note\na( 1 )\n" }),
    });
    expect(result.status).toBe("pass");
    // The file is loaded, so the report must not say that it is not.
    expect(result.evidence).toContain("changed only in comments or formatting");
    expect(result.reasons).toContain(
      "node_modules/dep/index.js changed, loaded, only in comments or formatting",
    );
  });

  it("for one package while another one in the same pull request changes the app", async () => {
    const scenario: Scenario = {
      app: { "app.js": `require("dep")` },
      base: { ...BEFORE, "node_modules/tool": "1.0.0" },
      pr: { ...AFTER, "node_modules/tool": "1.0.1" },
      packages: {
        ...dep({ "index.js": "a()" }, { "index.js": "b()" }),
        "tool@1.0.0": { "index.js": "a()" },
        "tool@1.0.1": { "index.js": "b()" },
      },
    };
    expect((await check({ ...scenario, subject: "tool" })).status).toBe("pass");
    expect((await check(scenario)).status).toBe("differs");
  });
});

it("installs once for all the packages of a run, and answers for each", async () => {
  const cwd = makeApp(
    { "app.js": `require("dep")` },
    { ...BEFORE, "node_modules/tool": "1.0.0" },
    { ...AFTER, "node_modules/tool": "1.0.1" },
  );
  const workRoot = makeTree({});
  dirs.push(cwd, workRoot);
  const seen: RunRequest[] = [];
  const packages = {
    ...dep({ "index.js": "a()" }, { "index.js": "b()" }),
    "tool@1.0.0": { "index.js": "a()" },
    "tool@1.0.1": { "index.js": "b()" },
  };
  const shared = new SharedWork();
  const options = { runCommand: fakeNpm(packages, seen), workRoot };
  const ask = async (subject: string): Promise<string> =>
    (
      await runReachabilityCheck(
        { ...contextFor(cwd, subject, { entryPoints: ["app.js"] }), shared },
        options,
      )
    ).status;

  expect(await ask("tool")).toBe("pass");
  expect(await ask("dep")).toBe("differs");
  expect(seen).toHaveLength(2);
  shared.dispose();
  expect(readdirSync(workRoot)).toEqual([]);
});

describe("the reachability check answers `differs`", () => {
  it("and shows the import path to the changed file", async () => {
    const result = await check({
      app: { "app.js": `\nrequire("./lib/web")`, "lib/web.js": `require("mid")` },
      base: { ...BEFORE, "node_modules/mid": "2.0.0" },
      pr: { ...AFTER, "node_modules/mid": "2.0.0" },
      packages: {
        ...dep({ "index.js": "a()" }, { "index.js": "b()" }),
        "mid@2.0.0": { "index.js": `require("dep")` },
      },
    });
    expect(result.status).toBe("differs");
    expect(result.reasons).toEqual([
      "node_modules/dep/index.js changed: " +
        "app.js:2 -> lib/web.js:1 -> node_modules/mid/index.js:1 -> node_modules/dep/index.js",
    ]);
  });

  it("never treats JSON as equivalent, even when only its spacing changed", async () => {
    const result = await check({
      app: { "app.js": `require("dep/data.json")` },
      packages: dep({ "data.json": `{"a":1}` }, { "data.json": `{ "a": 1 }` }),
    });
    expect(result.status).toBe("differs");
  });

  it("when conditional exports now lead somewhere else", async () => {
    const files = { "a.js": "a()", "b.js": "b()" };
    const result = await check({
      app: { "app.js": `require("dep")` },
      packages: dep(
        { "package.json": { exports: { require: "./a.js", default: "./b.js" } } },
        { "package.json": { exports: { import: "./a.js", default: "./b.js" } } },
        files,
      ),
    });
    expect(result.status).toBe("differs");
  });

  it("when only the module format of the same bytes changed", async () => {
    const result = await check({
      app: { "app.js": `import("dep")` },
      packages: dep(
        { "package.json": { main: "index.js" } },
        { "package.json": { main: "index.js", type: "module" } },
        { "index.js": "a()" },
      ),
    });
    expect(result.status).toBe("differs");
  });

  it("when a dependency moved to another node_modules level", async () => {
    const packages: Packages = {
      "mid@2.0.0": { "index.js": `require("dep")` },
      "dep@1.0.0": { "index.js": "a()" },
      "dep@1.0.1": { "index.js": "b()" },
    };
    const result = await check({
      app: { "app.js": `require("mid")` },
      base: { ...BEFORE, "node_modules/mid": "2.0.0" },
      pr: { ...BEFORE, "node_modules/mid": "2.0.0", "node_modules/mid/node_modules/dep": "1.0.1" },
      path: "node_modules/mid/node_modules/dep",
      packages,
    });
    expect(result.status).toBe("differs");
  });

  it("when an optional dependency appears", async () => {
    const result = await check({
      app: { "app.js": `require("mid")` },
      base: { "node_modules/mid": "2.0.0" },
      pr: { "node_modules/mid": "2.0.0", "node_modules/dep": "1.0.1" },
      packages: {
        ...dep({ "index.js": "" }, { "index.js": "b()" }),
        "mid@2.0.0": { "index.js": `try { require("dep") } catch {}` },
      },
    });
    expect(result.status).toBe("differs");
  });
});

describe("the reachability check answers `unknown`", () => {
  const changed = dep({ "index.js": "a()" }, { "index.js": "b()" });
  const HIDDEN: Readonly<Record<string, string>> = {
    "a computed require": `require("d" + "ep")`,
    createRequire: `import { createRequire } from "module"; createRequire(import.meta.url)("dep")`,
    "an import that does not resolve": `require("./not-there")`,
    "a child process": `require("child_process").fork(script)`,
    "a worker": `const { Worker } = require("node:worker_threads"); new Worker(file)`,
    "reading a package's files": `require("fs").readFileSync("node_modules/dep/index.js")`,
  };
  for (const [name, text] of Object.entries(HIDDEN)) {
    it(`for ${name} in the app`, async () => {
      const result = await check({ app: { "app.js": text }, packages: changed });
      expect(result.status).toBe("unknown");
      expect(result.reasons?.join(" ")).toContain("app.js:1");
    });
  }

  it("for a native addon", async () => {
    const result = await check({
      app: { "app.js": `require("dep")` },
      packages: dep(
        { "x.js": "" },
        { "x.js": "1" },
        {
          "index.js": `require("./addon.node")`,
          "addon.node": "binary",
        },
      ),
    });
    expect(result.status).toBe("unknown");
  });

  it("for an install script in a changed package, even an unused one", async () => {
    const result = await check({
      app: { "app.js": "" },
      packages: dep(
        { "index.js": "a()" },
        { "index.js": "b()", "package.json": { scripts: { postinstall: "node x.js" } } },
      ),
    });
    expect(result.status).toBe("unknown");
    expect(result.reasons).toEqual(["node_modules/dep has an install script"]);
  });

  it("for a changed package that can find its own files at runtime", async () => {
    const reader = `require("fs").readFileSync(__dirname + "/table.txt")`;
    const result = await check({
      app: { "app.js": `require("dep")` },
      packages: dep({ "table.txt": "1" }, { "table.txt": "2" }, { "index.js": reader }),
    });
    expect(result.status).toBe("unknown");
    expect(result.reasons?.join(" ")).toContain("__dirname");
  });

  it("but not for an unchanged package doing the same", async () => {
    const result = await check({
      app: { "app.js": `require("mid")` },
      base: { ...BEFORE, "node_modules/mid": "2.0.0" },
      pr: { ...AFTER, "node_modules/mid": "2.0.0" },
      packages: {
        ...changed,
        "mid@2.0.0": { "lib/x.js": `read(__dirname, "../data")`, "index.js": `require("./lib/x")` },
      },
    });
    expect(result.status).toBe("pass");
  });

  it("for an unchanged package that climbs out of its own directory", async () => {
    const result = await check({
      app: { "app.js": `require("mid")` },
      base: { ...BEFORE, "node_modules/mid": "2.0.0" },
      pr: { ...AFTER, "node_modules/mid": "2.0.0" },
      packages: { ...changed, "mid@2.0.0": { "index.js": `read(__dirname, "../dep/index.js")` } },
    });
    expect(result.status).toBe("unknown");
  });

  it("when something cannot be followed, even though a change was found", async () => {
    // `differs` would let a tested upgrade merge on a list of reachable code
    // that is known to be incomplete.
    const result = await check({
      app: { "app.js": `require("dep"); require(name)` },
      packages: changed,
    });
    expect(result.status).toBe("unknown");
  });

  it("when the entry point is not in a clean checkout", async () => {
    const result = await check({
      app: { "app.js": "", ".gitignore": "dist\n", "dist/main.js": "" },
      packages: changed,
      policy: { entryPoints: ["dist/main.js"] },
    });
    expect(result.status).toBe("unknown");
    expect(result.reasons?.join(" ")).toContain("dist/main.js");
  });

  it("when nobody said where the app starts, without installing anything", async () => {
    const seen: RunRequest[] = [];
    const result = await check({
      app: { "app.js": "", "package.json": { scripts: { start: "next start" } } },
      packages: changed,
      policy: { entryPoints: [] },
      seen,
    });
    expect(result.status).toBe("unknown");
    expect(result.reasons?.join(" ")).toContain("entryPoints");
    expect(seen).toEqual([]);
  });

  it("when an install fails", async () => {
    const cwd = makeApp({ "app.js": "" }, BEFORE, AFTER);
    dirs.push(cwd);
    const result = await runReachabilityCheck(contextFor(cwd, "dep", { entryPoints: ["app.js"] }), {
      runCommand: async () => ({ exitCode: 1, timedOut: false, crashed: false, outputBytes: 0 }),
    });
    expect(result.status).toBe("unknown");
    expect(result.evidence).toContain("install");
  });
});

describe("the reachability check installs safely", () => {
  it("with scripts off and no credentials in the environment", async () => {
    const seen: RunRequest[] = [];
    process.env["NPM_TOKEN"] = "secret";
    try {
      await check({
        app: { "app.js": "" },
        packages: dep({ "index.js": "a()" }, { "index.js": "b()" }),
        seen,
      });
    } finally {
      delete process.env["NPM_TOKEN"];
    }
    expect(seen).toHaveLength(2);
    for (const request of seen) {
      expect(request.args).toContain("--ignore-scripts");
      expect(request.env).not.toHaveProperty("NPM_TOKEN");
    }
  });
});

describe("entryPointsOf", () => {
  it("prefers the policy", () => {
    expect(entryPointsOf(["src/a.ts"], { main: "b.js" }).entries).toEqual(["src/a.ts"]);
  });

  it("collects main, bin and plain start scripts", () => {
    const { entries } = entryPointsOf([], {
      main: "./index.js",
      bin: { x: "bin/x.js" },
      scripts: { start: "node server.js", "start:worker": "node worker.js", test: "vitest" },
    });
    expect(entries).toEqual(["index.js", "bin/x.js", "server.js", "worker.js"]);
  });

  it("gives up on a start script it cannot read, whatever else is there", () => {
    for (const start of ["next start", "node -r x server.js", "node a.js && node b.js"]) {
      expect(entryPointsOf([], { main: "index.js", scripts: { start } }).problem).toBeDefined();
    }
  });
});
