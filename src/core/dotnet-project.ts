/**
 * What Flama has to know about a .NET project to compile its source: read from the
 * project file as text.
 *
 * MSBuild is not asked, because evaluating a project can run code from its packages.
 * So this reads the plain form that most projects have, and says what it did not
 * understand. A wrong setting does not go unnoticed: the project then does not compile
 * against the old version either, and the check answers `unknown`.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";

import { parseXml, type XmlElement } from "./xml-subset.js";

export interface DotnetProjectSettings {
  /** Absolute paths of the C# files, with those of the projects it refers to. */
  readonly sources: readonly string[];
  /** The framework the project was read for, such as `net8.0`. */
  readonly targetFramework: string;
  readonly usings: readonly string[];
  readonly defines: readonly string[];
  readonly frameworks: readonly string[];
  readonly languageVersion?: string;
  readonly nullable: boolean;
  readonly unsafe: boolean;
  /** Code of the project that is not in `sources`, each as a sentence. */
  readonly notSeen: readonly string[];
  /** Settings that were not understood. They matter when the project does not compile. */
  readonly notUnderstood: readonly string[];
}

export type DotnetProjectRead =
  | { readonly ok: true; readonly settings: DotnetProjectSettings }
  | { readonly ok: false; readonly reason: string };

const CORE = "Microsoft.NETCore.App";
const WEB = "Microsoft.AspNetCore.App";
const DESKTOP = "Microsoft.WindowsDesktop.App";
const BASIC_USINGS = [
  "System",
  "System.Collections.Generic",
  "System.IO",
  "System.Linq",
  "System.Net.Http",
  "System.Threading",
  "System.Threading.Tasks",
];
/** What `ImplicitUsings` adds, and the shared framework, for each SDK. */
const SDKS: Readonly<Record<string, { usings: readonly string[]; frameworks: readonly string[] }>> =
  {
    "microsoft.net.sdk": { usings: BASIC_USINGS, frameworks: [CORE] },
    "microsoft.net.sdk.web": {
      usings: [
        ...BASIC_USINGS,
        "System.Net.Http.Json",
        "Microsoft.AspNetCore.Builder",
        "Microsoft.AspNetCore.Hosting",
        "Microsoft.AspNetCore.Http",
        "Microsoft.AspNetCore.Routing",
        "Microsoft.Extensions.Configuration",
        "Microsoft.Extensions.DependencyInjection",
        "Microsoft.Extensions.Hosting",
        "Microsoft.Extensions.Logging",
      ],
      frameworks: [CORE, WEB],
    },
    "microsoft.net.sdk.worker": {
      usings: [
        ...BASIC_USINGS,
        "Microsoft.Extensions.Configuration",
        "Microsoft.Extensions.DependencyInjection",
        "Microsoft.Extensions.Hosting",
        "Microsoft.Extensions.Logging",
      ],
      frameworks: [CORE],
    },
    "microsoft.net.sdk.razor": { usings: BASIC_USINGS, frameworks: [CORE] },
  };
/** Files that can use a package and are not C#. */
const OTHER_CODE = new Set([".razor", ".cshtml", ".xaml", ".axaml", ".vb", ".fs", ".proto", ".tt"]);
/** The properties that are read. */
const SETTINGS = new Set(
  [
    "ImplicitUsings",
    "Nullable",
    "LangVersion",
    "DefineConstants",
    "AllowUnsafeBlocks",
    "EnableDefaultCompileItems",
    "EnableDefaultItems",
    "UseWPF",
    "UseWindowsForms",
  ].map((name) => name.toLowerCase()),
);
const SHARED_FILE = "Directory.Build.props";

interface Evaluation {
  readonly properties: Map<string, string>;
  readonly usings: Set<string>;
  readonly removedUsings: Set<string>;
  readonly frameworks: Set<string>;
  readonly references: string[];
  readonly compile: { readonly add: boolean; readonly pattern: string; readonly from: string }[];
  readonly notUnderstood: Set<string>;
  readonly notSeen: Set<string>;
}

const attribute = (element: XmlElement, name: string): string | undefined =>
  Object.entries(element.attributes).find(([key]) => key.toLowerCase() === name)?.[1];
const on = (value: string | undefined): boolean =>
  /^(?:true|enable|enabled)$/iu.test(value?.trim() ?? "");
const parts = (value: string): string[] =>
  value
    .split(";")
    .map((one) => one.trim())
    .filter((one) => one !== "");
const slashes = (path: string): string => path.replaceAll("\\", "/");

/** A target framework that Flama can compile for. */
export interface DotnetTarget {
  readonly version: number;
  /** Such as `windows`, or nothing. */
  readonly platform: string;
}

