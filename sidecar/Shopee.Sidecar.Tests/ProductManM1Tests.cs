using System.Net;
using System.Text;
using System.Text.Json;
using ClosedXML.Excel;
using Microsoft.Data.Sqlite;
using Shopee.Sidecar.Data;
using Shopee.Sidecar.Hub;
using Shopee.Sidecar.ProductMan;
using Shopee.Sidecar.Rpc;
using Xunit;

namespace Shopee.Sidecar.Tests;

public sealed class ProductManM1Tests
{
    private static readonly DateTimeOffset Now = new(2026, 12, 23, 9, 0, 0, TimeSpan.Zero);

    [Fact]
    public void LocSpKhongBanDuoc_FiltersUnsoldBoundariesAndCountsExcluded()
    {
        var synced = Now.AddHours(-1);
        var products = new[]
        {
            MakeProduct(1, "live", firstSeen: Now.AddDays(-30)),                    // boundary N days -> IN
            MakeProduct(2, "live", firstSeen: Now.AddDays(-30).AddSeconds(1)),      // too new -> OUT
            MakeProduct(3, "live", firstSeen: Now.AddDays(-60)),                    // sold exactly N days ago -> OUT
            MakeProduct(4, "live", firstSeen: Now.AddDays(-60)),                    // sold N days + 1s ago -> IN
            MakeProduct(5, "live", firstSeen: Now.AddDays(-60)),                    // noSku -> OUT, counted
            MakeProduct(6, "live", firstSeen: Now.AddDays(-60)),                    // nameSkuMismatch -> OUT, counted
            MakeProduct(7, "live", firstSeen: Now.AddDays(-60)),                    // sold unknown time -> OUT, counted
            MakeProduct(8, "draft", firstSeen: Now.AddDays(-90)),                   // not live -> ignored
            MakeProduct(9, "live", firstSeen: Now.AddDays(-90), goneAt: synced),    // gone -> ignored
            MakeProduct(10, "live", firstSeen: null),                               // missing firstSeen -> OUT
            MakeProduct(11, "live", firstSeen: Now.AddDays(-60)),                   // missing sale entry -> OUT
        };

        var sales = new Dictionary<long, SellerShopSaleItem>
        {
            [1] = new(1, null, 0),
            [2] = new(2, null, 0),
            [3] = new(3, Now.AddDays(-30), 1),
            [4] = new(4, Now.AddDays(-30).AddSeconds(-1), 2),
            [5] = new(5, null, 0, NoSku: true),
            [6] = new(6, null, 0, NameSkuMismatch: true),
            [7] = new(7, null, 3, NoSku: false),
            [8] = new(8, null, 0),
            [9] = new(9, null, 0),
            [10] = new(10, null, 0),
        };

        var result = LocSpKhongBanDuoc.Loc(products, sales, soNgay: 30, bayGio: Now);

        Assert.Equal([1L, 4L], result.KhongBanDuoc.Select(p => p.ItemId).OrderBy(x => x).ToArray());
        Assert.Equal(9, result.DangHoatDong);
        Assert.Equal(1, result.KhongCoSku);
        Assert.Equal(1, result.CoDonKhongRoGio);
        Assert.Equal(1, result.TenKhongChuaDungSku);
    }

