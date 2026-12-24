using System.Globalization;
using System.IO.Compression;
using System.Net;
using System.Text;
using System.Text.RegularExpressions;
using System.Xml;
using System.Xml.Linq;
using ClosedXML.Excel;
using Shopee.Core.Harvest;
using Shopee.Core.MassUpload.Export;

namespace Shopee.Core.MassUpload.Video;

public enum VideoSkuSourceKind
{
    Disabled,
    Active,
    Failed,
}

public sealed record VideoSkuSourceState(VideoSkuSourceKind Kind, VideoSourceMap? Map, string? Error)
{
    public static readonly VideoSkuSourceState Disabled = new(VideoSkuSourceKind.Disabled, null, null);

    public static VideoSkuSourceState Active(VideoSourceMap map)
    {
        ArgumentNullException.ThrowIfNull(map);
        return new VideoSkuSourceState(VideoSkuSourceKind.Active, map, null);
    }

    public static VideoSkuSourceState Failed(string error) =>
        new(VideoSkuSourceKind.Failed, null, string.IsNullOrWhiteSpace(error) ? VideoReasons.SourceUnreadable : error.Trim());
}

/// <summary>
/// Immutable SKU → source <c>itemId</c> mapping loaded from a single Excel sheet or public Google Sheet.
/// Supports exact SKU match, deterministic synthetic duplicate suffixes (<c>N0001A</c>), and clone suffixes (<c>N0038-ABCDE</c>).
/// </summary>
public sealed class VideoSourceMap
{
    private readonly Dictionary<string, IReadOnlyList<long>> _byBaseSku;
    private readonly Dictionary<string, IReadOnlyList<long>> _bySyntheticSku;

    public VideoSourceMap(
        string sourceLabel,
        string actualSheetName,
        int rowCount,
        int distinctItemIdCount,
        Dictionary<string, IReadOnlyList<long>> byBaseSku,
        Dictionary<string, IReadOnlyList<long>> bySyntheticSku)
    {
        SourceLabel = sourceLabel ?? "";
        ActualSheetName = actualSheetName ?? "";
        RowCount = rowCount;
        DistinctItemIdCount = distinctItemIdCount;
        _byBaseSku = new Dictionary<string, IReadOnlyList<long>>(byBaseSku, StringComparer.Ordinal);
        _bySyntheticSku = new Dictionary<string, IReadOnlyList<long>>(bySyntheticSku, StringComparer.Ordinal);
    }

    public string SourceLabel { get; }
    public string ActualSheetName { get; }
    public int RowCount { get; }
    public int BaseSkuCount => _byBaseSku.Count;
    public int DistinctItemIdCount { get; }

    public string SummaryText =>
        $"Sheet \"{ActualSheetName}\": {BaseSkuCount} mã SKU · {DistinctItemIdCount} ID SP gốc ({RowCount} dòng)";

    public static string SkuKey(string sku) => sku.Trim().ToUpperInvariant();

    public (string GroupKey, IReadOnlyList<long> ItemIds)? Resolve(string? rawSku)
    {
        var key = SkuKey(rawSku ?? "");
        if (key.Length == 0) return null;

        if (_byBaseSku.TryGetValue(key, out var exact))
            return (key, exact);

        if (_bySyntheticSku.TryGetValue(key, out var syn))
            return (key, syn);

        var dash = key.LastIndexOf('-');
        if (dash > 0)
        {
            var suffix = key.AsSpan(dash + 1);
            if (suffix.Length is >= 4 and <= 8 && IsAllAsciiUpperLetters(suffix))
            {
                var baseKey = key[..dash];
                if (_byBaseSku.TryGetValue(baseKey, out var baseItems))
                    return (baseKey, baseItems);
            }
        }

        return null;
    }

    private static bool IsAllAsciiUpperLetters(ReadOnlySpan<char> span)
    {
        foreach (var ch in span)
        {
            if (ch is < 'A' or > 'Z') return false;
        }
        return true;
    }
}

/// <summary>
/// Reads sheet lists and <see cref="VideoSourceMap"/> from local <c>.xlsx</c> files or public Google Sheet URLs.
/// </summary>
public sealed class VideoSourceReader
{
    public const int MaxDownloadBytes = 64 * 1024 * 1024;

