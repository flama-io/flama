/**
 * What Flama needs to know about a package ecosystem.
 *
 * Everything above this interface — the policy, the verdicts, the pull-request
 * report, the decision log and the exit codes — is the same for every language.
 * Everything below it is not: where the dependency set is recorded, how a
 * published version is obtained, what a package's public API is, and how an
 * application's own use of it is found.
 *
 * Supporting another language means implementing this interface and adding it to
 * `ECOSYSTEMS` in `index.ts`. See `docs/adding-an-ecosystem.md`.
 */

import type { CheckContext, CheckOverrides } from "../core/checks.js";
import type { ChangedPackagesOptions, ChangedPackagesResult } from "../core/lockfile-diff.js";
import type { CheckId, CheckResult, EcosystemId } from "../types.js";

export interface Ecosystem {
  /** Stable id, written to the JSON report. */
  readonly id: EcosystemId;
  /** Names of the lockfiles this ecosystem reads. */
  readonly lockfiles: readonly string[];
  /**
   * Lists the packages that differ between the base ref and the working tree.
   *
   * A comparison that could not be made is `inconclusive` with a reason, never
   * an empty list: an empty list means "nothing changed".
   */
  readonly detectChanges: (options: ChangedPackagesOptions) => Promise<ChangedPackagesResult>;
  /**
   * Runs every check on one changed package.
   *
   * A check that cannot answer says `unknown` with its reasons. It never throws
   * and never reports a pass for something it did not look at.
   */
  readonly runChecks: (
    context: CheckContext,
    overrides?: CheckOverrides,
    only?: (check: { readonly id: CheckId }) => boolean,
  ) => Promise<CheckResult[]>;
}
