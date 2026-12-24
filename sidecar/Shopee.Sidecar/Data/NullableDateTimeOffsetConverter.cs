using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Shopee.Sidecar.Data;

/// <summary>
/// Deserializes nullable <see cref="DateTimeOffset"/> values defensively from JS payloads.
/// Accepts ISO-8601 strings or unix timestamps (seconds or milliseconds) and returns <c>null</c>
/// for empty, malformed, or out-of-range values instead of failing the entire sync snapshot.
/// </summary>
public sealed class NullableDateTimeOffsetConverter : JsonConverter<DateTimeOffset?>
{
    private const long MinUnixMs = 946_684_800_000L;   // 2000-01-01T00:00:00Z
    private const long MaxUnixMs = 4_102_444_800_000L; // 2100-01-01T00:00:00Z

    public override DateTimeOffset? Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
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

                if (DateTimeOffset.TryParse(
                        raw.Trim(),
                        CultureInfo.InvariantCulture,
                        DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal,
                        out var parsed))
                {
                    return parsed;
                }

                if (double.TryParse(raw.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out var numericFromString))
                {
                    return TryFromUnixNumber(numericFromString);
                }

                return null;
            }

            case JsonTokenType.Number:
                return reader.TryGetDouble(out var numeric) ? TryFromUnixNumber(numeric) : null;

            case JsonTokenType.StartObject:
            case JsonTokenType.StartArray:
                reader.Skip();
                return null;

            default:
                return null;
        }
    }

    public override void Write(Utf8JsonWriter writer, DateTimeOffset? value, JsonSerializerOptions options)
    {
        if (value is null)
        {
            writer.WriteNullValue();
            return;
        }

        writer.WriteStringValue(value.Value.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture));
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
