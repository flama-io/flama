# How Flama checks TypeScript apps

A dependency upgrade in JavaScript changes code. In TypeScript it can change something else too:
what the compiler accepts. An export that disappears, a parameter that tightens, a type that loses a
member — none of that is visible to `npm test` if the app never imports the symbol, and none of it is
a runtime break either, so a build-and-test check cannot see it.

Flama answers that second question with the **type-compile** check: it compiles your app against
both ends of the upgrade and reports what the compiler says on the new side that it did not say on
the old one. This page explains what it checks, what each answer means, and every case where it
answers `inconclusive` instead.

## Running it

From the app's repository, the whole invocation is one command — there is no TypeScript flag to add:

```console
$ flama check --base main
```

`--base` names the git ref the lockfiles are compared against (`main` in this example). The run
prints a verdict per changed package and exits with one code for the whole run; _Exit codes_ below
says what each of the four codes means for a TypeScript app.

## There is nothing to turn on

`flama check` has no TypeScript flag and no TypeScript setting. It reads your tree and decides:

- Your app is a TypeScript app when it has a `tsconfig.json`, or at least one TypeScript source file
  of its own.
- The TypeScript source extensions are **`.ts`**, **`.tsx`**, **`.mts`** and **`.cts`**.
- A lone `.d.ts` file does not make an app: a declaration file on its own is not source the app runs.
- `node_modules` and build output are never app source, wherever they sit.

A JavaScript app is checked by the same command with the same flags; it simply has no compile
comparison to make, and the check says so rather than passing quietly.

## Which project it checks

The app is the directory you run `flama check` from. Flama looks there, then in the parent
directories, for the nearest `tsconfig.json`, and uses that file — not a default it invented — to
decide which files are the app's source and how its imports resolve:

