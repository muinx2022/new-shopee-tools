using System.Collections.Concurrent;
using System.Globalization;
using System.Text;
using Shopee.Sidecar.Data;
using Shopee.Sidecar.Hub;
using Shopee.Sidecar.Rpc;

namespace Shopee.Sidecar.Orders;

/// <summary>
/// Orchestrates Orders O1 workflows: final-amount target selection, order sync persistence,
/// return-code page evaluation &amp; commit, queries/stats, Hub push, CSV export, and shop visits.
/// </summary>
public sealed class OrdersSidecarManager : IDisposable
{
    private const string LocalMissingWarningShort = " ĐÃ GIAO / ĐÃ HỦY / DOANH THU bị HỤT — rê chuột để xem vì sao.";
    private const string LocalMissingWarningTooltip =
        "Kho đơn trên MÁY NÀY chỉ giữ đơn CHƯA kết thúc: đơn Đã giao/Đã hủy bị dọn khỏi máy ngay sau khi đã đẩy"
        + " lên Hub và Google Sheet. Vì vậy 3 thẻ ĐÃ GIAO / ĐÃ HỦY / DOANH THU ƯỚC TÍNH của số máy luôn hụt —"
        + " chỉ số CHUNG (Hub) mới giữ đủ lịch sử.";
    private const string SourceStandaloneText = "Số trên MÁY NÀY (app chạy độc lập, chưa nối Hub).";
    private const string SourceLocalOfflineText = "Số trên MÁY NÀY — Hub không phản hồi nên chưa gộp được số chung.";
    private const string SourceHubSharedText = "Số chung toàn hệ thống (từ Hub).";
    private const string SourceHubEmptyFallbackFormat =
        "Hub báo 0 đơn cho khoảng này, nhưng máy này đang có {0} đơn — hiện SỐ MÁY NÀY"
        + " (thường do đơn của máy chưa đẩy hết lên Hub).";

    private static readonly TimeSpan PickupAlertSlackThrottle = TimeSpan.FromMinutes(60);

    private readonly SidecarDb _db;
    private readonly HubSyncClient _hubClient;
    private readonly GoogleSheetSyncService _gsheetService;
    private readonly bool _ownsGsheetService;
    private readonly OrderNotifyService _notifyService;
    private readonly bool _ownsNotifyService;
    private readonly Func<DateTimeOffset> _nowUtc;
    private readonly object _seenCmdLock = new();
    private readonly object _persistDbLock = new();
    private readonly SemaphoreSlim _hubPushGate = new(1, 1);
    private readonly SemaphoreSlim _gsheetPushGate = new(1, 1);
    private readonly SemaphoreSlim _soldCountGate = new(1, 1);
    private readonly ConcurrentDictionary<string, DateTimeOffset> _pickupSlackSentAt = new(StringComparer.OrdinalIgnoreCase);
    private List<string>? _seenCmdIds;
    private int _disposed;

    public OrdersSidecarManager(
        SidecarDb db,
        HubSyncClient hubClient,
        Func<DateTimeOffset>? nowUtc = null,
        GoogleSheetSyncService? gsheetService = null,
        OrderNotifyService? notifyService = null)
    {
        _db = db ?? throw new ArgumentNullException(nameof(db));
        _hubClient = hubClient ?? throw new ArgumentNullException(nameof(hubClient));
        _nowUtc = nowUtc ?? (() => DateTimeOffset.UtcNow);
        _ownsGsheetService = gsheetService is null;
        _gsheetService = gsheetService ?? new GoogleSheetSyncService();
        _ownsNotifyService = notifyService is null;
        _notifyService = notifyService ?? new OrderNotifyService();
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
        {
            return;
        }

        _hubPushGate.Dispose();
        _gsheetPushGate.Dispose();
        _soldCountGate.Dispose();
        if (_ownsGsheetService)
        {
            _gsheetService.Dispose();
        }

        if (_ownsNotifyService)
        {
            _notifyService.Dispose();
        }
    }

    public OrdersPrepareFinalsResult PrepareFinals(OrdersPrepareFinalsRequest req)
    {
        ArgumentNullException.ThrowIfNull(req);
        if (req.MaxFinals is < 0)
        {
            throw new SidecarValidationException("maxFinals must be >= 0.");
        }

        var rows = (req.Rows ?? [])
            .Select(OrdersJsonParser.NormalizeRow)
            .Where(r => !string.IsNullOrWhiteSpace(r.OrderSn))
            .ToList();

        var doneSns = _db.GetOrderSnsWithFinalAmount();
        var today = _nowUtc().ToLocalTime().DateTime;
        return UocTinhDon.SelectTargets(rows, doneSns, today, req.MaxFinals);
    }

    public async Task<OrdersPersistSyncResult> PersistSyncAsync(
        OrdersPersistSyncRequest req,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(req);
        var nowUtc = _nowUtc().ToUniversalTime();
        var warnings = new List<string>();
        var onlyNewPrepare = req.OnlyNewPrepare ?? true;

        var rawRows = req.Rows ?? [];
        var validRows = rawRows
            .Select(OrdersJsonParser.NormalizeRow)
            .Where(r => !string.IsNullOrWhiteSpace(r.OrderSn))
            .ToList();

        int skipped;
        SoldTransitionResult soldDetect;
        OrdersUpsertResult upsert;
        List<NormalizedOrderRow> insertedOrders;
        lock (_persistDbLock)
        {
            var existing = _db.GetExistingOrderStatesForSync();
            var toUpsert = onlyNewPrepare
                ? validRows.Where(r => existing.ContainsKey(r.OrderSn) || OrdersTextRules.LaChuanBiHang(r.Status)).ToList()
                : validRows;

            skipped = validRows.Count - toUpsert.Count;
            insertedOrders = toUpsert
                .Where(r =>
                    !existing.TryGetValue(r.OrderSn, out var info)
                    || (info.Status is null
                        && string.Equals(info.Source, "prepare", StringComparison.OrdinalIgnoreCase)
                        && !string.IsNullOrWhiteSpace(r.Status)))
                .DistinctBy(r => r.OrderSn, StringComparer.Ordinal)
                .ToList();

            // MUST run BEFORE UpsertOrders overwrites previous status values.
            soldDetect = _db.DetectNewlyDelivered(toUpsert);

            var ctx = new OrderSyncContext(
                ProfileId: req.ProfileId,
                ShopId: req.ShopId,
                ShopRowKey: req.ShopRowKey,
                ShopName: req.ShopName,
                ShopLogin: req.ShopLogin,
                Source: req.Source);

            var shopKey = SidecarDb.ResolveShopKeyCore(req.ShopRowKey, req.ShopId, req.ShopLogin, req.ProfileId);
            upsert = _db.UpsertOrders(toUpsert, ctx, nowUtc, shopKey);

            if (soldDetect.ImmediateMarkOrderSns.Count > 0)
            {
                _db.MarkSoldCounted(soldDetect.ImmediateMarkOrderSns, nowUtc);
            }
        }

        var hubPushAttempted = false;
        var hubPushedCount = 0;
        var hubFailedCount = 0;
        var soldMarkedCount = 0;

        var hubCfg = _db.GetHubConfigRecord();
        if (!string.IsNullOrWhiteSpace(hubCfg.BaseUrl))
        {
            hubPushAttempted = true;
            var pushOutcome = await PushPendingBatchesAsync(hubCfg, limit: 200, forceShopId: null, nowUtc, warnings, ct)
                .ConfigureAwait(false);
            hubPushedCount = pushOutcome.Pushed;
            hubFailedCount = pushOutcome.Failed;

            if (soldDetect.PendingMarkOrderSns.Count > 0)
            {
                await _soldCountGate.WaitAsync(ct).ConfigureAwait(false);
                try
                {
                    var pendingSet = new HashSet<string>(soldDetect.PendingMarkOrderSns, StringComparer.Ordinal);
                    var stillPending = _db.GetPendingSoldCountRetries()
                        .Where(x => pendingSet.Contains(x.OrderSn))
                        .ToList();
                    if (stillPending.Count > 0)
                    {
                        await _hubClient.MarkProductsSoldBySkuAsync(
                            hubCfg.BaseUrl,
                            hubCfg.ApiToken,
                            stillPending.Select(x => x.Sku).ToList(),
                            hubCfg.MachineCode,
                            ct).ConfigureAwait(false);
                        _db.MarkSoldCounted(stillPending.Select(x => x.OrderSn), nowUtc);
                        soldMarkedCount = stillPending.Count;
                    }
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    throw;
                }
                catch (Exception ex)
                {
                    warnings.Add($"Mark sold by SKU failed: {ex.Message}");
                }
                finally
                {
                    _soldCountGate.Release();
                }
            }
        }
        else if (insertedOrders.Count > 0)
        {
            var notifyCfg = _db.GetOrdersNotifyConfig();
            if (!string.IsNullOrWhiteSpace(notifyCfg.WebhookDonMoi))
            {
                try
                {
                    var shopDisplay = FirstNonEmpty(req.ShopName, req.ShopLogin, req.ShopId, req.ShopRowKey);
                    var text = OrderNotifyService.TaoTinNhanDonMoi(
                        shopDisplay,
                        insertedOrders,
                        nowUtc.ToLocalTime().DateTime);
                    var notifyLogs = new List<string>();
                    var ok = await _notifyService.SendAsync(notifyCfg.WebhookDonMoi, text, notifyLogs.Add, ct)
                        .ConfigureAwait(false);
                    if (!ok)
                    {
                        warnings.Add(notifyLogs.Count > 0
                            ? string.Join(" | ", notifyLogs)
                            : "Gửi thông báo đơn mới thất bại.");
                    }
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    throw;
                }
                catch (Exception ex)
                {
                    warnings.Add($"Gửi thông báo đơn mới lỗi: {ex.Message}");
                }
            }
        }

        return new OrdersPersistSyncResult(
            ScannedCount: validRows.Count,
            InsertedCount: upsert.InsertedCount,
            UpdatedCount: upsert.UpdatedCount,
            SkippedNewNonPrepareCount: skipped,
            NewlyDeliveredPendingCount: soldDetect.PendingMarkOrderSns.Count,
            NewlyDeliveredGrandfatheredCount: soldDetect.ImmediateMarkOrderSns.Count,
            HubPushAttempted: hubPushAttempted,
            HubPushedCount: hubPushedCount,
            HubFailedCount: hubFailedCount,
            SoldMarkedCount: soldMarkedCount,
            Warnings: warnings);
    }

    public OrdersReturnCheckStateResult GetReturnCheckState(OrdersGetReturnCheckStateRequest req)
    {
        ArgumentNullException.ThrowIfNull(req);
        var shopKey = SidecarDb.ResolveShopKeyCore(req.ShopRowKey, req.ShopId, shopLogin: null, req.ProfileId);
        if (string.IsNullOrWhiteSpace(shopKey))
        {
            throw new SidecarValidationException("At least one of shopRowKey, shopId, or profileId is required.");
        }

        var state = _db.GetShopReturnState(shopKey);
        var knownCount = _db.CountReturnCodesByShopKey(shopKey);
        return new OrdersReturnCheckStateResult(
            ShopKey: shopKey,
            LastReturnCount: state?.LastReturnCount,
            LastReturnCheckAt: state?.LastReturnCheckAt,
            ConSot: state?.ConSot ?? false,
            SotLyDo: FirstNonEmpty(state?.SotLyDo),
            KnownCodesCount: knownCount,
            MaxPages: TraHangParser.TranTrangTraHang,
            MaxRows: TraHangParser.TranDongMoiLuot,
            WindowDays: TraHangParser.SoNgayCuaSoTraHang);
    }

    public OrdersListShopStatesResult ListShopStates(OrdersListShopStatesRequest req)
    {
        if (req.ProfileId is <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0 when specified.");
        }

        return _db.ListShopStates(req.ProfileId);
    }

    public OrdersEvalReturnPageResult EvalReturnPage(OrdersEvalReturnPageRequest req)
    {
        ArgumentNullException.ThrowIfNull(req);
        var shopKey = (req.ShopKey ?? string.Empty).Trim();
        if (shopKey.Length == 0)
        {
            throw new SidecarValidationException("shopKey is required.");
        }

        var tabTraHang = req.TabTraHang ?? true;
        var sortApplied = req.SortApplied ?? true;
        var rows = req.Rows ?? [];
        var parsed = ParseReturnRows(rows, _nowUtc().ToLocalTime().DateTime);

        var luot = TraHangParser.QuyetDinhLuotTraHang(new KetQuaDocTraHang(
            SoYeuCau: req.TotalCount,
            SortApplied: sortApplied,
            TabTraHang: tabTraHang,
            Dong: parsed.DongForCheck));

        if (luot.Nhanh == SauDocTraHang.BoLuotKhongCoSo)
        {
            return new OrdersEvalReturnPageResult(
                Decision: "skip_no_count",
                Reason: "Không đọc được số yêu cầu trả hàng.",
                LooksWrongTabByData: parsed.LooksWrongTabByData,
                CancelRowCount: parsed.CancelRowCount,
                ValidRowCount: parsed.AllValidRows.Count,
                UnknownCount: 0,
                ParsedRows: parsed.InWindowRows,
                ShouldContinue: false,
                ShouldStopReason: "no_count");
        }

        if (luot.Nhanh == SauDocTraHang.BoLuotSaiTab)
        {
            return new OrdersEvalReturnPageResult(
                Decision: "skip_wrong_tab",
                Reason: "Không chọn được tab Đơn Trả hàng Hoàn tiền.",
                LooksWrongTabByData: parsed.LooksWrongTabByData,
                CancelRowCount: parsed.CancelRowCount,
                ValidRowCount: parsed.AllValidRows.Count,
                UnknownCount: 0,
                ParsedRows: parsed.InWindowRows,
                ShouldContinue: false,
                ShouldStopReason: "wrong_tab");
        }

        if (parsed.LooksWrongTabByData)
        {
            return new OrdersEvalReturnPageResult(
                Decision: "skip_wrong_tab_data",
                Reason: $"Nghi đứng nhầm tab: {parsed.CancelRowCount}/{parsed.TotalRowCount} dòng là đơn hủy.",
                LooksWrongTabByData: true,
                CancelRowCount: parsed.CancelRowCount,
                ValidRowCount: parsed.AllValidRows.Count,
                UnknownCount: 0,
                ParsedRows: parsed.InWindowRows,
                ShouldContinue: false,
                ShouldStopReason: "wrong_tab_data");
        }

        var state = _db.GetShopReturnState(shopKey);
        var check = TraHangParser.QuyetDinhCheck(state?.LastReturnCount, luot.SoMoi);
        var decision = check.Luat switch
        {
            LuatSoYeuCau.LanDau => "first_run",
            LuatSoYeuCau.KhongDoi => "unchanged",
            LuatSoYeuCau.Giam => "decreased",
            LuatSoYeuCau.Tang => "increased",
            _ => "unchanged",
        };
        var reason = check.Luat switch
        {
            LuatSoYeuCau.LanDau => $"Lần đầu quét ({luot.SoMoi} yêu cầu).",
            LuatSoYeuCau.KhongDoi => $"Số yêu cầu không đổi ({luot.SoMoi}).",
            LuatSoYeuCau.Giam => $"Số yêu cầu giảm từ {state?.LastReturnCount} xuống {luot.SoMoi}.",
            LuatSoYeuCau.Tang => $"Số yêu cầu tăng +{check.SoDongMoiUocTinh} (từ {state?.LastReturnCount} lên {luot.SoMoi}).",
            _ => string.Empty,
        };

        var knownByOrderSn = _db.GetKnownReturnCodesByOrderSn(shopKey);
        var seenSet = new HashSet<string>(
            (req.SeenCodes ?? []).Where(c => !string.IsNullOrWhiteSpace(c)).Select(c => c.Trim()),
            StringComparer.Ordinal);

        var unknownCount = 0;
        foreach (var r in parsed.InWindowRows)
        {
            if (seenSet.Contains(r.ReturnCode))
            {
                continue;
            }

            if (!knownByOrderSn.TryGetValue(r.OrderSn, out var existingCode)
                || !string.Equals(existingCode, r.ReturnCode, StringComparison.Ordinal))
            {
                unknownCount++;
            }
        }

        var conSot = state?.ConSot ?? false;
        bool shouldContinue;
        string? stopReason;
        if (!sortApplied)
        {
            shouldContinue = false;
            stopReason = "sort_not_applied";
        }
        else if (unknownCount > 0 || conSot)
        {
            shouldContinue = true;
            stopReason = null;
        }
        else
        {
            shouldContinue = false;
            stopReason = "no_new_codes";
        }

        return new OrdersEvalReturnPageResult(
            Decision: decision,
            Reason: reason,
            LooksWrongTabByData: false,
            CancelRowCount: parsed.CancelRowCount,
            ValidRowCount: parsed.AllValidRows.Count,
            UnknownCount: unknownCount,
            ParsedRows: parsed.InWindowRows,
            ShouldContinue: shouldContinue,
            ShouldStopReason: stopReason);
    }

