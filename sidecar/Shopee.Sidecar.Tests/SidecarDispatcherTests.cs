using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Shopee.Sidecar.Data;
using Shopee.Sidecar.Hub;
using Shopee.Sidecar.Rpc;
using Xunit;

namespace Shopee.Sidecar.Tests;

public sealed class SidecarDispatcherTests : IDisposable
{
    private readonly string _tempDir;
    private readonly SidecarDb _db;

    public SidecarDispatcherTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), $"shopee-sidecar-rpc-tests-{Guid.NewGuid():N}");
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

    [Fact]
    public async Task All12RpcMethods_WorkEndToEnd()
    {
        using var handler = new StubHandler(req =>
        {
            Assert.Equal("M-1", req.Headers.TryGetValues("X-Machine-Id", out var vals) ? vals.FirstOrDefault() : null);
            if (req.RequestUri!.AbsolutePath == HubRoutes.Health)
            {
                return JsonResp(HttpStatusCode.OK, """{"ok":true}""");
            }

            if (req.Method == HttpMethod.Get && req.RequestUri.AbsolutePath == HubRoutes.SellerShops)
            {
                return JsonResp(HttpStatusCode.OK, """{"shops":[{"shopId":1001}]}""");
            }

            if (req.Method == HttpMethod.Post && req.RequestUri.AbsolutePath == "/api/seller-shops/1001/sync")
            {
                return JsonResp(HttpStatusCode.OK, """{"syncId":"s","part":0,"upserted":1,"finalized":true,"gone":0}""");
            }

            return JsonResp(HttpStatusCode.NotFound, """{"error":"not-found"}""");
        });

        using var http = new HttpClient(handler);
        using var hubClient = new HubSyncClient(http);
        var dispatcher = new SidecarDispatcher(_db, hubClient);

        // 1. system.ping
        var ping = await CallAsync(dispatcher, 1, "system.ping");
        Assert.True(ping.GetProperty("ok").GetBoolean());
        var pingVersion = ping.GetProperty("version").GetString();
        Assert.Equal(SidecarDispatcher.SidecarVersion, pingVersion);
        Assert.Matches(@"^\d+\.\d+\.\d+$", pingVersion!);
        Assert.Equal(_db.DataDir, ping.GetProperty("dataDir").GetString());
        Assert.Equal(_db.DbPath, ping.GetProperty("dbPath").GetString());

        // 2. profiles.save
        var savedProfile = await CallAsync(dispatcher, 2, "profiles.save", new
        {
            name = "RPC Profile",
            lane = "orders",
            loginType = "subaccount",
            subaccountUser = "sub1",
            proxyUrl = "http://proxy:8888",
            notes = "note",
        });
        var profileId = savedProfile.GetProperty("profile").GetProperty("id").GetInt64();
        Assert.Equal($"persist:profile-{profileId}", savedProfile.GetProperty("profile").GetProperty("partitionKey").GetString());

        // 3. profiles.list
        var listProfiles = await CallAsync(dispatcher, 3, "profiles.list");
        Assert.Single(listProfiles.GetProperty("profiles").EnumerateArray());

        // 4. shops.upsertFromPicker
        var upserted = await CallAsync(dispatcher, 4, "shops.upsertFromPicker", new
        {
            profileId,
            shops = new[] { new { rowKey = "row-a", name = "Alpha Shop", login = "alpha" } },
            complete = true,
        });
        Assert.Equal(1, upserted.GetProperty("total").GetInt32());

        // 5. shops.updateShopInfo
        var updatedInfo = await CallAsync(dispatcher, 5, "shops.updateShopInfo", new
        {
            profileId,
            rowKey = "row-a",
            shopId = 1001,
            shopName = "Alpha Real",
        });
        Assert.True(updatedInfo.GetProperty("updated").GetBoolean());

        // 6. shops.list
        var shops = await CallAsync(dispatcher, 6, "shops.list", new { profileId });
        var firstShop = shops.GetProperty("shops")[0];
        Assert.Equal(1001, firstShop.GetProperty("shopId").GetInt64());
        Assert.Equal("Alpha Real", firstShop.GetProperty("shopName").GetString());

        // 7. hub.saveConfig (before testConnection/sync)
        var saveCfg = await CallAsync(dispatcher, 7, "hub.saveConfig", new
        {
            baseUrl = "https://hub.example",
            apiToken = "secret-abcdef",
            keepExistingToken = false,
            machineCode = "M-1",
            autoPushSync = true,
        });
        Assert.True(saveCfg.GetProperty("saved").GetBoolean());

        // 8. hub.getConfig (never exposes raw secret!)
        var getCfg = await CallAsync(dispatcher, 8, "hub.getConfig");
        Assert.Equal("https://hub.example", getCfg.GetProperty("baseUrl").GetString());
        Assert.True(getCfg.GetProperty("hasToken").GetBoolean());
        Assert.Equal("****cdef", getCfg.GetProperty("tokenMasked").GetString());
        Assert.False(getCfg.TryGetProperty("apiToken", out _));

        // 9. hub.testConnection
        var testConn = await CallAsync(dispatcher, 9, "hub.testConnection");
        Assert.True(testConn.GetProperty("ok").GetBoolean());
        Assert.Equal(1, testConn.GetProperty("shopCount").GetInt32());

        // 10. sync.recordAndOptionallyPush
        var syncRes = await CallAsync(dispatcher, 10, "sync.recordAndOptionallyPush", new
        {
            profileId,
            rowKey = "row-a",
            pushToHub = true,
            snapshot = new
            {
                shopId = 1001,
                shopName = "Alpha Real",
                completeStatuses = new[] { "live" },
                items = new[]
                {
                    new
                    {
                        itemId = 5001,
                        name = "Widget",
                        parentSku = "W-1",
                        status = "live",
                        priceMin = 10000,
                        priceMax = 10000,
                        stock = 7,
                        createdAt = "invalid-timestamp",
                    }
                },
            },
        });
        Assert.True(syncRes.GetProperty("pushed").GetBoolean());
        Assert.Equal(1, syncRes.GetProperty("hubResult").GetProperty("upserted").GetInt32());

        // 11. sync.getLatestSnapshot
        var latest = await CallAsync(dispatcher, 11, "sync.getLatestSnapshot", new { shopId = 1001 });
        Assert.True(latest.GetProperty("found").GetBoolean());
        Assert.Equal(1, latest.GetProperty("summary").GetProperty("liveCount").GetInt32());
        Assert.True(latest.GetProperty("summary").GetProperty("pushedToHub").GetBoolean());
        Assert.Single(latest.GetProperty("sampleItems").EnumerateArray());

        // 12. profiles.delete
        var deleted = await CallAsync(dispatcher, 12, "profiles.delete", new { id = profileId });
        Assert.True(deleted.GetProperty("deleted").GetBoolean());
        var afterDelete = await CallAsync(dispatcher, 13, "profiles.list");
        Assert.Empty(afterDelete.GetProperty("profiles").EnumerateArray());
    }

    [Fact]
    public async Task ErrorCodes_MatchJsonRpc20Spec()
    {
        using var hubClient = new HubSyncClient();
        var dispatcher = new SidecarDispatcher(_db, hubClient);

        var malformedLine = await dispatcher.DispatchLineAsync("{ not valid json");
        using (var doc = JsonDocument.Parse(malformedLine))
        {
            Assert.Equal(-32700, doc.RootElement.GetProperty("error").GetProperty("code").GetInt32());
        }

        var invalidReqLine = await dispatcher.DispatchLineAsync("""{"id":"abc","method":"system.ping"}""");
        using (var doc = JsonDocument.Parse(invalidReqLine))
        {
            Assert.Equal("abc", doc.RootElement.GetProperty("id").GetString());
            Assert.Equal(-32600, doc.RootElement.GetProperty("error").GetProperty("code").GetInt32());
        }

        var unknownMethodLine = await dispatcher.DispatchLineAsync("""{"jsonrpc":"2.0","id":2,"method":"does.notExist"}""");
        using (var doc = JsonDocument.Parse(unknownMethodLine))
        {
            Assert.Equal(2, doc.RootElement.GetProperty("id").GetInt32());
            Assert.Equal(-32601, doc.RootElement.GetProperty("error").GetProperty("code").GetInt32());
        }

        var invalidParamsLine = await dispatcher.DispatchLineAsync("""{"jsonrpc":"2.0","id":3,"method":"profiles.save","params":{"name":"","lane":"bad","loginType":"direct"}}""");
        using (var doc = JsonDocument.Parse(invalidParamsLine))
        {
            Assert.Equal(3, doc.RootElement.GetProperty("id").GetInt32());
            Assert.Equal(-32602, doc.RootElement.GetProperty("error").GetProperty("code").GetInt32());
        }
    }

    [Fact]
    public async Task SyncGetLatestSnapshot_RespectsSampleLimit_AndRejectsNegative()
    {
        using var hubClient = new HubSyncClient();
        var dispatcher = new SidecarDispatcher(_db, hubClient);

        var savedProfile = await CallAsync(dispatcher, 1, "profiles.save", new
        {
            name = "Limit Profile",
            lane = "xem",
            loginType = "subaccount",
        });
        var profileId = savedProfile.GetProperty("profile").GetProperty("id").GetInt64();

        await CallAsync(dispatcher, 2, "sync.recordAndOptionallyPush", new
        {
            profileId,
            rowKey = "2002",
            pushToHub = false,
            snapshot = new
            {
                shopId = 2002,
                shopName = "Limit Shop",
                completeStatuses = new[] { "live" },
                items = new[]
                {
                    new { itemId = 1, name = "Item 1", parentSku = "SKU-1", status = "live", priceMin = 1000, priceMax = 1000, stock = 1 },
                    new { itemId = 2, name = "Item 2", parentSku = "SKU-2", status = "live", priceMin = 2000, priceMax = 2000, stock = 2 },
                    new { itemId = 3, name = "Item 3", parentSku = "SKU-3", status = "live", priceMin = 3000, priceMax = 3000, stock = 3 },
                },
            },
        });

        var limited = await CallAsync(dispatcher, 3, "sync.getLatestSnapshot", new { shopId = 2002, sampleLimit = 2 });
        Assert.True(limited.GetProperty("found").GetBoolean());
        Assert.Equal(2, limited.GetProperty("sampleItems").GetArrayLength());

        var all = await CallAsync(dispatcher, 4, "sync.getLatestSnapshot", new { shopId = 2002, sampleLimit = 0 });
        Assert.True(all.GetProperty("found").GetBoolean());
        Assert.Equal(3, all.GetProperty("sampleItems").GetArrayLength());

        var negativeLine = await dispatcher.DispatchLineAsync("""{"jsonrpc":"2.0","id":5,"method":"sync.getLatestSnapshot","params":{"shopId":2002,"sampleLimit":-1}}""");
        using var negDoc = JsonDocument.Parse(negativeLine);
        Assert.Equal(-32602, negDoc.RootElement.GetProperty("error").GetProperty("code").GetInt32());
    }

    [Fact]
    public async Task SubprocessStdio_NdjsonRoundtrip_AndCleanExitOnEof()
    {
        var sidecarDll = Path.Combine(AppContext.BaseDirectory, "Shopee.Sidecar.dll");
        Assert.True(File.Exists(sidecarDll), $"Expected sidecar assembly at {sidecarDll}");

        var dotnetExe = ResolveDotnetExecutable();
        var childDataDir = Path.Combine(_tempDir, "subprocess-data");

        var startInfo = new ProcessStartInfo
        {
            FileName = dotnetExe,
            Arguments = $"\"{sidecarDll}\" --data-dir \"{childDataDir}\"",
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true,
            StandardInputEncoding = new UTF8Encoding(false),
            StandardOutputEncoding = new UTF8Encoding(false),
            StandardErrorEncoding = new UTF8Encoding(false),
        };

        using var process = Process.Start(startInfo) ?? throw new InvalidOperationException("Failed to start sidecar process.");
        try
        {
            await process.StandardInput.WriteLineAsync("""{"jsonrpc":"2.0","id":101,"method":"system.ping"}""");
            await process.StandardInput.FlushAsync();
            var line1 = await process.StandardOutput.ReadLineAsync();
            Assert.NotNull(line1);
            using (var doc1 = JsonDocument.Parse(line1))
            {
                Assert.Equal(101, doc1.RootElement.GetProperty("id").GetInt32());
                Assert.True(doc1.RootElement.GetProperty("result").GetProperty("ok").GetBoolean());
                Assert.Equal(Path.GetFullPath(childDataDir), doc1.RootElement.GetProperty("result").GetProperty("dataDir").GetString());
            }

            await process.StandardInput.WriteLineAsync("""{"jsonrpc":"2.0","id":102,"method":"profiles.save","params":{"name":"Child Profile","lane":"xem","loginType":"direct"}}""");
            await process.StandardInput.FlushAsync();
            var line2 = await process.StandardOutput.ReadLineAsync();
            Assert.NotNull(line2);
            using (var doc2 = JsonDocument.Parse(line2))
            {
                Assert.Equal(102, doc2.RootElement.GetProperty("id").GetInt32());
                Assert.Equal("Child Profile", doc2.RootElement.GetProperty("result").GetProperty("profile").GetProperty("name").GetString());
            }

            await process.StandardInput.WriteLineAsync("""{"jsonrpc":"2.0","id":103,"method":"profiles.list"}""");
            await process.StandardInput.FlushAsync();
            process.StandardInput.Close();

            var stdout = await process.StandardOutput.ReadToEndAsync();
            var stderr = await process.StandardError.ReadToEndAsync();

            using var waitCts = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            await process.WaitForExitAsync(waitCts.Token);

            Assert.Equal(0, process.ExitCode);
            Assert.Contains("[Shopee.Sidecar]", stderr);

            var lines = stdout.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
            Assert.Single(lines);

            using (var doc3 = JsonDocument.Parse(lines[0]))
            {
                Assert.Equal(103, doc3.RootElement.GetProperty("id").GetInt32());
                Assert.Single(doc3.RootElement.GetProperty("result").GetProperty("profiles").EnumerateArray());
            }
        }
        finally
        {
            if (!process.HasExited)
            {
                process.Kill(entireProcessTree: true);
            }
        }
    }

    [Fact]
    public async Task DispatchLineAsync_PropagatesCancellationTokenForSlowHubCall()
    {
        _db.SaveHubConfig(new HubConfigSaveInput("https://hub.example", "tok", false, "M-CANCEL", false));
        using var handler = new DelayedHandler();
        using var http = new HttpClient(handler);
        using var hubClient = new HubSyncClient(http);
        var dispatcher = new SidecarDispatcher(_db, hubClient);

        using var cts = new CancellationTokenSource();
        var task = dispatcher.DispatchLineAsync("""{"jsonrpc":"2.0","id":77,"method":"hub.testConnection"}""", cts.Token);
        await handler.Started.Task.WaitAsync(TimeSpan.FromSeconds(5));
        cts.Cancel();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => task.WaitAsync(TimeSpan.FromSeconds(5)));
    }

    [Fact]
    public async Task SubprocessStdio_ConcurrentPingDoesNotBlockOnSlowHub_AndExitsCleanlyOnEof()
    {
        var sidecarDll = Path.Combine(AppContext.BaseDirectory, "Shopee.Sidecar.dll");
        var dotnetExe = ResolveDotnetExecutable();
        var childDataDir = Path.Combine(_tempDir, "concurrent-data");

        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        using var acceptCts = new CancellationTokenSource();
        var acceptedClients = new List<TcpClient>();
        var acceptTask = Task.Run(async () =>
        {
            try
            {
                while (!acceptCts.IsCancellationRequested)
                {
                    var client = await listener.AcceptTcpClientAsync(acceptCts.Token);
                    acceptedClients.Add(client);
                }
            }
            catch (OperationCanceledException)
            {
            }
        });

        var startInfo = new ProcessStartInfo
        {
            FileName = dotnetExe,
            Arguments = $"\"{sidecarDll}\" --data-dir \"{childDataDir}\"",
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true,
            StandardInputEncoding = new UTF8Encoding(false),
            StandardOutputEncoding = new UTF8Encoding(false),
            StandardErrorEncoding = new UTF8Encoding(false),
        };

        using var process = Process.Start(startInfo) ?? throw new InvalidOperationException("Failed to start sidecar process.");
        try
        {
            await process.StandardInput.WriteLineAsync(
                $$$"""{"jsonrpc":"2.0","id":1,"method":"hub.saveConfig","params":{"baseUrl":"http://127.0.0.1:{{{port}}}","apiToken":"t","keepExistingToken":false,"machineCode":"M1","autoPushSync":false}}""");
            await process.StandardInput.FlushAsync();
            var saveResp = await process.StandardOutput.ReadLineAsync();
            Assert.NotNull(saveResp);

            // Start slow hub.testConnection (server accepts TCP and never replies), then send system.ping.
            await process.StandardInput.WriteLineAsync("""{"jsonrpc":"2.0","id":2,"method":"hub.testConnection"}""");
            await process.StandardInput.WriteLineAsync("""{"jsonrpc":"2.0","id":3,"method":"system.ping"}""");
            await process.StandardInput.FlushAsync();

            using var readCts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
            var pingLine = await process.StandardOutput.ReadLineAsync(readCts.Token);
            Assert.NotNull(pingLine);
            using (var doc = JsonDocument.Parse(pingLine))
            {
                Assert.Equal(3, doc.RootElement.GetProperty("id").GetInt32());
                Assert.True(doc.RootElement.GetProperty("result").GetProperty("ok").GetBoolean());
            }

            // Closing stdin should cancel the stuck hub.testConnection and exit cleanly with code 0.
            process.StandardInput.Close();
            using var exitCts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            await process.WaitForExitAsync(exitCts.Token);
            Assert.Equal(0, process.ExitCode);
        }
        finally
        {
            acceptCts.Cancel();
            listener.Stop();
            foreach (var c in acceptedClients)
            {
                c.Dispose();
            }

            try
            {
                await acceptTask;
            }
            catch
            {
            }

            if (!process.HasExited)
            {
                process.Kill(entireProcessTree: true);
            }
        }
    }

    [Fact]
    public void SidecarVersion_MatchesAssemblyVersion_AndIsSemVer()
    {
        var expected = typeof(SidecarDispatcher).Assembly.GetName().Version!.ToString(3);
        Assert.Equal(expected, SidecarDispatcher.SidecarVersion);
        Assert.Matches(@"^\d+\.\d+\.\d+$", SidecarDispatcher.SidecarVersion);
    }

    private static string ResolveDotnetExecutable()
    {
        var localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        var sdkDotnet = Path.Combine(localAppData, "Microsoft", "dotnet", OperatingSystem.IsWindows() ? "dotnet.exe" : "dotnet");
        return File.Exists(sdkDotnet) ? sdkDotnet : "dotnet";
    }

    private static async Task<JsonElement> CallAsync(SidecarDispatcher dispatcher, int id, string method, object? @params = null)
    {
        var req = @params is null
            ? JsonSerializer.Serialize(new { jsonrpc = "2.0", id, method }, SidecarJson.Options)
            : JsonSerializer.Serialize(new { jsonrpc = "2.0", id, method, @params }, SidecarJson.Options);

        var line = await dispatcher.DispatchLineAsync(req);
        using var doc = JsonDocument.Parse(line);
        var root = doc.RootElement;
        Assert.Equal("2.0", root.GetProperty("jsonrpc").GetString());
        Assert.Equal(id, root.GetProperty("id").GetInt32());
        Assert.False(root.TryGetProperty("error", out _), $"Unexpected RPC error for {method}: {line}");
        return root.GetProperty("result").Clone();
    }

    private static HttpResponseMessage JsonResp(HttpStatusCode status, string json)
    {
        return new HttpResponseMessage(status)
        {
            Content = new StringContent(json, Encoding.UTF8, "application/json"),
        };
    }

    private sealed class StubHandler(Func<HttpRequestMessage, HttpResponseMessage> responder) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            => Task.FromResult(responder(request));
    }

    private sealed class DelayedHandler : HttpMessageHandler
    {
        public TaskCompletionSource Started { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Started.TrySetResult();
            await Task.Delay(Timeout.InfiniteTimeSpan, cancellationToken);
            return JsonResp(HttpStatusCode.OK, "{}");
        }
    }
}