    [Fact]
    public void LocSpKhongBanDuoc_ReportsAllDataWarningsAndCleanCase()
    {
        var clean = new SellerShopSalesResponse(
            OrdersShopId: 10,
            OrdersFrom: Now.AddDays(-60),
            Items: [],
            OrdersTo: Now.AddHours(-6),
            LastPushAt: Now.AddHours(-2),
            LongestGap: new SellerShopOrderGap(Now.AddDays(-10), Now.AddDays(-6)),
            Match: new SellerShopOrderMatch(OrdersConsidered: 25, OrdersWithSku: 24, OrdersMatched: 20),
            WindowDays: 30,
            OrdersShopUsername: "orders_clean",
            OtherLinkedShops: []);

        Assert.Empty(LocSpKhongBanDuoc.CanhBaoDuLieuCoLoai(clean, 30, Now, "Shop A"));

        var bad = new SellerShopSalesResponse(
            OrdersShopId: 10,
            OrdersFrom: Now.AddDays(-10),                                               // coverage
            Items: [],
            OrdersTo: Now.AddDays(-10),                                                 // stale orders
            LastPushAt: Now.AddDays(-5),                                                // stale push
            LongestGap: new SellerShopOrderGap(Now.AddDays(-9), Now.AddDays(-1)),       // order gap
            Match: new SellerShopOrderMatch(OrdersConsidered: 5, OrdersWithSku: 5, OrdersMatched: 0), // low match (0/5 + too few)
            WindowDays: 30,
            OrdersShopUsername: "orders_bad",
            OtherLinkedShops: [new SellerShopRef(999, "Shop B")]);                      // shared orders shop

        var warnings = LocSpKhongBanDuoc.CanhBaoDuLieuCoLoai(bad, 30, Now, "Shop A");
        var kinds = warnings.Select(w => LocSpKhongBanDuoc.ToWarningKind(w.Loai)).Distinct().ToList();

        Assert.Contains(SellerShopDeleteWarningKinds.Coverage, kinds);
        Assert.Contains(SellerShopDeleteWarningKinds.StalePush, kinds);
        Assert.Contains(SellerShopDeleteWarningKinds.StaleOrders, kinds);
        Assert.Contains(SellerShopDeleteWarningKinds.OrderGap, kinds);
        Assert.Contains(SellerShopDeleteWarningKinds.LowMatch, kinds);
        Assert.Contains(SellerShopDeleteWarningKinds.SharedOrdersShop, kinds);
        Assert.Contains(warnings, w => w.Chu.Contains("Shop B"));

        var noOrders = clean with { Match = new SellerShopOrderMatch(0, 0, 0) };
        var noOrderWarnings = LocSpKhongBanDuoc.CanhBaoDuLieuCoLoai(noOrders, 30, Now);
        Assert.Contains(noOrderWarnings, w => w.Loai == LoaiCanhBaoDuLieu.KhongCoDonTrongCuaSo);

        var mismatchedWindow = clean with { WindowDays = 14 };
        var mismatchWarnings = LocSpKhongBanDuoc.CanhBaoDuLieuCoLoai(mismatchedWindow, 30, Now);
        Assert.Contains(mismatchWarnings, w => w.Loai == LoaiCanhBaoDuLieu.ChuaKiemDuoc);
    }

    [Fact]
    public void GoiYShopCheckDon_MatchesNormalizedNameOrUsername()
    {
        var candidates = new[]
        {
            new SellerShopOrdersShop(1, "Other Shop", "other"),
            new SellerShopOrdersShop(2, "  My   Shop ", "ms_login"),
            new SellerShopOrdersShop(3, "Display Name", "my shop"),
        };

        var matches = GoiYShopCheckDon.GoiY("my shop", candidates);
        Assert.Equal([2L, 3L], matches.Select(m => m.Id).ToArray());
        Assert.Empty(GoiYShopCheckDon.GoiY("   ", candidates));
    }

