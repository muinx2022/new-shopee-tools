using System.Globalization;
using System.Text.Json;

namespace Shopee.Core.MassUpload;

public readonly record struct VariationStandardStats(int Converted, int Total);

public sealed class VariationStandard
{
    private const string ResourceName = "Shopee.Core.MassUpload.VariationStandard.json";

    private static readonly Lazy<VariationStandard> LazyDefault = new(LoadEmbedded);

    private sealed record Group(long Id, Dictionary<string, long?> Values, bool Convert);

    private readonly Dictionary<long, Dictionary<string, Group>> _byTop;

    private VariationStandard(Dictionary<long, Dictionary<string, Group>> byTop) => _byTop = byTop;

    public static VariationStandard Default => LazyDefault.Value;
    public static VariationStandard Empty { get; } = new([]);

    public bool Covers(long topCategoryId) => _byTop.ContainsKey(topCategoryId);

    public VariationStandardStats Apply(long topCategoryId, List<string> tierNames, List<List<string>> optionNames)
    {
        var total = optionNames.Sum(o => o.Count);
        if (!_byTop.TryGetValue(topCategoryId, out var groups)) return new VariationStandardStats(0, total);
        var converted = 0;
        var usedGroups = new HashSet<long>();
        for (var t = 0; t < tierNames.Count && t < optionNames.Count; t++)
        {
            if (!groups.TryGetValue(Key(tierNames[t]), out var group) || !group.Convert || usedGroups.Contains(group.Id)) continue;
            var options = optionNames[t];
            var codes = options.Select(o => group.Values.TryGetValue(Key(o), out var id) ? id : null).ToList();
            var dupCodes = codes.Where(c => c is not null).GroupBy(c => c).Where(g => g.Count() > 1).Select(g => g.Key).ToHashSet();
            for (var i = 0; i < codes.Count; i++)
                if (codes[i] is { } c && dupCodes.Contains(c)) codes[i] = null;
            var keptTexts = options.Where((_, i) => codes[i] is null).Select(Key).ToHashSet(StringComparer.Ordinal);
            var inGroup = 0;
            for (var i = 0; i < codes.Count; i++)
            {
                if (codes[i] is not { } c || keptTexts.Contains(Key(Code(c)))) continue;
                options[i] = Code(c);
                inGroup++;
            }
            if (inGroup == 0) continue;
            tierNames[t] = Code(group.Id);
            usedGroups.Add(group.Id);
            converted += inGroup;
        }
        return new VariationStandardStats(converted, total);
    }

    internal static string Key(string? s) =>
        string.Join(' ', MassUploadText.Clean(s ?? "").Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries)).ToLowerInvariant();

    private static string Code(long id) => id.ToString(CultureInfo.InvariantCulture);

    public static VariationStandard Load(Stream json)
    {
        try
        {
            using var doc = JsonDocument.Parse(json);
            var byTop = new Dictionary<long, Dictionary<string, Group>>();
            var roots = doc.RootElement.ValueKind == JsonValueKind.Array
                ? doc.RootElement.EnumerateArray().ToList()
                : [doc.RootElement];
            foreach (var root in roots)
            {
                var top = root.GetProperty("topCategory").GetInt64();
                if (!byTop.TryGetValue(top, out var groups)) byTop[top] = groups = new Dictionary<string, Group>(StringComparer.Ordinal);
                foreach (var g in root.GetProperty("groups").EnumerateArray())
                {
                    var name = g.GetProperty("name").GetString() ?? throw new FormatException("nhóm thiếu tên");
                    var values = new Dictionary<string, long?>(StringComparer.Ordinal);
                    foreach (var v in g.GetProperty("values").EnumerateArray())
                    {
                        var key = Key(v[1].GetString());
                        var id = v[2].GetInt64();
                        if (key.Length == 0) continue;
                        values[key] = values.TryGetValue(key, out var old) && old != id ? null : id;
                    }
                    var convert = !(g.TryGetProperty("convert", out var cv) && cv.ValueKind == JsonValueKind.False);
                    groups[Key(name)] = new Group(g.GetProperty("id").GetInt64(), values, convert);
                }
            }
            return new VariationStandard(byTop);
        }
        catch (Exception ex) when (ex is JsonException or InvalidOperationException or KeyNotFoundException or IndexOutOfRangeException)
        {
            throw new FormatException("Danh sách phân loại chuẩn sai dạng: " + ex.Message, ex);
        }
    }

    private static VariationStandard LoadEmbedded()
    {
        using var s = typeof(VariationStandard).Assembly.GetManifestResourceStream(ResourceName)
                      ?? throw new InvalidOperationException("Thiếu tài nguyên nhúng " + ResourceName);
        return Load(s);
    }
}
