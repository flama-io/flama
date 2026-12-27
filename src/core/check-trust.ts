/**
 * `core/check-trust.ts` — the supply-chain trust check.
 *
 * The other checks ask whether a new version still works. This one asks whether
 * it is the release it claims to be, and whether it behaves like a release a
 * human should install. The rules themselves live in `trust-rules.ts`; this file
 * does three things:
 *
 * - reads the trust facts the registry publishes for both versions of the
 *   changed package (one packument fetch, no tarballs, nothing executed);
 * - reads the age policy and the urgent exceptions (`trust-policy.ts`) from the
 *   environment Flama runs in — never from the pull request it checks;
 * - turns what came back into a {@link CheckResult}: `pass`, `fail`, or `unknown`
 *   when the registry could not be read or a trust fact is not published.
 *
 * The trust category is a **gate** (`GATE_CATEGORIES` in `src/types.ts`), so a
 * `fail` or an `unknown` here sends the pull request to review no matter what the
 * other checks concluded. And an `unknown` is never a pass: a registry that will
 * not answer, or that publishes no release date, is a trust question left open —
 * the check says so instead of shrugging.
 *
 * What this check does **not** cover is recorded in docs/security-model.md: signatures
 * are read, not verified against the registry's public key; provenance bundles
 * are seen, not fetched or verified; and nothing here inspects the tarball's
 * contents, which is the job of the compatibility checks.
 */

import type { CheckResult } from "../types.js";
import type { Packument, PackumentVersion } from "./resolver.js";
import { DEFAULT_REGISTRY_URL, fetchPackument } from "./resolver.js";
import type { PackageChange } from "./lockfile-diff.js";
import { MIN_RELEASE_AGE_DAYS_ENV, URGENT_TRUST_EXCEPTIONS_ENV } from "./env.js";
import { unversionedChange, unknown, type CheckContext } from "./checks.js";
import {
  readMinimumReleaseAge,
  policyMinimumReleaseAge,
  policyUrgentExceptions,
  readUrgentExceptions,
} from "./trust-policy.js";
import {
  assessTrust,
  type TrustRuleFinding,
  type TrustVersionView,
  type TrustWaiver,
} from "./trust-rules.js";

/**
 * The lifecycle scripts this version defines, mapped to the command each runs.
 *
 * `prepare` is included because npm runs it when a package is installed from a
 * git reference, and because it is the script a publisher can use for the same
 * effect. Anything in this map that a new version starts defining is a new piece
 * of code that runs on the installing machine — and so is a command that changed
 * under a name the previous version already ran.
 */
const LIFECYCLE_SCRIPTS = [
  "preinstall",
  "install",
  "postinstall",
  "preuninstall",
  "postuninstall",
  "prepare",
] as const;

/** How the trust check reads the environment, so tests can pin it. */
export interface TrustCheckEnvironment {
  readonly env: NodeJS.ProcessEnv;
  readonly now: number;
  /** Fetches the packument, injected so the "registry unreachable" case is testable. */
  readonly fetchPackument?: typeof fetchPackument;
}

/**
 * Runs the trust check on the changed package.
 *
 * Always returns a result: every path here ends in `pass`, `fail` or `unknown`,
 * and the three are not interchangeable.
 */
