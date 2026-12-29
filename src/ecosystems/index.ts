/** The ecosystems Flama supports, and which one a run is about. */

import { existsSync } from "node:fs";
import { join, posix } from "node:path";

import type { Ecosystem } from "./ecosystem.js";
import { npm } from "./npm.js";
import { pnpm } from "./pnpm.js";
import { python } from "./python.js";

export type { Ecosystem } from "./ecosystem.js";

/** Every supported ecosystem. The first one is the default. */
export const ECOSYSTEMS: readonly [Ecosystem, ...Ecosystem[]] = [npm, pnpm, python];

/**
 * The ecosystem a lockfile belongs to, decided by its file name.
 *
 * An unrecognised name gets the default ecosystem, whose own reader then says
 * why it cannot read the file: that message is more use than a generic one here.
 */
export function ecosystemFor(lockfile?: string, cwd?: string): Ecosystem {
  if (lockfile === undefined) {
    return defaultEcosystem(cwd);
  }
  const name = posix.basename(lockfile);
  return ECOSYSTEMS.find((ecosystem) => ecosystem.lockfiles.includes(name)) ?? ECOSYSTEMS[0];
}

/**
 * The ecosystem a repository is installed with, read from its lockfiles.
 *
 * A checkout can hold more than one lockfile — a workspace migrated from npm, a
 * `package-lock.json` left behind — and then which one is really there cannot be
 * told, so the first ecosystem in {@link ECOSYSTEMS} whose lockfile is on disk
 * decides. npm is first, which is the default every caller has always had; a
 * `--lockfile` naming the other one overrides the guess.
 *
 * With none of them present the same default wins, so a repository Flama has
 * never seen is no different from one holding npm's lockfile.
 */
export function defaultEcosystem(cwd: string = process.cwd()): Ecosystem {
  for (const ecosystem of ECOSYSTEMS) {
    for (const lockfile of ecosystem.lockfiles) {
      if (existsSync(join(cwd, lockfile))) {
        return ecosystem;
      }
    }
  }
  return ECOSYSTEMS[0];
}
