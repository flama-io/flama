using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Text;

namespace Flama;

/// <param name="Sources">The project's C# files.</param>
/// <param name="Before">Every package assembly the project is compiled against, before the upgrade.</param>
/// <param name="After">The same after it.</param>
/// <param name="Changed">Names of the assemblies whose package changed.</param>
/// <param name="Usings">Namespaces that the project imports for every file.</param>
public sealed record CompareJob(
    string[] Sources, string[] Before, string[] After, string[] Changed,
    string[]? Usings, string[]? Defines, string[]? Frameworks, string? LanguageVersion,
    bool Nullable, bool Unsafe);

public sealed record Place(string File, int Line);

public sealed record Finding(string File, int Line, string Code, string Message);

/// <param name="Kind">
/// `overload` when the call goes to another method although the old one is still there, `replaced` when the
/// old one is gone, as after adding an optional parameter, and `default` when a value that the call leaves
/// out changed.
/// </param>
public sealed record Rebound(string File, int Line, string Kind, string Before, string After);

/// <summary>
/// Compiles a project's source against the packages before and after an upgrade.
///
/// Errors that only the new version gives are breaks. A call that compiles with both and means something
/// else is reported apart, since the compiler says nothing about it.
/// </summary>
public static class Compare
{
    /// <summary>`[Obsolete]` without and with a message.</summary>
    private static readonly HashSet<string> Obsolete = ["CS0612", "CS0618"];

    public static object Answer(string packs, CompareJob job)
    {
        if (job.Sources.Length == 0) throw new CannotTell("the project has no C# files to compile");
        var trees = Parse(job);
        var frameworks = job.Frameworks ?? ["Microsoft.NETCore.App"];
        var before = Compile(trees, References.Load(packs, frameworks, job.Before), job);
        var after = Compile(trees, References.Load(packs, frameworks, job.After), job);
        var old = Problems(before);
        var changed = job.Changed.ToHashSet(StringComparer.OrdinalIgnoreCase);

        var known = old.Select(Key).ToHashSet();
        var fresh = Problems(after).Where(one => !known.Contains(Key(one))).ToArray();
        // Where the old version already gave an error, the compiler did not understand the code. What the
        // upgrade does there is not known, and must not be taken for "nothing".
        var blind = old.Where(one => one.Severity == DiagnosticSeverity.Error && !Harmless(one, before, changed)).ToArray();
        var (uses, rebound) = Calls(trees, before, after, changed);
        return new
        {
            files = job.Sources.Length,
            uses,
            breaks = fresh.Where(one => one.Severity == DiagnosticSeverity.Error).Select(Describe).Distinct().ToArray(),
            obsolete = fresh.Where(one => Obsolete.Contains(one.Id)).Select(Describe).Distinct().ToArray(),
            rebound,
            notUnderstood = blind.Select(Describe).Distinct().ToArray(),
        };
    }

    private static SyntaxTree[] Parse(CompareJob job)
    {
        var version = LanguageVersion.Default;
        if (job.LanguageVersion is { } asked && !LanguageVersionFacts.TryParse(asked, out version))
            throw new CannotTell($"the C# compiler on this machine does not know language version {asked}");
        var options = new CSharpParseOptions(version, DocumentationMode.None, SourceCodeKind.Regular, job.Defines ?? []);
        var trees = job.Sources
            .Select(file => CSharpSyntaxTree.ParseText(SourceText.From(File.ReadAllText(file)), options, file)).ToList();
        if (job.Usings is { Length: > 0 } usings)
            trees.Add(CSharpSyntaxTree.ParseText(string.Concat(usings.Select(name => $"global using {name};\n")), options, ""));
        return [.. trees];
    }

    private static CSharpCompilation Compile(SyntaxTree[] trees, MetadataReference[] references, CompareJob job)
    {
        // Code outside of any type is only allowed in a program.
        var program = trees.Any(tree => ((CompilationUnitSyntax)tree.GetRoot()).Members.Any(SyntaxKind.GlobalStatement));
        return CSharpCompilation.Create("project", trees, references, new CSharpCompilationOptions(
            program ? OutputKind.ConsoleApplication : OutputKind.DynamicallyLinkedLibrary,
            allowUnsafe: job.Unsafe,
            nullableContextOptions: job.Nullable ? NullableContextOptions.Enable : NullableContextOptions.Disable));
    }

