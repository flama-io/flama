# Adding an ecosystem

An ecosystem is a way of publishing and installing packages, such as npm. Flama's policy, verdicts,
report and exit codes are shared by all of them. An ecosystem supplies the parts that differ.

Today there are two, `npm` for JavaScript and TypeScript and `python` for projects installed with
`uv`. The interface has only been used by two implementations, so expect the second to change it.
Open an issue before you start.

### What `python` has so far

The first step only, and deliberately so:

- `detectChanges` reads `uv.lock` and reports which packages the pull request changed, with the
  name, the version on each side, whether the project asks for it directly or reaches it through
  another package, and whether it is for the development or the running project.
- Every check answers `unknown` with the reason. Without a check the verdict is `inconclusive`,
  which is the honest answer for a language nothing verifies yet.
- The lockfile is read by the Python helper with `tomllib` (`helpers/python/uv_lock.py`). Reading
  it installs, builds and runs nothing: not the packages, not the project.
- A package that comes from git, a path or a workspace is not on PyPI, and the change says so
  instead of naming a version to compare.
- A lockfile that cannot be read, or that names a package nothing in the file depends on, comes
  back `inconclusive` with what would settle it — never as an empty list of changes.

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

The Python helper needs Python 3.11 or newer and only its standard library. To add a question, write
a function in a module next to `helpers/python/flama_helper.py` and add it to `QUESTIONS` there.
`src/core/uv-lock-facts.ts` reads the answer of `read-uv-lock`, and the tests compare it with what
`tomllib` says when read straight from the file (`src/core/uv-lock-changes.git.test.ts`).

## What each check has to establish

[The checks](checks.md) lists the questions. They are the same in every language; how you answer them
is not. For the API surface, for example, npm packages are read from their type declarations, while a
Python package might be read from its stubs or its source.

Two rules apply everywhere:

- Reading a package must not run it. Code from a dependency runs only in the build and test steps.
- If you cannot tell, say `unknown` and say what would settle it.
