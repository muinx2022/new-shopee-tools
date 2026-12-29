using System.Globalization;
using System.Net;
using System.Text;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Shopee.Sidecar.Data;
using Shopee.Sidecar.Hub;
using Shopee.Sidecar.Orders;
using Shopee.Sidecar.Rpc;
using Xunit;

namespace Shopee.Sidecar.Tests;

public sealed class AccountInfoTests : IDisposable
{
    private readonly string _tempDir;
    private readonly SidecarDb _db;

    public AccountInfoTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), $"shopee-account-info-tests-{Guid.NewGuid():N}");
        _db = new SidecarDb(_tempDir);
    }

    public void Dispose()
    {
        SqliteConnection.ClearAllPools();
        if (Directory.Exists(_tempDir))
        {
            Directory.Delete(_tempDir, recursive: true);
        }
    }

    private sealed class StubHttpHandler(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> handler)
        : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            => handler(request, cancellationToken);
    }

    private static HttpResponseMessage JsonResponse(HttpStatusCode status, object payload) => new(status)
    {
        Content = new StringContent(JsonSerializer.Serialize(payload, SidecarJson.HubJsonOptions), Encoding.UTF8, "application/json"),
    };

    [Fact]
    public void SaveProfile_AndListProfiles_HandleCredentialsAndBackwardCompat()
    {
        var created = _db.SaveProfile(new ProfileSaveInput(
            Id: null,
            Name: "owner:sub01",
            Lane: "xem",
            LoginType: "subaccount",
            SubaccountUser: "owner:sub01",
            ProxyUrl: "http://127.0.0.1:8080",
            Notes: "note",
            Password: "secret-password",
            Phone: "0912345678",
            VerifyEmail: "verify@outlook.com",
            VerifyEmailPassword: "email-password"));

        Assert.Equal("secret-password", created.Password);
        Assert.Equal("0912345678", created.Phone);
        Assert.Equal("verify@outlook.com", created.VerifyEmail);
        Assert.Equal("email-password", created.VerifyEmailPassword);

        var listed = Assert.Single(_db.ListProfiles());
        Assert.Equal("secret-password", listed.Password);
        Assert.Equal("0912345678", listed.Phone);
        Assert.Equal("verify@outlook.com", listed.VerifyEmail);
        Assert.Equal("email-password", listed.VerifyEmailPassword);

        // Passing null for the 4 optional fields MUST preserve existing values.
        var partialUpdate = _db.SaveProfile(new ProfileSaveInput(
            Id: created.Id,
            Name: "owner:sub01-renamed",
            Lane: null,
            LoginType: "subaccount",
            SubaccountUser: "owner:sub01",
            ProxyUrl: "http://127.0.0.1:9090",
            Notes: "updated note"));

        Assert.Equal("owner:sub01-renamed", partialUpdate.Name);
        Assert.Equal("http://127.0.0.1:9090", partialUpdate.ProxyUrl);
        Assert.Equal("secret-password", partialUpdate.Password);
        Assert.Equal("0912345678", partialUpdate.Phone);
        Assert.Equal("verify@outlook.com", partialUpdate.VerifyEmail);
        Assert.Equal("email-password", partialUpdate.VerifyEmailPassword);

        // Passing empty string clears fields to NULL.
        var cleared = _db.SaveProfile(new ProfileSaveInput(
            Id: created.Id,
            Name: "owner:sub01-renamed",
            Lane: null,
            LoginType: "subaccount",
            SubaccountUser: "owner:sub01",
            ProxyUrl: "http://127.0.0.1:9090",
            Notes: "cleared",
            Password: "",
            Phone: "   ",
            VerifyEmail: "",
            VerifyEmailPassword: ""));

        Assert.Null(cleared.Password);
        Assert.Null(cleared.Phone);
        Assert.Null(cleared.VerifyEmail);
        Assert.Null(cleared.VerifyEmailPassword);
    }

    [Fact]
    public async Task ManualShops_DeleteShop_ForgetPinnedShops_AndRpcDispatch_Work()
    {
        var profile = _db.SaveProfile(new ProfileSaveInput(null, "P1", "xem", "subaccount"));
        using var hubClient = new HubSyncClient(new HttpClient(new StubHttpHandler((_, _) =>
            Task.FromResult(JsonResponse(HttpStatusCode.OK, Array.Empty<object>())))));
        var dispatcher = new SidecarDispatcher(_db, hubClient);

        // Add via RPC shops.addManual
        var addResp = await dispatcher.DispatchRawAsync(JsonSerializer.Serialize(new
        {
            jsonrpc = "2.0",
            id = 1,
            method = "shops.addManual",
            @params = new { profileId = profile.Id, shopLogin = "shop_alpha", shopName = "Alpha", shopId = 1001L }
        }));
        Assert.Null(addResp.Error);
        var addJson = JsonSerializer.SerializeToElement(addResp.Result, SidecarJson.Options);
        var alphaId = addJson.GetProperty("shop").GetProperty("id").GetInt64();
        Assert.Equal("shop_alpha", addJson.GetProperty("shop").GetProperty("rowKey").GetString());
        Assert.Equal(1001L, addJson.GetProperty("shop").GetProperty("shopId").GetInt64());

        // Re-upsert updates name while keeping existing shopId when omitted
        var updated = _db.AddManualShop(new AddManualShopInput(profile.Id, "shop_alpha", "Alpha Renamed", null));
        Assert.Equal(alphaId, updated.Id);
        Assert.Equal("Alpha Renamed", updated.ShopName);
        Assert.Equal(1001L, updated.ShopId);

        // Numeric rowKey mismatched with shopId must throw validation exception
        Assert.Throws<SidecarValidationException>(() =>
            _db.AddManualShop(new AddManualShopInput(profile.Id, "2002", "Mismatch", 3003L)));

        // Add second shop and delete first via RPC shops.delete
        var beta = _db.AddManualShop(new AddManualShopInput(profile.Id, "shop_beta", "Beta", 2002L));
        var delResp = await dispatcher.DispatchRawAsync(JsonSerializer.Serialize(new
        {
            jsonrpc = "2.0",
            id = 2,
            method = "shops.delete",
            @params = new { profileId = profile.Id, discoveredShopId = alphaId }
        }));
        Assert.Null(delResp.Error);
        Assert.True(JsonSerializer.SerializeToElement(delResp.Result, SidecarJson.Options).GetProperty("deleted").GetBoolean());
        Assert.Single(_db.ListShops(profile.Id));
        Assert.Equal(beta.Id, _db.ListShops(profile.Id)[0].Id);

        // Forget all pinned shops via RPC shops.forgetPinned
        _db.AddManualShop(new AddManualShopInput(profile.Id, "shop_gamma", "Gamma", null));
        var forgetResp = await dispatcher.DispatchRawAsync(JsonSerializer.Serialize(new
        {
            jsonrpc = "2.0",
            id = 3,
            method = "shops.forgetPinned",
            @params = new { profileId = profile.Id }
        }));
        Assert.Null(forgetResp.Error);
        Assert.Equal(2, JsonSerializer.SerializeToElement(forgetResp.Result, SidecarJson.Options).GetProperty("deletedCount").GetInt32());
        Assert.Empty(_db.ListShops(profile.Id));
    }

    [Fact]
    public async Task SyncAccountsDirectory_PullsAndVaOTrong_AndPushesCredentials()
    {
        _db.SaveHubConfig(new HubConfigSaveInput("https://hub.example.test", "tok-123", false, "PC-01", false));

        // Pre-existing profile with local Password already filled, VerifyEmail empty, VerifyEmailPassword empty
        var existing = _db.SaveProfile(new ProfileSaveInput(
            Id: null,
            Name: "Existing Acc",
            Lane: "xem",
            LoginType: "subaccount",
            SubaccountUser: "owner:existing",
            Password: "local-password",
            VerifyEmail: null,
            VerifyEmailPassword: null));

        // Unnamed subaccount match (name equals login, subaccount_user empty)
        var unnamed = _db.SaveProfile(new ProfileSaveInput(
            Id: null,
            Name: "owner:unnamed",
            Lane: "xem",
            LoginType: "subaccount",
            SubaccountUser: null,
            Password: null,
            VerifyEmail: "local-unnamed@outlook.com",
            VerifyEmailPassword: null));

        string? pushedBody = null;
        using var http = new HttpClient(new StubHttpHandler(async (req, ct) =>
        {
            if (req.Method == HttpMethod.Get && req.RequestUri!.AbsolutePath == HubRoutes.OrdersAccountsDirectory)
            {
                return JsonResponse(HttpStatusCode.OK, new object[]
                {
                    new
                    {
                        login = "owner:new",
                        shops = new[] { new { login = "shop_new", name = "Shop New" } },
                        password = "hub-new-password",
                        verifyEmail = "new@outlook.com",
                        verifyEmailPassword = "hub-new-email-pass"
                    },
                    new
                    {
                        login = "owner:existing",
                        shops = Array.Empty<object>(),
                        password = "hub-should-not-overwrite",
                        verifyEmail = "hub-filled@outlook.com",
                        verifyEmailPassword = "hub-filled-email-pass"
                    },
                    new
                    {
                        login = "owner:unnamed",
                        shops = Array.Empty<object>(),
                        password = "hub-unnamed-password",
                        verifyEmail = "hub-unnamed-should-not-overwrite@outlook.com",
                        verifyEmailPassword = "hub-unnamed-email-pass"
                    }
                });
            }

            if (req.Method == HttpMethod.Post && req.RequestUri!.AbsolutePath == HubRoutes.OrdersAccounts)
            {
                pushedBody = await req.Content!.ReadAsStringAsync(ct);
                return JsonResponse(HttpStatusCode.OK, new { ok = true });
            }

            return new HttpResponseMessage(HttpStatusCode.NotFound);
        }));

        using var hubClient = new HubSyncClient(http);
        var manager = new OrdersSidecarManager(_db, hubClient);

        var res = await manager.SyncAccountsDirectoryAsync(new OrdersSyncDirectoryRequest(PullFromHub: true, PushToHub: true));
        Assert.True(res.Ok);
        Assert.Equal(3, res.Pulled);
        Assert.Equal(1, res.CreatedProfiles);
        Assert.Equal(3, res.PushedAccounts);

        var profiles = _db.ListProfiles();
        var created = profiles.Single(p => p.SubaccountUser == "owner:new");
        Assert.Equal("hub-new-password", created.Password);
        Assert.Equal("new@outlook.com", created.VerifyEmail);
        Assert.Equal("hub-new-email-pass", created.VerifyEmailPassword);

        var updatedExisting = profiles.Single(p => p.Id == existing.Id);
        Assert.Equal("local-password", updatedExisting.Password);
        Assert.Equal("hub-filled@outlook.com", updatedExisting.VerifyEmail);
        Assert.Equal("hub-filled-email-pass", updatedExisting.VerifyEmailPassword);

        var updatedUnnamed = profiles.Single(p => p.Id == unnamed.Id);
        Assert.Equal("owner:unnamed", updatedUnnamed.SubaccountUser);
        Assert.Equal("hub-unnamed-password", updatedUnnamed.Password);
        Assert.Equal("local-unnamed@outlook.com", updatedUnnamed.VerifyEmail);
        Assert.Equal("hub-unnamed-email-pass", updatedUnnamed.VerifyEmailPassword);

        Assert.NotNull(pushedBody);
        using var doc = JsonDocument.Parse(pushedBody!);
        var accounts = doc.RootElement.GetProperty("accounts").EnumerateArray().ToList();
        var pushedExisting = accounts.Single(a => a.GetProperty("login").GetString() == "owner:existing");
        Assert.Equal("local-password", pushedExisting.GetProperty("password").GetString());
        Assert.Equal("hub-filled@outlook.com", pushedExisting.GetProperty("verifyEmail").GetString());
        Assert.Equal("hub-filled-email-pass", pushedExisting.GetProperty("verifyEmailPassword").GetString());
        Assert.False(pushedExisting.TryGetProperty("cookie", out _));
    }

    [Fact]
    public async Task OrdersGetPreparedByDay_UsesHubWithCaseInsensitiveSum_AndFallsBackToLocal()
    {
        var profile = _db.SaveProfile(new ProfileSaveInput(null, "Order Acc", "xem", "subaccount", "owner:ord"));
        _db.AddManualShop(new AddManualShopInput(profile.Id, "shop_a", "Shop A", 101));
        _db.AddManualShop(new AddManualShopInput(profile.Id, "shop_b", "Shop B", 102));
        _db.RecordPickupAlertLocal(profile.Id, "shop_a", "Hà Nội", DateTimeOffset.UtcNow);

        var targetDay = "2026-12-20";
        var localNoon = new DateTimeOffset(2026, 12, 20, 12, 0, 0, TimeZoneInfo.Local.GetUtcOffset(new DateTime(2026, 12, 20, 12, 0, 0)));
        var otherDayNoon = localNoon.AddDays(-1);

        _db.UpsertOrders(
            [
                new NormalizedOrderRow("ORD-1", "1", "Chờ lấy hàng", null, null, null, null, null, null, null, 100000, null, null, null, null, null, "[]", 1, null, null, null, localNoon.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture)),
                new NormalizedOrderRow("ORD-2", "2", "Chờ lấy hàng", null, null, null, null, null, null, null, 100000, null, null, null, null, null, "[]", 1, null, null, null, localNoon.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture)),
                new NormalizedOrderRow("ORD-OLD", "3", "Chờ lấy hàng", null, null, null, null, null, null, null, 100000, null, null, null, null, null, "[]", 1, null, null, null, otherDayNoon.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture)),
            ],
            new OrderSyncContext(profile.Id, "101", "shop_a", "Shop A", "shop_a", "test"),
            DateTimeOffset.UtcNow);

        // Union shop not in discovered_shops
        _db.UpsertOrders(
            [
                new NormalizedOrderRow("ORD-EXTRA", "4", "Chờ lấy hàng", null, null, null, null, null, null, null, 50000, null, null, null, null, null, "[]", 1, null, null, null, localNoon.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture)),
            ],
            new OrderSyncContext(profile.Id, "999", "shop_extra", "Shop Extra", "shop_extra", "test"),
            DateTimeOffset.UtcNow);

        var hubReturnsOk = true;
        _db.SaveHubConfig(new HubConfigSaveInput("https://hub.example.test", "tok-123", false, "PC-01", false));

        using var http = new HttpClient(new StubHttpHandler((req, _) =>
        {
            if (req.RequestUri!.AbsolutePath == HubRoutes.PrepareStats)
            {
                if (!hubReturnsOk)
                {
                    return Task.FromResult(new HttpResponseMessage(HttpStatusCode.InternalServerError));
                }

                return Task.FromResult(JsonResponse(HttpStatusCode.OK, new[]
                {
                    new { shopUsername = "Shop_A", count = 5 },
                    new { shopUsername = "shop_a", count = 2 },
                    new { shopUsername = "SHOP_B", count = 3 },
                }));
            }

            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.NotFound));
        }));

        using var hubClient = new HubSyncClient(http);
        var dispatcher = new SidecarDispatcher(_db, hubClient);

        // 1. Hub succeeds -> overrides with Hub totals, summing case-insensitive keys
        var hubRpc = await dispatcher.DispatchRawAsync(JsonSerializer.Serialize(new
        {
            jsonrpc = "2.0",
            id = 10,
            method = "orders.getPreparedByDay",
            @params = new { profileId = profile.Id, dayKey = targetDay, preferHub = true }
        }));
        Assert.Null(hubRpc.Error);
        var hubRes = JsonSerializer.Deserialize<OrdersPreparedByDayResult>(
            JsonSerializer.Serialize(hubRpc.Result, SidecarJson.Options),
            SidecarJson.Options)!;
        Assert.True(hubRes.UsedHub);
        Assert.Equal("hub", hubRes.Source);
        Assert.Equal(10, hubRes.TotalPrepared);
        Assert.Equal(7, hubRes.Rows.Single(r => r.ShopLogin == "shop_a").PreparedCount);
        Assert.True(hubRes.Rows.Single(r => r.ShopLogin == "shop_a").HasAddressAlert);
        Assert.Equal(3, hubRes.Rows.Single(r => r.ShopLogin == "shop_b").PreparedCount);
        Assert.False(hubRes.Rows.Single(r => r.ShopLogin == "shop_b").HasAddressAlert);
        Assert.Contains(hubRes.Rows, r => r.ShopLogin == "shop_extra" && r.DiscoveredShopId is null);

        // 2. Hub fails -> falls back to local prepared_at counts
        hubReturnsOk = false;
        var localRpc = await dispatcher.DispatchRawAsync(JsonSerializer.Serialize(new
        {
            jsonrpc = "2.0",
            id = 11,
            method = "orders.getPreparedByDay",
            @params = new { profileId = profile.Id, dayKey = targetDay, preferHub = true }
        }));
        Assert.Null(localRpc.Error);
        var localRes = JsonSerializer.Deserialize<OrdersPreparedByDayResult>(
            JsonSerializer.Serialize(localRpc.Result, SidecarJson.Options),
            SidecarJson.Options)!;
        Assert.False(localRes.UsedHub);
        Assert.Equal("local", localRes.Source);
        Assert.Equal(3, localRes.TotalPrepared);
        Assert.Equal(2, localRes.Rows.Single(r => r.ShopLogin == "shop_a").PreparedCount);
        Assert.Equal(0, localRes.Rows.Single(r => r.ShopLogin == "shop_b").PreparedCount);
        Assert.Equal(1, localRes.Rows.Single(r => r.ShopLogin == "shop_extra").PreparedCount);
    }

    [Fact]
    public async Task SyncAccountsDirectory_SyncsDirectAndSubaccountProfiles()
    {
        _db.SaveHubConfig(new HubConfigSaveInput("https://hub.example.test", "tok-123", false, "PC-01", false));

        var existingDirect = _db.SaveProfile(new ProfileSaveInput(
            Id: null,
            Name: "existing_direct_shop",
            Lane: "xem",
            LoginType: "direct",
            SubaccountUser: null,
            Password: "direct-password"));

        var existingSub = _db.SaveProfile(new ProfileSaveInput(
            Id: null,
            Name: "Existing Sub",
            Lane: "xem",
            LoginType: "subaccount",
            SubaccountUser: "owner:existing_sub"));

        string? pushedBody = null;
        using var http = new HttpClient(new StubHttpHandler(async (req, ct) =>
        {
            if (req.Method == HttpMethod.Get && req.RequestUri!.AbsolutePath == HubRoutes.OrdersAccountsDirectory)
            {
                return JsonResponse(HttpStatusCode.OK, new object[]
                {
                    new
                    {
                        login = "ngxuanmui",
                        shops = new[] { new { login = "ngxuanmui", name = "ngxuanmui" } },
                        password = "pw-direct"
                    },
                    new
                    {
                        login = "existing_direct_shop",
                        shops = new[] { new { login = "existing_direct_shop", name = "Existing Direct" } },
                        password = "hub-pw-should-not-overwrite"
                    },
                    new
                    {
                        login = "owner:staff",
                        shops = new[] { new { login = "shop_staff", name = "Shop Staff" } }
                    }
                });
            }

            if (req.Method == HttpMethod.Post && req.RequestUri!.AbsolutePath == HubRoutes.OrdersAccounts)
            {
                pushedBody = await req.Content!.ReadAsStringAsync(ct);
                return JsonResponse(HttpStatusCode.OK, new { ok = true });
            }

            return new HttpResponseMessage(HttpStatusCode.NotFound);
        }));

        using var hubClient = new HubSyncClient(http);
        var manager = new OrdersSidecarManager(_db, hubClient);

        var res = await manager.SyncAccountsDirectoryAsync(new OrdersSyncDirectoryRequest(PullFromHub: true, PushToHub: true));
        Assert.True(res.Ok);
        Assert.Equal(3, res.Pulled);
        Assert.Equal(2, res.CreatedProfiles);
        Assert.Equal(4, res.PushedAccounts);

        var profiles = _db.ListProfiles();

        // Direct login pulled as direct with SubaccountUser == null
        var pulledDirect = Assert.Single(profiles, p => p.Name == "ngxuanmui");
        Assert.Equal("direct", pulledDirect.LoginType);
        Assert.Null(pulledDirect.SubaccountUser);
        Assert.Equal("pw-direct", pulledDirect.Password);

        // Existing direct profile matched without duplicating or overwriting password
        var matchedDirect = Assert.Single(profiles, p => p.Name == "existing_direct_shop");
        Assert.Equal(existingDirect.Id, matchedDirect.Id);
        Assert.Equal("direct", matchedDirect.LoginType);
        Assert.Null(matchedDirect.SubaccountUser);
        Assert.Equal("direct-password", matchedDirect.Password);

        // owner:staff pulled as subaccount with SubaccountUser == "owner:staff"
        var pulledSub = Assert.Single(profiles, p => p.SubaccountUser == "owner:staff");
        Assert.Equal("subaccount", pulledSub.LoginType);

        // Verify both direct and subaccount profiles were pushed
        Assert.NotNull(pushedBody);
        using var doc = JsonDocument.Parse(pushedBody!);
        var pushedLogins = doc.RootElement.GetProperty("accounts").EnumerateArray()
            .Select(a => a.GetProperty("login").GetString())
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        Assert.Contains("existing_direct_shop", pushedLogins);
        Assert.Contains("ngxuanmui", pushedLogins);
        Assert.Contains("owner:existing_sub", pushedLogins);
        Assert.Contains("owner:staff", pushedLogins);
        Assert.Equal("owner:existing_sub", existingSub.SubaccountUser);
    }
}
