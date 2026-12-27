import { readFileSync } from "node:fs";

import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";

import { EXIT_CODE_ERROR, commandExitCode, createProgram, initialState, main } from "./cli.js";
import { COMMAND_NAME, readPackageVersion } from "./version.js";

const { version: packageVersion } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

/** Builds a process argv array for {@link main}. */
const argv = (args: string[]): string[] => [process.argv[0] ?? "node", "flama", ...args];

function captureOutput(): string[] {
  const chunks: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  });
  return chunks;
}

describe("cli module exports", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("exports the program factory and the entry point", () => {
    expect(typeof createProgram).toBe("function");
    expect(typeof main).toBe("function");
  });

  it("builds a Commander program named after the package with the package version", () => {
    const program = createProgram();

    expect(program).toBeInstanceOf(Command);
    expect(program.name()).toBe(COMMAND_NAME);
    expect(program.version()).toBe(packageVersion);
    expect(program.description()).toMatch(/dependency upgrade/i);
  });

  it("exposes a --version flag that prints the package version", async () => {
    const output = captureOutput();

    const exitCode = await main([process.argv[0] ?? "node", "flama", "--version"]);

    expect(exitCode).toBe(0);
    expect(output.join("")).toContain(packageVersion);
  });

  it("prints help when invoked without arguments", async () => {
    const output = captureOutput();

    const exitCode = await main([process.argv[0] ?? "node", "flama"]);

    expect(exitCode).toBe(0);
    expect(output.join("")).toContain("Usage: " + COMMAND_NAME);
  });

  it("prints help and exits cleanly when --help is passed", async () => {
    const output = captureOutput();

    const exitCode = await main([process.argv[0] ?? "node", "flama", "--help"]);

    expect(exitCode).toBe(0);
    expect(output.join("")).toContain("Usage: " + COMMAND_NAME);
  });

  it("returns a non-zero exit code for an unknown option", async () => {
    captureOutput();

    const exitCode = await main([process.argv[0] ?? "node", "flama", "--definitely-not-a-flag"]);

    expect(exitCode).not.toBe(0);
  });

  it("exits 2 (not 1) for a usage error, so 1 stays reserved for breaking changes", async () => {
    captureOutput();

    const exitCode = await main([process.argv[0] ?? "node", "flama", "--definitely-not-a-flag"]);

    expect(exitCode).toBe(EXIT_CODE_ERROR);
  });

  it("exits 2 when a package spec is malformed", async () => {
    captureOutput();

    const exitCode = await main(argv(["verify", "not-a-spec"]));

    expect(exitCode).toBe(EXIT_CODE_ERROR);
  });

  it("documents the exit codes in the verify help text", async () => {
    const output = captureOutput();

    const exitCode = await main(argv(["verify", "--help"]));

    expect(exitCode).toBe(0);
    const help = output.join("");
    expect(help).toContain("0  upgrade is safe");
    expect(help).toContain("1  breaking changes detected");
    expect(help).toContain("2  verification could not complete");
  });

  it("lists the check command in the top-level help", async () => {
    const output = captureOutput();

    const exitCode = await main(argv(["--help"]));

    expect(exitCode).toBe(0);
    expect(output.join("")).toContain("check");
  });

  it("exits 2 when check is called without --base", async () => {
    captureOutput();

    const exitCode = await main(argv(["check"]));

    expect(exitCode).toBe(EXIT_CODE_ERROR);
  });

  it("requires a value for --base", async () => {
    captureOutput();

    const exitCode = await main(argv(["check", "--base"]));

    expect(exitCode).toBe(EXIT_CODE_ERROR);
  });

  it("documents the check exit codes and gives two examples in the help", async () => {
    const output = captureOutput();

    const exitCode = await main(argv(["check", "--help"]));

    expect(exitCode).toBe(0);
    const help = output.join("");
    expect(help).toContain("0  merge");
    expect(help).toContain("1  breaking");
    expect(help).toContain("2  inconclusive");
    expect(help).toContain("3  review");
    expect(help).toContain("--base origin/main");
    expect(help).toContain("--json");
    expect(help.match(/flama check /g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  });

  it("lists the init command in the top-level help", async () => {
    const output = captureOutput();

    const exitCode = await main(argv(["--help"]));

    expect(exitCode).toBe(0);
    expect(output.join("")).toContain("init");
  });

  it("documents the init flags without running the command", async () => {
    // Deliberately `init --help` and not `init`: running it in this repository
    // would write a workflow into the real tree.
    const output = captureOutput();

    const exitCode = await main(argv(["init", "--help"]));

    expect(exitCode).toBe(0);
    const help = output.join("");
    expect(help).toContain("--dry-run");
    expect(help).toContain("--force");
    expect(help).toContain("--base <branch>");
    expect(help).toContain("--version <version>");
  });

  it("starts from a state that has not run any command", () => {
    expect(initialState()).toEqual({
      command: null,
      verifyExitCode: 0,
      checkExitCode: 0,
      initExitCode: 0,
      auditExitCode: 0,
    });
  });

  it("keeps the check exit code separate from the verify exit code", async () => {
    const state = {
      ...initialState(),
      command: "check",
      verifyExitCode: 1,
      checkExitCode: 2,
      initExitCode: 0,
    };

    expect(commandExitCode(state)).toBe(2);
    // The state records which command ran, so verify reads its own code.
    expect(commandExitCode({ ...state, command: "verify" })).toBe(1);
    // And init reads its own, so a failed setup is not a clean run.
    expect(commandExitCode({ ...state, command: "init", checkExitCode: 2, initExitCode: 2 })).toBe(
      2,
    );
    expect(commandExitCode({ ...state, command: "init", checkExitCode: 2, initExitCode: 0 })).toBe(
      0,
    );
    // A command with no exit code of its own ends with 0.
    expect(commandExitCode({ ...state, command: "cache" })).toBe(0);
    // Nothing ran at all.
    expect(commandExitCode(initialState())).toBe(0);
  });

  it("ignores argv positions when choosing the exit code", async () => {
    // A root-level option that takes a value would shift the subcommand to
    // another index; the code must follow the command that actually ran.
    const state = { ...initialState(), command: "check", checkExitCode: 3 };

    expect(commandExitCode(state)).toBe(3);
    expect(commandExitCode({ ...state, command: "verify", checkExitCode: 3 })).toBe(0);
  });
});

describe("version helper", () => {
  it("reads the version from package.json", () => {
    expect(readPackageVersion()).toBe(packageVersion);
    expect(readPackageVersion()).toMatch(/^\d+\.\d+\.\d+/);
  });
});
