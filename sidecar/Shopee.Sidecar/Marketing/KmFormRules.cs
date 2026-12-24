using System.Globalization;
using System.Text.Json;
using Shopee.Sidecar.Data;

namespace Shopee.Sidecar.Marketing;

/// <summary>
/// Pure form validation and wire-format <c>thamSo</c> builders matching
/// <c>KmDialogViewModel</c>, <c>OrdersBridgeSession</c>, and <c>flow-{km,combo,flashsale}.js</c>.
/// </summary>
public static class KmFormRules
{
    public const int TranDoDaiTen = 150;
    public const int TranDoDaiTenCombo = 25;
    public const int BuocGoiYPhut = 5;

    private const string DauCauLoiFlash = "Flash Sale: ";

    public static string CatTen(string? s)
    {
        var t = s ?? string.Empty;
        return t.Length <= TranDoDaiTen ? t : t[..TranDoDaiTen];
    }

    public static string CatTenCombo(string? s)
    {
        var t = s ?? string.Empty;
        return t.Length <= TranDoDaiTenCombo ? t : t[..TranDoDaiTenCombo];
    }

    public static string SinhTenMacDinh(DateTime ngayBatDau, string gio)
        => CatTen($"KM {ngayBatDau.ToString("dd-MM-yyyy", CultureInfo.InvariantCulture)} {gio.Trim()}");

    public static string SinhTenComboMacDinh(DateTime ngayBatDau)
        => CatTenCombo($"Combo {ngayBatDau.ToString("dd-MM-yyyy", CultureInfo.InvariantCulture)}");

    public static string? KiemTraForm(string? ten, string? gio, int phanTram, bool tuDong, int soNgay)
    {
        var trimmed = (ten ?? string.Empty).Trim();
        if (trimmed.Length == 0)
        {
            return "Tên chương trình không được để trống.";
        }

        if (trimmed.Length > TranDoDaiTen)
        {
            return $"Tên chương trình tối đa {TranDoDaiTen} ký tự (đang {trimmed.Length}).";
        }

        if (KmLichTuDong.DocGio(gio) is null)
        {
            return "Giờ không hợp lệ — định dạng HH:mm (ví dụ 09:30).";
        }

        if (phanTram is < 1 or > 99)
        {
            return "% giảm phải là số nguyên từ 1 đến 99.";
        }

        if (tuDong && soNgay < 1)
        {
            return "Số ngày của chu kỳ tự động phải ≥ 1.";
        }

        return null;
    }

    /// <summary>
    /// Fail-closed validation matching <c>flow-combo.js docThamSoCombo</c>:
    /// only <c>loai = 2</c> (% discount) and <c>loai = 3</c> (fixed VND amount) are accepted;
    /// <c>loai = 1</c> (special price) is rejected.
    /// </summary>
    public static string? KiemTraFormCombo(
        string? ten, string? gio, int loai, int muaSl, int giam, int gioiHan)
    {
        var trimmed = (ten ?? string.Empty).Trim();
        if (trimmed.Length == 0)
        {
            return "Tên combo không được để trống.";
        }

        if (trimmed.Length > TranDoDaiTenCombo)
        {
            return $"Tên combo tối đa {TranDoDaiTenCombo} ký tự (đang {trimmed.Length}).";
        }

        if (KmLichTuDong.DocGio(gio) is null)
        {
            return "Giờ của combo không hợp lệ — định dạng HH:mm (ví dụ 11:00).";
        }

        if (loai is not (2 or 3))
        {
            return $"Loại combo '{loai}' không hợp lệ — chỉ hỗ trợ 2 (giảm %) hoặc 3 (giảm số tiền); loại 1 chưa hỗ trợ DOM.";
        }

        if (muaSl < 2)
        {
            return "Combo phải mua tối thiểu 2 sản phẩm (mua 1 sản phẩm thì không còn là combo).";
        }

        if (giam < 1)
        {
            return "Mức giảm của combo phải ≥ 1.";
        }

        if (loai == 2 && giam > 99)
        {
            return "Combo giảm theo % thì mức giảm phải là số nguyên từ 1 đến 99.";
        }

        if (gioiHan < 1)
        {
            return "Giới hạn đặt hàng của combo phải ≥ 1.";
        }

        return null;
    }