/** Reads `net8.0`, `net6`, `net9.0-windows7.0` and `netcoreapp3.1`; undefined for .NET Framework and .NET Standard. */
export function dotnetTarget(name: string): DotnetTarget | undefined {
  const found = /^net(?:coreapp)?(\d+)(?:\.(\d))?(?:-([a-z]+)[\d.]*)?$/iu.exec(name.trim());
  // `net48` and `net472` are .NET Framework.
  if (found === null || (found[2] === undefined && Number(found[1]) > 20)) return undefined;
  const version = Number(`${found[1] ?? ""}.${found[2] ?? "0"}`);
  return version >= 3 ? { version, platform: found[3]?.toLowerCase() ?? "" } : undefined;
}

/**
 * Reads one project for one of its target frameworks. `files` are the repository's files
 * as absolute paths, without what git ignores.
 */
export function readDotnetProject(
  projectFile: string,
  root: string,
  files: readonly string[],
  targetFramework: string,
): DotnetProjectRead {
  const target = dotnetTarget(targetFramework);
  if (target === undefined) {
    return {
      ok: false,
      reason: `the project was not compiled for ${targetFramework}: Flama reads .NET Core 3 and newer only`,
    };
  }
  return readProject(projectFile, root, files, target, new Set());
}

function readProject(
  projectFile: string,
  root: string,
  files: readonly string[],
  target: DotnetTarget,
  seen: Set<string>,
): DotnetProjectRead {
  seen.add(projectFile);
  const name = slashes(relative(root, projectFile));
  const no = (reason: string): DotnetProjectRead => ({ ok: false, reason: `${name} ${reason}` });
  if (extname(projectFile).toLowerCase() !== ".csproj") return no("is not a C# project");
  const project = readElement(projectFile);
  if (project === undefined) return no("could not be read");
  const sdk = attribute(project, "sdk")?.split("/")[0]?.trim() ?? "";
  const known = SDKS[sdk.toLowerCase()];
  if (known === undefined) {
    return no(sdk === "" ? "names no SDK" : `uses ${sdk}, which Flama does not know`);
  }

  const evaluation: Evaluation = {
    properties: new Map([
      ["msbuildprojectname", projectFile.slice(dirname(projectFile).length + 1, -7)],
      ["targetframework", shortName(target)],
    ]),
    usings: new Set(),
    removedUsings: new Set(),
    frameworks: new Set(known.frameworks),
    references: [],
    compile: [],
    notUnderstood: new Set(),
    notSeen: new Set(),
  };
  const shared = nearestAbove(dirname(projectFile), root, SHARED_FILE);
  if (shared !== undefined) evaluateFile(shared, root, evaluation, new Set());
  evaluate(project, projectFile, root, evaluation, new Set([projectFile]));

  const { properties } = evaluation;
  // Windows Forms and WPF come with a framework of their own.
  if (["usewpf", "usewindowsforms"].some((key) => on(properties.get(key)))) {
    evaluation.frameworks.add(DESKTOP);
  }
  if (on(properties.get("implicitusings"))) {
    for (const using of known.usings) evaluation.usings.add(using);
  }
  for (const using of evaluation.removedUsings) evaluation.usings.delete(using);
  const sources = new Set(sourcesOf(projectFile, files, evaluation));
  otherCode(projectFile, root, files, evaluation);

  const usings = new Set(evaluation.usings);
  const frameworks = new Set(evaluation.frameworks);
  const notSeen = new Set(evaluation.notSeen);
  const notUnderstood = new Set(evaluation.notUnderstood);
  for (const reference of evaluation.references) {
    if (seen.has(reference)) continue;
    if (!inside(root, reference)) {
      notUnderstood.add(`${name} refers to a project outside of the repository`);
      continue;
    }
    const other = readProject(reference, root, files, target, seen);
    if (!other.ok) {
      notUnderstood.add(other.reason);
      continue;
    }
    for (const one of other.settings.sources) sources.add(one);
    for (const one of other.settings.usings) usings.add(one);
    for (const one of other.settings.frameworks) frameworks.add(one);
    for (const one of other.settings.notUnderstood) notUnderstood.add(one);
    // Its other files are the business of its own lockfile.
  }

  const language = properties.get("langversion")?.trim();
  return {
    ok: true,
    settings: {
      sources: [...sources].sort(),
      targetFramework: shortName(target),
      usings: [...usings],
      defines: [
        ...new Set([...definesFor(target), ...parts(properties.get("defineconstants") ?? "")]),
      ],
      frameworks: [...frameworks],
      ...(language === undefined || language === "" ? {} : { languageVersion: language }),
      nullable: on(properties.get("nullable")),
      unsafe: on(properties.get("allowunsafeblocks")),
      notSeen: [...notSeen],
      notUnderstood: [...notUnderstood],
    },
  };
}