    public const string InvalidSourceUrlMessage =
        "Link nguồn không hợp lệ — dán link Google Sheet dạng https://docs.google.com/spreadsheets/d/… hoặc chọn file .xlsx trên máy.";

    public const string GoogleSheetNotFoundMessage =
        "Không tìm thấy Google Sheet (HTTP 404) — kiểm tra lại link.";

    public const string GoogleSheetNotPublicMessage =
        "Google Sheet chưa mở quyền xem công khai (\"Bất kỳ ai có đường liên kết đều có thể xem\") — mở quyền chia sẻ hoặc tải file .xlsx về máy.";

    private static readonly HttpClient SharedHttp = new()
    {
        Timeout = TimeSpan.FromSeconds(45),
    };

    private static readonly XNamespace SheetNs = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";

    private static readonly Regex GoogleSheetPathRegex = new(
        @"/spreadsheets/(?:u/\d+/)?d/([A-Za-z0-9_-]+)",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.Compiled);

    private static readonly HashSet<string> FallbackIdHeaders = new(StringComparer.Ordinal)
    {
        "idsanphamgoc",
        "idspgoc",
        "itemid",
        "itemidgoc",
    };

    private readonly HttpClient _http;

    public VideoSourceReader(HttpMessageHandler? httpHandler = null)
    {
        _http = httpHandler is null
            ? SharedHttp
            : new HttpClient(httpHandler, disposeHandler: false) { Timeout = TimeSpan.FromSeconds(45) };
    }

