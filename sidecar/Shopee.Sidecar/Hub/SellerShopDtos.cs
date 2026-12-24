using System.Text.Json;
using System.Text.Json.Serialization;

namespace Shopee.Sidecar.Hub;

/// <summary>
/// Limits matching <c>Shopee.Core.Coordination.SellerShopLimits</c>.
/// </summary>
public static class SellerShopLimits
{
    public const int MaxItemsPerPart = 10_000;
    public const int MaxParts = 50;
    public const int MaxSkusPerCall = 2_000;
    public const int MaxProductsPage = 2_000;
    public const int MaxSalesWindowDays = 3650;
    public const int MaxDeleteItems = 1_000;
    public const int MinDeleteDays = 30;
    public const int DeleteRequestTtlHours = 24;
    public const int DeleteClaimMinutes = 30;
    public const int MaxDeleteClaimMinutes = 120;
    public const int OrdersShopActiveHours = 30;
}

/// <summary>
/// Product statuses matching <c>Shopee.Core.Coordination.SellerShopStatuses</c>.
/// </summary>
public static class SellerShopStatuses
{
    public const string Live = "live";
    public const string Draft = "draft";
    public const string Violation = "violation";
    public const string Reviewing = "reviewing";
}

/// <summary>
/// Violation sub-types matching <c>Shopee.Core.Coordination.SellerShopViolationTypes</c>.
/// </summary>
public static class SellerShopViolationTypes
{
    public const string Banned = "banned";
    public const string Deboosted = "deboosted";
    public const string Deleted = "deleted";

    public static string Ten(string? type) => type switch
    {
        Banned => "Tạm khoá",
        Deboosted => "Hạn chế hiển thị",
        Deleted => "Đã xoá bởi Shopee",
        null => "",
        _ => type,
    };
}

/// <summary>
/// Splits stored violation reason ("short\ndetail") matching <c>Shopee.Core.Coordination.SellerShopViolation</c>.
/// </summary>
public static class SellerShopViolation
{
    public const string DetailSeparator = "\n";

    public static (string Short, string? Detail) Split(string? stored)
    {
        if (string.IsNullOrWhiteSpace(stored))
        {
            return (string.Empty, null);
        }

        var i = stored.IndexOf(DetailSeparator, StringComparison.Ordinal);
        if (i < 0)
        {
            return (stored.Trim(), null);
        }

        var detail = stored[(i + DetailSeparator.Length)..].Trim();
        return (stored[..i].Trim(), detail.Length == 0 ? null : detail);
    }
}

/// <summary>
/// Single Seller Centre product item matching <c>Shopee.Core.Coordination.SellerShopProductItem</c>.
/// </summary>
public sealed record SellerShopProductItem(
    long ItemId,
    string? Name,
    string? ParentSku,
    string? Status,
    long? PriceMin,
    long? PriceMax,
    long? Stock,
    string? CoverImage,
    JsonElement? Variations,
    DateTimeOffset? CreatedAt = null,
    DateTimeOffset? ModifiedAt = null,
    string? ViolationType = null,
    string? ViolationKind = null,
    string? ViolationReason = null,
    DateTimeOffset? ViolationDeadline = null);

/// <summary>
/// Part payload for <c>POST /api/seller-shops/{shopId}/sync</c> matching <c>Shopee.Core.Coordination.SellerShopSyncRequest</c>.
/// </summary>
public sealed record SellerShopSyncRequest(
    string? SyncId,
    int Part,
    bool Final,
    string? ShopName,
    long? ShopUserId,
    List<string>? CompleteStatuses,
    List<SellerShopProductItem?>? Items,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? ObservedAgeMs = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? KeepDeboostedFlags = null);

/// <summary>
/// Response payload for <c>POST /api/seller-shops/{shopId}/sync</c> matching <c>Shopee.Core.Coordination.SellerShopSyncResponse</c>.
/// </summary>
public sealed record SellerShopSyncResponse(
    string SyncId,
    int Part,
    int Upserted,
    bool Finalized,
    int Gone,
    Dictionary<string, long>? Counts,
    int? Skipped = null);

/// <summary>
/// Shop summary entry returned by <c>GET /api/seller-shops</c>.
/// </summary>
public sealed record SellerShopInfo(
    long ShopId,
    string? Name = null,
    long? ShopUserId = null,
    DateTimeOffset? LastSyncAt = null,
    List<string>? LastCompleteStatuses = null,
    Dictionary<string, long>? Counts = null,
    long GoneCount = 0,
    long DuplicateSkuCount = 0,
    long? OrdersShopId = null);

