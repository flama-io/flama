# Contributing to Flama

## Good ways to help

- **Report a wrong verdict.** An upgrade that Flama passed and that broke your project is the most
  useful report there is. A false alarm comes second.
- **Fix something.** Issues labelled `good first issue` are small and self-contained.
- **Add support for a package manager or language.** Open an issue first, then read
  [Adding an ecosystem](docs/adding-an-ecosystem.md).

For anything larger than a bug fix, please open an issue before you write the code.

## Set up

You need Node.js 22.13 or later and git.

```bash
git clone https://github.com/flama-io/flama.git
cd flama
npm install
npm run build
npm link        # optional: puts `flama` on your PATH
```

## Before you open a pull request

```bash
npm run lint
npm run format:check
npm run typecheck && npm run typecheck:tests
npm test             # unit and integration tests
npm run test:real    # real upgrades of real packages, offline
```

CI runs the same commands on Node.js 22 and 24.

- Put tests next to the code as `*.test.ts`. A bug fix needs a test that fails without it.
- If you change a flag, an exit code or the report, update `docs/` in the same pull request.
- Use [Conventional Commits](https://www.conventionalcommits.org) for pull request titles, such as
  `fix: read overloads of default exports`. Pull requests are squashed.

The packages in `tests/fixtures/real/` are pinned byte for byte. If you change one on purpose, run
`npm run pin:fixtures`.

## The rule that decides reviews

**Never report a pass for something that was not checked.** A timeout, a crash, an empty result or a
file that could not be read is `unknown`, with a reason that says what to do. A change that makes
Flama more convenient by guessing will not be merged.

## Conduct

Everyone taking part is expected to follow the
[code of conduct](https://github.com/flama-io/.github/blob/main/CODE_OF_CONDUCT.md).
