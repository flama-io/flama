#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Command, CommanderError } from "commander";

import { registerAuditCommand, type AuditDeps } from "./commands/audit.js";
import { registerCacheCommand, type CacheCommandOptions } from "./commands/cache.js";
import { registerInitCommand, type InitDeps, type InitResult } from "./commands/init.js";
import { runCheckCommand, type CheckDeps, type CheckFlags } from "./commands/check.js";
import {
  runVerifyCommand,
  runVerifyManyCommand,
  parsePackageSpec,
  type VerifyDeps,
  type VerifyFlags,
} from "./commands/verify.js";
import { closeDatabase } from "./storage/database.js";
import { CacheDirError, validateCacheDir } from "./core/cache-dir.js";
import { parsePullRequestNumber } from "./core/pr-number.js";
import { COMMAND_NAME, readPackageVersion } from "./version.js";
import type { PackageTarget } from "./types.js";

/** Exit code used for unexpected/internal errors. */
export const EXIT_CODE_ERROR = 2;

/** Mutable state shared between the program and {@link main}. */
export interface CliState {
  /** The subcommand that ran last, or `null` when none did. */
  command: string | null;
  /** Exit code produced by the last executed subcommand. */
  verifyExitCode: number;
  /** Exit code produced by the last `check` run. */
  checkExitCode: number;
  /** Exit code produced by the last `init` run. */
  initExitCode: number;
  /** Exit code produced by the last `audit` run. */
  auditExitCode: number;
}

/** A fresh exit-code state: nothing has run yet. */
export function initialState(): CliState {
  return { command: null, verifyExitCode: 0, checkExitCode: 0, initExitCode: 0, auditExitCode: 0 };
}

/**
 * Builds the Commander program for the CLI.
 *
 * Exported separately from {@link main} so tests can inspect the program
 * without spawning a subprocess. The `verify`, `check`, `cache`, `init` and
 * `audit` subcommands are registered here; their runners/dependencies can be
 * overridden in tests via `verifyDeps`, `checkDeps`, `cacheDeps`, `initDeps` and
 * `auditDeps`.
 */
