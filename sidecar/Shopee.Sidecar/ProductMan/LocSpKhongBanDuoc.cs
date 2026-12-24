using System.Globalization;
using Shopee.Sidecar.Hub;

namespace Shopee.Sidecar.ProductMan;

/// <summary>
/// Result of <see cref="LocSpKhongBanDuoc.Loc"/>.
/// </summary>
public sealed record KetQuaLocKhongBan(
    IReadOnlyList<SellerShopProduct> KhongBanDuoc,
    int DangHoatDong,
    int KhongCoSku,
    int CoDonKhongRoGio = 0,
    int TenKhongChuaDungSku = 0);

/// <summary>
/// Pure filter logic for unsold live products in the last N days and sales data reliability warnings.
/// Ported from <c>Shopee.Core.MassUpload.LocSpKhongBanDuoc</c>.
/// </summary>
public static class LocSpKhongBanDuoc
{
    public const int NgayToiThieu = 1;
    public const int NgayToiDa = SellerShopLimits.MaxSalesWindowDays;
    public const int NgayMoiThang = 30;
    public const int NguongNgayChuaDayDon = 3;
    public const int NguongNgayKhoangTrongDon = 7;
    public const int NguongNgayDonMoiNhatQuaCu = 7;
    public const double NguongTiLeKhopDon = 0.5;
    public const int ToiThieuDonDeXetTiLeKhop = 20;
    public const int NguongDonKhongKhopChacChanGhepNham = 3;

    public static int NgayTuThang(int thang) => thang * NgayMoiThang;

    public static bool NgayHopLe(int soNgay) => soNgay is >= NgayToiThieu and <= NgayToiDa;

    public static int? DocSoNgay(string? text) =>
        int.TryParse(text?.Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out var n) && NgayHopLe(n) ? n : null;

    public static DateTimeOffset? NgayVeApp(SellerShopProduct p) => p.FirstSeenAt;

    public static DateTimeOffset Moc(DateTimeOffset bayGio, int soNgay) => bayGio.AddDays(-soNgay);

    public static bool DangHoatDong(SellerShopProduct p) => p.GoneAt is null && p.Status == SellerShopStatuses.Live;

    public static bool CoDonKhongRoGio(SellerShopSaleItem? ban) => ban is { NoSku: false, LastSoldAt: null, OrderCount: > 0 };

    public static bool KhongBanDuoc(SellerShopProduct p, SellerShopSaleItem? ban, int soNgay, DateTimeOffset bayGio)
    {
        if (!DangHoatDong(p) || ban is null || ban.NoSku || ban.NameSkuMismatch || CoDonKhongRoGio(ban))
        {
            return false;
        }

        var moc = Moc(bayGio, soNgay);
        if (NgayVeApp(p) is not { } veApp || veApp > moc)
        {
            return false;
        }

        return ban.LastSoldAt is not { } luc || luc < moc;
    }

    public static KetQuaLocKhongBan Loc(
        IEnumerable<SellerShopProduct> sanPham,
        IReadOnlyDictionary<long, SellerShopSaleItem> banTheoItem,
        int soNgay,
        DateTimeOffset bayGio)
    {
        var ra = new List<SellerShopProduct>();
        int dang = 0, khongSku = 0, khongRoGio = 0, tenLech = 0;
        foreach (var p in sanPham)
        {
            if (!DangHoatDong(p))
            {
                continue;
            }

            dang++;
            banTheoItem.TryGetValue(p.ItemId, out var ban);
            if (ban is { NoSku: true }) khongSku++;
            if (CoDonKhongRoGio(ban)) khongRoGio++;
            if (ban is { NameSkuMismatch: true }) tenLech++;
            if (KhongBanDuoc(p, ban, soNgay, bayGio)) ra.Add(p);
        }

        return new KetQuaLocKhongBan(ra, dang, khongSku, khongRoGio, tenLech);
    }

    public static string? CanhBaoPhuDuLieu(DateTimeOffset? donTu, int soNgay, DateTimeOffset bayGio)
    {
        if (donTu is not { } tu)
        {
            return "Shop check đơn chưa có đơn nào trên Hub — mọi SP đều hiện là không bán được.";
        }

        return tu > Moc(bayGio, soNgay)
            ? $"Đơn của shop này mới có từ {tu.ToLocalTime().ToString("dd/MM/yyyy", CultureInfo.InvariantCulture)} — SP lọc ra có thể đã bán trước ngày đó."
            : null;
    }

