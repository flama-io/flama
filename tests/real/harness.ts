/**
 * The harness behind the real-world regression suite.
 *
 * One case is one real repository: the sample app in `tests/real/apps/<id>/`,
 * committed at the installed version and moved to the candidate version in the
 * working tree, then run through `flama check --base HEAD`. The packages
 * themselves are served by the loopback registry from the fixtures in
 * `tests/fixtures/real/`, so the suite never touches the network and the lockfile
 * carries the integrity hash the registry actually serves.
 *
 * Nothing is stubbed in the first layer: the run answers with what the real
 * checks reach. The second layer stands in for the checks that build and test the
 * application (see `checksNotBuiltYet()`), because those answers are about the
 * repository's own build, not about this package.
 */

import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { closeDatabase } from "../../src/storage/database.js";
import { runCheckCommand } from "../../src/commands/check.js";
import type {
  FakeRegistry,
  RegisteredVersion,
  TarballFiles,
} from "../../src/core/fake-registry.js";
import type { CheckOverrides } from "../../src/core/checks.js";
import type { CheckCategory, CheckId, CheckResult, CheckRunReport } from "../../src/types.js";
import type { RealCase } from "./cases.js";

const here = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = resolve(here, "../..");

export const FIXTURES_ROOT = join(repositoryRoot, "tests", "fixtures", "real");
export const APPS_ROOT = join(here, "apps");

/** Reads a directory tree as the flat file map a published version needs. */
export function readFixtureFiles(dir: string): TarballFiles {
  const files: TarballFiles = {};
  const walk = (current: string, prefix: string): void => {
    for (const entry of readdirSync(current).sort()) {
      const path = join(current, entry);
      const relativePath = prefix === "" ? entry : `${prefix}/${entry}`;
      if (statSync(path).isDirectory()) {
        walk(path, relativePath);
      } else {
        files[relativePath] = readFileSync(path, "utf8");
      }
    }
  };
  walk(dir, "");
  return files;
}

/** Publishes one fixture as one version of `packageName`. */
export async function publishFixture(
  registry: FakeRegistry,
  packageName: string,
  fixtureName: string,
): Promise<void> {
  const files = readFixtureFiles(join(FIXTURES_ROOT, fixtureName));
  const manifest = files["package.json"];
  if (manifest === undefined) {
    throw new Error(`fixture ${fixtureName} has no package.json, so it cannot be published`);
  }
  const pinned = JSON.parse(manifest) as { name?: string; version?: string };
  if (pinned["name"] !== packageName) {
    throw new Error(
      `fixture ${fixtureName} is package "${String(pinned["name"])}", but case names "${packageName}"`,
    );
  }
  const registered: RegisteredVersion = { version: String(pinned["version"]), files };
  await registry.addVersion(packageName, registered);
}

/** The integrity the loopback registry publishes for one version. */
export async function integrityFor(
  registry: FakeRegistry,
  packageName: string,
  version: string,
): Promise<string> {
  const packument = (await (await fetch(`${registry.url}/${packageName}`)).json()) as {
    versions?: Record<string, { dist?: { integrity?: string } }>;
  };
  const integrity = packument.versions?.[version]?.dist?.integrity;
  if (integrity === undefined) {
    throw new Error(`the loopback registry serves no integrity for ${packageName}@${version}`);
  }
  return integrity;
}

function git(args: readonly string[], dir: string): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
}

/** Builds the `package-lock.json` (v3) that pins one version of the package. */
function lockfile(
  registry: FakeRegistry,
  testCase: RealCase,
  appManifest: Record<string, unknown>,
  version: string,
  integrity: string,
): string {
  return `${JSON.stringify(
    {
      name: (appManifest["name"] as string) ?? "sample-app",
      lockfileVersion: 3,
      requires: true,
      packages: {
        "": {
          name: (appManifest["name"] as string) ?? "sample-app",
          version: "1.0.0",
          dependencies: { [testCase.packageName]: version },
        },
        [`node_modules/${testCase.packageName}`]: {
          version,
          // The loopback registry, so the checks that run `npm ci` install for
          // real and the suite still never leaves the machine.
          resolved: `${registry.url}/${encodeURIComponent(testCase.packageName)}/-/${testCase.packageName}-${version}.tgz`,
          integrity,
        },
      },
    },
    null,
    2,
  )}\n`;
}

/** One case run, as the CLI reported it. */
export interface CaseRun {
  readonly exitCode: number;
  readonly report: CheckRunReport;
  /** What the CLI printed, so a report can also be checked as text. */
  readonly stderr: string;
}

export interface RunOptions {
  readonly registry: FakeRegistry;
  readonly testCase: RealCase;
  /** Scratch directory to build the repository in. */
  readonly scratch: string;
  /** Check runners standing in for checks that cannot run in this suite. */
  readonly overrides?: CheckOverrides;
}

/**
 * Builds the sample-app repository for one case and runs `flama check`.
 *
 * The app is committed at the installed version; the working tree then carries
 * the upgraded `package.json` and `package-lock.json`, which is the shape a real
 * dependency bump pull request has.
 */
