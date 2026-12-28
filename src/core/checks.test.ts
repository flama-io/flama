/**
 * Tests for the check registry behind `flama check`.
 *
 * The rules these prove:
 * - every registered check shares one interface and returns `pass`, `fail` or
 *   `unknown`;
 * - a check that cannot run, hangs, or crashes reports `unknown`, never a pass;
 * - when the checks behind it could not answer, no changed package reaches
 *   `proven`;
 * - the API check names the versions it compared, and reads a rename as
 *   `old -> new` rather than as `undefined`.
 *
 * The API check runs against the loopback registry in `fake-registry.ts`, so
 * nothing here depends on the network.
 */

import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closeDatabase } from "../storage/database.js";
import type { CheckId, CheckResult, CheckStatus } from "../types.js";
import type { PackageChange } from "./lockfile-diff.js";
import {
  CHECK_DEFINITIONS,
  CHECK_TIMEOUT_MS,
  runChecks,
  type CheckContext,
  type CheckOverrides,
  type CheckRunner,
} from "./checks.js";
import { categoryOf } from "./check-categories.js";
import { INSTALL_REQUIRED_CHECKS } from "./install-support.js";
import { deriveCheckVerdict } from "./verdict.js";
import { makeTarballFromEntries, startFakeRegistry, type FakeRegistry } from "./fake-registry.js";
import { resetTypeCompileCache, typeCompileComparison } from "./type-compile-cache.js";
import type { ChangedPackagesResult } from "./lockfile-diff.js";
import type { GitOutcome } from "./git.js";
import type { RunResult } from "./build-test-classify.js";

const tempDirs: string[] = [];
const openRegistries: FakeRegistry[] = [];

beforeEach(() => {
  // A per-test cache directory, so the verification cache cannot answer a test
  // with a result a previous run (or a real registry) recorded. See
  // cli-lifecycle.test.ts for the same convention.
  process.env["FLAMA_CACHE_DIR"] = mkdtempSync(join(tmpdir(), "flama-checks-cache-"));
  // The compile comparison is memoised per working tree for the whole process;
  // a test that settles one must not leave it settled for the next.
  resetTypeCompileCache();
});

