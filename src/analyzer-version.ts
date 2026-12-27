/**
 * The version of the analysis pipeline, stamped onto every cached surface and
 * verdict.
 *
 * A cached "safe" verdict is only reusable if the code that produced it reads
 * packages the same way this one does. Extraction gaps that are fixed later
 * (default exports, `export =`, CommonJS entry points) silently change what
 * "safe" means, so an entry written by older code must never be reused.
 *
 * **Bump this** whenever extraction, comparison or the verdict rules change in
 * a way that could turn a previous "safe" into something else. Entries cached
 * under a different value are treated as a cache miss.
 */
export const ANALYZER_VERSION = "4";
