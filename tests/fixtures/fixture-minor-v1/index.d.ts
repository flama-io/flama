// Installed (1.0.0) side of the minor-version fixture pair.
// The candidate (fixture-minor-v2, 1.1.0) only *adds* API surface, so an
// upgrade 1.0.0 -> 1.1.0 must be reported as safe.

export declare function join(parts: string[], separator?: string): string;

export declare function parseSize(input: string): number;

export interface ServerOptions {
  port: number;
}

export declare class Server {
  url: string;
  listen(port: number): void;
}

export declare const DEFAULT_PORT: number;
