using System.Globalization;
using System.Net;
using System.Text;
using Shopee.Core.Harvest;
using Shopee.Core.MassUpload;
using Shopee.Core.MassUpload.Export;
using Shopee.Core.MassUpload.Images;
using Shopee.Sidecar.Data;
using Shopee.Sidecar.Hub;

namespace Shopee.Sidecar.ProductMan;

/// <summary>
/// Manages Product Man M2 mass-upload Excel export, upload.db ledger/batches, image prep worker,
/// and Hub source-image storage operations inside the .NET sidecar.
/// </summary>
public sealed class ProductManExportManager : IAsyncDisposable
{
    public const string DeleteAllTypedWord = "XOA";

    private readonly SidecarDb _db;
    private readonly HubSyncClient _hubClient;
    private readonly UploadStore _store;
    private readonly HttpClient _fetch;
    private readonly bool _ownsFetch;
    private readonly ImagePrepWorker _worker;
    private readonly MassUploadExporter _exporter;
    private readonly Func<DateTimeOffset> _clock;

    private readonly object _jobLock = new();
    private readonly SemaphoreSlim _startupGate = new(1, 1);
    private CancellationTokenSource? _activeCts;
    private Task? _activeTask;
    private PmExportJobStatusDto _status = IdleStatus();
    private List<LedgerBlockedBatch> _pendingBlockedBatches = [];
    private bool _interruptedMarked;
    private volatile bool _disposed;

    private readonly object _autoUploadLock = new();
    private AutoUploadSession? _autoUploadSession;

    public UploadStore Store => _store;

    public ProductManExportManager(
        SidecarDb db,
        HubSyncClient hubClient,
        HttpClient? fetchClient = null,
        ImagePrepWorkerOptions? workerOptions = null,
        MassUploadExportOptions? exportOptions = null,
        Func<DateTimeOffset>? clock = null)
    {
        _db = db ?? throw new ArgumentNullException(nameof(db));
        _hubClient = hubClient ?? throw new ArgumentNullException(nameof(hubClient));
        _clock = clock ?? (() => DateTimeOffset.Now);

        var uploadDbPath = Path.Combine(_db.DataDir, "upload.db");
        _store = new UploadStore(uploadDbPath, clock: () => _clock().ToUniversalTime(), log: LogStderr);
        _ownsFetch = fetchClient is null;
        _fetch = fetchClient ?? ImagePrepWorker.CreateFetchClient();
        _worker = new ImagePrepWorker(
            _store,
            GetConfiguredMediaHub,
            _fetch,
            workerOptions,
            log: LogStderr,
            clock: () => _clock().ToUniversalTime());

        _exporter = new MassUploadExporter(
            _store,
            _worker,
            fetch: FetchHarvestedByItemsAsync,
            clock: _clock,
            options: exportOptions,
            log: LogStderr,
            hubLinks: GetHubImageLinksAsync,
            shopeeExisting: GetShopeeExistingAsync,
            hubLinksBatch: GetHubImageLinksBatchAsync);
    }

    public Task<IReadOnlyList<string>> ListWorkbookSheetsAsync(string workbookPath, CancellationToken ct = default)
    {
        var path = (workbookPath ?? string.Empty).Trim();
        if (path.Length == 0)
        {
            throw new SidecarValidationException("workbookPath is required.");
        }

        return Task.Run<IReadOnlyList<string>>(() => HarvestWorkbookReader.ListSheetNames(path), ct);
    }

