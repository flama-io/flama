/**
 * Turning manifest differences into findings about the app.
 *
 * `package-facts.ts` names what moved between two `package.json` files; this
 * module decides what each of those movements *does* to an app that imports the
 * package, following the rule the repository is built on: something the app uses
 * that broke is `breaking`, something that broke where the app provably uses
 * nothing is `information`, and anything that could not be determined is
 * `unknown`.
 *
 * Kept apart from the rest of the assessment because each difference kind asks
 * a different question of the usage scan — which module form loads it, which
 * subpath, which engines range, which peer range — and none of those questions
 * involves the compiler or the verdict.
 *
 * Pure: manifests and a usage scan in, findings out. No file system, no network.
 */

import { type PackageDifference, type PackageFacts } from "./package-facts.js";
import { type UsageScan } from "./app-usage.js";
import { rangesOverlap, satisfies } from "./semver-range.js";
import { type AppContext } from "./compat-assessment.js";
import { type CompatFinding, type UsageOfSubpath, locationList } from "./compat-findings.js";

/** Matches one `exports` subpath pattern (`./lib/*.js`) against a subpath. */
function subpathMatchesPattern(pattern: string, subpath: string): boolean {
  const parts = pattern.split("*");
  if (parts.length === 1) {
    return pattern === subpath;
  }
  let rest = subpath;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index] ?? "";
    if (index === 0) {
      if (!rest.startsWith(part)) {
        return false;
      }
      rest = rest.slice(part.length);
      continue;
    }
    if (index === parts.length - 1) {
      return rest.endsWith(part);
    }
    const at = rest.indexOf(part);
    if (at < 0) {
      return false;
    }
    rest = rest.slice(at + part.length);
  }
  return false;
}

/** True when the new manifest still resolves the subpath the app imports. */
function subpathIsResolvable(facts: PackageFacts, subpath: string): boolean {
  if (!facts.hasExports) {
    // Without an `exports` map every subpath is reachable through the file
    // system, so nothing here proves a specifier missing.
    return true;
  }
  const root = facts.exports.find((entry) => entry.subpath === ".");
  if (subpath === ".") {
    return root !== undefined;
  }
  return facts.exports.some(
    (entry) =>
      entry.subpath === subpath ||
      (entry.wildcard && subpathMatchesPattern(entry.subpath, subpath)),
  );
}

/** Findings for the module form the package is loaded as. */
function moduleFormFindings(
  difference: PackageDifference & { readonly kind: "module-form" },
  packageName: string,
  scan: UsageScan,
  determined: boolean,
): readonly CompatFinding[] {
  if (difference.change === "added") {
    return [
      {
        status: "information",
        kind: "module-form",
        message: `${packageName} gained ${difference.form.toUpperCase()} support`,
        locations: [],
        reasons: [],
      },
    ];
  }
  const importers = scan.imports.filter((usage) => usage.importerForm === difference.form);
  if (importers.length > 0) {
    return [
      {
        status: "breaking",
        kind: "module-form",
        message: `${packageName} dropped ${difference.form.toUpperCase()} support and the app loads it as ${difference.form.toUpperCase()} in ${String(importers.length)} place(s): ${locationList(importers)}`,
        locations: importers,
        reasons: [],
      },
    ];
  }
  if (!determined) {
    return [
      {
        status: "unknown",
        kind: "module-form",
        message: `${packageName} dropped ${difference.form.toUpperCase()} support; the app's imports could not be read in full`,
        locations: [],
        reasons: scan.reasons,
      },
    ];
  }
  return [
    {
      status: "information",
      kind: "module-form",
      message: `${packageName} dropped ${difference.form.toUpperCase()} support; the app does not load it as ${difference.form.toUpperCase()} anywhere`,
      locations: [],
      reasons: [],
    },
  ];
}

