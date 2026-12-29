import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { diffLockfiles } from "./lockfile-diff.js";
import { parseLockfile, type LockfileSnapshot } from "./lockfile-snapshot.js";

/** The `package-lock.json` this repository ships with. */
const shippedLockfile = readFileSync(new URL("../../package-lock.json", import.meta.url), "utf8");

/** Parses a `packages` map into a snapshot, failing the test when it is unreadable. */
function snapshot(packages: Record<string, unknown>, version: 2 | 3 = 3): LockfileSnapshot {
  const parsed = parseLockfile(JSON.stringify({ name: "app", lockfileVersion: version, packages }));
  if (!parsed.ok) {
    throw new Error(`fixture lockfile is unreadable: ${parsed.kind}`);
  }
  return parsed.snapshot;
}

/** A lockfile whose root manifest depends on `keys`, over the given packages. */
function project(
  packages: Record<string, unknown>,
  keys: readonly string[] = [],
): LockfileSnapshot {
  const dependencies = Object.fromEntries(keys.map((key) => [key, "*"]));
  return snapshot({ "": { name: "app", dependencies }, ...packages });
}

describe("diffLockfiles", () => {
  it("reports a single package update", () => {
    const base = project({ "node_modules/left-pad": { version: "1.0.0", integrity: "sha512-a" } }, [
      "left-pad",
    ]);
    const head = project({ "node_modules/left-pad": { version: "1.0.1", integrity: "sha512-b" } }, [
      "left-pad",
    ]);

    expect(diffLockfiles(base, head)).toEqual([
      {
        name: "left-pad",
        kind: "changed",
        role: "production",
        scope: "direct",
        workspace: false,
        fromVersion: "1.0.0",
        toVersion: "1.0.1",
        lockfilePath: "node_modules/left-pad",
        alias: undefined,
        integrityChanged: false,
      },
    ]);
  });

  it("reports every package of a grouped update", () => {
    const base = project(
      {
        "node_modules/a": { version: "1.0.0" },
        "node_modules/b": { version: "1.0.0" },
        "node_modules/c": { version: "1.0.0" },
      },
      ["a", "b", "c"],
    );
    const head = project(
      {
        "node_modules/a": { version: "1.1.0" },
        "node_modules/b": { version: "1.1.0" },
        "node_modules/c": { version: "1.1.0" },
      },
      ["a", "b", "c"],
    );

    expect(diffLockfiles(base, head).map((change) => `${change.name}@${change.toVersion}`)).toEqual(
      ["a@1.1.0", "b@1.1.0", "c@1.1.0"],
    );
  });

  it("reports a transitive-only update, which no manifest edit explains", () => {
    const base = project(
      {
        "node_modules/a": { version: "1.0.0", dependencies: { b: "1.0.0" } },
        "node_modules/a/node_modules/b": { version: "1.0.0" },
      },
      ["a"],
    );
    const head = project(
      {
        "node_modules/a": { version: "1.0.0", dependencies: { b: "1.0.1" } },
        "node_modules/a/node_modules/b": { version: "1.0.1" },
      },
      ["a"],
    );

    expect(diffLockfiles(base, head)).toEqual([
      expect.objectContaining({
        name: "b",
        kind: "changed",
        fromVersion: "1.0.0",
        toVersion: "1.0.1",
        lockfilePath: "node_modules/a/node_modules/b",
        scope: "transitive",
      }),
    ]);
  });

  it("reports additions and removals", () => {
    const base = project(
      {
        "node_modules/a": { version: "1.0.0" },
        "node_modules/gone": { version: "2.0.0" },
      },
      ["a", "gone"],
    );
    const head = project(
      {
        "node_modules/a": { version: "1.0.0" },
        "node_modules/new": { version: "3.0.0" },
      },
      ["a", "new"],
    );

    expect(
      diffLockfiles(base, head).map((change) => [change.name, change.kind, change.scope]),
    ).toEqual([
      ["gone", "removed", "direct"],
      ["new", "added", "direct"],
    ]);
  });

  it("reports both instances when one package is held at two versions", () => {
    const base = project(
      {
        "node_modules/a": { version: "1.0.0", dependencies: { b: "1.0.0" } },
        "node_modules/a/node_modules/b": { version: "1.0.0" },
        "node_modules/b": { version: "2.0.0" },
        "node_modules/b/node_modules/a": { version: "1.5.0" },
      },
      ["a", "b"],
    );
    const head = project(
      {
        "node_modules/a": { version: "1.1.0", dependencies: { b: "1.0.0" } },
        "node_modules/a/node_modules/b": { version: "1.0.0" },
        "node_modules/b": { version: "2.0.0" },
        "node_modules/b/node_modules/a": { version: "1.5.1" },
      },
      ["a", "b"],
    );

    const changes = diffLockfiles(base, head);

    expect(changes.map((change) => change.lockfilePath)).toEqual([
      "node_modules/a",
      "node_modules/b/node_modules/a",
    ]);
    expect(changes.map((change) => `${change.fromVersion}->${change.toVersion}`)).toEqual([
      "1.0.0->1.1.0",
      "1.5.0->1.5.1",
    ]);
  });

  it("keeps the alias next to the package an alias holds", () => {
    const base = project({ "node_modules/left-pad": { name: "right-pad", version: "1.0.0" } }, [
      "left-pad",
    ]);
    const head = project({ "node_modules/left-pad": { name: "right-pad", version: "2.0.0" } }, [
      "left-pad",
    ]);

    expect(diffLockfiles(base, head)[0]).toMatchObject({
      name: "right-pad",
      alias: "left-pad",
      lockfilePath: "node_modules/left-pad",
    });
  });

  it("reports workspace packages as direct workspaces", () => {
    const base = snapshot({
      "": { name: "root", workspaces: ["packages/app"] },
      "packages/app": { link: true, name: "app", version: "1.0.0" },
      "node_modules/app": { link: true, name: "app" },
    });
    const head = snapshot({
      "": { name: "root", workspaces: ["packages/app"] },
      "packages/app": { link: true, name: "app", version: "1.1.0" },
      "node_modules/app": { link: true, name: "app" },
    });

    expect(diffLockfiles(base, head)).toEqual([
      expect.objectContaining({
        name: "app",
        kind: "changed",
        scope: "direct",
        workspace: true,
        lockfilePath: "packages/app",
      }),
    ]);
  });

  it("marks a dependency of a workspace as direct for that workspace", () => {
    const base = project(
      {
        "": { name: "root", workspaces: ["packages/app"] },
        "packages/app": { link: true, name: "app", dependencies: { "left-pad": "^1.0.0" } },
        "packages/app/node_modules/left-pad": { version: "1.0.0" },
      },
      [],
    );
    const head = project(
      {
        "": { name: "root", workspaces: ["packages/app"] },
        "packages/app": { link: true, name: "app", dependencies: { "left-pad": "^1.0.0" } },
        "packages/app/node_modules/left-pad": { version: "1.0.1" },
      },
      [],
    );

    expect(diffLockfiles(base, head)[0]).toMatchObject({ scope: "direct" });
  });

  it("reports an update to a package the manifest does not list as transitive", () => {
    const base = snapshot({
      "": { name: "app" },
      "node_modules/left-pad": { version: "1.0.0" },
    });
    const head = snapshot({
      "": { name: "app" },
      "node_modules/left-pad": { version: "1.0.1" },
    });

    expect(diffLockfiles(base, head, new Set(["left-pad"]))[0]).toMatchObject({ scope: "direct" });
    expect(diffLockfiles(base, head)[0]).toMatchObject({ scope: "transitive" });
  });

  it("carries the role of each instance", () => {
    const base = project(
      {
        "node_modules/a": { version: "1.0.0", dev: true },
        "node_modules/b": { version: "1.0.0", optional: true },
      },
      ["a", "b"],
    );
    const head = project(
      {
        "node_modules/a": { version: "1.0.1", dev: true },
        "node_modules/b": { version: "1.0.1", optional: true },
      },
      ["a", "b"],
    );

    expect(diffLockfiles(base, head).map((change) => [change.name, change.role])).toEqual([
      ["a", "development"],
      ["b", "optional"],
    ]);
  });

  it("marks a package that only development dependencies need, on every side that has it", () => {
    const one = (version: string, flags: object = {}) => ({
      "node_modules/a": { version, ...flags },
    });
    const only = (before: object, after: object) =>
      diffLockfiles(project(before as never, ["a"]), project(after as never, ["a"])).map(
        (change) => change.developmentOnly === true,
      );
    const dev = { dev: true };

    expect(only(one("1.0.0", dev), one("1.0.1", dev))).toEqual([true]);
    expect(only({}, one("1.0.1", dev))).toEqual([true]);
    expect(only(one("1.0.0", dev), {})).toEqual([true]);
    // A platform build of a development tool.
    const native = { dev: true, optional: true };
    expect(only(one("1.0.0", native), one("1.0.1", native))).toEqual([true]);
    // It moved: the application lost it, or got it.
    expect(only(one("1.0.0"), one("1.0.1", dev))).toEqual([false]);
    expect(only(one("1.0.0", dev), one("1.0.1"))).toEqual([false]);
    // Optional for the application as well.
    expect(only(one("1.0.0", { devOptional: true }), one("1.0.1", { devOptional: true }))).toEqual([
      false,
    ]);
  });

  it("flags a package whose version held still but whose pinned bytes moved", () => {
    const base = project({ "node_modules/a": { version: "1.0.0", integrity: "sha512-a" } });
    const head = project({ "node_modules/a": { version: "1.0.0", integrity: "sha512-b" } });

    expect(diffLockfiles(base, head)[0]).toMatchObject({ integrityChanged: true });
  });

  it("reports nothing when the trees are identical", () => {
    const packages = {
      "": { name: "app", dependencies: { a: "^1.0.0" } },
      "node_modules/a": { version: "1.0.0" },
    };

    expect(diffLockfiles(snapshot(packages), snapshot(packages))).toEqual([]);
  });

  it("reads the lockfile this repository ships with", () => {
    const shipped = parseLockfile(shippedLockfile);

    expect(shipped.ok).toBe(true);
    if (!shipped.ok) {
      return;
    }
    // A real v3 tree: the project, its dependencies and their transitive copies.
    expect(shipped.snapshot.entries.has("")).toBe(true);
    expect(shipped.snapshot.entries.size).toBeGreaterThan(100);

    const nested = [...shipped.snapshot.entries.keys()].find((path) =>
      path.includes("/node_modules/"),
    );
    expect(nested).toBeDefined();
    if (nested === undefined) {
      return;
    }

    const document = JSON.parse(shippedLockfile) as {
      packages: Record<string, { version?: string }>;
    };
    const entry = document.packages[nested];
    const moved = {
      ...document,
      packages: { ...document.packages, [nested]: { ...entry, version: `${entry?.version}-x` } },
    };

    const bumped = parseLockfile(JSON.stringify(moved));
    expect(bumped.ok).toBe(true);
    if (!bumped.ok) {
      return;
    }

    expect(diffLockfiles(shipped.snapshot, bumped.snapshot)).toEqual([
      expect.objectContaining({
        lockfilePath: nested,
        kind: "changed",
        fromVersion: entry?.version,
      }),
    ]);
  });
});