/** The name as most project files write it, so that their conditions can be compared with it. */
const shortName = ({ version, platform }: DotnetTarget): string =>
  (version < 5 ? "netcoreapp" : "net") +
  version.toFixed(1) +
  (platform === "" ? "" : `-${platform}`);

/** What the .NET build defines for a target framework, and for a debug build. */
function definesFor({ version, platform }: DotnetTarget): string[] {
  const symbol = shortName({ version, platform: "" }).toUpperCase().replace(".", "_");
  const older = [5, 6, 7, 8, 9, 10, 11, 12]
    .filter((one) => one <= version)
    .map((one) => `NET${String(one)}_0_OR_GREATER`);
  return [
    "TRACE",
    "DEBUG",
    "NET",
    "NETCOREAPP",
    symbol,
    "NETCOREAPP3_0_OR_GREATER",
    ...(version >= 3.1 ? ["NETCOREAPP3_1_OR_GREATER"] : []),
    ...older,
    ...(platform === "" ? [] : [platform.toUpperCase()]),
  ];
}

function readElement(file: string): XmlElement | undefined {
  try {
    const element = parseXml(readFileSync(file, "utf8"));
    return element?.name === "Project" ? element : undefined;
  } catch {
    return undefined;
  }
}

function nearestAbove(from: string, root: string, name: string): string | undefined {
  for (let folder = from; ; folder = dirname(folder)) {
    if (existsSync(join(folder, name))) return join(folder, name);
    if (folder === root || dirname(folder) === folder) return undefined;
  }
}

const inside = (root: string, file: string): boolean =>
  file === root || file.startsWith(root + sep);

function evaluateFile(file: string, root: string, into: Evaluation, open: Set<string>): void {
  const name = slashes(relative(root, file));
  if (open.has(file)) return;
  const element = inside(root, file) ? readElement(file) : undefined;
  if (element === undefined) {
    into.notUnderstood.add(`${name} could not be read`);
    return;
  }
  evaluate(element, file, root, into, new Set([...open, file]));
}

function evaluate(
  project: XmlElement,
  file: string,
  root: string,
  into: Evaluation,
  open: Set<string>,
): void {
  const name = slashes(relative(root, file));
  for (const group of project.children) {
    const holds = condition(group, into);
    if (group.name === "PropertyGroup") {
      for (const property of group.children) {
        const key = property.name.toLowerCase();
        const applies = holds === true ? condition(property, into) : holds;
        const value = expand(property.text, into);
        if (key === "targetframework" || key === "targetframeworks") continue; // The caller chose one.
        if (applies === true && value !== undefined) into.properties.set(key, value);
        else if (applies !== false && SETTINGS.has(key)) {
          into.notUnderstood.add(
            `${property.name} in ${name} depends on something Flama does not work out`,
          );
        }
      }
    } else if (group.name === "ItemGroup") {
      for (const item of group.children) {
        evaluateItem(item, holds === true ? condition(item, into) : holds, file, root, into);
      }
    } else if (group.name === "Import" && holds !== false) {
      const path = attribute(group, "project") ?? "";
      if (/GetPathOfFileAbove/iu.test(path) && path.includes(SHARED_FILE)) {
        const above = nearestAbove(dirname(dirname(file)), root, SHARED_FILE);
        if (above !== undefined && dirname(file) !== root) evaluateFile(above, root, into, open);
        continue;
      }
      const target = expand(path.replace(/\$\(MSBuildThisFileDirectory\)/giu, ""), into);
      if (holds === undefined || target === undefined) {
        into.notUnderstood.add(`${name} imports ${path}, which Flama did not read`);
      } else {
        evaluateFile(resolve(dirname(file), slashes(target)), root, into, open);
      }
    }
  }
}

function evaluateItem(
  item: XmlElement,
  applies: boolean | undefined,
  file: string,
  root: string,
  into: Evaluation,
): void {
  if (applies === false) return;
  const name = slashes(relative(root, file));
  const included = expand(attribute(item, "include") ?? "", into);
  const removed = expand(attribute(item, "remove") ?? "", into);
  const unclear = applies === undefined || included === undefined || removed === undefined;
  if (item.name === "Compile") {
    if (unclear) {
      into.notSeen.add(`${name} chooses source files in a way Flama does not work out`);
      return;
    }
    const from = dirname(file);
    for (const pattern of parts(included)) into.compile.push({ add: true, pattern, from });
    for (const pattern of parts(removed)) into.compile.push({ add: false, pattern, from });
    return;
  }
  if (!["Using", "FrameworkReference", "ProjectReference"].includes(item.name)) return;
  if (unclear) {
    into.notUnderstood.add(
      `a ${item.name} in ${name} depends on something Flama does not work out`,
    );
    return;
  }
  if (item.name === "Using") {
    const alias = attribute(item, "alias");
    const prefix =
      alias !== undefined ? `${alias} = ` : on(attribute(item, "static")) ? "static " : "";
    for (const one of parts(included)) into.usings.add(prefix + one);
    for (const one of parts(removed)) into.removedUsings.add(one);
  } else if (item.name === "FrameworkReference") {
    for (const one of parts(included)) into.frameworks.add(one);
  } else {
    for (const one of parts(included)) into.references.push(resolve(dirname(file), slashes(one)));
  }
}

