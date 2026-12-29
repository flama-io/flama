/**
 * Core type definitions for Flama.
 *
 * These types model the API surface of a package, the differences between
 * two API surfaces (breaking changes), the outcome of a verification run,
 * the SQLite cache representation, and the CLI argument shape.
 *
 * All unions that represent a category of things are discriminated unions:
 * - {@link ApiExport} is discriminated by its `kind` field.
 * - {@link BreakingChange} is discriminated by its `category` field.
 * - {@link Verdict} is discriminated by its `outcome` field.
 */

/** The kinds of symbols that make up a package's public API surface. */
export type ExportKind = "function" | "class" | "type" | "constant";

/** A single parameter of a function or class method. */
export interface Parameter {
  /** Parameter name as declared in the source. */
  readonly name: string;
  /**
   * Type of the parameter rendered as source text,
   * e.g. `"string"`, `"Options | undefined"`, `"() => void"`.
   */
  readonly type: string;
  /** Whether the parameter may be omitted at the call site. */
  readonly optional: boolean;
  /**
   * Whether this is a rest parameter (`...args`).
   *
   * @defaultValue false
   */
  readonly rest?: boolean;
}

/** A function (or class method) export with its full signature. */
export interface FunctionSignature {
  readonly kind: "function";
  /** Exported name of the function or method. */
  readonly name: string;
  /** Ordered list of parameters. */
  readonly parameters: readonly Parameter[];
  /** Return type rendered as source text, e.g. `"Promise<User>"`. */
  readonly returnType: string;
  /** Whether the function is declared `async`. */
  readonly isAsync: boolean;
  /** True when the function is a class member rather than a top-level export. */
  readonly isMethod?: boolean;
  /**
   * True when the function is a `static` class member.
   *
   * @defaultValue false
   */
  readonly isStatic?: boolean;
}

/** A property of a class or interface. */
export interface PropertySignature {
  /** Property name as declared in the source. */
  readonly name: string;
  /** Type of the property rendered as source text. */
  readonly type: string;
  /** Whether the property is marked `readonly`. */
  readonly readonly: boolean;
  /** Whether the property is optional (`?`). */
  readonly optional: boolean;
  /** Whether the property is `static`. */
  readonly isStatic?: boolean;
}

/** A class export with its constructor and members. */
export interface ClassSignature {
  readonly kind: "class";
  /** Exported name of the class. */
  readonly name: string;
  /** Constructor signature (`undefined` when the class has an implicit constructor). */
  readonly constructor: FunctionSignature | undefined;
  /** Instance and static properties declared or inherited from the base class. */
  readonly properties: readonly PropertySignature[];
  /** Instance and static methods declared or inherited from the base class. */
  readonly methods: readonly FunctionSignature[];
  /** Base classes this class extends, rendered as source text. */
  readonly extends: readonly string[];
  /** Interfaces this class implements, rendered as source text. */
  readonly implements: readonly string[];
}

/**
 * A type-only export: an interface, a type alias, or an enum.
 *
 * Discriminated by `kind`; each variant carries the information that is
 * meaningful for that declaration form.
 */
export type TypeSignature = InterfaceSignature | TypeAliasSignature | EnumSignature;

/** An exported interface, with its member list. */
export interface InterfaceSignature {
  readonly kind: "type";
  /** Discriminator refining this variant to an interface declaration. */
  readonly declaration: "interface";
  readonly name: string;
  /** Member list of the interface. */
  readonly members: readonly PropertySignature[];
  /** Base interfaces this interface extends, rendered as source text. */
  readonly extends: readonly string[];
}

/** An exported type alias. */
export interface TypeAliasSignature {
  readonly kind: "type";
  /** Discriminator refining this variant to a type alias declaration. */
  readonly declaration: "type-alias";
  readonly name: string;
  /**
   * Type expression the alias resolves to, rendered as source text,
   * e.g. `"string | number"`, `"{ id: string }"`.
   */
  readonly expression: string;
}

/** An exported enum with its members. */
export interface EnumSignature {
  readonly kind: "type";
  /** Discriminator refining this variant to an enum declaration. */
  readonly declaration: "enum";
  readonly name: string;
  /** True for `const enum` declarations. */
  readonly isConst: boolean;
  /** Member names of the enum, in declaration order. */
  readonly members: readonly string[];
}

/** Any single exported symbol in an API surface. */
export type ApiExport = FunctionSignature | ClassSignature | TypeSignature | ConstantSignature;

/** An exported constant with its declared value type. */
export interface ConstantSignature {
  readonly kind: "constant";
  /** Exported name of the constant. */
  readonly name: string;
  /**
   * Type of the constant rendered as source text,
   * e.g. `"number"`, `"readonly string[]"`, `"3"` (for literal types).
   */
  readonly valueType: string;
  /** True when the constant is declared with `let` (mutable binding). */
  readonly isMutable: boolean;
  /** How to call it, when its type is one function; a caller sees no difference. */
  readonly callable?: CallableConstant;
}

