# Releasing

For maintainers.

1. In a pull request, set the version with `npm version <version> --no-git-tag-version` and move the
   _Unreleased_ notes in `CHANGELOG.md` under it.
2. After it is merged, tag the commit on `main` and push the tag:

   ```bash
   git tag v0.2.0
   git push origin v0.2.0
   ```

`.github/workflows/release.yml` checks that the tag matches `package.json`, runs the tests, publishes
to npm and creates the GitHub release. It uses npm trusted publishing, so there is no npm token to
store or leak, and npm attaches provenance to the package.

## First release only

npm can only trust a workflow for a package that already exists. Before pushing the tag, publish
`0.2.0` by hand from a clean checkout of `main` with `npm ci && npm publish`. The workflow sees that
the version is there, and only creates the GitHub release. Then add a trusted publisher in the package
settings on npmjs.com: organisation `flama-io`, repository `flama`, workflow `release.yml`,
environment `npm`.

## Website

The site is not deployed by CI. From an up-to-date `main`, with access to the Cloudflare account:

```bash
cd website
npm ci
npm run deploy
```

This publishes to <https://flama.io>. `website/wrangler.jsonc` holds the route.
