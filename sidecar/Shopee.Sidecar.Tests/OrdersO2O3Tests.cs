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

public sealed class OrdersO2O3Tests : IDisposable
{
    private readonly string _tempDir;
    private readonly string _invoiceDir;
    private readonly SidecarDb _db;
    private readonly DateTimeOffset _t0 = new(2026, 8, 20, 8, 0, 0, TimeSpan.Zero);

    public OrdersO2O3Tests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), $"shopee-orders-o2o3-tests-{Guid.NewGuid():N}");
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
    public void SlipFiles_LooksPdf_And_TrySaveSlip_EnforceAllInvariants()
    {
        Assert.True(SlipFiles.LooksPdf("%PDF-1.7\nbody"u8));
        Assert.False(SlipFiles.LooksPdf("%PDFX1.7"u8));
        Assert.False(SlipFiles.LooksPdf("<html>200 ok</html>"u8));
        Assert.False(SlipFiles.LooksPdf(ReadOnlySpan<byte>.Empty));
        Assert.False(SlipFiles.LooksPdf("%PDF"u8));

        Assert.Equal("phieu", SlipFiles.SanitizeFileName(null));
        Assert.Equal("phieu", SlipFiles.SanitizeFileName("   "));
        Assert.Equal("phieu", SlipFiles.SanitizeFileName("///"));
        Assert.Equal("260820_ABC-1", SlipFiles.SanitizeFileName("  260820/ABC-1  "));

        var validPdfBytes = Encoding.ASCII.GetBytes("%PDF-1.4\nhello slip\n%%EOF");
        var validPdfB64 = Convert.ToBase64String(validPdfBytes);

        // Reject blank orderSn BEFORE SanitizeFileName (never write phieu.pdf).
        Assert.False(SlipFiles.TrySaveSlip(validPdfB64, "   ", _invoiceDir, out var blankPath, out var blankErr));
        Assert.Null(blankPath);
        Assert.NotNull(blankErr);
        Assert.False(File.Exists(Path.Combine(_invoiceDir, "phieu.pdf")));

        // Reject blank invoiceDir and blank base64.
        Assert.False(SlipFiles.TrySaveSlip(validPdfB64, "SN001", "  ", out _, out _));
        Assert.False(SlipFiles.TrySaveSlip("  ", "SN001", _invoiceDir, out _, out _));

        // Reject invalid base64.
        Assert.False(SlipFiles.TrySaveSlip("not-base64!!!", "SN001", _invoiceDir, out _, out var b64Err));
        Assert.Contains("base64", b64Err!, StringComparison.OrdinalIgnoreCase);

        // Reject HTML 200-OK payload.
        var htmlB64 = Convert.ToBase64String(Encoding.UTF8.GetBytes("<html>login</html>"));
        Assert.False(SlipFiles.TrySaveSlip(htmlB64, "SN001", _invoiceDir, out _, out var pdfErr));
        Assert.Contains("PDF", pdfErr!, StringComparison.OrdinalIgnoreCase);

        // Reject 4-byte %PDF with wrong 5th byte.
        var badFifthB64 = Convert.ToBase64String(Encoding.ASCII.GetBytes("%PDFX1.4"));
        Assert.False(SlipFiles.TrySaveSlip(badFifthB64, "SN001", _invoiceDir, out _, out _));

        // Reject > 5 MB.
        var oversized = new byte[SlipFiles.MaxSlipBytes + 1];
        Encoding.ASCII.GetBytes("%PDF-1.7").CopyTo(oversized, 0);
        var oversizedB64 = Convert.ToBase64String(oversized);
        Assert.False(SlipFiles.TrySaveSlip(oversizedB64, "SN001", _invoiceDir, out _, out var sizeErr));
        Assert.Contains("5 MB", sizeErr!, StringComparison.OrdinalIgnoreCase);

        // Accept data URL prefix and write atomically.
        var dataUrl = "data:application/pdf;base64," + validPdfB64;
        Assert.True(SlipFiles.TrySaveSlip(dataUrl, "260820/TEST", _invoiceDir, out var savedPath, out var okErr));
        Assert.Null(okErr);
        Assert.Equal(SlipFiles.SlipPath(_invoiceDir, "260820/TEST"), savedPath);
        Assert.True(SlipFiles.SlipFileIsValidPdf(savedPath));
        Assert.Equal(validPdfBytes, File.ReadAllBytes(savedPath!));
        Assert.Empty(Directory.GetFiles(_invoiceDir, "*.tmp"));

        // Corrupt/HTML file on disk fails SlipFileIsValidPdf.
        var fakeHtmlPath = SlipFiles.SlipPath(_invoiceDir, "SN_HTML");
        File.WriteAllText(fakeHtmlPath, "<html>not pdf</html>");
        Assert.False(SlipFiles.SlipFileIsValidPdf(fakeHtmlPath));
        Assert.False(SlipFiles.SlipFileIsValidPdf(SlipFiles.SlipPath(_invoiceDir, "DOES_NOT_EXIST")));
    }

    [Fact]
    public void OrdersPrepareRules_CoverDecisionMatrices_MissingSlips_AndCap()
    {
        Assert.Equal(50, OrdersPrepareRules.TranDonMoiLuotShop);
        Assert.Equal(20, OrdersPrepareRules.TranTaiLaiPhieuMoiShop);

        // QuyetDinhSauDatDiaChi — captcha always wins.
        Assert.Equal(SauDatDiaChi.DungViCaptcha, OrdersPrepareRules.QuyetDinhSauDatDiaChi(pickupOk: true, captchaSeen: true));
        Assert.Equal(SauDatDiaChi.DungViCaptcha, OrdersPrepareRules.QuyetDinhSauDatDiaChi(pickupOk: false, captchaSeen: true));
        Assert.Equal(SauDatDiaChi.XuDon, OrdersPrepareRules.QuyetDinhSauDatDiaChi(pickupOk: true, captchaSeen: false));
        Assert.Equal(SauDatDiaChi.DungViDiaChi, OrdersPrepareRules.QuyetDinhSauDatDiaChi(pickupOk: false, captchaSeen: false));

        // QuyetDinhBuocDiaChi.
        Assert.Equal(BuocDiaChi.DatRoiXuDon, OrdersPrepareRules.QuyetDinhBuocDiaChi(3, true, false));
        Assert.Equal(BuocDiaChi.DatRoiXuDon, OrdersPrepareRules.QuyetDinhBuocDiaChi(3, true, true));
        Assert.Equal(BuocDiaChi.ThuLaiChoCanhBao, OrdersPrepareRules.QuyetDinhBuocDiaChi(0, true, true));
        Assert.Equal(BuocDiaChi.ThuLaiChoCanhBao, OrdersPrepareRules.QuyetDinhBuocDiaChi(5, false, true));
        Assert.Equal(BuocDiaChi.Bo, OrdersPrepareRules.QuyetDinhBuocDiaChi(0, true, false));
        Assert.Equal(BuocDiaChi.Bo, OrdersPrepareRules.QuyetDinhBuocDiaChi(5, false, false));

        // ChonDonThieuPhieu: filters blank sn, blank tracking, valid pdf, cancelled; sorts newest first; distinct.
        var candidates = new[]
        {
            new DonUngVienTaiLaiPhieu("  ", "TRK1", false, 100),
            new DonUngVienTaiLaiPhieu("SN_NO_TRK", "", false, 99),
            new DonUngVienTaiLaiPhieu("SN_HAS_PDF", "TRK2", true, 98),
            new DonUngVienTaiLaiPhieu("SN_CANCEL", "TRK3", false, 97, DaHuy: true),
            new DonUngVienTaiLaiPhieu("SN_OLD", "TRK4", false, 10),
            new DonUngVienTaiLaiPhieu("SN_NEW", "TRK5", false, 50),
            new DonUngVienTaiLaiPhieu("SN_NEW", "TRK5", false, 20),
            new DonUngVienTaiLaiPhieu(" SN_MID ", "TRK6", false, 30),
        };
        Assert.Equal(["SN_NEW", "SN_MID", "SN_OLD"], OrdersPrepareRules.ChonDonThieuPhieu(candidates));

        // ChiaTheoTranTaiLaiPhieu.
        var (canTai, conLai) = OrdersPrepareRules.ChiaTheoTranTaiLaiPhieu(["A", " ", "B", "A", "C", "D"], 2);
        Assert.Equal(["A", "B"], canTai);
        Assert.Equal(2, conLai);

        var (none, allLeft) = OrdersPrepareRules.ChiaTheoTranTaiLaiPhieu(["A", "B", "B"], 0);
        Assert.Empty(none);
        Assert.Equal(2, allLeft);
    }

    [Fact]
    public void PickupAddressAlerts_RaceGuard_And_HubRevMonotonicity()
    {
        var profile = _db.SaveProfile(new ProfileSaveInput(null, "Alert Profile", "orders", "subaccount", "sub-user-1", null, null));

        var recorded = _db.RecordPickupAlertLocal(profile.Id, "shop.a", "Hà Nội", _t0);
        Assert.True(recorded.ChoDay);
        Assert.Null(recorded.DismissedAt);
        Assert.Equal("Hà Nội", recorded.Province);
        Assert.Equal(0, recorded.HubRev);

        // Simulate upsert succeeded with rev=5 while local state is still active.
        Assert.Equal(1, _db.MarkPickupAlertPushed(profile.Id, "shop.a", hubRev: 5, pushedDismissed: false));
        var afterPush = _db.GetPickupAlert(profile.Id, "shop.a")!;
        Assert.False(afterPush.ChoDay);
        Assert.Equal(5, afterPush.HubRev);

        // Local re-open + dismiss keeps hub_rev >= 5 and keeps existing province when dismissing.
        _db.RecordPickupAlertLocal(profile.Id, "shop.a", "Hà Nội", _t0.AddMinutes(1));
        var dismissed = _db.DismissPickupAlertLocal(profile.Id, "shop.a", _t0.AddMinutes(2));
        Assert.True(dismissed.ChoDay);
        Assert.NotNull(dismissed.DismissedAt);
        Assert.Equal("Hà Nội", dismissed.Province);
        Assert.Equal(5, dismissed.HubRev);

        // Race guard: an in-flight upsert ack (pushedDismissed: false) MUST NOT clear cho_day or overwrite rev.
        Assert.Equal(0, _db.MarkPickupAlertPushed(profile.Id, "shop.a", hubRev: 99, pushedDismissed: false));
        var stillPending = _db.GetPickupAlert(profile.Id, "shop.a")!;
        Assert.True(stillPending.ChoDay);
        Assert.NotNull(stillPending.DismissedAt);
        Assert.Equal(5, stillPending.HubRev);

        // Matching dismiss ack with rev=0 (legacy Hub) still clears cho_day without lowering hub_rev.
        Assert.Equal(1, _db.MarkPickupAlertPushed(profile.Id, "shop.a", hubRev: 0, pushedDismissed: true));
        var afterDismissPush = _db.GetPickupAlert(profile.Id, "shop.a")!;
        Assert.False(afterDismissPush.ChoDay);
        Assert.Equal(5, afterDismissPush.HubRev);

        Assert.Empty(_db.ListPickupAlerts(profile.Id, activeOnly: true));
        Assert.Single(_db.ListPickupAlerts(profile.Id, activeOnly: false));
    }

    [Fact]
    public void MarkOrderPrepared_SetsOnce_UpdatesTracking_AndBumpsHubPushGen()
    {
        var profile = _db.SaveProfile(new ProfileSaveInput(null, "Prep Profile", "orders", "subaccount", null, null, null));

        // Seed an already-synced order without prepared_at or tracking.
        _db.UpsertOrders(
            [
                new NormalizedOrderRow(
                    "260820PREP01", "1001", "Chờ lấy hàng", null, null, null, null, null,
                    null, "buyer1", 100000, "100.000", null, null, null, null, "[]", 0, "Áo", null, null, null),
            ],
            new OrderSyncContext(profile.Id, "900", "row-1", "Shop One", "shop1", "scan"),
            _t0);
        Assert.Equal(1, _db.MarkOrdersHubSynced(["260820PREP01"], _t0.AddSeconds(5)));

        var before = _db.QueryOrders(new OrdersQueryRequest(ProfileId: profile.Id)).Orders.Single();
        Assert.NotNull(before.HubSyncedAt);
        Assert.Equal(0, before.HubPushGen);
        Assert.Null(before.PreparedAt);

        // First mark: populates prepared_at + tracking, clears hub_synced_at, bumps hub_push_gen.
        var r1 = _db.MarkOrderPrepared(
            new OrdersRecordPreparedOrderRequest(profile.Id, "900", "row-1", "Shop One", "shop1", "260820PREP01", "SPX123"),
            _t0.AddMinutes(1));
        Assert.True(r1.MarkedPrepared);
        Assert.True(r1.TrackingUpdated);

        var after1 = _db.QueryOrders(new OrdersQueryRequest(ProfileId: profile.Id)).Orders.Single();
        Assert.Equal(_t0.AddMinutes(1).ToUniversalTime().ToString("O"), after1.PreparedAt);
        Assert.Equal("SPX123", after1.TrackingNumber);
        Assert.Null(after1.HubSyncedAt);
        Assert.Equal(1, after1.HubPushGen);

        // Mark synced again, then repeat identical prepare: preserves prepared_at and does NOT bump gen.
        Assert.Equal(1, _db.MarkOrdersHubSynced(["260820PREP01"], _t0.AddMinutes(2)));
        var r2 = _db.MarkOrderPrepared(
            new OrdersRecordPreparedOrderRequest(profile.Id, "900", "row-1", "Shop One", "shop1", "260820PREP01", "SPX123"),
            _t0.AddMinutes(5));
        Assert.True(r2.MarkedPrepared);
        Assert.False(r2.TrackingUpdated);

        var after2 = _db.QueryOrders(new OrdersQueryRequest(ProfileId: profile.Id)).Orders.Single();
        Assert.Equal(after1.PreparedAt, after2.PreparedAt);
        Assert.NotNull(after2.HubSyncedAt);
        Assert.Equal(1, after2.HubPushGen);

        // Non-existent order gets a minimal inserted row so prepared tracking is never lost.
        var r3 = _db.MarkOrderPrepared(
            new OrdersRecordPreparedOrderRequest(profile.Id, "900", "row-1", "Shop One", "shop1", "260820NEW001", "SPX999"),
            _t0.AddMinutes(6));
        Assert.True(r3.MarkedPrepared);
        Assert.True(r3.TrackingUpdated);
        var inserted = _db.QueryOrders(new OrdersQueryRequest(ProfileId: profile.Id, Search: "260820NEW001")).Orders.Single();
        Assert.Equal("SPX999", inserted.TrackingNumber);
        Assert.NotNull(inserted.PreparedAt);
    }

    [Fact]
    public async Task All10NewRpcMethods_AndOrdersQuerySlipFields_WorkEndToEnd()
    {
        var hubCalls = new List<(HttpMethod Method, string Path, string Body, string? Token, string? Machine)>();
        using var handler = new StubHandler(req =>
        {
            var body = req.Content is null ? string.Empty : req.Content.ReadAsStringAsync().GetAwaiter().GetResult();
            var token = req.Headers.TryGetValues("X-Api-Token", out var t) ? t.FirstOrDefault() : null;
            var machine = req.Headers.TryGetValues("X-Machine-Id", out var m) ? m.FirstOrDefault() : null;
            hubCalls.Add((req.Method, req.RequestUri!.AbsolutePath, body, token, machine));

            if (req.RequestUri.AbsolutePath == HubRoutes.OrdersPickupAlertsUpsert)
            {
                return JsonResp(HttpStatusCode.OK, """{"rev":7}""");
            }

            if (req.RequestUri.AbsolutePath == HubRoutes.OrdersPickupAlertsDismiss)
            {
                return JsonResp(HttpStatusCode.OK, """{"rev":8}""");
            }

            if (req.RequestUri.AbsolutePath == HubRoutes.OrdersSlip)
            {
                return JsonResp(HttpStatusCode.OK, """{"saved":1,"missing":[],"errors":[]}""");
            }

            return JsonResp(HttpStatusCode.NotFound, """{"error":"not-found"}""");
        });

        using var http = new HttpClient(handler);
        using var hubClient = new HubSyncClient(http);
        var manager = new OrdersSidecarManager(_db, hubClient, () => _t0);
        var dispatcher = new SidecarDispatcher(_db, hubClient, ordersManager: manager);

        var profile = _db.SaveProfile(new ProfileSaveInput(null, "RPC Orders Profile", "orders", "subaccount", "acc.login", null, null));
        _db.SaveHubConfig(new HubConfigSaveInput("https://hub.example", "tok-xyz", false, "M-O2", false));

        var pdfBytes = Encoding.ASCII.GetBytes("%PDF-1.7\nreal slip\n%%EOF");
        var pdfB64 = Convert.ToBase64String(pdfBytes);

        // 1. orders.getProfileSettings (defaults)
        var defaultSettings = await CallAsync(dispatcher, 1, "orders.getProfileSettings", new { profileId = profile.Id });
        Assert.True(defaultSettings.GetProperty("autoRedownloadMissingSlips").GetBoolean());
        Assert.False(defaultSettings.GetProperty("autoPrepare").GetBoolean());
        Assert.Equal(JsonValueKind.Null, defaultSettings.GetProperty("pickupProvince").ValueKind);

        // 2. orders.saveProfileSettings (initial save + partial preserve + explicit clear)
        var saved1 = await CallAsync(dispatcher, 2, "orders.saveProfileSettings", new
        {
            profileId = profile.Id,
            pickupProvince = "Hà Nội",
            invoiceDir = _invoiceDir,
            autoPrepare = true,
        });
        Assert.True(saved1.GetProperty("saved").GetBoolean());
        Assert.Equal("Hà Nội", saved1.GetProperty("settings").GetProperty("pickupProvince").GetString());
        Assert.Equal(_invoiceDir, saved1.GetProperty("settings").GetProperty("invoiceDir").GetString());
        Assert.True(saved1.GetProperty("settings").GetProperty("autoPrepare").GetBoolean());
        Assert.True(saved1.GetProperty("settings").GetProperty("autoRedownloadMissingSlips").GetBoolean());

        var saved2 = await CallAsync(dispatcher, 3, "orders.saveProfileSettings", new
        {
            profileId = profile.Id,
            autoRedownloadMissingSlips = false,
        });
        Assert.Equal("Hà Nội", saved2.GetProperty("settings").GetProperty("pickupProvince").GetString());
        Assert.Equal(_invoiceDir, saved2.GetProperty("settings").GetProperty("invoiceDir").GetString());
        Assert.False(saved2.GetProperty("settings").GetProperty("autoRedownloadMissingSlips").GetBoolean());

        // 3. orders.decideAddressStep (no alert, 0 toShip -> bo; >0 toShip + dir -> dat_roi_xu_don)
        var stepBo = await CallAsync(dispatcher, 4, "orders.decideAddressStep", new
        {
            profileId = profile.Id,
            shopLogin = "shop.one",
            toShip = 0,
        });
        Assert.Equal("bo", stepBo.GetProperty("step").GetString());
        Assert.False(stepBo.GetProperty("hasActiveAlert").GetBoolean());

        var stepDo = await CallAsync(dispatcher, 5, "orders.decideAddressStep", new
        {
            profileId = profile.Id,
            shopLogin = "shop.one",
            toShip = 2,
        });
        Assert.Equal("dat_roi_xu_don", stepDo.GetProperty("step").GetString());
        Assert.Equal("Hà Nội", stepDo.GetProperty("pickupProvince").GetString());

        // 4. orders.recordPickupAlert (pushes to Hub and clears choDay)
        var recAlert = await CallAsync(dispatcher, 6, "orders.recordPickupAlert", new
        {
            profileId = profile.Id,
            shopLogin = "shop.one",
            province = "Hà Nội",
        });
        Assert.True(recAlert.GetProperty("hubPushed").GetBoolean());
        Assert.Equal(7, recAlert.GetProperty("alert").GetProperty("hubRev").GetInt64());
        Assert.False(recAlert.GetProperty("alert").GetProperty("choDay").GetBoolean());

        // With active alert and toShip=0 -> thu_lai_cho_canh_bao
        var stepRetry = await CallAsync(dispatcher, 7, "orders.decideAddressStep", new
        {
            profileId = profile.Id,
            shopLogin = "shop.one",
            toShip = 0,
        });
        Assert.Equal("thu_lai_cho_canh_bao", stepRetry.GetProperty("step").GetString());
        Assert.True(stepRetry.GetProperty("hasActiveAlert").GetBoolean());

        // 5. orders.listPickupAlerts
        var alertsActive = await CallAsync(dispatcher, 8, "orders.listPickupAlerts", new { profileId = profile.Id, activeOnly = true });
        Assert.Single(alertsActive.GetProperty("alerts").EnumerateArray());

        // 6. orders.dismissPickupAlert
        var dismissRes = await CallAsync(dispatcher, 9, "orders.dismissPickupAlert", new
        {
            profileId = profile.Id,
            shopLogin = "shop.one",
        });
        Assert.True(dismissRes.GetProperty("dismissed").GetBoolean());
        Assert.True(dismissRes.GetProperty("hubPushed").GetBoolean());

        var alertsAfter = await CallAsync(dispatcher, 10, "orders.listPickupAlerts", new { profileId = profile.Id, activeOnly = true });
        Assert.Empty(alertsAfter.GetProperty("alerts").EnumerateArray());

        // Seed 4 orders: valid PDF, HTML fake file, cancelled, no tracking, plus one genuinely missing.
        _db.UpsertOrders(
            [
                new NormalizedOrderRow("SN_VALID", "1", "Chờ lấy hàng", null, null, null, null, null, "TRK1", null, 100, null, null, null, null, null, "[]", 0, null, null, null, null),
                new NormalizedOrderRow("SN_FAKE_HTML", "2", "Chờ lấy hàng", null, null, null, null, null, "TRK2", null, 100, null, null, null, null, null, "[]", 0, null, null, null, null),
                new NormalizedOrderRow("SN_CANCEL", "3", "Đã hủy", null, null, null, null, null, "TRK3", null, 100, null, null, null, null, null, "[]", 0, null, null, null, null),
                new NormalizedOrderRow("SN_NO_TRK", "4", "Chờ lấy hàng", null, null, null, null, null, null, null, 100, null, null, null, null, null, "[]", 0, null, null, null, null),
                new NormalizedOrderRow("SN_MISSING", "5", "Chờ lấy hàng", null, null, null, null, null, "TRK5", null, 100, null, null, null, null, null, "[]", 0, null, null, null, null),
            ],
            new OrderSyncContext(profile.Id, 12345.ToString(), "rk-1", "Shop One", "shop.one", "scan"),
            _t0);

        // 7. orders.recordPreparedOrder (saves slip, marks prepared, updates tracking, uploads slip to Hub)
        var prepRes = await CallAsync(dispatcher, 11, "orders.recordPreparedOrder", new
        {
            profileId = profile.Id,
            shopId = 12345,
            shopRowKey = "rk-1",
            shopName = "Shop One",
            shopLogin = "shop.one",
            orderSn = "SN_VALID",
            trackingNumber = "TRK1-NEW",
            slipBase64 = "data:application/pdf;base64," + pdfB64,
        });
        Assert.True(prepRes.GetProperty("markedPrepared").GetBoolean());
        Assert.True(prepRes.GetProperty("slipSaved").GetBoolean());
        Assert.True(prepRes.GetProperty("trackingUpdated").GetBoolean());
        Assert.True(prepRes.GetProperty("hubSlipUploaded").GetBoolean());

        // Write a fake HTML file for SN_FAKE_HTML.
        Directory.CreateDirectory(_invoiceDir);
        File.WriteAllText(SlipFiles.SlipPath(_invoiceDir, "SN_FAKE_HTML"), "<html>oops</html>");

        // 8. orders.listMissingSlips (SN_MISSING is newer rowid than SN_FAKE_HTML; excludes SN_VALID, SN_CANCEL, SN_NO_TRK)
        var missingRes = await CallAsync(dispatcher, 12, "orders.listMissingSlips", new
        {
            profileId = profile.Id,
            shopId = 12345,
            cap = 1,
        });
        Assert.Equal(2, missingRes.GetProperty("totalMissing").GetInt32());
        Assert.Equal(1, missingRes.GetProperty("conLai").GetInt32());
        Assert.Equal(["SN_MISSING"], missingRes.GetProperty("canTai").EnumerateArray().Select(e => e.GetString()!).ToList());

        // 9. orders.getSlipInfo (valid PDF vs fake HTML vs missing)
        var infoValid = await CallAsync(dispatcher, 13, "orders.getSlipInfo", new { profileId = profile.Id, orderSn = "SN_VALID" });
        Assert.True(infoValid.GetProperty("exists").GetBoolean());
        Assert.True(infoValid.GetProperty("validPdf").GetBoolean());

        var infoFake = await CallAsync(dispatcher, 14, "orders.getSlipInfo", new { profileId = profile.Id, orderSn = "SN_FAKE_HTML" });
        Assert.True(infoFake.GetProperty("exists").GetBoolean());
        Assert.False(infoFake.GetProperty("validPdf").GetBoolean());

        var infoMissing = await CallAsync(dispatcher, 15, "orders.getSlipInfo", new { profileId = profile.Id, orderSn = "SN_MISSING" });
        Assert.False(infoMissing.GetProperty("exists").GetBoolean());
        Assert.False(infoMissing.GetProperty("validPdf").GetBoolean());

        // 10. orders.saveSlipPdf (with uploadToHub: false skips Hub upload)
        var saveSlipRes = await CallAsync(dispatcher, 16, "orders.saveSlipPdf", new
        {
            profileId = profile.Id,
            orderSn = "SN_MISSING",
            slipBase64 = pdfB64,
            uploadToHub = false,
        });
        Assert.True(saveSlipRes.GetProperty("saved").GetBoolean());
        Assert.False(saveSlipRes.GetProperty("hubUploaded").GetBoolean());

        // Verify orders.query exposes preparedAt, hasValidSlip, slipPath correctly.
        var queried = await CallAsync(dispatcher, 17, "orders.query", new { profileId = profile.Id });
        var rowsBySn = queried.GetProperty("orders").EnumerateArray()
            .ToDictionary(e => e.GetProperty("orderSn").GetString()!, e => e);

        Assert.True(rowsBySn["SN_VALID"].GetProperty("hasValidSlip").GetBoolean());
        Assert.Equal(SlipFiles.SlipPath(_invoiceDir, "SN_VALID"), rowsBySn["SN_VALID"].GetProperty("slipPath").GetString());
        Assert.Equal(_t0.ToUniversalTime().ToString("O"), rowsBySn["SN_VALID"].GetProperty("preparedAt").GetString());

        Assert.False(rowsBySn["SN_FAKE_HTML"].GetProperty("hasValidSlip").GetBoolean());
        Assert.Equal(JsonValueKind.Null, rowsBySn["SN_FAKE_HTML"].GetProperty("slipPath").ValueKind);

        Assert.True(rowsBySn["SN_MISSING"].GetProperty("hasValidSlip").GetBoolean());

        // Verify explicit empty string clears pickupProvince via orders.saveProfileSettings.
        var cleared = await CallAsync(dispatcher, 18, "orders.saveProfileSettings", new
        {
            profileId = profile.Id,
            pickupProvince = "",
        });
        Assert.Equal(JsonValueKind.Null, cleared.GetProperty("settings").GetProperty("pickupProvince").ValueKind);
        Assert.Equal(_invoiceDir, cleared.GetProperty("settings").GetProperty("invoiceDir").GetString());

        // Verify Hub wire contract (headers, routes, exact property names, stripped base64).
        Assert.Equal(3, hubCalls.Count);
        Assert.All(hubCalls, c =>
        {
            Assert.Equal("tok-xyz", c.Token);
            Assert.Equal("M-O2", c.Machine);
        });

        Assert.Equal(HubRoutes.OrdersPickupAlertsUpsert, hubCalls[0].Path);
        using (var doc = JsonDocument.Parse(hubCalls[0].Body))
        {
            Assert.Equal("acc.login", doc.RootElement.GetProperty("accountLogin").GetString());
            Assert.Equal("shop.one", doc.RootElement.GetProperty("shopLogin").GetString());
            Assert.Equal("Hà Nội", doc.RootElement.GetProperty("province").GetString());
        }

        Assert.Equal(HubRoutes.OrdersPickupAlertsDismiss, hubCalls[1].Path);
        using (var doc = JsonDocument.Parse(hubCalls[1].Body))
        {
            Assert.Equal("acc.login", doc.RootElement.GetProperty("accountLogin").GetString());
            Assert.Equal("shop.one", doc.RootElement.GetProperty("shopLogin").GetString());
        }

        Assert.Equal(HubRoutes.OrdersSlip, hubCalls[2].Path);
        using (var doc = JsonDocument.Parse(hubCalls[2].Body))
        {
            Assert.Equal("shop.one", doc.RootElement.GetProperty("shopUsername").GetString());
            Assert.Equal("Shop One", doc.RootElement.GetProperty("shopName").GetString());
            var slip = doc.RootElement.GetProperty("slips")[0];
            Assert.Equal("SN_VALID", slip.GetProperty("orderSn").GetString());
            Assert.Equal(pdfB64, slip.GetProperty("fileBase64").GetString());
        }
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

    private static HttpResponseMessage JsonResp(HttpStatusCode status, string json) => new(status)
    {
        Content = new StringContent(json, Encoding.UTF8, "application/json"),
    };

    private sealed class StubHandler(Func<HttpRequestMessage, HttpResponseMessage> responder) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            => Task.FromResult(responder(request));
    }
}
