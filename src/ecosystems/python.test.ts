/**
 * What the Python ecosystem answers today.
 *
 * A check that does not exist reports `unknown` with a reason, because a `pass`
 * would claim that a Python package was verified when nothing looked at it.
 */

import { describe, expect, it } from "vitest";

import { CHECK_DEFINITIONS } from "../core/checks.js";
import type { CheckContext } from "../core/checks.js";
import type { PackageChange } from "../core/lockfile-diff.js";
import { ECOSYSTEMS, ecosystemFor } from "./index.js";
import { python } from "./python.js";

function change(name = "requests"): PackageChange {
  return {
    name,
    kind: "changed",
    role: "production",
    scope: "direct",
    workspace: false,
    fromVersion: "2.31.0",
    toVersion: "2.34.2",
    lockfilePath: `requests@2.34.2 (registry)`,
    alias: undefined,
    integrityChanged: false,
  };
}

function context(): CheckContext {
  return { change: change(), baseRef: "main", cwd: process.cwd(), log: () => {} };
}

describe("the Python ecosystem", () => {
  it("reads uv.lock and nothing else", () => {
    expect(python.id).toBe("python");
    expect(python.lockfiles).toEqual(["uv.lock"]);
    // `uv lock` writes one lockfile for the whole project, and there is no
    // per-package lockfile in a Python project.
    expect(ecosystemFor("uv.lock").id).toBe("python");
  });

  it("stays last, so that nothing about npm or pnpm changes", () => {
    expect(ECOSYSTEMS.map((ecosystem) => ecosystem.id)).toEqual(["npm", "pnpm", "python"]);
  });

  it("reports every check as unknown rather than leaving it out", async () => {
    const results = await python.runChecks(context());
    expect(results.map((result) => result.check)).toEqual(
      CHECK_DEFINITIONS.map((definition) => definition.id),
    );
    for (const result of results) {
      if (result.check === "type-compile") continue; // Python has nothing to compile.
      expect(result.status, `${result.check} must not claim to have looked`).toBe("unknown");
      expect(result.evidence).toContain("not checked: Flama");
      expect(result.reasons?.length ?? 0).toBeGreaterThan(0);
    }
  });

  it("reports every check when asked for a few", async () => {
    const results = await python.runChecks(
      context(),
      {},
      (check) => check.id === "reachability" || check.id === "app-usage",
    );
    expect(results.map((result) => result.check).sort()).toEqual(["app-usage", "reachability"]);
    expect(results.every((result) => result.status === "unknown")).toBe(true);
  });
});
