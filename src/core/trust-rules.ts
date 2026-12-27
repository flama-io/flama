/**
 * `core/trust-rules.ts` — the supply-chain rules the trust check applies.
 *
 * Compatibility asks whether a new version behaves like the old one. Trust asks a
 * different question: whether the new release *is* the thing it claims to be, and
 * whether it arrived the way a release normally arrives. A version can be
 * perfectly compatible and still be malicious, and this is where that case is
 * caught.
 *
 * Six rules, all of them about the difference between two published versions:
 *
 * 1. an install script the previous version did not have, or one whose command
 *    changed (`install-script`)
 * 2. provenance the previous version had and this one dropped (`provenance`)
 * 3. a registry signature that is present but not valid, or whose key id set
 *    changed (`signature`)
 * 4. a dependency the previous version did not have (`dependency`)
 * 5. a download that does not come from the configured registry (`package-source`)
 * 6. a release newer than the minimum age (`release-age`)
 *
 * The evaluation is pure: it takes what the registry published for both versions
 * and returns findings. No network, no clock, no environment — the caller reads
 * the packuments, reads the configuration and passes the current time in, which
 * is what makes the age rule testable at all.
 *
 * **What these rules do not do** (docs/security-model.md records this too): they do not
 * verify a signature cryptographically, they do not fetch or verify a
 * provenance/attestation bundle, and they do not run or sandbox anything. What
 * they compare is the *trust metadata the registry publishes*: losing, gaining or
 * corrupting one of those fields is a change a human should look at, and that is
 * the claim being made here — no more.
 */

import {
  isUrgentException,
  MS_PER_DAY,
  type MinimumAge,
  type UrgentExceptions,
} from "./trust-policy.js";

/** What the registry published for one version, as the rules see it. */
export interface TrustVersionView {
  readonly name: string;
  readonly version: string;
  /** Direct dependencies by name, as published in the version manifest. */
  readonly dependencies: ReadonlyMap<string, string>;
  /**
   * The lifecycle scripts this version defines, mapped to the command each
   * runs. The command matters, not only the name: an attacker who already has
   * a `postinstall` in an old release can swap in a new command without ever
   * "adding" a script.
   */
  readonly installScripts: ReadonlyMap<string, string>;
  /** Whether the registry publishes a provenance attestation for it. */
  readonly hasProvenance: boolean;
  /**
   * Key ids of the registry signatures published for it. `undefined` means none
   * are published, which is the normal case for most packages; an empty list
   * means signatures were published and none of them is usable.
   */
  readonly signatureKeyIds: readonly string[] | undefined;
  /** The `dist.tarball` URL, exactly as published. */
  readonly tarball: string | undefined;
  /** The `dist.integrity` hash, or `undefined` when the registry published none. */
  readonly integrity: string | undefined;
  /** When the registry says this version was published, or `undefined`. */
  readonly publishedAt: string | undefined;
}

/** The two versions of one package, as published by the registry. */
export interface TrustComparison {
  readonly name: string;
  readonly from: TrustVersionView;
  readonly to: TrustVersionView;
}

/**
 * What one trust rule concluded.
 *
 * The outcomes are the trust check's own vocabulary, not `CheckStatus`: a rule
 * either found something a human must look at (`review`), could not tell
 * (`unknown`), or found the release ordinary (`clear`). `check-trust.ts` folds
 * them into the single `CheckResult` the report prints.
 */
export interface TrustRuleFinding {
  /** Which rule produced it, e.g. `install-script`, `release-age`. */
  readonly kind: string;
  readonly outcome: "review" | "unknown" | "clear";
  /** One sentence, phrased for a reader who has not seen the packument. */
  readonly message: string;
  /** For `unknown`: what stopped the rule from deciding. */
  readonly reasons: readonly string[];
}

/** A release the age rule was waived for, with the policy entry that waived it. */
export interface TrustWaiver {
  readonly name: string;
  readonly version: string;
}

/** What the rules concluded about one package change. */
export interface TrustAssessment {
  readonly findings: readonly TrustRuleFinding[];
  /** Age-rule waivers that were used, so the report can show them. */
  readonly waivers: readonly TrustWaiver[];
}

