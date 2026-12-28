import { describe, expect, it } from "vitest";

import { diffLockfiles } from "./lockfile-diff.js";
import { parsePnpmLockfile } from "./pnpm-lockfile.js";

/** A v6 lockfile: pnpm 8 writes single projects with top-level dependency maps. */
const V6 = `lockfileVersion: '6.0'

settings:
  autoInstallPeers: true

devDependencies:
  vite:
    specifier: ^5.0.0
    version: 5.0.11

packages:

  /@acme/lib@1.0.0(react@18.2.0):
    resolution: {integrity: sha512-aaa=}
    peerDependencies:
      react: '>=18'

  /left-pad@1.3.0:
    resolution: {integrity: sha512-bbb=}

  /vite@5.0.11:
    resolution: {integrity: sha512-ccc=}
    dependencies:
      left-pad: /left-pad@1.3.0
      '@acme/lib': /@acme/lib@1.0.0(react@18.2.0)
`;

/** The same document with one version moved; everything else untouched. */
const V6_NEXT = V6.replace("version: 5.0.11", "version: 5.0.12")
  .replace("resolution: {integrity: sha512-ccc=}", "resolution: {integrity: sha512-ddd=}")
  .replace("/vite@5.0.11:", "/vite@5.0.12:");

/** A v9 lockfile: a workspace root plus one workspace package. */
const V9 = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true

importers:

  .:
    devDependencies:
      vite:
        specifier: ^5.0.0
        version: 5.0.11

  packages/app:
    dependencies:
      '@acme/lib':
        specifier: ^1.0.0
        version: 1.0.0(react@18.2.0)
      left-pad:
        specifier: ^1.3.0
        version: 1.3.0

packages:

  '@acme/lib@1.0.0(react@18.2.0)':
    resolution: {integrity: sha512-aaa=}
    engines: {node: '>=18'}

  left-pad@1.3.0:
    resolution: {integrity: sha512-bbb=}

  vite@5.0.11:
    resolution: {integrity: sha512-ccc=}
