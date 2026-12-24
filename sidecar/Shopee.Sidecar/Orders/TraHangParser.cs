using System.Globalization;
using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Shopee.Sidecar.Orders;

public sealed record YeuCauTraHang(string MaDon, string MaYeuCau);

public sealed record DongTraHang(string? ShopeeOrderId, string HeadHtml, bool? LaTraHang = null);

public sealed record KetQuaDocTraHang(
    int? SoYeuCau,
    bool SortApplied,
    bool TabTraHang,
    IReadOnlyList<DongTraHang> Dong,
    string? ChanDoan = null,
    bool CoTrangSau = false);

public sealed record KetQuaGhepTraHang(
    IReadOnlyList<YeuCauTraHang> Cap,
    IReadOnlyList<string> ThieuMaYeuCau,
    int BoQuaDonHuy = 0,
    IReadOnlyList<string>? TrungMaDon = null);

public sealed record KetQuaLocCuaSo(
    IReadOnlyList<YeuCauTraHang> GiuLai,
    int BoQuaViCu,
    int GiuViKhongRoNgay);

public enum LuatSoYeuCau
{
    LanDau,
    KhongDoi,
    Giam,
    Tang,
}

public readonly record struct QuyetDinhTraHang(LuatSoYeuCau Luat, int SoDongMoiUocTinh);

public enum SauDocTraHang
{
    BoLuotKhongCoSo,
    BoLuotSaiTab,
    XuLy,
}

public readonly record struct LuotDocTraHang(SauDocTraHang Nhanh, int SoMoi);

/// <summary>
/// Pure parser and decision rules for Shopee Return/Refund/Cancel pages.
/// Exact port of <c>XuLyDonShopee.Core.Services.TraHangParser</c> and
/// <c>ShopFlowRunner.QuyetDinhLuotTraHang</c>.
/// </summary>
public static class TraHangParser
{
    public const int TranDongMoiLuot = 200;
    public const int TranTrangTraHang = 10;
    public const int SanSoDongNghiSaiTab = 10;
    public const double NguongTyLeDonHuyNghiSaiTab = 0.8;
    public const int SoNgayCuaSoTraHang = 20;

    private const int TranHtmlChanDoan = 600;
    private static readonly Regex TheHtml = new("<[^>]*>", RegexOptions.Compiled);
    private static readonly Regex ThuocTinhClass =
        new("class\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)')", RegexOptions.Compiled | RegexOptions.IgnoreCase);

    public static QuyetDinhTraHang QuyetDinhCheck(int? mocCu, int soMoi)
    {
        var moi = Math.Max(0, soMoi);
        if (mocCu is null)
        {
            return new QuyetDinhTraHang(LuatSoYeuCau.LanDau, moi);
        }

        if (moi == mocCu.Value)
        {
            return new QuyetDinhTraHang(LuatSoYeuCau.KhongDoi, 0);
        }

        if (moi < mocCu.Value)
        {
            return new QuyetDinhTraHang(LuatSoYeuCau.Giam, 0);
        }

        return new QuyetDinhTraHang(LuatSoYeuCau.Tang, moi - mocCu.Value);
    }

    public static LuotDocTraHang QuyetDinhLuotTraHang(KetQuaDocTraHang? doc)
    {
        if (doc?.SoYeuCau is not int soMoi)
        {
            return new LuotDocTraHang(SauDocTraHang.BoLuotKhongCoSo, 0);
        }

        return new LuotDocTraHang(doc.TabTraHang ? SauDocTraHang.XuLy : SauDocTraHang.BoLuotSaiTab, soMoi);
    }

    public static int? ParseSoYeuCau(string? title)
    {
        if (string.IsNullOrWhiteSpace(title))
        {
            return null;
        }

        var i = 0;
        while (i < title.Length && !char.IsDigit(title[i]))
        {
            i++;
        }

        if (i >= title.Length)
        {
            return null;
        }

        var so = new StringBuilder();
        while (i < title.Length)
        {
            var ch = title[i];
            if (char.IsDigit(ch))
            {
                so.Append(ch);
                i++;
                continue;
            }

            if ((ch == '.' || ch == ',') && i + 1 < title.Length && char.IsDigit(title[i + 1]))
            {
                i++;
                continue;
            }

            break;
        }

        return int.TryParse(so.ToString(), NumberStyles.None, CultureInfo.InvariantCulture, out var n) ? n : null;
    }