/** The function that a constant holds, and what hangs on it. */
export interface CallableConstant {
  readonly parameters: readonly Parameter[];
  readonly returnType: string;
  /** Its own properties and their types: `f.version` of `typeof f & { version: string }`. */
  readonly members: Readonly<Record<string, string>>;
}

/**
 * Which side of a comparison a finding belongs to.
 *
 * `installed` is the version currently on disk (the "from" side), `candidate`
 * is the version being compared against it (the "to" side).
 */
export type ComparisonSide = "installed" | "candidate";

/**
 * Something the extractor saw in a package but could **not** turn into a
 * comparable signature.
 *
 * These are reported instead of being dropped silently: a package whose API is
 * mostly skipped is not "compatible", it is unknown, and claiming otherwise is
 * exactly the false "safe" result this tool must never produce.
 *
 * - `commonjs-export`: a CommonJS `module.exports`/`exports` assignment whose
 *   shape exists only at runtime and has no declaration to read.
 * - `unsupported-declaration`: a declaration form this extractor does not model.
 * - `unreadable-type`: a declaration the TypeScript checker could not render,
 *   including a package that ships no types and has no matching `@types/*`.
 */
export type SkippedExport =
  | { readonly kind: "commonjs-export"; readonly name: string }
  | {
      readonly kind: "unsupported-declaration";
      readonly name: string;
      readonly declaration: string;
    }
  | { readonly kind: "unreadable-type"; readonly name: string; readonly detail: string };

/**
 * The manifest field or `exports` condition an entry point was found through.
 *
 * - `exports`: a path inside the `exports` map, reached under a condition.
 * - `types-field`: the package's `types`/`typings` field.
 * - `main`: the package's `main` field (or the declaration beside it).
 * - `index`: the conventional `index.*` fallback.
 * - `at-types`: a `@types/*` package standing in for one that ships no types.
 */
export type EntryPointSource = "exports" | "types-field" | "main" | "index" | "at-types";

/**
 * The condition an entry point was reached under.
 *
 * `import` and `require` stay separate: a package may declare different types
 * for each module system, and comparing one against the other would invent
 * changes that only apply to half of its consumers.
 */
export type EntryPointCondition = "types" | "import" | "require" | "default";

/**
 * One entry of a package's public surface, as recorded in the surface itself.
 *
 * A package exposes as many of these as it has public subpaths and module
 * formats; {@link ApiSurface.exports} is the flattened result of reading all
 * of them.
 */
export interface EntryPointRecord {
  /** Public subpath, `"."` for the package root or e.g. `"./server"`. */
  readonly subpath: string;
  /** Condition the declaration was reached under. */
  readonly condition: EntryPointCondition;
  /** Manifest field or fallback it was found through. */
  readonly source: EntryPointSource;
  /** Path inside the package, or inside the `@types` fallback package. */
  readonly path: string;
}

/**
 * Whether an entry point holds type declarations or plain code.
 *
 * A runtime entry point is read for the JSDoc types it may carry; only a
 * declaration file states the package's public contract.
 */
export type EntryPointTarget = "types" | "runtime";

/**
 * One resolved public entry point: what the manifest advertises plus the file
 * it was read from.
 */
export interface ResolvedEntryPoint extends EntryPointRecord {
  /** Raw manifest value it was resolved from, for the log. */
  readonly target: string;
  /** Whether this file declares types or carries JSDoc only. */
  readonly declares: EntryPointTarget;
  /** Absolute path of the file the surface is read from. */
  readonly filePath: string;
  /** `filePath` relative to the package directory, for display. */
  readonly relativePath: string;
}

/**
 * A structured snapshot of a package's public API surface at one version.
 *
 * Extracted statically (via ts-morph); nothing here describes runtime
 * behavior beyond what the declarations state.
 */
export interface ApiSurface {
  /** Package the surface belongs to. */
  readonly packageName: string;
  /** The exact package version the surface was extracted from. */
  readonly version: string;
  /** All exported symbols, keyed by nothing — order is declaration order. */
  readonly exports: readonly ApiExport[];
  /**
   * Every public entry point that was read, `"."` first.
   *
   * One record per (subpath, condition): a package whose `import` and
   * `require` branches declare different types is read through both.
   */
  readonly entryPoints: readonly EntryPointRecord[];
  /**
   * Exports that were seen but could not be extracted, with the reason.
   *
   * Never silently empty: an entry here means the surface below is
   * incomplete, so no verdict built from it may claim "safe".
   */
  readonly skipped: readonly SkippedExport[];
  /** What the surface was read from; see {@link SurfaceBasis}. */
  readonly basis: SurfaceBasis;
}

/**
 * What an API surface was read from. Two surfaces are only comparable when
 * this is the same for both.
 *
 * - `declarations`: the package's own type declarations.
 * - `at-types`: a `@types/*` package, which is not part of the package at all.
 * - `jsdoc`: ES module JavaScript, with whatever its JSDoc says about types.
 * - `javascript`: names, parameters and methods only (`core/js-surface.ts`).
 */
