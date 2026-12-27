# The real-world regression suite

Every case here is one real upgrade of a real package, reproduced from that package's own changelog,
upgrade guide or security advisory, and run through the real `flama check` pipeline against a real
repository.

```bash
npm run test:real       # this suite only
npm test                # the fast unit suite, plus `pins.test.ts` from here
npm run pin:fixtures    # re-pin fixture bytes after a deliberate fixture edit
```

The fast suite (`vitest.config.ts`) collects `src/**/*.test.ts`; this suite has its own config
(`vitest.real.config.ts`) that collects `tests/real/**/*.test.ts` and nothing else. That split is the
point: a case builds tarballs, serves them from a loopback registry, runs git and answers for real, so
it is not something to wait for on every edit. It is hermetic and offline — no case touches npmjs.com.

One file is collected by both: `pins.test.ts` compares the fixtures with `pins.json` and asks Prettier
that it leaves them alone. It only reads bytes, and it catches a reformat of the
fixtures before CI does.

## Layout

| Path                       | What it is                                                                                                                 |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `cases.json`               | The table: one row per upgrade, with the version pair, the expected verdict, the source and the reproduction.              |
| `cases.ts`                 | The same table as typed data, and the validator that refuses a row whose exit code contradicts its verdict.                |
| `apps/<id>/`               | One small sample app per case: a few lines of code that use the package. Its `package.json` is written when the case runs. |
| `../fixtures/real/<name>/` | The package itself, at each version of the pair, served by the loopback registry.                                          |
| `pins.json`                | The content digest of every fixture the table names.                                                                       |
| `pins.test.ts`             | The pins, and Prettier's exclusion of the fixtures, checked by the fast suite as well as this one.                         |
| `harness.ts`               | Builds the repository, publishes the fixtures, runs `flama check --base HEAD`.                                             |
| `merge-gate.ts`            | The CI rule: a known-bad upgrade that comes back `merge` is a violation.                                                   |
| `ci-wiring.test.ts`        | Reads `ci.yml` and the two Vitest configs, so the suite cannot stop being run by anything.                                 |
| `regression.test.ts`       | The suite.                                                                                                                 |

## What a case does

`harness.ts` copies `apps/<id>/` into a scratch directory, commits it at the installed version, then
writes the upgraded `package.json` and `package-lock.json` into the working tree — the shape a real
dependabot bump has — and runs the `check` command with `--base HEAD`. The two package versions are
served by the loopback registry from `tests/fixtures/real/`, so the lockfile carries the integrity
hash the registry really serves. Every case is checked to have compared the two lockfiles and to have
looked at exactly one package, so a case cannot pass by being about nothing.

The suite runs in two layers, and the difference between them is the point:

1. **What the checks reach today.** Nothing is stubbed. Each case has to answer the verdict its row
   names. Reachability installs both versions with a real `npm ci` from the loopback registry, and the
   suite fails if it passes for an upgrade whose loaded code differs. Most real upgrades answer
   `inconclusive` here, because the sample apps have no tests to run, so nothing shows how the new
   version behaves.
2. **What the gate holds.** With the checks about the _repository_ stood in for (`checksStoodInFor()`
   in `harness.ts` — build, reachability, build output, trust, coverage), every case runs against a
   repository that would otherwise merge. That is the only layer in which the gate question — _given a
   repository ready to merge, which upgrades still come back review?_ — has an answer. Nothing else is
   stubbed: `api-surface`, `app-usage` and the PR-contents gate all run for real, and they are what
   decides.

## How it reaches CI

A rule nobody runs is a note, not a rule. `.github/workflows/ci.yml` has a separate
`regression` job that runs `npm ci`, `npm run typecheck:tests` and `npm run test:real` on one Node
version. It is deliberately not in the `verify` matrix: one runtime is enough for a suite this shape,
because its 11 cases are about what the checks reach rather than about which runtime they run on, and
each one starts a registry, runs git and answers for real. `ci-wiring.test.ts` reads the workflow and
the two Vitest configs and fails if no job runs the suite, if the suite is folded into the matrix job,
or if the fast suite starts collecting `tests/` again.

The suite is safe on a hosted runner: the packages come from a loopback registry and every sample app is
built in a temporary directory. That was checked by running the whole suite inside a network namespace
with only loopback up (`unshare -rn`), which passed with the same 11 cases and the same verdicts.

## The rule

`merge-gate.ts` holds one rule, and one only:

- **A known-bad upgrade that comes back `merge` fails the run.** That is a check claiming safety it did
  not have.
- **A harmless upgrade routed to `review` is counted and printed, and never fails.** Flama refuses
  to merge what it has not proven, so routing unproven cases to a human is correct behaviour. Failing
  the build for it would push the project towards teaching the tool to claim more than it checked.

The gate is proved live, not just written: the suite re-runs `evaluateGate` over the _real_ outcomes it
just collected with the `knownBad` flag flipped on the ones that merged, and requires that to produce
violations and a failed run. It also requires that the stood-in layer really does let some cases merge —
otherwise every case would stay inconclusive, the gate would pass having asked nothing, and a known-bad
upgrade would merge with no evidence at all.

## Pinned versions and hashes

The versions live in `cases.json`. The bytes live in `pins.json`, written by `npm run pin:fixtures` and
checked on every run: a fixture whose code or `package.json` changed is a different input to the checks,
so it has to be re-pinned deliberately rather than by accident. The digest is not a tarball integrity
hash — the loopback registry rebuilds tarballs each run, so `dist.integrity` differs run to run — it is
a hash over the fixture files the tarball is built from. Integrity is still real at runtime: the
lockfile carries the hash of the bytes the registry actually serves.

## Adding a case

1. Add a fixture directory per version under `tests/fixtures/real/`, trimmed to what the case needs but
   mirroring the published `package.json` (`main`, `type`, `exports`, `engines`) — the module form is
   what most of these cases turn on.
2. Add `apps/<id>/app.js` with a few lines of code
   that use the package.
3. Add a row to `cases.json`: the version pair, `knownBad`, the expected verdict and exit code, and the
   source and reproduction that justify it. A row whose exit code contradicts its verdict is rejected
   when the table is loaded.
4. Run `npm run pin:fixtures`, then `npm run test:real`, and correct the expectation to what the run
   actually answers rather than loosening the assertion.

Write down what is _not_ known too. A case whose verdict is `inconclusive` says so, and its note says
what would move it — that is more useful than a `merge` that was never earned.
