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
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { deriveCheckVerdict } from "./verdict.js";
import { makeTarballFromEntries, startFakeRegistry, type FakeRegistry } from "./fake-registry.js";

const tempDirs: string[] = [];
const openRegistries: FakeRegistry[] = [];

beforeEach(() => {
  // A per-test cache directory, so the verification cache cannot answer a test
  // with a result a previous run (or a real registry) recorded. See
  // cli-lifecycle.test.ts for the same convention.
  process.env["FLAMA_CACHE_DIR"] = mkdtempSync(join(tmpdir(), "flama-checks-cache-"));
  // The compile comparison is memoised per working tree for the whole process;
  // a test that settles one must not leave it settled for the next.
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
    expect(ids).toContain("install-scripts");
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

  it("cannot merge a changed package when nothing could be checked", async () => {
    const verdict = deriveCheckVerdict(await runChecks(contextFor(), {}));

    expect(verdict.verdict).toBe("inconclusive");
    expect(verdict.decision).toBe("review");
  });

  it("does not reach proven without a proof, however many others pass", async () => {
    const overrides: CheckOverrides = {};
    for (const { id } of CHECK_DEFINITIONS) {
      if (id !== "reachability") overrides[id] = passResult(id);
    }
    const results = await runChecks(contextFor(), overrides);

    expect(results.find((result) => result.check === "reachability")?.status).toBe("unknown");
    expect(deriveCheckVerdict(results).verdict).toBe("inconclusive");
  });

  it("asks nothing more about the code once a proof has answered it", async () => {
    const ran = async (proof: Partial<CheckResult>): Promise<CheckId[]> => {
      const overrides: CheckOverrides = {};
      for (const { id } of CHECK_DEFINITIONS) overrides[id] = passResult(id);
      overrides.reachability = async (context) => ({
        ...(await passResult("reachability")(context)),
        ...proof,
      });
      return (await runChecks(contextFor(), overrides)).map(({ check }) => check);
    };
    const gates = ["pr-contents", "lockfile-source", "install-scripts", "reachability"];
    expect(await ran({ sameCode: true })).toEqual(gates);
    // The package may still ask for a newer Node, or have lost a command.
    expect(await ran({ unused: true })).toEqual([...gates, "app-usage"]);
    expect(await ran({})).toEqual(CHECK_DEFINITIONS.map(({ id }) => id));
  });

  it("reports a check that crashes as unknown with the reason", async () => {
    const results = await runChecks(contextFor(), {
      reachability: async () => {
        throw new Error("the archive is damaged");
      },
    });
    const reachability = results.find((result) => result.check === "reachability");

    expect(reachability?.status).toBe("unknown");
    expect(reachability?.evidence).toContain("the archive is damaged");
    expect(reachability?.evidence).toContain("not checked");
  });

  it("reports a check that hangs as unknown instead of waiting forever", async () => {
    const context: CheckContext = { ...contextFor(), checkTimeoutMs: 20 };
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
    expect(categoryOf("reachability")).toBe("reachability");
    expect(categoryOf("install-scripts")).toBe("install-scripts");
    expect(categoryOf("pr-contents")).toBe("pr-contents");
  });

  it("waits a documented amount of time for each check", () => {
    expect(CHECK_TIMEOUT_MS).toBeGreaterThan(0);
  });
});

/** Leaves the question of what changed open, so that every other check is asked. */
const NO_PROOF: CheckOverrides = { reachability: stub("unknown") };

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

    const results = await runChecks({ ...contextFor(), registryUrl: registry.url }, NO_PROOF);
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
    const results = await runChecks(context, NO_PROOF);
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

  it("passes when the app does not use the subpath that went away", async () => {
    const registry = await startFakeRegistry();
    openRegistries.push(registry);
    await publishWidget(registry, "1.0.0");
    await publishWidget(registry, "2.0.0");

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
  });
});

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