export async function runTrustCheck(
  context: CheckContext,
  environment: TrustCheckEnvironment = { env: process.env, now: Date.now() },
): Promise<CheckResult> {
  const change = context.change;

  // A workspace package, a removal, or a version pair the lockfile diff did not
  // yield: there is no "new release" whose trust can be assessed. `unknown`.
  const notComparable = unversionedChange("trust", change);
  if (notComparable !== undefined) {
    return notComparable;
  }

  const name = change.name;
  const toVersion = change.toVersion as string;
  const fromVersion = change.fromVersion as string;
  const registryUrl = context.registryUrl ?? DEFAULT_REGISTRY_URL;

  if (environment.env["FLAMA_OFFLINE"] !== undefined) {
    return unknown(
      "trust",
      `the trust data for ${name} was not fetched: offline mode makes no registry requests`,
      [
        `${MIN_RELEASE_AGE_DAYS_ENV} and ${URGENT_TRUST_EXCEPTIONS_ENV} were not applied`,
        "FLAMA_OFFLINE is set",
      ],
    );
  }

  const minimumAge =
    context.policy === undefined
      ? readMinimumReleaseAge(environment.env)
      : policyMinimumReleaseAge(context.policy);
  const exceptions =
    context.policy === undefined
      ? readUrgentExceptions(environment.env)
      : policyUrgentExceptions(context.policy);

  let packument: Packument;
  try {
    packument = await (environment.fetchPackument ?? fetchPackument)(name, {
      registryUrl,
      maxRetries: 1,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return unknown("trust", `the trust data for ${name} could not be fetched: ${detail}`, [
      "nothing is known about the install scripts, provenance, signatures, dependencies or release date of either version",
    ]);
  }

  const toEntry = packument.versions[toVersion];
  const fromEntry = packument.versions[fromVersion];
  const missing = [
    ...(toEntry === undefined ? [`the registry published no ${toVersion} version of ${name}`] : []),
    ...(fromEntry === undefined
      ? [`the registry published no ${fromVersion} version of ${name}`]
      : []),
  ];
  if (toEntry === undefined || fromEntry === undefined) {
    return unknown(
      "trust",
      `the trust data for ${name} ${fromVersion} -> ${toVersion} is incomplete: ${missing.join("; ")}`,
      missing,
    );
  }

  const comparison = {
    name,
    from: versionView(name, fromVersion, fromEntry, packument),
    to: versionView(name, toVersion, toEntry, packument),
  };

  const { findings, waivers } = assessTrust(comparison, {
    minimumAge,
    exceptions,
    now: environment.now,
    registryUrl,
  });

  context.log(
    `supply-chain: ${String(findings.filter((finding) => finding.outcome === "review").length)} ` +
      `finding(s) for ${name} ${fromVersion} -> ${toVersion}`,
  );
  for (const waiver of waivers) {
    context.log(
      `supply-chain: age rule waived for ${waiver.name}@${waiver.version} by the ` +
        `urgent-release exception; every other trust rule still applies`,
    );
  }

  return toResult(change, findings, waivers);
}

/** Reads the trust facts of one version out of its packument entry. */
function versionView(
  name: string,
  version: string,
  entry: PackumentVersion,
  packument: Packument,
): TrustVersionView {
  return {
    name,
    version,
    dependencies: new Map(Object.entries(entry.dependencies ?? {})),
    installScripts: installScriptsOf(entry),
    hasProvenance: entry.dist?.attestations?.provenance !== undefined,
    signatureKeyIds: signatureKeyIdsOf(entry),
    tarball: entry.dist?.tarball,
    integrity: entry.dist?.integrity,
    publishedAt: packument.time?.[version],
  };
}

/** The lifecycle scripts this version defines, with the command each runs. */
function installScriptsOf(entry: PackumentVersion): ReadonlyMap<string, string> {
  const scripts = entry.scripts ?? {};
  const found = new Map<string, string>();
  for (const script of LIFECYCLE_SCRIPTS) {
    const command = scripts[script];
    // A registry that publishes a non-string command is not a schema npm
    // accepts; ignoring it keeps the comparison sound rather than throwing.
    if (typeof command === "string") {
      found.set(script, command);
    }
  }
  return found;
}

/**
 * The key ids of the registry signatures published for this version.
 *
 * `undefined` when no signatures were published at all — which is the normal
 * case, not a failure. An empty list means the field was published with nothing
 * usable in it, which {@link signatureFinding} in `trust-rules.ts` reports.
 *
 * A `signatures` field that is not an array is not a schema npm accepts; treating
 * it as "nothing usable was published" is the same refusal the rule makes for an
 * empty list, and it keeps the check from depending on a thrown error.
 */
function signatureKeyIdsOf(entry: PackumentVersion): readonly string[] | undefined {
  const signatures = entry.dist?.signatures;
  if (signatures === undefined) {
    return undefined;
  }
  if (!Array.isArray(signatures)) {
    return [];
  }
  return signatures
    .map((signature) => signature.keyid)
    .filter((keyid): keyid is string => typeof keyid === "string" && keyid.length > 0);
}

/** Turns the findings into the one {@link CheckResult} the report prints. */
function toResult(
  change: PackageChange,
  findings: readonly TrustRuleFinding[],
  waivers: readonly TrustWaiver[],
): CheckResult {
  const review = findings.filter((finding) => finding.outcome === "review");
  const unresolved = findings.filter((finding) => finding.outcome === "unknown");
  const pair = `${change.name} ${change.fromVersion ?? "absent"} -> ${change.toVersion ?? "absent"}`;

  if (review.length > 0) {
    const [first, ...rest] = review;
    return {
      check: "trust",
      category: "trust",
      status: "fail",
      evidence:
        first?.message +
        (rest.length > 0 ? ` (and ${String(rest.length)} more trust finding(s))` : "") +
        withWaiverNote(waivers),
      reasons: [...rest.map((finding) => finding.message)],
    };
  }

  if (unresolved.length > 0) {
    const [first, ...rest] = unresolved;
    const detail = [
      ...unresolved.flatMap((finding) => finding.reasons),
      ...rest.map((finding) => finding.message),
    ];
    return {
      check: "trust",
      category: "trust",
      status: "unknown",
      // The detail goes in the evidence, not only in `reasons`: it is what says
      // *why* the check could not answer, and it is what a reader sees first.
      evidence:
        (first?.message ?? `the trust data for ${pair} is incomplete`) +
        (detail.length > 0 ? ` (${detail.join("; ")})` : ""),
      reasons: detail,
    };
  }

  return {
    check: "trust",
    category: "trust",
    status: "pass",
    evidence:
      `nothing in the trust metadata of ${change.name} ` +
      `${change.fromVersion ?? "absent"} -> ${change.toVersion ?? "absent"} ` +
      `looks like a supply-chain change` +
      withWaiverNote(waivers),
    reasons: findings.map((finding) => finding.message),
  };
}

/**
 * The note that makes a waived age rule visible in the report.
 *
 * A waiver never hides anything: the check still says it happened, in the same
 * line the report already prints, and it still says that only the age rule was
 * waived.
 */
function withWaiverNote(waivers: readonly TrustWaiver[]): string {
  if (waivers.length === 0) {
    return "";
  }
  const named = waivers.map((waiver) => `${waiver.name}@${waiver.version}`).join(", ");
  return ` — urgent-release exception used for ${named}: only the minimum-age rule was waived, and every other trust rule still applied`;
}
