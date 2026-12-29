/**
 * Which checks cannot run without an installed `node_modules` tree.
 *
 * Several checks compile, run, trace or measure the application's code, and
 * every one of those resolves its imports through an installed tree. Flama reads
 * the lockfiles and can say exactly which packages a pull request changed, but it
 * does not install anything: installing is another card's job (`ROADMAP.md`), and
 * a check that guessed at an uninstalled tree would be reporting on a machine it
 * never looked at.
 *
 * So a package manager Flama cannot install with gets `unknown` for these checks,
 * with the reason named. An `unknown` is not a failure and it is not a pass: the
 * pull request is reviewed by a person, which is the honest answer.
 */

import type { CheckId, CheckResult, EcosystemId } from "../types.js";
import { categoryOf } from "./check-categories.js";

/** The ecosystem whose installs Flama knows how to run. */
const INSTALLABLE_ECOSYSTEMS: readonly EcosystemId[] = ["npm"];

/**
 * The checks that resolve the application through an installed tree, by id.
 *
 * Every one of them either installs the application itself (in a copy of it) or
 * runs the application's compiler, tests or own command against its tree:
 *
 * - `type-compile`, `coverage` and `build-test` compile, measure or build the
 *   project, which needs its dependencies present;
 * - `reachability` and `build-output` copy the application and `npm ci` the copy,
 *   and `app-copies.ts` reads an npm lockfile to do it — a pnpm repository has
 *   nothing for them to install from;
 * - `app-usage` typechecks the application's sources and runs its own command,
 *   both through its `node_modules`.
 *
 * `api-surface`, `trust` and `pr-contents` are not here: they read the
 * registry, the tarball and the repository, and resolve nothing through
 * `node_modules`. They answer the same in every ecosystem.
 */
export const INSTALL_REQUIRED_CHECKS: readonly CheckId[] = [
  "type-compile",
  "app-usage",
  "build-test",
  "reachability",
  "build-output",
  "coverage",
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
      `the ${id} check reads the application's installed ${ecosystem} tree, and Flama cannot install ${ecosystem} dependencies yet; ` +
        `install them before trusting this pull request, or run the ${id} check yourself`,
    ],
  };
}
