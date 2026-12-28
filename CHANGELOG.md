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

## 0.1.0 (2026-12-27)

First public version.

- `flama check` checks every package a branch changed in `package-lock.json`.
- `flama verify` compares the public API of the installed and a target version.
- `flama init` sets up a GitHub Actions workflow and a starter policy.
- `flama audit` compares recorded decisions with what happened afterwards.
