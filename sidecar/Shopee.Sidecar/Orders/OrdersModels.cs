using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Shopee.Sidecar.Orders;

/// <summary>
/// Accepts JSON strings or numbers (for shopId / shopeeOrderId / amounts) and stores them as strings.
/// </summary>
public sealed class FlexibleStringConverter : JsonConverter<string?>
{
    public override string? Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        return reader.TokenType switch
        {
            JsonTokenType.Null => null,
            JsonTokenType.String => reader.GetString(),
            JsonTokenType.Number => reader.TryGetInt64(out var i)
                ? i.ToString(CultureInfo.InvariantCulture)
                : reader.GetDouble().ToString(CultureInfo.InvariantCulture),
            JsonTokenType.True => "true",
            JsonTokenType.False => "false",
            _ => throw new JsonException($"Cannot convert token {reader.TokenType} to string."),
        };
    }

    public override void Write(Utf8JsonWriter writer, string? value, JsonSerializerOptions options)
    {
        if (value is null) writer.WriteNullValue();
        else writer.WriteStringValue(value);
    }
}

public sealed record OrderRowInput(
    string? OrderSn = null,
    [property: JsonConverter(typeof(FlexibleStringConverter))] string? ShopeeOrderId = null,
    string? Status = null,
    string? StatusDescription = null,
    string? StatusDesc = null,
    string? CancelReason = null,
    string? PaymentMethod = null,
    string? Payment = null,
    string? Channel = null,
    string? ShippingCarrier = null,
    string? Carrier = null,
    string? TrackingNumber = null,
    string? Tracking = null,
    string? BuyerName = null,
    string? Buyer = null,
    long? TotalAmount = null,
    long? TotalPrice = null,
    string? TotalAmountText = null,
    string? TotalText = null,
    long? FinalAmount = null,
    string? FinalAmountText = null,
    string? FinalText = null,
    string? ShipByDate = null,
    string? ShipByDateText = null,
    string? ItemsJson = null,
    JsonElement? Items = null,
    JsonElement? SanPham = null,
    int? ItemCount = null,
    string? ItemsSummary = null,
    string? ItemSummary = null,
    string? Sku = null,
    string? ReturnRequestCode = null,
    string? PreparedAt = null);

public sealed record NormalizedOrderRow(
    string OrderSn,
    string? ShopeeOrderId,
    string? Status,
    string? StatusDescription,
    string? CancelReason,
    string? PaymentMethod,
    string? Channel,
    string? ShippingCarrier,
    string? TrackingNumber,
    string? BuyerName,
    long? TotalAmount,
    string? TotalAmountText,
    long? FinalAmount,
    string? FinalAmountText,
    string? ShipByDate,
    string? ShipByDateText,
    string ItemsJson,
    int ItemCount,
    string? ItemsSummary,
    string? Sku,
    string? ReturnRequestCode,
    string? PreparedAt);

public sealed record OrdersPrepareFinalsRequest(
    [property: JsonConverter(typeof(FlexibleStringConverter))] string? ShopId = null,
    string? ShopRowKey = null,
    string? ShopLogin = null,
    int? MaxFinals = null,
    List<OrderRowInput>? Rows = null);

public sealed record OrderFinalTargetDto(
    string OrderSn,
    string ShopeeOrderId,
    bool IsBackfill);

public sealed record OrdersPrepareFinalsResult(
    List<OrderFinalTargetDto> Targets,
    int PrimaryCount,
    int BackfillCount);

public sealed record OrdersPersistSyncRequest(
    long? ProfileId = null,
    [property: JsonConverter(typeof(FlexibleStringConverter))] string? ShopId = null,
    string? ShopRowKey = null,
    string? ShopName = null,
    string? ShopLogin = null,
    bool? OnlyNewPrepare = null,
    string? Source = null,
    List<OrderRowInput>? Rows = null);

public sealed record OrdersPersistSyncResult(
    int ScannedCount,
    int InsertedCount,
    int UpdatedCount,
    int SkippedNewNonPrepareCount,
    int NewlyDeliveredPendingCount,
    int NewlyDeliveredGrandfatheredCount,
    bool HubPushAttempted,
    int HubPushedCount,
    int HubFailedCount,
    int SoldMarkedCount,
    List<string> Warnings);