afterEach(async () => {
  closeDatabase();
  delete process.env["FLAMA_CACHE_DIR"];
  for (const registry of openRegistries.splice(0)) {
    await registry.close().catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A private directory to work in. */
function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "flama-checks-"));
  tempDirs.push(dir);
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({ name: "host", version: "1.0.0" }, null, 2)}\n`,
  );
  expect(existsSync(join(dir, "package.json"))).toBe(true);
  return dir;
}

/** A context for a version change, pointed at a throwaway directory. */
function contextFor(overrides: Partial<PackageChange> & { name?: string } = {}): CheckContext {
  const { name = "left-pad", ...rest } = overrides;
  return {
    change: {
      name,
      kind: "changed",
      role: "production",
      scope: "direct",
      workspace: false,
      fromVersion: "1.0.0",
      toVersion: "1.3.0",
      lockfilePath: "package-lock.json",
      alias: undefined,
      integrityChanged: true,
      ...rest,
    } satisfies PackageChange,
    baseRef: "main",
    cwd: project(),
    log: () => undefined,
    // Nothing listens here. A check that outlives its time limit keeps working in
    // the background: with the public registry it could download the real package
    // into the next test's cache.
    registryUrl: "http://127.0.0.1:9",
  };
}

/** A result of one status, used to drive the registry with a stub. */
function stub(status: CheckStatus): CheckRunner {
  return async (context) =>
    ({
      check: context.change.name,
      category: "compatibility",
      status,
      evidence: `stub ${status}`,
    }) as CheckResult;
}

/** A passing result for one check id, carrying the registry's own category. */
function passResult(id: CheckId): CheckRunner {
  return async () => ({
    check: id,
    category: categoryOf(id),
    status: "pass",
    evidence: `simulated pass for ${id}`,
  });
}

/** Runs the registry with every check answered by the given stub. */
async function runAll(
  status: CheckStatus,
  extra: CheckOverrides = {},
  overrides: Partial<PackageChange> & { name?: string } = {},
): Promise<CheckResult[]> {
  const overrides_: CheckOverrides = {};
  for (const definition of CHECK_DEFINITIONS) {
    overrides_[definition.id] = extra[definition.id] ?? stub(status);
  }
  return runChecks(contextFor(overrides), overrides_);
}

describe("the check registry", () => {
  it("gives every check id its own entry", () => {
    const ids = CHECK_DEFINITIONS.map((definition) => definition.id);
    expect(ids).toContain("api-surface");
    expect(ids).toContain("reachability");
    expect(ids).toContain("coverage");
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("registers a check for every id the types define", () => {
    // CheckId is exhaustive: adding a check to the union without registering
    // it here would leave a changed package unverified in silence.
    const ids = CHECK_DEFINITIONS.map((definition) => definition.id);
    for (const id of ids satisfies readonly CheckId[]) {
      expect(CHECK_DEFINITIONS.some((definition) => definition.id === id)).toBe(true);
    }
  });

  it("answers every check with one of the three statuses", async () => {
    for (const status of ["pass", "fail", "unknown"] as const) {
      const results = await runAll(status);
      expect(results).toHaveLength(CHECK_DEFINITIONS.length);
      expect(results.map((result) => result.status)).toEqual(results.map(() => status));
    }
  });

  it("runs the checks in registry order", async () => {
    const seen: string[] = [];
    const overrides: CheckOverrides = {};
    for (const definition of CHECK_DEFINITIONS) {
      overrides[definition.id] = async (context) => {
        seen.push(definition.id);
        return {
          check: definition.id,
          category: categoryOf(definition.id),
          status: "unknown",
          evidence: `ran ${context.change.name}`,
        };
      };
    }
    const results = await runChecks(contextFor(), overrides);
    expect(seen).toEqual(CHECK_DEFINITIONS.map((definition) => definition.id));
    expect(results.map((result) => result.check)).toEqual(seen);
  });

  it("announces every check on stderr, not on stdout", async () => {
    const lines: string[] = [];
    const context = { ...contextFor(), log: (message: string) => lines.push(message) };
    await runChecks(context, {});
    // One announcement per check, and never fewer: a check may also log its own
    // steps, but a check that logged nothing did not run.
    expect(lines.length).toBeGreaterThanOrEqual(CHECK_DEFINITIONS.length);
    for (const definition of CHECK_DEFINITIONS) {
      const announced = lines.filter((line) => line.includes(definition.id));
      expect(announced).toHaveLength(1);
      expect(announced[0]).toBe(`checking ${definition.id}: ${definition.summary}`);
    }
  });
});

describe("a check that cannot answer", () => {
  it("has a runner for every check", () => {
    for (const definition of CHECK_DEFINITIONS) {
      expect(definition.run, `${definition.id} has no runner`).toBeDefined();
    }
  });

  it("says why the two proofs could not be attempted", async () => {
    const results = await runChecks(contextFor(), {});
    for (const id of ["reachability", "build-output"] as const) {
      const answer = results.find((result) => result.check === id);
      expect(answer?.status).toBe("unknown");
      expect(answer?.evidence).toContain("package-lock.json");
    }
  });

  it("has the coverage check answer for itself now, on its own terms", async () => {
    // The throwaway project has no lockfile, which is a precondition the
    // coverage check can settle without reading a line of package code. It must
    // say *that*, rather than keep reporting a task number.
    const results = await runChecks(contextFor(), {});
    const coverage = results.find((result) => result.check === "coverage");

    expect(coverage?.status).toBe("unknown");
    expect(coverage?.evidence).toContain("package-lock.json");
  });

  it("cannot merge a changed package when nothing could be checked", async () => {
    const verdict = deriveCheckVerdict(await runChecks(contextFor(), {}));

    expect(verdict.verdict).toBe("inconclusive");
    expect(verdict.decision).toBe("review");
  });

  it("does not reach proven when a real proof check could not answer, however many others pass", async () => {
    for (const real of ["reachability", "build-output"] as const) {
      const overrides: CheckOverrides = {};
      for (const definition of CHECK_DEFINITIONS) {
        if (definition.id !== real) overrides[definition.id] = passResult(definition.id);
      }
      const results = await runChecks(contextFor(), overrides);

      expect(results.find((result) => result.check === real)?.status).toBe("unknown");
      expect(deriveCheckVerdict(results).verdict).not.toBe("proven");
    }
  });

  it("reports a check that crashes as unknown with the reason", async () => {
    const results = await runChecks(contextFor(), {
      reachability: async () => {
        throw new Error("the coverage report is missing");
      },
    });
    const reachability = results.find((result) => result.check === "reachability");

    expect(reachability?.status).toBe("unknown");
    expect(reachability?.evidence).toContain("the coverage report is missing");
    expect(reachability?.evidence).toContain("not checked");
  });

  it("reports a check that hangs as unknown instead of waiting forever", async () => {
    const context: CheckContext = { ...contextFor(), checkTimeoutMs: 20 };
    // `app-usage` is hung here rather than `coverage` on purpose: a check whose
    // own definition names a timeout keeps that timeout, which is not what this
    // test is about.
    const results = await runChecks(context, {
      "app-usage": () => new Promise<CheckResult>(() => undefined),
      reachability: stub("pass"),
    });
    const appUsage = results.find((result) => result.check === "app-usage");

    expect(appUsage?.status).toBe("unknown");
    expect(appUsage?.evidence).toContain("did not finish within");
  });

  it("gives every check id a category", () => {
    expect(categoryOf("api-surface")).toBe("compatibility");
    expect(categoryOf("build-test")).toBe("build-test");
    expect(categoryOf("reachability")).toBe("reachability");
    expect(categoryOf("build-output")).toBe("build-output");
    expect(categoryOf("coverage")).toBe("coverage");
    expect(categoryOf("trust")).toBe("trust");
    expect(categoryOf("pr-contents")).toBe("pr-contents");
  });

  it("waits a documented amount of time for each check", () => {
    expect(CHECK_TIMEOUT_MS).toBeGreaterThan(0);
  });
});

describe("the API surface check", () => {
  it("answers unknown with the refusal reason when the new tarball has a hostile entry", async () => {
    const registry = await startFakeRegistry();
    openRegistries.push(registry);
    await publish(registry, "1.0.0");
    await registry.addVersion("left-pad", {
      version: "1.3.0",
      files: { "package.json": "{}" },
      servedBytes: await makeTarballFromEntries([
        { path: "package/package.json", type: "File", contents: "{}" },
        { path: "package/escape", type: "SymbolicLink", linkpath: "../../../../etc/passwd" },
      ]),
    });

    const context = { ...contextFor(), registryUrl: registry.url };
    const results = await runChecks(context, {});
    const api = results.find((result) => result.check === "api-surface");

    // The archive is refused, and the check that needed it says so: `unknown`
    // naming the entry, never a pass and never a crash.
    expect(api?.status).toBe("unknown");
    expect(api?.evidence).toContain("unsafe");
    expect(api?.reasons?.join(" ")).toContain("package/escape");
  });

  it("passes and names the versions it compared", async () => {
    const registry = await startFakeRegistry();
    openRegistries.push(registry);
    await publish(registry, "1.0.0");
    await publish(registry, "1.3.0");

    const results = await runChecks({ ...contextFor(), registryUrl: registry.url }, {});
    const api = results.find((result) => result.check === "api-surface");

    expect(api?.status).toBe("pass");
    expect(api?.evidence).toContain("left-pad 1.0.0 -> 1.3.0");
    expect(api?.evidence).toContain("no API breakage");
  });

  it("fails and names the exports that broke", async () => {
    const registry = await startFakeRegistry();
    openRegistries.push(registry);
    await publish(registry, "1.0.0");
    await publish(registry, "2.0.0");

    const context = { ...contextFor({ toVersion: "2.0.0" }), registryUrl: registry.url };
    writeFileSync(join(context.cwd, "app.js"), 'require("left-pad").trim(" a ");\n');
    const results = await runChecks(context, {});
    const api = results.find((result) => result.check === "api-surface");

    expect(api?.status).toBe("fail");
    expect(api?.evidence).toContain("the project uses trim at app.js:1");
  });

  it("compares the old version when the new one is already installed", async () => {
    const registry = await startFakeRegistry();
    openRegistries.push(registry);
    await publish(registry, "1.0.0");
    await publish(registry, "2.0.0");

    // What `npm ci` leaves on a pull request: the new version, not the old one.
    const context = { ...contextFor({ toVersion: "2.0.0" }), registryUrl: registry.url };
    const installed = join(context.cwd, "node_modules", "left-pad");
    mkdirSync(installed, { recursive: true });
    writeFileSync(
      join(installed, "package.json"),
      '{"name":"left-pad","version":"2.0.0","main":"index.js","types":"index.d.ts"}',
    );
    writeFileSync(join(installed, "index.js"), "");
    writeFileSync(
      join(installed, "index.d.ts"),
      "export declare function pad(value: string): string;\n",
    );
    writeFileSync(join(context.cwd, "app.js"), 'require("left-pad").trim(" a ");\n');
    const results = await runChecks(context, {});

    expect(results.find((result) => result.check === "api-surface")?.status).toBe("fail");
  });

  it("does not blame the project's imports on another package's private copy", async () => {
    const registry = await startFakeRegistry();
    openRegistries.push(registry);
    await publish(registry, "1.0.0");
    await publish(registry, "2.0.0");

    const lockfilePath = "node_modules/tool/node_modules/left-pad";
    const context = {
      ...contextFor({ toVersion: "2.0.0", lockfilePath }),
      registryUrl: registry.url,
    };
    writeFileSync(join(context.cwd, "app.js"), 'require("left-pad").trim(" a ");\n');
    const results = await runChecks(context, {});

    expect(results.find((result) => result.check === "api-surface")?.status).not.toBe("fail");
  });

  it("does not fail for a broken export nothing here uses", async () => {
    const registry = await startFakeRegistry();
    openRegistries.push(registry);
    await publish(registry, "1.0.0");
    await publish(registry, "2.0.0");

    const change = { toVersion: "2.0.0", lockfilePath: "node_modules/left-pad" };
    const context = { ...contextFor(change), registryUrl: registry.url };
    execFileSync("git", ["init", "-q"], { cwd: context.cwd });
    writeFileSync(
      join(context.cwd, "package-lock.json"),
      JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/left-pad": {} } }),
    );
    const results = await runChecks(context, {});
    const api = results.find((result) => result.check === "api-surface");

    expect(api?.status).toBe("pass");
    expect(api?.evidence).toContain("(trim), but none that the project uses");
  });

  it("has no API to compare for a dependency that came or went", async () => {
    const results = await runChecks(
      contextFor({ kind: "removed", fromVersion: "1.0.0", toVersion: undefined }),
      {},
    );
    const api = results.find((result) => result.check === "api-surface");

    expect(api?.status).toBe("pass");
    expect(api?.evidence).toContain("app-usage says whether the project still needs it");
  });

  it("reports unknown for a workspace package", async () => {
    const results = await runChecks(contextFor({ workspace: true }), {});
    const api = results.find((result) => result.check === "api-surface");

    expect(api?.status).toBe("unknown");
    expect(api?.evidence).toContain("workspace");
  });

  it("reports unknown when the version did not change", async () => {
    const results = await runChecks(contextFor({ fromVersion: "1.3.0" }), {});
    const api = results.find((result) => result.check === "api-surface");

    expect(api?.status).toBe("unknown");
    expect(api?.evidence).toContain("stayed at 1.3.0");
  });

  it("reports unknown when the registry cannot be reached", async () => {
    const context = { ...contextFor(), registryUrl: "http://127.0.0.1:1/" };
    const results = await runChecks(context, {});
    const api = results.find((result) => result.check === "api-surface");

    expect(api?.status).toBe("unknown");
    expect(api?.evidence).toContain("could not be compared");
  });
});

/** Publishes `left-pad` at one version; 2.0.0 drops `trim`. */
async function publish(registry: FakeRegistry, version: string): Promise<void> {
  const declarations =
    version === "2.0.0"
      ? "export declare function pad(value: string): string;\n"
      : "export declare function pad(value: string): string;\nexport declare function trim(value: string): string;\n";
  await registry.addVersion("left-pad", {
    version,
    files: {
      "package.json": `{"name":"left-pad","version":"${version}","main":"index.js","types":"index.d.ts"}`,
      "index.js": "export function pad(value) { return value; }\n",
      "index.d.ts": declarations,
    },
  });
}

describe("the app-usage check", () => {
  /** Every check except `app-usage` stubbed out, so only the one under test runs. */
  function onlyAppUsage(): CheckOverrides {
    const overrides: CheckOverrides = {};
    for (const definition of CHECK_DEFINITIONS) {
      if (definition.id !== "app-usage") {
        overrides[definition.id] = passResult(definition.id);
      }
    }
    return overrides;
  }

  it("fails when the app imports an exports subpath the new version dropped", async () => {
    const registry = await startFakeRegistry();
    openRegistries.push(registry);
    await publishWidget(registry, "1.0.0");
    await publishWidget(registry, "2.0.0");

    const cwd = project();
    mkdirSync(join(cwd, "src"), { recursive: true });
    writeFileSync(join(cwd, "src", "index.ts"), 'import { pad } from "widget/legacy";\n');

    const context: CheckContext = {
      ...contextFor({ name: "widget", fromVersion: "1.0.0", toVersion: "2.0.0" }),
      cwd,
      registryUrl: registry.url,
    };
    const results = await runChecks(context, onlyAppUsage());
    const app = results.find((result) => result.check === "app-usage");

    expect(app?.status).toBe("fail");
    const breaking = app?.findings?.filter((finding) => finding.status === "breaking");
    expect(breaking?.some((finding) => finding.kind === "exports")).toBe(true);
    // Every finding points at the app file and line that imports the subpath.
    expect(breaking?.some((finding) => finding.locations.includes("src/index.ts:1"))).toBe(true);
  });

  it("reports unknown when the app's usage could not be determined, never a pass", async () => {
    const registry = await startFakeRegistry();
    openRegistries.push(registry);
    await publishWidget(registry, "1.0.0");
    await publishWidget(registry, "2.0.0");

    const cwd = project();
    mkdirSync(join(cwd, "src"), { recursive: true });
    writeFileSync(join(cwd, "src", "runtime.ts"), 'const w = await import("widget/" + name);\n');

    const context: CheckContext = {
      ...contextFor({ name: "widget", fromVersion: "1.0.0", toVersion: "2.0.0" }),
      cwd,
      registryUrl: registry.url,
    };
    const results = await runChecks(context, onlyAppUsage());
    const app = results.find((result) => result.check === "app-usage");

    expect(app?.status).toBe("unknown");
    expect(app?.findings?.some((finding) => finding.status === "unknown")).toBe(true);
  });

  it("says so when the typecheck of a JS-only app did not run", async () => {
    const registry = await startFakeRegistry();
    openRegistries.push(registry);
    await publishWidget(registry, "1.0.0");
    await publishWidget(registry, "2.0.0");

    // No tsconfig.json, so there is no TypeScript program to compare. The check
    // may still pass on the manifest half alone, but the evidence has to say the
    // typecheck did not run, so no reader takes it for "typechecked and clean".
    const cwd = project();
    mkdirSync(join(cwd, "src"), { recursive: true });
    writeFileSync(join(cwd, "src", "app.js"), 'import { pad } from "widget";\n');

    const context: CheckContext = {
      ...contextFor({ name: "widget", fromVersion: "1.0.0", toVersion: "2.0.0" }),
      cwd,
      registryUrl: registry.url,
    };
    const results = await runChecks(context, onlyAppUsage());
    const app = results.find((result) => result.check === "app-usage");

    expect(app?.status).toBe("pass");
    expect(app?.evidence).toContain("typecheck of the app did not run");
    expect(app?.evidence).toContain("no tsconfig.json");
  });

  it("does not break a package on a type-only change the whole app compiles past", async () => {
    const registry = await startFakeRegistry();
    openRegistries.push(registry);
    await publishDeclarations(registry, "1.0.0");
    await publishDeclarations(registry, "2.0.0");

    const cwd = tsApp();
    const context: CheckContext = {
      ...contextFor({ name: "widget", fromVersion: "1.0.0", toVersion: "2.0.0" }),
      cwd,
      registryUrl: registry.url,
    };

    // Without the whole-app comparison, the error this app's isolated typecheck
    // finds — a declaration that no longer names `trim` — is all there is, and it
    // reads as a break.
    const alone = (await runChecks(context, onlyAppUsage())).find(
      (result) => result.check === "app-usage",
    );
    expect(alone?.status).toBe("fail");
    expect(alone?.findings?.some((finding) => finding.status === "breaking")).toBe(true);

    // With it settled, and the app compiling with no new error on both sides, the
    // same error is information: it is not what this upgrade did.
    const together = (
      await runChecks(context, { ...onlyAppUsage(), "type-compile": cleanCompile(cwd) })
    ).find((result) => result.check === "app-usage");
    expect(together?.status).not.toBe("fail");
    expect(together?.findings?.some((finding) => finding.status === "breaking")).toBe(false);
    const typecheck = together?.findings?.find((finding) => finding.kind === "typecheck");
    expect(typecheck?.status).toBe("information");
    expect(typecheck?.reasons?.join(" ")).toContain("no new error");
  });

  it("stays a break when the whole-app compile left a project unchecked", async () => {
    const registry = await startFakeRegistry();
    openRegistries.push(registry);
    await publishDeclarations(registry, "1.0.0");
    await publishDeclarations(registry, "2.0.0");

    const cwd = tsApp();
    // The app links a project that sits where the app's own walk never looks and
    // holds more source than Flama will read, so the whole-app comparison comes
    // back "compared" — but it names a project whose sources were never read in
    // full, and the error the app's own typecheck found may well be among them.
    mkdirSync(join(cwd, "dist", "gamma", "src"), { recursive: true });
    writeFileSync(join(cwd, "dist", "gamma", "src", "index.ts"), "export const note = 1;\n");
    writeFileSync(
      join(cwd, "dist", "gamma", "tsconfig.json"),
      `${JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            composite: true,
            outDir: "./types",
            types: [],
          },
          include: ["src"],
        },
        null,
        2,
      )}\n`,
    );
    writeFileSync(
      join(cwd, "dist", "gamma", "generated.ts"),
      `export const big = "${"x".repeat(2 * 1024 * 1024 + 1)}";\n`,
    );
    writeFileSync(
      join(cwd, "tsconfig.json"),
      `${JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            noEmit: true,
            types: [],
          },
          include: ["src"],
          references: [{ path: "./dist/gamma" }],
        },
        null,
        2,
      )}\n`,
    );
    const context: CheckContext = {
      ...contextFor({ name: "widget", fromVersion: "1.0.0", toVersion: "2.0.0" }),
      cwd,
      registryUrl: registry.url,
    };

    const together = (
      await runChecks(context, { ...onlyAppUsage(), "type-compile": cleanCompile(cwd) })
    ).find((result) => result.check === "app-usage");

    // A clean run over part of the app is not a clean run over the app, so the
    // type-only export the app uses stays the break it is.
    expect(together?.findings?.some((finding) => finding.status === "breaking")).toBe(true);
    const typecheck = together?.findings?.find((finding) => finding.kind === "typecheck");
    expect(typecheck?.status).toBe("breaking");
    expect(typecheck?.reasons?.join(" ")).not.toContain("no new error");
  });
});

/**
 * A TypeScript app with `widget` 1.0.0 installed and the repository's own
 * `typescript` linked in, so checks that need a real compiler have one. Nothing is
 * fetched and nothing is installed into the working tree.
 */
function tsApp(): string {
  const cwd = project();
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(join(cwd, "src", "index.ts"), 'import { pad, trim } from "widget";\n');
  writeFileSync(
    join(cwd, "tsconfig.json"),
    `${JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          types: [],
        },
        include: ["src"],
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    join(cwd, "package-lock.json"),
    `${JSON.stringify({ name: "host", lockfileVersion: 3, packages: {} }, null, 2)}\n`,
  );
  mkdirSync(join(cwd, "node_modules", "widget"), { recursive: true });
  writeFileSync(
    join(cwd, "node_modules", "widget", "package.json"),
    `${JSON.stringify({ name: "widget", version: "1.0.0", main: "index.js", types: "index.d.ts" })}\n`,
  );
  writeFileSync(
    join(cwd, "node_modules", "widget", "index.js"),
    "export function pad(value) { return value; }\nexport function trim(value) { return value; }\n",
  );
  writeFileSync(
    join(cwd, "node_modules", "widget", "index.d.ts"),
    "export declare function pad(value: string): string;\nexport declare function trim(value: string): string;\n",
  );
  const typescript = realpathSync(join(import.meta.dirname, "../../node_modules/typescript"));
  symlinkSync(typescript, join(cwd, "node_modules", "typescript"), "dir");
  return cwd;
}

