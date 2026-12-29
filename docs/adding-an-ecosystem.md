# Adding an ecosystem

An ecosystem is a way of publishing and installing packages, such as npm. Flama's policy, verdicts,
report and exit codes are shared by all of them. An ecosystem supplies the parts that differ.

Today there are two: `npm` and `pnpm`, both for JavaScript and TypeScript. `pnpm` reads
`pnpm-lock.yaml` v6 and v9, including workspaces and peer-suffixed variants, but it does not install
yet: the checks that need an installed tree answer `unknown` with the reason. The interface has only
been used by these implementations, so expect a third to change it. Open an issue before you start.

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
the API of two versions differs. `library.py` reads a package, `usage.py` reads the project, and
`compare.py` puts the two together. To add a question, write a function in `compare.py` or in a module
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
