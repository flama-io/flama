# Research: Python as Flama's second ecosystem

Research task #96, 2026-12-27. Nothing in this document changes code; the
experiments live in a scratch directory that was deleted before committing, and
each one is described well enough to repeat.

## Summary

**Python is a good second ecosystem, and it should be built as four separable
pieces — a `uv.lock`/`poetry.lock`/pinned-`requirements.txt` reader, a PyPI
resolver that verifies sha256 without ever building or importing a package, an
`ast`-based app-usage and API reader, and a venv + pytest + coverage runner —
because the lockfile formats are as machine-readable as `package-lock.json` and
the Python standard library (`tomllib`, `zipfile`, `ast`) can read all of them
with no new dependencies. Of the nine checks, two look provable
(`trust`, `build-test`), four are provable in part (`app-usage`, `reachability`,
`coverage`, `api-surface`), `pr-contents` can be reused where there is a lockfile,
and two stay `unknown` for now (`type-compile`, `build-output`). Confidence is high in the
lockfile and resolver parts — I read real `uv.lock`, `poetry.lock`,
`requirements.txt` and real published wheels in this repository's sandbox and
the commands are in §2–§5 — and medium in coverage, because `coverage.py` and
`pytest` are not installed here and the coverage run could not be measured, only
designed (§6, §10).**

**Decided after review, 2026-12-28:** Flama stays one project. Its core remains in
Node, and Python code is read by a small helper written in Python (§13). The same day it was
decided to start now, together with .NET, instead of waiting for a new measurement of the
JavaScript side (§12). Both languages stay experimental until they have been measured on real
pull requests.

---

## 1. What was observed, what was assumed

Everything below marked **[observed]** was produced by a command in this
worktree, with the command shown. Everything marked **[assumed]** is reasoning
that no command here confirms. Anything I could not confirm at all is collected
in §10.

Environment, **[observed]**:

| Tool                          | Result                                                                                                                                                                          |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `python3`                     | `/usr/bin/python3`, **3.14.8**                                                                                                                                                  |
| `pip3`                        | `pip 26.1.2 from /usr/lib/python3/dist-packages/pip (python 3.14)`                                                                                                              |
| `uv`                          | `/home/pedro/.local/bin/uv`, **uv 0.14.0**                                                                                                                                      |
| `poetry`                      | **not installed**                                                                                                                                                               |
| `coverage`                    | **not installed** (`import coverage` → `ModuleNotFoundError`)                                                                                                                   |
| `pytest`                      | binary at `/home/pedro/.local/bin/pytest`, shebang `#!/usr/bin/python3`, **but broken**: running it raises `ModuleNotFoundError: _pytest.config`. Its documented docs URL 200s. |
| `mypy`, `ruff`, `twine`       | **not installed**                                                                                                                                                               |
| `python3 -c "import tomllib"` | works (stdlib TOML reader)                                                                                                                                                      |
| `python3 -m venv venvtest`    | exit 0, produces `bin/python` + `bin/pip`                                                                                                                                       |
| network                       | `https://pypi.org/pypi/requests/json` → HTTP 200                                                                                                                                |

Two lessons for the implementation, both **[observed]**:

1. A tool on `PATH` is not proof the tool works. `pytest` here is a broken
   install; the runner must check that the tool _answers_, not that it exists.
2. The stdlib can do the whole lockfile job. `tomllib` parses both `uv.lock`
   and `poetry.lock` with no dependency, which matters because
   `docs/adding-an-ecosystem.md` asks the second ecosystem to stay inside the
   same guarantees as the first. These are Python modules and Flama runs on
   Node, so using them means running `python3`; §13 says how.

---

## 2. Which lockfiles to read

Three, in this order.

### 2.1 `uv.lock` — read this first

**[observed]** `uv lock` in a scratch project (`pyproject.toml` with
`requires-python = ">=3.11"`, deps `requests>=2.31,<3` + `pyyaml`, dev group
`pytest`) printed `Using CPython 3.13.12` / `Resolved 13 packages in 296ms` and
wrote a 76,450-byte `uv.lock`. Parsing it with `tomllib`:

- top-level keys: `version` (= 1), `revision` (= 5), `requires-python`
  (= `">=3.11"`), `package` (13 entries);
- each `[[package]]` has `name`, `version`, `source = { registry = "https://pypi.org/simple" }`,
  a `dependencies = [ … ]` list (the graph **is** in the lock), a `sdist` table
  and a `wheels` array. Every artifact carries `url`, `hash = "sha256:…"`,
  `size`, and `upload-time`;
- `[package.dev-dependencies]` and `[package.metadata.requires-dev]` separate
  the dependency groups from the runtime deps;
- per-dependency `marker = "sys_platform == 'win32'"` and similar appear where
  a dependency is conditional.

It is also diff-friendly, which is what `detectChanges` actually needs.
**[observed]** pinning `requests==2.31.0` and re-running `uv lock` printed
`Updated requests v2.34.2 -> v2.31.0` and the lockfile diff was **16 lines**:
one specifier line, one `version` line, one `sdist` line (url + sha256 + size +
upload-time), and the matching wheel line. A `uv.lock` reader can therefore be
as precise as the npm lockfile reader, and it carries more than the npm one:
`upload-time` in the lockfile feeds the trust check's minimum-release-age rule
with no network call at all.

Note the version axis problem: `uv.lock` is _universal_ — it records one entry
per package plus markers, and the interpreter version comes from
`requires-python`. The same lock resolves differently on 3.11 and 3.14. **[observed]**
this sandbox resolved with CPython 3.13.12 while `python3` is 3.14.8.

### 2.2 `poetry.lock` — second, and it needs PyPI to resolve

**[observed]** I downloaded a real one
(`https://raw.githubusercontent.com/python-poetry/poetry-core/main/poetry.lock`,
HTTP 200, 1541 lines) and parsed it with `tomllib`:

