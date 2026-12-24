namespace Shopee.Sidecar.Hub;

// DTOs for Harvest product ingestion & freshness checks matching Shopee.Core.Coordination.HarvestedProductDtos.
// HarvestedProductLimits is already defined in HubMassUploadDtos.cs.

public static class HarvestedKnownLimits
{
    public const int MaxItems = 500;
    public const int MaxAgeDays = 3650;
}

public sealed record HarvestedProductItem(
    long ItemId,
    long ShopId,
    string? Url,
    string? Name,
    long? CatId,
    long[]? CategoryIds,
    long? BrandId,
    long? PriceMin,
    long? PriceMax,
    long? PriceBeforeDiscount,
    int? TierCount,
    int? ModelCount,
    string[]? ImageUrls,
    string[]? VideoUrls,
    string? SizeChartUrl,
    string? RawJson,
    string? RawHash,
    string? AccountId,
    string? Sheet,
    int? RowNo,
    DateTimeOffset? HarvestedAt,
    string? SourceUrl = null);

public sealed record HarvestedProductBatchRequest(
    string? MachineId,
    DateTimeOffset? ClientNow,
    List<HarvestedProductItem>? Items);

public sealed record HarvestedProductResult(
    int Index,
    long ItemId,
    bool Ok,
    bool Applied,
    string? Reason);

public sealed record HarvestedProductBatchResponse(List<HarvestedProductResult> Results);

public sealed record HarvestedKnownRequest(List<long>? ItemIds, int? MaxAgeDays);

public sealed record HarvestedKnownItem(long ItemId, DateTimeOffset HarvestedAt);

public sealed record HarvestedKnownResponse(List<HarvestedKnownItem> Items);

public sealed record HarvestedProductStats(long Rows, long Products);
