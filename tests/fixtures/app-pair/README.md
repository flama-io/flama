# The `app-pair` fixtures

Two small applications that do the same thing — one written in JavaScript, one
in TypeScript — over the same local package, so a dependency upgrade can be run
through `flama check` twice and the two answers compared.

They exist because a check that has only ever seen one language can look correct
while quietly answering a different question in the other. The pair makes that
visible: every check has to give the same verdict, decision and exit code for
both apps, and the status of every check, with two exceptions that come from the
same cause — `type-compile` asks a compiler, and `app-usage` carries that
compiler's answer for a TypeScript app, so only those two may answer
differently, and only where the typecheck explains it.

## Layout

```
packages/left-pad-1.0.0/   the package both apps start from; exports pad and trim
packages/left-pad-2.0.0/   the same package upgraded; trim is gone
javascript/                the app in JavaScript, with build and test scripts
typescript/                the same app in TypeScript, with the same scripts
```

Both apps depend on `left-pad` and nothing else, so what changes between them is
the language, not the dependency graph. Each app's `build` and `test` scripts
mean the same thing on both sides.

## Running them by hand

Each app resolves `left-pad` through npm. Without a registry to reach, the link
below is what `npm ci` would have created:

```sh
cd tests/fixtures/app-pair/javascript
mkdir -p node_modules
ln -s ../../packages/left-pad-1.0.0 node_modules/left-pad
npm run build && npm test
```

The TypeScript app needs a compiler and Node's type definitions next to it:

```sh
cd ../typescript
mkdir -p node_modules/@types
ln -s ../../packages/left-pad-1.0.0 node_modules/left-pad
ln -s "$REPO/node_modules/typescript" node_modules/typescript
ln -s "$REPO/node_modules/@types/node" node_modules/@types/node
npm run build && npm test
```

where `$REPO` is the checkout this file lives in. `npm ci` would put both of
those here anyway; the links only stand in for it so the fixtures need no
network. `src/app.ts` and `test/app.test.ts` compile to `lib/`, so the app's own
test runs against build output, and `sourceMap` is on.

`lib/` is generated output, so it is not in the repository: the fixture
`.gitignore` keeps it out, and a check run sees a tree with no build output in
it, the way a checkout does. When a run does leave output on disk, the file and
line a check reports for it go through `src/core/source-position.ts`, which maps
a generated position back to the source position its map names. `app-usage` is
the check that uses it — the only one that reports a position read out of the
app's own files — and the top of that module says why the build-test, coverage
and build-output checks do not.

## The upgrade

Pointing `node_modules/left-pad` at `packages/left-pad-2.0.0` is the upgrade:

```sh
rm node_modules/left-pad
ln -s ../../packages/left-pad-2.0.0 node_modules/left-pad
```

The TypeScript app then fails to compile with `Module '"left-pad"' has no
exported member 'trim'`, and the JavaScript app fails its test with `The
requested module 'left-pad' does not provide an export named 'trim'`. Same
upgrade, same break, two different languages reporting it.
