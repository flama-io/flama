# A real `uv.lock` of a workspace, for the tests that read one

A workspace root holds no code of its own: this `pyproject.toml` says nothing
about a package, only that `packages/*` belongs to the workspace. `uv lock` wrote
the `uv.lock` next to it for that layout:

```sh
uv lock --offline     # uv 0.14.0, CPython 3.13.12, revision 5
```

Two members, `probe-app` and `probe-lib`, and one of them (`probe-app`) reaches
PyPI through `requests`. That is the shape that matters here:

- the dependency walk cannot start at `.`, because there is no package there —
  it starts at both members (`probe-app` is `virtual`, `probe-lib` is `editable`);
- the two members are the repository's own code, so their versions are not
  dependency changes even though they are entries in the file like any other;
- everything the members reach is a PyPI package, so a version moved in one of
  them is a change worth reporting.

The lockfile was made by editing this layout, not the other way round: nothing
here was resolved against a second set of packages, because that would need
network access.

The tests use it as the base side of a comparison and write the head side into a
working tree, as `tests/fixtures/python/uv-lock/README.md` describes. The head
sides are small edits of this file, so the file itself is only ever read.

Do not reformat this directory (`prettier` ignores it, see `.prettierignore`):
it is the output of another tool.