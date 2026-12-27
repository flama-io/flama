/**
 * The fixture pins, checked by the fast suite as well as by the regression suite.
 *
 * `tests/real/pins.json` pins every fixture byte for byte, and the regression
 * suite fails when one drifts. That check lives under
 * `tests/real/`, which `npm test` does not collect, so without this
 * file a drift — `prettier --write .` over the repository, say — would only be
 * caught by CI.
 *
 * So this file checks two things in the suite a developer actually runs:
 *
 * 1. Nothing drifted: every fixture the pins name hashes to its pin.
 * 2. The cause is out of reach: Prettier ignores those files, so `npm run
 *    format` cannot rewrite them and break the pins again.
 *
 * It reads files and asks Prettier; it starts no registry, runs no git and
 * touches no network, which is why `vitest.config.ts` collects it too.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { getFileInfo } from "prettier";
import { describe, expect, it } from "vitest";

import { digestOf, filesUnder } from "./fixture-digest.mjs";

const here = import.meta.dirname;
const repositoryRoot = resolve(here, "../..");
const pins = JSON.parse(readFileSync(resolve(here, "pins.json"), "utf8")) as {
  fixtureRoot: string;
  pins: Record<string, string>;
};
/** The fixtures the pins name, resolved through `pins.json` itself. */
const fixturesRoot = resolve(repositoryRoot, pins.fixtureRoot);
const prettierIgnore = resolve(repositoryRoot, ".prettierignore");

/** Every pinned fixture directory and every file in it. */
const pinnedFiles = Object.keys(pins.pins).flatMap((name) =>
  filesUnder(resolve(fixturesRoot, name)).map((file) => ({ name, file })),
);

describe("pinned regression fixtures", () => {
  it("nothing drifted from the pins", () => {
    // The same rule the regression suite states; here it runs with `npm test`,
    // so a reformat of a fixture is visible before it is pushed.
    for (const [name, pinnedDigest] of Object.entries(pins.pins)) {
      expect(digestOf(resolve(fixturesRoot, name)), `fixture ${name} drifted from the pin`).toBe(
        pinnedDigest,
      );
    }
  });

  it("are out of reach of Prettier, so a format cannot break the pins", async () => {
    expect(pinnedFiles.length, "the pins name no fixture files at all").toBeGreaterThan(0);
    for (const { name, file } of pinnedFiles) {
      // Prettier resolves its ignore files from the path it is asked about.
      const info = await getFileInfo(resolve(fixturesRoot, name, file), {
        ignorePath: prettierIgnore,
        resolveConfig: true,
      });
      expect(info.ignored, `Prettier would rewrite ${name}/${file}, which breaks the pin`).toBe(
        true,
      );
    }
  });
});
