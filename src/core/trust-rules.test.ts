/**
 * The supply-chain rules, tested as attacks.
 *
 * Every test here is one of two shapes: a release that did something a
 * dependency should not do, and the rule that has to refuse it; or a plain
 * ordinary release, and the rule that must stay quiet about it. A rule that
 * fires only on the attack case is the point — a rule that fires on ordinary
 * releases sends every pull request to review, which is how a gate gets removed
 * rather than fixed.
 *
 * The evaluation is pure, so the age rule is tested against a fixed clock
 * instead of waiting a week.
 */

import { describe, expect, it } from "vitest";

import { assessTrust, type TrustRuleFinding, type TrustVersionView } from "./trust-rules.js";
import { DEFAULT_MIN_RELEASE_AGE_DAYS, MS_PER_DAY } from "./trust-policy.js";

const REGISTRY = "https://registry.example.test";
const NOW = Date.parse("2026-03-01T12:00:00.000Z");

/** One day before the fixed clock: an ordinary, old-enough release. */
const OLD_RELEASE = new Date(NOW - 30 * MS_PER_DAY).toISOString();
/** Today: the "published this morning" release every malicious drop resembles. */
const NEW_RELEASE = new Date(NOW - 1 * MS_PER_DAY).toISOString();

/**
 * A version as the registry published it, with the ordinary defaults.
 *
 * A baseline that is deliberately unremarkable: one dependency, no lifecycle
 * scripts, no provenance, no signatures, a canonical tarball on the configured
 * registry and an integrity hash. Anything a test changes below is the anomaly.
 */
function view(
  version: string,
  overrides: Partial<Omit<TrustVersionView, "name" | "version">> = {},
): TrustVersionView {
  return {
    name: "left-pad",
    version,
    dependencies: new Map([["is-array", "1.0.0"]]),
    installScripts: new Map<string, string>(),
    hasProvenance: false,
    signatureKeyIds: undefined,
    tarball: `${REGISTRY}/left-pad/-/left-pad-${version}.tgz`,
    integrity: "sha512-abc",
    publishedAt: OLD_RELEASE,
    ...overrides,
  };
}

/** Compares an old release with a new one, with the default policy. */
function compare(to: Partial<TrustVersionView> = {}, from: Partial<TrustVersionView> = {}) {
  return assessTrust(
    { name: "left-pad", from: view("1.0.0", from), to: view("1.0.1", to) },
    {
      minimumAge: { status: "configured", days: DEFAULT_MIN_RELEASE_AGE_DAYS },
      exceptions: { status: "read", releases: [] },
      now: NOW,
      registryUrl: REGISTRY,
    },
  );
}

/** The findings of one kind. */
function findingsOf(assessment: ReturnType<typeof assessTrust>, kind: string): TrustRuleFinding[] {
  return assessment.findings.filter((finding) => finding.kind === kind);
}

describe("trust rule 1 — install scripts", () => {
  it("refuses a release that starts running an install script", () => {
    const assessment = compare({ installScripts: new Map([["postinstall", "node install.js"]]) });

    const finding = findingsOf(assessment, "install-script")[0];
    expect(finding?.outcome).toBe("review");
    expect(finding?.message).toContain("postinstall");
    expect(finding?.message).toContain("1.0.1");
  });

  it("refuses the sneakiest version: a script added under a second name", () => {
    const assessment = compare({ installScripts: new Map([["install", "node install.js"]]) });

    expect(findingsOf(assessment, "install-script")).toHaveLength(1);
    expect(findingsOf(assessment, "install-script")[0]?.outcome).toBe("review");
  });

  it("refuses a lifecycle script whose command changed between versions", () => {
    // The name is old and innocent; the command underneath it is the attack.
    // A rule that compares only script *names* waves this through.
    const assessment = compare(
      { installScripts: new Map([["postinstall", "node postinstall.js"]]) },
      { installScripts: new Map([["postinstall", "node setup.js"]]) },
    );

    const finding = findingsOf(assessment, "install-script")[0];
    expect(finding?.outcome).toBe("review");
    expect(finding?.message).toContain("postinstall");
    expect(finding?.message).toContain("changed what its lifecycle script runs");
    // The commands are attacker-shaped text and are never echoed.
    expect(finding?.message).not.toContain("setup.js");
    expect(finding?.message).not.toContain("postinstall.js");
  });

  it("stays quiet when the scripts are the same", () => {
    const assessment = compare(
      { installScripts: new Map([["prepare", "node prep.js"]]) },
      { installScripts: new Map([["prepare", "node prep.js"]]) },
    );

    expect(findingsOf(assessment, "install-script")).toHaveLength(0);
  });

  it("reports a script that went away as information, not as a failure", () => {
    const assessment = compare(
      {},
      { installScripts: new Map([["postinstall", "node install.js"]]) },
    );

    const finding = findingsOf(assessment, "install-script")[0];
    expect(finding?.outcome).toBe("clear");
    expect(finding?.message).toContain("no longer runs");
  });

  it("refuses a new script even when everything else about the release is fine", () => {
    const assessment = compare({
      installScripts: new Map([["postinstall", "node install.js"]]),
      dependencies: new Map([["is-array", "1.0.0"]]),
    });

    // The rest of the release passes; the script is what sends it to review.
    expect(assessment.findings.some((finding) => finding.outcome === "review")).toBe(true);
    expect(findingsOf(assessment, "install-script")).toHaveLength(1);
  });
});