    [Fact]
    public void LuoiShopeeXlsx_WritesTextIdsSplitsViolationReasonAndConditionalMaxPrice()
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "pm-m1-xlsx-" + Guid.NewGuid().ToString("N"));
        try
        {
            var rawPath = Path.Combine(tempDir, "nested", "export_file.xls");
            var cols = new ExportGridColumnsDto(
                Status: true,
                ViolationCompact: true,
                ViolationDetail: true,
                Price: true,
                Stock: true,
                Sales: true,
                Created: true,
                Modified: true);

            var rows = new[]
            {
                new ExportGridRowDto(
                    ItemId: 461234567890123L,
                    Name: "Sản phẩm thử nghiệm",
                    Sku: "001234567890123456",
                    SourceItemId: "0099887766",
                    DuplicateText: "Trùng x2",
                    StatusText: "Vi phạm",
                    ViolationCompact: "Tạm khoá · Hàng giả",
                    ViolationTypeText: "Tạm khoá",
                    ViolationKindText: "Hàng giả",
                    ViolationReason: "Lý do ngắn\nHướng dẫn chi tiết sửa SP",
                    ViolationDeadline: Now.AddDays(7),
                    PriceMin: 100000,
                    PriceMax: 150000,
                    Stock: 12,
                    FirstSeenAt: Now.AddDays(-45),
                    LastSoldAt: null,
                    LastSoldText: "Chưa có đơn",
                    OrderCount: 0,
                    CreatedAt: Now.AddDays(-60),
                    ModifiedAt: Now.AddDays(-2),
                    SyncedAt: Now),
            };

            var outPath = LuoiShopeeXlsx.Ghi(rawPath, rows, cols, "  Vi phạm: / ? * [tab] '  12345678901234567890");
            Assert.EndsWith(".xlsx", outPath, StringComparison.OrdinalIgnoreCase);
            Assert.True(File.Exists(outPath));

            using var wb = new XLWorkbook(outPath);
            var ws = wb.Worksheets.Single();
            Assert.True(ws.Name.Length <= 31);
            Assert.DoesNotContain("/", ws.Name);
            Assert.DoesNotContain(":", ws.Name);
            Assert.True(ws.AutoFilter.IsEnabled);

            var headers = Enumerable.Range(1, 30)
                .Select(c => ws.Cell(1, c).GetString())
                .TakeWhile(s => s.Length > 0)
                .ToList();

            Assert.Contains("Giá cao nhất", headers);
            Assert.Contains("Lý do vi phạm", headers);
            Assert.Contains("Hướng dẫn", headers);

            var itemIdCell = ws.Cell(2, headers.IndexOf("itemId mới") + 1);
            var skuCell = ws.Cell(2, headers.IndexOf("SKU") + 1);
            Assert.Equal("@", itemIdCell.Style.NumberFormat.Format);
            Assert.Equal("461234567890123", itemIdCell.GetString());
            Assert.Equal(XLDataType.Text, itemIdCell.DataType);
            Assert.Equal("@", skuCell.Style.NumberFormat.Format);
            Assert.Equal("001234567890123456", skuCell.GetString());
            Assert.Equal(XLDataType.Text, skuCell.DataType);

            var reasonVal = ws.Cell(2, headers.IndexOf("Lý do vi phạm") + 1).GetString();
            var detailVal = ws.Cell(2, headers.IndexOf("Hướng dẫn") + 1).GetString();
            Assert.Equal("Lý do ngắn", reasonVal);
            Assert.Equal("Hướng dẫn chi tiết sửa SP", detailVal);
            Assert.DoesNotContain("\n", reasonVal);

            // When min == max for all rows, "Giá cao nhất" is omitted.
            var samePriceCols = LuoiShopeeXlsx.CotCho(cols, coGiaKhacNhau: false);
            Assert.DoesNotContain(samePriceCols, c => c.TieuDe == "Giá cao nhất");

            var samePricePath = Path.Combine(tempDir, "same_price");
            var actualSamePricePath = LuoiShopeeXlsx.Ghi(
                samePricePath,
                [rows[0] with { PriceMax = 100000 }],
                cols,
                "");
            Assert.EndsWith(".xlsx", actualSamePricePath);
            using var wb2 = new XLWorkbook(actualSamePricePath);
            var ws2 = wb2.Worksheets.Single();
            Assert.Equal("SP Shopee", ws2.Name);
            var headers2 = Enumerable.Range(1, 30)
                .Select(c => ws2.Cell(1, c).GetString())
                .TakeWhile(s => s.Length > 0)
                .ToList();
            Assert.DoesNotContain("Giá cao nhất", headers2);
        }
        finally
        {
            if (Directory.Exists(tempDir))
            {
                Directory.Delete(tempDir, recursive: true);
            }
        }
    }

    [Fact]
    public async Task Dispatcher_HandlesHubSellerShopsPaginationSalesAndDeleteLifecycle()
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "pm-m1-rpc-" + Guid.NewGuid().ToString("N"));
        try
        {
            var db = new SidecarDb(tempDir);
            db.SaveHubConfig(new HubConfigSaveInput("https://hub.test/", "secret-token-never-log", false, "PC-01", true));

            var requests = new List<(HttpMethod Method, string PathAndQuery, string? Body)>();
            var salesMode = "linked";
            var pendingMode = "ok";
            var currentFound = false;

            using var handler = new StubHttpMessageHandler((req, body) =>
            {
                Assert.True(req.Headers.TryGetValues("X-Api-Token", out var toks) && toks.First() == "secret-token-never-log");
                Assert.True(req.Headers.TryGetValues("X-Machine-Id", out var mids) && mids.First() == "PC-01");
                var pq = req.RequestUri!.PathAndQuery;
                requests.Add((req.Method, pq, body));

                if (req.Method == HttpMethod.Get && pq == "/api/seller-shops/orders-shops")
                {
                    return JsonResponse(HttpStatusCode.OK, """
                        {"shops":[{"id":7,"name":"Orders 7","username":"orders_7","productCount":10,"productLimit":1000}]}
                        """);
                }

                if (req.Method == HttpMethod.Put && pq == "/api/seller-shops/101/orders-shop")
                {
                    return JsonResponse(HttpStatusCode.OK, """{"shopId":101,"ordersShopId":7}""");
                }

                if (req.Method == HttpMethod.Get && pq == "/api/seller-shops/101/delete-requests/unconfirmed")
                {
                    return JsonResponse(HttpStatusCode.NotFound, """{"error":"no-unconfirmed-delete-request"}""");
                }

                if (req.Method == HttpMethod.Get && pq == "/api/seller-shops")
                {
                    return JsonResponse(HttpStatusCode.OK, """
                        {"shops":[{"shopId":101,"name":"Shop 101","shopUserId":555,"lastSyncAt":"2026-12-23T08:00:00Z","lastCompleteStatuses":["live"],"counts":{"live":2},"goneCount":1,"duplicateSkuCount":0,"ordersShopId":7}]}
                        """);
                }

                if (req.Method == HttpMethod.Get && pq.StartsWith("/api/seller-shops/101/products?", StringComparison.Ordinal))
                {
                    if (pq.Contains("afterItemId=0", StringComparison.Ordinal))
                    {
                        return JsonResponse(HttpStatusCode.OK, """
                            {"items":[{"itemId":1001,"name":"SP 1","parentSku":"1001","status":"live","priceMin":10000,"priceMax":10000,"stock":5,"coverImage":null,"variations":null,"syncedAt":"2026-12-23T08:00:00Z","goneAt":null,"firstSeenAt":"2026-10-01T00:00:00Z"}],"nextAfterItemId":1001}
                            """);
                    }

                    return JsonResponse(HttpStatusCode.OK, """
                        {"items":[{"itemId":1002,"name":"SP 2","parentSku":"1002","status":"live","priceMin":20000,"priceMax":20000,"stock":3,"coverImage":null,"variations":null,"syncedAt":"2026-12-23T08:00:00Z","goneAt":null,"firstSeenAt":"2026-12-20T00:00:00Z"}],"nextAfterItemId":null}
                        """);
                }

                if (req.Method == HttpMethod.Get && pq.StartsWith("/api/seller-shops/101/sales", StringComparison.Ordinal))
                {
                    if (salesMode == "unlinked")
                    {
                        return JsonResponse(HttpStatusCode.Conflict, """{"error":"orders-shop-not-linked"}""");
                    }

                    var from = Now.AddDays(-90).ToString("O");
                    var to = Now.AddHours(-2).ToString("O");
                    var push = Now.AddHours(-1).ToString("O");
                    var gapFrom = Now.AddDays(-5).ToString("O");
                    var gapTo = Now.AddDays(-2).ToString("O");
                    return JsonResponse(HttpStatusCode.OK, $$"""
                        {
                          "ordersShopId": 7,
                          "ordersFrom": "{{from}}",
                          "ordersTo": "{{to}}",
                          "lastPushAt": "{{push}}",
                          "longestGap": {"from":"{{gapFrom}}","to":"{{gapTo}}"},
                          "match": {"ordersConsidered":25,"ordersWithSku":25,"ordersMatched":24},
                          "windowDays": 30,
                          "ordersShopUsername": "orders_7",
                          "otherLinkedShops": [],
                          "items": [
                            {"itemId":1001,"lastSoldAt":null,"orderCount":0,"noSku":false,"nameSkuMismatch":false},
                            {"itemId":1002,"lastSoldAt":null,"orderCount":0,"noSku":false,"nameSkuMismatch":false}
                          ]
                        }
                        """);
                }

                if (req.Method == HttpMethod.Post && pq == "/api/seller-shops/101/delete-requests")
                {
                    using var doc = JsonDocument.Parse(body!);
                    var mode = doc.RootElement.GetProperty("mode").GetString();
                    if (mode == "unsold" && doc.RootElement.GetProperty("days").GetInt32() == 30)
                    {
                        return JsonResponse(HttpStatusCode.Conflict, """
                            {"error":"sales-data-warning","warnings":[{"kind":"stale-orders","text":"Đơn mới nhất quá cũ"}]}
                            """);
                    }

                    currentFound = true;
                    return JsonResponse(HttpStatusCode.OK, """
                        {"requestId":42,"shopId":101,"status":"pending","createdAt":"2026-12-23T08:30:00Z","days":0,"requestedCount":1,"excludedCount":0,"finishedAt":null,"deletedCount":null,"notDeletedCount":null,"stopped":null,"message":null,"mode":"manual","confirmedCount":1,"autoDelete":true}
                        """);
                }

                if (req.Method == HttpMethod.Get && pq == "/api/seller-shops/101/delete-requests/current")
                {
                    if (!currentFound)
                    {
                        return JsonResponse(HttpStatusCode.NotFound, """{"error":"no-delete-request"}""");
                    }

                    return JsonResponse(HttpStatusCode.OK, """
                        {"requestId":42,"shopId":101,"status":"pending","createdAt":"2026-12-23T08:30:00Z","days":0,"requestedCount":1,"excludedCount":0,"finishedAt":null,"deletedCount":null,"notDeletedCount":null,"stopped":null,"message":null,"mode":"manual","confirmedCount":1,"autoDelete":true}
                        """);
                }

                if (req.Method == HttpMethod.Get && pq == "/api/seller-shops/101/delete-requests/pending")
                {
                    if (pendingMode == "404")
                    {
                        return JsonResponse(HttpStatusCode.NotFound, """{"error":"no-pending-delete-request"}""");
                    }

                    if (pendingMode == "409")
                    {
                        return JsonResponse(HttpStatusCode.Conflict, """
                            {"error":"sales-data-warning","warnings":[{"kind":"order-gap","text":"Khoảng trống 12 ngày"}]}
                            """);
                    }

                    return JsonResponse(HttpStatusCode.OK, """
                        {"requestId":42,"shopId":101,"createdAt":"2026-12-23T08:30:00Z","days":0,"mode":"manual","confirmedCount":1,"autoDelete":true,"items":[{"itemId":1001,"sku":"1001","name":"SP 1"}],"excluded":[]}
                        """);
                }

                if (req.Method == HttpMethod.Post && pq == "/api/seller-shops/101/delete-requests/42/claim")
                {
                    return JsonResponse(HttpStatusCode.OK, """{"executor":"shell:PC-01","claimUntil":"2026-12-23T09:30:00Z"}""");
                }

                if (req.Method == HttpMethod.Post && pq == "/api/seller-shops/101/delete-requests/42/result")
                {
                    return JsonResponse(HttpStatusCode.OK, """{"removed":1,"ignoredNotInRequest":0}""");
                }

                if (req.Method == HttpMethod.Delete && pq == "/api/seller-shops/101/delete-requests/42")
                {
                    return JsonResponse(HttpStatusCode.OK, """
                        {"requestId":42,"shopId":101,"status":"cancelled","createdAt":"2026-12-23T08:30:00Z","days":0,"requestedCount":1,"excludedCount":0,"finishedAt":"2026-12-23T09:00:00Z","deletedCount":0,"notDeletedCount":0,"stopped":false,"message":"cancelled","mode":"manual","confirmedCount":1,"autoDelete":true}
                        """);
                }

                if (req.Method == HttpMethod.Get && pq == "/api/seller-shops/pending-delete-requests")
                {
                    return JsonResponse(HttpStatusCode.NotFound, """{}""");
                }

                throw new InvalidOperationException($"Unexpected Hub call: {req.Method} {pq}");
            });

            using var http = new HttpClient(handler);
            using var hub = new HubSyncClient(http);
            var dispatcher = new SidecarDispatcher(db, hub);

            // pm.listOrdersShops & pm.setOrdersShop & pm.getDeleteUnconfirmed
            var ordersShopsJson = await dispatcher.DispatchLineAsync("""{"jsonrpc":"2.0","id":17,"method":"pm.listOrdersShops"}""");
            using (var doc = JsonDocument.Parse(ordersShopsJson))
            {
                Assert.Equal(7, doc.RootElement.GetProperty("result").GetProperty("shops")[0].GetProperty("id").GetInt64());
            }

            var setOrdersJson = await dispatcher.DispatchLineAsync("""{"jsonrpc":"2.0","id":18,"method":"pm.setOrdersShop","params":{"shopId":101,"ordersShopId":7}}""");
            using (var doc = JsonDocument.Parse(setOrdersJson))
            {
                Assert.Equal(7, doc.RootElement.GetProperty("result").GetProperty("ordersShopId").GetInt64());
            }

            var unconfirmedJson = await dispatcher.DispatchLineAsync("""{"jsonrpc":"2.0","id":19,"method":"pm.getDeleteUnconfirmed","params":{"shopId":101}}""");
            using (var doc = JsonDocument.Parse(unconfirmedJson))
            {
                Assert.False(doc.RootElement.GetProperty("result").GetProperty("found").GetBoolean());
            }

            // pm.listHubShops
            var shopsJson = await dispatcher.DispatchLineAsync("""{"jsonrpc":"2.0","id":1,"method":"pm.listHubShops"}""");
            using (var doc = JsonDocument.Parse(shopsJson))
            {
                var shop = doc.RootElement.GetProperty("result").GetProperty("shops")[0];
                Assert.Equal(101, shop.GetProperty("shopId").GetInt64());
                Assert.Equal(7, shop.GetProperty("ordersShopId").GetInt64());
                Assert.Equal(2, shop.GetProperty("counts").GetProperty("live").GetInt64());
            }

            // pm.listHubProducts (2-page pagination)
            var productsJson = await dispatcher.DispatchLineAsync("""{"jsonrpc":"2.0","id":2,"method":"pm.listHubProducts","params":{"shopId":101}}""");
            using (var doc = JsonDocument.Parse(productsJson))
            {
                var items = doc.RootElement.GetProperty("result").GetProperty("items");
                Assert.Equal(2, items.GetArrayLength());
                Assert.Equal(1001, items[0].GetProperty("itemId").GetInt64());
                Assert.Equal(1002, items[1].GetProperty("itemId").GetInt64());
            }

            // pm.getSales linked
            var salesJson = await dispatcher.DispatchLineAsync("""{"jsonrpc":"2.0","id":3,"method":"pm.getSales","params":{"shopId":101,"days":30,"shopName":"Shop 101"}}""");
            using (var doc = JsonDocument.Parse(salesJson))
            {
                var r = doc.RootElement.GetProperty("result");
                Assert.True(r.GetProperty("linked").GetBoolean());
                Assert.Equal(2, r.GetProperty("activeCount").GetInt32());
                Assert.Equal(1, r.GetProperty("unsoldItemIds").GetArrayLength());
                Assert.Equal(1001, r.GetProperty("unsoldItemIds")[0].GetInt64());
            }

            // pm.getSales unlinked (409)
            salesMode = "unlinked";
            var unlinkedJson = await dispatcher.DispatchLineAsync("""{"jsonrpc":"2.0","id":4,"method":"pm.getSales","params":{"shopId":101,"days":30}}""");
            using (var doc = JsonDocument.Parse(unlinkedJson))
            {
                var r = doc.RootElement.GetProperty("result");
                Assert.False(r.GetProperty("linked").GetBoolean());
                Assert.Equal(0, r.GetProperty("items").GetArrayLength());
                Assert.Equal(0, r.GetProperty("warnings").GetArrayLength());
            }

            // pm.getDeleteCurrent 404 -> found: false
            var current404 = await dispatcher.DispatchLineAsync("""{"jsonrpc":"2.0","id":5,"method":"pm.getDeleteCurrent","params":{"shopId":101}}""");
            using (var doc = JsonDocument.Parse(current404))
            {
                Assert.False(doc.RootElement.GetProperty("result").GetProperty("found").GetBoolean());
            }

            // pm.createDeleteRequest unsold -> 409 sales-data-warning error includes warning text
            var createBlocked = await dispatcher.DispatchLineAsync("""
                {"jsonrpc":"2.0","id":6,"method":"pm.createDeleteRequest","params":{"shopId":101,"itemIds":[1001],"days":30,"mode":"unsold","confirmedCount":1}}
                """);
            using (var doc = JsonDocument.Parse(createBlocked))
            {
                var errMsg = doc.RootElement.GetProperty("error").GetProperty("message").GetString();
                Assert.Contains("sales-data-warning", errMsg);
                Assert.Contains("Đơn mới nhất quá cũ", errMsg);
            }

            // pm.createDeleteRequest manual -> succeeds
            var createManual = await dispatcher.DispatchLineAsync("""
                {"jsonrpc":"2.0","id":7,"method":"pm.createDeleteRequest","params":{"shopId":101,"itemIds":[1001],"days":0,"mode":"manual","confirmedCount":1,"autoDelete":true}}
                """);
            using (var doc = JsonDocument.Parse(createManual))
            {
                var r = doc.RootElement.GetProperty("result");
                Assert.Equal(42, r.GetProperty("requestId").GetInt64());
                Assert.Equal("manual", r.GetProperty("mode").GetString());
                Assert.True(r.GetProperty("autoDelete").GetBoolean());
            }

            // pm.getDeleteCurrent found: true
            var currentOk = await dispatcher.DispatchLineAsync("""{"jsonrpc":"2.0","id":8,"method":"pm.getDeleteCurrent","params":{"shopId":101}}""");
            using (var doc = JsonDocument.Parse(currentOk))
            {
                Assert.True(doc.RootElement.GetProperty("result").GetProperty("found").GetBoolean());
                Assert.Equal(42, doc.RootElement.GetProperty("result").GetProperty("request").GetProperty("requestId").GetInt64());
            }

            // pm.getDeletePending 200 / 404 / 409
            var pendingOk = await dispatcher.DispatchLineAsync("""{"jsonrpc":"2.0","id":9,"method":"pm.getDeletePending","params":{"shopId":101}}""");
            using (var doc = JsonDocument.Parse(pendingOk))
            {
                var r = doc.RootElement.GetProperty("result");
                Assert.True(r.GetProperty("found").GetBoolean());
                Assert.Equal(1001, r.GetProperty("items")[0].GetProperty("itemId").GetInt64());
            }

            pendingMode = "404";
            var pending404 = await dispatcher.DispatchLineAsync("""{"jsonrpc":"2.0","id":10,"method":"pm.getDeletePending","params":{"shopId":101}}""");
            using (var doc = JsonDocument.Parse(pending404))
            {
                var r = doc.RootElement.GetProperty("result");
                Assert.False(r.GetProperty("found").GetBoolean());
                Assert.Equal("no-pending-delete-request", r.GetProperty("errorCode").GetString());
            }

            pendingMode = "409";
            var pending409 = await dispatcher.DispatchLineAsync("""{"jsonrpc":"2.0","id":11,"method":"pm.getDeletePending","params":{"shopId":101}}""");
            using (var doc = JsonDocument.Parse(pending409))
            {
                var r = doc.RootElement.GetProperty("result");
                Assert.False(r.GetProperty("found").GetBoolean());
                Assert.Equal("sales-data-warning", r.GetProperty("errorCode").GetString());
                Assert.Equal("order-gap", r.GetProperty("warnings")[0].GetProperty("kind").GetString());
                Assert.Equal("Khoảng trống 12 ngày", r.GetProperty("warnings")[0].GetProperty("text").GetString());
            }

            // pm.claimDeleteRequest
            var claimJson = await dispatcher.DispatchLineAsync("""
                {"jsonrpc":"2.0","id":12,"method":"pm.claimDeleteRequest","params":{"shopId":101,"requestId":42,"executor":"shell:PC-01","leaseMinutes":30}}
                """);
            using (var doc = JsonDocument.Parse(claimJson))
            {
                Assert.Equal("shell:PC-01", doc.RootElement.GetProperty("result").GetProperty("executor").GetString());
            }

            // pm.reportDeleteResult
            var resultJson = await dispatcher.DispatchLineAsync("""
                {"jsonrpc":"2.0","id":13,"method":"pm.reportDeleteResult","params":{"shopId":101,"requestId":42,"deletedItemIds":[1001],"notDeletedItemIds":[],"stopped":false,"verified":true,"executor":"shell:PC-01"}}
                """);
            using (var doc = JsonDocument.Parse(resultJson))
            {
                Assert.Equal(1, doc.RootElement.GetProperty("result").GetProperty("removed").GetInt32());
            }

            // pm.cancelDeleteRequest
            var cancelJson = await dispatcher.DispatchLineAsync("""
                {"jsonrpc":"2.0","id":14,"method":"pm.cancelDeleteRequest","params":{"shopId":101,"requestId":42}}
                """);
            using (var doc = JsonDocument.Parse(cancelJson))
            {
                Assert.Equal("cancelled", doc.RootElement.GetProperty("result").GetProperty("status").GetString());
            }

            // pm.listPendingDeleteRequests 404 -> empty list
            var pendingListJson = await dispatcher.DispatchLineAsync("""{"jsonrpc":"2.0","id":15,"method":"pm.listPendingDeleteRequests"}""");
            using (var doc = JsonDocument.Parse(pendingListJson))
            {
                Assert.Equal(0, doc.RootElement.GetProperty("result").GetProperty("requests").GetArrayLength());
            }

            // pm.exportGridXlsx
            var xlsxPath = Path.Combine(tempDir, "rpc-out");
            var exportJson = await dispatcher.DispatchLineAsync(JsonSerializer.Serialize(new
            {
                jsonrpc = "2.0",
                id = 16,
                method = "pm.exportGridXlsx",
                @params = new
                {
                    outputPath = xlsxPath,
                    shopName = "Shop 101",
                    filterLabel = "Tất cả",
                    columns = new
                    {
                        status = true,
                        violationCompact = false,
                        violationDetail = false,
                        price = true,
                        stock = true,
                        sales = false,
                        created = false,
                        modified = false,
                    },
                    rows = new[]
                    {
                        new { itemId = 1001L, name = "SP 1", sku = "00123", priceMin = 10000L, priceMax = 10000L, stock = 5L },
                    },
                },
            }));
            using (var doc = JsonDocument.Parse(exportJson))
            {
                var r = doc.RootElement.GetProperty("result");
                Assert.True(r.GetProperty("ok").GetBoolean());
                Assert.Equal(1, r.GetProperty("rowCount").GetInt32());
                Assert.True(File.Exists(r.GetProperty("filePath").GetString()));
            }
        }
        finally
        {
            SqliteConnection.ClearAllPools();
            if (Directory.Exists(tempDir))
            {
                Directory.Delete(tempDir, recursive: true);
            }
        }
    }

    [Fact]
    public async Task GetSellerShopProductsAsync_ThrowsOnRepeatingCursor()
    {
        using var handler = new StubHttpMessageHandler((_, _) =>
            JsonResponse(HttpStatusCode.OK, """{"items":[],"nextAfterItemId":100}"""));
        using var http = new HttpClient(handler);
        using var hub = new HubSyncClient(http);

        var ex = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            hub.GetSellerShopProductsAsync("https://hub.test", "tok", 101));
        Assert.Contains("non-advancing", ex.Message);
    }

    private static SellerShopProduct MakeProduct(long id, string status, DateTimeOffset? firstSeen, DateTimeOffset? goneAt = null)
        => new(
            ItemId: id,
            Name: $"Item {id}",
            ParentSku: id.ToString(),
            Status: status,
            PriceMin: 10000,
            PriceMax: 10000,
            Stock: 10,
            CoverImage: null,
            Variations: null,
            SyncedAt: Now,
            GoneAt: goneAt,
            FirstSeenAt: firstSeen);

    private static HttpResponseMessage JsonResponse(HttpStatusCode status, string json)
        => new(status)
        {
            Content = new StringContent(json, Encoding.UTF8, "application/json"),
        };

    private sealed class StubHttpMessageHandler(Func<HttpRequestMessage, string?, HttpResponseMessage> responder)
        : HttpMessageHandler
    {
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var body = request.Content is null
                ? null
                : await request.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
            return responder(request, body);
        }
    }
}
