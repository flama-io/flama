# Adding an ecosystem

An ecosystem is a way of publishing and installing packages, such as npm. Flama's policy, verdicts,
report and exit codes are shared by all of them. An ecosystem supplies the parts that differ.

Today there are three: `npm` and `pnpm` for JavaScript and TypeScript, and `python` for projects
installed with `uv`. `pnpm` reads
`pnpm-lock.yaml` v6 and v9, including workspaces and peer-suffixed variants, but it does not install
yet: the checks that need an installed tree answer `unknown` with the reason. The interface has only
been used by these implementations, so expect a fourth to change it. Open an issue before you start.

### What `python` has so far

The first steps:

- `detectChanges` reads `uv.lock` and reports which packages the pull request changed, with the
  name, the version on each side, whether the project asks for it directly or reaches it through
  another package, and whether it is for the development or the running project.
- The dependency walk starts at every package the project owns — a root project and each workspace
  member — so a workspace whose root holds no package of its own is read like any other. The
  project's own packages are not changes: their versions move when the repository's code moves.
- Two entries of one name are told apart by their resolution, so a backport held for two versions
  of Python does not read as one moving. A table whose bytes did not change is not a change even
  when the markers around it were rewritten, and a git or path dependency that moved to another
  commit is a change however steady its version looks. A git address is read as three things — the
  repository, the branch or tag the requirement asked for, and the commit uv resolved it to — and
  the last of those is what the reason names.
- `app-usage` follows each of the project's uses through the source of both versions, and
  `api-surface` compares what they offer, and follows the other installed packages that depend on the
  changed one in the same way (`src/core/check-python.ts`). Both get the unpacked versions
  from a `PythonPackageSource`. Nothing downloads from PyPI yet, so they answer `unknown` for now.
- `type-compile` passes, because Python has nothing to compile. Every other check answers `unknown`
  with the reason, which keeps the verdict at `untested` or below.
- The lockfile is read by the Python helper with `tomllib` (`helpers/python/uv_lock.py`). Reading
  it installs, builds and runs nothing: not the packages, not the project.
- A package that came from git, a URL, a path or the repository's own code is not on PyPI. When the
  pull request moved one of those, the reason names the package and where it lives.
- An entry nothing in the file depends on is reported as it is read — a transitive package of the
  running project — not taken as a reason to refuse the file: uv keeps resolutions another entry
  used to need.
- A lockfile that cannot be read, or that holds no package of its own, comes back `inconclusive`
  with what would settle it — never as an empty list of changes.

### The reasons `python` gives, as the code states them

Every way the comparison stops, and what fixes it:

| Reason you see, as the code states it                                                                                                                        | What to do                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<cwd> is not a git repository (…)`                                                                                                                          | Run this from a checkout of the pull request.                                                                                                                                                                                                |
| `the base ref 'X' is not available here (…)`                                                                                                                 | Fetch the history it needs — the sentence names the `git fetch` to run.                                                                                                                                                                      |
| `there is no uv.lock in the repository; run \`uv lock\` and commit the lockfile so the dependency set can be read`                                           | Commit a lockfile. Without one there are no two sides to compare.                                                                                                                                                                            |
| `uv.lock cannot be read: …`                                                                                                                                  | The detail is the helper's own sentence: not valid TOML, a lock version Flama does not read, a uv revision newer than the one it reads, a table of the wrong shape. Fix that file or upgrade Flama.                                          |
| `uv.lock cannot be read: it holds no package of its own — neither a root project nor a workspace member — so nothing can be said about what depends on what` | A lockfile with no project in it says nothing about what depends on what; point Flama at the project that has the lockfile.                                                                                                                  |
| `the base ref 'X' has no uv.lock, so the previous dependency set is unknown`                                                                                 | Compare against a ref that has one.                                                                                                                                                                                                          |
| `<name> comes from git at <url>@<commit> …` / `comes from a URL at …` / `comes from a path at …` / `comes from the repository's own code at …`               | That package has no published version to check, so the whole file is `inconclusive`. What follows `@` is the commit uv resolved to, ahead of any branch or tag. Pin it to a release on the package index, or accept that it is out of reach. |
| `pyproject.toml changed but uv.lock did not, so the manifest and the lockfile disagree`                                                                      | Run `uv lock` and commit the updated lockfile.                                                                                                                                                                                               |