`;

/** Parses a fixture, failing the test when the fixture itself does not parse. */
function parsed(text: string) {
  const result = parsePnpmLockfile(text);
  if (!result.ok) {
    throw new Error(`the fixture did not parse: ${JSON.stringify(result)}`);
  }
  return result;
}

describe("a pnpm-lock.yaml parser", () => {
  it("reads a v6 single project into an install layout", () => {
    const result = parsed(V6);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.lockfileVersion).toBe(6);
    const layout = new Map(result.snapshot.entries);
    expect([...layout.keys()].sort()).toEqual([
      "",
      "node_modules/@acme/lib",
      "node_modules/left-pad",
      "node_modules/vite",
    ]);
    // The root project is not a package: it declares, it is not installed.
    expect(layout.get("")?.name).toBeUndefined();
    expect([...(layout.get("")?.dependencies ?? [])]).toEqual(["vite"]);
    // The root's own map is a dev one, and its transitives inherit that.
    const vite = layout.get("node_modules/vite");
    expect(vite?.name).toBe("vite");
    expect(vite?.version).toBe("5.0.11");
    expect(vite?.dev).toBe(true);
    expect([...(vite?.dependencies ?? [])].sort()).toEqual(["@acme/lib", "left-pad"]);
    // A slash reference resolves to the instance it names, peer suffix and all.
    expect(layout.get("node_modules/@acme/lib")?.name).toBe("@acme/lib");
    expect(layout.get("node_modules/@acme/lib")?.version).toBe("1.0.0");
  });

  it("reads a v9 workspace, keeping each importer's own place", () => {
    const result = parsed(V9);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.lockfileVersion).toBe(9);
    const layout = new Map(result.snapshot.entries);
    expect([...layout.keys()].sort()).toEqual([
      "",
      "node_modules/@acme/lib",
      "node_modules/left-pad",
      "node_modules/vite",
      "packages/app",
    ]);
    // A workspace directory is a local package: linked, and versionless.
    const app = layout.get("packages/app");
    expect(app?.name).toBe("app");
    expect(app?.link).toBe(true);
    expect([...(app?.dependencies ?? [])].sort()).toEqual(["@acme/lib", "left-pad"]);
    // The peer-suffixed declaration lands on the one entry for that version.
    expect(app?.dependencies.has("@acme/lib")).toBe(true);
  });

  it("collapses the peer suffixes of one version into a single entry", () => {
    // The same version reached through different peers is one package: the
    // change is reported once, not once per peer.
    const withPeers = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      lib:
        specifier: 1.0.0
        version: 1.0.0(react@18.2.0)

packages:

  lib@1.0.0(react@18.2.0):
    resolution: {integrity: sha512-aaa=}

  lib@1.0.0(react@18.3.0):
    resolution: {integrity: sha512-aaa=}
`;
    const result = parsed(withPeers);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const layout = new Map(result.snapshot.entries);
    expect([...layout.keys()].sort()).toEqual(["", "node_modules/lib"]);
    expect(layout.get("node_modules/lib")?.version).toBe("1.0.0");
    expect(layout.get("node_modules/lib")?.integrity).toBe("sha512-aaa=");
  });

  it("keeps a dependency whose recorded version satisfies nothing in the document", () => {
    // pnpm's v6 keys sometimes carry a peer suffix that makes a recorded
    // version look unsatisfiable for the range its own importer asked for.
    // Dropping the dependency there would report a removal that did not
    // happen, so an unmatched range falls back to the highest version of that
    // package this lockfile does contain.
    const unreachable = V6.replace("    specifier: ^5.0.0", "    specifier: ^99.0.0");
    const result = parsed(unreachable);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const layout = new Map(result.snapshot.entries);
    expect([...layout.keys()].sort()).toEqual([
      "",
      "node_modules/@acme/lib",
      "node_modules/left-pad",
      "node_modules/vite",
    ]);
    expect(layout.get("node_modules/vite")?.version).toBe("5.0.11");
  });

  it("picks a range's own version, and reports one nothing satisfies", () => {
    // A range that names one of two resolutions gets that one. A range that
    // names neither is not a version to guess at: answering with the highest
    // resolution the file holds names the right package at the wrong version,
    // which is a claim about a dependency the lockfile never recorded.
    const document = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      lib:
        specifier: ${"%"}
        version: ${"%"}

packages:

  lib@1.0.0:
    resolution: {integrity: sha512-aaa=}

  lib@2.0.0:
    resolution: {integrity: sha512-bbb=}
`;

    const read = (range: string): string | undefined => {
      const result = parsed(document.replace(/%/gu, range));
      if (!result.ok) return undefined;
      return new Map(result.snapshot.entries).get("node_modules/lib")?.version;
    };

    expect(read("^1.0.0")).toBe("1.0.0");
    expect(read("1.0.0")).toBe("1.0.0");

    const refused = parsePnpmLockfile(document.replace(/%/gu, "^99.0.0"));
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.kind).toBe("unresolved-dependency");
    if (refused.kind !== "unresolved-dependency") return;
    expect(refused.name).toBe("lib");
    expect(refused.value).toBe("^99.0.0");
    expect(refused.detail).toContain("the project root depends on lib '^99.0.0'");
  });

  it("falls back to the store path when two packages want one directory", () => {
    // `lib` aliased to `other` in the root, and a real `lib` in a workspace: the
    // workspace's takes `node_modules/lib` first, and the aliased one wants the
    // same directory from the same root. The store path is then the honest
    // answer over an overwrite.
    const aliased = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      lib:
        specifier: ${"npm:"}other@1.0.0
        version: 1.0.0

  packages/one:
    dependencies:
      lib:
        specifier: 2.0.0
        version: 2.0.0

packages:

  lib@2.0.0:
    resolution: {integrity: sha512-bbb=}

  other@1.0.0:
    resolution: {integrity: sha512-aaa=}
`;
    const result = parsed(aliased);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const layout = new Map(result.snapshot.entries);
    expect([...layout.keys()].sort()).toEqual([
      "",
      "node_modules/.pnpm/other@1.0.0/node_modules/lib",
      "node_modules/lib",
      "packages/one",
    ]);
    expect(layout.get("node_modules/lib")?.version).toBe("2.0.0");
    expect(layout.get("node_modules/.pnpm/other@1.0.0/node_modules/lib")?.version).toBe("1.0.0");
  });

  it("reads an alias as the package it resolved to, not as a version", () => {
    // `typescript57` is `typescript@5.7.3` under another name: TanStack Query
    // and next.js both ship one. Read as a version of `typescript57` it matches
    // nothing, and answering with the highest `typescript` in the file would
    // name the right package at the wrong version.
    const aliased = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      typescript57:
        specifier: ${"npm:typescript@5.7"}
        version: typescript@5.7.3

packages:

  typescript@5.7.3:
    resolution: {integrity: sha512-aaa=}

  typescript@5.8.2:
    resolution: {integrity: sha512-bbb=}
`;
    const result = parsed(aliased);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const typescript = new Map(result.snapshot.entries).get("node_modules/typescript57");
    expect(typescript?.name).toBe("typescript");
    expect(typescript?.version).toBe("5.7.3");
    expect(typescript?.integrity).toBe("sha512-aaa=");
  });

  it("keeps the dependencies of both peer variants of one version", () => {
    // Two peers of the same version are two packages with different dependency
    // maps under one `name@version`. Overwriting the first map with the second
    // dropped 48 packages from one prisma lockfile, `esbuild@0.27.7` among them.
    const peers = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      lib:
        specifier: 1.0.0
        version: 1.0.0(react@18.2.0)
  packages/app:
    dependencies:
      lib:
        specifier: 1.0.0
        version: 1.0.0(react@18.3.0)

packages:

  lib@1.0.0(react@18.2.0):
    resolution: {integrity: sha512-aaa=}

  lib@1.0.0(react@18.3.0):
    resolution: {integrity: sha512-aaa=}

  left-pad@1.3.0:
    resolution: {integrity: sha512-bbb=}

  vite@5.0.11:
    resolution: {integrity: sha512-ccc=}

snapshots:

  lib@1.0.0(react@18.2.0):
    dependencies:
      left-pad: 1.3.0

  lib@1.0.0(react@18.3.0):
    dependencies:
      vite: 5.0.11
`;
    const result = parsed(peers);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const lib = new Map(result.snapshot.entries).get("node_modules/lib");
    // One entry for the version, but the dependencies of both of its variants.
    expect(lib?.version).toBe("1.0.0");
    expect([...(lib?.dependencies ?? [])].sort()).toEqual(["left-pad", "vite"]);
  });

  it("refuses a lockfile version it does not read", () => {
    for (const version of [1, 4, 5, 7, 10]) {
      const result = parsePnpmLockfile(`lockfileVersion: '${version}.0'\n`);

      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.kind).toBe("unsupported-version");
      if (result.kind !== "unsupported-version") continue;
      expect(result.lockfileVersion).toBe(version);
    }
  });

  it("refuses a document that is not a lockfile", () => {
    const result = parsePnpmLockfile("lockfileVersion: 9.0\nthis line has no colon\n");

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe("malformed");
  });

  it("refuses a v6 document that names no install layout at all", () => {
    // No `importers` and no dependency maps: nothing is declared, so a diff
    // against it would read as "nothing changed" for the worst possible reason.
    const result = parsePnpmLockfile(`lockfileVersion: '6.0'\n\nsettings: {}\n`);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe("malformed");
  });

  it("refuses a document that belongs to another package manager", () => {
    const result = parsePnpmLockfile(
      JSON.stringify({ name: "app", lockfileVersion: 3, packages: {} }),
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    // JSON reads as YAML: the document has no `lockfileVersion` pnpm wrote,
    // because a v3 JSON lockfile is npm's, not pnpm's.
    expect(result.kind).toBe("malformed");
  });
});

