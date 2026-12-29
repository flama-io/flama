import { verifyUpgrade } from "./analyzer.js";
import { categoryOf } from "./check-categories.js";
import { installRequiredResult, needsInstall } from "./install-support.js";
import { runBuildTestCheck, BUILD_TEST_TIMEOUT_MS } from "./build-test.js";
import type { CommandRunner } from "./build-test-spawn.js";
import type { SharedWork } from "./shared-work.js";
import { assessApiUse, type ApiUse } from "./api-usage.js";
import { namesToScan, runAppUsageCheck, scanAppUsageForChange } from "./check-app-usage.js";
import { runBuildOutputCheck, BUILD_OUTPUT_TIMEOUT_MS } from "./check-build-output.js";
import { runReachabilityCheck, REACHABILITY_TIMEOUT_MS } from "./check-reachability.js";
import { runTypeCompileCheck } from "./check-type-compile.js";
import { TYPE_COMPILE_TIMEOUT_MS } from "./type-compile-compare.js";
import { runCoverageCheck, COVERAGE_TIMEOUT_MS } from "./check-coverage.js";
import { gitWorkingFiles } from "./git.js";
import { runTrustCheck } from "./check-trust.js";
import { runPrContentsCheck } from "./check-pr-contents.js";
import { resolvePackage } from "./package-source.js";
import { readTypeOnlyFacts } from "./type-only-package.js";
import { typeCompileComparison } from "./type-compile-cache.js";
import type { MergePolicy } from "./policy.js";
import { describeInconclusiveReason } from "./inconclusive.js";
import type { PackageChange } from "./lockfile-diff.js";
import type {
  BreakingChange,
  CheckId,
  CheckResult,
  CoverageReport,
  EcosystemId,
  VerificationResult,
} from "../types.js";

/**
 * The registry of checks `flama check` runs on every changed package.
 *
 * Every check shares one interface: it takes a {@link CheckContext} and returns
 * a {@link CheckResult} whose status is `pass`, `fail` or `unknown` — or
 * `differs`, from the two checks that look for proof. A check
 * that cannot answer reports `unknown` rather than guessing, because a pass is
 * only ever claimed for something that was checked.
 *
 * A check without a runner stays in the registry and reports `unknown`, so an
 * unfinished one can never be mistaken for a pass.
 */

/**
 * The limits one check runs under, re-exported for the callers that report them.
 *
 * Defined in `core/check-budgets.ts`, which is where they are enforced.
 */
export {
  CHECK_MEMORY_LIMIT_ENV,
  CHECK_TIMEOUT_MS,
  defaultMemoryLimitBytes,
} from "./check-budgets.js";
import { withCheckBudgets } from "./check-budgets.js";

/** How long the API comparison may take, and its retry budget. */
const API_SURFACE_TIMEOUT_MS = 180_000;

/** Everything one package's checks need to know. */
export interface CheckContext {
  /** The dependency this run is about, as detected from the lockfile diff. */
  readonly change: PackageChange;
  /** The git ref the lockfiles were compared against. */
  readonly baseRef: string;
  /** Directory the checks run from. */
  readonly cwd: string;
  /**
   * The package ecosystem the run is about. Checks that need an installed
   * `node_modules` tree use it to decide whether Flama can install here at all;
   * without it the ecosystem is npm, which Flama does install.
   */
  readonly ecosystem?: EcosystemId;
  /** The lockfile the run compares, as a path or a name; npm's when it is not given. */
  readonly lockfile?: string | undefined;
  /** Called for progress messages, which go to stderr. */
  readonly log: (message: string) => void;
  /** npm registry base URL override, for tests and private mirrors. */
  readonly registryUrl?: string;
  /** Where downloaded tarballs are kept; defaults to the user's cache. */
  readonly cacheDir?: string;
  /** How long one check may take before it is reported as `unknown`. */
  readonly checkTimeoutMs?: number;
  /**
   * How much memory one check may use before it is reported as `unknown`.
   *
   * Defaults to {@link defaultMemoryLimitBytes}: the runtime's heap ceiling,
   * or `FLAMA_CHECK_MEMORY_MB` when that says otherwise. A check that crosses it
   * is stopped and reported `unknown`: a run that fills the machine's memory
   * ends without a report at all.
   */
  readonly checkMemoryLimitBytes?: number;
  /**
   * Called the moment a check finishes, before the next one starts.
   *
   * This is how a run writes its results down as it goes rather than at the end,
   * so a run that dies half way through still leaves the answers it earned.
   * A failure of this callback never fails the run: it is a way of remembering,
   * not part of the checking.
   */
  readonly onResult?: (result: CheckResult) => void;
  /**
   * Run no code of the project or its packages. Checks that need to are answered with
   * `unknown`, never left out: a report has to say what nobody looked at.
   */
  readonly inspectOnly?: boolean;
  /** Installs the copies that are only read; npm does when it is not given. */
  readonly runInstall?: CommandRunner;
  /** Emit per-step detail on stderr. */
  readonly verbose?: boolean;
  /** Work shared by every package of the run; without it each check does its own. */
  readonly shared?: SharedWork;
  /** How many packages this run compares, this one included. */
  readonly packagesTogether?: number;
  /**
   * The merge policy read from the base ref (`core/policy.ts`), or `undefined`
   * when the caller has not read one.
   *
   * Checks that have a policy knob read it from here rather than from the
   * environment: a policy the pull request cannot edit outranks a variable the
   * pull request's own workflow might set. See the module header of
   * `core/policy.ts` for which knobs exist and which are not enforced yet.
   */
  readonly policy?: MergePolicy;
}

