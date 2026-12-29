namespace Shopee.Sidecar.Harvest;

/// <summary>Relaxed vs strict parsing options for Shopee buyer login lines.</summary>
public readonly record struct ShopeeLoginLineOptions(bool CookieOptional, bool PasswordOptional)
{
    /// <summary>Requires username, password, and a valid SPC_F cookie segment.</summary>
    public static ShopeeLoginLineOptions Strict => new(false, false);

    /// <summary>Requires username and SPC_F cookie, allowing an empty password.</summary>
    public static ShopeeLoginLineOptions AllowEmptyPassword => new(false, true);

    /// <summary>Requires username and password; cookie SPC_F is optional.</summary>
    public static ShopeeLoginLineOptions AllowMissingCookie => new(true, false);
}

/// <summary>Parsed result for a Shopee buyer login line. Empty <see cref="Error"/> means valid.</summary>
public readonly record struct ShopeeLoginLine(
    string Username,
    string Password,
    string CookieDomain,
    string SpcF,
    string Error)
{
    public bool Ok => string.IsNullOrEmpty(Error);

    internal static ShopeeLoginLine Fail(string error) => new("", "", "", "", error);
}

/// <summary>
/// Port of legacy <c>Shopee.Core.Accounts.ShopeeAuth</c> with additional support for
/// <c>user|pass|SPC_F=value</c> shorthand while preserving <c>'|'</c> inside cookie values.
/// </summary>
public static class ShopeeBuyerLoginParser
{
    public const string SpcFCookie = "SPC_F";
    public const string SpcStCookie = "SPC_ST";
    public const string SpcEcCookie = "SPC_EC";
    public const string DefaultCookieDomain = ".shopee.vn";
    public const string LoginUrl = "https://shopee.vn/buyer/login?next=https%3A%2F%2Fshopee.vn";
    public const string LoginUrlPrefix = "https://shopee.vn/buyer/login";

    private static readonly string[] AllowedRegions = ["random", "bac", "trung", "nam"];
    private static readonly string[] AllowedProxyTypes = ["http", "socks5"];

    /// <summary>
    /// Parses <c>user|pass</c>, <c>user|pass|.shopee.vn=SPC_F=value</c>, or <c>user|pass|SPC_F=value</c>.
    /// Re-joins <c>parts.Skip(2)</c> with <c>'|'</c> so cookie values containing <c>'|'</c> are never truncated.
    /// </summary>
    public static ShopeeLoginLine ParseLoginLine(string? line, ShopeeLoginLineOptions options)
    {
        var parts = (line ?? string.Empty).Split('|', StringSplitOptions.TrimEntries);
        if (parts.Length < (options.CookieOptional ? 2 : 3))
        {
            return ShopeeLoginLine.Fail("Định dạng tài khoản Shopee phải là user|pass hoặc user|pass|.shopee.vn=SPC_F=...");
        }

        var username = parts[0];
        var password = parts[1];
        if (string.IsNullOrWhiteSpace(username)
            || (string.IsNullOrWhiteSpace(password) && !options.PasswordOptional))
        {
            return ShopeeLoginLine.Fail("Username hoặc password không được để trống.");
        }

        var cookiePart = parts.Length >= 3 ? string.Join('|', parts.Skip(2)).Trim() : string.Empty;
        if (string.IsNullOrWhiteSpace(cookiePart))
        {
            return options.CookieOptional
                ? new ShopeeLoginLine(username, password, string.Empty, string.Empty, string.Empty)
                : ShopeeLoginLine.Fail("Cookie SPC_F không được để trống.");
        }

        const string spcFPrefix = SpcFCookie + "=";
        string domain;
        string spcF;

        if (cookiePart.StartsWith(spcFPrefix, StringComparison.OrdinalIgnoreCase))
        {
            domain = DefaultCookieDomain;
            spcF = cookiePart[spcFPrefix.Length..].Trim();
        }
        else
        {
            var eq = cookiePart.IndexOf('=', StringComparison.Ordinal);
            if (eq <= 0)
            {
                return options.CookieOptional
                    ? new ShopeeLoginLine(username, password, string.Empty, string.Empty, string.Empty)
                    : ShopeeLoginLine.Fail("Cookie SPC_F không hợp lệ.");
            }

            domain = cookiePart[..eq].Trim();
            var rest = cookiePart[(eq + 1)..].Trim();

            if (rest.StartsWith(spcFPrefix, StringComparison.OrdinalIgnoreCase))
            {
                spcF = rest[spcFPrefix.Length..].Trim();
            }
            else
            {
                var nameEq = rest.IndexOf('=', StringComparison.Ordinal);
                if (nameEq >= 0)
                {
                    spcF = rest[(nameEq + 1)..].Trim();
                }
                else if (options.CookieOptional)
                {
                    spcF = rest;
                }
                else
                {
                    return ShopeeLoginLine.Fail("Cookie phải có dạng .shopee.vn=SPC_F=... hoặc SPC_F=...");
                }
            }
        }

        if (!options.CookieOptional && (string.IsNullOrWhiteSpace(domain) || string.IsNullOrWhiteSpace(spcF)))
        {
            return ShopeeLoginLine.Fail("Domain hoặc giá trị SPC_F không hợp lệ.");
        }

        return new ShopeeLoginLine(username, password, domain, spcF, string.Empty);
    }

