using System.Collections.Immutable;
using System.Reflection;
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;

namespace Flama;

/// <param name="Users">Compiled assemblies of packages that use the changed one.</param>
/// <param name="Before">Assemblies of the changed package before the upgrade.</param>
/// <param name="After">The same after it.</param>
/// <param name="With">Other assemblies in which a base class may be found.</param>
public sealed record LinksJob(string[] Users, string[] Before, string[] After, string[]? With);

/// <summary>
/// Checks that compiled packages still fit together.
///
/// A compiled package names every type and member it takes from another one. When the new version does not
/// have one of them, the program compiles and then stops with a `MissingMethodException` or
/// `TypeLoadException` once it gets there.
/// </summary>
public static class Links
{
    public static object Answer(LinksJob job)
    {
        using var before = new Library(job.Before, job.With ?? []);
        using var after = new Library(job.After, job.With ?? []);
        var missing = new List<object>();
        int checkedLinks = 0, open = 0;
        foreach (var file in job.Users)
        {
            using var user = Module.Open(file);
            if (user is null) continue;
            foreach (var (type, member, signature) in Needs(user.Reader, before.Names))
            {
                // Only what the old version had can be broken by the upgrade.
                if (before.Has(type, member, signature) != true) continue;
                checkedLinks++;
                if (after.Has(type, member, signature) is not { } there) open++;
                else if (!there) missing.Add(new { user = user.Name, type, member = member is null ? null : $"{member}{signature}", typeGone = after.Has(type, null, null) == false });
            }
        }
        return new { @checked = checkedLinks, notKnown = open, missing = missing.Distinct().ToArray() };
    }

    /// <summary>The types and members that an assembly takes from the ones in `from`.</summary>
    private static IEnumerable<(string Type, string? Member, string? Signature)> Needs(MetadataReader reader, HashSet<string> from)
    {
        var found = new HashSet<(string, string?, string?)>();
        foreach (var handle in reader.TypeReferences)
            if (Home(reader, handle) is { } home && from.Contains(home)) found.Add((Names.Of(reader, handle), null, null));
        foreach (var handle in reader.MemberReferences)
        {
            var member = reader.GetMemberReference(handle);
            var parent = member.Parent.Kind switch
            {
                HandleKind.TypeReference => (TypeReferenceHandle)member.Parent,
                HandleKind.TypeSpecification => Names.Generic(reader, (TypeSpecificationHandle)member.Parent),
                _ => default,
            };
            if (parent.IsNil || Home(reader, parent) is not { } home || !from.Contains(home)) continue;
            found.Add((Names.Of(reader, parent), reader.GetString(member.Name), Names.Signature(reader, member)));
        }
        return found;
    }

    /// <summary>The assembly that a type is taken from.</summary>
    private static string? Home(MetadataReader reader, TypeReferenceHandle handle)
    {
        var scope = reader.GetTypeReference(handle).ResolutionScope;
        while (scope.Kind == HandleKind.TypeReference) scope = reader.GetTypeReference((TypeReferenceHandle)scope).ResolutionScope;
        return scope.Kind == HandleKind.AssemblyReference
            ? reader.GetString(reader.GetAssemblyReference((AssemblyReferenceHandle)scope).Name) : null;
    }
}

/// <summary>An assembly opened as data.</summary>
public sealed class Module : IDisposable
{
    private readonly PEReader file;
    public MetadataReader Reader { get; }
    public string Name => Reader.GetString(Reader.GetAssemblyDefinition().Name);

    private Module(PEReader file)
    {
        this.file = file;
        Reader = file.GetMetadataReader();
    }

    public static Module? Open(string path)
    {
        if (References.Identity(path) is null) return null;
        return new Module(new PEReader(ImmutableArray.Create(File.ReadAllBytes(path))));
    }

    public void Dispose() => file.Dispose();
}

/// <summary>The types and members that a set of assemblies has, by name.</summary>
public sealed class Library : IDisposable
{
    private sealed record Type(MetadataReader Reader, TypeDefinitionHandle Handle);

    private readonly List<Module> modules = [];
    private readonly Dictionary<string, Type> types = new(StringComparer.Ordinal);
    private readonly HashSet<string> forwarded = new(StringComparer.Ordinal);
    private readonly Dictionary<string, HashSet<string>> members = new(StringComparer.Ordinal);

    /// <summary>Names of the package's own assemblies.</summary>
    public HashSet<string> Names { get; } = new(StringComparer.OrdinalIgnoreCase);

    public Library(string[] own, string[] others)
    {
        foreach (var file in own) if (Add(file) is { } module) Names.Add(module.Name);
        foreach (var file in others) Add(file);
    }

    private Module? Add(string file)
    {
        if (Module.Open(file) is not { } module) return null;
        modules.Add(module);
        var reader = module.Reader;
        foreach (var handle in reader.TypeDefinitions)
            if (Public(reader, handle)) types.TryAdd(Flama.Names.Of(reader, handle), new Type(reader, handle));
        foreach (var handle in reader.ExportedTypes)
            if (reader.GetExportedType(handle).IsForwarder) forwarded.Add(Flama.Names.Of(reader, handle));
        return module;
    }

    /// <summary>Whether a type, or a member of it, is there. Null when it cannot be told from these assemblies.</summary>
    public bool? Has(string type, string? member, string? signature)
    {
        for (var name = type; ;)
        {
            if (!types.TryGetValue(name, out var found))
                // The type moved to, or extends a type of, an assembly that was not given.
                return name != type || forwarded.Contains(name) ? null : false;
            if (member is null || Members(name, found).Contains(member + signature)) return true;
            if (member == ".ctor") return false;
            var parent = found.Reader.GetTypeDefinition(found.Handle).BaseType;
            if (parent.IsNil || Flama.Names.Parent(found.Reader, parent) is not { } next || next == "System.Object") return false;
            // The signature of a member of a generic base class is written with that class's own parameters,
            // which differ from those of the class it is used through.
            if (parent.Kind == HandleKind.TypeSpecification) return null;
            name = next;
        }
    }

    private HashSet<string> Members(string name, Type type)
    {
        if (members.TryGetValue(name, out var known)) return known;
        var (reader, definition) = (type.Reader, type.Reader.GetTypeDefinition(type.Handle));
        var found = new HashSet<string>(StringComparer.Ordinal);
        foreach (var handle in definition.GetMethods())
        {
            var method = reader.GetMethodDefinition(handle);
            if ((method.Attributes & MethodAttributes.MemberAccessMask) is MethodAttributes.Public or MethodAttributes.Family or MethodAttributes.FamORAssem)
                found.Add(reader.GetString(method.Name) + Flama.Names.Signature(reader, method));
        }
        foreach (var handle in definition.GetFields())
        {
            var field = reader.GetFieldDefinition(handle);
            if ((field.Attributes & FieldAttributes.FieldAccessMask) is FieldAttributes.Public or FieldAttributes.Family or FieldAttributes.FamORAssem)
                found.Add(reader.GetString(field.Name) + Flama.Names.Signature(reader, field));
        }
        return members[name] = found;
    }

    private static bool Public(MetadataReader reader, TypeDefinitionHandle handle)
    {
        for (; ; )
        {
            var type = reader.GetTypeDefinition(handle);
            var access = type.Attributes & TypeAttributes.VisibilityMask;
            if (access == TypeAttributes.Public) return true;
            if (access is not (TypeAttributes.NestedPublic or TypeAttributes.NestedFamily or TypeAttributes.NestedFamORAssem)) return false;
            handle = type.GetDeclaringType();
        }
    }

    public void Dispose() => modules.ForEach(one => one.Dispose());
}
