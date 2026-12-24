namespace Shopee.Sidecar.Orders;

/// <summary>
/// Selects orders requiring detail-page fetching for <c>final_amount</c> ("Số tiền cuối cùng").
/// Exact port of <c>XuLyDonShopee.Core.Services.UocTinhDon.ChonDonLayUocTinh</c>.
/// </summary>
public static class UocTinhDon
{
    public const int MaxBuUocTinh = 5;
    public const int SoNgayBuUocTinh = 7;

    /// <summary>
    /// Splits candidates into Primary (currently preparing / awaiting pickup) and Backfill
    /// (left preparing state, not cancelled, within <c>[today - 7d, today + 1d]</c>, newest first,
    /// capped at <see cref="MaxBuUocTinh"/>). Backfill is always placed AFTER Primary so any
    /// <paramref name="maxFinals"/> cap truncates Backfill first.
    /// </summary>
    public static (List<NormalizedOrderRow> Chinh, List<NormalizedOrderRow> Bu) ChonDonLayUocTinh(
        IReadOnlyList<NormalizedOrderRow> orders,
        IReadOnlySet<string> done,
        DateTime homNay)
    {
        bool ThieuUocTinh(NormalizedOrderRow o) =>
            o.FinalAmount is null
            && !string.IsNullOrWhiteSpace(o.OrderSn)
            && !string.IsNullOrWhiteSpace(o.ShopeeOrderId)
            && !done.Contains(o.OrderSn);

        var chinh = orders
            .Where(o => OrdersTextRules.LaChuanBiHang(o.Status) && ThieuUocTinh(o))
            .ToList();

        var mocCu = homNay.Date.AddDays(-SoNgayBuUocTinh);
        var mocMoi = homNay.Date.AddDays(1);
        var bu = orders
            .Where(o => !OrdersTextRules.LaChuanBiHang(o.Status)
                && ThieuUocTinh(o)
                && !OrdersTextRules.LaDonHuy(o.Status, o.StatusDescription, o.CancelReason)
                && OrdersTextRules.NgayDonTuMa(o.OrderSn) is DateTime ngay
                && ngay >= mocCu
                && ngay <= mocMoi)
            .OrderByDescending(o => OrdersTextRules.NgayDonTuMa(o.OrderSn)!.Value)
            .ThenByDescending(o => o.OrderSn, StringComparer.Ordinal)
            .Take(MaxBuUocTinh)
            .ToList();

        return (chinh, bu);
    }

    public static OrdersPrepareFinalsResult SelectTargets(
        IReadOnlyList<NormalizedOrderRow> orders,
        IReadOnlySet<string> done,
        DateTime homNay,
        int? maxFinals = null)
    {
        var (chinh, bu) = ChonDonLayUocTinh(orders, done, homNay);
        var combined = new List<OrderFinalTargetDto>(chinh.Count + bu.Count);
        foreach (var o in chinh)
        {
            combined.Add(new OrderFinalTargetDto(o.OrderSn, o.ShopeeOrderId!, IsBackfill: false));
        }

        foreach (var o in bu)
        {
            combined.Add(new OrderFinalTargetDto(o.OrderSn, o.ShopeeOrderId!, IsBackfill: true));
        }

        if (maxFinals is > 0 && combined.Count > maxFinals.Value)
        {
            combined = combined.GetRange(0, maxFinals.Value);
        }

        var primaryCount = combined.Count(t => !t.IsBackfill);
        var backfillCount = combined.Count(t => t.IsBackfill);
        return new OrdersPrepareFinalsResult(combined, primaryCount, backfillCount);
    }
}
