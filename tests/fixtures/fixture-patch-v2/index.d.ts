// Candidate (2.0.1) side of the patch-version fixture pair. Pure type
// corrections — no runtime behaviour changed and none of these edits may be
// reported as breaking:
// - `escapeHtml` return type narrowed (`string | number` -> `string`)
// - `echo` parameter type widened (`string` -> `string | number`)
// - `formatSize` return type narrowed (`string | null` -> `string`)

export declare function escapeHtml(input: string): string;

export declare function echo(value: string | number): string;

export declare function formatSize(bytes: number): string;

export interface RetryOptions {
  attempts?: number;
}

export declare function withRetry<T>(task: () => T, options: RetryOptions): T;
