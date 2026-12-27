import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { detectChangedPackages } from "./lockfile-diff.js";
import type { PackageChange } from "./lockfile-diff.js";

/** Scratch directory for the repositories these tests build. */
let scratch = "";
/** Every repository gets its own subdirectory, so tests cannot see each other. */
let sequence = 0;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "flama-lockfile-"));
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** A directory that does not exist yet, inside the scratch space. */
function freshDir(name: string): string {
  return join(scratch, `${sequence++}-${name}`);
}

/** Runs git, ignoring its exit code; failures are for the assertions to find. */
function git(args: readonly string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** A `package-lock.json` v3 document over the given `packages` map. */
function lockfile(packages: Record<string, unknown>): string {
  return `${JSON.stringify({ name: "app", lockfileVersion: 3, requires: true, packages }, null, 2)}\n`;
}

/** The project entry with a manifest's dependency keys, and nothing else. */
function rootEntry(dependencies: Record<string, string>): Record<string, unknown> {
  return { name: "app", version: "1.0.0", dependencies };
}

/** A registry dependency instance. */
function registry(version: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version,
    resolved: `https://registry.npmjs.org/p/-/p-${version}.tgz`,
    integrity: `sha512-${version}`,
    ...extra,
  };
}

/** Creates a repository whose first commit is `files`, and returns its ref. */
function initRepository(dir: string, files: Record<string, string>): string {
  mkdirSync(dir, { recursive: true });
  for (const [path, contents] of Object.entries(files)) {
    writeFileSync(join(dir, path), contents);
  }
  git(["init", "-q"], dir);
  git(["add", "-A"], dir);
  git(["-c", "user.email=t@example.test", "-c", "user.name=Test", "commit", "-qm", "base"], dir);
  return git(["rev-parse", "HEAD"], dir);
}

/** Writes a file into an existing repository, without committing it. */
function edit(dir: string, path: string, contents: string): void {
  writeFileSync(join(dir, path), contents);
}

