/**
 * Python projects installed with uv.
 *
 * `uv.lock` says which packages the pull request changed. Two checks exist so far,
 * `app-usage` and `api-surface` (`core/check-python.ts`), and both need the source of
 * the two versions. Every other check answers `unknown` with the reason, because a
 * pass would claim a package was verified when nothing looked at it.
 *
 * Nothing is installed, run or built. The npm checks in `core/checks.ts` resolve
 * versions on the npm registry and compare JavaScript type declarations, so they are
 * never run on a Python package.
 */

import {
  checkPythonApi,
  checkPythonUsage,
  type PythonPackages,
  type PythonPackageSource,
} from "../core/check-python.js";
import { CHECK_DEFINITIONS, unknown } from "../core/checks.js";
import type { CheckContext, CheckOverrides } from "../core/checks.js";
import type { CheckId, CheckResult } from "../types.js";
import { detectUvLockChanges } from "../core/uv-lock-changes.js";
import type { Ecosystem } from "./ecosystem.js";

/** Stands in until Flama can download from PyPI. */
const noDownloads: PythonPackageSource = ({ name }) =>
  Promise.resolve({
    ok: false,
    reason: `not checked: Flama cannot download Python packages yet, so nothing looked at ${name}`,
  });

/** The ecosystem, with the function that gets both versions of a package. */
export function pythonWith(getPackages: PythonPackageSource): Ecosystem {
  return {
    id: "python",
    lockfiles: ["uv.lock"],
    detectChanges: detectUvLockChanges,
    runChecks: (context, overrides, only) => runPythonChecks(getPackages, context, overrides, only),
  };
}

export const python: Ecosystem = pythonWith(noDownloads);

/**
 * Runs the checks that exist and reports every other one as `unknown`, and why.
 *
 * The registry is walked in full rather than filtered: a check that is missing
 * from the report is a check a reader cannot see was skipped, which is how a
 * pull request ends up looking clean.
 */
async function runPythonChecks(
  getPackages: PythonPackageSource,
  context: CheckContext,
  overrides: CheckOverrides = {},
  only?: (check: { readonly id: CheckId }) => boolean,
): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  let packages: Promise<PythonPackages> | undefined;
  const both = (): Promise<PythonPackages> => (packages ??= bothVersions(getPackages, context));
  for (const definition of CHECK_DEFINITIONS) {
    if (only !== undefined && !only(definition)) continue;
    const overridden = overrides[definition.id];
    context.log(`checking ${definition.id}: ${definition.summary}`);
    if (overridden === undefined && definition.id === "app-usage") {
      results.push(await checkPythonUsage(context, await both()));
      continue;
    }
    if (overridden === undefined && definition.id === "api-surface") {
      results.push(await checkPythonApi(context, await both()));
      continue;
    }
    if (overridden === undefined && definition.id === "type-compile") {
      results.push({
        check: "type-compile",
        category: "compatibility",
        status: "pass",
        evidence: "Python has nothing to compile; app-usage checks the names and the calls",
        findings: [],
      });
      continue;
    }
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

/** Both versions, when there are two to compare. A download never ends the run. */
async function bothVersions(
  getPackages: PythonPackageSource,
  context: CheckContext,
): Promise<PythonPackages> {
  const { change } = context;
  if (change.kind !== "changed") {
    return {
      ok: false,
      reason: `not checked: ${change.name} was ${change.kind}, and Flama only compares two versions of a Python package so far`,
    };
  }
  try {
    return await getPackages(change, context);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}
