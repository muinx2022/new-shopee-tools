using System.Net;
using System.Text;
using System.Text.Json;
using Shopee.Sidecar.Data;
using Shopee.Sidecar.Hub;
using Xunit;

namespace Shopee.Sidecar.Tests;

public sealed class HubSyncClientTests
{
    [Fact]
    public async Task PushSnapshot_SinglePart_OmitsNullOptionalFlags_AndSendsTokenHeader()
    {
        var captured = new List<CapturedRequest>();
        using var handler = new StubHttpMessageHandler((req, body) =>
        {
            captured.Add(new CapturedRequest(req.Method, req.RequestUri!.ToString(), ReadToken(req), ReadHeader(req, "X-Machine-Id"), body));
            return JsonResponse(HttpStatusCode.OK, """{"syncId":"x","part":0,"upserted":2,"finalized":true,"gone":1,"counts":{"live":2}}""");
        });

        using var http = new HttpClient(handler);
        using var client = new HubSyncClient(http);

        var snapshot = new SyncSnapshotInput(
            ShopId: 12345,
            ShopName: "Test Shop",
            ShopUserId: 99,
            CompleteStatuses: ["live", "draft"],
            Items:
            [
                new SellerShopProductItem(1, "P1", "SKU1", "live", 1000, 2000, 5, null, null),
                new SellerShopProductItem(2, "P2", "SKU2", "draft", 3000, 3000, 0, null, null),
            ]);

        var result = await client.PushSellerShopSnapshotAsync("https://hub.test///", "tok-123", snapshot);

        Assert.Equal(2, result.Upserted);
        Assert.Equal(1, result.Gone);
        Assert.True(result.Finalized);

        Assert.Single(captured);
        var req = captured[0];
        Assert.Equal(HttpMethod.Post, req.Method);
        Assert.Equal("https://hub.test/api/seller-shops/12345/sync", req.Url);
        Assert.Equal("tok-123", req.ApiToken);

        using var doc = JsonDocument.Parse(req.Body!);
        var root = doc.RootElement;
        Assert.Equal(0, root.GetProperty("part").GetInt32());
        Assert.True(root.GetProperty("final").GetBoolean());
        Assert.Equal("Test Shop", root.GetProperty("shopName").GetString());
        Assert.Equal(99, root.GetProperty("shopUserId").GetInt64());
        Assert.Equal(2, root.GetProperty("items").GetArrayLength());
        Assert.False(root.TryGetProperty("keepDeboostedFlags", out _));
        Assert.False(root.TryGetProperty("observedAgeMs", out _));
    }

    [Fact]
    public async Task PushSnapshot_EmptyItems_SendsSingleFinalPart()
    {
        var captured = new List<CapturedRequest>();
        using var handler = new StubHttpMessageHandler((req, body) =>
        {
            captured.Add(new CapturedRequest(req.Method, req.RequestUri!.ToString(), ReadToken(req), ReadHeader(req, "X-Machine-Id"), body));
            return JsonResponse(HttpStatusCode.OK, """{"syncId":"x","part":0,"upserted":0,"finalized":true,"gone":3}""");
        });

        using var http = new HttpClient(handler);
        using var client = new HubSyncClient(http);

        var result = await client.PushSellerShopSnapshotAsync(
            "https://hub.test",
            "tok-empty",
            new SyncSnapshotInput(ShopId: 55, CompleteStatuses: ["live"], Items: [], KeepDeboostedFlags: true));

        Assert.Equal(0, result.Upserted);
        Assert.Equal(3, result.Gone);
        Assert.True(result.Finalized);

        Assert.Single(captured);
        using var doc = JsonDocument.Parse(captured[0].Body!);
        Assert.Equal(0, doc.RootElement.GetProperty("part").GetInt32());
        Assert.True(doc.RootElement.GetProperty("final").GetBoolean());
        Assert.Equal(0, doc.RootElement.GetProperty("items").GetArrayLength());
        Assert.True(doc.RootElement.GetProperty("keepDeboostedFlags").GetBoolean());
    }

