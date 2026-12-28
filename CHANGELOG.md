# Changelog

Notable changes to Flama. The format follows [Keep a Changelog](https://keepachangelog.com), and
versions follow [Semantic Versioning](https://semver.org). Before 1.0, a minor version may contain
breaking changes.

## Unreleased

- `pnpm-lock.yaml` is read: the changed packages come from pnpm's own lockfile, v6 (pnpm 8) and v9
  (pnpm 9+), workspaces and peer-suffixed variants included. With no `--lockfile` the repository
  decides which lockfile the run reads, `package-lock.json` first, and a lockfile version Flama does
  not read makes the run `inconclusive` with the reason rather than "no changes".
- The six checks that read the application's installed tree — `type-compile`, `app-usage`,
  `build-test`, `reachability`, `build-output` and `coverage` — answer `unknown` in a pnpm run, with
  the reason: Flama only knows how to install npm's tree, and will not pass or fail on a tree it did
  not look at.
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

## 0.1.0 (2026-12-27)

First public version.

- `flama check` checks every package a branch changed in `package-lock.json`.
- `flama verify` compares the public API of the installed and a target version.
- `flama init` sets up a GitHub Actions workflow and a starter policy.
- `flama audit` compares recorded decisions with what happened afterwards.
