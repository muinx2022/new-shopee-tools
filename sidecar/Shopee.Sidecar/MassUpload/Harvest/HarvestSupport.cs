using System.Diagnostics;
using System.IO.Compression;
using System.Text;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using ClosedXML.Excel;
using Shopee.Core.Scrape;

namespace Shopee.Core.Scrape
{
    public sealed record ScrapeLinkItem(int RowNumber, string Link, Dictionary<string, string> Values);

    public sealed record ScrapeLinkResult(
        List<ScrapeLinkItem> Items,
        int TotalDataRows,
        int SkippedMissingProductName,
        int SkippedMissingLink);
}

namespace Shopee.Core.Harvest
{
    public static class HarvestLinks
    {
        private static readonly Regex AnchoredIds = new(@"(?:^|[/\-])i\.(\d+)\.(\d+)", RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly string[] ShortHosts = ["shp.ee", "shope.ee"];

        public static string CleanProductUrl(string? link)
        {
            if (string.IsNullOrWhiteSpace(link)) return "";
            var trimmed = link.Trim();
            if (!Uri.TryCreate(trimmed, UriKind.Absolute, out var uri)) return trimmed;

            var matches = AnchoredIds.Matches(uri.AbsolutePath);
            if (matches.Count == 0) return trimmed;
            var m = matches[^1];
            return $"{uri.Scheme}://{uri.Host}/product/{m.Groups[1].Value}/{m.Groups[2].Value}";
        }

        public static bool IsShopeeHost(string? host)
        {
            var h = (host ?? "").Trim().TrimEnd('.').ToLowerInvariant();
            if (h.Length == 0) return false;
            foreach (var s in ShortHosts)
                if (h == s || h.EndsWith("." + s, StringComparison.Ordinal)) return true;
            return h.StartsWith("shopee.", StringComparison.Ordinal) || h.Contains(".shopee.", StringComparison.Ordinal);
        }
    }

