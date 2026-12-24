using System.Collections.Concurrent;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Shopee.Core.Harvest;
using Shopee.Core.MassUpload.Images;
using Shopee.Sidecar.Hub;

namespace Shopee.Core.MassUpload.Video;

public static class VideoReasons
{
    public const string NoSku = "không có SKU";
    public const string NotInLedger = "SKU không có trong sổ đã xuất lẫn dữ liệu SP trên Hub";
    public const string NotInConfiguredSource = "SKU không có trong nguồn gắn video đã chọn";
    public const string SourceUnreadable = "không đọc được nguồn SKU gắn video";
    public const string MultipleSources = "SKU ứng với nhiều SP gốc";
    public const string NotOnDisk = "chưa có video trên ổ";
    public const string OutOfLimits = "video ngoài giới hạn Shopee";
    public const string Partial = "video đang ghi dở / lệch";
    public const string DifferentVideo = "video trên ổ khác video hiện tại";
    public const string Unverifiable = "không xác minh được video";
    public const string HubUnreadable = "không đọc được Hub";
    public const string OddMp4 = "MP4 lạ, không đổi được MD5";
    public const string TooBig = "quá 30 MB";
    public const string HubFetching = "đang lấy từ Hub, thử lại";
    public const string CacheDiskFull = "ổ đĩa đầy, không lưu được video tải từ Hub";

    public static string FromNone(VideoNone none)
    {
        var code = none.ReasonCode;
        if (string.IsNullOrWhiteSpace(code)) return string.IsNullOrWhiteSpace(none.Reason) ? "SP gốc không có video" : none.Reason;
        return code switch
        {
            VideoNoneReason.NoVideo => $"SP gốc không có video ({code})",
            VideoNoneReason.NoLink => $"SP gốc có mã video nhưng không có link tải ({code})",
            VideoNoneReason.HostDenied => $"link video bị chặn, host không được phép ({code})",
            VideoNoneReason.CdnGone => $"video gốc đã bị gỡ khỏi CDN ({code})",
            VideoNoneReason.TooLarge => $"video gốc quá lớn để tải ({code})",
            VideoNoneReason.Attempts => $"tải video lỗi nhiều lần ({code})",
            _ => code,
        };
    }
}

public sealed record VideoPlanInput(JsonNode? ProductId, string? Sku, string? Kind);

public sealed record VideoPlanRow(JsonNode? ProductId, string Sku, string Status, string? Reason, long? ItemIdGoc, long? Bytes, double? DurationSec)
{
    public const string Ready = "ready";
    public const string Skip = "skip";
}

public sealed record VideoFileResult(string? Reason, byte[]? Content)
{
    public bool Ready => Content is not null;
}

public sealed record VideoFileTicket(string? Reason, VideoMeta? Meta, string? Path, bool FromHub)
{
    public bool Ready => Reason is null && Meta is not null && Path is not null;
}

/// <summary>
/// Video planning and MD5-tailored MP4 preparation service for Product Man.
/// Supports local Harvest videos, Hub <c>/files</c> fallback with disk cache, configured Excel/Google Sheet SKU sources,
/// local <c>exported_sku</c> ledger lookup, and Hub <c>/products/by-skus</c> fallback.
/// </summary>
public sealed class VideoService
{
    public static readonly TimeSpan ManifestTtl = TimeSpan.FromSeconds(60);
    public const int MetaParallelism = 4;
    public static readonly TimeSpan HubSkuLookupBudget = TimeSpan.FromSeconds(15);
    public static readonly TimeSpan DefaultPlanBudget = TimeSpan.FromSeconds(100);
    public static readonly TimeSpan DefaultFileBudget = TimeSpan.FromSeconds(105);
    public static readonly TimeSpan InUseWindow = TimeSpan.FromMinutes(3);
    public const int MetaCacheMax = 5000;
    public const int HubDownloadParallelism = 3;
    public static readonly TimeSpan CacheMaxAge = TimeSpan.FromDays(14);
    public static readonly TimeSpan TempMaxAge = TimeSpan.FromDays(1);
    public const long CacheMaxBytes = 3L * 1024 * 1024 * 1024;

    private readonly UploadStore _store;
    private readonly Func<LocalMediaSettings> _settings;
    private readonly Func<IReadOnlyList<long>, CancellationToken, Task<IReadOnlyList<HarvestedItemData>>> _fetchHub;
    private readonly Action<string>? _log;
    private readonly Func<IReadOnlyList<string>, CancellationToken, Task<IReadOnlyList<ProductSkuRow>>>? _hubSkuLookup;
    private readonly Func<CancellationToken, Task<VideoSkuSourceState>>? _configuredSource;
    private readonly IHubVideoSource? _hubVideos;
    private readonly string? _cacheDir;
    private readonly Func<DateTimeOffset> _now;
    private readonly TimeSpan _planBudget;
    private readonly TimeSpan _fileBudget;
    private readonly long _cacheMaxBytes;
    private readonly SemaphoreSlim _manifestLock = new(1, 1);
    private HubIndex? _manifest;
    private DateTimeOffset _manifestAt;
    private readonly ConcurrentDictionary<long, SemaphoreSlim> _downloadLocks = new();
    private readonly SemaphoreSlim _hubDownloads = new(HubDownloadParallelism, HubDownloadParallelism);

