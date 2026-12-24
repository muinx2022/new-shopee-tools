using System.Globalization;

namespace Shopee.Core.MassUpload;

public readonly record struct MassUploadCell(string Text, bool IsNumber)
{
    public static MassUploadCell Of(string text) => new(text, false);
    public static MassUploadCell Of(long number) => new(number.ToString(CultureInfo.InvariantCulture), true);
    public override string ToString() => Text;
}

public sealed record MissingAttributeValue(long AttrId, string AttrName, string Value);

public abstract record MassUploadMapResult(long ItemId);

public sealed record MassUploadSkip(long ItemId, string Reason) : MassUploadMapResult(ItemId);

public sealed record MassUploadProduct(
    long ItemId,
    long TopCategoryId,
    long LeafCategoryId,
    IReadOnlyList<IReadOnlyDictionary<string, MassUploadCell>> Rows,
    IReadOnlyList<string> Warnings,
    IReadOnlyList<string> NeedsFixReasons,
    IReadOnlyList<MissingAttributeValue> MissingAttributeValues,
    IReadOnlyList<string>? Notes = null,
    string? ParentSku = null) : MassUploadMapResult(ItemId)
{
    public bool NeedsFix => NeedsFixReasons.Count > 0;
}
