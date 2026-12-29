/**
 * The category a check belongs to.
 *
 * It lives apart from `checks.ts` so that modules which report a check's result
 * without running it — `install-support.ts` above all — can name the category
 * without importing the whole registry, which would be a cycle: the registry
 * imports `install-support.ts` to gate the checks it cannot run.
 */

import type { CheckId, CheckResult } from "../types.js";

/** The category a check id belongs to. */
export function categoryOf(id: CheckId): CheckResult["category"] {
  switch (id) {
    case "api-surface":
    case "app-usage":
    case "type-compile":
      return "compatibility";
    case "reachability":
      return "reachability";
    case "install-scripts":
      return "install-scripts";
    case "pr-contents":
      return "pr-contents";
  }
}
