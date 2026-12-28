/**
 * What a package name may look like.
 *
 * A name is not just a label: it is pasted into a registry URL
 * (`<registry>/<name>`) and into a filesystem path (`node_modules/<name>`).
 * A name that is not a name does damage in both places — `../..` walks out of
 * the directory it was handed, a `?` or a `#` changes which resource is
 * requested, whitespace or a newline in a name reaches the log line printed
 * after it. The lockfile diff is where these names come from, and it is pull
 * request content, so the shape is checked here, before a URL is built or a
 * path is walked, rather than trusted from the manifest.
 */

import { InvalidPackageNameError } from "./resolver-errors.js";

/** npm refuses names longer than this. */
const MAX_NAME_LENGTH = 214;

/**
 * The shapes npm's own name validator accepts: a bare name, or a name under an
 * `@scope/`. Lowercase letters, digits and `-._~`, and no `.`/`_` in front of
 * anything. The first character of each part is deliberately narrow, which is
 * what refuses `../evil`, `..`, `.hidden` and `_private` without a special case;
 * the two patterns are kept apart so an unscoped name can never carry a `/`.
 */
const NAME_PATTERN = /^[a-z0-9-~][a-z0-9-._~]*$/;
const SCOPED_NAME_PATTERN = /^@[a-z0-9-~][a-z0-9-._~]*\/[a-z0-9-~][a-z0-9-._~]*$/;

/**
 * Why `name` is not a package name, or `undefined` when it is one.
 *
 * The reason is written for a report, so it names the value and says what is
 * wrong with it rather than only that it failed.
 */
export function invalidPackageNameReason(name: string): string | undefined {
  if (name.length === 0) {
    return "the package name is empty";
  }
  if (name.length > MAX_NAME_LENGTH) {
    return `the package name is ${String(name.length)} characters, over the ${String(MAX_NAME_LENGTH)} npm allows`;
  }
  if (!(NAME_PATTERN.test(name) || SCOPED_NAME_PATTERN.test(name))) {
    return "the package name is not in the form npm publishes packages under";
  }
  return undefined;
}

/**
 * Refuses a name that is not a package name.
 *
 * Called at the edge, before the name reaches a URL or a path, because the
 * names come from the lockfile diff — pull request content — and a name that is
 * not a name is either a broken request or a directory that was never ours to
 * walk. Refusing is the only safe answer: sanitising one would be inventing a
 * different package name.
 *
 * @throws {InvalidPackageNameError} When the name is not one npm publishes under.
 */
export function assertPackageName(name: string): void {
  const reason = invalidPackageNameReason(name);
  if (reason !== undefined) {
    throw new InvalidPackageNameError(name, reason);
  }
}

/** Whether `name` is a package name this tool may put in a request or a path. */
export function isValidPackageName(name: string): boolean {
  return invalidPackageNameReason(name) === undefined;
}
