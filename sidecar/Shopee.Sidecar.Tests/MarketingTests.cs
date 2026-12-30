using System.Net;
using System.Text;
using System.Text.Json;
using Shopee.Sidecar.Data;
using Shopee.Sidecar.Hub;
using Shopee.Sidecar.Marketing;
using Shopee.Sidecar.Rpc;
using Xunit;

namespace Shopee.Sidecar.Tests;

public sealed class MarketingTests : IDisposable
{
    private readonly string _tempDir;
    private readonly SidecarDb _db;
    private readonly FakeHttpMessageHandler _handler;
    private readonly HubSyncClient _hubClient;
    private DateTime _nowLocal = new(2026, 12, 24, 10, 0, 0, DateTimeKind.Local);
    private DateTimeOffset _nowUtc = new(2026, 12, 24, 3, 0, 0, TimeSpan.Zero);

    public MarketingTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "shopee-sidecar-mkt-tests-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
        _db = new SidecarDb(_tempDir);
        _handler = new FakeHttpMessageHandler();
        _hubClient = new HubSyncClient(new HttpClient(_handler, disposeHandler: false));
    }

    public void Dispose()
    {
        _hubClient.Dispose();
        _handler.Dispose();
        Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
        if (Directory.Exists(_tempDir))
        {
            Directory.Delete(_tempDir, recursive: true);
        }
    }

    private MarketingSidecarManager CreateManager()
        => new(_db, _hubClient, () => _nowLocal, () => _nowUtc);

    private SidecarDispatcher CreateDispatcher()
        => new(_db, _hubClient, marketingManager: CreateManager());

    private async Task<JsonElement> CallRpcAsync(SidecarDispatcher dispatcher, string method, object? paramsObj = null)
    {
        var req = new
        {
            jsonrpc = "2.0",
            id = 1,
            method,
            @params = paramsObj,
        };
        var line = await dispatcher.DispatchLineAsync(JsonSerializer.Serialize(req, SidecarJson.Options));
        using var doc = JsonDocument.Parse(line);
        Assert.False(doc.RootElement.TryGetProperty("error", out var err) && err.ValueKind != JsonValueKind.Null,
            $"Unexpected RPC error for {method}: {line}");
        return doc.RootElement.GetProperty("result").Clone();
    }

    private sealed class FakeHttpMessageHandler : HttpMessageHandler
    {
        public Func<HttpRequestMessage, HttpResponseMessage>? OnSend { get; set; }
        public List<(HttpMethod Method, string Path, string? Body)> Requests { get; } = [];

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var body = request.Content is null ? null : await request.Content.ReadAsStringAsync(cancellationToken);
            Requests.Add((request.Method, request.RequestUri?.AbsolutePath ?? string.Empty, body));
            if (OnSend is not null)
            {
                return OnSend(request);
            }

            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("[]", Encoding.UTF8, "application/json"),
            };
        }
    }

    // ── KmLichTuDong ──────────────────────────────────────────────────────────

    [Fact]
    public void KmLichTuDong_WindowsAndDates_MatchContract()
    {
        var now = new DateTime(2026, 12, 24, 22, 14, 0, DateTimeKind.Local);
        Assert.Equal((0, 24), KmLichTuDong.Khung(LoaiChuongTrinh.ChuongTrinhShop));
        Assert.Equal((0, 24), KmLichTuDong.Khung(LoaiChuongTrinh.Combo));
        Assert.Equal((0, 23), KmLichTuDong.Khung(LoaiChuongTrinh.FlashSale));

        Assert.Equal(new DateTime(2026, 12, 25), KmLichTuDong.NgayBatDau(now));
        Assert.Equal(new DateTime(2026, 12, 25).AddDays(180), KmLichTuDong.NgayKetThuc(now));
        Assert.Equal(new DateTime(2026, 12, 25), KmLichTuDong.NgayDichFlash(now));

        Assert.Equal(5, KmLichTuDong.TranLuotThuMoiNgay(LoaiChuongTrinh.ChuongTrinhShop));
        Assert.Equal(5, KmLichTuDong.TranLuotThuMoiNgay(LoaiChuongTrinh.Combo));
        Assert.Equal(10, KmLichTuDong.TranLuotThuMoiNgay(LoaiChuongTrinh.FlashSale));

        Assert.True(KmLichTuDong.TrongKhung(new DateTime(2026, 12, 24, 23, 59, 0), LoaiChuongTrinh.ChuongTrinhShop));
        Assert.True(KmLichTuDong.TrongKhung(new DateTime(2026, 12, 24, 23, 59, 0), LoaiChuongTrinh.Combo));
        Assert.False(KmLichTuDong.TrongKhung(new DateTime(2026, 12, 24, 23, 0, 0), LoaiChuongTrinh.FlashSale));

        var han = KmLichTuDong.HanChotLuotTuDong(now, LoaiChuongTrinh.FlashSale);
        Assert.Equal(new DateTime(2026, 12, 24, 22, 15, 0), han);
        Assert.True(KmLichTuDong.ConDuocBatDauShopMoi(now, han));
        Assert.False(KmLichTuDong.ConDuocBatDauShopMoi(new DateTime(2026, 12, 24, 22, 15, 0), han));
        Assert.Null(KmLichTuDong.HanChotLuotTuDong(now, LoaiChuongTrinh.ChuongTrinhShop));
        Assert.Null(KmLichTuDong.HanChotLuotTuDong(now, LoaiChuongTrinh.Combo));
    }

    [Fact]
    public void KmLichTuDong_RetryGap_And_NextRun()
    {
        var baseTime = new DateTime(2026, 12, 24, 10, 0, 0);
        var cfg = KmConfig.MacDinh(1) with
        {
            TuDong = true,
            SoNgay = 3,
            LanThuTuDong = baseTime,
            FlashBat = true,
            FlashLanThuTuDong = baseTime,
        };

        // 29m gap blocked, 30m gap allowed
        Assert.False(KmLichTuDong.DenGioChay(cfg, baseTime.AddMinutes(29), LoaiChuongTrinh.ChuongTrinhShop));
        Assert.True(KmLichTuDong.DenGioChay(cfg, baseTime.AddMinutes(30), LoaiChuongTrinh.ChuongTrinhShop));
        Assert.False(KmLichTuDong.DenGioGoiFlash(cfg, baseTime.AddMinutes(29)));
        Assert.True(KmLichTuDong.DenGioGoiFlash(cfg, baseTime.AddMinutes(30)));

        // Flash cutoff at 22:15
        Assert.True(KmLichTuDong.DenGioGoiFlash(cfg, new DateTime(2026, 12, 24, 22, 14, 59)));
        Assert.False(KmLichTuDong.DenGioGoiFlash(cfg, new DateTime(2026, 12, 24, 22, 15, 0)));

        // MocChayKe
        var ranCfg = cfg with { LanChayCuoi = new DateTime(2026, 12, 24, 14, 0, 0), LanThuTuDong = null };
        Assert.Equal(new DateTime(2026, 12, 27, 0, 0, 0), KmLichTuDong.MocChayKe(ranCfg, baseTime, LoaiChuongTrinh.ChuongTrinhShop));
        Assert.Equal(baseTime, KmLichTuDong.MocChayKe(ranCfg, new DateTime(2026, 12, 24, 10, 0, 0), LoaiChuongTrinh.FlashSale));
        Assert.Equal(new DateTime(2026, 12, 25, 0, 0, 0), KmLichTuDong.MocChayKe(
            ranCfg with { FlashLanChayCuoi = new DateTime(2026, 12, 24, 8, 0, 0) },
            baseTime,
            LoaiChuongTrinh.FlashSale));
    }

    [Fact]
    public void KmLichTuDong_NenGhiMoc_StrictRules()
    {
        var okShop = new KetQuaKmShop("s1", DaTao: true, SoSanPham: 10);
        var skipShop = new KetQuaKmShop("s2", BoQua: "shop rỗng");
        var errShop = new KetQuaKmShop("s3", Loi: "timeout");

        Assert.True(KmLichTuDong.NenGhiMoc(new KetQuaKm([okShop], Captcha: false, Loi: null)));
        Assert.True(KmLichTuDong.NenGhiMoc(new KetQuaKm([skipShop], Captcha: false, Loi: null)));
        Assert.False(KmLichTuDong.NenGhiMoc(new KetQuaKm([okShop], Captcha: true, Loi: null)));
        Assert.False(KmLichTuDong.NenGhiMoc(new KetQuaKm([okShop], Captcha: false, Loi: "boom")));
        Assert.False(KmLichTuDong.NenGhiMoc(new KetQuaKm([okShop], Captcha: false, Loi: null, SoShopChuaChay: 1)));
        Assert.False(KmLichTuDong.NenGhiMoc(new KetQuaKm([skipShop, errShop], Captcha: false, Loi: null)));
        Assert.False(KmLichTuDong.NenGhiMoc(new KetQuaKm([], Captcha: false, Loi: null)));
    }

    // ── KmFormRules ───────────────────────────────────────────────────────────

    [Fact]
    public void KmFormRules_ValidationAndWireShapes()
    {
        var bd = new DateTime(2026, 12, 25);
        var kt = bd.AddDays(180);

        Assert.Null(KmFormRules.KiemTraForm("KM 25-12-2026 09:30", "09:30", 5, true, 3));
        Assert.NotNull(KmFormRules.KiemTraForm("KM", "25:00", 5, false, 1));
        Assert.NotNull(KmFormRules.KiemTraForm("KM", "09:30", 0, false, 1));
        Assert.NotNull(KmFormRules.KiemTraForm("KM", "09:30", 100, false, 1));

        // Combo fail-closed: len > 25, loai = 1 rejected, loai = 2 giam > 99 rejected
        var autoComboName = KmFormRules.SinhTenComboMacDinh(bd);
        Assert.Equal("Combo 25-12-2026", autoComboName);
        Assert.Equal(16, autoComboName.Length);
        Assert.Null(KmFormRules.KiemTraFormCombo(autoComboName, "11:00", 3, 2, 2000, 3));
        Assert.Null(KmFormRules.KiemTraFormCombo(autoComboName, "11:00", 2, 2, 15, 3));
        Assert.NotNull(KmFormRules.KiemTraFormCombo(new string('A', 26), "11:00", 3, 2, 2000, 3));
        Assert.NotNull(KmFormRules.KiemTraFormCombo(autoComboName, "11:00", 1, 2, 2000, 3));
        Assert.NotNull(KmFormRules.KiemTraFormCombo(autoComboName, "11:00", 2, 2, 100, 3));
        Assert.NotNull(KmFormRules.KiemTraFormCombo(autoComboName, "11:00", 3, 1, 2000, 3));

        // Flash fail-closed: % 0/100 rejected, cheDo invalid rejected
        Assert.Null(KmFormRules.KiemTraFormFlash(5, 10, 0));
        Assert.Null(KmFormRules.KiemTraFormFlash(5, 10, 1));
        Assert.NotNull(KmFormRules.KiemTraFormFlash(0, 10, 0));
        Assert.NotNull(KmFormRules.KiemTraFormFlash(100, 10, 0));
        Assert.NotNull(KmFormRules.KiemTraFormFlash(5, 0, 0));
        Assert.NotNull(KmFormRules.KiemTraFormFlash(5, 10, 2));

        // Wire JSON shapes
        var kmJson = KmFormRules.BuildKmThamSo("KM Test", bd, kt, "09:30", 7);
        Assert.Equal("KM Test", kmJson.GetProperty("ten").GetString());
        Assert.Equal(25, kmJson.GetProperty("bd").GetProperty("ngayTrongThang").GetInt32());
        Assert.Equal(12, kmJson.GetProperty("bd").GetProperty("thang").GetInt32());
        Assert.Equal(2026, kmJson.GetProperty("bd").GetProperty("nam").GetInt32());
        Assert.Equal("25-12-2026", kmJson.GetProperty("bd").GetProperty("ngayDayDu").GetString());
        Assert.Equal("09:30", kmJson.GetProperty("gio").GetString());
        Assert.Equal(7, kmJson.GetProperty("phanTram").GetInt32());

        var comboJson = KmFormRules.BuildComboThamSo(autoComboName, bd, kt, "11:00", 3, 2, 2000, 3);
        Assert.Equal(3, comboJson.GetProperty("loai").GetInt32());
        Assert.Equal(2, comboJson.GetProperty("muaSl").GetInt32());
        Assert.Equal(2000, comboJson.GetProperty("giam").GetInt32());
        Assert.Equal(3, comboJson.GetProperty("gioiHan").GetInt32());

        var flashJson = KmFormRules.BuildFlashThamSo(bd, 8, 15, 1, ["222", "111", "222"]);
        Assert.Equal(25, flashJson.GetProperty("ngay").GetInt32());
        Assert.Equal(12, flashJson.GetProperty("thang").GetInt32());
        Assert.Equal(2026, flashJson.GetProperty("nam").GetInt32());
        Assert.Equal(8, flashJson.GetProperty("phanTramGiam").GetInt32());
        Assert.Equal(15, flashJson.GetProperty("soLuongThamGia").GetInt32());
        Assert.Equal(1, flashJson.GetProperty("cheDo").GetInt32());
        Assert.Equal(2, flashJson.GetProperty("daChayItemIds").GetArrayLength());
    }

    // ── KmConfig.CungCauHinh & KmHoSoGop.Merge ────────────────────────────────

    [Fact]
    public void KmHoSoGop_Merge_LastWriterWinsAndMaxTimestamps()
    {
        var t1 = new DateTimeOffset(2026, 12, 20, 1, 0, 0, TimeSpan.Zero);
        var t2 = new DateTimeOffset(2026, 12, 21, 1, 0, 0, TimeSpan.Zero);
        var r1 = new DateTimeOffset(2026, 12, 22, 2, 0, 0, TimeSpan.Zero);
        var r2 = new DateTimeOffset(2026, 12, 23, 2, 0, 0, TimeSpan.Zero);

        var local = KmConfig.MacDinh(1) with
        {
            PhanTram = 5,
            CfgUpdatedAt = null,
            LanChayCuoi = KmMocThoiGian.VeMay(r2),
            FlashLanChayCuoi = KmMocThoiGian.VeMay(r1),
        };

        var remote = new KmProfileItemDto
        {
            Login = "sub1",
            TuDong = true,
            SoNgay = 5,
            PhanTram = 12,
            GioBatDau = "08:00",
            GioKetThuc = "09:00",
            CfgUpdatedAt = t1,
            ComboBat = true,
            ComboLoai = 2,
            ComboGiam = 10,
            FlashBat = true,
            FlashPhanTramGiam = 9,
            FlashSoLuongThamGia = 20,
            FlashCheDo = 1,
            LanChayCuoi = r1,      // older than local r2 -> local r2 must win
            FlashLanChayCuoi = r2, // newer than local r1 -> remote r2 must win
            ComboLanThuTuDong = r1,
        };

        // null CfgUpdatedAt loses to non-null
        var merged1 = KmHoSoGop.Merge(local, remote);
        Assert.Equal(12, merged1.PhanTram);
        Assert.Equal(KmMocThoiGian.VeMay(r2), merged1.LanChayCuoi);
        Assert.Equal(KmMocThoiGian.VeMay(r2), merged1.FlashLanChayCuoi);
        Assert.Equal(KmMocThoiGian.VeMay(r1), merged1.ComboLanThuTuDong);
        Assert.Equal(9, merged1.FlashPhanTramGiam);
        Assert.Equal(1, merged1.FlashCheDo);

        // Older remote loses to newer local, but still max-merges timestamps
        var newerLocal = merged1 with { PhanTram = 15, CfgUpdatedAt = KmMocThoiGian.VeMay(t2) };
        var merged2 = KmHoSoGop.Merge(newerLocal, remote);
        Assert.Equal(15, merged2.PhanTram);
        Assert.Equal(KmMocThoiGian.VeMay(r2), merged2.LanChayCuoi);

        // Tie keeps local
        var tieRemote = new KmProfileItemDto
        {
            Login = "sub1",
            PhanTram = 99,
            CfgUpdatedAt = t2,
        };
        var mergedTie = KmHoSoGop.Merge(newerLocal, tieRemote);
        Assert.Equal(15, mergedTie.PhanTram);

        // CungCauHinh ignores CfgUpdatedAt and run timestamps
        var sameCfg = newerLocal with
        {
            CfgUpdatedAt = KmMocThoiGian.VeMay(t1),
            LanChayCuoi = null,
            ChonCombo = !newerLocal.ChonCombo,
        };
        Assert.True(KmConfig.CungCauHinh(newerLocal, sameCfg));
        Assert.False(KmConfig.CungCauHinh(newerLocal, newerLocal with { FlashPhanTramGiam = 7 }));
    }

    // ── SidecarDb.Marketing ───────────────────────────────────────────────────

    [Fact]
    public void SidecarDb_Import_Progress_FlashSku_And_MonotonicAttempt()
    {
        var ordersProf = _db.SaveProfile(new ProfileSaveInput(null, "Orders Sub", "orders", "subaccount", "SubUserA"));
        _db.SaveProfile(new ProfileSaveInput(null, "Xem Sub Dup", "xem", "subaccount", "subusera")); // case-insensitive dup
        _db.SaveProfile(new ProfileSaveInput(null, "Direct Orders", "orders", "direct", "DirectUser")); // ignored
        _db.UpsertShopsFromPicker(ordersProf.Id, [new PickerShopInput("rk1", "Shop One", "shop_one")], complete: true);

        var imported1 = _db.ImportMarketingProfiles();
        Assert.Equal(0, imported1.ImportedCount);
        Assert.Equal(3, imported1.SkippedCount);
        Assert.Equal(3, imported1.Profiles.Count);
        var mktProf = imported1.Profiles.Single(p => p.ProfileId == ordersProf.Id);
        Assert.Equal("orders", mktProf.Lane);
        Assert.Equal($"persist:profile-{ordersProf.Id}-marketing", mktProf.PartitionKey);
        Assert.Equal(1, mktProf.ShopCount);

        // Source profile untouched and no duplicates created
        Assert.Equal(3, _db.ListProfiles().Count);
        Assert.Contains(_db.ListProfiles(), p => p.Id == ordersProf.Id && p.Lane == "orders");

        // Second import remains idempotent
        var imported2 = _db.ImportMarketingProfiles();
        Assert.Equal(0, imported2.ImportedCount);
        Assert.Equal(3, imported2.SkippedCount);

        // Flash progress & pruning < D+1
        _db.AddDoneShopsFlash(mktProf.ProfileId, "2026-12-24", ["old_shop"]);
        _db.RecordFlashShopsSeen(mktProf.ProfileId, "2026-12-24", 2);
        _db.AddDoneShopsFlash(mktProf.ProfileId, "2026-12-25", ["Shop_One"]);
        _db.RecordFlashShopsSeen(mktProf.ProfileId, "2026-12-25", 3);
        _db.PruneFlashProgressBefore("2026-12-25");
        Assert.Empty(_db.GetDoneShopsFlash(mktProf.ProfileId, "2026-12-24"));
        Assert.Equal(0, _db.GetFlashShopsSeen(mktProf.ProfileId, "2026-12-24"));
        Assert.Contains("shop_one", _db.GetDoneShopsFlash(mktProf.ProfileId, "2026-12-25"));
        Assert.Equal(3, _db.GetFlashShopsSeen(mktProf.ProfileId, "2026-12-25"));

        // Flash SKU append & cycle reset
        Assert.Equal(["101", "102"], _db.UpdateFlashSkuProgress(mktProf.ProfileId, "SHOP_ONE", ["102", "101"], false));
        Assert.Equal(["101", "102", "103"], _db.UpdateFlashSkuProgress(mktProf.ProfileId, "shop_one", ["102", "103"], false));
        Assert.Equal(["201"], _db.UpdateFlashSkuProgress(mktProf.ProfileId, "shop_one", ["201"], true));
        Assert.Empty(_db.UpdateFlashSkuProgress(mktProf.ProfileId, "shop_one", [], true));

        // Monotonic CapNhatMocThuTuDong (orphan profile returns false)
        Assert.False(_db.CapNhatMocThuTuDong(99999, LoaiChuongTrinh.ChuongTrinhShop, new DateTime(2026, 12, 24, 10, 0, 0)));
        var tFirst = new DateTime(2026, 12, 24, 10, 0, 0);
        Assert.True(_db.CapNhatMocThuTuDong(mktProf.ProfileId, LoaiChuongTrinh.ChuongTrinhShop, tFirst));
        Assert.False(_db.CapNhatMocThuTuDong(mktProf.ProfileId, LoaiChuongTrinh.ChuongTrinhShop, tFirst.AddMinutes(-5)));
        Assert.False(_db.CapNhatMocThuTuDong(mktProf.ProfileId, LoaiChuongTrinh.ChuongTrinhShop, tFirst));
        Assert.True(_db.CapNhatMocThuTuDong(mktProf.ProfileId, LoaiChuongTrinh.ChuongTrinhShop, tFirst.AddMinutes(5)));
    }

    // ── All mkt.* RPC round-trips + dynamic ping version ──────────────────────

    [Fact]
    public async Task Dispatcher_All14MarketingRpcs_And_PingVersion()
    {
        var dispatcher = CreateDispatcher();

        // 0. Ping version matches SidecarDispatcher.SidecarVersion
        var ping = await CallRpcAsync(dispatcher, "system.ping");
        Assert.Equal(SidecarDispatcher.SidecarVersion, ping.GetProperty("version").GetString());

        // Set hub config for machine code + mock sync
        _db.SaveHubConfig(new HubConfigSaveInput("https://hub.example.test", "tok", false, "MACHINE-A", false));
        var ordersProf = _db.SaveProfile(new ProfileSaveInput(null, "Sub 1", "orders", "subaccount", "sub1@test"));
        _db.UpsertShopsFromPicker(ordersProf.Id,
        [
            new PickerShopInput("rk1", "Alpha Shop", "alpha_shop"),
            new PickerShopInput("rk2", "Beta Shop", "beta_shop"),
        ], complete: true);

        // 1 & 2. Settings (defaults off + empty profile allowlist, then clamping check)
        var sDefault = await CallRpcAsync(dispatcher, "mkt.getSettings");
        Assert.False(sDefault.GetProperty("autoScheduleEnabled").GetBoolean());
        Assert.Equal(0, sDefault.GetProperty("autoScheduleProfileIds").GetArrayLength());

        var sSaved = await CallRpcAsync(dispatcher, "mkt.saveSettings", new
        {
            parallelCount = 9,
            restMinSeconds = 200,
            restMaxSeconds = 100,
            autoScheduleEnabled = true,
            autoScheduleProfileIds = Array.Empty<long>(),
        });
        Assert.Equal(4, sSaved.GetProperty("parallelCount").GetInt32());
        Assert.Equal(200, sSaved.GetProperty("restMinSeconds").GetInt32());
        Assert.Equal(200, sSaved.GetProperty("restMaxSeconds").GetInt32());
        Assert.Equal(0, sSaved.GetProperty("autoScheduleProfileIds").GetArrayLength());
        var sGet = await CallRpcAsync(dispatcher, "mkt.getSettings");
        Assert.Equal(4, sGet.GetProperty("parallelCount").GetInt32());

        // 3 & 4. Import (idempotent on unified accounts) & List profiles
        var imported = await CallRpcAsync(dispatcher, "mkt.importProfiles");
        Assert.Equal(0, imported.GetProperty("importedCount").GetInt32());
        Assert.Equal(1, imported.GetProperty("skippedCount").GetInt32());
        var listed = await CallRpcAsync(dispatcher, "mkt.listProfiles");
        var firstMkt = listed.GetProperty("profiles")[0];
        var profileId = firstMkt.GetProperty("profileId").GetInt64();
        Assert.Equal(ordersProf.Id, profileId);
        Assert.Equal($"persist:profile-{ordersProf.Id}-marketing", firstMkt.GetProperty("partitionKey").GetString());

        // 5 & 6. Get & Save config (unchanged doesn't bump cfgUpdatedAt)
        var cfgInitial = await CallRpcAsync(dispatcher, "mkt.getConfig", new { profileId });
        Assert.Equal(3, cfgInitial.GetProperty("config").GetProperty("soNgay").GetInt32());

        var unchanged = await CallRpcAsync(dispatcher, "mkt.saveConfig", new { profileId, phanTram = 5 });
        Assert.False(unchanged.GetProperty("changed").GetBoolean());
        Assert.False(unchanged.GetProperty("cfgUpdatedAtBumped").GetBoolean());

        var changed = await CallRpcAsync(dispatcher, "mkt.saveConfig", new
        {
            profileId,
            tuDong = true,
            phanTram = 8,
            comboBat = true,
            flashBat = true,
            flashPhanTramGiam = 6,
            flashSoLuongThamGia = 12,
            flashCheDo = 1,
            chonKm = true,
            chonCombo = true,
            chonFlash = true,
        });
        Assert.True(changed.GetProperty("changed").GetBoolean());
        Assert.True(changed.GetProperty("cfgUpdatedAtBumped").GetBoolean());

        // 9. Update Flash SKU progress
        var skuRes = await CallRpcAsync(dispatcher, "mkt.updateFlashSkuProgress", new
        {
            profileId,
            shopKey = "alpha_shop",
            itemIdsDaChay = new[] { "9001", "9002" },
            skuDaResetChuKy = false,
        });
        Assert.Equal(2, skuRes.GetProperty("daChayItemIds").GetArrayLength());

        // 7. Build Flash plan (includes per-shop daChayItemIds for cheDo=1)
        var flashPlan = await CallRpcAsync(dispatcher, "mkt.buildProgramPlan", new { profileId, loai = 2 });
        Assert.True(flashPlan.GetProperty("ok").GetBoolean());
        Assert.Equal(2, flashPlan.GetProperty("shops").GetArrayLength());
        Assert.Equal(2, flashPlan.GetProperty("shops")[0].GetProperty("thamSo").GetProperty("daChayItemIds").GetArrayLength());

        // 8. Record shop results (alpha ok, beta ngayMaiKhongDo -> beta NOT marked done!)
        var rec1 = await CallRpcAsync(dispatcher, "mkt.recordShopResult", new
        {
            profileId,
            loai = 2,
            shopKey = "alpha_shop",
            shopName = "Alpha Shop",
            shopLogin = "alpha_shop",
            soSanPham = 10,
            soKhungDaTao = 2,
            daTao = true,
        });
        Assert.True(rec1.GetProperty("markedDone").GetBoolean());

        var rec2 = await CallRpcAsync(dispatcher, "mkt.recordShopResult", new
        {
            profileId,
            loai = 2,
            shopKey = "beta_shop",
            shopName = "Beta Shop",
            shopLogin = "beta_shop",
            boQua = "ngày mai không đỏ",
            ngayMaiKhongDo = true,
        });
        Assert.False(rec2.GetProperty("markedDone").GetBoolean());

        // 11. List shop results by day (4-column grouping)
        var byDay = await CallRpcAsync(dispatcher, "mkt.listShopResultsByDay", new { profileId, dayKey = "2026-12-24" });
        var rows = byDay.GetProperty("rows");
        Assert.Equal(2, rows.GetArrayLength());
        Assert.Equal(10, rows[0].GetProperty("flash").GetProperty("soSanPham").GetInt32());
        Assert.Equal(JsonValueKind.Null, rows[0].GetProperty("km").ValueKind);

        // 10. Finalize Flash run: incomplete because beta is ngayMaiKhongDo -> milestone false
        var finFail = await CallRpcAsync(dispatcher, "mkt.finalizeProgramRun", new
        {
            profileId,
            loai = 2,
            shops = new object[]
            {
                new { shopKey = "alpha_shop", daTao = true, soSanPham = 10 },
                new { shopKey = "beta_shop", boQua = "ngày mai không đỏ", ngayMaiKhongDo = true },
            },
        });
        Assert.False(finFail.GetProperty("milestoneRecorded").GetBoolean());

        // Record KM ok and finalize -> milestone true & progress cleared
        await CallRpcAsync(dispatcher, "mkt.recordShopResult", new
        {
            profileId,
            loai = 0,
            shopKey = "alpha_shop",
            daTao = true,
            soSanPham = 25,
        });
        var finKm = await CallRpcAsync(dispatcher, "mkt.finalizeProgramRun", new
        {
            profileId,
            loai = 0,
            shops = new[]
            {
                new { shopKey = "alpha_shop", daTao = true, soSanPham = 25 },
            },
        });
        Assert.True(finKm.GetProperty("milestoneRecorded").GetBoolean());
        Assert.True(finKm.GetProperty("progressCleared").GetBoolean());

        // 13. Empty allowlist yields 0 items; ticking profileId enables due schedules even when MachineCode is empty
        _db.SaveHubConfig(new HubConfigSaveInput("https://hub.example.test", "tok", false, "", false));
        var dueUnticked = await CallRpcAsync(dispatcher, "mkt.checkDueSchedules", new { claimAttempt = false, includePlan = false });
        Assert.Equal(0, dueUnticked.GetProperty("items").GetArrayLength());

        await CallRpcAsync(dispatcher, "mkt.saveSettings", new
        {
            parallelCount = 4,
            restMinSeconds = 200,
            restMaxSeconds = 200,
            autoScheduleEnabled = true,
            autoScheduleProfileIds = new[] { profileId },
        });
        var dueNoMachine = await CallRpcAsync(dispatcher, "mkt.checkDueSchedules", new { claimAttempt = false, includePlan = false });
        Assert.Equal(string.Empty, dueNoMachine.GetProperty("machineCode").GetString());
        Assert.Equal(2, dueNoMachine.GetProperty("items").GetArrayLength());

        // Restore MachineCode and check due schedules: Flash (2) -> Combo (1) (KM already finished!)
        _db.SaveHubConfig(new HubConfigSaveInput("https://hub.example.test", "tok", false, "MACHINE-A", false));
        var due = await CallRpcAsync(dispatcher, "mkt.checkDueSchedules", new { claimAttempt = true, includePlan = true });
        var dueItems = due.GetProperty("items");
        Assert.Equal(2, dueItems.GetArrayLength());
        Assert.Equal(2, dueItems[0].GetProperty("loai").GetInt32()); // Flash first
        Assert.True(dueItems[0].GetProperty("claimed").GetBoolean());
        Assert.Equal(1, dueItems[1].GetProperty("loai").GetInt32()); // Combo second
        Assert.True(dueItems[1].GetProperty("claimed").GetBoolean());

        // Immediately checking again -> retry gap 30m blocks both
        var dueAgain = await CallRpcAsync(dispatcher, "mkt.checkDueSchedules", new { claimAttempt = false });
        Assert.Equal(0, dueAgain.GetProperty("items").GetArrayLength());

        // 12. Reset progress
        var reset = await CallRpcAsync(dispatcher, "mkt.resetProgress", new { profileId, resetFlashSku = true });
        Assert.True(reset.GetProperty("ok").GetBoolean());
        Assert.True(reset.GetProperty("deletedRows").GetInt32() > 0);

        // 14. Sync Hub profiles (GET + POST /orders/km)
        _handler.OnSend = req =>
        {
            if (req.Method == HttpMethod.Get && req.RequestUri?.AbsolutePath == HubRoutes.KmProfiles)
            {
                var remote = new[]
                {
                    new KmProfileItemDto
                    {
                        Login = "sub1@test",
                        TuDong = true,
                        PhanTram = 14,
                        CfgUpdatedAt = _nowUtc.AddMinutes(5),
                        FlashBat = true,
                        FlashPhanTramGiam = 9,
                        FlashSoLuongThamGia = 20,
                        FlashCheDo = 1,
                    },
                };
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(JsonSerializer.Serialize(remote, SidecarJson.HubJsonOptions), Encoding.UTF8, "application/json"),
                };
            }

            if (req.Method == HttpMethod.Post && req.RequestUri?.AbsolutePath == HubRoutes.KmProfiles)
            {
                var pushResp = new KmProfilesResponse { HoSoDaGop = [] };
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(JsonSerializer.Serialize(pushResp, SidecarJson.HubJsonOptions), Encoding.UTF8, "application/json"),
                };
            }

            return new HttpResponseMessage(HttpStatusCode.NotFound);
        };

        var syncRes = await CallRpcAsync(dispatcher, "mkt.syncHubProfiles");
        Assert.True(syncRes.GetProperty("ok").GetBoolean());
        Assert.Equal(1, syncRes.GetProperty("pulled").GetInt32());
        Assert.Equal(1, syncRes.GetProperty("pushed").GetInt32());
        var afterSync = await CallRpcAsync(dispatcher, "mkt.getConfig", new { profileId });
        Assert.Equal(14, afterSync.GetProperty("config").GetProperty("phanTram").GetInt32());
    }

    [Fact]
    public async Task SyncHubProfiles_CreatesMissingMarketingProfiles_And_SaveProfileInitializesMarketingConfig()
    {
        var dispatcher = CreateDispatcher();
        _db.SaveHubConfig(new HubConfigSaveInput("https://hub.example.test", "tok", false, "MACHINE-A", false));

        // 1. SaveProfile with any lane immediately creates a marketing_configs row.
        var directMkt = _db.SaveProfile(new ProfileSaveInput(null, "Direct Mkt", "marketing", "direct", null));
        Assert.True(_db.CapNhatMocThuTuDong(directMkt.Id, LoaiChuongTrinh.ChuongTrinhShop, new DateTime(2026, 12, 24, 9, 0, 0)));

        // 2. Seed a profile matching Hub login only_mkt@test and a discovered shop.
        var ordersProf = _db.SaveProfile(new ProfileSaveInput(null, "Orders Src", "orders", "subaccount", "only_mkt@test"));
        _db.UpsertShopsFromPicker(ordersProf.Id, [new PickerShopInput("rk_copy", "Copied Shop", "copied_shop")], complete: true);

        var postCalls = 0;
        var expectedLanChayCuoi = _nowUtc.AddHours(-2);
        _handler.OnSend = req =>
        {
            if (req.Method == HttpMethod.Get && req.RequestUri?.AbsolutePath == HubRoutes.KmProfiles)
            {
                var remote = new[]
                {
                    new KmProfileItemDto
                    {
                        Login = "only_mkt@test",
                        PhanTram = 12,
                        CfgUpdatedAt = _nowUtc.AddMinutes(1),
                        LanChayCuoi = expectedLanChayCuoi,
                    },
                    new KmProfileItemDto
                    {
                        Login = "brand_new_mkt@test",
                        PhanTram = 9,
                        CfgUpdatedAt = _nowUtc.AddMinutes(1),
                    },
                };
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(JsonSerializer.Serialize(remote, SidecarJson.HubJsonOptions), Encoding.UTF8, "application/json"),
                };
            }

            if (req.Method == HttpMethod.Post && req.RequestUri?.AbsolutePath == HubRoutes.KmProfiles)
            {
                postCalls++;
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"hoSoDaGop":[]}""", Encoding.UTF8, "application/json"),
                };
            }

            return new HttpResponseMessage(HttpStatusCode.NotFound);
        };

        // 3. Call mkt.syncHubProfiles: merges onto existing unified profile and creates only truly new login.
        var syncRes = await CallRpcAsync(dispatcher, "mkt.syncHubProfiles");
        Assert.True(syncRes.GetProperty("ok").GetBoolean());
        Assert.Equal(2, syncRes.GetProperty("pulled").GetInt32());
        Assert.Equal(1, syncRes.GetProperty("created").GetInt32());
        Assert.Equal(2, syncRes.GetProperty("merged").GetInt32());
        Assert.Equal(1, syncRes.GetProperty("pushed").GetInt32());
        Assert.Equal(1, postCalls);

        // 4. Existing unified profile keeps its id & shop (no duplicate created); new login gets lane="xem".
        var matchedProfiles = _db.ListProfiles()
            .Where(p => string.Equals(p.SubaccountUser, "only_mkt@test", StringComparison.OrdinalIgnoreCase))
            .ToList();
        var unifiedExisting = Assert.Single(matchedProfiles);
        Assert.Equal(ordersProf.Id, unifiedExisting.Id);
        Assert.Single(_db.ListShops(ordersProf.Id));

        var cfg = _db.GetMarketingConfig(ordersProf.Id);
        Assert.Equal(12, cfg.PhanTram);
        Assert.NotNull(cfg.LanChayCuoi);

        var createdUnified = Assert.Single(_db.ListProfiles(), p =>
            string.Equals(p.SubaccountUser, "brand_new_mkt@test", StringComparison.OrdinalIgnoreCase));
        Assert.Equal("xem", createdUnified.Lane);
        Assert.Equal("subaccount", createdUnified.LoginType);
        Assert.Equal(9, _db.GetMarketingConfig(createdUnified.Id).PhanTram);
    }

    [Fact]
    public async Task SyncHubProfiles_SyncsDirectProfilesWithConfig_AndPullsDirectLogin()
    {
        var dispatcher = CreateDispatcher();
        _db.SaveHubConfig(new HubConfigSaveInput("https://hub.example.test", "tok", false, "MACHINE-A", false));

        var directWithCfg = _db.SaveProfile(new ProfileSaveInput(null, "direct_with_cfg", "xem", "direct", null));
        await CallRpcAsync(dispatcher, "mkt.saveConfig", new
        {
            profileId = directWithCfg.Id,
            tuDong = true,
            phanTram = 7
        });

        string? pushedBody = null;
        _handler.OnSend = req =>
        {
            if (req.Method == HttpMethod.Get && req.RequestUri?.AbsolutePath == HubRoutes.KmProfiles)
            {
                var remote = new[]
                {
                    new KmProfileItemDto
                    {
                        Login = "ngxuanmui",
                        PhanTram = 11,
                        CfgUpdatedAt = _nowUtc.AddMinutes(1),
                    },
                };
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(JsonSerializer.Serialize(remote, SidecarJson.HubJsonOptions), Encoding.UTF8, "application/json"),
                };
            }

            if (req.Method == HttpMethod.Post && req.RequestUri?.AbsolutePath == HubRoutes.KmProfiles)
            {
                pushedBody = req.Content?.ReadAsStringAsync().GetAwaiter().GetResult();
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"hoSoDaGop":[]}""", Encoding.UTF8, "application/json"),
                };
            }

            return new HttpResponseMessage(HttpStatusCode.NotFound);
        };

        var syncRes = await CallRpcAsync(dispatcher, "mkt.syncHubProfiles");
        Assert.True(syncRes.GetProperty("ok").GetBoolean());
        Assert.Equal(1, syncRes.GetProperty("pulled").GetInt32());
        Assert.Equal(1, syncRes.GetProperty("created").GetInt32());
        Assert.Equal(1, syncRes.GetProperty("pushed").GetInt32());

        var pulledDirect = Assert.Single(_db.ListProfiles(), p => p.Name == "ngxuanmui");
        Assert.Equal("direct", pulledDirect.LoginType);
        Assert.Null(pulledDirect.SubaccountUser);
        Assert.Equal(11, _db.GetMarketingConfig(pulledDirect.Id).PhanTram);

        Assert.NotNull(pushedBody);
        using var doc = JsonDocument.Parse(pushedBody!);
        var pushedLogins = doc.RootElement.GetProperty("profiles").EnumerateArray()
            .Select(x => x.GetProperty("login").GetString())
            .ToList();
        Assert.Contains("direct_with_cfg", pushedLogins);
    }

    [Fact]
    public async Task FinalizeProgramRun_FlashSale_PersistsSkuProgressFallback()
    {
        var dispatcher = CreateDispatcher();
        var prof = _db.SaveProfile(new ProfileSaveInput(null, "Flash SKU Fallback", "orders", "subaccount", "flash_sku_sub"));

        // 1. First run persists ItemIdsDaChay when SkuDaResetChuKy == false
        await CallRpcAsync(dispatcher, "mkt.finalizeProgramRun", new
        {
            profileId = prof.Id,
            loai = (int)LoaiChuongTrinh.FlashSale,
            ngayDich = "2026-12-25",
            shops = new object[]
            {
                new
                {
                    shopKey = "shop_sku",
                    daTao = true,
                    soSanPham = 2,
                    itemIdsDaChay = new[] { "100", "200" },
                    skuDaResetChuKy = false,
                },
            },
        });
        Assert.Equal(["100", "200"], _db.GetFlashSkuProgress(prof.Id, "shop_sku"));

        // 2. Subsequent run merges new IDs with deduplication when SkuDaResetChuKy == false
        await CallRpcAsync(dispatcher, "mkt.finalizeProgramRun", new
        {
            profileId = prof.Id,
            loai = (int)LoaiChuongTrinh.FlashSale,
            ngayDich = "2026-12-25",
            shops = new object[]
            {
                new
                {
                    shopKey = "shop_sku",
                    daTao = true,
                    soSanPham = 2,
                    itemIdsDaChay = new[] { "200", "300" },
                    skuDaResetChuKy = false,
                },
            },
        });
        Assert.Equal(["100", "200", "300"], _db.GetFlashSkuProgress(prof.Id, "shop_sku"));

        // 3. Cycle reset replaces stored IDs when SkuDaResetChuKy == true
        await CallRpcAsync(dispatcher, "mkt.finalizeProgramRun", new
        {
            profileId = prof.Id,
            loai = (int)LoaiChuongTrinh.FlashSale,
            ngayDich = "2026-12-25",
            shops = new object[]
            {
                new
                {
                    shopKey = "shop_sku",
                    daTao = true,
                    soSanPham = 1,
                    itemIdsDaChay = new[] { "400" },
                    skuDaResetChuKy = true,
                },
            },
        });
        Assert.Equal(["400"], _db.GetFlashSkuProgress(prof.Id, "shop_sku"));
    }

    [Fact]
    public void SaveMarketingFormConfig_PreservesMilestonesAndAutoAttempts()
    {
        var prof = _db.SaveProfile(new ProfileSaveInput(null, "Mkt Preserve", "xem", "subaccount", "preserve@sub"));
        var tKm = new DateTime(2026, 12, 20, 9, 0, 0);
        var tKmTry = new DateTime(2026, 12, 20, 9, 15, 0);
        var tCombo = new DateTime(2026, 12, 21, 11, 0, 0);
        var tFlash = new DateTime(2026, 12, 22, 13, 0, 0);

        var initial = KmConfig.MacDinh(prof.Id) with
        {
            TuDong = true,
            PhanTram = 5,
            LanChayCuoi = tKm,
            LanThuTuDong = tKmTry,
            ComboLanChayCuoi = tCombo,
            ComboLanThuTuDong = tCombo.AddMinutes(5),
            FlashLanChayCuoi = tFlash,
            FlashLanThuTuDong = tFlash.AddMinutes(10),
            AutoAttemptDay = "2026-12-22",
            AutoAttemptsKm = 2,
            AutoAttemptsCombo = 1,
            AutoAttemptsFlash = 3,
        };
        _db.SaveMarketingConfig(initial);

        // Save form config with different discount & wiped milestones in the passed record.
        _db.SaveMarketingFormConfig(KmConfig.MacDinh(prof.Id) with
        {
            TuDong = true,
            PhanTram = 12,
            SoNgay = 5,
            CfgUpdatedAt = new DateTime(2026, 12, 22, 14, 0, 0),
            LanChayCuoi = null,
            LanThuTuDong = null,
            ComboLanChayCuoi = null,
            ComboLanThuTuDong = null,
            FlashLanChayCuoi = null,
            FlashLanThuTuDong = null,
            AutoAttemptDay = null,
            AutoAttemptsKm = 0,
            AutoAttemptsCombo = 0,
            AutoAttemptsFlash = 0,
        });

        var reloaded = _db.GetMarketingConfig(prof.Id);
        Assert.Equal(12, reloaded.PhanTram);
        Assert.Equal(5, reloaded.SoNgay);
        Assert.Equal(tKm, reloaded.LanChayCuoi);
        Assert.Equal(tKmTry, reloaded.LanThuTuDong);
        Assert.Equal(tCombo, reloaded.ComboLanChayCuoi);
        Assert.Equal(tCombo.AddMinutes(5), reloaded.ComboLanThuTuDong);
        Assert.Equal(tFlash, reloaded.FlashLanChayCuoi);
        Assert.Equal(tFlash.AddMinutes(10), reloaded.FlashLanThuTuDong);
        Assert.Equal("2026-12-22", reloaded.AutoAttemptDay);
        Assert.Equal(2, reloaded.AutoAttemptsKm);
        Assert.Equal(1, reloaded.AutoAttemptsCombo);
        Assert.Equal(3, reloaded.AutoAttemptsFlash);
    }

    [Fact]
    public void CheckDueSchedules_InvalidPlanCooldown_OnePerProfile_And_ExcludeProfileIds()
    {
        var now = new DateTime(2026, 12, 25, 11, 30, 0);
        var p1 = _db.SaveProfile(new ProfileSaveInput(null, "P1", "xem", "subaccount", "p1@sub"));
        var p2 = _db.SaveProfile(new ProfileSaveInput(null, "P2", "xem", "subaccount", "p2@sub"));
        _db.UpsertShopsFromPicker(p1.Id, [new PickerShopInput("s1", "Shop 1", "shop_1")], complete: true);
        _db.UpsertShopsFromPicker(p2.Id, [new PickerShopInput("s2", "Shop 2", "shop_2")], complete: true);
        _db.SaveMarketingSettings(new MktGlobalSettingsDto(
            ParallelCount: 1,
            RestMinSeconds: 0,
            RestMaxSeconds: 0,
            AutoScheduleEnabled: true,
            AutoScheduleProfileIds: [p1.Id, p2.Id]));

        // P1 has invalid Flash (0% discount) + valid KM + valid Combo.
        _db.SaveMarketingConfig(KmConfig.MacDinh(p1.Id) with
        {
            TuDong = true,
            GioBatDau = "10:00",
            ComboBat = true,
            ComboGioBatDau = "11:00",
            FlashBat = true,
            FlashPhanTramGiam = 0, // invalid -> triggers cooldown without incrementing attempts
        });
        // P2 has valid KM + valid Flash.
        _db.SaveMarketingConfig(KmConfig.MacDinh(p2.Id) with
        {
            TuDong = true,
            GioBatDau = "10:00",
            FlashBat = true,
            FlashPhanTramGiam = 5,
        });

        var mgr = new MarketingSidecarManager(_db, new HubSyncClient(), () => now);
        var res = mgr.CheckDueSchedules(new MktCheckDueSchedulesRequest(
            NowLocal: now,
            ClaimAttempt: true,
            IncludePlan: true,
            OnePerProfile: true,
            ExcludeProfileIds: [p2.Id]));

        // P2 excluded; P1's Flash plan failed (cooldown stamped, attempts stay 0); P1 falls through to KM only (OnePerProfile).
        Assert.Single(res.Items);
        Assert.Equal(p1.Id, res.Items[0].ProfileId);
        Assert.Equal((int)LoaiChuongTrinh.ChuongTrinhShop, res.Items[0].Loai);

        var p1Cfg = _db.GetMarketingConfig(p1.Id);
        Assert.Equal(now, p1Cfg.FlashLanThuTuDong);
        Assert.Equal(0, p1Cfg.AutoAttemptsFlash);
        Assert.Equal(1, p1Cfg.AutoAttemptsKm);
    }

    [Fact]
    public async Task FinalizeProgramRun_IsAutoRun_And_ClaimAutoAttempt_Rpc()
    {
        var now = new DateTime(2026, 12, 25, 10, 0, 0);
        var finish = now.AddMinutes(12);
        var prof = _db.SaveProfile(new ProfileSaveInput(null, "AutoRun", "xem", "subaccount", "autorun@sub"));
        var dispatcher = CreateDispatcher();

        // TouchCooldownOnly updates cooldown without incrementing attempts.
        var touchRes = await CallRpcAsync(dispatcher, "mkt.claimAutoAttempt", new
        {
            profileId = prof.Id,
            loai = (int)LoaiChuongTrinh.ChuongTrinhShop,
            touchCooldownOnly = true,
            nowLocal = now,
        });
        Assert.False(touchRes.GetProperty("claimed").GetBoolean());
        Assert.Equal(0, touchRes.GetProperty("attemptsToday").GetInt32());
        Assert.True(touchRes.GetProperty("cooldownUpdated").GetBoolean());
        Assert.Equal(now, _db.GetMarketingConfig(prof.Id).LanThuTuDong);

        // Normal claim respects 30m cooldown.
        var tooSoon = await CallRpcAsync(dispatcher, "mkt.claimAutoAttempt", new
        {
            profileId = prof.Id,
            loai = (int)LoaiChuongTrinh.ChuongTrinhShop,
            touchCooldownOnly = false,
            nowLocal = now.AddMinutes(10),
        });
        Assert.False(tooSoon.GetProperty("claimed").GetBoolean());

        var afterGap = await CallRpcAsync(dispatcher, "mkt.claimAutoAttempt", new
        {
            profileId = prof.Id,
            loai = (int)LoaiChuongTrinh.ChuongTrinhShop,
            touchCooldownOnly = false,
            nowLocal = now.AddMinutes(31),
        });
        Assert.True(afterGap.GetProperty("claimed").GetBoolean());
        Assert.Equal(1, afterGap.GetProperty("attemptsToday").GetInt32());

        // FinalizeProgramRun with IsAutoRun = true advances LanThuTuDong to completion timestamp.
        var finalize = await CallRpcAsync(dispatcher, "mkt.finalizeProgramRun", new
        {
            profileId = prof.Id,
            loai = (int)LoaiChuongTrinh.ChuongTrinhShop,
            isAutoRun = true,
            nowLocal = finish.AddMinutes(35),
            shops = Array.Empty<object>(),
        });
        Assert.True(finalize.GetProperty("ok").GetBoolean());
        Assert.Equal(finish.AddMinutes(35), _db.GetMarketingConfig(prof.Id).LanThuTuDong);
    }

    [Fact]
    public void CheckDueSchedules_RequiresBothAutoScheduleEnabledAndTickedProfile()
    {
        var now = new DateTime(2026, 12, 25, 11, 30, 0);
        var p1 = _db.SaveProfile(new ProfileSaveInput(null, "Tick1", "xem", "subaccount", "tick1@sub"));
        var p2 = _db.SaveProfile(new ProfileSaveInput(null, "Tick2", "xem", "subaccount", "tick2@sub"));
        _db.UpsertShopsFromPicker(p1.Id, [new PickerShopInput("s1", "Shop 1", "shop_1")], complete: true);
        _db.UpsertShopsFromPicker(p2.Id, [new PickerShopInput("s2", "Shop 2", "shop_2")], complete: true);

        _db.SaveMarketingConfig(KmConfig.MacDinh(p1.Id) with { TuDong = true, GioBatDau = "10:00" });
        _db.SaveMarketingConfig(KmConfig.MacDinh(p2.Id) with { TuDong = true, GioBatDau = "10:00" });

        var mgr = new MarketingSidecarManager(_db, new HubSyncClient(), () => now);

        // (a) Default settings: AutoScheduleEnabled=false and AutoScheduleProfileIds=[] -> 0 items.
        var defaultSettings = _db.GetMarketingSettings();
        Assert.False(defaultSettings.AutoScheduleEnabled);
        Assert.Empty(defaultSettings.AutoScheduleProfileIds!);
        var resDefault = mgr.CheckDueSchedules(new MktCheckDueSchedulesRequest(NowLocal: now, IncludePlan: false));
        Assert.False(resDefault.AutoScheduleEnabled);
        Assert.Empty(resDefault.Items);

        // (b) AutoScheduleEnabled=true + empty allowlist -> 0 items.
        _db.SaveMarketingSettings(new MktGlobalSettingsDto(AutoScheduleEnabled: true, AutoScheduleProfileIds: []));
        var resEmpty = mgr.CheckDueSchedules(new MktCheckDueSchedulesRequest(NowLocal: now, IncludePlan: false));
        Assert.True(resEmpty.AutoScheduleEnabled);
        Assert.Empty(resEmpty.Items);

        // (c) AutoScheduleEnabled=true + [p1.Id] (with normalization) -> only p1 returned, p2 skipped.
        var saved = _db.SaveMarketingSettings(new MktGlobalSettingsDto(
            ParallelCount: 2,
            AutoScheduleEnabled: true,
            AutoScheduleProfileIds: [p1.Id, p1.Id, 0, -5]));
        Assert.Equal([p1.Id], saved.AutoScheduleProfileIds);
        var resP1 = mgr.CheckDueSchedules(new MktCheckDueSchedulesRequest(NowLocal: now, IncludePlan: false));
        Assert.Single(resP1.Items);
        Assert.Equal(p1.Id, resP1.Items[0].ProfileId);

        // (d) Saving with AutoScheduleProfileIds=null preserves existing list; [] clears it.
        var preserved = _db.SaveMarketingSettings(new MktGlobalSettingsDto(
            ParallelCount: 3,
            AutoScheduleEnabled: true,
            AutoScheduleProfileIds: null));
        Assert.Equal([p1.Id], preserved.AutoScheduleProfileIds);

        var cleared = _db.SaveMarketingSettings(new MktGlobalSettingsDto(
            ParallelCount: 3,
            AutoScheduleEnabled: true,
            AutoScheduleProfileIds: []));
        Assert.Empty(cleared.AutoScheduleProfileIds!);
    }

    [Fact]
    public async Task SyncHubProfiles_DoesNotAutoEnableSchedulesForForeignOrNewProfiles()
    {
        var dispatcher = CreateDispatcher();
        _db.SaveHubConfig(new HubConfigSaveInput("https://hub.example.test", "tok", false, "MACHINE-A", false));

        var existing = _db.SaveProfile(new ProfileSaveInput(null, "Existing Foreign", "orders", "subaccount", "existing@sub"));
        _db.SaveMarketingConfig(KmConfig.MacDinh(existing.Id) with
        {
            TuDong = false,
            ComboBat = false,
            FlashBat = false,
            PhanTram = 5,
            CfgUpdatedAt = KmMocThoiGian.VeMay(_nowUtc.AddMinutes(-10)),
        });

        var remoteLastRun = _nowUtc.AddHours(-3);
        _handler.OnSend = req =>
        {
            if (req.Method == HttpMethod.Get && req.RequestUri?.AbsolutePath == HubRoutes.KmProfiles)
            {
                var remote = new[]
                {
                    new KmProfileItemDto
                    {
                        Login = "new_other_pc@sub",
                        OwnerMachine = "MACHINE-B",
                        TuDong = true,
                        ComboBat = true,
                        FlashBat = true,
                        PhanTram = 13,
                        LanChayCuoi = remoteLastRun,
                        CfgUpdatedAt = _nowUtc.AddMinutes(5),
                    },
                    new KmProfileItemDto
                    {
                        Login = "new_empty_owner@sub",
                        OwnerMachine = "",
                        TuDong = true,
                        ComboBat = true,
                        FlashBat = true,
                        PhanTram = 11,
                        LanChayCuoi = remoteLastRun,
                        CfgUpdatedAt = _nowUtc.AddMinutes(5),
                    },
                    new KmProfileItemDto
                    {
                        Login = "existing@sub",
                        OwnerMachine = "MACHINE-B",
                        TuDong = true,
                        ComboBat = true,
                        FlashBat = true,
                        PhanTram = 17,
                        CfgUpdatedAt = _nowUtc.AddMinutes(5),
                    },
                };
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(JsonSerializer.Serialize(remote, SidecarJson.HubJsonOptions), Encoding.UTF8, "application/json"),
                };
            }

            if (req.Method == HttpMethod.Post && req.RequestUri?.AbsolutePath == HubRoutes.KmProfiles)
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"hoSoDaGop":[]}""", Encoding.UTF8, "application/json"),
                };
            }

            return new HttpResponseMessage(HttpStatusCode.NotFound);
        };

        var syncRes = await CallRpcAsync(dispatcher, "mkt.syncHubProfiles");
        Assert.True(syncRes.GetProperty("ok").GetBoolean());

        var otherProf = Assert.Single(_db.ListProfiles(), p => p.SubaccountUser == "new_other_pc@sub");
        var otherCfg = _db.GetMarketingConfig(otherProf.Id);
        Assert.False(otherCfg.TuDong);
        Assert.False(otherCfg.ComboBat);
        Assert.False(otherCfg.FlashBat);
        Assert.Equal(13, otherCfg.PhanTram);
        Assert.Equal(KmMocThoiGian.VeMay(remoteLastRun), otherCfg.LanChayCuoi);

        var emptyOwnerProf = Assert.Single(_db.ListProfiles(), p => p.SubaccountUser == "new_empty_owner@sub");
        var emptyOwnerCfg = _db.GetMarketingConfig(emptyOwnerProf.Id);
        Assert.False(emptyOwnerCfg.TuDong);
        Assert.False(emptyOwnerCfg.ComboBat);
        Assert.False(emptyOwnerCfg.FlashBat);
        Assert.Equal(11, emptyOwnerCfg.PhanTram);
        Assert.Equal(KmMocThoiGian.VeMay(remoteLastRun), emptyOwnerCfg.LanChayCuoi);

        var existingCfg = _db.GetMarketingConfig(existing.Id);
        Assert.False(existingCfg.TuDong);
        Assert.False(existingCfg.ComboBat);
        Assert.False(existingCfg.FlashBat);
        Assert.Equal(17, existingCfg.PhanTram);
    }
}
