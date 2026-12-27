# Reading the output

Every report below is real output copied from a run of the compiled CLI against the fixture packages
in `tests/fixtures` served by the loopback fake registry the tests use
(`src/core/fake-registry.ts`). The port in the loopback URLs differs from run to run; everything
else is verbatim.

## Safe (exit code `0`)

`fixture-minor` 1.0.0 is installed and 1.1.0 is not, so 1.1.0 arrives from the registry:

```text
✓ No API breakage found: fixture-minor 1.0.0 -> 1.1.0
  No breaking changes were detected in the public API surface.
```

Every export your code could use still exists with a compatible signature. It does **not** mean the
new version is free of bugs, regressions or security issues — see
[Security model](security-model.md#what-flama-does-and-does-not-protect-against).

## Breaking changes (exit code `1`)

```text
✗ Breaking changes detected: fixture-upgrade 1.0.0 -> 2.0.0
  3 breaking changes found.

┌──────────┬───────────┬──────────┬────────────────────────────────────────────────────────────────┐
│ Category │ Symbol    │ Kind     │ Details                                                        │
├──────────┼───────────┼──────────┼────────────────────────────────────────────────────────────────┤
│ removed  │ removedFn │ function │ Export "removedFn" (function) was removed                      │
├──────────┼───────────┼──────────┼────────────────────────────────────────────────────────────────┤
│ modified │ changedFn │ function │ changedFn: gained required parameter 3 ("required")            │
├──────────┼───────────┼──────────┼────────────────────────────────────────────────────────────────┤
│ modified │ Widget    │ class    │ Widget: method "resize" gained required parameter 2 ("height") │
└──────────┴───────────┴──────────┴────────────────────────────────────────────────────────────────┘
```

Categories: `removed` (an export is gone), `modified` (same name, incompatible signature),
`renamed` (a removal plus an identical addition — shown as `old -> new`; a guess, not a proof).
Additions are never listed as breaking.

This example compares the fixture packages `tests/fixtures/fixture-upgrade-v1` (1.0.0) and
`tests/fixtures/fixture-upgrade-v2` (2.0.0), the ones used by the analyzer's tests.

## Could not verify (exit code `2`)

An `inconclusive` verdict means part of the API was never compared — a private or unreachable
registry, a surface the extractor could not read. It is neither a pass nor a failure; it exits `2`
and says what it did not look at.

This is what a private or token-gated package looks like from the outside: the registry answers
`401` for every request, so nothing could be downloaded or inspected.

```text
? Could not verify: fixture-upgrade 1.0.0 -> 2.0.0
  - registry http://127.0.0.1:42121 refused the request (401/403), so this package is private or token-gated and its API could not be inspected
  This is not a pass: part of the API was not compared.
```

A registry that cannot be reached at all renders the same way, with a `registry-unreachable`
reason. Neither is an error: Flama made no claim about the bytes, because it never got any.

## Errors (exit code `2`)

An `error` verdict means the run gave up on something it had already decided about — a version the
registry does not have, an installed version it cannot determine. Like `inconclusive`, it exits `2`;
it never reports "safe".

```text
✗ Verification failed: fixture-upgrade 1.0.0 -> 9.9.9
  Cannot resolve fixture-upgrade@9.9.9: the installed copy declares 1.0.0; the download failed (Version '9.9.9' of package 'fixture-upgrade' was not found in the registry). The package was not compared.
```

```text
✗ Verification failed: nope-not-installed unknown -> 1.0.0
  Could not determine the installed version of 'nope-not-installed'. Install the package or add it to your package.json dependencies.
```

For several packages, every report is printed and a summary table follows. The run exits with the
worst code it produced — a breaking change (`1`) outranks an inconclusive or error result (`2`):

```text
Summary: 3 packages checked — 1 without API breakage, 1 breaking, 0 inconclusive, 1 error
┌─────────────────┬────────────────┬───────────────────┐
│ Package         │ Upgrade        │ Result            │
├─────────────────┼────────────────┼───────────────────┤
│ fixture-minor   │ 1.0.0 -> 1.1.0 │ ✓ no API breakage │
├─────────────────┼────────────────┼───────────────────┤
│ fixture-upgrade │ 1.0.0 -> 2.0.0 │ ✗ breaking (3)    │
├─────────────────┼────────────────┼───────────────────┤
│ fixture-upgrade │ 1.0.0 -> 9.9.9 │ ✗ error           │
└─────────────────┴────────────────┴───────────────────┘
```

This run asked for three targets in a host project that has `fixture-minor` 1.0.0 and
`fixture-upgrade` 1.0.0 installed: the first was downloaded and found compatible, the second was
downloaded and found to break three exports, the third does not exist in the registry.

## JSON output

`--json` writes only data to stdout; progress messages (`--verbose`) go to stderr, so the stream
stays parseable. One object per package, or an array for a multi-package run.

Real output for a safe run (`fixture-minor` 1.0.0 installed, 1.1.0 downloaded):

```bash
flama verify fixture-minor@1.1.0 --json
```

```json
{
  "packageName": "fixture-minor",
  "currentVersion": "1.0.0",
  "candidateVersion": "1.1.0",
  "verdict": {
    "outcome": "safe"
  },
  "breakingChanges": []
}
```

Real output for a run that detects breaking changes (from the fixture packages
`tests/fixtures/fixture-upgrade-v1` → `fixture-upgrade-v2`; the nested `before`/`after` signature
bodies are abbreviated here with `…`, the field names are exact):

```json
{
  "packageName": "fixture-upgrade",
  "currentVersion": "1.0.0",
  "candidateVersion": "2.0.0",
  "verdict": {
    "outcome": "unsafe",
    "breakingChangeCount": 3
  },
  "breakingChanges": [
    {
      "category": "removed",
      "symbol": "removedFn",
      "exportKind": "function",
      "before": { "…": "the old signature" },
      "description": "Export \"removedFn\" (function) was removed"
    },
    {
      "category": "modified",
      "symbol": "changedFn",
      "exportKind": "function",
      "before": { "…": "the old signature" },
      "after": { "…": "the new signature" },
      "description": "changedFn: gained required parameter 3 (\"required\")"
    },
    {
      "category": "modified",
      "symbol": "Widget",
      "exportKind": "class",
      "before": { "…": "the old signature" },
      "after": { "…": "the new signature" },
      "description": "Widget: method \"resize\" gained required parameter 2 (\"height\")"
    }
  ]
}
```

| Field              | Description                                                                                     |
| ------------------ | ----------------------------------------------------------------------------------------------- |
| `packageName`      | The package that was checked.                                                                   |
| `currentVersion`   | The installed version Flama read, or `"unknown"` when it could not be determined.               |
| `candidateVersion` | The version from the `name@version` spec.                                                       |
| `verdict`          | One of four outcomes, see below.                                                                |
| `breakingChanges`  | One entry per breaking change; see the field lists below. Empty unless the verdict is `unsafe`. |

`verdict` is discriminated by `outcome`:

| `outcome`      | Fields                | Meaning                                                     |
| -------------- | --------------------- | ----------------------------------------------------------- |
| `safe`         | —                     | No breaking change in what was compared.                    |
| `unsafe`       | `breakingChangeCount` | At least one breaking change was detected.                  |
| `inconclusive` | `reasons`, `message`  | Part of the API could not be compared, so no claim is made. |
| `error`        | `message`             | Verification could not complete (network, resolution, ...). |

A verdict is **not** `safe` whenever anything was skipped, unreadable, or missing — an unverified
package is `inconclusive` and says so, with one `reasons` entry per gap (`same-version`,
`version-mismatch`, `empty-surface`, `skipped-export`, `unreadable-type`, `registry-auth`,
`registry-unreachable`). `src/types.ts` defines the exact shape of each reason; `--verbose` names
the offending export or type.

Each `breakingChanges` entry is discriminated by `category`. The `Kind` column of the terminal
report is a human label for the export kind — in JSON it is always the `exportKind` field, and
there is no `kind` or `details` key:

| `category` | Fields                                                                             |
| ---------- | ---------------------------------------------------------------------------------- |
| `removed`  | `symbol`, `exportKind`, `before`, optional `description`                           |
| `modified` | `symbol`, `exportKind`, `before`, `after`, `description`                           |
| `renamed`  | `previousName`, `newName`, `exportKind`, `before`, `after`, optional `description` |

Note that a `renamed` entry has no `symbol` key — the old and new names live in `previousName`
and `newName`. `before`/`after` hold the full extracted signature of the export (parameters, types,
flags — see `src/types.ts` for the shape).

Both non-claim verdicts keep `breakingChanges` empty and carry the reason in their message. A real
`error` verdict, produced by asking for a version whose tarball the registry will not sign with a
usable integrity hash:

```json
{
  "outcome": "error",
  "message": "Cannot resolve left-pad@2.0.0: the installed copy declares 1.0.0; the download failed (The registry publishes no usable integrity hash for 'left-pad@2.0.0', so the tarball cannot be verified; refusing to analyze unverified bytes). The package was not compared."
}
```

And the `inconclusive` verdict of the run against the refusing registry shown in
[Could not verify](#could-not-verify-exit-code-2) — `reasons` is the machine-readable form of the bullet list
the terminal report prints:

```json
{
  "packageName": "fixture-upgrade",
  "currentVersion": "1.0.0",
  "candidateVersion": "2.0.0",
  "verdict": {
    "outcome": "inconclusive",
    "reasons": [
      {
        "kind": "registry-auth",
        "registry": "http://127.0.0.1:42121"
      }
    ],
    "message": "Cannot verify fixture-upgrade 1.0.0 -> 2.0.0: registry http://127.0.0.1:42121 refused the request (401/403), so this package is private or token-gated and its API could not be inspected."
  },
  "breakingChanges": []
}
```
