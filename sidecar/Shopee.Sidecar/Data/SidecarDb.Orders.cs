using System.Globalization;
using System.Text;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Shopee.Sidecar.Orders;

namespace Shopee.Sidecar.Data;

public sealed partial class SidecarDb
{
    public const int ReturnCodesRetentionDays = 90;
    public const string SettingKeyOrdersAutoLoop = "orders_auto_loop_settings";
    public const string SettingKeyOrdersSeenHubCommandIds = "orders_seen_hub_command_ids";
    public const int MaxSeenHubCommandIds = 200;
    public const string SettingKeyNotifyWebhookLoiApp = "notify_webhook_url_loi_app";
    public const string SettingKeyNotifyWebhookDonMoi = "notify_webhook_url_don_moi";
    public const string SettingKeyNotifyWebhookDonTra = "notify_webhook_url_don_tra";
    public const string SettingKeyNotifyWebhookUpdatedAt = "notify_webhook_updated_at";

    private static void InitializeOrdersSchema(SqliteConnection conn)
    {
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            CREATE TABLE IF NOT EXISTS orders (
                order_sn TEXT PRIMARY KEY,
                shopee_order_id TEXT NULL,
                profile_id INTEGER NULL,
                shop_id TEXT NULL,
                shop_row_key TEXT NULL,
                shop_name TEXT NULL,
                shop_login TEXT NULL,
                status TEXT NULL,
                status_description TEXT NULL,
                cancel_reason TEXT NULL,
                payment_method TEXT NULL,
                channel TEXT NULL,
                shipping_carrier TEXT NULL,
                tracking_number TEXT NULL,
                buyer_name TEXT NULL,
                total_amount INTEGER NULL,
                total_amount_text TEXT NULL,
                final_amount INTEGER NULL,
                final_amount_text TEXT NULL,
                ship_by_date TEXT NULL,
                ship_by_date_text TEXT NULL,
                items_json TEXT NOT NULL DEFAULT '[]',
                item_count INTEGER NOT NULL DEFAULT 0,
                items_summary TEXT NULL,
                sku TEXT NULL,
                return_request_code TEXT NULL,
                prepared_at TEXT NULL,
                hub_synced_at TEXT NULL,
                hub_push_gen INTEGER NOT NULL DEFAULT 0,
                hub_push_gen_sent INTEGER NULL,
                hub_slip_synced_at TEXT NULL,
                sold_counted_at TEXT NULL,
                gsheet_synced_at TEXT NULL,
                gsheet_file_url TEXT NULL,
                gsheet_tab TEXT NULL,
                gsheet_da_huy INTEGER NULL,
                gsheet_da_co_van_don INTEGER NULL,
                gsheet_da_co_uoc_tinh INTEGER NULL,
                gsheet_da_co_don_tra_hang INTEGER NULL,
                gsheet_push_gen INTEGER NOT NULL DEFAULT 0,
                source TEXT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            -- Intentionally NO foreign key to orders so return codes survive order lifecycle cleanup.
            CREATE TABLE IF NOT EXISTS return_codes (
                return_code TEXT PRIMARY KEY,
                order_sn TEXT NOT NULL,
                shop_key TEXT NULL,
                shop_id TEXT NULL,
                shop_row_key TEXT NULL,
                shop_name TEXT NULL,
                shop_login TEXT NULL,
                status TEXT NULL,
                reason TEXT NULL,
                buyer_name TEXT NULL,
                request_date TEXT NULL,
                first_seen_at TEXT NOT NULL,
                last_seen_at TEXT NOT NULL,
                gsheet_pushed_at TEXT NULL
            );

            CREATE TABLE IF NOT EXISTS orders_shared_config (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                gsheet_web_app_url TEXT NOT NULL DEFAULT '',
                gsheet_tab_name TEXT NOT NULL DEFAULT '',
                gsheet_sheet2 TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS orders_shop_return_state (
                shop_key TEXT PRIMARY KEY,
                profile_id INTEGER NULL,
                shop_id TEXT NULL,
                shop_row_key TEXT NULL,
                shop_name TEXT NULL,
                shop_login TEXT NULL,
                last_order_check_at TEXT NULL,
                last_return_check_at TEXT NULL,
                last_return_count INTEGER NULL,
                con_sot INTEGER NOT NULL DEFAULT 0,
                sot_ly_do TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS orders_profile_settings (
                profile_id INTEGER PRIMARY KEY,
                pickup_province TEXT NULL,
                invoice_dir TEXT NULL,
                auto_prepare INTEGER NOT NULL DEFAULT 0,
                auto_redownload_missing_slips INTEGER NOT NULL DEFAULT 1,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS pickup_address_alerts (
                profile_id INTEGER NOT NULL,
                shop_login TEXT NOT NULL,
                province TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL,
                dismissed_at TEXT NULL,
                hub_rev INTEGER NOT NULL DEFAULT 0,
                cho_day INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (profile_id, shop_login)
            );

            CREATE INDEX IF NOT EXISTS idx_orders_profile_shop
                ON orders (profile_id, shop_id);

            CREATE INDEX IF NOT EXISTS idx_orders_shop_row_key
                ON orders (shop_row_key);

            CREATE INDEX IF NOT EXISTS idx_orders_hub_pending
                ON orders (hub_synced_at) WHERE hub_synced_at IS NULL;

            CREATE INDEX IF NOT EXISTS idx_orders_updated_at
                ON orders (updated_at DESC);

            CREATE INDEX IF NOT EXISTS idx_return_codes_order_sn
                ON return_codes (order_sn);

            CREATE INDEX IF NOT EXISTS idx_return_codes_shop_key
                ON return_codes (shop_key);

            CREATE INDEX IF NOT EXISTS idx_return_codes_first_seen
                ON return_codes (first_seen_at);
            """;
        cmd.ExecuteNonQuery();

        EnsureColumnExists(conn, "orders", "gsheet_synced_at", "TEXT NULL");
        EnsureColumnExists(conn, "orders", "gsheet_file_url", "TEXT NULL");
        EnsureColumnExists(conn, "orders", "gsheet_tab", "TEXT NULL");
        EnsureColumnExists(conn, "orders", "gsheet_da_huy", "INTEGER NULL");
        EnsureColumnExists(conn, "orders", "gsheet_da_co_van_don", "INTEGER NULL");
        EnsureColumnExists(conn, "orders", "gsheet_da_co_uoc_tinh", "INTEGER NULL");
        EnsureColumnExists(conn, "orders", "gsheet_da_co_don_tra_hang", "INTEGER NULL");
        EnsureColumnExists(conn, "orders", "gsheet_push_gen", "INTEGER NOT NULL DEFAULT 0");
        EnsureColumnExists(conn, "orders", "hub_slip_synced_at", "TEXT NULL");
        EnsureColumnExists(conn, "return_codes", "gsheet_pushed_at", "TEXT NULL");

        using var gsheetIdx = conn.CreateCommand();
        gsheetIdx.CommandText = """
            CREATE INDEX IF NOT EXISTS idx_orders_gsheet_pending
                ON orders (gsheet_synced_at) WHERE gsheet_synced_at IS NULL;
            """;
        gsheetIdx.ExecuteNonQuery();
    }

    private static void EnsureColumnExists(SqliteConnection conn, string tableName, string columnName, string columnDef)
    {
        var hasColumn = false;
        using (var pragmaCmd = conn.CreateCommand())
        {
            pragmaCmd.CommandText = $"PRAGMA table_info({tableName});";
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
            alterCmd.CommandText = $"ALTER TABLE {tableName} ADD COLUMN {columnName} {columnDef};";
            alterCmd.ExecuteNonQuery();
        }
    }

    internal HashSet<string> GetAllOrderSns()
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT order_sn FROM orders;";
        var set = new HashSet<string>(StringComparer.Ordinal);
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            if (!reader.IsDBNull(0))
            {
                set.Add(reader.GetString(0));
            }
        }

        return set;
    }

    internal Dictionary<string, (string? Status, string? Source)> GetExistingOrderStatesForSync()
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT order_sn, status, source FROM orders;";
        var map = new Dictionary<string, (string? Status, string? Source)>(StringComparer.Ordinal);
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            if (!reader.IsDBNull(0))
            {
                var status = reader.IsDBNull(1) ? null : reader.GetString(1);
                var source = reader.IsDBNull(2) ? null : reader.GetString(2);
                map[reader.GetString(0)] = (status, source);
            }
        }

        return map;
    }

    internal HashSet<string> GetOrderSnsWithFinalAmount()
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT order_sn FROM orders WHERE final_amount IS NOT NULL;";
        var set = new HashSet<string>(StringComparer.Ordinal);
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            if (!reader.IsDBNull(0))
            {
                set.Add(reader.GetString(0));
            }
        }

        return set;
    }

    /// <summary>
    /// Detects non-delivered → delivered transitions BEFORE <see cref="UpsertOrders"/> overwrites status.
    /// Brand-new delivered orders and existing already-delivered rows are grandfathered into
    /// <see cref="SoldTransitionResult.ImmediateMarkOrderSns"/> (never incremented).
    /// </summary>
    internal SoldTransitionResult DetectNewlyDelivered(IReadOnlyList<NormalizedOrderRow> scanned)
    {
        var existing = new Dictionary<string, (string? Status, bool Counted, string? Sku)>(StringComparer.Ordinal);
        using (var conn = OpenConnection())
        using (var cmd = conn.CreateCommand())
        {
            cmd.CommandText = "SELECT order_sn, status, sold_counted_at, sku FROM orders;";
            using var reader = cmd.ExecuteReader();
            while (reader.Read())
            {
                var sn = reader.GetString(0);
                var status = reader.IsDBNull(1) ? null : reader.GetString(1);
                var counted = !reader.IsDBNull(2);
                var sku = reader.IsDBNull(3) ? null : reader.GetString(3);
                existing[sn] = (status, counted, sku);
            }
        }

        var skus = new List<string>();
        var pendingMark = new List<string>();
        var immediateMark = new List<string>();
        var seen = new HashSet<string>(StringComparer.Ordinal);

        foreach (var o in scanned)
        {
            if (string.IsNullOrWhiteSpace(o.OrderSn) || !seen.Add(o.OrderSn))
            {
                continue;
            }

            if (!OrdersTextRules.LaDaGiaoDaBan(o.Status))
            {
                continue;
            }

            if (existing.TryGetValue(o.OrderSn, out var e))
            {
                if (e.Counted)
                {
                    continue;
                }

                if (OrdersTextRules.LaDaGiaoDaBan(e.Status))
                {
                    immediateMark.Add(o.OrderSn);
                }
                else
                {
                    var sku = !string.IsNullOrWhiteSpace(o.Sku) ? o.Sku.Trim() : e.Sku?.Trim();
                    if (!string.IsNullOrEmpty(sku))
                    {
                        skus.Add(sku);
                        pendingMark.Add(o.OrderSn);
                    }
                    else
                    {
                        immediateMark.Add(o.OrderSn);
                    }
                }
            }
            else
            {
                immediateMark.Add(o.OrderSn);
            }
        }

        return new SoldTransitionResult(skus, pendingMark, immediateMark);
    }

    internal OrdersUpsertResult UpsertOrders(
        IReadOnlyList<NormalizedOrderRow> orders,
        OrderSyncContext ctx,
        DateTimeOffset nowUtc,
        string? shopKeyForState = null)
    {
        var nowStr = nowUtc.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture);
        var shopId = NullIfEmpty(ctx.ShopId);
        var shopRowKey = NullIfEmpty(ctx.ShopRowKey);
        var shopName = NullIfEmpty(ctx.ShopName);
        var shopLogin = NullIfEmpty(ctx.ShopLogin);
        var source = NullIfEmpty(ctx.Source);

        var inserted = 0;
        var updated = 0;

        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();

        foreach (var o in orders)
        {
            if (string.IsNullOrWhiteSpace(o.OrderSn))
            {
                continue;
            }

            bool exists;
            string? existingItemsJson = null;
            var existingItemCount = 0;
            string? existingSummary = null;
            string? existingSku = null;
            using (var sel = conn.CreateCommand())
            {
                sel.Transaction = tx;
                sel.CommandText = "SELECT items_json, item_count, items_summary, sku FROM orders WHERE order_sn = @sn;";
                sel.Parameters.AddWithValue("@sn", o.OrderSn);
                using var reader = sel.ExecuteReader();
                if (reader.Read())
                {
                    exists = true;
                    existingItemsJson = reader.IsDBNull(0) ? null : reader.GetString(0);
                    existingItemCount = reader.IsDBNull(1) ? 0 : reader.GetInt32(1);
                    existingSummary = reader.IsDBNull(2) ? null : reader.GetString(2);
                    existingSku = reader.IsDBNull(3) ? null : reader.GetString(3);
                }
                else
                {
                    exists = false;
                }
            }

            if (!exists)
            {
                using var ins = conn.CreateCommand();
                ins.Transaction = tx;
                ins.CommandText = """
                    INSERT INTO orders (
                        order_sn, shopee_order_id, profile_id, shop_id, shop_row_key, shop_name, shop_login,
                        status, status_description, cancel_reason, payment_method, channel, shipping_carrier,
                        tracking_number, buyer_name, total_amount, total_amount_text, final_amount, final_amount_text,
                        ship_by_date, ship_by_date_text, items_json, item_count, items_summary, sku,
                        return_request_code, prepared_at, hub_synced_at, hub_push_gen, hub_push_gen_sent,
                        sold_counted_at, source, created_at, updated_at
                    )
                    VALUES (
                        @sn, @shopeeId, @profileId, @shopId, @shopRowKey, @shopName, @shopLogin,
                        @status, @statusDesc, @cancelReason, @payment, @channel, @carrier,
                        @tracking, @buyer, @totalAmount, @totalText, @finalAmount, @finalText,
                        @shipByDate, @shipByDateText, @itemsJson, @itemCount, @itemsSummary, @sku,
                        @returnCode, @preparedAt, NULL, 0, NULL,
                        NULL, @source, @now, @now
                    );
                    """;
                ins.Parameters.AddWithValue("@sn", o.OrderSn);
                BindOrderCommonParameters(ins, o, ctx.ProfileId, shopId, shopRowKey, shopName, shopLogin, source, nowStr);
                ins.Parameters.AddWithValue("@itemsJson", o.ItemsJson);
                ins.Parameters.AddWithValue("@itemCount", o.ItemCount);
                ins.Parameters.AddWithValue("@itemsSummary", DbValue(o.ItemsSummary));
                ins.Parameters.AddWithValue("@sku", DbValue(o.Sku));
                ins.ExecuteNonQuery();
                inserted++;
            }
            else
            {
                var chosenItems = SanPhamDonParser.ChonItemsJson(existingItemsJson, o.ItemsJson) ?? "[]";
                var keptExistingItems = !string.Equals(chosenItems, o.ItemsJson, StringComparison.Ordinal);
                var chosenCount = keptExistingItems ? existingItemCount : o.ItemCount;
                var chosenSummary = keptExistingItems
                    ? (NullIfEmpty(existingSummary) ?? o.ItemsSummary)
                    : (o.ItemsSummary ?? NullIfEmpty(existingSummary));
                var chosenSku = keptExistingItems
                    ? (NullIfEmpty(existingSku) ?? o.Sku)
                    : (o.Sku ?? NullIfEmpty(existingSku));

                using var upd = conn.CreateCommand();
                upd.Transaction = tx;
                upd.CommandText = """
                    UPDATE orders SET
                        shopee_order_id = COALESCE(NULLIF(@shopeeId, ''), shopee_order_id),
                        profile_id = COALESCE(@profileId, profile_id),
                        shop_id = COALESCE(NULLIF(@shopId, ''), shop_id),
                        shop_row_key = COALESCE(NULLIF(@shopRowKey, ''), shop_row_key),
                        shop_name = COALESCE(NULLIF(@shopName, ''), shop_name),
                        shop_login = COALESCE(NULLIF(@shopLogin, ''), shop_login),
                        status = COALESCE(NULLIF(@status, ''), status),
                        status_description = CASE
                            WHEN NULLIF(@status, '') IS NOT NULL THEN @statusDesc
                            ELSE COALESCE(NULLIF(@statusDesc, ''), status_description)
                        END,
                        cancel_reason = COALESCE(NULLIF(@cancelReason, ''), cancel_reason),
                        payment_method = COALESCE(NULLIF(@payment, ''), payment_method),
                        channel = COALESCE(NULLIF(@channel, ''), channel),
                        shipping_carrier = COALESCE(NULLIF(@carrier, ''), shipping_carrier),
                        buyer_name = COALESCE(NULLIF(@buyer, ''), buyer_name),
                        total_amount = COALESCE(@totalAmount, total_amount),
                        total_amount_text = COALESCE(NULLIF(@totalText, ''), total_amount_text),
                        final_amount = COALESCE(@finalAmount, final_amount),
                        final_amount_text = COALESCE(NULLIF(@finalText, ''), final_amount_text),
                        ship_by_date = COALESCE(NULLIF(@shipByDate, ''), ship_by_date),
                        ship_by_date_text = COALESCE(NULLIF(@shipByDateText, ''), ship_by_date_text),
                        items_json = @itemsJson,
                        item_count = @itemCount,
                        items_summary = @itemsSummary,
                        sku = @sku,
                        prepared_at = COALESCE(NULLIF(@preparedAt, ''), prepared_at),
                        source = COALESCE(NULLIF(@source, ''), source),
                        hub_synced_at = CASE
                            WHEN (@tracking IS NOT NULL AND @tracking <> '' AND (tracking_number IS NULL OR tracking_number <> @tracking))
                              OR (@finalAmount IS NOT NULL AND (final_amount IS NULL OR final_amount <> @finalAmount))
                              OR (NULLIF(@status, '') IS NOT NULL AND COALESCE(status, '') <> @status)
                              OR (NULLIF(@cancelReason, '') IS NOT NULL AND COALESCE(cancel_reason, '') <> @cancelReason)
                              OR (@returnCode IS NOT NULL AND @returnCode <> '' AND (return_request_code IS NULL OR return_request_code <> @returnCode))
                            THEN NULL ELSE hub_synced_at END,
                        hub_push_gen = CASE
                            WHEN (@tracking IS NOT NULL AND @tracking <> '' AND (tracking_number IS NULL OR tracking_number <> @tracking))
                              OR (@finalAmount IS NOT NULL AND (final_amount IS NULL OR final_amount <> @finalAmount))
                              OR (NULLIF(@status, '') IS NOT NULL AND COALESCE(status, '') <> @status)
                              OR (NULLIF(@cancelReason, '') IS NOT NULL AND COALESCE(cancel_reason, '') <> @cancelReason)
                              OR (@returnCode IS NOT NULL AND @returnCode <> '' AND (return_request_code IS NULL OR return_request_code <> @returnCode))
                            THEN hub_push_gen + 1 ELSE hub_push_gen END,
                        tracking_number = COALESCE(NULLIF(@tracking, ''), tracking_number),
                        return_request_code = COALESCE(NULLIF(@returnCode, ''), return_request_code),
                        updated_at = @now
                    WHERE order_sn = @sn;
                    """;
                upd.Parameters.AddWithValue("@sn", o.OrderSn);
                BindOrderCommonParameters(upd, o, ctx.ProfileId, shopId, shopRowKey, shopName, shopLogin, source, nowStr);
                upd.Parameters.AddWithValue("@itemsJson", chosenItems);
                upd.Parameters.AddWithValue("@itemCount", chosenCount);
                upd.Parameters.AddWithValue("@itemsSummary", DbValue(chosenSummary));
                upd.Parameters.AddWithValue("@sku", DbValue(chosenSku));
                upd.ExecuteNonQuery();
                updated++;
            }
        }

        if (!string.IsNullOrWhiteSpace(shopKeyForState))
        {
            using var stateCmd = conn.CreateCommand();
            stateCmd.Transaction = tx;
            stateCmd.CommandText = """
                INSERT INTO orders_shop_return_state (
                    shop_key, profile_id, shop_id, shop_row_key, shop_name, shop_login,
                    last_order_check_at, last_return_check_at, last_return_count, con_sot, sot_ly_do, updated_at
                )
                VALUES (
                    @shopKey, @profileId, @shopId, @shopRowKey, @shopName, @shopLogin,
                    @now, NULL, NULL, 0, '', @now
                )
                ON CONFLICT(shop_key) DO UPDATE SET
                    profile_id = COALESCE(excluded.profile_id, orders_shop_return_state.profile_id),
                    shop_id = COALESCE(NULLIF(excluded.shop_id, ''), orders_shop_return_state.shop_id),
                    shop_row_key = COALESCE(NULLIF(excluded.shop_row_key, ''), orders_shop_return_state.shop_row_key),
                    shop_name = COALESCE(NULLIF(excluded.shop_name, ''), orders_shop_return_state.shop_name),
                    shop_login = COALESCE(NULLIF(excluded.shop_login, ''), orders_shop_return_state.shop_login),
                    last_order_check_at = excluded.last_order_check_at,
                    updated_at = excluded.updated_at;
                """;
            stateCmd.Parameters.AddWithValue("@shopKey", shopKeyForState.Trim());
            stateCmd.Parameters.AddWithValue("@profileId", ctx.ProfileId.HasValue ? ctx.ProfileId.Value : DBNull.Value);
            stateCmd.Parameters.AddWithValue("@shopId", DbValue(shopId));
            stateCmd.Parameters.AddWithValue("@shopRowKey", DbValue(shopRowKey));
            stateCmd.Parameters.AddWithValue("@shopName", DbValue(shopName));
            stateCmd.Parameters.AddWithValue("@shopLogin", DbValue(shopLogin));
            stateCmd.Parameters.AddWithValue("@now", nowStr);
            stateCmd.ExecuteNonQuery();
        }

        tx.Commit();
        return new OrdersUpsertResult(inserted, updated);
    }

    internal void MarkSoldCounted(IEnumerable<string> orderSns, DateTimeOffset atUtc)
    {
        var list = orderSns.Where(s => !string.IsNullOrWhiteSpace(s)).Select(s => s.Trim()).Distinct(StringComparer.Ordinal).ToList();
        if (list.Count == 0)
        {
            return;
        }

        var atStr = atUtc.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture);
        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();
        foreach (var sn in list)
        {
            using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = "UPDATE orders SET sold_counted_at = COALESCE(sold_counted_at, @at) WHERE order_sn = @sn;";
            cmd.Parameters.AddWithValue("@at", atStr);
            cmd.Parameters.AddWithValue("@sn", sn);
            cmd.ExecuteNonQuery();
        }

        tx.Commit();
    }

    internal List<(string OrderSn, string Sku)> GetPendingSoldCountRetries()
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT order_sn, sku, status, status_description, cancel_reason
            FROM orders
            WHERE sold_counted_at IS NULL
              AND sku IS NOT NULL AND TRIM(sku) <> ''
            ORDER BY created_at ASC, order_sn ASC;
            """;

        var list = new List<(string, string)>();
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            var sn = reader.GetString(0);
            var sku = reader.GetString(1).Trim();
            var status = reader.IsDBNull(2) ? null : reader.GetString(2);
            var statusDesc = reader.IsDBNull(3) ? null : reader.GetString(3);
            var cancelReason = reader.IsDBNull(4) ? null : reader.GetString(4);
            if (OrdersTextRules.LaDaGiaoDaBan(status) && !OrdersTextRules.LaDonHuy(status, statusDesc, cancelReason))
            {
                list.Add((sn, sku));
            }
        }

        return list;
    }

    /// <summary>
    /// Selects pending orders for Hub push and snapshots <c>hub_push_gen_sent = hub_push_gen</c>
    /// inside the SAME transaction so concurrent modifications prevent stale flag closure.
    /// </summary>
    internal List<OrderHubPushCandidate> GetOrdersForHubPush(int limit = 200, string? forceShopId = null)
    {
        var effectiveLimit = limit <= 0 ? 200 : Math.Min(limit, 2000);
        var shopFilter = NullIfEmpty(forceShopId);

        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();

        var sns = new List<string>();
        using (var selectIds = conn.CreateCommand())
        {
            selectIds.Transaction = tx;
            var sql = new StringBuilder("SELECT order_sn FROM orders WHERE hub_synced_at IS NULL");
            if (shopFilter is not null)
            {
                sql.Append(" AND shop_id = @shopId");
                selectIds.Parameters.AddWithValue("@shopId", shopFilter);
            }

            sql.Append(" ORDER BY created_at ASC, order_sn ASC LIMIT @limit;");
            selectIds.Parameters.AddWithValue("@limit", effectiveLimit);
            selectIds.CommandText = sql.ToString();

            using var reader = selectIds.ExecuteReader();
            while (reader.Read())
            {
                sns.Add(reader.GetString(0));
            }
        }

        if (sns.Count == 0)
        {
            tx.Commit();
            return [];
        }

        var paramNames = new List<string>(sns.Count);
        using (var claim = conn.CreateCommand())
        {
            claim.Transaction = tx;
            for (var i = 0; i < sns.Count; i++)
            {
                var pName = $"@sn{i}";
                paramNames.Add(pName);
                claim.Parameters.AddWithValue(pName, sns[i]);
            }

            claim.CommandText = $"""
                UPDATE orders
                SET hub_push_gen_sent = hub_push_gen
                WHERE hub_synced_at IS NULL
                  AND order_sn IN ({string.Join(", ", paramNames)});
                """;
            claim.ExecuteNonQuery();
        }

        var result = new List<OrderHubPushCandidate>(sns.Count);
        using (var cmd = conn.CreateCommand())
        {
            cmd.Transaction = tx;
            for (var i = 0; i < sns.Count; i++)
            {
                cmd.Parameters.AddWithValue(paramNames[i], sns[i]);
            }

            cmd.CommandText = $"""
                SELECT order_sn, shopee_order_id, shop_id, shop_row_key, shop_name, shop_login,
                       buyer_name, items_json, item_count, items_summary, sku,
                       total_amount, total_amount_text, final_amount, final_amount_text,
                       payment_method, status, status_description, cancel_reason,
                       channel, shipping_carrier, tracking_number, return_request_code,
                       prepared_at, created_at
                FROM orders
                WHERE order_sn IN ({string.Join(", ", paramNames)})
                ORDER BY created_at ASC, order_sn ASC;
                """;
            using var reader = cmd.ExecuteReader();
            while (reader.Read())
            {
                result.Add(new OrderHubPushCandidate(
                    OrderSn: reader.GetString(0),
                    ShopeeOrderId: reader.IsDBNull(1) ? null : reader.GetString(1),
                    ShopId: reader.IsDBNull(2) ? null : reader.GetString(2),
                    ShopRowKey: reader.IsDBNull(3) ? null : reader.GetString(3),
                    ShopName: reader.IsDBNull(4) ? null : reader.GetString(4),
                    ShopLogin: reader.IsDBNull(5) ? null : reader.GetString(5),
                    BuyerUsername: reader.IsDBNull(6) ? null : reader.GetString(6),
                    ItemsJson: reader.IsDBNull(7) ? "[]" : reader.GetString(7),
                    ItemCount: reader.IsDBNull(8) ? 0 : reader.GetInt32(8),
                    ItemSummary: reader.IsDBNull(9) ? null : reader.GetString(9),
                    Sku: reader.IsDBNull(10) ? null : reader.GetString(10),
                    TotalPrice: reader.IsDBNull(11) ? null : reader.GetInt64(11),
                    TotalPriceText: reader.IsDBNull(12) ? null : reader.GetString(12),
                    FinalAmount: reader.IsDBNull(13) ? null : reader.GetInt64(13),
                    FinalAmountText: reader.IsDBNull(14) ? null : reader.GetString(14),
                    PaymentMethod: reader.IsDBNull(15) ? null : reader.GetString(15),
                    Status: reader.IsDBNull(16) ? null : reader.GetString(16),
                    StatusDescription: reader.IsDBNull(17) ? null : reader.GetString(17),
                    CancelReason: reader.IsDBNull(18) ? null : reader.GetString(18),
                    Channel: reader.IsDBNull(19) ? null : reader.GetString(19),
                    Carrier: reader.IsDBNull(20) ? null : reader.GetString(20),
                    TrackingNumber: reader.IsDBNull(21) ? null : reader.GetString(21),
                    ReturnRequestCode: reader.IsDBNull(22) ? null : reader.GetString(22),
                    PreparedAt: reader.IsDBNull(23) ? null : reader.GetString(23),
                    CreatedAt: reader.GetString(24)));
            }
        }

        tx.Commit();
        return result;
    }

    internal int MarkOrdersHubSynced(IEnumerable<string> orderSns, DateTimeOffset atUtc)
    {
        var list = orderSns.Where(s => !string.IsNullOrWhiteSpace(s)).Select(s => s.Trim()).Distinct(StringComparer.Ordinal).ToList();
        if (list.Count == 0)
        {
            return 0;
        }

        var atStr = atUtc.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture);
        var updated = 0;

        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();
        foreach (var sn in list)
        {
            using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = """
                UPDATE orders
                SET hub_synced_at = @at
                WHERE order_sn = @sn
                  AND hub_synced_at IS NULL
                  AND (hub_push_gen_sent IS NULL OR hub_push_gen_sent = hub_push_gen);
                """;
            cmd.Parameters.AddWithValue("@at", atStr);
            cmd.Parameters.AddWithValue("@sn", sn);
            updated += cmd.ExecuteNonQuery();
        }

        tx.Commit();
        return updated;
    }

    internal int MarkHubSlipSynced(string orderSn, DateTimeOffset atUtc)
    {
        var sn = (orderSn ?? string.Empty).Trim();
        if (sn.Length == 0)
        {
            return 0;
        }

        var atStr = atUtc.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture);
        return RunWriteWithRetry(() =>
        {
            using var conn = OpenConnection();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = "UPDATE orders SET hub_slip_synced_at = @at WHERE order_sn = @sn;";
            cmd.Parameters.AddWithValue("@at", atStr);
            cmd.Parameters.AddWithValue("@sn", sn);
            return cmd.ExecuteNonQuery();
        });
    }

    internal List<(string OrderSn, long? ProfileId, string? ShopLogin, string? ShopName, string? ShopId, string? ShopRowKey)>
        GetPendingHubSlipOrders(int limit = 50, string? forceShopId = null)
    {
        var effectiveLimit = limit <= 0 ? 50 : Math.Min(limit, 500);
        var shopFilter = NullIfEmpty(forceShopId);

        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        var sql = new StringBuilder("""
            SELECT order_sn, profile_id, shop_login, shop_name, shop_id, shop_row_key
            FROM orders
            WHERE hub_slip_synced_at IS NULL
              AND profile_id IS NOT NULL
              AND ((prepared_at IS NOT NULL AND TRIM(prepared_at) <> '')
                OR (tracking_number IS NOT NULL AND TRIM(tracking_number) <> ''))
            """);
        if (shopFilter is not null)
        {
            sql.Append(" AND shop_id = @shopId");
            cmd.Parameters.AddWithValue("@shopId", shopFilter);
        }

        sql.Append(" ORDER BY updated_at DESC, order_sn ASC LIMIT @limit;");
        cmd.Parameters.AddWithValue("@limit", effectiveLimit);
        cmd.CommandText = sql.ToString();

        var list = new List<(string, long?, string?, string?, string?, string?)>();
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            list.Add((
                reader.GetString(0),
                reader.IsDBNull(1) ? null : reader.GetInt64(1),
                reader.IsDBNull(2) ? null : reader.GetString(2),
                reader.IsDBNull(3) ? null : reader.GetString(3),
                reader.IsDBNull(4) ? null : reader.GetString(4),
                reader.IsDBNull(5) ? null : reader.GetString(5)));
        }

        return list;
    }

