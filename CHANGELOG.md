# Changelog

Notable changes to Flama. The format follows [Keep a Changelog](https://keepachangelog.com), and
versions follow [Semantic Versioning](https://semver.org). Before 1.0, a minor version may contain
breaking changes.

## Unreleased

First public version.

- `flama check` checks every package a branch changed in `package-lock.json`.
- `flama verify` compares the public API of the installed and a target version.
- `flama init` sets up a GitHub Actions workflow and a starter policy.
- `flama audit` compares recorded decisions with what happened afterwards.