    public VideoService(
        UploadStore store,
        Func<LocalMediaSettings> settings,
        Func<IReadOnlyList<long>, CancellationToken, Task<IReadOnlyList<HarvestedItemData>>> fetchHub,
        Action<string>? log = null,
        IHubVideoSource? hubVideos = null,
        string? cacheDir = null,
        Func<DateTimeOffset>? now = null,
        TimeSpan? planBudget = null,
        TimeSpan? fileBudget = null,
        long? cacheMaxBytes = null,
        Func<IReadOnlyList<string>, CancellationToken, Task<IReadOnlyList<ProductSkuRow>>>? hubSkuLookup = null,
        Func<CancellationToken, Task<VideoSkuSourceState>>? configuredSource = null)
    {
        if (hubVideos is not null && string.IsNullOrWhiteSpace(cacheDir))
        {
            throw new ArgumentException("cacheDir is required when hubVideos is provided.", nameof(cacheDir));
        }

        _hubSkuLookup = hubSkuLookup;
        _configuredSource = configuredSource;
        _store = store;
        _settings = settings;
        _fetchHub = fetchHub;
        _log = log;
        _hubVideos = hubVideos;
        _cacheDir = hubVideos is null ? null : cacheDir;
        _now = now ?? (() => DateTimeOffset.UtcNow);
        _planBudget = planBudget ?? DefaultPlanBudget;
        _fileBudget = fileBudget ?? DefaultFileBudget;
        _cacheMaxBytes = cacheMaxBytes ?? CacheMaxBytes;
    }

    internal Action<CancellationTokenSource, TimeSpan>? ArmBudgetForTest { get; set; }

    private void ArmBudget(CancellationTokenSource budget, TimeSpan span)
    {
        if (ArmBudgetForTest is { } hook) hook(budget, span);
        else budget.CancelAfter(span);
    }

    public TimeSpan FileBudget => _hubVideos is null ? Timeout.InfiniteTimeSpan : _fileBudget;

    public static string DefaultCacheDir(string dataDir) => Path.Combine(dataDir, "video-cache");

    private static string SkuKey(string sku) => sku.Trim().ToUpperInvariant();

    public async Task<IReadOnlyList<VideoPlanRow>> PlanAsync(long shopId, IReadOnlyList<VideoPlanInput> inputs, CancellationToken ct)
    {
        if (_configuredSource is not null)
        {
            var sourceState = await _configuredSource(ct).ConfigureAwait(false);
            if (sourceState.Kind == VideoSkuSourceKind.Failed)
                return PlanWhenSourceFailed(inputs);
            if (sourceState is { Kind: VideoSkuSourceKind.Active, Map: { } map })
                return await PlanWithConfiguredSourceAsync(shopId, inputs, map, ct).ConfigureAwait(false);
        }

        var cfg = _settings();

        var skus = inputs.Where(i => !string.IsNullOrWhiteSpace(i.Sku)).Select(i => SkuKey(i.Sku!)).Distinct(StringComparer.Ordinal).ToList();
        var ledger = skus.Count == 0
            ? []
            : await _store.FindExportedAsync([], shopId, skus, [], ct).ConfigureAwait(false);
        var itemsBySku = ledger.GroupBy(e => SkuKey(e.Sku), StringComparer.Ordinal)
            .ToDictionary(g => g.Key, g => g.Select(e => e.ItemId).Distinct().ToList(), StringComparer.Ordinal);
        var (hubItems, hubFailure) = await ResolveViaHubAsync(skus.Where(s => !itemsBySku.ContainsKey(s)).ToList(), ct).ConfigureAwait(false);

        var sources = new long?[inputs.Count];
        var rows = new VideoPlanRow?[inputs.Count];
        for (var i = 0; i < inputs.Count; i++)
        {
            var sku = inputs[i].Sku?.Trim() ?? "";
            if (sku.Length == 0) { rows[i] = Skip(inputs[i], sku, null, VideoReasons.NoSku); continue; }
            if (!itemsBySku.TryGetValue(SkuKey(sku), out var items))
            {
                if (hubItems.TryGetValue(SkuKey(sku), out var viaHub)) items = viaHub;
                else { rows[i] = Skip(inputs[i], sku, null, hubFailure ?? VideoReasons.NotInLedger); continue; }
            }
            if (items.Count > 1) { rows[i] = Skip(inputs[i], sku, null, VideoReasons.MultipleSources); continue; }
            sources[i] = items[0];
        }

        var itemIds = sources.Where(s => s is not null).Select(s => s!.Value).Distinct().ToList();
        var verdicts = await EvaluateAsync(cfg, itemIds, ct).ConfigureAwait(false);

        for (var i = 0; i < inputs.Count; i++)
        {
            if (rows[i] is not null) continue;
            var itemId = sources[i]!.Value;
            var sku = inputs[i].Sku!.Trim();
            var (meta, reason, _) = verdicts[itemId];
            rows[i] = reason is null && meta is not null
                ? new VideoPlanRow(inputs[i].ProductId?.DeepClone(), sku, VideoPlanRow.Ready, null, itemId, meta.Bytes + Mp4Md5Changer.TrailerBytes, meta.DurationSec)
                : Skip(inputs[i], sku, itemId, reason ?? VideoReasons.Partial);
        }
        return rows!;
    }

    private static IReadOnlyList<VideoPlanRow> PlanWhenSourceFailed(IReadOnlyList<VideoPlanInput> inputs)
    {
        var rows = new VideoPlanRow[inputs.Count];
        for (var i = 0; i < inputs.Count; i++)
        {
            var sku = inputs[i].Sku?.Trim() ?? "";
            rows[i] = sku.Length == 0
                ? Skip(inputs[i], sku, null, VideoReasons.NoSku)
                : Skip(inputs[i], sku, null, VideoReasons.SourceUnreadable);
        }
        return rows;
    }

