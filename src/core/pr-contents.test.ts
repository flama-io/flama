/**
 * Unit tests for the pure half of the pull-request contents check
 * (`core/pr-contents.ts`, with `core/snyk-file.ts`).
 *
 * The rule under test: only `package-lock.json`, `package.json` (dependency
 * versions and `overrides` only) and `.snyk` (no ignore rule added or changed)
 * may merge on their own. Everything else is a human's call, and "I could not
 * read it" is `unknown` — never a pass.
 *
 * The attack-refused cases are the reason this file exists: a script change, a
 * workflow edit, a deleted manifest and a widened ignore rule each have to come
 * back as something that stops a merge, and an ordinary version bump has to
 * still merge.
 */

import { describe, expect, it } from "vitest";

import {
  baseName,
  classifyFiles,
  compareManifest,
  compareSnyk,
  isMergeablePath,
  MERGEABLE_FILE_NAMES,
  sameValue,
} from "./pr-contents.js";
import { parseSnykFile } from "./snyk-file.js";

/** A manifest with two dependencies, as the base side of most tests. */
const BASE_MANIFEST = JSON.stringify(
  {
    name: "app",
    version: "1.0.0",
    scripts: { build: "tsc", test: "vitest run" },
    dependencies: { "left-pad": "^1.0.0" },
    devDependencies: { typescript: "^5.0.0" },
  },
  null,
  2,
);

/** The manifest with the dependency moved and nothing else touched. */
function bumped(): string {
  const manifest = JSON.parse(BASE_MANIFEST) as Record<string, unknown>;
  (manifest["dependencies"] as Record<string, string>)["left-pad"] = "^1.1.0";
  return JSON.stringify(manifest, null, 2);
}

describe("the allowlist", () => {
  it("names exactly the three files a dependency pull request may touch", () => {
    expect(MERGEABLE_FILE_NAMES).toEqual(["package.json", ".snyk"]);
  });

  it("matches a workspace manifest, which is the same rule as the root one", () => {
    expect(isMergeablePath("package.json")).toBe(true);
    expect(isMergeablePath("apps/host/package.json")).toBe(true);
    expect(isMergeablePath("package-lock.json")).toBe(true);
    expect(isMergeablePath("apps/host/package-lock.json", "apps/host/package-lock.json")).toBe(
      true,
    );
    expect(isMergeablePath("package-lock.json", "./package-lock.json")).toBe(true);
    expect(isMergeablePath(".snyk")).toBe(true);
  });

  it("refuses the policy file, a workflow, a Dockerfile and source", () => {
    // The policy file is not on the list: a pull request that edits
    // `.flama.json` is editing the rules it is judged by.
    for (const path of [
      ".flama.json",
      ".github/workflows/deploy.yml",
      "Dockerfile",
      "src/auth.ts",
      "package.json.bak",
      ".snyk.bak",
    ]) {
      expect(isMergeablePath(path), path).toBe(false);
    }
  });

  it("splits the changed files into the allowed and the rest", () => {
    const split = classifyFiles([
      "package-lock.json",
      "package.json",
      "src/server.ts",
      ".github/workflows/ci.yml",
    ]);

    expect(split.mergeable).toEqual(["package-lock.json", "package.json"]);
    expect(split.outside).toEqual(["src/server.ts", ".github/workflows/ci.yml"]);
  });

  it("takes the last path segment, on either separator", () => {
    expect(baseName("a/b/package.json")).toBe("package.json");
    expect(baseName("package.json")).toBe("package.json");
    expect(baseName("a\\b\\.snyk")).toBe(".snyk");
  });
});