describe("every package of the file is in the snapshot", () => {
  const held = (text: string): string[] =>
    [...parsed(text).snapshot.entries.values()]
      .filter((entry) => entry.version !== undefined)
      .map((entry) => `${entry.name}@${entry.version}`)
      .sort();

  it("keeps what only one set of peers of a v6 package needs", () => {
    // From shadcn-ui: one version of a plugin, once per eslint, and each of the
    // two needs another version of aria-query.
    const text = `lockfileVersion: '6.0'

importers:

  apps/a:
    dependencies:
      plugin:
        specifier: ^6.0.0
        version: 6.7.1(eslint@8.41.0)

  apps/b:
    dependencies:
      plugin:
        specifier: ^6.0.0
        version: 6.7.1(eslint@8.44.0)

packages:

  /aria-query@5.1.3:
    resolution: {integrity: sha512-aaa=}
    dependencies:
      deep-equal: 2.2.1

  /aria-query@5.3.0:
    resolution: {integrity: sha512-bbb=}

  /deep-equal@2.2.1:
    resolution: {integrity: sha512-ccc=}

  /plugin@6.7.1(eslint@8.41.0):
    resolution: {integrity: sha512-ddd=}
    dependencies:
      aria-query: 5.1.3

  /plugin@6.7.1(eslint@8.44.0):
    resolution: {integrity: sha512-ddd=}
    dependencies:
      aria-query: 5.3.0
`;
    expect(held(text)).toEqual([
      "aria-query@5.1.3",
      "aria-query@5.3.0",
      "deep-equal@2.2.1",
      "plugin@6.7.1",
    ]);
  });

  it("keeps a package that nothing reaches, as production", () => {
    const text = V9.replace(
      "packages:\n\n  '@acme",
      "packages:\n\n  lonely@1.0.0:\n    resolution: {integrity: sha512-eee=}\n\n  '@acme",
    );
    expect(held(text)).toContain("lonely@1.0.0");
    const entry = [...parsed(text).snapshot.entries.values()].find((e) => e.name === "lonely");
    expect(entry?.dev).toBe(false);
  });
});

