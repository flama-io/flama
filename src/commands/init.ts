/**
 * `commands/init.ts` — `flama init`: set a repository up to be checked.
 *
 * The command writes three things: the workflow, a starter policy and one
 * script in `package.json`. It shows what it is about to do first and asks
 * before it replaces any file that already exists, because the alternative —
 * a setup command that silently edits your manifest and your CI — is the kind
 * of thing people stop trusting.
 *
 * Everything it can decide without touching the file system it decides in
 * `core/init-plan.ts`; this module is the file access, the rendering and the
 * prompts, all of it injectable so the tests can run it against a directory
 * they control and a terminal they do not have.
 *
 * It never adds an install-time hook (`postinstall`, `prepare`, `prepublish`).
 * A check that runs on every `npm install` because you ran a setup command once
 * is not a check, it is a supply chain feature.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";

import chalk from "chalk";
import { Command } from "commander";

import {
  type InitChange,
  type InitPlan,
  POLICY_PATH,
  SCRIPT_NAME,
  planInit,
} from "../core/init-plan.js";
import { PACKAGE_NAME, readPackageVersion } from "../version.js";
import { WORKFLOW_PATH } from "../core/workflow.js";
import { renderUnifiedDiff } from "../core/text-diff.js";
import type { Logger } from "./cache.js";

/** Options of the `init` command. */
export interface InitFlags {
  /** Print the plan and write nothing. */
  readonly dryRun?: boolean;
  /** Replace files that already exist without asking. */
  readonly force?: boolean;
  /** Branch `flama` checks against. */
  readonly base?: string;
  /** Version the workflow pins Flama to (defaults to this CLI's version). */
  readonly version?: string;
}

/** Dependencies, injectable for tests. */
export interface InitDeps {
  /** Repository root (defaults to the current directory). */
  readonly cwd?: string;
  readonly log?: Logger;
  readonly warn?: Logger;
  readonly confirm?: ConfirmFn;
  /** Version to pin the workflow to (defaults to the running CLI's version). */
  readonly flamaVersion?: string;
}

/** A yes/no prompt. */
export type ConfirmFn = (question: string) => Promise<boolean>;

/** Reads a file as text, or `undefined` when it is not there. */
type Reader = (file: string) => string | undefined;

/** Writes a file, creating the directories it needs. */
type Writer = (file: string, contents: string) => void;

/** Default reader: missing file is `undefined`, anything else is an error. */
function defaultRead(cwd: string): Reader {
  return (relative: string) => {
    const file = path.join(cwd, relative);
    if (!existsSync(file)) {
      return undefined;
    }
    return readFileSync(file, "utf8");
  };
}

