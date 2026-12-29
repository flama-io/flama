# Frequently asked questions

## What does "This PR is flama" mean?

In Seville, something is _flama_ when it is good: well made, a pleasure, amazing. Flama says it about
a pull request when every changed package was compared, each one came out `proven`, and no check
asked for a review. It is still evidence and not a guarantee, like any other pass.

A repository in report-only mode, or with auto-merge off, sees the line too: those settings decide who
merges, not how the upgrade did.

## Is this a vulnerability scanner?

No. Flama compares public API surfaces. For known vulnerabilities use `npm audit`, Snyk, Socket
or similar.

## Does "safe" mean "safe to ship"?

No. It means no change Flama models would break an existing caller. Runtime behaviour, defaults,
side effects and performance can all change without an API difference.

## Does running it execute my dependency code?

No. Package files are read as data. To check types, `flama check` installs your project's dependencies in
a temporary copy, without install scripts, and compiles it there with its own compiler. See the
[security model](security-model.md#the-check-step).

## Why is my upgrade "breaking" when the release notes call it a patch?

Flama does not read release notes or semver ranges. A change that is backwards-compatible in
principle can still break a caller's usage, and a patch release can change a type in an
incompatible way. The report tells you what changed, not whether the maintainer was right to ship it.

## Why does it say `renamed` — how does it know?

It doesn't. `renamed` is a heuristic: one export removed and one added of the same kind with an
identical signature. Treat it as a likely rename and check.

## Can I run it in CI?

Yes, that is the main use case: `flama verify lodash@4.17.21` in a job, with the exit code
driving the build. See [Exit codes](exit-codes.md).

## Why does it need the network?

Only to obtain a version that is not already installed: a `GET` for the package's packument and a
`GET` for its tarball, and nothing else. There is no telemetry, no update check and no other
outbound traffic unless you ask for a [model review](cli.md#asking-a-model), and no network at all with `FLAMA_OFFLINE=1` — missing versions are then
reported instead of downloaded. See [Security model](security-model.md#network-requests).

## What does Flama not extract?

Default exports and `export =` assignments _are_ extracted, including a function merged with a
namespace and namespaces flattened to `Namespace.member`. What still is not:

- CommonJS exports that are built while the code runs, such as `exports[name] = …` in a loop; plain
  `module.exports` and `exports.name` are read, see [Packages without types](checks.md#packages-without-types);
- the second and later overloads of a `default` export, and of an overloaded named function — the
  first overload is compared, the rest are reported as skipped;
- anything the extractor cannot render into a comparable signature.

Every one of those is reported, never dropped quietly: a non-empty `skipped` makes the run
`inconclusive`, so the bias is toward _more_ review, not toward "safe".

## How do I ignore a package?

There is no ignore list, by design — see the "no knob disables or weakens verification" rule in
[Security model](security-model.md#configuration).
