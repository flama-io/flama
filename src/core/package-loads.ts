/**
 * Whether the packages the project imports still load after the upgrade.
 *
 * Some upgrades crash as soon as a package is loaded: `react` without the
 * `react-dom` that fits it, or a plugin that needs an API its new host dropped.
 * A project without a test that loads the package never notices. So each package
 * the project imports is loaded in both throwaway copies, one process per
 * package, and one that loads on the base branch but not on the pull request is a
 * break.
 *
 * Loading runs the package's code, so it is fenced in:
 *
 *  - it happens only in the copies the build-and-test check has installed, with
 *    the same allowlisted environment and a time limit;
 *  - it happens without network. The process gets a network namespace of its own,
 *    which needs Linux and `unshare`. Where that is not possible **nothing is
 *    loaded**: there is no fallback that loads with the network on.
 *
 * A load can only add a break, never a pass. The package writes in the same
 * process that reports the outcome, so what it says about itself is worth no more
 * than that.
 */

import { existsSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, relative } from "node:path";

import type { RunResult, Side } from "./build-test-classify.js";
import type { CommandRunner } from "./build-test-spawn.js";
import { collectSourceFiles } from "./app-usage.js";
import { scanModule } from "./module-scan.js";

/** One thing to load: a specifier, the way the project asks for it, and from where. */
export interface PackageLoad {
  readonly specifier: string;
  readonly form: "import" | "require";
  /** Directory of the importing workspace, relative to the project; "" is the root. */
  readonly directory: string;
}

/** What happened when a package was loaded. */
export type LoadOutcome =
  | { readonly status: "loaded" }
  | { readonly status: "failed"; readonly error: LoadError }
  /** It did not finish, ended the process, or failed for want of something Flama withholds. */
  | { readonly status: "unknown" };

export interface LoadError {
  readonly code?: string;
  readonly name: string;
  readonly message: string;
  readonly stack: string;
}

/** A package that loads on the base branch and failed twice on the pull request. */
export interface BrokenLoad {
  readonly specifier: string;
  readonly message: string;
}

/** Above this many, the rest is left out: this is one step of a check, not a test suite. */
const MAX_LOADS = 60;

/** How long one package may take to load before the process is killed. */
export const LOAD_TIMEOUT_MS = 20_000;

/** How many packages load at the same time. */
const PARALLEL_LOADS = 4;

/** How much of an error message ends up in a report. */
const MAX_MESSAGE_CHARS = 200;

/** Runs a command in a network namespace that has no way out. */
const WITHOUT_NETWORK = ["--user", "--map-current-user", "--net", "--"];

/** Ends the process when there is any network to use. Runs before every load. */
const REQUIRE_NO_NETWORK =
  'if (Object.keys(require("node:os").networkInterfaces()).length > 0) process.exit(3);';

const LOAD_SCRIPT = `${REQUIRE_NO_NETWORK}
const { writeFileSync } = require("node:fs");
const { specifier, form, report } = JSON.parse(process.argv[1]);
const end = (outcome) => {
  writeFileSync(report, JSON.stringify(outcome));
  process.exit(0);
};
const failed = (error) =>
  end({
    status: "failed",
    error: {
      name: String(error?.name ?? "Error"),
      message: String(error?.message ?? error),
      stack: String(error?.stack ?? ""),
      ...(typeof error?.code === "string" ? { code: error.code } : {}),
    },
  });
if (form === "require") {
  try {
    require(specifier);
  } catch (error) {
    failed(error);
  }
  end({ status: "loaded" });
} else {
  import(specifier).then(() => end({ status: "loaded" }), failed);
}`;

/** The package a bare specifier names, or `undefined` for a path or a built-in. */
function packageOf(specifier: string): string | undefined {
  if (isBuiltin(specifier)) return undefined;
  return /^(?:@[a-z0-9~-][\w.~-]*\/)?[a-z0-9~-][\w.~-]*(?=\/|$)/i.exec(specifier)?.[0];
}

