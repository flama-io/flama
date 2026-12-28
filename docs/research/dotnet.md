# Research: .NET as an ecosystem

2026-12-28. Everything under "Measured" was run that day with the .NET 10 SDK (10.0.116) and
Microsoft.CodeAnalysis.CSharp 4.14.0, on packages downloaded from nuget.org and unpacked by hand.
Nothing was restored or built with the packages, and no package was loaded.

## Summary

.NET looks like a good fit for Flama. Compiled packages carry their full
API as metadata, with every overload, and that can be read without running anything. Microsoft's own
C# compiler can be used as a library, so it can say what an upgrade breaks in a project and which
overload each call goes to. It started the same day as Python, and both are experimental until they
have been measured on real pull requests.

## Measured

| Question                                       | Upgrade                                                         | Result                                                                                                                | Time  |
| ---------------------------------------------- | --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ----- |
| What no longer compiles in the project?        | MediatR 11.1.0 to 12.0.1                                        | Both known breaks, with line: a handler's return type (CS0738) and the argument of `AddMediatR` (CS1503)              | 0.5 s |
| Which calls compile but now do something else? | a library made for the test, with a new `Write(string)`         | The call moved from `Write(object)` to `Write(string)`. The compiler reports nothing for this                         | 0.5 s |
| Do packages still fit together?                | Microsoft.OpenApi under Swashbuckle.AspNetCore.SwaggerGen 6.5.0 | Of 161 references, none are gone with 1.2.3 and 1.6.22; 36 are gone with 2.0.0. That fails only when the program runs | 0.2 s |

These are first tries on chosen examples. They show that the methods work, not how often they help.

The helper in `helpers/dotnet/` was written from them on the same day and gives the same results. It
also finds a changed default value. For Microsoft.OpenApi 2.0.0 it counts all 161 references as gone:
the 36 are types, and the other 125 are members of those types.

## How to read it

- **Metadata:** `System.Reflection.Metadata` reads the types and members of an assembly, and those it
  takes from others, without loading it. Ordinary reflection (`Assembly.Load`) is not used.
- **Compiler:** a Roslyn compilation of the project's source files against the assemblies of the old
  and of the new version. Comparing the errors gives the breaks. Comparing the method that each call
  is bound to gives the silent changes.
- **A helper** in C# does both, as section 13 of the [Python report](python-second-language.md)
  describes. It is shipped as source and compiled once per run, in 0.6 s, with the compiler inside the
  installed SDK. So the npm package holds no binary, and the helper always fits the compiler it uses.
  It needs the SDK and not only the runtime.

## What runs code, and is not used

`dotnet restore` and `dotnet build` evaluate `.props` and `.targets` files that packages bring along,
and builds run the source generators and analyzers in them. So project files are read as XML and
packages are downloaded and unpacked by Flama. The price: a value that only MSBuild can work out, and
code that a generator writes, are `unknown`.

## What the helper does not see

- A package that implements an interface of the changed one, when the interface got a new member. The
  links between packages cover what a package calls, not what it has to provide.
- A member that is inherited through a generic base class is counted as not known.
- The framework's assemblies are those of the installed SDK, also when the project targets an older
  framework. Both versions are compiled against the same ones.

## What to watch out for

- **Lockfiles are optional.** `packages.lock.json` has to be switched on. Many repositories only have
  versions in `*.csproj` or `Directory.Packages.props`, and then the packages that came along with a
  changed one are not known.
- **Several frameworks.** A package has assemblies for each target framework, in `ref/` or `lib/`.
  Comparing the wrong ones gives a wrong answer.
- **Permissions.** Files in some packages, such as MediatR 11.1.0, unpack without read permission.
- **Signatures.** nuget.org signs packages. Whether `contentHash` in the lockfile covers the signature
  has to be found out before Flama says that a hash was checked.
- **Existing tools.** Microsoft's API comparison and package validation tools compare two versions of
  a library for its author. They do not know what a project uses, which is what Flama adds. They were
  not tried.

## Order of work

1. The changed packages, from the lockfile and from project files.
2. Download and unpack both versions.
3. The helper: compile, compare calls, check the links between packages.
4. Trust: unlisted, deprecated and vulnerable releases, and packages that add files which run during
   the build.
5. Real broken upgrades as regression tests, then a measurement on real pull requests. That decides
   whether building and testing .NET projects follows.