export type SurfaceBasis = "declarations" | "at-types" | "jsdoc" | "javascript";

/**
 * A difference between two API surfaces that constitutes a breaking change.
 *
 * Discriminated by `category`:
 * - `'removed'`: a symbol present in the old surface is gone.
 * - `'modified'`: a symbol exists in both surfaces but its signature is
 *   no longer compatible for existing callers.
 * - `'renamed'`: a symbol from the old surface is absent and a new symbol
 *   takes its place under a different name.
 */
export type BreakingChange = RemovedChange | ModifiedChange | RenamedChange;

/** A symbol from the old surface is no longer exported. */
export interface RemovedChange {
  readonly category: "removed";
  /** Name of the removed export. */
  readonly symbol: string;
  /** What kind of export was removed. */
  readonly exportKind: ExportKind;
  /** The signature as it existed in the old surface. */
  readonly before: ApiExport;
  /** Human-readable description of the removal (populated by the comparator). */
  readonly description?: string;
}

/** A symbol exists in both surfaces but is incompatible for existing callers. */
export interface ModifiedChange {
  readonly category: "modified";
  /** Name of the modified export. */
  readonly symbol: string;
  /** What kind of export was modified. */
  readonly exportKind: ExportKind;
  /** The signature as it existed in the old surface. */
  readonly before: ApiExport;
  /** The signature as it exists in the candidate surface. */
  readonly after: ApiExport;
  /** Human-readable description of what changed and why it is breaking. */
  readonly description: string;
}

/** A symbol was removed under its old name and re-exported under a new one. */
export interface RenamedChange {
  readonly category: "renamed";
  /** Name the export had in the old surface. */
  readonly previousName: string;
  /** Name the export has in the candidate surface. */
  readonly newName: string;
  /** What kind of export was renamed. */
  readonly exportKind: ExportKind;
  /** The signature under the old name. */
  readonly before: ApiExport;
  /** The signature under the new name. */
  readonly after: ApiExport;
  /** Human-readable description of the rename (populated by the comparator). */
  readonly description?: string;
}

/** How serious a detected difference between two API surfaces is. */
export type ChangeSeverity = "breaking" | "info";

/**
 * A symbol that exists only in the candidate surface.
 *
 * Additions are informational: they never break existing callers, so they
 * are reported with severity `"info"` and are not part of
 * {@link BreakingChange}.
 */
export interface AddedChange {
  readonly category: "added";
  /** Name of the new export. */
  readonly symbol: string;
  /** What kind of export was added. */
  readonly exportKind: ExportKind;
  /** The signature as it exists in the candidate surface. */
  readonly after: ApiExport;
  /** Human-readable description of the addition. */
  readonly description: string;
}

/**
 * Any difference detected between two API surfaces.
 *
 * Superset of {@link BreakingChange}: the breaking variants plus
 * informational {@link AddedChange} entries. Use
 * `isBreakingChange` (from `core/comparator.ts`) to separate the two.
 */
export type SurfaceChange = BreakingChange | AddedChange;

/**
 * The overall verdict of a verification run.
 *
 * Discriminated by `outcome`:
 * - `'safe'`: no breaking changes were found **in what was compared**.
 * - `'unsafe'`: at least one breaking change was detected.
 * - `'inconclusive'`: part of the API could not be compared, so no claim can
 *   be made about it.
 * - `'error'`: verification could not complete (network, resolution, etc.).
 */
export type Verdict = SafeVerdict | UnsafeVerdict | InconclusiveVerdict | ErrorVerdict;

/** Verification completed and found no breaking changes. */
export interface SafeVerdict {
  readonly outcome: "safe";
}

/** Verification completed and found breaking changes. */
export interface UnsafeVerdict {
  readonly outcome: "unsafe";
  /** Number of breaking changes that were detected. */
  readonly breakingChangeCount: number;
}

/**
 * The comparison cannot produce a trustworthy answer.
 *
 * `safe` and `unsafe` are both claims about an API. Whenever something was
 * *not* compared — an empty surface, a skipped export, a type that degraded to
 * `unknown`, a version compared with itself, a package whose installed version
 * is not the one asked for — the honest answer is `inconclusive`, never
 * `safe`. `reasons` lists exactly what was left unchecked.
 */
export interface InconclusiveVerdict {
  readonly outcome: "inconclusive";
  /** Why the comparison could not be completed. Never empty. */
  readonly reasons: readonly InconclusiveReason[];
  /** User-friendly one-line summary built from `reasons`. */
  readonly message: string;
}

