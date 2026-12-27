/**
 * Tests for the `verify` command: version discovery, exit-code logic,
 * JSON vs report output, and argument parsing through the CLI program.
 *
 * The analyzer and the installed-version reader are injected so these
 * tests exercise command logic only; the real pipeline is covered by
 * `core/analyzer.test.ts` and the integration test below.
 */

import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  EXIT_BREAKING,
  EXIT_ERROR,
  EXIT_INCONCLUSIVE,
  EXIT_SAFE,
  exitCodeForResults,
  parsePackageSpec,
  readInstalledVersion,
  runVerifyCommand,
  runVerifyManyCommand,
  type VerifyDeps,
  type VerifyIo,
} from "./verify.js";
import { verifyUpgrade } from "../core/analyzer.js";
import { initialState, main, createProgram } from "../cli.js";
import { closeDatabase, openDatabase } from "../storage/database.js";
import type { Database } from "../storage/database.js";
import type { VerificationResult } from "../types.js";

const tempDirs: string[] = [];

/** Builds a process argv array for `main`. */
const argv = (args: string[]): string[] => [process.argv[0] ?? "node", "flama", ...args];

afterEach(() => {
  closeDatabase();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeIo(): VerifyIo & { text(): string } {
  const chunks: string[] = [];
  return {
    stdout: (text) => {
      chunks.push(text);
    },
    stderr: () => {},
    text: () => chunks.join(""),
  };
}

function resultWith(outcome: VerificationResult["verdict"]): VerificationResult {
  return {
    packageName: "fixture-pkg",
    currentVersion: "1.0.0",
    candidateVersion: "2.0.0",
    verdict: outcome,
    breakingChanges: [],
  };
}

function depsWith(analysis: VerificationResult, overrides: Partial<VerifyDeps> = {}): VerifyDeps {
  return {
    analyze: async () => analysis,
    readInstalledVersion: async () => "1.0.0",
    io: makeIo(),
    ...overrides,
  };
}

function ioWithStderr(): VerifyIo & { out(): string; err(): string } {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  return {
    stdout: (text) => {
      stdoutChunks.push(text);
    },
    stderr: (text) => {
      stderrChunks.push(text);
    },
    out: () => stdoutChunks.join(""),
    err: () => stderrChunks.join(""),
  };
}

function resultFor(
  packageName: string,
  outcome: VerificationResult["verdict"],
): VerificationResult {
  return {
    packageName,
    currentVersion: "1.0.0",
    candidateVersion: "2.0.0",
    verdict: outcome,
    breakingChanges: [],
  };
}

describe("parsePackageSpec", () => {
  it("parses a plain name@version spec", () => {
    expect(parsePackageSpec("lodash@4.17.21")).toEqual({ name: "lodash", version: "4.17.21" });
  });

  it("parses a scoped package spec by splitting on the last @", () => {
    expect(parsePackageSpec("@scope/pkg@5.0.0")).toEqual({ name: "@scope/pkg", version: "5.0.0" });
  });

  it("keeps range operators in the version part", () => {
    expect(parsePackageSpec("lodash@^4.17.0")).toEqual({ name: "lodash", version: "^4.17.0" });
  });

  it("returns undefined for a bare package name without a version", () => {
    expect(parsePackageSpec("lodash")).toBeUndefined();
  });

  it("returns undefined for a scoped name without a version", () => {
    expect(parsePackageSpec("@scope/pkg")).toBeUndefined();
  });

  it("returns undefined for an empty version", () => {
    expect(parsePackageSpec("lodash@")).toBeUndefined();
  });
});

describe("runVerifyCommand — exit codes", () => {
  it("exits 0 for a safe verdict", async () => {
    const code = await runVerifyCommand(
      "fixture-pkg",
      "2.0.0",
      {},
      depsWith(resultWith({ outcome: "safe" })),
    );

    expect(code).toBe(EXIT_SAFE);
  });

  it("exits 1 for an unsafe verdict", async () => {
    const code = await runVerifyCommand(
      "fixture-pkg",
      "2.0.0",
      {},
      depsWith(resultWith({ outcome: "unsafe", breakingChangeCount: 2 })),
    );

    expect(code).toBe(EXIT_BREAKING);
  });

  it("exits 2 for an inconclusive verdict", async () => {
    const io = makeIo();
    const code = await runVerifyCommand(
      "fixture-pkg",
      "2.0.0",
      {},
      depsWith(
        resultWith({
          outcome: "inconclusive",
          reasons: [{ kind: "same-version", version: "2.0.0" }],
          message: "Cannot verify fixture-pkg 1.0.0 -> 2.0.0",
        }),
        { io },
      ),
    );

    expect(code).toBe(EXIT_INCONCLUSIVE);
    expect(io.text()).toMatch(/could not verify/i);
    expect(io.text()).toMatch(/both sides are version 2\.0\.0/);
  });

  it("exits 2 for an error verdict", async () => {
    const code = await runVerifyCommand(
      "fixture-pkg",
      "2.0.0",
      {},
      depsWith(resultWith({ outcome: "error", message: "resolution failed" })),
    );

    expect(code).toBe(EXIT_ERROR);
  });

  it("exits 2 when the installed version cannot be determined and says why", async () => {
    const io = makeIo();
    const code = await runVerifyCommand(
      "missing-pkg",
      "2.0.0",
      {},
      {
        readInstalledVersion: async () => undefined,
        io,
      },
    );

    expect(code).toBe(EXIT_ERROR);
    expect(io.text()).toMatch(/could not determine the installed version of 'missing-pkg'/i);
  });

  it("passes skip-cache and verbose flags through to the analyzer", async () => {
    const seen: unknown[] = [];
    await runVerifyCommand(
      "fixture-pkg",
      "2.0.0",
      { skipCache: true, verbose: true },
      depsWith(resultWith({ outcome: "safe" }), {
        analyze: async (...args) => {
          seen.push(args[3]);
          return resultWith({ outcome: "safe" });
        },
      }),
    );

    expect(seen).toEqual([{ skipCache: true, verbose: true }]);
  });

  it("passes candidateDir through to the analyzer", async () => {
    const seen: unknown[] = [];
    await runVerifyCommand(
      "fixture-pkg",
      "2.0.0",
      { candidateDir: "/tmp/some-candidate" },
      depsWith(resultWith({ outcome: "safe" }), {
        analyze: async (...args) => {
          seen.push(args[3]);
          return resultWith({ outcome: "safe" });
        },
      }),
    );

    expect(seen).toEqual([
      { skipCache: false, verbose: false, candidateDir: "/tmp/some-candidate" },
    ]);
  });

  it("omits candidateDir entirely when it was not requested", async () => {
    const seen: unknown[] = [];
    await runVerifyCommand(
      "fixture-pkg",
      "2.0.0",
      {},
      depsWith(resultWith({ outcome: "safe" }), {
        analyze: async (...args) => {
          seen.push(args[3]);
          return resultWith({ outcome: "safe" });
        },
      }),
    );

    expect(Object.keys(seen[0] as object).sort()).toEqual(["skipCache", "verbose"]);
  });

  it("passes registry through as the analyzer's registryUrl", async () => {
    const seen: unknown[] = [];
    await runVerifyCommand(
      "fixture-pkg",
      "2.0.0",
      { registry: "http://127.0.0.1:4321" },
      depsWith(resultWith({ outcome: "safe" }), {
        analyze: async (...args) => {
          seen.push(args[3]);
          return resultWith({ outcome: "safe" });
        },
      }),
    );

    expect(seen).toEqual([
      { skipCache: false, verbose: false, registryUrl: "http://127.0.0.1:4321" },
    ]);
  });

  it("passes candidateDir through for multi-package runs", async () => {
    const seen: unknown[] = [];
    await runVerifyManyCommand(
      [
        { name: "a-pkg", version: "2.0.0" },
        { name: "b-pkg", version: "3.0.0" },
      ],
      { candidateDir: "/tmp/candidates" },
      depsWith(resultWith({ outcome: "safe" }), {
        analyze: async (...args) => {
          seen.push(args[3]);
          return resultWith({ outcome: "safe" });
        },
      }),
    );

    expect(seen).toHaveLength(2);
    for (const flags of seen) {
      expect(flags).toMatchObject({ candidateDir: "/tmp/candidates" });
    }
  });
});

describe("runVerifyCommand — output modes", () => {
  it("prints the human-readable report by default", async () => {
    const io = makeIo();
    await runVerifyCommand(
      "fixture-pkg",
      "2.0.0",
      {},
      depsWith(resultWith({ outcome: "safe" }), { io }),
    );

    expect(io.text()).toContain("fixture-pkg");
    expect(() => JSON.parse(io.text())).toThrow();
  });

  it("prints valid JSON in --json mode", async () => {
    const io = makeIo();
    const analysis = resultWith({ outcome: "unsafe", breakingChangeCount: 1 });
    await runVerifyCommand("fixture-pkg", "2.0.0", { json: true }, depsWith(analysis, { io }));

    expect(JSON.parse(io.text())).toEqual(analysis);
  });

  it("still emits valid JSON in --json mode when the version is unknown", async () => {
    const io = makeIo();
    const code = await runVerifyCommand(
      "missing-pkg",
      "2.0.0",
      { json: true },
      {
        readInstalledVersion: async () => undefined,
        io,
      },
    );

    expect(code).toBe(EXIT_ERROR);
    const parsed: unknown = JSON.parse(io.text());
    expect(parsed).toMatchObject({ packageName: "missing-pkg", verdict: { outcome: "error" } });
  });
});

describe("readInstalledVersion", () => {
  it("reads the exact version from node_modules", async () => {
    const root = mkdtempSync(join(tmpdir(), "flama-verify-"));
    tempDirs.push(root);
    const pkgDir = join(root, "node_modules", "some-pkg");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: "some-pkg", version: "3.2.1" }),
    );

    await expect(readInstalledVersion("some-pkg", root)).resolves.toBe("3.2.1");
  });

  it("prefers node_modules over the declared range in package.json", async () => {
    const root = mkdtempSync(join(tmpdir(), "flama-verify-"));
    tempDirs.push(root);
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ dependencies: { "some-pkg": "^3.0.0" } }),
    );
    const pkgDir = join(root, "node_modules", "some-pkg");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: "some-pkg", version: "3.2.1" }),
    );

    await expect(readInstalledVersion("some-pkg", root)).resolves.toBe("3.2.1");
  });

  it("falls back to the dependency range, stripped of the range operator", async () => {
    const root = mkdtempSync(join(tmpdir(), "flama-verify-"));
    tempDirs.push(root);
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ devDependencies: { "some-pkg": "^3.0.0" } }),
    );

    await expect(readInstalledVersion("some-pkg", root)).resolves.toBe("3.0.0");
  });

  it("returns undefined when the package is neither installed nor declared", async () => {
    const root = mkdtempSync(join(tmpdir(), "flama-verify-"));
    tempDirs.push(root);
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "host", dependencies: {} }));

    await expect(readInstalledVersion("absent-pkg", root)).resolves.toBeUndefined();
  });
});

