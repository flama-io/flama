/**
 * Turning a `pnpm-lock.yaml` key into a name and a version.
 *
 * pnpm identifies a package in two notations, and both are load-bearing: a v6
 * key is `/name@version`, a v9 one is `name@version`, and an importer's
 * dependency can hold either. Neither can be split at a fixed character — a
 * scope owns an `@` and a `/`, a git reference can own an `@` or a `#`, and a
 * peer suffix owns a `(` — so each `split*` function here is about one shape
 * and nothing else.
 *
 * What all of them share is the rule in `plainVersion`: a peer suffix does not
 * identify a package. See `pnpm-lockfile-layout.ts` for why that is the case.
 */

/** A name/version pair, with any peer suffix stripped. */
export interface PackageKey {
  readonly name: string;
  readonly version: string;
}

/** The version part of a `name@version` key. */
export function versionOf(id: string): string {
  return id.slice(id.lastIndexOf("@") + 1);
}

/**
 * The version a recorded value names, without any peer-dependency suffix.
 *
 * Both v6 and v9 wrap the peers in `()`. A `_` cannot be part of a version, so
 * what follows one is cut too.
 */
export function plainVersion(value: string): string {
  let text = value.trim();
  for (const marker of ["(", "_"]) {
    const cut = text.indexOf(marker);
    if (cut !== -1) {
      text = text.slice(0, cut);
    }
  }
  return text.trim();
}

/**
 * Splits a lockfile key into a name and a version.
 *
 * Three shapes occur: v9's `name@1.0.0`, v9's peer build
 * `name@1.0.0(react@18.0.0)`, and v6's `/name@1.0.0`, which is the
 * same behind a slash. (`/name/1.0.0` is v5, which Flama does not read.)
 */
export function splitKey(key: string): PackageKey | undefined {
  const trimmed = key.trim();
  return trimmed.startsWith("/") ? splitSlashedKey(trimmed) : splitAtKey(trimmed);
}

/** A v6 key: `/left-pad@1.3.0`, `/@acme/lib@1.0.0(react@18.0.0)`: a v9 key after a slash. */
export function splitSlashedKey(key: string): PackageKey | undefined {
  return splitAtKey(key.slice(1));
}

/** A v9 key: `name@1.0.0`, `@scope/name@1.0.0`, or with a peer suffix. */
export function splitAtKey(key: string): PackageKey | undefined {
  const base = key.split(/[()]/u)[0] ?? "";
  const at = base.lastIndexOf("@");
  if (at <= 0) {
    return undefined;
  }
  const version = plainVersion(base.slice(at + 1));
  return version === "" ? undefined : { name: base.slice(0, at), version };
}