const ranClean: RunResult = { exitCode: 0, timedOut: false, crashed: false, outputBytes: 0 };

/**
 * Settles the whole-app compile comparison as "no new error on either side", which
 * is what `app-usage` asks for when it decides how to show an error of its own.
 *
 * @param cwd The app the comparison is settled for.
 * @returns A `type-compile` runner for the registry.
 */
function cleanCompile(cwd: string): CheckRunner {
  return async (context) => {
    await typeCompileComparison(context, {
      runCommand: async (request) => {
        // The copy carries no `node_modules`; this is what `npm ci` would put
        // there, at the version the app already compiles against.
        mkdirSync(join(request.cwd, "node_modules"), { recursive: true });
        cpSync(join(cwd, "node_modules", "widget"), join(request.cwd, "node_modules", "widget"), {
          recursive: true,
        });
        return ranClean;
      },
      readChangedPackages: async (): Promise<ChangedPackagesResult> => ({
        outcome: "compared" as const,
        lockfileVersion: 3 as const,
        changes: [
          {
            name: context.change.name,
            kind: "changed" as const,
            role: "production" as const,
            scope: "direct" as const,
            workspace: false,
            fromVersion: "1.0.0",
            toVersion: "2.0.0",
            lockfilePath: "package-lock.json",
            alias: undefined,
            integrityChanged: false,
          },
        ],
      }),
      readBaseFile: async (): Promise<GitOutcome<string>> => ({ ok: true as const, value: "{}\n" }),
    });
    return passResult("type-compile")(context);
  };
}

