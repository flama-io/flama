# A real `uv.lock` with a package nothing depends on

Started from what `uv lock` wrote for `pyproject.toml` next to it:

```sh
uv lock --offline     # uv 0.14.0, CPython 3.13.12, revision 5
```

Then one line was taken out: `{ name = "packaging" }` from the `dependencies` of
the `pytest` table. `packaging` is still in the file, at the version uv resolved,
and no table in it names it any more.

That is a shape real lockfiles hold. Flama found it in `uv.lock` files that a
repository really shipped — `zipp` in a FastAPI lock, `puremagic` and `boxlite`
in a pydantic-ai lock reached through an extra — where the resolution keeps a
package that no remaining edge names. The point of this fixture is only that
shape: a reader that treats "nothing depends on it" as "this file cannot be read"
refuses to say anything about a file that is perfectly readable.

So the tests read this file and expect a verdict: a change is reported as what it
is, transitive and production — the reach the lockfile does not record is not
known, and guessing "not reachable" would be a claim the file does not support —
rather than a refusal.

Do not reformat this directory (`prettier` ignores it, see `.prettierignore`).