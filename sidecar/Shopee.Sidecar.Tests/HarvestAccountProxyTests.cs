using System.Collections.Concurrent;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Shopee.Sidecar.Data;
using Shopee.Sidecar.Harvest;
using Shopee.Sidecar.Hub;
using Shopee.Sidecar.Rpc;
using Xunit;

namespace Shopee.Sidecar.Tests;

public sealed class HarvestAccountProxyTests : IDisposable
{
    private readonly string _tempDir;
    private readonly SidecarDb _db;

    public HarvestAccountProxyTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "shopee-harvest-acc-proxy-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
        _db = new SidecarDb(_tempDir);
    }

    public void Dispose()
    {
        SqliteConnection.ClearAllPools();
        try { Directory.Delete(_tempDir, recursive: true); } catch { }
    }

    // ── 1. ShopeeBuyerLoginParser ─────────────────────────────────────────────

    [Fact]
    public void LoginParser_ParsesUserPassAndSpcFFormats_PreservingPipeInCookie()
    {
        var userPass = ShopeeBuyerLoginParser.ParseLoginLine("buyer1|secret123", ShopeeLoginLineOptions.AllowMissingCookie);
        Assert.True(userPass.Ok);
        Assert.Equal("buyer1", userPass.Username);
        Assert.Equal("secret123", userPass.Password);
        Assert.Equal(string.Empty, userPass.SpcF);

        var strictUserPass = ShopeeBuyerLoginParser.ParseLoginLine("buyer1|secret123", ShopeeLoginLineOptions.Strict);
        Assert.False(strictUserPass.Ok);

        var full = ShopeeBuyerLoginParser.ParseLoginLine(
            "buyer2|pw2|.shopee.vn=SPC_F=abc|def|ghi",
            ShopeeLoginLineOptions.Strict);
        Assert.True(full.Ok);
        Assert.Equal("buyer2", full.Username);
        Assert.Equal("pw2", full.Password);
        Assert.Equal(".shopee.vn", full.CookieDomain);
        Assert.Equal("abc|def|ghi", full.SpcF);

        var shorthand = ShopeeBuyerLoginParser.ParseLoginLine(
            "buyer3|pw3|SPC_F=xyz|123",
            ShopeeLoginLineOptions.Strict);
        Assert.True(shorthand.Ok);
        Assert.Equal("buyer3", shorthand.Username);
        Assert.Equal("pw3", shorthand.Password);
        Assert.Equal(".shopee.vn", shorthand.CookieDomain);
        Assert.Equal("xyz|123", shorthand.SpcF);

        var missingPw = ShopeeBuyerLoginParser.ParseLoginLine("buyer4||SPC_F=xyz", ShopeeLoginLineOptions.Strict);
        Assert.False(missingPw.Ok);
        var missingPwRelaxed = ShopeeBuyerLoginParser.ParseLoginLine("buyer4||.shopee.vn=SPC_F=xyz", ShopeeLoginLineOptions.AllowEmptyPassword);
        Assert.True(missingPwRelaxed.Ok);
        Assert.Equal("xyz", missingPwRelaxed.SpcF);

        Assert.True(ShopeeBuyerLoginParser.IsSessionCookie(".shopee.vn", "SPC_ST", "valid-session-token"));
        Assert.True(ShopeeBuyerLoginParser.IsSessionCookie("shopee.vn", "spc_ec", "123456"));
        Assert.False(ShopeeBuyerLoginParser.IsSessionCookie(".shopee.vn", "SPC_ST", "12345"));
        Assert.False(ShopeeBuyerLoginParser.IsSessionCookie(".shopee.vn", "SPC_ST", "-"));
        Assert.False(ShopeeBuyerLoginParser.IsSessionCookie(".google.com", "SPC_ST", "valid-session-token"));
        Assert.False(ShopeeBuyerLoginParser.IsSessionCookie(".shopee.vn", "SPC_F", "valid-session-token"));

        var cookie = ShopeeBuyerLoginParser.BuildSpcFCookie(null, "abc|def");
        Assert.Equal("SPC_F", cookie["name"]);
        Assert.Equal("abc|def", cookie["value"]);
        Assert.Equal(".shopee.vn", cookie["domain"]);

        Assert.Equal("Kiot …6789", ShopeeBuyerLoginParser.MaskKiotKey("K123456789"));
        Assert.Equal("Kiot …ab", ShopeeBuyerLoginParser.MaskKiotKey("ab"));
        Assert.Equal(string.Empty, ShopeeBuyerLoginParser.MaskKiotKey("   "));
        Assert.Equal("bac", ShopeeBuyerLoginParser.NormalizeRegion("BAC"));
        Assert.Equal("random", ShopeeBuyerLoginParser.NormalizeRegion("unknown"));
        Assert.Equal("socks5", ShopeeBuyerLoginParser.NormalizeProxyType("SOCKS5"));
        Assert.Equal("http", ShopeeBuyerLoginParser.NormalizeProxyType("ftp"));
    }

    // ── 2. SidecarDb: accounts, LRU, bulk import, proxy pool, legacy, check_ok ─

    [Fact]
    public void Db_HarvestAccounts_CrudAndMonotonicLruTick()
    {
        var a1 = _db.SaveHarvestBuyerAccount(new HarvestSaveBuyerAccountInput(
            Label: "Shop A",
            ShopeeAccountLogin: "usera|passa|.shopee.vn=SPC_F=f1|part2",
            KiotProxyKey: "KEYAAAA1111",
            Region: "bac",
            ProxyType: "http"));
        var a2 = _db.SaveHarvestBuyerAccount(new HarvestSaveBuyerAccountInput(
            ShopeeAccountLogin: "userb|passb",
            ManualProxy: "1.2.3.4:8080:u:p",
            RequireProxy: false));

        Assert.Equal($"persist:harvest-buyer-{a1.Id}", a1.PartitionKey);
        Assert.True(a1.HasPassword);
        Assert.True(a1.HasSpcF);
        Assert.Equal("Kiot …1111 (bac)", a1.OwnProxySummary);
        Assert.Equal("http://u:***@1.2.3.4:8080", a2.OwnProxySummary);
        Assert.DoesNotContain(":p", a2.OwnProxySummary);
        Assert.Equal(0, a1.LastUsedTick);
        Assert.Equal(0, a2.LastUsedTick);

        var t1 = _db.MarkHarvestBuyerAccountState(new HarvestMarkAccountStateInput(a1.Id, TouchLastUsed: true, LastError: "captcha", CaptchaUrl: "https://shopee.vn/verify", Disabled: true));
        var t2 = _db.MarkHarvestBuyerAccountState(new HarvestMarkAccountStateInput(a2.Id, TouchLastUsed: true));
        var t3 = _db.MarkHarvestBuyerAccountState(new HarvestMarkAccountStateInput(a1.Id, TouchLastUsed: true, ClearLastError: true, ClearCaptchaUrl: true));

        Assert.True(t1.LastUsedTick > 0);
        Assert.True(t2.LastUsedTick > t1.LastUsedTick);
        Assert.True(t3.LastUsedTick > t2.LastUsedTick);
        Assert.True(t3.Disabled);
        Assert.Null(t3.LastError);
        Assert.Null(t3.CaptchaUrl);

        var reenabled = _db.ReenableHarvestBuyerAccounts([a1.Id]);
        Assert.Equal(1, reenabled);
        Assert.False(_db.GetHarvestBuyerAccount(a1.Id)!.Disabled);

        // Editing without specifying KiotProxyKey/Disabled preserves existing values; empty string clears.
        var edited = _db.SaveHarvestBuyerAccount(new HarvestSaveBuyerAccountInput(
            Id: a1.Id,
            ShopeeAccountLogin: "usera|newpass",
            KiotProxyKey: ""));
        Assert.Equal(string.Empty, edited.KiotProxyKey);
        Assert.Equal("(không proxy)", edited.OwnProxySummary);

        Assert.Equal(1, _db.DeleteHarvestBuyerAccounts([a2.Id]));
        Assert.Single(_db.ListHarvestBuyerAccounts());
    }

    [Fact]
    public void Db_BulkImport_AccountsAndProxies_AndProxiesOnlyRoundRobin()
    {
        var res1 = _db.BulkImportHarvestBuyerAccounts(new HarvestBulkImportAccountsInput(
            LoginsText: """
                alice|pw1|.shopee.vn=SPC_F=f1
                bad-line-no-pipe
                bob|pw2
                ALICE|pw1-updated
                """,
            ProxiesText: """
                KIOTKEY0001
                10.0.0.1:8080:usr:secretpw
                """,
            Region: "nam",
            ProxyType: "http"));

        Assert.Equal(2, res1.AddedAccounts);
        Assert.Equal(1, res1.UpdatedAccounts);
        Assert.Equal(3, res1.AssignedProxies);
        Assert.Single(res1.InvalidLines);

        var list = _db.ListHarvestBuyerAccounts();
        Assert.Equal(2, list.Count);
        var alice = list.First(a => a.Username.Equals("alice", StringComparison.OrdinalIgnoreCase));
        var bob = list.First(a => a.Username.Equals("bob", StringComparison.OrdinalIgnoreCase));
        Assert.Equal("ALICE|pw1-updated", alice.ShopeeAccountLogin);
        Assert.Equal("KIOTKEY0001", alice.KiotProxyKey); // 3rd valid login wrapped around to index 0
        Assert.Equal("10.0.0.1:8080:usr:secretpw", bob.ManualProxy);
        Assert.Equal("nam", alice.Region);

        // Proxy-only mode assigns round-robin to existing accounts.
        var res2 = _db.BulkImportHarvestBuyerAccounts(new HarvestBulkImportAccountsInput(
            LoginsText: "",
            ProxiesText: "http://2.2.2.2:9000\nKIOTKEY9999",
            Region: "trung",
            ProxyType: "http"));

        Assert.Equal(0, res2.AddedAccounts);
        Assert.Equal(0, res2.UpdatedAccounts);
        Assert.Equal(2, res2.AssignedProxies);
        Assert.Empty(res2.InvalidLines);

        list = _db.ListHarvestBuyerAccounts();
        Assert.Equal("http://2.2.2.2:9000", list[0].ManualProxy);
        Assert.Equal(string.Empty, list[0].KiotProxyKey);
        Assert.Equal("KIOTKEY9999", list[1].KiotProxyKey);
        Assert.Equal(string.Empty, list[1].ManualProxy);
    }

    [Fact]
    public void Db_ProxyPool_ValidationRejectsWithoutOverwriteAndNeverLeaksPassword()
    {
        var saved = _db.SaveHarvestProxyPoolConfig(new HarvestSaveProxyPoolInput(
            RawText: """
                KIOTKEY12345
                https://1.2.3.4:8443
                socks4://5.6.7.8:1080
                socks5://u1:p1@9.9.9.9:1080
                10.1.2.3:8080:u2:p2
                KIOTKEY12345
                """,
            Region: "bac",
            ProxyType: "http",
            OverrideAccountProxy: true));

        Assert.True(saved.Ok);
        Assert.Empty(saved.Errors);
        Assert.Equal(1, saved.Config.KiotCount);
        Assert.Equal(4, saved.Config.StaticCount);
        Assert.Single(saved.Config.Warnings); // SOCKS5 with auth warning
        Assert.Equal(5, saved.Config.Entries.Count);

        // Attempt to save invalid reversed proxy containing a secret password.
        var bad = _db.SaveHarvestProxyPoolConfig(new HarvestSaveProxyPoolInput(
            RawText: "myuser:SuperSecretPw99:1.2.3.4:8080",
            Region: "nam",
            ProxyType: "http",
            OverrideAccountProxy: false));

        Assert.False(bad.Ok);
        Assert.NotEmpty(bad.Errors);
        Assert.All(bad.Errors, e => Assert.DoesNotContain("SuperSecretPw99", e));
        Assert.DoesNotContain("SuperSecretPw99", bad.Message);

        // Existing saved config MUST remain untouched.
        var current = _db.GetHarvestProxyPoolConfig();
        Assert.Equal(5, current.Entries.Count);
        Assert.Equal("bac", current.Region);
        Assert.True(current.OverrideAccountProxy);
    }

    [Fact]
    public void Db_ImportLegacy_AccountsJsonAndProxyConfig_IsIdempotentAndReadOnly()
    {
        var legacyDir = Path.Combine(_tempDir, "legacy");
        Directory.CreateDirectory(legacyDir);
        var accountsJsonPath = Path.Combine(legacyDir, "accounts.json");
        var proxyConfigPath = Path.Combine(legacyDir, "proxy-config.json");

        File.WriteAllText(accountsJsonPath, """
        {
          "Version": 1,
          "Accounts": [
            {
              "Id": "leg-1",
              "Label": "Legacy One",
              "ShopeeAccountLogin": "leguser1|pw1|.shopee.vn=SPC_F=f_one",
              "OpenWithShopeeAccount": true,
              "KiotProxyKey": "KIOTLEG1111",
              "Region": "bac",
              "ProxyType": "http",
              "ManualProxy": "",
              "RequireProxy": true,
              "Disabled": false,
              "LastUsedTick": 5
            }
          ],
          "Proxies": ["KIOTPOOLAAA1"]
        }
        """);

        File.WriteAllText(proxyConfigPath, """
        {
          "Version": 1,
          "Entries": ["KIOTPOOLAAA1", "http://12.34.56.78:8080"],
          "Region": "nam",
          "ProxyType": "http"
        }
        """);

        var hashAccountsBefore = Sha256(accountsJsonPath);
        var hashProxyBefore = Sha256(proxyConfigPath);

        var (avail, summary) = _db.DetectLegacyHarvestSource(
            legacyHarvestJsonOverride: accountsJsonPath,
            legacySharedProxyJsonOverride: proxyConfigPath,
            legacySqliteDbOverride: Path.Combine(legacyDir, "missing.db"));
        Assert.True(avail);
        Assert.NotNull(summary);

        var first = _db.ImportLegacyHarvestAccounts(
            legacyHarvestJsonOverride: accountsJsonPath,
            legacySharedProxyJsonOverride: proxyConfigPath,
            legacySqliteDbOverride: Path.Combine(legacyDir, "missing.db"));
        Assert.True(first.Ok);
        Assert.Equal(1, first.ImportedAccounts);
        Assert.Equal(0, first.UpdatedAccounts);
        Assert.Equal(2, first.ImportedPoolProxies);

        // Re-import is strictly idempotent.
        var second = _db.ImportLegacyHarvestAccounts(
            legacyHarvestJsonOverride: accountsJsonPath,
            legacySharedProxyJsonOverride: proxyConfigPath,
            legacySqliteDbOverride: Path.Combine(legacyDir, "missing.db"));
        Assert.True(second.Ok);
        Assert.Equal(0, second.ImportedAccounts);
        Assert.Equal(1, second.UpdatedAccounts);
        Assert.Equal(0, second.ImportedPoolProxies);

        Assert.Single(_db.ListHarvestBuyerAccounts());
        var pool = _db.GetHarvestProxyPoolConfig();
        Assert.Equal(2, pool.Entries.Count);
        Assert.Equal("nam", pool.Region);

        // Source files untouched.
        Assert.Equal(hashAccountsBefore, Sha256(accountsJsonPath));
        Assert.Equal(hashProxyBefore, Sha256(proxyConfigPath));
    }

    [Fact]
    public void Db_ImportLegacy_SqliteReadOnlyWithOverlay_DoesNotModifyLegacyDb()
    {
        var legacyDir = Path.Combine(_tempDir, "legacy-db");
        Directory.CreateDirectory(legacyDir);
        var sqlitePath = Path.Combine(legacyDir, "shopee_data.db");
        var overlayPath = Path.Combine(legacyDir, "accounts-overlay.json");

        using (var conn = new SqliteConnection($"Data Source={sqlitePath};Mode=ReadWriteCreate;Pooling=False;"))
        {
            conn.Open();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = """
                CREATE TABLE Accounts (Id TEXT, Username TEXT, Password TEXT, Cookie TEXT, ProfileName TEXT, Status TEXT);
                INSERT INTO Accounts VALUES ('db-1', 'dbuser', 'dbpass', 'spcf_val', 'P1', 'ok');
                CREATE TABLE Proxies (Id TEXT, Name TEXT, Address TEXT);
                INSERT INTO Proxies VALUES ('none', 'None', '');
                INSERT INTO Proxies VALUES ('p1', 'P1', '1.1.1.1:8080');
                """;
            cmd.ExecuteNonQuery();
        }

        File.WriteAllText(overlayPath, """
        {
          "Accounts": {
            "db-1": { "Label": "From Overlay", "KiotProxyKey": "OVKEY9999", "Region": "trung", "Disabled": true }
          }
        }
        """);

        var beforeHash = Sha256(sqlitePath);
        var res = _db.ImportLegacyHarvestAccounts(
            legacyHarvestJsonOverride: Path.Combine(legacyDir, "missing.json"),
            legacySharedProxyJsonOverride: Path.Combine(legacyDir, "missing-proxy.json"),
            legacySqliteDbOverride: sqlitePath,
            legacyOverlayJsonOverride: overlayPath);

        Assert.True(res.Ok);
        Assert.Equal(1, res.ImportedAccounts);
        Assert.Equal(1, res.ImportedPoolProxies);

        var acc = Assert.Single(_db.ListHarvestBuyerAccounts());
        Assert.Equal("From Overlay", acc.Label);
        Assert.Equal("dbuser|dbpass|.shopee.vn=SPC_F=spcf_val", acc.ShopeeAccountLogin);
        Assert.Equal("OVKEY9999", acc.KiotProxyKey);
        Assert.Equal("trung", acc.Region);
        Assert.True(acc.Disabled);
        Assert.Equal(beforeHash, Sha256(sqlitePath));
    }

    [Fact]
    public void Db_CheckOk_UpsertPromoteDoesNotDelete_AndCheckSettingsClamp()
    {
        var savedSettings = _db.SaveHarvestCheckSettings(new HarvestCheckSettingsDto(
            AccountsText: "u1|p1\nu2|p2",
            ProxyListText: "KEY1",
            Lanes: 99,
            HoldSeconds: -5));
        Assert.Equal(5, savedSettings.Lanes);
        Assert.Equal(0, savedSettings.HoldSeconds);

        var row1 = _db.UpsertHarvestCheckOkRow(new HarvestRecordCheckOkInput("u1|p1", "u1", "persist:harvest-check-1", "OK"));
        var row1Upd = _db.UpsertHarvestCheckOkRow(new HarvestRecordCheckOkInput("u1|p1", "u1", "persist:harvest-check-2", "OK (verified)"));
        Assert.Equal(row1.Id, row1Upd.Id);
        Assert.Equal("persist:harvest-check-2", row1Upd.PartitionKey);

        // Pre-existing account matching case-insensitively should be updated on promote.
        var existing = _db.SaveHarvestBuyerAccount(new HarvestSaveBuyerAccountInput(
            ShopeeAccountLogin: "U1|oldpw",
            Disabled: true));
        _db.MarkHarvestBuyerAccountState(new HarvestMarkAccountStateInput(existing.Id, LastError: "old error"));

        var row2 = _db.UpsertHarvestCheckOkRow(new HarvestRecordCheckOkInput("u2|p2", "u2", "persist:harvest-check-3", "OK"));

        var promoted = _db.PromoteCheckOkRowsToAccounts([row1.Id, row2.Id]);
        Assert.Equal(2, promoted.Count);
        Assert.Equal("persist:harvest-check-2", promoted[0].PartitionKeyFrom);
        Assert.Equal(existing.Id, promoted[0].BuyerAccount.Id);
        Assert.Equal("u1|p1", promoted[0].BuyerAccount.ShopeeAccountLogin);
        Assert.False(promoted[0].BuyerAccount.Disabled);
        Assert.Null(promoted[0].BuyerAccount.LastError);

        // check_ok rows MUST still exist until Electron deletes them post-cookie copy.
        Assert.Equal(2, _db.ListHarvestCheckOkRows().Count);
        Assert.Equal(2, _db.DeleteHarvestCheckOkRows([row1.Id, row2.Id]));
        Assert.Empty(_db.ListHarvestCheckOkRows());
    }

    // ── 3. HarvestKiotProxyService ────────────────────────────────────────────

    [Fact]
    public async Task KiotService_StickyCurrentReuseAndCache_AndGraceOnRateLimit()
    {
        var now = new DateTimeOffset(2026, 12, 1, 0, 0, 0, TimeSpan.Zero);
        var calls = new List<string>();
        var currentCallCount = 0;

        using var handler = new StubHttpHandler(req =>
        {
            calls.Add(req.RequestUri!.AbsolutePath);
            if (req.RequestUri.AbsolutePath.EndsWith("/current", StringComparison.Ordinal))
            {
                currentCallCount++;
                if (currentCallCount == 1)
                {
                    return Json(HttpStatusCode.OK, """
                        {"success":true,"data":{"http":"11.22.33.44:8000","realIpAddress":"11.22.33.44","ttl":900,"nextRequestAt":1700000000000}}
                        """);
                }
                return Json(HttpStatusCode.TooManyRequests, """{"success":false,"error":"RATE_LIMIT","message":"RATE_LIMIT"}""");
            }
            return Json(HttpStatusCode.InternalServerError, """{"success":false}""");
        });

        using var http = new HttpClient(handler);
        using var svc = new HarvestKiotProxyService(http, clock: () => now);
        var acc = MakeRow(1, kiotKey: "KSTICKY01");
        var pool = EmptyPool();

        // First call hits /current.
        var r1 = await svc.ResolveForBuyerAccountAsync(acc, [acc], pool);
        Assert.True(r1.Ok);
        Assert.Equal("kiot", r1.Source);
        Assert.Equal("http://11.22.33.44:8000", r1.ProxyUrl);
        Assert.Equal("11.22.33.44", r1.RealIp);
        Assert.Equal(900, r1.TtlSeconds);
        Assert.Single(calls);

        // Within 30s -> served from memory cache, no second HTTP call.
        now = now.AddSeconds(15);
        var r2 = await svc.ResolveForBuyerAccountAsync(acc, [acc], pool);
        Assert.True(r2.Ok);
        Assert.Single(calls);

        // After 60s -> /current hits RATE_LIMIT -> falls back to 15m grace cache.
        now = now.AddSeconds(45);
        var r3 = await svc.ResolveForBuyerAccountAsync(acc, [acc], pool);
        Assert.True(r3.Ok);
        Assert.Equal("http://11.22.33.44:8000", r3.ProxyUrl);
        Assert.Equal(2, calls.Count);
        Assert.DoesNotContain(calls, c => c.EndsWith("/new", StringComparison.Ordinal));
    }

    [Fact]
    public async Task KiotService_StickyExpiredFallsBackToNew_KeyExpiredIsFatalWithoutCallingNew()
    {
        var calls = new List<string>();
        using var handler = new StubHttpHandler(req =>
        {
            calls.Add(req.RequestUri!.PathAndQuery);
            if (req.RequestUri.Query.Contains("KEXPIREDSTICKY", StringComparison.Ordinal))
            {
                if (req.RequestUri.AbsolutePath.EndsWith("/current", StringComparison.Ordinal))
                {
                    return Json(HttpStatusCode.BadRequest,
                        """{"success":false,"error":"PROXY_NOT_FOUND_BY_KEY","message":"Could not find the proxy being used by key"}""");
                }
                return Json(HttpStatusCode.OK,
                    """{"success":true,"data":{"http":"55.66.77.88:8001","realIpAddress":"55.66.77.88","ttl":1800}}""");
            }

            if (req.RequestUri.Query.Contains("KDEADKEY00001", StringComparison.Ordinal))
            {
                return Json(HttpStatusCode.BadRequest,
                    """{"success":false,"error":"KEY_EXPIRED","message":"Key proxy đã hết hạn, vui lòng gia hạn để tiếp tục sử dụng"}""");
            }

            return Json(HttpStatusCode.NotFound, """{"success":false}""");
        });

        using var http = new HttpClient(handler);
        using var svc = new HarvestKiotProxyService(http);

        var stickyAcc = MakeRow(1, kiotKey: "KEXPIREDSTICKY", region: "nam");
        var r1 = await svc.ResolveForBuyerAccountAsync(stickyAcc, [stickyAcc], EmptyPool());
        Assert.True(r1.Ok);
        Assert.Equal("http://55.66.77.88:8001", r1.ProxyUrl);
        Assert.Contains(calls, c => c.Contains("/new?key=KEXPIREDSTICKY&region=nam", StringComparison.Ordinal));

        calls.Clear();
        var deadAcc = MakeRow(2, kiotKey: "KDEADKEY00001");
        var r2 = await svc.ResolveForBuyerAccountAsync(deadAcc, [deadAcc], EmptyPool());
        Assert.False(r2.Ok);
        Assert.Equal("blocked", r2.Source);
        Assert.True(r2.IsKeyFatal);
        Assert.Single(calls);
        Assert.DoesNotContain(calls, c => c.Contains("/new", StringComparison.Ordinal));
    }

    [Fact]
    public async Task KiotService_AvoidProxyUrlTriggersNew_AndRequireProxyFailClosed()
    {
        var calls = new List<string>();
        using var handler = new StubHttpHandler(req =>
        {
            calls.Add(req.RequestUri!.AbsolutePath);
            if (req.RequestUri.AbsolutePath.EndsWith("/current", StringComparison.Ordinal))
            {
                return Json(HttpStatusCode.OK, """{"success":true,"data":{"http":"1.1.1.1:8080","realIpAddress":"1.1.1.1"}}""");
            }
            return Json(HttpStatusCode.OK, """{"success":true,"data":{"http":"2.2.2.2:8080","realIpAddress":"2.2.2.2"}}""");
        });

        using var http = new HttpClient(handler);
        using var svc = new HarvestKiotProxyService(http);

        var kiotAcc = MakeRow(1, kiotKey: "KROTATE01");
        var res = await svc.ResolveForBuyerAccountAsync(kiotAcc, [kiotAcc], EmptyPool(), avoidProxyUrl: "http://1.1.1.1:8080/");
        Assert.True(res.Ok);
        Assert.Equal("http://2.2.2.2:8080", res.ProxyUrl);
        Assert.Contains(calls, c => c.EndsWith("/new", StringComparison.Ordinal));

        var noProxyStrict = MakeRow(2, requireProxy: true);
        var blocked = await svc.ResolveForBuyerAccountAsync(noProxyStrict, [noProxyStrict], EmptyPool());
        Assert.False(blocked.Ok);
        Assert.Equal("blocked", blocked.Source);

        var noProxyAllowed = MakeRow(3, requireProxy: false);
        var direct = await svc.ResolveForBuyerAccountAsync(noProxyAllowed, [noProxyAllowed], EmptyPool());
        Assert.True(direct.Ok);
        Assert.Equal("direct", direct.Source);
        Assert.Null(direct.ProxyUrl);
    }

    [Fact]
    public async Task KiotService_TestProxies_NeverCallsNewOnRateLimitOrTimeToChange()
    {
        var newCalls = new ConcurrentBag<string>();
        using var handler = new StubHttpHandler(req =>
        {
            if (req.RequestUri!.AbsolutePath.EndsWith("/new", StringComparison.Ordinal))
            {
                newCalls.Add(req.RequestUri.Query);
            }

            if (req.RequestUri.Query.Contains("K_RATE_LIM", StringComparison.Ordinal))
                return Json(HttpStatusCode.TooManyRequests, """{"success":false,"error":"RATE_LIMIT","message":"RATE_LIMIT K_RATE_LIM"}""");

            if (req.RequestUri.Query.Contains("K_TTC_WAIT", StringComparison.Ordinal))
                return Json(HttpStatusCode.BadRequest, """{"success":false,"error":"TIME_TO_CHANGE_INVALID","message":"Gửi lại sau 40 giây"}""");

            if (req.RequestUri.Query.Contains("K_STICKY_OK", StringComparison.Ordinal))
                return Json(HttpStatusCode.OK, """{"success":true,"data":{"http":"3.3.3.3:8080","realIpAddress":"3.3.3.3","ttl":600}}""");

            return Json(HttpStatusCode.InternalServerError, """{"success":false}""");
        });

        using var http = new HttpClient(handler);
        using var svc = new HarvestKiotProxyService(
            http,
            tcpProbe: (host, port, _, _) => Task.FromResult(host == "9.9.9.9" && port == 8080));

        var raw = """
            K_RATE_LIM
            K_TTC_WAIT
            K_STICKY_OK
            9.9.9.9:8080:u:SuperPw
            """;

        var result = await svc.TestProxiesAsync(raw, "random", "http");
        Assert.False(result.Ok);
        Assert.Empty(result.Errors);
        Assert.Empty(newCalls);
        Assert.Equal(4, result.Results.Count);

        Assert.False(result.Results[0].Ok);
        Assert.DoesNotContain("K_RATE_LIM", result.Results[0].MaskedLabel);
        Assert.DoesNotContain("K_RATE_LIM", result.Results[0].Message);

        Assert.False(result.Results[1].Ok);
        Assert.True(result.Results[2].Ok);
        Assert.Equal("3.3.3.3", result.Results[2].Ip);
        Assert.Equal(600, result.Results[2].TtlSeconds);

        Assert.True(result.Results[3].Ok);
        Assert.DoesNotContain("SuperPw", result.Results[3].MaskedLabel);
        Assert.DoesNotContain("SuperPw", result.Results[3].Message);
    }

    [Fact]
    public async Task KiotService_AcquireFreshCheckProxy_RotatesAndReturnsCooldownWaitMsWithoutSleeping()
    {
        var now = new DateTimeOffset(2026, 12, 1, 0, 0, 0, TimeSpan.Zero);
        var nextA = now.AddSeconds(30).ToUnixTimeMilliseconds();
        var nextB = now.AddSeconds(12).ToUnixTimeMilliseconds();
        var calls = new List<string>();

        using var handler = new StubHttpHandler(req =>
        {
            calls.Add(req.RequestUri!.Query);
            if (req.RequestUri.Query.Contains("KEY_A", StringComparison.Ordinal))
            {
                return Json(HttpStatusCode.OK,
                    $$$"""{"success":true,"data":{"http":"10.1.1.1:8000","realIpAddress":"10.1.1.1","nextRequestAt":{{{nextA}}}}}""");
            }
            if (req.RequestUri.Query.Contains("KEY_B", StringComparison.Ordinal))
            {
                return Json(HttpStatusCode.OK,
                    $$$"""{"success":true,"data":{"http":"10.2.2.2:8000","realIpAddress":"10.2.2.2","nextRequestAt":{{{nextB}}}}}""");
            }
            if (req.RequestUri.Query.Contains("KEY_DEAD", StringComparison.Ordinal))
            {
                return Json(HttpStatusCode.BadRequest, """{"success":false,"error":"KEY_NOT_FOUND","message":"Không tồn tại key"}""");
            }
            return Json(HttpStatusCode.NotFound, """{"success":false}""");
        });

        using var http = new HttpClient(handler);
        using var svc = new HarvestKiotProxyService(http, clock: () => now);

        var r1 = await svc.AcquireFreshCheckProxyAsync(["KEY_A", "KEY_B"]);
        Assert.True(r1.Ok);
        Assert.Equal("http://10.1.1.1:8000", r1.ProxyUrl);

        var r2 = await svc.AcquireFreshCheckProxyAsync(["KEY_A", "KEY_B"]);
        Assert.True(r2.Ok);
        Assert.Equal("http://10.2.2.2:8000", r2.ProxyUrl);

        // Both cooling down: KEY_B is sooner (12s). Must return immediately with CooldownWaitMs.
        var r3 = await svc.AcquireFreshCheckProxyAsync(["KEY_A", "KEY_B"]);
        Assert.False(r3.Ok);
        Assert.Equal("kiot", r3.Source);
        Assert.False(r3.IsKeyFatal);
        Assert.Equal(12_000, r3.CooldownWaitMs);

        // Advance past KEY_B cooldown -> acquires KEY_B again.
        now = now.AddSeconds(13);
        var r4 = await svc.AcquireFreshCheckProxyAsync(["KEY_A", "KEY_B"]);
        Assert.True(r4.Ok);
        Assert.Equal("http://10.2.2.2:8000", r4.ProxyUrl);

        // All dead keys -> IsKeyFatal = true.
        var dead = await svc.AcquireFreshCheckProxyAsync(["KEY_DEAD"]);
        Assert.False(dead.Ok);
        Assert.True(dead.IsKeyFatal);

        // Empty list -> direct none.
        var none = await svc.AcquireFreshCheckProxyAsync([]);
        Assert.True(none.Ok);
        Assert.Equal("none", none.Source);
        Assert.Null(none.ProxyUrl);
    }

    // ── 4. SidecarDispatcher JSON-RPC round-trip for all 17 new methods ───────

    [Fact]
    public async Task Dispatcher_All17HarvestAccountProxyAndCheckRpcMethods_RoundTrip()
    {
        using var kiotHandler = new StubHttpHandler(req =>
        {
            if (req.RequestUri!.AbsolutePath.EndsWith("/current", StringComparison.Ordinal))
            {
                return Json(HttpStatusCode.OK, """{"success":true,"data":{"http":"4.4.4.4:8080","realIpAddress":"4.4.4.4","ttl":1200}}""");
            }
            return Json(HttpStatusCode.OK, """{"success":true,"data":{"http":"5.5.5.5:8080","realIpAddress":"5.5.5.5","nextRequestAt":0}}""");
        });
        using var kiotHttp = new HttpClient(kiotHandler);
        using var proxySvc = new HarvestKiotProxyService(
            kiotHttp,
            tcpProbe: (_, _, _, _) => Task.FromResult(true));
        using var hubHttp = new HttpClient(new StubHttpHandler(_ => Json(HttpStatusCode.OK, "{}")));
        using var hubClient = new HubSyncClient(hubHttp);
        await using var harvestManager = new HarvestSidecarManager(_db, hubClient, startWorker: false, proxyService: proxySvc);
        var dispatcher = new SidecarDispatcher(_db, hubClient, harvestManager: harvestManager);

        // 1. harvest.saveAccount
        var acc = await CallAsync(dispatcher, 1, "harvest.saveAccount", new
        {
            label = "RPC Buyer",
            shopeeAccountLogin = "rpcuser|rpcpass|.shopee.vn=SPC_F=f1|p2",
            kiotProxyKey = "KRPCTEST1234",
            region = "bac",
            proxyType = "http",
        });
        var accId = acc.GetProperty("id").GetInt64();
        Assert.Equal($"persist:harvest-buyer-{accId}", acc.GetProperty("partitionKey").GetString());

        // 2. harvest.saveProxyPool
        var poolRes = await CallAsync(dispatcher, 2, "harvest.saveProxyPool", new
        {
            rawText = "KRPCTEST1234\n10.20.30.40:8080",
            region = "bac",
            proxyType = "http",
            overrideAccountProxy = true,
        });
        Assert.True(poolRes.GetProperty("ok").GetBoolean());

        // 3. harvest.getAccountsBundle
        var bundle = await CallAsync(dispatcher, 3, "harvest.getAccountsBundle");
        Assert.Single(bundle.GetProperty("accounts").EnumerateArray());
        Assert.Equal(2, bundle.GetProperty("proxyPool").GetProperty("entries").GetArrayLength());

        // 4. harvest.markAccountState
        var marked = await CallAsync(dispatcher, 4, "harvest.markAccountState", new
        {
            accountId = accId,
            disabled = true,
            lastError = "CAPTCHA",
            touchLastUsed = true,
        });
        Assert.True(marked.GetProperty("disabled").GetBoolean());
        Assert.Equal(1, marked.GetProperty("lastUsedTick").GetInt64());

        // 5. harvest.reenableAccounts
        var reenabled = await CallAsync(dispatcher, 5, "harvest.reenableAccounts", new { accountIds = new[] { accId } });
        Assert.Equal(1, reenabled.GetProperty("updated").GetInt32());

        // 6. harvest.resolveAccountProxy
        var resolved = await CallAsync(dispatcher, 6, "harvest.resolveAccountProxy", new { accountId = accId });
        Assert.True(resolved.GetProperty("ok").GetBoolean());
        Assert.Equal("kiot", resolved.GetProperty("source").GetString());
        Assert.Equal("http://4.4.4.4:8080", resolved.GetProperty("proxyUrl").GetString());

        // 7. harvest.testProxies
        var tested = await CallAsync(dispatcher, 7, "harvest.testProxies", new { rawText = "10.20.30.40:8080" });
        Assert.True(tested.GetProperty("ok").GetBoolean());

        // 8. harvest.acquireFreshCheckProxy
        var acquired = await CallAsync(dispatcher, 8, "harvest.acquireFreshCheckProxy", new
        {
            rawLines = new[] { "KCHECKPOOL1" },
            region = "random",
            proxyType = "http",
        });
        Assert.True(acquired.GetProperty("ok").GetBoolean());
        Assert.Equal("http://5.5.5.5:8080", acquired.GetProperty("proxyUrl").GetString());

        // 9. harvest.bulkImportAccounts
        var bulk = await CallAsync(dispatcher, 9, "harvest.bulkImportAccounts", new
        {
            loginsText = "bulk1|pw1\nbulk2|pw2",
            proxiesText = "1.2.3.4:8080",
        });
        Assert.Equal(2, bulk.GetProperty("addedAccounts").GetInt32());

        // 10. harvest.importLegacyAccounts
        var customLegacyPath = Path.Combine(_tempDir, "custom-legacy.json");
        File.WriteAllText(customLegacyPath, """{"Accounts":[{"Id":"c1","ShopeeAccountLogin":"legc1|pwc1"}],"Proxies":["7.7.7.7:8080"]}""");
        var imported = await CallAsync(dispatcher, 10, "harvest.importLegacyAccounts", new { customFilePath = customLegacyPath });
        Assert.True(imported.GetProperty("ok").GetBoolean());
        Assert.Equal(1, imported.GetProperty("importedAccounts").GetInt32());
        Assert.Equal(1, imported.GetProperty("importedPoolProxies").GetInt32());

        // 11. harvest.saveCheckSettings
        var savedChk = await CallAsync(dispatcher, 11, "harvest.saveCheckSettings", new
        {
            accountsText = "chk1|pw1",
            proxyListText = "K1",
            lanes = 3,
            holdSeconds = 7,
        });
        Assert.Equal(3, savedChk.GetProperty("lanes").GetInt32());

        // 12. harvest.getCheckSettings
        var gotChk = await CallAsync(dispatcher, 12, "harvest.getCheckSettings");
        Assert.Equal("chk1|pw1", gotChk.GetProperty("accountsText").GetString());
        Assert.Equal(7, gotChk.GetProperty("holdSeconds").GetInt32());

        // 13. harvest.recordCheckOk
        var chkOk = await CallAsync(dispatcher, 13, "harvest.recordCheckOk", new
        {
            loginLine = "chk1|pw1",
            username = "chk1",
            partitionKey = "persist:harvest-check-99",
            statusText = "OK",
        });
        var chkOkId = chkOk.GetProperty("id").GetInt64();

        // 14. harvest.listCheckOk
        var chkList = await CallAsync(dispatcher, 14, "harvest.listCheckOk");
        Assert.Single(chkList.GetProperty("rows").EnumerateArray());

        // 15. harvest.promoteCheckOk
        var promoted = await CallAsync(dispatcher, 15, "harvest.promoteCheckOk", new { ids = new[] { chkOkId } });
        var firstItem = promoted.GetProperty("items")[0];
        Assert.Equal("persist:harvest-check-99", firstItem.GetProperty("partitionKeyFrom").GetString());
        var promotedAccId = firstItem.GetProperty("buyerAccount").GetProperty("id").GetInt64();

        // 16. harvest.deleteCheckOk
        var delChk = await CallAsync(dispatcher, 16, "harvest.deleteCheckOk", new { ids = new[] { chkOkId } });
        Assert.Equal(1, delChk.GetProperty("deleted").GetInt32());

        // 17. harvest.deleteAccounts
        var delAcc = await CallAsync(dispatcher, 17, "harvest.deleteAccounts", new { accountIds = new[] { accId, promotedAccId } });
        Assert.Equal(2, delAcc.GetProperty("deleted").GetInt32());
    }

    [Fact]
    public void LegacyChromeCookieReader_StripsV24HostHashPrefixAndConvertsWebKitTimestamp()
    {
        const string hostKey = ".shopee.vn";
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(hostKey));
        var cookieBytes = Encoding.UTF8.GetBytes("vi");
        var v24Plaintext = new byte[hash.Length + cookieBytes.Length];
        Buffer.BlockCopy(hash, 0, v24Plaintext, 0, hash.Length);
        Buffer.BlockCopy(cookieBytes, 0, v24Plaintext, hash.Length, cookieBytes.Length);

        var stripped = LegacyChromeCookieReader.StripV24HostHashPrefix(v24Plaintext, hostKey, 24);
        Assert.Equal("vi", Encoding.UTF8.GetString(stripped));

        // Wrong host key must NOT strip prefix
        var notStrippedWrongHost = LegacyChromeCookieReader.StripV24HostHashPrefix(v24Plaintext, ".google.com", 24);
        Assert.Equal(v24Plaintext.Length, notStrippedWrongHost.Length);

        // Version < 24 must NOT strip prefix
        var notStrippedOldVer = LegacyChromeCookieReader.StripV24HostHashPrefix(v24Plaintext, hostKey, 23);
        Assert.Equal(v24Plaintext.Length, notStrippedOldVer.Length);

        // WebKit timestamp conversion (2026-01-01T00:00:00Z = 1767225600 Unix sec)
        var unixSec = 1_767_225_600L;
        var webkitMicros = (unixSec + 11_644_473_600L) * 1_000_000L;
        Assert.Equal(unixSec, LegacyChromeCookieReader.WebKitMicrosecondsToUnixSeconds(webkitMicros));
    }

    [Fact]
    public void Db_ImportLegacyHarvestAccounts_PreservesCaptchaStatusFromLegacySqlite()
    {
        var dir = Path.Combine(_tempDir, "legacy-status");
        Directory.CreateDirectory(dir);
        var harvestJson = Path.Combine(dir, "accounts.json");
        var sqlitePath = Path.Combine(dir, "shopee_data.db");

        File.WriteAllText(harvestJson, JsonSerializer.Serialize(new
        {
            Version = 1,
            Accounts = new object[]
            {
                new
                {
                    Id = "leg-cap",
                    Label = "CapAcc",
                    ShopeeAccountLogin = "capuser|pw1",
                    Disabled = false,
                    LastError = (string?)null,
                    CaptchaUrl = (string?)null,
                },
                new
                {
                    Id = "leg-existing-err",
                    Label = "ExistingErr",
                    ShopeeAccountLogin = "erruser|pw2",
                    Disabled = false,
                    LastError = "Lỗi cũ từ json",
                    CaptchaUrl = (string?)null,
                },
                new
                {
                    Id = "leg-ok",
                    Label = "OkAcc",
                    ShopeeAccountLogin = "okuser|pw3",
                    Disabled = false,
                    LastError = (string?)null,
                    CaptchaUrl = (string?)null,
                },
            },
            Proxies = new[] { "1.2.3.4:8080" },
        }));

        using (var conn = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = sqlitePath }.ToString()))
        {
            conn.Open();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = """
                CREATE TABLE Accounts (Id TEXT PRIMARY KEY, Username TEXT, Password TEXT, Cookie TEXT, Status TEXT);
                INSERT INTO Accounts VALUES ('leg-cap', 'capuser', 'pw1', '', 'Captcha');
                INSERT INTO Accounts VALUES ('leg-existing-err', 'erruser', 'pw2', '', 'Captcha');
                INSERT INTO Accounts VALUES ('leg-ok', 'okuser', 'pw3', '', 'Ready');
                CREATE TABLE Proxies (Id TEXT PRIMARY KEY, Address TEXT);
                """;
            cmd.ExecuteNonQuery();
        }

        var res = _db.ImportLegacyHarvestAccounts(
            legacyHarvestJsonOverride: harvestJson,
            legacySharedProxyJsonOverride: Path.Combine(dir, "missing.json"),
            legacySqliteDbOverride: sqlitePath,
            legacyOverlayJsonOverride: Path.Combine(dir, "missing-overlay.json"));

        Assert.True(res.Ok);
        Assert.Equal(3, res.ImportedAccounts);

        var accounts = _db.ListHarvestBuyerAccounts();
        var cap = accounts.Single(a => a.Username == "capuser");
        var existingErr = accounts.Single(a => a.Username == "erruser");
        var ok = accounts.Single(a => a.Username == "okuser");

        Assert.Equal("Captcha (từ bản cũ)", cap.LastError);
        Assert.Equal("Lỗi cũ từ json", existingErr.LastError);
        Assert.Null(ok.LastError);
    }

    // ── Helpers ───────────────────────────────────────────────────────────────

    private static HarvestBuyerAccountRow MakeRow(
        long id,
        string kiotKey = "",
        string manualProxy = "",
        string region = "random",
        string proxyType = "http",
        bool requireProxy = true,
        bool disabled = false) =>
        new(
            Id: id,
            LegacyId: null,
            Label: $"Acc {id}",
            ShopeeAccountLogin: $"u{id}|p{id}",
            OpenWithShopeeAccount: true,
            KiotProxyKey: kiotKey,
            Region: region,
            ProxyType: proxyType,
            ManualProxy: manualProxy,
            RequireProxy: requireProxy,
            Disabled: disabled,
            LastError: null,
            CaptchaUrl: null,
            LastUsedTick: 0,
            CreatedAt: "2026-12-01T00:00:00Z",
            UpdatedAt: "2026-12-01T00:00:00Z");

    private static HarvestProxyPoolConfigDto EmptyPool() =>
        new([], "", "random", "http", true, 0, 0, []);

    private static async Task<JsonElement> CallAsync(SidecarDispatcher dispatcher, int id, string method, object? @params = null)
    {
        var req = @params is null
            ? JsonSerializer.Serialize(new { jsonrpc = "2.0", id, method }, SidecarJson.Options)
            : JsonSerializer.Serialize(new { jsonrpc = "2.0", id, method, @params }, SidecarJson.Options);
        var line = await dispatcher.DispatchLineAsync(req);
        using var doc = JsonDocument.Parse(line);
        var root = doc.RootElement;
        if (root.TryGetProperty("error", out var err) && err.ValueKind != JsonValueKind.Null)
        {
            throw new Xunit.Sdk.XunitException($"RPC {method} failed: {err}");
        }
        return root.GetProperty("result").Clone();
    }

    private static HttpResponseMessage Json(HttpStatusCode status, string json) =>
        new(status) { Content = new StringContent(json, Encoding.UTF8, "application/json") };

    private static string Sha256(string path) =>
        Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(path)));

    private sealed class StubHttpHandler(Func<HttpRequestMessage, HttpResponseMessage> handler) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            Task.FromResult(handler(request));
    }
}