describe("CLI wiring — verify argument parsing", () => {
  it("registers the verify command with both required arguments and the flags", async () => {
    const chunks: string[] = [];
    const stdout = (chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    };
    const originalWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = stdout;
    try {
      const code = await main(argv(["verify", "--help"]));
      expect(code).toBe(0);
    } finally {
      process.stdout.write = originalWrite;
    }

    const help = chunks.join("");
    expect(help).toContain("flama verify");
    expect(help).toContain("<packages...>");
    expect(help).toContain("--json");
    expect(help).toContain("--skip-cache");
    expect(help).toContain("--candidate-dir <dir>");
    expect(help).toContain("--verbose");
  });

  it("forwards --candidate-dir from the command line to the analyzer", async () => {
    const seen: unknown[] = [];
    const state = { ...initialState(), verifyExitCode: 0 };
    const program = createProgram(state, {
      analyze: async (...args) => {
        seen.push(args[3]);
        return resultFor(args[0] as string, { outcome: "safe" });
      },
      readInstalledVersion: async () => "1.0.0",
      io: makeIo(),
    }).exitOverride();
    for (const command of program.commands) {
      command.exitOverride();
    }
    await program.parseAsync(argv(["verify", "lodash@2.0.0", "--candidate-dir", "/tmp/c"]));

    expect(seen).toEqual([{ skipCache: false, verbose: false, candidateDir: "/tmp/c" }]);
    expect(state.verifyExitCode).toBe(EXIT_SAFE);
  });

  it("fails when no package spec is given", async () => {
    const code = await main(argv(["verify"]));

    expect(code).not.toBe(0);
  });

  it("exits with the error code (not the breaking-change code) for a usage error", async () => {
    // Exit code 1 means "breaking changes detected" in CI; a malformed
    // invocation must not be mistaken for a successful analysis.
    expect(await main(argv(["verify"]))).toBe(EXIT_ERROR);
    expect(await main(argv(["verify", "--bogus-flag", "lodash@2.0.0"]))).toBe(EXIT_ERROR);
  });

  it("fails when a package spec is missing the @version part", async () => {
    const code = await main(argv(["verify", "some-pkg"]));

    expect(code).not.toBe(0);
  });

  it("parses multiple package@version specs and dispatches the multi-package run", async () => {
    const seenTargets: string[] = [];
    const io = makeIo();
    const state = { ...initialState(), verifyExitCode: 0 };
    const program = createProgram(state, {
      analyze: async (packageName: string) => {
        seenTargets.push(packageName);
        return resultFor(packageName, { outcome: "safe" });
      },
      readInstalledVersion: async () => "1.0.0",
      io,
    }).exitOverride();
    for (const command of program.commands) {
      command.exitOverride();
    }
    await program.parseAsync(argv(["verify", "lodash@2.0.0", "express@2.0.0"]));

    expect(seenTargets).toEqual(["lodash", "express"]);
    expect(io.text()).toMatch(/Summary/i);
    expect(state.verifyExitCode).toBe(EXIT_SAFE);
  });

  it("rejects a bare package name without @version at the CLI level", async () => {
    const program = createProgram().exitOverride();
    for (const command of program.commands) {
      command.exitOverride();
    }

    await expect(program.parseAsync(argv(["verify", "some-pkg"]))).rejects.toThrow();
  });
});

