/** JavaScript and TypeScript projects installed with pnpm. */

import { runChecks } from "../core/checks.js";
import { detectChangedPackages } from "../core/lockfile-diff.js";
import type { Ecosystem } from "./ecosystem.js";

export const pnpm: Ecosystem = {
  id: "pnpm",
  lockfiles: ["pnpm-lock.yaml"],
  detectChanges: detectChangedPackages,
  runChecks,
};
