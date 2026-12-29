"""Reads a uv.lock with the standard library, for the questions in flama_helper.py.

`uv lock` writes the dependency set it settled on for a project to `uv.lock`:
every package, the version it chose, where the package came from and what it
depends on. This module hands that over as JSON and stops there. What a change
means, and whether a pull request can be trusted, is decided in TypeScript
(`src/core/uv-lock-*.ts`).

It only reads. It never runs the project or any of the packages it names, and it
uses nothing but the standard library, so reading a lockfile installs nothing.
"""

# The uv lock format Flama reads. `version` is the format, `revision` how uv
# writes it: uv raises the revision when it changes the meaning of a table, so a
# lockfile of a newer revision can say something different from what this reads.
NEWEST_REVISION = 5

# The tables under `source`. Exactly one is present: a package comes from one
# place, and which place it is decides whether there is a version to check.
SOURCES = ("registry", "editable", "virtual", "git", "directory", "url")


def read(job):
    """The packages of a uv.lock, as written in it.

    Raises `ValueError` with a sentence about the file, starting with "it", so that
    a caller can say "`uv.lock` cannot be read: it is not valid TOML" and nothing
    here has to know what the caller calls the file.
    """
    path = job.get("path")
    if not isinstance(path, str) or path == "":
        raise ValueError("it was given no path to read")
    document = load(path)
    version = document.get("version")
    if version != 1:
        raise ValueError(
            "it is uv lock version %s, and Flama reads version 1"
            % describe(version)
        )
    revision = document.get("revision")
    if isinstance(revision, int) and revision > NEWEST_REVISION:
        raise ValueError(
            "it was written by uv at revision %d, newer than the revision %d this reads"
            % (revision, NEWEST_REVISION)
        )
    packages = document.get("package")
    if not isinstance(packages, list):
        raise ValueError("holds no [[package]] tables, so it names no packages")
    return {
        "lockVersion": version,
        "revision": revision if isinstance(revision, int) else None,
        "requiresPython": text(document.get("requires-python")),
        "packages": [package(entry) for entry in packages],
    }


def load(path):
    """The TOML of `path`, with the standard library reader Python 3.11 added."""
    import tomllib

    try:
        handle = open(path, "rb")
    except OSError as error:
        raise ValueError("it could not be opened (%s)" % (error.strerror or error))
    with handle:
        try:
            return tomllib.load(handle)
        except tomllib.TOMLDecodeError as error:
            raise ValueError("it is not valid TOML (%s)" % error)


def package(entry):
    """One `[[package]]` table, checked for the shape Flama reads."""
    if not isinstance(entry, dict):
        raise ValueError("it holds a package that is not a table")
    name = entry.get("name")
    if not isinstance(name, str) or name == "":
        raise ValueError("it holds a package with no name")
    version = entry.get("version")
    return {
        "name": name,
        "version": version if isinstance(version, str) else None,
        "source": source(entry.get("source"), name),
        "artifact": artifact(entry.get("sdist")),
        "resolutionMarkers": strings(entry.get("resolution-markers")),
        "dependencies": dependencies(entry.get("dependencies")),
        "optionalDependencies": groups(entry.get("optional-dependencies")),
        "devDependencies": groups(entry.get("dev-dependencies")),
    }


def source(value, name):
    """Where a package came from: which table of `source`, and its value.

    A git address is split, so that the commit a package was resolved to comes
    over beside the repository it came from: see `git_address`.
    """
    if not isinstance(value, dict):
        raise ValueError("its package %s has no source, so its origin is unknown" % name)
    kinds = [kind for kind in SOURCES if kind in value]
    if len(kinds) != 1:
        raise ValueError(
            "its package %s has %s sources, and a package comes from one place"
            % (name, describe(len(kinds)))
        )
    kind = kinds[0]
    address = text(value.get(kind))
    if kind == "git" and address is not None:
        repository, ref, commit = git_address(address, value)
        return {"kind": kind, "url": repository, "ref": ref, "commit": commit}
    return {"kind": kind, "url": address, "ref": None, "commit": None}


def git_address(address, value):
    """A git address split into the three things in it, which move apart.

        https://github.com/example/tool.git
        https://github.com/example/tool.git?rev=main
        https://github.com/example/tool.git#8f1c0de
        https://github.com/example/tool.git?rev=6c64410#6c64410

    The repository is what the requirement named, `ref` the branch or tag it asked
    for, and `commit` the one uv resolved it to — the only part that says what a
    build will get. None of the three is a key of the table: uv writes all of them
    inside the one address, so a reader that takes the address whole sees a package
    whose repository never changed when its commit did, and reports no change.
    A `rev`, `tag` or `branch` key beside the address is read too, being the same
    thing written where uv used to write it.

    :param address: The `git` value of a `source` table.
    :param value: That table, for the keys written beside the address.
    :returns: The repository, and the ref and commit found in the address.
    """
    head, _, fragment = address.partition("#")
    repository, _, query = head.partition("?")
    asked = dict(part.split("=", 1) for part in query.split("&") if "=" in part)
    for key in ("rev", "tag", "branch"):
        ref = asked.get(key) or text(value.get(key))
        if ref:
            return repository, ref, fragment or None
    return repository, None, fragment or None


def artifact(value):
    """The source distribution a package was resolved to, for a fingerprint."""
    if not isinstance(value, dict):
        return None
    url = text(value.get("url"))
    if url is None:
        return None
    return {"url": url, "hash": text(value.get("hash"))}


def dependencies(value):
    """A `dependencies` array: names, each with the marker it holds for."""
    if value is None:
        return []
    if not isinstance(value, list):
        raise ValueError("it holds dependencies that are not an array")
    edges = []
    for edge in value:
        if not isinstance(edge, dict):
            raise ValueError("it holds a dependency that is not a table")
        name = edge.get("name")
        if not isinstance(name, str) or name == "":
            raise ValueError("it holds a dependency with no name")
        edges.append({"name": name, "marker": text(edge.get("marker"))})
    return edges


def groups(value):
    """An `optional-dependencies` or `dev-dependencies` table."""
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise ValueError("it holds a dependency group that is not a table")
    groups = {}
    for group, edges in value.items():
        if not isinstance(group, str):
            raise ValueError("it holds a dependency group with no name")
        groups[group] = dependencies(edges)
    return groups


def strings(value):
    """An array of strings, as `resolution-markers` and markers are written."""
    if value is None:
        return []
    if not isinstance(value, list):
        return []
    return [item for item in value if isinstance(item, str)]


def text(value):
    """`value` as a string, or `None` when it is not one."""
    return value if isinstance(value, str) else None


def describe(value):
    """A value as it is written, for a sentence a reader reads."""
    return repr(value)
