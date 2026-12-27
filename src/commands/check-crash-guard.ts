/**
 * The safety net that makes a `check` run end with a report even when it does
 * not end on its own.
 *
 * A run can be cut short from outside: a job cancelled at its time limit sends
 * `SIGTERM`, and a run that fills the machine's memory is killed or throws. In
 * every one of those cases the caller is owed the answers the finished checks
 * earned, which is why the run writes them down as it goes
 * (`core/check-journal.ts`) and installs this guard to read them back out
 * before the process goes.
 *
 * The guard writes with synchronous file descriptors: by the time a signal or
 * an uncaught exception arrives, buffered output would be lost with it. It
 * reports once — a run that is dying twice is still one run — and hands back to
 * the process afterwards, exiting with the code of a run that did not finish.
 */

import { writeSync } from "node:fs";

import { EXIT_INCONCLUSIVE } from "./exit-codes.js";

/** What the guard needs to do: hand the run's dying words to the caller. */
export type ReportPartial = (reason: string) => void;

/** The guard, with the way back off it. */
export interface CrashGuard {
  /** Removes every handler the guard installed. */
  restore(): void;
}

/**
 * Installs the handlers that report a run cut short.
 *
 * @param reportPartial Called once, synchronously, with why the run is ending.
 * @param exit Leaves the process; `process.exit` unless a test replaces it.
 * @returns The guard, which the caller restores when the run ends normally.
 */
export function installCheckCrashGuard(
  reportPartial: ReportPartial,
  exit: (code: number) => void = (code) => {
    process.exit(code);
  },
): CrashGuard {
  let reported = false;

  const handle = (reason: string): void => {
    if (reported) return;
    reported = true;
    try {
      reportPartial(reason);
    } catch {
      // A report that cannot be written is no reason to die twice on the way out.
    }
    exit(EXIT_INCONCLUSIVE);
  };

  const handlers: Array<[string | symbol, (...args: never[]) => void]> = [
    ["SIGTERM", () => handle("the run was terminated with SIGTERM before it finished")],
    ["SIGINT", () => handle("the run was interrupted with SIGINT before it finished")],
    [
      "uncaughtException",
      (...args: never[]) =>
        handle(`the run died on an unexpected error: ${describe(args[0])}`),
    ],
    [
      "unhandledRejection",
      (...args: never[]) =>
        handle(`the run died on an unexpected rejection: ${describe(args[0])}`),
    ],
  ];
  for (const [event, handler] of handlers) {
    process.on(event as Parameters<typeof process.on>[0], handler as (...args: unknown[]) => void);
  }

  return {
    restore(): void {
      for (const [event, handler] of handlers) {
        process.off(event as Parameters<typeof process.off>[0], handler as (...args: unknown[]) => void);
      }
    },
  };
}

/** Writes the report to the process's own streams, unbuffered. */
export function writeOut(text: string): void {
  writeSync(1, text);
}

/** Writes a note to the process's stderr, unbuffered. */
export function writeErr(text: string): void {
  writeSync(2, text);
}

/** The words for whatever a handler was given. */
function describe(value: unknown): string {
  if (value instanceof Error) return value.message;
  return String(value);
}