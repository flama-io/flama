/**
 * The .NET helper on small libraries that are compiled for the test.
 *
 * These need the .NET SDK. Without it they are skipped, except in CI, where a missing
 * SDK has to fail instead of hiding that nothing was tested.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { checkDotnetLinks, compareDotnet, compareDotnetApi } from "./dotnet-facts.js";
import {
  compileCSharp,
  findDotnetSdk,
  newestSdk,
  prepareDotnetHelper,
  type DotnetHelper,
  type DotnetSdk,
} from "./dotnet-sdk.js";
import type { HelperAnswer } from "./helper.js";

const OLD = `
namespace Lib {
  public static class Log {
    public static void Write(object o) {}
    public static void Wait(int ms, bool strict = false) {}
    public static void Send(string to) {}
    public static void Old() {}
  }
  public class Base { public void Kept() {} public void Gone() {} public void Hidden() {} }
  public class Item : Base { public int Size { get; set; } public string Name = ""; public long Count() => 1; }
  public class Box<T> { public T Same(T a) => a; public void Put(T a) {} }
  public interface IShape { void Draw(); }
  public class Retired {}
}`;
const NEW = `
namespace Lib {
  public static class Log {
    public static void Write(object o) {}
    public static void Write(string path) {}
    public static void Wait(int ms, bool strict = true) {}
    public static void Send(string to, bool now = false) {}
    [System.Obsolete("use Write")] public static void Old() {}
  }
  public class Base { public void Kept() {} internal void Hidden() {} }
  public class Item : Base { public int Size { get; init; } public object Name = ""; public int Count() => 1; }
  public class Box<T> { public T Same(T a) => a; }
  public interface IShape { void Draw(); void Erase(); }
}`;
/** Another package that was compiled against the old version. */
const USER = `
public class User {
  public void Run() {
    var item = new Lib.Item(); item.Kept(); item.Gone(); item.Hidden(); item.Size = 1;
    var name = item.Name; item.Count();
    var box = new Lib.Box<int>(); box.Same(1); box.Put(1);
    var grid = new int[1, 1]; grid[0, 0] = 1;
    new Lib.Retired(); Lib.Log.Write("x");
  }
}`;

const found = await findDotnetSdk();
const dir = mkdtempSync(join(tmpdir(), "flama-dotnet-test-"));
const [before, after, user] = ["old/Lib.dll", "new/Lib.dll", "User.dll"].map((name) =>
  join(dir, name),
) as [string, string, string];

function source(name: string, code: string): string {
  const file = join(dir, name);
  writeFileSync(file, code);
  return file;
}

function facts<T>(answer: HelperAnswer<T>): T {
  if (!answer.ok) throw new Error(answer.reason);
  return answer.facts;
}