/** Findings for one `exports` subpath that moved. */
function subpathFindings(
  difference: PackageDifference & { readonly kind: "exports-subpath" },
  packageName: string,
  scan: UsageScan,
): readonly CompatFinding[] {
  if (difference.subpath.includes("*")) {
    return [
      {
        status: "unknown",
        kind: "exports",
        message: `the ${difference.change} exports pattern ${difference.subpath} could not be compared against the app's subpath imports`,
        locations: [],
        reasons: [
          `a wildcard exports pattern covers subpaths Flama cannot enumerate without resolving every file, so ${packageName}'s new subpath coverage is unknown`,
        ],
      },
    ];
  }
  const importers = scan.imports.filter((usage) => usage.subpath === difference.subpath);
  if (difference.change === "removed" && importers.length > 0) {
    return [
      {
        status: "breaking",
        kind: "exports",
        message: `${packageName} ${difference.change} the subpath ${difference.subpath} the app imports in ${String(importers.length)} place(s): ${locationList(importers)}`,
        locations: importers,
        reasons: [],
      },
    ];
  }
  if (difference.change === "removed") {
    return [
      {
        status: "information",
        kind: "exports",
        message: `${packageName} ${difference.change} the subpath ${difference.subpath}; the app does not import it`,
        locations: [],
        reasons: [],
      },
    ];
  }
  return [
    {
      status: "information",
      kind: "exports",
      message: `${packageName} ${difference.change} the subpath ${difference.subpath}${importers.length > 0 ? `, which the app imports in ${String(importers.length)} place(s): ${locationList(importers)}` : "; the app does not import it"}`,
      locations: importers,
      reasons: [],
    },
  ];
}

/** Findings for a changed `engines.node` requirement. */
function enginesFindings(
  difference: PackageDifference & { readonly kind: "engines-node" },
  packageName: string,
  app: AppContext,
): readonly CompatFinding[] {
  const required = difference.to;
  if (required === undefined) {
    return [
      {
        status: "information",
        kind: "engines",
        message: `${packageName} no longer declares an engines.node requirement (it asked for ${difference.from ?? "(nothing)"})`,
        locations: [],
        reasons: [],
      },
    ];
  }
  if (app.enginesNode === undefined) {
    // The Node running this check is the one the project is known to use.
    if (satisfies(process.versions.node, required) === true) {
      return [
        {
          status: "information",
          kind: "engines",
          message: `${packageName} now asks for Node ${required}, which Node ${process.versions.node} running this check satisfies; the app declares no engines.node`,
          locations: [],
          reasons: [],
        },
      ];
    }
    return [
      {
        status: "unknown",
        kind: "engines",
        message: `${packageName} now asks for Node ${required}; the app declares no engines.node, so the two could not be compared`,
        locations: [],
        reasons: [
          "the app's package.json has no engines.node field, so the Node versions it supports are unknown",
        ],
      },
    ];
  }
  const overlap = rangesOverlap(app.enginesNode, required);
  if (overlap === undefined) {
    return [
      {
        status: "unknown",
        kind: "engines",
        message: `the app supports Node ${app.enginesNode} and ${packageName} now asks for ${required}, but one of those ranges Flama cannot read`,
        locations: [],
        reasons: [
          `the engines.node range "${app.enginesNode}" or "${required}" is not a range Flama can compare (only ^, ~, >=, >, <=, <, =, x/* wildcards and || unions are)`,
        ],
      },
    ];
  }
  if (!overlap) {
    return [
      {
        status: "breaking",
        kind: "engines",
        message: `${packageName} now requires Node ${required}; the app declares engines.node ${app.enginesNode}, and the two do not overlap`,
        locations: [],
        reasons: [],
      },
    ];
  }
  return [
    {
      status: "information",
      kind: "engines",
      message: `${packageName} now requires Node ${required}, which the app's declared ${app.enginesNode} allows`,
      locations: [],
      reasons: [],
    },
  ];
}

