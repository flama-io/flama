/**
 * `flama check` over a package that ships declarations and no code.
 *
 * `orders-types` (fixtures `tests/fixtures/type-only-v1` / `-v2`) is a package
 * with an `index.d.ts` and no JavaScript at all. That shape is what makes the
 * verdict rules interesting, because the two halves of this tool usually agree
 * about a break and disagree about nothing:
 *
 * - The upgrade removes `OrderStatus` and `Order.total`. A package with runtime
 *   code that lost an export is broken, full stop. Here nothing was *removed
 *   from anything that runs*; what changed is what the compiler accepts. So the
 *   answer has to come from the application: an app that no longer compiles is
 *   broken, and an app that still compiles is only told the surface moved.
 * - A missing `index.js` is not a finding. There never was one.
 *
 * Both cases run through the CLI in a real repository on a loopback registry,
 * which is the only way these rules are worth anything: the verdict, the exit
 * code and the evidence are assembled from the checks, and a rule that only
 * held inside a unit test would not have reached a user.
 *
 * The app is TypeScript and installs nothing (`node_modules` stays absent, as in
 * a fresh checkout), so nothing here depends on the network and the answer comes
 * from the API surface of the two published versions plus the app's own source.
 */

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  documentedExample,
  endTest,
  expectPrinted,
  git,
  lockfile,
  originalCwd,
  removeScratch,
  runCheck,
  scratchDirectory,
  useCacheDirectory,
  useFakeRegistry,
  useScratchDirectory,
  writeTree,
} from "./check-e2e-harness.js";
import type { FakeRegistry } from "./core/fake-registry.js";
import { EXIT_BREAKING, EXIT_INCONCLUSIVE, EXIT_MERGE } from "./commands/check.js";

beforeAll(useScratchDirectory);
beforeEach(useCacheDirectory);
afterEach(endTest);
afterAll(() => {
  removeScratch();
  process.chdir(originalCwd);
});

/** Where the two versions of the type-only package are kept. */
const FIXTURES = join(originalCwd, "tests", "fixtures");

/** The name both versions publish under. */
const PACKAGE = "orders-types";

/** A TypeScript app, committed at `base` and upgraded in the working tree. */
interface App {
  readonly dir: string;
  readonly registryUrl: string;
}

/**
 * A repository for a TypeScript app that depends on `orders-types`.
 *
 * `files` are the app's own sources. The dependency is committed at 1.0.0 and
 * the working tree carries 2.0.0, the shape a real upgrade pull request has:
 * the manifest and the lockfile move together and the sources do not.
 */
async function typeOnlyApp(files: Readonly<Record<string, string>>): Promise<App> {
  const registry = await useFakeRegistry();
  await publishTypeOnlyPackage(registry, "1.0.0");
  await publishTypeOnlyPackage(registry, "2.0.0");
  const integrity = {
    "1.0.0": await integrityFor(registry, "1.0.0"),
    "2.0.0": await integrityFor(registry, "2.0.0"),
  };

  const dir = scratchDirectory("type-only-app");
  writeTree(dir, {
    "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true }, include: ["src"] }),
    ...files,
    ".npmrc": `registry=${registry.url}\n`,
    "package.json": JSON.stringify(
      { name: "app", version: "1.0.0", dependencies: { [PACKAGE]: "^1.0.0" } },
      null,
      2,
    ),
    "package-lock.json": dependencyLockfile(registry.url, integrity),
  });
  git(["init", "-q"], dir);
  git(["add", "-A"], dir);
  git(["-c", "user.email=t@example.test", "-c", "user.name=Test", "commit", "-qm", "base"], dir);

  // The upgrade itself: both files move, the sources do not.
  writeTree(dir, { "package-lock.json": upgradedLockfile(registry.url, integrity) });
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
    dependencies: Record<string, string>;
  };
  manifest.dependencies[PACKAGE] = "^2.0.0";
  writeTree(dir, { "package.json": `${JSON.stringify(manifest, null, 2)}\n` });

  return { dir, registryUrl: registry.url };
}

/** Publishes one fixture version of the type-only package. */
async function publishTypeOnlyPackage(registry: FakeRegistry, version: string): Promise<void> {
  const directory = join(FIXTURES, `type-only-v${version.split(".")[0]}`);
  const files: Record<string, string> = {};
  for (const entry of readdirSync(directory)) {
    files[entry] = readFileSync(join(directory, entry), "utf8");
  }
  files["package.json"] = `${JSON.stringify(
    { ...JSON.parse(files["package.json"] ?? "{}"), version },
    null,
    2,
  )}\n`;
  await registry.addVersion(PACKAGE, { version, files });
}

/** The integrity the loopback registry serves for one version. */
async function integrityFor(registry: FakeRegistry, version: string): Promise<string> {
  const packument = (await (await fetch(`${registry.url}/${PACKAGE}`)).json()) as {
    versions: Record<string, { dist?: { integrity?: string } }>;
  };
  const integrity = packument.versions[version]?.dist?.integrity;
  if (integrity === undefined) {
    throw new Error(`the registry serves no integrity for ${PACKAGE}@${version}`);
  }
  return integrity;
}

/** The committed state: the app depends on 1.0.0. */
function dependencyLockfile(
  registryUrl: string,
  integrity: Readonly<Record<string, string>>,
): string {
  return lockfile({
    "": {
      name: "app",
      version: "1.0.0",
      dependencies: { [PACKAGE]: "^1.0.0" },
    },
    [`node_modules/${PACKAGE}`]: entry("1.0.0", integrity["1.0.0"], registryUrl),
  });
}

