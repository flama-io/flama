/**
 * The reasons a lockfile comparison cannot produce a trustworthy list.
 *
 * Every blocker carries the data needed to explain the problem in a sentence
 * that says what to do about it (see `describeLockfileBlocker`), because an
 * `inconclusive` result with no fix is just a dead end.
 */

/** Where a package comes from, when the ecosystem read it out of its lockfile. */
export interface OffIndexSource {
  /** What kind of source it is, in the ecosystem's own words: `git`, `directory`. */
  readonly kind: string;
  /** Where it lives, when the lockfile says. */
  readonly url?: string;
  /** A revision, tag or commit, for a source that moves. */
  readonly ref?: string;
}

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
      /** The command that writes the lockfile, when the ecosystem knows one. */
      readonly install?: string;
      /** A more likely explanation and what to do, when there is one. */
      readonly hint?: string | undefined;
    }
  | { readonly kind: "lockfile-unsupported"; readonly path: string; readonly detail: string }
  | { readonly kind: "base-lockfile-missing"; readonly ref: string; readonly path: string }
  | {
      readonly kind: "manifest-without-lockfile";
      readonly manifests: readonly string[];
      readonly path: string;
      readonly install?: string;
    }
  | { readonly kind: "unresolved-dependency"; readonly path: string; readonly detail: string }
  | {
      readonly kind: "unpublishable-dependency";
      readonly names: readonly string[];
      /**
       * Where each name comes from, when the ecosystem read the source out of its
       * own lockfile. npm sees a `resolved` URL and leaves this out, so the
       * sentence stays the general one.
       */
      readonly sources?: Readonly<Record<string, OffIndexSource>>;
    };

/** The command that writes the lockfile a manifest is waiting for. */
const INSTALL = "npm install";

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
        `there is no ${blocker.path} in the repository; run \`${blocker.install ?? INSTALL}\` ` +
        "and commit the lockfile so the dependency set can be read" +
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
        `disagree; run \`${blocker.install ?? INSTALL}\` and commit the updated lockfile`
      );
    case "unresolved-dependency":
      return `${blocker.detail}, so the dependency set of ${blocker.path} is unknown; run \`pnpm install\` and commit the lockfile it writes`;
    case "unpublishable-dependency": {
      const sources = blocker.sources;
      if (sources === undefined) {
        return (
          `${blocker.names.join(", ")} come from a git, path or workspace source, which has no ` +
          "single published version to check; a version range against a package index is needed instead"
        );
      }
      const each = blocker.names.map((name) => {
        const source = sources[name];
        return source === undefined
          ? `${name} comes from a source Flama cannot read`
          : `${name} comes from ${describeSource(source)}`;
      });
      return (
        `${each.join("; ")}, and a package that is not on the index has no single published ` +
        "version to check; a version range against a package index is needed instead"
      );
    }
  }
}

/** Where a package lives, as the end of a sentence. */
function describeSource(source: OffIndexSource): string {
  const where = source.url === undefined || source.url === "" ? "" : ` at ${source.url}`;
  const ref = source.ref === undefined ? "" : `@${source.ref}`;
  switch (source.kind) {
    case "git":
      return `git${where}${ref}`;
    case "url":
      return `a URL${where}`;
    case "directory":
    case "path":
      return `a path${where}`;
    case "editable":
    case "virtual":
      return `the repository's own code${where}`;
    default:
      return `a ${source.kind} source${where}${ref}`;
  }
}
