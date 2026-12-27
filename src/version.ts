import { readFileSync } from "node:fs";

/** Name of the command, used as the CLI program name. */
export const COMMAND_NAME = "flama";

/** Name of the published npm package, which is what a workflow installs. */
export const PACKAGE_NAME = "@flama-io/cli";

/**
 * Reads the package version from the nearest `package.json`.
 *
 * Both `src/` (when running under Vitest) and `dist/` (the compiled CLI) sit one
 * directory below the project root, so a single relative path works for either.
 * Falls back to `"unknown"` when the file cannot be read (e.g. unusual packaging).
 */
export function readPackageVersion(): string {
  const packageJsonUrl = new URL("../package.json", import.meta.url);
  try {
    const parsed: unknown = JSON.parse(readFileSync(packageJsonUrl, "utf8"));
    if (typeof parsed === "object" && parsed !== null && "version" in parsed) {
      const { version } = parsed as { version?: unknown };
      if (typeof version === "string" && version.length > 0) {
        return version;
      }
    }
  } catch {
    // Fall through to the placeholder below.
  }
  return "unknown";
}
