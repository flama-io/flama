/**
 * One upgrade, two apps: a JavaScript application and a TypeScript application
 * that depend on the same local packages and run the same commands.
 *
 * The fixtures are `tests/fixtures/app-pair/`. Both apps depend on `left-pad`
 * and nothing else, both build and both test, and the only difference between
 * them is the language they are written in. This suite runs `flama check`
 * over the same upgrade in both and holds the two answers to each other: the
 * verdict, the decision and the exit code have to be the same, and so has the
 * status of every check.
 *
 * Two checks are allowed to answer differently, and only because one of the two
 * apps has a compiler and the other does not: `type-compile` is nothing but a
 * compiler answer, and `app-usage` carries that same compiler answer inside its
 * own findings for a TypeScript app. A difference anywhere else is a bug in the
 * check, not a language.
 *
 * Why that is worth a suite of its own: nearly every check in this tool reads
 * the app, and the app is where a language shows up. A check that quietly stops
 * understanding one of the two languages does not fail loudly — it answers
 * `unknown`, or `pass`, or names a file that does not exist. The pair makes that
 * kind of divergence visible as two different answers side by side.
 *
 * The TypeScript app's tests run its *compiled* output, so the app in this pair
 * is also the app that has build output on disk — which is what the reports are
 * checked against for generated paths further down.
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { basename, join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  appPairDirectory,
  documentedExample,
  endTest,
  expectPrinted,
  git,
  integrityFor,
  originalCwd,
  publishAppPairPackage,
  removeScratch,
  runCheck,
  scratchDirectory,
  useCacheDirectory,
  useFakeRegistry,
  useScratchDirectory,
} from "./check-e2e-harness.js";

import { EXIT_BREAKING } from "./commands/check.js";

beforeAll(useScratchDirectory);
beforeEach(useCacheDirectory);
afterEach(endTest);
afterAll(() => {
  removeScratch();
  process.chdir(originalCwd);
});

/** Everything one check entry says, in the shape the two apps are compared on. */
interface ReportedCheck {
  readonly check: string;
  readonly status: string;
  readonly evidence?: string;
  readonly locations?: readonly string[];
  readonly reasons?: readonly string[];
  readonly findings?: readonly unknown[];
}

/** The parts of a `--json` report this suite compares. */
interface Report {
  readonly status: string;
  readonly verdict: string | null;
  readonly decision: string | null;
  readonly exitCode: number;
  readonly packages: readonly {
    readonly change: { readonly name: string };
    readonly checks: readonly ReportedCheck[];
  }[];
}

/** One check's whole answer for one app: what it decided and what it said. */
interface ExpectedAnswer {
  readonly status: string;
  readonly evidence: string;
  readonly findings: readonly unknown[];
}

/** The upgrades the pair is run over, and what each one is meant to show. */
interface Upgrade {
  readonly version: string;
  readonly about: string;
  /**
   * What both apps have to be told, pinned rather than compared.
   *
   * "not breaking" is not an answer: a check that had stopped reading the app at
   * all answers `inconclusive`, and one that guessed answers `breaking`. Only
   * the verdict this upgrade is known to produce, with the decision and the exit
   * code that come with it, keeps both of those mistakes out.
   */
  readonly verdict: string;
  readonly decision: string;
  readonly exitCode: number;
  /** What the `type-compile` check has to say about each app. */
  readonly typeCompile: Readonly<Record<Language, ExpectedAnswer>>;
  /** What the `app-usage` check has to say about each app. */
  readonly usage: Readonly<Record<Language, ExpectedAnswer>>;
}

/** Which of the two fixture apps is being talked about. */
type Language = "javascript" | "typescript";

/** The JavaScript app's `type-compile` answer: there is nothing to ask of. */
const JAVASCRIPT_COMPILE: ExpectedAnswer = {
  status: "pass",
  evidence: "this app has no TypeScript, so there is nothing to compile",
  findings: [],
};

