using Shopee.Core.Scrape;

namespace Shopee.Core.Harvest;

public sealed class RowRange
{
    public int From { get; init; }
    public int To { get; init; }
}

public sealed record HarvestDoneRebuildResult(
    List<RowRange> Completed,
    List<(int from, int to)> Remaining,
    List<int> Skipped,
    int DoneRows,
    int TodoRows);

/// <summary>
/// Rebuilds Harvest progress from the global done and confirmed-failed item key sets,
/// independent of previous row numbers.
/// </summary>
public static class HarvestDoneRebuild
{
    public static HarvestDoneRebuildResult Build(
        int from,
        int to,
        IEnumerable<ScrapeLinkItem> items,
        IReadOnlySet<string> done,
        IReadOnlySet<string>? failed = null,
        IReadOnlySet<long>? hubKnown = null)
    {
        var todo = new SortedSet<int>();
        var skipped = new SortedSet<int>();
        foreach (var it in items)
        {
            if (it.RowNumber < from || it.RowNumber > to) continue;
            var key = HarvestItemKey.FromLink(it.Link);
            if (key is not null && done.Contains(key)) continue;
            if (hubKnown is not null && HarvestSource.ItemIdOfKey(key) is { } itemId && hubKnown.Contains(itemId)) continue;
            if (key is not null && failed is not null && failed.Contains(key)) skipped.Add(it.RowNumber);
            else todo.Add(it.RowNumber);
        }

        var completed = new List<RowRange>();
        var remaining = new List<(int from, int to)>();
        int? doneStart = null, todoStart = null;
        for (var r = from; r <= to; r++)
        {
            if (todo.Contains(r))
            {
                if (doneStart is { } ds) { completed.Add(new RowRange { From = ds, To = r - 1 }); doneStart = null; }
                todoStart ??= r;
            }
            else
            {
                if (todoStart is { } ts) { remaining.Add((ts, r - 1)); todoStart = null; }
                doneStart ??= r;
            }
        }
        if (doneStart is { } d) completed.Add(new RowRange { From = d, To = to });
        if (todoStart is { } t) remaining.Add((t, to));
        var total = Math.Max(0, to - from + 1);
        return new HarvestDoneRebuildResult(completed, remaining, [.. skipped], total - todo.Count - skipped.Count, todo.Count);
    }
}
