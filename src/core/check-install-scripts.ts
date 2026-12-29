/**
 * Whether the new version runs a script on the machine that installs it, and the old
 * one did not run that same script.
 *
 * Such a script runs with the rights of whoever installs, before anything of the
 * package is loaded. No comparison of what the project uses says anything about it,
 * so a new or changed one always asks for a person.
 */

import type { CheckResult } from "../types.js";
import { unknown, unversionedChange, isPresenceChange, type CheckContext } from "./checks.js";
import { DEFAULT_REGISTRY_URL, fetchPackument, type PackumentVersion } from "./resolver.js";

/** What npm runs when it installs a package from the registry. */
const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall"] as const;

/** Reads what the registry publishes about both versions. Downloads no package. */
export async function runInstallScriptsCheck(
  { change, registryUrl = DEFAULT_REGISTRY_URL }: CheckContext,
  fetchFrom: typeof fetchPackument = fetchPackument,
): Promise<CheckResult> {
  const { name, fromVersion, toVersion } = change;
  const answer = (status: "pass" | "fail", evidence: string): CheckResult => ({
    check: "install-scripts",
    category: "install-scripts",
    status,
    evidence,
  });
  if (!isPresenceChange(change)) {
    const guard = unversionedChange("install-scripts", change);
    if (guard !== undefined) return guard;
  }
  if (toVersion === undefined) return answer("pass", `${name} is no longer installed`);
  if (process.env["FLAMA_OFFLINE"] !== undefined) {
    return open(`the install scripts of ${name} were not read, because FLAMA_OFFLINE is set`);
  }

  let versions: Readonly<Record<string, PackumentVersion>>;
  try {
    ({ versions } = await fetchFrom(name, { registryUrl, maxRetries: 1 }));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return open(`the install scripts of ${name} could not be read: ${detail}`);
  }
  const before = fromVersion === undefined ? undefined : versions[fromVersion];
  const after = versions[toVersion];
  if (after === undefined || (fromVersion !== undefined && before === undefined)) {
    const missing = after === undefined ? toVersion : String(fromVersion);
    return open(`the registry has no version ${missing} of ${name}, so its scripts are not known`);
  }

  const old = before?.scripts ?? {};
  const now = after.scripts ?? {};
  // The command itself is not repeated: whoever published the package wrote it.
  const added = INSTALL_SCRIPTS.filter((script) => now[script] && !old[script]);
  if (added.length > 0) {
    return answer(
      "fail",
      `${name} ${toVersion} runs a script when it is installed that was not there before: ${added.join(", ")}`,
    );
  }
  const changed = INSTALL_SCRIPTS.filter((script) => now[script] && now[script] !== old[script]);
  if (changed.length > 0) {
    return answer(
      "fail",
      `${name} ${toVersion} changed what it runs when it is installed: ${changed.join(", ")}`,
    );
  }
  return answer("pass", `${name} ${toVersion} runs no new script when it is installed`);
}

const open = (reason: string): CheckResult => unknown("install-scripts", reason, [reason]);
