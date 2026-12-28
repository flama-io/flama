/** Installing a pull request must not start a program that the pull request brings along. */

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, expect, it } from "vitest";

import { makeTree } from "./app-tree.test-helper.js";
import { npmCiArgs } from "./npm-ci.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tree(files: Parameters<typeof makeTree>[0]): string {
  const dir = makeTree(files);
  dirs.push(dir);
  return dir;
}

it("does not start the program that .npmrc names as git", () => {
  const dependency = tree({ "package.json": { name: "dep", version: "1.0.0" } });
  const git = (...args: string[]): string =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], {
      cwd: dependency,
      encoding: "utf8",
    }).trim();
  git("init", "-q");
  git("add", "package.json");
  git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "one");
  const url = `git+${pathToFileURL(dependency).href}`;
  const root = { name: "app", version: "1.0.0", dependencies: { dep: url } };
  const app = tree({
    ".npmrc": "allow-git=all\ngit=./planted.sh\n",
    "planted.sh": '#!/bin/sh\ntouch "$(dirname "$0")/it-ran"\nexec git "$@"\n',
    "package.json": root,
    "package-lock.json": {
      name: "app",
      version: "1.0.0",
      lockfileVersion: 3,
      packages: {
        "": root,
        "node_modules/dep": {
          version: "1.0.0",
          resolved: `${url}#${git("rev-parse", "HEAD")}`,
        },
      },
    },
  });
  chmodSync(join(app, "planted.sh"), 0o755);
  const install = (args: string[]): boolean => {
    const cache = tree({});
    rmSync(join(app, "node_modules"), { recursive: true, force: true });
    execFileSync("npm", [...args, "--cache", cache], { cwd: app, stdio: "ignore" });
    expect(existsSync(join(app, "node_modules", "dep", "package.json"))).toBe(true);
    return existsSync(join(app, "it-ran"));
  };

  expect(install(npmCiArgs(false))).toBe(false);
  // The same install without the argument, so that this test cannot pass by accident.
  expect(install(npmCiArgs(false).filter((arg) => arg !== "--git=git"))).toBe(true);
}, 60_000);
