using System.Globalization;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;

namespace Shopee.Sidecar.Orders;

public sealed record SanPhamDon(
    int? Stt,
    string? Ten,
    string? PhanLoai,
    string? Sku,
    long? DonGia,
    int? SoLuong,
    long? ThanhTien,
    string? Anh,
    IReadOnlyList<string> MetaLa,
    bool BiCat);

public sealed record CotGsheetSanPham(string Sku, string PhanLoai);

/// <summary>
/// Parses and merges order line-item JSON across list-page and detail-page scans.
/// Exact port of <c>XuLyDonShopee.Core.Services.SanPhamDonParser</c>.
/// </summary>
public static class SanPhamDonParser
{
    private static readonly JsonWriterOptions TuyChonGhi = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    public static IReadOnlyList<SanPhamDon> Parse(string? json)
    {
        if (string.IsNullOrWhiteSpace(json))
        {
            return [];
        }

        try
        {
            using var doc = JsonDocument.Parse(json);
            if (doc.RootElement.ValueKind != JsonValueKind.Array)
            {
                return [];
            }

            var list = new List<SanPhamDon>();
            foreach (var el in doc.RootElement.EnumerateArray())
            {
                if (el.ValueKind != JsonValueKind.Object)
                {
                    continue;
                }

                var ten = Chuoi(el, "ten", "name");
                var phanLoai = Chuoi(el, "phanLoai");
                var sku = Chuoi(el, "sku");
                if (ten is null && phanLoai is null && sku is null)
                {
                    continue;
                }

                list.Add(new SanPhamDon(
                    Stt: SoNguyen(Chuoi(el, "stt")),
                    Ten: ten,
                    PhanLoai: phanLoai,
                    Sku: sku,
                    DonGia: Tien(el, "donGia"),
                    SoLuong: SoNguyen(Chuoi(el, "soLuong", "amount")),
                    ThanhTien: Tien(el, "thanhTien"),
                    Anh: Chuoi(el, "anh", "image"),
                    MetaLa: MangChuoi(el, "metaLa"),
                    BiCat: el.TryGetProperty("bicat", out var bc) && bc.ValueKind == JsonValueKind.True));
            }

            return list;
        }
        catch (JsonException)
        {
            return [];
        }
    }

    public static string TaoItemsJson(IReadOnlyList<SanPhamDon> sanPham)
    {
        using var ms = new MemoryStream();
        using (var w = new Utf8JsonWriter(ms, TuyChonGhi))
        {
            w.WriteStartArray();
            foreach (var sp in sanPham)
            {
                w.WriteStartObject();
                w.WriteString("name", sp.Ten ?? string.Empty);
                w.WriteString("variation", sp.PhanLoai ?? string.Empty);
                w.WriteString("amount", sp.SoLuong?.ToString(CultureInfo.InvariantCulture) ?? string.Empty);
                w.WriteString("image", sp.Anh ?? string.Empty);
                if (!string.IsNullOrEmpty(sp.PhanLoai))
                {
                    w.WriteString("phanLoai", sp.PhanLoai);
                }

                if (!string.IsNullOrEmpty(sp.Sku))
                {
                    w.WriteString("sku", sp.Sku);
                }

                if (sp.DonGia is not null)
                {
                    w.WriteNumber("donGia", sp.DonGia.Value);
                }

                if (sp.ThanhTien is not null)
                {
                    w.WriteNumber("thanhTien", sp.ThanhTien.Value);
                }

                w.WriteEndObject();
            }

            w.WriteEndArray();
        }

        return Encoding.UTF8.GetString(ms.ToArray());
    }

    /// <summary>
    /// Chooses the <c>items_json</c> value to persist on upsert so a list-page scan never overwrites
    /// detail-page data containing <c>sku</c> or <c>phanLoai</c>.
    /// </summary>
    public static string? ChonItemsJson(string? cu, string? moi)
    {
        if (string.IsNullOrWhiteSpace(moi))
        {
            return cu;
        }

        var spMoi = Parse(moi);
        if (spMoi.Count == 0)
        {
            return Parse(cu).Count == 0 ? moi : cu;
        }

        if (CoDuLieuChiTiet(spMoi))
        {
            return moi;
        }

        return CoDuLieuChiTiet(Parse(cu)) ? cu : moi;
    }

    public static bool CoDuLieuChiTiet(IReadOnlyList<SanPhamDon> sanPham)
        => sanPham.Any(sp => !string.IsNullOrEmpty(sp.Sku) || !string.IsNullOrEmpty(sp.PhanLoai));

    public static CotGsheetSanPham? CotGsheet(string? itemsJson)
    {
        var sanPham = Parse(itemsJson);
        if (sanPham.Count == 0 || !CoDuLieuChiTiet(sanPham))
        {
            return null;
        }

        var sku = new List<string>(sanPham.Count);
        var phanLoai = new List<string>(sanPham.Count);
        foreach (var sp in sanPham)
        {
            sku.Add(sp.Sku ?? string.Empty);
            var pl = PhanLoaiExtractor.DonGian(sp.PhanLoai);
            phanLoai.Add(pl.Length == 0 ? string.Empty : PhanLoaiExtractor.GanSoLuong(pl, sp.SoLuong));
        }

        return new CotGsheetSanPham(string.Join("\n", sku), string.Join("\n", phanLoai));
    }

    public static string FormatItemsSummary(string? itemsJson)
    {
        var items = Parse(itemsJson);
        if (items.Count == 0)
        {
            return string.Empty;
        }

        var first = items[0].Ten ?? string.Empty;
        if (items.Count == 1)
        {
            return first;
        }

        return string.IsNullOrEmpty(first) ? $"+{items.Count} sp" : first;
    }

    private static string? Chuoi(JsonElement el, params string[] khoa)
    {
        foreach (var k in khoa)
        {
            if (!el.TryGetProperty(k, out var v) || v.ValueKind != JsonValueKind.String)
            {
                continue;
            }

            var s = v.GetString();
            if (!string.IsNullOrWhiteSpace(s))
            {
                return s.Replace('\u00A0', ' ').Trim();
            }
        }

        return null;
    }

    private static long? Tien(JsonElement el, string khoa)
    {
        if (!el.TryGetProperty(khoa, out var v))
        {
            return null;
        }

        if (v.ValueKind == JsonValueKind.String)
        {
            return OrdersTextRules.ParseVndAmount(v.GetString());
        }

        return v.ValueKind == JsonValueKind.Number && v.TryGetInt64(out var n) ? n : null;
    }

    private static int? SoNguyen(string? s)
    {
        var n = OrdersTextRules.ParseVndAmount(s);
        return n is >= 0 and <= int.MaxValue ? (int)n.Value : null;
    }

    private static IReadOnlyList<string> MangChuoi(JsonElement el, string khoa)
    {
        if (!el.TryGetProperty(khoa, out var v) || v.ValueKind != JsonValueKind.Array)
        {
            return [];
        }

        var list = new List<string>();
        foreach (var it in v.EnumerateArray())
        {
            if (it.ValueKind != JsonValueKind.String)
            {
                continue;
            }

            var s = it.GetString();
            if (!string.IsNullOrWhiteSpace(s))
            {
                list.Add(s.Trim());
            }
        }

        return list.Count == 0 ? [] : list;
    }
}
