using System.Globalization;
using System.Text.Json;
using Shopee.Sidecar.Data;
using Shopee.Sidecar.Hub;

namespace Shopee.Sidecar.Marketing;

/// <summary>
/// Orchestrates Stage 4 Marketing workflows (KM của Shop · Combo Khuyến Mãi · Flash Sale):
/// config persistence, plan building, per-shop result/progress recording, finalization milestones,
/// due-schedule inspection/claiming, and two-way Hub sync via <c>/orders/km</c>.
/// </summary>
public sealed class MarketingSidecarManager : IDisposable
{
    private static readonly LoaiChuongTrinh[] SchedulePriorityOrder =
    [
        LoaiChuongTrinh.FlashSale,
        LoaiChuongTrinh.ChuongTrinhShop,
        LoaiChuongTrinh.Combo,
    ];

    private readonly SidecarDb _db;
    private readonly HubSyncClient _hubClient;
    private readonly Func<DateTime> _nowLocal;
    private readonly Func<DateTimeOffset> _nowUtc;
    private readonly SemaphoreSlim _hubSyncGate = new(1, 1);
    private int _disposed;

    public MarketingSidecarManager(
        SidecarDb db,
        HubSyncClient hubClient,
        Func<DateTime>? nowLocal = null,
        Func<DateTimeOffset>? nowUtc = null)
    {
        _db = db ?? throw new ArgumentNullException(nameof(db));
        _hubClient = hubClient ?? throw new ArgumentNullException(nameof(hubClient));
        _nowLocal = nowLocal ?? (() => DateTime.Now);
        _nowUtc = nowUtc ?? (() => DateTimeOffset.UtcNow);
    }

    public MktGlobalSettingsDto GetSettings() => _db.GetMarketingSettings();

    public MktGlobalSettingsDto SaveSettings(MktGlobalSettingsDto input) => _db.SaveMarketingSettings(input);

    public List<MktProfileSummaryDto> ListProfiles() => _db.ListMarketingProfiles();

    public MktImportProfilesResultDto ImportProfiles() => _db.ImportMarketingProfiles();

    public KmConfig GetConfig(long profileId) => _db.GetMarketingConfig(profileId);