/** The rules' input: both versions, the policy, and "now". */
export interface TrustRuleOptions {
  readonly minimumAge: MinimumAge;
  readonly exceptions: UrgentExceptions;
  /** Current time as epoch milliseconds, injected so the age rule is testable. */
  readonly now: number;
  /** The registry origin downloads are expected to come from. */
  readonly registryUrl: string;
}

/**
 * Applies the six trust rules to one package change.
 *
 * A `fail` finding is anything that must send the pull request to review; an
 * `unknown` finding is a trust fact the registry did not publish, and the caller
 * reports it as such — it is never a pass.
 */
export function assessTrust(
  comparison: TrustComparison,
  options: TrustRuleOptions,
): TrustAssessment {
  const { from, to } = comparison;
  const findings: TrustRuleFinding[] = [];
  const waivers: TrustWaiver[] = [];

  const scripts = installScriptFinding(from, to);
  if (scripts !== undefined) {
    findings.push(scripts);
  }

  const provenance = provenanceFinding(from, to);
  if (provenance !== undefined) {
    findings.push(provenance);
  }

  const signature = signatureFinding(comparison);
  if (signature !== undefined) {
    findings.push(signature);
  }

  findings.push(...dependencyFindings(from, to));
  findings.push(sourceFinding(to, options.registryUrl));
  findings.push(...ageFindings(comparison, options, waivers));

  return { findings, waivers };
}

/**
 * Rule 1 — a lifecycle script the previous version did not run, or one whose
 * command changed underneath it.
 *
 * Install scripts execute with the installing user's permissions, on the build
 * machine, with no review between publishing and running. A version that starts
 * running one is the single most direct supply-chain step there is, so it is a
 * fail even when everything else about the release looks ordinary.
 *
 * The same reasoning covers a *changed* command: a version that already ran
 * `postinstall: "node install.js"` needs no "new" script to swap in a new one —
 * the name is already there, so the script rule must compare what the scripts
 * run, not only which names exist. A removed script is reported as information:
 * it is a change worth showing, not a reason to stop.
 */
function installScriptFinding(
  from: TrustVersionView,
  to: TrustVersionView,
): TrustRuleFinding | undefined {
  const added = [...to.installScripts.keys()]
    .filter((script) => !from.installScripts.has(script))
    .sort();
  const removed = [...from.installScripts.keys()]
    .filter((script) => !to.installScripts.has(script))
    .sort();
  const changed = [...to.installScripts.keys()]
    .filter(
      (script) =>
        from.installScripts.has(script) &&
        from.installScripts.get(script) !== to.installScripts.get(script),
    )
    .sort();

  if (added.length > 0) {
    return {
      outcome: "review",
      kind: "install-script",
      message: `${to.name} ${to.version} runs a lifecycle script the previous version did not: ${added.join(", ")}. Install scripts run with the installing user's permissions.`,
      reasons: [],
    };
  }
  if (changed.length > 0) {
    // The commands themselves are not echoed: they are attacker-shaped text and
    // can be arbitrarily long. Naming the scripts is what a reviewer needs.
    return {
      outcome: "review",
      kind: "install-script",
      message: `${to.name} ${to.version} changed what its lifecycle script${changed.length === 1 ? "" : "s"} run${changed.length === 1 ? "s" : ""}: ${changed.join(", ")}. The command of an install script is code that runs on the installing machine, and a change to it is reviewed by no one but the publisher.`,
      reasons: [],
    };
  }
  if (removed.length > 0) {
    return {
      outcome: "clear",
      kind: "install-script",
      message: `${to.name} ${to.version} no longer runs a lifecycle script the previous version had: ${removed.join(", ")}.`,
      reasons: [],
    };
  }
  return undefined;
}

/**
 * Rule 2 — provenance the previous version had and this one lacks.
 *
 * Provenance is the registry's attestation that a named build published this
 * exact tarball. Most packages have none, so having none is not a failure;
 * *dropping* one is a change in how the release is produced, and it is the
 * direction that matters.
 *
 * Flama does not fetch or verify the bundle (docs/security-model.md): it compares
 * whether one exists.
 */