    /// <summary>
    /// Errors, and uses of what is marked obsolete. An error in the generated file with the `using` lines
    /// counts too: it means that a namespace is gone.
    /// </summary>
    private static Diagnostic[] Problems(CSharpCompilation compilation) =>
        [.. compilation.GetDiagnostics().Where(one => one.Severity == DiagnosticSeverity.Error || Obsolete.Contains(one.Id))];

    /// <summary>Attributes of .NET itself for which a source generator writes the body of a method.</summary>
    private static readonly HashSet<string> Generators =
        ["System.Text.RegularExpressions.GeneratedRegexAttribute", "System.Runtime.InteropServices.LibraryImportAttribute"];

    /// <summary>
    /// Whether an error hides nothing. A method without a body is one, when a generator of .NET writes it: what
    /// it writes uses .NET alone, so the upgrade of a package does not change it.
    /// </summary>
    private static bool Harmless(Diagnostic one, CSharpCompilation compilation, HashSet<string> changed)
    {
        if (one.Location.SourceTree is not { } tree) return false;
        var place = tree.GetRoot().FindNode(one.Location.SourceSpan);
        // Projects that refer to each other are read as one, so each brings its own `AssemblyTitle`.
        if (one.Id == "CS0579") return place.FirstAncestorOrSelf<AttributeListSyntax>()?.Target?.Identifier.ValueText == "assembly";
        if (one.Id != "CS8795") return false;
        var node = place.FirstAncestorOrSelf<MemberDeclarationSyntax>();
        return node is not null && compilation.GetSemanticModel(tree).GetDeclaredSymbol(node) is { } method
            && method.GetAttributes().Any(mark => mark.AttributeClass is { } type && !From(type, changed) && Generators.Contains(type.ToDisplayString()));
    }

    private static (string, int, int, string) Key(Diagnostic one) =>
        (one.Location.SourceTree?.FilePath ?? "", one.Location.SourceSpan.Start, one.Location.SourceSpan.Length, one.Id);

    private static Finding Describe(Diagnostic one)
    {
        var place = At(one.Location);
        return new Finding(place.File, place.Line, one.Id, one.GetMessage());
    }

    private static Place At(Location location) => location.SourceTree is null
        ? new Place("", 0)
        : new Place(location.SourceTree.FilePath, location.GetLineSpan().StartLinePosition.Line + 1);

    /// <summary>Where the project uses a changed package, and which of its calls mean something else afterwards.</summary>
    private static (object[] Uses, Rebound[] Rebound) Calls(
        SyntaxTree[] trees, CSharpCompilation before, CSharpCompilation after, HashSet<string> changed)
    {
        var uses = new Dictionary<string, (int Count, Place First)>(StringComparer.Ordinal);
        var rebound = new List<Rebound>();
        foreach (var tree in trees)
        {
            var (old, now) = (before.GetSemanticModel(tree), after.GetSemanticModel(tree));
            foreach (var node in tree.GetRoot().DescendantNodes())
            {
                if (node is SimpleNameSyntax && old.GetSymbolInfo(node).Symbol is { } used && used is not INamespaceSymbol
                    && From(used, changed))
                {
                    var name = Name(used);
                    uses[name] = uses.TryGetValue(name, out var seen) ? (seen.Count + 1, seen.First) : (1, At(node.GetLocation()));
                }
                if (!IsCall(node)) continue;
                if (Called(old, node) is not { } was || Called(now, node) is not { } becomes) continue;
                // A call moves to or from the changed package also when an extension method hides another.
                if (!From(was, changed) && !From(becomes, changed)) continue;
                var place = At(node.GetLocation());
                var (left, right) = (Signature(was), Signature(becomes));
                if (left != right)
                    rebound.Add(new Rebound(place.File, place.Line, StillThere(was, after) ? "overload" : "replaced", left, right));
                else
                    foreach (var (a, b) in Defaults(old, now, node))
                        rebound.Add(new Rebound(place.File, place.Line, "default", $"{left}: {a}", $"{right}: {b}"));
            }
        }
        return ([.. uses.OrderBy(one => one.Key, StringComparer.Ordinal)
            .Select(one => (object)new { name = one.Key, count = one.Value.Count, first = one.Value.First })], [.. rebound]);
    }

