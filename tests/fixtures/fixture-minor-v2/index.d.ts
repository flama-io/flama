// Candidate (1.1.0) side of the minor-version fixture pair. Every difference
// from 1.0.0 is additive or optional, so nothing here may be reported as a
// breaking change:
// - `join` gained an optional parameter
// - `createServer` is a new export
// - `ServerOptions` gained an optional member
// - `Server` gained a `close()` method
// - `DEFAULT_HOST` is a new constant

export declare function join(parts: string[], separator?: string, trim?: boolean): string;

export declare function parseSize(input: string): number;

export declare function createServer(options: ServerOptions): Server;

export interface ServerOptions {
  port: number;
  host?: string;
}

export declare class Server {
  url: string;
  listen(port: number): void;
  close(): void;
}

export declare const DEFAULT_PORT: number;

export declare const DEFAULT_HOST: string;
