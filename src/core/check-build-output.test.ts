/** The build-output check: real builds of small apps, stand-in installs. */

import { readdirSync, rmSync } from "node:fs";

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
import { runBuildOutputCheck } from "./check-build-output.js";
import type { MergePolicy } from "./policy.js";
import type { CheckResult } from "../types.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const BEFORE: Installed = { "node_modules/dep": "1.0.0" };
const AFTER: Installed = { "node_modules/dep": "1.0.1" };
const PACKAGES: Packages = {
  "dep@1.0.0": { "index.js": "module.exports = 1;", "banner.js": "module.exports = 'v1';" },
  "dep@1.0.1": { "index.js": "module.exports = 2;", "banner.js": "module.exports = 'v2';" },
};

/** An app whose `npm run build` is `build.js`, run by a real Node. */
const appBuiltBy = (build: string, extra: Files = {}): Files => ({
  "package.json": { scripts: { build: "node build.js" } },
  "build.js": `const fs = require("fs"); fs.mkdirSync("dist", { recursive: true });\n${build}`,
  ".gitignore": "dist\n",
  ...extra,
});

async function check(
  app: Files,
  policy: Partial<MergePolicy> = { deployedOutput: ["dist"] },
  packages: Packages = PACKAGES,
  seen: RunRequest[] = [],
): Promise<CheckResult> {
  const cwd = makeApp(app, BEFORE, AFTER);
  const workRoot = makeTree({});
  dirs.push(cwd, workRoot);
  const result = await runBuildOutputCheck(contextFor(cwd, "dep", policy), {
    runCommand: fakeNpm(packages, seen),
    workRoot,
  });
  expect(readdirSync(workRoot), "the throwaway copies were left behind").toEqual([]);
  return result;
}

describe("the build-output check", () => {
  it("proves an upgrade that leaves every deployed file identical", async () => {
    const seen: RunRequest[] = [];
    const result = await check(
      appBuiltBy(
        `fs.writeFileSync("dist/app.js", "run()"); fs.writeFileSync("dist/a.css", "p{}");`,
      ),
      undefined,
      undefined,
      seen,
    );
    expect(result).toMatchObject({ status: "pass", standalone: true });
    expect(result.evidence).toContain("2 deployed file(s)");
    expect(result.evidence).toContain(process.version);
    expect(result.evidence).toContain(process.platform);

    const builds = seen.filter((request) => request.args === undefined);
    expect(builds).toHaveLength(3);
    expect(new Set(builds.map((request) => request.cwd)).size, "same path each time").toBe(1);
    expect(new Set(builds.map((request) => JSON.stringify(request.env))).size).toBe(1);
  });

  it("lists the files an upgrade changes", async () => {
    const result = await check(
      appBuiltBy(
        `fs.writeFileSync("dist/app.js", "/*" + require("dep/banner") + "*/"); fs.writeFileSync("dist/b.txt", "b");`,
      ),
    );
    expect(result.status).toBe("differs");
    expect(result.reasons).toEqual(["dist/app.js differs"]);
  });

  it("is unknown when the base does not reproduce itself", async () => {
    const result = await check(
      appBuiltBy(`fs.writeFileSync("dist/app.js", "//" + process.hrtime.bigint());`),
    );
    expect(result.status).toBe("unknown");
    expect(result.evidence).toContain("two builds of the same base");
    expect(result.reasons).toEqual(["dist/app.js differs between the two base builds"]);
  });

  it("does not accept identical output that loads the changed package at runtime", async () => {
    const result = await check(appBuiltBy(`fs.writeFileSync("dist/app.js", 'require("dep")');`));
    expect(result.status).toBe("differs");
    expect(result.reasons?.join(" ")).toContain("node_modules/dep/index.js changed");
  });

  it("looks inside an extensionless script too", async () => {
    const result = await check(
      appBuiltBy(`fs.writeFileSync("dist/cli", '#!/usr/bin/env node\\nrequire("dep")');`),
    );
    expect(result.status).toBe("differs");
  });

  it("proves output whose external packages did not change", async () => {
    const result = await check(
      appBuiltBy(`fs.writeFileSync("dist/app.js", 'require("dep/same")');`),
      undefined,
      {
        "dep@1.0.0": { ...PACKAGES["dep@1.0.0"], "same.js": "ok()" },
        "dep@1.0.1": { ...PACKAGES["dep@1.0.1"], "same.js": "ok()" },
      },
    );
    expect(result).toMatchObject({ status: "pass", standalone: true });
    expect(result.evidence).toContain("node_modules is unchanged");
  });

  it("is unknown when the output loads something it cannot follow", async () => {
    const result = await check(appBuiltBy(`fs.writeFileSync("dist/app.js", 'require(name)');`));
    expect(result.status).toBe("unknown");
  });

  it("does not mistake a stale build in the working tree for a new one", async () => {
    const result = await check(appBuiltBy(`/* builds nothing */`, { "dist/app.js": "old()" }));
    expect(result.status).toBe("unknown");
    expect(result.evidence).toContain("empty");
  });

  it("gives no build a cache an earlier one could have filled", async () => {
    const result = await check(
      appBuiltBy(`
        const cache = process.env.HOME + "/cache";
        if (!fs.existsSync(cache)) fs.writeFileSync(cache, require("dep/banner"));
        fs.writeFileSync("dist/app.js", "//" + fs.readFileSync(cache));
      `),
    );
    expect(result.status).toBe("differs");
  });

  it("is unknown when a build fails, or an output is missing or a symlink", async () => {
    expect((await check(appBuiltBy(`process.exit(1)`))).evidence).toContain("did not succeed");
    expect((await check(appBuiltBy(``), { deployedOutput: ["out"] })).evidence).toContain(
      "did not produce out",
    );
    expect(
      (await check(appBuiltBy(`fs.symlinkSync("../node_modules/dep", "dist/dep");`))).evidence,
    ).toContain("symlink");
  });

  it("never guesses what is deployed", async () => {
    const seen: RunRequest[] = [];
    const result = await check(appBuiltBy(``), {}, PACKAGES, seen);
    expect(result.status).toBe("unknown");
    expect(result.reasons?.join(" ")).toContain("deployedOutput");
    expect(seen).toEqual([]);
  });

  it("passes without claiming a proof when there is no build step", async () => {
    const result = await check({ "app.js": "" }, {});
    expect(result.status).toBe("pass");
    expect(result.standalone).toBeUndefined();
  });
});
