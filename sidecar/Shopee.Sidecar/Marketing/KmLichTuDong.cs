using System.Globalization;

namespace Shopee.Sidecar.Marketing;

/// <summary>
/// Pure port of <c>XuLyDonShopee.Core.Services.KmLichTuDong</c>.
/// All functions accept <c>bayGio</c> explicitly with zero clock/DB/browser side effects.
/// </summary>
public static class KmLichTuDong
{
    public const int GioMoKhung = 0;
    public const int GioDongKhung = 24;

    public const int GioMoKhungCombo = 0;
    public const int GioDongKhungCombo = 24;

    public const int GioMoKhungFlashSale = 0;
    public const int GioDongKhungFlashSale = 23;

    public const int PhutHanChotBatDauShopMoiFlash = 22 * 60 + 15;

    public const int PhutGianCachThu = 30;
    public const int PhutGianCachGoiFlash = PhutGianCachThu;

    public const int TranLuotThuMoiNgayKmCombo = 5;
    public const int TranGoiThuMoiNgayFlash = 10;

    public const int SoNgayChuKyFlash = 1;
    public const int SoNgayDatTruoc = 180;

    public const int ThoiLuongMoiShopUocTinh = 8;
    public const int BienAnMocBatDauToiThieu = 15;

    public const bool ComboSanSang = true;
    public const bool FlashSanSang = true;

    public const int TranShopLuotCombo = 0;
    public const int TranShopLuotFlash = 0;

    public static (int Mo, int Dong) Khung(LoaiChuongTrinh loai) => loai switch
    {
        LoaiChuongTrinh.ChuongTrinhShop => (GioMoKhung, GioDongKhung),
        LoaiChuongTrinh.Combo => (GioMoKhungCombo, GioDongKhungCombo),
        LoaiChuongTrinh.FlashSale => (GioMoKhungFlashSale, GioDongKhungFlashSale),
        _ => throw new ArgumentOutOfRangeException(nameof(loai), loai, "Loại chương trình không biết."),
    };

    public static string TenLoai(LoaiChuongTrinh loai) => loai switch
    {
        LoaiChuongTrinh.ChuongTrinhShop => "Chương Trình Của Shop",
        LoaiChuongTrinh.Combo => "Combo Khuyến Mãi",
        LoaiChuongTrinh.FlashSale => "Flash Sale",
        _ => throw new ArgumentOutOfRangeException(nameof(loai), loai, "Loại chương trình không biết."),
    };

    public static DateTime NgayBatDau(DateTime bayGio) => bayGio.Date.AddDays(1);

    public static DateTime NgayKetThucTuNgayBatDau(DateTime ngayBatDau) => ngayBatDau.Date.AddDays(SoNgayDatTruoc);

    public static DateTime NgayKetThuc(DateTime bayGio) => NgayKetThucTuNgayBatDau(NgayBatDau(bayGio));

    public static DateTime NgayDichFlash(DateTime bayGio) => bayGio.Date.AddDays(1);

    public static TimeSpan? DocGio(string? s)
        => TimeSpan.TryParseExact(s ?? string.Empty, @"hh\:mm", CultureInfo.InvariantCulture, out var t)
            ? t
            : null;

    public static TimeSpan BienAnMocBatDau(int soShop)
        => TimeSpan.FromMinutes(Math.Max(BienAnMocBatDauToiThieu, Math.Max(0, soShop) * ThoiLuongMoiShopUocTinh));

    public static int SoShopSeChay(int soShop, LoaiChuongTrinh loai)
    {
        var tong = Math.Max(0, soShop);
        var tran = TranShopCua(loai);
        return tran > 0 ? Math.Min(tong, tran) : tong;
    }

    public static int TranShopCua(LoaiChuongTrinh loai) => loai switch
    {
        LoaiChuongTrinh.Combo => TranShopLuotCombo,
        LoaiChuongTrinh.FlashSale => TranShopLuotFlash,
        _ => 0,
    };

    public static int TranLuotThuMoiNgay(LoaiChuongTrinh loai) => loai switch
    {
        LoaiChuongTrinh.FlashSale => TranGoiThuMoiNgayFlash,
        _ => TranLuotThuMoiNgayKmCombo,
    };

    public static bool NenGhiMoc(KetQuaKm kq)
    {
        if (kq.Captcha
            || !string.IsNullOrWhiteSpace(kq.Loi)
            || kq.NhuongChoCheckDon
            || kq.MocBatDauDaTroiQua is not null
            || kq.TranThuDaCham > 0
            || (!kq.HetKhung && kq.SoShopChuaChay > 0))
        {
            return false;
        }

        if (kq.SoTao > 0)
        {
            return true;
        }

        return !kq.HetKhung
               && kq.Shops.Count > 0
               && kq.SoShopChuaChay == 0
               && kq.SoHong == 0
               && kq.SoBoQua > 0
               && kq.Shops.All(s => s.DaTao || !string.IsNullOrWhiteSpace(s.BoQua));
    }

    public static bool VongBat(KmConfig cf, LoaiChuongTrinh loai) => loai switch
    {
        LoaiChuongTrinh.ChuongTrinhShop => cf.TuDong,
        LoaiChuongTrinh.Combo => cf.ComboBat && ComboSanSang,
        LoaiChuongTrinh.FlashSale => cf.FlashBat && FlashSanSang,
        _ => false,
    };

