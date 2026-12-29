using System.Globalization;
using Shopee.Core.Harvest;
using Shopee.Core.MassUpload.Images;
using Shopee.Core.MassUpload.Video;
using Shopee.Sidecar.Data;
using Shopee.Sidecar.Hub;

namespace Shopee.Sidecar.ProductMan;

/// <summary>
/// Manages Product Man M4 video attachment backend: source sheet inspection/caching, video planning,
/// MD5-tailored MP4 staging, known-video ID store, and per-profile round tracking.
/// </summary>
public sealed class ProductManVideoManager : IDisposable
{
    public static readonly TimeSpan StagedMaxAge = TimeSpan.FromHours(6);

    private readonly SidecarDb _db;
    private readonly HubSyncClient _hubClient;
    private readonly VideoKnownStore _knownStore;
    private readonly VideoSourceProvider _sourceProvider;
    private readonly VideoService _videoService;
    private readonly string _cacheDir;
    private readonly string _stagedDir;
    private readonly Func<DateTimeOffset> _now;
    private readonly SemaphoreSlim _sourceGate = new(1, 1);
    private int _disposed;

    public string CacheDir => _cacheDir;
    public string StagedDir => _stagedDir;

    public ProductManVideoManager(
        SidecarDb db,
        HubSyncClient hubClient,
        UploadStore uploadStore,
        VideoSourceReader? sourceReader = null,
        IHubVideoSource? hubVideos = null,
        Func<IReadOnlyList<long>, CancellationToken, Task<IReadOnlyList<HarvestedItemData>>>? fetchHub = null,
        Func<IReadOnlyList<string>, CancellationToken, Task<IReadOnlyList<ProductSkuRow>>>? hubSkuLookup = null,
        Func<DateTimeOffset>? now = null)
    {
        _db = db ?? throw new ArgumentNullException(nameof(db));
        _hubClient = hubClient ?? throw new ArgumentNullException(nameof(hubClient));
        ArgumentNullException.ThrowIfNull(uploadStore);

        _now = now ?? (() => DateTimeOffset.UtcNow);
        _cacheDir = VideoService.DefaultCacheDir(_db.DataDir);
        _stagedDir = Path.Combine(_db.DataDir, "video-staged");
        _knownStore = new VideoKnownStore(VideoKnownStore.DefaultPath(_db.DataDir), LogStderr);
        _sourceProvider = new VideoSourceProvider(sourceReader, _now, log: LogStderr);

        var initialSettings = _db.GetPmExportSettings();
        _sourceProvider.Configure(initialSettings.VideoSourcePath, initialSettings.VideoSourceSheet);

        var resolvedHubVideos = hubVideos ?? new SidecarHubVideoSource(_db, _hubClient);
        _videoService = new VideoService(
            uploadStore,
            ResolveMediaSettings,
            fetchHub ?? FetchHarvestedByItemsAsync,
            log: LogStderr,
            hubVideos: resolvedHubVideos,
            cacheDir: _cacheDir,
            now: _now,
            hubSkuLookup: hubSkuLookup ?? FindProductsBySkusAsync,
            configuredSource: ct => _sourceProvider.GetStateAsync(ct));

        TryCleanStartupArtifacts();
    }

