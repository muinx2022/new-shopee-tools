using System.Globalization;
using System.Text.RegularExpressions;

namespace Shopee.Sidecar.Orders;

/// <summary>
/// Monthly Google Sheet tab naming (<c>"Tháng MM-yyyy"</c>, invariant culture).
/// Exact port of <c>XuLyDonShopee.Core.Services.GsheetTabName</c>.
/// </summary>
public static class GsheetTabName
{
    public static string ForMonth(DateTime date)
        => "Tháng " + date.ToString("MM-yyyy", CultureInfo.InvariantCulture);
}

/// <summary>
/// Selects the revenue amount pushed to Google Sheet.
/// Non-cancelled orders NEVER fall back to <paramref name="totalPrice"/> because Apps Script only fills
/// blank cells; writing totalPrice would permanently block finalAmount from landing later.
/// Exact port of <c>XuLyDonShopee.Core.Services.GsheetMoney</c>.
/// </summary>
public static class GsheetMoney
{
    public static long? Chon(long? finalAmount, long? totalPrice, bool daHuy)
        => finalAmount ?? (daHuy ? totalPrice : null);
}

/// <summary>
/// Result of deciding whether to apply an incoming GSheet config triplet as one atomic unit.
/// </summary>
public readonly record struct GsheetApplyDecision(bool Ap, string Url, string Tab, string Sheet2);

/// <summary>
/// Pure validation and Hub↔local merge rules for Google Sheet config.
/// Exact port of <c>XuLyDonShopee.Core.Services.GsheetConfigSync</c>.
/// </summary>
public static class GsheetConfigSync
{
    public const string TienToUrl = "https://script.google.com/";

    private const int DoDaiIdToiThieu = 20;

    private static readonly Regex RegexIdSheet = new(@"/spreadsheets/d/([A-Za-z0-9_-]+)", RegexOptions.Compiled);
    private static readonly Regex RegexIdTran = new(@"^[A-Za-z0-9_-]+$", RegexOptions.Compiled);

    public static string? KiemTraUrl(string? url)
    {
        if (string.IsNullOrWhiteSpace(url))
        {
            return null;
        }

        return url.Trim().StartsWith(TienToUrl, StringComparison.OrdinalIgnoreCase)
            ? null
            : "Link không hợp lệ — phải bắt đầu bằng " + TienToUrl;
    }

    public static string? KiemTraSheet2(string? s)
    {
        if (string.IsNullOrWhiteSpace(s))
        {
            return null;
        }

        return BocIdSheet(s).Length >= DoDaiIdToiThieu
            ? null
            : "Link Google Sheet 2 không hợp lệ — dán link dạng https://docs.google.com/spreadsheets/d/… hoặc ID của bảng tính.";
    }

    public static string BocIdSheet(string? s)
    {
        var v = (s ?? string.Empty).Trim();
        if (v.Length == 0)
        {
            return string.Empty;
        }

        var m = RegexIdSheet.Match(v);
        if (m.Success)
        {
            return m.Groups[1].Value;
        }

        return RegexIdTran.IsMatch(v) ? v : string.Empty;
    }

    public static GsheetApplyDecision QuyetDinhApBanHub(
        string? hubUrl, string? hubTab, string? hubSheet2, string? localUrl, string? localTab, string? localSheet2)
    {
        var url = (hubUrl ?? string.Empty).Trim();
        if (url.Length == 0)
        {
            return new GsheetApplyDecision(false, string.Empty, string.Empty, string.Empty);
        }

        var tab = (hubTab ?? string.Empty).Trim();
        var sheet2 = (hubSheet2 ?? string.Empty).Trim();
        var giongLocal = string.Equals(url, (localUrl ?? string.Empty).Trim(), StringComparison.Ordinal)
                         && string.Equals(tab, (localTab ?? string.Empty).Trim(), StringComparison.Ordinal)
                         && string.Equals(sheet2, (localSheet2 ?? string.Empty).Trim(), StringComparison.Ordinal);
        return new GsheetApplyDecision(!giongLocal, url, tab, sheet2);
    }

    public static GsheetApplyDecision QuyetDinhApBanHub(string? hubUrl, string? hubTab, string? localUrl, string? localTab)
        => QuyetDinhApBanHub(hubUrl, hubTab, null, localUrl, localTab, null);

    public static bool NenDayLenHub(string? localUrl) => !string.IsNullOrWhiteSpace(localUrl);

