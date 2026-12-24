using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Shopee.Sidecar.Hub;

public static class HarvestedProductLimits
{
    public const int MaxBatch = 50;
    public const int MaxKeyLength = 256;
    public const int MaxUrlLength = 2048;
    public const int MaxByItems = 50;
}

public sealed record HarvestedByItemsRequest(List<long>? ItemIds);

public sealed record HarvestedItemData(long ItemId, long ShopId, DateTimeOffset HarvestedAt, JsonElement Raw, bool HasVideo = false);

public sealed record HarvestedByItemsResponse(List<HarvestedItemData> Items);

public static class PublicMediaLimits
{
    public const int MaxBytes = 2 * 1024 * 1024;
}

public sealed record PublicMediaUploadResponse(string Path, string? Url, DateTimeOffset ExpiresAt);

public static class SourceImageLimits
{
    public const int MaxBytes = PublicMediaLimits.MaxBytes;
    public const int MaxIdsPerCall = 200;
    public const int MaxBatchGroups = 250;
    public const int MaxBatchTotalIds = 2000;
    public const int MaxShopKeyLength = 100;
    public const char VariantSeparator = '#';
    public const string DeleteAllConfirm = "XOA-HET-ANH-GOC";

    private static readonly Regex IdRule = new(
        @"^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$",
        RegexOptions.CultureInvariant | RegexOptions.Compiled);

    public static string VariantShopKey(string shopKey, string? sku)
    {
        var norm = (sku ?? "").Trim().ToUpperInvariant();
        if (norm.Length == 0) return shopKey;
        var candidate = $"{shopKey}{VariantSeparator}{norm}";
        if (candidate.Length <= MaxShopKeyLength) return candidate;
        var hash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(norm)))[..16].ToLowerInvariant();
        var maxPrefix = Math.Max(1, MaxShopKeyLength - 1 - hash.Length);
        var prefix = shopKey.Length <= maxPrefix ? shopKey : shopKey[..maxPrefix];
        return $"{prefix}{VariantSeparator}{hash}";
    }

    public static bool IsShopKeyOrVariant(string baseShopKey, string? candidate) =>
        !string.IsNullOrEmpty(candidate)
        && (string.Equals(candidate, baseShopKey, StringComparison.Ordinal)
            || (candidate.Length > baseShopKey.Length + 1
                && candidate[baseShopKey.Length] == VariantSeparator
                && candidate.StartsWith(baseShopKey, StringComparison.Ordinal)));

    public static bool IsValidId(string? id) => id is not null && IdRule.IsMatch(id);
}

public sealed record SourceImageIdsRequest(List<string>? Ids);

public sealed record SourceImageMissingResponse(List<string> Missing);

public sealed record SourceImagePutResponse(string Id, bool Existed, bool Replaced, long Size, string ContentType);

public sealed record SourceImageLinksRequest(string? ShopKey, List<string>? Ids);

public sealed record SourceImageLink(string Id, string Url);

public sealed record SourceImageLinksResponse(List<SourceImageLink> Items, List<string> Missing);

public sealed record SourceImageLinksBatchRequest(List<SourceImageLinksRequest>? Groups);

public sealed record SourceImageLinksBatchGroup(string ShopKey, List<SourceImageLink> Items, List<string> Missing);

public sealed record SourceImageLinksBatchResponse(List<SourceImageLinksBatchGroup> Groups);

public sealed record SourceImageStatsResponse(
    long DiskTotalBytes,
    long DiskFreeBytes,
    long SourceCount,
    long SourceBytes,
    long SourceMaxBytes,
    long MediaCount,
    long MediaBytes,
    long MediaMaxBytes);

public sealed record SourceImageDeleteAllRequest(string? Confirm);

public sealed record SourceImageDeleteAllResponse(long Deleted, long Remaining, long FreedBytes, string Warning);

public sealed record ProductBySkusRequest(List<string>? Skus);

public sealed record ProductSkuRow(string AccountId, string Sheet, int RowNo, string Sku, string ItemId, string Link);

public sealed record ProductBySkusResponse(List<ProductSkuRow> Items);

public sealed class FileManifestEntry
{
    public string Name { get; set; } = "";
    public int Version { get; set; }
    public string Hash { get; set; } = "";
    public long Size { get; set; }
    public DateTimeOffset Mtime { get; set; }
}
