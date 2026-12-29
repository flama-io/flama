<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/flama-io/flama/main/assets/logo-dark.svg">
    <img src="https://raw.githubusercontent.com/flama-io/flama/main/assets/logo-light.svg" alt="Flama" width="236">
  </picture>
</h1>

[![CI](https://github.com/flama-io/flama/actions/workflows/ci.yml/badge.svg)](https://github.com/flama-io/flama/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-94BB1E.svg)](LICENSE)

Does this upgrade break something you use, where, and did your tests run it? Flama answers that for
every dependency of your application that a pull request changes, before you merge it. Development
dependencies are named as not checked and do not hold back the merge.

It compares the old and new version of each package a pull request changes, looks at how your code
uses them, builds and tests your project with both, and gives one answer with its evidence. When
something could not be checked it says so. It never counts that as a pass.

```text
left-pad 1.0.0 -> 2.0.0 [node_modules/left-pad]
  ✗ api-surface: left-pad 2.0.0 breaks 1 export (trim), and the project uses trim at src/app.ts:1
  ✗ type-compile: the upgrade introduced 1 new TypeScript error in this app
      ! type-compile: the upgrade introduced a new TypeScript error: Module '"left-pad"' has no exported member 'trim'. (TS2305) at src/app.ts:1:15 (src/app.ts:1)
  …
PR verdict: breaking — review (exit 1)
```

> **Status: early.** Flama checks JavaScript and TypeScript projects that use npm with a
> `package-lock.json`. For packages without types it compares names and parameters
> only, and some upgrades of the ones you import come out `inconclusive`. Python projects with a
> `uv.lock` are read as far as which packages changed; no check is implemented for them yet, so a
> Python run reports every check `unknown`. Other languages are on the [roadmap](ROADMAP.md).

## Install

```bash
npm install --save-dev @flama-io/cli
```

Flama needs Node.js 22.13 or later.

## Use

Check everything the current branch changed in the lockfile:

```bash
npx flama check --base origin/main
```

Ask about one upgrade before you make it:

```bash
npx flama verify express@5.0.1
```

Run it on every pull request. This writes a GitHub Actions workflow and a starter policy, and shows
you the changes first:

```bash
npx flama init
```

## What the answer means

| Verdict        | Meaning                                                                                    | Exit code  |
| -------------- | ------------------------------------------------------------------------------------------ | ---------- |
| `proven`       | Nothing your project runs has changed.                                                     | `0`        |
| `tested`       | Nothing you use broke, and your tests ran the changed code.                                | `0` or `3` |
| `reviewed`     | The checks left it open, and two model reviews both said it is safe. Only with `--review`. | `0`        |
| `untested`     | Nothing you use broke, but your tests do not show it. What they missed is listed.          | `3`        |
| `breaking`     | Something you use broke. Flama says what and where.                                        | `1`        |
| `inconclusive` | Flama could not tell whether something you use broke. The reason is listed.                | `2`        |

Exit code `3` asks a person to look before merging. Add `--json` for the same report in a form scripts can read.

Flama reports. It never merges, comments or pushes.

## Ask a model about the rest

Some upgrades can be neither proven nor refused by the checks. With `--review`, a Claude model reads
the dependency's diff next to the code of yours that uses it, with your own API key:

```bash
ANTHROPIC_API_KEY=... npx flama check --base origin/main --review
```

It is off by default, because it sends that code to Anthropic. See
[Asking a model](docs/cli.md#asking-a-model) for what is sent and how far to trust the answer.

## What it checks

- **API surface:** removed exports, changed signatures and types.
- **Your usage:** your imports, and your TypeScript project compiled against both versions.
- **Build and tests:** your own commands, run before and after in throwaway copies.
- **Reachability and build output:** whether the change can reach your running code at all.
- **Coverage:** whether your tests ran the code that changed.
- **Release trust:** new install scripts, lost provenance, changed signing keys, very recent releases.

[The checks](docs/checks.md) explains each one and where it stops.

Flama is not a vulnerability scanner, and a pass is evidence, not a guarantee: a package can keep its
API and still behave differently. `flama check` runs your project's build and tests, so read the
[security model](docs/security-model.md) before you run it on code you do not trust.

## Documentation

- [The checks](docs/checks.md) and [how TypeScript apps are checked](docs/typescript.md)
- [Command reference](docs/cli.md), [output](docs/output.md) and [exit codes](docs/exit-codes.md)
- [Configuration](docs/configuration.md)
- [GitHub Action](docs/github-action.md) and [auto-merge](docs/auto-merge.md)
- [Security model](docs/security-model.md)
- [Architecture](docs/architecture.md) and [adding an ecosystem](docs/adding-an-ecosystem.md)
- [FAQ](docs/faq.md)

## Contributing

Bug reports, wrong verdicts and pull requests are welcome. Start with
[CONTRIBUTING.md](CONTRIBUTING.md). Report vulnerabilities privately, as described in
[SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