    public static bool TryExtractGoogleSpreadsheetId(string? source, out string spreadsheetId)
    {
        spreadsheetId = "";
        var trimmed = NormalizeSourceText(source);
        if (trimmed.Length == 0) return false;

        if (trimmed.StartsWith("http://", StringComparison.OrdinalIgnoreCase)
            || trimmed.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
        {
            if (Uri.TryCreate(trimmed, UriKind.Absolute, out var uri)
                && string.Equals(uri.Host, "docs.google.com", StringComparison.OrdinalIgnoreCase)
                && GoogleSheetPathRegex.Match(uri.AbsolutePath) is { Success: true } match)
            {
                spreadsheetId = match.Groups[1].Value;
                return true;
            }
            throw new InvalidOperationException(InvalidSourceUrlMessage);
        }

        return false;
    }

    public async Task<IReadOnlyList<string>> ListSheetsAsync(string sourcePath, CancellationToken ct = default)
    {
        var (bytes, _) = await LoadWorkbookBytesAsync(sourcePath, ct).ConfigureAwait(false);
        return await Task.Run(() => ExtractSheetNames(bytes), ct).ConfigureAwait(false);
    }

    public async Task<VideoSourceMap> ReadSheetAsync(string sourcePath, string? sheetName, CancellationToken ct = default)
    {
        var (bytes, label) = await LoadWorkbookBytesAsync(sourcePath, ct).ConfigureAwait(false);
        return await Task.Run(() =>
        {
            using var wb = OpenWorkbook(bytes);
            return ReadWorksheet(wb, label, sheetName);
        }, ct).ConfigureAwait(false);
    }

    internal async Task<(IReadOnlyList<string> Sheets, VideoSourceMap? Map, string? SheetError)> InspectAsync(
        string sourcePath, string? sheetName, CancellationToken ct = default)
    {
        var (bytes, label) = await LoadWorkbookBytesAsync(sourcePath, ct).ConfigureAwait(false);
        return await Task.Run(() =>
        {
            using var wb = OpenWorkbook(bytes);
            var sheets = wb.Worksheets.Select(w => w.Name).ToList();
            if (sheets.Count == 0)
                throw new InvalidOperationException("Nguồn Excel không có sheet nào.");
            var wanted = NormalizeSheetKey(sheetName);
            if (wanted.Length == 0 && sheets.Count >= 2)
                return ((IReadOnlyList<string>)sheets, (VideoSourceMap?)null, (string?)null);

            try
            {
                var map = ReadWorksheet(wb, label, wanted);
                return (sheets, map, null);
            }
            catch (InvalidOperationException ex)
            {
                return (sheets, null, ex.Message);
            }
        }, ct).ConfigureAwait(false);
    }

    public static string NormalizeSourceText(string? source)
    {
        var t = (source ?? "").Trim();
        if (t.Length >= 2 && t[0] == '"' && t[^1] == '"')
            t = t[1..^1].Trim();
        return t;
    }

    public static string NormalizeSheetKey(string? sheet) =>
        (sheet ?? "").Trim().Normalize(NormalizationForm.FormC);

    public static bool SheetNameEquals(string? a, string? b, StringComparison comparison = StringComparison.OrdinalIgnoreCase) =>
        string.Equals(NormalizeSheetKey(a), NormalizeSheetKey(b), comparison);

    private async Task<(byte[] Bytes, string Label)> LoadWorkbookBytesAsync(string sourcePath, CancellationToken ct)
    {
        var trimmed = NormalizeSourceText(sourcePath);
        if (trimmed.Length == 0)
            throw new InvalidOperationException("Chưa nhập nguồn SKU gắn video.");

        if (TryExtractGoogleSpreadsheetId(trimmed, out var spreadsheetId))
        {
            var bytes = await DownloadGoogleSheetAsync(spreadsheetId, ct).ConfigureAwait(false);
            return (bytes, $"Google Sheet ({spreadsheetId})");
        }

        if (!File.Exists(trimmed))
            throw new InvalidOperationException($"Không tìm thấy file nguồn: {trimmed}");

        var fileBytes = await HarvestWorkbookReader.ReadAllSharedAsync(trimmed, ct).ConfigureAwait(false);
        return (fileBytes, Path.GetFileName(trimmed));
    }

    private async Task<byte[]> DownloadGoogleSheetAsync(string spreadsheetId, CancellationToken ct)
    {
        var exportUri = new Uri($"https://docs.google.com/spreadsheets/d/{spreadsheetId}/export?format=xlsx");
        HttpResponseMessage res;
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Get, exportUri);
            res = await _http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (OperationCanceledException ex)
        {
            throw new InvalidOperationException("Tải Google Sheet quá thời gian chờ — kiểm tra kết nối mạng hoặc tải file .xlsx về máy.", ex);
        }
        catch (HttpRequestException ex)
        {
            throw new InvalidOperationException($"Không tải được Google Sheet: {ex.Message}", ex);
        }

        using (res)
        {
            if (res.StatusCode == HttpStatusCode.NotFound)
                throw new InvalidOperationException(GoogleSheetNotFoundMessage);
            if (res.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden)
                throw new InvalidOperationException(GoogleSheetNotPublicMessage);
            if (!res.IsSuccessStatusCode)
                throw new InvalidOperationException($"Không tải được Google Sheet (HTTP {(int)res.StatusCode}) — kiểm tra lại link hoặc thử lại sau.");

            if (res.Content.Headers.ContentLength is { } contentLen && contentLen > MaxDownloadBytes)
                throw new InvalidOperationException($"File Google Sheet vượt giới hạn {MaxDownloadBytes / (1024 * 1024)} MB.");

            byte[] bytes;
            try
            {
                await using var stream = await res.Content.ReadAsStreamAsync(ct).ConfigureAwait(false);
                using var ms = new MemoryStream();
                var buffer = new byte[32 * 1024];
                int n;
                while ((n = await stream.ReadAsync(buffer, ct).ConfigureAwait(false)) > 0)
                {
                    if (ms.Length + n > MaxDownloadBytes)
                        throw new InvalidOperationException($"File Google Sheet vượt giới hạn {MaxDownloadBytes / (1024 * 1024)} MB.");
                    ms.Write(buffer, 0, n);
                }
                bytes = ms.ToArray();
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch (OperationCanceledException ex)
            {
                throw new InvalidOperationException("Tải Google Sheet quá thời gian chờ — kiểm tra kết nối mạng hoặc tải file .xlsx về máy.", ex);
            }
            catch (InvalidOperationException)
            {
                throw;
            }
            catch (Exception ex) when (ex is IOException or HttpRequestException)
            {
                throw new InvalidOperationException($"Lỗi đọc dữ liệu Google Sheet: {ex.Message}", ex);
            }

            if (!HasZipSignature(bytes))
                throw new InvalidOperationException(GoogleSheetNotPublicMessage);

            return bytes;
        }
    }

    private static bool HasZipSignature(byte[] bytes) =>
        bytes.Length >= 4
        && bytes[0] == 0x50
        && bytes[1] == 0x4B
        && bytes[2] == 0x03
        && bytes[3] == 0x04;

    private static XLWorkbook OpenWorkbook(byte[] bytes)
    {
        try
        {
            return new XLWorkbook(new MemoryStream(bytes, writable: false));
        }
        catch (Exception ex) when (ex is InvalidDataException or XmlException or ArgumentException or FormatException or IOException)
        {
            throw new InvalidOperationException($"Không đọc được dữ liệu Excel từ nguồn: {ex.Message}", ex);
        }
    }

    private static IReadOnlyList<string> ExtractSheetNames(byte[] bytes)
    {
        var names = new List<string>();
        try
        {
            using var zip = new ZipArchive(new MemoryStream(bytes, writable: false), ZipArchiveMode.Read);
            if (zip.GetEntry("xl/workbook.xml") is { } entry)
            {
                using var s = entry.Open();
                foreach (var sheet in XDocument.Load(s).Descendants(SheetNs + "sheet"))
                {
                    if (sheet.Attribute("name")?.Value is { } name && !string.IsNullOrWhiteSpace(name))
                        names.Add(name);
                }
            }
        }
        catch (InvalidDataException) { names.Clear(); }
        catch (XmlException) { names.Clear(); }
        if (names.Count > 0) return names;

        using var wb = OpenWorkbook(bytes);
        return wb.Worksheets.Select(ws => ws.Name).ToList();
    }

    private static VideoSourceMap ReadWorksheet(XLWorkbook wb, string sourceLabel, string? sheetName)
    {
        var names = wb.Worksheets.Select(w => w.Name).ToList();
        if (names.Count == 0)
            throw new InvalidOperationException("Nguồn Excel không có sheet nào.");

        var danhSach = string.Join(", ", names.Select(n => $"\"{n}\""));
        var wanted = NormalizeSheetKey(sheetName);
        IXLWorksheet ws;
        if (wanted.Length == 0)
        {
            if (names.Count > 1)
                throw new InvalidOperationException($"Nguồn có {names.Count} sheet ({danhSach}) — hãy chọn hoặc nhập Tên sheet.");
            ws = wb.Worksheets.First();
        }
        else
        {
            var matched = wb.Worksheets.FirstOrDefault(w => string.Equals(w.Name.Normalize(NormalizationForm.FormC), wanted, StringComparison.Ordinal))
                          ?? wb.Worksheets.FirstOrDefault(w => SheetNameEquals(w.Name, wanted, StringComparison.Ordinal))
                          ?? wb.Worksheets.FirstOrDefault(w => SheetNameEquals(w.Name, wanted, StringComparison.OrdinalIgnoreCase));
            ws = matched ?? throw new InvalidOperationException($"Không tìm thấy sheet \"{wanted}\" — các sheet hiện có: {danhSach}.");
        }

        var actualSheetName = ws.Name;
        var layout = HarvestWorkbookReader.Layout(ws);
        var hasHeader = layout.FirstDataRow > 1;
        var skuKey = ExportSourceReader.FindSkuColumn(layout.Headers, hasHeader);
        var skuCol = skuKey is null ? 0 : Array.IndexOf(layout.Headers, skuKey);
        if (hasHeader && skuCol < 1)
        {
            throw new InvalidOperationException(
                $"Sheet \"{actualSheetName}\" có dòng tiêu đề nhưng không có cột \"SKU\" — các cột: "
                + string.Join(", ", layout.Headers.Skip(1).Select(h => $"\"{h}\"")) + ".");
        }

        var idCol = hasHeader ? FindFallbackIdColumn(ws, layout.LastColumn) : 0;
        var linkCol = layout.LinkColumn;

        var reserved = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (skuCol >= 1)
        {
            foreach (var row in layout.Rows)
            {
                var rawSku = row.Cell(skuCol).GetString().Trim();
                if (rawSku.Length > 0) reserved.Add(rawSku);
            }
        }

        var byBaseMutable = new Dictionary<string, List<long>>(StringComparer.Ordinal);
        var bySynthetic = new Dictionary<string, IReadOnlyList<long>>(StringComparer.Ordinal);
        var assigned = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var distinctItemIds = new HashSet<long>();
        var rowCount = 0;

        if (skuCol >= 1)
        {
            foreach (var row in layout.Rows)
            {
                var r = row.RowNumber();
                var rawSku = ws.Cell(r, skuCol).GetString().Trim();
                if (rawSku.Length == 0) continue;

                var itemId = TryExtractItemId(ws, r, linkCol, idCol);
                if (itemId <= 0) continue;

                rowCount++;
                distinctItemIds.Add(itemId);

                var baseKey = VideoSourceMap.SkuKey(rawSku);
                if (!byBaseMutable.TryGetValue(baseKey, out var baseList))
                    byBaseMutable[baseKey] = baseList = [];
                if (!baseList.Contains(itemId))
                    baseList.Add(itemId);

                if (!assigned.Add(baseKey))
                {
                    var syn = ExportSourceReader.NextUniqueSku(baseKey, reserved, assigned);
                    bySynthetic[VideoSourceMap.SkuKey(syn)] = [itemId];
                }
            }
        }

        if (rowCount == 0)
            throw new InvalidOperationException($"Sheet \"{actualSheetName}\" không có dòng nào có đủ SKU và link / ID sản phẩm gốc hợp lệ.");

        var byBase = new Dictionary<string, IReadOnlyList<long>>(byBaseMutable.Count, StringComparer.Ordinal);
        foreach (var (k, list) in byBaseMutable)
            byBase[k] = list;

        return new VideoSourceMap(sourceLabel, actualSheetName, rowCount, distinctItemIds.Count, byBase, bySynthetic);
    }

    private static long TryExtractItemId(IXLWorksheet ws, int rowNumber, int linkCol, int idCol)
    {
        if (linkCol >= 1)
        {
            var linkText = ws.Cell(rowNumber, linkCol).GetString().Trim();
            if (linkText.Length > 0 && HarvestSource.ItemIdOfKey(HarvestItemKey.FromLink(linkText)) is > 0 and var fromLink)
                return fromLink;
        }

        if (idCol >= 1)
        {
            var cell = ws.Cell(rowNumber, idCol);
            if (cell.Value.IsNumber)
            {
                var num = cell.Value.GetNumber();
                if (double.IsFinite(num) && num >= 1d && num < 9_007_199_254_740_992d)
                {
                    var rounded = Math.Round(num);
                    if (Math.Abs(num - rounded) == 0d && rounded >= 1d)
                        return (long)rounded;
                }
            }
            else
            {
                var text = cell.GetString().Trim();
                if (long.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out var parsed) && parsed > 0)
                    return parsed;
            }
        }

        return 0;
    }

