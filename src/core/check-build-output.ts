/**
 * The build-output check: is what gets deployed byte for byte
 * the same with the new dependency versions?
 *
 * The application is built three times in clean copies: the base twice, then the
 * pull request. All three use one path, one after the other, with one Node, one
 * environment, and an empty home and temp directory, so nothing but the
 * dependencies differs and no build can read what an earlier one cached. The
 * answers:
 *
 * - `unknown` when the two base builds differ: a build that does not reproduce
 *   itself cannot show that an upgrade changed nothing;
 * - `differs` when the pull request's output is not the base's;
 * - `pass` with `standalone: true` when it is, *and* whatever the output still
 *   loads from `node_modules` at runtime is unchanged too. Identical output that
 *   says `require("express")` proves nothing about express, so the output's own
 *   JavaScript is traced through both installs like the reachability check
 *   traces the sources.
 *
 * The proof covers what `deployedOutput` names in the base ref's policy and
 * trusts it to be everything that is deployed. It is never guessed. It also
 * holds for this platform and Node version only, which the report states.
 *
 * An application with no build step passes without `standalone`: there is no
 * output that could differ, and the reachability check carries the proof alone.
 */

import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AppCopyError,
  commandTimeoutMs,
  copyApp,
  installApp,
  readAppSource,
  requireSuccess,
  type AppCopyOptions,
  type AppSource,
  type Side,
} from "./app-copies.js";
import { DEFAULT_COMMAND_TIMEOUT_MS, PACKAGE_NAME_PATTERN, buildCommandFor } from "./build-test.js";
import { spawnRunner } from "./build-test-spawn.js";
import { installScriptPackages, limited } from "./check-reachability.js";
import { unknown, type CheckContext } from "./checks.js";
import { childEnvironment } from "./child-env.js";
import { allowedInstallScripts } from "./env.js";
import { compareGraphs, ownerOf, traceModules, type ModuleGraph } from "./module-graph.js";
import type { CheckResult } from "../types.js";

/** Three installs and three builds at the default limit, plus slack. */
export const BUILD_OUTPUT_TIMEOUT_MS = 6 * DEFAULT_COMMAND_TIMEOUT_MS + 300_000;

/** One build: its output by content, and what that output loads. */
interface BuiltSide {
  readonly files: ReadonlyMap<string, string>;
  readonly graph: ModuleGraph;
  readonly scripted: readonly string[];
}

/**
 * Every file under the configured outputs, by content.
 *
 * @throws AppCopyError when an output is missing or empty, or holds a symlink:
 *   what a link deploys is its target, which may be a file nobody compared.
 */
