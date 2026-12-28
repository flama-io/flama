/**
 * Which checks cannot run without an installed `node_modules` tree.
 *
 * Several checks compile, run or measure the package's own code, and every one of
 * those resolves its imports through the installed tree. Flama reads the lockfiles
 * and can say exactly which packages a pull request changed, but it does not
 * install anything: installing is another card's job (`ROADMAP.md`), and a check
 * that guessed at an uninstalled tree would be reporting on a machine it never
 * looked at.
 *
 * So a package manager Flama cannot install with gets `unknown` for these checks,
 * with the reason named. An `unknown` is not a failure and it is not a pass: the
 * pull request is reviewed by a person, which is the honest answer.
 */

import type { CheckId, CheckResult, EcosystemId } from "../types.js";
import { categoryOf } from "./checks.js";

/** The ecosystem whose installs Flama knows how to run. */
const INSTALLABLE_ECOSYSTEMS: readonly EcosystemId[] = ["npm"];

/**
 * The checks that need the tree, by id.
 *
 * `api-surface` is not here: it reads the package's own sources and the published
 * tarball, and resolves nothing through `node_modules`. `app-usage` is not here
 * either: it runs the project's own command, which is the checkout's, not the
 * dependency's.
 */
export const INSTALL_REQUIRED_CHECKS: readonly CheckId[] = [
  "coverage",
  "type-compile",
  "build-test",
];

/** Whether a check of this id needs an installed tree in an ecosystem. */
export function needsInstall(id: CheckId, ecosystem: EcosystemId): boolean {
  return INSTALL_REQUIRED_CHECKS.includes(id) && !INSTALLABLE_ECOSYSTEMS.includes(ecosystem);
}

/**
 * The `unknown` result a check reports when its ecosystem has no install support.
 *
 * `evidence` is the one line the report prints; `reasons` is what the exit-code
 * explanation carries. Both name the fix, because "unknown" with nothing to do
 * about it is a dead end.
 */
export function installRequiredResult(id: CheckId, ecosystem: EcosystemId): CheckResult {
  return {
    check: id,
    category: categoryOf(id),
    status: "unknown",
    evidence: `not checked: the ${id} check needs an installed tree, and Flama does not install ${ecosystem} dependencies yet`,
    reasons: [
      `the ${id} check resolves the package through node_modules, and Flama cannot install ${ecosystem} dependencies yet; ` +
        `install them with \`${ecosystem} install\` before trusting this pull request`,
    ],
  };
}
