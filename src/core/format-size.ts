/**
 * Byte counts as a human-readable size.
 *
 * Limits are shown in MB rather than in bytes on purpose: a user reading
 * "did not arrive within the 256.0 MB download cap" can judge whether a real
 * package fits, while "67108864 bytes" cannot. It lives here rather than next
 * to the command that prints cache sizes so the resolver layer can use it
 * without importing the CLI.
 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes;
  let unitIndex = -1;
  do {
    value /= 1024;
    unitIndex += 1;
  } while (value >= 1024 && unitIndex < units.length - 1);
  return `${value.toFixed(1)} ${units[unitIndex] ?? "TB"}`;
}
