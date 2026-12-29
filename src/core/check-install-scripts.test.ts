import { afterEach, describe, expect, it, vi } from "vitest";

import { contextFor } from "./app-tree.test-helper.js";
import { runInstallScriptsCheck } from "./check-install-scripts.js";
import type { fetchPackument } from "./resolver.js";

type Scripts = Readonly<Record<string, string>>;

afterEach(() => {
  vi.unstubAllEnvs();
});

/** The answer for an upgrade of `dep` from 1.0.0 to 1.0.1. */
async function answer(before: Scripts | undefined, after: Scripts, change: object = {}) {
  const versions = {
    ...(before === undefined ? {} : { "1.0.0": { version: "1.0.0", scripts: before } }),
    "1.0.1": { version: "1.0.1", scripts: after },
  };
  const context = contextFor("/nowhere", "dep");
  const fetchFrom = (async () => ({ name: "dep", versions })) as unknown as typeof fetchPackument;
  return runInstallScriptsCheck(
    { ...context, change: { ...context.change, ...change } },
    fetchFrom,
  );
}

describe("scripts that run when a package is installed", () => {
  it.each(["preinstall", "install", "postinstall"])(
    "asks for a person when %s is new",
    async (script) => {
      const { status, evidence } = await answer({}, { [script]: "node evil.js" });
      expect(status).toBe("fail");
      expect(evidence).toContain(script);
      // Whoever published it wrote the command: it is not repeated.
      expect(evidence).not.toContain("evil");
    },
  );

  it("asks for a person when the command changed", async () => {
    const { status, evidence } = await answer({ install: "a" }, { install: "b" });
    expect(status).toBe("fail");
    expect(evidence).toContain("changed what it runs");
  });

  it("passes when they are the same, are gone, or only run for the package's developers", async () => {
    expect((await answer({ install: "a" }, { install: "a" })).status).toBe("pass");
    expect((await answer({ install: "a" }, {})).status).toBe("pass");
    expect((await answer({}, { prepare: "husky", test: "vitest" })).status).toBe("pass");
  });

  it("judges a package that is new here by the scripts it has", async () => {
    const added = { kind: "added", fromVersion: undefined };
    expect((await answer(undefined, {}, added)).status).toBe("pass");
    expect((await answer(undefined, { install: "a" }, added)).status).toBe("fail");
  });

  it("has nothing against a package that is gone", async () => {
    const removed = { kind: "removed", toVersion: undefined };
    expect((await answer({ install: "a" }, {}, removed)).status).toBe("pass");
  });

  it("says that it does not know, and never passes, when a version cannot be read", async () => {
    expect((await answer(undefined, {})).status).toBe("unknown");
    expect((await answer({}, {}, { toVersion: "9.9.9" })).status).toBe("unknown");
    const failing = (async () => Promise.reject(new Error("no answer"))) as typeof fetchPackument;
    const failed = await runInstallScriptsCheck(contextFor("/nowhere", "dep"), failing);
    expect(failed).toMatchObject({ status: "unknown" });
    expect(failed.evidence).toContain("no answer");
    vi.stubEnv("FLAMA_OFFLINE", "1");
    expect((await answer({}, {})).status).toBe("unknown");
  });
});
