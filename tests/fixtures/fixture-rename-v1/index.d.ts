// Installed (1.0.0) side of the rename fixture pair. The 2.0.0 release renames
// `sendNotification` to `notifyUser` without changing its signature, so the
// comparator must report a *rename* (breaking) rather than a plain removal.

export declare function sendNotification(userId: string, body: string): void;

export declare const SCHEMA_VERSION: string;