describe("runVerifyManyCommand — multi-package verification", () => {
  it("verifies every package and reports the summary with aggregated counts", async () => {
    const io = makeIo();
    const results = new Map<string, VerificationResult>([
      ["safe-pkg", resultFor("safe-pkg", { outcome: "safe" })],
      ["breaking-pkg", resultFor("breaking-pkg", { outcome: "unsafe", breakingChangeCount: 3 })],
      ["broken-pkg", resultFor("broken-pkg", { outcome: "error", message: "resolution failed" })],
    ]);

    const code = await runVerifyManyCommand(
      [
        { name: "safe-pkg", version: "2.0.0" },
        { name: "breaking-pkg", version: "2.0.0" },
        { name: "broken-pkg", version: "2.0.0" },
      ],
      {},
      {
        analyze: async (packageName: string) => {
          const result = results.get(packageName);
          if (result === undefined) {
            throw new Error(`unexpected package ${packageName}`);
          }
          return result;
        },
        readInstalledVersion: async () => "1.0.0",
        io,
      },
    );

    expect(code).toBe(EXIT_BREAKING);
    const output = io.text();
    expect(output).toContain("safe-pkg");
    expect(output).toContain("breaking-pkg");
    expect(output).toContain("broken-pkg");
    expect(output).toMatch(/3 packages checked/);
    expect(output).toMatch(/1 without API breakage/);
    expect(output).toMatch(/1 breaking/);
    expect(output).toMatch(/1 error/);
  });

  it("verifies packages sequentially, not in parallel", async () => {
    const events: string[] = [];
    await runVerifyManyCommand(
      [
        { name: "slow-pkg", version: "2.0.0" },
        { name: "fast-pkg", version: "2.0.0" },
      ],
      {},
      {
        analyze: async (packageName: string) => {
          events.push(`start:${packageName}`);
          await new Promise((resolve) => setTimeout(resolve, packageName === "slow-pkg" ? 20 : 0));
          events.push(`end:${packageName}`);
          return resultFor(packageName, { outcome: "safe" });
        },
        readInstalledVersion: async () => "1.0.0",
        io: makeIo(),
      },
    );

    expect(events).toEqual(["start:slow-pkg", "end:slow-pkg", "start:fast-pkg", "end:fast-pkg"]);
  });

  it("prints a progress line per package on stderr", async () => {
    const io = ioWithStderr();
    await runVerifyManyCommand(
      [
        { name: "first-pkg", version: "2.0.0" },
        { name: "second-pkg", version: "2.0.0" },
      ],
      {},
      depsWith(resultFor("any", { outcome: "safe" }), { io }),
    );

    expect(io.err()).toContain("[1/2] verifying first-pkg@2.0.0");
    expect(io.err()).toContain("[2/2] verifying second-pkg@2.0.0");
    // Progress goes to stderr only; stdout stays clean for reports.
    expect(io.out()).not.toContain("[1/2]");
  });

  it("emits the raw list of results in --json mode", async () => {
    const io = makeIo();
    await runVerifyManyCommand(
      [
        { name: "first-pkg", version: "2.0.0" },
        { name: "second-pkg", version: "2.0.0" },
      ],
      { json: true },
      {
        analyze: async (packageName: string) => resultFor(packageName, { outcome: "safe" }),
        readInstalledVersion: async () => "1.0.0",
        io,
      },
    );

    const parsed: unknown = JSON.parse(io.text());
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(2);
    expect(parsed).toMatchObject([{ packageName: "first-pkg" }, { packageName: "second-pkg" }]);
  });

  it("reports error results for packages whose installed version is unknown", async () => {
    const io = makeIo();
    const code = await runVerifyManyCommand(
      [{ name: "missing-pkg", version: "2.0.0" }],
      {},
      {
        readInstalledVersion: async (packageName: string) =>
          packageName === "known-pkg" ? "1.0.0" : undefined,
        analyze: async (packageName: string) => resultFor(packageName, { outcome: "safe" }),
        io,
      },
    );

    expect(code).toBe(EXIT_ERROR);
    expect(io.text()).toMatch(/could not determine the installed version of 'missing-pkg'/i);
  });
});

