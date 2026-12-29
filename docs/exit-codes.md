# Exit codes

`verify`, `check` and `audit` answer different questions, so they have different exit-code tables.
`verify`'s and `check`'s are:

| Code | Meaning                                                                                                                                                                         |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | Every verified package is safe.                                                                                                                                                 |
| `1`  | At least one package has breaking changes.                                                                                                                                      |
| `2`  | At least one package could not be verified — an `inconclusive` or `error` verdict — or the command line was invalid (unknown option, missing or malformed `name@version` spec). |

`check` adds a fourth code: `3`, for an upgrade that is `proven` but still needs a person, because the
pull request changes other files, a version adds or changes an install script, or the policy says so. See
[Exit codes for `check`](cli.md#flama-check). The two commands share `0`, `1` and `2`, and both keep
`1` reserved for "this breaks something".

Rules for scripts:

- `0` never means "I gave up". Anything unverified is `2`, whether it came back `inconclusive` or
  `error`. Development dependencies are left out by design: `check` names them as `not checked` and
  exits `0` when nothing else changed.
- With several packages, breaking changes win: a known problem outranks an unknown one, so if one
  package is unsafe and another is inconclusive or errored, the exit code is `1`. Every report is
  still printed in full.
- Usage errors also exit `2`, so `1` unambiguously means "breaking changes detected".
- `init` uses only `0` and `2`: either the setup was written (or was already correct), or it could
  not be. Declining a prompt is not an error — the declined files are reported and the rest are
  still written.
- `audit` uses `0`, `1` and `2`, and `1` does not mean "breaking": it means a wrong `merge`
  decision is not in the regression suite yet, which is the one thing that holds auto-merge off by
  itself. `0` never says "the bar is met" — it says nothing blocks the switch, and the reasons are
  where the bar is reported. See
  [Exit codes for `audit`](cli.md#flama-audit).

```bash
if flama verify lodash@4.17.21; then
  echo "safe to bump"
elif [ $? -eq 1 ]; then
  echo "breaking changes — review the report" >&2
else
  echo "could not verify — treating as unsafe" >&2
fi
```