/** Findings for a peer dependency the package gained, lost or changed. */
function peerFindings(
  difference: PackageDifference & { readonly kind: "peer-dependency" },
  packageName: string,
  app: AppContext,
): readonly CompatFinding[] {
  const declared = app.declaredRanges[difference.name];
  if (difference.change === "removed") {
    return [
      {
        status: "information",
        kind: "peer-dependency",
        message: `${packageName} no longer peer-depends on ${difference.name}${declared === undefined ? "" : ` (the app declares ${difference.name} ${declared})`}`,
        locations: [],
        reasons: [],
      },
    ];
  }
  if (difference.optional) {
    return [
      {
        status: "information",
        kind: "peer-dependency",
        message: `${packageName} ${difference.change === "added" ? "added" : "changed"} the optional peer ${difference.name}${difference.to === undefined ? "" : ` at ${difference.to}`}`,
        locations: [],
        reasons: [],
      },
    ];
  }
  if (declared === undefined) {
    return [
      {
        // npm installs a peer nobody declares, and refuses an install that conflicts.
        status: "information",
        kind: "peer-dependency",
        message: `${packageName} now ${difference.change === "added" ? "peer-depends on" : "peers"} ${difference.name}${difference.to === undefined ? "" : ` ${difference.to}`}; the app does not declare it, so npm chooses the version`,
        locations: [],
        reasons: [],
      },
    ];
  }
  const overlap = rangesOverlap(declared, difference.to ?? "*");
  if (overlap === undefined) {
    return [
      {
        status: "unknown",
        kind: "peer-dependency",
        message: `the app declares ${difference.name} ${declared} and ${packageName} now peers ${difference.to ?? "(unreadable)"}, but one of those ranges Flama cannot read`,
        locations: [],
        reasons: [
          `the range "${declared}" or "${difference.to ?? ""}" is not a range Flama can compare`,
        ],
      },
    ];
  }
  if (!overlap) {
    return [
      {
        status: "breaking",
        kind: "peer-dependency",
        message: `${packageName} now peers ${difference.name}${difference.to === undefined ? "" : ` ${difference.to}`}; the app declares ${difference.name} ${declared}, and the two do not overlap`,
        locations: [],
        reasons: [],
      },
    ];
  }
  return [
    {
      status: "information",
      kind: "peer-dependency",
      message: `${packageName} now peers ${difference.name} ${difference.to ?? ""}, which the app's ${declared} allows`,
      locations: [],
      reasons: [],
    },
  ];
}

/**
 * What the manifest differences do to the app.
 *
 * @param options - The package name, both manifests, their differences, the
 *   app's usage scan, the app's own declarations and the grouped usage.
 */
export function findingsForDifferences(options: {
  readonly packageName: string;
  readonly to: PackageFacts;
  readonly differences: readonly PackageDifference[];
  readonly scan: UsageScan;
  readonly app: AppContext;
  readonly usage: Map<string, UsageOfSubpath>;
}): readonly CompatFinding[] {
  const { packageName, to, differences, scan, app, usage } = options;
  const determined = scan.status === "determined";
  const findings: CompatFinding[] = [];

  for (const difference of differences) {
    switch (difference.kind) {
      case "module-form":
        findings.push(...moduleFormFindings(difference, packageName, scan, determined));
        continue;
      case "exports-subpath":
        findings.push(...subpathFindings(difference, packageName, scan));
        continue;
      case "entry-point":
        findings.push({
          status: "information",
          kind: "exports",
          message: `${packageName} ${difference.field} moved from ${difference.from ?? "(nothing)"} to ${difference.to ?? "(nothing)"}`,
          locations: [],
          reasons: [],
        });
        continue;
      case "engines-node":
        findings.push(...enginesFindings(difference, packageName, app));
        continue;
      case "peer-dependency":
        findings.push(...peerFindings(difference, packageName, app));
        continue;
      default: {
        // Every kind the diff can report is named above. A kind added without a
        // case here must fail to compile rather than quietly produce no finding.
        const unhandled: never = difference;
        throw new Error(
          `Flama does not know what to do with the difference ${JSON.stringify(unhandled)}`,
        );
      }
    }
  }

  // Subpaths the app imports that the new manifest no longer resolves, whether
  // or not the diff named them: a rewritten `exports` map can drop a subpath
  // without any single "removed" entry. A subpath the diff already named as
  // removed is skipped, because `subpathFindings` has reported it (breaking when
  // the app imports it, information when it does not) and reporting it twice
  // reads as two problems.
  if (to.hasExports) {
    const namedRemoved = new Set(
      differences
        .filter(
          (difference): difference is PackageDifference & { readonly kind: "exports-subpath" } =>
            difference.kind === "exports-subpath" && difference.change === "removed",
        )
        .map((difference) => difference.subpath),
    );
    for (const [subpath, taken] of usage) {
      if (namedRemoved.has(subpath)) {
        continue;
      }
      if (!subpathIsResolvable(to, subpath)) {
        findings.push({
          status: "breaking",
          kind: "exports",
          message: `${packageName} ${to.version ?? "the new version"} no longer resolves the subpath ${subpath} the app imports in ${String(taken.locations.length)} place(s): ${locationList(taken.locations)}`,
          locations: taken.locations,
          reasons: [],
        });
      }
    }
  }

  return findings;
}
