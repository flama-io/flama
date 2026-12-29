import { rmSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";

import { contextFor, makeTree } from "./app-tree.test-helper.js";
import { runLockfileSourceCheck } from "./check-lockfile-source.js";
import type { fetchPackument } from "./resolver.js";

const HASH = "sha512-cHVibGlzaGVk";
const TARBALL = "https://registry.npmjs.org/dep/-/dep-1.0.1.tgz";
const SHA1 = Buffer.from("0a0b0c", "hex").toString("base64");
const dist = { integrity: HASH, tarball: TARBALL, shasum: "0a0b0c" };
const dirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const fetchFrom = (async () => ({
  name: "dep",
  versions: { "1.0.1": { version: "1.0.1", dist } },
})) as unknown as typeof fetchPackument;

/** The answer for a lockfile that holds `entry` for dep 1.0.1. */
async function answer(entry: object, change: object = {}) {
  const packages = { "node_modules/dep": { version: "1.0.1", ...entry } };
  const cwd = makeTree({ "package-lock.json": { lockfileVersion: 3, packages } });
  dirs.push(cwd);
  const context = contextFor(cwd, "dep");
  return runLockfileSourceCheck(
    { ...context, change: { ...context.change, toVersion: "1.0.1", ...change } },
    fetchFrom,
  );
}

describe("what the lockfile installs", () => {
  it.each([
    ["the published hash", { integrity: HASH, resolved: TARBALL }],
    [
      "the published hash from a mirror",
      { integrity: HASH, resolved: "https://mirror.test/d.tgz" },
    ],
    ["the old hash and the registry's address", { integrity: `sha1-${SHA1}`, resolved: TARBALL }],
    ["no hash and the registry's address", { resolved: TARBALL }],
    ["no hash and yarn's name for it", { resolved: TARBALL.replace("npmjs.org", "yarnpkg.com") }],
    ["neither, so that npm asks the registry", {}],
  ])("is the published package with %s", async (_, entry) => {
    expect((await answer(entry)).status).toBe("pass");
  });

  it.each([
    ["another hash", { integrity: "sha512-ZXZpbA==", resolved: TARBALL }],
    ["a second hash beside the published one", { integrity: `${HASH} sha512-ZXZpbA==` }],
    ["no hash and another server", { resolved: "https://evil.test/dep/-/dep-1.0.1.tgz" }],
    [
      "no hash and another package",
      { resolved: "https://registry.npmjs.org/evil/-/evil-1.0.1.tgz" },
    ],
    ["no hash and no encryption", { resolved: TARBALL.replace("https", "http") }],
    [
      "an old hash, which can be forged, and another server",
      { integrity: `sha1-${SHA1}`, resolved: "https://evil.test/dep/-/dep-1.0.1.tgz" },
    ],
  ])("is something else with %s", async (_, entry) => {
    expect((await answer(entry)).status).toBe("fail");
  });

  it("is not known when the registry or the lockfile does not have it", async () => {
    expect((await answer({}, { toVersion: "9.0.0" })).status).toBe("unknown");
    expect((await answer({}, { lockfilePath: "node_modules/other" })).status).toBe("unknown");
    vi.stubEnv("FLAMA_OFFLINE", "1");
    expect((await answer({})).status).toBe("unknown");
  });

  it("does not matter for a package that is gone", async () => {
    expect((await answer({}, { kind: "removed", toVersion: undefined })).status).toBe("pass");
  });
});
