# Roadmap

What we plan to work on, in rough order. There are no dates. To discuss an item or suggest one, open
an issue.

## First release

- Publish `@flama-io/cli` to npm with provenance.
- Try Flama on real pull requests in public repositories and publish the results, wrong ones included.

## More JavaScript and TypeScript projects

- Read `pnpm-lock.yaml` and `yarn.lock`.
- Support monorepos that use TypeScript project references.
- Install, build and test once per pull request instead of once per changed package.

## More languages

- Python: `uv.lock` is read and its changes reported. Nothing is checked yet, so every check answers
  `unknown`. Then others by demand. Each one is an
  [ecosystem](docs/adding-an-ecosystem.md): the verdicts, policy and report stay the same.

## Hardening

- Finish the protections marked _Not implemented yet_ in the [security model](docs/security-model.md).

## Not planned

- Merging pull requests, or changing your dependencies for you.
- A vulnerability database. Use Flama next to `npm audit`, Dependabot, Renovate or Snyk.
