namespace Shopee.Sidecar.Harvest;

public sealed record HarvestSheetRangeDto(int FromRow, int ToRow);

public sealed record HarvestSettingsDto(
    string WorkbookPath,
    int MaxAgeDays,
    int RowsPerAccount,
    int RestMinSeconds,
    int RestMaxSeconds,
    List<string> UncheckedSheetKeys,
    Dictionary<string, HarvestSheetRangeDto> SheetRanges,
    bool AutoSaveMedia,
    bool PushSourceImagesToHub,
    string LocalImagesDir,
    string LocalVideosDir,
    int ParallelCount = 1);

public sealed record HarvestSheetSummaryDto(
    string SheetKey,
    string Sheet,
    int FromRow,
    int ToRow,
    int TotalDataRows,
    int DoneRows,
    int TodoRows,
    int SkippedRows,
    string LinkColumnName,
    string? Warning,
    bool Checked);

public sealed record HarvestScanWorkbookResultDto(
    string WorkbookPath,
    List<HarvestSheetSummaryDto> Sheets,
    string? HubWarning,
    List<string> Warnings);

public sealed record HarvestTodoRowDto(
    string SheetKey,
    string Sheet,
    int RowNumber,
    int ExcelRowNumber,
    string Link,
    string? ItemKey,
    long? ExpectedItemId,
    long? ExpectedShopId);

public sealed record HarvestPlanRunResultDto(
    string RunId,
    string WorkbookPath,
    int MaxAgeDays,
    string? HubWarning,
    int TotalTodo,
    List<HarvestTodoRowDto> TodoRows,
    List<HarvestSheetSummaryDto> Sheets);

public sealed record HarvestMediaFetchTaskDto(
    long ItemId,
    string ImageId,
    string BaseName,
    string Kind,
    string Url,
    bool NeedLocalSave,
    bool NeedHubUpload,
    double? DurationSec = null);

public sealed record HarvestSaveItemResultDto(
    bool Ok,
    bool Rejected,
    string? Reason,
    long ItemId,
    long ShopId,
    string? Name,
    List<HarvestMediaFetchTaskDto> MediaTasks,
    bool QueuedOutbox);

public sealed record HarvestStatsDto(
    int Pending,
    int Failed,
    long PushedTotal,
    long AppliedTotal,
    long LocalImagesSaved,
    long LocalVideosSaved,
    long HubImagesUploaded,
    string? LastError,
    long? HubRows,
    long? HubProducts,
    string? HubStatsError);

// ── RPC Request DTOs ────────────────────────────────────────────────────────

public sealed record HarvestScanWorkbookRequest(string? WorkbookPath = null, int? MaxAgeDays = null);

public sealed record HarvestPlanRunRequest(
    string? WorkbookPath = null,
    int? MaxAgeDays = null,
    List<string>? SheetKeys = null,
    string? RunId = null);

public sealed record HarvestSaveItemRequest(
    string? AccountId,
    string? Sheet,
    int RowNumber,
    string? SourceLink,
    string? Url,
    string? RawJson,
    long? HarvestedAtMs = null,
    bool RecordDone = true,
    string? Source = null);

public sealed record HarvestRecordFailureRequest(
    string? Link,
    string? Reason,
    string? RunId,
    long? ItemId = null,
    long? ShopId = null);

public sealed record HarvestSaveFetchedMediaRequest(
    long ItemId,
    string? ImageId,
    string? BaseName,
    string? Kind,
    string? DataBase64,
    bool SaveLocal = true,
    bool UploadHub = false,
    bool Force = false,
    string? SourceUrl = null,
    string? ShopeeVideoId = null,
    double? DurationSec = null);

public sealed record HarvestSaveFetchedMediaResultDto(
    bool Ok,
    bool SavedLocal,
    bool SkippedLocal,
    string? LocalPath,
    bool UploadedHub,
    bool HubExisted,
    string? Error);

public sealed record HarvestDownloadVideoRequest(
    long ItemId,
    string VideoUrl,
    string? ShopeeVideoId = null,
    double? DurationSec = null,
    bool Force = false);

public sealed record HarvestDownloadVideoResultDto(
    bool Ok,
    bool SavedLocal,
    bool SkippedLocal,
    string? LocalPath,
    long Bytes,
    string? Error);

public sealed record HarvestFlushOutboxRequest(int? TimeoutMs = null);

public sealed record HarvestResetSheetsRequest(string? WorkbookPath = null, List<string>? SheetKeys = null);

public sealed record HarvestRetrySkippedRequest(string? WorkbookPath = null, List<string>? SheetKeys = null);

public sealed record HarvestClearKeysResultDto(int ClearedDone, int ClearedFailed, int TotalKeys);