function provenanceFinding(
  from: TrustVersionView,
  to: TrustVersionView,
): TrustRuleFinding | undefined {
  if (!from.hasProvenance || to.hasProvenance) {
    return undefined;
  }
  return {
    outcome: "review",
    kind: "provenance",
    message: `${to.name} ${to.version} has no provenance attestation, and ${previousLabel(from)} had one.`,
    reasons: [],
  };
}

/**
 * Rule 3 — a registry signature that is present but not valid, or that no longer
 * comes from the same keys.
 *
 * npm signs registry metadata with a registry key and publishes the key id and
 * signature in `dist.signatures`. Three shapes are failures:
 *
 * 1. a version that was signed and is no longer;
 * 2. a signature entry that carries no usable key id — an entry a client cannot
 *    check against anything;
 * 3. two versions that are both signed, by a different *set* of keys.
 *
 * The third is the one that looks like a rotation and is the shape of a
 * substituted registry: the new tarball is signed, it is just signed by somebody
 * else. The comparison is over the key ids as a **set** — order and duplicates
 * in the published list mean nothing — and it goes both ways: a key that went
 * away is a dropped trust anchor, and a key that appeared is a new one. Even a
 * strict superset (every old key still signs, plus a new one) is a review, and
 * docs/security-model.md states that explicitly: a new signing key is a new trust anchor,
 * and since Flama verifies nothing (docs/security-model.md) it cannot tell a rotation
 * from a swap. The cost of being wrong is one review, not a blocked merge.
 *
 * Flama reads the entries, it does not verify them against the registry's
 * public key. Verifying signatures is the registry's and the client's job
 * (`npm audit signatures`); what this rule catches is the trust metadata changing
 * or going missing in a new release.
 */
function signatureFinding(comparison: TrustComparison): TrustRuleFinding | undefined {
  const { from, to } = comparison;

  if (from.signatureKeyIds !== undefined && to.signatureKeyIds === undefined) {
    return {
      outcome: "review",
      kind: "signature",
      message: `${to.name} ${to.version} published no registry signature, and ${from.version} published ${describeCount(from.signatureKeyIds.length, "signature")}.`,
      reasons: [],
    };
  }
  if (to.signatureKeyIds !== undefined && to.signatureKeyIds.length === 0) {
    return {
      outcome: "review",
      kind: "signature",
      message: `${to.name} ${to.version} published ${describeCount(0, "signature")} the registry could not attribute to a key, so nothing can check it.`,
      reasons: [],
    };
  }

  if (from.signatureKeyIds === undefined || to.signatureKeyIds === undefined) {
    // Only one of the two was signed: there is no previous key set to compare
    // against, and neither of the shapes above applies.
    return undefined;
  }

  const before = keyIdSet(from.signatureKeyIds);
  const now = keyIdSet(to.signatureKeyIds);
  const added = [...now].filter((keyId) => !before.has(keyId));
  const dropped = [...before].filter((keyId) => !now.has(keyId));

  if (added.length === 0 && dropped.length === 0) {
    return undefined;
  }
  // The key ids themselves are not echoed: they are registry-supplied text of an
  // arbitrary length, and the counts plus "which direction it moved" are what a
  // reviewer needs to start checking against the registry's published keys.
  return {
    outcome: "review",
    kind: "signature",
    message:
      `${to.name} ${to.version} is signed by a different set of registry keys than ${from.version}: ` +
      `${describeCount(added.length, "key")} in use here and not there, ` +
      `${describeCount(dropped.length, "key")} there and not here. ` +
      (dropped.length > 0
        ? "A signing key went away, so anything that trusted it no longer checks this release."
        : "A signing key appeared. Even a new key alongside the old one is reported: it is a new trust anchor, and the signature check here compares metadata, so it cannot tell a key rotation from a substituted registry."),
    reasons: [],
  };
}

