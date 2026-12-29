/**
 * The reachability check: can the application load any of the
 * code this pull request changed?
 *
 * Both sides are installed in throwaway copies and walked from the
 * application's entry points (`module-graph.ts`). The answers:
 *
 * - `pass`: both installs load the same files, and nothing of this package that
 *   changed is among them;
 * - `differs`: the application can load changed code, and the report shows how;
 * - `unknown`: the entry points are not known, or something on the way cannot be
 *   followed. An install script in any changed package is always `unknown`: it
 *   can rewrite files this comparison installed without running it.
 *
 * Entry points come from `entryPoints` in the base ref's policy. Without that,
 * they are `main`, `bin` and a `start` script of the plain form `node file.js`;
 * a `start` script of any other form names a program this check does not know,
 * and guessing the rest would leave a real entry point out.
 *
 * For an application with a build step this is only half the proof, because a
 * build tool shapes the output without being loaded at runtime. `verdict.ts`
 * asks the build-output check for the other half.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AppCopyError,
  commandTimeoutMs,
  copyApp,
  installApp,
  readAppSource,
  type AppCopyOptions,
  type AppSource,
} from "./app-copies.js";
import { DEFAULT_COMMAND_TIMEOUT_MS } from "./build-test.js";
import { spawnRunner } from "./build-test-spawn.js";
import { unknown, type CheckContext } from "./checks.js";
import { compareGraphs, packageFiles, traceModules, type ModuleGraph } from "./module-graph.js";
import { readManifest } from "./node-resolve.js";
import type { CheckResult } from "../types.js";

/** Two installs, each with the default limit, and time to read the trees. */
export const REACHABILITY_TIMEOUT_MS = 2 * DEFAULT_COMMAND_TIMEOUT_MS + 300_000;

/** How many lines of detail a report carries. */
export const DETAIL_LIMIT = 20;

/** Both sides installed, and what the application loads on each. */
interface TracedSides {
  readonly baseDir: string;
  readonly prDir: string;
  /** Changed packages that run a script when they are installed. */
  readonly scripted: readonly string[];
  /** Missing when such a script means the trees cannot be trusted as they are. */
  readonly graphs?: { readonly base: ModuleGraph; readonly pr: ModuleGraph };
}

/** The first {@link DETAIL_LIMIT} lines, and how many were left out. */
export function limited(lines: readonly string[]): string[] {
  const hidden = lines.length - DETAIL_LIMIT;
  return hidden > 0
    ? [...lines.slice(0, DETAIL_LIMIT), `... and ${String(hidden)} more`]
    : [...lines];
}

/** Where the application starts, or why that is not known. */
export function entryPointsOf(
  configured: readonly string[],
  manifest: Readonly<Record<string, unknown>>,
): { readonly entries: readonly string[]; readonly problem?: string } {
  if (configured.length > 0) return { entries: configured };
  const entries = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value === "string" && value !== "") entries.add(value.replace(/^\.\//, ""));
  };
  add(manifest["main"]);
  const bin = manifest["bin"];
  if (typeof bin === "object" && bin !== null) Object.values(bin).forEach(add);
  else add(bin);

  const scripts = manifest["scripts"];
  for (const [name, script] of Object.entries(
    typeof scripts === "object" && scripts !== null ? scripts : {},
  )) {
    if (name !== "start" && !name.startsWith("start:")) continue;
    const file = /^\s*node\s+([\w./@-]+)\s*$/.exec(String(script))?.[1];
    if (file === undefined || file.startsWith("-")) {
      return {
        entries: [],
        problem: `the \`${name}\` script is not of the form \`node file.js\``,
      };
    }
    add(file);
  }
  return entries.size > 0
    ? { entries: [...entries] }
    : { entries: [], problem: "package.json names no `main`, `bin` or `start` script" };
}

/** Changed packages that run code at install time, on either side. */
export function installScriptPackages(
  source: AppSource,
  directories: readonly string[],
): readonly string[] {
  return [...source.changedPaths].filter((path) =>
    directories.some((directory) => {
      const packageDir = join(directory, path);
      const scripts = readManifest(packageDir)?.["scripts"];
      const declares =
        typeof scripts === "object" &&
        scripts !== null &&
        ["preinstall", "install", "postinstall"].some((name) => name in scripts);
      return declares || existsSync(join(packageDir, "binding.gyp"));
    }),
  );
}

