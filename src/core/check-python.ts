/**
 * What an upgrade of a Python package does to the project, from the source of both
 * versions.
 *
 * `app-usage` follows every use in the project's files through the old and the new
 * version: a name that is gone, a call that no longer fits. `api-surface` compares
 * what the package offers to everybody. The Python helper finds the facts and runs
 * nothing (`python-facts.ts`); this module decides what they mean.
 *
 * A place where the source does not tell stays `unknown`, with the place named. It
 * is never counted as fine.
 */

import { readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { unknown, type CheckContext } from "./checks.js";
import { gitWorkingFiles } from "./git.js";
import type { PackageChange } from "./lockfile-diff.js";
import {
  comparePython,
  comparePythonApi,
  type PythonApi,
  type PythonComparison,
  type PythonVersions,
} from "./python-facts.js";
import type { CheckFinding, CheckResult } from "../types.js";

/** Both versions of a changed package as unpacked folders, or why there are none. */
export type PythonPackages =
  | ({
      readonly ok: true;
      /** The other installed packages that depend on it, unpacked. Absent when nobody looked for them. */
      readonly users?: readonly PythonUser[];
      /** Packages that depend on it and could not be unpacked, each as a sentence. */
      readonly missing?: readonly string[];
    } & PythonVersions)
  | {
      readonly ok: false;
      readonly reason: string;
    };

export interface PythonUser {
  readonly name: string;
  readonly folder: string;
}

/** Gets both versions without running or building them. The caller of the check removes them. */
export type PythonPackageSource = (
  change: PackageChange,
  context: CheckContext,
) => Promise<PythonPackages>;

/** How many places or names one report line lists. */
const SHOWN = 5;

/** How many places one finding lists. */
const PLACES = 20;

const plural = (count: number, one: string): string =>
  `${String(count)} ${one}${count === 1 ? "" : "s"}`;

function shortList(items: readonly string[]): string {
  const rest = items.length - SHOWN;
  return items.slice(0, SHOWN).join(", ") + (rest > 0 ? ` and ${String(rest)} more` : "");
}

/** Follows the project's own use of the package through both versions. */
export async function checkPythonUsage(
  context: CheckContext,
  packages: PythonPackages,
): Promise<CheckResult> {
  const { change, cwd } = context;
  if (!packages.ok) return unknown("app-usage", packages.reason, [packages.reason]);
  const files = await gitWorkingFiles(cwd);
  if (!files.ok) {
    return unknown("app-usage", "git could not list the project's files", [files.detail]);
  }
  const sources = files.value.filter((file) => file.endsWith(".py")).map((file) => join(cwd, file));
  const answer = await comparePython({
    before: packages.before,
    after: packages.after,
    sources,
  });
  if (!answer.ok) return unknown("app-usage", answer.reason, [answer.reason]);
  return usageResult(change, cwd, answer.facts);
}

/** What the facts about the project's use mean. */
export function usageResult(
  change: PackageChange,
  cwd: string,
  facts: PythonComparison,
): CheckResult {
  const at = ({ file, line }: { file: string; line: number }): string =>
    `${relative(cwd, file).split(sep).join("/")}:${String(line)}`;
  const finding = (
    status: CheckFinding["status"],
    kind: string,
    message: string,
    place: { file: string; line: number },
    reasons: readonly string[] = [],
  ): CheckFinding => ({ status, kind, message, locations: [at(place)], reasons });

  const findings: CheckFinding[] = [];
  for (const one of facts.breaks) {
    if (one.expected) {
      findings.push(
        finding("information", one.kind, `${one.message}; the project handles that there`, one),
      );
    } else if (one.sure) {
      findings.push(finding("breaking", one.kind, one.message, one));
    } else {
      findings.push(
        finding("unknown", one.kind, `${one.message}, as far as the source shows`, one, [
          "something in between, such as a decorator, could make it work after all",
        ]),
      );
    }
  }
  // The same question at many places is one question.
  const questions = new Map<string, PythonComparison["notKnown"][number][]>();
  for (const one of facts.notKnown) {
    const key = JSON.stringify([one.about, one.name, one.reason]);
    const same = questions.get(key);
    if (same === undefined) questions.set(key, [one]);
    else same.push(one);
  }
  for (const places of questions.values()) {
    const [one] = places;
    if (one === undefined) continue;
    const what = one.about === "name" ? "is still there" : "still fits";
    const more = places.length - PLACES;
    findings.push({
      status: "unknown",
      kind: one.about,
      message:
        `whether ${one.name} ${what} is not known: ${one.reason}` +
        (more > 0 ? ` (and ${plural(more, "more place")})` : ""),
      locations: places.slice(0, PLACES).map(at),
      reasons: [one.reason],
    });
  }
  for (const one of facts.changed) {
    findings.push(
      finding(
        "information",
        one.kind,
        one.kind === "default"
          ? `${one.name} is called without a value whose default changed: ${one.before} is now ${one.after}`
          : `${one.name} takes its arguments in another order: what went to ${one.before} now goes to ${one.after}`,
        one,
      ),
    );
  }
  for (const one of facts.obsolete) {
    findings.push(finding("information", "deprecated", `${one.name} is deprecated now`, one));
  }
  for (const file of facts.notRead) {
    findings.push({
      status: "unknown",
      kind: "source",
      message: `${relative(cwd, file).split(sep).join("/")} could not be read as Python`,
      locations: [],
      reasons: ["it is not valid for the Python on this machine"],
    });
  }

  const step = `${change.name} ${change.fromVersion ?? "?"} -> ${change.toVersion ?? "?"}`;
  const breaking = findings.filter((one) => one.status === "breaking");
  const open = findings.filter((one) => one.status === "unknown");
  const uses = facts.uses.reduce((sum, one) => sum + one.count, 0);
  const imported = uses > 0 || facts.breaks.length > 0 || facts.notKnown.length > 0;
  const base = { check: "app-usage", category: "compatibility", findings, imported } as const;
  if (breaking.length > 0) {
    const places = breaking.map((one) => `${one.message} (${one.locations.join()})`);
    return {
      ...base,
      status: "fail",
      evidence: `${step} breaks ${plural(breaking.length, "place")} in the project: ${shortList(places)}`,
    };
  }
  if (open.length > 0) {
    return {
      ...base,
      status: "unknown",
      evidence: `${step}: no break found, but ${plural(open.length, "question")} about its use ${open.length === 1 ? "is" : "are"} open`,
      reasons: open
        .slice(0, SHOWN)
        .map(
          (one) =>
            `${one.message}${one.locations[0] === undefined ? "" : ` (${one.locations[0]})`}`,
        ),
    };
  }
  return {
    ...base,
    status: "pass",
    evidence: imported
      ? `${plural(uses, "use")} of ${change.name} in ${plural(facts.files, "file")}: every name is still there and every call still fits`
      : `none of the project's ${plural(facts.files, "Python file")} uses ${change.name}`,
  };
}

/** Compares what the package offers, and follows the other installed packages that use it. */
export async function checkPythonApi(
  { change }: CheckContext,
  packages: PythonPackages,
): Promise<CheckResult> {
  if (!packages.ok) return unknown("api-surface", packages.reason, [packages.reason]);
  const { before, after, users, missing = [] } = packages;
  const api = await comparePythonApi({ before, after });
  if (!api.ok) return unknown("api-surface", api.reason, [api.reason]);
  if (users === undefined) return apiResult(change, api.facts);
  const read: PythonUserFacts[] = [];
  for (const user of users) {
    const sources = pythonFiles(user.folder);
    if (sources.length === 0) continue;
    const answer = await comparePython({ before, after, sources });
    if (!answer.ok) {
      return unknown("api-surface", `${user.name}: ${answer.reason}`, [answer.reason]);
    }
    read.push({ ...user, facts: answer.facts });
  }
  return apiResult(change, api.facts, { read, missing });
}

/** What the upgrade does to another installed package. */
export interface PythonUserFacts extends PythonUser {
  readonly facts: PythonComparison;
}

/** A package's own source, without the tests that some packages install. */
function pythonFiles(folder: string): string[] {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".py"))
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((file) => !/(?:^|[\\/])tests?[\\/]/u.test(relative(folder, file)))
    .sort();
}

