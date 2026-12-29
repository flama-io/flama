/**
 * The part of semver range handling Flama needs, and nothing more.
 *
 * `flama check` has to compare two *ranges*, not two versions: the Node
 * versions the app says it supports against the `engines.node` a new package
 * version asks for, and a peer dependency range against the range the app
 * declares for that peer. Neither question can be answered by string equality,
 * and pulling the whole `semver` package in for four comparisons would be a
 * dependency this repository does not want.
 *
 * What is supported is the subset npm writes in practice: `^`, `~`, `>=`, `>`,
 * `<`, `<=`, `=`, exact versions, `x`/`*` wildcards, `18`/`18.2` partials, and
 * `||` unions. Every one of those reduces to a set of half-open intervals, so
 * "can these two ranges both be satisfied?" becomes interval intersection.
 *
 * What is *not* supported returns `undefined` rather than a guess — hyphen
 * ranges (`1.2.3 - 2.3.4`), `x`-ranges combined with `||` in exotic ways, and
 * any range the parser does not recognise. Callers must treat `undefined` as
 * "cannot decide" and report it; a fabricated `false` would turn an unknown
 * into a clean bill of health.
 *
 * A prerelease (`1.0.0-beta.1`) satisfies a range only when the range names a
 * prerelease of the same `major.minor.patch`, as npm has it. {@link rangesOverlap}
 * compares ranges without looking at prerelease tags.
 */

/** A parsed semantic version. */
export interface ParsedVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[] | undefined;
}

/** One end of a range interval. */
export interface VersionBound {
  readonly version: ParsedVersion;
  /** Whether the bound itself satisfies the range. */
  readonly inclusive: boolean;
}

/** A half-open interval of versions: everything between `lower` and `upper`. */
export interface VersionInterval {
  readonly lower: VersionBound | undefined;
  readonly upper: VersionBound | undefined;
}

/** A parsed range: the `||` terms, each an intersection of intervals. */
export interface ParsedRange {
  readonly raw: string;
  readonly intervals: readonly VersionInterval[];
}

const FULL_VERSION = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const PARTIAL_VERSION = /^v?(\d+)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?$/;
const COMPARATOR = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/;

/** Unbounded interval: every version satisfies it (`*`, or an empty range). */
const ANY: VersionInterval = { lower: undefined, upper: undefined };

/** Parses a full `major.minor.patch[-prerelease]` version. */
function parseVersion(text: string): ParsedVersion | undefined {
  const match = FULL_VERSION.exec(text.trim());
  if (match === null) {
    return undefined;
  }
  const prerelease = match[4];
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: prerelease === undefined ? undefined : prerelease.split("."),
  };
}

/** Compares prerelease identifiers the way semver says: numeric sorts lower. */
function comparePrerelease(a: readonly string[], b: readonly string[]): number {
  const shared = Math.min(a.length, b.length);
  for (let index = 0; index < shared; index += 1) {
    const left = a[index] ?? "";
    const right = b[index] ?? "";
    const leftNumeric = /^\d+$/.test(left);
    const rightNumeric = /^\d+$/.test(right);
    if (leftNumeric && rightNumeric) {
      const difference = Number(left) - Number(right);
      if (difference !== 0) {
        return difference;
      }
    } else if (leftNumeric !== rightNumeric) {
      // Numeric identifiers always have lower precedence.
      return leftNumeric ? -1 : 1;
    } else if (left !== right) {
      return left < right ? -1 : 1;
    }
  }
  return a.length - b.length;
}

/**
 * Compares two versions.
 *
 * @returns A negative number, `0` or a positive number, or `undefined` when
 *   either side is not a version this module can read.
 */
export function compareVersions(a: string, b: string): number | undefined {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (left === undefined || right === undefined) {
    return undefined;
  }
  return compareParsed(left, right);
}