public sealed record OrderSyncContext(
    long? ProfileId,
    string? ShopId,
    string? ShopRowKey,
    string? ShopName,
    string? ShopLogin,
    string? Source);

public sealed record SoldTransitionResult(
    IReadOnlyList<string> SkusToIncrement,
    IReadOnlyList<string> PendingMarkOrderSns,
    IReadOnlyList<string> ImmediateMarkOrderSns);

public sealed record OrdersUpsertResult(
    int InsertedCount,
    int UpdatedCount);

public sealed record OrdersGetReturnCheckStateRequest(
    string? ShopRowKey = null,
    [property: JsonConverter(typeof(FlexibleStringConverter))] string? ShopId = null,
    long? ProfileId = null);

public sealed record OrdersReturnCheckStateResult(
    string ShopKey,
    int? LastReturnCount,
    string? LastReturnCheckAt,
    bool ConSot,
    string? SotLyDo,
    int KnownCodesCount,
    int MaxPages,
    int MaxRows,
    int WindowDays);

public sealed record OrdersListShopStatesRequest(long? ProfileId = null);

public sealed record OrdersShopStateDto(
    string ShopKey,
    long? ProfileId,
    long? ShopId,
    string? ShopRowKey,
    string? ShopName,
    string? ShopLogin,
    string? LastOrderCheckAt,
    string? LastReturnCheckAt,
    int? LastReturnCount,
    bool ConSot,
    string? SotLyDo,
    int OrderCount,
    int PrepareCount,
    int MissingFinalCount,
    int ReturnCodeCount);

public sealed record OrdersListShopStatesResult(List<OrdersShopStateDto> States);

public sealed record ReturnRowInput(
    [property: JsonConverter(typeof(FlexibleStringConverter))] string? ShopeeOrderId = null,
    string? HeadHtml = null,
    string? RawText = null,
    bool? LaTraHang = null,
    string? ReturnCode = null,
    string? OrderSn = null,
    string? Status = null,
    string? Reason = null,
    string? BuyerName = null,
    string? RequestDate = null,
    string? DateText = null);

public sealed record ParsedReturnRowDto(
    string ReturnCode,
    string OrderSn,
    string? Status,
    string? Reason,
    string? BuyerName,
    string? RequestDate);

public sealed record OrdersEvalReturnPageRequest(
    string? ShopKey = null,
    int? TotalCount = null,
    List<ReturnRowInput>? Rows = null,
    List<string>? SeenCodes = null,
    bool? TabTraHang = null,
    bool? SortApplied = null);

public sealed record OrdersEvalReturnPageResult(
    string Decision,
    string Reason,
    bool LooksWrongTabByData,
    int CancelRowCount,
    int ValidRowCount,
    int UnknownCount,
    List<ParsedReturnRowDto> ParsedRows,
    bool ShouldContinue,
    string? ShouldStopReason);

public sealed record OrdersCommitReturnCheckRequest(
    string? ShopKey = null,
    long? ProfileId = null,
    [property: JsonConverter(typeof(FlexibleStringConverter))] string? ShopId = null,
    string? ShopRowKey = null,
    string? ShopName = null,
    string? ShopLogin = null,
    int? TotalCount = null,
    List<ReturnRowInput>? Rows = null,
    int? PagesRead = null,
    bool? DocDuSau = null,
    string? SotLyDo = null);

public sealed record OrdersCommitReturnCheckResult(
    bool Committed,
    bool Skipped,
    string? SkipReason,
    int InsertedReturnCodes,
    int UpdatedReturnCodes,
    int MatchedOrdersCount,
    bool ConSot,
    string? SotLyDo,
    int? LastReturnCount,
    List<string> Warnings);

public sealed record OrdersQueryRequest(
    long? ProfileId = null,
    [property: JsonConverter(typeof(FlexibleStringConverter))] string? ShopId = null,
    string? ShopRowKey = null,
    string? StatusFilter = null,
    string? Search = null,
    int? Limit = null,
    int? Offset = null);

