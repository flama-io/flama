/**
 * `core/workflow.ts` — the GitHub Actions workflow `flama init` installs.
 *
 * The workflow is a security boundary, so its shape is the thing that matters:
 *
 * - it is triggered by `pull_request` only. `pull_request_target` is not used
 *   anywhere: that trigger runs pull request code with the base repository's
 *   token, which is exactly the hole this tool is meant to close. Base-branch
 *   re-checks therefore come from the repository settings (up-to-date branch or
 *   merge queue), which re-run this workflow, and not from a trigger.
 * - the job that reads pull request code gets a read-only token and no secrets.
 * - checkouts use `persist-credentials: false`, so nothing is left in the git
 *   config for a later step (running pull request code) to steal.
 * - Flama runs from a published release pinned to an exact version, not
 *   from the pull request's `node_modules`.
 * - the reporting job downloads the check job's JSON and reads it as *data*:
 *   only fields with a closed set of allowed values are rendered, and nothing
 *   from it is interpolated into a shell command.
 *
 * Every action is pinned to a full commit SHA. Tags move; SHAs do not.
 *
 * The template is a string rather than a `.yml` file in the repository so that
 * `flama init` works in any repository without reading this package's own
 * tree, and so that what is installed is exactly what these tests check.
 */

/** Path of the workflow relative to the repository root. */
export const WORKFLOW_PATH = ".github/workflows/flama.yml";

/**
 * The actions this workflow uses, pinned to commit SHAs.
 *
 * Each entry is the SHA the tag pointed at when this was written, with the tag
 * kept as a comment in the YAML so a human can still read it. Bumping one is a
 * deliberate edit: check the release notes, then the SHA.
 */
export const PINNED_ACTIONS = {
  checkout: { sha: "3d3c42e5aac5ba805825da76410c181273ba90b1", tag: "v7.0.1" },
  "setup-node": { sha: "8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce", tag: "v7.2.0" },
  "upload-artifact": { sha: "cf430e030ddbb5b0abf93d22962f4752f3646cd9", tag: "v7.0.2" },
  "download-artifact": { sha: "9000827ccba6bdab643e8b6fd33ac0654aef8333", tag: "v8.0.2" },
} as const;

/** Node version the workflow runs on. */
export const WORKFLOW_NODE_VERSION = "22.x";

/** Where the check job writes its JSON report. */
export const REPORT_PATH = "flama-report.json";

/** The workflow rendered for a repository. */
export interface WorkflowOptions {
  /** Exact published Flama version the workflow installs. */
  readonly flamaVersion: string;
}

/**
 * The summariser the reporting job runs.
 *
 * It is written by this package, not by the pull request, and it treats the
 * downloaded JSON as untrusted input: it only renders values from a closed set,
 * prints counts, and never runs anything from the report. Keeping it here means
 * `init` can install it without a second file in the repository.
 */
