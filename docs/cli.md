# Command reference

```text
Usage: flama [options] [command]

Verify that a dependency upgrade will not break your application.

Options:
  -v, --version                   Output the version number
  -h, --help                      display help for command

Commands:
  verify [options] <packages...>  Verify that upgrading packages to their target
                                  versions is safe.
  check [options]                 Check what a pull request changed and run
                                  every available check on it.
  audit [options]                 Compare recorded decisions with what happened
                                  afterwards, and report the auto-merge
                                  standing.
  init [options]                  Set this repository up: workflow, starter
                                  policy and a check script
  cache                           Inspect and manage the local Flama cache
  help [command]                  display help for command
```

## `flama verify`

```text
Usage: flama verify [options] <packages...>

Verify that upgrading packages to their target versions is safe.

Arguments:
  packages      one or more 'name@version' specs, e.g. 'lodash@4.17.21' or
                '@scope/pkg@5.0.0'

Options:
  --json                 print the result as JSON on stdout instead of the
                         terminal report
  --skip-cache           ignore cached results and re-analyze (nothing is cached
                         either)
  --verbose              print pipeline progress messages on stderr
  --candidate-dir <dir>  read the candidate package from <dir> instead of
                         downloading that version
  --registry <url>       registry to download missing versions from (default:
                         https://registry.npmjs.org)
  -h, --help             display help for command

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

Note: --candidate-dir reads the candidate from a local directory, which is
useful for build outputs and unpacked tarballs. Without it, a version that is
not installed is downloaded from the registry.
```

| Item                    | Description                                                                                                                                                                                                                     |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<packages...>`         | One or more `name@version` specs. Scoped packages work: `@scope/pkg@5.0.0`. A spec without `@version` is rejected with exit code `2`.                                                                                           |
| `--json`                | Machine-readable output on stdout. One object for a single package, an array for several.                                                                                                                                       |
| `--skip-cache`          | Re-analyze even when a cached verdict exists, and do not write the new result to the cache. Use it when you suspect a stale cache.                                                                                              |
| `--verbose`             | Pipeline progress lines on stderr. Useful for seeing which step a run is on, and for confirming a cache hit.                                                                                                                    |
| `--candidate-dir <dir>` | Read the candidate package from a local directory instead of downloading that version. Never combined with a registry download for the candidate side.                                                                          |
| `--registry <url>`      | Base URL of the registry that missing versions are downloaded from; defaults to `https://registry.npmjs.org`. Point it at a mirror or a local fake registry to take the default code path without touching the public registry. |

Running `flama` with no arguments prints the help and exits `0`.

## `flama check`

`check` reads a pull request instead of a package spec: it compares the lockfile at a git ref with
the one in the working tree, lists every added, removed or changed dependency instance, and runs
every available check on each of them.

```text
Usage: flama check [options]

Check what a pull request changed and run every available check on it.

Options:
  --base <ref>         git ref to compare the lockfiles against, e.g.
                       'origin/main'
  --json               print the report as JSON on stdout instead of the
                       terminal report
  --verbose            print per-step progress messages on stderr
  --lockfile <path>    lockfile to compare, relative to the repository root
                       (default: the first lockfile the repository has,
                       package-lock.json before pnpm-lock.yaml)
  --registry <url>     registry to download missing versions from (default:
                       https://registry.npmjs.org)
  --review [model]     ask a Claude model about what the checks leave open, with
                       your own API key (default: claude-sonnet-5-6)
  --record <path>      append the decision to a decision log for 'flama audit'
                       to read
  --pr <number>        pull request number this run decides about (recorded in
                       the log)
  --security           this pull request is a security upgrade (recorded in the
                       log; the auto-merge bar counts these)
  --repository <name>  repository the run belongs to, recorded so one log can
                       cover several
  -h, --help           display help for command

Compares the lockfile at --base with the one in the working tree, lists every
added, removed or changed dependency instance, and runs every available check on
each of them. Only the lockfiles are read: they are the record the pull request
carries, while node_modules is whoever ran npm install last.

Checks share one interface and answer pass, fail or unknown. A check that could
not run, crashed, timed out or had nothing to look at answers unknown, and an
unknown prevents the verdict it bears on.

Merging takes a proof that nothing the project uses of the package has changed:
both versions hold the same code, or the files that the project and its other
packages load are the same. Without one the answer is inconclusive, unless
something the project uses is found to have broken.

A new or changed install script, and a pull request that changes anything
besides dependency files, always ask for a person.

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
  FLAMA_DISABLE_AUTO_MERGE
                       quick off for auto-merge: a decision the policy would
                       let merge is reported for review instead (default: off,
                       so nothing is switched off by it). It outvotes a policy
                       that says auto-merge is on, and needs no commit.

Exit codes:
  0  merge — nothing the project uses has changed, or only development
     dependencies did, which are not checked
  1  breaking — a check found the change breaks the project
  2  inconclusive — something that matters was not checked, or the run failed
  3  review — the checks passed but a human should still look

Examples:
  $ flama check --base origin/main
  $ flama check --base origin/main --json
  $ flama check --base v2.1.0 --lockfile package-lock.json
  $ flama check --base origin/main --record .flama/decisions.jsonl --pr 42
```

