/**
 * The resolver against the real one.
 *
 * Every specifier below is resolved by this module and by Node itself — by
 * `createRequire` for `require`, by `import.meta.resolve` in a child process for
 * `import` — and the two must agree, on failures too.
 */

import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { makeTree } from "./app-tree.test-helper.js";
import { resolveSpecifier, type Resolution } from "./node-resolve.js";

const root = realpathSync(
  makeTree({
    "package.json": { name: "app", version: "1.0.0" },
    "app.js": "",
    "node_modules/host/package.json": { name: "host", main: "index.js" },
    "node_modules/host/index.js": "",
    "node_modules/host/lib/util.js": "",
    "node_modules/host/lib/data.json": "{}",
    "node_modules/host/lib/dir/index.js": "",
    "node_modules/host/lib/dir.js": "",
    "node_modules/host/node_modules/nested/package.json": { name: "nested" },
    "node_modules/host/node_modules/nested/index.js": "",
    "node_modules/nested/package.json": { name: "nested", main: "other.js" },
    "node_modules/nested/other.js": "",
    "node_modules/main-dir/package.json": { name: "main-dir", main: "source" },
    "node_modules/main-dir/source/index.js": "",
    "node_modules/main-ext/package.json": { name: "main-ext", main: "./lib/entry" },
    "node_modules/main-ext/lib/entry.js": "",
    "node_modules/main-gone/package.json": { name: "main-gone", main: "gone.js" },
    "node_modules/main-gone/index.js": "",
    "node_modules/bare-file.js": "",
    "node_modules/@scope/pkg/package.json": { name: "@scope/pkg", exports: "./only.js" },
    "node_modules/@scope/pkg/only.js": "",
    "node_modules/dual/package.json": {
      name: "dual",
      exports: {
        ".": { types: "./index.d.ts", import: "./esm.mjs", require: "./cjs.cjs" },
        "./nested": { node: { import: "./n.mjs", default: "./n.cjs" }, default: "./web.js" },
        "./browser": { browser: "./web.js" },
        "./features/*": "./src/*.js",
        "./features/internal/*": null,
        "./features/special/*": "./special/*.js",
        "./assets/*.json": "./assets/*.json",
        "./list": ["bad-target", "./cjs.cjs"],
        "./gone": "./gone.js",
        "./package.json": "./package.json",
      },
      imports: { "#self": "./cjs.cjs", "#dep": "nested", "#cond": { import: "./esm.mjs" } },
    },
    ...Object.fromEntries(
      ["esm.mjs", "cjs.cjs", "n.mjs", "n.cjs", "web.js", "src/a.js", "src/internal/x.js"].map(
        (file) => [`node_modules/dual/${file}`, ""],
      ),
    ),
    "node_modules/dual/special/y.js": "",
    "node_modules/dual/assets/t.json": "{}",
  }),
);
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const HOST = "node_modules/host/index.js";
const DUAL = "node_modules/dual/cjs.cjs";
const CASES: readonly (readonly [importer: string, specifier: string])[] = [
  ...[
    "./lib/util",
    "./lib/util.js",
    "./lib/data",
    "./lib/data.json",
    "./lib/dir",
    "./lib/dir/",
    "./lib",
    "./missing",
    ".",
    "nested",
    "nested/index.js",
    "nested/index",
    "main-dir",
    "main-ext",
    "main-gone",
    "bare-file",
    "@scope/pkg",
    "@scope/pkg/only.js",
    "dual",
    "dual/nested",
    "dual/browser",
    "dual/features/a",
    "dual/features/internal/x",
    "dual/features/special/y",
    "dual/assets/t.json",
    "dual/list",
    "dual/gone",
    "dual/cjs.cjs",
    "dual/package.json",
    "not-installed",
    "fs",
    "node:fs/promises",
  ].map((specifier) => [HOST, specifier] as const),
  ...["dual", "dual/features/a", "#self", "#dep", "#cond", "#nope"].map(
    (specifier) => [DUAL, specifier] as const,
  ),
];

/** A resolution as one comparable word. */
function answer(found: Resolution): string {
  if (found.kind === "files") return found.paths.join(" | ");
  return found.kind === "builtin" ? `node:${found.name}` : "failure";
}

describe("resolveSpecifier agrees with Node", () => {
  for (const [importer, specifier] of CASES) {
    it(`require("${specifier}") from ${importer}`, () => {
      const from = join(root, importer);
      let expected: string;
      try {
        const real = createRequire(from).resolve(specifier);
        expected = real.startsWith("/") ? real : `node:${real.replace(/^node:/, "")}`;
      } catch {
        expected = "failure";
      }
      expect(answer(resolveSpecifier(specifier, from, "require", root))).toBe(expected);
    });
  }

  it("import of every specifier", () => {
    const expected: string[] = [];
    for (const [importer, specifier] of CASES) {
      const probe = join(root, dirname(importer), "probe.mjs");
      writeFileSync(
        probe,
        `process.stdout.write(import.meta.resolve(${JSON.stringify(specifier)}))`,
      );
      let real = "failure";
      try {
        const url = execFileSync(process.execPath, [probe], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        });
        // import.meta.resolve does not check that a file exists; loading does.
        if (url.startsWith("node:")) real = url;
        else if (existsSync(fileURLToPath(url)) && !/\/$/.test(url)) real = fileURLToPath(url);
      } catch {
        // Node refused the specifier.
      }
      rmSync(probe);
      expected.push(`${specifier}: ${real}`);
    }
    // A directory exists and still cannot be imported.
    const normalised = expected.map((line) =>
      /: .*\/lib(\/dir)?$/.test(line) ? line.replace(/: .*/, ": failure") : line,
    );
    expect(
      CASES.map(
        ([importer, specifier]) =>
          `${specifier}: ${answer(resolveSpecifier(specifier, join(root, importer), "import", root))}`,
      ),
    ).toEqual(normalised.map((line) => (line.startsWith(".: ") ? ".: failure" : line)));
  }, 60_000);
});

describe("resolveSpecifier beyond Node", () => {
  it("tells a package that is not installed from one it cannot follow", () => {
    const from = join(root, HOST);
    expect(resolveSpecifier("not-installed", from, "require", root).kind).toBe("absent");
    expect(resolveSpecifier("dual/gone", from, "require", root).kind).toBe("unresolved");
  });

  it("refuses a link that leaves the tree", () => {
    const outside = makeTree({ "secret.js": "" });
    symlinkSync(join(outside, "secret.js"), join(root, "node_modules/host/link.js"));
    expect(resolveSpecifier("./link.js", join(root, HOST), "require", root).kind).toBe(
      "unresolved",
    );
    rmSync(outside, { recursive: true, force: true });
  });

  it("finds the TypeScript source behind an application's .js specifier", () => {
    const app = realpathSync(
      makeTree({ "a.ts": "", "b.ts": "", "dir/index.tsx": "", "package.json": {} }),
    );
    const from = join(app, "a.ts");
    for (const specifier of ["./b.js", "./b"]) {
      expect(answer(resolveSpecifier(specifier, from, "import", app))).toBe(join(app, "b.ts"));
    }
    expect(answer(resolveSpecifier("./dir", from, "import", app))).toBe(join(app, "dir/index.tsx"));
    rmSync(app, { recursive: true, force: true });
  });
});