/// <summary>
/// Response payload for <c>GET /api/seller-shops</c>.
/// </summary>
public sealed record SellerShopListResponse(List<SellerShopInfo>? Shops);

/// <summary>
/// Stored product returned by <c>GET /api/seller-shops/{shopId}/products</c>.
/// </summary>
public sealed record SellerShopProduct(
    long ItemId,
    string? Name,
    string? ParentSku,
    string Status,
    long? PriceMin,
    long? PriceMax,
    long? Stock,
    string? CoverImage,
    JsonElement? Variations,
    DateTimeOffset SyncedAt,
    DateTimeOffset? GoneAt,
    DateTimeOffset? CreatedAt = null,
    DateTimeOffset? ModifiedAt = null,
    DateTimeOffset? FirstSeenAt = null,
    string? ViolationType = null,
    string? ViolationKind = null,
    string? ViolationReason = null,
    DateTimeOffset? ViolationDeadline = null);

/// <summary>
/// Paginated product page returned by <c>GET /api/seller-shops/{shopId}/products</c>.
/// </summary>
public sealed record SellerShopProductsPage(List<SellerShopProduct> Items, long? NextAfterItemId);

public sealed record SellerShopBySkuRequest(List<string>? Skus);

public sealed record SellerShopBySkuResponse(bool Synced, DateTimeOffset? LastSyncAt, List<SellerShopProduct> Items);

/// <summary>
/// Body for <c>PUT /api/seller-shops/{shopId}/orders-shop</c>.
/// </summary>
public sealed record SellerShopOrdersShopRequest(long? OrdersShopId);

/// <summary>
/// Response for <c>PUT /api/seller-shops/{shopId}/orders-shop</c>.
/// </summary>
public sealed record SellerShopOrdersShopResponse(long ShopId, long? OrdersShopId);

/// <summary>
/// Orders-app shop entry returned by <c>GET /api/seller-shops/orders-shops</c>.
/// </summary>
public sealed record SellerShopOrdersShop(
    long Id,
    string Name,
    string? Username,
    int? ProductCount = null,
    int? ProductLimit = null,
    DateTimeOffset? ProductCountAt = null,
    DateTimeOffset? LastVisitAt = null);

/// <summary>
/// Response payload for <c>GET /api/seller-shops/orders-shops</c>.
/// </summary>
public sealed record SellerShopOrdersShopListResponse(List<SellerShopOrdersShop> Shops);

/// <summary>
/// Per-product sales statistics returned inside <see cref="SellerShopSalesResponse"/>.
/// </summary>
public sealed record SellerShopSaleItem(
    long ItemId,
    DateTimeOffset? LastSoldAt,
    int OrderCount,
    bool NoSku = false,
    bool NameSkuMismatch = false);

/// <summary>
/// Longest gap between consecutive non-cancelled order timestamps in window.
/// </summary>
public sealed record SellerShopOrderGap(DateTimeOffset From, DateTimeOffset To);

/// <summary>
/// Ratio of non-cancelled orders matching seller-shop SKUs inside the evaluation window.
/// </summary>
public sealed record SellerShopOrderMatch(int OrdersConsidered, int OrdersWithSku, int OrdersMatched);

/// <summary>
/// Minimal seller-shop reference used in <see cref="SellerShopSalesResponse.OtherLinkedShops"/>.
/// </summary>
public sealed record SellerShopRef(long ShopId, string? Name);

/// <summary>
/// Response payload for <c>GET /api/seller-shops/{shopId}/sales</c>.
/// </summary>
public sealed record SellerShopSalesResponse(
    long OrdersShopId,
    DateTimeOffset? OrdersFrom,
    List<SellerShopSaleItem> Items,
    DateTimeOffset? OrdersTo = null,
    DateTimeOffset? LastPushAt = null,
    SellerShopOrderGap? LongestGap = null,
    SellerShopOrderMatch? Match = null,
    int? WindowDays = null,
    string? OrdersShopUsername = null,
    List<SellerShopRef>? OtherLinkedShops = null);

public static class SellerShopDeleteStatuses
{
    public const string Pending = "pending";
    public const string Done = "done";
    public const string Cancelled = "cancelled";
    public const string Unconfirmed = "unconfirmed";
}

