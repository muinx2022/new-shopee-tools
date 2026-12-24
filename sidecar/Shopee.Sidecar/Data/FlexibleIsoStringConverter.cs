using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Shopee.Sidecar.Data;

/// <summary>
/// Deserializes timestamp strings or unix epoch numbers (seconds or milliseconds) into
/// normalized UTC ISO-8601 strings (<c>"O"</c>), returning <c>null</c> for empty or invalid values.
/// </summary>
public sealed class FlexibleIsoStringConverter : JsonConverter<string?>
{
    private const long MinUnixMs = 946_684_800_000L;   // 2000-01-01T00:00:00Z
    private const long MaxUnixMs = 4_102_444_800_000L; // 2100-01-01T00:00:00Z

    public override string? Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        switch (reader.TokenType)
        {
            case JsonTokenType.Null:
                return null;

            case JsonTokenType.String:
            {
                var raw = reader.GetString();
                if (string.IsNullOrWhiteSpace(raw))
                {
                    return null;
                }

                var trimmed = raw.Trim();
                if (DateTimeOffset.TryParse(
                        trimmed,
                        CultureInfo.InvariantCulture,
                        DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal,
                        out var parsed))
                {
                    return parsed.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture);
                }

                if (double.TryParse(trimmed, NumberStyles.Float, CultureInfo.InvariantCulture, out var numericFromString))
                {
                    return TryFromUnixNumber(numericFromString)?.ToString("O", CultureInfo.InvariantCulture);
                }

                return null;
            }

            case JsonTokenType.Number:
                return reader.TryGetDouble(out var numeric)
                    ? TryFromUnixNumber(numeric)?.ToString("O", CultureInfo.InvariantCulture)
                    : null;

            case JsonTokenType.StartObject:
            case JsonTokenType.StartArray:
                reader.Skip();
                return null;

            default:
                return null;
        }
    }

    public override void Write(Utf8JsonWriter writer, string? value, JsonSerializerOptions options)
    {
        if (value is null)
        {
            writer.WriteNullValue();
            return;
        }

        writer.WriteStringValue(value);
    }

    private static DateTimeOffset? TryFromUnixNumber(double value)
    {
        if (!double.IsFinite(value) || value <= 0)
        {
            return null;
        }

        var msDouble = value < 1e11 ? value * 1000.0 : value;
        if (msDouble < MinUnixMs || msDouble > MaxUnixMs)
        {
            return null;
        }

        var ms = (long)Math.Round(msDouble);
        return DateTimeOffset.FromUnixTimeMilliseconds(ms);
    }
}