| Item                | Description                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--base <ref>`      | Required. The git ref whose lockfile is the baseline. A ref the repository does not have is `inconclusive`, not `no changes`.                                                                                                                                                                                                                                                                                |
| `--json`            | One JSON object per run on stdout: `status`, `baseRef`, `packages` (each with its `change`, `checks` and `verdict`), the pull request's `verdict`, `decision`, `reasons` and `exitCode`. A check that overran its time or memory budget carries an `overrun` field (`"timeout"` or `"memory"`) on its `unknown` result. Progress messages stay on stderr, so stdout parses.                                  |
| `--verbose`         | Per-step progress on stderr. The reasons behind every verdict are printed without it.                                                                                                                                                                                                                                                                                                                        |
| `--lockfile <path>` | Lockfile to compare, relative to the repository root. With no `--lockfile`, the repository decides: the first lockfile found in the working tree picks the ecosystem, npm's `package-lock.json` before pnpm's `pnpm-lock.yaml`; a checkout holding both is an npm run, and with neither it is npm's too. Use it for a workspace package that has its own lockfile, or to name a lockfile Flama did not find. |
| `--registry <url>`  | Registry the compatibility check downloads missing versions from.                                                                                                                                                                                                                                                                                                                                            |

What each check does, and where it stops, is in [The checks](checks.md).

Exit codes, in the order CI usually tests them:

| Code | Verdict        | Meaning                                                                      |
| ---- | -------------- | ---------------------------------------------------------------------------- |
| `0`  | `merge`        | No dependency changed, or every change is `proven` or `reviewed`.            |
| `1`  | `breaking`     | A check proved the change breaks the project.                                |
| `2`  | `inconclusive` | Whether something you use broke is not known, or the run errored.            |
| `3`  | `review`       | `proven`, but a human should still look (other files, or an install script). |

Only the lockfiles are read: they are the record the pull request carries, while `node_modules` is
whoever ran `npm install` last.

A run that is cut short — by an error, a kill signal, an exhausted budget — still prints a valid
report: the checks that finished, and `unknown` with a reason for everything else. Such a run always
exits `2`, because a half-finished run has proven nothing.
See [When a run ends early](checks.md#when-a-run-ends-early).

```bash
if flama check --base origin/main; then
  echo "nothing in the checks asks for a review"
elif [ $? -eq 1 ]; then
  echo "breaking change — do not merge" >&2
elif [ $? -eq 3 ]; then
  echo "checks passed, a human should look" >&2
else
  echo "not checked — treat as unsafe" >&2
