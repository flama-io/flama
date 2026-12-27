// Installed (2.0.0) side of the patch-version fixture pair. The declared
// types are too wide in places; the patch release only *corrects* them.

/** Mis-declared: never returns a number, but the type says it might. */
export declare function escapeHtml(input: string): string | number;

/** Restrictive input type: the implementation accepts numbers too. */
export declare function echo(value: string): string;

/** Declared wider than the implementation ever produces. */
export declare function formatSize(bytes: number): string | null;

export interface RetryOptions {
  attempts?: number;
}

export declare function withRetry<T>(task: () => T, options: RetryOptions): T;
