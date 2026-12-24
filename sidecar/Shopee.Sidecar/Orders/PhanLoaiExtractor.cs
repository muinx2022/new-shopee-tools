using System.Globalization;
using System.Text;
using System.Text.Json;

namespace Shopee.Sidecar.Orders;

/// <summary>
/// Extracts normalized variation/quantity and SKU summaries from <c>items_json</c>.
/// Exact port of <c>XuLyDonShopee.Core.Services.PhanLoaiExtractor</c>.
/// </summary>
public static class PhanLoaiExtractor
{
    private const string Noi = " · ";
    private static readonly string[] TienTo = ["Phân loại", "Variation"];

    internal static string GanSoLuong(string phanLoai, int? soLuong)
    {
        if (soLuong is not >= 1)
        {
            return phanLoai ?? string.Empty;
        }

        var n = soLuong.Value.ToString(CultureInfo.InvariantCulture);
        var pl = phanLoai ?? string.Empty;
        return pl.Length > 0 ? pl + ". SL: " + n : "SL: " + n;
    }

    public static string TuItemsJson(string? itemsJson)
    {
        if (string.IsNullOrWhiteSpace(itemsJson))
        {
            return string.Empty;
        }

        try
        {
            using var doc = JsonDocument.Parse(itemsJson);
            if (doc.RootElement.ValueKind != JsonValueKind.Array)
            {
                return string.Empty;
            }

            var parts = new List<string>();
            foreach (var item in doc.RootElement.EnumerateArray())
            {
                var raw = ChuoiPhanLoai(item);
                if (raw is null)
                {
                    continue;
                }

                var s = DonGian(raw);
                if (s.Length == 0)
                {
                    continue;
                }

                parts.Add(GanSoLuong(s, DocSoLuong(item)));
            }

            return string.Join(Noi, parts);
        }
        catch (JsonException)
        {
            return string.Empty;
        }
    }

    public static string SkuTuItemsJson(string? itemsJson)
    {
        if (string.IsNullOrWhiteSpace(itemsJson))
        {
            return string.Empty;
        }

        try
        {
            using var doc = JsonDocument.Parse(itemsJson);
            if (doc.RootElement.ValueKind != JsonValueKind.Array)
            {
                return string.Empty;
            }

            var parts = new List<string>();
            foreach (var item in doc.RootElement.EnumerateArray())
            {
                if (item.ValueKind != JsonValueKind.Object)
                {
                    continue;
                }

                if (!item.TryGetProperty("sku", out var v) || v.ValueKind != JsonValueKind.String)
                {
                    continue;
                }

                var s = v.GetString();
                if (string.IsNullOrWhiteSpace(s))
                {
                    continue;
                }

                parts.Add(s.Replace('\u00A0', ' ').Trim());
            }

            return string.Join(Noi, parts);
        }
        catch (JsonException)
        {
            return string.Empty;
        }
    }

    internal static string DonGian(string? variation)
    {
        if (string.IsNullOrWhiteSpace(variation))
        {
            return string.Empty;
        }

        var s = variation.Replace('\u00A0', ' ').Trim();

        foreach (var tt in TienTo)
        {
            if (!s.StartsWith(tt, StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            var rest = s.Substring(tt.Length).TrimStart();
            if (rest.StartsWith(":", StringComparison.Ordinal))
            {
                rest = rest.Substring(1).TrimStart();
            }

            s = rest;
            break;
        }

        if (s.EndsWith("]", StringComparison.Ordinal))
        {
            var open = s.LastIndexOf('[');
            if (open >= 0)
            {
                s = s.Substring(0, open);
            }
        }

        return s.Trim();
    }

    private static string? ChuoiPhanLoai(JsonElement item)
    {
        if (item.ValueKind != JsonValueKind.Object)
        {
            return null;
        }

        if (item.TryGetProperty("phanLoai", out var p)
            && p.ValueKind == JsonValueKind.String
            && !string.IsNullOrWhiteSpace(p.GetString()))
        {
            return p.GetString();
        }

        return item.TryGetProperty("variation", out var v) && v.ValueKind == JsonValueKind.String
            ? v.GetString()
            : null;
    }

    private static int? DocSoLuong(JsonElement item)
    {
        foreach (var khoa in new[] { "soLuong", "amount" })
        {
            if (!item.TryGetProperty(khoa, out var v))
            {
                continue;
            }

            if (v.ValueKind == JsonValueKind.Number && v.TryGetInt32(out var n) && n >= 1)
            {
                return n;
            }

            if (v.ValueKind == JsonValueKind.String)
            {
                var parsed = DocSoTuChuoi(v.GetString());
                if (parsed is >= 1)
                {
                    return parsed;
                }
            }
        }

        return null;
    }

    private static int? DocSoTuChuoi(string? s)
    {
        if (string.IsNullOrWhiteSpace(s))
        {
            return null;
        }

        var sb = new StringBuilder(s.Length);
        foreach (var c in s)
        {
            if (c is >= '0' and <= '9')
            {
                sb.Append(c);
            }
        }

        return sb.Length > 0
            && int.TryParse(sb.ToString(), NumberStyles.None, CultureInfo.InvariantCulture, out var n)
            && n >= 1
            ? n
            : null;
    }
}