describe("a pnpm change, read", () => {
  it("reports a v6 version move as a change to that package", () => {
    const before = parsed(V6);
    const after = parsed(V6_NEXT);
    if (!before.ok || !after.ok) return;

    const changes = diffLockfiles(before.snapshot, after.snapshot);

    const vite = changes.filter((change) => change.name === "vite");
    expect(vite).toHaveLength(1);
    expect(vite[0]?.fromVersion).toBe("5.0.11");
    expect(vite[0]?.toVersion).toBe("5.0.12");
    expect(vite[0]?.lockfilePath).toBe("node_modules/vite");
    // The transitives moved their reference but not their instance.
    expect(changes.map((change) => change.name)).not.toContain("@acme/lib");
    expect(changes.map((change) => change.name)).not.toContain("left-pad");
  });

  it("pairs the acorn that stays with the acorn that stays", () => {
    // Two dependents pin two versions of acorn; one of them moves and the other
    // stays. Matching a pnpm instance on the path the layout gave it reported
    // `8.16.0 became 8.18.0` and `8.18.0 was removed` for that one move.
    const twoVersions = (versions: readonly [string, string]): string => `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      a:
        specifier: 1.0.0
        version: 1.0.0
      b:
        specifier: 1.0.0
        version: 1.0.0

packages:

  a@1.0.0:
    resolution: {integrity: sha512-aaa=}

  b@1.0.0:
    resolution: {integrity: sha512-bbb=}

  acorn@${versions[0]}:
    resolution: {integrity: sha512-${versions[0]}}

  acorn@${versions[1]}:
    resolution: {integrity: sha512-${versions[1]}}

snapshots:

  a@1.0.0:
    dependencies:
      acorn: ${versions[0]}

  b@1.0.0:
    dependencies:
      acorn: ${versions[1]}
`;
    const before = parsed(twoVersions(["8.16.0", "8.18.0"]));
    const after = parsed(twoVersions(["8.18.0", "8.19.0"]));
    if (!before.ok || !after.ok) return;

    const acorn = diffLockfiles(before.snapshot, after.snapshot).filter(
      (change) => change.name === "acorn",
    );
    // The 8.18.0 both sides hold is one package and did not move: what is left
    // to report is the version that did.
    expect(acorn).toHaveLength(1);
    expect(acorn[0]?.kind).toBe("changed");
    expect(acorn[0]?.fromVersion).toBe("8.16.0");
    expect(acorn[0]?.toVersion).toBe("8.19.0");
  });

  it("says so when nothing moved", () => {
    const before = parsed(V9);
    const after = parsed(V9);
    if (!before.ok || !after.ok) return;

    expect(diffLockfiles(before.snapshot, after.snapshot)).toEqual([]);
  });

  it("reports a workspace member's own update, at its own path", () => {
    const moved = V9.replace("version: 1.3.0", "version: 1.3.1").replace(
      "left-pad@1.3.0:",
      "left-pad@1.3.1:",
    );
    const before = parsed(V9);
    const after = parsed(moved);
    if (!before.ok || !after.ok) return;

    const changes = diffLockfiles(before.snapshot, after.snapshot);

    const leftPad = changes.filter((change) => change.name === "left-pad");
    expect(leftPad).toHaveLength(1);
    expect(leftPad[0]?.lockfilePath).toBe("node_modules/left-pad");
    expect(leftPad[0]?.fromVersion).toBe("1.3.0");
    expect(leftPad[0]?.toVersion).toBe("1.3.1");
  });
});

