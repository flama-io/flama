import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { POLICY_PATH, SCRIPT_NAME } from "../core/init-plan.js";
import { WORKFLOW_PATH, renderWorkflow } from "../core/workflow.js";
import { type ConfirmFn, type InitDeps, renderChange, runInit } from "./init.js";

/** A repository that never answers a prompt. */
const NEVER: ConfirmFn = async () => false;
/** A repository that answers every prompt. */
const ALWAYS: ConfirmFn = async () => true;

describe("flama init", () => {
  let dir: string;
  let out: string[];
  let warnings: string[];

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "flama-init-"));
    out = [];
    warnings = [];
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function write(relative: string, contents: string): void {
    const file = path.join(dir, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, contents, "utf8");
  }

  function read(relative: string): string {
    return readFileSync(path.join(dir, relative), "utf8");
  }

  /**
   * Dependencies for a run in `dir`.
   *
   * `noVersion` leaves the pinned version unset, so the run falls back to the
   * `--version` flag and then to the installed package version.
   */
  function deps({ noVersion = false, ...extra }: { noVersion?: boolean } & InitDeps = {}) {
    return {
      cwd: dir,
      ...(noVersion ? {} : { flamaVersion: "1.2.3" }),
      log: (message = "") => out.push(message),
      warn: (message = "") => warnings.push(message),
      ...extra,
    };
  }

  it("creates the workflow, the policy and the script in a repository without them", async () => {
    write("package.json", JSON.stringify({ name: "thing", scripts: { test: "vitest" } }, null, 2));
    const result = await runInit({}, deps({ confirm: NEVER }));
    expect(result.exitCode).toBe(0);
    expect([...result.written].sort()).toEqual([POLICY_PATH, WORKFLOW_PATH, "package.json"].sort());
    expect(read(WORKFLOW_PATH)).toBe(renderWorkflow({ flamaVersion: "1.2.3" }));
    expect(JSON.parse(read(POLICY_PATH))).toMatchObject({ reportOnly: true });
    expect(JSON.parse(read("package.json")).scripts[SCRIPT_NAME]).toBe(
      "flama check --base origin/main",
    );
    // The rest of the manifest survives.
    expect(JSON.parse(read("package.json")).name).toBe("thing");
  });

  it("works in a directory with no package.json at all", async () => {
    const result = await runInit({}, deps({ confirm: NEVER }));
    expect(result.exitCode).toBe(0);
    expect([...result.written].sort()).toEqual([POLICY_PATH, WORKFLOW_PATH].sort());
    expect(existsSync(path.join(dir, "package.json"))).toBe(false);
    expect(warnings.join("\n")).toContain("no package.json");
  });

  it("writes nothing when asked for a dry run", async () => {
    write("package.json", JSON.stringify({ scripts: {} }, null, 2));
    const result = await runInit({ dryRun: true }, deps({ confirm: ALWAYS }));
    expect(result.written).toEqual([]);
    expect(existsSync(path.join(dir, WORKFLOW_PATH))).toBe(false);
    expect(existsSync(path.join(dir, POLICY_PATH))).toBe(false);
    expect(JSON.parse(read("package.json")).scripts).toEqual({});
    expect(out.join("\n")).toContain("nothing was written");
  });

  it("shows the diff of every file it is about to create", async () => {
    await runInit({}, deps({ confirm: NEVER }));
    const printed = out.join("\n");
    expect(printed).toContain(`${WORKFLOW_PATH}: create`);
    expect(printed).toContain("--- /dev/null");
    expect(printed).toContain("+++ .github/workflows/flama.yml");
    expect(printed).toContain(`+  FLAMA_VERSION: "1.2.3"`);
  });

  it("asks before overwriting a file that is already there", async () => {
    write(WORKFLOW_PATH, "name: theirs\n");
    let asked = 0;
    const confirm: ConfirmFn = async () => {
      asked += 1;
      return false;
    };
    const result = await runInit({}, deps({ confirm }));
    expect(asked).toBe(1);
    expect(result.skipped).toContain(WORKFLOW_PATH);
    expect(result.written).not.toContain(WORKFLOW_PATH);
    expect(read(WORKFLOW_PATH)).toBe("name: theirs\n");
    // Declining is not an error, and it does not stop the parts that are new.
    expect(result.exitCode).toBe(0);
    expect(existsSync(path.join(dir, POLICY_PATH))).toBe(true);
    expect(warnings.join("\n")).toContain(WORKFLOW_PATH);
  });

  it("overwrites when told to, and only then", async () => {
    write(WORKFLOW_PATH, "name: theirs\n");
    write(POLICY_PATH, '{"reportOnly": false}\n');
    const result = await runInit({ force: true }, deps({ confirm: NEVER }));
    expect(read(WORKFLOW_PATH)).toBe(renderWorkflow({ flamaVersion: "1.2.3" }));
    // The policy is a decision, so `--force` does not touch it either.
    expect(read(POLICY_PATH)).toBe('{"reportOnly": false}\n');
    expect(result.written).not.toContain(POLICY_PATH);
  });

  it("does not overwrite a policy even when the user says yes", async () => {
    write(POLICY_PATH, '{"reportOnly": false}\n');
    const result = await runInit({}, deps({ confirm: ALWAYS }));
    expect(read(POLICY_PATH)).toBe('{"reportOnly": false}\n');
    expect(result.skipped).toContain(POLICY_PATH);
  });

  it("adds nothing when the repository is already set up", async () => {
    write(
      "package.json",
      JSON.stringify({ scripts: { [SCRIPT_NAME]: "flama check --base origin/main" } }, null, 2),
    );
    write(WORKFLOW_PATH, renderWorkflow({ flamaVersion: "1.2.3" }));
    write(POLICY_PATH, "{}");
    const result = await runInit({}, deps({ confirm: NEVER }));
    // The manifest is re-serialised by the merge, so one file is written; the
    // workflow and the policy are reported as already in place.
    expect(result.skipped).toContain(WORKFLOW_PATH);
    expect(result.skipped).toContain(POLICY_PATH);
  });

  it("does not prompt to add a script to a manifest it is only adding to", async () => {
    write("package.json", JSON.stringify({ name: "thing", scripts: { test: "vitest" } }, null, 2));
    let asked = 0;
    const result = await runInit(
      {},
      deps({
        confirm: async () => {
          asked += 1;
          return true;
        },
      }),
    );
    expect(asked).toBe(0);
    expect(result.exitCode).toBe(0);
    expect(result.written).toContain("package.json");
  });

  it("prompts before changing a script that already has a value", async () => {
    write(
      "package.json",
      JSON.stringify({ scripts: { [SCRIPT_NAME]: "npm run upgrade" } }, null, 2),
    );
    let asked = 0;
    const result = await runInit(
      {},
      deps({
        confirm: async () => {
          asked += 1;
          return false;
        },
      }),
    );
    expect(asked).toBe(1);
    expect(result.written).not.toContain("package.json");
    expect(read("package.json")).toContain("npm run upgrade");
  });

  it("reports a file it could not write instead of claiming success", async () => {
    // A file where a directory has to be: the write cannot succeed, and the
    // command has to say so rather than report a setup that did not happen.
    mkdirSync(path.join(dir, ".github"), { recursive: true });
    writeFileSync(path.join(dir, ".github", "workflows"), "not a directory", "utf8");
    const result = await runInit({}, deps({ confirm: NEVER }));
    expect(result.exitCode).toBe(2);
    expect(warnings.join("\n")).toContain(`Could not write ${WORKFLOW_PATH}`);
    // It does not carry on as if nothing happened.
    expect(out.join("\n")).not.toContain("Run it with");
  });

  it("honours --base in the script it adds", async () => {
    write("package.json", JSON.stringify({ scripts: {} }, null, 2));
    await runInit({ base: "trunk" }, deps({ confirm: NEVER }));
    expect(JSON.parse(read("package.json")).scripts[SCRIPT_NAME]).toContain("--base origin/trunk");
  });

  it("honours --version in the workflow it writes", async () => {
    const result = await runInit({ version: "9.9.9" }, deps({ confirm: NEVER, noVersion: true }));
    expect(result.exitCode).toBe(0);
    expect(read(WORKFLOW_PATH)).toContain(`FLAMA_VERSION: "9.9.9"`);
  });

  it("leaves no install-time hook behind", async () => {
    write("package.json", JSON.stringify({ scripts: { build: "tsc" } }, null, 2));
    await runInit({}, deps({ confirm: NEVER }));
    const scripts = JSON.parse(read("package.json")).scripts as Record<string, string>;
    expect(Object.keys(scripts).sort()).toEqual(["build", SCRIPT_NAME]);
  });

  it("tells the user what to do next, including the parts Flama cannot do", async () => {
    await runInit({}, deps({ confirm: NEVER }));
    const printed = out.join("\n");
    expect(printed).toContain("required status check");
    expect(printed).toContain("up to date");
    expect(printed).toContain("docs/github-action.md");
  });

  it("writes the plan to stdout and the warnings to stderr", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    await runInit(
      {},
      {
        cwd: dir,
        flamaVersion: "1.2.3",
        log: (message = "") => stdout.push(message),
        warn: (message = "") => stderr.push(message),
        confirm: NEVER,
      },
    );
    expect(stdout.join("\n")).toContain("Flama init");
    expect(stderr.join("\n")).toContain("no package.json");
  });
});

describe("renderChange", () => {
  it("shows a diff for a new file", () => {
    const rendered = renderChange({
      path: "a.txt",
      action: "create",
      current: undefined,
      desired: "hello\n",
      reason: "new",
      destructive: false,
    });
    expect(rendered).toContain("--- /dev/null");
    expect(rendered).toContain("+hello");
  });

  it("shows a diff for a replacement", () => {
    const rendered = renderChange({
      path: "a.txt",
      action: "replace",
      current: "one\n",
      desired: "two\n",
      reason: "updated",
      destructive: true,
    });
    expect(rendered).toContain("-one");
    expect(rendered).toContain("+two");
  });

  it("does not invent a diff for a file it keeps", () => {
    const rendered = renderChange({
      path: "a.txt",
      action: "keep",
      current: "one\n",
      desired: undefined,
      reason: "already there",
      destructive: false,
    });
    expect(rendered).toContain("kept");
    expect(rendered).not.toContain("@@");
  });
});
