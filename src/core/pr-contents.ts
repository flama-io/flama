/**
 * `core/pr-contents.ts` — what a pull request is allowed to contain.
 *
 * Every other check asks "does this new version still work?". This one asks the
 * prior question: **is this a dependency pull request at all?** A PR that also
 * edits `.github/workflows/deploy.yml`, a `Dockerfile` or `src/auth.ts` is no
 * longer a version bump the checks were written for — it is a code change with a
 * version bump attached, and the checks that pass here say nothing about it.
 *
 * So the rule is a small allowlist, and everything else goes to a human:
 *
 * | file                | mergeable when                                        |
 * |---------------------|-------------------------------------------------------|
 * | the lockfile read   | always (it is what the dependency change *is*)        |
 * | `package.json`      | only dependency versions and `overrides` moved        |
 * | `.snyk`             | no ignore rule was added or changed                   |
 * | anything else       | never — review                                        |
 *
 * The allowlist is a constant, not a policy field. A repository may want to
 * merge changes to its workflow files too; that is a decision to widen what a
 * *dependency* PR is allowed to touch, and the least trusted actor in the
 * pipeline is the one asking for it. Widening it is a change to this file.
 *
 * Two more edges this module closes:
 *
 * - **The policy file is not on the list.** A pull request that edits
 *   `.flama.json` is editing the rules it is being judged by, which is
 *   exactly the "loosen my own policy" attack, and it lands in review here.
 * - **"I could not read it" is never a pass.** An unreadable or unparseable
 *   manifest comes back as `unknown`, which the verdict layer treats as review.
 *
 * The comparisons here are pure: they take the text of both sides and say what
 * differs. Reading the two sides is the job of `core/check-pr-contents.ts`.
 */

import { posix } from "node:path";

import { parseSnykFile, type SnykSection } from "./snyk-file.js";

/** The lockfile of a run that names no other: npm's. */
export const DEFAULT_LOCKFILE = "package-lock.json";

/**
 * The files a dependency pull request may touch, by base name, next to the
 * lockfile of the run.
 *
 * Only the lockfile that the run compares may change, told by its path. A
 * repository can hold a second one, of another package manager or of the same
 * one in another folder, and nothing looked at the packages that moved in there.
 *
 * Matched on the base name, so a workspace's `package.json` counts: the field
 * rule below is what keeps a workspace manifest honest.
 */
export const MERGEABLE_FILE_NAMES: readonly string[] = ["package.json", ".snyk"];

/** The `package.json` fields a pull request may change without a human. */
export const DEPENDENCY_FIELDS: readonly string[] = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
  "overrides",
];

/** Why one file or field stopped the pull request from being mergeable. */
export interface Finding {
  /**
   * `fail` is a finding about the pull request: the comparison ran and the
   * change is outside what may merge. `unknown` is the check being unable to
   * say: the file could not be read or parsed.
   */
  readonly level: "fail" | "unknown";
  readonly detail: string;
}

/** The outcome of comparing one pair of files. */
export interface Comparison {
  readonly findings: readonly Finding[];
  /** What was learned, for the evidence line. */
  readonly notes: readonly string[];
}

/** Whether a path is one of the files a dependency pull request may touch. */
export function isMergeablePath(path: string, lockfile: string = DEFAULT_LOCKFILE): boolean {
  return isComparedLockfile(path, lockfile) || MERGEABLE_FILE_NAMES.includes(baseName(path));
}

/** Whether a changed file is the lockfile the run compares; `./` in front is the same path. */
export function isComparedLockfile(path: string, lockfile: string): boolean {
  return path === posix.normalize(lockfile);
}

/** Lockfiles that hold packages: one that changed and was not compared needs its own run. */
const LOCKFILE_NAMES: readonly string[] = [
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "uv.lock",
  "packages.lock.json",
];

/** Why a changed file keeps the pull request from merging without a person. */
export function describeOutside(path: string, lockfile: string): string {
  return LOCKFILE_NAMES.includes(baseName(path))
    ? `${path} changed too, and nothing looked at its packages: this run compared ${lockfile}`
    : `${path} is not a file a dependency pull request may change`;
}

/** Splits the changed files into the mergeable ones and everything else. */
export function classifyFiles(
  paths: readonly string[],
  lockfile: string = DEFAULT_LOCKFILE,
): {
  mergeable: readonly string[];
  outside: readonly string[];
} {
  const mergeable: string[] = [];
  const outside: string[] = [];
  for (const path of paths) {
    (isMergeablePath(path, lockfile) ? mergeable : outside).push(path);
  }
  return { mergeable, outside };
}

/** Compares two `package.json` files: the base copy and the pull request's. */
export function compareManifest(
  path: string,
  baseText: string | undefined,
  headText: string | undefined,
): Comparison {
  const name = baseName(path);
  if (baseText === undefined && headText === undefined) {
    return { findings: [], notes: [] };
  }
  if (headText === undefined) {
    return {
      findings: [{ level: "fail", detail: `the pull request deletes ${path}` }],
      notes: [],
    };
  }
  if (baseText === undefined) {
    return {
      findings: [
        {
          level: "fail",
          detail: `${path} does not exist on the base branch: a pull request that adds a manifest is not a version bump`,
        },
      ],
      notes: [],
    };
  }
  const base = parseJson(baseText, path);
  const head = parseJson(headText, path);
  if (!base.ok || !head.ok) {
    const broken = base.ok ? (head.ok ? undefined : head.reason) : base.reason;
    return {
      findings: [
        {
          level: "unknown",
          detail: `${path} could not be read, so what changed in it cannot be told: ${broken}`,
        },
      ],
      notes: [],
    };
  }
  return compareManifestValues(name, base.value, head.value);
}