public sealed record OrderRowDto(
    string OrderSn,
    string? ShopeeOrderId,
    long? ProfileId,
    long? ShopId,
    string? ShopRowKey,
    string? ShopName,
    string? ShopLogin,
    string? Status,
    string? StatusDescription,
    string? CancelReason,
    string? ShippingCarrier,
    string? TrackingNumber,
    string? BuyerName,
    long? TotalAmount,
    string? TotalAmountText,
    long? FinalAmount,
    string? FinalAmountText,
    string? ShipByDate,
    string? ShipByDateText,
    string ItemsJson,
    string? ItemsSummary,
    string? ReturnRequestCode,
    string? HubSyncedAt,
    long HubPushGen,
    string? SoldCountedAt,
    string CreatedAt,
    string UpdatedAt,
    string? PreparedAt,
    bool HasValidSlip,
    string? SlipPath,
    string? GsheetSyncedAt = null,
    string? GsheetFileUrl = null,
    string? GsheetTab = null);

public sealed record OrdersQueryResult(List<OrderRowDto> Orders, int Total);

public sealed record OrdersGetStatsRequest(
    long? ProfileId = null,
    [property: JsonConverter(typeof(FlexibleStringConverter))] string? ShopId = null,
    string? ShopRowKey = null);

public sealed record OrdersStatsResult(
    int TotalOrders,
    int PrepareCount,
    int CancelledCount,
    int DeliveredCount,
    int MissingFinalCount,
    int HasReturnCount,
    int PendingHubPushCount,
    int ReturnCodesCount,
    int PendingGsheetCount = 0);

public sealed record OrdersListReturnCodesRequest(
    [property: JsonConverter(typeof(FlexibleStringConverter))] string? ShopId = null,
    string? ShopRowKey = null,
    string? Search = null,
    int? Limit = null,
    int? Offset = null,
    long? ProfileId = null);

public sealed record ReturnCodeRowDto(
    string ReturnCode,
    string OrderSn,
    string? ShopKey,
    long? ShopId,
    string? ShopRowKey,
    string? ShopName,
    string? ShopLogin,
    string? Status,
    string? Reason,
    string? BuyerName,
    string? RequestDate,
    string FirstSeenAt,
    string LastSeenAt);

public sealed record OrdersListReturnCodesResult(List<ReturnCodeRowDto> Items, int Total);

public sealed record OrdersPushPendingToHubRequest(
    int? Limit = null,
    [property: JsonConverter(typeof(FlexibleStringConverter))] string? ForceShopId = null);

public sealed record OrdersPushPendingToHubResult(
    int Attempted,
    int Pushed,
    int Failed,
    int SoldMarked,
    int SoldFailed,
    string Message);

public sealed record OrdersExportCsvRequest(
    string FilePath,
    long? ProfileId = null,
    [property: JsonConverter(typeof(FlexibleStringConverter))] string? ShopId = null,
    string? ShopRowKey = null,
    string? StatusFilter = null,
    string? Search = null);

public sealed record OrdersExportCsvResult(string FilePath, int RowCount);

public sealed record OrdersReportShopVisitRequest(
    [property: JsonConverter(typeof(FlexibleStringConverter))] string? ShopId = null,
    string? ShopRowKey = null,
    string? ShopName = null,
    string? ShopLogin = null,
    string? VisitedAt = null,
    bool Ok = false,
    string? Message = null);

public sealed record OrdersReportShopVisitResult(
    bool Reported,
    int StatusCode,
    string? Error);

internal sealed record OrderHubPushCandidate(
    string OrderSn,
    string? ShopeeOrderId,
    string? ShopId,
    string? ShopRowKey,
    string? ShopName,
    string? ShopLogin,
    string? BuyerUsername,
    string ItemsJson,
    int ItemCount,
    string? ItemSummary,
    string? Sku,
    long? TotalPrice,
    string? TotalPriceText,
    long? FinalAmount,
    string? FinalAmountText,
    string? PaymentMethod,
    string? Status,
    string? StatusDescription,
    string? CancelReason,
    string? Channel,
    string? Carrier,
    string? TrackingNumber,
    string? ReturnRequestCode,
    string? PreparedAt,
    string CreatedAt);