/**
 * The JavaScript app's `app-usage` answer for an upgrade that changed nothing
 * about how the app uses `left-pad`.
 *
 * The whole sentence is written out, words and all, with only the two version
 * numbers varying: pinning the text is the point, because the failure this
 * guards against is a check that answers `pass` while no longer saying why. The
 * file it names is `src/app.js`, and the last two sentences are the app having no
 * TypeScript program to typecheck — the half of the answer a JavaScript app is
 * allowed to give.
 */
function javascriptUsage(from: string, to: string): ExpectedAnswer {
  return {
    status: "pass",
    evidence: `left-pad ${from} -> ${to} changes nothing about how the app uses it. the app imports left-pad in 1 place(s) and takes pad, trim: src/app.js:1; module forms: left-pad the exports map root answers types, default -> left-pad the exports map root answers types, default; the app has no TypeScript program, so no typecheck was run. The typecheck of the app did not run (not-applicable: the app has no tsconfig.json, so there is no TypeScript program to compare), so only the manifest comparison was checked.`,
    findings: [],
  };
}

/**
 * The TypeScript app's `app-usage` answer for an upgrade that changed nothing
 * about how the app uses `left-pad`.
 *
 * The same answer as the JavaScript app's down to the file and line the use was
 * found at — in the app's own file, named in the app's own language — plus the
 * one thing only this app has: its compiler's answer, which is that it typechecked.
 */
function typescriptUsage(from: string, to: string): ExpectedAnswer {
  return {
    status: "pass",
    evidence: `left-pad ${from} -> ${to} changes nothing about how the app uses it. the app imports left-pad in 1 place(s) and takes pad, trim: src/app.ts:1; module forms: left-pad the exports map root answers types, default -> left-pad the exports map root answers types, default.`,
    findings: [
      {
        status: "information",
        kind: "typecheck",
        message: `the app typechecks with ${to} installed`,
        locations: [],
        reasons: [],
      },
    ],
  };
}

/**
 * The type-compile finding the TypeScript app reports when `trim` is gone.
 *
 * A source position, down to the column: `src/app.ts:1:15`, not a line in the
 * `lib/` the app also has on disk.
 */
const TYPESCRIPT_ERROR_FINDING: readonly unknown[] = [
  {
    status: "breaking",
    kind: "type-compile",
    message:
      "the upgrade introduced a new TypeScript error: Module '\"left-pad\"' has no exported member 'trim'. (TS2305) at src/app.ts:1:15",
    locations: ["src/app.ts:1"],
    reasons: [
      "left-pad changed pad: (value: string, width: number) => string \u2192 (value: string, width: number) => string, declared in node_modules/left-pad/index.d.ts",
    ],
  },
];

/**
 * The `app-usage` finding the TypeScript app reports for the same upgrade.
 *
 * This is the pair of answers worth reading side by side: one removal of `trim`,
 * two apps, and each names the use in the file that has it — `src/app.js:1` for
 * the app that can only read the import, `src/app.ts:1` for the app whose
 * compiler also says the export is gone. The difference is the compiler, and it
 * is in the finding rather than in a status alone.
 */
const TYPESCRIPT_USAGE_BREAK_FINDING: readonly unknown[] = [
  {
    status: "breaking",
    kind: "typecheck",
    message:
      "typechecking against 2.0.0 reports a new error: src/app.ts:1: TS2305 Module '\"left-pad\"' has no exported member 'trim'.",
    locations: ["src/app.ts:1"],
    reasons: [],
  },
];

