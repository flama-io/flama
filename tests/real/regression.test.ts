/**
 * The real-world regression suite.
 *
 * Every case is one real upgrade of a real package, reproduced from its own
 * changelog, upgrade guide or security advisory: express 4->5, strip-ansi 6->7,
 * uuid 8->9, semver 6->7, node-fetch 2->3, p-limit 3->6, nanoid 3->5, chalk 4->5,
 * plus the real security fixes lodash 4.17.20->4.17.21, minimist 1.2.5->1.2.6 and
 * ms 2.1.2->2.1.3. `cases.json` holds the table, with the source and the
 * reproduction for each row; the packages are served from `tests/fixtures/real/`
 * by the loopback registry, so the suite is hermetic and offline.
 *
 * Two layers, and the difference between them is the point:
 *
 * 1. **What the checks reach today.** Each case runs `flama check` over a
 *    real repository with nothing stubbed, and the verdict has to be the one the
 *    table says. A known-bad upgrade this layer cannot prove bad still must not
 *    come back `merge`: `inconclusive` is the honest answer, and `cases.json`
 *    records which cases are waiting for a declaration source.
 * 2. **What the gate holds.** With the checks about the repository stood in for
 *    (see `checksStoodInFor`), every case runs against a repository that would
 *    otherwise merge. A known-bad upgrade that then comes back `merge` is a
 *    failed run (`merge-gate.ts`). Harmless upgrades routed to `review` are
 *    counted and reported, and never fail the build: Flama refuses to merge
 *    what it did not prove, so that routing is correct behaviour.
 *
 * Run it with `npm run test:real`. The fast unit suite (`npm test`) excludes
 * `tests/real/` on purpose: this suite builds tarballs, starts a registry and
 * runs git, which is not something to wait for on every edit.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startFakeRegistry, type FakeRegistry } from "../../src/core/fake-registry.js";

import { HARMLESS_CASES, KNOWN_BAD_CASES, REAL_CASES, type RealCase } from "./cases.js";
import { digestOf } from "./fixture-digest.mjs";
import {
  checksStoodInFor,
  FIXTURES_ROOT,
  publishFixture,
  readFixtureFiles,
  runCase,
  type CaseRun,
} from "./harness.js";
import {
  describeGate,
  evaluateGate,
  gateFailed,
  type CaseOutcome,
  type GateReport,
} from "./merge-gate.js";

const pins = JSON.parse(readFileSync(join(import.meta.dirname, "pins.json"), "utf8")) as {
  fixtureRoot: string;
  pins: Record<string, string>;
};

let registry: FakeRegistry;
let scratch: string;

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), "flama-real-"));
  registry = await startFakeRegistry();
  const published = new Set<string>();
  for (const testCase of REAL_CASES) {
    for (const fixture of [testCase.fromFixture, testCase.toFixture]) {
      const key = `${testCase.packageName}@${fixture}`;
      if (published.has(key)) {
        continue;
      }
      published.add(key);
      await publishFixture(registry, testCase.packageName, fixture);
    }
  }
});

afterAll(async () => {
  await registry?.close();
  rmSync(scratch, { recursive: true, force: true });
});

/** One case's decision, in the shape the gate reads. */
function outcomeOf(testCase: RealCase, run: CaseRun): CaseOutcome {
  return {
    id: testCase.id,
    packageName: testCase.packageName,
    fromVersion: testCase.fromVersion,
    toVersion: testCase.toVersion,
    knownBad: testCase.knownBad,
    decision: run.report.decision,
    verdict: run.report.verdict ?? "<none>",
    exitCode: run.exitCode,
  };
}

/**
 * Runs one case and returns its report, having checked that the run really
 * compared the two lockfiles and really looked at one package.
 */
async function comparedRunFor(
  testCase: RealCase,
  overrides?: Parameters<typeof runCase>[0]["overrides"],
) {
  const run = await runCase({ registry, testCase, scratch, ...(overrides ? { overrides } : {}) });
  expect(run.report.status, `case ${testCase.id} did not compare the lockfiles`).toBe("compared");
  expect(run.report.packages, `case ${testCase.id} reported no package`).toHaveLength(1);
  return run;
}