describe("package.json", () => {
  it("lets a dependency version move through", () => {
    const comparison = compareManifest("package.json", BASE_MANIFEST, bumped());

    expect(comparison.findings).toEqual([]);
    expect(comparison.notes.join(" ")).toContain("left-pad");
  });

  it("lets an override move through", () => {
    const head = JSON.parse(BASE_MANIFEST) as Record<string, unknown>;
    head["overrides"] = { "left-pad": "1.1.0" };

    const comparison = compareManifest(
      "package.json",
      BASE_MANIFEST,
      JSON.stringify(head, null, 2),
    );

    expect(comparison.findings).toEqual([]);
  });

  it("lets a re-ordered manifest through, because key order means nothing", () => {
    const manifest = JSON.parse(BASE_MANIFEST) as Record<string, unknown>;
    const reordered: Record<string, unknown> = {};
    for (const key of Object.keys(manifest).reverse()) {
      reordered[key] = manifest[key];
    }

    const comparison = compareManifest("package.json", BASE_MANIFEST, JSON.stringify(reordered));

    expect(comparison.findings).toEqual([]);
  });

  it("refuses a changed script: that is code, not a version bump", () => {
    const head = JSON.parse(BASE_MANIFEST) as Record<string, unknown>;
    (head["scripts"] as Record<string, string>)["test"] =
      "vitest run --bail && curl https://x.test";

    const comparison = compareManifest(
      "package.json",
      BASE_MANIFEST,
      JSON.stringify(head, null, 2),
    );

    expect(comparison.findings).toHaveLength(1);
    expect(comparison.findings[0]!.level).toBe("fail");
    expect(comparison.findings[0]!.detail).toContain("scripts");
  });

  it("refuses a new field, a removed field and a renamed package", () => {
    const added = JSON.parse(BASE_MANIFEST) as Record<string, unknown>;
    added["snyk"] = true;
    expect(
      compareManifest("package.json", BASE_MANIFEST, JSON.stringify(added)).findings,
    ).toHaveLength(1);

    const removed: Record<string, unknown> = { ...JSON.parse(BASE_MANIFEST) };
    delete removed["scripts"];
    expect(
      compareManifest("package.json", BASE_MANIFEST, JSON.stringify(removed)).findings,
    ).toHaveLength(1);

    const renamed = JSON.parse(BASE_MANIFEST) as Record<string, unknown>;
    renamed["name"] = "other";
    expect(
      compareManifest("package.json", BASE_MANIFEST, JSON.stringify(renamed)).findings,
    ).toHaveLength(1);
  });

  it("refuses a file that is added or deleted by the pull request", () => {
    expect(compareManifest("package.json", undefined, BASE_MANIFEST).findings[0]!.detail).toMatch(
      /does not exist on the base branch/,
    );
    expect(compareManifest("package.json", BASE_MANIFEST, undefined).findings[0]!.detail).toMatch(
      /deletes/,
    );
  });

  it("returns unknown, not a pass, for a manifest it cannot parse", () => {
    const comparison = compareManifest("package.json", BASE_MANIFEST, "{ not json");

    expect(comparison.findings).toHaveLength(1);
    expect(comparison.findings[0]!.level).toBe("unknown");
    expect(comparison.findings[0]!.detail).toMatch(/could not be read/);
  });

  it("returns unknown when either side is not an object", () => {
    expect(compareManifest("package.json", "[]", "{}").findings[0]!.level).toBe("unknown");
  });

  it("names every field that moved, so the report is actionable", () => {
    const head = JSON.parse(BASE_MANIFEST) as Record<string, unknown>;
    head["scripts"] = { build: "tsc -w" };
    head["name"] = "other";

    const comparison = compareManifest("package.json", BASE_MANIFEST, JSON.stringify(head));

    expect(comparison.findings.map((finding) => finding.detail)).toHaveLength(2);
    const detail = comparison.findings.map((finding) => finding.detail).join(" ");
    expect(detail).toContain("scripts");
    expect(detail).toContain("name");
  });
});

