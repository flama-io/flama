# How Flama checks TypeScript apps

The same way as JavaScript apps, with the same command. There is no flag and no setting. Flama reads your
source and the published code of both versions. It does not install or compile your project.

## What it reads

- **Your source files.** Your app is a TypeScript app when it has a `tsconfig.json` or a `.ts`, `.tsx`,
  `.mts` or `.cts` file of its own. The nearest `tsconfig.json` decides which files are source (`include`,
  `exclude`, `files`, `extends`, `references`) and how short imports such as `@/orders` resolve.
- **Not build output.** A use that is only found in compiled files is reported at its place in the source,
  through the source map. Without a map the answer is `inconclusive`.
- **The package's type declarations.** They tell which exports, parameters and types changed.

## What the answers mean

| What changed                                                | Answer                                    |
| ----------------------------------------------------------- | ----------------------------------------- |
| Nothing that your project uses                              | `proven`                                  |
| A name that you import is gone, also when it is only a type | `breaking`, with the file and line        |
| The signature or type of something that you use             | `inconclusive`: it may still fit your use |

Flama does not decide the last case because it does not run a type checker. Your own CI does if it runs
`tsc`, and [`--review`](cli.md#asking-a-model) can read the use.

Type packages count under the name you import: `@types/express` is `express`, and `@types/node` is
`node:fs`, `Buffer` and `process`. When only development dependencies need them, they are
[not checked](checks.md#development-dependencies).

## Real reports

The tests compare these blocks with what the command prints. `…` stands for lines left out.

### A removed function

The app imports `pad` and `trim`, and `left-pad` 2.0.0 has no `trim`:

```text
1 changed package since HEAD

left-pad 1.0.0 -> 2.0.0 [node_modules/left-pad]
  …
  ✗ api-surface: left-pad 2.0.0 breaks 1 export (trim), and the project uses trim at src/app.ts:1
  …
PR verdict: breaking — review (exit 1)
```

### A break that only exists in the types

`orders-types` has declarations and no code. Version 2.0.0 has no `OrderStatus`, and the app imports it:

```text
1 changed package since HEAD

orders-types 1.0.0 -> 2.0.0 [node_modules/orders-types]
  …
  ✗ api-surface: orders-types 2.0.0 breaks 2 exports (Order, OrderStatus), and the project uses OrderStatus at src/orders.ts:1
  …
PR verdict: breaking — review (exit 1)
```

### A type change that broke nothing

The same upgrade, in an app that imports only `OrderLine`:

```text
1 changed package since HEAD

orders-types 1.0.0 -> 2.0.0 [node_modules/orders-types]
  …
  ? api-surface: orders-types 2.0.0 breaks 2 exports (Order, OrderStatus), and whether that affects the project could not be decided: the project does not name what changed, but an export it does use may depend on it
  …
PR verdict: inconclusive — review (exit 2)
```

## What this does not do

- **Vue, Svelte and Angular components.** Flama does not read the script inside them. When one names the
  package, the answer is `inconclusive`.
- **Upgrades of the compiler itself.** Flama does not say what a newer `typescript` would report in your
  project.

## Related

- [`flama check`](cli.md#flama-check): the command, its flags and its exit codes
- [The checks](checks.md): every check that `flama check` runs
- [Running Flama as a GitHub Action](github-action.md)
