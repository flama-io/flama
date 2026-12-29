import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Keeps `.env.example` in sync with the code: the file must document exactly the
 * environment variables the application reads, no more and no less.
 *
 * Two failure modes this guards against:
 *   - a new `process.env` read lands without documentation, so users never learn
 *     the knob exists;
 *   - `.env.example` documents a variable nobody reads — in particular a planned
 *     variable such as `FLAMA_LOG_LEVEL`, which reads as "this works" to
 *     anyone who copies the file. Configuration that does nothing is worse than
 *     configuration that is absent.
 */

const SRC_DIR = new URL(".", import.meta.url).pathname;
const ENV_EXAMPLE = new URL("../.env.example", import.meta.url).pathname;

/**
 * Environment variables that are read by a dependency inside the Flama
 * process rather than by `src/` itself. They may be documented, but only if the
 * comment says who reads them.
 */
const DEPENDENCY_READ_VARS = new Set(["FORCE_COLOR"]);

/** Files under `src/` that contain production code (tests set env vars to probe it). */
function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...sourceFiles(full));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      found.push(full);
    }
  }
  return found;
}

/**
 * Collects every `process.env[...]`, `process.env.X` and `env[...]` read.
 *
 * The bare `env[...]` form is included because `resolveCacheDir()` in
 * `src/storage/database.ts` takes the environment as a parameter and reads it
 * through that name — restricting the scan to `process.env` would miss it.
 */
function envVarsReadBySource(): Set<string> {
  const patterns = [
    /process\.env\s*\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]/g,
    /process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
    /\benv\s*\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]/g,
  ];
  const names = new Set<string>();
  for (const file of sourceFiles(SRC_DIR)) {
    const code = readFileSync(file, "utf8");
    for (const pattern of patterns) {
      for (const match of code.matchAll(pattern)) {
        names.add(match[1] as string);
      }
    }
  }
  return names;
}

/** Names assigned in `.env.example`, including commented-out (optional) entries. */
function envVarsInExample(): Set<string> {
  const text = readFileSync(ENV_EXAMPLE, "utf8");
  const names = new Set<string>();
  for (const line of text.split("\n")) {
    const match = /^\s*#?\s*([A-Za-z_][A-Za-z0-9_]*)=/.exec(line);
    if (match?.[1] !== undefined) {
      names.add(match[1]);
    }
  }
  return names;
}

describe(".env.example", () => {
  const read = envVarsReadBySource();
  const documented = envVarsInExample();

  it("scans the code it claims to cover", () => {
    expect(read).toContain("FLAMA_CACHE_DIR");
    expect(read).toContain("XDG_CACHE_HOME");
  });

  it("documents every environment variable the application reads", () => {
    const missing = [...read].filter((name) => !documented.has(name)).sort();
    expect(missing, `not documented in .env.example: ${missing.join(", ")}`).toEqual([]);
  });

  it("documents nothing the application does not read", () => {
    const known = new Set([...read, ...DEPENDENCY_READ_VARS]);
    const stale = [...documented].filter((name) => !known.has(name)).sort();
    expect(stale, `documented but never read: ${stale.join(", ")}`).toEqual([]);
  });

  it("gives every variable a placeholder value", () => {
    // A bare `NAME=` would be a trap: an empty value is a hard error for the
    // cache directory (exit 2), and reads as "works with no value" for everything else.
    const text = readFileSync(ENV_EXAMPLE, "utf8");
    const bare: string[] = [];
    for (const line of text.split("\n")) {
      const match = /^\s*#?\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
      if (match !== null && (match[2] as string).trim() === "") {
        bare.push(match[1] as string);
      }
    }
    expect(bare).toEqual([]);
  });

  it("gives FLAMA_CACHE_DIR an absolute placeholder", () => {
    // A relative placeholder would be an invalid configuration under the
    // startup validation (absolute after `~` expansion, exit 2 otherwise):
    // anyone who copies the template would die before their first command.
    // A name-only comparison would not see it — check the value itself.
    const text = readFileSync(ENV_EXAMPLE, "utf8");
    const values = [...text.matchAll(/^\s*#?\s*FLAMA_CACHE_DIR=(.*)$/gm)].map((match) =>
      (match[1] as string).trim(),
    );
    expect(values.length).toBeGreaterThan(0);
    for (const value of values) {
      expect(value, `FLAMA_CACHE_DIR placeholder is not absolute: ${value}`).toMatch(/^\//);
    }
  });

  it("contains no credential-looking value", () => {
    const text = readFileSync(ENV_EXAMPLE, "utf8");
    // Guards the copy-paste path: this template is what people turn into a real
    // `.env`, so it must never carry something that looks like a token.
    const secretLike = /(?:token|secret|password|api[_-]?key)\s*=\s*\S+/i;
    expect(secretLike.test(text)).toBe(false);
  });
});
