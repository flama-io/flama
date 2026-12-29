using System.Reflection;
using Microsoft.CodeAnalysis;

namespace Flama;

/// <param name="Packages">Assemblies of a package.</param>
public sealed record UsedJob(string[] Packages, string[]? Frameworks);

/// <summary>The assemblies that code is compiled against.</summary>
public static class References
{
    /// <summary>
    /// The framework's reference assemblies and `packages`. An assembly that is in both, or twice in the
    /// packages, counts once, with its highest version. The .NET build does the same.
    /// </summary>
    public static MetadataReference[] Load(string packs, IEnumerable<string> frameworks, IEnumerable<string> packages)
    {
        var chosen = new Dictionary<string, (Version Version, string File)>(StringComparer.OrdinalIgnoreCase);
        foreach (var file in frameworks.SelectMany(name => Framework(packs, name)).Concat(packages))
        {
            if (Identity(file) is not { } identity) continue;
            var version = identity.Version ?? new Version(0, 0);
            if (!chosen.TryGetValue(identity.Name!, out var other) || version > other.Version)
                chosen[identity.Name!] = (version, file);
        }
        return [.. chosen.Values.Select(one => MetadataReference.CreateFromFile(one.File))];
    }

    /// <summary>The name and version of an assembly, or null for a file that is not one, such as a native library.</summary>
    public static AssemblyName? Identity(string file)
    {
        try
        {
            return AssemblyName.GetAssemblyName(file);
        }
        catch (BadImageFormatException)
        {
            return null;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            throw new CannotTell($"{Path.GetFileName(file)} could not be read");
        }
    }

    /// <summary>
    /// The files that a program really uses for `packages`: the framework's own copy when it has the same
    /// assembly in the same or a higher version, as .NET decides it.
    /// </summary>
    public static object Used(string packs, UsedJob job)
    {
        var frameworks = job.Frameworks ?? ["Microsoft.NETCore.App"];
        var own = new Dictionary<string, (Version Version, string File)>(StringComparer.OrdinalIgnoreCase);
        foreach (var file in frameworks.SelectMany(name => Framework(packs, name)))
            if (Identity(file) is { } identity) own[identity.Name!] = (identity.Version ?? new Version(0, 0), file);
        var used = new List<string>();
        var shared = new SortedSet<string>(StringComparer.Ordinal);
        foreach (var file in job.Packages)
        {
            if (Identity(file) is not { } identity || !own.TryGetValue(identity.Name!, out var other))
            {
                used.Add(file);
                continue;
            }
            shared.Add(identity.Name!);
            used.Add(other.Version >= (identity.Version ?? new Version(0, 0)) ? other.File : file);
        }
        return new { files = used, shared, version = Path.IsPathRooted(frameworks[0]) ? "" : Newest(packs, frameworks[0])!.Name };
    }

    private static DirectoryInfo? Newest(string packs, string name)
    {
        var pack = new DirectoryInfo(Path.Combine(packs, name + ".Ref"));
        return !pack.Exists ? null : pack.GetDirectories()
            .Where(one => Version.TryParse(one.Name.Split('-')[0], out _))
            .MaxBy(one => Version.Parse(one.Name.Split('-')[0]));
    }

    /// <summary>The assemblies of a framework: a name such as `Microsoft.NETCore.App`, or a folder that has them.</summary>
    private static string[] Framework(string packs, string name)
    {
        if (Path.IsPathRooted(name)) return Directory.GetFiles(name, "*.dll");
        var newest = Newest(packs, name);
        var folder = newest is null ? null : new DirectoryInfo(Path.Combine(newest.FullName, "ref")).GetDirectories().FirstOrDefault();
        return folder is null
            ? throw new CannotTell($"the .NET SDK on this machine has no reference assemblies for {name}")
            : Directory.GetFiles(folder.FullName, "*.dll");
    }
}