internal sealed record ShopReturnStateRecord(
    string ShopKey,
    long? ProfileId,
    string? ShopId,
    string? ShopRowKey,
    string? ShopName,
    string? ShopLogin,
    string? LastOrderCheckAt,
    string? LastReturnCheckAt,
    int? LastReturnCount,
    bool ConSot,
    string SotLyDo);

internal sealed record ReturnCodeUpsertResult(
    int InsertedCount,
    int UpdatedCount,
    int MatchedOrdersCount);

public sealed record OrdersGetProfileSettingsRequest(long ProfileId);

public sealed record OrdersProfileSettingsDto(
    long ProfileId,
    string? PickupProvince,
    string? InvoiceDir,
    bool AutoPrepare,
    bool AutoRedownloadMissingSlips,
    string UpdatedAt);

public sealed record OrdersSaveProfileSettingsRequest(
    long ProfileId,
    string? PickupProvince = null,
    string? InvoiceDir = null,
    bool? AutoPrepare = null,
    bool? AutoRedownloadMissingSlips = null,
    [property: JsonIgnore] bool HasPickupProvince = false,
    [property: JsonIgnore] bool HasInvoiceDir = false);

public sealed record OrdersSaveProfileSettingsResult(
    bool Saved,
    OrdersProfileSettingsDto Settings);

public sealed record OrdersDecideAddressStepRequest(
    long ProfileId,
    string? ShopLogin = null,
    string? ShopRowKey = null,
    int ToShip = 0,
    string? InvoiceDir = null);

public sealed record OrdersDecideAddressStepResult(
    string Step,
    bool HasActiveAlert,
    string? PickupProvince,
    string? InvoiceDir);

public sealed record OrdersRecordPickupAlertRequest(
    long ProfileId,
    string ShopLogin,
    string? Province = null,
    string? ShopName = null,
    string? Reason = null,
    bool? NotifySlack = null,
    bool? ThrottleRepeat = null);

public sealed record PickupAlertDto(
    long ProfileId,
    string ShopLogin,
    string Province,
    string CreatedAt,
    string? DismissedAt,
    long HubRev,
    bool ChoDay);

public sealed record OrdersRecordPickupAlertResult(
    PickupAlertDto Alert,
    bool HubPushed,
    string? HubError,
    bool SlackSent = false,
    bool SlackThrottled = false,
    string? SlackError = null);

public sealed record OrdersNotifyConfigDto(
    string WebhookLoiApp,
    string WebhookDonMoi,
    string WebhookDonTra,
    string? UpdatedAt);

public sealed record OrdersSaveNotifyConfigRequest(
    string? WebhookLoiApp = null,
    string? WebhookDonMoi = null,
    string? WebhookDonTra = null,
    [property: JsonIgnore] bool HasWebhookLoiApp = false,
    [property: JsonIgnore] bool HasWebhookDonMoi = false,
    [property: JsonIgnore] bool HasWebhookDonTra = false);

public sealed record OrdersSaveNotifyConfigResult(
    bool Saved,
    OrdersNotifyConfigDto Config);

public sealed record OrdersTestNotifyWebhookRequest(
    string WebhookUrl,
    string? ChannelLabel = null);

public sealed record OrdersTestNotifyWebhookResult(
    bool Ok,
    string Channel,
    string Message);

public sealed record OrdersDismissPickupAlertRequest(
    long ProfileId,
    string ShopLogin);

public sealed record OrdersDismissPickupAlertResult(
    bool Dismissed,
    bool HubPushed,
    string? HubError);

public sealed record OrdersListPickupAlertsRequest(
    long? ProfileId = null,
    bool? ActiveOnly = null);

public sealed record OrdersListPickupAlertsResult(
    List<PickupAlertDto> Alerts);

public sealed record OrdersRecordPreparedOrderRequest(
    long ProfileId,
    [property: JsonConverter(typeof(FlexibleStringConverter))] string? ShopId = null,
    string? ShopRowKey = null,
    string? ShopName = null,
    string? ShopLogin = null,
    string OrderSn = "",
    string? TrackingNumber = null,
    string? SlipBase64 = null,
    string? InvoiceDir = null);

