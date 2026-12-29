using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Shopee.Sidecar.Hub;

namespace Shopee.Sidecar.Data;

public static class SidecarJson
{
    public static readonly JsonSerializerOptions Options = CreateOptions(relaxedEscaping: false);

    /// <summary>
    /// JSON options for Hub requests matching <c>HubClient</c>: uses <see cref="JavaScriptEncoder.UnsafeRelaxedJsonEscaping"/>
    /// so Vietnamese text in product names/variations is sent as raw UTF-8 instead of expanding ~6x as <c>\uXXXX</c>.
    /// </summary>
    public static readonly JsonSerializerOptions HubJsonOptions = CreateOptions(relaxedEscaping: true);

    private static JsonSerializerOptions CreateOptions(bool relaxedEscaping)
    {
        var options = new JsonSerializerOptions
        {
            PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
            PropertyNameCaseInsensitive = true,
            WriteIndented = false,
            DefaultIgnoreCondition = JsonIgnoreCondition.Never,
            Encoder = relaxedEscaping ? JavaScriptEncoder.UnsafeRelaxedJsonEscaping : null,
        };
        options.Converters.Add(new NullableDateTimeOffsetConverter());
        return options;
    }
}

public sealed record BrowserProfileDto(
    long Id,
    string Name,
    string Lane,
    string LoginType,
    string? SubaccountUser,
    string? ProxyUrl,
    string? Notes,
    string PartitionKey,
    int ShopCount,
    string CreatedAt,
    string UpdatedAt,
    string? Password = null,
    string? Phone = null,
    string? VerifyEmail = null,
    string? VerifyEmailPassword = null);

public sealed record ProfileSaveInput(
    long? Id,
    string Name,
    string? Lane,
    string LoginType,
    string? SubaccountUser = null,
    string? ProxyUrl = null,
    string? Notes = null,
    string? Password = null,
    string? Phone = null,
    string? VerifyEmail = null,
    string? VerifyEmailPassword = null);

public sealed record AddManualShopInput(
    long ProfileId,
    string ShopLogin,
    string? ShopName = null,
    long? ShopId = null);

public sealed record DiscoveredShopDto(
    long Id,
    long ProfileId,
    string RowKey,
    long? ShopId,
    string? ShopName,
    string? ShopLogin,
    string LastSeenAt,
    string? LastSyncAt,
    int LiveCount,
    int DraftCount,
    int ViolationCount,
    int ReviewingCount);

public sealed record PickerShopInput(
    string RowKey,
    string? Name = null,
    string? Login = null);

public sealed record HubConfigView(
    string BaseUrl,
    bool HasToken,
    string TokenMasked,
    string MachineCode,
    bool AutoPushSync);

internal sealed record HubConfigRecord(
    string BaseUrl,
    string ApiToken,
    string MachineCode,
    bool AutoPushSync,
    string UpdatedAt);

public sealed record HubConfigSaveInput(
    string? BaseUrl,
    string? ApiToken,
    bool KeepExistingToken,
    string? MachineCode,
    bool AutoPushSync);

public sealed record HubTestResult(
    bool Ok,
    int Status,
    string Message,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? ShopCount = null);

public sealed record HubPushResult(
    int Upserted,
    int Gone,
    bool Finalized);

public sealed record SyncSnapshotInput(
    long ShopId,
    string? ShopName = null,
    long? ShopUserId = null,
    List<string>? CompleteStatuses = null,
    JsonElement? Stats = null,
    List<SellerShopProductItem>? Items = null,
    [property: JsonConverter(typeof(FlexibleIsoStringConverter))] string? StartedAt = null,
    [property: JsonConverter(typeof(FlexibleIsoStringConverter))] string? FinishedAt = null,
    long? ObservedAgeMs = null,
    bool? KeepDeboostedFlags = null);

public sealed record SyncSnapshotSummary(
    long SnapshotId,
    long ShopId,
    string? ShopName,
    List<string> CompleteStatuses,
    JsonElement? Stats,
    int ItemCount,
    int LiveCount,
    int DraftCount,
    int ViolationCount,
    int ReviewingCount,
    string? StartedAt,
    string? FinishedAt,
    bool PushedToHub,
    string? HubError,
    string CreatedAt);

public sealed record SyncRecordResult(
    long SnapshotId,
    bool Pushed,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] HubPushResult? HubResult = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? HubError = null);

public sealed record SyncLatestSnapshotResult(
    bool Found,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] SyncSnapshotSummary? Summary = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] List<SellerShopProductItem>? SampleItems = null);

public sealed record PmExportSettingsDto(
    string SizeChartImagePath,
    string ExportDirectory,
    bool SkipMissingHubImages,
    string SharedWorkbookPath,
    string SharedSheetMode,
    string SharedSheet,
    int SharedFromRow,
    int SharedToRow,
    List<string> SharedTemplatePaths,
    bool DropOutOfStock,
    bool AllowDuplicateLinks,
    string AutoUploadCategory = "Thời Trang Nữ",
    string LocalVideoDirectory = "",
    string VideoSourcePath = "",
    string VideoSourceSheet = "");

public sealed record PmExportShopDto(
    long DiscoveredShopId,
    long ProfileId,
    string ProfileName,
    string RowKey,
    long? ShopId,
    string? ShopName,
    string? ShopLogin,
    string? LastSyncAt,
    int LiveCount,
    string ImageKey,
    int StockPerVariation,
    int WeightGrams,
    int LengthCm,
    int WidthCm,
    int HeightCm,
    string ManualSheet,
    bool IsExcelExported);