/** The upgrades the pair is run over. */
const UPGRADES: readonly Upgrade[] = [
  {
    version: "1.1.0",
    about: "an upgrade that adds a function without changing any it already has",
    // Nothing the app calls moved. The honest answer is that nothing was
    // proved either way: the API surface is unchanged, so no check can say the
    // app is safe, and no check can say it is broken.
    verdict: "untested",
    decision: "review",
    exitCode: 3,
    typeCompile: {
      javascript: JAVASCRIPT_COMPILE,
      typescript: {
        status: "pass",
        evidence: "no new TypeScript error after the upgrade",
        findings: [],
      },
    },
    usage: {
      javascript: javascriptUsage("1.0.0", "1.1.0"),
      typescript: typescriptUsage("1.0.0", "1.1.0"),
    },
  },
  {
    version: "1.0.1",
    about: "an upgrade that keeps the whole API and changes what `pad` returns",
    // The API is identical, so nothing here can see the change: the break is
    // real, and the only thing that catches it is the apps' own tests, which is
    // what the build-test check reports as a failure and the verdict as `breaking`.
    verdict: "breaking",
    decision: "review",
    exitCode: 1,
    typeCompile: {
      javascript: JAVASCRIPT_COMPILE,
      typescript: {
        status: "pass",
        evidence: "no new TypeScript error after the upgrade",
        findings: [],
      },
    },
    usage: {
      javascript: javascriptUsage("1.0.0", "1.0.1"),
      typescript: typescriptUsage("1.0.0", "1.0.1"),
    },
  },
  {
    version: "2.0.0",
    about: "an upgrade that removes a function both apps call",
    verdict: "breaking",
    decision: "review",
    exitCode: 1,
    typeCompile: {
      javascript: JAVASCRIPT_COMPILE,
      typescript: {
        status: "fail",
        evidence: "the upgrade introduced 1 new TypeScript error in this app",
        findings: TYPESCRIPT_ERROR_FINDING,
      },
    },
    usage: {
      javascript: javascriptUsage("1.0.0", "2.0.0"),
      typescript: {
        status: "fail",
        evidence:
          "left-pad 1.0.0 -> 2.0.0 breaks how the app uses it: typechecking against 2.0.0 reports a new error: src/app.ts:1: TS2305 Module '\"left-pad\"' has no exported member 'trim'.. the app imports left-pad in 1 place(s) and takes pad, trim: src/app.ts:1; module forms: left-pad the exports map root answers types, default -> left-pad the exports map root answers types, default.",
        findings: TYPESCRIPT_USAGE_BREAK_FINDING,
      },
    },
  },
] as const;

describe.each(UPGRADES)("the app pair over $version: $about", (upgrade) => {
  it("answers the same in both apps", { timeout: 240_000 }, async () => {
    const pair = await pairRepository(upgrade.version);

    const javascript = await checked(pair.javascript, pair.registryUrl);
    const typescript = await checked(pair.typescript, pair.registryUrl);

    // One upgrade, one answer, and the answer is known: asserting it for each
    // app rather than only asserting the two agree keeps a mistake both apps
    // make together from passing.
    for (const [language, run] of [
      ["javascript", javascript],
      ["typescript", typescript],
    ] as const) {
      expect(run.report.verdict, `${language} verdict`).toBe(upgrade.verdict);
      expect(run.report.decision, `${language} decision`).toBe(upgrade.decision);
      expect(run.exitCode, `${language} exit code`).toBe(upgrade.exitCode);
    }
    expect(javascript.report.exitCode).toBe(javascript.exitCode);
    expect(typescript.report.exitCode).toBe(typescript.exitCode);

    // Every check that has to read the app the same way in both languages.
    expect(without(javascript.report, LANGUAGE_BOUNDARY_CHECKS)).toEqual(
      without(typescript.report, LANGUAGE_BOUNDARY_CHECKS),
    );

    // The two checks a language may show up in are held to their answer in each
    // app instead. `type-compile` differs because one app has no compiler, and
    // `app-usage` differs where that compiler has something to say about the
    // use of the package; both differences are pinned above, word for word, so a
    // check that quietly stops reading one of the two apps fails here rather
    // than answering `unknown` in both.
    expect(answerOf(javascript.report, "type-compile")).toEqual(upgrade.typeCompile.javascript);
    expect(answerOf(typescript.report, "type-compile")).toEqual(upgrade.typeCompile.typescript);
    expect(answerOf(javascript.report, "app-usage")).toEqual(upgrade.usage.javascript);
    expect(answerOf(typescript.report, "app-usage")).toEqual(upgrade.usage.typescript);

    // Neither report may name the TypeScript app's build output: a position
    // that survived the source-map translation should be a TypeScript source
    // position, and one that could not be translated is reported as unknown
    // instead. A `lib/src/app.js:12` in a report would mean a generated line
    // was printed as if it were source.
    for (const [language, report] of [
      ["javascript", javascript.report],
      ["typescript", typescript.report],
    ] as const) {
      const generated = stringsOf(report).filter((text) => GENERATED_APP_PATH.test(text));
      expect(generated, `the ${language} report names build output`).toEqual([]);
    }
  });
});