public static class SellerShopDeleteWarningKinds
{
    public const string Coverage = "coverage";
    public const string StalePush = "stale-push";
    public const string OrderGap = "order-gap";
    public const string StaleOrders = "stale-orders";
    public const string NoOrdersInWindow = "no-orders-in-window";
    public const string LowMatch = "low-match";
    public const string SharedOrdersShop = "shared-orders-shop";
}

public sealed record SellerShopDeleteWarning(string Kind, string Text);

public static class SellerShopDeleteReasons
{
    public const string NotFound = "not-found";
    public const string Gone = "gone";
    public const string NotLive = "not-live";
    public const string NoSku = "no-sku";
    public const string SkuMismatch = "sku-mismatch";
    public const string SoldUnknownTime = "sold-unknown-time";
    public const string SoldRecently = "sold-recently";
    public const string TooNew = "too-new";
}

public static class SellerShopDeleteModes
{
    public const string Unsold = "unsold";
    public const string Manual = "manual";
}

public sealed record SellerShopDeleteCreateRequest(
    IReadOnlyList<long> ItemIds,
    int Days,
    string? Mode = null,
    int? ConfirmedCount = null,
    bool MergeWithPending = false,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? AutoDelete = null);

public static class SellerShopDeleteMerge
{
    public static List<long> Gop(IEnumerable<long> moi, IEnumerable<long> conLai) =>
        moi.Concat(conLai).Distinct().ToList();
}

public sealed record SellerShopDeleteRequestInfo(
    long RequestId,
    long ShopId,
    string Status,
    DateTimeOffset CreatedAt,
    int Days,
    int RequestedCount,
    int ExcludedCount,
    DateTimeOffset? FinishedAt,
    int? DeletedCount,
    int? NotDeletedCount,
    bool? Stopped,
    string? Message,
    int? AttemptedCount = null,
    string Mode = SellerShopDeleteModes.Unsold,
    int? ConfirmedCount = null,
    string? ClaimedBy = null,
    DateTimeOffset? ClaimUntil = null,
    int? DoneCount = null,
    int? RemainingCount = null,
    DateTimeOffset? ProgressAt = null,
    bool AutoDelete = false);

public sealed record SellerShopPendingDeleteListResponse(List<SellerShopDeleteRequestInfo> Requests);

public static class SellerShopDeleteConfirm
{
    public static bool GoDung(int? confirmedCount, int soSp) => confirmedCount is { } n && n > 0 && n == soSp;

    public static bool DuocXoaTuDong(int? confirmedCount, int soSpConDuDieuKien) =>
        confirmedCount is { } n && n > 0 && soSpConDuDieuKien > 0 && soSpConDuDieuKien <= n;

    public static bool BiBenKhacGiu(string? claimedBy, DateTimeOffset? claimUntil, string? executor, DateTimeOffset now) =>
        !string.IsNullOrEmpty(claimedBy) && claimUntil is { } u && u > now && !string.Equals(claimedBy, executor, StringComparison.Ordinal);
}

public static class SellerShopDeleteErrors
{
    public const string Claimed = "delete-request-claimed";
}

public sealed record SellerShopDeleteClaimRequest(string? Executor, int? LeaseMinutes = null);

public sealed record SellerShopDeleteClaimResponse(string Executor, DateTimeOffset ClaimUntil);

public sealed record SellerShopDeleteItem(long ItemId, string? Sku, string? Name);

public sealed record SellerShopDeleteExcluded(long ItemId, string Reason);

public sealed record SellerShopDeletePending(
    long RequestId,
    long ShopId,
    DateTimeOffset CreatedAt,
    int Days,
    IReadOnlyList<SellerShopDeleteItem> Items,
    IReadOnlyList<SellerShopDeleteExcluded> Excluded,
    string Mode = SellerShopDeleteModes.Unsold,
    int? ConfirmedCount = null,
    bool AutoDelete = false);

public sealed record SellerShopDeleteResultRequest(
    IReadOnlyList<long> DeletedItemIds,
    IReadOnlyList<long> NotDeletedItemIds,
    bool Stopped,
    string? Message,
    IReadOnlyList<long>? AttemptedItemIds = null,
    bool Verified = false,
    string? Executor = null);

public sealed record SellerShopDeleteResultResponse(int Removed, int IgnoredNotInRequest);

public sealed record SellerShopDeleteUnconfirmed(
    long RequestId,
    long ShopId,
    DateTimeOffset CreatedAt,
    IReadOnlyList<long> AttemptedItemIds);
