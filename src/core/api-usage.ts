/**
 * Whether the project uses the part of a package's API that broke.
 *
 * A removed export is a fact about the package. It is only a break when this
 * project uses it, so this module sorts every incompatible change into:
 *
 * - `used`: the project's own source takes a name that broke;
 * - `unused`: nothing here can reach what broke, and everything that could
 *   say otherwise was read;
 * - `unknown`: anything else, with the reason.
 *
 * `unused` is the dangerous answer, because a wrong one hides a real break. It
 * therefore needs every other way of reaching the package ruled out: another
 * installed package that depends on it, a tool or config file that names it as
 * a string, and types that flow through an export the project does use.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";

import { Node, Project, SyntaxKind, type SourceFile } from "ts-morph";

import type { UsageImport, UsageScan } from "./app-usage.js";
import { changesRuntime } from "./runtime-shape.js";
import type { BreakingChange, FunctionSignature } from "../types.js";

/** The answer for one package's incompatible changes. */
export type ApiUse =
  | {
      readonly status: "used";
      readonly symbols: readonly string[];
      readonly locations: readonly string[];
    }
  | { readonly status: "unused"; readonly detail: string }
  | { readonly status: "unknown"; readonly detail: string };

/** What {@link assessApiUse} needs to know. */
export interface ApiUseQuestion {
  readonly cwd: string;
  readonly packageName: string;
  /** Every name the project may import the package under. */
  readonly names: readonly string[];
  /** Where the lockfile installs it, e.g. `node_modules/js-yaml`. */
  readonly lockfilePath: string;
  readonly changes: readonly BreakingChange[];
  /** False when the changes were read from JavaScript, where each one is real. */
  readonly readFromTypes: boolean;
  readonly scan: UsageScan;
  /** The project's tracked files, relative to `cwd`; `undefined` when unknown. */
  readonly files: readonly string[] | undefined;
  /**
   * Whether the project's own program compiles against the new version with no
   * new error, judged on type declarations. Asked only when it can matter.
   */
  readonly compilesClean: () => Promise<boolean>;
}

/** Decides whether the project uses what broke. */
export async function assessApiUse(question: ApiUseQuestion): Promise<ApiUse> {
  const { cwd, packageName, changes, scan } = question;
  const runtime = question.readFromTypes ? changes.filter(changesRuntime) : changes;
  const roots = new Set(changes.map(rootNameOf));

  // Everything the project imports that changed, and where.
  const hits = new Map<string, Set<string>>();
  let unclear: string | undefined;
  const files = new Map<string, SourceFile | undefined>();
  for (const found of scan.imports) {
    const place = `${found.file}:${String(found.line)}`;
    const taken = namesTaken(cwd, found, files);
    for (const root of roots) {
      if (!taken.names.has(root)) continue;
      const limit = argumentsLeft(root, changes);
      const source = files.get(found.file) ?? parse(join(cwd, found.file));
      files.set(found.file, source);
      if (limit !== undefined && source !== undefined && callsFit(source, found, root, limit)) {
        continue;
      }
      hits.set(root, (hits.get(root) ?? new Set()).add(place));
    }
    if (!taken.complete) {
      unclear ??= `${place} takes the whole module, so which exports it uses could not be listed`;
    }
  }

  // The compiler reads every use in a TypeScript file, so a clean compile
  // outranks a difference in how a type is written.
  let compiled: boolean | undefined;
  const settledByCompiler = async (): Promise<boolean> =>
    scan.imports.every(isTypedImport) && (compiled ??= await question.compilesClean());

  // A use that was seen counts, whatever else could not be read.
  // Importing a name that is gone fails even when it was only a type.
  const taken = changes.filter((change) => hits.has(rootNameOf(change)));
  const gone = taken.filter((change) => change.category !== "modified");
  const broken = taken.filter(
    (change) => change.category !== "modified" || runtime.includes(change),
  );
  if (gone.length > 0 || (broken.length > 0 && !(await settledByCompiler()))) {
    const symbols = [...new Set(broken.map(rootNameOf))].sort();
    const locations = [...new Set(symbols.flatMap((symbol) => [...(hits.get(symbol) ?? [])]))];
    return { status: "used", symbols, locations };
  }
  // `${pad(x)}` compiles with a promise in it, so here a clean compile says little.
  const nowAsync = taken.find(becameAsync);
  if (nowAsync !== undefined) {
    const symbol = rootNameOf(nowAsync);
    const places = [...(hits.get(symbol) ?? [])].join(", ");
    return unknown(
      `${symbol} now returns a promise, and the compiler does not notice every use that needs its value: ${places}`,
    );
  }
  if (scan.status !== "determined") {
    return unknown(`the project's imports could not be read in full: ${scan.reasons[0] ?? ""}`);
  }
  if (hits.size > 0 && !(await settledByCompiler())) {
    const [symbol, places] = [...hits][0] ?? ["", new Set<string>()];
    return unknown(
      `the project uses ${symbol} at ${[...places].join(", ")}, whose types changed, and no type check covers that use`,
    );
  }
  if (unclear !== undefined && !(await settledByCompiler())) {
    return unknown(unclear);
  }

  // Compiled code cannot notice a change in types, so other packages and tools
  // only matter when something changed at run time.
  if (runtime.length > 0) {
    const elsewhere = reachedFromElsewhere(question);
    if (elsewhere !== undefined) return unknown(elsewhere);
  }

  if (scan.imports.length === 0) {
    return { status: "unused", detail: `the project does not import ${packageName}` };
  }
  // An export the project does take can still return a type that changed.
  if (await settledByCompiler()) {
    return { status: "unused", detail: "the project compiles against the new version" };
  }
  return unknown(
    "the project does not name what changed, but an export it does use may depend on it",
  );
}

