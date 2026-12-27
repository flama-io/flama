/**
 * Machine-readable JSON output for verification results.
 *
 * In `--json` mode the CLI prints the raw {@link VerificationResult} as
 * JSON so other tools (CI pipelines, scripts) can consume it. The result
 * is serialized verbatim; no colors or decoration are added.
 */

import type { CheckRunReport, VerificationResult } from "../types.js";

/**
 * Serializes a verification result as indented JSON, with a trailing
 * newline so terminals and log readers render it cleanly.
 */
export function renderJson(result: VerificationResult): string {
  return `${JSON.stringify(result, null, 2)}\n`;
}

/**
 * Serializes a list of verification results (a multi-package run) as
 * indented JSON with a trailing newline, so `--json` consumers get one
 * machine-readable value per invocation.
 */
export function renderJsonList(results: readonly VerificationResult[]): string {
  return `${JSON.stringify(results, null, 2)}\n`;
}

/**
 * Version of the `check --json` document.
 *
 * Goes up when a field is removed or changes meaning, so a consumer can refuse a
 * document it does not understand. A new field does not change it.
 */
export const REPORT_SCHEMA_VERSION = 1;

/**
 * Serializes a `check` run report as indented JSON with a trailing newline.
 *
 * The document carries the verdict, the decision and the reasons per package
 * and for the pull request, plus the exit code the command ends with, so a
 * `--json` consumer never needs the terminal output.
 */
export function renderCheckJson(report: CheckRunReport): string {
  return `${JSON.stringify({ schemaVersion: REPORT_SCHEMA_VERSION, ...report }, null, 2)}\n`;
}