    public static KetQuaDocTraHang ParseKetQua(string? json)
    {
        var rong = new KetQuaDocTraHang(null, false, false, [], null, false);
        if (string.IsNullOrWhiteSpace(json))
        {
            return rong;
        }

        try
        {
            using var doc = JsonDocument.Parse(json);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                return rong;
            }

            var soYeuCau = root.TryGetProperty("soYeuCauText", out var t) && t.ValueKind == JsonValueKind.String
                ? ParseSoYeuCau(t.GetString())
                : null;
            var sortApplied = root.TryGetProperty("sortApplied", out var s) && s.ValueKind == JsonValueKind.True;
            var tabTraHang = root.TryGetProperty("tabTraHang", out var tb) && tb.ValueKind == JsonValueKind.True;

            var dong = new List<DongTraHang>();
            if (root.TryGetProperty("list", out var list) && list.ValueKind == JsonValueKind.Array)
            {
                foreach (var el in list.EnumerateArray())
                {
                    if (el.ValueKind != JsonValueKind.Object)
                    {
                        continue;
                    }

                    var html = el.TryGetProperty("headHtml", out var h) && h.ValueKind == JsonValueKind.String
                        ? h.GetString()
                        : null;
                    if (string.IsNullOrWhiteSpace(html))
                    {
                        continue;
                    }

                    var soi = el.TryGetProperty("shopeeOrderId", out var o) && o.ValueKind == JsonValueKind.String
                        ? o.GetString()
                        : null;
                    bool? laTraHang = el.TryGetProperty("laTraHang", out var lt)
                        ? lt.ValueKind switch
                        {
                            JsonValueKind.True => true,
                            JsonValueKind.False => false,
                            _ => null,
                        }
                        : null;
                    dong.Add(new DongTraHang(string.IsNullOrWhiteSpace(soi) ? null : soi, html, laTraHang));
                }
            }

            var coTrangSau = root.TryGetProperty("coTrangSau", out var cts) && cts.ValueKind == JsonValueKind.True;
            return new KetQuaDocTraHang(soYeuCau, sortApplied, tabTraHang, dong, DocChanDoan(root), coTrangSau);
        }
        catch (JsonException)
        {
            return rong;
        }
    }

    public static bool NghiSaiTabTheoDuLieu(IReadOnlyList<DongTraHang>? dong)
    {
        if (dong is null || dong.Count == 0)
        {
            return false;
        }

        var soHuy = GhepCap(dong).BoQuaDonHuy;
        if (soHuy == dong.Count)
        {
            return true;
        }

        return dong.Count >= SanSoDongNghiSaiTab
            && (double)soHuy / dong.Count >= NguongTyLeDonHuyNghiSaiTab;
    }

    public static KetQuaGhepTraHang GhepCap(IEnumerable<DongTraHang>? dong)
    {
        var cap = new List<YeuCauTraHang>();
        var thieu = new List<string>();
        var daThay = new Dictionary<string, string>(StringComparer.Ordinal);
        var trung = new List<string>();
        var boQuaDonHuy = 0;

        foreach (var d in dong ?? [])
        {
            if (d is null)
            {
                continue;
            }

            if (d.LaTraHang == false)
            {
                boQuaDonHuy++;
                continue;
            }

            var ma = TachMa(d.HeadHtml);
            if (string.IsNullOrEmpty(ma.MaDon))
            {
                continue;
            }

            if (daThay.TryGetValue(ma.MaDon, out var maDaGiu))
            {
                if (!string.IsNullOrEmpty(ma.MaYeuCau)
                    && !string.Equals(ma.MaYeuCau, maDaGiu, StringComparison.Ordinal))
                {
                    trung.Add($"{ma.MaDon}: giữ {(maDaGiu.Length == 0 ? "(không đọc được mã)" : maDaGiu)} (mới nhất), BỎ {ma.MaYeuCau}");
                }

                continue;
            }

            daThay[ma.MaDon] = ma.MaYeuCau ?? string.Empty;

            if (string.IsNullOrEmpty(ma.MaYeuCau))
            {
                thieu.Add(MoTaChanDoan(ma.MaDon, ma.ClassKhoi, ma.Nhan, d.HeadHtml));
                continue;
            }

            cap.Add(new YeuCauTraHang(ma.MaDon, ma.MaYeuCau));
        }

        return new KetQuaGhepTraHang(cap, thieu, boQuaDonHuy, trung);
    }

    /// <summary>
    /// Filters return pairs by request date (first 6 digits <c>yyMMdd</c> of return code).
    /// Intentionally continues scanning instead of breaking on the first old entry, and keeps
    /// entries whose return code has no parseable date.
    /// </summary>
    public static KetQuaLocCuaSo LocTheoCuaSo(
        IEnumerable<YeuCauTraHang>? cap,
        DateTime homNay,
        int soNgay)
    {
        var giu = new List<YeuCauTraHang>();
        var moc = homNay.Date.AddDays(-Math.Max(0, soNgay));
        var boCu = 0;
        var giuKhongRoNgay = 0;

        foreach (var c in cap ?? [])
        {
            if (c is null)
            {
                continue;
            }

            if (OrdersTextRules.NgayDonTuMa(c.MaYeuCau) is not DateTime ngay)
            {
                giuKhongRoNgay++;
                giu.Add(c);
                continue;
            }

            if (ngay < moc)
            {
                boCu++;
                continue;
            }

            giu.Add(c);
        }

        return new KetQuaLocCuaSo(giu, boCu, giuKhongRoNgay);
    }

    internal sealed record MaTraHang(
        string? MaDon,
        string? MaYeuCau,
        IReadOnlyList<string> Nhan,
        IReadOnlyList<string> ClassKhoi);

    private enum LoaiKhoi
    {
        Khong,
        Don,
        YeuCau,
    }

    /// <summary>
    /// 3-tier extraction: (1) wrapper class (<c>return-id</c> / <c>order-id</c>),
    /// (2) nearest opening <c>&lt;span&gt;</c> label only (never buyer username),
    /// (3) position fallback when exactly 2 blocks exist and neither matched tiers 1–2.
    /// </summary>
    internal static MaTraHang TachMa(string? headHtml)
    {
        var nhan = new List<string>();
        var classKhoi = new List<string>();
        var giaTri = new List<string>();
        var loai = new List<LoaiKhoi>();
        if (string.IsNullOrWhiteSpace(headHtml))
        {
            return new MaTraHang(null, null, nhan, classKhoi);
        }

        var cacThe = TheHtml.Matches(headHtml);
        var cuoiKhoiTruoc = 0;
        for (var k = 0; k < cacThe.Count; k++)
        {
            var m = cacThe[k];
            if (m.Value.StartsWith("</", StringComparison.Ordinal) || !ClassChuaToken(m.Value, "id-content"))
            {
                continue;
            }

            var batDau = m.Index + m.Length;
            var ketThuc = headHtml.IndexOf('<', batDau);
            if (ketThuc < 0)
            {
                ketThuc = headHtml.Length;
            }

            var value = BocText(headHtml.Substring(batDau, ketThuc - batDau));
            var lop = ClassTheBao(cacThe, k, cuoiKhoiTruoc);
            var nhanKhoi = NhanGanNhat(headHtml, cacThe, k, cuoiKhoiTruoc);
            cuoiKhoiTruoc = ketThuc;
            if (value.Length == 0)
            {
                continue;
            }

            nhan.Add(nhanKhoi);
            classKhoi.Add(lop);
            giaTri.Add(value);
            loai.Add(LoaiTheoClass(lop));
        }

        // Tier 1: class
        string? maDon = null;
        string? maYeuCau = null;
        for (var i = 0; i < giaTri.Count; i++)
        {
            if (maYeuCau is null && loai[i] == LoaiKhoi.YeuCau)
            {
                maYeuCau = giaTri[i];
            }
            else if (maDon is null && loai[i] == LoaiKhoi.Don)
            {
                maDon = giaTri[i];
            }
        }

        // Tier 2: label (only for blocks whose wrapper class was inconclusive)
        for (var i = 0; i < giaTri.Count; i++)
        {
            if (loai[i] != LoaiKhoi.Khong)
            {
                continue;
            }

            var n = OrdersTextRules.NormalizeForMatch(nhan[i]);
            if (maYeuCau is null && LaNhanYeuCau(n))
            {
                maYeuCau = giaTri[i];
            }
            else if (maDon is null && LaNhanDon(n))
            {
                maDon = giaTri[i];
            }
        }

        // Tier 3: position (only when exactly 2 blocks and neither matched tier 1 or 2)
        if (maDon is null && maYeuCau is null && giaTri.Count == 2)
        {
            maDon = giaTri[0];
            maYeuCau = giaTri[1];
        }

        return new MaTraHang(maDon, maYeuCau, nhan, classKhoi);
    }

    internal static string KhongDau(string? s) => OrdersTextRules.NormalizeForMatch(s);

    private static string? DocChanDoan(JsonElement root)
    {
        if (!root.TryGetProperty("chanDoan", out var cd) || cd.ValueKind != JsonValueKind.Object)
        {
            return null;
        }

        var url = cd.TryGetProperty("url", out var u) && u.ValueKind == JsonValueKind.String ? u.GetString() : null;
        var title = cd.TryGetProperty("title", out var t) && t.ValueKind == JsonValueKind.String ? t.GetString() : null;
        var coOTong = cd.TryGetProperty("coOTong", out var co) && co.ValueKind == JsonValueKind.True;
        var textOTong = cd.TryGetProperty("textOTong", out var tx) && tx.ValueKind == JsonValueKind.String
            ? tx.GetString()
            : null;
        var soDong = cd.TryGetProperty("soDong", out var sd) && sd.ValueKind == JsonValueKind.Number
            && sd.TryGetInt32(out var n)
            ? n
            : 0;
        var coWrapper = cd.TryGetProperty("coTabWrapper", out var cw) && cw.ValueKind == JsonValueKind.True;

        var oTong = !coOTong
            ? "KHÔNG có .return-list-summary-title"
            : (string.IsNullOrEmpty(textOTong) ? "ô tổng CÓ nhưng RỖNG" : $"ô tổng = '{textOTong}'");
        return $"url={url} · title='{title}' · {oTong} · {soDong} dòng .return-row-item · "
            + $"{(coWrapper ? "CÓ" : "KHÔNG có")} .return-case-tab-wrapper";
    }

    private static string ClassTheBao(MatchCollection cacThe, int viTriKhoi, int tu)
    {
        for (var j = viTriKhoi - 1; j >= 0 && cacThe[j].Index >= tu; j--)
        {
            var the = cacThe[j].Value;
            if (the.StartsWith("</", StringComparison.Ordinal))
            {
                continue;
            }

            var cls = LayClass(the);
            if (CoToken(cls, "return-id") || CoToken(cls, "order-id"))
            {
                return cls;
            }
        }

        return string.Empty;
    }

    private static LoaiKhoi LoaiTheoClass(string cls)
    {
        if (CoToken(cls, "return-id"))
        {
            return LoaiKhoi.YeuCau;
        }

        return CoToken(cls, "order-id") ? LoaiKhoi.Don : LoaiKhoi.Khong;
    }

    private static string NhanGanNhat(string headHtml, MatchCollection cacThe, int viTriKhoi, int tu)
    {
        var mocKhoi = cacThe[viTriKhoi].Index;
        for (var j = viTriKhoi - 1; j >= 0 && cacThe[j].Index >= tu; j--)
        {
            var the = cacThe[j].Value;
            if (!LaTheMoSpan(the))
            {
                continue;
            }

            var batDau = cacThe[j].Index + the.Length;
            return batDau <= mocKhoi ? BocText(headHtml.Substring(batDau, mocKhoi - batDau)) : string.Empty;
        }

        return string.Empty;
    }

    private static bool LaTheMoSpan(string the)
        => the.Length > 5
            && the.StartsWith("<span", StringComparison.OrdinalIgnoreCase)
            && (the[5] == '>' || the[5] == '/' || char.IsWhiteSpace(the[5]));

    private static bool LaNhanYeuCau(string nhanKhongDau)
        => nhanKhongDau.Contains("yeu cau", StringComparison.Ordinal)
            || nhanKhongDau.Contains("return", StringComparison.Ordinal)
            || nhanKhongDau.Contains("request", StringComparison.Ordinal);

    private static bool LaNhanDon(string nhanKhongDau)
        => nhanKhongDau.Contains("ma don hang", StringComparison.Ordinal)
            || nhanKhongDau.Contains("order", StringComparison.Ordinal);

    private static bool ClassChuaToken(string the, string token) => CoToken(LayClass(the), token);

    private static string LayClass(string the)
    {
        var m = ThuocTinhClass.Match(the);
        if (!m.Success)
        {
            return string.Empty;
        }

        return m.Groups[1].Success ? m.Groups[1].Value : m.Groups[2].Value;
    }

    private static bool CoToken(string cls, string token)
    {
        if (cls.Length == 0)
        {
            return false;
        }

        foreach (var t in cls.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries))
        {
            if (string.Equals(t, token, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }

        return false;
    }

    private static string BocText(string html)
    {
        var text = WebUtility.HtmlDecode(TheHtml.Replace(html, " "));
        return string.Join(' ', text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries)).Trim();
    }

    private static string MoTaChanDoan(
        string maDon,
        IReadOnlyList<string> classKhoi,
        IReadOnlyList<string> nhan,
        string headHtml)
    {
        var html = headHtml.Length > TranHtmlChanDoan
            ? headHtml.Substring(0, TranHtmlChanDoan) + "…(cắt)"
            : headHtml;
        var khoi = new List<string>(nhan.Count);
        for (var i = 0; i < nhan.Count; i++)
        {
            khoi.Add($"class='{(i < classKhoi.Count ? classKhoi[i] : string.Empty)}' nhãn='{nhan[i]}'");
        }

        return $"{maDon}: khối=[{string.Join(" | ", khoi)}] html={html}";
    }
}