/**
 * The TypeScript app with its build output on disk.
 *
 * The other suite copies both apps without a `lib/`, which is what a checkout
 * looks like. This one puts the compiled output back, because that is the state
 * the app's own test run leaves it in and the state a report could name a line of.
 * With the maps there, every position the app-usage check reads out of `lib/`
 * comes back as the source line its map names. With the maps gone, there is
 * nothing to translate with, and the honest answer is `unknown` with the reason
 * said out loud — never a line of `lib/` dressed up as a line of source.
 */
describe.each([
  { about: "with its source maps", build: "committed" as const },
  { about: "with its source maps gone", build: "committed-without-maps" as const },
])("the TypeScript app with build output on disk, $about", (variant) => {
  it("reports source positions, or says it could not trace one", { timeout: 240_000 }, async () => {
    const repository = await repositoryFor("1.1.0");
    const app = appRepository(
      "typescript",
      repository.registryUrl,
      "1.1.0",
      repository.integrity,
      variant.build,
    );
    // The run has to meet the build output, or none of this is being tested.
    expect(existsSync(join(app, "lib", "src", "app.js"))).toBe(true);

    const run = await checked(app, repository.registryUrl);
    const check = checkOf(run.report, "app-usage");

    if (variant.build === "committed") {
      expect(check?.status).toBe("pass");
      // The use is named where it was written, not where it was compiled to.
      expect(check?.evidence ?? "").toContain("src/app.ts:1");
    } else {
      // With the maps gone nothing can be placed: the check degrades to
      // `unknown` and *says why*, in the reasons of its unknown finding. The
      // evidence alone would read as any other inconclusive scan, so the
      // sentence that names the build output is what pins this branch.
      expect(check?.status).toBe("unknown");
      expect(check?.evidence ?? "").toContain("could not be fully decided");
      const said = stringsOf(check).some((text) => text.includes(GENERATED_OUTPUT_UNTRACED));
      expect(said, "the report says the build output could not be traced").toBe(true);
    }

    for (const text of stringsOf(run.report)) {
      expect(text).not.toMatch(GENERATED_APP_PATH);
    }
  });
});

/**
 * The report `docs/typescript.md` prints, checked against a run.
 *
 * The guide quotes this run to show what a removed export looks like when the
 * compiler says so. A quotation nobody holds to a run can drift in silence, so
 * the block is read out of the document and matched line for line against what
 * the command printed here.
 */
describe("the report the TypeScript guide prints", () => {
  it("prints every line of the guide's removed-function block", { timeout: 240_000 }, async () => {
    const pair = await pairRepository("2.0.0");

    const run = await runCheck(pair.typescript, ["--registry", pair.registryUrl]);

    expect(run.exitCode).toBe(EXIT_BREAKING);
    expectPrinted(run.stdout, documentedExample("A removed function"));
  });
});

/**
 * What the `app-usage` check says when it found a use it could not place.
 *
 * The app's build output is read as build output: a use in it is reported at the
 * source position the map names, and one whose position could not be traced is
 * reported as unchecked rather than at a line of `lib/`.
 */
const GENERATED_OUTPUT_UNTRACED =
  "holds generated build output that Flama reads as build output rather than as source";

