namespace Shopee.Core.MassUpload;

public sealed record ListingTier(string Name, IReadOnlyList<string> Options, IReadOnlyList<string?> Images);

public sealed record ListingModel(long ModelId, IReadOnlyList<int> TierIndex, long Price, bool? HasStock = null);

public sealed record ListingAttribute(long Id, string Name, string Value, long ValId);

public sealed record ShopeeListing(
    long ItemId,
    long ShopId,
    string Title,
    string Description,
    long LeafCategoryId,
    long TopCategoryId,
    IReadOnlyList<long> CategoryIds,
    bool HasVariations,
    IReadOnlyList<ListingTier> Tiers,
    IReadOnlyList<ListingModel> Models,
    IReadOnlyList<string> Images,
    IReadOnlyList<ListingAttribute> Attributes,
    string? SizeChartImageId);
