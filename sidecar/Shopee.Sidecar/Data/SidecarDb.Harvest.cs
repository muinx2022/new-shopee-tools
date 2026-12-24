using System.Globalization;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Shopee.Sidecar.Harvest;
using Shopee.Sidecar.Hub;

namespace Shopee.Sidecar.Data;

internal sealed record HarvestPendingEntry(
    long Id,
    long Version,
    HarvestedProductItem Item,
    int Attempts,
    long NextTryAtMs);

public sealed record HarvestOutboxDbStats(
    int Pending,
    int Failed,
    long PushedTotal,
    long AppliedTotal,
    long LocalImagesSaved,
    long LocalVideosSaved,
    long HubImagesUploaded);

public sealed partial class SidecarDb
{
    public const int HarvestFailedConfirmRuns = 2;

    public const string SettingKeyHarvestWorkbookPath = "harvest.workbookPath";
    public const string SettingKeyHarvestMaxAgeDays = "harvest.maxAgeDays";
    public const string SettingKeyHarvestRowsPerAccount = "harvest.rowsPerAccount";
    public const string SettingKeyHarvestRestMinSeconds = "harvest.restMinSeconds";
    public const string SettingKeyHarvestRestMaxSeconds = "harvest.restMaxSeconds";
    public const string SettingKeyHarvestUncheckedSheetKeysJson = "harvest.uncheckedSheetKeysJson";
    public const string SettingKeyHarvestSheetRangesJson = "harvest.sheetRangesJson";
    public const string SettingKeyHarvestAutoSaveMedia = "harvest.autoSaveMedia";
    public const string SettingKeyHarvestPushSourceImagesToHub = "harvest.pushSourceImagesToHub";
    public const string SettingKeyHarvestLocalImagesDir = "harvest.localImagesDir";
    public const string SettingKeyHarvestLocalVideosDir = "harvest.localVideosDir";

    public const string HarvestCounterPushedTotal = "pushed_total";
    public const string HarvestCounterAppliedTotal = "applied_total";
    public const string HarvestCounterLocalImagesSaved = "local_images_saved";
    public const string HarvestCounterLocalVideosSaved = "local_videos_saved";
    public const string HarvestCounterHubImagesUploaded = "hub_images_uploaded";