    public async Task<PmVideoSourceInspectResultDto> InspectSourceAsync(
        string? sourcePath,
        string? sheetName,
        CancellationToken ct = default)
    {
        await _sourceGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var normPath = VideoSourceReader.NormalizeSourceText(sourcePath);
            var normSheet = VideoSourceReader.NormalizeSheetKey(sheetName);
            if (normPath.Length == 0)
            {
                _sourceProvider.Configure(string.Empty, string.Empty);
                return new PmVideoSourceInspectResultDto(
                    Ok: true,
                    SourcePath: string.Empty,
                    Sheets: [],
                    SelectedSheet: string.Empty,
                    Loaded: false,
                    BaseSkuCount: 0,
                    DistinctItemIdCount: 0,
                    RowCount: 0,
                    SummaryText: "Đang để trống — Gắn video sẽ tra theo sổ SKU đã xuất cục bộ và Hub.",
                    Error: null);
            }

            try
            {
                var (sheets, map, sheetError) = await _sourceProvider
                    .InspectAndReloadAsync(normPath, normSheet, ct)
                    .ConfigureAwait(false);

                if (map is not null)
                {
                    return new PmVideoSourceInspectResultDto(
                        Ok: true,
                        SourcePath: normPath,
                        Sheets: sheets.ToList(),
                        SelectedSheet: map.ActualSheetName,
                        Loaded: true,
                        BaseSkuCount: map.BaseSkuCount,
                        DistinctItemIdCount: map.DistinctItemIdCount,
                        RowCount: map.RowCount,
                        SummaryText: map.SummaryText,
                        Error: null);
                }

                if (sheetError is not null)
                {
                    return new PmVideoSourceInspectResultDto(
                        Ok: false,
                        SourcePath: normPath,
                        Sheets: sheets.ToList(),
                        SelectedSheet: normSheet,
                        Loaded: false,
                        BaseSkuCount: 0,
                        DistinctItemIdCount: 0,
                        RowCount: 0,
                        SummaryText: string.Empty,
                        Error: sheetError);
                }

                return new PmVideoSourceInspectResultDto(
                    Ok: true,
                    SourcePath: normPath,
                    Sheets: sheets.ToList(),
                    SelectedSheet: string.Empty,
                    Loaded: false,
                    BaseSkuCount: 0,
                    DistinctItemIdCount: 0,
                    RowCount: 0,
                    SummaryText: $"Nguồn có {sheets.Count} sheet — hãy chọn hoặc nhập tên sheet.",
                    Error: null);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception ex)
            {
                return new PmVideoSourceInspectResultDto(
                    Ok: false,
                    SourcePath: normPath,
                    Sheets: [],
                    SelectedSheet: normSheet,
                    Loaded: false,
                    BaseSkuCount: 0,
                    DistinctItemIdCount: 0,
                    RowCount: 0,
                    SummaryText: string.Empty,
                    Error: ex.Message);
            }
        }
        finally
        {
            _sourceGate.Release();
        }
    }

    public async Task<PmVideoPlanResultDto> PlanAsync(
        long shopId,
        IReadOnlyList<VideoPlanInput> items,
        string? sourcePath,
        string? sourceSheet,
        CancellationToken ct = default)
    {
        if (shopId <= 0)
        {
            throw new SidecarValidationException("shopId must be greater than 0.");
        }

        ArgumentNullException.ThrowIfNull(items);

        await _sourceGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (sourcePath is not null)
            {
                _sourceProvider.Configure(sourcePath, sourceSheet ?? string.Empty);
            }
            else
            {
                var settings = _db.GetPmExportSettings();
                _sourceProvider.Configure(settings.VideoSourcePath, settings.VideoSourceSheet);
            }

            try
            {
                var rows = await _videoService.PlanAsync(shopId, items, ct).ConfigureAwait(false);
                var mapped = rows.Select(r => new PmVideoPlanItemDto(
                    ProductId: r.ProductId,
                    Sku: r.Sku,
                    Status: r.Status,
                    Reason: r.Reason,
                    ItemIdGoc: r.ItemIdGoc,
                    Bytes: r.Bytes,
                    DurationSec: r.DurationSec)).ToList();

                return new PmVideoPlanResultDto(Ok: true, Items: mapped, Error: null);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception ex)
            {
                return new PmVideoPlanResultDto(Ok: false, Items: [], Error: ex.Message);
            }
        }
        finally
        {
            _sourceGate.Release();
        }
    }

    public async Task<PmVideoPrepareFileResultDto> PrepareFileAsync(
        long shopId,
        long itemId,
        long? productId,
        CancellationToken ct = default)
    {
        if (shopId <= 0)
        {
            throw new SidecarValidationException("shopId must be greater than 0.");
        }

        if (itemId <= 0)
        {
            throw new SidecarValidationException("itemId must be greater than 0.");
        }

        CleanStagedFiles();

        var pidValue = productId is > 0 ? productId.Value : 0;
        var pidText = pidValue > 0 ? pidValue.ToString(CultureInfo.InvariantCulture) : null;

        VideoFileResult prepared;
        try
        {
            prepared = await _videoService.PrepareFileAsync(shopId, itemId, ct, pidText).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            return new PmVideoPrepareFileResultDto(Ok: false, FilePath: null, Bytes: null, Reason: ex.Message);
        }

        if (!prepared.Ready || prepared.Content is null)
        {
            return new PmVideoPrepareFileResultDto(
                Ok: false,
                FilePath: null,
                Bytes: null,
                Reason: prepared.Reason ?? VideoReasons.Partial);
        }

        var fileName = string.Create(
            CultureInfo.InvariantCulture,
            $"v-{shopId}-{itemId}-{pidValue}-{Guid.NewGuid():N}.mp4");
        var destPath = Path.Combine(_stagedDir, fileName);

        try
        {
            LocalMediaIo.WriteAtomic(destPath, prepared.Content);
            return new PmVideoPrepareFileResultDto(
                Ok: true,
                FilePath: destPath,
                Bytes: prepared.Content.LongLength,
                Reason: null);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            LogStderr($"không ghi được file video tạm {destPath}: {ex.Message}");
            return new PmVideoPrepareFileResultDto(
                Ok: false,
                FilePath: null,
                Bytes: null,
                Reason: $"Không ghi được file video tạm: {ex.Message}");
        }
    }

    public IReadOnlyList<long> GetKnown(long shopId)
    {
        if (shopId <= 0)
        {
            throw new SidecarValidationException("shopId must be greater than 0.");
        }

        return _knownStore.Get(shopId);
    }

    public int AddKnown(long shopId, IEnumerable<long> ids)
    {
        if (shopId <= 0)
        {
            throw new SidecarValidationException("shopId must be greater than 0.");
        }

        return _knownStore.Add(shopId, ids);
    }

    public List<PmVideoRoundShopDto> GetRound(long profileId) => _db.GetPmVideoRound(profileId);

    public void MarkRoundShop(
        long profileId,
        string rowKey,
        long? shopId,
        string? shopName,
        string status,
        string summary) =>
        _db.UpsertPmVideoRoundShop(profileId, rowKey, shopId, shopName, status, summary);

    public int ResetRound(long profileId) => _db.ResetPmVideoRound(profileId);

    public int CleanStagedFiles()
    {
        if (!Directory.Exists(_stagedDir)) return 0;
        var deleted = 0;
        try
        {
            var cutoff = _now() - StagedMaxAge;
            foreach (var path in Directory.EnumerateFiles(_stagedDir, "v-*.mp4"))
            {
                try
                {
                    var fi = new FileInfo(path);
                    if (new DateTimeOffset(fi.LastWriteTimeUtc, TimeSpan.Zero) < cutoff)
                    {
                        fi.Delete();
                        deleted++;
                    }
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    // Skip files still in use.
                }
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // Best-effort cleanup.
        }

        return deleted;
    }

    private void TryCleanStartupArtifacts()
    {
        try { _videoService.CleanCache(); } catch { }
        CleanStagedFiles();
    }

    private LocalMediaSettings ResolveMediaSettings()
    {
        var settings = _db.GetPmExportSettings();
        var dir = (settings.LocalVideoDirectory ?? string.Empty).Trim();
        if (dir.Length == 0 || !IsUsableDir(dir))
        {
            dir = LocalMediaSettings.DefaultVideosDir;
        }

        return new LocalMediaSettings(LocalMediaSettings.DefaultImagesDir, dir);
    }

    private static bool IsUsableDir(string dir)
    {
        try { return Path.IsPathFullyQualified(dir); }
        catch { return false; }
    }

    private async Task<IReadOnlyList<HarvestedItemData>> FetchHarvestedByItemsAsync(
        IReadOnlyList<long> itemIds,
        CancellationToken ct)
    {
        var cfg = _db.GetHubConfigRecord();
        if (string.IsNullOrWhiteSpace(cfg.BaseUrl))
        {
            throw new InvalidOperationException("Chưa nối Hub.");
        }

        return await _hubClient
            .GetHarvestedByItemsAsync(cfg.BaseUrl, cfg.ApiToken, itemIds, cfg.MachineCode, ct)
            .ConfigureAwait(false);
    }

    private async Task<IReadOnlyList<ProductSkuRow>> FindProductsBySkusAsync(
        IReadOnlyList<string> skus,
        CancellationToken ct)
    {
        var cfg = _db.GetHubConfigRecord();
        if (string.IsNullOrWhiteSpace(cfg.BaseUrl))
        {
            throw new InvalidOperationException("Chưa nối Hub.");
        }

        return await _hubClient
            .FindProductsBySkusAsync(cfg.BaseUrl, cfg.ApiToken, skus, cfg.MachineCode, ct)
            .ConfigureAwait(false);
    }

    private static void LogStderr(string message)
    {
        try
        {
            Console.Error.WriteLine($"[ProductManVideo] {message}");
        }
        catch
        {
            // Logging must never crash video logic.
        }
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) == 0)
        {
            _sourceGate.Dispose();
        }
    }
}