    public static bool IsSessionCookie(string? domain, string? name, string? value) =>
        !string.IsNullOrEmpty(domain)
        && !string.IsNullOrEmpty(name)
        && !string.IsNullOrEmpty(value)
        && domain.Contains("shopee", StringComparison.OrdinalIgnoreCase)
        && (name.Equals(SpcStCookie, StringComparison.OrdinalIgnoreCase)
            || name.Equals(SpcEcCookie, StringComparison.OrdinalIgnoreCase))
        && value.Length > 5
        && value != "-";

    public static Dictionary<string, object?> BuildSpcFCookie(string? domain, string spcF) => new()
    {
        ["name"] = SpcFCookie,
        ["value"] = spcF,
        ["domain"] = string.IsNullOrWhiteSpace(domain) ? DefaultCookieDomain : domain.Trim(),
        ["path"] = "/",
        ["secure"] = true,
        ["httpOnly"] = false,
        ["sameSite"] = "Lax",
        ["expires"] = DateTimeOffset.UtcNow.AddDays(30).ToUnixTimeSeconds(),
    };

    public static string ExtractUsername(string? line)
    {
        if (string.IsNullOrWhiteSpace(line)) return string.Empty;
        var idx = line.IndexOf('|');
        return (idx >= 0 ? line[..idx] : line).Trim();
    }

    public static string MaskKiotKey(string? key)
    {
        var k = (key ?? string.Empty).Trim();
        if (k.Length == 0) return string.Empty;
        return "Kiot …" + (k.Length <= 4 ? k : k[^4..]);
    }

    public static string KeyTail(string? key)
    {
        var k = (key ?? string.Empty).Trim();
        return k.Length <= 4 ? k : k[^4..];
    }

    public static string NormalizeRegion(string? region)
    {
        var r = (region ?? string.Empty).Trim().ToLowerInvariant();
        return Array.IndexOf(AllowedRegions, r) >= 0 ? r : "random";
    }

    public static string NormalizeProxyType(string? proxyType)
    {
        var t = (proxyType ?? string.Empty).Trim().ToLowerInvariant();
        return Array.IndexOf(AllowedProxyTypes, t) >= 0 ? t : "http";
    }

    public static string BuildLegacyLoginLine(string? user, string? pass, string? cookie)
    {
        var u = (user ?? string.Empty).Trim();
        var p = (pass ?? string.Empty).Trim();
        var c = (cookie ?? string.Empty).Trim();

        if (string.IsNullOrEmpty(c))
            return $"{u}|{p}";
        if (c.StartsWith(".shopee.vn=", StringComparison.OrdinalIgnoreCase))
            return $"{u}|{p}|{c}";
        if (c.StartsWith("SPC_F=", StringComparison.OrdinalIgnoreCase))
            return $"{u}|{p}|.shopee.vn={c}";
        return $"{u}|{p}|.shopee.vn=SPC_F={c}";
    }
}

// ── Harvest Buyer Account, Proxy Pool & Check DTOs ──────────────────────────

public sealed record HarvestBuyerAccountRow(
    long Id,
    string? LegacyId,
    string Label,
    string ShopeeAccountLogin,
    bool OpenWithShopeeAccount,
    string KiotProxyKey,
    string Region,
    string ProxyType,
    string ManualProxy,
    bool RequireProxy,
    bool Disabled,
    string? LastError,
    string? CaptchaUrl,
    long LastUsedTick,
    string CreatedAt,
    string UpdatedAt);

public sealed record HarvestBuyerAccountDto(
    long Id,
    string Label,
    string ShopeeAccountLogin,
    string Username,
    string DisplayName,
    bool HasPassword,
    bool HasSpcF,
    bool OpenWithShopeeAccount,
    string KiotProxyKey,
    string Region,
    string ProxyType,
    string ManualProxy,
    bool RequireProxy,
    string OwnProxySummary,
    string EffectiveProxySummary,
    bool Disabled,
    string? LastError,
    string? CaptchaUrl,
    long LastUsedTick,
    string PartitionKey,
    string CreatedAt,
    string UpdatedAt);

