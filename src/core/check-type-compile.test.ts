/**
 * Tests for the compile check.
 *
 * Four claims carry it, and each has a test:
 *
 * - a **new** error is breaking, and carries the file, the line, the compiler's
 *   message and the old and the new type of the symbol behind it;
 * - an error that was there **before** the upgrade is `already there`, as
 *   information, and never makes a package breaking;
 * - a type change that produces **no** new error is information, not a break;
 * - an install that fails or times out is `unknown`, never a pass and never a
 *   break.
 *
 * The installs are stubbed: what is being tested is what Flama does with the
 * two sides, not npm. The compiler is the real one, over the fixture packages in
 * `tests/fixtures/ts-compile`, so the errors and the type readings are genuine.
 */

import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runTypeCompileCheck } from "./check-type-compile.js";
import {
  resetTypeCompileCache,
  settledTypeCompileComparison,
  typeCompileComparison,
} from "./type-compile-cache.js";
import type { CommandRunner, RunRequest } from "./build-test-spawn.js";
import type { RunResult } from "./build-test-classify.js";
import type { ChangedPackagesResult } from "./lockfile-diff.js";
import type { CheckContext } from "./checks.js";
import type { GitOutcome } from "./git.js";
import type { PackageChange } from "./lockfile-diff.js";

const FIXTURES = resolve(import.meta.dirname, "../../tests/fixtures/ts-compile");

const tempDirs: string[] = [];

