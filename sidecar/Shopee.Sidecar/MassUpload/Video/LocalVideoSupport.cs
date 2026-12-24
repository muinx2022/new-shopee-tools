using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace Shopee.Core.Harvest;

/// <summary>Atomic file I/O and shared JSON options for local media metadata and video staging.</summary>
public static class LocalMediaIo
{
    private static readonly UTF8Encoding Utf8NoBom = new(false);

    public static string TempNameOf(string path) => $"{path}.{Guid.NewGuid():N}.tmp";

    public static void WriteAtomicText(string path, string text) => WriteAtomic(path, Utf8NoBom.GetBytes(text));

    public static void WriteAtomic(string path, byte[] bytes)
    {
        var dir = Path.GetDirectoryName(Path.GetFullPath(path));
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
        var tmp = TempNameOf(path);
        try
        {
            File.WriteAllBytes(tmp, bytes);
            MoveOver(tmp, path);
        }
        catch
        {
            try { File.Delete(tmp); } catch { }
            throw;
        }
    }

    public static void MoveOver(string tmp, string path)
    {
        for (var attempt = 0; ; attempt++)
        {
            try { File.Move(tmp, path, overwrite: true); return; }
            catch (Exception ex) when ((ex is IOException or UnauthorizedAccessException) && attempt < 3)
            {
                Thread.Sleep(80);
            }
        }
    }

    public static string Md5Hex(ReadOnlySpan<byte> bytes) => Convert.ToHexString(MD5.HashData(bytes)).ToLowerInvariant();

    public static ReadOnlySpan<byte> WithoutBom(byte[] bytes) =>
        bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF ? bytes.AsSpan(3) : bytes;

    public static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        WriteIndented = true,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    public static readonly JsonSerializerOptions CompactJsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };
}

/// <summary>Shopee image and video identifier normalization helpers.</summary>
public static class LocalMediaIds
{
    public static bool IsValidImageId(string? id)
    {
        if (id is null || id.Length < 8 || id.Length > 128) return false;
        if (!char.IsAsciiLetterOrDigit(id[0])) return false;
        foreach (var c in id) if (!(char.IsAsciiLetterOrDigit(c) || c == '_' || c == '-')) return false;
        return true;
    }

    public static string? VideoKey(string? id)
    {
        if (string.IsNullOrWhiteSpace(id)) return null;
        var s = id.Trim();
        var cut = s.IndexOfAny(['?', '#']);
        if (cut >= 0) s = s[..cut];
        s = s[(s.LastIndexOf('/') + 1)..];
        var dot = s.IndexOf('.');
        if (dot >= 0) s = s[..dot];
        return s.Length == 0 ? null : s.ToLowerInvariant();
    }

    public static bool? SameVideoId(string? a, string? b)
    {
        var ka = VideoKey(a);
        var kb = VideoKey(b);
        if (ka is null || kb is null) return null;
        return ka == kb;
    }

    public static string VideoLinkSignature(string? url)
    {
        if (string.IsNullOrWhiteSpace(url)) return "";
        var s = url.Trim();
        var cut = s.IndexOfAny(['?', '#']);
        if (cut >= 0) s = s[..cut];
        return (Uri.TryCreate(s, UriKind.Absolute, out var u) ? u.AbsolutePath : s).ToLowerInvariant();
    }
}

/// <summary>Local directory layout for Harvest images and videos.</summary>
public sealed record LocalMediaSettings(string ImagesDir, string VideosDir)
{
    public const string DefaultImagesDir = @"D:\shopee-images";
    public const string DefaultVideosDir = @"D:\shopee-videos";

    public static LocalMediaSettings Default { get; } = new(DefaultImagesDir, DefaultVideosDir);

    public string ImageDirOf(long itemId) => Path.Combine(ImagesDir, itemId.ToString(CultureInfo.InvariantCulture));

    public string VideoFileOf(long itemId) => Path.Combine(VideosDir, itemId.ToString(CultureInfo.InvariantCulture) + ".mp4");

    public string VideoMetaOf(long itemId) => Path.Combine(VideosDir, itemId.ToString(CultureInfo.InvariantCulture) + ".json");

    public string VideoNoneOf(long itemId) => Path.Combine(VideosDir, itemId.ToString(CultureInfo.InvariantCulture) + ".none.json");
}