/**
 * The packages the project's own source files import.
 *
 * Type-only imports are left out, and so are names that are not installed: an
 * alias such as `@/lib` belongs to a bundler, not to Node.
 */
export function packagesToLoad(root: string, installed: string): PackageLoad[] {
  const loads = new Map<string, PackageLoad>();
  for (const file of collectSourceFiles(root).files) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const { specifier, modes } of scanModule(file, text, false).references) {
      const name = packageOf(specifier);
      if (name === undefined) continue;
      const directory = workspaceOf(root, file);
      if (![directory, ""].some((at) => existsSync(join(installed, at, "node_modules", name)))) {
        continue;
      }
      const form = modes.includes("require") ? "require" : "import";
      loads.set(JSON.stringify([specifier, form, directory]), { specifier, form, directory });
    }
  }
  return [...loads.values()].slice(0, MAX_LOADS);
}

/** The nearest directory with a manifest, relative to the project. */
function workspaceOf(root: string, file: string): string {
  let directory = dirname(file);
  while (directory !== root && !existsSync(join(directory, "package.json"))) {
    const parent = dirname(directory);
    if (parent === directory) return "";
    directory = parent;
  }
  return relative(root, directory);
}

/** Names that exist in a browser and not in Node. */
const BROWSER_NAMES =
  /\b(window|document|navigator|location|self|localStorage|sessionStorage|HTML\w*Element|Element|customElements|matchMedia|requestAnimationFrame|DOMParser|MutationObserver|IntersectionObserver|ResizeObserver|XMLHttpRequest|indexedDB)\b/;

/** Failures of files only a bundler reads, of compiled add-ons, and of the missing network. */
const NOT_THE_UPGRADE = new Set([
  "ERR_UNKNOWN_FILE_EXTENSION",
  "ERR_UNSUPPORTED_DIR_IMPORT",
  "ERR_IMPORT_ATTRIBUTE_MISSING",
  "ERR_DLOPEN_FAILED",
  "ENETUNREACH",
  "ENETDOWN",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
]);

/**
 * Whether an error says that the package is broken, and not that this is no place
 * to load it.
 *
 * @param withoutScript Packages whose install script Flama did not run. They may
 *   lack a file that a normal install would have made.
 */
export function isLoadFailure(error: LoadError, withoutScript: ReadonlySet<string>): boolean {
  if (error.code !== undefined && NOT_THE_UPGRADE.has(error.code)) return false;
  if (BROWSER_NAMES.test(error.message)) return false;
  if (/\.node\b|bindings file/.test(error.message)) return false;
  // A bundler finds `./file` without its extension. Only a missing package counts.
  const missing = /^Cannot find (?:package|module) '([^']+)'/.exec(error.message)?.[1];
  if (missing !== undefined && packageOf(missing) === undefined) return false;
  const trace = `${error.message}\n${error.stack}`.replaceAll("\\", "/");
  return ![...withoutScript].some((name) => trace.includes(`/node_modules/${name}/`));
}

/** The packages of a lockfile that have an install script Flama was not allowed to run. */
export function packagesWithoutTheirScript(
  lockfile: string,
  allowed: readonly string[],
): ReadonlySet<string> {
  const names = new Set<string>();
  const { packages = {} } = JSON.parse(lockfile) as {
    packages?: Record<string, { hasInstallScript?: boolean } | null>;
  };
  for (const [path, entry] of Object.entries(packages)) {
    const name = path.split("node_modules/").at(-1) ?? "";
    if (entry?.hasInstallScript === true && name !== "" && !allowed.includes(name)) names.add(name);
  }
  return names;
}

/** Loads one package on one side, or answers `undefined` when no time is left. */
export type PackageLoader = (
  side: Side,
  load: PackageLoad,
  attempt: number,
) => Promise<LoadOutcome | undefined>;

