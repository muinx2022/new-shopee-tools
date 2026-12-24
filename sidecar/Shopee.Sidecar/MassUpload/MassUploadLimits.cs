namespace Shopee.Core.MassUpload;

public sealed record MassUploadLimits
{
    public static MassUploadLimits Default { get; } = new();

    public int MinNameLength { get; init; } = 10;
    public int MaxNameLength { get; init; } = 120;
    public int MinDescriptionLength { get; init; } = 100;
    public int MaxDescriptionLength { get; init; } = 3000;
    public int MaxTierNameLength { get; init; } = 14;
    public int MaxOptionLength { get; init; } = 20;
    public int MaxOptionsPerTier { get; init; } = 20;
    public int MaxCombinationsTwoTiers { get; init; } = 50;
    public decimal MaxPriceRatio { get; init; } = 5;
    public long MinPrice { get; init; } = 1_000;
    public long MaxPrice { get; init; } = 120_000_000;
    public int MaxImages { get; init; } = 9;
    public int MaxAttributeValues { get; init; } = 5;
    public int MaxDataRowsPerFile { get; init; } = 20_000;
    public long MaxFileBytes { get; init; } = 3_000_000;
}