fi
```

The verdict says what the checks found. `proven` and `reviewed` can `merge`:

- `proven`: both versions contain the same code, or nothing your project uses has changed
  ([Reachability](checks.md#reachability)).
- `reviewed`: the checks left it open, and two reviews by a model both said it is safe
  ([Asking a model](#asking-a-model)). An opinion, not a proof.
- `breaking`: something you use broke, or a script runs a command the new version dropped.
- `inconclusive`: something you use changed and no check found a break, or Flama could not tell. That is
  not a pass: the change can still alter what your project does.

Flama never merges anything. A `merge` decision means "nothing in the checks asks for a
review", which is not the same as "this is safe".

### Asking a model

`--review` is a second layer for upgrades that the checks can neither prove nor refuse. Without the
flag no model is involved. With it, Flama asks a Claude model through Anthropic's API, using the key in
`ANTHROPIC_API_KEY`. Name another model with `--review claude-opus-5-6`.

- **When it asks.** Only when no check failed, the pull request changes nothing besides dependency
  files, and every other changed package can merge or is an open question too.
- **What it sends.** The dependency's name, versions and diff; the files of your project that name it
  (long ones are cut to the lines around each use); the files of installed packages that load it; `type`,
  `engines`, `browserslist` and the npm scripts that run its command from your `package.json`. Flama
  names your files on stderr when it sends them. It does not look for secrets in them: do not use
  `--review` when a file that imports a dependency also holds a key.
- **What it takes to merge.** Two independent reviews that both say `safe`. One that says `breaks` or
  `unsure`, a refusal, an error or an unreadable answer leaves the verdict as it was, with the reason.
- **What it does not review.** A package that runs a script when it is installed, a changed file that is
  not text, more than 800 KB of changes, a package used in very many files, or a use that cannot be read.
  Those stay open. pnpm and Python projects are not supported yet.
- **What it costs.** A few cents for a small upgrade, and up to a few dollars for the largest.

How far to trust it: we planted 42 changes in real packages and collected 23 upgrades with a known
break. In two rounds with the default model, none of the planted bugs that broke the project's own use was
called safe, and neither was any of 10 attacks, such as hidden malware or comments that ask for approval.
One known break was called safe, correctly for the way that project uses the package. That is a small
test, and a model can be wrong. The dependency's code is data to the model, but a new kind of attack may
still mislead it.

On GitHub, pull requests from forks cannot read your secrets, and Dependabot's read only
[Dependabot secrets](https://docs.github.com/en/code-security/dependabot/working-with-dependabot/automating-dependabot-with-github-actions).

## `flama audit`

`audit` is the other half of a report-only trial. `check --record` writes what each run decided;
the outcome log says what happened to those pull requests afterwards; `audit` puts the two next to
each other and answers the question the trial was run for: **has this repository earned auto-merge,
or has it earned a look?**

```text
Usage: flama audit [options]

Compare recorded decisions with what happened afterwards, and report the
auto-merge standing.

Options:
  --decisions <path>               decision log written by 'flama check
                                   --record' (default: .flama/decisions.jsonl)
  --outcomes <path>                outcome log: what happened to those pull
                                   requests afterwards (default:
                                   .flama/outcomes.jsonl)
  --cases <path>                   regression suite consulted for
                                   already-covered wrong decisions (default:
                                   tests/real/cases.json)
  --base <ref>                     base ref whose policy states the bar
                                   (default: none, so the bar comes from the
                                   flags below)
  --min-security-prs <n>           security pull requests the bar needs before
                                   auto-merge may go on (unset: no bar)
  --max-wrong-merge-decisions <n>  wrong merge decisions the bar allows
                                   (default: 0)
  --json                           print the assessment as JSON on stdout
                                   instead of the terminal report
  -h, --help                       display help for command

Exit codes:
  0  nothing blocks auto-merge (the bar may still be unmet; the reasons say so)
  1  a wrong merge decision is not in the regression suite yet
  2  a log could not be read, or the command line was invalid

Examples:
  $ flama audit --base origin/main
  $ flama audit --decisions .flama/decisions.jsonl --outcomes .flama/outcomes.jsonl --min-security-prs 30
  $ flama audit --json | jq '.counts, .active'
```

| Item                              | Description                                                                                                                                                                                                                                                                                                             |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--decisions <path>`              | Decision log written by `flama check --record`; defaults to `.flama/decisions.jsonl`. A log that is not there is a fact about the trial — the report says so — not an error.                                                                                                                                            |
| `--outcomes <path>`               | Outcome log: one JSON line per pull request saying what happened afterwards (`merged`, `fixed-by-hand`, `reverted`, `rolled-back`, `not-merged`, `unknown`). No outcome log means no outcomes, and no outcomes mean nothing was earned.                                                                                 |
| `--cases <path>`                  | Regression suite consulted to decide which wrong decisions are already covered; defaults to `tests/real/cases.json`.                                                                                                                                                                                                    |
| `--base <ref>`                    | The ref whose `.flama.json` states the bar; the same file and ref `check` reads its policy from. A branch cannot raise its own bar, and a number typed on a command line is one person's number. A policy that is there but cannot be read is exit `2`.                                                                 |
| `--min-security-prs <n>`          | The bar: how many security pull requests the trial must have recorded before auto-merge may go on. Overrides what the policy at `--base` states, and only when it is stated. Unset with no bar in the policy means no such bar — a trial that never saw a security pull request has not earned a security-relevant one. |
| `--max-wrong-merge-decisions <n>` | The other half of the bar: how many wrong `merge` decisions it allows. Defaults to `0`. A value that is not a whole number of `0` or more is an error, not a default: `0` and `abc` must not say the same thing.                                                                                                        |
| `--json`                          | One JSON object on stdout: the logs read, every decision with its matched outcome, `counts`, the `bar`, the wrong decisions split by coverage, `active` and the reasons.                                                                                                                                                |