/**
 * Why a comparison could not be completed.
 *
 * - `same-version`: both sides are one version; there is nothing to compare.
 * - `version-mismatch`: the package found on disk is not the version asked for.
 * - `empty-surface`: one side exposed no exports at all, so extraction almost
 *   certainly failed (CommonJS packages, packages without types) rather than
 *   the package genuinely having no API.
 * - `skipped-export`: at least one export could not be extracted, so "no
 *   breaking changes" would only cover part of the API.
 * - `unreadable-type`: a type could not be rendered and degraded to `unknown`,
 *   which would compare equal to any other `unknown`.
 * - `registry-auth`: the registry answered `401`/`403` — a private or
 *   token-gated registry, which cannot be inspected at all.
 * - `registry-unreachable`: the registry could not be reached, so the package
 *   that should have been downloaded never arrived.
 * - `download-size-cap`: the download was bigger than the cap and was stopped.
 *   Stopping is the point, but the comparison it interrupted never happened.
 * - `download-deadline`: the download did not finish inside its overall time
 *   budget and was stopped.
 * - `invalid-package-name`: the name is not a package name, so it was refused
 *   before any request was made — a name to inspect, not a version to upgrade.
 */
export type InconclusiveReason =
  | { readonly kind: "same-version"; readonly version: string }
  | {
      readonly kind: "version-mismatch";
      readonly side: ComparisonSide;
      readonly expected: string;
      readonly actual: string;
    }
  | { readonly kind: "empty-surface"; readonly side: ComparisonSide }
  /**
   * The new version says it breaks something, and only the names in the
   * package's JavaScript could be compared. Finding none missing is not an answer.
   */
  | { readonly kind: "breaking-release"; readonly from: string; readonly to: string }
  | {
      readonly kind: "skipped-export";
      readonly side: ComparisonSide;
      readonly name: string;
      readonly skipped: SkippedExport["kind"];
      /**
       * Subpath the export was skipped in; absent for `"."`, so the common
       * single-entry-point case reads unchanged.
       */
      readonly subpath?: string;
    }
  | {
      readonly kind: "unreadable-type";
      readonly side: ComparisonSide;
      readonly name: string;
    }
  /**
   * The registry refused to reveal the package (`401`/`403`), for instance
   * because it is private or gated behind a token. `registry` is the
   * credential-free registry URL.
   */
  | { readonly kind: "registry-auth"; readonly registry: string }
  /**
   * The registry could not be reached, answered `429`/`5xx`, or never answered,
   * so the download the comparison depends on never happened. `detail` is the
   * credential-free explanation from the resolver.
   */
  | { readonly kind: "registry-unreachable"; readonly detail: string }
  /**
   * The download passed the size cap and was stopped rather than read whole.
   * `maxBytes` is the cap it ran into, and `part` says which half of the
   * download was over it — the package's record or its archive — when the caller
   * knows which one that was.
   */
  | {
      readonly kind: "download-size-cap";
      readonly packageName: string;
      readonly maxBytes: number;
      readonly part?: DownloadPart;
    }
  /**
   * The download did not finish inside its overall budget and was stopped.
   * `limitMs` is the budget that ran out.
   */
  | {
      readonly kind: "download-deadline";
      readonly packageName: string;
      readonly limitMs: number;
    }
  /**
   * The name is not a package name and was refused before any request. This is
   * a property of the input, not of the registry, so it is reported rather than
   * silently skipped.
   */
  | {
      readonly kind: "invalid-package-name";
      readonly packageName: string;
      readonly reason: string;
    };

/** Verification could not complete. */
export interface ErrorVerdict {
  readonly outcome: "error";
  /** User-friendly message describing why verification failed. */
  readonly message: string;
}

/**
 * The result of verifying one package version bump.
 *
 * One result per (package, candidate version) pair; multi-package runs
 * produce a list of these.
 */
export interface VerificationResult {
  /** Package that was verified. */
  readonly packageName: string;
  /** Version currently installed / declared. */
  readonly currentVersion: string;
  /** Candidate version the user asked to verify. */
  readonly candidateVersion: string;
  /** Whether the upgrade is safe, unsafe, or could not be verified. */
  readonly verdict: Verdict;
  /**
   * Detected breaking changes. Empty when the verdict is `'safe'`;
   * for `'error'` verdicts this is empty because comparison did not run.
   */
  readonly breakingChanges: readonly BreakingChange[];
  /** What was compared; absent when nothing was. */
  readonly basis?: SurfaceBasis;
}

/**
 * A cached API surface, as persisted in the SQLite store.
 *
 * The `surface` field is stored as serialized JSON; `analyzedAt` is an
 * ISO-8601 timestamp recorded when the surface was extracted.
 */
export interface CacheEntry {
  /** Package the cached surface belongs to. */
  readonly packageName: string;
  /** Package version the cached surface belongs to. */
  readonly version: string;
  /** The cached API surface itself. */
  readonly surface: ApiSurface;
  /** ISO-8601 timestamp of when the surface was analyzed. */
  readonly analyzedAt: string;
}

/** A single package to verify in one CLI invocation. */
export interface PackageTarget {
  /** Package name, e.g. `"lodash"` or `"@scope/pkg"`. */
  readonly name: string;
  /** Candidate version to verify, e.g. `"^5.0.0"` or `"5.0.0"`. */
  readonly version: string;
}

