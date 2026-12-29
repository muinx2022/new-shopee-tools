using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using ClosedXML.Excel;
using Microsoft.Data.Sqlite;
using Shopee.Core.Harvest;
using Shopee.Core.MassUpload;
using Shopee.Core.MassUpload.Export;
using Shopee.Core.MassUpload.Images;
using Shopee.Sidecar.Data;
using Shopee.Sidecar.Hub;
using Shopee.Sidecar.ProductMan;
using Shopee.Sidecar.Rpc;
using Xunit;

namespace Shopee.Sidecar.Tests;

public sealed class ProductManM2Tests : IDisposable
{
    private readonly string _tempDir;
    private readonly SidecarDb _db;

    public ProductManM2Tests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), $"shopee-sidecar-m2-tests-{Guid.NewGuid():N}");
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
    public void AttributeDictionary_LoadsEmbeddedJson_AndTranslatesFemaleToNu()
    {
        var ok = AttributeDictionary.Default.TryTranslate(100022, "Female", out var vn);
        Assert.True(ok);
        Assert.Equal("Nữ", vn);

        var patternOk = AttributeDictionary.Default.TryTranslate(999999, "12 Months", out var monthsVn);
        Assert.True(patternOk);
        Assert.Equal("12 tháng", monthsVn);
    }

    [Fact]
    public void VariationStandard_LoadsEmbeddedJson_AndCoversCategory100017()
    {
        Assert.True(VariationStandard.Default.Covers(100017));
        Assert.False(VariationStandard.Default.Covers(999999999));
    }

    [Fact]
    public void BulkExportSheetMatcher_ExactNormalizedMatch_NoSubstringFalsePositive()
    {
        var sheets = new[] { "abc1", "Shop   Alpha", "Beta Store" };

        Assert.Null(BulkExportSheetMatcher.MatchSheet(sheets, "abc"));
        Assert.Equal("Shop   Alpha", BulkExportSheetMatcher.MatchSheet(sheets, "  shop alpha  "));
        Assert.Equal("Beta Store", BulkExportSheetMatcher.MatchSheet(sheets, "Unknown", hubShopName: "beta   store"));
    }

    [Fact]
    public void BulkExportSheetMatcher_MatchesAcrossUnicodeNfcAndNfd()
    {
        const string nfc = "Thời Trang Nữ";
        var nfd = nfc.Normalize(NormalizationForm.FormD);
        Assert.NotEqual(nfc, nfd);

        Assert.Equal(nfc, BulkExportSheetMatcher.Normalize($"  {nfd}  "));
        Assert.Equal(nfd, BulkExportSheetMatcher.MatchSheet([nfd], nfc));
        Assert.Equal(nfc, BulkExportSheetMatcher.MatchSheet([nfc], nfd));
    }

    [Fact]
    public void HarvestWorkbookReader_ResolveWorkbookPath_StripsQuotesAndMatchesUnicodeNormalization()
    {
        var subDir = Path.Combine(_tempDir, $"unicode-{Guid.NewGuid():N}");
        Directory.CreateDirectory(subDir);
        try
        {
            var nfcName = "Báo Cáo Sản Phẩm.xlsx";
            var nfdName = nfcName.Normalize(NormalizationForm.FormD);
            var actualPath = Path.Combine(subDir, nfdName);
            CreateSourceWorkbook(actualPath, "Shop NFC", []);

            var nfcQueryPath = Path.Combine(subDir, nfcName);
            Assert.Equal(actualPath, HarvestWorkbookReader.ResolveWorkbookPath($"  \"{nfcQueryPath}\"  "));
            Assert.Equal(actualPath, HarvestWorkbookReader.ResolveWorkbookPath($"  '{actualPath}'  "));
            Assert.Equal(["Shop NFC"], HarvestWorkbookReader.ListSheetNames($"\"{nfcQueryPath}\""));

            var unmatched = $"  \"{Path.Combine(subDir, "khong-ton-tai.xlsx")}\"  ";
            Assert.Equal(Path.Combine(subDir, "khong-ton-tai.xlsx"), HarvestWorkbookReader.ResolveWorkbookPath(unmatched));
            Assert.Equal(string.Empty, HarvestWorkbookReader.ResolveWorkbookPath("   "));
        }
        finally
        {
            if (Directory.Exists(subDir))
            {
                Directory.Delete(subDir, recursive: true);
            }
        }
    }

    [Fact]
    public async Task HarvestWorkbookReader_And_ExportSourceReader_HandleDuplicateLinksWithSkuSuffixes()
    {
        var workbookPath = Path.Combine(_tempDir, "source.xlsx");
        CreateSourceWorkbook(workbookPath, "Shop Alpha",
        [
            ("https://shopee.vn/ao-nu-dep-i.12345.99887766", "B1001"),
            ("https://shopee.vn/ao-nu-dep-i.12345.99887766", "B1001"),
            ("https://shopee.vn/ao-nu-dep-i.12345.99887766", "B1001"),
            ("https://shopee.vn/ao-nu-dep-i.12345.99887766", "B1001A"),
        ]);

        var sheets = HarvestWorkbookReader.ListSheetNames(workbookPath);
        Assert.Equal(["Shop Alpha"], sheets);

        var source = await ExportSourceReader.ReadAsync(workbookPath, "Shop Alpha", fromRow: 0, toRow: 0, CancellationToken.None, allowDuplicateLinks: true);
        Assert.Equal(4, source.Items.Count);
        Assert.Equal("B1001", source.Items[0].Sku);
        Assert.Equal(0, source.Items[0].DuplicateIndex);
        Assert.Equal("B1001B", source.Items[1].Sku); // B1001A is reserved by row 5!
        Assert.Equal(1, source.Items[1].DuplicateIndex);
        Assert.Equal("B1001C", source.Items[2].Sku);
        Assert.Equal(2, source.Items[2].DuplicateIndex);
        Assert.Equal("B1001A", source.Items[3].Sku);
        Assert.Equal(3, source.Items[3].DuplicateIndex);
        Assert.NotNull(source.SkuWarnings);
        Assert.Equal(2, source.SkuWarnings!.Count);
    }

    [Fact]
    public void ImageMd5Changer_ProducesValidDistinctJpegAndPngMd5sPerShop()
    {
        var jpeg = CreateMinimalJpegBytes();
        var j1 = ImageMd5Changer.Change(jpeg, "shop-key-1", "img-001");
        var j2 = ImageMd5Changer.Change(jpeg, "shop-key-2", "img-001");
        var j1Repeat = ImageMd5Changer.Change(jpeg, "shop-key-1", "img-001");

        Assert.Equal("image/jpeg", j1.ContentType);
        Assert.Equal("image/jpeg", j2.ContentType);
        Assert.NotEqual(j1.Md5, j2.Md5);
        Assert.Equal(j1.Md5, j1Repeat.Md5);
        Assert.Equal(0xFF, j1.Bytes[0]);
        Assert.Equal(0xD8, j1.Bytes[1]);

        var png = CreateMinimalPngBytes();
        var p1 = ImageMd5Changer.Change(png, "shop-key-1", "sizechart:abc");
        var p2 = ImageMd5Changer.Change(png, "shop-key-2", "sizechart:abc");

        Assert.Equal("image/png", p1.ContentType);
        Assert.Equal("image/png", p2.ContentType);
        Assert.NotEqual(p1.Md5, p2.Md5);
        Assert.Equal(0x89, p1.Bytes[0]);
        Assert.Equal((byte)'P', p1.Bytes[1]);
    }

    [Fact]
    public async Task SidecarDispatcher_M2ExportRpcEndpoints_WorkEndToEnd()
    {
        var mediaStore = new ConcurrentDictionary<string, (byte[] Bytes, string ContentType)>(StringComparer.Ordinal);
        var deleteAllSawConfirm = false;

        using var hubHandler = new StubAsyncHandler(async (req, ct) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            if (req.Method == HttpMethod.Post && path == "/api/seller-shops/1001/by-sku")
            {
                return JsonResp(HttpStatusCode.OK, JsonSerializer.Serialize(new
                {
                    synced = true,
                    lastSyncAt = DateTimeOffset.UtcNow,
                    items = Array.Empty<object>(),
                }, SidecarJson.HubJsonOptions));
            }

            if (req.Method == HttpMethod.Post && path == HubRoutes.HarvestedProductsByItems)
            {
                var raw = JsonSerializer.Serialize(new
                {
                    data = new
                    {
                        item = new
                        {
                            item_id = 99887766L,
                            shop_id = 12345L,
                            title = "Áo thun nữ cotton co giãn phong cách Hàn Quốc",
                            description = new string('M', 120) + " chất liệu cotton thoáng mát dễ mặc hằng ngày.",
                            categories = new[]
                            {
                                new { catid = 100017L },
                                new { catid = 100026L },
                            },
                            tier_variations = new[]
                            {
                                new { name = "", options = new[] { "" }, images = Array.Empty<string>() },
                            },
                            models = new[]
                            {
                                new
                                {
                                    model_id = 1L,
                                    price = 15000000000L,
                                    price_before_discount = 18000000000L,
                                    has_stock = true,
                                    extinfo = new { tier_index = Array.Empty<int>() },
                                },
                            },
                            attributes = Array.Empty<object>(),
                        },
                        product_images = new
                        {
                            images = new[] { "vn-11134207-7r98o-img12345" },
                        },
                    },
                }, SidecarJson.HubJsonOptions);
                using var rawDoc = JsonDocument.Parse(raw);
                var payload = new
                {
                    items = new[]
                    {
                        new
                        {
                            itemId = 99887766L,
                            shopId = 12345L,
                            harvestedAt = DateTimeOffset.UtcNow,
                            raw = rawDoc.RootElement,
                            hasVideo = false,
                        },
                    },
                };
                return JsonResp(HttpStatusCode.OK, JsonSerializer.Serialize(payload, SidecarJson.HubJsonOptions));
            }

            if (req.Method == HttpMethod.Post && path == HubRoutes.SourceImagesLinks)
            {
                var body = JsonSerializer.Deserialize<SourceImageLinksRequest>(
                    await req.Content!.ReadAsStringAsync(ct), SidecarJson.HubJsonOptions)!;
                var items = (body.Ids ?? []).Select(id => new SourceImageLink(id, $"https://cdn.example.com/api/v/{id}.jpg")).ToList();
                return JsonResp(HttpStatusCode.OK, JsonSerializer.Serialize(new SourceImageLinksResponse(items, []), SidecarJson.HubJsonOptions));
            }

            if (req.Method == HttpMethod.Post && path == HubRoutes.SourceImagesLinksBatch)
            {
                return JsonResp(HttpStatusCode.NotFound, """{"error":"not-found"}""");
            }

            if (req.Method == HttpMethod.Put && path == HubRoutes.PublicMedia)
            {
                var bytes = await req.Content!.ReadAsByteArrayAsync(ct);
                var mediaPath = "/api/media/sizechart-test.png";
                mediaStore[mediaPath] = (bytes, "image/png");
                var respObj = new PublicMediaUploadResponse(
                    mediaPath,
                    "https://media.example.com" + mediaPath,
                    DateTimeOffset.UtcNow.AddDays(7));
                return JsonResp(HttpStatusCode.OK, JsonSerializer.Serialize(respObj, SidecarJson.HubJsonOptions));
            }

            if (req.Method == HttpMethod.Delete && path.StartsWith(HubRoutes.PublicMedia + "/", StringComparison.Ordinal))
            {
                mediaStore.TryRemove(path, out _);
                return JsonResp(HttpStatusCode.OK, """{"ok":true}""");
            }

            if (req.Method == HttpMethod.Get && path == HubRoutes.SourceImagesStats)
            {
                return JsonResp(HttpStatusCode.OK, JsonSerializer.Serialize(new SourceImageStatsResponse(
                    DiskTotalBytes: 100_000_000_000,
                    DiskFreeBytes: 40_000_000_000,
                    SourceCount: 12,
                    SourceBytes: 5_000_000,
                    SourceMaxBytes: 10_000_000_000,
                    MediaCount: mediaStore.Count,
                    MediaBytes: mediaStore.Values.Sum(v => (long)v.Bytes.Length),
                    MediaMaxBytes: 5_000_000_000), SidecarJson.HubJsonOptions));
            }

            if (req.Method == HttpMethod.Delete && path == HubRoutes.SourceImages)
            {
                var reqObj = JsonSerializer.Deserialize<SourceImageDeleteAllRequest>(
                    await req.Content!.ReadAsStringAsync(ct), SidecarJson.HubJsonOptions);
                deleteAllSawConfirm = string.Equals(reqObj?.Confirm, SourceImageLimits.DeleteAllConfirm, StringComparison.Ordinal);
                return deleteAllSawConfirm
                    ? JsonResp(HttpStatusCode.OK, JsonSerializer.Serialize(new SourceImageDeleteAllResponse(12, 0, 5_000_000, "warn"), SidecarJson.HubJsonOptions))
                    : JsonResp(HttpStatusCode.BadRequest, """{"error":"bad-confirm"}""");
            }

            return JsonResp(HttpStatusCode.NotFound, """{"error":"not-found"}""");
        });

        using var fetchHandler = new StubAsyncHandler((req, _) =>
        {
            if (req.Method == HttpMethod.Get && mediaStore.TryGetValue(req.RequestUri!.AbsolutePath, out var item))
            {
                var resp = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new ByteArrayContent(item.Bytes),
                };
                resp.Content.Headers.ContentType = new MediaTypeHeaderValue(item.ContentType);
                return Task.FromResult(resp);
            }

            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.NotFound));
        });

        using var hubHttp = new HttpClient(hubHandler);
        using var hubClient = new HubSyncClient(hubHttp);
        using var fetchHttp = new HttpClient(fetchHandler);
        await using var exportManager = new ProductManExportManager(
            _db,
            hubClient,
            fetchClient: fetchHttp,
            workerOptions: new ImagePrepWorkerOptions { Interval = TimeSpan.FromMilliseconds(50) },
            exportOptions: new MassUploadExportOptions { ImagePollInterval = TimeSpan.FromMilliseconds(50) });

        var legacyPath = Path.Combine(_tempDir, "seller-accounts.json");
        var dispatcher = new SidecarDispatcher(_db, hubClient, exportManager, legacyConfigPath: legacyPath);

        // Seed Hub config, profile, and shop
        _db.SaveHubConfig(new HubConfigSaveInput("https://hub.example.com", "super-secret-token", false, "M-TEST", false));
        var profile = _db.SaveProfile(new ProfileSaveInput(null, "Main Profile", "xem", "subaccount"));
        _db.UpsertShopsFromPicker(profile.Id, [new PickerShopInput("row-1", "Shop Alpha", "alpha_login")], complete: true);
        _db.UpdateShopInfo(profile.Id, "row-1", 1001, "Shop Alpha");

        // Prepare real workbook, basic template, PNG size chart, export output dir, and mock legacy seller-accounts.json
        var workbookPath = Path.Combine(_tempDir, "source-m2.xlsx");
        var templatePath = Path.Combine(_tempDir, "template-basic.xlsx");
        var sizeChartPath = Path.Combine(_tempDir, "size-chart.png");
        var outputDir = Path.Combine(_tempDir, "exports");
        Directory.CreateDirectory(outputDir);

        CreateSourceWorkbook(workbookPath, "Shop Alpha",
        [
            ("https://shopee.vn/ao-thun-nu-i.12345.99887766", "B9001"),
        ]);
        CreateBasicTemplateWorkbook(templatePath, "1001");
        await File.WriteAllBytesAsync(sizeChartPath, CreateMinimalPngBytes());

        const string fakePassword = "FAKE_SHOPEE_PASSWORD_NEVER_IMPORT";
        const string fakeEmailPass = "FAKE_EMAIL_PASS_NEVER_IMPORT";
        const string fakeKiotKey = "FAKE_KIOT_KEY_NEVER_IMPORT";
        const string fakeStaticProxy = "1.2.3.4:8080:user:FAKE_PROXY_PASS";
        const string legacyImageKey = "aaaaaaaaaaaaaaaabbbbbbbbbbbbbbbb";

        await File.WriteAllTextAsync(legacyPath, JsonSerializer.Serialize(new
        {
            Version = 1,
            Settings = new
            {
                SharedProxy = new { KiotKey = fakeKiotKey, Static = fakeStaticProxy },
                SizeChartImagePath = sizeChartPath,
                ExportDirectory = outputDir,
                SkipMissingHubImages = false,
                SharedWorkbookPath = workbookPath,
                SharedSheetMode = "MatchByShopName",
                SharedSheet = "Shop Alpha",
                SharedFromRow = 2,
                SharedToRow = 0,
                SharedTemplatePaths = new[] { templatePath },
            },
            Accounts = new[]
            {
                new
                {
                    Id = "seller-1",
                    Label = "Shop Alpha",
                    ShopeeShopId = 1001L,
                    ImageKey = legacyImageKey,
                    ShopeePassword = fakePassword,
                    VerifyEmail = "mail@example.com",
                    VerifyEmailPassword = fakeEmailPass,
                    Defaults = new { StockPerVariation = 500, WeightGrams = 350, LengthCm = 15, WidthCm = 12, HeightCm = 8 },
                    Source = new { Sheet = "Shop Alpha" },
                },
            },
        }), Encoding.UTF8);

        // 1. pm.getExportConfig
        var initialCfg = await CallAsync(dispatcher, 1, "pm.getExportConfig");
        Assert.True(initialCfg.GetProperty("legacyConfigAvailable").GetBoolean());
        var discoveredShopId = initialCfg.GetProperty("shops")[0].GetProperty("discoveredShopId").GetInt64();

        // 2. pm.importLegacyConfig — assert settings & imageKey imported, NO secret leaked or stored in SQLite
        var importRes = await CallAsync(dispatcher, 2, "pm.importLegacyConfig");
        Assert.True(importRes.GetProperty("importedSettings").GetBoolean());
        Assert.Equal(1, importRes.GetProperty("matchedShops").GetInt32());
        var importJson = importRes.GetRawText();
        Assert.DoesNotContain(fakePassword, importJson);
        Assert.DoesNotContain(fakeEmailPass, importJson);
        Assert.DoesNotContain(fakeKiotKey, importJson);
        Assert.DoesNotContain(fakeStaticProxy, importJson);

        var dbText = ReadSharedText(_db.DbPath);
        var walPath = _db.DbPath + "-wal";
        if (File.Exists(walPath))
        {
            dbText += ReadSharedText(walPath);
        }
        Assert.DoesNotContain(fakePassword, dbText);
        Assert.DoesNotContain(fakeEmailPass, dbText);
        Assert.DoesNotContain(fakeKiotKey, dbText);
        Assert.DoesNotContain(fakeStaticProxy, dbText);

        var afterImportCfg = await CallAsync(dispatcher, 3, "pm.getExportConfig");
        Assert.Equal(workbookPath, afterImportCfg.GetProperty("settings").GetProperty("sharedWorkbookPath").GetString());
        Assert.Equal(legacyImageKey, afterImportCfg.GetProperty("shops")[0].GetProperty("imageKey").GetString());
        Assert.Equal(500, afterImportCfg.GetProperty("shops")[0].GetProperty("stockPerVariation").GetInt32());

        // 3. pm.saveExportSettings & pm.saveShopExportConfig
        var savedSettings = await CallAsync(dispatcher, 4, "pm.saveExportSettings", new
        {
            sizeChartImagePath = sizeChartPath,
            exportDirectory = outputDir,
            skipMissingHubImages = false,
            sharedWorkbookPath = workbookPath,
            sharedSheetMode = "match",
            sharedSheet = "Shop Alpha",
            sharedFromRow = 0,
            sharedToRow = 0,
            sharedTemplatePaths = new[] { templatePath },
            dropOutOfStock = false,
            allowDuplicateLinks = true,
        });
        Assert.True(savedSettings.GetProperty("saved").GetBoolean());

        var savedShop = await CallAsync(dispatcher, 5, "pm.saveShopExportConfig", new
        {
            discoveredShopId,
            stockPerVariation = 444,
            weightGrams = 300,
            lengthCm = 12,
            widthCm = 11,
            heightCm = 9,
            manualSheet = "Shop Alpha",
        });
        Assert.True(savedShop.GetProperty("saved").GetBoolean());
        Assert.Equal(444, savedShop.GetProperty("shop").GetProperty("stockPerVariation").GetInt32());

        // 4. pm.listWorkbookSheets & pm.describeTemplates
        var sheetsRes = await CallAsync(dispatcher, 6, "pm.listWorkbookSheets", new { workbookPath });
        Assert.Equal("Shop Alpha", sheetsRes.GetProperty("sheets")[0].GetString());

        var tplRes = await CallAsync(dispatcher, 7, "pm.describeTemplates", new { paths = new[] { templatePath } });
        Assert.True(tplRes.GetProperty("templates")[0].GetProperty("ok").GetBoolean());

        // 5. pm.startExport -> poll pm.getExportStatus until done
        var startRes = await CallAsync(dispatcher, 8, "pm.startExport", new
        {
            targetShopIds = new[] { discoveredShopId },
            isBulkMode = false,
            workbookPath,
            sheetMode = "match",
            sharedSheet = "Shop Alpha",
            fromRow = 0,
            toRow = 0,
            templatePaths = new[] { templatePath },
            sizeChartImagePath = sizeChartPath,
            exportDirectory = outputDir,
            skipMissingHubImages = false,
            dropOutOfStock = false,
            allowDuplicateLinks = true,
            allowUnsyncedShopee = false,
        });
        Assert.True(startRes.GetProperty("started").GetBoolean());
        var jobId = startRes.GetProperty("jobId").GetString()!;

        JsonElement finalStatus = default;
        var deadline = DateTime.UtcNow.AddSeconds(15);
        while (DateTime.UtcNow < deadline)
        {
            finalStatus = await CallAsync(dispatcher, 9, "pm.getExportStatus");
            var state = finalStatus.GetProperty("state").GetString();
            if (state != "running") break;
            await Task.Delay(50);
        }

        Assert.True(string.Equals("done", finalStatus.GetProperty("state").GetString(), StringComparison.Ordinal),
            $"Expected state 'done' but got: {finalStatus.GetRawText()}");
        var exportedFiles = finalStatus.GetProperty("files").EnumerateArray().Select(x => x.GetString()!).ToList();
        Assert.Single(exportedFiles);
        Assert.True(File.Exists(exportedFiles[0]), $"Expected exported file at {exportedFiles[0]}");
        Assert.True(File.Exists(Path.Combine(_db.DataDir, "upload.db")));

        var cfgAfterExport = await CallAsync(dispatcher, 10, "pm.getExportConfig");
        Assert.True(cfgAfterExport.GetProperty("shops")[0].GetProperty("isExcelExported").GetBoolean());

        // pm.resetExcelExported
        var resetRes = await CallAsync(dispatcher, 11, "pm.resetExcelExported");
        Assert.True(resetRes.GetProperty("reset").GetBoolean());
        var cfgAfterReset = await CallAsync(dispatcher, 12, "pm.getExportConfig");
        Assert.False(cfgAfterReset.GetProperty("shops")[0].GetProperty("isExcelExported").GetBoolean());

        // 6. pm.listBatches, pm.previewUnblockBatch, pm.unblockBatch, pm.clearBatch
        var batchesRes = await CallAsync(dispatcher, 13, "pm.listBatches");
        var batches = batchesRes.GetProperty("batches").EnumerateArray().ToList();
        Assert.Single(batches);
        Assert.Equal(jobId, batches[0].GetProperty("batchId").GetString());
        Assert.Equal(1, batches[0].GetProperty("hubImages").GetInt32());

        var pvUnblock = await CallAsync(dispatcher, 14, "pm.previewUnblockBatch", new { batchId = jobId });
        Assert.Equal(1, pvUnblock.GetProperty("skuCount").GetInt32());
        Assert.Equal(1, pvUnblock.GetProperty("unblocked").GetInt32());

        var unblockRes = await CallAsync(dispatcher, 15, "pm.unblockBatch", new { batchId = jobId });
        Assert.Equal(1, unblockRes.GetProperty("deletedSkus").GetInt32());

        var clearRes = await CallAsync(dispatcher, 16, "pm.clearBatch", new { batchId = jobId });
        Assert.Equal(0, clearRes.GetProperty("failed").GetInt32());
        Assert.Equal(1, clearRes.GetProperty("sizeChartKept").GetInt32());

        // 7. pm.getHubStorage & pm.deleteAllSourceImages (rejects "NO", succeeds with "XOA")
        var storageRes = await CallAsync(dispatcher, 17, "pm.getHubStorage");
        Assert.Equal(12, storageRes.GetProperty("sourceCount").GetInt64());
        Assert.Equal(1, storageRes.GetProperty("localBatchesUsingHubSources").GetInt32());

        var badDeleteLine = await dispatcher.DispatchLineAsync(
            """{"jsonrpc":"2.0","id":18,"method":"pm.deleteAllSourceImages","params":{"confirmWord":"NO"}}""");
        using (var badDoc = JsonDocument.Parse(badDeleteLine))
        {
            Assert.Equal(-32602, badDoc.RootElement.GetProperty("error").GetProperty("code").GetInt32());
        }

        var delAllRes = await CallAsync(dispatcher, 19, "pm.deleteAllSourceImages", new { confirmWord = "XOA" });
        Assert.True(deleteAllSawConfirm);
        Assert.Equal(12, delAllRes.GetProperty("deleted").GetInt64());
        Assert.Equal(0, delAllRes.GetProperty("remaining").GetInt64());
        Assert.Equal(1, delAllRes.GetProperty("markedBatches").GetInt32());
    }

    [Fact]
    public async Task EnsureInterruptedMarkedAsync_ConcurrentCalls_And_ProtectsLiveBatch()
    {
        using var hubClient = new HubSyncClient();
        await using var mgr = new ProductManExportManager(_db, hubClient);

        // Pre-existing running batch left over from an earlier crashed process.
        await mgr.Store.CreateBatchAsync("stale-batch-1", "shop-a", "Shop A", _tempDir);

        // Concurrent startup calls must mark stale batch failed cleanly without racing.
        await Task.WhenAll(
            mgr.EnsureInterruptedMarkedAsync(CancellationToken.None),
            mgr.EnsureInterruptedMarkedAsync(CancellationToken.None),
            mgr.EnsureInterruptedMarkedAsync(CancellationToken.None));

        var afterStartup = await mgr.ListBatchesAsync();
        var stale = Assert.Single(afterStartup, b => b.BatchId == "stale-batch-1");
        Assert.Equal("failed", stale.State);

        // Live batch created after startup gate ran must remain running on subsequent ListBatchesAsync calls.
        await mgr.Store.CreateBatchAsync("live-batch-2", "shop-a", "Shop A", _tempDir);
        await mgr.EnsureInterruptedMarkedAsync(CancellationToken.None);
        var afterLive = await mgr.ListBatchesAsync();
        var live = Assert.Single(afterLive, b => b.BatchId == "live-batch-2");
        Assert.Equal("running", live.State);
    }

    private static void CreateSourceWorkbook(string path, string sheetName, IReadOnlyList<(string Link, string Sku)> rows)
    {
        using var wb = new XLWorkbook();
        var ws = wb.Worksheets.Add(sheetName);
        ws.Cell(1, 1).Value = "Link";
        ws.Cell(1, 2).Value = "SKU";
        for (var i = 0; i < rows.Count; i++)
        {
            ws.Cell(i + 2, 1).Value = rows[i].Link;
            ws.Cell(i + 2, 2).Value = rows[i].Sku;
        }
        wb.SaveAs(path);
    }

    private static void CreateBasicTemplateWorkbook(string path, string shopId)
    {
        string[] codes =
        [
            "ps_category|1|1",
            "ps_product_name|1|1",
            "ps_product_description|1|1",
            "ps_sku_parent_short|0|0",
            "et_title_variation_integration_no|0|0",
            "et_title_variation_1|0|0",
            "et_title_option_for_variation_1|0|0",
            "et_title_image_per_variation|0|0",
            "et_title_variation_2|0|0",
            "et_title_option_for_variation_2|0|0",
            "ps_price|1|1",
            "ps_stock|1|1",
            "et_title_size_chart|0|0",
            "ps_item_cover_image|1|1",
            "ps_item_image_1|0|0",
            "ps_weight|1|1",
            "ps_length|0|0",
            "ps_width|0|0",
            "ps_height|0|0",
        ];

        static string ColLetter(int index)
        {
            var s = "";
            for (var n = index; n > 0; n = (n - 1) / 26)
            {
                s = (char)('A' + (n - 1) % 26) + s;
            }

            return s;
        }

        static string InlineCell(int row, int col, string value)
        {
            var escaped = System.Security.SecurityElement.Escape(value) ?? string.Empty;
            return $"<c r=\"{ColLetter(col)}{row}\" t=\"inlineStr\"><is><t xml:space=\"preserve\">{escaped}</t></is></c>";
        }

        var row1 = new StringBuilder("<row r=\"1\">");
        var row3 = new StringBuilder("<row r=\"3\">");
        for (var i = 0; i < codes.Length; i++)
        {
            row1.Append(InlineCell(1, i + 1, codes[i]));
            row3.Append(InlineCell(3, i + 1, codes[i].Split('|')[0]));
        }
        row1.Append("</row>");
        row3.Append("</row>");

        var row2 = "<row r=\"2\">"
            + InlineCell(2, 1, "basic")
            + InlineCell(2, 2, "0123456789abcdef0123456789abcdef")
            + InlineCell(2, 3, "0")
            + InlineCell(2, 4, shopId)
            + "</row>";

        var lastCol = ColLetter(codes.Length);
        var sheetXml = $"""
            <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
            <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
              <dimension ref="A1:{lastCol}6"/>
              <sheetData>{row1}{row2}{row3}</sheetData>
            </worksheet>
            """;

        var workbookXml = $"""
            <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
            <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
              <sheets><sheet name="{System.Security.SecurityElement.Escape(TemplateSchema.MainSheetName)}" sheetId="1" r:id="rId1"/></sheets>
            </workbook>
            """;

        const string workbookRelsXml = """
            <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
            <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
              <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
              <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
            </Relationships>
            """;

        const string rootRelsXml = """
            <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
            <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
              <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
            </Relationships>
            """;

        const string contentTypesXml = """
            <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
            <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
              <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
              <Default Extension="xml" ContentType="application/xml"/>
              <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
              <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
              <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
            </Types>
            """;

        const string stylesXml = """
            <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
            <styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
              <fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>
              <fills count="1"><fill><patternFill patternType="none"/></fill></fills>
              <borders count="1"><border/></borders>
              <cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellXfs>
            </styleSheet>
            """;

        using var fs = File.Create(path);
        using var zip = new System.IO.Compression.ZipArchive(fs, System.IO.Compression.ZipArchiveMode.Create);
        WriteZipEntry(zip, "[Content_Types].xml", contentTypesXml);
        WriteZipEntry(zip, "_rels/.rels", rootRelsXml);
        WriteZipEntry(zip, "xl/workbook.xml", workbookXml);
        WriteZipEntry(zip, "xl/_rels/workbook.xml.rels", workbookRelsXml);
        WriteZipEntry(zip, "xl/styles.xml", stylesXml);
        WriteZipEntry(zip, "xl/worksheets/sheet1.xml", sheetXml);
    }

    private static void WriteZipEntry(System.IO.Compression.ZipArchive zip, string name, string content)
    {
        var entry = zip.CreateEntry(name);
        using var writer = new StreamWriter(entry.Open(), new UTF8Encoding(encoderShouldEmitUTF8Identifier: false));
        writer.Write(content);
    }

    private static byte[] CreateMinimalJpegBytes() =>
        [
            0xFF, 0xD8,
            0xFF, 0xE0, 0x00, 0x10, (byte)'J', (byte)'F', (byte)'I', (byte)'F', 0x00,
            0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
            0xFF, 0xD9,
        ];

    private static byte[] CreateMinimalPngBytes() =>
        Convert.FromBase64String("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=");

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

    private static string ReadSharedText(string path)
    {
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        var bytes = new byte[fs.Length];
        fs.ReadExactly(bytes);
        return Encoding.Latin1.GetString(bytes);
    }

    private static HttpResponseMessage JsonResp(HttpStatusCode status, string json) =>
        new(status)
        {
            Content = new StringContent(json, Encoding.UTF8, "application/json"),
        };

    private sealed class StubAsyncHandler(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> responder) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            responder(request, cancellationToken);
    }
}
