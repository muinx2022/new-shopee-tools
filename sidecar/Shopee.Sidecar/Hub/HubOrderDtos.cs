namespace Shopee.Sidecar.Hub;

/// <summary>
/// One order payload pushed to Hub (<c>POST /api/orders/push</c>), matching
/// <c>Shopee.Core.Coordination.OrderPushItem</c>.
/// </summary>
public sealed class OrderPushItem
{
    public string OrderSn { get; set; } = string.Empty;
    public string? ShopeeOrderId { get; set; }
    public string? BuyerUsername { get; set; }
    public string ItemsJson { get; set; } = "[]";
    public int ItemCount { get; set; }
    public string? ItemSummary { get; set; }
    public string? Sku { get; set; }
    public long? TotalPrice { get; set; }
    public string? TotalPriceText { get; set; }
    public long? FinalAmount { get; set; }
    public string? FinalAmountText { get; set; }
    public string? PaymentMethod { get; set; }
    public string? Status { get; set; }
    public string? StatusDescription { get; set; }
    public string? CancelReason { get; set; }
    public string? Channel { get; set; }
    public string? Carrier { get; set; }
    public string? TrackingNumber { get; set; }
    public string? ReturnRequestCode { get; set; }
    public string? PreparedAt { get; set; }
    public string? CreatedAt { get; set; }
    public string? PreparedDay { get; set; }
}

/// <summary>
/// Body for <c>POST /api/orders/push</c>, matching <c>Shopee.Core.Coordination.OrdersPushRequest</c>.
/// </summary>
public sealed class OrdersPushRequest
{
    public string ShopUsername { get; set; } = string.Empty;
    public string? ShopName { get; set; }
    public List<OrderPushItem> Orders { get; set; } = [];
}

/// <summary>
/// Result of <c>POST /api/orders/push</c>, matching <c>Shopee.Core.Coordination.OrdersPushResult</c>.
/// </summary>
public sealed record OrdersPushResult(int Added, int Updated);

/// <summary>
/// Body for <c>POST /api/orders/shop-visit</c>, matching <c>Shopee.Core.Coordination.OrdersShopVisitRequest</c>.
/// </summary>
public sealed class OrdersShopVisitRequest
{
    public string ShopUsername { get; set; } = string.Empty;
    public string? ShopName { get; set; }
    public DateTimeOffset VisitedAt { get; set; }
}

/// <summary>
/// Body for <c>POST /products/mark-sold-by-sku</c>, matching <c>Shopee.Core.Coordination.ProductMarkSoldBySkuRequest</c>.
/// </summary>
public sealed record ProductMarkSoldBySkuRequest(IReadOnlyList<string> Skus);

/// <summary>
/// Response count payload matching <c>Shopee.Core.Coordination.ProductCountResponse</c>.
/// </summary>
public sealed record ProductCountResponse(int Count);

/// <summary>
/// One PDF shipping slip item pushed to Hub (<c>POST /api/orders/slip</c>), matching
/// <c>Shopee.Core.Coordination.SlipPushItem</c>.
/// </summary>
public sealed class SlipPushItem
{
    public string OrderSn { get; set; } = string.Empty;
    public string FileBase64 { get; set; } = string.Empty;
}

/// <summary>
/// Body for <c>POST /api/orders/slip</c>, matching <c>Shopee.Core.Coordination.OrdersSlipPushRequest</c>.
/// </summary>
public sealed class OrdersSlipPushRequest
{
    public string ShopUsername { get; set; } = string.Empty;
    public string? ShopName { get; set; }
    public List<SlipPushItem> Slips { get; set; } = [];
}

/// <summary>
/// Per-item error returned by <c>POST /api/orders/slip</c>, matching
/// <c>Shopee.Core.Coordination.SlipPushError</c>.
/// </summary>
public sealed record SlipPushError(string OrderSn, string Error);

/// <summary>
/// Result of <c>POST /api/orders/slip</c>, matching <c>Shopee.Core.Coordination.OrdersSlipPushResult</c>.
/// </summary>
public sealed record OrdersSlipPushResult(int Saved, List<string> Missing, List<SlipPushError> Errors);

/// <summary>
/// Body for <c>POST /api/orders/pickup-alerts/upsert</c> and <c>POST /api/orders/pickup-alerts/dismiss</c>,
/// matching <c>Shopee.Core.Coordination.OrdersPickupAlertRequest</c>.
/// </summary>
public sealed class OrdersPickupAlertRequest
{
    public string AccountLogin { get; set; } = string.Empty;
    public string ShopLogin { get; set; } = string.Empty;
    public string? Province { get; set; }
}

/// <summary>
/// Response body for pickup-alert upsert/dismiss, matching
/// <c>Shopee.Core.Coordination.OrdersPickupAlertAck</c>.
/// </summary>
public sealed class OrdersPickupAlertAck
{
    public long Rev { get; set; }
}

/// <summary>
/// Item returned by <c>GET /api/orders/pickup-alerts</c>, matching
/// <c>Shopee.Core.Coordination.OrdersPickupAlertItem</c>.
/// </summary>
public sealed class OrdersPickupAlertItem
{
    public string ShopLogin { get; set; } = string.Empty;
    public string Province { get; set; } = string.Empty;
    public bool Dismissed { get; set; }
    public long Rev { get; set; }
    public string? CreatedAt { get; set; }
    public string? DismissedAt { get; set; }
}

