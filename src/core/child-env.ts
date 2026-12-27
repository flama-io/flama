/**
 * The environment handed to the child processes `check` spawns.
 *
 * `flama check` runs the app's build and test commands in temporary
 * copies of the repository. Those commands are the project's
 * own, but the machine running them usually holds credentials: registry
 * tokens, cloud keys, CI tokens, signing keys. A build or a test that needs a
 * secret must not be satisfiable — that is a review, not a pass — so children
 * receive an explicit allowlist and nothing else: no token, no credential, no
 * `FLAMA_` switch, no `npm_config_*`.
 *
 * The allowlist is deliberately the minimum that lets npm and node work:
 * where to find executables, where to write scratch files, the locale and the
 * clock. Everything else — `NPM_TOKEN`, `NODE_AUTH_TOKEN`, `GITHUB_TOKEN`,
 * `AWS_SECRET_ACCESS_KEY`, `AZURE_CREDENTIALS` and the rest — is dropped
 * precisely because it exists.
 */

/** The variables a child process may see, on every platform. */
const COMMON_VARS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LC_COLLATE",
  "LC_MESSAGES",
  "TZ",
  "TMPDIR",
  "TMP",
  "TEMP",
  "CI",
  "NODE_ENV",
] as const;

/** The additional variables a child process may see, on Windows only. */
const WINDOWS_VARS = [
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMW6432",
  "NUMBER_OF_PROCESSORS",
] as const;

/**
 * Builds the allowlisted environment for a child process.
 *
 * @param env The parent environment; defaults to `process.env`.
 * @returns A fresh record holding only the allowlisted values that are set.
 */
export function childEnvironment(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const allowed =
    process.platform === "win32" ? [...COMMON_VARS, ...WINDOWS_VARS] : [...COMMON_VARS];
  const child: Record<string, string> = {};
  for (const name of allowed) {
    const value = lookup(env, name);
    if (value !== undefined) {
      child[name] = value;
    }
  }
  return child;
}

/**
 * One variable out of an environment record.
 *
 * Windows environment variable names are case-insensitive at the OS level and
 * Node preserves the casing the parent happened to use, so the lookup falls
 * back to a case-insensitive scan there.
 */
function lookup(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name];
  if (direct !== undefined) {
    return direct;
  }
  if (process.platform !== "win32") {
    return undefined;
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && key.toLowerCase() === target) {
      return value;
    }
  }
  return undefined;
}
