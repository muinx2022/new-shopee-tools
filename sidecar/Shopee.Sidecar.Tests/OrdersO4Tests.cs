using System.Globalization;
using System.Net;
using System.Text;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Shopee.Sidecar.Data;
using Shopee.Sidecar.Hub;
using Shopee.Sidecar.Orders;
using Shopee.Sidecar.Rpc;
using Xunit;

namespace Shopee.Sidecar.Tests;

public sealed class OrdersO4Tests : IDisposable
{
    private const string ValidWebAppUrl = "https://script.google.com/macros/s/AKfycbx1234567890/exec";
    private const string ValidSheet2Id = "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms";
    private const string ValidSheet2Url = "https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit#gid=0";

    private readonly string _tempDir;
    private readonly string _invoiceDir;
    private readonly SidecarDb _db;
    private readonly DateTimeOffset _t0 = new(2026, 8, 20, 8, 0, 0, TimeSpan.Zero);

    public OrdersO4Tests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), $"shopee-orders-o4-tests-{Guid.NewGuid():N}");
        _invoiceDir = Path.Combine(_tempDir, "slips");
        _db = new SidecarDb(_tempDir);
    }

    public void Dispose()
    {
        SqliteConnection.ClearAllPools();
        if (Directory.Exists(_tempDir))
        {
            Directory.Delete(_tempDir, recursive: true);
        }
    }

    [Fact]
    public void PureRules_GsheetMoney_TabName_ConfigSync_PickupMerge_Obligation()
    {
        // GsheetMoney: NEVER fall back to totalPrice for non-cancelled orders.
        Assert.Equal(95000L, GsheetMoney.Chon(95000L, 120000L, daHuy: false));
        Assert.Equal(95000L, GsheetMoney.Chon(95000L, 120000L, daHuy: true));
        Assert.Null(GsheetMoney.Chon(null, 120000L, daHuy: false));
        Assert.Equal(120000L, GsheetMoney.Chon(null, 120000L, daHuy: true));
        Assert.Null(GsheetMoney.Chon(null, null, daHuy: true));

        // GsheetTabName: invariant across locales (e.g. Thai Buddhist calendar).
        var prevCulture = CultureInfo.CurrentCulture;
        try
        {
            CultureInfo.CurrentCulture = CultureInfo.GetCultureInfo("th-TH");
            Assert.Equal("Tháng 07-2026", GsheetTabName.ForMonth(new DateTime(2026, 7, 15)));
        }
        finally
        {
            CultureInfo.CurrentCulture = prevCulture;
        }

        // GsheetConfigSync validation & ID extraction.
        Assert.Null(GsheetConfigSync.KiemTraUrl(null));
        Assert.Null(GsheetConfigSync.KiemTraUrl("   "));
        Assert.Null(GsheetConfigSync.KiemTraUrl(ValidWebAppUrl));
        Assert.NotNull(GsheetConfigSync.KiemTraUrl("https://docs.google.com/spreadsheets/d/abc"));

        Assert.Null(GsheetConfigSync.KiemTraSheet2(""));
        Assert.Null(GsheetConfigSync.KiemTraSheet2(ValidSheet2Url));
        Assert.Null(GsheetConfigSync.KiemTraSheet2(ValidSheet2Id));
        Assert.NotNull(GsheetConfigSync.KiemTraSheet2("short-id"));
        Assert.NotNull(GsheetConfigSync.KiemTraSheet2("https://example.com/not-a-sheet"));

        Assert.Equal(ValidSheet2Id, GsheetConfigSync.BocIdSheet(ValidSheet2Url));
        Assert.Equal(ValidSheet2Id, GsheetConfigSync.BocIdSheet($"  {ValidSheet2Id}  "));
        Assert.Equal(string.Empty, GsheetConfigSync.BocIdSheet("https://example.com/foo"));
        Assert.Equal(string.Empty, GsheetConfigSync.BocIdSheet("   "));

        // Hub empty URL NEVER overwrites local config.
        var emptyHub = GsheetConfigSync.QuyetDinhApBanHub("", "TabX", ValidSheet2Id, ValidWebAppUrl, "LocalTab", "LocalS2");
        Assert.False(emptyHub.Ap);

        // Hub non-empty URL applies all 3 atomically (even empty tab/sheet2 clears local overrides).
        var applyHub = GsheetConfigSync.QuyetDinhApBanHub(ValidWebAppUrl, "", "", ValidWebAppUrl, "OldTab", ValidSheet2Id);
        Assert.True(applyHub.Ap);
        Assert.Equal(ValidWebAppUrl, applyHub.Url);
        Assert.Equal(string.Empty, applyHub.Tab);
        Assert.Equal(string.Empty, applyHub.Sheet2);

        // Identical after trim -> Ap = false.
        var sameHub = GsheetConfigSync.QuyetDinhApBanHub($" {ValidWebAppUrl} ", "T1", ValidSheet2Id, ValidWebAppUrl, "T1", ValidSheet2Id);
        Assert.False(sameHub.Ap);
        Assert.False(GsheetConfigSync.NenDayLenHub("  "));
        Assert.True(GsheetConfigSync.NenDayLenHub(ValidWebAppUrl));

        // PickupAlertMerge: NO timestamps, strict localChoDay + hubRev rules.
        Assert.Equal(MergePickupAlertAction.DayLenHub, PickupAlertMerge.QuyetDinh(true, true, 1, true, 999));
        Assert.Equal(MergePickupAlertAction.GiuNguyen, PickupAlertMerge.QuyetDinh(true, false, 3, false, 0));
        Assert.Equal(MergePickupAlertAction.TheoHub, PickupAlertMerge.QuyetDinh(false, false, 0, true, 0)); // legacy rev=0 row still pulled
        Assert.Equal(MergePickupAlertAction.TheoHub, PickupAlertMerge.QuyetDinh(true, false, 3, true, 4));
        Assert.Equal(MergePickupAlertAction.GiuNguyen, PickupAlertMerge.QuyetDinh(true, false, 4, true, 4));
        Assert.Equal(MergePickupAlertAction.GiuNguyen, PickupAlertMerge.QuyetDinh(true, false, 5, true, 4));

        // GsheetOrderObligation.ConNghiaVuGhiSheet:
        // Cancelled order never written without tracking -> false.
        Assert.False(GsheetOrderObligation.ConNghiaVuGhiSheet(
            "Đã hủy", null, "Buyer cancel", null, null, null,
            daGhiSheet: false, daTungGhiSheet: false,
            gsheetDaHuy: null, gsheetDaCoVanDon: null, gsheetDaCoUocTinh: null, gsheetDaCoDonTraHang: null,
            coFileBoSung: false));

        // Cancelled order ALREADY written (gsheet_tab kept) and reset (daGhiSheet=false, daTungGhiSheet=true) -> true!
        Assert.True(GsheetOrderObligation.ConNghiaVuGhiSheet(
            "Đã hủy", null, "Buyer cancel", null, null, null,
            daGhiSheet: false, daTungGhiSheet: true,
            gsheetDaHuy: null, gsheetDaCoVanDon: null, gsheetDaCoUocTinh: null, gsheetDaCoDonTraHang: null,
            coFileBoSung: false));

        // Already synced with matching state -> false.
        Assert.False(GsheetOrderObligation.ConNghiaVuGhiSheet(
            "Đang giao", null, null, "TRK1", 100000, "RET1",
            daGhiSheet: true, daTungGhiSheet: true,
            gsheetDaHuy: 0, gsheetDaCoVanDon: 1, gsheetDaCoUocTinh: 1, gsheetDaCoDonTraHang: 1,
            coFileBoSung: false));

        // Each delta flag triggers re-push.
        Assert.True(GsheetOrderObligation.ConNghiaVuGhiSheet(
            "Đang giao", null, null, "TRK1", 100000, "RET1",
            true, true, 0, 1, 1, 1, coFileBoSung: true));
        Assert.True(GsheetOrderObligation.ConNghiaVuGhiSheet(
            "Đã hủy", null, null, "TRK1", 100000, "RET1",
            true, true, 0, 1, 1, 1, coFileBoSung: false));
        Assert.True(GsheetOrderObligation.ConNghiaVuGhiSheet(
            "Đang giao", null, null, "TRK1", 100000, "RET1",
            true, true, 0, 0, 1, 1, coFileBoSung: false));
        Assert.True(GsheetOrderObligation.ConNghiaVuGhiSheet(
            "Đang giao", null, null, "TRK1", 100000, "RET1",
            true, true, 0, 1, 0, 1, coFileBoSung: false));
        Assert.True(GsheetOrderObligation.ConNghiaVuGhiSheet(
            "Đang giao", null, null, "TRK1", 100000, "RET1",
            true, true, 0, 1, 1, 0, coFileBoSung: false));
    }

    [Fact]
    public async Task GoogleSheetSyncService_Contracts_BoQua_Warnings_AndBatchingBy10()
    {
        // Order JSON contract: daHuy always present (even false), nulls omitted, sheet2 always present (even "").
        var orderJson = GoogleSheetSyncService.TaoJsonBody(
            "Tháng 08-2026",
            [new GsheetOrderRow("SN1", null, null, null, null, 123000, "20/08/2026", "shop1", null, null, DaHuy: false)],
            sheet2: null!);
        using (var doc = JsonDocument.Parse(orderJson))
        {
            Assert.Equal(string.Empty, doc.RootElement.GetProperty("sheet2").GetString());
            var row = doc.RootElement.GetProperty("orders")[0];
            Assert.False(row.GetProperty("daHuy").GetBoolean());
            Assert.Equal(123000, row.GetProperty("doanhThu").GetInt64());
            Assert.False(row.TryGetProperty("maVanDon", out _));
            Assert.False(row.TryGetProperty("donTraHang", out _));
        }

        // Return-code JSON contract: NO daHuy, ALWAYS chiDienNeuCo: true, sheet2 present.
        var rcJson = GoogleSheetSyncService.TaoJsonBody(
            "Tháng 08-2026",
            [new GsheetReturnCodeRow("SN_OLD", "RET_99")],
            sheet2: "");
        using (var doc = JsonDocument.Parse(rcJson))
        {
            Assert.True(doc.RootElement.TryGetProperty("sheet2", out var s2) && s2.GetString() == "");
            var row = doc.RootElement.GetProperty("orders")[0];
            Assert.False(row.TryGetProperty("daHuy", out _));
            Assert.True(row.GetProperty("chiDienNeuCo").GetBoolean());
            Assert.Equal("SN_OLD", row.GetProperty("maDon").GetString());
            Assert.Equal("RET_99", row.GetProperty("donTraHang").GetString());
        }

        // DocKetQua handles boQua and chuaGhiMaTra, and throws on top-level {"error":...}.
        var parsed = GoogleSheetSyncService.DocKetQua(
            """{"results":[{"maDon":"A","ok":true,"boQua":true},{"maDon":"B","ok":true,"chuaGhiMaTra":true},{"maDon":"C","ok":true,"added":true,"fileUrl":"https://drive/c"}]}""");
        Assert.True(parsed[0].BoQua);
        Assert.True(parsed[1].BoQua);
        Assert.False(parsed[2].BoQua);
        Assert.Equal("https://drive/c", parsed[2].FileUrl);
        Assert.Throws<InvalidOperationException>(() => GoogleSheetSyncService.DocKetQua("""{"error":"Không tìm thấy tab"}"""));

        // Batching by 10 + warning/filePhu logging.
        var batchSizes = new List<int>();
        var logs = new List<string>();
        using var handler = new StubHandler(req =>
        {
            var body = req.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            using var doc = JsonDocument.Parse(body);
            Assert.Equal("", doc.RootElement.GetProperty("sheet2").GetString());
            var orders = doc.RootElement.GetProperty("orders");
            batchSizes.Add(orders.GetArrayLength());
            var results = orders.EnumerateArray().Select(o => new
            {
                maDon = o.GetProperty("maDon").GetString(),
                ok = true,
                added = true,
                boQua = false,
            });
            return JsonResp(HttpStatusCode.OK, JsonSerializer.Serialize(new
            {
                results,
                canhBao = "Thiếu cột demo",
                filePhu = new { loi = "Không ghi được file phụ" },
            }));
        });
        using var http = new HttpClient(handler);
        using var service = new GoogleSheetSyncService(http);

        var rows = Enumerable.Range(1, 25)
            .Select(i => new GsheetOrderRow($"SN{i}", $"TRK{i}", null, null, null, null, "20/08/2026", "s", null, null, false))
            .ToList();
        var allResults = await service.PushAsync(ValidWebAppUrl, "Tháng 08-2026", rows, logs.Add, CancellationToken.None);

        Assert.Equal([10, 10, 5], batchSizes);
        Assert.Equal(25, allResults.Count);
        Assert.Contains(logs, l => l.Contains("Thiếu cột demo", StringComparison.Ordinal));
        Assert.Contains(logs, l => l.Contains("Không ghi được file phụ", StringComparison.Ordinal));
    }

    [Fact]
    public void MarkGsheetSynced_TwoUpdateRaceGuard_And_LegacyAutoMigration()
    {
        // Legacy DB missing O4 columns auto-migrates safely.
        var legacyDir = Path.Combine(_tempDir, "legacy-db");
        Directory.CreateDirectory(legacyDir);
        var legacyDbPath = Path.Combine(legacyDir, "sidecar.db");
        using (var conn = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = legacyDbPath }.ToString()))
        {
            conn.Open();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = """
                CREATE TABLE orders (
                    order_sn TEXT PRIMARY KEY,
                    shopee_order_id TEXT NULL,
                    profile_id INTEGER NULL,
                    shop_id TEXT NULL,
                    shop_row_key TEXT NULL,
                    shop_name TEXT NULL,
                    shop_login TEXT NULL,
                    status TEXT NULL,
                    status_description TEXT NULL,
                    cancel_reason TEXT NULL,
                    payment_method TEXT NULL,
                    channel TEXT NULL,
                    shipping_carrier TEXT NULL,
                    tracking_number TEXT NULL,
                    buyer_name TEXT NULL,
                    total_amount INTEGER NULL,
                    total_amount_text TEXT NULL,
                    final_amount INTEGER NULL,
                    final_amount_text TEXT NULL,
                    ship_by_date TEXT NULL,
                    ship_by_date_text TEXT NULL,
                    items_json TEXT NOT NULL DEFAULT '[]',
                    item_count INTEGER NOT NULL DEFAULT 0,
                    items_summary TEXT NULL,
                    sku TEXT NULL,
                    return_request_code TEXT NULL,
                    prepared_at TEXT NULL,
                    hub_synced_at TEXT NULL,
                    hub_push_gen INTEGER NOT NULL DEFAULT 0,
                    hub_push_gen_sent INTEGER NULL,
                    sold_counted_at TEXT NULL,
                    source TEXT NULL,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE TABLE return_codes (
                    return_code TEXT PRIMARY KEY,
                    order_sn TEXT NOT NULL,
                    shop_key TEXT NULL,
                    shop_id TEXT NULL,
                    shop_row_key TEXT NULL,
                    shop_name TEXT NULL,
                    shop_login TEXT NULL,
                    status TEXT NULL,
                    reason TEXT NULL,
                    buyer_name TEXT NULL,
                    request_date TEXT NULL,
                    first_seen_at TEXT NOT NULL,
                    last_seen_at TEXT NOT NULL
                );
                """;
            cmd.ExecuteNonQuery();
        }

        var migratedDb = new SidecarDb(legacyDir);
        var emptyCfg = migratedDb.GetOrdersSharedConfig();
        Assert.Equal(string.Empty, emptyCfg.WebAppUrl);
        Assert.Empty(migratedDb.GetPendingOrdersForGsheet());
        Assert.Empty(migratedDb.GetPendingReturnCodesForGsheet());

        // 2-UPDATE race guard test.
        var profile = _db.SaveProfile(new ProfileSaveInput(null, "GSheet Race", "orders", "subaccount", "u1", null, null));
        _db.UpsertOrders(
            [
                new NormalizedOrderRow(
                    "SN_RACE", "1", "Đã hủy", null, "Buyer cancel", null, null, null,
                    "TRK1", "b", 50000, "50.000", null, null, null, null, "[]", 0, "Item", null, null, null),
            ],
            new OrderSyncContext(profile.Id, "10", "r1", "Shop", "shop1", "scan"),
            _t0);

        // Initial sync at gen 0 sets tab, file_url, synced_at, flags.
        Assert.Equal(1, _db.MarkGsheetSynced("SN_RACE", "https://drive/file1", true, true, false, false, "Tháng 07-2026", _t0, 0));

        // Reset clears flags and increments gen to 1, while PRESERVING tab and file_url.
        Assert.Equal(1, _db.ResetGsheetFlags(orderSns: ["SN_RACE"]));
        var afterReset = _db.GetPendingOrdersForGsheet(profile.Id).Single();
        Assert.False(afterReset.DaGhiSheet);
        Assert.True(afterReset.DaTungGhiSheet);
        Assert.Equal("Tháng 07-2026", afterReset.GsheetTab);
        Assert.Equal("https://drive/file1", afterReset.GsheetFileUrl);
        Assert.Null(afterReset.GsheetDaHuy);
        Assert.Equal(1, afterReset.GsheetPushGen);

        // Empty orderSns list resets NOTHING.
        Assert.Equal(0, _db.ResetGsheetFlags(orderSns: []));

        // Stale write with old gen=0 returns 0 (does NOT close flags), keeps first tab via COALESCE(gsheet_tab, @tab),
        // and updates non-null fileUrl via COALESCE(@url, gsheet_file_url) because statement (1) has NO gen guard.
        Assert.Equal(0, _db.MarkGsheetSynced("SN_RACE", "https://drive/file2", true, true, false, false, "Tháng 08-2026", _t0.AddMinutes(5), 0));
        var afterStale = _db.GetPendingOrdersForGsheet(profile.Id).Single();
        Assert.False(afterStale.DaGhiSheet);
        Assert.Null(afterStale.GsheetDaHuy);
        Assert.Equal("Tháng 07-2026", afterStale.GsheetTab);
        Assert.Equal("https://drive/file2", afterStale.GsheetFileUrl);

        // Fresh write with gen=1 and null fileUrl closes flags and does NOT erase fileUrl or tab.
        Assert.Equal(1, _db.MarkGsheetSynced("SN_RACE", null, true, true, false, false, "Tháng 08-2026", _t0.AddMinutes(6), 1));
        var afterFresh = _db.GetPendingOrdersForGsheet(profile.Id).Single();
        Assert.True(afterFresh.DaGhiSheet);
        Assert.Equal(1L, afterFresh.GsheetDaHuy);
        Assert.Equal("Tháng 07-2026", afterFresh.GsheetTab);
        Assert.Equal("https://drive/file2", afterFresh.GsheetFileUrl);
    }

    [Fact]
    public async Task All9NewRpcMethods_WorkEndToEnd_WithHubAndGsheetStubs()
    {
        var profile = _db.SaveProfile(new ProfileSaveInput(null, "O4 Profile", "orders", "subaccount", "acc.o4@shop", null, null));
        _db.SaveOrdersProfileSettings(new OrdersSaveProfileSettingsRequest(profile.Id, InvoiceDir: _invoiceDir, HasInvoiceDir: true));

        // Seed valid slip PDF for SN_SLIP only.
        var pdfBytes = Encoding.ASCII.GetBytes("%PDF-1.7\nslip content\n%%EOF");
        Assert.True(SlipFiles.TrySaveSlip(Convert.ToBase64String(pdfBytes), "SN_SLIP", _invoiceDir, out _, out _));

        // Seed 3 orders:
        // - SN_SLIP: active prepare order, no finalAmount (doanhThu MUST be null!), has slip PDF.
        // - SN_CANCEL_NEW: cancelled without tracking & never written -> skipped!
        // - SN_RACE: will be reset mid-flight during GSheet HTTP call -> ordersGenSkipped = 1.
        _db.UpsertOrders(
            [
                new NormalizedOrderRow("SN_SLIP", "1", "Chờ lấy hàng", null, null, null, null, null, "TRK_S", "b1", 150000, "150.000", null, null, null, null, """[{"name":"Áo","variation":"Đỏ","amount":"2","sku":"AO-1"}]""", 1, "Áo", "AO-1", null, null),
                new NormalizedOrderRow("SN_CANCEL_NEW", "2", "Đã hủy", null, "Out of stock", null, null, null, null, "b2", 50000, "50.000", null, null, null, null, "[]", 0, "Quần", null, null, null),
                new NormalizedOrderRow("SN_RACE", "3", "Đang giao", null, null, null, null, null, "TRK_R", "b3", 90000, "90.000", 85000, "85.000", null, null, "[]", 0, "Mũ", "MU-1", null, null),
            ],
            new OrderSyncContext(profile.Id, "555", "row-555", "Shop O4", "shop.o4", "scan"),
            _t0,
            shopKeyForState: "row-555");

        // Seed 4 return codes:
        // - RC_ACTIVE: for active order SN_SLIP -> MUST NOT be pushed via PushReturnCodesAsync.
        // - RC_OK: cleaned order SN_CLEAN_OK -> ok=true, boQua=false -> MARKED.
        // - RC_SKIP: cleaned order SN_CLEAN_SKIP -> ok=true, chuaGhiMaTra=true -> NOT marked.
        // - RC_EXPIRED: older than 14 days -> excluded by retry window.
        _db.UpsertReturnCodesAndLinkOrders(
            "row-555", profile.Id, "555", "row-555", "Shop O4", "shop.o4",
            [
                new ParsedReturnRowDto("RC_ACTIVE", "SN_SLIP", null, null, null, null),
                new ParsedReturnRowDto("RC_OK", "SN_CLEAN_OK", null, null, null, null),
                new ParsedReturnRowDto("RC_SKIP", "SN_CLEAN_SKIP", null, null, null, null),
            ],
            _t0, updateWatermark: true, docDuSau: true, totalCount: 3, sotLyDo: null, out _);
        _db.UpsertReturnCodesAndLinkOrders(
            "row-555", profile.Id, "555", "row-555", "Shop O4", "shop.o4",
            [new ParsedReturnRowDto("RC_EXPIRED", "SN_OLD_EXPIRED", null, null, null, null)],
            _t0.AddDays(-15), updateWatermark: false, docDuSau: false, totalCount: null, sotLyDo: null, out _);

        // Configure pickup alerts local state:
        // - shop.push: cho_day=1 (active) -> DayLenHub (upsert).
        // - shop.dismiss: cho_day=1 (dismissed) -> DayLenHub (dismiss).
        // - shop.same: cho_day=0, hub_rev=5 -> Hub rev=5 -> GiuNguyen.
        // - shop.stale: cho_day=0, hub_rev=2 -> Hub rev=6 -> TheoHub.
        _db.RecordPickupAlertLocal(profile.Id, "shop.push", "Hà Nội", _t0);
        _db.RecordPickupAlertLocal(profile.Id, "shop.dismiss", "Đà Nẵng", _t0);
        _db.DismissPickupAlertLocal(profile.Id, "shop.dismiss", _t0);
        _db.RecordPickupAlertLocal(profile.Id, "shop.same", "HCM", _t0);
        _db.MarkPickupAlertPushed(profile.Id, "shop.same", 5, pushedDismissed: false);
        _db.RecordPickupAlertLocal(profile.Id, "shop.stale", "Huế", _t0);
        _db.MarkPickupAlertPushed(profile.Id, "shop.stale", 2, pushedDismissed: false);

        var hubRequests = new List<(HttpMethod Method, string PathAndQuery, string Body)>();
        var leaseBlocked = false;
        var hubHandler = new StubHandler(req =>
        {
            var body = req.Content is null ? string.Empty : req.Content.ReadAsStringAsync().GetAwaiter().GetResult();
            hubRequests.Add((req.Method, req.RequestUri!.PathAndQuery, body));

            if (req.Method == HttpMethod.Post && req.RequestUri.AbsolutePath == HubRoutes.OrdersConfig)
            {
                return JsonResp(HttpStatusCode.OK, """{"ok":true}""");
            }

            if (req.Method == HttpMethod.Get && req.RequestUri.AbsolutePath == HubRoutes.OrdersConfig)
            {
                return JsonResp(HttpStatusCode.OK, JsonSerializer.Serialize(new
                {
                    gsheetWebAppUrl = ValidWebAppUrl,
                    gsheetTabName = "",
                    gsheetSheet2 = "",
                }));
            }

            if (req.Method == HttpMethod.Get && req.RequestUri.AbsolutePath == HubRoutes.OrdersPickupAlerts)
            {
                return JsonResp(HttpStatusCode.OK, JsonSerializer.Serialize(new[]
                {
                    new { shopLogin = "shop.push", province = "Old", dismissed = true, rev = 99 },
                    new { shopLogin = "shop.same", province = "HCM", dismissed = false, rev = 5 },
                    new { shopLogin = "shop.stale", province = "Cần Thơ", dismissed = false, rev = 6 },
                    new { shopLogin = "shop.new", province = "Hải Phòng", dismissed = true, rev = 0 },
                }));
            }

            if (req.Method == HttpMethod.Post && req.RequestUri.AbsolutePath == HubRoutes.OrdersPickupAlertsUpsert)
            {
                return JsonResp(HttpStatusCode.OK, """{"rev":101}""");
            }

            if (req.Method == HttpMethod.Post && req.RequestUri.AbsolutePath == HubRoutes.OrdersPickupAlertsDismiss)
            {
                return JsonResp(HttpStatusCode.OK, """{"rev":102}""");
            }

            if (req.Method == HttpMethod.Post && req.RequestUri.AbsolutePath == HubRoutes.AccountsReserve)
            {
                return leaseBlocked
                    ? JsonResp(HttpStatusCode.OK, """{"granted":[],"blocked":["orders:acc.o4@shop"]}""")
                    : JsonResp(HttpStatusCode.OK, """{"granted":["orders:acc.o4@shop"],"blocked":[]}""");
            }

            if (req.Method == HttpMethod.Post && req.RequestUri.AbsolutePath == HubRoutes.AccountsHeartbeat)
            {
                return JsonResp(HttpStatusCode.OK, "{}");
            }

            if (req.Method == HttpMethod.Post && req.RequestUri.AbsolutePath == HubRoutes.AccountsRelease)
            {
                return JsonResp(HttpStatusCode.OK, "{}");
            }

            return JsonResp(HttpStatusCode.NotFound, """{"error":"not-found"}""");
        });

        var gsheetCalls = new List<JsonDocument>();
        var gsheetHandler = new StubHandler(req =>
        {
            var body = req.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            var doc = JsonDocument.Parse(body);
            gsheetCalls.Add(doc);
            var orders = doc.RootElement.GetProperty("orders");
            var results = new List<object>();
            var isReturnCodeBatch = orders.GetArrayLength() > 0 && orders[0].TryGetProperty("chiDienNeuCo", out _);

            if (!isReturnCodeBatch)
            {
                // Simulate user clicking "Đẩy lại" on SN_RACE mid-flight!
                _db.ResetGsheetFlags(orderSns: ["SN_RACE"]);

                foreach (var o in orders.EnumerateArray())
                {
                    var sn = o.GetProperty("maDon").GetString()!;
                    results.Add(new
                    {
                        maDon = sn,
                        ok = true,
                        added = true,
                        fileUrl = sn == "SN_SLIP" ? "https://drive.google.com/file/slip1" : null,
                    });
                }
            }
            else
            {
                foreach (var o in orders.EnumerateArray())
                {
                    var sn = o.GetProperty("maDon").GetString()!;
                    results.Add(sn == "SN_CLEAN_SKIP"
                        ? new { maDon = sn, ok = true, added = false, chuaGhiMaTra = true }
                        : new { maDon = sn, ok = true, added = false, chuaGhiMaTra = false });
                }
            }

            return JsonResp(HttpStatusCode.OK, JsonSerializer.Serialize(new { results }));
        });

        using var hubHttp = new HttpClient(hubHandler);
        using var hubClient = new HubSyncClient(hubHttp);
        using var gsheetHttp = new HttpClient(gsheetHandler);
        using var gsheetService = new GoogleSheetSyncService(gsheetHttp);
        var manager = new OrdersSidecarManager(_db, hubClient, () => _t0, gsheetService);
        var dispatcher = new SidecarDispatcher(_db, hubClient, ordersManager: manager, gsheetService: gsheetService);

        // 1. orders.getGsheetConfig (default empty)
        var initialCfg = await CallAsync(dispatcher, 1, "orders.getGsheetConfig");
        Assert.Equal(string.Empty, initialCfg.GetProperty("webAppUrl").GetString());
        Assert.Equal("Tháng 08-2026", initialCfg.GetProperty("effectiveAutoTab").GetString());

        // Validation errors (-32602) on bad URL / bad Sheet2
        var badUrlLine = await dispatcher.DispatchLineAsync("""{"jsonrpc":"2.0","id":2,"method":"orders.saveGsheetConfig","params":{"webAppUrl":"https://evil.example/exec"}}""");
        using (var d = JsonDocument.Parse(badUrlLine))
        {
            Assert.Equal(-32602, d.RootElement.GetProperty("error").GetProperty("code").GetInt32());
        }

        var badSheet2Line = await dispatcher.DispatchLineAsync($$$"""{"jsonrpc":"2.0","id":3,"method":"orders.saveGsheetConfig","params":{"webAppUrl":"{{{ValidWebAppUrl}}}","sheet2":"short"}}""");
        using (var d = JsonDocument.Parse(badSheet2Line))
        {
            Assert.Equal(-32602, d.RootElement.GetProperty("error").GetProperty("code").GetInt32());
        }

        // 2. orders.leaseReserve local fallback (before Hub URL is configured)
        var localLease = await CallAsync(dispatcher, 4, "orders.leaseReserve", new { profileId = profile.Id });
        Assert.True(localLease.GetProperty("granted").GetBoolean());
        Assert.False(localLease.GetProperty("blocked").GetBoolean());
        Assert.Equal("local", localLease.GetProperty("mode").GetString());
        Assert.Equal("orders:acc.o4@shop", localLease.GetProperty("accountKey").GetString());

        // 3. orders.pushToGsheet skips when URL missing
        var skippedPush = await CallAsync(dispatcher, 5, "orders.pushToGsheet", new { profileId = profile.Id });
        Assert.True(skippedPush.GetProperty("skipped").GetBoolean());
        Assert.Equal("missing_gsheet_url", skippedPush.GetProperty("skipReason").GetString());

        // Configure Hub.
        _db.SaveHubConfig(new HubConfigSaveInput("https://hub.example", "tok", false, "M-O4", false));

        // 4. orders.saveGsheetConfig with pushToHub=true
        var saveCfg = await CallAsync(dispatcher, 6, "orders.saveGsheetConfig", new
        {
            webAppUrl = ValidWebAppUrl,
            tabName = "CustomTab",
            sheet2 = ValidSheet2Url,
            pushToHub = true,
        });
        Assert.True(saveCfg.GetProperty("saved").GetBoolean());
        Assert.True(saveCfg.GetProperty("hubPushed").GetBoolean());
        Assert.Equal("CustomTab", saveCfg.GetProperty("config").GetProperty("tabName").GetString());

        // Omitting sheet2 preserves existing value.
        var savePartial = await CallAsync(dispatcher, 7, "orders.saveGsheetConfig", new { tabName = "CustomTab2" });
        Assert.Equal(ValidSheet2Url, savePartial.GetProperty("config").GetProperty("sheet2").GetString());
        Assert.Equal("CustomTab2", savePartial.GetProperty("config").GetProperty("tabName").GetString());

        // 5. orders.pullGsheetConfigFromHub applies Hub triplet atomically (clearing tab & sheet2)
        var pulled = await CallAsync(dispatcher, 8, "orders.pullGsheetConfigFromHub");
        Assert.True(pulled.GetProperty("fetched").GetBoolean());
        Assert.True(pulled.GetProperty("applied").GetBoolean());
        Assert.Equal(string.Empty, pulled.GetProperty("config").GetProperty("tabName").GetString());
        Assert.Equal(string.Empty, pulled.GetProperty("config").GetProperty("sheet2").GetString());

        // Save sheet2 again for pushToGsheet payload verification.
        await CallAsync(dispatcher, 9, "orders.saveGsheetConfig", new { sheet2 = ValidSheet2Url });

        // 6. orders.pushToGsheet (orders + slip + mid-flight reset gen skip + return codes)
        var pushed = await CallAsync(dispatcher, 10, "orders.pushToGsheet", new { profileId = profile.Id, includeReturnCodes = true });
        Assert.False(pushed.GetProperty("skipped").GetBoolean());
        Assert.Equal(3, pushed.GetProperty("ordersConsidered").GetInt32());
        Assert.Equal(2, pushed.GetProperty("ordersSent").GetInt32()); // SN_CANCEL_NEW skipped
        Assert.Equal(2, pushed.GetProperty("ordersAdded").GetInt32());
        Assert.Equal(1, pushed.GetProperty("ordersWithFile").GetInt32()); // SN_SLIP
        Assert.Equal(1, pushed.GetProperty("ordersGenSkipped").GetInt32()); // SN_RACE reset mid-flight
        Assert.Equal(2, pushed.GetProperty("returnCodesSent").GetInt32()); // RC_OK + RC_SKIP only
        Assert.Equal(1, pushed.GetProperty("returnCodesMarked").GetInt32()); // RC_OK only
        Assert.Equal(1, pushed.GetProperty("returnCodesSkipped").GetInt32()); // RC_SKIP (chuaGhiMaTra)

        Assert.Equal(2, gsheetCalls.Count);
        var orderCall = gsheetCalls[0].RootElement;
        Assert.Equal(ValidSheet2Id, orderCall.GetProperty("sheet2").GetString());
        Assert.Equal("Tháng 08-2026", orderCall.GetProperty("tab").GetString());
        var slipPayload = orderCall.GetProperty("orders").EnumerateArray().Single(o => o.GetProperty("maDon").GetString() == "SN_SLIP");
        Assert.Equal("SN_SLIP.pdf", slipPayload.GetProperty("fileName").GetString());
        Assert.False(slipPayload.TryGetProperty("doanhThu", out _)); // non-cancelled without finalAmount -> omitted!
        Assert.False(slipPayload.GetProperty("daHuy").GetBoolean());

        var rcCall = gsheetCalls[1].RootElement;
        var rcOrders = rcCall.GetProperty("orders").EnumerateArray().ToList();
        Assert.Equal(2, rcOrders.Count);
        Assert.All(rcOrders, r =>
        {
            Assert.False(r.TryGetProperty("daHuy", out _));
            Assert.True(r.GetProperty("chiDienNeuCo").GetBoolean());
        });

        // Verify orders.query GSheet fields and orders.getStats pendingGsheetCount.
        var queried = await CallAsync(dispatcher, 11, "orders.query", new { profileId = profile.Id });
        var qSlip = queried.GetProperty("orders").EnumerateArray().Single(o => o.GetProperty("orderSn").GetString() == "SN_SLIP");
        Assert.NotNull(qSlip.GetProperty("gsheetSyncedAt").GetString());
        Assert.Equal("https://drive.google.com/file/slip1", qSlip.GetProperty("gsheetFileUrl").GetString());
        Assert.Equal("Tháng 08-2026", qSlip.GetProperty("gsheetTab").GetString());

        var qRace = queried.GetProperty("orders").EnumerateArray().Single(o => o.GetProperty("orderSn").GetString() == "SN_RACE");
        Assert.Equal(JsonValueKind.Null, qRace.GetProperty("gsheetSyncedAt").ValueKind); // reset won!
        Assert.Equal("Tháng 08-2026", qRace.GetProperty("gsheetTab").GetString()); // tab preserved!

        var stats = await CallAsync(dispatcher, 12, "orders.getStats", new { profileId = profile.Id });
        Assert.Equal(2, stats.GetProperty("pendingGsheetCount").GetInt32()); // SN_CANCEL_NEW + SN_RACE

        // 7. orders.resetGsheetFlags
        var resetRes = await CallAsync(dispatcher, 13, "orders.resetGsheetFlags", new { orderSns = new[] { "SN_SLIP" } });
        Assert.Equal(1, resetRes.GetProperty("resetCount").GetInt32());
        var statsAfterReset = await CallAsync(dispatcher, 14, "orders.getStats", new { profileId = profile.Id });
        Assert.Equal(3, statsAfterReset.GetProperty("pendingGsheetCount").GetInt32());

        // 8. orders.syncPickupAlerts
        var syncAlerts = await CallAsync(dispatcher, 15, "orders.syncPickupAlerts", new { profileId = profile.Id });
        Assert.Equal(2, syncAlerts.GetProperty("pushed").GetInt32()); // shop.push + shop.dismiss
        Assert.Equal(2, syncAlerts.GetProperty("pulledApplied").GetInt32()); // shop.stale + shop.new (rev=0)
        Assert.Equal(1, syncAlerts.GetProperty("keptLocal").GetInt32()); // shop.same
        Assert.Equal(3, syncAlerts.GetProperty("activeCount").GetInt32()); // shop.push, shop.same, shop.stale
        Assert.Equal(JsonValueKind.Null, syncAlerts.GetProperty("error").ValueKind);

        var staleAfter = _db.GetPickupAlert(profile.Id, "shop.stale")!;
        Assert.Equal("Cần Thơ", staleAfter.Province);
        Assert.Equal(6, staleAfter.HubRev);
        Assert.False(staleAfter.ChoDay);

        var newAfter = _db.GetPickupAlert(profile.Id, "shop.new")!;
        Assert.NotNull(newAfter.DismissedAt);
        Assert.Equal("Hải Phòng", newAfter.Province);
        Assert.Equal(0, newAfter.HubRev);

        // 9. orders.leaseReserve (granted & blocked), orders.leaseHeartbeat, orders.leaseRelease
        var grantedLease = await CallAsync(dispatcher, 16, "orders.leaseReserve", new { profileId = profile.Id });
        Assert.True(grantedLease.GetProperty("granted").GetBoolean());
        Assert.False(grantedLease.GetProperty("blocked").GetBoolean());
        Assert.Equal("hub", grantedLease.GetProperty("mode").GetString());

        leaseBlocked = true;
        var blockedLease = await CallAsync(dispatcher, 17, "orders.leaseReserve", new { profileId = profile.Id });
        Assert.False(blockedLease.GetProperty("granted").GetBoolean());
        Assert.True(blockedLease.GetProperty("blocked").GetBoolean());

        var hbLease = await CallAsync(dispatcher, 18, "orders.leaseHeartbeat", new { profileId = profile.Id });
        Assert.True(hbLease.GetProperty("ok").GetBoolean());
        Assert.Equal("orders:acc.o4@shop", hbLease.GetProperty("accountKey").GetString());

        var relLease = await CallAsync(dispatcher, 19, "orders.leaseRelease", new { profileId = profile.Id });
        Assert.True(relLease.GetProperty("released").GetBoolean());
        Assert.Equal("orders:acc.o4@shop", relLease.GetProperty("accountKey").GetString());

        foreach (var d in gsheetCalls) d.Dispose();
        Assert.Contains(hubRequests, r => r.PathAndQuery == HubRoutes.AccountsReserve);
        Assert.Contains(hubRequests, r => r.PathAndQuery == HubRoutes.AccountsHeartbeat);
        Assert.Contains(hubRequests, r => r.PathAndQuery == HubRoutes.AccountsRelease);
    }

    private static async Task<JsonElement> CallAsync(SidecarDispatcher dispatcher, int id, string method, object? @params = null)
    {
        var req = @params is null
            ? JsonSerializer.Serialize(new { jsonrpc = "2.0", id, method }, SidecarJson.Options)
            : JsonSerializer.Serialize(new { jsonrpc = "2.0", id, method, @params }, SidecarJson.Options);

        var line = await dispatcher.DispatchLineAsync(req);
        using var doc = JsonDocument.Parse(line);
        var root = doc.RootElement;
        Assert.Equal("2.0", root.GetProperty("jsonrpc").GetString());
        Assert.Equal(id, root.GetProperty("id").GetInt32());
        Assert.False(root.TryGetProperty("error", out _), $"Unexpected RPC error for {method}: {line}");
        return root.GetProperty("result").Clone();
    }

    private static HttpResponseMessage JsonResp(HttpStatusCode status, string json)
        => new(status) { Content = new StringContent(json, Encoding.UTF8, "application/json") };

    private sealed class StubHandler(Func<HttpRequestMessage, HttpResponseMessage> responder) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            => Task.FromResult(responder(request));
    }
}
