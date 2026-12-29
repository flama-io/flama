/**
 * The type-compile check: the rules for turning a comparison into a verdict.
 *
 * `type-compile-compare.ts` produces the two sides and their diagnostics;
 * `type-compile-cache.ts` makes sure a run only pays for one comparison. This
 * file decides what a reader is told.
 *
 * The rules the verdict is built from:
 * - a **new** error is breaking. It is linked to the changed package whose symbol
 *   the compiler was complaining about, with the old and the new type; an error
 *   that cannot be tied to one package makes **every** changed package breaking,
 *   and says so — pinning it on whichever package was looked at first would be a
 *   guess.
 * - an error that was there **before** the upgrade is reported as `already there`,
 *   as information. It is not this upgrade's doing, and calling it breaking would
 *   be a claim about a change that did not happen.
 * - a **type change that causes no new error** is information: a caller that keeps
 *   compiling can still be quietly receiving a different type.
 * - an app with no TypeScript is a `pass` with a reason, not an `unknown`: there
 *   is nothing to compile, which is not the same as nothing wrong.
 */

import type { TsCompileError } from "./ts-compile.js";
import type { ChangedSymbolType, NewCompileError, TsCompileDiff } from "./ts-compile-diff.js";
import { isPresenceChange, unknown, unversionedChange } from "./checks.js";
import type { CheckFinding, CheckResult } from "../types.js";
import type { CheckContext } from "./checks.js";
import type { TypeCompileComparison, TypeCompileOptions } from "./type-compile-compare.js";
import { typeCompileComparison } from "./type-compile-cache.js";

// ---------------------------------------------------------------------------
// Findings
// ---------------------------------------------------------------------------

/** Where an error or a location points, as `file:line`. */
function where(error: Pick<TsCompileError, "file" | "line">): string {
  return error.line === undefined ? error.file : `${error.file}:${String(error.line)}`;
}

function whereWithColumn(error: Pick<TsCompileError, "file" | "line" | "column">): string {
  return error.column === undefined ? where(error) : `${where(error)}:${String(error.column)}`;
}

/** What a new error says, in one line. */
function errorSentence(error: TsCompileError): string {
  return `${error.message} (${codeSentence(error.code)}) at ${whereWithColumn(error)}`;
}

/**
 * A compiler code the way a reader knows it: `TS2345`, not `2345`.
 *
 * The compiler hands over a number; the `TS` prefix is what every editor, every
 * compiler flag and every search engine uses for it.
 */
function codeSentence(code: string): string {
  return /^\d+$/.test(code) ? `TS${code}` : code;
}

/** What the symbol behind a new error changed from and to, when that is known. */
function symbolSentence(error: NewCompileError): string | undefined {
  if (error.attribution.status !== "attributed") return undefined;
  const change = error.attribution.symbol;
  if (change.oldType === undefined && change.newType === undefined) return undefined;
  const declared = change.declaration === undefined ? "" : `, declared in ${change.declaration}`;
  return `${error.attribution.packageName} changed ${change.name}: ${String(change.oldType ?? "?")} → ${String(change.newType ?? "?")}${declared}`;
}

/** Findings about the errors the upgrade introduced, for one changed package. */
function breakingFindings(diff: TsCompileDiff, packageName: string): CheckFinding[] {
  const wanted = packageName.toLowerCase();
  const findings: CheckFinding[] = [];
  for (const error of diff.newErrors) {
    const attribution = error.attribution;
    const mine =
      attribution.status === "attributed" && attribution.packageName.toLowerCase() === wanted;
    const unattributed = attribution.status === "unattributed";
    if (!mine && !unattributed) continue;
    const reasons: string[] = [];
    const symbol = symbolSentence(error);
    if (symbol !== undefined) reasons.push(symbol);
    // A link made by module specifier is a weaker claim than a resolved symbol, so
    // it says out loud how it was made.
    if (attribution.status === "attributed" && attribution.linkReason !== undefined) {
      reasons.push(attribution.linkReason);
    }
    if (attribution.status === "unattributed") {
      reasons.push(
        attribution.candidates.length > 0
          ? `this error could not be tied to one package: ${attribution.reason} (also involved: ${attribution.candidates.join(", ")})`
          : `this error could not be tied to one package: ${attribution.reason}`,
      );
    }
    if (error.inPackageDeclaration !== undefined) {
      reasons.push(
        `the error is inside ${error.inPackageDeclaration.packageName}'s own declaration (${error.inPackageDeclaration.file})`,
      );
    }
    findings.push({
      status: "breaking",
      kind: "type-compile",
      message: `the upgrade introduced a new TypeScript error: ${errorSentence(error)}`,
      locations: [where(error)],
      reasons,
    });
  }
  return findings;
}

/**
 * Findings that are not this upgrade's doing, for one changed package: the errors
 * that were already there, and the type changes that broke nothing.
 *
 * Both are information. They are listed because a reader comparing error counts
 * needs to see them, and because a type can change without the compiler saying a
 * word about it.
 */