describe("trust rule 2 — provenance", () => {
  it("refuses a release that dropped the provenance the old one had", () => {
    const assessment = compare({ hasProvenance: false }, { hasProvenance: true });

    const finding = findingsOf(assessment, "provenance")[0];
    expect(finding?.outcome).toBe("review");
    expect(finding?.message).toContain("1.0.0 had one");
  });

  it("stays quiet when neither version has provenance — most packages have none", () => {
    expect(findingsOf(compare(), "provenance")).toHaveLength(0);
  });

  it("stays quiet when the new release added provenance", () => {
    const assessment = compare({ hasProvenance: true }, { hasProvenance: false });

    expect(findingsOf(assessment, "provenance")).toHaveLength(0);
  });
});

describe("trust rule 3 — registry signatures", () => {
  it("refuses a signature entry the registry could not attribute to a key", () => {
    const assessment = compare({ signatureKeyIds: [] });

    const finding = findingsOf(assessment, "signature")[0];
    expect(finding?.outcome).toBe("review");
    expect(finding?.message).toContain("not attribute to a key");
  });

  it("refuses a release that lost the signature the old one had", () => {
    const assessment = compare({ signatureKeyIds: undefined }, { signatureKeyIds: ["c4b3ed53"] });

    const finding = findingsOf(assessment, "signature")[0];
    expect(finding?.outcome).toBe("review");
    expect(finding?.message).toContain("1 signature");
  });

  it("stays quiet when no version was signed, which is the normal case", () => {
    expect(findingsOf(compare(), "signature")).toHaveLength(0);
  });

  it("stays quiet when the new release keeps the same signature", () => {
    const assessment = compare(
      { signatureKeyIds: ["c4b3ed53"] },
      { signatureKeyIds: ["c4b3ed53"] },
    );

    expect(findingsOf(assessment, "signature")).toHaveLength(0);
  });

  it("refuses a release signed by a different key than the old one", () => {
    // The attack: the new release *is* signed, so a rule that only asks "is there
    // a signature?" waves it through. Somebody else's key signed it.
    const assessment = compare(
      { signatureKeyIds: ["b8f1a2c0"] },
      { signatureKeyIds: ["c4b3ed53"] },
    );

    const finding = findingsOf(assessment, "signature")[0];
    expect(finding?.outcome).toBe("review");
    expect(finding?.message).toContain("different set of registry keys");
    expect(finding?.message).toContain("1 key in use here and not there");
    expect(finding?.message).toContain("1 key there and not here");
  });

  it("refuses a superset that keeps the old key and adds a new one, on purpose", () => {
    // A stated judgment call, pinned by this test: the old key still signs, so
    // this *could* be a routine rotation. It is a review anyway, because a new
    // signing key is a new trust anchor and the check cannot verify a signature to
    // tell the two apart (docs/security-model.md). One extra review beats a silent swap.
    const assessment = compare(
      { signatureKeyIds: ["c4b3ed53", "a91d7e40"] },
      { signatureKeyIds: ["c4b3ed53"] },
    );

    const finding = findingsOf(assessment, "signature")[0];
    expect(finding?.outcome).toBe("review");
    expect(finding?.message).toContain("A signing key appeared");
    expect(finding?.message).toContain("0 keys there and not here");
  });

  it("refuses a set that dropped a key while gaining another", () => {
    const assessment = compare(
      { signatureKeyIds: ["b8f1a2c0", "new"] },
      { signatureKeyIds: ["c4b3ed53", "old"] },
    );

    const finding = findingsOf(assessment, "signature")[0];
    expect(finding?.outcome).toBe("review");
    expect(finding?.message).toContain("signing key went away");
  });

  it("stays quiet when only the order or the repetition of the keys changed", () => {
    // A set comparison, not a list comparison: a reordered packument is not a
    // different set of keys.
    const assessment = compare(
      { signatureKeyIds: ["b8f1a2c0", "c4b3ed53", "c4b3ed53"] },
      { signatureKeyIds: ["c4b3ed53", "b8f1a2c0"] },
    );

    expect(findingsOf(assessment, "signature")).toHaveLength(0);
  });

  it("stays quiet when the new release is the first to be signed", () => {
    // No previous key set exists to compare against; nothing was taken away.
    const assessment = compare({ signatureKeyIds: ["c4b3ed53"] });

    expect(findingsOf(assessment, "signature")).toHaveLength(0);
  });
});

