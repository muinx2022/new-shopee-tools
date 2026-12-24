using Shopee.Sidecar.Marketing;

namespace Shopee.Sidecar.Hub;

/// <summary>
/// Wire DTO for one profile entry on Hub <c>GET/POST /orders/km</c>,
/// matching <c>Shopee.Core.Coordination.KmProfileItem</c>.
/// Timestamps on the wire are UTC (<see cref="DateTimeOffset"/>).
/// </summary>
public sealed class KmProfileItemDto
{
    public string Login { get; set; } = string.Empty;
    public bool TuDong { get; set; }
    public int SoNgay { get; set; } = KmConfig.MacDinhSoNgay;
    public int PhanTram { get; set; } = KmConfig.MacDinhPhanTram;
    public string GioBatDau { get; set; } = KmConfig.MacDinhGioBatDau;
    public string GioKetThuc { get; set; } = KmConfig.MacDinhGioKetThuc;
    public string OwnerMachine { get; set; } = string.Empty;
    public DateTimeOffset? CfgUpdatedAt { get; set; }

    public bool ComboBat { get; set; }
    public string ComboGioBatDau { get; set; } = KmConfig.MacDinhComboGioBatDau;
    public string ComboGioKetThuc { get; set; } = KmConfig.MacDinhComboGioKetThuc;
    public int ComboLoai { get; set; } = KmConfig.MacDinhComboLoai;
    public int ComboMuaSl { get; set; } = KmConfig.MacDinhComboMuaSl;
    public int ComboGiam { get; set; } = KmConfig.MacDinhComboGiam;
    public int ComboGioiHan { get; set; } = KmConfig.MacDinhComboGioiHan;

    public bool FlashBat { get; set; }
    public int? FlashPhanTramGiam { get; set; }
    public int? FlashSoLuongThamGia { get; set; }
    public int? FlashCheDo { get; set; }

    public DateTimeOffset? LanChayCuoi { get; set; }
    public DateTimeOffset? LanThuTuDong { get; set; }
    public DateTimeOffset? ComboLanChayCuoi { get; set; }
    public DateTimeOffset? ComboLanThuTuDong { get; set; }
    public DateTimeOffset? FlashLanChayCuoi { get; set; }
    public DateTimeOffset? FlashLanThuTuDong { get; set; }

    public static KmProfileItemDto FromConfig(string login, KmConfig cfg) => new()
    {
        Login = (login ?? string.Empty).Trim(),
        TuDong = cfg.TuDong,
        SoNgay = KmConfig.NormalizeSoNgay(cfg.SoNgay),
        PhanTram = cfg.PhanTram,
        GioBatDau = cfg.GioBatDau ?? KmConfig.MacDinhGioBatDau,
        GioKetThuc = cfg.GioKetThuc ?? KmConfig.MacDinhGioKetThuc,
        OwnerMachine = cfg.OwnerMachine ?? string.Empty,
        CfgUpdatedAt = KmMocThoiGian.LenDay(cfg.CfgUpdatedAt),
        ComboBat = cfg.ComboBat,
        ComboGioBatDau = cfg.ComboGioBatDau ?? KmConfig.MacDinhComboGioBatDau,
        ComboGioKetThuc = cfg.ComboGioKetThuc ?? KmConfig.MacDinhComboGioKetThuc,
        ComboLoai = cfg.ComboLoai,
        ComboMuaSl = cfg.ComboMuaSl,
        ComboGiam = cfg.ComboGiam,
        ComboGioiHan = cfg.ComboGioiHan,
        FlashBat = cfg.FlashBat,
        FlashPhanTramGiam = cfg.FlashPhanTramGiam,
        FlashSoLuongThamGia = cfg.FlashSoLuongThamGia,
        FlashCheDo = KmConfig.NormalizeFlashCheDo(cfg.FlashCheDo),
        LanChayCuoi = KmMocThoiGian.LenDay(cfg.LanChayCuoi),
        LanThuTuDong = KmMocThoiGian.LenDay(cfg.LanThuTuDong),
        ComboLanChayCuoi = KmMocThoiGian.LenDay(cfg.ComboLanChayCuoi),
        ComboLanThuTuDong = KmMocThoiGian.LenDay(cfg.ComboLanThuTuDong),
        FlashLanChayCuoi = KmMocThoiGian.LenDay(cfg.FlashLanChayCuoi),
        FlashLanThuTuDong = KmMocThoiGian.LenDay(cfg.FlashLanThuTuDong),
    };
}

/// <summary>Request body for <c>POST /orders/km</c>.</summary>
public sealed class KmProfilesPushRequest
{
    public string MachineId { get; set; } = string.Empty;
    public List<KmProfileItemDto> Profiles { get; set; } = [];
}

/// <summary>Response body for <c>POST /orders/km</c> matching <c>KmProfilesPushResponse</c>.</summary>
public sealed class KmProfilesResponse
{
    public List<KmProfileItemDto>? HoSoDaGop { get; set; }
}

/// <summary>
/// Converts local SQLite <see cref="DateTime"/> values to/from Hub wire UTC <see cref="DateTimeOffset"/> values.
/// </summary>
public static class KmMocThoiGian
{
    public static DateTimeOffset? LenDay(DateTime? mocMay)
    {
        if (mocMay is not { } d)
        {
            return null;
        }

        var offs = d.Kind == DateTimeKind.Utc
            ? new DateTimeOffset(d)
            : new DateTimeOffset(DateTime.SpecifyKind(d, DateTimeKind.Local));
        return offs.ToUniversalTime();
    }

    public static DateTime? VeMay(DateTimeOffset? mocDay)
        => mocDay is { } d ? d.ToLocalTime().DateTime : null;
}

