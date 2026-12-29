using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using Shopee.Sidecar.Data;

namespace Shopee.Sidecar.Hub;

/// <summary>
/// Structured HTTP error thrown by <see cref="HubSyncClient"/> when the Hub returns a non-success response.
/// </summary>
public sealed class HubApiException : HttpRequestException
{
    public string? ErrorCode { get; }
    public IReadOnlyList<SellerShopDeleteWarning> Warnings { get; }

    public HubApiException(
        string message,
        HttpStatusCode statusCode,
        string? errorCode = null,
        IReadOnlyList<SellerShopDeleteWarning>? warnings = null)
        : base(message, null, statusCode)
    {
        ErrorCode = errorCode;
        Warnings = warnings ?? [];
    }
}

/// <summary>
/// Structured result for <c>GET /api/seller-shops/{shopId}/delete-requests/pending</c>,
/// preserving 404 and 409 error codes and warnings without throwing.
/// </summary>
public sealed record SellerShopDeletePendingFetchResult(
    bool Found,
    SellerShopDeletePending? Pending = null,
    string? ErrorCode = null,
    string? ErrorMessage = null,
    IReadOnlyList<SellerShopDeleteWarning>? Warnings = null);

/// <summary>
/// HTTP client compatible with the Shopee Coordination Hub Seller Shop API.
/// </summary>
public sealed class HubSyncClient : IDisposable
{
    private const string ApiTokenHeader = "X-Api-Token";
    private const string MachineIdHeader = "X-Machine-Id";
    private const int MaxProductPages = 100;

    private readonly HttpClient _http;
    private readonly bool _ownsHttpClient;
    private readonly int _maxItemsPerPart;

    public HubSyncClient(HttpClient? httpClient = null, int maxItemsPerPart = SellerShopLimits.MaxItemsPerPart)
    {
        if (maxItemsPerPart <= 0 || maxItemsPerPart > SellerShopLimits.MaxItemsPerPart)
        {
            throw new ArgumentOutOfRangeException(
                nameof(maxItemsPerPart),
                maxItemsPerPart,
                $"maxItemsPerPart must be between 1 and {SellerShopLimits.MaxItemsPerPart}.");
        }

        _ownsHttpClient = httpClient is null;
        _http = httpClient ?? new HttpClient { Timeout = TimeSpan.FromMinutes(5) };
        _maxItemsPerPart = maxItemsPerPart;
    }

    public async Task<HubTestResult> TestConnectionAsync(
        string? baseUrl,
        string? apiToken,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        if (!TryNormalizeBaseUrl(baseUrl, out var normalizedBaseUrl, out var urlError))
        {
            return new HubTestResult(false, 0, urlError, null);
        }

        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(15));