const SUMMARISER = `import { readFileSync } from "node:fs";

const KNOWN_VERDICTS = new Set(["proven", "tested", "reviewed", "untested", "breaking", "inconclusive"]);
const KNOWN_DECISIONS = new Set(["merge", "review"]);

function known(value, allowed) {
  return typeof value === "string" && allowed.has(value) ? value : "unknown";
}

function count(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? String(value) : "?";
}

// The same rule as the terminal report: every package was compared, and the
// checks asked for a merge.
function isFlama(value) {
  const packages = Array.isArray(value.packages) ? value.packages : [];
  const asked = value.runMode?.decisionBeforeSwitches ?? value.decision;
  return (
    value.status === "compared" &&
    packages.length > 0 &&
    packages.every((entry) => entry?.notInstallable === undefined) &&
    (value.verdict === "proven" || value.verdict === "tested") &&
    asked === "merge"
  );
}

let report = null;
try {
  const parsed = JSON.parse(readFileSync(process.argv[2], "utf8"));
  if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
    report = parsed;
  }
} catch {
  report = null;
}

const lines = ["## Flama report", ""];
if (report === null) {
  lines.push("No readable report. The check step did not finish, or wrote nothing.");
  lines.push("");
  lines.push("This is **not checked**, which is not the same as safe: nothing here proves");
  lines.push("the upgrade does not break your code.");
} else {
  if (isFlama(report)) lines.push("**This PR is flama**", "");
  lines.push("- Verdict: " + known(report.verdict, KNOWN_VERDICTS));
  lines.push("- Decision: " + known(report.decision, KNOWN_DECISIONS));
  lines.push(
    "- Packages checked: " +
      count(Array.isArray(report.packages) ? report.packages.length : -1),
  );
  lines.push(
    "- Reasons recorded: " +
      count(Array.isArray(report.reasons) ? report.reasons.length : -1),
  );
  lines.push("");
  lines.push("The check job's log has the detail. This summary repeats only");
  lines.push("fields whose values come from a fixed set: the report was written");
  lines.push("by a job that ran pull request code, so its text is data, not");
  lines.push("instructions, and nothing in it is executed or linked here.");
}

const summary = lines.join("\\n");
process.stdout.write(summary + "\\n");
const target = process.env.GITHUB_STEP_SUMMARY;
if (target) {
  const { appendFileSync } = await import("node:fs");
  appendFileSync(target, summary + "\\n");
}`;

/**
 * The summariser source, for tests.
 *
 * Exported so `workflow.test.ts` can run it as a program against real report
 * files instead of only checking that the workflow mentions it.
 */
export function summariserSource(): string {
  return SUMMARISER;
}

/**
 * The workflow YAML for a repository, with every pin resolved.
 *
 * `\${{ ... }}` appears in the source as `\${{ ... }}` because this file is a
 * JavaScript template literal; the rendered output has the real GitHub
 * expressions in it. `workflow.test.ts` checks that.
 */
