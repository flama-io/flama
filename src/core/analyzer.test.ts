/**
 * Integration tests for the verification analyzer.
 *
 * The pipeline is exercised end-to-end against fixture packages under
 * `tests/fixtures/` that simulate a currently installed version
 * (`fixture-upgrade-v1`, 1.0.0) and a candidate version
 * (`fixture-upgrade-v2`, 2.0.0), plus a cache layer backed by an
 * in-memory SQLite database.
 */

import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ANALYZER_VERSION } from "../analyzer-version.js";
import {
  getCachedSurface,
  getCachedVerification,
  setCachedVerification,
  type JsonValue,
} from "../storage/cache.js";
import { openDatabase } from "../storage/database.js";
import type { Database } from "../storage/database.js";
import { verifyUpgrade, type VerifyOptions } from "./analyzer.js";

const FIXTURES_DIR = resolve(import.meta.dirname, "../../tests/fixtures");
const V1_FIXTURE = resolve(FIXTURES_DIR, "fixture-upgrade-v1");
const V2_FIXTURE = resolve(FIXTURES_DIR, "fixture-upgrade-v2");
const MINOR_V1 = resolve(FIXTURES_DIR, "fixture-minor-v1");
const MINOR_V2 = resolve(FIXTURES_DIR, "fixture-minor-v2");
const DEFAULT_V1 = resolve(FIXTURES_DIR, "fixture-default-v1");
const DEFAULT_V2 = resolve(FIXTURES_DIR, "fixture-default-v2");

/**
 * Creates a throwaway host project with `fixtureDir` installed into its
 * `node_modules`, so the local resolver has something to find.
 */
function createHostProject(fixtureDir: string, packageName: string): string {
  const project = mkdtempSync(join(tmpdir(), "flama-host-"));
  const installed = join(project, "node_modules", packageName);
  mkdirSync(dirname(installed), { recursive: true });
  cpSync(fixtureDir, installed, { recursive: true });
  writeFileSync(
    join(project, "package.json"),
    `${JSON.stringify({ name: "host", version: "1.0.0" }, null, 2)}\n`,
  );
  return project;
}

let db: Database;

beforeEach(() => {
  db = openDatabase(":memory:");
});

afterEach(() => {
  db.close();
});

function options(overrides: Partial<VerifyOptions> = {}): VerifyOptions {
  return { db, ...overrides };
}

/**
 * Stores a verification result the way the analyzer does: stamped with the
 * analyzer version so a result produced by older logic is never reused.
 */
function storeVerification(
  database: Database,
  packageName: string,
  fromVersion: string,
  toVersion: string,
  value: unknown,
): void {
  setCachedVerification(database, packageName, fromVersion, toVersion, {
    analyzerVersion: ANALYZER_VERSION,
    surroundings: "none",
    value,
  } as unknown as JsonValue);
}

/** The stored result payload, without the cache envelope. */
function storedValue(database: Database, packageName: string, from: string, to: string): unknown {
  const cached = getCachedVerification(database, packageName, from, to);
  const envelope = cached?.result as { analyzerVersion?: unknown; value?: unknown } | undefined;
  return envelope?.value;
}

