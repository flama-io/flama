/**
 * Gathers what a review needs: how the package is used here, and what changed.
 *
 * Everything that loads the package has to be found. A reviewer that does not see
 * a use cannot weigh it, so what cannot be read ends the review before it starts.
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";

import { SOURCE_EXTENSIONS } from "../core/app-usage.js";
import { namesToScan, scanAppUsageForChange } from "../core/check-app-usage.js";
import type { CheckContext } from "../core/checks.js";
import { gitWorkingFiles } from "../core/git.js";
import { isPrivateCopy, packageNameFromPath } from "../core/lockfile-snapshot.js";
import { traceModules } from "../core/module-graph.js";
import { readManifest } from "../core/node-resolve.js";
import { fetchPackageTarball } from "../core/resolver.js";
import { removeTempDir } from "../core/tarball-extract.js";
import {
  DOWNLOADS_AT_ONCE,
  DOWNLOAD_TIMEOUT_MS,
  filesBehind,
  isTypeScript,
  packagesThatReach,
  runsAtInstall,
  shipsOnlyTypes,
  typesName,
  usedByPackage,
} from "../core/unused-changes.js";
import { diffPackages } from "./diff.js";
import { escaped, excerpt, spelledAsString } from "./excerpt.js";
import type { ReviewFile, ReviewMaterial } from "./prompt.js";

/** More text about how the package is used than this is not sent. */
export const MAX_USES = 600_000;

/** Every one is read: a package may load what it does not declare. */
const MAX_PACKAGES = 3_000;

const READABLE = /\.(vue|svelte|astro|mdx|css|scss|sass|less|html?|json[c5]?|ya?ml|toml)$/i;
const NOT_A_USE =
  /^(package|package-lock|npm-shrinkwrap|composer|renovate)\.json$|^\.?pnpm-|^\.flama\.json$/;

export type Gathered =
  | { readonly ok: true; readonly material: ReviewMaterial }
  | { readonly ok: false; readonly reason: string };

const refused = (reason: string): Gathered => ({ ok: false, reason });

export async function gatherMaterial(context: CheckContext): Promise<Gathered> {
  const { change, cwd } = context;
  const { fromVersion, toVersion } = change;
  if ((context.ecosystem ?? "npm") !== "npm") return refused("only npm projects can be reviewed");
  if (fromVersion === undefined || toVersion === undefined) {
    return refused("it was added or removed, so there are no two versions to compare");
  }
  const installedAs = packageNameFromPath(change.lockfilePath) ?? change.name;
  const temporary: string[] = [];
  const download = async (name: string, version: string): Promise<string> => {
    const { packageDir, tempDir } = await fetchPackageTarball(name, version, {
      timeoutMs: DOWNLOAD_TIMEOUT_MS,
      ...(context.registryUrl === undefined ? {} : { registryUrl: context.registryUrl }),
      ...(context.cacheDir === undefined ? {} : { cacheDir: context.cacheDir }),
    });
    temporary.push(tempDir);
    return packageDir;
  };

  try {
    const own = await projectUse(context);
    if (typeof own === "string") return refused(own);
    const installed = packagesThatReach(
      cwd,
      context.lockfile,
      change.lockfilePath,
      installedAs,
      MAX_PACKAGES,
    );
    if (typeof installed === "string") return refused(installed);

    const unreadable = installed.filter((one) => !one.published);
    const user = unreadable.find((one) => one.declares);
    if (user !== undefined) {
      return refused(`${user.name} may use it and does not come from the registry`);
    }
    const readable = installed.filter((one) => one.published);
    const notes = unreadable.map(
      ({ name }) => `Not read, and does not say that it uses it: ${name}`,
    );

    const specifiers = new Set(own.specifiers);
    let allKnown = own.complete;
    const users: ReviewFile[] = [];
    let typesNamed = false;
    for (let at = 0; at < readable.length; at += DOWNLOADS_AT_ONCE) {
      const batch = readable.slice(at, at + DOWNLOADS_AT_ONCE);
      const folders = await Promise.all(batch.map((one) => download(one.name, one.version)));
      for (const [index, folder] of folders.entries()) {
        const loads = usedByPackage(folder, installedAs);
        if (typeof loads === "string") allKnown = false;
        else loads.forEach((specifier) => specifiers.add(specifier));
        typesNamed ||= typesName(folder, installedAs);
        users.push(...filesNaming(folder, installedAs, batch[index]?.name ?? ""));
      }
      while (temporary.length > 0) removeTempDir(temporary.pop() ?? "");
    }
    const uses = [...own.files, ...users].reduce((sum, { text }) => sum + text.length, 0);
    if (uses > MAX_USES) {
      return refused(
        `${String(own.files.length + users.length)} files use it, too many for a review`,
      );
    }

    const before = await download(change.name, fromVersion);
    const after = await download(change.name, toVersion);
    if (runsAtInstall(after)) return refused("it runs a script when it is installed");
    const loaded = allKnown ? loadedFiles([before, after], installedAs, specifiers) : undefined;
    const typesSeen = own.imported || typesNamed || shipsOnlyTypes(after);
    const types = own.typescript && typesSeen;
    const diff = await diffPackages(before, after, { loaded, types });
    if (!diff.ok) return refused(diff.reason);
    return {
      ok: true,
      material: {
        name: change.name,
        fromVersion,
        toVersion,
        manifest: projectManifest(cwd, change.commands ?? []),
        project: own.files,
        users,
        diff: diff.text,
        notes: [...own.notes, ...notes, ...diff.notes],
      },
    };
  } finally {
    temporary.forEach(removeTempDir);
  }
}

