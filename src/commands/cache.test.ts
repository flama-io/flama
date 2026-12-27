/**
 * Tests for the `cache` command family: status, list, and clear.
 *
 * The database and I/O are injected so the tests exercise command logic
 * only; the real on-disk database is covered by `storage/cache.test.ts`
 * and the end-to-end CLI tests in `cli.test.ts`.
 */

import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { formatBytes, registerCacheCommand } from "./cache.js";
import { createProgram, main } from "../cli.js";
import { setCachedSurface, setCachedVerification } from "../storage/cache.js";
import {
  closeDatabase,
  openDatabase,
  resolveDatabasePath,
  type Database,
} from "../storage/database.js";
import { Command } from "commander";

let tmpDir: string;
let db: Database | null = null;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "flama-cache-cmd-"));
});

afterEach(() => {
  db?.close();
  db = null;
  closeDatabase();
  rmSync(tmpDir, { recursive: true, force: true });
});

function tempDatabase(): Database {
  db = openDatabase(join(tmpDir, "flama.db"));
  return db;
}

function makeIo() {
  const lines: string[] = [];
  const warnings: string[] = [];
  return {
    lines,
    warnings,
    log: (message = "") => lines.push(message),
    warn: (message = "") => warnings.push(message),
  };
}

function bareProgram(): Command {
  return new Command().name("flama");
}

describe("formatBytes", () => {
  it("formats bytes below a kibibyte", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
  });

  it("formats kibibytes, mebibytes and gibibytes with one decimal", () => {
    expect(formatBytes(1024)).toBe("1.0 KB");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MB");
    expect(formatBytes(3 * 1024 * 1024 * 1024)).toBe("3.0 GB");
  });
});

describe("cache status", () => {
  it("reports zeroed stats for a fresh cache", async () => {
    const io = makeIo();
    const program = bareProgram();
    registerCacheCommand(program, {
      openDatabase: () => ({ db: tempDatabase(), path: join(tmpDir, "flama.db") }),
      log: io.log,
      warn: io.warn,
    });

    await program.parseAsync(["cache", "status"], { from: "user" });

    const output = io.lines.join("\n");
    expect(output).toContain("Database size:");
    expect(output).toContain("Cached packages:      0");
    expect(output).toContain("Cached verifications: 0");
    expect(output).toContain("Last verification:    never");
  });

  it("counts cached packages, verifications and the last verification date", async () => {
    const store = tempDatabase();
    setCachedSurface(
      store,
      "left-pad",
      "1.0.0",
      { exports: { functions: [] } },
      "2026-01-01T00:00:00.000Z",
    );
    setCachedSurface(
      store,
      "chalk",
      "5.0.0",
      { exports: { classes: [] } },
      "2026-01-02T00:00:00.000Z",
    );
    setCachedVerification(
      store,
      "left-pad",
      "1.0.0",
      "2.0.0",
      { safe: true, breakingChanges: [] },
      "2026-01-03T00:00:00.000Z",
    );
    const dbPath = join(tmpDir, "flama.db");
    const io = makeIo();
    const program = bareProgram();
    registerCacheCommand(program, {
      openDatabase: () => ({ db: store, path: dbPath }),
      log: io.log,
      warn: io.warn,
    });

    await program.parseAsync(["cache", "status"], { from: "user" });

    const output = io.lines.join("\n");
    expect(output).toContain("Cached packages:      2");
    expect(output).toContain("Cached verifications: 1");
    expect(output).toContain("Last verification:    2026-01-03T00:00:00.000Z");
    // The size must match the actual file, not a stale guess.
    expect(output).toContain(formatBytes(statSync(dbPath).size));
  });
});

describe("cache list", () => {
  it("prints a hint when nothing is cached", async () => {
    const io = makeIo();
    const program = bareProgram();
    registerCacheCommand(program, {
      openDatabase: () => ({ db: tempDatabase(), path: join(tmpDir, "flama.db") }),
      log: io.log,
      warn: io.warn,
    });

    await program.parseAsync(["cache", "list"], { from: "user" });

    expect(io.lines.join("\n")).toContain("No cached packages.");
  });

  it("shows every cached package with its version and analysis date", async () => {
    const store = tempDatabase();
    setCachedSurface(store, "left-pad", "1.0.0", { exports: {} }, "2026-01-01T00:00:00.000Z");
    setCachedSurface(store, "chalk", "5.0.0", { exports: {} }, "2026-02-02T00:00:00.000Z");
    const io = makeIo();
    const program = bareProgram();
    registerCacheCommand(program, {
      openDatabase: () => ({ db: store, path: join(tmpDir, "flama.db") }),
      log: io.log,
      warn: io.warn,
    });

    await program.parseAsync(["cache", "list"], { from: "user" });

    const output = io.lines.join("\n");
    expect(output).toContain("Package");
    expect(output).toContain("Version");
    expect(output).toContain("Analyzed");
    expect(output).toContain("left-pad");
    expect(output).toContain("chalk");
    expect(output).toContain("2026-01-01T00:00:00.000Z");
    expect(output).toContain("2026-02-02T00:00:00.000Z");
  });
});

