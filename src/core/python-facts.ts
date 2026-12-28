/**
 * What the Python helper can be asked, and the form of its answers.
 *
 * `helpers/python/` finds these facts by reading source. What they mean for a pull
 * request is decided by the checks. An answer of another form than expected is refused.
 */

import { count, flag, list, oneOf, record, text } from "./facts-form.js";
import { askHelper, PYTHON_HELPER, type HelperAnswer, type HelperOptions } from "./helper.js";

interface Place {
  readonly file: string;
  readonly line: number;
  /** What is used there, such as `flask.Flask().route`. */
  readonly name: string;
}

export interface PythonBreak extends Place {
  /** `gone`, a call that no longer fits its function, or a function that now has to be awaited. */
  readonly kind: "gone" | "call" | "async";
  readonly message: string;
  /** `false` when something in between, such as a decorator, could make it work after all. */
  readonly sure: boolean;
  /** The project handles this failure, for example with `except ImportError`. */
  readonly expected: boolean;
}

/** A call that fits both versions and may do something else with the new one. */
export interface PythonChange extends Place {
  /** `default`: a value that the call leaves out. `position`: an argument that now goes to another name. */
  readonly kind: "default" | "position";
  readonly before: string;
  readonly after: string;
}

export interface PythonComparison {
  readonly files: number;
  /** Files of the project that are not valid for the Python on this machine. */
  readonly notRead: readonly string[];
  readonly uses: readonly {
    readonly name: string;
    readonly count: number;
    readonly first: { readonly file: string; readonly line: number };
  }[];
  readonly breaks: readonly PythonBreak[];
  readonly changed: readonly PythonChange[];
  /** Calls of functions that only the new version warns about. */
  readonly obsolete: readonly Place[];
  /** Uses for which the source does not tell: whether a `name` is there, or whether a `call` fits. */
  readonly notKnown: readonly (Place & {
    readonly about: "name" | "call";
    readonly reason: string;
  })[];
}

export interface PythonVersions {
  /** Folders with the unpacked package, before and after the upgrade. */
  readonly before: readonly string[];
  readonly after: readonly string[];
}

/** Follows every use of a package in the project's source through both versions. */
export function comparePython(
  project: PythonVersions & { readonly sources: readonly string[] },
  options?: HelperOptions,
): Promise<HelperAnswer<PythonComparison>> {
  return askHelper(PYTHON_HELPER, { ...project, question: "compare" }, readComparison, options);
}

export interface PythonApi {
  /** How many public names the old version offers. */
  readonly before: number;
  readonly notKnown: number;
  readonly changes: readonly {
    readonly kind: "removed" | "changed";
    readonly name: string;
    readonly before: string;
    readonly after: string;
  }[];
}

/** Compares what two versions of a package offer to others. */
export function comparePythonApi(
  versions: PythonVersions,
  options?: HelperOptions,
): Promise<HelperAnswer<PythonApi>> {
  return askHelper(PYTHON_HELPER, { ...versions, question: "surface" }, readApi, options);
}

const place = { file: text, line: count, name: text };
const comparison = record({
  files: count,
  notRead: list(text),
  uses: list(record({ name: text, count, first: record({ file: text, line: count }) })),
  breaks: list(
    record({
      ...place,
      kind: oneOf("gone", "call", "async"),
      message: text,
      sure: flag,
      expected: flag,
    }),
  ),
  changed: list(
    record({ ...place, kind: oneOf("default", "position"), before: text, after: text }),
  ),
  obsolete: list(record(place)),
  notKnown: list(record({ ...place, about: oneOf("name", "call"), reason: text })),
});
const api = record({
  before: count,
  notKnown: count,
  changes: list(
    record({ kind: oneOf("removed", "changed"), name: text, before: text, after: text }),
  ),
});

const readComparison = (facts: unknown): PythonComparison | undefined =>
  comparison(facts) ? (facts as PythonComparison) : undefined;
const readApi = (facts: unknown): PythonApi | undefined =>
  api(facts) ? (facts as PythonApi) : undefined;
