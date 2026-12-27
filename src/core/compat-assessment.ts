/**
 * Deciding what a package change does to *this* app.
 *
 * `package-facts.ts` says what moved between two `package.json` files,
 * `app-usage.ts` says where the app imports the package and which exports it
 * takes, and `usage-typecheck.ts` says what the compiler makes of it. None of
 * those is a verdict. This module joins them and answers the question the check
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
 * Pure: it takes the three results and produces findings. No file system, no
 * network, no git — so the rule above can be tested without a fixture.
 *
 * What each difference *means* lives in `compat-differences.ts` and the shared
 * finding types in `compat-findings.ts`; this module is the join: the usage
 * scan's completeness, the compiler's new errors and the verdict.
 */

import { type PackageDifference, type PackageFacts, moduleFormsOf } from "./package-facts.js";
import { type UsageScan } from "./app-usage.js";
import { type TypecheckDiagnostic, type UsageTypecheck } from "./usage-typecheck.js";
import { findingsForDifferences } from "./compat-differences.js";
import {
  type CompatFinding,
  type CompatFindingKind,
  type CompatFindingStatus,
  type UsageOfSubpath,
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

const MISSING_EXPORT = /no exported member(?: named)? '(?<member>[^']+)'/;
const CANNOT_FIND_MODULE = /Cannot find module '(?<specifier>[^']+)'/;

/**
 * Places one new compiler error against the app's own imports.
 *
 * `wholeAppSeesNoNewError` is the compile check's verdict over the app's real
 * project: when that run compiled the whole app with the new
 * version and reported no new error, a break this isolated typecheck reports is
 * not what the upgrade did to the app, so it is shown as information instead.
 * A removed or incompatible runtime export keeps its current meaning either way.
 *
 * @returns `breaking` when the app uses what the compiler cannot resolve,
 *   `information` when it provably does not, and `unknown` when the message
 *   names nothing this module can match against the usage scan.
 */
function classifyDiagnostic(
  diagnostic: TypecheckDiagnostic,
  packageName: string,
  usage: Map<string, UsageOfSubpath>,
  scanDetermined: boolean,
  wholeAppSeesNoNewError: boolean,
): CompatFindingStatus {
  const message = diagnostic.message;
  const member = MISSING_EXPORT.exec(message)?.groups?.["member"];
  if (member !== undefined) {
    const taken = [...usage.values()];
    const reached = taken.some(
      (entry) => entry.named.has(member) || entry.usesWholeModule || entry.usesDefault,
    );
    if (reached) {
      return wholeAppSeesNoNewError ? "information" : "breaking";
    }
    // The app names its imports exhaustively and does not take this one.
    return scanDetermined ? "information" : "unknown";
  }
  const specifier = CANNOT_FIND_MODULE.exec(message)?.groups?.["specifier"];
  if (specifier !== undefined) {
    if (specifier === packageName || specifier.startsWith(`${packageName}/`)) {
      return wholeAppSeesNoNewError ? "information" : "breaking";
    }
  }
  return "unknown";
}

/**
 * Assesses one changed package against the app that uses it.
 *
 * @param options - Manifests, the app's usage scan, the typecheck result and
 *   what the app declares about itself.
 */
export function assessCompatibility(options: {
  readonly packageName: string;
  readonly from: PackageFacts;
  readonly to: PackageFacts;
  readonly differences: readonly PackageDifference[];
  readonly scan: UsageScan;
  readonly typecheck: UsageTypecheck;
  readonly app: AppContext;
  /**
   * True when the whole-app compile comparison ran and found no new error.
   *
   * Only then may a compiler error this harness reports be shown as information
   * rather than as a break; anything else leaves the classification untouched.
   */
  readonly wholeAppSeesNoNewError?: boolean;
}): CompatAssessment {
  const { packageName, from, to, differences, scan, typecheck, app } = options;
  const compileClean = options.wholeAppSeesNoNewError === true;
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

  if (typecheck.status === "inconclusive") {
    for (const reason of typecheck.reasons) {
      findings.push({
        status: "unknown",
        kind: "typecheck",
        message: `the app could not be typechecked against both versions of ${packageName}`,
        locations: [],
        reasons: [reason],
      });
    }
  } else if (typecheck.status === "compared") {
    for (const diagnostic of typecheck.newErrors) {
      const status = classifyDiagnostic(diagnostic, packageName, usage, determined, compileClean);
      const wouldBreak =
        classifyDiagnostic(diagnostic, packageName, usage, determined, false) === "breaking";
      const demoted = wouldBreak && status === "information";
      const where = `${diagnostic.file}${diagnostic.line === undefined ? "" : `:${String(diagnostic.line)}`}`;
      const message =
        status === "breaking"
          ? `typechecking against ${to.version ?? "the new version"} reports a new error: ${where}: TS${diagnostic.code} ${diagnostic.message}`
          : demoted
            ? `typechecking against ${to.version ?? "the new version"} cannot resolve something the app imports, but the app's own project compiles clean: ${where}: TS${diagnostic.code} ${diagnostic.message}`
            : status === "unknown"
              ? `typechecking against ${to.version ?? "the new version"} reports TS${diagnostic.code} at ${where} for an export the app's imports do not name`
              : `typechecking against ${to.version ?? "the new version"} reports TS${diagnostic.code} in an export the app does not import: ${where}: ${diagnostic.message}`;
      findings.push({
        status,
        kind: "typecheck",
        message,
        locations: usage.get(".")?.locations ?? [],
        reasons:
          status === "unknown"
            ? [
                `the compiler reported TS${diagnostic.code} at ${where} and the message does not name an export the app imports, so Flama cannot say which of ${packageName}'s exports it concerns`,
              ]
            : demoted
              ? [
                  `compiling the app's own project with the new version reports no new error, so the error this isolated typecheck produced is not called a break here`,
                ]
              : [],
      });
    }
    if (typecheck.newErrors.length === 0) {
      findings.push({
        status: "information",
        kind: "typecheck",
        message: `the app typechecks with ${to.version ?? "the new version"} installed${
          typecheck.totals.base > 0
            ? ` (${String(typecheck.totals.base)} pre-existing error(s) in both runs, not counted)`
            : ""
        }`,
        locations: [],
        reasons: [],
      });
    }
  }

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
  if (typecheck.status === "not-applicable" && scan.imports.length > 0) {
    usageLines.push("the app has no TypeScript program, so no typecheck was run");
  }

  return { findings, status, usageLines };
}
