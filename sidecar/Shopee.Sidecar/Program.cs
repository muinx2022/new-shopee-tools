using System.Text;
using Shopee.Sidecar.Data;
using Shopee.Sidecar.Harvest;
using Shopee.Sidecar.Hub;
using Shopee.Sidecar.ProductMan;
using Shopee.Sidecar.Rpc;

namespace Shopee.Sidecar;

internal static class Program
{
    private static async Task<int> Main(string[] args)
    {
        var utf8NoBom = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false);
        Console.InputEncoding = utf8NoBom;
        Console.OutputEncoding = utf8NoBom;

        try
        {
            var dataDir = ResolveDataDir(args);
            var db = new SidecarDb(dataDir);
            using var hubClient = new HubSyncClient();
            await using var exportManager = new ProductManExportManager(db, hubClient);
            await using var harvestManager = new HarvestSidecarManager(db, hubClient);
            var dispatcher = new SidecarDispatcher(db, hubClient, exportManager, harvestManager: harvestManager);

            await Console.Error.WriteLineAsync(
                $"[Shopee.Sidecar] Started v{SidecarDispatcher.SidecarVersion} dataDir={db.DataDir}").ConfigureAwait(false);
            await Console.Error.FlushAsync().ConfigureAwait(false);

            using var shutdownCts = new CancellationTokenSource();
            var writeGate = new SemaphoreSlim(1, 1);
            var inFlight = new List<Task>();

            while (true)
            {
                inFlight.RemoveAll(static t => t.IsCompleted);

                var line = await Console.In.ReadLineAsync().ConfigureAwait(false);
                if (line is null)
                {
                    break;
                }

                if (string.IsNullOrWhiteSpace(line))
                {
                    continue;
                }

                var requestLine = line;
                var task = Task.Run(async () =>
                {
                    try
                    {
                        var responseLine = await dispatcher.DispatchLineAsync(requestLine, shutdownCts.Token).ConfigureAwait(false);
                        await writeGate.WaitAsync().ConfigureAwait(false);
                        try
                        {
                            await Console.Out.WriteLineAsync(responseLine).ConfigureAwait(false);
                            await Console.Out.FlushAsync().ConfigureAwait(false);
                        }
                        finally
                        {
                            writeGate.Release();
                        }
                    }
                    catch (OperationCanceledException) when (shutdownCts.IsCancellationRequested)
                    {
                        // Cancelled due to stdin EOF shutdown.
                    }
                    catch (IOException) when (shutdownCts.IsCancellationRequested)
                    {
                        // stdout pipe already closed during shutdown.
                    }
                    catch (Exception ex)
                    {
                        await Console.Error.WriteLineAsync($"[Shopee.Sidecar] Unhandled dispatch error: {ex}").ConfigureAwait(false);
                        await Console.Error.FlushAsync().ConfigureAwait(false);
                    }
                });

                inFlight.Add(task);
            }

            shutdownCts.Cancel();
            inFlight.RemoveAll(static t => t.IsCompleted);
            var allDrained = true;
            if (inFlight.Count > 0)
            {
                try
                {
                    await Task.WhenAll(inFlight).WaitAsync(TimeSpan.FromSeconds(5)).ConfigureAwait(false);
                }
                catch (TimeoutException)
                {
                    allDrained = false;
                    await Console.Error.WriteLineAsync("[Shopee.Sidecar] Shutdown timed out waiting for in-flight RPC tasks.").ConfigureAwait(false);
                    await Console.Error.FlushAsync().ConfigureAwait(false);
                }
                catch (OperationCanceledException)
                {
                    // Expected for tasks cancelled on EOF.
                }
            }

            if (allDrained)
            {
                writeGate.Dispose();
            }

            return 0;
        }
        catch (Exception ex)
        {
            await Console.Error.WriteLineAsync($"[Shopee.Sidecar] Fatal error: {ex}").ConfigureAwait(false);
            await Console.Error.FlushAsync().ConfigureAwait(false);
            return 1;
        }
    }

    internal static string ResolveDataDir(string[] args)
    {
        for (var i = 0; i < args.Length; i++)
        {
            var arg = args[i];
            if (string.Equals(arg, "--data-dir", StringComparison.Ordinal))
            {
                if (i + 1 >= args.Length || string.IsNullOrWhiteSpace(args[i + 1]))
                {
                    throw new ArgumentException("Missing path after --data-dir.");
                }

                return args[i + 1];
            }

            if (arg.StartsWith("--data-dir=", StringComparison.Ordinal))
            {
                var val = arg["--data-dir=".Length..];
                if (string.IsNullOrWhiteSpace(val))
                {
                    throw new ArgumentException("Empty path passed to --data-dir=.");
                }

                return val;
            }
        }

        var envDir = Environment.GetEnvironmentVariable("NEW_SHOPEE_TOOLS_DATA_DIR");
        if (!string.IsNullOrWhiteSpace(envDir))
        {
            return envDir;
        }

        return Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
            "NewShopeeTools");
    }
}
