using System.Globalization;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;

namespace Shopee.Sidecar.Orders;

/// <summary>Kênh chat nhận diện được từ URL webhook.</summary>
public enum NotifyKenh
{
    KhongBiet,
    Slack,
    Discord,
    Telegram,
}

/// <summary>
/// Gửi thông báo Slack / Discord / Telegram qua webhook thuần HTTP POST JSON.
/// Port từ <c>XuLyDonShopee.Core.Services.OrderNotifyService</c>.
/// </summary>
public sealed class OrderNotifyService : IDisposable
{
    private const int TimeoutSec = 30;
    private const string TiepTucPrefix = "(tiếp) ";

    private static readonly HttpClient SharedHttp = new() { Timeout = Timeout.InfiniteTimeSpan };

    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    private static readonly NumberFormatInfo VndFormat = new()
    {
        NumberGroupSeparator = ".",
        NumberGroupSizes = [3],
        NumberDecimalDigits = 0,
    };

    private readonly HttpClient _http;
    private readonly bool _ownsHttpClient;

    public OrderNotifyService(HttpClient? httpClient = null)
    {
        _http = httpClient ?? SharedHttp;
        _ownsHttpClient = false;
    }

    public void Dispose()
    {
        if (_ownsHttpClient)
        {
            _http.Dispose();
        }
    }

    public static NotifyKenh NhanDienKenh(string? url)
    {
        if (string.IsNullOrWhiteSpace(url))
        {
            return NotifyKenh.KhongBiet;
        }

        var u = url.Trim();
        if (Chua(u, "hooks.slack.com"))
        {
            return NotifyKenh.Slack;
        }

        if (Chua(u, "discord.com/api/webhooks") || Chua(u, "discordapp.com/api/webhooks"))
        {
            return NotifyKenh.Discord;
        }

        if (Chua(u, "api.telegram.org/bot") && Chua(u, "/sendmessage"))
        {
            return NotifyKenh.Telegram;
        }

        return NotifyKenh.KhongBiet;
    }

    public static string? KiemTraUrl(string? url)
    {
        if (string.IsNullOrWhiteSpace(url))
        {
            return null;
        }

        var u = url.Trim();
        if (Chua(u, "api.telegram.org"))
        {
            if (!(Chua(u, "api.telegram.org/bot") && Chua(u, "/sendmessage")))
            {
                return "URL Telegram phải đúng dạng https://api.telegram.org/bot<token>/sendMessage?chat_id=<id> (đừng dán URL getUpdates).";
            }

            var (_, chatId) = TachTelegram(u);
            if (string.IsNullOrWhiteSpace(chatId))
            {
                return "URL Telegram thiếu ?chat_id=...";
            }

            return null;
        }

        return NhanDienKenh(u) == NotifyKenh.KhongBiet
            ? "URL phải là webhook Slack / Discord / Telegram."
            : null;
    }

    internal static (string UrlGui, string JsonBody) TaoNoiDungGui(NotifyKenh kenh, string url, string text)
    {
        switch (kenh)
        {
            case NotifyKenh.Slack:
                return (url, JsonSerializer.Serialize(new { text }, JsonOpts));
            case NotifyKenh.Discord:
                return (url, JsonSerializer.Serialize(new { content = text }, JsonOpts));
            case NotifyKenh.Telegram:
                var (urlGui, chatId) = TachTelegram(url);
                return (urlGui, JsonSerializer.Serialize(new { chat_id = chatId, text }, JsonOpts));
            default:
                throw new ArgumentOutOfRangeException(nameof(kenh), kenh, "Kênh không gửi được.");
        }
    }

    internal static IReadOnlyList<string> ChiaTinTheoGioiHan(NotifyKenh kenh, string text)
    {
        var gioiHan = GioiHanKyTu(kenh);
        var parts = new List<string>();
        var body = new StringBuilder();

        int NganSach() => gioiHan - (parts.Count == 0 ? 0 : TiepTucPrefix.Length);

        void Flush()
        {
            if (body.Length == 0)
            {
                return;
            }

            var prefix = parts.Count == 0 ? string.Empty : TiepTucPrefix;
            parts.Add(prefix + body.ToString());
            body.Clear();
        }

        foreach (var line in (text ?? string.Empty).Split('\n'))
        {
            var addCost = body.Length == 0 ? line.Length : 1 + line.Length;
            if (body.Length + addCost <= NganSach())
            {
                if (body.Length > 0)
                {
                    body.Append('\n');
                }

                body.Append(line);
                continue;
            }

            Flush();

            if (line.Length <= NganSach())
            {
                body.Append(line);
                continue;
            }

            var rest = line;
            while (rest.Length > 0)
            {
                var budget = NganSach();
                var take = Math.Min(budget, rest.Length);
                var prefix = parts.Count == 0 ? string.Empty : TiepTucPrefix;
                parts.Add(prefix + rest.Substring(0, take));
                rest = rest.Substring(take);
            }
        }

        Flush();
        if (parts.Count == 0)
        {
            parts.Add(string.Empty);
        }

        return parts;
    }