/// <summary>Metadata file <c>&lt;itemId&gt;.json</c> stored beside <c>&lt;itemId&gt;.mp4</c>.</summary>
public sealed record VideoMeta(
    int Version,
    long ItemId,
    string SavedAt,
    string SourceUrl,
    string? ShopeeVideoId,
    double? DurationSec,
    long Bytes,
    string Md5,
    string ContentType,
    bool WithinShopeeLimits,
    string? Reason)
{
    public const int CurrentVersion = 1;

    public static VideoMeta? TryRead(string path, long itemId)
    {
        try
        {
            if (!File.Exists(path)) return null;
            var m = JsonSerializer.Deserialize<VideoMeta>(File.ReadAllText(path, Encoding.UTF8), LocalMediaIo.JsonOptions);
            return m is { Version: CurrentVersion } && m.ItemId == itemId ? m : null;
        }
        catch
        {
            return null;
        }
    }

    public static VideoMeta? TryReadComplete(LocalMediaSettings settings, long itemId, string? expectedVideoId = null)
    {
        var meta = TryRead(settings.VideoMetaOf(itemId), itemId);
        if (meta is null) return null;
        if (LocalMediaIds.VideoKey(expectedVideoId) is not null && LocalMediaIds.SameVideoId(meta.ShopeeVideoId, expectedVideoId) != true)
            return null;
        try
        {
            var fi = new FileInfo(settings.VideoFileOf(itemId));
            return fi.Exists && fi.Length == meta.Bytes ? meta : null;
        }
        catch
        {
            return null;
        }
    }
}

/// <summary>Marker file <c>&lt;itemId&gt;.none.json</c> indicating the source product has no usable video.</summary>
public sealed record VideoNone(
    int Version,
    long ItemId,
    string Reason,
    string? ShopeeVideoId,
    string At,
    string? ReasonCode = null,
    IReadOnlyList<string>? TriedLinks = null)
{
    public const int CurrentVersion = 1;

    public static VideoNone? TryRead(LocalMediaSettings settings, long itemId)
    {
        try
        {
            var path = settings.VideoNoneOf(itemId);
            if (!File.Exists(path)) return null;
            var m = JsonSerializer.Deserialize<VideoNone>(File.ReadAllText(path, Encoding.UTF8), LocalMediaIo.JsonOptions);
            return m is { Version: CurrentVersion } && m.ItemId == itemId ? m : null;
        }
        catch
        {
            return null;
        }
    }

    public static void Write(
        LocalMediaSettings settings,
        long itemId,
        string reason,
        string? shopeeVideoId,
        DateTimeOffset now,
        string? reasonCode = null,
        IReadOnlyList<string>? triedLinks = null) =>
        LocalMediaIo.WriteAtomicText(
            settings.VideoNoneOf(itemId),
            JsonSerializer.Serialize(
                new VideoNone(CurrentVersion, itemId, reason, shopeeVideoId, now.UtcDateTime.ToString("o"), reasonCode, triedLinks),
                LocalMediaIo.JsonOptions));

    public static void Remove(LocalMediaSettings settings, long itemId)
    {
        try { File.Delete(settings.VideoNoneOf(itemId)); } catch (DirectoryNotFoundException) { }
    }
}

/// <summary>Machine-readable reason codes stored in <c>&lt;itemId&gt;.none.json</c>.</summary>
public static class VideoNoneReason
{
    public const string NoVideo = "noVideo";
    public const string NoLink = "noLink";
    public const string HostDenied = "hostDenied";
    public const string CdnGone = "cdnGone";
    public const string TooLarge = "tooLarge";
    public const string Attempts = "attempts";

    public static bool IsDefinitive(string? code) => code is NoVideo or NoLink or CdnGone or TooLarge;
}

/// <summary>Shopee seller video constraints (MP4, 10–60s, ≤ 30 MB).</summary>
public static class ShopeeVideoLimits
{
    public const int MinSeconds = 10;
    public const int MaxSeconds = 60;
    public const long MaxBytes = 30L * 1024 * 1024;

    public static bool LooksLikeMp4(ReadOnlySpan<byte> head) => head.Length >= 12 && head.Slice(4, 4).SequenceEqual("ftyp"u8);

    private static string Seconds(double s) => s.ToString("0.###", CultureInfo.InvariantCulture).Replace('.', ',');

    public static (bool Within, string? Reason) Evaluate(bool isMp4, double? durationSec, long bytes)
    {
        var why = new List<string>();
        if (!isMp4) why.Add("không phải MP4");
        if (durationSec is null) why.Add("không rõ thời lượng");
        else if (durationSec < MinSeconds) why.Add($"thời lượng {Seconds(durationSec.Value)} giây < {MinSeconds} giây");
        else if (durationSec > MaxSeconds) why.Add($"thời lượng {Seconds(durationSec.Value)} giây > {MaxSeconds} giây");
        if (bytes > MaxBytes) why.Add($"dung lượng {bytes / 1024d / 1024:0.0} MB > {MaxBytes / 1024 / 1024} MB".Replace('.', ','));
        return why.Count == 0 ? (true, null) : (false, string.Join("; ", why));
    }
}

/// <summary>Default timeout constants matching <c>Shopee.Core.Harvest.HubMediaPort</c>.</summary>
public static class HubMediaPort
{
    public static readonly TimeSpan MetaIdleTimeout = TimeSpan.FromSeconds(10);
    public static readonly TimeSpan MetaTotalTimeout = TimeSpan.FromSeconds(20);
}

