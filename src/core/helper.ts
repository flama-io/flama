/**
 * Asking a helper: a small program in the language it reads.
 *
 * Every language is read best by its own tools, and the decisions belong in one
 * place. So a helper gets a job as JSON and gives back facts as JSON, and what the
 * facts mean is decided here in the core. It reads code and never runs any of the
 * project or its packages.
 *
 * Nothing a helper does can throw or pass for an answer. A missing tool, a crash,
 * a time limit and an answer of the wrong form each come back as a reason, which a
 * check reports as `unknown`.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { spawnRunner, type CommandRunner } from "./build-test-spawn.js";
import { childEnvironment } from "./child-env.js";

/** How long a helper may take over one question. */
export const HELPER_TIMEOUT_MS = 120_000;

/** How to start a helper. The paths of the job and the answer are added at the end. */
export interface HelperTool {
  /** What a reader has to install, such as `Python 3.11 or newer`. */
  readonly needs: string;
  readonly command: string;
  readonly args: readonly string[];
}

/** A question, and what the helper needs to answer it. */
export interface HelperJob {
  readonly question: string;
  readonly [detail: string]: unknown;
}

export type HelperAnswer<Facts> =
  { readonly ok: true; readonly facts: Facts } | { readonly ok: false; readonly reason: string };

/** Replacements for tests. */
export interface HelperOptions {
  readonly runCommand?: CommandRunner;
  readonly timeoutMs?: number;
}

/**
 * The Python helper.
 *
 * `-I` keeps the project's files, the user's packages and `PYTHON*` variables from
 * taking the place of a standard module. `-B` keeps Python from writing its cache
 * next to the helper.
 */
export const PYTHON_HELPER: HelperTool = {
  needs: "Python 3.11 or newer",
  command: process.platform === "win32" ? "python" : "python3",
  args: [
    "-I",
    "-B",
    fileURLToPath(new URL("../../helpers/python/flama_helper.py", import.meta.url)),
  ],
};

/**
 * Asks a helper one question.
 *
 * @param readFacts Checks the form of the facts; `undefined` means they are not
 *   what was asked for. What a helper writes is not trusted to have the right type.
 */
export async function askHelper<Facts>(
  tool: HelperTool,
  job: HelperJob,
  readFacts: (facts: unknown) => Facts | undefined,
  options: HelperOptions = {},
): Promise<HelperAnswer<Facts>> {
  const { runCommand = spawnRunner, timeoutMs = HELPER_TIMEOUT_MS } = options;
  const no = (reason: string): HelperAnswer<Facts> => ({ ok: false, reason });
  // Its own empty folder is also where it runs, so that no file of the project can
  // choose which version of the tool is started.
  const directory = mkdtempSync(join(tmpdir(), "flama-helper-"));
  try {
    const input = join(directory, "job.json");
    const output = join(directory, "answer.json");
    writeFileSync(input, JSON.stringify(job));
    const result = await runCommand({
      command: tool.command,
      args: [...tool.args, input, output],
      cwd: directory,
      env: childEnvironment(),
      timeoutMs,
    });
    const what = `\`${tool.command}\`, which Flama uses to read this project,`;
    if (result.timedOut) {
      return no(`${what} did not answer within ${String(timeoutMs / 1000)}s`);
    }
    if (result.crashed) return no(`${what} could not be run; it needs ${tool.needs}`);
    if (result.exitCode !== 0) {
      return no(`${what} failed (exit ${String(result.exitCode)}); it needs ${tool.needs}`);
    }
    const answer = parseAnswer(output);
    if (answer === undefined) return no(`${what} gave no readable answer`);
    if (!answer.ok) return no(answer.reason);
    const facts = readFacts(answer.facts);
    return facts === undefined
      ? no(`${what} gave an answer that Flama does not understand`)
      : { ok: true, facts };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** The answer in `file`, or `undefined` when there is none in the agreed form. */
function parseAnswer(file: string): HelperAnswer<unknown> | undefined {
  let answer: unknown;
  try {
    answer = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  if (typeof answer !== "object" || answer === null || !("ok" in answer)) return undefined;
  if (answer.ok === true && "facts" in answer) return { ok: true, facts: answer.facts };
  if (answer.ok === false && "reason" in answer && typeof answer.reason === "string") {
    return { ok: false, reason: answer.reason };
  }
  return undefined;
}