export async function runCase(options: RunOptions): Promise<CaseRun> {
  const { registry, testCase, scratch } = options;
  const dir = mkdtempSync(join(scratch, `case-${testCase.id}-`));
  cpSync(join(APPS_ROOT, testCase.id), dir, { recursive: true });

  const appManifestPath = join(dir, "package.json");
  // Written here rather than committed: a manifest pinning old versions on
  // purpose reads as a vulnerable project to every scanner that sees the repo.
  const appManifest: Record<string, unknown> = {
    name: `sample-${testCase.id}`,
    version: "1.0.0",
    private: true,
    main: "app.js",
    dependencies: { [testCase.packageName]: testCase.fromVersion },
  };
  writeFileSync(appManifestPath, `${JSON.stringify(appManifest, null, 2)}\n`);

  const baseIntegrity = await integrityFor(registry, testCase.packageName, testCase.fromVersion);
  const headIntegrity = await integrityFor(registry, testCase.packageName, testCase.toVersion);

  writeFileSync(
    join(dir, "package-lock.json"),
    lockfile(registry, testCase, appManifest, testCase.fromVersion, baseIntegrity),
  );
  // npm installs only from the registry the project is configured for.
  writeFileSync(join(dir, ".npmrc"), `registry=${registry.url}/\n`);
  git(["init", "-q"], dir);
  git(["add", "-A"], dir);
  git(
    [
      "-c",
      "user.email=real-suite@example.test",
      "-c",
      "user.name=Real Suite",
      "commit",
      "-qm",
      "base",
    ],
    dir,
  );

  // The pull request: manifest and lockfile both move to the candidate version.
  const upgradedManifest = {
    ...appManifest,
    dependencies: { [testCase.packageName]: testCase.toVersion },
  };
  writeFileSync(appManifestPath, `${JSON.stringify(upgradedManifest, null, 2)}\n`);
  writeFileSync(
    join(dir, "package-lock.json"),
    lockfile(registry, testCase, upgradedManifest, testCase.toVersion, headIntegrity),
  );

  const stdout: string[] = [];
  const stderr: string[] = [];
  const writeStdout = process.stdout.write.bind(process.stdout);
  const writeStderr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: unknown) => {
    stdout.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  const previousCwd = process.cwd();
  // A fresh cache per case: the API-surface cache keys a tarball by
  // package and version, and the loopback registry rebuilds those bytes on every
  // run. Sharing a cache directory would let one run verify another run's bytes.
  const previousCacheDir = process.env["FLAMA_CACHE_DIR"];
  process.env["FLAMA_CACHE_DIR"] = mkdtempSync(join(scratch, `cache-${testCase.id}-`));
  // npm keeps its cache and reads its settings in HOME, so each case gets its own.
  const previousHome = process.env["HOME"];
  process.env["HOME"] = mkdtempSync(join(scratch, `home-${testCase.id}-`));
  let exitCode: number;
  try {
    process.chdir(dir);
    exitCode = await runCheckCommand(
      { base: "HEAD", registry: registry.url, json: true },
      options.overrides === undefined ? {} : { checkOverrides: options.overrides },
    );
  } finally {
    process.stdout.write = writeStdout;
    process.stderr.write = writeStderr;
    process.chdir(previousCwd);
    if (previousCacheDir === undefined) {
      delete process.env["FLAMA_CACHE_DIR"];
    } else {
      process.env["FLAMA_CACHE_DIR"] = previousCacheDir;
    }
    if (previousHome === undefined) {
      delete process.env["HOME"];
    } else {
      process.env["HOME"] = previousHome;
    }
    closeDatabase();
  }

  const printed = stdout.join("");
  const report = JSON.parse(printed) as CheckRunReport;
  return { exitCode, report, stderr: stderr.join("") };
}

/**
 * The checks that answer about the *repository*, stood in for with a pass.
 *
 * These ask about the sample app's own build and its supply chain, never about the
 * package being upgraded. Each one is stood in for its own reason, and the reason
 * is part of the stand-in:
 *
 * - `reachability` and `build-output` run for real in the first layer. Here they
 *   are stood in with the answers these apps deserve — every sample app loads the
 *   package it upgrades, and none has a build step — so a merge in this layer is a
 *   `tested` one, never a `proven` one.
 * - `build-test` needs a `test` script, and the sample apps have none, so for real
 *   it answers `unknown`.
 * - `coverage` **has a runner**, but it needs a real test run of the app
 *   with V8 coverage, and the sample apps have nothing to run.
 * - `trust` **has a runner**, but it reads signatures,
 *   provenance and attestations out of the registry packument, and the loopback
 *   registry serves unsigned tarballs it builds itself, minutes ago. The real check
 *   therefore *cannot* pass here for any upgrade: standing it in is what keeps the
 *   gate question answerable at all.
 *
 * For the gate question — *given a repository that would otherwise merge, which
 * upgrades still come back review?* — they are stood in for here. Nothing else
 * is: `api-surface`, `app-usage` and `pr-contents` all run for real, and they
 * are what decides the gate.
 */
export function checksStoodInFor(): CheckOverrides {
  const standing = (check: CheckId, category: CheckCategory, evidence: string): CheckResult => ({
    check,
    category,
    status: "pass",
    evidence,
  });
  return {
    "build-test": async () =>
      standing("build-test", "build-test", "stood in: the repository's build passes"),
    reachability: async () => ({
      ...standing("reachability", "reachability", "stood in: the changed code is reachable"),
      status: "differs",
    }),
    "build-output": async () =>
      standing("build-output", "build-output", "stood in: the application has no build step"),
    trust: async () =>
      standing("trust", "trust", "stood in: the download is signed and old enough"),
    // No `coverage` report is returned: a stand-in has no V8 dump to describe it
    // from, and inventing entries would be a fabricated measurement. `coverage`
    // and `uncovered` stay undefined, which is what "stood in, nothing measured"
    // looks like on `CheckResult`.
    coverage: async () =>
      standing("coverage", "coverage", "stood in: the tests exercised every changed line"),
  };
}