    public MktSaveConfigResponseDto SaveConfig(MktSaveConfigRequest req)
    {
        ArgumentNullException.ThrowIfNull(req);
        if (req.ProfileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        var existing = _db.GetMarketingConfig(req.ProfileId);
        var nowLocal = req.NowLocal ?? _nowLocal();

        var candidate = existing with
        {
            TuDong = req.TuDong ?? existing.TuDong,
            SoNgay = req.SoNgay ?? existing.SoNgay,
            PhanTram = req.PhanTram ?? existing.PhanTram,
            GioBatDau = req.GioBatDau is not null ? req.GioBatDau.Trim() : existing.GioBatDau,
            GioKetThuc = req.GioKetThuc is not null ? req.GioKetThuc.Trim() : existing.GioKetThuc,
            ComboBat = req.ComboBat ?? existing.ComboBat,
            ComboGioBatDau = req.ComboGioBatDau is not null ? req.ComboGioBatDau.Trim() : existing.ComboGioBatDau,
            ComboGioKetThuc = req.ComboGioKetThuc is not null ? req.ComboGioKetThuc.Trim() : existing.ComboGioKetThuc,
            ComboLoai = req.ComboLoai ?? existing.ComboLoai,
            ComboMuaSl = req.ComboMuaSl ?? existing.ComboMuaSl,
            ComboGiam = req.ComboGiam ?? existing.ComboGiam,
            ComboGioiHan = req.ComboGioiHan ?? existing.ComboGioiHan,
            FlashBat = req.FlashBat ?? existing.FlashBat,
            FlashPhanTramGiam = req.FlashPhanTramGiam ?? existing.FlashPhanTramGiam,
            FlashSoLuongThamGia = req.FlashSoLuongThamGia ?? existing.FlashSoLuongThamGia,
            FlashCheDo = req.FlashCheDo ?? existing.FlashCheDo,
            ChonKm = req.ChonKm ?? existing.ChonKm,
            ChonCombo = req.ChonCombo ?? existing.ChonCombo,
            ChonFlash = req.ChonFlash ?? existing.ChonFlash,
        };

        var err = KmFormRules.KiemTraForm(
                      "KM", candidate.GioBatDau, candidate.PhanTram, candidate.TuDong, candidate.SoNgay)
                  ?? KmFormRules.KiemTraFormCombo(
                      "Combo", candidate.ComboGioBatDau, candidate.ComboLoai,
                      candidate.ComboMuaSl, candidate.ComboGiam, candidate.ComboGioiHan)
                  ?? KmFormRules.KiemTraFormFlash(
                      candidate.FlashPhanTramGiam, candidate.FlashSoLuongThamGia, candidate.FlashCheDo);
        if (err is not null)
        {
            throw new SidecarValidationException(err);
        }

        candidate = candidate with
        {
            SoNgay = KmConfig.NormalizeSoNgay(candidate.SoNgay),
            FlashCheDo = KmConfig.NormalizeFlashCheDo(candidate.FlashCheDo),
        };

        var configChanged = !KmConfig.CungCauHinh(existing, candidate);
        var bumpUpdatedAt = false;
        var toSave = candidate;
        if (configChanged)
        {
            toSave = candidate with { CfgUpdatedAt = nowLocal };
            bumpUpdatedAt = true;
        }

        _db.SaveMarketingFormConfig(toSave);
        var fresh = _db.GetMarketingConfig(req.ProfileId);
        return new MktSaveConfigResponseDto(fresh, configChanged, bumpUpdatedAt);
    }

    public MktProgramPlanDto BuildProgramPlan(MktBuildProgramPlanRequest req)
    {
        ArgumentNullException.ThrowIfNull(req);
        if (req.ProfileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        var loai = ParseLoai(req.Loai);
        var cfg = _db.GetMarketingConfig(req.ProfileId);
        var nowLocal = req.NowLocal ?? _nowLocal();
        var dayKey = nowLocal.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
        var loaiName = KmLichTuDong.TenLoai(loai);

        var uniqueShops = ResolveCandidateShops(req.ProfileId, req.Shops);

        if (loai == LoaiChuongTrinh.FlashSale)
        {
            var flashErr = KmFormRules.KiemTraFormFlash(cfg.FlashPhanTramGiam, cfg.FlashSoLuongThamGia, cfg.FlashCheDo);
            if (flashErr is not null)
            {
                return FailedPlan(req.ProfileId, loai, loaiName, dayKey, flashErr, uniqueShops.Count);
            }

            var ngayDich = KmLichTuDong.NgayDichFlash(nowLocal);
            var ngayDichStr = ngayDich.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
            _db.PruneFlashProgressBefore(ngayDichStr);
            _db.RecordFlashShopsSeen(req.ProfileId, ngayDichStr, uniqueShops.Count);
            var seenCount = _db.GetFlashShopsSeen(req.ProfileId, ngayDichStr);
            var doneSet = _db.GetDoneShopsFlash(req.ProfileId, ngayDichStr);
            var hanChot = KmLichTuDong.HanChotLuotTuDong(nowLocal, LoaiChuongTrinh.FlashSale);

            var skipped = new List<string>();
            var planShops = new List<MktPlanShopItemDto>();
            foreach (var shop in uniqueShops)
            {
                if (doneSet.Contains(shop.ShopKey))
                {
                    skipped.Add(shop.ShopKey);
                    continue;
                }

                var daChayIds = cfg.FlashCheDo == KmConfig.FlashCheDoSku
                    ? _db.GetFlashSkuProgress(req.ProfileId, shop.ShopKey)
                    : [];
                var thamSo = KmFormRules.BuildFlashThamSo(
                    ngayDich, cfg.FlashPhanTramGiam, cfg.FlashSoLuongThamGia, cfg.FlashCheDo, daChayIds);
                planShops.Add(new MktPlanShopItemDto(shop.ShopKey, shop.ShopName, shop.ShopLogin, shop.ShopId, shop.RowKey, thamSo));
            }

            var moTa = $"Flash Sale ngày {ngayDich:dd-MM-yyyy} · -{cfg.FlashPhanTramGiam}% · SL {cfg.FlashSoLuongThamGia}/SP"
                       + (cfg.FlashCheDo == KmConfig.FlashCheDoSku ? " · Theo SKU" : " · Theo doanh số");

            return new MktProgramPlanDto(
                Ok: true,
                Error: null,
                ProfileId: req.ProfileId,
                Loai: (int)loai,
                LoaiName: loaiName,
                DayKey: dayKey,
                NgayDichFlash: ngayDichStr,
                HanChotIso: hanChot?.ToString("o", CultureInfo.InvariantCulture),
                MoTa: moTa,
                TotalShops: uniqueShops.Count,
                SkippedDoneCount: skipped.Count,
                SkippedDoneShopKeys: skipped,
                FlashSoShopTungThay: seenCount,
                Shops: planShops);
        }

        if (loai == LoaiChuongTrinh.ChuongTrinhShop)
        {
            var ngayBd = req.CustomNgayBatDau?.Date ?? KmLichTuDong.NgayBatDau(nowLocal);
            var ngayKt = KmLichTuDong.NgayKetThucTuNgayBatDau(ngayBd);
            var ten = !string.IsNullOrWhiteSpace(req.CustomTenKm)
                ? req.CustomTenKm.Trim()
                : KmFormRules.SinhTenMacDinh(ngayBd, cfg.GioBatDau);

            var doneSet = _db.GetDoneShopsKmCombo(req.ProfileId, LoaiChuongTrinh.ChuongTrinhShop);
            var skipped = new List<string>();
            var remaining = new List<ResolvedShop>();
            foreach (var shop in uniqueShops)
            {
                if (doneSet.Contains(shop.ShopKey))
                {
                    skipped.Add(shop.ShopKey);
                }
                else
                {
                    remaining.Add(shop);
                }
            }

            var err = KmFormRules.KiemTraForm(ten, cfg.GioBatDau, cfg.PhanTram, cfg.TuDong, cfg.SoNgay)
                      ?? KmFormRules.KiemTraMocTuongLai(ngayBd, cfg.GioBatDau, nowLocal, remaining.Count);
            if (err is not null)
            {
                return FailedPlan(req.ProfileId, loai, loaiName, dayKey, err, uniqueShops.Count);
            }

            var sharedThamSo = KmFormRules.BuildKmThamSo(ten, ngayBd, ngayKt, cfg.GioBatDau, cfg.PhanTram);
            var planShops = remaining
                .Select(s => new MktPlanShopItemDto(s.ShopKey, s.ShopName, s.ShopLogin, s.ShopId, s.RowKey, sharedThamSo))
                .ToList();

            var moTa = $"\"{ten}\" · {ngayBd:dd-MM-yyyy} {cfg.GioBatDau} → {ngayKt:dd-MM-yyyy} {cfg.GioBatDau} · giảm {cfg.PhanTram}%";
            return new MktProgramPlanDto(
                Ok: true,
                Error: null,
                ProfileId: req.ProfileId,
                Loai: (int)loai,
                LoaiName: loaiName,
                DayKey: dayKey,
                NgayDichFlash: null,
                HanChotIso: null,
                MoTa: moTa,
                TotalShops: uniqueShops.Count,
                SkippedDoneCount: skipped.Count,
                SkippedDoneShopKeys: skipped,
                FlashSoShopTungThay: 0,
                Shops: planShops);
        }

        // Combo Khuyến Mãi
        {
            if (cfg.SoNgay < 1)
            {
                return FailedPlan(req.ProfileId, loai, loaiName, dayKey, "Số ngày chạy phải >= 1.", uniqueShops.Count);
            }

            var ngayBd = req.CustomNgayBatDau?.Date ?? KmLichTuDong.NgayBatDau(nowLocal);
            var ngayKt = KmLichTuDong.NgayKetThucTuNgayBatDau(ngayBd);
            var ten = !string.IsNullOrWhiteSpace(req.CustomTenCombo)
                ? req.CustomTenCombo.Trim()
                : KmFormRules.SinhTenComboMacDinh(ngayBd);

            var doneSet = _db.GetDoneShopsKmCombo(req.ProfileId, LoaiChuongTrinh.Combo);
            var skipped = new List<string>();
            var remaining = new List<ResolvedShop>();
            foreach (var shop in uniqueShops)
            {
                if (doneSet.Contains(shop.ShopKey))
                {
                    skipped.Add(shop.ShopKey);
                }
                else
                {
                    remaining.Add(shop);
                }
            }

            var err = KmFormRules.KiemTraFormCombo(
                          ten, cfg.ComboGioBatDau, cfg.ComboLoai, cfg.ComboMuaSl, cfg.ComboGiam, cfg.ComboGioiHan)
                      ?? KmFormRules.KiemTraMocTuongLai(
                          ngayBd, cfg.ComboGioBatDau, nowLocal,
                          KmLichTuDong.SoShopSeChay(remaining.Count, LoaiChuongTrinh.Combo));
            if (err is not null)
            {
                return FailedPlan(req.ProfileId, loai, loaiName, dayKey, err, uniqueShops.Count);
            }

            var sharedThamSo = KmFormRules.BuildComboThamSo(
                ten, ngayBd, ngayKt, cfg.ComboGioBatDau,
                cfg.ComboLoai, cfg.ComboMuaSl, cfg.ComboGiam, cfg.ComboGioiHan);
            var planShops = remaining
                .Select(s => new MktPlanShopItemDto(s.ShopKey, s.ShopName, s.ShopLogin, s.ShopId, s.RowKey, sharedThamSo))
                .ToList();

            var moTaUuDai = cfg.ComboLoai == 2
                ? $"mua {cfg.ComboMuaSl} giảm {cfg.ComboGiam}%"
                : $"mua {cfg.ComboMuaSl} giảm {cfg.ComboGiam}đ";
            var moTa = $"\"{ten}\" · {ngayBd:dd-MM-yyyy} {cfg.ComboGioBatDau} → {ngayKt:dd-MM-yyyy} {cfg.ComboGioBatDau} · {moTaUuDai} · giới hạn {cfg.ComboGioiHan}";
            return new MktProgramPlanDto(
                Ok: true,
                Error: null,
                ProfileId: req.ProfileId,
                Loai: (int)loai,
                LoaiName: loaiName,
                DayKey: dayKey,
                NgayDichFlash: null,
                HanChotIso: null,
                MoTa: moTa,
                TotalShops: uniqueShops.Count,
                SkippedDoneCount: skipped.Count,
                SkippedDoneShopKeys: skipped,
                FlashSoShopTungThay: 0,
                Shops: planShops);
        }
    }

    public MktRecordShopResultResponseDto RecordShopResult(MktRecordShopResultRequest req)
    {
        ArgumentNullException.ThrowIfNull(req);
        if (req.ProfileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        var loai = ParseLoai(req.Loai);
        var shopKey = (req.ShopKey ?? string.Empty).Trim();
        if (shopKey.Length == 0)
        {
            throw new SidecarValidationException("shopKey is required.");
        }

        var nowLocal = _nowLocal();
        var dayKey = NormalizeDayKey(req.DayKey, nowLocal);
        var isError = req.Captcha || !string.IsNullOrWhiteSpace(req.Loi);
        var status = !string.IsNullOrWhiteSpace(req.Status)
            ? req.Status.Trim()
            : req.Captcha
                ? "captcha"
                : !string.IsNullOrWhiteSpace(req.Loi)
                    ? "error"
                    : req.DaTao
                        ? "ok"
                        : !string.IsNullOrWhiteSpace(req.BoQua)
                            ? "skipped"
                            : "idle";

        _db.UpsertMarketingShopResult(
            profileId: req.ProfileId,
            dayKey: dayKey,
            shopKey: shopKey,
            loai: loai,
            shopName: (req.ShopName ?? string.Empty).Trim(),
            shopLogin: (req.ShopLogin ?? string.Empty).Trim(),
            status: status,
            soSanPham: req.SoSanPham,
            soKhungDaTao: req.SoKhungDaTao,
            soTaiChe: req.SoTaiChe,
            daTao: req.DaTao,
            boQua: req.BoQua,
            ngayMaiKhongDo: req.NgayMaiKhongDo,
            loi: req.Loi,
            canhBao: req.CanhBao);

        var markedDone = false;
        if (!isError)
        {
            if (loai == LoaiChuongTrinh.FlashSale)
            {
                if (req.DaTao || (!string.IsNullOrWhiteSpace(req.BoQua) && !req.NgayMaiKhongDo))
                {
                    var ngayDich = !string.IsNullOrWhiteSpace(req.NgayDich)
                        ? req.NgayDich.Trim()
                        : KmLichTuDong.NgayDichFlash(nowLocal).ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
                    _db.AddDoneShopsFlash(req.ProfileId, ngayDich, [shopKey]);
                    markedDone = true;
                }
            }
            else
            {
                if (req.DaTao || !string.IsNullOrWhiteSpace(req.BoQua))
                {
                    _db.AddDoneShopsKmCombo(req.ProfileId, loai, [shopKey]);
                    markedDone = true;
                }
            }
        }

        return new MktRecordShopResultResponseDto(true, dayKey, shopKey, (int)loai, status, markedDone);
    }

    public MktUpdateFlashSkuProgressResponseDto UpdateFlashSkuProgress(MktUpdateFlashSkuProgressRequest req)
    {
        ArgumentNullException.ThrowIfNull(req);
        if (req.ProfileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        var shopKey = (req.ShopKey ?? string.Empty).Trim();
        if (shopKey.Length == 0)
        {
            throw new SidecarValidationException("shopKey is required.");
        }

        var updated = _db.UpdateFlashSkuProgress(req.ProfileId, shopKey, req.ItemIdsDaChay, req.SkuDaResetChuKy);
        return new MktUpdateFlashSkuProgressResponseDto(true, req.ProfileId, shopKey, updated);
    }

    public MktFinalizeProgramRunResponseDto FinalizeProgramRun(MktFinalizeProgramRunRequest req)
    {
        ArgumentNullException.ThrowIfNull(req);
        if (req.ProfileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        var loai = ParseLoai(req.Loai);
        var nowLocal = req.NowLocal ?? _nowLocal();
        var shops = req.Shops ?? [];
        var kq = new KetQuaKm(
            Shops: shops,
            Captcha: req.Captcha,
            Loi: string.IsNullOrWhiteSpace(req.Loi) ? null : req.Loi,
            HetKhung: req.HetKhung,
            SoShopChuaChay: req.SoShopChuaChay,
            TranThuDaCham: req.TranThuDaCham,
            MocBatDauDaTroiQua: req.MocBatDauDaTroiQua,
            NgayMaiKhongDo: req.NgayMaiKhongDo,
            HanChotDaCham: req.HanChotDaCham,
            NhuongChoCheckDon: req.NhuongChoCheckDon);

        if (loai == LoaiChuongTrinh.FlashSale)
        {
            var ngayDichStr = !string.IsNullOrWhiteSpace(req.NgayDich)
                ? req.NgayDich.Trim()
                : KmLichTuDong.NgayDichFlash(nowLocal).ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);

            if (req.SoShopTungThay is > 0)
            {
                _db.RecordFlashShopsSeen(req.ProfileId, ngayDichStr, req.SoShopTungThay.Value);
            }

            var doneFromRun = shops
                .Where(s => !s.Captcha && string.IsNullOrWhiteSpace(s.Loi) && (s.DaTao || (!string.IsNullOrWhiteSpace(s.BoQua) && !s.NgayMaiKhongDo)))
                .Select(s => s.ShopKey);
            _db.AddDoneShopsFlash(req.ProfileId, ngayDichStr, doneFromRun);

            foreach (var s in shops)
            {
                if (string.IsNullOrWhiteSpace(s.ShopKey))
                {
                    continue;
                }

                if (s.SkuDaResetChuKy || s.ItemIdsDaChay is { Count: > 0 })
                {
                    _db.UpdateFlashSkuProgress(req.ProfileId, s.ShopKey, s.ItemIdsDaChay, s.SkuDaResetChuKy);
                }
            }

            var done = _db.GetDoneShopsFlash(req.ProfileId, ngayDichStr);
            var seen = _db.GetFlashShopsSeen(req.ProfileId, ngayDichStr);
            var allDone = string.IsNullOrWhiteSpace(kq.Loi)
                          && !kq.Captcha
                          && kq.SoShopChuaChay == 0
                          && shops.All(s => !s.Captcha && string.IsNullOrWhiteSpace(s.Loi) && (s.DaTao || (!string.IsNullOrWhiteSpace(s.BoQua) && !s.NgayMaiKhongDo)))
                          && seen > 0
                          && done.Count >= seen;

            DateTime? milestone = null;
            if (allDone)
            {
                milestone = _db.AdvanceMarketingMilestone(req.ProfileId, loai, nowLocal);
            }

            if (req.IsAutoRun)
            {
                _db.CapNhatMocThuTuDong(req.ProfileId, loai, nowLocal);
            }

            return new MktFinalizeProgramRunResponseDto(
                Ok: true,
                MilestoneRecorded: allDone,
                ProgressCleared: false,
                DoneCount: done.Count,
                SeenCount: seen,
                NgayDich: ngayDichStr,
                LanChayCuoi: milestone);
        }

        // KM / Combo
        var doneKmCombo = shops
            .Where(s => !s.Captcha && string.IsNullOrWhiteSpace(s.Loi) && (s.DaTao || !string.IsNullOrWhiteSpace(s.BoQua)))
            .Select(s => s.ShopKey);
        _db.AddDoneShopsKmCombo(req.ProfileId, loai, doneKmCombo);

        var shouldRecord = KmLichTuDong.NenGhiMoc(kq);
        DateTime? recordedMilestone = null;
        if (shouldRecord)
        {
            recordedMilestone = _db.AdvanceMarketingMilestone(req.ProfileId, loai, nowLocal);
            _db.ClearProgressKmCombo(req.ProfileId, loai);
        }

        if (req.IsAutoRun)
        {
            _db.CapNhatMocThuTuDong(req.ProfileId, loai, nowLocal);
        }

        var remainingDone = _db.GetDoneShopsKmCombo(req.ProfileId, loai);
        return new MktFinalizeProgramRunResponseDto(
            Ok: true,
            MilestoneRecorded: shouldRecord,
            ProgressCleared: shouldRecord,
            DoneCount: remainingDone.Count,
            SeenCount: 0,
            NgayDich: null,
            LanChayCuoi: recordedMilestone);
    }

    public MktShopResultsByDayResponseDto ListShopResultsByDay(long profileId, string? dayKey)
    {
        if (profileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        var effectiveDay = NormalizeDayKey(dayKey, _nowLocal());
        var shops = _db.ListShops(profileId);
        var results = _db.GetMarketingShopResultsByDayRaw(profileId, effectiveDay);

        var order = new List<string>();
        var byKey = new Dictionary<string, (string ShopKey, string ShopName, string ShopLogin, long? ShopId, MktProgramCellDto? Km, MktProgramCellDto? Combo, MktProgramCellDto? Flash)>(
            StringComparer.OrdinalIgnoreCase);

        foreach (var shop in shops)
        {
            var key = ResolveShopKey(shop.ShopLogin, shop.ShopName, shop.RowKey);
            if (key.Length == 0 || byKey.ContainsKey(key))
            {
                continue;
            }

            var displayName = !string.IsNullOrWhiteSpace(shop.ShopName) ? shop.ShopName! : key;
            var login = !string.IsNullOrWhiteSpace(shop.ShopLogin) ? shop.ShopLogin! : key;
            order.Add(key);
            byKey[key] = (key, displayName, login, shop.ShopId, null, null, null);
        }

        foreach (var r in results)
        {
            if (!byKey.TryGetValue(r.ShopKey, out var row))
            {
                var displayName = !string.IsNullOrWhiteSpace(r.ShopName) ? r.ShopName : r.ShopKey;
                var login = !string.IsNullOrWhiteSpace(r.ShopLogin) ? r.ShopLogin : r.ShopKey;
                order.Add(r.ShopKey);
                row = (r.ShopKey, displayName, login, null, null, null, null);
            }

            row = r.Loai switch
            {
                LoaiChuongTrinh.ChuongTrinhShop => row with { Km = r.Cell },
                LoaiChuongTrinh.Combo => row with { Combo = r.Cell },
                LoaiChuongTrinh.FlashSale => row with { Flash = r.Cell },
                _ => row,
            };
            byKey[r.ShopKey] = row;
        }

        var rows = order
            .Select(k => byKey[k])
            .Select(x => new MktShopDayRowDto(x.ShopKey, x.ShopName, x.ShopLogin, x.ShopId, x.Km, x.Combo, x.Flash))
            .ToList();

        return new MktShopResultsByDayResponseDto(profileId, effectiveDay, rows);
    }

    public MktResetProgressResponseDto ResetProgress(MktResetProgressRequest req)
    {
        ArgumentNullException.ThrowIfNull(req);
        if (req.ProfileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        LoaiChuongTrinh? loai = req.Loai is null ? null : ParseLoai(req.Loai.Value);
        var deleted = _db.ClearMarketingProgress(req.ProfileId, loai, req.NgayDich, req.ResetFlashSku, req.ShopKey);
        return new MktResetProgressResponseDto(true, deleted);
    }

    public MktCheckDueSchedulesResponseDto CheckDueSchedules(MktCheckDueSchedulesRequest req)
    {
        ArgumentNullException.ThrowIfNull(req);
        var nowLocal = req.NowLocal ?? _nowLocal();
        var todayKey = nowLocal.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
        var settings = _db.GetMarketingSettings();
        var machineCode = (_db.GetHubConfigRecord().MachineCode ?? string.Empty).Trim();

        if (!settings.AutoScheduleEnabled)
        {
            return new MktCheckDueSchedulesResponseDto(false, machineCode, nowLocal.ToString("o", CultureInfo.InvariantCulture), []);
        }

        var allowedIds = req.IncludeProfileIds ?? settings.AutoScheduleProfileIds ?? [];
        var includeSet = new HashSet<long>(allowedIds.Where(id => id > 0));
        if (includeSet.Count == 0)
        {
            return new MktCheckDueSchedulesResponseDto(
                true,
                machineCode,
                nowLocal.ToString("o", CultureInfo.InvariantCulture),
                []);
        }

        var minFlashDate = KmLichTuDong.NgayDichFlash(nowLocal).ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
        _db.PruneFlashProgressBefore(minFlashDate);

        var profiles = _db.ListMarketingProfiles();
        var includePlan = req.IncludePlan ?? true;
        var claimAttempt = req.ClaimAttempt == true;
        var maxItems = req.MaxItems is > 0 ? req.MaxItems.Value : int.MaxValue;
        HashSet<long>? excludeSet = req.ExcludeProfileIds is { Count: > 0 }
            ? new HashSet<long>(req.ExcludeProfileIds)
            : null;

        var candidates = new List<(MktProfileSummaryDto Profile, LoaiChuongTrinh Loai, int Priority, int AttemptsToday, int DailyCap, DateTime MocThu)>();

        for (var pIdx = 0; pIdx < SchedulePriorityOrder.Length; pIdx++)
        {
            var loai = SchedulePriorityOrder[pIdx];
            var dailyCap = KmLichTuDong.TranLuotThuMoiNgay(loai);

            foreach (var profile in profiles)
            {
                if (!includeSet.Contains(profile.ProfileId))
                {
                    continue;
                }

                if (excludeSet is not null && excludeSet.Contains(profile.ProfileId))
                {
                    continue;
                }

                var cfg = profile.Config;
                if (!KmLichTuDong.DenGioChay(cfg, nowLocal, loai))
                {
                    continue;
                }

                var attemptsToday = GetAttemptsToday(cfg, loai, todayKey);
                if (attemptsToday >= dailyCap)
                {
                    continue;
                }

                var mocThu = KmLichTuDong.MocThuCua(cfg, loai) ?? DateTime.MinValue;
                candidates.Add((profile, loai, pIdx, attemptsToday, dailyCap, mocThu));
            }
        }

        var ordered = candidates
            .OrderBy(c => c.Priority)
            .ThenBy(c => c.AttemptsToday)
            .ThenBy(c => c.MocThu)
            .ThenBy(c => c.Profile.ProfileId)
            .ToList();

        var selectedProfiles = new HashSet<long>();
        var items = new List<MktDueScheduleItemDto>();
        foreach (var c in ordered)
        {
            if (items.Count >= maxItems)
            {
                break;
            }

            if (req.OnePerProfile && selectedProfiles.Contains(c.Profile.ProfileId))
            {
                continue;
            }

            MktProgramPlanDto? plan = null;
            if (includePlan || claimAttempt || req.OnePerProfile)
            {
                plan = BuildProgramPlan(new MktBuildProgramPlanRequest(c.Profile.ProfileId, (int)c.Loai, NowLocal: nowLocal));
            }

            if (plan is { Ok: false } && (claimAttempt || req.OnePerProfile))
            {
                _db.CapNhatMocThuTuDong(c.Profile.ProfileId, c.Loai, nowLocal);
                continue;
            }

            var claimed = false;
            var attempts = c.AttemptsToday;
            if (claimAttempt && plan is { Ok: true })
            {
                var (didClaim, newAttempts) = _db.TryClaimAutoAttempt(c.Profile.ProfileId, c.Loai, nowLocal, c.DailyCap);
                claimed = didClaim;
                attempts = newAttempts;
                if (!didClaim)
                {
                    continue;
                }
            }

            if (req.OnePerProfile)
            {
                selectedProfiles.Add(c.Profile.ProfileId);
            }

            var hanChot = KmLichTuDong.HanChotLuotTuDong(nowLocal, c.Loai)?.ToString("o", CultureInfo.InvariantCulture);
            var moTa = plan?.MoTa ?? KmLichTuDong.TenLoai(c.Loai);

            items.Add(new MktDueScheduleItemDto(
                ProfileId: c.Profile.ProfileId,
                ProfileName: c.Profile.Name,
                SubaccountUser: c.Profile.SubaccountUser,
                Loai: (int)c.Loai,
                LoaiName: KmLichTuDong.TenLoai(c.Loai),
                AttemptsToday: attempts,
                DailyCap: c.DailyCap,
                Claimed: claimed,
                HanChotIso: hanChot,
                MoTa: moTa,
                Plan: includePlan ? plan : null));
        }

        return new MktCheckDueSchedulesResponseDto(true, machineCode, nowLocal.ToString("o", CultureInfo.InvariantCulture), items);
    }

    public MktClaimAutoAttemptResponseDto ClaimAutoAttempt(MktClaimAutoAttemptRequest req)
    {
        ArgumentNullException.ThrowIfNull(req);
        if (req.ProfileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        var loai = ParseLoai(req.Loai);
        var nowLocal = req.NowLocal ?? _nowLocal();
        if (req.TouchCooldownOnly)
        {
            var updated = _db.CapNhatMocThuTuDong(req.ProfileId, loai, nowLocal);
            var todayKey = nowLocal.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
            var cfg = _db.GetMarketingConfig(req.ProfileId);
            var attempts = GetAttemptsToday(cfg, loai, todayKey);
            return new MktClaimAutoAttemptResponseDto(Claimed: false, AttemptsToday: attempts, CooldownUpdated: updated);
        }

        var dailyCap = KmLichTuDong.TranLuotThuMoiNgay(loai);
        var (claimed, attemptsToday) = _db.TryClaimAutoAttempt(req.ProfileId, loai, nowLocal, dailyCap);
        return new MktClaimAutoAttemptResponseDto(Claimed: claimed, AttemptsToday: attemptsToday, CooldownUpdated: claimed);
    }

    public async Task<MktSyncHubProfilesResponseDto> SyncHubProfilesAsync(CancellationToken ct = default)
    {
        await _hubSyncGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            return await SyncHubProfilesCoreAsync(ct).ConfigureAwait(false);
        }
        finally
        {
            _hubSyncGate.Release();
        }
    }

    private async Task<MktSyncHubProfilesResponseDto> SyncHubProfilesCoreAsync(CancellationToken ct)
    {
        var warnings = new List<string>();
        var hubCfg = _db.GetHubConfigRecord();
        if (string.IsNullOrWhiteSpace(hubCfg.BaseUrl))
        {
            return new MktSyncHubProfilesResponseDto(
                Ok: false,
                Skipped: true,
                Pulled: 0,
                Merged: 0,
                Pushed: 0,
                Error: "Hub Base URL is not configured.",
                Warnings: warnings,
                Created: 0);
        }

        var nowUtc = _nowUtc();
        var localMachineCode = (hubCfg.MachineCode ?? string.Empty).Trim();

        bool IsRemoteOwnedByThisMachine(KmProfileItemDto r) =>
            !string.IsNullOrWhiteSpace(localMachineCode)
            && !string.IsNullOrWhiteSpace(r.OwnerMachine)
            && string.Equals(r.OwnerMachine.Trim(), localMachineCode, StringComparison.OrdinalIgnoreCase);

        bool IsForeignOwner(KmProfileItemDto r) =>
            !string.IsNullOrWhiteSpace(r.OwnerMachine)
            && !string.Equals(r.OwnerMachine.Trim(), localMachineCode, StringComparison.OrdinalIgnoreCase);

        var profilesByLogin = new Dictionary<string, MktProfileSummaryDto>(StringComparer.OrdinalIgnoreCase);
        var profilesWithoutLoginByName = new Dictionary<string, MktProfileSummaryDto>(StringComparer.OrdinalIgnoreCase);
        foreach (var p in _db.ListMarketingProfiles())
        {
            var login = HubAccountIdentity.ResolveHubLoginKey(p.LoginType, p.SubaccountUser, p.Name);
            if (!string.IsNullOrEmpty(login))
            {
                if (!profilesByLogin.ContainsKey(login))
                {
                    profilesByLogin[login] = p;
                }
            }
            else if (string.Equals(p.LoginType, "subaccount", StringComparison.OrdinalIgnoreCase)
                     && !string.IsNullOrWhiteSpace(p.Name))
            {
                var name = p.Name.Trim();
                if (!profilesWithoutLoginByName.ContainsKey(name))
                {
                    profilesWithoutLoginByName[name] = p;
                }
            }
        }

        var pulled = 0;
        var created = 0;
        var merged = 0;
        var pushed = 0;
        var createdProfileIds = new HashSet<long>();

        try
        {
            var remoteProfiles = await _hubClient.GetKmProfilesAsync(hubCfg.BaseUrl, hubCfg.ApiToken, hubCfg.MachineCode, ct)
                .ConfigureAwait(false);
            pulled = remoteProfiles.Count;

            foreach (var remote in remoteProfiles)
            {
                var login = remote.Login?.Trim();
                if (string.IsNullOrEmpty(login))
                {
                    continue;
                }

                if (!profilesByLogin.TryGetValue(login, out var profile))
                {
                    if (profilesWithoutLoginByName.TryGetValue(login, out var unnamedMatch))
                    {
                        var updatedDto = _db.SaveProfile(new ProfileSaveInput(
                            Id: unnamedMatch.ProfileId,
                            Name: unnamedMatch.Name,
                            Lane: null,
                            LoginType: unnamedMatch.LoginType,
                            SubaccountUser: login,
                            ProxyUrl: unnamedMatch.ProxyUrl,
                            Notes: unnamedMatch.Notes));
                        profilesWithoutLoginByName.Remove(login);
                        profile = unnamedMatch with
                        {
                            SubaccountUser = updatedDto.SubaccountUser,
                            UpdatedAt = updatedDto.UpdatedAt,
                        };
                        profilesByLogin[login] = profile;
                    }
                    else
                    {
                        var inferredLoginType = HubAccountIdentity.InferLoginTypeFromHub(login);
                        var subUser = HubAccountIdentity.ResolveSubaccountUserForNewHubProfile(inferredLoginType, login);
                        var (createdDto, wasCreated) = _db.GetOrCreateSubaccountProfile(new ProfileSaveInput(
                            Id: null,
                            Name: login,
                            Lane: "xem",
                            LoginType: inferredLoginType,
                            SubaccountUser: subUser,
                            ProxyUrl: null,
                            Notes: "Đồng bộ từ Hub"));
                        var copiedShops = wasCreated && subUser is not null
                            ? _db.CopyShopsFromMatchingSubaccount(createdDto.Id, login)
                            : createdDto.ShopCount;
                        KmConfig mergedNew;
                        bool didMerge;
                        lock (_db.WriteLock)
                        {
                            var freshLocal = _db.GetMarketingConfig(createdDto.Id);
                            mergedNew = KmHoSoGop.Merge(freshLocal, remote, nowUtc);
                            if (wasCreated && !IsRemoteOwnedByThisMachine(remote))
                            {
                                mergedNew = mergedNew with
                                {
                                    TuDong = false,
                                    ComboBat = false,
                                    FlashBat = false,
                                };
                            }
                            didMerge = wasCreated || !ConfigOrMilestonesEqual(freshLocal, mergedNew);
                            if (didMerge)
                            {
                                _db.SaveMarketingConfig(mergedNew);
                            }
                        }
                        if (wasCreated)
                        {
                            created++;
                            createdProfileIds.Add(createdDto.Id);
                        }
                        if (didMerge)
                        {
                            merged++;
                        }
                        profilesByLogin[login] = new MktProfileSummaryDto(
                            ProfileId: createdDto.Id,
                            Name: createdDto.Name,
                            Lane: createdDto.Lane,
                            LoginType: createdDto.LoginType,
                            SubaccountUser: createdDto.SubaccountUser,
                            ProxyUrl: createdDto.ProxyUrl,
                            Notes: createdDto.Notes,
                            PartitionKey: $"persist:profile-{createdDto.Id}-marketing",
                            ShopCount: copiedShops,
                            Config: mergedNew,
                            CreatedAt: createdDto.CreatedAt,
                            UpdatedAt: createdDto.UpdatedAt);
                        continue;
                    }
                }

                lock (_db.WriteLock)
                {
                    var local = _db.GetMarketingConfig(profile.ProfileId);
                    var afterMerge = KmHoSoGop.Merge(local, remote, nowUtc);
                    if (IsForeignOwner(remote))
                    {
                        afterMerge = afterMerge with
                        {
                            TuDong = local.TuDong,
                            ComboBat = local.ComboBat,
                            FlashBat = local.FlashBat,
                        };
                    }
                    if (!ConfigOrMilestonesEqual(local, afterMerge))
                    {
                        _db.SaveMarketingConfig(afterMerge);
                        merged++;
                    }
                }
            }

            var toPush = new List<KmProfileItemDto>();
            foreach (var (login, profile) in profilesByLogin)
            {
                if (createdProfileIds.Contains(profile.ProfileId))
                {
                    continue;
                }

                var fresh = _db.GetMarketingConfig(profile.ProfileId);
                if (fresh.CfgUpdatedAt is null)
                {
                    continue;
                }

                toPush.Add(KmProfileItemDto.FromConfig(login, fresh));
            }

            if (toPush.Count > 0)
            {
                var pushResp = await _hubClient.PushKmProfilesAsync(
                    hubCfg.BaseUrl,
                    hubCfg.ApiToken,
                    new KmProfilesPushRequest
                    {
                        MachineId = (hubCfg.MachineCode ?? string.Empty).Trim(),
                        Profiles = toPush,
                    },
                    hubCfg.MachineCode,
                    ct).ConfigureAwait(false);
                pushed = toPush.Count;

                if (pushResp.HoSoDaGop is { Count: > 0 })
                {
                    foreach (var remote in pushResp.HoSoDaGop)
                    {
                        var login = remote.Login?.Trim();
                        if (string.IsNullOrEmpty(login) || !profilesByLogin.TryGetValue(login, out var profile))
                        {
                            continue;
                        }

                        lock (_db.WriteLock)
                        {
                            var local = _db.GetMarketingConfig(profile.ProfileId);
                            var afterMerge = KmHoSoGop.Merge(local, remote, nowUtc);
                            if (IsForeignOwner(remote))
                            {
                                afterMerge = afterMerge with
                                {
                                    TuDong = local.TuDong,
                                    ComboBat = local.ComboBat,
                                    FlashBat = local.FlashBat,
                                };
                            }
                            if (!ConfigOrMilestonesEqual(local, afterMerge))
                            {
                                _db.SaveMarketingConfig(afterMerge);
                                merged++;
                            }
                        }
                    }
                }
            }

            return new MktSyncHubProfilesResponseDto(true, false, pulled, merged, pushed, null, warnings, created);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex) when (ex is HttpRequestException or TimeoutException or JsonException or InvalidOperationException)
        {
            return new MktSyncHubProfilesResponseDto(false, false, pulled, merged, pushed, ex.Message, warnings, created);
        }
    }

    // ── Helpers ───────────────────────────────────────────────────────────────

    private sealed record ResolvedShop(string ShopKey, string ShopName, string ShopLogin, long? ShopId, string RowKey);

    private List<ResolvedShop> ResolveCandidateShops(long profileId, List<MktShopInputDto>? inputShops)
    {
        var result = new List<ResolvedShop>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        if (inputShops is { Count: > 0 })
        {
            foreach (var s in inputShops)
            {
                var key = ResolveShopKey(s.ShopLogin, s.ShopName, s.RowKey);
                if (key.Length == 0 || !seen.Add(key))
                {
                    continue;
                }

                result.Add(new ResolvedShop(
                    ShopKey: key,
                    ShopName: !string.IsNullOrWhiteSpace(s.ShopName) ? s.ShopName!.Trim() : key,
                    ShopLogin: !string.IsNullOrWhiteSpace(s.ShopLogin) ? s.ShopLogin!.Trim() : key,
                    ShopId: s.ShopId,
                    RowKey: !string.IsNullOrWhiteSpace(s.RowKey) ? s.RowKey!.Trim() : key));
            }

            return result;
        }

        foreach (var s in _db.ListShops(profileId))
        {
            var key = ResolveShopKey(s.ShopLogin, s.ShopName, s.RowKey);
            if (key.Length == 0 || !seen.Add(key))
            {
                continue;
            }

            result.Add(new ResolvedShop(
                ShopKey: key,
                ShopName: !string.IsNullOrWhiteSpace(s.ShopName) ? s.ShopName! : key,
                ShopLogin: !string.IsNullOrWhiteSpace(s.ShopLogin) ? s.ShopLogin! : key,
                ShopId: s.ShopId,
                RowKey: s.RowKey));
        }

        return result;
    }

    private static string ResolveShopKey(string? shopLogin, string? shopName, string? rowKey)
    {
        if (!string.IsNullOrWhiteSpace(shopLogin))
        {
            return shopLogin.Trim();
        }

        if (!string.IsNullOrWhiteSpace(shopName))
        {
            return shopName.Trim();
        }

        return (rowKey ?? string.Empty).Trim();
    }

    private static LoaiChuongTrinh ParseLoai(int loai) => loai switch
    {
        0 => LoaiChuongTrinh.ChuongTrinhShop,
        1 => LoaiChuongTrinh.Combo,
        2 => LoaiChuongTrinh.FlashSale,
        _ => throw new SidecarValidationException($"Invalid loai '{loai}'. Allowed values: 0 (KM), 1 (Combo), 2 (Flash Sale)."),
    };

    private static string NormalizeDayKey(string? dayKey, DateTime fallbackLocal)
        => string.IsNullOrWhiteSpace(dayKey)
            ? fallbackLocal.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture)
            : dayKey.Trim();

    private static int GetAttemptsToday(KmConfig cfg, LoaiChuongTrinh loai, string todayKey)
    {
        if (!string.Equals(cfg.AutoAttemptDay, todayKey, StringComparison.Ordinal))
        {
            return 0;
        }

        return loai switch
        {
            LoaiChuongTrinh.ChuongTrinhShop => cfg.AutoAttemptsKm,
            LoaiChuongTrinh.Combo => cfg.AutoAttemptsCombo,
            LoaiChuongTrinh.FlashSale => cfg.AutoAttemptsFlash,
            _ => 0,
        };
    }

    private static MktProgramPlanDto FailedPlan(
        long profileId, LoaiChuongTrinh loai, string loaiName, string dayKey, string error, int totalShops)
        => new(
            Ok: false,
            Error: error,
            ProfileId: profileId,
            Loai: (int)loai,
            LoaiName: loaiName,
            DayKey: dayKey,
            NgayDichFlash: null,
            HanChotIso: null,
            MoTa: string.Empty,
            TotalShops: totalShops,
            SkippedDoneCount: 0,
            SkippedDoneShopKeys: [],
            FlashSoShopTungThay: 0,
            Shops: []);

    private static bool ConfigOrMilestonesEqual(KmConfig a, KmConfig b)
        => KmConfig.CungCauHinh(a, b)
           && a.CfgUpdatedAt == b.CfgUpdatedAt
           && a.LanChayCuoi == b.LanChayCuoi
           && a.LanThuTuDong == b.LanThuTuDong
           && a.ComboLanChayCuoi == b.ComboLanChayCuoi
           && a.ComboLanThuTuDong == b.ComboLanThuTuDong
           && a.FlashLanChayCuoi == b.FlashLanChayCuoi
           && a.FlashLanThuTuDong == b.FlashLanThuTuDong;

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) == 0)
        {
            _hubSyncGate.Dispose();
        }
    }
}
