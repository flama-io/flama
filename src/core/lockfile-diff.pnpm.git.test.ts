import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { describeLockfileBlocker } from "./lockfile-blockers.js";
import { detectChangedPackages } from "./lockfile-diff.js";

/** Scratch directory for the repositories these tests build. */
let scratch = "";
/** Every repository gets its own subdirectory, so tests cannot see each other. */
let sequence = 0;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "flama-pnpm-"));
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

/** Creates a repository whose first commit is `files`, and returns its ref. */
function initRepository(dir: string, files: Record<string, string>): string {
  for (const path of Object.keys(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
  }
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

/** A manifest that never changes, so the diff is only ever the lockfile's. */
const MANIFEST = JSON.stringify({ name: "app" }, null, 2);

/** A v6 lockfile holding `version` of vite, as pnpm 8 writes a single project. */
function v6Lockfile(version: string): string {
  return `lockfileVersion: '6.0'

devDependencies:
  vite:
    specifier: ^${version.slice(0, 3)}
    version: ${version}

packages:

  /left-pad@1.3.0:
    resolution: {integrity: sha512-bbb=}

  /vite@${version}:
    resolution: {integrity: sha512-${version}}
    dependencies:
      left-pad: /left-pad@1.3.0
`;
}

/** A v9 lockfile holding `version` of left-pad, with a workspace member. */
function v9Lockfile(version: string): string {
  return `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      vite:
        specifier: ^5.0.0
        version: 5.0.11

  packages/app:
    dependencies:
      '@acme/lib':
        specifier: ^1.0.0
        version: ${version}(react@18.2.0)

packages:

  '@acme/lib@${version}(react@18.2.0)':
    resolution: {integrity: sha512-aaa}

  vite@5.0.11:
    resolution: {integrity: sha512-ccc}
`;
}

/**
 * The workspace lockfile with the member holding `version` of left-pad: the
 * importer edge, and the package that edge points at, both of them.
 */
function workspaceLockfile(version: string): string {
  return v9Lockfile("1.3.0")
    .replace(
      `        version: 1.3.0(react@18.2.0)`,
      `        version: 1.3.0(react@18.2.0)
      left-pad:
        specifier: ^1.3.0
        version: ${version}`,
    )
    .replace(
      `  vite@5.0.11:`,
      `  left-pad@${version}:
    resolution: {integrity: sha512-${version}}

  vite@5.0.11:`,
    );
}

describe("detectChangedPackages on a pnpm repository", () => {
  it("reports a v6 version move named by the lockfile", async () => {
    const dir = freshDir("v6");
    const baseRef = initRepository(dir, {
      "package.json": MANIFEST,
      "pnpm-lock.yaml": v6Lockfile("5.0.11"),
    });

    edit(dir, "pnpm-lock.yaml", v6Lockfile("5.0.12"));

    const result = await detectChangedPackages({ baseRef, cwd: dir, lockfile: "pnpm-lock.yaml" });

    expect(result).toMatchObject({ outcome: "compared" });
    if (result.outcome !== "compared") {
      return;
    }
    const vite = result.changes.filter((change) => change.name === "vite");
    expect(vite).toHaveLength(1);
    expect(vite[0]?.fromVersion).toBe("5.0.11");
    expect(vite[0]?.toVersion).toBe("5.0.12");
    // The transitive moved its reference, not its instance.
    expect(result.changes.map((change) => change.name)).not.toContain("left-pad");
  });

  it("reports a v9 update reached through a peer suffix, once", async () => {
    const dir = freshDir("v9");
    const baseRef = initRepository(dir, {
      "package.json": MANIFEST,
      "packages/app/package.json": JSON.stringify({ name: "app" }),
      "pnpm-lock.yaml": v9Lockfile("1.0.0"),
    });

    edit(dir, "pnpm-lock.yaml", v9Lockfile("1.1.0"));

    const result = await detectChangedPackages({ baseRef, cwd: dir, lockfile: "pnpm-lock.yaml" });

    expect(result).toMatchObject({ outcome: "compared" });
    if (result.outcome !== "compared") {
      return;
    }
    const lib = result.changes.filter((change) => change.name === "@acme/lib");
    expect(lib).toHaveLength(1);
    expect(lib[0]?.fromVersion).toBe("1.0.0");
    expect(lib[0]?.toVersion).toBe("1.1.0");
  });

  it("will not guess when the head lockfile depends on a version it does not hold", async () => {
    // The lockfile was hand-edited into a state that names a version nothing in
    // the file satisfies. Guessing the highest version there would report a
    // dependency set this lockfile never recorded.
    const dir = freshDir("unresolved");
    const baseRef = initRepository(dir, {
      "package.json": MANIFEST,
      "pnpm-lock.yaml": v6Lockfile("5.0.11"),
    });

    edit(
      dir,
      "pnpm-lock.yaml",
      v6Lockfile("5.0.11").replace("    version: 5.0.11", "    version: 9.9.9"),
    );

    const result = await detectChangedPackages({ baseRef, cwd: dir, lockfile: "pnpm-lock.yaml" });

    expect(result.outcome).toBe("inconclusive");
    if (result.outcome !== "inconclusive") {
      return;
    }
    expect(result.blockers).toContainEqual({
      kind: "unresolved-dependency",
      path: "pnpm-lock.yaml",
      detail: expect.stringContaining("vite '9.9.9'"),
    });
    expect(describeLockfileBlocker(result.blockers[0]!)).toContain(
      "the dependency set of pnpm-lock.yaml is unknown",
    );
  });

  it("reads a workspace change from the member's own importer", async () => {
    const dir = freshDir("workspace");
    const baseRef = initRepository(dir, {
      "package.json": MANIFEST,
      "packages/app/package.json": JSON.stringify({
        name: "app",
        dependencies: { "left-pad": "^1.3.0" },
      }),
      "pnpm-lock.yaml": workspaceLockfile("1.3.0"),
    });

    // The member bumps its dependency; the workspace root is untouched.
    edit(dir, "pnpm-lock.yaml", workspaceLockfile("1.3.1"));

    const result = await detectChangedPackages({ baseRef, cwd: dir, lockfile: "pnpm-lock.yaml" });

    expect(result).toMatchObject({ outcome: "compared" });
    if (result.outcome !== "compared") {
      return;
    }
    // The member's copy of left-pad moved: one change, not a removal and an
    // addition, even though the instance's version is not the one it was.
    const leftPad = result.changes.filter((change) => change.name === "left-pad");
    expect(leftPad).toHaveLength(1);
    expect(leftPad[0]?.kind).toBe("changed");
    expect(leftPad[0]?.fromVersion).toBe("1.3.0");
    expect(leftPad[0]?.toVersion).toBe("1.3.1");
  });

  it("is inconclusive on an unreadable lockfile version, with the reason", async () => {
    const dir = freshDir("unknown");
    const baseRef = initRepository(dir, {
      "package.json": MANIFEST,
      "pnpm-lock.yaml": `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      left-pad:\n        specifier: ^1.3.0\n        version: 1.3.0\n\npackages:\n\n  left-pad@1.3.0:\n    resolution: {integrity: sha512-bbb}\n`,
    });

    edit(
      dir,
      "pnpm-lock.yaml",
      `lockfileVersion: '10.0'\n\nimporters:\n\n  .:\n    dependencies:\n      left-pad:\n        specifier: ^1.3.0\n        version: 1.3.1\n\npackages:\n\n  left-pad@1.3.1:\n    resolution: {integrity: sha512-ccc}\n`,
    );

    const result = await detectChangedPackages({ baseRef, cwd: dir, lockfile: "pnpm-lock.yaml" });

    expect(result.outcome).toBe("inconclusive");
    if (result.outcome !== "inconclusive") {
      return;
    }
    expect(result.blockers.length).toBeGreaterThan(0);
    expect(result.message).toContain("pnpm-lock.yaml");
    expect(result.message).toContain("10");
  });
});
