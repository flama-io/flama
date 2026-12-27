/**
 * Types of the digest helper, so `tests/real/*.ts` can import the module the
 * `pin:fixtures` script also imports. One implementation, two consumers: the
 * pinning script and the suite that fails when a fixture drifted.
 */

/** Every file under `dir`, as `relative/path` with `/` separators, sorted. */
export declare function filesUnder(dir: string): string[];

/** The pinned digest of one fixture directory, `sha256-<base64>`. */
export declare function digestOf(dir: string): string;
