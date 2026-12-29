/**
 * The case table of the real-world regression suite: one row per real upgrade,
 * read from `cases.json` and checked into types.
 *
 * The table is data rather than code on purpose: `pin-fixtures.mjs` reads the
 * same JSON to pin the fixtures, so the two cannot name different directories.
 */

import casesJson from "./cases.json" with { type: "json" };
import type { MergeDecision, UpgradeVerdict } from "../../src/types.js";

/** A verdict the CLI is expected to reach for one case. */
export type ExpectedVerdict = "breaking" | "inconclusive" | "untested" | "proven";

/** One real upgrade this suite reproduces. */
export interface RealCase {
  /** Case id; also the directory of the sample app under `tests/real/apps/`. */
  readonly id: string;
  readonly packageName: string;
  readonly fromVersion: string;
  readonly toVersion: string;
  /** Fixture directory of the installed version, under `tests/fixtures/real/`. */
  readonly fromFixture: string;
  /** Fixture directory of the candidate version. */
  readonly toFixture: string;
  /**
   * True when the upgrade really does break something an application could do.
   * A known-bad case that comes back `merge` is a failed run (see merge-gate.ts).
   */
  readonly knownBad: boolean;
  readonly expectedVerdict: ExpectedVerdict;
  readonly expectedExitCode: number;
  /** Where the facts come from: a changelog, an upgrade guide, or an advisory. */
  readonly source: string;
  /** How to reproduce the claim, in one place, without this repository. */
  readonly reproduction: string;
  /** Why the expectation is what it is, and what would move it. */
  readonly note: string;
}

/** Exit code `flama check` ends with for a verdict. */
const EXIT_CODE_FOR_VERDICT: Record<ExpectedVerdict, number> = {
  breaking: 1,
  inconclusive: 2,
  untested: 3,
  // The loopback registry has no trust data, so even a proof needs a review.
  proven: 3,
};

function asCase(value: unknown, index: number): RealCase {
  const row = value as Record<string, unknown>;
  const id = typeof row["id"] === "string" ? row["id"] : `<row ${String(index)}>`;
  const verdict = row["expectedVerdict"];
  if (
    verdict !== "breaking" &&
    verdict !== "inconclusive" &&
    verdict !== "untested" &&
    verdict !== "proven"
  ) {
    throw new Error(
      `case ${id}: expectedVerdict must be "breaking", "inconclusive", "untested" or "proven"`,
    );
  }
  const declaredExit = row["expectedExitCode"];
  if (declaredExit !== EXIT_CODE_FOR_VERDICT[verdict]) {
    throw new Error(
      `case ${id}: expectedExitCode ${String(declaredExit)} does not match verdict "${verdict}" ` +
        `(expected ${String(EXIT_CODE_FOR_VERDICT[verdict])})`,
    );
  }
  return {
    id,
    packageName: String(row["packageName"]),
    fromVersion: String(row["fromVersion"]),
    toVersion: String(row["toVersion"]),
    fromFixture: String(row["fromFixture"]),
    toFixture: String(row["toFixture"]),
    knownBad: row["knownBad"] === true,
    expectedVerdict: verdict,
    expectedExitCode: Number(declaredExit),
    source: String(row["source"]),
    reproduction: String(row["reproduction"]),
    note: String(row["note"]),
  };
}

/** Every case, in table order. */
export const REAL_CASES: readonly RealCase[] = (casesJson as readonly unknown[]).map(asCase);

/** The known-bad cases: the ones a green run must never merge. */
export const KNOWN_BAD_CASES: readonly RealCase[] = REAL_CASES.filter((row) => row.knownBad);

/** The cases that are real but harmless to their sample app. */
export const HARMLESS_CASES: readonly RealCase[] = REAL_CASES.filter((row) => !row.knownBad);

/** Decision names, re-exported so the gate module needs no type import. */
export type { MergeDecision, UpgradeVerdict };
