/**
 * Vitest global setup: makes sure the compiled CLI exists and is current
 * before any test runs.
 *
 * Two suites exercise the *compiled* CLI as a subprocess (`cli-bin.test.ts`
 * and `cli-integration.test.ts`). Without this step a stale `dist/` — left
 * behind by an earlier run, or by a source edit that was not rebuilt — would
 * make those suites pass against code that no longer exists. `dist/` is
 * gitignored, so a fresh checkout has no binary at all.
 *
 * The build only runs when `dist/cli.js` is missing or older than the newest
 * non-test source file, so the common case costs nothing. It lives in a global
 * setup rather than in a per-file `beforeAll` so that parallel test workers
 * cannot race each other into two concurrent `tsc` runs.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "..");
const cliOutput = join(repoRoot, "dist", "cli.js");
const srcDir = join(repoRoot, "src");

/** Newest mtime (ms) among the non-test sources under `src/`. */
function newestSourceMtime(directory: string): number {
  let newest = 0;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      newest = Math.max(newest, newestSourceMtime(path));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      newest = Math.max(newest, statSync(path).mtimeMs);
    }
  }
  return newest;
}

/** `true` when the compiled CLI is absent or older than the sources. */
function needsBuild(): boolean {
  if (!existsSync(cliOutput)) {
    return true;
  }
  return newestSourceMtime(srcDir) > statSync(cliOutput).mtimeMs;
}

export function setup(): void {
  if (!needsBuild()) {
    return;
  }
  const build = spawnSync("npm", ["run", "build"], { cwd: repoRoot, encoding: "utf8" });
  if (build.status !== 0 || !existsSync(cliOutput)) {
    throw new Error(
      `Building the CLI for the integration tests failed:\n${build.stdout}\n${build.stderr}`,
    );
  }
}
