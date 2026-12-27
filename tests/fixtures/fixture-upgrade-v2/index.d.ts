// Candidate version of the upgrade fixture. Differences from 1.0.0:
// - `removedFn` is gone (breaking: removed)
// - `changedFn` gained a required parameter (breaking: modified)
// - `Widget.resize` gained a required parameter (breaking: modified)
// - `addedFn` is new (informational addition, not breaking)

export declare function stableFn(input: string): boolean;

export declare function changedFn(input: string, extra: number, required: boolean): string;

export declare function addedFn(input: number): string;

export declare class Widget {
  count: number;
  resize(width: number, height: number): void;
}

export interface Config {
  timeout: number;
}

export declare const MAX_RETRIES: number;
