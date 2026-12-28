/**
 * What a pull request changed in a Python project's dependencies.
 *
 * This is the part that touches the world: it asks git for `uv.lock` at the base
 * ref, asks the Python helper to read both versions of the file
 * (`uv-lock-facts.ts`), and hands the two snapshots to the comparison
 * (`uv-lock-diff.ts`).
 *
 * Every way it can fail becomes an `inconclusive` result with a reason and a fix,
 * for the same reason the npm comparison works that way: an empty list of changes
 * is what a caller reads as "nothing to check", and Flama never says that unless
 * it read both files. A lockfile this cannot read is reported as one it cannot
 * read, and a package that came from a git, path or workspace source is reported
 * as having no version on PyPI to check — neither is quietly left out.
 */
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { describeLockfileBlocker, type LockfileBlocker } from "./lockfile-blockers.js";
import { baseRefBlocker, gitChangedFiles, gitRepoRoot, gitShowFile } from "./git.js";
import type {
  ChangedPackagesOptions,
  ChangedPackagesResult,
  PackageChange,
} from "./lockfile-diff.js";
import type { DependencyRole, DependencyScope } from "./lockfile-snapshot.js";
import { readUvLock, type UvLockFacts } from "./uv-lock-facts.js";
import { diffUvLocks, type UvLockChange } from "./uv-lock-diff.js";
import { toSnapshot, type UvLockSnapshot } from "./uv-lock-snapshot.js";

/** The lockfile of a uv project. */
export const UV_LOCKFILE = "uv.lock";

/** The manifest that decides what a uv project depends on. */
export const PYTHON_MANIFEST = "pyproject.toml";

/** What a caller has to say to compare a uv lockfile: the same as npm's. */
export type UvLockOptions = ChangedPackagesOptions;

/** One lockfile that was read, and the entries that came out of it. */
interface Read {
  readonly facts: UvLockFacts;
  readonly snapshot: UvLockSnapshot;
}

type ReadResult =
  | { readonly ok: true; readonly value: Read }
  | { readonly ok: false; readonly blocker: LockfileBlocker };

/**
 * Compares `uv.lock` at the base ref with the one in the working tree.
 *
 * The comparison needs a project: the lockfile's entries are told apart by what
 * the project depends on, so a lockfile holding no project package is reported
 * rather than guessed at.
 */
export async function detectUvLockChanges(options: UvLockOptions): Promise<ChangedPackagesResult> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const lockfile = options.lockfile ?? UV_LOCKFILE;

  const repository = await gitRepoRoot(cwd);
  if (!repository.ok) {
    return inconclusive([{ kind: "not-a-repository", cwd, detail: repository.detail }]);
  }
  const root = repository.value;

  const refBlocker = await baseRefBlocker(options.baseRef, root);
  if (refBlocker !== undefined) {
    return inconclusive([refBlocker]);
  }

  const headPath = join(root, lockfile);
  if (!existsSync(headPath)) {
    return inconclusive([{ kind: "lockfile-missing", path: lockfile, install: "uv lock" }]);
  }
  const head = await readWorkingTreeLockfile(headPath, lockfile);
  if (!head.ok) return inconclusive([head.blocker]);
  if (head.value.snapshot.roots.length === 0) {
    return inconclusive([
      {
        kind: "lockfile-unsupported",
        path: lockfile,
        detail: "it holds no project package, so nothing can be said about what depends on what",
      },
    ]);
  }

  const baseText = await gitShowFile(lockfile, options.baseRef, root);
  if (!baseText.ok) {
    return inconclusive([{ kind: "base-lockfile-missing", ref: options.baseRef, path: lockfile }]);
  }
  const base = await readBaseLockfile(baseText.value, lockfile);
  if (!base.ok) return inconclusive([base.blocker]);

  const changes = diffUvLocks(base.value.snapshot, head.value.snapshot);
  const blockers = await blockersFor(changes, head.value, {
    root,
    baseRef: options.baseRef,
    lockfile,
  });
  if (blockers.length > 0) return inconclusive(blockers);

  return {
    outcome: "compared",
    lockfileVersion: head.value.facts.lockVersion,
    // `blockersFor` has answered `inconclusive` for a change with no reach, so
    // every change reaching here says what the project wants it for.
    changes: changes.filter(isReached).map(toPackageChange),
  };
}