    internal ShopReturnStateRecord? GetShopReturnState(string shopKey)
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT shop_key, profile_id, shop_id, shop_row_key, shop_name, shop_login,
                   last_order_check_at, last_return_check_at, last_return_count, con_sot, sot_ly_do
            FROM orders_shop_return_state
            WHERE shop_key = @shopKey;
            """;
        cmd.Parameters.AddWithValue("@shopKey", shopKey);
        using var reader = cmd.ExecuteReader();
        if (!reader.Read())
        {
            return null;
        }

        return new ShopReturnStateRecord(
            ShopKey: reader.GetString(0),
            ProfileId: reader.IsDBNull(1) ? null : reader.GetInt64(1),
            ShopId: reader.IsDBNull(2) ? null : reader.GetString(2),
            ShopRowKey: reader.IsDBNull(3) ? null : reader.GetString(3),
            ShopName: reader.IsDBNull(4) ? null : reader.GetString(4),
            ShopLogin: reader.IsDBNull(5) ? null : reader.GetString(5),
            LastOrderCheckAt: reader.IsDBNull(6) ? null : reader.GetString(6),
            LastReturnCheckAt: reader.IsDBNull(7) ? null : reader.GetString(7),
            LastReturnCount: reader.IsDBNull(8) ? null : reader.GetInt32(8),
            ConSot: reader.GetInt64(9) != 0,
            SotLyDo: reader.IsDBNull(10) ? string.Empty : reader.GetString(10));
    }

    internal Dictionary<string, string> GetKnownReturnCodesByOrderSn(string? shopKey = null)
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        if (!string.IsNullOrWhiteSpace(shopKey))
        {
            cmd.CommandText = """
                SELECT order_sn, return_code
                FROM return_codes
                WHERE shop_key = @shopKey
                ORDER BY last_seen_at ASC;
                """;
            cmd.Parameters.AddWithValue("@shopKey", shopKey.Trim());
        }
        else
        {
            cmd.CommandText = "SELECT order_sn, return_code FROM return_codes ORDER BY last_seen_at ASC;";
        }

        var map = new Dictionary<string, string>(StringComparer.Ordinal);
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            map[reader.GetString(0)] = reader.GetString(1);
        }

        return map;
    }

    internal int CountReturnCodesByShopKey(string shopKey)
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT COUNT(*) FROM return_codes WHERE shop_key = @shopKey;";
        cmd.Parameters.AddWithValue("@shopKey", shopKey);
        return Convert.ToInt32(cmd.ExecuteScalar(), CultureInfo.InvariantCulture);
    }

    internal ReturnCodeUpsertResult UpsertReturnCodesAndLinkOrders(
        string shopKey,
        long? profileId,
        string? shopId,
        string? shopRowKey,
        string? shopName,
        string? shopLogin,
        IReadOnlyList<ParsedReturnRowDto> rows,
        DateTimeOffset nowUtc,
        bool updateWatermark,
        bool docDuSau,
        int? totalCount,
        string? sotLyDo,
        out ShopReturnStateRecord finalState,
        ICollection<(string MaDon, string MaYeuCau)>? insertedPairs = null)
    {
        var nowStr = nowUtc.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture);
        var normShopId = NullIfEmpty(shopId);
        var normRowKey = NullIfEmpty(shopRowKey);
        var normShopName = NullIfEmpty(shopName);
        var normShopLogin = NullIfEmpty(shopLogin);
        var normSotLyDo = docDuSau ? string.Empty : (NullIfEmpty(sotLyDo) ?? "incomplete");

        var inserted = 0;
        var updated = 0;
        var matchedOrders = 0;

        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();

        var latestByOrderSn = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var r in rows)
        {
            var code = r.ReturnCode?.Trim();
            var sn = r.OrderSn?.Trim();
            if (string.IsNullOrEmpty(code) || string.IsNullOrEmpty(sn))
            {
                continue;
            }

            // Preserve newest (first seen in list) code per order_sn when linking orders table.
            latestByOrderSn.TryAdd(sn, code);

            var status = NullIfEmpty(r.Status);
            var reason = NullIfEmpty(r.Reason);
            var buyer = NullIfEmpty(r.BuyerName);
            var reqDate = NullIfEmpty(r.RequestDate);

            bool exists;
            string? oldSn = null;
            string? oldShopKey = null;
            string? oldShopId = null;
            string? oldRowKey = null;
            string? oldShopName = null;
            string? oldShopLogin = null;
            string? oldStatus = null;
            string? oldReason = null;
            string? oldBuyer = null;
            string? oldReqDate = null;

            using (var sel = conn.CreateCommand())
            {
                sel.Transaction = tx;
                sel.CommandText = """
                    SELECT order_sn, shop_key, shop_id, shop_row_key, shop_name, shop_login,
                           status, reason, buyer_name, request_date
                    FROM return_codes
                    WHERE return_code = @code;
                    """;
                sel.Parameters.AddWithValue("@code", code);
                using var reader = sel.ExecuteReader();
                if (reader.Read())
                {
                    exists = true;
                    oldSn = reader.IsDBNull(0) ? null : reader.GetString(0);
                    oldShopKey = reader.IsDBNull(1) ? null : reader.GetString(1);
                    oldShopId = reader.IsDBNull(2) ? null : reader.GetString(2);
                    oldRowKey = reader.IsDBNull(3) ? null : reader.GetString(3);
                    oldShopName = reader.IsDBNull(4) ? null : reader.GetString(4);
                    oldShopLogin = reader.IsDBNull(5) ? null : reader.GetString(5);
                    oldStatus = reader.IsDBNull(6) ? null : reader.GetString(6);
                    oldReason = reader.IsDBNull(7) ? null : reader.GetString(7);
                    oldBuyer = reader.IsDBNull(8) ? null : reader.GetString(8);
                    oldReqDate = reader.IsDBNull(9) ? null : reader.GetString(9);
                }
                else
                {
                    exists = false;
                }
            }

            if (!exists)
            {
                using var ins = conn.CreateCommand();
                ins.Transaction = tx;
                ins.CommandText = """
                    INSERT INTO return_codes (
                        return_code, order_sn, shop_key, shop_id, shop_row_key, shop_name, shop_login,
                        status, reason, buyer_name, request_date, first_seen_at, last_seen_at
                    )
                    VALUES (
                        @code, @sn, @shopKey, @shopId, @shopRowKey, @shopName, @shopLogin,
                        @status, @reason, @buyer, @reqDate, @now, @now
                    );
                    """;
                ins.Parameters.AddWithValue("@code", code);
                ins.Parameters.AddWithValue("@sn", sn);
                ins.Parameters.AddWithValue("@shopKey", shopKey);
                ins.Parameters.AddWithValue("@shopId", DbValue(normShopId));
                ins.Parameters.AddWithValue("@shopRowKey", DbValue(normRowKey));
                ins.Parameters.AddWithValue("@shopName", DbValue(normShopName));
                ins.Parameters.AddWithValue("@shopLogin", DbValue(normShopLogin));
                ins.Parameters.AddWithValue("@status", DbValue(status));
                ins.Parameters.AddWithValue("@reason", DbValue(reason));
                ins.Parameters.AddWithValue("@buyer", DbValue(buyer));
                ins.Parameters.AddWithValue("@reqDate", DbValue(reqDate));
                ins.Parameters.AddWithValue("@now", nowStr);
                ins.ExecuteNonQuery();
                inserted++;
                insertedPairs?.Add((sn, code));
            }
            else
            {
                var nextShopKey = NullIfEmpty(shopKey) ?? oldShopKey;
                var nextShopId = normShopId ?? oldShopId;
                var nextRowKey = normRowKey ?? oldRowKey;
                var nextShopName = normShopName ?? oldShopName;
                var nextShopLogin = normShopLogin ?? oldShopLogin;
                var nextStatus = status ?? oldStatus;
                var nextReason = reason ?? oldReason;
                var nextBuyer = buyer ?? oldBuyer;
                var nextReqDate = reqDate ?? oldReqDate;

                var changed =
                    !string.Equals(oldSn, sn, StringComparison.Ordinal)
                    || !string.Equals(oldShopKey, nextShopKey, StringComparison.Ordinal)
                    || !string.Equals(oldShopId, nextShopId, StringComparison.Ordinal)
                    || !string.Equals(oldRowKey, nextRowKey, StringComparison.Ordinal)
                    || !string.Equals(oldShopName, nextShopName, StringComparison.Ordinal)
                    || !string.Equals(oldShopLogin, nextShopLogin, StringComparison.Ordinal)
                    || !string.Equals(oldStatus, nextStatus, StringComparison.Ordinal)
                    || !string.Equals(oldReason, nextReason, StringComparison.Ordinal)
                    || !string.Equals(oldBuyer, nextBuyer, StringComparison.Ordinal)
                    || !string.Equals(oldReqDate, nextReqDate, StringComparison.Ordinal);

                using var upd = conn.CreateCommand();
                upd.Transaction = tx;
                var snChanged = !string.Equals(oldSn, sn, StringComparison.Ordinal);
                upd.CommandText = $"""
                    UPDATE return_codes SET
                        order_sn = @sn,
                        shop_key = @shopKey,
                        shop_id = @shopId,
                        shop_row_key = @shopRowKey,
                        shop_name = @shopName,
                        shop_login = @shopLogin,
                        status = @status,
                        reason = @reason,
                        buyer_name = @buyer,
                        request_date = @reqDate,
                        last_seen_at = @now
                        {(snChanged ? ", gsheet_pushed_at = NULL" : string.Empty)}
                    WHERE return_code = @code;
                    """;
                upd.Parameters.AddWithValue("@code", code);
                upd.Parameters.AddWithValue("@sn", sn);
                upd.Parameters.AddWithValue("@shopKey", DbValue(nextShopKey));
                upd.Parameters.AddWithValue("@shopId", DbValue(nextShopId));
                upd.Parameters.AddWithValue("@shopRowKey", DbValue(nextRowKey));
                upd.Parameters.AddWithValue("@shopName", DbValue(nextShopName));
                upd.Parameters.AddWithValue("@shopLogin", DbValue(nextShopLogin));
                upd.Parameters.AddWithValue("@status", DbValue(nextStatus));
                upd.Parameters.AddWithValue("@reason", DbValue(nextReason));
                upd.Parameters.AddWithValue("@buyer", DbValue(nextBuyer));
                upd.Parameters.AddWithValue("@reqDate", DbValue(nextReqDate));
                upd.Parameters.AddWithValue("@now", nowStr);
                upd.ExecuteNonQuery();
                if (changed)
                {
                    updated++;
                }
            }
        }

        foreach (var (sn, code) in latestByOrderSn)
        {
            using var linkCmd = conn.CreateCommand();
            linkCmd.Transaction = tx;
            linkCmd.CommandText = """
                UPDATE orders SET
                    return_request_code = @code,
                    hub_synced_at = NULL,
                    hub_push_gen = hub_push_gen + 1,
                    updated_at = @now
                WHERE order_sn = @sn
                  AND COALESCE(return_request_code, '') <> @code;
                """;
            linkCmd.Parameters.AddWithValue("@code", code);
            linkCmd.Parameters.AddWithValue("@sn", sn);
            linkCmd.Parameters.AddWithValue("@now", nowStr);
            matchedOrders += linkCmd.ExecuteNonQuery();
        }

        var pruneCutoff = nowUtc.ToUniversalTime().AddDays(-ReturnCodesRetentionDays).ToString("O", CultureInfo.InvariantCulture);
        using (var pruneCmd = conn.CreateCommand())
        {
            pruneCmd.Transaction = tx;
            pruneCmd.CommandText = "DELETE FROM return_codes WHERE first_seen_at < @cutoff;";
            pruneCmd.Parameters.AddWithValue("@cutoff", pruneCutoff);
            pruneCmd.ExecuteNonQuery();
        }

        if (updateWatermark)
        {
            using var stateUpd = conn.CreateCommand();
            stateUpd.Transaction = tx;
            if (docDuSau)
            {
                stateUpd.CommandText = """
                    INSERT INTO orders_shop_return_state (
                        shop_key, profile_id, shop_id, shop_row_key, shop_name, shop_login,
                        last_order_check_at, last_return_check_at, last_return_count, con_sot, sot_ly_do, updated_at
                    )
                    VALUES (
                        @shopKey, @profileId, @shopId, @shopRowKey, @shopName, @shopLogin,
                        NULL, @now, @totalCount, 0, '', @now
                    )
                    ON CONFLICT(shop_key) DO UPDATE SET
                        profile_id = COALESCE(excluded.profile_id, orders_shop_return_state.profile_id),
                        shop_id = COALESCE(NULLIF(excluded.shop_id, ''), orders_shop_return_state.shop_id),
                        shop_row_key = COALESCE(NULLIF(excluded.shop_row_key, ''), orders_shop_return_state.shop_row_key),
                        shop_name = COALESCE(NULLIF(excluded.shop_name, ''), orders_shop_return_state.shop_name),
                        shop_login = COALESCE(NULLIF(excluded.shop_login, ''), orders_shop_return_state.shop_login),
                        last_return_check_at = excluded.last_return_check_at,
                        last_return_count = COALESCE(excluded.last_return_count, orders_shop_return_state.last_return_count),
                        con_sot = 0,
                        sot_ly_do = '',
                        updated_at = excluded.updated_at;
                    """;
                stateUpd.Parameters.AddWithValue("@totalCount", totalCount.HasValue ? totalCount.Value : DBNull.Value);
            }
            else
            {
                stateUpd.CommandText = """
                    INSERT INTO orders_shop_return_state (
                        shop_key, profile_id, shop_id, shop_row_key, shop_name, shop_login,
                        last_order_check_at, last_return_check_at, last_return_count, con_sot, sot_ly_do, updated_at
                    )
                    VALUES (
                        @shopKey, @profileId, @shopId, @shopRowKey, @shopName, @shopLogin,
                        NULL, @now, NULL, 1, @sotLyDo, @now
                    )
                    ON CONFLICT(shop_key) DO UPDATE SET
                        profile_id = COALESCE(excluded.profile_id, orders_shop_return_state.profile_id),
                        shop_id = COALESCE(NULLIF(excluded.shop_id, ''), orders_shop_return_state.shop_id),
                        shop_row_key = COALESCE(NULLIF(excluded.shop_row_key, ''), orders_shop_return_state.shop_row_key),
                        shop_name = COALESCE(NULLIF(excluded.shop_name, ''), orders_shop_return_state.shop_name),
                        shop_login = COALESCE(NULLIF(excluded.shop_login, ''), orders_shop_return_state.shop_login),
                        last_return_check_at = excluded.last_return_check_at,
                        con_sot = 1,
                        sot_ly_do = @sotLyDo,
                        updated_at = excluded.updated_at;
                    """;
                stateUpd.Parameters.AddWithValue("@sotLyDo", normSotLyDo);
            }

            stateUpd.Parameters.AddWithValue("@shopKey", shopKey);
            stateUpd.Parameters.AddWithValue("@profileId", profileId.HasValue ? profileId.Value : DBNull.Value);
            stateUpd.Parameters.AddWithValue("@shopId", DbValue(normShopId));
            stateUpd.Parameters.AddWithValue("@shopRowKey", DbValue(normRowKey));
            stateUpd.Parameters.AddWithValue("@shopName", DbValue(normShopName));
            stateUpd.Parameters.AddWithValue("@shopLogin", DbValue(normShopLogin));
            stateUpd.Parameters.AddWithValue("@now", nowStr);
            stateUpd.ExecuteNonQuery();
        }

        using (var readState = conn.CreateCommand())
        {
            readState.Transaction = tx;
            readState.CommandText = """
                SELECT shop_key, profile_id, shop_id, shop_row_key, shop_name, shop_login,
                       last_order_check_at, last_return_check_at, last_return_count, con_sot, sot_ly_do
                FROM orders_shop_return_state
                WHERE shop_key = @shopKey;
                """;
            readState.Parameters.AddWithValue("@shopKey", shopKey);
            using var reader = readState.ExecuteReader();
            if (reader.Read())
            {
                finalState = new ShopReturnStateRecord(
                    ShopKey: reader.GetString(0),
                    ProfileId: reader.IsDBNull(1) ? null : reader.GetInt64(1),
                    ShopId: reader.IsDBNull(2) ? null : reader.GetString(2),
                    ShopRowKey: reader.IsDBNull(3) ? null : reader.GetString(3),
                    ShopName: reader.IsDBNull(4) ? null : reader.GetString(4),
                    ShopLogin: reader.IsDBNull(5) ? null : reader.GetString(5),
                    LastOrderCheckAt: reader.IsDBNull(6) ? null : reader.GetString(6),
                    LastReturnCheckAt: reader.IsDBNull(7) ? null : reader.GetString(7),
                    LastReturnCount: reader.IsDBNull(8) ? null : reader.GetInt32(8),
                    ConSot: reader.GetInt64(9) != 0,
                    SotLyDo: reader.IsDBNull(10) ? string.Empty : reader.GetString(10));
            }
            else
            {
                finalState = new ShopReturnStateRecord(shopKey, profileId, normShopId, normRowKey, normShopName, normShopLogin, null, null, null, false, string.Empty);
            }
        }

        tx.Commit();
        return new ReturnCodeUpsertResult(inserted, updated, matchedOrders);
    }

    internal int PruneOldReturnCodes(DateTimeOffset nowUtc)
    {
        var cutoff = nowUtc.ToUniversalTime().AddDays(-ReturnCodesRetentionDays).ToString("O", CultureInfo.InvariantCulture);
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "DELETE FROM return_codes WHERE first_seen_at < @cutoff;";
        cmd.Parameters.AddWithValue("@cutoff", cutoff);
        return cmd.ExecuteNonQuery();
    }

    internal OrdersQueryResult QueryOrders(OrdersQueryRequest req)
    {
        var limit = req.Limit is null ? 100 : Math.Clamp(req.Limit.Value, 1, 5000);
        var offset = req.Offset ?? 0;
        if (req.Limit is < 0)
        {
            throw new SidecarValidationException("limit must be >= 0.");
        }

        if (offset < 0)
        {
            throw new SidecarValidationException("offset must be >= 0.");
        }

        var allFiltered = LoadFilteredOrders(req.ProfileId, req.ShopId, req.ShopRowKey, req.StatusFilter, req.Search);
        var total = allFiltered.Count;
        var page = offset >= total
            ? []
            : allFiltered.GetRange(offset, Math.Min(limit, total - offset));
        return new OrdersQueryResult(page, total);
    }

    internal List<OrderRowDto> LoadFilteredOrders(
        long? profileId,
        string? shopId,
        string? shopRowKey,
        string? statusFilter,
        string? search)
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();

        var sql = new StringBuilder("""
            SELECT order_sn, shopee_order_id, profile_id, shop_id, shop_row_key, shop_name, shop_login,
                   status, status_description, cancel_reason, shipping_carrier, tracking_number, buyer_name,
                   total_amount, total_amount_text, final_amount, final_amount_text,
                   ship_by_date, ship_by_date_text, items_json, items_summary, return_request_code,
                   hub_synced_at, hub_push_gen, sold_counted_at, created_at, updated_at, prepared_at,
                   gsheet_synced_at, gsheet_file_url, gsheet_tab
            FROM orders
            WHERE 1 = 1
            """);

        if (profileId is > 0)
        {
            sql.Append(" AND profile_id = @profileId");
            cmd.Parameters.AddWithValue("@profileId", profileId.Value);
        }

        var normShopId = NullIfEmpty(shopId);
        if (normShopId is not null)
        {
            sql.Append(" AND shop_id = @shopId");
            cmd.Parameters.AddWithValue("@shopId", normShopId);
        }

        var normRowKey = NullIfEmpty(shopRowKey);
        if (normRowKey is not null)
        {
            sql.Append(" AND shop_row_key = @shopRowKey");
            cmd.Parameters.AddWithValue("@shopRowKey", normRowKey);
        }

        var statusNorm = (statusFilter ?? string.Empty).Trim();
        var postFilterKind = string.Empty;
        if (statusNorm.Length > 0 && !string.Equals(statusNorm, "all", StringComparison.OrdinalIgnoreCase))
        {
            switch (statusNorm.ToLowerInvariant())
            {
                case "prepare":
                    postFilterKind = "prepare";
                    break;
                case "cancelled":
                case "canceled":
                    postFilterKind = "cancelled";
                    break;
                case "delivered":
                    postFilterKind = "delivered";
                    break;
                case "missing_final":
                    sql.Append(" AND final_amount IS NULL");
                    break;
                case "has_return":
                    sql.Append(" AND return_request_code IS NOT NULL AND TRIM(return_request_code) <> ''");
                    break;
                case "pending_hub":
                    sql.Append(" AND hub_synced_at IS NULL");
                    break;
                default:
                    sql.Append(" AND status = @status");
                    cmd.Parameters.AddWithValue("@status", statusNorm);
                    break;
            }
        }

        var q = NullIfEmpty(search);
        if (q is not null)
        {
            sql.Append("""
                 AND (order_sn LIKE @q ESCAPE '\'
                   OR buyer_name LIKE @q ESCAPE '\'
                   OR items_summary LIKE @q ESCAPE '\'
                   OR tracking_number LIKE @q ESCAPE '\'
                   OR sku LIKE @q ESCAPE '\'
                   OR return_request_code LIKE @q ESCAPE '\')
                """);
            cmd.Parameters.AddWithValue("@q", "%" + EscapeLikePattern(q) + "%");
        }

        sql.Append(" ORDER BY updated_at DESC, order_sn DESC;");
        cmd.CommandText = sql.ToString();

        var rawRows = new List<OrderRowDto>();
        using (var reader = cmd.ExecuteReader())
        {
            while (reader.Read())
            {
                var row = ReadOrderRowDto(reader, hasValidSlip: false, slipPath: null);
                if (postFilterKind == "prepare" && !OrdersTextRules.LaChuanBiHang(row.Status)) continue;
                if (postFilterKind == "cancelled" && !OrdersTextRules.LaDonHuy(row.Status, row.StatusDescription, row.CancelReason)) continue;
                if (postFilterKind == "delivered" && !OrdersTextRules.LaDaGiaoDaBan(row.Status)) continue;
                rawRows.Add(row);
            }
        }

        // Resolve per-profile invoice_dir once per query (never per row).
        var invoiceDirCache = new Dictionary<long, string?>();
        var list = new List<OrderRowDto>(rawRows.Count);
        foreach (var row in rawRows)
        {
            string? invoiceDir = null;
            if (row.ProfileId is > 0)
            {
                var pid = row.ProfileId.Value;
                if (!invoiceDirCache.TryGetValue(pid, out invoiceDir))
                {
                    invoiceDir = ReadInvoiceDirCore(conn, pid);
                    invoiceDirCache[pid] = invoiceDir;
                }
            }

            if (invoiceDir is not null)
            {
                var path = SlipFiles.SlipPath(invoiceDir, row.OrderSn);
                var valid = SlipFiles.SlipFileIsValidPdf(path);
                list.Add(row with { HasValidSlip = valid, SlipPath = valid ? path : null });
            }
            else
            {
                list.Add(row);
            }
        }

        return list;
    }

    internal OrdersStatsResult GetOrdersStats(long? profileId, string? shopId, string? shopRowKey)
    {
        var orders = LoadFilteredOrders(profileId, shopId, shopRowKey, statusFilter: null, search: null);
        var prepareCount = 0;
        var cancelledCount = 0;
        var deliveredCount = 0;
        var missingFinalCount = 0;
        var hasReturnCount = 0;
        var pendingHubCount = 0;
        var pendingGsheetCount = 0;

        foreach (var o in orders)
        {
            if (OrdersTextRules.LaChuanBiHang(o.Status)) prepareCount++;
            if (OrdersTextRules.LaDonHuy(o.Status, o.StatusDescription, o.CancelReason)) cancelledCount++;
            if (OrdersTextRules.LaDaGiaoDaBan(o.Status)) deliveredCount++;
            if (o.FinalAmount is null) missingFinalCount++;
            if (!string.IsNullOrWhiteSpace(o.ReturnRequestCode)) hasReturnCount++;
            if (string.IsNullOrWhiteSpace(o.HubSyncedAt)) pendingHubCount++;
            if (string.IsNullOrWhiteSpace(o.GsheetSyncedAt)) pendingGsheetCount++;
        }

        var returnCodesCount = CountReturnCodesFiltered(profileId, shopId, shopRowKey);
        return new OrdersStatsResult(
            TotalOrders: orders.Count,
            PrepareCount: prepareCount,
            CancelledCount: cancelledCount,
            DeliveredCount: deliveredCount,
            MissingFinalCount: missingFinalCount,
            HasReturnCount: hasReturnCount,
            PendingHubPushCount: pendingHubCount,
            ReturnCodesCount: returnCodesCount,
            PendingGsheetCount: pendingGsheetCount);
    }

    internal (List<DashboardOrderRecord> Orders, List<string> AllShopLogins) LoadOrdersForDashboard(
        DateTime fromUtc,
        DateTime toUtcExclusive,
        string? shopLogin)
    {
        var shopFilter = NullIfEmpty(shopLogin);
        var shopLogins = new HashSet<string>(StringComparer.CurrentCultureIgnoreCase);
        var rows = new List<DashboardOrderRecord>();

        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT shop_login, status, status_description, cancel_reason, payment_method, channel,
                   shipping_carrier, tracking_number, total_amount, final_amount, item_count,
                   hub_synced_at, created_at
            FROM orders;
            """;

        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            var login = reader.IsDBNull(0) ? null : reader.GetString(0).Trim();
            if (!string.IsNullOrEmpty(login))
            {
                shopLogins.Add(login);
            }

            if (shopFilter is not null
                && !string.Equals(login, shopFilter, StringComparison.CurrentCultureIgnoreCase))
            {
                continue;
            }

            var createdRaw = reader.GetString(12);
            if (!DateTimeOffset.TryParse(
                    createdRaw,
                    CultureInfo.InvariantCulture,
                    DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal,
                    out var createdAt))
            {
                continue;
            }

            var createdUtc = createdAt.UtcDateTime;
            if (createdUtc < fromUtc || createdUtc >= toUtcExclusive)
            {
                continue;
            }

            rows.Add(new DashboardOrderRecord(
                ShopLogin: NullIfEmpty(login),
                Status: reader.IsDBNull(1) ? null : reader.GetString(1),
                StatusDescription: reader.IsDBNull(2) ? null : reader.GetString(2),
                CancelReason: reader.IsDBNull(3) ? null : reader.GetString(3),
                PaymentMethod: reader.IsDBNull(4) ? null : reader.GetString(4),
                Channel: reader.IsDBNull(5) ? null : reader.GetString(5),
                ShippingCarrier: reader.IsDBNull(6) ? null : reader.GetString(6),
                TrackingNumber: reader.IsDBNull(7) ? null : reader.GetString(7),
                TotalAmount: reader.IsDBNull(8) ? null : reader.GetInt64(8),
                FinalAmount: reader.IsDBNull(9) ? null : reader.GetInt64(9),
                ItemCount: reader.IsDBNull(10) ? 0 : reader.GetInt32(10),
                HubSyncedAt: reader.IsDBNull(11) ? null : reader.GetString(11),
                CreatedAt: createdRaw));
        }