- header comment `# This file is automatically @generated by Poetry 2.5.1`;
- `[metadata]` with `lock-version = "2.1"`, `python-versions = ">=3.11"`,
  `content-hash = "62352901…"`;
- 48 `[[package]]` entries. Keys actually present across the file: `name`,
  `version`, `description`, `optional`, `python-versions`, `groups`
  (e.g. `["dev"]`), `markers`, `files`, `dependencies`, `extras`;
- **dependency edges exist**, in separate `[package.dependencies]` sub-tables
  (33 `[package.*]` sections of that kind), e.g. `requests 2.34.2 -> {certifi,
charset_normalizer, idna, urllib3}`, with markers inline:
  `{'version': '>=4.6.0', 'markers': 'python_version < "3.15"'}`;
- `files` is a list of `{file = "requests-2.34.2-py3-none-any.whl", hash =
"sha256:2a0d60c1…"}` — **filenames and sha256 only, no URLs**;
- **no `source` key on any of the 48 packages** (checked with `tomllib`:
  `with source: []`).

Two consequences for the resolver:

- A `poetry.lock` package must be resolved by asking PyPI which file that
  _filename_ is: `GET https://pypi.org/pypi/<name>/<version>/json`, find the
  entry whose `filename` matches, then download and check the sha256 from the
  lock. **[observed]** that endpoint works and returns `info.version`,
  `info.requires_python`, `info.requires_dist` (PEP 508 strings) and `urls` with
  `packagetype`, `filename`, `digests.sha256`, `url`.
- **[assumed]** the absence of `source` holds for PyPI packages in
  lock-version 2.1; a non-PyPI source (git, url, path) very likely does record
  one. I did not obtain such a lockfile, so treat "poetry.lock can point at a
  git checkout" as unverified and make the reader refuse those explicitly rather
  than guess. This is exactly the `inconclusive`-with-a-reason case
  `docs/adding-an-ecosystem.md` asks for.

My earlier note in the research log that poetry.lock records no dependency
graph was **wrong** — it was an artefact of grepping for `^dependencies = ` when
Poetry writes `[package.dependencies]`. Recorded here because it is the kind of
mistake the reader will make too.

### 2.3 Pinned `requirements.txt` — third, and only when it is pinned

**[observed]** `uv pip compile pyproject.toml --generate-hashes -o requirements.txt`
produced a 269-line file, 255 lines containing `hash=`, with a header comment
recording the command that generated it and `# via <parent>` provenance
comments. `uv pip compile --extra dev` **fails** with
`error: Requested extra not found: dev`, because dependency _groups_ are not
_extras_ — a small trap worth a test.

A pinned requirements file is `name==version` + hashes and no graph (only `via`
comments), so it is readable for `detectChanges` but weak for everything else.
Also **[observed]**: a bare `requirements.txt` may be neither pinned nor
generated by any tool, so the ecosystem cannot be identified by filename alone
(§8).

### 2.4 Deliberately not first