/** Why something other than the project's imports may use what broke. */
function reachedFromElsewhere(question: ApiUseQuestion): string | undefined {
  const dependents = dependentsOf(question.cwd, question.lockfilePath);
  if (dependents === undefined) {
    return "package-lock.json could not be read, so other packages may use it";
  }
  if (dependents.length > 0) {
    const shown = dependents.slice(0, 3).join(", ");
    const more = dependents.length > 3 ? ` and ${String(dependents.length - 3)} more` : "";
    return `the project does not use what changed, but ${shown}${more} may`;
  }
  return mentionOutsideImports(question);
}

function unknown(detail: string): ApiUse {
  return { status: "unknown", detail };
}

/** The export a change belongs to: `Widget` for `Widget.Options`. */
function rootNameOf(change: BreakingChange): string {
  const name = change.category === "renamed" ? change.previousName : change.symbol;
  return name.split(".")[0] ?? name;
}

/**
 * How many arguments a function still takes, when taking fewer is all that changed.
 *
 * `undefined` for any other change: then a call can break whatever it passes.
 */
function argumentsLeft(root: string, changes: readonly BreakingChange[]): number | undefined {
  let left: number | undefined;
  for (const change of changes) {
    if (rootNameOf(change) !== root) continue;
    if (change.category !== "modified" || change.symbol !== root) return undefined;
    const { before, after } = change;
    if (before.kind !== "function" || after.kind !== "function") return undefined;
    const same =
      after.parameters.length < before.parameters.length &&
      before.returnType === after.returnType &&
      before.isAsync === after.isAsync &&
      after.parameters.every((parameter, index) => {
        const old = before.parameters[index];
        return (
          old?.type === parameter.type &&
          old.optional === parameter.optional &&
          Boolean(old.rest) === Boolean(parameter.rest)
        );
      });
    if (!same) return undefined;
    left = Math.min(left ?? Infinity, after.parameters.length);
  }
  return left;
}

/**
 * Whether everything a file does with an export is call it with at most `limit`
 * arguments. False whenever a use cannot be read: a callback, a spread, `require`.
 */
