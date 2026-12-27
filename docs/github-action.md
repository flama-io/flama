# Running Flama as a GitHub Action

`flama init` installs `.github/workflows/flama.yml` and a `.flama.json` policy.
This page explains what that workflow guarantees, which repository settings you have to set for it
to mean anything, and how to get back when it gets in the way.

The short version: **the check runs on pull requests, it decides, and GitHub performs the merge.**
Flama never merges anything itself and never holds a write token.

## What the workflow guarantees

Every one of these is asserted by a test in `src/core/workflow.test.ts`, which reads the workflow
text that `init` writes rather than a copy of it, so the documented guarantee and the installed file
cannot drift apart.

| Guarantee                                                                                                       | Why it matters                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Triggered by `pull_request` only — never `pull_request_target`, `push`, `schedule` or `workflow_dispatch`       | `pull_request_target` runs pull request code with the **base** repository's token and secrets. A dependency-check job that runs untrusted code with a token can be talked into leaking it. There is no version of this workflow where that is worth it.                                                                                                                                                                                                               |
| Every action pinned to a full commit SHA, with the tag kept as a comment                                        | Tags move. `actions/checkout@v4` today and `actions/checkout@v4` tomorrow can be different code; a pull request that can rewrite the tag can rewrite the tool that is supposed to check it. `init` re-pins them each time it runs.                                                                                                                                                                                                                                    |
| The job that reads pull request code has `permissions: contents: read` and no secrets                           | Read the code, run the check, write nothing. The check does not need to comment, label, approve or push, and asking for those permissions would make the job a target.                                                                                                                                                                                                                                                                                                |
| `persist-credentials: false` on the checkout                                                                    | Without it, `checkout` writes a token into `.git/config` and later steps — including the ones running the pull request's build and tests — can read it.                                                                                                                                                                                                                                                                                                               |
| Flama comes from npm at a pinned version, not from the pull request's `node_modules`                            | The tool that checks a dependency upgrade must not be a dependency the pull request chose. `init` writes the exact version into `FLAMA_VERSION`, and the job runs `npm install --global "@flama-io/cli@$FLAMA_VERSION"`.                                                                                                                                                                                                                                              |
| The pull request's merge commit is checked out with `fetch-depth: 0`, and the base branch is fetched explicitly | The check diffs the merge commit against the base head. A depth-1 clone does not contain the base commit, and a base that cannot be resolved is reported as "not checked", never as "safe". The branch name reaches `git fetch` through an environment variable, never interpolated into the command.                                                                                                                                                                 |
| The project's dependencies are installed with `npm ci --ignore-scripts`                                         | Type checks need them. Install scripts stay off, so installing an upgrade does not run its code. If the install fails, Flama still runs and reports what it could not check.                                                                                                                                                                                                                                                                                          |
| The policy is read from the base ref, not from the working tree                                                 | A pull request cannot relax the rules it is judged against.                                                                                                                                                                                                                                                                                                                                                                                                           |
| The check's exit code is the job's exit code (`exit "${PIPESTATUS[0]}"`)                                        | A failing check cannot be flattened into a pass by a pipe to `tee`.                                                                                                                                                                                                                                                                                                                                                                                                   |
| The report is uploaded as an artifact with `if: always()`                                                       | The evidence survives a failure, and a failed check is exactly when you want it.                                                                                                                                                                                                                                                                                                                                                                                      |
| A **separate** `report` job with `permissions: actions: read` renders the summary                               | Its input is the check job's output, which was produced by a job that ran pull request code. It is treated as untrusted data: the summariser only prints values from a closed set (`merge`, `review`, `proven`, `tested`, `breaking`, `inconclusive`, or `unknown`) and never interpolates report text into a shell command, a link or an executable. A missing, truncated or wrong-shaped report renders as **"No readable report … not checked"**, never as a pass. |
| One run per pull request (`concurrency`, `cancel-in-progress`)                                                  | A burst of pushes does not queue up twenty checks reading the same ref.                                                                                                                                                                                                                                                                                                                                                                                               |