/**
 * Log levels intended for the tool (see `FLAMA_LOG_LEVEL`).
 *
 * No code reads `FLAMA_LOG_LEVEL` yet (see docs/security-model.md), and the
 * level is not yet validated at runtime. Treat this as the enum the logger will use, not as a
 * description of current behavior.
 */
export type LogLevel = "silent" | "error" | "warn" | "info" | "debug";

/**
 * The outcome of one check run against one changed package.
 *
 * Every check in Flama answers in these words, because the whole tool rests
 * on never reporting a pass for something that was not checked:
 * - `'pass'`: the check ran and found nothing wrong;
 * - `'fail'`: the check ran and found something wrong;
 * - `'differs'`: the check ran and the upgrade does change what the application
 *   runs. Only the two checks behind `proven` answer it. It is neither a defect
 *   nor a gap: it rules `proven` out and leaves `tested` to the other checks;
 * - `'unknown'`: the check did not run, crashed, timed out, or could not reach
 *   what it had to look at. `unknown` is never a pass.
 */
export type CheckStatus = "pass" | "fail" | "differs" | "unknown";

/**
 * The limit one check ran out of.
 *
 * Both mean the same thing — the check has not been checked — but they are the
 * two failures a run can prevent: a check that hangs is bounded by a time limit,
 * and one that fills the machine's memory is bounded by a memory limit. A report
 * that can tell them apart says which one to fix.
 */
export type CheckOverrun = "timeout" | "memory";

import type { PackageChange } from "./core/lockfile-diff.js";
import type { DownloadPart } from "./core/resolver-errors.js";

/**
 * The checks Flama knows about, by what they answer.
 */
export type CheckId =
  | "api-surface"
  | "app-usage"
  | "type-compile"
  | "build-test"
  | "reachability"
  | "build-output"
  | "coverage"
  | "trust"
  | "pr-contents";

/**
 * What kind of question a check answers.
 *
 * The category drives the verdict: `trust` and `pr-contents` are *gates*
 * (`GATE_CATEGORIES`) that can only force a review, while the other categories
 * are claims about the code itself.
 */
export type CheckCategory =
  | "compatibility"
  | "build-test"
  | "reachability"
  | "build-output"
  | "coverage"
  | "trust"
  | "pr-contents";

/** The categories that judge the pull request rather than the code. */
export const GATE_CATEGORIES: readonly CheckCategory[] = ["trust", "pr-contents"];

/** Whether `category` is a gate rather than a claim about the code. */
export function isGateCategory(category: CheckCategory): boolean {
  return GATE_CATEGORIES.includes(category);
}

/**
 * One check's answer about one changed package.
 *
 * `evidence` is what the check actually saw, in one sentence: the reason a
 * human reads when the verdict is not a merge. `reasons` lists, for an
 * `unknown`, what could not be checked.
 */
export interface CheckResult {
  /** Which check produced this result. */
  readonly check: CheckId;
  /** What kind of question it answers. */
  readonly category: CheckCategory;
  readonly status: CheckStatus;
  /** One-sentence summary of what the check found (never empty). */
  readonly evidence: string;
  /** For `unknown`: what could not be checked. For `differs`: what changed. */
  readonly reasons?: readonly string[];
  /**
   * Which limit an `unknown` check ran out of, when it was one of them:
   * `timeout` for a check that did not finish in time, `memory` for one that
   * used more than the limit one check is allowed. Absent for every other
   * `unknown`, which stopped for some reason the run can name in words.
   */
  readonly overrun?: CheckOverrun;
  /**
   * For a passing `build-output` check: the output was built and compared, and
   * the proof needs no other check. Absent when there was nothing to build.
   */
  readonly standalone?: boolean;
  /**
   * For a passing `reachability` check: both versions contain the same code, so
   * nothing about the project or the other checks can weaken the proof.
   */
  readonly sameCode?: boolean;
  /**
   * For a passing `reachability` check: neither the project nor a package it
   * installs loads a file that changed. As complete a proof as `sameCode`.
   */
  readonly unused?: boolean;
  /**
   * For a passing `app-usage` check: `false` when no file of the project imports
   * the package. What it exports is then a matter for the packages that use it.
   */
  readonly imported?: boolean;
  /**
   * For an `app-usage` check of a package no file imports: where the project
   * names it all the same, such as an npm script that runs its command.
   */
  readonly named?: string;
  /**
   * For an unknown `api-surface` check: the package did break something, and
   * what may use it could not be ruled out. Without it, nothing is known to
   * have broken.
   */
  readonly knownBreak?: boolean;
  /**
   * What the change does to the application, one entry per effect found.
   *
   * Present even on a passing check: a change in an export the app provably
   * does not use is still worth showing, and a check that answered `pass`
   * about the app's own usage has something to say about it.
   */
  readonly findings?: readonly CheckFinding[];
  /**
   * For a `coverage` check: changed, reachable code that the tests did not
   * run. Non-empty means the `tested` verdict may not merge by default.
   */
  readonly uncovered?: readonly string[];
  /**
   * For a `coverage` check: every changed unit, run or not, with where to look.
   *
   * The `uncovered` list is the subset that did not run; this carries the whole
   * picture, so a reader can see what *did* run and judge the check against it.
   */
  readonly coverage?: CoverageReport;
}

