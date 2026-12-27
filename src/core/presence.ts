/**
 * Whether adding or removing a package can break how the project uses it.
 *
 * Neither has two versions to compare, yet both have an answer. Nothing in the
 * project relied on a package that was not there. A package that is gone breaks
 * the files that still import it, and only those: npm keeps installing whatever
 * another package needs.
 */

import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join } from "node:path";

import { mentionOutsideImports } from "./api-usage.js";
import type { UsageScan } from "./app-usage.js";

export interface Removal {
  readonly cwd: string;
  readonly packageName: string;
  /** Every name the project may import the package under. */
  readonly names: readonly string[];
  /** Where the lockfile had it installed. */
  readonly lockfilePath: string;
  readonly scan: UsageScan;
  /** The project's tracked files, relative to `cwd`; `undefined` when unknown. */
  readonly files: readonly string[] | undefined;
}

/** The answer for one package that is gone. */
export interface RemovalAnswer {
  readonly status: "pass" | "fail" | "unknown";
  readonly detail: string;
}

/** Whether the project still needs a package that is gone. */
export function assessRemoval(removal: Removal): RemovalAnswer {
  const { cwd, packageName, lockfilePath, scan } = removal;
  if (!visibleToProject(lockfilePath)) {
    return {
      status: "pass",
      detail: `${packageName} was a private copy of another package, which the project cannot import`,
    };
  }
  const installed = installedPaths(cwd);
  if (installed === undefined) {
    return {
      status: "unknown",
      detail: "package-lock.json could not be read, so another copy may remain",
    };
  }
  const folder = lockfilePath.slice(lockfilePath.lastIndexOf("node_modules/"));
  const remains = installed.some((path) => path.endsWith(folder) && visibleToProject(path));

  const [first] = scan.imports;
  if (first !== undefined) {
    const places = [...new Set(scan.imports.map((one) => `${one.file}:${String(one.line)}`))];
    const where = places.slice(0, 5).join(", ");
    if (remains) {
      return {
        status: "unknown",
        detail: `the project imports ${packageName} at ${where}, and only one of its copies was removed`,
      };
    }
    if (isBuiltin(packageName)) {
      return {
        status: "unknown",
        detail: `the project imports ${packageName} at ${where}, which Node also provides under that name`,
      };
    }
    return {
      status: "fail",
      detail: `${packageName} is no longer installed, and the project imports it at ${where}`,
    };
  }
  if (scan.status !== "determined") {
    return {
      status: "unknown",
      detail: `the project's imports could not be read in full: ${scan.reasons[0] ?? ""}`,
    };
  }
  const mention = mentionOutsideImports(removal);
  if (mention !== undefined) return { status: "unknown", detail: mention };
  return {
    status: "pass",
    detail: `${packageName} is no longer installed, and the project does not import it`,
  };
}

/** Whether a file of the project, or of a workspace, can resolve this copy. */
function visibleToProject(lockfilePath: string): boolean {
  return lockfilePath.split("node_modules/").length === 2;
}

function installedPaths(cwd: string): readonly string[] | undefined {
  try {
    const lock = JSON.parse(readFileSync(join(cwd, "package-lock.json"), "utf8")) as {
      packages?: Record<string, unknown>;
    };
    return lock.packages === undefined ? undefined : Object.keys(lock.packages);
  } catch {
    return undefined;
  }
}
