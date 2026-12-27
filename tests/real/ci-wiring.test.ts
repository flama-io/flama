/**
 * The wiring check: the rule the real suite enforces has to reach CI.
 *
 * `merge-gate.ts` fails a run when a known-bad upgrade comes back `merge`, but
 * only if something *runs* the suite. `.github/workflows/ci.yml` runs `npm test`,
 * which collects the tests under `src/` and never the case files under
 * `tests/`. So without a job here, the acceptance criterion "a known-bad
 * upgrade that gets `merge` fails CI" would be satisfied only by a human
 * remembering `npm run test:real`.
 *
 * These assertions read the workflow and the two Vitest configs, so deleting the
 * job, or folding the suite into the fast matrix by accident, fails the build.
 */

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

const here = dirname(import.meta.filename);
const repositoryRoot = resolve(here, "../..");

const workflow = readFileSync(join(repositoryRoot, ".github", "workflows", "ci.yml"), "utf8");
const fastConfig = readFileSync(join(repositoryRoot, "vitest.config.ts"), "utf8");
const realConfig = readFileSync(join(repositoryRoot, "vitest.real.config.ts"), "utf8");

/** The workflow's jobs, keyed by id, with their raw block of lines. */
function jobsOf(text: string): Map<string, string> {
  const jobs = new Map<string, string>();
  let inJobs = false;
  let current: string | undefined;
  const lines: string[] = [];
  const flush = (): void => {
    if (current !== undefined) {
      jobs.set(current, lines.join("\n"));
    }
    lines.length = 0;
  };
  for (const line of text.split("\n")) {
    if (/^jobs:\s*$/.test(line)) {
      inJobs = true;
      continue;
    }
    if (!inJobs) {
      continue;
    }
    // A job id sits at two spaces and ends with a colon; anything deeper belongs
    // to the job it follows. A top-level key at column zero ends the section.
    if (/^\S/.test(line)) {
      flush();
      break;
    }
    const job = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (job?.[1] !== undefined) {
      flush();
      current = job[1];
      continue;
    }
    if (current !== undefined) {
      lines.push(line);
    }
  }
  flush();
  return jobs;
}

/**
 * The globs a Vitest config collects, as written in its `include` array.
 *
 * Read from the config's text rather than imported: the question is what the
 * file says on disk, and a config that vitest itself would reject is already a
 * broken build.
 */
function includeOf(text: string): string[] {
  const match = /include:\s*\[([^\]]*)\]/.exec(text);
  if (match?.[1] === undefined) {
    throw new Error("the config has no `include` array");
  }
  return [...match[1].matchAll(/"([^"]*)"/g)].map((found) => found[1] ?? "");
}

describe("the regression suite reaches CI", () => {
  it("has a job that runs the suite", () => {
    const jobs = jobsOf(workflow);
    expect([...jobs.keys()].length, "no jobs were found in ci.yml").toBeGreaterThan(0);
    const running = [...jobs.entries()].filter(([, body]) => body.includes("npm run test:real"));
    expect(
      running.map(([id]) => id),
      "no job in ci.yml runs `npm run test:real`, so a known-bad upgrade could merge without failing CI",
    ).not.toHaveLength(0);
  });

  it("keeps that job out of the fast lint-and-test job", () => {
    // One Node version is enough: the suite is about what the checks reach, not
    // about the runtime, and it starts a registry and runs git per case. Folding
    // it into the matrix would make every push wait on it for no new information.
    const jobs = jobsOf(workflow);
    const matrixJobs = [...jobs.entries()]
      .filter(([, body]) => body.includes("matrix:"))
      .map(([id]) => id);
    const suiteJob = [...jobs.entries()].find(([, body]) =>
      body.includes("npm run test:real"),
    )?.[0];
    expect(suiteJob, "no job runs the suite").toBeDefined();
    expect(matrixJobs, `job ${String(suiteJob)} is part of a matrix`).not.toContain(suiteJob);
  });

  it("installs and typechecks the suite before running it", () => {
    const jobs = jobsOf(workflow);
    const body = [...jobs.values()].find((text) => text.includes("npm run test:real")) ?? "";
    // `npm ci` from the lockfile, and the typecheck that covers test code: the
    // `typecheck` script only reads `src/`.
    expect(body).toContain("npm ci");
    expect(body).toContain("npm run typecheck:tests");
  });

  it("keeps the fast suite from collecting these tests, and the real suite collecting them", () => {
    // The two halves of the split: `npm test` stays fast, `npm run test:real` is
    // not silently a no-op. Judged on the collected globs, not on the words in the
    // file, because the fast config explains the split in a comment.
    expect(includeOf(fastConfig), "the fast suite stopped collecting src/").toContain(
      "src/**/*.test.ts",
    );
    // The one part of this suite the fast suite does run: the fixture pins, which
    // read bytes and start no registry and no git. It is named
    // exactly, so folding a case file back into `npm test` fails here.
    expect(
      includeOf(fastConfig).filter((glob) => glob.startsWith("tests")),
      "`npm test` collects the slow suite again, which makes every edit wait on it",
    ).toEqual(["tests/real/pins.test.ts"]);
    expect(includeOf(realConfig), "the real suite collects nothing").toContain(
      "tests/real/**/*.test.ts",
    );
  });
});
