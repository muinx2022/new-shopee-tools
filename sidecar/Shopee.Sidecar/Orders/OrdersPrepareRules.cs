namespace Shopee.Sidecar.Orders;

/// <summary>
/// Decision after calling <c>setPickupAddress</c>, matching
/// <c>XuLyDonShopee.Core.Services.SauDatDiaChi</c>.
/// </summary>
public enum SauDatDiaChi
{
    XuDon,
    DungViCaptcha,
    DungViDiaChi,
}

/// <summary>
/// Decision on whether/why to run the pickup address step for a shop turn, matching
/// <c>XuLyDonShopee.Core.Services.BuocDiaChi</c>.
/// </summary>
public enum BuocDiaChi
{
    Bo,
    DatRoiXuDon,
    ThuLaiChoCanhBao,
}

/// <summary>
/// Candidate row for missing shipping slip redownload, matching
/// <c>XuLyDonShopee.App.Services.DonUngVienTaiLaiPhieu</c>.
/// </summary>
public readonly record struct DonUngVienTaiLaiPhieu(
    string? OrderSn,
    string? Tracking,
    bool CoFilePhieu,
    long Moc,
    bool DaHuy = false);

/// <summary>
/// Pure preparation, pickup-address, and missing-slip rules ported verbatim from
/// <c>ShopFlowRunner.cs</c> and <c>DonThieuPhieu.cs</c>.
/// </summary>
public static class OrdersPrepareRules
{
    public const int TranDonMoiLuotShop = 50;
    public const int TranTaiLaiPhieuMoiShop = 20;
    public const string DefaultPickupProvince = "Thanh Hóa";
    public static readonly string[] AllowedPickupProvinces = ["Thanh Hóa", "Hà Nội", "TP Hồ Chí Minh"];

    public static bool IsAllowedPickupProvince(string? province)
    {
        if (string.IsNullOrWhiteSpace(province))
        {
            return false;
        }

        var trimmed = province.Trim();
        return AllowedPickupProvinces.Contains(trimmed, StringComparer.Ordinal);
    }

    /// <summary>
    /// Captcha takes highest priority so a captcha failure is never misreported as a pickup-address failure.
    /// </summary>
    public static SauDatDiaChi QuyetDinhSauDatDiaChi(bool pickupOk, bool captchaSeen)
        => captchaSeen ? SauDatDiaChi.DungViCaptcha
            : pickupOk ? SauDatDiaChi.XuDon
            : SauDatDiaChi.DungViDiaChi;

    /// <summary>
    /// Runs pickup + prepare when there are to-ship orders and a slip folder; otherwise still retries
    /// the address step when an active pickup-address alert exists so stale banners can self-clear.
    /// </summary>
    public static BuocDiaChi QuyetDinhBuocDiaChi(int toShip, bool coThuMucPhieu, bool dangCoCanhBao)
        => toShip > 0 && coThuMucPhieu ? BuocDiaChi.DatRoiXuDon
            : dangCoCanhBao ? BuocDiaChi.ThuLaiChoCanhBao
            : BuocDiaChi.Bo;

    public static string ToStepWireName(BuocDiaChi step) => step switch
    {
        BuocDiaChi.DatRoiXuDon => "dat_roi_xu_don",
        BuocDiaChi.ThuLaiChoCanhBao => "thu_lai_cho_canh_bao",
        _ => "bo",
    };

    /// <summary>
    /// Selects distinct order SNs that have tracking, do NOT have a valid PDF slip on disk, and are
    /// NOT cancelled, ordered newest first (<see cref="DonUngVienTaiLaiPhieu.Moc"/> descending).
    /// </summary>
    public static IReadOnlyList<string> ChonDonThieuPhieu(IEnumerable<DonUngVienTaiLaiPhieu>? nguon)
    {
        if (nguon is null)
        {
            return Array.Empty<string>();
        }

        return nguon
            .Where(d => !string.IsNullOrWhiteSpace(d.OrderSn)
                        && !string.IsNullOrWhiteSpace(d.Tracking)
                        && !d.CoFilePhieu
                        && !d.DaHuy)
            .OrderByDescending(d => d.Moc)
            .Select(d => d.OrderSn!.Trim())
            .Distinct(StringComparer.Ordinal)
            .ToList();
    }

    /// <summary>
    /// Deduplicates non-blank order SNs (preserving first/newest occurrence) and splits at <paramref name="tran"/>.
    /// </summary>
    public static (IReadOnlyList<string> CanTai, int ConLai) ChiaTheoTranTaiLaiPhieu(
        IReadOnlyList<string>? ds,
        int tran)
    {
        if (ds is null || ds.Count == 0)
        {
            return (Array.Empty<string>(), 0);
        }

        var sach = ds
            .Where(sn => !string.IsNullOrWhiteSpace(sn))
            .Select(sn => sn.Trim())
            .Distinct(StringComparer.Ordinal)
            .ToList();
        if (tran <= 0)
        {
            return (Array.Empty<string>(), sach.Count);
        }

        var canTai = sach.Take(tran).ToList();
        return (canTai, sach.Count - canTai.Count);
    }
}
