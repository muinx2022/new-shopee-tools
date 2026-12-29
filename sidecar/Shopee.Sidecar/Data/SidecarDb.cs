using System.Globalization;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Shopee.Core.MassUpload;
using Shopee.Core.MassUpload.Export;
using Shopee.Sidecar.Hub;

namespace Shopee.Sidecar.Data;

/// <summary>
/// Exception mapped to JSON-RPC <c>-32602</c> (Invalid params).
/// </summary>
public sealed class SidecarValidationException : Exception
{
    public SidecarValidationException(string message) : base(message) { }
}

/// <summary>
/// Local SQLite store for browser profiles, discovered shops, Hub settings, and sync snapshots.
/// </summary>
public sealed partial class SidecarDb
{
    public const int DefaultSampleItemLimit = 50;
    public const string DefaultAutoUploadCategory = "Thời Trang Nữ";
    public const string SettingKeySchemaUnifiedAccountsV1 = "schema.unifiedAccountsV1";

    private static readonly HashSet<string> ValidLanes = new(StringComparer.Ordinal)
    {
        "xem", "orders", "marketing", "harvest"
    };

    private static readonly HashSet<string> ValidLoginTypes = new(StringComparer.Ordinal)
    {
        "subaccount", "direct"
    };

    private readonly string _connectionString;
    private readonly object _writeLock = new();
    private static readonly int[] BusyRetryDelaysMs = [25, 60, 150, 300];

    internal object WriteLock => _writeLock;

    public string DataDir { get; }
    public string DbPath { get; }

    public SidecarDb(string dataDir)
    {
        if (string.IsNullOrWhiteSpace(dataDir))
        {
            throw new ArgumentException("dataDir must not be empty.", nameof(dataDir));
        }

        DataDir = Path.GetFullPath(dataDir);
        Directory.CreateDirectory(DataDir);
        DbPath = Path.Combine(DataDir, "sidecar.db");

        var builder = new SqliteConnectionStringBuilder
        {
            DataSource = DbPath,
            Mode = SqliteOpenMode.ReadWriteCreate,
            Pooling = true,
            DefaultTimeout = 10,
        };
        _connectionString = builder.ToString();

        InitializeSchema();
    }

    internal T RunWriteWithRetry<T>(Func<T> action)
    {
        ArgumentNullException.ThrowIfNull(action);
        lock (_writeLock)
        {
            for (var attempt = 0; ; attempt++)
            {
                try
                {
                    return action();
                }
                catch (SqliteException ex) when (ex.SqliteErrorCode is 5 or 6 && attempt < BusyRetryDelaysMs.Length)
                {
                    Thread.Sleep(BusyRetryDelaysMs[attempt]);
                }
            }
        }
    }