    private static void InitHarvestSchema(SqliteConnection conn)
    {
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            CREATE TABLE IF NOT EXISTS harvest_pending (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                account_id TEXT NOT NULL,
                sheet TEXT NOT NULL,
                row_no INTEGER NOT NULL,
                item_id INTEGER NOT NULL,
                raw_hash TEXT NOT NULL,
                harvested_at INTEGER NOT NULL,
                json TEXT NOT NULL,
                item_dto TEXT NOT NULL,
                source TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'pending',
                attempts INTEGER NOT NULL DEFAULT 0,
                last_error TEXT NULL,
                next_try_at INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                version INTEGER NOT NULL DEFAULT 1,
                UNIQUE(account_id, sheet, item_id)
            );

            CREATE INDEX IF NOT EXISTS ix_harvest_pending_due
                ON harvest_pending (status, next_try_at, id);

            CREATE INDEX IF NOT EXISTS ix_harvest_pending_item
                ON harvest_pending (item_id, status);

            CREATE TABLE IF NOT EXISTS harvest_done (
                item_key TEXT PRIMARY KEY,
                saved_at INTEGER NOT NULL,
                item_id INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS ix_harvest_done_item
                ON harvest_done (item_id);

            CREATE TABLE IF NOT EXISTS harvest_failed (
                item_key TEXT PRIMARY KEY,
                hits INTEGER NOT NULL DEFAULT 1,
                last_run_id TEXT NOT NULL DEFAULT '',
                last_error TEXT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS harvest_counters (
                key TEXT PRIMARY KEY,
                value INTEGER NOT NULL DEFAULT 0
            );
            """;
        cmd.ExecuteNonQuery();
    }

    // ── Harvest settings (via app_settings) ───────────────────────────────────

    public HarvestSettingsDto GetHarvestSettings()
    {
        using var conn = OpenConnection();
        var workbookPath = GetAppSettingCore(conn, null, SettingKeyHarvestWorkbookPath) ?? string.Empty;
        var maxAgeRaw = GetAppSettingCore(conn, null, SettingKeyHarvestMaxAgeDays);
        var rowsRaw = GetAppSettingCore(conn, null, SettingKeyHarvestRowsPerAccount);
        var restMinRaw = GetAppSettingCore(conn, null, SettingKeyHarvestRestMinSeconds);
        var restMaxRaw = GetAppSettingCore(conn, null, SettingKeyHarvestRestMaxSeconds);
        var uncheckedRaw = GetAppSettingCore(conn, null, SettingKeyHarvestUncheckedSheetKeysJson);
        var rangesRaw = GetAppSettingCore(conn, null, SettingKeyHarvestSheetRangesJson);
        var autoSaveRaw = GetAppSettingCore(conn, null, SettingKeyHarvestAutoSaveMedia);
        var pushHubRaw = GetAppSettingCore(conn, null, SettingKeyHarvestPushSourceImagesToHub);
        var imagesDir = GetAppSettingCore(conn, null, SettingKeyHarvestLocalImagesDir) ?? string.Empty;
        var videosDir = GetAppSettingCore(conn, null, SettingKeyHarvestLocalVideosDir) ?? string.Empty;

        var maxAge = int.TryParse(maxAgeRaw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var ma)
            ? Shopee.Core.Harvest.HarvestPlanning.ClampMaxAgeDays(ma)
            : Shopee.Core.Harvest.HarvestPlanning.DefaultMaxAgeDays;
        var rowsPerAccount = int.TryParse(rowsRaw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var rp)
            ? Math.Max(1, rp)
            : 30;
        var restMin = int.TryParse(restMinRaw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var rmin)
            ? Math.Max(0, rmin)
            : 12;
        var restMax = int.TryParse(restMaxRaw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var rmax)
            ? Math.Max(restMin, rmax)
            : Math.Max(restMin, 25);

        List<string> uncheckedKeys;
        try
        {
            uncheckedKeys = string.IsNullOrWhiteSpace(uncheckedRaw)
                ? []
                : JsonSerializer.Deserialize<List<string>>(uncheckedRaw, SidecarJson.Options) ?? [];
        }
        catch (JsonException)
        {
            uncheckedKeys = [];
        }

        Dictionary<string, HarvestSheetRangeDto> sheetRanges;
        try
        {
            sheetRanges = string.IsNullOrWhiteSpace(rangesRaw)
                ? new Dictionary<string, HarvestSheetRangeDto>(StringComparer.Ordinal)
                : JsonSerializer.Deserialize<Dictionary<string, HarvestSheetRangeDto>>(rangesRaw, SidecarJson.Options)
                  ?? new Dictionary<string, HarvestSheetRangeDto>(StringComparer.Ordinal);
        }
        catch (JsonException)
        {
            sheetRanges = new Dictionary<string, HarvestSheetRangeDto>(StringComparer.Ordinal);
        }

        var autoSaveMedia = ParseBoolSetting(autoSaveRaw);
        var pushSourceImagesToHub = ParseBoolSetting(pushHubRaw);

        return new HarvestSettingsDto(
            WorkbookPath: workbookPath,
            MaxAgeDays: maxAge,
            RowsPerAccount: rowsPerAccount,
            RestMinSeconds: restMin,
            RestMaxSeconds: restMax,
            UncheckedSheetKeys: uncheckedKeys,
            SheetRanges: sheetRanges,
            AutoSaveMedia: autoSaveMedia,
            PushSourceImagesToHub: pushSourceImagesToHub,
            LocalImagesDir: imagesDir,
            LocalVideosDir: videosDir);
    }

    public HarvestSettingsDto SaveHarvestSettings(HarvestSettingsDto input)
    {
        ArgumentNullException.ThrowIfNull(input);

        var workbookPath = (input.WorkbookPath ?? string.Empty).Trim();
        var maxAge = Shopee.Core.Harvest.HarvestPlanning.ClampMaxAgeDays(input.MaxAgeDays);
        var rowsPerAccount = Math.Max(1, input.RowsPerAccount);
        var restMin = Math.Max(0, input.RestMinSeconds);
        var restMax = Math.Max(restMin, input.RestMaxSeconds);
        var uncheckedKeys = (input.UncheckedSheetKeys ?? [])
            .Where(k => !string.IsNullOrWhiteSpace(k))
            .Select(k => k.Trim())
            .Distinct(StringComparer.Ordinal)
            .ToList();

        var ranges = new Dictionary<string, HarvestSheetRangeDto>(StringComparer.Ordinal);
        if (input.SheetRanges is not null)
        {
            foreach (var (key, range) in input.SheetRanges)
            {
                if (string.IsNullOrWhiteSpace(key) || range is null) continue;
                var from = Math.Max(0, range.FromRow);
                var to = Math.Max(0, range.ToRow);
                if (to > 0 && to < from)
                {
                    throw new SidecarValidationException($"Invalid sheet range for '{key}': toRow ({to}) < fromRow ({from}).");
                }
                ranges[key.Trim()] = new HarvestSheetRangeDto(from, to);
            }
        }

        var imagesDir = (input.LocalImagesDir ?? string.Empty).Trim();
        var videosDir = (input.LocalVideosDir ?? string.Empty).Trim();
        var now = UtcNowIso();

        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();
        SetAppSettingCore(conn, tx, SettingKeyHarvestWorkbookPath, workbookPath, now);
        SetAppSettingCore(conn, tx, SettingKeyHarvestMaxAgeDays, maxAge.ToString(CultureInfo.InvariantCulture), now);
        SetAppSettingCore(conn, tx, SettingKeyHarvestRowsPerAccount, rowsPerAccount.ToString(CultureInfo.InvariantCulture), now);
        SetAppSettingCore(conn, tx, SettingKeyHarvestRestMinSeconds, restMin.ToString(CultureInfo.InvariantCulture), now);
        SetAppSettingCore(conn, tx, SettingKeyHarvestRestMaxSeconds, restMax.ToString(CultureInfo.InvariantCulture), now);
        SetAppSettingCore(conn, tx, SettingKeyHarvestUncheckedSheetKeysJson, JsonSerializer.Serialize(uncheckedKeys, SidecarJson.Options), now);
        SetAppSettingCore(conn, tx, SettingKeyHarvestSheetRangesJson, JsonSerializer.Serialize(ranges, SidecarJson.Options), now);
        SetAppSettingCore(conn, tx, SettingKeyHarvestAutoSaveMedia, input.AutoSaveMedia ? "1" : "0", now);
        SetAppSettingCore(conn, tx, SettingKeyHarvestPushSourceImagesToHub, input.PushSourceImagesToHub ? "1" : "0", now);
        SetAppSettingCore(conn, tx, SettingKeyHarvestLocalImagesDir, imagesDir, now);
        SetAppSettingCore(conn, tx, SettingKeyHarvestLocalVideosDir, videosDir, now);
        tx.Commit();

        return new HarvestSettingsDto(
            WorkbookPath: workbookPath,
            MaxAgeDays: maxAge,
            RowsPerAccount: rowsPerAccount,
            RestMinSeconds: restMin,
            RestMaxSeconds: restMax,
            UncheckedSheetKeys: uncheckedKeys,
            SheetRanges: ranges,
            AutoSaveMedia: input.AutoSaveMedia,
            PushSourceImagesToHub: input.PushSourceImagesToHub,
            LocalImagesDir: imagesDir,
            LocalVideosDir: videosDir);
    }

    // ── harvest_pending / harvest_done / harvest_failed ───────────────────────

    public bool SaveHarvestItem(
        string accountId,
        string sheet,
        int rowNo,
        long itemId,
        string rawHash,
        DateTimeOffset harvestedAt,
        string cleanJson,
        HarvestedProductItem dtoWithoutRaw,
        string? source,
        IReadOnlyList<string> doneKeys,
        long? nowMsOverride = null)
    {
        ArgumentNullException.ThrowIfNull(dtoWithoutRaw);
        if (itemId <= 0) throw new SidecarValidationException("itemId must be greater than 0.");

        var nowMs = nowMsOverride ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var dtoJson = JsonSerializer.Serialize(dtoWithoutRaw with { RawJson = null }, SidecarJson.HubJsonOptions);
        var acct = accountId ?? string.Empty;
        var sh = sheet ?? string.Empty;
        var src = source ?? string.Empty;

        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();

        int upserted;
        using (var cmd = conn.CreateCommand())
        {
            cmd.Transaction = tx;
            cmd.CommandText = """
                INSERT INTO harvest_pending (
                    account_id, sheet, row_no, item_id, raw_hash, harvested_at, json, item_dto, source,
                    status, attempts, last_error, next_try_at, created_at, updated_at, version
                )
                VALUES (
                    @acct, @sheet, @row, @item, @hash, @at, @json, @dto, @source,
                    'pending', 0, NULL, 0, @now, @now, 1
                )
                ON CONFLICT(account_id, sheet, item_id) DO UPDATE SET
                    row_no = excluded.row_no,
                    raw_hash = excluded.raw_hash,
                    harvested_at = excluded.harvested_at,
                    json = excluded.json,
                    item_dto = excluded.item_dto,
                    source = excluded.source,
                    status = 'pending',
                    attempts = 0,
                    last_error = NULL,
                    next_try_at = 0,
                    updated_at = excluded.updated_at,
                    version = harvest_pending.version + 1
                WHERE excluded.harvested_at >= harvest_pending.harvested_at;
                """;
            cmd.Parameters.AddWithValue("@acct", acct);
            cmd.Parameters.AddWithValue("@sheet", sh);
            cmd.Parameters.AddWithValue("@row", rowNo);
            cmd.Parameters.AddWithValue("@item", itemId);
            cmd.Parameters.AddWithValue("@hash", rawHash);
            cmd.Parameters.AddWithValue("@at", harvestedAt.UtcTicks);
            cmd.Parameters.AddWithValue("@json", cleanJson);
            cmd.Parameters.AddWithValue("@dto", dtoJson);
            cmd.Parameters.AddWithValue("@source", src);
            cmd.Parameters.AddWithValue("@now", nowMs);
            upserted = cmd.ExecuteNonQuery();
        }

        IReadOnlyList<string> effectiveDoneKeys = doneKeys;
        if (effectiveDoneKeys.Count > 0)
        {
            using var held = conn.CreateCommand();
            held.Transaction = tx;
            held.CommandText = "SELECT COUNT(*) FROM harvest_pending WHERE account_id = @acct AND sheet = @sheet AND item_id = @item;";
            held.Parameters.AddWithValue("@acct", acct);
            held.Parameters.AddWithValue("@sheet", sh);
            held.Parameters.AddWithValue("@item", itemId);
            if (Convert.ToInt64(held.ExecuteScalar(), CultureInfo.InvariantCulture) == 0)
            {
                effectiveDoneKeys = [];
            }
        }

        foreach (var key in effectiveDoneKeys)
        {
            if (string.IsNullOrWhiteSpace(key)) continue;
            using (var doneCmd = conn.CreateCommand())
            {
                doneCmd.Transaction = tx;
                doneCmd.CommandText = """
                    INSERT INTO harvest_done (item_key, saved_at, item_id)
                    VALUES (@k, @now, @item)
                    ON CONFLICT(item_key) DO UPDATE SET
                        saved_at = excluded.saved_at,
                        item_id = excluded.item_id;
                    """;
                doneCmd.Parameters.AddWithValue("@k", key);
                doneCmd.Parameters.AddWithValue("@now", nowMs);
                doneCmd.Parameters.AddWithValue("@item", itemId);
                doneCmd.ExecuteNonQuery();
            }

            using (var unfailCmd = conn.CreateCommand())
            {
                unfailCmd.Transaction = tx;
                unfailCmd.CommandText = "DELETE FROM harvest_failed WHERE item_key = @k;";
                unfailCmd.Parameters.AddWithValue("@k", key);
                unfailCmd.ExecuteNonQuery();
            }
        }

        tx.Commit();
        return upserted > 0;
    }

    public IReadOnlySet<string> GetHarvestDoneKeys(DateTimeOffset? savedSince = null)
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT d.item_key
            FROM harvest_done d
            WHERE d.saved_at >= @since
              AND NOT (d.item_id > 0
                       AND EXISTS (SELECT 1 FROM harvest_pending p WHERE p.item_id = d.item_id AND p.status = 'failed')
                       AND NOT EXISTS (SELECT 1 FROM harvest_pending p WHERE p.item_id = d.item_id AND p.status = 'pending'));
            """;
        cmd.Parameters.AddWithValue("@since", savedSince?.ToUnixTimeMilliseconds() ?? long.MinValue);

        var set = new HashSet<string>(StringComparer.Ordinal);
        using var rd = cmd.ExecuteReader();
        while (rd.Read()) set.Add(rd.GetString(0));
        return set;
    }

    public int ClearHarvestDone(IEnumerable<string> itemKeys) => DeleteHarvestKeys("harvest_done", itemKeys);

    public int RecordHarvestFailure(IReadOnlyList<string> itemKeys, string? reason, string? runId, long? nowMsOverride = null)
    {
        var keys = itemKeys.Where(k => !string.IsNullOrWhiteSpace(k)).Distinct(StringComparer.Ordinal).ToList();
        if (keys.Count == 0) return 0;

        var nowMs = nowMsOverride ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var err = reason ?? string.Empty;
        var run = runId ?? string.Empty;

        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();
        var written = 0;
        foreach (var key in keys)
        {
            using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = """
                INSERT INTO harvest_failed (item_key, hits, last_run_id, last_error, updated_at)
                SELECT @k, 1, @run, @err, @now
                WHERE NOT EXISTS (SELECT 1 FROM harvest_done WHERE item_key = @k)
                ON CONFLICT(item_key) DO UPDATE SET
                    last_error = excluded.last_error,
                    updated_at = excluded.updated_at,
                    hits = harvest_failed.hits + CASE WHEN harvest_failed.last_run_id = excluded.last_run_id THEN 0 ELSE 1 END,
                    last_run_id = excluded.last_run_id;
                """;
            cmd.Parameters.AddWithValue("@k", key);
            cmd.Parameters.AddWithValue("@run", run);
            cmd.Parameters.AddWithValue("@err", err);
            cmd.Parameters.AddWithValue("@now", nowMs);
            written += cmd.ExecuteNonQuery();
        }
        tx.Commit();
        return written;
    }

    public IReadOnlySet<string> GetHarvestFailedKeys(int minRuns = HarvestFailedConfirmRuns)
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT item_key FROM harvest_failed WHERE hits >= @min;";
        cmd.Parameters.AddWithValue("@min", minRuns);

        var set = new HashSet<string>(StringComparer.Ordinal);
        using var rd = cmd.ExecuteReader();
        while (rd.Read()) set.Add(rd.GetString(0));
        return set;
    }

    public int ClearHarvestFailed(IEnumerable<string> itemKeys) => DeleteHarvestKeys("harvest_failed", itemKeys);

    public void IncrementHarvestCounter(string key, long delta = 1)
    {
        if (string.IsNullOrWhiteSpace(key) || delta == 0) return;
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            INSERT INTO harvest_counters (key, value) VALUES (@k, @d)
            ON CONFLICT(key) DO UPDATE SET value = harvest_counters.value + excluded.value;
            """;
        cmd.Parameters.AddWithValue("@k", key.Trim());
        cmd.Parameters.AddWithValue("@d", delta);
        cmd.ExecuteNonQuery();
    }

    public HarvestOutboxDbStats GetHarvestOutboxStats()
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT
                (SELECT COUNT(*) FROM harvest_pending WHERE status = 'pending'),
                (SELECT COUNT(*) FROM harvest_pending WHERE status = 'failed'),
                (SELECT COALESCE(SUM(CASE WHEN key = 'pushed_total' THEN value END), 0) FROM harvest_counters),
                (SELECT COALESCE(SUM(CASE WHEN key = 'applied_total' THEN value END), 0) FROM harvest_counters),
                (SELECT COALESCE(SUM(CASE WHEN key = 'local_images_saved' THEN value END), 0) FROM harvest_counters),
                (SELECT COALESCE(SUM(CASE WHEN key = 'local_videos_saved' THEN value END), 0) FROM harvest_counters),
                (SELECT COALESCE(SUM(CASE WHEN key = 'hub_images_uploaded' THEN value END), 0) FROM harvest_counters);
            """;
        using var rd = cmd.ExecuteReader();
        rd.Read();
        return new HarvestOutboxDbStats(
            Pending: rd.GetInt32(0),
            Failed: rd.GetInt32(1),
            PushedTotal: rd.GetInt64(2),
            AppliedTotal: rd.GetInt64(3),
            LocalImagesSaved: rd.GetInt64(4),
            LocalVideosSaved: rd.GetInt64(5),
            HubImagesUploaded: rd.GetInt64(6));
    }

    public int RequeueHarvestFailed()
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            UPDATE harvest_pending
            SET status = 'pending',
                attempts = 0,
                last_error = NULL,
                next_try_at = 0,
                updated_at = @now
            WHERE status = 'failed';
            """;
        cmd.Parameters.AddWithValue("@now", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        return cmd.ExecuteNonQuery();
    }

    internal int ClearHarvestPendingDeferrals()
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "UPDATE harvest_pending SET next_try_at = 0 WHERE status = 'pending' AND next_try_at > 0;";
        return cmd.ExecuteNonQuery();
    }

    internal List<HarvestPendingEntry> TakeDueHarvestPending(int max, long nowMs, IReadOnlyCollection<long>? excludeIds = null)
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        var exclude = excludeIds is { Count: > 0 }
            ? " AND id NOT IN (" + string.Join(',', excludeIds.Select(i => i.ToString(CultureInfo.InvariantCulture))) + ")"
            : string.Empty;
        cmd.CommandText = $"""
            SELECT id, version, json, item_dto, attempts, next_try_at
            FROM harvest_pending
            WHERE status = 'pending' AND next_try_at <= @now{exclude}
            ORDER BY id
            LIMIT @max;
            """;
        cmd.Parameters.AddWithValue("@now", nowMs);
        cmd.Parameters.AddWithValue("@max", max);
        return ReadHarvestPendingEntries(cmd);
    }

    internal List<HarvestPendingEntry> TakeHarvestPendingByIds(IReadOnlyCollection<long> ids)
    {
        if (ids.Count == 0) return [];
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT id, version, json, item_dto, attempts, next_try_at FROM harvest_pending WHERE status = 'pending' AND id IN ("
                          + string.Join(',', ids.Select(i => i.ToString(CultureInfo.InvariantCulture))) + ") ORDER BY id;";
        return ReadHarvestPendingEntries(cmd);
    }

    internal void CompleteHarvestPending(IReadOnlyList<(HarvestPendingEntry Entry, bool Applied)> done)
    {
        if (done.Count == 0) return;
        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();
        long pushed = 0, applied = 0;
        foreach (var (e, a) in done)
        {
            using var del = conn.CreateCommand();
            del.Transaction = tx;
            del.CommandText = "DELETE FROM harvest_pending WHERE id = @id AND version = @v;";
            del.Parameters.AddWithValue("@id", e.Id);
            del.Parameters.AddWithValue("@v", e.Version);
            del.ExecuteNonQuery();
            pushed++;
            if (a) applied++;
        }

        using (var cnt = conn.CreateCommand())
        {
            cnt.Transaction = tx;
            cnt.CommandText = """
                INSERT INTO harvest_counters (key, value) VALUES ('pushed_total', @p), ('applied_total', @a)
                ON CONFLICT(key) DO UPDATE SET value = harvest_counters.value + excluded.value;
                """;
            cnt.Parameters.AddWithValue("@p", pushed);
            cnt.Parameters.AddWithValue("@a", applied);
            cnt.ExecuteNonQuery();
        }
        tx.Commit();
    }

    internal void MarkHarvestPendingFailed(IReadOnlyList<(HarvestPendingEntry Entry, string Reason)> failed, long? nowMsOverride = null) =>
        UpdateHarvestPending(
            failed,
            "UPDATE harvest_pending SET status = 'failed', attempts = attempts + 1, last_error = @err, updated_at = @now WHERE id = @id AND version = @v;",
            0,
            nowMsOverride);

    internal void DeferHarvestPending(IReadOnlyList<HarvestPendingEntry> entries, long nextTryAtMs, string error, long? nowMsOverride = null) =>
        UpdateHarvestPending(
            entries.Select(e => (e, error)).ToList(),
            "UPDATE harvest_pending SET attempts = attempts + 1, last_error = @err, next_try_at = @next, updated_at = @now WHERE id = @id AND version = @v;",
            nextTryAtMs,
            nowMsOverride);

    internal (string Status, int Attempts, string? LastError, long NextTryAtMs, long Version, long ItemId)? InspectHarvestPending(
        string accountId, string sheet, long itemId)
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT status, attempts, last_error, next_try_at, version, item_id
            FROM harvest_pending
            WHERE account_id = @a AND sheet = @s AND item_id = @i
            LIMIT 1;
            """;
        cmd.Parameters.AddWithValue("@a", accountId);
        cmd.Parameters.AddWithValue("@s", sheet);
        cmd.Parameters.AddWithValue("@i", itemId);
        using var rd = cmd.ExecuteReader();
        if (!rd.Read()) return null;
        return (
            rd.GetString(0),
            rd.GetInt32(1),
            rd.IsDBNull(2) ? null : rd.GetString(2),
            rd.GetInt64(3),
            rd.GetInt64(4),
            rd.GetInt64(5));
    }

