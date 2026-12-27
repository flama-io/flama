/**
 * `core/init-plan.ts` — what `flama init` wants to change, decided before
 * anything is written.
 *
 * `init` shows the changes and asks before it overwrites, so the plan is a pure
 * value: given the current contents of the three files it touches, it says what
 * would be written, whether writing it would replace something that already
 * exists, and why. `commands/init.ts` renders it and asks; nothing here writes
 * to disk, so the whole decision can be tested without a file system.
 *
 * Three rules shape it:
 *
 * - it never writes a file it did not plan to write, and never plans a write it
 *   cannot describe as a diff;
 * - a file that already exists is only replaced when the caller says so, so
 *   "unchanged" and "declined" are different outcomes, not one;
 * - it only ever adds one `scripts` entry to `package.json` and adds no
 *   install-time hook: a check you did not ask for that runs on `npm install`
 *   is a supply chain feature, not a feature.
 */

import { POLICY_FILE_NAME } from "./policy.js";
import { WORKFLOW_PATH, renderWorkflow } from "./workflow.js";

/**
 * Path of the starter policy relative to the repository root.
 *
 * Taken from `core/policy.ts`, which is where the name the check reads lives,
 * so `init` cannot install a policy under a name the check never looks for.
 */
export const POLICY_PATH = POLICY_FILE_NAME;

/** Name of the script `init` adds to `package.json`. */
export const SCRIPT_NAME = "flama";

/**
 * The starter policy: report only, and nothing merges by silence.
 *
 * A repository that has just installed Flama has not decided anything yet,
 * so the starter cannot claim a verdict is safe: `reportOnly` keeps the check
 * informational while the team watches what it says, and
 * `allowUncoveredMerge: false` means a package no check covers is never a pass.
 * Both are the strict defaults, written out so the file is self-explanatory.
 */
export const STARTER_POLICY = `${JSON.stringify(
  {
    reportOnly: true,
    allowUncoveredMerge: false,
    minimumReleaseAgeDays: 7,
  },
  null,
  2,
)}\n`;

/** What `init` would do to one file. */
export type InitAction = "create" | "replace" | "keep";

/** One planned change. */
export interface InitChange {
  /** Repository-relative path. */
  readonly path: string;
  /** What would happen to it. */
  readonly action: InitAction;
  /** Current contents, or `undefined` when the file does not exist. */
  readonly current: string | undefined;
  /** Contents that would be written, when `action` is not `"keep"`. */
  readonly desired: string | undefined;
  /** One line saying why, for the plan the user reads before answering. */
  readonly reason: string;
  /**
   * Whether writing this discards something the repository already decided.
   *
   * The planner, not the command, decides this, because it is the planner that
   * knows what the old contents meant: adding a script to a manifest that has
   * none is additive, replacing a script that already has a value is not, and a
   * workflow file that is already there was put there on purpose.
   */
  readonly destructive: boolean;
}

/** A problem that stops `init` from planning, e.g. an unreadable file. */
export interface InitProblem {
  readonly path: string;
  readonly message: string;
}

/** The full plan. */
export interface InitPlan {
  readonly changes: readonly InitChange[];
  readonly problems: readonly InitProblem[];
}

/** The current state of the files `init` touches. */
export interface InitInput {
  readonly packageJson: string | undefined;
  readonly workflow: string | undefined;
  readonly policy: string | undefined;
  /** Exact published Flama version to pin the workflow to. */
  readonly flamaVersion: string;
  /** Base branch the script points `--base` at. */
  readonly baseBranch: string;
}

/** The outcome of merging one script into `package.json`. */
interface ScriptMerge {
  /** Contents to write, or `undefined` when the manifest already says this. */
  readonly next: string | undefined;
  readonly problem: InitProblem | undefined;
  /** Whether an existing script value would be changed. */
  readonly overwrites: boolean;
}

