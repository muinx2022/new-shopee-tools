using System.Globalization;
using System.Text;

namespace Shopee.Sidecar.Orders;

/// <summary>
/// Pure text, status, SKU, date, and money helpers ported faithfully from
/// <c>XuLyDonShopee.Core.Services.ShopeeShippingNav</c>, <c>UocTinhDon.NgayDonTuMa</c>,
/// and <c>MsLoginSelectors.NormalizeForMatch</c>.
/// </summary>
public static class OrdersTextRules
{
    /// <summary>
    /// Collapses all whitespace runs into a single ASCII space, trims, and lowercases (invariant).
    /// </summary>
    public static string NormalizeUiText(string? s)
    {
        if (string.IsNullOrWhiteSpace(s))
        {
            return string.Empty;
        }

        var collapsed = string.Join(' ', s.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
        return collapsed.Trim().ToLowerInvariant();
    }

    /// <summary>
    /// Removes Vietnamese diacritics (including đ→d / Đ→D), collapses whitespace, trims, and lowercases.
    /// Exact port of <c>Shopee.Toolkit.MsLogin.MsLoginSelectors.NormalizeForMatch</c>.
    /// </summary>
    public static string NormalizeForMatch(string? s)
    {
        if (string.IsNullOrWhiteSpace(s))
        {
            return string.Empty;
        }

        var collapsed = string.Join(' ', s.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
        var decomposed = collapsed.Normalize(NormalizationForm.FormD);
        var sb = new StringBuilder(decomposed.Length);
        foreach (var ch in decomposed)
        {
            if (CharUnicodeInfo.GetUnicodeCategory(ch) == UnicodeCategory.NonSpacingMark)
            {
                continue;
            }

            switch (ch)
            {
                case 'đ': sb.Append('d'); break;
                case 'Đ': sb.Append('D'); break;
                default: sb.Append(ch); break;
            }
        }

        return sb.ToString().Normalize(NormalizationForm.FormC).ToLowerInvariant();
    }

    /// <summary>
    /// True when order status indicates "Chuẩn bị (giao) hàng" or "Chờ lấy hàng".
    /// </summary>
    public static bool LaChuanBiHang(string? status)
    {
        var s = NormalizeUiText(status);
        return s.Contains("chuẩn bị", StringComparison.Ordinal)
            || s.Contains("chờ lấy hàng", StringComparison.Ordinal);
    }

    /// <summary>
    /// True when order is cancelled: non-empty <paramref name="cancelReason"/> OR primary
    /// <paramref name="status"/> contains "hủy" / "huỷ" / "cancel".
    /// Intentionally NEVER inspects <paramref name="statusDescription"/> to avoid false positives
    /// such as "Đơn sẽ bị hủy nếu quá hạn giao…".
    /// </summary>
    public static bool LaDonHuy(string? status, string? statusDescription, string? cancelReason)
    {
        if (!string.IsNullOrWhiteSpace(cancelReason))
        {
            return true;
        }

        if (string.IsNullOrWhiteSpace(status))
        {
            return false;
        }

        var t = status.ToLowerInvariant();
        return t.Contains("hủy", StringComparison.Ordinal)
            || t.Contains("huỷ", StringComparison.Ordinal)
            || t.Contains("cancel", StringComparison.Ordinal);
    }

    /// <summary>
    /// True when order status matches an exact delivered/completed value counted as "Đã bán".
    /// Intentionally uses exact equality after <see cref="NormalizeUiText"/> so
    /// "Đã giao cho ĐVVC" and "Giao hàng không thành công" return <c>false</c>.
    /// </summary>
    public static bool LaDaGiaoDaBan(string? status)
    {
        var s = NormalizeUiText(status);
        return s is "đã giao" or "hoàn thành" or "giao hàng thành công";
    }

    /// <summary>
    /// Extracts trailing SKU from a product name: last contiguous ASCII letter/digit run
    /// containing at least one ASCII digit.
    /// </summary>
    public static string? ExtractSku(string? productName)
    {
        if (string.IsNullOrWhiteSpace(productName))
        {
            return null;
        }

        var end = productName.Length - 1;
        while (end >= 0 && !char.IsAsciiLetterOrDigit(productName[end]))
        {
            end--;
        }

        if (end < 0)
        {
            return null;
        }

        var start = end;
        while (start >= 0 && char.IsAsciiLetterOrDigit(productName[start]))
        {
            start--;
        }

        var sku = productName.Substring(start + 1, end - start);
        foreach (var ch in sku)
        {
            if (char.IsAsciiDigit(ch))
            {
                return sku;
            }
        }

        return null;
    }

    /// <summary>
    /// Parses date from the first 6 ASCII digits (<c>yyMMdd</c>) of a Shopee order or return code.
    /// Returns <c>null</c> when missing, non-digit, or invalid calendar date.
    /// </summary>
    public static DateTime? NgayDonTuMa(string? code)
    {
        if (string.IsNullOrWhiteSpace(code) || code.Length < 6)
        {
            return null;
        }

        var dau = code[..6];
        foreach (var c in dau)
        {
            if (c is < '0' or > '9')
            {
                return null;
            }
        }

        return DateTime.TryParseExact(
            dau,
            "yyMMdd",
            CultureInfo.InvariantCulture,
            DateTimeStyles.None,
            out var d)
            ? d
            : null;
    }

    /// <summary>
    /// Parses VND amount string by retaining only ASCII digits.
    /// </summary>
    public static long? ParseVndAmount(string? s)
    {
        if (string.IsNullOrWhiteSpace(s))
        {
            return null;
        }

        var sb = new StringBuilder(s.Length);
        foreach (var ch in s)
        {
            if (ch is >= '0' and <= '9')
            {
                sb.Append(ch);
            }
        }

        if (sb.Length == 0)
        {
            return null;
        }

        return long.TryParse(sb.ToString(), NumberStyles.None, CultureInfo.InvariantCulture, out var value)
            ? value
            : null;
    }

    /// <summary>Alias for <see cref="ParseVndAmount"/>.</summary>
    public static long? ParseMoneyVnd(string? s) => ParseVndAmount(s);
}
