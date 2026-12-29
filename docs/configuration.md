# Configuration

Flama reads two things: a policy file, `.flama.json`, which `flama check` takes from the **base
branch** so a pull request cannot change the rules it is judged by, and the environment variables
below. A dependency can never configure the tool that analyses it.

The policy file is covered in [The checks](checks.md#telling-both-proofs-about-your-application),
[GitHub Action](github-action.md#the-starter-policy) and [Auto-merge](auto-merge.md).

## Environment variables

`.env.example` at the repository root lists the variables with safe placeholder values. Note that
nothing loads a `.env` file for you — the CLI has no dotenv dependency — so export the variables in
your shell or CI job, or run the CLI as `node --env-file=.env ./node_modules/.bin/flama …`.

| Variable                        | Status               | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FLAMA_CACHE_DIR`               | implemented          | Directory for the SQLite analysis cache. Defaults to `~/.flama` when unset. When set, the registry fetcher's tarball cache uses the same directory instead of its own XDG default. Validated at startup (`src/core/cache-dir.ts`): absolute after `~` expansion, a real or creatable directory, symlinks resolved, created owner-only (`0700`); an empty, whitespace-only, relative or file-valued is an error with exit `2`.                                                                                                                                                                                                                                                   |
| `FLAMA_OFFLINE`                 | implemented          | Set to anything to forbid network access. A version that is not installed then cannot be fetched, so the package stays unverified rather than being reported safe.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `FLAMA_ALLOW_UNCOVERED_MERGE`   | implemented          | Set to `1`, `true` or `yes` to let `check` merge an `untested` verdict when the tests passed and only left reachable code unrun. Off by default. The coverage check produces exactly that case when its tests left changed, reachable code unrun; even with the opt-in on, every unrun unit is still listed in the run's reasons.                                                                                                                                                                                                                                                                                                                                               |
| `FLAMA_DISABLE_AUTO_MERGE`      | implemented          | Quick off for auto-merge, and the only variable that turns a switch away rather than on. Set to `1`, `true` or `yes` and a decision the policy would let merge is reported for review instead. Off by default, so nothing is switched off by it, and it outvotes `autoMerge.enabled: true` in the policy without needing a commit — the point of it is that it is reachable at 3am. It cannot turn a refusal into a merge.                                                                                                                                                                                                                                                      |
| `FLAMA_BUILD_COMMAND`           | implemented          | Shell command the build-and-test check runs in its throwaway copies. Unset, it runs `npm run build` when either manifest defines a `build` script, and no build step at all when neither does. Child processes see only the allowlisted environment, so a build that needs a secret fails.                                                                                                                                                                                                                                                                                                                                                                                      |
| `FLAMA_TEST_COMMAND`            | implemented          | Shell command the build-and-test check runs as the test step. Unset, it runs `npm run test` when either manifest defines a `test` script; with no test script anywhere the check is `inconclusive` — an app with no tests is a review, never a pass. A test command that exits 0 without any output counts as zero tests ran, also `inconclusive`.                                                                                                                                                                                                                                                                                                                              |
| `FLAMA_ALLOWED_INSTALL_SCRIPTS` | implemented          | Comma-separated package names whose install lifecycle scripts the build-and-test check may run. The install step always uses `npm ci --ignore-scripts`; each named package is then rebuilt with `npm rebuild <name>` on both sides. Unset means no lifecycle script runs.                                                                                                                                                                                                                                                                                                                                                                                                       |
| `FLAMA_BUILD_TEST_TIMEOUT_MS`   | implemented          | Time limit per build, install or test command, in milliseconds; the command is killed at the limit and the check is `inconclusive`. Unset means 600000 (ten minutes).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `FLAMA_CHECK_MEMORY_MB`         | implemented          | Heap budget for a single check, in megabytes, measured on flama's own process heap. A check that crosses it is stopped and reported `unknown` with the reason. Unset, the limit is the runtime's own heap ceiling less 10% headroom, which is the right number for most machines; set it when the ceiling is not — a container whose memory limit is far lower would be OOM-killed before any in-process watchdog could say anything. It bounds flama, not the children a check spawns: an install, a build or a test child is capped by its time limit alone, and a child that fills the box can be OOM-killed with no report — see [Checks](checks.md#when-a-run-ends-early). |
| `FLAMA_LOG_LEVEL`               | design rule, pending | Verbosity of diagnostics. **Not read by any code path yet** — setting it today does nothing. See [Security model](security-model.md#configuration).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

`flama check --review` also reads `ANTHROPIC_API_KEY`, through Anthropic's SDK. Flama does not store it,
and the commands it runs do not see it. See [Asking a model](cli.md#asking-a-model).

The unrelated standard variable `XDG_CACHE_HOME` moves that tarball cache to
`$XDG_CACHE_HOME/flama` (or `~/.cache/flama`) when `FLAMA_CACHE_DIR` is not set.

Registry requests are bounded: every request is aborted after a fixed
10-second timeout (`DEFAULT_TIMEOUT_MS`) and retried with exponential backoff,
so a hung or silent registry can never stall the CLI forever. Once all attempts
are exhausted the run fails with exit code `2`.

No flag or variable can weaken verification: there is no "assume it's fine", "skip the diff" or
"use a stale cache anyway" switch, and none is planned. `FLAMA_ALLOW_UNCOVERED_MERGE` is the one
exception-shaped variable: it does not change what a check answers, it only says that one specific
review case — tests passed, but reachable code stayed unrun — needs no human. Nothing turns a failed
or unknown check into a pass.
[Security model](security-model.md#configuration)
describes the intended validation for these variables, which is not enforced in code yet.

## Cache and local data

Results are cached in `flama.db` inside the cache directory, keyed by
(package, installed version, candidate version), so repeat runs skip re-analysis. A cache hit is
visible with `--verbose`:

```text
[flama] Cache hit for ansi-regex@5.0.1 -> 5.0.1 (verified 2026-12-22T11:38:49.218Z)
```

- Cached entries do not expire. Use `flama cache status` to inspect the cache, `flama cache list` to see
  its contents, and `flama cache clear` (drops the analysis rows only) or deleting the cache
  directory (also drops cached tarballs) to start over.
- Deleting the cache directory is always safe: it holds only data derived from public package
  metadata, never your source code or any credential.
- The database is created on first use, never inside your project.

Full details, including every file written and its permissions, are in
[Security model](security-model.md#local-data-stored-on-disk).