    private async Task<IReadOnlyList<VideoPlanRow>> PlanWithConfiguredSourceAsync(
        long shopId, IReadOnlyList<VideoPlanInput> inputs, VideoSourceMap map, CancellationToken ct)
    {
        var cfg = _settings();
        var rows = new VideoPlanRow?[inputs.Count];
        var groups = new Dictionary<string, (IReadOnlyList<long> Candidates, List<int> Indices)>(StringComparer.Ordinal);
        var allItemIds = new List<long>();
        var seenItemIds = new HashSet<long>();

        for (var i = 0; i < inputs.Count; i++)
        {
            var sku = inputs[i].Sku?.Trim() ?? "";
            if (sku.Length == 0)
            {
                rows[i] = Skip(inputs[i], sku, null, VideoReasons.NoSku);
                continue;
            }
            if (map.Resolve(sku) is not var (groupKey, candidateIds) || candidateIds.Count == 0)
            {
                rows[i] = Skip(inputs[i], sku, null, VideoReasons.NotInConfiguredSource);
                continue;
            }
            if (!groups.TryGetValue(groupKey, out var grp))
                groups[groupKey] = grp = (candidateIds, []);
            foreach (var id in candidateIds)
            {
                if (seenItemIds.Add(id))
                    allItemIds.Add(id);
            }
            grp.Indices.Add(i);
        }

        var verdicts = await EvaluateAsync(cfg, allItemIds, ct).ConfigureAwait(false);

        foreach (var (groupKey, (candidates, indices)) in groups)
        {
            var validIds = candidates.Where(id => verdicts[id] is { Reason: null, Meta: not null }).ToList();
            if (validIds.Count == 0)
            {
                long? chosenFailId;
                string failReason;
                if (candidates.Any(id => verdicts[id].Reason == VideoReasons.HubFetching))
                    (chosenFailId, failReason) = (null, VideoReasons.HubFetching);
                else if (candidates.Any(id => verdicts[id].Reason == VideoReasons.HubUnreadable))
                    (chosenFailId, failReason) = (null, VideoReasons.HubUnreadable);
                else
                {
                    var firstId = candidates[0];
                    (chosenFailId, failReason) = (firstId, verdicts[firstId].Reason ?? VideoReasons.Partial);
                }

                foreach (var idx in indices)
                    rows[idx] = Skip(inputs[idx], inputs[idx].Sku!.Trim(), chosenFailId, failReason);
                continue;
            }

            var orderedIndices = indices
                .OrderBy(idx => SkuKey(inputs[idx].Sku!), StringComparer.Ordinal)
                .ThenBy(idx => ProductIdSortKey(inputs[idx].ProductId), StringComparer.Ordinal)
                .ThenBy(idx => idx)
                .ToList();

            if (orderedIndices.Count == 1)
            {
                var idx = orderedIndices[0];
                var sku = inputs[idx].Sku!.Trim();
                var hashKey = string.Create(
                    CultureInfo.InvariantCulture,
                    $"{shopId}:{groupKey}:{SkuKey(sku)}:{ProductIdSortKey(inputs[idx].ProductId)}");
                var pickIdx = (int)(StableHash32(hashKey) % (uint)validIds.Count);
                var chosenId = validIds[pickIdx];
                var meta = verdicts[chosenId].Meta!;
                rows[idx] = new VideoPlanRow(
                    inputs[idx].ProductId?.DeepClone(), sku, VideoPlanRow.Ready, null, chosenId,
                    meta.Bytes + Mp4Md5Changer.TrailerBytes, meta.DurationSec);
            }
            else
            {
                var offsetKey = string.Create(CultureInfo.InvariantCulture, $"{shopId}:{groupKey}");
                var offset = (int)(StableHash32(offsetKey) % (uint)validIds.Count);
                for (var rank = 0; rank < orderedIndices.Count; rank++)
                {
                    var idx = orderedIndices[rank];
                    var sku = inputs[idx].Sku!.Trim();
                    var chosenId = validIds[(offset + rank) % validIds.Count];
                    var meta = verdicts[chosenId].Meta!;
                    rows[idx] = new VideoPlanRow(
                        inputs[idx].ProductId?.DeepClone(), sku, VideoPlanRow.Ready, null, chosenId,
                        meta.Bytes + Mp4Md5Changer.TrailerBytes, meta.DurationSec);
                }
            }
        }

        return rows!;
    }

    internal static string ProductIdSortKey(JsonNode? node)
    {
        if (node is null) return "";
        if (node is JsonValue v)
        {
            if (v.TryGetValue<string>(out var s)) return s.Trim();
            if (v.TryGetValue<long>(out var l)) return l.ToString(CultureInfo.InvariantCulture);
            if (v.TryGetValue<int>(out var i)) return i.ToString(CultureInfo.InvariantCulture);
            if (v.TryGetValue<ulong>(out var ul)) return ul.ToString(CultureInfo.InvariantCulture);
            if (v.TryGetValue<uint>(out var ui)) return ui.ToString(CultureInfo.InvariantCulture);
            if (v.TryGetValue<decimal>(out var dec)) return dec.ToString(CultureInfo.InvariantCulture);
            if (v.TryGetValue<double>(out var d)) return d.ToString(CultureInfo.InvariantCulture);
        }
        return node.ToJsonString().Trim('"').Trim();
    }

    internal static uint StableHash32(string text)
    {
        const uint offsetBasis = 2166136261u;
        const uint prime = 16777619u;
        var hash = offsetBasis;
        foreach (var b in Encoding.UTF8.GetBytes(text))
        {
            hash ^= b;
            hash *= prime;
        }
        return hash;
    }