public sealed record OrdersRecordPreparedOrderResult(
    string OrderSn,
    bool MarkedPrepared,
    bool SlipSaved,
    string? SlipPath,
    string? SlipError,
    bool TrackingUpdated,
    bool HubSlipUploaded,
    string? HubSlipError);

public sealed record OrdersListMissingSlipsRequest(
    long ProfileId,
    [property: JsonConverter(typeof(FlexibleStringConverter))] string? ShopId = null,
    string? ShopRowKey = null,
    string? ShopLogin = null,
    string? InvoiceDir = null,
    int? Cap = null);

public sealed record OrdersListMissingSlipsResult(
    List<string> CanTai,
    int ConLai,
    int TotalMissing,
    string? InvoiceDir);

public sealed record OrdersSaveSlipPdfRequest(
    long ProfileId,
    string OrderSn,
    string SlipBase64,
    string? InvoiceDir = null,
    bool? UploadToHub = null);

public sealed record OrdersSaveSlipPdfResult(
    string OrderSn,
    bool Saved,
    string? SlipPath,
    string? Error,
    bool HubUploaded,
    string? HubError);

public sealed record OrdersGetSlipInfoRequest(
    long ProfileId,
    string OrderSn,
    string? InvoiceDir = null);

public sealed record OrdersGetSlipInfoResult(
    string OrderSn,
    bool Exists,
    bool ValidPdf,
    string? SlipPath);

internal sealed record OrdersSharedConfigRecord(
    string WebAppUrl,
    string TabName,
    string Sheet2,
    string UpdatedAt);

internal sealed record GsheetPendingOrderRecord(
    string OrderSn,
    long? ProfileId,
    string? ShopId,
    string? ShopRowKey,
    string? ShopName,
    string? ShopLogin,
    string? TrackingNumber,
    string? Sku,
    string? ItemsJson,
    long? TotalAmount,
    long? FinalAmount,
    string? Status,
    string? StatusDescription,
    string? CancelReason,
    string? ReturnRequestCode,
    bool DaGhiSheet,
    bool DaTungGhiSheet,
    string? GsheetFileUrl,
    string? GsheetTab,
    long? GsheetDaHuy,
    long? GsheetDaCoVanDon,
    long? GsheetDaCoUocTinh,
    long? GsheetDaCoDonTraHang,
    long GsheetPushGen);

internal sealed record PendingReturnCodeForGsheet(
    string ReturnCode,
    string OrderSn,
    string? ShopKey,
    string? ShopId,
    string? ShopRowKey,
    string? ShopLogin,
    string FirstSeenAt);

public sealed record GsheetConfigViewDto(
    string WebAppUrl,
    string TabName,
    string Sheet2,
    string EffectiveAutoTab,
    string UpdatedAt);

public sealed record OrdersSaveGsheetConfigRequest(
    string? WebAppUrl = null,
    string? TabName = null,
    string? Sheet2 = null,
    bool? PushToHub = null,
    [property: JsonIgnore] bool HasWebAppUrl = false,
    [property: JsonIgnore] bool HasTabName = false,
    [property: JsonIgnore] bool HasSheet2 = false);

public sealed record OrdersSaveGsheetConfigResult(
    bool Saved,
    GsheetConfigViewDto Config,
    bool HubPushed,
    string? HubError);

public sealed record OrdersPullGsheetConfigResult(
    bool Fetched,
    bool Applied,
    GsheetConfigViewDto Config,
    string Message);

public sealed record OrdersPushToGsheetRequest(
    long? ProfileId = null,
    [property: JsonConverter(typeof(FlexibleStringConverter))] string? ShopId = null,
    string? ShopRowKey = null,
    string? ShopLogin = null,
    bool? IncludeReturnCodes = null);

public sealed record OrdersPushToGsheetResult(
    bool Skipped,
    string? SkipReason,
    int OrdersConsidered,
    int OrdersSent,
    int OrdersAdded,
    int OrdersUpdated,
    int OrdersWithFile,
    int OrdersErrors,
    int OrdersGenSkipped,
    int ReturnCodesSent,
    int ReturnCodesMarked,
    int ReturnCodesSkipped,
    List<string> Warnings);

