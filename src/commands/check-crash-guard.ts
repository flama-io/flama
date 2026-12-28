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
 *
 * A synchronous write is not necessarily a whole write. When stdout is a pipe —
 * the normal case in CI, where another process reads the run's report — the
 * descriptor is non-blocking and `writeSync` writes only what fits. A report
 * big enough to need more than one write therefore arrives cut in half, and half
 * a JSON report is worse than none: it parses as nothing at all. So every write
 * here loops until all of it is out, and waits between the tries when the pipe is
 * full: a reader that is slow to start — a pipeline stage that sleeps before it
 * reads — has to be waited for rather than spun past. No event loop is running
 * while this writes, so the waiting blocks the thread instead of yielding.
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
      (...args: never[]) => handle(`the run died on an unexpected error: ${describe(args[0])}`),
    ],
    [
      "unhandledRejection",
      (...args: never[]) => handle(`the run died on an unexpected rejection: ${describe(args[0])}`),
    ],
  ];
  for (const [event, handler] of handlers) {
    process.on(event as Parameters<typeof process.on>[0], handler as (...args: unknown[]) => void);
  }

  return {
    restore(): void {
      for (const [event, handler] of handlers) {
        process.off(
          event as Parameters<typeof process.off>[0],
          handler as (...args: unknown[]) => void,
        );
      }
    },
  };
}

/** How long a full pipe is given to drain before the write is tried again. */
export const EAGAIN_PAUSE_MS = 5;

/**
 * How long a write gives up when the pipe has taken nothing.
 *
 * The clock starts again after every byte that arrives, so a slow reader is only
 * given up on when it stops altogether: a reader that trickles a little every
 * second gets the whole report, and a reader that is gone gets a bounded wait
 * rather than a run that hangs.
 */
export const WRITE_STALL_MS = 10_000;

/** One cell to block on, so waiting needs neither the event loop nor a timer. */
const STALL_CELL = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

/**
 * How the write loop tells time and waits.
 *
 * Injected so a test can prove the waiting without spending ten seconds on it.
 */
export interface WriteClock {
  /** Milliseconds since the epoch. */
  now(): number;
  /** Blocks the thread for `ms`, leaving the event loop out of it. */
  sleep(ms: number): void;
}

/** The real clock: the system time, and a blocked thread. */
export const BLOCKING_CLOCK: WriteClock = {
  now: () => Date.now(),
  sleep: (ms) => {
    // `Atomics.wait` is the only way to sleep without an event loop, and the guard
    // runs when there is no loop left to run: the process is being torn down, or a
    // handler is executing on its way out.
    Atomics.wait(STALL_CELL, 0, 0, ms);
  },
};

/**
 * Writes all of `text` to a file descriptor, unbuffered.
 *
 * `writeSync` writes part of the buffer and reports how much when the descriptor
 * cannot take the rest at once, so this keeps writing from where it stopped.
 * `EAGAIN` means the pipe is full and its reader has not caught up; it will, unless
 * the reader is gone, which is why the retrying is bounded by time rather than by
 * tries: a pipe drains at its reader's pace, and a thousand tries are over in a
 * moment however slow the reader is. Any other error — a closed pipe, a bad
 * descriptor — ends the write: there is nowhere left to put the rest of the report.
 *
 * @param clock How the loop waits between tries; the blocking real clock by default.
 * @param stallMs How long no progress at all is tolerated; the default above.
 */
export function writeAllSync(
  fd: number,
  text: string,
  clock: WriteClock = BLOCKING_CLOCK,
  stallMs: number = WRITE_STALL_MS,
): void {
  const bytes = Buffer.from(text, "utf8");
  let written = 0;
  let lastProgress = clock.now();
  while (written < bytes.length) {
    try {
      const count = writeSync(fd, bytes, written, bytes.length - written);
      if (count <= 0) break;
      written += count;
      lastProgress = clock.now();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") break;
      if (clock.now() - lastProgress >= stallMs) break;
      clock.sleep(EAGAIN_PAUSE_MS);
    }
  }
}

/** Writes the report to the process's own streams, unbuffered. */
export function writeOut(text: string): void {
  writeAllSync(1, text);
}

/**
 * Writes a note to the process's stderr, unbuffered.
 *
 * The same bounded loop as {@link writeOut}: a stderr that is a full pipe — a job
 * whose log reader is behind — would otherwise throw here, in a run that is already
 * dying, and the report that comes after it never happens.
 */
export function writeErr(text: string): void {
  writeAllSync(2, text);
}

/** The words for whatever a handler was given. */
function describe(value: unknown): string {
  if (value instanceof Error) return value.message;
  return String(value);
}