    public static IReadOnlyList<string> CanhBaoDuLieu(
        SellerShopSalesResponse r,
        int soNgay,
        DateTimeOffset bayGio,
        string? tenShopBan = null) =>
        CanhBaoDuLieuCoLoai(r, soNgay, bayGio, tenShopBan).Select(c => c.Chu).ToList();

    public static IReadOnlyList<CanhBaoDuLieuMuc> CanhBaoDuLieuCoLoai(
        SellerShopSalesResponse r,
        int soNgay,
        DateTimeOffset bayGio,
        string? tenShopBan = null)
    {
        var ds = new List<CanhBaoDuLieuMuc>();
        void Them(LoaiCanhBaoDuLieu loai, string chu) => ds.Add(new CanhBaoDuLieuMuc(loai, chu));

        if (CanhBaoPhuDuLieu(r.OrdersFrom, soNgay, bayGio) is { } phu)
        {
            Them(LoaiCanhBaoDuLieu.PhuDuLieu, phu);
        }

        if (r.LastPushAt is { } day && bayGio - day > TimeSpan.FromDays(NguongNgayChuaDayDon))
        {
            Them(
                LoaiCanhBaoDuLieu.ChuaDayDon,
                $"Shop check đơn chưa đẩy đơn lên Hub từ {day.ToLocalTime().ToString("dd/MM/yyyy", CultureInfo.InvariantCulture)} — SP lọc ra có thể đã bán sau ngày đó.");
        }

        if (r.WindowDays != soNgay)
        {
            Them(
                LoaiCanhBaoDuLieu.ChuaKiemDuoc,
                $"Chưa kiểm được khoảng trống đơn / tỉ lệ khớp cho {soNgay} ngày (số liệu Hub tính cho {(r.WindowDays is { } w ? w + " ngày" : "khoảng không rõ")}).");
        }
        else
        {
            if (r.OrdersFrom is not null && r.Match is { OrdersConsidered: 0 })
            {
                Them(
                    LoaiCanhBaoDuLieu.KhongCoDonTrongCuaSo,
                    $"Không có đơn nào trong {soNgay} ngày gần nhất — kiểm tra app check đơn còn chạy không.");
            }
            else
            {
                if (r.OrdersFrom is not null && r.OrdersTo is null)
                {
                    Them(
                        LoaiCanhBaoDuLieu.DonMoiNhatQuaCu,
                        "Hub không có đơn nào hợp lệ (không huỷ, giờ không ở tương lai) — không biết app check đơn có còn chạy không.");
                }
                else if (r.OrdersTo is { } to && bayGio - to > TimeSpan.FromDays(NguongNgayDonMoiNhatQuaCu))
                {
                    Them(
                        LoaiCanhBaoDuLieu.DonMoiNhatQuaCu,
                        $"Đơn (không huỷ) mới nhất trên Hub là ngày {to.ToLocalTime().ToString("dd/MM/yyyy", CultureInfo.InvariantCulture)}, cách đây {(int)Math.Floor((bayGio - to).TotalDays)} ngày (> {NguongNgayDonMoiNhatQuaCu} ngày) — có thể app check đơn đã ngừng chạy, SP lọc ra có thể đã bán sau ngày đó.");
                }

                if (r.LongestGap is { } g && g.To - g.From > TimeSpan.FromDays(NguongNgayKhoangTrongDon))
                {
                    Them(
                        LoaiCanhBaoDuLieu.KhoangTrongDon,
                        $"Từ {g.From.ToLocalTime().ToString("dd/MM/yyyy", CultureInfo.InvariantCulture)} đến {g.To.ToLocalTime().ToString("dd/MM/yyyy", CultureInfo.InvariantCulture)} không có đơn nào trên Hub — có thể app check đơn đã ngừng chạy.");
                }
            }

            if (r.Match is { OrdersConsidered: > 0 } m)
            {
                if (m.OrdersMatched == 0 && m.OrdersConsidered >= NguongDonKhongKhopChacChanGhepNham)
                {
                    Them(
                        LoaiCanhBaoDuLieu.KhopThap,
                        $"Không đơn nào khớp SP của shop này (0/{m.OrdersConsidered} đơn) — gần như chắc ghép nhầm shop.");
                }
                else if (m.OrdersConsidered >= ToiThieuDonDeXetTiLeKhop && m.OrdersMatched < NguongTiLeKhopDon * m.OrdersConsidered)
                {
                    Them(
                        LoaiCanhBaoDuLieu.KhopThap,
                        $"Chỉ {(int)Math.Floor(100.0 * m.OrdersMatched / m.OrdersConsidered)}% đơn của shop check đơn khớp SP của shop này " +
                        $"({m.OrdersMatched}/{m.OrdersConsidered} đơn) — có thể ghép nhầm shop.");
                }

                if (m.OrdersConsidered < ToiThieuDonDeXetTiLeKhop)
                {
                    Them(
                        LoaiCanhBaoDuLieu.KhopThap,
                        $"Chỉ có {m.OrdersConsidered} đơn trong {soNgay} ngày — quá ít để xác nhận đã ghép đúng shop.");
                }
            }
        }

        if (r.OtherLinkedShops is { Count: > 0 } khac)
        {
            var ten = new List<string>
            {
                string.IsNullOrWhiteSpace(tenShopBan) ? "shop đang xem" : tenShopBan.Trim(),
            };
            ten.AddRange(khac.Select(k => string.IsNullOrWhiteSpace(k.Name) ? "shop " + k.ShopId : k.Name!.Trim()));
            Them(
                LoaiCanhBaoDuLieu.GhepChung,
                $"Shop check đơn {(string.IsNullOrWhiteSpace(r.OrdersShopUsername) ? "id " + r.OrdersShopId : r.OrdersShopUsername)} đang ghép với " +
                $"{ten.Count} shop bán ({string.Join(", ", ten)}) — có thể ghép nhầm.");
        }

        return ds;
    }