/** Compares two parsed versions, prerelease tags included. */
function compareParsed(left: ParsedVersion, right: ParsedVersion): number {
  const difference = compareWithoutPrerelease(left, right);
  if (difference !== 0) {
    return difference;
  }
  if (left.prerelease === undefined && right.prerelease === undefined) {
    return 0;
  }
  if (left.prerelease === undefined) {
    return 1;
  }
  if (right.prerelease === undefined) {
    return -1;
  }
  return comparePrerelease(left.prerelease, right.prerelease);
}

/** Compares two parsed versions, ignoring prerelease tags. */
function compareWithoutPrerelease(a: ParsedVersion, b: ParsedVersion): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

/** `>=major.minor.patch` for a partial like `18` or `18.2`. */
function floorOf(
  major: number,
  minor: number | undefined,
  patch: number | undefined,
): ParsedVersion {
  return { major, minor: minor ?? 0, patch: patch ?? 0, prerelease: undefined };
}

/** True when a partial component was written as `x`, `*` or left out. */
function isWildcard(component: string | undefined): boolean {
  return component === undefined || component === "x" || component === "X" || component === "*";
}

/**
 * Builds the interval one comparator stands for.
 *
 * `^` and `~` are expanded to the `>=`/`<` pair npm gives them, including the
 * `0.x` and `0.0.x` cases where a change in the leading zero is breaking.
 *
 * @returns `undefined` for anything this module does not understand.
 */
function comparatorInterval(text: string): VersionInterval | undefined {
  const trimmed = text.trim();
  if (trimmed === "" || trimmed === "*" || trimmed === "x") {
    return { ...ANY };
  }
  const match = COMPARATOR.exec(trimmed);
  if (match === null) {
    return undefined;
  }
  const operator = match[1] ?? "=";
  const operand = match[2]?.trim() ?? "";
  const full = parseVersion(operand);
  if (full !== undefined) {
    const version: VersionBound["version"] = {
      major: full.major,
      minor: full.minor,
      patch: full.patch,
      prerelease: full.prerelease,
    };
    const bound = (inclusive: boolean): VersionBound => ({ version, inclusive });
    switch (operator) {
      case ">=":
        return { lower: bound(true), upper: undefined };
      case ">":
        return { lower: bound(false), upper: undefined };
      case "<=":
        return { lower: undefined, upper: bound(true) };
      case "<":
        return { lower: undefined, upper: bound(false) };
      case "=":
        return { lower: bound(true), upper: bound(true) };
      case "^":
        return caretInterval(version);
      case "~":
        return tildeInterval(version);
      default:
        // An exact version written without an operator.
        return { lower: bound(true), upper: bound(true) };
    }
  }

  // A partial operand: `18`, `18.2`, `18.x`, `^18`, `~18.2`.
  const partial = PARTIAL_VERSION.exec(operand);
  if (partial === null) {
    return undefined;
  }
  const major = Number(partial[1]);
  const minor = isWildcard(partial[2]) ? undefined : Number(partial[2]);
  const patch = isWildcard(partial[3]) ? undefined : Number(partial[3]);

  if (operator === "^" || operator === "~") {
    const floor = floorOf(major, minor, patch);
    const upper = operator === "^" ? caretUpperBound(major, minor, patch) : nextAfter(major, minor);
    return {
      lower: { version: floor, inclusive: true },
      upper: { version: upper, inclusive: false },
    };
  }
  if (operator === ">" || operator === ">=") {
    // `>18` leaves out all of 18, so it starts at 19.
    const version = operator === ">" ? nextAfter(major, minor) : floorOf(major, minor, patch);
    return { lower: { version, inclusive: true }, upper: undefined };
  }
  if (operator === "<" || operator === "<=") {
    // `<=18` takes in all of 18, so it ends before 19.
    const version = operator === "<=" ? nextAfter(major, minor) : floorOf(major, minor, patch);
    return { lower: undefined, upper: { version, inclusive: false } };
  }

  // A bare partial is an `x`-range: `18` means `>=18.0.0 <19.0.0`.
  const lower = floorOf(major, minor, patch);
  if (minor === undefined) {
    return {
      lower: { version: lower, inclusive: true },
      upper: {
        version: { major: major + 1, minor: 0, patch: 0, prerelease: undefined },
        inclusive: false,
      },
    };
  }
  if (patch === undefined) {
    return {
      lower: { version: lower, inclusive: true },
      upper: {
        version: { major, minor: minor + 1, patch: 0, prerelease: undefined },
        inclusive: false,
      },
    };
  }
  const exact = floorOf(major, minor, patch);
  return { lower: { version: exact, inclusive: true }, upper: { version: exact, inclusive: true } };
}

