using System.Net;
using System.Text;
using System.Text.Json;
using ClosedXML.Excel;
using Shopee.Core.Harvest;
using Shopee.Core.Scrape;
using Shopee.Sidecar.Data;
using Shopee.Sidecar.Harvest;
using Shopee.Sidecar.Hub;
using Shopee.Sidecar.Rpc;
using Xunit;

namespace Shopee.Sidecar.Tests;

public sealed class HarvestTests : IDisposable
{
    private readonly string _tempDir;
    private readonly SidecarDb _db;

    public HarvestTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "shopee-sidecar-harvest-tests-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
        _db = new SidecarDb(_tempDir);
    }

    public void Dispose()
    {
        Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
        try { Directory.Delete(_tempDir, recursive: true); } catch { }
    }

    private static string SamplePdpJson(
        long itemId = 123456,
        long shopId = 98765,
        string title = "Áo thun cotton",
        string? extraDataProps = null,
        string? videoJson = "null",
        string? tiersJson = """[{"name":"","options":[""]}]""")
    {
        var extra = string.IsNullOrEmpty(extraDataProps) ? "" : "," + extraDataProps;
        return $$$"""
        {
          "error": 0,
          "data": {
            "account": {"user_id": 111, "phone": "0900000000"},
            "shop_vouchers": [{"id": 1}],
            "top_banner": {"img": "x"},
            "coin_info": {"spend": 100},
            "price_breakdown": {"discount": 5},
            "button_group": [{"label": "Buy"}],
            "product_price": {
              "price": {"single_value": 15000000000},
              "final_price_info": {"voucher": 1},
              "final_price_vouchers": [{"code": "V"}]
            },
            "product_review": {"liked": true, "rating_star": 4.9},
            "product_shipping": {
              "delivery_address": {"address": "Secret 123", "lat": 10.5},
              "shipping_fee_info": {
                "ship_from_location": "TP. Hồ Chí Minh",
                "fee": 30000
              }
            },
            "product_images": {
              "images": ["vn-11134207-img00001", "vn-11134207-img00002"],
              "video": {{{videoJson}}}
            },
            "item": {
              "item_id": {{{itemId}}},
              "shop_id": {{{shopId}}},
              "title": "{{{title}}}",
              "brand_id": 42,
              "categories": [{"catid": 100}, {"catid": 200}],
              "price_min": 10000000000,
              "price_max": 20000000000,
              "price_before_discount": 0,
              "size_chart": "vn-11134207-size0001",
              "tier_variations": {{{tiersJson}}},
              "models": [
                {"model_id": 1, "name": "Đỏ", "price": 10000000000, "price_before_discount": 0, "extinfo": {"tier_index": [0]}},
                {"model_id": 2, "name": "Xanh", "price": 15000000000, "price_before_discount": 25000000000, "extinfo": {"tier_index": [1]}}
              ]
            }{{{extra}}}
          }
        }
        """;
    }

    // ── HarvestPayloadCleaner ─────────────────────────────────────────────────

    [Fact]
    public void PayloadCleaner_RedactsPrivacy_StripsVolatileAndInvalidText_DeterministicHash()
    {
        var raw1 = SamplePdpJson(title: "Áo\u0000 thun \uD83D ok \uD83D\uDE00 \\u0000 \\uD83D \\\\u0000");
        var clean1 = HarvestPayloadCleaner.Clean(raw1);

        using (var doc = JsonDocument.Parse(clean1))
        {
            var data = doc.RootElement.GetProperty("data");
            Assert.Empty(data.GetProperty("account").EnumerateObject());
            Assert.False(data.TryGetProperty("shop_vouchers", out _));
            Assert.False(data.TryGetProperty("top_banner", out _));
            Assert.False(data.TryGetProperty("coin_info", out _));
            Assert.False(data.TryGetProperty("price_breakdown", out _));
            Assert.False(data.TryGetProperty("button_group", out _));

            var price = data.GetProperty("product_price");
            Assert.False(price.TryGetProperty("final_price_info", out _));
            Assert.False(price.TryGetProperty("final_price_vouchers", out _));

            var review = data.GetProperty("product_review");
            Assert.False(review.TryGetProperty("liked", out _));
            Assert.Equal(4.9, review.GetProperty("rating_star").GetDouble());

            var shipping = data.GetProperty("product_shipping");
            Assert.False(shipping.TryGetProperty("delivery_address", out _));
            var fee = shipping.GetProperty("shipping_fee_info");
            Assert.Single(fee.EnumerateObject());
            Assert.Equal("TP. Hồ Chí Minh", fee.GetProperty("ship_from_location").GetString());

            var title = data.GetProperty("item").GetProperty("title").GetString()!;
            Assert.DoesNotContain('\0', title);
            Assert.Contains("\uD83D\uDE00", title);
            Assert.Contains("\\u0000", title);
        }

        // Changing viewer-only blocks produces the exact same clean JSON and SHA-256 hash.
        var raw2 = SamplePdpJson(title: "Áo\0 thun \uDC00 ok \uD83D\uDE00 \\u0000 \\uDC00 \\\\u0000")
            .Replace("\"phone\": \"0900000000\"", "\"phone\": \"0999999999\"", StringComparison.Ordinal)
            .Replace("\"Secret 123\"", "\"Other Address\"", StringComparison.Ordinal)
            .Replace("\"fee\": 30000", "\"fee\": 99999", StringComparison.Ordinal);
        var clean2 = HarvestPayloadCleaner.Clean(raw2);

        Assert.Equal(clean1, clean2);
        var hash1 = HarvestPayloadCleaner.Hash(clean1);
        var hash2 = HarvestPayloadCleaner.Hash(clean2);
        Assert.Equal(64, hash1.Length);
        Assert.Equal(hash1, hash2);
        Assert.Equal(hash1, hash1.ToLowerInvariant());
    }

    [Fact]
    public void PayloadCleaner_RejectsDuplicateKeysAndMissingDataItem()
    {
        var dupJson = """{"data":{"item":{"item_id":1},"untouched":{"a":1,"a":2}}}""";
        Assert.Throws<HarvestItemRejectedException>(() => HarvestPayloadCleaner.Clean(dupJson));

        var missingItem = """{"error":0,"data":{"account":{}}}""";
        Assert.Throws<HarvestItemRejectedException>(() => HarvestPayloadCleaner.Clean(missingItem));

        Assert.Equal("a x b", HarvestPayloadCleaner.StripInvalidText("a\0\uD83D x \uDC00b"));
    }

    // ── ShopeePdpParser ───────────────────────────────────────────────────────

    [Fact]
    public void PdpParser_ParsesMicroVnd_DummyTierIgnored_VideoFallback()
    {
        var jsonWithPathVideo = SamplePdpJson(
            videoJson: """{"video_id":"api/v4/11110105/mms/vn-test.mp4","default_format":null,"formats":[]}""");
        var s1 = ShopeePdpParser.Parse(jsonWithPathVideo);

        Assert.Equal(123456, s1.ItemId);
        Assert.Equal(98765, s1.ShopId);
        Assert.Equal("Áo thun cotton", s1.Name);
        Assert.Equal(200, s1.CatId);
        Assert.Equal([100L, 200L], s1.CategoryIds);
        Assert.Equal(42, s1.BrandId);
        Assert.Equal(100_000, s1.PriceMin);
        Assert.Equal(200_000, s1.PriceMax);
        // item.price_before_discount=0 -> max model PriceBeforeDiscount = 250_000
        Assert.Equal(250_000, s1.PriceBeforeDiscount);
        Assert.Equal(0, s1.TierCount); // dummy tier ignored
        Assert.Equal(2, s1.ModelCount);
        Assert.Equal(100_000, s1.Models[0].PriceBeforeDiscount); // 0 -> price
        Assert.Equal(250_000, s1.Models[1].PriceBeforeDiscount);
        Assert.Equal([
            ShopeePdpParser.ImageBase + "vn-11134207-img00001",
            ShopeePdpParser.ImageBase + "vn-11134207-img00002",
        ], s1.ImageUrls);
        Assert.Equal([ShopeePdpParser.VideoBase + "api/v4/11110105/mms/vn-test.mp4"], s1.VideoUrls);
        Assert.Equal(ShopeePdpParser.ImageBase + "vn-11134207-size0001", s1.SizeChartUrl);

        // Explicit default_format + formats deduplicated; legacy hex video_id yields empty
        var jsonExplicitVideo = SamplePdpJson(
            videoJson: """{"default_format":{"url":"https://vod.example/a.mp4"},"formats":[{"url":"https://vod.example/a.mp4"},{"url":"https://vod.example/b.mp4"}]}""",
            tiersJson: """[{"name":"Màu","options":["Đỏ","Xanh"]}]""");
        var s2 = ShopeePdpParser.Parse(jsonExplicitVideo);
        Assert.Equal(1, s2.TierCount);
        Assert.Equal(["https://vod.example/a.mp4", "https://vod.example/b.mp4"], s2.VideoUrls);

        var jsonHexVideo = SamplePdpJson(videoJson: """{"video_id":"0123456789abcdef0123456789abcdef"}""");
        var s3 = ShopeePdpParser.Parse(jsonHexVideo);
        Assert.Empty(s3.VideoUrls);
    }

    // ── Workbook + RowRange + DoneRebuild + Planning + ForSaved ───────────────

    [Fact]
    public async Task WorkbookReader_RowRange_DoneRebuild_And_PlanningOfflineHub()
    {
        var wbPath = Path.Combine(_tempDir, "links.xlsx");
        using (var wb = new XLWorkbook())
        {
            var ws = wb.Worksheets.Add("Sheet1");
            ws.Cell(1, 1).Value = "STT";
            ws.Cell(1, 2).Value = "Link SP";
            ws.Cell(2, 1).Value = 1; ws.Cell(2, 2).Value = "https://shopee.vn/ao-i.10.1001";
            ws.Cell(3, 1).Value = 2; ws.Cell(3, 2).Value = "https://shopee.vn/quan-i.10.1002";
            ws.Cell(4, 1).Value = 3; ws.Cell(4, 2).Value = "not a link";
            ws.Cell(5, 1).Value = 4; ws.Cell(5, 2).Value = "https://shopee.vn/vay-i.10.1003";
            ws.Cell(6, 1).Value = 5; ws.Cell(6, 2).Value = "https://shopee.vn/giay-i.10.1004";
            wb.SaveAs(wbPath);
        }

        var sheets = await HarvestWorkbookReader.ReadAllSheetsAsync(wbPath, CancellationToken.None);
        Assert.Single(sheets);
        var (name, range) = sheets[0];
        Assert.Equal("Sheet1", name);
        Assert.Equal("B", range.Info?.LinkColumnName);
        Assert.Equal(4, range.Links?.Items.Count);

        var restricted = HarvestRowRange.Restrict(range, 2, 5);
        Assert.Equal(3, restricted.Links?.Items.Count); // rows 2, 3 (non-link), 5

        var done = new HashSet<string>(StringComparer.Ordinal) { "id:10.1001" };
        var failed = new HashSet<string>(StringComparer.Ordinal) { "id:10.1003" };
        var hubKnown = new HashSet<long> { 1002 };

        var rebuilt = HarvestDoneRebuild.Build(restricted.DenseStart, restricted.DenseEnd, restricted.Links!.Items, done, failed, hubKnown);
        Assert.Equal(0, rebuilt.TodoRows);
        Assert.Single(rebuilt.Skipped);

        var rebuiltNoHub = HarvestDoneRebuild.Build(restricted.DenseStart, restricted.DenseEnd, restricted.Links!.Items, done, failed, null);
        Assert.Equal(1, rebuiltNoHub.TodoRows); // item 1002 is todo when hub is unreachable

        // Offline / error Hub query returns Known = null + error, NEVER empty set.
        var unconfigured = await HarvestPlanning.AskHubAsync(null, [1001], 30, CancellationToken.None);
        Assert.Null(unconfigured.Known);
        Assert.NotNull(unconfigured.Error);

        var failing = await HarvestPlanning.AskHubAsync((_, _, _) => throw new HttpRequestException("offline"), [1001], 30, CancellationToken.None);
        Assert.Null(failing.Known);
        Assert.Contains("offline", failing.Error);

        // ForSaved redirect safety
        var matchKeys = HarvestItemKey.ForSaved("https://shopee.vn/ao-i.10.1001", 1001, 10);
        Assert.Equal(["id:10.1001"], matchKeys);

        var redirectKeys = HarvestItemKey.ForSaved("https://shopee.vn/ao-i.10.1001?utm_source=x", 2002, 20);
        Assert.Contains("url:shopee.vn/ao-i.10.1001", redirectKeys);
        Assert.Contains("id:20.2002", redirectKeys);
        Assert.DoesNotContain("id:10.1001", redirectKeys);
    }

    // ── SidecarDb.Harvest ─────────────────────────────────────────────────────

    [Fact]
    public void SidecarDb_Harvest_VersionGuard_StaleIgnored_FailedConfirmRuns_Counters()
    {
        var t1 = DateTimeOffset.FromUnixTimeMilliseconds(1_700_000_000_000);
        var t2 = t1.AddSeconds(10);
        var t0 = t1.AddSeconds(-10);

        HarvestedProductItem MakeDto(long itemId, string hash, DateTimeOffset at) => new(
            itemId, 50, $"https://shopee.vn/product/50/{itemId}", "Name", 1, [1], 2,
            1000, 2000, 2000, 0, 1, [], [], null, null, hash, "harvest", "Sheet1", 1, at);

        Assert.True(_db.SaveHarvestItem("harvest", "Sheet1", 1, 501, "h1", t1, "{\"v\":1}", MakeDto(501, "h1", t1), "ext", ["id:50.501"], nowMsOverride: t1.ToUnixTimeMilliseconds()));
        Assert.Equal(1, _db.InspectHarvestPending("harvest", "Sheet1", 501)!.Value.Version);

        // Older harvested_at ignored
        Assert.False(_db.SaveHarvestItem("harvest", "Sheet1", 1, 501, "h0", t0, "{\"v\":0}", MakeDto(501, "h0", t0), "ext", ["id:50.501"], nowMsOverride: t1.ToUnixTimeMilliseconds()));
        Assert.Equal(1, _db.InspectHarvestPending("harvest", "Sheet1", 501)!.Value.Version);

        // Newer harvested_at bumps version to 2
        Assert.True(_db.SaveHarvestItem("harvest", "Sheet1", 2, 501, "h2", t2, "{\"v\":2}", MakeDto(501, "h2", t2), "ext", ["id:50.501"], nowMsOverride: t2.ToUnixTimeMilliseconds()));
        Assert.Equal(2, _db.InspectHarvestPending("harvest", "Sheet1", 501)!.Value.Version);

        // Pending item counts as done
        Assert.Contains("id:50.501", _db.GetHarvestDoneKeys());

        // Failed pending item with no pending sibling is excluded from done
        var entry = _db.TakeDueHarvestPending(10, long.MaxValue);
        _db.MarkHarvestPendingFailed([(entry[0], "bad")]);
        Assert.DoesNotContain("id:50.501", _db.GetHarvestDoneKeys());

        // FailedConfirmRuns requires 2 DISTINCT runIds
        _db.RecordHarvestFailure(["id:50.999"], "404", "run-A", nowMsOverride: t1.ToUnixTimeMilliseconds());
        _db.RecordHarvestFailure(["id:50.999"], "404", "run-A", nowMsOverride: t1.ToUnixTimeMilliseconds() + 100);
        Assert.DoesNotContain("id:50.999", _db.GetHarvestFailedKeys()); // still hits=1

        _db.RecordHarvestFailure(["id:50.999"], "404", "run-B", nowMsOverride: t1.ToUnixTimeMilliseconds() + 200);
        Assert.Contains("id:50.999", _db.GetHarvestFailedKeys()); // hits=2

        Assert.Equal(1, _db.ClearHarvestFailed(["id:50.999"]));
        Assert.Empty(_db.GetHarvestFailedKeys());

        Assert.Equal(1, _db.ClearHarvestDone(["id:50.501"]));
        _db.IncrementHarvestCounter(SidecarDb.HarvestCounterLocalImagesSaved, 3);
        _db.IncrementHarvestCounter(SidecarDb.HarvestCounterLocalVideosSaved, 1);
        _db.IncrementHarvestCounter(SidecarDb.HarvestCounterHubImagesUploaded, 2);
        var stats = _db.GetHarvestOutboxStats();
        Assert.Equal(3, stats.LocalImagesSaved);
        Assert.Equal(1, stats.LocalVideosSaved);
        Assert.Equal(2, stats.HubImagesUploaded);
    }

    // ── HarvestOutboxWorker ───────────────────────────────────────────────────

    [Fact]
    public async Task OutboxWorker_Batching50_ClientNow_IndexMatch_VersionGuard()
    {
        var now = new DateTimeOffset(2026, 12, 24, 8, 0, 0, TimeSpan.Zero);
        for (var i = 1; i <= 55; i++)
        {
            var dto = new HarvestedProductItem(
                1000 + i, 10, $"https://shopee.vn/product/10/{1000 + i}", $"P{i}", 1, [1], 1,
                100, 200, 200, 0, 1, [], [], null, null, $"h{i}", "harvest", "S1", i, now);
            _db.SaveHarvestItem("harvest", "S1", i, 1000 + i, $"h{i}", now, "{}", dto, "ext", [], nowMsOverride: now.ToUnixTimeMilliseconds());
        }

        var sentSizes = new List<int>();
        var sawClientNow = true;
        var firstCall = true;
        await using var worker = new HarvestOutboxWorker(
            _db,
            () => (req, _) =>
            {
                sentSizes.Add(req.Items!.Count);
                if (req.ClientNow != now) sawClientNow = false;
                if (firstCall)
                {
                    firstCall = false;
                    // Save a newer version of item 1001 while request is in flight!
                    var newerAt = now.AddSeconds(5);
                    var dtoNew = new HarvestedProductItem(
                        1001, 10, "https://shopee.vn/product/10/1001", "P1-new", 1, [1], 1,
                        100, 200, 200, 0, 1, [], [], null, null, "h1-new", "harvest", "S1", 1, newerAt);
                    _db.SaveHarvestItem("harvest", "S1", 1, 1001, "h1-new", newerAt, "{\"new\":true}", dtoNew, "ext", [], nowMsOverride: newerAt.ToUnixTimeMilliseconds());
                }
                var results = req.Items.Select((it, idx) => new HarvestedProductResult(idx, it.ItemId, Ok: true, Applied: idx % 2 == 0, Reason: null)).ToList();
                return Task.FromResult<(HttpStatusCode, HarvestedProductBatchResponse?, string?)>(
                    (HttpStatusCode.OK, new HarvestedProductBatchResponse(results), null));
            },
            clock: () => now,
            random: () => 0.5);

        Assert.Equal(HarvestPushOutcome.Sent, await worker.PushOnceAsync(ignoreBackoff: false, CancellationToken.None));
        // After batch 1, item 1001 must still be pending at version 2 because it was updated during flight!
        var afterFirst = _db.InspectHarvestPending("harvest", "S1", 1001);
        Assert.NotNull(afterFirst);
        Assert.Equal(2, afterFirst.Value.Version);
        Assert.Equal(6, _db.GetHarvestOutboxStats().Pending);

        Assert.Equal(HarvestPushOutcome.Sent, await worker.PushOnceAsync(ignoreBackoff: false, CancellationToken.None));

        Assert.Equal([50, 6], sentSizes);
        Assert.True(sawClientNow);
        Assert.Equal(0, _db.GetHarvestOutboxStats().Pending);
        Assert.Equal(56, _db.GetHarvestOutboxStats().PushedTotal);
    }

    [Fact]
    public async Task OutboxWorker_413Halving_And_500EvidencedSuspectIsolation()
    {
        var now = new DateTimeOffset(2026, 12, 24, 8, 0, 0, TimeSpan.Zero);
        void Seed(long itemId, int row)
        {
            var dto = new HarvestedProductItem(
                itemId, 10, $"https://shopee.vn/product/10/{itemId}", $"P{itemId}", 1, [1], 1,
                100, 200, 200, 0, 1, [], [], null, null, $"h{itemId}", "harvest", "S1", row, now);
            _db.SaveHarvestItem("harvest", "S1", row, itemId, $"h{itemId}", now, "{}", dto, "ext", [], nowMsOverride: now.ToUnixTimeMilliseconds());
        }

        // Test 413 halving down to 1, then 1-item 413 marks failed
        Seed(2001, 1);
        Seed(2002, 2);
        Seed(2003, 3);
        Seed(2004, 4);

        var opts413 = new HarvestOutboxWorkerOptions { MaxBatch = 4, BaseBackoff = TimeSpan.FromSeconds(1), Suspect500Cap = 3 };
        await using (var worker = new HarvestOutboxWorker(
            _db,
            () => (req, _) => Task.FromResult<(HttpStatusCode, HarvestedProductBatchResponse?, string?)>(
                (HttpStatusCode.RequestEntityTooLarge, null, "batch-too-large")),
            options: opts413,
            clock: () => now,
            random: () => 0.5))
        {
            Assert.Equal(HarvestPushOutcome.Split, await worker.PushOnceAsync(true, CancellationToken.None));
            Assert.Equal(2, worker.CurrentBatchCap);
            Assert.Equal(HarvestPushOutcome.Split, await worker.PushOnceAsync(true, CancellationToken.None));
            Assert.Equal(1, worker.CurrentBatchCap);
            Assert.Equal(HarvestPushOutcome.Failed, await worker.PushOnceAsync(true, CancellationToken.None));
            Assert.Equal(1, _db.GetHarvestOutboxStats().Failed);
        }

        Assert.Equal(1, _db.RequeueHarvestFailed());
        // Clear 2003, 2004 and keep 2001 (toxic) + 2002 (healthy)
        var all = _db.TakeDueHarvestPending(10, long.MaxValue);
        _db.CompleteHarvestPending(all.Where(e => e.Item.ItemId >= 2003).Select(e => (e, true)).ToList());

        var opts500 = new HarvestOutboxWorkerOptions { MaxBatch = 10, BaseBackoff = TimeSpan.FromSeconds(1), Suspect500Cap = 2 };
        await using (var worker = new HarvestOutboxWorker(
            _db,
            () => (req, _) =>
            {
                if (req.Items!.Any(i => i.ItemId == 2001))
                    return Task.FromResult<(HttpStatusCode, HarvestedProductBatchResponse?, string?)>(
                        (HttpStatusCode.InternalServerError, null, "boom"));
                var ok = req.Items!.Select((i, idx) => new HarvestedProductResult(idx, i.ItemId, true, true, null)).ToList();
                return Task.FromResult<(HttpStatusCode, HarvestedProductBatchResponse?, string?)>(
                    (HttpStatusCode.OK, new HarvestedProductBatchResponse(ok), null));
            },
            options: opts500,
            clock: () => now,
            random: () => 0.5))
        {
            // Initial normal batch [2001, 2002] -> 500 marks both suspect
            Assert.Equal(HarvestPushOutcome.Transient, await worker.PushOnceAsync(true, CancellationToken.None));
            Assert.Equal(2, worker.SuspectCount);

            // Solo 2001 -> 500 WITH no intervening 200 -> deferred (evidenced=0), still 2 suspects
            Assert.Equal(HarvestPushOutcome.Deferred, await worker.PushOnceAsync(true, CancellationToken.None));
            Assert.Equal(2, worker.SuspectCount);

            // Wait: force turn to 2002 -> 200 (creates evidence!)
            Assert.Equal(HarvestPushOutcome.Sent, await worker.PushOnceAsync(true, CancellationToken.None));
            // Now 2001 solo -> 500 WITH evidence (1/2)
            Assert.Equal(HarvestPushOutcome.Deferred, await worker.PushOnceAsync(true, CancellationToken.None));
            // Give 2001 a fresh 200 via a new healthy item 2009
            Seed(2009, 9);
            Assert.Equal(HarvestPushOutcome.Sent, await worker.PushOnceAsync(true, CancellationToken.None));
            // Solo 2001 -> 500 WITH evidence (2/2) -> failed!
            Assert.Equal(HarvestPushOutcome.Failed, await worker.PushOnceAsync(true, CancellationToken.None));

            Assert.Equal("failed", _db.InspectHarvestPending("harvest", "S1", 2001)!.Value.Status);
            Assert.Equal(0, _db.GetHarvestOutboxStats().Pending);
        }
    }

    // ── HarvestMediaSaver ─────────────────────────────────────────────────────

    [Fact]
    public void MediaSaver_Plan_MagicBytes_AtomicSave_ValidImageId()
    {
        Assert.True(HarvestMediaSaver.IsValidImageId("vn-11134207-7r98o-abc123"));
        Assert.False(HarvestMediaSaver.IsValidImageId("../bad"));
        Assert.False(HarvestMediaSaver.IsValidImageId("short"));
        Assert.False(HarvestMediaSaver.IsValidImageId("-startsWithDash"));

        // 15 product images capped at 12 + variation tier-0 images
        var imgsJson = string.Join(",", Enumerable.Range(1, 15).Select(i => $"\"vn-11134207-img{i:00000}\""));
        var pdp = $$"""
        {
          "data": {
            "product_images": {"images": [{{imgsJson}}], "video": null},
            "item": {
              "item_id": 777,
              "shop_id": 88,
              "tier_variations": [{"name":"Màu","options":["Đỏ","Xanh"],"images":["vn-11134207-var00001","vn-11134207-var00002"]}]
            }
          }
        }
        """;
        var plan = HarvestMediaPlan.FromJson(pdp)!;
        Assert.Equal(777, plan.ItemId);
        Assert.Equal(12, plan.Images.Count(s => s.Kind == ImageSlot.KindProduct));
        Assert.Equal(2, plan.Images.Count(s => s.Kind == ImageSlot.KindVariation));
        Assert.Equal("p01", plan.Images[0].BaseName);
        Assert.Equal("v1-01", plan.Images[12].BaseName);
        Assert.True(plan.VideoStateKnown);
        Assert.True(plan.NoVideoConfirmed);

        var imagesDir = Path.Combine(_tempDir, "imgs");
        var jpeg = new byte[] { 0xFF, 0xD8, 0xFF, 0xE0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9 };
        var png = new byte[] { 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 0, 0 };
        var webp = Encoding.ASCII.GetBytes("RIFF\x10\0\0\0WEBPxxxx");
        var garbage = Encoding.ASCII.GetBytes("not-an-image!!");

        Assert.Equal(("jpg", "image/jpeg"), HarvestMediaSaver.DetectImageFormat(jpeg));
        Assert.Equal(("png", "image/png"), HarvestMediaSaver.DetectImageFormat(png));
        Assert.Equal(("webp", "image/webp"), HarvestMediaSaver.DetectImageFormat(webp));
        Assert.Null(HarvestMediaSaver.DetectImageFormat(garbage));

        var r1 = HarvestMediaSaver.SaveImage(imagesDir, 777, "p01", jpeg);
        Assert.True(r1.Saved);
        Assert.EndsWith(Path.Combine("777", "p01.jpg"), r1.Path!);

        // Skip existing unless force=true
        var r2 = HarvestMediaSaver.SaveImage(imagesDir, 777, "p01", png);
        Assert.False(r2.Saved);
        Assert.True(r2.SkippedExisting);

        var r3 = HarvestMediaSaver.SaveImage(imagesDir, 777, "p01", png, force: true);
        Assert.True(r3.Saved);
        Assert.Equal("image/png", r3.ContentType);

        var rBad = HarvestMediaSaver.SaveImage(imagesDir, 777, "p02", garbage);
        Assert.False(rBad.Saved);
        Assert.NotNull(rBad.Error);
    }

    // ── All 12 harvest.* RPCs via SidecarDispatcher + ping 1.0.0 ─────────────

    [Fact]
    public async Task Dispatcher_All12HarvestRpcs_And_PingVersion100()
    {
        var wbPath = Path.Combine(_tempDir, "harvest-rpc.xlsx");
        using (var wb = new XLWorkbook())
        {
            var ws = wb.Worksheets.Add("Items");
            ws.Cell(1, 1).Value = "Link";
            ws.Cell(2, 1).Value = "https://shopee.vn/ao-i.98765.123456";
            ws.Cell(3, 1).Value = "https://shopee.vn/quan-i.98765.123457";
            wb.SaveAs(wbPath);
        }

        _db.SaveHubConfig(new HubConfigSaveInput("https://hub.example.test", "secret-token", false, "M1", false));

        var putIds = new List<string>();
        var handler = new StubHttpHandler(async req =>
        {
            var path = req.RequestUri!.AbsolutePath;
            if (path == HubRoutes.HarvestedProductsKnown)
                return JsonResp(HttpStatusCode.OK, """{"items":[]}""");
            if (path == HubRoutes.SourceImagesMissing)
                return JsonResp(HttpStatusCode.OK, """{"missing":["vn-11134207-img00001"]}""");
            if (path.StartsWith(HubRoutes.SourceImages + "/", StringComparison.Ordinal) && req.Method == HttpMethod.Put)
            {
                putIds.Add(path[(HubRoutes.SourceImages.Length + 1)..]);
                return JsonResp(HttpStatusCode.OK, """{"id":"vn-11134207-img00001","existed":false,"replaced":false,"size":14,"contentType":"image/jpeg"}""");
            }
            if (path == HubRoutes.HarvestedProductsBatch)
            {
                var body = await req.Content!.ReadAsStringAsync();
                var parsed = JsonSerializer.Deserialize<HarvestedProductBatchRequest>(body, SidecarJson.HubJsonOptions)!;
                Assert.NotNull(parsed.ClientNow);
                var results = parsed.Items!.Select((it, idx) => new HarvestedProductResult(idx, it.ItemId, true, true, null)).ToList();
                return JsonResp(HttpStatusCode.OK, JsonSerializer.Serialize(new HarvestedProductBatchResponse(results), SidecarJson.HubJsonOptions));
            }
            if (path == HubRoutes.HarvestedProductsStats)
                return JsonResp(HttpStatusCode.OK, """{"rows":10,"products":9}""");

            return JsonResp(HttpStatusCode.NotFound, """{"error":"not-found"}""");
        });

        using var http = new HttpClient(handler);
        using var hubClient = new HubSyncClient(http);
        await using var manager = new HarvestSidecarManager(_db, hubClient, startWorker: false);
        var dispatcher = new SidecarDispatcher(_db, hubClient, harvestManager: manager);

        // 0. Ping version matches SidecarDispatcher.SidecarVersion
        var ping = await CallRpcAsync(dispatcher, "system.ping");
        Assert.Equal(SidecarDispatcher.SidecarVersion, ping.GetProperty("version").GetString());

        // 1. harvest.getSettings (defaults)
        var defaults = await CallRpcAsync(dispatcher, "harvest.getSettings");
        Assert.Equal(30, defaults.GetProperty("maxAgeDays").GetInt32());
        Assert.Equal(30, defaults.GetProperty("rowsPerAccount").GetInt32());

        // 2. harvest.saveSettings
        var imagesDir = Path.Combine(_tempDir, "rpc-imgs");
        var videosDir = Path.Combine(_tempDir, "rpc-vids");
        var savedSettings = await CallRpcAsync(dispatcher, "harvest.saveSettings", new
        {
            workbookPath = wbPath,
            maxAgeDays = 14,
            rowsPerAccount = 20,
            restMinSeconds = 5,
            restMaxSeconds = 10,
            uncheckedSheetKeys = Array.Empty<string>(),
            sheetRanges = new Dictionary<string, object>(),
            autoSaveMedia = true,
            pushSourceImagesToHub = true,
            localImagesDir = imagesDir,
            localVideosDir = videosDir,
        });
        Assert.Equal(14, savedSettings.GetProperty("maxAgeDays").GetInt32());
        Assert.True(savedSettings.GetProperty("autoSaveMedia").GetBoolean());

        // 3. harvest.scanWorkbook
        var scan = await CallRpcAsync(dispatcher, "harvest.scanWorkbook");
        Assert.Equal(1, scan.GetProperty("sheets").GetArrayLength());
        Assert.Equal(2, scan.GetProperty("sheets")[0].GetProperty("todoRows").GetInt32());

        // 4. harvest.planRun
        var plan = await CallRpcAsync(dispatcher, "harvest.planRun", new { runId = "run-1" });
        Assert.Equal("run-1", plan.GetProperty("runId").GetString());
        Assert.Equal(2, plan.GetProperty("totalTodo").GetInt32());

        // 5. harvest.saveItem (rejected + valid)
        var rej = await CallRpcAsync(dispatcher, "harvest.saveItem", new
        {
            accountId = "harvest",
            sheet = "Items",
            rowNumber = 1,
            sourceLink = "https://shopee.vn/ao-i.98765.123456",
            rawJson = """{"data":{}}""",
        });
        Assert.False(rej.GetProperty("ok").GetBoolean());
        Assert.True(rej.GetProperty("rejected").GetBoolean());

        var save = await CallRpcAsync(dispatcher, "harvest.saveItem", new
        {
            accountId = "harvest",
            sheet = "Items",
            rowNumber = 1,
            sourceLink = "https://shopee.vn/ao-i.98765.123456",
            rawJson = SamplePdpJson(),
        });
        Assert.True(save.GetProperty("ok").GetBoolean());
        Assert.True(save.GetProperty("queuedOutbox").GetBoolean());
        var mediaTasks = save.GetProperty("mediaTasks");
        Assert.Equal(2, mediaTasks.GetArrayLength());
        Assert.True(mediaTasks[0].GetProperty("needHubUpload").GetBoolean());
        Assert.False(mediaTasks[1].GetProperty("needHubUpload").GetBoolean());

        // 6. harvest.recordFailure (2 runs)
        var fail1 = await CallRpcAsync(dispatcher, "harvest.recordFailure", new
        {
            link = "https://shopee.vn/quan-i.98765.123457",
            reason = "not-found",
            runId = "run-1",
        });
        Assert.True(fail1.GetProperty("recorded").GetBoolean());
        await CallRpcAsync(dispatcher, "harvest.recordFailure", new
        {
            link = "https://shopee.vn/quan-i.98765.123457",
            reason = "not-found",
            runId = "run-2",
        });

        // 7. harvest.saveFetchedMedia
        var jpeg = new byte[] { 0xFF, 0xD8, 0xFF, 0xE0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9 };
        var savedMedia = await CallRpcAsync(dispatcher, "harvest.saveFetchedMedia", new
        {
            itemId = 123456L,
            imageId = "vn-11134207-img00001",
            baseName = "p01",
            kind = "product",
            dataBase64 = Convert.ToBase64String(jpeg),
            saveLocal = true,
            uploadHub = true,
        });
        Assert.True(savedMedia.GetProperty("ok").GetBoolean());
        Assert.True(savedMedia.GetProperty("savedLocal").GetBoolean());
        Assert.True(savedMedia.GetProperty("uploadedHub").GetBoolean());
        Assert.Equal(["vn-11134207-img00001"], putIds);

        // 8. harvest.flushOutbox
        var flushed = await CallRpcAsync(dispatcher, "harvest.flushOutbox", new { timeoutMs = 5000 });
        Assert.True(flushed.GetProperty("drained").GetBoolean());
        Assert.Equal(0, flushed.GetProperty("pending").GetInt32());

        // 9. harvest.getStats
        var stats = await CallRpcAsync(dispatcher, "harvest.getStats");
        Assert.Equal(1, stats.GetProperty("pushedTotal").GetInt64());
        Assert.Equal(1, stats.GetProperty("localImagesSaved").GetInt64());
        Assert.Equal(1, stats.GetProperty("hubImagesUploaded").GetInt64());
        Assert.Equal(10, stats.GetProperty("hubRows").GetInt64());
        Assert.Equal(9, stats.GetProperty("hubProducts").GetInt64());

        // 10. harvest.requeueFailed
        var requeued = await CallRpcAsync(dispatcher, "harvest.requeueFailed");
        Assert.Equal(0, requeued.GetProperty("requeued").GetInt32());

        // 11. harvest.retrySkipped
        var retried = await CallRpcAsync(dispatcher, "harvest.retrySkipped");
        Assert.Equal(1, retried.GetProperty("clearedFailed").GetInt32());

        // 12. harvest.resetSheets
        var reset = await CallRpcAsync(dispatcher, "harvest.resetSheets");
        Assert.Equal(1, reset.GetProperty("clearedDone").GetInt32());
    }

    [Fact]
    public void HarvestSettings_ParallelCount_PersistsAndClampsTo1Through5()
    {
        var defaults = _db.GetHarvestSettings();
        Assert.Equal(1, defaults.ParallelCount);

        var saved = _db.SaveHarvestSettings(defaults with { ParallelCount = 3 });
        Assert.Equal(3, saved.ParallelCount);
        Assert.Equal(3, _db.GetHarvestSettings().ParallelCount);

        var clampedHigh = _db.SaveHarvestSettings(saved with { ParallelCount = 99 });
        Assert.Equal(5, clampedHigh.ParallelCount);
        Assert.Equal(5, _db.GetHarvestSettings().ParallelCount);

        var clampedZero = _db.SaveHarvestSettings(saved with { ParallelCount = 0 });
        Assert.Equal(1, clampedZero.ParallelCount);
        Assert.Equal(1, _db.GetHarvestSettings().ParallelCount);

        var clampedNeg = _db.SaveHarvestSettings(saved with { ParallelCount = -4 });
        Assert.Equal(1, clampedNeg.ParallelCount);
        Assert.Equal(1, _db.GetHarvestSettings().ParallelCount);
    }

    private static async Task<JsonElement> CallRpcAsync(SidecarDispatcher dispatcher, string method, object? @params = null)
    {
        var reqJson = JsonSerializer.Serialize(new { jsonrpc = "2.0", id = 1, method, @params }, SidecarJson.Options);
        var respLine = await dispatcher.DispatchLineAsync(reqJson);
        using var doc = JsonDocument.Parse(respLine);
        var root = doc.RootElement;
        if (root.TryGetProperty("error", out var err) && err.ValueKind != JsonValueKind.Null)
        {
            throw new InvalidOperationException($"RPC {method} failed: {err.GetRawText()}");
        }
        return root.GetProperty("result").Clone();
    }

    private static HttpResponseMessage JsonResp(HttpStatusCode status, string json) => new(status)
    {
        Content = new StringContent(json, Encoding.UTF8, "application/json"),
    };

    private sealed class StubHttpHandler(Func<HttpRequestMessage, Task<HttpResponseMessage>> handler) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            => handler(request);
    }
}
