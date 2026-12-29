import { join, relative, sep } from "node:path";

import { describe, expect, it } from "vitest";

import { makeTree, type Files } from "./app-tree.test-helper.js";
import {
  dotnetTarget,
  readDotnetProject,
  type DotnetProjectRead,
  type DotnetProjectSettings,
} from "./dotnet-project.js";

function read(files: Files, project = "app/App.csproj", target = "net8.0"): DotnetProjectRead {
  const root = makeTree(files);
  const paths = Object.keys(files).map((file) => join(root, ...file.split("/")));
  const result = readDotnetProject(join(root, ...project.split("/")), root, paths, target);
  if (!result.ok) return result;
  const sources = result.settings.sources.map((file) => relative(root, file).split(sep).join("/"));
  return { ok: true, settings: { ...result.settings, sources } };
}

function settings(files: Files, project?: string, target?: string): DotnetProjectSettings {
  const result = read(files, project, target);
  if (!result.ok) throw new Error(result.reason);
  return result.settings;
}

const project = (body: string, sdk = "Microsoft.NET.Sdk"): string =>
  `<Project Sdk="${sdk}">${body}</Project>`;

describe("a .NET project file", () => {
  it("gives the settings the compiler needs", () => {
    const result = settings({
      "app/App.csproj": project(
        `<PropertyGroup><TargetFramework>net8.0</TargetFramework><ImplicitUsings>enable</ImplicitUsings>
         <Nullable>enable</Nullable><LangVersion>12</LangVersion><DefineConstants>$(DefineConstants);EXTRA</DefineConstants></PropertyGroup>
         <ItemGroup><Using Include="Xunit"/><Using Remove="System.IO"/><Using Include="System.Math" Static="true"/>
         <Using Include="System.Text.StringBuilder" Alias="Text"/></ItemGroup>`,
        "Microsoft.NET.Sdk.Web",
      ),
      "app/Program.cs": "",
      "app/obj/Old.cs": "",
      "other/Else.cs": "",
    });
    expect(result.sources).toEqual(["app/Program.cs"]);
    expect(result.usings).toEqual(
      expect.arrayContaining([
        "Xunit",
        "System.Linq",
        "Microsoft.AspNetCore.Builder",
        "static System.Math",
        "Text = System.Text.StringBuilder",
      ]),
    );
    expect(result.usings).not.toContain("System.IO");
    expect(result.frameworks).toEqual(["Microsoft.NETCore.App", "Microsoft.AspNetCore.App"]);
    expect(result).toMatchObject({ languageVersion: "12", nullable: true, unsafe: false });
    expect(result.defines).toEqual(
      expect.arrayContaining(["EXTRA", "NET8_0", "NET5_0_OR_GREATER", "NET8_0_OR_GREATER"]),
    );
    expect(result.defines).not.toContain("NET9_0_OR_GREATER");
    expect([...result.notSeen, ...result.notUnderstood]).toEqual([]);
  });

  it("takes settings from Directory.Build.props, and the project has the last word", () => {
    const shared = project(
      `<PropertyGroup><Nullable>enable</Nullable><AllowUnsafeBlocks>true</AllowUnsafeBlocks></PropertyGroup>`,
    );
    const above = `<Import Project="$([MSBuild]::GetPathOfFileAbove('Directory.Build.props', '$(MSBuildThisFileDirectory)../'))"/>`;
    const result = settings({
      "Directory.Build.props": shared,
      "app/Directory.Build.props": project(above),
      "app/App.csproj": project(`<PropertyGroup><Nullable>disable</Nullable></PropertyGroup>`),
    });
    expect(result).toMatchObject({ nullable: false, unsafe: true, notUnderstood: [] });
  });

  it("follows conditions on the target framework", () => {
    const files = {
      "app/App.csproj": project(
        `<PropertyGroup><TargetFrameworks>net8.0;net9.0</TargetFrameworks></PropertyGroup>
         <PropertyGroup Condition="'$(TargetFramework)' == 'net9.0'"><DefineConstants>NEW</DefineConstants></PropertyGroup>`,
      ),
    };
    expect(settings(files, undefined, "net9.0").defines).toContain("NEW");
    expect(settings(files, undefined, "net8.0").defines).not.toContain("NEW");
  });

  it("chooses files as the project does, with those of the projects it refers to", () => {
    const result = settings({
      "app/App.csproj": project(
        `<ItemGroup><Compile Remove="old/**"/><Compile Include="..\\shared\\*.cs"/>
         <ProjectReference Include="..\\lib\\Lib.csproj"/></ItemGroup>`,
      ),
      "app/A.cs": "",
      "app/old/deep/B.cs": "",
      "shared/C.cs": "",
      "shared/deep/D.cs": "",
      // Projects that refer to each other must not keep it busy for ever.
      "lib/Lib.csproj": project(
        `<ItemGroup><ProjectReference Include="../app/App.csproj"/></ItemGroup>`,
      ),
      "lib/E.cs": "",
    });
    expect(result.sources).toEqual(["app/A.cs", "lib/E.cs", "shared/C.cs"]);
  });

  it("says which code it does not see", () => {
    const result = settings({
      "app/App.csproj": project(`<ItemGroup><Compile Include="$(Unknown)/*.cs"/></ItemGroup>`),
      "app/Page.razor": "",
      "app/Index.razor": "",
      "app/Made.tt": "",
      "app/Made.cs": "",
    });
    expect(result.notSeen).toEqual([
      "app/App.csproj chooses source files in a way Flama does not work out",
      "2 .razor files in app were not read",
    ]);
  });

  it("says which settings it does not understand", () => {
    const result = settings({
      "app/App.csproj": project(
        `<Import Project="$(Somewhere)/x.props"/>
         <PropertyGroup Condition="Exists('x')"><Nullable>enable</Nullable></PropertyGroup>`,
      ),
    });
    expect(result.notUnderstood).toEqual([
      "app/App.csproj imports $(Somewhere)/x.props, which Flama did not read",
      "Nullable in app/App.csproj depends on something Flama does not work out",
    ]);
  });

  it("does not read a file outside of the repository", () => {
    const result = settings({
      "app/App.csproj": project(`<Import Project="../../../etc/passwd"/>`),
    });
    expect(result.notUnderstood.join()).toContain("could not be read");
  });

  it.each([
    ["an unknown SDK", project("", "Some.Sdk"), "net8.0", "Some.Sdk"],
    ["an old project file", "<Project/>", "net8.0", "names no SDK"],
    ["a broken file", "<Project", "net8.0", "could not be read"],
    [".NET Framework", project(""), "net48", "net48"],
    [".NET Standard", project(""), ".NETStandard,Version=v2.0", ".NETStandard"],
  ])("gives a reason for %s", (_, text, target, reason) => {
    const result = read({ "app/App.csproj": text }, undefined, target);
    expect(result.ok ? "" : result.reason).toContain(reason);
  });

  it("reads the names of target frameworks", () => {
    expect(dotnetTarget("net6")).toEqual({ version: 6, platform: "" });
    expect(dotnetTarget("net10.0-windows7.0")).toEqual({ version: 10, platform: "windows" });
    expect(dotnetTarget("netcoreapp3.1")).toEqual({ version: 3.1, platform: "" });
    for (const other of ["net48", "net472", "netcoreapp2.1", "netstandard2.1"]) {
      expect(dotnetTarget(other)).toBeUndefined();
    }
  });
});
