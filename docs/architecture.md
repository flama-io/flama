# Architecture

Flama answers one question about a pull request: does changing these dependencies break this project?

```text
base branch ──► policy ─────────────────────────────────┐
                                                        ▼
lockfiles ──► changed packages ──► checks ──► verdict ──► decision ──► report, exit code
             └────────── ecosystem ─────────┘
```

1. **Policy.** `.flama.json` is read from the base branch, so a pull request cannot change its own
   rules (`src/core/policy-read.ts`).
2. **Changed packages.** The lockfile at the base ref is compared with the one in the working tree
   (`src/core/lockfile-diff.ts`).
3. **Checks.** Every check runs on every changed package and answers `pass`, `fail`, `unknown` or
   `differs`, with evidence (`src/core/checks.ts`).
4. **Verdict.** A pure function turns the answers into a verdict and a decision
   (`src/core/verdict.ts`). It reads nothing and runs nothing, so every rule can be tested.
5. **Report.** The same result is printed for people or as JSON (`src/output/`).

Steps 2 and 3 depend on the language, and sit behind the interface in `src/ecosystems/ecosystem.ts`.
The rest is shared. See [Adding an ecosystem](adding-an-ecosystem.md).

## Rules the code keeps

- **Never report a pass for something that was not checked.** Unknown, skipped, empty, timed out and
  crashed all mean `inconclusive`.
- **The pull request is untrusted.** It cannot supply the policy, and nothing its tests print can
  change the verdict.
- **`verify` never runs dependency code.** Only `check` does, in throwaway copies, without
  credentials. See the [security model](security-model.md#the-check-step).
- **Flama never merges.** There is no code path that does.
- **A pull request gets the worst decision among its packages.**

## Where things are

| Path              | What is there                                                  |
| ----------------- | -------------------------------------------------------------- |
| `src/cli.ts`      | Command line entry point                                       |
| `src/commands/`   | One file per command                                           |
| `src/ecosystems/` | The ecosystem interface and its implementations                |
| `src/core/`       | Checks, policy and verdicts, including npm and TypeScript code |
| `src/output/`     | Terminal and JSON reports                                      |
| `src/storage/`    | The SQLite cache of analysed packages                          |
| `tests/fixtures/` | Packages the tests analyse                                     |
| `tests/real/`     | The regression suite: real upgrades of real packages           |
| `website/`        | [flama.io](https://flama.io), which also renders `docs/`       |

## The JSON report

`flama check --json` prints one document. `schemaVersion` goes up when a field is removed or changes
meaning; new fields can appear without a new version. `ecosystem` names the package ecosystem. Each
package lists its checks, and an unanswered check carries its `reasons`, so another tool can see
exactly what was not settled and why.