    public static string ToWarningKind(LoaiCanhBaoDuLieu loai) => loai switch
    {
        LoaiCanhBaoDuLieu.PhuDuLieu => SellerShopDeleteWarningKinds.Coverage,
        LoaiCanhBaoDuLieu.ChuaDayDon => SellerShopDeleteWarningKinds.StalePush,
        LoaiCanhBaoDuLieu.ChuaKiemDuoc => "unverified",
        LoaiCanhBaoDuLieu.KhoangTrongDon => SellerShopDeleteWarningKinds.OrderGap,
        LoaiCanhBaoDuLieu.DonMoiNhatQuaCu => SellerShopDeleteWarningKinds.StaleOrders,
        LoaiCanhBaoDuLieu.KhongCoDonTrongCuaSo => SellerShopDeleteWarningKinds.NoOrdersInWindow,
        LoaiCanhBaoDuLieu.KhopThap => SellerShopDeleteWarningKinds.LowMatch,
        LoaiCanhBaoDuLieu.GhepChung => SellerShopDeleteWarningKinds.SharedOrdersShop,
        _ => "unknown",
    };
}

public enum LoaiCanhBaoDuLieu
{
    PhuDuLieu,
    ChuaDayDon,
    ChuaKiemDuoc,
    KhoangTrongDon,
    KhopThap,
    GhepChung,
    KhongCoDonTrongCuaSo,
    DonMoiNhatQuaCu,
}

public sealed record CanhBaoDuLieuMuc(LoaiCanhBaoDuLieu Loai, string Chu);

/// <summary>
/// Pure helper suggesting orders-app shops whose normalized name or username matches a seller shop name.
/// </summary>
public static class GoiYShopCheckDon
{
    public static string ChuanHoaTen(string? s) =>
        string.Join(' ', (s ?? "").Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries)).ToLowerInvariant();

    public static List<SellerShopOrdersShop> GoiY(string? tenShopBan, IEnumerable<SellerShopOrdersShop> shopCheckDon)
    {
        var khoa = ChuanHoaTen(tenShopBan);
        if (khoa.Length == 0)
        {
            return [];
        }

        return shopCheckDon
            .Where(s => ChuanHoaTen(s.Name) == khoa || ChuanHoaTen(s.Username) == khoa)
            .ToList();
    }
}