/** The first version after every one a partial stands for: `18` ends at 19.0.0. */
function nextAfter(major: number, minor: number | undefined): ParsedVersion {
  return minor === undefined ? floorOf(major + 1, 0, 0) : floorOf(major, minor + 1, 0);
}

/** The exclusive upper bound a caret allows: the leftmost non-zero part is fixed. */
function caretUpperBound(
  major: number,
  minor: number | undefined,
  patch: number | undefined,
): ParsedVersion {
  if (major !== 0) {
    return { major: major + 1, minor: 0, patch: 0, prerelease: undefined };
  }
  if (minor === undefined) return floorOf(1, 0, 0);
  if (minor !== 0 || patch === undefined) return floorOf(0, minor + 1, 0);
  return floorOf(0, 0, patch + 1);
}

/** `^1.2.3` — the floor, and the exclusive upper bound for that leading zero. */
function caretInterval(version: ParsedVersion): VersionInterval {
  return {
    lower: { version, inclusive: true },
    upper: {
      version: caretUpperBound(version.major, version.minor, version.patch),
      inclusive: false,
    },
  };
}

/** `~1.2.3` — `>=1.2.3 <1.3.0`. */
function tildeInterval(version: ParsedVersion): VersionInterval {
  return {
    lower: { version, inclusive: true },
    upper: {
      version: { major: version.major, minor: version.minor + 1, patch: 0, prerelease: undefined },
      inclusive: false,
    },
  };
}

/** Intersects two intervals, or returns `undefined` when they are disjoint. */
function intersect(a: VersionInterval, b: VersionInterval): VersionInterval | undefined {
  const lower = laterBound(a.lower, b.lower);
  const upper = earlierBound(a.upper, b.upper);
  if (lower !== undefined && upper !== undefined) {
    const order = compareWithoutPrerelease(lower.version, upper.version);
    if (order > 0 || (order === 0 && !(lower.inclusive && upper.inclusive))) {
      return undefined;
    }
  }
  return { lower, upper };
}

function laterBound(
  a: VersionBound | undefined,
  b: VersionBound | undefined,
): VersionBound | undefined {
  if (a === undefined) {
    return b;
  }
  if (b === undefined) {
    return a;
  }
  const order = compareWithoutPrerelease(a.version, b.version);
  if (order !== 0) {
    return order > 0 ? a : b;
  }
  // Same version: both bounds apply, so it is out when either leaves it out.
  return a.inclusive ? b : a;
}

function earlierBound(
  a: VersionBound | undefined,
  b: VersionBound | undefined,
): VersionBound | undefined {
  if (a === undefined) {
    return b;
  }
  if (b === undefined) {
    return a;
  }
  const order = compareWithoutPrerelease(a.version, b.version);
  if (order !== 0) {
    return order < 0 ? a : b;
  }
  return a.inclusive ? b : a;
}

/** The comparators of one `||` term. */
function comparatorsOf(term: string): string[] {
  return (
    term
      .trim()
      // npm allows a space after the operator: `>= 18`.
      .replace(/(>=|<=|>|<|=|\^|~)\s+/g, "$1")
      .split(/\s+/)
      .filter((part) => part !== "")
  );
}

/** One `||` term: comparators separated by whitespace, all of which apply. */
function parseTerm(term: string): VersionInterval | undefined {
  const comparators = comparatorsOf(term);
  if (comparators.length === 0) {
    return { ...ANY };
  }
  let interval: VersionInterval | undefined = { ...ANY };
  for (const comparator of comparators) {
    const next = comparatorInterval(comparator);
    if (next === undefined) {
      return undefined;
    }
    interval = intersect(interval, next);
    if (interval === undefined) {
      return undefined;
    }
  }
  return interval;
}