describe("cache clear", () => {
  it("asks for confirmation by default and aborts when declined", async () => {
    const store = tempDatabase();
    setCachedSurface(store, "left-pad", "1.0.0", { exports: {} }, "2026-01-01T00:00:00.000Z");
    const io = makeIo();
    const questions: string[] = [];
    const program = bareProgram();
    registerCacheCommand(program, {
      openDatabase: () => ({ db: store, path: join(tmpDir, "flama.db") }),
      log: io.log,
      warn: io.warn,
      confirm: async (question) => {
        questions.push(question);
        return false;
      },
    });

    await program.parseAsync(["cache", "clear"], { from: "user" });

    expect(questions).toHaveLength(1);
    expect(io.warnings.join("\n")).toContain("Aborted");
    // The cache must be untouched.
    const rows = store.prepare("SELECT COUNT(*) AS count FROM packages").get() as {
      count: number;
    };
    expect(rows.count).toBe(1);
  });

  it("clears everything when confirmed", async () => {
    const store = tempDatabase();
    setCachedSurface(store, "left-pad", "1.0.0", { exports: {} }, "2026-01-01T00:00:00.000Z");
    setCachedVerification(
      store,
      "left-pad",
      "1.0.0",
      "2.0.0",
      { safe: true, breakingChanges: [] },
      "2026-01-03T00:00:00.000Z",
    );
    const io = makeIo();
    const program = bareProgram();
    registerCacheCommand(program, {
      openDatabase: () => ({ db: store, path: join(tmpDir, "flama.db") }),
      log: io.log,
      warn: io.warn,
      confirm: async () => true,
    });

    await program.parseAsync(["cache", "clear"], { from: "user" });

    expect(io.lines.join("\n")).toContain("Cache cleared.");
    const packages = store.prepare("SELECT COUNT(*) AS count FROM packages").get() as {
      count: number;
    };
    const verifications = store.prepare("SELECT COUNT(*) AS count FROM verifications").get() as {
      count: number;
    };
    expect(packages.count).toBe(0);
    expect(verifications.count).toBe(0);
  });

  it("--force clears non-interactively without prompting", async () => {
    const store = tempDatabase();
    setCachedSurface(store, "left-pad", "1.0.0", { exports: {} }, "2026-01-01T00:00:00.000Z");
    const io = makeIo();
    let prompted = false;
    const program = bareProgram();
    registerCacheCommand(program, {
      openDatabase: () => ({ db: store, path: join(tmpDir, "flama.db") }),
      log: io.log,
      warn: io.warn,
      confirm: async () => {
        prompted = true;
        return false;
      },
    });

    await program.parseAsync(["cache", "clear", "--force"], { from: "user" });

    expect(prompted).toBe(false);
    expect(io.lines.join("\n")).toContain("Cache cleared.");
    const rows = store.prepare("SELECT COUNT(*) AS count FROM packages").get() as {
      count: number;
    };
    expect(rows.count).toBe(0);
  });
});

describe("cache commands on the real CLI program", () => {
  it("registers the cache command and its subcommands", () => {
    const program = createProgram();
    const cache = program.commands.find((command) => command.name() === "cache");

    expect(cache).toBeDefined();
    const subcommandNames = cache?.commands.map((command) => command.name());
    expect(subcommandNames).toContain("status");
    expect(subcommandNames).toContain("list");
    expect(subcommandNames).toContain("clear");
  });

  it("runs `cache status` end to end through main()", async () => {
    process.env["FLAMA_CACHE_DIR"] = tmpDir;
    try {
      const exitCode = await main([process.argv[0] ?? "node", "flama", "cache", "status"]);
      expect(exitCode).toBe(0);
    } finally {
      delete process.env["FLAMA_CACHE_DIR"];
    }
  });

  it("keeps working across repeated commands in one process (shared database lifecycle)", async () => {
    // The process-wide database must stay usable after the first command:
    // subcommands never close it; only main() (the entry point) does.
    process.env["FLAMA_CACHE_DIR"] = tmpDir;
    try {
      const program = createProgram();
      for (const subcommand of ["status", "list", "status"] as const) {
        await program.parseAsync(["cache", subcommand], { from: "user" });
      }
      expect(resolveDatabasePath()).toBe(join(tmpDir, "flama.db"));
    } finally {
      delete process.env["FLAMA_CACHE_DIR"];
    }
  });
});
