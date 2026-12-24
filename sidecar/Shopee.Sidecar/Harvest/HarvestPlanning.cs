using Shopee.Core.Scrape;
using Shopee.Sidecar.Hub;

namespace Shopee.Core.Harvest;

/// <summary>
/// Result of querying Hub for fresh harvested item IDs.
/// <see cref="Known"/> is null when Hub could not be queried (unconfigured, offline, 5xx) — callers
/// must NOT treat null as an empty set.
/// </summary>
public sealed record HarvestHubLookup(IReadOnlySet<long>? Known, string? Error)
{
    public static readonly HarvestHubLookup Skipped = new(new HashSet<long>(), null);
}

public delegate Task<IReadOnlyDictionary<long, DateTimeOffset>> HarvestKnownQuery(
    IReadOnlyCollection<long> itemIds, int maxAgeDays, CancellationToken cancellationToken);

public static class HarvestPlanning
{
    public const int DefaultMaxAgeDays = 30;

    public static int ClampMaxAgeDays(int days) =>
        days <= 0 ? DefaultMaxAgeDays : Math.Min(days, HarvestedKnownLimits.MaxAgeDays);

    public static DateTimeOffset DoneSince(DateTimeOffset now, int maxAgeDays) =>
        now.AddDays(-ClampMaxAgeDays(maxAgeDays));

    public static IReadOnlyList<string> KeysOf(IEnumerable<ScrapeLinkItem> items) =>
        items.Select(i => HarvestItemKey.FromLink(i.Link)).OfType<string>().Distinct(StringComparer.Ordinal).ToList();

    public static IReadOnlyList<long> ItemIdsToAsk(IEnumerable<ScrapeLinkItem> items, IReadOnlySet<string>? done = null) =>
        items.Select(i => HarvestItemKey.FromLink(i.Link))
            .Where(k => k is not null && (done is null || !done.Contains(k)))
            .Select(HarvestSource.ItemIdOfKey).OfType<long>().Distinct().ToList();

    public static async Task<HarvestHubLookup> AskHubAsync(
        HarvestKnownQuery? query,
        IReadOnlyCollection<long> itemIds,
        int maxAgeDays,
        CancellationToken cancellationToken)
    {
        if (itemIds.Count == 0) return HarvestHubLookup.Skipped;
        if (query is null) return new HarvestHubLookup(null, "chưa nối Hub");
        try
        {
            var known = await query(itemIds, ClampMaxAgeDays(maxAgeDays), cancellationToken).ConfigureAwait(false);
            return new HarvestHubLookup(known.Keys.ToHashSet(), null);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { throw; }
        catch (Exception ex) { return new HarvestHubLookup(null, ex.Message); }
    }

    public static HarvestDoneRebuildResult Build(
        HarvestWorkbookRange range,
        IReadOnlySet<string> done,
        IReadOnlySet<string>? failed,
        IReadOnlySet<long>? hubKnown) =>
        HarvestDoneRebuild.Build(range.DenseStart, range.DenseEnd, range.Links?.Items ?? [], done, failed, hubKnown);
}
