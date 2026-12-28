/**
 * Python projects installed with uv.
 *
 * What is here is the first step of the Python ecosystem, and only that step:
 * reading `uv.lock` and saying which packages the pull request changed. Nothing
 * is installed, run or built — a lockfile is data, and reading it runs nothing
 * but the Python helper that parses it (`helpers/python/`, see
 * `docs/research/python-second-language.md`).
 *
 * The checks below are not implemented for Python: every one of them answers
 * `unknown` with the reason why, because a pass would claim a package was
 * verified when nothing looked at it. The npm checks in `core/checks.ts` are
 * npm checks — they resolve a version on the npm registry and compare
 * JavaScript type declarations — so they are not run on a Python package.
 */

import { CHECK_DEFINITIONS, unknown } from "../core/checks.js";
import type { CheckContext, CheckOverrides } from "../core/checks.js";
import type { CheckId, CheckResult } from "../types.js";
import { detectUvLockChanges } from "../core/uv-lock-changes.js";
import type { Ecosystem } from "./ecosystem.js";

export const python: Ecosystem = {
  id: "python",
  lockfiles: ["uv.lock"],
  detectChanges: detectUvLockChanges,
  runChecks: runPythonChecks,
};

/**
 * Reports every check as `unknown`, and why.
 *
 * The registry is walked in full rather than filtered: a check that is missing
 * from the report is a check a reader cannot see was skipped, which is how a
 * pull request ends up looking clean.
 */
async function runPythonChecks(
  context: CheckContext,
  overrides: CheckOverrides = {},
  only?: (check: { readonly id: CheckId }) => boolean,
): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const definition of CHECK_DEFINITIONS) {
    if (only !== undefined && !only(definition)) continue;
    const overridden = overrides[definition.id];
    context.log(`checking ${definition.id}: ${definition.summary}`);
    results.push(
      unknown(
        definition.id,
        `not checked: Flama has no ${definition.id} check for Python packages yet`,
        [
          `${definition.id} is implemented for npm only; nothing here looked at ${context.change.name}`,
          ...(overridden === undefined
            ? []
            : ["the override that was passed was not run: it belongs to the npm checks"]),
        ],
      ),
    );
  }
  return results;
}
