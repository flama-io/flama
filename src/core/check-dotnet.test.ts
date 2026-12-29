/**
 * The three .NET checks, on a small project and libraries compiled for the test.
 *
 * These need the .NET SDK. Without it they are skipped, except in CI.
 */

import { execFileSync } from "node:child_process";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { makeTree, type Files } from "./app-tree.test-helper.js";
import { DotnetChecks, type DotnetPackages, type DotnetTargetPackages } from "./check-dotnet.js";
import type { CheckContext } from "./checks.js";
import { compileCSharp, findDotnetSdk } from "./dotnet-sdk.js";
import { SharedWork } from "./shared-work.js";
import type { CheckResult } from "../types.js";

const OLD = `namespace Lib { public static class Log {
  public static void Write(object o) {}
  public static void Gone() {}
  public static void Kept(bool strict = false) {}
} }`;
const NEW = `namespace Lib { public static class Log {
  public static void Write(object o) {}
  public static void Write(string s) {}
  public static void Kept(bool strict = true) {}
} }`;

const found = await findDotnetSdk();
const shared = new SharedWork();
const target = found.ok ? `net${String(found.value.major)}.0` : "net10.0";
const files: Record<string, string> = {};

async function library(name: string, code: string, references: string[] = []): Promise<void> {
  if (!found.ok) throw new Error(found.reason);
  const folder = makeTree({ "code.cs": code });
  const output = join(folder, `${name.replace(/^\w+-/u, "")}.dll`);
  const done = await compileCSharp(found.value, {
    sources: [join(folder, "code.cs")],
    output,
    references,
  });
  if (!done) throw new Error(`${name} does not compile`);
  files[name] = output;
}

const change: CheckContext["change"] = {
  name: "Lib",
  kind: "changed",
  role: "production",
  scope: "direct",
  workspace: false,
  fromVersion: "1.0.0",
  toVersion: "2.0.0",
  lockfilePath: "Lib",
  alias: undefined,
  integrityChanged: false,
};

async function check(
  tree: Files,
  packages: Partial<DotnetTargetPackages> = {},
  more: Partial<Extract<DotnetPackages, { ok: true }>> = {},
): Promise<Record<"compile" | "usage" | "api", CheckResult>> {
  const cwd = makeTree({ "App.csproj": '<Project Sdk="Microsoft.NET.Sdk"/>', ...tree });
  execFileSync("git", ["init", "-q"], { cwd });
  const checks = new DotnetChecks(
    { change, baseRef: "HEAD", cwd, shared, log: () => undefined },
    {
      ok: true,
      project: join(cwd, "App.csproj"),
      targets: [
        {
          framework: target,
          before: [files["old-Lib"] ?? ""],
          after: [files["new-Lib"] ?? ""],
          others: [],
          missing: [],
          ...packages,
        },
      ],
      ...more,
    },
  );
  return {
    compile: await checks.typeCompile(),
    usage: await checks.appUsage(),
    api: await checks.apiSurface(),
  };
}

const app = (body: string): Files => ({ "app.cs": `class App { void Run() { ${body} } }` });

describe.skipIf(!found.ok && process.env["CI"] === undefined)(
  "an upgrade of a NuGet package",
  () => {
    beforeAll(async () => {
      await library("old-Lib", OLD);
      await library("new-Lib", NEW);
      const old = [files["old-Lib"] ?? ""];
      await library("User", "public class User { public void Run() => Lib.Log.Gone(); }", old);
      await library("Fine", "public class Fine { public void Run() => Lib.Log.Write(1); }", old);
      await library("old-System.Text.Json", "public class Mine {}");
    }, 60_000);
    afterAll(() => shared.dispose());

    it("is a break when the project no longer compiles, with file and line", async () => {
      const { compile, usage } = await check(app("Lib.Log.Write(1);\nLib.Log.Gone();"));
      expect(compile).toMatchObject({ status: "fail" });
      expect(compile.evidence).toContain("Lib 1.0.0 -> 2.0.0 gives 1 new compiler error");
      expect(compile.evidence).toContain("app.cs:2");
      expect(usage).toMatchObject({ status: "fail", imported: true });
    });

    it("passes when everything fits, and tells which calls may do something else", async () => {
      const { compile, usage, api } = await check(app('Lib.Log.Write("x"); Lib.Log.Kept();'));
      expect(compile.status).toBe("pass");
      expect(usage.status).toBe("pass");
      expect(usage.evidence).toContain("2 calls may do something else now");
      expect(usage.findings?.map((one) => one.kind).sort()).toEqual(["default", "overload"]);
      expect(api).toMatchObject({ status: "pass" });
      expect(api.evidence).toContain("no other installed package uses them");
    });

    it("is a break when another installed package needs what is gone", async () => {
      const { compile, api } = await check(app(""), { others: [files["User"] ?? ""] });
      expect(compile.status).toBe("pass");
      expect(api.status).toBe("fail");
      expect(api.evidence).toContain("User needs Lib.Log.Gone");
      const fine = await check(app(""), { others: [files["Fine"] ?? ""] });
      expect(fine.api.status).toBe("pass");
    });

    it("is unknown when code was not read or does not compile", async () => {
      const page = await check({ ...app(""), "Page.razor": "" });
      expect(page.compile).toMatchObject({ status: "unknown" });
      expect(page.compile.reasons?.join()).toContain("1 .razor file in . was not read");
      const broken = await check(app("Missing.Thing();"));
      expect(broken.usage.status).toBe("unknown");
      expect(broken.usage.reasons?.join()).toContain(
        "does not compile with the old version either",
      );
    });

    it("does not stumble over a method that .NET itself generates", async () => {
      const { compile } = await check({
        "app.cs": `using System.Text.RegularExpressions;
partial class App { [GeneratedRegex("a")] private static partial Regex A(); }`,
      });
      expect(compile.status).toBe("pass");
    });

    it("is unknown when a package is missing or a target cannot be compiled", async () => {
      const { api } = await check(app(""), { missing: ["Other could not be downloaded"] });
      expect(api).toMatchObject({ status: "unknown", knownBreak: true });
      const old = { framework: "net48", before: [], after: [], others: [], missing: [] };
      const both = await check(
        app(""),
        {},
        {
          targets: [
            {
              framework: target,
              before: [files["old-Lib"] ?? ""],
              after: [files["new-Lib"] ?? ""],
              others: [],
              missing: [],
            },
            old,
          ],
        },
      );
      expect(both.compile.status).toBe("unknown");
      expect(both.compile.reasons?.join()).toContain("net48");
    });

    it("knows that .NET uses its own copy when that is newer", async () => {
      const own = [files["old-System.Text.Json"] ?? ""];
      const same = await check(app(""), { before: own, after: own });
      expect(same.api).toMatchObject({ status: "pass" });
      expect(same.api.evidence).toContain("plays no part");
      // For another version of .NET the assemblies of this SDK do not tell.
      const other = await check(app(""), { framework: "net7.0", before: own, after: own });
      expect(other.api.status).toBe("unknown");
      expect(other.compile.reasons?.join()).toContain("whether net7.0 uses it is not known");
    });

    it("gives the reason when there are no packages", async () => {
      const cwd = makeTree({});
      const checks = new DotnetChecks(
        { change, baseRef: "HEAD", cwd, log: () => undefined },
        { ok: false, reason: "no network" },
      );
      expect(await checks.typeCompile()).toMatchObject({
        status: "unknown",
        evidence: "no network",
      });
      expect(await checks.apiSurface()).toMatchObject({
        status: "unknown",
        evidence: "no network",
      });
    });
  },
);
