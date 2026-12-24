using System.Buffers.Binary;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using ClosedXML.Excel;
using Microsoft.Data.Sqlite;
using Shopee.Core.Harvest;
using Shopee.Core.MassUpload.Images;
using Shopee.Core.MassUpload.Video;
using Shopee.Sidecar.Data;
using Shopee.Sidecar.Hub;
using Shopee.Sidecar.ProductMan;
using Shopee.Sidecar.Rpc;
using Xunit;

namespace Shopee.Sidecar.Tests;

public sealed class ProductManM4Tests : IDisposable
{
    private readonly string _tempDir;
    private readonly SidecarDb _db;
    private readonly UploadStore _store;

    public ProductManM4Tests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), $"shopee-sidecar-m4-tests-{Guid.NewGuid():N}");
        _db = new SidecarDb(_tempDir);
        _store = new UploadStore(Path.Combine(_tempDir, "upload.db"));
    }

    public void Dispose()
    {
        SqliteConnection.ClearAllPools();
        if (Directory.Exists(_tempDir))
        {
            Directory.Delete(_tempDir, recursive: true);
        }
    }

    // ── Mp4Md5Changer ────────────────────────────────────────────────────────────────────────

    [Fact]
    public void Mp4Md5Changer_ValidBoxes_DeterministicPerShopItemProduct_RejectsCorrupt()
    {
        var mp4 = BuildMinimalMp4();
        using (var ms = new MemoryStream(mp4, writable: false))
        {
            var boxes = Mp4Md5Changer.ReadTopBoxes(ms);
            Assert.NotNull(boxes);
            Assert.Equal(2, boxes.Count);
            Assert.Equal("ftyp", boxes[0].Type);
            Assert.Equal("mdat", boxes[1].Type);
        }

        var t1 = Mp4Md5Changer.Trailer(1001, 5001, "9001");
        var t2 = Mp4Md5Changer.Trailer(1001, 5001, "9001");
        var tOtherShop = Mp4Md5Changer.Trailer(1002, 5001, "9001");
        var tOtherPid = Mp4Md5Changer.Trailer(1001, 5001, "9002");

        Assert.Equal(Mp4Md5Changer.TrailerBytes, t1.Length);
        Assert.Equal("free", Encoding.Latin1.GetString(t1, 4, 4));
        Assert.Equal(40u, BinaryPrimitives.ReadUInt32BigEndian(t1));
        Assert.Equal(t1, t2);
        Assert.NotEqual(t1, tOtherShop);
        Assert.NotEqual(t1, tOtherPid);

        var outBytes = Mp4Md5Changer.TryAppend(mp4, 1001, 5001, "9001");
        Assert.NotNull(outBytes);
        Assert.Equal(mp4.Length + 40, outBytes.Length);
        Assert.Equal(mp4, outBytes[..mp4.Length]);
        Assert.Equal(t1, outBytes[mp4.Length..]);

        Assert.Null(Mp4Md5Changer.TryAppend([], 1001, 5001));
        Assert.Null(Mp4Md5Changer.TryAppend([0x00, 0x00, 0x00, 0x20, (byte)'f', (byte)'t', (byte)'y', (byte)'p'], 1001, 5001));
        Assert.Null(Mp4Md5Changer.TryAppend(mp4[..^1], 1001, 5001));
    }

    // ── VideoKnownStore ──────────────────────────────────────────────────────────────────────

    [Fact]
    public void VideoKnownStore_DedupeOrdersPersistsAndCaps()
    {
        var path = Path.Combine(_tempDir, VideoKnownStore.FileName);
        var store = new VideoKnownStore(path);

        Assert.Empty(store.Get(100));
        Assert.Equal(3, store.Add(100, [10, 20, 30, 0, -5]));
        Assert.Equal([10L, 20L, 30L], store.Get(100));

        // Re-adding 10 moves it to the end (most recent)
        Assert.Equal(4, store.Add(100, [40, 10, 40]));
        Assert.Equal([20L, 30L, 10L, 40L], store.Get(100));

        // Persistence reload
        var reloaded = new VideoKnownStore(path);
        Assert.Equal([20L, 30L, 10L, 40L], reloaded.Get(100));

        // Cap at MaxIdsPerShop
        var many = Enumerable.Range(1, VideoKnownStore.MaxIdsPerShop + 50).Select(i => (long)i).ToList();
        Assert.Equal(VideoKnownStore.MaxIdsPerShop, reloaded.Add(200, many));
        var got200 = reloaded.Get(200);
        Assert.Equal(VideoKnownStore.MaxIdsPerShop, got200.Count);
        Assert.Equal(51L, got200[0]);
        Assert.Equal(VideoKnownStore.MaxIdsPerShop + 50L, got200[^1]);
    }

    // ── VideoSourceMap & VideoSourceReader ───────────────────────────────────────────────────

    [Fact]
    public async Task VideoSourceReader_ReadsXlsx_ExactSyntheticAndCloneSuffix_AndMissingSheetError()
    {
        var xlsx = Path.Combine(_tempDir, "video-src.xlsx");
        CreateSampleSourceWorkbook(xlsx);

        var reader = new VideoSourceReader();
        var sheets = await reader.ListSheetsAsync(xlsx);
        Assert.Equal(["Main", "Other"], sheets);

        var map = await reader.ReadSheetAsync(xlsx, "Main");
        Assert.Equal("Main", map.ActualSheetName);
        Assert.Equal(3, map.RowCount);
        Assert.Equal(2, map.BaseSkuCount);
        Assert.Equal(3, map.DistinctItemIdCount);

        // Exact SKU match (returns both distinct item IDs for N0001)
        var exact = map.Resolve(" n0001 ");
        Assert.NotNull(exact);
        Assert.Equal("N0001", exact.Value.GroupKey);
        Assert.Equal([111111L, 222222L], exact.Value.ItemIds);

        // Synthetic duplicate suffix (N0001A maps to the second row's itemId)
        var syn = map.Resolve("N0001A");
        Assert.NotNull(syn);
        Assert.Equal("N0001A", syn.Value.GroupKey);
        Assert.Equal([222222L], syn.Value.ItemIds);

        // Clone suffix (-ABCDE) collapses back to base group N0038
        var clone = map.Resolve("N0038-MELXB");
        Assert.NotNull(clone);
        Assert.Equal("N0038", clone.Value.GroupKey);
        Assert.Equal([333333L], clone.Value.ItemIds);

        // Invalid suffix length (not 4..8 uppercase ASCII)
        Assert.Null(map.Resolve("N0038-AB"));
        Assert.Null(map.Resolve("UNKNOWN"));

        // Missing sheet error
        var ex = await Assert.ThrowsAsync<InvalidOperationException>(() => reader.ReadSheetAsync(xlsx, "Missing"));
        Assert.Contains("Missing", ex.Message);
    }

    // ── VideoService ─────────────────────────────────────────────────────────────────────────

    [Fact]
    public async Task VideoService_LocalValid_AndNoneJson_AndLedgerVsHubSkuLookup()
    {
        var videosDir = Path.Combine(_tempDir, "videos");
        Directory.CreateDirectory(videosDir);
        var mp4 = BuildMinimalMp4();
        WriteLocalVideo(videosDir, 10001, mp4, "vid-aaa");
        VideoNone.Write(new LocalMediaSettings("", videosDir), 10002, "no video", null, DateTimeOffset.UtcNow, VideoNoneReason.NoVideo);

        await _store.RecordExportedSkusAsync(
            "shop-key-1",
            888,
            "batch-1",
            [("LEDGER-1", 10001L)],
            DateTimeOffset.UtcNow);

        var service = new VideoService(
            _store,
            () => new LocalMediaSettings("", videosDir),
            (ids, _) => Task.FromResult<IReadOnlyList<HarvestedItemData>>(
                ids.Select(id => HarvestedWithVideo(id, id == 10001 ? "vid-aaa" : "vid-bbb")).ToList()),
            hubSkuLookup: (skus, _) => Task.FromResult<IReadOnlyList<ProductSkuRow>>(
                skus.Contains("HUB-2", StringComparer.OrdinalIgnoreCase)
                    ? [new ProductSkuRow("acc", "s1", 2, "HUB-2", "10002", "https://shopee.vn/p-i.99.10002")]
                    : []));

        var rows = await service.PlanAsync(
            888,
            [
                new VideoPlanInput(JsonValue.Create(1), "LEDGER-1", "live"),
                new VideoPlanInput(JsonValue.Create("2"), "HUB-2", "live"),
                new VideoPlanInput(JsonValue.Create(3), "MISSING-3", "live"),
                new VideoPlanInput(JsonValue.Create(4), "", "live"),
            ],
            CancellationToken.None);

        Assert.Equal(VideoPlanRow.Ready, rows[0].Status);
        Assert.Equal(10001L, rows[0].ItemIdGoc);
        Assert.Equal(mp4.Length + 40, rows[0].Bytes);
        Assert.Equal(15.0, rows[0].DurationSec);

        Assert.Equal(VideoPlanRow.Skip, rows[1].Status);
        Assert.Equal(10002L, rows[1].ItemIdGoc);
        Assert.Contains(VideoNoneReason.NoVideo, rows[1].Reason);

        Assert.Equal(VideoPlanRow.Skip, rows[2].Status);
        Assert.Equal(VideoReasons.NotInLedger, rows[2].Reason);

        Assert.Equal(VideoPlanRow.Skip, rows[3].Status);
        Assert.Equal(VideoReasons.NoSku, rows[3].Reason);
    }

    [Fact]
    public async Task VideoService_HubFallback_UsesManifestMetaCacheAndSameVideoIdCheck()
    {
        var emptyLocalDir = Path.Combine(_tempDir, "empty-videos");
        var cacheDir = Path.Combine(_tempDir, "video-cache");
        var mp4 = BuildMinimalMp4();
        var mp4Md5 = LocalMediaIo.Md5Hex(mp4);

        var oldMeta = new VideoMeta(
            VideoMeta.CurrentVersion, 70001, "2026-01-01T00:00:00Z", "https://cdn/old.mp4",
            "vid-old", 12, mp4.Length, mp4Md5, "video/mp4", true, null);
        var oldMetaBytes = JsonSerializer.SerializeToUtf8Bytes(oldMeta, LocalMediaIo.JsonOptions);
        var oldMetaName = HubVideoFiles.MetaName(70001, mp4Md5, oldMetaBytes);

        var goodMeta = new VideoMeta(
            VideoMeta.CurrentVersion, 70001, "2026-01-02T00:00:00Z", "https://cdn/new.mp4",
            "vn-11110105-6v8h1-good", 20, mp4.Length, mp4Md5, "video/mp4", true, null);
        var goodMetaBytes = JsonSerializer.SerializeToUtf8Bytes(goodMeta, LocalMediaIo.JsonOptions);
        var goodMetaName = HubVideoFiles.MetaName(70001, mp4Md5, goodMetaBytes);
        var mp4Name = HubVideoFiles.Mp4Name(70001, mp4Md5);

        using var handler = new StubHandler(async (req, ct) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            if (path == HubRoutes.Manifest)
            {
                var manifest = new[]
                {
                    new FileManifestEntry { Name = mp4Name, Version = 1, Hash = mp4Md5, Size = mp4.Length, Mtime = DateTimeOffset.UtcNow },
                    new FileManifestEntry { Name = oldMetaName, Version = 1, Hash = "h1", Size = oldMetaBytes.Length, Mtime = DateTimeOffset.UtcNow },
                    new FileManifestEntry { Name = goodMetaName, Version = 1, Hash = "h2", Size = goodMetaBytes.Length, Mtime = DateTimeOffset.UtcNow.AddMinutes(-5) },
                };
                return JsonResp(HttpStatusCode.OK, JsonSerializer.Serialize(manifest, SidecarJson.HubJsonOptions));
            }

            if (path == HubRoutes.Files + EncodeTestPath(oldMetaName))
                return BytesResp(HttpStatusCode.OK, oldMetaBytes);
            if (path == HubRoutes.Files + EncodeTestPath(goodMetaName))
                return BytesResp(HttpStatusCode.OK, goodMetaBytes);
            if (path == HubRoutes.Files + EncodeTestPath(mp4Name))
                return BytesResp(HttpStatusCode.OK, mp4);

            await Task.CompletedTask;
            return JsonResp(HttpStatusCode.NotFound, """{"error":"not-found"}""");
        });

        _db.SaveHubConfig(new HubConfigSaveInput("https://hub.example", "tok", false, "M-VID", false));
        using var http = new HttpClient(handler);
        using var hubClient = new HubSyncClient(http);
        var hubSource = new SidecarHubVideoSource(_db, hubClient);

        await _store.RecordExportedSkusAsync(
            "shop-k",
            777,
            "batch-h",
            [("HUBVID-1", 70001L)],
            DateTimeOffset.UtcNow);

        var service = new VideoService(
            _store,
            () => new LocalMediaSettings("", emptyLocalDir),
            (ids, _) => Task.FromResult<IReadOnlyList<HarvestedItemData>>(
                ids.Select(id => HarvestedWithVideo(id, "api/v4/11110105/mms/vn-11110105-6v8h1-good.1600008.mp4")).ToList()),
            hubVideos: hubSource,
            cacheDir: cacheDir);

        var plan = await service.PlanAsync(777, [new VideoPlanInput(JsonValue.Create(99), "HUBVID-1", "live")], CancellationToken.None);
        Assert.Single(plan);
        Assert.Equal(VideoPlanRow.Ready, plan[0].Status);
        Assert.Equal(20, plan[0].DurationSec);
        Assert.Equal(mp4.Length + 40, plan[0].Bytes);

        // Downloads MP4 into cache and appends 40-byte free box
        var fileRes = await service.PrepareFileAsync(777, 70001, CancellationToken.None, "99");
        Assert.True(fileRes.Ready);
        Assert.Equal(mp4.Length + 40, fileRes.Content!.Length);
        Assert.True(File.Exists(Path.Combine(cacheDir, $"hv-70001-{mp4Md5}.mp4")));
    }

    [Fact]
    public async Task VideoService_ConfiguredSource_RotatesCloneVariantsDeterministically()
    {
        var xlsx = Path.Combine(_tempDir, "rotate.xlsx");
        CreateSampleSourceWorkbook(xlsx);
        var videosDir = Path.Combine(_tempDir, "rot-videos");
        Directory.CreateDirectory(videosDir);
        var mp4 = BuildMinimalMp4();
        WriteLocalVideo(videosDir, 111111, mp4, "vid-111");
        WriteLocalVideo(videosDir, 222222, mp4, "vid-222");

        var provider = new VideoSourceProvider();
        provider.Configure(xlsx, "Main");

        var service = new VideoService(
            _store,
            () => new LocalMediaSettings("", videosDir),
            (ids, _) => Task.FromResult<IReadOnlyList<HarvestedItemData>>(
                ids.Select(id => HarvestedWithVideo(id, id == 111111 ? "vid-111" : "vid-222")).ToList()),
            configuredSource: ct => provider.GetStateAsync(ct));

        var plan = await service.PlanAsync(
            555,
            [
                new VideoPlanInput(JsonValue.Create(1), "N0001-AAAA", "live"),
                new VideoPlanInput(JsonValue.Create(2), "N0001-BBBB", "live"),
            ],
            CancellationToken.None);

        Assert.All(plan, r => Assert.Equal(VideoPlanRow.Ready, r.Status));
        var chosen = plan.Select(r => r.ItemIdGoc).ToHashSet();
        Assert.Equal([111111L, 222222L], chosen.OrderBy(x => x));
    }

    // ── SidecarDb migration & round CRUD ─────────────────────────────────────────────────────

    [Fact]
    public void SidecarDb_MigratesOldPmExportSettings_PreservesOmittedFields_ImportsLocalMedia_AndRoundCrud()
    {
        // Create an old DB schema without the 3 new columns or pm_video_round_shops
        var oldDir = Path.Combine(_tempDir, "old-db");
        Directory.CreateDirectory(oldDir);
        var oldDbPath = Path.Combine(oldDir, "sidecar.db");
        using (var conn = new SqliteConnection($"Data Source={oldDbPath}"))
        {
            conn.Open();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = """
                CREATE TABLE pm_export_settings (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    size_chart_image_path TEXT NOT NULL DEFAULT '',
                    export_directory TEXT NOT NULL DEFAULT '',
                    skip_missing_hub_images INTEGER NOT NULL DEFAULT 0,
                    shared_workbook_path TEXT NOT NULL DEFAULT '',
                    shared_sheet_mode TEXT NOT NULL DEFAULT 'match',
                    shared_sheet TEXT NOT NULL DEFAULT '',
                    shared_from_row INTEGER NOT NULL DEFAULT 0,
                    shared_to_row INTEGER NOT NULL DEFAULT 0,
                    shared_template_paths_json TEXT NOT NULL DEFAULT '[]',
                    drop_out_of_stock INTEGER NOT NULL DEFAULT 0,
                    allow_duplicate_links INTEGER NOT NULL DEFAULT 1,
                    updated_at TEXT NOT NULL
                );
                INSERT INTO pm_export_settings (id, size_chart_image_path, export_directory, updated_at)
                VALUES (1, 'C:\size.png', 'C:\out', '2026-01-01T00:00:00Z');
                """;
            cmd.ExecuteNonQuery();
        }

        var migrated = new SidecarDb(oldDir);
        var initial = migrated.GetPmExportSettings();
        Assert.Equal(@"C:\size.png", initial.SizeChartImagePath);
        Assert.Equal(string.Empty, initial.LocalVideoDirectory);
        Assert.Equal(string.Empty, initial.VideoSourcePath);
        Assert.Equal(string.Empty, initial.VideoSourceSheet);

        // Save with legacy local-media.json import when LocalVideoDirectory is empty
        var legacyAccounts = Path.Combine(_tempDir, "seller-accounts.json");
        var legacyMedia = Path.Combine(_tempDir, "local-media.json");
        File.WriteAllText(legacyAccounts, """{"Settings":{"ExportDirectory":"C:\\exp"},"Accounts":[]}""");
        File.WriteAllText(legacyMedia, """{"imagesDir":"D:\\img","videosDir":"D:\\custom-videos"}""");

        var importRes = migrated.ImportLegacyProductManConfig(legacyAccounts, legacyMedia);
        Assert.True(importRes.ImportedSettings);
        Assert.Equal(@"D:\custom-videos", migrated.GetPmExportSettings().LocalVideoDirectory);

        // Explicit save via RPC omitting video fields preserves existing values
        using var hubClient = new HubSyncClient();
        var dispatcher = new SidecarDispatcher(migrated, hubClient);

        var saveWithSource = CallSync(dispatcher, 1, "pm.saveExportSettings", new
        {
            sizeChartImagePath = @"C:\size.png",
            exportDirectory = @"C:\exp",
            skipMissingHubImages = false,
            sharedWorkbookPath = "",
            sharedSheetMode = "match",
            sharedSheet = "",
            sharedFromRow = 0,
            sharedToRow = 0,
            sharedTemplatePaths = Array.Empty<string>(),
            dropOutOfStock = false,
            allowDuplicateLinks = true,
            localVideoDirectory = @"D:\my-vids",
            videoSourcePath = @"D:\src.xlsx",
            videoSourceSheet = "Main",
        });
        Assert.Equal(@"D:\my-vids", saveWithSource.GetProperty("settings").GetProperty("localVideoDirectory").GetString());

        // Omit all 3 fields -> preserved
        var saveOmitted = CallSync(dispatcher, 2, "pm.saveExportSettings", new
        {
            sizeChartImagePath = @"C:\size2.png",
            exportDirectory = @"C:\exp",
            skipMissingHubImages = false,
            sharedWorkbookPath = "",
            sharedSheetMode = "match",
            sharedSheet = "",
            sharedFromRow = 0,
            sharedToRow = 0,
            sharedTemplatePaths = Array.Empty<string>(),
            dropOutOfStock = false,
            allowDuplicateLinks = true,
        });
        Assert.Equal(@"C:\size2.png", saveOmitted.GetProperty("settings").GetProperty("sizeChartImagePath").GetString());
        Assert.Equal(@"D:\my-vids", saveOmitted.GetProperty("settings").GetProperty("localVideoDirectory").GetString());
        Assert.Equal(@"D:\src.xlsx", saveOmitted.GetProperty("settings").GetProperty("videoSourcePath").GetString());
        Assert.Equal("Main", saveOmitted.GetProperty("settings").GetProperty("videoSourceSheet").GetString());

        // Explicit empty string clears the field
        var saveCleared = CallSync(dispatcher, 3, "pm.saveExportSettings", new
        {
            sizeChartImagePath = @"C:\size2.png",
            exportDirectory = @"C:\exp",
            skipMissingHubImages = false,
            sharedWorkbookPath = "",
            sharedSheetMode = "match",
            sharedSheet = "",
            sharedFromRow = 0,
            sharedToRow = 0,
            sharedTemplatePaths = Array.Empty<string>(),
            dropOutOfStock = false,
            allowDuplicateLinks = true,
            videoSourcePath = "",
            videoSourceSheet = "",
        });
        Assert.Equal(@"D:\my-vids", saveCleared.GetProperty("settings").GetProperty("localVideoDirectory").GetString());
        Assert.Equal(string.Empty, saveCleared.GetProperty("settings").GetProperty("videoSourcePath").GetString());
        Assert.Equal(string.Empty, saveCleared.GetProperty("settings").GetProperty("videoSourceSheet").GetString());

        // pm_video_round_shops CRUD
        migrated.UpsertPmVideoRoundShop(7, "row-1", 1001, "Shop One", "done", "ok 5");
        migrated.UpsertPmVideoRoundShop(7, "row-2", 1002, "Shop Two", "rejected", "blocked");
        migrated.UpsertPmVideoRoundShop(8, "row-x", 2001, "Other", "done", "ok");

        var round7 = migrated.GetPmVideoRound(7);
        Assert.Equal(2, round7.Count);
        Assert.Equal("done", round7.Single(e => e.RowKey == "row-1").Status);
        Assert.Equal("rejected", round7.Single(e => e.RowKey == "row-2").Status);

        Assert.Throws<SidecarValidationException>(() =>
            migrated.UpsertPmVideoRoundShop(7, "row-3", 1003, "Bad", "unknown", ""));

        Assert.Equal(2, migrated.ResetPmVideoRound(7));
        Assert.Empty(migrated.GetPmVideoRound(7));
        Assert.Single(migrated.GetPmVideoRound(8));
    }

    // ── SidecarDispatcher end-to-end for all 8 pm.video* RPC methods ─────────────────────────

    [Fact]
    public async Task SidecarDispatcher_All8VideoRpcMethods_WorkEndToEnd()
    {
        var xlsx = Path.Combine(_tempDir, "rpc-video.xlsx");
        CreateSampleSourceWorkbook(xlsx);

        var videosDir = Path.Combine(_tempDir, "rpc-videos");
        Directory.CreateDirectory(videosDir);
        var mp4 = BuildMinimalMp4();
        WriteLocalVideo(videosDir, 111111, mp4, "vid-111");
        WriteLocalVideo(videosDir, 222222, mp4, "vid-222");

        _db.SavePmExportSettings(new PmExportSettingsDto(
            SizeChartImagePath: "",
            ExportDirectory: "",
            SkipMissingHubImages: false,
            SharedWorkbookPath: "",
            SharedSheetMode: "match",
            SharedSheet: "",
            SharedFromRow: 0,
            SharedToRow: 0,
            SharedTemplatePaths: [],
            DropOutOfStock: false,
            AllowDuplicateLinks: true,
            LocalVideoDirectory: videosDir,
            VideoSourcePath: "",
            VideoSourceSheet: ""));

        using var hubClient = new HubSyncClient();
        var videoManager = new ProductManVideoManager(
            _db,
            hubClient,
            _store,
            fetchHub: (ids, _) => Task.FromResult<IReadOnlyList<HarvestedItemData>>(
                ids.Select(id => HarvestedWithVideo(id, id == 111111 ? "vid-111" : "vid-222")).ToList()),
            hubSkuLookup: (_, _) => Task.FromResult<IReadOnlyList<ProductSkuRow>>([]));
        var dispatcher = new SidecarDispatcher(_db, hubClient, videoManager: videoManager);

        // 1a. pm.videoInspectSource empty path
        var inspectEmpty = await CallAsync(dispatcher, 1, "pm.videoInspectSource", new { sourcePath = "" });
        Assert.True(inspectEmpty.GetProperty("ok").GetBoolean());
        Assert.False(inspectEmpty.GetProperty("loaded").GetBoolean());
        Assert.Contains("Đang để trống", inspectEmpty.GetProperty("summaryText").GetString());

        // 1b. pm.videoInspectSource real xlsx
        var inspectOk = await CallAsync(dispatcher, 2, "pm.videoInspectSource", new { sourcePath = xlsx, sheetName = "Main" });
        Assert.True(inspectOk.GetProperty("ok").GetBoolean());
        Assert.True(inspectOk.GetProperty("loaded").GetBoolean());
        Assert.Equal("Main", inspectOk.GetProperty("selectedSheet").GetString());
        Assert.Equal(2, inspectOk.GetProperty("baseSkuCount").GetInt32());
        Assert.Equal(3, inspectOk.GetProperty("distinctItemIdCount").GetInt32());
        Assert.Equal(3, inspectOk.GetProperty("rowCount").GetInt32());

        // 2. pm.videoPlan
        var plan = await CallAsync(dispatcher, 3, "pm.videoPlan", new
        {
            shopId = 9001,
            sourcePath = xlsx,
            sourceSheet = "Main",
            items = new object[]
            {
                new { productId = 50001, sku = "N0001A", kind = "live" },
                new { productId = "50002", sku = "NOPE", kind = "live" },
            },
        });
        Assert.True(plan.GetProperty("ok").GetBoolean());
        var planItems = plan.GetProperty("items");
        Assert.Equal(2, planItems.GetArrayLength());
        Assert.Equal("ready", planItems[0].GetProperty("status").GetString());
        Assert.Equal(222222L, planItems[0].GetProperty("itemIdGoc").GetInt64());
        Assert.Equal(mp4.Length + 40, planItems[0].GetProperty("bytes").GetInt64());
        Assert.Equal("skip", planItems[1].GetProperty("status").GetString());
        Assert.Equal("50002", planItems[1].GetProperty("productId").GetString());

        // 3. pm.videoPrepareFile
        var prepared = await CallAsync(dispatcher, 4, "pm.videoPrepareFile", new
        {
            shopId = 9001,
            itemId = 222222,
            productId = 50001,
        });
        Assert.True(prepared.GetProperty("ok").GetBoolean());
        var filePath = prepared.GetProperty("filePath").GetString();
        Assert.NotNull(filePath);
        Assert.True(File.Exists(filePath));
        Assert.Equal(mp4.Length + 40, prepared.GetProperty("bytes").GetInt64());
        Assert.Equal(mp4.Length + 40, new FileInfo(filePath).Length);

        // 4. pm.videoKnownAdd + 5. pm.videoKnownGet
        var added = await CallAsync(dispatcher, 5, "pm.videoKnownAdd", new { shopId = 9001, ids = new[] { 101L, 102L } });
        Assert.Equal(2, added.GetProperty("count").GetInt32());
        var known = await CallAsync(dispatcher, 6, "pm.videoKnownGet", new { shopId = 9001 });
        Assert.Equal([101L, 102L], known.GetProperty("ids").EnumerateArray().Select(e => e.GetInt64()).ToArray());

        // 6. pm.videoRoundMark + 7. pm.videoRoundGet + 8. pm.videoRoundReset
        var marked = await CallAsync(dispatcher, 7, "pm.videoRoundMark", new
        {
            profileId = 42,
            rowKey = "shop-row-a",
            shopId = 9001,
            shopName = "Alpha",
            status = "done",
            summary = "1 gắn, 1 bỏ qua",
        });
        Assert.True(marked.GetProperty("ok").GetBoolean());

        var round = await CallAsync(dispatcher, 8, "pm.videoRoundGet", new { profileId = 42 });
        var entries = round.GetProperty("entries");
        Assert.Equal(1, entries.GetArrayLength());
        Assert.Equal("shop-row-a", entries[0].GetProperty("rowKey").GetString());
        Assert.Equal("done", entries[0].GetProperty("status").GetString());

        var reset = await CallAsync(dispatcher, 9, "pm.videoRoundReset", new { profileId = 42 });
        Assert.Equal(1, reset.GetProperty("cleared").GetInt32());
        var afterReset = await CallAsync(dispatcher, 10, "pm.videoRoundGet", new { profileId = 42 });
        Assert.Empty(afterReset.GetProperty("entries").EnumerateArray());
    }

    // ── Helpers ──────────────────────────────────────────────────────────────────────────────

    private static byte[] BuildMinimalMp4()
    {
        var ftyp = new byte[20];
        BinaryPrimitives.WriteUInt32BigEndian(ftyp, 20);
        "ftypisom"u8.CopyTo(ftyp.AsSpan(4));
        "isom"u8.CopyTo(ftyp.AsSpan(16));

        var mdat = new byte[16];
        BinaryPrimitives.WriteUInt32BigEndian(mdat, 16);
        "mdat"u8.CopyTo(mdat.AsSpan(4));
        mdat[8] = 0xAA;
        mdat[15] = 0x55;

        return [.. ftyp, .. mdat];
    }

    private static void WriteLocalVideo(string dir, long itemId, byte[] mp4, string videoId)
    {
        File.WriteAllBytes(Path.Combine(dir, $"{itemId}.mp4"), mp4);
        var meta = new VideoMeta(
            VideoMeta.CurrentVersion,
            itemId,
            "2026-01-01T00:00:00Z",
            "https://cdn/test.mp4",
            videoId,
            15.0,
            mp4.Length,
            LocalMediaIo.Md5Hex(mp4),
            "video/mp4",
            true,
            null);
        LocalMediaIo.WriteAtomicText(Path.Combine(dir, $"{itemId}.json"), JsonSerializer.Serialize(meta, LocalMediaIo.JsonOptions));
    }

    private static HarvestedItemData HarvestedWithVideo(long itemId, string videoId)
    {
        var json = JsonSerializer.Serialize(new
        {
            data = new
            {
                product_images = new
                {
                    video = new { vid = videoId },
                },
            },
        });
        using var doc = JsonDocument.Parse(json);
        return new HarvestedItemData(itemId, 100, DateTimeOffset.UtcNow, doc.RootElement.Clone(), HasVideo: true);
    }

    private static void CreateSampleSourceWorkbook(string path)
    {
        using var wb = new XLWorkbook();
        var main = wb.AddWorksheet("Main");
        main.Cell(1, 1).Value = "SKU";
        main.Cell(1, 2).Value = "Link";
        main.Cell(2, 1).Value = "N0001";
        main.Cell(2, 2).Value = "https://shopee.vn/item-i.10.111111";
        main.Cell(3, 1).Value = "N0001";
        main.Cell(3, 2).Value = "https://shopee.vn/item-i.10.222222";
        main.Cell(4, 1).Value = "N0038";
        main.Cell(4, 2).Value = "https://shopee.vn/item-i.10.333333";

        var other = wb.AddWorksheet("Other");
        other.Cell(1, 1).Value = "SKU";
        other.Cell(1, 2).Value = "Link";
        other.Cell(2, 1).Value = "X0001";
        other.Cell(2, 2).Value = "https://shopee.vn/item-i.10.444444";

        wb.SaveAs(path);
    }

    private static string EncodeTestPath(string name) =>
        string.Join('/', name.Replace('\\', '/').Split('/').Select(Uri.EscapeDataString));

    private static JsonElement CallSync(SidecarDispatcher dispatcher, int id, string method, object? @params = null) =>
        CallAsync(dispatcher, id, method, @params).GetAwaiter().GetResult();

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

    private static HttpResponseMessage JsonResp(HttpStatusCode status, string json) =>
        new(status) { Content = new StringContent(json, Encoding.UTF8, "application/json") };

    private static HttpResponseMessage BytesResp(HttpStatusCode status, byte[] bytes) =>
        new(status) { Content = new ByteArrayContent(bytes) };

    private sealed class StubHandler(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> responder) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            responder(request, cancellationToken);
    }
}
