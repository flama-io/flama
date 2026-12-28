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

## What each check has to establish

[The checks](checks.md) lists the questions. They are the same in every language; how you answer them
is not. For the API surface, for example, npm packages are read from their type declarations, while a
Python package might be read from its stubs or its source.

Two rules apply everywhere:

- Reading a package must not run it. Code from a dependency runs only in the build and test steps.
- If you cannot tell, say `unknown` and say what would settle it.
