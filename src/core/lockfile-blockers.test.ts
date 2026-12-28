import { describe, expect, it } from "vitest";

import { describeLockfileBlocker, type LockfileBlocker } from "./lockfile-blockers.js";

/** Every blocker as one readable line, so a missing fix cannot go unnoticed. */
const BLOCKERS: readonly [LockfileBlocker, RegExp][] = [
  [
    { kind: "not-a-repository", cwd: "/tmp/app", detail: "not a git repository" },
    /\/tmp\/app is not a git repository .*checkout/,
  ],
  [
    { kind: "base-ref-unavailable", ref: "abc123", detail: "unknown revision", shallow: false },
    /unknown revision.*git fetch origin abc123/,
  ],
  [
    { kind: "base-ref-unavailable", ref: "main", detail: "unknown revision", shallow: true },
    /git fetch --unshallow origin main/,
  ],
  [
    { kind: "lockfile-missing", path: "package-lock.json" },
    /no package-lock\.json in the repository; run `npm install` and commit the lockfile/,
  ],
  [
    {
      kind: "lockfile-unsupported",
      path: "package-lock.json",
      detail: "lockfileVersion 1 is not supported",
    },
    /package-lock\.json cannot be read: lockfileVersion 1 is not supported/,
  ],
  [
    { kind: "base-lockfile-missing", ref: "v1.0.0", path: "package-lock.json" },
    /base ref 'v1\.0\.0' has no package-lock\.json/,
  ],
  [
    { kind: "manifest-without-lockfile", manifests: ["package.json"], path: "package-lock.json" },
    /package\.json changed but package-lock\.json did not.*npm install/,
  ],
  [
    {
      kind: "unresolved-dependency",
      path: "pnpm-lock.yaml",
      detail:
        "the project root depends on lib '^2.0.0', and no version of lib in this lockfile satisfies that",
    },
    /the project root depends on lib '\^2\.0\.0'.*so the dependency set of pnpm-lock\.yaml is unknown.*pnpm install/,
  ],
  [
    { kind: "unpublishable-dependency", names: ["tool", "other"] },
    /tool, other come from a git or file source/,
  ],
];

describe("describeLockfileBlocker", () => {
  it.each(BLOCKERS)("explains a blocker with a fix", (blocker, expected) => {
    expect(describeLockfileBlocker(blocker)).toMatch(expected);
  });

  it("covers every blocker kind exactly once", () => {
    const kinds = new Set(BLOCKERS.map(([blocker]) => blocker.kind));

    expect([...kinds].sort()).toEqual([
      "base-lockfile-missing",
      "base-ref-unavailable",
      "lockfile-missing",
      "lockfile-unsupported",
      "manifest-without-lockfile",
      "not-a-repository",
      "unpublishable-dependency",
      "unresolved-dependency",
    ]);
  });
});
