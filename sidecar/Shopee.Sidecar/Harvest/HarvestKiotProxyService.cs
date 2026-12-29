using System.Collections.Concurrent;
using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Shopee.Sidecar.Harvest;

public sealed record ParsedProxyPoolEntry(
    int LineNumber,
    string Kind,
    string RawText,
    string? NormalizedUrl,
    string MaskedLabel,
    string? KiotKey,
    string? Host,
    int Port,
    string Scheme,
    bool HasAuth,
    bool IsSocks5WithAuth,
    string CanonicalKey);

public sealed record ParsedProxyPoolResult(
    List<ParsedProxyPoolEntry> Entries,
    List<string> Errors,
    List<string> Warnings)
{
    public bool Ok => Errors.Count == 0;
    public int KiotCount => Entries.Count(e => e.Kind == "kiot");
    public int StaticCount => Entries.Count(e => e.Kind == "static");
}

public sealed record KiotApiCallResult(
    bool Ok,
    string? ProxyUrl,
    string? Ip,
    long NextRequestAtMs,
    int? TtlSeconds,
    int? WaitSeconds,
    bool IsKeyFatal,
    string? Error);

public sealed record EffectiveProxySelection(
    string KiotKey,
    string ManualProxy,
    string Region,
    string ProxyType,
    bool FromPool);

/// <summary>
/// Port of legacy <c>KiotProxyClient</c>, <c>SharedProxyEntryParser</c>, <c>ProxyFailure</c>, and <c>ProxyPool</c>.
/// Supports sticky KiotProxy reuse with 30s cache + 15m rate-limit grace cache, static proxy validation &amp;
/// password-safe masking, TCP probing for test, and non-blocking round-robin check pool allocation.
/// </summary>
public sealed class HarvestKiotProxyService : IDisposable
{
    public const string KiotApiBaseUrl = "https://api.kiotproxy.com/api/v1/proxies/";
    public const string Socks5AuthWarning =
        "SOCKS5 có user/pass: một số trình duyệt/Chromium không hỗ trợ xác thực SOCKS5 trực tiếp — nên dùng HTTP proxy nếu có mật khẩu.";

    private static readonly TimeSpan CurrentProxyCacheTtl = TimeSpan.FromSeconds(30);
    private static readonly TimeSpan CurrentProxyGraceTtl = TimeSpan.FromMinutes(15);

