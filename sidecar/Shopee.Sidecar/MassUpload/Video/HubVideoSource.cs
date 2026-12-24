using Shopee.Core.Harvest;
using Shopee.Sidecar.Data;
using Shopee.Sidecar.Hub;

namespace Shopee.Core.MassUpload.Video;

/// <summary>
/// Hub <c>/files</c> video source abstraction for <see cref="VideoService"/>.
/// </summary>
public interface IHubVideoSource
{
    Task<IReadOnlyList<FileManifestEntry>> ManifestAsync(CancellationToken ct);

    Task<byte[]?> DownloadAsync(string name, int maxBytes, CancellationToken ct);

    Task<bool> DownloadToFileAsync(string name, string destPath, long maxBytes, CancellationToken ct);
}

/// <summary>
/// Live Hub video source backed by <see cref="HubSyncClient"/> and dynamic Hub settings read from <see cref="SidecarDb"/>.
/// </summary>
public sealed class SidecarHubVideoSource(
    SidecarDb db,
    HubSyncClient hubClient,
    TimeSpan? idleTimeout = null,
    TimeSpan? totalTimeout = null,
    TimeSpan? metaIdleTimeout = null,
    TimeSpan? metaTotalTimeout = null) : IHubVideoSource
{
    private readonly SidecarDb _db = db ?? throw new ArgumentNullException(nameof(db));
    private readonly HubSyncClient _hubClient = hubClient ?? throw new ArgumentNullException(nameof(hubClient));

    internal TimeSpan IdleTimeout => idleTimeout ?? HubSyncClient.LimitedDownloadIdleTimeout;
    internal TimeSpan TotalTimeout => totalTimeout ?? HubSyncClient.LimitedDownloadTotalTimeout;
    internal TimeSpan MetaIdleTimeout => metaIdleTimeout ?? HubMediaPort.MetaIdleTimeout;
    internal TimeSpan MetaTotalTimeout => metaTotalTimeout ?? HubMediaPort.MetaTotalTimeout;

    private HubConfigRecord RequireConfig()
    {
        var cfg = _db.GetHubConfigRecord();
        if (string.IsNullOrWhiteSpace(cfg.BaseUrl))
        {
            throw new InvalidOperationException("Chưa nối Hub.");
        }

        return cfg;
    }

    public async Task<IReadOnlyList<FileManifestEntry>> ManifestAsync(CancellationToken ct)
    {
        var cfg = RequireConfig();
        return await _hubClient.GetFileManifestAsync(cfg.BaseUrl, cfg.ApiToken, cfg.MachineCode, ct).ConfigureAwait(false);
    }

    public Task<byte[]?> DownloadAsync(string name, int maxBytes, CancellationToken ct)
    {
        var cfg = RequireConfig();
        return _hubClient.DownloadFileBytesLimitedAsync(
            cfg.BaseUrl,
            cfg.ApiToken,
            name,
            maxBytes,
            MetaIdleTimeout,
            MetaTotalTimeout,
            cfg.MachineCode,
            ct);
    }

    public Task<bool> DownloadToFileAsync(string name, string destPath, long maxBytes, CancellationToken ct)
    {
        var cfg = RequireConfig();
        return _hubClient.DownloadFileToPathLimitedAsync(
            cfg.BaseUrl,
            cfg.ApiToken,
            name,
            destPath,
            maxBytes,
            IdleTimeout,
            TotalTimeout,
            cfg.MachineCode,
            ct);
    }
}