describe("trust rule 4 — dependencies", () => {
  it("refuses a dependency the old release did not have", () => {
    const assessment = compare({
      dependencies: new Map([
        ["is-array", "1.0.0"],
        ["evil", "9.9.9"],
      ]),
    });

    const finding = findingsOf(assessment, "dependency")[0];
    expect(finding?.outcome).toBe("review");
    expect(finding?.message).toContain("evil");
    expect(finding?.message).toContain("1 package");
  });

  it("names every new dependency, not just the first", () => {
    const assessment = compare({
      dependencies: new Map([
        ["is-array", "1.0.0"],
        ["aaa", "1.0.0"],
        ["zzz", "1.0.0"],
      ]),
    });

    const finding = findingsOf(assessment, "dependency")[0];
    expect(finding?.message).toContain("2 packages");
    expect(finding?.message).toContain("aaa, zzz");
  });

  it("stays quiet about a version bump of a dependency it already had", () => {
    // The dependency *set* is unchanged; comparing versions is another check's job.
    const assessment = compare({ dependencies: new Map([["is-array", "2.0.0"]]) });

    expect(findingsOf(assessment, "dependency")).toHaveLength(0);
  });

  it("reports a dropped dependency as information", () => {
    const assessment = compare(
      { dependencies: new Map() },
      {
        dependencies: new Map([
          ["is-array", "1.0.0"],
          ["old-dep", "1.0.0"],
        ]),
      },
    );

    const finding = findingsOf(assessment, "dependency")[0];
    expect(finding?.outcome).toBe("clear");
    expect(finding?.message).toContain("old-dep");
  });
});

describe("trust rule 5 — package source", () => {
  it("refuses a release downloaded from somewhere other than the configured registry", () => {
    const assessment = compare({
      tarball: "http://evil.example.test/left-pad/-/left-pad-1.0.1.tgz",
    });

    const finding = findingsOf(assessment, "package-source")[0];
    expect(finding?.outcome).toBe("review");
    expect(finding?.message).toContain("evil.example.test");
    expect(finding?.message).toContain("not the release you think it is");
  });

  it("refuses a tarball path that is not the canonical one, even on the registry", () => {
    const assessment = compare({ tarball: `${REGISTRY}/lookalike/left-pad-1.0.1.tgz` });

    expect(findingsOf(assessment, "package-source")[0]?.outcome).toBe("review");
  });

  it("accepts the canonical tarball on the configured registry", () => {
    const assessment = compare();

    const finding = findingsOf(assessment, "package-source")[0];
    expect(finding?.outcome).toBe("clear");
    expect(finding?.message).toContain("integrity hash");
  });

  it("reports a release with no download location as unknown, never as a pass", () => {
    const assessment = compare({ tarball: undefined });

    const finding = findingsOf(assessment, "package-source")[0];
    expect(finding?.outcome).toBe("unknown");
    expect(finding?.reasons.join(" ")).toContain("no dist.tarball");
  });

  it("reports a download location that is not a URL as unknown", () => {
    const assessment = compare({ tarball: "not a url at all" });

    expect(findingsOf(assessment, "package-source")[0]?.outcome).toBe("unknown");
  });

  it("reports a release with no integrity hash as unknown", () => {
    const assessment = compare({ integrity: undefined });

    const finding = findingsOf(assessment, "package-source")[0];
    expect(finding?.outcome).toBe("unknown");
    expect(finding?.reasons.join(" ")).toContain("no dist.integrity");
  });
});

