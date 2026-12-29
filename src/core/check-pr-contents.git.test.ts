/**
 * Git-backed tests for the pull-request contents check
 * (`core/check-pr-contents.ts`).
 *
 * These build real repositories, because the security property under test is
 * about *where a file is read from*: the policy and the base copy of every file
 * come from the base ref, and only the pull request's side comes from the
 * working tree. An implementation that read the policy from the working tree
 * would pass every unit test in `policy.test.ts` and still be broken.
 *
 * The headline test is the acceptance criterion: **a pull request cannot loosen
 * its own policy.** A branch that rewrites `.flama.json` is judged by the
 * policy the base branch had — and it lands in review anyway, because the policy
 * file is not one of the three files a dependency pull request may touch.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { checkPullRequestContents } from "./check-pr-contents.js";
import { describePolicy, readMergePolicy } from "./policy-read.js";
import { DEFAULT_MERGE_POLICY, POLICY_FILE_NAME } from "./policy.js";

/** Scratch directory for the repositories these tests build. */
let scratch = "";
let sequence = 0;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "flama-pr-contents-"));
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function freshDir(name: string): string {
  return join(scratch, `${sequence++}-${name}`);
}

function git(args: readonly string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** Writes files into a directory, creating the directories it needs. */
function write(dir: string, files: Record<string, string>): void {
  for (const [path, contents] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, contents);
  }
}

/** A repository whose committed state is `files`; returns its HEAD ref. */
function repository(dir: string, files: Record<string, string>): string {
  write(dir, files);
  git(["init", "-q"], dir);
  git(["add", "-A"], dir);
  git(["-c", "user.email=t@example.test", "-c", "user.name=Test", "commit", "-qm", "base"], dir);
  return git(["rev-parse", "HEAD"], dir);
}

const MANIFEST = JSON.stringify(
  {
    name: "app",
    version: "1.0.0",
    scripts: { build: "tsc" },
    dependencies: { "left-pad": "^1.0.0" },
  },
  null,
  2,
);

/** The manifest with one dependency version moved. */
const BUMPED_MANIFEST = MANIFEST.replace("^1.0.0", "^1.1.0");

const BASE_SNYK = 'version: "1.15"\n\nignore:\n  SNYK-JS-OLD-1:\n    "*":\n        reason: known\n';

describe("the policy is read from the base ref", () => {
  it("reads the policy the base branch committed, not the one in the working tree", async () => {
    const dir = freshDir("base-ref-policy");
    const baseRef = repository(dir, {
      [POLICY_FILE_NAME]: JSON.stringify({ minimumReleaseAgeDays: 30, reportOnly: true }),
    });
    // The pull request rewrites the policy to waive everything.
    write(dir, {
      [POLICY_FILE_NAME]: JSON.stringify({ reportOnly: false, allowUncoveredMerge: true }),
    });

    const outcome = await readMergePolicy(baseRef, dir);

    expect(outcome.status).toBe("base-ref");
    if (outcome.status === "base-ref") {
      expect(outcome.policy.minimumReleaseAgeDays).toBe(30);
      expect(outcome.policy.reportOnly).toBe(true);
      expect(outcome.policy.allowUncoveredMerge).toBe(false);
    }
  });

  it("applies the default policy, and says so, when the repository states none", async () => {
    const dir = freshDir("no-policy");
    const baseRef = repository(dir, { "package.json": MANIFEST });

    const outcome = await readMergePolicy(baseRef, dir);

    expect(outcome.status).toBe("absent");
    if (outcome.status === "absent") {
      expect(outcome.policy).toEqual(DEFAULT_MERGE_POLICY);
      expect(describePolicy(outcome)).toContain("default policy is in force");
    }
  });

  it("treats an unreadable policy as an error, never as the defaults", async () => {
    const dir = freshDir("bad-policy");
    const baseRef = repository(dir, { [POLICY_FILE_NAME]: '{ "reportOnly": true,' });

    const outcome = await readMergePolicy(baseRef, dir);

    expect(outcome.status).toBe("invalid");
    if (outcome.status === "invalid") {
      expect(outcome.reasons.join(" ")).toContain(POLICY_FILE_NAME);
      // There is no `policy` on an invalid outcome: nothing falls back.
      expect(outcome).not.toHaveProperty("policy");
    }
  });

  it("refuses a base ref it cannot read as a revision", async () => {
    const dir = freshDir("bad-ref");
    repository(dir, { [POLICY_FILE_NAME]: "{}" });

    const outcome = await readMergePolicy("--upload-pack=touch /tmp/x", dir);

    expect(outcome.status).toBe("invalid");
  });

  it("is invalid, not absent, when there is no repository to read", async () => {
    const dir = freshDir("no-repo");
    mkdirSync(dir, { recursive: true });

    const outcome = await readMergePolicy("main", dir);

    expect(outcome.status).toBe("invalid");
  });
});

