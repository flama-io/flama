/**
 * `uv.lock` through git and the Python helper, against a lockfile uv really wrote.
 *
 * The base side is `tests/fixtures/python/uv-lock/uv.lock`, which `uv lock` really
 * wrote (see the README in that directory). The head side is a small edit of that
 * file in the working tree, which is what a pull request looks like from here: git
 * holds the old copy, the reader gets the new one.
 *
 * These run the Python helper, so they need Python 3.11 — the same requirement
 * `core/helper.test.ts` has — and nothing else: no package is installed, no
 * project is built or run.
 */

import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { PackageChange } from "./lockfile-diff.js";
import { detectUvLockChanges } from "./uv-lock-changes.js";

/** The lockfile `uv lock` wrote, and the manifest it resolved. */
const FIXTURE = resolve(import.meta.dirname, "../../tests/fixtures/python/uv-lock");
const BASE_LOCK = readFileSync(join(FIXTURE, "uv.lock"), "utf8");
const BASE_MANIFEST = readFileSync(join(FIXTURE, "pyproject.toml"), "utf8");
/** A workspace whose root holds no package of its own, and a lockfile with an unreached entry. */
const WORKSPACE = resolve(import.meta.dirname, "../../tests/fixtures/python/uv-workspace");
const UNREACHED = resolve(import.meta.dirname, "../../tests/fixtures/python/uv-unreached");