/**
 * The distinct key ids of a published signature list.
 *
 * A set, not a list: the order npm publishes entries in and any repetition in
 * them carry no trust meaning, and comparing raw lists would send a merely
 * reordered packument to review.
 */
function keyIdSet(keyIds: readonly string[]): ReadonlySet<string> {
  return new Set(keyIds);
}

/**
 * Rule 4 — a dependency the previous version did not have.
 *
 * A new dependency is new code that runs, fetched from somewhere new, and it
 * arrives through an install the reader did not read. Added dependencies are a
 * fail; removed ones are information, because the release got smaller.
 *
 * This is about the dependency *set*, not the versions: a version bump of an
 * existing dependency is what the other checks compare.
 */
function dependencyFindings(from: TrustVersionView, to: TrustVersionView): TrustRuleFinding[] {
  const added = [...to.dependencies.keys()].filter((name) => !from.dependencies.has(name)).sort();
  const removed = [...from.dependencies.keys()].filter((name) => !to.dependencies.has(name)).sort();
  const findings: TrustRuleFinding[] = [];

  if (added.length > 0) {
    findings.push({
      outcome: "review",
      kind: "dependency",
      message: `${to.name} ${to.version} depends on ${describeCount(added.length, "package")} the previous version did not: ${added.join(", ")}.`,
      reasons: [],
    });
  }
  if (removed.length > 0) {
    findings.push({
      outcome: "clear",
      kind: "dependency",
      message: `${to.name} ${to.version} dropped ${describeCount(removed.length, "package")} the previous version depended on: ${removed.join(", ")}.`,
      reasons: [],
    });
  }
  return findings;
}

/**
 * Rule 5 — a download that does not come from the configured registry.
 *
 * The tarball URL is taken from the packument and fetched as given, so a
 * compromised or hostile registry — or a publisher who set an unusual `dist` —
 * can point the download at another host. A release whose URL is not on the
 * configured registry's origin, or whose path does not name this exact package
 * and version, is reported rather than downloaded.
 *
 * A missing URL, or one that cannot be parsed, is `unknown`: the check cannot say
 * where this release would come from.
 */