/**
 * One unit of code in a dependency: a function, or a run of top-level code.
 *
 * Units are what coverage is asked about. Offsets are UTF-16 code-unit offsets
 * into the file's source, which is what V8 coverage records too, so the two can
 * be lined up without a second source map. Not bytes: a file with anything
 * non-ASCII in it is longer in bytes than in code units, and mixing the two
 * would stop it ever matching its own length.
 */
export interface CodeUnit {
  readonly kind: "function" | "top-level";
  readonly name: string | undefined;
  /** Code-unit offset of the unit's first character in the file. */
  readonly startOffset: number;
  /** Code-unit offset just past the unit's last character. */
  readonly endOffset: number;
  readonly startLine: number;
  readonly endLine: number;
  /** The unit's source text, used to compare versions of it. */
  readonly text: string;
}

/**
 * One changed unit of code, and whether the application's tests ran it.
 *
 * `run` means a recorded range over this code executed at least once during the
 * test run. It does **not** mean the code is correct: a line that executes with
 * the wrong input, or with no assertion at all, is `run` as far as V8 is
 * concerned. Coverage answers "was this looked at", never "is it right".
 *
 * For a `top-level` unit the only range V8 records is the module's whole top
 * level, so `run` there means the coarser "the file loaded and its top level
 * executed" — V8 does not report which statement of it ran. A `function` unit is
 * answered at its own offsets.
 *
 * `unknown` is what a unit reads when coverage could not be mapped onto it —
 * the file ran from a bundle, a transpiled build, or somewhere this package does
 * not describe. Like `not-run`, it counts as uncovered.
 */
export interface CoverageEntry {
  /** Package-relative path, e.g. `dist/index.js`. */
  readonly file: string;
  /** Line in the version that holds the code; `1` for an unparsed file. */
  readonly line: number;
  /**
   * What the unit is.
   *
   * `unparsed-file` is not a unit the scanner found: it is a whole changed file
   * the scanner could not parse. It is reported because a file this package
   * cannot read is a hole in the measurement, never a clean bill.
   */
  readonly kind: "function" | "top-level" | "unparsed-file";
  /** The function's name, when it has one. */
  readonly name: string | undefined;
  /** What this version did to it. */
  readonly change: "added" | "removed" | "modified";
  readonly state: "run" | "not-run" | "unknown";
  /** Only for `unknown`: what stopped the check from deciding. */
  readonly why?: string;
}

/** What a coverage check found about one changed package. */
export interface CoverageReport {
  /** Every changed unit, run or not, in file order. */
  readonly entries: readonly CoverageEntry[];
  readonly run: number;
  readonly notRun: number;
  readonly unknown: number;
  /**
   * Whether the check narrowed the changed files down to the ones the app can
   * reach. `false` means every file counted, which is the safe direction.
   */
  readonly reachabilityNarrowed: boolean;
  /** How many coverage dumps the test run produced. */
  readonly dumps: number;
}

/**
 * One effect a check found on the application.
 *
 * Checks about the code do not only answer "yes" or "no": they say what the
 * change does *to this app*, and that answer comes in three grades.
 * - `breaking` the app uses it and it no longer works;
 * - `information` it changed and the app provably does not use it;
 * - `unknown` whether the app uses it could not be determined.
 *
 * A finding is evidence, so it always points somewhere a reader can look: an
 * app file and a line for anything the app itself is involved in.
 */
export interface CheckFinding {
  readonly status: "breaking" | "information" | "unknown";
  /** What kind of change produced it, e.g. `exports`, `engines`, `typecheck`. */
  readonly kind: string;
  /** One sentence, phrased for a reader who has not seen the manifests. */
  readonly message: string;
  /** App locations as `file:line`; empty when the app is not involved. */
  readonly locations: readonly string[];
  /** For `unknown`: what stopped the check from deciding. */
  readonly reasons: readonly string[];
}

/**
 * What the checks together proved about a changed package.
 *
 * - `proven`: nothing the project runs has changed;
 * - `tested`: nothing the project uses broke, and its tests ran the changed code;
 * - `untested`: nothing the project uses broke, but its tests do not show it;
 * - `reviewed`: the checks left it open, and a model that read the change and how it
 *   is used here said twice that it is safe. An opinion, not a proof;
 * - `breaking`: something the project uses broke;
 * - `inconclusive`: whether something it uses broke could not be decided.
 */
export type UpgradeVerdict =
  "proven" | "tested" | "reviewed" | "untested" | "breaking" | "inconclusive";

