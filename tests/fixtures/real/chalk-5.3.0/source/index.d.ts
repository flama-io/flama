/**
 * Trimmed copy of the real chalk 5.3.0 `source/index.d.ts`.
 *
 * chalk 5 is an ES module with named exports plus a default export, and its
 * types live in a `types` field pointing inside the package — the shape the
 * old extractor reported as nothing.
 */

export interface Options {
  readonly level?: ColorSupportLevel;
}

type ColorSupportLevel = 0 | 1 | 2 | 3;

export interface ChalkInstance {
  (...text: unknown[]): string;

  readonly level: ColorSupportLevel;
  readonly bold: ChalkInstance;
}

export const Chalk: new (options?: Options) => ChalkInstance;

declare const chalk: ChalkInstance & {
  readonly supportsColor: ColorSupportLevel | false;
};

export const Level: ColorSupportLevel;

export default chalk;