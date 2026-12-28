/**
 * Reading a `pnpm-lock.yaml` into the same shape an npm lockfile becomes.
 *
 * This is the composed entry point: `pnpm-lockfile-document.ts` reads pnpm's
 * document into a graph, and `pnpm-lockfile-layout.ts` walks that graph into the
 * `node_modules`-shaped snapshot every caller of `detectChangedPackages`
 * already handles. Nothing outside this module needs to know which of the two it
 * is talking to.
 *
 * A lockfile of a version this does not read is `unsupported-version`, one that
 * cannot be read at all is `malformed`, and one that records a dependency no
 * entry of the file satisfies is `unresolved-dependency` — never an empty
 * snapshot, which would diff as "nothing changed", nor one with a dependency
 * quietly missing from it.
 */

import type { LockfileSnapshot } from "./lockfile-snapshot.js";
import type { PnpmLockfileVersion } from "./pnpm-lockfile-document.js";
import { readDocument } from "./pnpm-lockfile-document.js";
import { walk } from "./pnpm-lockfile-layout.js";

export type {
  Edge,
  Graph,
  Importer,
  Package,
  PnpmDocument,
  PnpmLockfileVersion,
  PnpmParseFailure,
} from "./pnpm-lockfile-document.js";

/** {@link parsePnpmLockfile} result. */
export type PnpmParseResult =
  | {
      readonly ok: true;
      readonly snapshot: LockfileSnapshot;
      readonly lockfileVersion: PnpmLockfileVersion;
    }
  | { readonly ok: false; readonly kind: "unsupported-version"; readonly lockfileVersion: number }
  | { readonly ok: false; readonly kind: "malformed"; readonly detail: string }
  | {
      readonly ok: false;
      readonly kind: "unresolved-dependency";
      readonly name: string;
      readonly value: string;
      readonly detail: string;
    };

/** Reads a `pnpm-lock.yaml` document. Never throws. */
export function parsePnpmLockfile(raw: string): PnpmParseResult {
  const document = readDocument(raw);
  if (!document.ok) {
    return document;
  }
  return {
    ok: true,
    lockfileVersion: document.lockfileVersion,
    snapshot: walk(document.lockfileVersion, document.graph),
  };
}
