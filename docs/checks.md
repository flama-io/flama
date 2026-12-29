# The checks

`flama check` runs these checks on every package a pull request changed and your application can run. Each one answers `pass`,
`fail` or `unknown`. A check that cannot answer says `unknown` and gives the reason. It never counts as a pass.

| Check             | Question                                                                    |
| ----------------- | --------------------------------------------------------------------------- |
| `pr-contents`     | Does the pull request change only what a dependency update may change?      |
| `lockfile-source` | Does the lockfile install the package that the registry publishes?          |
| `install-scripts` | Does the new version add or change a script that runs when it is installed? |
| `reachability`    | Is the code the same, or does your project use nothing that changed?        |
| `api-surface`     | Did something you use disappear or change its signature?                    |
| `app-usage`       | Do your own imports of the package still work?                              |

They run in this order. When `reachability` proves that both versions contain the same code, there is
nothing left to ask, and the checks after it do not run. Only a proof can `merge`: when code that you use
changed and no check finds a break, the answer is `inconclusive`, and
[a model can review it](cli.md#asking-a-model).

## When a run ends early

A run that dies half way through still owes a report, and a check that cannot finish still owes an
answer. The rules cover it, and the gap between what they promise and what they can guarantee is
stated rather than hidden:

- **Every check runs under a budget.** A check may take at most five minutes by default, and at most
  the heap this machine actually gives Node minus 10% headroom — or the number `FLAMA_CHECK_MEMORY_MB`
  names, for a container whose memory limit is far below what Node reports (see
  [Configuration](configuration.md)). A check that crosses either limit is reported `unknown` with
  the reason, and its JSON result carries an `overrun` field — `"timeout"` or `"memory"` — so a
  machine reader does not have to parse the sentence. JavaScript gives no way to stop a running
  function, and a check that reaches the runtime's own memory ceiling is aborted by the runtime,
  which runs no handler at all; so the budget is the first line rather than the last, and a check
  that overruns keeps running in the background with its answer never reported. A check that
  overran its budget has not been checked, and says so.
- **The memory budget covers flama's own process**, which does all the work. If the kernel kills it, no
  handler runs: the finished answers survive in the journal file whose path was printed on stderr when the
  run started, and the report is not printed. `FLAMA_CHECK_MEMORY_MB` is a heap budget, not a limit on the
  container.
- **Every result is written down as it is earned.** Each check's answer is appended to a journal
  file the moment it finishes, so a run that dies mid-way still leaves the answers of the checks
  before it. The journal is thrown away — file and folder — when the run finishes normally, and its
  path is printed on stderr when the run starts, because the run that would name it after a memory
  abort is the one that died. A journal that cannot be created is not a reason to fail a run — the
  run checks everything and prints its report, it just cannot be read back after a crash.
- **A dying run still prints a report.** A run cut short — by an error, a `SIGTERM`, a `SIGINT`, an
  uncaught exception or an unhandled rejection — writes a valid report before it leaves, in the shape
  it was asked for (`--json` gives JSON, otherwise the human report), and every byte of it is
  written unbuffered so a full pipe cannot cut it in half: a descriptor that will not take the rest
  is waited on rather than given up on, for as long as bytes are still arriving. The report carries
  the packages it finished, and for the rest, `unknown` with the reason it stopped, naming the check it
  never reached for packages it never started. Unfinished checks are never counted as passes, and a
  partial run is always `review` and always exits `2`: a half-finished run has proven nothing.
  Some endings no handler can survive: a `SIGKILL`, a kernel OOM kill, and Node's own abort when the
  heap runs out — which is why the journal is on disk before the run gets near the limit. A signal is
  also only handled once the running step returns, so a long synchronous step has to finish before a `SIGTERM` gets its report.

## Development dependencies

Flama judges what your application runs. A package that only development dependencies need, such as a
linter or a test runner, is not checked. The report names it as `not checked`, and it has no part in the
verdict or the exit code. When a pull request changes nothing else, the exit code is `0`: Flama does not
hold back the merge, and it does not say that the upgrade is safe. A pull request that also changes
other files still asks for a review.

Flama goes by the lockfile. A package that your application needs belongs in `dependencies`, also when
a bundler puts it into your build: in `devDependencies` it is not checked. A package that moves from one
to the other is checked.

## Packages that came or went

An upgrade often adds or removes packages that your dependencies need. These have no two versions to
compare, so the checks ask something else:

- **added:** nothing relied on an earlier version, so `api-surface` and `app-usage` pass;
- **removed:** `breaking` if your code still imports it, with the file and line.

`install-scripts` asks for a review of an added package that has one. An added package is `inconclusive`,
because there is no earlier version to compare it with.

## Packages for other machines

Tools with native parts publish one package per operating system and processor, and npm installs only
the one that fits. The others are in your lockfile but cannot be loaded or compared here. For those,
Flama checks only their install scripts, marks them `not compared on this machine` and lists
them by name. The verdict is about the packages that can be compared. If you ship to another system
than the one your CI runs on, run Flama there too.

## pnpm repositories

A repository with a `pnpm-lock.yaml` and no `package-lock.json` is read as a pnpm repository: the
changed packages come from that lockfile, and Flama never installs into it. With no `--lockfile` the
repository decides, taking the lockfiles in registry order, so a checkout holding both is an npm run;
`--lockfile` overrides it. The lockfile versions read are pnpm 8's v6 and
pnpm 9+'s v9; workspaces are followed through the importers, and a dependency's peer-suffixed
variants (`1.0.0(react@18.2.0)`) are reported once, as one package. A lockfile version Flama does
not read makes the run `inconclusive` with the reason, not "nothing changed", and a `pnpm-lock.yaml`
that cannot be parsed is `inconclusive` too. Nor is one whose importer depends on a version nothing in
the file satisfies: that dependency set is unknown, and guessing the highest version in the file would
name a set the lockfile never recorded. Newer pnpm writes the file with a document of its own
first and the project's after a `---`; the last document is the project's lockfile. A future pnpm is
expected to write v13 as JSON with trailing commas: reading it is not done yet, and it is reported as
a version Flama does not read rather than as a file it could not parse.

What is in the file is read as it is. Every peer variant of one version belongs to that version, so a
package with two of them keeps the dependencies of both. An alias — `typescript57` declared as
`npm:typescript@5.7` — is the package it resolved to (`typescript@5.7.3`), read at that version rather
than at the highest one in the file. And the two sides are matched by package: a version present on
each side is that one package, unchanged, so a move from two versions to two other versions is
reported as what moved and not as one package changed and another removed.

In a pnpm repository:

- `api-surface`, `install-scripts` and `pr-contents` read the registry, the published tarball and the
  repository, and resolve nothing through `node_modules`. They answer the same under pnpm.
- `reachability` can prove that both versions contain the same code. Who uses the package is only read
  in npm projects.
- `app-usage` reads your source and the published packages. It answers the same too.
- With `--lockfile` naming a `package-lock.json` in a pnpm repository the run is npm's again.

## API surface

1. **Detect the installed version.** Flama reads the version actually installed in your
   `node_modules`, searching the current directory and its ancestors (the same walk Node's own
   resolution performs) so monorepo hoisting works, and falling back to the version range declared in
   the nearest `package.json`.
2. **Obtain both versions.** Whatever is not installed is downloaded from the registry and verified:
   the tarball is hashed and compared against the registry's `dist.integrity`, or against the hash
   pinned in `package-lock.json` when that file pins exactly this version. A version without a hash
   is an error, not an unchecked download; cached tarballs are re-hashed before they are reused.
3. **Extract the API surface** of both versions with `ts-morph`. Understood declaration forms:
   `.d.ts` and `.ts` files, and ES module JavaScript with JSDoc types. It covers
   functions (including `async`, and the first overload of an overloaded name), classes
   (constructor, instance and static members, inherited members, `extends`/`implements`),
   interfaces, type aliases (resolved through alias chains), enums and constants, `export default`
   and `export =` (including a function merged with a namespace, as `chalk` and `p-limit` publish),
   `export declare namespace`, flattened to `Namespace.member` names, and named re-exports
   followed to their original declaration.

   Which files are read is decided from the manifest, not from a guess: every public subpath of the
   `exports` map is read with its `import` and `require` branches kept separate, a directory entry
   point (`"main": "source"`, as chalk 4 uses) is resolved through its own manifest. The files
   actually read are recorded in the surface, so "no API" is distinguishable from
   "read the wrong file".

4. **Compare the two surfaces.** Anything an existing caller could trip over is a breaking change:

   | Change                                                          | Verdict  |
   | --------------------------------------------------------------- | -------- |
   | an export disappears                                            | breaking |
   | a parameter is removed, or a new required parameter is added    | breaking |
   | an optional parameter becomes required                          | breaking |
   | a parameter type is not a strict widening (`string` → `number`) | breaking |
   | a return type widens (`string` → `string \| number`)            | breaking |
   | a required property becomes optional, or a readonly one mutable | breaking |
   | a property/union type loses members                             | breaking |
   | an enum member is removed                                       | breaking |
   | an `extends`/`implements` list changes                          | breaking |
   | an optional parameter is added                                  | safe     |
   | a parameter type widens, or a return type narrows               | safe     |
   | a new export is added                                           | safe     |

   Type comparison is textual over rendered type signatures, with top-level union parsing. It is a
   heuristic, not a subtyping proof: anything it cannot _prove_ safe is reported as breaking.

5. **Ask whether your project uses what broke.** A broken export is only a break for a project that
   takes it:
   - your code uses it: `breaking`, with the file and line. That goes for a
     name that is gone. When the signature changed, a JavaScript project gets `breaking` if the change can be
     seen at run time, and anything else gets `inconclusive`;
   - nothing in your project can reach it: a note, not a break. That needs every import to be read,
     no other installed package that depends on it, and no script or config file that names the
     package. Your code must not import any other export of the package either;
   - anything else: `inconclusive`, with the reason.

6. **Cache and report.** Results are cached in a local SQLite database keyed by
   (installed version, candidate version), then printed as a terminal report or as JSON.

Out of scope by design (see [docs/architecture.md](architecture.md)): semantic-version interpretation,
behavioural analysis, and transitive dependency changes.

### Packages without types

When a package is CommonJS and ships no types, Flama reads its JavaScript. It does the same for both
versions when only one of them ships types, or when the types come from `@types/*`, which is a
separate package and says nothing about what the new version contains.

It compares exported names, function parameters, class methods, and the names one level inside
exported objects. It does **not** compare types or return values, and the report says so. Names that
start with `_` are treated as private. Because this is weaker evidence:

- a missing name is still reported as breaking;
- if nothing is missing but the version number announces a breaking release (`1.x` to `2.0`, or `0.1`
  to `0.2`), the answer is `inconclusive`;
- exports that are built while the code runs, such as `exports[name] = …` in a loop, cannot be listed.
  Flama looks for these patterns and answers `inconclusive`.

Extraction is not exhaustive, and the gaps are reported rather than silently read as "no API". They
show up in the surface's `skipped` entries, which makes the run `inconclusive` — see
[frequently asked questions](faq.md).

## App usage

This check finds every place where your code imports the package, and compares what those places need with
what the new version offers: entry points and `exports` paths, CommonJS or ES modules, the Node versions
that both support, and peer dependencies. It also finds scripts that run a command the new version no
longer has. An import that cannot be read makes the answer `unknown`. How it reads TypeScript projects is in
[How Flama checks TypeScript apps](typescript.md).

## Reachability

This check looks for a proof that the upgrade cannot change what your project does. It installs nothing
and needs no settings.

First, Flama compares the two published versions of the package. When they contain the same code, nothing
your project runs can behave differently, so the check passes without knowing your project, with pnpm too.
The package is then `proven`, whatever the other checks could not find out. Only these may differ:

- comments and formatting in scripts and type declarations, except comments that tools act on;
- the readme, changelog and license, source maps, and fields of `package.json` that only describe it;
- the versions it asks its dependencies for. The lockfile decides those, and each has its own answer.

A package that runs a script when it is installed, or whose code may read its own `package.json`, does
not count: its behaviour can depend on the version number alone.

When the code did change, Flama looks at who uses it. It reads your project's imports of the package and
the published code of the installed packages that depend on it, and follows them into both versions. When
none of the files they reach changed, or nothing loads the package at all, the upgrade is `proven` too. The question stays open when something names the package outside an import, such
as a config file or a style sheet, when a package that uses it is not in the npm registry, when types changed that
a TypeScript project may see, or when a file
on the way loads others by a computed name. This works for npm projects.

## Where the lockfile gets the package

Flama reads the copy of a package that the registry publishes, but the lockfile decides what is
installed. This check compares the two: the hash in the lockfile has to be the one the registry gives for
that version. An entry without a hash must point at the registry's own address for it. Anything else asks
for a person, because the code that Flama read is not the code you would install.

## Install scripts

This check reads `preinstall`, `install` and `postinstall` of both versions from the registry. A new one,
or one whose command changed, needs a person: it runs on every machine that installs the package, and no
comparison of the code your project uses says anything about it. An added package is judged by the scripts
it has. When the registry cannot be read, the answer is `unknown`, which also asks for a person.

Flama does not look at the age of a release, its signatures or its provenance. Dependabot, Renovate, Snyk
and npm have settings for those.

## Pull-request contents

This check decides whether the pull request itself is
something a bot may merge. It reads the merge policy from `.flama.json` at
the **base ref** — the policy a pull request edits is not the policy that judges
it, and a policy Flama cannot read is an error, not a default — and then looks
at what the pull request carries: only `package.json`, `.snyk` and the
lockfile that Flama compares are mergeable, so a second lockfile beside it is a review; in `package.json` only dependency versions and
`overrides` may move; and a `.snyk` that gains an `ignore` rule, or one that
contradicts itself, is a review. `reportOnly: true` in that policy is a launch
mode: the run reports what it would have decided and never says `merge`, so a
human merges.
