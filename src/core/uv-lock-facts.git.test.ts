/**
 * The git addresses of a real `uv.lock`, split by the Python helper.
 *
 * uv writes a git dependency as one address: the repository, what the requirement
 * asked for as a query parameter, and the commit it resolved to after a `#`. None
 * of the three is a key of the `source` table, so a reader that takes the address
 * whole cannot tell two commits of one package apart and calls them the same
 * package — which is how a dependency that moved comes back as "no change".
 *
 * The addresses here are the lines uv really wrote, copied from a real `uv.lock`
 * rather than made up: a `#` on its own, and a `?rev=` beside it. They go through
 * the helper (`readUvLock`) and come back as three separate things.
 *
 * These need Python 3.11, the same requirement `core/helper.test.ts` has, and
 * nothing else: no package is installed, no project is built or run.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { readUvLock, type UvLockFacts } from "./uv-lock-facts.js";

/** The first of the two lines uv wrote for a git dependency, verbatim. */
const BARE_COMMIT =
  'source = { git = "https://github.com/pydantic/strict-no-cover#7fc59da2c4dff919db2095a0f0e47101b657131d" }';
/** The second: what was asked for as `?rev=`, and what that resolved to after `#`. */
const TAGGED_COMMIT =
  'source = { git = "https://github.com/pydantic/strict-no-cover.git?rev=6c644106e03138abae01d8d60105d4a7ad4916a1#6c644106e03138abae01d8d60105d4a7ad4916a1" }';

const LOCK = `version = 1
requires-python = ">=3.12"

[[package]]
name = "urllib3"
version = "2.8.1"
source = { registry = "https://pypi.org/simple" }

[[package]]
name = "strict-no-cover"
version = "0.1.0"
${BARE_COMMIT}

[[package]]
name = "strict-no-cover-two"
version = "0.1.0"
${TAGGED_COMMIT}

[[package]]
name = "older-style"
version = "0.1.0"
source = { git = "https://github.com/example/tool.git", branch = "main" }
`;

let dir = "";
let facts: UvLockFacts;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "flama-uv-git-address-"));
  const path = join(dir, "uv.lock");
  writeFileSync(path, LOCK, "utf8");
  const answer = await readUvLock(path);
  if (!answer.ok) throw new Error(answer.reason);
  facts = answer.facts;
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function sourceOf(name: string): UvLockFacts["packages"][number]["source"] {
  const entry = facts.packages.find((one) => one.name === name);
  if (entry === undefined) throw new Error(`the lockfile holds no package ${name}`);
  return entry.source;
}

describe("a git address, as the helper splits it", () => {
  it("keeps the repository, the ref asked for and the resolved commit apart", () => {
    const bare = sourceOf("strict-no-cover");
    expect(bare.kind).toBe("git");
    expect(bare.url).toBe("https://github.com/pydantic/strict-no-cover");
    // No `?rev=` in the address, so nothing was asked for by name — and the part
    // after `#` is the commit, which is the only thing that says what gets built.
    expect(bare.ref).toBeUndefined();
    expect(bare.commit).toBe("7fc59da2c4dff919db2095a0f0e47101b657131d");

    const tagged = sourceOf("strict-no-cover-two");
    expect(tagged.url).toBe("https://github.com/pydantic/strict-no-cover.git");
    expect(tagged.ref).toBe("6c644106e03138abae01d8d60105d4a7ad4916a1");
    expect(tagged.commit).toBe("6c644106e03138abae01d8d60105d4a7ad4916a1");
  });

  it("reads a ref written as its own key, the way uv used to write it", () => {
    const older = sourceOf("older-style");
    expect(older.url).toBe("https://github.com/example/tool.git");
    expect(older.ref).toBe("main");
    // There is no `#` in the address, so the commit is not known: it was resolved
    // on someone else's machine and never written down.
    expect(older.commit).toBeUndefined();
  });

  it("leaves the ref and commit empty for a package from the index", () => {
    const published = sourceOf("urllib3");
    expect(published.kind).toBe("registry");
    expect(published.url).toBe("https://pypi.org/simple");
    expect(published.ref).toBeUndefined();
    expect(published.commit).toBeUndefined();
  });
});
