/**
 * End-to-end runs of `flama check` against real git repositories.
 *
 * Everything below goes through `main()` with the real lockfile diff, the real
 * check registry and the real report, so these tests assert the exit codes and
 * the output a CI job would see — not the pieces. The API check talks to the
 * loopback registry in `core/fake-registry.ts`, so nothing here touches the
 * network, and each test gets its own cache directory so the verification cache
 * cannot answer with a result a previous run recorded.
 *
 * The scaffolding these tests build on — the repository, the registry, the
 * command run — lives in `check-e2e-harness.ts`, shared with the suite that
 * runs the same command over a JavaScript and a TypeScript app.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { main } from "./cli.js";
import {
  captureOutput,
  endTest,
  originalCwd,
  publishedRepository,
  reasonsOf,
  removeScratch,
  repository,
  runCheck,
  useCacheDirectory,
  useScratchDirectory,
  writeTree,
  type AppUsageReport,
} from "./check-e2e-harness.js";
import {
  EXIT_BREAKING,
  EXIT_INCONCLUSIVE,
  EXIT_MERGE,
  EXIT_REVIEW,
  runCheckCommand,
} from "./commands/check.js";
import type { CheckOverrides } from "./core/checks.js";
import type { CheckCategory, CheckId, CheckResult } from "./types.js";

beforeAll(useScratchDirectory);
beforeEach(useCacheDirectory);
afterEach(endTest);
afterAll(() => {
  removeScratch();
  process.chdir(originalCwd);
});

describe("flama check in a real repository", () => {
  it("exits 0 and says there is nothing to check when the lockfile did not change", async () => {
    const dir = repository([{ version: "1.0.0", integrity: "sha512-1.0.0" }]);

    const run = await runCheck(dir);

    expect(run.exitCode).toBe(EXIT_MERGE);
    expect(run.stdout).toContain("No dependency changes since HEAD.");
    expect(run.stdout).toContain("nothing to check");
    // Nothing was checked, so nothing may claim a verdict about the code.
    expect(run.stdout).not.toContain("proven");
    expect(run.stdout).not.toContain("tested");
  });

  it("exits 0 in JSON form with a null verdict when nothing changed", async () => {
    const dir = repository([{ version: "1.0.0", integrity: "sha512-1.0.0" }]);

    const run = await runCheck(dir, ["--json"]);

    const report = JSON.parse(run.stdout) as { status: string; verdict: null; exitCode: number };
    expect(run.exitCode).toBe(EXIT_MERGE);
    expect(report.status).toBe("no-changes");
    expect(report.verdict).toBeNull();
    expect(report.exitCode).toBe(EXIT_MERGE);
  });

  it("never returns merge while a check that matters is unknown", async () => {
    // The registry cannot be reached, so nothing can be compared or installed:
    // the run has to be inconclusive, and exit 2 says so.
    const dir = repository([{ version: "1.0.0", integrity: "sha512-1.0.0" }], {
      version: "1.1.0",
      integrity: "sha512-1.1.0",
    });

    const run = await runCheck(dir, ["--registry", "http://127.0.0.1:1/"]);

    expect(run.exitCode).toBe(EXIT_INCONCLUSIVE);
    expect(run.stdout).toContain("inconclusive");
    expect(run.stdout).toContain("could not be compared");
    // The pull-request contents check does answer here — the only files that
    // changed are the lockfiles — so the assertion is about the checks about
    // the code: none of them may claim a pass they did not reach.
    expect(run.stdout).toContain("✓ pr-contents");
    expect(run.stdout).not.toContain("✓ trust");
    expect(run.stdout).not.toContain("✓ reachability");
    expect(run.stdout).not.toContain("✓ coverage");
    expect(run.stdout).toMatch(/PR verdict: inconclusive — review \(exit 2\)/);
  });

  it("exits 1 when the API check proves the change breaking", async () => {
    const { dir, registryUrl } = await publishedRepository("2.0.0");
    writeFileSync(join(dir, "app.js"), 'require("left-pad").trim(" a ");\n');

    const run = await runCheck(dir, ["--registry", registryUrl]);

    expect(run.exitCode).toBe(EXIT_BREAKING);
    expect(run.stdout).toContain("✗ api-surface");
    expect(run.stdout).toContain("trim");
    expect(run.stdout).toMatch(/PR verdict: breaking — review \(exit 1\)/);
  });

  it("reports per package and keeps stdout machine-readable with --json", async () => {
    const { dir, registryUrl } = await publishedRepository("2.0.0");
    writeFileSync(join(dir, "app.js"), 'require("left-pad").trim(" a ");\n');

    const run = await runCheck(dir, ["--json", "--registry", registryUrl]);

    const report = JSON.parse(run.stdout) as {
      status: string;
      baseRef: string;
      packages: { change: { name: string }; checks: { check: string; status: string }[] }[];
      verdict: string;
      decision: string;
      reasons: string[];
      exitCode: number;
    };
    expect(report.status).toBe("compared");
    expect(report.baseRef).toBe("HEAD");
    expect(report.packages).toHaveLength(1);
    expect(report.packages[0]?.change.name).toBe("left-pad");
    expect(report.verdict).toBe("breaking");
    expect(report.decision).toBe("review");
    expect(report.reasons.length).toBeGreaterThan(0);
    expect(report.exitCode).toBe(run.exitCode);
    // The progress messages went to stderr, not into the JSON document.
    expect(run.stderr).toContain("1 changed package since HEAD");
  });

  it("exits 3 when the checks pass but the tests left reachable code unrun", async () => {
    // The checks that install and run the app are stood in for here: the report path, the reasons and the exit code are exercised
    // end to end over a real repository and a real lockfile diff.
    const { dir, registryUrl } = await publishedRepository("1.1.0");

    const output = captureOutput();
    process.chdir(dir);
    const exitCode = await runCheckCommand(
      { base: "HEAD", registry: registryUrl },
      { checkOverrides: checksThatPassedExceptCoverage() },
    );

    expect(exitCode).toBe(EXIT_REVIEW);
    expect(output.stdout).toContain("PR verdict: untested — review (exit 3)");
    expect(output.stdout).toContain("not exercised by the tests: src/legacy.ts");
    // The uncovered case is not merged by default; the environment opt-in is
    // covered in commands/check.test.ts, where the gates are not in the way.
  });

  it("exits 2 for a base ref the repository does not have", async () => {
    const dir = repository([{ version: "1.0.0", integrity: "sha512-1.0.0" }]);

    process.chdir(dir);
    const output = captureOutput();
    const exitCode = await main([
      process.argv[0] ?? "node",
      "flama",
      "check",
      "--base",
      "no-such-ref-at-all",
    ]);

    expect(exitCode).toBe(EXIT_INCONCLUSIVE);
    expect(output.stdout).not.toContain("merge —");
    expect(output.stdout).toContain("no-such-ref-at-all");
    // The comparison never happened, so the report must not claim a package
    // count: "0 changed packages" would read as "nothing changed".
    expect(output.stdout).not.toContain("0 changed packages");
    expect(output.stdout).toContain("Could not compare the lockfiles with no-such-ref-at-all");
    expect(output.stdout).toMatch(/PR verdict: inconclusive — review \(exit 2\)/);
  });
});

/**
 * A repository that also holds a TypeScript application.
 *
 * The app files are written after the commit on purpose: they are what the app
 * reads, not what the lockfile diff compares, and the checks under test read the
 * working tree.
 */
