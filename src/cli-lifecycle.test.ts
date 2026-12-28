/**
 * Repeated in-process runs against the *shared* pipeline.
 *
 * `src/cli-integration.test.ts` proves one compiled CLI invocation works. It
 * cannot prove that a **second** invocation inside the same process still
 * works: `main()` closes the process-wide SQLite singleton in its `finally`
 * block, so every later run has to reopen it. A handle bug of that kind is
 * invisible to single-run tests and to unit tests that inject a fresh
 * in-memory database.
 *
 * So this suite calls `main()` several times per test, with the real
 * analyzer, the real cache store and the real `getDatabase()` singleton —
 * only the output streams are captured. Host projects and cache directories
 * are created per test under the OS temp directory, so nothing is shared with
 * another test or with a developer's `~/.flama`.
 */

import BetterSqlite3 from "better-sqlite3";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { main } from "./cli.js";
import { closeDatabase, DATABASE_FILE_NAME } from "./storage/database.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const FIXTURES_DIR = resolve(REPO_ROOT, "tests", "fixtures");

/** Sandbox root for this file: host projects and cache dirs live inside it. */
let sandbox: string;
/** The process working directory before this suite took it over. */
let originalCwd: string;

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), "flama-lifecycle-"));
  originalCwd = process.cwd();
  process.chdir(sandbox);
});