let scratch = "";
let sequence = 0;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "flama-uv-test-"));
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function freshDir(name: string): string {
  const dir = join(scratch, `${sequence++}-${name}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function git(args: readonly string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/**
 * A repository holding a project whose manifest is the fixture's, whose committed
 * `uv.lock` is `base` and whose working tree holds `head`.
 *
 * @param path Where in the repository the lockfile is. `--lockfile` names a path,
 *   and a lockfile does not have to sit at the root.
 * @returns The base ref, which is what a comparison compares against.
 */
function repository(
  dir: string,
  base: string = BASE_LOCK,
  head: string = base,
  path: string = "uv.lock",
): string {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), base, "utf8");
  if (path === "uv.lock") writeFileSync(join(dir, "pyproject.toml"), BASE_MANIFEST, "utf8");
  git(["init", "-q"], dir);
  git(["add", "-A"], dir);
  git(["-c", "user.email=t@example.test", "-c", "user.name=Test", "commit", "-qm", "base"], dir);
  const baseRef = git(["rev-parse", "HEAD"], dir);
  writeFileSync(join(dir, path), head, "utf8");
  return baseRef;
}

/**
 * A repository holding a fixture as it is — every file, as it is laid out —
 * committed, with `path` rewritten in the working tree afterwards.
 *
 * @param path Where inside the fixture the head side is written.
 * @returns The base ref, and the lockfile as it was committed.
 */
function committed(dir: string, fixture: string, path: string): [string, string] {
  cpSync(fixture, dir, { recursive: true });
  const full = join(dir, path);
  // A lockfile deeper in the repository is a copy of the fixture's: the point of
  // such a case is the path, not a second resolution to build.
  if (!existsSync(full)) {
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, readFileSync(join(fixture, "uv.lock")), "utf8");
  }
  git(["init", "-q"], dir);
  git(["add", "-A"], dir);
  git(["-c", "user.email=t@example.test", "-c", "user.name=Test", "commit", "-qm", "base"], dir);
  const baseRef = git(["rev-parse", "HEAD"], dir);
  return [baseRef, readFileSync(full, "utf8")];
}

/** Reads a comparison that was made; anything else fails the test where it is read. */
async function compared(baseRef: string, cwd: string): Promise<readonly PackageChange[]> {
  const result = await detectUvLockChanges({ baseRef, cwd });
  if (result.outcome !== "compared") {
    throw new Error(`expected a comparison, got: ${result.message}`);
  }
  return result.changes;
}

/** One line per change, for assertions that read well when they fail. */
function summarize(changes: readonly PackageChange[]): string[] {
  return changes.map(
    (change) =>
      `${change.kind} ${change.name} ${change.fromVersion ?? "(none)"} -> ${change.toVersion ?? "(none)"}` +
      ` (${change.role ?? "unknown role"}, ${change.scope ?? "unknown scope"})`,
  );
}

describe("detectUvLockChanges, on a lockfile uv really wrote", () => {
  it("reports nothing when the lockfile did not change", async () => {
    const dir = freshDir("unchanged");
    const baseRef = repository(dir);

    expect(await compared(baseRef, dir)).toEqual([]);
  });

  it("reports a package the pull request added, with what the project wants it for", async () => {
    const dir = freshDir("added");
    const baseRef = repository(dir, BASE_LOCK, withPackage(BASE_LOCK, "pyyaml", "6.0.5"));

    expect(summarize(await compared(baseRef, dir))).toEqual([
      "added pyyaml (none) -> 6.0.5 (production, direct)",
    ]);
  });

  it("reports a package the pull request removed", async () => {
    const dir = freshDir("removed");
    const baseRef = repository(dir, withPackage(BASE_LOCK, "pyyaml", "6.0.5"), BASE_LOCK);

    expect(summarize(await compared(baseRef, dir))).toEqual([
      "removed pyyaml 6.0.5 -> (none) (production, direct)",
    ]);
  });

  it("reports an upgrade as one change holding both versions", async () => {
    const dir = freshDir("upgraded");
    const baseRef = repository(dir, withVersion(BASE_LOCK, "urllib3", "2.7.0"), BASE_LOCK);

    expect(summarize(await compared(baseRef, dir))).toEqual([
      "changed urllib3 2.7.0 -> 2.8.1 (production, transitive)",
    ]);
  });

  it("tells a package of the dev group from one the project runs", async () => {
    const dir = freshDir("dev-group");
    // Two edits at once: `pytest` is there to test the project, so it is
    // development even though the project reaches it directly; `urllib3` is
    // reached through `requests`, so it is production and transitive.
    const head = withVersion(withVersion(BASE_LOCK, "urllib3", "2.7.0"), "pytest", "9.1.0");
    const baseRef = repository(dir, head, BASE_LOCK);

    expect(summarize(await compared(baseRef, dir))).toEqual([
      "changed pytest 9.1.0 -> 9.2.0 (development, direct)",
      "changed urllib3 2.7.0 -> 2.8.1 (production, transitive)",
    ]);
  });

  it("keeps two versions of one package as two changes, each with its own markers", async () => {
    const dir = freshDir("two-versions");
    // uv holds one entry per resolution a name needed: an older Python needs a
    // backport, a newer one does not. Both are `exceptiongroup`, and they are not
    // one package with two versions to choose between.
    const baseRef = repository(dir, BASE_LOCK, withResolutions(BASE_LOCK));

    const changes = await compared(baseRef, dir);

    expect(changes.map(triple).sort()).toEqual([
      "exceptiongroup added - 1.2.0",
      "exceptiongroup added - 1.2.2",
    ]);
    // Two entries, two identities: the lockfile path a change is keyed by keeps
    // them apart rather than collapsing them into one package.
    expect(new Set(changes.map((change) => change.lockfilePath)).size).toBe(2);
  });

  it("pairs the upgrade of a package that appears twice, by the resolution it holds for", async () => {
    const dir = freshDir("upgrade-of-two");
    const base = withResolutions(BASE_LOCK, "1.2.2", "1.2.0");
    const baseRef = repository(dir, base, withResolutions(BASE_LOCK, "1.3.0", "1.2.0"));

    // One of the two moved, and it is still one upgrade: the markers say which of
    // the two entries it is, so the other one is not reported as removed and added.
    expect(summarize(await compared(baseRef, dir))).toEqual([
      "changed exceptiongroup 1.2.2 -> 1.3.0 (development, transitive)",
    ]);
  });

  it("is inconclusive when the lockfile is not readable TOML", async () => {
    const dir = freshDir("broken");
    const baseRef = repository(dir, 'version = 1\n[[package\nname = "probe"\n');

    const result = await detectUvLockChanges({ baseRef, cwd: dir });

    expect(result.outcome).toBe("inconclusive");
    if (result.outcome !== "inconclusive") return;
    expect(result.message).toContain("uv.lock");
    expect(result.message).toContain("it is not valid TOML");
  });

  it("is inconclusive for a lockfile of a uv version it does not read", async () => {
    const dir = freshDir("wrong-version");
    const baseRef = repository(dir, BASE_LOCK, BASE_LOCK.replace("version = 1", "version = 2"));

    const result = await detectUvLockChanges({ baseRef, cwd: dir });

    expect(result.outcome).toBe("inconclusive");
    if (result.outcome !== "inconclusive") return;
    expect(result.blockers.map((blocker) => blocker.kind)).toEqual(["lockfile-unsupported"]);
    // The whole sentence, so the helper's own words and the reason that carries
    // them read as one line rather than two sentences pasted together.
    expect(result.message).toContain(
      "uv.lock cannot be read: it is uv lock version 2, and Flama reads version 1",
    );
  });

  it("is inconclusive for a lockfile that holds no package of its own", async () => {
    // Only PyPI packages left, with nothing saying what depends on what: the
    // entries could be anything, so no role or scope can be read out of the file.
    const dir = freshDir("no-project");
    const baseRef = repository(dir, BASE_LOCK, withoutPackage(BASE_LOCK, "probe"));

    const result = await detectUvLockChanges({ baseRef, cwd: dir });

    expect(result.outcome).toBe("inconclusive");
    if (result.outcome !== "inconclusive") return;
    expect(result.message).toContain(
      "it holds no package of its own — neither a root project nor a workspace member",
    );
  });

  it("is inconclusive for a package the pull request moved off the package index", async () => {
    const dir = freshDir("from-git");
    const baseRef = repository(dir, BASE_LOCK, withGitPackage(BASE_LOCK));

    const result = await detectUvLockChanges({ baseRef, cwd: dir });

    expect(result.outcome).toBe("inconclusive");
    if (result.outcome !== "inconclusive") return;
    // The reason says which package and where it came from, so a reader knows what
    // to fix instead of being told the whole file cannot be read.
    expect(result.message).toContain(
      "internal-tool comes from git at https://github.com/example/internal-tool.git@8f1c0de",
    );
  });

  it("is inconclusive for a package the pull request added from a folder", async () => {
    const dir = freshDir("from-path");
    const baseRef = repository(dir, BASE_LOCK, withDirectoryPackage(BASE_LOCK));

    const result = await detectUvLockChanges({ baseRef, cwd: dir });

    expect(result.outcome).toBe("inconclusive");
    if (result.outcome !== "inconclusive") return;
    expect(result.message).toContain("vendor-tool comes from a path at vendor/vendor-tool");
  });

  it("reads a lockfile that sits deeper in the repository", async () => {
    // `--lockfile libs/langgraph/uv.lock`: the base side is a copy of a committed
    // file written to a temporary directory, and a directory that was never made
    // is a crash rather than a comparison.
    const dir = freshDir("deep-lockfile");
    const [baseRef, base] = committed(dir, FIXTURE, "libs/langgraph/uv.lock");
    writeFileSync(
      join(dir, "libs/langgraph/uv.lock"),
      withVersion(base, "urllib3", "2.7.0"),
      "utf8",
    );

    const result = await detectUvLockChanges({
      baseRef,
      cwd: dir,
      lockfile: "libs/langgraph/uv.lock",
    });

    expect(result).toMatchObject({ outcome: "compared" });
    if (result.outcome !== "compared") return;
    expect(summarize(result.changes)).toEqual([
      "changed urllib3 2.8.1 -> 2.7.0 (production, transitive)",
    ]);
  });

  it("reads the fixture the same way a plain tomllib comparison does", async () => {
    const dir = freshDir("against-tomllib");
    // Three edits at once: a version bumped, a package added, a package dropped.
    const head = withoutPackage(
      withPackage(withVersion(BASE_LOCK, "urllib3", "2.7.0"), "pyyaml", "6.0.5"),
      "pluggy",
    );
    const baseRef = repository(dir, BASE_LOCK, head);

    const changes = await compared(baseRef, dir);

    // Both files, read two ways, name the same changes: Flama went through git,
    // the helper and the comparison; this went through `tomllib` and nothing else.
    expect(changes.map(triple).sort()).toEqual(tomllibDiff(dir, BASE_LOCK, head).sort());
  });
});

describe("detectUvLockChanges, on a workspace with no package of its own", () => {
  it("walks from the members, and reports a package a pull request moved", async () => {
    // There is no package at `.` in this lockfile, so a walk that only ever started
    // there would find nothing depends on anything and call every entry unreached.
    const dir = freshDir("workspace-moved");
    const [baseRef, base] = committed(dir, WORKSPACE, "uv.lock");
    writeFileSync(join(dir, "uv.lock"), withVersion(base, "requests", "2.34.1"), "utf8");

    expect(summarize(await compared(baseRef, dir))).toEqual([
      "changed requests 2.34.2 -> 2.34.1 (production, direct)",
    ]);
  });

  it("does not read a member's own version moving as a dependency change", async () => {
    // The members are the repository's code: `probe-lib` moved because its code
    // moved, and nothing the project installs changed.
    const dir = freshDir("workspace-member");
    const [baseRef, base] = committed(dir, WORKSPACE, "uv.lock");
    writeFileSync(join(dir, "uv.lock"), withVersion(base, "probe-lib", "0.2.0"), "utf8");

    expect(await compared(baseRef, dir)).toEqual([]);
  });
});

describe("detectUvLockChanges, on a lockfile holding a package nothing depends on", () => {
  it("reports that package rather than refusing the file", async () => {
    // `packaging` is in the file with no edge naming it (see the README in that
    // directory): uv keeps resolutions other entries used to need. Refusing the
    // file over it would throw away every real change in it, so it is reported as
    // what it is — a package of the project, reached through something the lockfile
    // does not say what.
    const dir = freshDir("unreached");
    const [baseRef, base] = committed(dir, UNREACHED, "uv.lock");
    writeFileSync(join(dir, "uv.lock"), withVersion(base, "packaging", "26.5"), "utf8");

    expect(summarize(await compared(baseRef, dir))).toEqual([
      "changed packaging 26.4 -> 26.5 (production, transitive)",
    ]);
  });
});

/** A change as the three things a tomllib comparison can also answer. */
function triple(change: PackageChange): string {
  return `${change.name} ${change.kind} ${change.fromVersion ?? "-"} ${change.toVersion ?? "-"}`;
}

/**
 * The same comparison, made by reading both files with `tomllib` and nothing else.
 *
 * This is the check that the helper and the TypeScript built on its answer agree
 * with Python's own reader: two files, two readers, one list of names and
 * versions. Every name here is held once per file, so the comparison is the plain
 * one — a name only on one side, or on both at a different version.
 */
function tomllibDiff(dir: string, base: string, head: string): string[] {
  const script = `
import json, re, sys, tomllib
def versions(path):
    with open(path, "rb") as handle:
        document = tomllib.load(handle)
    out = {}
    for package in document["package"]:
        source = package["source"]
        if "registry" not in source and "url" not in source:
            continue  # the project itself
        # PEP 503, the same rule the TypeScript applies: runs of separators are
        # one separator, so a name like A__b.c and a-b-c are the same name.
        name = re.sub(r"[-_.]+", "-", package["name"]).strip().lower()
        out[name] = package["version"]
    return out
print(json.dumps([versions(sys.argv[1]), versions(sys.argv[2])]))
`;
  const basePath = join(dir, "base.toml");
  const headPath = join(dir, "head.toml");
  writeFileSync(basePath, base, "utf8");
  writeFileSync(headPath, head, "utf8");
  const answer = execFileSync("python3", ["-c", script, basePath, headPath], { encoding: "utf8" });
  const [before, after] = JSON.parse(answer) as [Record<string, string>, Record<string, string>];
  const expected: string[] = [];
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const name of names) {
    const from = before[name];
    const to = after[name];
    if (from === undefined) expected.push(`${name} added - ${to}`);
    else if (to === undefined) expected.push(`${name} removed ${from} -`);
    else if (from !== to) expected.push(`${name} changed ${from} ${to}`);
  }
  return expected;
}

// --- small edits of the real lockfile -----------------------------------------
//
// A resolution against a second set of packages is not reproducible offline, so
// the head sides are made by editing the file uv wrote rather than by resolving
// again. uv writes one `[[package]]` table per entry and nothing between them, so
// a table can be bumped, added or dropped as text and the file stays what uv
// would write for that set of packages.

/** The `[[package]]` tables of a lockfile, split the way uv wrote them. */
function tables(lock: string): { readonly prefix: string; readonly entries: string[] } {
  const at = lock.indexOf("[[package]]");
  const entries = lock
    .slice(at)
    .split(/(?=\[\[package\]\])/u)
    .filter((part) => part !== "");
  return { prefix: lock.slice(0, at), entries: entries as string[] };
}

function isNamed(entry: string, name: string): boolean {
  return entry.startsWith(`[[package]]\nname = "${name}"\n`);
}

/** The lockfile again, with `entries` in place of its tables. */
function rebuild(prefix: string, entries: readonly string[]): string {
  return prefix + entries.join("");
}

/** A version bumped in the table of `name`, and nothing else touched. */
function withVersion(lock: string, name: string, version: string): string {
  const { prefix, entries } = tables(lock);
  const at = entries.findIndex((entry) => isNamed(entry, name));
  if (at === -1) throw new Error(`the fixture holds no package called ${name}`);
  entries[at] = entries[at]!.replace(/^version = "[^"]*"/mu, `version = "${version}"`);
  return rebuild(prefix, entries);
}

/** A registry package the project depends on, written the way uv would write it. */
function withPackage(lock: string, name: string, version: string): string {
  const { prefix, entries } = tables(lock);
  const table =
    `[[package]]\n` +
    `name = "${name}"\n` +
    `version = "${version}"\n` +
    `source = { registry = "https://pypi.org/simple" }\n` +
    `sdist = { url = "https://files.pythonhosted.org/packages/${name}/${name}-${version}.tar.gz", hash = "sha256:0000" }\n` +
    `wheels = [\n` +
    `    { url = "https://files.pythonhosted.org/packages/${name}/${name}-${version}-py3-none-any.whl", hash = "sha256:1111" },\n` +
    `]\n\n`;
  return rebuild(prefix, [...projectDependsOn(entries, name), table]);
}

/** A package the lockfile holds, taken away again — the other half of `withPackage`. */
function withoutPackage(lock: string, name: string): string {
  const { prefix, entries } = tables(lock);
  return rebuild(
    prefix,
    entries.filter((entry) => !isNamed(entry, name)),
  );
}

/** A package held in a folder next to the project, which uv resolves from that folder. */
function withDirectoryPackage(lock: string): string {
  const { prefix, entries } = tables(lock);
  const table =
    `[[package]]\n` +
    `name = "vendor-tool"\n` +
    `version = "0.1.0"\n` +
    `source = { directory = "vendor/vendor-tool" }\n\n`;
  return rebuild(prefix, [...projectDependsOn(entries, "vendor-tool"), table]);
}

/**
 * A package held twice, once per Python, and the markers holding each entry for.
 *
 * This is the shape uv writes when a dependency is a backport on some Pythons and
 * not needed on others: two `[[package]]` tables for one name, each with
 * `resolution-markers`, and the depending package naming the marker for each.
 */
function withResolutions(lock: string, newer: string = "1.2.2", older: string = "1.2.0"): string {
  const { prefix, entries } = tables(lock);
  const at = entries.findIndex((entry) => isNamed(entry, "pytest"));
  entries[at] = entries[at]!.replace(
    "dependencies = [\n",
    "dependencies = [\n" +
      `    { name = "exceptiongroup", marker = "python_full_version < '3.11'" },\n` +
      `    { name = "exceptiongroup", marker = "python_full_version >= '3.11'" },\n`,
  );
  const backport = (version: string, marker: string): string =>
    `[[package]]\n` +
    `name = "exceptiongroup"\n` +
    `version = "${version}"\n` +
    `source = { registry = "https://pypi.org/simple" }\n` +
    `resolution-markers = [\n    "${marker}",\n]\n` +
    `sdist = { url = "https://files.pythonhosted.org/packages/e/exceptiongroup-${version}.tar.gz", hash = "sha256:2222" }\n\n`;
  return rebuild(prefix, [
    ...entries,
    backport(newer, "python_full_version >= '3.11'"),
    backport(older, "python_full_version < '3.11'"),
  ]);
}

/** A package that came from git, which has no version on PyPI to check. */
function withGitPackage(lock: string): string {
  const { prefix, entries } = tables(lock);
  const table =
    `[[package]]\n` +
    `name = "internal-tool"\n` +
    `version = "0.1.0"\n` +
    `source = { git = "https://github.com/example/internal-tool.git", rev = "8f1c0de" }\n` +
    `dependencies = [\n    { name = "urllib3" },\n]\n\n`;
  return rebuild(prefix, [...projectDependsOn(entries, "internal-tool"), table]);
}

/** Adds a dependency edge to the project's own table, so a new package is reached from it. */
function projectDependsOn(entries: readonly string[], name: string): string[] {
  return entries.map((entry) =>
    entry.includes("[package.metadata]")
      ? entry.replace(/^dependencies = \[$/mu, `dependencies = [\n    { name = "${name}" },`)
      : entry,
  );
}