/** Runs one check and reports what it found. */
export type CheckRunner = (context: CheckContext) => Promise<CheckResult>;

/** One entry of the check registry. */
export interface CheckDefinition {
  readonly id: CheckId;
  /** The question the check answers, in report and help text. */
  readonly summary: string;
  /** `undefined` while it is unwritten: the check reports `unknown`. */
  readonly run?: CheckRunner;
  /** It runs the project's build or tests, or code of a package. */
  readonly runsCode?: true;
  /**
   * How long this check may take, overriding `CheckContext.checkTimeoutMs`.
   * Only the checks that run real commands need one: they run real commands, in
   * real child processes, under their own time limits.
   */
  readonly timeoutMs?: number;
}

/** The registry, in the order the checks run. */
export const CHECK_DEFINITIONS: readonly CheckDefinition[] = [
  {
    id: "api-surface",
    summary: "the public API of the new version breaks nothing in use",
    run: runApiSurfaceCheck,
  },
  {
    // Deliberately ahead of `app-usage`: that check asks for the settled compile
    // comparison of this working tree (`settledTypeCompileComparison`) to decide
    // whether a type-only break it found is also a break of the whole app, and it
    // runs in this same process. Read the order the other way round and the
    // comparison is still installing when app-usage asks — it gets `undefined`,
    // and the demotion it was written to apply never fires.
    id: "type-compile",
    summary: "the app's TypeScript compiler reports no new error with the new version",
    run: runTypeCompileCheck,
    timeoutMs: TYPE_COMPILE_TIMEOUT_MS,
  },
  {
    id: "app-usage",
    summary: "the app's own imports of the package still work with the new version",
    run: runAppUsageCheck,
  },
  {
    id: "build-test",
    summary: "the application still builds and its tests still pass",
    // Its answer is about the project, so every package gets the same one.
    run: async (context) =>
      withUnknownCause(
        await (context.shared?.once("build-test", () => runBuildTestCheck(context)) ??
          runBuildTestCheck(context)),
        context.packagesTogether ?? 1,
      ),
    runsCode: true,
    timeoutMs: BUILD_TEST_TIMEOUT_MS,
  },
  {
    id: "reachability",
    summary: "the application can load none of the code that changed",
    run: runReachabilityCheck,
    timeoutMs: REACHABILITY_TIMEOUT_MS,
  },
  {
    id: "build-output",
    summary: "what the application deploys is identical with the new version",
    run: runBuildOutputCheck,
    runsCode: true,
    timeoutMs: BUILD_OUTPUT_TIMEOUT_MS,
  },
  {
    id: "coverage",
    summary: "the application's tests ran every changed reachable unit of the new version",
    run: runCoverageCheck,
    runsCode: true,
    timeoutMs: COVERAGE_TIMEOUT_MS,
  },
  {
    id: "trust",
    summary:
      "the new release's scripts, provenance, signatures, dependencies, source and age are as expected",
    run: runTrustCheck,
  },
  {
    id: "pr-contents",
    summary: "the pull request touches only what a dependency bump may touch",
    run: runPrContentsCheck,
  },
];