describe("a pnpm graph that loops", () => {
  // Packages depend on each other all the time — vitest, prisma, astro,
  // tailwindcss, solid and novu all ship such a pair. Reaching them must
  // terminate, so the closure walk marks what it has visited.
  const V9_CYCLE = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      a:
        specifier: 1.0.0
        version: 1.0.0

packages:

  a@1.0.0:
    resolution: {integrity: sha512-aaa=}

  b@1.0.0:
    resolution: {integrity: sha512-bbb=}

snapshots:

  a@1.0.0:
    dependencies:
      b: 1.0.0

  b@1.0.0:
    dependencies:
      a: 1.0.0
`;

  const V6_CYCLE = `lockfileVersion: '6.0'

dependencies:
  a:
    specifier: 1.0.0
    version: 1.0.0

packages:

  /a@1.0.0:
    resolution: {integrity: sha512-aaa=}
    dependencies:
      b: /b@1.0.0

  /b@1.0.0:
    resolution: {integrity: sha512-bbb=}
    dependencies:
      a: /a@1.0.0
`;

  it("reads a v9 pair that depends on each other", () => {
    const result = parsed(V9_CYCLE);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const layout = new Map(result.snapshot.entries);
    expect([...layout.keys()].sort()).toEqual(["", "node_modules/a", "node_modules/b"]);
    expect(layout.get("node_modules/a")?.version).toBe("1.0.0");
    expect(layout.get("node_modules/b")?.version).toBe("1.0.0");
  });

  it("reads a v6 pair that depends on each other", () => {
    const result = parsed(V6_CYCLE);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect([...new Map(result.snapshot.entries).keys()].sort()).toEqual([
      "",
      "node_modules/a",
      "node_modules/b",
    ]);
  });

  it("still reports a version moved inside the cycle", () => {
    const moved = V9_CYCLE.replace("  b@1.0.0:", "  b@1.0.1:").replace(
      "      b: 1.0.0",
      "      b: 1.0.1",
    );
    const before = parsed(V9_CYCLE);
    const after = parsed(moved);
    if (!before.ok || !after.ok) return;

    const changes = diffLockfiles(before.snapshot, after.snapshot);
    expect(changes.filter((change) => change.name === "b")).toHaveLength(1);
    expect(changes.map((change) => change.name)).not.toContain("a");
  });
});

describe("a pnpm-lock.yaml holding more than one document", () => {
  // Newer pnpm writes a document of its own first, then `---`, then the
  // project's. Only the last is the project's lockfile: a stream read as one
  // mapping would take a key the first document holds and the project does not.
  const TWO_DOCUMENTS = `# pnpm's own record, written before the project's.
lockfileVersion: '9.0'

snapshots:

  vite@5.0.11:
    dependencies:
      left-pad: 1.3.0

  only-in-pnpm@1.0.0: {}

packages:

  left-pad@1.3.0:
    resolution: {integrity: sha512-bbb=}

---
lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      vite:
        specifier: ^5.0.0
        version: 5.0.11

packages:

  vite@5.0.11:
    resolution: {integrity: sha512-ccc=}
`;

  it("reads the last document as the project's lockfile", () => {
    const result = parsed(TWO_DOCUMENTS);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.lockfileVersion).toBe(9);
    expect([...new Map(result.snapshot.entries).keys()].sort()).toEqual(["", "node_modules/vite"]);
  });

  it("does not report a package only the first document has", () => {
    // Merging the two documents would give vite a `left-pad` dependency this
    // project never declared, and report the move of a package it does not have.
    const before = parsed(TWO_DOCUMENTS);
    const after = parsed(TWO_DOCUMENTS.replace("left-pad@1.3.0:", "left-pad@1.3.1:"));
    if (!before.ok || !after.ok) return;

    const names = diffLockfiles(before.snapshot, after.snapshot).map((change) => change.name);
    expect(names).not.toContain("left-pad");
    expect(names).not.toContain("only-in-pnpm");
  });

  it("reads a file that opens with a document marker", () => {
    const result = parsed(`---\n${V9}`);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.lockfileVersion).toBe(9);
    expect([...new Map(result.snapshot.entries).keys()]).toContain("packages/app");
  });
});

describe("a pnpm lockfile version written in a shape this does not read", () => {
  // pnpm 12 writes v13 as JSON with trailing commas. Reading that is another
  // card; what matters here is that the answer names the version instead of
  // calling the file malformed.
  const V13_JSON = '{"lockfileVersion":"13.0","importers":{},}';

  it("names v13 when the document parses as YAML", () => {
    const result = parsePnpmLockfile(`lockfileVersion: "13.0"\nimporters: {}\n`);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe("unsupported-version");
    if (result.kind !== "unsupported-version") return;
    expect(result.lockfileVersion).toBe(13);
  });

  it("names v13 when the document is JSON this subset cannot parse", () => {
    const result = parsePnpmLockfile(V13_JSON);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe("unsupported-version");
    if (result.kind !== "unsupported-version") return;
    expect(result.lockfileVersion).toBe(13);
  });
});
