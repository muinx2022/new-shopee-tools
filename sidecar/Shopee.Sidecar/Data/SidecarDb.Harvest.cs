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
    public const string SettingKeyHarvestParallelCount = "harvest.parallelCount";

    public const string SettingKeyHarvestProxyPoolEntriesJson = "harvest.proxyPoolEntriesJson";
    public const string SettingKeyHarvestProxyPoolRegion = "harvest.proxyPoolRegion";
    public const string SettingKeyHarvestProxyPoolType = "harvest.proxyPoolType";
    public const string SettingKeyHarvestProxyPoolOverrideAccount = "harvest.proxyPoolOverrideAccount";
    public const string SettingKeyHarvestCheckAccountsText = "harvest.checkAccountsText";
    public const string SettingKeyHarvestCheckProxyListText = "harvest.checkProxyListText";
    public const string SettingKeyHarvestCheckLanes = "harvest.checkLanes";
    public const string SettingKeyHarvestCheckHoldSeconds = "harvest.checkHoldSeconds";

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

            CREATE TABLE IF NOT EXISTS harvest_accounts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                legacy_id TEXT NULL UNIQUE,
                label TEXT NOT NULL DEFAULT '',
                shopee_login TEXT NOT NULL,
                open_with_account INTEGER NOT NULL DEFAULT 1,
                kiot_proxy_key TEXT NOT NULL DEFAULT '',
                region TEXT NOT NULL DEFAULT 'random',
                proxy_type TEXT NOT NULL DEFAULT 'http',
                manual_proxy TEXT NOT NULL DEFAULT '',
                require_proxy INTEGER NOT NULL DEFAULT 1,
                disabled INTEGER NOT NULL DEFAULT 0,
                last_error TEXT NULL,
                captcha_url TEXT NULL,
                last_used_tick INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS ix_harvest_accounts_disabled
                ON harvest_accounts (disabled, last_used_tick, id);

            CREATE TABLE IF NOT EXISTS harvest_check_ok (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                login_line TEXT NOT NULL UNIQUE,
                username TEXT NOT NULL DEFAULT '',
                partition_key TEXT NOT NULL,
                checked_at TEXT NOT NULL,
                status_text TEXT NOT NULL DEFAULT 'OK'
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
        var parallelRaw = GetAppSettingCore(conn, null, SettingKeyHarvestParallelCount);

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
        var parallelCount = int.TryParse(parallelRaw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var pc)
            ? Math.Clamp(pc, 1, 5)
            : 1;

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
            LocalVideosDir: videosDir,
            ParallelCount: parallelCount);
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
        var parallelCount = Math.Clamp(input.ParallelCount <= 0 ? 1 : input.ParallelCount, 1, 5);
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
        SetAppSettingCore(conn, tx, SettingKeyHarvestParallelCount, parallelCount.ToString(CultureInfo.InvariantCulture), now);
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
            LocalVideosDir: videosDir,
            ParallelCount: parallelCount);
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

    // ── Harvest buyer accounts, proxy pool & check accounts ──────────────────

    public HarvestProxyPoolConfigDto GetHarvestProxyPoolConfig()
    {
        using var conn = OpenConnection();
        return ReadHarvestProxyPoolConfig(conn, null);
    }

    public HarvestSaveProxyPoolResultDto SaveHarvestProxyPoolConfig(HarvestSaveProxyPoolInput input)
    {
        ArgumentNullException.ThrowIfNull(input);
        var region = ShopeeBuyerLoginParser.NormalizeRegion(input.Region);
        var proxyType = ShopeeBuyerLoginParser.NormalizeProxyType(input.ProxyType);
        var parsed = HarvestKiotProxyService.ParseProxyPoolText(input.RawText, proxyType);

        if (!parsed.Ok)
        {
            return new HarvestSaveProxyPoolResultDto(
                Ok: false,
                Config: GetHarvestProxyPoolConfig(),
                Errors: parsed.Errors,
                Message: $"Không lưu được kho proxy: có {parsed.Errors.Count} dòng lỗi.");
        }

        var entries = parsed.Entries.Select(e => e.RawText).ToList();
        var now = UtcNowIso();

        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();
        SetAppSettingCore(conn, tx, SettingKeyHarvestProxyPoolEntriesJson, JsonSerializer.Serialize(entries, SidecarJson.Options), now);
        SetAppSettingCore(conn, tx, SettingKeyHarvestProxyPoolRegion, region, now);
        SetAppSettingCore(conn, tx, SettingKeyHarvestProxyPoolType, proxyType, now);
        SetAppSettingCore(conn, tx, SettingKeyHarvestProxyPoolOverrideAccount, input.OverrideAccountProxy ? "1" : "0", now);
        tx.Commit();

        var cfg = new HarvestProxyPoolConfigDto(
            Entries: entries,
            RawText: string.Join("\n", entries),
            Region: region,
            ProxyType: proxyType,
            OverrideAccountProxy: input.OverrideAccountProxy,
            KiotCount: parsed.KiotCount,
            StaticCount: parsed.StaticCount,
            Warnings: parsed.Warnings);

        var msg = entries.Count == 0
            ? "Đã xoá toàn bộ kho proxy chung."
            : $"Đã lưu {entries.Count} proxy ({parsed.KiotCount} Kiot, {parsed.StaticCount} tĩnh).";
        return new HarvestSaveProxyPoolResultDto(Ok: true, Config: cfg, Errors: [], Message: msg);
    }

    public List<HarvestBuyerAccountDto> ListHarvestBuyerAccounts()
    {
        using var conn = OpenConnection();
        var pool = ReadHarvestProxyPoolConfig(conn, null);
        var rows = ReadAllHarvestBuyerAccountRows(conn, null);
        return rows.Select(r => ToBuyerAccountDto(r, rows, pool)).ToList();
    }

    internal List<HarvestBuyerAccountRow> ListHarvestBuyerAccountRows()
    {
        using var conn = OpenConnection();
        return ReadAllHarvestBuyerAccountRows(conn, null);
    }

    public HarvestBuyerAccountDto? GetHarvestBuyerAccount(long id)
    {
        if (id <= 0) return null;
        using var conn = OpenConnection();
        var pool = ReadHarvestProxyPoolConfig(conn, null);
        var rows = ReadAllHarvestBuyerAccountRows(conn, null);
        var row = rows.FirstOrDefault(r => r.Id == id);
        return row is null ? null : ToBuyerAccountDto(row, rows, pool);
    }

    internal HarvestBuyerAccountRow? GetHarvestBuyerAccountRow(long id)
    {
        if (id <= 0) return null;
        using var conn = OpenConnection();
        return ReadHarvestBuyerAccountRowById(conn, null, id);
    }

    public HarvestBuyerAccountDto SaveHarvestBuyerAccount(HarvestSaveBuyerAccountInput input)
    {
        ArgumentNullException.ThrowIfNull(input);

        var loginLine = (input.ShopeeAccountLogin ?? string.Empty).Trim();
        var parsedLogin = ShopeeBuyerLoginParser.ParseLoginLine(loginLine, ShopeeLoginLineOptions.AllowMissingCookie);
        if (!parsedLogin.Ok)
        {
            throw new SidecarValidationException(parsedLogin.Error);
        }

        if (input.ManualProxy is not null)
        {
            var trimmedManual = HarvestKiotProxyService.TrimInvisible(input.ManualProxy);
            if (trimmedManual.Length > 0)
            {
                var ptForCheck = ShopeeBuyerLoginParser.NormalizeProxyType(input.ProxyType);
                var proxyCheck = HarvestKiotProxyService.NormalizeStaticProxyUrl(trimmedManual, ptForCheck);
                if (!proxyCheck.Ok)
                {
                    throw new SidecarValidationException($"Proxy riêng không hợp lệ: {proxyCheck.Error}");
                }
            }
        }

        var now = UtcNowIso();
        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();

        long id;
        if (input.Id is > 0)
        {
            var existing = ReadHarvestBuyerAccountRowById(conn, tx, input.Id.Value)
                ?? throw new SidecarValidationException($"Harvest account id {input.Id.Value} was not found.");

            id = existing.Id;
            var label = input.Label is null ? existing.Label : input.Label.Trim();
            if (label.Length == 0) label = parsedLogin.Username;
            var openWith = input.OpenWithShopeeAccount ?? existing.OpenWithShopeeAccount;
            var kiotKey = input.KiotProxyKey is null ? existing.KiotProxyKey : HarvestKiotProxyService.TrimInvisible(input.KiotProxyKey);
            var region = input.Region is null ? existing.Region : ShopeeBuyerLoginParser.NormalizeRegion(input.Region);
            var proxyType = input.ProxyType is null ? existing.ProxyType : ShopeeBuyerLoginParser.NormalizeProxyType(input.ProxyType);
            var manualProxy = input.ManualProxy is null ? existing.ManualProxy : HarvestKiotProxyService.TrimInvisible(input.ManualProxy);
            var requireProxy = input.RequireProxy ?? existing.RequireProxy;
            var disabled = input.Disabled ?? existing.Disabled;

            using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = """
                UPDATE harvest_accounts
                SET label = @label,
                    shopee_login = @login,
                    open_with_account = @openWith,
                    kiot_proxy_key = @kiotKey,
                    region = @region,
                    proxy_type = @proxyType,
                    manual_proxy = @manualProxy,
                    require_proxy = @requireProxy,
                    disabled = @disabled,
                    updated_at = @now
                WHERE id = @id;
                """;
            cmd.Parameters.AddWithValue("@id", id);
            cmd.Parameters.AddWithValue("@label", label);
            cmd.Parameters.AddWithValue("@login", loginLine);
            cmd.Parameters.AddWithValue("@openWith", openWith ? 1 : 0);
            cmd.Parameters.AddWithValue("@kiotKey", kiotKey);
            cmd.Parameters.AddWithValue("@region", region);
            cmd.Parameters.AddWithValue("@proxyType", proxyType);
            cmd.Parameters.AddWithValue("@manualProxy", manualProxy);
            cmd.Parameters.AddWithValue("@requireProxy", requireProxy ? 1 : 0);
            cmd.Parameters.AddWithValue("@disabled", disabled ? 1 : 0);
            cmd.Parameters.AddWithValue("@now", now);
            cmd.ExecuteNonQuery();
        }
        else
        {
            var label = string.IsNullOrWhiteSpace(input.Label) ? parsedLogin.Username : input.Label.Trim();
            var openWith = input.OpenWithShopeeAccount ?? true;
            var kiotKey = HarvestKiotProxyService.TrimInvisible(input.KiotProxyKey ?? string.Empty);
            var region = ShopeeBuyerLoginParser.NormalizeRegion(input.Region);
            var proxyType = ShopeeBuyerLoginParser.NormalizeProxyType(input.ProxyType);
            var manualProxy = HarvestKiotProxyService.TrimInvisible(input.ManualProxy ?? string.Empty);
            var requireProxy = input.RequireProxy ?? true;
            var disabled = input.Disabled ?? false;

            using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = """
                INSERT INTO harvest_accounts (
                    legacy_id, label, shopee_login, open_with_account,
                    kiot_proxy_key, region, proxy_type, manual_proxy,
                    require_proxy, disabled, last_error, captcha_url,
                    last_used_tick, created_at, updated_at
                )
                VALUES (
                    NULL, @label, @login, @openWith,
                    @kiotKey, @region, @proxyType, @manualProxy,
                    @requireProxy, @disabled, NULL, NULL,
                    0, @now, @now
                );
                SELECT last_insert_rowid();
                """;
            cmd.Parameters.AddWithValue("@label", label);
            cmd.Parameters.AddWithValue("@login", loginLine);
            cmd.Parameters.AddWithValue("@openWith", openWith ? 1 : 0);
            cmd.Parameters.AddWithValue("@kiotKey", kiotKey);
            cmd.Parameters.AddWithValue("@region", region);
            cmd.Parameters.AddWithValue("@proxyType", proxyType);
            cmd.Parameters.AddWithValue("@manualProxy", manualProxy);
            cmd.Parameters.AddWithValue("@requireProxy", requireProxy ? 1 : 0);
            cmd.Parameters.AddWithValue("@disabled", disabled ? 1 : 0);
            cmd.Parameters.AddWithValue("@now", now);
            id = Convert.ToInt64(cmd.ExecuteScalar(), CultureInfo.InvariantCulture);
        }

        var pool = ReadHarvestProxyPoolConfig(conn, tx);
        var rows = ReadAllHarvestBuyerAccountRows(conn, tx);
        tx.Commit();

        var saved = rows.First(r => r.Id == id);
        return ToBuyerAccountDto(saved, rows, pool);
    }

    public int DeleteHarvestBuyerAccounts(IReadOnlyCollection<long> ids)
    {
        var validIds = ids.Where(id => id > 0).Distinct().ToList();
        if (validIds.Count == 0) return 0;

        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = $"DELETE FROM harvest_accounts WHERE id IN ({string.Join(',', validIds.Select(i => i.ToString(CultureInfo.InvariantCulture)))});";
        var deleted = cmd.ExecuteNonQuery();
        tx.Commit();
        return deleted;
    }

    public int ReenableHarvestBuyerAccounts(IReadOnlyCollection<long> ids)
    {
        var validIds = ids.Where(id => id > 0).Distinct().ToList();
        if (validIds.Count == 0) return 0;

        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = $"""
            UPDATE harvest_accounts
            SET disabled = 0,
                last_error = NULL,
                captcha_url = NULL,
                updated_at = @now
            WHERE id IN ({string.Join(',', validIds.Select(i => i.ToString(CultureInfo.InvariantCulture)))});
            """;
        cmd.Parameters.AddWithValue("@now", UtcNowIso());
        var updated = cmd.ExecuteNonQuery();
        tx.Commit();
        return updated;
    }

    public HarvestBuyerAccountDto MarkHarvestBuyerAccountState(HarvestMarkAccountStateInput input)
    {
        ArgumentNullException.ThrowIfNull(input);
        if (input.AccountId <= 0)
            throw new SidecarValidationException("accountId must be greater than 0.");

        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();

        var existing = ReadHarvestBuyerAccountRowById(conn, tx, input.AccountId)
            ?? throw new SidecarValidationException($"Harvest account id {input.AccountId} was not found.");

        var nextDisabled = input.Disabled ?? existing.Disabled;
        var nextLastError = input.ClearLastError
            ? null
            : (input.LastError is not null ? NullIfEmpty(input.LastError) : existing.LastError);
        var nextCaptchaUrl = input.ClearCaptchaUrl
            ? null
            : (input.CaptchaUrl is not null ? NullIfEmpty(input.CaptchaUrl) : existing.CaptchaUrl);
        var now = UtcNowIso();

        using (var cmd = conn.CreateCommand())
        {
            cmd.Transaction = tx;
            cmd.CommandText = input.TouchLastUsed
                ? """
                    UPDATE harvest_accounts
                    SET disabled = @disabled,
                        last_error = @lastError,
                        captcha_url = @captchaUrl,
                        last_used_tick = (SELECT COALESCE(MAX(last_used_tick), 0) + 1 FROM harvest_accounts),
                        updated_at = @now
                    WHERE id = @id;
                    """
                : """
                    UPDATE harvest_accounts
                    SET disabled = @disabled,
                        last_error = @lastError,
                        captcha_url = @captchaUrl,
                        updated_at = @now
                    WHERE id = @id;
                    """;
            cmd.Parameters.AddWithValue("@id", input.AccountId);
            cmd.Parameters.AddWithValue("@disabled", nextDisabled ? 1 : 0);
            cmd.Parameters.AddWithValue("@lastError", DbValue(nextLastError));
            cmd.Parameters.AddWithValue("@captchaUrl", DbValue(nextCaptchaUrl));
            cmd.Parameters.AddWithValue("@now", now);
            cmd.ExecuteNonQuery();
        }

        var pool = ReadHarvestProxyPoolConfig(conn, tx);
        var rows = ReadAllHarvestBuyerAccountRows(conn, tx);
        tx.Commit();

        return ToBuyerAccountDto(rows.First(r => r.Id == input.AccountId), rows, pool);
    }

    public HarvestBulkImportAccountsResultDto BulkImportHarvestBuyerAccounts(HarvestBulkImportAccountsInput input)
    {
        ArgumentNullException.ThrowIfNull(input);

        var regionOverride = input.Region is null ? null : ShopeeBuyerLoginParser.NormalizeRegion(input.Region);
        var proxyTypeOverride = input.ProxyType is null ? null : ShopeeBuyerLoginParser.NormalizeProxyType(input.ProxyType);
        var defaultPt = proxyTypeOverride ?? "http";

        var loginLines = SplitNonEmptyLines(input.LoginsText);
        var invalidLines = new List<string>();

        var rawProxyLines = SplitLinesWithNumber(input.ProxiesText);
        var validProxies = new List<(string Raw, bool IsStatic)>();
        foreach (var (lineNo, line) in rawProxyLines)
        {
            if (HarvestKiotProxyService.LooksLikeStatic(line))
            {
                var check = HarvestKiotProxyService.NormalizeStaticProxyUrl(line, defaultPt);
                if (!check.Ok)
                {
                    invalidLines.Add($"Proxy dòng {lineNo}: {check.Error}");
                    continue;
                }
                validProxies.Add((line, true));
            }
            else
            {
                if (line.Any(char.IsWhiteSpace))
                {
                    invalidLines.Add($"Proxy dòng {lineNo}: KiotProxy key chứa khoảng trắng.");
                    continue;
                }
                validProxies.Add((line, false));
            }
        }

        var added = 0;
        var updated = 0;
        var assigned = 0;
        var now = UtcNowIso();

        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();

        var existingRows = ReadAllHarvestBuyerAccountRows(conn, tx);
        var byUsername = new Dictionary<string, HarvestBuyerAccountRow>(StringComparer.OrdinalIgnoreCase);
        foreach (var row in existingRows)
        {
            var u = ShopeeBuyerLoginParser.ExtractUsername(row.ShopeeAccountLogin);
            if (u.Length > 0 && !byUsername.ContainsKey(u))
            {
                byUsername[u] = row;
            }
        }

        if (loginLines.Count == 0 && validProxies.Count > 0)
        {
            // Proxy-only mode: assign round-robin to existing accounts ordered by id ASC.
            for (var i = 0; i < existingRows.Count; i++)
            {
                var row = existingRows[i];
                var p = validProxies[i % validProxies.Count];
                var kiotKey = p.IsStatic ? string.Empty : p.Raw;
                var manualProxy = p.IsStatic ? p.Raw : string.Empty;
                var nextRegion = regionOverride ?? row.Region;
                var nextType = proxyTypeOverride ?? row.ProxyType;

                using var cmd = conn.CreateCommand();
                cmd.Transaction = tx;
                cmd.CommandText = """
                    UPDATE harvest_accounts
                    SET kiot_proxy_key = @kiotKey,
                        manual_proxy = @manualProxy,
                        region = @region,
                        proxy_type = @proxyType,
                        updated_at = @now
                    WHERE id = @id;
                    """;
                cmd.Parameters.AddWithValue("@id", row.Id);
                cmd.Parameters.AddWithValue("@kiotKey", kiotKey);
                cmd.Parameters.AddWithValue("@manualProxy", manualProxy);
                cmd.Parameters.AddWithValue("@region", nextRegion);
                cmd.Parameters.AddWithValue("@proxyType", nextType);
                cmd.Parameters.AddWithValue("@now", now);
                cmd.ExecuteNonQuery();
                assigned++;
            }

            tx.Commit();
            var proxyOnlyMsg = existingRows.Count == 0
                ? "Chưa có tài khoản nào để gán proxy."
                : $"Đã gán proxy xoay vòng cho {assigned} tài khoản hiện có.";
            return new HarvestBulkImportAccountsResultDto(0, 0, assigned, invalidLines, proxyOnlyMsg);
        }

        var numberedLogins = SplitLinesWithNumber(input.LoginsText);
        var assignIdx = 0;
        foreach (var (lineNo, line) in numberedLogins)
        {
            var parsed = ShopeeBuyerLoginParser.ParseLoginLine(line, ShopeeLoginLineOptions.AllowMissingCookie);
            if (!parsed.Ok)
            {
                invalidLines.Add($"Tài khoản dòng {lineNo}: {parsed.Error}");
                continue;
            }

            var hasProxy = validProxies.Count > 0;
            var pickedProxy = hasProxy ? validProxies[assignIdx % validProxies.Count] : default;
            if (hasProxy) assignIdx++;

            if (byUsername.TryGetValue(parsed.Username, out var existing))
            {
                var kiotKey = hasProxy ? (pickedProxy.IsStatic ? string.Empty : pickedProxy.Raw) : existing.KiotProxyKey;
                var manualProxy = hasProxy ? (pickedProxy.IsStatic ? pickedProxy.Raw : string.Empty) : existing.ManualProxy;
                var nextRegion = regionOverride ?? existing.Region;
                var nextType = proxyTypeOverride ?? existing.ProxyType;

                using var cmd = conn.CreateCommand();
                cmd.Transaction = tx;
                cmd.CommandText = """
                    UPDATE harvest_accounts
                    SET shopee_login = @login,
                        kiot_proxy_key = @kiotKey,
                        manual_proxy = @manualProxy,
                        region = @region,
                        proxy_type = @proxyType,
                        updated_at = @now
                    WHERE id = @id;
                    """;
                cmd.Parameters.AddWithValue("@id", existing.Id);
                cmd.Parameters.AddWithValue("@login", line);
                cmd.Parameters.AddWithValue("@kiotKey", kiotKey);
                cmd.Parameters.AddWithValue("@manualProxy", manualProxy);
                cmd.Parameters.AddWithValue("@region", nextRegion);
                cmd.Parameters.AddWithValue("@proxyType", nextType);
                cmd.Parameters.AddWithValue("@now", now);
                cmd.ExecuteNonQuery();

                byUsername[parsed.Username] = existing with
                {
                    ShopeeAccountLogin = line,
                    KiotProxyKey = kiotKey,
                    ManualProxy = manualProxy,
                    Region = nextRegion,
                    ProxyType = nextType,
                };
                updated++;
                if (hasProxy) assigned++;
            }
            else
            {
                var kiotKey = hasProxy && !pickedProxy.IsStatic ? pickedProxy.Raw : string.Empty;
                var manualProxy = hasProxy && pickedProxy.IsStatic ? pickedProxy.Raw : string.Empty;
                var nextRegion = regionOverride ?? "random";
                var nextType = proxyTypeOverride ?? "http";

                using var cmd = conn.CreateCommand();
                cmd.Transaction = tx;
                cmd.CommandText = """
                    INSERT INTO harvest_accounts (
                        legacy_id, label, shopee_login, open_with_account,
                        kiot_proxy_key, region, proxy_type, manual_proxy,
                        require_proxy, disabled, last_error, captcha_url,
                        last_used_tick, created_at, updated_at
                    )
                    VALUES (
                        NULL, @label, @login, 1,
                        @kiotKey, @region, @proxyType, @manualProxy,
                        1, 0, NULL, NULL,
                        0, @now, @now
                    );
                    SELECT last_insert_rowid();
                    """;
                cmd.Parameters.AddWithValue("@label", parsed.Username);
                cmd.Parameters.AddWithValue("@login", line);
                cmd.Parameters.AddWithValue("@kiotKey", kiotKey);
                cmd.Parameters.AddWithValue("@region", nextRegion);
                cmd.Parameters.AddWithValue("@proxyType", nextType);
                cmd.Parameters.AddWithValue("@manualProxy", manualProxy);
                cmd.Parameters.AddWithValue("@now", now);
                var newId = Convert.ToInt64(cmd.ExecuteScalar(), CultureInfo.InvariantCulture);

                byUsername[parsed.Username] = new HarvestBuyerAccountRow(
                    newId, null, parsed.Username, line, true,
                    kiotKey, nextRegion, nextType, manualProxy,
                    true, false, null, null, 0, now, now);
                added++;
                if (hasProxy) assigned++;
            }
        }

        tx.Commit();
        var parts = new List<string> { $"Thêm {added}, cập nhật {updated} tài khoản" };
        if (assigned > 0) parts.Add($"gán proxy {assigned}");
        if (invalidLines.Count > 0) parts.Add($"bỏ qua {invalidLines.Count} dòng lỗi");
        return new HarvestBulkImportAccountsResultDto(
            AddedAccounts: added,
            UpdatedAccounts: updated,
            AssignedProxies: assigned,
            InvalidLines: invalidLines,
            Message: string.Join(", ", parts) + ".");
    }

    public (bool Available, string? Summary) DetectLegacyHarvestSource(
        string? customFilePath = null,
        string? legacyHarvestJsonOverride = null,
        string? legacySharedProxyJsonOverride = null,
        string? legacySqliteDbOverride = null,
        string? legacyOverlayJsonOverride = null)
    {
        if (!string.IsNullOrWhiteSpace(customFilePath))
        {
            return File.Exists(customFilePath)
                ? (true, Path.GetFileName(customFilePath))
                : (false, null);
        }

        var (harvestJson, sharedProxyJson, sqliteDb, _) = ResolveLegacyHarvestPaths(
            legacyHarvestJsonOverride,
            legacySharedProxyJsonOverride,
            legacySqliteDbOverride,
            legacyOverlayJsonOverride);

        var found = new List<string>();
        if (File.Exists(harvestJson)) found.Add("harvest\\accounts.json");
        if (File.Exists(sharedProxyJson)) found.Add("shared\\proxy-config.json");
        if (File.Exists(sqliteDb)) found.Add("Data\\shopee_data.db");

        return found.Count > 0
            ? (true, string.Join(", ", found))
            : (false, null);
    }

    public HarvestImportLegacyResultDto ImportLegacyHarvestAccounts(
        string? customFilePath = null,
        string? legacyHarvestJsonOverride = null,
        string? legacySharedProxyJsonOverride = null,
        string? legacySqliteDbOverride = null,
        string? legacyOverlayJsonOverride = null)
    {
        var accountsToImport = new List<LegacyImportAccountRecord>();
        var proxiesToImport = new List<string>();
        var legacyStatusById = new Dictionary<string, string>(StringComparer.Ordinal);
        string? poolRegionHint = null;
        string? poolTypeHint = null;
        var notes = new List<string>();

        if (!string.IsNullOrWhiteSpace(customFilePath))
        {
            var path = customFilePath.Trim();
            if (!File.Exists(path))
            {
                return new HarvestImportLegacyResultDto(false, 0, 0, 0, $"Không tìm thấy file: {path}");
            }

            try
            {
                ReadLegacyJsonFile(path, accountsToImport, proxiesToImport, ref poolRegionHint, ref poolTypeHint);
            }
            catch (Exception ex)
            {
                return new HarvestImportLegacyResultDto(false, 0, 0, 0, $"Không đọc được file JSON: {ex.Message}");
            }
        }
        else
        {
            var (harvestJson, sharedProxyJson, sqliteDb, overlayJson) = ResolveLegacyHarvestPaths(
                legacyHarvestJsonOverride,
                legacySharedProxyJsonOverride,
                legacySqliteDbOverride,
                legacyOverlayJsonOverride);

            var anySource = false;
            if (File.Exists(harvestJson))
            {
                anySource = true;
                try
                {
                    ReadLegacyJsonFile(harvestJson, accountsToImport, proxiesToImport, ref poolRegionHint, ref poolTypeHint);
                }
                catch (Exception ex)
                {
                    notes.Add($"Lỗi đọc harvest\\accounts.json: {ex.Message}");
                }
            }

            if (File.Exists(sharedProxyJson))
            {
                anySource = true;
                try
                {
                    ReadLegacyJsonFile(sharedProxyJson, accountsToImport, proxiesToImport, ref poolRegionHint, ref poolTypeHint);
                }
                catch (Exception ex)
                {
                    notes.Add($"Lỗi đọc shared\\proxy-config.json: {ex.Message}");
                }
            }

            if (File.Exists(sqliteDb))
            {
                anySource = true;
                try
                {
                    ReadLegacySqliteDatabase(
                        sqliteDb,
                        overlayJson,
                        includeAccounts: accountsToImport.Count == 0,
                        accountsToImport,
                        proxiesToImport,
                        legacyStatusById);
                }
                catch (Exception ex)
                {
                    notes.Add($"Lỗi đọc shopee_data.db (chỉ đọc): {ex.Message}");
                }
            }

            if (!anySource)
            {
                return new HarvestImportLegacyResultDto(false, 0, 0, 0, "Không tìm thấy nguồn dữ liệu ShopeeBackend cũ.");
            }
        }

        var importedAccounts = 0;
        var updatedAccounts = 0;
        var importedPoolProxies = 0;
        var now = UtcNowIso();

        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();

        var existingRows = ReadAllHarvestBuyerAccountRows(conn, tx);
        var byLegacyId = new Dictionary<string, HarvestBuyerAccountRow>(StringComparer.Ordinal);
        var byUsername = new Dictionary<string, HarvestBuyerAccountRow>(StringComparer.OrdinalIgnoreCase);

        foreach (var row in existingRows)
        {
            if (!string.IsNullOrWhiteSpace(row.LegacyId))
                byLegacyId[row.LegacyId] = row;
            var u = ShopeeBuyerLoginParser.ExtractUsername(row.ShopeeAccountLogin);
            if (u.Length > 0 && !byUsername.ContainsKey(u))
                byUsername[u] = row;
        }

        foreach (var src in accountsToImport)
        {
            var loginLine = (src.ShopeeAccountLogin ?? string.Empty).Trim();
            if (loginLine.Length == 0) continue;
            var username = ShopeeBuyerLoginParser.ExtractUsername(loginLine);
            if (username.Length == 0) continue;

            HarvestBuyerAccountRow? match = null;
            if (!string.IsNullOrWhiteSpace(src.LegacyId))
                byLegacyId.TryGetValue(src.LegacyId, out match);
            if (match is null)
                byUsername.TryGetValue(username, out match);

            var region = ShopeeBuyerLoginParser.NormalizeRegion(src.Region);
            var proxyType = ShopeeBuyerLoginParser.NormalizeProxyType(src.ProxyType);
            var label = string.IsNullOrWhiteSpace(src.Label) ? username : src.Label.Trim();
            var kiotKey = HarvestKiotProxyService.TrimInvisible(src.KiotProxyKey ?? string.Empty);
            var manualProxy = HarvestKiotProxyService.TrimInvisible(src.ManualProxy ?? string.Empty);
            var effectiveLastError = NullIfEmpty(src.LastError);
            var effectiveCaptchaUrl = NullIfEmpty(src.CaptchaUrl);

            if (!src.Disabled
                && effectiveLastError is null
                && effectiveCaptchaUrl is null
                && !string.IsNullOrWhiteSpace(src.LegacyId)
                && legacyStatusById.TryGetValue(src.LegacyId, out var legacyStatus)
                && string.Equals(legacyStatus, "Captcha", StringComparison.OrdinalIgnoreCase))
            {
                effectiveLastError = "Captcha (từ bản cũ)";
            }

            if (match is not null)
            {
                var nextLegacyId = !string.IsNullOrWhiteSpace(match.LegacyId)
                    ? match.LegacyId
                    : NullIfEmpty(src.LegacyId);
                var nextTick = Math.Max(match.LastUsedTick, src.LastUsedTick);

                using var cmd = conn.CreateCommand();
                cmd.Transaction = tx;
                cmd.CommandText = """
                    UPDATE harvest_accounts
                    SET legacy_id = @legacyId,
                        label = @label,
                        shopee_login = @login,
                        open_with_account = @openWith,
                        kiot_proxy_key = @kiotKey,
                        region = @region,
                        proxy_type = @proxyType,
                        manual_proxy = @manualProxy,
                        require_proxy = @requireProxy,
                        disabled = @disabled,
                        last_error = @lastError,
                        captcha_url = @captchaUrl,
                        last_used_tick = @lastUsedTick,
                        updated_at = @now
                    WHERE id = @id;
                    """;
                cmd.Parameters.AddWithValue("@id", match.Id);
                cmd.Parameters.AddWithValue("@legacyId", DbValue(nextLegacyId));
                cmd.Parameters.AddWithValue("@label", label);
                cmd.Parameters.AddWithValue("@login", loginLine);
                cmd.Parameters.AddWithValue("@openWith", src.OpenWithShopeeAccount ? 1 : 0);
                cmd.Parameters.AddWithValue("@kiotKey", kiotKey);
                cmd.Parameters.AddWithValue("@region", region);
                cmd.Parameters.AddWithValue("@proxyType", proxyType);
                cmd.Parameters.AddWithValue("@manualProxy", manualProxy);
                cmd.Parameters.AddWithValue("@requireProxy", src.RequireProxy ? 1 : 0);
                cmd.Parameters.AddWithValue("@disabled", src.Disabled ? 1 : 0);
                cmd.Parameters.AddWithValue("@lastError", DbValue(effectiveLastError));
                cmd.Parameters.AddWithValue("@captchaUrl", DbValue(effectiveCaptchaUrl));
                cmd.Parameters.AddWithValue("@lastUsedTick", nextTick);
                cmd.Parameters.AddWithValue("@now", now);
                cmd.ExecuteNonQuery();

                var updatedRow = match with
                {
                    LegacyId = nextLegacyId,
                    Label = label,
                    ShopeeAccountLogin = loginLine,
                    OpenWithShopeeAccount = src.OpenWithShopeeAccount,
                    KiotProxyKey = kiotKey,
                    Region = region,
                    ProxyType = proxyType,
                    ManualProxy = manualProxy,
                    RequireProxy = src.RequireProxy,
                    Disabled = src.Disabled,
                    LastError = effectiveLastError,
                    CaptchaUrl = effectiveCaptchaUrl,
                    LastUsedTick = nextTick,
                };
                if (!string.IsNullOrWhiteSpace(nextLegacyId))
                    byLegacyId[nextLegacyId] = updatedRow;
                byUsername[username] = updatedRow;
                updatedAccounts++;
            }
            else
            {
                var legId = NullIfEmpty(src.LegacyId);
                using var cmd = conn.CreateCommand();
                cmd.Transaction = tx;
                cmd.CommandText = """
                    INSERT INTO harvest_accounts (
                        legacy_id, label, shopee_login, open_with_account,
                        kiot_proxy_key, region, proxy_type, manual_proxy,
                        require_proxy, disabled, last_error, captcha_url,
                        last_used_tick, created_at, updated_at
                    )
                    VALUES (
                        @legacyId, @label, @login, @openWith,
                        @kiotKey, @region, @proxyType, @manualProxy,
                        @requireProxy, @disabled, @lastError, @captchaUrl,
                        @lastUsedTick, @now, @now
                    );
                    SELECT last_insert_rowid();
                    """;
                cmd.Parameters.AddWithValue("@legacyId", DbValue(legId));
                cmd.Parameters.AddWithValue("@label", label);
                cmd.Parameters.AddWithValue("@login", loginLine);
                cmd.Parameters.AddWithValue("@openWith", src.OpenWithShopeeAccount ? 1 : 0);
                cmd.Parameters.AddWithValue("@kiotKey", kiotKey);
                cmd.Parameters.AddWithValue("@region", region);
                cmd.Parameters.AddWithValue("@proxyType", proxyType);
                cmd.Parameters.AddWithValue("@manualProxy", manualProxy);
                cmd.Parameters.AddWithValue("@requireProxy", src.RequireProxy ? 1 : 0);
                cmd.Parameters.AddWithValue("@disabled", src.Disabled ? 1 : 0);
                cmd.Parameters.AddWithValue("@lastError", DbValue(effectiveLastError));
                cmd.Parameters.AddWithValue("@captchaUrl", DbValue(effectiveCaptchaUrl));
                cmd.Parameters.AddWithValue("@lastUsedTick", src.LastUsedTick);
                cmd.Parameters.AddWithValue("@now", now);
                var newId = Convert.ToInt64(cmd.ExecuteScalar(), CultureInfo.InvariantCulture);

                var createdRow = new HarvestBuyerAccountRow(
                    newId, legId, label, loginLine, src.OpenWithShopeeAccount,
                    kiotKey, region, proxyType, manualProxy,
                    src.RequireProxy, src.Disabled, effectiveLastError,
                    effectiveCaptchaUrl, src.LastUsedTick, now, now);
                if (!string.IsNullOrWhiteSpace(legId))
                    byLegacyId[legId] = createdRow;
                byUsername[username] = createdRow;
                importedAccounts++;
            }
        }

        if (proxiesToImport.Count > 0)
        {
            var currentPool = ReadHarvestProxyPoolConfig(conn, tx);
            var effectiveType = currentPool.Entries.Count == 0 && !string.IsNullOrWhiteSpace(poolTypeHint)
                ? ShopeeBuyerLoginParser.NormalizeProxyType(poolTypeHint)
                : currentPool.ProxyType;
            var effectiveRegion = currentPool.Entries.Count == 0 && !string.IsNullOrWhiteSpace(poolRegionHint)
                ? ShopeeBuyerLoginParser.NormalizeRegion(poolRegionHint)
                : currentPool.Region;

            var merged = new List<string>(currentPool.Entries);
            var existingParsed = HarvestKiotProxyService.ParseProxyPoolLines(currentPool.Entries, effectiveType);
            var seenCanonical = new HashSet<string>(existingParsed.Entries.Select(e => e.CanonicalKey), StringComparer.Ordinal);
            var seenRaw = new HashSet<string>(currentPool.Entries, StringComparer.Ordinal);

            foreach (var raw in proxiesToImport)
            {
                var trimmed = HarvestKiotProxyService.TrimInvisible(raw);
                if (trimmed.Length == 0) continue;
                var one = HarvestKiotProxyService.ParseProxyPoolLines([trimmed], effectiveType);
                if (one.Ok && one.Entries.Count == 1)
                {
                    if (seenCanonical.Add(one.Entries[0].CanonicalKey))
                    {
                        merged.Add(one.Entries[0].RawText);
                        seenRaw.Add(one.Entries[0].RawText);
                        importedPoolProxies++;
                    }
                }
                else if (seenRaw.Add(trimmed))
                {
                    merged.Add(trimmed);
                    importedPoolProxies++;
                }
            }

            if (importedPoolProxies > 0 || (currentPool.Entries.Count == 0 && (poolRegionHint is not null || poolTypeHint is not null)))
            {
                SetAppSettingCore(conn, tx, SettingKeyHarvestProxyPoolEntriesJson, JsonSerializer.Serialize(merged, SidecarJson.Options), now);
                SetAppSettingCore(conn, tx, SettingKeyHarvestProxyPoolRegion, effectiveRegion, now);
                SetAppSettingCore(conn, tx, SettingKeyHarvestProxyPoolType, effectiveType, now);
            }
        }

        tx.Commit();

        var msg = $"Đã nhập {importedAccounts} tài khoản mới, cập nhật {updatedAccounts}, thêm {importedPoolProxies} proxy vào kho chung.";
        if (notes.Count > 0) msg += " (" + string.Join("; ", notes) + ")";
        return new HarvestImportLegacyResultDto(true, importedAccounts, updatedAccounts, importedPoolProxies, msg);
    }

    public HarvestReadLegacyProfileCookiesResultDto ReadLegacyProfileCookies(
        IReadOnlyCollection<long>? accountIds = null,
        string? legacyBaseDirOverride = null)
    {
        using var conn = OpenConnection();
        var rows = ReadAllHarvestBuyerAccountRows(conn, null);
        HashSet<long>? filter = accountIds is { Count: > 0 }
            ? accountIds.Where(id => id > 0).ToHashSet()
            : null;

        var results = new List<HarvestLegacyAccountCookiesDto>();
        foreach (var row in rows)
        {
            if (filter is not null && !filter.Contains(row.Id))
                continue;
            if (string.IsNullOrWhiteSpace(row.LegacyId))
                continue;

            var cookies = LegacyChromeCookieReader.ReadShopeeCookiesForLegacyId(
                row.LegacyId,
                legacyBaseDirOverride);
            if (cookies.Count > 0)
            {
                results.Add(new HarvestLegacyAccountCookiesDto(row.Id, row.LegacyId, cookies));
            }
        }

        return new HarvestReadLegacyProfileCookiesResultDto(results);
    }

    public HarvestCheckSettingsDto GetHarvestCheckSettings()
    {
        using var conn = OpenConnection();
        var accountsText = GetAppSettingCore(conn, null, SettingKeyHarvestCheckAccountsText) ?? string.Empty;
        var proxyListText = GetAppSettingCore(conn, null, SettingKeyHarvestCheckProxyListText) ?? string.Empty;
        var lanesRaw = GetAppSettingCore(conn, null, SettingKeyHarvestCheckLanes);
        var holdRaw = GetAppSettingCore(conn, null, SettingKeyHarvestCheckHoldSeconds);

        var lanes = int.TryParse(lanesRaw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var l)
            ? Math.Clamp(l, 1, 5)
            : 2;
        var holdSeconds = int.TryParse(holdRaw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var h)
            ? Math.Clamp(h, 0, 30)
            : 5;

        return new HarvestCheckSettingsDto(accountsText, proxyListText, lanes, holdSeconds);
    }

    public HarvestCheckSettingsDto SaveHarvestCheckSettings(HarvestCheckSettingsDto input)
    {
        ArgumentNullException.ThrowIfNull(input);
        var accountsText = input.AccountsText ?? string.Empty;
        var proxyListText = input.ProxyListText ?? string.Empty;
        var lanes = Math.Clamp(input.Lanes <= 0 ? 2 : input.Lanes, 1, 5);
        var holdSeconds = Math.Clamp(input.HoldSeconds, 0, 30);
        var now = UtcNowIso();

        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();
        SetAppSettingCore(conn, tx, SettingKeyHarvestCheckAccountsText, accountsText, now);
        SetAppSettingCore(conn, tx, SettingKeyHarvestCheckProxyListText, proxyListText, now);
        SetAppSettingCore(conn, tx, SettingKeyHarvestCheckLanes, lanes.ToString(CultureInfo.InvariantCulture), now);
        SetAppSettingCore(conn, tx, SettingKeyHarvestCheckHoldSeconds, holdSeconds.ToString(CultureInfo.InvariantCulture), now);
        tx.Commit();

        return new HarvestCheckSettingsDto(accountsText, proxyListText, lanes, holdSeconds);
    }

    public List<HarvestCheckOkRowDto> ListHarvestCheckOkRows()
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT id, login_line, username, partition_key, checked_at, status_text
            FROM harvest_check_ok
            ORDER BY id DESC;
            """;
        var list = new List<HarvestCheckOkRowDto>();
        using var rd = cmd.ExecuteReader();
        while (rd.Read())
        {
            list.Add(new HarvestCheckOkRowDto(
                Id: rd.GetInt64(0),
                LoginLine: rd.GetString(1),
                Username: rd.GetString(2),
                PartitionKey: rd.GetString(3),
                CheckedAt: rd.GetString(4),
                StatusText: rd.GetString(5)));
        }
        return list;
    }

    public HarvestCheckOkRowDto UpsertHarvestCheckOkRow(HarvestRecordCheckOkInput input)
    {
        ArgumentNullException.ThrowIfNull(input);
        var loginLine = (input.LoginLine ?? string.Empty).Trim();
        if (loginLine.Length == 0)
            throw new SidecarValidationException("loginLine is required.");
        var partitionKey = (input.PartitionKey ?? string.Empty).Trim();
        if (partitionKey.Length == 0)
            throw new SidecarValidationException("partitionKey is required.");

        var username = string.IsNullOrWhiteSpace(input.Username)
            ? ShopeeBuyerLoginParser.ExtractUsername(loginLine)
            : input.Username.Trim();
        var statusText = string.IsNullOrWhiteSpace(input.StatusText) ? "OK" : input.StatusText.Trim();
        var checkedAt = UtcNowIso();

        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            INSERT INTO harvest_check_ok (login_line, username, partition_key, checked_at, status_text)
            VALUES (@loginLine, @username, @partitionKey, @checkedAt, @statusText)
            ON CONFLICT(login_line) DO UPDATE SET
                username = excluded.username,
                partition_key = excluded.partition_key,
                checked_at = excluded.checked_at,
                status_text = excluded.status_text
            RETURNING id;
            """;
        cmd.Parameters.AddWithValue("@loginLine", loginLine);
        cmd.Parameters.AddWithValue("@username", username);
        cmd.Parameters.AddWithValue("@partitionKey", partitionKey);
        cmd.Parameters.AddWithValue("@checkedAt", checkedAt);
        cmd.Parameters.AddWithValue("@statusText", statusText);
        var id = Convert.ToInt64(cmd.ExecuteScalar(), CultureInfo.InvariantCulture);

        return new HarvestCheckOkRowDto(id, loginLine, username, partitionKey, checkedAt, statusText);
    }

    public int DeleteHarvestCheckOkRows(IReadOnlyCollection<long> ids)
    {
        var validIds = ids.Where(id => id > 0).Distinct().ToList();
        if (validIds.Count == 0) return 0;

        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = $"DELETE FROM harvest_check_ok WHERE id IN ({string.Join(',', validIds.Select(i => i.ToString(CultureInfo.InvariantCulture)))});";
        return cmd.ExecuteNonQuery();
    }

    public List<HarvestPromoteCheckOkItemDto> PromoteCheckOkRowsToAccounts(IReadOnlyCollection<long> ids)
    {
        var validIds = ids.Where(id => id > 0).Distinct().ToList();
        if (validIds.Count == 0) return [];

        var now = UtcNowIso();
        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();

        var checkRows = new List<HarvestCheckOkRowDto>();
        using (var cmd = conn.CreateCommand())
        {
            cmd.Transaction = tx;
            cmd.CommandText = $"""
                SELECT id, login_line, username, partition_key, checked_at, status_text
                FROM harvest_check_ok
                WHERE id IN ({string.Join(',', validIds.Select(i => i.ToString(CultureInfo.InvariantCulture)))})
                ORDER BY id ASC;
                """;
            using var rd = cmd.ExecuteReader();
            while (rd.Read())
            {
                checkRows.Add(new HarvestCheckOkRowDto(
                    rd.GetInt64(0), rd.GetString(1), rd.GetString(2),
                    rd.GetString(3), rd.GetString(4), rd.GetString(5)));
            }
        }

        if (checkRows.Count == 0)
        {
            tx.Commit();
            return [];
        }

        var existingRows = ReadAllHarvestBuyerAccountRows(conn, tx);
        var byUsername = new Dictionary<string, HarvestBuyerAccountRow>(StringComparer.OrdinalIgnoreCase);
        foreach (var row in existingRows)
        {
            var u = ShopeeBuyerLoginParser.ExtractUsername(row.ShopeeAccountLogin);
            if (u.Length > 0 && !byUsername.ContainsKey(u))
                byUsername[u] = row;
        }

        var promotedMappings = new List<(long CheckOkId, string PartitionKeyFrom, long AccountId)>();
        foreach (var okRow in checkRows)
        {
            var username = string.IsNullOrWhiteSpace(okRow.Username)
                ? ShopeeBuyerLoginParser.ExtractUsername(okRow.LoginLine)
                : okRow.Username.Trim();

            if (username.Length > 0 && byUsername.TryGetValue(username, out var existing))
            {
                using var upd = conn.CreateCommand();
                upd.Transaction = tx;
                upd.CommandText = """
                    UPDATE harvest_accounts
                    SET shopee_login = @login,
                        disabled = 0,
                        last_error = NULL,
                        captcha_url = NULL,
                        updated_at = @now
                    WHERE id = @id;
                    """;
                upd.Parameters.AddWithValue("@id", existing.Id);
                upd.Parameters.AddWithValue("@login", okRow.LoginLine);
                upd.Parameters.AddWithValue("@now", now);
                upd.ExecuteNonQuery();

                byUsername[username] = existing with { ShopeeAccountLogin = okRow.LoginLine, Disabled = false, LastError = null, CaptchaUrl = null };
                promotedMappings.Add((okRow.Id, okRow.PartitionKey, existing.Id));
            }
            else
            {
                var label = username.Length > 0 ? username : $"check-{okRow.Id}";
                using var ins = conn.CreateCommand();
                ins.Transaction = tx;
                ins.CommandText = """
                    INSERT INTO harvest_accounts (
                        legacy_id, label, shopee_login, open_with_account,
                        kiot_proxy_key, region, proxy_type, manual_proxy,
                        require_proxy, disabled, last_error, captcha_url,
                        last_used_tick, created_at, updated_at
                    )
                    VALUES (
                        NULL, @label, @login, 1,
                        '', 'random', 'http', '',
                        1, 0, NULL, NULL,
                        0, @now, @now
                    );
                    SELECT last_insert_rowid();
                    """;
                ins.Parameters.AddWithValue("@label", label);
                ins.Parameters.AddWithValue("@login", okRow.LoginLine);
                ins.Parameters.AddWithValue("@now", now);
                var newId = Convert.ToInt64(ins.ExecuteScalar(), CultureInfo.InvariantCulture);

                if (username.Length > 0)
                {
                    byUsername[username] = new HarvestBuyerAccountRow(
                        newId, null, label, okRow.LoginLine, true,
                        string.Empty, "random", "http", string.Empty,
                        true, false, null, null, 0, now, now);
                }
                promotedMappings.Add((okRow.Id, okRow.PartitionKey, newId));
            }
        }

        var pool = ReadHarvestProxyPoolConfig(conn, tx);
        var finalRows = ReadAllHarvestBuyerAccountRows(conn, tx);
        var finalById = finalRows.ToDictionary(r => r.Id);
        tx.Commit();

        // Do NOT delete harvest_check_ok rows here; Electron deletes them AFTER copying session cookies.
        return promotedMappings
            .Select(m => new HarvestPromoteCheckOkItemDto(
                m.CheckOkId,
                m.PartitionKeyFrom,
                ToBuyerAccountDto(finalById[m.AccountId], finalRows, pool)))
            .ToList();
    }

    // ── Private helpers for Harvest accounts & legacy import ──────────────────

    private sealed record LegacyImportAccountRecord(
        string? LegacyId,
        string Label,
        string ShopeeAccountLogin,
        bool OpenWithShopeeAccount,
        string KiotProxyKey,
        string Region,
        string ProxyType,
        string ManualProxy,
        bool RequireProxy,
        bool Disabled,
        string? LastError,
        string? CaptchaUrl,
        long LastUsedTick);

    private static (string HarvestJson, string SharedProxyJson, string SqliteDb, string OverlayJson) ResolveLegacyHarvestPaths(
        string? harvestJsonOverride,
        string? sharedProxyJsonOverride,
        string? sqliteDbOverride,
        string? overlayJsonOverride)
    {
        var baseDir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
            "ShopeeBackend");
        return (
            string.IsNullOrWhiteSpace(harvestJsonOverride)
                ? Path.Combine(baseDir, "Workspace", "harvest", "accounts.json")
                : harvestJsonOverride,
            string.IsNullOrWhiteSpace(sharedProxyJsonOverride)
                ? Path.Combine(baseDir, "Workspace", "shared", "proxy-config.json")
                : sharedProxyJsonOverride,
            string.IsNullOrWhiteSpace(sqliteDbOverride)
                ? Path.Combine(baseDir, "Data", "shopee_data.db")
                : sqliteDbOverride,
            string.IsNullOrWhiteSpace(overlayJsonOverride)
                ? Path.Combine(baseDir, "Workspace", "shared", "accounts-overlay.json")
                : overlayJsonOverride);
    }

    private static void ReadLegacyJsonFile(
        string path,
        List<LegacyImportAccountRecord> accountsOut,
        List<string> proxiesOut,
        ref string? poolRegionHint,
        ref string? poolTypeHint)
    {
        using var doc = JsonDocument.Parse(File.ReadAllText(path));
        var root = doc.RootElement;
        if (root.ValueKind != JsonValueKind.Object)
            throw new JsonException("Root JSON must be an object.");

        // shared\proxy-config.json format: { Entries: [...], Region, ProxyType }
        if (TryGetPropertyIgnoreCase(root, "Entries", out var entriesEl) && entriesEl.ValueKind == JsonValueKind.Array)
        {
            foreach (var item in entriesEl.EnumerateArray())
            {
                if (item.ValueKind == JsonValueKind.String && item.GetString() is { } s && !string.IsNullOrWhiteSpace(s))
                    proxiesOut.Add(s.Trim());
            }
            var r = ReadStringIgnoreCase(root, "Region");
            if (!string.IsNullOrWhiteSpace(r)) poolRegionHint = r;
            var t = ReadStringIgnoreCase(root, "ProxyType");
            if (!string.IsNullOrWhiteSpace(t)) poolTypeHint = t;
        }

        // harvest\accounts.json format: { Accounts: [...], Proxies: [...] }
        if (TryGetPropertyIgnoreCase(root, "Proxies", out var proxiesEl) && proxiesEl.ValueKind == JsonValueKind.Array)
        {
            foreach (var item in proxiesEl.EnumerateArray())
            {
                if (item.ValueKind == JsonValueKind.String && item.GetString() is { } s && !string.IsNullOrWhiteSpace(s))
                    proxiesOut.Add(s.Trim());
            }
        }

        if (TryGetPropertyIgnoreCase(root, "Accounts", out var accountsEl) && accountsEl.ValueKind == JsonValueKind.Array)
        {
            foreach (var accEl in accountsEl.EnumerateArray())
            {
                if (accEl.ValueKind != JsonValueKind.Object) continue;
                var login = ReadStringIgnoreCase(accEl, "ShopeeAccountLogin") ?? string.Empty;
                if (string.IsNullOrWhiteSpace(login)) continue;

                accountsOut.Add(new LegacyImportAccountRecord(
                    LegacyId: ReadStringIgnoreCase(accEl, "Id"),
                    Label: ReadStringIgnoreCase(accEl, "Label") ?? string.Empty,
                    ShopeeAccountLogin: login,
                    OpenWithShopeeAccount: ReadBoolIgnoreCase(accEl, "OpenWithShopeeAccount") ?? true,
                    KiotProxyKey: ReadStringIgnoreCase(accEl, "KiotProxyKey") ?? string.Empty,
                    Region: ReadStringIgnoreCase(accEl, "Region") ?? "random",
                    ProxyType: ReadStringIgnoreCase(accEl, "ProxyType") ?? "http",
                    ManualProxy: ReadStringIgnoreCase(accEl, "ManualProxy") ?? string.Empty,
                    RequireProxy: ReadBoolIgnoreCase(accEl, "RequireProxy") ?? true,
                    Disabled: ReadBoolIgnoreCase(accEl, "Disabled") ?? false,
                    LastError: ReadStringIgnoreCase(accEl, "LastError"),
                    CaptchaUrl: ReadStringIgnoreCase(accEl, "CaptchaUrl"),
                    LastUsedTick: ReadLongIgnoreCase(accEl, "LastUsedTick") ?? 0));
            }
        }
    }

    private static void ReadLegacySqliteDatabase(
        string sqlitePath,
        string overlayPath,
        bool includeAccounts,
        List<LegacyImportAccountRecord> accountsOut,
        List<string> proxiesOut,
        Dictionary<string, string>? legacyStatusByIdOut = null)
    {
        var overlay = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
        if (includeAccounts && File.Exists(overlayPath))
        {
            try
            {
                using var ovDoc = JsonDocument.Parse(File.ReadAllText(overlayPath));
                if (ovDoc.RootElement.ValueKind == JsonValueKind.Object
                    && TryGetPropertyIgnoreCase(ovDoc.RootElement, "Accounts", out var ovAccounts)
                    && ovAccounts.ValueKind == JsonValueKind.Object)
                {
                    foreach (var prop in ovAccounts.EnumerateObject())
                    {
                        overlay[prop.Name] = prop.Value.Clone();
                    }
                }
            }
            catch
            {
                // Overlay is optional; continue importing raw DB rows even if overlay is unreadable.
            }
        }

        // Open strictly ReadOnly — never modify legacy shopee_data.db.
        using var conn = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = sqlitePath,
            Mode = SqliteOpenMode.ReadOnly,
            DefaultTimeout = 5,
        }.ToString());
        conn.Open();

        if (legacyStatusByIdOut is not null)
        {
            try
            {
                using var scmd = conn.CreateCommand();
                scmd.CommandText = "SELECT Id, Status FROM Accounts;";
                using var srd = scmd.ExecuteReader();
                while (srd.Read())
                {
                    var id = srd.IsDBNull(0) ? string.Empty : srd.GetString(0);
                    var status = srd.IsDBNull(1) ? string.Empty : srd.GetString(1).Trim();
                    if (!string.IsNullOrWhiteSpace(id) && !string.IsNullOrWhiteSpace(status))
                    {
                        legacyStatusByIdOut[id] = status;
                    }
                }
            }
            catch
            {
                // Status column may not exist in older schemas.
            }
        }

        if (includeAccounts)
        {
            using var cmd = conn.CreateCommand();
            cmd.CommandText = "SELECT Id, Username, Password, Cookie FROM Accounts;";
            using var rd = cmd.ExecuteReader();
            while (rd.Read())
            {
                var id = rd.IsDBNull(0) ? string.Empty : rd.GetString(0);
                var user = rd.IsDBNull(1) ? string.Empty : rd.GetString(1);
                if (string.IsNullOrWhiteSpace(user)) continue;
                var pass = rd.IsDBNull(2) ? string.Empty : rd.GetString(2);
                var cookie = rd.IsDBNull(3) ? string.Empty : rd.GetString(3);

                JsonElement? ov = overlay.TryGetValue(id, out var found) ? found : null;
                accountsOut.Add(new LegacyImportAccountRecord(
                    LegacyId: id,
                    Label: (ov is { } o1 ? ReadStringIgnoreCase(o1, "Label") : null) ?? user,
                    ShopeeAccountLogin: ShopeeBuyerLoginParser.BuildLegacyLoginLine(user, pass, cookie),
                    OpenWithShopeeAccount: ov is { } o2 ? (ReadBoolIgnoreCase(o2, "OpenWithShopeeAccount") ?? true) : true,
                    KiotProxyKey: (ov is { } o3 ? ReadStringIgnoreCase(o3, "KiotProxyKey") : null) ?? string.Empty,
                    Region: (ov is { } o4 ? ReadStringIgnoreCase(o4, "Region") : null) ?? "random",
                    ProxyType: (ov is { } o5 ? ReadStringIgnoreCase(o5, "ProxyType") : null) ?? "http",
                    ManualProxy: (ov is { } o6 ? ReadStringIgnoreCase(o6, "ManualProxy") : null) ?? string.Empty,
                    RequireProxy: ov is { } o7 ? (ReadBoolIgnoreCase(o7, "RequireProxy") ?? true) : true,
                    Disabled: ov is { } o8 && (ReadBoolIgnoreCase(o8, "Disabled") ?? false),
                    LastError: ov is { } o9 ? ReadStringIgnoreCase(o9, "LastError") : null,
                    CaptchaUrl: ov is { } o10 ? ReadStringIgnoreCase(o10, "CaptchaUrl") : null,
                    LastUsedTick: ov is { } o11 ? (ReadLongIgnoreCase(o11, "LastUsedTick") ?? 0) : 0));
            }
        }

        using (var pcmd = conn.CreateCommand())
        {
            pcmd.CommandText = "SELECT Id, Address FROM Proxies ORDER BY rowid;";
            using var prd = pcmd.ExecuteReader();
            while (prd.Read())
            {
                var id = prd.IsDBNull(0) ? string.Empty : prd.GetString(0);
                var addr = prd.IsDBNull(1) ? string.Empty : prd.GetString(1).Trim();
                if (!string.Equals(id, "none", StringComparison.OrdinalIgnoreCase) && addr.Length > 0)
                {
                    proxiesOut.Add(addr);
                }
            }
        }
    }

    private static HarvestProxyPoolConfigDto ReadHarvestProxyPoolConfig(SqliteConnection conn, SqliteTransaction? tx)
    {
        var entriesRaw = GetAppSettingCore(conn, tx, SettingKeyHarvestProxyPoolEntriesJson);
        var region = ShopeeBuyerLoginParser.NormalizeRegion(GetAppSettingCore(conn, tx, SettingKeyHarvestProxyPoolRegion));
        var proxyType = ShopeeBuyerLoginParser.NormalizeProxyType(GetAppSettingCore(conn, tx, SettingKeyHarvestProxyPoolType));
        var overrideRaw = GetAppSettingCore(conn, tx, SettingKeyHarvestProxyPoolOverrideAccount);
        var overrideAccountProxy = overrideRaw is null || ParseBoolSetting(overrideRaw);

        List<string> entries;
        try
        {
            entries = string.IsNullOrWhiteSpace(entriesRaw)
                ? []
                : JsonSerializer.Deserialize<List<string>>(entriesRaw, SidecarJson.Options) ?? [];
        }
        catch (JsonException)
        {
            entries = [];
        }

        entries = entries.Where(e => !string.IsNullOrWhiteSpace(e)).Select(HarvestKiotProxyService.TrimInvisible).ToList();
        var parsed = HarvestKiotProxyService.ParseProxyPoolLines(entries, proxyType);

        return new HarvestProxyPoolConfigDto(
            Entries: entries,
            RawText: string.Join("\n", entries),
            Region: region,
            ProxyType: proxyType,
            OverrideAccountProxy: overrideAccountProxy,
            KiotCount: parsed.KiotCount,
            StaticCount: parsed.StaticCount,
            Warnings: parsed.Warnings);
    }

    private static List<HarvestBuyerAccountRow> ReadAllHarvestBuyerAccountRows(SqliteConnection conn, SqliteTransaction? tx)
    {
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            SELECT
                id, legacy_id, label, shopee_login, open_with_account,
                kiot_proxy_key, region, proxy_type, manual_proxy,
                require_proxy, disabled, last_error, captcha_url,
                last_used_tick, created_at, updated_at
            FROM harvest_accounts
            ORDER BY id ASC;
            """;
        var list = new List<HarvestBuyerAccountRow>();
        using var rd = cmd.ExecuteReader();
        while (rd.Read())
        {
            list.Add(ReadHarvestBuyerAccountRow(rd));
        }
        return list;
    }

    private static HarvestBuyerAccountRow? ReadHarvestBuyerAccountRowById(SqliteConnection conn, SqliteTransaction? tx, long id)
    {
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            SELECT
                id, legacy_id, label, shopee_login, open_with_account,
                kiot_proxy_key, region, proxy_type, manual_proxy,
                require_proxy, disabled, last_error, captcha_url,
                last_used_tick, created_at, updated_at
            FROM harvest_accounts
            WHERE id = @id
            LIMIT 1;
            """;
        cmd.Parameters.AddWithValue("@id", id);
        using var rd = cmd.ExecuteReader();
        return rd.Read() ? ReadHarvestBuyerAccountRow(rd) : null;
    }

    private static HarvestBuyerAccountRow ReadHarvestBuyerAccountRow(SqliteDataReader rd) => new(
        Id: rd.GetInt64(0),
        LegacyId: rd.IsDBNull(1) ? null : rd.GetString(1),
        Label: rd.GetString(2),
        ShopeeAccountLogin: rd.GetString(3),
        OpenWithShopeeAccount: rd.GetInt64(4) != 0,
        KiotProxyKey: rd.GetString(5),
        Region: ShopeeBuyerLoginParser.NormalizeRegion(rd.GetString(6)),
        ProxyType: ShopeeBuyerLoginParser.NormalizeProxyType(rd.GetString(7)),
        ManualProxy: rd.GetString(8),
        RequireProxy: rd.GetInt64(9) != 0,
        Disabled: rd.GetInt64(10) != 0,
        LastError: rd.IsDBNull(11) ? null : rd.GetString(11),
        CaptchaUrl: rd.IsDBNull(12) ? null : rd.GetString(12),
        LastUsedTick: rd.GetInt64(13),
        CreatedAt: rd.GetString(14),
        UpdatedAt: rd.GetString(15));

    private static HarvestBuyerAccountDto ToBuyerAccountDto(
        HarvestBuyerAccountRow row,
        IReadOnlyList<HarvestBuyerAccountRow> allRows,
        HarvestProxyPoolConfigDto pool)
    {
        var parsed = ShopeeBuyerLoginParser.ParseLoginLine(row.ShopeeAccountLogin, ShopeeLoginLineOptions.AllowMissingCookie);
        var username = parsed.Ok ? parsed.Username : ShopeeBuyerLoginParser.ExtractUsername(row.ShopeeAccountLogin);
        var hasPassword = parsed.Ok && !string.IsNullOrWhiteSpace(parsed.Password);
        var hasSpcF = parsed.Ok && !string.IsNullOrWhiteSpace(parsed.SpcF);
        var displayName = !string.IsNullOrWhiteSpace(row.Label)
            ? row.Label
            : (!string.IsNullOrWhiteSpace(username) ? username : $"Account {row.Id}");

        var ownSummary = HarvestKiotProxyService.BuildProxySummary(row.KiotProxyKey, row.ManualProxy, row.Region, row.ProxyType);
        var eff = HarvestKiotProxyService.ResolveEffectiveProxyEntry(row, allRows, pool);
        var effBase = HarvestKiotProxyService.BuildProxySummary(eff.KiotKey, eff.ManualProxy, eff.Region, eff.ProxyType);
        var effSummary = eff.FromPool ? $"{effBase} (kho chung)" : effBase;

        return new HarvestBuyerAccountDto(
            Id: row.Id,
            Label: row.Label,
            ShopeeAccountLogin: row.ShopeeAccountLogin,
            Username: username,
            DisplayName: displayName,
            HasPassword: hasPassword,
            HasSpcF: hasSpcF,
            OpenWithShopeeAccount: row.OpenWithShopeeAccount,
            KiotProxyKey: row.KiotProxyKey,
            Region: row.Region,
            ProxyType: row.ProxyType,
            ManualProxy: row.ManualProxy,
            RequireProxy: row.RequireProxy,
            OwnProxySummary: ownSummary,
            EffectiveProxySummary: effSummary,
            Disabled: row.Disabled,
            LastError: row.LastError,
            CaptchaUrl: row.CaptchaUrl,
            LastUsedTick: row.LastUsedTick,
            PartitionKey: $"persist:harvest-buyer-{row.Id}",
            CreatedAt: row.CreatedAt,
            UpdatedAt: row.UpdatedAt);
    }

    private static List<string> SplitNonEmptyLines(string? text)
    {
        if (string.IsNullOrEmpty(text)) return [];
        return text
            .Split(["\r\n", "\n", "\r"], StringSplitOptions.None)
            .Select(HarvestKiotProxyService.TrimInvisible)
            .Where(l => l.Length > 0)
            .ToList();
    }

    private static List<(int LineNumber, string Text)> SplitLinesWithNumber(string? text)
    {
        var result = new List<(int, string)>();
        if (string.IsNullOrEmpty(text)) return result;
        var lines = text.Split(["\r\n", "\n", "\r"], StringSplitOptions.None);
        for (var i = 0; i < lines.Length; i++)
        {
            var trimmed = HarvestKiotProxyService.TrimInvisible(lines[i]);
            if (trimmed.Length > 0)
            {
                result.Add((i + 1, trimmed));
            }
        }
        return result;
    }
}