export function hashOutput(directory: string, outputs: readonly string[]): Map<string, string> {
  const files = new Map<string, string>();
  const visit = (path: string): void => {
    const absolute = join(directory, path);
    const stat = lstatSync(absolute, { throwIfNoEntry: false });
    if (stat === undefined) throw new AppCopyError(`the build did not produce ${path}`);
    if (stat.isDirectory()) {
      for (const name of readdirSync(absolute).sort()) visit(`${path}/${name}`);
    } else if (stat.isSymbolicLink()) {
      throw new AppCopyError(`the build output holds a symlink, ${path}`);
    } else {
      // The mode is part of what is deployed: a file may stop being executable.
      const digest = createHash("sha256").update(readFileSync(absolute)).digest("hex");
      files.set(path, `${(stat.mode & 0o111) === 0 ? "file" : "executable"} ${digest}`);
    }
  };
  for (const output of outputs) {
    const before = files.size;
    visit(output.replace(/^\.\//, "").replace(/\/+$/, ""));
    if (files.size === before) throw new AppCopyError(`the build left ${output} empty`);
  }
  return files;
}

/** JavaScript by its extension, or an extensionless script that says so. */
function isProgram(directory: string, path: string): boolean {
  if (/\.[mc]?js$/.test(path)) return true;
  if (/\.[^/]*$/.test(path)) return false;
  return readFileSync(join(directory, path)).subarray(0, 2).toString("latin1") === "#!";
}

/** Paths whose content is not the same in both builds. */
function differences(
  left: ReadonlyMap<string, string>,
  right: ReadonlyMap<string, string>,
): string[] {
  return [...new Set([...left.keys(), ...right.keys()])]
    .filter((path) => left.get(path) !== right.get(path))
    .sort();
}

/** Runs the build-output check for one changed package. */
export async function runBuildOutputCheck(
  context: CheckContext,
  options: AppCopyOptions = {},
): Promise<CheckResult> {
  const { change, cwd, baseRef, policy, log } = context;
  const env = options.env ?? process.env;
  const runCommand = options.runCommand ?? spawnRunner;

  let root: string | undefined;
  try {
    const source = await readAppSource(cwd, baseRef);
    const command = buildCommandFor({
      baseScripts: source.scripts.base,
      prScripts: source.scripts.pr,
      env,
      ...(policy === undefined ? {} : { policy }),
    });
    if (command === undefined) {
      return {
        check: "build-output",
        category: "build-output",
        status: "pass",
        evidence:
          "the application has no build step, so there is no build output that could differ",
      };
    }
    const outputs = policy?.deployedOutput ?? [];
    if (outputs.length === 0) {
      return unknown("build-output", "what this application deploys is not stated", [
        'name everything that is deployed as "deployedOutput" in .flama.json on the base branch',
      ]);
    }
    const allowed = policy?.allowedInstallScripts ?? allowedInstallScripts(env);
    const invalid = allowed.find((name) => !PACKAGE_NAME_PATTERN.test(name));
    if (invalid !== undefined) {
      return unknown("build-output", `the install-script allowlist names no package: ${invalid}`, [
        "the allowlist must name real packages",
      ]);
    }

    const parent = options.workRoot ?? tmpdir();
    mkdirSync(parent, { recursive: true });
    const timeoutMs = commandTimeoutMs(policy, env);

    const build = async (workspace: string, side: Side, label: string): Promise<BuiltSide> => {
      log(`building ${label} to compare what is deployed`);
      const directory = join(workspace, "app");
      const home = join(workspace, "home");
      const temp = join(workspace, "tmp");
      for (const path of [directory, home, temp]) rmSync(path, { recursive: true, force: true });
      mkdirSync(home);
      mkdirSync(temp);
      copyApp(source, side, directory);
      await installApp(directory, side, runCommand, env, timeoutMs);
      const buildEnv = {
        ...childEnvironment(env),
        HOME: home,
        TMPDIR: temp,
        TMP: temp,
        TEMP: temp,
      };
      for (const name of installedAllowed(allowed, directory)) {
        const rebuilt = await runCommand({
          command: "npm",
          args: ["rebuild", name],
          cwd: directory,
          env: buildEnv,
          timeoutMs,
        });
        requireSuccess(rebuilt, `the allowed install script of ${name}`);
      }
      const built = await runCommand({ command, cwd: directory, env: buildEnv, timeoutMs });
      requireSuccess(built, `building ${label}`);
      const files = hashOutput(directory, outputs);
      return {
        files,
        graph: traceModules(
          directory,
          [...files.keys()].filter((path) => isProgram(directory, path)),
        ),
        scripted: installScriptPackages(source, [directory]),
      };
    };

    const buildAll = async (): Promise<{
      first: BuiltSide;
      unstable: string[];
      pr?: BuiltSide;
    }> => {
      const workspace = mkdtempSync(join(parent, "flama-build-output-"));
      root = workspace;
      const first = await build(workspace, "base", "the base");
      const second = await build(workspace, "base", "the base a second time");
      const unstable = differences(first.files, second.files);
      // A build that is not repeatable proves nothing, so the third is not needed.
      return unstable.length > 0
        ? { first, unstable }
        : { first, unstable, pr: await build(workspace, "pr", "the pull request") };
    };
    const { first, unstable, pr } = await (context.shared?.once("build-output", buildAll) ??
      buildAll());
    if (pr === undefined) {
      return unknown(
        "build-output",
        "two builds of the same base are not identical, so a difference would prove nothing",
        limited(unstable.map((path) => `${path} differs between the two base builds`)),
      );
    }
    return judge(source, change.lockfilePath, first, pr);
  } catch (error) {
    if (!(error instanceof AppCopyError)) throw error;
    return unknown("build-output", `not checked: ${error.message}`, [error.message]);
  } finally {
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
  }
}

/** Compares the base build with the pull request's. */
function judge(source: AppSource, subject: string, base: BuiltSide, pr: BuiltSide): CheckResult {
  const scope = `on ${process.platform}-${process.arch} with Node ${process.version}`;
  const differs = (evidence: string, reasons: readonly string[]): CheckResult => ({
    check: "build-output",
    category: "build-output",
    status: "differs",
    evidence,
    reasons: limited(reasons),
  });

  const changed = differences(base.files, pr.files);
  if (changed.length > 0) {
    return differs(
      `the upgrade changes ${String(changed.length)} deployed file(s), ${scope}`,
      changed.map((path) => `${path} differs`),
    );
  }

  const runtime = compareGraphs(base.graph, pr.graph, {
    subject,
    changed: source.changedPaths,
  });
  if (runtime.outcome === "unknown") {
    return unknown(
      "build-output",
      "the build output is identical, but what it loads at runtime could not be followed completely",
      limited(runtime.details),
    );
  }
  if (runtime.outcome === "differs") {
    return differs(
      "the build output is identical, but it loads changed code from node_modules at runtime",
      runtime.details,
    );
  }
  const external = [...pr.graph.nodes.keys()].some((id) => ownerOf(id) !== undefined);
  const scripted = [...new Set([...base.scripted, ...pr.scripted])];
  if (external && scripted.length > 0) {
    return unknown(
      "build-output",
      "the build output loads node_modules at runtime, and a changed package runs a script when it is installed",
      limited(scripted.map((path) => `${path} has an install script`)),
    );
  }
  return {
    check: "build-output",
    category: "build-output",
    status: "pass",
    standalone: true,
    evidence:
      `all ${String(pr.files.size)} deployed file(s) are identical` +
      `${external ? " and what they load from node_modules is unchanged" : ""}, ${scope}`,
  };
}

/** The allowed packages this side really installed. */
function installedAllowed(allowed: readonly string[], directory: string): readonly string[] {
  return allowed.filter(
    (name) =>
      lstatSync(join(directory, "node_modules", name), { throwIfNoEntry: false }) !== undefined,
  );
}