/** What a model said about an upgrade that the checks left open (`--review`). */
export interface ModelReview {
  readonly model: string;
  /** `none` when no review was made, or no answer could be used. */
  readonly verdict: "safe" | "breaks" | "unsure" | "none";
  readonly reasons: readonly string[];
}

/** Whether a human has to look, or the pull request may merge. */
export type MergeDecision = "merge" | "review";

/**
 * A verdict and the decision that follows from it.
 *
 * Produced by the pure {@link deriveCheckVerdict}; `reasons` explains the
 * verdict in one line per check that mattered.
 */
export interface CheckVerdict {
  readonly verdict: UpgradeVerdict;
  readonly decision: MergeDecision;
  /** Why: one entry per check finding that shaped the verdict. */
  readonly reasons: readonly string[];
}

/** Everything the checks found about one changed package. */
export interface PackageCheckReport {
  /** The dependency the checks ran against, as the lockfile diff described it. */
  readonly change: PackageChange;
  /** One result per check, in registry order. */
  readonly checks: readonly CheckResult[];
  /** What those results add up to. */
  readonly verdict: CheckVerdict;
  /**
   * Why only the supply-chain checks ran: the package cannot be installed on this
   * machine. It then says nothing about the code, and the run's verdict is about
   * the packages that can.
   */
  readonly notInstallable?: string;
  /** Set when the run was allowed to ask a model and the checks left this open. */
  readonly review?: ModelReview;
}

/** The package ecosystems Flama can check, or is learning to. */
export type EcosystemId = "npm" | "pnpm" | "python" | "nuget";

/**
 * What one `flama check --base <ref>` run concluded.
 *
 * This is also the `--json` document, so `exitCode` travels with it: a caller
 * that only reads the JSON still learns what the run decided.
 */
export interface CheckRunReport {
  /** The package ecosystem the run looked at. */
  readonly ecosystem: EcosystemId;
  /**
   * - `'no-changes'`: the lockfiles are identical to the base ref;
   * - `'not-checked'`: only development dependencies changed, which Flama does not
   *   check. The run does not hold back the merge, and claims nothing about them;
   * - `'compared'`: every changed package the application can run was checked;
   * - `'inconclusive'`: the diff itself could not be read, so nothing was checked.
   */
  readonly status: "no-changes" | "not-checked" | "compared" | "inconclusive";
  /** The ref the lockfiles were compared against. */
  readonly baseRef: string;
  /** One entry per checked package; empty when there were none. */
  readonly packages: readonly PackageCheckReport[];
  /** Changed development dependencies. Nothing looked at them. */
  readonly notChecked?: readonly PackageCheckReport["change"][];
  /**
   * The mode the run was under and what the switches did to its decision.
   *
   * Present whenever the run reached a decision, so a record of it cannot be
   * read later as a claim it did not make: a `merge` decision out of a
   * report-only run says "a human, please", and the report says so.
   */
  readonly runMode?: RunModeSummary;
  /**
   * The pull request's verdict, or `null` when there was nothing to check.
   */
  readonly verdict: UpgradeVerdict | null;
  readonly decision: MergeDecision;
  /** Why, one line per finding. Never a claim about something unchecked. */
  readonly reasons: readonly string[];
  /**
   * The pull-request contents result, when this run has one to show.
   *
   * Present even when no dependency changed, because the contents gate asks
   * about the whole pull request and that question is asked either way.
   */
  readonly contents?: CheckResult;
  /** The exit code the command ends with. */
  readonly exitCode: number;
  /**
   * Where the decision line for this run was appended, when `--record` named a file.
   *
   * `flama audit` reads those lines to compare decisions with what happened
   * afterwards (`docs/auto-merge.md`).
   */
  readonly recorded?: string;
}

/**
 * The mode a run was under, and what the switches did to its decision.
 *
 * A run states its mode so a decision on record cannot be read as a claim it did
 * not make.
 */
export interface RunModeSummary {
  /** Whether the base-ref policy is `reportOnly`. */
  readonly reportOnly: boolean;
  /**
   * The decision the checks reached before the report-only and auto-merge
   * switches were applied. The same as the run's own decision unless one of them
   * capped it.
   */
  readonly decisionBeforeSwitches: MergeDecision;
  /**
   * Which switch turned a `merge` decision into a review, when one was turned.
   * Absent when nothing capped the decision.
   */
  readonly cappedBy?: "report-only" | "auto-merge off";
  /** The auto-merge state the run saw, including the kill switch it read. */
  readonly autoMerge: AutoMergeSummary;
}

/**
 * Whether auto-merge may act on this repository's decisions, as a run read it.
 *
 * `enabled` is `true` when the base-ref policy says nothing about auto-merge: an
 * unstated repository is an undecided one, not a refused one. `stated` tells the
 * two apart, so no report ever claims a repository switched something on that it
 * never did.
 */