/** A `package.json` with one script added, or the reason it cannot be done. */
function withScript(current: string | undefined, scriptCommand: string): ScriptMerge {
  if (current === undefined) {
    // No package.json: nothing to add a script to, and inventing one would be
    // a much bigger change than "set up Flama".
    return {
      next: undefined,
      overwrites: false,
      problem: {
        path: "package.json",
        message: "no package.json found, so no script was added (nothing else was touched)",
      },
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(current);
  } catch (error) {
    return {
      next: undefined,
      overwrites: false,
      problem: {
        path: "package.json",
        message: `is not valid JSON, so it was left alone (${
          error instanceof Error ? error.message : String(error)
        })`,
      },
    };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      next: undefined,
      overwrites: false,
      problem: {
        path: "package.json",
        message: "is not a JSON object, so it was left alone",
      },
    };
  }
  const manifest = parsed as Record<string, unknown>;
  const rawScripts = manifest["scripts"];
  const scripts: Record<string, string> =
    rawScripts !== null && typeof rawScripts === "object" && !Array.isArray(rawScripts)
      ? Object.fromEntries(
          Object.entries(rawScripts as Record<string, unknown>).map(([key, value]) => [
            key,
            typeof value === "string" ? value : String(value),
          ]),
        )
      : {};

  const existing = scripts[SCRIPT_NAME];
  if (existing === scriptCommand) {
    return { next: undefined, overwrites: false, problem: undefined };
  }
  // Only a script that is already there and says something else counts as
  // overwriting; adding one is additive even though the diff shows a changed
  // line, because the comma at the end of the previous line has to move.
  const overwrites = existing !== undefined;
  const next = `${JSON.stringify(
    { ...manifest, scripts: { ...scripts, [SCRIPT_NAME]: scriptCommand } },
    null,
    2,
  )}\n`;
  return { next, overwrites, problem: undefined };
}

/**
 * Builds the plan.
 *
 * `package.json` is the only file whose contents are merged rather than
 * replaced: everything else is either created or left as it is.
 */
export function planInit(input: InitInput): InitPlan {
  const changes: InitChange[] = [];
  const problems: InitProblem[] = [];

  const scriptCommand = `flama check --base origin/${input.baseBranch}`;
  const script = withScript(input.packageJson, scriptCommand);
  if (script.problem !== undefined) {
    problems.push(script.problem);
  }
  if (script.next !== undefined) {
    changes.push({
      path: "package.json",
      action: "replace",
      current: input.packageJson,
      desired: script.next,
      reason: `adds the "${SCRIPT_NAME}" script (${scriptCommand}); nothing else in the file changes`,
      destructive: script.overwrites,
    });
  } else if (script.problem === undefined && input.packageJson !== undefined) {
    changes.push({
      path: "package.json",
      action: "keep",
      current: input.packageJson,
      desired: undefined,
      reason: `already has the "${SCRIPT_NAME}" script`,
      destructive: false,
    });
  }

  const workflow = renderWorkflow({ flamaVersion: input.flamaVersion });
  if (input.workflow === undefined) {
    changes.push({
      path: WORKFLOW_PATH,
      action: "create",
      current: undefined,
      desired: workflow,
      reason: `installs the Flama workflow, pinned to @flama-io/cli@${input.flamaVersion}`,
      destructive: false,
    });
  } else if (input.workflow === workflow) {
    changes.push({
      path: WORKFLOW_PATH,
      action: "keep",
      current: input.workflow,
      desired: undefined,
      reason: "already installed and up to date",
      destructive: false,
    });
  } else {
    changes.push({
      path: WORKFLOW_PATH,
      action: "replace",
      current: input.workflow,
      desired: workflow,
      reason: "a different workflow is already there; replacing it is never the default",
      destructive: true,
    });
  }

  if (input.policy === undefined) {
    changes.push({
      path: POLICY_PATH,
      action: "create",
      current: undefined,
      desired: STARTER_POLICY,
      reason: "adds a starter policy in report-only mode",
      destructive: false,
    });
  } else if (input.policy === STARTER_POLICY) {
    changes.push({
      path: POLICY_PATH,
      action: "keep",
      current: input.policy,
      desired: undefined,
      destructive: false,
      reason: "already has the starter policy",
    });
  } else {
    // A policy that exists is a decision somebody took. It is never replaced,
    // not even with `--force`: `init` says what is there and stops.
    changes.push({
      path: POLICY_PATH,
      action: "keep",
      current: input.policy,
      desired: undefined,
      destructive: false,
      reason: "a policy already exists; it is never overwritten (edit it by hand if you want to)",
    });
  }

  return { changes, problems };
}