async function typescriptApp(
  toVersion: string,
  files: Readonly<Record<string, string>>,
): Promise<{ dir: string; registryUrl: string }> {
  const { dir, registryUrl } = await publishedRepository(toVersion);
  writeTree(dir, files);
  return { dir, registryUrl };
}

describe("the app-usage check in a real repository", () => {
  /** A TypeScript app that calls `trim`, which 2.0.0 removes. */
  const CALLS_TRIM = {
    "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true }, include: ["src"] }),
    "src/orders.ts":
      'import { trim } from "left-pad";\n\nexport function order(value: string): string {\n  return trim(value);\n}\n',
    // One app, three languages: the config covers `.ts`, and the `.js` next to
    // it is app source too even though `allowJs` is off.
    "src/legacy.js": 'const { trim } = require("left-pad");\n\nexports.trimmed = trim("  x  ");\n',
  };

  it("exits 1 and names the function, the file and the line the app writes", async () => {
    const { dir, registryUrl } = await typescriptApp("2.0.0", CALLS_TRIM);

    const run = await runCheck(dir, ["--registry", registryUrl]);

    expect(run.exitCode).toBe(EXIT_BREAKING);
    expect(run.stdout).toContain("✗ api-surface");
    expect(run.stdout).toContain("trim");
    // The file and the line the owner wrote the import on — the same answer a
    // JavaScript app gets for the same call.
    expect(run.stdout).toContain("src/orders.ts:1");
    expect(run.stdout).toMatch(/PR verdict: breaking — review \(exit 1\)/);
  });

  it("names the file and the line of a loader problem in the JSON report", async () => {
    const { dir, registryUrl } = await typescriptApp("1.1.0", {
      ...CALLS_TRIM,
      "src/broken.ts": "export const broken = (;\n",
    });

    const run = await runCheck(dir, ["--json", "--registry", registryUrl]);

    const report = JSON.parse(run.stdout) as AppUsageReport;
    // The reasons name the file and the line the project could not read.
    expect(reasonsOf(report)).toEqual([
      expect.stringMatching(/^src\/broken\.ts:1: TypeScript cannot parse this file/),
      expect.stringMatching(
        /^the app has no node_modules, so neither version could be typechecked against it$/,
      ),
    ]);
    // An unreadable file is an unknown, never a silent pass and never a break.
    const statuses =
      report.packages[0]?.checks
        .find((entry) => entry.check === "app-usage")
        ?.findings?.map((finding) => finding.status) ?? [];
    expect(statuses).not.toContain("breaking");
  });

  it("finds a use written only in a .tsx file", async () => {
    const { dir, registryUrl } = await typescriptApp("2.0.0", {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { strict: true, jsx: "react-jsx" },
        include: ["src"],
      }),
      "src/index.ts": 'export const title = "cart";\n',
      "src/Cart.tsx":
        'import { trim } from "left-pad";\n\nexport function Cart(): string {\n  return trim("  x  ");\n}\n',
    });

    const run = await runCheck(dir, ["--registry", registryUrl]);

    expect(run.exitCode).toBe(EXIT_BREAKING);
    expect(run.stdout).toContain("src/Cart.tsx:1");
  });

  it("reads a use written in a .js file next to .ts and .tsx source", async () => {
    const { dir, registryUrl } = await typescriptApp("2.0.0", {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { strict: true, jsx: "react-jsx" },
        include: ["src"],
      }),
      "src/index.ts": 'export const title = "cart";\n',
      "src/Cart.tsx":
        'import { trim } from "left-pad";\n\nexport function Cart(): string {\n  return trim("  x  ");\n}\n',
      "src/legacy.js": 'const { trim } = require("left-pad");\nexports.trimmed = trim("  x  ");\n',
    });

    const run = await runCheck(dir, ["--registry", registryUrl]);

    expect(run.exitCode).toBe(EXIT_BREAKING);
    expect(run.stdout).toContain("src/Cart.tsx:1");
    // The `.js` file is app source as much as the `.tsx` is, and its use of the
    // removed function has to be named the same way.
    expect(run.stdout).toContain("src/legacy.js:1");
  });

  it("exits 2 for a file that does not parse, naming the file and the reason", async () => {
    const { dir, registryUrl } = await typescriptApp("1.1.0", {
      ...CALLS_TRIM,
      "src/broken.ts": "export const broken = (;\n",
    });

    const run = await runCheck(dir, ["--json", "--registry", registryUrl]);

    const report = JSON.parse(run.stdout) as AppUsageReport;
    const reasons = reasonsOf(report);
    // The exact reasons, not a substring: a scan that quietly stopped saying
    // something — or started saying it twice — has to fail here.
    expect(reasons).toEqual([
      expect.stringMatching(/^src\/broken\.ts:1: TypeScript cannot parse this file/),
      expect.stringMatching(
        /^the app has no node_modules, so neither version could be typechecked against it$/,
      ),
    ]);

    const text = await runCheck(dir, ["--registry", registryUrl]);
    expect(text.exitCode).toBe(EXIT_INCONCLUSIVE);
    expect(text.stdout).toContain("src/broken.ts");
    expect(text.stdout).toMatch(/PR verdict: inconclusive — review \(exit 2\)/);
  });

  it("still exits 1 when a break is found in a file next to an unparsable one", async () => {
    const { dir, registryUrl } = await typescriptApp("2.0.0", {
      ...CALLS_TRIM,
      "src/broken.ts": "export const broken = (;\n",
    });

    const run = await runCheck(dir, ["--registry", registryUrl]);

    // A break found in another file outranks a file the project could not read.
    expect(run.exitCode).toBe(EXIT_BREAKING);
    expect(run.stdout).toContain("src/orders.ts:1");
  });

  it("exits 2 and says the app has no tsconfig.json to load", async () => {
    const { dir, registryUrl } = await typescriptApp("1.1.0", {
      "src/orders.ts": 'import { trim } from "left-pad";\nexport const trimmed = trim("x");\n',
    });

    const run = await runCheck(dir, ["--registry", registryUrl]);

    expect(run.exitCode).toBe(EXIT_INCONCLUSIVE);
    expect(run.stdout).toContain("no tsconfig.json");
    expect(run.stdout).toMatch(/PR verdict: inconclusive — review \(exit 2\)/);
  });
});

/**
 * Stand-ins for the checks that install the app: the upgrade reaches it, and the
 * tests left some of the changed code unrun.
 */
function checksThatPassedExceptCoverage(): CheckOverrides {
  const passing = (check: CheckId, category: CheckCategory, evidence: string): CheckResult => ({
    check,
    category,
    status: "pass",
    evidence,
  });
  return {
    "build-test": async () => passing("build-test", "build-test", "the build and the tests passed"),
    reachability: async () => ({
      ...passing("reachability", "reachability", "src/app.ts loads the changed code"),
      status: "differs",
    }),
    "build-output": async () =>
      passing("build-output", "build-output", "the application has no build step"),
    coverage: async () => ({
      check: "coverage",
      category: "coverage",
      status: "pass",
      evidence: "the tests ran part of the changed code",
      uncovered: ["src/legacy.ts"],
    }),
  };
}