    public async Task<bool> SendAsync(string webhookUrl, string text, Action<string> log, CancellationToken ct)
    {
        var kenh = NhanDienKenh(webhookUrl);
        if (kenh == NotifyKenh.KhongBiet)
        {
            log("Notify: URL không nhận diện được kênh (Slack/Discord/Telegram)");
            return false;
        }

        var url = webhookUrl.Trim();
        var phanList = ChiaTinTheoGioiHan(kenh, text);
        for (var i = 0; i < phanList.Count; i++)
        {
            var (urlGui, jsonBody) = TaoNoiDungGui(kenh, url, phanList[i]);
            var moTaPhan = phanList.Count > 1 ? $" phần {i + 1}/{phanList.Count}" : string.Empty;

            using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            cts.CancelAfter(TimeSpan.FromSeconds(TimeoutSec));
            try
            {
                using var content = new StringContent(jsonBody, Encoding.UTF8, "application/json");
                using var resp = await _http.PostAsync(urlGui, content, cts.Token).ConfigureAwait(false);
                var status = (int)resp.StatusCode;
                if (status < 200 || status >= 300)
                {
                    var body = await resp.Content.ReadAsStringAsync(cts.Token).ConfigureAwait(false);
                    log($"Notify: lỗi gửi ({kenh}){moTaPhan} — HTTP {status}: {Truncate(body, 200)}");
                    return false;
                }
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw new OperationCanceledException(ct);
            }
            catch (OperationCanceledException)
            {
                log($"Notify: lỗi gửi ({kenh}){moTaPhan} — quá {TimeoutSec} giây (mạng chậm).");
                return false;
            }
            catch (Exception ex)
            {
                log($"Notify: lỗi gửi ({kenh}){moTaPhan} — {ex}");
                return false;
            }
        }

        return true;
    }

    public static string TaoTinNhanDonMoi(string? tenShop, IReadOnlyList<NormalizedOrderRow>? donMoi, DateTime luc)
    {
        const int MaxDong = 20;
        var n = donMoi?.Count ?? 0;
        var sb = new StringBuilder();
        sb.Append($"🛒 {HoacDauHoi(tenShop)} — {n} đơn MỚI ({luc.ToString("HH:mm dd/MM", CultureInfo.InvariantCulture)})");

        var hienThi = Math.Min(n, MaxDong);
        for (var i = 0; i < hienThi; i++)
        {
            sb.Append('\n');
            sb.Append(DongDon(donMoi![i]));
        }

        if (n > MaxDong)
        {
            sb.Append($"\n… và {n - MaxDong} đơn nữa.");
        }

        return sb.ToString();
    }

    public static string TaoTinNhanLoiDiaChi(
        string? tenTaiKhoan,
        string? tenShop,
        string? tinh,
        string? tenMay,
        DateTime luc,
        string? lyDo = null)
    {
        var sb = new StringBuilder();
        sb.Append("⛔ KHÔNG ĐẶT ĐƯỢC ĐỊA CHỈ LẤY HÀNG — đã dừng xử lý shop này (chưa in phiếu), chuyển sang shop tiếp theo.");
        sb.Append($"\nMáy: {HoacDauHoi(tenMay)} · Tài khoản: {HoacDauHoi(tenTaiKhoan)} · Shop: {HoacDauHoi(tenShop)}");
        var lyDoPart = string.IsNullOrWhiteSpace(lyDo) ? string.Empty : $" · Lý do: {lyDo.Trim()}";
        sb.Append($"\nĐịa chỉ định đặt: {HoacDauHoi(tinh)}{lyDoPart} · Lúc: {luc.ToString("dd/MM/yyyy HH:mm", CultureInfo.InvariantCulture)}");
        sb.Append("\nViệc cần làm: mở Shopee kiểm tra modal \"Sửa Địa chỉ\" của shop này rồi chạy lại.");
        return sb.ToString();
    }

