/**
 * The category a check belongs to.
 *
 * It lives apart from `checks.ts` so that a module which reports a check's result
 * can name the category without importing the whole registry.
 */

import type { CheckId, CheckResult } from "../types.js";

/** The category a check id belongs to. */
export function categoryOf(id: CheckId): CheckResult["category"] {
  switch (id) {
    case "api-surface":
    case "app-usage":
      return "compatibility";
    case "reachability":
      return "reachability";
    case "lockfile-source":
      return "lockfile-source";
    case "install-scripts":
      return "install-scripts";
    case "pr-contents":
      return "pr-contents";
  }
}
