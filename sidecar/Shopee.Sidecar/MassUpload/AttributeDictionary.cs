using System.Text.Json;
using System.Text.RegularExpressions;

namespace Shopee.Core.MassUpload;

public sealed class AttributeDictionary
{
    private const string ResourceName = "Shopee.Core.MassUpload.AttributeDictionary.json";
    private const string TreeResourceName = "Shopee.Core.MassUpload.AttributeTree.vi.json";

    private const long OriginAttrId = 100037;
    private const long WrongOriginValueId = 175;
    private const string WrongOriginEn = "Europe & America";

    private static readonly HashSet<string> JunkNames = new(StringComparer.OrdinalIgnoreCase) { "nan", "null", "undefined" };
    private static readonly Lazy<AttributeDictionary> LazyDefault = new(LoadEmbedded);

    private sealed record Source(
        Dictionary<long, Dictionary<string, string>> Values,
        Dictionary<long, Dictionary<long, string>> Ids,
        List<(HashSet<long> AttrIds, Regex Match, string Replace)> Patterns,
        bool Generated);

    private readonly List<Source> _sources;

    public static AttributeDictionary Default => LazyDefault.Value;
    public static AttributeDictionary Empty { get; } = new([]);

    private AttributeDictionary(List<Source> sources) => _sources = sources;

    public bool TryTranslate(long attrId, string englishValue, out string vietnamese) =>
        TryTranslate(attrId, englishValue, out vietnamese, out _);

    public bool TryTranslate(long attrId, string englishValue, out string vietnamese, out bool fromTree)
    {
        var key = (englishValue ?? "").Trim();
        vietnamese = "";
        fromTree = false;
        if (key.Length == 0) return false;
        foreach (var s in _sources)
        {
            if (s.Values.TryGetValue(attrId, out var map) && map.TryGetValue(key, out var vn))
            {
                vietnamese = vn;
                fromTree = s.Generated;
                return true;
            }
            foreach (var (ids, match, replace) in s.Patterns)
            {
                if (ids.Count > 0 && !ids.Contains(attrId)) continue;
                if (!match.IsMatch(key)) continue;
                vietnamese = match.Replace(key, replace);
                fromTree = s.Generated;
                return true;
            }
        }
        return false;
    }

    public bool TryTranslateById(long attrId, long valId, out string vietnamese) =>
        TryTranslateById(attrId, valId, out vietnamese, out _);

    public bool TryTranslateById(long attrId, long valId, out string vietnamese, out bool fromTree)
    {
        vietnamese = "";
        fromTree = false;
        if (valId == 0) return false;
        foreach (var s in _sources)
            if (s.Ids.TryGetValue(attrId, out var map) && map.TryGetValue(valId, out var vn))
            {
                vietnamese = vn;
                fromTree = s.Generated;
                return true;
            }
        return false;
    }

    public static AttributeDictionary Merge(AttributeDictionary preferred, AttributeDictionary supplement) =>
        new(preferred._sources.Concat(supplement._sources.Select(s => s with { Patterns = [] })).ToList());

    public static AttributeDictionary Load(Stream json) => new([Parse(json, generated: false)]);
    public static AttributeDictionary LoadGenerated(Stream json) => new([Parse(json, generated: true)]);

    private static string? CleanGenerated(string vn)
    {
        var s = Regex.Replace(vn.Trim(), @"\s+", " ");
        return s.Length == 0 || JunkNames.Contains(s) ? null : s;
    }