    public List<BrowserProfileDto> ListProfiles()
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT
                p.id,
                p.name,
                p.lane,
                p.login_type,
                p.subaccount_user,
                p.proxy_url,
                p.notes,
                p.created_at,
                p.updated_at,
                COUNT(s.id) AS shop_count,
                p.shopee_password,
                p.phone,
                p.verify_email,
                p.verify_email_password
            FROM browser_profiles p
            LEFT JOIN discovered_shops s ON s.profile_id = p.id
            GROUP BY p.id
            ORDER BY p.id ASC;
            """;

        var profiles = new List<BrowserProfileDto>();
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            profiles.Add(ReadProfile(reader));
        }

        return profiles;
    }

    public BrowserProfileDto SaveProfile(ProfileSaveInput input)
    {
        ArgumentNullException.ThrowIfNull(input);

        var name = (input.Name ?? string.Empty).Trim();
        if (name.Length == 0)
        {
            throw new SidecarValidationException("Profile name is required.");
        }

        var loginType = (input.LoginType ?? string.Empty).Trim().ToLowerInvariant();
        if (!ValidLoginTypes.Contains(loginType))
        {
            throw new SidecarValidationException("Invalid loginType. Allowed values: subaccount, direct.");
        }

        var subaccountUser = NullIfEmpty(input.SubaccountUser);
        var proxyUrl = NullIfEmpty(input.ProxyUrl);
        var notes = NullIfEmpty(input.Notes);
        var now = UtcNowIso();

        return RunWriteWithRetry(() =>
        {
            using var conn = OpenConnection();
            using var tx = conn.BeginTransaction();
            return SaveProfileCore(conn, tx, input, name, loginType, subaccountUser, proxyUrl, notes, now, commit: true);
        });
    }

    internal (BrowserProfileDto Profile, bool Created) GetOrCreateSubaccountProfile(ProfileSaveInput input)
    {
        ArgumentNullException.ThrowIfNull(input);

        var name = (input.Name ?? string.Empty).Trim();
        if (name.Length == 0)
        {
            throw new SidecarValidationException("Profile name is required.");
        }

        var loginType = (input.LoginType ?? string.Empty).Trim().ToLowerInvariant();
        if (!ValidLoginTypes.Contains(loginType))
        {
            throw new SidecarValidationException("Invalid loginType. Allowed values: subaccount, direct.");
        }

        var subaccountUser = NullIfEmpty(input.SubaccountUser);
        var proxyUrl = NullIfEmpty(input.ProxyUrl);
        var notes = NullIfEmpty(input.Notes);
        var now = UtcNowIso();

        return RunWriteWithRetry(() =>
        {
            using var conn = OpenConnection();
            using var tx = conn.BeginTransaction();

            if (subaccountUser is not null)
            {
                using var findCmd = conn.CreateCommand();
                findCmd.Transaction = tx;
                findCmd.CommandText = """
                    SELECT id
                    FROM browser_profiles
                    WHERE subaccount_user IS NOT NULL
                      AND LOWER(TRIM(subaccount_user)) = LOWER(TRIM(@sub))
                    ORDER BY id ASC
                    LIMIT 1;
                    """;
                findCmd.Parameters.AddWithValue("@sub", subaccountUser);
                if (findCmd.ExecuteScalar() is long existingId)
                {
                    var existing = GetProfileById(conn, existingId, tx);
                    tx.Commit();
                    return (existing, false);
                }
            }

            var created = SaveProfileCore(conn, tx, input with { Id = null }, name, loginType, subaccountUser, proxyUrl, notes, now, commit: true);
            return (created, true);
        });
    }

    private static BrowserProfileDto SaveProfileCore(
        SqliteConnection conn,
        SqliteTransaction tx,
        ProfileSaveInput input,
        string name,
        string loginType,
        string? subaccountUser,
        string? proxyUrl,
        string? notes,
        string now,
        bool commit)
    {
        string lane;
        string? existingPassword = null;
        string? existingPhone = null;
        string? existingVerifyEmail = null;
        string? existingVerifyEmailPassword = null;

        if (input.Id is > 0)
        {
            using var existingCmd = conn.CreateCommand();
            existingCmd.Transaction = tx;
            existingCmd.CommandText = """
                SELECT lane, shopee_password, phone, verify_email, verify_email_password
                FROM browser_profiles
                WHERE id = @id
                LIMIT 1;
                """;
            existingCmd.Parameters.AddWithValue("@id", input.Id.Value);
            using var reader = existingCmd.ExecuteReader();
            if (!reader.Read())
            {
                throw new SidecarValidationException($"Profile id {input.Id.Value} was not found.");
            }

            var existingLane = reader.IsDBNull(0) ? "xem" : reader.GetString(0);
            existingPassword = reader.IsDBNull(1) ? null : reader.GetString(1);
            existingPhone = reader.IsDBNull(2) ? null : reader.GetString(2);
            existingVerifyEmail = reader.IsDBNull(3) ? null : reader.GetString(3);
            existingVerifyEmailPassword = reader.IsDBNull(4) ? null : reader.GetString(4);

            if (input.Lane is null)
            {
                lane = existingLane;
            }
            else
            {
                lane = input.Lane.Trim().ToLowerInvariant();
                if (!ValidLanes.Contains(lane))
                {
                    throw new SidecarValidationException("Invalid lane. Allowed values: xem, orders, marketing, harvest.");
                }
            }
        }
        else if (input.Lane is null)
        {
            lane = "xem";
        }
        else
        {
            lane = input.Lane.Trim().ToLowerInvariant();
            if (!ValidLanes.Contains(lane))
            {
                throw new SidecarValidationException("Invalid lane. Allowed values: xem, orders, marketing, harvest.");
            }
        }

        long id;

        if (input.Id is > 0)
        {
            id = input.Id.Value;
            var nextPassword = input.Password is null ? existingPassword : NullIfEmpty(input.Password);
            var nextPhone = input.Phone is null ? existingPhone : NullIfEmpty(input.Phone);
            var nextVerifyEmail = input.VerifyEmail is null ? existingVerifyEmail : NullIfEmpty(input.VerifyEmail);
            var nextVerifyEmailPassword = input.VerifyEmailPassword is null
                ? existingVerifyEmailPassword
                : NullIfEmpty(input.VerifyEmailPassword);

            using var updateCmd = conn.CreateCommand();
            updateCmd.Transaction = tx;
            updateCmd.CommandText = """
                UPDATE browser_profiles
                SET name = @name,
                    lane = @lane,
                    login_type = @loginType,
                    subaccount_user = @subaccountUser,
                    proxy_url = @proxyUrl,
                    notes = @notes,
                    shopee_password = @shopeePassword,
                    phone = @phone,
                    verify_email = @verifyEmail,
                    verify_email_password = @verifyEmailPassword,
                    updated_at = @now
                WHERE id = @id;
                """;
            updateCmd.Parameters.AddWithValue("@id", id);
            updateCmd.Parameters.AddWithValue("@name", name);
            updateCmd.Parameters.AddWithValue("@lane", lane);
            updateCmd.Parameters.AddWithValue("@loginType", loginType);
            updateCmd.Parameters.AddWithValue("@subaccountUser", DbValue(subaccountUser));
            updateCmd.Parameters.AddWithValue("@proxyUrl", DbValue(proxyUrl));
            updateCmd.Parameters.AddWithValue("@notes", DbValue(notes));
            updateCmd.Parameters.AddWithValue("@shopeePassword", DbValue(nextPassword));
            updateCmd.Parameters.AddWithValue("@phone", DbValue(nextPhone));
            updateCmd.Parameters.AddWithValue("@verifyEmail", DbValue(nextVerifyEmail));
            updateCmd.Parameters.AddWithValue("@verifyEmailPassword", DbValue(nextVerifyEmailPassword));
            updateCmd.Parameters.AddWithValue("@now", now);

            if (updateCmd.ExecuteNonQuery() == 0)
            {
                throw new SidecarValidationException($"Profile id {id} was not found.");
            }
        }
        else
        {
            using var insertCmd = conn.CreateCommand();
            insertCmd.Transaction = tx;
            insertCmd.CommandText = """
                INSERT INTO browser_profiles (
                    name, lane, login_type, subaccount_user, proxy_url, notes,
                    shopee_password, phone, verify_email, verify_email_password,
                    created_at, updated_at
                )
                VALUES (
                    @name, @lane, @loginType, @subaccountUser, @proxyUrl, @notes,
                    @shopeePassword, @phone, @verifyEmail, @verifyEmailPassword,
                    @now, @now
                );
                SELECT last_insert_rowid();
                """;
            insertCmd.Parameters.AddWithValue("@name", name);
            insertCmd.Parameters.AddWithValue("@lane", lane);
            insertCmd.Parameters.AddWithValue("@loginType", loginType);
            insertCmd.Parameters.AddWithValue("@subaccountUser", DbValue(subaccountUser));
            insertCmd.Parameters.AddWithValue("@proxyUrl", DbValue(proxyUrl));
            insertCmd.Parameters.AddWithValue("@notes", DbValue(notes));
            insertCmd.Parameters.AddWithValue("@shopeePassword", DbValue(NullIfEmpty(input.Password)));
            insertCmd.Parameters.AddWithValue("@phone", DbValue(NullIfEmpty(input.Phone)));
            insertCmd.Parameters.AddWithValue("@verifyEmail", DbValue(NullIfEmpty(input.VerifyEmail)));
            insertCmd.Parameters.AddWithValue("@verifyEmailPassword", DbValue(NullIfEmpty(input.VerifyEmailPassword)));
            insertCmd.Parameters.AddWithValue("@now", now);

            id = Convert.ToInt64(insertCmd.ExecuteScalar(), CultureInfo.InvariantCulture);
        }

        using (var initMktCmd = conn.CreateCommand())
        {
            initMktCmd.Transaction = tx;
            initMktCmd.CommandText = "INSERT OR IGNORE INTO marketing_configs (profile_id) VALUES (@id);";
            initMktCmd.Parameters.AddWithValue("@id", id);
            initMktCmd.ExecuteNonQuery();
        }

        var saved = GetProfileById(conn, id, tx);
        if (commit)
        {
            tx.Commit();
        }

        return saved;
    }

    public bool DeleteProfile(long id)
    {
        if (id <= 0)
        {
            throw new SidecarValidationException("Profile id must be greater than 0.");
        }

        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "DELETE FROM browser_profiles WHERE id = @id;";
        cmd.Parameters.AddWithValue("@id", id);
        return cmd.ExecuteNonQuery() > 0;
    }

    public DiscoveredShopDto AddManualShop(AddManualShopInput input)
    {
        ArgumentNullException.ThrowIfNull(input);
        if (input.ProfileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        var shopLogin = (input.ShopLogin ?? string.Empty).Trim();
        if (shopLogin.Length == 0)
        {
            throw new SidecarValidationException("shopLogin is required.");
        }

        if (input.ShopId is <= 0)
        {
            throw new SidecarValidationException("shopId must be greater than 0 when specified.");
        }

        var rowKey = shopLogin;
        if (TryParseNumericRowKey(rowKey, out var numericRowKey)
            && input.ShopId is > 0
            && input.ShopId.Value != numericRowKey)
        {
            throw new SidecarValidationException(
                $"shopId {input.ShopId.Value} does not match numeric rowKey '{rowKey}'.");
        }

        var shopName = NullIfEmpty(input.ShopName);
        var now = UtcNowIso();

        using var conn = OpenConnection();
        EnsureProfileExists(conn, input.ProfileId);

        using var tx = conn.BeginTransaction();
        if (input.ShopId is > 0)
        {
            ValidateRowKeyAndShopIdOwnership(conn, tx, input.ProfileId, rowKey, input.ShopId.Value);
        }

        using (var upsertCmd = conn.CreateCommand())
        {
            upsertCmd.Transaction = tx;
            upsertCmd.CommandText = """
                INSERT INTO discovered_shops (profile_id, row_key, shop_id, shop_name, shop_login, last_seen_at)
                VALUES (@profileId, @rowKey, @shopId, @shopName, @shopLogin, @now)
                ON CONFLICT(profile_id, row_key) DO UPDATE SET
                    shop_id = COALESCE(excluded.shop_id, discovered_shops.shop_id),
                    shop_name = COALESCE(excluded.shop_name, discovered_shops.shop_name),
                    shop_login = COALESCE(excluded.shop_login, discovered_shops.shop_login),
                    last_seen_at = excluded.last_seen_at;
                """;
            upsertCmd.Parameters.AddWithValue("@profileId", input.ProfileId);
            upsertCmd.Parameters.AddWithValue("@rowKey", rowKey);
            upsertCmd.Parameters.AddWithValue("@shopId", input.ShopId.HasValue ? input.ShopId.Value : DBNull.Value);
            upsertCmd.Parameters.AddWithValue("@shopName", DbValue(shopName));
            upsertCmd.Parameters.AddWithValue("@shopLogin", shopLogin);
            upsertCmd.Parameters.AddWithValue("@now", now);
            upsertCmd.ExecuteNonQuery();
        }

        DiscoveredShopDto result;
        using (var readCmd = conn.CreateCommand())
        {
            readCmd.Transaction = tx;
            readCmd.CommandText = """
                SELECT id, profile_id, row_key, shop_id, shop_name, shop_login,
                       last_seen_at, last_sync_at, live_count, draft_count, violation_count, reviewing_count
                FROM discovered_shops
                WHERE profile_id = @profileId AND row_key = @rowKey
                LIMIT 1;
                """;
            readCmd.Parameters.AddWithValue("@profileId", input.ProfileId);
            readCmd.Parameters.AddWithValue("@rowKey", rowKey);
            using var reader = readCmd.ExecuteReader();
            if (!reader.Read())
            {
                throw new InvalidOperationException($"Failed to reload manually added shop '{rowKey}'.");
            }

            result = new DiscoveredShopDto(
                Id: reader.GetInt64(0),
                ProfileId: reader.GetInt64(1),
                RowKey: reader.GetString(2),
                ShopId: reader.IsDBNull(3) ? null : reader.GetInt64(3),
                ShopName: reader.IsDBNull(4) ? null : reader.GetString(4),
                ShopLogin: reader.IsDBNull(5) ? null : reader.GetString(5),
                LastSeenAt: reader.GetString(6),
                LastSyncAt: reader.IsDBNull(7) ? null : reader.GetString(7),
                LiveCount: reader.GetInt32(8),
                DraftCount: reader.GetInt32(9),
                ViolationCount: reader.GetInt32(10),
                ReviewingCount: reader.GetInt32(11));
        }

        tx.Commit();
        return result;
    }

    public bool DeleteShop(long profileId, long discoveredShopId)
    {
        if (profileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        if (discoveredShopId <= 0)
        {
            throw new SidecarValidationException("discoveredShopId must be greater than 0.");
        }

        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "DELETE FROM discovered_shops WHERE id = @id AND profile_id = @profileId;";
        cmd.Parameters.AddWithValue("@id", discoveredShopId);
        cmd.Parameters.AddWithValue("@profileId", profileId);
        return cmd.ExecuteNonQuery() > 0;
    }

    public int ForgetPinnedShops(long profileId)
    {
        if (profileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        using var conn = OpenConnection();
        EnsureProfileExists(conn, profileId);
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "DELETE FROM discovered_shops WHERE profile_id = @profileId;";
        cmd.Parameters.AddWithValue("@profileId", profileId);
        return cmd.ExecuteNonQuery();
    }

    public List<DiscoveredShopDto> ListShops(long? profileId = null)
    {
        if (profileId is <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0 when specified.");
        }

        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        if (profileId is not null)
        {
            cmd.CommandText = """
                SELECT id, profile_id, row_key, shop_id, shop_name, shop_login,
                       last_seen_at, last_sync_at, live_count, draft_count, violation_count, reviewing_count
                FROM discovered_shops
                WHERE profile_id = @profileId
                ORDER BY id ASC;
                """;
            cmd.Parameters.AddWithValue("@profileId", profileId.Value);
        }
        else
        {
            cmd.CommandText = """
                SELECT id, profile_id, row_key, shop_id, shop_name, shop_login,
                       last_seen_at, last_sync_at, live_count, draft_count, violation_count, reviewing_count
                FROM discovered_shops
                ORDER BY profile_id ASC, id ASC;
                """;
        }

        var shops = new List<DiscoveredShopDto>();
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            shops.Add(new DiscoveredShopDto(
                Id: reader.GetInt64(0),
                ProfileId: reader.GetInt64(1),
                RowKey: reader.GetString(2),
                ShopId: reader.IsDBNull(3) ? null : reader.GetInt64(3),
                ShopName: reader.IsDBNull(4) ? null : reader.GetString(4),
                ShopLogin: reader.IsDBNull(5) ? null : reader.GetString(5),
                LastSeenAt: reader.GetString(6),
                LastSyncAt: reader.IsDBNull(7) ? null : reader.GetString(7),
                LiveCount: reader.GetInt32(8),
                DraftCount: reader.GetInt32(9),
                ViolationCount: reader.GetInt32(10),
                ReviewingCount: reader.GetInt32(11)));
        }

        return shops;
    }

    /// <summary>
    /// Upserts rows discovered from the Subaccount shop picker by <c>(profile_id, row_key)</c> without
    /// overwriting existing <c>shop_id</c>, <c>last_sync_at</c>, or status counts.
    /// When <paramref name="complete"/> is <c>true</c>, stale rows belonging to <paramref name="profileId"/>
    /// that are absent from <paramref name="shops"/> are deleted ONLY when both <c>shop_id IS NULL</c>
    /// and <c>last_sync_at IS NULL</c>, preserving all linked or previously synced shop history.
    /// </summary>
    public int UpsertShopsFromPicker(long profileId, IReadOnlyList<PickerShopInput> shops, bool complete)
    {
        if (profileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        ArgumentNullException.ThrowIfNull(shops);

        var now = UtcNowIso();
        using var conn = OpenConnection();
        EnsureProfileExists(conn, profileId);

        using var tx = conn.BeginTransaction();
        var seenRowKeys = new HashSet<string>(StringComparer.Ordinal);

        using (var upsertCmd = conn.CreateCommand())
        {
            upsertCmd.Transaction = tx;
            upsertCmd.CommandText = """
                INSERT INTO discovered_shops (profile_id, row_key, shop_name, shop_login, last_seen_at)
                VALUES (@profileId, @rowKey, @shopName, @shopLogin, @now)
                ON CONFLICT(profile_id, row_key) DO UPDATE SET
                    shop_name = COALESCE(NULLIF(excluded.shop_name, ''), discovered_shops.shop_name),
                    shop_login = COALESCE(NULLIF(excluded.shop_login, ''), discovered_shops.shop_login),
                    last_seen_at = excluded.last_seen_at;
                """;

            var pProfileId = upsertCmd.Parameters.Add("@profileId", SqliteType.Integer);
            var pRowKey = upsertCmd.Parameters.Add("@rowKey", SqliteType.Text);
            var pShopName = upsertCmd.Parameters.Add("@shopName", SqliteType.Text);
            var pShopLogin = upsertCmd.Parameters.Add("@shopLogin", SqliteType.Text);
            var pNow = upsertCmd.Parameters.Add("@now", SqliteType.Text);

            foreach (var shop in shops)
            {
                var rowKey = (shop?.RowKey ?? string.Empty).Trim();
                if (rowKey.Length == 0)
                {
                    throw new SidecarValidationException("Each shop entry must include a non-empty rowKey.");
                }

                seenRowKeys.Add(rowKey);
                pProfileId.Value = profileId;
                pRowKey.Value = rowKey;
                pShopName.Value = DbValue(NullIfEmpty(shop?.Name));
                pShopLogin.Value = DbValue(NullIfEmpty(shop?.Login));
                pNow.Value = now;
                upsertCmd.ExecuteNonQuery();
            }
        }

        if (complete)
        {
            using var deleteCmd = conn.CreateCommand();
            deleteCmd.Transaction = tx;
            if (seenRowKeys.Count == 0)
            {
                deleteCmd.CommandText = """
                    DELETE FROM discovered_shops
                    WHERE profile_id = @profileId
                      AND shop_id IS NULL
                      AND last_sync_at IS NULL;
                    """;
                deleteCmd.Parameters.AddWithValue("@profileId", profileId);
            }
            else
            {
                var paramNames = new List<string>(seenRowKeys.Count);
                var idx = 0;
                foreach (var key in seenRowKeys)
                {
                    var name = $"@k{idx++}";
                    paramNames.Add(name);
                    deleteCmd.Parameters.AddWithValue(name, key);
                }

                deleteCmd.CommandText = $"""
                    DELETE FROM discovered_shops
                    WHERE profile_id = @profileId
                      AND shop_id IS NULL
                      AND last_sync_at IS NULL
                      AND row_key NOT IN ({string.Join(", ", paramNames)});
                    """;
                deleteCmd.Parameters.AddWithValue("@profileId", profileId);
            }

            deleteCmd.ExecuteNonQuery();
        }

        using var countCmd = conn.CreateCommand();
        countCmd.Transaction = tx;
        countCmd.CommandText = "SELECT COUNT(*) FROM discovered_shops WHERE profile_id = @profileId;";
        countCmd.Parameters.AddWithValue("@profileId", profileId);
        var total = Convert.ToInt32(countCmd.ExecuteScalar(), CultureInfo.InvariantCulture);

        tx.Commit();
        return total;
    }

    public bool UpdateShopInfo(long profileId, string? rowKey, long shopId, string? shopName)
    {
        if (profileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        if (shopId <= 0)
        {
            throw new SidecarValidationException("shopId must be greater than 0.");
        }

        var normalizedRowKey = NullIfEmpty(rowKey);
        var normalizedName = NullIfEmpty(shopName);
        var now = UtcNowIso();

        using var conn = OpenConnection();
        EnsureProfileExists(conn, profileId);

        using var tx = conn.BeginTransaction();
        ValidateRowKeyAndShopIdOwnership(conn, tx, profileId, normalizedRowKey, shopId);

        if (normalizedRowKey is not null)
        {
            using var updateCmd = conn.CreateCommand();
            updateCmd.Transaction = tx;
            updateCmd.CommandText = """
                UPDATE discovered_shops
                SET shop_id = @shopId,
                    shop_name = COALESCE(@shopName, shop_name),
                    last_seen_at = @now
                WHERE profile_id = @profileId AND row_key = @rowKey;
                """;
            updateCmd.Parameters.AddWithValue("@shopId", shopId);
            updateCmd.Parameters.AddWithValue("@shopName", DbValue(normalizedName));
            updateCmd.Parameters.AddWithValue("@now", now);
            updateCmd.Parameters.AddWithValue("@profileId", profileId);
            updateCmd.Parameters.AddWithValue("@rowKey", normalizedRowKey);
            var changed = updateCmd.ExecuteNonQuery() > 0;
            tx.Commit();
            return changed;
        }

        int updated;
        using (var updateByShopIdCmd = conn.CreateCommand())
        {
            updateByShopIdCmd.Transaction = tx;
            updateByShopIdCmd.CommandText = """
                UPDATE discovered_shops
                SET shop_name = COALESCE(@shopName, shop_name),
                    last_seen_at = @now
                WHERE profile_id = @profileId AND shop_id = @shopId;
                """;
            updateByShopIdCmd.Parameters.AddWithValue("@shopName", DbValue(normalizedName));
            updateByShopIdCmd.Parameters.AddWithValue("@now", now);
            updateByShopIdCmd.Parameters.AddWithValue("@profileId", profileId);
            updateByShopIdCmd.Parameters.AddWithValue("@shopId", shopId);
            updated = updateByShopIdCmd.ExecuteNonQuery();
        }

        if (updated == 0)
        {
            var fallbackKey = shopId.ToString(CultureInfo.InvariantCulture);
            using var insertCmd = conn.CreateCommand();
            insertCmd.Transaction = tx;
            insertCmd.CommandText = """
                INSERT INTO discovered_shops (profile_id, row_key, shop_id, shop_name, last_seen_at)
                VALUES (@profileId, @rowKey, @shopId, @shopName, @now)
                ON CONFLICT(profile_id, row_key) DO UPDATE SET
                    shop_id = excluded.shop_id,
                    shop_name = COALESCE(excluded.shop_name, discovered_shops.shop_name),
                    last_seen_at = excluded.last_seen_at;
                """;
            insertCmd.Parameters.AddWithValue("@profileId", profileId);
            insertCmd.Parameters.AddWithValue("@rowKey", fallbackKey);
            insertCmd.Parameters.AddWithValue("@shopId", shopId);
            insertCmd.Parameters.AddWithValue("@shopName", DbValue(normalizedName));
            insertCmd.Parameters.AddWithValue("@now", now);
            insertCmd.ExecuteNonQuery();
        }

        tx.Commit();
        return true;
    }

    public HubConfigView GetHubConfigView()
    {
        var record = GetHubConfigRecord();
        var hasToken = !string.IsNullOrEmpty(record.ApiToken);
        return new HubConfigView(
            BaseUrl: record.BaseUrl,
            HasToken: hasToken,
            TokenMasked: MaskToken(record.ApiToken),
            MachineCode: record.MachineCode,
            AutoPushSync: record.AutoPushSync);
    }

    internal HubConfigRecord GetHubConfigRecord()
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT base_url, api_token, machine_code, auto_push_sync, updated_at
            FROM hub_settings
            WHERE id = 1;
            """;

        using var reader = cmd.ExecuteReader();
        if (!reader.Read())
        {
            return new HubConfigRecord(string.Empty, string.Empty, string.Empty, false, UtcNowIso());
        }