    public Task<List<PmTemplateInfoDto>> DescribeTemplatesAsync(IReadOnlyList<string> paths, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(paths);
        return Task.Run(() =>
        {
            var results = new List<PmTemplateInfoDto>();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var raw in paths)
            {
                ct.ThrowIfCancellationRequested();
                var p = (raw ?? string.Empty).Trim();
                if (p.Length == 0 || !seen.Add(p)) continue;

                var fileName = Path.GetFileName(p);
                var (templates, errors) = ExportTemplates.Load([p]);
                if (templates.Count == 1 && errors.Count == 0)
                {
                    results.Add(new PmTemplateInfoDto(p, fileName, templates[0].Describe(), Ok: true));
                }
                else
                {
                    var err = errors.Count > 0 ? string.Join(" ", errors) : "Không đọc được file mẫu.";
                    results.Add(new PmTemplateInfoDto(p, fileName, "lỗi: " + err, Ok: false));
                }
            }

            return results;
        }, ct);
    }

    public async Task<PmExistingPreviewDto> PreviewExistingOnShopeeAsync(PmStartExportInput input, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(input);
        ValidateCommonExportInput(input);
        RequireHubConfig();

        var allShops = _db.ListPmExportShops();
        var targets = ResolveTargetShops(allShops, input.TargetShopIds);
        var templates = CleanList(input.TemplatePaths);
        var singleMode = NormalizeMode(input.SheetMode) == "single";
        var isBulk = input.IsBulkMode || targets.Count > 1;

        if (!isBulk)
        {
            var shop = targets[0];
            var sheet = await ResolveSheetForShopAsync(shop, input, singleMode, workbookSheets: null, ct).ConfigureAwait(false);
            if (sheet is null)
            {
                throw new SidecarValidationException(
                    $"Không tìm thấy sheet khớp cho {DisplayNameOf(shop)} trong {Path.GetFileName(input.WorkbookPath)}.");
            }

            var req = BuildExportRequest(
                batchId: "preview",
                shop: shop,
                allShops: allShops,
                effectiveLabel: DisplayNameOf(shop),
                input: input,
                sheet: sheet,
                templates: templates,
                ignoreTemplateShopId: false,
                preloadedSource: null);

            var pv = await _exporter.CountExistingOnShopeeAsync(req, ct).ConfigureAwait(false);
            return new PmExistingPreviewDto(pv.Count, pv.SourceItems, pv.HubError);
        }

        IReadOnlyList<string> sheets = singleMode
            ? []
            : await ListWorkbookSheetsAsync(input.WorkbookPath, ct).ConfigureAwait(false);

        var plan = new List<(PmExportShopDto Shop, string Sheet)>();
        foreach (var shop in targets)
        {
            var sheet = ResolveSheetFromList(shop, input, singleMode, sheets);
            if (sheet is not null) plan.Add((shop, sheet));
        }

        if (plan.Count == 0)
        {
            return new PmExistingPreviewDto(0, 0, null);
        }

        var distinctSheets = plan.Select(p => p.Sheet).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        var preloaded = await ExportSourceReader.ReadManyAsync(
            input.WorkbookPath.Trim(),
            distinctSheets,
            input.FromRow,
            input.ToRow,
            ct,
            allowDuplicateLinks: input.AllowDuplicateLinks).ConfigureAwait(false);

        var totalCount = 0;
        var totalSource = 0;
        var hubErrors = new List<string>();
        foreach (var (shop, sheet) in plan)
        {
            if (!preloaded.TryGetValue(sheet, out var readRes) || readRes.Source is null) continue;
            var req = BuildExportRequest(
                batchId: "preview",
                shop: shop,
                allShops: allShops,
                effectiveLabel: DisplayNameOf(shop),
                input: input,
                sheet: sheet,
                templates: templates,
                ignoreTemplateShopId: true,
                preloadedSource: readRes.Source);

            var pv = await _exporter.CountExistingOnShopeeAsync(req, ct).ConfigureAwait(false);
            totalCount += pv.Count;
            totalSource += pv.SourceItems;
            if (!string.IsNullOrWhiteSpace(pv.HubError) && !hubErrors.Contains(pv.HubError, StringComparer.Ordinal))
            {
                hubErrors.Add(pv.HubError);
            }
        }

        return new PmExistingPreviewDto(totalCount, totalSource, hubErrors.Count > 0 ? string.Join("; ", hubErrors) : null);
    }

    public (bool Started, string JobId) StartExport(PmStartExportInput input)
    {
        ArgumentNullException.ThrowIfNull(input);
        ValidateCommonExportInput(input);
        RequireHubConfig();

        var allShops = _db.ListPmExportShops();
        var targets = ResolveTargetShops(allShops, input.TargetShopIds);
        var templates = CleanList(input.TemplatePaths);
        if (templates.Count == 0)
        {
            throw new SidecarValidationException("Chưa chọn file mẫu nào.");
        }

        if (string.IsNullOrWhiteSpace(input.SizeChartImagePath))
        {
            throw new SidecarValidationException("Chưa chọn ảnh bảng size.");
        }

        if (string.IsNullOrWhiteSpace(input.ExportDirectory))
        {
            throw new SidecarValidationException("Chưa chọn thư mục xuất file.");
        }

        var jobId = $"{_clock():yyyyMMdd-HHmmss}-{Guid.NewGuid().ToString("N")[..6]}";
        var isBulk = input.IsBulkMode || targets.Count > 1;
        CancellationTokenSource cts;
        List<LedgerBlockedBatch> blockedToUnblock = [];

        lock (_jobLock)
        {
            if (_disposed)
            {
                throw new InvalidOperationException("Export manager is shutting down.");
            }

            if (string.Equals(_status.State, "running", StringComparison.Ordinal))
            {
                throw new SidecarValidationException("Đang có lượt xuất khác chạy — chờ xong hoặc bấm Huỷ.");
            }

            if (input.UnblockLedgerFirst && _pendingBlockedBatches.Count > 0)
            {
                blockedToUnblock = _pendingBlockedBatches.ToList();
                _pendingBlockedBatches.Clear();
            }
            else if (!input.ReplaceLedgerBatches)
            {
                _pendingBlockedBatches.Clear();
            }

            cts = new CancellationTokenSource();
            _activeCts = cts;
            _status = new PmExportJobStatusDto(
                JobId: jobId,
                State: "running",
                StepText: "Chuẩn bị",
                Percent: 0,
                StatusText: isBulk
                    ? $"Chuẩn bị xuất hàng loạt cho {targets.Count} shop…"
                    : $"Đang xuất cho {DisplayNameOf(targets[0])}…",
                ResultText: string.Empty,
                Files: [],
                LastExportFolder: _status.LastExportFolder,
                ExportedShopIds: [],
                PendingConfirm: null);

            _activeTask = Task.Run(() => RunExportJobAsync(jobId, input, allShops, targets, templates, isBulk, blockedToUnblock, cts));
        }

        return (true, jobId);
    }

    public PmExportJobStatusDto GetExportStatus()
    {
        lock (_jobLock)
        {
            return _status with
            {
                Files = _status.Files.ToList(),
                ExportedShopIds = _status.ExportedShopIds.ToList(),
                PendingConfirm = _status.PendingConfirm is null
                    ? null
                    : _status.PendingConfirm with
                    {
                        BlockedBatchIds = _status.PendingConfirm.BlockedBatchIds?.ToList(),
                    },
            };
        }
    }

    public bool CancelExport()
    {
        CancellationTokenSource? cts;
        lock (_jobLock)
        {
            cts = _activeCts;
            if (!string.Equals(_status.State, "running", StringComparison.Ordinal) || cts is null)
            {
                return false;
            }

            _status = _status with { StatusText = "Đang huỷ…" };
        }

        try
        {
            cts.Cancel();
            return true;
        }
        catch (ObjectDisposedException)
        {
            return false;
        }
    }

    public async Task<(int Count, string Message)> RetryFailedImagesAsync(long discoveredShopId, CancellationToken ct = default)
    {
        if (discoveredShopId <= 0)
        {
            throw new SidecarValidationException("discoveredShopId must be greater than 0.");
        }

        var shop = _db.ListPmExportShops().FirstOrDefault(s => s.DiscoveredShopId == discoveredShopId)
            ?? throw new SidecarValidationException($"Discovered shop id {discoveredShopId} was not found.");

        var count = await _store.RetryFailedAsync(shop.ImageKey, ct).ConfigureAwait(false);
        var label = DisplayNameOf(shop);
        var message = count == 0
            ? $"{label}: không có ảnh lỗi nào."
            : $"{label}: đưa {count} ảnh lỗi về chờ làm lại — bấm Xuất xlsx để thử lại.";
        return (count, message);
    }

    public async Task<List<PmExportBatchDto>> ListBatchesAsync(CancellationToken ct = default)
    {
        await EnsureInterruptedMarkedAsync(ct).ConfigureAwait(false);
        var batches = await _store.ListBatchesAsync(ct: ct).ConfigureAwait(false);
        var now = _clock();
        return batches.Select(b => ToBatchDto(b, now)).ToList();
    }

    public async Task<PmBatchClearResultDto> ClearBatchAsync(string batchId, CancellationToken ct = default)
    {
        var id = (batchId ?? string.Empty).Trim();
        if (id.Length == 0)
        {
            throw new SidecarValidationException("batchId is required.");
        }

        EnsureNotExporting();
        var hub = RequireMediaHub();
        var r = await _store.ClearBatchAsync(id, hub, ct).ConfigureAwait(false);
        var message = $"Lượt {id}: đã xoá {r.Deleted} ảnh"
            + (r.SharedKept > 0 ? $", giữ {r.SharedKept} ảnh lượt khác còn dùng" : "")
            + (r.SizeChartKept > 0 ? ", giữ ảnh bảng size dùng chung (Hub tự xoá khi hết hạn)" : "")
            + (r.Failed > 0 ? $", HỤT {r.Failed} ảnh (Hub không trả lời) — bấm xoá lại sau" : "")
            + ".";
        return new PmBatchClearResultDto(r.Deleted, r.SharedKept, r.SizeChartKept, r.Failed, message);
    }

    public async Task<(int TotalBatches, int OkBatches, int ErrorBatches, int Deleted, int Failed, string Message)> ClearAllBatchesAsync(
        CancellationToken ct = default)
    {
        EnsureNotExporting();
        var hub = RequireMediaHub();
        var batches = await _store.ListBatchesAsync(ct: ct).ConfigureAwait(false);
        var targets = batches.Where(b => b.ClearedAt is null).ToList();
        if (targets.Count == 0)
        {
            return (0, 0, 0, 0, 0, "Không có lượt nào còn ảnh tạm chưa xoá.");
        }

        int okBatches = 0, errorBatches = 0, totalDeleted = 0, totalSizeCharts = 0, totalFailed = 0;
        foreach (var b in targets)
        {
            ct.ThrowIfCancellationRequested();
            try
            {
                var r = await _store.ClearBatchAsync(b.BatchId, hub, ct).ConfigureAwait(false);
                okBatches++;
                totalDeleted += r.Deleted;
                totalSizeCharts += r.SizeChartKept;
                totalFailed += r.Failed;
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception ex)
            {
                errorBatches++;
                LogStderr($"Không xoá được ảnh của lượt {b.BatchId}: {ex.Message}");
            }
        }

        var message = $"Đã xoá tất cả ảnh tạm ({okBatches}/{targets.Count} lượt): xoá {totalDeleted:N0} ảnh"
            + (totalSizeCharts > 0 ? ", giữ ảnh bảng size dùng chung (Hub tự xoá khi hết hạn)" : "")
            + (totalFailed > 0 ? $", HỤT {totalFailed:N0} ảnh (Hub không trả lời) — bấm xoá lại sau" : "")
            + (errorBatches > 0 ? $", lỗi {errorBatches} lượt" : "")
            + ".";
        return (targets.Count, okBatches, errorBatches, totalDeleted, totalFailed, message);
    }

    public async Task<PmUnblockPreviewDto> PreviewUnblockBatchAsync(string batchId, CancellationToken ct = default)
    {
        var id = (batchId ?? string.Empty).Trim();
        if (id.Length == 0)
        {
            throw new SidecarValidationException("batchId is required.");
        }

        var skuCount = await _store.CountExportedSkusOfBatchAsync(id, ct).ConfigureAwait(false);
        if (skuCount == 0)
        {
            return new PmUnblockPreviewDto(
                SkuCount: 0,
                Total: 0,
                SeenOnShopee: 0,
                InOtherBatches: 0,
                Unblocked: 0,
                NotSyncedSinceExport: false,
                HubError: null,
                Message: $"Lượt {id}: không có SKU nào trong sổ SKU đã xuất.");
        }

        var batch = (await _store.ListBatchesAsync(int.MaxValue, ct).ConfigureAwait(false)).FirstOrDefault(b => b.BatchId == id);
        var allShops = _db.ListPmExportShops();
        var matchingShop = batch is null ? null : allShops.FirstOrDefault(s => string.Equals(s.ImageKey, batch.ShopKey, StringComparison.Ordinal));
        var linkedShopId = matchingShop?.ShopId;
        var shopKeys = linkedShopId is > 0
            ? allShops.Where(s => s.ShopId == linkedShopId).Select(s => s.ImageKey).Concat(batch is null ? [] : [batch.ShopKey]).Distinct(StringComparer.Ordinal).ToList()
            : batch is null ? [] : new List<string> { batch.ShopKey };

        var pv = await _exporter.PreviewUnblockBatchAsync(id, linkedShopId, shopKeys, ct).ConfigureAwait(false);
        var sb = new StringBuilder();
        sb.Append(CultureInfo.InvariantCulture, $"Lượt {id}: gỡ {skuCount} SKU khỏi sổ SKU đã xuất?\n\n");
        if (pv.HubError is { } he)
        {
            sb.Append(CultureInfo.InvariantCulture, $"Không hỏi được Hub ({he}) — chưa biết SKU nào đã thấy trên Shopee.\n");
        }
        else
        {
            sb.Append(CultureInfo.InvariantCulture, $"{pv.SeenOnShopee}/{pv.Total} SKU của lượt đã thấy trên Shopee (vẫn bị chặn theo Hub).\n");
        }

        if (pv.InOtherBatches > 0)
        {
            sb.Append(CultureInfo.InvariantCulture, $"{pv.InOtherBatches} SKU còn nằm ở lượt khác trong sổ — vẫn bị chặn theo lượt đó.\n");
        }

        sb.Append(CultureInfo.InvariantCulture, $"Số SKU THỰC SỰ được mở chặn: {pv.Unblocked}/{pv.Total}.\n");
        if (pv.NotSyncedSinceExport)
        {
            sb.Append("\n!!! CHƯA ĐỒNG BỘ SAU KHI XUẤT LƯỢT NÀY (hoặc chưa gắn / chưa đồng bộ shop) — nếu đã đẩy MỘT PHẦN file thì đồng bộ trước rồi mới gỡ, kẻo SP đã đẩy bị xuất lại (đăng trùng).\n");
        }

        sb.Append("\nChỉ làm khi file của lượt này KHÔNG được đẩy lên Shopee (đã bỏ / đã xoá). Gỡ xong, các SP không còn bị chặn sẽ được xuất lại — nếu file đã đẩy rồi thì sẽ ĐĂNG TRÙNG.");

        return new PmUnblockPreviewDto(
            SkuCount: skuCount,
            Total: pv.Total,
            SeenOnShopee: pv.SeenOnShopee,
            InOtherBatches: pv.InOtherBatches,
            Unblocked: pv.Unblocked,
            NotSyncedSinceExport: pv.NotSyncedSinceExport,
            HubError: pv.HubError,
            Message: sb.ToString());
    }

    public async Task<(int DeletedSkus, string Message)> UnblockBatchAsync(string batchId, CancellationToken ct = default)
    {
        var id = (batchId ?? string.Empty).Trim();
        if (id.Length == 0)
        {
            throw new SidecarValidationException("batchId is required.");
        }

        EnsureNotExporting();
        var deleted = await _store.DeleteExportedSkusOfBatchAsync(id, ct).ConfigureAwait(false);
        var message = $"Lượt {id}: đã gỡ {deleted} SKU khỏi sổ — các SP đó xuất lại được.";
        return (deleted, message);
    }

    public async Task<PmHubStorageStatsDto> GetHubStorageAsync(CancellationToken ct = default)
    {
        var cfg = RequireHubConfig();
        var stats = await _hubClient.GetSourceImageStatsAsync(cfg.BaseUrl, cfg.ApiToken, cfg.MachineCode, ct).ConfigureAwait(false);
        var localBatches = await _store.CountBatchesUsingHubSourcesAsync(ct).ConfigureAwait(false);
        return new PmHubStorageStatsDto(
            DiskTotalBytes: stats.DiskTotalBytes,
            DiskFreeBytes: stats.DiskFreeBytes,
            SourceCount: stats.SourceCount,
            SourceBytes: stats.SourceBytes,
            SourceMaxBytes: stats.SourceMaxBytes,
            MediaCount: stats.MediaCount,
            MediaBytes: stats.MediaBytes,
            MediaMaxBytes: stats.MediaMaxBytes,
            LocalBatchesUsingHubSources: localBatches);
    }

    public async Task<(long Deleted, long Remaining, long FreedBytes, int MarkedBatches, string Message)> DeleteAllSourceImagesAsync(
        string confirmWord, CancellationToken ct = default)
    {
        if (!string.Equals(confirmWord, DeleteAllTypedWord, StringComparison.Ordinal))
        {
            throw new SidecarValidationException($"Phải gõ đúng '{DeleteAllTypedWord}' để xác nhận xoá sạch kho ảnh gốc.");
        }

        EnsureNotExporting();
        var cfg = RequireHubConfig();
        var r = await _hubClient.DeleteAllSourceImagesAsync(cfg.BaseUrl, cfg.ApiToken, cfg.MachineCode, ct).ConfigureAwait(false);
        var marked = 0;
        if (r.Deleted > 0 || r.Remaining == 0)
        {
            marked = await _store.MarkHubSourcesDeletedAsync(_clock(), ct).ConfigureAwait(false);
        }

        var message = r.Remaining == 0
            ? $"Đã xoá {r.Deleted:N0} ảnh ({FormatBytes(r.FreedBytes)}). Hub còn 0 ảnh gốc."
            : $"Đã xoá {r.Deleted:N0} ảnh nhưng Hub còn {r.Remaining:N0} ảnh gốc chưa xoá được — bấm xoá lại.";
        return (r.Deleted, r.Remaining, r.FreedBytes, marked, message);
    }

    public async Task<PmAutoUploadPrepareResultDto> PrepareAutoUploadAsync(
        PmAutoUploadPrepareInput input,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(input);
        EnsureNotExporting();
        RequireHubConfig();

        var settings = _db.GetPmExportSettings();
        var exportDir = (settings.ExportDirectory ?? string.Empty).Trim();
        if (exportDir.Length == 0)
        {
            throw new SidecarValidationException("Chưa chọn thư mục xuất file.");
        }

        var sizeChartPath = (settings.SizeChartImagePath ?? string.Empty).Trim();
        if (sizeChartPath.Length == 0 || !File.Exists(sizeChartPath))
        {
            throw new SidecarValidationException("Ảnh bảng size chưa chọn hoặc không tồn tại.");
        }

        var workbookPath = HarvestWorkbookReader.ResolveWorkbookPath(input.WorkbookPath);
        if (workbookPath.Length == 0 || !File.Exists(workbookPath))
        {
            throw new SidecarValidationException("File Excel nguồn chưa chọn hoặc không tồn tại.");
        }

        var distinctSheets = CleanList(input.Sheets);
        if (distinctSheets.Count == 0)
        {
            throw new SidecarValidationException("sheets must contain at least one sheet.");
        }

        if (input.FromRow < 0 || input.ToRow < 0)
        {
            throw new SidecarValidationException("Dải dòng phải >= 0.");
        }

        if (input.ToRow > 0 && input.ToRow < input.FromRow)
        {
            throw new SidecarValidationException($"Dải dòng sai: đến dòng {input.ToRow} < từ dòng {input.FromRow}.");
        }

        var preloaded = await ExportSourceReader.ReadManyAsync(
            workbookPath,
            distinctSheets,
            input.FromRow,
            input.ToRow,
            ct,
            allowDuplicateLinks: input.AllowDuplicateLinks).ConfigureAwait(false);

        var sheetErrors = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var (sheetName, readResult) in preloaded)
        {
            if (!string.IsNullOrWhiteSpace(readResult.Error))
            {
                sheetErrors[sheetName] = readResult.Error;
            }
        }

        var sessionId = $"au-{_clock():yyyyMMdd-HHmmss}-{Guid.NewGuid().ToString("N")[..8]}";
        var nextSession = new AutoUploadSession(
            sessionId,
            workbookPath,
            input.FromRow,
            input.ToRow,
            input.AllowDuplicateLinks,
            preloaded);

        AutoUploadSession? previous;
        lock (_autoUploadLock)
        {
            if (_disposed)
            {
                nextSession.CancelAndDispose();
                throw new InvalidOperationException("Export manager is shutting down.");
            }

            previous = _autoUploadSession;
            _autoUploadSession = nextSession;
        }

        previous?.CancelAndDispose();

        return new PmAutoUploadPrepareResultDto(
            SessionId: sessionId,
            ExportDirectory: exportDir,
            SizeChartImagePath: sizeChartPath,
            SkipMissingHubImages: settings.SkipMissingHubImages,
            SheetErrors: sheetErrors);
    }

    public async Task<PmAutoUploadExportShopResultDto> ExportAutoUploadShopAsync(
        PmAutoUploadExportShopInput input,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(input);
        EnsureNotExporting();

        var sessionId = (input.SessionId ?? string.Empty).Trim();
        if (sessionId.Length == 0)
        {
            throw new SidecarValidationException("sessionId is required.");
        }

        AutoUploadSession? session;
        lock (_autoUploadLock)
        {
            session = _autoUploadSession is not null
                && string.Equals(_autoUploadSession.SessionId, sessionId, StringComparison.Ordinal)
                && _autoUploadSession.TryAcquire()
                ? _autoUploadSession
                : null;
        }

        if (session is null)
        {
            throw new SidecarValidationException($"Auto-upload session '{sessionId}' was not found or has expired.");
        }

        try
        {
            if (input.DiscoveredShopId <= 0)
            {
                throw new SidecarValidationException("discoveredShopId must be greater than 0.");
            }

            if (input.StockPerVariation is < 0 or > SellerDefaults.MaxStock)
            {
                throw new SidecarValidationException($"Tồn kho mỗi phân loại phải trong 0–{SellerDefaults.MaxStock:N0}.");
            }

            var sheet = (input.Sheet ?? string.Empty).Trim();
            if (sheet.Length == 0)
            {
                throw new SidecarValidationException("sheet is required.");
            }

            var templatePath = (input.TemplatePath ?? string.Empty).Trim();
            if (templatePath.Length == 0 || !File.Exists(templatePath))
            {
                throw new SidecarValidationException("File mẫu chưa chọn hoặc không tồn tại.");
            }

            var allShops = _db.ListPmExportShops();
            var shop = allShops.FirstOrDefault(s => s.DiscoveredShopId == input.DiscoveredShopId)
                ?? throw new SidecarValidationException($"Discovered shop id {input.DiscoveredShopId} was not found.");

            var settings = _db.GetPmExportSettings();
            var exportDir = (settings.ExportDirectory ?? string.Empty).Trim();
            if (exportDir.Length == 0)
            {
                throw new SidecarValidationException("Chưa chọn thư mục xuất file.");
            }

            var sizeChartPath = (settings.SizeChartImagePath ?? string.Empty).Trim();
            if (sizeChartPath.Length == 0 || !File.Exists(sizeChartPath))
            {
                throw new SidecarValidationException("Ảnh bảng size chưa chọn hoặc không tồn tại.");
            }

            if (!session.Preloaded.TryGetValue(sheet, out var readRes))
            {
                return new PmAutoUploadExportShopResultDto(false, [], 0, false, $"Sheet '{sheet}' không có trong phiên chuẩn bị.");
            }

            if (!string.IsNullOrWhiteSpace(readRes.Error))
            {
                return new PmAutoUploadExportShopResultDto(false, [], 0, false, readRes.Error);
            }

            if (readRes.Source is null)
            {
                return new PmAutoUploadExportShopResultDto(false, [], 0, false, $"Sheet '{sheet}' không có dữ liệu nguồn hợp lệ.");
            }

            using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(ct, session.Cts.Token);
            var linkedCt = linkedCts.Token;

            var defaults = new SellerDefaults
            {
                StockPerVariation = input.StockPerVariation,
                WeightGrams = shop.WeightGrams,
                LengthCm = shop.LengthCm,
                WidthCm = shop.WidthCm,
                HeightCm = shop.HeightCm,
            };

            long? effectiveShopId = input.VerifiedShopeeShopId is > 0
                ? input.VerifiedShopeeShopId
                : shop.ShopId;

            var shopKeysOfShopeeShop = effectiveShopId is > 0
                ? allShops
                    .Where(s => s.ShopId == effectiveShopId.Value)
                    .Select(s => s.ImageKey)
                    .Append(shop.ImageKey)
                    .Distinct(StringComparer.Ordinal)
                    .ToList()
                : null;

            var label = DisplayNameOf(shop);
            var batchId = $"{_clock():yyyyMMdd-HHmmss}-{Guid.NewGuid().ToString("N")[..6]}";
            var attempt = new MassUploadExportRequest(
                BatchId: batchId,
                ShopKey: shop.ImageKey,
                ShopLabel: label,
                WorkbookPath: session.WorkbookPath,
                Sheet: sheet,
                FromRow: session.FromRow,
                ToRow: session.ToRow,
                TemplatePaths: [templatePath],
                SizeChartImagePath: sizeChartPath,
                Defaults: defaults,
                OutputDirectory: exportDir,
                AllowTemplateShopChange: true,
                MissingHubImages: settings.SkipMissingHubImages ? MissingHubImagePolicy.SkipProduct : MissingHubImagePolicy.DownloadFromCdn,
                ShopeeShopId: effectiveShopId,
                ExportExistingOnShopee: false,
                SkipShopeeCheckOnHubError: false,
                ShopKeysOfShopeeShop: shopKeysOfShopeeShop,
                AllowTemplateShopeeShopMismatch: true,
                AllowUnsyncedShopee: true,
                DropOutOfStock: input.DropOutOfStock,
                ReplaceLedgerBatches: false,
                IgnoreTemplateShopId: false,
                PreloadedSource: readRes.Source,
                AllowDuplicateLinks: input.AllowDuplicateLinks);

            var ledgerWarnings = new List<string>();
            MassUploadExportResult result;
            try
            {
                while (true)
                {
                    try
                    {
                        result = await _exporter.RunAsync(attempt, progress: null, linkedCt).ConfigureAwait(false);
                        break;
                    }
                    catch (LedgerBlockedException ledger) when (!attempt.ReplaceLedgerBatches)
                    {
                        linkedCt.ThrowIfCancellationRequested();
                        await UnblockBatchesAndDeleteFilesAsync(ledger.Batches, ledgerWarnings, linkedCt).ConfigureAwait(false);
                        attempt = attempt with { ReplaceLedgerBatches = true };
                    }
                }
            }
            catch (OperationCanceledException) when (linkedCt.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception ex) when (ex is MassUploadExportException or ShopeeDuplicateCheckException)
            {
                return new PmAutoUploadExportShopResultDto(false, [], 0, false, ex.Message);
            }

            var summary = FormatSingleSummary(label, result);
            if (ledgerWarnings.Count > 0)
            {
                summary += " CẢNH BÁO: " + string.Join(" ", ledgerWarnings);
            }

            if (result.Files.Count == 0)
            {
                return new PmAutoUploadExportShopResultDto(
                    Ok: true,
                    Files: [],
                    ExportedItems: result.ExportedItems,
                    NothingToUpload: true,
                    Summary: summary);
            }

            return new PmAutoUploadExportShopResultDto(
                Ok: true,
                Files: result.Files.ToList(),
                ExportedItems: result.ExportedItems,
                NothingToUpload: false,
                Summary: summary);
        }
        finally
        {
            session.Release();
        }
    }

    public void CancelAutoUploadSession(string? sessionId)
    {
        var normalized = (sessionId ?? string.Empty).Trim();
        AutoUploadSession? target = null;
        lock (_autoUploadLock)
        {
            if (_autoUploadSession is null)
            {
                return;
            }

            if (normalized.Length == 0 || string.Equals(_autoUploadSession.SessionId, normalized, StringComparison.Ordinal))
            {
                target = _autoUploadSession;
                _autoUploadSession = null;
            }
        }

        target?.CancelAndDispose();
    }

    public async ValueTask DisposeAsync()
    {
        Task? task;
        CancellationTokenSource? cts;
        lock (_jobLock)
        {
            if (_disposed) return;
            _disposed = true;
            cts = _activeCts;
            task = _activeTask;
        }

        CancelAutoUploadSession(null);

        try { cts?.Cancel(); } catch (ObjectDisposedException) { }

        if (task is not null)
        {
            try
            {
                await task.WaitAsync(TimeSpan.FromSeconds(5)).ConfigureAwait(false);
            }
            catch
            {
                // Ignore cancellation / timeout during sidecar shutdown.
            }
        }

        await _worker.StopAsync().ConfigureAwait(false);
        if (_ownsFetch)
        {
            _fetch.Dispose();
        }

        _store.Dispose();
        _startupGate.Dispose();
        cts?.Dispose();
    }

    private async Task RunExportJobAsync(
        string jobId,
        PmStartExportInput input,
        List<PmExportShopDto> allShops,
        List<PmExportShopDto> targets,
        List<string> templates,
        bool isBulk,
        List<LedgerBlockedBatch> blockedToUnblock,
        CancellationTokenSource cts)
    {
        var ct = cts.Token;
        try
        {
            await EnsureInterruptedMarkedAsync(ct).ConfigureAwait(false);
            if (!isBulk)
            {
                await RunSingleShopJobAsync(jobId, input, allShops, targets[0], templates, blockedToUnblock, ct).ConfigureAwait(false);
            }
            else
            {
                await RunBulkJobAsync(jobId, input, allShops, targets, templates, ct).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            UpdateJob(jobId, s => s with
            {
                State = "cancelled",
                StepText = "Đã huỷ",
                StatusText = "Đã huỷ — không để lại file nào. Ảnh đã đưa lên Hub ghi theo lượt, xoá ở mục \"Ảnh tạm theo lượt\".",
                PendingConfirm = null,
            });
        }
        catch (Exception ex)
        {
            LogStderr($"[xuất] Lỗi job {jobId}: {ex}");
            UpdateJob(jobId, s => s with
            {
                State = "failed",
                StepText = "Lỗi",
                StatusText = ex is MassUploadExportException ? "Không xuất: " + ex.Message : "Lỗi: " + ex.Message,
                PendingConfirm = null,
            });
        }
        finally
        {
            lock (_jobLock)
            {
                if (ReferenceEquals(_activeCts, cts))
                {
                    _activeCts = null;
                    _activeTask = null;
                }
            }

            cts.Dispose();
        }
    }

    private async Task RunSingleShopJobAsync(
        string jobId,
        PmStartExportInput input,
        List<PmExportShopDto> allShops,
        PmExportShopDto shop,
        List<string> templates,
        List<LedgerBlockedBatch> blockedToUnblock,
        CancellationToken ct)
    {
        var shopLabel = DisplayNameOf(shop);
        var singleMode = NormalizeMode(input.SheetMode) == "single";
        var sheet = await ResolveSheetForShopAsync(shop, input, singleMode, workbookSheets: null, ct).ConfigureAwait(false);
        if (sheet is null)
        {
            UpdateJob(jobId, s => s with
            {
                State = "failed",
                StepText = "Lỗi",
                StatusText = $"Không xuất — không tìm thấy sheet trùng tên cho {shopLabel} trong {Path.GetFileName(input.WorkbookPath)}.",
                PendingConfirm = null,
            });
            return;
        }

        var ledgerWarnings = new List<string>();
        if (input.UnblockLedgerFirst && blockedToUnblock.Count > 0)
        {
            await UnblockBatchesAndDeleteFilesAsync(blockedToUnblock, ledgerWarnings, ct).ConfigureAwait(false);
        }

        var req = BuildExportRequest(
            batchId: jobId,
            shop: shop,
            allShops: allShops,
            effectiveLabel: shopLabel,
            input: input,
            sheet: sheet,
            templates: templates,
            ignoreTemplateShopId: false,
            preloadedSource: null);

        var progress = new SyncProgress(p =>
        {
            var pct = ProgressPercentOf(p);
            var stepText = StepName(p.Step) + (p.Total > 0 ? $" {p.Done}/{p.Total}" : string.Empty);
            UpdateJob(jobId, s => string.Equals(s.State, "running", StringComparison.Ordinal)
                ? s with { Percent = pct, StepText = stepText, StatusText = p.Message }
                : s);
        });

        try
        {
            var result = await _exporter.RunAsync(req, progress, ct).ConfigureAwait(false);
            var summary = FormatSingleSummary(shopLabel, result);
            if (ledgerWarnings.Count > 0)
            {
                summary += " CẢNH BÁO: " + string.Join(" ", ledgerWarnings);
            }

            var lines = DescribeResult(result);
            var exportedShopIds = new List<long>();
            string? lastFolder = null;
            if (result.Files.Count > 0)
            {
                _db.SetShopExcelExported(shop.DiscoveredShopId, true);
                exportedShopIds.Add(shop.DiscoveredShopId);
                lastFolder = input.ExportDirectory.Trim();
            }

            UpdateJob(jobId, s => s with
            {
                State = "done",
                Percent = 100,
                StepText = "Xong",
                StatusText = summary,
                ResultText = string.Join(Environment.NewLine, lines),
                Files = result.Files.ToList(),
                LastExportFolder = lastFolder ?? s.LastExportFolder,
                ExportedShopIds = exportedShopIds,
                PendingConfirm = null,
            });
        }
        catch (TemplateShopChangedException changed)
        {
            SetNeedsConfirm(jobId, new PmExportConfirmPromptDto(
                Kind: "templateShopChanged",
                Title: "Mẫu của shop khác?",
                Message: $"{changed.Message}\n\nCó thể đã chọn nhầm file mẫu tải từ shop khác. Vẫn xuất bằng mẫu này?",
                DefaultYes: false), changed.Message);
        }
        catch (TemplateShopeeShopMismatchException mismatch)
        {
            SetNeedsConfirm(jobId, new PmExportConfirmPromptDto(
                Kind: "templateShopeeMismatch",
                Title: "Mẫu khác shop Shopee đang gắn?",
                Message: $"{mismatch.Message}\n\nCó thể chọn nhầm file mẫu, hoặc gắn nhầm shop_id. Vẫn xuất (chống trùng theo shop đang gắn)?",
                DefaultYes: false), mismatch.Message);
        }
        catch (ShopeeShopNotReadyException notReady)
        {
            var stale = notReady.Kind == ShopeeShopNotReadyKind.Stale;
            var msg = stale
                ? $"{notReady.Message}\n\nXuất tiếp (chống trùng theo dữ liệu cũ)?"
                : $"{notReady.Message}\n\nXuất tiếp KHÔNG chống trùng với SP đã có trên shop thì SP đó có thể bị xuất lại (đăng trùng). Vẫn xuất?";
            SetNeedsConfirm(jobId, new PmExportConfirmPromptDto(
                Kind: "shopNotReady",
                Title: stale ? "Đồng bộ shop hơi cũ" : "Chưa chống trùng được",
                Message: msg,
                DefaultYes: stale), notReady.Message);
        }
        catch (LedgerBlockedException ledger)
        {
            var previews = new Dictionary<string, UnblockPreview?>(StringComparer.Ordinal);
            var keys = (req.ShopKeysOfShopeeShop ?? []).Append(req.ShopKey).Distinct(StringComparer.Ordinal).ToList();
            foreach (var b in ledger.Batches)
            {
                try
                {
                    previews[b.BatchId] = await _exporter.PreviewUnblockBatchAsync(b.BatchId, req.ShopeeShopId, keys, ct).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    throw;
                }
                catch (Exception ex)
                {
                    previews[b.BatchId] = null;
                    LogStderr($"Không xem trước được việc gỡ sổ của lượt {b.BatchId}: {ex.Message}");
                }
            }

            lock (_jobLock)
            {
                _pendingBlockedBatches = ledger.Batches.ToList();
            }

            SetNeedsConfirm(jobId, new PmExportConfirmPromptDto(
                Kind: "ledgerBlocked",
                Title: "Xuất lại SP của lượt cũ?",
                Message: BuildLedgerBlockedMessage(ledger.Batches, previews),
                DefaultYes: false,
                BlockedBatchIds: ledger.Batches.Select(b => b.BatchId).ToList()), ledger.Message);
        }
        catch (ShopeeDuplicateCheckException dup)
        {
            SetNeedsConfirm(jobId, new PmExportConfirmPromptDto(
                Kind: "hubDuplicateError",
                Title: "Không chống trùng được",
                Message: $"{dup.Message}\n\nXuất tiếp KHÔNG chống trùng thì SP đã có trên Shopee có thể bị xuất lại (đăng trùng). Vẫn xuất?",
                DefaultYes: false), dup.Message);
        }
    }

    private async Task RunBulkJobAsync(
        string jobId,
        PmStartExportInput input,
        List<PmExportShopDto> allShops,
        List<PmExportShopDto> targets,
        List<string> templates,
        CancellationToken ct)
    {
        var workbookPath = input.WorkbookPath.Trim();
        var singleMode = NormalizeMode(input.SheetMode) == "single";
        var reportLines = new List<string>();
        var allFiles = new List<string>();
        var exportedShopIds = new List<long>();
        int okShops = 0, skippedShops = 0, failedShops = 0, totalExported = 0, totalFiles = 0;

        IReadOnlyList<string> workbookSheets = [];
        if (!singleMode)
        {
            UpdateJob(jobId, s => s with { StatusText = $"Đang đọc danh sách sheet của {Path.GetFileName(workbookPath)}…" });
            workbookSheets = await ListWorkbookSheetsAsync(workbookPath, ct).ConfigureAwait(false);
        }

        var plan = new List<(PmExportShopDto Shop, string Sheet)>();
        foreach (var shop in targets)
        {
            var sheet = ResolveSheetFromList(shop, input, singleMode, workbookSheets);
            if (sheet is null)
            {
                skippedShops++;
                reportLines.Add($"[Bỏ qua] {DisplayNameOf(shop)}: không tìm thấy sheet trùng tên trong {Path.GetFileName(workbookPath)}.");
                continue;
            }

            plan.Add((shop, sheet));
        }

        if (plan.Count == 0)
        {
            UpdateJob(jobId, s => s with
            {
                State = "done",
                Percent = 100,
                StepText = "Xong",
                StatusText = $"Không có shop nào khớp sheet trong {Path.GetFileName(workbookPath)} (bỏ qua {skippedShops}/{targets.Count} shop).",
                ResultText = string.Join(Environment.NewLine, reportLines),
                PendingConfirm = null,
            });
            return;
        }

        var distinctSheets = plan.Select(p => p.Sheet).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        UpdateJob(jobId, s => s with
        {
            StepText = "Đọc nguồn",
            Percent = 2,
            StatusText = $"Đang đọc {distinctSheets.Count} sheet từ {Path.GetFileName(workbookPath)}…",
        });

        var preloaded = await ExportSourceReader.ReadManyAsync(
            workbookPath,
            distinctSheets,
            input.FromRow,
            input.ToRow,
            ct,
            allowDuplicateLinks: input.AllowDuplicateLinks).ConfigureAwait(false);

        var safeCounts = plan
            .GroupBy(p => MassUploadExporter.SafeFileName(DisplayNameOf(p.Shop), p.Shop.ImageKey), StringComparer.OrdinalIgnoreCase)
            .ToDictionary(g => g.Key, g => g.Count(), StringComparer.OrdinalIgnoreCase);

        for (var i = 0; i < plan.Count; i++)
        {
            ct.ThrowIfCancellationRequested();
            var (shop, sheet) = plan[i];
            var shopIndex = i;
            var label = DisplayNameOf(shop);

            ExportSource? preloadedSource = null;
            if (preloaded.TryGetValue(sheet, out var readRes))
            {
                if (readRes.Error is { } sheetErr)
                {
                    failedShops++;
                    reportLines.Add($"[Lỗi] {label} (sheet {sheet}): {sheetErr}");
                    UpdateJob(jobId, s => s with { ResultText = string.Join(Environment.NewLine, reportLines) });
                    continue;
                }

                preloadedSource = readRes.Source;
            }

            var safeName = MassUploadExporter.SafeFileName(label, shop.ImageKey);
            var effectiveLabel = safeCounts.TryGetValue(safeName, out var cnt) && cnt > 1
                ? $"{label}-{shop.DiscoveredShopId}"
                : label;

            var batchId = $"{_clock():yyyyMMdd-HHmmss}-{Guid.NewGuid().ToString("N")[..6]}";
            var attempt = BuildExportRequest(
                batchId: batchId,
                shop: shop,
                allShops: allShops,
                effectiveLabel: effectiveLabel,
                input: input,
                sheet: sheet,
                templates: templates,
                ignoreTemplateShopId: true,
                preloadedSource: preloadedSource) with
            {
                AllowTemplateShopChange = true,
                AllowTemplateShopeeShopMismatch = true,
                ReplaceLedgerBatches = true,
                AllowUnsyncedShopee = input.AllowStaleInBulk && input.AllowUnsyncedInBulk,
            };

            UpdateJob(jobId, s => s with
            {
                StepText = $"Shop {shopIndex + 1}/{plan.Count}",
                Percent = Math.Max(s.Percent, 5d + 95d * shopIndex / plan.Count),
                StatusText = $"[{shopIndex + 1}/{plan.Count}] Đang xuất cho {label} (sheet {sheet})…",
            });

            var shopProgress = new SyncProgress(p =>
            {
                var shopPct = ProgressPercentOf(p);
                var overallPct = 5d + 95d * (shopIndex + shopPct / 100d) / plan.Count;
                var stepText = $"Shop {shopIndex + 1}/{plan.Count} · {StepName(p.Step)}" + (p.Total > 0 ? $" {p.Done}/{p.Total}" : string.Empty);
                UpdateJob(jobId, s => string.Equals(s.State, "running", StringComparison.Ordinal)
                    ? s with { Percent = overallPct, StepText = stepText, StatusText = $"[{shopIndex + 1}/{plan.Count}] {label}: {p.Message}" }
                    : s);
            });

            try
            {
                MassUploadExportResult? result = null;
                while (true)
                {
                    try
                    {
                        result = await _exporter.RunAsync(attempt, shopProgress, ct).ConfigureAwait(false);
                        break;
                    }
                    catch (ShopeeShopNotReadyException notReady) when (!attempt.AllowUnsyncedShopee)
                    {
                        ct.ThrowIfCancellationRequested();
                        var allow = notReady.Kind == ShopeeShopNotReadyKind.Stale
                            ? input.AllowStaleInBulk
                            : input.AllowUnsyncedInBulk;
                        if (!allow)
                        {
                            skippedShops++;
                            reportLines.Add($"[Bỏ qua] {label}: {notReady.Message}");
                            break;
                        }

                        attempt = attempt with { AllowUnsyncedShopee = true };
                    }
                }

                if (result is null)
                {
                    UpdateJob(jobId, s => s with { ResultText = string.Join(Environment.NewLine, reportLines) });
                    continue;
                }

                okShops++;
                totalExported += result.ExportedItems;
                totalFiles += result.Files.Count;
                if (result.Files.Count > 0)
                {
                    _db.SetShopExcelExported(shop.DiscoveredShopId, true);
                    exportedShopIds.Add(shop.DiscoveredShopId);
                    allFiles.AddRange(result.Files);
                }

                reportLines.Add(FormatBulkShopLine(label, sheet, result));
                foreach (var file in result.Files) reportLines.Add("   File: " + file);
                if (result.MissingTemplates.Count > 0)
                {
                    reportLines.Add("   Thiếu mẫu ngành: " + string.Join(", ", result.MissingTemplates.Select(m => $"{m.TopCategoryId} ({m.Items.Count} SP)")));
                }

                UpdateJob(jobId, s => s with
                {
                    ResultText = string.Join(Environment.NewLine, reportLines),
                    Files = allFiles.ToList(),
                    ExportedShopIds = exportedShopIds.ToList(),
                });
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception ex)
            {
                failedShops++;
                reportLines.Add($"[Lỗi] {label}: {ex.Message}");
                UpdateJob(jobId, s => s with { ResultText = string.Join(Environment.NewLine, reportLines) });
            }
        }

        var statusText = $"Xuất hàng loạt xong: {okShops}/{targets.Count} shop · {totalExported} SP · {totalFiles} file"
            + (skippedShops > 0 ? $" · bỏ qua {skippedShops}" : "")
            + (failedShops > 0 ? $" · lỗi {failedShops}" : "")
            + ".";

        UpdateJob(jobId, s => s with
        {
            State = "done",
            Percent = 100,
            StepText = "Xong",
            StatusText = statusText,
            ResultText = string.Join(Environment.NewLine, reportLines),
            Files = allFiles,
            LastExportFolder = totalFiles > 0 ? input.ExportDirectory.Trim() : s.LastExportFolder,
            ExportedShopIds = exportedShopIds,
            PendingConfirm = null,
        });
    }

    private async Task UnblockBatchesAndDeleteFilesAsync(
        IReadOnlyList<LedgerBlockedBatch> batches,
        List<string> warnings,
        CancellationToken ct)
    {
        foreach (var b in batches)
        {
            ct.ThrowIfCancellationRequested();
            try
            {
                await _store.DeleteExportedSkusOfBatchAsync(b.BatchId, ct).ConfigureAwait(false);
                var files = await _store.ListExportFilesOfBatchAsync(b.BatchId, ct).ConfigureAwait(false);
                foreach (var path in files)
                {
                    if (!path.EndsWith(".xlsx", StringComparison.OrdinalIgnoreCase)) continue;
                    if (!File.Exists(path)) continue;
                    try
                    {
                        File.Delete(path);
                    }
                    catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                    {
                        warnings.Add($"Không xoá được file cũ {path} ({ex.Message}) — xoá tay kẻo đẩy trùng.");
                    }
                }

                await _store.DeleteExportFilesOfBatchAsync(b.BatchId, ct).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                warnings.Add($"Không gỡ được lượt {b.BatchId} khỏi sổ ({ex.Message}) — SP của lượt đó vẫn bị bỏ.");
            }
        }
    }

    private MassUploadExportRequest BuildExportRequest(
        string batchId,
        PmExportShopDto shop,
        List<PmExportShopDto> allShops,
        string effectiveLabel,
        PmStartExportInput input,
        string sheet,
        List<string> templates,
        bool ignoreTemplateShopId,
        ExportSource? preloadedSource)
    {
        var defaults = new SellerDefaults
        {
            StockPerVariation = shop.StockPerVariation,
            WeightGrams = shop.WeightGrams,
            LengthCm = shop.LengthCm,
            WidthCm = shop.WidthCm,
            HeightCm = shop.HeightCm,
        };

        var shopKeysOfShopeeShop = shop.ShopId is > 0
            ? allShops.Where(s => s.ShopId == shop.ShopId).Select(s => s.ImageKey).Distinct(StringComparer.Ordinal).ToList()
            : null;

        return new MassUploadExportRequest(
            BatchId: batchId,
            ShopKey: shop.ImageKey,
            ShopLabel: effectiveLabel,
            WorkbookPath: input.WorkbookPath.Trim(),
            Sheet: sheet,
            FromRow: input.FromRow,
            ToRow: input.ToRow,
            TemplatePaths: templates,
            SizeChartImagePath: input.SizeChartImagePath.Trim(),
            Defaults: defaults,
            OutputDirectory: input.ExportDirectory.Trim(),
            AllowTemplateShopChange: input.AllowTemplateShopChange,
            MissingHubImages: input.SkipMissingHubImages ? MissingHubImagePolicy.SkipProduct : MissingHubImagePolicy.DownloadFromCdn,
            ShopeeShopId: shop.ShopId,
            ExportExistingOnShopee: input.ExportExistingOnShopee,
            SkipShopeeCheckOnHubError: input.SkipShopeeCheckOnHubError,
            ShopKeysOfShopeeShop: shopKeysOfShopeeShop,
            AllowTemplateShopeeShopMismatch: input.AllowTemplateShopeeShopMismatch,
            AllowUnsyncedShopee: input.AllowUnsyncedShopee,
            DropOutOfStock: input.DropOutOfStock,
            ReplaceLedgerBatches: input.ReplaceLedgerBatches,
            IgnoreTemplateShopId: ignoreTemplateShopId,
            PreloadedSource: preloadedSource,
            AllowDuplicateLinks: input.AllowDuplicateLinks);
    }

    private async Task<string?> ResolveSheetForShopAsync(
        PmExportShopDto shop,
        PmStartExportInput input,
        bool singleMode,
        IReadOnlyList<string>? workbookSheets,
        CancellationToken ct)
    {
        if (singleMode)
        {
            var s = (input.SharedSheet ?? string.Empty).Trim();
            return s.Length == 0 ? null : s;
        }

        var sheets = workbookSheets ?? await ListWorkbookSheetsAsync(input.WorkbookPath, ct).ConfigureAwait(false);
        return ResolveSheetFromList(shop, input, singleMode: false, sheets);
    }

    private static string? ResolveSheetFromList(
        PmExportShopDto shop,
        PmStartExportInput input,
        bool singleMode,
        IReadOnlyList<string> workbookSheets)
    {
        if (singleMode)
        {
            var s = (input.SharedSheet ?? string.Empty).Trim();
            return s.Length == 0 ? null : s;
        }

        var manual = (shop.ManualSheet ?? string.Empty).Trim();
        if (manual.Length > 0)
        {
            var hit = workbookSheets.FirstOrDefault(s => string.Equals(s.Trim(), manual, StringComparison.OrdinalIgnoreCase));
            if (hit is not null) return hit;
        }

        return BulkExportSheetMatcher.MatchSheet(workbookSheets, shop.ShopName, shop.ShopName, shop.ShopLogin, shop.RowKey);
    }

    internal async Task EnsureInterruptedMarkedAsync(CancellationToken ct)
    {
        if (_interruptedMarked) return;
        await _startupGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_interruptedMarked) return;
            await _store.MarkInterruptedBatchesAsync(ct).ConfigureAwait(false);
            _interruptedMarked = true;
            var all = await _store.ListBatchesAsync(int.MaxValue, ct).ConfigureAwait(false);
            foreach (var msg in MassUploadExporter.CleanupStaleStaging(all))
            {
                LogStderr("[xuất] " + msg);
            }
        }
        finally
        {
            _startupGate.Release();
        }
    }

    private void EnsureNotExporting()
    {
        lock (_jobLock)
        {
            if (string.Equals(_status.State, "running", StringComparison.Ordinal))
            {
                throw new SidecarValidationException("Đang có lượt xuất chạy — chờ xong rồi thử lại.");
            }
        }
    }

    private void SetNeedsConfirm(string jobId, PmExportConfirmPromptDto prompt, string statusText)
    {
        UpdateJob(jobId, s => s with
        {
            State = "needs_confirm",
            StatusText = statusText,
            PendingConfirm = prompt,
        });
    }

    private void UpdateJob(string jobId, Func<PmExportJobStatusDto, PmExportJobStatusDto> update)
    {
        lock (_jobLock)
        {
            if (!string.Equals(_status.JobId, jobId, StringComparison.Ordinal)) return;
            _status = update(_status);
        }
    }

    private HubConfigRecord RequireHubConfig()
    {
        var cfg = _db.GetHubConfigRecord();
        if (!HubSyncClient.TryNormalizeBaseUrl(cfg.BaseUrl, out _, out var err))
        {
            throw new SidecarValidationException(err);
        }

        return cfg;
    }

    private IPublicMediaHub? GetConfiguredMediaHub()
    {
        var cfg = _db.GetHubConfigRecord();
        return HubSyncClient.TryNormalizeBaseUrl(cfg.BaseUrl, out _, out _)
            ? new ConfiguredPublicMediaHub(_db, _hubClient)
            : null;
    }

    private IPublicMediaHub RequireMediaHub()
    {
        RequireHubConfig();
        return new ConfiguredPublicMediaHub(_db, _hubClient);
    }

    private async Task<IReadOnlyList<HarvestedItemData>> FetchHarvestedByItemsAsync(IReadOnlyList<long> ids, CancellationToken ct)
    {
        var cfg = RequireHubConfig();
        return await _hubClient.GetHarvestedByItemsAsync(cfg.BaseUrl, cfg.ApiToken, ids, cfg.MachineCode, ct).ConfigureAwait(false);
    }

    private async Task<SellerShopBySkuResponse> GetShopeeExistingAsync(long shopId, IReadOnlyList<string> skus, CancellationToken ct)
    {
        var cfg = RequireHubConfig();
        return await _hubClient.GetSellerShopBySkuAsync(cfg.BaseUrl, cfg.ApiToken, shopId, skus, cfg.MachineCode, ct).ConfigureAwait(false);
    }

    private async Task<HubImageLinks> GetHubImageLinksAsync(string shopKey, IReadOnlyList<string> ids, CancellationToken ct)
    {
        var cfg = RequireHubConfig();
        var (status, body, error) = await _hubClient.GetSourceImageLinksAsync(cfg.BaseUrl, cfg.ApiToken, shopKey, ids, cfg.MachineCode, ct)
            .ConfigureAwait(false);
        if (body is null)
        {
            throw new HttpRequestException($"Hub trả {(int)status}{(error is null ? "" : " " + error)} khi lấy link ảnh gốc");
        }

        var urls = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var item in body.Items) urls[item.Id] = item.Url;
        return new HubImageLinks(urls, body.Missing);
    }

    private async Task<IReadOnlyDictionary<string, HubImageLinks>> GetHubImageLinksBatchAsync(
        IReadOnlyList<(string ShopKey, IReadOnlyList<string> Ids)> groups, CancellationToken ct)
    {
        var cfg = RequireHubConfig();
        var req = groups.Select(g => (g.ShopKey, (IEnumerable<string>)g.Ids)).ToList();
        var (status, body, error) = await _hubClient.GetSourceImageLinksBatchAsync(cfg.BaseUrl, cfg.ApiToken, req, cfg.MachineCode, ct)
            .ConfigureAwait(false);
        if (body is null)
        {
            throw new HttpRequestException($"Hub trả {(int)status}{(error is null ? "" : " " + error)} khi lấy link ảnh gốc theo lô");
        }

        var map = new Dictionary<string, HubImageLinks>(body.Groups.Count, StringComparer.Ordinal);
        foreach (var g in body.Groups)
        {
            var urls = new Dictionary<string, string>(StringComparer.Ordinal);
            foreach (var item in g.Items) urls[item.Id] = item.Url;
            map[g.ShopKey] = new HubImageLinks(urls, g.Missing);
        }

        return map;
    }

    private static void ValidateCommonExportInput(PmStartExportInput input)
    {
        if (input.TargetShopIds is null || input.TargetShopIds.Count == 0)
        {
            throw new SidecarValidationException("targetShopIds must contain at least one shop.");
        }

        if (string.IsNullOrWhiteSpace(input.WorkbookPath))
        {
            throw new SidecarValidationException("Chưa chọn file Excel nguồn.");
        }

        if (input.FromRow < 0 || input.ToRow < 0)
        {
            throw new SidecarValidationException("Dải dòng phải >= 0.");
        }

        if (input.ToRow > 0 && input.FromRow > 0 && input.ToRow < input.FromRow)
        {
            throw new SidecarValidationException($"Dải dòng sai: đến dòng {input.ToRow} < từ dòng {input.FromRow}.");
        }

        var mode = NormalizeMode(input.SheetMode);
        if (mode == "single" && string.IsNullOrWhiteSpace(input.SharedSheet))
        {
            throw new SidecarValidationException("Chưa chọn sheet dùng chung.");
        }
    }

    private static List<PmExportShopDto> ResolveTargetShops(List<PmExportShopDto> allShops, IReadOnlyList<long> targetIds)
    {
        var byId = allShops.ToDictionary(s => s.DiscoveredShopId);
        var result = new List<PmExportShopDto>(targetIds.Count);
        var seen = new HashSet<long>();
        foreach (var id in targetIds)
        {
            if (!seen.Add(id)) continue;
            if (!byId.TryGetValue(id, out var shop))
            {
                throw new SidecarValidationException($"Discovered shop id {id} was not found.");
            }

            result.Add(shop);
        }

        return result;
    }

    private static string NormalizeMode(string? raw)
    {
        var value = (raw ?? string.Empty).Trim().ToLowerInvariant();
        if (value is "" or "match") return "match";
        if (value == "single") return "single";
        throw new SidecarValidationException("sheetMode must be 'match' or 'single'.");
    }

    private static List<string> CleanList(IEnumerable<string>? paths)
    {
        var result = new List<string>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var raw in paths ?? [])
        {
            var trimmed = (raw ?? string.Empty).Trim();
            if (trimmed.Length > 0 && seen.Add(trimmed)) result.Add(trimmed);
        }

        return result;
    }

    private static string DisplayNameOf(PmExportShopDto s) =>
        !string.IsNullOrWhiteSpace(s.ShopName) ? s.ShopName.Trim()
        : !string.IsNullOrWhiteSpace(s.ShopLogin) ? s.ShopLogin.Trim()
        : s.RowKey;

    private static PmExportJobStatusDto IdleStatus() => new(
        JobId: null,
        State: "idle",
        StepText: string.Empty,
        Percent: 0,
        StatusText: "Chọn shop, file Excel nguồn, sheet và file mẫu rồi bấm Xuất xlsx.",
        ResultText: string.Empty,
        Files: [],
        LastExportFolder: null,
        ExportedShopIds: [],
        PendingConfirm: null);

    private static PmExportBatchDto ToBatchDto(ExportBatchInfo info, DateTimeOffset now) => new(
        BatchId: info.BatchId,
        ShopKey: info.ShopKey,
        ShopLabel: string.IsNullOrWhiteSpace(info.ShopLabel) ? info.ShopKey : info.ShopLabel,
        CreatedAt: info.CreatedAt.ToString("O", CultureInfo.InvariantCulture),
        WhenText: info.CreatedAt.ToLocalTime().ToString("dd/MM HH:mm", CultureInfo.InvariantCulture),
        State: info.State,
        StateText: info.State switch
        {
            ExportBatchState.Done => $"xong · {info.Products} SP · {info.Files} file",
            ExportBatchState.Cancelled => "đã huỷ",
            ExportBatchState.Failed => "lỗi",
            ExportBatchState.Running => "đang chạy",
            _ => info.State,
        },
        Products: info.Products,
        Files: info.Files,
        Images: info.Images,
        Cleared: info.ClearedAt is not null,
        ClearedText: info.ClearedAt is not null ? "rồi" : "chưa",
        ExpiryText: FormatBatchExpiry(info, now),
        OutputDir: info.OutputDir,
        HubImages: info.HubImages,
        CdnImages: info.CdnImages);

    private static string FormatBatchExpiry(ExportBatchInfo info, DateTimeOffset now)
    {
        if (info.HubSourcesDeletedAt is { } gone)
            return $"ảnh gốc trên Hub đã xoá lúc {ShortTime(gone)} — file của lượt này sẽ hỏng ảnh nếu chưa đẩy";
        if (info.ClearedAt is not null) return string.Empty;
        if (info.ExpiresAt is null && info.HubImages > 0)
        {
            var size = info.SizeChartExpiresAt is not { } se ? string.Empty
                : se <= now ? " · ảnh bảng size trên Hub đã hết hạn — xuất lại"
                : $" · ảnh bảng size: đẩy lên Shopee trước {ShortTime(se)}";
            return "không hạn (ảnh SP nằm trên Hub)" + size;
        }
        if (info.ExpiresAt is not { } at) return info.State == ExportBatchState.Done ? "chưa rõ hạn ảnh" : string.Empty;
        return at <= now
            ? "ảnh trên Hub đã hết hạn — đừng đẩy file này nữa, xuất lại"
            : $"đẩy lên Shopee trước {ShortTime(at)}";
    }

    private static string ShortTime(DateTimeOffset at) => at.ToLocalTime().ToString("dd/MM HH:mm", CultureInfo.InvariantCulture);

    private static string StepName(ExportStep s) => s switch
    {
        ExportStep.Prepare => "Chuẩn bị",
        ExportStep.ReadSource => "Đọc nguồn",
        ExportStep.FetchHub => "Lấy Hub",
        ExportStep.Images => "Ảnh",
        ExportStep.Write => "Ghi file",
        _ => "Xong",
    };

    private static double ProgressPercentOf(ExportProgress p)
    {
        var (lo, hi) = p.Step switch
        {
            ExportStep.Prepare => (0d, 5d),
            ExportStep.ReadSource => (5d, 10d),
            ExportStep.FetchHub => (10d, 20d),
            ExportStep.Images => (20d, 85d),
            ExportStep.Write => (85d, 100d),
            _ => (100d, 100d),
        };
        return p.Total > 0 ? lo + (hi - lo) * Math.Clamp((double)p.Done / p.Total, 0, 1) : lo;
    }

    private static string DeadlineText(MassUploadExportResult r)
    {
        if (r.ImagesExpireAt is { } exp) return $"Đẩy lên Shopee trước {ShortTime(exp)}.";
        if (r.HubImages > 0)
            return "Ảnh SP nằm trên Hub (không hạn)"
                + (r.SizeChartExpiresAt is { } se ? $"; ảnh bảng size: đẩy lên Shopee trước {ShortTime(se)}." : ".");
        return string.Empty;
    }

    private static string FormatSingleSummary(string displayName, MassUploadExportResult r) =>
        $"{displayName}: xuất {r.ExportedItems} SP vào {r.Files.Count} file · chưa cào {r.NotHarvested.Count} · "
        + $"thiếu mẫu {r.MissingTemplates.Sum(m => m.Items.Count)} · lỗi ảnh {r.ImageSkipped.Count} SP ({r.FailedImages} ảnh) · "
        + $"bỏ khác {r.Skipped.Count} · link không có mã SP {r.NoItemId.Count}"
        + (r.AlreadyOnShopee is { Count: > 0 } dup ? $" · đã có trên Shopee {dup.Count}" : "")
        + (r.MissingSku is { Count: > 0 } noSku ? $" · thiếu SKU {noSku.Count}" : "")
        + (r.SkuConflicts is { Count: > 0 } skuDup ? $" · trùng SKU {skuDup.Count} dòng" : "")
        + (r.DuplicateRows > 0 ? $" · dòng trùng SP {r.DuplicateRows}" : "")
        + (r.ImagesDroppedPending > 0 ? $" · ảnh chưa xong đã bỏ {r.ImagesDroppedPending}" : "")
        + (r.EditReport is { } er ? $" · dữ liệu sửa từ Excel: tên {er.NameFromExcel}/{er.Products}, mô tả {er.DescriptionFromExcel}/{er.Products}, giá {er.PriceFromExcel}/{er.Products}" : "")
        + $" · cảnh báo cắt {r.Warnings.Count} · thiếu thuộc tính {r.NeedsFix.Count}"
        + $" · ảnh: {r.HubImages} từ Hub, {r.CdnImages} tải CDN."
        + (r.Files.Count > 0 ? " " + DeadlineText(r) : "");

    private static string FormatBulkShopLine(string shopName, string sheet, MassUploadExportResult r) =>
        $"[OK] {shopName} (sheet {sheet}): {r.ExportedItems} SP · {r.Files.Count} file"
        + (r.AlreadyOnShopee is { Count: > 0 } dup ? $" · đã có {dup.Count}" : "")
        + (r.NotHarvested.Count > 0 ? $" · chưa cào {r.NotHarvested.Count}" : "")
        + (r.MissingTemplates.Count > 0 ? $" · thiếu mẫu {r.MissingTemplates.Sum(m => m.Items.Count)}" : "")
        + (r.ImageSkipped.Count > 0 ? $" · lỗi ảnh {r.ImageSkipped.Count}" : "")
        + (r.Skipped.Count > 0 ? $" · bỏ khác {r.Skipped.Count}" : "")
        + (r.NeedsFix.Count > 0 ? $" · thiếu thuộc tính {r.NeedsFix.Count}" : "");

    private static string BuildLedgerBlockedMessage(
        IReadOnlyList<LedgerBlockedBatch> batches,
        IReadOnlyDictionary<string, UnblockPreview?> previews)
    {
        var sb = new StringBuilder();
        sb.Append(CultureInfo.InvariantCulture, $"Có SP trong dải dòng đã xuất ở {batches.Count} lượt cũ (chưa thấy trên Shopee):").AppendLine().AppendLine();
        foreach (var b in batches)
        {
            var when = b.CreatedAt is { } at ? ShortTime(at) : "không rõ giờ";
            var shop = string.IsNullOrWhiteSpace(b.ShopLabel) ? "không rõ shop" : b.ShopLabel;
            sb.Append(CultureInfo.InvariantCulture,
                $"• Lượt {when} — {shop} ({b.BatchId}): chặn {b.BlockedItems} SP; lượt có {b.LedgerSkus} SKU trong sổ, {b.Files} file.").AppendLine();
            if (previews.TryGetValue(b.BatchId, out var pv) && pv is not null)
            {
                if (pv.HubError is { } he) sb.Append(CultureInfo.InvariantCulture, $"   Không hỏi được Hub ({he}) — chưa biết SKU nào đã thấy trên Shopee.").AppendLine();
                else sb.Append(CultureInfo.InvariantCulture, $"   {pv.SeenOnShopee}/{pv.Total} SKU của lượt đã thấy trên Shopee (vẫn bị chặn theo Hub).").AppendLine();
                if (pv.NotSyncedSinceExport)
                    sb.AppendLine("   !!! CHƯA ĐỒNG BỘ SAU KHI XUẤT LƯỢT NÀY (hoặc chưa gắn / chưa đồng bộ shop) — nếu đã đẩy MỘT PHẦN file thì SP đã đẩy sẽ bị xuất lại (đăng trùng).");
            }
        }

        sb.AppendLine();
        sb.AppendLine("Có = coi các lượt đó là KHÔNG đẩy lên Shopee: gỡ SKU khỏi sổ, xoá file Excel cũ của lượt (nếu app còn biết đường dẫn) rồi xuất lại. Nếu đã đẩy file nào của lượt đó lên Shopee thì sẽ ĐĂNG TRÙNG — chọn Không.");
        sb.Append("Không = xuất như cũ (bỏ các SP đó).");
        return sb.ToString();
    }

    private static List<string> DescribeResult(MassUploadExportResult r)
    {
        var lines = new List<string>();
        foreach (var file in r.Files) lines.Add("File: " + file);
        if (r.Files.Count > 0 && DeadlineText(r) is { Length: > 0 } deadline) lines.Add("Hạn ảnh: " + deadline);
        if (r.HubImages > 0 || r.CdnImages > 0) lines.Add($"Ảnh SP: {r.HubImages} lấy link Hub, {r.CdnImages} tải từ CDN.");
        foreach (var n in r.CdnItems ?? []) lines.Add($"Tải CDN — dòng {n.ExcelRow} (SP {n.ItemId}): {n.Text}");
        foreach (var n in r.Notices) lines.Add("Lưu ý: " + n);
        if (r.EditReport is { } er)
        {
            lines.Add($"Dữ liệu sửa từ Excel (trên {er.Products} SP đã xuất): dùng tên {er.NameFromExcel}, mô tả {er.DescriptionFromExcel}, "
                + $"giá {er.PriceFromExcel}; rơi về dữ liệu cào: tên {er.NameFallback}, mô tả {er.DescriptionFallback}, giá {er.PriceFallback} "
                + $"({er.FallbackProducts} SP có ít nhất một phần dùng dữ liệu cào).");
            foreach (var n in r.EditNotes ?? []) lines.Add($"Dữ liệu sửa — dòng {n.ExcelRow} (SP {n.ItemId}): {n.Text}");
        }
        foreach (var m in r.MissingTemplates)
            lines.Add($"Thiếu mẫu ngành {m.TopCategoryId} ({m.Items.Count} SP): dòng "
                + string.Join(", ", m.Items.Select(i => i.ExcelRow.ToString(CultureInfo.InvariantCulture))));
        foreach (var n in r.AlreadyOnShopee ?? []) lines.Add($"Đã có trên Shopee — dòng {n.ExcelRow} (SP {n.ItemId}): {n.Text}");
        foreach (var n in r.MissingSku ?? []) lines.Add($"Thiếu SKU — dòng {n.ExcelRow}: {n.Link}");
        foreach (var n in r.SkuConflicts ?? []) lines.Add($"Trùng SKU — dòng {n.ExcelRow} (SP {n.ItemId}): {n.Text}");
        foreach (var n in r.SkuWarnings ?? []) lines.Add($"SKU khác — dòng {n.ExcelRow} (SP {n.ItemId}): {n.Text}");
        foreach (var n in r.NotHarvested) lines.Add($"Chưa cào — dòng {n.ExcelRow}: {n.Link}");
        foreach (var n in r.NoItemId) lines.Add($"Không có mã SP — dòng {n.ExcelRow}: {n.Link}");
        foreach (var n in r.ImageSkipped) lines.Add($"Lỗi ảnh — dòng {n.ExcelRow} (SP {n.ItemId}): {n.Text}");
        foreach (var n in r.Skipped) lines.Add($"Bỏ — dòng {n.ExcelRow} (SP {n.ItemId}): {n.Text}");
        foreach (var n in r.NeedsFix) lines.Add($"Thiếu thuộc tính — dòng {n.ExcelRow} (SP {n.ItemId}): {n.Text}");
        foreach (var n in r.ItemNotes ?? []) lines.Add($"Phân loại — dòng {n.ExcelRow} (SP {n.ItemId}): {n.Text}");
        foreach (var g in r.Warnings.GroupBy(w => (w.ExcelRow, w.ItemId)))
            lines.Add($"Cắt — dòng {g.Key.ExcelRow} (SP {g.Key.ItemId}): {string.Join("; ", g.Select(w => w.Text))}");
        return lines;
    }

    private static string FormatBytes(long b) => b switch
    {
        < 0 => "?",
        >= 1L << 30 => (b / (double)(1L << 30)).ToString("0.##", CultureInfo.InvariantCulture) + " GB",
        >= 1L << 20 => (b / (double)(1L << 20)).ToString("0.#", CultureInfo.InvariantCulture) + " MB",
        _ => (b / 1024.0).ToString("0", CultureInfo.InvariantCulture) + " KB",
    };

    private static void LogStderr(string message)
    {
        try
        {
            Console.Error.WriteLine($"[ProductManExport] {message}");
        }
        catch
        {
            // Logging must never crash export logic.
        }
    }

    private sealed class AutoUploadSession : IDisposable
    {
        private readonly object _stateLock = new();
        private int _activeUses;
        private bool _disposed;

        public string SessionId { get; }
        public string WorkbookPath { get; }
        public int FromRow { get; }
        public int ToRow { get; }
        public bool AllowDuplicateLinks { get; }
        public IReadOnlyDictionary<string, ExportSourceReadResult> Preloaded { get; }
        public CancellationTokenSource Cts { get; } = new();

        public AutoUploadSession(
            string sessionId,
            string workbookPath,
            int fromRow,
            int toRow,
            bool allowDuplicateLinks,
            IReadOnlyDictionary<string, ExportSourceReadResult> preloaded)
        {
            SessionId = sessionId;
            WorkbookPath = workbookPath;
            FromRow = fromRow;
            ToRow = toRow;
            AllowDuplicateLinks = allowDuplicateLinks;
            Preloaded = preloaded;
        }

        public bool TryAcquire()
        {
            lock (_stateLock)
            {
                if (_disposed) return false;
                _activeUses++;
                return true;
            }
        }

        public void Release()
        {
            var disposeCts = false;
            lock (_stateLock)
            {
                _activeUses--;
                if (_disposed && _activeUses == 0)
                {
                    disposeCts = true;
                }
            }

            if (disposeCts)
            {
                Cts.Dispose();
            }
        }

        public void CancelAndDispose()
        {
            var disposeCts = false;
            var shouldCancel = false;
            lock (_stateLock)
            {
                if (!_disposed)
                {
                    _disposed = true;
                    shouldCancel = true;
                    disposeCts = _activeUses == 0;
                }
            }

            if (shouldCancel)
            {
                try { Cts.Cancel(); } catch (ObjectDisposedException) { }
            }

            if (disposeCts)
            {
                Cts.Dispose();
            }
        }

        public void Dispose() => CancelAndDispose();
    }

    private sealed class SyncProgress(Action<ExportProgress> report) : IProgress<ExportProgress>
    {
        public void Report(ExportProgress value) => report(value);
    }

    private sealed class ConfiguredPublicMediaHub(SidecarDb db, HubSyncClient hubClient) : IPublicMediaHub
    {
        public Task<(HttpStatusCode Status, PublicMediaUploadResponse? Body, string? ErrorCode)> UploadPublicMediaAsync(
            byte[] image, CancellationToken ct = default)
        {
            var cfg = db.GetHubConfigRecord();
            return hubClient.UploadPublicMediaAsync(cfg.BaseUrl, cfg.ApiToken, image, cfg.MachineCode, ct);
        }

        public Task<bool> DeletePublicMediaAsync(string path, CancellationToken ct = default)
        {
            var cfg = db.GetHubConfigRecord();
            return hubClient.DeletePublicMediaAsync(cfg.BaseUrl, cfg.ApiToken, path, cfg.MachineCode, ct);
        }
    }
}