public sealed record PmExportConfigBundleDto(
    PmExportSettingsDto Settings,
    List<PmExportShopDto> Shops,
    bool LegacyConfigAvailable,
    string LegacyConfigPath);

public sealed record PmSaveShopExportConfigInput(
    long DiscoveredShopId,
    int StockPerVariation,
    int WeightGrams,
    int LengthCm,
    int WidthCm,
    int HeightCm,
    string? ManualSheet = null,
    bool? IsExcelExported = null);

public sealed record PmTemplateInfoDto(
    string Path,
    string FileName,
    string Info,
    bool Ok);

public sealed record PmExistingPreviewDto(
    int Count,
    int SourceItems,
    string? HubError);

public sealed record PmExportConfirmPromptDto(
    string Kind,
    string Title,
    string Message,
    bool DefaultYes,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] List<string>? BlockedBatchIds = null);

public sealed record PmStartExportInput(
    List<long> TargetShopIds,
    bool IsBulkMode,
    string WorkbookPath,
    string SheetMode,
    string SharedSheet,
    int FromRow,
    int ToRow,
    List<string> TemplatePaths,
    string SizeChartImagePath,
    string ExportDirectory,
    bool SkipMissingHubImages,
    bool DropOutOfStock,
    bool AllowDuplicateLinks,
    bool ExportExistingOnShopee = false,
    bool AllowTemplateShopChange = false,
    bool AllowTemplateShopeeShopMismatch = false,
    bool AllowUnsyncedShopee = false,
    bool ReplaceLedgerBatches = false,
    bool UnblockLedgerFirst = false,
    bool SkipShopeeCheckOnHubError = false,
    bool AllowStaleInBulk = false,
    bool AllowUnsyncedInBulk = false);

public sealed record PmExportJobStatusDto(
    string? JobId,
    string State,
    string StepText,
    double Percent,
    string StatusText,
    string ResultText,
    List<string> Files,
    string? LastExportFolder,
    List<long> ExportedShopIds,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] PmExportConfirmPromptDto? PendingConfirm = null);

public sealed record PmExportBatchDto(
    string BatchId,
    string ShopKey,
    string ShopLabel,
    string CreatedAt,
    string WhenText,
    string State,
    string StateText,
    int Products,
    int Files,
    int Images,
    bool Cleared,
    string ClearedText,
    string ExpiryText,
    string? OutputDir,
    int HubImages,
    int CdnImages);

public sealed record PmBatchClearResultDto(
    int Deleted,
    int SharedKept,
    int SizeChartKept,
    int Failed,
    string Message);

public sealed record PmUnblockPreviewDto(
    int SkuCount,
    int Total,
    int SeenOnShopee,
    int InOtherBatches,
    int Unblocked,
    bool NotSyncedSinceExport,
    string? HubError,
    string Message);

public sealed record PmHubStorageStatsDto(
    long DiskTotalBytes,
    long DiskFreeBytes,
    long SourceCount,
    long SourceBytes,
    long SourceMaxBytes,
    long MediaCount,
    long MediaBytes,
    long MediaMaxBytes,
    int LocalBatchesUsingHubSources);

public sealed record PmImportLegacyResultDto(
    bool ImportedSettings,
    int MatchedShops,
    int LegacyAccountCount,
    string Message);

public sealed record PmAutoUploadPrepareInput(
    string WorkbookPath,
    List<string> Sheets,
    int FromRow,
    int ToRow,
    bool AllowDuplicateLinks);

public sealed record PmAutoUploadPrepareResultDto(
    string SessionId,
    string ExportDirectory,
    string SizeChartImagePath,
    bool SkipMissingHubImages,
    Dictionary<string, string> SheetErrors);

public sealed record PmAutoUploadExportShopInput(
    string SessionId,
    long DiscoveredShopId,
    string Sheet,
    string TemplatePath,
    long? VerifiedShopeeShopId,
    int StockPerVariation,
    bool DropOutOfStock,
    bool AllowDuplicateLinks);

public sealed record PmAutoUploadExportShopResultDto(
    bool Ok,
    List<string> Files,
    int ExportedItems,
    bool NothingToUpload,
    string Summary);

public sealed record PmVideoRoundShopDto(
    long ProfileId,
    string RowKey,
    long? ShopId,
    string? ShopName,
    string Status,
    string Summary,
    string UpdatedAt);

public sealed record PmVideoSourceInspectResultDto(
    bool Ok,
    string SourcePath,
    List<string> Sheets,
    string SelectedSheet,
    bool Loaded,
    int BaseSkuCount,
    int DistinctItemIdCount,
    int RowCount,
    string SummaryText,
    string? Error);

public sealed record PmVideoPlanItemDto(
    JsonNode? ProductId,
    string Sku,
    string Status,
    string? Reason,
    long? ItemIdGoc,
    long? Bytes,
    double? DurationSec);

public sealed record PmVideoPlanResultDto(
    bool Ok,
    List<PmVideoPlanItemDto> Items,
    string? Error);

public sealed record PmVideoPrepareFileResultDto(
    bool Ok,
    string? FilePath,
    long? Bytes,
    string? Reason);