describe("detectChangedPackages", () => {
  it("reports a single direct update", async () => {
    const dir = freshDir("single");
    const baseRef = initRepository(dir, {
      "package.json": JSON.stringify({ name: "app", dependencies: { left_pad: "^1.0.0" } }),
      "package-lock.json": lockfile({
        "": rootEntry({ left_pad: "^1.0.0" }),
        "node_modules/left_pad": registry("1.0.0"),
      }),
    });

    edit(
      dir,
      "package-lock.json",
      lockfile({
        "": rootEntry({ left_pad: "^1.0.0" }),
        "node_modules/left_pad": registry("1.0.1"),
      }),
    );

    const result = await detectChangedPackages({ baseRef, cwd: dir });

    expect(result).toMatchObject({ outcome: "compared" });
    if (result.outcome !== "compared") {
      return;
    }
    expect(result.changes.map(summarize)).toEqual(["left_pad 1.0.0 -> 1.0.1 (direct, production)"]);
  });

  it("reports every package of a grouped update", async () => {
    const dir = freshDir("grouped");
    const baseRef = initRepository(dir, {
      "package.json": JSON.stringify({
        name: "app",
        dependencies: { a: "^1.0.0", b: "^1.0.0" },
        devDependencies: { c: "^1.0.0" },
      }),
      "package-lock.json": lockfile({
        "": rootEntry({ a: "^1.0.0", b: "^1.0.0", c: "^1.0.0" }),
        "node_modules/a": registry("1.0.0"),
        "node_modules/b": registry("1.0.0", { dev: true }),
        "node_modules/c": registry("1.0.0", { dev: true }),
      }),
    });

    edit(
      dir,
      "package-lock.json",
      lockfile({
        "": rootEntry({ a: "^1.0.0", b: "^1.0.0", c: "^1.0.0" }),
        "node_modules/a": registry("1.2.0"),
        "node_modules/b": registry("1.2.0", { dev: true }),
        "node_modules/c": registry("1.2.0", { dev: true }),
      }),
    );

    const result = await detectChangedPackages({ baseRef, cwd: dir });

    expect(result.outcome).toBe("compared");
    if (result.outcome !== "compared") {
      return;
    }
    expect(result.changes.map(summarize)).toEqual([
      "a 1.0.0 -> 1.2.0 (direct, production)",
      "b 1.0.0 -> 1.2.0 (direct, development)",
      "c 1.0.0 -> 1.2.0 (direct, development)",
    ]);
  });

  it("reports a transitive-only update, which no manifest edit explains", async () => {
    const dir = freshDir("transitive");
    const baseRef = initRepository(dir, {
      "package.json": JSON.stringify({ name: "app", dependencies: { a: "^1.0.0" } }),
      "package-lock.json": lockfile({
        "": rootEntry({ a: "^1.0.0" }),
        "node_modules/a": registry("1.0.0", { dependencies: { b: "^1.0.0" } }),
        "node_modules/a/node_modules/b": registry("1.0.0"),
      }),
    });

    // Only the lockfile changes: a nested dependency moved within its range.
    edit(
      dir,
      "package-lock.json",
      lockfile({
        "": rootEntry({ a: "^1.0.0" }),
        "node_modules/a": registry("1.0.0", { dependencies: { b: "^1.0.0" } }),
        "node_modules/a/node_modules/b": registry("1.4.0"),
      }),
    );

    const result = await detectChangedPackages({ baseRef, cwd: dir });

    expect(result.outcome).toBe("compared");
    if (result.outcome !== "compared") {
      return;
    }
    expect(result.changes.map(summarize)).toEqual(["b 1.0.0 -> 1.4.0 (transitive, production)"]);
  });

  it("reports the removal of a package", async () => {
    const dir = freshDir("removed");
    const baseRef = initRepository(dir, {
      "package.json": JSON.stringify({
        name: "app",
        dependencies: { a: "^1.0.0", gone: "^1.0.0" },
      }),
      "package-lock.json": lockfile({
        "": rootEntry({ a: "^1.0.0", gone: "^1.0.0" }),
        "node_modules/a": registry("1.0.0"),
        "node_modules/gone": registry("1.0.0"),
      }),
    });

    edit(dir, "package.json", JSON.stringify({ name: "app", dependencies: { a: "^1.0.0" } }));
    edit(
      dir,
      "package-lock.json",
      lockfile({
        "": rootEntry({ a: "^1.0.0" }),
        "node_modules/a": registry("1.0.0"),
      }),
    );

    const result = await detectChangedPackages({ baseRef, cwd: dir });

    expect(result.outcome).toBe("compared");
    if (result.outcome !== "compared") {
      return;
    }
    expect(result.changes.map((change) => `${change.kind} ${change.name}`)).toEqual([
      "removed gone",
    ]);
  });

  it("is inconclusive when the base ref is not in the repository", async () => {
    const dir = freshDir("missing-ref");
    initRepository(dir, {
      "package.json": JSON.stringify({ name: "app" }),
      "package-lock.json": lockfile({ "": rootEntry({}) }),
    });

    const result = await detectChangedPackages({ baseRef: "0123456789abcdef", cwd: dir });

    expect(result).toMatchObject({ outcome: "inconclusive" });
    if (result.outcome !== "inconclusive") {
      return;
    }
    expect(result.blockers[0]).toMatchObject({ kind: "base-ref-unavailable" });
    expect(result.message).toContain("git fetch");
  });

  it("says how to fix a shallow clone that has lost the base commit", async () => {
    const source = freshDir("shallow-source");
    const baseRef = initRepository(source, {
      "package.json": JSON.stringify({ name: "app", dependencies: { a: "^1.0.0" } }),
      "package-lock.json": lockfile({
        "": rootEntry({ a: "^1.0.0" }),
        "node_modules/a": registry("1.0.0"),
      }),
    });
    edit(
      source,
      "package-lock.json",
      lockfile({
        "": rootEntry({ a: "^1.0.0" }),
        "node_modules/a": registry("2.0.0"),
      }),
    );
    git(
      ["-c", "user.email=t@example.test", "-c", "user.name=Test", "commit", "-qam", "head"],
      source,
    );

    const clone = freshDir("shallow-clone");
    // A `file://` URL is what makes git honour `--depth` for a local source.
    git(["clone", "-q", "--depth", "1", `file://${source}`, clone], scratch);
    expect(git(["rev-parse", "--is-shallow-repository"], clone)).toBe("true");
    expect(existsSync(join(clone, "package-lock.json"))).toBe(true);

    const result = await detectChangedPackages({ baseRef, cwd: clone });

    expect(result).toMatchObject({ outcome: "inconclusive" });
    if (result.outcome !== "inconclusive") {
      return;
    }
    expect(result.blockers[0]).toMatchObject({ kind: "base-ref-unavailable", shallow: true });
    expect(result.message).toContain("--unshallow");
  });

  it("is inconclusive for a v1 lockfile", async () => {
    const dir = freshDir("v1");
    const baseRef = initRepository(dir, {
      "package.json": JSON.stringify({ name: "app", dependencies: { a: "^1.0.0" } }),
      "package-lock.json": JSON.stringify({
        name: "app",
        lockfileVersion: 1,
        dependencies: { a: { version: "1.0.0" } },
      }),
    });

    const result = await detectChangedPackages({ baseRef, cwd: dir });

    expect(result).toMatchObject({ outcome: "inconclusive" });
    if (result.outcome !== "inconclusive") {
      return;
    }
    expect(result.message).toContain("lockfileVersion 1");
    expect(result.message).toContain("--lockfile-version=3");
  });

  it("is inconclusive for a yarn repository that has no npm lockfile", async () => {
    const dir = freshDir("yarn");
    const baseRef = initRepository(dir, {
      "package.json": JSON.stringify({ name: "app" }),
      "yarn.lock": "# yarn lockfile v1\n",
    });

    const result = await detectChangedPackages({ baseRef, cwd: dir });

    expect(result).toMatchObject({ outcome: "inconclusive" });
    if (result.outcome !== "inconclusive") {
      return;
    }
    expect(result.blockers[0]).toMatchObject({ kind: "lockfile-unsupported", path: "yarn.lock" });
  });

  it("is inconclusive when a manifest changed but the lockfile did not", async () => {
    const dir = freshDir("manifest-only");
    const baseRef = initRepository(dir, {
      "package.json": JSON.stringify({ name: "app", dependencies: { a: "^1.0.0" } }),
      "package-lock.json": lockfile({
        "": rootEntry({ a: "^1.0.0" }),
        "node_modules/a": registry("1.0.0"),
      }),
    });

    edit(dir, "package.json", JSON.stringify({ name: "app", dependencies: { a: "^2.0.0" } }));

    const result = await detectChangedPackages({ baseRef, cwd: dir });

    expect(result).toMatchObject({ outcome: "inconclusive" });
    if (result.outcome !== "inconclusive") {
      return;
    }
    expect(result.blockers[0]).toMatchObject({ kind: "manifest-without-lockfile" });
    expect(result.message).toContain("npm install");
  });

  it("compares the rest when a git dependency did not change", async () => {
    const dir = freshDir("git-dep-same");
    const lock = (version: string): string =>
      lockfile({
        "": rootEntry({ tool: "some/tool", dep: "^1.0.0" }),
        "node_modules/tool": {
          version: "1.0.0",
          resolved: "git+https://github.com/some/tool.git#abc123",
        },
        "node_modules/dep": { version, integrity: `sha512-${version}` },
      });
    const baseRef = initRepository(dir, {
      "package.json": JSON.stringify({ name: "app" }),
      "package-lock.json": lock("1.0.0"),
    });
    edit(dir, "package-lock.json", lock("1.1.0"));

    const result = await detectChangedPackages({ baseRef, cwd: dir });
    expect(result.outcome === "compared" && result.changes.map((one) => one.name)).toEqual(["dep"]);
  });

  it("is inconclusive for a dependency that comes from git", async () => {
    const dir = freshDir("git-dep");
    const baseRef = initRepository(dir, {
      "package.json": JSON.stringify({ name: "app", dependencies: { tool: "some/tool" } }),
      "package-lock.json": lockfile({
        "": rootEntry({ tool: "some/tool" }),
        "node_modules/tool": {
          version: "1.0.0",
          resolved: "git+https://github.com/some/tool.git#abc123",
          integrity: "sha512-x",
        },
      }),
    });

    edit(
      dir,
      "package-lock.json",
      lockfile({
        "": rootEntry({ tool: "some/tool" }),
        "node_modules/tool": {
          version: "1.0.0",
          resolved: "git+https://github.com/some/tool.git#def456",
          integrity: "sha512-y",
        },
      }),
    );

    const result = await detectChangedPackages({ baseRef, cwd: dir });

    expect(result).toMatchObject({ outcome: "inconclusive" });
    if (result.outcome !== "inconclusive") {
      return;
    }
    expect(result.blockers[0]).toMatchObject({ kind: "unpublishable-dependency" });
    expect(result.message).toContain("tool");
  });

  it("is inconclusive when the base ref has no lockfile to compare against", async () => {
    const dir = freshDir("no-base-lockfile");
    const baseRef = initRepository(dir, {
      "package.json": JSON.stringify({ name: "app" }),
      "README.md": "no lockfile here\n",
    });

    edit(dir, "package-lock.json", lockfile({ "": rootEntry({}) }));

    const result = await detectChangedPackages({ baseRef, cwd: dir });

    expect(result).toMatchObject({ outcome: "inconclusive" });
    if (result.outcome !== "inconclusive") {
      return;
    }
    expect(result.blockers[0]).toMatchObject({ kind: "base-lockfile-missing" });
  });

  it("is inconclusive outside a repository", async () => {
    const dir = freshDir("not-a-repo");
    mkdirSync(dir, { recursive: true });
    edit(dir, "package-lock.json", lockfile({ "": rootEntry({}) }));

    const result = await detectChangedPackages({ baseRef: "main", cwd: dir });

    expect(result).toMatchObject({ outcome: "inconclusive" });
    if (result.outcome !== "inconclusive") {
      return;
    }
    expect(result.blockers[0]).toMatchObject({ kind: "not-a-repository" });
  });
});

/** A change as one readable line, for assertions that read well when they fail. */
function summarize(change: PackageChange): string {
  return `${change.name} ${change.fromVersion ?? "(none)"} -> ${change.toVersion ?? "(none)"} (${change.scope}, ${change.role})`;
}
