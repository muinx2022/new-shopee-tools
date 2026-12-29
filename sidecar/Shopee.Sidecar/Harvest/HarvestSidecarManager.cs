using System.Net;
using Shopee.Core.Harvest;
using Shopee.Sidecar.Data;
using Shopee.Sidecar.Hub;

namespace Shopee.Sidecar.Harvest;

public sealed record HarvestRecordFailureResultDto(bool Recorded, List<string> Keys);

public sealed record HarvestFlushOutboxResultDto(bool Drained, int Pending, int Failed, string? LastError);

public sealed record HarvestRequeueResultDto(int Requeued);

/// <summary>
/// Orchestrates Stage 5 Harvest sidecar operations: settings, workbook scan &amp; run planning,
/// PDP cleaning &amp; outbox enqueueing, failure tracking, local/Hub media persistence, stats, and flushing.
/// </summary>
public sealed class HarvestSidecarManager : IAsyncDisposable
{
    public const string HarvestOriginalCdnBase = "https://cf.shopee.vn/file/";
    public const long MaxVideoDownloadBytes = 300L * 1024 * 1024;

    private readonly SidecarDb _db;
    private readonly HubSyncClient _hubClient;
    private readonly HarvestOutboxWorker _worker;
    private readonly HarvestKiotProxyService _proxyService;
    private readonly bool _ownsProxyService;
    private readonly HttpClient _videoHttpClient;
    private readonly bool _ownsVideoHttpClient;
    private readonly Func<DateTimeOffset> _clock;
    private readonly Action<string>? _log;

    public HarvestOutboxWorker Worker => _worker;
    public HarvestKiotProxyService ProxyService => _proxyService;

    public HarvestSidecarManager(
        SidecarDb db,
        HubSyncClient hubClient,
        HarvestOutboxWorker? worker = null,
        Func<DateTimeOffset>? clock = null,
        Action<string>? log = null,
        bool startWorker = true,
        HttpClient? videoHttpClient = null,
        HarvestKiotProxyService? proxyService = null)
    {
        _db = db ?? throw new ArgumentNullException(nameof(db));
        _hubClient = hubClient ?? throw new ArgumentNullException(nameof(hubClient));
        _clock = clock ?? (() => DateTimeOffset.UtcNow);
        _log = log;
        _ownsProxyService = proxyService is null;
        _proxyService = proxyService ?? new HarvestKiotProxyService(clock: _clock);
        _ownsVideoHttpClient = videoHttpClient is null;
        _videoHttpClient = videoHttpClient ?? CreateDefaultVideoHttpClient();
        _worker = worker ?? new HarvestOutboxWorker(db, hubClient, log, clock: _clock);
        if (startWorker) _worker.Start();
    }

    public static bool IsAllowedVideoUrl(string? url) => IsAllowedVideoUrl(url, out _);

    public static bool IsAllowedVideoUrl(string? url, out Uri? uri)
    {
        uri = null;
        if (!Uri.TryCreate(url, UriKind.Absolute, out var u) || u.Scheme != Uri.UriSchemeHttps) return false;
        var h = u.Host.ToLowerInvariant();
        if (!(h == "susercontent.com" || h.EndsWith(".susercontent.com", StringComparison.Ordinal)
              || h == "shopee.vn" || h.EndsWith(".shopee.vn", StringComparison.Ordinal)))
        {
            return false;
        }

        uri = u;
        return true;
    }