/** A runner replacement for one check, used by tests and later commands. */
export type CheckOverrides = Partial<Record<CheckId, CheckRunner>>;

/**
 * Runs every registered check against one changed package.
 *
 * @param context What the checks need to know about the package.
 * @param overrides Replaces individual check runners; used by tests.
 * @returns One result per check, in registry order.
 */
export async function runChecks(
  context: CheckContext,
  overrides: CheckOverrides = {},
  only?: (definition: CheckDefinition) => boolean,
): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const ecosystem = context.ecosystem ?? "npm";
  for (const definition of CHECK_DEFINITIONS) {
    if (only !== undefined && !only(definition)) continue;
    // A check that resolves the package through `node_modules` cannot run in an
    // ecosystem Flama cannot install in: it says `unknown` with the reason, and
    // never runs against a tree that is not there.
    if (needsInstall(definition.id, ecosystem)) {
      context.log(`checking ${definition.id}: ${definition.summary}`);
      results.push(installRequiredResult(definition.id, ecosystem));
      continue;
    }
    const runner = overrides[definition.id] ?? definition.run;
    context.log(`checking ${definition.id}: ${definition.summary}`);
    const result =
      runner === undefined
        ? notImplemented(definition)
        : context.inspectOnly === true && definition.runsCode === true
          ? notRun(definition)
          : await withCheckBudgets(
              definition.id,
              categoryOf(definition.id),
              {
                timeoutMs: definition.timeoutMs ?? context.checkTimeoutMs,
                ...(context.checkMemoryLimitBytes === undefined
                  ? {}
                  : { memoryLimitBytes: context.checkMemoryLimitBytes }),
              },
              () => runner(context),
            );
    // Written down before the next check starts, so a run that dies here still
    // leaves this answer behind. See `core/check-journal.ts`.
    try {
      context.onResult?.(result);
    } catch {
      // A journal that cannot be written is not a reason to stop checking.
    }
    results.push(result);
  }
  return results;
}

/**
 * Says that a failure of the whole project does not point at one package.
 *
 * All the packages of a pull request are installed, built and tested together, so
 * with more than one of them the failure is about the pull request.
 */
function withUnknownCause(result: CheckResult, packages: number): CheckResult {
  if (result.status !== "fail" || packages < 2) return result;
  return {
    ...result,
    evidence:
      `${result.evidence}. The ${String(packages)} changed packages were tested together, ` +
      "so this does not show which of them caused it",
  };
}

/**
 * The result of a check that has no runner yet.
 *
 * An unimplemented check is `unknown`, never a pass.
 */
function notImplemented(definition: CheckDefinition): CheckResult {
  return {
    check: definition.id,
    category: categoryOf(definition.id),
    status: "unknown",
    evidence: `not checked: the ${definition.id} check is not implemented yet`,
    reasons: ["this check is not implemented yet; nothing was verified"],
  };
}

/** The answer of a check that would have run code in a run that only inspects. */
function notRun(definition: CheckDefinition): CheckResult {
  return {
    check: definition.id,
    category: categoryOf(definition.id),
    status: "unknown",
    evidence: `not run: ${definition.id} runs code of the project, and this run only inspects`,
    reasons: ["run flama check without --inspect-only to answer this"],
  };
}

/** Names a breaking change: a rename reads as `old -> new`. */
function describeChange(change: BreakingChange): string {
  return change.category === "renamed"
    ? `${change.previousName} -> ${change.newName}`
    : change.symbol;
}

/**
 * Compares the public API of the old and the new version of one dependency.
 *
 * This is the compatibility check behind the `compatibility` category: it runs
 * the analyzer that verifies an upgrade and reports its outcome as `pass`,
 * `fail` or `unknown`.
 */