    public static string TaoTinNhanDonTra(
        string? tenShop,
        IReadOnlyList<(string MaDon, string MaYeuCau)>? capMoi,
        DateTime luc)
    {
        var n = capMoi?.Count ?? 0;
        var sb = new StringBuilder();
        sb.Append($"↩️ {HoacDauHoi(tenShop)} — {n} đơn TRẢ HÀNG mới ({luc.ToString("HH:mm dd/MM", CultureInfo.InvariantCulture)})");

        const int MaxDong = 20;
        var hienThi = Math.Min(n, MaxDong);
        for (var i = 0; i < hienThi; i++)
        {
            var (maDon, maYc) = capMoi![i];
            sb.Append('\n');
            sb.Append($"• {HoacDauHoi(maDon)} — yêu cầu {HoacDauHoi(maYc)}");
        }

        if (n > MaxDong)
        {
            sb.Append($"\n… và {n - MaxDong} đơn nữa.");
        }

        return sb.ToString();
    }

    private static bool Chua(string haystack, string needle)
        => haystack.IndexOf(needle, StringComparison.OrdinalIgnoreCase) >= 0;

    private static (string UrlGui, string ChatId) TachTelegram(string url)
    {
        var q = url.IndexOf('?');
        if (q < 0)
        {
            return (url, string.Empty);
        }

        var urlGui = url.Substring(0, q);
        var query = url.Substring(q + 1);
        var chatId = string.Empty;
        foreach (var pair in query.Split('&'))
        {
            var eq = pair.IndexOf('=');
            var key = eq < 0 ? pair : pair.Substring(0, eq);
            if (string.Equals(key, "chat_id", StringComparison.OrdinalIgnoreCase))
            {
                chatId = eq < 0 ? string.Empty : Uri.UnescapeDataString(pair.Substring(eq + 1));
                break;
            }
        }

        return (urlGui, chatId);
    }

    private static int GioiHanKyTu(NotifyKenh kenh) => kenh switch
    {
        NotifyKenh.Slack => 39000,
        NotifyKenh.Discord => 1900,
        NotifyKenh.Telegram => 4000,
        _ => 1900,
    };

    private static string HoacDauHoi(string? s) => string.IsNullOrWhiteSpace(s) ? "?" : s.Trim();

    private static string DongDon(NormalizedOrderRow o)
    {
        var parts = new List<string> { o.OrderSn };

        if (!string.IsNullOrWhiteSpace(o.ItemsSummary))
        {
            parts.Add(o.ItemCount > 1 ? $"{o.ItemsSummary} (+{o.ItemCount - 1})" : o.ItemsSummary);
        }

        if (!string.IsNullOrWhiteSpace(o.Sku))
        {
            parts.Add($"SKU {o.Sku}");
        }

        var phanLoai = PhanLoaiExtractor.TuItemsJson(o.ItemsJson);
        if (!string.IsNullOrWhiteSpace(phanLoai))
        {
            parts.Add(phanLoai);
        }

        if (!string.IsNullOrWhiteSpace(o.TotalAmountText))
        {
            parts.Add(o.TotalAmountText);
        }
        else if (o.TotalAmount is long tp)
        {
            parts.Add($"{tp.ToString("N0", VndFormat)}₫");
        }

        if (!string.IsNullOrWhiteSpace(o.FinalAmountText))
        {
            parts.Add($"ước tính {o.FinalAmountText}");
        }

        if (!string.IsNullOrWhiteSpace(o.PaymentMethod))
        {
            parts.Add(o.PaymentMethod);
        }

        if (!string.IsNullOrWhiteSpace(o.Status))
        {
            parts.Add(o.Status);
        }

        parts.Add($"vận đơn {(string.IsNullOrWhiteSpace(o.TrackingNumber) ? "chưa có" : o.TrackingNumber)}");

        if (!string.IsNullOrWhiteSpace(o.BuyerName))
        {
            parts.Add($"mua: {o.BuyerName}");
        }

        return "• " + string.Join(" — ", parts);
    }

    private static string Truncate(string? s, int max)
        => string.IsNullOrEmpty(s) ? string.Empty : (s.Length <= max ? s : s.Substring(0, max));
}