    [Fact]
    public async Task PushSnapshot_MultiPartChunking_SplitsItemsWithSharedSyncId()
    {
        var captured = new List<CapturedRequest>();
        using var handler = new StubHttpMessageHandler((req, body) =>
        {
            captured.Add(new CapturedRequest(req.Method, req.RequestUri!.ToString(), ReadToken(req), ReadHeader(req, "X-Machine-Id"), body));
            using var doc = JsonDocument.Parse(body!);
            var part = doc.RootElement.GetProperty("part").GetInt32();
            var isFinal = doc.RootElement.GetProperty("final").GetBoolean();
            var count = doc.RootElement.GetProperty("items").GetArrayLength();
            var respJson = JsonSerializer.Serialize(new
            {
                syncId = doc.RootElement.GetProperty("syncId").GetString(),
                part,
                upserted = count,
                finalized = isFinal,
                gone = isFinal ? 2 : 0,
            });
            return JsonResponse(HttpStatusCode.OK, respJson);
        });

        using var http = new HttpClient(handler);
        using var client = new HubSyncClient(http, maxItemsPerPart: 2);

        var items = Enumerable.Range(1, 5)
            .Select(i => new SellerShopProductItem(i, $"Item {i}", $"SKU{i}", "live", 100, 100, 1, null, null))
            .ToList();

        var result = await client.PushSellerShopSnapshotAsync(
            "https://hub.test",
            "tok-multi",
            new SyncSnapshotInput(ShopId: 88, CompleteStatuses: ["live"], Items: items, KeepDeboostedFlags: true));

        Assert.Equal(5, result.Upserted);
        Assert.Equal(2, result.Gone);
        Assert.True(result.Finalized);
        Assert.Equal(3, captured.Count);

        var syncIds = new HashSet<string>(StringComparer.Ordinal);
        var expectedCounts = new[] { 2, 2, 1 };
        var expectedFinals = new[] { false, false, true };

        for (var i = 0; i < 3; i++)
        {
            Assert.Equal("tok-multi", captured[i].ApiToken);
            using var doc = JsonDocument.Parse(captured[i].Body!);
            var root = doc.RootElement;
            syncIds.Add(root.GetProperty("syncId").GetString()!);
            Assert.Equal(i, root.GetProperty("part").GetInt32());
            Assert.Equal(expectedFinals[i], root.GetProperty("final").GetBoolean());
            Assert.Equal(expectedCounts[i], root.GetProperty("items").GetArrayLength());
            Assert.True(root.GetProperty("keepDeboostedFlags").GetBoolean());
        }

        Assert.Single(syncIds);
    }

    [Fact]
    public async Task TestConnectionAsync_Success_ReturnsShopCount()
    {
        var urls = new List<string>();
        using var handler = new StubHttpMessageHandler((req, _) =>
        {
            urls.Add(req.RequestUri!.ToString());
            Assert.Equal("my-token", ReadToken(req));
            if (req.RequestUri.AbsolutePath == HubRoutes.Health)
            {
                return JsonResponse(HttpStatusCode.OK, """{"ok":true}""");
            }

            return JsonResponse(HttpStatusCode.OK, """{"shops":[{"shopId":1,"name":"S1"},{"shopId":2,"name":"S2"}]}""");
        });

        using var http = new HttpClient(handler);
        using var client = new HubSyncClient(http);

        var result = await client.TestConnectionAsync("https://hub.test/", "my-token", "MACHINE-01");
        Assert.True(result.Ok);
        Assert.Equal(200, result.Status);
        Assert.Equal(2, result.ShopCount);
        Assert.Equal(["https://hub.test/health", "https://hub.test/api/seller-shops"], urls);
    }

    [Fact]
    public async Task TestConnectionAsync_SendsMachineIdHeader_AndRejectsMissingShopsArray()
    {
        var machineIds = new List<string?>();
        using var handler = new StubHttpMessageHandler((req, _) =>
        {
            machineIds.Add(ReadHeader(req, "X-Machine-Id"));
            if (req.RequestUri!.AbsolutePath == HubRoutes.Health)
            {
                return JsonResponse(HttpStatusCode.OK, """{"ok":true}""");
            }

            return JsonResponse(HttpStatusCode.OK, """{}""");
        });

        using var http = new HttpClient(handler);
        using var client = new HubSyncClient(http);

        var result = await client.TestConnectionAsync("https://hub.test", "tok", "PC-VN-09");
        Assert.False(result.Ok);
        Assert.Equal(200, result.Status);
        Assert.Contains("missing shops array", result.Message);
        Assert.Null(result.ShopCount);
        Assert.Equal(["PC-VN-09", "PC-VN-09"], machineIds);
    }