/**
 * Parses an npm range into intervals.
 *
 * @returns `undefined` when any part of the range is not understood — the
 *   caller must then report that it could not be compared.
 */
export function parseRange(range: string): ParsedRange | undefined {
  const raw = range.trim();
  if (raw === "" || raw === "*" || raw === "x") {
    return { raw, intervals: [{ ...ANY }] };
  }
  if (raw.includes(" - ")) {
    // Hyphen ranges are a documented npm feature this module declines.
    return undefined;
  }
  const intervals: VersionInterval[] = [];
  for (const term of raw.split("||")) {
    const interval = parseTerm(term);
    if (interval === undefined) {
      return undefined;
    }
    intervals.push(interval);
  }
  return { raw, intervals };
}

/** True when a version sits inside one interval. */
function inInterval(version: ParsedVersion, { lower, upper }: VersionInterval): boolean {
  if (lower !== undefined) {
    const order = compareParsed(version, lower.version);
    if (order < 0 || (order === 0 && !lower.inclusive)) return false;
  }
  if (upper !== undefined) {
    const order = compareParsed(version, upper.version);
    if (order > 0 || (order === 0 && !upper.inclusive)) return false;
  }
  return true;
}

/** Tests a version against one `||` term, each comparator on its own. */
function inTerm(version: ParsedVersion, term: string): boolean | undefined {
  const intervals = comparatorsOf(term).map(comparatorInterval);
  if (!intervals.every((interval) => interval !== undefined)) return undefined;
  if (!intervals.every((interval) => inInterval(version, interval))) return false;
  // Whoever asks for `^1.2.3` did not ask for a prerelease.
  return (
    version.prerelease === undefined ||
    intervals.some(({ lower, upper }) =>
      [lower, upper].some(
        (bound) =>
          bound?.version.prerelease !== undefined &&
          compareWithoutPrerelease(bound.version, version) === 0,
      ),
    )
  );
}

/**
 * Tests one version against one range.
 *
 * @returns `true`/`false`, or `undefined` when the version or the range cannot be
 *   read. A term that can be read and fits is enough for `true`.
 */
export function satisfies(version: string, range: string): boolean | undefined {
  const candidate = parseVersion(version);
  if (candidate === undefined || range.includes(" - ")) {
    return undefined;
  }
  const answers = range.split("||").map((term) => inTerm(candidate, term));
  if (answers.includes(true)) return true;
  return answers.includes(undefined) ? undefined : false;
}

/** True when two intervals share at least one version. */
function intervalsOverlap(a: VersionInterval, b: VersionInterval): boolean {
  const lower = laterBound(a.lower, b.lower);
  const upper = earlierBound(a.upper, b.upper);
  if (lower === undefined && upper === undefined) {
    return true;
  }
  if (lower === undefined || upper === undefined) {
    return true;
  }
  const order = compareWithoutPrerelease(lower.version, upper.version);
  if (order < 0) {
    return true;
  }
  return order === 0 && lower.inclusive && upper.inclusive;
}

/**
 * Asks whether one version could satisfy two ranges at once.
 *
 * This is the question the compatibility check answers for peer dependencies:
 * "the package now peers `react ^19`, the app declares `react ^18`" is a
 * conflict, "the app declares `>=17`" is not, even though the two ranges are
 * written differently.
 *
 * @returns `true` when both ranges admit a common version, `false` when they
 *   are disjoint, and `undefined` when either range cannot be parsed.
 */
export function rangesOverlap(a: string, b: string): boolean | undefined {
  const left = parseRange(a);
  const right = parseRange(b);
  if (left === undefined || right === undefined) {
    return undefined;
  }
  return left.intervals.some((leftInterval) =>
    right.intervals.some((rightInterval) => intervalsOverlap(leftInterval, rightInterval)),
  );
}
