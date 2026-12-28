/**
 * Tests for the safety net a `check` run installs.
 *
 * Five of sixty field runs ended with no report at all, because the process was
 * gone before it could print one. These tests drive the net directly: a signal, an
 * uncaught error and an unhandled rejection each have to produce exactly one
 * report with a reason and the exit code of a run that did not finish.
 */

import { writeSync } from "node:fs";

import { afterEach, describe, expect, it, vi, type Mock } from "vitest";

import {
  installCheckCrashGuard,
  EAGAIN_PAUSE_MS,
  writeAllSync,
  WRITE_STALL_MS,
  type CrashGuard,
  type WriteClock,
} from "./check-crash-guard.js";
import { EXIT_INCONCLUSIVE } from "./exit-codes.js";

/**
 * The guard writes with `writeSync`, and what a pipe does with a big report is
 * the whole reason the guard loops. These tests stand in for the pipe: one that
 * takes a few bytes at a time, one that is full, one whose reader has gone.
 */
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, writeSync: vi.fn(actual.writeSync) };
});

/** One write to a descriptor, as `writeAllSync` makes them. */
type WriteToDescriptor = (fd: number, buffer: Uint8Array, offset: number, length: number) => number;

const writeSyncMock = vi.mocked(writeSync) as unknown as Mock<WriteToDescriptor>;

/** An error a syscall reports, with the `code` Node puts on it. */
function syscallError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

/**
 * A clock that moves only when told to.
 *
 * The write loop waits on the wall clock, and a test that proves the waiting must
 * not spend ten real seconds doing it. It also records how long the loop asked to
 * be blocked, which is the other half of the claim: that it waits at all.
 */
function fakeClock(start = 0): WriteClock & { at(time: number): void; slept(): number[] } {
  let now = start;
  const sleeps: number[] = [];
  return {
    now: () => now,
    sleep: (ms) => {
      sleeps.push(ms);
      now += ms;
    },
    at: (time) => {
      now = time;
    },
    slept: () => sleeps,
  };
}

/** A write that hands back `size` bytes at a time and remembers what got out. */
function writesInPieces(size: number, written: string[]): WriteToDescriptor {
  return (_fd, buffer, offset, length) => {
    const piece = buffer.subarray(offset, offset + Math.min(size, length));
    written.push(Buffer.from(piece).toString("utf8"));
    return piece.length;
  };
}

let guard: CrashGuard | undefined;
let exitCode: number | undefined;

afterEach(() => {
  guard?.restore();
  guard = undefined;
  exitCode = undefined;
  writeSyncMock.mockClear();
  vi.restoreAllMocks();
});

/** Installs a guard that records what it was told instead of leaving. */
function install(report: (reason: string) => void = vi.fn()): {
  guard: CrashGuard;
  exits: () => number | undefined;
} {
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

describe("writing the report out", () => {
  it("keeps writing when the pipe takes the report in pieces", () => {
    const written: string[] = [];
    writeSyncMock.mockImplementation(writesInPieces(3, written));
    const report = `{"reasons":["a report far too big for one write"]}\n`;

    writeAllSync(1, report);

    // The point of the loop: every byte arrives, in order, and nothing is lost
    // between the pieces.
    expect(written.join("")).toBe(report);
    expect(written.length).toBeGreaterThan(1);
    expect(writeSyncMock.mock.calls.length).toBe(written.length);
    // Each write continues where the one before it stopped.
    const offsets = writeSyncMock.mock.calls.map((call) => call[2]);
    for (const [index, offset] of offsets.entries()) {
      expect(offset).toBe(index * 3);
    }
  });

  it("writes a report that fits in one go with a single write", () => {
    const written: string[] = [];
    writeSyncMock.mockImplementation(writesInPieces(1024, written));

    writeAllSync(1, "one short line\n");

    expect(written).toEqual(["one short line\n"]);
    expect(writeSyncMock).toHaveBeenCalledTimes(1);
  });

  it("keeps going when the pipe fills and then drains", () => {
    const written: string[] = [];
    const clock = fakeClock();
    writeSyncMock
      .mockImplementationOnce((_fd, buffer, offset) => {
        written.push(Buffer.from(buffer.subarray(offset, offset + 4)).toString("utf8"));
        return 4;
      })
      .mockImplementationOnce(() => {
        throw syscallError("EAGAIN");
      })
      .mockImplementation(writesInPieces(3, written));

    writeAllSync(1, "0123456789abcde", clock);

    expect(written.join("")).toBe("0123456789abcde");
    expect(writeSyncMock).toHaveBeenCalledTimes(6);
    // The loop waits between tries rather than spinning: a pipe drains at its
    // reader's pace, and a reader that has not started yet still gets the report.
    expect(clock.slept()).toEqual([EAGAIN_PAUSE_MS]);
  });

  it("waits out a reader that has not started yet", () => {
    // The shape that loses a report when the loop gives up too early: 60 packages
    // of report go out, the pipe fills at 64 KiB, and the reader starts later.
    const written: string[] = [];
    const clock = fakeClock();
    writeSyncMock.mockImplementation((fd, buffer, offset, length) => {
      if (clock.now() < 2_000) throw syscallError("EAGAIN");
      return writesInPieces(16 * 1024, written)(fd, buffer, offset, length);
    });

    writeAllSync(1, "x".repeat(200 * 1024), clock);

    expect(written.join("")).toHaveLength(200 * 1024);
  });

  it("gives up on a pipe that never drains instead of spinning", () => {
    const clock = fakeClock();
    writeSyncMock.mockImplementation(() => {
      throw syscallError("EAGAIN");
    });

    expect(() => writeAllSync(1, "a report nobody is reading\n", clock)).not.toThrow();
    // Bounded by time without progress rather than by tries: a thousand tries are
    // over in a moment, while a reader may simply be slow to start.
    expect(writeSyncMock.mock.calls.length).toBeGreaterThan(1);
    expect(clock.now()).toBeLessThanOrEqual(WRITE_STALL_MS + EAGAIN_PAUSE_MS);
  });

  it("starts the giving-up clock again after every byte that arrives", () => {
    const written: string[] = [];
    const clock = fakeClock();
    let tries = 0;
    writeSyncMock.mockImplementation((fd, buffer, offset, length) => {
      tries += 1;
      // A reader that never takes two bytes in a row: slow, but very much alive.
      if (tries % 2 === 0) throw syscallError("EAGAIN");
      return writesInPieces(4, written)(fd, buffer, offset, length);
    });

    // The limit is passed with the small value here so the test does not need ten
    // seconds of waiting; what matters is that progress starts the clock again.
    expect(() => writeAllSync(1, "y".repeat(400), clock, 100)).not.toThrow();
    expect(written.join("")).toBe("y".repeat(400));
    // Past the limit on the wall clock and still going, because every write was
    // progress: only a pipe that takes nothing is given up on.
    expect(clock.now()).toBeGreaterThan(100);
  });

  it("keeps what got out when the reader is gone halfway", () => {
    const written: string[] = [];
    writeSyncMock
      .mockImplementationOnce((_fd, buffer, offset) => {
        written.push(Buffer.from(buffer.subarray(offset, offset + 5)).toString("utf8"));
        return 5;
      })
      .mockImplementation(() => {
        throw syscallError("EPIPE");
      });

    expect(() => writeAllSync(1, "0123456789abcdefghij")).not.toThrow();
    // A dying process has nowhere left to put the rest: it writes what it can
    // and leaves, rather than dying a second time on the way out.
    expect(written.join("")).toBe("01234");
  });
});