    [Fact]
    public async Task PushSnapshot_UsesRelaxedJsonEscapingForVietnamese_AndSendsMachineIdHeader()
    {
        CapturedRequest? captured = null;
        using var handler = new StubHttpMessageHandler((req, body) =>
        {
            captured = new CapturedRequest(req.Method, req.RequestUri!.ToString(), ReadToken(req), ReadHeader(req, "X-Machine-Id"), body);
            return JsonResponse(HttpStatusCode.OK, """{"syncId":"x","part":0,"upserted":1,"finalized":true,"gone":0}""");
        });

        using var http = new HttpClient(handler);
        using var client = new HubSyncClient(http);

        using var varDoc = JsonDocument.Parse("""[{"id":1,"name":"Màu sắc","values":[{"id":2,"name":"Đỏ tươi"}]}]""");
        var snapshot = new SyncSnapshotInput(
            ShopId: 777,
            ShopName: "Cửa hàng Thời trang",
            CompleteStatuses: ["live"],
            Items:
            [
                new SellerShopProductItem(10, "Áo thun nữ cao cấp", "ATN-01", "live", 99000, 129000, 20, null, varDoc.RootElement.Clone()),
            ]);

        await client.PushSellerShopSnapshotAsync("https://hub.test", "tok-vn", snapshot, "MAY-A1");

        Assert.NotNull(captured);
        Assert.Equal("MAY-A1", captured.MachineId);
        Assert.NotNull(captured.Body);
        Assert.Contains("Áo thun nữ cao cấp", captured.Body);
        Assert.Contains("Đỏ tươi", captured.Body);
        Assert.Contains("Cửa hàng Thời trang", captured.Body);
        Assert.DoesNotContain("\\u00c1", captured.Body, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("\\u0110", captured.Body, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task PushSnapshot_ThrowsWhenChunkCountExceedsMaxParts()
    {
        using var handler = new StubHttpMessageHandler((_, _) =>
            throw new InvalidOperationException("Should not send HTTP requests when MaxParts is exceeded."));
        using var http = new HttpClient(handler);
        using var client = new HubSyncClient(http, maxItemsPerPart: 1);

        var items = Enumerable.Range(1, SellerShopLimits.MaxParts + 1)
            .Select(i => new SellerShopProductItem(i, $"Item {i}", $"S{i}", "live", 100, 100, 1, null, null))
            .ToList();

        var ex = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            client.PushSellerShopSnapshotAsync("https://hub.test", "tok", new SyncSnapshotInput(1, Items: items)));
        Assert.Contains("50", ex.Message);
    }

    [Fact]
    public async Task TestConnectionAsync_Unauthorized_ReturnsFailure()
    {
        using var handler = new StubHttpMessageHandler((req, _) =>
        {
            if (req.RequestUri!.AbsolutePath == HubRoutes.Health)
            {
                return JsonResponse(HttpStatusCode.OK, """{"ok":true}""");
            }

            return JsonResponse(HttpStatusCode.Unauthorized, """{"error":"invalid-token"}""");
        });

        using var http = new HttpClient(handler);
        using var client = new HubSyncClient(http);

        var result = await client.TestConnectionAsync("https://hub.test", "bad-token");
        Assert.False(result.Ok);
        Assert.Equal(401, result.Status);
        Assert.Contains("401", result.Message);
        Assert.Contains("invalid-token", result.Message);
        Assert.Null(result.ShopCount);
    }

    private static string? ReadToken(HttpRequestMessage req) => ReadHeader(req, "X-Api-Token");

    private static string? ReadHeader(HttpRequestMessage req, string headerName)
    {
        return req.Headers.TryGetValues(headerName, out var vals) ? vals.FirstOrDefault() : null;
    }

    private static HttpResponseMessage JsonResponse(HttpStatusCode status, string json)
    {
        return new HttpResponseMessage(status)
        {
            Content = new StringContent(json, Encoding.UTF8, "application/json"),
        };
    }

    private sealed record CapturedRequest(HttpMethod Method, string Url, string? ApiToken, string? MachineId, string? Body);

    private sealed class StubHttpMessageHandler(Func<HttpRequestMessage, string?, HttpResponseMessage> responder)
        : HttpMessageHandler
    {
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var body = request.Content is null
                ? null
                : await request.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
            return responder(request, body);
        }
    }
}