    public OrdersCommitReturnCheckResult CommitReturnCheck(OrdersCommitReturnCheckRequest req)
        => CommitReturnCheckCore(req, out _);

    internal async Task<OrdersCommitReturnCheckResult> CommitReturnCheckAndNotifyStandaloneAsync(
        OrdersCommitReturnCheckRequest req,
        CancellationToken ct = default)
    {
        var result = CommitReturnCheckCore(req, out var insertedPairs);
        if (insertedPairs.Count == 0)
        {
            return result;
        }

        var hubCfg = _db.GetHubConfigRecord();
        if (!string.IsNullOrWhiteSpace(hubCfg.BaseUrl))
        {
            return result;
        }

        var notifyCfg = _db.GetOrdersNotifyConfig();
        if (string.IsNullOrWhiteSpace(notifyCfg.WebhookDonTra))
        {
            return result;
        }

        var warnings = result.Warnings;
        try
        {
            var shopDisplay = FirstNonEmpty(req.ShopName, req.ShopLogin, req.ShopId, req.ShopRowKey, req.ShopKey);
            var text = OrderNotifyService.TaoTinNhanDonTra(
                shopDisplay,
                insertedPairs,
                _nowUtc().ToLocalTime().DateTime);
            var notifyLogs = new List<string>();
            var ok = await _notifyService.SendAsync(notifyCfg.WebhookDonTra, text, notifyLogs.Add, ct)
                .ConfigureAwait(false);
            if (!ok)
            {
                warnings.Add(notifyLogs.Count > 0
                    ? string.Join(" | ", notifyLogs)
                    : "Gửi thông báo đơn trả hàng thất bại.");
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            warnings.Add($"Gửi thông báo đơn trả hàng lỗi: {ex.Message}");
        }

        return result;
    }

    private OrdersCommitReturnCheckResult CommitReturnCheckCore(
        OrdersCommitReturnCheckRequest req,
        out List<(string MaDon, string MaYeuCau)> insertedPairs)
    {
        ArgumentNullException.ThrowIfNull(req);
        var shopKey = (req.ShopKey ?? string.Empty).Trim();
        if (shopKey.Length == 0)
        {
            throw new SidecarValidationException("shopKey is required.");
        }

        insertedPairs = [];
        var nowUtc = _nowUtc().ToUniversalTime();
        var warnings = new List<string>();
        var parsed = ParseReturnRows(req.Rows ?? [], nowUtc.ToLocalTime().DateTime);

        if (parsed.DuplicateMessages.Count > 0)
        {
            warnings.Add($"{parsed.DuplicateMessages.Count} đơn có nhiều yêu cầu trả hàng — giữ mã mới nhất.");
        }

        if (parsed.MissingCodeMessages.Count > 0)
        {
            warnings.Add($"{parsed.MissingCodeMessages.Count} dòng có mã đơn nhưng thiếu mã yêu cầu.");
        }

        if (parsed.OldDroppedCount > 0)
        {
            warnings.Add($"Bỏ qua {parsed.OldDroppedCount} mã quá cửa sổ {TraHangParser.SoNgayCuaSoTraHang} ngày.");
        }

        var docDuSau = req.DocDuSau ?? false;
        var sotLyDo = req.SotLyDo;
        if (req.PagesRead is >= TraHangParser.TranTrangTraHang && !docDuSau && string.IsNullOrWhiteSpace(sotLyDo))
        {
            sotLyDo = "tran";
        }

        if (parsed.LooksWrongTabByData)
        {
            // Salvage genuine return codes even on skipped wrong-tab rounds, matching VotMaThatLuotBo,
            // while refusing to touch last_return_count or con_sot.
            var salvaged = _db.UpsertReturnCodesAndLinkOrders(
                shopKey: shopKey,
                profileId: req.ProfileId,
                shopId: req.ShopId,
                shopRowKey: req.ShopRowKey,
                shopName: req.ShopName,
                shopLogin: req.ShopLogin,
                rows: parsed.InWindowRows,
                nowUtc: nowUtc,
                updateWatermark: false,
                docDuSau: false,
                totalCount: req.TotalCount,
                sotLyDo: null,
                out var untouchedState,
                insertedPairs: insertedPairs);

            warnings.Add($"Nghi đứng nhầm tab ({parsed.CancelRowCount}/{parsed.TotalRowCount} dòng hủy) — giữ nguyên mốc.");
            return new OrdersCommitReturnCheckResult(
                Committed: false,
                Skipped: true,
                SkipReason: "wrong_tab_data",
                InsertedReturnCodes: salvaged.InsertedCount,
                UpdatedReturnCodes: salvaged.UpdatedCount,
                MatchedOrdersCount: salvaged.MatchedOrdersCount,
                ConSot: untouchedState.ConSot,
                SotLyDo: FirstNonEmpty(untouchedState.SotLyDo),
                LastReturnCount: untouchedState.LastReturnCount,
                Warnings: warnings);
        }

        var upsert = _db.UpsertReturnCodesAndLinkOrders(
            shopKey: shopKey,
            profileId: req.ProfileId,
            shopId: req.ShopId,
            shopRowKey: req.ShopRowKey,
            shopName: req.ShopName,
            shopLogin: req.ShopLogin,
            rows: parsed.InWindowRows,
            nowUtc: nowUtc,
            updateWatermark: true,
            docDuSau: docDuSau,
            totalCount: req.TotalCount,
            sotLyDo: sotLyDo,
            out var finalState,
            insertedPairs: insertedPairs);

        return new OrdersCommitReturnCheckResult(
            Committed: true,
            Skipped: false,
            SkipReason: null,
            InsertedReturnCodes: upsert.InsertedCount,
            UpdatedReturnCodes: upsert.UpdatedCount,
            MatchedOrdersCount: upsert.MatchedOrdersCount,
            ConSot: finalState.ConSot,
            SotLyDo: FirstNonEmpty(finalState.SotLyDo),
            LastReturnCount: finalState.LastReturnCount,
            Warnings: warnings);
    }

    public OrdersQueryResult QueryOrders(OrdersQueryRequest req) => _db.QueryOrders(req);

    public OrdersStatsResult GetStats(OrdersGetStatsRequest req) =>
        _db.GetOrdersStats(req.ProfileId, req.ShopId, req.ShopRowKey);

    public OrdersListReturnCodesResult ListReturnCodes(OrdersListReturnCodesRequest req) =>
        _db.ListReturnCodes(req);

    public async Task<OrdersPushPendingToHubResult> PushPendingToHubAsync(
        OrdersPushPendingToHubRequest req,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(req);
        if (req.Limit is < 0)
        {
            throw new SidecarValidationException("limit must be >= 0.");
        }

        var hubCfg = _db.GetHubConfigRecord();
        if (string.IsNullOrWhiteSpace(hubCfg.BaseUrl))
        {
            return new OrdersPushPendingToHubResult(0, 0, 0, 0, 0, "Hub Base URL is not configured.");
        }

        var nowUtc = _nowUtc().ToUniversalTime();
        var warnings = new List<string>();
        var pushOutcome = await PushPendingBatchesAsync(hubCfg, req.Limit ?? 200, req.ForceShopId, nowUtc, warnings, ct)
            .ConfigureAwait(false);

        var soldMarked = 0;
        var soldFailed = 0;
        await _soldCountGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var pendingSold = _db.GetPendingSoldCountRetries();
            if (pendingSold.Count > 0)
            {
                try
                {
                    await _hubClient.MarkProductsSoldBySkuAsync(
                        hubCfg.BaseUrl,
                        hubCfg.ApiToken,
                        pendingSold.Select(x => x.Sku).ToList(),
                        hubCfg.MachineCode,
                        ct).ConfigureAwait(false);
                    _db.MarkSoldCounted(pendingSold.Select(x => x.OrderSn), nowUtc);
                    soldMarked = pendingSold.Count;
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    throw;
                }
                catch (Exception ex)
                {
                    soldFailed = pendingSold.Count;
                    warnings.Add($"Mark sold by SKU failed: {ex.Message}");
                }
            }
        }
        finally
        {
            _soldCountGate.Release();
        }

        // Retry pending local slip PDF uploads that have not yet been synced to Hub.
        var pendingSlips = _db.GetPendingHubSlipOrders(limit: 50, forceShopId: req.ForceShopId);
        if (pendingSlips.Count > 0)
        {
            var invoiceDirCache = new Dictionary<long, string?>();
            foreach (var slipCandidate in pendingSlips)
            {
                ct.ThrowIfCancellationRequested();
                if (slipCandidate.ProfileId is not > 0)
                {
                    continue;
                }

                var pid = slipCandidate.ProfileId.Value;
                if (!invoiceDirCache.TryGetValue(pid, out var invoiceDir))
                {
                    invoiceDir = _db.GetOrdersProfileSettings(pid).InvoiceDir;
                    invoiceDirCache[pid] = invoiceDir;
                }

                if (string.IsNullOrWhiteSpace(invoiceDir))
                {
                    continue;
                }

                var slipPath = SlipFiles.SlipPath(invoiceDir, slipCandidate.OrderSn);
                if (!SlipFiles.SlipFileIsValidPdf(slipPath))
                {
                    continue;
                }

                var shopUsername = FirstNonEmpty(
                    slipCandidate.ShopLogin,
                    slipCandidate.ShopName,
                    slipCandidate.ShopId,
                    slipCandidate.ShopRowKey);
                var (uploaded, slipErr) = await TryUploadSlipToHubAsync(
                    slipCandidate.OrderSn,
                    slipPath,
                    shopUsername,
                    FirstNonEmpty(slipCandidate.ShopName, slipCandidate.ShopLogin),
                    ct).ConfigureAwait(false);
                if (!uploaded && !string.IsNullOrWhiteSpace(slipErr))
                {
                    warnings.Add($"Retry slip upload {slipCandidate.OrderSn} failed: {slipErr}");
                }
            }
        }

        var msg = warnings.Count > 0
            ? string.Join(" | ", warnings)
            : $"Pushed {pushOutcome.Pushed}/{pushOutcome.Attempted} orders, marked {soldMarked} sold.";

        return new OrdersPushPendingToHubResult(
            Attempted: pushOutcome.Attempted,
            Pushed: pushOutcome.Pushed,
            Failed: pushOutcome.Failed,
            SoldMarked: soldMarked,
            SoldFailed: soldFailed,
            Message: msg);
    }

    public OrdersExportCsvResult ExportCsv(OrdersExportCsvRequest req)
    {
        ArgumentNullException.ThrowIfNull(req);
        var filePath = (req.FilePath ?? string.Empty).Trim();
        if (filePath.Length == 0)
        {
            throw new SidecarValidationException("filePath is required.");
        }

        var fullPath = Path.GetFullPath(filePath);
        var dir = Path.GetDirectoryName(fullPath);
        if (!string.IsNullOrEmpty(dir))
        {
            Directory.CreateDirectory(dir);
        }

        var rows = _db.LoadFilteredOrders(req.ProfileId, req.ShopId, req.ShopRowKey, req.StatusFilter, req.Search);
        var sb = new StringBuilder();
        sb.AppendLine(string.Join(",", new[] {
            "Mã đơn hàng",
            "Shop",
            "Trạng thái",
            "Mô tả trạng thái",
            "Lý do hủy",
            "ĐVVC",
            "Mã vận đơn",
            "Người mua",
            "Tổng tiền",
            "Số tiền cuối cùng",
            "Hạn giao hàng",
            "Sản phẩm",
            "Phân loại",
            "SKU",
            "Mã trả hàng",
            "Đã đồng bộ Hub",
            "Tạo lúc",
            "Cập nhật lúc",
        }.Select(EscapeCsv)));

        foreach (var o in rows)
        {
            var shopLabel = o.ShopLogin ?? o.ShopName ?? o.ShopId?.ToString(CultureInfo.InvariantCulture) ?? o.ShopRowKey ?? string.Empty;
            var phanLoai = PhanLoaiExtractor.TuItemsJson(o.ItemsJson);
            var skuFromItems = PhanLoaiExtractor.SkuTuItemsJson(o.ItemsJson);
            var sku = !string.IsNullOrEmpty(skuFromItems)
                ? skuFromItems
                : OrdersTextRules.ExtractSku(o.ItemsSummary) ?? string.Empty;

            sb.AppendLine(string.Join(",", new[] {
                o.OrderSn,
                shopLabel,
                o.Status ?? string.Empty,
                o.StatusDescription ?? string.Empty,
                o.CancelReason ?? string.Empty,
                o.ShippingCarrier ?? string.Empty,
                o.TrackingNumber ?? string.Empty,
                o.BuyerName ?? string.Empty,
                o.TotalAmount?.ToString(CultureInfo.InvariantCulture) ?? o.TotalAmountText ?? string.Empty,
                o.FinalAmount?.ToString(CultureInfo.InvariantCulture) ?? o.FinalAmountText ?? string.Empty,
                o.ShipByDateText ?? o.ShipByDate ?? string.Empty,
                o.ItemsSummary ?? string.Empty,
                phanLoai,
                sku,
                o.ReturnRequestCode ?? string.Empty,
                o.HubSyncedAt ?? string.Empty,
                o.CreatedAt,
                o.UpdatedAt,
            }.Select(EscapeCsv)));
        }

        File.WriteAllText(fullPath, sb.ToString(), new UTF8Encoding(encoderShouldEmitUTF8Identifier: true));
        return new OrdersExportCsvResult(fullPath, rows.Count);
    }

