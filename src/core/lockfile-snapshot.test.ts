import { describe, expect, it } from "vitest";

import {
  aliasOf,
  isRemoteDependency,
  ownerManifestPath,
  packageNameFromPath,
  parseLockfile,
  roleOf,
  type LockfileEntry,
} from "./lockfile-snapshot.js";

/** A minimal v3 document with the given `packages` map. */
function lockfile(packages: Record<string, unknown>, version: number = 3): string {
  return JSON.stringify({ name: "app", lockfileVersion: version, packages });
}

/** An entry with only the fields a test cares about. */
function entry(fields: Partial<LockfileEntry>): LockfileEntry {
  return {
    name: fields.name,
    version: fields.version,
    integrity: fields.integrity,
    resolved: fields.resolved,
    link: fields.link ?? false,
    dev: fields.dev ?? false,
    optional: fields.optional ?? false,
    dependencies: fields.dependencies ?? new Set<string>(),
    commands: fields.commands ?? new Set<string>(),
    os: fields.os,
    cpu: fields.cpu,
  };
}

describe("parseLockfile", () => {
  it("reads the packages map of a v3 lockfile", () => {
    const parsed = parseLockfile(
      lockfile({
        "": { name: "app", dependencies: { left_pad: "^1.0.0" } },
        "node_modules/left_pad": { version: "1.0.1", resolved: "https://x/left_pad.tgz" },
      }),
    );

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    expect(parsed.snapshot.lockfileVersion).toBe(3);
    expect(parsed.snapshot.entries.get("node_modules/left_pad")?.version).toBe("1.0.1");
    expect(parsed.snapshot.entries.get("")?.dependencies.has("left_pad")).toBe(true);
  });

  it("reads a v2 lockfile, keeping both dependency sections", () => {
    const parsed = parseLockfile(
      lockfile(
        {
          "": {},
          "node_modules/a": {
            version: "1.0.0",
            dependencies: { b: "2.0.0" },
            devDependencies: { c: "3.0.0" },
          },
        },
        2,
      ),
    );

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    expect(parsed.snapshot.lockfileVersion).toBe(2);
    expect([...(parsed.snapshot.entries.get("node_modules/a")?.dependencies ?? [])].sort()).toEqual(
      ["b", "c"],
    );
  });

  it.each([
    ["v1", lockfile({ dependencies: { a: { version: "1.0.0" } } }, 1)],
    ["v4", lockfile({}, 4)],
  ])("refuses %s instead of returning an empty snapshot", (_label, raw) => {
    const parsed = parseLockfile(raw);

    expect(parsed).toMatchObject({ ok: false, kind: "unsupported-version" });
  });

  it("reports unparseable documents", () => {
    expect(parseLockfile("{ not json")).toMatchObject({ ok: false, kind: "malformed" });
    expect(parseLockfile("[1,2]")).toMatchObject({ ok: false, kind: "malformed" });
    expect(parseLockfile(JSON.stringify({ packages: {} }))).toMatchObject({
      ok: false,
      kind: "malformed",
    });
    expect(parseLockfile(lockfile({ "node_modules/a": "1.0.0" }))).toMatchObject({
      ok: false,
      kind: "malformed",
    });
  });

  it("treats empty or blank fields as unknown rather than as data", () => {
    const parsed = parseLockfile(
      lockfile({ "node_modules/a": { version: "", integrity: "sha512-x" } }),
    );

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    expect(parsed.snapshot.entries.get("node_modules/a")?.version).toBeUndefined();
    expect(parsed.snapshot.entries.get("node_modules/a")?.integrity).toBe("sha512-x");
  });
});

describe("lockfile paths", () => {
  it("names the manifest that owns an instance", () => {
    expect(ownerManifestPath("node_modules/left-pad")).toBe("");
    expect(ownerManifestPath("node_modules/a/node_modules/left-pad")).toBe("node_modules/a");
    expect(ownerManifestPath("packages/app")).toBe("");
  });

  it("names the package an instance installs", () => {
    expect(packageNameFromPath("node_modules/@scope/pkg")).toBe("@scope/pkg");
    expect(packageNameFromPath("node_modules/a/node_modules/b")).toBe("b");
    expect(packageNameFromPath("")).toBeUndefined();
  });

  it("finds the alias an entry is installed under", () => {
    const aliased = entry({ name: "right-pad", version: "1.0.0" });

    expect(aliasOf("node_modules/left-pad", aliased)).toBe("left-pad");
    expect(aliasOf("node_modules/right-pad", entry({ name: "right-pad" }))).toBeUndefined();
    expect(aliasOf("packages/app", aliased)).toBeUndefined();
  });
});

describe("roleOf", () => {
  it("prefers optional over the dev flag", () => {
    expect(roleOf(entry({ dev: true }))).toBe("development");
    expect(roleOf(entry({ dev: true, optional: true }))).toBe("optional");
    expect(roleOf(entry({}))).toBe("production");
  });
});

describe("isRemoteDependency", () => {
  it.each([
    "git+https://github.com/some/tool.git",
    "git:ssh://git@host/repo.git",
    "github:some/tool",
    "file:../sibling-package",
    "link:../sibling-package",
    "https://gitlab.com/some/tool.git",
  ])("flags the unpublishable source %s", (spec) => {
    expect(isRemoteDependency(entry({ version: spec }))).toBe(true);
    expect(isRemoteDependency(entry({ resolved: spec }))).toBe(true);
  });

  it.each([
    "1.2.3",
    "https://registry.npmjs.org/left-pad/-/left-pad-1.2.3.tgz",
    "^1.0.0",
    undefined,
  ])("leaves the ordinary source %s alone", (spec) => {
    expect(isRemoteDependency(entry({ version: spec, resolved: spec }))).toBe(false);
  });

  it("does not flag workspace links, which carry their version from their manifest", () => {
    expect(isRemoteDependency(entry({ link: true, version: "workspace:*" }))).toBe(false);
  });
});