export function createProgram(
  state: CliState = initialState(),
  verifyDeps: VerifyDeps = {},
  cacheDeps: CacheCommandOptions = {},
  checkDeps: CheckDeps = {},
  initDeps: InitDeps = {},
  auditDeps: AuditDeps = {},
): Command {
  const program = new Command()
    .name(COMMAND_NAME)
    .description("Verify that a dependency upgrade will not break your application.")
    .version(readPackageVersion(), "-v, --version", "Output the version number")
    .showHelpAfterError("(run with --help for usage information)");

  program
    .command("verify")
    .description("Verify that upgrading packages to their target versions is safe.")
    .argument(
      "<packages...>",
      "one or more 'name@version' specs, e.g. 'lodash@4.17.21' or '@scope/pkg@5.0.0'",
    )
    .option("--json", "print the result as JSON on stdout instead of the terminal report")
    .option("--skip-cache", "ignore cached results and re-analyze (nothing is cached either)")
    .option("--verbose", "print pipeline progress messages on stderr")
    .option(
      "--candidate-dir <dir>",
      "read the candidate package from <dir> instead of downloading that version",
    )
    .option(
      "--registry <url>",
      "registry to download missing versions from (default: https://registry.npmjs.org)",
    )
    .addHelpText(
      "after",
      `
The version you are on is read from node_modules (falling back to the version
range in the nearest package.json). Any version that is not installed is
downloaded from the registry, checked against its integrity hash (and the one
in package-lock.json when it pins that version), and extracted into a private
temporary directory that is removed afterwards. The public API surface of both
versions is compared; anything that breaks existing callers is reported.

A package the tool cannot obtain or cannot prove is never reported as safe: a
private or unreachable registry, a missing integrity hash and an archive that
could not be trusted all end the run with exit code 2.

Environment:
  FLAMA_OFFLINE=1  never contact the registry; missing versions are reported
                       instead of downloaded
  FLAMA_CACHE_DIR  where cached API surfaces and downloaded tarballs are
                       kept (default: ~/.flama)

Exit codes:
  0  upgrade is safe — no breaking changes in the public API surface
  1  breaking changes detected
  2  verification could not complete, or the command line was invalid

Examples:
  $ flama verify lodash@4.17.21
  $ flama verify lodash@4.17.21 express@5.0.0
  $ flama verify lodash@4.17.21 --json
`,
    )
    .action(async (specs: string[], flags: VerifyFlags, command: Command) => {
      state.command = "verify";
      if (specs.length === 0) {
        command.error("at least one package is required, e.g. 'lodash@4.17.21'");
      }
      const targets: PackageTarget[] = [];
      for (const spec of specs) {
        const target = parsePackageSpec(spec);
        if (target === undefined) {
          command.error(
            `invalid package spec '${spec}' — expected 'name@version', e.g. 'lodash@4.17.21'`,
          );
        }
        targets.push(target);
      }

      const [first] = targets;
      if (targets.length === 1 && first !== undefined) {
        state.verifyExitCode = await runVerifyCommand(first.name, first.version, flags, verifyDeps);
      } else {
        state.verifyExitCode = await runVerifyManyCommand(targets, flags, verifyDeps);
      }
    });

  program
    .command("check")
    .description("Check what a pull request changed and run every available check on it.")
    .requiredOption("--base <ref>", "git ref to compare the lockfiles against, e.g. 'origin/main'")
    .option("--json", "print the report as JSON on stdout instead of the terminal report")
    .option("--verbose", "print per-step progress messages on stderr")
    .option(
      "--lockfile <path>",
      "lockfile to compare, relative to the repository root (default: the first lockfile the repository has, package-lock.json before pnpm-lock.yaml)",
    )
    .option(
      "--registry <url>",
      "registry to download missing versions from (default: https://registry.npmjs.org)",
    )
    .option(
      "--review [model]",
      "ask a Claude model about what the checks leave open, with your own API key (default: claude-sonnet-5-6)",
    )
    .option("--record <path>", "append the decision to a decision log for 'flama audit' to read")
    .option("--pr <number>", "pull request number this run decides about (recorded in the log)")
    .option(
      "--security",
      "this pull request is a security upgrade (recorded in the log; the auto-merge bar counts these)",
    )
    .option(
      "--repository <name>",
      "repository the run belongs to, recorded so one log can cover several",
    )
    .addHelpText(
      "after",
      `
Compares the lockfile at --base with the one in the working tree, lists every
added, removed or changed dependency instance, and runs every available check on
each of them. Only the lockfiles are read: they are the record the pull request
carries, while node_modules is whoever ran npm install last.

Checks share one interface and answer pass, fail or unknown. A check that could
not run, crashed, timed out or had nothing to look at answers unknown, and an
unknown prevents the verdict it bears on.

Two checks look for proof that nothing the application runs has changed, and
answer differs when it has. That is not a failure: the tests decide then.
  reachability  follows every import from the application's entry points
  build-output  builds base twice and the PR once, and compares every file
"entryPoints" and "deployedOutput" in .flama.json on the base branch tell
them where the application starts and what it deploys.

The compatibility check compares the public API of the old and the new version
and may download them from the registry.

The build-and-test check installs the base and the PR sides with npm ci in
separate throwaway copies of the repository — your working tree is never
written to — and runs the configured build and test commands on both, under a
time limit, with lifecycle scripts off by default. A PR-side-only failure is
re-run once: failing again is breaking, passing the re-run is inconclusive
(flaky). The verdict comes from exit codes alone, never from test output text,
and child processes receive an allowlisted environment with no tokens or
credentials.

Flama never merges: a merge decision means "nothing in the checks asks for a
review", not "this is safe". Whether that decision may merge by itself is a
separate switch, set by a human per repository in the policy file on the base
branch, and only ever turned off by the checks or by a wrong decision
(docs/auto-merge.md).

Asking a model

  --review [model]  lets a model judge an upgrade that the checks could neither
                   prove nor refuse. It is off unless you pass this flag, because
                   it sends the dependency's diff and the parts of your files that
                   use it to Anthropic, with the key in ANTHROPIC_API_KEY. Two
                   independent reviews must both say "safe" for a merge. It never
                   overrides a check that failed.

Recording a decision

  --record <path>  appends one JSON line saying what this run decided, which is
                   what 'flama audit' compares against what happened
                   afterwards. A run asked to record and unable to is a failed
                   run (exit 2), even when it decided to merge: the report is
                   still printed, and the reason goes to stderr.

  --pr <number>    --security --repository <name>
                   label the recorded decision so a later audit can tell which
                   pull request it was about and which counted towards the
                   security bar. Nothing about the decision changes.

Environment:
  FLAMA_CACHE_DIR  where cached API surfaces and downloaded tarballs are
                       kept (default: ~/.flama)
  FLAMA_ALLOW_UNCOVERED_MERGE
                       merge a tested verdict whose tests left reachable code
                       unrun (default: off - that case is reviewed)
                       Set to 1, true or yes; anything else leaves it off.
  FLAMA_DISABLE_AUTO_MERGE
                       quick off for auto-merge: a decision the policy would
                       let merge is reported for review instead (default: off,
                       so nothing is switched off by it). It outvotes a policy
                       that says auto-merge is on, and needs no commit.
  FLAMA_BUILD_COMMAND
                       shell command run as the build step (default: npm run
                       build when a manifest defines a build script)
  FLAMA_TEST_COMMAND
                       shell command run as the test step (default: npm run
                       test when a manifest defines a test script)
  FLAMA_ALLOWED_INSTALL_SCRIPTS
                       comma-separated package names whose install lifecycle
                       scripts the check may run (default: none run)
  FLAMA_BUILD_TEST_TIMEOUT_MS
                       time limit per build/install/test command, in
                       milliseconds (default: 600000)

Exit codes:
  0  merge — no dependency changed, every check passed, or only development
     dependencies changed, which are not checked
  1  breaking — a check found the change breaks the project
  2  inconclusive — something that matters was not checked, or the run failed
  3  review — the checks passed but a human should still look

Examples:
  $ flama check --base origin/main
  $ flama check --base origin/main --json
  $ flama check --base v2.1.0 --lockfile package-lock.json
  $ flama check --base origin/main --record .flama/decisions.jsonl --pr 42
`,
    )
    .action(async (raw: RawCheckFlags, command: Command) => {
      state.command = "check";
      state.checkExitCode = await runCheckCommand(checkFlagsFrom(raw, command), checkDeps);
    });

  registerAuditCommand(program, auditDeps, (code: number) => {
    state.command = "audit";
    state.auditExitCode = code;
  });

  registerCacheCommand(program, cacheDeps);

  registerInitCommand(program, initDeps, (result: InitResult) => {
    state.command = "init";
    state.initExitCode = result.exitCode;
  });

  return program;
}