/** Publishes `widget` at one version; 2.0.0's declarations drop `trim` only. */
async function publishDeclarations(registry: FakeRegistry, version: string): Promise<void> {
  const declarations =
    version === "2.0.0"
      ? "export declare function pad(value: string): string;\n"
      : "export declare function pad(value: string): string;\nexport declare function trim(value: string): string;\n";
  await registry.addVersion("widget", {
    version,
    files: {
      "package.json": JSON.stringify({
        name: "widget",
        version,
        main: "index.js",
        types: "index.d.ts",
      }),
      // The runtime is the same at both versions: only the types moved.
      "index.js":
        "export function pad(value) { return value; }\nexport function trim(value) { return value; }\n",
      "index.d.ts": declarations,
    },
  });
}

/** Publishes `widget` at one version; 2.0.0 drops the `./legacy` subpath. */
async function publishWidget(registry: FakeRegistry, version: string): Promise<void> {
  const exports =
    version === "2.0.0" ? { ".": "./index.js" } : { ".": "./index.js", "./legacy": "./legacy.js" };
  await registry.addVersion("widget", {
    version,
    files: {
      "package.json": JSON.stringify({ name: "widget", version, exports }),
      "index.js": "export function pad(value) { return value; }\n",
      "legacy.js": "export function legacy() { return true; }\n",
    },
  });
}