/**
 * The checks left out of the bulk comparison, and why each is safe to leave.
 *
 * `type-compile` is nothing but a compiler answer, and one app has no
 * compiler. Its *reasons* name the app's absolute path, which is a scratch
 * directory, so the bulk comparison cannot hold them — the answer below pins
 * its status, evidence and findings instead.
 *
 * `app-usage` is left out of the bulk comparison for the opposite reason: its
 * answers *differ in every upgrade*, legitimately — the pair names the use in
 * `src/app.js` or `src/app.ts`, and a TypeScript app's answer carries the
 * compiler's findings that a JavaScript app has no way to produce (for 2.0.0
 * the JavaScript app answers `pass` on the manifest comparison alone while the
 * TypeScript app answers `fail` from TS2305). Excluding it would hide a broken
 * scan if the answers were merely compared as "the same or explained" — so
 * they are not: both apps' full answers, status, evidence and findings, are
 * pinned word for word above, and a scan that quietly answers `unknown` or
 * `pass` fails on the pin rather than passing the exclusion.
 */
const LANGUAGE_BOUNDARY_CHECKS: ReadonlySet<string> = new Set(["type-compile", "app-usage"]);

/** One check entry out of a report, if it answered at all. */
function checkOf(report: Report, id: string): ReportedCheck | undefined {
  return report.packages.flatMap((entry) => entry.checks).find((entry) => entry.check === id);
}

/**
 * One check's answer, in the shape the expected answers are written in.
 *
 * The check's own `reasons` are left out because some of them name the run's
 * absolute path; the findings carry the reasons that matter, and those are
 * pinned.
 */
function answerOf(report: Report, id: string): ExpectedAnswer {
  const check = checkOf(report, id);
  return {
    status: check?.status ?? "",
    evidence: check?.evidence ?? "",
    findings: check?.findings ?? [],
  };
}

/** Every string in a value, wherever it sits. */
function stringsOf(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringsOf);
  if (typeof value === "object" && value !== null) return Object.values(value).flatMap(stringsOf);
  return [];
}

/**
 * Paths inside the TypeScript app's build output (`outDir: lib`), which no
 * report may name: the app's tests run the compiled output, so anything that
 * reads the run's files without the source-map translation would surface these.
 */