function callsFit(source: SourceFile, found: UsageImport, root: string, limit: number): boolean {
  const direct = new Set<string>();
  const modules = new Set<string>();
  for (const declaration of source.getImportDeclarations()) {
    const line = source.getLineAndColumnAtPos(declaration.getStart()).line;
    if (line !== found.line || declaration.getModuleSpecifierValue() !== found.specifier) continue;
    for (const binding of declaration.getNamedImports()) {
      if (binding.getName() === root) direct.add(binding.getAliasNode()?.getText() ?? root);
    }
    for (const holder of [declaration.getDefaultImport(), declaration.getNamespaceImport()]) {
      if (holder !== undefined) (root === "default" ? direct : modules).add(holder.getText());
    }
  }
  if (direct.size + modules.size === 0) return false;

  const fits = (callee: Node): boolean => {
    const call = callee.getParent();
    return (
      Node.isCallExpression(call) &&
      call.getExpression() === callee &&
      call.getArguments().length <= limit &&
      !call.getArguments().some((argument) => Node.isSpreadElement(argument))
    );
  };
  return source.getDescendantsOfKind(SyntaxKind.Identifier).every((identifier) => {
    const name = identifier.getText();
    if (!direct.has(name) && !modules.has(name)) return true;
    if (identifier.getFirstAncestorByKind(SyntaxKind.ImportDeclaration) !== undefined) return true;
    const parent = identifier.getParent();
    // `other.run`: a property that happens to have the name.
    if (Node.isPropertyAccessExpression(parent) && parent.getNameNode() === identifier) return true;
    if (direct.has(name)) return fits(identifier);
    if (Node.isQualifiedName(parent)) return true;
    if (!Node.isPropertyAccessExpression(parent)) return false;
    return parent.getName() !== root || fits(parent);
  });
}

/** Whether a function that returned its value now returns a promise of it. */
function becameAsync(change: BreakingChange): boolean {
  if (change.category !== "modified") return false;
  const { before, after } = change;
  if (before.kind !== "function" || after.kind !== "function") return false;
  return !returnsPromise(before) && returnsPromise(after);
}

const returnsPromise = (api: FunctionSignature): boolean =>
  api.isAsync || /^Promise(Like)?</.test(api.returnType);

/** Whether the compiler checks every use that goes through this import. */
function isTypedImport(found: UsageImport): boolean {
  const compiled = /\.[cm]?tsx?$/.test(found.file);
  return compiled && (found.form === "static-import" || found.form === "re-export");
}

// ---------------------------------------------------------------------------
// Names one import takes
// ---------------------------------------------------------------------------

interface NamesTaken {
  readonly names: ReadonlySet<string>;
  /** False when the module went somewhere its use cannot be followed. */
  readonly complete: boolean;
}

/** The package's exports one import of the project uses. */
function namesTaken(
  cwd: string,
  found: UsageImport,
  files: Map<string, SourceFile | undefined>,
): NamesTaken {
  const names = new Set(found.named);
  if (!found.usesWholeModule && !found.usesDefault) {
    // A bare `import("widget").Widget` type or a side-effect import names nothing.
    return { names, complete: names.size > 0 };
  }
  if (!files.has(found.file)) {
    files.set(found.file, parse(join(cwd, found.file)));
  }
  const source = files.get(found.file);
  const holders = source === undefined ? undefined : holdersAt(source, found, names);
  if (source === undefined || holders === undefined) {
    return { names, complete: false };
  }
  let complete = true;
  for (const holder of holders) {
    complete = readUses(source, holder, names) && complete;
  }
  return { names, complete };
}

function parse(path: string): SourceFile | undefined {
  try {
    return new Project({
      skipAddingFilesFromTsConfig: true,
      compilerOptions: { allowJs: true },
    }).addSourceFileAtPath(path);
  } catch {
    return undefined;
  }
}

/**
 * The variables that hold the module after this import.
 *
 * Names taken on the spot (`require("x").a`, `const { a } = require("x")`) go
 * straight into `names`. `undefined` when the module is used in another way.
 */
function holdersAt(source: SourceFile, found: UsageImport, names: Set<string>): Node[] | undefined {
  const holders: Node[] = [];
  let seen = false;
  const here = (node: Node): boolean =>
    source.getLineAndColumnAtPos(node.getStart()).line === found.line;

  for (const declaration of source.getImportDeclarations()) {
    if (!here(declaration) || declaration.getModuleSpecifierValue() !== found.specifier) continue;
    seen = true;
    const binding = declaration.getDefaultImport();
    if (binding !== undefined) {
      names.add("default");
      holders.push(binding);
    }
    const namespace = declaration.getNamespaceImport();
    if (namespace !== undefined) holders.push(namespace);
  }

  for (const call of source.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const argument = call.getArguments()[0];
    if (!here(call) || !Node.isStringLiteral(argument)) continue;
    if (argument.getLiteralText() !== found.specifier) continue;
    seen = true;
    let value: Node = call;
    let parent = value.getParent();
    while (Node.isAwaitExpression(parent) || Node.isParenthesizedExpression(parent)) {
      value = parent;
      parent = value.getParent();
    }
    if (Node.isVariableDeclaration(parent) && Node.isIdentifier(parent.getNameNode())) {
      holders.push(parent.getNameNode());
    } else if (!readUse(value, names)) {
      return undefined;
    }
  }
  return seen ? holders : undefined;
}