/** Fills in `$(Name)`; undefined when a name is not known or it is a function of MSBuild. */
function expand(value: string, { properties }: Evaluation): string | undefined {
  let known = true;
  const text = value.replace(/\$\(([^()]*)\)/gu, (_, name: string) => {
    const found = properties.get(name.toLowerCase());
    // Nothing is a normal value here: `$(DefineConstants);EXTRA`.
    if (found === undefined && !SETTINGS.has(name.toLowerCase())) known = false;
    return found ?? "";
  });
  return known && !text.includes("$(") && !/[@%]\(/u.test(text) ? text.trim() : undefined;
}

/** Whether a condition holds; undefined when Flama cannot tell. */
function condition(element: XmlElement, into: Evaluation): boolean | undefined {
  const text = attribute(element, "condition")?.trim();
  if (text === undefined || text === "") return true;
  const simple = /^'([^']*)'\s*(==|!=)\s*'([^']*)'$/u.exec(text);
  if (simple === null) return undefined;
  const [left, right] = [expand(simple[1] ?? "", into), expand(simple[3] ?? "", into)];
  if (left === undefined || right === undefined) return undefined;
  return (left.toLowerCase() === right.toLowerCase()) === (simple[2] === "==");
}

/** A pattern of MSBuild as a regular expression on paths with `/`. */
function matcher(pattern: string, from: string): RegExp {
  const full = slashes(resolve(from, slashes(pattern)));
  const body = full
    .split("/")
    .map((part) =>
      part === "**"
        ? "(?:[^/]+/)*"
        : part
            .replace(/[.+^${}()|[\]]/gu, "\\$&")
            .replaceAll("*", "[^/]*")
            .replaceAll("?", "[^/]") + "/",
    )
    .join("");
  // `folder/**` means every file below the folder.
  return new RegExp(`^${full.endsWith("/**") ? `${body}[^/]+` : body.replace(/\/$/u, "")}$`, "iu");
}

function sourcesOf(
  projectFile: string,
  files: readonly string[],
  evaluation: Evaluation,
): string[] {
  const home = dirname(projectFile);
  const { properties, compile } = evaluation;
  const automatic = !["enabledefaultcompileitems", "enabledefaultitems"].some(
    (name) => properties.get(name)?.trim().toLowerCase() === "false",
  );
  const code = files.filter((file) => file.toLowerCase().endsWith(".cs"));
  let chosen = automatic
    ? code.filter((file) => inside(home, file) && !/^(?:bin|obj)\//iu.test(within(home, file)))
    : [];
  for (const { add, pattern, from } of compile) {
    const matches = matcher(pattern, from);
    const hit = (file: string): boolean => matches.test(slashes(file));
    if (!add) {
      chosen = chosen.filter((file) => !hit(file));
      continue;
    }
    const found = code.filter(hit);
    if (found.length === 0) evaluation.notSeen.add(`no file was found for ${pattern}`);
    chosen.push(...found);
  }
  return chosen;
}

const within = (home: string, file: string): string => slashes(relative(home, file));

/** Notes the files that can use a package and that the C# compiler does not read. */
function otherCode(
  projectFile: string,
  root: string,
  files: readonly string[],
  evaluation: Evaluation,
): void {
  const home = dirname(projectFile);
  const kinds = new Map<string, number>();
  const known = new Set(files);
  for (const file of files) {
    const kind = extname(file).toLowerCase();
    // What a text template writes is usually kept next to it, and read like any other file.
    if (kind === ".tt" && known.has(`${file.slice(0, -3)}.cs`)) continue;
    if (OTHER_CODE.has(kind) && inside(home, file)) kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
  }
  for (const [kind, count] of kinds) {
    evaluation.notSeen.add(
      `${String(count)} ${kind} file${count === 1 ? "" : "s"} in ${slashes(relative(root, home)) || "."} ${count === 1 ? "was" : "were"} not read`,
    );
  }
}