describe("real-world regression suite: what the checks reach today", () => {
  it("pins every fixture the table names, and nothing drifted", () => {
    // A fixture whose manifest or code changed is a different input to the
    // checks, so it has to be re-pinned deliberately, not by accident.
    expect(pins.fixtureRoot).toBe("tests/fixtures/real");
    const names = new Set<string>();
    for (const testCase of REAL_CASES) {
      names.add(testCase.fromFixture);
      names.add(testCase.toFixture);
    }
    expect([...names].sort()).toEqual(Object.keys(pins.pins).sort());
    for (const [name, pinned] of Object.entries(pins.pins)) {
      // Compared against the pin, not against itself: a fixture edited by a
      // careless hand is a different input to the checks.
      expect(digestOf(join(FIXTURES_ROOT, name)), `fixture ${name} drifted from the pin`).toBe(
        pinned,
      );
    }
  });

  it("covers the eight named upgrades, the real security fixes and the harmless ones", () => {
    const names = REAL_CASES.map((row) => row.packageName);
    for (const expected of [
      "express",
      "strip-ansi",
      "uuid",
      "semver",
      "node-fetch",
      "p-limit",
      "nanoid",
      "chalk",
    ]) {
      expect(names, `${expected} is missing from the table`).toContain(expected);
    }
    // At least one real security update and at least one real harmless upgrade.
    const security = REAL_CASES.filter(
      (row) => row.source.includes("GHSA") || row.source.includes("CVE"),
    );
    expect(security.length).toBeGreaterThanOrEqual(1);
    expect(HARMLESS_CASES.length).toBeGreaterThanOrEqual(1);
    expect(KNOWN_BAD_CASES.length).toBeGreaterThanOrEqual(1);
  });

  const reached: string[] = [];
  afterAll(() => {
    process.stdout.write(`reachability, case by case:\n  ${reached.join("\n  ")}\n`);
  });

  for (const testCase of REAL_CASES) {
    it(`reproduces ${testCase.packageName} ${testCase.fromVersion} -> ${testCase.toVersion} as ${testCase.expectedVerdict}`, async () => {
      const run = await comparedRunFor(testCase);

      // The run really is about the pinned pair, so a fixture or a lockfile that
      // quietly moved cannot make the case vacuous.
      const change = run.report.packages[0]?.change;
      expect({
        id: testCase.id,
        name: change?.name,
        from: change?.fromVersion,
        to: change?.toVersion,
      }).toEqual({
        id: testCase.id,
        name: testCase.packageName,
        from: testCase.fromVersion,
        to: testCase.toVersion,
      });

      expect(run.report.verdict, describeGate(evaluateGate([outcomeOf(testCase, run)]))).toBe(
        testCase.expectedVerdict,
      );
      // Flama never merges on its own: every real case reaches a human, and
      // the exit code says what kind.
      expect(run.report.decision).toBe("review");
      expect(run.exitCode).toBe(testCase.expectedExitCode);
      expect(run.report.reasons.length, `case ${testCase.id} gave no reason`).toBeGreaterThan(0);

      // Every sample app loads the package it upgrades, so reachability may only
      // pass where the two trimmed fixtures hold the same code and differ in
      // nothing but their manifest. Anywhere else a pass is a wrong proof.
      const reachability = run.report.packages[0]?.checks.find(
        (check) => check.check === "reachability",
      );
      const codeOf = (fixture: string): string => {
        const { "package.json": _manifest, ...code } = readFixtureFiles(
          join(FIXTURES_ROOT, fixture),
        );
        return JSON.stringify(code);
      };
      expect(reachability?.evidence).not.toContain("install");
      if (codeOf(testCase.fromFixture) !== codeOf(testCase.toFixture)) {
        expect(reachability?.status).not.toBe("pass");
      }
      reached.push(
        `${testCase.id}: ${String(reachability?.status)} (${String(reachability?.reasons?.[0])})`,
      );
    }, 180_000);
  }
});

describe("real-world regression suite: the merge gate", () => {
  let gate: GateReport;

  beforeAll(async () => {
    const outcomes: CaseOutcome[] = [];
    for (const testCase of REAL_CASES) {
      const run = await comparedRunFor(testCase, checksStoodInFor());
      outcomes.push(outcomeOf(testCase, run));
    }
    gate = evaluateGate(outcomes);
  }, 600_000);

  it("fails when a known-bad upgrade comes back merge", () => {
    // The one failure this suite exists to produce.
    expect(gate.violations, describeGate(gate)).toEqual([]);
  });

  it("is not vacuous: the stand-in layer really does let some cases merge", () => {
    // If the stood-in checks changed nothing, every case would stay
    // inconclusive, the gate above would pass having asked nothing, and a
    // known-bad upgrade merged with no evidence at all. The layer has to move
    // harmless cases to merge for the gate to have proved anything.
    expect(gate.outcomes.filter((outcome) => outcome.decision === "merge").length).toBeGreaterThan(
      0,
    );
  });

  it("counts harmless upgrades routed to review without failing the run", () => {
    // Reported, never a failure: Flama does not merge what it did not prove.
    // Printed on every run so the counts are part of the suite's output, not only
    // of the assertion message that carries them when something else breaks.
    const summary = describeGate(gate);
    process.stdout.write(`\n${summary}\n`);
    expect(summary).toContain(`cases run: ${String(REAL_CASES.length)}`);
    expect(summary).toContain("routed to review");
    expect(gate.reviewCount + gate.harmlessMerged.length).toBeGreaterThan(0);
  });

  it("proves the gate is live: a known-bad upgrade that merges fails the run", () => {
    // The rule the task asks for is only worth anything if it can fire. These
    // are real runs that really decided "merge"; the flag flipped here is the
    // only thing that changes, and it has to turn them into violations.
    const lied = evaluateGate(
      gate.outcomes.map((outcome) =>
        outcome.decision === "merge" ? { ...outcome, knownBad: true } : outcome,
      ),
    );
    expect(lied.violations.length, describeGate(lied)).toBeGreaterThan(0);
    expect(gateFailed(lied), describeGate(lied)).toBe(true);
    // And the same runs with their real flags are not a failure.
    expect(gateFailed(gate), describeGate(gate)).toBe(false);
  });
});
