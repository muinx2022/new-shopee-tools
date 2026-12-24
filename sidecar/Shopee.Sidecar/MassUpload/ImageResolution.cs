namespace Shopee.Core.MassUpload;

public enum ImageReadiness { Ready, Pending, Failed }

public readonly record struct ImageResolution(ImageReadiness State, string? Url = null, string? Reason = null)
{
    public static ImageResolution Ready(string url) => new(ImageReadiness.Ready, url);
    public static ImageResolution Pending { get; } = new(ImageReadiness.Pending);
    public static ImageResolution Failed(string? reason) => new(ImageReadiness.Failed, null, reason);

    public static ImageResolution FromUrl(string? url) => string.IsNullOrWhiteSpace(url) ? Pending : Ready(url);
}
