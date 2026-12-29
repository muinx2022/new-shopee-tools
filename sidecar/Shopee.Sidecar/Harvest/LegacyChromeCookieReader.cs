using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Data.Sqlite;

namespace Shopee.Sidecar.Harvest;

/// <summary>
/// Strictly read-only reader for legacy Chrome profile Cookies databases under
/// <c>%AppData%\ShopeeBackend</c>. Handles Windows DPAPI + AES-256-GCM (<c>v10</c>/<c>v11</c>)
/// decryption including the Chromium v24 32-byte SHA-256(<c>host_key</c>) plaintext prefix.
/// </summary>
public static class LegacyChromeCookieReader
{
    private const long WebKitEpochOffsetSeconds = 11_644_473_600L;
    private static readonly byte[] DpapiPrefix = "DPAPI"u8.ToArray();

    public static string DefaultLegacyBaseDir =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "ShopeeBackend");

    public static List<HarvestLegacyCookieDto> ReadShopeeCookiesForLegacyId(
        string legacyId,
        string? legacyBaseDirOverride = null)
    {
        if (string.IsNullOrWhiteSpace(legacyId))
            return [];

        var baseDir = string.IsNullOrWhiteSpace(legacyBaseDirOverride)
            ? DefaultLegacyBaseDir
            : legacyBaseDirOverride;

        var resolved = ResolveNewestProfileCookies(baseDir, legacyId.Trim());
        if (resolved is null)
            return [];

        try
        {
            return ReadShopeeCookiesFromFile(resolved.Value.CookiesPath, resolved.Value.LocalStatePath);
        }
        catch
        {
            return [];
        }
    }

    internal static (string ProfileRoot, string CookiesPath, string LocalStatePath)? ResolveNewestProfileCookies(
        string baseDir,
        string legacyId)
    {
        var profileRoots = new[]
        {
            Path.Combine(baseDir, "Workspace", "persistent-data", "harvest-profiles", legacyId),
            Path.Combine(baseDir, "Workspace", "persistent-data", "profiles", legacyId),
            Path.Combine(baseDir, "Profiles", legacyId),
        };

        (string ProfileRoot, string CookiesPath, string LocalStatePath)? best = null;
        var bestTicks = long.MinValue;

        foreach (var root in profileRoots)
        {
            var candidates = new[]
            {
                Path.Combine(root, "Default", "Network", "Cookies"),
                Path.Combine(root, "Default", "Cookies"),
            };

            foreach (var cookiesPath in candidates)
            {
                if (!File.Exists(cookiesPath)) continue;
                var mtime = File.GetLastWriteTimeUtc(cookiesPath).Ticks;
                if (mtime > bestTicks)
                {
                    bestTicks = mtime;
                    best = (root, cookiesPath, Path.Combine(root, "Local State"));
                }
            }
        }

        return best;
    }

    internal static List<HarvestLegacyCookieDto> ReadShopeeCookiesFromFile(
        string cookiesPath,
        string localStatePath)
    {
        byte[]? aesKey = null;
        if (File.Exists(localStatePath))
        {
            aesKey = TryLoadChromiumAesKey(localStatePath);
        }

        var connString = new SqliteConnectionStringBuilder
        {
            DataSource = cookiesPath,
            Mode = SqliteOpenMode.ReadOnly,
            DefaultTimeout = 5,
            Pooling = false,
        }.ToString();

        using var conn = new SqliteConnection(connString);
        conn.Open();

        var metaVersion = ReadMetaVersion(conn);
        var nowSec = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        var results = new List<HarvestLegacyCookieDto>();

        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT host_key, name, value, encrypted_value, path, expires_utc,
                   is_secure, is_httponly, has_expires, samesite
            FROM cookies
            WHERE host_key LIKE '%shopee%';
            """;

        using var rd = cmd.ExecuteReader();
        while (rd.Read())
        {
            var hostKey = rd.IsDBNull(0) ? string.Empty : rd.GetString(0);
            var name = rd.IsDBNull(1) ? string.Empty : rd.GetString(1);
            if (string.IsNullOrWhiteSpace(hostKey) || string.IsNullOrWhiteSpace(name))
                continue;

            var plainValue = rd.IsDBNull(2) ? string.Empty : rd.GetString(2);
            var encBytes = rd.IsDBNull(3) ? [] : (byte[])rd[3];
            var path = rd.IsDBNull(4) ? "/" : rd.GetString(4);
            if (string.IsNullOrEmpty(path)) path = "/";
            var expiresUtc = rd.IsDBNull(5) ? 0L : rd.GetInt64(5);
            var isSecure = !rd.IsDBNull(6) && rd.GetInt64(6) != 0;
            var isHttpOnly = !rd.IsDBNull(7) && rd.GetInt64(7) != 0;
            var hasExpires = !rd.IsDBNull(8) && rd.GetInt64(8) != 0;
            var sameSiteInt = rd.IsDBNull(9) ? -1 : rd.GetInt32(9);

            long? expirationDate = null;
            if (hasExpires && expiresUtc > 0)
            {
                var unixExp = WebKitMicrosecondsToUnixSeconds(expiresUtc);
                if (unixExp <= nowSec)
                    continue;
                expirationDate = unixExp;
            }

            string? value;
            if (!string.IsNullOrEmpty(plainValue))
            {
                value = plainValue;
            }
            else if (encBytes.Length > 0)
            {
                value = TryDecryptCookieValue(encBytes, aesKey, hostKey, metaVersion);
                if (value is null)
                    continue;
            }
            else
            {
                value = string.Empty;
            }

            results.Add(new HarvestLegacyCookieDto(
                Name: name,
                Value: value,
                Domain: hostKey,
                Path: path,
                Secure: isSecure,
                HttpOnly: isHttpOnly,
                SameSite: MapSameSite(sameSiteInt),
                ExpirationDate: expirationDate));
        }

        return results;
    }

    internal static long WebKitMicrosecondsToUnixSeconds(long expiresUtc) =>
        (expiresUtc / 1_000_000L) - WebKitEpochOffsetSeconds;

    internal static string MapSameSite(int sameSite) => sameSite switch
    {
        0 => "no_restriction",
        1 => "lax",
        2 => "strict",
        _ => "unspecified",
    };

    /// <summary>
    /// Chromium v24 prepends a 32-byte SHA-256 hash of UTF-8 <paramref name="hostKey"/>
    /// to every decrypted cookie value. Verify the prefix matches before stripping.
    /// </summary>
    internal static ReadOnlySpan<byte> StripV24HostHashPrefix(
        ReadOnlySpan<byte> plaintext,
        string hostKey,
        int metaVersion)
    {
        if (metaVersion >= 24 && plaintext.Length >= 32)
        {
            var expectedHash = SHA256.HashData(Encoding.UTF8.GetBytes(hostKey));
            if (plaintext[..32].SequenceEqual(expectedHash))
            {
                return plaintext[32..];
            }
        }
        return plaintext;
    }

    private static int ReadMetaVersion(SqliteConnection conn)
    {
        try
        {
            using var cmd = conn.CreateCommand();
            cmd.CommandText = "SELECT value FROM meta WHERE key = 'version' LIMIT 1;";
            var raw = cmd.ExecuteScalar();
            return raw is null ? 0 : (int.TryParse(raw.ToString(), out var v) ? v : 0);
        }
        catch
        {
            return 0;
        }
    }

    private static string? TryDecryptCookieValue(
        byte[] encryptedValue,
        byte[]? aesKey,
        string hostKey,
        int metaVersion)
    {
        if (encryptedValue.Length >= 3 + 12 + 16
            && (IsPrefix(encryptedValue, "v10"u8) || IsPrefix(encryptedValue, "v11"u8)))
        {
            if (aesKey is not { Length: 32 })
                return null;

            try
            {
                var nonce = encryptedValue.AsSpan(3, 12);
                var cipherLen = encryptedValue.Length - 3 - 12 - 16;
                var ciphertext = encryptedValue.AsSpan(15, cipherLen);
                var tag = encryptedValue.AsSpan(encryptedValue.Length - 16, 16);
                var plaintext = new byte[cipherLen];

                using var aes = new AesGcm(aesKey, 16);
                aes.Decrypt(nonce, ciphertext, tag, plaintext);

                var payload = StripV24HostHashPrefix(plaintext, hostKey, metaVersion);
                return Encoding.UTF8.GetString(payload);
            }
            catch
            {
                return null;
            }
        }

        // Legacy DPAPI-only fallback (pre-v80)
        if (OperatingSystem.IsWindows())
        {
            var unprotected = TryDpapiUnprotect(encryptedValue);
            if (unprotected is not null)
            {
                var payload = StripV24HostHashPrefix(unprotected, hostKey, metaVersion);
                return Encoding.UTF8.GetString(payload);
            }
        }

        return null;
    }

    private static bool IsPrefix(ReadOnlySpan<byte> data, ReadOnlySpan<byte> prefix) =>
        data.Length >= prefix.Length && data[..prefix.Length].SequenceEqual(prefix);

    private static byte[]? TryLoadChromiumAesKey(string localStatePath)
    {
        if (!OperatingSystem.IsWindows())
            return null;

        try
        {
            using var doc = JsonDocument.Parse(File.ReadAllText(localStatePath));
            if (!doc.RootElement.TryGetProperty("os_crypt", out var osCrypt))
                return null;
            if (!osCrypt.TryGetProperty("encrypted_key", out var encKeyEl) || encKeyEl.ValueKind != JsonValueKind.String)
                return null;

            var b64 = encKeyEl.GetString();
            if (string.IsNullOrWhiteSpace(b64))
                return null;

            var raw = Convert.FromBase64String(b64);
            if (!IsPrefix(raw, DpapiPrefix))
                return null;

            return TryDpapiUnprotect(raw.AsSpan(DpapiPrefix.Length).ToArray());
        }
        catch
        {
            return null;
        }
    }

    private static byte[]? TryDpapiUnprotect(byte[] encryptedData)
    {
        if (!OperatingSystem.IsWindows() || encryptedData.Length == 0)
            return null;

        var inBlob = new DataBlob();
        var outBlob = new DataBlob();
        var handle = GCHandle.Alloc(encryptedData, GCHandleType.Pinned);
        try
        {
            inBlob.cbData = encryptedData.Length;
            inBlob.pbData = handle.AddrOfPinnedObject();

            if (!CryptUnprotectData(ref inBlob, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, 0, ref outBlob))
                return null;

            var result = new byte[outBlob.cbData];
            Marshal.Copy(outBlob.pbData, result, 0, outBlob.cbData);
            return result;
        }
        catch
        {
            return null;
        }
        finally
        {
            if (handle.IsAllocated) handle.Free();
            if (outBlob.pbData != IntPtr.Zero) LocalFree(outBlob.pbData);
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DataBlob
    {
        public int cbData;
        public IntPtr pbData;
    }

    [DllImport("crypt32.dll", SetLastError = true, CharSet = CharSet.Auto)]
    private static extern bool CryptUnprotectData(
        ref DataBlob pDataIn,
        IntPtr ppszDataDescr,
        IntPtr pOptionalEntropy,
        IntPtr pvReserved,
        IntPtr pPromptStruct,
        int dwFlags,
        ref DataBlob pDataOut);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr LocalFree(IntPtr hMem);
}
