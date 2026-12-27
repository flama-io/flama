import { statSync } from "node:fs";
import readline from "node:readline";

import Table from "cli-table3";
import chalk from "chalk";
import { Command } from "commander";

import { clearCache, getCacheStats, listCachedPackages } from "../storage/cache.js";
import { getDatabase, resolveDatabasePath, type Database } from "../storage/database.js";

/** Output sink for command data (stdout by default). */
export type Logger = (message?: string) => void;

/** Confirmation prompt used by `cache clear` without `--force`. */
export type ConfirmFn = (question: string) => Promise<boolean>;

export interface CacheCommandOptions {
  /**
   * Opens the cache database and reports its file path (injectable for tests).
   *
   * By default this uses the process-wide database from `getDatabase()`. The
   * command never closes it: the entry point owns the lifecycle and closes it
   * once the run is done, so repeated commands in one process keep working.
   */
  openDatabase?: () => { db: Database; path: string };
  /** Data sink for command output (defaults to stdout). */
  log?: Logger;
  /** Sink for progress/prompt output (defaults to stderr). */
  warn?: Logger;
  /** Confirmation prompt (defaults to a readline prompt on the terminal). */
  confirm?: ConfirmFn;
}

/** Formats a byte count as a human-readable size string. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes;
  let unitIndex = -1;
  do {
    value /= 1024;
    unitIndex += 1;
  } while (value >= 1024 && unitIndex < units.length - 1);
  return `${value.toFixed(1)} ${units[unitIndex] ?? "TB"}`;
}

/**
 * Asks the user a yes/no question on the terminal.
 *
 * The prompt is written to stderr so stdout stays reserved for command data.
 */
async function defaultConfirm(question: string): Promise<boolean> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  try {
    const answer = await new Promise<string>((resolve) => {
      rl.question(`${question} [y/N] `, resolve);
    });
    const normalized = answer.trim().toLowerCase();
    return normalized === "y" || normalized === "yes";
  } finally {
    rl.close();
  }
}

function defaultOpen(): { db: Database; path: string } {
  return { db: getDatabase(), path: resolveDatabasePath() };
}

/** Registers the `cache` command and its subcommands on the given program. */
export function registerCacheCommand(program: Command, options: CacheCommandOptions = {}): Command {
  const {
    openDatabase = defaultOpen,
    log = (message = "") => process.stdout.write(`${message}\n`),
    warn = (message = "") => process.stderr.write(`${message}\n`),
    confirm = defaultConfirm,
  } = options;

  const cache = program.command("cache").description("Inspect and manage the local Flama cache");

  cache
    .command("status")
    .description("Show cache statistics: database size, cached packages, last verification")
    .action(() => {
      const { db, path } = openDatabase();
      const stats = getCacheStats(db);

      let databaseSizeBytes = 0;
      try {
        databaseSizeBytes = statSync(path).size;
      } catch {
        // In-memory database or not yet created on disk; treat as 0 bytes.
      }

      log(chalk.cyan("Database file:         ") + resolveDatabaseFileLabel(path));
      log(chalk.cyan("Database size:        ") + formatBytes(databaseSizeBytes));
      log(chalk.cyan("Cached packages:      ") + String(stats.packageCount));
      log(chalk.cyan("Cached verifications: ") + String(stats.verificationCount));
      log(chalk.cyan("Last verification:    ") + (stats.lastVerificationDate ?? "never"));
    });

  cache
    .command("list")
    .description("List all cached packages with their versions and analysis dates")
    .action(() => {
      const { db } = openDatabase();
      const entries = listCachedPackages(db);
      if (entries.length === 0) {
        log("No cached packages.");
        return;
      }
      const table = new Table({
        head: [chalk.bold("Package"), chalk.bold("Version"), chalk.bold("Analyzed")],
      });
      for (const entry of entries) {
        table.push([entry.name, entry.version, entry.analyzedAt]);
      }
      log(table.toString());
    });

  cache
    .command("clear")
    .description("Remove all cached data")
    .option("--force", "skip the confirmation prompt")
    .action(async (opts: { force?: boolean }) => {
      if (!opts.force) {
        const confirmed = await confirm("This will remove all cached data. Are you sure?");
        if (!confirmed) {
          warn("Aborted. The cache was not modified.");
          return;
        }
      }
      const { db } = openDatabase();
      clearCache(db);
      log(chalk.green("Cache cleared."));
    });

  return cache;
}

/**
 * Human-readable label for the database file.
 *
 * Returns a marker for in-memory databases, which have no on-disk location.
 */
function resolveDatabaseFileLabel(dbPath: string): string {
  if (dbPath === ":memory:") return "(in-memory database)";
  return dbPath;
}