/** Reads every use of a variable that holds the module. */
function readUses(source: SourceFile, holder: Node, names: Set<string>): boolean {
  let complete = true;
  // By name, not by scope: a shadowed name adds uses, and never hides one.
  for (const identifier of source.getDescendantsOfKind(SyntaxKind.Identifier)) {
    if (identifier === holder || identifier.getText() !== holder.getText()) continue;
    const parent = identifier.getParent();
    const isKey =
      (Node.isPropertyAccessExpression(parent) && parent.getNameNode() === identifier) ||
      (Node.isPropertyAssignment(parent) && parent.getNameNode() === identifier);
    if (!isKey) complete = readUse(identifier, names) && complete;
  }
  return complete;
}

/** Records what one expression takes from the module it holds. */
function readUse(value: Node, names: Set<string>): boolean {
  const parent = value.getParent();
  if (Node.isPropertyAccessExpression(parent) && parent.getExpression() === value) {
    names.add(parent.getName());
    return true;
  }
  if (Node.isQualifiedName(parent) && parent.getLeft() === value) {
    names.add(parent.getRight().getText());
    return true;
  }
  if (Node.isVariableDeclaration(parent) && parent.getInitializer() === value) {
    const pattern = parent.getNameNode();
    if (!Node.isObjectBindingPattern(pattern)) return false;
    let complete = true;
    for (const element of pattern.getElements()) {
      const property = element.getPropertyNameNode() ?? element.getNameNode();
      if (element.getDotDotDotToken() !== undefined || !Node.isIdentifier(property)) {
        complete = false;
      } else {
        names.add(property.getText());
      }
    }
    return complete;
  }
  if (Node.isCallExpression(parent) && parent.getExpression() === value) {
    // The package itself is a function. Its declarations may call it by its own
    // name rather than `default`, so a change elsewhere cannot be ruled out.
    names.add("default");
  }
  return false;
}

// ---------------------------------------------------------------------------
// Other ways to reach the package
// ---------------------------------------------------------------------------

/**
 * Installed packages that load this copy, or `undefined` without a lockfile.
 *
 * Resolved the way Node does it, so a dependent with its own nested copy of
 * another version is not counted.
 */
export function dependentsOf(cwd: string, lockfilePath: string): string[] | undefined {
  let packages: Record<string, unknown>;
  try {
    const lock = JSON.parse(readFileSync(join(cwd, "package-lock.json"), "utf8")) as {
      packages?: Record<string, unknown>;
    };
    if (lock.packages === undefined) return undefined;
    packages = lock.packages;
  } catch {
    return undefined;
  }
  const marker = "node_modules/";
  const name = lockfilePath.slice(lockfilePath.lastIndexOf(marker) + marker.length);
  const dependents: string[] = [];
  for (const [path, value] of Object.entries(packages)) {
    if (path === "" || typeof value !== "object" || value === null) continue;
    const entry = value as Record<string, unknown>;
    const declares = ["dependencies", "optionalDependencies", "peerDependencies"].some((field) => {
      const map = entry[field];
      return typeof map === "object" && map !== null && Object.hasOwn(map, name);
    });
    if (declares && resolveInstalled(packages, path, name) === lockfilePath) {
      const at = path.lastIndexOf(marker);
      dependents.push(at === -1 ? path : path.slice(at + marker.length));
    }
  }
  return [...new Set(dependents)].sort();
}

/** Where `name` is found when the package installed at `from` loads it. */
function resolveInstalled(
  packages: Record<string, unknown>,
  from: string,
  name: string,
): string | undefined {
  for (let directory = from; ; directory = posix.dirname(directory)) {
    if (posix.basename(directory) !== "node_modules") {
      const candidate = posix.join(directory === "." ? "" : directory, "node_modules", name);
      if (Object.hasOwn(packages, candidate)) return candidate;
    }
    if (directory === "." || directory === "") return undefined;
  }
}

