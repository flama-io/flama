# Changelog

Notable changes to Flama. The format follows [Keep a Changelog](https://keepachangelog.com), and
versions follow [Semantic Versioning](https://semver.org). Before 1.0, a minor version may contain
breaking changes.

## Unreleased

- Fixed a false "merge": a lockfile whose entry pointed at another address, with the hash of another file,
  was judged by the copy in the registry. The new check `lockfile-source` compares the two and asks for a
  person when they differ.
- Fixed a false "merge": in a TypeScript project, an upgrade that changed only types could be `proven` when
  no file imports the package by name, as with `@types/node`, or when the types of another package use it.
  It is now `inconclusive`.
- **Breaking:** `flama check` answers one question: can this update be merged without human review? It no
  longer builds the project, runs its tests, measures coverage, compares build output or looks at release
  age, signatures and provenance. It installs nothing: it reads the published code of both versions.
  - The verdicts `tested` and `untested` are gone. An upgrade that changes code your project uses is now
    `inconclusive` (exit `2`) unless a check finds a break or `--review` settles it.
  - The checks `build-test`, `type-compile`, `coverage`, `build-output` and `trust` are gone. `install-scripts` is new: a
    new or changed install script always asks for a review.
  - A changed signature or type at a place your TypeScript project uses is `inconclusive`. An import that
    is gone is still `breaking`.
  - The workflow that `flama init` writes no longer installs the project's dependencies.
  - `.flama.json` accepts only `reportOnly` and `autoMerge`. Any other setting is an error, so remove
    the old ones.
  - These variables are no longer read: `FLAMA_ALLOW_UNCOVERED_MERGE`, `FLAMA_BUILD_COMMAND`,
    `FLAMA_TEST_COMMAND`, `FLAMA_ALLOWED_INSTALL_SCRIPTS`, `FLAMA_BUILD_TEST_TIMEOUT_MS`,
    `FLAMA_MIN_RELEASE_AGE_DAYS` and `FLAMA_URGENT_TRUST_EXCEPTIONS`.
- `flama check --review` asks a Claude model about an upgrade that the checks can neither prove nor
  refuse, with your own API key. Two reviews must both say it is safe; the verdict is then `reviewed` and
  the run exits `0`. It is off by default, because it sends the dependency's diff and your code that uses
  it to Anthropic. See [Asking a model](docs/cli.md#asking-a-model).
- An npm upgrade that changes no file your project uses is `proven`, without entry points, an install or
  tests. Flama reads your imports and the packages that depend on the upgraded one, and follows them into
  both versions.
- `flama check` judges only what your application runs. Development dependencies are named as
  `not checked` and have no part in the verdict. A pull request that changes nothing else exits `0`.
- Fixed a false "merge": when a pull request also changes a lockfile in another folder, such as
  `docs/package-lock.json`, the run asks for a review and names it. Only the compared lockfile was read,
  and the other one passed because it has the same name.
- A first step for Python: `flama check` lists the packages that a pull request changes in `uv.lock`,
  without installing anything. `app-usage` and `api-surface` can compare two versions from their source,
  but Flama cannot download Python packages yet, so every package is still `inconclusive`.
- An upgrade whose two versions contain the same code is `proven`, without entry points, an install or
  tests. Many small releases only change a version number, comments or a readme.
- `FLAMA_CACHE_DIR` is checked at startup. An empty or relative value, a file or a dangling link is an
  error with exit code 2. `~` is expanded, and a folder that Flama creates is readable only by you.
- Projects whose `tsconfig.json` links others through `references`, such as new Vite projects and
  monorepos, are type-checked: each linked project with its own options. A linked project that cannot
  be read is named, and the check is `unknown` unless another one shows a break.
- A package whose types hold a namespace that exports itself, such as `postcss` 8.5.35 and `iconv-lite`
  0.7.4, can be compared again. The API check ended with "Maximum call stack size exceeded".
  Interfaces that such a namespace lists are now compared too.
- Fixed a false `breaking`: a function that became a constant holding the same function, as in
  `@vitejs/plugin-react` 6.4.0, is compared by how it is called.
- Fixed a false `breaking`: when a package gives the same file a second public path, as `minimatch`
  11.0.30 does with `./raw`, its exports are no longer reported as gone from the first one. A second
  path that disappears is now reported.
- Installing the copies of a pull request no longer starts a program that its `.npmrc` names as `git`.
  `--ignore-scripts` does not cover that.
- Groundwork for Python and .NET: Flama can ask a small helper, written in the language it reads, for
  facts about code. The one for .NET finds what an upgrade breaks, with the compiler of the .NET SDK.
  The one for Python follows each use of a package through the source of both versions.
  The checks for .NET are written on top of that: whether the project still compiles, which calls now
  reach another method, and whether other installed packages still find what they need. No ecosystem
  runs them yet. See [Adding an ecosystem](docs/adding-an-ecosystem.md).
- `app-usage` reads the project's source files once per pull request instead of once per package. In a
  project with 3,177 source files that was about 10 seconds for every changed package.
- When `build-test` fails and the pull request changes several packages, the report now says that they
  were tested together and that the failure does not show which one caused it.
- `pnpm-lock.yaml` is read: the changed packages come from pnpm's own lockfile, v6 (pnpm 8) and v9
  (pnpm 9+), workspaces and peer-suffixed variants included. With no `--lockfile` the repository
  decides which lockfile the run reads, `package-lock.json` first, and a lockfile version Flama does
  not read makes the run `inconclusive` with the reason rather than "no changes".
- `pr-contents` allows only the lockfile that Flama compares to change. In a repository with two, a
  change in the other one is a review, because nothing looked at it.
- The six checks that read the application's installed tree — `type-compile`, `app-usage`,
  `build-test`, `reachability`, `build-output` and `coverage` — answer `unknown` in a pnpm run, with
  the reason: Flama only knows how to install npm's tree, and will not pass or fail on a tree it did
  not look at.

## 0.2.0 (2026-12-28)

The first version on npm.

- `coverage` no longer counts npm's own copy of a package as code your tests ran. For packages npm
  ships itself, such as `semver`, `chalk` or `debug`, an upgrade could come out `tested` when the
  tests never ran it.
- Fixed a false `breaking`: when a function only takes fewer arguments than before, it now counts as
  broken only if the project passes one of those arguments, or if its calls cannot be read.
- Fixed false type errors in projects that use `paths` or `types` in `tsconfig.json`: the two copies
  being compared could read files and types from the project's own folder.
- Projects with npm workspaces: the base version now gets the base branch's `package.json` in every
  workspace, not only in the root. Before, it often did not install and the answer was `inconclusive`.
- `build-test` also runs the project's own lint and type-check scripts on both versions. One that
  passes on the base branch and fails on the pull request makes the upgrade `breaking`.
- An install that fails only on the pull request says why, and is `breaking` only when the packages
  are the cause. A lost connection no longer counts as a break.
- A project without tests, or with failing ones, still has its install, build, lint and type check
  compared.
- `build-test` also loads the packages the project imports on both versions, without network. One that
  loads on the base branch and not on the pull request makes the upgrade `breaking`. This needs Linux
  with user namespaces, which GitHub's runners block by default; without them nothing is loaded.
- `type-compile` reads the two versions one after the other, each in a process of its own. Large
  projects need less than half the memory, and one that still runs out, or takes over five minutes,
  makes that check `unknown` instead of ending the run without a report.
- Fixed types reported as changed only because the two versions were read in different folders.
- A pull request that passes with flying colours now gets the line `This PR is flama`, in the report
  and in the GitHub Actions summary. Run `flama init` again to update the workflow's summary.

## 0.1.0 (2026-12-27)

First public version, on GitHub only.

- `flama check` checks every package a branch changed in `package-lock.json`.
- `flama verify` compares the public API of the installed and a target version.
- `flama init` sets up a GitHub Actions workflow and a starter policy.
- `flama audit` compares recorded decisions with what happened afterwards.
