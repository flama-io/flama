<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/flama-io/flama/main/assets/logo-dark.svg">
    <img src="https://raw.githubusercontent.com/flama-io/flama/main/assets/logo-light.svg" alt="Flama" width="236">
  </picture>
</h1>

[![CI](https://github.com/flama-io/flama/actions/workflows/ci.yml/badge.svg)](https://github.com/flama-io/flama/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-94BB1E.svg)](LICENSE)

Can this dependency update be merged without a person looking at it? Flama answers that for every
dependency of your application that a pull request changes. Development dependencies are named as not
checked and do not hold back the merge.

It compares the published code of both versions and looks at what your project uses of it. It says yes
only when it can prove it, says no when something you use broke, and names what it could not settle. It
does not run your project or the dependency.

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
| `proven`       | The code is the same, or nothing your project uses has changed.                            | `0` or `3` |
| `reviewed`     | The checks left it open, and two model reviews both said it is safe. Only with `--review`. | `0`        |
| `breaking`     | Something you use broke. Flama says what and where.                                        | `1`        |
| `inconclusive` | Something you use changed, or Flama could not tell. The reason is listed.                  | `2`        |

Exit code `3` asks a person to look before merging: the pull request changes more than dependencies, or
a new version adds or changes an install script. Add `--json` for the same report in a form scripts can read.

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

- **The change itself:** whether the two versions contain the same code, and whether what changed is
  something your project uses.
- **Your usage:** removed exports, changed signatures and types, at the places where you use them.
- **Install scripts:** new or changed ones always ask for a person.
- **The pull request:** whether it changes anything besides dependency files.

[The checks](docs/checks.md) explains each one and where it stops.

Flama is not a vulnerability scanner, and it does not look at how old a release is or who signed it:
Dependabot, Snyk and npm do that. To check types, `flama check` still installs your project's
dependencies in a temporary copy, without install scripts. See the
[security model](docs/security-model.md).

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
