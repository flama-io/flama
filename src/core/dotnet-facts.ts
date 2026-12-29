/**
 * What the .NET helper can be asked, and the form of its answers.
 *
 * `helpers/dotnet/` finds these facts. What they mean for a pull request is decided
 * by the checks. An answer of another form than expected is refused, never guessed at.
 */

import { count, flag, list, oneOf, record, text } from "./facts-form.js";
import { askHelper, type HelperAnswer, type HelperOptions, type HelperTool } from "./helper.js";

export interface DotnetFinding {
  readonly file: string;
  readonly line: number;
  /** The compiler's own code, such as `CS1503`. */
  readonly code: string;
  readonly message: string;
}

/**
 * A call that compiles with both versions and means something else with the new one.
 *
 * - `overload`: another method is called, although the old one is still there.
 * - `replaced`: the old method is gone and another one takes the call. Most often it
 *   got one more optional parameter.
 * - `default`: a value that the call leaves out has changed.
 */
export interface DotnetRebound {
  readonly file: string;
  readonly line: number;
  readonly kind: "overload" | "replaced" | "default";
  readonly before: string;
  readonly after: string;
}

export interface DotnetComparison {
  readonly files: number;
  /** What the project uses of the changed packages. */
  readonly uses: readonly {
    readonly name: string;
    readonly count: number;
    readonly first: { readonly file: string; readonly line: number };
  }[];
  /** Errors that only the new version gives. */
  readonly breaks: readonly DotnetFinding[];
  /** Uses of something that the new version marks as obsolete. */
  readonly obsolete: readonly DotnetFinding[];
  readonly rebound: readonly DotnetRebound[];
  /**
   * Errors that the old version gives too, for example where a source generator would
   * have written code. What the upgrade does in these places is not known.
   */
  readonly notUnderstood: readonly DotnetFinding[];
}

export interface DotnetProject {
  readonly sources: readonly string[];
  /** Every package assembly the project is compiled against, before and after. */
  readonly before: readonly string[];
  readonly after: readonly string[];
  /** Names of the assemblies in the changed packages. */
  readonly changed: readonly string[];
  readonly usings?: readonly string[];
  readonly defines?: readonly string[];
  /**
   * Names such as `Microsoft.AspNetCore.App`, taken from the SDK in its own version, or
   * folders with the reference assemblies. The default is `Microsoft.NETCore.App` alone.
   */
  readonly frameworks?: readonly string[];
  readonly languageVersion?: string;
  readonly nullable?: boolean;
  readonly unsafe?: boolean;
}

/** Compiles the project's source against both versions and compares the results. */
export function compareDotnet(
  tool: HelperTool,
  project: DotnetProject,
  options?: HelperOptions,
): Promise<HelperAnswer<DotnetComparison>> {
  const job = { nullable: false, unsafe: false, ...project, question: "compare" };
  return askHelper(tool, job, readComparison, options);
}

export interface DotnetApi {
  /** How many types and members each version offers. */
  readonly before: number;
  readonly after: number;
  readonly added: number;
  readonly changes: readonly {
    /** `demanded` is a new member that whoever implements or extends the type has to write. */
    readonly kind: "removed" | "changed" | "demanded";
    /** The name in the form of XML documentation, such as `M:Lib.Log.Write(System.String)`. */
    readonly name: string;
    readonly before: string;
    readonly after: string;
  }[];
}

/** Compares what two versions of a package offer to others. */
export function compareDotnetApi(
  tool: HelperTool,
  versions: {
    readonly before: readonly string[];
    readonly after: readonly string[];
    readonly with?: readonly string[];
    readonly frameworks?: readonly string[];
  },
  options?: HelperOptions,
): Promise<HelperAnswer<DotnetApi>> {
  return askHelper(tool, { ...versions, question: "surface" }, readApi, options);
}

export interface DotnetLinks {
  /** How many types and members the users take from the old version. */
  readonly checked: number;
  /** How many of them could not be followed in the new version. */
  readonly notKnown: number;
  readonly missing: readonly {
    readonly user: string;
    readonly type: string;
    /** Absent when it is the type itself. */
    readonly member: string | null;
    readonly typeGone: boolean;
  }[];
}

/**
 * Checks that compiled packages still find everything they take from a changed one.
 *
 * What is missing stops the program only when it gets there, with a
 * `MissingMethodException` or a `TypeLoadException`. No build shows it.
 */
export function checkDotnetLinks(
  tool: HelperTool,
  packages: {
    readonly users: readonly string[];
    readonly before: readonly string[];
    readonly after: readonly string[];
    readonly with?: readonly string[];
  },
  options?: HelperOptions,
): Promise<HelperAnswer<DotnetLinks>> {
  return askHelper(tool, { ...packages, question: "links" }, readLinks, options);
}

export interface DotnetUsed {
  /** The given files, with the framework's own copy in place of an older one. */
  readonly files: readonly string[];
  /** Names of the assemblies that the framework has too. */
  readonly shared: readonly string[];
  /** The version of the framework that was taken from the SDK; empty when a folder was given. */
  readonly version: string;
}

/** Tells which assemblies a program uses when both a package and .NET itself bring one. */
export function usedAssemblies(
  tool: HelperTool,
  job: { readonly packages: readonly string[]; readonly frameworks?: readonly string[] },
  options?: HelperOptions,
): Promise<HelperAnswer<DotnetUsed>> {
  return askHelper(tool, { ...job, question: "used" }, readUsed, options);
}

const place = { file: text, line: count };
const finding = record({ ...place, code: text, message: text });
const comparison = record({
  files: count,
  uses: list(record({ name: text, count, first: record(place) })),
  breaks: list(finding),
  obsolete: list(finding),
  rebound: list(
    record({ ...place, kind: oneOf("overload", "replaced", "default"), before: text, after: text }),
  ),
  notUnderstood: list(finding),
});
const api = record({
  before: count,
  after: count,
  added: count,
  changes: list(
    record({
      kind: oneOf("removed", "changed", "demanded"),
      name: text,
      before: text,
      after: text,
    }),
  ),
});
const links = record({
  checked: count,
  notKnown: count,
  missing: list(
    record({
      user: text,
      type: text,
      member: (value) => value === null || text(value),
      typeGone: flag,
    }),
  ),
});

const used = record({ files: list(text), shared: list(text), version: text });

const readUsed = (facts: unknown): DotnetUsed | undefined =>
  used(facts) ? (facts as DotnetUsed) : undefined;
const readComparison = (facts: unknown): DotnetComparison | undefined =>
  comparison(facts) ? (facts as DotnetComparison) : undefined;
const readApi = (facts: unknown): DotnetApi | undefined =>
  api(facts) ? (facts as DotnetApi) : undefined;
const readLinks = (facts: unknown): DotnetLinks | undefined =>
  links(facts) ? (facts as DotnetLinks) : undefined;
