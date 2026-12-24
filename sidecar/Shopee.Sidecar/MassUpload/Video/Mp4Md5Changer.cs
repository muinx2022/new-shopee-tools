using System.Buffers.Binary;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;

namespace Shopee.Core.MassUpload.Video;

/// <summary>Top-level MP4 box header metadata.</summary>
public readonly record struct Mp4Box(long Offset, long Size, string Type);

/// <summary>
/// Changes video MD5 per (shop, item, productId) without re-encoding by appending a 40-byte <c>free</c> box
/// containing HMAC-SHA256 with the fixed key <c>"shopee-tools/video-md5/v1"</c>.
/// </summary>
public static class Mp4Md5Changer
{
    public const int TrailerBytes = 40;

    private static readonly byte[] Key = "shopee-tools/video-md5/v1"u8.ToArray();

    public static byte[] Trailer(long shopId, long itemId, string? productId = null)
    {
        var pid = productId?.Trim();
        var payload = string.IsNullOrEmpty(pid)
            ? string.Create(CultureInfo.InvariantCulture, $"{shopId}:{itemId}")
            : string.Create(CultureInfo.InvariantCulture, $"{shopId}:{itemId}:{pid}");
        var tag = HMACSHA256.HashData(Key, Encoding.UTF8.GetBytes(payload));
        var box = new byte[TrailerBytes];
        BinaryPrimitives.WriteUInt32BigEndian(box, TrailerBytes);
        "free"u8.CopyTo(box.AsSpan(4));
        tag.CopyTo(box.AsSpan(8));
        return box;
    }

    public static IReadOnlyList<Mp4Box>? ReadTopBoxes(Stream s)
    {
        var length = s.Length;
        var boxes = new List<Mp4Box>();
        Span<byte> head = stackalloc byte[16];
        long pos = 0;
        while (pos < length)
        {
            var remaining = length - pos;
            if (remaining < 8) return null;
            s.Position = pos;
            s.ReadExactly(head[..8]);
            ulong size = BinaryPrimitives.ReadUInt32BigEndian(head);
            var headerLen = 8;
            if (size == 1)
            {
                if (remaining < 16) return null;
                s.ReadExactly(head.Slice(8, 8));
                size = BinaryPrimitives.ReadUInt64BigEndian(head[8..]);
                headerLen = 16;
            }
            else if (size == 0)
            {
                size = (ulong)remaining;
            }
            if (size < (ulong)headerLen || size > (ulong)remaining) return null;
            boxes.Add(new Mp4Box(pos, (long)size, Encoding.Latin1.GetString(head.Slice(4, 4))));
            pos += (long)size;
        }
        return boxes.Count == 0 ? null : boxes;
    }

    public static byte[]? TryAppend(byte[] mp4, long shopId, long itemId, string? productId = null)
    {
        using (var ms = new MemoryStream(mp4, writable: false))
        {
            if (ReadTopBoxes(ms) is null) return null;
        }

        var result = new byte[mp4.Length + TrailerBytes];
        mp4.CopyTo(result, 0);
        Trailer(shopId, itemId, productId).CopyTo(result, mp4.Length);
        return result;
    }
}
