/**
 * The project's own lint and type-check scripts, run on both sides of an upgrade.
 *
 * Some upgrades break nothing that a test would notice: a linter that rejects
 * code it used to accept, or a type checker with a new rule. The project already
 * has a command that shows it, so Flama runs that command on the base branch
 * and on the pull request.
 *
 * These scripts can only add a break. One that already fails on the base branch
 * says nothing about the upgrade, and neither does one that did not finish.
 */

import { isFailed, isInterrupted, type Side, type StepRecord } from "./build-test-classify.js";

/**
 * Script names that check the code and are not tests, in the order they run.
 *
 * Formatting is left out: a bot that writes an untidy `package.json` fails it,
 * and that is not an upgrade that breaks something.
 */
const CHECK_SCRIPTS = [
  "lint",
  "eslint",
  "lint:js",
  "lint:ts",
  "typecheck",
  "type-check",
  "check-types",
  "check:types",
  "types:check",
  "tsc",
  "check",
];

/** A script that keeps running and waits for changes never gives an answer. */
const WATCHES = /(^|\s)(--watch(?!=false)|-w)(\s|=|$)/;

type Scripts = Readonly<Record<string, unknown>>;

/** The check scripts that both sides define. */
export function checkScriptsOf(base: Scripts, pr: Scripts): string[] {
  const usable = (command: unknown): boolean =>
    typeof command === "string" && command.trim().length > 0 && !WATCHES.test(command);
  return CHECK_SCRIPTS.filter((name) => usable(base[name]) && usable(pr[name]));
}

/** What the scripts showed. */
export interface ScriptComparison {
  /** Scripts that pass on the base branch and failed twice on the pull request. */
  readonly broken: readonly string[];
  /** Scripts that pass on both sides. */
  readonly passed: readonly string[];
}

/** Runs one script on one side, or answers `undefined` when no time is left for it. */
export type ScriptRunner = (
  side: Side,
  name: string,
  attempt: number,
) => Promise<StepRecord | undefined>;

/**
 * Compares the scripts between the two sides.
 *
 * A failure on the pull request is run once more, so that a script that fails
 * now and then is not blamed on the upgrade.
 */
export async function compareScripts(
  names: readonly string[],
  run: ScriptRunner,
): Promise<ScriptComparison> {
  const broken: string[] = [];
  const passed: string[] = [];
  for (const name of names) {
    const base = await run("base", name, 1);
    if (base === undefined || isFailed(base)) continue;
    const first = await run("pr", name, 1);
    if (first === undefined || isInterrupted(first)) continue;
    if (!isFailed(first)) {
      passed.push(name);
      continue;
    }
    const again = await run("pr", name, 2);
    if (again !== undefined && isFailed(again) && !isInterrupted(again)) broken.push(name);
  }
  return { broken, passed };
}