/// <summary>Parsed Harvest video entry name from the Hub <c>/files</c> manifest.</summary>
public sealed record HarvestVideoName(long ItemId, string Md5, string? MetaSha12)
{
    public bool IsMeta => MetaSha12 is not null;
}

/// <summary>Content-addressed Hub video file naming and validation contract.</summary>
public static class HubVideoFiles
{
    private static readonly Regex Mp4Pattern = new(
        @"^videos/hv-(?<id>[0-9]{1,18})-(?<md5>[0-9a-f]{32})\.mp4$",
        RegexOptions.CultureInvariant | RegexOptions.Compiled);

    private static readonly Regex MetaPattern = new(
        @"^videos/hv-(?<id>[0-9]{1,18})-(?<md5>[0-9a-f]{32})-(?<sha>[0-9a-f]{12})\.meta\.mp4$",
        RegexOptions.CultureInvariant | RegexOptions.Compiled);

    private static string Id(long itemId) => itemId.ToString(CultureInfo.InvariantCulture);

    private static string Hex(string md5) => md5.Trim().ToLowerInvariant();

    public static string Mp4Name(long itemId, string md5) => $"videos/hv-{Id(itemId)}-{Hex(md5)}.mp4";

    public static string MetaName(long itemId, string md5, string metaSha12) =>
        $"videos/hv-{Id(itemId)}-{Hex(md5)}-{metaSha12.Trim().ToLowerInvariant()}.meta.mp4";

    public static string MetaName(long itemId, string md5, byte[] metaBytes) => MetaName(itemId, md5, MetaSha12(metaBytes));

    public static string MetaSha12(byte[] metaBytes) => Convert.ToHexString(SHA256.HashData(metaBytes))[..12].ToLowerInvariant();

    public static bool TryParse(string? name, out HarvestVideoName parsed)
    {
        parsed = null!;
        if (string.IsNullOrEmpty(name)) return false;
        var m = MetaPattern.Match(name);
        var isMeta = m.Success;
        if (!isMeta) m = Mp4Pattern.Match(name);
        if (!m.Success) return false;
        if (!long.TryParse(m.Groups["id"].Value, NumberStyles.None, CultureInfo.InvariantCulture, out var id) || id <= 0) return false;
        parsed = new HarvestVideoName(id, m.Groups["md5"].Value, isMeta ? m.Groups["sha"].Value : null);
        return true;
    }

    public static bool IsHarvestName(string? name) => TryParse(name, out _);

    public const int MetaMaxBytes = 1024 * 1024;

    public static VideoMeta? ParseHubMeta(long itemId, HarvestVideoName name, byte[] bytes)
    {
        VideoMeta? meta;
        try { meta = JsonSerializer.Deserialize<VideoMeta>(LocalMediaIo.WithoutBom(bytes), LocalMediaIo.JsonOptions); }
        catch (JsonException) { return null; }
        if (!string.Equals(MetaSha12(bytes), name.MetaSha12, StringComparison.Ordinal)
            || meta is not { Version: VideoMeta.CurrentVersion }
            || meta.ItemId != itemId
            || meta.Bytes is < 1 or > ShopeeVideoLimits.MaxBytes
            || !IsMd5Hex(meta.Md5)
            || !string.Equals(meta.Md5, name.Md5, StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }
        return meta;
    }

    public static bool IsMd5Hex(string? s) => s is { Length: 32 } && s.All(Uri.IsHexDigit);

    public static DateTimeOffset? ParseSavedAt(string? s) =>
        DateTimeOffset.TryParse(s, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var t) ? t : null;
}

/// <summary>Extracts <c>product_images.video.vid ?? video_id</c> from raw PDP JSON without full PDP parsing.</summary>
public static class LocalVideoJson
{
    public static string? ExtractCurrentVideoIdFromRawJson(string? rawJson)
    {
        if (string.IsNullOrWhiteSpace(rawJson)) return null;
        try
        {
            using var doc = JsonDocument.Parse(rawJson, new JsonDocumentOptions { MaxDepth = HarvestPayloadCleaner.MaxDepth });
            var data = doc.RootElement.ValueKind == JsonValueKind.Object
                && doc.RootElement.TryGetProperty("data", out var d)
                && d.ValueKind == JsonValueKind.Object
                ? d
                : doc.RootElement;

            if (data.ValueKind != JsonValueKind.Object
                || !data.TryGetProperty("product_images", out var pi)
                || pi.ValueKind != JsonValueKind.Object
                || !pi.TryGetProperty("video", out var video)
                || video.ValueKind != JsonValueKind.Object)
            {
                return null;
            }

            return ReadNonEmptyString(video, "vid") ?? ReadNonEmptyString(video, "video_id");
        }
        catch (JsonException)
        {
            return null;
        }
        catch (ArgumentException)
        {
            return null;
        }
    }

    private static string? ReadNonEmptyString(JsonElement obj, string name) =>
        obj.TryGetProperty(name, out var v)
        && v.ValueKind == JsonValueKind.String
        && v.GetString() is { Length: > 0 } s
            ? s
            : null;
}