describe("exitCodeForResults", () => {
  it("returns 0 when every package is safe", () => {
    const results = [resultFor("a", { outcome: "safe" }), resultFor("b", { outcome: "safe" })];

    expect(exitCodeForResults(results)).toBe(EXIT_SAFE);
  });

  it("returns 1 when any package has breaking changes", () => {
    const results = [
      resultFor("a", { outcome: "safe" }),
      resultFor("b", { outcome: "unsafe", breakingChangeCount: 1 }),
    ];

    expect(exitCodeForResults(results)).toBe(EXIT_BREAKING);
  });

  it("returns 1 for breaking changes even when another package errored", () => {
    const results = [
      resultFor("a", { outcome: "unsafe", breakingChangeCount: 1 }),
      resultFor("b", { outcome: "error", message: "resolution failed" }),
    ];

    expect(exitCodeForResults(results)).toBe(EXIT_BREAKING);
  });

  it("returns 1 for breaking changes even when another package was inconclusive", () => {
    const results = [
      resultFor("a", {
        outcome: "inconclusive",
        reasons: [{ kind: "same-version", version: "1.0.0" }],
        message: "Cannot verify a",
      }),
      resultFor("b", { outcome: "unsafe", breakingChangeCount: 1 }),
    ];

    expect(exitCodeForResults(results)).toBe(EXIT_BREAKING);
  });

  it("returns 2 when only errors occurred", () => {
    const results = [resultFor("a", { outcome: "error", message: "resolution failed" })];

    expect(exitCodeForResults(results)).toBe(EXIT_ERROR);
  });

  it("returns 2 when a package could not be verified at all", () => {
    const results = [
      resultFor("a", { outcome: "safe" }),
      resultFor("b", {
        outcome: "inconclusive",
        reasons: [{ kind: "empty-surface", side: "installed" }],
        message: "Cannot verify b",
      }),
    ];

    expect(exitCodeForResults(results)).toBe(EXIT_INCONCLUSIVE);
  });
});

