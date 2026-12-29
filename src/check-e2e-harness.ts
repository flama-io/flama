/**
 * Why this file exists: the end-to-end suites for `flama check` build a git
 * repository, serve packages from a loopback registry, run the command inside it
 * and read what came out. That scaffolding does not care what language the app
 * under test is written in, and two suites that each kept their own copy would
 * sooner or later disagree about a detail of it — which is the very confusion
 * the app-pair suite exists to rule out.
 *
 * So the scaffolding lives here and every end-to-end suite imports it. Nothing
 * in this file decides anything about a check; it only builds the world the
 * command runs in, hands back what the command did, and holds the document that
 * shows that output to what a run actually printed.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { vi } from "vitest";

import { main } from "./cli.js";
import type { FakeRegistry } from "./core/fake-registry.js";
import { startFakeRegistry } from "./core/fake-registry.js";
import { closeDatabase } from "./storage/database.js";

export const originalCwd = process.cwd();

let scratch = "";
let sequence = 0;
const openRegistries: FakeRegistry[] = [];

/** Makes the directory the repositories get built inside. */
export function useScratchDirectory(): void {
  scratch = mkdtempSync(join(tmpdir(), "flama-check-e2e-"));
}

/**
 * Points the cache at a directory of its own.
 *
 * The default cache lives in the user's home directory, so a test that left it
 * alone would answer from whatever a real run had recorded.
 */
export function useCacheDirectory(): void {
  process.env["FLAMA_CACHE_DIR"] = mkdtempSync(join(scratch, "cache-"));
}

/** Undoes one test: the spies, the database, the cache and the registries. */
export function endTest(): void {
  vi.restoreAllMocks();
  void closeDatabase();
  delete process.env["FLAMA_CACHE_DIR"];
  for (const registry of openRegistries.splice(0)) {
    void registry.close().catch(() => undefined);
  }
}

/** Removes the scratch directory once the suite is done with it. */
export function removeScratch(): void {
  rmSync(scratch, { recursive: true, force: true });
}

/** Captures what the CLI writes, kept apart so a `--json` assertion holds. */
export function captureOutput(): {
  readonly stdout: string;
  readonly stderr: string;
} {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  return {
    get stdout() {
      return out.join("");
    },
    get stderr() {
      return err.join("");
    },
  };
}

/** Runs git in `dir`. */
export function git(args: readonly string[], dir: string): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
}

/** A `package-lock.json` v3 document over the given package entries. */
export function lockfile(packages: Record<string, unknown>): string {
  return `${JSON.stringify(
    { name: "app", lockfileVersion: 3, requires: true, packages },
    null,
    2,
  )}\n`;
}

/** A registry dependency instance, pinned to the integrity the registry reports. */
export function registry(version: string, integrity: string): Record<string, unknown> {
  return {
    version,
    resolved: `https://registry.npmjs.org/left-pad/-/left-pad-${version}.tgz`,
    integrity,
  };
}

/**
 * An empty directory inside the scratch directory, for a suite's own fixture.
 *
 * Everything a suite builds belongs in the scratch directory so `removeScratch`
 * takes it away, and so a suite can never write into the repository it runs in.
 */
