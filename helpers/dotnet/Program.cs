// Answers Flama's questions about C# code and .NET packages.
//
//     dotnet exec FlamaHelper.dll COMPILER REFERENCES JOB ANSWER
//
// COMPILER is the folder with the C# compiler of the installed SDK, REFERENCES the
// folder `packs` of the SDK. JOB is a JSON file with a "question" and what it needs.
// ANSWER gets either {"ok": true, "facts": ...} or {"ok": false, "reason": "..."}.
//
// The helper reads code and never runs it: packages are opened as data, no project
// file is evaluated, and no analyzer or source generator is started.

using System.Globalization;
using System.Reflection;
using System.Runtime.Loader;
using System.Text.Json;

namespace Flama;

/// <summary>A question that cannot be answered, with a reason that a reader of the report understands.</summary>
public sealed class CannotTell(string reason) : Exception(reason);

public static class Program
{
    public static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    public static int Main(string[] args)
    {
        // The compiler's messages are quoted in reports, so they are always in English.
        CultureInfo.DefaultThreadCurrentUICulture = CultureInfo.CurrentUICulture = CultureInfo.InvariantCulture;
        CultureInfo.DefaultThreadCurrentCulture = CultureInfo.CurrentCulture = CultureInfo.InvariantCulture;
        var compiler = args[0];
        AssemblyLoadContext.Default.Resolving += (context, name) =>
        {
            var file = Path.Combine(compiler, name.Name + ".dll");
            return File.Exists(file) ? context.LoadFromAssemblyPath(file) : null;
        };
        File.WriteAllText(args[3], JsonSerializer.Serialize(Answer(args[1], File.ReadAllText(args[2])), Json));
        return 0;
    }

    private static object Answer(string packs, string text)
    {
        try
        {
            using var job = JsonDocument.Parse(text);
            var question = job.RootElement.GetProperty("question").GetString();
            object facts = question switch
            {
                "about" => new { dotnet = Environment.Version.ToString() },
                "compare" => Compare.Answer(packs, Read<CompareJob>(job)),
                "surface" => Surface.Answer(packs, Read<SurfaceJob>(job)),
                "used" => References.Used(packs, Read<UsedJob>(job)),
                "links" => Links.Answer(Read<LinksJob>(job)),
                _ => throw new CannotTell($"the .NET helper does not know the question '{question}'"),
            };
            return new { ok = true, facts };
        }
        catch (CannotTell error)
        {
            return new { ok = false, reason = error.Message };
        }
    }

    private static T Read<T>(JsonDocument job) =>
        job.RootElement.Deserialize<T>(Json) ?? throw new CannotTell("the .NET helper got an empty job");
}
