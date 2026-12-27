/**
 * Uses of a package that no import shows.
 *
 * Each project here depends on something the new version removed, in a way the
 * import scan cannot see. None may be told that the upgrade is fine.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";

import {
  endTest,
  git,
  integrityFor,
  lockfile,
  originalCwd,
  registry,
  removeScratch,
  runCheck,
  scratchDirectory,
  useCacheDirectory,
  useFakeRegistry,
  useScratchDirectory,
  writeTree,
} from "./check-e2e-harness.js";

beforeAll(useScratchDirectory);
beforeEach(useCacheDirectory);
afterEach(endTest);
afterAll(() => {
  removeScratch();
  process.chdir(originalCwd);
});

type Files = Record<string, string>;

const manifest = (version: string, bin?: Files): string =>
  JSON.stringify({ name: "left-pad", version, main: "index.js", types: "index.d.ts", bin });

const PAD = {
  js: "exports.pad = (v) => v;\n",
  types: "export declare function pad(v: string): string;\n",
};
const TRIM = {
  js: "exports.trim = (v) => v;\n",
  types: "export declare function trim(v: string): string;\n",
};
const BOTH: Files = { "index.js": PAD.js + TRIM.js, "index.d.ts": PAD.types + TRIM.types };
const WITHOUT_TRIM: Files = { "index.js": PAD.js, "index.d.ts": PAD.types };

/** The verdict on left-pad 1.0.0 -> 1.1.0 in a project with these files. */
async function verdictOn(options: {
  before?: Files;
  after?: Files;
  bin?: Files;
  project?: Files;
  scripts?: Files;
  installed?: object;
}): Promise<string> {
  const { before = BOTH, after = WITHOUT_TRIM, bin, project = {}, scripts, installed } = options;
  const server = await useFakeRegistry();
  await server.addVersion("left-pad", {
    version: "1.0.0",
    files: { "package.json": manifest("1.0.0", bin), ...before },
  });
  await server.addVersion("left-pad", {
    version: "1.1.0",
    files: { "package.json": manifest("1.1.0"), ...after },
  });
  const root = { name: "app", version: "1.0.0", dependencies: { "left-pad": "^1.0.0" } };
  const lock = async (version: string, commands?: Files): Promise<string> =>
    lockfile({
      "": root,
      "node_modules/left-pad": {
        ...registry(version, await integrityFor(server, version)),
        ...(commands === undefined ? {} : { bin: commands }),
      },
      ...installed,
    });

  const dir = scratchDirectory("hidden-use");
  writeTree(dir, {
    "package.json": JSON.stringify({ ...root, scripts }),
    "package-lock.json": await lock("1.0.0", bin),
    "app.js": "console.log(1);\n",
    ...project,
  });
  git(["init", "-q"], dir);
  git(["add", "-A"], dir);
  git(["-c", "user.email=t@example.test", "-c", "user.name=T", "commit", "-qm", "base"], dir);
  writeFileSync(join(dir, "package-lock.json"), await lock("1.1.0"));
  const run = await runCheck(dir, ["--json", "--registry", server.url]);
  return (JSON.parse(run.stdout) as { verdict: string }).verdict;
}

it("still passes a project that has nothing to do with the package", async () => {
  expect(await verdictOn({})).toBe("untested");
});

it("is breaking when the project imports what is gone", async () => {
  const project = { "app.js": 'require("left-pad").trim("a");\n' };
  expect(await verdictOn({ project })).toBe("breaking");
});

it.each<[string, Files]>([
  ["a config file", { "tool.config.json": '{ "use": "left-pad", "fn": "trim" }' }],
  ["a git hook", { "scripts/pre-commit": 'node -e \'require("left-pad").trim("a")\'\n' }],
  ["part of a computed import", { "app.mjs": "const side = 'left';\nimport(side + '-pad');\n" }],
  ["part of a template import", { "app.mjs": "const end = 'pad';\nimport(`left-${end}`);\n" }],
])("does not pass a package named only in %s", async (_what, project) => {
  expect(await verdictOn({ project })).toBe("inconclusive");
});

it.each<[string, Files]>([
  ["a list of licences", { THIRD_PARTY_NOTICES: "left-pad, MIT\n" }],
  ["a version pin", { "tools/package.json": '{ "overrides": { "left-pad": "1.1.0" } }' }],
])("does not take %s for a use", async (_what, project) => {
  expect(await verdictOn({ project })).toBe("untested");
});

it("does not pass a removed export that an installed package may use", async () => {
  const installed = {
    "node_modules/widget": { version: "1.0.0", dependencies: { "left-pad": "^1.0.0" } },
  };
  expect(await verdictOn({ installed })).toBe("inconclusive");
});

it("does not pass an object that lost a method", async () => {
  const types = (members: string): string => `export declare const api: { ${members} };\n`;
  const method = (name: string): string => `${name}(v: string): string;`;
  const verdict = await verdictOn({
    before: {
      "index.js": "exports.api = { pad: (v) => v, trim: (v) => v };\n",
      "index.d.ts": types(method("pad") + method("trim")),
    },
    after: {
      "index.js": "exports.api = { pad: (v) => v };\n",
      "index.d.ts": types(method("pad")),
    },
    project: { "tool.config.json": '{ "use": "left-pad" }' },
  });
  expect(verdict).toBe("inconclusive");
});

const elsewhere = { "node_modules/other": { version: "1.0.0", bin: { padder: "cli.js" } } };

it.each<[string, string, object, string]>([
  ["breaks a script that runs it", "padder src", {}, "breaking"],
  ["is no matter to a script that does not", "eslint src", {}, "untested"],
  ["is no loss when another package has it", "padder src", elsewhere, "untested"],
])("a command the new version dropped %s", async (_what, lint, installed, expected) => {
  const bin = { padder: "index.js" };
  const options = { bin, after: BOTH, scripts: { lint }, installed };
  expect(await verdictOn(options)).toBe(expected);
});
