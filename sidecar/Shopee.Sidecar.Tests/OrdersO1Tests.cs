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

public sealed class OrdersO1Tests : IDisposable
{
    private readonly string _tempDir;
    private readonly SidecarDb _db;
    private readonly DateTimeOffset _fixedNow = new(2026, 8, 15, 10, 0, 0, TimeSpan.Zero);

    public OrdersO1Tests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), $"shopee-orders-o1-tests-{Guid.NewGuid():N}");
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
    public void OrdersTextRules_MatchAuthoritativeInvariants()
    {
        // LaChuanBiHang
        Assert.True(OrdersTextRules.LaChuanBiHang("Chuẩn bị hàng"));
        Assert.True(OrdersTextRules.LaChuanBiHang("  Chờ   lấy hàng  "));
        Assert.True(OrdersTextRules.LaChuanBiHang("Chuẩn bị giao hàng"));
        Assert.False(OrdersTextRules.LaChuanBiHang("Đang giao"));
        Assert.False(OrdersTextRules.LaChuanBiHang(null));

        // LaDonHuy: MUST NEVER inspect statusDescription!
        Assert.False(OrdersTextRules.LaDonHuy("Chờ lấy hàng", "Đơn sẽ bị hủy nếu quá hạn giao", null));
        Assert.True(OrdersTextRules.LaDonHuy("Đã hủy", null, null));
        Assert.True(OrdersTextRules.LaDonHuy("Đơn Huỷ", null, null));
        Assert.True(OrdersTextRules.LaDonHuy("Cancelled", null, null));
        Assert.True(OrdersTextRules.LaDonHuy("Chờ lấy hàng", null, "Khách đổi ý"));
        Assert.False(OrdersTextRules.LaDonHuy("", "", ""));

        // LaDaGiaoDaBan: exact match only after normalize
        Assert.True(OrdersTextRules.LaDaGiaoDaBan("Đã giao"));
        Assert.True(OrdersTextRules.LaDaGiaoDaBan("  Hoàn   thành "));
        Assert.True(OrdersTextRules.LaDaGiaoDaBan("Giao hàng thành công"));
        Assert.False(OrdersTextRules.LaDaGiaoDaBan("Đã giao cho ĐVVC"));
        Assert.False(OrdersTextRules.LaDaGiaoDaBan("Đã giao cho đơn vị vận chuyển"));
        Assert.False(OrdersTextRules.LaDaGiaoDaBan("Giao hàng không thành công"));
        Assert.False(OrdersTextRules.LaDaGiaoDaBan("Đã hủy"));

        // ExtractSku
        Assert.Equal("B02435", OrdersTextRules.ExtractSku("Áo thun nam B02435"));
        Assert.Equal("A322", OrdersTextRules.ExtractSku("Dép nữ quai ngang A322!"));
        Assert.Null(OrdersTextRules.ExtractSku("Áo cotton màu đỏ"));
        Assert.Null(OrdersTextRules.ExtractSku(""));

        // ParseVndAmount & NgayDonTuMa
        Assert.Equal(166500, OrdersTextRules.ParseVndAmount("₫166.500"));
        Assert.Equal(1234567, OrdersTextRules.ParseMoneyVnd("1.234.567đ"));
        Assert.Null(OrdersTextRules.ParseVndAmount("abc"));
        Assert.Equal(new DateTime(2026, 8, 12), OrdersTextRules.NgayDonTuMa("260812ABCDE"));
        Assert.Null(OrdersTextRules.NgayDonTuMa("260230INVALID"));
        Assert.Null(OrdersTextRules.NgayDonTuMa("12345"));
    }

    [Fact]
    public void UocTinhDon_PrioritizesPrimary_CapsBackfillAt5_AndTruncatesBackfillFirst()
    {
        var today = new DateTime(2026, 8, 15);
        var rows = new List<NormalizedOrderRow>
        {
            // Backfill candidates (not preparing, not cancelled, within [2026-08-08, 2026-08-16])
            MakeRow("260807OLD001", "100", "Đang giao"),       // 8 days old -> excluded
            MakeRow("260818FUT001", "101", "Đang giao"),       // > +1d -> excluded
            MakeRow("260814CAN001", "102", "Đã hủy"),          // cancelled -> excluded
            MakeRow("260814DON001", "103", "Đang giao"),       // already in done -> excluded
            MakeRow("260814HAS001", "104", "Đang giao", finalAmount: 99000), // already has final -> excluded
            MakeRow("260808BF0001", "201", "Đang giao"),       // exact lower bound (7d)
            MakeRow("260810BF0002", "202", "Đang giao"),
            MakeRow("260811BF0003", "203", "Đang giao"),
            MakeRow("260812BF0004", "204", "Đang giao"),
            MakeRow("260813BF0005", "205", "Đang giao"),
            MakeRow("260815BF0006", "206", "Đang giao"),
            MakeRow("260816BF0007", "207", "Đang giao"),       // +1d upper bound allowed
            // Primary candidates (preparing)
            MakeRow("260801PR0001", "301", "Chờ lấy hàng"),    // old date still allowed for primary!
            MakeRow("260815PR0002", "302", "Chuẩn bị hàng"),
        };

        var done = new HashSet<string>(StringComparer.Ordinal) { "260814DON001" };
        var full = UocTinhDon.SelectTargets(rows, done, today);
        Assert.Equal(2, full.PrimaryCount);
        Assert.Equal(UocTinhDon.MaxBuUocTinh, full.BackfillCount);
        Assert.Equal(7, full.Targets.Count);
        Assert.All(full.Targets.Take(2), t => Assert.False(t.IsBackfill));
        Assert.All(full.Targets.Skip(2), t => Assert.True(t.IsBackfill));
        // Backfill ordered newest first
        Assert.Equal(
            ["260816BF0007", "260815BF0006", "260813BF0005", "260812BF0004", "260811BF0003"],
            full.Targets.Skip(2).Select(t => t.OrderSn).ToList());

        // maxFinals = 3 truncates only backfill (keeps both primaries + 1 newest backfill)
        var capped = UocTinhDon.SelectTargets(rows, done, today, maxFinals: 3);
        Assert.Equal(2, capped.PrimaryCount);
        Assert.Equal(1, capped.BackfillCount);
        Assert.Equal(["260801PR0001", "260815PR0002", "260816BF0007"], capped.Targets.Select(t => t.OrderSn).ToList());
    }

    [Fact]
    public void SanPhamDonParser_ChonItemsJson_NeverOverwritesDetailWithListScan()
    {
        var detailJson = """[{"name":"Áo thun","variation":"Đỏ,M","amount":"2","image":"","phanLoai":"Đỏ,M","sku":"AT01","donGia":100000,"thanhTien":200000}]""";
        var listJson = """[{"name":"Áo thun","variation":"Phân loại: Đỏ,M [AT01 AT01]","amount":"2","image":""}]""";

        // Poor incoming MUST keep rich existing
        Assert.Equal(detailJson, SanPhamDonParser.ChonItemsJson(detailJson, listJson));
        // Empty/broken incoming MUST keep rich existing
        Assert.Equal(detailJson, SanPhamDonParser.ChonItemsJson(detailJson, "[]"));
        Assert.Equal(detailJson, SanPhamDonParser.ChonItemsJson(detailJson, "not-json"));
        // Rich incoming wins over poor existing
        Assert.Equal(detailJson, SanPhamDonParser.ChonItemsJson(listJson, detailJson));
        // Both poor -> newer list wins
        var newerListJson = """[{"name":"Áo thun v2","variation":"Xanh,L","amount":"1","image":""}]""";
        Assert.Equal(newerListJson, SanPhamDonParser.ChonItemsJson(listJson, newerListJson));

        Assert.Equal("Đỏ,M. SL: 2", PhanLoaiExtractor.TuItemsJson(detailJson));
        Assert.Equal("Đỏ,M. SL: 2", PhanLoaiExtractor.TuItemsJson(listJson));
        Assert.Equal("AT01", PhanLoaiExtractor.SkuTuItemsJson(detailJson));
    }

    [Fact]
    public async Task PersistSync_FiltersOnlyNewPrepare_Coalesces_TracksHubPushGen_AndGrandfathersSold()
    {
        using var hubClient = new HubSyncClient();
        var mgr = new OrdersSidecarManager(_db, hubClient, () => _fixedNow);

        // 1. Default onlyNewPrepare=true: skips new non-prepare, inserts prepare, grandfathers brand-new delivered if onlyNewPrepare=false
        var res1 = await mgr.PersistSyncAsync(new OrdersPersistSyncRequest(
            ProfileId: 1,
            ShopId: "100",
            ShopRowKey: "row-100",
            ShopName: "Shop 100",
            ShopLogin: "shop100",
            OnlyNewPrepare: true,
            Source: "ext",
            Rows:
            [
                new OrderRowInput(
                    OrderSn: "260815PREP01",
                    ShopeeOrderId: "5001",
                    Status: "Chờ lấy hàng",
                    TrackingNumber: "SPX001",
                    TotalAmountText: "₫150.000",
                    FinalAmountText: "₫120.000",
                    ItemsJson: """[{"name":"Áo sơ mi A01","variation":"Trắng,L","amount":"1","image":"","phanLoai":"Trắng,L","sku":"A01"}]"""),
                new OrderRowInput(
                    OrderSn: "260815SKIP01",
                    ShopeeOrderId: "5002",
                    Status: "Đang giao"),
            ]));

        Assert.Equal(2, res1.ScannedCount);
        Assert.Equal(1, res1.InsertedCount);
        Assert.Equal(0, res1.UpdatedCount);
        Assert.Equal(1, res1.SkippedNewNonPrepareCount);

        // 2. Claim for Hub push (snapshots hub_push_gen_sent = 0), then modify tracking BEFORE MarkOrdersHubSynced!
        var candidates = _db.GetOrdersForHubPush(limit: 10);
        Assert.Single(candidates);
        Assert.Equal("260815PREP01", candidates[0].OrderSn);

        // Simulate concurrent sync: list scan (poor items, NULL final, NULL tracking) must COALESCE + keep detail items,
        // then status change MUST bump hub_push_gen = 1 and clear hub_synced_at.
        var res2 = await mgr.PersistSyncAsync(new OrdersPersistSyncRequest(
            ProfileId: 1,
            ShopId: "100",
            ShopRowKey: "row-100",
            ShopLogin: "shop100",
            OnlyNewPrepare: false,
            Rows:
            [
                new OrderRowInput(
                    OrderSn: "260815PREP01",
                    Status: "Đã giao",
                    TrackingNumber: null,
                    FinalAmount: null,
                    ItemsJson: """[{"name":"Áo sơ mi","variation":"Phân loại: Trắng,L [A01 A01]","amount":"1","image":""}]"""),
                new OrderRowInput(
                    OrderSn: "260815DELIV0",
                    ShopeeOrderId: "5003",
                    Status: "Đã giao",
                    ItemsJson: """[{"name":"Quần B02","variation":"Đen","amount":"1","image":""}]"""),
            ]));

        Assert.Equal(1, res2.InsertedCount);
        Assert.Equal(1, res2.UpdatedCount);
        Assert.Equal(1, res2.NewlyDeliveredPendingCount);      // 260815PREP01 transitioned preparing -> delivered with SKU A01
        Assert.Equal(1, res2.NewlyDeliveredGrandfatheredCount); // 260815DELIV0 brand-new delivered -> grandfathered!

        // Attempt stale MarkOrdersHubSynced after hub_push_gen bumped from 0 -> 1: MUST NOT close dirty flag!
        var staleMarked = _db.MarkOrdersHubSynced(["260815PREP01"], _fixedNow);
        Assert.Equal(0, staleMarked);

        var prepRow = _db.QueryOrders(new OrdersQueryRequest(Search: "260815PREP01")).Orders.Single();
        Assert.Equal("SPX001", prepRow.TrackingNumber);
        Assert.Equal(120000, prepRow.FinalAmount);
        Assert.Contains("\"sku\":\"A01\"", prepRow.ItemsJson);
        Assert.Equal(1, prepRow.HubPushGen);
        Assert.Null(prepRow.HubSyncedAt);
        Assert.Null(prepRow.SoldCountedAt); // pending Hub sold increment

        var grandRow = _db.QueryOrders(new OrdersQueryRequest(Search: "260815DELIV0")).Orders.Single();
        Assert.NotNull(grandRow.SoldCountedAt); // grandfathered immediately!
    }

    [Fact]
    public void TraHangParser_MatchesThreeTierExtraction_WrongTab_Window_AndDuplicateNewestWins()
    {
        // Tier 1: class
        var htmlClass = """
            <div class="username">returnking88</div>
            <div class="id order-id"><span>Mã đơn hàng</span><span class="id-content">260810ORD1</span></div>
            <div class="id return-id"><span>Mã yêu cầu</span><span class="id-content">260811RET1</span></div>
            """;
        var parsedClass = TraHangParser.TachMa(htmlClass);
        Assert.Equal("260810ORD1", parsedClass.MaDon);
        Assert.Equal("260811RET1", parsedClass.MaYeuCau);

        // Tier 2: label ONLY from nearest opening <span> (username "returnking88" MUST NOT trigger return label!)
        var htmlLabelGuard = """
            <div class="username">returnking88</div>
            <div class="box"><span>Mã đơn hàng</span><span class="id-content">260810ORD2</span></div>
            """;
        var parsedLabel = TraHangParser.TachMa(htmlLabelGuard);
        Assert.Equal("260810ORD2", parsedLabel.MaDon);
        Assert.Null(parsedLabel.MaYeuCau);

        // Tier 3: position fallback when exactly 2 unknown blocks exist
        var htmlPos = """
            <div><span class="id-content">260810ORD3</span></div>
            <div><span class="id-content">260812RET3</span></div>
            """;
        var parsedPos = TraHangParser.TachMa(htmlPos);
        Assert.Equal("260810ORD3", parsedPos.MaDon);
        Assert.Equal("260812RET3", parsedPos.MaYeuCau);

        // QuyetDinhLuotTraHang
        Assert.Equal(SauDocTraHang.BoLuotKhongCoSo, TraHangParser.QuyetDinhLuotTraHang(new KetQuaDocTraHang(null, true, true, [])).Nhanh);
        Assert.Equal(SauDocTraHang.BoLuotSaiTab, TraHangParser.QuyetDinhLuotTraHang(new KetQuaDocTraHang(5, true, false, [])).Nhanh);
        Assert.Equal(SauDocTraHang.XuLy, TraHangParser.QuyetDinhLuotTraHang(new KetQuaDocTraHang(5, true, true, [])).Nhanh);

        // NghiSaiTabTheoDuLieu: 100% cancel triggers even with <10 rows; 8/10 cancel triggers; 7/10 does not
        var threeCancels = Enumerable.Range(0, 3).Select(_ => new DongTraHang(null, htmlClass, LaTraHang: false)).ToList();
        Assert.True(TraHangParser.NghiSaiTabTheoDuLieu(threeCancels));
        var eightOfTen = Enumerable.Range(0, 8).Select(_ => new DongTraHang(null, htmlClass, LaTraHang: false))
            .Concat(Enumerable.Range(0, 2).Select(_ => new DongTraHang(null, htmlClass, LaTraHang: true))).ToList();
        Assert.True(TraHangParser.NghiSaiTabTheoDuLieu(eightOfTen));
        var sevenOfTen = Enumerable.Range(0, 7).Select(_ => new DongTraHang(null, htmlClass, LaTraHang: false))
            .Concat(Enumerable.Range(0, 3).Select(_ => new DongTraHang(null, htmlClass, LaTraHang: true))).ToList();
        Assert.False(TraHangParser.NghiSaiTabTheoDuLieu(sevenOfTen));
        Assert.False(TraHangParser.NghiSaiTabTheoDuLieu([]));

        // Duplicate order_sn keeps newest (first row)
        var dup = TraHangParser.GhepCap(
        [
            new DongTraHang(null, """<div class="order-id"><span class="id-content">260810DUP1</span></div><div class="return-id"><span class="id-content">260814NEW</span></div>""", true),
            new DongTraHang(null, """<div class="order-id"><span class="id-content">260810DUP1</span></div><div class="return-id"><span class="id-content">260810OLD</span></div>""", true),
        ]);
        Assert.Single(dup.Cap);
        Assert.Equal("260814NEW", dup.Cap[0].MaYeuCau);
        Assert.Single(dup.TrungMaDon!);

        // LocTheoCuaSo: does NOT break on old row, keeps unparseable date
        var loc = TraHangParser.LocTheoCuaSo(
        [
            new YeuCauTraHang("SN1", "260701OLD"),    // > 20d old -> dropped, MUST NOT stop loop
            new YeuCauTraHang("SN2", "260810FRESH"),  // within 20d -> kept
            new YeuCauTraHang("SN3", "BADCODE"),      // unparseable -> kept
        ], new DateTime(2026, 8, 15), TraHangParser.SoNgayCuaSoTraHang);
        Assert.Equal(1, loc.BoQuaViCu);
        Assert.Equal(1, loc.GiuViKhongRoNgay);
        Assert.Equal(["260810FRESH", "BADCODE"], loc.GiuLai.Select(x => x.MaYeuCau).ToList());
    }

    [Fact]
    public async Task ReturnCheck_CommitWatermark_NoFk_LinksOrders_AndBumpsHubPushGen()
    {
        using var hubClient = new HubSyncClient();
        var mgr = new OrdersSidecarManager(_db, hubClient, () => _fixedNow);

        // Insert only one order (SN_EXIST); SN_ORPHAN has NO row in orders (must still save to return_codes!).
        await mgr.PersistSyncAsync(new OrdersPersistSyncRequest(
            ProfileId: 1,
            ShopId: "200",
            ShopRowKey: "rk-200",
            ShopLogin: "shop200",
            OnlyNewPrepare: false,
            Rows: [new OrderRowInput(OrderSn: "SN_EXIST", Status: "Đã giao")]));

        // Simulate SN_EXIST already pushed to Hub
        _db.GetOrdersForHubPush(limit: 10);
        Assert.Equal(1, _db.MarkOrdersHubSynced(["SN_EXIST"], _fixedNow));

        // 1. Complete check sets watermark = 10, clears con_sot
        var commit1 = mgr.CommitReturnCheck(new OrdersCommitReturnCheckRequest(
            ShopKey: "rk-200",
            ProfileId: 1,
            ShopId: "200",
            ShopRowKey: "rk-200",
            ShopLogin: "shop200",
            TotalCount: 10,
            PagesRead: 1,
            DocDuSau: true,
            Rows:
            [
                new ReturnRowInput(OrderSn: "SN_EXIST", ReturnCode: "260814RET1", Status: "Đang xử lý", LaTraHang: true),
                new ReturnRowInput(OrderSn: "SN_ORPHAN", ReturnCode: "260813RET2", Status: "Đã hoàn tiền", LaTraHang: true),
            ]));

        Assert.True(commit1.Committed);
        Assert.False(commit1.Skipped);
        Assert.Equal(2, commit1.InsertedReturnCodes);
        Assert.Equal(1, commit1.MatchedOrdersCount);
        Assert.False(commit1.ConSot);
        Assert.Equal(10, commit1.LastReturnCount);

        // Linking bumped hub_push_gen and cleared hub_synced_at
        var linked = _db.QueryOrders(new OrdersQueryRequest(Search: "SN_EXIST")).Orders.Single();
        Assert.Equal("260814RET1", linked.ReturnRequestCode);
        Assert.Null(linked.HubSyncedAt);
        Assert.Equal(1, linked.HubPushGen);

        // Orphan return code exists independently in return_codes
        var returnList = mgr.ListReturnCodes(new OrdersListReturnCodesRequest(ShopId: "200"));
        Assert.Equal(2, returnList.Total);

        // 2. Incomplete check keeps last_return_count = 10 and sets con_sot = true + sot_ly_do
        var commit2 = mgr.CommitReturnCheck(new OrdersCommitReturnCheckRequest(
            ShopKey: "rk-200",
            TotalCount: 99,
            PagesRead: TraHangParser.TranTrangTraHang,
            DocDuSau: false,
            Rows: []));
        Assert.True(commit2.Committed);
        Assert.True(commit2.ConSot);
        Assert.Equal("tran", commit2.SotLyDo);
        Assert.Equal(10, commit2.LastReturnCount);

        // 3. evalReturnPage triggers shouldContinue=true even with 0 unknown codes while con_sot is true!
        var eval = mgr.EvalReturnPage(new OrdersEvalReturnPageRequest(
            ShopKey: "rk-200",
            TotalCount: 10,
            Rows: [new ReturnRowInput(OrderSn: "SN_EXIST", ReturnCode: "260814RET1", LaTraHang: true)]));
        Assert.Equal("unchanged", eval.Decision);
        Assert.Equal(0, eval.UnknownCount);
        Assert.True(eval.ShouldContinue);

        // 4. Subsequent complete check clears con_sot and updates watermark
        var commit3 = mgr.CommitReturnCheck(new OrdersCommitReturnCheckRequest(
            ShopKey: "rk-200",
            TotalCount: 12,
            PagesRead: 2,
            DocDuSau: true,
            Rows: []));
        Assert.False(commit3.ConSot);
        Assert.Null(commit3.SotLyDo);
        Assert.Equal(12, commit3.LastReturnCount);

        // Also confirm RawText + DateText aliases parse cleanly through evalReturnPage and commitReturnCheck
        var rawHtml = """<div class="order-id"><span class="id-content">260814RAW1</span></div><div class="return-id"><span class="id-content">260815RCRAW</span></div>""";
        var evalRaw = mgr.EvalReturnPage(new OrdersEvalReturnPageRequest(
            ShopKey: "rk-200",
            TotalCount: 13,
            Rows: [new ReturnRowInput(RawText: rawHtml, DateText: "2026-08-15", LaTraHang: true)]));
        Assert.Equal(1, evalRaw.ValidRowCount);
        Assert.Single(evalRaw.ParsedRows);
        Assert.Equal("260815RCRAW", evalRaw.ParsedRows[0].ReturnCode);
        Assert.Equal("2026-08-15", evalRaw.ParsedRows[0].RequestDate);

        var commitRaw = mgr.CommitReturnCheck(new OrdersCommitReturnCheckRequest(
            ShopKey: "rk-200",
            ShopId: "200",
            ShopRowKey: "rk-200",
            TotalCount: 13,
            PagesRead: 1,
            DocDuSau: true,
            Rows: [new ReturnRowInput(RawText: rawHtml, DateText: "2026-08-15", LaTraHang: true)]));
        Assert.Equal(1, commitRaw.InsertedReturnCodes);
        Assert.Null(commitRaw.SotLyDo);
        var savedRaw = mgr.ListReturnCodes(new OrdersListReturnCodesRequest(ShopId: "200", Search: "260815RCRAW")).Items.Single();
        Assert.Equal(200L, savedRaw.ShopId);
        Assert.Equal("2026-08-15", savedRaw.RequestDate);
    }

    [Fact]
    public async Task HubPush_ShopVisit_Stats_ShopStates_ExportCsv_AndRpcRoundTrip()
    {
        var requests = new List<(string Path, string Body)>();
        using var handler = new StubHandler(async req =>
        {
            var body = req.Content is null ? string.Empty : await req.Content.ReadAsStringAsync();
            requests.Add((req.RequestUri!.AbsolutePath, body));

            return req.RequestUri.AbsolutePath switch
            {
                HubRoutes.OrdersPush => JsonResp(HttpStatusCode.OK, """{"added":1,"updated":0}"""),
                HubRoutes.ProductsMarkSoldBySku => JsonResp(HttpStatusCode.OK, """{"count":1}"""),
                HubRoutes.OrdersShopVisit => JsonResp(HttpStatusCode.OK, """{"ok":true}"""),
                _ => JsonResp(HttpStatusCode.NotFound, """{"error":"not-found"}"""),
            };
        });

        using var http = new HttpClient(handler);
        using var hubClient = new HubSyncClient(http);
        var dispatcher = new SidecarDispatcher(_db, hubClient, ordersManager: new OrdersSidecarManager(_db, hubClient, () => _fixedNow));

        // First insert without Hub configured so order is queued
        var persistLocal = await CallAsync(dispatcher, 1, "orders.persistSync", new
        {
            profileId = 1,
            shopId = "300",
            shopRowKey = "rk-300",
            shopName = "Shop 300",
            shopLogin = "shop300",
            onlyNewPrepare = true,
            rows = new[]
            {
                new
                {
                    orderSn = "260815RPC01",
                    shopeeOrderId = "9001",
                    status = "Chờ lấy hàng",
                    buyerName = "Nguyễn Văn A",
                    itemsSummary = "Áo thun cổ tròn AT99",
                    totalAmountText = "₫200.000",
                    items = new[] { new { name = "Áo thun cổ tròn AT99", variation = "Đen,M", amount = "1", image = "" } },
                },
            },
        });
        Assert.Equal(1, persistLocal.GetProperty("insertedCount").GetInt32());
        Assert.False(persistLocal.GetProperty("hubPushAttempted").GetBoolean());

        // Transition to delivered so sold count retry triggers
        await CallAsync(dispatcher, 2, "orders.persistSync", new
        {
            profileId = 1,
            shopId = "300",
            shopRowKey = "rk-300",
            shopLogin = "shop300",
            onlyNewPrepare = false,
            rows = new[]
            {
                new
                {
                    orderSn = "260815RPC01",
                    status = "Đã giao",
                    itemsSummary = "Áo thun cổ tròn AT99",
                },
            },
        });

        // Now configure Hub and call pushPendingToHub
        _db.SaveHubConfig(new HubConfigSaveInput("https://hub.test", "tok-orders", false, "M-ORD", false));
        var pushRes = await CallAsync(dispatcher, 3, "orders.pushPendingToHub", new { limit = 50 });
        Assert.Equal(1, pushRes.GetProperty("attempted").GetInt32());
        Assert.Equal(1, pushRes.GetProperty("pushed").GetInt32());
        Assert.Equal(0, pushRes.GetProperty("failed").GetInt32());
        Assert.Equal(1, pushRes.GetProperty("soldMarked").GetInt32());
        Assert.Contains(requests, r => r.Path == HubRoutes.OrdersPush);
        Assert.Contains(requests, r => r.Path == HubRoutes.ProductsMarkSoldBySku);

        // reportShopVisit
        var visitRes = await CallAsync(dispatcher, 4, "orders.reportShopVisit", new
        {
            shopId = "300",
            shopRowKey = "rk-300",
            shopName = "Shop 300",
            shopLogin = "shop300",
            ok = true,
        });
        Assert.True(visitRes.GetProperty("reported").GetBoolean());
        Assert.Equal(200, visitRes.GetProperty("statusCode").GetInt32());

        // getStats, listShopStates, prepareFinals, getReturnCheckState, evalReturnPage, commitReturnCheck, query, listReturnCodes
        var stats = await CallAsync(dispatcher, 5, "orders.getStats", new { profileId = 1, shopId = "300" });
        Assert.Equal(1, stats.GetProperty("totalOrders").GetInt32());
        Assert.Equal(1, stats.GetProperty("deliveredCount").GetInt32());
        Assert.Equal(0, stats.GetProperty("pendingHubPushCount").GetInt32());

        var states = await CallAsync(dispatcher, 6, "orders.listShopStates", new { profileId = 1 });
        var state0 = states.GetProperty("states")[0];
        Assert.Equal(300L, state0.GetProperty("shopId").GetInt64());
        Assert.Equal(JsonValueKind.Null, state0.GetProperty("sotLyDo").ValueKind);

        var prepFinals = await CallAsync(dispatcher, 7, "orders.prepareFinals", new
        {
            shopId = "300",
            rows = new[] { new { orderSn = "260815NEWP", shopeeOrderId = "9002", status = "Chuẩn bị hàng" } },
        });
        Assert.Equal(1, prepFinals.GetProperty("primaryCount").GetInt32());

        var retState = await CallAsync(dispatcher, 8, "orders.getReturnCheckState", new { shopRowKey = "rk-300" });
        Assert.Equal("rk-300", retState.GetProperty("shopKey").GetString());
        Assert.Equal(JsonValueKind.Null, retState.GetProperty("sotLyDo").ValueKind);
        Assert.Equal(10, retState.GetProperty("maxPages").GetInt32());
        Assert.Equal(200, retState.GetProperty("maxRows").GetInt32());
        Assert.Equal(20, retState.GetProperty("windowDays").GetInt32());

        var eval = await CallAsync(dispatcher, 9, "orders.evalReturnPage", new
        {
            shopKey = "rk-300",
            totalCount = 1,
            rows = new[] { new { orderSn = "260815RPC01", returnCode = "260815RC01", laTraHang = true } },
        });
        Assert.Equal("first_run", eval.GetProperty("decision").GetString());
        Assert.Equal(1, eval.GetProperty("unknownCount").GetInt32());

        var commit = await CallAsync(dispatcher, 10, "orders.commitReturnCheck", new
        {
            shopKey = "rk-300",
            shopId = "300",
            shopRowKey = "rk-300",
            totalCount = 1,
            pagesRead = 1,
            docDuSau = true,
            rows = new[] { new { orderSn = "260815RPC01", returnCode = "260815RC01", laTraHang = true } },
        });
        Assert.True(commit.GetProperty("committed").GetBoolean());
        Assert.Equal(JsonValueKind.Null, commit.GetProperty("sotLyDo").ValueKind);

        var retCodes = await CallAsync(dispatcher, 11, "orders.listReturnCodes", new { shopId = "300" });
        Assert.Equal(1, retCodes.GetProperty("total").GetInt32());
        Assert.Equal(300L, retCodes.GetProperty("items")[0].GetProperty("shopId").GetInt64());

        var query = await CallAsync(dispatcher, 12, "orders.query", new { shopId = "300", statusFilter = "has_return" });
        Assert.Equal(1, query.GetProperty("total").GetInt32());
        Assert.Equal(300L, query.GetProperty("orders")[0].GetProperty("shopId").GetInt64());
        Assert.Equal("260815RC01", query.GetProperty("orders")[0].GetProperty("returnRequestCode").GetString());

        // exportCsv (UTF-8 with BOM + Vietnamese header)
        var csvPath = Path.Combine(_tempDir, "exports", "orders.csv");
        var export = await CallAsync(dispatcher, 13, "orders.exportCsv", new { filePath = csvPath, shopId = "300" });
        Assert.Equal(1, export.GetProperty("rowCount").GetInt32());
        var bytes = File.ReadAllBytes(csvPath);
        Assert.True(bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF);
        var csvText = Encoding.UTF8.GetString(bytes, 3, bytes.Length - 3);
        Assert.Contains("Mã đơn hàng", csvText);
        Assert.Contains("260815RPC01", csvText);
        Assert.Contains("Nguyễn Văn A", csvText);
        Assert.Contains("260815RC01", csvText);
    }

    [Fact]
    public async Task ListReturnCodes_And_GetStats_ScopeStrictlyByProfileId_ViaStateOrDiscoveredShops()
    {
        var p1 = _db.SaveProfile(new ProfileSaveInput(null, "Acc 1", "orders", "subaccount"));
        var p2 = _db.SaveProfile(new ProfileSaveInput(null, "Acc 2", "orders", "subaccount"));

        _db.AddManualShop(new AddManualShopInput(p1.Id, "p1_ds_login", "P1 DS Shop", 102));
        _db.AddManualShop(new AddManualShopInput(p1.Id, "p1_id_login", "P1 Id Shop", 103));
        _db.AddManualShop(new AddManualShopInput(p1.Id, "p1_login_only", "P1 Login Shop", null));
        _db.AddManualShop(new AddManualShopInput(p2.Id, "p2_ds_login", "P2 DS Shop", 202));

        using var http = new HttpClient(new StubHandler(_ => Task.FromResult(JsonResp(HttpStatusCode.OK, "{}"))));
        using var hubClient = new HubSyncClient(http);
        var ordersManager = new OrdersSidecarManager(_db, hubClient, () => _fixedNow);
        var dispatcher = new SidecarDispatcher(_db, hubClient, ordersManager: ordersManager);

        // Profile 1 return code linked via orders_shop_return_state
        ordersManager.CommitReturnCheck(new OrdersCommitReturnCheckRequest(
            ShopKey: "rk-p1-state",
            ProfileId: p1.Id,
            ShopId: "101",
            ShopRowKey: "rk-p1-state",
            ShopName: "P1 State Shop",
            ShopLogin: "p1_state",
            TotalCount: 1,
            PagesRead: 1,
            DocDuSau: true,
            Rows: [new ReturnRowInput(OrderSn: "260815P101", ReturnCode: "RC_P1_STATE", LaTraHang: true)]));

        // Profile 1 return codes linked ONLY via discovered_shops (ProfileId = null on state)
        ordersManager.CommitReturnCheck(new OrdersCommitReturnCheckRequest(
            ShopKey: "rk-p1-ds-rowkey",
            ProfileId: null,
            ShopId: null,
            ShopRowKey: "p1_ds_login",
            ShopName: "P1 DS Shop",
            ShopLogin: null,
            TotalCount: 1,
            PagesRead: 1,
            DocDuSau: true,
            Rows: [new ReturnRowInput(OrderSn: "260815P102", ReturnCode: "RC_P1_DS_ROWKEY", LaTraHang: true)]));

        ordersManager.CommitReturnCheck(new OrdersCommitReturnCheckRequest(
            ShopKey: "rk-p1-ds-id",
            ProfileId: null,
            ShopId: "103",
            ShopRowKey: "other-rk-103",
            ShopName: "P1 Id Shop",
            ShopLogin: null,
            TotalCount: 1,
            PagesRead: 1,
            DocDuSau: true,
            Rows: [new ReturnRowInput(OrderSn: "260815P103", ReturnCode: "RC_P1_DS_ID", LaTraHang: true)]));

        ordersManager.CommitReturnCheck(new OrdersCommitReturnCheckRequest(
            ShopKey: "rk-p1-ds-login",
            ProfileId: null,
            ShopId: null,
            ShopRowKey: "other-rk-login",
            ShopName: "P1 Login Shop",
            ShopLogin: "  P1_LOGIN_ONLY ",
            TotalCount: 1,
            PagesRead: 1,
            DocDuSau: true,
            Rows: [new ReturnRowInput(OrderSn: "260815P104", ReturnCode: "RC_P1_DS_LOGIN", LaTraHang: true)]));

        // Profile 2 return codes (one via state, one via discovered_shops)
        ordersManager.CommitReturnCheck(new OrdersCommitReturnCheckRequest(
            ShopKey: "rk-p2-state",
            ProfileId: p2.Id,
            ShopId: "201",
            ShopRowKey: "rk-p2-state",
            ShopName: "P2 State Shop",
            ShopLogin: "p2_state",
            TotalCount: 1,
            PagesRead: 1,
            DocDuSau: true,
            Rows: [new ReturnRowInput(OrderSn: "260815P201", ReturnCode: "RC_P2_STATE", LaTraHang: true)]));

        ordersManager.CommitReturnCheck(new OrdersCommitReturnCheckRequest(
            ShopKey: "rk-p2-ds",
            ProfileId: null,
            ShopId: "202",
            ShopRowKey: "p2_ds_login",
            ShopName: "P2 DS Shop",
            ShopLogin: "p2_ds_login",
            TotalCount: 1,
            PagesRead: 1,
            DocDuSau: true,
            Rows: [new ReturnRowInput(OrderSn: "260815P202", ReturnCode: "RC_P2_DS", LaTraHang: true)]));

        var p1List = ordersManager.ListReturnCodes(new OrdersListReturnCodesRequest(ProfileId: p1.Id));
        Assert.Equal(4, p1List.Total);
        Assert.Equal(
            ["RC_P1_DS_ID", "RC_P1_DS_LOGIN", "RC_P1_DS_ROWKEY", "RC_P1_STATE"],
            p1List.Items.Select(x => x.ReturnCode).OrderBy(x => x, StringComparer.Ordinal).ToList());

        var p1Stats = ordersManager.GetStats(new OrdersGetStatsRequest(ProfileId: p1.Id));
        Assert.Equal(4, p1Stats.ReturnCodesCount);

        var p2List = ordersManager.ListReturnCodes(new OrdersListReturnCodesRequest(ProfileId: p2.Id));
        Assert.Equal(2, p2List.Total);
        Assert.Equal(
            ["RC_P2_DS", "RC_P2_STATE"],
            p2List.Items.Select(x => x.ReturnCode).OrderBy(x => x, StringComparer.Ordinal).ToList());

        var p2Stats = ordersManager.GetStats(new OrdersGetStatsRequest(ProfileId: p2.Id));
        Assert.Equal(2, p2Stats.ReturnCodesCount);

        var allList = ordersManager.ListReturnCodes(new OrdersListReturnCodesRequest());
        Assert.Equal(6, allList.Total);

        var rpcP1 = await CallAsync(dispatcher, 20, "orders.listReturnCodes", new { profileId = p1.Id });
        Assert.Equal(4, rpcP1.GetProperty("total").GetInt32());
        var rpcCodes = rpcP1.GetProperty("items")
            .EnumerateArray()
            .Select(el => el.GetProperty("returnCode").GetString()!)
            .OrderBy(x => x, StringComparer.Ordinal)
            .ToList();
        Assert.Equal(["RC_P1_DS_ID", "RC_P1_DS_LOGIN", "RC_P1_DS_ROWKEY", "RC_P1_STATE"], rpcCodes);
    }

    [Fact]
    public void UpsertOrders_PreservesStatusCancelReasonAndDescription_WhenPartialRowPassesNull()
    {
        var ctx = new OrderSyncContext(ProfileId: null, ShopId: "901", ShopRowKey: "rk-901", ShopName: "Shop 901", ShopLogin: "shop901", Source: "list");
        var now = new DateTimeOffset(2026, 12, 25, 8, 0, 0, TimeSpan.Zero);

        var initial = MakeRow("261225PARTIAL1", "111", "Đã hủy") with
        {
            StatusDescription = "Người mua yêu cầu hủy",
            CancelReason = "Đổi ý",
            PreparedAt = "2026-12-25T14:30:00+07:00",
        };
        _db.UpsertOrders([initial], ctx, now);
        _db.MarkOrdersHubSynced(["261225PARTIAL1"], now);

        var partial = MakeRow("261225PARTIAL1", "111", status: null!) with
        {
            Status = null,
            StatusDescription = null,
            CancelReason = null,
            BuyerName = "buyer_updated",
        };
        _db.UpsertOrders([partial], ctx, now.AddMinutes(5));

        var res = _db.QueryOrders(new OrdersQueryRequest(Search: "261225PARTIAL1"));
        var row = Assert.Single(res.Orders);
        Assert.Equal("Đã hủy", row.Status);
        Assert.Equal("Người mua yêu cầu hủy", row.StatusDescription);
        Assert.Equal("Đổi ý", row.CancelReason);
        Assert.Equal("buyer_updated", row.BuyerName);
        Assert.Equal("2026-12-25T07:30:00.0000000+00:00", row.PreparedAt);
        Assert.NotNull(row.HubSyncedAt);
    }

    private static NormalizedOrderRow MakeRow(string sn, string shopeeOrderId, string status, long? finalAmount = null) =>
        new(
            OrderSn: sn,
            ShopeeOrderId: shopeeOrderId,
            Status: status,
            StatusDescription: null,
            CancelReason: null,
            PaymentMethod: null,
            Channel: null,
            ShippingCarrier: null,
            TrackingNumber: null,
            BuyerName: null,
            TotalAmount: null,
            TotalAmountText: null,
            FinalAmount: finalAmount,
            FinalAmountText: null,
            ShipByDate: null,
            ShipByDateText: null,
            ItemsJson: "[]",
            ItemCount: 0,
            ItemsSummary: null,
            Sku: null,
            ReturnRequestCode: null,
            PreparedAt: null);

    private static async Task<JsonElement> CallAsync(SidecarDispatcher dispatcher, int id, string method, object? @params = null)
    {
        var req = @params is null
            ? JsonSerializer.Serialize(new { jsonrpc = "2.0", id, method }, SidecarJson.Options)
            : JsonSerializer.Serialize(new { jsonrpc = "2.0", id, method, @params }, SidecarJson.Options);

        var line = await dispatcher.DispatchLineAsync(req);
        using var doc = JsonDocument.Parse(line);
        var root = doc.RootElement;
        Assert.False(root.TryGetProperty("error", out _), $"Unexpected RPC error for {method}: {line}");
        return root.GetProperty("result").Clone();
    }

    private static HttpResponseMessage JsonResp(HttpStatusCode status, string json) =>
        new(status) { Content = new StringContent(json, Encoding.UTF8, "application/json") };

    private sealed class StubHandler(Func<HttpRequestMessage, Task<HttpResponseMessage>> responder) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            => responder(request);
    }
}