describe("CLI wiring — end-to-end verify against a local package", () => {
  it("runs the real pipeline and exits 2 when target equals the installed version", async () => {
    const root = mkdtempSync(join(tmpdir(), "flama-e2e-"));
    tempDirs.push(root);
    process.env["FLAMA_CACHE_DIR"] = join(root, "cache");
    const previousCwd = process.cwd();
    // The command resolves node_modules and package.json from process.cwd().
    process.chdir(root);
    try {
      // Install the v1 fixture into a temp node_modules as 'fixture-upgrade'@1.0.0.
      const fixturesDir = fileURLToPath(
        new URL("../../tests/fixtures/fixture-upgrade-v1", import.meta.url),
      );
      const pkgDir = join(root, "node_modules", "fixture-upgrade");
      mkdirSync(pkgDir, { recursive: true });
      for (const file of ["package.json", "index.js", "index.d.ts"]) {
        symlinkSync(join(fixturesDir, file), join(pkgDir, file));
      }

      const chunks: string[] = [];
      const originalWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = (chunk: unknown) => {
        chunks.push(String(chunk));
        return true;
      };
      let code: number;
      try {
        code = await main(argv(["verify", "fixture-upgrade@1.0.0"]));
      } finally {
        process.stdout.write = originalWrite;
      }

      // Comparing a package with itself proves nothing, so the run must be
      // inconclusive — never a false "safe".
      expect(code).toBe(EXIT_INCONCLUSIVE);
      expect(chunks.join("")).toMatch(/could not verify/i);
      expect(chunks.join("")).toMatch(/both sides are version/i);
    } finally {
      process.chdir(previousCwd);
      delete process.env["FLAMA_CACHE_DIR"];
    }
  });

  it("verifies multiple packages in one invocation and prints the summary", async () => {
    const root = mkdtempSync(join(tmpdir(), "flama-e2e-multi-"));
    tempDirs.push(root);
    process.env["FLAMA_CACHE_DIR"] = join(root, "cache");
    const previousCwd = process.cwd();
    process.chdir(root);
    try {
      // Install two fixtures into a temp node_modules: 'fixture-upgrade'@1.0.0
      // and 'fixture-jsdoc'@0.4.0, both verified against their installed version.
      const upgradeDir = fileURLToPath(
        new URL("../../tests/fixtures/fixture-upgrade-v1", import.meta.url),
      );
      const jsdocDir = fileURLToPath(
        new URL("../../tests/fixtures/fixture-jsdoc", import.meta.url),
      );
      for (const [name, fixtureDir, files] of [
        ["fixture-upgrade", upgradeDir, ["package.json", "index.js", "index.d.ts"]],
        ["fixture-jsdoc", jsdocDir, ["package.json", "index.js"]],
      ] as const) {
        const pkgDir = join(root, "node_modules", name);
        mkdirSync(pkgDir, { recursive: true });
        for (const file of files) {
          symlinkSync(join(fixtureDir, file), join(pkgDir, file));
        }
      }

      const chunks: string[] = [];
      const originalWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = (chunk: unknown) => {
        chunks.push(String(chunk));
        return true;
      };
      let code: number;
      try {
        code = await main(argv(["verify", "fixture-upgrade@1.0.0", "fixture-jsdoc@0.4.0"]));
      } finally {
        process.stdout.write = originalWrite;
      }

      const output = chunks.join("");
      // Both targets equal the installed versions, so both are inconclusive
      // (a same-version comparison proves nothing) and the run exits 2.
      expect(code).toBe(EXIT_INCONCLUSIVE);
      expect(output).toMatch(/fixture-upgrade/);
      expect(output).toMatch(/fixture-jsdoc/);
      expect(output).toMatch(/2 packages checked/);
      expect(output).toMatch(/2 inconclusive/);
    } finally {
      process.chdir(previousCwd);
      delete process.env["FLAMA_CACHE_DIR"];
    }
  });
});