const GENERATED_APP_PATH = /lib[/\\](?:src|test)[/\\][^\s"',:)]*\.js/;

/**
 * A repository holding one of the two fixture apps at `toVersion`.
 *
 * The app is committed at the base version and the working tree then carries the
 * upgrade, which is the shape a real dependency-bump pull request has: the
 * manifest and the lockfile move together, and the app's own source does not.
 */
async function pairRepository(
  toVersion: string,
): Promise<{ javascript: string; typescript: string; registryUrl: string }> {
  const repository = await repositoryFor(toVersion);
  return {
    javascript: await appRepository(
      "javascript",
      repository.registryUrl,
      toVersion,
      repository.integrity,
    ),
    typescript: await appRepository(
      "typescript",
      repository.registryUrl,
      toVersion,
      repository.integrity,
    ),
    registryUrl: repository.registryUrl,
  };
}

/** The version of `@types/node` that the TypeScript app's lockfile has. */
const NODE_TYPES = "24.0.0";

/** As much of `@types/node` as the app's test needs. The app asks for it in `types`. */
const nodeTypes = {
  "package.json": JSON.stringify({ name: "@types/node", version: NODE_TYPES, types: "index.d.ts" }),
  "index.d.ts": [
    'declare module "node:assert/strict" {',
    "  const assert: { equal(actual: unknown, expected: unknown): void };",
    "  export default assert;",
    "}",
    'declare module "node:test" {',
    "  export default function test(name: string, run: () => void): void;",
    "}",
    "",
  ].join("\n"),
};

/**
 * The fixture packages published on a loopback registry, with their integrity.
 *
 * Both versions have to be served with their real hashes: the lockfile pins one,
 * and the analyzer refuses a download that does not match it.
 */
async function repositoryFor(
  toVersion: string,
): Promise<{ registryUrl: string; integrity: Readonly<Record<string, string>> }> {
  const registry = await useFakeRegistry();
  await publishAppPairPackage(registry, "1.0.0");
  await publishAppPairPackage(registry, toVersion);
  await registry.addVersion("@types/node", { version: NODE_TYPES, files: nodeTypes });
  return {
    registryUrl: registry.url,
    integrity: {
      "1.0.0": await integrityFor(registry, "1.0.0"),
      [toVersion]: await integrityFor(registry, toVersion),
    },
  };
}

/** What a repository carries of the TypeScript app's compiled output. */
type BuildOutput = "none" | "committed" | "committed-without-maps";

/** Copies one fixture app into the scratch directory and upgrades it. */
function appRepository(
  name: string,
  registryUrl: string,
  toVersion: string,
  integrity: Readonly<Record<string, string>>,
  build: BuildOutput = "none",
): string {
  const app = join(scratchDirectory(`pair-${name}`), "app");
  cpSync(join(appPairDirectory, name), app, {
    recursive: true,
    // What the app would never have committed: an install of its own, and build
    // output from a previous run.
    filter: (source) => !["node_modules", "lib", "dist", ".git"].includes(basename(source)),
  });

  const manifest = JSON.parse(readFileSync(join(app, "package.json"), "utf8")) as {
    name: string;
    version: string;
    devDependencies?: Readonly<Record<string, string>>;
  };
  const range = (version: string): string => `^${version.split(".")[0] ?? "0"}.0.0`;
  const committed = {
    "package.json": `${JSON.stringify(
      { ...manifest, dependencies: { "left-pad": range("1.0.0") } },
      null,
      2,
    )}\n`,
    "package-lock.json": pairLockfile(manifest, registryUrl, "1.0.0", range("1.0.0"), integrity),
    ".npmrc": npmrc(registryUrl),
  };
  writeTreeInto(app, committed);
  git(["init", "-q"], app);
  git(["add", "-A"], app);
  git(["-c", "user.email=pair@example.test", "-c", "user.name=Pair", "commit", "-qm", "base"], app);
  // After the commit, so the links stay untracked: an install is not source.
  linkAppDependencies(app, name);

  if (build !== "none") {
    execFileSync("npm", ["run", "build"], { cwd: app, stdio: "pipe" });
    if (build === "committed-without-maps") {
      for (const map of mapsUnder(join(app, "lib"))) {
        rmSync(map);
      }
    }
    // Committed on top of the base, so the pull request the check reads is still
    // only the manifest and the lockfile. Forced, because the fixture ignores its
    // own build output the way a project would — a repository that carries the
    // output has to have been told to.
    git(["add", "-f", "lib"], app);
    git(
      [
        "-c",
        "user.email=pair@example.test",
        "-c",
        "user.name=Pair",
        "commit",
        "-qm",
        "build output",
      ],
      app,
    );
  }

  // The pull request: the dependency and its lockfile move together.
  writeTreeInto(app, {
    "package.json": `${JSON.stringify(
      { ...manifest, dependencies: { "left-pad": range(toVersion) } },
      null,
      2,
    )}\n`,
    "package-lock.json": pairLockfile(
      manifest,
      registryUrl,
      toVersion,
      range(toVersion),
      integrity,
    ),
    ".npmrc": npmrc(registryUrl),
  });
  return app;
}

/** Every source map under `directory`, however deep it sits. */
function mapsUnder(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...mapsUnder(path));
    else if (entry.name.endsWith(".map")) found.push(path);
  }
  return found;
}

/**
 * The app's `node_modules`, as `npm ci` would leave it.
 *
 * `left-pad` is linked to the fixture package the base lockfile resolves to, so
 * the version checks see the version they expect. The TypeScript app additionally
 * gets the compiler and Node's type definitions: its checks
 * typecheck the app with them, and the fake registry serves no packages but
 * `left-pad`. The links are absolute because the app now lives in a scratch
 * directory that is no longer a sibling of the fixture's packages, and the
 * compiler comes from the repository that runs this suite.
 */