/// <summary>
/// Pure cross-machine merge rule for Marketing profiles matching <c>Shopee.Core.Coordination.KmHoSoGop</c>:
/// <list type="bullet">
/// <item>Config fields + <c>OwnerMachine</c>: last-writer-wins by <c>CfgUpdatedAt</c> (<c>null</c> loses to non-null; ties keep local).</item>
/// <item>All 6 run timestamps: max non-null independently so run milestones are never rolled back.</item>
/// </list>
/// </summary>
public static class KmHoSoGop
{
    public static readonly TimeSpan BienMocTuongLai = TimeSpan.FromHours(6);

    public static bool MocQuaXaTuongLai(DateTimeOffset? moc, DateTimeOffset bayGio)
        => moc is { } m && m > bayGio + BienMocTuongLai;

    public static KmConfig Merge(KmConfig local, KmProfileItemDto remote, DateTimeOffset? nowUtc = null)
    {
        ArgumentNullException.ThrowIfNull(local);
        ArgumentNullException.ThrowIfNull(remote);

        var localCfgUtc = KmMocThoiGian.LenDay(local.CfgUpdatedAt);
        var remoteCfgUtc = remote.CfgUpdatedAt?.ToUniversalTime();
        if (nowUtc is { } now)
        {
            if (MocQuaXaTuongLai(localCfgUtc, now))
            {
                localCfgUtc = now;
            }

            if (MocQuaXaTuongLai(remoteCfgUtc, now))
            {
                remoteCfgUtc = now;
            }
        }

        var remoteWins = remoteCfgUtc is { } r && (localCfgUtc is not { } l || r > l);

        DateTimeOffset? FilterRun(DateTimeOffset? ts)
        {
            var utc = ts?.ToUniversalTime();
            if (nowUtc is { } now && MocQuaXaTuongLai(utc, now))
            {
                return null;
            }

            return utc;
        }

        DateTime? MergeRun(DateTime? localRun, DateTimeOffset? remoteRun)
        {
            var a = FilterRun(KmMocThoiGian.LenDay(localRun));
            var b = FilterRun(remoteRun);
            var max = Max(a, b);
            return KmMocThoiGian.VeMay(max);
        }

        var lanChayCuoi = MergeRun(local.LanChayCuoi, remote.LanChayCuoi);
        var lanThuTuDong = MergeRun(local.LanThuTuDong, remote.LanThuTuDong);
        var comboLanChayCuoi = MergeRun(local.ComboLanChayCuoi, remote.ComboLanChayCuoi);
        var comboLanThuTuDong = MergeRun(local.ComboLanThuTuDong, remote.ComboLanThuTuDong);
        var flashLanChayCuoi = MergeRun(local.FlashLanChayCuoi, remote.FlashLanChayCuoi);
        var flashLanThuTuDong = MergeRun(local.FlashLanThuTuDong, remote.FlashLanThuTuDong);

        if (!remoteWins)
        {
            return local with
            {
                CfgUpdatedAt = KmMocThoiGian.VeMay(localCfgUtc),
                LanChayCuoi = lanChayCuoi,
                LanThuTuDong = lanThuTuDong,
                ComboLanChayCuoi = comboLanChayCuoi,
                ComboLanThuTuDong = comboLanThuTuDong,
                FlashLanChayCuoi = flashLanChayCuoi,
                FlashLanThuTuDong = flashLanThuTuDong,
            };
        }

        return local with
        {
            TuDong = remote.TuDong,
            SoNgay = KmConfig.NormalizeSoNgay(remote.SoNgay),
            PhanTram = remote.PhanTram,
            GioBatDau = !string.IsNullOrWhiteSpace(remote.GioBatDau) ? remote.GioBatDau.Trim() : local.GioBatDau,
            GioKetThuc = !string.IsNullOrWhiteSpace(remote.GioKetThuc) ? remote.GioKetThuc.Trim() : local.GioKetThuc,
            OwnerMachine = remote.OwnerMachine ?? string.Empty,
            CfgUpdatedAt = KmMocThoiGian.VeMay(remoteCfgUtc),
            ComboBat = remote.ComboBat,
            ComboGioBatDau = !string.IsNullOrWhiteSpace(remote.ComboGioBatDau) ? remote.ComboGioBatDau.Trim() : local.ComboGioBatDau,
            ComboGioKetThuc = !string.IsNullOrWhiteSpace(remote.ComboGioKetThuc) ? remote.ComboGioKetThuc.Trim() : local.ComboGioKetThuc,
            ComboLoai = remote.ComboLoai,
            ComboMuaSl = remote.ComboMuaSl,
            ComboGiam = remote.ComboGiam,
            ComboGioiHan = remote.ComboGioiHan,
            FlashBat = remote.FlashBat,
            FlashPhanTramGiam = remote.FlashPhanTramGiam ?? local.FlashPhanTramGiam,
            FlashSoLuongThamGia = remote.FlashSoLuongThamGia ?? local.FlashSoLuongThamGia,
            FlashCheDo = remote.FlashCheDo is { } cd ? KmConfig.NormalizeFlashCheDo(cd) : local.FlashCheDo,
            LanChayCuoi = lanChayCuoi,
            LanThuTuDong = lanThuTuDong,
            ComboLanChayCuoi = comboLanChayCuoi,
            ComboLanThuTuDong = comboLanThuTuDong,
            FlashLanChayCuoi = flashLanChayCuoi,
            FlashLanThuTuDong = flashLanThuTuDong,
        };
    }

    public static DateTimeOffset? Max(DateTimeOffset? a, DateTimeOffset? b)
    {
        if (a is not { } x)
        {
            return b;
        }

        if (b is not { } y)
        {
            return a;
        }

        return x >= y ? x : y;
    }
}
