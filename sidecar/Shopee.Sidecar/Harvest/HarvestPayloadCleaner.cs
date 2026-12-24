using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Shopee.Core.Harvest;

/// <summary>
/// Deterministic rejection for a single harvested product payload (invalid JSON, missing data.item,
/// duplicate keys, depth > MaxDepth). Callers record a row-level failure and continue.
/// </summary>
public sealed class HarvestItemRejectedException : Exception
{
    public HarvestItemRejectedException(string message, Exception? inner = null) : base(message, inner) { }
}

/// <summary>
/// Cleans raw Shopee <c>get_pc</c> PDP JSON before saving to outbox, hashing, or pushing to Hub:
/// strips <c>\u0000</c> and lone UTF-16 surrogates, redacts <c>data.account</c>, keeps only
/// <c>shipping_fee_info.ship_from_location</c> under <c>data.product_shipping</c>, removes volatile
/// viewer-dependent blocks, and rejects duplicate keys anywhere in the payload.
/// </summary>
public static class HarvestPayloadCleaner
{
    public const int MaxDepth = 64;

    private static readonly JsonSerializerOptions WriteOptions = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        WriteIndented = false,
        MaxDepth = MaxDepth,
    };

    private static readonly JsonNodeOptions NodeOptions = new() { PropertyNameCaseInsensitive = false };
    private static readonly JsonDocumentOptions DocOptions = new() { MaxDepth = MaxDepth };

    public static string Clean(string json)
    {
        try
        {
            var text = StripInvalidJsonText(json ?? "");
            using (var doc = JsonDocument.Parse(text, DocOptions))
                RejectDuplicateKeys(doc.RootElement);
            var root = JsonNode.Parse(text, NodeOptions, DocOptions);
            if (root is not JsonObject obj || obj["data"] is not JsonObject data || data["item"] is not JsonObject)
                throw new HarvestItemRejectedException("JSON PDP thiếu data.item");

            if (data.ContainsKey("account")) data["account"] = new JsonObject();
            data.Remove("shop_vouchers");
            data.Remove("top_banner");
            data.Remove("coin_info");
            data.Remove("price_breakdown");
            data.Remove("button_group");
            if (data["product_price"] is JsonObject price)
            {
                price.Remove("final_price_info");
                price.Remove("final_price_vouchers");
            }
            if (data["product_review"] is JsonObject review) review.Remove("liked");
            if (data.ContainsKey("product_shipping"))
                data["product_shipping"] = KeepShipFrom(data["product_shipping"]);
            return obj.ToJsonString(WriteOptions);
        }
        catch (HarvestItemRejectedException) { throw; }
        catch (Exception ex) when (ex is JsonException or ArgumentException or InvalidOperationException)
        {
            throw new HarvestItemRejectedException("JSON PDP không xử lý được: " + ex.Message, ex);
        }
    }

    private static void RejectDuplicateKeys(JsonElement e)
    {
        switch (e.ValueKind)
        {
            case JsonValueKind.Object:
                var seen = new HashSet<string>(StringComparer.Ordinal);
                foreach (var p in e.EnumerateObject())
                {
                    if (!seen.Add(p.Name)) throw new HarvestItemRejectedException($"JSON PDP có khoá trùng \"{p.Name}\"");
                    RejectDuplicateKeys(p.Value);
                }
                break;
            case JsonValueKind.Array:
                foreach (var v in e.EnumerateArray()) RejectDuplicateKeys(v);
                break;
        }
    }

    private static JsonNode? KeepShipFrom(JsonNode? shipping)
    {
        if (shipping is not JsonObject s) return null;
        var kept = new JsonObject();
        if (s["shipping_fee_info"] is JsonObject fee && fee.TryGetPropertyValue("ship_from_location", out var from))
            kept["shipping_fee_info"] = new JsonObject { ["ship_from_location"] = from?.DeepClone() };
        return kept;
    }

    public static string Hash(string cleanJson) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(cleanJson))).ToLowerInvariant();

    public static string StripInvalidText(string? s)
    {
        if (string.IsNullOrEmpty(s)) return s ?? "";
        StringBuilder? sb = null;
        for (var i = 0; i < s.Length; i++)
        {
            var c = s[i];
            var bad = c == '\0'
                      || (char.IsHighSurrogate(c) && (i + 1 >= s.Length || !char.IsLowSurrogate(s[i + 1])))
                      || (char.IsLowSurrogate(c) && (i == 0 || !char.IsHighSurrogate(s[i - 1])));
            if (bad) { sb ??= new StringBuilder(s, 0, i, s.Length); continue; }
            sb?.Append(c);
        }
        return sb?.ToString() ?? s;
    }

    internal static string StripInvalidJsonText(string json)
    {
        var s = StripInvalidText(json);
        if (s.IndexOf("\\u", StringComparison.OrdinalIgnoreCase) < 0) return s;
        var sb = new StringBuilder(s.Length);
        var inString = false;
        var i = 0;
        while (i < s.Length)
        {
            var c = s[i];
            if (!inString)
            {
                if (c == '"') inString = true;
                sb.Append(c);
                i++;
                continue;
            }
            if (c == '"') { inString = false; sb.Append(c); i++; continue; }
            if (c != '\\' || i + 1 >= s.Length) { sb.Append(c); i++; continue; }
            if (s[i + 1] != 'u' || !TryHex4(s, i + 2, out var code))
            {
                sb.Append(c).Append(s[i + 1]);
                i += 2;
                continue;
            }
            if (code == 0) { i += 6; continue; }
            if (code is >= 0xD800 and <= 0xDBFF)
            {
                if (i + 7 < s.Length && s[i + 6] == '\\' && s[i + 7] == 'u' && TryHex4(s, i + 8, out var low)
                    && low is >= 0xDC00 and <= 0xDFFF)
                {
                    sb.Append(s, i, 12);
                    i += 12;
                }
                else i += 6;
                continue;
            }
            if (code is >= 0xDC00 and <= 0xDFFF) { i += 6; continue; }
            sb.Append(s, i, 6);
            i += 6;
        }
        return sb.ToString();
    }

    private static bool TryHex4(string s, int start, out int value)
    {
        value = 0;
        if (start + 4 > s.Length) return false;
        for (var k = 0; k < 4; k++)
        {
            var h = s[start + k];
            int d = h switch
            {
                >= '0' and <= '9' => h - '0',
                >= 'a' and <= 'f' => h - 'a' + 10,
                >= 'A' and <= 'F' => h - 'A' + 10,
                _ => -1,
            };
            if (d < 0) return false;
            value = value * 16 + d;
        }
        return true;
    }
}
