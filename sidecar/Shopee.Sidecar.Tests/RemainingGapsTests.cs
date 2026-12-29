using System.Net;
using System.Text;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Shopee.Sidecar.Data;
using Shopee.Sidecar.Harvest;
using Shopee.Sidecar.Hub;
using Shopee.Sidecar.Marketing;
using Shopee.Sidecar.Orders;
using Shopee.Sidecar.Rpc;
using Xunit;

namespace Shopee.Sidecar.Tests;

public sealed class RemainingGapsTests : IDisposable
{
    private readonly string _tempDir;
    private readonly SidecarDb _db;

    public RemainingGapsTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), $"shopee-sidecar-gaps-tests-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempDir);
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

    private static byte[] MakeValidMp4Bytes(int extraBytes = 32)
    {
        var bytes = new byte[12 + extraBytes];
        // Box size = 24 bytes, type = "ftyp", major brand = "isom"
        bytes[0] = 0x00;
        bytes[1] = 0x00;
        bytes[2] = 0x00;
        bytes[3] = 0x18;
        bytes[4] = (byte)'f';
        bytes[5] = (byte)'t';
        bytes[6] = (byte)'y';
        bytes[7] = (byte)'p';
        bytes[8] = (byte)'i';
        bytes[9] = (byte)'s';
        bytes[10] = (byte)'o';
        bytes[11] = (byte)'m';
        return bytes;
    }

    private static string SamplePdpWithVideo(long itemId = 777001, long shopId = 888001, double durationSec = 18.5)
    {
        return $$"""
        {
          "error": 0,
          "data": {
            "product_images": {
              "images": ["vn-11134207-orig0001"],
              "video": {
                "vid": "vid-abc-123",
                "duration": {{durationSec.ToString(System.Globalization.CultureInfo.InvariantCulture)}},
                "default_format": {
                  "url": "https://cvf.shopee.vn/file/sample.mp4"
                }
              }
            },
            "item": {
              "item_id": {{itemId}},
              "shop_id": {{shopId}},
              "title": "Áo khoác gió",
              "price_min": 12000000000,
              "price_max": 12000000000,
              "tier_variations": [{"name":"","options":[""]}],
              "models": [{"model_id": 1, "name": "M", "price": 12000000000, "extinfo": {"tier_index": [0]} }]
            }
          }
        }
        """;
    }

    private static async Task<JsonElement> CallRpcAsync(SidecarDispatcher dispatcher, string method, object? paramsObj = null)
    {
        var req = paramsObj is null
            ? JsonSerializer.Serialize(new { jsonrpc = "2.0", id = 1, method }, SidecarJson.Options)
            : JsonSerializer.Serialize(new { jsonrpc = "2.0", id = 1, method, @params = paramsObj }, SidecarJson.Options);
        var line = await dispatcher.DispatchLineAsync(req);
        using var doc = JsonDocument.Parse(line);
        Assert.False(doc.RootElement.TryGetProperty("error", out var err) && err.ValueKind != JsonValueKind.Null,
            $"Unexpected RPC error for {method}: {line}");
        return doc.RootElement.GetProperty("result").Clone();
    }

    private static HttpResponseMessage JsonResp(HttpStatusCode status, string json) =>
        new(status) { Content = new StringContent(json, Encoding.UTF8, "application/json") };

    // ── 1. Harvest Media Tasks + Video Download ──────────────────────────────

    [Fact]
    public async Task Harvest_BuildMediaTasks_UsesOriginalCdnBaseAndDurationSec()
    {
        var imagesDir = Path.Combine(_tempDir, "imgs");
        var videosDir = Path.Combine(_tempDir, "vids");
        _db.SaveHarvestSettings(new HarvestSettingsDto(
            WorkbookPath: "",
            MaxAgeDays: 30,
            RowsPerAccount: 30,
            RestMinSeconds: 1,
            RestMaxSeconds: 2,
            UncheckedSheetKeys: [],
            SheetRanges: new Dictionary<string, HarvestSheetRangeDto>(),
            AutoSaveMedia: true,
            PushSourceImagesToHub: false,
            LocalImagesDir: imagesDir,
            LocalVideosDir: videosDir));

        using var hubClient = new HubSyncClient(new HttpClient(new StubHandler(_ => JsonResp(HttpStatusCode.OK, "{}"))));
        await using var manager = new HarvestSidecarManager(_db, hubClient, startWorker: false);

        var res = await manager.SaveItemAsync(new HarvestSaveItemRequest(
            AccountId: "acct1",
            Sheet: "Sheet1",
            RowNumber: 2,
            SourceLink: "https://shopee.vn/product/888001/777001",
            Url: "https://shopee.vn/product/888001/777001",
            RawJson: SamplePdpWithVideo(777001, 888001, 18.5),
            RecordDone: false));

        Assert.True(res.Ok);
        var imageTask = Assert.Single(res.MediaTasks, t => t.Kind != "video");
        Assert.Equal("https://cf.shopee.vn/file/vn-11134207-orig0001", imageTask.Url);
        Assert.Null(imageTask.DurationSec);

        var videoTask = Assert.Single(res.MediaTasks, t => t.Kind == "video");
        Assert.Equal("vid-abc-123", videoTask.ImageId);
        Assert.Equal(18.5, videoTask.DurationSec);
        Assert.Equal("https://cvf.shopee.vn/file/sample.mp4", videoTask.Url);
    }

    [Fact]
    public async Task Harvest_DownloadVideo_SavesValidMp4_SkipsExisting_RejectsBadHostAndNonMp4()
    {
        var videosDir = Path.Combine(_tempDir, "videos");
        _db.SaveHarvestSettings(new HarvestSettingsDto(
            WorkbookPath: "",
            MaxAgeDays: 30,
            RowsPerAccount: 30,
            RestMinSeconds: 1,
            RestMaxSeconds: 2,
            UncheckedSheetKeys: [],
            SheetRanges: new Dictionary<string, HarvestSheetRangeDto>(),
            AutoSaveMedia: true,
            PushSourceImagesToHub: false,
            LocalImagesDir: Path.Combine(_tempDir, "images"),
            LocalVideosDir: videosDir));

        var mp4 = MakeValidMp4Bytes(64);
        var nonMp4 = Encoding.UTF8.GetBytes("<html>not a video file at all</html>");
        var videoCalls = 0;

        using var videoHandler = new StubHandler(req =>
        {
            videoCalls++;
            var path = req.RequestUri!.AbsolutePath;
            if (path.EndsWith("/good.mp4", StringComparison.Ordinal))
            {
                var resp = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new ByteArrayContent(mp4),
                };
                resp.Content.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("video/mp4");
                return resp;
            }

            if (path.EndsWith("/html.mp4", StringComparison.Ordinal))
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new ByteArrayContent(nonMp4),
                };
            }

            return new HttpResponseMessage(HttpStatusCode.NotFound);
        });

        using var videoHttp = new HttpClient(videoHandler);
        using var hubClient = new HubSyncClient(new HttpClient(new StubHandler(_ => JsonResp(HttpStatusCode.OK, "{}"))));
        await using var manager = new HarvestSidecarManager(_db, hubClient, startWorker: false, videoHttpClient: videoHttp);
        var dispatcher = new SidecarDispatcher(_db, hubClient, harvestManager: manager);

        // Reject disallowed host (and HTTP scheme)
        Assert.False(HarvestSidecarManager.IsAllowedVideoUrl("http://down.vod.susercontent.com/a.mp4"));
        Assert.False(HarvestSidecarManager.IsAllowedVideoUrl("https://evil.example.com/a.mp4"));
        Assert.True(HarvestSidecarManager.IsAllowedVideoUrl("https://down.vod.susercontent.com/a.mp4"));
        Assert.True(HarvestSidecarManager.IsAllowedVideoUrl("https://cvf.shopee.vn/file/a.mp4"));

        var badHost = await manager.DownloadVideoAsync(new HarvestDownloadVideoRequest(100, "https://evil.example.com/a.mp4"));
        Assert.False(badHost.Ok);
        Assert.Equal(0, videoCalls);

        // Reject non-MP4 bytes
        var badBytes = await manager.DownloadVideoAsync(new HarvestDownloadVideoRequest(101, "https://cvf.shopee.vn/html.mp4"));
        Assert.False(badBytes.Ok);
        Assert.False(badBytes.SavedLocal);
        Assert.Contains("MP4", badBytes.Error, StringComparison.OrdinalIgnoreCase);

        // Valid MP4 via RPC
        var saved = await CallRpcAsync(dispatcher, "harvest.downloadVideo", new
        {
            itemId = 102L,
            videoUrl = "https://down-ws-sg.vod.susercontent.com/good.mp4",
            shopeeVideoId = "vid-102",
            durationSec = 12.25,
            force = false,
        });
        Assert.True(saved.GetProperty("ok").GetBoolean());
        Assert.True(saved.GetProperty("savedLocal").GetBoolean());
        Assert.False(saved.GetProperty("skippedLocal").GetBoolean());
        Assert.Equal(mp4.LongLength, saved.GetProperty("bytes").GetInt64());

        var mp4Path = saved.GetProperty("localPath").GetString()!;
        Assert.True(File.Exists(mp4Path));
        var metaPath = Path.Combine(videosDir, "102.json");
        Assert.True(File.Exists(metaPath));
        using (var metaDoc = JsonDocument.Parse(await File.ReadAllTextAsync(metaPath)))
        {
            Assert.Equal("vid-102", metaDoc.RootElement.GetProperty("shopeeVideoId").GetString());
            Assert.Equal(12.25, metaDoc.RootElement.GetProperty("durationSec").GetDouble());
            Assert.Equal(mp4.LongLength, metaDoc.RootElement.GetProperty("bytes").GetInt64());
        }

        Assert.Equal(1, _db.GetHarvestOutboxStats().LocalVideosSaved);

        // Second call without force skips existing valid MP4 without hitting network
        var callsBeforeSkip = videoCalls;
        var skipped = await manager.DownloadVideoAsync(new HarvestDownloadVideoRequest(
            102, "https://down-ws-sg.vod.susercontent.com/good.mp4", "vid-102", 12.25, Force: false));
        Assert.True(skipped.Ok);
        Assert.False(skipped.SavedLocal);
        Assert.True(skipped.SkippedLocal);
        Assert.Equal(0, skipped.Bytes);
        Assert.Equal(callsBeforeSkip, videoCalls);
        Assert.Equal(1, _db.GetHarvestOutboxStats().LocalVideosSaved);
    }

    // ── 2. KmProfilesPushRequest.MachineId ───────────────────────────────────

    [Fact]
    public async Task Marketing_SyncHubProfiles_SendsMachineId()
    {
        _db.SaveHubConfig(new HubConfigSaveInput("https://hub.example.test", "tok", false, "  MACHINE-Z  ", false));
        var prof = _db.SaveProfile(new ProfileSaveInput(null, "MKT-1", "marketing", "subaccount", "mkt@test"));
        _db.SaveMarketingConfig(_db.GetMarketingConfig(prof.Id) with
        {
            TuDong = true,
            CfgUpdatedAt = new DateTime(2026, 12, 24, 9, 0, 0, DateTimeKind.Local),
        });

        string? pushedBody = null;
        using var handler = new StubHandler(req =>
        {
            if (req.Method == HttpMethod.Get && req.RequestUri!.AbsolutePath == HubRoutes.KmProfiles)
            {
                return JsonResp(HttpStatusCode.OK, "[]");
            }

            if (req.Method == HttpMethod.Post && req.RequestUri!.AbsolutePath == HubRoutes.KmProfiles)
            {
                pushedBody = req.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
                return JsonResp(HttpStatusCode.OK, """{"profiles":1,"hoSoDaGop":[]}""");
            }

            return JsonResp(HttpStatusCode.NotFound, "{}");
        });

        using var hubClient = new HubSyncClient(new HttpClient(handler));
        var mkt = new MarketingSidecarManager(_db, hubClient);
        var res = await mkt.SyncHubProfilesAsync();

        Assert.True(res.Ok);
        Assert.Equal(1, res.Pushed);
        Assert.NotNull(pushedBody);
        using var doc = JsonDocument.Parse(pushedBody!);
        Assert.Equal("MACHINE-Z", doc.RootElement.GetProperty("machineId").GetString());
        Assert.Single(doc.RootElement.GetProperty("profiles").EnumerateArray());
    }

    // ── 3. Orders Dashboard Stats ────────────────────────────────────────────

    [Fact]
    public async Task Orders_DashboardStats_LocalHubOverrideFallbackAndInvalidRange()
    {
        var today = DateTime.Today;
        var todayStr = today.ToString("yyyy-MM-dd");
        var nowUtc = new DateTimeOffset(DateTime.SpecifyKind(today.AddHours(10), DateTimeKind.Local)).ToUniversalTime();

        var p = _db.SaveProfile(new ProfileSaveInput(null, "Orders-1", "orders", "subaccount", "ord@test"));
        _db.UpsertOrders(
        [
            new NormalizedOrderRow("ORD-1", "1", "Chờ lấy hàng", null, null, "COD", "Nhanh", "SPX", "TRK-1", "Buyer A",
                100000, null, 95000, null, null, null, "[]", 2, "Item A", "SKU-1", null, null),
            new NormalizedOrderRow("ORD-2", "2", "Đã giao", null, null, "ShopeePay", "Nhanh", "GHN", null, "Buyer B",
                50000, null, null, null, null, null, "[]", 1, "Item B", "SKU-2", null, null),
            new NormalizedOrderRow("ORD-3", "3", "Đã hủy", null, "Khách hủy", "COD", "Nhanh", "SPX", "TRK-3", "Buyer C",
                200000, null, 180000, null, null, null, "[]", 5, "Item C", "SKU-3", null, null),
        ], new OrderSyncContext(p.Id, "10", "rk10", "Shop Ten", "shop_a", "sync"), nowUtc);

        Func<HttpRequestMessage, HttpResponseMessage> responder = _ => JsonResp(HttpStatusCode.NotFound, "{}");
        using var handler = new StubHandler(req => responder(req));
        using var hubClient = new HubSyncClient(new HttpClient(handler));
        var ordersMgr = new OrdersSidecarManager(_db, hubClient, () => nowUtc);
        var dispatcher = new SidecarDispatcher(_db, hubClient, ordersManager: ordersMgr);

        // Invalid date range
        var invalid = await CallRpcAsync(dispatcher, "orders.getDashboardStats", new
        {
            fromDate = "2026-12-25",
            toDate = "2026-12-20",
        });
        Assert.False(invalid.GetProperty("valid").GetBoolean());
        Assert.Equal("invalid", invalid.GetProperty("sourceKind").GetString());
        Assert.Equal(string.Empty, invalid.GetProperty("sourceText").GetString());

        // Standalone local aggregation (cancelled excluded from revenue!)
        var local = await CallRpcAsync(dispatcher, "orders.getDashboardStats", new
        {
            fromDate = todayStr,
            toDate = todayStr,
            preferHub = false,
        });
        Assert.True(local.GetProperty("valid").GetBoolean());
        Assert.True(local.GetProperty("hasData").GetBoolean());
        Assert.Equal("standalone", local.GetProperty("sourceKind").GetString());
        Assert.Equal(3, local.GetProperty("totalOrders").GetInt32());
        Assert.Equal(8, local.GetProperty("totalItems").GetInt32());
        Assert.Equal(1, local.GetProperty("needsAction").GetInt32());
        Assert.Equal(1, local.GetProperty("delivered").GetInt32());
        Assert.Equal(1, local.GetProperty("cancelled").GetInt32());
        Assert.Equal(2, local.GetProperty("activeOrders").GetInt32());
        Assert.Equal(145000, local.GetProperty("revenue").GetInt64());
        Assert.Equal(72500, local.GetProperty("averageOrder").GetInt64());
        Assert.Equal(2, local.GetProperty("withTracking").GetInt32());
        Assert.Equal(1, local.GetProperty("withFinalAmount").GetInt32());
        Assert.Contains("shop_a", local.GetProperty("shopOptions").EnumerateArray().Select(e => e.GetString()));

        // Configure Hub and test Hub-0-vs-local-nonzero fallback
        _db.SaveHubConfig(new HubConfigSaveInput("https://hub.example.test", "tok", false, "M-DASH", false));
        responder = _ => JsonResp(HttpStatusCode.OK, """{"totalOrders":0,"statusRows":[],"shopRows":[],"carrierRows":[],"paymentRows":[]}""");

        var fallback = await CallRpcAsync(dispatcher, "orders.getDashboardStats", new
        {
            fromDate = todayStr,
            toDate = todayStr,
        });
        Assert.Equal("hub_empty_local_fallback", fallback.GetProperty("sourceKind").GetString());
        Assert.Equal(3, fallback.GetProperty("totalOrders").GetInt32());
        Assert.Equal(145000, fallback.GetProperty("revenue").GetInt64());
        Assert.Contains("Hub báo 0 đơn cho khoảng này, nhưng máy này đang có 3 đơn", fallback.GetProperty("sourceText").GetString());

        // Hub returns real shared stats → override + merge shopOptions
        responder = _ => JsonResp(HttpStatusCode.OK, """
        {
          "totalOrders": 12,
          "totalItems": 20,
          "needsAction": 3,
          "delivered": 8,
          "cancelled": 1,
          "activeOrders": 11,
          "revenue": 990000,
          "averageOrder": 90000,
          "withTracking": 10,
          "withFinalAmount": 9,
          "lastSyncedUtc": "2026-12-24T05:00:00Z",
          "statusRows": [{"label":"Đã giao","orderCount":8,"value":800000,"percentage":66.7}],
          "shopRows": [{"shop":"hub_only_shop","orderCount":12,"itemCount":20,"revenue":990000,"average":90000,"trackingRate":83.3}],
          "carrierRows": [{"label":"SPX","orderCount":12,"value":0,"percentage":100}],
          "paymentRows": [{"label":"COD","orderCount":12,"value":0,"percentage":100}]
        }
        """);

        var hub = await CallRpcAsync(dispatcher, "orders.getDashboardStats", new
        {
            fromDate = todayStr,
            toDate = todayStr,
        });
        Assert.Equal("hub", hub.GetProperty("sourceKind").GetString());
        Assert.Equal(12, hub.GetProperty("totalOrders").GetInt32());
        Assert.Equal(990000, hub.GetProperty("revenue").GetInt64());
        var shops = hub.GetProperty("shopOptions").EnumerateArray().Select(e => e.GetString()).ToList();
        Assert.Contains("shop_a", shops);
        Assert.Contains("hub_only_shop", shops);
    }

    // ── 4. Auto-Loop Settings ────────────────────────────────────────────────

    [Fact]
    public async Task Orders_AutoLoopSettings_DefaultsAndClamping()
    {
        using var hubClient = new HubSyncClient();
        var dispatcher = new SidecarDispatcher(_db, hubClient);

        var defaults = await CallRpcAsync(dispatcher, "orders.getAutoLoopSettings");
        Assert.False(defaults.GetProperty("enabled").GetBoolean());
        Assert.Equal(15, defaults.GetProperty("intervalMinutes").GetInt32());
        Assert.Empty(defaults.GetProperty("profileIds").EnumerateArray());
        Assert.True(defaults.GetProperty("autoPushDirectory").GetBoolean());
        Assert.False(defaults.GetProperty("enableHubCommands").GetBoolean());
        Assert.Equal(1, defaults.GetProperty("parallelCount").GetInt32());

        var clampedLow = await CallRpcAsync(dispatcher, "orders.saveAutoLoopSettings", new
        {
            enabled = true,
            intervalMinutes = 0,
            profileIds = new[] { 3L, -1L, 1L, 3L },
            autoPushDirectory = false,
            enableHubCommands = true,
            parallelCount = 0,
        });
        Assert.True(clampedLow.GetProperty("enabled").GetBoolean());
        Assert.Equal(1, clampedLow.GetProperty("intervalMinutes").GetInt32());
        Assert.Equal([1L, 3L], clampedLow.GetProperty("profileIds").EnumerateArray().Select(e => e.GetInt64()).ToArray());
        Assert.False(clampedLow.GetProperty("autoPushDirectory").GetBoolean());
        Assert.True(clampedLow.GetProperty("enableHubCommands").GetBoolean());
        Assert.Equal(1, clampedLow.GetProperty("parallelCount").GetInt32());

        var clampedHigh = await CallRpcAsync(dispatcher, "orders.saveAutoLoopSettings", new
        {
            enabled = true,
            intervalMinutes = 9999,
            profileIds = new[] { 2L },
            autoPushDirectory = true,
            enableHubCommands = true,
            parallelCount = 9,
        });
        Assert.Equal(1440, clampedHigh.GetProperty("intervalMinutes").GetInt32());
        Assert.Equal(4, clampedHigh.GetProperty("parallelCount").GetInt32());

        var reloaded = await CallRpcAsync(dispatcher, "orders.getAutoLoopSettings");
        Assert.Equal(1440, reloaded.GetProperty("intervalMinutes").GetInt32());
        Assert.Equal(4, reloaded.GetProperty("parallelCount").GetInt32());

        // Omitted parallelCount in persisted JSON defaults to 1.
        _db.SetAppSetting(
            SidecarDb.SettingKeyOrdersAutoLoop,
            """{"enabled":true,"intervalMinutes":20,"profileIds":[2],"autoPushDirectory":true,"enableHubCommands":false}""");
        var legacy = await CallRpcAsync(dispatcher, "orders.getAutoLoopSettings");
        Assert.Equal(20, legacy.GetProperty("intervalMinutes").GetInt32());
        Assert.Equal(1, legacy.GetProperty("parallelCount").GetInt32());
    }

    // ── 5. Sync Accounts Directory ───────────────────────────────────────────

    [Fact]
    public async Task Orders_SyncAccountsDirectory_PullCreatesMissingAndPushOmitsCookies()
    {
        _db.SaveHubConfig(new HubConfigSaveInput("https://hub.example.test", "tok", false, "PC-01", false));
        var existing = _db.SaveProfile(new ProfileSaveInput(null, "Existing Orders", "orders", "subaccount", "existing@test", "http://myproxy", "keep me"));
        _db.UpsertShopsFromPicker(existing.Id, [new PickerShopInput("shop_ex", "Existing Shop", "shop_ex")], complete: false);

        string? pushedJson = null;
        using var handler = new StubHandler(req =>
        {
            if (req.Method == HttpMethod.Get && req.RequestUri!.AbsolutePath == HubRoutes.OrdersAccountsDirectory)
            {
                return JsonResp(HttpStatusCode.OK, """
                [
                  { "login": "existing@test", "shops": [ { "login": "shop_ex_2", "name": "New Shop For Existing" } ], "cookies": "ignored" },
                  { "login": "new@test", "shops": [ { "login": "shop_new", "name": "Brand New Shop" } ] }
                ]
                """);
            }

            if (req.Method == HttpMethod.Post && req.RequestUri!.AbsolutePath == HubRoutes.OrdersAccounts)
            {
                pushedJson = req.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
                return JsonResp(HttpStatusCode.OK, """{"ok":true}""");
            }

            return JsonResp(HttpStatusCode.NotFound, "{}");
        });

        using var hubClient = new HubSyncClient(new HttpClient(handler));
        var dispatcher = new SidecarDispatcher(_db, hubClient);

        var res = await CallRpcAsync(dispatcher, "orders.syncAccountsDirectory", new
        {
            pullFromHub = true,
            pushToHub = true,
        });
        Assert.True(res.GetProperty("ok").GetBoolean());
        Assert.Equal(2, res.GetProperty("pulled").GetInt32());
        Assert.Equal(1, res.GetProperty("createdProfiles").GetInt32());
        Assert.Equal(2, res.GetProperty("upsertedShops").GetInt32());
        Assert.Equal(2, res.GetProperty("pushedAccounts").GetInt32());

        // Existing profile notes/proxy untouched
        var profiles = _db.ListProfiles();
        var afterExisting = profiles.Single(p => p.Id == existing.Id);
        Assert.Equal("http://myproxy", afterExisting.ProxyUrl);
        Assert.Equal("keep me", afterExisting.Notes);
        Assert.Equal(2, _db.ListShops(existing.Id).Count);

        var created = profiles.Single(p => string.Equals(p.SubaccountUser, "new@test", StringComparison.Ordinal));
        Assert.Equal("xem", created.Lane);
        Assert.Equal("subaccount", created.LoginType);
        Assert.Single(_db.ListShops(created.Id));

        // Verify pushed payload format: NEVER carries cookies; login fields included (empty here).
        Assert.NotNull(pushedJson);
        Assert.DoesNotContain("cookie", pushedJson, StringComparison.OrdinalIgnoreCase);
        using var doc = JsonDocument.Parse(pushedJson!);
        Assert.Equal("PC-01:orders", doc.RootElement.GetProperty("machineId").GetString());
        var pushedAccounts = doc.RootElement.GetProperty("accounts");
        Assert.Equal(2, pushedAccounts.GetArrayLength());
        foreach (var acc in pushedAccounts.EnumerateArray())
        {
            Assert.Equal(string.Empty, acc.GetProperty("password").GetString());
            Assert.Equal(string.Empty, acc.GetProperty("verifyEmail").GetString());
            Assert.Equal(string.Empty, acc.GetProperty("verifyEmailPassword").GetString());
        }
    }

    // ── 6. Heartbeat Command Dedup + Ack ─────────────────────────────────────

    [Fact]
    public async Task Orders_PollHubHeartbeat_DedupCommandsAcrossInstances_AndAck()
    {
        _db.SaveHubConfig(new HubConfigSaveInput("https://hub.example.test", "tok", false, "NODE-9", false));
        var unifiedProf = _db.SaveProfile(new ProfileSaveInput(null, "Unified", "xem", "subaccount", "acc@test"));

        string? hbJson = null;
        string? ackJson = null;
        using var handler = new StubHandler(req =>
        {
            if (req.Method == HttpMethod.Post && req.RequestUri!.AbsolutePath == HubRoutes.MachineHeartbeat)
            {
                hbJson = req.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
                return JsonResp(HttpStatusCode.OK, """
                {
                  "updateRequestedAt": "2026-12-24T12:00:00Z",
                  "ordersCommands": [
                    { "id": "cmd-1", "login": "acc@test", "action": "run" },
                    { "id": "cmd-1", "login": "acc@test", "action": "run" },
                    { "id": "cmd-2", "login": "missing@test", "action": "run-km" }
                  ]
                }
                """);
            }

            if (req.Method == HttpMethod.Post && req.RequestUri!.AbsolutePath == HubRoutes.OrdersCommandsAck)
            {
                ackJson = req.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
                return JsonResp(HttpStatusCode.OK, """{"ok":true}""");
            }

            return JsonResp(HttpStatusCode.NotFound, "{}");
        });

        using var hubClient = new HubSyncClient(new HttpClient(handler));
        var dispatcher1 = new SidecarDispatcher(_db, hubClient);

        var poll1 = await CallRpcAsync(dispatcher1, "orders.pollHubHeartbeat");
        Assert.True(poll1.GetProperty("ok").GetBoolean());
        Assert.False(poll1.GetProperty("skipped").GetBoolean());
        Assert.Equal("2026-12-24T12:00:00Z", poll1.GetProperty("updateRequestedAt").GetString());

        var cmds1 = poll1.GetProperty("commands").EnumerateArray().ToList();
        Assert.Equal(2, cmds1.Count);
        Assert.Equal("cmd-1", cmds1[0].GetProperty("id").GetString());
        Assert.Equal(unifiedProf.Id, cmds1[0].GetProperty("ordersProfileId").GetInt64());
        Assert.Equal(unifiedProf.Id, cmds1[0].GetProperty("marketingProfileId").GetInt64());
        Assert.Equal("cmd-2", cmds1[1].GetProperty("id").GetString());
        Assert.Equal(JsonValueKind.Null, cmds1[1].GetProperty("ordersProfileId").ValueKind);

        Assert.NotNull(hbJson);
        using (var hbDoc = JsonDocument.Parse(hbJson!))
        {
            Assert.Equal("NODE-9:orders", hbDoc.RootElement.GetProperty("machineId").GetString());
            Assert.Equal(SidecarDispatcher.SidecarVersion, hbDoc.RootElement.GetProperty("appVersion").GetString());
            Assert.Equal("Shopee", hbDoc.RootElement.GetProperty("mode").GetString());
            Assert.Equal("orders", hbDoc.RootElement.GetProperty("kind").GetString());
            Assert.Equal("NODE-9", hbDoc.RootElement.GetProperty("hostId").GetString());
            Assert.Equal(0, hbDoc.RootElement.GetProperty("outboxPending").GetInt32());
        }

        // Fresh dispatcher instance reads persisted seen IDs → duplicates suppressed
        var dispatcher2 = new SidecarDispatcher(_db, hubClient);
        var poll2 = await CallRpcAsync(dispatcher2, "orders.pollHubHeartbeat");
        Assert.True(poll2.GetProperty("ok").GetBoolean());
        Assert.Empty(poll2.GetProperty("commands").EnumerateArray());

        // Ack command
        var ack = await CallRpcAsync(dispatcher2, "orders.ackHubCommand", new
        {
            id = "cmd-1",
            status = "done",
            error = (string?)null,
        });
        Assert.True(ack.GetProperty("ok").GetBoolean());
        Assert.NotNull(ackJson);
        using var ackDoc = JsonDocument.Parse(ackJson!);
        Assert.Equal("cmd-1", ackDoc.RootElement.GetProperty("id").GetString());
        Assert.Equal("done", ackDoc.RootElement.GetProperty("status").GetString());
    }

    private sealed class StubHandler(Func<HttpRequestMessage, HttpResponseMessage> responder) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            => Task.FromResult(responder(request));
    }
}