/**
 * The `check` options as Commander hands them over, before the numbers are parsed.
 *
 * Commander gives an option's value as a string when the option has no parser of
 * its own, so `--pr 42` arrives as `"42"`. The command layer is typed for the
 * parsed value, which is why the raw options are a separate type: passing them
 * straight through would write `"pr": "42"` into a decision log the audit then
 * refuses to read.
 */
type RawCheckFlags = Omit<CheckFlags, "pr"> & { readonly pr?: string };

/**
 * Turns the raw `check` options into the ones the command runs on.
 *
 * A `--pr` the audit would refuse stops the run here, as a use of the command
 * (exit code 2), rather than being recorded and discovered later.
 */
function checkFlagsFrom(raw: RawCheckFlags, command: Command): CheckFlags {
  const { pr, ...rest } = raw;
  if (pr === undefined) {
    return rest;
  }
  const parsed = parsePullRequestNumber(pr);
  if (!parsed.ok) {
    command.error(parsed.reason);
  }
  return { ...rest, pr: parsed.value };
}

/**
 * The exit code of the subcommand that ran.
 *
 * Each subcommand owns its own exit-code table, so the entry point reads the
 * one the invoked subcommand wrote. The running command is the one the action
 * recorded in `state`, never a position in `argv`: a root-level option that
 * takes a value would shift the command to another index.
 *
 * A command with no exit code of its own (such as `cache`) ends with 0.
 */