/** What the facts about the package's API mean. Without `users`, nobody looked at the other packages. */
export function apiResult(
  change: PackageChange,
  api: PythonApi,
  users?: { readonly read: readonly PythonUserFacts[]; readonly missing: readonly string[] },
): CheckResult {
  const step = `${change.name} ${change.fromVersion ?? "?"} -> ${change.toVersion ?? "?"}`;
  const removed = api.changes.filter((one) => one.kind === "removed").map((one) => one.name);
  const changed = api.changes.filter((one) => one.kind === "changed").map((one) => one.name);
  const parts = [
    ...(removed.length === 0 ? [] : [`removes ${shortList(removed)}`]),
    ...(changed.length === 0 ? [] : [`changes how ${shortList(changed)} can be called`]),
  ];
  const known = parts.length > 0 ? { knownBreak: true } : {};
  const pass = (evidence: string): CheckResult => ({
    check: "api-surface",
    category: "compatibility",
    status: "pass",
    evidence,
    findings: [],
  });
  if (parts.length === 0 && api.notKnown === 0) {
    return pass(
      `${step} still offers all ${plural(api.before, "public name")}, and they take the same arguments`,
    );
  }
  const what =
    parts.length > 0
      ? `${step} ${parts.join(" and ")}`
      : `${step}: ${String(api.notKnown)} of ${plural(api.before, "public name")} could not be compared`;
  if (users === undefined) {
    return {
      ...unknown("api-surface", what, [
        parts.length > 0
          ? "other installed packages may use them, and Flama did not read those"
          : "the source does not tell what they are, for example in a compiled module",
      ]),
      ...known,
    };
  }

  // Each package is read as if it were the project: what breaks it, breaks the project.
  const results = users.read.map((user) => ({
    user,
    result: usageResult(change, user.folder, user.facts),
  }));
  const findings = results.flatMap(({ user, result }) =>
    (result.findings ?? [])
      .filter((one) => one.status !== "information")
      .map((one) => ({
        ...one,
        message: `${user.name}: ${one.message}`,
        locations: one.locations.map((place) => `${user.name}/${place}`),
      })),
  );
  const breaking = findings.filter((one) => one.status === "breaking");
  if (breaking.length > 0) {
    return {
      check: "api-surface",
      category: "compatibility",
      status: "fail",
      findings,
      evidence: `${step} breaks other installed packages: ${shortList(breaking.map((one) => one.message))}`,
    };
  }
  const open = [...users.missing, ...findings.map((one) => one.message)];
  if (open.length > 0) {
    return {
      ...unknown(
        "api-surface",
        `${what}. Whether other installed packages still fit is not known in ${plural(open.length, "point")}`,
        open.slice(0, SHOWN),
      ),
      ...known,
      findings,
    };
  }
  return pass(
    users.read.length === 0
      ? `${what}, and no other installed package depends on it`
      : `${what}, and ${shortList(users.read.map((one) => one.name))} ${users.read.length === 1 ? "does" : "do"} not need any of that`,
  );
}