    private static bool From(ISymbol symbol, HashSet<string> assemblies) =>
        symbol.ContainingAssembly is { } home && assemblies.Contains(home.Name);

    private static bool IsCall(SyntaxNode node) => node is InvocationExpressionSyntax
        or BaseObjectCreationExpressionSyntax or ConstructorInitializerSyntax or PrimaryConstructorBaseTypeSyntax
        or ElementAccessExpressionSyntax or BinaryExpressionSyntax or AttributeSyntax or CastExpressionSyntax;

    /// <summary>The method as it was declared: which types a generic one is used with follows from the arguments.</summary>
    private static ISymbol? Called(SemanticModel model, SyntaxNode node) =>
        model.GetSymbolInfo(node).Symbol is { } symbol and (IMethodSymbol or IPropertySymbol) && symbol.ContainingAssembly is not null
            ? ((symbol as IMethodSymbol)?.ReducedFrom ?? symbol).OriginalDefinition
            : null;

    private static bool StillThere(ISymbol symbol, Compilation compilation) =>
        symbol.GetDocumentationCommentId() is { } id && DocumentationCommentId.GetFirstSymbolForDeclarationId(id, compilation) is not null;

    private static readonly SymbolDisplayFormat Full = new(
        SymbolDisplayGlobalNamespaceStyle.Omitted,
        SymbolDisplayTypeQualificationStyle.NameAndContainingTypesAndNamespaces,
        SymbolDisplayGenericsOptions.IncludeTypeParameters,
        SymbolDisplayMemberOptions.IncludeContainingType | SymbolDisplayMemberOptions.IncludeParameters,
        parameterOptions: SymbolDisplayParameterOptions.IncludeType | SymbolDisplayParameterOptions.IncludeParamsRefOut,
        miscellaneousOptions: SymbolDisplayMiscellaneousOptions.UseSpecialTypes);

    private static string Signature(ISymbol symbol) => symbol.ToDisplayString(Full);

    private static string Name(ISymbol symbol)
    {
        var declared = symbol.OriginalDefinition;
        return declared is INamedTypeSymbol ? declared.ToDisplayString(Full) : $"{declared.ContainingType?.ToDisplayString(Full)}.{declared.Name}";
    }

    /// <summary>
    /// Values the compiler fills in for arguments that a call leaves out. They end up in the project's own
    /// code, so a changed one takes effect with the upgrade.
    /// </summary>
    private static IEnumerable<(string Before, string After)> Defaults(SemanticModel old, SemanticModel now, SyntaxNode node)
    {
        var (left, right) = (LeftOut(old, node), LeftOut(now, node));
        foreach (var (name, was) in left)
            if (right.TryGetValue(name, out var becomes) && was != becomes)
                yield return ($"{name} = {was}", $"{name} = {becomes}");
    }

    private static Dictionary<string, string> LeftOut(SemanticModel model, SyntaxNode node)
    {
        var arguments = model.GetOperation(node) switch
        {
            Microsoft.CodeAnalysis.Operations.IInvocationOperation call => call.Arguments,
            Microsoft.CodeAnalysis.Operations.IObjectCreationOperation create => create.Arguments,
            _ => [],
        };
        return arguments
            .Where(one => one.ArgumentKind == Microsoft.CodeAnalysis.Operations.ArgumentKind.DefaultValue && one.Parameter is { HasExplicitDefaultValue: true })
            .ToDictionary(one => one.Parameter!.Name, one => Surface.Value(one.Parameter!.ExplicitDefaultValue));
    }
}
