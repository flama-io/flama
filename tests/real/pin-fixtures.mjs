/**
 * Writes `pins.json`: the content digest of every fixture the regression suite
 * names in `cases.json`.
 *
 * The suite pins versions *and bytes*. The versions live in `cases.json`; this
 * records, per fixture directory, the digest of its files, so a fixture whose
 * code or `package.json` changes cannot keep passing against an expectation
 * written for different bytes.
 *
 * Run it after deliberately editing a fixture:
 *
 *     npm run pin:fixtures
 *
 * The digest is not a tarball integrity hash. The loopback registry rebuilds
 * tarballs on every run, so `dist.integrity` differs run to run and cannot be
 * pinned; what is pinned here is the source those tarballs are built from.
 * Integrity is still real at runtime: `integrityOf()` hashes the bytes the
 * registry serves and the lockfile carries that hash, so a download that does
 * not match is refused.
 */

import { readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { digestOf } from "./fixture-digest.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = resolve(here, "../..");
const fixturesRoot = join(repositoryRoot, "tests", "fixtures", "real");
const cases = JSON.parse(readFileSync(join(here, "cases.json"), "utf8"));
const output = join(here, "pins.json");

const names = new Set();
for (const testCase of cases) {
  names.add(testCase.fromFixture);
  names.add(testCase.toFixture);
}

const pins = {};
for (const name of [...names].sort()) {
  const dir = join(fixturesRoot, name);
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`cases.json names fixture "${name}", but ${dir} is not a directory`);
  }
  pins[name] = digestOf(dir);
}

writeFileSync(output, `${JSON.stringify({ fixtureRoot: "tests/fixtures/real", pins }, null, 2)}\n`);
process.stdout.write(`pinned ${String(Object.keys(pins).length)} fixture directories\n`);