export interface AutoMergeSummary {
  /** Whether auto-merge is turned on: stated `enabled`, or nothing stated. */
  readonly enabled: boolean;
  /** False when the base-ref policy said nothing about auto-merge at all. */
  readonly stated: boolean;
  /** Whether `FLAMA_DISABLE_AUTO_MERGE` was set: the switch that needs no commit. */
  readonly killSwitch: boolean;
  /** Security pull requests the bar needs, when the repository set one. */
  readonly minSecurityPrs: number | undefined;
  /** Wrong `merge` decisions the bar tolerates, when the repository set one. */
  readonly maxWrongMergeDecisions: number | undefined;
}

/**
 * What happened to a pull request after Flama decided.
 *
 * The middle three are the ways a merge turns out to have been wrong: a human had
 * to patch it, revert it, or roll it back. `unknown` is the honest answer when
 * nobody has looked yet, and it never counts as a right decision.
 */
export type DecisionOutcome =
  "merged" | "fixed-by-hand" | "reverted" | "rolled-back" | "not-merged" | "unknown";

/** Every {@link DecisionOutcome} a line may hold, in the order the audit lists them. */
export const DECISION_OUTCOMES: readonly DecisionOutcome[] = [
  "merged",
  "fixed-by-hand",
  "reverted",
  "rolled-back",
  "not-merged",
  "unknown",
];

/** Outcomes that mean the merge had to be undone: a wrong `merge` decision. */
export const UNDONE_OUTCOMES: readonly DecisionOutcome[] = [
  "fixed-by-hand",
  "reverted",
  "rolled-back",
];

/** Outcomes that say something happened to the pull request at all. */
export const RESOLVED_OUTCOMES: readonly DecisionOutcome[] = [
  "merged",
  "fixed-by-hand",
  "reverted",
  "rolled-back",
  "not-merged",
];

/** One dependency change a decision covered. */
export interface DecisionPackage {
  /** Package name. */
  readonly name: string;
  /** Version the base lockfile held; `undefined` when the package was added. */
  readonly fromVersion: string | undefined;
  /** Version the pull request moves to; `undefined` when the package was removed. */
  readonly toVersion: string | undefined;
}

/**
 * One line of the decision log: what Flama decided about one pull request.
 *
 * Appended by `flama check --record <path>` and read by `flama audit`.
 * It is never edited afterwards: the point is to compare a decision with what
 * happened, so the decision has to be a record made at the time.
 */
export interface DecisionRecord {
  /** Repository the decision was about, when the run knew it. */
  readonly repository?: string;
  /** Pull request number, when the run was given one. */
  readonly pr?: number;
  /** Whether the pull request is a security one, when the run was told. */
  readonly security?: boolean;
  /** The decision the run reached, after every switch was applied. */
  readonly decision: MergeDecision;
  /**
   * What the checks decided before the report-only and auto-merge switches capped
   * it; `decision` above is the decision that was actually reported.
   *
   * A report-only repository reports `review` on every line while the check itself
   * decided `merge`. `flama audit` counts on this field, so a trial can earn
   * its bar without anything merging, and `decision` stays on the line so it still
   * says what the repository was told.
   */
  readonly decisionBeforeSwitches?: MergeDecision;
  /** The verdict word behind it (`proven`, `breaking`, …), when there was one. */
  readonly verdict?: string;
  /** Exit code the run ended with. */
  readonly exitCode: number;
  /** What the run decided about, package by package. */
  readonly packages: readonly DecisionPackage[];
  /** Whether the run was in report-only mode. */
  readonly reportOnly: boolean;
  /** When the run was made, as an ISO timestamp. */
  readonly checkedAt: string;
}

/** One line of the outcome log: what happened to a pull request afterwards. */
export interface OutcomeRecord {
  /** Pull request number, when the line is about a numbered pull request. */
  readonly pr?: number;
  /** Package the line is about, for an outcome recorded per package. */
  readonly name?: string;
  /** Version the line is about, read together with {@link OutcomeRecord.name}. */
  readonly toVersion?: string;
  /** What happened. */
  readonly outcome: DecisionOutcome;
  /** Where the answer came from, so a reader can go and check it. */
  readonly source?: string;
  /** When it was recorded, so two outcome lines can be put in order. */
  readonly at?: string;
}

/** Command-line arguments for the `check` command. */
export interface CheckCommandOptions {
  /** Git ref to compare the working tree's lockfiles against. */
  readonly base: string;
  /** Emit machine-readable JSON instead of the terminal report. */
  readonly json: boolean;
}

/** Command-line arguments for the `verify` command. */
export interface CliOptions {
  /** Packages to verify (at least one). */
  readonly packages: readonly PackageTarget[];
  /** Emit machine-readable JSON instead of the terminal report. */
  readonly json: boolean;
  /** Directory for the SQLite cache; overrides `FLAMA_CACHE_DIR`. */
  readonly cacheDir?: string;
  /** Log verbosity; overrides `FLAMA_LOG_LEVEL`. */
  readonly logLevel?: LogLevel;
}