        try
        {
            using var healthReq = CreateRequest(HttpMethod.Get, normalizedBaseUrl + HubRoutes.Health, apiToken, machineCode);
            using var healthResp = await _http.SendAsync(healthReq, timeoutCts.Token).ConfigureAwait(false);
            if (!healthResp.IsSuccessStatusCode)
            {
                return new HubTestResult(
                    false,
                    (int)healthResp.StatusCode,
                    $"Health check failed ({(int)healthResp.StatusCode} {healthResp.ReasonPhrase}).".Trim(),
                    null);
            }

            using var shopsReq = CreateRequest(HttpMethod.Get, normalizedBaseUrl + HubRoutes.SellerShops, apiToken, machineCode);
            using var shopsResp = await _http.SendAsync(shopsReq, timeoutCts.Token).ConfigureAwait(false);
            if (!shopsResp.IsSuccessStatusCode)
            {
                var errCode = await TryReadErrorCodeAsync(shopsResp, timeoutCts.Token).ConfigureAwait(false);
                var suffix = string.IsNullOrEmpty(errCode) ? string.Empty : $": {errCode}";
                return new HubTestResult(
                    false,
                    (int)shopsResp.StatusCode,
                    $"Seller shops request failed ({(int)shopsResp.StatusCode}{suffix}).",
                    null);
            }

            var bodyText = await shopsResp.Content.ReadAsStringAsync(timeoutCts.Token).ConfigureAwait(false);
            SellerShopListResponse? list;
            try
            {
                list = JsonSerializer.Deserialize<SellerShopListResponse>(bodyText, SidecarJson.HubJsonOptions);
            }
            catch (JsonException ex)
            {
                return new HubTestResult(false, (int)shopsResp.StatusCode, $"Invalid JSON response from Hub: {ex.Message}", null);
            }

            if (list?.Shops is null)
            {
                return new HubTestResult(
                    false,
                    (int)shopsResp.StatusCode,
                    "Hub returned unexpected /api/seller-shops response (missing shops array).",
                    null);
            }

            return new HubTestResult(true, (int)shopsResp.StatusCode, "Connected", list.Shops.Count);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            return new HubTestResult(false, 0, "Connection timed out.", null);
        }
        catch (HttpRequestException ex)
        {
            return new HubTestResult(false, (int?)ex.StatusCode ?? 0, ex.Message, null);
        }
    }

    public async Task<HubPushResult> PushSellerShopSnapshotAsync(
        string? baseUrl,
        string? apiToken,
        SyncSnapshotInput snapshot,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(snapshot);

        if (snapshot.ShopId <= 0)
        {
            throw new ArgumentException("snapshot.ShopId must be greater than 0.", nameof(snapshot));
        }

        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        var items = snapshot.Items ?? [];
        var chunks = BuildChunks(items, _maxItemsPerPart);
        if (chunks.Count > SellerShopLimits.MaxParts)
        {
            throw new InvalidOperationException(
                $"Snapshot requires {chunks.Count} parts, which exceeds Hub limit of {SellerShopLimits.MaxParts} parts.");
        }

        var syncId = Guid.NewGuid().ToString("N");
        var endpoint = $"{normalizedBaseUrl}{HubRoutes.SellerShops}/{snapshot.ShopId}/sync";
        var completeStatuses = snapshot.CompleteStatuses ?? [];

        var totalUpserted = 0;
        var totalGone = 0;
        var finalized = false;

        for (var part = 0; part < chunks.Count; part++)
        {
            var isFinal = part == chunks.Count - 1;
            var payload = new SellerShopSyncRequest(
                SyncId: syncId,
                Part: part,
                Final: isFinal,
                ShopName: snapshot.ShopName,
                ShopUserId: snapshot.ShopUserId,
                CompleteStatuses: completeStatuses,
                Items: chunks[part],
                ObservedAgeMs: snapshot.ObservedAgeMs,
                KeepDeboostedFlags: snapshot.KeepDeboostedFlags);

            using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(45));
            using var req = CreateJsonRequest(HttpMethod.Post, endpoint, apiToken, machineCode, payload);
            using var resp = await _http.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);
            if (!resp.IsSuccessStatusCode)
            {
                var errCode = await TryReadErrorCodeAsync(resp, timeoutCts.Token).ConfigureAwait(false);
                var detail = string.IsNullOrEmpty(errCode) ? resp.ReasonPhrase ?? "error" : errCode;
                throw new HttpRequestException(
                    $"Hub sync part {part} failed ({(int)resp.StatusCode}): {detail}",
                    null,
                    resp.StatusCode);
            }

            var respText = await resp.Content.ReadAsStringAsync(timeoutCts.Token).ConfigureAwait(false);
            var parsed = JsonSerializer.Deserialize<SellerShopSyncResponse>(respText, SidecarJson.HubJsonOptions)
                ?? throw new InvalidOperationException($"Hub returned empty body for sync part {part}.");

            totalUpserted += parsed.Upserted;
            totalGone = parsed.Gone;
            finalized = parsed.Finalized;
        }

        return new HubPushResult(totalUpserted, totalGone, finalized);
    }

    public async Task<List<SellerShopInfo>> GetSellerShopsAsync(
        string? baseUrl,
        string? apiToken,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(30));
        using var req = CreateRequest(HttpMethod.Get, normalizedBaseUrl + HubRoutes.SellerShops, apiToken, machineCode);
        using var resp = await _http.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);
        await EnsureSuccessOrThrowAsync(resp, "Get seller shops", timeoutCts.Token).ConfigureAwait(false);

        var body = await ReadJsonAsync<SellerShopListResponse>(resp, "/api/seller-shops", timeoutCts.Token).ConfigureAwait(false);
        return (body.Shops ?? [])
            .Select(s => s.Counts is null ? s with { Counts = new Dictionary<string, long>() } : s)
            .ToList();
    }

    public async Task<List<SellerShopProduct>> GetSellerShopProductsAsync(
        string? baseUrl,
        string? apiToken,
        long shopId,
        string? machineCode = null,
        string? status = null,
        bool includeGone = true,
        CancellationToken ct = default)
    {
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        ValidateShopId(shopId);

        var all = new List<SellerShopProduct>();
        long afterItemId = 0;

        for (var pageIdx = 0; pageIdx < MaxProductPages; pageIdx++)
        {
            using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(60));
            var url = $"{normalizedBaseUrl}{HubRoutes.SellerShops}/{shopId.ToString(CultureInfo.InvariantCulture)}/products"
                + $"?includeGone={(includeGone ? "true" : "false")}"
                + $"&limit={SellerShopLimits.MaxProductsPage}"
                + $"&afterItemId={afterItemId.ToString(CultureInfo.InvariantCulture)}"
                + (string.IsNullOrWhiteSpace(status) ? string.Empty : "&status=" + Uri.EscapeDataString(status.Trim()));

            using var req = CreateRequest(HttpMethod.Get, url, apiToken, machineCode);
            using var resp = await _http.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);
            await EnsureSuccessOrThrowAsync(resp, $"Get products for shop {shopId}", timeoutCts.Token).ConfigureAwait(false);

            var page = await ReadJsonAsync<SellerShopProductsPage>(resp, "seller-shops products", timeoutCts.Token).ConfigureAwait(false);
            all.AddRange(page.Items ?? []);

            if (page.NextAfterItemId is not { } next)
            {
                return all;
            }

            if (next <= afterItemId)
            {
                throw new InvalidOperationException("Hub returned non-advancing pagination cursor for seller-shops products.");
            }

            afterItemId = next;
        }

        throw new InvalidOperationException($"Pagination exceeded maximum limit of {MaxProductPages} pages for shop {shopId}.");
    }

    public async Task<List<SellerShopOrdersShop>> GetOrdersShopsAsync(
        string? baseUrl,
        string? apiToken,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(15));
        using var req = CreateRequest(HttpMethod.Get, normalizedBaseUrl + HubRoutes.SellerShopOrdersShops, apiToken, machineCode);
        using var resp = await _http.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);
        await EnsureSuccessOrThrowAsync(resp, "Get orders shops", timeoutCts.Token).ConfigureAwait(false);

        var body = await ReadJsonAsync<SellerShopOrdersShopListResponse>(resp, "seller-shops orders-shops", timeoutCts.Token).ConfigureAwait(false);
        return body.Shops ?? [];
    }

    public async Task<SellerShopOrdersShopResponse> SetOrdersShopAsync(
        string? baseUrl,
        string? apiToken,
        long shopId,
        long? ordersShopId,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        ValidateShopId(shopId);

        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(15));
        var url = SellerShopUrl(normalizedBaseUrl, shopId, "/orders-shop");
        using var req = CreateJsonRequest(HttpMethod.Put, url, apiToken, machineCode, new SellerShopOrdersShopRequest(ordersShopId));
        using var resp = await _http.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);
        await EnsureSuccessOrThrowAsync(resp, $"Set orders shop for shop {shopId}", timeoutCts.Token).ConfigureAwait(false);

        return await ReadJsonAsync<SellerShopOrdersShopResponse>(resp, "seller-shops orders-shop", timeoutCts.Token).ConfigureAwait(false);
    }

    public async Task<SellerShopSalesResponse?> GetSalesAsync(
        string? baseUrl,
        string? apiToken,
        long shopId,
        int? days = null,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        ValidateShopId(shopId);

        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(60));
        var query = days is { } n ? "?days=" + n.ToString(CultureInfo.InvariantCulture) : string.Empty;
        var url = SellerShopUrl(normalizedBaseUrl, shopId, "/sales" + query);
        using var req = CreateRequest(HttpMethod.Get, url, apiToken, machineCode);
        using var resp = await _http.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);

        if (resp.StatusCode == HttpStatusCode.Conflict)
        {
            var (code, warnings, message) = await ReadErrorDetailsAsync(resp, timeoutCts.Token).ConfigureAwait(false);
            if (string.Equals(code, "orders-shop-not-linked", StringComparison.Ordinal))
            {
                return null;
            }

            throw new HubApiException(
                FormatErrorMessage($"Get sales for shop {shopId}", resp.StatusCode, code, resp.ReasonPhrase, warnings, message),
                resp.StatusCode,
                code,
                warnings);
        }

        await EnsureSuccessOrThrowAsync(resp, $"Get sales for shop {shopId}", timeoutCts.Token).ConfigureAwait(false);
        return await ReadJsonAsync<SellerShopSalesResponse>(resp, "seller-shops sales", timeoutCts.Token).ConfigureAwait(false);
    }

    public async Task<SellerShopDeleteRequestInfo> CreateDeleteRequestAsync(
        string? baseUrl,
        string? apiToken,
        long shopId,
        SellerShopDeleteCreateRequest payload,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(payload);
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        ValidateShopId(shopId);

        var bodyPayload = payload.AutoDelete == false ? payload with { AutoDelete = null } : payload;
        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(30));
        var url = SellerShopUrl(normalizedBaseUrl, shopId, "/delete-requests");
        using var req = CreateJsonRequest(HttpMethod.Post, url, apiToken, machineCode, bodyPayload);
        using var resp = await _http.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);
        await EnsureSuccessOrThrowAsync(resp, $"Create delete request for shop {shopId}", timeoutCts.Token).ConfigureAwait(false);

        return await ReadJsonAsync<SellerShopDeleteRequestInfo>(resp, "seller-shops delete-requests", timeoutCts.Token).ConfigureAwait(false);
    }

    public async Task<SellerShopDeleteRequestInfo?> GetDeleteCurrentAsync(
        string? baseUrl,
        string? apiToken,
        long shopId,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        ValidateShopId(shopId);

        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(15));
        var url = SellerShopUrl(normalizedBaseUrl, shopId, "/delete-requests/current");
        using var req = CreateRequest(HttpMethod.Get, url, apiToken, machineCode);
        using var resp = await _http.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);
        if (resp.StatusCode == HttpStatusCode.NotFound)
        {
            return null;
        }

        await EnsureSuccessOrThrowAsync(resp, $"Get current delete request for shop {shopId}", timeoutCts.Token).ConfigureAwait(false);
        return await ReadJsonAsync<SellerShopDeleteRequestInfo>(resp, "seller-shops delete-requests/current", timeoutCts.Token).ConfigureAwait(false);
    }

    public async Task<SellerShopDeletePendingFetchResult> GetDeletePendingAsync(
        string? baseUrl,
        string? apiToken,
        long shopId,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        ValidateShopId(shopId);

        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(30));
        var url = SellerShopUrl(normalizedBaseUrl, shopId, "/delete-requests/pending");
        using var req = CreateRequest(HttpMethod.Get, url, apiToken, machineCode);
        using var resp = await _http.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);

        if (resp.StatusCode == HttpStatusCode.NotFound)
        {
            var (code, warnings, message) = await ReadErrorDetailsAsync(resp, timeoutCts.Token).ConfigureAwait(false);
            return new SellerShopDeletePendingFetchResult(
                Found: false,
                ErrorCode: code,
                ErrorMessage: message,
                Warnings: warnings.Count > 0 ? warnings : null);
        }

        if (resp.StatusCode == HttpStatusCode.Conflict)
        {
            var (code, warnings, message) = await ReadErrorDetailsAsync(resp, timeoutCts.Token).ConfigureAwait(false);
            var formatted = FormatErrorMessage($"Pending delete request blocked for shop {shopId}", resp.StatusCode, code, resp.ReasonPhrase, warnings, message);
            return new SellerShopDeletePendingFetchResult(
                Found: false,
                ErrorCode: code,
                ErrorMessage: formatted,
                Warnings: warnings);
        }

        await EnsureSuccessOrThrowAsync(resp, $"Get pending delete request for shop {shopId}", timeoutCts.Token).ConfigureAwait(false);
        var pending = await ReadJsonAsync<SellerShopDeletePending>(resp, "seller-shops delete-requests/pending", timeoutCts.Token).ConfigureAwait(false);
        return new SellerShopDeletePendingFetchResult(Found: true, Pending: pending);
    }

    public async Task<SellerShopDeleteUnconfirmed?> GetDeleteUnconfirmedAsync(
        string? baseUrl,
        string? apiToken,
        long shopId,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        ValidateShopId(shopId);

        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(15));
        var url = SellerShopUrl(normalizedBaseUrl, shopId, "/delete-requests/unconfirmed");
        using var req = CreateRequest(HttpMethod.Get, url, apiToken, machineCode);
        using var resp = await _http.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);
        if (resp.StatusCode == HttpStatusCode.NotFound)
        {
            return null;
        }

        await EnsureSuccessOrThrowAsync(resp, $"Get unconfirmed delete request for shop {shopId}", timeoutCts.Token).ConfigureAwait(false);
        return await ReadJsonAsync<SellerShopDeleteUnconfirmed>(resp, "seller-shops delete-requests/unconfirmed", timeoutCts.Token).ConfigureAwait(false);
    }

    public async Task<SellerShopDeleteClaimResponse> ClaimDeleteRequestAsync(
        string? baseUrl,
        string? apiToken,
        long shopId,
        long requestId,
        string executor,
        int? leaseMinutes = null,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        ValidateShopId(shopId);
        ValidateRequestId(requestId);

        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(15));
        var url = SellerShopUrl(normalizedBaseUrl, shopId, $"/delete-requests/{requestId.ToString(CultureInfo.InvariantCulture)}/claim");
        using var req = CreateJsonRequest(HttpMethod.Post, url, apiToken, machineCode, new SellerShopDeleteClaimRequest(executor, leaseMinutes));
        using var resp = await _http.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);
        await EnsureSuccessOrThrowAsync(resp, $"Claim delete request #{requestId} for shop {shopId}", timeoutCts.Token).ConfigureAwait(false);

        return await ReadJsonAsync<SellerShopDeleteClaimResponse>(resp, "seller-shops delete-requests claim", timeoutCts.Token).ConfigureAwait(false);
    }

    public async Task<SellerShopDeleteResultResponse> ReportDeleteResultAsync(
        string? baseUrl,
        string? apiToken,
        long shopId,
        long requestId,
        SellerShopDeleteResultRequest payload,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(payload);
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        ValidateShopId(shopId);
        ValidateRequestId(requestId);

        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(60));
        var url = SellerShopUrl(normalizedBaseUrl, shopId, $"/delete-requests/{requestId.ToString(CultureInfo.InvariantCulture)}/result");
        using var req = CreateJsonRequest(HttpMethod.Post, url, apiToken, machineCode, payload);
        using var resp = await _http.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);
        await EnsureSuccessOrThrowAsync(resp, $"Report result for delete request #{requestId} (shop {shopId})", timeoutCts.Token).ConfigureAwait(false);

        return await ReadJsonAsync<SellerShopDeleteResultResponse>(resp, "seller-shops delete-requests result", timeoutCts.Token).ConfigureAwait(false);
    }

    public async Task<SellerShopDeleteRequestInfo> CancelDeleteRequestAsync(
        string? baseUrl,
        string? apiToken,
        long shopId,
        long requestId,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        ValidateShopId(shopId);
        ValidateRequestId(requestId);

        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(15));
        var url = SellerShopUrl(normalizedBaseUrl, shopId, $"/delete-requests/{requestId.ToString(CultureInfo.InvariantCulture)}");
        using var req = CreateRequest(HttpMethod.Delete, url, apiToken, machineCode);
        using var resp = await _http.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);
        await EnsureSuccessOrThrowAsync(resp, $"Cancel delete request #{requestId} for shop {shopId}", timeoutCts.Token).ConfigureAwait(false);

        return await ReadJsonAsync<SellerShopDeleteRequestInfo>(resp, "seller-shops delete-requests cancel", timeoutCts.Token).ConfigureAwait(false);
    }

    public async Task<List<SellerShopDeleteRequestInfo>> GetPendingDeleteRequestsAsync(
        string? baseUrl,
        string? apiToken,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(15));
        using var req = CreateRequest(HttpMethod.Get, normalizedBaseUrl + HubRoutes.SellerShopPendingDeleteRequests, apiToken, machineCode);
        using var resp = await _http.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);
        if (resp.StatusCode == HttpStatusCode.NotFound)
        {
            return [];
        }

        await EnsureSuccessOrThrowAsync(resp, "List pending delete requests", timeoutCts.Token).ConfigureAwait(false);
        var body = await ReadJsonAsync<SellerShopPendingDeleteListResponse>(resp, "seller-shops pending-delete-requests", timeoutCts.Token).ConfigureAwait(false);
        return body.Requests ?? [];
    }

    public async Task<(HttpStatusCode Status, HarvestedProductBatchResponse? Body, string? RawError)> PushHarvestedProductsBatchAsync(
        string? baseUrl,
        string? apiToken,
        HarvestedProductBatchRequest req,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(req);
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(45));
        using var httpReq = CreateJsonRequest(
            HttpMethod.Post,
            normalizedBaseUrl + HubRoutes.HarvestedProductsBatch,
            apiToken,
            machineCode,
            req);
        using var resp = await _http.SendAsync(httpReq, timeoutCts.Token).ConfigureAwait(false);
        if (resp.IsSuccessStatusCode)
        {
            try
            {
                var bodyText = await resp.Content.ReadAsStringAsync(timeoutCts.Token).ConfigureAwait(false);
                var parsed = JsonSerializer.Deserialize<HarvestedProductBatchResponse>(bodyText, SidecarJson.HubJsonOptions);
                return (resp.StatusCode, parsed, null);
            }
            catch (JsonException) { return (resp.StatusCode, null, null); }
            catch (NotSupportedException) { return (resp.StatusCode, null, null); }
        }

        string? rawError = null;
        var text = await resp.Content.ReadAsStringAsync(timeoutCts.Token).ConfigureAwait(false);
        if (!string.IsNullOrWhiteSpace(text))
        {
            try
            {
                using var doc = JsonDocument.Parse(text);
                if (doc.RootElement.ValueKind == JsonValueKind.Object
                    && doc.RootElement.TryGetProperty("error", out var e)
                    && e.ValueKind == JsonValueKind.String)
                {
                    rawError = e.GetString();
                }
            }
            catch (JsonException)
            {
                // Proxy/tunnel non-JSON error body.
            }

            rawError ??= text.Length > 500 ? text[..500] : text.Trim();
        }

        return (resp.StatusCode, null, rawError);
    }

    public async Task<Dictionary<long, DateTimeOffset>> GetHarvestedKnownAsync(
        string? baseUrl,
        string? apiToken,
        IEnumerable<long> itemIds,
        int maxAgeDays,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(itemIds);
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        var known = new Dictionary<long, DateTimeOffset>();
        var endpoint = normalizedBaseUrl + HubRoutes.HarvestedProductsKnown;

        foreach (var lot in itemIds.Where(i => i > 0).Distinct().Chunk(HarvestedKnownLimits.MaxItems))
        {
            using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(15));
            using var req = CreateJsonRequest(
                HttpMethod.Post,
                endpoint,
                apiToken,
                machineCode,
                new HarvestedKnownRequest([.. lot], maxAgeDays));
            using var resp = await _http.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);
            await EnsureSuccessOrThrowAsync(resp, "Get harvested known products", timeoutCts.Token).ConfigureAwait(false);
            var body = await ReadJsonAsync<HarvestedKnownResponse>(resp, "harvested-products known", timeoutCts.Token).ConfigureAwait(false);
            foreach (var it in body.Items ?? [])
            {
                known[it.ItemId] = it.HarvestedAt;
            }
        }

        return known;
    }

    public async Task<HarvestedProductStats> GetHarvestedStatsAsync(
        string? baseUrl,
        string? apiToken,
        string? accountId = null,
        string? sheet = null,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        var queryParts = new List<string>(2);
        if (!string.IsNullOrWhiteSpace(accountId))
        {
            queryParts.Add("account=" + Uri.EscapeDataString(accountId.Trim()));
        }

        if (!string.IsNullOrWhiteSpace(sheet))
        {
            queryParts.Add("sheet=" + Uri.EscapeDataString(sheet.Trim()));
        }

        var url = normalizedBaseUrl + HubRoutes.HarvestedProductsStats
                  + (queryParts.Count > 0 ? "?" + string.Join("&", queryParts) : string.Empty);

        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(15));
        using var req = CreateRequest(HttpMethod.Get, url, apiToken, machineCode);
        using var resp = await _http.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);
        await EnsureSuccessOrThrowAsync(resp, "Get harvested product stats", timeoutCts.Token).ConfigureAwait(false);
        return await ReadJsonAsync<HarvestedProductStats>(resp, "harvested-products stats", timeoutCts.Token).ConfigureAwait(false);
    }

    public async Task<List<string>> GetMissingSourceImagesAsync(
        string? baseUrl,
        string? apiToken,
        IEnumerable<string> ids,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(ids);
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        var all = DistinctValidSourceIds(ids);
        var missing = new List<string>();
        var endpoint = normalizedBaseUrl + HubRoutes.SourceImagesMissing;

        foreach (var lot in all.Chunk(SourceImageLimits.MaxIdsPerCall))
        {
            using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(15));
            using var req = CreateJsonRequest(HttpMethod.Post, endpoint, apiToken, machineCode, new SourceImageIdsRequest([.. lot]));
            using var resp = await _http.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);
            await EnsureSuccessOrThrowAsync(resp, "Get missing source images", timeoutCts.Token).ConfigureAwait(false);
            var body = await ReadJsonAsync<SourceImageMissingResponse>(resp, "source-images/missing", timeoutCts.Token).ConfigureAwait(false);
            missing.AddRange(body.Missing ?? []);
        }

        return missing;
    }

    public async Task<(HttpStatusCode Status, SourceImagePutResponse? Body, string? ErrorCode)> PutSourceImageAsync(
        string? baseUrl,
        string? apiToken,
        string id,
        byte[] image,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(image);
        if (!SourceImageLimits.IsValidId(id))
        {
            throw new ArgumentException($"Invalid source image id: '{id}'.", nameof(id));
        }

        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(90));
        using var req = CreateRequest(HttpMethod.Put, normalizedBaseUrl + HubRoutes.SourceImages + "/" + id, apiToken, machineCode);
        req.Content = new ByteArrayContent(image);
        req.Content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");

        using var resp = await _http.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);
        if (!resp.IsSuccessStatusCode)
        {
            return (resp.StatusCode, null, await TryReadErrorCodeAsync(resp, timeoutCts.Token).ConfigureAwait(false));
        }

        SourceImagePutResponse? body;
        try
        {
            var bodyText = await resp.Content.ReadAsStringAsync(timeoutCts.Token).ConfigureAwait(false);
            body = JsonSerializer.Deserialize<SourceImagePutResponse>(bodyText, SidecarJson.HubJsonOptions);
        }
        catch (JsonException) { body = null; }
        catch (NotSupportedException) { body = null; }

        return body is null ? (HttpStatusCode.BadGateway, null, "bad-response") : (resp.StatusCode, body, null);
    }

    public async Task<List<HarvestedItemData>> GetHarvestedByItemsAsync(
        string? baseUrl,
        string? apiToken,
        IEnumerable<long> itemIds,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        var all = new List<HarvestedItemData>();
        var endpoint = normalizedBaseUrl + HubRoutes.HarvestedProductsByItems;

        foreach (var lot in itemIds.Distinct().Chunk(HarvestedProductLimits.MaxByItems))
        {
            using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(45));
            using var req = CreateJsonRequest(HttpMethod.Post, endpoint, apiToken, machineCode, new HarvestedByItemsRequest([.. lot]));
            using var resp = await _http.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);
            await EnsureSuccessOrThrowAsync(resp, "Get harvested products by items", timeoutCts.Token).ConfigureAwait(false);
            var body = await ReadJsonAsync<HarvestedByItemsResponse>(resp, "harvested-products by-items", timeoutCts.Token).ConfigureAwait(false);
            all.AddRange(body.Items ?? []);
        }

        return all;
    }

    public async Task<SellerShopBySkuResponse> GetSellerShopBySkuAsync(
        string? baseUrl,
        string? apiToken,
        long shopId,
        IEnumerable<string> skus,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        ValidateShopId(shopId);

        var distinct = skus
            .Where(s => !string.IsNullOrWhiteSpace(s))
            .Select(s => s.Trim())
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();

        var endpoint = SellerShopUrl(normalizedBaseUrl, shopId, "/by-sku");
        if (distinct.Count == 0)
        {
            using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(30));
            using var req = CreateJsonRequest(HttpMethod.Post, endpoint, apiToken, machineCode, new SellerShopBySkuRequest([]));
            using var resp = await _http.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);
            await EnsureSuccessOrThrowAsync(resp, $"Get seller shop products by SKU (shop {shopId})", timeoutCts.Token).ConfigureAwait(false);
            return await ReadJsonAsync<SellerShopBySkuResponse>(resp, "seller-shops by-sku", timeoutCts.Token).ConfigureAwait(false);
        }

        var synced = false;
        DateTimeOffset? lastSyncAt = null;
        var items = new List<SellerShopProduct>();
        var seenItemIds = new HashSet<long>();

        foreach (var lot in distinct.Chunk(SellerShopLimits.MaxSkusPerCall))
        {
            using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(60));
            using var req = CreateJsonRequest(HttpMethod.Post, endpoint, apiToken, machineCode, new SellerShopBySkuRequest([.. lot]));
            using var resp = await _http.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);
            await EnsureSuccessOrThrowAsync(resp, $"Get seller shop products by SKU (shop {shopId})", timeoutCts.Token).ConfigureAwait(false);
            var page = await ReadJsonAsync<SellerShopBySkuResponse>(resp, "seller-shops by-sku", timeoutCts.Token).ConfigureAwait(false);
            synced |= page.Synced;
            lastSyncAt ??= page.LastSyncAt;
            foreach (var item in page.Items ?? [])
            {
                if (seenItemIds.Add(item.ItemId))
                {
                    items.Add(item);
                }
            }
        }

        return new SellerShopBySkuResponse(synced, lastSyncAt, items);
    }

    public async Task<(HttpStatusCode Status, PublicMediaUploadResponse? Body, string? ErrorCode)> UploadPublicMediaAsync(
        string? baseUrl,
        string? apiToken,
        byte[] image,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(image);
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(90));
        using var req = CreateRequest(HttpMethod.Put, normalizedBaseUrl + HubRoutes.PublicMedia, apiToken, machineCode);
        req.Content = new ByteArrayContent(image);
        req.Content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");

        using var resp = await _http.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);
        if (resp.IsSuccessStatusCode)
        {
            PublicMediaUploadResponse? body;
            try
            {
                var bodyText = await resp.Content.ReadAsStringAsync(timeoutCts.Token).ConfigureAwait(false);
                body = JsonSerializer.Deserialize<PublicMediaUploadResponse>(bodyText, SidecarJson.HubJsonOptions);
            }
            catch (JsonException) { body = null; }
            catch (NotSupportedException) { body = null; }

            if (body is null) return (HttpStatusCode.BadGateway, null, "bad-response");
            if (string.IsNullOrWhiteSpace(body.Url)) return (HttpStatusCode.BadGateway, null, "url-missing");
            if (!IsPublicHttpsUrl(body.Url)) return (HttpStatusCode.BadGateway, null, "url-not-public");
            return (resp.StatusCode, body, null);
        }

        var errCode = await TryReadErrorCodeAsync(resp, timeoutCts.Token).ConfigureAwait(false);
        return (resp.StatusCode, null, errCode);
    }

    public async Task<bool> DeletePublicMediaAsync(
        string? baseUrl,
        string? apiToken,
        string path,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        if (!TryNormalizeBaseUrl(baseUrl, out var normalizedBaseUrl, out _))
        {
            return false;
        }

        var prefix = HubRoutes.PublicMedia + "/";
        if (string.IsNullOrEmpty(path) || !path.StartsWith(prefix, StringComparison.Ordinal)
            || path.Length == prefix.Length || path.IndexOf('/', prefix.Length) >= 0)
        {
            return false;
        }

        try
        {
            using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(15));
            var url = normalizedBaseUrl + prefix + Uri.EscapeDataString(path[prefix.Length..]);
            using var req = CreateRequest(HttpMethod.Delete, url, apiToken, machineCode);
            using var resp = await _http.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);
            return resp.StatusCode is HttpStatusCode.OK or HttpStatusCode.NotFound;
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { return false; }
        catch (OperationCanceledException) { throw; }
        catch { return false; }
    }

    public async Task<(HttpStatusCode Status, SourceImageLinksResponse? Body, string? ErrorCode)> GetSourceImageLinksAsync(
        string? baseUrl,
        string? apiToken,
        string shopKey,
        IEnumerable<string> ids,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        if (string.IsNullOrEmpty(shopKey) || shopKey.Length > SourceImageLimits.MaxShopKeyLength)
        {
            throw new ArgumentException($"shopKey must be 1..{SourceImageLimits.MaxShopKeyLength} characters.", nameof(shopKey));
        }

        var all = DistinctValidSourceIds(ids);
        var items = new List<SourceImageLink>();
        var missing = new List<string>();
        var endpoint = normalizedBaseUrl + HubRoutes.SourceImagesLinks;

        foreach (var lot in all.Chunk(SourceImageLimits.MaxIdsPerCall))
        {
            using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(45));
            using var req = CreateJsonRequest(HttpMethod.Post, endpoint, apiToken, machineCode, new SourceImageLinksRequest(shopKey, [.. lot]));
            using var resp = await _http.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);
            if (!resp.IsSuccessStatusCode)
            {
                return (resp.StatusCode, null, await TryReadErrorCodeAsync(resp, timeoutCts.Token).ConfigureAwait(false));
            }

            SourceImageLinksResponse? body;
            try
            {
                var bodyText = await resp.Content.ReadAsStringAsync(timeoutCts.Token).ConfigureAwait(false);
                body = JsonSerializer.Deserialize<SourceImageLinksResponse>(bodyText, SidecarJson.HubJsonOptions);
            }
            catch (JsonException) { body = null; }
            catch (NotSupportedException) { body = null; }

            if (body?.Items is null || body.Missing is null) return (HttpStatusCode.BadGateway, null, "bad-response");
            if (body.Items.Any(i => !IsPublicHttpsUrl(i.Url))) return (HttpStatusCode.BadGateway, null, "url-not-public");
            items.AddRange(body.Items);
            missing.AddRange(body.Missing);
        }

        return (HttpStatusCode.OK, new SourceImageLinksResponse(items, missing), null);
    }

    public async Task<(HttpStatusCode Status, SourceImageLinksBatchResponse? Body, string? ErrorCode)> GetSourceImageLinksBatchAsync(
        string? baseUrl,
        string? apiToken,
        IReadOnlyList<(string ShopKey, IEnumerable<string> Ids)> requests,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(requests);
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);

        var order = new List<string>();
        var byShop = new Dictionary<string, List<string>>(StringComparer.Ordinal);
        var seenByShop = new Dictionary<string, HashSet<string>>(StringComparer.Ordinal);
        foreach (var (shopKey, ids) in requests)
        {
            if (string.IsNullOrEmpty(shopKey) || shopKey.Length > SourceImageLimits.MaxShopKeyLength)
            {
                throw new ArgumentException($"shopKey must be 1..{SourceImageLimits.MaxShopKeyLength} characters.", nameof(requests));
            }

            var valid = DistinctValidSourceIds(ids);
            if (!byShop.TryGetValue(shopKey, out var list))
            {
                order.Add(shopKey);
                byShop[shopKey] = list = [];
                seenByShop[shopKey] = new HashSet<string>(StringComparer.Ordinal);
            }

            var seen = seenByShop[shopKey];
            foreach (var id in valid)
            {
                if (seen.Add(id)) list.Add(id);
            }
        }

        if (order.Count == 0)
        {
            return (HttpStatusCode.OK, new SourceImageLinksBatchResponse([]), null);
        }

        var subGroups = new List<SourceImageLinksRequest>();
        foreach (var shop in order)
        {
            var ids = byShop[shop];
            if (ids.Count == 0) continue;
            foreach (var lo in ids.Chunk(SourceImageLimits.MaxIdsPerCall))
            {
                subGroups.Add(new SourceImageLinksRequest(shop, [.. lo]));
            }
        }

        if (subGroups.Count == 0)
        {
            return (HttpStatusCode.OK, new SourceImageLinksBatchResponse(
                order.Select(s => new SourceImageLinksBatchGroup(s, [], [])).ToList()), null);
        }

        var mergedItems = order.ToDictionary(s => s, _ => new List<SourceImageLink>(), StringComparer.Ordinal);
        var mergedMissing = order.ToDictionary(s => s, _ => new List<string>(), StringComparer.Ordinal);
        var fallbackSingle = false;
        var idx = 0;
        var endpoint = normalizedBaseUrl + HubRoutes.SourceImagesLinksBatch;

        while (idx < subGroups.Count && !fallbackSingle)
        {
            var chunk = new List<SourceImageLinksRequest>();
            var count = 0;
            while (idx < subGroups.Count
                   && chunk.Count < SourceImageLimits.MaxBatchGroups
                   && count + subGroups[idx].Ids!.Count <= SourceImageLimits.MaxBatchTotalIds)
            {
                chunk.Add(subGroups[idx]);
                count += subGroups[idx].Ids!.Count;
                idx++;
            }

            using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(45));
            using var req = CreateJsonRequest(HttpMethod.Post, endpoint, apiToken, machineCode, new SourceImageLinksBatchRequest(chunk));
            using var resp = await _http.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);
            if (resp.StatusCode is HttpStatusCode.NotFound or HttpStatusCode.MethodNotAllowed)
            {
                fallbackSingle = true;
                break;
            }

            if (!resp.IsSuccessStatusCode)
            {
                return (resp.StatusCode, null, await TryReadErrorCodeAsync(resp, timeoutCts.Token).ConfigureAwait(false));
            }

            SourceImageLinksBatchResponse? body;
            try
            {
                var bodyText = await resp.Content.ReadAsStringAsync(timeoutCts.Token).ConfigureAwait(false);
                body = JsonSerializer.Deserialize<SourceImageLinksBatchResponse>(bodyText, SidecarJson.HubJsonOptions);
            }
            catch (JsonException) { body = null; }
            catch (NotSupportedException) { body = null; }

            if (body?.Groups is null || body.Groups.Count != chunk.Count)
            {
                return (HttpStatusCode.BadGateway, null, "bad-response");
            }

            for (var i = 0; i < body.Groups.Count; i++)
            {
                var g = body.Groups[i];
                if (g?.Items is null || g.Missing is null || !string.Equals(g.ShopKey, chunk[i].ShopKey, StringComparison.Ordinal))
                {
                    return (HttpStatusCode.BadGateway, null, "bad-response");
                }

                if (g.Items.Any(x => !IsPublicHttpsUrl(x.Url)))
                {
                    return (HttpStatusCode.BadGateway, null, "url-not-public");
                }

                mergedItems[g.ShopKey].AddRange(g.Items);
                mergedMissing[g.ShopKey].AddRange(g.Missing);
            }
        }

        if (fallbackSingle)
        {
            foreach (var shop in order)
            {
                mergedItems[shop].Clear();
                mergedMissing[shop].Clear();
            }

            using var gate = new SemaphoreSlim(8, 8);
            var results = await Task.WhenAll(order.Select(async shop =>
            {
                await gate.WaitAsync(ct).ConfigureAwait(false);
                try
                {
                    var res = await GetSourceImageLinksAsync(normalizedBaseUrl, apiToken, shop, byShop[shop], machineCode, ct).ConfigureAwait(false);
                    return (Shop: shop, res.Status, res.Body, res.ErrorCode);
                }
                finally { gate.Release(); }
            })).ConfigureAwait(false);

            foreach (var (shop, status, body, error) in results)
            {
                if (body is null) return (status, null, error);
                mergedItems[shop].AddRange(body.Items);
                mergedMissing[shop].AddRange(body.Missing);
            }
        }

        return (HttpStatusCode.OK, new SourceImageLinksBatchResponse(
            order.Select(s => new SourceImageLinksBatchGroup(s, mergedItems[s], mergedMissing[s])).ToList()), null);
    }

    public async Task<SourceImageStatsResponse> GetSourceImageStatsAsync(
        string? baseUrl,
        string? apiToken,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(15));
        using var req = CreateRequest(HttpMethod.Get, normalizedBaseUrl + HubRoutes.SourceImagesStats, apiToken, machineCode);
        using var resp = await _http.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);
        await EnsureSuccessOrThrowAsync(resp, "Get source image stats", timeoutCts.Token).ConfigureAwait(false);
        return await ReadJsonAsync<SourceImageStatsResponse>(resp, "source-images/stats", timeoutCts.Token).ConfigureAwait(false);
    }

    public async Task<SourceImageDeleteAllResponse> DeleteAllSourceImagesAsync(
        string? baseUrl,
        string? apiToken,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(45));
        using var req = CreateJsonRequest(
            HttpMethod.Delete,
            normalizedBaseUrl + HubRoutes.SourceImages,
            apiToken,
            machineCode,
            new SourceImageDeleteAllRequest(SourceImageLimits.DeleteAllConfirm));
        using var resp = await _http.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);
        await EnsureSuccessOrThrowAsync(resp, "Delete all source images", timeoutCts.Token).ConfigureAwait(false);
        return await ReadJsonAsync<SourceImageDeleteAllResponse>(resp, "DELETE source-images", timeoutCts.Token).ConfigureAwait(false);
    }

    public static readonly TimeSpan LimitedDownloadIdleTimeout = TimeSpan.FromSeconds(20);
    public static readonly TimeSpan LimitedDownloadTotalTimeout = TimeSpan.FromSeconds(100);

    public async Task<List<ProductSkuRow>> FindProductsBySkusAsync(
        string? baseUrl,
        string? apiToken,
        IEnumerable<string> skus,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(skus);
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        var list = skus
            .Where(s => !string.IsNullOrWhiteSpace(s))
            .Select(s => s.Trim())
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();

        var items = new List<ProductSkuRow>();
        var endpoint = normalizedBaseUrl + HubRoutes.ProductsBySkus;

        foreach (var lot in list.Chunk(SellerShopLimits.MaxSkusPerCall))
        {
            using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(30));
            using var req = CreateJsonRequest(HttpMethod.Post, endpoint, apiToken, machineCode, new ProductBySkusRequest([.. lot]));
            using var resp = await _http.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);
            await EnsureSuccessOrThrowAsync(resp, "Find products by SKUs", timeoutCts.Token).ConfigureAwait(false);
            var body = await ReadJsonAsync<ProductBySkusResponse>(resp, "products by-skus", timeoutCts.Token).ConfigureAwait(false);
            items.AddRange(body.Items ?? []);
        }

        return items;
    }

    public async Task<OrdersPushResult> PushOrdersAsync(
        string? baseUrl,
        string? apiToken,
        OrdersPushRequest req,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(req);
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(60));
        using var httpReq = CreateJsonRequest(
            HttpMethod.Post,
            normalizedBaseUrl + HubRoutes.OrdersPush,
            apiToken,
            machineCode,
            req);
        using var resp = await _http.SendAsync(httpReq, timeoutCts.Token).ConfigureAwait(false);
        await EnsureSuccessOrThrowAsync(resp, "Push orders", timeoutCts.Token).ConfigureAwait(false);
        return await ReadJsonAsync<OrdersPushResult>(resp, HubRoutes.OrdersPush, timeoutCts.Token).ConfigureAwait(false);
    }

    public async Task<bool> PushOrdersShopVisitAsync(
        string? baseUrl,
        string? apiToken,
        OrdersShopVisitRequest req,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(req);
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(15));
        using var httpReq = CreateJsonRequest(
            HttpMethod.Post,
            normalizedBaseUrl + HubRoutes.OrdersShopVisit,
            apiToken,
            machineCode,
            req);
        using var resp = await _http.SendAsync(httpReq, timeoutCts.Token).ConfigureAwait(false);
        await EnsureSuccessOrThrowAsync(resp, "Report orders shop visit", timeoutCts.Token).ConfigureAwait(false);
        return true;
    }

    public async Task<bool> ReportOrdersAppAlertAsync(
        string? baseUrl,
        string? apiToken,
        OrdersAppAlertRequest payload,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(payload);
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(15));
        using var httpReq = CreateJsonRequest(
            HttpMethod.Post,
            normalizedBaseUrl + HubRoutes.OrdersAppAlert,
            apiToken,
            machineCode,
            payload);
        using var resp = await _http.SendAsync(httpReq, timeoutCts.Token).ConfigureAwait(false);
        await EnsureSuccessOrThrowAsync(resp, "Report orders app alert", timeoutCts.Token).ConfigureAwait(false);
        return true;
    }

    public async Task<OrdersSlipPushResult> UploadOrderSlipsAsync(
        string? baseUrl,
        string? apiToken,
        OrdersSlipPushRequest req,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(req);
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(120));
        using var httpReq = CreateJsonRequest(
            HttpMethod.Post,
            normalizedBaseUrl + HubRoutes.OrdersSlip,
            apiToken,
            machineCode,
            req);
        using var resp = await _http.SendAsync(httpReq, timeoutCts.Token).ConfigureAwait(false);
        await EnsureSuccessOrThrowAsync(resp, "Upload order slips", timeoutCts.Token).ConfigureAwait(false);
        return await ReadJsonAsync<OrdersSlipPushResult>(resp, HubRoutes.OrdersSlip, timeoutCts.Token).ConfigureAwait(false);
    }

    public Task<long> UpsertPickupAlertAsync(
        string? baseUrl,
        string? apiToken,
        OrdersPickupAlertRequest req,
        string? machineCode = null,
        CancellationToken ct = default)
        => PostPickupAlertLayRevAsync(
            baseUrl,
            apiToken,
            HubRoutes.OrdersPickupAlertsUpsert,
            "Upsert pickup alert",
            req,
            machineCode,
            ct);

    public Task<long> DismissPickupAlertAsync(
        string? baseUrl,
        string? apiToken,
        OrdersPickupAlertRequest req,
        string? machineCode = null,
        CancellationToken ct = default)
        => PostPickupAlertLayRevAsync(
            baseUrl,
            apiToken,
            HubRoutes.OrdersPickupAlertsDismiss,
            "Dismiss pickup alert",
            req,
            machineCode,
            ct);

    public async Task<OrdersSharedConfig?> GetOrdersConfigAsync(
        string? baseUrl,
        string? apiToken,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(15));
        using var httpReq = CreateRequest(
            HttpMethod.Get,
            normalizedBaseUrl + HubRoutes.OrdersConfig,
            apiToken,
            machineCode);
        using var resp = await _http.SendAsync(httpReq, timeoutCts.Token).ConfigureAwait(false);
        await EnsureSuccessOrThrowAsync(resp, "Get orders config", timeoutCts.Token).ConfigureAwait(false);

        var bodyText = await resp.Content.ReadAsStringAsync(timeoutCts.Token).ConfigureAwait(false);
        if (string.IsNullOrWhiteSpace(bodyText))
        {
            return null;
        }

        return JsonSerializer.Deserialize<OrdersSharedConfig>(bodyText, SidecarJson.HubJsonOptions);
    }

    public async Task<List<KmProfileItemDto>> GetKmProfilesAsync(
        string? baseUrl,
        string? apiToken,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(15));
        using var httpReq = CreateRequest(
            HttpMethod.Get,
            normalizedBaseUrl + HubRoutes.KmProfiles,
            apiToken,
            machineCode);
        using var resp = await _http.SendAsync(httpReq, timeoutCts.Token).ConfigureAwait(false);
        await EnsureSuccessOrThrowAsync(resp, "Get KM profiles", timeoutCts.Token).ConfigureAwait(false);

        var bodyText = await resp.Content.ReadAsStringAsync(timeoutCts.Token).ConfigureAwait(false);
        if (string.IsNullOrWhiteSpace(bodyText))
        {
            return [];
        }

        return JsonSerializer.Deserialize<List<KmProfileItemDto>>(bodyText, SidecarJson.HubJsonOptions) ?? [];
    }

    public async Task<KmProfilesResponse> PushKmProfilesAsync(
        string? baseUrl,
        string? apiToken,
        KmProfilesPushRequest req,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(req);
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(30));
        using var httpReq = CreateJsonRequest(
            HttpMethod.Post,
            normalizedBaseUrl + HubRoutes.KmProfiles,
            apiToken,
            machineCode,
            req);
        using var resp = await _http.SendAsync(httpReq, timeoutCts.Token).ConfigureAwait(false);
        await EnsureSuccessOrThrowAsync(resp, "Push KM profiles", timeoutCts.Token).ConfigureAwait(false);

        var bodyText = await resp.Content.ReadAsStringAsync(timeoutCts.Token).ConfigureAwait(false);
        return ParseKmProfilesResponse(bodyText);
    }

    internal static KmProfilesResponse ParseKmProfilesResponse(string? bodyText)
    {
        if (string.IsNullOrWhiteSpace(bodyText))
        {
            return new KmProfilesResponse();
        }

        try
        {
            return JsonSerializer.Deserialize<KmProfilesResponse>(bodyText, SidecarJson.HubJsonOptions)
                ?? new KmProfilesResponse();
        }
        catch (JsonException)
        {
            return new KmProfilesResponse();
        }
    }

    public async Task<bool> PostOrdersConfigAsync(
        string? baseUrl,
        string? apiToken,
        OrdersSharedConfig cfg,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(cfg);
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(15));
        using var httpReq = CreateJsonRequest(
            HttpMethod.Post,
            normalizedBaseUrl + HubRoutes.OrdersConfig,
            apiToken,
            machineCode,
            cfg);
        using var resp = await _http.SendAsync(httpReq, timeoutCts.Token).ConfigureAwait(false);
        await EnsureSuccessOrThrowAsync(resp, "Post orders config", timeoutCts.Token).ConfigureAwait(false);
        return true;
    }

    public async Task<List<OrdersPickupAlertItem>> GetPickupAlertsAsync(
        string? baseUrl,
        string? apiToken,
        string accountLogin,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        var url = $"{normalizedBaseUrl}{HubRoutes.OrdersPickupAlerts}?accountLogin={Uri.EscapeDataString(accountLogin ?? string.Empty)}";
        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(15));
        using var httpReq = CreateRequest(HttpMethod.Get, url, apiToken, machineCode);
        using var resp = await _http.SendAsync(httpReq, timeoutCts.Token).ConfigureAwait(false);
        await EnsureSuccessOrThrowAsync(resp, "Get pickup alerts", timeoutCts.Token).ConfigureAwait(false);

        var bodyText = await resp.Content.ReadAsStringAsync(timeoutCts.Token).ConfigureAwait(false);
        if (string.IsNullOrWhiteSpace(bodyText))
        {
            return [];
        }

        return JsonSerializer.Deserialize<List<OrdersPickupAlertItem>>(bodyText, SidecarJson.HubJsonOptions) ?? [];
    }

    public async Task<SharedOrderStatisticsDto?> GetOrderStatisticsAsync(
        string? baseUrl,
        string? apiToken,
        DateTime fromUtc,
        DateTime toUtcExclusive,
        string? shopLogin,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        if (!TryNormalizeBaseUrl(baseUrl, out var normalizedBaseUrl, out _))
        {
            return null;
        }

        var fromUtcIso = (fromUtc.Kind == DateTimeKind.Utc ? fromUtc : fromUtc.ToUniversalTime())
            .ToString("o", CultureInfo.InvariantCulture);
        var toUtcIso = (toUtcExclusive.Kind == DateTimeKind.Utc ? toUtcExclusive : toUtcExclusive.ToUniversalTime())
            .ToString("o", CultureInfo.InvariantCulture);
        var url = $"{normalizedBaseUrl}{HubRoutes.OrdersStats}?fromUtc={Uri.EscapeDataString(fromUtcIso)}"
            + $"&toUtc={Uri.EscapeDataString(toUtcIso)}";
        if (!string.IsNullOrWhiteSpace(shopLogin))
        {
            url += $"&shop={Uri.EscapeDataString(shopLogin.Trim())}";
        }

        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(15));
        try
        {
            using var httpReq = CreateRequest(HttpMethod.Get, url, apiToken, machineCode);
            using var resp = await _http.SendAsync(httpReq, timeoutCts.Token).ConfigureAwait(false);
            if (!resp.IsSuccessStatusCode)
            {
                return null;
            }

            var bodyText = await resp.Content.ReadAsStringAsync(timeoutCts.Token).ConfigureAwait(false);
            if (string.IsNullOrWhiteSpace(bodyText))
            {
                return null;
            }

            return JsonSerializer.Deserialize<SharedOrderStatisticsDto>(bodyText, SidecarJson.HubJsonOptions);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch
        {
            return null;
        }
    }

    public async Task PushOrdersAccountsAsync(
        string? baseUrl,
        string? apiToken,
        OrdersAccountsPushRequest req,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(req);
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(15));
        using var httpReq = CreateJsonRequest(
            HttpMethod.Post,
            normalizedBaseUrl + HubRoutes.OrdersAccounts,
            apiToken,
            machineCode,
            req);
        using var resp = await _http.SendAsync(httpReq, timeoutCts.Token).ConfigureAwait(false);
        await EnsureSuccessOrThrowAsync(resp, "Push orders accounts", timeoutCts.Token).ConfigureAwait(false);
    }

    public async Task<List<OrdersDirectoryAccountDto>?> GetOrdersAccountsDirectoryAsync(
        string? baseUrl,
        string? apiToken,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        if (!TryNormalizeBaseUrl(baseUrl, out var normalizedBaseUrl, out _))
        {
            return null;
        }

        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(15));
        try
        {
            using var httpReq = CreateRequest(
                HttpMethod.Get,
                normalizedBaseUrl + HubRoutes.OrdersAccountsDirectory,
                apiToken,
                machineCode);
            using var resp = await _http.SendAsync(httpReq, timeoutCts.Token).ConfigureAwait(false);
            if (!resp.IsSuccessStatusCode)
            {
                return null;
            }

            var bodyText = await resp.Content.ReadAsStringAsync(timeoutCts.Token).ConfigureAwait(false);
            if (string.IsNullOrWhiteSpace(bodyText))
            {
                return null;
            }

            return JsonSerializer.Deserialize<List<OrdersDirectoryAccountDto>>(bodyText, SidecarJson.HubJsonOptions);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch
        {
            return null;
        }
    }

    public async Task<List<HubPrepareStatItem>?> GetPrepareStatsAsync(
        string? baseUrl,
        string? apiToken,
        string dayKey,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        if (!TryNormalizeBaseUrl(baseUrl, out var normalizedBaseUrl, out _))
        {
            return null;
        }

        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(15));
        try
        {
            var url = $"{normalizedBaseUrl}{HubRoutes.PrepareStats}?day={Uri.EscapeDataString(dayKey ?? string.Empty)}";
            using var httpReq = CreateRequest(HttpMethod.Get, url, apiToken, machineCode);
            using var resp = await _http.SendAsync(httpReq, timeoutCts.Token).ConfigureAwait(false);
            if (!resp.IsSuccessStatusCode)
            {
                return null;
            }

            var bodyText = await resp.Content.ReadAsStringAsync(timeoutCts.Token).ConfigureAwait(false);
            if (string.IsNullOrWhiteSpace(bodyText))
            {
                return null;
            }

            return JsonSerializer.Deserialize<List<HubPrepareStatItem>>(bodyText, SidecarJson.HubJsonOptions);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch
        {
            return null;
        }
    }

    public async Task<MachineHeartbeatResponse?> MachineHeartbeatAsync(
        string? baseUrl,
        string? apiToken,
        MachineHeartbeatRequest req,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(req);
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(15));
        using var httpReq = CreateJsonRequest(
            HttpMethod.Post,
            normalizedBaseUrl + HubRoutes.MachineHeartbeat,
            apiToken,
            req.MachineId,
            req);
        using var resp = await _http.SendAsync(httpReq, timeoutCts.Token).ConfigureAwait(false);
        await EnsureSuccessOrThrowAsync(resp, "Machine heartbeat", timeoutCts.Token).ConfigureAwait(false);

        try
        {
            var bodyText = await resp.Content.ReadAsStringAsync(timeoutCts.Token).ConfigureAwait(false);
            if (string.IsNullOrWhiteSpace(bodyText))
            {
                return null;
            }

            return JsonSerializer.Deserialize<MachineHeartbeatResponse>(bodyText, SidecarJson.HubJsonOptions);
        }
        catch (JsonException)
        {
            return null;
        }
        catch (NotSupportedException)
        {
            return null;
        }
    }

    public async Task AckOrdersCommandAsync(
        string? baseUrl,
        string? apiToken,
        OrdersCommandAckRequest req,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(req);
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(15));
        using var httpReq = CreateJsonRequest(
            HttpMethod.Post,
            normalizedBaseUrl + HubRoutes.OrdersCommandsAck,
            apiToken,
            machineCode,
            req);
        using var resp = await _http.SendAsync(httpReq, timeoutCts.Token).ConfigureAwait(false);
        await EnsureSuccessOrThrowAsync(resp, "Ack orders command", timeoutCts.Token).ConfigureAwait(false);
    }

    private async Task<long> PostPickupAlertLayRevAsync(
        string? baseUrl,
        string? apiToken,
        string route,
        string operation,
        OrdersPickupAlertRequest req,
        string? machineCode,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(req);
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(15));
        using var httpReq = CreateJsonRequest(
            HttpMethod.Post,
            normalizedBaseUrl + route,
            apiToken,
            machineCode,
            req);
        using var resp = await _http.SendAsync(httpReq, timeoutCts.Token).ConfigureAwait(false);
        await EnsureSuccessOrThrowAsync(resp, operation, timeoutCts.Token).ConfigureAwait(false);

        var bodyText = await resp.Content.ReadAsStringAsync(timeoutCts.Token).ConfigureAwait(false);
        if (string.IsNullOrWhiteSpace(bodyText))
        {
            return 0;
        }

        try
        {
            var ack = JsonSerializer.Deserialize<OrdersPickupAlertAck>(bodyText, SidecarJson.HubJsonOptions);
            return ack?.Rev ?? 0;
        }
        catch (JsonException)
        {
            return 0;
        }
    }

    public async Task<int> MarkProductsSoldBySkuAsync(
        string? baseUrl,
        string? apiToken,
        IReadOnlyList<string> skus,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(skus);
        if (skus.Count == 0)
        {
            return 0;
        }

        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(60));
        using var httpReq = CreateJsonRequest(
            HttpMethod.Post,
            normalizedBaseUrl + HubRoutes.ProductsMarkSoldBySku,
            apiToken,
            machineCode,
            new ProductMarkSoldBySkuRequest(skus));
        using var resp = await _http.SendAsync(httpReq, timeoutCts.Token).ConfigureAwait(false);
        await EnsureSuccessOrThrowAsync(resp, "Mark products sold by SKU", timeoutCts.Token).ConfigureAwait(false);

        var bodyText = await resp.Content.ReadAsStringAsync(timeoutCts.Token).ConfigureAwait(false);
        if (string.IsNullOrWhiteSpace(bodyText))
        {
            return skus.Count;
        }

        try
        {
            var parsed = JsonSerializer.Deserialize<ProductCountResponse>(bodyText, SidecarJson.HubJsonOptions);
            return parsed?.Count ?? skus.Count;
        }
        catch (JsonException)
        {
            return skus.Count;
        }
    }

    public async Task<List<FileManifestEntry>> GetFileManifestAsync(
        string? baseUrl,
        string? apiToken,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        using var timeoutCts = CreateTimeoutCts(ct, TimeSpan.FromSeconds(30));
        using var req = CreateRequest(HttpMethod.Get, normalizedBaseUrl + HubRoutes.Manifest, apiToken, machineCode);
        using var resp = await _http.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);
        await EnsureSuccessOrThrowAsync(resp, "Get file manifest", timeoutCts.Token).ConfigureAwait(false);
        var bodyText = await resp.Content.ReadAsStringAsync(timeoutCts.Token).ConfigureAwait(false);
        return JsonSerializer.Deserialize<List<FileManifestEntry>>(bodyText, SidecarJson.HubJsonOptions) ?? [];
    }

    public async Task<byte[]?> DownloadFileBytesLimitedAsync(
        string? baseUrl,
        string? apiToken,
        string name,
        int maxBytes,
        TimeSpan idleTimeout,
        TimeSpan totalTimeout,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        var url = normalizedBaseUrl + HubRoutes.Files + EncodePath(name);

        using var total = CancellationTokenSource.CreateLinkedTokenSource(ct);
        total.CancelAfter(totalTimeout);
        using var idle = CancellationTokenSource.CreateLinkedTokenSource(total.Token);

        try
        {
            idle.CancelAfter(totalTimeout);
            using var req = CreateRequest(HttpMethod.Get, url, apiToken, machineCode);
            using var resp = await _http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, idle.Token).ConfigureAwait(false);
            if (resp.StatusCode == HttpStatusCode.NotFound) return null;
            await EnsureSuccessOrThrowAsync(resp, $"Download file '{name}'", idle.Token).ConfigureAwait(false);
            if (resp.Content.Headers.ContentLength is { } declared && declared > maxBytes)
            {
                throw new InvalidDataException($"Hub khai {declared} byte, vượt trần {maxBytes}.");
            }

            await using var src = await resp.Content.ReadAsStreamAsync(idle.Token).ConfigureAwait(false);
            using var ms = new MemoryStream();
            var buffer = new byte[16 * 1024];
            while (true)
            {
                idle.CancelAfter(idleTimeout);
                var n = await src.ReadAsync(buffer, idle.Token).ConfigureAwait(false);
                if (n == 0) break;
                if (ms.Length + n > maxBytes)
                {
                    throw new InvalidDataException($"Hub gửi quá trần {maxBytes} byte.");
                }

                ms.Write(buffer, 0, n);
            }

            return ms.ToArray();
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new TimeoutException("Hub không gửi đủ file trong thời hạn.");
        }
    }

    public async Task<bool> DownloadFileToPathLimitedAsync(
        string? baseUrl,
        string? apiToken,
        string name,
        string destPath,
        long maxBytes,
        TimeSpan idleTimeout,
        TimeSpan totalTimeout,
        string? machineCode = null,
        CancellationToken ct = default)
    {
        var normalizedBaseUrl = RequireBaseUrl(baseUrl);
        var url = normalizedBaseUrl + HubRoutes.Files + EncodePath(name);

        using var total = CancellationTokenSource.CreateLinkedTokenSource(ct);
        total.CancelAfter(totalTimeout);
        using var idle = CancellationTokenSource.CreateLinkedTokenSource(total.Token);

        var dir = Path.GetDirectoryName(destPath);
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
        var created = false;

        try
        {
            idle.CancelAfter(totalTimeout);
            using var req = CreateRequest(HttpMethod.Get, url, apiToken, machineCode);
            using var resp = await _http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, idle.Token).ConfigureAwait(false);
            if (resp.StatusCode == HttpStatusCode.NotFound) return false;
            await EnsureSuccessOrThrowAsync(resp, $"Download file '{name}'", idle.Token).ConfigureAwait(false);
            if (resp.Content.Headers.ContentLength is { } declared && declared > maxBytes)
            {
                throw new InvalidDataException($"Hub khai {declared} byte, vượt trần {maxBytes}.");
            }

            await using var src = await resp.Content.ReadAsStreamAsync(idle.Token).ConfigureAwait(false);
            await using var dst = new FileStream(destPath, FileMode.Create, FileAccess.Write, FileShare.None, 81920, useAsync: true);
            created = true;
            var buffer = new byte[81920];
            long sum = 0;
            while (true)
            {
                idle.CancelAfter(idleTimeout);
                var n = await src.ReadAsync(buffer, idle.Token).ConfigureAwait(false);
                if (n == 0) break;
                sum += n;
                if (sum > maxBytes)
                {
                    throw new InvalidDataException($"Hub gửi quá trần {maxBytes} byte.");
                }

                await dst.WriteAsync(buffer.AsMemory(0, n), idle.Token).ConfigureAwait(false);
            }

            return true;
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            DeletePartial(destPath, created);
            throw new TimeoutException("Hub không gửi đủ file trong thời hạn.");
        }
        catch
        {
            DeletePartial(destPath, created);
            throw;
        }

        static void DeletePartial(string path, bool created)
        {
            if (created)
            {
                try { File.Delete(path); } catch { }
            }
        }
    }

    private static string EncodePath(string name) =>
        string.Join('/', name.Replace('\\', '/').Split('/').Select(Uri.EscapeDataString));

    internal static bool IsPublicHttpsUrl(string? url)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var u) || u.Scheme != Uri.UriSchemeHttps) return false;
        var host = u.IdnHost.Trim('[', ']').TrimEnd('.');
        if (host.Length == 0 || host.Equals("localhost", StringComparison.OrdinalIgnoreCase)
            || host.EndsWith(".localhost", StringComparison.OrdinalIgnoreCase)) return false;
        if (!IPAddress.TryParse(host, out var ip)) return host.Contains('.');
        if (ip.IsIPv4MappedToIPv6) ip = ip.MapToIPv4();
        if (IPAddress.IsLoopback(ip)) return false;
        var b = ip.GetAddressBytes();
        if (ip.AddressFamily == System.Net.Sockets.AddressFamily.InterNetworkV6)
            return !(ip.Equals(IPAddress.IPv6Any) || (b[0] == 0xFE && (b[1] & 0xC0) == 0x80) || (b[0] & 0xFE) == 0xFC);
        return !(b[0] == 0 || b[0] == 10 || (b[0] == 100 && (b[1] & 0xC0) == 64) || (b[0] == 169 && b[1] == 254)
                 || (b[0] == 172 && b[1] >= 16 && b[1] <= 31) || (b[0] == 192 && b[1] == 168));
    }

    private static List<string> DistinctValidSourceIds(IEnumerable<string> ids)
    {
        var all = ids.Distinct(StringComparer.Ordinal).ToList();
        var bad = all.FirstOrDefault(i => !SourceImageLimits.IsValidId(i));
        if (bad is not null || all.Contains(null!))
        {
            throw new ArgumentException($"Invalid source image id: '{bad}'.", nameof(ids));
        }

        return all;
    }

    public void Dispose()
    {
        if (_ownsHttpClient)
        {
            _http.Dispose();
        }
    }

    internal static string NormalizeBaseUrl(string? baseUrl)
    {
        return (baseUrl ?? string.Empty).Trim().TrimEnd('/');
    }

    internal static bool TryNormalizeBaseUrl(string? baseUrl, out string normalized, out string error)
    {
        normalized = NormalizeBaseUrl(baseUrl);
        if (string.IsNullOrEmpty(normalized))
        {
            error = "Hub Base URL is not configured.";
            return false;
        }

        if (!Uri.TryCreate(normalized, UriKind.Absolute, out var uri)
            || (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps))
        {
            error = "Hub Base URL must be an absolute http:// or https:// URL.";
            return false;
        }

        error = string.Empty;
        return true;
    }

    private static string RequireBaseUrl(string? baseUrl)
    {
        if (!TryNormalizeBaseUrl(baseUrl, out var normalized, out var error))
        {
            throw new InvalidOperationException(error);
        }

        return normalized;
    }

    private static void ValidateShopId(long shopId)
    {
        if (shopId <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(shopId), "shopId must be greater than 0.");
        }
    }

    private static void ValidateRequestId(long requestId)
    {
        if (requestId <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(requestId), "requestId must be greater than 0.");
        }
    }

    private static string SellerShopUrl(string normalizedBaseUrl, long shopId, string tail) =>
        $"{normalizedBaseUrl}{HubRoutes.SellerShops}/{shopId.ToString(CultureInfo.InvariantCulture)}{tail}";

    private static CancellationTokenSource CreateTimeoutCts(CancellationToken ct, TimeSpan timeout)
    {
        var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(timeout);
        return cts;
    }

    private static HttpRequestMessage CreateRequest(HttpMethod method, string url, string? apiToken, string? machineCode)
    {
        var req = new HttpRequestMessage(method, url);
        if (!string.IsNullOrWhiteSpace(apiToken))
        {
            req.Headers.TryAddWithoutValidation(ApiTokenHeader, apiToken.Trim());
        }

        if (!string.IsNullOrWhiteSpace(machineCode))
        {
            req.Headers.TryAddWithoutValidation(MachineIdHeader, machineCode.Trim());
        }

        return req;
    }

    private static HttpRequestMessage CreateJsonRequest<T>(
        HttpMethod method,
        string url,
        string? apiToken,
        string? machineCode,
        T payload)
    {
        var json = JsonSerializer.Serialize(payload, SidecarJson.HubJsonOptions);
        var req = CreateRequest(method, url, apiToken, machineCode);
        req.Content = new StringContent(json, Encoding.UTF8);
        req.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json") { CharSet = "utf-8" };
        return req;
    }

    private static async Task EnsureSuccessOrThrowAsync(HttpResponseMessage response, string operation, CancellationToken ct)
    {
        if (response.IsSuccessStatusCode)
        {
            return;
        }

        var (code, warnings, message) = await ReadErrorDetailsAsync(response, ct).ConfigureAwait(false);
        throw new HubApiException(
            FormatErrorMessage(operation, response.StatusCode, code, response.ReasonPhrase, warnings, message),
            response.StatusCode,
            code,
            warnings);
    }

    private static string FormatErrorMessage(
        string operation,
        HttpStatusCode statusCode,
        string? errorCode,
        string? reasonPhrase,
        IReadOnlyList<SellerShopDeleteWarning> warnings,
        string? extraMessage)
    {
        var codeText = string.IsNullOrWhiteSpace(errorCode) ? (reasonPhrase ?? "error") : errorCode;
        var parts = new List<string> { $"{operation} failed ({(int)statusCode} {codeText})." };
        if (warnings.Count > 0)
        {
            parts.Add(string.Join(" ", warnings.Select(w => w.Text).Where(t => !string.IsNullOrWhiteSpace(t))));
        }

        if (!string.IsNullOrWhiteSpace(extraMessage))
        {
            parts.Add(extraMessage);
        }

        return string.Join(" ", parts);
    }

    private static async Task<T> ReadJsonAsync<T>(HttpResponseMessage response, string endpointLabel, CancellationToken ct)
    {
        var bodyText = await response.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
        return JsonSerializer.Deserialize<T>(bodyText, SidecarJson.HubJsonOptions)
            ?? throw new InvalidOperationException($"Hub returned empty body for {endpointLabel}.");
    }

    private static List<List<SellerShopProductItem?>> BuildChunks(IReadOnlyList<SellerShopProductItem> items, int chunkSize)
    {
        if (items.Count == 0)
        {
            return [[]];
        }

        var chunks = new List<List<SellerShopProductItem?>>((items.Count + chunkSize - 1) / chunkSize);
        for (var i = 0; i < items.Count; i += chunkSize)
        {
            var count = Math.Min(chunkSize, items.Count - i);
            var chunk = new List<SellerShopProductItem?>(count);
            for (var j = 0; j < count; j++)
            {
                chunk.Add(items[i + j]);
            }

            chunks.Add(chunk);
        }

        return chunks;
    }

    private static async Task<string?> TryReadErrorCodeAsync(HttpResponseMessage response, CancellationToken ct)
    {
        var (code, _, _) = await ReadErrorDetailsAsync(response, ct).ConfigureAwait(false);
        return code;
    }

    private static async Task<(string? Code, List<SellerShopDeleteWarning> Warnings, string? ExtraMessage)> ReadErrorDetailsAsync(
        HttpResponseMessage response,
        CancellationToken ct)
    {
        var warnings = new List<SellerShopDeleteWarning>();
        try
        {
            var body = await response.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
            if (string.IsNullOrWhiteSpace(body))
            {
                return (null, warnings, null);
            }

            using var doc = JsonDocument.Parse(body);
            if (doc.RootElement.ValueKind != JsonValueKind.Object)
            {
                return (null, warnings, null);
            }

            string? code = doc.RootElement.TryGetProperty("error", out var errProp) && errProp.ValueKind == JsonValueKind.String
                ? errProp.GetString()
                : null;

            string? extraMessage = doc.RootElement.TryGetProperty("message", out var msgProp) && msgProp.ValueKind == JsonValueKind.String
                ? msgProp.GetString()
                : null;

            if (doc.RootElement.TryGetProperty("warnings", out var warnProp) && warnProp.ValueKind == JsonValueKind.Array)
            {
                foreach (var item in warnProp.EnumerateArray())
                {
                    if (item.ValueKind != JsonValueKind.Object)
                    {
                        continue;
                    }

                    var kind = item.TryGetProperty("kind", out var k) && k.ValueKind == JsonValueKind.String
                        ? k.GetString() ?? string.Empty
                        : string.Empty;
                    var text = item.TryGetProperty("text", out var t) && t.ValueKind == JsonValueKind.String
                        ? t.GetString() ?? string.Empty
                        : string.Empty;
                    if (!string.IsNullOrWhiteSpace(text))
                    {
                        warnings.Add(new SellerShopDeleteWarning(kind, text));
                    }
                }
            }

            if (string.Equals(code, "confirmed-count", StringComparison.Ordinal)
                && doc.RootElement.TryGetProperty("expected", out var expectedProp)
                && expectedProp.ValueKind == JsonValueKind.Number
                && expectedProp.TryGetInt32(out var expectedCount))
            {
                var note = $"Số SP thực tế của yêu cầu là {expectedCount:N0} (SP trùng chỉ tính một lần) — gõ đúng số đó hoặc chọn lại.";
                extraMessage = string.IsNullOrWhiteSpace(extraMessage) ? note : $"{extraMessage} {note}";
            }

            return (code, warnings, extraMessage);
        }
        catch (JsonException)
        {
            return (null, warnings, null);
        }
    }
}