async function runApiSurfaceCheck(context: CheckContext): Promise<CheckResult> {
  const { change, cwd, verbose, registryUrl, cacheDir } = context;

  if (isPresenceChange(change)) {
    return {
      check: "api-surface",
      category: "compatibility",
      status: "pass",
      evidence:
        change.kind === "added"
          ? `${change.name} is new here, so nothing relied on an earlier version of it`
          : `${change.name} was removed, so there is no new API; app-usage says whether the project still needs it`,
    };
  }
  const guard = unversionedChange("api-surface", change);
  if (guard !== undefined) {
    return guard;
  }
  const fromVersion = change.fromVersion;
  const toVersion = change.toVersion;
  if (fromVersion === undefined || toVersion === undefined) {
    // Unreachable after the guard above; the compiler cannot know that.
    return unknown("api-surface", `${change.name} has no version pair to compare`, [
      "the lockfile diff did not yield both versions",
    ]);
  }

  let verification: VerificationResult;
  try {
    verification = await verifyUpgrade(change.name, fromVersion, toVersion, {
      cwd,
      verbose: verbose === true,
      timeoutMs: API_SURFACE_TIMEOUT_MS,
      ...(registryUrl === undefined ? {} : { registryUrl }),
      ...(cacheDir === undefined ? {} : { cacheDir }),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return unknown("api-surface", `the API of ${change.name} could not be compared: ${detail}`, [
      detail,
    ]);
  }

  if (verification.verdict.outcome === "safe") {
    return {
      check: "api-surface",
      category: "compatibility",
      status: "pass",
      evidence:
        `no API breakage found in ${change.name} ${change.fromVersion} -> ${change.toVersion}` +
        (verification.basis === "javascript"
          ? " (read from its JavaScript: names, parameters and methods, not types or return values)"
          : ""),
    };
  }
  if (verification.verdict.outcome === "unsafe") {
    const count = verification.verdict.breakingChangeCount;
    const symbols = verification.breakingChanges.map(describeChange).join(", ");
    if (await typeOnlySurfaceWithoutNewError(context, fromVersion, toVersion)) {
      // A type-only package ships declarations and no code: nothing was removed
      // from anything that runs. What changed is what the compiler accepts, and
      // that only breaks the app when the app stops compiling. A surface change
      // with no new compile error is information, and the type-compile check
      // states it as such.
      return {
        check: "api-surface",
        category: "compatibility",
        status: "pass",
        evidence:
          `${change.name} ${change.toVersion} is a type-only package: ` +
          `${String(count)} ${count === 1 ? "exported declaration" : "exported declarations"} changed ` +
          `(${symbols}), and the app compiles against the new version with no new error — ` +
          `information, not a break`,
      };
    }
    const what =
      `${change.name} ${change.toVersion} breaks ${String(count)} ` +
      `${count === 1 ? "export" : "exports"}` +
      (symbols.length > 0 ? ` (${symbols})` : "");
    const use = await apiUse(context, verification);
    if (use.status === "used") {
      return {
        check: "api-surface",
        category: "compatibility",
        status: "fail",
        evidence:
          `${what}, and the project uses ${use.symbols.join(", ")} ` +
          `at ${use.locations.join(", ")}`,
      };
    }
    if (use.status === "unused") {
      return {
        check: "api-surface",
        category: "compatibility",
        status: "pass",
        evidence: `${what}, but none that the project uses: ${use.detail}`,
      };
    }
    return {
      ...unknown(
        "api-surface",
        `${what}, and whether that affects the project could not be decided: ${use.detail}`,
        [use.detail],
      ),
      knownBreak: true,
    };
  }
  if (verification.verdict.outcome === "error") {
    return unknown(
      "api-surface",
      `the API of ${change.name} could not be compared: ${verification.verdict.message}`,
      [verification.verdict.message],
    );
  }

  return {
    check: "api-surface",
    category: "compatibility",
    status: "unknown",
    evidence: `the API of ${change.name} could not be compared: ${verification.verdict.message}`,
    reasons: verification.verdict.reasons.map((reason) => describeInconclusiveReason(reason)),
  };
}

/** Whether this project uses any of the exports that broke. */
async function apiUse(context: CheckContext, verification: VerificationResult): Promise<ApiUse> {
  const { change, cwd } = context;
  try {
    const files = await gitWorkingFiles(cwd);
    return await assessApiUse({
      cwd,
      packageName: change.name,
      names: namesToScan(change.name, change.alias),
      lockfilePath: change.lockfilePath,
      changes: verification.breakingChanges,
      readFromTypes: verification.basis !== "javascript",
      scan: await scanAppUsageForChange(cwd, change, context.shared),
      files: files.ok ? files.value : undefined,
      compilesClean: async () => {
        // Without declarations the compiler has nothing to object to.
        if (verification.basis === "javascript") return false;
        const comparison = await typeCompileComparison(context);
        return comparison.status === "compared" && comparison.diff?.newErrors.length === 0;
      },
    });
  } catch (error) {
    return { status: "unknown", detail: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Whether both versions of the changed package are type-only **and** the app's
 * compile comparison shows no new error with the new version installed.
 *
 * This is the demotion rule for declaration-only packages: a type that changed
 * or was removed is a break only when it stops the app compiling. Anything the
 * answer could not be established for — a version that could not be resolved,
 * a comparison that did not run to completion — keeps the surface change at
 * face value, because "no compile error" that was never observed is not
 * evidence of anything.
 */
async function typeOnlySurfaceWithoutNewError(
  context: CheckContext,
  fromVersion: string,
  toVersion: string,
): Promise<boolean> {
  const { change, cwd, registryUrl, cacheDir } = context;
  const sourceOptions = {
    cwd,
    timeoutMs: API_SURFACE_TIMEOUT_MS,
    ...(registryUrl === undefined ? {} : { registryUrl }),
    ...(cacheDir === undefined ? {} : { cacheDir }),
  };
  try {
    const base = await resolvePackage(change.name, fromVersion, "current", sourceOptions);
    const target = await resolvePackage(change.name, toVersion, "target", sourceOptions);
    if (!readTypeOnlyFacts(base.packageDir).typeOnly) {
      return false;
    }
    if (!readTypeOnlyFacts(target.packageDir).typeOnly) {
      return false;
    }
  } catch {
    // A version that could not be read stays treated as it has runtime code.
    return false;
  }
  const comparison = await typeCompileComparison(context);
  return comparison.status === "compared" && (comparison.diff?.newErrors ?? []).length === 0;
}

/** Whether a dependency came or went, so that it has one version and not two. */
export function isPresenceChange(change: PackageChange): boolean {
  if (change.workspace) return false;
  return change.kind === "added"
    ? change.toVersion !== undefined
    : change.kind === "removed" && change.fromVersion !== undefined;
}

/**
 * The dependency changes this check has nothing to compare.
 *
 * Every case here is an `unknown`, never a pass: a workspace package is not a
 * dependency upgrade, a removal installs nothing, and a version that did not
 * move has no new version to read.
 *
 * Both compatibility checks share it, so the runner in `check-app-usage.ts`
 * imports it from here.
 */
export function unversionedChange(id: CheckId, change: PackageChange): CheckResult | undefined {
  if (change.workspace) {
    return unknown(
      id,
      `${change.name} is the workspace package itself, so its own API is not a dependency upgrade`,
      ["a workspace package is not compared against a registry release"],
    );
  }
  if (change.kind === "removed") {
    return unknown(
      id,
      `${change.name} was removed from ${change.lockfilePath}; nothing is installed to compare against`,
      ["a removed dependency has no new version to compare"],
    );
  }
  if (change.fromVersion === undefined || change.toVersion === undefined) {
    return unknown(
      id,
      `${change.name} has no version pair to compare (${change.fromVersion ?? "absent"} -> ${change.toVersion ?? "absent"})`,
      ["the lockfile diff did not yield both versions"],
    );
  }
  if (change.fromVersion === change.toVersion) {
    return unknown(
      id,
      `${change.name} stayed at ${change.toVersion}; the tarball or the resolved URL changed`,
      ["the version did not change, so the comparison has no new version to read"],
    );
  }
  return undefined;
}

/**
 * Builds an `unknown` result.
 *
 * Shared with the runner in `check-app-usage.ts`. `coverage` is optional: a
 * coverage check that could not measure anything still carries the report of
 * what it did look at, and the reporter prints it.
 */
export function unknown(
  id: CheckId,
  evidence: string,
  reasons: readonly string[],
  coverage?: CoverageReport,
): CheckResult {
  return {
    check: id,
    category: categoryOf(id),
    status: "unknown",
    evidence,
    reasons,
    ...(coverage === undefined ? {} : { coverage }),
  };
}