/** Packages that other tools load by a short name nobody writes in full. */
const LOADED_BY_CONVENTION = /(^|[-/])(plugin|preset|config|loader|reporter|transformer)(-|$)/;

const DEPENDENCY_FIELDS = new Set([
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
  // These pin a version for whoever uses the package.
  "overrides",
  "resolutions",
]);

/** Text that may name a package without importing it. Hooks and Makefiles have no extension. */
const READABLE =
  /(^|\/)(\.[\w.-]+|[\w-]+|(Docker|Container|Make)file\.[\w.-]+|[\w.-]+\.([cm]?[jt]sx?|json[c5]?|ya?ml|toml|sh|mk|vue|svelte|astro|html))$/;

/** Files that mention packages without using them. */
const IGNORED =
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|[\w-]*(LICEN[CS]ES?|NOTICES?)|AUTHORS|CONTRIBUTORS|CHANGELOG|README)$/;

/**
 * Settles what the import scan could not follow by looking for the name.
 *
 * A computed `import()`, a generated file or one that does not parse can hide a
 * use of the package only if some file of the project names it. When none does,
 * outside the imports the scan did read, those places are blind spots about
 * something else.
 */
export function settleBlindSpots(
  question: Pick<ApiUseQuestion, "cwd" | "packageName" | "names" | "files" | "scan">,
): UsageScan {
  const { scan } = question;
  if (scan.status === "determined" || mentionOutsideImports(question) !== undefined) return scan;
  if (scan.reasons.some((reason) => mayBuildName(question, reason))) return scan;
  return { ...scan, status: "determined", reasons: [], blindSpots: scan.reasons };
}

/**
 * Whether a computed import is written with a piece of the package's name, as in
 * `import(side + "-pad")`. The whole name is then nowhere to be found.
 */
