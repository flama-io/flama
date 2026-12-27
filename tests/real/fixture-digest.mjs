/**
 * The digest of a fixture directory: `sha256-<base64>` over its file names and
 * file contents, sorted, one `path\0sha256(bytes)\n` record per file.
 *
 * Shared by `pin-fixtures.mjs` (which writes `pins.json`) and the regression
 * suite (which fails when a fixture drifted from what was pinned), so the two
 * cannot disagree about what the pinned bytes are.
 */

import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { relative, sep } from "node:path";

/** Every file under `dir`, as `relative/path` with `/` separators, sorted. */
export function filesUnder(dir) {
  const found = [];
  const walk = (current) => {
    for (const entry of readdirSync(current).sort()) {
      const path = `${current}/${entry}`;
      if (statSync(path).isDirectory()) {
        walk(path);
      } else {
        found.push(relative(dir, path).split(sep).join("/"));
      }
    }
  };
  walk(dir);
  return found.sort();
}

/** The pinned digest of one fixture directory. */
export function digestOf(dir) {
  const hash = createHash("sha256");
  for (const file of filesUnder(dir)) {
    hash.update(file);
    hash.update("\0");
    hash.update(
      createHash("sha256")
        .update(readFileSync(`${dir}/${file}`))
        .digest("hex"),
    );
    hash.update("\n");
  }
  return `sha256-${hash.digest("base64")}`;
}