/**
 * The reasons this comparison cannot answer, beyond the files it did read.
 *
 * A package the lockfile holds but nothing in it depends on means the project and
 * its lockfile disagree; a dependency that is not on PyPI has no published version
 * for Flama to check; a manifest that changed while its lockfile did not is a
 * state where the two cannot both be true.
 */
async function blockersFor(
  changes: readonly UvLockChange[],
  head: Read,
  where: { readonly root: string; readonly baseRef: string; readonly lockfile: string },
): Promise<LockfileBlocker[]> {
  const blockers: LockfileBlocker[] = [];
  const unreached = changes
    .filter((change) => change.role === undefined)
    .map((change) => change.name);
  if (unreached.length > 0) {
    blockers.push({
      kind: "lockfile-unsupported",
      path: where.lockfile,
      detail:
        `it holds ${list(unreached)}, which nothing in the file depends on; ` +
        "the project and its lockfile disagree, so run `uv lock` and commit the result",
    });
  }
  const offIndex = [...head.snapshot.entries.values()]
    .filter((entry) => !entry.published && !entry.project)
    .map((entry) => entry.name);
  if (offIndex.length > 0) {
    blockers.push({ kind: "unpublishable-dependency", names: offIndex });
  }
  if (changes.length === 0) {
    const manifests = await changedManifests(where.baseRef, where.root);
    if (manifests !== undefined && manifests.length > 0) {
      blockers.push({
        kind: "manifest-without-lockfile",
        manifests,
        path: where.lockfile,
        install: "uv lock",
      });
    }
  }
  return blockers;
}

/** Reads the lockfile in the working tree, where the helper can open it directly. */
async function readWorkingTreeLockfile(path: string, lockfile: string): Promise<ReadResult> {
  return readLockfile(lockfile, path);
}

/**
 * Reads the base lockfile.
 *
 * Git hands it over as text, and the helper reads files rather than standard
 * input, so it is written to a folder of its own first — a copy of a committed
 * file, in a temporary directory, read and thrown away.
 */
async function readBaseLockfile(text: string, lockfile: string): Promise<ReadResult> {
  const directory = await mkdtemp(join(tmpdir(), "flama-uv-"));
  try {
    const path = join(directory, lockfile);
    await writeFile(path, text, "utf8");
    return await readLockfile(lockfile, path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Asks the helper for one lockfile, and turns its answer into entries. */
async function readLockfile(lockfile: string, path: string): Promise<ReadResult> {
  const answer = await readUvLock(path);
  if (!answer.ok) {
    return {
      ok: false,
      blocker: { kind: "lockfile-unsupported", path: lockfile, detail: answer.reason },
    };
  }
  return { ok: true, value: { facts: answer.facts, snapshot: toSnapshot(answer.facts) } };
}

/** A change whose lockfile says what the project wants it for. */
type ReachedChange = UvLockChange & {
  readonly role: DependencyRole;
  readonly scope: DependencyScope;
};

function isReached(change: UvLockChange): change is ReachedChange {
  return change.role !== undefined && change.scope !== undefined;
}

function toPackageChange(change: ReachedChange): PackageChange {
  return {
    name: change.name,
    kind: change.kind,
    role: change.role,
    scope: change.scope,
    workspace: change.workspace,
    fromVersion: change.fromVersion,
    toVersion: change.toVersion,
    // npm keys an instance by its `packages` path. A uv entry has no path, so it
    // is keyed by the identity the lockfile gives it, markers included.
    lockfilePath: change.identity,
    alias: undefined,
    integrityChanged: change.integrityChanged,
  };
}

/**
 * Manifests that differ between the base ref and the working tree, or `undefined`
 * when git could not answer — which is not the same as none.
 */
async function changedManifests(ref: string, root: string): Promise<readonly string[] | undefined> {
  const changed = await gitChangedFiles(ref, root);
  if (!changed.ok) return undefined;
  return changed.value.filter((file) => /(?:^|\/)pyproject\.toml$/u.test(file));
}

/** Names as one phrase: `a`, `a and b`, `a, b and c`. */
function list(names: readonly string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** Wraps blockers into an `inconclusive` result with a readable message. */
function inconclusive(blockers: readonly LockfileBlocker[]): ChangedPackagesResult {
  return {
    outcome: "inconclusive",
    blockers,
    message: `Cannot detect changed packages: ${blockers.map(describeLockfileBlocker).join("; ")}.`,
  };
}
