/**
 * The pure half of reading a `uv.lock`: facts in, entries out, changes out.
 *
 * Nothing here reads a file or runs a process. The facts are written out by hand
 * in the shape `helpers/python/uv_lock.py` returns, which is what makes these the
 * tests of the reading and the comparison rather than of the reader.
 */

import { describe, expect, it } from "vitest";

import type { UvDependencyFacts, UvLockFacts, UvPackageFacts } from "./uv-lock-facts.js";
import { diffUvLocks } from "./uv-lock-diff.js";
import { normalizeName, toSnapshot } from "./uv-lock-snapshot.js";

/** A registry package, the way the helper writes one it read from a `[[package]]` table. */
function read(overrides: Partial<UvPackageFacts> & { readonly name: string }): UvPackageFacts {
  return {
    version: "1.0.0",
    source: { kind: "registry", url: "https://pypi.org/simple", ref: undefined, commit: undefined },
    artifact: undefined,
    resolutionMarkers: [],
    dependencies: [],
    optionalDependencies: {},
    devDependencies: {},
    ...overrides,
  };
}

/**
 * A lockfile holding the project `probe`, which depends on every package given.
 *
 * @param direct The project's own dependencies. Everything else the file holds is
 *   reached through them, which is how a lockfile of any size is written.
 */
function facts(
  packages: readonly UvPackageFacts[],
  direct: readonly UvDependencyFacts[] = packages.map((held) => ({ name: held.name })),
): UvLockFacts {
  return {
    lockVersion: 1,
    revision: 5,
    requiresPython: ">=3.11",
    packages: [
      read({
        name: "probe",
        version: "0.1.0",
        source: { kind: "virtual", url: ".", ref: undefined, commit: undefined },
        dependencies: direct,
      }),
      ...packages,
    ],
  };
}

describe("normalizeName", () => {
  it("reads every spelling of one package as that package (PEP 503)", () => {
    expect(normalizeName("Flask-Ext")).toBe(normalizeName("flask_ext"));
    expect(normalizeName("FLASK.ext")).toBe(normalizeName("Flask-Ext"));
    expect(normalizeName("  zope.interface ")).toBe("zope-interface");
  });
});