        return new HubConfigRecord(
            BaseUrl: reader.GetString(0),
            ApiToken: reader.GetString(1),
            MachineCode: reader.GetString(2),
            AutoPushSync: reader.GetInt64(3) != 0,
            UpdatedAt: reader.GetString(4));
    }

    public void SaveHubConfig(HubConfigSaveInput input)
    {
        ArgumentNullException.ThrowIfNull(input);

        var baseUrl = string.Empty;
        if (!string.IsNullOrWhiteSpace(input.BaseUrl))
        {
            if (!HubSyncClient.TryNormalizeBaseUrl(input.BaseUrl, out baseUrl, out var urlError))
            {
                throw new SidecarValidationException(urlError);
            }
        }

        var machineCode = (input.MachineCode ?? string.Empty).Trim();
        var now = UtcNowIso();

        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();

        string apiToken;
        if (input.KeepExistingToken)
        {
            using var readCmd = conn.CreateCommand();
            readCmd.Transaction = tx;
            readCmd.CommandText = "SELECT api_token FROM hub_settings WHERE id = 1;";
            apiToken = readCmd.ExecuteScalar() as string ?? string.Empty;
        }
        else
        {
            apiToken = (input.ApiToken ?? string.Empty).Trim();
        }

        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            INSERT INTO hub_settings (id, base_url, api_token, machine_code, auto_push_sync, updated_at)
            VALUES (1, @baseUrl, @apiToken, @machineCode, @autoPushSync, @now)
            ON CONFLICT(id) DO UPDATE SET
                base_url = excluded.base_url,
                api_token = excluded.api_token,
                machine_code = excluded.machine_code,
                auto_push_sync = excluded.auto_push_sync,
                updated_at = excluded.updated_at;
            """;
        cmd.Parameters.AddWithValue("@baseUrl", baseUrl);
        cmd.Parameters.AddWithValue("@apiToken", apiToken);
        cmd.Parameters.AddWithValue("@machineCode", machineCode);
        cmd.Parameters.AddWithValue("@autoPushSync", input.AutoPushSync ? 1 : 0);
        cmd.Parameters.AddWithValue("@now", now);
        cmd.ExecuteNonQuery();

        tx.Commit();
    }

    public long RecordSnapshot(long profileId, string? rowKey, SyncSnapshotInput snapshot)
    {
        if (profileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        ArgumentNullException.ThrowIfNull(snapshot);
        if (snapshot.ShopId <= 0)
        {
            throw new SidecarValidationException("snapshot.shopId must be greater than 0.");
        }

        var items = snapshot.Items ?? [];
        var completeStatuses = snapshot.CompleteStatuses ?? [];
        var (liveCount, draftCount, violationCount, reviewingCount) = ComputeStatusCounts(items, snapshot.Stats);
        var normalizedRowKey = NullIfEmpty(rowKey);
        var shopName = NullIfEmpty(snapshot.ShopName);
        var now = UtcNowIso();

        var completeStatusesJson = JsonSerializer.Serialize(completeStatuses, SidecarJson.Options);
        var statsJson = snapshot.Stats is { ValueKind: not JsonValueKind.Undefined and not JsonValueKind.Null }
            ? snapshot.Stats.Value.GetRawText()
            : null;
        var itemsJson = JsonSerializer.Serialize(items, SidecarJson.Options);

        using var conn = OpenConnection();
        EnsureProfileExists(conn, profileId);

        using var tx = conn.BeginTransaction();
        ValidateRowKeyAndShopIdOwnership(conn, tx, profileId, normalizedRowKey, snapshot.ShopId);

        long snapshotId;
        using (var insertCmd = conn.CreateCommand())
        {
            insertCmd.Transaction = tx;
            insertCmd.CommandText = """
                INSERT INTO sync_snapshots (
                    profile_id, shop_id, shop_name, complete_statuses_json, stats_json, items_json,
                    item_count, live_count, draft_count, violation_count, reviewing_count,
                    started_at, finished_at, pushed_to_hub, hub_error, created_at
                )
                VALUES (
                    @profileId, @shopId, @shopName, @completeStatusesJson, @statsJson, @itemsJson,
                    @itemCount, @liveCount, @draftCount, @violationCount, @reviewingCount,
                    @startedAt, @finishedAt, 0, NULL, @createdAt
                );
                SELECT last_insert_rowid();
                """;
            insertCmd.Parameters.AddWithValue("@profileId", profileId);
            insertCmd.Parameters.AddWithValue("@shopId", snapshot.ShopId);
            insertCmd.Parameters.AddWithValue("@shopName", DbValue(shopName));
            insertCmd.Parameters.AddWithValue("@completeStatusesJson", completeStatusesJson);
            insertCmd.Parameters.AddWithValue("@statsJson", DbValue(statsJson));
            insertCmd.Parameters.AddWithValue("@itemsJson", itemsJson);
            insertCmd.Parameters.AddWithValue("@itemCount", items.Count);
            insertCmd.Parameters.AddWithValue("@liveCount", liveCount);
            insertCmd.Parameters.AddWithValue("@draftCount", draftCount);
            insertCmd.Parameters.AddWithValue("@violationCount", violationCount);
            insertCmd.Parameters.AddWithValue("@reviewingCount", reviewingCount);
            insertCmd.Parameters.AddWithValue("@startedAt", DbValue(NullIfEmpty(snapshot.StartedAt)));
            insertCmd.Parameters.AddWithValue("@finishedAt", DbValue(NullIfEmpty(snapshot.FinishedAt)));
            insertCmd.Parameters.AddWithValue("@createdAt", now);

            snapshotId = Convert.ToInt64(insertCmd.ExecuteScalar(), CultureInfo.InvariantCulture);
        }

        var updatedRows = 0;
        if (normalizedRowKey is not null)
        {
            using var updateByRowKeyCmd = conn.CreateCommand();
            updateByRowKeyCmd.Transaction = tx;
            updateByRowKeyCmd.CommandText = """
                UPDATE discovered_shops
                SET shop_id = @shopId,
                    shop_name = COALESCE(@shopName, shop_name),
                    last_seen_at = @now,
                    last_sync_at = @now,
                    live_count = @liveCount,
                    draft_count = @draftCount,
                    violation_count = @violationCount,
                    reviewing_count = @reviewingCount
                WHERE profile_id = @profileId AND row_key = @rowKey;
                """;
            updateByRowKeyCmd.Parameters.AddWithValue("@shopId", snapshot.ShopId);
            updateByRowKeyCmd.Parameters.AddWithValue("@shopName", DbValue(shopName));
            updateByRowKeyCmd.Parameters.AddWithValue("@now", now);
            updateByRowKeyCmd.Parameters.AddWithValue("@liveCount", liveCount);
            updateByRowKeyCmd.Parameters.AddWithValue("@draftCount", draftCount);
            updateByRowKeyCmd.Parameters.AddWithValue("@violationCount", violationCount);
            updateByRowKeyCmd.Parameters.AddWithValue("@reviewingCount", reviewingCount);
            updateByRowKeyCmd.Parameters.AddWithValue("@profileId", profileId);
            updateByRowKeyCmd.Parameters.AddWithValue("@rowKey", normalizedRowKey);
            updatedRows = updateByRowKeyCmd.ExecuteNonQuery();
        }
        else
        {
            using var updateByShopIdCmd = conn.CreateCommand();
            updateByShopIdCmd.Transaction = tx;
            updateByShopIdCmd.CommandText = """
                UPDATE discovered_shops
                SET shop_name = COALESCE(@shopName, shop_name),
                    last_seen_at = @now,
                    last_sync_at = @now,
                    live_count = @liveCount,
                    draft_count = @draftCount,
                    violation_count = @violationCount,
                    reviewing_count = @reviewingCount
                WHERE profile_id = @profileId AND shop_id = @shopId;
                """;
            updateByShopIdCmd.Parameters.AddWithValue("@shopName", DbValue(shopName));
            updateByShopIdCmd.Parameters.AddWithValue("@now", now);
            updateByShopIdCmd.Parameters.AddWithValue("@liveCount", liveCount);
            updateByShopIdCmd.Parameters.AddWithValue("@draftCount", draftCount);
            updateByShopIdCmd.Parameters.AddWithValue("@violationCount", violationCount);
            updateByShopIdCmd.Parameters.AddWithValue("@reviewingCount", reviewingCount);
            updateByShopIdCmd.Parameters.AddWithValue("@profileId", profileId);
            updateByShopIdCmd.Parameters.AddWithValue("@shopId", snapshot.ShopId);
            updatedRows = updateByShopIdCmd.ExecuteNonQuery();
        }

        if (updatedRows == 0)
        {
            var insertRowKey = normalizedRowKey ?? snapshot.ShopId.ToString(CultureInfo.InvariantCulture);
            using var insertShopCmd = conn.CreateCommand();
            insertShopCmd.Transaction = tx;
            insertShopCmd.CommandText = """
                INSERT INTO discovered_shops (
                    profile_id, row_key, shop_id, shop_name, last_seen_at, last_sync_at,
                    live_count, draft_count, violation_count, reviewing_count
                )
                VALUES (
                    @profileId, @rowKey, @shopId, @shopName, @now, @now,
                    @liveCount, @draftCount, @violationCount, @reviewingCount
                )
                ON CONFLICT(profile_id, row_key) DO UPDATE SET
                    shop_id = excluded.shop_id,
                    shop_name = COALESCE(excluded.shop_name, discovered_shops.shop_name),
                    last_seen_at = excluded.last_seen_at,
                    last_sync_at = excluded.last_sync_at,
                    live_count = excluded.live_count,
                    draft_count = excluded.draft_count,
                    violation_count = excluded.violation_count,
                    reviewing_count = excluded.reviewing_count;
                """;
            insertShopCmd.Parameters.AddWithValue("@profileId", profileId);
            insertShopCmd.Parameters.AddWithValue("@rowKey", insertRowKey);
            insertShopCmd.Parameters.AddWithValue("@shopId", snapshot.ShopId);
            insertShopCmd.Parameters.AddWithValue("@shopName", DbValue(shopName));
            insertShopCmd.Parameters.AddWithValue("@now", now);
            insertShopCmd.Parameters.AddWithValue("@liveCount", liveCount);
            insertShopCmd.Parameters.AddWithValue("@draftCount", draftCount);
            insertShopCmd.Parameters.AddWithValue("@violationCount", violationCount);
            insertShopCmd.Parameters.AddWithValue("@reviewingCount", reviewingCount);
            insertShopCmd.ExecuteNonQuery();
        }

        tx.Commit();
        return snapshotId;
    }

    public void UpdateSnapshotPushStatus(long snapshotId, bool pushed, string? hubError)
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            UPDATE sync_snapshots
            SET pushed_to_hub = @pushed,
                hub_error = @hubError
            WHERE id = @id;
            """;
        cmd.Parameters.AddWithValue("@id", snapshotId);
        cmd.Parameters.AddWithValue("@pushed", pushed ? 1 : 0);
        cmd.Parameters.AddWithValue("@hubError", DbValue(NullIfEmpty(hubError)));
        cmd.ExecuteNonQuery();
    }

    public SyncLatestSnapshotResult GetLatestSnapshot(long shopId, int sampleLimit = DefaultSampleItemLimit)
    {
        if (shopId <= 0)
        {
            throw new SidecarValidationException("shopId must be greater than 0.");
        }

        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT
                id, shop_id, shop_name, complete_statuses_json, stats_json, items_json,
                item_count, live_count, draft_count, violation_count, reviewing_count,
                started_at, finished_at, pushed_to_hub, hub_error, created_at
            FROM sync_snapshots
            WHERE shop_id = @shopId
            ORDER BY id DESC
            LIMIT 1;
            """;
        cmd.Parameters.AddWithValue("@shopId", shopId);

        using var reader = cmd.ExecuteReader();
        if (!reader.Read())
        {
            return new SyncLatestSnapshotResult(false);
        }

        var completeStatusesJson = reader.GetString(3);
        var statsJson = reader.IsDBNull(4) ? null : reader.GetString(4);
        var itemsJson = reader.GetString(5);

        var completeStatuses = JsonSerializer.Deserialize<List<string>>(completeStatusesJson, SidecarJson.Options) ?? [];
        JsonElement? stats = null;
        if (!string.IsNullOrWhiteSpace(statsJson))
        {
            using var doc = JsonDocument.Parse(statsJson);
            stats = doc.RootElement.Clone();
        }

        var allItems = JsonSerializer.Deserialize<List<SellerShopProductItem>>(itemsJson, SidecarJson.Options) ?? [];
        var sampleItems = sampleLimit > 0 && allItems.Count > sampleLimit
            ? allItems.GetRange(0, sampleLimit)
            : allItems;

        var summary = new SyncSnapshotSummary(
            SnapshotId: reader.GetInt64(0),
            ShopId: reader.GetInt64(1),
            ShopName: reader.IsDBNull(2) ? null : reader.GetString(2),
            CompleteStatuses: completeStatuses,
            Stats: stats,
            ItemCount: reader.GetInt32(6),
            LiveCount: reader.GetInt32(7),
            DraftCount: reader.GetInt32(8),
            ViolationCount: reader.GetInt32(9),
            ReviewingCount: reader.GetInt32(10),
            StartedAt: reader.IsDBNull(11) ? null : reader.GetString(11),
            FinishedAt: reader.IsDBNull(12) ? null : reader.GetString(12),
            PushedToHub: reader.GetInt64(13) != 0,
            HubError: reader.IsDBNull(14) ? null : reader.GetString(14),
            CreatedAt: reader.GetString(15));

        return new SyncLatestSnapshotResult(true, summary, sampleItems);
    }

    public PmExportSettingsDto GetPmExportSettings()
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT size_chart_image_path, export_directory, skip_missing_hub_images,
                   shared_workbook_path, shared_sheet_mode, shared_sheet,
                   shared_from_row, shared_to_row, shared_template_paths_json,
                   drop_out_of_stock, allow_duplicate_links, auto_upload_category,
                   local_video_directory, video_source_path, video_source_sheet
            FROM pm_export_settings
            WHERE id = 1;
            """;

        using var reader = cmd.ExecuteReader();
        if (!reader.Read())
        {
            return DefaultPmExportSettings();
        }

        var templatesJson = reader.GetString(8);
        List<string> templates;
        try
        {
            templates = JsonSerializer.Deserialize<List<string>>(templatesJson, SidecarJson.Options) ?? [];
        }
        catch (JsonException)
        {
            templates = [];
        }

        var autoUploadCategory = reader.IsDBNull(11) ? string.Empty : reader.GetString(11).Trim();
        if (autoUploadCategory.Length == 0)
        {
            autoUploadCategory = DefaultAutoUploadCategory;
        }

        return new PmExportSettingsDto(
            SizeChartImagePath: reader.GetString(0),
            ExportDirectory: reader.GetString(1),
            SkipMissingHubImages: reader.GetInt64(2) != 0,
            SharedWorkbookPath: reader.GetString(3),
            SharedSheetMode: NormalizeSheetMode(reader.GetString(4)),
            SharedSheet: reader.GetString(5),
            SharedFromRow: reader.GetInt32(6),
            SharedToRow: reader.GetInt32(7),
            SharedTemplatePaths: CleanPaths(templates),
            DropOutOfStock: reader.GetInt64(9) != 0,
            AllowDuplicateLinks: reader.GetInt64(10) != 0,
            AutoUploadCategory: autoUploadCategory,
            LocalVideoDirectory: reader.IsDBNull(12) ? string.Empty : reader.GetString(12),
            VideoSourcePath: reader.IsDBNull(13) ? string.Empty : reader.GetString(13),
            VideoSourceSheet: reader.IsDBNull(14) ? string.Empty : reader.GetString(14));
    }

    public PmExportSettingsDto SavePmExportSettings(
        PmExportSettingsDto input,
        bool preserveLocalVideoDirectory = false,
        bool preserveVideoSourcePath = false,
        bool preserveVideoSourceSheet = false)
    {
        ArgumentNullException.ThrowIfNull(input);

        var mode = NormalizeSheetMode(input.SharedSheetMode, strict: true);
        if (input.SharedFromRow < 0)
        {
            throw new SidecarValidationException("sharedFromRow must be >= 0.");
        }

        if (input.SharedToRow < 0)
        {
            throw new SidecarValidationException("sharedToRow must be >= 0.");
        }

        if (input.SharedToRow > 0 && input.SharedFromRow > 0 && input.SharedToRow < input.SharedFromRow)
        {
            throw new SidecarValidationException($"sharedToRow ({input.SharedToRow}) must be >= sharedFromRow ({input.SharedFromRow}).");
        }

        return RunWriteWithRetry(() =>
        {
            using var conn = OpenConnection();
            using var tx = conn.BeginTransaction();
            var existingCategory = string.Empty;
            var existingLocalVideoDir = string.Empty;
            var existingVideoSourcePath = string.Empty;
            var existingVideoSourceSheet = string.Empty;
            using (var readExistingCmd = conn.CreateCommand())
            {
                readExistingCmd.Transaction = tx;
                readExistingCmd.CommandText = """
                    SELECT auto_upload_category, local_video_directory, video_source_path, video_source_sheet
                    FROM pm_export_settings
                    WHERE id = 1;
                    """;
                using var reader = readExistingCmd.ExecuteReader();
                if (reader.Read())
                {
                    existingCategory = reader.IsDBNull(0) ? string.Empty : reader.GetString(0).Trim();
                    existingLocalVideoDir = reader.IsDBNull(1) ? string.Empty : reader.GetString(1);
                    existingVideoSourcePath = reader.IsDBNull(2) ? string.Empty : reader.GetString(2);
                    existingVideoSourceSheet = reader.IsDBNull(3) ? string.Empty : reader.GetString(3);
                }
            }

            var incomingCategory = (input.AutoUploadCategory ?? string.Empty).Trim();
            var autoUploadCategory = incomingCategory.Length > 0
                ? incomingCategory
                : string.IsNullOrEmpty(existingCategory) ? DefaultAutoUploadCategory : existingCategory;

            var localVideoDirectory = preserveLocalVideoDirectory || input.LocalVideoDirectory is null
                ? existingLocalVideoDir
                : input.LocalVideoDirectory.Trim();
            var videoSourcePath = preserveVideoSourcePath || input.VideoSourcePath is null
                ? existingVideoSourcePath
                : input.VideoSourcePath.Trim();
            var videoSourceSheet = preserveVideoSourceSheet || input.VideoSourceSheet is null
                ? existingVideoSourceSheet
                : input.VideoSourceSheet.Trim();

            var normalized = new PmExportSettingsDto(
                SizeChartImagePath: (input.SizeChartImagePath ?? string.Empty).Trim(),
                ExportDirectory: (input.ExportDirectory ?? string.Empty).Trim(),
                SkipMissingHubImages: input.SkipMissingHubImages,
                SharedWorkbookPath: (input.SharedWorkbookPath ?? string.Empty).Trim(),
                SharedSheetMode: mode,
                SharedSheet: (input.SharedSheet ?? string.Empty).Trim(),
                SharedFromRow: input.SharedFromRow,
                SharedToRow: input.SharedToRow,
                SharedTemplatePaths: CleanPaths(input.SharedTemplatePaths ?? []),
                DropOutOfStock: input.DropOutOfStock,
                AllowDuplicateLinks: input.AllowDuplicateLinks,
                AutoUploadCategory: autoUploadCategory,
                LocalVideoDirectory: localVideoDirectory,
                VideoSourcePath: videoSourcePath,
                VideoSourceSheet: videoSourceSheet);

            var templatesJson = JsonSerializer.Serialize(normalized.SharedTemplatePaths, SidecarJson.Options);
            var now = UtcNowIso();

            SavePmExportSettingsCore(conn, tx, normalized, templatesJson, now);
            tx.Commit();
            return normalized;
        });
    }

    public List<PmExportShopDto> ListPmExportShops()
    {
        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();
        EnsureAllShopExportConfigs(conn, tx);
        var list = QueryPmExportShops(conn, tx, null);
        tx.Commit();
        return list;
    }

    public PmExportShopDto SavePmShopExportConfig(PmSaveShopExportConfigInput input)
    {
        ArgumentNullException.ThrowIfNull(input);
        if (input.DiscoveredShopId <= 0)
        {
            throw new SidecarValidationException("discoveredShopId must be greater than 0.");
        }

        ValidateShopDefaults(input.StockPerVariation, input.WeightGrams, input.LengthCm, input.WidthCm, input.HeightCm);

        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();
        EnsureShopExportConfig(conn, tx, input.DiscoveredShopId);

        var setClauses = new List<string>
        {
            "stock_per_variation = @stock",
            "weight_grams = @weight",
            "length_cm = @length",
            "width_cm = @width",
            "height_cm = @height",
            "updated_at = @now",
        };
        if (input.ManualSheet is not null)
        {
            setClauses.Add("manual_sheet = @manualSheet");
        }

        if (input.IsExcelExported.HasValue)
        {
            setClauses.Add("is_excel_exported = @exported");
        }

        using (var cmd = conn.CreateCommand())
        {
            cmd.Transaction = tx;
            cmd.CommandText = $"""
                UPDATE pm_shop_export_configs
                SET {string.Join(", ", setClauses)}
                WHERE discovered_shop_id = @id;
                """;
            cmd.Parameters.AddWithValue("@id", input.DiscoveredShopId);
            cmd.Parameters.AddWithValue("@stock", input.StockPerVariation);
            cmd.Parameters.AddWithValue("@weight", input.WeightGrams);
            cmd.Parameters.AddWithValue("@length", input.LengthCm);
            cmd.Parameters.AddWithValue("@width", input.WidthCm);
            cmd.Parameters.AddWithValue("@height", input.HeightCm);
            cmd.Parameters.AddWithValue("@now", UtcNowIso());
            if (input.ManualSheet is not null)
            {
                cmd.Parameters.AddWithValue("@manualSheet", input.ManualSheet.Trim());
            }

            if (input.IsExcelExported.HasValue)
            {
                cmd.Parameters.AddWithValue("@exported", input.IsExcelExported.Value ? 1 : 0);
            }

            cmd.ExecuteNonQuery();
        }

        var updated = QueryPmExportShops(conn, tx, input.DiscoveredShopId).SingleOrDefault()
            ?? throw new SidecarValidationException($"Discovered shop id {input.DiscoveredShopId} was not found.");
        tx.Commit();
        return updated;
    }

    public void SetShopExcelExported(long discoveredShopId, bool exported)
    {
        if (discoveredShopId <= 0)
        {
            throw new SidecarValidationException("discoveredShopId must be greater than 0.");
        }

        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();
        EnsureShopExportConfig(conn, tx, discoveredShopId);
        using (var cmd = conn.CreateCommand())
        {
            cmd.Transaction = tx;
            cmd.CommandText = """
                UPDATE pm_shop_export_configs
                SET is_excel_exported = @exported,
                    updated_at = @now
                WHERE discovered_shop_id = @id;
                """;
            cmd.Parameters.AddWithValue("@id", discoveredShopId);
            cmd.Parameters.AddWithValue("@exported", exported ? 1 : 0);
            cmd.Parameters.AddWithValue("@now", UtcNowIso());
            cmd.ExecuteNonQuery();
        }

        tx.Commit();
    }

    public void ResetAllExcelExported()
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            UPDATE pm_shop_export_configs
            SET is_excel_exported = 0,
                updated_at = @now;
            """;
        cmd.Parameters.AddWithValue("@now", UtcNowIso());
        cmd.ExecuteNonQuery();
    }

    public static string GetLegacySellerAccountsPath() =>
        Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
            "ShopeeBackend",
            "Workspace",
            "upload",
            "seller-accounts.json");

    public static string GetLegacyLocalMediaPath() =>
        Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
            "ShopeeBackend",
            "Workspace",
            "shared",
            "local-media.json");

    private static readonly HashSet<string> ValidVideoRoundStatuses = new(StringComparer.Ordinal)
    {
        "done",
        "rejected",
    };

    public List<PmVideoRoundShopDto> GetPmVideoRound(long profileId)
    {
        if (profileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT profile_id, row_key, shop_id, shop_name, status, summary, updated_at
            FROM pm_video_round_shops
            WHERE profile_id = @profileId
            ORDER BY updated_at ASC, row_key ASC;
            """;
        cmd.Parameters.AddWithValue("@profileId", profileId);

        var list = new List<PmVideoRoundShopDto>();
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            list.Add(new PmVideoRoundShopDto(
                ProfileId: reader.GetInt64(0),
                RowKey: reader.GetString(1),
                ShopId: reader.IsDBNull(2) ? null : reader.GetInt64(2),
                ShopName: reader.IsDBNull(3) ? null : reader.GetString(3),
                Status: reader.GetString(4),
                Summary: reader.GetString(5),
                UpdatedAt: reader.GetString(6)));
        }

        return list;
    }

    public void UpsertPmVideoRoundShop(
        long profileId,
        string rowKey,
        long? shopId,
        string? shopName,
        string status,
        string summary)
    {
        if (profileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        var normalizedRowKey = (rowKey ?? string.Empty).Trim();
        if (normalizedRowKey.Length == 0)
        {
            throw new SidecarValidationException("rowKey is required.");
        }

        var normalizedStatus = (status ?? string.Empty).Trim().ToLowerInvariant();
        if (!ValidVideoRoundStatuses.Contains(normalizedStatus))
        {
            throw new SidecarValidationException("status must be 'done' or 'rejected'.");
        }

        var now = UtcNowIso();
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            INSERT INTO pm_video_round_shops (
                profile_id, row_key, shop_id, shop_name, status, summary, updated_at
            )
            VALUES (
                @profileId, @rowKey, @shopId, @shopName, @status, @summary, @now
            )
            ON CONFLICT(profile_id, row_key) DO UPDATE SET
                shop_id = excluded.shop_id,
                shop_name = excluded.shop_name,
                status = excluded.status,
                summary = excluded.summary,
                updated_at = excluded.updated_at;
            """;
        cmd.Parameters.AddWithValue("@profileId", profileId);
        cmd.Parameters.AddWithValue("@rowKey", normalizedRowKey);
        cmd.Parameters.AddWithValue("@shopId", shopId.HasValue ? shopId.Value : DBNull.Value);
        cmd.Parameters.AddWithValue("@shopName", DbValue(NullIfEmpty(shopName)));
        cmd.Parameters.AddWithValue("@status", normalizedStatus);
        cmd.Parameters.AddWithValue("@summary", (summary ?? string.Empty).Trim());
        cmd.Parameters.AddWithValue("@now", now);
        cmd.ExecuteNonQuery();
    }

    public int ResetPmVideoRound(long profileId)
    {
        if (profileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "DELETE FROM pm_video_round_shops WHERE profile_id = @profileId;";
        cmd.Parameters.AddWithValue("@profileId", profileId);
        return cmd.ExecuteNonQuery();
    }

    /// <summary>
    /// Strictly read-only import of non-secret settings and per-shop export fields from legacy <c>seller-accounts.json</c>
    /// and optional <c>videosDir</c> from <c>local-media.json</c> when <c>localVideoDirectory</c> is currently empty.
    /// Never reads, stores, or logs passwords, email passwords, or proxy keys.
    /// </summary>
    public PmImportLegacyResultDto ImportLegacyProductManConfig(
        string? legacyPathOverride = null,
        string? localMediaPathOverride = null)
    {
        var path = string.IsNullOrWhiteSpace(legacyPathOverride)
            ? GetLegacySellerAccountsPath()
            : legacyPathOverride.Trim();
        var currentSettings = GetPmExportSettings();
        var importedVideosDir = string.IsNullOrWhiteSpace(currentSettings.LocalVideoDirectory)
            ? TryReadLegacyVideosDir(localMediaPathOverride)
            : null;

        if (!File.Exists(path))
        {
            if (!string.IsNullOrEmpty(importedVideosDir))
            {
                var videoOnlySettings = currentSettings with { LocalVideoDirectory = importedVideosDir };
                using var conn = OpenConnection();
                var templatesJson = JsonSerializer.Serialize(videoOnlySettings.SharedTemplatePaths, SidecarJson.Options);
                SavePmExportSettingsCore(conn, null, videoOnlySettings, templatesJson, UtcNowIso());
                return new PmImportLegacyResultDto(
                    ImportedSettings: true,
                    MatchedShops: 0,
                    LegacyAccountCount: 0,
                    Message: $"Đã nhập thư mục video cục bộ từ local-media.json ({importedVideosDir}). Không tìm thấy {path}.");
            }

            return new PmImportLegacyResultDto(
                ImportedSettings: false,
                MatchedShops: 0,
                LegacyAccountCount: 0,
                Message: $"Không tìm thấy cấu hình cũ tại {path}.");
        }

        byte[] bytes;
        using (var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
        {
            bytes = new byte[fs.Length];
            fs.ReadExactly(bytes);
        }

        ReadOnlyMemory<byte> jsonMemory = bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF
            ? bytes.AsMemory(3)
            : bytes;

        using var doc = JsonDocument.Parse(jsonMemory);
        var root = doc.RootElement;
        if (root.ValueKind != JsonValueKind.Object)
        {
            throw new SidecarValidationException("Cấu hình cũ không hợp lệ (gốc JSON không phải object).");
        }

        var importedSettings = false;
        PmExportSettingsDto? nextSettings = null;
        if (TryGetPropertyIgnoreCase(root, "Settings", out var settingsEl) && settingsEl.ValueKind == JsonValueKind.Object)
        {
            var current = currentSettings;
            var sizeChart = ReadStringIgnoreCase(settingsEl, "SizeChartImagePath") ?? current.SizeChartImagePath;
            var exportDir = ReadStringIgnoreCase(settingsEl, "ExportDirectory") ?? current.ExportDirectory;
            var skipMissing = ReadBoolIgnoreCase(settingsEl, "SkipMissingHubImages") ?? current.SkipMissingHubImages;
            var workbook = ReadStringIgnoreCase(settingsEl, "SharedWorkbookPath") ?? current.SharedWorkbookPath;
            var mode = ReadLegacySheetMode(settingsEl) ?? current.SharedSheetMode;
            var sharedSheet = ReadStringIgnoreCase(settingsEl, "SharedSheet") ?? current.SharedSheet;
            var fromRow = ReadIntIgnoreCase(settingsEl, "SharedFromRow") ?? current.SharedFromRow;
            var toRow = ReadIntIgnoreCase(settingsEl, "SharedToRow") ?? current.SharedToRow;
            if (fromRow < 0) fromRow = 0;
            if (toRow < 0) toRow = 0;
            var templates = ReadStringListIgnoreCase(settingsEl, "SharedTemplatePaths") ?? current.SharedTemplatePaths;

            nextSettings = new PmExportSettingsDto(
                SizeChartImagePath: sizeChart.Trim(),
                ExportDirectory: exportDir.Trim(),
                SkipMissingHubImages: skipMissing,
                SharedWorkbookPath: workbook.Trim(),
                SharedSheetMode: mode,
                SharedSheet: sharedSheet.Trim(),
                SharedFromRow: fromRow,
                SharedToRow: toRow,
                SharedTemplatePaths: CleanPaths(templates),
                DropOutOfStock: current.DropOutOfStock,
                AllowDuplicateLinks: current.AllowDuplicateLinks,
                AutoUploadCategory: current.AutoUploadCategory,
                LocalVideoDirectory: !string.IsNullOrEmpty(importedVideosDir) ? importedVideosDir : current.LocalVideoDirectory,
                VideoSourcePath: current.VideoSourcePath,
                VideoSourceSheet: current.VideoSourceSheet);
            importedSettings = true;
        }
        else if (!string.IsNullOrEmpty(importedVideosDir))
        {
            nextSettings = currentSettings with { LocalVideoDirectory = importedVideosDir };
            importedSettings = true;
        }

        var legacyAccounts = new List<LegacyShopPatch>();
        if (TryGetPropertyIgnoreCase(root, "Accounts", out var accountsEl) && accountsEl.ValueKind == JsonValueKind.Array)
        {
            foreach (var acc in accountsEl.EnumerateArray())
            {
                if (acc.ValueKind != JsonValueKind.Object) continue;

                // Explicitly read ONLY non-secret whitelisted fields; never touch passwords or proxy properties.
                var label = ReadStringIgnoreCase(acc, "Label");
                var shopeeShopId = ReadLongIgnoreCase(acc, "ShopeeShopId");
                var imageKey = ReadStringIgnoreCase(acc, "ImageKey")?.Trim();
                if (!IsValidLegacyImageKey(imageKey))
                {
                    imageKey = null;
                }

                int? stock = null, weight = null, length = null, width = null, height = null;
                if (TryGetPropertyIgnoreCase(acc, "Defaults", out var defEl) && defEl.ValueKind == JsonValueKind.Object)
                {
                    stock = ReadIntIgnoreCase(defEl, "StockPerVariation");
                    weight = ReadIntIgnoreCase(defEl, "WeightGrams");
                    length = ReadIntIgnoreCase(defEl, "LengthCm");
                    width = ReadIntIgnoreCase(defEl, "WidthCm");
                    height = ReadIntIgnoreCase(defEl, "HeightCm");
                }

                string? sheet = null;
                if (TryGetPropertyIgnoreCase(acc, "Source", out var srcEl) && srcEl.ValueKind == JsonValueKind.Object)
                {
                    var s = ReadStringIgnoreCase(srcEl, "Sheet")?.Trim();
                    if (!string.IsNullOrEmpty(s)) sheet = s;
                }

                legacyAccounts.Add(new LegacyShopPatch(shopeeShopId, label, imageKey, stock, weight, length, width, height, sheet));
            }
        }

        var matchedShops = 0;
        var now = UtcNowIso();
        using (var conn = OpenConnection())
        using (var tx = conn.BeginTransaction())
        {
            if (importedSettings && nextSettings is not null)
            {
                var templatesJson = JsonSerializer.Serialize(nextSettings.SharedTemplatePaths, SidecarJson.Options);
                SavePmExportSettingsCore(conn, tx, nextSettings, templatesJson, now);
            }

            EnsureAllShopExportConfigs(conn, tx);
            var shops = QueryPmExportShops(conn, tx, null);

            foreach (var shop in shops)
            {
                LegacyShopPatch? match = null;
                if (shop.ShopId is > 0)
                {
                    match = legacyAccounts.FirstOrDefault(a => a.ShopeeShopId is > 0 && a.ShopeeShopId.Value == shop.ShopId.Value);
                }

                if (match is null && !string.IsNullOrWhiteSpace(shop.ShopName))
                {
                    var targetNorm = BulkExportSheetMatcher.Normalize(shop.ShopName);
                    if (targetNorm.Length > 0)
                    {
                        match = legacyAccounts.FirstOrDefault(a =>
                            !string.IsNullOrWhiteSpace(a.Label)
                            && string.Equals(BulkExportSheetMatcher.Normalize(a.Label), targetNorm, StringComparison.OrdinalIgnoreCase));
                    }
                }

                if (match is null) continue;

                var stock = match.Stock is >= 0 and <= SellerDefaults.MaxStock ? match.Stock.Value : shop.StockPerVariation;
                var weight = match.Weight is > 0 ? match.Weight.Value : shop.WeightGrams;
                var length = match.Length is > 0 ? match.Length.Value : shop.LengthCm;
                var width = match.Width is > 0 ? match.Width.Value : shop.WidthCm;
                var height = match.Height is > 0 ? match.Height.Value : shop.HeightCm;
                var imageKey = match.ImageKey ?? shop.ImageKey;
                var manualSheet = !string.IsNullOrEmpty(match.Sheet) ? match.Sheet : shop.ManualSheet;

                using var cmd = conn.CreateCommand();
                cmd.Transaction = tx;
                cmd.CommandText = """
                    UPDATE pm_shop_export_configs
                    SET image_key = @imageKey,
                        stock_per_variation = @stock,
                        weight_grams = @weight,
                        length_cm = @length,
                        width_cm = @width,
                        height_cm = @height,
                        manual_sheet = @manualSheet,
                        updated_at = @now
                    WHERE discovered_shop_id = @id;
                    """;
                cmd.Parameters.AddWithValue("@id", shop.DiscoveredShopId);
                cmd.Parameters.AddWithValue("@imageKey", imageKey);
                cmd.Parameters.AddWithValue("@stock", stock);
                cmd.Parameters.AddWithValue("@weight", weight);
                cmd.Parameters.AddWithValue("@length", length);
                cmd.Parameters.AddWithValue("@width", width);
                cmd.Parameters.AddWithValue("@height", height);
                cmd.Parameters.AddWithValue("@manualSheet", manualSheet);
                cmd.Parameters.AddWithValue("@now", now);
                cmd.ExecuteNonQuery();
                matchedShops++;
            }

            tx.Commit();
        }

        var message = $"Đã nhập cấu hình cũ (chỉ đọc): {(importedSettings ? "đã cập nhật cài đặt chung" : "không có cài đặt chung")}, "
            + $"khớp {matchedShops}/{legacyAccounts.Count} shop (không đọc mật khẩu/proxy).";
        return new PmImportLegacyResultDto(importedSettings, matchedShops, legacyAccounts.Count, message);
    }

    internal static string MaskToken(string? token)
    {
        if (string.IsNullOrEmpty(token))
        {
            return string.Empty;
        }

        if (token.Length <= 6)
        {
            return new string('*', token.Length);
        }

        return "****" + token[^4..];
    }

    private void InitializeSchema()
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            PRAGMA journal_mode=WAL;
            PRAGMA foreign_keys=ON;

            CREATE TABLE IF NOT EXISTS browser_profiles (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                lane TEXT NOT NULL,
                login_type TEXT NOT NULL,
                subaccount_user TEXT NULL,
                proxy_url TEXT NULL,
                notes TEXT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS discovered_shops (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                profile_id INTEGER NOT NULL,
                row_key TEXT NOT NULL,
                shop_id INTEGER NULL,
                shop_name TEXT NULL,
                shop_login TEXT NULL,
                last_seen_at TEXT NOT NULL,
                last_sync_at TEXT NULL,
                live_count INTEGER NOT NULL DEFAULT 0,
                draft_count INTEGER NOT NULL DEFAULT 0,
                violation_count INTEGER NOT NULL DEFAULT 0,
                reviewing_count INTEGER NOT NULL DEFAULT 0,
                UNIQUE(profile_id, row_key),
                FOREIGN KEY (profile_id) REFERENCES browser_profiles(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS hub_settings (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                base_url TEXT NOT NULL,
                api_token TEXT NOT NULL,
                machine_code TEXT NOT NULL,
                auto_push_sync INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sync_snapshots (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                profile_id INTEGER NULL,
                shop_id INTEGER NOT NULL,
                shop_name TEXT NULL,
                complete_statuses_json TEXT NOT NULL,
                stats_json TEXT NULL,
                items_json TEXT NOT NULL,
                item_count INTEGER NOT NULL,
                live_count INTEGER NOT NULL,
                draft_count INTEGER NOT NULL,
                violation_count INTEGER NOT NULL,
                reviewing_count INTEGER NOT NULL,
                started_at TEXT NULL,
                finished_at TEXT NULL,
                pushed_to_hub INTEGER NOT NULL DEFAULT 0,
                hub_error TEXT NULL,
                created_at TEXT NOT NULL,
                FOREIGN KEY (profile_id) REFERENCES browser_profiles(id) ON DELETE SET NULL
            );

            CREATE TABLE IF NOT EXISTS pm_export_settings (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                size_chart_image_path TEXT NOT NULL DEFAULT '',
                export_directory TEXT NOT NULL DEFAULT '',
                skip_missing_hub_images INTEGER NOT NULL DEFAULT 0,
                shared_workbook_path TEXT NOT NULL DEFAULT '',
                shared_sheet_mode TEXT NOT NULL DEFAULT 'match',
                shared_sheet TEXT NOT NULL DEFAULT '',
                shared_from_row INTEGER NOT NULL DEFAULT 0,
                shared_to_row INTEGER NOT NULL DEFAULT 0,
                shared_template_paths_json TEXT NOT NULL DEFAULT '[]',
                drop_out_of_stock INTEGER NOT NULL DEFAULT 0,
                allow_duplicate_links INTEGER NOT NULL DEFAULT 1,
                auto_upload_category TEXT NOT NULL DEFAULT 'Thời Trang Nữ',
                local_video_directory TEXT NOT NULL DEFAULT '',
                video_source_path TEXT NOT NULL DEFAULT '',
                video_source_sheet TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS pm_video_round_shops (
                profile_id INTEGER NOT NULL,
                row_key TEXT NOT NULL,
                shop_id INTEGER,
                shop_name TEXT,
                status TEXT NOT NULL,
                summary TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL,
                PRIMARY KEY (profile_id, row_key)
            );

            CREATE TABLE IF NOT EXISTS pm_shop_export_configs (
                discovered_shop_id INTEGER PRIMARY KEY,
                image_key TEXT NOT NULL,
                stock_per_variation INTEGER NOT NULL DEFAULT 3369,
                weight_grams INTEGER NOT NULL DEFAULT 200,
                length_cm INTEGER NOT NULL DEFAULT 10,
                width_cm INTEGER NOT NULL DEFAULT 10,
                height_cm INTEGER NOT NULL DEFAULT 10,
                manual_sheet TEXT NOT NULL DEFAULT '',
                is_excel_exported INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT NOT NULL,
                FOREIGN KEY (discovered_shop_id) REFERENCES discovered_shops(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_discovered_shops_profile_shop
                ON discovered_shops (profile_id, shop_id);

            CREATE INDEX IF NOT EXISTS idx_sync_snapshots_shop_id
                ON sync_snapshots (shop_id, id DESC);

            INSERT INTO hub_settings (id, base_url, api_token, machine_code, auto_push_sync, updated_at)
            VALUES (1, '', '', '', 0, @now)
            ON CONFLICT(id) DO NOTHING;
            """;
        cmd.Parameters.AddWithValue("@now", UtcNowIso());
        cmd.ExecuteNonQuery();

        EnsurePmExportSettingsColumn(conn, "auto_upload_category", "TEXT NOT NULL DEFAULT 'Thời Trang Nữ'");
        EnsurePmExportSettingsColumn(conn, "local_video_directory", "TEXT NOT NULL DEFAULT ''");
        EnsurePmExportSettingsColumn(conn, "video_source_path", "TEXT NOT NULL DEFAULT ''");
        EnsurePmExportSettingsColumn(conn, "video_source_sheet", "TEXT NOT NULL DEFAULT ''");
        EnsureColumnExists(conn, "browser_profiles", "shopee_password", "TEXT NULL");
        EnsureColumnExists(conn, "browser_profiles", "phone", "TEXT NULL");
        EnsureColumnExists(conn, "browser_profiles", "verify_email", "TEXT NULL");
        EnsureColumnExists(conn, "browser_profiles", "verify_email_password", "TEXT NULL");
        RepairMismatchedNumericShopRows(conn);
        InitializeOrdersSchema(conn);
        InitMarketingSchema(conn);
        InitHarvestSchema(conn);
        MigrateUnifiedAccountsV1(conn);
    }

    private sealed record ProfileMigrationRow(
        long Id,
        string Name,
        string Lane,
        string LoginType,
        string? SubaccountUser,
        string? ProxyUrl,
        string? Notes,
        string? ShopeePassword,
        string? Phone,
        string? VerifyEmail,
        string? VerifyEmailPassword,
        string CreatedAt,
        string UpdatedAt);

    private sealed record ShopMigrationRow(
        long Id,
        string RowKey,
        long? ShopId,
        string? ShopName,
        string? ShopLogin,
        string? LastSyncAt,
        int LiveCount,
        int DraftCount,
        int ViolationCount,
        int ReviewingCount);

    private static void MigrateUnifiedAccountsV1(SqliteConnection conn)
    {
        if (string.Equals(GetAppSettingCore(conn, null, SettingKeySchemaUnifiedAccountsV1), "1", StringComparison.Ordinal))
        {
            return;
        }

        var now = UtcNowIso();
        using var tx = conn.BeginTransaction();

        // 1. Backfill subaccount_user when name is a subaccount login like "owner:staff" with no whitespace.
        var toBackfill = new List<(long Id, string SubaccountUser)>();
        using (var selCmd = conn.CreateCommand())
        {
            selCmd.Transaction = tx;
            selCmd.CommandText = """
                SELECT id, name
                FROM browser_profiles
                WHERE LOWER(TRIM(login_type)) = 'subaccount'
                  AND (subaccount_user IS NULL OR TRIM(subaccount_user) = '');
                """;
            using var reader = selCmd.ExecuteReader();
            while (reader.Read())
            {
                var id = reader.GetInt64(0);
                var trimmed = (reader.IsDBNull(1) ? string.Empty : reader.GetString(1)).Trim();
                var colonIdx = trimmed.IndexOf(':');
                if (colonIdx > 0 && colonIdx < trimmed.Length - 1 && !trimmed.Any(char.IsWhiteSpace))
                {
                    toBackfill.Add((id, trimmed));
                }
            }
        }

        foreach (var (id, subUser) in toBackfill)
        {
            using var updCmd = conn.CreateCommand();
            updCmd.Transaction = tx;
            updCmd.CommandText = "UPDATE browser_profiles SET subaccount_user = @sub WHERE id = @id;";
            updCmd.Parameters.AddWithValue("@sub", subUser);
            updCmd.Parameters.AddWithValue("@id", id);
            updCmd.ExecuteNonQuery();
        }

        // 2. Load all browser_profiles ordered by id ASC.
        var allProfiles = new List<ProfileMigrationRow>();
        using (var readAllCmd = conn.CreateCommand())
        {
            readAllCmd.Transaction = tx;
            readAllCmd.CommandText = """
                SELECT id, name, lane, login_type, subaccount_user, proxy_url, notes,
                       shopee_password, phone, verify_email, verify_email_password,
                       created_at, updated_at
                FROM browser_profiles
                ORDER BY id ASC;
                """;
            using var reader = readAllCmd.ExecuteReader();
            while (reader.Read())
            {
                allProfiles.Add(new ProfileMigrationRow(
                    Id: reader.GetInt64(0),
                    Name: reader.GetString(1),
                    Lane: reader.GetString(2),
                    LoginType: reader.GetString(3),
                    SubaccountUser: reader.IsDBNull(4) ? null : reader.GetString(4),
                    ProxyUrl: reader.IsDBNull(5) ? null : reader.GetString(5),
                    Notes: reader.IsDBNull(6) ? null : reader.GetString(6),
                    ShopeePassword: reader.IsDBNull(7) ? null : reader.GetString(7),
                    Phone: reader.IsDBNull(8) ? null : reader.GetString(8),
                    VerifyEmail: reader.IsDBNull(9) ? null : reader.GetString(9),
                    VerifyEmailPassword: reader.IsDBNull(10) ? null : reader.GetString(10),
                    CreatedAt: reader.GetString(11),
                    UpdatedAt: reader.GetString(12)));
            }
        }

        // 3. Group by canonical identity.
        var groups = allProfiles.GroupBy(p =>
            !string.IsNullOrWhiteSpace(p.SubaccountUser)
                ? "sub:" + p.SubaccountUser.Trim().ToLowerInvariant()
                : "name:" + p.LoginType.Trim().ToLowerInvariant() + "|" + p.Name.Trim().ToLowerInvariant(),
            StringComparer.Ordinal);

        // 4. Deduplicate groups with > 1 profile.
        var idRemap = new Dictionary<long, long>();
        foreach (var group in groups)
        {
            var members = group.ToList();
            if (members.Count <= 1)
            {
                continue;
            }

            var keeper = members
                .OrderBy(p => (p.Lane ?? string.Empty).Trim().ToLowerInvariant() switch
                {
                    "xem" => 0,
                    "orders" => 1,
                    "marketing" => 2,
                    _ => 3,
                })
                .ThenBy(p => p.Id)
                .First();
            var dups = members.Where(p => p.Id != keeper.Id).OrderBy(p => p.Id).ToList();
            var mergeOrder = new List<ProfileMigrationRow>(members.Count) { keeper };
            mergeOrder.AddRange(dups);

            var mergedSub = mergeOrder.Select(p => NullIfEmpty(p.SubaccountUser)).FirstOrDefault(v => v is not null);
            var mergedProxy = mergeOrder.Select(p => NullIfEmpty(p.ProxyUrl)).FirstOrDefault(v => v is not null);
            var mergedNotes = mergeOrder.Select(p => NullIfEmpty(p.Notes)).FirstOrDefault(v => v is not null);
            var mergedPassword = mergeOrder.Select(p => NullIfEmpty(p.ShopeePassword)).FirstOrDefault(v => v is not null);
            var mergedPhone = mergeOrder.Select(p => NullIfEmpty(p.Phone)).FirstOrDefault(v => v is not null);
            var mergedVerifyEmail = mergeOrder.Select(p => NullIfEmpty(p.VerifyEmail)).FirstOrDefault(v => v is not null);
            var mergedVerifyEmailPassword = mergeOrder.Select(p => NullIfEmpty(p.VerifyEmailPassword)).FirstOrDefault(v => v is not null);

            using (var updKeeperCmd = conn.CreateCommand())
            {
                updKeeperCmd.Transaction = tx;
                updKeeperCmd.CommandText = """
                    UPDATE browser_profiles
                    SET lane = 'xem',
                        subaccount_user = @sub,
                        proxy_url = @proxy,
                        notes = @notes,
                        shopee_password = @shopeePassword,
                        phone = @phone,
                        verify_email = @verifyEmail,
                        verify_email_password = @verifyEmailPassword
                    WHERE id = @keeperId;
                    """;
                updKeeperCmd.Parameters.AddWithValue("@sub", DbValue(mergedSub));
                updKeeperCmd.Parameters.AddWithValue("@proxy", DbValue(mergedProxy));
                updKeeperCmd.Parameters.AddWithValue("@notes", DbValue(mergedNotes));
                updKeeperCmd.Parameters.AddWithValue("@shopeePassword", DbValue(mergedPassword));
                updKeeperCmd.Parameters.AddWithValue("@phone", DbValue(mergedPhone));
                updKeeperCmd.Parameters.AddWithValue("@verifyEmail", DbValue(mergedVerifyEmail));
                updKeeperCmd.Parameters.AddWithValue("@verifyEmailPassword", DbValue(mergedVerifyEmailPassword));
                updKeeperCmd.Parameters.AddWithValue("@keeperId", keeper.Id);
                updKeeperCmd.ExecuteNonQuery();
            }

            var keeperShops = LoadShopsForMigration(conn, tx, keeper.Id)
                .ToDictionary(s => s.RowKey, StringComparer.Ordinal);

            foreach (var dup in dups)
            {
                idRemap[dup.Id] = keeper.Id;

                // discovered_shops & pm_shop_export_configs
                var dupShops = LoadShopsForMigration(conn, tx, dup.Id);
                foreach (var dupShop in dupShops)
                {
                    if (keeperShops.TryGetValue(dupShop.RowKey, out var keeperShop))
                    {
                        using (var mergeShopCmd = conn.CreateCommand())
                        {
                            mergeShopCmd.Transaction = tx;
                            mergeShopCmd.CommandText = """
                                UPDATE discovered_shops
                                SET shop_id = COALESCE(shop_id, @dupShopId),
                                    shop_name = COALESCE(NULLIF(shop_name, ''), @dupShopName),
                                    shop_login = COALESCE(NULLIF(shop_login, ''), @dupShopLogin),
                                    last_sync_at = COALESCE(last_sync_at, @dupLastSyncAt),
                                    live_count = MAX(live_count, @dupLive),
                                    draft_count = MAX(draft_count, @dupDraft),
                                    violation_count = MAX(violation_count, @dupViolation),
                                    reviewing_count = MAX(reviewing_count, @dupReviewing)
                                WHERE id = @keeperShopRowId;
                                """;
                            mergeShopCmd.Parameters.AddWithValue("@dupShopId", dupShop.ShopId.HasValue ? dupShop.ShopId.Value : DBNull.Value);
                            mergeShopCmd.Parameters.AddWithValue("@dupShopName", DbValue(dupShop.ShopName));
                            mergeShopCmd.Parameters.AddWithValue("@dupShopLogin", DbValue(dupShop.ShopLogin));
                            mergeShopCmd.Parameters.AddWithValue("@dupLastSyncAt", DbValue(dupShop.LastSyncAt));
                            mergeShopCmd.Parameters.AddWithValue("@dupLive", dupShop.LiveCount);
                            mergeShopCmd.Parameters.AddWithValue("@dupDraft", dupShop.DraftCount);
                            mergeShopCmd.Parameters.AddWithValue("@dupViolation", dupShop.ViolationCount);
                            mergeShopCmd.Parameters.AddWithValue("@dupReviewing", dupShop.ReviewingCount);
                            mergeShopCmd.Parameters.AddWithValue("@keeperShopRowId", keeperShop.Id);
                            mergeShopCmd.ExecuteNonQuery();
                        }

                        if (!HasShopExportConfig(conn, tx, keeperShop.Id) && HasShopExportConfig(conn, tx, dupShop.Id))
                        {
                            using var moveExportCfgCmd = conn.CreateCommand();
                            moveExportCfgCmd.Transaction = tx;
                            moveExportCfgCmd.CommandText = """
                                UPDATE pm_shop_export_configs
                                SET discovered_shop_id = @keeperShopRowId
                                WHERE discovered_shop_id = @dupShopRowId;
                                """;
                            moveExportCfgCmd.Parameters.AddWithValue("@keeperShopRowId", keeperShop.Id);
                            moveExportCfgCmd.Parameters.AddWithValue("@dupShopRowId", dupShop.Id);
                            moveExportCfgCmd.ExecuteNonQuery();
                        }
                    }
                    else
                    {
                        using var moveShopCmd = conn.CreateCommand();
                        moveShopCmd.Transaction = tx;
                        moveShopCmd.CommandText = "UPDATE discovered_shops SET profile_id = @keeperId WHERE id = @dupShopRowId;";
                        moveShopCmd.Parameters.AddWithValue("@keeperId", keeper.Id);
                        moveShopCmd.Parameters.AddWithValue("@dupShopRowId", dupShop.Id);
                        moveShopCmd.ExecuteNonQuery();
                        keeperShops[dupShop.RowKey] = dupShop;
                    }
                }

                // Remap child tables referencing profile_id.
                ExecuteProfileMigrationSql(conn, tx, keeper.Id, dup.Id, """
                    UPDATE sync_snapshots SET profile_id = @keeperId WHERE profile_id = @dupId;

                    INSERT OR IGNORE INTO pm_video_round_shops (profile_id, row_key, shop_id, shop_name, status, summary, updated_at)
                    SELECT @keeperId, row_key, shop_id, shop_name, status, summary, updated_at
                    FROM pm_video_round_shops
                    WHERE profile_id = @dupId;
                    DELETE FROM pm_video_round_shops WHERE profile_id = @dupId;

                    UPDATE orders SET profile_id = @keeperId WHERE profile_id = @dupId;
                    UPDATE orders_shop_return_state SET profile_id = @keeperId WHERE profile_id = @dupId;

                    INSERT OR IGNORE INTO orders_profile_settings (profile_id, pickup_province, invoice_dir, auto_prepare, auto_redownload_missing_slips, updated_at)
                    SELECT @keeperId, pickup_province, invoice_dir, auto_prepare, auto_redownload_missing_slips, updated_at
                    FROM orders_profile_settings
                    WHERE profile_id = @dupId;
                    DELETE FROM orders_profile_settings WHERE profile_id = @dupId;

                    INSERT OR IGNORE INTO pickup_address_alerts (profile_id, shop_login, province, created_at, dismissed_at, hub_rev, cho_day)
                    SELECT @keeperId, shop_login, province, created_at, dismissed_at, hub_rev, cho_day
                    FROM pickup_address_alerts
                    WHERE profile_id = @dupId;
                    DELETE FROM pickup_address_alerts WHERE profile_id = @dupId;
                    """);

                // marketing_configs: prefer customized config or marketing-lane row over default row.
                var dupMktState = GetMarketingConfigMigrationState(conn, tx, dup.Id);
                if (dupMktState.Exists)
                {
                    var keeperMktState = GetMarketingConfigMigrationState(conn, tx, keeper.Id);
                    if (!keeperMktState.Exists)
                    {
                        ExecuteProfileMigrationSql(conn, tx, keeper.Id, dup.Id,
                            "UPDATE marketing_configs SET profile_id = @keeperId WHERE profile_id = @dupId;");
                    }
                    else if (!keeperMktState.IsCustomized
                             && (dupMktState.IsCustomized
                                 || string.Equals(dup.Lane, "marketing", StringComparison.OrdinalIgnoreCase)))
                    {
                        ExecuteProfileMigrationSql(conn, tx, keeper.Id, dup.Id, """
                            DELETE FROM marketing_configs WHERE profile_id = @keeperId;
                            UPDATE marketing_configs SET profile_id = @keeperId WHERE profile_id = @dupId;
                            """);
                    }
                }

                // Remaining marketing tables (DELETE handled by FK ON DELETE CASCADE when dup profile is deleted).
                ExecuteProfileMigrationSql(conn, tx, keeper.Id, dup.Id, """
                    INSERT OR IGNORE INTO marketing_shop_results (
                        profile_id, day_key, shop_key, loai, shop_name, shop_login, status,
                        so_san_pham, so_khung_da_tao, so_tai_che, da_tao, bo_qua, ngay_mai_khong_do, loi, canh_bao_json, updated_at
                    )
                    SELECT
                        @keeperId, day_key, shop_key, loai, shop_name, shop_login, status,
                        so_san_pham, so_khung_da_tao, so_tai_che, da_tao, bo_qua, ngay_mai_khong_do, loi, canh_bao_json, updated_at
                    FROM marketing_shop_results
                    WHERE profile_id = @dupId;

                    INSERT OR IGNORE INTO marketing_progress_km_combo (profile_id, loai, shop_key, updated_at)
                    SELECT @keeperId, loai, shop_key, updated_at
                    FROM marketing_progress_km_combo
                    WHERE profile_id = @dupId;

                    INSERT OR IGNORE INTO marketing_progress_flash (profile_id, ngay_dich, shop_key, updated_at)
                    SELECT @keeperId, ngay_dich, shop_key, updated_at
                    FROM marketing_progress_flash
                    WHERE profile_id = @dupId;

                    INSERT OR IGNORE INTO marketing_progress_flash_meta (profile_id, ngay_dich, so_shop_tung_thay, updated_at)
                    SELECT @keeperId, ngay_dich, so_shop_tung_thay, updated_at
                    FROM marketing_progress_flash_meta
                    WHERE profile_id = @dupId;

                    INSERT OR IGNORE INTO marketing_flash_sku_progress (profile_id, shop_key, da_chay_item_ids_json, updated_at)
                    SELECT @keeperId, shop_key, da_chay_item_ids_json, updated_at
                    FROM marketing_flash_sku_progress
                    WHERE profile_id = @dupId;

                    DELETE FROM browser_profiles WHERE id = @dupId;
                    """);
            }
        }

        // 5. Remap profileIds inside orders_auto_loop_settings if any profiles were merged.
        if (idRemap.Count > 0)
        {
            var autoLoopJson = GetAppSettingCore(conn, tx, SettingKeyOrdersAutoLoop);
            if (!string.IsNullOrWhiteSpace(autoLoopJson))
            {
                try
                {
                    var parsed = JsonSerializer.Deserialize<Orders.OrdersAutoLoopSettingsDto>(autoLoopJson, SidecarJson.Options);
                    if (parsed?.ProfileIds is { Count: > 0 })
                    {
                        var remappedIds = parsed.ProfileIds
                            .Select(pid => idRemap.TryGetValue(pid, out var mapped) ? mapped : pid)
                            .Distinct()
                            .ToList();
                        var updatedLoop = parsed with { ProfileIds = remappedIds };
                        SetAppSettingCore(
                            conn,
                            tx,
                            SettingKeyOrdersAutoLoop,
                            JsonSerializer.Serialize(updatedLoop, SidecarJson.Options),
                            now);
                    }
                }
                catch (JsonException)
                {
                    // Ignore malformed settings JSON during migration.
                }
            }
        }

        // 6. Ensure every unified profile has a marketing_configs row.
        using (var ensureMktCmd = conn.CreateCommand())
        {
            ensureMktCmd.Transaction = tx;
            ensureMktCmd.CommandText = "INSERT OR IGNORE INTO marketing_configs (profile_id) SELECT id FROM browser_profiles;";
            ensureMktCmd.ExecuteNonQuery();
        }

        // 7. Record migration completion flag.
        SetAppSettingCore(conn, tx, SettingKeySchemaUnifiedAccountsV1, "1", now);
        tx.Commit();
    }

    private static List<ShopMigrationRow> LoadShopsForMigration(SqliteConnection conn, SqliteTransaction tx, long profileId)
    {
        var list = new List<ShopMigrationRow>();
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            SELECT id, row_key, shop_id, shop_name, shop_login, last_sync_at,
                   live_count, draft_count, violation_count, reviewing_count
            FROM discovered_shops
            WHERE profile_id = @profileId
            ORDER BY id ASC;
            """;
        cmd.Parameters.AddWithValue("@profileId", profileId);
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            list.Add(new ShopMigrationRow(
                Id: reader.GetInt64(0),
                RowKey: reader.GetString(1),
                ShopId: reader.IsDBNull(2) ? null : reader.GetInt64(2),
                ShopName: reader.IsDBNull(3) ? null : reader.GetString(3),
                ShopLogin: reader.IsDBNull(4) ? null : reader.GetString(4),
                LastSyncAt: reader.IsDBNull(5) ? null : reader.GetString(5),
                LiveCount: reader.GetInt32(6),
                DraftCount: reader.GetInt32(7),
                ViolationCount: reader.GetInt32(8),
                ReviewingCount: reader.GetInt32(9)));
        }

        return list;
    }

    private static bool HasShopExportConfig(SqliteConnection conn, SqliteTransaction tx, long discoveredShopId)
    {
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = "SELECT 1 FROM pm_shop_export_configs WHERE discovered_shop_id = @id LIMIT 1;";
        cmd.Parameters.AddWithValue("@id", discoveredShopId);
        return cmd.ExecuteScalar() is not null;
    }

    private static (bool Exists, bool IsCustomized) GetMarketingConfigMigrationState(
        SqliteConnection conn, SqliteTransaction tx, long profileId)
    {
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            SELECT cfg_updated_at, lan_chay_cuoi, combo_lan_chay_cuoi, flash_lan_chay_cuoi
            FROM marketing_configs
            WHERE profile_id = @id
            LIMIT 1;
            """;
        cmd.Parameters.AddWithValue("@id", profileId);
        using var reader = cmd.ExecuteReader();
        if (!reader.Read())
        {
            return (false, false);
        }

        var customized = !reader.IsDBNull(0) || !reader.IsDBNull(1) || !reader.IsDBNull(2) || !reader.IsDBNull(3);
        return (true, customized);
    }

    private static void ExecuteProfileMigrationSql(
        SqliteConnection conn, SqliteTransaction tx, long keeperId, long dupId, string sql)
    {
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = sql;
        cmd.Parameters.AddWithValue("@keeperId", keeperId);
        cmd.Parameters.AddWithValue("@dupId", dupId);
        cmd.ExecuteNonQuery();
    }

    private static void EnsurePmExportSettingsColumn(SqliteConnection conn, string columnName, string columnDef)
    {
        var hasColumn = false;
        using (var pragmaCmd = conn.CreateCommand())
        {
            pragmaCmd.CommandText = "PRAGMA table_info(pm_export_settings);";
            using var reader = pragmaCmd.ExecuteReader();
            while (reader.Read())
            {
                if (string.Equals(reader.GetString(1), columnName, StringComparison.OrdinalIgnoreCase))
                {
                    hasColumn = true;
                    break;
                }
            }
        }

        if (!hasColumn)
        {
            using var alterCmd = conn.CreateCommand();
            alterCmd.CommandText = $"ALTER TABLE pm_export_settings ADD COLUMN {columnName} {columnDef};";
            alterCmd.ExecuteNonQuery();
        }
    }

    private static bool TryParseNumericRowKey(string? rowKey, out long shopId)
    {
        shopId = 0;
        if (string.IsNullOrEmpty(rowKey)) return false;
        for (var i = 0; i < rowKey.Length; i++)
        {
            if (rowKey[i] < '0' || rowKey[i] > '9') return false;
        }
        return long.TryParse(rowKey, NumberStyles.None, CultureInfo.InvariantCulture, out shopId) && shopId > 0;
    }

    private static void ValidateRowKeyAndShopIdOwnership(
        SqliteConnection conn,
        SqliteTransaction? tx,
        long profileId,
        string? normalizedRowKey,
        long shopId)
    {
        if (TryParseNumericRowKey(normalizedRowKey, out var expectedShopId) && expectedShopId != shopId)
        {
            throw new SidecarValidationException(
                $"shopId {shopId} does not match numeric rowKey '{normalizedRowKey}'.");
        }

        if (normalizedRowKey is not null)
        {
            using var checkCmd = conn.CreateCommand();
            checkCmd.Transaction = tx;
            checkCmd.CommandText = """
                SELECT row_key
                FROM discovered_shops
                WHERE profile_id = @profileId
                  AND shop_id = @shopId
                  AND row_key <> @rowKey
                LIMIT 1;
                """;
            checkCmd.Parameters.AddWithValue("@profileId", profileId);
            checkCmd.Parameters.AddWithValue("@shopId", shopId);
            checkCmd.Parameters.AddWithValue("@rowKey", normalizedRowKey);
            if (checkCmd.ExecuteScalar() is string otherRowKey)
            {
                throw new SidecarValidationException(
                    $"shopId {shopId} is already linked to rowKey '{otherRowKey}' in profile {profileId}.");
            }
        }
    }

    private static void RepairMismatchedNumericShopRows(SqliteConnection conn)
    {
        var mismatched = new List<(long Id, string RowKey, long RealShopId, string? ShopLogin)>();
        using (var selectCmd = conn.CreateCommand())
        {
            selectCmd.CommandText = """
                SELECT id, row_key, shop_id, shop_login
                FROM discovered_shops
                WHERE row_key <> ''
                  AND row_key NOT GLOB '*[^0-9]*'
                  AND shop_id IS NOT NULL
                  AND shop_id <> CAST(row_key AS INTEGER);
                """;
            using var reader = selectCmd.ExecuteReader();
            while (reader.Read())
            {
                var id = reader.GetInt64(0);
                var rowKey = reader.GetString(1);
                var shopLogin = reader.IsDBNull(3) ? null : reader.GetString(3);
                if (TryParseNumericRowKey(rowKey, out var realShopId))
                {
                    mismatched.Add((id, rowKey, realShopId, shopLogin));
                }
            }
        }

        if (mismatched.Count == 0)
        {
            return;
        }

        using var tx = conn.BeginTransaction();
        foreach (var row in mismatched)
        {
            string? restoredName = null;
            using (var snapCmd = conn.CreateCommand())
            {
                snapCmd.Transaction = tx;
                snapCmd.CommandText = """
                    SELECT shop_name
                    FROM sync_snapshots
                    WHERE shop_id = @realShopId
                      AND shop_name IS NOT NULL
                      AND TRIM(shop_name) <> ''
                    ORDER BY id DESC
                    LIMIT 1;
                    """;
                snapCmd.Parameters.AddWithValue("@realShopId", row.RealShopId);
                restoredName = NullIfEmpty(snapCmd.ExecuteScalar() as string);
            }

            restoredName ??= NullIfEmpty(row.ShopLogin);

            using var updateCmd = conn.CreateCommand();
            updateCmd.Transaction = tx;
            updateCmd.CommandText = """
                UPDATE discovered_shops
                SET shop_id = @realShopId,
                    shop_name = COALESCE(@restoredName, shop_name)
                WHERE id = @id;
                """;
            updateCmd.Parameters.AddWithValue("@realShopId", row.RealShopId);
            updateCmd.Parameters.AddWithValue("@restoredName", DbValue(restoredName));
            updateCmd.Parameters.AddWithValue("@id", row.Id);
            updateCmd.ExecuteNonQuery();
        }

        tx.Commit();
    }

    private SqliteConnection OpenConnection()
    {
        var conn = new SqliteConnection(_connectionString);
        conn.Open();
        using var pragmaCmd = conn.CreateCommand();
        pragmaCmd.CommandText = "PRAGMA foreign_keys=ON; PRAGMA busy_timeout=10000; PRAGMA synchronous=NORMAL;";
        pragmaCmd.ExecuteNonQuery();
        return conn;
    }

    private static void EnsureProfileExists(SqliteConnection conn, long profileId, SqliteTransaction? tx = null)
    {
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = "SELECT 1 FROM browser_profiles WHERE id = @id LIMIT 1;";
        cmd.Parameters.AddWithValue("@id", profileId);
        if (cmd.ExecuteScalar() is null)
        {
            throw new SidecarValidationException($"Profile id {profileId} was not found.");
        }
    }

    private static BrowserProfileDto GetProfileById(SqliteConnection conn, long id, SqliteTransaction? tx = null)
    {
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            SELECT
                p.id,
                p.name,
                p.lane,
                p.login_type,
                p.subaccount_user,
                p.proxy_url,
                p.notes,
                p.created_at,
                p.updated_at,
                COUNT(s.id) AS shop_count,
                p.shopee_password,
                p.phone,
                p.verify_email,
                p.verify_email_password
            FROM browser_profiles p
            LEFT JOIN discovered_shops s ON s.profile_id = p.id
            WHERE p.id = @id
            GROUP BY p.id;
            """;
        cmd.Parameters.AddWithValue("@id", id);

        using var reader = cmd.ExecuteReader();
        if (!reader.Read())
        {
            throw new SidecarValidationException($"Profile id {id} was not found.");
        }

        return ReadProfile(reader);
    }

    private static BrowserProfileDto ReadProfile(SqliteDataReader reader)
    {
        var id = reader.GetInt64(0);
        return new BrowserProfileDto(
            Id: id,
            Name: reader.GetString(1),
            Lane: reader.GetString(2),
            LoginType: reader.GetString(3),
            SubaccountUser: reader.IsDBNull(4) ? null : reader.GetString(4),
            ProxyUrl: reader.IsDBNull(5) ? null : reader.GetString(5),
            Notes: reader.IsDBNull(6) ? null : reader.GetString(6),
            PartitionKey: $"persist:profile-{id}",
            ShopCount: reader.GetInt32(9),
            CreatedAt: reader.GetString(7),
            UpdatedAt: reader.GetString(8),
            Password: reader.IsDBNull(10) ? null : reader.GetString(10),
            Phone: reader.IsDBNull(11) ? null : reader.GetString(11),
            VerifyEmail: reader.IsDBNull(12) ? null : reader.GetString(12),
            VerifyEmailPassword: reader.IsDBNull(13) ? null : reader.GetString(13));
    }

    private static (int Live, int Draft, int Violation, int Reviewing) ComputeStatusCounts(
        IReadOnlyList<SellerShopProductItem> items,
        JsonElement? stats)
    {
        if (items.Count > 0)
        {
            var live = 0;
            var draft = 0;
            var violation = 0;
            var reviewing = 0;

            foreach (var item in items)
            {
                switch ((item.Status ?? string.Empty).Trim().ToLowerInvariant())
                {
                    case SellerShopStatuses.Live:
                        live++;
                        break;
                    case SellerShopStatuses.Draft:
                        draft++;
                        break;
                    case SellerShopStatuses.Violation:
                        violation++;
                        break;
                    case SellerShopStatuses.Reviewing:
                        reviewing++;
                        break;
                }
            }

            return (live, draft, violation, reviewing);
        }

        if (stats is { ValueKind: JsonValueKind.Object } statsObj)
        {
            var source = statsObj;
            if (statsObj.TryGetProperty("counts", out var nested) && nested.ValueKind == JsonValueKind.Object)
            {
                source = nested;
            }

            return (
                ReadStatInt(source, SellerShopStatuses.Live),
                ReadStatInt(source, SellerShopStatuses.Draft),
                ReadStatInt(source, SellerShopStatuses.Violation),
                ReadStatInt(source, SellerShopStatuses.Reviewing));
        }

        return (0, 0, 0, 0);
    }

    private static int ReadStatInt(JsonElement obj, string key)
    {
        foreach (var prop in obj.EnumerateObject())
        {
            if (string.Equals(prop.Name, key, StringComparison.OrdinalIgnoreCase)
                && prop.Value.ValueKind == JsonValueKind.Number
                && prop.Value.TryGetInt32(out var val))
            {
                return val;
            }
        }

        return 0;
    }

    private static string? NullIfEmpty(string? value)
    {
        var trimmed = value?.Trim();
        return string.IsNullOrEmpty(trimmed) ? null : trimmed;
    }

    private static object DbValue(string? value) => value is null ? DBNull.Value : value;

    private static string UtcNowIso() => DateTimeOffset.UtcNow.ToString("O", CultureInfo.InvariantCulture);

    private sealed record LegacyShopPatch(
        long? ShopeeShopId,
        string? Label,
        string? ImageKey,
        int? Stock,
        int? Weight,
        int? Length,
        int? Width,
        int? Height,
        string? Sheet);

    private static PmExportSettingsDto DefaultPmExportSettings() => new(
        SizeChartImagePath: string.Empty,
        ExportDirectory: string.Empty,
        SkipMissingHubImages: false,
        SharedWorkbookPath: string.Empty,
        SharedSheetMode: "match",
        SharedSheet: string.Empty,
        SharedFromRow: 0,
        SharedToRow: 0,
        SharedTemplatePaths: [],
        DropOutOfStock: false,
        AllowDuplicateLinks: true,
        AutoUploadCategory: DefaultAutoUploadCategory,
        LocalVideoDirectory: string.Empty,
        VideoSourcePath: string.Empty,
        VideoSourceSheet: string.Empty);

    private static string? TryReadLegacyVideosDir(string? localMediaPathOverride)
    {
        var mediaPath = string.IsNullOrWhiteSpace(localMediaPathOverride)
            ? GetLegacyLocalMediaPath()
            : localMediaPathOverride.Trim();
        if (!File.Exists(mediaPath)) return null;

        try
        {
            byte[] bytes;
            using (var fs = new FileStream(mediaPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            {
                bytes = new byte[fs.Length];
                fs.ReadExactly(bytes);
            }

            ReadOnlyMemory<byte> jsonMemory = bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF
                ? bytes.AsMemory(3)
                : bytes;

            using var doc = JsonDocument.Parse(jsonMemory);
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return null;
            var videosDir = ReadStringIgnoreCase(doc.RootElement, "videosDir")?.Trim();
            if (string.IsNullOrEmpty(videosDir)) return null;
            return Path.IsPathFullyQualified(videosDir) ? videosDir : null;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException or ArgumentException)
        {
            return null;
        }
    }

    private static string NormalizeSheetMode(string? raw, bool strict = false)
    {
        var value = (raw ?? string.Empty).Trim().ToLowerInvariant();
        if (value is "" or "match") return "match";
        if (value == "single") return "single";
        if (strict)
        {
            throw new SidecarValidationException("sharedSheetMode must be 'match' or 'single'.");
        }

        return "match";
    }

    private static List<string> CleanPaths(IEnumerable<string> paths)
    {
        var result = new List<string>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var raw in paths)
        {
            var trimmed = (raw ?? string.Empty).Trim();
            if (trimmed.Length > 0 && seen.Add(trimmed))
            {
                result.Add(trimmed);
            }
        }

        return result;
    }

    private static void ValidateShopDefaults(int stock, int weight, int length, int width, int height)
    {
        var defaults = new SellerDefaults
        {
            StockPerVariation = stock,
            WeightGrams = weight,
            LengthCm = length,
            WidthCm = width,
            HeightCm = height,
        };
        var errors = defaults.Validate();
        if (errors.Count > 0)
        {
            throw new SidecarValidationException(string.Join(" ", errors));
        }
    }

    private static void SavePmExportSettingsCore(
        SqliteConnection conn,
        SqliteTransaction? tx,
        PmExportSettingsDto normalized,
        string templatesJson,
        string now)
    {
        var autoUploadCategory = string.IsNullOrWhiteSpace(normalized.AutoUploadCategory)
            ? DefaultAutoUploadCategory
            : normalized.AutoUploadCategory.Trim();

        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            INSERT INTO pm_export_settings (
                id, size_chart_image_path, export_directory, skip_missing_hub_images,
                shared_workbook_path, shared_sheet_mode, shared_sheet,
                shared_from_row, shared_to_row, shared_template_paths_json,
                drop_out_of_stock, allow_duplicate_links, auto_upload_category,
                local_video_directory, video_source_path, video_source_sheet, updated_at
            )
            VALUES (
                1, @sizeChart, @exportDir, @skipMissing,
                @workbook, @mode, @sheet,
                @fromRow, @toRow, @templatesJson,
                @dropOos, @allowDup, @autoUploadCategory,
                @localVideoDir, @videoSourcePath, @videoSourceSheet, @now
            )
            ON CONFLICT(id) DO UPDATE SET
                size_chart_image_path = excluded.size_chart_image_path,
                export_directory = excluded.export_directory,
                skip_missing_hub_images = excluded.skip_missing_hub_images,
                shared_workbook_path = excluded.shared_workbook_path,
                shared_sheet_mode = excluded.shared_sheet_mode,
                shared_sheet = excluded.shared_sheet,
                shared_from_row = excluded.shared_from_row,
                shared_to_row = excluded.shared_to_row,
                shared_template_paths_json = excluded.shared_template_paths_json,
                drop_out_of_stock = excluded.drop_out_of_stock,
                allow_duplicate_links = excluded.allow_duplicate_links,
                auto_upload_category = excluded.auto_upload_category,
                local_video_directory = excluded.local_video_directory,
                video_source_path = excluded.video_source_path,
                video_source_sheet = excluded.video_source_sheet,
                updated_at = excluded.updated_at;
            """;
        cmd.Parameters.AddWithValue("@sizeChart", normalized.SizeChartImagePath);
        cmd.Parameters.AddWithValue("@exportDir", normalized.ExportDirectory);
        cmd.Parameters.AddWithValue("@skipMissing", normalized.SkipMissingHubImages ? 1 : 0);
        cmd.Parameters.AddWithValue("@workbook", normalized.SharedWorkbookPath);
        cmd.Parameters.AddWithValue("@mode", normalized.SharedSheetMode);
        cmd.Parameters.AddWithValue("@sheet", normalized.SharedSheet);
        cmd.Parameters.AddWithValue("@fromRow", normalized.SharedFromRow);
        cmd.Parameters.AddWithValue("@toRow", normalized.SharedToRow);
        cmd.Parameters.AddWithValue("@templatesJson", templatesJson);
        cmd.Parameters.AddWithValue("@dropOos", normalized.DropOutOfStock ? 1 : 0);
        cmd.Parameters.AddWithValue("@allowDup", normalized.AllowDuplicateLinks ? 1 : 0);
        cmd.Parameters.AddWithValue("@autoUploadCategory", autoUploadCategory);
        cmd.Parameters.AddWithValue("@localVideoDir", normalized.LocalVideoDirectory ?? string.Empty);
        cmd.Parameters.AddWithValue("@videoSourcePath", normalized.VideoSourcePath ?? string.Empty);
        cmd.Parameters.AddWithValue("@videoSourceSheet", normalized.VideoSourceSheet ?? string.Empty);
        cmd.Parameters.AddWithValue("@now", now);
        cmd.ExecuteNonQuery();
    }

    private static void EnsureAllShopExportConfigs(SqliteConnection conn, SqliteTransaction tx)
    {
        var missing = new List<(long Id, long? ShopId)>();
        using (var cmd = conn.CreateCommand())
        {
            cmd.Transaction = tx;
            cmd.CommandText = """
                SELECT s.id, s.shop_id
                FROM discovered_shops s
                LEFT JOIN pm_shop_export_configs c ON c.discovered_shop_id = s.id
                WHERE c.discovered_shop_id IS NULL
                ORDER BY s.id ASC;
                """;
            using var reader = cmd.ExecuteReader();
            while (reader.Read())
            {
                missing.Add((reader.GetInt64(0), reader.IsDBNull(1) ? null : reader.GetInt64(1)));
            }
        }

        foreach (var (id, shopId) in missing)
        {
            InsertDefaultShopExportConfig(conn, tx, id, shopId);
        }
    }

    private static void EnsureShopExportConfig(SqliteConnection conn, SqliteTransaction tx, long discoveredShopId)
    {
        long? shopId;
        bool hasConfig;
        using (var cmd = conn.CreateCommand())
        {
            cmd.Transaction = tx;
            cmd.CommandText = """
                SELECT s.shop_id, c.discovered_shop_id
                FROM discovered_shops s
                LEFT JOIN pm_shop_export_configs c ON c.discovered_shop_id = s.id
                WHERE s.id = @id;
                """;
            cmd.Parameters.AddWithValue("@id", discoveredShopId);
            using var reader = cmd.ExecuteReader();
            if (!reader.Read())
            {
                throw new SidecarValidationException($"Discovered shop id {discoveredShopId} was not found.");
            }

            shopId = reader.IsDBNull(0) ? null : reader.GetInt64(0);
            hasConfig = !reader.IsDBNull(1);
        }

        if (!hasConfig)
        {
            InsertDefaultShopExportConfig(conn, tx, discoveredShopId, shopId);
        }
    }

    private static void InsertDefaultShopExportConfig(SqliteConnection conn, SqliteTransaction tx, long discoveredShopId, long? shopId)
    {
        string? sharedKey = null;
        if (shopId is > 0)
        {
            using var keyCmd = conn.CreateCommand();
            keyCmd.Transaction = tx;
            keyCmd.CommandText = """
                SELECT c.image_key
                FROM pm_shop_export_configs c
                JOIN discovered_shops s ON s.id = c.discovered_shop_id
                WHERE s.shop_id = @shopId
                  AND c.image_key <> ''
                ORDER BY c.discovered_shop_id ASC
                LIMIT 1;
                """;
            keyCmd.Parameters.AddWithValue("@shopId", shopId.Value);
            sharedKey = NullIfEmpty(keyCmd.ExecuteScalar() as string);
        }

        var imageKey = sharedKey ?? Guid.NewGuid().ToString("N");
        using var insertCmd = conn.CreateCommand();
        insertCmd.Transaction = tx;
        insertCmd.CommandText = """
            INSERT OR IGNORE INTO pm_shop_export_configs (
                discovered_shop_id, image_key, stock_per_variation, weight_grams,
                length_cm, width_cm, height_cm, manual_sheet, is_excel_exported, updated_at
            )
            VALUES (@id, @imageKey, 3369, 200, 10, 10, 10, '', 0, @now);
            """;
        insertCmd.Parameters.AddWithValue("@id", discoveredShopId);
        insertCmd.Parameters.AddWithValue("@imageKey", imageKey);
        insertCmd.Parameters.AddWithValue("@now", UtcNowIso());
        insertCmd.ExecuteNonQuery();
    }

    private static List<PmExportShopDto> QueryPmExportShops(SqliteConnection conn, SqliteTransaction tx, long? singleId)
    {
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = $"""
            SELECT
                s.id,
                s.profile_id,
                p.name,
                s.row_key,
                s.shop_id,
                s.shop_name,
                s.shop_login,
                s.last_sync_at,
                s.live_count,
                c.image_key,
                c.stock_per_variation,
                c.weight_grams,
                c.length_cm,
                c.width_cm,
                c.height_cm,
                c.manual_sheet,
                c.is_excel_exported
            FROM discovered_shops s
            JOIN browser_profiles p ON p.id = s.profile_id
            JOIN pm_shop_export_configs c ON c.discovered_shop_id = s.id
            {(singleId.HasValue ? "WHERE s.id = @singleId" : string.Empty)}
            ORDER BY p.id ASC, s.id ASC;
            """;
        if (singleId.HasValue)
        {
            cmd.Parameters.AddWithValue("@singleId", singleId.Value);
        }

        var list = new List<PmExportShopDto>();
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            list.Add(new PmExportShopDto(
                DiscoveredShopId: reader.GetInt64(0),
                ProfileId: reader.GetInt64(1),
                ProfileName: reader.GetString(2),
                RowKey: reader.GetString(3),
                ShopId: reader.IsDBNull(4) ? null : reader.GetInt64(4),
                ShopName: reader.IsDBNull(5) ? null : reader.GetString(5),
                ShopLogin: reader.IsDBNull(6) ? null : reader.GetString(6),
                LastSyncAt: reader.IsDBNull(7) ? null : reader.GetString(7),
                LiveCount: reader.GetInt32(8),
                ImageKey: reader.GetString(9),
                StockPerVariation: reader.GetInt32(10),
                WeightGrams: reader.GetInt32(11),
                LengthCm: reader.GetInt32(12),
                WidthCm: reader.GetInt32(13),
                HeightCm: reader.GetInt32(14),
                ManualSheet: reader.GetString(15),
                IsExcelExported: reader.GetInt64(16) != 0));
        }

        return list;
    }

    private static bool IsValidLegacyImageKey(string? key) =>
        !string.IsNullOrEmpty(key)
        && key.Length <= SourceImageLimits.MaxShopKeyLength
        && !key.Contains(SourceImageLimits.VariantSeparator, StringComparison.Ordinal);

    private static bool TryGetPropertyIgnoreCase(JsonElement obj, string name, out JsonElement value)
    {
        foreach (var prop in obj.EnumerateObject())
        {
            if (string.Equals(prop.Name, name, StringComparison.OrdinalIgnoreCase))
            {
                value = prop.Value;
                return true;
            }
        }

        value = default;
        return false;
    }

    private static string? ReadStringIgnoreCase(JsonElement obj, string name) =>
        TryGetPropertyIgnoreCase(obj, name, out var el) && el.ValueKind == JsonValueKind.String
            ? el.GetString()
            : null;

    private static bool? ReadBoolIgnoreCase(JsonElement obj, string name) =>
        TryGetPropertyIgnoreCase(obj, name, out var el) && el.ValueKind is JsonValueKind.True or JsonValueKind.False
            ? el.GetBoolean()
            : null;

    private static int? ReadIntIgnoreCase(JsonElement obj, string name) =>
        TryGetPropertyIgnoreCase(obj, name, out var el) && el.ValueKind == JsonValueKind.Number && el.TryGetInt32(out var v)
            ? v
            : null;

    private static long? ReadLongIgnoreCase(JsonElement obj, string name) =>
        TryGetPropertyIgnoreCase(obj, name, out var el) && el.ValueKind == JsonValueKind.Number && el.TryGetInt64(out var v)
            ? v
            : null;

    private static List<string>? ReadStringListIgnoreCase(JsonElement obj, string name)
    {
        if (!TryGetPropertyIgnoreCase(obj, name, out var el) || el.ValueKind != JsonValueKind.Array)
        {
            return null;
        }

        var list = new List<string>();
        foreach (var item in el.EnumerateArray())
        {
            if (item.ValueKind == JsonValueKind.String && item.GetString() is { } s && !string.IsNullOrWhiteSpace(s))
            {
                list.Add(s.Trim());
            }
        }

        return list;
    }

    private static string? ReadLegacySheetMode(JsonElement settingsEl)
    {
        if (!TryGetPropertyIgnoreCase(settingsEl, "SharedSheetMode", out var el))
        {
            return null;
        }

        if (el.ValueKind == JsonValueKind.String)
        {
            var s = el.GetString()?.Trim();
            if (string.Equals(s, "SingleSheet", StringComparison.OrdinalIgnoreCase)
                || string.Equals(s, "single", StringComparison.OrdinalIgnoreCase))
            {
                return "single";
            }

            if (string.Equals(s, "MatchByShopName", StringComparison.OrdinalIgnoreCase)
                || string.Equals(s, "match", StringComparison.OrdinalIgnoreCase))
            {
                return "match";
            }
        }
        else if (el.ValueKind == JsonValueKind.Number && el.TryGetInt32(out var num))
        {
            return num == 1 ? "single" : "match";
        }

        return null;
    }
}
