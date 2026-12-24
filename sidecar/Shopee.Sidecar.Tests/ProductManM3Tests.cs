using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using ClosedXML.Excel;
using Microsoft.Data.Sqlite;
using Shopee.Core.MassUpload;
using Shopee.Core.MassUpload.Export;
using Shopee.Core.MassUpload.Images;
using Shopee.Sidecar.Data;
using Shopee.Sidecar.Hub;
using Shopee.Sidecar.ProductMan;
using Shopee.Sidecar.Rpc;
using Xunit;

namespace Shopee.Sidecar.Tests;

public sealed class ProductManM3Tests : IDisposable
{
    private readonly string _tempDir;
    private readonly SidecarDb _db;

    public ProductManM3Tests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), $"shopee-sidecar-m3-tests-{Guid.NewGuid():N}");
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
    public async Task AutoUploadCategory_MigratesLegacyDbIdempotently_AndPreservesWhenOmitted()
    {
        var legacyDir = Path.Combine(_tempDir, "legacy-v020");
        Directory.CreateDirectory(legacyDir);
        var legacyDbPath = Path.Combine(legacyDir, "sidecar.db");

        // Create a pre-M3 pm_export_settings table missing auto_upload_category.
        using (var conn = new SqliteConnection($"Data Source={legacyDbPath};Mode=ReadWriteCreate"))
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
                INSERT INTO pm_export_settings (
                    id, size_chart_image_path, export_directory, skip_missing_hub_images,
                    shared_workbook_path, shared_sheet_mode, shared_sheet,
                    shared_from_row, shared_to_row, shared_template_paths_json,
                    drop_out_of_stock, allow_duplicate_links, updated_at
                ) VALUES (
                    1, 'C:\size.png', 'C:\out', 1, 'C:\src.xlsx', 'single', 'Sheet1',
                    2, 10, '[]', 1, 0, '2026-01-01T00:00:00Z'
                );
                """;
            cmd.ExecuteNonQuery();
        }

        // First open migrates column with default 'Thời Trang Nữ'.
        var migratedDb = new SidecarDb(legacyDir);
        var initial = migratedDb.GetPmExportSettings();
        Assert.Equal("Thời Trang Nữ", initial.AutoUploadCategory);
        Assert.Equal("C:\\out", initial.ExportDirectory);
        Assert.True(initial.SkipMissingHubImages);
        Assert.Equal("single", initial.SharedSheetMode);

        // Save a new category via RPC.
        using var hubClient = new HubSyncClient();
        var dispatcher = new SidecarDispatcher(migratedDb, hubClient);
        var saved = await CallAsync(dispatcher, 1, "pm.saveExportSettings", new
        {
            sizeChartImagePath = "C:\\size.png",
            exportDirectory = "C:\\out",
            skipMissingHubImages = true,
            sharedWorkbookPath = "C:\\src.xlsx",
            sharedSheetMode = "single",
            sharedSheet = "Sheet1",
            sharedFromRow = 2,
            sharedToRow = 10,
            sharedTemplatePaths = Array.Empty<string>(),
            dropOutOfStock = true,
            allowDuplicateLinks = false,
            autoUploadCategory = "Thời Trang Nam",
        });
        Assert.True(saved.GetProperty("saved").GetBoolean());
        Assert.Equal("Thời Trang Nam", saved.GetProperty("settings").GetProperty("autoUploadCategory").GetString());

        // Saving again without autoUploadCategory must preserve 'Thời Trang Nam'.
        var omitted = await CallAsync(dispatcher, 2, "pm.saveExportSettings", new
        {
            sizeChartImagePath = "C:\\size.png",
            exportDirectory = "C:\\out2",
            skipMissingHubImages = false,
            sharedWorkbookPath = "C:\\src.xlsx",
            sharedSheetMode = "match",
            sharedSheet = "Sheet1",
            sharedFromRow = 0,
            sharedToRow = 0,
            sharedTemplatePaths = Array.Empty<string>(),
            dropOutOfStock = false,
            allowDuplicateLinks = true,
        });
        Assert.Equal("Thời Trang Nam", omitted.GetProperty("settings").GetProperty("autoUploadCategory").GetString());
        Assert.Equal("C:\\out2", omitted.GetProperty("settings").GetProperty("exportDirectory").GetString());

        // Saving whitespace category also preserves existing value.
        var whitespaceSaved = migratedDb.SavePmExportSettings(initial with { AutoUploadCategory = "   " });
        Assert.Equal("Thời Trang Nam", whitespaceSaved.AutoUploadCategory);

        // Re-opening SidecarDb must remain idempotent and keep saved category.
        SqliteConnection.ClearAllPools();
        var reopenedDb = new SidecarDb(legacyDir);
        Assert.Equal("Thời Trang Nam", reopenedDb.GetPmExportSettings().AutoUploadCategory);
    }

    [Fact]
    public async Task AutoUploadSession_ExportOverridesStock_UnblocksOnRerun_AndHandlesAlreadyOnShopee()
    {
        var reportAlreadyOnShopee = false;
        var mediaStore = new ConcurrentDictionary<string, (byte[] Bytes, string ContentType)>(StringComparer.Ordinal);
        var clockNow = new DateTimeOffset(2026, 12, 23, 10, 0, 0, TimeSpan.FromHours(7));

        using var hubHandler = new StubAsyncHandler(async (req, ct) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            if (req.Method == HttpMethod.Post && path == "/api/seller-shops/1001/by-sku")
            {
                object[] existing = reportAlreadyOnShopee
                    ?
                    [
                        new
                        {
                            itemId = 777001L,
                            name = "Áo thun đã đăng",
                            parentSku = "M3SKU1",
                            status = "live",
                            priceMin = 150000L,
                            priceMax = 150000L,
                            stock = 10L,
                            coverImage = (string?)null,
                            variations = (object?)null,
                            syncedAt = DateTimeOffset.UtcNow,
                            goneAt = (DateTimeOffset?)null,
                        },
                    ]
                    : [];

                return JsonResp(HttpStatusCode.OK, JsonSerializer.Serialize(new
                {
                    synced = true,
                    lastSyncAt = DateTimeOffset.UtcNow,
                    items = existing,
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
                var mediaPath = "/api/media/sizechart-m3.png";
                mediaStore[mediaPath] = (bytes, "image/png");
                var respObj = new PublicMediaUploadResponse(
                    mediaPath,
                    "https://media.example.com" + mediaPath,
                    DateTimeOffset.UtcNow.AddDays(7));
                return JsonResp(HttpStatusCode.OK, JsonSerializer.Serialize(respObj, SidecarJson.HubJsonOptions));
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
            exportOptions: new MassUploadExportOptions { ImagePollInterval = TimeSpan.FromMilliseconds(50) },
            clock: () => clockNow);

        var dispatcher = new SidecarDispatcher(_db, hubClient, exportManager);

        // Seed Hub config, profile, shop, and settings.
        _db.SaveHubConfig(new HubConfigSaveInput("https://hub.example.com", "super-secret-token", false, "M-M3", false));
        var profile = _db.SaveProfile(new ProfileSaveInput(null, "M3 Profile", "xem", "subaccount"));
        _db.UpsertShopsFromPicker(profile.Id, [new PickerShopInput("row-m3", "Shop M3", "m3_login")], complete: true);
        _db.UpdateShopInfo(profile.Id, "row-m3", 1001, "Shop M3");
        var shop = _db.ListPmExportShops().Single();

        _db.SavePmShopExportConfig(new PmSaveShopExportConfigInput(
            DiscoveredShopId: shop.DiscoveredShopId,
            StockPerVariation: 444,
            WeightGrams: 300,
            LengthCm: 12,
            WidthCm: 11,
            HeightCm: 9,
            ManualSheet: "Shop M3"));

        var workbookPath = Path.Combine(_tempDir, "source-m3.xlsx");
        var templatePath = Path.Combine(_tempDir, "template-basic-m3.xlsx");
        var sizeChartPath = Path.Combine(_tempDir, "size-chart-m3.png");
        var outputDir = Path.Combine(_tempDir, "exports-m3");
        Directory.CreateDirectory(outputDir);

        CreateSourceWorkbook(workbookPath, "Shop M3",
        [
            ("https://shopee.vn/ao-thun-nu-i.12345.99887766", "M3SKU1"),
        ]);
        CreateBasicTemplateWorkbook(templatePath, "1001");
        await File.WriteAllBytesAsync(sizeChartPath, CreateMinimalPngBytes());

        _db.SavePmExportSettings(new PmExportSettingsDto(
            SizeChartImagePath: sizeChartPath,
            ExportDirectory: outputDir,
            SkipMissingHubImages: false,
            SharedWorkbookPath: workbookPath,
            SharedSheetMode: "match",
            SharedSheet: "Shop M3",
            SharedFromRow: 0,
            SharedToRow: 0,
            SharedTemplatePaths: [templatePath],
            DropOutOfStock: false,
            AllowDuplicateLinks: true,
            AutoUploadCategory: "Thời Trang Nữ"));

        // 1. pm.prepareAutoUpload loads valid sheet and reports missing sheet in sheetErrors.
        var prep = await CallAsync(dispatcher, 1, "pm.prepareAutoUpload", new
        {
            workbookPath,
            sheets = new[] { "Shop M3", "Missing Sheet" },
            fromRow = 0,
            toRow = 0,
            allowDuplicateLinks = true,
        });
        var sessionId = prep.GetProperty("sessionId").GetString()!;
        Assert.False(string.IsNullOrWhiteSpace(sessionId));
        Assert.Equal(outputDir, prep.GetProperty("exportDirectory").GetString());
        Assert.Equal(sizeChartPath, prep.GetProperty("sizeChartImagePath").GetString());
        Assert.False(prep.GetProperty("skipMissingHubImages").GetBoolean());
        Assert.True(prep.GetProperty("sheetErrors").TryGetProperty("Missing Sheet", out _));

        // 2. First pm.exportAutoUploadShop overrides stock to 777 without mutating DB default (444).
        var exp1 = await CallAsync(dispatcher, 2, "pm.exportAutoUploadShop", new
        {
            sessionId,
            discoveredShopId = shop.DiscoveredShopId,
            sheet = "Shop M3",
            templatePath,
            verifiedShopeeShopId = 1001L,
            stockPerVariation = 777,
            dropOutOfStock = false,
            allowDuplicateLinks = true,
        });
        Assert.True(exp1.GetProperty("ok").GetBoolean(), exp1.GetRawText());
        Assert.False(exp1.GetProperty("nothingToUpload").GetBoolean());
        Assert.Equal(1, exp1.GetProperty("exportedItems").GetInt32());
        var firstFiles = exp1.GetProperty("files").EnumerateArray().Select(x => x.GetString()!).ToList();
        Assert.Single(firstFiles);
        var firstFile = firstFiles[0];
        Assert.True(File.Exists(firstFile));

        // Verify ps_stock column inside exported workbook uses 777, not DB default 444.
        Assert.Contains(ReadColumnValues(firstFile, "ps_stock"), v => v == "777");
        // Verify DB shop default and isExcelExported remain untouched.
        var shopAfterExp1 = _db.ListPmExportShops().Single();
        Assert.Equal(444, shopAfterExp1.StockPerVariation);
        Assert.False(shopAfterExp1.IsExcelExported);

        var batchesAfterExp1 = await exportManager.ListBatchesAsync();
        Assert.Single(batchesAfterExp1);
        var batch1Id = batchesAfterExp1[0].BatchId;
        Assert.Equal(1, await exportManager.Store.CountExportedSkusOfBatchAsync(batch1Id));

        // 3. Re-running on same sheet triggers automatic LedgerBlockedException unblock:
        //    old ledger SKUs cleared, old .xlsx deleted, fresh .xlsx produced.
        clockNow = clockNow.AddMinutes(2);
        var exp2 = await CallAsync(dispatcher, 3, "pm.exportAutoUploadShop", new
        {
            sessionId,
            discoveredShopId = shop.DiscoveredShopId,
            sheet = "Shop M3",
            templatePath,
            verifiedShopeeShopId = 1001L,
            stockPerVariation = 888,
            dropOutOfStock = false,
            allowDuplicateLinks = true,
        });
        Assert.True(exp2.GetProperty("ok").GetBoolean(), exp2.GetRawText());
        Assert.False(exp2.GetProperty("nothingToUpload").GetBoolean());
        var secondFiles = exp2.GetProperty("files").EnumerateArray().Select(x => x.GetString()!).ToList();
        Assert.Single(secondFiles);
        var secondFile = secondFiles[0];
        Assert.NotEqual(firstFile, secondFile);
        Assert.False(File.Exists(firstFile), $"Expected previous file {firstFile} to be deleted during auto-unblock.");
        Assert.True(File.Exists(secondFile), $"Expected fresh file {secondFile} to exist.");
        Assert.Equal(0, await exportManager.Store.CountExportedSkusOfBatchAsync(batch1Id));
        Assert.Contains(ReadColumnValues(secondFile, "ps_stock"), v => v == "888");
        Assert.Equal(444, _db.ListPmExportShops().Single().StockPerVariation);

        // 4. When Hub reports item already on Shopee (by-sku), returns ok: true, nothingToUpload: true, files: [].
        reportAlreadyOnShopee = true;
        clockNow = clockNow.AddMinutes(2);
        var exp3 = await CallAsync(dispatcher, 4, "pm.exportAutoUploadShop", new
        {
            sessionId,
            discoveredShopId = shop.DiscoveredShopId,
            sheet = "Shop M3",
            templatePath,
            verifiedShopeeShopId = 1001L,
            stockPerVariation = 888,
            dropOutOfStock = false,
            allowDuplicateLinks = true,
        });
        Assert.True(exp3.GetProperty("ok").GetBoolean(), exp3.GetRawText());
        Assert.True(exp3.GetProperty("nothingToUpload").GetBoolean());
        Assert.Empty(exp3.GetProperty("files").EnumerateArray());
        Assert.Equal(0, exp3.GetProperty("exportedItems").GetInt32());

        // 5. Missing sheet in preloaded session returns ok: false (not RPC exception).
        var expMissingSheet = await CallAsync(dispatcher, 5, "pm.exportAutoUploadShop", new
        {
            sessionId,
            discoveredShopId = shop.DiscoveredShopId,
            sheet = "Missing Sheet",
            templatePath,
            verifiedShopeeShopId = 1001L,
            stockPerVariation = 100,
            dropOutOfStock = false,
            allowDuplicateLinks = true,
        });
        Assert.False(expMissingSheet.GetProperty("ok").GetBoolean());
        Assert.Empty(expMissingSheet.GetProperty("files").EnumerateArray());

        // 6. pm.markShopExcelExported toggles isExcelExported flag.
        var markTrue = await CallAsync(dispatcher, 6, "pm.markShopExcelExported", new
        {
            discoveredShopId = shop.DiscoveredShopId,
            exported = true,
        });
        Assert.True(markTrue.GetProperty("saved").GetBoolean());
        Assert.True(_db.ListPmExportShops().Single().IsExcelExported);

        var markFalse = await CallAsync(dispatcher, 7, "pm.markShopExcelExported", new
        {
            discoveredShopId = shop.DiscoveredShopId,
            exported = false,
        });
        Assert.True(markFalse.GetProperty("saved").GetBoolean());
        Assert.False(_db.ListPmExportShops().Single().IsExcelExported);

        // 7. pm.cancelAutoUploadSession invalidates the active session.
        var cancelRes = await CallAsync(dispatcher, 8, "pm.cancelAutoUploadSession", new { sessionId });
        Assert.True(cancelRes.GetProperty("cancelled").GetBoolean());

        var afterCancelReq = JsonSerializer.Serialize(new
        {
            jsonrpc = "2.0",
            id = 9,
            method = "pm.exportAutoUploadShop",
            @params = new
            {
                sessionId,
                discoveredShopId = shop.DiscoveredShopId,
                sheet = "Shop M3",
                templatePath,
                verifiedShopeeShopId = 1001L,
                stockPerVariation = 100,
                dropOutOfStock = false,
                allowDuplicateLinks = true,
            },
        }, SidecarJson.Options);
        var afterCancelLine = await dispatcher.DispatchLineAsync(afterCancelReq);
        using var errDoc = JsonDocument.Parse(afterCancelLine);
        Assert.Equal(-32602, errDoc.RootElement.GetProperty("error").GetProperty("code").GetInt32());
    }

    private static List<string> ReadColumnValues(string workbookPath, string headerCode)
    {
        using var wb = new XLWorkbook(workbookPath);
        var ws = wb.Worksheets.First();
        var colIndex = -1;
        var lastCol = ws.LastColumnUsed()?.ColumnNumber() ?? 0;
        for (var c = 1; c <= lastCol; c++)
        {
            var r1 = ws.Cell(1, c).GetString();
            var r3 = ws.Cell(3, c).GetString();
            if (r1.StartsWith(headerCode + "|", StringComparison.OrdinalIgnoreCase)
                || string.Equals(r3, headerCode, StringComparison.OrdinalIgnoreCase))
            {
                colIndex = c;
                break;
            }
        }

        Assert.True(colIndex > 0, $"Column '{headerCode}' not found in {workbookPath}");
        var values = new List<string>();
        var lastRow = ws.LastRowUsed()?.RowNumber() ?? 0;
        for (var r = 4; r <= lastRow; r++)
        {
            var v = ws.Cell(r, colIndex).GetFormattedString().Trim();
            if (v.Length > 0) values.Add(v);
        }

        return values;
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