function informationFindings(
  comparison: TypeCompileComparison,
  packageName: string,
): CheckFinding[] {
  const findings: CheckFinding[] = [];
  const diff = comparison.diff;
  if (diff === undefined) return findings;
  const wanted = packageName.toLowerCase();

  for (const error of diff.alreadyThere) {
    findings.push({
      status: "information",
      kind: "type-compile",
      message: `already there: ${errorSentence(error)} — this error is in the app before and after the upgrade, so it is not what the upgrade did`,
      locations: [where(error)],
      reasons: [],
    });
  }

  for (const change of comparison.typeChanges) {
    if (change.packageName.toLowerCase() !== wanted) continue;
    // A symbol that already caused a new error is not a silent type change; it is
    // reported as a break instead, and saying both would say two things.
    if (causedAnError(diff, change)) continue;
    findings.push({
      status: "information",
      kind: "type-compile",
      message: `the type of ${change.name} changed without a new error: ${change.oldType} → ${change.newType}`,
      locations: change.locations,
      reasons: [
        change.declaration === undefined
          ? `${change.packageName} declares ${change.name}`
          : `${change.packageName} declares ${change.name} in ${change.declaration}`,
      ],
    });
  }
  return findings;
}

/**
 * True when a new error is already about this symbol.
 *
 * The candidates of an unattributed error count too: the error could not be tied
 * to one package, and a symbol change that may well be behind it is not "no new
 * error".
 */
function causedAnError(diff: TsCompileDiff, change: ChangedSymbolType): boolean {
  const wanted = `${change.packageName.toLowerCase()}\u0000${change.name.toLowerCase()}`;
  return diff.newErrors.some((error) => {
    const attribution = error.attribution;
    if (attribution.status === "attributed") {
      const symbol = attribution.symbol;
      return (
        symbol.name.toLowerCase() === change.name.toLowerCase() &&
        `${attribution.packageName.toLowerCase()}\u0000${symbol.name.toLowerCase()}` === wanted
      );
    }
    const involved = new Set(attribution.candidates.map((name) => name.toLowerCase()));
    return involved.has(change.packageName.toLowerCase());
  });
}

/**
 * Runs the compile check for one changed package.
 *
 * The comparison underneath runs once per pull request; what differs between
 * packages is only which findings belong to which: the new errors linked to that
 * package, plus every new error that could not be tied to one, which makes every
 * changed package breaking.
 *
 * @param context The registry's context; `cwd` is the app, `baseRef` the baseline.
 * @param options Injection points for tests.
 * @returns One `CheckResult`.
 */
export async function runTypeCompileCheck(
  context: CheckContext,
  options: TypeCompileOptions = {},
): Promise<CheckResult> {
  // An integrity-only bump and the workspace package itself have nothing to
  // compare. A package that came or went does: the project with and without it.
  const guard = isPresenceChange(context.change)
    ? undefined
    : unversionedChange("type-compile", context.change);
  if (guard !== undefined) {
    return guard;
  }

  const comparison = await typeCompileComparison(context, options);
  const { change } = context;

  if (comparison.status === "not-applicable") {
    return {
      check: "type-compile",
      category: "compatibility",
      status: "pass",
      evidence: "this app has no TypeScript, so there is nothing to compile",
      reasons: comparison.reasons,
      findings: [],
    };
  }
  if (comparison.status === "unknown" || comparison.diff === undefined) {
    return unknown(
      "type-compile",
      `the app could not be type-checked on both sides: ${comparison.reasons[0] ?? "the comparison did not run"}`,
      comparison.reasons,
    );
  }

  const diff = comparison.diff;
  const breaking = breakingFindings(diff, change.name);
  const information = informationFindings(comparison, change.name);
  const totals = comparison.totals;
  const preExisting = totals === undefined ? diff.alreadyThere.length : totals.target;

  if (breaking.length > 0) {
    // A break found in a project that could be read is a break, even when a
    // project the app links to could not be read: the report names what was
    // found and says, beside it, which part of the monorepo went unchecked.
    const unread = comparison.unread.length;
    return {
      check: "type-compile",
      category: "compatibility",
      status: "fail",
      evidence: `the upgrade introduced ${String(breaking.length)} new TypeScript error${breaking.length === 1 ? "" : "s"} in this app${unread === 0 ? "" : `, and ${String(unread)} project${unread === 1 ? "" : "s"} of the monorepo could not be read`}`,
      findings: [...breaking, ...information],
    };
  }
  if (comparison.unread.length > 0) {
    // No new error over part of the app is not the same as no new error, so this
    // stays `unknown` and names the projects that went unchecked.
    return unknown(
      "type-compile",
      `the app could not be fully type-checked on both sides: ${comparison.unread[0]?.reason ?? "a project went unchecked"}`,
      [...comparison.unread].map((found) => `${found.file}: ${found.reason}`),
    );
  }
  return {
    check: "type-compile",
    category: "compatibility",
    status: "pass",
    evidence:
      diff.newErrors.length === 0
        ? `no new TypeScript error after the upgrade${preExisting === 0 ? "" : ` (${String(preExisting)} error${preExisting === 1 ? "" : "s"} already there)`}`
        : `${String(diff.newErrors.length)} new TypeScript error${diff.newErrors.length === 1 ? "" : "s"} after the upgrade, none of them linked to ${change.name}`,
    findings: information,
  };
}
