using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Shopee.Sidecar.Orders;

/// <summary>
/// One order row pushed to the Google Apps Script Web App.
/// <see cref="DaHuy"/> is a non-nullable <c>bool</c> so it is ALWAYS serialized (two-way row coloring).
/// Exact port of <c>XuLyDonShopee.Core.Services.GsheetOrderRow</c>.
/// </summary>
public sealed record GsheetOrderRow(
    string MaDon,
    string? MaVanDon,
    string? FileName,
    string? FileBase64,
    string? DonTraHang,
    long? DoanhThu,
    string? Ngay,
    string? TenShop,
    string? PhanLoai,
    string? Sku,
    bool DaHuy);

/// <summary>
/// Return-code-only row pushed to Google Apps Script Web App for cleaned orders.
/// Intentionally has NO <c>DaHuy</c> property (so cancelled row coloring is never wiped)
/// and computed <see cref="ChiDienNeuCo"/> always <c>true</c> (never appends blank rows).
/// Exact port of <c>XuLyDonShopee.Core.Services.GsheetReturnCodeRow</c>.
/// </summary>
public sealed record GsheetReturnCodeRow(string MaDon, string DonTraHang)
{
    public bool ChiDienNeuCo => true;
}

/// <summary>
/// Per-row outcome returned by the Google Apps Script Web App.
/// <see cref="BoQua"/> is true when either <c>boQua</c> or <c>chuaGhiMaTra</c> is true in the response.
/// Exact port of <c>XuLyDonShopee.Core.Services.GsheetOrderResult</c>.
/// </summary>
public sealed record GsheetOrderResult(
    string MaDon,
    bool Ok,
    bool Added,
    string? FileUrl,
    string? Error,
    bool BoQua = false);

/// <summary>
/// Pure HTTP client for Google Apps Script Web App (<c>doPost</c> + 302 redirect handling).
/// Exact port of <c>XuLyDonShopee.Core.Services.GoogleSheetSyncService</c>.
/// </summary>
public sealed class GoogleSheetSyncService : IDisposable
{
    public const int BatchSize = 10;
    public const int PerBatchTimeoutSec = 120;

    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    private readonly HttpClient _http;
    private readonly bool _ownsHttpClient;
    private readonly SemaphoreSlim _gate = new(1, 1);

    public GoogleSheetSyncService(HttpClient? httpClient = null)
    {
        _ownsHttpClient = httpClient is null;
        _http = httpClient ?? new HttpClient(new HttpClientHandler { AllowAutoRedirect = true })
        {
            Timeout = Timeout.InfiniteTimeSpan,
        };
    }

    public Task<IReadOnlyList<GsheetOrderResult>> PushAsync(
        string webAppUrl,
        string tabName,
        IReadOnlyList<GsheetOrderRow> rows,
        Action<string> log,
        CancellationToken ct,
        string sheet2 = "")
        => PushRowsAsync(webAppUrl, tabName, rows, log, ct, sheet2);

    public Task<IReadOnlyList<GsheetOrderResult>> PushReturnCodesAsync(
        string webAppUrl,
        string tabName,
        IReadOnlyList<GsheetReturnCodeRow> rows,
        Action<string> log,
        CancellationToken ct,
        string sheet2 = "")
        => PushRowsAsync(webAppUrl, tabName, rows, log, ct, sheet2);

    private async Task<IReadOnlyList<GsheetOrderResult>> PushRowsAsync<TRow>(
        string webAppUrl,
        string tabName,
        IReadOnlyList<TRow> rows,
        Action<string> log,
        CancellationToken ct,
        string sheet2)
    {
        var all = new List<GsheetOrderResult>();
        if (string.IsNullOrWhiteSpace(webAppUrl) || rows is null || rows.Count == 0)
        {
            return all;
        }

        var batches = ChiaLo(rows, BatchSize);

        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            for (var i = 0; i < batches.Count; i++)
            {
                ct.ThrowIfCancellationRequested();
                var batch = batches[i];
                if (batches.Count > 1)
                {
                    log($"GSheet: đang gửi lô {i + 1}/{batches.Count} ({batch.Count} đơn)...");
                }

                var body = TaoJsonBody(tabName, batch, sheet2);

                using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
                cts.CancelAfter(TimeSpan.FromSeconds(PerBatchTimeoutSec));

                int status;
                string respBody;
                try
                {
                    using var content = new StringContent(body, Encoding.UTF8, "application/json");
                    using var resp = await _http.PostAsync(webAppUrl, content, cts.Token).ConfigureAwait(false);
                    status = (int)resp.StatusCode;
                    respBody = await resp.Content.ReadAsStringAsync(cts.Token).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    throw new OperationCanceledException(ct);
                }
                catch (OperationCanceledException)
                {
                    throw new InvalidOperationException(
                        $"gọi Web App quá {PerBatchTimeoutSec} giây/lô — mạng chậm hoặc script treo.");
                }
                catch (Exception ex)
                {
                    throw new InvalidOperationException("gọi Web App thất bại — " + ex.Message, ex);
                }

                if (status < 200 || status >= 300)
                {
                    throw new InvalidOperationException(
                        $"trả HTTP {status}: {Truncate(respBody, 200)}");
                }

                IReadOnlyList<GsheetOrderResult> parsed;
                try
                {
                    parsed = DocKetQua(respBody);
                }
                catch (JsonException ex)
                {
                    throw new InvalidOperationException(
                        $"trả về không đọc được (HTTP {status}): {Truncate(respBody, 200)}", ex);
                }

                var canhBao = DocCanhBao(respBody);
                if (!string.IsNullOrEmpty(canhBao))
                {
                    log("GSheet: ⚠ " + canhBao);
                }

                all.AddRange(parsed);

                var loiPhu = DocFilePhuLoi(respBody);
                if (!string.IsNullOrEmpty(loiPhu))
                {
                    log("GSheet (file phụ): lỗi ghi — " + loiPhu);
                }
            }
        }
        finally
        {
            _gate.Release();
        }