function mayBuildName(
  { cwd, packageName, names }: Pick<ApiUseQuestion, "cwd" | "packageName" | "names">,
  reason: string,
): boolean {
  const [, file, line] = /^(.+?):(\d+): a .*computed specifier/.exec(reason) ?? [];
  if (file === undefined || line === undefined) return false;
  let rows: string[];
  try {
    rows = readFileSync(join(cwd, file), "utf8").split("\n");
  } catch {
    return true;
  }
  // The call starts on this line; a formatter may put its argument on the next ones.
  const text = rows.slice(Number(line) - 1, Number(line) + 2).join("\n");
  const pieces = [...text.matchAll(/(["'`])(.*?)\1/g)].flatMap(([, , inside = ""]) =>
    inside.split(/\$\{[^}]*\}/),
  );
  return pieces.some(
    (piece) =>
      piece.length > 2 &&
      !/^[./]/.test(piece) &&
      [packageName, ...names].some((name) => name.includes(piece)),
  );
}

type MentionQuestion = Pick<ApiUseQuestion, "cwd" | "packageName" | "names" | "files" | "scan"> & {
  /** The commands the package installs, which rarely carry its name. */
  readonly commands?: readonly string[] | undefined;
};

/** Why something other than an import may use the package, or `undefined`. */
export function mentionOutsideImports(question: MentionQuestion): string | undefined {
  const { packageName } = question;
  if (LOADED_BY_CONVENTION.test(packageName)) {
    return `${packageName} looks like a plugin or shared config, which other tools load by name`;
  }
  return mentionInFiles(question);
}

/** Where a file of the project names the package or runs one of its commands. */
export function mentionInFiles(question: MentionQuestion): string | undefined {
  const { cwd, packageName, names, files, scan, commands = [] } = question;
  if (files === undefined) {
    return "the project's files could not be listed, so a config file may name the package";
  }
  // The scan listed every import in these files. In any other file an import is
  // a use the scan did not see, so there it counts as a mention.
  const scanned = new Set(scan.imports.map((found) => found.file));
  const spelled = [packageName, ...names].map((name) =>
    name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  );
  const anywhere = new RegExp(`(?<![\\w@/.-])(?:${spelled.join("|")})(?![\\w-])`);
  // In code only a string can load a package. A variable is just named after it.
  const inString = new RegExp(`(["'\`])(?:${spelled.join("|")})(?:\\1|/)`);
  const importOf = new RegExp(
    `\\b(?:from|import|require)\\s*\\(?\\s*(["'])(?:${spelled.join("|")})(?:/[^"']*)?\\1`,
    "g",
  );
  for (const file of files) {
    if (!READABLE.test(file) || IGNORED.test(file)) continue;
    const path = join(cwd, file);
    // Git also lists submodules and links to directories, which have no text.
    if (!existsSync(path) || statSync(path).isDirectory()) continue;
    let text: string;
    try {
      text = readFileSync(path, "utf8");
      if (posix.basename(file) === "package.json") {
        const manifest = JSON.parse(text) as Record<string, unknown>;
        const rest = Object.entries(manifest).filter(([field]) => !DEPENDENCY_FIELDS.has(field));
        text = JSON.stringify(Object.fromEntries(rest));
      }
    } catch {
      return `${file} could not be read, so it may name the package`;
    }
    if (scanned.has(file)) text = text.replace(importOf, "");
    const pattern = /\.[cm]?[jt]sx?$/.test(file) ? inString : anywhere;
    const line = text.split("\n").findIndex((row) => pattern.test(row));
    if (line !== -1) {
      const place = posix.basename(file) === "package.json" ? file : `${file}:${String(line + 1)}`;
      return `${place} names ${packageName} outside an import`;
    }
  }
  const run = commandRun(cwd, files, commands);
  return run && `${run.place} runs \`${run.command}\`, a command of ${packageName}`;
}

/** Files whose text is commands, or holds some. */
const SHELL =
  /(^|\/)(\.[\w-]+|[\w-]+|(Docker|Container|Make)file\.[\w.-]+|[\w.-]+\.(ya?ml|sh|mk|toml))$/;

/** Fields of `package.json` that hold commands. */
const COMMAND_FIELDS = ["scripts", "lint-staged", "husky", "simple-git-hooks", "gitHooks"];

/** Where the project runs one of these commands. */
export function commandRun(
  cwd: string,
  files: readonly string[],
  commands: readonly string[],
): { readonly command: string; readonly place: string; readonly script: boolean } | undefined {
  for (const command of commands) {
    const name = command.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const end = "(?=$|[\\s;&|\"'`)])";
    // At the start of a command, after what may come before one: a separator,
    // variables, or a program that runs another. Not `npm run <name>`: that is a script.
    const asCommand = new RegExp(
      "(?:^|[;&|(\"'`]|\\s--|^\\s*-|\\b(?:run|entry|command|script|cmd):\\s*[|>]?|\\b(?:RUN|CMD|npx|exec|dlx|bunx|yarn|pnpm|(?:yarn|pnpm|bun) run|time|env|cross-env|dotenv|c8|nyc)(?:\\s+-\\S+)*)" +
        `\\s*(?:[A-Za-z_]\\w*=\\S*\\s+)*${name}${end}` +
        `|node_modules/\\.bin/${name}${end}`,
    );
    const inCall = new RegExp(
      `\\b(?:exec|spawn|fork)\\w*\\(\\s*["'\`](?:npx\\s+)?${name}${end}|node_modules/\\.bin/${name}${end}`,
    );
    for (const file of files) {
      if (IGNORED.test(file)) continue;
      const manifest = posix.basename(file) === "package.json";
      const code = /\.[cm]?[jt]sx?$/.test(file);
      if (!manifest && !code && !SHELL.test(file)) continue;
      let text: string;
      try {
        text = readFileSync(join(cwd, file), "utf8");
        if (manifest) {
          const fields = JSON.parse(text) as Record<string, unknown>;
          text = COMMAND_FIELDS.flatMap((field) => stringsIn(fields[field])).join("\n");
        }
      } catch {
        continue;
      }
      const line = text
        .split("\n")
        .findIndex((row) => !(/^\s*#/.test(row) && !code) && (code ? inCall : asCommand).test(row));
      if (line === -1) continue;
      return {
        command,
        place: manifest ? `a script in ${file}` : `${file}:${String(line + 1)}`,
        script: manifest,
      };
    }
  }
  return undefined;
}

/** Every string inside a JSON value. */
function stringsIn(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(stringsIn);
}
