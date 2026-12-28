/** How Flama installs a copy of the project. */

/**
 * The arguments of an install that runs no code.
 *
 * `--ignore-scripts` keeps the install scripts of packages from running. `--git`
 * matters as much: npm starts whatever program `.npmrc` names as `git`, and a pull
 * request can change `.npmrc`. What is on the command line counts for more.
 */
export function npmCiArgs(offline: boolean): string[] {
  return [
    "ci",
    "--ignore-scripts",
    "--git=git",
    "--no-audit",
    "--no-fund",
    ...(offline ? ["--offline"] : []),
  ];
}