describe("what a pull request may contain", () => {
  /** A repository with the given committed files; edits are written afterwards. */
  async function contents(
    files: Record<string, string>,
    edits: Record<string, string | undefined>,
    lockfile?: string,
  ) {
    const dir = freshDir("contents");
    const baseRef = repository(dir, files);
    const tree: Record<string, string> = {};
    for (const [path, text] of Object.entries(edits)) {
      if (text === undefined) {
        rmSync(join(dir, path), { force: true });
      } else {
        tree[path] = text;
      }
    }
    write(dir, tree);
    return await checkPullRequestContents({ baseRef, cwd: dir, lockfile });
  }

  it("passes a pull request that only bumps a lockfile", async () => {
    const found = await contents(
      { "package.json": MANIFEST, "package-lock.json": "{}" },
      { "package-lock.json": '{"lockfileVersion": 3}' },
    );

    expect(found.result.status).toBe("pass");
    expect(found.result.evidence).toContain("package-lock.json");
  });

  it("lets only the lockfile that is compared change", async () => {
    // In a repository with two, nothing looks at what moved in the other one.
    const both = {
      "package.json": MANIFEST,
      "package-lock.json": "{}",
      "pnpm-lock.yaml": "a: 1\n",
    };
    const change = async (path: string, lockfile: string) =>
      (await contents(both, { [path]: '{"b": 2}\n' }, lockfile)).result;

    expect((await change("pnpm-lock.yaml", "pnpm-lock.yaml")).status).toBe("pass");
    expect((await change("package-lock.json", "package-lock.json")).status).toBe("pass");
    const other = await change("pnpm-lock.yaml", "package-lock.json");
    expect(other.status).toBe("fail");
    expect(other.evidence).toContain("pnpm-lock.yaml");
    expect((await change("package-lock.json", "pnpm-lock.yaml")).status).toBe("fail");
  });

  it("does not take a lockfile in another folder for the one that is compared", async () => {
    const files = { "package-lock.json": "{}", "docs/package-lock.json": "{}" };
    const edit = { "docs/package-lock.json": '{"lockfileVersion": 3}' };

    const other = (await contents(files, edit, "package-lock.json")).result;
    expect(other.status).toBe("fail");
    expect(other.evidence).toContain("docs/package-lock.json");
    expect(JSON.stringify(other)).toContain(
      "nothing looked at its packages: this run compared package-lock.json",
    );
    expect((await contents(files, edit, "docs/package-lock.json")).result.status).toBe("pass");
    expect((await contents(files, edit, "./docs/package-lock.json")).result.status).toBe("pass");
  });

  it("passes a dependency version bump in the manifest", async () => {
    const found = await contents(
      { "package.json": MANIFEST, "package-lock.json": "{}" },
      { "package.json": BUMPED_MANIFEST },
    );

    expect(found.result.status).toBe("pass");
    expect(found.changedFiles).toEqual(["package.json"]);
  });

  it("refuses a pull request that also edits the workflow file", async () => {
    const found = await contents(
      { "package.json": MANIFEST, ".github/workflows/deploy.yml": "name: deploy\n" },
      { ".github/workflows/deploy.yml": "name: deploy\n  # more steps" },
    );

    expect(found.result.status).toBe("fail");
    expect(found.result.evidence).toContain(".github/workflows/deploy.yml");
  });

  it("refuses a manifest change that is not a dependency version", async () => {
    const script = MANIFEST.replace('"tsc"', '"tsc --watch || curl https://x.test"');

    const found = await contents({ "package.json": MANIFEST }, { "package.json": script });

    expect(found.result.status).toBe("fail");
    expect(found.result.reasons?.join(" ")).toContain("scripts");
  });

  it("refuses a pull request that adds an ignore rule to .snyk", async () => {
    const found = await contents(
      { ".snyk": BASE_SNYK },
      { ".snyk": `${BASE_SNYK}\n  SNYK-JS-NEW-1:\n    "*":\n        reason: Ignore\n` },
    );

    expect(found.result.status).toBe("fail");
    expect(found.result.reasons?.join(" ")).toContain("SNYK-JS-NEW-1");
  });

  it("refuses a .snyk that repeats the ignore section to hide a new rule", async () => {
    // The attack, end to end through git: the branch repeats the `ignore:`
    // section, puts the rule it added in the first copy and the innocent base
    // rules in an identical second copy, betting the reader keeps the last one
    // and sees nothing. A file that disagrees with itself cannot be read, and
    // "cannot be read" is `unknown`: Flama will not claim to know what the
    // rules say when they contradict each other, and an unknown here still forces
    // a review, so the pull request merges on no reading of the file at all.
    const found = await contents(
      { ".snyk": BASE_SNYK },
      {
        ".snyk": `${BASE_SNYK}\n  SNYK-JS-SNEAKY-9:\n    "*":\n        reason: Ignore\n\nignore:\n  SNYK-JS-OLD-1:\n    "*":\n        reason: known\n`,
      },
    );

    expect(found.result.status).toBe("unknown");
    expect(found.result.reasons?.join(" ")).toMatch(/\.snyk/);
    expect(found.result.reasons?.join(" ")).toMatch(/"ignore" appears more than once/);
  });

  it("refuses a pull request that edits the policy file, and it is the base policy that applies", async () => {
    // The acceptance criterion. The pull request grants itself a wide policy —
    // no age rule, uncovered merges allowed, reporting off — and none of it is
    // what the run is judged by.
    const dir = freshDir("loosen-own-policy");
    const baseRef = repository(dir, {
      [POLICY_FILE_NAME]: JSON.stringify({ minimumReleaseAgeDays: 30 }),
      "package.json": MANIFEST,
    });
    const loosened = JSON.stringify({
      reportOnly: false,
      allowUncoveredMerge: true,
      minimumReleaseAgeDays: 1,
    });
    write(dir, { [POLICY_FILE_NAME]: loosened, "package.json": BUMPED_MANIFEST });

    const policy = await readMergePolicy(baseRef, dir);
    expect(policy).toEqual({
      status: "base-ref",
      policy: { ...DEFAULT_MERGE_POLICY, minimumReleaseAgeDays: 30 },
      path: POLICY_FILE_NAME,
    });

    const found = await checkPullRequestContents({ baseRef, cwd: dir });
    expect(found.result.status).toBe("fail");
    expect(found.result.evidence).toContain(POLICY_FILE_NAME);
    // The loosened copy the branch wrote is not in force, and the check that
    // reads the policy never sees it.
    expect(found.changedFiles).toContain(POLICY_FILE_NAME);
  });

  it("adds a manifest to a repository that had none, and refuses it", async () => {
    const found = await contents({ "package-lock.json": "{}" }, { "package.json": MANIFEST });

    expect(found.result.status).toBe("fail");
    expect(found.result.evidence).toMatch(/does not exist on the base branch/);
  });

  it("refuses a deleted manifest", async () => {
    const found = await contents({ "package.json": MANIFEST }, { "package.json": undefined });

    expect(found.result.status).toBe("fail");
    expect(found.result.evidence).toMatch(/deletes/);
  });

  it("is unknown, not a pass, when a changed manifest is not readable JSON", async () => {
    const found = await contents({ "package.json": MANIFEST }, { "package.json": "{ broken" });

    expect(found.result.status).toBe("unknown");
  });

  it("is unknown, not a pass, when the base ref cannot be listed", async () => {
    const dir = freshDir("unknown-ref");
    repository(dir, { "package.json": MANIFEST });

    const found = await checkPullRequestContents({ baseRef: "no-such-ref", cwd: dir });

    expect(found.result.status).toBe("unknown");
    expect(found.result.evidence).toMatch(/could not be listed/);
  });

  it("is unknown when there is no repository at all", async () => {
    const dir = freshDir("no-repo-contents");
    mkdirSync(dir, { recursive: true });

    const found = await checkPullRequestContents({ baseRef: "main", cwd: dir });

    expect(found.result.status).toBe("unknown");
  });

  it("names the files it changed, so the report can be checked", async () => {
    const found = await contents({ "package.json": MANIFEST }, { "package.json": BUMPED_MANIFEST });

    expect(found.changedFiles).toEqual(["package.json"]);
  });
});