function linkAppDependencies(app: string, name: string): void {
  const nodeModules = join(app, "node_modules");
  mkdirSync(nodeModules, { recursive: true });
  symlinkSync(
    join(appPairDirectory, "packages", "left-pad-1.0.0"),
    join(nodeModules, "left-pad"),
    "dir",
  );
  if (name !== "typescript") return;
  mkdirSync(join(nodeModules, "@types"), { recursive: true });
  symlinkSync(
    join(originalCwd, "node_modules", "typescript"),
    join(nodeModules, "typescript"),
    "dir",
  );
  symlinkSync(
    join(originalCwd, "node_modules", "@types", "node"),
    join(nodeModules, "@types", "node"),
    "dir",
  );
}

/**
 * The app's `.npmrc`, pointing npm at the loopback registry.
 *
 * npm 12 refuses to fetch a dependency whose lockfile entry is a URL unless the
 * URL's host is the host of the configured registry, so a repository that means
 * to install from the fake registry has to say which registry it means. Without
 * it the install step fails with `EALLOWREMOTE` and every check that installs
 * anything answers `unknown` for both apps — a pair that agrees on nothing.
 */
const npmrc = (registryUrl: string): string =>
  `registry=${registryUrl.endsWith("/") ? registryUrl : `${registryUrl}/`}\n`;

function writeTreeInto(dir: string, files: Readonly<Record<string, string>>): void {
  for (const [path, contents] of Object.entries(files)) {
    writeFileSync(join(dir, path), contents);
  }
}

/**
 * A `package-lock.json` for one app over one version of `left-pad`.
 *
 * `npm ci` installs from this and from nothing else, so the resolved URL has to
 * be the loopback registry and the integrity the registry actually serves: a
 * lockfile pointing anywhere else would make the build-and-test and coverage
 * checks fail for a reason that has nothing to do with the upgrade.
 */
function pairLockfile(
  manifest: {
    name: string;
    version: string;
    devDependencies?: Readonly<Record<string, string>>;
  },
  registryUrl: string,
  version: string,
  dependencyRange: string,
  integrity: Readonly<Record<string, string>>,
): string {
  const hash = integrity[version];
  if (hash === undefined) {
    throw new Error(`the fixture registry serves no integrity for left-pad@${version}`);
  }
  return `${JSON.stringify(
    {
      name: manifest.name,
      lockfileVersion: 3,
      requires: true,
      packages: {
        "": {
          name: manifest.name,
          version: manifest.version,
          dependencies: { "left-pad": dependencyRange },
          ...(manifest.devDependencies === undefined
            ? {}
            : { devDependencies: manifest.devDependencies }),
        },
        ...(manifest.devDependencies === undefined
          ? {}
          : {
              "node_modules/@types/node": {
                version: NODE_TYPES,
                resolved: `${registryUrl}/@types/node/-/@types/node-${NODE_TYPES}.tgz`,
                dev: true,
              },
            }),
        "node_modules/left-pad": {
          version,
          resolved: `${registryUrl}/left-pad/-/left-pad-${version}.tgz`,
          integrity: hash,
        },
      },
    },
    null,
    2,
  )}\n`;
}

/** Runs the command in one app and reads the JSON report it wrote. */
async function checked(
  dir: string,
  registryUrl: string,
): Promise<{ exitCode: number; report: Report }> {
  const run = await runCheck(dir, ["--json", "--registry", registryUrl]);
  return { exitCode: run.exitCode, report: JSON.parse(run.stdout) as Report };
}

/**
 * The report without the checks a language may answer differently, so the
 * comparison holds every other check to the same answer in both apps.
 */
function without(report: Report, excluded: ReadonlySet<string>): unknown {
  return {
    status: report.status,
    verdict: report.verdict,
    decision: report.decision,
    exitCode: report.exitCode,
    checks: report.packages
      .flatMap((entry) => entry.checks)
      .filter((entry) => !excluded.has(entry.check))
      .map((entry) => ({ check: entry.check, status: entry.status })),
  };
}
