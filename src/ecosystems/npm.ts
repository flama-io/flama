/** JavaScript and TypeScript projects installed with npm. */

import { runChecks } from "../core/checks.js";
import { detectChangedPackages } from "../core/lockfile-diff.js";
import type { Ecosystem } from "./ecosystem.js";

export const npm: Ecosystem = {
  id: "npm",
  lockfiles: ["package-lock.json"],
  detectChanges: detectChangedPackages,
  runChecks,
};
