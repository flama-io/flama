// Current version of the upgrade fixture: declares the API that existed
// before the (hypothetical) 2.0.0 release.

export declare function stableFn(input: string): boolean;

export declare function removedFn(input: string): void;

export declare function changedFn(input: string, extra: number): string;

export declare class Widget {
  count: number;
  resize(width: number): void;
}

export interface Config {
  timeout: number;
}

export declare const MAX_RETRIES: number;