    private static int FindFallbackIdColumn(IXLWorksheet ws, int lastCol)
    {
        for (var c = 1; c <= lastCol; c++)
        {
            var raw = ws.Cell(1, c).GetString().Trim();
            if (raw.Length == 0) continue;
            if (FallbackIdHeaders.Contains(FoldHeader(raw)))
                return c;
        }
        return 0;
    }

    private static string FoldHeader(string text)
    {
        var decomposed = text.Normalize(NormalizationForm.FormD);
        var sb = new StringBuilder(decomposed.Length);
        foreach (var ch in decomposed)
        {
            if (CharUnicodeInfo.GetUnicodeCategory(ch) == UnicodeCategory.NonSpacingMark
                || char.IsWhiteSpace(ch)
                || ch is '_' or '-')
                continue;
            sb.Append(ch is 'đ' or 'Đ' ? 'd' : char.ToLowerInvariant(ch));
        }
        return sb.ToString();
    }
}

/// <summary>
/// Thread-safe provider managing dynamic <c>(SourcePath, SheetName)</c> configuration and a 30-minute cached <see cref="VideoSourceMap"/>.
/// </summary>
public sealed class VideoSourceProvider
{
    public static readonly TimeSpan DefaultCacheTtl = TimeSpan.FromMinutes(30);
    public static readonly TimeSpan DefaultLoadBudget = TimeSpan.FromSeconds(25);

