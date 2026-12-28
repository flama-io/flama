/**
 * The reasons a lockfile comparison cannot produce a trustworthy list.
 *
 * Every blocker carries the data needed to explain the problem in a sentence
 * that says what to do about it (see `describeLockfileBlocker`), because an
 * `inconclusive` result with no fix is just a dead end.
 */

/** Something that stopped the comparison from producing a trustworthy list. */
export type LockfileBlocker =
  | { readonly kind: "not-a-repository"; readonly cwd: string; readonly detail: string }
  | {
      readonly kind: "base-ref-unavailable";
      readonly ref: string;
      readonly detail: string;
      readonly shallow: boolean;
    }
  | {
      readonly kind: "lockfile-missing";
      readonly path: string;
      /** A more likely explanation and what to do, when there is one. */
      readonly hint?: string | undefined;
    }
  | { readonly kind: "lockfile-unsupported"; readonly path: string; readonly detail: string }
  | { readonly kind: "base-lockfile-missing"; readonly ref: string; readonly path: string }
  | {
      readonly kind: "manifest-without-lockfile";
      readonly manifests: readonly string[];
      readonly path: string;
    }
  | { readonly kind: "unresolved-dependency"; readonly path: string; readonly detail: string }
  | { readonly kind: "unpublishable-dependency"; readonly names: readonly string[] };

/** One blocker as a sentence that says what to do about it. */
export function describeLockfileBlocker(blocker: LockfileBlocker): string {
  switch (blocker.kind) {
    case "not-a-repository":
      return `${blocker.cwd} is not a git repository (${blocker.detail}); run this from a checkout of the pull request`;
    case "base-ref-unavailable":
      return (
        `the base ref '${blocker.ref}' is not available here (${blocker.detail})` +
        (blocker.shallow
          ? `, so fetch its history first with \`git fetch --unshallow origin ${blocker.ref}\` or \`git fetch --depth=200 origin\``
          : `; fetch it with \`git fetch origin ${blocker.ref}\``)
      );
    case "lockfile-missing":
      return (
        `there is no ${blocker.path} in the repository; run \`npm install\` and commit the lockfile ` +
        "so the dependency set can be read" +
        (blocker.hint === undefined ? "" : `. ${blocker.hint}`)
      );
    case "lockfile-unsupported":
      return `${blocker.path} cannot be read: ${blocker.detail}`;
    case "base-lockfile-missing":
      return (
        `the base ref '${blocker.ref}' has no ${blocker.path}, so the previous dependency set is unknown; ` +
        "compare against a ref that has one"
      );
    case "manifest-without-lockfile":
      return (
        `${blocker.manifests.join(", ")} changed but ${blocker.path} did not, so the manifest and the lockfile ` +
        "disagree; run `npm install` and commit the updated lockfile"
      );
    case "unresolved-dependency":
      return `${blocker.detail}, so the dependency set of ${blocker.path} is unknown; run \`pnpm install\` and commit the lockfile it writes`;
    case "unpublishable-dependency":
      return (
        `${blocker.names.join(", ")} come from a git or file source, which has no single published version to check; ` +
        "a version-range dependency is needed instead"
      );
  }
}
