/**
 * The directory arithmetic a pnpm lockfile reader and layout builder share.
 *
 * pnpm writes workspace directories as importer keys (`.` for the root,
 * `./packages/app` or `packages/app` for a workspace) and as link targets
 * relative to the importer that declared them (`link:../lib`). Both have to be
 * normalised the same way in the two halves of the reader, so the arithmetic
 * lives here rather than twice.
 */

/** The directory a link specifier points at, from the importer's own. */
export function resolveFrom(dir: string, target: string): string {
  const parts: string[] = [];
  for (const part of `${dir === "" ? "" : `${dir}/`}${target}`.split("/")) {
    if (part === "" || part === ".") {
      continue;
    }
    if (part === "..") {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts.join("/");
}

/** The last segment of a directory path. */
export function baseName(path: string): string {
  const parts = path.split("/").filter((part) => part !== "");
  return parts[parts.length - 1] ?? path;
}

/** An importer key or link target without the `./` pnpm sometimes writes. */
export function normalizeDir(dir: string): string {
  return resolveFrom("", dir);
}
