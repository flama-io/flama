/**
 * Tests for the safety net a `check` run installs.
 *
 * Five of sixty field runs ended with no report at all, because the process was
 * gone before it could print one. These tests drive the net directly: a signal, an
 * uncaught error and an unhandled rejection each have to produce exactly one
 * report with a reason and the exit code of a run that did not finish.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { installCheckCrashGuard, type CrashGuard } from "./check-crash-guard.js";
import { EXIT_INCONCLUSIVE } from "./exit-codes.js";

let guard: CrashGuard | undefined;
let exitCode: number | undefined;

afterEach(() => {
  guard?.restore();
  guard = undefined;
  exitCode = undefined;
  vi.restoreAllMocks();
});

/** Installs a guard that records what it was told instead of leaving. */
function install(report: (reason: string) => void = vi.fn()): { guard: CrashGuard; exits: () => number | undefined } {
  guard = installCheckCrashGuard(report, (code) => {
    exitCode = code;
  });
  return { guard, exits: () => exitCode };
}

describe("a run cut short from outside", () => {
  it.each([
    ["SIGTERM", "terminated"],
    ["SIGINT", "interrupted"],
  ] as const)("reports and leaves on %s", (signal, word) => {
    const report = vi.fn();
    install(report);

    process.emit(signal);

    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0]?.[0]).toContain(word);
    expect(exitCode).toBe(EXIT_INCONCLUSIVE);
  });

  it("reports once, because a run that is dying twice is still one run", () => {
    const report = vi.fn();
    install(report);

    process.emit("SIGTERM");
    process.emit("SIGTERM");
    process.emit("SIGINT");

    expect(report).toHaveBeenCalledTimes(1);
  });
});

describe("a run that dies on an error", () => {
  it("names the error that ended it", () => {
    const report = vi.fn();
    install(report);

    process.emit("uncaughtException", new Error("the package manager exploded"));

    expect(report.mock.calls[0]?.[0]).toContain("the package manager exploded");
    expect(exitCode).toBe(EXIT_INCONCLUSIVE);
  });

  it("covers a rejection nobody handled", () => {
    const report = vi.fn();
    install(report);

    process.emit("unhandledRejection", new Error("the lockfile vanished"));

    expect(report.mock.calls[0]?.[0]).toContain("the lockfile vanished");
    expect(exitCode).toBe(EXIT_INCONCLUSIVE);
  });

  it("survives a handler that cannot write its report", () => {
    install(() => {
      throw new Error("stdout is closed");
    });

    expect(() => {
      process.emit("SIGTERM");
    }).not.toThrow();
    expect(exitCode).toBe(EXIT_INCONCLUSIVE);
  });
});

describe("a run that finishes", () => {
  it("takes the net down with it", () => {
    const report = vi.fn();
    const { guard: installed } = install(report);

    installed.restore();
    process.emit("SIGTERM");

    expect(report).not.toHaveBeenCalled();
    expect(exitCode).toBeUndefined();
  });
});