using System.Globalization;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;

namespace Flama;

/// <param name="Before">Assemblies of the package before the upgrade.</param>
/// <param name="After">The same after it.</param>
/// <param name="With">Other assemblies that the package's API mentions.</param>
public sealed record SurfaceJob(string[] Before, string[] After, string[]? With, string[]? Frameworks);

public sealed record ApiChange(string Kind, string Name, string Before, string After);

/// <summary>Compares the API that two versions of a package offer to others.</summary>
public static class Surface
{
    private static readonly SymbolDisplayFormat Shown = new(
        SymbolDisplayGlobalNamespaceStyle.Omitted,
        SymbolDisplayTypeQualificationStyle.NameAndContainingTypesAndNamespaces,
        SymbolDisplayGenericsOptions.IncludeTypeParameters | SymbolDisplayGenericsOptions.IncludeTypeConstraints,
        SymbolDisplayMemberOptions.IncludeAccessibility | SymbolDisplayMemberOptions.IncludeContainingType
            | SymbolDisplayMemberOptions.IncludeModifiers | SymbolDisplayMemberOptions.IncludeParameters
            | SymbolDisplayMemberOptions.IncludeType | SymbolDisplayMemberOptions.IncludeRef
            | SymbolDisplayMemberOptions.IncludeConstantValue,
        SymbolDisplayDelegateStyle.NameAndSignature,
        SymbolDisplayExtensionMethodStyle.StaticMethod,
        SymbolDisplayParameterOptions.IncludeType | SymbolDisplayParameterOptions.IncludeName
            | SymbolDisplayParameterOptions.IncludeParamsRefOut | SymbolDisplayParameterOptions.IncludeDefaultValue,
        SymbolDisplayPropertyStyle.ShowReadWriteDescriptor,
        SymbolDisplayLocalOptions.None,
        SymbolDisplayKindOptions.IncludeTypeKeyword,
        SymbolDisplayMiscellaneousOptions.UseSpecialTypes);

    public static object Answer(string packs, SurfaceJob job)
    {
        if (job.Before.Length == 0 || job.After.Length == 0)
            throw new CannotTell("one of the two versions has no assembly to compare");
        var frameworks = job.Frameworks ?? ["Microsoft.NETCore.App"];
        var (before, after) = (Read(packs, frameworks, job.Before, job.With), Read(packs, frameworks, job.After, job.With));
        var changes = new List<ApiChange>();
        foreach (var (id, was) in before)
        {
            // A type that is gone says it for its members.
            if (!after.TryGetValue(id, out var becomes))
            {
                if (was.Home is null || after.ContainsKey(was.Home)) changes.Add(new ApiChange("removed", id, was.Text, ""));
            }
            else if (was.Text != becomes.Text) changes.Add(new ApiChange("changed", id, was.Text, becomes.Text));
        }
        // Whoever implements an interface or extends an abstract class has to write what was added to it.
        foreach (var (id, now) in after)
            if (now.Demanded && !before.ContainsKey(id) && now.Home is not null && before.ContainsKey(now.Home))
                changes.Add(new ApiChange("demanded", id, "", now.Text));
        return new
        {
            before = before.Count,
            after = after.Count,
            added = after.Keys.Count(id => !before.ContainsKey(id)),
            changes = changes.OrderBy(one => one.Name, StringComparer.Ordinal).ToArray(),
        };
    }

    private sealed record Entry(string Text, string? Home, bool Demanded);

    private static Dictionary<string, Entry> Read(string packs, string[] frameworks, string[] files, string[]? with)
    {
        var names = files.Select(References.Identity).Where(one => one is not null).Select(one => one!.Name).ToHashSet();
        if (names.Count == 0) throw new CannotTell("one of the two versions has no assembly to compare");
        var compilation = CSharpCompilation.Create("surface", [], References.Load(packs, frameworks, [.. files, .. with ?? []]));
        var found = new Dictionary<string, Entry>(StringComparer.Ordinal);
        foreach (var assembly in compilation.References.Select(compilation.GetAssemblyOrModuleSymbol).OfType<IAssemblySymbol>())
        {
            if (!names.Contains(assembly.Name)) continue;
            Walk(assembly.GlobalNamespace, null, found);
            // A type that moved to another assembly is still there for whoever uses this one.
            foreach (var type in assembly.GetForwardedTypes()) Add(type, null, found);
        }
        return found;
    }

    private static void Walk(INamespaceOrTypeSymbol parent, string? home, Dictionary<string, Entry> found)
    {
        foreach (var member in parent.GetMembers())
            if (member is INamespaceSymbol inner) Walk(inner, null, found);
            else Add(member, home, found);
    }

    private static void Add(ISymbol member, string? home, Dictionary<string, Entry> found)
    {
        if (!Visible(member) || member.GetDocumentationCommentId() is not { } id) return;
        // The methods behind a property or an event are part of it.
        if (member is IMethodSymbol { AssociatedSymbol: not null }) return;
        var demanded = member.IsAbstract && member is not INamedTypeSymbol && Extendable(member.ContainingType);
        found[id] = new Entry(Text(member), home, demanded);
        if (member is INamedTypeSymbol type) Walk(type, id, found);
    }

    /// <summary>Whether code outside of the package can name it.</summary>
    private static bool Visible(ISymbol member) => member.DeclaredAccessibility switch
    {
        Accessibility.Public => true,
        Accessibility.Protected or Accessibility.ProtectedOrInternal => Extendable(member.ContainingType),
        _ => false,
    };

    private static bool Extendable(INamedTypeSymbol? type) => type is not null && !type.IsSealed
        && (type.TypeKind == TypeKind.Interface || type.InstanceConstructors.Any(one =>
            one.DeclaredAccessibility is Accessibility.Public or Accessibility.Protected or Accessibility.ProtectedOrInternal));

    private static string Text(ISymbol member)
    {
        if (member is not INamedTypeSymbol type || type.TypeKind == TypeKind.Delegate) return member.ToDisplayString(Shown);
        var modifiers = type.IsStatic ? "static " : type.TypeKind != TypeKind.Class ? "" : type.IsAbstract ? "abstract " : type.IsSealed ? "sealed " : "";
        var parents = new[] { type.TypeKind == TypeKind.Class && type.BaseType?.SpecialType != SpecialType.System_Object ? type.BaseType : null }
            .Concat(type.Interfaces.Where(one => Visible(one)).OrderBy(one => one.ToDisplayString(), StringComparer.Ordinal))
            .Where(one => one is not null).Select(one => one!.ToDisplayString()).ToArray();
        return modifiers + type.ToDisplayString(Shown) + (parents.Length == 0 ? "" : " : " + string.Join(", ", parents));
    }

    public static string Value(object? value) => value switch
    {
        null => "null",
        string text => SymbolDisplay.FormatLiteral(text, true),
        bool flag => flag ? "true" : "false",
        _ => Convert.ToString(value, CultureInfo.InvariantCulture) ?? "",
    };
}
