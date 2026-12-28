/**
 * Turning a `pnpm-lock.yaml` key into a name and a version.
 *
 * pnpm identifies a package in two notations, and both are load-bearing: a v6
 * key is `/name/version`, a v9 one is `name@version`, and an importer's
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
 * A v6 key joins peers with `_` and a v9 one wraps them in `()`, and both are
 * cut here so that a caller reading either notation gets the same answer.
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
 * `name@1.0.0(react@18.0.0)`, and v6's `/name/1.0.0` — which is what the
 * leading slash means here, because after it a scope's `/` is part of the name.
 */
export function splitKey(key: string): PackageKey | undefined {
  const trimmed = key.trim();
  return trimmed.startsWith("/") ? splitSlashedKey(trimmed) : splitAtKey(trimmed);
}

/** A v6 key: `/left-pad/1.3.0`, `/@acme/lib/1.0.0_react@18.0.0` or `/x/1.0.0(y@2)`. */
export function splitSlashedKey(key: string): PackageKey | undefined {
  const parts = key.slice(1).split("/");
  const last = parts.pop();
  const version = last === undefined ? undefined : plainVersion(last);
  if (version === undefined || version === "" || parts.length === 0) {
    return undefined;
  }
  // A scope is its own segment, so `@acme/lib` is one name and `lib` is not.
  const name =
    parts.length >= 2 && parts[0]!.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
  return { name, version };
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
