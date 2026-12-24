using System.Text;

namespace Shopee.Sidecar.Orders;

/// <summary>
/// Single source of truth for PDF shipping slip naming, validation, atomic saving, and disk checks.
/// Ported verbatim from <c>SlipMagic</c>, <c>ShopeeShippingNav.SanitizeFileName</c>,
/// <c>ShopFlowRunner.TrySaveSlip</c>, and <c>XuLyDonShopee.App.Services.SlipFiles</c>.
/// </summary>
public static class SlipFiles
{
    public const long MaxSlipBytes = 5 * 1024 * 1024;

    /// <summary>
    /// True iff the first 5 bytes are the exact PDF magic header <c>%PDF-</c>.
    /// Rejects HTML 200-OK redirects and 4-byte <c>%PDF</c> payloads with a wrong 5th byte.
    /// </summary>
    public static bool LooksPdf(ReadOnlySpan<byte> bytes)
        => bytes.Length >= 5
           && bytes[0] == (byte)'%'
           && bytes[1] == (byte)'P'
           && bytes[2] == (byte)'D'
           && bytes[3] == (byte)'F'
           && bytes[4] == (byte)'-';

    /// <summary>
    /// Keeps letters, digits, <c>-</c>, and <c>_</c>; replaces other characters with <c>_</c> and trims
    /// leading/trailing <c>_</c>. Returns <c>"phieu"</c> for null/blank/symbol-only inputs.
    /// </summary>
    public static string SanitizeFileName(string? orderSn)
    {
        if (string.IsNullOrWhiteSpace(orderSn))
        {
            return "phieu";
        }

        var sb = new StringBuilder(orderSn.Length);
        foreach (var ch in orderSn.Trim())
        {
            sb.Append(char.IsLetterOrDigit(ch) || ch == '-' || ch == '_' ? ch : '_');
        }

        var result = sb.ToString().Trim('_');
        return result.Length == 0 ? "phieu" : result;
    }

    /// <summary>
    /// Canonical shipping slip path: <c>{invoiceDir}/{SanitizeFileName(orderSn)}.pdf</c>.
    /// </summary>
    public static string SlipPath(string invoiceDir, string orderSn)
        => Path.Combine(invoiceDir, SanitizeFileName(orderSn) + ".pdf");

    /// <summary>
    /// Decodes <paramref name="slipBase64"/> (stripping optional <c>data:...;base64,</c> prefix),
    /// enforces size (&lt;= 5 MB) and exact <c>%PDF-</c> magic, and writes atomically via a temp file.
    /// Blank <paramref name="orderSn"/> is rejected BEFORE <see cref="SanitizeFileName"/> so
    /// <c>phieu.pdf</c> is never overwritten.
    /// </summary>
    public static bool TrySaveSlip(
        string? slipBase64,
        string? orderSn,
        string? invoiceDir,
        out string? savedPath,
        out string? error)
    {
        savedPath = null;
        error = null;

        if (string.IsNullOrWhiteSpace(orderSn))
        {
            error = "Order SN is required.";
            return false;
        }

        if (string.IsNullOrWhiteSpace(invoiceDir))
        {
            error = "Invoice directory is not configured.";
            return false;
        }

        if (string.IsNullOrWhiteSpace(slipBase64))
        {
            error = "Slip base64 payload is empty.";
            return false;
        }

        var payload = StripDataUrlPrefix(slipBase64);
        byte[] bytes;
        try
        {
            bytes = Convert.FromBase64String(payload);
        }
        catch (FormatException)
        {
            error = "Invalid base64 slip payload.";
            return false;
        }

        if (bytes.LongLength > MaxSlipBytes)
        {
            error = $"Slip PDF exceeds maximum size of {MaxSlipBytes / (1024 * 1024)} MB.";
            return false;
        }

        if (!LooksPdf(bytes))
        {
            error = "Slip payload is not a valid PDF (%PDF- magic missing).";
            return false;
        }

        string? tempPath = null;
        try
        {
            var dir = invoiceDir.Trim();
            Directory.CreateDirectory(dir);
            var safeName = SanitizeFileName(orderSn);
            var targetPath = Path.Combine(dir, safeName + ".pdf");
            tempPath = Path.Combine(dir, $".{safeName}.{Guid.NewGuid():N}.tmp");

            File.WriteAllBytes(tempPath, bytes);
            File.Move(tempPath, targetPath, overwrite: true);
            tempPath = null;

            savedPath = targetPath;
            return true;
        }
        catch (Exception ex)
        {
            error = ex.Message;
            return false;
        }
        finally
        {
            if (tempPath is not null)
            {
                try
                {
                    if (File.Exists(tempPath))
                    {
                        File.Delete(tempPath);
                    }
                }
                catch
                {
                    // Best-effort temp cleanup.
                }
            }
        }
    }

    /// <summary>
    /// Reads a shipping slip file as base64 when it exists, is &lt;= 5 MB, and starts with <c>%PDF-</c>.
    /// </summary>
    public static bool TryReadSlipBase64(string? path, Action<string>? log, out string? base64)
    {
        base64 = null;
        try
        {
            if (string.IsNullOrWhiteSpace(path) || !File.Exists(path))
            {
                return false;
            }

            var info = new FileInfo(path);
            if (info.Length > MaxSlipBytes)
            {
                log?.Invoke($"GSheet: file phiếu quá lớn (>{MaxSlipBytes / (1024 * 1024)}MB), bỏ qua: {Path.GetFileName(path)}");
                return false;
            }

            var bytes = File.ReadAllBytes(path);
            if (!LooksPdf(bytes))
            {
                return false;
            }

            base64 = Convert.ToBase64String(bytes);
            return true;
        }
        catch
        {
            return false;
        }
    }

    /// <summary>
    /// Reads at most 5 bytes from <paramref name="path"/> to verify the file exists and starts with <c>%PDF-</c>.
    /// Any I/O error returns <c>false</c>.
    /// </summary>
    public static bool SlipFileIsValidPdf(string? path)
    {
        try
        {
            if (string.IsNullOrWhiteSpace(path) || !File.Exists(path))
            {
                return false;
            }

            using var fs = File.OpenRead(path);
            Span<byte> head = stackalloc byte[5];
            var n = fs.Read(head);
            return LooksPdf(head[..Math.Max(0, n)]);
        }
        catch
        {
            return false;
        }
    }

    private static string StripDataUrlPrefix(string raw)
    {
        var trimmed = raw.Trim();
        if (trimmed.StartsWith("data:", StringComparison.OrdinalIgnoreCase))
        {
            var markerIdx = trimmed.IndexOf(";base64,", StringComparison.OrdinalIgnoreCase);
            if (markerIdx >= 0)
            {
                return trimmed[(markerIdx + ";base64,".Length)..].Trim();
            }
        }

        return trimmed;
    }
}