        var sortedShops = shopLogins.OrderBy(s => s, StringComparer.CurrentCultureIgnoreCase).ToList();
        return (rows, sortedShops);
    }

    internal OrdersAutoLoopSettingsDto GetOrdersAutoLoopSettings()
    {
        var raw = GetAppSetting(SettingKeyOrdersAutoLoop);
        if (string.IsNullOrWhiteSpace(raw))
        {
            return new OrdersAutoLoopSettingsDto(
                Enabled: false,
                IntervalMinutes: 15,
                ProfileIds: [],
                AutoPushDirectory: true,
                EnableHubCommands: false,
                ParallelCount: 1);
        }

        try
        {
            var parsed = JsonSerializer.Deserialize<OrdersAutoLoopSettingsDto>(raw, SidecarJson.Options);
            if (parsed is null)
            {
                return new OrdersAutoLoopSettingsDto(false, 15, [], true, false, 1);
            }

            return new OrdersAutoLoopSettingsDto(
                Enabled: parsed.Enabled,
                IntervalMinutes: Math.Clamp(parsed.IntervalMinutes <= 0 ? 15 : parsed.IntervalMinutes, 1, 1440),
                ProfileIds: NormalizeProfileIds(parsed.ProfileIds),
                AutoPushDirectory: parsed.AutoPushDirectory,
                EnableHubCommands: parsed.EnableHubCommands,
                ParallelCount: Math.Clamp(parsed.ParallelCount <= 0 ? 1 : parsed.ParallelCount, 1, 4));
        }
        catch (JsonException)
        {
            return new OrdersAutoLoopSettingsDto(false, 15, [], true, false, 1);
        }
    }

    internal OrdersAutoLoopSettingsDto SaveOrdersAutoLoopSettings(OrdersAutoLoopSettingsDto input)
    {
        ArgumentNullException.ThrowIfNull(input);
        var normalized = new OrdersAutoLoopSettingsDto(
            Enabled: input.Enabled,
            IntervalMinutes: Math.Clamp(input.IntervalMinutes, 1, 1440),
            ProfileIds: NormalizeProfileIds(input.ProfileIds),
            AutoPushDirectory: input.AutoPushDirectory,
            EnableHubCommands: input.EnableHubCommands,
            ParallelCount: Math.Clamp(input.ParallelCount <= 0 ? 1 : input.ParallelCount, 1, 4));
        SetAppSetting(SettingKeyOrdersAutoLoop, JsonSerializer.Serialize(normalized, SidecarJson.Options));
        return normalized;
    }

    internal List<string> GetSeenHubCommandIds()
    {
        var raw = GetAppSetting(SettingKeyOrdersSeenHubCommandIds);
        if (string.IsNullOrWhiteSpace(raw))
        {
            return [];
        }

        try
        {
            var list = JsonSerializer.Deserialize<List<string>>(raw, SidecarJson.Options) ?? [];
            return list.Where(id => !string.IsNullOrWhiteSpace(id)).TakeLast(MaxSeenHubCommandIds).ToList();
        }
        catch (JsonException)
        {
            return [];
        }
    }

    internal void SaveSeenHubCommandIds(IReadOnlyCollection<string> ids)
    {
        var trimmed = ids
            .Where(id => !string.IsNullOrWhiteSpace(id))
            .Select(id => id.Trim())
            .TakeLast(MaxSeenHubCommandIds)
            .ToList();
        SetAppSetting(SettingKeyOrdersSeenHubCommandIds, JsonSerializer.Serialize(trimmed, SidecarJson.Options));
    }

    private static List<long> NormalizeProfileIds(List<long>? ids)
    {
        if (ids is null || ids.Count == 0)
        {
            return [];
        }

        return ids.Where(id => id > 0).Distinct().OrderBy(id => id).ToList();
    }

    internal OrdersListReturnCodesResult ListReturnCodes(OrdersListReturnCodesRequest req)
    {
        var limit = req.Limit is null ? 100 : Math.Clamp(req.Limit.Value, 1, 5000);
        var offset = req.Offset ?? 0;
        if (req.Limit is < 0)
        {
            throw new SidecarValidationException("limit must be >= 0.");
        }

        if (offset < 0)
        {
            throw new SidecarValidationException("offset must be >= 0.");
        }

        using var conn = OpenConnection();
        using var countCmd = conn.CreateCommand();
        using var dataCmd = conn.CreateCommand();

        var where = new StringBuilder(" WHERE 1 = 1");
        var normShopId = NullIfEmpty(req.ShopId);
        if (normShopId is not null)
        {
            where.Append(" AND rc.shop_id = @shopId");
            countCmd.Parameters.AddWithValue("@shopId", normShopId);
            dataCmd.Parameters.AddWithValue("@shopId", normShopId);
        }

        var normRowKey = NullIfEmpty(req.ShopRowKey);
        if (normRowKey is not null)
        {
            where.Append(" AND rc.shop_row_key = @shopRowKey");
            countCmd.Parameters.AddWithValue("@shopRowKey", normRowKey);
            dataCmd.Parameters.AddWithValue("@shopRowKey", normRowKey);
        }

        AppendReturnCodesProfileFilter(where, req.ProfileId, "rc", countCmd, dataCmd);

        var q = NullIfEmpty(req.Search);
        if (q is not null)
        {
            var pattern = "%" + EscapeLikePattern(q) + "%";
            where.Append("""
                 AND (rc.return_code LIKE @q ESCAPE '\'
                   OR rc.order_sn LIKE @q ESCAPE '\'
                   OR rc.buyer_name LIKE @q ESCAPE '\'
                   OR rc.reason LIKE @q ESCAPE '\')
                """);
            countCmd.Parameters.AddWithValue("@q", pattern);
            dataCmd.Parameters.AddWithValue("@q", pattern);
        }

        countCmd.CommandText = "SELECT COUNT(*) FROM return_codes rc" + where + ";";
        var total = Convert.ToInt32(countCmd.ExecuteScalar(), CultureInfo.InvariantCulture);

        dataCmd.CommandText = $"""
            SELECT rc.return_code, rc.order_sn, rc.shop_key, rc.shop_id, rc.shop_row_key, rc.shop_name, rc.shop_login,
                   rc.status, rc.reason, rc.buyer_name, rc.request_date, rc.first_seen_at, rc.last_seen_at
            FROM return_codes rc
            {where}
            ORDER BY rc.last_seen_at DESC, rc.return_code ASC
            LIMIT @limit OFFSET @offset;
            """;
        dataCmd.Parameters.AddWithValue("@limit", limit);
        dataCmd.Parameters.AddWithValue("@offset", offset);

        var items = new List<ReturnCodeRowDto>();
        using var reader = dataCmd.ExecuteReader();
        while (reader.Read())
        {
            items.Add(new ReturnCodeRowDto(
                ReturnCode: reader.GetString(0),
                OrderSn: reader.GetString(1),
                ShopKey: reader.IsDBNull(2) ? null : reader.GetString(2),
                ShopId: ParseShopIdLong(reader.IsDBNull(3) ? null : reader.GetString(3)),
                ShopRowKey: reader.IsDBNull(4) ? null : reader.GetString(4),
                ShopName: reader.IsDBNull(5) ? null : reader.GetString(5),
                ShopLogin: reader.IsDBNull(6) ? null : reader.GetString(6),
                Status: reader.IsDBNull(7) ? null : reader.GetString(7),
                Reason: reader.IsDBNull(8) ? null : reader.GetString(8),
                BuyerName: reader.IsDBNull(9) ? null : reader.GetString(9),
                RequestDate: reader.IsDBNull(10) ? null : reader.GetString(10),
                FirstSeenAt: reader.GetString(11),
                LastSeenAt: reader.GetString(12)));
        }

        return new OrdersListReturnCodesResult(items, total);
    }

    internal OrdersListShopStatesResult ListShopStates(long? profileId)
    {
        var map = new Dictionary<string, MutableShopState>(StringComparer.Ordinal);

        using var conn = OpenConnection();
        using (var cmd = conn.CreateCommand())
        {
            var sql = """
                SELECT shop_key, profile_id, shop_id, shop_row_key, shop_name, shop_login,
                       last_order_check_at, last_return_check_at, last_return_count, con_sot, sot_ly_do
                FROM orders_shop_return_state
                """;
            if (profileId is > 0)
            {
                sql += " WHERE profile_id = @profileId";
                cmd.Parameters.AddWithValue("@profileId", profileId.Value);
            }

            sql += " ORDER BY shop_key ASC;";
            cmd.CommandText = sql;

            using var reader = cmd.ExecuteReader();
            while (reader.Read())
            {
                var key = reader.GetString(0);
                map[key] = new MutableShopState
                {
                    ShopKey = key,
                    ProfileId = reader.IsDBNull(1) ? null : reader.GetInt64(1),
                    ShopId = reader.IsDBNull(2) ? null : reader.GetString(2),
                    ShopRowKey = reader.IsDBNull(3) ? null : reader.GetString(3),
                    ShopName = reader.IsDBNull(4) ? null : reader.GetString(4),
                    ShopLogin = reader.IsDBNull(5) ? null : reader.GetString(5),
                    LastOrderCheckAt = reader.IsDBNull(6) ? null : reader.GetString(6),
                    LastReturnCheckAt = reader.IsDBNull(7) ? null : reader.GetString(7),
                    LastReturnCount = reader.IsDBNull(8) ? null : reader.GetInt32(8),
                    ConSot = reader.GetInt64(9) != 0,
                    SotLyDo = reader.IsDBNull(10) ? string.Empty : reader.GetString(10),
                };
            }
        }

        using (var ordersCmd = conn.CreateCommand())
        {
            var sql = """
                SELECT profile_id, shop_id, shop_row_key, shop_name, shop_login, status, final_amount
                FROM orders
                """;
            if (profileId is > 0)
            {
                sql += " WHERE profile_id = @profileId";
                ordersCmd.Parameters.AddWithValue("@profileId", profileId.Value);
            }

            ordersCmd.CommandText = sql + ";";
            using var reader = ordersCmd.ExecuteReader();
            while (reader.Read())
            {
                var pid = reader.IsDBNull(0) ? (long?)null : reader.GetInt64(0);
                var sid = reader.IsDBNull(1) ? null : reader.GetString(1);
                var rowKey = reader.IsDBNull(2) ? null : reader.GetString(2);
                var sName = reader.IsDBNull(3) ? null : reader.GetString(3);
                var sLogin = reader.IsDBNull(4) ? null : reader.GetString(4);
                var status = reader.IsDBNull(5) ? null : reader.GetString(5);
                var hasFinal = !reader.IsDBNull(6);

                var key = ResolveShopKeyCore(rowKey, sid, sLogin, pid) ?? "default";
                if (!map.TryGetValue(key, out var st))
                {
                    st = new MutableShopState
                    {
                        ShopKey = key,
                        ProfileId = pid,
                        ShopId = sid,
                        ShopRowKey = rowKey,
                        ShopName = sName,
                        ShopLogin = sLogin,
                    };
                    map[key] = st;
                }
                else
                {
                    st.ProfileId ??= pid;
                    st.ShopId ??= sid;
                    st.ShopRowKey ??= rowKey;
                    st.ShopName ??= sName;
                    st.ShopLogin ??= sLogin;
                }

                st.OrderCount++;
                if (OrdersTextRules.LaChuanBiHang(status)) st.PrepareCount++;
                if (!hasFinal) st.MissingFinalCount++;
            }
        }

        using (var retCmd = conn.CreateCommand())
        {
            retCmd.CommandText = "SELECT shop_key, shop_id, shop_row_key, shop_name, shop_login FROM return_codes;";
            using var reader = retCmd.ExecuteReader();
            while (reader.Read())
            {
                var key = reader.IsDBNull(0) ? null : reader.GetString(0);
                var sid = reader.IsDBNull(1) ? null : reader.GetString(1);
                var rowKey = reader.IsDBNull(2) ? null : reader.GetString(2);
                var sName = reader.IsDBNull(3) ? null : reader.GetString(3);
                var sLogin = reader.IsDBNull(4) ? null : reader.GetString(4);
                var resolved = NullIfEmpty(key) ?? ResolveShopKeyCore(rowKey, sid, sLogin, null);
                if (resolved is null)
                {
                    continue;
                }

                if (!map.TryGetValue(resolved, out var st))
                {
                    if (profileId is > 0)
                    {
                        continue;
                    }

                    st = new MutableShopState
                    {
                        ShopKey = resolved,
                        ShopId = sid,
                        ShopRowKey = rowKey,
                        ShopName = sName,
                        ShopLogin = sLogin,
                    };
                    map[resolved] = st;
                }

                st.ReturnCodeCount++;
            }
        }

        var states = map.Values
            .OrderBy(s => s.ShopKey, StringComparer.Ordinal)
            .Select(s => new OrdersShopStateDto(
                ShopKey: s.ShopKey,
                ProfileId: s.ProfileId,
                ShopId: ParseShopIdLong(s.ShopId),
                ShopRowKey: s.ShopRowKey,
                ShopName: s.ShopName,
                ShopLogin: s.ShopLogin,
                LastOrderCheckAt: s.LastOrderCheckAt,
                LastReturnCheckAt: s.LastReturnCheckAt,
                LastReturnCount: s.LastReturnCount,
                ConSot: s.ConSot,
                SotLyDo: NullIfEmpty(s.SotLyDo),
                OrderCount: s.OrderCount,
                PrepareCount: s.PrepareCount,
                MissingFinalCount: s.MissingFinalCount,
                ReturnCodeCount: s.ReturnCodeCount))
            .ToList();

        return new OrdersListShopStatesResult(states);
    }

    internal static string? ResolveShopKeyCore(string? shopRowKey, string? shopId, string? shopLogin, long? profileId)
    {
        var rk = NullIfEmpty(shopRowKey);
        if (rk is not null) return rk;
        var sid = NullIfEmpty(shopId);
        if (sid is not null) return sid;
        var login = NullIfEmpty(shopLogin);
        if (login is not null) return login;
        return profileId is > 0 ? $"profile:{profileId.Value.ToString(CultureInfo.InvariantCulture)}" : null;
    }

    private int CountReturnCodesFiltered(long? profileId, string? shopId, string? shopRowKey)
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        var sql = new StringBuilder("SELECT COUNT(*) FROM return_codes rc WHERE 1 = 1");

        var normShopId = NullIfEmpty(shopId);
        if (normShopId is not null)
        {
            sql.Append(" AND rc.shop_id = @shopId");
            cmd.Parameters.AddWithValue("@shopId", normShopId);
        }

        var normRowKey = NullIfEmpty(shopRowKey);
        if (normRowKey is not null)
        {
            sql.Append(" AND rc.shop_row_key = @shopRowKey");
            cmd.Parameters.AddWithValue("@shopRowKey", normRowKey);
        }

        AppendReturnCodesProfileFilter(sql, profileId, "rc", cmd);

        sql.Append(';');
        cmd.CommandText = sql.ToString();
        return Convert.ToInt32(cmd.ExecuteScalar(), CultureInfo.InvariantCulture);
    }

    private static void AppendReturnCodesProfileFilter(
        StringBuilder sql,
        long? profileId,
        string alias,
        params SqliteCommand[] cmds)
    {
        if (profileId is not > 0)
        {
            return;
        }

        sql.Append($"""
             AND (
                EXISTS (
                    SELECT 1 FROM orders_shop_return_state st
                    WHERE st.profile_id = @profileId
                      AND st.shop_key = {alias}.shop_key
                )
                OR EXISTS (
                    SELECT 1 FROM discovered_shops ds
                    WHERE ds.profile_id = @profileId
                      AND (
                          ({alias}.shop_row_key IS NOT NULL AND TRIM({alias}.shop_row_key) <> '' AND ds.row_key = {alias}.shop_row_key)
                          OR ({alias}.shop_id IS NOT NULL AND TRIM({alias}.shop_id) <> '' AND ds.shop_id IS NOT NULL AND CAST(ds.shop_id AS TEXT) = {alias}.shop_id)
                          OR ({alias}.shop_login IS NOT NULL AND TRIM({alias}.shop_login) <> '' AND ds.shop_login IS NOT NULL AND LOWER(TRIM(ds.shop_login)) = LOWER(TRIM({alias}.shop_login)))
                      )
                )
             )
            """);
        foreach (var cmd in cmds)
        {
            cmd.Parameters.AddWithValue("@profileId", profileId.Value);
        }
    }

    private static void BindOrderCommonParameters(
        SqliteCommand cmd,
        NormalizedOrderRow o,
        long? profileId,
        string? shopId,
        string? shopRowKey,
        string? shopName,
        string? shopLogin,
        string? source,
        string nowStr)
    {
        cmd.Parameters.AddWithValue("@shopeeId", DbValue(o.ShopeeOrderId));
        cmd.Parameters.AddWithValue("@profileId", profileId.HasValue ? profileId.Value : DBNull.Value);
        cmd.Parameters.AddWithValue("@shopId", DbValue(shopId));
        cmd.Parameters.AddWithValue("@shopRowKey", DbValue(shopRowKey));
        cmd.Parameters.AddWithValue("@shopName", DbValue(shopName));
        cmd.Parameters.AddWithValue("@shopLogin", DbValue(shopLogin));
        cmd.Parameters.AddWithValue("@status", DbValue(o.Status));
        cmd.Parameters.AddWithValue("@statusDesc", DbValue(o.StatusDescription));
        cmd.Parameters.AddWithValue("@cancelReason", DbValue(o.CancelReason));
        cmd.Parameters.AddWithValue("@payment", DbValue(o.PaymentMethod));
        cmd.Parameters.AddWithValue("@channel", DbValue(o.Channel));
        cmd.Parameters.AddWithValue("@carrier", DbValue(o.ShippingCarrier));
        cmd.Parameters.AddWithValue("@tracking", DbValue(o.TrackingNumber));
        cmd.Parameters.AddWithValue("@buyer", DbValue(o.BuyerName));
        cmd.Parameters.AddWithValue("@totalAmount", o.TotalAmount.HasValue ? o.TotalAmount.Value : DBNull.Value);
        cmd.Parameters.AddWithValue("@totalText", DbValue(o.TotalAmountText));
        cmd.Parameters.AddWithValue("@finalAmount", o.FinalAmount.HasValue ? o.FinalAmount.Value : DBNull.Value);
        cmd.Parameters.AddWithValue("@finalText", DbValue(o.FinalAmountText));
        cmd.Parameters.AddWithValue("@shipByDate", DbValue(o.ShipByDate));
        cmd.Parameters.AddWithValue("@shipByDateText", DbValue(o.ShipByDateText));
        cmd.Parameters.AddWithValue("@returnCode", DbValue(o.ReturnRequestCode));
        cmd.Parameters.AddWithValue("@preparedAt", DbValue(OrdersJsonParser.NormalizePreparedAt(o.PreparedAt)));
        cmd.Parameters.AddWithValue("@source", DbValue(source));
        cmd.Parameters.AddWithValue("@now", nowStr);
    }

    private static OrderRowDto ReadOrderRowDto(SqliteDataReader r, bool hasValidSlip, string? slipPath) => new(
        OrderSn: r.GetString(0),
        ShopeeOrderId: r.IsDBNull(1) ? null : r.GetString(1),
        ProfileId: r.IsDBNull(2) ? null : r.GetInt64(2),
        ShopId: ParseShopIdLong(r.IsDBNull(3) ? null : r.GetString(3)),
        ShopRowKey: r.IsDBNull(4) ? null : r.GetString(4),
        ShopName: r.IsDBNull(5) ? null : r.GetString(5),
        ShopLogin: r.IsDBNull(6) ? null : r.GetString(6),
        Status: r.IsDBNull(7) ? null : r.GetString(7),
        StatusDescription: r.IsDBNull(8) ? null : r.GetString(8),
        CancelReason: r.IsDBNull(9) ? null : r.GetString(9),
        ShippingCarrier: r.IsDBNull(10) ? null : r.GetString(10),
        TrackingNumber: r.IsDBNull(11) ? null : r.GetString(11),
        BuyerName: r.IsDBNull(12) ? null : r.GetString(12),
        TotalAmount: r.IsDBNull(13) ? null : r.GetInt64(13),
        TotalAmountText: r.IsDBNull(14) ? null : r.GetString(14),
        FinalAmount: r.IsDBNull(15) ? null : r.GetInt64(15),
        FinalAmountText: r.IsDBNull(16) ? null : r.GetString(16),
        ShipByDate: r.IsDBNull(17) ? null : r.GetString(17),
        ShipByDateText: r.IsDBNull(18) ? null : r.GetString(18),
        ItemsJson: r.IsDBNull(19) ? "[]" : r.GetString(19),
        ItemsSummary: r.IsDBNull(20) ? null : r.GetString(20),
        ReturnRequestCode: r.IsDBNull(21) ? null : r.GetString(21),
        HubSyncedAt: r.IsDBNull(22) ? null : r.GetString(22),
        HubPushGen: r.GetInt64(23),
        SoldCountedAt: r.IsDBNull(24) ? null : r.GetString(24),
        CreatedAt: r.GetString(25),
        UpdatedAt: r.GetString(26),
        PreparedAt: r.IsDBNull(27) ? null : r.GetString(27),
        HasValidSlip: hasValidSlip,
        SlipPath: slipPath,
        GsheetSyncedAt: r.IsDBNull(28) ? null : r.GetString(28),
        GsheetFileUrl: r.IsDBNull(29) ? null : r.GetString(29),
        GsheetTab: r.IsDBNull(30) ? null : r.GetString(30));

    internal OrdersNotifyConfigDto GetOrdersNotifyConfig()
    {
        using var conn = OpenConnection();
        var loiApp = GetAppSettingCore(conn, null, SettingKeyNotifyWebhookLoiApp) ?? string.Empty;
        var donMoi = GetAppSettingCore(conn, null, SettingKeyNotifyWebhookDonMoi) ?? string.Empty;
        var donTra = GetAppSettingCore(conn, null, SettingKeyNotifyWebhookDonTra) ?? string.Empty;
        var updatedAt = NullIfEmpty(GetAppSettingCore(conn, null, SettingKeyNotifyWebhookUpdatedAt));
        return new OrdersNotifyConfigDto(loiApp, donMoi, donTra, updatedAt);
    }

    internal OrdersNotifyConfigDto SaveOrdersNotifyConfig(
        string? loiApp,
        string? donMoi,
        string? donTra,
        bool hasLoiApp,
        bool hasDonMoi,
        bool hasDonTra,
        DateTimeOffset nowUtc)
    {
        var nowStr = nowUtc.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture);
        return RunWriteWithRetry(() =>
        {
            using var conn = OpenConnection();
            using var tx = conn.BeginTransaction();

            var existingLoiApp = GetAppSettingCore(conn, tx, SettingKeyNotifyWebhookLoiApp) ?? string.Empty;
            var existingDonMoi = GetAppSettingCore(conn, tx, SettingKeyNotifyWebhookDonMoi) ?? string.Empty;
            var existingDonTra = GetAppSettingCore(conn, tx, SettingKeyNotifyWebhookDonTra) ?? string.Empty;

            var nextLoiApp = hasLoiApp ? (loiApp ?? string.Empty).Trim() : existingLoiApp;
            var nextDonMoi = hasDonMoi ? (donMoi ?? string.Empty).Trim() : existingDonMoi;
            var nextDonTra = hasDonTra ? (donTra ?? string.Empty).Trim() : existingDonTra;

            SetAppSettingCore(conn, tx, SettingKeyNotifyWebhookLoiApp, nextLoiApp, nowStr);
            SetAppSettingCore(conn, tx, SettingKeyNotifyWebhookDonMoi, nextDonMoi, nowStr);
            SetAppSettingCore(conn, tx, SettingKeyNotifyWebhookDonTra, nextDonTra, nowStr);
            SetAppSettingCore(conn, tx, SettingKeyNotifyWebhookUpdatedAt, nowStr, nowStr);

            tx.Commit();
            return new OrdersNotifyConfigDto(nextLoiApp, nextDonMoi, nextDonTra, nowStr);
        });
    }

    internal OrdersProfileSettingsDto GetOrdersProfileSettings(long profileId)
    {
        if (profileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        using var conn = OpenConnection();
        return ReadOrdersProfileSettingsCore(conn, null, profileId);
    }

    internal OrdersProfileSettingsDto SaveOrdersProfileSettings(OrdersSaveProfileSettingsRequest req)
    {
        ArgumentNullException.ThrowIfNull(req);
        if (req.ProfileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        var nowStr = UtcNowIso();
        return RunWriteWithRetry(() =>
        {
            using var conn = OpenConnection();
            using var tx = conn.BeginTransaction();

            var existing = ReadOrdersProfileSettingsCore(conn, tx, req.ProfileId);
            var nextProvince = req.HasPickupProvince ? NullIfEmpty(req.PickupProvince) : existing.PickupProvince;
            if (req.HasPickupProvince && nextProvince is not null && !OrdersPrepareRules.IsAllowedPickupProvince(nextProvince))
            {
                throw new SidecarValidationException(
                    "Tỉnh lấy hàng không hợp lệ. Chỉ cho phép chọn: Thanh Hóa, Hà Nội, TP Hồ Chí Minh.");
            }

            var nextInvoiceDir = req.HasInvoiceDir ? NullIfEmpty(req.InvoiceDir) : existing.InvoiceDir;
            var nextAutoPrepare = req.AutoPrepare ?? existing.AutoPrepare;
            var nextAutoRedownload = req.AutoRedownloadMissingSlips ?? existing.AutoRedownloadMissingSlips;

            using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = """
                INSERT INTO orders_profile_settings (
                    profile_id, pickup_province, invoice_dir, auto_prepare, auto_redownload_missing_slips, updated_at
                )
                VALUES (
                    @profileId, @province, @invoiceDir, @autoPrepare, @autoRedownload, @now
                )
                ON CONFLICT(profile_id) DO UPDATE SET
                    pickup_province = excluded.pickup_province,
                    invoice_dir = excluded.invoice_dir,
                    auto_prepare = excluded.auto_prepare,
                    auto_redownload_missing_slips = excluded.auto_redownload_missing_slips,
                    updated_at = excluded.updated_at;
                """;
            cmd.Parameters.AddWithValue("@profileId", req.ProfileId);
            cmd.Parameters.AddWithValue("@province", DbValue(nextProvince));
            cmd.Parameters.AddWithValue("@invoiceDir", DbValue(nextInvoiceDir));
            cmd.Parameters.AddWithValue("@autoPrepare", nextAutoPrepare ? 1 : 0);
            cmd.Parameters.AddWithValue("@autoRedownload", nextAutoRedownload ? 1 : 0);
            cmd.Parameters.AddWithValue("@now", nowStr);
            cmd.ExecuteNonQuery();

            tx.Commit();
            return new OrdersProfileSettingsDto(
                ProfileId: req.ProfileId,
                PickupProvince: nextProvince,
                InvoiceDir: nextInvoiceDir,
                AutoPrepare: nextAutoPrepare,
                AutoRedownloadMissingSlips: nextAutoRedownload,
                UpdatedAt: nowStr);
        });
    }

    internal string GetProfileAccountLogin(long profileId)
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT subaccount_user, name FROM browser_profiles WHERE id = @id LIMIT 1;";
        cmd.Parameters.AddWithValue("@id", profileId);
        using var reader = cmd.ExecuteReader();
        if (reader.Read())
        {
            var subUser = reader.IsDBNull(0) ? null : NullIfEmpty(reader.GetString(0));
            if (subUser is not null) return subUser;
            var name = reader.IsDBNull(1) ? null : NullIfEmpty(reader.GetString(1));
            if (name is not null) return name;
        }

        return $"profile:{profileId.ToString(CultureInfo.InvariantCulture)}";
    }

    internal PickupAlertDto ApplyPickupAlertFromHub(
        long profileId,
        string shopLogin,
        string? province,
        bool dismissed,
        long hubRev,
        DateTimeOffset nowUtc)
        => WritePickupAlert(profileId, shopLogin, province, dismissed, choDay: false, hubRev: hubRev, nowUtc);

    internal OrdersSharedConfigRecord GetOrdersSharedConfig()
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT gsheet_web_app_url, gsheet_tab_name, gsheet_sheet2, updated_at
            FROM orders_shared_config
            WHERE id = 1
            LIMIT 1;
            """;
        using var reader = cmd.ExecuteReader();
        if (!reader.Read())
        {
            return new OrdersSharedConfigRecord(string.Empty, string.Empty, string.Empty, string.Empty);
        }

        return new OrdersSharedConfigRecord(
            WebAppUrl: reader.IsDBNull(0) ? string.Empty : reader.GetString(0),
            TabName: reader.IsDBNull(1) ? string.Empty : reader.GetString(1),
            Sheet2: reader.IsDBNull(2) ? string.Empty : reader.GetString(2),
            UpdatedAt: reader.IsDBNull(3) ? string.Empty : reader.GetString(3));
    }

    internal OrdersSharedConfigRecord SaveOrdersSharedConfig(
        string? url,
        string? tab,
        string? sheet2,
        DateTimeOffset nowUtc)
    {
        var cleanUrl = (url ?? string.Empty).Trim();
        var cleanTab = (tab ?? string.Empty).Trim();
        var cleanSheet2 = (sheet2 ?? string.Empty).Trim();
        var nowStr = nowUtc.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture);

        return RunWriteWithRetry(() =>
        {
            using var conn = OpenConnection();
            using var tx = conn.BeginTransaction();
            using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = """
                INSERT INTO orders_shared_config (
                    id, gsheet_web_app_url, gsheet_tab_name, gsheet_sheet2, updated_at
                )
                VALUES (1, @url, @tab, @sheet2, @now)
                ON CONFLICT(id) DO UPDATE SET
                    gsheet_web_app_url = excluded.gsheet_web_app_url,
                    gsheet_tab_name = excluded.gsheet_tab_name,
                    gsheet_sheet2 = excluded.gsheet_sheet2,
                    updated_at = excluded.updated_at;
                """;
            cmd.Parameters.AddWithValue("@url", cleanUrl);
            cmd.Parameters.AddWithValue("@tab", cleanTab);
            cmd.Parameters.AddWithValue("@sheet2", cleanSheet2);
            cmd.Parameters.AddWithValue("@now", nowStr);
            cmd.ExecuteNonQuery();

            tx.Commit();
            return new OrdersSharedConfigRecord(cleanUrl, cleanTab, cleanSheet2, nowStr);
        });
    }

    /// <summary>
    /// Marks one order as pushed to Google Sheet using EXACTLY TWO UPDATE statements in one transaction:
    /// (1) data group (<c>gsheet_file_url</c>, <c>gsheet_tab</c>) with NO generation guard, and
    /// (2) flag group (<c>gsheet_synced_at</c> + 4 <c>gsheet_da_*</c> flags) guarded by <c>gsheet_push_gen = @gen</c>.
    /// Returns rows updated by statement (2) (0 or 1).
    /// </summary>
    internal int MarkGsheetSynced(
        string orderSn,
        string? fileUrl,
        bool daHuy,
        bool coVanDon,
        bool coUocTinh,
        bool coDonTraHang,
        string tab,
        DateTimeOffset atUtc,
        long pushGen)
    {
        var sn = (orderSn ?? string.Empty).Trim();
        if (sn.Length == 0)
        {
            return 0;
        }

        var atStr = atUtc.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture);
        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();

        // (1) Data group — NO gen guard (first-write-wins via COALESCE).
        using (var dataCmd = conn.CreateCommand())
        {
            dataCmd.Transaction = tx;
            dataCmd.CommandText = """
                UPDATE orders SET
                    gsheet_file_url = COALESCE(@url, gsheet_file_url),
                    gsheet_tab = COALESCE(gsheet_tab, @tab)
                WHERE order_sn = @sn;
                """;
            dataCmd.Parameters.AddWithValue("@url", DbValue(NullIfEmpty(fileUrl)));
            dataCmd.Parameters.AddWithValue("@tab", tab);
            dataCmd.Parameters.AddWithValue("@sn", sn);
            dataCmd.ExecuteNonQuery();
        }

        // (2) Flag group — WITH gen guard.
        int updatedFlags;
        using (var flagCmd = conn.CreateCommand())
        {
            flagCmd.Transaction = tx;
            flagCmd.CommandText = """
                UPDATE orders SET
                    gsheet_synced_at = COALESCE(gsheet_synced_at, @at),
                    gsheet_da_huy = @daHuy,
                    gsheet_da_co_van_don = @coVanDon,
                    gsheet_da_co_uoc_tinh = @coUocTinh,
                    gsheet_da_co_don_tra_hang = @coDonTraHang
                WHERE order_sn = @sn
                  AND gsheet_push_gen = @gen;
                """;
            flagCmd.Parameters.AddWithValue("@at", atStr);
            flagCmd.Parameters.AddWithValue("@daHuy", daHuy ? 1 : 0);
            flagCmd.Parameters.AddWithValue("@coVanDon", coVanDon ? 1 : 0);
            flagCmd.Parameters.AddWithValue("@coUocTinh", coUocTinh ? 1 : 0);
            flagCmd.Parameters.AddWithValue("@coDonTraHang", coDonTraHang ? 1 : 0);
            flagCmd.Parameters.AddWithValue("@sn", sn);
            flagCmd.Parameters.AddWithValue("@gen", pushGen);
            updatedFlags = flagCmd.ExecuteNonQuery();
        }

        tx.Commit();
        return updatedFlags;
    }

    /// <summary>
    /// Clears GSheet sync flags and increments <c>gsheet_push_gen</c> while PRESERVING
    /// <c>gsheet_tab</c> and <c>gsheet_file_url</c>.
    /// </summary>
    internal int ResetGsheetFlags(
        long? profileId = null,
        string? shopId = null,
        string? shopRowKey = null,
        IReadOnlyList<string>? orderSns = null)
    {
        List<string>? cleanSns = null;
        if (orderSns is not null)
        {
            cleanSns = orderSns
                .Where(s => !string.IsNullOrWhiteSpace(s))
                .Select(s => s.Trim())
                .Distinct(StringComparer.Ordinal)
                .ToList();
            if (cleanSns.Count == 0)
            {
                return 0;
            }
        }

        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        var sql = new StringBuilder("""
            UPDATE orders SET
                gsheet_synced_at = NULL,
                gsheet_da_huy = NULL,
                gsheet_da_co_van_don = NULL,
                gsheet_da_co_uoc_tinh = NULL,
                gsheet_da_co_don_tra_hang = NULL,
                gsheet_push_gen = gsheet_push_gen + 1
            WHERE 1 = 1
            """);

        if (profileId is > 0)
        {
            sql.Append(" AND profile_id = @profileId");
            cmd.Parameters.AddWithValue("@profileId", profileId.Value);
        }

        var normShopId = NullIfEmpty(shopId);
        if (normShopId is not null)
        {
            sql.Append(" AND shop_id = @shopId");
            cmd.Parameters.AddWithValue("@shopId", normShopId);
        }

        var normRowKey = NullIfEmpty(shopRowKey);
        if (normRowKey is not null)
        {
            sql.Append(" AND shop_row_key = @shopRowKey");
            cmd.Parameters.AddWithValue("@shopRowKey", normRowKey);
        }

        if (cleanSns is not null)
        {
            var paramNames = new List<string>(cleanSns.Count);
            for (var i = 0; i < cleanSns.Count; i++)
            {
                var pName = $"@sn{i}";
                paramNames.Add(pName);
                cmd.Parameters.AddWithValue(pName, cleanSns[i]);
            }

            sql.Append($" AND order_sn IN ({string.Join(", ", paramNames)})");
        }

        sql.Append(';');
        cmd.CommandText = sql.ToString();
        return cmd.ExecuteNonQuery();
    }

    internal List<GsheetPendingOrderRecord> GetPendingOrdersForGsheet(
        long? profileId = null,
        string? shopId = null,
        string? shopRowKey = null)
    {
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        var sql = new StringBuilder("""
            SELECT order_sn, profile_id, shop_id, shop_row_key, shop_name, shop_login,
                   tracking_number, sku, items_json, total_amount, final_amount,
                   status, status_description, cancel_reason, return_request_code,
                   gsheet_synced_at, gsheet_file_url, gsheet_tab,
                   gsheet_da_huy, gsheet_da_co_van_don, gsheet_da_co_uoc_tinh,
                   gsheet_da_co_don_tra_hang, gsheet_push_gen
            FROM orders
            WHERE 1 = 1
            """);

        if (profileId is > 0)
        {
            sql.Append(" AND profile_id = @profileId");
            cmd.Parameters.AddWithValue("@profileId", profileId.Value);
        }

        var normShopId = NullIfEmpty(shopId);
        if (normShopId is not null)
        {
            sql.Append(" AND shop_id = @shopId");
            cmd.Parameters.AddWithValue("@shopId", normShopId);
        }

        var normRowKey = NullIfEmpty(shopRowKey);
        if (normRowKey is not null)
        {
            sql.Append(" AND shop_row_key = @shopRowKey");
            cmd.Parameters.AddWithValue("@shopRowKey", normRowKey);
        }

        sql.Append(" ORDER BY rowid ASC;");
        cmd.CommandText = sql.ToString();

        var list = new List<GsheetPendingOrderRecord>();
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            var gsheetSyncedAt = reader.IsDBNull(15) ? null : reader.GetString(15);
            var gsheetTab = reader.IsDBNull(17) ? null : reader.GetString(17);
            list.Add(new GsheetPendingOrderRecord(
                OrderSn: reader.GetString(0),
                ProfileId: reader.IsDBNull(1) ? null : reader.GetInt64(1),
                ShopId: reader.IsDBNull(2) ? null : reader.GetString(2),
                ShopRowKey: reader.IsDBNull(3) ? null : reader.GetString(3),
                ShopName: reader.IsDBNull(4) ? null : reader.GetString(4),
                ShopLogin: reader.IsDBNull(5) ? null : reader.GetString(5),
                TrackingNumber: reader.IsDBNull(6) ? null : reader.GetString(6),
                Sku: reader.IsDBNull(7) ? null : reader.GetString(7),
                ItemsJson: reader.IsDBNull(8) ? null : reader.GetString(8),
                TotalAmount: reader.IsDBNull(9) ? null : reader.GetInt64(9),
                FinalAmount: reader.IsDBNull(10) ? null : reader.GetInt64(10),
                Status: reader.IsDBNull(11) ? null : reader.GetString(11),
                StatusDescription: reader.IsDBNull(12) ? null : reader.GetString(12),
                CancelReason: reader.IsDBNull(13) ? null : reader.GetString(13),
                ReturnRequestCode: reader.IsDBNull(14) ? null : reader.GetString(14),
                DaGhiSheet: gsheetSyncedAt is not null,
                DaTungGhiSheet: gsheetTab is not null || gsheetSyncedAt is not null,
                GsheetFileUrl: reader.IsDBNull(16) ? null : reader.GetString(16),
                GsheetTab: gsheetTab,
                GsheetDaHuy: reader.IsDBNull(18) ? null : reader.GetInt64(18),
                GsheetDaCoVanDon: reader.IsDBNull(19) ? null : reader.GetInt64(19),
                GsheetDaCoUocTinh: reader.IsDBNull(20) ? null : reader.GetInt64(20),
                GsheetDaCoDonTraHang: reader.IsDBNull(21) ? null : reader.GetInt64(21),
                GsheetPushGen: reader.IsDBNull(22) ? 0L : reader.GetInt64(22)));
        }

        return list;
    }

    internal List<PendingReturnCodeForGsheet> GetPendingReturnCodesForGsheet(
        string? shopKey = null,
        int maxAgeDays = 14,
        DateTimeOffset? nowUtc = null)
    {
        var effectiveNow = (nowUtc ?? DateTimeOffset.UtcNow).ToUniversalTime();
        var cutoff = effectiveNow.AddDays(-maxAgeDays).ToString("O", CultureInfo.InvariantCulture);

        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        var sql = new StringBuilder("""
            SELECT return_code, order_sn, shop_key, shop_id, shop_row_key, shop_login, first_seen_at
            FROM return_codes
            WHERE gsheet_pushed_at IS NULL
              AND first_seen_at >= @cutoff
            """);
        cmd.Parameters.AddWithValue("@cutoff", cutoff);

        var normShopKey = NullIfEmpty(shopKey);
        if (normShopKey is not null)
        {
            sql.Append(" AND shop_key = @shopKey");
            cmd.Parameters.AddWithValue("@shopKey", normShopKey);
        }

        sql.Append(" ORDER BY first_seen_at ASC, return_code ASC;");
        cmd.CommandText = sql.ToString();

        var list = new List<PendingReturnCodeForGsheet>();
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            list.Add(new PendingReturnCodeForGsheet(
                ReturnCode: reader.GetString(0),
                OrderSn: reader.GetString(1),
                ShopKey: reader.IsDBNull(2) ? null : reader.GetString(2),
                ShopId: reader.IsDBNull(3) ? null : reader.GetString(3),
                ShopRowKey: reader.IsDBNull(4) ? null : reader.GetString(4),
                ShopLogin: reader.IsDBNull(5) ? null : reader.GetString(5),
                FirstSeenAt: reader.GetString(6)));
        }

        return list;
    }

    internal int MarkReturnCodeGsheetPushed(string returnCode, DateTimeOffset nowUtc)
    {
        var code = (returnCode ?? string.Empty).Trim();
        if (code.Length == 0)
        {
            return 0;
        }

        var atStr = nowUtc.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture);
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            UPDATE return_codes
            SET gsheet_pushed_at = COALESCE(gsheet_pushed_at, @at)
            WHERE return_code = @code;
            """;
        cmd.Parameters.AddWithValue("@at", atStr);
        cmd.Parameters.AddWithValue("@code", code);
        return cmd.ExecuteNonQuery();
    }

    internal Dictionary<string, string> GetGsheetTabsMap()
    {
        var map = new Dictionary<string, string>(StringComparer.Ordinal);
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT order_sn, gsheet_tab FROM orders WHERE gsheet_tab IS NOT NULL;";
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            if (!reader.IsDBNull(0) && !reader.IsDBNull(1))
            {
                map[reader.GetString(0)] = reader.GetString(1);
            }
        }

        return map;
    }

    internal HashSet<string> GetShopKeysForProfile(long profileId)
    {
        var set = new HashSet<string>(StringComparer.Ordinal);
        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT shop_key FROM orders_shop_return_state WHERE profile_id = @profileId;";
        cmd.Parameters.AddWithValue("@profileId", profileId);
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            if (!reader.IsDBNull(0))
            {
                set.Add(reader.GetString(0));
            }
        }

        return set;
    }

    internal PickupAlertDto RecordPickupAlertLocal(long profileId, string? shopLogin, string? province, DateTimeOffset nowUtc)
        => WritePickupAlert(profileId, shopLogin, province, dismissed: false, choDay: true, hubRev: null, nowUtc);

    internal PickupAlertDto DismissPickupAlertLocal(long profileId, string? shopLogin, DateTimeOffset nowUtc)
        => WritePickupAlert(profileId, shopLogin, province: null, dismissed: true, choDay: true, hubRev: null, nowUtc);

    /// <summary>
    /// Marks a pickup alert as pushed ONLY when the current local open/dismissed state matches
    /// <paramref name="pushedDismissed"/>. Prevents an in-flight upsert ack from clearing a newer local dismiss.
    /// </summary>
    internal int MarkPickupAlertPushed(long profileId, string? shopLogin, long hubRev, bool pushedDismissed)
    {
        var login = (shopLogin ?? string.Empty).Trim();
        if (login.Length == 0)
        {
            return 0;
        }

        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            UPDATE pickup_address_alerts
            SET cho_day = 0, hub_rev = MAX(hub_rev, @r)
            WHERE profile_id = @p AND shop_login = @s
              AND (CASE WHEN dismissed_at IS NULL THEN 0 ELSE 1 END) = @q;
            """;
        cmd.Parameters.AddWithValue("@p", profileId);
        cmd.Parameters.AddWithValue("@s", login);
        cmd.Parameters.AddWithValue("@r", hubRev);
        cmd.Parameters.AddWithValue("@q", pushedDismissed ? 1 : 0);
        return cmd.ExecuteNonQuery();
    }

    internal PickupAlertDto? GetPickupAlert(long profileId, string shopLogin)
    {
        var login = (shopLogin ?? string.Empty).Trim();
        if (login.Length == 0)
        {
            return null;
        }

        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT profile_id, shop_login, province, created_at, dismissed_at, hub_rev, cho_day
            FROM pickup_address_alerts
            WHERE profile_id = @p AND shop_login = @s
            LIMIT 1;
            """;
        cmd.Parameters.AddWithValue("@p", profileId);
        cmd.Parameters.AddWithValue("@s", login);
        using var reader = cmd.ExecuteReader();
        return reader.Read() ? ReadPickupAlertDto(reader) : null;
    }

    internal List<PickupAlertDto> ListPickupAlerts(long? profileId = null, bool activeOnly = false)
    {
        if (profileId is <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0 when specified.");
        }

        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        var sql = new StringBuilder("""
            SELECT profile_id, shop_login, province, created_at, dismissed_at, hub_rev, cho_day
            FROM pickup_address_alerts
            WHERE 1 = 1
            """);

        if (profileId is > 0)
        {
            sql.Append(" AND profile_id = @p");
            cmd.Parameters.AddWithValue("@p", profileId.Value);
        }

        if (activeOnly)
        {
            sql.Append(" AND dismissed_at IS NULL");
        }

        sql.Append(" ORDER BY created_at DESC, shop_login COLLATE NOCASE;");
        cmd.CommandText = sql.ToString();

        var list = new List<PickupAlertDto>();
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            list.Add(ReadPickupAlertDto(reader));
        }

        return list;
    }

    internal bool HasActivePickupAlert(long profileId, string? shopLogin, string? shopRowKey = null)
    {
        if (profileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        var login = NullIfEmpty(shopLogin);
        using var conn = OpenConnection();

        if (login is null)
        {
            var rowKey = NullIfEmpty(shopRowKey);
            if (rowKey is not null)
            {
                using var lookup = conn.CreateCommand();
                lookup.CommandText = """
                    SELECT shop_login FROM discovered_shops
                    WHERE profile_id = @p AND row_key = @rk
                    LIMIT 1;
                    """;
                lookup.Parameters.AddWithValue("@p", profileId);
                lookup.Parameters.AddWithValue("@rk", rowKey);
                login = NullIfEmpty(lookup.ExecuteScalar() as string) ?? rowKey;
            }
        }

        if (login is null)
        {
            return false;
        }

        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT 1 FROM pickup_address_alerts
            WHERE profile_id = @p AND shop_login = @s AND dismissed_at IS NULL
            LIMIT 1;
            """;
        cmd.Parameters.AddWithValue("@p", profileId);
        cmd.Parameters.AddWithValue("@s", login);
        return cmd.ExecuteScalar() is not null;
    }

    internal (bool MarkedPrepared, bool TrackingUpdated) MarkOrderPrepared(
        OrdersRecordPreparedOrderRequest req,
        DateTimeOffset nowUtc)
    {
        var sn = (req.OrderSn ?? string.Empty).Trim();
        if (sn.Length == 0)
        {
            throw new SidecarValidationException("orderSn is required.");
        }

        var nowStr = nowUtc.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture);
        var cleanTracking = NullIfEmpty(req.TrackingNumber);
        var shopId = NullIfEmpty(req.ShopId);
        var shopRowKey = NullIfEmpty(req.ShopRowKey);
        var shopName = NullIfEmpty(req.ShopName);
        var shopLogin = NullIfEmpty(req.ShopLogin);

        using var conn = OpenConnection();
        using var tx = conn.BeginTransaction();

        bool exists;
        string? existingPreparedAt = null;
        string? existingTracking = null;
        using (var sel = conn.CreateCommand())
        {
            sel.Transaction = tx;
            sel.CommandText = "SELECT prepared_at, tracking_number FROM orders WHERE order_sn = @sn LIMIT 1;";
            sel.Parameters.AddWithValue("@sn", sn);
            using var reader = sel.ExecuteReader();
            if (reader.Read())
            {
                exists = true;
                existingPreparedAt = reader.IsDBNull(0) ? null : reader.GetString(0);
                existingTracking = reader.IsDBNull(1) ? null : reader.GetString(1);
            }
            else
            {
                exists = false;
            }
        }

        bool trackingUpdated;
        if (!exists)
        {
            using var ins = conn.CreateCommand();
            ins.Transaction = tx;
            ins.CommandText = """
                INSERT INTO orders (
                    order_sn, profile_id, shop_id, shop_row_key, shop_name, shop_login,
                    tracking_number, items_json, item_count, prepared_at,
                    hub_synced_at, hub_push_gen, hub_push_gen_sent, source, created_at, updated_at
                )
                VALUES (
                    @sn, @profileId, @shopId, @shopRowKey, @shopName, @shopLogin,
                    @tracking, '[]', 0, @now,
                    NULL, 0, NULL, 'prepare', @now, @now
                );
                """;
            ins.Parameters.AddWithValue("@sn", sn);
            ins.Parameters.AddWithValue("@profileId", req.ProfileId);
            ins.Parameters.AddWithValue("@shopId", DbValue(shopId));
            ins.Parameters.AddWithValue("@shopRowKey", DbValue(shopRowKey));
            ins.Parameters.AddWithValue("@shopName", DbValue(shopName));
            ins.Parameters.AddWithValue("@shopLogin", DbValue(shopLogin));
            ins.Parameters.AddWithValue("@tracking", DbValue(cleanTracking));
            ins.Parameters.AddWithValue("@now", nowStr);
            ins.ExecuteNonQuery();
            trackingUpdated = cleanTracking is not null;
        }
        else
        {
            trackingUpdated = cleanTracking is not null
                              && !string.Equals(existingTracking, cleanTracking, StringComparison.Ordinal);
            var preparedNewlySet = string.IsNullOrWhiteSpace(existingPreparedAt);
            var repush = trackingUpdated || preparedNewlySet;

            using var upd = conn.CreateCommand();
            upd.Transaction = tx;
            upd.CommandText = """
                UPDATE orders SET
                    profile_id = COALESCE(profile_id, @profileId),
                    shop_id = COALESCE(NULLIF(shop_id, ''), NULLIF(@shopId, '')),
                    shop_row_key = COALESCE(NULLIF(shop_row_key, ''), NULLIF(@shopRowKey, '')),
                    shop_name = COALESCE(NULLIF(shop_name, ''), NULLIF(@shopName, '')),
                    shop_login = COALESCE(NULLIF(shop_login, ''), NULLIF(@shopLogin, '')),
                    prepared_at = COALESCE(NULLIF(prepared_at, ''), @now),
                    tracking_number = COALESCE(NULLIF(@tracking, ''), tracking_number),
                    hub_synced_at = CASE WHEN @repush = 1 THEN NULL ELSE hub_synced_at END,
                    hub_push_gen = CASE WHEN @repush = 1 THEN hub_push_gen + 1 ELSE hub_push_gen END,
                    updated_at = @now
                WHERE order_sn = @sn;
                """;
            upd.Parameters.AddWithValue("@sn", sn);
            upd.Parameters.AddWithValue("@profileId", req.ProfileId);
            upd.Parameters.AddWithValue("@shopId", DbValue(shopId));
            upd.Parameters.AddWithValue("@shopRowKey", DbValue(shopRowKey));
            upd.Parameters.AddWithValue("@shopName", DbValue(shopName));
            upd.Parameters.AddWithValue("@shopLogin", DbValue(shopLogin));
            upd.Parameters.AddWithValue("@tracking", DbValue(cleanTracking));
            upd.Parameters.AddWithValue("@repush", repush ? 1 : 0);
            upd.Parameters.AddWithValue("@now", nowStr);
            upd.ExecuteNonQuery();
        }

        tx.Commit();
        return (true, trackingUpdated);
    }

    internal (string? ShopLogin, string? ShopName, string? ShopId, string? ShopRowKey) GetOrderShopIdentity(string orderSn)
    {
        var sn = (orderSn ?? string.Empty).Trim();
        if (sn.Length == 0)
        {
            return (null, null, null, null);
        }

        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT shop_login, shop_name, shop_id, shop_row_key FROM orders WHERE order_sn = @sn LIMIT 1;";
        cmd.Parameters.AddWithValue("@sn", sn);
        using var reader = cmd.ExecuteReader();
        if (!reader.Read())
        {
            return (null, null, null, null);
        }

        return (
            reader.IsDBNull(0) ? null : reader.GetString(0),
            reader.IsDBNull(1) ? null : reader.GetString(1),
            reader.IsDBNull(2) ? null : reader.GetString(2),
            reader.IsDBNull(3) ? null : reader.GetString(3));
    }

    internal Dictionary<string, (int Count, string? ShopName, string? ShopLogin, string? ShopRowKey, long? ShopId)> GetPreparedCountsByDayLocal(
        long profileId,
        string dayKey)
    {
        if (profileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        var result = new Dictionary<string, (int Count, string? ShopName, string? ShopLogin, string? ShopRowKey, long? ShopId)>(
            StringComparer.OrdinalIgnoreCase);
        var targetDay = (dayKey ?? string.Empty).Trim();
        if (targetDay.Length == 0)
        {
            return result;
        }

        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT prepared_at, shop_login, shop_row_key, shop_name, shop_id
            FROM orders
            WHERE profile_id = @profileId
              AND prepared_at IS NOT NULL
              AND TRIM(prepared_at) <> '';
            """;
        cmd.Parameters.AddWithValue("@profileId", profileId);

        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            var preparedAt = reader.IsDBNull(0) ? null : reader.GetString(0);
            if (string.IsNullOrWhiteSpace(preparedAt))
            {
                continue;
            }

            if (!DateTimeOffset.TryParse(
                    preparedAt.Trim(),
                    CultureInfo.InvariantCulture,
                    DateTimeStyles.AssumeUniversal,
                    out var dt))
            {
                continue;
            }

            var localDay = dt.ToLocalTime().ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
            if (!string.Equals(localDay, targetDay, StringComparison.Ordinal))
            {
                continue;
            }

            var shopLogin = reader.IsDBNull(1) ? null : NullIfEmpty(reader.GetString(1));
            var shopRowKey = reader.IsDBNull(2) ? null : NullIfEmpty(reader.GetString(2));
            var shopName = reader.IsDBNull(3) ? null : NullIfEmpty(reader.GetString(3));
            var shopIdRaw = reader.IsDBNull(4) ? null : NullIfEmpty(reader.GetString(4));
            var shopId = ParseShopIdLong(shopIdRaw);

            var shopKey = shopLogin ?? shopRowKey ?? shopIdRaw;
            if (string.IsNullOrWhiteSpace(shopKey))
            {
                continue;
            }

            if (result.TryGetValue(shopKey, out var existing))
            {
                result[shopKey] = (
                    existing.Count + 1,
                    existing.ShopName ?? shopName,
                    existing.ShopLogin ?? shopLogin,
                    existing.ShopRowKey ?? shopRowKey,
                    existing.ShopId ?? shopId);
            }
            else
            {
                result[shopKey] = (1, shopName, shopLogin, shopRowKey, shopId);
            }
        }

        return result;
    }

    internal IReadOnlyList<string> GetMissingSlipCandidates(
        long profileId,
        string? shopId,
        string? shopRowKey,
        string? shopLogin,
        string invoiceDir)
    {
        if (profileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        var sql = new StringBuilder("""
            SELECT rowid, order_sn, tracking_number, status, status_description, cancel_reason
            FROM orders
            WHERE profile_id = @profileId
            """);
        cmd.Parameters.AddWithValue("@profileId", profileId);

        var normShopId = NullIfEmpty(shopId);
        if (normShopId is not null)
        {
            sql.Append(" AND shop_id = @shopId");
            cmd.Parameters.AddWithValue("@shopId", normShopId);
        }

        var normRowKey = NullIfEmpty(shopRowKey);
        if (normRowKey is not null)
        {
            sql.Append(" AND shop_row_key = @shopRowKey");
            cmd.Parameters.AddWithValue("@shopRowKey", normRowKey);
        }

        var normLogin = NullIfEmpty(shopLogin);
        if (normLogin is not null)
        {
            sql.Append(" AND shop_login = @shopLogin");
            cmd.Parameters.AddWithValue("@shopLogin", normLogin);
        }

        sql.Append(';');
        cmd.CommandText = sql.ToString();

        var candidates = new List<DonUngVienTaiLaiPhieu>();
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            var moc = reader.GetInt64(0);
            var sn = reader.IsDBNull(1) ? null : reader.GetString(1);
            var tracking = reader.IsDBNull(2) ? null : reader.GetString(2);
            var status = reader.IsDBNull(3) ? null : reader.GetString(3);
            var statusDesc = reader.IsDBNull(4) ? null : reader.GetString(4);
            var cancelReason = reader.IsDBNull(5) ? null : reader.GetString(5);

            var hasValidPdf = !string.IsNullOrWhiteSpace(sn)
                              && SlipFiles.SlipFileIsValidPdf(SlipFiles.SlipPath(invoiceDir, sn));
            var daHuy = OrdersTextRules.LaDonHuy(status, statusDesc, cancelReason);

            candidates.Add(new DonUngVienTaiLaiPhieu(sn, tracking, hasValidPdf, moc, daHuy));
        }

        return OrdersPrepareRules.ChonDonThieuPhieu(candidates);
    }

    private PickupAlertDto WritePickupAlert(
        long profileId,
        string? shopLogin,
        string? province,
        bool dismissed,
        bool choDay,
        long? hubRev,
        DateTimeOffset nowUtc)
    {
        if (profileId <= 0)
        {
            throw new SidecarValidationException("profileId must be greater than 0.");
        }

        var login = (shopLogin ?? string.Empty).Trim();
        if (login.Length == 0)
        {
            login = "(không rõ shop)";
        }

        var datHubRev = hubRev is null ? "MAX(pickup_address_alerts.hub_rev, @r)" : "@r";
        var nowStr = nowUtc.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture);

        using var conn = OpenConnection();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = $"""
            INSERT INTO pickup_address_alerts (
                profile_id, shop_login, province, created_at, dismissed_at, hub_rev, cho_day
            )
            VALUES (@p, @s, @prov, @c, @d, @r, @q)
            ON CONFLICT(profile_id, shop_login) DO UPDATE SET
                province = CASE WHEN length(@prov) > 0 THEN @prov ELSE pickup_address_alerts.province END,
                created_at = @c,
                dismissed_at = @d,
                hub_rev = {datHubRev},
                cho_day = @q;
            """;
        cmd.Parameters.AddWithValue("@p", profileId);
        cmd.Parameters.AddWithValue("@s", login);
        cmd.Parameters.AddWithValue("@prov", (province ?? string.Empty).Trim());
        cmd.Parameters.AddWithValue("@c", nowStr);
        cmd.Parameters.AddWithValue("@d", dismissed ? nowStr : DBNull.Value);
        cmd.Parameters.AddWithValue("@r", hubRev ?? 0L);
        cmd.Parameters.AddWithValue("@q", choDay ? 1 : 0);
        cmd.ExecuteNonQuery();

        using var readCmd = conn.CreateCommand();
        readCmd.CommandText = """
            SELECT profile_id, shop_login, province, created_at, dismissed_at, hub_rev, cho_day
            FROM pickup_address_alerts
            WHERE profile_id = @p AND shop_login = @s
            LIMIT 1;
            """;
        readCmd.Parameters.AddWithValue("@p", profileId);
        readCmd.Parameters.AddWithValue("@s", login);
        using var reader = readCmd.ExecuteReader();
        reader.Read();
        return ReadPickupAlertDto(reader);
    }

    private static PickupAlertDto ReadPickupAlertDto(SqliteDataReader r) => new(
        ProfileId: r.GetInt64(0),
        ShopLogin: r.GetString(1),
        Province: r.IsDBNull(2) ? string.Empty : r.GetString(2),
        CreatedAt: r.GetString(3),
        DismissedAt: r.IsDBNull(4) ? null : r.GetString(4),
        HubRev: r.IsDBNull(5) ? 0L : r.GetInt64(5),
        ChoDay: !r.IsDBNull(6) && r.GetInt64(6) != 0);

    private static OrdersProfileSettingsDto ReadOrdersProfileSettingsCore(
        SqliteConnection conn,
        SqliteTransaction? tx,
        long profileId)
    {
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            SELECT profile_id, pickup_province, invoice_dir, auto_prepare, auto_redownload_missing_slips, updated_at
            FROM orders_profile_settings
            WHERE profile_id = @profileId
            LIMIT 1;
            """;
        cmd.Parameters.AddWithValue("@profileId", profileId);
        using var reader = cmd.ExecuteReader();
        if (!reader.Read())
        {
            return new OrdersProfileSettingsDto(
                ProfileId: profileId,
                PickupProvince: null,
                InvoiceDir: null,
                AutoPrepare: false,
                AutoRedownloadMissingSlips: true,
                UpdatedAt: string.Empty);
        }

        return new OrdersProfileSettingsDto(
            ProfileId: reader.GetInt64(0),
            PickupProvince: reader.IsDBNull(1) ? null : NullIfEmpty(reader.GetString(1)),
            InvoiceDir: reader.IsDBNull(2) ? null : NullIfEmpty(reader.GetString(2)),
            AutoPrepare: reader.GetInt64(3) != 0,
            AutoRedownloadMissingSlips: reader.GetInt64(4) != 0,
            UpdatedAt: reader.IsDBNull(5) ? string.Empty : reader.GetString(5));
    }

    private static string? ReadInvoiceDirCore(SqliteConnection conn, long profileId)
    {
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT invoice_dir FROM orders_profile_settings WHERE profile_id = @profileId LIMIT 1;";
        cmd.Parameters.AddWithValue("@profileId", profileId);
        return NullIfEmpty(cmd.ExecuteScalar() as string);
    }

    private static long? ParseShopIdLong(string? raw)
    {
        var s = NullIfEmpty(raw);
        return s is not null && long.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out var id)
            ? id
            : null;
    }

    private static string EscapeLikePattern(string term)
        => term.Replace("\\", "\\\\").Replace("%", "\\%").Replace("_", "\\_");

    private sealed class MutableShopState
    {
        public string ShopKey { get; set; } = string.Empty;
        public long? ProfileId { get; set; }
        public string? ShopId { get; set; }
        public string? ShopRowKey { get; set; }
        public string? ShopName { get; set; }
        public string? ShopLogin { get; set; }
        public string? LastOrderCheckAt { get; set; }
        public string? LastReturnCheckAt { get; set; }
        public int? LastReturnCount { get; set; }
        public bool ConSot { get; set; }
        public string SotLyDo { get; set; } = string.Empty;
        public int OrderCount { get; set; }
        public int PrepareCount { get; set; }
        public int MissingFinalCount { get; set; }
        public int ReturnCodeCount { get; set; }
    }
}