interface ProjectUse {
  readonly files: readonly ReviewFile[];
  readonly specifiers: readonly string[];
  /** Whether the specifiers are all there are. */
  readonly complete: boolean;
  readonly typescript: boolean;
  /** Whether it imports the package or its types. */
  readonly imported: boolean;
  readonly notes: readonly string[];
}

async function projectUse(context: CheckContext): Promise<ProjectUse | string> {
  const { change, cwd, shared } = context;
  if (isPrivateCopy(change.lockfilePath)) {
    return {
      files: [],
      specifiers: [],
      complete: true,
      typescript: false,
      imported: false,
      notes: [],
    };
  }
  const listed = await gitWorkingFiles(cwd);
  if (!listed.ok) return "the project's files could not be listed";
  const scan = await scanAppUsageForChange(cwd, change, shared);
  const names = [...new Set([change.name, ...namesToScan(change.name, change.alias)])];
  const imports = new Set(scan.imports.map(({ file }) => file));
  const named = new RegExp(
    names
      .map((name) => `${spelledAsString(name)}|node_modules/${escaped(name)}(?![\\w-])`)
      .join("|"),
  );
  const inStyles = new RegExp(`(?<![\\w@-])(?:${names.map(escaped).join("|")})(?![\\w-])`);
  const files: ReviewFile[] = [];
  let elsewhere = false;
  for (const file of listed.value) {
    const source = SOURCE_EXTENSIONS.has(extname(file));
    if ((!source && !READABLE.test(file)) || NOT_A_USE.test(basename(file))) continue;
    const text = readText(join(cwd, file));
    if (text === undefined) continue;
    const style = /\.(css|scss|sass|less)$/i.test(file);
    if (!imports.has(file) && !named.test(text) && !(style && inStyles.test(text))) continue;
    if (!imports.has(file)) elsewhere = true;
    files.push({ path: file, text: excerpt(text, change.alias ?? change.name) });
  }
  const runtime = scan.imports.filter((one) => !one.typeOnly).map((one) => one.specifier);
  return {
    files,
    specifiers: [...new Set(runtime)],
    complete: scan.status === "determined" && !elsewhere && change.commands === undefined,
    typescript: listed.value.some(isTypeScript),
    imported: scan.imports.length > 0,
    notes:
      scan.status === "determined"
        ? []
        : [`Not every import of the project could be read: ${scan.reasons.join("; ")}`],
  };
}

/** The files of a published package that name `name` in a string. */
function filesNaming(folder: string, name: string, owner: string): ReviewFile[] {
  const named = new RegExp(spelledAsString(name));
  const found: ReviewFile[] = [];
  for (const file of readdirSync(folder, { recursive: true, encoding: "utf8" }).sort()) {
    if (/\.d\.[cm]?ts$/.test(file) || !/(^|\/)[^./]+$|\.([cm]?[jt]sx?|vue|svelte)$/.test(file))
      continue;
    const text = readText(join(folder, file));
    if (text === undefined || !named.test(text)) continue;
    found.push({ path: `${owner}/${file}`, text: excerpt(text, name) });
  }
  return found;
}

/** The package's files that these specifiers load, or `undefined` if that is not certain. */
function loadedFiles(
  versions: readonly string[],
  name: string,
  specifiers: ReadonlySet<string>,
): ReadonlySet<string> | undefined {
  const loaded = new Set<string>();
  const prefix = `node_modules/${name}/`;
  for (const version of versions) {
    const root = mkdtempSync(join(tmpdir(), "flama-review-"));
    try {
      const packageDir = join(root, "node_modules", ...name.split("/"));
      mkdirSync(dirname(packageDir), { recursive: true });
      cpSync(version, packageDir, { recursive: true });
      const entries = [...specifiers].map((one) => filesBehind(one, name, packageDir, root));
      if (entries.some((files) => files.length === 0)) return undefined;
      const graph = traceModules(root, entries.flat());
      const nodes = [...graph.nodes.values()];
      if (graph.unknowns.length > 0 || nodes.some((node) => node.anchors.length > 0))
        return undefined;
      nodes.forEach(({ id }) => loaded.add(id.slice(prefix.length)));
    } finally {
      removeTempDir(root);
    }
  }
  return loaded;
}

/** What decides how the package is loaded, and the npm scripts that run its commands. */
function projectManifest(cwd: string, commands: readonly string[]): string {
  const manifest = existsSync(join(cwd, "package.json")) ? (readManifest(cwd) ?? {}) : {};
  const shown = ["type", "engines", "browserslist"].filter((field) => field in manifest);
  const scripts = Object.entries(manifest["scripts"] ?? {}).filter(([, script]) =>
    commands.some((command) =>
      new RegExp(`(?<![\\w-])${escaped(command)}(?![\\w-])`).test(String(script)),
    ),
  );
  return JSON.stringify({
    ...Object.fromEntries(shown.map((field) => [field, manifest[field]])),
    ...(scripts.length === 0 ? {} : { scripts: Object.fromEntries(scripts) }),
  });
}

function readText(path: string): string | undefined {
  if (!existsSync(path) || !statSync(path).isFile()) return undefined;
  const text = readFileSync(path, "utf8");
  return text.includes("\0") ? undefined : text;
}
