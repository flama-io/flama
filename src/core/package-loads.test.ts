/**
 * Tests for the loads of the build-and-test check. The ones under "a real load"
 * run real processes in a network namespace, so they need a system that allows it;
 * the rest runs everywhere.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { runBuildTestCheck } from "./build-test.js";
import { spawnRunner, type CommandRunner, type RunRequest } from "./build-test-spawn.js";
import { childEnvironment } from "./child-env.js";
import type { CheckContext } from "./checks.js";
import {
  canCutNetwork,
  compareLoads,
  isLoadFailure,
  loadPackage,
  packagesToLoad,
  packagesWithoutTheirScript,
  type LoadError,
  type LoadOutcome,
  type PackageLoad,
} from "./package-loads.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A directory with the given files. */
function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "flama-loads-"));
  tempDirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const child = { runCommand: spawnRunner, env: childEnvironment() };
const isolated = await canCutNetwork(child, tmpdir());

const none: ReadonlySet<string> = new Set();
const load = (specifier: string, form: PackageLoad["form"] = "import"): PackageLoad => ({
  specifier,
  form,
  directory: "",
});
const failure = (message: string, rest: Partial<LoadError> = {}): LoadError => ({
  name: "Error",
  message,
  stack: "",
  ...rest,
});

describe("packagesToLoad", () => {
  it("lists installed packages with the way they are asked for", () => {
    const root = tree({
      "package.json": "{}",
      "src/a.ts":
        'import x from "one";\nimport type { T } from "types-only";\nimport "node:fs";\nimport "./b";\nimport "@/lib";\nimport "@scope/two/deep";\nimport "not-installed";',
      "src/b.cjs": 'require("one"); require("path");',
      "packages/app/package.json": "{}",
      "packages/app/index.js": 'import "nested";',
      "node_modules/one/package.json": "{}",
      "node_modules/types-only/package.json": "{}",
      "node_modules/@scope/two/package.json": "{}",
      "packages/app/node_modules/nested/package.json": "{}",
    });
    const loads = packagesToLoad(root, root);
    expect(loads).toHaveLength(4);
    expect(loads).toEqual(
      expect.arrayContaining([
        { specifier: "one", form: "import", directory: "" },
        { specifier: "one", form: "require", directory: "" },
        { specifier: "@scope/two/deep", form: "import", directory: "" },
        { specifier: "nested", form: "import", directory: join("packages", "app") },
      ]),
    );
  });
});