describe.skipIf(!found.ok && process.env["CI"] === undefined)("the .NET helper", () => {
  let helper: DotnetHelper;

  beforeAll(async () => {
    if (!found.ok) throw new Error(found.reason);
    const sdk: DotnetSdk = found.value;
    mkdirSync(join(dir, "old"));
    mkdirSync(join(dir, "new"));
    const [prepared, ...compiled] = await Promise.all([
      prepareDotnetHelper(),
      compileCSharp(sdk, { sources: [source("old.cs", OLD)], output: before }).then(
        async (done) =>
          done &&
          (await compileCSharp(sdk, {
            sources: [source("user.cs", USER)],
            output: user,
            references: [before],
          })),
      ),
      compileCSharp(sdk, { sources: [source("new.cs", NEW)], output: after }),
    ]);
    if (!prepared.ok) throw new Error(prepared.reason);
    helper = prepared.value;
    expect(compiled).toEqual([true, true]);
  }, 60_000);

  afterAll(() => {
    helper.dispose();
  });

  const compare = async (code: string, more: object = {}) =>
    facts(
      await compareDotnet(helper.tool, {
        sources: [source("app.cs", code)],
        before: [before],
        after: [after],
        changed: ["Lib"],
        ...more,
      }),
    );

  it("finds what no longer compiles, with its line", async () => {
    const result = await compare(`using Lib;
class Circle : IShape { public void Draw() {} }
class App {
  void Go(Item item) { item.Kept(); }
  void Stop(Item item) { item.Gone(); }
}`);
    expect(result.breaks.map((one) => [one.line, one.code])).toEqual([
      [2, "CS0535"],
      [5, "CS1061"],
    ]);
    expect(result.breaks[1]?.message).toContain("'Gone'");
    expect(result.notUnderstood).toEqual([]);
    expect(result.uses.map((one) => one.name)).toContain("Lib.Base.Kept");
  });

  it("finds calls that compile and mean something else", async () => {
    const result = await compare(`using Lib;
class App {
  void Go() {
    Log.Write("a");
    Log.Write(1);
    Log.Wait(5);
    Log.Wait(5, false);
    Log.Send("me");
  }
}`);
    expect(result.breaks).toEqual([]);
    expect(result.rebound.map(({ line, kind, before: b, after: a }) => [line, kind, b, a])).toEqual(
      [
        [4, "overload", "Lib.Log.Write(object)", "Lib.Log.Write(string)"],
        [
          6,
          "default",
          "Lib.Log.Wait(int, bool): strict = false",
          "Lib.Log.Wait(int, bool): strict = true",
        ],
        [8, "replaced", "Lib.Log.Send(string)", "Lib.Log.Send(string, bool)"],
      ],
    );
  });

  it("tells what became obsolete apart from breaks", async () => {
    const result = await compare("class App { void Go() { Lib.Log.Old(); } }");
    expect(result.breaks).toEqual([]);
    expect(result.obsolete.map((one) => one.code)).toEqual(["CS0618"]);
  });

  it("says where it did not understand the code before the upgrade either", async () => {
    const result = await compare("class App { void Go() { Generated.Code(); } }");
    expect(result.breaks).toEqual([]);
    expect(result.notUnderstood.map((one) => one.code)).toEqual(["CS0103"]);
  });

  it("uses the project's settings", async () => {
    const code = `#if FULL
new Item().Gone();
#endif`;
    expect((await compare(code, { usings: ["Lib"] })).breaks).toEqual([]);
    const result = await compare(code, { usings: ["Lib"], defines: ["FULL"] });
    expect(result.breaks.map((one) => one.line)).toEqual([2]);
    expect(result.notUnderstood).toEqual([]);
  });

  it("gives a reason for a framework or language version it does not have", async () => {
    const project = {
      sources: [source("app.cs", "class A {}")],
      before: [],
      after: [],
      changed: [],
    };
    const [framework, language] = await Promise.all([
      compareDotnet(helper.tool, { ...project, frameworks: ["No.Such.Framework"] }),
      compareDotnet(helper.tool, { ...project, languageVersion: "99" }),
    ]);
    expect(framework).toHaveProperty("reason", expect.stringContaining("No.Such.Framework"));
    expect(language).toHaveProperty("reason", expect.stringContaining("language version 99"));
  });

  it("compares the API of two versions", async () => {
    const versions = { before: [before], after: [after] };
    const result = facts(await compareDotnetApi(helper.tool, versions));
    expect(result.changes.map((one) => `${one.kind} ${one.name}`)).toEqual([
      "changed F:Lib.Item.Name",
      "removed M:Lib.Base.Gone",
      "removed M:Lib.Base.Hidden",
      "removed M:Lib.Box`1.Put(`0)",
      "demanded M:Lib.IShape.Erase",
      "changed M:Lib.Item.Count",
      "removed M:Lib.Log.Send(System.String)",
      "changed M:Lib.Log.Wait(System.Int32,System.Boolean)",
      "changed P:Lib.Item.Size",
      "removed T:Lib.Retired",
    ]);
    const same = facts(await compareDotnetApi(helper.tool, { before: [before], after: [before] }));
    expect(same).toMatchObject({ added: 0, changes: [] });
  });

  it("finds what a compiled package misses in the new version", async () => {
    const versions = { users: [user], before: [before] };
    const [broken, same] = await Promise.all([
      checkDotnetLinks(helper.tool, { ...versions, after: [after] }),
      checkDotnetLinks(helper.tool, { ...versions, after: [before] }),
    ]);
    expect(
      facts(broken)
        .missing.map((one) => `${one.type} ${one.member ?? ""}`.trim())
        .sort(),
    ).toEqual([
      "Lib.Base Gone() : System.Void",
      "Lib.Base Hidden() : System.Void",
      "Lib.Box`1 Put(!0) : System.Void",
      "Lib.Item Count() : System.Int64",
      "Lib.Item Name : System.String",
      "Lib.Item set_Size(System.Int32) : System.Void",
      "Lib.Retired",
      "Lib.Retired .ctor() : System.Void",
    ]);
    expect(facts(same)).toMatchObject({ missing: [], notKnown: 0 });
    expect(facts(same).checked).toBeGreaterThan(8);
  });

  it("gives a reason for an assembly that cannot be read", async () => {
    const versions = { before: [before], after: [join(dir, "none.dll")] };
    const answer = await compareDotnetApi(helper.tool, versions);
    expect(answer).toEqual({ ok: false, reason: "none.dll could not be read" });
  });
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("finding the .NET SDK", () => {
  it("takes the newest version, and a preview only when there is no other", () => {
    const listed = [
      "9.0.310 [/usr/share/dotnet/sdk]",
      "10.0.99 [/usr/share/dotnet/sdk]",
      "10.0.116 [/opt/my dotnet/sdk]",
      "11.0.100-preview.1.2 [/usr/share/dotnet/sdk]",
    ];
    expect(newestSdk(listed.join("\r\n"))).toMatchObject({
      version: "10.0.116",
      folder: "/opt/my dotnet/sdk",
    });
    expect(newestSdk(listed[3] ?? "")).toMatchObject({ version: "11.0.100-preview.1.2" });
    expect(newestSdk("")).toBeUndefined();
  });

  it("gives a reason when dotnet is not installed", async () => {
    const answer = await prepareDotnetHelper("flama-no-such-dotnet");
    expect(answer).toHaveProperty("reason", expect.stringContaining("needs the .NET SDK 8"));
  });
});
