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
 * read, and a package the pull request moved off the package index is reported as
 * having no version to check — neither is quietly left out. What a lockfile held
 * before and holds after, however unusual it is, is not this step's business.
 */
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  describeLockfileBlocker,
  type LockfileBlocker,
  type OffIndexSource,
} from "./lockfile-blockers.js";
import { baseRefBlocker, gitChangedFiles, gitRepoRoot, gitShowFile } from "./git.js";
import type {
  ChangedPackagesOptions,
  ChangedPackagesResult,
  PackageChange,
} from "./lockfile-diff.js";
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
 * The comparison needs something of the project's own to start from: the entries
 * are told apart by what depends on what, so a lockfile holding neither a root
 * project nor a workspace member is reported rather than guessed at.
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
        detail:
          "it holds no package of its own — neither a root project nor a workspace member — " +
          "so nothing can be said about what depends on what",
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
  const blockers = await blockersFor(changes, {
    root,
    baseRef: options.baseRef,
    lockfile,
  });
  if (blockers.length > 0) return inconclusive(blockers);

  return {
    outcome: "compared",
    lockfileVersion: head.value.facts.lockVersion,
    changes: changes.map(toPackageChange),
  };
}

/**
 * The reasons this comparison cannot answer, beyond the files it did read.
 *
 * Only what the pull request changed is reported here. A lockfile holds every
 * package the project could install, most of which the pull request did not touch,
 * and refusing a file over what it held anyway would make the answer `inconclusive`
 * for any project that ever had a git dependency in it. npm reports what changed
 * for the same reason, and an off-index package a pull request did change is
 * reported the same way.
 *
 * A dependency that is not on the package index has no published version for Flama
 * to check, so the comparison is inconclusive for the whole file; the reason type
 * is a list of changes *or* a list of blockers, and a blocker leaves no room for
 * the PyPI packages that changed beside it. What they are is in the lockfile, and
 * `uv lock --upgrade` shows them; a reader is told the source, not the list.
 *
 * A manifest that changed while its lockfile did not is a state where the two
 * cannot both be true.
 */
async function blockersFor(
  changes: readonly UvLockChange[],
  where: { readonly root: string; readonly baseRef: string; readonly lockfile: string },
): Promise<LockfileBlocker[]> {
  const blockers: LockfileBlocker[] = [];
  const offIndex = changes.filter((change) => !change.published);
  if (offIndex.length > 0) {
    const sources: Record<string, OffIndexSource> = {};
    for (const change of offIndex) {
      // The commit is named ahead of the branch or tag it was asked for: it is the
      // one thing that says what this instance is.
      const pin = change.source.commit ?? change.source.ref;
      sources[change.name] = {
        kind: change.source.kind,
        ...(change.source.url === undefined ? {} : { url: change.source.url }),
        ...(pin === undefined ? {} : { ref: pin }),
      };
    }
    blockers.push({
      kind: "unpublishable-dependency",
      names: offIndex.map((change) => change.name),
      sources,
    });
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
 * file, in a temporary directory, read and thrown away. It is written under the
 * name the helper reads, `uv.lock`: a lockfile deeper in the repository would need
 * that folder made first, and nothing about the comparison depends on where it
 * sat — the relative path is for the sentences, not for the file.
 */
async function readBaseLockfile(text: string, lockfile: string): Promise<ReadResult> {
  const directory = await mkdtemp(join(tmpdir(), "flama-uv-"));
  try {
    const path = join(directory, UV_LOCKFILE);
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

/** A change as the shared result type holds it. */
function toPackageChange(change: UvLockChange): PackageChange {
  return {
    name: change.name,
    kind: change.kind,
    role: change.role,
    ...(change.developmentOnly ? { developmentOnly: true } : {}),
    scope: change.scope,
    // The project's own packages never reach here: `diffUvLocks` leaves them out,
    // as npm leaves out its workspace links.
    workspace: false,
    fromVersion: change.fromVersion,
    toVersion: change.toVersion,
    // npm keys an instance by its `packages` path. A uv entry has no path, so it
    // is keyed by what the lockfile says it is: the name, the version and the
    // source it came from, which is what tells two instances of one name apart.
    lockfilePath: instanceOf(change),
    alias: undefined,
    integrityChanged: change.integrityChanged,
  };
}

/** The instance a change is about, as one phrase. */
function instanceOf(change: UvLockChange): string {
  const version = change.toVersion ?? change.fromVersion ?? "unknown";
  const where = change.source.url === undefined ? "" : ` ${change.source.url}`;
  return `${change.name}@${version} (${change.source.kind}${where})`;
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

/** Wraps blockers into an `inconclusive` result with a readable message. */
function inconclusive(blockers: readonly LockfileBlocker[]): ChangedPackagesResult {
  return {
    outcome: "inconclusive",
    blockers,
    message: `Cannot detect changed packages: ${blockers.map(describeLockfileBlocker).join("; ")}.`,
  };
}