    public static string? KiemTraFormFlash(int phanTram, int soLuong, int cheDo = KmConfig.FlashCheDoDoanhSo)
    {
        if (phanTram is < 1 or > 99)
        {
            return DauCauLoiFlash + "% giảm phải là số nguyên từ 1 đến 99.";
        }

        if (soLuong is < 1 or > 9999)
        {
            return DauCauLoiFlash + "Số lượng sản phẩm tham gia phải là số nguyên từ 1 đến 9999.";
        }

        if (cheDo is not (KmConfig.FlashCheDoDoanhSo or KmConfig.FlashCheDoSku))
        {
            return DauCauLoiFlash + "Chế độ chọn sản phẩm không hợp lệ (chỉ nhận 0=Theo doanh số hoặc 1=Theo SKU).";
        }

        return null;
    }

    public static string? KiemTraMocTuongLai(DateTime ngayBatDau, string? gio, DateTime bayGio, int soShop)
    {
        if (KmLichTuDong.DocGio(gio) is not TimeSpan bd)
        {
            return null;
        }

        var moc = ngayBatDau.Date.Add(bd);
        var bienAn = KmLichTuDong.BienAnMocBatDau(soShop);
        var somNhat = bayGio + bienAn;
        if (moc >= somNhat)
        {
            return null;
        }

        var soPhut = (int)bienAn.TotalMinutes;
        var moTaVong = soShop > 0 ? $"một vòng {soShop} shop" : "một vòng chạy";
        var deXuat = LamTronLenBuocGoiY(somNhat);

        var veLyDo = moc <= bayGio
            ? $"Chương trình bắt đầu lúc {moc:dd-MM-yyyy HH:mm} — mốc này ĐÃ TRÔI QUA (bây giờ là {bayGio:dd-MM-yyyy HH:mm})."
            : $"Chương trình bắt đầu lúc {moc:dd-MM-yyyy HH:mm} — mốc này QUÁ SÁT bây giờ ({bayGio:dd-MM-yyyy HH:mm}): {moTaVong} cần khoảng {soPhut} phút.";

        var veCachGo = deXuat.Date > ngayBatDau.Date
            ? $"Cách gỡ: đổi ngày bắt đầu sang ngày mai hoặc đặt giờ muộn hơn ({soPhut} phút)."
            : $"Cách gỡ: đặt giờ từ {deXuat:HH:mm} trở đi (cách bây giờ ít nhất {soPhut} phút).";

        return veLyDo + " " + veCachGo;
    }

    public static DateTime LamTronLenBuocGoiY(DateTime t)
    {
        var buoc = TimeSpan.FromMinutes(BuocGoiYPhut).Ticks;
        var du = t.Ticks % buoc;
        return du == 0 ? t : new DateTime(t.Ticks - du + buoc, t.Kind);
    }

    public static JsonElement BuildKmThamSo(
        string ten, DateTime ngayBatDau, DateTime ngayKetThuc, string gio, int phanTram)
    {
        var payload = new
        {
            ten = ten.Trim(),
            bd = KhuonNgayGoi.FromDate(ngayBatDau),
            kt = KhuonNgayGoi.FromDate(ngayKetThuc),
            gio = gio.Trim(),
            phanTram,
        };
        return JsonSerializer.SerializeToElement(payload, SidecarJson.Options);
    }

    public static JsonElement BuildComboThamSo(
        string ten, DateTime ngayBatDau, DateTime ngayKetThuc, string gio,
        int loai, int muaSl, int giam, int gioiHan)
    {
        var payload = new
        {
            ten = ten.Trim(),
            bd = KhuonNgayGoi.FromDate(ngayBatDau),
            kt = KhuonNgayGoi.FromDate(ngayKetThuc),
            gio = gio.Trim(),
            loai,
            muaSl,
            giam,
            gioiHan,
        };
        return JsonSerializer.SerializeToElement(payload, SidecarJson.Options);
    }

    public static JsonElement BuildFlashThamSo(
        DateTime ngayDich, int phanTramGiam, int soLuongThamGia, int cheDo,
        IReadOnlyCollection<string>? daChayItemIds = null)
    {
        var ids = (daChayItemIds ?? Array.Empty<string>())
            .Where(s => !string.IsNullOrWhiteSpace(s))
            .Select(s => s.Trim())
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .OrderBy(s => s, StringComparer.OrdinalIgnoreCase)
            .ToList();

        var payload = new
        {
            ngay = ngayDich.Day,
            thang = ngayDich.Month,
            nam = ngayDich.Year,
            phanTramGiam,
            soLuongThamGia,
            cheDo,
            daChayItemIds = ids,
        };
        return JsonSerializer.SerializeToElement(payload, SidecarJson.Options);
    }
}