afterEach(() => {
  resetTypeCompileCache();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const okRun: RunResult = { exitCode: 0, timedOut: false, crashed: false, outputBytes: 0 };
const failedRun: RunResult = { exitCode: 1, timedOut: false, crashed: false, outputBytes: 0 };
const timedOutRun: RunResult = { exitCode: null, timedOut: true, crashed: false, outputBytes: 0 };

/** Which package versions each side ends up with. */
type Sides = Readonly<Record<"base" | "pr", Record<string, string>>>;

/** A workspace link the stub install creates, the way `npm ci` would. */
interface WorkspaceLink {
  readonly name: string;
  /** Where the package lives, relative to the app's directory. */
  readonly target: string;
}

/**
 * A stub install that copies the fixture packages into whichever copy it was
 * handed, so the two sides differ in what they resolved. `links` are the
 * workspace packages, linked into `node_modules` as a real install would link
 * them — a monorepo package resolves its siblings through that link, not
 * through a `paths` entry in the app's config.
 */
function installer(
  sides: Sides,
  behaviour: { base?: RunResult; pr?: RunResult } = {},
  links: readonly WorkspaceLink[] = [],
): CommandRunner {
  return async (request) => {
    const side = basename(request.cwd) === "base" ? "base" : "pr";
    const forced = behaviour[side];
    if (forced !== undefined) return forced;
    mkdirSync(join(request.cwd, "node_modules"), { recursive: true });
    for (const [name, version] of Object.entries(sides[side])) {
      cpSync(join(FIXTURES, `${name}-${version}`), join(request.cwd, "node_modules", name), {
        recursive: true,
      });
    }
    for (const link of links) {
      const parent = join(request.cwd, "node_modules", dirname(link.name));
      mkdirSync(parent, { recursive: true });
      symlinkSync(
        relative(parent, join(request.cwd, link.target)),
        join(parent, basename(link.name)),
      );
    }
    return okRun;
  };
}

/** One changed package. */
function change(name: string, toVersion = "2.0.0"): PackageChange {
  return {
    name,
    kind: "changed",
    role: "production",
    scope: "direct",
    workspace: false,
    fromVersion: "1.0.0",
    toVersion,
    lockfilePath: "package-lock.json",
    alias: undefined,
    integrityChanged: true,
  };
}

/** A throwaway working tree: the fixture app, plus what `npm ci` would install. */
function workingTree(dependencies: readonly string[]): string {
  const tree = mkdtempSync(join(tmpdir(), "flama-type-compile-tree-"));
  tempDirs.push(tree);
  cpSync(join(FIXTURES, "app"), tree, { recursive: true });
  writeFileSync(
    join(tree, "package.json"),
    `${JSON.stringify(
      {
        name: "ts-compile-fixture-app",
        version: "1.0.0",
        private: true,
        dependencies: Object.fromEntries(dependencies.map((name) => [name, "^1.0.0"])),
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    join(tree, "package-lock.json"),
    `${JSON.stringify({ name: "ts-compile-fixture-app", lockfileVersion: 3, packages: {} }, null, 2)}\n`,
  );
  return tree;
}

/**
 * A throwaway working tree holding a monorepo: a root app over `src` whose
 * `tsconfig.json` links `packages/beta`, and `packages/beta` links `packages/alpha`
 * in its turn. `widget` is what the linked packages import. `@mono/alpha` is
 * linked into `node_modules` by the stub install, the way a workspace install
 * would, and `alpha`'s `package.json` points `types` and `main` at its sources
 * in place of build output, so the app resolves it the way a real workspace
 * would — not through a `paths` entry in the app's config.
 */
function monorepoTree(): string {
  const tree = mkdtempSync(join(tmpdir(), "flama-type-compile-monorepo-"));
  tempDirs.push(tree);
  cpSync(join(FIXTURES, "monorepo"), tree, { recursive: true });
  writeFileSync(
    join(tree, "package.json"),
    `${JSON.stringify(
      {
        name: "ts-compile-fixture-monorepo",
        version: "1.0.0",
        private: true,
        workspaces: ["packages/*"],
        dependencies: { widget: "^1.0.0" },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    join(tree, "package-lock.json"),
    `${JSON.stringify(
      { name: "ts-compile-fixture-monorepo", lockfileVersion: 3, packages: {} },
      null,
      2,
    )}\n`,
  );
  return tree;
}

function contextFor(tree: string, name = "widget", baseRef = "main"): CheckContext {
  return {
    change: change(name),
    baseRef,
    cwd: tree,
    log: () => undefined,
  };
}

/** The stubs every test in this file shares. */
function shared(options: {
  readonly sides: Sides;
  readonly packages: readonly string[];
  readonly changed?: readonly string[];
  readonly behaviour?: { base?: RunResult; pr?: RunResult };
  readonly baseLockfile?: GitOutcome<string>;
  readonly links?: readonly WorkspaceLink[];
}) {
  return {
    runCommand: installer(options.sides, options.behaviour, options.links),
    readChangedPackages: async (): Promise<ChangedPackagesResult> => ({
      outcome: "compared" as const,
      lockfileVersion: 3 as const,
      changes: (options.changed ?? options.packages).map((name) => change(name)),
    }),
    readBaseFile: async (): Promise<GitOutcome<string>> =>
      options.baseLockfile ?? { ok: true as const, value: "{}\n" },
  };
}

/** The three fixture packages the app imports, all at one version. */
function sameSides(version: "v1" | "v2"): Sides {
  return {
    base: { widget: version, other: version, quiet: version },
    pr: { widget: version, other: version, quiet: version },
  };
}

/** A sorted listing of everything under `dir`, `node_modules` included. */
function listing(dir: string): string {
  const found: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current).sort()) {
      const absolute = join(current, entry);
      found.push(absolute.slice(dir.length + 1));
      if (statSync(absolute).isDirectory()) walk(absolute);
    }
  };
  walk(dir);
  return found.sort().join("\n");
}

describe("the compile check on a type-only break", () => {
  it("is breaking, with the file, the line, the message and both types", async () => {
    const tree = workingTree(["widget", "other", "quiet"]);
    const options = shared({
      sides: {
        base: { widget: "v1", other: "v1", quiet: "v1" },
        pr: { widget: "v2", other: "v1", quiet: "v1" },
      },
      packages: ["widget"],
    });

    const comparison = await typeCompileComparison(contextFor(tree), options);
    expect(comparison.status).toBe("compared");

    const result = await runTypeCompileCheck(contextFor(tree), options);

    // `render("node")` no longer accepts a string.
    expect(result.status).toBe("fail");
    expect(result.check).toBe("type-compile");
    expect(result.category).toBe("compatibility");
    const breaking = (result.findings ?? []).filter((found) => found.status === "breaking");
    // Two calls into `render` stop type-checking: the direct one, and the one fed
    // by `widthOf`'s result on line 12.
    expect(breaking.map((found) => found.locations.join())).toEqual([
      "src/index.ts:6",
      "src/index.ts:12",
    ]);
    const finding = breaking[0];
    expect(finding?.kind).toBe("type-compile");
    // The file and the line the compiler pointed at.
    expect(finding?.locations).toEqual(["src/index.ts:6"]);
    // The compiler's own message, with its code.
    expect(finding?.message).toContain("new TypeScript error");
    expect(finding?.message).toContain("src/index.ts:6:30");
    expect(finding?.message).toMatch(/TS2345/);
    // The old and the new type of the symbol behind it.
    const reasons = finding?.reasons.join(" ") ?? "";
    expect(reasons).toContain("widget");
    expect(reasons).toContain("render");
    expect(reasons).toContain("string");
    expect(reasons).toContain("width");
  });

  it("makes every changed package breaking when the error is tied to none", async () => {
    const tree = workingTree(["widget", "other", "quiet"]);
    const options = shared({
      sides: {
        base: { widget: "v1", other: "v1", quiet: "v1" },
        pr: { widget: "v2", other: "v2", quiet: "v1" },
      },
      packages: ["widget", "other", "quiet"],
    });

    // `render(widthOf("box"))` uses both changed packages, so the compiler's
    // complaint cannot be pinned on one of them.
    const widget = await runTypeCompileCheck(contextFor(tree, "widget"), options);
    const other = await runTypeCompileCheck(contextFor(tree, "other"), options);

    for (const result of [widget, other]) {
      expect(result.status).toBe("fail");
      const reasons = (result.findings ?? [])
        .filter((found) => found.status === "breaking")
        .flatMap((found) => found.reasons)
        .join(" ");
      expect(reasons).toContain("could not be tied to one package");
    }
  });

  it("reports one comparison for the whole pull request, not one per package", async () => {
    const tree = workingTree(["widget", "other", "quiet"]);
    const options = shared({ sides: sameSides("v1"), packages: ["widget", "other"] });

    await runTypeCompileCheck(contextFor(tree, "widget"), options);
    await runTypeCompileCheck(contextFor(tree, "other"), options);

    const settled = settledTypeCompileComparison(tree);
    expect(settled?.status).toBe("compared");
    expect(settled?.diff?.newErrors).toEqual([]);
  });
});

describe("the compile check on errors that were already there", () => {
  it("lists them as information and does not make the package breaking", async () => {
    const tree = workingTree(["widget", "other", "quiet"]);
    const options = shared({ sides: sameSides("v1"), packages: ["widget", "other", "quiet"] });

    const result = await runTypeCompileCheck(contextFor(tree), options);

    expect(result.status).toBe("pass");
    const findings = result.findings ?? [];
    expect(findings.some((found) => found.status === "breaking")).toBe(false);
    const preExisting = findings.filter((found) => found.message.startsWith("already there"));
    // `const limit: string = LEGACY_LIMIT;` is wrong before and after alike, and so
    // is the fixture package's own broken declaration.
    expect(preExisting.length).toBeGreaterThan(0);
    for (const found of preExisting) expect(found.status).toBe("information");
    expect(preExisting.map((found) => found.locations.join())).toContain("src/index.ts:15");
    expect(result.evidence).toContain("already there");
  });
});

describe("the compile check on a type change that breaks nothing", () => {
  it("is information, not a break", async () => {
    // `QUIET` changes type between the two versions and the app minds nothing.
    const tree = workingTree(["widget", "other", "quiet"]);
    const options = shared({
      sides: {
        base: { widget: "v1", other: "v1", quiet: "v1" },
        pr: { widget: "v1", other: "v1", quiet: "v2" },
      },
      packages: ["widget", "other", "quiet"],
    });

    const comparison = await typeCompileComparison(contextFor(tree), options);
    expect(comparison.status).toBe("compared");
    expect(comparison.diff?.newErrors).toEqual([]);

    const result = await runTypeCompileCheck(contextFor(tree, "quiet"), options);

    expect(result.status).toBe("pass");
    const information = (result.findings ?? []).filter(
      (found) => found.kind === "type-compile" && found.message.includes("without a new error"),
    );
    expect(information).toHaveLength(1);
    expect(information[0]?.message).toContain("QUIET");
    expect(information[0]?.message).toContain("\u2192");
    expect(information[0]?.locations.length).toBeGreaterThan(0);
    // And the change is not reported against a package it is not about.
    const widget = await runTypeCompileCheck(contextFor(tree, "widget"), options);
    expect(
      (widget.findings ?? []).filter((found) => found.message.includes("without a new error")),
    ).toEqual([]);
  });
});

describe("the compile check when it cannot compare", () => {
  it("is unknown when an install fails", async () => {
    const tree = workingTree(["widget", "other", "quiet"]);
    const options = shared({
      sides: sameSides("v1"),
      packages: ["widget", "other", "quiet"],
      behaviour: { base: failedRun },
    });

    const result = await runTypeCompileCheck(contextFor(tree), options);

    expect(result.status).toBe("unknown");
    expect(result.evidence).toContain("install");
    expect(result.reasons?.length).toBeGreaterThan(0);
    expect(result.findings ?? []).toEqual([]);
  });

  it("is unknown when an install times out", async () => {
    const tree = workingTree(["widget", "other", "quiet"]);
    const options = shared({
      sides: sameSides("v1"),
      packages: ["widget", "other", "quiet"],
      behaviour: { pr: timedOutRun },
    });

    const result = await runTypeCompileCheck(contextFor(tree), options);

    expect(result.status).toBe("unknown");
    expect(result.evidence).toContain("timed out");
  });

  it("is unknown when the base ref's lockfile cannot be read", async () => {
    const tree = workingTree(["widget", "other", "quiet"]);
    const options = shared({
      sides: sameSides("v1"),
      packages: ["widget", "other", "quiet"],
      baseLockfile: { ok: false, detail: "fatal: bad revision" },
    });

    const result = await runTypeCompileCheck(contextFor(tree), options);

    expect(result.status).toBe("unknown");
    expect(result.reasons?.join(" ")).toContain("bad revision");
  });

  it("is unknown when the changed packages cannot be read from the lockfile", async () => {
    const tree = workingTree(["widget", "other", "quiet"]);
    const options = {
      ...shared({ sides: sameSides("v1"), packages: ["widget"] }),
      readChangedPackages: async (): Promise<ChangedPackagesResult> => ({
        outcome: "inconclusive" as const,
        blockers: [{ kind: "lockfile-unsupported", path: "package-lock.json", detail: "unknown" }],
        message: "the lockfile format is not supported",
      }),
    };

    const result = await runTypeCompileCheck(contextFor(tree), options);

    expect(result.status).toBe("unknown");
    expect(result.reasons?.join(" ")).toContain("not supported");
  });

  it("is not applicable, and claims nothing about the code, for a JavaScript app", async () => {
    const tree = mkdtempSync(join(tmpdir(), "flama-type-compile-js-"));
    tempDirs.push(tree);
    writeFileSync(
      join(tree, "package.json"),
      `${JSON.stringify({ name: "js-app", version: "1.0.0", dependencies: { widget: "^1.0.0" } }, null, 2)}\n`,
    );
    writeFileSync(
      join(tree, "package-lock.json"),
      `${JSON.stringify({ lockfileVersion: 3, packages: {} }, null, 2)}\n`,
    );
    mkdirSync(join(tree, "src"));
    writeFileSync(join(tree, "src", "index.js"), "export const one = 1;\n");

    const result = await runTypeCompileCheck(
      contextFor(tree),
      shared({ sides: sameSides("v1"), packages: ["widget"] }),
    );

    expect(result.status).toBe("pass");
    expect(result.evidence).toContain("nothing to compile");
  });
});

describe("what the base side is installed from", () => {
  /**
   * The base copy needs the base ref's manifest *and* its lockfile.
   *
   * `npm ci` refuses a lockfile that does not satisfy the manifest beside it, so a
   * pull request that bumps a range would fail the base install on the mismatch —
   * and the check would answer `unknown` on an ordinary upgrade. The stub below
   * behaves like `npm ci` there: a copy whose declared range and pinned version
   * disagree gets `failedRun`.
   */
  it("gets the base ref's package.json too, not only its lockfile", async () => {
    const tree = workingTree(["widget"]);
    // The pull request proposes widget ^2.0.0, and its lockfile resolved 2.0.0.
    writeFileSync(
      join(tree, "package.json"),
      `${JSON.stringify(
        {
          name: "ts-compile-fixture-app",
          version: "1.0.0",
          private: true,
          dependencies: { widget: "^2.0.0" },
        },
        null,
        2,
      )}\n`,
    );
    writeFileSync(
      join(tree, "package-lock.json"),
      `${JSON.stringify(
        {
          name: "ts-compile-fixture-app",
          lockfileVersion: 3,
          packages: { "node_modules/widget": { version: "2.0.0" } },
        },
        null,
        2,
      )}\n`,
    );

    /** What each copy's manifest declared, and what its lockfile pinned. */
    const installed: Record<string, { range: string; pinned: string }> = {};
    const options = {
      ...shared({ sides: sameSides("v1"), packages: ["widget"] }),
      readBaseFile: async (path: string): Promise<GitOutcome<string>> =>
        path === "package.json"
          ? {
              ok: true as const,
              value: `${JSON.stringify(
                {
                  name: "ts-compile-fixture-app",
                  version: "1.0.0",
                  private: true,
                  dependencies: { widget: "^1.0.0" },
                },
                null,
                2,
              )}\n`,
            }
          : {
              ok: true as const,
              value: `${JSON.stringify({
                name: "ts-compile-fixture-app",
                lockfileVersion: 3,
                packages: { "node_modules/widget": { version: "1.0.0" } },
              })}\n`,
            },
      runCommand: async (request: RunRequest) => {
        const side = basename(request.cwd) === "base" ? "base" : "pr";
        const manifest = JSON.parse(readFileSync(join(request.cwd, "package.json"), "utf8")) as {
          dependencies?: Record<string, string>;
        };
        const lockfile = JSON.parse(
          readFileSync(join(request.cwd, "package-lock.json"), "utf8"),
        ) as { packages?: Record<string, { version?: string }> };
        const declared = manifest.dependencies?.["widget"] ?? "?";
        const pinned = lockfile.packages?.["node_modules/widget"]?.version ?? "?";
        installed[side] = { range: declared, pinned };
        // `npm ci` EUSAGE: the lockfile does not satisfy the manifest beside it.
        if (declared.replace(/^[\^~]/, "") !== pinned) return failedRun;
        return installer(sameSides("v1"))(request);
      },
    };

    const result = await runTypeCompileCheck(contextFor(tree), options);

    // Both installs succeeded, so the check answered about the code rather than
    // about the copies. The base copy installed from the base ref's pair.
    expect(result.status).not.toBe("unknown");
    expect(installed["base"]?.range).toBe("^1.0.0");
    expect(installed["base"]?.pinned).toBe("1.0.0");
    expect(installed["pr"]?.range).toBe("^2.0.0");
    expect(installed["pr"]?.pinned).toBe("2.0.0");
  });
});

describe("what the check leaves behind", () => {
  it("writes nothing into the working tree and removes both copies", async () => {
    const tree = workingTree(["widget", "other", "quiet"]);
    const before = listing(tree);
    const workRoot = mkdtempSync(join(tmpdir(), "flama-type-compile-work-"));
    tempDirs.push(workRoot);
    const options = {
      ...shared({
        sides: {
          base: { widget: "v1", other: "v1", quiet: "v1" },
          pr: { widget: "v2", other: "v2", quiet: "v1" },
        },
        packages: ["widget", "other", "quiet"],
      }),
      workRoot,
    };

    const result = await runTypeCompileCheck(contextFor(tree), options);

    expect(result.status).toBe("fail");
    // The tree is exactly as it was, and every copy is gone.
    expect(listing(tree)).toBe(before);
    expect(readdirSync(workRoot)).toEqual([]);
    expect(readFileSync(join(tree, "package.json"), "utf8")).toContain("ts-compile-fixture-app");
  });
});

/**
 * A throwaway working tree in the shape Vite scaffolds: a root `tsconfig.json`
 * that holds no files of its own and links two projects — `tsconfig.app.json`
 * over the app's `src`, checked against the DOM, and `tsconfig.node.json` over
 * `vite.config.ts`, checked against Node with `"types": []`.
 *
 * The two configs disagree on `lib` and `types` on purpose, the way the real one
 * does: compiling their sources under one config instead would report both
 * `document` and `vite.config.ts` as broken.
 */
function viteTree(): string {
  const tree = mkdtempSync(join(tmpdir(), "flama-type-compile-vite-"));
  tempDirs.push(tree);
  const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
  writeFileSync(
    join(tree, "package.json"),
    json({
      name: "ts-compile-fixture-vite",
      version: "1.0.0",
      private: true,
      type: "module",
      dependencies: { widget: "^1.0.0" },
    }),
  );
  writeFileSync(
    join(tree, "package-lock.json"),
    json({ name: "ts-compile-fixture-vite", lockfileVersion: 3, packages: {} }),
  );
  writeFileSync(
    join(tree, "tsconfig.json"),
    json({
      files: [],
      references: [{ path: "./tsconfig.app.json" }, { path: "./tsconfig.node.json" }],
    }),
  );
  writeFileSync(
    join(tree, "tsconfig.app.json"),
    json({
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        lib: ["ES2022", "DOM"],
        types: [],
        strict: true,
        noEmit: true,
      },
      include: ["src"],
    }),
  );
  writeFileSync(
    join(tree, "tsconfig.node.json"),
    json({
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        lib: ["ES2022"],
        types: [],
        strict: true,
        noEmit: true,
      },
      include: ["vite.config.ts"],
    }),
  );
  mkdirSync(join(tree, "src"), { recursive: true });
  writeFileSync(
    join(tree, "src", "main.ts"),
    [
      'import { render } from "widget";',
      "",
      "// `document` is only in this project's `lib`; the node config never sees this file.",
      "export const label: string = render(document.title);",
      "",
    ].join("\n"),
  );
  writeFileSync(join(tree, "vite.config.ts"), 'export default { base: "/app/" };\n');
  return tree;
}

