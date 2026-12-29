/**
 * Small edits of a real `uv.lock`, for the tests that compare two of them.
 *
 * A resolution against a second set of packages is not reproducible offline, so
 * the head sides in those tests are made by editing the file uv wrote rather than
 * by resolving again. uv writes one `[[package]]` table per entry and nothing
 * between them, so a table can be bumped, added or dropped as text and the file
 * stays what uv would write for that set of packages.
 *
 * Nothing here reads a file: each function takes a lockfile and gives back another.
 */

/** The commit of a git package before a pull request moved it. */
export const FIRST_COMMIT = "8f1c0de4a2f47d5b1d5e0f0a2b3c4d5e6f708192";

/** The commit it was moved to: the same repository, another revision of it. */
export const NEXT_COMMIT = "6c644106e03138abae01d8d60105d4a7ad4916a1";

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
export function withVersion(lock: string, name: string, version: string): string {
  const { prefix, entries } = tables(lock);
  const at = entries.findIndex((entry) => isNamed(entry, name));
  if (at === -1) throw new Error(`the fixture holds no package called ${name}`);
  entries[at] = entries[at]!.replace(/^version = "[^"]*"/mu, `version = "${version}"`);
  return rebuild(prefix, entries);
}

/** A registry package the project depends on, written the way uv would write it. */
export function withPackage(lock: string, name: string, version: string): string {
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
export function withoutPackage(lock: string, name: string): string {
  const { prefix, entries } = tables(lock);
  return rebuild(
    prefix,
    entries.filter((entry) => !isNamed(entry, name)),
  );
}

/** A package held in a folder next to the project, which uv resolves from that folder. */
export function withDirectoryPackage(lock: string): string {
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
export function withResolutions(
  lock: string,
  newer: string = "1.2.2",
  older: string = "1.2.0",
): string {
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

/**
 * A package that came from git, which has no version on PyPI to check.
 *
 * The address is written the way uv writes one: the repository, then what the
 * requirement asked for as a query parameter, then the commit it resolved to after
 * a `#`. Nothing else in the file moves, and `commit` is the part a later call
 * changes.
 */
export function withGitPackage(lock: string, commit: string = FIRST_COMMIT): string {
  const { prefix, entries } = tables(lock);
  const table =
    `[[package]]\n` +
    `name = "internal-tool"\n` +
    `version = "0.1.0"\n` +
    `source = { git = "https://github.com/example/internal-tool#${commit}" }\n` +
    `dependencies = [\n    { name = "urllib3" },\n]\n\n`;
  return rebuild(prefix, [...projectDependsOn(entries, "internal-tool"), table]);
}

/**
 * The same package, asked for by tag and pinned to a commit, which is the second
 * shape uv writes: `?rev=` says what was asked for, `#` what was resolved.
 */
export function withTaggedGitPackage(lock: string, commit: string): string {
  const { prefix, entries } = tables(lock);
  const table =
    `[[package]]\n` +
    `name = "internal-tool"\n` +
    `version = "0.1.0"\n` +
    `source = { git = "https://github.com/example/internal-tool.git?rev=${commit}#${commit}" }\n` +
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