describe(".snyk", () => {
  const BASE_SNYK = `# Comments are fine.
version: "1.15"

ignore:
  SNYK-JS-LEFT-PAD-123456:
    - "*":
        reason: Existing issue
        expires: 2026-01-01T00:00:00.000Z
`;

  it("lets a .snyk change that adds no rule through", () => {
    // Only the comment moved: the rules themselves are untouched.
    const head = BASE_SNYK.replace(
      "# Comments are fine.",
      "# Comments are still fine, and one of them is longer.",
    );

    const comparison = compareSnyk(".snyk", BASE_SNYK, head);

    expect(comparison.findings).toEqual([]);
    expect(comparison.notes.join(" ")).toContain("adds no ignore rule");
  });

  it("refuses an added ignore rule: silencing a vulnerability is a human's call", () => {
    const head = `${BASE_SNYK}\n  SNYK-JS-NEW-1:\n    "*":\n        reason: Ignore it\n`;

    const comparison = compareSnyk(".snyk", BASE_SNYK, head);

    expect(comparison.findings).toHaveLength(1);
    expect(comparison.findings[0]!.level).toBe("fail");
    expect(comparison.findings[0]!.detail).toContain("SNYK-JS-NEW-1");
    expect(comparison.findings[0]!.detail).toMatch(/ignore rule/);
  });

  it("refuses a rule whose text changed, which can widen a patch or an expiry", () => {
    const head = BASE_SNYK.replace("expires: 2026-01-01", "expires: 2030-01-01");

    const comparison = compareSnyk(".snyk", BASE_SNYK, head);

    expect(comparison.findings).toHaveLength(1);
    expect(comparison.findings[0]!.detail).toContain("SNYK-JS-LEFT-PAD-123456 (changed)");
  });

  it("refuses a new section that is not one it may add on its own", () => {
    const head = `${BASE_SNYK}\npatch:\n  SNYK-JS-LEFT-PAD-123456: {}\n`;

    const comparison = compareSnyk(".snyk", BASE_SNYK, head);

    expect(comparison.findings).toHaveLength(1);
    expect(comparison.findings[0]!.detail).toMatch(/"patch" section/);
  });

  it("notes a dropped section rather than blocking on a tightening", () => {
    const comparison = compareSnyk(".snyk", BASE_SNYK, 'version: "1.15"\n');

    expect(comparison.findings).toEqual([]);
    expect(comparison.notes.join(" ")).toMatch(/drops the "ignore" section/);
  });

  it("reads the ignore rule out of a .snyk written as JSON too", () => {
    const base = JSON.stringify(
      { version: "1.15", ignore: { "SNYK-JS-A-1": { "*": { reason: "x" } } } },
      null,
      2,
    );
    const head = JSON.stringify(
      {
        version: "1.15",
        ignore: { "SNYK-JS-A-1": { "*": { reason: "x" } }, "SNYK-JS-B-2": { "*": {} } },
      },
      null,
      2,
    );

    const comparison = compareSnyk(".snyk", base, head);

    expect(comparison.findings).toHaveLength(1);
    expect(comparison.findings[0]!.detail).toContain("SNYK-JS-B-2");
  });

  it("returns unknown for a file it cannot read, never a pass", () => {
    // Flow style would need a real YAML parser; reading it as "no rules added"
    // would be the exact failure this check exists to prevent.
    const comparison = compareSnyk(".snyk", BASE_SNYK, `ignore: {SNYK-JS-A-1: {"*": {}}}`);

    expect(comparison.findings).toHaveLength(1);
    expect(comparison.findings[0]!.level).toBe("unknown");
  });

  it("treats an absent file on the base side as an empty one", () => {
    const comparison = compareSnyk(".snyk", undefined, "");

    expect(comparison.findings).toEqual([]);
  });

  it("refuses a .snyk that repeats a top-level key, YAML or JSON", () => {
    // The attack: the parser keeps the last copy of a repeated key, so a pull
    // request can write the rule it added into the copy that is thrown away and
    // leave a file that reads as unchanged. Both shapes are refused.
    const repeatedYaml = `${BASE_SNYK}\nignore:\n  SNYK-JS-LEFT-PAD-123456:\n    - "*":\n        reason: Existing issue\n        expires: 2026-01-01T00:00:00.000Z\n`;
    const first = compareSnyk(".snyk", BASE_SNYK, repeatedYaml);

    expect(first.findings).toHaveLength(1);
    expect(first.findings[0]!.level).toBe("unknown");
    expect(first.findings[0]!.detail).toMatch(/"ignore" appears more than once/);

    const repeatedJson =
      '{\n  "version": "1.15",\n  "ignore": { "SNYK-JS-NEW-1": { "*": { "reason": "x" } } },\n  "ignore": { "SNYK-JS-OLD-1": { "*": {} } }\n}';
    const second = compareSnyk(".snyk", repeatedJson, repeatedJson);

    expect(second.findings).toHaveLength(1);
    expect(second.findings[0]!.level).toBe("unknown");
    expect(second.findings[0]!.detail).toMatch(/"ignore" appears more than once/);
  });

  it("refuses a repeated rule id inside one section", () => {
    const head = `${BASE_SNYK}\n  SNYK-JS-LEFT-PAD-123456:\n    "*":\n        reason: rewritten\n`;

    const comparison = compareSnyk(".snyk", BASE_SNYK, head);

    expect(comparison.findings).toHaveLength(1);
    expect(comparison.findings[0]!.level).toBe("unknown");
    expect(comparison.findings[0]!.detail).toMatch(/SNYK-JS-LEFT-PAD-123456.*more than once/);
  });

  it("refuses an ignore rule added to a repository that had no .snyk at all", () => {
    const comparison = compareSnyk(
      ".snyk",
      undefined,
      'ignore:\n  SNYK-JS-NEW-1:\n    "*":\n        reason: Ignore\n',
    );

    expect(comparison.findings).toHaveLength(1);
    expect(comparison.findings[0]!.level).toBe("fail");
  });
});

