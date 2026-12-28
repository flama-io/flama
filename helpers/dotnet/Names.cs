using System.Collections.Immutable;
using System.Reflection.Metadata;

namespace Flama;

/// <summary>
/// Writes types and signatures as text, the same for the assembly that uses a member and for the one that
/// has it. Assemblies are left out, because a type may move to another one without breaking anybody.
/// </summary>
public sealed class Names : ISignatureTypeProvider<string, object?>
{
    private static readonly Names Text = new();

    public static string Of(MetadataReader reader, TypeReferenceHandle handle)
    {
        var type = reader.GetTypeReference(handle);
        return type.ResolutionScope.Kind == HandleKind.TypeReference
            ? $"{Of(reader, (TypeReferenceHandle)type.ResolutionScope)}+{reader.GetString(type.Name)}"
            : Full(reader, type.Namespace, type.Name);
    }

    public static string Of(MetadataReader reader, TypeDefinitionHandle handle)
    {
        var type = reader.GetTypeDefinition(handle);
        var home = type.GetDeclaringType();
        return home.IsNil ? Full(reader, type.Namespace, type.Name) : $"{Of(reader, home)}+{reader.GetString(type.Name)}";
    }

    public static string Of(MetadataReader reader, ExportedTypeHandle handle)
    {
        var type = reader.GetExportedType(handle);
        return type.Implementation.Kind == HandleKind.ExportedType
            ? $"{Of(reader, (ExportedTypeHandle)type.Implementation)}+{reader.GetString(type.Name)}"
            : Full(reader, type.Namespace, type.Name);
    }

    private static string Full(MetadataReader reader, StringHandle space, StringHandle name) =>
        space.IsNil ? reader.GetString(name) : $"{reader.GetString(space)}.{reader.GetString(name)}";

    /// <summary>The type `List&lt;T&gt;` in `List&lt;int&gt;`, or nothing for arrays and the like.</summary>
    public static TypeReferenceHandle Generic(MetadataReader reader, TypeSpecificationHandle handle)
    {
        var blob = reader.GetBlobReader(reader.GetTypeSpecification(handle).Signature);
        if (blob.ReadSignatureTypeCode() != SignatureTypeCode.GenericTypeInstance) return default;
        blob.ReadCompressedInteger(); // class or value type
        var type = blob.ReadTypeHandle();
        return type.Kind == HandleKind.TypeReference ? (TypeReferenceHandle)type : default;
    }

    public static string? Parent(MetadataReader reader, EntityHandle handle) => handle.Kind switch
    {
        HandleKind.TypeDefinition => Of(reader, (TypeDefinitionHandle)handle),
        HandleKind.TypeReference => Of(reader, (TypeReferenceHandle)handle),
        HandleKind.TypeSpecification => reader.GetTypeSpecification((TypeSpecificationHandle)handle).DecodeSignature(Text, null),
        _ => null,
    };

    public static string Signature(MetadataReader reader, MemberReference member) => member.GetKind() == MemberReferenceKind.Field
        ? $" : {member.DecodeFieldSignature(Text, null)}" : Method(member.DecodeMethodSignature(Text, null));

    public static string Signature(MetadataReader reader, FieldDefinition field) => $" : {field.DecodeSignature(Text, null)}";

    public static string Signature(MetadataReader reader, MethodDefinition method) => Method(method.DecodeSignature(Text, null));

    private static string Method(MethodSignature<string> one) =>
        $"{(one.GenericParameterCount > 0 ? $"`{one.GenericParameterCount}" : "")}({string.Join(", ", one.ParameterTypes.Take(one.RequiredParameterCount))}) : {(one.Header.IsInstance ? "" : "static ")}{one.ReturnType}";

    public string GetPrimitiveType(PrimitiveTypeCode code) => $"System.{code}";
    public string GetTypeFromDefinition(MetadataReader reader, TypeDefinitionHandle handle, byte kind) => Of(reader, handle);
    public string GetTypeFromReference(MetadataReader reader, TypeReferenceHandle handle, byte kind) => Of(reader, handle);
    public string GetTypeFromSpecification(MetadataReader reader, object? context, TypeSpecificationHandle handle, byte kind) =>
        reader.GetTypeSpecification(handle).DecodeSignature(this, context);
    public string GetSZArrayType(string element) => $"{element}[]";
    public string GetArrayType(string element, ArrayShape shape) => $"{element}[{new string(',', shape.Rank - 1)}]";
    public string GetByReferenceType(string element) => $"{element}&";
    public string GetPointerType(string element) => $"{element}*";
    public string GetPinnedType(string element) => element;
    public string GetGenericInstantiation(string type, ImmutableArray<string> arguments) => $"{type}<{string.Join(", ", arguments)}>";
    public string GetGenericMethodParameter(object? context, int index) => $"!!{index}";
    public string GetGenericTypeParameter(object? context, int index) => $"!{index}";
    public string GetFunctionPointerType(MethodSignature<string> signature) => $"method {Method(signature)}";
    // An `init` accessor is a setter with such a mark, and the runtime tells the two apart.
    public string GetModifiedType(string modifier, string type, bool required) => required ? $"{type} modreq({modifier})" : type;
}
