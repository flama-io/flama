// Installed (1.0.0) side of the typecheck fixture pair. The 2.0.0 release drops
// `render` outright, so a typecheck against 2.0.0 must add a TS2305 diagnostic
// for an app that imports it. The declarations genuinely differ, which is what
// makes the two overlay runs differ.

export declare function render(node: string): string;

export declare const LEGACY_LIMIT: number;