describe("the compile check on a monorepo linked through project references", () => {
  it("names the file in the package the break is in, not the app's", async () => {
    const tree = monorepoTree();
    const options = shared({
      sides: { base: { widget: "v1" }, pr: { widget: "v2" } },
      packages: ["widget"],
      links: [{ name: "@mono/alpha", target: "packages/alpha" }],
    });

    const result = await runTypeCompileCheck(contextFor(tree), options);

    // The break is `render("node")` in `packages/beta`, which links the package
    // that declares `render`: the report has to point inside that package, with the
    // path as it reads from the repository root.
    expect(result.status).toBe("fail");
    const breaking = (result.findings ?? []).filter((found) => found.status === "breaking");
    expect(breaking.map((found) => found.locations.join())).toEqual([
      "packages/beta/src/index.ts:7",
    ]);
    const reasons = breaking[0]?.reasons.join(" ") ?? "";
    expect(reasons).toContain("widget");
  });

  it("checks a Vite-shaped root as the projects it links to", async () => {
    const tree = viteTree();
    const options = shared({
      sides: { base: { widget: "v1" }, pr: { widget: "v2" } },
      packages: ["widget"],
    });

    const result = await runTypeCompileCheck(contextFor(tree), options);

    // The root config holds no files, so it is not compiled; the app and the node
    // config are, each under its own `lib` and `types`. What comes back is the
    // one break the app config's source has, and nothing about the DOM or about
    // `vite.config.ts` — which is what one program over both configs would say.
    expect(result.status).toBe("fail");
    const breaking = (result.findings ?? []).filter((found) => found.status === "breaking");
    expect(breaking.map((found) => found.locations.join())).toEqual(["src/main.ts:4"]);
    const reasons = breaking[0]?.reasons.join(" ") ?? "";
    expect(reasons).toContain("widget");
    expect(result.evidence + result.reasons?.join(" ")).not.toContain("document");
    expect(result.findings ?? []).toEqual(breaking);
  });

  it("is unknown when a linked project's config cannot be read", async () => {
    const tree = monorepoTree();
    // `packages/beta` links `../alpha`, and `alpha`'s config is gone: Flama cannot
    // read what that project's types say, so it cannot say anything about the app.
    rmSync(join(tree, "packages", "alpha", "tsconfig.json"));
    const options = shared({
      sides: sameSides("v1"),
      packages: ["widget"],
    });

    const result = await runTypeCompileCheck(contextFor(tree), options);

    expect(result.status).toBe("unknown");
    expect(result.evidence + result.reasons?.join(" ")).toContain("packages/beta/tsconfig.json");
    expect(result.evidence + result.reasons?.join(" ")).toContain("../alpha");
    expect(result.findings ?? []).toEqual([]);
  });

  it("is unknown when a linked project sits in a directory the app's walk skips", async () => {
    const tree = monorepoTree();
    // `dist/gamma` is a project the app links to and it sits where the app's own
    // walk never looks: `dist` is skipped, so the app's truncation says nothing
    // about it. Its own walk is the one that hits the limit, on a generated file
    // over the size limit, and the project compiles no sources of its own.
    mkdirSync(join(tree, "dist", "gamma", "src"), { recursive: true });
    writeFileSync(join(tree, "dist", "gamma", "src", "index.ts"), "export const note = 1;\n");
    writeFileSync(
      join(tree, "dist", "gamma", "tsconfig.json"),
      `${JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            noEmit: true,
            types: [],
          },
          include: ["src"],
        },
        null,
        2,
      )}\n`,
    );
    writeFileSync(
      join(tree, "dist", "gamma", "generated.ts"),
      `export const big = "${"x".repeat(2 * 1024 * 1024 + 1)}";\n`,
    );
    writeFileSync(
      join(tree, "tsconfig.json"),
      `${JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            noEmit: true,
            types: [],
          },
          include: ["src"],
          references: [{ path: "./packages/beta" }, { path: "./dist/gamma" }],
        },
        null,
        2,
      )}\n`,
    );
    const options = shared({
      sides: sameSides("v1"),
      packages: ["widget"],
      links: [{ name: "@mono/alpha", target: "packages/alpha" }],
    });

    const result = await runTypeCompileCheck(contextFor(tree), options);

    // Being compiled is not the same as being read: the project's sources are a
    // part of a tree the walk stopped in, so what the projects that were read
    // say is only part of the app, and the check does not pass.
    expect(result.status).toBe("unknown");
    expect(result.evidence + result.reasons?.join(" ")).toContain("dist/gamma");
  });

  it("says what went missing when the app's own `extends` is not there", async () => {
    const tree = monorepoTree();
    // The app's config names an `extends` that is not there. The app is compiled
    // anyway — under fewer options and without the `paths` that file would have
    // given it — so what the reason says is what went missing, not that the app
    // was never type-checked.
    writeFileSync(
      join(tree, "tsconfig.json"),
      `${JSON.stringify(
        { extends: "./nope.json", include: ["src"], references: [{ path: "./packages/beta" }] },
        null,
        2,
      )}\n`,
    );
    const options = shared({
      sides: sameSides("v1"),
      packages: ["widget"],
      links: [{ name: "@mono/alpha", target: "packages/alpha" }],
    });

    const result = await runTypeCompileCheck(contextFor(tree), options);

    const said = result.evidence + result.reasons?.join(" ");
    expect(result.status).toBe("unknown");
    expect(said).toContain("the app was compiled anyway");
    expect(said).toContain("without the options and `paths` this file inherits");
    expect(said).not.toContain("this project was not type-checked at all");
  });

  it("checks two packages whose options differ, each under its own", async () => {
    const tree = monorepoTree();
    // `packages/beta` keeps the app's config but drops `strict`, and `alpha` was
    // never asked for it either: the two projects build separately, each under
    // the rules it declares, exactly as `tsc -b` builds them. Nothing between the
    // two is compared — a Vite app's own root does the same, with an app config
    // over the DOM and a node config over Node — and the break is still found.
    writeFileSync(
      join(tree, "packages", "beta", "tsconfig.json"),
      `${JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            noEmit: true,
            types: [],
          },
          include: ["src"],
          references: [{ path: "../alpha" }],
        },
        null,
        2,
      )}\n`,
    );
    const options = shared({
      sides: { base: { widget: "v1" }, pr: { widget: "v2" } },
      packages: ["widget"],
      links: [{ name: "@mono/alpha", target: "packages/alpha" }],
    });

    const result = await runTypeCompileCheck(contextFor(tree), options);

    expect(result.status).toBe("fail");
    expect(result.evidence + result.reasons?.join(" ")).not.toContain(
      "packages/beta/tsconfig.json",
    );
    const breaking = (result.findings ?? []).filter((found) => found.status === "breaking");
    expect(breaking.map((found) => found.locations.join())).toEqual([
      "packages/beta/src/index.ts:7",
    ]);
  });

  it("fails on the break another project showed, naming the one that went unchecked", async () => {
    const tree = monorepoTree();
    // `packages/beta` links `../alpha` under an `extends` that is not there, so
    // what that project compiles its sources under is unknown. The app's own
    // projects are checked as usual, and the one that could not be read is
    // named — unless one of them already shows a break.
    writeFileSync(
      join(tree, "packages", "beta", "tsconfig.json"),
      `${JSON.stringify(
        { extends: "./nope.json", include: ["src"], references: [{ path: "../alpha" }] },
        null,
        2,
      )}\n`,
    );
    const options = shared({
      sides: { base: { widget: "v1" }, pr: { widget: "v2" } },
      packages: ["widget"],
      links: [{ name: "@mono/alpha", target: "packages/alpha" }],
    });

    const result = await runTypeCompileCheck(contextFor(tree), options);

    // The break in `packages/beta` is visible anyway, so the app is reported
    // broken rather than unknown: a project that could not be read does not hide
    // what another project already showed.
    expect(result.status).toBe("fail");
    const breaking = (result.findings ?? []).filter((found) => found.status === "breaking");
    expect(breaking.map((found) => found.locations.join())).toEqual([
      "packages/beta/src/index.ts:7",
    ]);
    // ...and the project that was left out is still named.
    expect(result.evidence).toContain("1 project of the monorepo could not be read");
  });
});
