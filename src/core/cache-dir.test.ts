/**
 * Cache-directory validation (`src/core/cache-dir.ts`).
 *
 * The cache directory is the one location another local user or process might
 * try to influence, so these tests play the attack: point `FLAMA_CACHE_DIR`
 * somewhere it must not go (relative, a file, whitespace, under a file) and
 * check the value is refused, and check a normal absolute path still resolves.
 * They also pin the permission the folder gets when Flama creates it.
 */

import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  cacheDirFromEnv,
  CACHE_DIR_MODE,
  CacheDirError,
  ensureCacheDir,
  validateCacheDir,
} from "./cache-dir.js";
import { resolveCacheDir } from "../storage/database.js";
import { resolveTarballCacheDir } from "./tarball-cache.js";

/** Sandbox root for this file: every path lives inside it and is removed after. */
let sandbox: string;
/** The environment before this suite took it over. */
let originalEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), "flama-cache-dir-")));
  originalEnv = { ...process.env };
  delete process.env["FLAMA_CACHE_DIR"];
  delete process.env["XDG_CACHE_HOME"];
});

afterEach(() => {
  process.env = originalEnv;
  rmSync(sandbox, { recursive: true, force: true });
});

describe("validateCacheDir", () => {
  it("accepts an existing absolute directory", () => {
    const dir = join(sandbox, "cache");
    mkdirSync(dir);
    expect(validateCacheDir(dir)).toBe(dir);
  });

  it("accepts a not-yet-existing directory under an existing parent", () => {
    const dir = join(sandbox, "fresh-cache");
    expect(validateCacheDir(dir)).toBe(dir);
  });

  it("expands a leading ~ to the home directory", () => {
    expect(validateCacheDir("~/flama-cache-test")).toBe(join(homedir(), "flama-cache-test"));
  });

  it("trims surrounding whitespace from an otherwise valid path", () => {
    const dir = join(sandbox, "cache");
    mkdirSync(dir);
    expect(validateCacheDir(`  ${dir}  `)).toBe(dir);
  });

  it("refuses a relative path", () => {
    expect(() => validateCacheDir("relative/cache")).toThrow(CacheDirError);
    expect(() => validateCacheDir("relative/cache")).toThrow(/absolute path/);
  });

  it("refuses an empty value", () => {
    expect(() => validateCacheDir("")).toThrow(CacheDirError);
  });

  it("refuses a whitespace-only value", () => {
    expect(() => validateCacheDir("   ")).toThrow(CacheDirError);
    expect(() => validateCacheDir("\t ")).toThrow(/whitespace-only/);
  });

  it("refuses a path that points to a file", () => {
    const file = join(sandbox, "not-a-dir");
    writeFileSync(file, "x");
    expect(() => validateCacheDir(file)).toThrow(CacheDirError);
    expect(() => validateCacheDir(file)).toThrow(/file, not a directory/);
  });

  it("resolves a symlink to its real path", () => {
    const real = join(sandbox, "real-cache");
    mkdirSync(real);
    const link = join(sandbox, "link-cache");
    symlinkSync(real, link);
    expect(validateCacheDir(link)).toBe(real);
  });

  it("refuses a symlink that points to a file", () => {
    const file = join(sandbox, "target-file");
    writeFileSync(file, "x");
    const link = join(sandbox, "link-file");
    symlinkSync(file, link);
    expect(() => validateCacheDir(link)).toThrow(/file, not a directory/);
  });

  it("refuses a path under a file", () => {
    const file = join(sandbox, "blocker");
    writeFileSync(file, "x");
    expect(() => validateCacheDir(join(file, "cache"))).toThrow(CacheDirError);
  });

  it("names the value in the error message", () => {
    expect(() => validateCacheDir("relative", "FLAMA_CACHE_DIR")).toThrow(/FLAMA_CACHE_DIR/);
  });
});