/**
 * The `verify` command against a package that ships types only.
 *
 * `verify` compares the two versions' public surfaces; it does not compile the
 * app, and that is deliberate: its exit code answers "may this upgrade be
 * applied without looking?", and a declaration that is gone is the strongest
 * answer available without a compiler. So:
 *
 * - a declaration removed from a type-only package is breaking → exit 1;
 * - a declaration that could not be read is not breaking, and is not a pass
 *   either → exit 2.
 *
 * These run the real extraction and comparison against fixture packages on disk;
 * only the cache database is swapped for an in-memory one, and the package
 * directories are the fixtures rather than a download.
 */
describe("verify — a package that ships types only", () => {
  const FIXTURES = fileURLToPath(new URL("../../tests/fixtures", import.meta.url));
  const TYPES_V1 = join(FIXTURES, "type-only-v1");
  const TYPES_V2 = join(FIXTURES, "type-only-v2");

  /** A database for one test, closed by the shared `afterEach`. */
  let db: Database;
  beforeEach(() => {
    db = openDatabase(":memory:");
  });
  afterEach(() => {
    db.close();
  });

  /** Runs `verify` for `orders-types` with both sides read from fixture dirs. */
  function verifyFixtures(current: string, target: string) {
    const io = makeIo();
    const analyze: typeof verifyUpgrade = (packageName, from, to, options) =>
      verifyUpgrade(packageName, from, to, {
        ...options,
        db,
        packageDirs: { current, target },
      });
    const run = () =>
      runVerifyCommand(
        "orders-types",
        "2.0.0",
        {},
        {
          analyze,
          readInstalledVersion: async () => "1.0.0",
          io,
        },
      );
    return { run, output: () => io.text() };
  }

  it("exits 1 when the upgrade removes a declaration the app declares", async () => {
    // v1 declares OrderStatus, Order.total and OrderLine; v2 drops OrderStatus
    // and Order.total. Both versions ship declarations only, so nothing here is
    // runtime code to worry about — the surface is the whole package.
    const { run, output } = verifyFixtures(TYPES_V1, TYPES_V2);

    expect(await run()).toBe(EXIT_BREAKING);
    expect(output()).toContain("orders-types");
    expect(output()).toMatch(/OrderStatus/);
  });

  it("exits 2 when the installed declarations cannot be read", async () => {
    const unreadable = mkdtempSync(join(tmpdir(), "verify-unreadable-"));
    tempDirs.push(unreadable);
    mkdirSync(join(unreadable, "node_modules", "orders-types"), { recursive: true });
    cpSync(TYPES_V1, join(unreadable, "node_modules", "orders-types"), { recursive: true });
    // The entry file the manifest points at cannot be opened at all.
    const locked = join(unreadable, "node_modules", "orders-types", "index.d.ts");
    writeFileSync(locked, "export interface Order { readonly id: string }\n");
    chmodSync(locked, 0o000);

    const { run, output } = verifyFixtures(
      join(unreadable, "node_modules", "orders-types"),
      TYPES_V2,
    );

    // A surface that could not be read proves nothing: it is neither "breaking"
    // nor a pass, and the run has to name the file it could not open.
    const code = await run();
    chmodSync(locked, 0o644);
    expect(code).toBe(EXIT_INCONCLUSIVE);
    expect(output()).toMatch(/EACCES/);
    expect(output()).toMatch(/index\.d\.ts/);
  });

  it("exits 2 when the candidate declares more than it can show", async () => {
    // A candidate whose entry pulls in a declaration file that was never shipped:
    // part of the API is unknown, so the comparison cannot be a verdict.
    const candidate = mkdtempSync(join(tmpdir(), "verify-candidate-"));
    tempDirs.push(candidate);
    const dir = join(candidate, "orders-types");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      `${JSON.stringify({ name: "orders-types", version: "2.0.0", types: "./index.d.ts" })}\n`,
    );
    writeFileSync(join(dir, "index.d.ts"), '/// <reference path="./missing.d.ts" />\n');

    const { run, output } = verifyFixtures(TYPES_V1, dir);

    // The candidate declares a reference to a file that was never shipped, so
    // what it exports is unknown. Its v1 counterparts are therefore not
    // "removed" — the run has to admit it cannot tell.
    expect(await run()).toBe(EXIT_INCONCLUSIVE);
    expect(output()).not.toMatch(/breaking change/i);
  });

  it("exits 0 when a type-only upgrade only adds declarations", async () => {
    // Same package, more declarations: nothing the app could have been using was
    // taken away, so the run passes rather than complaining.
    const added = mkdtempSync(join(tmpdir(), "verify-added-"));
    tempDirs.push(added);
    cpSync(TYPES_V1, join(added, "orders-types"), { recursive: true });
    writeFileSync(
      join(added, "orders-types", "index.d.ts"),
      `${readFileSync(join(TYPES_V1, "index.d.ts"), "utf8")}\n` +
        "export type OrderNote = 'paid' | 'refunded';\n",
    );
    writeFileSync(
      join(added, "orders-types", "package.json"),
      `${JSON.stringify({ name: "orders-types", version: "2.0.0", types: "./index.d.ts" })}\n`,
    );

    const { run, output } = verifyFixtures(TYPES_V1, join(added, "orders-types"));

    expect(await run()).toBe(EXIT_SAFE);
    // The added declaration is reported as an addition, and nothing is broken.
    expect(output()).toMatch(/no API breakage/i);
  });
});
