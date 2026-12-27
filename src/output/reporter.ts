/**
 * Human-readable terminal reporter for verification results.
 *
 * Renders a {@link VerificationResult} as a color-coded report:
 * - **safe** upgrades are printed in green with a pass marker — meaning
 *   "no API breakage found", never "upgrade safe", because only the public
 *   API surface was compared;
 * - **unsafe** upgrades in red, followed by a table of breaking changes;
 * - **inconclusive** outcomes in yellow, listing what could not be compared;
 * - **error** outcomes in red with the failure message.
 */

import chalk from "chalk";
import Table from "cli-table3";

import { describeInconclusiveReason } from "../core/inconclusive.js";
import type { BreakingChange, VerificationResult } from "../types.js";

/** Short label and color for a breaking change category. */
function categoryLabel(category: BreakingChange["category"]): string {
  switch (category) {
    case "removed":
      return chalk.red("removed");
    case "modified":
      return chalk.yellow("modified");
    case "renamed":
      return chalk.magenta("renamed");
  }
}

/** The symbol name shown for a change (renames display as `old -> new`). */
function changeSymbol(change: BreakingChange): string {
  if (change.category === "renamed") {
    return `${change.previousName} -> ${change.newName}`;
  }
  return change.symbol;
}

/** A short one-line detail for the changes table. */
function changeDetail(change: BreakingChange): string {
  if (change.description !== undefined && change.description.length > 0) {
    return change.description;
  }
  return change.category;
}

/** Builds the breaking-changes table for unsafe verdicts. */
export function renderChangesTable(changes: readonly BreakingChange[]): string {
  const table = new Table({
    head: [chalk.bold("Category"), chalk.bold("Symbol"), chalk.bold("Kind"), chalk.bold("Details")],
    style: { head: [], border: [] },
  });
  for (const change of changes) {
    table.push([
      categoryLabel(change.category),
      changeSymbol(change),
      change.exportKind,
      changeDetail(change),
    ]);
  }
  return table.toString();
}

/**
 * Renders a verification result as a human-readable, color-coded report.
 *
 * The report is returned as a string (not printed) so callers decide where
 * it goes (stdout, a test buffer, etc.).
 */
export function renderResult(result: VerificationResult): string {
  const header = `${result.packageName} ${result.currentVersion} -> ${result.candidateVersion}`;
  const lines: string[] = [];

  switch (result.verdict.outcome) {
    case "safe": {
      lines.push(chalk.green.bold("✓ No API breakage found: ") + header);
      lines.push(chalk.green("  No breaking changes were detected in the public API surface."));
      if (result.basis === "javascript") {
        lines.push(
          "  Read from its JavaScript: names, parameters and methods, not types or return values.",
        );
      }
      break;
    }
    case "unsafe": {
      const count = result.verdict.breakingChangeCount;
      lines.push(chalk.red.bold("✗ Breaking changes detected: ") + header);
      lines.push(chalk.red(`  ${count} breaking change${count === 1 ? "" : "s"} found.`));
      if (result.breakingChanges.length > 0) {
        lines.push("", renderChangesTable(result.breakingChanges));
      }
      break;
    }
    case "inconclusive": {
      lines.push(chalk.yellow.bold("? Could not verify: ") + header);
      for (const reason of result.verdict.reasons) {
        lines.push(chalk.yellow(`  - ${describeInconclusiveReason(reason)}`));
      }
      lines.push(chalk.yellow("  This is not a pass: part of the API was not compared."));
      break;
    }
    case "error": {
      lines.push(chalk.red.bold("✗ Verification failed: ") + header);
      lines.push(chalk.red(`  ${result.verdict.message}`));
      break;
    }
  }

  return lines.join("\n");
}

/** Aggregate counts over a multi-package verification run. */
export interface VerificationSummary {
  /** Total number of packages checked. */
  readonly total: number;
  /** Packages where no API breakage was found in what was compared. */
  readonly safe: number;
  /** Packages with at least one breaking change. */
  readonly breaking: number;
  /** Packages that could not be compared (inconclusive verdict). */
  readonly inconclusive: number;
  /** Packages that could not be verified (error verdict). */
  readonly errors: number;
}

/** Counts the outcomes of a list of verification results. */
export function summarizeResults(results: readonly VerificationResult[]): VerificationSummary {
  let safe = 0;
  let breaking = 0;
  let inconclusive = 0;
  let errors = 0;
  for (const result of results) {
    switch (result.verdict.outcome) {
      case "safe":
        safe++;
        break;
      case "unsafe":
        breaking++;
        break;
      case "inconclusive":
        inconclusive++;
        break;
      case "error":
        errors++;
        break;
    }
  }
  return { total: results.length, safe, breaking, inconclusive, errors };
}

/** One-line, color-coded outcome cell for the summary table. */
function outcomeCell(verdict: VerificationResult["verdict"]): string {
  switch (verdict.outcome) {
    case "safe":
      return chalk.green("✓ no API breakage");
    case "unsafe":
      return chalk.red(`✗ breaking (${verdict.breakingChangeCount})`);
    case "inconclusive":
      return chalk.yellow(`? inconclusive (${verdict.reasons.length})`);
    case "error":
      return chalk.red("✗ error");
  }
}

/**
 * Renders the aggregated summary shown after a multi-package verification
 * run: a counts line (no API breakage, breaking, inconclusive, errors)
 * followed by a per-package table.
 *
 * The summary is returned as a string (not printed) so callers decide where
 * it goes (stdout, a test buffer, etc.).
 */
export function renderSummary(results: readonly VerificationResult[]): string {
  const summary = summarizeResults(results);
  const totalLabel = `${summary.total} package${summary.total === 1 ? "" : "s"}`;
  const counts = `${summary.safe} without API breakage, ${summary.breaking} breaking, ${summary.inconclusive} inconclusive, ${summary.errors} error${summary.errors === 1 ? "" : "s"}`;

  const table = new Table({
    head: [chalk.bold("Package"), chalk.bold("Upgrade"), chalk.bold("Result")],
    style: { head: [], border: [] },
  });
  for (const result of results) {
    table.push([
      result.packageName,
      `${result.currentVersion} -> ${result.candidateVersion}`,
      outcomeCell(result.verdict),
    ]);
  }

  return `Summary: ${totalLabel} checked — ${counts}\n${table.toString()}`;
}
