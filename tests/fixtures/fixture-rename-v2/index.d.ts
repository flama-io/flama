// Candidate (2.0.0) side of the rename fixture pair. `sendNotification` is gone
// and `notifyUser` has the identical signature — a rename, not an addition.

export declare function notifyUser(userId: string, body: string): void;

export declare const SCHEMA_VERSION: string;