| What the config holds               | What Flama does with it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `include`, `exclude`, `files`       | They decide the source list. A file the app does not compile is not Flama's business.                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `paths` (with or without `baseUrl`) | Import shortcuts such as `@/orders` or `@scope/orders` resolve the way they do for the app. Without a `baseUrl` they are read against the config's own directory.                                                                                                                                                                                                                                                                                                                                                                                            |
| `extends`                           | The options come from the file it extends, and that file is followed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `references`                        | Each linked project is checked as a project of its own — its own `tsconfig.json`, its own options, its own `include` — the way `tsc -b` builds them, and the findings are joined. A reference may not leave the app directory, a cycle is followed once, and a project that holds no files of its own (a Vite root's `"files": []`) links onward and is not compiled. A break is reported in the file it is in, under the config that sees it. A reference that cannot be read makes the check `inconclusive` unless another project already showed a break. |
| `compilerOptions`                   | Applied as they are, including `strict`, `jsx` and `moduleResolution`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

Two things it deliberately does **not** do:

- It never runs the TypeScript your app ships. The compiler it uses is the one bundled with
  Flama, even when `node_modules/typescript` exists and is a different version.
- It never emits. Nothing is written into your tree, and a project whose `outDir` points into your
  repository is still untouched.

Parsing is all that happens: no `tsconfig.json` is executed, and no plugin or `extends` target is
loaded as code.

## What it does

For each changed package, the check compares the app compiled twice:

1. The working tree is copied into two throwaway directories under the OS temp directory. `node_modules`
   and `.git` are not copied.
2. The base copy is given the **base ref's** `package.json` and lockfile; the working copy keeps the
   pull request's. Only the dependencies differ.
3. Each copy is installed with `npm ci --ignore-scripts --no-audit --no-fund`. Lifecycle scripts never
   run here — this comparison needs the package files, not a compiled native module — so
   `FLAMA_ALLOWED_INSTALL_SCRIPTS` does not apply to it.
4. The app is compiled on both sides with Flama's own compiler, and the two diagnostic lists are
   diffed, position by position.

The comparison is the most expensive thing `check` does, so it runs **once per pull request**, not once
per package: every changed package asks the same question of the same working tree at the same base
ref, and the first one to ask pays for the two installs. The whole comparison has a 30-minute limit,
and each install a 10-minute one.

## What the answers mean

| What the compiler says                                       | Reported as                                                                                                                                                           |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A new error on the PR side that the base side did not have   | **breaking.** `the upgrade introduced N new TypeScript error(s) in this app`                                                                                          |
| An error that is in the app before **and** after the upgrade | **information.** "already there … so it is not what the upgrade did"                                                                                                  |
| A declaration's type changed, with no new error              | **information.** `the type of X changed without a new error: old → new`                                                                                               |
| New errors, none of them linkable to the changed package     | **pass** for this package, with the count stated: `N new TypeScript error(s) after the upgrade, none of them linked to <package>`. Other checks still have their say. |
| No new error at all                                          | **pass.** `no new TypeScript error after the upgrade`                                                                                                                 |

A pre-existing error is not forgiven, it is _not attributed_: it was in the app before this pull
request, so it is not the upgrade's doing, and reporting it as a break would send every human to
debug somebody else's code. It is printed, so you can see it.

## Which compiler it uses

Flama compiles with the TypeScript that `ts-morph` bundles — a vendored copy inside
`@ts-morph/common`, reporting itself as **TypeScript 6.0.2** in the build this guide was written
against (check `package-lock.json` for the version your copy pins) — and that version is the one in
the report's meaning, not your app's:

- Your `node_modules/typescript` is ignored, on purpose. A dependency pull request must not be able
  to change the compiler that judges it, and a fake or broken `typescript` in the tree is not
  allowed to make the check pass or fail.
- A new compiler can add diagnostics, change a message, or fix a false positive. Upgrading
  Flama can therefore change the error list for an app whose code did not change at all. That is
  why the comparison is base-against-PR **inside one run and one compiler**: a difference is
  something the upgrade did, never something the compiler did.
- If the app needs a compiler newer than the bundled one to parse its syntax, the file is reported as
  unparsable rather than guessed at (see the table below).

## Type-only packages

Some packages ship declarations and no runtime code: `@types/*`, a generated client that only emits
`.d.ts`, a package whose `main` points at nothing. Flama decides this **from the contents** —
declaration files present and no runnable JavaScript — not from the name, because recognising them by
name is wrong in both directions.

What follows:

- Nothing was removed from anything that runs, so "the upgrade removed the code" is not a finding.
- A missing runtime file is expected, never a warning.
- A changed or removed _type_ is breaking **only** when it stops the app compiling. Otherwise it is
  information: the surface moved, the app did not. That is the one place a type change stays a
  surface change and is not escalated.

The check also links declarations to the names the app writes, so a compile error is pinned on the
right package: `@types/express` is `express`, `@types/mime__types` is `@mime/types`, and `@types/node`
is `node:fs`, `fs`, `Buffer`, `process`. Without those links an error caused by `@types/node` gets
pinned on whichever package was looked at first.

When both versions of a changed package are type-only **and** the compile comparison ran with no new
error, the API-surface check reports the change as `pass` with the evidence

> `orders-types 2.0.0 is a type-only package: 2 exported declarations changed (Order, OrderStatus),
and the app compiles against the new version with no new error — information, not a break`

Anything the answer could not be established for — a version that could not be resolved, a comparison
that did not finish — keeps the surface change at face value: "no compile error" that was never
observed is not evidence of anything.

## When it answers `inconclusive`, and what fixes it

Flama never reports a pass for something it did not check, so anything it cannot answer comes
back `inconclusive` with a reason that says how to fix it. Every TypeScript-related reason, as the
code states it:

| Reason you see, as the code states it                                                                                                                                                                                                                                                                       | What to do                                                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `the app has TypeScript source but no tsconfig.json, so which files are its source and how \`@/...\` imports resolve is unknown`                                                                                                                                                                            | Add one (`npx tsc --init`) that includes your source directory. Without it, Flama would have to guess your source list.                                                                       |
| `tsconfig.json is not valid JSON: …`                                                                                                                                                                                                                                                                        | Fix the file. A `tsconfig.json` may hold comments and trailing commas and nothing else a plain parser refuses.                                                                                |
| `has a setting TypeScript refuses: … (TSxxxx); fix it, because the app's project cannot be read until then`                                                                                                                                                                                                 | Fix that setting. Until the config can be read, the app's project cannot.                                                                                                                     |
| `does not exist, though \`extends\` names \`X\` — create it or point \`extends\` at a config that exists; until then the inherited compiler options and \`paths\` are unknown`                                                                                                                              | Create the file, or point `extends` at a config that exists. Until then the options and `paths` it inherits are unknown.                                                                      |
| `cannot be read: …. Its \`extends\` names …`                                                                                                                                                                                                                                                                | The target exists but is not a readable config (a directory, or unreadable). Fix it.                                                                                                          |
| `a project reference to \`X\` has no readable \`tsconfig.json\` there — Flama cannot read that project's types, so it cannot say what it makes of this app's`                                                                                                                                               | Create that project's `tsconfig.json`, or point `references` at a project that exists. Until it can be read, that project's files go unchecked.                                               |
| `a project reference to \`X\` sits outside the app directory, where Flama compiles this directory's files only`                                                                                                                                                                                             | Run the check in a directory that holds both projects, so the linked one is compiled with its own sources.                                                                                    |
| `<config reason> — this project was not type-checked at all, so what the projects that were read say is only part of the app`                                                                                                                                                                               | Fix that project's `tsconfig.json`. The projects that could be read were still checked, and a break in one is reported; what is missing is everything the unread project would have said.     |
| `the project that reference reaches was not type-checked at all, so what it contributes stays unjudged`                                                                                                                                                                                                     | Same: the project that could not be read is the one to fix.                                                                                                                                   |
| `<config reason> — the app was compiled anyway, but without the options and \`paths\` this file inherits, so what the check says about the app is only part of it`                                                                                                                                          | Fix the `extends` the config names. The app was checked, so its break is reported, but under fewer options than it says — a pass there is not a pass over what the app declares itself to be. |
| `the project linked at \`packages/beta\` holds more source files, or larger ones, than Flama will read, so its list of sources is incomplete — take the generated files out of the tree, or raise the limit — this project went unchecked, so what the projects that were read say is only part of the app` | Take generated files out of that project's tree, or tighten its `include`. Its files were not checked, so what the other projects say is only part of the app.                                |
| `no node_modules directory was found at or above the app, so its imports cannot resolve and every import would be reported as broken`                                                                                                                                                                       | Install the app's dependencies first.                                                                                                                                                         |
| `TypeScript cannot parse this file: … (TSxxxx); nothing in it was checked`                                                                                                                                                                                                                                  | Fix the syntax, or take the file out of the project. Usually the file needs a newer compiler than the one Flama ships.                                                                        |
| `could not be parsed (…); nothing in it was checked` / `could not be read (…); it stays listed as app source, but nothing in it was checked`                                                                                                                                                                | Fix the permissions or the encoding of that file.                                                                                                                                             |
| `the app holds more source files, or larger ones, than Flama will read, so this list of app sources is incomplete — take the generated files out of the tree, or raise the limit — an answer about part of an app is not an answer about the app`                                                           | Take generated files out of the tree, or tighten `include`. The limits are 4000 source files and 2 MB per file (`MAX_SOURCE_FILES`, `MAX_FILE_BYTES` in `src/core/app-usage.ts`).             |
| `there is no package-lock.json or npm-shrinkwrap.json in the working tree, so \`npm ci\` has nothing to install from`                                                                                                                                                                                       | Commit a lockfile. Without one there are no two sides to compile.                                                                                                                             |
| `the base ref's package-lock.json could not be read: …` / `the base ref's package.json could not be read: …`                                                                                                                                                                                                | The base ref is unavailable or the file is not in it — check `--base`.                                                                                                                        |
| `the base side's install did not succeed (exit …, timed out: …)` / `the base side's install timed out after …ms`                                                                                                                                                                                            | The base version does not install in a clean tree. Fix that first; nothing can be compared against a side that did not install.                                                               |

The reason is printed once as the check's evidence — `the app could not be type-checked on both sides:
<first reason>` — and again in full under it.

A project that could not be read does not by itself hide a break. If one project of the monorepo
reports a new error and another's config could not be read, the check is a **fail** naming the file
and the config the error came from, with the unread project stated beside it:

> `the upgrade introduced 1 new TypeScript error in this app, and 1 project of the monorepo could not be read`

It is only a clean run over part of the app that comes back `inconclusive`, because no new error
over part of the app is not the same as no new error.

One case is **not** an `inconclusive`: an app with no TypeScript source and no `tsconfig.json` has
nothing to compile, and the check reports `pass` with `this app has no TypeScript, so there is nothing
to compile` rather than claiming a verification it did not do. A JavaScript app is checked by the same
command with the same flags; it simply has no compile comparison to make.

## Exit codes

`flama check` exits with one code for the whole run:

| Code | Verdict        | What it means for a TypeScript app                                                                                                                                          |
| ---- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | `merge`        | Nothing changed, or every check passed — no new compile error.                                                                                                              |
| `1`  | `breaking`     | The app stopped compiling with the new version: a new TypeScript error.                                                                                                     |
| `2`  | `inconclusive` | The compile comparison could not run or could not answer, or the run failed.                                                                                                |
| `3`  | `review`       | Nothing is broken and nothing is inconclusive, but a human should still look: code the tests did not run, a capped decision (report-only), or a contents gate that refused. |

The type-compile check never produces `3` on its own: its answers are `1` (a new error), `2` (it
could not run) or information that does not decide the exit. A `3` on a TypeScript run comes from
one of the other checks.

A pre-existing error and a type change with no new error are never `1`: information is printed and
does not decide.

## Three real runs

Every block on this page is real output — one command, run against a real
repository with a real `package-lock.json`, printed by the run exactly as it
prints it. They come from the two end-to-end suites that build a repository like
the one described above:

| Block                                 | Where the repository comes from                                                  | Reproduce with                                          |
| ------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------- |
| A removed function, used by the app   | `tests/fixtures/app-pair/typescript` upgraded to `left-pad` 2.0.0                | `npx vitest run src/check-app-pair.test.ts -t "guide"`  |
| A break that only exists in the types | `tests/fixtures/type-only-v1`/`-v2` and a TypeScript app that uses `OrderStatus` | `npx vitest run src/check-type-only.test.ts -t "guide"` |
| A type change that broke nothing      | the same fixture pair, and an app that still compiles                            | `npx vitest run src/check-type-only.test.ts -t "guide"` |

Each of those tests reads the block out of this file and checks it line for line
against what the command printed, so a line here that no run printed fails the
suite. The `…` lines are the only editing: a run prints more checks and more
reasons than an example needs, and those lines are replaced by `…`. Nothing else
is rewrapped, reworded or dropped.

The commands are `flama check --base HEAD` in a repository with one changed
package, against a loopback registry that serves the fixture versions; that is
what the suites set up, and it is the same command you would run on a pull
request.

### A removed function, used by the app

The app imports `pad` and `trim`. `left-pad` 2.0.0 dropped `trim` from both its
runtime and its declarations, and the app is type-checked against the upgrade:

```text
1 changed package since HEAD

left-pad 1.0.0 -> 2.0.0 [node_modules/left-pad]
  ✗ api-surface: left-pad 2.0.0 breaks 1 export (trim), and the project uses trim at src/app.ts:1
  ✗ type-compile: the upgrade introduced 1 new TypeScript error in this app
      ! type-compile: the upgrade introduced a new TypeScript error: Module '"left-pad"' has no exported member 'trim'. (TS2305) at src/app.ts:1:15 (src/app.ts:1)
          - left-pad changed pad: (value: string, width: number) => string → (value: string, width: number) => string, declared in node_modules/left-pad/index.d.ts
  …
  breaking — review
…
PR verdict: breaking — review (exit 1)
```

Three things are worth reading here. The error is reported with the compiler's
own code and position — `TS2305` at `src/app.ts:1:15` — and not paraphrased. The
`-` line under it says which package the error was put down to. And the run
exits `1`, because an app that no longer compiles is a break.

The symbol named on that `-` line is the one the reason picked to describe the
change, and it is not always the symbol the error is about: `trim` is gone, so
there is no _new_ type for it to report, and the reason falls back to a symbol
the upgrade did change — which is why both sides of the arrow read the same here.
The signature genuinely did not move; what moved is that `trim` is not there any
more, and `api-surface` above says exactly that.

### A break that only exists in the types

`orders-types` ships declarations and no code. Version 2.0.0 removed
`OrderStatus` from them. This is a TypeScript app, so the question the tool asks
is not "did the surface move" but "does the app still compile":

```text
1 changed package since HEAD

orders-types 1.0.0 -> 2.0.0 [node_modules/orders-types]
  ✗ api-surface: orders-types 2.0.0 breaks 2 exports (Order, OrderStatus), and the project uses OrderStatus at src/orders.ts:1
  ✗ type-compile: the upgrade introduced 1 new TypeScript error in this app
      ! type-compile: the upgrade introduced a new TypeScript error: Module '"orders-types"' has no exported member 'OrderStatus'. (TS2305) at src/orders.ts:1:15 (src/orders.ts:1)
          - nothing at src/orders.ts:1:15 resolved to a package — the symbol the error names does not exist any more — and the statement imports "orders-types", a module orders-types declares
  …
  breaking — review
…
PR verdict: breaking — review (exit 1)
```

Same exit code, same shape as the run above — and it is the right answer for a
package that has nothing at runtime. A package with code that lost an export is
broken on its own; this one is only broken if something using it stops
compiling, and something did.

### A type change that broke nothing

The same fixture pair again, but this app takes only what 2.0.0 kept: it imports
`OrderLine` and never mentions `Order` or `OrderStatus`. The declarations moved
all the same — `Order.total` and `OrderStatus` are gone in 2.0.0 — and the app
still compiles.

```text
1 changed package since HEAD

orders-types 1.0.0 -> 2.0.0 [node_modules/orders-types]
  ✓ api-surface: orders-types 2.0.0 is a type-only package: 2 exported declarations changed (Order, OrderStatus), and the app compiles against the new version with no new error — information, not a break
  ✓ type-compile: no new TypeScript error after the upgrade
  …
  inconclusive — review
    - pass api-surface: orders-types 2.0.0 is a type-only package: 2 exported declarations changed (Order, OrderStatus), and the app compiles against the new version with no new error — information, not a break
    - pass type-compile: no new TypeScript error after the upgrade
  …
PR verdict: inconclusive — review (exit 2)
```

Both TypeScript answers are `✓`, which is the point: a type change that broke
nothing is reported as what it is — information — and it did not make the run
fail. The exit code is `2` because this fixture app installs nothing, so
`app-usage` and the rest have no `node_modules` to look at and answer
`inconclusive` (their reason is in the table above). That is the fixture's shape,
not the TypeScript answer.

The two cases that stay inside one package — an error that was already there
before the upgrade, and a type that changed with nothing broken — are not shown
above because every run that prints them also prints one of the two blocks.
They are both `information`, so neither fails the run, and each prints one
finding:

- `already there: <the compiler's error> — this error is in the app before and
after the upgrade, so it is not what the upgrade did`
- `the type of <name> changed without a new error: <old type> → <new type>`

The pass line then says how many errors were already there —
`no new TypeScript error after the upgrade (1 error already there)` — and both
findings are pinned in `src/core/check-type-compile.test.ts`.

## What this does not do

- **TypeScript inside Vue, Svelte or Angular single-file components.** A `.vue` or `.svelte` file is
  not TypeScript source: the `<script>` block inside it is not compiled, and types used only there
  are not checked. Plain `.ts`/`.tsx` files are.
- **Suggesting or applying a fix.** Flama reports the error, its position and the declaration it
  came from. It does not propose a migration, edit your code, or write anything into your tree.
- **Checking the compiler upgrade itself.** When a pull request changes the `typescript` dependency,
  the type-compile check compares the app under **one** compiler — the bundled one — on both sides, so
  it cannot say what a newer TypeScript would do to the app. The `typescript` change is still checked
  as an ordinary package change: API surface, build and tests, trust.

## Related

- [`flama check`](cli.md#flama-check) — the command, its flags and its exit codes
- [The checks](checks.md) — every check `flama check` runs
- [Running Flama as a GitHub Action](github-action.md) — how the run is wired into a pull request
