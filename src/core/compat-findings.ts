/**
 * The types the compatibility assessment is made of.
 *
 * These live apart from the assessment itself so that the pieces producing
 * findings — the manifest differences in `compat-differences.ts`, the compiler
 * errors in `compat-assessment.ts` — can share one shape without importing each
 * other.
 */

import { type UsageImport } from "./app-usage.js";

/** Where a finding came from. */
export type CompatFindingKind =
  "module-form" | "exports" | "engines" | "peer-dependency" | "typecheck";

/** How much the app is affected. */
export type CompatFindingStatus = "breaking" | "information" | "unknown";

/** One thing the upgrade changes about how the app uses the package. */
export interface CompatFinding {
  readonly status: CompatFindingStatus;
  readonly kind: CompatFindingKind;
  /** What changed, phrased for a reader who has not seen the manifests. */
  readonly message: string;
  /** App locations that use what changed; empty when nothing uses it. */
  readonly locations: readonly UsageImport[];
  /** Why the effect could not be determined; only for `unknown`. */
  readonly reasons: readonly string[];
}

/** Every named export the app takes from a subpath, plus the whole-module flag. */
export interface UsageOfSubpath {
  readonly named: Set<string>;
  readonly usesDefault: boolean;
  readonly usesWholeModule: boolean;
  readonly locations: readonly UsageImport[];
}

/** Groups the scan's imports by the subpath they reach. */
export function usageBySubpath(imports: readonly UsageImport[]): Map<string, UsageOfSubpath> {
  const grouped = new Map<string, UsageOfSubpath>();
  for (const usage of imports) {
    const existing = grouped.get(usage.subpath) ?? {
      named: new Set<string>(),
      usesDefault: false,
      usesWholeModule: false,
      locations: [],
    };
    for (const name of usage.named) {
      existing.named.add(name);
    }
    grouped.set(usage.subpath, {
      named: existing.named,
      usesDefault: existing.usesDefault || usage.usesDefault,
      usesWholeModule: existing.usesWholeModule || usage.usesWholeModule,
      locations: [...existing.locations, usage],
    });
  }
  return grouped;
}

/** Where the app uses something, as `file:line` pairs. */
export function locationList(imports: readonly UsageImport[]): string {
  return imports.map((usage) => `${usage.file}:${String(usage.line)}`).join(", ");
}
