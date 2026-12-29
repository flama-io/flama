/**
 * Whether a changed package can be installed on this machine at all.
 *
 * Tools with native parts publish one optional package per operating system. npm
 * installs the one that fits and leaves the others in the lockfile, so nothing
 * here can load, build or compare them.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { PackageChange } from "./lockfile-diff.js";

/** The machine an install is for. */
export interface Machine {
  readonly platform: string;
  readonly arch: string;
}

/** The lockfile paths of optional packages made for another machine. */
export function packagesForOtherMachines(
  cwd: string,
  changes: readonly PackageChange[],
  machine: Machine = process,
): ReadonlySet<string> {
  let packages: Record<string, unknown>;
  try {
    const lock = JSON.parse(readFileSync(join(cwd, "package-lock.json"), "utf8")) as {
      packages?: Record<string, unknown>;
    };
    packages = lock.packages ?? {};
  } catch {
    return new Set();
  }
  const elsewhere = changes.filter(({ lockfilePath, madeFor }) => {
    // Only the old lockfile says what a removed package was made for.
    if (madeFor !== undefined) {
      return !fits(madeFor.os, machine.platform) || !fits(madeFor.cpu, machine.arch);
    }
    const value = Object.hasOwn(packages, lockfilePath) ? packages[lockfilePath] : undefined;
    if (typeof value !== "object" || value === null) return false;
    const entry = value as Record<string, unknown>;
    // npm fails the install when a required package does not fit, so only an
    // optional one can be missing without anything being wrong.
    return (
      entry["optional"] === true &&
      (!fits(entry["os"], machine.platform) || !fits(entry["cpu"], machine.arch))
    );
  });
  return new Set(elsewhere.map((change) => change.lockfilePath));
}

/** npm's rule for `os` and `cpu`: a list of names, or of `!names`. */
export function fits(allowed: unknown, actual: string): boolean {
  if (!Array.isArray(allowed) || allowed.length === 0) return true;
  const names = allowed.filter((name): name is string => typeof name === "string");
  if (names.includes(`!${actual}`)) return false;
  const wanted = names.filter((name) => !name.startsWith("!"));
  return wanted.length === 0 || wanted.includes(actual) || wanted.includes("any");
}