    public async Task<OrdersReportShopVisitResult> ReportShopVisitAsync(
        OrdersReportShopVisitRequest req,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(req);
        if (!req.Ok)
        {
            return new OrdersReportShopVisitResult(false, 0, req.Message ?? "Shop visit was not successful.");
        }

        var shopUsername = FirstNonEmpty(req.ShopLogin, req.ShopName, req.ShopId, req.ShopRowKey);
        if (string.IsNullOrEmpty(shopUsername))
        {
            return new OrdersReportShopVisitResult(false, 0, "No shop identifier provided.");
        }

        var hubCfg = _db.GetHubConfigRecord();
        if (string.IsNullOrWhiteSpace(hubCfg.BaseUrl))
        {
            return new OrdersReportShopVisitResult(false, 0, "Hub Base URL is not configured.");
        }

        var visitedAt = _nowUtc().ToUniversalTime();
        if (!string.IsNullOrWhiteSpace(req.VisitedAt)
            && DateTimeOffset.TryParse(
                req.VisitedAt.Trim(),
                CultureInfo.InvariantCulture,
                DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal,
                out var parsedVisited))
        {
            visitedAt = parsedVisited;
        }

        try
        {
            var payload = new OrdersShopVisitRequest
            {
                ShopUsername = shopUsername,
                ShopName = FirstNonEmpty(req.ShopName, req.ShopLogin) ?? shopUsername,
                VisitedAt = visitedAt,
            };
            await _hubClient.PushOrdersShopVisitAsync(hubCfg.BaseUrl, hubCfg.ApiToken, payload, hubCfg.MachineCode, ct)
                .ConfigureAwait(false);
            return new OrdersReportShopVisitResult(true, 200, null);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (HubApiException ex)
        {
            return new OrdersReportShopVisitResult(false, (int?)ex.StatusCode ?? 0, ex.Message);
        }
        catch (HttpRequestException ex)
        {
            return new OrdersReportShopVisitResult(false, (int?)ex.StatusCode ?? 0, ex.Message);
        }
        catch (Exception ex)
        {
            return new OrdersReportShopVisitResult(false, 0, ex.Message);
        }
    }

    public OrdersProfileSettingsDto GetProfileSettings(OrdersGetProfileSettingsRequest req)
    {
        ArgumentNullException.ThrowIfNull(req);
        return _db.GetOrdersProfileSettings(req.ProfileId);
    }

    public OrdersSaveProfileSettingsResult SaveProfileSettings(OrdersSaveProfileSettingsRequest req)
    {
        ArgumentNullException.ThrowIfNull(req);
        var settings = _db.SaveOrdersProfileSettings(req);
        return new OrdersSaveProfileSettingsResult(true, settings);
    }

    public OrdersDecideAddressStepResult DecideAddressStep(OrdersDecideAddressStepRequest req)
    {
        ArgumentNullException.ThrowIfNull(req);
        if (req.ProfileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        var settings = _db.GetOrdersProfileSettings(req.ProfileId);
        var effectiveInvoiceDir = FirstNonEmpty(req.InvoiceDir, settings.InvoiceDir);
        var hasActiveAlert = _db.HasActivePickupAlert(req.ProfileId, req.ShopLogin, req.ShopRowKey);
        var step = OrdersPrepareRules.QuyetDinhBuocDiaChi(req.ToShip, effectiveInvoiceDir is not null, hasActiveAlert);

        return new OrdersDecideAddressStepResult(
            Step: OrdersPrepareRules.ToStepWireName(step),
            HasActiveAlert: hasActiveAlert,
            PickupProvince: settings.PickupProvince,
            InvoiceDir: effectiveInvoiceDir);
    }

    public OrdersNotifyConfigDto GetNotifyConfig() => _db.GetOrdersNotifyConfig();

    public OrdersSaveNotifyConfigResult SaveNotifyConfig(OrdersSaveNotifyConfigRequest req)
    {
        ArgumentNullException.ThrowIfNull(req);

        if (req.HasWebhookLoiApp)
        {
            var err = OrderNotifyService.KiemTraUrl(req.WebhookLoiApp);
            if (err is not null)
            {
                throw new SidecarValidationException($"Webhook cảnh báo lỗi app không hợp lệ: {err}");
            }
        }

        if (req.HasWebhookDonMoi)
        {
            var err = OrderNotifyService.KiemTraUrl(req.WebhookDonMoi);
            if (err is not null)
            {
                throw new SidecarValidationException($"Webhook báo đơn mới không hợp lệ: {err}");
            }
        }

        if (req.HasWebhookDonTra)
        {
            var err = OrderNotifyService.KiemTraUrl(req.WebhookDonTra);
            if (err is not null)
            {
                throw new SidecarValidationException($"Webhook báo đơn trả hàng không hợp lệ: {err}");
            }
        }

        var config = _db.SaveOrdersNotifyConfig(
            req.WebhookLoiApp,
            req.WebhookDonMoi,
            req.WebhookDonTra,
            req.HasWebhookLoiApp,
            req.HasWebhookDonMoi,
            req.HasWebhookDonTra,
            _nowUtc());
        return new OrdersSaveNotifyConfigResult(true, config);
    }

    public async Task<OrdersTestNotifyWebhookResult> TestNotifyWebhookAsync(
        OrdersTestNotifyWebhookRequest req,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(req);
        var url = (req.WebhookUrl ?? string.Empty).Trim();
        if (url.Length == 0)
        {
            throw new SidecarValidationException("Vui lòng nhập URL webhook Slack / Discord / Telegram.");
        }

        var urlErr = OrderNotifyService.KiemTraUrl(url);
        if (urlErr is not null)
        {
            throw new SidecarValidationException(urlErr);
        }

        var kenh = OrderNotifyService.NhanDienKenh(url);
        var label = string.IsNullOrWhiteSpace(req.ChannelLabel) ? "Webhook" : req.ChannelLabel.Trim();
        var nowLocal = _nowUtc().ToLocalTime().DateTime;
        var text = $"🔔 [New Shopee Tools] Kiểm tra kết nối thông báo Check đơn ({label}) — Máy: {Environment.MachineName} · Lúc: {nowLocal.ToString("dd/MM/yyyy HH:mm:ss", CultureInfo.InvariantCulture)}";

        var logs = new List<string>();
        var ok = await _notifyService.SendAsync(url, text, logs.Add, ct).ConfigureAwait(false);
        var msg = ok
            ? $"Đã gửi tin thử thành công qua {kenh}."
            : (logs.Count > 0 ? string.Join(" | ", logs) : $"Gửi tin thử qua {kenh} thất bại.");
        return new OrdersTestNotifyWebhookResult(ok, kenh.ToString(), msg);
    }

    public async Task<OrdersRecordPickupAlertResult> RecordPickupAlertAsync(
        OrdersRecordPickupAlertRequest req,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(req);
        if (req.ProfileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        var shopLogin = (req.ShopLogin ?? string.Empty).Trim();
        if (shopLogin.Length == 0)
        {
            throw new SidecarValidationException("shopLogin is required.");
        }

        var nowUtc = _nowUtc().ToUniversalTime();
        var alert = _db.RecordPickupAlertLocal(req.ProfileId, shopLogin, req.Province, nowUtc);
        var hubPushed = false;
        string? hubError = null;
        string? accountLogin = null;

        var hubCfg = _db.GetHubConfigRecord();
        if (!string.IsNullOrWhiteSpace(hubCfg.BaseUrl))
        {
            try
            {
                accountLogin = _db.GetProfileAccountLogin(req.ProfileId);
                var payload = new OrdersPickupAlertRequest
                {
                    AccountLogin = accountLogin,
                    ShopLogin = alert.ShopLogin,
                    Province = FirstNonEmpty(alert.Province),
                };
                var rev = await _hubClient.UpsertPickupAlertAsync(
                    hubCfg.BaseUrl,
                    hubCfg.ApiToken,
                    payload,
                    hubCfg.MachineCode,
                    ct).ConfigureAwait(false);
                _db.MarkPickupAlertPushed(req.ProfileId, alert.ShopLogin, rev, pushedDismissed: false);
                alert = _db.GetPickupAlert(req.ProfileId, alert.ShopLogin) ?? alert;
                hubPushed = true;
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception ex)
            {
                hubError = ex.Message;
            }
        }

        var slackSent = false;
        var slackThrottled = false;
        string? slackError = null;

        if (req.NotifySlack == true)
        {
            var throttleKey = $"{req.ProfileId}:{alert.ShopLogin}";
            DateTimeOffset? previousSent = null;
            var reserved = false;

            if (req.ThrottleRepeat == true)
            {
                while (true)
                {
                    if (_pickupSlackSentAt.TryGetValue(throttleKey, out var lastSent))
                    {
                        if ((nowUtc - lastSent) < PickupAlertSlackThrottle)
                        {
                            slackThrottled = true;
                            break;
                        }

                        if (_pickupSlackSentAt.TryUpdate(throttleKey, nowUtc, lastSent))
                        {
                            previousSent = lastSent;
                            reserved = true;
                            break;
                        }
                    }
                    else if (_pickupSlackSentAt.TryAdd(throttleKey, nowUtc))
                    {
                        reserved = true;
                        break;
                    }
                }
            }
            else
            {
                while (true)
                {
                    if (_pickupSlackSentAt.TryGetValue(throttleKey, out var existingSent))
                    {
                        if (_pickupSlackSentAt.TryUpdate(throttleKey, nowUtc, existingSent))
                        {
                            previousSent = existingSent;
                            reserved = true;
                            break;
                        }
                    }
                    else if (_pickupSlackSentAt.TryAdd(throttleKey, nowUtc))
                    {
                        reserved = true;
                        break;
                    }
                }
            }

            void RollbackThrottle()
            {
                if (!reserved)
                {
                    return;
                }

                if (previousSent is { } prev)
                {
                    _pickupSlackSentAt.TryUpdate(throttleKey, prev, nowUtc);
                }
                else
                {
                    _pickupSlackSentAt.TryRemove(new KeyValuePair<string, DateTimeOffset>(throttleKey, nowUtc));
                }
            }

            if (!slackThrottled)
            {
                var notifyCfg = _db.GetOrdersNotifyConfig();
                var shopDisplay = FirstNonEmpty(req.ShopName, alert.ShopLogin) ?? alert.ShopLogin;
                accountLogin ??= _db.GetProfileAccountLogin(req.ProfileId);

                if (!string.IsNullOrWhiteSpace(notifyCfg.WebhookLoiApp))
                {
                    try
                    {
                        var logs = new List<string>();
                        var text = OrderNotifyService.TaoTinNhanLoiDiaChi(
                            accountLogin,
                            shopDisplay,
                            alert.Province,
                            Environment.MachineName,
                            nowUtc.ToLocalTime().DateTime,
                            req.Reason);
                        var ok = await _notifyService.SendAsync(notifyCfg.WebhookLoiApp, text, logs.Add, ct)
                            .ConfigureAwait(false);
                        if (ok)
                        {
                            slackSent = true;
                        }
                        else
                        {
                            RollbackThrottle();
                            slackError = logs.Count > 0
                                ? string.Join(" | ", logs)
                                : "Gửi thông báo Slack thất bại.";
                        }
                    }
                    catch (OperationCanceledException) when (ct.IsCancellationRequested)
                    {
                        RollbackThrottle();
                        throw;
                    }
                    catch (Exception ex)
                    {
                        RollbackThrottle();
                        slackError = ex.Message;
                    }
                }
                else if (!string.IsNullOrWhiteSpace(hubCfg.BaseUrl))
                {
                    try
                    {
                        var detail = string.IsNullOrWhiteSpace(req.Reason)
                            ? alert.Province
                            : $"{alert.Province} — {req.Reason.Trim()}";
                        await _hubClient.ReportOrdersAppAlertAsync(
                            hubCfg.BaseUrl,
                            hubCfg.ApiToken,
                            new OrdersAppAlertRequest
                            {
                                Kind = "khong_dat_duoc_dia_chi",
                                MachineName = Environment.MachineName,
                                AccountLabel = accountLogin,
                                ShopName = shopDisplay,
                                Detail = detail,
                            },
                            hubCfg.MachineCode,
                            ct).ConfigureAwait(false);
                        slackSent = true;
                    }
                    catch (OperationCanceledException) when (ct.IsCancellationRequested)
                    {
                        RollbackThrottle();
                        throw;
                    }
                    catch (Exception ex)
                    {
                        RollbackThrottle();
                        slackError = ex.Message;
                    }
                }
                else
                {
                    RollbackThrottle();
                    slackError = "Chưa cấu hình Slack Webhook cảnh báo lỗi.";
                }
            }
        }

        return new OrdersRecordPickupAlertResult(alert, hubPushed, hubError, slackSent, slackThrottled, slackError);
    }

    public async Task<OrdersDismissPickupAlertResult> DismissPickupAlertAsync(
        OrdersDismissPickupAlertRequest req,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(req);
        if (req.ProfileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        var shopLogin = (req.ShopLogin ?? string.Empty).Trim();
        if (shopLogin.Length == 0)
        {
            throw new SidecarValidationException("shopLogin is required.");
        }

        _db.DismissPickupAlertLocal(req.ProfileId, shopLogin, _nowUtc());
        _pickupSlackSentAt.TryRemove($"{req.ProfileId}:{shopLogin}", out _);
        var hubPushed = false;
        string? hubError = null;

        var hubCfg = _db.GetHubConfigRecord();
        if (!string.IsNullOrWhiteSpace(hubCfg.BaseUrl))
        {
            try
            {
                var accountLogin = _db.GetProfileAccountLogin(req.ProfileId);
                var payload = new OrdersPickupAlertRequest
                {
                    AccountLogin = accountLogin,
                    ShopLogin = shopLogin,
                };
                var rev = await _hubClient.DismissPickupAlertAsync(
                    hubCfg.BaseUrl,
                    hubCfg.ApiToken,
                    payload,
                    hubCfg.MachineCode,
                    ct).ConfigureAwait(false);
                _db.MarkPickupAlertPushed(req.ProfileId, shopLogin, rev, pushedDismissed: true);
                hubPushed = true;
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception ex)
            {
                hubError = ex.Message;
            }
        }

        return new OrdersDismissPickupAlertResult(true, hubPushed, hubError);
    }

    public OrdersListPickupAlertsResult ListPickupAlerts(OrdersListPickupAlertsRequest req)
    {
        ArgumentNullException.ThrowIfNull(req);
        var alerts = _db.ListPickupAlerts(req.ProfileId, req.ActiveOnly ?? false);
        return new OrdersListPickupAlertsResult(alerts);
    }

    public async Task<OrdersRecordPreparedOrderResult> RecordPreparedOrderAsync(
        OrdersRecordPreparedOrderRequest req,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(req);
        if (req.ProfileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        var orderSn = (req.OrderSn ?? string.Empty).Trim();
        if (orderSn.Length == 0)
        {
            throw new SidecarValidationException("orderSn is required.");
        }

        var normalizedReq = req with { OrderSn = orderSn };
        var effectiveInvoiceDir = FirstNonEmpty(req.InvoiceDir, _db.GetOrdersProfileSettings(req.ProfileId).InvoiceDir);

        var slipSaved = false;
        string? slipPath = null;
        string? slipError = null;
        if (!string.IsNullOrWhiteSpace(req.SlipBase64))
        {
            slipSaved = SlipFiles.TrySaveSlip(req.SlipBase64, orderSn, effectiveInvoiceDir, out slipPath, out slipError);
        }

        // Always count/mark prepared even if saving the slip PDF fails (matches ShopFlowRunner invariant).
        var (markedPrepared, trackingUpdated) = _db.MarkOrderPrepared(normalizedReq, _nowUtc());

        var hubSlipUploaded = false;
        string? hubSlipError = null;
        if (slipSaved && slipPath is not null)
        {
            var shopUsername = FirstNonEmpty(req.ShopLogin, req.ShopName, req.ShopId, req.ShopRowKey);
            if (shopUsername is null)
            {
                var identity = _db.GetOrderShopIdentity(orderSn);
                shopUsername = FirstNonEmpty(identity.ShopLogin, identity.ShopName, identity.ShopId, identity.ShopRowKey);
            }

            (hubSlipUploaded, hubSlipError) = await TryUploadSlipToHubAsync(
                orderSn,
                slipPath,
                shopUsername,
                FirstNonEmpty(req.ShopName, req.ShopLogin),
                ct).ConfigureAwait(false);
        }

        return new OrdersRecordPreparedOrderResult(
            OrderSn: orderSn,
            MarkedPrepared: markedPrepared,
            SlipSaved: slipSaved,
            SlipPath: slipPath,
            SlipError: slipError,
            TrackingUpdated: trackingUpdated,
            HubSlipUploaded: hubSlipUploaded,
            HubSlipError: hubSlipError);
    }

    public OrdersListMissingSlipsResult ListMissingSlips(OrdersListMissingSlipsRequest req)
    {
        ArgumentNullException.ThrowIfNull(req);
        if (req.ProfileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        var effectiveInvoiceDir = FirstNonEmpty(req.InvoiceDir, _db.GetOrdersProfileSettings(req.ProfileId).InvoiceDir);
        if (effectiveInvoiceDir is null)
        {
            return new OrdersListMissingSlipsResult([], 0, 0, null);
        }

        var missing = _db.GetMissingSlipCandidates(
            req.ProfileId,
            req.ShopId,
            req.ShopRowKey,
            req.ShopLogin,
            effectiveInvoiceDir);
        var cap = req.Cap ?? OrdersPrepareRules.TranTaiLaiPhieuMoiShop;
        var (canTai, conLai) = OrdersPrepareRules.ChiaTheoTranTaiLaiPhieu(missing, cap);

        return new OrdersListMissingSlipsResult(canTai.ToList(), conLai, missing.Count, effectiveInvoiceDir);
    }

    public async Task<OrdersSaveSlipPdfResult> SaveSlipPdfAsync(
        OrdersSaveSlipPdfRequest req,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(req);
        if (req.ProfileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        var orderSn = (req.OrderSn ?? string.Empty).Trim();
        if (orderSn.Length == 0)
        {
            throw new SidecarValidationException("orderSn is required.");
        }

        var effectiveInvoiceDir = FirstNonEmpty(req.InvoiceDir, _db.GetOrdersProfileSettings(req.ProfileId).InvoiceDir);
        var saved = SlipFiles.TrySaveSlip(req.SlipBase64, orderSn, effectiveInvoiceDir, out var slipPath, out var error);

        var hubUploaded = false;
        string? hubError = null;
        if (saved && slipPath is not null && (req.UploadToHub ?? true))
        {
            var identity = _db.GetOrderShopIdentity(orderSn);
            var shopUsername = FirstNonEmpty(identity.ShopLogin, identity.ShopName, identity.ShopId, identity.ShopRowKey);
            (hubUploaded, hubError) = await TryUploadSlipToHubAsync(
                orderSn,
                slipPath,
                shopUsername,
                FirstNonEmpty(identity.ShopName, identity.ShopLogin),
                ct).ConfigureAwait(false);
        }

        return new OrdersSaveSlipPdfResult(orderSn, saved, slipPath, error, hubUploaded, hubError);
    }

    public OrdersGetSlipInfoResult GetSlipInfo(OrdersGetSlipInfoRequest req)
    {
        ArgumentNullException.ThrowIfNull(req);
        if (req.ProfileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        var orderSn = (req.OrderSn ?? string.Empty).Trim();
        if (orderSn.Length == 0)
        {
            throw new SidecarValidationException("orderSn is required.");
        }

        var effectiveInvoiceDir = FirstNonEmpty(req.InvoiceDir, _db.GetOrdersProfileSettings(req.ProfileId).InvoiceDir);
        if (effectiveInvoiceDir is null)
        {
            return new OrdersGetSlipInfoResult(orderSn, Exists: false, ValidPdf: false, SlipPath: null);
        }

        var path = SlipFiles.SlipPath(effectiveInvoiceDir, orderSn);
        var exists = File.Exists(path);
        var validPdf = exists && SlipFiles.SlipFileIsValidPdf(path);
        return new OrdersGetSlipInfoResult(orderSn, exists, validPdf, path);
    }

    public GsheetConfigViewDto GetGsheetConfig()
    {
        var rec = _db.GetOrdersSharedConfig();
        return ToGsheetConfigView(rec);
    }

    public async Task<OrdersSaveGsheetConfigResult> SaveGsheetConfigAsync(
        OrdersSaveGsheetConfigRequest req,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(req);

        var existing = _db.GetOrdersSharedConfig();
        var nextUrl = (req.HasWebAppUrl ? req.WebAppUrl : existing.WebAppUrl)?.Trim() ?? string.Empty;
        var nextTab = (req.HasTabName ? req.TabName : existing.TabName)?.Trim() ?? string.Empty;
        var nextSheet2 = (req.HasSheet2 ? req.Sheet2 : existing.Sheet2)?.Trim() ?? string.Empty;

        var urlErr = GsheetConfigSync.KiemTraUrl(nextUrl);
        if (urlErr is not null)
        {
            throw new SidecarValidationException(urlErr);
        }

        var sheet2Err = GsheetConfigSync.KiemTraSheet2(nextSheet2);
        if (sheet2Err is not null)
        {
            throw new SidecarValidationException(sheet2Err);
        }

        var saved = _db.SaveOrdersSharedConfig(nextUrl, nextTab, nextSheet2, _nowUtc());
        var view = ToGsheetConfigView(saved);

        var hubPushed = false;
        string? hubError = null;
        if (req.PushToHub == true)
        {
            if (!GsheetConfigSync.NenDayLenHub(saved.WebAppUrl))
            {
                hubError = "Empty Web App URL is not pushed to Hub.";
            }
            else
            {
                var hubCfg = _db.GetHubConfigRecord();
                if (string.IsNullOrWhiteSpace(hubCfg.BaseUrl))
                {
                    hubError = "Hub Base URL is not configured.";
                }
                else
                {
                    try
                    {
                        var payload = new OrdersSharedConfig
                        {
                            GsheetWebAppUrl = saved.WebAppUrl,
                            GsheetTabName = saved.TabName,
                            GsheetSheet2 = saved.Sheet2,
                        };
                        hubPushed = await _hubClient.PostOrdersConfigAsync(
                            hubCfg.BaseUrl,
                            hubCfg.ApiToken,
                            payload,
                            hubCfg.MachineCode,
                            ct).ConfigureAwait(false);
                    }
                    catch (OperationCanceledException) when (ct.IsCancellationRequested)
                    {
                        throw;
                    }
                    catch (Exception ex)
                    {
                        hubError = ex.Message;
                    }
                }
            }
        }

        return new OrdersSaveGsheetConfigResult(true, view, hubPushed, hubError);
    }

    public async Task<OrdersPullGsheetConfigResult> PullGsheetConfigFromHubAsync(CancellationToken ct = default)
    {
        var local = _db.GetOrdersSharedConfig();
        var hubCfg = _db.GetHubConfigRecord();
        if (string.IsNullOrWhiteSpace(hubCfg.BaseUrl))
        {
            return new OrdersPullGsheetConfigResult(
                Fetched: false,
                Applied: false,
                Config: ToGsheetConfigView(local),
                Message: "Hub Base URL is not configured.");
        }

        OrdersSharedConfig? remote;
        try
        {
            remote = await _hubClient.GetOrdersConfigAsync(
                hubCfg.BaseUrl,
                hubCfg.ApiToken,
                hubCfg.MachineCode,
                ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            return new OrdersPullGsheetConfigResult(
                Fetched: false,
                Applied: false,
                Config: ToGsheetConfigView(local),
                Message: ex.Message);
        }

        if (remote is null)
        {
            return new OrdersPullGsheetConfigResult(
                Fetched: false,
                Applied: false,
                Config: ToGsheetConfigView(local),
                Message: "Hub returned empty orders config.");
        }

        var decision = GsheetConfigSync.QuyetDinhApBanHub(
            remote.GsheetWebAppUrl,
            remote.GsheetTabName,
            remote.GsheetSheet2,
            local.WebAppUrl,
            local.TabName,
            local.Sheet2);

        if (!decision.Ap)
        {
            var reason = string.IsNullOrWhiteSpace(remote.GsheetWebAppUrl)
                ? "Hub Google Sheet URL is empty; kept local config."
                : "Local config already matches Hub.";
            return new OrdersPullGsheetConfigResult(
                Fetched: true,
                Applied: false,
                Config: ToGsheetConfigView(local),
                Message: reason);
        }

        var saved = _db.SaveOrdersSharedConfig(decision.Url, decision.Tab, decision.Sheet2, _nowUtc());
        return new OrdersPullGsheetConfigResult(
            Fetched: true,
            Applied: true,
            Config: ToGsheetConfigView(saved),
            Message: "Applied Google Sheet config from Hub.");
    }

    public async Task<OrdersPushToGsheetResult> PushToGsheetAsync(
        OrdersPushToGsheetRequest req,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(req);
        await _gsheetPushGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            return await PushToGsheetCoreAsync(req, ct).ConfigureAwait(false);
        }
        finally
        {
            _gsheetPushGate.Release();
        }
    }

    private async Task<OrdersPushToGsheetResult> PushToGsheetCoreAsync(
        OrdersPushToGsheetRequest req,
        CancellationToken ct)
    {
        var warnings = new List<string>();
        var pending = _db.GetPendingOrdersForGsheet(req.ProfileId, req.ShopId, req.ShopRowKey);
        var cfg = _db.GetOrdersSharedConfig();

        if (string.IsNullOrWhiteSpace(cfg.WebAppUrl))
        {
            return new OrdersPushToGsheetResult(
                Skipped: true,
                SkipReason: "missing_gsheet_url",
                OrdersConsidered: pending.Count,
                OrdersSent: 0,
                OrdersAdded: 0,
                OrdersUpdated: 0,
                OrdersWithFile: 0,
                OrdersErrors: 0,
                OrdersGenSkipped: 0,
                ReturnCodesSent: 0,
                ReturnCodesMarked: 0,
                ReturnCodesSkipped: 0,
                Warnings: warnings);
        }

        var nowUtc = _nowUtc().ToUniversalTime();
        var nowLocal = nowUtc.ToLocalTime().DateTime;
        var ngay = nowLocal.ToString("dd/MM/yyyy", CultureInfo.InvariantCulture);
        var autoTab = GsheetTabName.ForMonth(nowLocal);
        var defaultTab = string.IsNullOrEmpty(cfg.TabName) ? autoTab : cfg.TabName;
        var sheet2 = GsheetConfigSync.BocIdSheet(cfg.Sheet2);
        var tenShopFallback = FirstNonEmpty(
            req.ShopLogin,
            req.ProfileId is > 0 ? _db.GetProfileAccountLogin(req.ProfileId.Value) : null);

        var invoiceDirCache = new Dictionary<long, string?>();
        var rowsByTab = new Dictionary<string, List<GsheetOrderRow>>(StringComparer.Ordinal);
        var daHuyByMaDon = new Dictionary<string, bool>(StringComparer.Ordinal);
        var coVanDonByMaDon = new Dictionary<string, bool>(StringComparer.Ordinal);
        var coUocTinhByMaDon = new Dictionary<string, bool>(StringComparer.Ordinal);
        var coDonTraHangByMaDon = new Dictionary<string, bool>(StringComparer.Ordinal);
        var genByMaDon = new Dictionary<string, long>(StringComparer.Ordinal);
        var ordersSent = 0;

        foreach (var p in pending)
        {
            var daHuy = OrdersTextRules.LaDonHuy(p.Status, p.StatusDescription, p.CancelReason);
            var coVanDon = !string.IsNullOrWhiteSpace(p.TrackingNumber);
            if (daHuy && !coVanDon && !p.DaTungGhiSheet)
            {
                continue;
            }

            string? fileName = null;
            string? fileBase64 = null;
            if (string.IsNullOrEmpty(p.GsheetFileUrl) && p.ProfileId is > 0)
            {
                var pid = p.ProfileId.Value;
                if (!invoiceDirCache.TryGetValue(pid, out var invoiceDir))
                {
                    invoiceDir = _db.GetOrdersProfileSettings(pid).InvoiceDir;
                    invoiceDirCache[pid] = invoiceDir;
                }

                if (!string.IsNullOrWhiteSpace(invoiceDir))
                {
                    var safeName = SlipFiles.SanitizeFileName(p.OrderSn);
                    var path = SlipFiles.SlipPath(invoiceDir, p.OrderSn);
                    if (SlipFiles.TryReadSlipBase64(path, warnings.Add, out var b64) && b64 is not null)
                    {
                        fileName = safeName + ".pdf";
                        fileBase64 = b64;
                    }
                }
            }

            var coFileBoSung = fileBase64 is not null;
            if (!GsheetOrderObligation.ConNghiaVuGhiSheet(
                    p.Status,
                    p.StatusDescription,
                    p.CancelReason,
                    p.TrackingNumber,
                    p.FinalAmount,
                    p.ReturnRequestCode,
                    p.DaGhiSheet,
                    p.DaTungGhiSheet,
                    p.GsheetDaHuy,
                    p.GsheetDaCoVanDon,
                    p.GsheetDaCoUocTinh,
                    p.GsheetDaCoDonTraHang,
                    coFileBoSung))
            {
                continue;
            }

            var coUocTinh = p.FinalAmount is not null;
            var coDonTraHang = !string.IsNullOrWhiteSpace(p.ReturnRequestCode);
            daHuyByMaDon[p.OrderSn] = daHuy;
            coVanDonByMaDon[p.OrderSn] = coVanDon;
            coUocTinhByMaDon[p.OrderSn] = coUocTinh;
            coDonTraHangByMaDon[p.OrderSn] = coDonTraHang;
            genByMaDon[p.OrderSn] = p.GsheetPushGen;

            var tab = string.IsNullOrEmpty(p.GsheetTab) ? defaultTab : p.GsheetTab;
            if (!rowsByTab.TryGetValue(tab, out var tabRows))
            {
                tabRows = [];
                rowsByTab[tab] = tabRows;
            }

            var cotSanPham = SanPhamDonParser.CotGsheet(p.ItemsJson);
            var phanLoai = cotSanPham is null
                ? PhanLoaiExtractor.TuItemsJson(p.ItemsJson)
                : cotSanPham.PhanLoai;
            var maSp = cotSanPham is null ? p.Sku : cotSanPham.Sku;
            var tenShop = FirstNonEmpty(p.ShopLogin, tenShopFallback);

            tabRows.Add(new GsheetOrderRow(
                MaDon: p.OrderSn,
                MaVanDon: p.TrackingNumber,
                FileName: fileName,
                FileBase64: fileBase64,
                DonTraHang: coDonTraHang ? p.ReturnRequestCode : null,
                DoanhThu: GsheetMoney.Chon(p.FinalAmount, p.TotalAmount, daHuy),
                Ngay: ngay,
                TenShop: tenShop,
                PhanLoai: string.IsNullOrWhiteSpace(phanLoai) ? null : phanLoai,
                Sku: string.IsNullOrWhiteSpace(maSp) ? null : maSp,
                DaHuy: daHuy));
            ordersSent++;
        }

        int ordersAdded = 0, ordersUpdated = 0, ordersWithFile = 0, ordersErrors = 0, ordersGenSkipped = 0;
        if (rowsByTab.Count > 0)
        {
            try
            {
                foreach (var (tabName, tabRows) in rowsByTab)
                {
                    var results = await _gsheetService.PushAsync(
                        cfg.WebAppUrl,
                        tabName,
                        tabRows,
                        warnings.Add,
                        ct,
                        sheet2).ConfigureAwait(false);

                    foreach (var r in results)
                    {
                        if (r.Ok)
                        {
                            var daHuy = daHuyByMaDon.TryGetValue(r.MaDon, out var dh) && dh;
                            var coVanDon = coVanDonByMaDon.TryGetValue(r.MaDon, out var cv) && cv;
                            var coUocTinh = coUocTinhByMaDon.TryGetValue(r.MaDon, out var cu) && cu;
                            var coDonTraHang = coDonTraHangByMaDon.TryGetValue(r.MaDon, out var cth) && cth;
                            var gen = genByMaDon.TryGetValue(r.MaDon, out var g) ? g : -1L;
                            var updatedFlags = _db.MarkGsheetSynced(
                                r.MaDon,
                                r.FileUrl,
                                daHuy,
                                coVanDon,
                                coUocTinh,
                                coDonTraHang,
                                tabName,
                                nowUtc,
                                gen);
                            if (updatedFlags == 0)
                            {
                                ordersGenSkipped++;
                            }

                            if (r.Added) ordersAdded++;
                            else ordersUpdated++;
                            if (!string.IsNullOrEmpty(r.FileUrl)) ordersWithFile++;
                        }
                        else
                        {
                            ordersErrors++;
                            warnings.Add($"{r.MaDon}: {r.Error}");
                        }
                    }
                }
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception ex)
            {
                warnings.Add($"GSheet orders push error: {ex.Message}");
            }
        }

        int returnCodesSent = 0, returnCodesMarked = 0, returnCodesSkipped = 0;
        if (req.IncludeReturnCodes ?? true)
        {
            var pendingReturns = _db.GetPendingReturnCodesForGsheet(shopKey: null, maxAgeDays: 14, nowUtc: nowUtc);
            if (pendingReturns.Count > 0)
            {
                var activeOrderSns = _db.GetAllOrderSns();
                var profileShopKeys = req.ProfileId is > 0 ? _db.GetShopKeysForProfile(req.ProfileId.Value) : null;
                var normShopId = FirstNonEmpty(req.ShopId);
                var normRowKey = FirstNonEmpty(req.ShopRowKey);
                var tabMap = _db.GetGsheetTabsMap();

                var rcByTab = new Dictionary<string, Dictionary<string, string>>(StringComparer.Ordinal);
                foreach (var rc in pendingReturns)
                {
                    // Only push return_codes whose order_sn is NOT in active orders (already cleaned).
                    if (activeOrderSns.Contains(rc.OrderSn))
                    {
                        continue;
                    }

                    if (normShopId is not null && !string.Equals(rc.ShopId, normShopId, StringComparison.Ordinal))
                    {
                        continue;
                    }

                    if (normRowKey is not null && !string.Equals(rc.ShopRowKey, normRowKey, StringComparison.Ordinal))
                    {
                        continue;
                    }

                    if (profileShopKeys is not null
                        && (rc.ShopKey is null || !profileShopKeys.Contains(rc.ShopKey)))
                    {
                        continue;
                    }

                    var tab = tabMap.TryGetValue(rc.OrderSn, out var remembered) && !string.IsNullOrEmpty(remembered)
                        ? remembered
                        : defaultTab;
                    if (!rcByTab.TryGetValue(tab, out var bySn))
                    {
                        bySn = new Dictionary<string, string>(StringComparer.Ordinal);
                        rcByTab[tab] = bySn;
                    }

                    // Ordered oldest -> newest, so overwriting keeps the newest return code for each order_sn.
                    bySn[rc.OrderSn] = rc.ReturnCode;
                }

                if (rcByTab.Count > 0)
                {
                    try
                    {
                        foreach (var (tabName, sentByOrderSn) in rcByTab)
                        {
                            var rcRows = sentByOrderSn
                                .Select(kv => new GsheetReturnCodeRow(MaDon: kv.Key, DonTraHang: kv.Value))
                                .ToList();
                            returnCodesSent += rcRows.Count;

                            var results = await _gsheetService.PushReturnCodesAsync(
                                cfg.WebAppUrl,
                                tabName,
                                rcRows,
                                warnings.Add,
                                ct,
                                sheet2).ConfigureAwait(false);

                            foreach (var r in results)
                            {
                                if (r.Ok && r.BoQua)
                                {
                                    returnCodesSkipped++;
                                }
                                else if (r.Ok && sentByOrderSn.TryGetValue(r.MaDon, out var sentCode))
                                {
                                    returnCodesMarked += _db.MarkReturnCodeGsheetPushed(sentCode, nowUtc);
                                }
                                else if (r.Ok)
                                {
                                    returnCodesSkipped++;
                                    warnings.Add($"GSheet return code mismatch for order '{r.MaDon}'.");
                                }
                                else
                                {
                                    warnings.Add($"GSheet return code {r.MaDon}: {r.Error}");
                                }
                            }
                        }
                    }
                    catch (OperationCanceledException) when (ct.IsCancellationRequested)
                    {
                        throw;
                    }
                    catch (Exception ex)
                    {
                        warnings.Add($"GSheet return codes push error: {ex.Message}");
                    }
                }
            }
        }

        return new OrdersPushToGsheetResult(
            Skipped: false,
            SkipReason: null,
            OrdersConsidered: pending.Count,
            OrdersSent: ordersSent,
            OrdersAdded: ordersAdded,
            OrdersUpdated: ordersUpdated,
            OrdersWithFile: ordersWithFile,
            OrdersErrors: ordersErrors,
            OrdersGenSkipped: ordersGenSkipped,
            ReturnCodesSent: returnCodesSent,
            ReturnCodesMarked: returnCodesMarked,
            ReturnCodesSkipped: returnCodesSkipped,
            Warnings: warnings);
    }

    public OrdersResetGsheetFlagsResult ResetGsheetFlags(OrdersResetGsheetFlagsRequest req)
    {
        ArgumentNullException.ThrowIfNull(req);
        var count = _db.ResetGsheetFlags(req.ProfileId, req.ShopId, req.ShopRowKey, req.OrderSns);
        return new OrdersResetGsheetFlagsResult(count);
    }

    public async Task<OrdersSyncPickupAlertsResult> SyncPickupAlertsAsync(
        OrdersSyncPickupAlertsRequest req,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(req);
        if (req.ProfileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        var hubCfg = _db.GetHubConfigRecord();
        if (string.IsNullOrWhiteSpace(hubCfg.BaseUrl))
        {
            var localActive = _db.ListPickupAlerts(req.ProfileId, activeOnly: true).Count;
            return new OrdersSyncPickupAlertsResult(0, 0, 0, localActive, "Hub Base URL is not configured.");
        }

        var accountLogin = _db.GetProfileAccountLogin(req.ProfileId);
        List<OrdersPickupAlertItem> hubAlerts;
        try
        {
            hubAlerts = await _hubClient.GetPickupAlertsAsync(
                hubCfg.BaseUrl,
                hubCfg.ApiToken,
                accountLogin,
                hubCfg.MachineCode,
                ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            var localActive = _db.ListPickupAlerts(req.ProfileId, activeOnly: true).Count;
            return new OrdersSyncPickupAlertsResult(0, 0, 0, localActive, ex.Message);
        }

        var localByShop = _db.ListPickupAlerts(req.ProfileId, activeOnly: false)
            .ToDictionary(a => a.ShopLogin, StringComparer.Ordinal);
        var hubByShop = new Dictionary<string, OrdersPickupAlertItem>(StringComparer.Ordinal);
        foreach (var item in hubAlerts)
        {
            var login = (item.ShopLogin ?? string.Empty).Trim();
            if (login.Length > 0)
            {
                hubByShop[login] = item;
            }
        }

        var allShops = new HashSet<string>(localByShop.Keys, StringComparer.Ordinal);
        allShops.UnionWith(hubByShop.Keys);

        var pushed = 0;
        var pulledApplied = 0;
        var keptLocal = 0;
        string? firstError = null;
        var nowUtc = _nowUtc().ToUniversalTime();

        foreach (var shopLogin in allShops.OrderBy(s => s, StringComparer.Ordinal))
        {
            var localCoDong = localByShop.TryGetValue(shopLogin, out var local);
            var hubCoDong = hubByShop.TryGetValue(shopLogin, out var hub);
            var action = PickupAlertMerge.QuyetDinh(
                localCoDong: localCoDong,
                localChoDay: local?.ChoDay ?? false,
                localHubRev: local?.HubRev ?? 0L,
                hubCoDong: hubCoDong,
                hubRev: hub?.Rev ?? 0L);

            switch (action)
            {
                case MergePickupAlertAction.DayLenHub:
                    try
                    {
                        var isDismissed = local!.DismissedAt is not null;
                        var alertReq = new OrdersPickupAlertRequest
                        {
                            AccountLogin = accountLogin,
                            ShopLogin = shopLogin,
                            Province = isDismissed ? null : FirstNonEmpty(local.Province),
                        };
                        var rev = isDismissed
                            ? await _hubClient.DismissPickupAlertAsync(
                                hubCfg.BaseUrl,
                                hubCfg.ApiToken,
                                alertReq,
                                hubCfg.MachineCode,
                                ct).ConfigureAwait(false)
                            : await _hubClient.UpsertPickupAlertAsync(
                                hubCfg.BaseUrl,
                                hubCfg.ApiToken,
                                alertReq,
                                hubCfg.MachineCode,
                                ct).ConfigureAwait(false);
                        _db.MarkPickupAlertPushed(req.ProfileId, shopLogin, rev, pushedDismissed: isDismissed);
                        pushed++;
                    }
                    catch (OperationCanceledException) when (ct.IsCancellationRequested)
                    {
                        throw;
                    }
                    catch (Exception ex)
                    {
                        firstError ??= ex.Message;
                    }
                    break;

                case MergePickupAlertAction.TheoHub:
                    _db.ApplyPickupAlertFromHub(
                        req.ProfileId,
                        shopLogin,
                        hub!.Province,
                        hub.Dismissed,
                        hub.Rev,
                        nowUtc);
                    pulledApplied++;
                    break;

                case MergePickupAlertAction.GiuNguyen:
                    keptLocal++;
                    break;
            }
        }

        var activeCount = _db.ListPickupAlerts(req.ProfileId, activeOnly: true).Count;
        return new OrdersSyncPickupAlertsResult(pushed, pulledApplied, keptLocal, activeCount, firstError);
    }

    public async Task<OrdersDashboardStatsResult> GetDashboardStatsAsync(
        OrdersDashboardStatsRequest? req = null,
        CancellationToken ct = default)
    {
        var r = req ?? new OrdersDashboardStatsRequest();
        if (!TryParseIsoDate(r.FromDate, out var fromLocalDate)
            || !TryParseIsoDate(r.ToDate, out var toLocalDate))
        {
            const string msg = "Hãy chọn đầy đủ Từ ngày và Đến ngày để xem thống kê.";
            return InvalidDashboardStats(msg);
        }

        if (fromLocalDate > toLocalDate)
        {
            var msg = $"Khoảng ngày không hợp lệ: \"Từ ngày\" phải nhỏ hơn hoặc bằng \"Đến ngày\" ({fromLocalDate:dd/MM/yyyy} - {toLocalDate:dd/MM/yyyy}).";
            return InvalidDashboardStats(msg);
        }

        var fromUtc = TimeZoneInfo.ConvertTimeToUtc(
            DateTime.SpecifyKind(fromLocalDate, DateTimeKind.Unspecified), TimeZoneInfo.Local);
        var toUtcExclusive = TimeZoneInfo.ConvertTimeToUtc(
            DateTime.SpecifyKind(toLocalDate.AddDays(1), DateTimeKind.Unspecified), TimeZoneInfo.Local);
        var shop = FirstNonEmpty(r.ShopLogin);

        var (localRows, localShopOptions) = _db.LoadOrdersForDashboard(fromUtc, toUtcExclusive, shop);
        var hubCfg = _db.GetHubConfigRecord();
        var shouldQueryHub = (r.PreferHub ?? true) && !string.IsNullOrWhiteSpace(hubCfg.BaseUrl);

        if (shouldQueryHub)
        {
            var shared = await _hubClient.GetOrderStatisticsAsync(
                hubCfg.BaseUrl,
                hubCfg.ApiToken,
                fromUtc,
                toUtcExclusive,
                shop,
                hubCfg.MachineCode,
                ct).ConfigureAwait(false);

            if (shared is not null)
            {
                if (shared.TotalOrders == 0 && localRows.Count > 0)
                {
                    return BuildLocalDashboardStats(
                        localRows,
                        localShopOptions,
                        shop,
                        fromLocalDate,
                        toLocalDate,
                        sourceKind: "hub_empty_local_fallback",
                        sourceText: string.Format(CultureInfo.InvariantCulture, SourceHubEmptyFallbackFormat, localRows.Count),
                        sourceTooltip: LocalMissingWarningTooltip);
                }

                var mergedShops = localShopOptions
                    .Concat(shared.ShopRows.Select(s => s.Shop?.Trim() ?? string.Empty).Where(s => s.Length > 0))
                    .Distinct(StringComparer.CurrentCultureIgnoreCase)
                    .OrderBy(s => s, StringComparer.CurrentCultureIgnoreCase)
                    .ToList();

                var statusRows = shared.StatusRows
                    .Select(x => new OrdersDashboardBreakdownDto(x.Label, x.OrderCount, x.Value, x.Percentage))
                    .OrderByDescending(x => x.OrderCount)
                    .ThenBy(x => x.Label, StringComparer.CurrentCultureIgnoreCase)
                    .ToList();
                var shopRows = shared.ShopRows
                    .Select(x => new OrdersDashboardShopRowDto(x.Shop, x.OrderCount, x.ItemCount, x.Revenue, x.Average, x.TrackingRate))
                    .OrderByDescending(x => x.OrderCount)
                    .ThenBy(x => x.Shop, StringComparer.CurrentCultureIgnoreCase)
                    .ToList();
                var carrierRows = shared.CarrierRows
                    .Select(x => new OrdersDashboardBreakdownDto(x.Label, x.OrderCount, x.Value, x.Percentage))
                    .OrderByDescending(x => x.OrderCount)
                    .ThenBy(x => x.Label, StringComparer.CurrentCultureIgnoreCase)
                    .ToList();
                var paymentRows = shared.PaymentRows
                    .Select(x => new OrdersDashboardBreakdownDto(x.Label, x.OrderCount, x.Value, x.Percentage))
                    .OrderByDescending(x => x.OrderCount)
                    .ThenBy(x => x.Label, StringComparer.CurrentCultureIgnoreCase)
                    .ToList();

                var scopeText = BuildDashboardScopeText(shared.TotalOrders, shop, fromLocalDate, toLocalDate, "trên hệ thống");
                var emptyMessage = shared.TotalOrders > 0
                    ? string.Empty
                    : BuildDashboardEmptyMessage(shop, fromLocalDate, toLocalDate, "trên hệ thống");

                return new OrdersDashboardStatsResult(
                    Valid: true,
                    HasData: shared.TotalOrders > 0,
                    SourceKind: "hub",
                    SourceText: SourceHubSharedText,
                    SourceTooltip: null,
                    ScopeText: scopeText,
                    EmptyMessage: emptyMessage,
                    TotalOrders: shared.TotalOrders,
                    TotalItems: shared.TotalItems,
                    NeedsAction: shared.NeedsAction,
                    Delivered: shared.Delivered,
                    Cancelled: shared.Cancelled,
                    ActiveOrders: shared.ActiveOrders,
                    Revenue: shared.Revenue,
                    AverageOrder: shared.AverageOrder,
                    WithTracking: shared.WithTracking,
                    WithFinalAmount: shared.WithFinalAmount,
                    LastSyncedUtc: shared.LastSyncedUtc,
                    StatusRows: statusRows,
                    ShopRows: shopRows,
                    CarrierRows: carrierRows,
                    PaymentRows: paymentRows,
                    ShopOptions: mergedShops);
            }

            var offlineBase = SourceLocalOfflineText;
            return BuildLocalDashboardStats(
                localRows,
                localShopOptions,
                shop,
                fromLocalDate,
                toLocalDate,
                sourceKind: "local_offline",
                sourceText: localRows.Count > 0 ? offlineBase + LocalMissingWarningShort : offlineBase,
                sourceTooltip: localRows.Count > 0 ? LocalMissingWarningTooltip : null);
        }

        return BuildLocalDashboardStats(
            localRows,
            localShopOptions,
            shop,
            fromLocalDate,
            toLocalDate,
            sourceKind: "standalone",
            sourceText: localRows.Count > 0 ? SourceStandaloneText + LocalMissingWarningShort : SourceStandaloneText,
            sourceTooltip: localRows.Count > 0 ? LocalMissingWarningTooltip : null);
    }

    public OrdersAutoLoopSettingsDto GetAutoLoopSettings() => _db.GetOrdersAutoLoopSettings();

    public OrdersAutoLoopSettingsDto SaveAutoLoopSettings(OrdersAutoLoopSettingsDto input)
        => _db.SaveOrdersAutoLoopSettings(input);

    public async Task<OrdersPreparedByDayResult> GetPreparedByDayAsync(
        OrdersGetPreparedByDayRequest req,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(req);
        if (req.ProfileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        var dayKey = string.IsNullOrWhiteSpace(req.DayKey)
            ? _nowUtc().ToLocalTime().ToString("yyyy-MM-dd", CultureInfo.InvariantCulture)
            : req.DayKey.Trim();

        var shops = _db.ListShops(req.ProfileId);
        var activeAlerts = _db.ListPickupAlerts(req.ProfileId, activeOnly: true);
        var alertShopKeys = new HashSet<string>(
            activeAlerts
                .Select(a => a.ShopLogin?.Trim())
                .Where(s => !string.IsNullOrEmpty(s))!,
            StringComparer.OrdinalIgnoreCase);

        var localCounts = _db.GetPreparedCountsByDayLocal(req.ProfileId, dayKey);
        Dictionary<string, int>? hubMap = null;
        var usedHub = false;

        if (req.PreferHub ?? true)
        {
            var hubCfg = _db.GetHubConfigRecord();
            if (!string.IsNullOrWhiteSpace(hubCfg.BaseUrl))
            {
                var stats = await _hubClient.GetPrepareStatsAsync(
                    hubCfg.BaseUrl,
                    hubCfg.ApiToken,
                    dayKey,
                    hubCfg.MachineCode,
                    ct).ConfigureAwait(false);
                if (stats is not null)
                {
                    hubMap = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
                    foreach (var item in stats)
                    {
                        var key = item?.ShopUsername?.Trim();
                        if (string.IsNullOrEmpty(key))
                        {
                            continue;
                        }

                        hubMap[key] = hubMap.TryGetValue(key, out var existing)
                            ? existing + item!.Count
                            : item!.Count;
                    }

                    usedHub = true;
                }
            }
        }

        static bool TryLookupInt(
            Dictionary<string, int> map,
            out int value,
            params string?[] keys)
        {
            foreach (var key in keys)
            {
                var trimmed = key?.Trim();
                if (!string.IsNullOrEmpty(trimmed) && map.TryGetValue(trimmed, out value))
                {
                    return true;
                }
            }

            value = 0;
            return false;
        }

        var matchedLocalKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var rows = new List<OrdersShopPreparedDayRowDto>(shops.Count);

        foreach (var shop in shops)
        {
            var shopIdText = shop.ShopId?.ToString(CultureInfo.InvariantCulture);
            var hasAlert = (!string.IsNullOrWhiteSpace(shop.ShopLogin) && alertShopKeys.Contains(shop.ShopLogin.Trim()))
                           || (!string.IsNullOrWhiteSpace(shop.RowKey) && alertShopKeys.Contains(shop.RowKey.Trim()))
                           || (!string.IsNullOrWhiteSpace(shop.ShopName) && alertShopKeys.Contains(shop.ShopName.Trim()));

            // Track matched local keys so union below does not duplicate existing shops.
            var localPrepared = 0;
            foreach (var candidate in new[] { shop.ShopLogin, shop.RowKey, shopIdText })
            {
                var trimmed = candidate?.Trim();
                if (!string.IsNullOrEmpty(trimmed) && localCounts.TryGetValue(trimmed, out var localEntry))
                {
                    if (matchedLocalKeys.Add(trimmed))
                    {
                        localPrepared += localEntry.Count;
                    }
                }
            }

            var preparedCount = usedHub && hubMap is not null
                ? (TryLookupInt(hubMap, out var hubCount, shop.ShopLogin, shop.RowKey, shopIdText) ? hubCount : 0)
                : localPrepared;

            var shopLogin = FirstNonEmpty(shop.ShopLogin, shop.RowKey) ?? string.Empty;
            var shopName = FirstNonEmpty(shop.ShopName, shop.ShopLogin, shop.RowKey) ?? string.Empty;

            rows.Add(new OrdersShopPreparedDayRowDto(
                DiscoveredShopId: shop.Id,
                RowKey: shop.RowKey,
                ShopLogin: shopLogin,
                ShopName: shopName,
                ShopId: shop.ShopId,
                LiveCount: shop.LiveCount,
                DraftCount: shop.DraftCount,
                ViolationCount: shop.ViolationCount,
                ReviewingCount: shop.ReviewingCount,
                LastSyncAt: shop.LastSyncAt,
                PreparedCount: preparedCount,
                HasAddressAlert: hasAlert));
        }

        // Union local counts that are not yet present in discovered_shops.
        foreach (var (localKey, info) in localCounts)
        {
            if (matchedLocalKeys.Contains(localKey))
            {
                continue;
            }

            var shopIdText = info.ShopId?.ToString(CultureInfo.InvariantCulture);
            var alreadyRepresented = shops.Any(s =>
                (!string.IsNullOrWhiteSpace(info.ShopLogin) && string.Equals(s.ShopLogin?.Trim(), info.ShopLogin, StringComparison.OrdinalIgnoreCase))
                || (!string.IsNullOrWhiteSpace(info.ShopRowKey) && string.Equals(s.RowKey.Trim(), info.ShopRowKey, StringComparison.OrdinalIgnoreCase))
                || (info.ShopId.HasValue && s.ShopId == info.ShopId.Value)
                || string.Equals(s.ShopLogin?.Trim(), localKey, StringComparison.OrdinalIgnoreCase)
                || string.Equals(s.RowKey.Trim(), localKey, StringComparison.OrdinalIgnoreCase));
            if (alreadyRepresented)
            {
                continue;
            }

            var hasAlert = (!string.IsNullOrWhiteSpace(info.ShopLogin) && alertShopKeys.Contains(info.ShopLogin))
                           || (!string.IsNullOrWhiteSpace(info.ShopRowKey) && alertShopKeys.Contains(info.ShopRowKey))
                           || (!string.IsNullOrWhiteSpace(info.ShopName) && alertShopKeys.Contains(info.ShopName))
                           || alertShopKeys.Contains(localKey);

            var preparedCount = usedHub && hubMap is not null
                ? (TryLookupInt(hubMap, out var hubCount, info.ShopLogin, info.ShopRowKey, shopIdText, localKey) ? hubCount : 0)
                : info.Count;

            rows.Add(new OrdersShopPreparedDayRowDto(
                DiscoveredShopId: null,
                RowKey: info.ShopRowKey ?? localKey,
                ShopLogin: info.ShopLogin ?? localKey,
                ShopName: info.ShopName ?? info.ShopLogin ?? localKey,
                ShopId: info.ShopId,
                LiveCount: 0,
                DraftCount: 0,
                ViolationCount: 0,
                ReviewingCount: 0,
                LastSyncAt: null,
                PreparedCount: preparedCount,
                HasAddressAlert: hasAlert));
        }

        return new OrdersPreparedByDayResult(
            ProfileId: req.ProfileId,
            DayKey: dayKey,
            Source: usedHub ? "hub" : "local",
            UsedHub: usedHub,
            TotalPrepared: rows.Sum(r => r.PreparedCount),
            Rows: rows);
    }

    public async Task<OrdersSyncDirectoryResult> SyncAccountsDirectoryAsync(
        OrdersSyncDirectoryRequest? req = null,
        CancellationToken ct = default)
    {
        var pull = req?.PullFromHub ?? true;
        var push = req?.PushToHub ?? true;

        var hubCfg = _db.GetHubConfigRecord();
        if (string.IsNullOrWhiteSpace(hubCfg.BaseUrl))
        {
            return new OrdersSyncDirectoryResult(false, 0, 0, 0, 0, "Hub Base URL is not configured.");
        }

        var pulled = 0;
        var createdProfiles = 0;
        var upsertedShops = 0;
        var pushedAccounts = 0;
        string? error = null;

        try
        {
            if (pull)
            {
                var directory = await _hubClient.GetOrdersAccountsDirectoryAsync(
                    hubCfg.BaseUrl,
                    hubCfg.ApiToken,
                    hubCfg.MachineCode,
                    ct).ConfigureAwait(false);

                if (directory is null)
                {
                    error = "Hub did not return orders accounts directory.";
                }
                else
                {
                    pulled = directory.Count;
                    var profilesByLogin = new Dictionary<string, BrowserProfileDto>(StringComparer.OrdinalIgnoreCase);
                    var profilesWithoutLoginByName = new Dictionary<string, BrowserProfileDto>(StringComparer.OrdinalIgnoreCase);
                    foreach (var p in _db.ListProfiles())
                    {
                        var key = HubAccountIdentity.ResolveHubLoginKey(p.LoginType, p.SubaccountUser, p.Name);
                        if (!string.IsNullOrEmpty(key))
                        {
                            profilesByLogin.TryAdd(key, p);
                        }
                        else if (string.Equals(p.LoginType, "subaccount", StringComparison.OrdinalIgnoreCase)
                                 && !string.IsNullOrWhiteSpace(p.Name))
                        {
                            profilesWithoutLoginByName.TryAdd(p.Name.Trim(), p);
                        }
                    }

                    foreach (var acct in directory)
                    {
                        var login = acct.Login?.Trim();
                        if (string.IsNullOrEmpty(login))
                        {
                            continue;
                        }

                        if (!profilesByLogin.TryGetValue(login, out var profile))
                        {
                            if (profilesWithoutLoginByName.TryGetValue(login, out var unnamedMatch))
                            {
                                var patchPassword = string.IsNullOrWhiteSpace(unnamedMatch.Password)
                                    ? FirstNonEmpty(acct.Password)
                                    : null;
                                var patchVerifyEmail = string.IsNullOrWhiteSpace(unnamedMatch.VerifyEmail)
                                    ? FirstNonEmpty(acct.VerifyEmail)
                                    : null;
                                var patchVerifyEmailPassword = string.IsNullOrWhiteSpace(unnamedMatch.VerifyEmailPassword)
                                    ? FirstNonEmpty(acct.VerifyEmailPassword)
                                    : null;
                                profile = _db.SaveProfile(new ProfileSaveInput(
                                    Id: unnamedMatch.Id,
                                    Name: unnamedMatch.Name,
                                    Lane: null,
                                    LoginType: unnamedMatch.LoginType,
                                    SubaccountUser: login,
                                    ProxyUrl: unnamedMatch.ProxyUrl,
                                    Notes: unnamedMatch.Notes,
                                    Password: patchPassword,
                                    VerifyEmail: patchVerifyEmail,
                                    VerifyEmailPassword: patchVerifyEmailPassword));
                                profilesWithoutLoginByName.Remove(login);
                                profilesByLogin[login] = profile;
                            }
                            else
                            {
                                var inferredLoginType = HubAccountIdentity.InferLoginTypeFromHub(login, acct.Shops?.Count ?? 0, acct.VerifyEmail);
                                var subUser = HubAccountIdentity.ResolveSubaccountUserForNewHubProfile(inferredLoginType, login);
                                var (resolvedProfile, wasCreated) = _db.GetOrCreateSubaccountProfile(new ProfileSaveInput(
                                    Id: null,
                                    Name: login,
                                    Lane: "xem",
                                    LoginType: inferredLoginType,
                                    SubaccountUser: subUser,
                                    ProxyUrl: null,
                                    Notes: "Pulled from Hub directory",
                                    Password: FirstNonEmpty(acct.Password),
                                    VerifyEmail: FirstNonEmpty(acct.VerifyEmail),
                                    VerifyEmailPassword: FirstNonEmpty(acct.VerifyEmailPassword)));
                                profile = resolvedProfile;
                                if (wasCreated)
                                {
                                    createdProfiles++;
                                }
                                else
                                {
                                    var patchPassword = string.IsNullOrWhiteSpace(profile.Password)
                                        ? FirstNonEmpty(acct.Password)
                                        : null;
                                    var patchVerifyEmail = string.IsNullOrWhiteSpace(profile.VerifyEmail)
                                        ? FirstNonEmpty(acct.VerifyEmail)
                                        : null;
                                    var patchVerifyEmailPassword = string.IsNullOrWhiteSpace(profile.VerifyEmailPassword)
                                        ? FirstNonEmpty(acct.VerifyEmailPassword)
                                        : null;
                                    if (patchPassword is not null
                                        || patchVerifyEmail is not null
                                        || patchVerifyEmailPassword is not null)
                                    {
                                        profile = _db.SaveProfile(new ProfileSaveInput(
                                            Id: profile.Id,
                                            Name: profile.Name,
                                            Lane: null,
                                            LoginType: profile.LoginType,
                                            SubaccountUser: profile.SubaccountUser,
                                            ProxyUrl: profile.ProxyUrl,
                                            Notes: profile.Notes,
                                            Password: patchPassword,
                                            VerifyEmail: patchVerifyEmail,
                                            VerifyEmailPassword: patchVerifyEmailPassword));
                                    }
                                }
                                profilesByLogin[login] = profile;
                            }
                        }
                        else
                        {
                            var patchPassword = string.IsNullOrWhiteSpace(profile.Password)
                                ? FirstNonEmpty(acct.Password)
                                : null;
                            var patchVerifyEmail = string.IsNullOrWhiteSpace(profile.VerifyEmail)
                                ? FirstNonEmpty(acct.VerifyEmail)
                                : null;
                            var patchVerifyEmailPassword = string.IsNullOrWhiteSpace(profile.VerifyEmailPassword)
                                ? FirstNonEmpty(acct.VerifyEmailPassword)
                                : null;
                            if (patchPassword is not null
                                || patchVerifyEmail is not null
                                || patchVerifyEmailPassword is not null)
                            {
                                profile = _db.SaveProfile(new ProfileSaveInput(
                                    Id: profile.Id,
                                    Name: profile.Name,
                                    Lane: null,
                                    LoginType: profile.LoginType,
                                    SubaccountUser: profile.SubaccountUser,
                                    ProxyUrl: profile.ProxyUrl,
                                    Notes: profile.Notes,
                                    Password: patchPassword,
                                    VerifyEmail: patchVerifyEmail,
                                    VerifyEmailPassword: patchVerifyEmailPassword));
                                profilesByLogin[login] = profile;
                            }
                        }

                        if (acct.Shops is { Count: > 0 })
                        {
                            var seenShopLogins = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                            var pickerShops = new List<PickerShopInput>();
                            foreach (var shopItem in acct.Shops)
                            {
                                var shopLogin = shopItem.Login?.Trim();
                                if (string.IsNullOrEmpty(shopLogin) || !seenShopLogins.Add(shopLogin))
                                {
                                    continue;
                                }

                                pickerShops.Add(new PickerShopInput(
                                    RowKey: shopLogin,
                                    Name: FirstNonEmpty(shopItem.Name, shopLogin),
                                    Login: shopLogin));
                            }

                            if (pickerShops.Count > 0)
                            {
                                _db.UpsertShopsFromPicker(profile.Id, pickerShops, complete: false);
                                upsertedShops += pickerShops.Count;
                            }
                        }
                    }
                }
            }

            if (push)
            {
                var slotId = ResolveOrdersSlotMachineId(hubCfg.MachineCode);
                var mirrorAccounts = new List<OrdersAccountMirrorItemDto>();
                var seenPushLogins = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                foreach (var profile in _db.ListProfiles())
                {
                    var login = HubAccountIdentity.ResolveHubLoginKey(profile.LoginType, profile.SubaccountUser, profile.Name);
                    if (string.IsNullOrEmpty(login) || !seenPushLogins.Add(login))
                    {
                        continue;
                    }
                    var shops = _db.ListShops(profile.Id);
                    var mirrorShops = shops
                        .Select(s => new OrdersShopMirrorItemDto(
                            Login: FirstNonEmpty(s.ShopLogin, s.RowKey) ?? string.Empty,
                            Name: FirstNonEmpty(s.ShopName, s.RowKey) ?? string.Empty))
                        .ToList();

                    DateTimeOffset? lastSyncAt = null;
                    foreach (var s in shops)
                    {
                        if (!string.IsNullOrWhiteSpace(s.LastSyncAt)
                            && DateTimeOffset.TryParse(
                                s.LastSyncAt,
                                CultureInfo.InvariantCulture,
                                DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal,
                                out var dt)
                            && (lastSyncAt is null || dt > lastSyncAt.Value))
                        {
                            lastSyncAt = dt;
                        }
                    }

                    mirrorAccounts.Add(new OrdersAccountMirrorItemDto(
                        Login: login,
                        SessionState: string.Empty,
                        Shops: mirrorShops,
                        VerifyFailed: false,
                        LastSyncAt: lastSyncAt)
                    {
                        Password = profile.Password ?? string.Empty,
                        VerifyEmail = profile.VerifyEmail ?? string.Empty,
                        VerifyEmailPassword = profile.VerifyEmailPassword ?? string.Empty,
                    });
                }

                await _hubClient.PushOrdersAccountsAsync(
                    hubCfg.BaseUrl,
                    hubCfg.ApiToken,
                    new OrdersAccountsPushRequest(slotId, Environment.MachineName, mirrorAccounts),
                    slotId,
                    ct).ConfigureAwait(false);
                pushedAccounts = mirrorAccounts.Count;
            }

            return new OrdersSyncDirectoryResult(
                Ok: error is null,
                Pulled: pulled,
                CreatedProfiles: createdProfiles,
                UpsertedShops: upsertedShops,
                PushedAccounts: pushedAccounts,
                Error: error);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            return new OrdersSyncDirectoryResult(
                Ok: false,
                Pulled: pulled,
                CreatedProfiles: createdProfiles,
                UpsertedShops: upsertedShops,
                PushedAccounts: pushedAccounts,
                Error: ex.Message);
        }
    }

    public async Task<OrdersPollHeartbeatResult> PollHubHeartbeatAsync(CancellationToken ct = default)
    {
        var hubCfg = _db.GetHubConfigRecord();
        if (string.IsNullOrWhiteSpace(hubCfg.BaseUrl))
        {
            return new OrdersPollHeartbeatResult(false, true, null, [], "Hub Base URL is not configured.");
        }

        var machineBase = FirstNonEmpty(hubCfg.MachineCode, Environment.MachineName) ?? "sidecar";
        var slotId = $"{machineBase}:orders";
        var stats = _db.GetOrdersStats(null, null, null);
        var outboxPending = stats.PendingHubPushCount + stats.PendingGsheetCount;

        try
        {
            var resp = await _hubClient.MachineHeartbeatAsync(
                hubCfg.BaseUrl,
                hubCfg.ApiToken,
                new MachineHeartbeatRequest(
                    MachineId: slotId,
                    Hostname: Environment.MachineName,
                    AppVersion: SidecarDispatcher.SidecarVersion,
                    MaxBrave: 0,
                    Mode: "Shopee",
                    Kind: "orders",
                    HostId: machineBase,
                    OutboxPending: outboxPending),
                ct).ConfigureAwait(false);

            var resolved = new List<OrdersResolvedCommandDto>();
            var incoming = resp?.OrdersCommands;
            if (incoming is { Count: > 0 })
            {
                var profiles = _db.ListProfiles();
                var ordersMap = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);
                var mktMap = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);
                foreach (var p in profiles)
                {
                    var key = HubAccountIdentity.ResolveHubLoginKey(p.LoginType, p.SubaccountUser, p.Name);
                    if (string.IsNullOrEmpty(key)) continue;
                    ordersMap.TryAdd(key, p.Id);
                    mktMap.TryAdd(key, p.Id);
                }

                List<string>? toPersist = null;
                lock (_seenCmdLock)
                {
                    _seenCmdIds ??= _db.GetSeenHubCommandIds();
                    var seenSet = new HashSet<string>(_seenCmdIds, StringComparer.Ordinal);
                    var added = false;

                    foreach (var cmd in incoming)
                    {
                        var cmdId = cmd?.Id?.Trim();
                        if (string.IsNullOrEmpty(cmdId) || !seenSet.Add(cmdId))
                        {
                            continue;
                        }

                        _seenCmdIds.Add(cmdId);
                        added = true;
                        var login = (cmd!.Login ?? string.Empty).Trim();
                        long? ordersPid = ordersMap.TryGetValue(login, out var op) ? op : null;
                        long? mktPid = mktMap.TryGetValue(login, out var mp) ? mp : null;
                        resolved.Add(new OrdersResolvedCommandDto(
                            Id: cmdId,
                            Login: login,
                            Action: (cmd.Action ?? string.Empty).Trim(),
                            OrdersProfileId: ordersPid,
                            MarketingProfileId: mktPid));
                    }

                    if (added)
                    {
                        if (_seenCmdIds.Count > SidecarDb.MaxSeenHubCommandIds)
                        {
                            _seenCmdIds.RemoveRange(0, _seenCmdIds.Count - SidecarDb.MaxSeenHubCommandIds);
                        }

                        toPersist = [.. _seenCmdIds];
                    }
                }

                if (toPersist is not null)
                {
                    _db.SaveSeenHubCommandIds(toPersist);
                }
            }

            return new OrdersPollHeartbeatResult(true, false, resp?.UpdateRequestedAt, resolved, null);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            return new OrdersPollHeartbeatResult(false, false, null, [], ex.Message);
        }
    }

    public async Task<OrdersAckCommandResult> AckHubCommandAsync(
        OrdersCommandAckRequest req,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(req);
        if (string.IsNullOrWhiteSpace(req.Id))
        {
            throw new SidecarValidationException("id is required.");
        }

        if (string.IsNullOrWhiteSpace(req.Status))
        {
            throw new SidecarValidationException("status is required.");
        }

        var hubCfg = _db.GetHubConfigRecord();
        if (string.IsNullOrWhiteSpace(hubCfg.BaseUrl))
        {
            return new OrdersAckCommandResult(false, "Hub Base URL is not configured.");
        }

        var slotId = ResolveOrdersSlotMachineId(hubCfg.MachineCode);
        try
        {
            await _hubClient.AckOrdersCommandAsync(
                hubCfg.BaseUrl,
                hubCfg.ApiToken,
                new OrdersCommandAckRequest(req.Id.Trim(), req.Status.Trim(), req.Error),
                slotId,
                ct).ConfigureAwait(false);
            return new OrdersAckCommandResult(true, null);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            return new OrdersAckCommandResult(false, ex.Message);
        }
    }

    private static OrdersDashboardStatsResult InvalidDashboardStats(string message) => new(
        Valid: false,
        HasData: false,
        SourceKind: "invalid",
        SourceText: string.Empty,
        SourceTooltip: null,
        ScopeText: message,
        EmptyMessage: message,
        TotalOrders: 0,
        TotalItems: 0,
        NeedsAction: 0,
        Delivered: 0,
        Cancelled: 0,
        ActiveOrders: 0,
        Revenue: 0,
        AverageOrder: 0,
        WithTracking: 0,
        WithFinalAmount: 0,
        LastSyncedUtc: null,
        StatusRows: [],
        ShopRows: [],
        CarrierRows: [],
        PaymentRows: [],
        ShopOptions: []);

    private static OrdersDashboardStatsResult BuildLocalDashboardStats(
        List<DashboardOrderRecord> rows,
        List<string> shopOptions,
        string? shop,
        DateTime fromLocalDate,
        DateTime toLocalDate,
        string sourceKind,
        string sourceText,
        string? sourceTooltip)
    {
        var total = rows.Count;
        var active = rows.Where(r => !IsDashboardOrderCancelled(r)).ToList();
        var cancelled = total - active.Count;
        var revenue = active.Sum(DashboardRevenueOf);
        var avg = active.Count == 0 ? 0L : revenue / active.Count;
        var withTracking = rows.Count(r => !string.IsNullOrWhiteSpace(r.TrackingNumber));
        var withFinalAmount = active.Count(r => r.FinalAmount is not null);
        var needsAction = active.Count(r => OrdersTextRules.LaChuanBiHang(r.Status));
        var delivered = active.Count(r => OrdersTextRules.LaDaGiaoDaBan(r.Status));
        var totalItems = rows.Sum(r => Math.Max(0, r.ItemCount));

        DateTimeOffset? lastSyncedUtc = null;
        foreach (var row in rows)
        {
            if (!string.IsNullOrWhiteSpace(row.HubSyncedAt)
                && DateTimeOffset.TryParse(
                    row.HubSyncedAt,
                    CultureInfo.InvariantCulture,
                    DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal,
                    out var ts)
                && (lastSyncedUtc is null || ts > lastSyncedUtc.Value))
            {
                lastSyncedUtc = ts;
            }
        }

        var statusRows = BuildDashboardBreakdown(rows, r => CleanLabel(r.Status, "Chưa rõ"), includeRevenue: true);
        var shopRows = BuildDashboardShopRows(rows);
        var carrierRows = BuildDashboardBreakdown(rows, r => CleanLabel(r.ShippingCarrier ?? r.Channel, "Chưa rõ"), includeRevenue: false);
        var paymentRows = BuildDashboardBreakdown(rows, r => CleanLabel(r.PaymentMethod, "Chưa rõ"), includeRevenue: false);

        var scopeText = BuildDashboardScopeText(total, shop, fromLocalDate, toLocalDate, "trên máy");
        var emptyMessage = total > 0
            ? string.Empty
            : BuildDashboardEmptyMessage(shop, fromLocalDate, toLocalDate, "trên máy");

        return new OrdersDashboardStatsResult(
            Valid: true,
            HasData: total > 0,
            SourceKind: sourceKind,
            SourceText: sourceText,
            SourceTooltip: sourceTooltip,
            ScopeText: scopeText,
            EmptyMessage: emptyMessage,
            TotalOrders: total,
            TotalItems: totalItems,
            NeedsAction: needsAction,
            Delivered: delivered,
            Cancelled: cancelled,
            ActiveOrders: active.Count,
            Revenue: revenue,
            AverageOrder: avg,
            WithTracking: withTracking,
            WithFinalAmount: withFinalAmount,
            LastSyncedUtc: lastSyncedUtc,
            StatusRows: statusRows,
            ShopRows: shopRows,
            CarrierRows: carrierRows,
            PaymentRows: paymentRows,
            ShopOptions: shopOptions);
    }

    private static List<OrdersDashboardBreakdownDto> BuildDashboardBreakdown(
        IReadOnlyCollection<DashboardOrderRecord> rows,
        Func<DashboardOrderRecord, string> selector,
        bool includeRevenue)
    {
        var total = rows.Count;
        return rows.GroupBy(selector, StringComparer.OrdinalIgnoreCase)
            .Select(g =>
            {
                var count = g.Count();
                var percentage = total == 0 ? 0d : count * 100d / total;
                var value = includeRevenue
                    ? g.Where(r => !IsDashboardOrderCancelled(r)).Sum(DashboardRevenueOf)
                    : 0L;
                return new OrdersDashboardBreakdownDto(g.Key, count, value, percentage);
            })
            .OrderByDescending(x => x.OrderCount)
            .ThenBy(x => x.Label, StringComparer.CurrentCultureIgnoreCase)
            .ToList();
    }

    private static List<OrdersDashboardShopRowDto> BuildDashboardShopRows(IReadOnlyCollection<DashboardOrderRecord> rows)
    {
        return rows.GroupBy(r => CleanLabel(r.ShopLogin, "(shop chưa xác định)"), StringComparer.OrdinalIgnoreCase)
            .Select(g =>
            {
                var list = g.ToList();
                var active = list.Where(r => !IsDashboardOrderCancelled(r)).ToList();
                var revenue = active.Sum(DashboardRevenueOf);
                var tracked = list.Count(r => !string.IsNullOrWhiteSpace(r.TrackingNumber));
                var rate = list.Count == 0 ? 0d : tracked * 100d / list.Count;
                return new OrdersDashboardShopRowDto(
                    Shop: g.Key,
                    OrderCount: list.Count,
                    ItemCount: list.Sum(r => Math.Max(0, r.ItemCount)),
                    Revenue: revenue,
                    Average: active.Count == 0 ? 0L : revenue / active.Count,
                    TrackingRate: rate);
            })
            .OrderByDescending(x => x.OrderCount)
            .ThenBy(x => x.Shop, StringComparer.CurrentCultureIgnoreCase)
            .ToList();
    }

    private static bool IsDashboardOrderCancelled(DashboardOrderRecord r)
        => OrdersTextRules.LaDonHuy(r.Status, r.StatusDescription, r.CancelReason);

    private static long DashboardRevenueOf(DashboardOrderRecord r)
        => Math.Max(0L, r.FinalAmount ?? r.TotalAmount ?? 0L);

    private static string CleanLabel(string? value, string fallback)
        => string.IsNullOrWhiteSpace(value) ? fallback : value.Trim();

    private static bool TryParseIsoDate(string? value, out DateTime date)
    {
        if (!string.IsNullOrWhiteSpace(value)
            && DateTime.TryParseExact(
                value.Trim(),
                "yyyy-MM-dd",
                CultureInfo.InvariantCulture,
                DateTimeStyles.None,
                out var parsed))
        {
            date = parsed.Date;
            return true;
        }

        date = default;
        return false;
    }

    private static string BuildDashboardScopeText(
        int count,
        string? shop,
        DateTime fromLocalDate,
        DateTime toLocalDate,
        string phamVi)
    {
        var period = $"từ {fromLocalDate:dd/MM/yyyy} đến {toLocalDate:dd/MM/yyyy}";
        var countText = count.ToString("N0", CultureInfo.GetCultureInfo("vi-VN"));
        return shop is null
            ? $"Đơn được ghi nhận lần đầu {phamVi} {period}: {countText} đơn"
            : $"Đơn của shop {shop} được ghi nhận lần đầu {phamVi} {period}: {countText} đơn";
    }

    private static string BuildDashboardEmptyMessage(
        string? shop,
        DateTime fromLocalDate,
        DateTime toLocalDate,
        string phamVi)
    {
        var period = $"từ {fromLocalDate:dd/MM/yyyy} đến {toLocalDate:dd/MM/yyyy}";
        return shop is null
            ? $"Không có đơn nào được ghi nhận lần đầu {phamVi} {period}. Hãy đổi ngày hoặc chạy đồng bộ Shopee."
            : $"Shop {shop} không có đơn nào được ghi nhận lần đầu {phamVi} {period}.";
    }

    private static string ResolveOrdersSlotMachineId(string? machineCode)
    {
        var baseId = FirstNonEmpty(machineCode, Environment.MachineName) ?? "sidecar";
        return $"{baseId}:orders";
    }

    private GsheetConfigViewDto ToGsheetConfigView(OrdersSharedConfigRecord rec)
        => new(
            WebAppUrl: rec.WebAppUrl,
            TabName: rec.TabName,
            Sheet2: rec.Sheet2,
            EffectiveAutoTab: GsheetTabName.ForMonth(_nowUtc().ToLocalTime().DateTime),
            UpdatedAt: rec.UpdatedAt);

    private async Task<(bool Uploaded, string? Error)> TryUploadSlipToHubAsync(
        string orderSn,
        string savedPath,
        string? shopUsername,
        string? shopName,
        CancellationToken ct)
    {
        var hubCfg = _db.GetHubConfigRecord();
        if (string.IsNullOrWhiteSpace(hubCfg.BaseUrl))
        {
            return (false, null);
        }

        if (string.IsNullOrWhiteSpace(shopUsername))
        {
            return (false, "Order shop identifier not found for Hub slip upload.");
        }

        try
        {
            var bytes = await File.ReadAllBytesAsync(savedPath, ct).ConfigureAwait(false);
            var uploadReq = new OrdersSlipPushRequest
            {
                ShopUsername = shopUsername,
                ShopName = shopName ?? shopUsername,
                Slips =
                [
                    new SlipPushItem
                    {
                        OrderSn = orderSn,
                        FileBase64 = Convert.ToBase64String(bytes),
                    },
                ],
            };
            var res = await _hubClient.UploadOrderSlipsAsync(
                hubCfg.BaseUrl,
                hubCfg.ApiToken,
                uploadReq,
                hubCfg.MachineCode,
                ct).ConfigureAwait(false);
            if (res.Saved > 0)
            {
                _db.MarkHubSlipSynced(orderSn, _nowUtc());
                return (true, null);
            }

            if (res.Errors is { Count: > 0 })
            {
                return (false, string.Join("; ", res.Errors.Select(e => $"{e.OrderSn}: {e.Error}")));
            }

            if (res.Missing is { Count: > 0 })
            {
                return (false, $"Order missing on Hub: {string.Join(", ", res.Missing)}");
            }

            return (false, "Hub did not save the slip PDF.");
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            return (false, ex.Message);
        }
    }

    private async Task<(int Attempted, int Pushed, int Failed)> PushPendingBatchesAsync(
        HubConfigRecord hubCfg,
        int limit,
        string? forceShopId,
        DateTimeOffset nowUtc,
        List<string> warnings,
        CancellationToken ct)
    {
        await _hubPushGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var candidates = _db.GetOrdersForHubPush(limit, forceShopId);
            if (candidates.Count == 0)
            {
                return (0, 0, 0);
            }

            var pushed = 0;
            var failed = 0;

            foreach (var group in candidates.GroupBy(c =>
                FirstNonEmpty(c.ShopLogin, c.ShopName, c.ShopId, c.ShopRowKey) ?? "default",
                StringComparer.Ordinal))
            {
                var shopUsername = group.Key;
                var groupList = group.ToList();
                var pushReq = new OrdersPushRequest
                {
                    ShopUsername = shopUsername,
                    ShopName = FirstNonEmpty(groupList[0].ShopName, groupList[0].ShopLogin) ?? shopUsername,
                    Orders = groupList.Select(ToOrderPushItem).ToList(),
                };

                try
                {
                    await _hubClient.PushOrdersAsync(hubCfg.BaseUrl, hubCfg.ApiToken, pushReq, hubCfg.MachineCode, ct)
                        .ConfigureAwait(false);
                    _db.MarkOrdersHubSynced(groupList.Select(x => x.OrderSn), nowUtc);
                    pushed += groupList.Count;
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    throw;
                }
                catch (Exception ex)
                {
                    failed += groupList.Count;
                    warnings.Add($"Push orders for shop '{shopUsername}' failed: {ex.Message}");
                }
            }

            return (candidates.Count, pushed, failed);
        }
        finally
        {
            _hubPushGate.Release();
        }
    }

    private static OrderPushItem ToOrderPushItem(OrderHubPushCandidate c)
    {
        string? preparedDay = null;
        if (!string.IsNullOrWhiteSpace(c.PreparedAt)
            && DateTimeOffset.TryParse(
                c.PreparedAt,
                CultureInfo.InvariantCulture,
                DateTimeStyles.RoundtripKind,
                out var prepAt))
        {
            preparedDay = prepAt.ToLocalTime().ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
        }

        return new OrderPushItem
        {
            OrderSn = c.OrderSn,
            ShopeeOrderId = c.ShopeeOrderId,
            BuyerUsername = c.BuyerUsername,
            ItemsJson = c.ItemsJson,
            ItemCount = c.ItemCount,
            ItemSummary = c.ItemSummary,
            Sku = c.Sku,
            TotalPrice = c.TotalPrice,
            TotalPriceText = c.TotalPriceText,
            FinalAmount = c.FinalAmount,
            FinalAmountText = c.FinalAmountText,
            PaymentMethod = c.PaymentMethod,
            Status = c.Status,
            StatusDescription = c.StatusDescription,
            CancelReason = c.CancelReason,
            Channel = c.Channel,
            Carrier = c.Carrier,
            TrackingNumber = c.TrackingNumber,
            ReturnRequestCode = c.ReturnRequestCode,
            PreparedAt = c.PreparedAt,
            PreparedDay = preparedDay,
            CreatedAt = c.CreatedAt,
        };
    }

    private sealed record ReturnRowsParseBundle(
        List<DongTraHang> DongForCheck,
        List<ParsedReturnRowDto> AllValidRows,
        List<ParsedReturnRowDto> InWindowRows,
        int TotalRowCount,
        int CancelRowCount,
        int OldDroppedCount,
        List<string> MissingCodeMessages,
        List<string> DuplicateMessages,
        bool LooksWrongTabByData);

    private static ReturnRowsParseBundle ParseReturnRows(IReadOnlyList<ReturnRowInput> rows, DateTime today)
    {
        var dongForCheck = new List<DongTraHang>();
        var htmlMeta = new List<ReturnRowInput>();
        var directRows = new List<ReturnRowInput>();

        foreach (var r in rows)
        {
            if (r is null) continue;
            var html = FirstNonEmpty(r.HeadHtml, r.RawText);
            if (html is not null)
            {
                dongForCheck.Add(new DongTraHang(r.ShopeeOrderId, html, r.LaTraHang));
                htmlMeta.Add(r);
            }
            else
            {
                directRows.Add(r);
            }
        }

        var ghep = TraHangParser.GhepCap(dongForCheck);
        var cancelCount = ghep.BoQuaDonHuy;
        var missingMessages = new List<string>(ghep.ThieuMaYeuCau);
        var dupMessages = new List<string>(ghep.TrungMaDon ?? []);

        // Track metadata by (orderSn, returnCode) from HTML rows when caller supplied optional fields.
        var metaByPair = new Dictionary<(string Sn, string Code), ReturnRowInput>();
        for (var i = 0; i < dongForCheck.Count; i++)
        {
            var d = dongForCheck[i];
            if (d.LaTraHang == false) continue;
            var ma = TraHangParser.TachMa(d.HeadHtml);
            if (!string.IsNullOrEmpty(ma.MaDon) && !string.IsNullOrEmpty(ma.MaYeuCau))
            {
                metaByPair.TryAdd((ma.MaDon, ma.MaYeuCau), htmlMeta[i]);
            }
        }

        var allPairs = new List<YeuCauTraHang>(ghep.Cap);
        var seenOrderSn = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var c in ghep.Cap)
        {
            seenOrderSn.TryAdd(c.MaDon, c.MaYeuCau);
        }

        foreach (var r in directRows)
        {
            if (r.LaTraHang == false)
            {
                cancelCount++;
                continue;
            }

            var sn = (r.OrderSn ?? string.Empty).Trim();
            var code = (r.ReturnCode ?? string.Empty).Trim();
            if (sn.Length == 0 || code.Length == 0)
            {
                continue;
            }

            if (seenOrderSn.TryGetValue(sn, out var keptCode))
            {
                if (!string.Equals(keptCode, code, StringComparison.Ordinal))
                {
                    dupMessages.Add($"{sn}: giữ {keptCode} (mới nhất), BỎ {code}");
                }

                continue;
            }

            seenOrderSn[sn] = code;
            allPairs.Add(new YeuCauTraHang(sn, code));
            metaByPair.TryAdd((sn, code), r);
        }

        var totalRowCount = dongForCheck.Count + directRows.Count;
        var looksWrongTab = totalRowCount > 0
            && (cancelCount == totalRowCount
                || (totalRowCount >= TraHangParser.SanSoDongNghiSaiTab
                    && (double)cancelCount / totalRowCount >= TraHangParser.NguongTyLeDonHuyNghiSaiTab));

        var loc = TraHangParser.LocTheoCuaSo(allPairs, today, TraHangParser.SoNgayCuaSoTraHang);

        ParsedReturnRowDto ToDto(YeuCauTraHang pair)
        {
            metaByPair.TryGetValue((pair.MaDon, pair.MaYeuCau), out var meta);
            var reqDate = FirstNonEmpty(meta?.RequestDate, meta?.DateText)
                ?? OrdersTextRules.NgayDonTuMa(pair.MaYeuCau)?.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
            return new ParsedReturnRowDto(
                ReturnCode: pair.MaYeuCau,
                OrderSn: pair.MaDon,
                Status: FirstNonEmpty(meta?.Status),
                Reason: FirstNonEmpty(meta?.Reason),
                BuyerName: FirstNonEmpty(meta?.BuyerName),
                RequestDate: reqDate);
        }

        return new ReturnRowsParseBundle(
            DongForCheck: dongForCheck,
            AllValidRows: allPairs.Select(ToDto).ToList(),
            InWindowRows: loc.GiuLai.Select(ToDto).ToList(),
            TotalRowCount: totalRowCount,
            CancelRowCount: cancelCount,
            OldDroppedCount: loc.BoQuaViCu,
            MissingCodeMessages: missingMessages,
            DuplicateMessages: dupMessages,
            LooksWrongTabByData: looksWrongTab);
    }

    private static string EscapeCsv(string? value)
    {
        var s = value ?? string.Empty;
        if (s.Contains(',') || s.Contains('"') || s.Contains('\r') || s.Contains('\n'))
        {
            return "\"" + s.Replace("\"", "\"\"", StringComparison.Ordinal) + "\"";
        }

        return s;
    }

    private static string? FirstNonEmpty(params string?[] values)
    {
        foreach (var v in values)
        {
            if (!string.IsNullOrWhiteSpace(v))
            {
                return v.Trim();
            }
        }

        return null;
    }
}