`pip-tools` output, `Pipfile.lock`, `conda` env files, and **PEP 751
`pylock.toml`** (**[observed]** the PEP exists: `https://peps.python.org/pep-0751/`
→ HTTP 200, "A file format to record Python dependencies for installation
reproducibility"). **[assumed]** `pylock.toml` is the format Flama _wants_ — a
standard, cross-tool lock — but I found no real-world sample to test against, so
it is a follow-up, not task one.

---

## 3. Getting a published version without executing its code

`docs/adding-an-ecosystem.md` states the rule ("reading a package must not run
it"). Python makes that rule _harder_ than npm, because the default install path
for an sdist executes the package's build backend. The guarantee has to be
chosen, not assumed.

**The rule I would adopt: wheels only.**

**[observed]** flags that make this true:

- `uv pip install --no-build` — `uv pip install --help` line 57: "Don't build
  source distributions";
- `uv pip install --only-binary <ONLY_BINARY>` / `pip install --only-binary :all:`
  — `pip3 install --help` line 190: "Do not use source packages";
- `uv sync --frozen` — "`uv sync --help`": "Sync without updating the `uv.lock`
  file [env: UV_FROZEN=]". **[assumed]** `--frozen` prevents a lock update but
  does not by itself prevent building an sdist, so pair it with `--no-build`.

**[observed]** a download-and-read path with no execution, using only
`urllib.request` + `zipfile` + `ast` (script reproduced in §5.3):

```
requests 2.32.5  sha256=2462f94637a34fd5…
# files=23  py.typed=[]  .pyi=0
# METADATA head: Metadata-Version: 2.4 | Name: requests | Version: 2.32.5 | …
```

A wheel is a zip; `*.dist-info/METADATA` and every `.py`/`.pyi` can be read out
of it without importing anything. That is the Python equivalent of reading an
npm tarball's `package.json` — `src/core/tarball-extract.ts` already does the
gzipped-tar half of this for npm, and `zipfile` is the same idea with a different
container. **[assumed]** so a `whl-extract.ts` beside it is a small module, not
a subsystem.

Facts worth wiring into the trust check, all **[observed]**:

- PyPI JSON exposes `yanked` and `yanked_reason` per file. `urllib3 2.0.0`'s
  files are **both yanked**, reason: _"Truncated response bodies when streaming a
  large compressed body. Upgrade to at least 2.0.2 (See:
  https://github.com/urllib3/urllib3/issues/3009)"_. `src/core/trust-rules.ts`
  has no yanked rule today; this one is nearly free.
- PyPI JSON exposes `upload_time` per file, and `uv.lock` carries
  `upload-time` per artifact — the minimum-release-age rule has a source in the
  lockfile itself.
- `digests.sha256` is always present for PyPI files. **[assumed]** PyPI does not
  allow replacing a published file, so a cached URL+hash is safe to reuse the
  way `src/core/tarball-cache.ts` reuses npm tarballs.
- **[assumed, not verified]** PEP 740 attestations. The `pip` here (26.1.2)
  does not advertise an attestation flag in `pip3 install --help`
  (`grep -i attest` → no matches), so I make no claim about what verification is
  available. Do not design against attestations yet.

Failure mode to build in from the start, mirroring `src/core/resolver.ts`'s
"no integrity hash is an error, not a skipped check": **a sdist-only package is
an error under wheel-only policy**, reported as `inconclusive` with "this package
publishes no wheel for this platform", never silently built.

---

## 4. Reading a package's public API: stubs or source?

There is no `.d.ts` convention that Python packages obey. Three sources, in
priority order, and each can be missing.

**[observed]**, from three real wheels:

| Package                          | `py.typed`                | `.pyi` files | Reading basis available                    |
| -------------------------------- | ------------------------- | ------------ | ------------------------------------------ |
| `requests 2.32.5`                | none                      | 0            | source only                                |
| `PyYAML 6.0.2`                   | none                      | 0            | source only                                |
| `types-requests 2.32.0.20241016` | `requests-stubs/py.typed` | 17           | stubs, but in a **different distribution** |

`requests` ships no `py.typed` and no stubs; its typed surface lives in a
separate `types-requests` distribution (`requests-stubs/*.pyi`, from typeshed),
which is in the app's dependency set only if the app declared it. So:

1. **stubs in the package itself** (PEP 561, `py.typed` + `.pyi`) — best;
2. **`types-<name>` stub package**, if the app depends on it — good, but the
   reader must know to look, and the stubs can lag the implementation;
3. **typeshed**, which Flama does not vendor — `unknown` unless we decide to
   fetch it;
4. **source + `ast`** — always available, never type-accurate.

**[observed]** the source-only path has real holes, using `requests/__init__.py`
from the 2.32.5 wheel:

- It has **no `__all__`**. The whole public surface is relative re-export:
  `from .api import delete, get, head, options, patch, post, put, request`,
  `from .models import PreparedRequest, Request, Response`,
  `from .sessions import Session, session`, `from .status_codes import codes`.
  A single-file reader sees four names; the real surface is ~20, all of them one
  `from .x import …` hop away. This is the same problem
  `src/core/ts-reexport-chain.ts` solves for TypeScript, and it needs the same
  answer here: walk the re-export chain until it settles.
- **[assumed, from the PEP]** a module-level `__getattr__` (PEP 562) can add
  names that no static reader can enumerate. `requests/__init__.py` has none
  (`"def __getattr__" in src` → `False`), but plenty of packages do, and when one
  is found the check must say `unknown` for the un-enumerable part.
- **C extensions are invisible.** `PyYAML 6.0.2`'s wheel contains a top-level
  `_yaml` package (the compiled libyaml bindings) with no `.pyi` and no readable
  Python. Anything re-exported from it cannot be compared statically.
- **Decorated and generated members**: `@app.route`, `@attr.s`, pydantic model
  fields create public API that is not a `def`. `ast` sees the decorator
  (`ast.unparse` on `Session.request`'s decorators → `[]`, so at least that one
  is plain) but not what the decorator builds.

**Decision I would take for `api-surface`:** define the "basis" explicitly and
print it in the finding, exactly as `src/core/js-surface.ts` and
`docs/checks.md` do for TypeScript — _stubs (PEP 561) → `types-*` → source AST_
— and never claim more than the basis shows. Flama has four statuses, `pass`,
`fail`, `differs` and `unknown`, so there is no "partial" to report: with only the
source to read, a removed name the app uses is a `fail`, and finding nothing is
`unknown`, with the reason. Comparing re-export chains and signature text for
`requests` catches removals and signature changes, but not a function that keeps
its signature and behaves differently.

---

## 5. Finding what the app uses of a package, with file and line

### 5.1 The approach

`ast` gives every import with an exact line number, and it is stdlib. Prototype
written and run against a synthetic app (full script in §5.3):

**[observed]** output for a fixture app importing `requests` and `yaml`:

```
  main.py:1: import requests
  main.py:2: from requests import get,Session
  main.py:3: from requests.adapters import HTTPAdapter
  main.py:5: import yaml
  main.py:8: call import_module('requests.api')
# 5 use(s) of ['requests', 'yaml']
# unclear: app/main.py:11: string naming the package: 'requests.sessions.Session'
# unclear: app/main.py:8: string naming the package: 'requests.api'
# unclear: app/sub/other.py:3: cannot parse (invalid syntax)
```

That is the shape `src/core/ts-app-usage.ts` produces, and it satisfies
`docs/checks.md`'s promise of "with file and line" for the removed-package case.

### 5.2 What it does not settle

**Two gaps in the prototype itself**, both needed before the check is useful:

- **It lists imports, not uses.** `import numpy as np` is one line; the break is
  at `np.float`, somewhere else in the file. The scanner has to follow each
  imported name to the attributes and calls made on it, with the line of each.
  Most of §9 is only visible that way.
- **The name you install is not always the name you import.** `PyYAML` is
  imported as `yaml`. **[observed]** the 6.0.2 wheel has a `top_level.txt`, and
  its top-level folders are `yaml`, `_yaml` and `PyYAML.libs`. `top_level.txt` is
  not guaranteed, so read the names from the wheel's `RECORD` and never guess
  them from the package name.

Beyond those, each of these needs an explicit `unknown` note; none may be silently ignored:

- `from pkg import *` — the set of names cannot be known statically;
- `importlib.import_module(variable)`, `__import__(expr)` — non-literal
  specifier (the prototype flags these);
- **entry points and plugin strings**, which live in `pyproject.toml`
  (`[project.entry-points]`), `setup.cfg`, or an installed package's
  `entry_points.txt` (**[observed]** in the pytest 8.3.4 wheel), not in `.py`
  files — a Django app or a pytest plugin is used _by configuration_, so the scan
  must read those places too;
- relative imports inside the app's own package (`from . import main`) — belong
  to the app, not the dependency, and must not be counted as usage of a
  same-named local package;
- conditional imports (`if TYPE_CHECKING:`, `try: import ujson except
ImportError:`) — real usage, but optional; dropping one changes nothing at
  runtime, so a "removed package still imported" finding here should be
  `unknown` with the guard shown, not `breaking`;
- files that fail to parse (the prototype reports `cannot parse (invalid syntax)`
  and continues — same discipline as the TS scanner).

### 5.3 Repeating the experiments

Everything below ran inside `…/flama-task-96/.scratch/` and the directory was
deleted afterwards; no package was installed system-wide.

```sh
# 1. a real uv.lock
mkdir .scratch && cd .scratch
cat > pyproject.toml <<'TOML'
[project]
name = "demo"
version = "0.1.0"
requires-python = ">=3.11"
dependencies = ["requests>=2.31,<3", "pyyaml"]
[dependency-groups]
dev = ["pytest"]
TOML
uv lock                                   # "Using CPython 3.13.12 / Resolved 13 packages"
uv pip compile pyproject.toml --generate-hashes -o requirements.txt
sed -i 's/requests>=2.31,<3/requests==2.31.0/' pyproject.toml
uv lock                                   # "Updated requests v2.34.2 -> v2.31.0"
diff <previous-uv.lock> uv.lock           # 16 lines

# 2. a real poetry.lock
curl -sSL https://raw.githubusercontent.com/python-poetry/poetry-core/main/poetry.lock -o poetry.lock
python3 -c 'import tomllib;d=tomllib.load(open("poetry.lock","rb"));print(d["metadata"],len(d["package"]))'

# 3. read a published wheel without executing it
#    (urllib + zipfile + ast only; see the script quoted above)
python3 - <<'PY'
import io,json,urllib.request,zipfile
m=json.load(urllib.request.urlopen("https://pypi.org/pypi/requests/2.32.5/json"))
w=next(u for u in m["urls"] if u["packagetype"]=="bdist_wheel")
z=zipfile.ZipFile(io.BytesIO(urllib.request.urlopen(w["url"]).read()))
print([n for n in z.namelist() if n.endswith(("py.typed",".pyi"))])
print(z.read("requests/__init__.py").decode()[-900:])
PY

# 4. app usage scan (§5.1 prototype: rglob("*.py"), ast.walk, four node kinds)
# 5. coverage-line → function mapping, §6.2
```

---

## 6. Building, testing and measuring coverage on both versions

### 6.1 The two axes

npm has one version axis (the package). Python has **two**: the package version
and the interpreter version. `requires-python` (**[observed]** `>=3.7` for
requests 2.31.0, `>=3.9` for requests 2.32.5, `>=3.8` for PyYAML 6.0.2) means a
package upgrade can be a Python-support change with no API change, and a
package can be fine while the app's interpreter is not supported. **[assumed]**
The report should state the interpreter used for every build/test result, the
way `src/core/check-build-output.ts` states its platform and Node version.

### 6.2 What a Python coverage run looks like

Design, mirroring `src/core/coverage-run.ts` (throwaway copy of the app, clean
install, then test, with a narrowed child env from `src/core/child-env.ts`):

1. copy the app to a temp dir (`copyApp`), check out the base or PR side;
2. `python3 -m venv .venv` — **[observed]** works here, exit 0;
3. install from the lockfile, wheel-only: `uv sync --frozen --no-build` or
   `uv pip install --no-deps --no-build …` for a single package;
4. `coverage run -m pytest` then `coverage json -o coverage.json`;
5. map lines to functions with `ast`.

Step 5 is the part that needs a real decision, and I prototyped it against a
real file. **[observed]** with `requests/sessions.py` from the 2.32.5 wheel:

- a naive top-level walk yields **5 units**, and `Session` spans lines 356–816,
  so every line in the class maps to one giant unit — useless;
- recursing into `ClassDef` bodies yields **30 units**, and picking the
  _smallest containing_ span gives the right answer:

```
line 640 -> ('Session.put', 639, 649)
line 651 -> ('Session.patch', 651, 661)
line 61  -> ('merge_setting', 61, 88)
```

So: recurse, name units `Class.method`, and choose the innermost containing
range. **[assumed]** `coverage json` reports per-file `executed_lines` /
`missing_lines` (documented at `https://coverage.readthedocs.io/en/latest/`,
which the docs site titles "Coverage.py — Coverage.py 7.18.1 documentation");
I could **not** run it here, so the exact field names and the branch-coverage
shape are unverified (§10). The line→unit mapping above is verified; the
coverage-feed is not.

Granularity note: coverage.py reports lines, V8 reports ranges with a count.
`src/core/coverage-v8.ts` has no "partial": a range with a count above zero ran.
Use the same rule here, and leave out the `def` line itself, because Python runs that
line when the module is imported, whether or not the function is ever called.

### 6.3 Build and test

**[assumed]**, because no Python app was built here: for a plain application
there is often **no build step**, which `check-build-output.ts`'s header already
anticipates ("An application with no build step passes without `standalone`").
For a _library_, "build" means PEP 517 (`python -m build`) producing an sdist +
wheel, which executes the build backend — allowed only inside the throwaway
copy, and only if the project declares a build backend we trust. Test
discovery is `pytest` (config in `pyproject.toml` `[tool.pytest.ini_options]` or
`pytest.ini`); `python -m pytest` is the invocation to use, not the `pytest`
binary, since **[observed]** the binary on this box is broken while
`python3 -m …` would at least fail loudly and identically.

---

## 7. Which checks could be proven, and which must say `unknown`

| Check          | Verdict for Python                                     | Basis                                                                                                                                                                                                                                                                                    |
| -------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app-usage`    | **provable, once uses are followed**                   | `ast` over the app's `.py` files gives exact file:line for imports (§5.1, verified). Following names to their uses and mapping package names to import names (§5.2) is still to be built. `unknown` for the rest of the §5.2 list, reported per-site.                                    |
| `reachability` | **provable for some apps**                             | the `Import`/`ImportFrom` graph is explicit, but frameworks load modules named in strings: Django's `INSTALLED_APPS`, entry points, `import_module`. Any of those in reach makes the answer `unknown`, so expect that often. Reuses `src/core/ts-reachability.ts`'s shape, not its code. |
| `trust`        | **provable, stronger than npm's**                      | sha256 in every lockfile entry (§2), `yanked` + `yanked_reason` and `upload_time` from PyPI JSON (§3, verified), `requires_python` compatibility.                                                                                                                                        |
| `build-test`   | **provable, with two caveats**                         | venv + `--no-build` + `coverage run -m pytest` (§6). Caveats: interpreter axis, and sdist-only packages must be refused.                                                                                                                                                                 |
| `coverage`     | **provable in design, unmeasured here**                | line→innermost-unit mapping verified (§6.2); `coverage json` feed unverified.                                                                                                                                                                                                            |
| `api-surface`  | **breaks provable, "nothing changed" often `unknown`** | stubs when PEP 561 or a `types-*` package exists; otherwise source-AST re-export chains. `requests`-style packages have no stubs (§4). Dynamic surface (PEP 562 `__getattr__`, decorators, C extensions) is `unknown` and must be said.                                                  |
| `type-compile` | **mostly `unknown`**                                   | the npm version compiles with and without the package. Python's analogue needs `mypy` **and** stubs; without stubs mypy says "missing library stubs", which is not a verdict about the package. Do not ship this check until a stub-availability rule is written.                        |
| `build-output` | **`unknown`**                                          | Python wheels are not byte-stable across builds/environments and most apps have no build. Compare installed file lists at best; do not claim byte equality.                                                                                                                              |
| `pr-contents`  | **reuse, with a gap**                                  | language-agnostic, but it keys off lockfiles; a Python project may have no lockfile at all, which must be an `inconclusive` reason, not a pass.                                                                                                                                          |

The tally: **two provable** (`trust`, `build-test`), **four provable in part**
(`app-usage`, `reachability`, `coverage`, `api-surface`), **two that stay `unknown`**
(`type-compile`, `build-output`), and `pr-contents` reused where there is a lockfile.
`docs/adding-an-ecosystem.md` explicitly wants that ("add checks one at a time
answering `unknown` until real").

---

## 8. What must change in the `Ecosystem` interface

Today (`src/ecosystems/ecosystem.ts`, 41 lines) the interface is four members:
`id`, `lockfiles`, `detectChanges`, `runChecks`. Its own docstring says the
interface "has only been used by that one implementation, so expect the second
to change it." Five changes, in the order they bite.

1. **`src/types.ts:774` — `EcosystemId` is `"npm"` only.** Add `"python"`. The
   report struct carries `readonly ecosystem: EcosystemId`
   (`src/types.ts:784`) and `src/commands/check.ts` stamps
   `ecosystem.id` into it at lines 454, 512, 595 and into
   `inconclusiveReport` at 490, so that part needs no new plumbing.
2. **`lockfiles: readonly string[]` is the wrong shape for Python.**
   `src/ecosystems/index.ts` `ecosystemFor()` picks by `posix.basename(lockfile)`
   and falls back to `ECOSYSTEMS[0]`. `uv.lock` and `poetry.lock` are unique
   names, but **`requirements.txt` is not**: any project can have one, pinned or
   not, generated by any tool. Replace the name list with a content probe —
   e.g. `readonly detects: (path: string, cwd: string) => Promise<boolean>` — or
   keep `lockfiles` for the unique names and add an optional `matches()` for the
   ambiguous ones. Without this, a JS repo with a stray `requirements.txt` gets
   the Python ecosystem.
3. **`ChangedPackagesResult.lockfileVersion` is typed `2 | 3`** (`src/core/lockfile-diff.ts`),
   which is npm's lockfileVersion. Poetry has `lock-version = "2.1"` and uv has
   `version = 1` + `revision = 5` (**[observed]**, §2). Widen it to a string or
   an opaque token; a numeric literal union cannot represent either.
4. **`PackageChange` carries npm assumptions.** `alias` (npm workspace alias) and
   `integrityChanged` (npm's `integrity` string) have no Python meaning; Python
   needs, at minimum, `sha256` (different algorithm — do not reuse the field
   without saying so), `requiresPython` change, and _extras/groups/markers_
   change (a package whose marker now excludes the app's platform is a real
   change with no version change at all). Prefer a per-ecosystem extension
   point over adding Python-only optional fields to the shared type: either an
   `ecosystemFacts?: unknown` on `PackageChange` narrowed by `ecosystem.id`, or a
   discriminated union. `name`, `kind`, `fromVersion`, `toVersion`, `role`,
   `scope`, `lockfilePath` all carry over cleanly.
5. **`CheckContext.registryUrl`** (`src/core/checks.ts:48`+, "npm registry base
   URL override") is npm-named; Python needs an index/base URL (PyPI, or a
   private mirror). Rename or generalise to something like
   `registryUrl?: { readonly npm?: string; readonly pypi?: string }` **before**
   a second ecosystem starts depending on the name.

Things that need **no** change, which is good news:

- `ChangedPackagesOptions` (`baseRef`, `cwd?`, `lockfile?`) is generic and the
  base-side read via `git show <ref>:<lockfile>` works for any lockfile.
- `SharedWork` (`src/core/shared-work.ts`) is a generic promise-deduplicator
  keyed by string — no npm in it.
- `CheckDefinition` / `CHECK_DEFINITIONS` (`src/core/checks.ts`) already
  supports a definition with `run?: undefined` reporting `unknown`, which is
  exactly the Python first-release shape in §7.
- `src/core/package-facts.ts` is npm-shaped by design (`exports`, `engines.node`,
  `peerDependencies`); Python needs its own analogue reading `METADATA`
  (`Requires-Python`, `Requires-Dist`, `Provides-Extra`) and `entry_points.txt` — a new
  module, not a change to this one.
- The resolver is npm-protocol-hardcoded: `DEFAULT_REGISTRY_URL =
"https://registry.npmjs.org"` (`src/core/resolver.ts:81`), and
  `src/core/fake-registry.ts` exists precisely so tests never hit the real
  registry. A Python resolver therefore needs a **fake PyPI** built the same
  way (localhost, real zip bytes, wrong-hash and yanked switches) before any
  resolver code can be tested at all. That is a task of its own (§11, T4).

---

## 9. Five real Python upgrades that broke users

All five links were fetched in this session and returned HTTP 200, and the quoted
behaviour was read from the page or the release file, not from memory. Release
dates come from `https://pypi.org/pypi/<name>/<version>/json` (`upload_time`).

1. **PyYAML 5.1 → 6.0: `yaml.load()` starts requiring `Loader`.**
   `https://github.com/yaml/pyyaml/blob/main/CHANGES` (fetched). The 5.1 entry
   (2019-03-13) lists PR 257 "Deprecate yaml.load and add FullLoader and
   UnsafeLoader classes"; the 5.2 entry (2019-12-02) opens with _"Repair
   incompatibilities introduced with 5.1. The default Loader was changed, but
   several methods like add_constructor still used the old default"_; and the 6.0
   entry (2021-10-13) lists PR 561 _"always require `Loader` arg to `yaml.load()`"_.
   A good regression case for two checks. **[observed]** in the released sources,
   5.4.1 has `def load(stream, Loader=None)` and 6.0.2 has `def load(stream, Loader)`:
   an argument became required, so `api-surface` can catch it from the signature, and
   `app-usage` can name each `yaml.load(x)` call that lacks it. The changed default
   Loader in 5.1 is the opposite case: same signature, other behaviour, and only the
   project's own tests can show it.
2. **NumPy 1.20 → 1.24: the `np.float`-style aliases are removed.**
   `https://numpy.org/doc/stable/release/1.24.0-notes.html` (fetched): _"The
   deprecation for the aliases np.object, np.bool, np.float, np.complex, np.str,
   and np.int is expired (introduces NumPy 1.20)"_, plus the removal of the
   `normed` keyword from `np.histogram`. NumPy 1.24.0 released 2022-12-18.
   Almost two years of deprecation warnings (1.20.0 is from 2021-01-30), then a hard `AttributeError` — the case for
   a check that reads _deprecation_ signals, not just removals.
3. **Django 3.2 → 4.0: the `force_text`/`ugettext` family removed.**
   `https://docs.djangoproject.com/en/stable/releases/4.0/` (fetched): _"Features
   deprecated in 3.0 … are removed in Django 4.0. `django.utils.http.urlquote()`,
   `urlquote_plus()`, `urlunquote()` and `urlunquote_plus()` are removed.
   `django.utils.encoding.force_text()` and `smart_text()` are removed.
   `django.utils.translation.ugettext()`, `ugettext_lazy()`, … are removed."_
   Django 4.0 released 2021-12-07. A pure `app-usage` + `api-surface` case: the
   names are gone from the module, and the app imports them by name.
4. **Flask 2.2 → 2.3: config keys and decorators removed.**
   `https://flask.palletsprojects.com/en/stable/changes/` (fetched), Version
   2.3.0 (released 2023-04-25): _"The `FLASK_ENV` environment variable, `ENV`
   config key, and `app.env` property are removed. The `JSON_AS_ASCII`,
   `JSON_SORT_KEYS`, … config keys are removed. The `app.before_first_request`
   and `bp.before_app_first_request` decorators are removed."_ Also drops
   Python 3.7. Two things Flama must read: removed names **and** removed config
   keys / environment variables, which no import scan sees.
5. **urllib3 1.26 → 2.0: `HTTPResponse.strict` and friends removed.**
   `https://urllib3.readthedocs.io/en/stable/v2-migration-guide.html` (fetched):
   _"AttributeError: 'HTTPResponse' object has no attribute 'strict' — The strict
   parameter is unneeded with Python 3 and should be removed."_ urllib3 2.0.0
   released 2023-04-26. The extra lesson, **[observed]**: **both 2.0.0 files are
   yanked** on PyPI with reason _"Truncated response bodies when streaming a
   large compressed body. Upgrade to at least 2.0.2"_. So this upgrade is both a
   breakage case _and_ a trust case — a resolver that ignores `yanked` would
   happily install the broken release.

**Two more candidates, weaker evidence:** pydantic 1 → 2 (released 2023-06-30;
the migration guide at `https://docs.pydantic.dev/latest/migration/` returns 200
but is JS-rendered, so I could not verify any specific claim from it — the only
detail I confirmed is that the v2.0.3 release notes cite moving `PyObject` to
`ImportString`); and pytest 8.0.0 (released 2024-01-27; the changelog at
`https://docs.pytest.org/en/stable/changelog.html` fetched fine, but the removals
are on a separate deprecations page I did not verify).

---

## 10. Could not verify

Stated plainly so nobody builds on these:

- **Coverage numbers.** `coverage.py` and `pytest` are not installed here and I
  did not install them, so §6.2's `coverage json` field names, branch-coverage
  shape and runtime cost are unmeasured. The line→function mapping _is_ measured.
- **`poetry.lock` with a non-PyPI source.** No sample obtained; the "no `source`
  key" finding covers PyPI packages only.
- **PEP 751 `pylock.toml`.** The PEP exists (HTTP 200); no real file seen.
- **PEP 740 attestations.** `pip 26.1.2`'s `install --help` shows no attestation
  flag; no claim made.
- **mypy behaviour without stubs.** `mypy` is not installed; §7's `type-compile`
  verdict is reasoning from PEP 561, not a measurement.
- **Current versions and prices.** Every version quoted here was read from PyPI
  on 2026-12-27 and will be stale tomorrow. Nothing in this document prices
  anything.
- **How long a Python coverage run takes** on a real app: unknown. The npm path's
  timings in `src/core/coverage-run.ts` are not a proxy, because a venv build is a
  different order of cost from `npm ci`.

---

## 11. Task split

Most tasks are about a day. T4, T5 and T12 are larger and should be split when they
are picked up. T1 also sets up the helper of §13, with only the question it needs.

**T1 is built.** `uv.lock` is read by the helper (`helpers/python/uv_lock.py`, question
`read-uv-lock`), turned into entries and changes in `src/core/uv-lock-snapshot.ts` and
`src/core/uv-lock-diff.ts`, and reported by `detectUvLockChanges` in `src/core/uv-lock-changes.ts`;
`src/ecosystems/python.ts` is the ecosystem, and every check it has answers `unknown`. Two things
differ from the plan above:

- The upload time and the sha256 are read and kept, but not yet reported as part of a change: the
  trust rules that would use them (T13) are not written. What a change reports today is the
  version, the kind of change, the role and the scope.
- `lockfileVersion` is now `number | string`, as §8 item 3 asked; it is uv's `version` field.

Fixtures are real lockfiles written by `uv lock` (uv 0.14.0, CPython 3.13.12, revision 5) in
`tests/fixtures/python/uv-lock/`, edited only where a second resolution is not reproducible; that
directory is in `.prettierignore`, because rewriting uv's output would make it not uv's output.

- **T1 — Python lockfile reader (`uv.lock`).** Implement `detectChanges` for
  `uv.lock` with `tomllib`, in the Python helper, returning `name/kind/fromVersion/toVersion` plus the
  sha256 and `upload-time` already in the file, and `inconclusive` for anything
  it cannot read.
- **T2 — `EcosystemId` and the interface changes in §8.** Add `"python"` to
  `src/types.ts:774`, generalise `registryUrl`, widen `lockfileVersion`, and
  give `PackageChange` a per-ecosystem facts slot — with the npm tests still
  green.
- **T3 — Ecosystem selection by content, not just filename.** Make `ecosystemFor`
  probe ambiguous lockfiles (`requirements.txt`) and fall back to the current
  basename behaviour otherwise.
- **T4 — Fake PyPI + Python resolver with sha256 verification.** Build
  `src/core/fake-pypi.ts` the way `fake-registry.ts` builds a fake npm, then a
  resolver that downloads wheel-only, verifies the lock's sha256 and refuses an
  sdist-only package.
- **T5 — Python app-usage scanner.** Build on §5.1,
  as part of the Python helper: uses and not only imports, import names from the
  wheel's `RECORD`, the `unknown` list from §5.2 and entry points from `pyproject.toml` /
  `setup.cfg`.
- **T6 — `app-usage` check on Python.** Wire T5 to `CheckId "app-usage"` so a
  removed-but-still-imported package reports file:line.
- **T7 — Public-API reader with a declared basis.** Read stubs → `types-*` →
  source AST, print the basis in the finding, and report `unknown` for PEP 562
  `__getattr__` and C-extension re-exports.
- **T8 — `api-surface` check on Python.** Wire T7 up: `fail` for a break in
  something the app uses, `unknown` and never `pass` when only the source could be
  read and nothing was found.
- **T9 — venv + wheel-only install runner.** Temp app copy, `python3 -m venv`,
  `--no-build` install, narrowed child env, and a hard failure when the tool does
  not answer.
- **T10 — `build-test` check on Python.** Run pytest on both versions through T9
  and classify failures with the existing `build-test-classify.ts`.
- **T11 — Coverage line→unit mapping.** Recurse `ast` into classes, pick the
  innermost containing range, and unit-test it against the `requests/sessions.py`
  fixture (5 top-level units vs 30 recursive; lines 640/651/61).
- **T12 — `coverage` check on Python.** Feed `coverage json` into T11 and the
  existing `coverage-diff.ts` / `coverage-judge.ts`, verifying the field names
  against a real `coverage.py` first.
- **T13 — Python trust rules.** Add the yanked rule, minimum-release-age from
  `upload-time`/`upload_time`, and `requires_python` compatibility.
- **T14 — Regression suite from §9.** Five fixtures — PyYAML, NumPy, Django,
  Flask, urllib3 — each asserting the check that should catch it, with the
  yanked urllib3 release as the trust case.
- **T15 — Docs.** Update `docs/adding-an-ecosystem.md` with what Python actually
  changed about the interface, and add `docs/python.md` in the style of
  `docs/typescript.md`.

---

## 12. Recommendation

**Do it, but not yet** (decided 2026-12-28, and changed later that day: work starts now, see the
summary). On 2026-12-27 Flama was run on 26 JavaScript upgrades that
broke a project and were reverted. It caught 3 (12%), under the bar of 1 in 5 set
beforehand. Most of the others ended `inconclusive` or without a report. Python
would inherit those causes and add its own. First finish the fixes under way and
pnpm and yarn support, then measure again on new upgrades. Start Python if that
clears the bar.

Then, in this order:

1. **The foundation, T1–T4:** the `uv.lock` reader with the helper of §13, the
   interface changes of §8, and a wheel-only PyPI resolver with a fake PyPI.
2. **`trust` (T13),** which needs only data that is known to exist: sha256, yanked
   and upload time.
3. **`build-test` (T9–T10).** Many Python packages ship no types, so the project's
   own tests are the best evidence there is. They should not wait for the readers.
4. **`app-usage` (T5–T6), then `api-surface` (T7–T8).**
5. **`coverage` (T11–T12),** after its field names have been checked against a real run.

Build the regression suite (T14) alongside, one case with each check that should
catch it. Leave `type-compile` and `build-output` at `unknown` until someone has
measured them on a real app.

---

## 13. One project, with a helper per language

Decided 2026-12-28, after considering separate projects (`flama-node`,
`flama-python`, `flama-dotnet`).

**Each language is read with its own tools.** Every working experiment in this
report uses Python's own `ast` and `tomllib`. Rebuilding those in TypeScript would
be more work and less exact.

**Flama stays one project.** §8 found that much of it does not depend on the
language, and the verdicts, policy, report, exit codes and GitHub Action are meant
to be shared. In separate projects each fix would be made several times, and
`breaking` could come to mean different things.

- **The core stays in Node and decides everything:** verdicts, policy, reports,
  downloads, and running installs, builds and tests.
- **A helper is a small program in the language it reads.** It answers questions such
  as "what changed in this lockfile?", "what does this package export?" and "where
  does the project use it?". It gets a job as JSON and gives back facts as JSON,
  never a verdict. The type check already works this way inside Flama: a separate
  process gets a job file and returns plain data.
- **A helper reads code and never imports it.** The Python one uses the standard
  library only and runs with `python3 -I`, so that no file of the project is loaded
  in place of a standard module.
- **No answer is `unknown`.** That covers a missing or too old `python3`, a crash, a
  time limit and output that does not have the expected form.
- **All helpers live in this repository,** so that a change to the JSON and to every
  helper is tested together. The Python scripts ship inside `@flama-io/cli`. A helper
  that has to be compiled, as a .NET one probably would, may get a package of its own.
  The command stays `flama check`.

**Costs.** Flama itself needs Node, also in a Python project. If that keeps teams
away, it can be shipped as a standalone program. `ast` only parses the syntax its own
Python version knows, so a project must be read with the Python it runs on.

**Still open.** The JSON format is designed with T1, from real needs of two
languages, not before. How .NET code would be read has not been researched (#98).

## 14. The first helper, measured

2026-12-28. The helper in `helpers/python/` follows each use of a package through the source of both
versions. It ran on published libraries as if they were the project, 15 upgrades in all. Nothing was
installed or imported.

**Upgrades that these libraries are known to work with** should give no alarm:

| Project                      | Upgrade                  | Uses found | Breaks                                        | Time  |
| ---------------------------- | ------------------------ | ---------- | --------------------------------------------- | ----- |
| Flask 2.2.5                  | Werkzeug 2.2.2 to 2.2.3  | 107        | 0                                             | 0.5 s |
| Flask 2.2.5                  | Jinja2 3.0.3 to 3.1.2    | 15         | 0                                             | 0.3 s |
| Flask 2.2.5                  | click 8.0.4 to 8.1.7     | 76         | 0                                             | 0.4 s |
| requests 2.31.0              | urllib3 1.26.18 to 2.0.2 | 76         | 0                                             | 0.2 s |
| Django REST framework 3.14.0 | Django 3.2.25 to 4.0     | 636        | 0                                             | 2.6 s |
| Django REST framework 3.14.0 | Django 4.0 to 4.2        | 636        | 1, in code that already handles both versions | 2.6 s |
| pandas 1.5.3                 | numpy 1.23.5 to 1.24.0   | 4,674      | 0; 1,291 places not known                     | 5.2 s |
| celery 5.2.7                 | click 8.0.4 to 8.1.7     | 251        | 0                                             | 1.1 s |

**Upgrades outside of what they supported**, several of which are well known for breaking people:

| Project                 | Upgrade                    | Found                                                                                                |
| ----------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------- |
| Flask-Login 0.6.2       | Werkzeug 2.2.3 to 3.0.0    | `url_decode` and `url_encode` are gone                                                               |
| black 21.12b0           | click 8.0.4 to 8.1.7       | `click._unicodefun` is gone; the code catches `ModuleNotFoundError`, but Python raises `ImportError` |
| Jinja2 2.11.3           | MarkupSafe 2.0.1 to 2.1.0  | `soft_unicode` is gone, in three files                                                               |
| botocore 1.29.0         | urllib3 1.26.18 to 2.0.2   | `DEFAULT_CIPHERS` is gone                                                                            |
| requests-toolbelt 0.9.1 | urllib3 1.26.18 to 2.0.2   | `urllib3.contrib.appengine` is gone; not certain, because it is the second way of importing it       |
| Flask-SQLAlchemy 2.5.1  | SQLAlchemy 1.4.46 to 2.0.0 | `Session.get_bind` no longer takes the arguments it is given                                         |
| Flask 2.2.5             | Werkzeug 2.2.3 to 3.0.0    | `Client.cookie_jar` is gone, in code that already expects that                                       |

These were chosen by hand, so they show that the method works and not how often it helps. Libraries
are also written more carefully than most applications. The measurement on real pull requests decides.

What it does not see: code that a package makes while it runs, compiled modules without a type stub,
objects whose class is not written anywhere, and functions that keep their form and behave differently.
All but the last are reported as not known. **The wheel matters:** PyPI has a Python 2 wheel for PyYAML
5.4.1 next to the others, and reading that one gives wrong answers about a Python 3 project.