export function commandExitCode(state: CliState): number {
  if (state.command === "check") {
    return state.checkExitCode;
  }
  if (state.command === "init") {
    return state.initExitCode;
  }
  if (state.command === "audit") {
    return state.auditExitCode;
  }
  return state.command === "verify" ? state.verifyExitCode : 0;
}

/**
 * CLI entry point. Parses `argv`, prints help/version/errors and returns the
 * process exit code instead of calling `process.exit()`, so callers (and tests)
 * stay in control.
 */
export async function main(
  argv: string[] = process.argv,
  deps: {
    verifyDeps?: VerifyDeps;
    cacheDeps?: CacheCommandOptions;
    checkDeps?: CheckDeps;
    initDeps?: InitDeps;
    auditDeps?: AuditDeps;
  } = {},
): Promise<number> {
  const state = initialState();
  const program = createProgram(
    state,
    deps.verifyDeps,
    deps.cacheDeps,
    deps.checkDeps,
    deps.initDeps,
    deps.auditDeps,
  ).exitOverride();
  // Subcommands copy `_exitCallback` at creation time, before the root
  // program's exitOverride applies, so propagate it to them explicitly.
  for (const command of program.commands) {
    command.exitOverride();
  }

  try {
    // With subcommands registered, Commander treats a bare invocation as a
    // usage error; handle it explicitly so `flama` alone prints help.
    if (argv.length <= 2) {
      program.outputHelp();
      return 0;
    }
    // Validate the cache directory before any subcommand runs: an invalid
    // FLAMA_CACHE_DIR is a hard error (exit code 2), never a silent fallback.
    // Only validated here, not created: `--version` and `--help` should leave
    // no side effects. The first real write creates the folder owner-only
    // (0o700) through `ensureCacheDir` (`src/storage/database.ts`,
    // `src/core/tarball-cache.ts`).
    if (process.env["FLAMA_CACHE_DIR"] !== undefined) {
      validateCacheDir(process.env["FLAMA_CACHE_DIR"]);
    }
    await program.parseAsync(argv);
    return commandExitCode(state);
  } catch (error: unknown) {
    if (error instanceof CacheDirError) {
      // An invalid cache directory is a configuration error, not a run failure:
      // reported as-is and mapped to EXIT_CODE_ERROR, never a silent fallback.
      process.stderr.write(`${COMMAND_NAME}: ${error.message}\n`);
      return EXIT_CODE_ERROR;
    }
    if (error instanceof CommanderError) {
      // --help/--version and --help errors are user-initiated, not failures.
      if (error.exitCode === 0) {
        return 0;
      }
      // Commander reports its own usage errors (unknown option, missing
      // argument, invalid spec) as exit code 1. Map every failure to
      // EXIT_CODE_ERROR so that exit code 1 unambiguously means "breaking
      // changes detected" for scripts — see docs/exit-codes.md.
      return EXIT_CODE_ERROR;
    }

    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${COMMAND_NAME}: unexpected error: ${message}\n`);
    return EXIT_CODE_ERROR;
  } finally {
    // The entry point owns the process-wide database lifecycle: the analyzer
    // uses it but never closes it, so close it here once the run is done.
    closeDatabase();
  }
}

/**
 * Determines whether this module is the entry point the process was started from.
 *
 * Compares real paths (symlinks resolved) so the check also works when the CLI is
 * launched through a symlink, e.g. the shims created by `npm i -g` or `npx`.
 */
export function invokedDirectly(entryPath: string | undefined = process.argv[1]): boolean {
  if (entryPath === undefined) {
    return false;
  }
  try {
    return realpathSync(entryPath) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    // Fall back to a plain URL comparison when a path cannot be resolved.
    return pathToFileURL(entryPath).href === import.meta.url;
  }
}

/**
 * Ends the run when whatever reads the output goes away, as `flama check | head`
 * does. The report was not delivered in full, so this is never a pass.
 */
function exitOnClosedPipe(error: NodeJS.ErrnoException): void {
  if (error.code === "EPIPE") {
    process.exit(EXIT_CODE_ERROR);
  }
  throw error;
}

if (invokedDirectly()) {
  process.stdout.on("error", exitOnClosedPipe);
  process.stderr.on("error", exitOnClosedPipe);
  process.exitCode = await main();
}