    private async Task<(Dictionary<string, List<long>> Items, string? Failure)> ResolveViaHubAsync(IReadOnlyList<string> missing, CancellationToken ct)
    {
        var result = new Dictionary<string, List<long>>(StringComparer.Ordinal);
        if (_hubSkuLookup is null || missing.Count == 0) return (result, null);
        string? failure = null;
        IReadOnlyList<ProductSkuRow> found = [];
        using var budget = CancellationTokenSource.CreateLinkedTokenSource(ct);
        ArmBudget(budget, HubSkuLookupBudget);
        try { found = await _hubSkuLookup(missing, budget.Token).ConfigureAwait(false); }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            _log?.Invoke($"[video] tra {missing.Count} SKU trên Hub quá {HubSkuLookupBudget.TotalSeconds:0} giây — trả lý do thử lại.");
            failure = VideoReasons.HubFetching;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _log?.Invoke($"[video] không tra được {missing.Count} SKU trên Hub: {ex.Message}");
            failure = VideoReasons.HubUnreadable;
        }
        if (failure is not null) return (result, failure);
        foreach (var row in found ?? [])
        {
            var id = HarvestSource.ItemIdOfKey(HarvestItemKey.FromLink(row.Link))
                     ?? (long.TryParse((row.ItemId ?? "").Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out var n) && n > 0 ? n : (long?)null);
            if (id is not { } itemId) continue;
            var key = SkuKey(row.Sku ?? "");
            if (key.Length == 0) continue;
            if (!result.TryGetValue(key, out var ids)) result[key] = ids = [];
            if (!ids.Contains(itemId)) ids.Add(itemId);
        }
        return (result, null);
    }

    private static VideoPlanRow Skip(VideoPlanInput input, string sku, long? itemId, string reason) =>
        new(input.ProductId?.DeepClone(), sku, VideoPlanRow.Skip, reason, itemId, null, null);

    public async Task<VideoFileResult> PrepareFileAsync(long shopId, long itemId, CancellationToken ct, string? productId = null)
    {
        var ticket = await ResolveFileAsync(itemId, ct).ConfigureAwait(false);
        return await ReadFileAsync(ticket, shopId, itemId, ct, productId).ConfigureAwait(false);
    }

    public async Task<VideoFileTicket> ResolveFileAsync(long itemId, CancellationToken ct)
    {
        using var budget = CancellationTokenSource.CreateLinkedTokenSource(ct);
        if (_hubVideos is not null) ArmBudget(budget, _fileBudget);
        var token = budget.Token;
        try
        {
            var cfg = _settings();
            var verdicts = await EvaluateAsync(cfg, [itemId], token).ConfigureAwait(false);
            var (meta, reason, fromHub) = verdicts[itemId];
            if (reason is not null || meta is null) return new VideoFileTicket(reason ?? VideoReasons.Partial, null, null, false);
            if (!fromHub) return new VideoFileTicket(null, meta, cfg.VideoFileOf(itemId), false);
            var (cachePath, failure) = await EnsureCachedAsync(itemId, meta, token).ConfigureAwait(false);
            return failure is not null ? new VideoFileTicket(failure, null, null, true) : new VideoFileTicket(null, meta, cachePath, true);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            _log?.Invoke($"[video] lấy video SP {itemId} quá {_fileBudget.TotalSeconds:0} giây — trả lý do thử lại.");
            return new VideoFileTicket(VideoReasons.HubFetching, null, null, true);
        }
    }

    public async Task<VideoFileResult> ReadFileAsync(VideoFileTicket ticket, long shopId, long itemId, CancellationToken ct, string? productId = null)
    {
        if (!ticket.Ready) return new VideoFileResult(ticket.Reason ?? VideoReasons.Partial, null);
        var meta = ticket.Meta!;
        byte[] bytes;
        try { bytes = await File.ReadAllBytesAsync(ticket.Path!, ct).ConfigureAwait(false); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return new VideoFileResult(VideoReasons.Partial, null); }
        if (bytes.Length != meta.Bytes || !Md5Matches(MD5.HashData(bytes), meta.Md5))
        {
            if (ticket.FromHub) TryDeleteFile(ticket.Path!);
            return new VideoFileResult(VideoReasons.Partial, null);
        }
        if (ticket.FromHub) TryTouch(ticket.Path!);

        var content = Mp4Md5Changer.TryAppend(bytes, shopId, itemId, productId);
        return content is null ? new VideoFileResult(VideoReasons.OddMp4, null) : new VideoFileResult(null, content);
    }

    private async Task<Dictionary<long, (VideoMeta? Meta, string? Reason, bool FromHub)>> EvaluateAsync(
        LocalMediaSettings cfg,
        IReadOnlyList<long> itemIds,
        CancellationToken ct)
    {
        var result = new Dictionary<long, (VideoMeta?, string?, bool)>();
        if (itemIds.Count == 0) return result;

        var askHub = new List<long>();
        var local = new Dictionary<long, string?>();
        await Task.Run(() =>
        {
            foreach (var id in itemIds)
            {
                ct.ThrowIfCancellationRequested();
                var (meta, reason, ask) = CheckDisk(cfg, id);
                result[id] = (meta, reason, false);
                local[id] = reason;
                if (ask) askHub.Add(id);
            }
        }, ct).ConfigureAwait(false);

        var settled = new HashSet<long>();
        var verified = new HashSet<long>();
        using var budget = CancellationTokenSource.CreateLinkedTokenSource(ct);
        if (_hubVideos is not null) ArmBudget(budget, _planBudget);
        try
        {
            var plan = new Dictionary<long, HubPick>();
            if (_hubVideos is not null && askHub.Count > 0) plan = await HubPlanAsync(askHub, budget.Token, ct).ConfigureAwait(false);

            var toCheck = itemIds.Where(id => result[id].Item2 is null || (plan.TryGetValue(id, out var p) && p.Candidates.Count > 0)).ToList();
            Dictionary<long, string?>? current = toCheck.Count == 0 ? [] : await CurrentVideoIdsAsync(toCheck, budget.Token).ConfigureAwait(false);

            foreach (var id in askHub)
            {
                if (!plan.TryGetValue(id, out var pick)) continue;
                settled.Add(id);
                if (pick.Candidates.Count == 0)
                {
                    if (local[id] == VideoReasons.NotOnDisk) result[id] = (null, pick.Reason, false);
                    continue;
                }
                if (current is null)
                {
                    if (local[id] == VideoReasons.NotOnDisk) result[id] = (null, VideoReasons.HubUnreadable, false);
                    continue;
                }
                var (chosen, why) = ChooseHub(pick, current.GetValueOrDefault(id));
                if (chosen is { Reason: null } ok) { result[id] = (ok.Meta, null, true); verified.Add(id); }
                else if (local[id] == VideoReasons.NotOnDisk) result[id] = (null, chosen?.Reason ?? why, false);
            }

            var localValid = itemIds.Where(id => result[id].Item2 is null && !result[id].Item3).ToList();
            var retry = new List<long>();
            foreach (var id in localValid)
            {
                if (current is null) { result[id] = (null, VideoReasons.HubUnreadable, false); continue; }
                switch (LocalMediaIds.SameVideoId(result[id].Item1!.ShopeeVideoId, current.GetValueOrDefault(id)))
                {
                    case true: verified.Add(id); break;
                    case false:
                        if (_hubVideos is not null) retry.Add(id); else result[id] = (null, VideoReasons.DifferentVideo, false);
                        break;
                    default: result[id] = (null, VideoReasons.Unverifiable, false); break;
                }
            }
            if (retry.Count > 0)
            {
                var plan2 = await HubPlanAsync(retry, budget.Token, ct).ConfigureAwait(false);
                foreach (var id in retry)
                {
                    if (plan2.TryGetValue(id, out var pick) && pick.Candidates.Count > 0 && ChooseHub(pick, current!.GetValueOrDefault(id)).Pick is { Reason: null } ok)
                    {
                        result[id] = (ok.Meta, null, true);
                        verified.Add(id);
                    }
                    else result[id] = (null, VideoReasons.DifferentVideo, false);
                }
            }
        }
        catch (OperationCanceledException) when (budget.IsCancellationRequested && !ct.IsCancellationRequested)
        {
            _log?.Invoke($"[video] đối chiếu với Hub quá {_planBudget.TotalSeconds:0} giây — phần chưa xác minh trả lại \"{VideoReasons.HubFetching}\".");
            foreach (var id in itemIds)
            {
                var (meta, reason, _) = result[id];
                if (reason is null && meta is not null && !verified.Contains(id)) result[id] = (null, VideoReasons.HubFetching, false);
                else if (reason == VideoReasons.NotOnDisk && askHub.Contains(id) && !settled.Contains(id)) result[id] = (null, VideoReasons.HubFetching, false);
            }
        }

        var rest = itemIds.Where(id => result[id].Item2 is null).ToList();
        if (rest.Count > 0)
        {
            await Task.Run(() =>
            {
                foreach (var id in rest)
                {
                    ct.ThrowIfCancellationRequested();
                    var (meta, _, fromHub) = result[id];
                    var reason = fromHub ? CheckSize(meta!) : CheckBoxes(cfg, id, meta!);
                    if (reason is not null) result[id] = (null, reason, false);
                }
            }, ct).ConfigureAwait(false);
        }
        return result;
    }

    private sealed class HubIndex(Dictionary<string, FileManifestEntry> byName, Dictionary<long, List<(FileManifestEntry Entry, HarvestVideoName Name)>> metasByItem)
    {
        public Dictionary<string, FileManifestEntry> ByName { get; } = byName;
        public Dictionary<long, List<(FileManifestEntry Entry, HarvestVideoName Name)>> MetasByItem { get; } = metasByItem;
    }

    private readonly ConcurrentDictionary<string, VideoMeta> _metaCache = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, byte> _badMetas = new(StringComparer.Ordinal);

    private static string BadKey(FileManifestEntry e) => $"{e.Name}|{e.Size}|{e.Hash}|{e.Mtime.UtcTicks}";

    internal int MetaCacheLimit { get; set; } = MetaCacheMax;
    internal int MetaCacheCount => _metaCache.Count;

    private readonly record struct MetaFetch(VideoMeta? Meta, bool Gone, bool Bad, bool Unreadable);
    private readonly record struct HubCandidate(VideoMeta Meta, string? Reason);
    private sealed record HubPick(IReadOnlyList<HubCandidate> Candidates, string? Reason);

    private static (HubCandidate? Pick, string? Reason) ChooseHub(HubPick pick, string? currentVideoId)
    {
        var anyDifferent = false;
        foreach (var c in pick.Candidates)
        {
            switch (LocalMediaIds.SameVideoId(c.Meta.ShopeeVideoId, currentVideoId))
            {
                case true: return (c, c.Reason);
                case false: anyDifferent = true; break;
            }
        }
        return (null, anyDifferent ? VideoReasons.DifferentVideo : VideoReasons.Unverifiable);
    }

    private async Task<Dictionary<long, HubPick>> HubPlanAsync(IReadOnlyList<long> itemIds, CancellationToken budgetCt, CancellationToken ct)
    {
        var res = new Dictionary<long, HubPick>();
        static HubPick Fail(string reason) => new([], reason);
        HubIndex index;
        try { index = await GetManifestAsync(budgetCt).ConfigureAwait(false); }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (OperationCanceledException)
        {
            _log?.Invoke($"[video] lấy danh sách video trên Hub quá {_planBudget.TotalSeconds:0} giây — thử lại sau.");
            return itemIds.ToDictionary(id => id, _ => Fail(VideoReasons.HubFetching));
        }
        catch (Exception ex)
        {
            _log?.Invoke($"[video] không đọc được danh sách video trên Hub ({ex.GetType().Name}).");
            return itemIds.ToDictionary(id => id, _ => Fail(VideoReasons.HubUnreadable));
        }

        var cands = new Dictionary<long, List<(FileManifestEntry Entry, HarvestVideoName Name)>>();
        var todo = new List<(long Id, FileManifestEntry Entry, HarvestVideoName Name)>();
        foreach (var id in itemIds)
        {
            if (!index.MetasByItem.TryGetValue(id, out var metas) || metas.Count == 0) { res[id] = Fail(VideoReasons.NotOnDisk); continue; }
            var pairs = metas.Where(m => index.ByName.ContainsKey(HubVideoFiles.Mp4Name(id, m.Name.Md5))).ToList();
            if (pairs.Count == 0) { res[id] = Fail(VideoReasons.Partial); continue; }
            cands[id] = pairs;
            foreach (var p in pairs)
                if (!_metaCache.ContainsKey(p.Entry.Name) && !_badMetas.ContainsKey(BadKey(p.Entry))) todo.Add((id, p.Entry, p.Name));
        }

        var fetched = new ConcurrentDictionary<string, MetaFetch>(StringComparer.Ordinal);
        try
        {
            await Parallel.ForEachAsync(todo, new ParallelOptions { MaxDegreeOfParallelism = MetaParallelism, CancellationToken = budgetCt }, async (t, token) =>
            {
                fetched[t.Entry.Name] = await HubMetaOfAsync(t.Id, t.Entry, t.Name, token).ConfigureAwait(false);
            }).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            _log?.Invoke($"[video] lấy meta video từ Hub quá {_planBudget.TotalSeconds:0} giây — trả phần đã có, phần còn lại lấy tiếp ở lần sau.");
        }

        foreach (var (id, pairs) in cands)
        {
            var valid = new List<(FileManifestEntry Entry, VideoMeta Meta)>();
            bool missing = false, unreadable = false, allGone = true;
            foreach (var p in pairs)
            {
                if (_metaCache.TryGetValue(p.Entry.Name, out var cached)) { valid.Add((p.Entry, cached)); allGone = false; continue; }
                if (_badMetas.ContainsKey(BadKey(p.Entry))) { allGone = false; continue; }
                if (!fetched.TryGetValue(p.Entry.Name, out var f)) { missing = true; continue; }
                if (f.Meta is not null) { valid.Add((p.Entry, f.Meta)); allGone = false; }
                else if (f.Unreadable) { unreadable = true; allGone = false; }
                else if (f.Bad) allGone = false;
            }
            if (missing) { res[id] = Fail(VideoReasons.HubFetching); continue; }
            if (unreadable || valid.Count == 0) { res[id] = Fail(allGone ? VideoReasons.NotOnDisk : VideoReasons.HubUnreadable); continue; }
            var ordered = valid.OrderByDescending(v => HubVideoFiles.ParseSavedAt(v.Meta.SavedAt) ?? DateTimeOffset.MinValue)
                .ThenByDescending(v => v.Entry.Mtime).ThenByDescending(v => v.Entry.Name, StringComparer.Ordinal)
                .Select(v => new HubCandidate(v.Meta, JudgeHubMeta(id, v.Meta, index))).ToList();
            res[id] = new HubPick(ordered, null);
        }
        foreach (var id in itemIds)
            if (!res.ContainsKey(id)) res[id] = Fail(VideoReasons.HubFetching);
        return res;
    }

    private void MarkBad(FileManifestEntry entry)
    {
        if (_badMetas.Count >= MetaCacheLimit) _badMetas.Clear();
        _badMetas[BadKey(entry)] = 0;
    }

    private async Task<MetaFetch> HubMetaOfAsync(long itemId, FileManifestEntry entry, HarvestVideoName name, CancellationToken ct)
    {
        byte[]? bytes;
        try { bytes = await _hubVideos!.DownloadAsync(entry.Name, HubVideoFiles.MetaMaxBytes, ct).ConfigureAwait(false); }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (InvalidDataException)
        {
            _log?.Invoke($"[video] meta video SP {itemId} trên Hub quá lớn — bỏ qua.");
            MarkBad(entry);
            return new MetaFetch(null, false, true, false);
        }
        catch (Exception ex)
        {
            _log?.Invoke($"[video] không tải được meta video SP {itemId} từ Hub ({ex.GetType().Name}).");
            return new MetaFetch(null, false, false, true);
        }
        if (bytes is null) return new MetaFetch(null, true, false, false);

        var meta = HubVideoFiles.ParseHubMeta(itemId, name, bytes);
        if (meta is null)
        {
            _log?.Invoke($"[video] meta video SP {itemId} trên Hub sai (tên không khớp nội dung / itemId / cỡ / md5) — bỏ qua.");
            MarkBad(entry);
            return new MetaFetch(null, false, true, false);
        }
        if (_metaCache.Count >= MetaCacheLimit) _metaCache.Clear();
        _metaCache[entry.Name] = meta;
        return new MetaFetch(meta, false, false, false);
    }

    private static string? JudgeHubMeta(long itemId, VideoMeta meta, HubIndex index)
    {
        if (!meta.WithinShopeeLimits) return string.IsNullOrWhiteSpace(meta.Reason) ? VideoReasons.OutOfLimits : meta.Reason;
        if (!index.ByName.TryGetValue(HubVideoFiles.Mp4Name(itemId, meta.Md5), out var mp4) || mp4.Size != meta.Bytes) return VideoReasons.Partial;
        return null;
    }

    private async Task<HubIndex> GetManifestAsync(CancellationToken ct)
    {
        await _manifestLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_manifest is not null && _now() - _manifestAt < ManifestTtl) return _manifest;
            var list = await _hubVideos!.ManifestAsync(ct).ConfigureAwait(false);
            var byName = new Dictionary<string, FileManifestEntry>(StringComparer.Ordinal);
            var metas = new Dictionary<long, List<(FileManifestEntry, HarvestVideoName)>>();
            foreach (var e in list)
            {
                byName[e.Name] = e;
                if (HubVideoFiles.TryParse(e.Name, out var parsed) && parsed.IsMeta)
                {
                    if (!metas.TryGetValue(parsed.ItemId, out var l)) metas[parsed.ItemId] = l = [];
                    l.Add((e, parsed));
                }
            }
            _manifest = new HubIndex(byName, metas);
            _manifestAt = _now();
            return _manifest;
        }
        finally { _manifestLock.Release(); }
    }

    private async Task<(string? Path, string? Failure)> EnsureCachedAsync(long itemId, VideoMeta meta, CancellationToken ct)
    {
        var path = CachePath(itemId, meta.Md5);
        var gate = _downloadLocks.GetOrAdd(itemId, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (await CachedFileIsGoodAsync(path, meta, ct).ConfigureAwait(false)) return (path, null);
            Directory.CreateDirectory(_cacheDir!);
            MakeRoomInCache(meta.Bytes, path);
            var tmp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                await _hubDownloads.WaitAsync(ct).ConfigureAwait(false);
                try
                {
                    bool got;
                    try { got = await _hubVideos!.DownloadToFileAsync(HubVideoFiles.Mp4Name(itemId, meta.Md5), tmp, ShopeeVideoLimits.MaxBytes, ct).ConfigureAwait(false); }
                    catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
                    catch (InvalidDataException)
                    {
                        _log?.Invoke($"[video] video SP {itemId} trên Hub lớn hơn khai báo — bỏ.");
                        return (null, VideoReasons.Partial);
                    }
                    catch (Exception ex) when (IsDiskFull(ex))
                    {
                        _log?.Invoke($"[video] ổ đĩa đầy, không lưu được video SP {itemId} vào kho đệm.");
                        return (null, VideoReasons.CacheDiskFull);
                    }
                    catch (Exception ex)
                    {
                        _log?.Invoke($"[video] không tải được video SP {itemId} từ Hub ({ex.GetType().Name}).");
                        return (null, VideoReasons.HubUnreadable);
                    }
                    if (!got) return (null, VideoReasons.Partial);
                }
                finally { _hubDownloads.Release(); }

                if (!await FileMatchesAsync(tmp, meta, ct).ConfigureAwait(false)) return (null, VideoReasons.Partial);
                using (var fs = new FileStream(tmp, FileMode.Open, FileAccess.Read, FileShare.Read))
                    if (Mp4Md5Changer.ReadTopBoxes(fs) is null) return (null, VideoReasons.OddMp4);
                LocalMediaIo.MoveOver(tmp, path);
                return (path, null);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                _log?.Invoke($"[video] lỗi ghi kho đệm video SP {itemId}: {ex.GetType().Name}.");
                return (null, VideoReasons.Partial);
            }
            finally { TryDeleteFile(tmp); }
        }
        finally { gate.Release(); }
    }

    private static bool IsDiskFull(Exception ex)
    {
        for (var e = ex; e is not null; e = e.InnerException)
            if (e is IOException io && (io.HResult & 0xFFFF) is 0x70 or 0x27) return true;
        return false;
    }

    private void MakeRoomInCache(long incoming, string keepPath)
    {
        try
        {
            var now = _now();
            var files = Directory.EnumerateFiles(_cacheDir!).Where(f => CacheFileName.IsMatch(Path.GetFileName(f))).Select(f => new FileInfo(f)).ToList();
            var total = files.Sum(f => f.Length);
            foreach (var f in files.Where(f => !IsTempName(f.Name) && !string.Equals(f.FullName, keepPath, StringComparison.OrdinalIgnoreCase)
                         && now - new DateTimeOffset(f.LastWriteTimeUtc, TimeSpan.Zero) > InUseWindow).OrderBy(f => f.LastWriteTimeUtc))
            {
                if (total + incoming <= _cacheMaxBytes) break;
                var len = f.Length;
                try { f.Delete(); total -= len; }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
    }

    private static bool IsTempName(string name) => name.EndsWith(".tmp", StringComparison.Ordinal) || name.EndsWith(".part", StringComparison.Ordinal);

    private string CachePath(long itemId, string md5) =>
        Path.Combine(_cacheDir!, $"hv-{itemId.ToString(CultureInfo.InvariantCulture)}-{md5.Trim().ToLowerInvariant()}.mp4");

    private async Task<bool> CachedFileIsGoodAsync(string path, VideoMeta meta, CancellationToken ct)
    {
        try
        {
            if (!File.Exists(path)) return false;
            if (await FileMatchesAsync(path, meta, ct).ConfigureAwait(false) && IsMp4(path))
            {
                TryTouch(path);
                return true;
            }
            TryDeleteFile(path);
            return false;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return false; }
    }

    private static bool IsMp4(string path)
    {
        try
        {
            using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
            return Mp4Md5Changer.ReadTopBoxes(fs) is not null;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return false; }
    }

    private static async Task<bool> FileMatchesAsync(string path, VideoMeta meta, CancellationToken ct)
    {
        await using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, useAsync: true);
        if (fs.Length != meta.Bytes) return false;
        return Md5Matches(await MD5.HashDataAsync(fs, ct).ConfigureAwait(false), meta.Md5);
    }

    private static void TryDeleteFile(string path)
    {
        try { File.Delete(path); } catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
    }

    private void TryTouch(string path)
    {
        try { File.SetLastWriteTimeUtc(path, _now().UtcDateTime); } catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
    }

    private static readonly Regex CacheFileName = new(
        @"^hv-\d+-[0-9a-f]{32}\.mp4(\.[0-9a-f]{32}\.(tmp|part))*$",
        RegexOptions.CultureInvariant | RegexOptions.Compiled);

    public int CleanCache(long maxBytes = CacheMaxBytes)
    {
        if (_cacheDir is null || !Directory.Exists(_cacheDir)) return 0;
        var deleted = 0;
        try
        {
            var now = _now();
            var files = new List<FileInfo>();
            foreach (var path in Directory.EnumerateFiles(_cacheDir))
            {
                if (!CacheFileName.IsMatch(Path.GetFileName(path))) continue;
                files.Add(new FileInfo(path));
            }
            var keep = new List<FileInfo>();
            foreach (var f in files)
            {
                var age = now - new DateTimeOffset(f.LastWriteTimeUtc, TimeSpan.Zero);
                var isTemp = f.Name.EndsWith(".tmp", StringComparison.Ordinal) || f.Name.EndsWith(".part", StringComparison.Ordinal);
                if (age > CacheMaxAge || (isTemp && age > TempMaxAge)) { if (TryDelete(f)) deleted++; }
                else if (!isTemp) keep.Add(f);
            }
            var total = keep.Sum(f => f.Length);
            foreach (var f in keep.OrderBy(f => f.LastWriteTimeUtc))
            {
                if (total <= maxBytes) break;
                var len = f.Length;
                if (TryDelete(f)) { deleted++; total -= len; }
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
        return deleted;

        static bool TryDelete(FileInfo f)
        {
            try { f.Delete(); return true; }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return false; }
        }
    }

    private static (VideoMeta?, string?, bool AskHub) CheckDisk(LocalMediaSettings cfg, long itemId)
    {
        var meta = VideoMeta.TryRead(cfg.VideoMetaOf(itemId), itemId);
        if (meta is null)
            return (null, VideoNone.TryRead(cfg, itemId) is { } none ? VideoReasons.FromNone(none) : VideoReasons.NotOnDisk, true);

        if (!meta.WithinShopeeLimits)
            return (null, string.IsNullOrWhiteSpace(meta.Reason) ? VideoReasons.OutOfLimits : meta.Reason, false);

        try
        {
            var path = cfg.VideoFileOf(itemId);
            if (!File.Exists(path) || new FileInfo(path).Length != meta.Bytes) return (null, VideoReasons.Partial, true);
            using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
            if (fs.Length != meta.Bytes || !Md5Matches(MD5.HashData(fs), meta.Md5)) return (null, VideoReasons.Partial, true);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return (null, VideoReasons.Partial, true);
        }
        return (meta, null, false);
    }

    private static bool Md5Matches(byte[] hash, string? expectedHex) =>
        string.Equals(Convert.ToHexString(hash), expectedHex?.Trim(), StringComparison.OrdinalIgnoreCase);

    private async Task<Dictionary<long, string?>?> CurrentVideoIdsAsync(IReadOnlyList<long> itemIds, CancellationToken ct)
    {
        IReadOnlyList<HarvestedItemData> data;
        try
        {
            data = await _fetchHub([.. itemIds], ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            _log?.Invoke($"[video] không đọc được Hub: {ex.Message}");
            return null;
        }
        var map = new Dictionary<long, string?>();
        foreach (var d in data) map.TryAdd(d.ItemId, CurrentVideoId(d));
        return map;
    }

    private static string? CurrentVideoId(HarvestedItemData d) =>
        d.Raw.ValueKind == JsonValueKind.Object ? LocalVideoJson.ExtractCurrentVideoIdFromRawJson(d.Raw.GetRawText()) : null;

    private static string? CheckBoxes(LocalMediaSettings cfg, long itemId, VideoMeta meta)
    {
        try
        {
            using var fs = new FileStream(cfg.VideoFileOf(itemId), FileMode.Open, FileAccess.Read, FileShare.Read);
            if (Mp4Md5Changer.ReadTopBoxes(fs) is null) return VideoReasons.OddMp4;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return VideoReasons.Partial;
        }
        return CheckSize(meta);
    }

    private static string? CheckSize(VideoMeta meta) =>
        meta.Bytes + Mp4Md5Changer.TrailerBytes > ShopeeVideoLimits.MaxBytes ? VideoReasons.TooBig : null;
}
