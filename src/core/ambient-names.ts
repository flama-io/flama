/**
 * How a declaration is named once it lands in an API surface.
 *
 * An ambient declaration is not an export of the file it is written in: it
 * belongs either to a module named by its `declare module "..."` block or to no
 * module at all. A flat surface has to keep that apart, because
 * `declare module "node:fs"` inside `@types/node` says something about `fs` and
 * nothing about the package, and because `Buffer` is named by the app without
 * ever being imported.
 *
 * This is a leaf module on purpose: the surface reader, the type-only package
 * facts and the callers that ask "does this specifier belong to that package"
 * all need the same spelling, and none of them should have to import the others
 * to get it.
 */

/** Prefix of a surface export that declares a global rather than a module member. */
export const GLOBAL_EXPORT_PREFIX = "global::";

/** Separator between the module a declaration lives in and the name inside it. */
export const AMBIENT_EXPORT_SEPARATOR = "::";

/** Name of a global declaration as it appears in a surface. */
export function globalExportName(name: string): string {
  return `${GLOBAL_EXPORT_PREFIX}${name}`;
}

/** Name of a member of an ambient module, as it appears in a surface. */
export function ambientExportName(moduleName: string, name: string): string {
  return `${moduleName}${AMBIENT_EXPORT_SEPARATOR}${name}`;
}