    private static HttpClient CreateDefaultVideoHttpClient()
    {
        var handler = new SocketsHttpHandler
        {
            UseProxy = false,
            AllowAutoRedirect = true,
            MaxAutomaticRedirections = 3,
            AutomaticDecompression = DecompressionMethods.None,
            ConnectTimeout = TimeSpan.FromSeconds(20),
        };
        var client = new HttpClient(handler, disposeHandler: true)
        {
            Timeout = TimeSpan.FromMinutes(10),
        };
        client.DefaultRequestHeaders.UserAgent.ParseAdd(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36");
        client.DefaultRequestHeaders.Accept.ParseAdd("*/*");
        client.DefaultRequestHeaders.Referrer = new Uri("https://shopee.vn/");
        return client;
    }

    public HarvestSettingsDto GetSettings() => _db.GetHarvestSettings();

    public HarvestSettingsDto SaveSettings(HarvestSettingsDto input) => _db.SaveHarvestSettings(input);

    public async Task<HarvestScanWorkbookResultDto> ScanWorkbookAsync(
        HarvestScanWorkbookRequest? req = null,
        CancellationToken ct = default)
    {
        var settings = _db.GetHarvestSettings();
        var workbookPath = ResolveWorkbookPath(req?.WorkbookPath, settings);
        var maxAgeDays = HarvestPlanning.ClampMaxAgeDays(req?.MaxAgeDays ?? settings.MaxAgeDays);

        var (summaries, _, hubWarning, warnings) = await BuildWorkbookPlanAsync(
            workbookPath, settings, maxAgeDays, filterSheetKeys: null, includeTodoRows: false, ct).ConfigureAwait(false);

        return new HarvestScanWorkbookResultDto(workbookPath, summaries, hubWarning, warnings);
    }

    public async Task<HarvestPlanRunResultDto> PlanRunAsync(
        HarvestPlanRunRequest? req = null,
        CancellationToken ct = default)
    {
        var settings = _db.GetHarvestSettings();
        var workbookPath = ResolveWorkbookPath(req?.WorkbookPath, settings);
        var maxAgeDays = HarvestPlanning.ClampMaxAgeDays(req?.MaxAgeDays ?? settings.MaxAgeDays);
        var runId = string.IsNullOrWhiteSpace(req?.RunId) ? Guid.NewGuid().ToString("N") : req.RunId.Trim();

        HashSet<string>? sheetFilter = null;
        if (req?.SheetKeys is { Count: > 0 })
        {
            sheetFilter = req.SheetKeys
                .Where(k => !string.IsNullOrWhiteSpace(k))
                .Select(k => k.Trim())
                .ToHashSet(StringComparer.Ordinal);
        }

        var (summaries, todoRows, hubWarning, _) = await BuildWorkbookPlanAsync(
            workbookPath, settings, maxAgeDays, sheetFilter, includeTodoRows: true, ct).ConfigureAwait(false);

        return new HarvestPlanRunResultDto(
            RunId: runId,
            WorkbookPath: workbookPath,
            MaxAgeDays: maxAgeDays,
            HubWarning: hubWarning,
            TotalTodo: todoRows.Count,
            TodoRows: todoRows,
            Sheets: summaries);
    }

    public async Task<HarvestSaveItemResultDto> SaveItemAsync(
        HarvestSaveItemRequest req,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(req);
        if (req.RawJson is null)
            throw new SidecarValidationException("rawJson is required.");

        string cleanJson;
        ShopeePdpSummary summary;
        try
        {
            cleanJson = HarvestPayloadCleaner.Clean(req.RawJson);
            summary = ShopeePdpParser.Parse(cleanJson);
        }
        catch (HarvestItemRejectedException ex)
        {
            return new HarvestSaveItemResultDto(
                Ok: false,
                Rejected: true,
                Reason: ex.Message,
                ItemId: 0,
                ShopId: 0,
                Name: null,
                MediaTasks: [],
                QueuedOutbox: false);
        }

        var hash = HarvestPayloadCleaner.Hash(cleanJson);
        var harvestedAt = req.HarvestedAtMs is > 0
            ? DateTimeOffset.FromUnixTimeMilliseconds(req.HarvestedAtMs.Value)
            : _clock();
        var acct = HarvestPayloadCleaner.StripInvalidText(
            string.IsNullOrWhiteSpace(req.AccountId) ? HarvestSource.AccountId : req.AccountId.Trim());
        var sheet = HarvestPayloadCleaner.StripInvalidText(req.Sheet ?? string.Empty);
        var hasSource = !string.IsNullOrWhiteSpace(acct) && !string.IsNullOrWhiteSpace(sheet) && req.RowNumber >= 1;

        var rawSourceLink = req.SourceLink ?? req.Url ?? string.Empty;
        var cleanUrl = HarvestPayloadCleaner.StripInvalidText(
            HarvestLinks.CleanProductUrl(string.IsNullOrWhiteSpace(req.Url) ? rawSourceLink : req.Url));
        var sourceUrl = HarvestPayloadCleaner.StripInvalidText(rawSourceLink);
        if (sourceUrl.Length > HarvestedProductLimits.MaxUrlLength)
        {
            Log($"Dòng {req.RowNumber} ({sheet}): link gốc dài {sourceUrl.Length} > {HarvestedProductLimits.MaxUrlLength} — bỏ sourceUrl.");
            sourceUrl = string.Empty;
        }

        var dto = new HarvestedProductItem(
            ItemId: summary.ItemId,
            ShopId: summary.ShopId,
            Url: cleanUrl,
            Name: summary.Name,
            CatId: summary.CatId,
            CategoryIds: summary.CategoryIds,
            BrandId: summary.BrandId,
            PriceMin: summary.PriceMin,
            PriceMax: summary.PriceMax,
            PriceBeforeDiscount: summary.PriceBeforeDiscount,
            TierCount: summary.TierCount,
            ModelCount: summary.ModelCount,
            ImageUrls: summary.ImageUrls,
            VideoUrls: summary.VideoUrls,
            SizeChartUrl: summary.SizeChartUrl,
            RawJson: null,
            RawHash: hash,
            AccountId: hasSource ? acct : null,
            Sheet: hasSource ? sheet : null,
            RowNo: hasSource ? req.RowNumber : null,
            HarvestedAt: harvestedAt,
            SourceUrl: string.IsNullOrWhiteSpace(sourceUrl) ? null : sourceUrl);

        IReadOnlyList<string> doneKeys = req.RecordDone
            ? HarvestItemKey.ForSaved(rawSourceLink, summary.ItemId, summary.ShopId > 0 ? summary.ShopId : null)
            : [];

        var queued = _db.SaveHarvestItem(
            accountId: acct,
            sheet: sheet,
            rowNo: req.RowNumber,
            itemId: summary.ItemId,
            rawHash: hash,
            harvestedAt: harvestedAt,
            cleanJson: cleanJson,
            dtoWithoutRaw: dto,
            source: req.Source,
            doneKeys: doneKeys,
            nowMsOverride: _clock().ToUnixTimeMilliseconds());

        if (queued) _worker.Nudge();

        var mediaTasks = await BuildMediaTasksAsync(cleanJson, ct).ConfigureAwait(false);
        return new HarvestSaveItemResultDto(
            Ok: true,
            Rejected: false,
            Reason: null,
            ItemId: summary.ItemId,
            ShopId: summary.ShopId,
            Name: summary.Name,
            MediaTasks: mediaTasks,
            QueuedOutbox: queued);
    }

    public HarvestRecordFailureResultDto RecordFailure(HarvestRecordFailureRequest req)
    {
        ArgumentNullException.ThrowIfNull(req);
        var keys = new List<string>();
        if (!string.IsNullOrWhiteSpace(req.Link) && HarvestItemKey.FromLink(req.Link) is { } lk)
            keys.Add(lk);
        if (req.ItemId is > 0 && req.ShopId is > 0)
        {
            var idKey = HarvestItemKey.FromIds(req.ShopId.Value, req.ItemId.Value);
            if (!keys.Contains(idKey, StringComparer.Ordinal)) keys.Add(idKey);
        }

        if (keys.Count == 0)
            throw new SidecarValidationException("link or (shopId, itemId) is required.");

        var written = _db.RecordHarvestFailure(
            keys,
            HarvestPayloadCleaner.StripInvalidText(req.Reason),
            req.RunId,
            _clock().ToUnixTimeMilliseconds());
        return new HarvestRecordFailureResultDto(written > 0, keys);
    }

    public async Task<HarvestSaveFetchedMediaResultDto> SaveFetchedMediaAsync(
        HarvestSaveFetchedMediaRequest req,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(req);
        if (req.ItemId <= 0)
            throw new SidecarValidationException("itemId must be greater than 0.");
        if (string.IsNullOrWhiteSpace(req.DataBase64))
            throw new SidecarValidationException("dataBase64 is required.");

        byte[] bytes;
        try { bytes = Convert.FromBase64String(req.DataBase64); }
        catch (FormatException ex) { throw new SidecarValidationException($"Invalid base64 payload: {ex.Message}"); }

        var settings = _db.GetHarvestSettings();
        var kind = (req.Kind ?? ImageSlot.KindProduct).Trim().ToLowerInvariant();
        var isVideo = kind == "video";

        bool savedLocal = false;
        bool skippedLocal = false;
        string? localPath = null;
        bool uploadedHub = false;
        bool hubExisted = false;
        string? error = null;

        if (req.SaveLocal)
        {
            if (isVideo)
            {
                var res = HarvestMediaSaver.SaveVideo(
                    settings.LocalVideosDir,
                    req.ItemId,
                    bytes,
                    req.SourceUrl,
                    req.ShopeeVideoId,
                    req.DurationSec,
                    _clock(),
                    req.Force);
                savedLocal = res.Saved;
                skippedLocal = res.SkippedExisting;
                localPath = res.Path;
                if (res.Error is not null) error = res.Error;
                else if (res.Saved) _db.IncrementHarvestCounter(SidecarDb.HarvestCounterLocalVideosSaved, 1);
            }
            else
            {
                var baseName = string.IsNullOrWhiteSpace(req.BaseName) ? "p01" : req.BaseName.Trim();
                var res = HarvestMediaSaver.SaveImage(
                    settings.LocalImagesDir,
                    req.ItemId,
                    baseName,
                    bytes,
                    req.Force);
                savedLocal = res.Saved;
                skippedLocal = res.SkippedExisting;
                localPath = res.Path;
                if (res.Error is not null) error = res.Error;
                else if (res.Saved) _db.IncrementHarvestCounter(SidecarDb.HarvestCounterLocalImagesSaved, 1);
            }
        }

        if (!isVideo && req.UploadHub)
        {
            var imageId = (req.ImageId ?? string.Empty).Trim();
            if (!HarvestMediaSaver.IsValidImageId(imageId))
            {
                error = AppendError(error, $"Invalid imageId for Hub upload: '{imageId}'.");
            }
            else
            {
                var hubCfg = _db.GetHubConfigRecord();
                if (string.IsNullOrWhiteSpace(hubCfg.BaseUrl))
                {
                    error = AppendError(error, "Hub Base URL is not configured.");
                }
                else
                {
                    try
                    {
                        var (status, body, errCode) = await _hubClient.PutSourceImageAsync(
                            hubCfg.BaseUrl, hubCfg.ApiToken, imageId, bytes, hubCfg.MachineCode, ct).ConfigureAwait(false);
                        if ((int)status is >= 200 and < 300 && body is not null)
                        {
                            hubExisted = body.Existed;
                            uploadedHub = !body.Existed;
                            if (uploadedHub) _db.IncrementHarvestCounter(SidecarDb.HarvestCounterHubImagesUploaded, 1);
                        }
                        else
                        {
                            error = AppendError(error, $"Hub upload failed (HTTP {(int)status}{(errCode is null ? "" : " " + errCode)}).");
                        }
                    }
                    catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
                    catch (Exception ex)
                    {
                        error = AppendError(error, $"Hub upload failed: {ex.Message}");
                    }
                }
            }
        }

        return new HarvestSaveFetchedMediaResultDto(
            Ok: error is null,
            SavedLocal: savedLocal,
            SkippedLocal: skippedLocal,
            LocalPath: localPath,
            UploadedHub: uploadedHub,
            HubExisted: hubExisted,
            Error: error);
    }

    public async Task<HarvestDownloadVideoResultDto> DownloadVideoAsync(
        HarvestDownloadVideoRequest req,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(req);
        if (req.ItemId <= 0)
            return new HarvestDownloadVideoResultDto(false, false, false, null, 0, "itemId must be greater than 0.");

        var settings = _db.GetHarvestSettings();
        if (string.IsNullOrWhiteSpace(settings.LocalVideosDir))
            return new HarvestDownloadVideoResultDto(false, false, false, null, 0, "localVideosDir is empty.");

        if (!IsAllowedVideoUrl(req.VideoUrl, out var videoUri) || videoUri is null)
            return new HarvestDownloadVideoResultDto(false, false, false, null, 0, $"Video URL host is not allowed: '{req.VideoUrl}'.");

        if (!req.Force && HarvestMediaSaver.FindExistingVideo(settings.LocalVideosDir, req.ItemId) is { } existing)
            return new HarvestDownloadVideoResultDto(true, false, true, existing, 0, null);

        try
        {
            using var httpReq = new HttpRequestMessage(HttpMethod.Get, videoUri);
            using var resp = await _videoHttpClient.SendAsync(httpReq, HttpCompletionOption.ResponseHeadersRead, ct)
                .ConfigureAwait(false);
            if (!resp.IsSuccessStatusCode)
            {
                return new HarvestDownloadVideoResultDto(
                    false, false, false, null, 0,
                    $"CDN trả HTTP {(int)resp.StatusCode} {resp.ReasonPhrase}".Trim());
            }

            var declared = resp.Content.Headers.ContentLength;
            if (declared is > MaxVideoDownloadBytes)
            {
                return new HarvestDownloadVideoResultDto(
                    false, false, false, null, 0,
                    $"Video quá lớn ({declared / 1024 / 1024} MB > {MaxVideoDownloadBytes / 1024 / 1024} MB).");
            }

            await using var net = await resp.Content.ReadAsStreamAsync(ct).ConfigureAwait(false);
            using var ms = new MemoryStream(declared is > 0 and <= 32 * 1024 * 1024 ? (int)declared : 0);
            var buf = new byte[81920];
            long total = 0;
            while (true)
            {
                var n = await net.ReadAsync(buf, ct).ConfigureAwait(false);
                if (n == 0) break;
                total += n;
                if (total > MaxVideoDownloadBytes)
                {
                    return new HarvestDownloadVideoResultDto(
                        false, false, false, null, 0,
                        $"Video quá lớn (> {MaxVideoDownloadBytes / 1024 / 1024} MB).");
                }

                ms.Write(buf, 0, n);
            }

            if (total == 0)
                return new HarvestDownloadVideoResultDto(false, false, false, null, 0, "CDN trả file rỗng.");
            if (declared is { } d && d != total)
                return new HarvestDownloadVideoResultDto(false, false, false, null, 0, $"Tải dở ({total}/{d} byte).");

            var bytes = ms.ToArray();
            if (!ShopeeVideoLimits.LooksLikeMp4(bytes))
                return new HarvestDownloadVideoResultDto(false, false, false, null, 0, "Unsupported video format (expected MP4 ftyp).");

            var saved = HarvestMediaSaver.SaveVideo(
                settings.LocalVideosDir,
                req.ItemId,
                bytes,
                req.VideoUrl,
                req.ShopeeVideoId,
                req.DurationSec,
                _clock(),
                req.Force);
            if (saved.Error is not null)
                return new HarvestDownloadVideoResultDto(false, false, false, saved.Path, 0, saved.Error);

            if (saved.Saved)
            {
                _db.IncrementHarvestCounter(SidecarDb.HarvestCounterLocalVideosSaved, 1);
                return new HarvestDownloadVideoResultDto(true, true, false, saved.Path, bytes.LongLength, null);
            }

            return new HarvestDownloadVideoResultDto(true, false, saved.SkippedExisting, saved.Path, 0, null);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex) when (ex is HttpRequestException or IOException or UnauthorizedAccessException or TaskCanceledException)
        {
            return new HarvestDownloadVideoResultDto(false, false, false, null, 0, ex.Message);
        }
    }

    public async Task<HarvestStatsDto> GetStatsAsync(
        string? accountId = null,
        string? sheet = null,
        CancellationToken ct = default)
    {
        var dbStats = _db.GetHarvestOutboxStats();
        long? hubRows = null;
        long? hubProducts = null;
        string? hubStatsError = null;

        var hubCfg = _db.GetHubConfigRecord();
        if (string.IsNullOrWhiteSpace(hubCfg.BaseUrl))
        {
            hubStatsError = "Hub Base URL is not configured.";
        }
        else
        {
            try
            {
                var remote = await _hubClient.GetHarvestedStatsAsync(
                    hubCfg.BaseUrl, hubCfg.ApiToken, accountId, sheet, hubCfg.MachineCode, ct).ConfigureAwait(false);
                hubRows = remote.Rows;
                hubProducts = remote.Products;
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
            catch (Exception ex)
            {
                hubStatsError = ex.Message;
            }
        }

        return new HarvestStatsDto(
            Pending: dbStats.Pending,
            Failed: dbStats.Failed,
            PushedTotal: dbStats.PushedTotal,
            AppliedTotal: dbStats.AppliedTotal,
            LocalImagesSaved: dbStats.LocalImagesSaved,
            LocalVideosSaved: dbStats.LocalVideosSaved,
            HubImagesUploaded: dbStats.HubImagesUploaded,
            LastError: _worker.LastError,
            HubRows: hubRows,
            HubProducts: hubProducts,
            HubStatsError: hubStatsError);
    }

    public async Task<HarvestFlushOutboxResultDto> FlushOutboxAsync(int? timeoutMs = null, CancellationToken ct = default)
    {
        var timeout = timeoutMs is > 0
            ? TimeSpan.FromMilliseconds(Math.Min(timeoutMs.Value, 120_000))
            : TimeSpan.FromSeconds(15);
        var drained = await _worker.FlushAsync(timeout, ct).ConfigureAwait(false);
        var stats = _db.GetHarvestOutboxStats();
        return new HarvestFlushOutboxResultDto(drained, stats.Pending, stats.Failed, _worker.LastError);
    }

    public HarvestRequeueResultDto RequeueFailed() => new(_worker.RequeueFailed());

    public async Task<HarvestClearKeysResultDto> ResetSheetsAsync(
        HarvestResetSheetsRequest? req = null,
        CancellationToken ct = default)
    {
        var keys = await CollectSheetKeysAsync(req?.WorkbookPath, req?.SheetKeys, ct).ConfigureAwait(false);
        var clearedDone = _db.ClearHarvestDone(keys);
        var clearedFailed = _db.ClearHarvestFailed(keys);
        return new HarvestClearKeysResultDto(clearedDone, clearedFailed, keys.Count);
    }

    public async Task<HarvestClearKeysResultDto> RetrySkippedAsync(
        HarvestRetrySkippedRequest? req = null,
        CancellationToken ct = default)
    {
        var keys = await CollectSheetKeysAsync(req?.WorkbookPath, req?.SheetKeys, ct).ConfigureAwait(false);
        var clearedFailed = _db.ClearHarvestFailed(keys);
        return new HarvestClearKeysResultDto(0, clearedFailed, keys.Count);
    }

    public HarvestAccountsBundleDto GetAccountsBundle()
    {
        var accounts = _db.ListHarvestBuyerAccounts();
        var pool = _db.GetHarvestProxyPoolConfig();
        var (legacyAvailable, legacySummary) = _db.DetectLegacyHarvestSource();
        return new HarvestAccountsBundleDto(accounts, pool, legacyAvailable, legacySummary);
    }

    public async Task<HarvestTestProxiesResultDto> TestProxiesAsync(
        HarvestTestProxiesInput? req = null,
        CancellationToken ct = default)
    {
        var pool = _db.GetHarvestProxyPoolConfig();
        var rawText = req?.RawText ?? pool.RawText;
        var region = req?.Region ?? pool.Region;
        var proxyType = req?.ProxyType ?? pool.ProxyType;
        return await _proxyService.TestProxiesAsync(rawText, region, proxyType, ct).ConfigureAwait(false);
    }

    public async Task<HarvestResolveAccountProxyResultDto> ResolveAccountProxyAsync(
        HarvestResolveAccountProxyInput req,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(req);
        var rows = _db.ListHarvestBuyerAccountRows();
        var acc = rows.FirstOrDefault(r => r.Id == req.AccountId)
            ?? throw new SidecarValidationException($"Harvest account id {req.AccountId} was not found.");
        var pool = _db.GetHarvestProxyPoolConfig();
        return await _proxyService.ResolveForBuyerAccountAsync(
                acc, rows, pool, req.PreferFresh, req.AvoidProxyUrl, ct)
            .ConfigureAwait(false);
    }

    public async Task<HarvestAcquireCheckProxyResultDto> AcquireFreshCheckProxyAsync(
        HarvestAcquireCheckProxyInput? req = null,
        CancellationToken ct = default)
    {
        var rawLines = req?.RawLines ?? [];
        return await _proxyService.AcquireFreshCheckProxyAsync(rawLines, req?.Region, req?.ProxyType, ct)
            .ConfigureAwait(false);
    }

    public async ValueTask DisposeAsync()
    {
        await _worker.DisposeAsync().ConfigureAwait(false);
        if (_ownsProxyService) _proxyService.Dispose();
        if (_ownsVideoHttpClient) _videoHttpClient.Dispose();
    }

    // ── Helpers ───────────────────────────────────────────────────────────────

    private async Task<List<string>> CollectSheetKeysAsync(
        string? workbookPathOverride,
        List<string>? sheetKeys,
        CancellationToken ct)
    {
        var settings = _db.GetHarvestSettings();
        var workbookPath = ResolveWorkbookPath(workbookPathOverride, settings);
        var sheets = await HarvestWorkbookReader.ReadAllSheetsAsync(workbookPath, ct).ConfigureAwait(false);
        HashSet<string>? filter = sheetKeys is { Count: > 0 }
            ? sheetKeys.Where(k => !string.IsNullOrWhiteSpace(k)).Select(k => k.Trim()).ToHashSet(StringComparer.Ordinal)
            : null;

        var keys = new HashSet<string>(StringComparer.Ordinal);
        foreach (var (sheetName, rawRange) in sheets)
        {
            var sheetKey = HarvestSource.SheetKey(workbookPath, sheetName);
            if (filter is not null && !filter.Contains(sheetKey)) continue;

            var restricted = ApplyRange(rawRange, sheetKey, settings);
            foreach (var key in HarvestPlanning.KeysOf(restricted.Links?.Items ?? []))
                keys.Add(key);
        }

        return [.. keys];
    }

    private async Task<(
        List<HarvestSheetSummaryDto> Summaries,
        List<HarvestTodoRowDto> TodoRows,
        string? HubWarning,
        List<string> Warnings)> BuildWorkbookPlanAsync(
        string workbookPath,
        HarvestSettingsDto settings,
        int maxAgeDays,
        HashSet<string>? filterSheetKeys,
        bool includeTodoRows,
        CancellationToken ct)
    {
        var sheets = await HarvestWorkbookReader.ReadAllSheetsAsync(workbookPath, ct).ConfigureAwait(false);
        var uncheckedSet = settings.UncheckedSheetKeys.ToHashSet(StringComparer.Ordinal);
        var done = _db.GetHarvestDoneKeys(HarvestPlanning.DoneSince(_clock(), maxAgeDays));
        var failed = _db.GetHarvestFailedKeys();

        var restrictedSheets = new List<(string SheetKey, string SheetName, HarvestWorkbookRange Range, int FromRow, int ToRow, bool Checked)>();
        var idsToAsk = new HashSet<long>();
        var warnings = new List<string>();

        foreach (var (sheetName, rawRange) in sheets)
        {
            var sheetKey = HarvestSource.SheetKey(workbookPath, sheetName);
            var isChecked = !uncheckedSet.Contains(sheetKey);
            var (fromRow, toRow) = ResolveEffectiveRange(rawRange, sheetKey, settings);
            var restricted = HarvestRowRange.Restrict(rawRange, fromRow, toRow);
            restrictedSheets.Add((sheetKey, sheetName, restricted, fromRow, toRow, isChecked));

            if (rawRange.Info?.Warning(sheetName) is { } warn) warnings.Add(warn);

            var includedForQuery = filterSheetKeys is null ? true : filterSheetKeys.Contains(sheetKey);
            if (includedForQuery)
            {
                foreach (var id in HarvestPlanning.ItemIdsToAsk(restricted.Links?.Items ?? [], done))
                    idsToAsk.Add(id);
            }
        }

        HarvestKnownQuery? query = null;
        var hubCfg = _db.GetHubConfigRecord();
        if (!string.IsNullOrWhiteSpace(hubCfg.BaseUrl))
        {
            query = async (ids, age, token) =>
                await _hubClient.GetHarvestedKnownAsync(hubCfg.BaseUrl, hubCfg.ApiToken, ids, age, hubCfg.MachineCode, token)
                    .ConfigureAwait(false);
        }

        var hubLookup = await HarvestPlanning.AskHubAsync(query, idsToAsk, maxAgeDays, ct).ConfigureAwait(false);
        var hubWarning = hubLookup.Known is null ? hubLookup.Error : null;

        var summaries = new List<HarvestSheetSummaryDto>(restrictedSheets.Count);
        var todoRows = new List<HarvestTodoRowDto>();

        foreach (var (sheetKey, sheetName, restricted, fromRow, toRow, isChecked) in restrictedSheets)
        {
            var rebuilt = HarvestPlanning.Build(restricted, done, failed, hubLookup.Known);
            var totalDataRows = Math.Max(0, restricted.DenseEnd - restricted.DenseStart + 1);
            var linkColName = restricted.Info?.LinkColumnName ?? "A";
            var warning = restricted.Info?.Warning(sheetName);

            summaries.Add(new HarvestSheetSummaryDto(
                SheetKey: sheetKey,
                Sheet: sheetName,
                FromRow: fromRow,
                ToRow: toRow,
                TotalDataRows: totalDataRows,
                DoneRows: rebuilt.DoneRows,
                TodoRows: rebuilt.TodoRows,
                SkippedRows: rebuilt.Skipped.Count,
                LinkColumnName: linkColName,
                Warning: warning,
                Checked: isChecked));

            if (!includeTodoRows) continue;
            var shouldInclude = filterSheetKeys is not null ? filterSheetKeys.Contains(sheetKey) : isChecked;
            if (!shouldInclude) continue;

            var itemsByRow = (restricted.Links?.Items ?? [])
                .ToDictionary(i => i.RowNumber);
            var excelMap = HarvestRowRange.ExcelRowMap(restricted);

            foreach (var (segFrom, segTo) in rebuilt.Remaining)
            {
                for (var r = segFrom; r <= segTo; r++)
                {
                    if (!itemsByRow.TryGetValue(r, out var it)) continue;
                    var key = HarvestItemKey.FromLink(it.Link);
                    var (expectedShopId, expectedItemId) = ParseKeyIds(key);
                    todoRows.Add(new HarvestTodoRowDto(
                        SheetKey: sheetKey,
                        Sheet: sheetName,
                        RowNumber: r,
                        ExcelRowNumber: excelMap(r),
                        Link: it.Link,
                        ItemKey: key,
                        ExpectedItemId: expectedItemId,
                        ExpectedShopId: expectedShopId));
                }
            }
        }

        return (summaries, todoRows, hubWarning, warnings);
    }

    private async Task<List<HarvestMediaFetchTaskDto>> BuildMediaTasksAsync(string cleanJson, CancellationToken ct)
    {
        var settings = _db.GetHarvestSettings();
        if (!settings.AutoSaveMedia && !settings.PushSourceImagesToHub) return [];

        var plan = HarvestMediaPlan.FromJson(cleanJson);
        if (plan is null) return [];

        var validImageSlots = plan.Images.Where(s => s.InvalidReason is null).ToList();
        var hubMissing = new HashSet<string>(StringComparer.Ordinal);
        if (settings.PushSourceImagesToHub && validImageSlots.Count > 0)
        {
            var hubCfg = _db.GetHubConfigRecord();
            if (!string.IsNullOrWhiteSpace(hubCfg.BaseUrl))
            {
                try
                {
                    var ids = validImageSlots.Select(s => s.Id).Distinct(StringComparer.Ordinal).ToList();
                    var missing = await _hubClient.GetMissingSourceImagesAsync(
                        hubCfg.BaseUrl, hubCfg.ApiToken, ids, hubCfg.MachineCode, ct).ConfigureAwait(false);
                    foreach (var id in missing) hubMissing.Add(id);
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
                catch (Exception ex)
                {
                    Log($"Kiểm ảnh thiếu trên Hub lỗi cho SP {plan.ItemId}: {ex.Message}");
                }
            }
        }

        var tasks = new List<HarvestMediaFetchTaskDto>();
        foreach (var slot in validImageSlots)
        {
            var needLocal = settings.AutoSaveMedia
                            && !string.IsNullOrWhiteSpace(settings.LocalImagesDir)
                            && HarvestMediaSaver.FindExistingImage(settings.LocalImagesDir, plan.ItemId, slot.BaseName) is null;
            var needHub = settings.PushSourceImagesToHub && hubMissing.Contains(slot.Id);
            if (!needLocal && !needHub) continue;

            tasks.Add(new HarvestMediaFetchTaskDto(
                ItemId: plan.ItemId,
                ImageId: slot.Id,
                BaseName: slot.BaseName,
                Kind: slot.Kind,
                Url: HarvestOriginalCdnBase + slot.Id,
                NeedLocalSave: needLocal,
                NeedHubUpload: needHub));
        }

        if (settings.AutoSaveMedia
            && !string.IsNullOrWhiteSpace(settings.LocalVideosDir)
            && plan.VideoUrls.Count > 0
            && HarvestMediaSaver.FindExistingVideo(settings.LocalVideosDir, plan.ItemId) is null)
        {
            tasks.Add(new HarvestMediaFetchTaskDto(
                ItemId: plan.ItemId,
                ImageId: plan.VideoId ?? string.Empty,
                BaseName: "video",
                Kind: "video",
                Url: plan.VideoUrls[0],
                NeedLocalSave: true,
                NeedHubUpload: false,
                DurationSec: plan.DurationSec));
        }

        return tasks;
    }

    private static string ResolveWorkbookPath(string? overridePath, HarvestSettingsDto settings)
    {
        var path = (string.IsNullOrWhiteSpace(overridePath) ? settings.WorkbookPath : overridePath).Trim();
        if (string.IsNullOrEmpty(path))
            throw new SidecarValidationException("workbookPath is required.");
        if (!File.Exists(path))
            throw new SidecarValidationException($"Workbook file not found: {path}");
        return path;
    }

    private static (int FromRow, int ToRow) ResolveEffectiveRange(
        HarvestWorkbookRange rawRange,
        string sheetKey,
        HarvestSettingsDto settings)
    {
        if (settings.SheetRanges.TryGetValue(sheetKey, out var cfg) && cfg is not null)
        {
            return (HarvestRowRange.ClampFrom(cfg.FromRow, rawRange.FirstDataRow), HarvestRowRange.ClampTo(cfg.ToRow));
        }

        return (HarvestRowRange.ClampFrom(0, rawRange.FirstDataRow), 0);
    }

    private static HarvestWorkbookRange ApplyRange(HarvestWorkbookRange rawRange, string sheetKey, HarvestSettingsDto settings)
    {
        var (from, to) = ResolveEffectiveRange(rawRange, sheetKey, settings);
        return HarvestRowRange.Restrict(rawRange, from, to);
    }

    private static (long? ShopId, long? ItemId) ParseKeyIds(string? key)
    {
        if (key is null || !key.StartsWith("id:", StringComparison.Ordinal)) return (null, null);
        var dot = key.LastIndexOf('.');
        if (dot <= 3) return (null, null);
        var shopOk = long.TryParse(key.AsSpan(3, dot - 3), out var shopId) && shopId > 0;
        var itemOk = long.TryParse(key.AsSpan(dot + 1), out var itemId) && itemId > 0;
        return (shopOk ? shopId : null, itemOk ? itemId : null);
    }

    private static string AppendError(string? existing, string next) =>
        string.IsNullOrWhiteSpace(existing) ? next : $"{existing} | {next}";

    private void Log(string msg)
    {
        try { _log?.Invoke(msg); } catch { }
    }
}