public sealed record HarvestSaveBuyerAccountInput(
    long? Id = null,
    string? Label = null,
    string ShopeeAccountLogin = "",
    bool? OpenWithShopeeAccount = null,
    string? KiotProxyKey = null,
    string? Region = null,
    string? ProxyType = null,
    string? ManualProxy = null,
    bool? RequireProxy = null,
    bool? Disabled = null);

public sealed record HarvestBulkImportAccountsInput(
    string LoginsText = "",
    string? ProxiesText = null,
    string? Region = null,
    string? ProxyType = null);

public sealed record HarvestBulkImportAccountsResultDto(
    int AddedAccounts,
    int UpdatedAccounts,
    int AssignedProxies,
    List<string> InvalidLines,
    string Message);

public sealed record HarvestProxyPoolConfigDto(
    List<string> Entries,
    string RawText,
    string Region,
    string ProxyType,
    bool OverrideAccountProxy,
    int KiotCount,
    int StaticCount,
    List<string> Warnings);

public sealed record HarvestSaveProxyPoolInput(
    string RawText = "",
    string? Region = null,
    string? ProxyType = null,
    bool OverrideAccountProxy = true);

public sealed record HarvestSaveProxyPoolResultDto(
    bool Ok,
    HarvestProxyPoolConfigDto Config,
    List<string> Errors,
    string Message);

public sealed record HarvestTestProxiesInput(
    string? RawText = null,
    string? Region = null,
    string? ProxyType = null);

public sealed record HarvestProxyTestLineDto(
    int LineNumber,
    string Kind,
    string MaskedLabel,
    bool Ok,
    string? Ip,
    int? TtlSeconds,
    string Message);

public sealed record HarvestTestProxiesResultDto(
    bool Ok,
    List<HarvestProxyTestLineDto> Results,
    List<string> Errors,
    string SummaryText);

public sealed record HarvestResolveAccountProxyInput(
    long AccountId,
    bool PreferFresh = false,
    string? AvoidProxyUrl = null);

public sealed record HarvestResolveAccountProxyResultDto(
    bool Ok,
    string Source,
    string? ProxyUrl,
    string MaskedProxy,
    string? RealIp,
    int? TtlSeconds,
    bool IsKeyFatal,
    string? Error);

public sealed record HarvestAcquireCheckProxyInput(
    List<string>? RawLines = null,
    string? Region = null,
    string? ProxyType = null);

public sealed record HarvestAcquireCheckProxyResultDto(
    bool Ok,
    string Source,
    string? ProxyUrl,
    string MaskedProxy,
    string? Ip,
    long CooldownWaitMs,
    bool IsKeyFatal,
    string? Error);

public sealed record HarvestMarkAccountStateInput(
    long AccountId,
    bool? Disabled = null,
    string? LastError = null,
    bool ClearLastError = false,
    string? CaptchaUrl = null,
    bool ClearCaptchaUrl = false,
    bool TouchLastUsed = false);

public sealed record HarvestAccountsBundleDto(
    List<HarvestBuyerAccountDto> Accounts,
    HarvestProxyPoolConfigDto ProxyPool,
    bool LegacyAvailable,
    string? LegacySourceSummary);

public sealed record HarvestImportLegacyResultDto(
    bool Ok,
    int ImportedAccounts,
    int UpdatedAccounts,
    int ImportedPoolProxies,
    string Message);

public sealed record HarvestCheckSettingsDto(
    string AccountsText,
    string ProxyListText,
    int Lanes,
    int HoldSeconds);

public sealed record HarvestCheckOkRowDto(
    long Id,
    string LoginLine,
    string Username,
    string PartitionKey,
    string CheckedAt,
    string StatusText);

public sealed record HarvestRecordCheckOkInput(
    string LoginLine = "",
    string Username = "",
    string PartitionKey = "",
    string? StatusText = null);

public sealed record HarvestPromoteCheckOkItemDto(
    long CheckOkId,
    string PartitionKeyFrom,
    HarvestBuyerAccountDto BuyerAccount);

public sealed record HarvestLegacyCookieDto(
    string Name,
    string Value,
    string Domain,
    string Path,
    bool Secure,
    bool HttpOnly,
    string SameSite,
    long? ExpirationDate);

public sealed record HarvestLegacyAccountCookiesDto(
    long AccountId,
    string LegacyId,
    List<HarvestLegacyCookieDto> Cookies);

public sealed record HarvestReadLegacyProfileCookiesInput(
    List<long>? AccountIds = null);

public sealed record HarvestReadLegacyProfileCookiesResultDto(
    List<HarvestLegacyAccountCookiesDto> Accounts);