    private void UpdateHarvestPending(
        IReadOnlyList<(HarvestPendingEntry Entry, string Err)> ops,
        string sql,
        long next,
        long? nowMsOverride)
    {
        if (ops.Count == 0) return;
        var now = nowMsOverride ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();
        foreach (var (e, err) in ops)
        {
            using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = sql;
            cmd.Parameters.AddWithValue("@id", e.Id);
            cmd.Parameters.AddWithValue("@v", e.Version);
            cmd.Parameters.AddWithValue("@now", now);
            cmd.Parameters.AddWithValue("@next", next);
            cmd.Parameters.AddWithValue("@err", err);
            cmd.ExecuteNonQuery();
        }
        tx.Commit();
    }

    private static List<HarvestPendingEntry> ReadHarvestPendingEntries(SqliteCommand cmd)
    {
        var list = new List<HarvestPendingEntry>();
        using var rd = cmd.ExecuteReader();
        while (rd.Read())
        {
            var dto = JsonSerializer.Deserialize<HarvestedProductItem>(rd.GetString(3), SidecarJson.HubJsonOptions)!;
            list.Add(new HarvestPendingEntry(
                rd.GetInt64(0),
                rd.GetInt64(1),
                dto with { RawJson = rd.GetString(2) },
                rd.GetInt32(4),
                rd.GetInt64(5)));
        }
        return list;
    }

    private int DeleteHarvestKeys(string table, IEnumerable<string> itemKeys)
    {
        var keys = itemKeys.Where(k => !string.IsNullOrWhiteSpace(k)).Distinct(StringComparer.Ordinal).ToList();
        if (keys.Count == 0) return 0;

        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();
        var n = 0;
        foreach (var key in keys)
        {
            using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = $"DELETE FROM {table} WHERE item_key = @k;";
            cmd.Parameters.AddWithValue("@k", key);
            n += cmd.ExecuteNonQuery();
        }
        tx.Commit();
        return n;
    }

    private static bool ParseBoolSetting(string? raw) =>
        string.Equals(raw, "1", StringComparison.Ordinal)
        || string.Equals(raw, "true", StringComparison.OrdinalIgnoreCase);
}