/** Compares two parsed manifests field by field. */
function compareManifestValues(name: string, base: unknown, head: unknown): Comparison {
  if (!isRecord(base) || !isRecord(head)) {
    return {
      findings: [
        {
          level: "unknown",
          detail: `${name} is not a JSON object on both sides, so the change inside it cannot be compared`,
        },
      ],
      notes: [],
    };
  }
  const findings: Finding[] = [];
  const notes: string[] = [];
  const keys = new Set([...Object.keys(base), ...Object.keys(head)]);
  for (const key of [...keys].sort()) {
    const before = base[key];
    const after = head[key];
    if (sameValue(before, after)) {
      continue;
    }
    if (!DEPENDENCY_FIELDS.includes(key)) {
      findings.push({
        level: "fail",
        detail: `${name} changes "${key}", which is not a dependency version or an override: ${summarise(before)} → ${summarise(after)}`,
      });
      continue;
    }
    notes.push(`${name} changes ${changedDependencyNames(key, before, after).join(", ") || key}`);
  }
  return { findings, notes };
}

/** The dependency names a changed dependency section touches. */
function changedDependencyNames(field: string, before: unknown, after: unknown): string[] {
  if (!isRecord(before) || !isRecord(after)) {
    return [field];
  }
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changed: string[] = [];
  for (const name of [...names].sort()) {
    if (!sameValue(before[name], after[name])) {
      changed.push(name);
    }
  }
  return changed;
}

/** Compares two `.snyk` files: the base copy and the pull request's. */
export function compareSnyk(
  path: string,
  baseText: string | undefined,
  headText: string | undefined,
): Comparison {
  const base = baseText === undefined ? undefined : parseSnykFile(baseText);
  const head = parseSnykFile(headText ?? "");
  if (base !== undefined && !base.ok) {
    return { findings: [unreadable(path, base.reason)], notes: [] };
  }
  if (!head.ok) {
    return { findings: [unreadable(path, head.reason)], notes: [] };
  }
  const baseSections = base?.ok ? base.file.sections : new Map<string, readonly SnykSection[]>();
  const findings: Finding[] = [];
  const notes: string[] = [];

  for (const [section, entries] of head.file.sections) {
    const before = baseSections.get(section) ?? [];
    const added = addedRules(before, entries);
    if (added.length === 0) {
      continue;
    }
    if (section === "ignore") {
      findings.push({
        level: "fail",
        detail: `the pull request adds an ignore rule to ${path}: ${added.join(", ")} — a rule that silences a vulnerability is a decision for a human`,
      });
      continue;
    }
    findings.push({
      level: "fail",
      detail: `the pull request adds the "${section}" section to ${path}, which is not a rule it may add on its own: ${added.join(", ")}`,
    });
  }

  // A section the base had and the pull request dropped is a *removal*, which
  // tightens the policy; note it rather than block on it.
  for (const [section, entries] of baseSections) {
    if (!head.file.sections.has(section) && entries.length > 0) {
      notes.push(`${path} drops the "${section}" section (${entries.length} rules)`);
    }
  }
  if (notes.length === 0) {
    notes.push(`${path} adds no ignore rule`);
  }
  return { findings, notes };
}

/** The rule ids the head has and the base does not, plus changed ones. */
function addedRules(before: readonly SnykSection[], after: readonly SnykSection[]): string[] {
  const previous = new Map(before.map((entry) => [entry.id, entry.text]));
  const added: string[] = [];
  for (const entry of after) {
    const was = previous.get(entry.id);
    if (was === undefined) {
      added.push(entry.id);
    } else if (was !== entry.text) {
      // A changed rule can extend an expiry or widen a patch: same attack.
      added.push(`${entry.id} (changed)`);
    }
  }
  return added;
}

/** The finding for a file that could not be read. */
function unreadable(path: string, reason: string): Finding {
  return {
    level: "unknown",
    detail: `${path} could not be read, so whether it adds an ignore rule cannot be told: ${reason}`,
  };
}

/** Parses JSON, reporting why it is not. */
function parseJson(
  text: string,
  path: string,
): { ok: true; value: unknown } | { ok: false; reason: string } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `${path} is not valid JSON (${message})` };
  }
}

/** Whether a value is a plain object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Compares two JSON values, ignoring the order of the keys inside an object.
 *
 * Key order carries no meaning in a manifest, and treating a re-ordered file as
 * a change would send ordinary tooling churn to a human.
 */
export function sameValue(before: unknown, after: unknown): boolean {
  if (before === after) {
    return true;
  }
  if (Array.isArray(before) || Array.isArray(after)) {
    if (!Array.isArray(before) || !Array.isArray(after) || before.length !== after.length) {
      return false;
    }
    return before.every((entry, index) => sameValue(entry, after[index]));
  }
  if (isRecord(before) && isRecord(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    return [...keys].every((key) => sameValue(before[key], after[key]));
  }
  return false;
}

/** Shortens a value for a finding a human has to read. */
function summarise(value: unknown): string {
  if (value === undefined) {
    return "absent";
  }
  if (isRecord(value)) {
    return `an object with ${Object.keys(value).length} keys`;
  }
  if (Array.isArray(value)) {
    return `a list of ${value.length}`;
  }
  const text = JSON.stringify(value) ?? String(value);
  return text.length <= 60 ? text : `${text.slice(0, 60)}…`;
}

/** The last path segment. */
export function baseName(path: string): string {
  const trimmed = path.replace(/\\/g, "/");
  const at = trimmed.lastIndexOf("/");
  return at === -1 ? trimmed : trimmed.slice(at + 1);
}