What the workflow does **not** do: it does not merge, comment, approve, label, push, or write to
the pull request. If a check fails, the pull request stays failed and a human decides.

## Making it a required status check

A workflow that runs but cannot block a merge is a suggestion. To make it a gate:

1. **Settings → Branches → Branch protection rules** (or **Rulesets** on Team/Enterprise) → add a
   rule for your default branch:
   - ✅ **Require a pull request before merging**
   - ✅ **Require status checks to pass before merging**
   - In the search box, type `Flama` and select the check. It appears once the workflow has run
     at least once on that branch — run it on a trivial pull request first if the list is empty.
   - ✅ **Require branches to be up to date before merging** (see the next section)
2. Keep _Do not allow bypassing the above settings_ **off** for maintainers who legitimately need
   to land an emergency fix, or **on** if you want the check to apply to administrators too. Either
   way, say which you chose — an undocumented bypass is how a gate quietly stops gating.

**Required checks appear under their job name.** The workflow has two jobs, `check` ("Flama /
check" style naming varies with the `name:` keys) and `report`. Make **`check`** required. Making
`report` required would be wrong twice over: it is `if: always()`, so it passes even when the check
failed, and it would let a run with no report satisfy the gate.

## Re-checking when the base branch changes

A pull request is checked against the base branch it was opened from. When `main` moves, the check
that already ran is now evidence about a world that no longer exists. GitHub has two ways to fix
that, and neither needs a workflow change:

- **Require branches to be up to date before merging** (Settings → General → Pull requests). GitHub
  re-runs the checks when the base branch changes and blocks the merge until they pass on the
  updated branch. This is the simplest option and the right one for most repositories.
- **Merge queue** (Settings → General → Pull requests → Merge queue). Pull requests are merged into
  a temporary merge commit and tested there, so a green check describes exactly what lands. This is
  the stronger option and the one to use when several dependency upgrades land in the same hour and
  interact.

The alternative — adding `pull_request_target` so the workflow re-runs on base changes — trades a
configuration tick for handing the base repository's token to whoever opened the pull request. It is
not worth it, and the workflow does not have it.

## Auto-merge for Snyk, Dependabot and Renovate

The point of the check is that it can gate a machine-authored upgrade without a human reading every
diff. With auto-merge, GitHub holds the merge and performs it only when the required checks pass:

- **Dependabot**: repository **Settings → Code security → Dependabot** (or `.github/dependabot.yml`)
  → **Enable auto-merge**. Dependabot enables it per pull request; GitHub performs the merge.
- **Renovate**: `"automerge": true` in the `packageRules` of `renovate.json`, with
  `"platformAutomerge": true` and `"requiredStatusChecks": null` so Renovate uses GitHub's
  auto-merge rather than merging itself.
- **Snyk**: enable auto-merge on the Snyk pull requests, or use Snyk's own auto-merge feature with
  GitHub's branch protection in place.

The division of labour matters and is deliberate:

- Flama **decides** — `merge` means "nothing in the checks asks for a review", `review` means a
  human has to look. It never calls the merge API and never can, because its token is read-only.
- GitHub **performs** the merge, and only after the required checks pass.
- The pull request author **owns** the change. If you would rather have a human approve every
  dependency upgrade, do not enable auto-merge; the required check still applies.

Do not solve this by giving Flama a `contents: write` token or by teaching the workflow to run
`gh pr merge`. A check that can merge its own verdict is not a check.

## The starter policy

`init` writes `.flama.json` in report-only mode:

```json
{
  "reportOnly": true,
  "allowUncoveredMerge": false,
  "minimumReleaseAgeDays": 7
}
```

- `reportOnly: true` — the check reports what it found without turning findings into a failure while
  you watch what it says on real pull requests. Turn it off once you trust the signal.
- `allowUncoveredMerge: false` — a package no check covers is **not** a pass. Unverified stays
  unverified.
- `minimumReleaseAgeDays: 7` — a release published this morning has not had a week of other people's
  installs and issue trackers on it.

`init` never overwrites an existing policy, not even with `--force`: a policy file is a decision
somebody took, so edit it by hand.

## A canary and a health check, with a way back

Every gate needs an exit. Two small pieces of setup keep a broken Flama check from becoming a
stuck repository.

### Canary: prove the check still runs

A required check that silently stops running is worse than no check — it looks green. Once a week
(or on a schedule you control from a separate workflow, not from `flama.yml`), open a throwaway
pull request that bumps one patch version of one dependency and confirm the check runs and reports:

```yaml
# .github/workflows/flama-canary.yml — a scheduled probe, not part of flama.yml.
name: flama-canary

on:
  schedule:
    - cron: "37 6 * * 1" # Mondays, 06:37 UTC — off the hour, when the cron runners are busy
  workflow_dispatch:

permissions:
  contents: read
  pull-requests: write # this probe opens a pull request; the check workflow itself never writes

jobs:
  canary:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4
        with:
          persist-credentials: false
      - name: Open a canary pull request
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          # A trivial dependency bump. If the Flama check does not appear on
          # this pull request, the gate has stopped running.
          gh pr create --fill --title "chore: Flama canary" --body "Canary pull request." || true
```

The alarm is simple: **no `Flama` check on the canary pull request means the gate is down.**
Watch for the workflow file to stop appearing, the pinned version to stop installing, or the
required-check name to change after a workflow edit — all three look identical to "green".

### Health check: a failing check must not pin the repository

If the check itself breaks — a bad pin, a registry outage, a Node version change — every pull
request fails, including the ones with nothing to do with dependencies. Have the way back written
down before you need it:

1. **Detect**: the `report` job says `No readable report`, or the check fails on a pull request that
   changed no dependencies. Both mean "not checked", not "unsafe".
2. **Diagnose**: read the `check` job log. A `npm install --global @flama-io/cli@<version>` failure means
   the pin is wrong; a `flama check` error means the tool itself, not your upgrade.
3. **Roll back the gate, not the code**: temporarily remove `Flama` from the required status
   checks (Settings → Branches), merge what is blocked, then put it back. Removing a required check
   is reversible in one click and does not lose any history; force-pushing over a merge does.
4. **Roll back the pin**: `flama init` rewrites the workflow with the version of the CLI that
   ran it. Re-run it from the last known-good Flama version, or edit `FLAMA_VERSION` back by
   hand and commit.
5. **Do not** turn `reportOnly` on to make the failure go away without saying so. If you do, say it
   in the pull request and open an issue to turn it off again — a gate that is off and nobody noticed
   is the failure mode this whole page exists to prevent.

## Troubleshooting

| Symptom                                       | Cause and fix                                                                                                                                                                                                |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Flama` is not in the list of required checks | The workflow has to have run at least once on the branch. Open a trivial pull request, or trigger the workflow on the default branch (it does not run on `push`, so a merged pull request is the usual way). |
| The check passes but a broken upgrade landed  | Look at `.flama.json`. With `reportOnly: true` nothing fails on purpose. Check that the required check is the `check` job and not `report`.                                                                  |
| The job fails with `404` from `npm install`   | `FLAMA_VERSION` names a version that is not published (the package is not on npm yet — `init` writes the version of the CLI that ran it). Publish or pin an existing version.                                |
| `No readable report` in the summary           | The check step died before writing the report, or wrote an empty file. That is "not checked". Read the `check` log; do not treat it as a pass.                                                               |
| The workflow file is not picked up            | It has to live in `.github/workflows/` on the default branch for pull requests from forks to run it. `init` writes it there; commit it.                                                                      |
| `pull_request_target` appears in the file     | Do not use that file. Re-run `flama init --force` from a released Flama, and check where the edit came from.                                                                                                 |

## Related

- [Command reference](cli.md) and [exit codes](exit-codes.md)
- [Configuration](configuration.md)
- [Security model](security-model.md)