describe("verifyUpgrade — full pipeline", () => {
  it("detects breaking changes between the installed and candidate versions", async () => {
    const result = await verifyUpgrade(
      "fixture-upgrade",
      "1.0.0",
      "2.0.0",
      options({ packageDirs: { current: V1_FIXTURE, target: V2_FIXTURE } }),
    );

    expect(result.packageName).toBe("fixture-upgrade");
    expect(result.currentVersion).toBe("1.0.0");
    expect(result.candidateVersion).toBe("2.0.0");
    expect(result.verdict).toEqual({ outcome: "unsafe", breakingChangeCount: 3 });

    const symbols = result.breakingChanges.map((change) =>
      change.category === "renamed" ? change.previousName : change.symbol,
    );
    const categories = result.breakingChanges.map((change) => change.category);
    // removedFn removal + changedFn signature change + Widget.resize change.
    expect(symbols).toContain("removedFn");
    expect(symbols).toContain("changedFn");
    expect(symbols).toContain("Widget");
    expect(categories).toContain("removed");
    expect(categories).toContain("modified");
    // Informational additions must not appear as breaking changes.
    expect(symbols).not.toContain("addedFn");

    const removed = result.breakingChanges.find((change) => change.category === "removed");
    expect(removed?.exportKind).toBe("function");
    expect(
      removed !== undefined && removed.category === "removed" && removed.description,
    ).toContain("removedFn");
  });

  it("reports an inconclusive verdict when both sides are the same version", async () => {
    const result = await verifyUpgrade(
      "fixture-upgrade",
      "1.0.0",
      "1.0.0",
      options({ packageDirs: { current: V1_FIXTURE, target: V1_FIXTURE } }),
    );

    // Comparing a version with itself proves nothing: it is not a pass.
    expect(result.verdict).toEqual({
      outcome: "inconclusive",
      reasons: [{ kind: "same-version", version: "1.0.0" }],
      message: expect.stringContaining("both sides are version 1.0.0"),
    });
    expect(result.breakingChanges).toEqual([]);
  });

  it("serves the installed version from node_modules and refuses a download when offline", async () => {
    const projectDir = mkdtempSync(join(tmpdir(), "flama-analyzer-"));
    try {
      // Install the fixture as node_modules/fixture-upgrade at version 1.0.0.
      const installed = join(projectDir, "node_modules", "fixture-upgrade");
      mkdirSync(installed, { recursive: true });
      cpSync(V1_FIXTURE, installed, { recursive: true });

      // Current phase: found in node_modules at the requested version. The
      // candidate is the same directory, so nothing can be compared.
      const result = await verifyUpgrade("fixture-upgrade", "1.0.0", "1.0.0", {
        db,
        cwd: projectDir,
      });
      expect(result.verdict.outcome).toBe("inconclusive");
      expect(
        result.verdict.outcome === "inconclusive" &&
          result.verdict.reasons.some((reason) => reason.kind === "same-version"),
      ).toBe(true);

      // Target phase: 2.0.0 is not installed, so it would have to be
      // downloaded. Offline mode forbids that, and the run says so instead of
      // comparing the wrong version.
      const missing = await verifyUpgrade("fixture-upgrade", "1.0.0", "2.0.0", {
        db,
        cwd: projectDir,
        offline: true,
      });
      expect(missing.verdict.outcome).toBe("error");
      expect(missing.verdict.outcome === "error" && missing.verdict.message).toContain(
        "no network access is allowed",
      );
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });
});

describe("verifyUpgrade — inconclusive verdicts", () => {
  it("is inconclusive when the installed package is a different version", async () => {
    // `fixture-minor-v1` declares 1.0.0, but the run asks about 0.9.0: the
    // directory on disk is not the package the caller asked about.
    const result = await verifyUpgrade(
      "fixture-minor",
      "0.9.0",
      "1.1.0",
      options({ packageDirs: { current: MINOR_V1, target: MINOR_V2 } }),
    );

    expect(result.verdict.outcome).toBe("inconclusive");
    expect(result.verdict.outcome === "inconclusive" && result.verdict.reasons).toContainEqual({
      kind: "version-mismatch",
      side: "installed",
      expected: "0.9.0",
      actual: "1.0.0",
    });
  });

  it("compares default-export-only packages end-to-end instead of giving up", async () => {
    // `fixture-default` exports only a default export. It is extracted under
    // its own name, so both sides carry a real surface and an unchanged
    // signature compares as safe — no empty-surface gap, no skipped export.
    const result = await verifyUpgrade(
      "fixture-default",
      "1.0.0",
      "1.1.0",
      options({ packageDirs: { current: DEFAULT_V1, target: DEFAULT_V2 } }),
    );

    expect(result.verdict).toEqual({ outcome: "safe" });

    const cached = getCachedSurface(db, "fixture-default", "1.0.0");
    expect(surfaceValue(cached?.surface)).toMatchObject({
      exports: [expect.objectContaining({ kind: "function", name: "default" })],
      skipped: [],
    });
  });

  it("is inconclusive when a surface is empty, instead of reporting 'safe'", async () => {
    // Seeded through the surface cache: even a fully readable package that
    // exports nothing must never pass as "nothing changed, safe".
    setCachedSurfaceStub(db, "fixture-upgrade", "1.0.0", []);
    setCachedSurfaceStub(db, "fixture-upgrade", "2.0.0", []);

    const bogus = join(tmpdir(), "does-not-exist-flama");
    const result = await verifyUpgrade(
      "fixture-upgrade",
      "1.0.0",
      "2.0.0",
      options({ packageDirs: { current: bogus, target: bogus } }),
    );

    expect(result.verdict.outcome).toBe("inconclusive");
    expect(result.verdict.outcome === "inconclusive" && result.verdict.reasons).toEqual(
      expect.arrayContaining([
        { kind: "empty-surface", side: "installed" },
        { kind: "empty-surface", side: "candidate" },
      ]),
    );
  });

  it("is inconclusive when a compared type could not be read", async () => {
    // Seeded through the surface cache: what matters is that a surface
    // reporting an unreadable type blocks the `safe` verdict.
    setCachedSurfaceStub(
      db,
      "fixture-upgrade",
      "1.0.0",
      ["oldThing"],
      [{ kind: "unreadable-type", name: "oldThing", detail: "Type is not readable" }],
    );
    setCachedSurfaceStub(db, "fixture-upgrade", "2.0.0", ["oldThing"], []);

    const bogus = join(tmpdir(), "does-not-exist-flama");
    const result = await verifyUpgrade(
      "fixture-upgrade",
      "1.0.0",
      "2.0.0",
      options({ packageDirs: { current: bogus, target: bogus } }),
    );

    expect(result.verdict).toEqual({
      outcome: "inconclusive",
      reasons: [{ kind: "unreadable-type", side: "installed", name: "oldThing" }],
      message: expect.stringContaining("oldThing could not be read as a type"),
    });
  });

  it("still reports 'unsafe' when breakage was found alongside gaps", async () => {
    // Found breakage outranks every gap: the installed directory is not the
    // version that was asked for (0.9.0 vs the 1.0.0 on disk), but the
    // comparison still saw three removals/changes.
    const result = await verifyUpgrade(
      "fixture-upgrade",
      "0.9.0",
      "2.0.0",
      options({ packageDirs: { current: V1_FIXTURE, target: V2_FIXTURE } }),
    );

    expect(result.verdict).toEqual({ outcome: "unsafe", breakingChangeCount: 3 });
  });

  it("does not call a removal breaking when the candidate had something unread", async () => {
    // The candidate surface is empty because a declaration file could not be
    // read, not because the package stopped declaring anything. Reporting
    // `oldThing` as removed would claim proof the reader does not have.
    setCachedSurfaceStub(db, "fixture-upgrade", "1.0.0", ["oldThing"]);
    setCachedSurfaceStub(
      db,
      "fixture-upgrade",
      "2.0.0",
      [],
      [{ kind: "unreadable-type", name: "missing.d.ts", detail: "could not be opened" }],
    );

    const bogus = join(tmpdir(), "does-not-exist-flama");
    const result = await verifyUpgrade(
      "fixture-upgrade",
      "1.0.0",
      "2.0.0",
      options({ packageDirs: { current: bogus, target: bogus } }),
    );

    expect(result.verdict.outcome).toBe("inconclusive");
    expect(
      result.verdict.outcome === "inconclusive" &&
        result.verdict.reasons.some(
          (reason) => reason.kind === "unreadable-type" && reason.side === "candidate",
        ),
    ).toBe(true);
    expect(result.breakingChanges).toEqual([]);
  });
});

describe("verifyUpgrade — caching", () => {
  it("consults the verification cache before extraction", async () => {
    const sentinel = {
      packageName: "fixture-upgrade",
      currentVersion: "1.0.0",
      candidateVersion: "2.0.0",
      verdict: { outcome: "safe" as const },
      breakingChanges: [],
    };
    storeVerification(db, "fixture-upgrade", "1.0.0", "2.0.0", sentinel);

    // Point at directories that do not exist: if the pipeline reached
    // extraction, the run would fail with an error verdict instead.
    const bogus = join(tmpdir(), "does-not-exist-flama");
    const result = await verifyUpgrade(
      "fixture-upgrade",
      "1.0.0",
      "2.0.0",
      options({
        packageDirs: { current: bogus, target: bogus },
      }),
    );

    expect(result).toEqual(sentinel);
  });

  it("ignores a cached verdict written by an older analyzer version", async () => {
    setCachedVerification(db, "fixture-upgrade", "1.0.0", "2.0.0", {
      analyzerVersion: "1",
      value: {
        packageName: "fixture-upgrade",
        currentVersion: "1.0.0",
        candidateVersion: "2.0.0",
        verdict: { outcome: "safe" },
        breakingChanges: [],
      },
    });

    const result = await verifyUpgrade(
      "fixture-upgrade",
      "1.0.0",
      "2.0.0",
      options({
        packageDirs: { current: V1_FIXTURE, target: V2_FIXTURE },
      }),
    );

    expect(result.verdict.outcome).toBe("unsafe");
    expect(storedValue(db, "fixture-upgrade", "1.0.0", "2.0.0")).toMatchObject({
      verdict: { outcome: "unsafe" },
    });
  });

  it("ignores a cached surface written by an older analyzer version", async () => {
    // A surface without the `skipped` list: reusable-looking, but produced by
    // an extractor that dropped what it could not read.
    db.prepare(
      "INSERT INTO packages (name, version, api_surface_json, analyzed_at) VALUES (?, ?, ?, ?)",
    ).run(
      "fixture-upgrade",
      "2.0.0",
      JSON.stringify({
        analyzerVersion: "1",
        value: {
          packageName: "fixture-upgrade",
          version: "2.0.0",
          exports: [],
        },
      }),
      new Date().toISOString(),
    );

    const result = await verifyUpgrade(
      "fixture-upgrade",
      "1.0.0",
      "2.0.0",
      options({
        packageDirs: { current: V1_FIXTURE, target: V2_FIXTURE },
      }),
    );

    expect(result.verdict.outcome).toBe("unsafe");
    expect(getCachedSurface(db, "fixture-upgrade", "2.0.0")?.surface).toMatchObject({
      analyzerVersion: ANALYZER_VERSION,
      surroundings: "none",
    });
  });

  it("consults the surface cache before extraction", async () => {
    // Pre-seed surfaces: current exports `oldThing`, target drops it.
    setCachedSurfaceStub(db, "fixture-upgrade", "1.0.0", ["oldThing"]);
    setCachedSurfaceStub(db, "fixture-upgrade", "2.0.0", []);

    const bogus = join(tmpdir(), "does-not-exist-flama");
    const result = await verifyUpgrade(
      "fixture-upgrade",
      "1.0.0",
      "2.0.0",
      options({
        packageDirs: { current: bogus, target: bogus },
      }),
    );

    expect(result.verdict).toEqual({ outcome: "unsafe", breakingChangeCount: 1 });
    expect(result.breakingChanges[0]?.category).toBe("removed");
    expect(
      result.breakingChanges[0] !== undefined &&
        result.breakingChanges[0].category === "removed" &&
        result.breakingChanges[0].symbol === "oldThing",
    ).toBe(true);
  });

  it("populates the verification and surface caches after a successful run", async () => {
    await verifyUpgrade(
      "fixture-upgrade",
      "1.0.0",
      "2.0.0",
      options({
        packageDirs: { current: V1_FIXTURE, target: V2_FIXTURE },
      }),
    );

    const cached = getCachedVerification(db, "fixture-upgrade", "1.0.0", "2.0.0");
    expect(cached).not.toBeNull();
    expect(cached?.result).toMatchObject({
      analyzerVersion: ANALYZER_VERSION,
      surroundings: "none",
    });
    expect(storedValue(db, "fixture-upgrade", "1.0.0", "2.0.0")).toMatchObject({
      packageName: "fixture-upgrade",
      candidateVersion: "2.0.0",
      verdict: { outcome: "unsafe", breakingChangeCount: 3 },
    });

    const currentSurface = getCachedSurface(db, "fixture-upgrade", "1.0.0");
    expect(currentSurface).not.toBeNull();
    expect(currentSurface?.surface).toMatchObject({
      analyzerVersion: ANALYZER_VERSION,
      surroundings: "none",
    });
    expect(surfaceValue(currentSurface?.surface)).toMatchObject({ version: "1.0.0" });
    const targetSurface = getCachedSurface(db, "fixture-upgrade", "2.0.0");
    expect(targetSurface).not.toBeNull();
    expect(surfaceValue(targetSurface?.surface)).toMatchObject({ version: "2.0.0" });
  });

  it("skipCache re-verifies past a poisoned cache entry without overwriting it", async () => {
    // Poisoned with a current analyzer version: claiming the breaking upgrade
    // is safe must not survive a `--skip-cache` run.
    storeVerification(db, "fixture-upgrade", "1.0.0", "2.0.0", {
      packageName: "fixture-upgrade",
      currentVersion: "1.0.0",
      candidateVersion: "2.0.0",
      verdict: { outcome: "safe" },
      breakingChanges: [],
    });

    const result = await verifyUpgrade(
      "fixture-upgrade",
      "1.0.0",
      "2.0.0",
      options({
        packageDirs: { current: V1_FIXTURE, target: V2_FIXTURE },
        skipCache: true,
      }),
    );

    expect(result.verdict.outcome).toBe("unsafe");
    // skipCache also skips the write, so the poisoned entry survives.
    expect(storedValue(db, "fixture-upgrade", "1.0.0", "2.0.0")).toMatchObject({
      verdict: { outcome: "safe" },
    });
  });

  it("ignores corrupt cache payloads and re-verifies", async () => {
    db.prepare(
      "INSERT INTO verifications (package_name, from_version, to_version, result_json, verified_at) VALUES (?, ?, ?, ?, ?)",
    ).run("fixture-upgrade", "1.0.0", "2.0.0", "{not json", new Date().toISOString());

    const result = await verifyUpgrade(
      "fixture-upgrade",
      "1.0.0",
      "2.0.0",
      options({
        packageDirs: { current: V1_FIXTURE, target: V2_FIXTURE },
      }),
    );

    expect(result.verdict.outcome).toBe("unsafe");
    expect(storedValue(db, "fixture-upgrade", "1.0.0", "2.0.0")).toMatchObject({
      verdict: { outcome: "unsafe" },
    });
  });
});

describe("verifyUpgrade — error handling", () => {
  it("returns an error verdict (instead of throwing) when the package is missing", async () => {
    const result = await verifyUpgrade(
      "no-such-package",
      "1.0.0",
      "2.0.0",
      options({
        packageDirs: { current: join(tmpdir(), "no-such-dir"), target: V2_FIXTURE },
      }),
    );

    expect(result.verdict.outcome).toBe("error");
    expect(result.verdict.outcome === "error" && result.verdict.message.length).toBeGreaterThan(0);
    expect(result.breakingChanges).toEqual([]);
  });

  it("returns an error verdict when a package manifest cannot be parsed", async () => {
    const brokenDir = mkdtempSync(join(tmpdir(), "flama-broken-"));
    try {
      writeFileSync(join(brokenDir, "package.json"), "{ this is not valid json");
      writeFileSync(join(brokenDir, "index.js"), "module.exports = {};\n");

      const result = await verifyUpgrade(
        "broken-pkg",
        "1.0.0",
        "2.0.0",
        options({
          packageDirs: { current: brokenDir, target: brokenDir },
        }),
      );

      expect(result.verdict.outcome).toBe("error");
      expect(
        result.verdict.outcome === "error" && result.verdict.message.includes("package.json"),
      ).toBe(true);
    } finally {
      rmSync(brokenDir, { recursive: true, force: true });
    }
  });

  it("returns an error verdict when only one package directory is provided", async () => {
    const result = await verifyUpgrade(
      "fixture-upgrade",
      "1.0.0",
      "2.0.0",
      options({
        packageDirs: { current: V1_FIXTURE },
      }),
    );

    expect(result.verdict.outcome).toBe("error");
    expect(result.verdict.outcome === "error" && result.verdict.message).toContain("target");
  });

  it("does not cache error verdicts", async () => {
    await verifyUpgrade(
      "no-such-package",
      "1.0.0",
      "2.0.0",
      options({
        packageDirs: { current: join(tmpdir(), "no-such-dir"), target: V2_FIXTURE },
      }),
    );

    expect(getCachedVerification(db, "no-such-package", "1.0.0", "2.0.0")).toBeNull();
  });
});

describe("verifyUpgrade — candidateDir (offline candidate source)", () => {
  let hostProject: string | undefined;

  afterEach(() => {
    if (hostProject !== undefined) {
      rmSync(hostProject, { recursive: true, force: true });
      hostProject = undefined;
    }
  });

  function host(installedDir: string, packageName: string): string {
    hostProject = createHostProject(installedDir, packageName);
    return hostProject;
  }

  it("verifies a candidate that is not installed when candidateDir is given", async () => {
    const project = host(MINOR_V1, "fixture-minor");

    const result = await verifyUpgrade("fixture-minor", "1.0.0", "1.1.0", {
      db,
      cwd: project,
      candidateDir: MINOR_V2,
    });

    expect(result.verdict).toEqual({ outcome: "safe" });
    expect(result.breakingChanges).toEqual([]);
  });

  it("refuses the same upgrade when no candidateDir is given (control)", async () => {
    const project = host(MINOR_V1, "fixture-minor");

    const result = await verifyUpgrade("fixture-minor", "1.0.0", "1.1.0", {
      db,
      cwd: project,
      offline: true,
    });

    expect(result.verdict.outcome).toBe("error");
    expect(result.verdict.outcome === "error" && result.verdict.message).toContain(
      "no network access is allowed",
    );
  });

  it("does not make an uninstalled package resolvable", async () => {
    // Nothing is installed in this host project: the *current* phase must
    // still fail, because candidateDir only replaces the candidate lookup.
    const project = mkdtempSync(join(tmpdir(), "flama-empty-"));
    try {
      writeFileSync(join(project, "package.json"), '{"name":"host","version":"1.0.0"}\n');

      const result = await verifyUpgrade("fixture-minor", "1.0.0", "1.1.0", {
        db,
        cwd: project,
        candidateDir: MINOR_V2,
        offline: true,
      });

      expect(result.verdict.outcome).toBe("error");
      expect(
        result.verdict.outcome === "error" &&
          result.verdict.message.includes("'fixture-minor' is not installed"),
      ).toBe(true);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("returns an error verdict when candidateDir does not exist", async () => {
    const project = host(MINOR_V1, "fixture-minor");
    const missing = join(project, "no-such-candidate");

    const result = await verifyUpgrade("fixture-minor", "1.0.0", "1.1.0", {
      db,
      cwd: project,
      candidateDir: missing,
    });

    expect(result.verdict.outcome).toBe("error");
    expect(result.verdict.outcome === "error" && result.verdict.message).toContain(missing);
    expect(result.breakingChanges).toEqual([]);
  });
});

describe("verifyUpgrade — verbose logging", () => {
  it("writes pipeline progress to stderr when verbose is set", async () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await verifyUpgrade(
        "fixture-upgrade",
        "1.0.0",
        "2.0.0",
        options({
          packageDirs: { current: V1_FIXTURE, target: V2_FIXTURE },
          verbose: true,
        }),
      );
      const output = write.mock.calls.map((call) => String(call[0])).join("");
      expect(output).toContain("Resolving");
      expect(output).toContain("Comparing");
    } finally {
      write.mockRestore();
    }
  });

  it("stays silent when verbose is not set", async () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await verifyUpgrade(
        "fixture-upgrade",
        "1.0.0",
        "2.0.0",
        options({
          packageDirs: { current: V1_FIXTURE, target: V2_FIXTURE },
        }),
      );
      expect(write).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
    }
  });
});

/** The payload inside a cache envelope. */
function surfaceValue(stored: JsonValue | undefined): unknown {
  const envelope = stored as { value?: unknown } | undefined;
  return envelope?.value;
}

/**
 * Stores a minimal fake surface exporting the given constant names, wrapped in
 * the cache envelope the analyzer expects.
 */
function setCachedSurfaceStub(
  database: Database,
  packageName: string,
  version: string,
  exportNames: readonly string[],
  skipped: readonly unknown[] = [],
): void {
  const surface = {
    packageName,
    version,
    exports: exportNames.map((name) => ({
      kind: "constant" as const,
      name,
      valueType: "string",
      isMutable: false,
    })),
    skipped,
  };
  database
    .prepare(
      "INSERT INTO packages (name, version, api_surface_json, analyzed_at) VALUES (?, ?, ?, ?) ON CONFLICT (name, version) DO UPDATE SET api_surface_json = excluded.api_surface_json, analyzed_at = excluded.analyzed_at",
    )
    .run(
      packageName,
      version,
      JSON.stringify({ analyzerVersion: ANALYZER_VERSION, surroundings: "none", value: surface }),
      new Date().toISOString(),
    );
}
