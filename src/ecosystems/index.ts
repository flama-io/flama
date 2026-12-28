/** The ecosystems Flama supports, and which one a run is about. */

import { existsSync } from "node:fs";
import { join, posix } from "node:path";

import type { Ecosystem } from "./ecosystem.js";
import { npm } from "./npm.js";
import { pnpm } from "./pnpm.js";

export type { Ecosystem } from "./ecosystem.js";

/** Every supported ecosystem. The first one is the default. */
export const ECOSYSTEMS: readonly [Ecosystem, ...Ecosystem[]] = [npm, pnpm];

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
 * The ecosystem a repository is installed with, read from its lockfile.
 *
 * A checkout can hold more than one lockfile — a workspace migrated from npm,
 * a `package-lock.json` left behind — and the one that is really there decides,
 * because reading the other reports changes that never happen. With none of them
 * present the first ecosystem wins, which is the default every caller has always
 * had.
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