/** Compares the loads between the two sides. A failure on the pull request is repeated once. */
export async function compareLoads(
  loads: readonly PackageLoad[],
  run: PackageLoader,
): Promise<BrokenLoad[]> {
  const broken = new Map<number, BrokenLoad>();
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let index = next++; index < loads.length; index = next++) {
      const load = loads[index];
      if (load === undefined) return;
      if ((await run("base", load, 1))?.status !== "loaded") continue;
      if ((await run("pr", load, 1))?.status !== "failed") continue;
      const again = await run("pr", load, 2);
      if (again?.status !== "failed") continue;
      broken.set(index, { specifier: load.specifier, message: firstLine(again.error.message) });
    }
  };
  await Promise.all(Array.from({ length: PARALLEL_LOADS }, worker));
  const seen = new Set<string>();
  return [...broken]
    .sort(([a], [b]) => a - b)
    .map(([, load]) => load)
    .filter(({ specifier }) => !seen.has(specifier) && seen.add(specifier));
}

/** The first line with text, without control characters, cut to a readable length. */
function firstLine(message: string): string {
  const line = message.split(/[\r\n]/).find((text) => text.trim() !== "") ?? "no message";
  const clean = line.replace(/\p{Cc}/gu, " ").trim();
  return clean.length > MAX_MESSAGE_CHARS ? `${clean.slice(0, MAX_MESSAGE_CHARS)}…` : clean;
}

/** What the processes need to run in. */
export interface LoadProcess {
  readonly runCommand: CommandRunner;
  readonly env: Readonly<Record<string, string>>;
}

/** Runs Node without network, and says whether it ended well. */
async function runNode(
  { runCommand, env }: LoadProcess,
  cwd: string,
  args: readonly string[],
): Promise<boolean> {
  const result: RunResult = await runCommand({
    command: "unshare",
    args: [...WITHOUT_NETWORK, process.execPath, ...args],
    cwd,
    env,
    timeoutMs: LOAD_TIMEOUT_MS,
  });
  return result.exitCode === 0 && !result.timedOut && !result.crashed;
}

/** Whether this machine can run a process without network. */
export function canCutNetwork(child: LoadProcess, cwd: string): Promise<boolean> {
  return runNode(child, cwd, ["-e", REQUIRE_NO_NETWORK]);
}

/**
 * Loads one package in a process without network.
 *
 * @param copy The installed throwaway copy.
 * @param report Where the process writes what happened; must not exist yet.
 */
export async function loadPackage(
  child: LoadProcess,
  copy: string,
  load: PackageLoad,
  report: string,
  withoutScript: ReadonlySet<string>,
): Promise<LoadOutcome> {
  const { specifier, form } = load;
  const input = JSON.stringify({ specifier, form, report });
  // Both `import()` and `require` of an `-e` script resolve from its directory.
  const ended = await runNode(child, join(copy, load.directory), ["-e", LOAD_SCRIPT, input]);
  if (!ended) return { status: "unknown" };
  const outcome = readOutcome(report);
  return outcome.status === "failed" && !isLoadFailure(outcome.error, withoutScript)
    ? { status: "unknown" }
    : outcome;
}

/** Reads a report back. The package could have written it, so nothing is assumed. */
function readOutcome(report: string): LoadOutcome {
  try {
    const { status, error } = JSON.parse(readFileSync(report, "utf8")) as {
      status?: unknown;
      error?: Partial<Record<keyof LoadError, unknown>>;
    };
    if (status === "loaded") return { status };
    if (
      status === "failed" &&
      typeof error?.name === "string" &&
      typeof error.message === "string" &&
      typeof error.stack === "string"
    ) {
      const { name, message, stack, code } = error;
      return {
        status,
        error: { name, message, stack, ...(typeof code === "string" ? { code } : {}) },
      };
    }
  } catch {
    // No report: the package ended the process itself.
  }
  return { status: "unknown" };
}
