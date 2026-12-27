/**
 * Applications on disk for the tests of the checks that install and compare.
 *
 * The installer is a stand-in for `npm ci`: it writes `node_modules` from the
 * lockfile in the directory it is run in, out of an in-memory set of packages.
 * Every other command is run for real, so builds in these tests are builds.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { spawnRunner, type CommandRunner, type RunRequest } from "./build-test-spawn.js";
import type { CheckContext } from "./checks.js";
import { DEFAULT_MERGE_POLICY, type MergePolicy } from "./policy.js";

/** Path to content; anything but a string is written as JSON. */
export type Files = Readonly<Record<string, unknown>>;

export function writeFiles(directory: string, files: Files): void {
  for (const [path, content] of Object.entries(files)) {
    const target = join(directory, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, typeof content === "string" ? content : JSON.stringify(content));
  }
}

export function makeTree(files: Files): string {
  const directory = mkdtempSync(join(tmpdir(), "flama-tree-"));
  writeFiles(directory, files);
  return directory;
}

/** Published packages: `name@version` to files. A manifest is added if missing. */
export type Packages = Readonly<Record<string, Files>>;

/** Lockfile path to version, e.g. `{ "node_modules/a": "1.0.0" }`. */
export type Installed = Readonly<Record<string, string>>;

function manifests(app: Files, installed: Installed): Files {
  const manifest = {
    name: "app",
    version: "1.0.0",
    dependencies: Object.fromEntries(
      Object.entries(installed)
        .filter(([path]) => path.split("node_modules/").length === 2)
        .map(([path, version]) => [path.replace("node_modules/", ""), version]),
    ),
    ...(app["package.json"] as Record<string, unknown> | undefined),
  };
  const packages = Object.fromEntries(
    Object.entries(installed).map(([path, version]) => [
      path,
      { version, integrity: `sha512-${path}-${version}`, resolved: "https://registry.invalid/x" },
    ]),
  );
  return {
    ...app,
    "package.json": manifest,
    "package-lock.json": {
      name: "app",
      lockfileVersion: 3,
      packages: { "": { dependencies: manifest.dependencies }, ...packages },
    },
  };
}

/** A repository committed with `base` installed, whose working tree has `pr`. */
export function makeApp(app: Files, base: Installed, pr: Installed): string {
  const directory = makeTree(manifests(app, base));
  const git = (...args: string[]): void => {
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
      cwd: directory,
      stdio: "ignore",
    });
  };
  git("init", "-q");
  git("add", "-A");
  git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
  writeFiles(directory, manifests(app, pr));
  return directory;
}

/** Installs from `packages`; records every request it saw. */
export function fakeNpm(packages: Packages, seen: RunRequest[] = []): CommandRunner {
  return async (request) => {
    seen.push(request);
    if (request.command !== "npm" || request.args?.[0] !== "ci") return spawnRunner(request);
    const lock = JSON.parse(readFileSync(join(request.cwd, "package-lock.json"), "utf8")) as {
      packages: Record<string, { version: string }>;
    };
    for (const [path, { version }] of Object.entries(lock.packages)) {
      if (path === "") continue;
      const name = path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
      const files = packages[`${name}@${version}`];
      if (files === undefined) throw new Error(`the test publishes no ${name}@${version}`);
      writeFiles(join(request.cwd, path), {
        ...files,
        "package.json": {
          name,
          version,
          ...(files["package.json"] as Record<string, unknown> | undefined),
        },
      });
    }
    return { exitCode: 0, timedOut: false, crashed: false, outputBytes: 1 };
  };
}

/** The context of one changed package. */
export function contextFor(
  cwd: string,
  name: string,
  policy: Partial<MergePolicy> = {},
  lockfilePath = `node_modules/${name}`,
): CheckContext {
  return {
    change: {
      name,
      kind: "changed",
      role: "production",
      scope: "direct",
      workspace: false,
      fromVersion: "1.0.0",
      toVersion: "1.0.1",
      lockfilePath,
      alias: undefined,
      integrityChanged: true,
    },
    baseRef: "HEAD",
    cwd,
    log: () => undefined,
    policy: { ...DEFAULT_MERGE_POLICY, ...policy },
  };
}
