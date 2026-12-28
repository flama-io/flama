/** The ecosystems Flama supports, and which one a run is about. */

import { posix } from "node:path";

import type { Ecosystem } from "./ecosystem.js";
import { npm } from "./npm.js";
import { python } from "./python.js";

export type { Ecosystem } from "./ecosystem.js";

/** Every supported ecosystem. The first one is the default. */
export const ECOSYSTEMS: readonly [Ecosystem, ...Ecosystem[]] = [npm, python];

/**
 * The ecosystem a lockfile belongs to, decided by its file name.
 *
 * An unrecognised name gets the default ecosystem, whose own reader then says
 * why it cannot read the file: that message is more use than a generic one here.
 */
export function ecosystemFor(lockfile?: string): Ecosystem {
  if (lockfile === undefined) {
    return ECOSYSTEMS[0];
  }
  const name = posix.basename(lockfile);
  return ECOSYSTEMS.find((ecosystem) => ecosystem.lockfiles.includes(name)) ?? ECOSYSTEMS[0];
}