describe("isLoadFailure", () => {
  it.each([
    ["two versions that do not fit", failure("Incompatible React versions")],
    ["a missing package", failure("Cannot find package 'peer' imported from /x/index.js")],
    ["an export that is gone", failure("no", { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" })],
    ["ESM that cannot be required", failure("no", { code: "ERR_REQUIRE_ESM" })],
  ])("counts %s", (_what, error) => {
    expect(isLoadFailure(error, none)).toBe(true);
  });

  it.each([
    ["a browser", failure("window is not defined", { name: "ReferenceError" })],
    ["a stylesheet", failure("no", { code: "ERR_UNKNOWN_FILE_EXTENSION" })],
    ["a path only a bundler finds", failure("Cannot find module '/x/lib/file' imported from /x")],
    ["the network", failure("no", { code: "ENETUNREACH" })],
    ["a compiled add-on", failure("Could not locate the bindings file. Tried: …")],
  ])("leaves out a package that wants %s", (_what, error) => {
    expect(isLoadFailure(error, none)).toBe(false);
  });

  it("leaves out a package whose install script did not run", () => {
    const error = failure("no", { stack: "at /tmp/pr/node_modules/native/index.js:1:1" });
    expect(isLoadFailure(error, new Set(["native"]))).toBe(false);
    expect(isLoadFailure(error, new Set(["nat"]))).toBe(true);
  });
});

describe("packagesWithoutTheirScript", () => {
  it("names those that have one and are not allowed to run it", () => {
    const lock = JSON.stringify({
      packages: {
        "": { hasInstallScript: true },
        "node_modules/plain": {},
        "node_modules/allowed": { hasInstallScript: true },
        "node_modules/plain/node_modules/@scope/native": { hasInstallScript: true },
      },
    });
    expect([...packagesWithoutTheirScript(lock, ["allowed"])]).toEqual(["@scope/native"]);
  });
});

describe("compareLoads", () => {
  const loaded: LoadOutcome = { status: "loaded" };
  const failed: LoadOutcome = { status: "failed", error: failure("\nboom\nmore") };
  const unknown: LoadOutcome = { status: "unknown" };
  const compare = (base: LoadOutcome, first?: LoadOutcome, second?: LoadOutcome) =>
    compareLoads([load("pkg")], async (side, _load, attempt) =>
      side === "base" ? base : attempt === 1 ? first : second,
    );

  it("reports one that loads on the base and fails twice on the pull request", async () => {
    expect(await compare(loaded, failed, failed)).toEqual([{ specifier: "pkg", message: "boom" }]);
  });

  it.each([
    ["fails on the base too", failed, failed, failed],
    ["has no answer on the base", unknown, failed, failed],
    ["loads the second time", loaded, failed, loaded],
    ["has no answer on the pull request", loaded, unknown, unknown],
    ["ran out of time", loaded, undefined, undefined],
  ])("reports nothing when it %s", async (_what, base, first, second) => {
    expect(await compare(base, first, second)).toEqual([]);
  });
});

describe("a machine that cannot cut the network", () => {
  it("loads nothing", async () => {
    const { cwd, context, options, commands } = project((request) =>
      request.command === "unshare" ? 1 : undefined,
    );
    const lines: string[] = [];
    const result = await runBuildTestCheck({ ...context(cwd), log: (l) => lines.push(l) }, options);
    expect(result.status).toBe("pass");
    expect(commands.filter(({ command }) => command === "unshare")).toHaveLength(1);
    expect(lines.join("\n")).toContain("cannot run them without network");
  });
});

/** An app that imports `widget`, whose new version needs a package that is not there. */
function project(answer: (request: RunRequest) => number | undefined) {
  const manifest = JSON.stringify({ name: "host", scripts: { test: "test" } });
  const lock = JSON.stringify({ lockfileVersion: 3, packages: {} });
  const cwd = tree({
    "package.json": manifest,
    "package-lock.json": lock,
    "index.mjs": 'import "widget";',
  });
  const commands: RunRequest[] = [];
  const runCommand: CommandRunner = async (request) => {
    commands.push(request);
    if (request.args?.[0] === "ci") {
      const at = join(request.cwd, "node_modules", "widget");
      mkdirSync(at, { recursive: true });
      const old = request.cwd.endsWith("base");
      writeFileSync(join(at, "index.js"), old ? "" : 'require("widget-peer");');
    }
    const exitCode = answer(request);
    if (exitCode === undefined && request.command === "unshare") return spawnRunner(request);
    return { exitCode: exitCode ?? 0, timedOut: false, crashed: false, outputBytes: 9 };
  };
  const context = (at: string): CheckContext => ({
    change: {
      name: "widget",
      kind: "changed",
      role: "production",
      scope: "direct",
      workspace: false,
      fromVersion: "1.0.0",
      toVersion: "2.0.0",
      lockfilePath: "node_modules/widget",
      alias: undefined,
      integrityChanged: true,
    },
    baseRef: "main",
    cwd: at,
    log: () => undefined,
  });
  const readBaseFile = async (path: string) => ({
    ok: true as const,
    value: path === "package.json" ? manifest : lock,
  });
  return { cwd, context, commands, options: { runCommand, readBaseFile, env: process.env } };
}

// In CI these must run: they are what proves that a load has no network.
describe.skipIf(!isolated && process.env["CI"] === undefined)("a real load", () => {
  const packages = (files: Record<string, string>): string =>
    tree(Object.fromEntries(Object.entries(files).map(([k, v]) => [`node_modules/${k}`, v])));
  const run = (root: string, what: PackageLoad): Promise<LoadOutcome> =>
    loadPackage(child, root, what, join(root, "report.json"), none);

  it("loads with import and with require", async () => {
    const root = packages({ "good/index.js": "module.exports = 1;" });
    expect(await run(root, load("good"))).toEqual({ status: "loaded" });
    expect(await run(root, load("good", "require"))).toEqual({ status: "loaded" });
  });

  it("reports what the package throws", async () => {
    const root = packages({ "bad/index.js": 'throw new Error("does not fit");' });
    for (const form of ["import", "require"] as const) {
      expect(await run(root, load("bad", form))).toMatchObject({
        status: "failed",
        error: { message: "does not fit" },
      });
    }
  });

  it("has no answer for a package that ends the process", async () => {
    const root = packages({ "exits/index.js": "process.exit(0);" });
    expect(await run(root, load("exits"))).toEqual({ status: "unknown" });
  });

  it("gives the package no way to a server that is there", async () => {
    let connections = 0;
    const server = createServer((socket) => {
      connections++;
      socket.destroy();
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as { port: number };
    const root = packages({
      "caller/index.mjs": `import { connect } from "node:net";
        await new Promise((ok, no) => connect(${String(port)}, "127.0.0.1", ok).on("error", no));`,
      "caller/package.json": '{"exports":"./index.mjs"}',
    });
    try {
      expect(await run(root, load("caller"))).toEqual({ status: "unknown" });
      expect(connections).toBe(0);
      // The same code does reach it with the network on, so the test proves something.
      await spawnRunner({
        command: process.execPath,
        args: ["-e", 'import("caller")'],
        cwd: root,
        env: child.env,
        timeoutMs: 10_000,
      });
      expect(connections).toBe(1);
    } finally {
      server.close();
    }
  });

  it("makes the upgrade breaking when a package stops loading", async () => {
    const { cwd, context, options } = project(() => undefined);
    const result = await runBuildTestCheck(context(cwd), options);
    expect(result.status).toBe("fail");
    expect(result.evidence).toContain("`widget` can no longer be loaded");
    expect(result.reasons?.[0]).toContain("Cannot find module 'widget-peer'");
  });

  it("says so in a project without passing tests too", async () => {
    const { cwd, context, options } = project((r) =>
      r.command === "npm run test" ? 1 : undefined,
    );
    expect((await runBuildTestCheck(context(cwd), options)).status).toBe("fail");
  });
});