    private static readonly Regex WaitPattern = new(
        @"(?:sau|trong)\s*(\d+)\s*giây",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    private static readonly string[] FleetWideStrongMarkers =
    [
        "KEY_EXPIRED",
        "KEY_NOT_FOUND",
        "KEY_DISABLED",
        "INVALID_KEY",
        "Key proxy đã hết hạn",
        "vui lòng gia hạn",
        "không tồn tại key",
        "key hết hạn",
        "key khong ton tai",
        "key het han",
    ];

    private static readonly string[] SingleProxyMarkers =
    [
        "PROXY_NOT_FOUND_BY_KEY",
        "Could not find the proxy being used by key",
    ];

    private static readonly string[] ExpiredWords = ["hết hạn", "het han"];

    private sealed class CachedCurrentEntry
    {
        public required KiotApiCallResult Result { get; init; }
        public required DateTimeOffset FetchedAt { get; init; }
    }

    private sealed class CheckKeyState
    {
        public string MaskedLabel { get; set; } = string.Empty;
        public string? CurrentProxy { get; set; }
        public string? CurrentIp { get; set; }
        public long NextChangeAtMs { get; set; }
    }

    private readonly HttpClient _http;
    private readonly bool _ownsHttp;
    private readonly Func<string, int, int, CancellationToken, Task<bool>> _tcpProbe;
    private readonly Func<DateTimeOffset> _clock;
    private readonly ConcurrentDictionary<string, CachedCurrentEntry> _currentCache = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, SemaphoreSlim> _keyGates = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, CheckKeyState> _checkKeyStates = new(StringComparer.Ordinal);
    private readonly SemaphoreSlim _checkPoolGate = new(1, 1);
    private int _checkCursor;

    public HarvestKiotProxyService(
        HttpClient? httpClient = null,
        Func<string, int, int, CancellationToken, Task<bool>>? tcpProbe = null,
        Func<DateTimeOffset>? clock = null)
    {
        _ownsHttp = httpClient is null;
        _http = httpClient ?? CreateDefaultHttpClient();
        _tcpProbe = tcpProbe ?? DefaultTcpProbeAsync;
        _clock = clock ?? (() => DateTimeOffset.UtcNow);
    }

    private static HttpClient CreateDefaultHttpClient()
    {
        var handler = new SocketsHttpHandler
        {
            UseProxy = false,
            ConnectTimeout = TimeSpan.FromSeconds(10),
        };
        var client = new HttpClient(handler, disposeHandler: true)
        {
            Timeout = TimeSpan.FromSeconds(12),
        };
        client.DefaultRequestHeaders.Add(
            "User-Agent",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36");
        client.DefaultRequestHeaders.Add("Accept", "application/json, text/plain, */*");
        return client;
    }

    public void Dispose()
    {
        if (_ownsHttp)
        {
            _http.Dispose();
        }
    }

    // ── Failure classification ────────────────────────────────────────────────

    public static bool IsFleetWideKeyFailure(string? reason)
    {
        if (string.IsNullOrWhiteSpace(reason)) return false;

        foreach (var marker in FleetWideStrongMarkers)
        {
            if (reason.Contains(marker, StringComparison.OrdinalIgnoreCase)) return true;
        }

        foreach (var marker in SingleProxyMarkers)
        {
            if (reason.Contains(marker, StringComparison.OrdinalIgnoreCase)) return false;
        }

        if (!reason.Contains("key", StringComparison.OrdinalIgnoreCase)) return false;
        foreach (var word in ExpiredWords)
        {
            if (reason.Contains(word, StringComparison.OrdinalIgnoreCase)) return true;
        }

        return false;
    }

    public static bool IsStickyProxyExpiredError(string? reason)
    {
        if (string.IsNullOrWhiteSpace(reason) || IsFleetWideKeyFailure(reason)) return false;

        foreach (var marker in SingleProxyMarkers)
        {
            if (reason.Contains(marker, StringComparison.OrdinalIgnoreCase)) return true;
        }

        if (reason.Contains("PROXY_NOT_FOUND", StringComparison.OrdinalIgnoreCase)) return true;

        foreach (var word in ExpiredWords)
        {
            if (reason.Contains(word, StringComparison.OrdinalIgnoreCase)) return true;
        }

        return false;
    }

    // ── Static/pool parsing & masking ─────────────────────────────────────────

    public static bool LooksLikeStatic(string s)
    {
        if (string.IsNullOrEmpty(s)) return false;
        if (s.Contains("://", StringComparison.Ordinal)) return true;
        if (s.StartsWith('[')) return true;
        if (s.Any(char.IsWhiteSpace)) return true;
        if (!s.Contains(':')) return false;

        var at = s.LastIndexOf('@');
        if (at >= 0 && HasNumericPortAfterColon(s[(at + 1)..])) return true;
        if (HasNumericPortAfterColon(s)) return true;

        var lastColon = s.LastIndexOf(':');
        if (lastColon > 0 && lastColon < s.Length - 1 && s[(lastColon + 1)..].All(char.IsAsciiDigit))
            return true;

        return s.Count(c => c == ':') >= 2;
    }

    public static ParsedProxyPoolResult ParseProxyPoolText(string? rawText, string defaultProxyType = "http")
    {
        if (string.IsNullOrEmpty(rawText))
            return new ParsedProxyPoolResult([], [], []);

        var lines = rawText.Split(["\r\n", "\n", "\r"], StringSplitOptions.None);
        return ParseProxyPoolLines(lines, defaultProxyType);
    }

    public static ParsedProxyPoolResult ParseProxyPoolLines(
        IEnumerable<string?>? lines,
        string defaultProxyType = "http")
    {
        var entries = new List<ParsedProxyPoolEntry>();
        var errors = new List<string>();
        var warnings = new List<string>();
        var seenKiot = new HashSet<string>(StringComparer.Ordinal);
        var seenStatic = new HashSet<string>(StringComparer.Ordinal);
        var hasSocks5Auth = false;

        var lineNo = 0;
        foreach (var raw in lines ?? [])
        {
            lineNo++;
            var trimmed = TrimInvisible(raw ?? string.Empty);
            if (trimmed.Length == 0) continue;

            if (LooksLikeStatic(trimmed))
            {
                if (!TryParseStatic(trimmed, defaultProxyType, out var parsed, out var err) || parsed is null)
                {
                    errors.Add($"Dòng {lineNo}: {err}");
                    continue;
                }

                if (!seenStatic.Add(parsed.CanonicalKey)) continue;
                if (parsed.IsSocks5WithAuth) hasSocks5Auth = true;

                entries.Add(new ParsedProxyPoolEntry(
                    LineNumber: lineNo,
                    Kind: "static",
                    RawText: trimmed,
                    NormalizedUrl: parsed.NormalizedUrl,
                    MaskedLabel: parsed.MaskedUrl,
                    KiotKey: null,
                    Host: parsed.Host,
                    Port: parsed.Port,
                    Scheme: parsed.Scheme,
                    HasAuth: parsed.HasAuth,
                    IsSocks5WithAuth: parsed.IsSocks5WithAuth,
                    CanonicalKey: parsed.CanonicalKey));
            }
            else
            {
                if (trimmed.Any(char.IsWhiteSpace) || HasControlOrInvisible(trimmed))
                {
                    errors.Add($"Dòng {lineNo}: KiotProxy key chứa ký tự không hợp lệ.");
                    continue;
                }

                if (!seenKiot.Add(trimmed)) continue;

                entries.Add(new ParsedProxyPoolEntry(
                    LineNumber: lineNo,
                    Kind: "kiot",
                    RawText: trimmed,
                    NormalizedUrl: null,
                    MaskedLabel: ShopeeBuyerLoginParser.MaskKiotKey(trimmed),
                    KiotKey: trimmed,
                    Host: null,
                    Port: 0,
                    Scheme: ShopeeBuyerLoginParser.NormalizeProxyType(defaultProxyType),
                    HasAuth: false,
                    IsSocks5WithAuth: false,
                    CanonicalKey: "kiot:" + trimmed));
            }
        }

        if (hasSocks5Auth)
        {
            warnings.Add(Socks5AuthWarning);
        }

        return new ParsedProxyPoolResult(entries, errors, warnings);
    }

    public static (bool Ok, string? ProxyUrl, string? MaskedProxy, string? Host, int Port, bool IsSocks5WithAuth, string? Error)
        NormalizeStaticProxyUrl(string? raw, string defaultProxyType = "http")
    {
        if (!TryParseStatic(raw, defaultProxyType, out var parsed, out var error) || parsed is null)
        {
            return (false, null, null, null, 0, false, error);
        }

        return (true, parsed.NormalizedUrl, parsed.MaskedUrl, parsed.Host, parsed.Port, parsed.IsSocks5WithAuth, null);
    }

    public static string MaskProxyUrl(string? raw, string defaultProxyType = "http")
    {
        var trimmed = TrimInvisible(raw ?? string.Empty);
        if (trimmed.Length == 0) return string.Empty;

        if (TryParseStatic(trimmed, defaultProxyType, out var parsed, out _) && parsed is not null)
        {
            return parsed.MaskedUrl;
        }

        // Best-effort fallback masking without exposing raw passwords in malformed entries.
        var sep = trimmed.IndexOf("://", StringComparison.Ordinal);
        var schemePrefix = sep >= 0 ? trimmed[..(sep + 3)] : string.Empty;
        var body = sep >= 0 ? trimmed[(sep + 3)..] : trimmed;
        var at = body.LastIndexOf('@');
        if (at >= 0)
        {
            var cred = body[..at];
            var hostPart = body[(at + 1)..];
            var colon = cred.IndexOf(':');
            return colon > 0
                ? $"{schemePrefix}{cred[..colon]}:***@{hostPart}"
                : $"{schemePrefix}:***@{hostPart}";
        }

        var parts = body.Split(':');
        if (parts.Length >= 4)
        {
            return $"{schemePrefix}{parts[0]}:{parts[1]}:{parts[2]}:***";
        }

        return trimmed;
    }

    public static string BuildProxySummary(string? kiotKey, string? manualProxy, string? region, string? proxyType)
    {
        if (!string.IsNullOrWhiteSpace(kiotKey))
        {
            var reg = ShopeeBuyerLoginParser.NormalizeRegion(region);
            return $"{ShopeeBuyerLoginParser.MaskKiotKey(kiotKey)} ({reg})";
        }

        if (!string.IsNullOrWhiteSpace(manualProxy))
        {
            return MaskProxyUrl(manualProxy, ShopeeBuyerLoginParser.NormalizeProxyType(proxyType));
        }

        return "(không proxy)";
    }

    public static EffectiveProxySelection ResolveEffectiveProxyEntry(
        HarvestBuyerAccountRow acc,
        IReadOnlyList<HarvestBuyerAccountRow> allAccounts,
        HarvestProxyPoolConfigDto pool)
    {
        var ownKiot = (acc.KiotProxyKey ?? string.Empty).Trim();
        var ownManual = (acc.ManualProxy ?? string.Empty).Trim();
        var ownRegion = ShopeeBuyerLoginParser.NormalizeRegion(acc.Region);
        var ownType = ShopeeBuyerLoginParser.NormalizeProxyType(acc.ProxyType);

        if (pool.Entries.Count > 0 && (pool.OverrideAccountProxy || (ownKiot.Length == 0 && ownManual.Length == 0)))
        {
            var active = allAccounts
                .Where(a => !a.Disabled)
                .OrderBy(a => a.Id)
                .ToList();

            var idx = active.FindIndex(a => a.Id == acc.Id);
            if (idx < 0) idx = 0;

            var entry = TrimInvisible(pool.Entries[idx % pool.Entries.Count]);
            var poolRegion = ShopeeBuyerLoginParser.NormalizeRegion(pool.Region);
            var poolType = ShopeeBuyerLoginParser.NormalizeProxyType(pool.ProxyType);

            return LooksLikeStatic(entry)
                ? new EffectiveProxySelection(string.Empty, entry, poolRegion, poolType, FromPool: true)
                : new EffectiveProxySelection(entry, string.Empty, poolRegion, poolType, FromPool: true);
        }

        if (ownKiot.Length > 0)
        {
            return new EffectiveProxySelection(ownKiot, string.Empty, ownRegion, ownType, FromPool: false);
        }

        if (ownManual.Length > 0)
        {
            return new EffectiveProxySelection(string.Empty, ownManual, ownRegion, ownType, FromPool: false);
        }

        return new EffectiveProxySelection(string.Empty, string.Empty, ownRegion, ownType, FromPool: false);
    }

    // ── KiotProxy HTTP API ────────────────────────────────────────────────────

    public async Task<KiotApiCallResult> FetchCurrentAsync(
        string key,
        string proxyType = "http",
        CancellationToken ct = default)
    {
        var k = (key ?? string.Empty).Trim();
        var pt = ShopeeBuyerLoginParser.NormalizeProxyType(proxyType);
        if (k.Length == 0)
            return new KiotApiCallResult(false, null, null, 0, null, null, false, "KiotProxy key rỗng.");

        var now = _clock();
        if (_currentCache.TryGetValue(CacheKey(k, pt), out var cached)
            && (now - cached.FetchedAt) < CurrentProxyCacheTtl)
        {
            return cached.Result;
        }

        var gate = _keyGates.GetOrAdd(k, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            now = _clock();
            if (_currentCache.TryGetValue(CacheKey(k, pt), out cached)
                && (now - cached.FetchedAt) < CurrentProxyCacheTtl)
            {
                return cached.Result;
            }

            var url = $"{KiotApiBaseUrl}current?key={Uri.EscapeDataString(k)}";
            var res = await CallKiotAsync(url, k, pt, ct).ConfigureAwait(false);
            if (!res.Ok)
            {
                if ((res.Error?.Contains("RATE_LIMIT", StringComparison.OrdinalIgnoreCase) == true
                     || res.Error?.Contains("giới hạn", StringComparison.OrdinalIgnoreCase) == true)
                    && _currentCache.TryGetValue(CacheKey(k, pt), out var grace)
                    && (now - grace.FetchedAt) < CurrentProxyGraceTtl)
                {
                    return grace.Result;
                }

                return res;
            }

            _currentCache[CacheKey(k, pt)] = new CachedCurrentEntry { Result = res, FetchedAt = _clock() };
            return res;
        }
        finally
        {
            gate.Release();
        }
    }

    public async Task<KiotApiCallResult> FetchNewAsync(
        string key,
        string region = "random",
        string proxyType = "http",
        CancellationToken ct = default)
    {
        var k = (key ?? string.Empty).Trim();
        var reg = ShopeeBuyerLoginParser.NormalizeRegion(region);
        var pt = ShopeeBuyerLoginParser.NormalizeProxyType(proxyType);
        if (k.Length == 0)
            return new KiotApiCallResult(false, null, null, 0, null, null, false, "KiotProxy key rỗng.");

        var gate = _keyGates.GetOrAdd(k, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var url = $"{KiotApiBaseUrl}new?key={Uri.EscapeDataString(k)}&region={Uri.EscapeDataString(reg)}";
            var res = await CallKiotAsync(url, k, pt, ct).ConfigureAwait(false);
            if (res.Ok)
            {
                _currentCache[CacheKey(k, pt)] = new CachedCurrentEntry { Result = res, FetchedAt = _clock() };
            }
            return res;
        }
        finally
        {
            gate.Release();
        }
    }

    public async Task<bool> ReleaseProxyAsync(string key, CancellationToken ct = default)
    {
        var k = (key ?? string.Empty).Trim();
        if (k.Length == 0) return false;

        InvalidateCache(k);
        var url = $"{KiotApiBaseUrl}out?key={Uri.EscapeDataString(k)}";
        try
        {
            using var resp = await _http.GetAsync(url, ct).ConfigureAwait(false);
            return resp.IsSuccessStatusCode;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch
        {
            return false;
        }
    }

    public void InvalidateCache(string? key)
    {
        if (string.IsNullOrWhiteSpace(key)) return;
        var k = key.Trim();
        _currentCache.TryRemove(CacheKey(k, "http"), out _);
        _currentCache.TryRemove(CacheKey(k, "socks5"), out _);
    }

    // ── Account resolution, testing & check-pool allocation ───────────────────

    public async Task<HarvestResolveAccountProxyResultDto> ResolveForBuyerAccountAsync(
        HarvestBuyerAccountRow acc,
        IReadOnlyList<HarvestBuyerAccountRow> allAccounts,
        HarvestProxyPoolConfigDto pool,
        bool preferFresh = false,
        string? avoidProxyUrl = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(acc);
        var selection = ResolveEffectiveProxyEntry(acc, allAccounts, pool);

        if (!string.IsNullOrWhiteSpace(selection.KiotKey))
        {
            var maskedKey = ShopeeBuyerLoginParser.MaskKiotKey(selection.KiotKey);
            var avoidNorm = NormalizeUrlForCompare(avoidProxyUrl);

            if (!preferFresh)
            {
                var cur = await FetchCurrentAsync(selection.KiotKey, selection.ProxyType, ct).ConfigureAwait(false);
                if (cur.Ok && !string.IsNullOrWhiteSpace(cur.ProxyUrl))
                {
                    if (avoidNorm is null || !string.Equals(NormalizeUrlForCompare(cur.ProxyUrl), avoidNorm, StringComparison.OrdinalIgnoreCase))
                    {
                        return new HarvestResolveAccountProxyResultDto(
                            Ok: true,
                            Source: "kiot",
                            ProxyUrl: cur.ProxyUrl,
                            MaskedProxy: cur.ProxyUrl,
                            RealIp: cur.Ip,
                            TtlSeconds: cur.TtlSeconds,
                            IsKeyFatal: false,
                            Error: null);
                    }
                }
                else if (cur.IsKeyFatal)
                {
                    return new HarvestResolveAccountProxyResultDto(
                        Ok: false,
                        Source: "blocked",
                        ProxyUrl: null,
                        MaskedProxy: maskedKey,
                        RealIp: null,
                        TtlSeconds: null,
                        IsKeyFatal: true,
                        Error: cur.Error);
                }
                else if (!IsStickyProxyExpiredError(cur.Error))
                {
                    return new HarvestResolveAccountProxyResultDto(
                        Ok: false,
                        Source: "blocked",
                        ProxyUrl: null,
                        MaskedProxy: maskedKey,
                        RealIp: null,
                        TtlSeconds: null,
                        IsKeyFatal: false,
                        Error: cur.Error);
                }
            }

            var fresh = await FetchNewAsync(selection.KiotKey, selection.Region, selection.ProxyType, ct).ConfigureAwait(false);
            if (fresh.Ok && !string.IsNullOrWhiteSpace(fresh.ProxyUrl))
            {
                return new HarvestResolveAccountProxyResultDto(
                    Ok: true,
                    Source: "kiot",
                    ProxyUrl: fresh.ProxyUrl,
                    MaskedProxy: fresh.ProxyUrl,
                    RealIp: fresh.Ip,
                    TtlSeconds: fresh.TtlSeconds,
                    IsKeyFatal: false,
                    Error: null);
            }

            return new HarvestResolveAccountProxyResultDto(
                Ok: false,
                Source: "blocked",
                ProxyUrl: null,
                MaskedProxy: maskedKey,
                RealIp: null,
                TtlSeconds: null,
                IsKeyFatal: fresh.IsKeyFatal,
                Error: fresh.Error);
        }

        if (!string.IsNullOrWhiteSpace(selection.ManualProxy))
        {
            var norm = NormalizeStaticProxyUrl(selection.ManualProxy, selection.ProxyType);
            if (!norm.Ok || string.IsNullOrWhiteSpace(norm.ProxyUrl))
            {
                return new HarvestResolveAccountProxyResultDto(
                    Ok: false,
                    Source: "blocked",
                    ProxyUrl: null,
                    MaskedProxy: MaskProxyUrl(selection.ManualProxy, selection.ProxyType),
                    RealIp: null,
                    TtlSeconds: null,
                    IsKeyFatal: false,
                    Error: norm.Error ?? "Proxy tĩnh không hợp lệ.");
            }

            return new HarvestResolveAccountProxyResultDto(
                Ok: true,
                Source: "manual",
                ProxyUrl: norm.ProxyUrl,
                MaskedProxy: norm.MaskedProxy ?? MaskProxyUrl(norm.ProxyUrl, selection.ProxyType),
                RealIp: null,
                TtlSeconds: null,
                IsKeyFatal: false,
                Error: null);
        }

        if (acc.RequireProxy)
        {
            return new HarvestResolveAccountProxyResultDto(
                Ok: false,
                Source: "blocked",
                ProxyUrl: null,
                MaskedProxy: "(chưa có proxy)",
                RealIp: null,
                TtlSeconds: null,
                IsKeyFatal: false,
                Error: "Tài khoản chưa có proxy (bắt buộc có proxy mới mở trình duyệt).");
        }

        return new HarvestResolveAccountProxyResultDto(
            Ok: true,
            Source: "direct",
            ProxyUrl: null,
            MaskedProxy: "(IP trực tiếp)",
            RealIp: null,
            TtlSeconds: null,
            IsKeyFatal: false,
            Error: null);
    }

    public async Task<HarvestTestProxiesResultDto> TestProxiesAsync(
        string? rawText,
        string? region,
        string? proxyType,
        CancellationToken ct = default)
    {
        var reg = ShopeeBuyerLoginParser.NormalizeRegion(region);
        var pt = ShopeeBuyerLoginParser.NormalizeProxyType(proxyType);
        var parsed = ParseProxyPoolText(rawText, pt);

        if (parsed.Errors.Count > 0)
        {
            return new HarvestTestProxiesResultDto(
                Ok: false,
                Results: [],
                Errors: parsed.Errors,
                SummaryText: $"Có {parsed.Errors.Count} dòng lỗi cú pháp.");
        }

        if (parsed.Entries.Count == 0)
        {
            return new HarvestTestProxiesResultDto(
                Ok: true,
                Results: [],
                Errors: [],
                SummaryText: "Danh sách proxy trống.");
        }

        var results = new List<HarvestProxyTestLineDto>(parsed.Entries.Count);
        foreach (var entry in parsed.Entries)
        {
            ct.ThrowIfCancellationRequested();
            if (entry.Kind == "static")
            {
                var alive = await _tcpProbe(entry.Host!, entry.Port, 2500, ct).ConfigureAwait(false);
                results.Add(new HarvestProxyTestLineDto(
                    LineNumber: entry.LineNumber,
                    Kind: "static",
                    MaskedLabel: entry.MaskedLabel,
                    Ok: alive,
                    Ip: null,
                    TtlSeconds: null,
                    Message: alive
                        ? $"TCP OK ({entry.Host}:{entry.Port})"
                        : $"Không kết nối được TCP ({entry.Host}:{entry.Port})"));
                continue;
            }

            // KiotProxy: check /current first; ONLY fall back to /new if the sticky IP expired.
            // Never rotate an active IP on RATE_LIMIT, TIME_TO_CHANGE, network error, or fatal key failure.
            var cur = await FetchCurrentAsync(entry.KiotKey!, pt, ct).ConfigureAwait(false);
            var finalRes = cur;
            if (!cur.Ok && !cur.IsKeyFatal && IsStickyProxyExpiredError(cur.Error))
            {
                finalRes = await FetchNewAsync(entry.KiotKey!, reg, pt, ct).ConfigureAwait(false);
            }

            if (finalRes.Ok)
            {
                var ttlText = finalRes.TtlSeconds is > 0 ? $", còn {finalRes.TtlSeconds}s" : string.Empty;
                results.Add(new HarvestProxyTestLineDto(
                    LineNumber: entry.LineNumber,
                    Kind: "kiot",
                    MaskedLabel: entry.MaskedLabel,
                    Ok: true,
                    Ip: finalRes.Ip,
                    TtlSeconds: finalRes.TtlSeconds,
                    Message: $"OK — IP {finalRes.Ip ?? "?"}{ttlText}"));
            }
            else
            {
                results.Add(new HarvestProxyTestLineDto(
                    LineNumber: entry.LineNumber,
                    Kind: "kiot",
                    MaskedLabel: entry.MaskedLabel,
                    Ok: false,
                    Ip: null,
                    TtlSeconds: null,
                    Message: finalRes.Error ?? "Không lấy được proxy Kiot."));
            }
        }

        var okCount = results.Count(r => r.Ok);
        var failCount = results.Count - okCount;
        var summary = failCount == 0
            ? $"OK {okCount}/{results.Count} proxy ({parsed.KiotCount} Kiot, {parsed.StaticCount} tĩnh)."
            : $"{okCount}/{results.Count} proxy OK, {failCount} lỗi.";

        return new HarvestTestProxiesResultDto(
            Ok: failCount == 0,
            Results: results,
            Errors: [],
            SummaryText: summary);
    }

    public async Task<HarvestAcquireCheckProxyResultDto> AcquireFreshCheckProxyAsync(
        IReadOnlyList<string>? rawLines,
        string? region = null,
        string? proxyType = null,
        CancellationToken ct = default)
    {
        await _checkPoolGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var reg = ShopeeBuyerLoginParser.NormalizeRegion(region);
            var pt = ShopeeBuyerLoginParser.NormalizeProxyType(proxyType);
            var parsed = ParseProxyPoolLines(rawLines, pt);

            if (parsed.Entries.Count == 0)
            {
                if (parsed.Errors.Count > 0)
                {
                    return new HarvestAcquireCheckProxyResultDto(
                        Ok: false,
                        Source: "error",
                        ProxyUrl: null,
                        MaskedProxy: string.Empty,
                        Ip: null,
                        CooldownWaitMs: 0,
                        IsKeyFatal: false,
                        Error: string.Join(" | ", parsed.Errors));
                }

                return new HarvestAcquireCheckProxyResultDto(
                    Ok: true,
                    Source: "none",
                    ProxyUrl: null,
                    MaskedProxy: "(IP trực tiếp)",
                    Ip: null,
                    CooldownWaitMs: 0,
                    IsKeyFatal: false,
                    Error: null);
            }

            var entries = parsed.Entries;
            var coolingDown = new List<CheckKeyState>();
            var otherErrors = new List<string>();
            var fatalCount = 0;
            string? lastFatalError = null;
            var kiotCount = entries.Count(e => e.Kind == "kiot");

            // Round 1: find a static proxy or a Kiot key whose cooldown has elapsed.
            for (var n = 0; n < entries.Count; n++)
            {
                ct.ThrowIfCancellationRequested();
                var idx = (_checkCursor + n) % entries.Count;
                var entry = entries[idx];

                if (entry.Kind == "static")
                {
                    _checkCursor = idx + 1;
                    return new HarvestAcquireCheckProxyResultDto(
                        Ok: true,
                        Source: "static",
                        ProxyUrl: entry.NormalizedUrl,
                        MaskedProxy: entry.MaskedLabel,
                        Ip: null,
                        CooldownWaitMs: 0,
                        IsKeyFatal: false,
                        Error: null);
                }

                var key = entry.KiotKey!;
                var state = _checkKeyStates.GetOrAdd(key, _ => new CheckKeyState { MaskedLabel = entry.MaskedLabel });
                state.MaskedLabel = entry.MaskedLabel;

                var nowMs = _clock().ToUnixTimeMilliseconds();
                if (nowMs < state.NextChangeAtMs)
                {
                    coolingDown.Add(state);
                    continue;
                }

                var r = await FetchNewAsync(key, reg, pt, ct).ConfigureAwait(false);
                if (r.Ok && !string.IsNullOrWhiteSpace(r.ProxyUrl))
                {
                    state.CurrentProxy = r.ProxyUrl;
                    state.CurrentIp = r.Ip;
                    state.NextChangeAtMs = r.NextRequestAtMs > 0 ? r.NextRequestAtMs : nowMs;
                    _checkCursor = idx + 1;
                    return new HarvestAcquireCheckProxyResultDto(
                        Ok: true,
                        Source: "kiot",
                        ProxyUrl: r.ProxyUrl,
                        MaskedProxy: entry.MaskedLabel,
                        Ip: r.Ip,
                        CooldownWaitMs: 0,
                        IsKeyFatal: false,
                        Error: null);
                }

                if (r.IsKeyFatal)
                {
                    fatalCount++;
                    lastFatalError = r.Error;
                    continue;
                }

                if (r.WaitSeconds is > 0)
                {
                    state.NextChangeAtMs = nowMs + r.WaitSeconds.Value * 1000L;
                    coolingDown.Add(state);
                    continue;
                }

                otherErrors.Add($"{entry.MaskedLabel}: {r.Error}");
            }

            // Round 2: never block the RPC call with Task.Delay; report exact cooldownWaitMs so Electron sleeps abortably.
            if (coolingDown.Count > 0)
            {
                var soonest = coolingDown.OrderBy(s => s.NextChangeAtMs).First();
                var waitMs = soonest.NextChangeAtMs - _clock().ToUnixTimeMilliseconds();
                return new HarvestAcquireCheckProxyResultDto(
                    Ok: false,
                    Source: "kiot",
                    ProxyUrl: null,
                    MaskedProxy: soonest.MaskedLabel,
                    Ip: null,
                    CooldownWaitMs: Math.Max(500, waitMs),
                    IsKeyFatal: false,
                    Error: "Tất cả KiotProxy key đang chờ đổi IP");
            }

            if (kiotCount > 0 && fatalCount == kiotCount && entries.Count == kiotCount)
            {
                return new HarvestAcquireCheckProxyResultDto(
                    Ok: false,
                    Source: "kiot",
                    ProxyUrl: null,
                    MaskedProxy: string.Empty,
                    Ip: null,
                    CooldownWaitMs: 0,
                    IsKeyFatal: true,
                    Error: lastFatalError ?? "Tất cả KiotProxy key đều không hợp lệ hoặc hết hạn.");
            }

            var errMsg = otherErrors.Count > 0
                ? string.Join(" | ", otherErrors)
                : (lastFatalError ?? "Không lấy được proxy.");
            return new HarvestAcquireCheckProxyResultDto(
                Ok: false,
                Source: "error",
                ProxyUrl: null,
                MaskedProxy: string.Empty,
                Ip: null,
                CooldownWaitMs: 0,
                IsKeyFatal: false,
                Error: errMsg);
        }
        finally
        {
            _checkPoolGate.Release();
        }
    }

    // ── Internals ─────────────────────────────────────────────────────────────

    private async Task<KiotApiCallResult> CallKiotAsync(string url, string key, string proxyType, CancellationToken ct)
    {
        int status;
        string body;
        try
        {
            using var resp = await _http.GetAsync(url, ct).ConfigureAwait(false);
            status = (int)resp.StatusCode;
            body = await resp.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            var err = MaskKeyInText(ex.Message, key);
            return new KiotApiCallResult(false, null, null, 0, null, null, false, err);
        }

        return ParseKiotResponse(status, body, proxyType, key);
    }

    internal static KiotApiCallResult ParseKiotResponse(int status, string body, string proxyType, string? keyToMask = null)
    {
        var pt = ShopeeBuyerLoginParser.NormalizeProxyType(proxyType);
        try
        {
            using var doc = JsonDocument.Parse(body);
            var root = doc.RootElement;
            var code = ReadString(root, "error");
            var msg = ReadString(root, "message");
            var success = root.TryGetProperty("success", out var s) && s.ValueKind == JsonValueKind.True;

            if (!success || status is < 200 or > 299)
            {
                var combined = string.Join(" | ", new[] { msg, code }.Where(x => !string.IsNullOrWhiteSpace(x)));
                if (string.IsNullOrWhiteSpace(combined)) combined = $"KiotProxy trả lỗi (HTTP {status}).";
                combined = MaskKeyInText(combined, keyToMask);

                int? waitSec = null;
                var m = WaitPattern.Match(msg ?? combined);
                if (m.Success && int.TryParse(m.Groups[1].Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var w) && w > 0)
                {
                    waitSec = w;
                }

                return new KiotApiCallResult(
                    Ok: false,
                    ProxyUrl: null,
                    Ip: null,
                    NextRequestAtMs: 0,
                    TtlSeconds: null,
                    WaitSeconds: waitSec,
                    IsKeyFatal: IsFleetWideKeyFailure(combined),
                    Error: combined);
            }

            if (!root.TryGetProperty("data", out var data) || data.ValueKind != JsonValueKind.Object)
            {
                return new KiotApiCallResult(false, null, null, 0, null, null, false, "KiotProxy không trả data.");
            }

            var nextRequestAtMs = data.TryGetProperty("nextRequestAt", out var nr) && nr.TryGetInt64(out var n) ? n : 0;
            var rawTtl = data.TryGetProperty("ttl", out var ttlEl) && ttlEl.TryGetInt32(out var t) ? t : 0;
            int? ttlSeconds = rawTtl is > 0 and <= 3600 ? rawTtl : null;
            var ip = ReadString(data, "realIpAddress");

            var fieldName = pt == "socks5" ? "socks5" : "http";
            var endpointStr = ReadString(data, fieldName);
            if (!string.IsNullOrWhiteSpace(endpointStr))
            {
                var ep = endpointStr.Trim();
                var sep = ep.IndexOf("://", StringComparison.Ordinal);
                var proxyUrl = sep >= 0 ? ep : $"{fieldName}://{ep}";
                if (string.IsNullOrWhiteSpace(ip))
                {
                    var bare = sep >= 0 ? ep[(sep + 3)..] : ep;
                    var colon = bare.LastIndexOf(':');
                    ip = colon > 0 ? bare[..colon].Trim('[', ']') : bare;
                }

                return new KiotApiCallResult(true, proxyUrl, ip, nextRequestAtMs, ttlSeconds, null, false, null);
            }

            var host = ReadString(data, "host");
            var portField = pt == "socks5" ? "socks5Port" : "httpPort";
            var port = data.TryGetProperty(portField, out var portEl) && portEl.TryGetInt32(out var p) ? p : 0;
            if (!string.IsNullOrWhiteSpace(host) && port is >= 1 and <= 65535)
            {
                var cleanHost = host.Trim();
                var hostForUri = cleanHost.Contains(':') && !cleanHost.StartsWith('[') ? $"[{cleanHost}]" : cleanHost;
                ip ??= cleanHost;
                return new KiotApiCallResult(true, $"{fieldName}://{hostForUri}:{port}", ip, nextRequestAtMs, ttlSeconds, null, false, null);
            }

            // Fallback to alternate scheme field if requested one is absent.
            var altField = pt == "socks5" ? "http" : "socks5";
            var altStr = ReadString(data, altField);
            if (!string.IsNullOrWhiteSpace(altStr))
            {
                var ep = altStr.Trim();
                var sep = ep.IndexOf("://", StringComparison.Ordinal);
                var proxyUrl = sep >= 0 ? ep : $"{altField}://{ep}";
                return new KiotApiCallResult(true, proxyUrl, ip, nextRequestAtMs, ttlSeconds, null, false, null);
            }

            return new KiotApiCallResult(false, null, null, nextRequestAtMs, ttlSeconds, null, false, $"KiotProxy không trả về {fieldName}/{portField}.");
        }
        catch (Exception ex) when (ex is JsonException or InvalidOperationException)
        {
            var snippet = body.Length > 200 ? body[..200] : body;
            snippet = MaskKeyInText(snippet, keyToMask);
            return new KiotApiCallResult(false, null, null, 0, null, null, false, $"KiotProxy trả phản hồi không đọc được (HTTP {status}): {snippet}");
        }
    }

    private static string CacheKey(string key, string proxyType) => $"{proxyType}|{key}";

    private static string MaskKeyInText(string message, string? key)
    {
        if (string.IsNullOrEmpty(message) || string.IsNullOrEmpty(key)) return message;
        var masked = "…" + ShopeeBuyerLoginParser.KeyTail(key);
        var sanitized = message.Replace(key, masked, StringComparison.Ordinal);
        var escaped = Uri.EscapeDataString(key);
        if (!string.Equals(escaped, key, StringComparison.Ordinal))
        {
            sanitized = sanitized.Replace(escaped, masked, StringComparison.OrdinalIgnoreCase);
        }
        return sanitized;
    }

    private static string? NormalizeUrlForCompare(string? url)
    {
        if (string.IsNullOrWhiteSpace(url)) return null;
        return url.Trim().TrimEnd('/').ToLowerInvariant();
    }

    private static async Task<bool> DefaultTcpProbeAsync(string host, int port, int timeoutMs, CancellationToken ct)
    {
        try
        {
            using var tcp = new TcpClient();
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct);
            linked.CancelAfter(timeoutMs);
            await tcp.ConnectAsync(host, port, linked.Token).ConfigureAwait(false);
            return true;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch
        {
            return false;
        }
    }

    private sealed record StaticParsedProxy(
        string Scheme,
        string Host,
        int Port,
        string? User,
        string? Pass,
        string NormalizedUrl,
        string MaskedUrl,
        string CanonicalKey,
        bool HasAuth,
        bool IsSocks5WithAuth);

    private static bool TryParseStatic(
        string? raw,
        string defaultProxyType,
        out StaticParsedProxy? parsed,
        out string? error)
    {
        parsed = null;
        error = null;

        var s = TrimInvisible(raw ?? string.Empty);
        if (s.Length == 0)
        {
            error = "Proxy tĩnh rỗng.";
            return false;
        }

        if (s.Any(char.IsWhiteSpace))
        {
            if (!TryJoinWhitespaceForm(s, out var joined))
            {
                error = "Proxy tĩnh không được có dấu cách (trừ dạng host<cách/tab>port hoặc host<cách/tab>port<cách/tab>user<cách/tab>pass).";
                return false;
            }
            s = joined;
        }

        var scheme = ShopeeBuyerLoginParser.NormalizeProxyType(defaultProxyType);
        var sep = s.IndexOf("://", StringComparison.Ordinal);
        if (sep >= 0)
        {
            var sch = s[..sep].ToLowerInvariant();
            if (sch is "http" or "https" or "socks4" or "socks5")
            {
                scheme = sch;
            }
            else
            {
                error = "Kiểu proxy không hỗ trợ (chỉ http, https, socks4, socks5).";
                return false;
            }
            s = s[(sep + 3)..].TrimEnd('/');
        }

        string? user = null;
        string? pass = null;
        var at = s.LastIndexOf('@');
        if (at >= 0 && LooksLikeHostPort(s[(at + 1)..]) && !StartsWithHostPortSegment(s[..at]))
        {
            var cred = s[..at];
            s = s[(at + 1)..];
            var c = cred.IndexOf(':');
            if (c <= 0)
            {
                error = "Thiếu mật khẩu proxy (cần user:pass@host:port).";
                return false;
            }

            user = SafeUnescape(cred[..c]);
            pass = SafeUnescape(cred[(c + 1)..]);
        }

        string host;
        string rest;
        if (s.StartsWith('['))
        {
            var close = s.IndexOf(']');
            if (close < 0)
            {
                error = "IPv6 thiếu dấu ']'.";
                return false;
            }
            host = s[1..close];
            if (!IPAddress.TryParse(host, out var v6) || v6.AddressFamily != AddressFamily.InterNetworkV6)
            {
                error = "IPv6 trong ngoặc vuông không hợp lệ.";
                return false;
            }
            rest = s[(close + 1)..];
            if (!rest.StartsWith(':'))
            {
                error = "Thiếu cổng proxy.";
                return false;
            }
            rest = rest[1..];
        }
        else
        {
            var c = s.IndexOf(':');
            if (c < 0)
            {
                error = "Thiếu cổng proxy (cần host:port).";
                return false;
            }
            host = s[..c];
            rest = s[(c + 1)..];
        }

        var parts = rest.Split(':', 3);
        if (parts[0].Length == 0
            || !parts[0].All(char.IsAsciiDigit)
            || !int.TryParse(parts[0], NumberStyles.None, CultureInfo.InvariantCulture, out var port)
            || port is < 1 or > 65535)
        {
            error = "Cổng proxy không hợp lệ (cần số 1–65535, dạng host:port[:user:pass]).";
            return false;
        }

        if (parts.Length == 2)
        {
            error = "Thiếu mật khẩu proxy (cần host:port:user:pass).";
            return false;
        }

        if (parts.Length == 3)
        {
            if (user is not null)
            {
                error = "Proxy ghi user/pass hai lần.";
                return false;
            }
            user = parts[1];
            pass = parts[2];
        }

        if (user is not null && (user.Length == 0 || string.IsNullOrEmpty(pass)))
        {
            error = "User/pass proxy không được rỗng.";
            return false;
        }

        if (Uri.CheckHostName(host) == UriHostNameType.Unknown || !IsValidHost(host))
        {
            error = "Host proxy không hợp lệ.";
            return false;
        }

        if (user is not null && (HasControlOrInvisible(user) || HasControlOrInvisible(pass!)))
        {
            error = "User/pass proxy có ký tự điều khiển / vô hình.";
            return false;
        }

        if (user is not null && IsIPv4(user) && !IPAddress.TryParse(host, out _) && !host.Contains('.'))
        {
            error = "Proxy tĩnh có vẻ gõ ngược thứ tự — đúng là host:port:user:pass.";
            return false;
        }

        var hostForUri = host.Contains(':') ? $"[{host}]" : host;
        var hasAuth = user is not null && pass is not null;
        var normalizedUrl = hasAuth
            ? $"{scheme}://{Uri.EscapeDataString(user!)}:{Uri.EscapeDataString(pass!)}@{hostForUri}:{port}"
            : $"{scheme}://{hostForUri}:{port}";
        var maskedUrl = hasAuth
            ? $"{scheme}://{user}:***@{hostForUri}:{port}"
            : $"{scheme}://{hostForUri}:{port}";
        var canonicalKey = hasAuth
            ? $"{scheme}://{user}:{pass}@{hostForUri.ToLowerInvariant()}:{port}"
            : $"{scheme}://{hostForUri.ToLowerInvariant()}:{port}";

        parsed = new StaticParsedProxy(
            Scheme: scheme,
            Host: host,
            Port: port,
            User: user,
            Pass: pass,
            NormalizedUrl: normalizedUrl,
            MaskedUrl: maskedUrl,
            CanonicalKey: canonicalKey,
            HasAuth: hasAuth,
            IsSocks5WithAuth: scheme == "socks5" && hasAuth);
        return true;
    }

    private static string SafeUnescape(string value)
    {
        try { return Uri.UnescapeDataString(value); }
        catch { return value; }
    }

    private static bool TryJoinWhitespaceForm(string s, out string joined)
    {
        joined = string.Empty;
        var tokens = s.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
        if (tokens.Length is not (2 or 4)) return false;
        if (tokens.Any(x => x.Contains("://", StringComparison.Ordinal))) return false;
        var host = tokens[0];
        var hostOk = host.StartsWith('[') ? host.EndsWith(']') : !host.Contains(':') && !host.Contains('@');
        if (!hostOk || tokens[1].Length == 0 || !tokens[1].All(char.IsAsciiDigit)) return false;
        if (tokens.Length == 4 && tokens[2].Contains(':')) return false;
        joined = string.Join(':', tokens);
        return true;
    }

    private static bool HasNumericPortAfterColon(string s)
    {
        var colon = s.IndexOf(':');
        if (colon <= 0 || colon >= s.Length - 1) return false;
        var rest = s[(colon + 1)..];
        var nextColon = rest.IndexOf(':');
        var portPart = nextColon >= 0 ? rest[..nextColon] : rest;
        return portPart.Length > 0 && portPart.All(char.IsAsciiDigit);
    }

    private static bool StartsWithHostPortSegment(string s)
    {
        if (s.StartsWith('['))
        {
            var close = s.IndexOf(']');
            if (close < 0 || close + 1 >= s.Length || s[close + 1] != ':') return false;
            var after = s[(close + 2)..].Split(':');
            return after.Length >= 2 && after[0].Length > 0 && after[0].All(char.IsAsciiDigit);
        }

        var parts = s.Split(':');
        return parts.Length >= 3 && parts[0].Length > 0 && parts[1].Length > 0 && parts[1].All(char.IsAsciiDigit);
    }

    private static bool LooksLikeHostPort(string s)
    {
        string port;
        if (s.StartsWith('['))
        {
            var close = s.IndexOf(']');
            if (close < 0 || close + 1 >= s.Length || s[close + 1] != ':') return false;
            port = s[(close + 2)..];
        }
        else
        {
            var c = s.IndexOf(':');
            if (c <= 0 || s.IndexOf(':', c + 1) >= 0) return false;
            port = s[(c + 1)..];
        }

        return port.Length > 0 && port.All(char.IsAsciiDigit);
    }

    private static bool IsIPv4(string s) =>
        s.Count(c => c == '.') == 3 && IPAddress.TryParse(s, out var ip) && ip.AddressFamily == AddressFamily.InterNetwork;

    private static bool IsValidHost(string? host)
    {
        if (string.IsNullOrEmpty(host)) return false;
        if (host.Contains(':'))
        {
            return host.All(c => char.IsAsciiHexDigit(c) || c is ':' or '.')
                   && IPAddress.TryParse(host, out var v6)
                   && v6.AddressFamily == AddressFamily.InterNetworkV6;
        }

        if (host.Length > 253) return false;
        foreach (var label in host.Split('.'))
        {
            if (label.Length is 0 or > 63) return false;
            if (label[0] == '-' || label[^1] == '-') return false;
            if (!label.All(c => char.IsAsciiLetterOrDigit(c) || c == '-')) return false;
        }

        return true;
    }

    private static bool HasControlOrInvisible(string s) => s.Any(IsControlOrInvisible);

    private static bool IsControlOrInvisible(char c) =>
        char.IsControl(c) || CharUnicodeInfo.GetUnicodeCategory(c) == UnicodeCategory.Format;

    internal static string TrimInvisible(string s)
    {
        int a = 0, b = s.Length;
        while (a < b && (char.IsWhiteSpace(s[a]) || IsControlOrInvisible(s[a]))) a++;
        while (b > a && (char.IsWhiteSpace(s[b - 1]) || IsControlOrInvisible(s[b - 1]))) b--;
        return s[a..b];
    }

    private static string? ReadString(JsonElement el, string name) =>
        el.TryGetProperty(name, out var prop) && prop.ValueKind == JsonValueKind.String
            ? prop.GetString()
            : null;
}
