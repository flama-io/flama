/**
 * Whether installing gives the package that Flama read.
 *
 * Every other check reads the copy that the registry publishes. The lockfile decides
 * what is installed, and it can name any address and any hash. A pull request that
 * points it somewhere else would be judged by code that nobody installs.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { CheckResult } from "../types.js";
import { unknown, type CheckContext } from "./checks.js";
import { parseLockfile, type LockfileEntry } from "./lockfile-snapshot.js";
import { parsePnpmLockfile } from "./pnpm-lockfile.js";
import { DEFAULT_REGISTRY_URL, fetchPackument, type PackumentVersion } from "./resolver.js";

/** The registry, and the mirror of it that yarn writes into lockfiles. */
const PUBLIC_HOSTS = ["registry.npmjs.org", "registry.yarnpkg.com"];

export async function runLockfileSourceCheck(
  context: CheckContext,
  fetchFrom: typeof fetchPackument = fetchPackument,
): Promise<CheckResult> {
  const { change, registryUrl = DEFAULT_REGISTRY_URL } = context;
  const { name, toVersion, workspace } = change;
  const answer = (status: "pass" | "fail", evidence: string): CheckResult => ({
    check: "lockfile-source",
    category: "lockfile-source",
    status,
    evidence,
  });
  if (workspace) return answer("pass", `${name} is part of the project`);
  if (toVersion === undefined) return answer("pass", `${name} is no longer installed`);
  if (process.env["FLAMA_OFFLINE"] !== undefined) {
    return open(`where ${name} comes from was not checked, because FLAMA_OFFLINE is set`);
  }
  const entry = lockedEntry(context);
  if (typeof entry === "string") return open(entry);

  let published: PackumentVersion | undefined;
  try {
    published = (await fetchFrom(name, { registryUrl, maxRetries: 1 })).versions[toVersion];
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return open(`what the registry publishes as ${name} could not be read: ${detail}`);
  }
  if (published === undefined) return open(`the registry has no version ${toVersion} of ${name}`);
  return installsPublished(entry, published, registryUrl)
    ? answer("pass", `the lockfile installs ${name} ${toVersion} as the registry publishes it`)
    : answer(
        "fail",
        `the lockfile does not install ${name} ${toVersion} as the registry publishes it: its hash or address is another one`,
      );
}

/** The entry of the lockfile in the working tree, or why there is none. */
function lockedEntry({ cwd, lockfile, ecosystem, change }: CheckContext): LockfileEntry | string {
  const pnpm = ecosystem === "pnpm";
  let raw: string;
  try {
    raw = readFileSync(
      join(cwd, lockfile ?? (pnpm ? "pnpm-lock.yaml" : "package-lock.json")),
      "utf8",
    );
  } catch {
    return "the lockfile could not be read";
  }
  const parsed = pnpm ? parsePnpmLockfile(raw) : parseLockfile(raw);
  if (!parsed.ok) return "the lockfile could not be read";
  return (
    parsed.snapshot.entries.get(change.lockfilePath) ?? `${change.name} is not in the lockfile`
  );
}

/** Whether npm can only end up with the bytes that the registry published. */
export function installsPublished(
  { integrity, resolved }: Pick<LockfileEntry, "integrity" | "resolved">,
  { dist }: PackumentVersion,
  registryUrl: string,
): boolean {
  const locked = (integrity ?? "").split(/\s+/).filter((hash) => hash !== "");
  const strong = locked.filter((hash) => !/^(sha1|md5)-/.test(hash));
  if (strong.length > 0) {
    // A lockfile may list several hashes, and npm is content when one of them fits.
    const known = (dist?.integrity ?? "").split(/\s+/);
    return strong.every((hash) => known.includes(hash));
  }
  // Without a hash that cannot be forged, the address decides.
  if (locked.length > 0) {
    const sha1 = `sha1-${Buffer.from(dist?.shasum ?? "", "hex").toString("base64")}`;
    if (locked.some((hash) => hash !== sha1)) return false;
  }
  return resolved === undefined || isPublishedAddress(resolved, dist?.tarball, registryUrl);
}

function isPublishedAddress(
  resolved: string,
  tarball: string | undefined,
  registryUrl: string,
): boolean {
  if (tarball === undefined || !URL.canParse(resolved) || !URL.canParse(tarball)) return false;
  const [at, published] = [new URL(resolved), new URL(tarball)];
  const known =
    at.host === published.host ||
    at.host === new URL(registryUrl).host ||
    (PUBLIC_HOSTS.includes(at.host) && PUBLIC_HOSTS.includes(published.host));
  return known && at.protocol === published.protocol && at.pathname === published.pathname;
}

const open = (reason: string): CheckResult => unknown("lockfile-source", reason, [reason]);