    private readonly VideoSourceReader _reader;
    private readonly Func<DateTimeOffset> _now;
    private readonly TimeSpan _cacheTtl;
    private readonly TimeSpan _loadBudget;
    private readonly Action<string>? _log;
    private readonly object _stateLock = new();
    private readonly SemaphoreSlim _loadGate = new(1, 1);

    private string _sourcePath = "";
    private string _sheetName = "";
    private VideoSourceMap? _cachedMap;
    private string _cachedSourcePath = "";
    private string _cachedSheetName = "";
    private DateTimeOffset _cachedAt;

    public VideoSourceProvider(
        VideoSourceReader? reader = null,
        Func<DateTimeOffset>? now = null,
        TimeSpan? cacheTtl = null,
        TimeSpan? loadBudget = null,
        Action<string>? log = null)
    {
        _reader = reader ?? new VideoSourceReader();
        _now = now ?? (() => DateTimeOffset.UtcNow);
        _cacheTtl = cacheTtl ?? DefaultCacheTtl;
        _loadBudget = loadBudget ?? DefaultLoadBudget;
        _log = log;
    }

    public (string SourcePath, string SheetName) CurrentConfig
    {
        get
        {
            lock (_stateLock)
                return (_sourcePath, _sheetName);
        }
    }

    public void Configure(string? sourcePath, string? sheetName)
    {
        var normPath = VideoSourceReader.NormalizeSourceText(sourcePath);
        var normSheet = VideoSourceReader.NormalizeSheetKey(sheetName);
        lock (_stateLock)
        {
            _sourcePath = normPath;
            _sheetName = normSheet;
            if (_cachedMap is not null && !CacheMatchesLocked(normPath, normSheet))
                ClearCacheLocked();
        }
    }

