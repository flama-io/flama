/**
 * The .NET SDK on this machine, and Flama's helper compiled with it.
 *
 * The helper is published as C# source. The SDK brings the C# compiler as a library,
 * so Flama compiles the helper with it, in under a second, and the helper then uses
 * that same compiler to read the project. This calls the compiler itself and not
 * `dotnet build`: there is no project file to evaluate and nothing to restore.
 */

import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { spawnRunner } from "./build-test-spawn.js";
import { childEnvironment } from "./child-env.js";
import type { HelperTool } from "./helper.js";

const NEEDS = "the .NET SDK 8 or newer";
const OLDEST = 8;
const COMPILE_TIMEOUT_MS = 60_000;
const HELPER_SOURCE = fileURLToPath(new URL("../../helpers/dotnet/", import.meta.url));

export interface DotnetSdk {
  readonly command: string;
  readonly major: number;
  /** The folder with the C# compiler. */
  readonly compiler: string;
  /** The folder with the framework's reference assemblies. */
  readonly packs: string;
}

export type Prepared<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };

/** The SDK to use out of what `dotnet --list-sdks` prints: the newest, and a preview only if there is no other. */
export function newestSdk(listed: string): { version: string; folder: string } | undefined {
  const found = [...listed.matchAll(/^(\d+)\.(\d+)\.(\d+)(-\S+)? \[(.+)\]\s*$/gm)].map((match) => ({
    version: `${match[1] ?? ""}.${match[2] ?? ""}.${match[3] ?? ""}${match[4] ?? ""}`,
    folder: match[5] ?? "",
    order: [match[4] === undefined ? 1 : 0, Number(match[1]), Number(match[2]), Number(match[3])],
  }));
  found.sort((a, b) => {
    const at = a.order.findIndex((part, index) => part !== b.order[index]);
    return at === -1 ? 0 : (b.order[at] ?? 0) - (a.order[at] ?? 0);
  });
  return found[0];
}

/** Finds the SDK. It asks from an empty folder, so that no `global.json` of the project chooses. */
export async function findDotnetSdk(command = "dotnet"): Promise<Prepared<DotnetSdk>> {
  const directory = mkdtempSync(join(tmpdir(), "flama-dotnet-"));
  let listed: string;
  try {
    listed = await new Promise<string>((resolve, reject) => {
      execFile(
        command,
        ["--list-sdks"],
        { cwd: directory, env: childEnvironment(), timeout: COMPILE_TIMEOUT_MS, encoding: "utf8" },
        (error, stdout) => {
          if (error === null) resolve(stdout);
          else reject(new Error("dotnet failed", { cause: error }));
        },
      );
    });
  } catch {
    return { ok: false, reason: `\`${command}\` could not be run; Flama needs ${NEEDS}` };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  const sdk = newestSdk(listed);
  if (sdk === undefined) {
    return { ok: false, reason: `no .NET SDK is installed; Flama needs ${NEEDS}` };
  }
  const major = Number.parseInt(sdk.version, 10);
  if (major < OLDEST) {
    return { ok: false, reason: `.NET SDK ${sdk.version} is too old; Flama needs ${NEEDS}` };
  }
  const compiler = join(sdk.folder, sdk.version, "Roslyn", "bincore");
  const packs = join(dirname(sdk.folder), "packs");
  if (!existsSync(join(compiler, "csc.dll")) || referenceFolder(packs, major) === undefined) {
    return {
      ok: false,
      reason: `.NET SDK ${sdk.version} has no C# compiler or reference assemblies where Flama looks for them`,
    };
  }
  return { ok: true, value: { command, major, compiler, packs } };
}

/** The reference assemblies of the framework that belongs to the SDK. */
function referenceFolder(packs: string, major: number): string | undefined {
  const pack = join(packs, "Microsoft.NETCore.App.Ref");
  if (!existsSync(pack)) return undefined;
  return readdirSync(pack)
    .filter((version) => version.startsWith(`${String(major)}.`))
    .map((version) => join(pack, version, "ref", `net${String(major)}.0`))
    .find((folder) => existsSync(folder));
}

/** Compiles C# files. `false` when the compiler does not accept them. */
export async function compileCSharp(
  sdk: DotnetSdk,
  job: {
    readonly sources: readonly string[];
    readonly output: string;
    readonly references?: readonly string[];
    readonly program?: boolean;
  },
): Promise<boolean> {
  const framework = referenceFolder(sdk.packs, sdk.major);
  if (framework === undefined) return false;
  const references = readdirSync(framework)
    .filter((name) => name.endsWith(".dll"))
    .map((name) => join(framework, name));
  // A file, because the list of assemblies is too long for a command line on Windows.
  const options = `${job.output}.rsp`;
  writeFileSync(
    options,
    [
      "-nostdlib",
      "-nullable:enable",
      `-target:${job.program === true ? "exe" : "library"}`,
      `-out:"${job.output}"`,
      ...[...references, ...(job.references ?? [])].map((file) => `-r:"${file}"`),
      ...job.sources.map((file) => `"${file}"`),
    ].join("\n"),
  );
  const result = await spawnRunner({
    command: sdk.command,
    args: ["exec", join(sdk.compiler, "csc.dll"), "-noconfig", "-nologo", `@${options}`],
    cwd: dirname(job.output),
    env: childEnvironment(),
    timeoutMs: COMPILE_TIMEOUT_MS,
  });
  return result.exitCode === 0 && !result.timedOut;
}

/** The compiled helper. `dispose` removes it; `askHelper` runs it. */
export interface DotnetHelper {
  readonly tool: HelperTool;
  readonly dispose: () => void;
}

/** Compiles the helper into a temporary folder. Do this once for a run. */
export async function prepareDotnetHelper(command?: string): Promise<Prepared<DotnetHelper>> {
  const sdk = await findDotnetSdk(command);
  if (!sdk.ok) return sdk;
  const { compiler, major, packs } = sdk.value;
  const directory = mkdtempSync(join(tmpdir(), "flama-dotnet-"));
  const dispose = (): void => rmSync(directory, { recursive: true, force: true });
  try {
    const output = join(directory, "FlamaHelper.dll");
    const compiled = await compileCSharp(sdk.value, {
      sources: readdirSync(HELPER_SOURCE)
        .filter((name) => name.endsWith(".cs"))
        .map((name) => join(HELPER_SOURCE, name)),
      output,
      references: ["Microsoft.CodeAnalysis.dll", "Microsoft.CodeAnalysis.CSharp.dll"].map((name) =>
        join(compiler, name),
      ),
      program: true,
    });
    if (!compiled) {
      dispose();
      return { ok: false, reason: `the .NET helper could not be compiled; it needs ${NEEDS}` };
    }
    writeFileSync(
      join(directory, "FlamaHelper.runtimeconfig.json"),
      JSON.stringify({
        runtimeOptions: {
          framework: { name: "Microsoft.NETCore.App", version: `${String(major)}.0.0` },
        },
      }),
    );
    const tool = {
      needs: NEEDS,
      command: sdk.value.command,
      args: ["exec", output, compiler, packs],
    };
    return { ok: true, value: { tool, dispose } };
  } catch (error) {
    dispose();
    throw error;
  }
}
