using System.Reflection;
using Microsoft.CodeAnalysis;

namespace Flama;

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

    private static string[] Framework(string packs, string name)
    {
        var pack = new DirectoryInfo(Path.Combine(packs, name + ".Ref"));
        var newest = !pack.Exists ? null : pack.GetDirectories()
            .Where(one => Version.TryParse(one.Name.Split('-')[0], out _))
            .MaxBy(one => Version.Parse(one.Name.Split('-')[0]));
        var folder = newest is null ? null : new DirectoryInfo(Path.Combine(newest.FullName, "ref")).GetDirectories().FirstOrDefault();
        return folder is null
            ? throw new CannotTell($"the .NET SDK on this machine has no reference assemblies for {name}")
            : Directory.GetFiles(folder.FullName, "*.dll");
    }
}