function sourceFinding(to: TrustVersionView, registryUrl: string): TrustRuleFinding {
  if (to.tarball === undefined || to.tarball.trim() === "") {
    return {
      outcome: "unknown",
      kind: "package-source",
      message: `the registry published no download location for ${to.name} ${to.version}, so where this release comes from is unknown.`,
      reasons: [`no dist.tarball for ${to.name} ${to.version}`],
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(to.tarball);
  } catch {
    return {
      outcome: "unknown",
      kind: "package-source",
      message: `the download location published for ${to.name} ${to.version} is not a usable URL, so where this release comes from is unknown.`,
      reasons: ["dist.tarball is not a URL"],
    };
  }

  const registry = new URL(registryUrl);
  if (parsed.origin !== registry.origin || !namesThisRelease(parsed.pathname, to)) {
    return {
      outcome: "review",
      kind: "package-source",
      message: `${to.name} ${to.version} is downloaded from ${parsed.origin}${parsed.pathname}, not from ${registry.origin} in the usual <name>/-/<name>-<version>.tgz layout. A release that does not come from the configured registry is not the release you think it is.`,
      reasons: [],
    };
  }
  if (to.integrity === undefined || to.integrity.trim() === "") {
    return {
      outcome: "unknown",
      kind: "package-source",
      message: `the registry published no integrity hash for ${to.name} ${to.version}, so the download cannot be verified.`,
      reasons: [`no dist.integrity for ${to.name} ${to.version}`],
    };
  }
  return {
    outcome: "clear",
    kind: "package-source",
    message: `${to.name} ${to.version} is downloaded from the configured registry and carries an integrity hash.`,
    reasons: [],
  };
}

/**
 * Rule 6 — a release newer than the minimum age.
 *
 * Time is the cheapest supply-chain control there is: a version published a week
 * ago has had a week of other people's installs, issue trackers and takedown
 * requests. A release that is still younger than the configured minimum is a
 * review — it may simply be too early to know.
 *
 * An urgent fix may waive this rule, and only this rule, through an explicit
 * `name@version` exception in the base-branch policy. The waiver is recorded so
 * the report can show it happened; it never hides the finding, and it does not
 * touch the other five rules.
 *
 * No published timestamp is `unknown`, never a pass: a registry that says nothing
 * about when a version appeared has not shown it is old enough.
 */
function ageFindings(
  comparison: TrustComparison,
  options: TrustRuleOptions,
  waivers: TrustWaiver[],
): TrustRuleFinding[] {
  const { to } = comparison;

  if (options.minimumAge.status === "invalid") {
    return [
      {
        outcome: "unknown",
        kind: "release-age",
        message: `the minimum release age is not configured in a usable way, so the age of ${to.name} ${to.version} was not assessed.`,
        reasons: [options.minimumAge.reason],
      },
    ];
  }
  if (options.exceptions.status === "invalid") {
    return [
      {
        outcome: "unknown",
        kind: "release-age",
        message: `the urgent-release exceptions could not be read, so the age of ${to.name} ${to.version} was not assessed.`,
        reasons: [...options.exceptions.reasons],
      },
    ];
  }
  if (to.publishedAt === undefined || to.publishedAt.trim() === "") {
    return [
      {
        outcome: "unknown",
        kind: "release-age",
        message: `the registry published no release date for ${to.name} ${to.version}, so its age is unknown.`,
        reasons: [`no publish time for ${to.name} ${to.version}`],
      },
    ];
  }

  const publishedAt = Date.parse(to.publishedAt);
  if (Number.isNaN(publishedAt)) {
    return [
      {
        outcome: "unknown",
        kind: "release-age",
        message: `the release date published for ${to.name} ${to.version} is not a date, so its age is unknown.`,
        reasons: [`unparseable publish time: "${to.publishedAt}"`],
      },
    ];
  }

  const ageDays = Math.floor((options.now - publishedAt) / MS_PER_DAY);
  const required = options.minimumAge.days;

  if (ageDays >= required) {
    return [
      {
        outcome: "clear",
        kind: "release-age",
        message: `${to.name} ${to.version} was published ${String(ageDays)} day${ageDays === 1 ? "" : "s"} ago, at least the minimum of ${String(required)}.`,
        reasons: [],
      },
    ];
  }

  if (isUrgentException(options.exceptions, to.name, to.version)) {
    waivers.push({ name: to.name, version: to.version });
    return [
      {
        outcome: "clear",
        kind: "release-age",
        message: `${to.name} ${to.version} was published ${String(ageDays)} day${ageDays === 1 ? "" : "s"} ago and is younger than the minimum of ${String(required)}, but the base-branch policy lists it as an urgent exception. Only the age rule is waived.`,
        reasons: [],
      },
    ];
  }

  return [
    {
      outcome: "review",
      kind: "release-age",
      message: `${to.name} ${to.version} was published ${String(ageDays)} day${ageDays === 1 ? "" : "s"} ago, less than the minimum age of ${String(required)} days.`,
      reasons: [],
    },
  ];
}

/** The path a registry tarball for this package and version normally lives at. */
/**
 * Whether a tarball path names this package and this version.
 *
 * npm serves `/<name>/-/<name>-<version>.tgz`, and registries that proxy npm keep
 * a prefix in front of it, so the check asks that the path *ends* with that
 * layout rather than that it starts at the root. What it refuses is the path
 * trickery that matters: a lookalike directory, another package's tarball, a
 * version that is not the one being merged.
 */
function namesThisRelease(pathname: string, view: TrustVersionView): boolean {
  // A scoped package's tarball is named after the package without its scope.
  const base = view.name.slice(view.name.lastIndexOf("/") + 1);
  const expected = `/${base}/-/${base}-${view.version}.tgz`;
  return pathname.endsWith(expected);
}

/** `1 package` / `3 packages`, so a message never says "1 packages". */
function describeCount(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

/** The previous version, named in a sentence about the new one. */
function previousLabel(view: TrustVersionView): string {
  return `${view.name} ${view.version}`;
}
