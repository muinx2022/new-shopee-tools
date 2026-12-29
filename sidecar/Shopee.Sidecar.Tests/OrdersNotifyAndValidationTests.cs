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

public sealed class OrdersNotifyAndValidationTests : IDisposable
{
    private readonly string _tempDir;
    private readonly SidecarDb _db;
    private DateTimeOffset _nowUtc = new(2026, 12, 29, 3, 0, 0, TimeSpan.Zero);

    public OrdersNotifyAndValidationTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), $"shopee-orders-notify-tests-{Guid.NewGuid():N}");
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

    [Theory]
    [InlineData("https://hooks.slack.com/services/T1/B1/X1", NotifyKenh.Slack)]
    [InlineData("HTTPS://HOOKS.SLACK.COM/services/T1/B1/X1", NotifyKenh.Slack)]
    [InlineData("https://discord.com/api/webhooks/123/abc", NotifyKenh.Discord)]
    [InlineData("https://discordapp.com/api/webhooks/123/abc", NotifyKenh.Discord)]
    [InlineData("https://api.telegram.org/bot123:abc/sendMessage?chat_id=999", NotifyKenh.Telegram)]
    [InlineData("https://api.telegram.org/bot123:abc/getUpdates", NotifyKenh.KhongBiet)]
    [InlineData("", NotifyKenh.KhongBiet)]
    [InlineData("   ", NotifyKenh.KhongBiet)]
    [InlineData("https://example.com/hook", NotifyKenh.KhongBiet)]
    [InlineData(null, NotifyKenh.KhongBiet)]
    public void NhanDienKenh_DetectsExpectedChannels(string? url, NotifyKenh expected)
    {
        Assert.Equal(expected, OrderNotifyService.NhanDienKenh(url));
    }

    [Fact]
    public void KiemTraUrl_ValidatesAllSupportedFormats()
    {
        Assert.Null(OrderNotifyService.KiemTraUrl(null));
        Assert.Null(OrderNotifyService.KiemTraUrl(""));
        Assert.Null(OrderNotifyService.KiemTraUrl("   "));
        Assert.Null(OrderNotifyService.KiemTraUrl("https://hooks.slack.com/services/T/B/X"));
        Assert.Null(OrderNotifyService.KiemTraUrl("https://discord.com/api/webhooks/1/tok"));
        Assert.Null(OrderNotifyService.KiemTraUrl("https://discordapp.com/api/webhooks/1/tok"));
        Assert.Null(OrderNotifyService.KiemTraUrl("https://api.telegram.org/bot123:ABC/sendMessage?chat_id=-100123"));

        Assert.Equal(
            "URL phải là webhook Slack / Discord / Telegram.",
            OrderNotifyService.KiemTraUrl("https://example.com/webhook"));
        Assert.Equal(
            "URL Telegram phải đúng dạng https://api.telegram.org/bot<token>/sendMessage?chat_id=<id> (đừng dán URL getUpdates).",
            OrderNotifyService.KiemTraUrl("https://api.telegram.org/bot123:ABC/getUpdates"));
        Assert.Equal(
            "URL Telegram thiếu ?chat_id=...",
            OrderNotifyService.KiemTraUrl("https://api.telegram.org/bot123:ABC/sendMessage"));
        Assert.Equal(
            "URL Telegram thiếu ?chat_id=...",
            OrderNotifyService.KiemTraUrl("https://api.telegram.org/bot123:ABC/sendMessage?chat_id="));
    }

    [Fact]
    public void TaoNoiDungGui_FormatsPayloadPerChannel()
    {
        var (slackUrl, slackBody) = OrderNotifyService.TaoNoiDungGui(
            NotifyKenh.Slack,
            "https://hooks.slack.com/services/T/B/X",
            "Xin chào 🚀");
        Assert.Equal("https://hooks.slack.com/services/T/B/X", slackUrl);
        using (var doc = JsonDocument.Parse(slackBody))
        {
            Assert.Equal("Xin chào 🚀", doc.RootElement.GetProperty("text").GetString());
        }

        var (discordUrl, discordBody) = OrderNotifyService.TaoNoiDungGui(
            NotifyKenh.Discord,
            "https://discord.com/api/webhooks/1/tok",
            "Đơn mới");
        Assert.Equal("https://discord.com/api/webhooks/1/tok", discordUrl);
        using (var doc = JsonDocument.Parse(discordBody))
        {
            Assert.Equal("Đơn mới", doc.RootElement.GetProperty("content").GetString());
        }

        var (tgUrl, tgBody) = OrderNotifyService.TaoNoiDungGui(
            NotifyKenh.Telegram,
            "https://api.telegram.org/bot123:ABC/sendMessage?chat_id=-10099&parse_mode=HTML",
            "Test TG");
        Assert.Equal("https://api.telegram.org/bot123:ABC/sendMessage", tgUrl);
        using (var doc = JsonDocument.Parse(tgBody))
        {
            Assert.Equal("-10099", doc.RootElement.GetProperty("chat_id").GetString());
            Assert.Equal("Test TG", doc.RootElement.GetProperty("text").GetString());
        }
    }

    [Fact]
    public void ChiaTinTheoGioiHan_SplitsSingleMultiAndLongLines()
    {
        var single = OrderNotifyService.ChiaTinTheoGioiHan(NotifyKenh.Discord, "dòng ngắn");
        Assert.Single(single);
        Assert.Equal("dòng ngắn", single[0]);

        var lines = Enumerable.Range(1, 25).Select(i => $"Dòng {i:00}: " + new string('a', 100));
        var multiText = string.Join("\n", lines);
        var multiParts = OrderNotifyService.ChiaTinTheoGioiHan(NotifyKenh.Discord, multiText);
        Assert.True(multiParts.Count >= 2);
        Assert.False(multiParts[0].StartsWith("(tiếp) ", StringComparison.Ordinal));
        Assert.All(multiParts, p => Assert.True(p.Length <= 1900));
        for (var i = 1; i < multiParts.Count; i++)
        {
            Assert.StartsWith("(tiếp) ", multiParts[i], StringComparison.Ordinal);
        }

        var longLine = new string('x', 4200);
        var longParts = OrderNotifyService.ChiaTinTheoGioiHan(NotifyKenh.Discord, longLine);
        Assert.Equal(3, longParts.Count);
        Assert.All(longParts, p => Assert.True(p.Length <= 1900));
        Assert.StartsWith("(tiếp) ", longParts[1], StringComparison.Ordinal);
        Assert.StartsWith("(tiếp) ", longParts[2], StringComparison.Ordinal);
    }

    [Fact]
    public void TaoTinNhanLoiDiaChi_ContainsAllOperationalDetails()
    {
        var msg = OrderNotifyService.TaoTinNhanLoiDiaChi(
            tenTaiKhoan: "acc.sub1",
            tenShop: "Shop Demo",
            tinh: "Thanh Hóa",
            tenMay: "PC-01",
            luc: new DateTime(2026, 12, 29, 10, 30, 0),
            lyDo: "Không thấy nút Sửa");

        Assert.Contains("chuyển sang shop tiếp theo", msg);
        Assert.Contains("PC-01", msg);
        Assert.Contains("acc.sub1", msg);
        Assert.Contains("Shop Demo", msg);
        Assert.Contains("Thanh Hóa", msg);
        Assert.Contains("Không thấy nút Sửa", msg);
        Assert.Contains("29/12/2026 10:30", msg);
    }

    [Fact]
    public async Task SendAsync_HandlesSuccessAndHttp500WithoutThrowing()
    {
        var calls = 0;
        var stubOk = new StubHandler(req =>
        {
            calls++;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("ok"),
            };
        });
        var okService = new OrderNotifyService(new HttpClient(stubOk));
        var okLogs = new List<string>();
        var ok = await okService.SendAsync(
            "https://hooks.slack.com/services/T/B/OK",
            "hello",
            okLogs.Add,
            CancellationToken.None);
        Assert.True(ok);
        Assert.Equal(1, calls);
        Assert.Empty(okLogs);

        var stubFail = new StubHandler(_ => new HttpResponseMessage(HttpStatusCode.InternalServerError)
        {
            Content = new StringContent("server boom"),
        });
        var failService = new OrderNotifyService(new HttpClient(stubFail));
        var failLogs = new List<string>();
        var failed = await failService.SendAsync(
            "https://hooks.slack.com/services/T/B/FAIL",
            "hello",
            failLogs.Add,
            CancellationToken.None);
        Assert.False(failed);
        Assert.Single(failLogs);
        Assert.Contains("HTTP 500", failLogs[0]);
        Assert.Contains("server boom", failLogs[0]);
    }

    [Fact]
    public async Task NotifyConfig_And_TestWebhook_RpcWorkflow()
    {
        var posted = new List<(string Url, string Body)>();
        var notifyHandler = new StubHandler(req =>
        {
            var body = req.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            posted.Add((req.RequestUri!.ToString(), body));
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("ok") };
        });

        using var hubClient = new HubSyncClient(new HttpClient(new StubHandler(_ => new HttpResponseMessage(HttpStatusCode.OK))));
        var notifyService = new OrderNotifyService(new HttpClient(notifyHandler));
        var ordersManager = new OrdersSidecarManager(_db, hubClient, () => _nowUtc, notifyService: notifyService);
        var dispatcher = new SidecarDispatcher(_db, hubClient, ordersManager: ordersManager);

        // Initial defaults
        var initial = await CallResultAsync(dispatcher, 1, "orders.getNotifyConfig");
        Assert.Equal("", initial.GetProperty("webhookLoiApp").GetString());
        Assert.Equal("", initial.GetProperty("webhookDonMoi").GetString());
        Assert.Equal("", initial.GetProperty("webhookDonTra").GetString());
        Assert.Equal(JsonValueKind.Null, initial.GetProperty("updatedAt").ValueKind);

        // Save valid Slack + Discord
        const string slackUrl = "https://hooks.slack.com/services/T1/B1/LOI";
        const string discordUrl = "https://discord.com/api/webhooks/123/moi";
        var saved = await CallResultAsync(dispatcher, 2, "orders.saveNotifyConfig", new
        {
            webhookLoiApp = slackUrl,
            webhookDonMoi = discordUrl,
        });
        Assert.True(saved.GetProperty("saved").GetBoolean());
        Assert.Equal(slackUrl, saved.GetProperty("config").GetProperty("webhookLoiApp").GetString());
        Assert.Equal(discordUrl, saved.GetProperty("config").GetProperty("webhookDonMoi").GetString());
        Assert.Equal("", saved.GetProperty("config").GetProperty("webhookDonTra").GetString());
        Assert.Equal(JsonValueKind.String, saved.GetProperty("config").GetProperty("updatedAt").ValueKind);

        // Partial preserve + clear one with ""
        const string tgUrl = "https://api.telegram.org/bot111:AAA/sendMessage?chat_id=42";
        var updated = await CallResultAsync(dispatcher, 3, "orders.saveNotifyConfig", new
        {
            webhookDonMoi = "",
            webhookDonTra = tgUrl,
        });
        Assert.Equal(slackUrl, updated.GetProperty("config").GetProperty("webhookLoiApp").GetString());
        Assert.Equal("", updated.GetProperty("config").GetProperty("webhookDonMoi").GetString());
        Assert.Equal(tgUrl, updated.GetProperty("config").GetProperty("webhookDonTra").GetString());

        // Invalid URL rejected with -32602
        var invalidSave = await dispatcher.DispatchRawAsync(BuildRequestJson(4, "orders.saveNotifyConfig", new
        {
            webhookLoiApp = "https://api.telegram.org/bot111:AAA/getUpdates",
        }));
        Assert.NotNull(invalidSave.Error);
        Assert.Equal(JsonRpcErrorCodes.InvalidParams, invalidSave.Error!.Code);

        // Test webhook success
        var tested = await CallResultAsync(dispatcher, 5, "orders.testNotifyWebhook", new
        {
            webhookUrl = slackUrl,
            channelLabel = "Lỗi app",
        });
        Assert.True(tested.GetProperty("ok").GetBoolean());
        Assert.Equal("Slack", tested.GetProperty("channel").GetString());
        Assert.Single(posted);
        Assert.Equal(slackUrl, posted[0].Url);
        Assert.Contains("Lỗi app", posted[0].Body);

        // Test webhook rejects empty / invalid URL with -32602
        var emptyTest = await dispatcher.DispatchRawAsync(BuildRequestJson(6, "orders.testNotifyWebhook", new
        {
            webhookUrl = "   ",
        }));
        Assert.NotNull(emptyTest.Error);
        Assert.Equal(JsonRpcErrorCodes.InvalidParams, emptyTest.Error!.Code);

        var invalidTest = await dispatcher.DispatchRawAsync(BuildRequestJson(7, "orders.testNotifyWebhook", new
        {
            webhookUrl = "https://bad.example/hook",
        }));
        Assert.NotNull(invalidTest.Error);
        Assert.Equal(JsonRpcErrorCodes.InvalidParams, invalidTest.Error!.Code);
    }

    [Fact]
    public async Task SaveProfileSettings_ValidatesAllowedPickupProvinces()
    {
        var profile = _db.SaveProfile(new ProfileSaveInput(null, "Province Profile", "orders", "subaccount", "sub-prov", null, null));
        using var hubClient = new HubSyncClient(new HttpClient(new StubHandler(_ => new HttpResponseMessage(HttpStatusCode.OK))));
        var dispatcher = new SidecarDispatcher(_db, hubClient);

        foreach (var allowed in new[] { "Thanh Hóa", "Hà Nội", "TP Hồ Chí Minh" })
        {
            var res = await CallResultAsync(dispatcher, 1, "orders.saveProfileSettings", new
            {
                profileId = profile.Id,
                pickupProvince = allowed,
            });
            Assert.Equal(allowed, res.GetProperty("settings").GetProperty("pickupProvince").GetString());
        }

        // Empty string clears to null
        var clearedEmpty = await CallResultAsync(dispatcher, 2, "orders.saveProfileSettings", new
        {
            profileId = profile.Id,
            pickupProvince = "",
        });
        Assert.Equal(JsonValueKind.Null, clearedEmpty.GetProperty("settings").GetProperty("pickupProvince").ValueKind);

        // Re-set then clear with explicit null
        await CallResultAsync(dispatcher, 3, "orders.saveProfileSettings", new
        {
            profileId = profile.Id,
            pickupProvince = "Thanh Hóa",
        });
        var clearedNull = await CallResultAsync(dispatcher, 4, "orders.saveProfileSettings", new
        {
            profileId = profile.Id,
            pickupProvince = (string?)null,
        });
        Assert.Equal(JsonValueKind.Null, clearedNull.GetProperty("settings").GetProperty("pickupProvince").ValueKind);

        // Invalid province rejected with -32602
        var rejected = await dispatcher.DispatchRawAsync(BuildRequestJson(5, "orders.saveProfileSettings", new
        {
            profileId = profile.Id,
            pickupProvince = "Đà Nẵng",
        }));
        Assert.NotNull(rejected.Error);
        Assert.Equal(JsonRpcErrorCodes.InvalidParams, rejected.Error!.Code);
    }

    [Fact]
    public async Task RecordPickupAlert_NotifySlack_Throttle_DismissReset_And_NoThrottle()
    {
        var profile = _db.SaveProfile(new ProfileSaveInput(null, "Slack Profile", "orders", "subaccount", "sub-slack", null, null));
        const string slackUrl = "https://hooks.slack.com/services/T9/B9/ALERT";
        _db.SaveOrdersNotifyConfig(slackUrl, null, null, hasLoiApp: true, hasDonMoi: false, hasDonTra: false, _nowUtc);

        var slackPosts = new List<string>();
        var notifyHandler = new StubHandler(req =>
        {
            slackPosts.Add(req.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("ok") };
        });

        using var hubClient = new HubSyncClient(new HttpClient(new StubHandler(_ => new HttpResponseMessage(HttpStatusCode.OK))));
        var ordersManager = new OrdersSidecarManager(
            _db,
            hubClient,
            () => _nowUtc,
            notifyService: new OrderNotifyService(new HttpClient(notifyHandler)));
        var dispatcher = new SidecarDispatcher(_db, hubClient, ordersManager: ordersManager);

        // 1. First alert with throttleRepeat: true sends Slack webhook
        var first = await CallResultAsync(dispatcher, 1, "orders.recordPickupAlert", new
        {
            profileId = profile.Id,
            shopLogin = "shop.slack",
            shopName = "Shop Slack Đẹp",
            province = "Thanh Hóa",
            reason = "Không bấm được Lưu",
            notifySlack = true,
            throttleRepeat = true,
        });
        Assert.True(first.GetProperty("slackSent").GetBoolean());
        Assert.False(first.GetProperty("slackThrottled").GetBoolean());
        Assert.Equal(JsonValueKind.Null, first.GetProperty("slackError").ValueKind);
        Assert.Single(slackPosts);
        using (var doc = JsonDocument.Parse(slackPosts[0]))
        {
            var text = doc.RootElement.GetProperty("text").GetString()!;
            Assert.Contains("Thanh Hóa", text);
            Assert.Contains("Không bấm được Lưu", text);
            Assert.Contains("Shop Slack Đẹp", text);
        }

        // 2. Second call within 60 min with throttleRepeat: true is throttled
        _nowUtc = _nowUtc.AddMinutes(30);
        var second = await CallResultAsync(dispatcher, 2, "orders.recordPickupAlert", new
        {
            profileId = profile.Id,
            shopLogin = "shop.slack",
            province = "Thanh Hóa",
            notifySlack = true,
            throttleRepeat = true,
        });
        Assert.False(second.GetProperty("slackSent").GetBoolean());
        Assert.True(second.GetProperty("slackThrottled").GetBoolean());
        Assert.Single(slackPosts);

        // 3. Dismiss clears throttle -> subsequent call sends immediately
        await CallResultAsync(dispatcher, 3, "orders.dismissPickupAlert", new
        {
            profileId = profile.Id,
            shopLogin = "shop.slack",
        });
        var third = await CallResultAsync(dispatcher, 4, "orders.recordPickupAlert", new
        {
            profileId = profile.Id,
            shopLogin = "shop.slack",
            province = "Hà Nội",
            reason = "Lỗi lại",
            notifySlack = true,
            throttleRepeat = true,
        });
        Assert.True(third.GetProperty("slackSent").GetBoolean());
        Assert.False(third.GetProperty("slackThrottled").GetBoolean());
        Assert.Equal(2, slackPosts.Count);

        // 4. With throttleRepeat: false, consecutive calls always send immediately
        var fourth = await CallResultAsync(dispatcher, 5, "orders.recordPickupAlert", new
        {
            profileId = profile.Id,
            shopLogin = "shop.slack",
            province = "Hà Nội",
            reason = "Lần chạy tay",
            notifySlack = true,
            throttleRepeat = false,
        });
        Assert.True(fourth.GetProperty("slackSent").GetBoolean());
        Assert.False(fourth.GetProperty("slackThrottled").GetBoolean());
        Assert.Equal(3, slackPosts.Count);
    }

    [Fact]
    public async Task RecordPickupAlert_FallsBackToHubAppAlertWhenWebhookEmpty()
    {
        var profile = _db.SaveProfile(new ProfileSaveInput(null, "Hub Fallback Profile", "orders", "subaccount", "sub-hub", null, null));
        _db.SaveHubConfig(new HubConfigSaveInput("https://hub.local", "tok", false, "M-01", false));

        var hubRequests = new List<(string Path, string Body)>();
        var hubHandler = new StubHandler(req =>
        {
            var path = req.RequestUri!.AbsolutePath;
            var body = req.Content is null ? string.Empty : req.Content.ReadAsStringAsync().GetAwaiter().GetResult();
            hubRequests.Add((path, body));
            if (path == HubRoutes.OrdersPickupAlertsUpsert)
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"rev": 7}""", Encoding.UTF8, "application/json"),
                };
            }

            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("""{"ok": true}""", Encoding.UTF8, "application/json"),
            };
        });

        using var hubClient = new HubSyncClient(new HttpClient(hubHandler));
        var ordersManager = new OrdersSidecarManager(_db, hubClient, () => _nowUtc);
        var dispatcher = new SidecarDispatcher(_db, hubClient, ordersManager: ordersManager);

        var res = await CallResultAsync(dispatcher, 1, "orders.recordPickupAlert", new
        {
            profileId = profile.Id,
            shopLogin = "shop.hub",
            shopName = "Shop Hub Fallback",
            province = "TP Hồ Chí Minh",
            reason = "Modal không mở",
            notifySlack = true,
            throttleRepeat = true,
        });

        Assert.True(res.GetProperty("hubPushed").GetBoolean());
        Assert.True(res.GetProperty("slackSent").GetBoolean());
        Assert.False(res.GetProperty("slackThrottled").GetBoolean());
        Assert.Equal(JsonValueKind.Null, res.GetProperty("slackError").ValueKind);

        var appAlertReq = Assert.Single(hubRequests, r => r.Path == HubRoutes.OrdersAppAlert);
        using var doc = JsonDocument.Parse(appAlertReq.Body);
        Assert.Equal("khong_dat_duoc_dia_chi", doc.RootElement.GetProperty("kind").GetString());
        Assert.Equal("sub-hub", doc.RootElement.GetProperty("accountLabel").GetString());
        Assert.Equal("Shop Hub Fallback", doc.RootElement.GetProperty("shopName").GetString());
        Assert.Contains("TP Hồ Chí Minh", doc.RootElement.GetProperty("detail").GetString());
        Assert.Contains("Modal không mở", doc.RootElement.GetProperty("detail").GetString());
    }

    private static string BuildRequestJson(int id, string method, object? paramsObj = null)
        => JsonSerializer.Serialize(new
        {
            jsonrpc = "2.0",
            id,
            method,
            @params = paramsObj ?? new { },
        });

    private static async Task<JsonElement> CallResultAsync(
        SidecarDispatcher dispatcher,
        int id,
        string method,
        object? paramsObj = null)
    {
        var resp = await dispatcher.DispatchRawAsync(BuildRequestJson(id, method, paramsObj));
        Assert.Null(resp.Error);
        var json = JsonSerializer.Serialize(resp.Result, SidecarJson.Options);
        using var doc = JsonDocument.Parse(json);
        return doc.RootElement.Clone();
    }

    private sealed class StubHandler(Func<HttpRequestMessage, HttpResponseMessage> handler) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            => Task.FromResult(handler(request));
    }
}