## The interface

It is defined in `src/ecosystems/ecosystem.ts`:

| Member          | What it does                                                            |
| --------------- | ----------------------------------------------------------------------- |
| `id`            | Names the ecosystem in the JSON report.                                 |
| `lockfiles`     | The lockfile names it reads. Two ecosystems cannot claim the same name. |
| `detectChanges` | Lists the packages that differ between the base ref and the branch.     |
| `runChecks`     | Runs the checks on one changed package.                                 |

## Steps

1. Add the id to `EcosystemId` in `src/types.ts`.
2. Implement the interface in `src/ecosystems/<id>.ts` and add it to `ECOSYSTEMS` in `index.ts`.
3. Start with `detectChanges`. A comparison that cannot be made is `inconclusive` with a reason,
   never an empty list, because an empty list means nothing changed.
4. Add checks one at a time. Until a check exists, answer `unknown`. Without a
   compatibility check the verdict is then `inconclusive`, which is correct.
5. Add real upgrades to the regression suite, including one that is known to break.

## Reading a language with its own tools

The core is written in TypeScript and decides everything. Code in another language is read by a
helper: a small program in that language, in `helpers/<id>/`. `src/core/helper.ts` runs it.

- Flama writes a job as JSON to a file. The helper writes `{"ok": true, "facts": ...}` or
  `{"ok": false, "reason": "..."}` to another one. It gives facts, never a verdict.
- The helper reads code. It never imports, builds or restores a package or the project.
- Everything it prints is ignored. A missing tool, a crash, a time limit or an answer of the wrong form
  comes back as a reason, and the check says `unknown`.
- The caller checks the form of the facts before it uses them.

The Python helper needs Python 3.11 or newer and only its standard library. `src/core/python-facts.ts`
lists its questions: what an upgrade changes at each place where the project uses the package, and how
the API of two versions differs. `library.py` reads a package, `usage.py` reads the project, `unchanged.py`
tells whether a call that cannot be followed is defined the same in both versions, and
`compare.py` puts the two together. `uv_lock.py` reads a `uv.lock` with `tomllib`, for the questions in
`src/core/uv-lock-*.ts`. To add a question, write a function in `compare.py` or in a module
next to it, and add it to `QUESTIONS` in `flama_helper.py`.

The .NET helper needs the .NET SDK 8 or newer. It is published as C# source: `src/core/dotnet-sdk.ts`
compiles it once per run with the C# compiler of the SDK, and it reads the project with that same
compiler. No project file is evaluated and nothing is restored. `src/core/dotnet-facts.ts` lists its
questions: what an upgrade breaks in the project's source, how the API of two versions differs, and
whether other compiled packages still find what they need. Its files are in `helpers/dotnet/`, and a
new question goes into `Program.cs` there.

`src/core/check-dotnet.ts` turns these facts into `type-compile`, `app-usage` and `api-surface`. It gets
the assemblies from a `DotnetPackageSource`, one set for each target framework in the lockfile. No
ecosystem uses it yet, because Flama cannot download from NuGet. `src/core/dotnet-project.ts` reads the
settings and the source files of a project without MSBuild. What it does not understand, or cannot see,
such as a Razor page, makes the answer `unknown`.

.NET brings its own copy of some packages and uses it unless the package's is newer. To tell which one a
program uses, the checks need the reference assemblies of the .NET version that the project targets. The
source can give them (`framework`); NuGet has them as packages, such as `Microsoft.NETCore.App.Ref`.

## What each check has to establish

[The checks](checks.md) lists the questions. They are the same in every language; how you answer them
is not. For the API surface, for example, npm packages are read from their type declarations, while a
Python package might be read from its stubs or its source.

Two rules apply everywhere:

- Reading a package must not run it. Code from a dependency runs only in the build and test steps.
- If you cannot tell, say `unknown` and say what would settle it.
