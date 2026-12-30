using System.Globalization;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Shopee.Sidecar.Marketing;

namespace Shopee.Sidecar.Data;

public sealed partial class SidecarDb
{
    public const string SettingKeyMktParallelCount = "mkt.parallelCount";
    public const string SettingKeyMktRestMinSeconds = "mkt.restMinSeconds";
    public const string SettingKeyMktRestMaxSeconds = "mkt.restMaxSeconds";
    public const string SettingKeyMktAutoScheduleEnabled = "mkt.autoScheduleEnabled";
    public const string SettingKeyMktAutoScheduleProfileIds = "mkt.autoScheduleProfileIds";

    private static void InitMarketingSchema(SqliteConnection conn)
    {
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            CREATE TABLE IF NOT EXISTS app_settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS marketing_configs (
                profile_id INTEGER PRIMARY KEY,
                tu_dong INTEGER NOT NULL DEFAULT 0,
                so_ngay INTEGER NOT NULL DEFAULT 3,
                phan_tram INTEGER NOT NULL DEFAULT 5,
                gio_bat_dau TEXT NOT NULL DEFAULT '09:30',
                gio_ket_thuc TEXT NOT NULL DEFAULT '10:30',
                lan_chay_cuoi TEXT NULL,
                lan_thu_tu_dong TEXT NULL,
                cfg_updated_at TEXT NULL,
                owner_machine TEXT NOT NULL DEFAULT '',
                combo_bat INTEGER NOT NULL DEFAULT 0,
                combo_gio_bat_dau TEXT NOT NULL DEFAULT '11:00',
                combo_gio_ket_thuc TEXT NOT NULL DEFAULT '12:00',
                combo_loai INTEGER NOT NULL DEFAULT 3,
                combo_mua_sl INTEGER NOT NULL DEFAULT 2,
                combo_giam INTEGER NOT NULL DEFAULT 2000,
                combo_gioi_han INTEGER NOT NULL DEFAULT 3,
                combo_lan_chay_cuoi TEXT NULL,
                combo_lan_thu_tu_dong TEXT NULL,
                flash_bat INTEGER NOT NULL DEFAULT 0,
                flash_lan_chay_cuoi TEXT NULL,
                flash_lan_thu_tu_dong TEXT NULL,
                flash_phan_tram_giam INTEGER NOT NULL DEFAULT 5,
                flash_so_luong_tham_gia INTEGER NOT NULL DEFAULT 10,
                flash_che_do INTEGER NOT NULL DEFAULT 0,
                chon_km INTEGER NOT NULL DEFAULT 1,
                chon_combo INTEGER NOT NULL DEFAULT 0,
                chon_flash INTEGER NOT NULL DEFAULT 0,
                auto_attempt_day TEXT NULL,
                auto_attempts_km INTEGER NOT NULL DEFAULT 0,
                auto_attempts_combo INTEGER NOT NULL DEFAULT 0,
                auto_attempts_flash INTEGER NOT NULL DEFAULT 0,
                FOREIGN KEY (profile_id) REFERENCES browser_profiles(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS marketing_shop_results (
                profile_id INTEGER NOT NULL,
                day_key TEXT NOT NULL,
                shop_key TEXT NOT NULL COLLATE NOCASE,
                loai INTEGER NOT NULL,
                shop_name TEXT NOT NULL DEFAULT '',
                shop_login TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT '',
                so_san_pham INTEGER NOT NULL DEFAULT 0,
                so_khung_da_tao INTEGER NOT NULL DEFAULT 0,
                so_tai_che INTEGER NOT NULL DEFAULT 0,
                da_tao INTEGER NOT NULL DEFAULT 0,
                bo_qua TEXT NULL,
                ngay_mai_khong_do INTEGER NOT NULL DEFAULT 0,
                loi TEXT NULL,
                canh_bao_json TEXT NOT NULL DEFAULT '[]',
                updated_at TEXT NOT NULL,
                PRIMARY KEY (profile_id, day_key, shop_key, loai),
                FOREIGN KEY (profile_id) REFERENCES browser_profiles(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS marketing_progress_km_combo (
                profile_id INTEGER NOT NULL,
                loai INTEGER NOT NULL,
                shop_key TEXT NOT NULL COLLATE NOCASE,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (profile_id, loai, shop_key),
                FOREIGN KEY (profile_id) REFERENCES browser_profiles(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS marketing_progress_flash (
                profile_id INTEGER NOT NULL,
                ngay_dich TEXT NOT NULL,
                shop_key TEXT NOT NULL COLLATE NOCASE,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (profile_id, ngay_dich, shop_key),
                FOREIGN KEY (profile_id) REFERENCES browser_profiles(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS marketing_progress_flash_meta (
                profile_id INTEGER NOT NULL,
                ngay_dich TEXT NOT NULL,
                so_shop_tung_thay INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (profile_id, ngay_dich),
                FOREIGN KEY (profile_id) REFERENCES browser_profiles(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS marketing_flash_sku_progress (
                profile_id INTEGER NOT NULL,
                shop_key TEXT NOT NULL COLLATE NOCASE,
                da_chay_item_ids_json TEXT NOT NULL DEFAULT '[]',
                updated_at TEXT NOT NULL,
                PRIMARY KEY (profile_id, shop_key),
                FOREIGN KEY (profile_id) REFERENCES browser_profiles(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_marketing_shop_results_day
                ON marketing_shop_results (profile_id, day_key);
            """;
        cmd.ExecuteNonQuery();
    }

    // ── app_settings helpers ──────────────────────────────────────────────────

    public string? GetAppSetting(string key)
    {
        if (string.IsNullOrWhiteSpace(key))
        {
            return null;
        }

        using var conn = OpenConnection();
        return GetAppSettingCore(conn, null, key.Trim());
    }

    public void SetAppSetting(string key, string value)
    {
        if (string.IsNullOrWhiteSpace(key))
        {
            throw new SidecarValidationException("Setting key must not be empty.");
        }

        using var conn = OpenConnection();
        SetAppSettingCore(conn, null, key.Trim(), value ?? string.Empty, UtcNowIso());
    }

    private static string? GetAppSettingCore(SqliteConnection conn, SqliteTransaction? tx, string key)
    {
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = "SELECT value FROM app_settings WHERE key = @key LIMIT 1;";
        cmd.Parameters.AddWithValue("@key", key);
        return cmd.ExecuteScalar() as string;
    }

    private static void SetAppSettingCore(SqliteConnection conn, SqliteTransaction? tx, string key, string value, string now)
    {
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            INSERT INTO app_settings (key, value, updated_at)
            VALUES (@key, @value, @now)
            ON CONFLICT(key) DO UPDATE SET
                value = excluded.value,
                updated_at = excluded.updated_at;
            """;
        cmd.Parameters.AddWithValue("@key", key);
        cmd.Parameters.AddWithValue("@value", value);
        cmd.Parameters.AddWithValue("@now", now);
        cmd.ExecuteNonQuery();
    }

    private static List<long> ParseProfileIdsJson(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw))
        {
            return [];
        }

        try
        {
            var parsed = JsonSerializer.Deserialize<List<long>>(raw);
            if (parsed is null || parsed.Count == 0)
            {
                return [];
            }

            return parsed
                .Where(id => id > 0)
                .Distinct()
                .OrderBy(id => id)
                .ToList();
        }
        catch (JsonException)
        {
            return [];
        }
    }

    public MktGlobalSettingsDto GetMarketingSettings()
    {
        using var conn = OpenConnection();
        var parallelRaw = GetAppSettingCore(conn, null, SettingKeyMktParallelCount);
        var restMinRaw = GetAppSettingCore(conn, null, SettingKeyMktRestMinSeconds);
        var restMaxRaw = GetAppSettingCore(conn, null, SettingKeyMktRestMaxSeconds);
        var autoRaw = GetAppSettingCore(conn, null, SettingKeyMktAutoScheduleEnabled);
        var autoProfileIds = ParseProfileIdsJson(GetAppSettingCore(conn, null, SettingKeyMktAutoScheduleProfileIds));

        var parallel = int.TryParse(parallelRaw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var p)
            ? Math.Clamp(p, 1, 4)
            : 1;
        var restMin = int.TryParse(restMinRaw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var minS)
            ? Math.Max(0, minS)
            : 180;
        var restMax = int.TryParse(restMaxRaw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var maxS)
            ? Math.Max(restMin, maxS)
            : Math.Max(restMin, 300);
        var autoEnabled = string.Equals(autoRaw, "1", StringComparison.Ordinal)
                          || string.Equals(autoRaw, "true", StringComparison.OrdinalIgnoreCase);

        return new MktGlobalSettingsDto(
            ParallelCount: parallel,
            RestMinSeconds: restMin,
            RestMaxSeconds: restMax,
            AutoScheduleEnabled: autoEnabled,
            AutoScheduleProfileIds: autoProfileIds);
    }

    public MktGlobalSettingsDto SaveMarketingSettings(MktGlobalSettingsDto input)
    {
        ArgumentNullException.ThrowIfNull(input);

        var parallel = Math.Clamp(input.ParallelCount, 1, 4);
        var restMin = Math.Max(0, input.RestMinSeconds);
        var restMax = Math.Max(restMin, input.RestMaxSeconds);
        var autoEnabled = input.AutoScheduleEnabled;
        var now = UtcNowIso();

        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();
        SetAppSettingCore(conn, tx, SettingKeyMktParallelCount, parallel.ToString(CultureInfo.InvariantCulture), now);
        SetAppSettingCore(conn, tx, SettingKeyMktRestMinSeconds, restMin.ToString(CultureInfo.InvariantCulture), now);
        SetAppSettingCore(conn, tx, SettingKeyMktRestMaxSeconds, restMax.ToString(CultureInfo.InvariantCulture), now);
        SetAppSettingCore(conn, tx, SettingKeyMktAutoScheduleEnabled, autoEnabled ? "1" : "0", now);

        List<long> effectiveProfileIds;
        if (input.AutoScheduleProfileIds is not null)
        {
            effectiveProfileIds = input.AutoScheduleProfileIds
                .Where(id => id > 0)
                .Distinct()
                .OrderBy(id => id)
                .ToList();
            SetAppSettingCore(
                conn,
                tx,
                SettingKeyMktAutoScheduleProfileIds,
                JsonSerializer.Serialize(effectiveProfileIds),
                now);
        }
        else
        {
            effectiveProfileIds = ParseProfileIdsJson(
                GetAppSettingCore(conn, tx, SettingKeyMktAutoScheduleProfileIds));
        }

        tx.Commit();

        return new MktGlobalSettingsDto(parallel, restMin, restMax, autoEnabled, effectiveProfileIds);
    }

    // ── Marketing profiles & import ───────────────────────────────────────────

    public List<MktProfileSummaryDto> ListMarketingProfiles()
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT
                p.id, p.name, p.lane, p.login_type, p.subaccount_user, p.proxy_url, p.notes,
                p.created_at, p.updated_at,
                (SELECT COUNT(*) FROM discovered_shops s WHERE s.profile_id = p.id) AS shop_count,
                c.tu_dong, c.so_ngay, c.phan_tram, c.gio_bat_dau, c.gio_ket_thuc,
                c.lan_chay_cuoi, c.lan_thu_tu_dong, c.cfg_updated_at,
                c.combo_bat, c.combo_gio_bat_dau, c.combo_gio_ket_thuc, c.combo_loai,
                c.combo_mua_sl, c.combo_giam, c.combo_gioi_han,
                c.combo_lan_chay_cuoi, c.combo_lan_thu_tu_dong,
                c.flash_bat, c.flash_lan_chay_cuoi, c.flash_lan_thu_tu_dong,
                c.flash_phan_tram_giam, c.flash_so_luong_tham_gia, c.flash_che_do,
                c.chon_km, c.chon_combo, c.chon_flash,
                c.auto_attempt_day, c.auto_attempts_km, c.auto_attempts_combo, c.auto_attempts_flash
            FROM browser_profiles p
            LEFT JOIN marketing_configs c ON c.profile_id = p.id
            ORDER BY p.id ASC;
            """;

        var list = new List<MktProfileSummaryDto>();
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            var id = reader.GetInt64(0);
            var cfg = reader.IsDBNull(10) ? KmConfig.MacDinh(id) : ReadKmConfigRow(id, reader, startCol: 10);
            list.Add(new MktProfileSummaryDto(
                ProfileId: id,
                Name: reader.GetString(1),
                Lane: reader.GetString(2),
                LoginType: reader.GetString(3),
                SubaccountUser: reader.IsDBNull(4) ? null : reader.GetString(4),
                ProxyUrl: reader.IsDBNull(5) ? null : reader.GetString(5),
                Notes: reader.IsDBNull(6) ? null : reader.GetString(6),
                PartitionKey: $"persist:profile-{id}-marketing",
                ShopCount: reader.GetInt32(9),
                Config: cfg,
                CreatedAt: reader.GetString(7),
                UpdatedAt: reader.GetString(8)));
        }

        return list;
    }

    /// <summary>
    /// Idempotent compatibility endpoint on unified accounts: ensures every browser profile has a
    /// <c>marketing_configs</c> row without cloning or duplicating profile rows.
    /// </summary>
    public MktImportProfilesResultDto ImportMarketingProfiles()
    {
        using (var conn = OpenConnection())
        using (var cmd = conn.CreateCommand())
        {
            cmd.CommandText = "INSERT OR IGNORE INTO marketing_configs (profile_id) SELECT id FROM browser_profiles;";
            cmd.ExecuteNonQuery();
        }

        var profiles = ListMarketingProfiles();
        return new MktImportProfilesResultDto(0, profiles.Count, profiles);
    }

    public int CopyShopsFromMatchingSubaccount(long targetProfileId, string subaccountUser)
    {
        if (targetProfileId <= 0)
        {
            throw new SidecarValidationException("targetProfileId must be greater than 0.");
        }

        if (string.IsNullOrWhiteSpace(subaccountUser))
        {
            return 0;
        }

        using var conn = OpenConnection();
        EnsureProfileExists(conn, targetProfileId);

        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            INSERT OR IGNORE INTO discovered_shops (
                profile_id, row_key, shop_id, shop_name, shop_login,
                last_seen_at, last_sync_at, live_count, draft_count, violation_count, reviewing_count
            )
            SELECT
                @targetProfileId, ds.row_key, ds.shop_id, ds.shop_name, ds.shop_login,
                ds.last_seen_at, ds.last_sync_at, ds.live_count, ds.draft_count, ds.violation_count, ds.reviewing_count
            FROM discovered_shops ds
            INNER JOIN browser_profiles bp ON bp.id = ds.profile_id
            WHERE bp.id <> @targetProfileId
              AND bp.subaccount_user IS NOT NULL
              AND LOWER(TRIM(bp.subaccount_user)) = LOWER(TRIM(@subUser));
            """;
        cmd.Parameters.AddWithValue("@targetProfileId", targetProfileId);
        cmd.Parameters.AddWithValue("@subUser", subaccountUser.Trim());
        return cmd.ExecuteNonQuery();
    }

    // ── marketing_configs ─────────────────────────────────────────────────────

    public KmConfig GetMarketingConfig(long profileId)
    {
        if (profileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        using var conn = OpenConnection();
        EnsureProfileExists(conn, profileId);

        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT
                tu_dong, so_ngay, phan_tram, gio_bat_dau, gio_ket_thuc,
                lan_chay_cuoi, lan_thu_tu_dong, cfg_updated_at,
                combo_bat, combo_gio_bat_dau, combo_gio_ket_thuc, combo_loai,
                combo_mua_sl, combo_giam, combo_gioi_han,
                combo_lan_chay_cuoi, combo_lan_thu_tu_dong,
                flash_bat, flash_lan_chay_cuoi, flash_lan_thu_tu_dong,
                flash_phan_tram_giam, flash_so_luong_tham_gia, flash_che_do,
                chon_km, chon_combo, chon_flash,
                auto_attempt_day, auto_attempts_km, auto_attempts_combo, auto_attempts_flash
            FROM marketing_configs
            WHERE profile_id = @id;
            """;
        cmd.Parameters.AddWithValue("@id", profileId);

        using var r = cmd.ExecuteReader();
        return r.Read() ? ReadKmConfigRow(profileId, r, startCol: 0) : KmConfig.MacDinh(profileId);
    }

    public Dictionary<long, KmConfig> GetAllMarketingConfigsRaw()
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT
                profile_id,
                tu_dong, so_ngay, phan_tram, gio_bat_dau, gio_ket_thuc,
                lan_chay_cuoi, lan_thu_tu_dong, cfg_updated_at,
                combo_bat, combo_gio_bat_dau, combo_gio_ket_thuc, combo_loai,
                combo_mua_sl, combo_giam, combo_gioi_han,
                combo_lan_chay_cuoi, combo_lan_thu_tu_dong,
                flash_bat, flash_lan_chay_cuoi, flash_lan_thu_tu_dong,
                flash_phan_tram_giam, flash_so_luong_tham_gia, flash_che_do,
                chon_km, chon_combo, chon_flash,
                auto_attempt_day, auto_attempts_km, auto_attempts_combo, auto_attempts_flash
            FROM marketing_configs;
            """;

        var map = new Dictionary<long, KmConfig>();
        using var r = cmd.ExecuteReader();
        while (r.Read())
        {
            var id = r.GetInt64(0);
            map[id] = ReadKmConfigRow(id, r, startCol: 1);
        }

        return map;
    }

    public void SaveMarketingConfig(KmConfig cf)
    {
        ArgumentNullException.ThrowIfNull(cf);
        if (cf.ProfileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        RunWriteWithRetry(() =>
        {
            using var conn = OpenConnection();
            using var tx = conn.BeginTransaction();
            EnsureProfileExists(conn, cf.ProfileId, tx);
            UpsertMarketingConfigCore(conn, tx, cf);
            tx.Commit();
            return 0;
        });
    }

    /// <summary>
    /// Updates only form and schedule columns for a profile, leaving milestones
    /// (<c>lan_chay_cuoi</c>, <c>lan_thu_tu_dong</c>, <c>combo_lan_*</c>, <c>flash_lan_*</c>)
    /// and daily auto-attempt counters (<c>auto_attempt_day</c>, <c>auto_attempts_*</c>) untouched.
    /// </summary>
    public void SaveMarketingFormConfig(KmConfig cf)
    {
        ArgumentNullException.ThrowIfNull(cf);
        if (cf.ProfileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        RunWriteWithRetry(() =>
        {
            using var conn = OpenConnection();
            using var tx = conn.BeginTransaction();
            EnsureProfileExists(conn, cf.ProfileId, tx);

            using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = """
                INSERT INTO marketing_configs (
                    profile_id, tu_dong, so_ngay, phan_tram, gio_bat_dau, gio_ket_thuc,
                    cfg_updated_at,
                    combo_bat, combo_gio_bat_dau, combo_gio_ket_thuc, combo_loai,
                    combo_mua_sl, combo_giam, combo_gioi_han,
                    flash_bat, flash_phan_tram_giam, flash_so_luong_tham_gia, flash_che_do,
                    chon_km, chon_combo, chon_flash
                )
                VALUES (
                    @id, @td, @sn, @pt, @gb, @gk,
                    @cua,
                    @cbat, @cgb, @cgk, @cloai,
                    @cmua, @cgiam, @cgh,
                    @fbat, @fptg, @fsltg, @fcd,
                    @ckm, @ccombo, @cflash
                )
                ON CONFLICT(profile_id) DO UPDATE SET
                    tu_dong = excluded.tu_dong,
                    so_ngay = excluded.so_ngay,
                    phan_tram = excluded.phan_tram,
                    gio_bat_dau = excluded.gio_bat_dau,
                    gio_ket_thuc = excluded.gio_ket_thuc,
                    cfg_updated_at = excluded.cfg_updated_at,
                    combo_bat = excluded.combo_bat,
                    combo_gio_bat_dau = excluded.combo_gio_bat_dau,
                    combo_gio_ket_thuc = excluded.combo_gio_ket_thuc,
                    combo_loai = excluded.combo_loai,
                    combo_mua_sl = excluded.combo_mua_sl,
                    combo_giam = excluded.combo_giam,
                    combo_gioi_han = excluded.combo_gioi_han,
                    flash_bat = excluded.flash_bat,
                    flash_phan_tram_giam = excluded.flash_phan_tram_giam,
                    flash_so_luong_tham_gia = excluded.flash_so_luong_tham_gia,
                    flash_che_do = excluded.flash_che_do,
                    chon_km = excluded.chon_km,
                    chon_combo = excluded.chon_combo,
                    chon_flash = excluded.chon_flash;
                """;
            cmd.Parameters.AddWithValue("@id", cf.ProfileId);
            cmd.Parameters.AddWithValue("@td", cf.TuDong ? 1 : 0);
            cmd.Parameters.AddWithValue("@sn", KmConfig.NormalizeSoNgay(cf.SoNgay));
            cmd.Parameters.AddWithValue("@pt", cf.PhanTram);
            cmd.Parameters.AddWithValue("@gb", cf.GioBatDau ?? KmConfig.MacDinhGioBatDau);
            cmd.Parameters.AddWithValue("@gk", cf.GioKetThuc ?? KmConfig.MacDinhGioKetThuc);
            cmd.Parameters.AddWithValue("@cua", DbValue(FormatMoc(cf.CfgUpdatedAt)));
            cmd.Parameters.AddWithValue("@cbat", cf.ComboBat ? 1 : 0);
            cmd.Parameters.AddWithValue("@cgb", cf.ComboGioBatDau ?? KmConfig.MacDinhComboGioBatDau);
            cmd.Parameters.AddWithValue("@cgk", cf.ComboGioKetThuc ?? KmConfig.MacDinhComboGioKetThuc);
            cmd.Parameters.AddWithValue("@cloai", cf.ComboLoai);
            cmd.Parameters.AddWithValue("@cmua", cf.ComboMuaSl);
            cmd.Parameters.AddWithValue("@cgiam", cf.ComboGiam);
            cmd.Parameters.AddWithValue("@cgh", cf.ComboGioiHan);
            cmd.Parameters.AddWithValue("@fbat", cf.FlashBat ? 1 : 0);
            cmd.Parameters.AddWithValue("@fptg", cf.FlashPhanTramGiam);
            cmd.Parameters.AddWithValue("@fsltg", cf.FlashSoLuongThamGia);
            cmd.Parameters.AddWithValue("@fcd", KmConfig.NormalizeFlashCheDo(cf.FlashCheDo));
            cmd.Parameters.AddWithValue("@ckm", cf.ChonKm ? 1 : 0);
            cmd.Parameters.AddWithValue("@ccombo", cf.ChonCombo ? 1 : 0);
            cmd.Parameters.AddWithValue("@cflash", cf.ChonFlash ? 1 : 0);
            cmd.ExecuteNonQuery();

            tx.Commit();
            return 0;
        });
    }

    private static void UpsertMarketingConfigCore(SqliteConnection conn, SqliteTransaction? tx, KmConfig cf)
    {
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            INSERT INTO marketing_configs (
                profile_id, tu_dong, so_ngay, phan_tram, gio_bat_dau, gio_ket_thuc,
                lan_chay_cuoi, lan_thu_tu_dong, cfg_updated_at,
                combo_bat, combo_gio_bat_dau, combo_gio_ket_thuc, combo_loai,
                combo_mua_sl, combo_giam, combo_gioi_han,
                combo_lan_chay_cuoi, combo_lan_thu_tu_dong,
                flash_bat, flash_lan_chay_cuoi, flash_lan_thu_tu_dong,
                flash_phan_tram_giam, flash_so_luong_tham_gia, flash_che_do,
                chon_km, chon_combo, chon_flash,
                auto_attempt_day, auto_attempts_km, auto_attempts_combo, auto_attempts_flash
            )
            VALUES (
                @id, @td, @sn, @pt, @gb, @gk,
                @lc, @ltd, @cua,
                @cbat, @cgb, @cgk, @cloai,
                @cmua, @cgiam, @cgh,
                @clc, @cltd,
                @fbat, @flc, @fltd,
                @fptg, @fsltg, @fcd,
                @ckm, @ccombo, @cflash,
                @aDay, @aKm, @aCombo, @aFlash
            )
            ON CONFLICT(profile_id) DO UPDATE SET
                tu_dong = excluded.tu_dong,
                so_ngay = excluded.so_ngay,
                phan_tram = excluded.phan_tram,
                gio_bat_dau = excluded.gio_bat_dau,
                gio_ket_thuc = excluded.gio_ket_thuc,
                lan_chay_cuoi = excluded.lan_chay_cuoi,
                lan_thu_tu_dong = excluded.lan_thu_tu_dong,
                cfg_updated_at = excluded.cfg_updated_at,
                combo_bat = excluded.combo_bat,
                combo_gio_bat_dau = excluded.combo_gio_bat_dau,
                combo_gio_ket_thuc = excluded.combo_gio_ket_thuc,
                combo_loai = excluded.combo_loai,
                combo_mua_sl = excluded.combo_mua_sl,
                combo_giam = excluded.combo_giam,
                combo_gioi_han = excluded.combo_gioi_han,
                combo_lan_chay_cuoi = excluded.combo_lan_chay_cuoi,
                combo_lan_thu_tu_dong = excluded.combo_lan_thu_tu_dong,
                flash_bat = excluded.flash_bat,
                flash_lan_chay_cuoi = excluded.flash_lan_chay_cuoi,
                flash_lan_thu_tu_dong = excluded.flash_lan_thu_tu_dong,
                flash_phan_tram_giam = excluded.flash_phan_tram_giam,
                flash_so_luong_tham_gia = excluded.flash_so_luong_tham_gia,
                flash_che_do = excluded.flash_che_do,
                chon_km = excluded.chon_km,
                chon_combo = excluded.chon_combo,
                chon_flash = excluded.chon_flash,
                auto_attempt_day = excluded.auto_attempt_day,
                auto_attempts_km = excluded.auto_attempts_km,
                auto_attempts_combo = excluded.auto_attempts_combo,
                auto_attempts_flash = excluded.auto_attempts_flash;
            """;

        cmd.Parameters.AddWithValue("@id", cf.ProfileId);
        cmd.Parameters.AddWithValue("@td", cf.TuDong ? 1 : 0);
        cmd.Parameters.AddWithValue("@sn", KmConfig.NormalizeSoNgay(cf.SoNgay));
        cmd.Parameters.AddWithValue("@pt", cf.PhanTram);
        cmd.Parameters.AddWithValue("@gb", cf.GioBatDau ?? KmConfig.MacDinhGioBatDau);
        cmd.Parameters.AddWithValue("@gk", cf.GioKetThuc ?? KmConfig.MacDinhGioKetThuc);
        cmd.Parameters.AddWithValue("@lc", DbValue(FormatMoc(cf.LanChayCuoi)));
        cmd.Parameters.AddWithValue("@ltd", DbValue(FormatMoc(cf.LanThuTuDong)));
        cmd.Parameters.AddWithValue("@cua", DbValue(FormatMoc(cf.CfgUpdatedAt)));
        cmd.Parameters.AddWithValue("@cbat", cf.ComboBat ? 1 : 0);
        cmd.Parameters.AddWithValue("@cgb", cf.ComboGioBatDau ?? KmConfig.MacDinhComboGioBatDau);
        cmd.Parameters.AddWithValue("@cgk", cf.ComboGioKetThuc ?? KmConfig.MacDinhComboGioKetThuc);
        cmd.Parameters.AddWithValue("@cloai", cf.ComboLoai);
        cmd.Parameters.AddWithValue("@cmua", cf.ComboMuaSl);
        cmd.Parameters.AddWithValue("@cgiam", cf.ComboGiam);
        cmd.Parameters.AddWithValue("@cgh", cf.ComboGioiHan);
        cmd.Parameters.AddWithValue("@clc", DbValue(FormatMoc(cf.ComboLanChayCuoi)));
        cmd.Parameters.AddWithValue("@cltd", DbValue(FormatMoc(cf.ComboLanThuTuDong)));
        cmd.Parameters.AddWithValue("@fbat", cf.FlashBat ? 1 : 0);
        cmd.Parameters.AddWithValue("@flc", DbValue(FormatMoc(cf.FlashLanChayCuoi)));
        cmd.Parameters.AddWithValue("@fltd", DbValue(FormatMoc(cf.FlashLanThuTuDong)));
        cmd.Parameters.AddWithValue("@fptg", cf.FlashPhanTramGiam);
        cmd.Parameters.AddWithValue("@fsltg", cf.FlashSoLuongThamGia);
        cmd.Parameters.AddWithValue("@fcd", KmConfig.NormalizeFlashCheDo(cf.FlashCheDo));
        cmd.Parameters.AddWithValue("@ckm", cf.ChonKm ? 1 : 0);
        cmd.Parameters.AddWithValue("@ccombo", cf.ChonCombo ? 1 : 0);
        cmd.Parameters.AddWithValue("@cflash", cf.ChonFlash ? 1 : 0);
        cmd.Parameters.AddWithValue("@aDay", DbValue(NullIfEmpty(cf.AutoAttemptDay)));
        cmd.Parameters.AddWithValue("@aKm", Math.Max(0, cf.AutoAttemptsKm));
        cmd.Parameters.AddWithValue("@aCombo", Math.Max(0, cf.AutoAttemptsCombo));
        cmd.Parameters.AddWithValue("@aFlash", Math.Max(0, cf.AutoAttemptsFlash));
        cmd.ExecuteNonQuery();
    }

    /// <summary>
    /// Atomically advances only the auto-attempt timestamp column for <paramref name="loai"/>.
    /// Never rolls back, never modifies config columns, and never creates orphan rows.
    /// </summary>
    public bool CapNhatMocThuTuDong(long profileId, LoaiChuongTrinh loai, DateTime moc)
    {
        var col = loai switch
        {
            LoaiChuongTrinh.ChuongTrinhShop => "lan_thu_tu_dong",
            LoaiChuongTrinh.Combo => "combo_lan_thu_tu_dong",
            LoaiChuongTrinh.FlashSale => "flash_lan_thu_tu_dong",
            _ => throw new ArgumentOutOfRangeException(nameof(loai), loai, "Loại chương trình không biết."),
        };

        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction(deferred: false);

        string? raw;
        using (var sel = conn.CreateCommand())
        {
            sel.Transaction = tx;
            sel.CommandText = $"SELECT {col} FROM marketing_configs WHERE profile_id = @id;";
            sel.Parameters.AddWithValue("@id", profileId);
            var val = sel.ExecuteScalar();
            if (val is null)
            {
                tx.Rollback();
                return false;
            }

            raw = val is DBNull ? null : val as string;
        }

        if (raw is not null && ParseMoc(raw) is DateTime existing && moc <= existing)
        {
            tx.Rollback();
            return false;
        }

        using (var upd = conn.CreateCommand())
        {
            upd.Transaction = tx;
            upd.CommandText = $"UPDATE marketing_configs SET {col} = @val WHERE profile_id = @id;";
            upd.Parameters.AddWithValue("@val", FormatMoc(moc)!);
            upd.Parameters.AddWithValue("@id", profileId);
            upd.ExecuteNonQuery();
        }

        tx.Commit();
        return true;
    }

    /// <summary>
    /// Atomically checks daily cap + 30m retry gap, advances the attempt timestamp, and increments
    /// the daily attempt counter for <paramref name="loai"/>. Returns <c>(false, currentCount)</c>
    /// when capped, already claimed too recently, or row missing.
    /// </summary>
    public (bool Claimed, int AttemptsToday) TryClaimAutoAttempt(
        long profileId, LoaiChuongTrinh loai, DateTime nowLocal, int dailyCap)
    {
        var (tsCol, cntCol) = loai switch
        {
            LoaiChuongTrinh.ChuongTrinhShop => ("lan_thu_tu_dong", "auto_attempts_km"),
            LoaiChuongTrinh.Combo => ("combo_lan_thu_tu_dong", "auto_attempts_combo"),
            LoaiChuongTrinh.FlashSale => ("flash_lan_thu_tu_dong", "auto_attempts_flash"),
            _ => throw new ArgumentOutOfRangeException(nameof(loai), loai, "Loại chương trình không biết."),
        };

        var todayKey = nowLocal.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);

        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction(deferred: false);

        string? rawTs;
        string? attemptDay;
        int attemptsKm;
        int attemptsCombo;
        int attemptsFlash;

        using (var sel = conn.CreateCommand())
        {
            sel.Transaction = tx;
            sel.CommandText = $"""
                SELECT {tsCol}, auto_attempt_day, auto_attempts_km, auto_attempts_combo, auto_attempts_flash
                FROM marketing_configs
                WHERE profile_id = @id;
                """;
            sel.Parameters.AddWithValue("@id", profileId);
            using var r = sel.ExecuteReader();
            if (!r.Read())
            {
                tx.Rollback();
                return (false, 0);
            }

            rawTs = r.IsDBNull(0) ? null : r.GetString(0);
            attemptDay = r.IsDBNull(1) ? null : r.GetString(1);
            attemptsKm = r.IsDBNull(2) ? 0 : r.GetInt32(2);
            attemptsCombo = r.IsDBNull(3) ? 0 : r.GetInt32(3);
            attemptsFlash = r.IsDBNull(4) ? 0 : r.GetInt32(4);
        }

        var isSameDay = string.Equals(attemptDay, todayKey, StringComparison.Ordinal);
        if (!isSameDay)
        {
            attemptsKm = 0;
            attemptsCombo = 0;
            attemptsFlash = 0;
        }

        var curCount = loai switch
        {
            LoaiChuongTrinh.ChuongTrinhShop => attemptsKm,
            LoaiChuongTrinh.Combo => attemptsCombo,
            LoaiChuongTrinh.FlashSale => attemptsFlash,
            _ => 0,
        };

        if (curCount >= dailyCap)
        {
            tx.Rollback();
            return (false, curCount);
        }

        if (rawTs is not null && ParseMoc(rawTs) is DateTime prevTs)
        {
            if (nowLocal <= prevTs || (nowLocal - prevTs).TotalMinutes < KmLichTuDong.PhutGianCachThu)
            {
                tx.Rollback();
                return (false, curCount);
            }
        }

        var nextCount = curCount + 1;
        using (var upd = conn.CreateCommand())
        {
            upd.Transaction = tx;
            if (isSameDay)
            {
                upd.CommandText = $"""
                    UPDATE marketing_configs
                    SET {tsCol} = @val,
                        {cntCol} = @next
                    WHERE profile_id = @id;
                    """;
            }
            else
            {
                upd.CommandText = $"""
                    UPDATE marketing_configs
                    SET {tsCol} = @val,
                        auto_attempt_day = @day,
                        auto_attempts_km = 0,
                        auto_attempts_combo = 0,
                        auto_attempts_flash = 0
                    WHERE profile_id = @id;
                    UPDATE marketing_configs
                    SET {cntCol} = @next
                    WHERE profile_id = @id;
                    """;
                upd.Parameters.AddWithValue("@day", todayKey);
            }

            upd.Parameters.AddWithValue("@val", FormatMoc(nowLocal)!);
            upd.Parameters.AddWithValue("@next", nextCount);
            upd.Parameters.AddWithValue("@id", profileId);
            upd.ExecuteNonQuery();
        }

        tx.Commit();
        return (true, nextCount);
    }

    public DateTime? AdvanceMarketingMilestone(long profileId, LoaiChuongTrinh loai, DateTime moc)
    {
        var col = loai switch
        {
            LoaiChuongTrinh.ChuongTrinhShop => "lan_chay_cuoi",
            LoaiChuongTrinh.Combo => "combo_lan_chay_cuoi",
            LoaiChuongTrinh.FlashSale => "flash_lan_chay_cuoi",
            _ => throw new ArgumentOutOfRangeException(nameof(loai), loai, "Loại chương trình không biết."),
        };

        using var conn = OpenConnection();
        EnsureProfileExists(conn, profileId);

        using var tx = conn.BeginTransaction(deferred: false);
        using (var ensureRow = conn.CreateCommand())
        {
            ensureRow.Transaction = tx;
            ensureRow.CommandText = "INSERT OR IGNORE INTO marketing_configs (profile_id) VALUES (@id);";
            ensureRow.Parameters.AddWithValue("@id", profileId);
            ensureRow.ExecuteNonQuery();
        }

        DateTime? existing = null;
        using (var sel = conn.CreateCommand())
        {
            sel.Transaction = tx;
            sel.CommandText = $"SELECT {col} FROM marketing_configs WHERE profile_id = @id;";
            sel.Parameters.AddWithValue("@id", profileId);
            if (sel.ExecuteScalar() is string raw)
            {
                existing = ParseMoc(raw);
            }
        }

        var chosen = existing is DateTime cur && cur > moc ? cur : moc;
        using (var upd = conn.CreateCommand())
        {
            upd.Transaction = tx;
            upd.CommandText = $"UPDATE marketing_configs SET {col} = @val WHERE profile_id = @id;";
            upd.Parameters.AddWithValue("@val", FormatMoc(chosen)!);
            upd.Parameters.AddWithValue("@id", profileId);
            upd.ExecuteNonQuery();
        }

        tx.Commit();
        return chosen;
    }

    // ── marketing_shop_results ────────────────────────────────────────────────

    public void UpsertMarketingShopResult(
        long profileId,
        string dayKey,
        string shopKey,
        LoaiChuongTrinh loai,
        string shopName,
        string shopLogin,
        string status,
        int soSanPham,
        int soKhungDaTao,
        int soTaiChe,
        bool daTao,
        string? boQua,
        bool ngayMaiKhongDo,
        string? loi,
        IReadOnlyList<string>? canhBao)
    {
        var normShopKey = shopKey.Trim();
        var canhBaoJson = JsonSerializer.Serialize(
            (canhBao ?? Array.Empty<string>()).Where(s => !string.IsNullOrWhiteSpace(s)).ToList(),
            SidecarJson.Options);
        var now = UtcNowIso();

        using var conn = OpenConnection();
        EnsureProfileExists(conn, profileId);

        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            INSERT INTO marketing_shop_results (
                profile_id, day_key, shop_key, loai,
                shop_name, shop_login, status,
                so_san_pham, so_khung_da_tao, so_tai_che,
                da_tao, bo_qua, ngay_mai_khong_do, loi, canh_bao_json, updated_at
            )
            VALUES (
                @profileId, @dayKey, @shopKey, @loai,
                @shopName, @shopLogin, @status,
                @soSp, @soKhung, @soTaiChe,
                @daTao, @boQua, @ngayMaiKhongDo, @loi, @canhBaoJson, @now
            )
            ON CONFLICT(profile_id, day_key, shop_key, loai) DO UPDATE SET
                shop_name = COALESCE(NULLIF(excluded.shop_name, ''), marketing_shop_results.shop_name),
                shop_login = COALESCE(NULLIF(excluded.shop_login, ''), marketing_shop_results.shop_login),
                status = excluded.status,
                so_san_pham = excluded.so_san_pham,
                so_khung_da_tao = excluded.so_khung_da_tao,
                so_tai_che = excluded.so_tai_che,
                da_tao = excluded.da_tao,
                bo_qua = excluded.bo_qua,
                ngay_mai_khong_do = excluded.ngay_mai_khong_do,
                loi = excluded.loi,
                canh_bao_json = excluded.canh_bao_json,
                updated_at = excluded.updated_at;
            """;
        cmd.Parameters.AddWithValue("@profileId", profileId);
        cmd.Parameters.AddWithValue("@dayKey", dayKey.Trim());
        cmd.Parameters.AddWithValue("@shopKey", normShopKey);
        cmd.Parameters.AddWithValue("@loai", (int)loai);
        cmd.Parameters.AddWithValue("@shopName", shopName ?? string.Empty);
        cmd.Parameters.AddWithValue("@shopLogin", shopLogin ?? string.Empty);
        cmd.Parameters.AddWithValue("@status", status ?? string.Empty);
        cmd.Parameters.AddWithValue("@soSp", Math.Max(0, soSanPham));
        cmd.Parameters.AddWithValue("@soKhung", Math.Max(0, soKhungDaTao));
        cmd.Parameters.AddWithValue("@soTaiChe", Math.Max(0, soTaiChe));
        cmd.Parameters.AddWithValue("@daTao", daTao ? 1 : 0);
        cmd.Parameters.AddWithValue("@boQua", DbValue(NullIfEmpty(boQua)));
        cmd.Parameters.AddWithValue("@ngayMaiKhongDo", ngayMaiKhongDo ? 1 : 0);
        cmd.Parameters.AddWithValue("@loi", DbValue(NullIfEmpty(loi)));
        cmd.Parameters.AddWithValue("@canhBaoJson", canhBaoJson);
        cmd.Parameters.AddWithValue("@now", now);
        cmd.ExecuteNonQuery();
    }

    internal List<(string ShopKey, string ShopName, string ShopLogin, LoaiChuongTrinh Loai, MktProgramCellDto Cell)>
        GetMarketingShopResultsByDayRaw(long profileId, string dayKey)
    {
        using var conn = OpenConnection();
        EnsureProfileExists(conn, profileId);

        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT
                shop_key, loai, shop_name, shop_login, status,
                so_san_pham, so_khung_da_tao, so_tai_che,
                da_tao, bo_qua, ngay_mai_khong_do, loi, canh_bao_json, updated_at
            FROM marketing_shop_results
            WHERE profile_id = @profileId AND day_key = @dayKey
            ORDER BY shop_key ASC, loai ASC;
            """;
        cmd.Parameters.AddWithValue("@profileId", profileId);
        cmd.Parameters.AddWithValue("@dayKey", dayKey.Trim());

        var rows = new List<(string, string, string, LoaiChuongTrinh, MktProgramCellDto)>();
        using var r = cmd.ExecuteReader();
        while (r.Read())
        {
            var canhBaoJson = r.IsDBNull(12) ? "[]" : r.GetString(12);
            List<string> canhBao;
            try
            {
                canhBao = JsonSerializer.Deserialize<List<string>>(canhBaoJson, SidecarJson.Options) ?? [];
            }
            catch (JsonException)
            {
                canhBao = [];
            }

            var cell = new MktProgramCellDto(
                Status: r.IsDBNull(4) ? string.Empty : r.GetString(4),
                SoSanPham: r.GetInt32(5),
                SoKhungDaTao: r.GetInt32(6),
                SoTaiChe: r.GetInt32(7),
                DaTao: r.GetInt32(8) != 0,
                BoQua: r.IsDBNull(9) ? null : r.GetString(9),
                NgayMaiKhongDo: r.GetInt32(10) != 0,
                Loi: r.IsDBNull(11) ? null : r.GetString(11),
                CanhBao: canhBao,
                UpdatedAt: r.GetString(13));

            rows.Add((
                r.GetString(0),
                r.IsDBNull(2) ? string.Empty : r.GetString(2),
                r.IsDBNull(3) ? string.Empty : r.GetString(3),
                (LoaiChuongTrinh)r.GetInt32(1),
                cell));
        }

        return rows;
    }

    // ── Progress stores (KM/Combo, Flash, Flash SKU) ──────────────────────────

    public HashSet<string> GetDoneShopsKmCombo(long profileId, LoaiChuongTrinh loai)
    {
        var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT shop_key
            FROM marketing_progress_km_combo
            WHERE profile_id = @profileId AND loai = @loai;
            """;
        cmd.Parameters.AddWithValue("@profileId", profileId);
        cmd.Parameters.AddWithValue("@loai", (int)loai);
        using var r = cmd.ExecuteReader();
        while (r.Read())
        {
            var key = r.GetString(0).Trim();
            if (key.Length > 0)
            {
                set.Add(key);
            }
        }

        return set;
    }

    public void AddDoneShopsKmCombo(long profileId, LoaiChuongTrinh loai, IEnumerable<string> shopKeys)
    {
        var keys = shopKeys.Where(s => !string.IsNullOrWhiteSpace(s)).Select(s => s.Trim()).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        if (keys.Count == 0)
        {
            return;
        }

        var now = UtcNowIso();
        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            INSERT INTO marketing_progress_km_combo (profile_id, loai, shop_key, updated_at)
            VALUES (@profileId, @loai, @shopKey, @now)
            ON CONFLICT(profile_id, loai, shop_key) DO UPDATE SET updated_at = excluded.updated_at;
            """;
        var pProfile = cmd.Parameters.Add("@profileId", SqliteType.Integer);
        var pLoai = cmd.Parameters.Add("@loai", SqliteType.Integer);
        var pShop = cmd.Parameters.Add("@shopKey", SqliteType.Text);
        var pNow = cmd.Parameters.Add("@now", SqliteType.Text);

        foreach (var k in keys)
        {
            pProfile.Value = profileId;
            pLoai.Value = (int)loai;
            pShop.Value = k;
            pNow.Value = now;
            cmd.ExecuteNonQuery();
        }

        tx.Commit();
    }

    public int ClearProgressKmCombo(long profileId, LoaiChuongTrinh loai)
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "DELETE FROM marketing_progress_km_combo WHERE profile_id = @profileId AND loai = @loai;";
        cmd.Parameters.AddWithValue("@profileId", profileId);
        cmd.Parameters.AddWithValue("@loai", (int)loai);
        return cmd.ExecuteNonQuery();
    }

    public HashSet<string> GetDoneShopsFlash(long profileId, string ngayDich)
    {
        var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT shop_key
            FROM marketing_progress_flash
            WHERE profile_id = @profileId AND ngay_dich = @ngayDich;
            """;
        cmd.Parameters.AddWithValue("@profileId", profileId);
        cmd.Parameters.AddWithValue("@ngayDich", ngayDich.Trim());
        using var r = cmd.ExecuteReader();
        while (r.Read())
        {
            var key = r.GetString(0).Trim();
            if (key.Length > 0)
            {
                set.Add(key);
            }
        }

        return set;
    }

    public void AddDoneShopsFlash(long profileId, string ngayDich, IEnumerable<string> shopKeys)
    {
        var keys = shopKeys.Where(s => !string.IsNullOrWhiteSpace(s)).Select(s => s.Trim()).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        if (keys.Count == 0)
        {
            return;
        }

        var now = UtcNowIso();
        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            INSERT INTO marketing_progress_flash (profile_id, ngay_dich, shop_key, updated_at)
            VALUES (@profileId, @ngayDich, @shopKey, @now)
            ON CONFLICT(profile_id, ngay_dich, shop_key) DO UPDATE SET updated_at = excluded.updated_at;
            """;
        var pProfile = cmd.Parameters.Add("@profileId", SqliteType.Integer);
        var pNgay = cmd.Parameters.Add("@ngayDich", SqliteType.Text);
        var pShop = cmd.Parameters.Add("@shopKey", SqliteType.Text);
        var pNow = cmd.Parameters.Add("@now", SqliteType.Text);

        foreach (var k in keys)
        {
            pProfile.Value = profileId;
            pNgay.Value = ngayDich.Trim();
            pShop.Value = k;
            pNow.Value = now;
            cmd.ExecuteNonQuery();
        }

        tx.Commit();
    }

    public int GetFlashShopsSeen(long profileId, string ngayDich)
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT so_shop_tung_thay
            FROM marketing_progress_flash_meta
            WHERE profile_id = @profileId AND ngay_dich = @ngayDich;
            """;
        cmd.Parameters.AddWithValue("@profileId", profileId);
        cmd.Parameters.AddWithValue("@ngayDich", ngayDich.Trim());
        var val = cmd.ExecuteScalar();
        return val is null || val is DBNull ? 0 : Convert.ToInt32(val, CultureInfo.InvariantCulture);
    }

    public void RecordFlashShopsSeen(long profileId, string ngayDich, int shopCount)
    {
        if (shopCount <= 0)
        {
            return;
        }

        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            INSERT INTO marketing_progress_flash_meta (profile_id, ngay_dich, so_shop_tung_thay, updated_at)
            VALUES (@profileId, @ngayDich, @count, @now)
            ON CONFLICT(profile_id, ngay_dich) DO UPDATE SET
                so_shop_tung_thay = CASE
                    WHEN excluded.so_shop_tung_thay > marketing_progress_flash_meta.so_shop_tung_thay
                    THEN excluded.so_shop_tung_thay
                    ELSE marketing_progress_flash_meta.so_shop_tung_thay
                END,
                updated_at = excluded.updated_at;
            """;
        cmd.Parameters.AddWithValue("@profileId", profileId);
        cmd.Parameters.AddWithValue("@ngayDich", ngayDich.Trim());
        cmd.Parameters.AddWithValue("@count", shopCount);
        cmd.Parameters.AddWithValue("@now", UtcNowIso());
        cmd.ExecuteNonQuery();
    }

    public int PruneFlashProgressBefore(string minNgayDich)
    {
        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();
        var deleted = 0;

        using (var cmd1 = conn.CreateCommand())
        {
            cmd1.Transaction = tx;
            cmd1.CommandText = "DELETE FROM marketing_progress_flash WHERE ngay_dich < @minDate;";
            cmd1.Parameters.AddWithValue("@minDate", minNgayDich.Trim());
            deleted += cmd1.ExecuteNonQuery();
        }

        using (var cmd2 = conn.CreateCommand())
        {
            cmd2.Transaction = tx;
            cmd2.CommandText = "DELETE FROM marketing_progress_flash_meta WHERE ngay_dich < @minDate;";
            cmd2.Parameters.AddWithValue("@minDate", minNgayDich.Trim());
            deleted += cmd2.ExecuteNonQuery();
        }

        tx.Commit();
        return deleted;
    }

    public int ClearMarketingProgress(long profileId, LoaiChuongTrinh? loai, string? ngayDich, bool resetFlashSku, string? shopKey)
    {
        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();
        var deleted = 0;

        if (resetFlashSku)
        {
            using var skuCmd = conn.CreateCommand();
            skuCmd.Transaction = tx;
            if (!string.IsNullOrWhiteSpace(shopKey))
            {
                skuCmd.CommandText = "DELETE FROM marketing_flash_sku_progress WHERE profile_id = @profileId AND shop_key = @shopKey;";
                skuCmd.Parameters.AddWithValue("@shopKey", shopKey.Trim());
            }
            else
            {
                skuCmd.CommandText = "DELETE FROM marketing_flash_sku_progress WHERE profile_id = @profileId;";
            }

            skuCmd.Parameters.AddWithValue("@profileId", profileId);
            deleted += skuCmd.ExecuteNonQuery();
        }

        if (loai is null || loai is LoaiChuongTrinh.ChuongTrinhShop or LoaiChuongTrinh.Combo)
        {
            using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            if (loai is { } specific)
            {
                cmd.CommandText = "DELETE FROM marketing_progress_km_combo WHERE profile_id = @profileId AND loai = @loai;";
                cmd.Parameters.AddWithValue("@loai", (int)specific);
            }
            else
            {
                cmd.CommandText = "DELETE FROM marketing_progress_km_combo WHERE profile_id = @profileId;";
            }

            cmd.Parameters.AddWithValue("@profileId", profileId);
            deleted += cmd.ExecuteNonQuery();
        }

        if (loai is null or LoaiChuongTrinh.FlashSale)
        {
            using (var cmdFlash = conn.CreateCommand())
            {
                cmdFlash.Transaction = tx;
                if (!string.IsNullOrWhiteSpace(ngayDich))
                {
                    cmdFlash.CommandText = "DELETE FROM marketing_progress_flash WHERE profile_id = @profileId AND ngay_dich = @ngayDich;";
                    cmdFlash.Parameters.AddWithValue("@ngayDich", ngayDich.Trim());
                }
                else
                {
                    cmdFlash.CommandText = "DELETE FROM marketing_progress_flash WHERE profile_id = @profileId;";
                }

                cmdFlash.Parameters.AddWithValue("@profileId", profileId);
                deleted += cmdFlash.ExecuteNonQuery();
            }

            using (var cmdMeta = conn.CreateCommand())
            {
                cmdMeta.Transaction = tx;
                if (!string.IsNullOrWhiteSpace(ngayDich))
                {
                    cmdMeta.CommandText = "DELETE FROM marketing_progress_flash_meta WHERE profile_id = @profileId AND ngay_dich = @ngayDich;";
                    cmdMeta.Parameters.AddWithValue("@ngayDich", ngayDich.Trim());
                }
                else
                {
                    cmdMeta.CommandText = "DELETE FROM marketing_progress_flash_meta WHERE profile_id = @profileId;";
                }

                cmdMeta.Parameters.AddWithValue("@profileId", profileId);
                deleted += cmdMeta.ExecuteNonQuery();
            }
        }

        tx.Commit();
        return deleted;
    }

    public List<string> GetFlashSkuProgress(long profileId, string shopKey)
    {
        var key = (shopKey ?? string.Empty).Trim();
        if (key.Length == 0)
        {
            return [];
        }

        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT da_chay_item_ids_json
            FROM marketing_flash_sku_progress
            WHERE profile_id = @profileId AND shop_key = @shopKey;
            """;
        cmd.Parameters.AddWithValue("@profileId", profileId);
        cmd.Parameters.AddWithValue("@shopKey", key);
        if (cmd.ExecuteScalar() is not string json || string.IsNullOrWhiteSpace(json))
        {
            return [];
        }

        try
        {
            return JsonSerializer.Deserialize<List<string>>(json, SidecarJson.Options) ?? [];
        }
        catch (JsonException)
        {
            return [];
        }
    }

    /// <summary>
    /// Updates <c>marketing_flash_sku_progress</c> matching <c>FlashSkuProgressStore.CapNhatSauShop</c>:
    /// appends unique item IDs when <paramref name="daResetChuKy"/> is <c>false</c>,
    /// or replaces the entire set (deleting the row when empty) when <paramref name="daResetChuKy"/> is <c>true</c>.
    /// </summary>
    public List<string> UpdateFlashSkuProgress(
        long profileId, string shopKey, IEnumerable<string>? itemIdsMoi, bool daResetChuKy)
    {
        var key = (shopKey ?? string.Empty).Trim();
        if (key.Length == 0)
        {
            return [];
        }

        var normalizedNew = (itemIdsMoi ?? Array.Empty<string>())
            .Where(s => !string.IsNullOrWhiteSpace(s))
            .Select(s => s.Trim())
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();

        using var conn = OpenConnection();
        EnsureProfileExists(conn, profileId);

        using var tx = conn.BeginTransaction(deferred: false);
        if (daResetChuKy)
        {
            if (normalizedNew.Count == 0)
            {
                using var del = conn.CreateCommand();
                del.Transaction = tx;
                del.CommandText = "DELETE FROM marketing_flash_sku_progress WHERE profile_id = @profileId AND shop_key = @shopKey;";
                del.Parameters.AddWithValue("@profileId", profileId);
                del.Parameters.AddWithValue("@shopKey", key);
                del.ExecuteNonQuery();
                tx.Commit();
                return [];
            }

            var sorted = normalizedNew.OrderBy(s => s, StringComparer.OrdinalIgnoreCase).ToList();
            UpsertFlashSkuRow(conn, tx, profileId, key, sorted);
            tx.Commit();
            return sorted;
        }

        var current = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        using (var sel = conn.CreateCommand())
        {
            sel.Transaction = tx;
            sel.CommandText = """
                SELECT da_chay_item_ids_json
                FROM marketing_flash_sku_progress
                WHERE profile_id = @profileId AND shop_key = @shopKey;
                """;
            sel.Parameters.AddWithValue("@profileId", profileId);
            sel.Parameters.AddWithValue("@shopKey", key);
            if (sel.ExecuteScalar() is string existingJson && !string.IsNullOrWhiteSpace(existingJson))
            {
                try
                {
                    var parsed = JsonSerializer.Deserialize<List<string>>(existingJson, SidecarJson.Options);
                    if (parsed is not null)
                    {
                        foreach (var s in parsed)
                        {
                            if (!string.IsNullOrWhiteSpace(s))
                            {
                                current.Add(s.Trim());
                            }
                        }
                    }
                }
                catch (JsonException)
                {
                    // Corrupted JSON falls back to empty set.
                }
            }
        }

        var changed = false;
        foreach (var id in normalizedNew)
        {
            if (current.Add(id))
            {
                changed = true;
            }
        }

        var merged = current.OrderBy(s => s, StringComparer.OrdinalIgnoreCase).ToList();
        if (changed)
        {
            UpsertFlashSkuRow(conn, tx, profileId, key, merged);
        }

        tx.Commit();
        return merged;
    }

    private static void UpsertFlashSkuRow(
        SqliteConnection conn, SqliteTransaction tx, long profileId, string shopKey, List<string> itemIds)
    {
        using var upd = conn.CreateCommand();
        upd.Transaction = tx;
        upd.CommandText = """
            INSERT INTO marketing_flash_sku_progress (profile_id, shop_key, da_chay_item_ids_json, updated_at)
            VALUES (@profileId, @shopKey, @json, @now)
            ON CONFLICT(profile_id, shop_key) DO UPDATE SET
                da_chay_item_ids_json = excluded.da_chay_item_ids_json,
                updated_at = excluded.updated_at;
            """;
        upd.Parameters.AddWithValue("@profileId", profileId);
        upd.Parameters.AddWithValue("@shopKey", shopKey);
        upd.Parameters.AddWithValue("@json", JsonSerializer.Serialize(itemIds, SidecarJson.Options));
        upd.Parameters.AddWithValue("@now", UtcNowIso());
        upd.ExecuteNonQuery();
    }

    private static KmConfig ReadKmConfigRow(long profileId, SqliteDataReader r, int startCol) => new(
        profileId,
        TuDong: r.GetInt32(startCol) != 0,
        SoNgay: KmConfig.NormalizeSoNgay(r.GetInt32(startCol + 1)),
        PhanTram: r.GetInt32(startCol + 2),
        GioBatDau: r.IsDBNull(startCol + 3) ? KmConfig.MacDinhGioBatDau : r.GetString(startCol + 3),
        GioKetThuc: r.IsDBNull(startCol + 4) ? KmConfig.MacDinhGioKetThuc : r.GetString(startCol + 4),
        LanChayCuoi: r.IsDBNull(startCol + 5) ? null : ParseMoc(r.GetString(startCol + 5)),
        LanThuTuDong: r.IsDBNull(startCol + 6) ? null : ParseMoc(r.GetString(startCol + 6)))
    {
        CfgUpdatedAt = r.IsDBNull(startCol + 7) ? null : ParseMoc(r.GetString(startCol + 7)),
        ComboBat = !r.IsDBNull(startCol + 8) && r.GetInt32(startCol + 8) != 0,
        ComboGioBatDau = r.IsDBNull(startCol + 9) ? KmConfig.MacDinhComboGioBatDau : r.GetString(startCol + 9),
        ComboGioKetThuc = r.IsDBNull(startCol + 10) ? KmConfig.MacDinhComboGioKetThuc : r.GetString(startCol + 10),
        ComboLoai = r.IsDBNull(startCol + 11) ? KmConfig.MacDinhComboLoai : r.GetInt32(startCol + 11),
        ComboMuaSl = r.IsDBNull(startCol + 12) ? KmConfig.MacDinhComboMuaSl : r.GetInt32(startCol + 12),
        ComboGiam = r.IsDBNull(startCol + 13) ? KmConfig.MacDinhComboGiam : r.GetInt32(startCol + 13),
        ComboGioiHan = r.IsDBNull(startCol + 14) ? KmConfig.MacDinhComboGioiHan : r.GetInt32(startCol + 14),
        ComboLanChayCuoi = r.IsDBNull(startCol + 15) ? null : ParseMoc(r.GetString(startCol + 15)),
        ComboLanThuTuDong = r.IsDBNull(startCol + 16) ? null : ParseMoc(r.GetString(startCol + 16)),
        FlashBat = !r.IsDBNull(startCol + 17) && r.GetInt32(startCol + 17) != 0,
        FlashLanChayCuoi = r.IsDBNull(startCol + 18) ? null : ParseMoc(r.GetString(startCol + 18)),
        FlashLanThuTuDong = r.IsDBNull(startCol + 19) ? null : ParseMoc(r.GetString(startCol + 19)),
        FlashPhanTramGiam = r.IsDBNull(startCol + 20) ? KmConfig.MacDinhFlashPhanTramGiam : r.GetInt32(startCol + 20),
        FlashSoLuongThamGia = r.IsDBNull(startCol + 21) ? KmConfig.MacDinhFlashSoLuongThamGia : r.GetInt32(startCol + 21),
        FlashCheDo = r.IsDBNull(startCol + 22) ? KmConfig.MacDinhFlashCheDo : KmConfig.NormalizeFlashCheDo(r.GetInt32(startCol + 22)),
        ChonKm = r.IsDBNull(startCol + 23) || r.GetInt32(startCol + 23) != 0,
        ChonCombo = !r.IsDBNull(startCol + 24) && r.GetInt32(startCol + 24) != 0,
        ChonFlash = !r.IsDBNull(startCol + 25) && r.GetInt32(startCol + 25) != 0,
        AutoAttemptDay = r.IsDBNull(startCol + 26) ? null : r.GetString(startCol + 26),
        AutoAttemptsKm = r.IsDBNull(startCol + 27) ? 0 : r.GetInt32(startCol + 27),
        AutoAttemptsCombo = r.IsDBNull(startCol + 28) ? 0 : r.GetInt32(startCol + 28),
        AutoAttemptsFlash = r.IsDBNull(startCol + 29) ? 0 : r.GetInt32(startCol + 29),
    };

    private static string? FormatMoc(DateTime? dt)
        => dt?.ToString("o", CultureInfo.InvariantCulture);

    private static DateTime? ParseMoc(string? raw)
        => DateTime.TryParse(raw, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var dt) ? dt : null;
}