describe("trust rule 6 — minimum release age", () => {
  it("refuses a release newer than the configured minimum", () => {
    const assessment = compare({ publishedAt: NEW_RELEASE });

    const finding = findingsOf(assessment, "release-age")[0];
    expect(finding?.outcome).toBe("review");
    expect(finding?.message).toContain("1 day ago");
    expect(finding?.message).toContain("7 days");
  });

  it("accepts a release at exactly the minimum age", () => {
    const assessment = compare({ publishedAt: new Date(NOW - 7 * MS_PER_DAY).toISOString() });

    const finding = findingsOf(assessment, "release-age")[0];
    expect(finding?.outcome).toBe("clear");
    expect(finding?.message).toContain("7 days ago");
  });

  it("honours a configured minimum larger than the default", () => {
    const assessment = assessTrust(
      { name: "left-pad", from: view("1.0.0"), to: view("1.0.1", { publishedAt: OLD_RELEASE }) },
      {
        minimumAge: { status: "configured", days: 90 },
        exceptions: { status: "read", releases: [] },
        now: NOW,
        registryUrl: REGISTRY,
      },
    );

    expect(findingsOf(assessment, "release-age")[0]?.outcome).toBe("review");
    expect(findingsOf(assessment, "release-age")[0]?.message).toContain("90 days");
  });

  it("waives only the age rule for an urgent exception, and says the waiver happened", () => {
    const assessment = assessTrust(
      { name: "left-pad", from: view("1.0.0"), to: view("1.0.1", { publishedAt: NEW_RELEASE }) },
      {
        minimumAge: { status: "configured", days: DEFAULT_MIN_RELEASE_AGE_DAYS },
        exceptions: { status: "read", releases: ["left-pad@1.0.1"] },
        now: NOW,
        registryUrl: REGISTRY,
      },
    );

    expect(findingsOf(assessment, "release-age")[0]?.outcome).toBe("clear");
    expect(assessment.waivers).toEqual([{ name: "left-pad", version: "1.0.1" }]);
    expect(findingsOf(assessment, "release-age")[0]?.message).toContain(
      "Only the age rule is waived",
    );
  });

  it("does not let an exception for one release cover another", () => {
    const assessment = assessTrust(
      { name: "left-pad", from: view("1.0.0"), to: view("1.0.2", { publishedAt: NEW_RELEASE }) },
      {
        minimumAge: { status: "configured", days: DEFAULT_MIN_RELEASE_AGE_DAYS },
        exceptions: { status: "read", releases: ["left-pad@1.0.1"] },
        now: NOW,
        registryUrl: REGISTRY,
      },
    );

    expect(assessment.waivers).toEqual([]);
    expect(findingsOf(assessment, "release-age")[0]?.outcome).toBe("review");
  });

  it("still refuses an urgent release that also added an install script", () => {
    const assessment = assessTrust(
      {
        name: "left-pad",
        from: view("1.0.0"),
        to: view("1.0.1", {
          publishedAt: NEW_RELEASE,
          installScripts: new Map([["postinstall", "node install.js"]]),
        }),
      },
      {
        minimumAge: { status: "configured", days: DEFAULT_MIN_RELEASE_AGE_DAYS },
        exceptions: { status: "read", releases: ["left-pad@1.0.1"] },
        now: NOW,
        registryUrl: REGISTRY,
      },
    );

    // The age rule is waived and recorded...
    expect(assessment.waivers).toEqual([{ name: "left-pad", version: "1.0.1" }]);
    // ...but the script is a review regardless: an exception is not a blanket pass.
    expect(findingsOf(assessment, "install-script")[0]?.outcome).toBe("review");
    expect(assessment.findings.some((finding) => finding.outcome === "review")).toBe(true);
  });

  it("reports a release with no published date as unknown, never as old enough", () => {
    const assessment = compare({ publishedAt: undefined });

    const finding = findingsOf(assessment, "release-age")[0];
    expect(finding?.outcome).toBe("unknown");
    expect(finding?.reasons.join(" ")).toContain("no publish time");
  });

  it("reports an unparseable published date as unknown", () => {
    const assessment = compare({ publishedAt: "sometime last spring" });

    expect(findingsOf(assessment, "release-age")[0]?.outcome).toBe("unknown");
  });

  it("refuses to fall back to the default when the minimum age is not usable", () => {
    const assessment = assessTrust(
      { name: "left-pad", from: view("1.0.0"), to: view("1.0.1") },
      {
        minimumAge: {
          status: "invalid",
          reason: 'FLAMA_MIN_RELEASE_AGE_DAYS must be a whole number of days, got "nine"',
        },
        exceptions: { status: "read", releases: [] },
        now: NOW,
        registryUrl: REGISTRY,
      },
    );

    const finding = findingsOf(assessment, "release-age")[0];
    expect(finding?.outcome).toBe("unknown");
    expect(finding?.reasons.join(" ")).toContain("nine");
  });
});

describe("an ordinary release", () => {
  it("raises no review finding at all", () => {
    const assessment = compare();

    expect(assessment.findings.filter((finding) => finding.outcome === "review")).toEqual([]);
    expect(assessment.findings.filter((finding) => finding.outcome === "unknown")).toEqual([]);
    expect(assessment.waivers).toEqual([]);
  });
});