    public Task<IReadOnlyList<string>> ListSheetsAsync(string sourcePath, CancellationToken ct = default) =>
        _reader.ListSheetsAsync(sourcePath, ct);

    public async Task<VideoSourceMap> ReloadAsync(string? sourcePath, string? sheetName, CancellationToken ct = default)
    {
        var normPath = VideoSourceReader.NormalizeSourceText(sourcePath);
        var normSheet = VideoSourceReader.NormalizeSheetKey(sheetName);
        Configure(normPath, normSheet);
        if (normPath.Length == 0)
            throw new InvalidOperationException("Chưa nhập nguồn SKU gắn video.");

        await _loadGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var map = await _reader.ReadSheetAsync(normPath, normSheet, ct).ConfigureAwait(false);
            lock (_stateLock)
            {
                if (string.Equals(_sourcePath, normPath, StringComparison.Ordinal)
                    && (VideoSourceReader.SheetNameEquals(_sheetName, normSheet)
                        || VideoSourceReader.SheetNameEquals(_sheetName, map.ActualSheetName)))
                {
                    _cachedMap = map;
                    _cachedSourcePath = normPath;
                    _cachedSheetName = normSheet;
                    _cachedAt = _now();
                }
            }
            return map;
        }
        finally
        {
            _loadGate.Release();
        }
    }

    public async Task<(IReadOnlyList<string> Sheets, VideoSourceMap? Map, string? SheetError)> InspectAndReloadAsync(
        string? sourcePath, string? sheetName, CancellationToken ct = default)
    {
        var normPath = VideoSourceReader.NormalizeSourceText(sourcePath);
        var normSheet = VideoSourceReader.NormalizeSheetKey(sheetName);
        Configure(normPath, normSheet);
        if (normPath.Length == 0)
            throw new InvalidOperationException("Chưa nhập nguồn SKU gắn video.");

        await _loadGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var (sheets, map, sheetError) = await _reader.InspectAsync(normPath, normSheet, ct).ConfigureAwait(false);
            lock (_stateLock)
            {
                var stillSamePath = string.Equals(_sourcePath, normPath, StringComparison.Ordinal);
                if (map is not null)
                {
                    if (stillSamePath
                        && (VideoSourceReader.SheetNameEquals(_sheetName, normSheet)
                            || VideoSourceReader.SheetNameEquals(_sheetName, map.ActualSheetName)))
                    {
                        _cachedMap = map;
                        _cachedSourcePath = normPath;
                        _cachedSheetName = VideoSourceReader.NormalizeSheetKey(map.ActualSheetName);
                        _cachedAt = _now();
                    }
                }
                else if (stillSamePath && VideoSourceReader.SheetNameEquals(_sheetName, normSheet))
                {
                    ClearCacheLocked();
                }
            }
            return (sheets, map, sheetError);
        }
        finally
        {
            _loadGate.Release();
        }
    }

    public async Task<VideoSkuSourceState> GetStateAsync(CancellationToken ct = default)
    {
        lock (_stateLock)
        {
            if (_sourcePath.Length == 0)
                return VideoSkuSourceState.Disabled;
            if (TryGetValidCachedLocked(_sourcePath, _sheetName, out var cached))
                return VideoSkuSourceState.Active(cached);
        }

        using var budget = CancellationTokenSource.CreateLinkedTokenSource(ct);
        budget.CancelAfter(_loadBudget);
        try
        {
            await _loadGate.WaitAsync(budget.Token).ConfigureAwait(false);
            try
            {
                string path, sheet;
                lock (_stateLock)
                {
                    path = _sourcePath;
                    sheet = _sheetName;
                    if (path.Length == 0)
                        return VideoSkuSourceState.Disabled;
                    if (TryGetValidCachedLocked(path, sheet, out var cached))
                        return VideoSkuSourceState.Active(cached);
                }

                var map = await _reader.ReadSheetAsync(path, sheet, budget.Token).ConfigureAwait(false);
                lock (_stateLock)
                {
                    if (string.Equals(_sourcePath, path, StringComparison.Ordinal)
                        && (VideoSourceReader.SheetNameEquals(_sheetName, sheet)
                            || VideoSourceReader.SheetNameEquals(_sheetName, map.ActualSheetName)))
                    {
                        _cachedMap = map;
                        _cachedSourcePath = path;
                        _cachedSheetName = sheet;
                        _cachedAt = _now();
                    }
                }
                return VideoSkuSourceState.Active(map);
            }
            finally
            {
                _loadGate.Release();
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (OperationCanceledException)
        {
            var msg = $"Đọc nguồn SKU gắn video quá {_loadBudget.TotalSeconds:0} giây.";
            if (TryGetStaleCached(out var stale))
            {
                _log?.Invoke($"[video] làm tươi nguồn SKU gắn video lỗi ({msg}) — tiếp tục dùng bản nạp trước đó trong bộ nhớ ({stale.SummaryText}).");
                return VideoSkuSourceState.Active(stale);
            }
            _log?.Invoke("[video] " + msg);
            return VideoSkuSourceState.Failed(msg);
        }
        catch (Exception ex)
        {
            if (TryGetStaleCached(out var stale))
            {
                _log?.Invoke($"[video] làm tươi nguồn SKU gắn video lỗi ({ex.Message}) — tiếp tục dùng bản nạp trước đó trong bộ nhớ ({stale.SummaryText}).");
                return VideoSkuSourceState.Active(stale);
            }
            _log?.Invoke($"[video] không đọc được nguồn SKU gắn video: {ex.Message}");
            return VideoSkuSourceState.Failed(ex.Message);
        }
    }

    private bool TryGetStaleCached(out VideoSourceMap stale)
    {
        lock (_stateLock)
        {
            if (_sourcePath.Length > 0 && CacheMatchesLocked(_sourcePath, _sheetName))
            {
                stale = _cachedMap!;
                return true;
            }
        }
        stale = null!;
        return false;
    }

    private bool CacheMatchesLocked(string normPath, string normSheet)
    {
        if (_cachedMap is null || normPath.Length == 0) return false;
        if (!string.Equals(_cachedSourcePath, normPath, StringComparison.Ordinal)) return false;
        if (VideoSourceReader.SheetNameEquals(_cachedSheetName, normSheet)) return true;
        return normSheet.Length > 0 && VideoSourceReader.SheetNameEquals(_cachedMap.ActualSheetName, normSheet);
    }

    private bool TryGetValidCachedLocked(string normPath, string normSheet, out VideoSourceMap map)
    {
        if (CacheMatchesLocked(normPath, normSheet) && _now() - _cachedAt < _cacheTtl)
        {
            map = _cachedMap!;
            return true;
        }
        map = null!;
        return false;
    }

    private void ClearCacheLocked()
    {
        _cachedMap = null;
        _cachedSourcePath = "";
        _cachedSheetName = "";
    }
}
