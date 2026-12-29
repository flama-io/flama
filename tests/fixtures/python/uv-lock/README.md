# A real `uv.lock`, for the tests that read one

`uv.lock` here is not written by hand. It is what `uv lock` produced for
`pyproject.toml` next to it:

```sh
uv lock --offline     # uv 0.14.0, CPython 3.13.12, revision 5
```

Run without network access, so every version, URL and hash in it is the one PyPI
served, and nothing was installed — `uv lock` resolves and writes a file, it does
not build or run anything.

The tests read it rather than editing it: `src/core/uv-lock-changes.git.test.ts`
commits it as the base side of a comparison and writes the head side into the
working tree. Those head sides are small edits of this file — a version bumped, a
`[[package]]` table added or dropped — because a resolution against a second set
of packages is not reproducible offline. What the tests compare is the reading, so
the edits only have to be plausible TOML in uv's shape; the base side is the part
that has to be real, and it is.

Do not reformat this directory (`prettier` ignores it, see `.prettierignore`):
it is the output of another tool, and rewriting it would make it not that.