        return all;
    }

    internal static List<List<TRow>> ChiaLo<TRow>(IReadOnlyList<TRow> rows, int max)
    {
        var batches = new List<List<TRow>>();
        if (rows is null || rows.Count == 0 || max <= 0)
        {
            return batches;
        }

        for (var i = 0; i < rows.Count; i += max)
        {
            var batch = new List<TRow>();
            var end = Math.Min(i + max, rows.Count);
            for (var j = i; j < end; j++)
            {
                batch.Add(rows[j]);
            }

            batches.Add(batch);
        }

        return batches;
    }

    internal static string TaoJsonBody<TRow>(string tabName, IEnumerable<TRow> rows, string sheet2 = "")
        => JsonSerializer.Serialize(new { tab = tabName, sheet2 = sheet2 ?? string.Empty, orders = rows }, JsonOpts);

    internal static IReadOnlyList<GsheetOrderResult> DocKetQua(string json)
    {
        using var doc = JsonDocument.Parse(json);
        var list = new List<GsheetOrderResult>();

        if (doc.RootElement.ValueKind == JsonValueKind.Object
            && doc.RootElement.TryGetProperty("error", out var errEl)
            && errEl.ValueKind == JsonValueKind.String)
        {
            throw new InvalidOperationException(errEl.GetString() ?? "GSheet trả về lỗi không rõ.");
        }

        if (doc.RootElement.ValueKind == JsonValueKind.Object
            && doc.RootElement.TryGetProperty("results", out var results)
            && results.ValueKind == JsonValueKind.Array)
        {
            foreach (var r in results.EnumerateArray())
            {
                list.Add(new GsheetOrderResult(
                    MaDon: GetString(r, "maDon") ?? string.Empty,
                    Ok: GetBool(r, "ok"),
                    Added: GetBool(r, "added"),
                    FileUrl: GetString(r, "fileUrl"),
                    Error: GetString(r, "error"),
                    BoQua: GetBool(r, "boQua") || GetBool(r, "chuaGhiMaTra")));
            }
        }

        return list;
    }

    internal static string? DocFilePhuLoi(string json)
    {
        try
        {
            using var doc = JsonDocument.Parse(json);
            if (doc.RootElement.ValueKind != JsonValueKind.Object
                || !doc.RootElement.TryGetProperty("filePhu", out var fp)
                || fp.ValueKind != JsonValueKind.Object
                || !fp.TryGetProperty("loi", out var loi)
                || loi.ValueKind != JsonValueKind.String)
            {
                return null;
            }

            var s = loi.GetString();
            return string.IsNullOrWhiteSpace(s) ? null : s;
        }
        catch (JsonException)
        {
            return null;
        }
    }

    internal static string? DocCanhBao(string json)
    {
        try
        {
            using var doc = JsonDocument.Parse(json);
            if (doc.RootElement.ValueKind != JsonValueKind.Object
                || !doc.RootElement.TryGetProperty("canhBao", out var cb)
                || cb.ValueKind != JsonValueKind.String)
            {
                return null;
            }

            var s = cb.GetString();
            return string.IsNullOrWhiteSpace(s) ? null : s;
        }
        catch (JsonException)
        {
            return null;
        }
    }

    public void Dispose()
    {
        if (_ownsHttpClient)
        {
            _http.Dispose();
        }

        _gate.Dispose();
    }

    private static string? GetString(JsonElement el, string prop)
        => el.TryGetProperty(prop, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

    private static bool GetBool(JsonElement el, string prop)
        => el.TryGetProperty(prop, out var v) && v.ValueKind == JsonValueKind.True;

    private static string Truncate(string? s, int max)
        => string.IsNullOrEmpty(s) ? string.Empty : (s.Length <= max ? s : s[..max]);
}