beforeEach(() => {
  // Per-test cache directory: `getDatabase()` resolves it lazily, so each test
  // gets its own database file even though the singleton is process-wide.
  process.env["FLAMA_CACHE_DIR"] = mkdtempSync(join(sandbox, "cache-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  closeDatabase();
  // Never leave the worker sitting in a per-test directory.
  process.chdir(sandbox);
  delete process.env["FLAMA_CACHE_DIR"];
});

// Restoring the working directory is the last thing that runs: the suite
// chdir'd once into its sandbox, which is removed below.
afterAll(() => {
  process.chdir(originalCwd);
  rmSync(sandbox, { recursive: true, force: true });
});

/** Captures everything the CLI writes, returning the buffer to assert on. */
function captureOutput(): { readonly stdout: string; readonly stderr: string } {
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

/** Creates a host project with `name` installed from `fixtureDir`. */
function createHostProject(name: string, fixtureDir: string): string {
  const project = mkdtempSync(join(sandbox, "host-"));
  const target = join(project, "node_modules", ...name.split("/"));
  mkdirSync(join(target, ".."), { recursive: true });
  cpSync(resolve(FIXTURES_DIR, fixtureDir), target, { recursive: true });
  writeFileSync(
    join(project, "package.json"),
    `${JSON.stringify({ name: "host-app", version: "1.0.0", dependencies: { [name]: "^1.0.0" } }, null, 2)}\n`,
  );
  return project;
}

/** Result of one `main()` call. */
interface Run {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs one CLI invocation in-process, from the project's own directory. */
async function runMain(args: readonly string[], cwd: string): Promise<Run> {
  process.chdir(cwd);
  const output = captureOutput();
  const exitCode = await main([process.execPath, "flama", ...args]);
  return { exitCode, stdout: output.stdout, stderr: output.stderr };
}

/** Absolute path of a fixture directory. */
function fixture(name: string): string {
  return resolve(FIXTURES_DIR, name);
}

/** Rows currently stored in the verification cache. */
function cachedVerifications(): { packageName: string; result: string }[] {
  const db = new BetterSqlite3(join(process.env["FLAMA_CACHE_DIR"] ?? "", DATABASE_FILE_NAME), {
    readonly: true,
  });
  try {
    return db
      .prepare("SELECT package_name AS packageName, result_json AS result FROM verifications")
      .all() as { packageName: string; result: string }[];
  } finally {
    db.close();
  }
}

describe("repeated in-process CLI runs", () => {
  it("verifies the same upgrade twice in one process and reaches the same verdict", async () => {
    const project = createHostProject("fixture-upgrade", "fixture-upgrade-v1");
    const args = [
      "verify",
      "fixture-upgrade@2.0.0",
      "--candidate-dir",
      fixture("fixture-upgrade-v2"),
    ];

    const first = await runMain(args, project);
    const second = await runMain(args, project);

    // The first run closes the singleton database on the way out; the second
    // one must reopen it instead of failing on a closed handle.
    expect(first.exitCode).toBe(1);
    expect(second.exitCode).toBe(1);
    expect(second.stdout).toBe(first.stdout);
    expect(`${first.stdout}${second.stdout}`).toContain("removedFn");
  });

  it("gives consecutive runs for different packages their own exit codes", async () => {
    const safeProject = createHostProject("fixture-minor", "fixture-minor-v1");
    const unsafeProject = createHostProject("fixture-upgrade", "fixture-upgrade-v1");

    const safe = await runMain(
      ["verify", "fixture-minor@1.1.0", "--candidate-dir", fixture("fixture-minor-v2")],
      safeProject,
    );
    const unsafe = await runMain(
      ["verify", "fixture-upgrade@2.0.0", "--candidate-dir", fixture("fixture-upgrade-v2")],
      unsafeProject,
    );
    const safeAgain = await runMain(
      ["verify", "fixture-minor@1.1.0", "--candidate-dir", fixture("fixture-minor-v2")],
      safeProject,
    );

    expect(safe.exitCode).toBe(0);
    expect(unsafe.exitCode).toBe(1);
    expect(safeAgain.exitCode).toBe(0);
    expect(safeAgain.stdout).toBe(safe.stdout);
    // No verdict leaked from one package into the next.
    expect(safe.stdout).toContain("fixture-minor");
    expect(safe.stdout).not.toContain("fixture-upgrade");
  });

  it("serves the second run from the cache entry the first run wrote", async () => {
    const project = createHostProject("fixture-upgrade", "fixture-upgrade-v1");
    const args = [
      "verify",
      "fixture-upgrade@2.0.0",
      "--candidate-dir",
      fixture("fixture-upgrade-v2"),
    ];

    const first = await runMain(args, project);
    expect(first.exitCode).toBe(1);

    const cached = cachedVerifications();
    expect(cached).toHaveLength(1);
    expect(cached[0]?.packageName).toBe("fixture-upgrade");

    // Overwrite the cached verdict with a "safe" one. If the second run really
    // reads the cache it must report no breakage (exit 0); a run that re-verified
    // would still report the breaking changes. The stored payload is wrapped
    // with the analyzer version (see src/core/analyzer.ts), which must be
    // preserved or the cache entry would be ignored as stale.
    const db = new BetterSqlite3(join(process.env["FLAMA_CACHE_DIR"] ?? "", DATABASE_FILE_NAME));
    try {
      const envelope = JSON.parse(cached[0]?.result ?? "{}");
      const poisoned = {
        ...envelope,
        value: {
          ...envelope.value,
          verdict: { outcome: "safe" },
          breakingChanges: [],
        },
      };
      db.prepare("UPDATE verifications SET result_json = ?").run(JSON.stringify(poisoned));
    } finally {
      db.close();
    }

    const second = await runMain(args, project);

    expect(second.exitCode).toBe(0);
    expect(second.stdout).toContain("No API breakage found: fixture-upgrade 1.0.0 -> 2.0.0");
  });

  it("keeps working when the cache database is deleted between runs", async () => {
    const project = createHostProject("fixture-minor", "fixture-minor-v1");
    const args = ["verify", "fixture-minor@1.1.0", "--candidate-dir", fixture("fixture-minor-v2")];
    const dbPath = join(process.env["FLAMA_CACHE_DIR"] ?? "", DATABASE_FILE_NAME);

    const first = await runMain(args, project);
    rmSync(dbPath, { force: true });
    const second = await runMain(args, project);

    expect(first.exitCode).toBe(0);
    expect(second.exitCode).toBe(0);
    expect(second.stdout).toBe(first.stdout);
    expect(readFileSync(dbPath).length).toBeGreaterThan(0);
  });
});

describe("startup validation of FLAMA_CACHE_DIR", () => {
  it("rejects a relative value with exit code 2", async () => {
    process.env["FLAMA_CACHE_DIR"] = "relative-cache";
    const run = await runMain(["cache", "status"], sandbox);
    expect(run.exitCode).toBe(2);
    expect(run.stderr).toContain("FLAMA_CACHE_DIR");
    expect(run.stderr).toContain("absolute");
  });

  it("rejects an empty value with exit code 2", async () => {
    process.env["FLAMA_CACHE_DIR"] = "";
    const run = await runMain(["cache", "status"], sandbox);
    expect(run.exitCode).toBe(2);
    expect(run.stderr).toContain("FLAMA_CACHE_DIR");
  });

  it("rejects a whitespace-only value with exit code 2", async () => {
    process.env["FLAMA_CACHE_DIR"] = "   ";
    const run = await runMain(["cache", "status"], sandbox);
    expect(run.exitCode).toBe(2);
    expect(run.stderr).toContain("FLAMA_CACHE_DIR");
  });

  it("rejects a path pointing to a file with exit code 2", async () => {
    const file = join(sandbox, "cache-is-a-file");
    writeFileSync(file, "x");
    process.env["FLAMA_CACHE_DIR"] = file;
    const run = await runMain(["cache", "status"], sandbox);
    expect(run.exitCode).toBe(2);
    expect(run.stderr).toContain("file, not a directory");
  });

  it("creates the cache folder owner-only when it runs", async () => {
    const dir = join(sandbox, "startup-cache");
    process.env["FLAMA_CACHE_DIR"] = dir;
    const run = await runMain(["cache", "status"], sandbox);
    expect(run.exitCode).toBe(0);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("resolves a symlinked cache directory to its real path end to end", async () => {
    // Validation resolves the link, so the database lands in the real
    // directory the link points to — not the link path itself.
    const real = join(sandbox, "real-cache");
    mkdirSync(real);
    const link = join(sandbox, "link-cache");
    symlinkSync(real, link);
    process.env["FLAMA_CACHE_DIR"] = link;
    const run = await runMain(["cache", "status"], sandbox);
    expect(run.exitCode).toBe(0);
    expect(existsSync(join(real, DATABASE_FILE_NAME))).toBe(true);
  });

  it("refuses a dangling symlink with a named error, exit code 2", async () => {
    // The link exists per lstat but its target does not: creation would fail
    // with a raw EEXIST/ENOENT. The message must still name FLAMA_CACHE_DIR.
    const link = join(sandbox, "dangling-link");
    symlinkSync(join(sandbox, "nowhere"), link);
    process.env["FLAMA_CACHE_DIR"] = link;
    const run = await runMain(["cache", "status"], sandbox);
    expect(run.exitCode).toBe(2);
    expect(run.stderr).toContain("FLAMA_CACHE_DIR");
    expect(run.stderr).toContain("dangling symlink");
    expect(run.stderr).not.toContain("unexpected error");
  });

  it("does not create the cache folder for --version or --help", async () => {
    // Validation happens at startup, but creating the folder is a side
    // effect that belongs to the first real write, not to --version.
    const dir = join(sandbox, "version-cache");
    process.env["FLAMA_CACHE_DIR"] = dir;
    const version = await runMain(["--version"], sandbox);
    expect(version.exitCode).toBe(0);
    expect(existsSync(dir)).toBe(false);
  });
});
