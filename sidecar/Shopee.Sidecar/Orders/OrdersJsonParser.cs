using System.Globalization;
using System.Text.Json;

namespace Shopee.Sidecar.Orders;

/// <summary>
/// Normalizes raw order rows from RPC/extension JSON into typed <see cref="NormalizedOrderRow"/>
/// records with item summaries, SKUs, and parsed VND amounts.
/// </summary>
public static class OrdersJsonParser
{
    public static NormalizedOrderRow NormalizeRow(OrderRowInput raw)
    {
        var orderSn = (raw.OrderSn ?? string.Empty).Trim();
        var itemsJson = ExtractItemsJson(raw);

        // If detail-page sanPham array is supplied alongside list-page items, prefer detail-page format.
        if (raw.SanPham is { ValueKind: JsonValueKind.Array } spEl)
        {
            var parsedDetail = SanPhamDonParser.Parse(spEl.GetRawText());
            if (parsedDetail.Count > 0)
            {
                var detailJson = SanPhamDonParser.TaoItemsJson(parsedDetail);
                itemsJson = SanPhamDonParser.ChonItemsJson(itemsJson, detailJson) ?? detailJson;
            }
        }

        var itemCount = raw.ItemCount is > 0
            ? raw.ItemCount.Value
            : CountItemsInJson(itemsJson);

        var itemsSummary = FirstNonEmpty(raw.ItemsSummary, raw.ItemSummary);
        if (string.IsNullOrEmpty(itemsSummary))
        {
            var formatted = SanPhamDonParser.FormatItemsSummary(itemsJson);
            itemsSummary = string.IsNullOrEmpty(formatted) ? null : formatted;
        }

        var sku = FirstNonEmpty(raw.Sku);
        if (string.IsNullOrEmpty(sku))
        {
            var detailSku = PhanLoaiExtractor.SkuTuItemsJson(itemsJson);
            sku = !string.IsNullOrEmpty(detailSku)
                ? FirstTokenBeforeSeparator(detailSku)
                : OrdersTextRules.ExtractSku(itemsSummary);
        }

        var totalText = FirstNonEmpty(raw.TotalAmountText, raw.TotalText);
        var totalAmount = raw.TotalAmount ?? raw.TotalPrice ?? OrdersTextRules.ParseVndAmount(totalText);

        var finalText = FirstNonEmpty(raw.FinalAmountText, raw.FinalText);
        var finalAmount = raw.FinalAmount ?? OrdersTextRules.ParseVndAmount(finalText);

        return new NormalizedOrderRow(
            OrderSn: orderSn,
            ShopeeOrderId: NullIfBlank(raw.ShopeeOrderId),
            Status: NullIfBlank(raw.Status),
            StatusDescription: NullIfBlank(raw.StatusDescription ?? raw.StatusDesc),
            CancelReason: NullIfBlank(raw.CancelReason),
            PaymentMethod: NullIfBlank(raw.PaymentMethod ?? raw.Payment),
            Channel: NullIfBlank(raw.Channel),
            ShippingCarrier: NullIfBlank(raw.ShippingCarrier ?? raw.Carrier),
            TrackingNumber: NullIfBlank(raw.TrackingNumber ?? raw.Tracking),
            BuyerName: NullIfBlank(raw.BuyerName ?? raw.Buyer),
            TotalAmount: totalAmount,
            TotalAmountText: totalText,
            FinalAmount: finalAmount,
            FinalAmountText: finalText,
            ShipByDate: NullIfBlank(raw.ShipByDate),
            ShipByDateText: NullIfBlank(raw.ShipByDateText),
            ItemsJson: itemsJson,
            ItemCount: itemCount,
            ItemsSummary: itemsSummary,
            Sku: NullIfBlank(sku),
            ReturnRequestCode: NullIfBlank(raw.ReturnRequestCode),
            PreparedAt: NormalizePreparedAt(raw.PreparedAt));
    }

    internal static string? NormalizePreparedAt(string? raw)
    {
        var trimmed = NullIfBlank(raw);
        if (trimmed is null)
        {
            return null;
        }

        if (DateTimeOffset.TryParse(
                trimmed,
                CultureInfo.InvariantCulture,
                DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal,
                out var parsed))
        {
            return parsed.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture);
        }

        return trimmed;
    }

    public static int CountItemsInJson(string? itemsJson)
    {
        if (string.IsNullOrWhiteSpace(itemsJson))
        {
            return 0;
        }

        try
        {
            using var doc = JsonDocument.Parse(itemsJson);
            return doc.RootElement.ValueKind == JsonValueKind.Array ? doc.RootElement.GetArrayLength() : 0;
        }
        catch (JsonException)
        {
            return 0;
        }
    }

    private static string ExtractItemsJson(OrderRowInput raw)
    {
        if (!string.IsNullOrWhiteSpace(raw.ItemsJson))
        {
            var trimmed = raw.ItemsJson.Trim();
            if (IsValidJsonArray(trimmed))
            {
                return trimmed;
            }
        }

        if (raw.Items is { ValueKind: JsonValueKind.Array } arr)
        {
            return arr.GetRawText();
        }

        return "[]";
    }

    private static bool IsValidJsonArray(string json)
    {
        try
        {
            using var doc = JsonDocument.Parse(json);
            return doc.RootElement.ValueKind == JsonValueKind.Array;
        }
        catch (JsonException)
        {
            return false;
        }
    }

    private static string? FirstTokenBeforeSeparator(string value)
    {
        var idx = value.IndexOf(" · ", StringComparison.Ordinal);
        return (idx >= 0 ? value[..idx] : value).Trim();
    }

    private static string? FirstNonEmpty(params string?[] values)
    {
        foreach (var v in values)
        {
            if (!string.IsNullOrWhiteSpace(v))
            {
                return v.Trim();
            }
        }

        return null;
    }

    private static string? NullIfBlank(string? s)
        => string.IsNullOrWhiteSpace(s) ? null : s.Trim();
}