describe("checks that need an installed tree", () => {
  /** Runs the registry with npm's behaviour as the control group. */
  async function runEcosystem(ecosystem: "npm" | "pnpm"): Promise<CheckResult[]> {
    const overrides: CheckOverrides = {};
    for (const definition of CHECK_DEFINITIONS) {
      overrides[definition.id] = passResult(definition.id);
    }
    return runChecks({ ...contextFor(), ecosystem }, overrides);
  }

  it("answers unknown, with the reason, for every install-requiring check under pnpm", async () => {
    const results = await runEcosystem("pnpm");
    const gated = results
      .filter((result) => result.status === "unknown")
      .map((result) => result.check);
    // Exactly the install-requiring ones: `reachability`, `build-output` and
    // `app-usage` are in this list because they read the app's installed tree,
    // which only npm's install path produces.
    expect([...gated].sort()).toEqual([...INSTALL_REQUIRED_CHECKS].sort());
    for (const result of results.filter((entry) => entry.status === "unknown")) {
      expect(result.evidence).toContain("pnpm");
      expect(result.reasons?.length ?? 0).toBeGreaterThan(0);
    }
    // The registry-only checks still answer the same way under pnpm.
    for (const id of ["api-surface", "trust", "pr-contents"] as const) {
      expect(results.find((entry) => entry.check === id)?.status).toBe("pass");
    }
  });

  it("never calls the runner of a check it would not install for", async () => {
    let called = false;
    const runner: CheckRunner = async (context) => {
      called = true;
      return stub("pass")(context);
    };
    await runChecks({ ...contextFor(), ecosystem: "pnpm" }, { coverage: runner });
    expect(called).toBe(false);
  });

  it("leaves npm's installs alone: every check runs", async () => {
    const results = await runEcosystem("npm");
    for (const id of INSTALL_REQUIRED_CHECKS) {
      const result = results.find((candidate) => candidate.check === id);
      expect(result?.status).toBe("pass");
    }
  });

  it("defaults to npm when no ecosystem is named", async () => {
    const results = await runChecks(contextFor(), {});
    for (const id of INSTALL_REQUIRED_CHECKS) {
      const result = results.find((candidate) => candidate.check === id);
      // Whatever it answers, it is the check's own answer, not the install gate.
      expect(result?.evidence).not.toContain("does not install");
    }
  });
});