describe("ensureCacheDir", () => {
  it("creates a missing directory with owner-only permissions", () => {
    const dir = join(sandbox, "created-cache");
    expect(ensureCacheDir(dir)).toBe(dir);
    expect(statSync(dir).mode & 0o777).toBe(CACHE_DIR_MODE);
    expect(CACHE_DIR_MODE).toBe(0o700);
  });

  it("keeps the permissions of a directory that already exists", () => {
    const dir = join(sandbox, "existing-cache");
    mkdirSync(dir, { mode: 0o755 });
    ensureCacheDir(dir);
    expect(statSync(dir).mode & 0o777).toBe(0o755);
  });

  it("refuses an invalid value without creating anything", () => {
    expect(() => ensureCacheDir("relative/cache")).toThrow(CacheDirError);
    expect(() => ensureCacheDir("   ")).toThrow(CacheDirError);
  });

  it("refuses a path under a dangling symlink with a named CacheDirError", () => {
    // The link itself is dangling, so the nearest existing ancestor (/tmp) is
    // a real directory; creating through the link would fail with a raw
    // ENOENT. The dangling link is refused by name instead.
    const link = join(sandbox, "dangling-link");
    symlinkSync(join(sandbox, "nowhere"), link);
    const child = join(link, "cache");
    expect(() => ensureCacheDir(child)).toThrow(CacheDirError);
    expect(() => ensureCacheDir(child)).toThrow(/dangling symlink/);
  });

  it("refuses a dangling symlink as the target itself", () => {
    // The link exists but its target does not: mkdirSync would fail with a
    // raw EEXIST. Refused with a message that names the value.
    const link = join(sandbox, "dangling-target");
    symlinkSync(join(sandbox, "nowhere"), link);
    expect(() => ensureCacheDir(link)).toThrow(CacheDirError);
    expect(() => ensureCacheDir(link)).toThrow(/dangling symlink/);
  });
});

describe("cacheDirFromEnv", () => {
  it("returns undefined when the variable is unset", () => {
    expect(cacheDirFromEnv({})).toBeUndefined();
  });

  it("validates a set value", () => {
    const dir = join(sandbox, "env-cache");
    mkdirSync(dir);
    expect(cacheDirFromEnv({ FLAMA_CACHE_DIR: dir })).toBe(dir);
  });

  it("refuses an empty or whitespace-only value instead of treating it as unset", () => {
    expect(() => cacheDirFromEnv({ FLAMA_CACHE_DIR: "" })).toThrow(CacheDirError);
    expect(() => cacheDirFromEnv({ FLAMA_CACHE_DIR: "   " })).toThrow(CacheDirError);
  });
});

describe("both cache subsystems read FLAMA_CACHE_DIR the same way", () => {
  it("the analysis database refuses a whitespace-only value", () => {
    expect(() => resolveCacheDir({ FLAMA_CACHE_DIR: "   " })).toThrow(CacheDirError);
  });

  it("the tarball cache refuses a whitespace-only value", () => {
    process.env["FLAMA_CACHE_DIR"] = "   ";
    expect(() => resolveTarballCacheDir()).toThrow(CacheDirError);
  });

  it("the tarball cache refuses a relative value", () => {
    process.env["FLAMA_CACHE_DIR"] = "relative/cache";
    expect(() => resolveTarballCacheDir()).toThrow(CacheDirError);
  });

  it("both subsystems resolve the same valid value", () => {
    const dir = join(sandbox, "shared-cache");
    mkdirSync(dir);
    process.env["FLAMA_CACHE_DIR"] = dir;
    expect(resolveCacheDir()).toBe(dir);
    expect(resolveTarballCacheDir()).toBe(dir);
  });

  it("an explicit override is validated too", () => {
    expect(() => resolveTarballCacheDir("relative/override")).toThrow(CacheDirError);
  });

  it("an empty explicit override is an error, like an empty env value", () => {
    // One variable, one interpretation: "" is an error for the option too,
    // never "unset".
    expect(() => resolveTarballCacheDir("")).toThrow(CacheDirError);
  });
});