public sealed record OrdersResetGsheetFlagsRequest(
    long? ProfileId = null,
    [property: JsonConverter(typeof(FlexibleStringConverter))] string? ShopId = null,
    string? ShopRowKey = null,
    List<string>? OrderSns = null);

public sealed record OrdersResetGsheetFlagsResult(int ResetCount);

public sealed record OrdersSyncPickupAlertsRequest(long ProfileId);

public sealed record OrdersSyncPickupAlertsResult(
    int Pushed,
    int PulledApplied,
    int KeptLocal,
    int ActiveCount,
    string? Error);

internal sealed record DashboardOrderRecord(
    string? ShopLogin,
    string? Status,
    string? StatusDescription,
    string? CancelReason,
    string? PaymentMethod,
    string? Channel,
    string? ShippingCarrier,
    string? TrackingNumber,
    long? TotalAmount,
    long? FinalAmount,
    int ItemCount,
    string? HubSyncedAt,
    string CreatedAt);

public sealed record OrdersDashboardStatsRequest(
    string? FromDate = null,
    string? ToDate = null,
    string? ShopLogin = null,
    bool? PreferHub = null);

public sealed record OrdersDashboardBreakdownDto(
    string Label,
    int OrderCount,
    long Value,
    double Percentage);

public sealed record OrdersDashboardShopRowDto(
    string Shop,
    int OrderCount,
    int ItemCount,
    long Revenue,
    long Average,
    double TrackingRate);

public sealed record OrdersDashboardStatsResult(
    bool Valid,
    bool HasData,
    string SourceKind,
    string SourceText,
    string? SourceTooltip,
    string ScopeText,
    string EmptyMessage,
    int TotalOrders,
    int TotalItems,
    int NeedsAction,
    int Delivered,
    int Cancelled,
    int ActiveOrders,
    long Revenue,
    long AverageOrder,
    int WithTracking,
    int WithFinalAmount,
    DateTimeOffset? LastSyncedUtc,
    List<OrdersDashboardBreakdownDto> StatusRows,
    List<OrdersDashboardShopRowDto> ShopRows,
    List<OrdersDashboardBreakdownDto> CarrierRows,
    List<OrdersDashboardBreakdownDto> PaymentRows,
    List<string> ShopOptions);

public sealed record OrdersAutoLoopSettingsDto(
    bool Enabled = false,
    int IntervalMinutes = 15,
    List<long>? ProfileIds = null,
    bool AutoPushDirectory = true,
    bool EnableHubCommands = false,
    int ParallelCount = 1);

public sealed record OrdersSyncDirectoryRequest(
    bool? PullFromHub = null,
    bool? PushToHub = null);

public sealed record OrdersSyncDirectoryResult(
    bool Ok,
    int Pulled,
    int CreatedProfiles,
    int UpsertedShops,
    int PushedAccounts,
    string? Error);

public sealed record OrdersResolvedCommandDto(
    string Id,
    string Login,
    string Action,
    long? OrdersProfileId,
    long? MarketingProfileId);

public sealed record OrdersPollHeartbeatResult(
    bool Ok,
    bool Skipped,
    string? UpdateRequestedAt,
    List<OrdersResolvedCommandDto> Commands,
    string? Error);

public sealed record OrdersAckCommandResult(
    bool Ok,
    string? Error);

public sealed record OrdersGetPreparedByDayRequest(
    long ProfileId,
    string? DayKey = null,
    bool? PreferHub = null);

public sealed record OrdersShopPreparedDayRowDto(
    long? DiscoveredShopId,
    string RowKey,
    string ShopLogin,
    string ShopName,
    long? ShopId,
    int LiveCount,
    int DraftCount,
    int ViolationCount,
    int ReviewingCount,
    string? LastSyncAt,
    int PreparedCount,
    bool HasAddressAlert);

public sealed record OrdersPreparedByDayResult(
    long ProfileId,
    string DayKey,
    string Source,
    bool UsedHub,
    int TotalPrepared,
    List<OrdersShopPreparedDayRowDto> Rows);