export function renderWorkflow(options: WorkflowOptions): string {
  const checkout = PINNED_ACTIONS.checkout;
  const setupNode = PINNED_ACTIONS["setup-node"];
  const upload = PINNED_ACTIONS["upload-artifact"];
  const download = PINNED_ACTIONS["download-artifact"];

  return `# Flama: does this dependency upgrade break your code?
#
# Installed by \`flama init\`. The pins below are deliberate: every action is
# pinned to a commit SHA and Flama is pinned to an exact published version,
# because a moving reference would let a pull request swap out the tool that is
# supposed to check it. See docs/github-action.md in the Flama repository.
#
# What this file guarantees, and how to check it (docs/github-action.md):
#   - triggered by \`pull_request\` only; never \`pull_request_target\`, which runs
#     pull request code with the base repository's token;
#   - the job that reads pull request code has a read-only token and no secrets;
#   - no checkout leaves credentials behind (\`persist-credentials: false\`);
#   - Flama comes from npm, pinned, not from the pull request's
#     \`node_modules\`;
#   - the reporting job reads the check job's JSON as data, never as input to
#     anything that runs.
name: flama

on:
  # Every pull request, so this can be a required status check. \`opened\` covers
  # a draft becoming reviewable together with \`ready_for_review\`;
  # \`synchronize\` re-runs on every push to the head; \`reopened\` covers a closed
  # pull request coming back.
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]

# Base branch changes are covered by the repository, not by this file: with
# "Require branches to be up to date before merging" (or a merge queue) GitHub
# re-runs this workflow on the updated branch or on the queue's merge commit.
# The alternative in-workflow trigger is \`pull_request_target\`, which is not
# worth the token it hands to pull request code. Set the option in
# Settings > General > Pull requests, or use a merge queue.

permissions:
  contents: read

concurrency:
  group: flama-\${{ github.workflow }}-\${{ github.event.pull_request.number }}
  cancel-in-progress: true

env:
  # Pinned by \`flama init\` to the version that installed this file.
  FLAMA_VERSION: "${options.flamaVersion}"
  # The base branch of the pull request, and the ref the check diffs against.
  BASE_BRANCH: \${{ github.base_ref }}
  BASE_REF: origin/\${{ github.base_ref }}
  REPORT_FILE: flama-report.json

jobs:
  check:
    name: Flama
    runs-on: ubuntu-latest
    timeout-minutes: 20
    permissions:
      # Read the base ref to read the policy it has to enforce. Nothing writes.
      contents: read
    steps:
      # A \`pull_request\` run checks out the pull request's merge commit by
      # default: the head merged onto the base branch. That is the tree the
      # check has to look at, and checking it out does not run the pull
      # request's own workflows.
      - name: Check out the pull request merge commit
        uses: actions/checkout@${checkout.sha} # ${checkout.tag}
        with:
          # The check diffs against the base branch, and a depth-1 clone does
          # not contain the base commit. A base that cannot be resolved is
          # reported as "not checked", never as "safe".
          fetch-depth: 0
          # Nothing is written into .git/config: the next steps run in a job
          # that has also read the pull request, and a stored token there
          # would be reachable from pull request code.
          persist-credentials: false

      # The merge commit is fetched by ref, so the base branch head is not
      # necessarily in the clone. Fetch it explicitly rather than hoping the
      # default refspec covers it; the branch name arrives through an
      # environment variable, so no pull request text reaches the shell.
      - name: Fetch the base branch
        shell: bash
        run: |
          git fetch --no-tags origin "+refs/heads/$BASE_BRANCH:refs/remotes/origin/$BASE_BRANCH"

      - name: Set up Node
        uses: actions/setup-node@${setupNode.sha} # ${setupNode.tag}
        with:
          node-version: ${WORKFLOW_NODE_VERSION}

      - name: Install Flama
        run: npm install --global "@flama-io/cli@$FLAMA_VERSION"

      # Type checks compile the project, which needs its dependencies. Install
      # scripts stay off, so installing an upgrade does not run its code. A
      # failed install is not a verdict: Flama still runs and reports what it
      # could not check.
      - name: Install the project's dependencies
        shell: bash
        run: |
          if [ -f package-lock.json ]; then
            npm ci --ignore-scripts --no-audit --no-fund ||
              echo "::warning::npm ci failed, so some Flama checks cannot run"
          fi

      - name: Run Flama against the pull request
        shell: bash
        run: |
          # The policy is read by Flama itself from the base ref, so a pull
          # request cannot relax the rules it is checked against.
          flama check --base "$BASE_REF" --json | tee "$REPORT_FILE"
          # The exit code of the check is the exit code of the job: 0 means
          # nothing in the checks asks for review, anything else is a failure.
          exit "\${PIPESTATUS[0]}"

      - name: Upload the report
        if: always()
        uses: actions/upload-artifact@${upload.sha} # ${upload.tag}
        with:
          name: flama-report
          path: \${{ env.REPORT_FILE }}
          if-no-files-found: error
          retention-days: 14

  report:
    name: Report
    needs: check
    # Reports even when the check failed: the failed check is the reason to
    # read the report.
    if: always() && needs.check.result != 'skipped'
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      # The artifact of its own workflow run, and nothing else. No contents
      # write, no pull request write, no secrets.
      actions: read
    steps:
      - name: Download the report
        uses: actions/download-artifact@${download.sha} # ${download.tag}
        with:
          name: flama-report

      - name: Summarise the report
        shell: bash
        run: |
          cat > summarise.mjs <<'FLAMA_SUMMARISER'
${SUMMARISER.split("\n")
  .map((line) => (line.length > 0 ? `          ${line}` : ""))
  .join("\n")}
          FLAMA_SUMMARISER
          node summarise.mjs "$REPORT_FILE"
`;
}
