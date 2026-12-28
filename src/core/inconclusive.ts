/**
 * Wording for {@link InconclusiveVerdict.reasons}.
 *
 * Kept in one place because two consumers must agree: the analyzer builds the
 * verdict's one-line `message`, and the reporter prints each reason as a
 * bullet. Reasons are plain text here; presentation (color, bullets) belongs
 * to the reporter.
 */

import { formatBytes } from "./format-size.js";
import type { ComparisonSide, InconclusiveReason } from "../types.js";

/** Human name for a comparison side. */
function sideLabel(side: ComparisonSide): string {
  return side === "installed" ? "installed version" : "candidate version";
}

/**
 * What a size cap was hit on: the registry's record of the package, or the
 * archive that follows it. A reason read from an older cache carries neither,
 * so it falls back to the download as a whole.
 */
function sizeCapSubject(
  reason: Extract<InconclusiveReason, { kind: "download-size-cap" }>,
): string {
  return reason.part === "record"
    ? `the registry record of ${reason.packageName}`
    : reason.part === "archive"
      ? `the archive of ${reason.packageName}`
      : reason.packageName;
}

/**
 * One reason as a sentence, suitable for a terminal or a JSON consumer.
 *
 * Every sentence says what was *not* checked, never that the upgrade is fine.
 */
export function describeInconclusiveReason(reason: InconclusiveReason): string {
  switch (reason.kind) {
    case "same-version":
      return `both sides are version ${reason.version}, so there is nothing to compare`;
    case "version-mismatch":
      return `the ${sideLabel(reason.side)} on disk is ${reason.actual}, not the ${reason.expected} that was asked for`;
    case "empty-surface":
      return `the ${sideLabel(reason.side)} exposes no exports at all, so nothing could be compared`;
    case "breaking-release":
      return `${reason.from} -> ${reason.to} is a breaking release by its version number, and only names, parameters and methods could be compared, not types or return values`;
    case "skipped-export":
      return `${reason.name} is not extracted (${reason.skipped}), so a change to it would go unnoticed`;
    case "unreadable-type":
      return `${reason.name} could not be read as a type and would compare equal to anything`;
    case "registry-auth":
      return `registry ${reason.registry} refused the request (401/403), so this package is private or token-gated and its API could not be inspected`;
    case "registry-unreachable":
      return `registry could not be reached: ${reason.detail}`;
    case "download-size-cap":
      // Which half grew is the useful part: a record of a few MB and an archive
      // of tens of MB are different problems, and the cap is shown in MB so a
      // reader can tell whether a real package would fit.
      return `${sizeCapSubject(reason)} did not arrive within the ${formatBytes(reason.maxBytes)} download cap, so it was stopped and its API was not compared`;
    case "download-deadline":
      return `${reason.packageName} did not arrive within its ${String(reason.limitMs)} ms budget, so the download was stopped and its API was not compared`;
    case "invalid-package-name":
      return `${reason.packageName} is not a package name (${reason.reason}), so it was refused before any request was made and was not compared`;
    default:
      // Unreachable for reasons produced here; a reason read from an older
      // cache still has to render something.
      return "the API could not be compared";
  }
}

/**
 * The one-line summary carried by an inconclusive verdict.
 *
 * Names the package and versions so the line is useful on its own in logs and
 * in JSON output, then lists why the run proved nothing.
 */
export function buildInconclusiveMessage(
  packageName: string,
  currentVersion: string,
  candidateVersion: string,
  reasons: readonly InconclusiveReason[],
): string {
  const header = `${packageName} ${currentVersion} -> ${candidateVersion}`;
  if (reasons.length === 0) {
    return `Cannot verify ${header}: the API could not be compared.`;
  }
  return `Cannot verify ${header}: ${reasons.map(describeInconclusiveReason).join("; ")}.`;
}