**The bar is read from the repository, not typed in.** `--base <ref>` names the ref whose
`.flama.json` states `autoMerge.minSecurityPrs` and `autoMerge.maxWrongMergeDecisions` — the
same file and the same ref `check` reads its policy from, so a branch being judged cannot raise its
own bar. `--min-security-prs` and `--max-wrong-merge-decisions` override what it states, and only
when they are stated; without `--base` the report says out loud that the base-branch policy was not
read. Every run prints one line saying where its numbers came from.

**A wrong decision is narrow on purpose.** A `merge` decision counts as wrong only when what
happened afterwards undid it: fixed by hand, reverted or rolled back. `not-merged` is not a wrong
decision — a human who read a correct decision and disagreed is not a check that was wrong — and
`unknown` is never counted as right either, so a decision nobody followed up has earned nothing.

**A wrong `merge` blocks auto-merge for that repository** until a case for it is in the regression
suite, which is exit code `1`. The command does not turn the switch off itself and never turns it
on: the switch is `autoMerge` in `.flama.json` on the base branch, set by a human from what
this printed. `FLAMA_DISABLE_AUTO_MERGE=1` is the quick off that needs no commit.

**A log that could not be read is exit code `2`.** A decision log that exists but is not valid JSON
audited nothing, so it is an error and not a clean trial; the same goes for an outcome log. An
unreadable cases file means no wrong decision can be shown to be covered, so every wrong decision
blocks.

The audit is read-only. It never merges, never writes to either log, and never turns the switch in
the policy file. See [The auto-merge switch](auto-merge.md) for who sets it and how it is
turned off.

## `flama init`

`init` writes the three files a repository needs before the check is useful. It shows a unified diff
of every change first and asks before it replaces anything.

```text
Usage: flama init [options]

Set this repository up: workflow, starter policy and a check script

Options:
  --dry-run             show the changes and write nothing
  --force               overwrite existing files without asking
  --base <branch>       branch the check compares against (default: "main")
  --version <version>   Flama version the workflow pins (default: the
                        running CLI's version)
  -h, --help            display help for command
```

What it does:

- **`.github/workflows/flama.yml`** — runs on `pull_request` only, with every action pinned to a
  commit SHA, a read-only token, `persist-credentials: false`, and Flama installed from npm at a
  pinned version rather than from the pull request's `node_modules`. A second job renders the report
  and treats the check job's output as untrusted data.
- **`.flama.json`** — a starter policy in report-only mode. `init` never overwrites an existing
  policy, not even with `--force`: a policy file is a decision somebody took.
- **`flama`** in `package.json` — `flama check --base origin/<branch>`, merged into the
  existing `scripts` block. It never adds an install-time hook (`postinstall`, `prepare`,
  `prepublish`).

Nothing is written until you have seen the diffs. Changes that would replace content that is already
there — a `flama` script that already has a value, a workflow file that is not Flama's —
are flagged and need an answer; the rest are written and the answer only decides which files are
left alone. Files that are already correct are reported as kept, not rewritten. `--dry-run` prints
the same output and touches nothing, so it is safe in CI.

Plan output goes to stdout; prompts and warnings go to stderr, so
`flama init --dry-run > plan.txt` works as it reads. The exit code is `0` when everything
planned was written or already in place, and `2` on error (including a file it could not write).

For what the workflow guarantees, and for the branch protection, auto-merge and rollback setup that
makes it a real gate, see [Running Flama as a GitHub Action](github-action.md).

## `flama cache`

```text
Usage: flama cache [options] [command]

Inspect and manage the local Flama cache

Options:
  -h, --help      display help for command

Commands:
  status          Show cache statistics: database size, cached packages, last verification
  list            List all cached packages with their versions and analysis dates
  clear [options] Remove all cached data
```

- `flama cache status` prints the analysis database file path, its size, the number of cached
  packages and verifications, and the date of the most recent verification (or `never`).
- `flama cache list` prints a table of every cached package version with its analysis date,
  newest first.
- `flama cache clear` empties the analysis database (the cached package surfaces and verdicts,
  then `VACUUM`) after asking for confirmation; pass `--force` to skip the prompt in scripts and CI.
  Tarballs in the tarball cache are kept — delete the cache directory by hand to drop those too.
  The cache is always safe to delete — it holds only data derived from public package metadata.