/** Runs the reachability check for one changed package. */
export async function runReachabilityCheck(
  context: CheckContext,
  options: AppCopyOptions = {},
): Promise<CheckResult> {
  const { change, cwd, baseRef, policy, log } = context;
  const env = options.env ?? process.env;
  const runCommand = options.runCommand ?? context.runInstall ?? spawnRunner;
  if (change.workspace) {
    return unknown("reachability", `${change.name} is the application's own workspace package`, [
      "a workspace package is not a dependency upgrade",
    ]);
  }

  let root: string | undefined;
  try {
    const source = await readAppSource(cwd, baseRef);
    const manifest = JSON.parse(source.manifests.pr.manifest) as Record<string, unknown>;
    const { entries, problem } = entryPointsOf(policy?.entryPoints ?? [], manifest);
    if (problem !== undefined) {
      return unknown("reachability", `the application's entry points are not known: ${problem}`, [
        'state them as "entryPoints" in .flama.json on the base branch',
      ]);
    }

    const parent = options.workRoot ?? tmpdir();
    mkdirSync(parent, { recursive: true });
    const { shared } = context;
    // What the application loads is the same whichever package asks, and so are
    // the two installs it takes to find out.
    const traceBoth = async (): Promise<TracedSides> => {
      const workspace = mkdtempSync(join(parent, "flama-reachability-"));
      if (shared === undefined) root = workspace;
      else shared.whenDone(() => rmSync(workspace, { recursive: true, force: true }));
      const baseDir = join(workspace, "base");
      const prDir = join(workspace, "pr");
      for (const [side, directory] of [
        ["base", baseDir],
        ["pr", prDir],
      ] as const) {
        log(`installing the ${side} side to trace what the application loads`);
        copyApp(source, side, directory);
        await installApp(directory, side, runCommand, env, commandTimeoutMs(policy, env));
      }
      const scripted = installScriptPackages(source, [baseDir, prDir]);
      if (scripted.length > 0) return { baseDir, prDir, scripted };
      const graphs = { base: traceModules(baseDir, entries), pr: traceModules(prDir, entries) };
      return { baseDir, prDir, scripted, graphs };
    };
    const { baseDir, prDir, scripted, graphs } = await (shared?.once("reachability", traceBoth) ??
      traceBoth());
    if (graphs === undefined) {
      return unknown("reachability", "a changed package runs a script when it is installed", [
        ...limited(scripted.map((path) => `${path} has an install script`)),
      ]);
    }

    const { base: baseGraph, pr: prGraph } = graphs;
    const compared = compareGraphs(baseGraph, prGraph, {
      subject: change.lockfilePath,
      changed: source.changedPaths,
    });
    const from = `from ${entries.join(", ")}`;
    if (compared.outcome === "unknown") {
      return unknown(
        "reachability",
        `what the application loads ${from} could not be followed completely`,
        limited(compared.details),
      );
    }
    if (compared.outcome === "differs") {
      return {
        check: "reachability",
        category: "reachability",
        status: "differs",
        evidence: `the application can load code that ${change.name} changed, ${from}`,
        reasons: limited(compared.details),
      };
    }
    const before = packageFiles(baseDir, change.lockfilePath);
    const after = packageFiles(prDir, change.lockfilePath);
    const changedFiles = [...new Set([...before.keys(), ...after.keys()])]
      .filter((file) => before.get(file) !== after.get(file))
      .sort();
    // The graphs matched, so a changed file that is loaded is still the same program.
    const isLoaded = (file: string): boolean => {
      const id = `${change.lockfilePath}/${file}`;
      return baseGraph.nodes.has(id) || prGraph.nodes.has(id);
    };
    return {
      check: "reachability",
      category: "reachability",
      status: "pass",
      evidence: changedFiles.some(isLoaded)
        ? `the code of ${change.name} that the application loads changed only in comments or formatting, ${from}`
        : `the application loads none of the code that ${change.name} changed, ${from}`,
      reasons: limited(
        changedFiles.map(
          (file) =>
            `${change.lockfilePath}/${file} changed, ${isLoaded(file) ? "loaded, only in comments or formatting" : "not loaded"}`,
        ),
      ),
    };
  } catch (error) {
    if (!(error instanceof AppCopyError)) throw error;
    return unknown("reachability", `not checked: ${error.message}`, [error.message]);
  } finally {
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
  }
}
