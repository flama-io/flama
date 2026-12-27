# Security policy

## Reporting a vulnerability

Please do not open a public issue. Report it through
[GitHub's private vulnerability reporting](https://github.com/flama-io/flama/security/advisories/new).

Include the Flama version (`flama --version`), your Node.js version, the command you ran and the
smallest example that shows the problem. A package name and version range is usually enough. Do not
send credentials or your application's code.

## What counts

A report is in scope if it lets someone:

- run dependency code through `flama verify`, or outside the limits of `flama check`;
- make a pull request choose the policy it is judged by;
- turn a breaking or unchecked upgrade into a pass;
- write outside Flama's cache and temporary directories;
- send data anywhere beyond the documented network requests.

The [security model](docs/security-model.md) lists what Flama trusts, what it does not protect
against, and which protections are not implemented yet.

## Supported versions

Flama is before 1.0. Fixes go into the latest release only.