    private static Source Parse(Stream json, bool generated)
    {
        try
        {
            using var doc = JsonDocument.Parse(json);
            var values = new Dictionary<long, Dictionary<string, string>>();
            var idMaps = new Dictionary<long, Dictionary<long, string>>();
            if (doc.RootElement.TryGetProperty("attributes", out var attrs) && attrs.ValueKind == JsonValueKind.Object)
                foreach (var a in attrs.EnumerateObject())
                {
                    if (!long.TryParse(a.Name, out var id)) throw new FormatException("mã thuộc tính không phải số: " + a.Name);
                    var pairs = new List<(string En, string Vn)>();
                    if (a.Value.TryGetProperty("values", out var vs) && vs.ValueKind == JsonValueKind.Object)
                        foreach (var v in vs.EnumerateObject())
                            pairs.Add((v.Name.Trim(), v.Value.GetString() ?? throw new FormatException($"giá trị rỗng ở {a.Name}/{v.Name}")));
                    var byId = new List<(long ValId, string Vn)>();
                    if (a.Value.TryGetProperty("ids", out var idMap) && idMap.ValueKind == JsonValueKind.Object)
                        foreach (var v in idMap.EnumerateObject())
                        {
                            if (!long.TryParse(v.Name, out var valId)) throw new FormatException($"value_id không phải số: {a.Name}/{v.Name}");
                            byId.Add((valId, v.Value.GetString() ?? throw new FormatException($"giá trị rỗng ở {a.Name}/{v.Name}")));
                        }
                    if (generated) (pairs, byId) = Sanitize(id, pairs, byId);

                    var map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                    foreach (var (en, vn) in pairs) map[en] = vn;
                    values[id] = map;
                    if (idMap.ValueKind == JsonValueKind.Object) idMaps[id] = byId.ToDictionary(x => x.ValId, x => x.Vn);
                }

            var patterns = new List<(HashSet<long>, Regex, string)>();
            if (doc.RootElement.TryGetProperty("patterns", out var ps) && ps.ValueKind == JsonValueKind.Array)
                foreach (var p in ps.EnumerateArray())
                {
                    var ids = new HashSet<long>();
                    if (p.TryGetProperty("attrIds", out var ai) && ai.ValueKind == JsonValueKind.Array)
                        foreach (var x in ai.EnumerateArray()) ids.Add(x.GetInt64());
                    var match = p.GetProperty("match").GetString() ?? throw new FormatException("luật mẫu thiếu match");
                    var replace = p.GetProperty("replace").GetString() ?? throw new FormatException("luật mẫu thiếu replace");
                    patterns.Add((ids, new Regex(match, RegexOptions.IgnoreCase | RegexOptions.CultureInvariant,
                        TimeSpan.FromMilliseconds(200)), replace));
                }
            return new Source(values, idMaps, patterns, generated);
        }
        catch (Exception ex) when (ex is JsonException or InvalidOperationException or KeyNotFoundException or ArgumentException)
        {
            throw new FormatException("Từ điển thuộc tính sai dạng: " + ex.Message, ex);
        }
    }

    private static (List<(string En, string Vn)>, List<(long ValId, string Vn)>) Sanitize(
        long attrId,
        List<(string En, string Vn)> pairs,
        List<(long ValId, string Vn)> byId)
    {
        var cleanPairs = pairs.Select(p => (p.En, Vn: CleanGenerated(p.Vn))).Where(p => p.Vn is not null)
            .Select(p => (p.En, Vn: p.Vn!)).ToList();
        var cleanIds = byId.Select(p => (p.ValId, Vn: CleanGenerated(p.Vn))).Where(p => p.Vn is not null)
            .Select(p => (p.ValId, Vn: p.Vn!)).ToList();

        if (attrId == OriginAttrId)
        {
            cleanIds = cleanIds.Where(p => p.ValId != WrongOriginValueId).ToList();
            cleanPairs = cleanPairs.Where(p => !string.Equals(p.En, WrongOriginEn, StringComparison.OrdinalIgnoreCase)).ToList();
        }

        var conflicting = cleanPairs.GroupBy(p => p.En, StringComparer.OrdinalIgnoreCase)
            .Where(g => g.Select(p => p.Vn).Distinct(StringComparer.Ordinal).Count() > 1)
            .Select(g => g.Key).ToHashSet(StringComparer.OrdinalIgnoreCase);
        cleanPairs = cleanPairs.Where(p => !conflicting.Contains(p.En)).ToList();
        return (cleanPairs, cleanIds);
    }

    private static AttributeDictionary LoadEmbedded() =>
        Merge(LoadResource(ResourceName, generated: false), LoadResource(TreeResourceName, generated: true));

    private static AttributeDictionary LoadResource(string name, bool generated)
    {
        using var s = typeof(AttributeDictionary).Assembly.GetManifestResourceStream(name)
                      ?? throw new InvalidOperationException("Thiếu tài nguyên nhúng " + name);
        return generated ? LoadGenerated(s) : Load(s);
    }
}