/** The working-tree state: the same app depends on 2.0.0. */
function upgradedLockfile(
  registryUrl: string,
  integrity: Readonly<Record<string, string>>,
): string {
  return lockfile({
    "": {
      name: "app",
      version: "1.0.0",
      dependencies: { [PACKAGE]: "^2.0.0" },
    },
    [`node_modules/${PACKAGE}`]: entry("2.0.0", integrity["2.0.0"], registryUrl),
  });
}

function entry(
  version: string,
  lockIntegrity: string | undefined,
  registryUrl: string,
): Record<string, unknown> {
  return {
    version,
    resolved: `${registryUrl}/${PACKAGE}/-/${PACKAGE}-${version}.tgz`,
    ...(lockIntegrity === undefined ? {} : { integrity: lockIntegrity }),
  };
}

/** An app that takes the type 2.0.0 no longer has. */
const USES_REMOVED_TYPE = {
  "src/orders.ts":
    `import type { OrderStatus } from "${PACKAGE}";\n\n` +
    'export const open: OrderStatus = "open";\n',
};

/** An app that takes only what 2.0.0 kept. */
const USES_KEPT_TYPE = {
  "src/orders.ts":
    `import type { OrderLine } from "${PACKAGE}";\n\n` +
    "export function sku(line: OrderLine): string {\n  return line.sku;\n}\n",
};

describe("a type-only package in flama check", () => {
  it("reports the upgrade as breaking when the app stops compiling", async () => {
    const app = await typeOnlyApp(USES_REMOVED_TYPE);

    const run = await runCheck(app.dir, ["--registry", app.registryUrl]);

    // The app no longer compiles, so this is a break and not information: the
    // removed type is exactly what the app wrote.
    expect(run.exitCode).toBe(EXIT_BREAKING);
    expect(run.stdout).toMatch(/PR verdict: breaking — review \(exit 1\)/);

    // The break is evidenced by the app's own compile error, down to the line the
    // owner wrote — not merely by the surface having moved.
    expect(run.stdout).toContain(
      `Module '"orders-types"' has no exported member 'OrderStatus'. (TS2305)`,
    );
    expect(run.stdout).toContain("src/orders.ts:1");

    // And the error is pinned on the package that caused it, which for a type-only
    // package can only come from the import: the symbol is gone, so there is no
    // declaration left to resolve at that position.
    expect(run.stdout).toContain("type-compile");
    expect(run.stdout).not.toMatch(/could not be tied to one package/);
    expect(run.stdout).not.toMatch(/nothing at .*resolves to a changed package/);
  }, 120_000);

  it("reports changed types as information when the app still compiles", async () => {
    const app = await typeOnlyApp(USES_KEPT_TYPE);

    const run = await runCheck(app.dir, ["--json", "--registry", app.registryUrl]);

    // The surface moved — `Order.total` and `OrderStatus` are gone — but the app
    // takes none of it, and a package that ships no runtime code has nothing
    // else that could have broken. That is information, not a break.
    const report = JSON.parse(run.stdout) as {
      readonly status: string;
      readonly verdict: string;
      readonly exitCode: number;
      readonly packages: readonly {
        readonly checks: readonly {
          readonly check: string;
          readonly status: string;
          readonly findings?: readonly { readonly status: string; readonly message: string }[];
        }[];
      }[];
    };
    expect(report.verdict).not.toBe("breaking");
    expect(report.exitCode).not.toBe(EXIT_BREAKING);
    const statuses = report.packages[0]?.checks.flatMap((entry) =>
      (entry.findings ?? []).map((finding) => finding.status),
    );
    expect(statuses, "no check may call this a break").not.toContain("breaking");
    // And the removal is still *said*: the surface moved, and hiding that would
    // be as wrong as calling it a break.
    const said = JSON.stringify(report);
    expect(said).toContain("OrderStatus");
  }, 120_000);

  it("does not call the missing runtime code a problem", async () => {
    const app = await typeOnlyApp(USES_KEPT_TYPE);

    const run = await runCheck(app.dir, ["--registry", app.registryUrl]);

    // There is no `index.js` in either version and never was one. Saying so
    // would be reporting the package's shape as a defect.
    expect(run.stdout).not.toMatch(/index\.js/);
    expect(run.stdout).not.toMatch(/missing runtime/);
    expect([EXIT_MERGE, EXIT_INCONCLUSIVE]).toContain(run.exitCode);
  }, 120_000);
});

/**
 * The reports `docs/typescript.md` prints, checked against runs.
 *
 * The guide shows two runs of this suite's own repository: one where the app
 * still compiles and the moved surface is information, and one where it no
 * longer does. Both blocks are read back out of the document and matched line
 * for line against what the command printed, so the document cannot drift away
 * from the build in silence.
 */
describe("the reports the TypeScript guide prints", () => {
  it("prints every line of the guide's type-only information block", async () => {
    const app = await typeOnlyApp(USES_KEPT_TYPE);

    const run = await runCheck(app.dir, ["--registry", app.registryUrl]);

    expectPrinted(run.stdout, documentedExample("A type change that broke nothing"));
  }, 120_000);

  it("prints every line of the guide's type-only break block", async () => {
    const app = await typeOnlyApp(USES_REMOVED_TYPE);

    const run = await runCheck(app.dir, ["--registry", app.registryUrl]);

    expect(run.exitCode).toBe(EXIT_BREAKING);
    expectPrinted(run.stdout, documentedExample("A break that only exists in the types"));
  }, 120_000);
});