    public static class HarvestItemKey
    {
        private static readonly Regex SeoIds = new(@"(?:^|[/\-])i\.(\d+)\.(\d+)", RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex ProductIds = new(@"/product/(\d+)/(\d+)(?=/|$)", RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex Digits = new(@"^\d+$", RegexOptions.Compiled);

        private const int MaxDepth = 5;

        public static string FromIds(long shopId, long itemId) => $"id:{shopId}.{itemId}";

        public static string? FromLink(string? link)
        {
            if (string.IsNullOrWhiteSpace(link)) return null;
            var t = link.Trim();
            if (TryParse(t) is not { } uri) return "txt:" + t;
            return IdsOf(uri, 0) ?? UrlKey(uri);
        }

        public static string? UrlKeyOf(string? link) =>
            string.IsNullOrWhiteSpace(link) || TryParse(link.Trim()) is not { } uri ? null : UrlKey(uri);

        private static Uri? TryParse(string t)
        {
            var withScheme = t.Contains("://", StringComparison.Ordinal) ? t : "https://" + t.TrimStart('/');
            return Uri.TryCreate(withScheme, UriKind.Absolute, out var uri)
                   && uri.Scheme is "http" or "https" && !string.IsNullOrEmpty(uri.Host) && uri.Host.Contains('.')
                ? uri
                : null;
        }

        private static string UrlKey(Uri uri)
        {
            var key = $"url:{uri.Host.ToLowerInvariant()}{Uri.UnescapeDataString(uri.AbsolutePath).TrimEnd('/')}";
            var kept = KeptQuery(uri.Query.TrimStart('?'));
            return kept.Length == 0 ? key : key + "?" + kept;
        }

        private static string? IdsOf(Uri uri, int depth)
        {
            var path = Uri.UnescapeDataString(uri.AbsolutePath);
            var seo = SeoIds.Matches(path);
            if (seo.Count > 0) return Ids(seo[^1].Groups[1].Value, seo[^1].Groups[2].Value);
            var product = ProductIds.Matches(path);
            if (product.Count > 0) return Ids(product[^1].Groups[1].Value, product[^1].Groups[2].Value);

            var parameters = Params(uri.Query.TrimStart('?'));
            string? shop = null, item = null;
            foreach (var (name, value) in parameters)
            {
                if (name is "shopid" or "shop_id" && Digits.IsMatch(value)) shop ??= value;
                if (name is "itemid" or "item_id" && Digits.IsMatch(value)) item ??= value;
            }
            if (shop is not null && item is not null) return Ids(shop, item);
            if (depth >= MaxDepth) return null;

            foreach (var (_, raw) in parameters)
            {
                var value = raw;
                for (var i = 0; i < MaxDepth && value.Contains('%'); i++)
                {
                    var decoded = Decode(value);
                    if (decoded == value) break;
                    value = decoded;
                }
                if (!LooksLikeUrl(value) || TryParse(value) is not { } nested) continue;
                if (IdsOf(nested, depth + 1) is { } found) return found;
            }
            return null;
        }

        private static bool LooksLikeUrl(string v) =>
            v.StartsWith("http://", StringComparison.OrdinalIgnoreCase) || v.StartsWith("https://", StringComparison.OrdinalIgnoreCase)
            || v.StartsWith("//", StringComparison.Ordinal);

        private static List<(string Name, string Value)> Params(string query)
        {
            var list = new List<(string, string)>();
            foreach (var pair in query.Split('&', StringSplitOptions.RemoveEmptyEntries))
            {
                var eq = pair.IndexOf('=');
                var name = Decode(eq < 0 ? pair : pair[..eq]).Trim().ToLowerInvariant();
                if (name.Length == 0) continue;
                list.Add((name, eq < 0 ? "" : Decode(pair[(eq + 1)..])));
            }
            return list;
        }

        private static string Decode(string s)
        {
            try { return Uri.UnescapeDataString(s.Replace('+', ' ')); }
            catch (UriFormatException) { return s; }
        }

        internal static bool TrackingParam(string name)
        {
            var n = name.ToLowerInvariant();
            return n.StartsWith("utm_", StringComparison.Ordinal) || n.StartsWith("af_", StringComparison.Ordinal)
                || n is "sp_atk" or "xptdk" or "smtt" or "gclid" or "fbclid" or "gbraid" or "wbraid" or "uls_trackid"
                    or "mmp_pid" or "publish_id" or "share_channel_code" or "is_from_login" or "deep_and_deferred";
        }

        private static string KeptQuery(string query) =>
            string.Join("&", Params(query).Where(p => !TrackingParam(p.Name))
                .OrderBy(p => p.Name, StringComparer.Ordinal).ThenBy(p => p.Value, StringComparer.Ordinal)
                .Select(p => p.Name + "=" + p.Value));

        private static string? Ids(string shop, string item) =>
            long.TryParse(shop, out var s) && long.TryParse(item, out var i) ? FromIds(s, i) : null;

        public static IReadOnlyList<string> ForSaved(string? sourceLink, long itemId, long? shopeeShopId)
        {
            var keys = new List<string>(3);
            var linkKey = FromLink(sourceLink);
            if (linkKey is not null)
            {
                if (!linkKey.StartsWith("id:", StringComparison.Ordinal) || IdKeyMatches(linkKey, itemId, shopeeShopId))
                    keys.Add(linkKey);
                else if (UrlKeyOf(sourceLink) is { } urlKey)
                    keys.Add(urlKey);
            }
            if (shopeeShopId is > 0 && itemId > 0)
            {
                var fromJson = FromIds(shopeeShopId.Value, itemId);
                if (!keys.Contains(fromJson, StringComparer.Ordinal))
                    keys.Add(fromJson);
            }
            return keys;
        }

        private static bool IdKeyMatches(string idKey, long itemId, long? shopeeShopId)
        {
            var dot = idKey.LastIndexOf('.');
            if (dot < 0 || !long.TryParse(idKey[(dot + 1)..], out var item) || item != itemId) return false;
            return shopeeShopId is not > 0 || (long.TryParse(idKey[3..dot], out var shop) && shop == shopeeShopId);
        }
    }

    public static class HarvestSource
    {
        public const string AccountId = "harvest";

        public static string SheetKey(string filePath, string sheet) => $"{NormalizePath(filePath)}|{(sheet ?? "").Trim()}";

        public static string NormalizePath(string filePath)
        {
            var p = (filePath ?? "").Trim();
            if (p.Length == 0) return "";
            try { p = Path.GetFullPath(p); } catch { }
            return p.Replace('/', '\\').ToLowerInvariant();
        }

        public static long? ItemIdOfKey(string? key)
        {
            if (key is null || !key.StartsWith("id:", StringComparison.Ordinal)) return null;
            var dot = key.LastIndexOf('.');
            return dot > 3 && long.TryParse(key.AsSpan(dot + 1), out var id) && id > 0 ? id : null;
        }
    }

    public static class HarvestRowRange
    {
        public static int ClampFrom(int fromRow, int firstDataRow) => Math.Max(fromRow, Math.Max(1, firstDataRow));

        public static int ClampTo(int toRow) => Math.Max(0, toRow);

        public static bool IsValid(int fromRow, int toRow) => toRow == 0 || toRow >= fromRow;

        public static string Describe(int fromRow, int toRow) => toRow == 0 ? $"từ dòng {fromRow} tới hết" : $"dòng {fromRow}–{toRow}";

        public static HarvestWorkbookRange Restrict(HarvestWorkbookRange range, int fromRow, int toRow)
        {
            var lo = ClampFrom(fromRow, range.FirstDataRow);
            var hi = ClampTo(toRow) == 0 ? int.MaxValue : toRow;
            var excel = ExcelRowMap(range);

            var start = range.DenseEnd + 1;
            for (var d = range.DenseStart; d <= range.DenseEnd; d++)
                if (excel(d) >= lo) { start = d; break; }
            var end = start - 1;
            for (var d = range.DenseEnd; d >= start; d--)
                if (excel(d) <= hi) { end = d; break; }

            ScrapeLinkResult? links = null;
            if (range.Links is { } all)
            {
                var items = all.Items.Where(i => i.RowNumber >= start && i.RowNumber <= end).ToList();
                var rowsInRange = Math.Max(0, end - start + 1);
                links = new ScrapeLinkResult(items, rowsInRange, 0, rowsInRange - items.Count);
            }
            return range with { DenseStart = start, DenseEnd = end, Links = links };
        }

        public static Func<int, int> ExcelRowMap(HarvestWorkbookRange range)
        {
            var rows = range.ExcelRows;
            var first = range.FirstDataRow;
            return dense =>
            {
                if (rows is null || rows.Count == 0 || dense < 1) return dense + first - 1;
                return dense <= rows.Count ? rows[dense - 1] : rows[^1] + (dense - rows.Count);
            };
        }
    }

    public sealed class HarvestWorkbookLockedException(string path) : IOException(MessageFor(path))
    {
        public const string Prefix = "Workbook đang bận: ";

        public string WorkbookPath { get; } = path;

        public static string MessageFor(string path) =>
            $"{Prefix}app Update đang ghi file workbook ({Path.GetFileName(path)}) — chờ app Update lưu xong rồi chạy lại.";

        public static bool Is(string? message) =>
            message is not null && message.StartsWith(Prefix, StringComparison.Ordinal);
    }

    public sealed record HarvestWorkbookRange(
        int DenseStart,
        int DenseEnd,
        ScrapeLinkResult? Links,
        HarvestSheetInfo? Info = null,
        int FirstDataRow = 1,
        IReadOnlyList<int>? ExcelRows = null);

    public sealed record HarvestSheetInfo(
        int LinkColumn,
        string LinkColumnName,
        int DataRows,
        int LinkRows,
        int ProductRows,
        int NotLinkRows)
    {
        public string? Warning(string sheet)
        {
            var parts = new List<string>();
            if (DataRows > 0 && ProductRows * 2 < DataRows)
                parts.Add($"chỉ {ProductRows}/{DataRows} dòng có link SP ở cột {LinkColumnName}");
            if (NotLinkRows > 0)
                parts.Add($"{NotLinkRows} dòng ở cột {LinkColumnName} không phải link — bỏ qua");
            return parts.Count == 0 ? null : $"sheet {sheet}: {string.Join("; ", parts)}";
        }
    }

    public static class HarvestWorkbookReader
    {
        public static TimeSpan LastHandleHeld { get; private set; }
        public static TimeSpan LockWait { get; set; } = TimeSpan.FromMinutes(2);
        public static TimeSpan LockPoll { get; set; } = TimeSpan.FromMilliseconds(500);

        private static readonly XNamespace SheetNs = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";

        public const int LinkColumnScanRows = 200;

        internal sealed record SheetLayout(int LinkColumn, int FirstDataRow, List<IXLRow> Rows, string[] Headers, int LastColumn);

        public static string ResolveWorkbookPath(string? workbookPath)
        {
            if (string.IsNullOrWhiteSpace(workbookPath)) return string.Empty;
            var candidate = workbookPath.Trim();
            if (candidate.Length >= 2 &&
                ((candidate[0] == '"' && candidate[^1] == '"') ||
                 (candidate[0] == '\'' && candidate[^1] == '\'')))
            {
                candidate = candidate[1..^1].Trim();
            }
            if (string.IsNullOrEmpty(candidate)) return string.Empty;
            if (File.Exists(candidate)) return candidate;

            var nfc = candidate.Normalize(NormalizationForm.FormC);
            if (File.Exists(nfc)) return nfc;

            var nfd = candidate.Normalize(NormalizationForm.FormD);
            if (File.Exists(nfd)) return nfd;

            var dir = Path.GetDirectoryName(candidate);
            var name = Path.GetFileName(candidate);
            if (!string.IsNullOrEmpty(dir) && !string.IsNullOrEmpty(name) && Directory.Exists(dir))
            {
                var targetNorm = name.Normalize(NormalizationForm.FormC);
                foreach (var entry in Directory.EnumerateFiles(dir))
                {
                    if (string.Equals(
                        Path.GetFileName(entry).Normalize(NormalizationForm.FormC),
                        targetNorm,
                        StringComparison.OrdinalIgnoreCase))
                    {
                        return entry;
                    }
                }
            }

            return candidate;
        }

        public static bool IsUpdateLocked(string workbookPath)
        {
            var resolved = ResolveWorkbookPath(workbookPath);
            if (resolved.Length == 0) return false;
            var lockPath = Path.GetFullPath(resolved) + ".lock";
            if (!File.Exists(lockPath)) return false;
            try
            {
                using var probe = new FileStream(lockPath, FileMode.Open, FileAccess.Read, FileShare.None);
                return false;
            }
            catch (FileNotFoundException) { return false; }
            catch (IOException) { return true; }
            catch (UnauthorizedAccessException) { return true; }
        }

        public static byte[] ReadAllShared(string workbookPath)
        {
            var resolved = ResolveWorkbookPath(workbookPath);
            if (IsUpdateLocked(resolved)) throw new HarvestWorkbookLockedException(resolved);
            var sw = Stopwatch.StartNew();
            using var fs = new FileStream(resolved, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            var bytes = new byte[fs.Length];
            fs.ReadExactly(bytes);
            LastHandleHeld = sw.Elapsed;
            return bytes;
        }

        public static IReadOnlyList<string> ListSheetNames(string workbookPath)
        {
            var bytes = ReadAllShared(workbookPath);
            var names = new List<string>();
            try
            {
                using var zip = new ZipArchive(new MemoryStream(bytes, writable: false), ZipArchiveMode.Read);
                if (zip.GetEntry("xl/workbook.xml") is { } entry)
                {
                    using var s = entry.Open();
                    foreach (var sheet in XDocument.Load(s).Descendants(SheetNs + "sheet"))
                        if (sheet.Attribute("name")?.Value is { } name && !string.IsNullOrWhiteSpace(name)) names.Add(name);
                }
            }
            catch (InvalidDataException) { names.Clear(); }
            catch (System.Xml.XmlException) { names.Clear(); }
            if (names.Count > 0) return names;
            using var wb = new XLWorkbook(new MemoryStream(bytes, writable: false));
            return wb.Worksheets.Select(ws => ws.Name).ToList();
        }

        public static async Task<byte[]> ReadAllSharedAsync(string workbookPath, CancellationToken cancellationToken)
        {
            var waited = Stopwatch.StartNew();
            while (true)
            {
                cancellationToken.ThrowIfCancellationRequested();
                try { return ReadAllShared(workbookPath); }
                catch (HarvestWorkbookLockedException) when (waited.Elapsed < LockWait)
                {
                    await Task.Delay(LockPoll, cancellationToken).ConfigureAwait(false);
                }
            }
        }

        private static async Task<T> WithWorkbookAsync<T>(string workbookPath, Func<XLWorkbook, T> parse, CancellationToken cancellationToken)
        {
            var bytes = await ReadAllSharedAsync(workbookPath, cancellationToken).ConfigureAwait(false);
            return await Task.Run(() =>
            {
                using var wb = new XLWorkbook(new MemoryStream(bytes, writable: false));
                return parse(wb);
            }, cancellationToken).ConfigureAwait(false);
        }

        public static Task<int> TotalDataRowsAsync(string workbookPath, string sheet, CancellationToken cancellationToken) =>
            WithWorkbookAsync(workbookPath, wb => TotalDataRows(wb, sheet), cancellationToken);

        public static Task<ScrapeLinkResult> FetchLinksAsync(
            string workbookPath, string sheet, int startRow, int endRow, CancellationToken cancellationToken)
        {
            if (startRow < 1) throw new ArgumentException("startRow phải >= 1.");
            if (endRow < startRow) throw new ArgumentException("endRow phải >= startRow.");
            return WithWorkbookAsync(workbookPath, wb => FetchLinks(wb, sheet, startRow, endRow), cancellationToken);
        }

        public static Task<IReadOnlyList<(string Sheet, HarvestWorkbookRange Range)>> ReadAllSheetsAsync(
            string workbookPath, CancellationToken cancellationToken) =>
            WithWorkbookAsync<IReadOnlyList<(string, HarvestWorkbookRange)>>(
                workbookPath,
                wb => wb.Worksheets.Select(ws => (ws.Name, ReadSheet(wb, ws.Name))).ToList(),
                cancellationToken);

        public static Task<HarvestWorkbookRange> ReadSheetAsync(
            string workbookPath, string sheet, CancellationToken cancellationToken) =>
            WithWorkbookAsync(workbookPath, wb => ReadSheet(wb, sheet), cancellationToken);

        internal static HarvestWorkbookRange ReadSheet(XLWorkbook wb, string sheet)
        {
            var ws = GetSheet(wb, sheet);
            var layout = Layout(ws);
            var total = layout.Rows.Count;
            return new HarvestWorkbookRange(
                1,
                total,
                total >= 1 ? FetchLinks(wb, sheet, 1, total) : null,
                Inspect(layout),
                layout.FirstDataRow,
                layout.Rows.Select(r => r.RowNumber()).ToList());
        }

        private static HarvestSheetInfo Inspect(SheetLayout layout)
        {
            int idRows = 0, linkRows = 0, notLinkRows = 0;
            foreach (var row in layout.Rows)
            {
                var text = row.Cell(layout.LinkColumn).GetString().Trim();
                if (text.Length == 0) continue;
                if (!LooksLikeLink(text)) { notLinkRows++; continue; }
                linkRows++;
                if (IsProductLink(text)) idRows++;
            }
            return new HarvestSheetInfo(layout.LinkColumn, ColumnLetter(layout.LinkColumn), layout.Rows.Count, linkRows, idRows, notLinkRows);
        }

        internal static int TotalDataRows(XLWorkbook wb, string sheet) => Layout(GetSheet(wb, sheet)).Rows.Count;

        internal static ScrapeLinkResult FetchLinks(XLWorkbook wb, string sheet, int startRow, int endRow)
        {
            var layout = Layout(GetSheet(wb, sheet));
            var items = new List<ScrapeLinkItem>();
            var skipLink = 0;
            var end = Math.Min(endRow, layout.Rows.Count);
            for (var p = Math.Max(1, startRow); p <= end; p++)
            {
                var row = layout.Rows[p - 1];
                var raw = row.Cell(layout.LinkColumn).GetString();
                if (!LooksLikeLink(raw)) { skipLink++; continue; }
                var link = NormalizeLink(raw);
                var values = new Dictionary<string, string>();
                for (var c = 1; c <= layout.LastColumn; c++) values[layout.Headers[c]] = row.Cell(c).GetString();
                items.Add(new ScrapeLinkItem(p, link, values));
            }
            return new ScrapeLinkResult(items, layout.Rows.Count, 0, skipLink);
        }

        internal static SheetLayout Layout(IXLWorksheet ws)
        {
            var used = ws.RowsUsed().OrderBy(r => r.RowNumber()).ToList();
            var lastCol = Math.Max(1, ws.LastColumnUsed()?.ColumnNumber() ?? 1);
            var linkCol = PickLinkColumn(used.Take(LinkColumnScanRows).ToList(), lastCol);
            var firstData = LooksLikeLink(ws.Cell(1, linkCol).GetString()) ? 1 : 2;
            var headers = new string[lastCol + 1];
            for (var c = 1; c <= lastCol; c++)
            {
                var h = firstData == 2 ? ws.Cell(1, c).GetString().Trim() : "";
                headers[c] = h.Length == 0 || headers.Take(c).Contains(h) ? ColumnLetter(c) : h;
            }
            return new SheetLayout(linkCol, firstData, used.Where(r => r.RowNumber() >= firstData).ToList(), headers, lastCol);
        }

        private static int PickLinkColumn(List<IXLRow> rows, int lastCol)
        {
            int Best(Func<string, bool> counts)
            {
                int best = 0, bestCount = 0;
                for (var c = 1; c <= lastCol; c++)
                {
                    var n = rows.Count(r => counts(r.Cell(c).GetString()));
                    if (n > bestCount) { best = c; bestCount = n; }
                }
                return best;
            }
            var byId = Best(IsProductLink);
            if (byId > 0) return byId;
            var byShopee = Best(LooksLikeShopeeLink);
            return byShopee > 0 ? byShopee : 1;
        }

        private static bool IsProductLink(string? value) =>
            LooksLikeLink(value) && (HarvestItemKey.FromLink(NormalizeLink(value))?.StartsWith("id:", StringComparison.Ordinal) ?? false);

        public static bool LooksLikeShopeeLink(string? value)
        {
            var t = (value ?? "").Trim();
            if (t.Length == 0 || t.Any(char.IsWhiteSpace)) return false;
            var hasScheme = t.Contains("://", StringComparison.Ordinal);
            var withScheme = hasScheme ? t : "https://" + t;
            if (!Uri.TryCreate(withScheme, UriKind.Absolute, out var uri) || uri.Scheme is not ("http" or "https")) return false;
            if (!HarvestLinks.IsShopeeHost(uri.Host)) return false;
            return hasScheme || t.StartsWith("www.", StringComparison.OrdinalIgnoreCase) || uri.AbsolutePath.Trim('/').Length > 0
                   || uri.Query.Length > 1;
        }

        private static bool LooksLikeLink(string? value)
        {
            var t = (value ?? "").Trim();
            if (t.Length == 0 || t.Any(char.IsWhiteSpace)) return false;
            return LooksLikeShopeeLink(t) || t.StartsWith("http://", StringComparison.OrdinalIgnoreCase)
                   || t.StartsWith("https://", StringComparison.OrdinalIgnoreCase) || t.StartsWith("www.", StringComparison.OrdinalIgnoreCase);
        }

        private static string NormalizeLink(string? value)
        {
            var t = (value ?? "").Trim();
            if (t.Length == 0) return "";
            if (t.StartsWith("http://", StringComparison.OrdinalIgnoreCase) || t.StartsWith("https://", StringComparison.OrdinalIgnoreCase)) return t;
            if (t.StartsWith("www.", StringComparison.OrdinalIgnoreCase) || LooksLikeShopeeLink(t)) return "https://" + t;
            return t;
        }

        private static IXLWorksheet GetSheet(XLWorkbook wb, string sheet) =>
            wb.TryGetWorksheet(sheet, out var ws) ? ws : throw new InvalidOperationException($"Không tìm thấy sheet \"{sheet}\".");

        private static string ColumnLetter(int index)
        {
            var s = "";
            for (var n = index; n > 0; n = (n - 1) / 26) s = (char)('A' + (n - 1) % 26) + s;
            return s;
        }
    }
}