/// <summary>
/// Body for <c>POST /api/orders/app-alert</c>.
/// </summary>
public sealed class OrdersAppAlertRequest
{
    public string Kind { get; set; } = string.Empty;
    public string? MachineName { get; set; }
    public string? AccountLabel { get; set; }
    public string? ShopName { get; set; }
    public string? Detail { get; set; }
}

/// <summary>
/// Shared Orders module configuration (<c>GET/POST /orders-config</c>), matching
/// <c>Shopee.Core.Coordination.OrdersSharedConfig</c>.
/// </summary>
public sealed class OrdersSharedConfig
{
    public string? GsheetWebAppUrl { get; set; }
    public string? GsheetTabName { get; set; }
    public string? GsheetSheet2 { get; set; }
}

/// <summary>
/// Breakdown row returned by Hub <c>GET /api/orders/stats</c>.
/// </summary>
public sealed class SharedOrderStatisticBreakdownDto
{
    public string Label { get; set; } = string.Empty;
    public int OrderCount { get; set; }
    public long Value { get; set; }
    public double Percentage { get; set; }
}

/// <summary>
/// Shop performance row returned by Hub <c>GET /api/orders/stats</c>.
/// </summary>
public sealed class SharedShopStatisticRowDto
{
    public string Shop { get; set; } = string.Empty;
    public int OrderCount { get; set; }
    public int ItemCount { get; set; }
    public long Revenue { get; set; }
    public long Average { get; set; }
    public double TrackingRate { get; set; }
}

/// <summary>
/// Shared order statistics returned by Hub <c>GET /api/orders/stats</c>.
/// </summary>
public sealed class SharedOrderStatisticsDto
{
    public int TotalOrders { get; set; }
    public int TotalItems { get; set; }
    public int NeedsAction { get; set; }
    public int Delivered { get; set; }
    public int Cancelled { get; set; }
    public int ActiveOrders { get; set; }
    public long Revenue { get; set; }
    public long AverageOrder { get; set; }
    public int WithTracking { get; set; }
    public int WithFinalAmount { get; set; }
    public DateTimeOffset? LastSyncedUtc { get; set; }
    public List<SharedOrderStatisticBreakdownDto> StatusRows { get; set; } = [];
    public List<SharedShopStatisticRowDto> ShopRows { get; set; } = [];
    public List<SharedOrderStatisticBreakdownDto> CarrierRows { get; set; } = [];
    public List<SharedOrderStatisticBreakdownDto> PaymentRows { get; set; } = [];
}

/// <summary>Shop mirror entry for Orders directory sync (never carries cookies/secrets).</summary>
public sealed record OrdersShopMirrorItemDto(string Login, string Name);

/// <summary>Account mirror entry pushed to <c>POST /orders/accounts</c> (NO cookies).</summary>
public sealed record OrdersAccountMirrorItemDto(
    string Login,
    string SessionState,
    List<OrdersShopMirrorItemDto> Shops,
    bool VerifyFailed,
    DateTimeOffset? LastSyncAt)
{
    public string Password { get; init; } = string.Empty;
    public string VerifyEmail { get; init; } = string.Empty;
    public string VerifyEmailPassword { get; init; } = string.Empty;
}

/// <summary>Body for <c>POST /orders/accounts</c>.</summary>
public sealed record OrdersAccountsPushRequest(
    string MachineId,
    string Hostname,
    List<OrdersAccountMirrorItemDto> Accounts);

/// <summary>Entry returned by <c>GET /orders/accounts/directory</c>.</summary>
public sealed record OrdersDirectoryAccountDto(
    string Login,
    List<OrdersShopMirrorItemDto> Shops)
{
    public string Password { get; init; } = string.Empty;
    public string VerifyEmail { get; init; } = string.Empty;
    public string VerifyEmailPassword { get; init; } = string.Empty;
}

/// <summary>Item returned by <c>GET /prepare-stats</c>.</summary>
public sealed class HubPrepareStatItem
{
    public string ShopUsername { get; set; } = string.Empty;
    public int Count { get; set; }
}

/// <summary>Body for <c>POST /machines/heartbeat</c>.</summary>
public sealed record MachineHeartbeatRequest(
    string MachineId,
    string Hostname,
    string? AppVersion,
    int MaxBrave = 0,
    string Mode = "",
    string Kind = "",
    string HostId = "",
    int? OutboxPending = null);

/// <summary>Command pushed from Hub inside heartbeat response.</summary>
public sealed record OrdersCommandDto(string Id, string Login, string Action);

/// <summary>Response body for <c>POST /machines/heartbeat</c>.</summary>
public sealed record MachineHeartbeatResponse(
    string? UpdateRequestedAt,
    List<OrdersCommandDto>? OrdersCommands);

/// <summary>Body for <c>POST /orders/commands/ack</c>.</summary>
public sealed record OrdersCommandAckRequest(string Id, string Status, string? Error);