    public static DateTime? MocChayCuoiCua(KmConfig cf, LoaiChuongTrinh loai) => loai switch
    {
        LoaiChuongTrinh.ChuongTrinhShop => cf.LanChayCuoi,
        LoaiChuongTrinh.Combo => cf.ComboLanChayCuoi,
        LoaiChuongTrinh.FlashSale => cf.FlashLanChayCuoi,
        _ => null,
    };

    public static DateTime? MocThuCua(KmConfig cf, LoaiChuongTrinh loai) => loai switch
    {
        LoaiChuongTrinh.ChuongTrinhShop => cf.LanThuTuDong,
        LoaiChuongTrinh.Combo => cf.ComboLanThuTuDong,
        LoaiChuongTrinh.FlashSale => cf.FlashLanThuTuDong,
        _ => null,
    };

    public static bool TrongKhung(DateTime bayGio, LoaiChuongTrinh loai)
    {
        var (mo, dong) = Khung(loai);
        return bayGio.Hour >= mo && bayGio.Hour < dong;
    }

    public static int SoNgayChuKy(KmConfig cf, LoaiChuongTrinh loai)
        => loai == LoaiChuongTrinh.FlashSale ? SoNgayChuKyFlash : Math.Max(1, cf.SoNgay);

    public static DateTime MocChayKe(KmConfig cf, DateTime bayGio, LoaiChuongTrinh loai)
    {
        if (MocChayCuoiCua(cf, loai) is not DateTime cuoi)
        {
            return KhungGanNhat(bayGio, loai);
        }

        var moc = cuoi.Date.AddDays(SoNgayChuKy(cf, loai)).AddHours(Khung(loai).Mo);
        return moc < bayGio ? KhungGanNhat(bayGio, loai) : moc;
    }

    private static DateTime KhungGanNhat(DateTime bayGio, LoaiChuongTrinh loai)
    {
        if (TrongKhung(bayGio, loai))
        {
            return bayGio;
        }

        var homNay = bayGio.Date.AddHours(Khung(loai).Mo);
        return bayGio < homNay ? homNay : bayGio.Date.AddDays(1).AddHours(Khung(loai).Mo);
    }

    public static bool DenGioChay(KmConfig cf, DateTime bayGio, LoaiChuongTrinh loai)
    {
        if (loai == LoaiChuongTrinh.FlashSale)
        {
            return DenGioGoiFlash(cf, bayGio);
        }

        if (!VongBat(cf, loai))
        {
            return false;
        }

        if (!TrongKhung(bayGio, loai))
        {
            return false;
        }

        if (MocThuCua(cf, loai) is DateTime thu && (bayGio - thu).TotalMinutes < PhutGianCachThu)
        {
            return false;
        }

        if (MocChayCuoiCua(cf, loai) is not DateTime cuoi)
        {
            return true;
        }

        return bayGio.Date >= cuoi.Date.AddDays(SoNgayChuKy(cf, loai));
    }

    public static bool DenGioGoiFlash(KmConfig cf, DateTime bayGio)
    {
        if (!VongBat(cf, LoaiChuongTrinh.FlashSale))
        {
            return false;
        }

        if (!TrongKhung(bayGio, LoaiChuongTrinh.FlashSale))
        {
            return false;
        }

        if (!ConDuocBatDauShopMoi(bayGio, HanChotLuotTuDong(bayGio, LoaiChuongTrinh.FlashSale)))
        {
            return false;
        }

        if (MocThuCua(cf, LoaiChuongTrinh.FlashSale) is DateTime thu
            && (bayGio - thu).TotalMinutes < PhutGianCachGoiFlash)
        {
            return false;
        }

        if (MocChayCuoiCua(cf, LoaiChuongTrinh.FlashSale) is DateTime cuoi && cuoi.Date == bayGio.Date)
        {
            return false;
        }

        return true;
    }

    public static DateTime? HanChotLuotTuDong(DateTime bayGio, LoaiChuongTrinh loai)
        => loai == LoaiChuongTrinh.FlashSale
            ? bayGio.Date.AddMinutes(PhutHanChotBatDauShopMoiFlash)
            : null;

    public static bool ConDuocBatDauShopMoi(DateTime bayGio, DateTime? hanChot)
        => hanChot is not DateTime han || bayGio < han;

    public static bool LaMayChuTri(string? ownerMachine, string? mayNay)
    {
        var chuTri = ownerMachine?.Trim() ?? string.Empty;
        var toi = mayNay?.Trim() ?? string.Empty;
        if (chuTri.Length == 0)
        {
            return true;
        }

        if (toi.Length == 0)
        {
            return false;
        }

        return string.Equals(chuTri, toi, StringComparison.OrdinalIgnoreCase);
    }

    public static string NhanMay(string? machineId, string? tenMay)
    {
        var id = machineId?.Trim() ?? string.Empty;
        if (id.Length == 0)
        {
            return string.Empty;
        }

        var loi = id.Split(':')[0];
        var ngan = loi.Length <= 6 ? loi : loi[..6];
        var ten = tenMay?.Trim() ?? string.Empty;
        return ten.Length == 0 ? ngan : $"{ten} ({ngan})";
    }
}
