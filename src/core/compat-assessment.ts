/**
 * Deciding what a package change does to *this* app.
 *
 * `package-facts.ts` says what moved between two `package.json` files,
 * and `app-usage.ts` says where the app imports the package and which exports it
 * takes. Neither of those is a verdict. This module joins them and answers the question the check
 * exists for, with the rule the whole repository is built on:
 *
 * - something the app *does* use broke → `breaking`;
 * - something broke in an export the app *provably does not* use → information;
 * - whether the app uses it could not be determined → `unknown`.
 *
 * "Provably does not use" needs the usage scan to have been complete. A scan
 * that skipped an unparseable file, or met a `require(someVariable)`, cannot
 * prove anything, so an unused-export finding degrades to `unknown` rather than
 * to a shrug.
 *
 * Pure: it takes the two results and produces findings. No file system, no
 * network, no git — so the rule above can be tested without a fixture.
 *
 * What each difference *means* lives in `compat-differences.ts` and the shared
 * finding types in `compat-findings.ts`; this module is the join: the usage
 * scan's completeness and the verdict.
 */

import { type PackageDifference, type PackageFacts, moduleFormsOf } from "./package-facts.js";
import { type UsageScan } from "./app-usage.js";
import { findingsForDifferences } from "./compat-differences.js";
import {
  type CompatFinding,
  type CompatFindingKind,
  type CompatFindingStatus,
  usageBySubpath,
  locationList,
} from "./compat-findings.js";

export type { CompatFinding, CompatFindingKind, CompatFindingStatus };

/** The outcome of assessing one package. */
export interface CompatAssessment {
  readonly findings: readonly CompatFinding[];
  /** `pass` only when every difference was placed and none of them break. */
  readonly status: "pass" | "fail" | "unknown";
  /** Lines describing the app's own use, for the report's evidence. */
  readonly usageLines: readonly string[];
}

/** What the assessment needs to know about the app itself. */
export interface AppContext {
  /** `engines.node` as the app declares it, if it declares one. */
  readonly enginesNode: string | undefined;
  /** Range the app declares for a peer name, from any dependency field. */
  readonly declaredRanges: Readonly<Record<string, string>>;
}

/**
 * Assesses one changed package against the app that uses it.
 *
 * @param options - Manifests, the app's usage scan and what the app declares about itself.
 */
export function assessCompatibility(options: {
  readonly packageName: string;
  readonly from: PackageFacts;
  readonly to: PackageFacts;
  readonly differences: readonly PackageDifference[];
  readonly scan: UsageScan;
  readonly app: AppContext;
}): CompatAssessment {
  const { packageName, from, to, differences, scan, app } = options;
  const findings: CompatFinding[] = [];
  const usage = usageBySubpath(scan.imports);
  const determined = scan.status === "determined";

  if (!determined) {
    for (const reason of scan.reasons) {
      findings.push({
        status: "unknown",
        kind: "exports",
        message: `the app's imports could not be read in full, so nothing can be proved about ${packageName}`,
        locations: [],
        reasons: [reason],
      });
    }
  }

  const [blindSpot] = scan.blindSpots ?? [];
  if (blindSpot !== undefined) {
    findings.push({
      status: "information",
      kind: "exports",
      message: `${String(scan.blindSpots?.length ?? 0)} place(s) in the app could not be followed, and no file of the project names ${packageName} there`,
      locations: [],
      reasons: [blindSpot],
    });
  }

  findings.push(...findingsForDifferences({ packageName, to, differences, scan, app, usage }));

  const breaking = findings.filter((finding) => finding.status === "breaking");
  const unknown = findings.filter((finding) => finding.status === "unknown");
  const status = breaking.length > 0 ? "fail" : unknown.length > 0 ? "unknown" : "pass";

  const usageLines: string[] = [];
  if (scan.imports.length === 0) {
    usageLines.push(
      determined
        ? `the app does not import ${packageName} in the ${String(scan.filesRead)} source file(s) read`
        : `no import of ${packageName} was found, but ${String(scan.filesRead)} source file(s) were not fully read`,
    );
  } else {
    const names = new Set<string>();
    for (const usage_ of scan.imports) {
      for (const name of usage_.named) {
        names.add(name);
      }
      if (usage_.usesWholeModule) {
        names.add("*");
      }
    }
    usageLines.push(
      `the app imports ${packageName} in ${String(scan.imports.length)} place(s)${
        names.size > 0 ? ` and takes ${[...names].sort().join(", ")}` : ""
      }: ${locationList(scan.imports)}`,
    );
  }
  usageLines.push(
    `module forms: ${from.name} ${moduleFormsOf(from).note} -> ${to.name} ${moduleFormsOf(to).note}`,
  );

  return { findings, status, usageLines };
}