export function scratchDirectory(name: string): string {
  const dir = join(scratch, `${name}-${sequence++}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * A loopback registry that is closed when the test ends.
 *
 * The registry has to outlive the test that started it, and it must not outlive
 * the process: a server nobody closed keeps the event loop alive.
 */
export async function useFakeRegistry(): Promise<FakeRegistry> {
  const server = await startFakeRegistry();
  openRegistries.push(server);
  return server;
}

/** Writes `files` into a directory, creating the folders they need. */
export function writeTree(dir: string, files: Readonly<Record<string, string>>): void {
  for (const [path, contents] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, contents);
  }
}

/**
 * The integrity the fake registry serves for one version.
 *
 * The lockfile pins an integrity hash and the analyzer refuses a download that
 * does not match it, so a repository whose lockfile carries a made-up hash can
 * never get past the download — which would make these tests prove nothing.
 */
export async function integrityFor(server: FakeRegistry, version: string): Promise<string> {
  const packument = (await (await fetch(`${server.url}/left-pad`)).json()) as {
    versions: Record<string, { dist?: { integrity?: string } }>;
  };
  const integrity = packument.versions[version]?.dist?.integrity;
  if (integrity === undefined) {
    throw new Error(`the fake registry serves no integrity for left-pad@${version}`);
  }
  return integrity;
}

/**
 * A repository with `left-pad` committed at `base`, optionally moved to
 * `head` in the working tree. Returns the repository directory.
 */
export function repository(
  entries: { version: string; integrity: string }[],
  head?: { version: string; integrity: string },
): string {
  const dir = join(scratch, `repo-${sequence++}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const base = entries[0];
  if (base === undefined) {
    throw new Error("repository() needs at least one committed package entry");
  }
  const committed = {
    "package.json": JSON.stringify({
      name: "app",
      dependencies: { "left-pad": "^1.0.0" },
    }),
    "package-lock.json": lockfile({
      "": {
        name: "app",
        version: "1.0.0",
        dependencies: { "left-pad": "^1.0.0" },
      },
      "node_modules/left-pad": registry(base.version, base.integrity),
    }),
  };
  writeTree(dir, committed);
  git(["init", "-q"], dir);
  git(["add", "-A"], dir);
  git(["-c", "user.email=t@example.test", "-c", "user.name=Test", "commit", "-qm", "base"], dir);
  if (head !== undefined) {
    writeTree(dir, {
      "package-lock.json": lockfile({
        "": {
          name: "app",
          version: "1.0.0",
          dependencies: { "left-pad": "^1.0.0" },
        },
        "node_modules/left-pad": registry(head.version, head.integrity),
      }),
    });
  }
  return dir;
}

/** Runs the CLI inside a repository and returns its exit code and output. */
export async function runCheck(
  dir: string,
  args: readonly string[] = [],
): Promise<{ exitCode: number } & { stdout: string; stderr: string }> {
  const output = captureOutput();
  process.chdir(dir);
  const exitCode = await main([
    process.argv[0] ?? "node",
    "flama",
    "check",
    "--base",
    "HEAD",
    ...args,
  ]);
  return { exitCode, stdout: output.stdout, stderr: output.stderr };
}

/** Publishes `left-pad`; 2.0.0 drops the `trim` export. */
export async function publish(registryServer: FakeRegistry, version: string): Promise<void> {
  const declarations =
    version === "2.0.0"
      ? "export declare function pad(value: string): string;\n"
      : "export declare function pad(value: string): string;\nexport declare function trim(value: string): string;\n";
  await registryServer.addVersion("left-pad", {
    version,
    files: {
      "package.json": `{"name":"left-pad","version":"${version}","main":"index.js","types":"index.d.ts"}`,
      // Each version has code of its own: an upgrade that changes none is proven.
      "index.js": `export function pad(value) { return value; }\nconst built = "${version}";\n`,
      "index.d.ts": declarations,
    },
  });
}

/**
 * The paired applications and the local packages they depend on.
 *
 * Both end-to-end suites that run the two apps over an upgrade read the very
 * same fixtures from here, so neither can drift into inventing its own copy of
 * `left-pad` — which would make the pair compare two different packages.
 */
export const appPairDirectory = join(originalCwd, "tests", "fixtures", "app-pair");

/**
 * Publishes one of the fixture `left-pad` packages on the registry.
 *
 * The apps on disk resolve `left-pad` through a link into
 * `tests/fixtures/app-pair/packages`, while `flama` downloads it from the
 * registry the lockfile names. Publishing the very same directory keeps those
 * two copies of the package identical, so an app-side answer and a registry-side
 * answer describe one package rather than two that happen to share a name.
 */
export async function publishAppPairPackage(
  registryServer: FakeRegistry,
  version: string,
): Promise<void> {
  const directory = join(appPairDirectory, "packages", `left-pad-${version}`);
  const files: Record<string, string> = {};
  for (const entry of readdirSync(directory)) {
    files[entry] = readFileSync(join(directory, entry), "utf8");
  }
  await registryServer.addVersion("left-pad", { version, files });
}

/**
 * A repository whose `left-pad` moves to `toVersion`, both versions published on
 * a loopback registry with their real integrity hashes.
 */
export async function publishedRepository(
  toVersion: string,
): Promise<{ dir: string; registryUrl: string }> {
  const server = await useFakeRegistry();
  await publish(server, "1.0.0");
  await publish(server, toVersion);
  const base = { version: "1.0.0", integrity: await integrityFor(server, "1.0.0") };
  const head = {
    version: toVersion,
    integrity: await integrityFor(server, toVersion),
  };
  return { dir: repository([base], head), registryUrl: server.url };
}

/** One `app-usage` finding in a `--json` report. */
export interface AppUsageFinding {
  status: string;
  locations: string[];
  reasons: string[];
}

/** A `--json` report holding the app-usage check. */
export interface AppUsageReport {
  packages: { checks: { check: string; findings?: AppUsageFinding[] }[] }[];
}

/** Every reason the app-usage check reported, in the order it reported them. */
export function reasonsOf(report: AppUsageReport): string[] {
  const usage = report.packages[0]?.checks.find((entry) => entry.check === "app-usage");
  return usage?.findings?.flatMap((finding) => finding.reasons) ?? [];
}

/*
 * Holding the documents that show a run's output to a run.
 *
 * A quoted report nobody can check is prose: it can drift from the build in
 * silence, and a reader has no way to tell. So the example blocks the TypeScript
 * guide shows are read back out of the document here and matched against the
 * stdout of a run that produced them, line for line and in order. The document
 * may elide — a line of `…` — and elision is the only thing it may do: an elided
 * line is skipped by the matcher too, and a line it kept has to be in the output
 * exactly as written.
 */

/** The document whose example blocks are checked against real runs. */
const DOCUMENTED_RUNS = join(originalCwd, "docs", "typescript.md");

/** Colour escapes, so a captured report is compared as the reader sees it. */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, "g");

