/** The two Python checks, with the real helper on small packages written for the test. */

import { execFileSync } from "node:child_process";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { makeTree, writeFiles, type Files } from "./app-tree.test-helper.js";
import type { PythonPackages } from "./check-python.js";
import type { CheckContext } from "./checks.js";
import { deriveCheckVerdict } from "./verdict.js";
import { pythonWith } from "../ecosystems/python.js";
import type { CheckResult } from "../types.js";

const OLD = `
def load(stream, Loader=None): pass
def wait(ms, strict=False): pass
def gone(): pass
def kept(a): pass
`;

/** Runs the checks on a project with these files, for a package that has these two versions. */
async function check(
  project: Files,
  after: string,
  change: Partial<CheckContext["change"]> = {},
  getPackages?: () => Promise<PythonPackages>,
): Promise<{ results: Record<string, CheckResult>; verdict: string }> {
  const cwd = makeTree(project);
  execFileSync("git", ["init", "-q"], { cwd });
  const packages = makeTree({});
  writeFiles(packages, { "old/lib/__init__.py": OLD, "new/lib/__init__.py": after });
  const ecosystem = pythonWith(
    getPackages ??
      (() =>
        Promise.resolve({
          ok: true,
          before: [join(packages, "old")],
          after: [join(packages, "new")],
        })),
  );
  const results = await ecosystem.runChecks({
    change: {
      name: "lib",
      kind: "changed",
      role: "production",
      scope: "direct",
      workspace: false,
      fromVersion: "1.0.0",
      toVersion: "2.0.0",
      lockfilePath: "lib@2.0.0",
      alias: undefined,
      integrityChanged: false,
      ...change,
    },
    baseRef: "HEAD",
    cwd,
    log: () => undefined,
  });
  return {
    results: Object.fromEntries(results.map((result) => [result.check, result])),
    verdict: deriveCheckVerdict(results).verdict,
  };
}

describe("an upgrade of a Python package", () => {
  it("is a break when the project uses what is gone or calls what changed", async () => {
    const { results, verdict } = await check(
      { "app/main.py": "import lib\nlib.load(1)\nlib.gone()\nlib.kept(1)\n" },
      OLD.replace("Loader=None", "Loader").replace("def gone(): pass", ""),
    );
    const usage = results["app-usage"];
    expect(usage?.status).toBe("fail");
    expect(usage?.evidence).toContain("breaks 2 places");
    expect(
      usage?.findings?.filter((one) => one.status === "breaking").flatMap((one) => one.locations),
    ).toEqual(["app/main.py:2", "app/main.py:3"]);
    expect(verdict).toBe("breaking");
  });

  it("passes when every use still fits, and is never more than untested", async () => {
    const { results, verdict } = await check(
      { "main.py": "from lib import kept\nkept(1)\n" },
      `${OLD}def more(): pass\n`,
    );
    expect(results["app-usage"]).toMatchObject({ status: "pass", imported: true });
    expect(results["api-surface"]?.status).toBe("pass");
    expect(verdict).toBe("untested");
  });

  it("shows a default that changed, without calling it a break", async () => {
    const { results } = await check(
      { "main.py": "import lib\nlib.wait(1)\n" },
      OLD.replace("strict=False", "strict=True"),
    );
    expect(results["app-usage"]?.status).toBe("pass");
    expect(results["app-usage"]?.findings).toMatchObject([
      { status: "information", kind: "default", locations: ["main.py:2"] },
    ]);
  });

  it("leaves open what the source does not tell", async () => {
    const { results, verdict } = await check(
      { "main.py": "import lib\nlib.kept(*things)\nlib.wait(*things)\n" },
      OLD.replace("strict=False", "strict=False, more=1"),
    );
    expect(results["app-usage"]?.status).toBe("unknown");
    // `kept` takes the same as before, so whatever is handed on still fits.
    expect(results["app-usage"]?.findings).toMatchObject([
      { status: "unknown", kind: "call", locations: ["main.py:3"] },
    ]);
    expect(verdict).toBe("inconclusive");
  });

  it("says that a file could not be read", async () => {
    const { results } = await check({ "main.py": "import lib\n", "bad.py": "print 1\n" }, OLD);
    expect(results["app-usage"]?.status).toBe("unknown");
    expect(results["app-usage"]?.reasons?.join()).toContain("bad.py");
  });

  it("does not call a break fine because the project does not use it", async () => {
    const { results, verdict } = await check(
      { "main.py": "import os\n" },
      OLD.replace("def gone(): pass", ""),
    );
    expect(results["app-usage"]).toMatchObject({ status: "pass", imported: false });
    // Another installed package may use it.
    expect(results["api-surface"]).toMatchObject({ status: "unknown", knownBreak: true });
    expect(verdict).toBe("inconclusive");
  });

  it("gives the reason when there are no two versions to compare", async () => {
    const files = { "main.py": "import lib\n" };
    const failed = await check(files, OLD, {}, () => Promise.reject(new Error("no answer")));
    expect(failed.results["app-usage"]).toMatchObject({ status: "unknown", evidence: "no answer" });
    const added = await check(files, OLD, { kind: "added", fromVersion: undefined });
    expect(added.results["app-usage"]?.evidence).toContain("lib was added");
    expect(added.verdict).toBe("inconclusive");
  });
});