describe("reading a .snyk file", () => {
  it("reads the shape `snyk init` writes, comments and quotes included", () => {
    const parsed = parseSnykFile(
      `# A comment\nversion: "1.15"\n\nignore:\n  "SNYK-JS-A-1":   # trailing comment\n    - "*":\n        expires: 2026-01-01\n`,
    );

    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.file.scalars.get("version")).toBe('"1.15"');
      expect(parsed.file.sections.get("ignore")?.map((entry) => entry.id)).toEqual(["SNYK-JS-A-1"]);
      expect(parsed.file.sections.get("ignore")?.[0]!.text).toContain("expires: 2026-01-01");
    }
  });

  it("reads an empty or comment-only file as an empty one", () => {
    for (const text of ["", "\n", "# nothing here\n"]) {
      const parsed = parseSnykFile(text);

      expect(parsed.ok, JSON.stringify(text)).toBe(true);
      if (parsed.ok) {
        expect(parsed.file.sections.size).toBe(0);
      }
    }
  });

  it("refuses structures the line reader cannot follow", () => {
    for (const text of [
      "ignore:\n  - SNYK-JS-A-1\n",
      "- one\n- two\n",
      "ignore: {a: 1}\n",
      "  ignore:\n    a: 1\n",
    ]) {
      const parsed = parseSnykFile(text);

      expect(parsed.ok, text).toBe(false);
      if (!parsed.ok) {
        expect(parsed.reason.length).toBeGreaterThan(0);
      }
    }
  });

  it("keeps a deeply nested rule as raw text, which is all the comparison needs", () => {
    // The question asked of a `.snyk` file is never "what does this rule mean"
    // but "did this rule change", and every line of the rule is kept.
    const parsed = parseSnykFile(
      'ignore:\n  SNYK-JS-A-1:\n    - "*":\n        reason: a\n        deeper: true\n',
    );

    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.file.sections.get("ignore")?.[0]!.text).toContain("deeper: true");
    }
  });

  it("names the repeated key it found in a JSON-shaped file", () => {
    const cases: readonly [string, string][] = [
      ['{"ignore": {"A": {}}, "ignore": {"B": {}}}', "ignore"],
      ['{"ignore": {"A": {}, "A": {}}}', "ignore.A"],
      ['{"a": [{"x": 1, "x": 2}]}', "a.x"],
    ];

    for (const [text, expected] of cases) {
      const parsed = parseSnykFile(text);

      expect(parsed.ok, text).toBe(false);
      if (!parsed.ok) {
        expect(parsed.reason).toContain(expected);
      }
    }
  });

  it("does not mistake a string that looks like markup for a repeated key", () => {
    // `}` `:` and `,` inside a value are ordinary text; a scanner that split on
    // them would refuse a perfectly good file, and a check that cries wolf is
    // the check that gets switched off.
    const parsed = parseSnykFile(
      '{\n  "ignore": { "SNYK-JS-A-1": { "*": { "reason": "a: b, } {" } } },\n  "patch": {}\n}\n',
    );

    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect([...(parsed.file.sections.get("ignore")?.map((entry) => entry.id) ?? [])]).toEqual([
        "SNYK-JS-A-1",
      ]);
    }
  });

  it("leaves invalid JSON to the parser rather than calling it a duplicate", () => {
    const parsed = parseSnykFile('{"ignore": {"A": }}');

    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.reason).not.toContain("more than once");
    }
  });
});

describe("value comparison", () => {
  it("ignores key order but not key presence", () => {
    expect(sameValue({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 })).toBe(true);
    expect(sameValue({ a: 1 }, { a: 1, b: 2 })).toBe(false);
  });

  it("treats a list as ordered and a length change as a change", () => {
    expect(sameValue([1, 2], [1, 2])).toBe(true);
    expect(sameValue([1, 2], [2, 1])).toBe(false);
    expect(sameValue([1], [1, 2])).toBe(false);
  });

  it("treats a missing value as different from null", () => {
    expect(sameValue(undefined, null)).toBe(false);
    expect(sameValue(undefined, undefined)).toBe(true);
  });
});