    public static GsheetApplyDecision QuyetDinhNhanBanClient(
        string? clientUrl, string? clientTab, string? clientSheet2, string? hubUrl, string? hubTab, string? hubSheet2)
    {
        var url = (clientUrl ?? string.Empty).Trim();
        if (url.Length == 0)
        {
            return new GsheetApplyDecision(false, string.Empty, string.Empty, string.Empty);
        }

        var tab = (clientTab ?? string.Empty).Trim();
        var sheet2 = (clientSheet2 ?? string.Empty).Trim();
        var giongHub = string.Equals(url, (hubUrl ?? string.Empty).Trim(), StringComparison.Ordinal)
                       && string.Equals(tab, (hubTab ?? string.Empty).Trim(), StringComparison.Ordinal)
                       && string.Equals(sheet2, (hubSheet2 ?? string.Empty).Trim(), StringComparison.Ordinal);
        return new GsheetApplyDecision(!giongHub, url, tab, sheet2);
    }

    public static GsheetApplyDecision QuyetDinhNhanBanClient(string? clientUrl, string? clientTab, string? hubUrl, string? hubTab)
        => QuyetDinhNhanBanClient(clientUrl, clientTab, null, hubUrl, hubTab, null);
}

/// <summary>
/// One pickup-address alert row fetched from Hub (including dismissed tombstones).
/// </summary>
public readonly record struct PickupAlertHubDong(
    string ShopLogin,
    string Province,
    bool Dismissed,
    long Rev);

/// <summary>
/// Hub↔local merge decision for one shop's pickup-address alert.
/// </summary>
public enum MergePickupAlertAction
{
    TheoHub,
    DayLenHub,
    GiuNguyen,
}

/// <summary>
/// Pure Hub↔local merge rule for pickup-address alerts. Intentionally NEVER uses timestamps.
/// Exact port of <c>XuLyDonShopee.Core.Services.PickupAlertMerge</c>.
/// </summary>
public static class PickupAlertMerge
{
    public static MergePickupAlertAction QuyetDinh(
        bool localCoDong,
        bool localChoDay,
        long localHubRev,
        bool hubCoDong,
        long hubRev)
    {
        if (localChoDay)
        {
            return MergePickupAlertAction.DayLenHub;
        }

        if (!hubCoDong)
        {
            return MergePickupAlertAction.GiuNguyen;
        }

        if (!localCoDong)
        {
            return MergePickupAlertAction.TheoHub;
        }

        return hubRev > localHubRev
            ? MergePickupAlertAction.TheoHub
            : MergePickupAlertAction.GiuNguyen;
    }
}

/// <summary>
/// Pure rule determining whether an order still has an obligation to be pushed to Google Sheet.
/// Exact port of <c>XuLyDonShopee.App.Services.HubOutbox.ConNghiaVuGhiSheet</c>.
/// </summary>
public static class GsheetOrderObligation
{
    public static bool ConNghiaVuGhiSheet(
        string? status,
        string? statusDescription,
        string? cancelReason,
        string? trackingNumber,
        long? finalAmount,
        string? returnRequestCode,
        bool daGhiSheet,
        bool daTungGhiSheet,
        long? gsheetDaHuy,
        long? gsheetDaCoVanDon,
        long? gsheetDaCoUocTinh,
        long? gsheetDaCoDonTraHang,
        bool coFileBoSung)
    {
        var daHuy = OrdersTextRules.LaDonHuy(status, statusDescription, cancelReason);
        var coVanDon = !string.IsNullOrWhiteSpace(trackingNumber);

        // Must inspect daTungGhiSheet (gsheet_tab != null || gsheet_synced_at != null), NOT daGhiSheet,
        // so a cancelled order that already had a row and was reset still gets pushed to repaint red.
        if (daHuy && !coVanDon && !daTungGhiSheet)
        {
            return false;
        }

        var huyDoi = gsheetDaHuy is null || daHuy != (gsheetDaHuy == 1);
        var vanDonMoi = coVanDon && gsheetDaCoVanDon != 1;
        var uocTinhMoi = finalAmount is not null && gsheetDaCoUocTinh != 1;
        var donTraHangMoi = !string.IsNullOrWhiteSpace(returnRequestCode) && gsheetDaCoDonTraHang != 1;
        return !daGhiSheet || coFileBoSung || huyDoi || vanDonMoi || uocTinhMoi || donTraHangMoi;
    }
}