/** Asks on the terminal; prompts go to stderr so stdout stays data. */
async function defaultConfirm(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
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

/** The outcome of a run, for tests and for the exit code. */
export interface InitResult {
  /** 0 when everything planned was written or already in place, 2 on error. */
  readonly exitCode: number;
  readonly written: readonly string[];
  readonly skipped: readonly string[];
}

/** Renders one planned change as a unified diff (or a note when there is none). */
export function renderChange(change: InitChange): string {
  if (change.action === "keep") {
    return `${change.path}: kept — ${change.reason}`;
  }
  const label = change.current === undefined ? "/dev/null" : change.path;
  const diff = renderUnifiedDiff(change.current ?? "", change.desired ?? "", label, change.path);
  return [`${change.path}: ${change.action} — ${change.reason}`, diff].join("\n");
}

/**
 * Runs `init`.
 *
 * Returns the exit code and what happened, and writes through `deps.log` only:
 * the plan goes to stdout, prompts and warnings to stderr, so the command can
 * be piped.
 */
export async function runInit(flags: InitFlags, deps: InitDeps = {}): Promise<InitResult> {
  const cwd = deps.cwd ?? process.cwd();
  const log = deps.log ?? ((message = "") => process.stdout.write(`${message}\n`));
  const warn = deps.warn ?? ((message = "") => process.stderr.write(`${message}\n`));
  const confirm = deps.confirm ?? defaultConfirm;
  const read = defaultRead(cwd);
  const write: Writer = (relative, contents) => {
    const file = path.join(cwd, relative);
    // `.github/workflows/` does not exist in a repository that has never had a
    // workflow, and a failed write is reported rather than papered over.
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, contents, "utf8");
  };
  const version = deps.flamaVersion ?? flags.version ?? readPackageVersion();
  const baseBranch = flags.base ?? "main";

  let plan: InitPlan;
  try {
    plan = planInit({
      packageJson: read("package.json"),
      workflow: read(WORKFLOW_PATH),
      policy: read(POLICY_PATH),
      flamaVersion: version,
      baseBranch,
    });
  } catch (error) {
    warn(
      `Could not read the repository: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { exitCode: 2, written: [], skipped: [] };
  }

  for (const problem of plan.problems) {
    warn(`package.json ${problem.message}`);
  }

  log(chalk.bold("Flama init"));
  log("");
  log(`Pins Flama to ${chalk.cyan(`${PACKAGE_NAME}@${version}`)} in the workflow.`);
  log("");
  for (const change of plan.changes) {
    log(chalk.bold(renderChange(change)));
    log("");
  }

  const replaces = plan.changes.filter((change) => change.destructive);
  // Declining leaves the rest of the setup alone: the files that were going to
  // replace something are skipped, the ones that are new are still written, and
  // the skipped files are reported rather than quietly dropped.
  const declined = new Set<string>();
  if (replaces.length > 0 && !flags.dryRun && !flags.force) {
    const answer = await confirm(
      `Replace ${replaces.length} existing file${replaces.length === 1 ? "" : "s"} (${replaces
        .map((change) => change.path)
        .join(", ")})?`,
    );
    if (!answer) {
      for (const change of replaces) {
        declined.add(change.path);
      }
      warn(
        `Left ${replaces.map((change) => change.path).join(", ")} as they were. Re-run with --force to overwrite.`,
      );
    }
  }

  const written: string[] = [];
  const skipped: string[] = plan.changes
    .filter((change) => change.action === "keep" || declined.has(change.path))
    .map((change) => change.path);

  if (flags.dryRun) {
    log(chalk.cyan("Dry run: nothing was written."));
    return { exitCode: 0, written: [], skipped: [...skipped, ...replaces.map((c) => c.path)] };
  }

  for (const change of plan.changes) {
    if (change.action === "keep" || change.desired === undefined || declined.has(change.path)) {
      continue;
    }
    try {
      write(change.path, change.desired);
      written.push(change.path);
    } catch (error) {
      warn(
        `Could not write ${change.path}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { exitCode: 2, written, skipped };
    }
  }

  log(chalk.green(`Wrote ${written.length} file${written.length === 1 ? "" : "s"}.`));
  if (declined.size > 0) {
    log(`Left ${declined.size} file${declined.size === 1 ? "" : "s"} alone.`);
  }
  if (written.includes("package.json")) {
    log(`Run it with ${chalk.cyan(`npm run ${SCRIPT_NAME}`)}.`);
  }
  log("");
  log("Then, in the repository settings, so the check can gate a merge:");
  log('  - add "Flama" as a required status check (Settings > Branches);');
  log('  - turn on "Require branches to be up to date before merging", or a merge');
  log("    queue, so a change to the base branch re-runs the check;");
  log("  - leave auto-merge on for Snyk, Dependabot and Renovate: the check");
  log("    decides, GitHub performs the merge, and Flama never merges.");
  log("See docs/github-action.md for the branch protection and rollback setup.");

  return { exitCode: 0, written, skipped };
}

/** Registers the `init` command on the given program.
 *
 * `onResult` reports what happened to the caller (the CLI entry point turns it
 * into the process exit code); without it the command only prints.
 */
export function registerInitCommand(
  program: Command,
  deps: InitDeps = {},
  onResult: (result: InitResult) => void = () => {},
): Command {
  const init = program
    .command("init")
    .description("Set this repository up: workflow, starter policy and a check script")
    .option("--dry-run", "show the changes and write nothing")
    .option("--force", "overwrite existing files without asking")
    .option("--base <branch>", "branch the check compares against", "main")
    .option("--version <version>", "Flama version the workflow pins")
    .action(async (opts: { dryRun?: boolean; force?: boolean; base: string; version?: string }) => {
      const flags: InitFlags = {
        dryRun: opts.dryRun === true,
        force: opts.force === true,
        base: opts.base,
        ...(opts.version === undefined ? {} : { version: opts.version }),
      };
      onResult(await runInit(flags, deps));
    });

  return init;
}