describe("toSnapshot", () => {
  it("knows which entry is the project itself", () => {
    const snapshot = toSnapshot(facts([read({ name: "requests", version: "2.34.2" })]));

    expect(snapshot.roots.map((root) => root.name)).toEqual(["probe"]);
    expect(snapshot.roots[0]?.project).toBe(true);
    expect(snapshot.roots[0]?.workspace).toBe(false);
  });

  it("tells a direct dependency of the project from one reached through another", () => {
    const snapshot = toSnapshot(
      facts(
        [
          read({ name: "requests", version: "2.34.2", dependencies: [{ name: "urllib3" }] }),
          read({ name: "urllib3", version: "2.8.1" }),
        ],
        [{ name: "requests" }],
      ),
    );

    const byName = (name: string) => [...(snapshot.byName.get(name) ?? [])][0];
    expect(byName("requests")?.scope).toBe("direct");
    expect(byName("urllib3")?.scope).toBe("transitive");
  });

  it("keeps a package the project develops with apart from one it runs", () => {
    const snapshot = toSnapshot(
      facts([
        read({ name: "pytest", version: "9.2.0" }),
        read({ name: "requests", version: "2.34.2" }),
      ]),
    );
    const project = snapshot.roots[0];
    // The project holds both kinds; a package keeps the strongest reason it was
    // reached for, which is what `role` reports.
    expect([...(project?.needs ?? [])].sort()).toEqual(["pytest", "requests"]);

    const testOnly = toSnapshot({
      ...facts(
        [read({ name: "pytest", version: "9.2.0" })],
        [
          {
            name: "pytest",
          },
        ],
      ),
      packages: [
        read({
          name: "probe",
          source: { kind: "virtual", url: ".", ref: undefined, commit: undefined },
          devDependencies: { dev: [{ name: "pytest" }] },
        }),
        read({ name: "pytest", version: "9.2.0" }),
      ],
    });
    expect([...(testOnly.byName.get("pytest") ?? [])][0]?.role).toBe("development");
  });

  it("holds two entries for one name, one per resolution, without collapsing them", () => {
    const snapshot = toSnapshot(
      facts([
        read({
          name: "exceptiongroup",
          version: "1.2.2",
          resolutionMarkers: ["python_full_version >= '3.11'"],
        }),
        read({
          name: "exceptiongroup",
          version: "1.2.0",
          resolutionMarkers: ["python_full_version < '3.11'"],
        }),
      ]),
    );

    expect(snapshot.byName.get("exceptiongroup")?.map((entry) => entry.version)).toEqual([
      "1.2.2",
      "1.2.0",
    ]);
    expect(new Set(snapshot.entries.keys()).size).toBe(3);
  });

  it("names a package that came from git by the commit it resolved to", () => {
    // uv writes the repository, the revision asked for and the commit it resolved
    // to inside one address; the snapshot holds all three apart, so a moved commit
    // is visible even when the version and the branch look steady.
    const snapshot = toSnapshot(
      facts([
        read({
          name: "internal-tool",
          source: {
            kind: "git",
            url: "https://github.com/example/tool.git",
            ref: "main",
            commit: "8f1c0de4a2f47d5b1d5e0f0a2b3c4d5e6f708192",
          },
        }),
      ]),
    );

    const held = [...(snapshot.byName.get("internal-tool") ?? [])][0];
    expect(held?.published).toBe(false);
    expect(held?.ref).toBe("main");
    expect(held?.commit).toBe("8f1c0de4a2f47d5b1d5e0f0a2b3c4d5e6f708192");
  });

  it("holds a workspace that has no package of its own, starting at its members", () => {
    // A virtual root holds no code, so the walk starts at the members: a reader
    // that only ever starts at `.` would call every package in this file unreached.
    const snapshot = toSnapshot({
      lockVersion: 1,
      revision: 5,
      requiresPython: ">=3.11",
      packages: [
        read({
          name: "probe-app",
          source: { kind: "virtual", url: "packages/app", ref: undefined, commit: undefined },
          dependencies: [{ name: "probe-lib" }, { name: "requests" }],
        }),
        read({
          name: "probe-lib",
          source: { kind: "editable", url: "packages/lib", ref: undefined, commit: undefined },
        }),
        read({ name: "requests", version: "2.34.2", dependencies: [{ name: "urllib3" }] }),
        read({ name: "urllib3", version: "2.8.1" }),
      ],
    });

    expect(snapshot.roots.map((root) => root.name).sort()).toEqual(["probe-app", "probe-lib"]);
    expect(snapshot.byName.get("requests")?.[0]?.scope).toBe("direct");
    expect(snapshot.byName.get("urllib3")?.[0]?.scope).toBe("transitive");
  });

  it("reports a package nothing depends on as reached nowhere, not as unreadable", () => {
    // uv keeps a resolution some other entry used to name. What it depends on is
    // not in the file, so it is reported as transitive and production — the reach
    // is unknown, and "not reachable" would be a claim the file does not support.
    const snapshot = toSnapshot({
      lockVersion: 1,
      revision: 5,
      requiresPython: ">=3.11",
      packages: [
        read({
          name: "probe",
          version: "0.1.0",
          source: { kind: "virtual", url: ".", ref: undefined, commit: undefined },
          dependencies: [{ name: "pytest" }],
        }),
        read({ name: "pytest", version: "9.2.0" }),
        read({ name: "packaging", version: "26.4" }),
      ],
    });

    const held = snapshot.byName.get("packaging")?.[0];
    expect(held?.role).toBe("production");
    expect(held?.scope).toBe("transitive");
  });

  it("does not count a package twice when the file writes it twice the same way", () => {
    const once = read({ name: "requests", version: "2.34.2" });
    const snapshot = toSnapshot(facts([once, { ...once }]));

    expect(snapshot.byName.get("requests")?.length).toBe(1);
  });
});

