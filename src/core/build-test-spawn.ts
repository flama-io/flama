/**
 * Runs one child process.
 *
 * The child gets exactly the environment it was handed, never the parent's, so no
 * token can ride along. The output is counted and dropped. The one thing read from it
 * is npm's own error code, and only for an install.
 */

import { spawn } from "node:child_process";

/** What one command run produced. */
export interface RunResult {
  /** Exit code, or `null` when the process died from a signal or never started. */
  readonly exitCode: number | null;
  /** True when the time limit killed the process. */
  readonly timedOut: boolean;
  /** True when the process could not start or died from a signal. */
  readonly crashed: boolean;
  /** Bytes written to stdout and stderr; the text itself is never kept. */
  readonly outputBytes: number;
  /** npm's own code for a failed install, such as `ERESOLVE`, when it gave one. */
  readonly npmCode?: string;
}

/** One command the check runs, and where it runs. */
export interface RunRequest {
  /** The executable, or the whole command line when `args` is absent. */
  readonly command: string;
  /** Argument array; when set the command is spawned without a shell. */
  readonly args?: readonly string[];
  /** The throwaway directory the command runs in. */
  readonly cwd: string;
  /** The allowlisted child environment; never the parent's full env. */
  readonly env: Readonly<Record<string, string>>;
  /** Kill the command after this long. */
  readonly timeoutMs: number;
  /** Read npm's error code when it fails. Only for commands that run no project code. */
  readonly readNpmCode?: boolean;
}

/** How much of the end of npm's error output is searched for its code. */
const NPM_ERROR_CHARS = 65_536;

/** The code npm gives for its failure, such as `ERESOLVE`; npm 9 and older write `ERR!`. */
export function npmCodeIn(stderr: string): string | undefined {
  return /^npm (?:error|ERR!) code (E[A-Z0-9_]+)\s*$/m.exec(stderr)?.[1];
}

/** Runs one command; replaced in tests, real by default. */
export type CommandRunner = (request: RunRequest) => Promise<RunResult>;

/**
 * Runs a command for real.
 *
 * With `args` the executable is spawned directly; without them the command is
 * one shell line, which is what a configured build or test command is. Output
 * is counted and discarded; see the module header for the one exception.
 *
 * Known limitation: the time limit kills the direct child only. A grandchild
 * the command spawned survives it, and the caller's temp trees are removed
 * while such a process may still hold them. The verdict is unaffected — the
 * killed run is reported `unknown`.
 */
export const spawnRunner: CommandRunner = (request) =>
  new Promise<RunResult>((resolve) => {
    const child =
      request.args === undefined
        ? spawn(request.command, {
            cwd: request.cwd,
            env: request.env,
            shell: true,
            stdio: ["ignore", "pipe", "pipe"],
          })
        : spawn(request.command, [...request.args], {
            cwd: request.cwd,
            env: request.env,
            shell: false,
            stdio: ["ignore", "pipe", "pipe"],
          });
    let outputBytes = 0;
    let npmErrors = "";
    let timedOut = false;
    let failedToStart = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, request.timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      outputBytes += chunk.length;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (request.readNpmCode === true) {
        npmErrors = (npmErrors + chunk.toString("utf8")).slice(-NPM_ERROR_CHARS);
      }
    });
    child.on("error", () => {
      failedToStart = true;
    });
    child.on("close", (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      const npmCode = code === 0 ? undefined : npmCodeIn(npmErrors);
      resolve({
        exitCode: code,
        timedOut,
        // A signal death (nobody killed it with the time limit) is a crash:
        // inconclusive, never a pass and never a break.
        crashed: failedToStart || (code === null && !timedOut),
        outputBytes,
        ...(npmCode === undefined ? {} : { npmCode }),
      });
    });
  });
