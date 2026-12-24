using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using Shopee.Core.Harvest;

namespace Shopee.Sidecar.Harvest;

public sealed record ImageSlot(string Kind, int Index, string Id, string? InvalidReason = null)
{
    public const string KindProduct = "product";
    public const string KindVariation = "variation";

    public string BaseName => Kind == KindProduct ? $"p{Index:00}" : $"v1-{Index:00}";
}

public sealed record HarvestMediaPlan(
    long ItemId,
    IReadOnlyList<ImageSlot> Images,
    IReadOnlyList<string> VideoUrls,
    string? VideoId,
    double? DurationSec,
    bool VideoStateKnown = false)
{
    public const int ProductImagesPerItem = 12;

    [JsonIgnore] public bool HasVideo => VideoUrls.Count > 0 || VideoId is not null;

    [JsonIgnore] public bool NoVideoConfirmed => !HasVideo && VideoStateKnown;

    public static HarvestMediaPlan? FromJson(string? json)
    {
        if (string.IsNullOrWhiteSpace(json)) return null;
        ShopeePdpSummary summary;
        try { summary = ShopeePdpParser.Parse(json); }
        catch { return null; }

        try
        {
            using var doc = JsonDocument.Parse(json, new JsonDocumentOptions { MaxDepth = HarvestPayloadCleaner.MaxDepth });
            var data = doc.RootElement.TryGetProperty("data", out var d) && d.ValueKind == JsonValueKind.Object ? d : doc.RootElement;

            var slots = new List<ImageSlot>();
            var productIndex = 0;
            if (Obj(data, "product_images") is { } pi && pi.TryGetProperty("images", out var imgs) && imgs.ValueKind == JsonValueKind.Array)
            {
                foreach (var x in imgs.EnumerateArray())
                {
                    if (x.ValueKind != JsonValueKind.String || x.GetString() is not { Length: > 0 } id) continue;
                    if (productIndex >= ProductImagesPerItem) break;
                    slots.Add(Slot(ImageSlot.KindProduct, ++productIndex, id));
                }
            }

            if (Obj(data, "item") is { } item) slots.AddRange(VariationSlots(item));

            double? duration = null;
            string? videoId = null;
            if (Obj(data, "product_images") is { } pi2 && Obj(pi2, "video") is { } video)
            {
                if (video.TryGetProperty("duration", out var du) && du.ValueKind == JsonValueKind.Number && du.TryGetDouble(out var sec) && sec > 0)
                    duration = sec;
                videoId = Str(video, "vid") ?? Str(video, "video_id");
            }

            var videoIsNull = Obj(data, "product_images") is { } pi3
                              && pi3.TryGetProperty("video", out var vk)
                              && vk.ValueKind == JsonValueKind.Null;
            return new HarvestMediaPlan(summary.ItemId, slots, summary.VideoUrls, videoId, duration, productIndex > 0 && videoIsNull);
        }
        catch
        {
            return null;
        }
    }

    private static ImageSlot Slot(string kind, int index, string id) =>
        HarvestMediaSaver.IsValidImageId(id)
            ? new ImageSlot(kind, index, id)
            : new ImageSlot(kind, index, id, "mã ảnh không hợp lệ");

    private static IEnumerable<ImageSlot> VariationSlots(JsonElement item)
    {
        if (!item.TryGetProperty("tier_variations", out var tiers) || tiers.ValueKind != JsonValueKind.Array) yield break;
        var first = tiers.EnumerateArray().FirstOrDefault(t => t.ValueKind == JsonValueKind.Object);
        if (first.ValueKind != JsonValueKind.Object) yield break;

        var options = first.TryGetProperty("options", out var o) && o.ValueKind == JsonValueKind.Array
            ? o.EnumerateArray().Select(x => x.ValueKind == JsonValueKind.String ? Clean(x.GetString()) : "").ToList()
            : [];
        var tierCount = tiers.EnumerateArray().Count(t => t.ValueKind == JsonValueKind.Object);
        var name = Clean(Str(first, "name"));
        if (tierCount == 1 && string.IsNullOrWhiteSpace(name) && options.Count <= 1 && options.All(string.IsNullOrWhiteSpace)) yield break;

        if (!first.TryGetProperty("images", out var images) || images.ValueKind != JsonValueKind.Array) yield break;
        var list = images.EnumerateArray().ToList();
        for (var j = 0; j < options.Count && j < list.Count; j++)
        {
            if (list[j].ValueKind != JsonValueKind.String || list[j].GetString() is not { } id || string.IsNullOrWhiteSpace(id)) continue;
            yield return Slot(ImageSlot.KindVariation, j + 1, id);
        }
    }

    private static string Clean(string? s)
    {
        if (string.IsNullOrEmpty(s)) return "";
        var sb = new StringBuilder(s.Length);
        for (var i = 0; i < s.Length; i++)
        {
            var c = s[i];
            if (char.IsHighSurrogate(c)) { if (i + 1 < s.Length && char.IsLowSurrogate(s[i + 1])) { sb.Append(c).Append(s[i + 1]); i++; } continue; }
            if (char.IsLowSurrogate(c)) continue;
            if ((c < 0x20 && c != '\t' && c != '\n' && c != '\r') || c == '\uFFFD') continue;
            sb.Append(c);
        }
        return sb.ToString();
    }

    private static JsonElement? Obj(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Object ? v : null;

    private static string? Str(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String && v.GetString() is { Length: > 0 } s ? s : null;

    public bool SameMediaAs(HarvestMediaPlan other) =>
        ItemId == other.ItemId
        && Images.SequenceEqual(other.Images)
        && VideoUrls.SequenceEqual(other.VideoUrls)
        && VideoId == other.VideoId
        && DurationSec == other.DurationSec
        && VideoStateKnown == other.VideoStateKnown;
}

public sealed record HarvestMediaSaveResult(
    bool Saved,
    bool SkippedExisting,
    string? Path,
    string? ContentType,
    string? Error);

public static class HarvestMediaSaver
{
    private static readonly Regex ImageIdRule = new(
        @"^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$",
        RegexOptions.CultureInvariant | RegexOptions.Compiled);

    private static readonly Regex BaseNameRule = new(
        @"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$",
        RegexOptions.CultureInvariant | RegexOptions.Compiled);

    private static readonly byte[] PngSignature = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
    private static readonly string[] ImageExtensions = ["jpg", "png", "webp"];

    public static bool IsValidImageId(string? id) => id is not null && ImageIdRule.IsMatch(id);

    public static bool IsValidBaseName(string? baseName) => baseName is not null && BaseNameRule.IsMatch(baseName);

    public static (string Ext, string ContentType)? DetectImageFormat(ReadOnlySpan<byte> bytes)
    {
        if (bytes.Length >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF)
            return ("jpg", "image/jpeg");

        if (bytes.Length >= 8 && bytes[..8].SequenceEqual(PngSignature))
            return ("png", "image/png");

        if (bytes.Length >= 12
            && bytes[0] == (byte)'R' && bytes[1] == (byte)'I' && bytes[2] == (byte)'F' && bytes[3] == (byte)'F'
            && bytes[8] == (byte)'W' && bytes[9] == (byte)'E' && bytes[10] == (byte)'B' && bytes[11] == (byte)'P')
            return ("webp", "image/webp");

        return null;
    }

    public static string? FindExistingImage(string imagesDir, long itemId, string baseName)
    {
        if (string.IsNullOrWhiteSpace(imagesDir) || itemId <= 0 || !IsValidBaseName(baseName)) return null;
        var dir = Path.Combine(imagesDir, itemId.ToString(CultureInfo.InvariantCulture));
        if (!Directory.Exists(dir)) return null;

        Span<byte> head = stackalloc byte[12];
        foreach (var ext in ImageExtensions)
        {
            var path = Path.Combine(dir, $"{baseName}.{ext}");
            if (!File.Exists(path)) continue;
            try
            {
                var fi = new FileInfo(path);
                if (fi.Length < 12) continue;
                using var fs = File.OpenRead(path);
                var read = fs.Read(head);
                if (DetectImageFormat(head[..read]) is not null)
                    return path;
            }
            catch
            {
                // Treat unreadable file as missing so caller can overwrite cleanly.
            }
        }

        return null;
    }

    public static string? FindExistingVideo(string videosDir, long itemId)
    {
        if (string.IsNullOrWhiteSpace(videosDir) || itemId <= 0) return null;
        var path = Path.Combine(videosDir, $"{itemId.ToString(CultureInfo.InvariantCulture)}.mp4");
        if (!File.Exists(path)) return null;
        try
        {
            var fi = new FileInfo(path);
            if (fi.Length < 12) return null;
            Span<byte> head = stackalloc byte[12];
            using var fs = File.OpenRead(path);
            var read = fs.Read(head);
            return ShopeeVideoLimits.LooksLikeMp4(head[..read]) ? path : null;
        }
        catch
        {
            return null;
        }
    }

    public static HarvestMediaSaveResult SaveImage(
        string imagesDir,
        long itemId,
        string baseName,
        byte[] bytes,
        bool force = false)
    {
        if (string.IsNullOrWhiteSpace(imagesDir))
            return new HarvestMediaSaveResult(false, false, null, null, "localImagesDir is empty.");
        if (itemId <= 0)
            return new HarvestMediaSaveResult(false, false, null, null, "itemId must be > 0.");
        if (!IsValidBaseName(baseName))
            return new HarvestMediaSaveResult(false, false, null, null, $"Invalid baseName: '{baseName}'.");
        if (bytes is null || bytes.Length == 0)
            return new HarvestMediaSaveResult(false, false, null, null, "Image payload is empty.");

        if (!force && FindExistingImage(imagesDir, itemId, baseName) is { } existing)
            return new HarvestMediaSaveResult(false, true, existing, null, null);

        var detected = DetectImageFormat(bytes);
        if (detected is null)
            return new HarvestMediaSaveResult(false, false, null, null, "Unsupported image format (expected JPEG, PNG, or WebP).");

        var (ext, contentType) = detected.Value;
        var itemDir = Path.Combine(imagesDir, itemId.ToString(CultureInfo.InvariantCulture));
        var path = Path.Combine(itemDir, $"{baseName}.{ext}");

        try
        {
            LocalMediaIo.WriteAtomic(path, bytes);
            return new HarvestMediaSaveResult(true, false, path, contentType, null);
        }
        catch (Exception ex)
        {
            return new HarvestMediaSaveResult(false, false, null, contentType, ex.Message);
        }
    }

    public static HarvestMediaSaveResult SaveVideo(
        string videosDir,
        long itemId,
        byte[] bytes,
        string? sourceUrl = null,
        string? shopeeVideoId = null,
        double? durationSec = null,
        DateTimeOffset? savedAt = null,
        bool force = false)
    {
        if (string.IsNullOrWhiteSpace(videosDir))
            return new HarvestMediaSaveResult(false, false, null, null, "localVideosDir is empty.");
        if (itemId <= 0)
            return new HarvestMediaSaveResult(false, false, null, null, "itemId must be > 0.");
        if (bytes is null || bytes.Length == 0)
            return new HarvestMediaSaveResult(false, false, null, null, "Video payload is empty.");

        if (!force && FindExistingVideo(videosDir, itemId) is { } existing)
            return new HarvestMediaSaveResult(false, true, existing, "video/mp4", null);

        if (!ShopeeVideoLimits.LooksLikeMp4(bytes))
            return new HarvestMediaSaveResult(false, false, null, null, "Unsupported video format (expected MP4 ftyp).");

        var mediaSettings = new LocalMediaSettings("", videosDir);
        var videoPath = mediaSettings.VideoFileOf(itemId);
        try
        {
            LocalMediaIo.WriteAtomic(videoPath, bytes);
            if (!string.IsNullOrWhiteSpace(sourceUrl) || !string.IsNullOrWhiteSpace(shopeeVideoId))
            {
                var (within, reason) = ShopeeVideoLimits.Evaluate(true, durationSec, bytes.LongLength);
                var meta = new VideoMeta(
                    Version: VideoMeta.CurrentVersion,
                    ItemId: itemId,
                    SavedAt: (savedAt ?? DateTimeOffset.UtcNow).UtcDateTime.ToString("o"),
                    SourceUrl: sourceUrl ?? "",
                    ShopeeVideoId: shopeeVideoId,
                    DurationSec: durationSec,
                    Bytes: bytes.LongLength,
                    Md5: LocalMediaIo.Md5Hex(bytes),
                    ContentType: "video/mp4",
                    WithinShopeeLimits: within,
                    Reason: reason);
                LocalMediaIo.WriteAtomicText(
                    mediaSettings.VideoMetaOf(itemId),
                    JsonSerializer.Serialize(meta, LocalMediaIo.JsonOptions));
            }

            return new HarvestMediaSaveResult(true, false, videoPath, "video/mp4", null);
        }
        catch (Exception ex)
        {
            return new HarvestMediaSaveResult(false, false, null, "video/mp4", ex.Message);
        }
    }
}