describe("diffUvLocks", () => {
  /** Compares two lockfiles made from the same package list, with `head` swapped in. */
  function diff(base: readonly UvPackageFacts[], head: readonly UvPackageFacts[]) {
    return diffUvLocks(toSnapshot(facts(base)), toSnapshot(facts(head)));
  }

  it("says nothing when nothing moved", () => {
    const held = [read({ name: "requests", version: "2.34.2" })];
    expect(diff(held, held)).toEqual([]);
  });

  it("leaves the project itself out of the changes", () => {
    const changes = diff([read({ name: "requests", version: "2.34.2" })], []);
    // The version of `probe` is the app's own, and it is not a change to anything
    // the app installed; `requests` going away is.
    expect(changes.map((change) => change.name)).toEqual(["requests"]);
  });

  it("leaves a workspace member's own version out of the changes", () => {
    // The members are the repository's code: their version moved with the code, so
    // nothing was installed differently.
    const changed = (version: string) =>
      read({
        name: "probe-lib",
        version,
        source: { kind: "editable", url: "packages/lib", ref: undefined, commit: undefined },
      });
    const held = [read({ name: "requests", version: "2.34.2" }), changed("0.1.0")];

    expect(diff(held, [held[0]!, changed("0.2.0")])).toEqual([]);
  });

  it("treats a marker rewritten for the same bytes as no change at all", () => {
    const held = (marker: string) =>
      read({
        name: "typing-extensions",
        version: "4.15.0",
        resolutionMarkers: [marker],
        artifact: { url: "https://example.test/t.tar.gz", hash: "sha256:cccc" },
      });

    const before = held("python_full_version < '3.11'");
    const after = held("python_full_version < '3.12'");
    expect(diff([before], [after])).toEqual([]);
  });

  it("reports an added package and a removed one, with what moved", () => {
    const changes = diff([read({ name: "requests", version: "2.34.2" })], []);
    expect(changes[0]).toMatchObject({
      kind: "removed",
      fromVersion: "2.34.2",
      toVersion: undefined,
    });
    const added = diff([], [read({ name: "requests", version: "2.34.2" })]);
    expect(added[0]).toMatchObject({ kind: "added", fromVersion: undefined });
  });

  it("reads an upgrade as one change holding both versions", () => {
    const changes = diff(
      [read({ name: "urllib3", version: "2.7.0" })],
      [read({ name: "urllib3", version: "2.8.1" })],
    );
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ kind: "changed", fromVersion: "2.7.0", toVersion: "2.8.1" });
  });

  it("matches a name however the two files spell it", () => {
    const changes = diff(
      [read({ name: "Flask-Ext", version: "1.0.0" })],
      [read({ name: "flask_ext", version: "1.1.0" })],
    );
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ kind: "changed" });
  });

  it("pairs each resolution of a package held twice, so one move is one change", () => {
    const before = (version: string) =>
      read({
        name: "exceptiongroup",
        version,
        resolutionMarkers: ["python_full_version >= '3.11'"],
      });
    const older = read({
      name: "exceptiongroup",
      version: "1.2.0",
      resolutionMarkers: ["python_full_version < '3.11'"],
    });
    const changes = diff([before("1.2.2"), older], [before("1.3.0"), older]);

    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ fromVersion: "1.2.2", toVersion: "1.3.0" });
    expect(changes[0]?.markers).toEqual(["python_full_version >= '3.11'"]);
  });

  it("reports a resolution that appeared and another that went away", () => {
    const held = read({
      name: "exceptiongroup",
      version: "1.2.0",
      resolutionMarkers: ["python_full_version < '3.11'"],
    });
    const other = read({
      name: "exceptiongroup",
      version: "1.2.2",
      resolutionMarkers: ["python_full_version >= '3.11'"],
    });

    expect(diff([held], [held, other]).map((change) => change.kind)).toEqual(["added"]);
    expect(diff([held, other], [held]).map((change) => change.kind)).toEqual(["removed"]);
  });

  it("says the bytes moved when the version held still", () => {
    const before = read({
      name: "requests",
      version: "2.34.2",
      artifact: { url: "https://example.test/r.tar.gz", hash: "sha256:aaaa" },
    });
    const after = {
      ...before,
      artifact: { url: "https://example.test/r.tar.gz", hash: "sha256:bbbb" },
    };

    const [change] = diff([before], [after]);
    expect(change).toMatchObject({ kind: "changed", integrityChanged: true });
  });

  it("says the commit moved when a git package stayed at the same version", () => {
    // The branch is the same and so is the version, and nothing in a requirement
    // file says what changed — but the code that gets built did.
    const at = (commit: string, ref: string | undefined = undefined) =>
      read({
        name: "internal-tool",
        source: {
          kind: "git",
          url: "https://github.com/example/tool",
          ref,
          commit,
        },
      });

    const [change] = diff([at("8f1c0de")], [at("6c64410")]);
    expect(change).toMatchObject({ kind: "changed", revisionMoved: true });

    // A tag the requirement asked for moving is the same change: what the tag now
    // points at is the package the build gets.
    const [tagMoved] = diff([at("8f1c0de", "main")], [at("8f1c0de", "next")]);
    expect(tagMoved).toMatchObject({ kind: "changed", revisionMoved: true });

    // One side or the other held still is no change at all.
    expect(diff([at("8f1c0de", "main")], [at("8f1c0de", "main")])).toEqual([]);
  });
});