/**
 * The lines of the example block under a heading in the guide.
 *
 * Fails when the heading names no block, because a block that is not there
 * cannot be checked and would quietly stop being.
 */
export function documentedExample(heading: string): string[] {
  const lines = readFileSync(DOCUMENTED_RUNS, "utf8").split("\n");
  const start = lines.findIndex(
    (line) => line.startsWith("#") && line.toLowerCase().includes(heading.toLowerCase()),
  );
  if (start === -1) {
    throw new Error(`docs/typescript.md has no heading about ${heading}`);
  }
  const open = lines.findIndex((line, index) => index > start && line.startsWith("```"));
  const close = lines.findIndex((line, index) => index > open && line.startsWith("```"));
  if (open === -1 || close === -1) {
    throw new Error(`the section about ${heading} holds no example block`);
  }
  // Elisions and blank lines are not claims about the output; everything else is.
  return lines
    .slice(open + 1, close)
    .filter((line) => line.trim().length > 0 && line.trim() !== "…");
}

/**
 * Asserts every line the guide prints appears in `stdout`, in the order it
 * printed them.
 */
export function expectPrinted(stdout: string, block: readonly string[]): void {
  const printed = stdout.replace(ANSI, "").split("\n");
  let cursor = 0;
  for (const line of block) {
    const found = printed.indexOf(line, cursor);
    if (found === -1) {
      throw new Error(`docs/typescript.md prints a line no run printed: ${JSON.stringify(line)}`);
    }
    cursor = found + 1;
  }
}
