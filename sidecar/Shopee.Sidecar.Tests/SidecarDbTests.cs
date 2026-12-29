using System.Text.Json;
using Microsoft.Data.Sqlite;
using Shopee.Sidecar.Data;
using Shopee.Sidecar.Hub;
using Xunit;

namespace Shopee.Sidecar.Tests;

public sealed class SidecarDbTests : IDisposable
{
    private readonly string _tempDir;
    private readonly SidecarDb _db;

    public SidecarDbTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), $"shopee-sidecar-db-tests-{Guid.NewGuid():N}");
        _db = new SidecarDb(_tempDir);
    }

    public void Dispose()
    {
        SqliteConnection.ClearAllPools();
        if (Directory.Exists(_tempDir))
        {
            Directory.Delete(_tempDir, recursive: true);
        }
    }

    [Fact]
    public void ProfileCrud_AndCascadeDelete_WorkAsExpected()
    {
        var created = _db.SaveProfile(new ProfileSaveInput(
            Id: null,
            Name: " Main Profile ",
            Lane: "ORDERS",
            LoginType: "SubAccount",
            SubaccountUser: "sub_user_1",
            ProxyUrl: "http://127.0.0.1:8080",
            Notes: "initial"));

        Assert.True(created.Id > 0);
        Assert.Equal("Main Profile", created.Name);
        Assert.Equal("orders", created.Lane);
        Assert.Equal("subaccount", created.LoginType);
        Assert.Equal($"persist:profile-{created.Id}", created.PartitionKey);
        Assert.Equal(0, created.ShopCount);

        var updated = _db.SaveProfile(new ProfileSaveInput(
            Id: created.Id,
            Name: "Updated Profile",
            Lane: "harvest",
            LoginType: "direct",
            SubaccountUser: null,
            ProxyUrl: null,
            Notes: "edited"));

        Assert.Equal(created.Id, updated.Id);
        Assert.Equal("Updated Profile", updated.Name);
        Assert.Equal("harvest", updated.Lane);
        Assert.Equal("direct", updated.LoginType);
        Assert.Null(updated.SubaccountUser);

        _db.UpsertShopsFromPicker(created.Id, [new PickerShopInput("row-1", "Shop One", "login1")], complete: false);
        var snapId = _db.RecordSnapshot(created.Id, "row-1", new SyncSnapshotInput(
            ShopId: 9001,
            ShopName: "Shop One Real",
            CompleteStatuses: ["live"],
            Items: [new SellerShopProductItem(1, "Item 1", "SKU-1", "live", 10000, 12000, 5, null, null)]));
        Assert.True(snapId > 0);

        var profiles = _db.ListProfiles();
        Assert.Single(profiles);
        Assert.Equal(1, profiles[0].ShopCount);

        Assert.True(_db.DeleteProfile(created.Id));
        Assert.Empty(_db.ListProfiles());
        Assert.Empty(_db.ListShops(created.Id));

        // sync_snapshots survives with profile_id SET NULL.
        var latest = _db.GetLatestSnapshot(9001);
        Assert.True(latest.Found);
        Assert.NotNull(latest.Summary);
        Assert.Equal(1, latest.Summary.ItemCount);

        Assert.False(_db.DeleteProfile(created.Id));
    }

    [Fact]
    public void SaveProfile_RejectsInvalidInputs()
    {
        Assert.Throws<SidecarValidationException>(() =>
            _db.SaveProfile(new ProfileSaveInput(null, "   ", "orders", "direct")));
        Assert.Throws<SidecarValidationException>(() =>
            _db.SaveProfile(new ProfileSaveInput(null, "Bad Lane", "invalid", "direct")));
        Assert.Throws<SidecarValidationException>(() =>
            _db.SaveProfile(new ProfileSaveInput(null, "Bad Login", "xem", "oauth")));
        Assert.Throws<SidecarValidationException>(() =>
            _db.SaveProfile(new ProfileSaveInput(999, "Missing Id", "xem", "direct")));
    }

    [Fact]
    public void UpsertFromPicker_PreservesShopIdAndSyncCounts_OnPartialAndCompleteScans()
    {
        var profile = _db.SaveProfile(new ProfileSaveInput(null, "P1", "marketing", "subaccount"));

        var total1 = _db.UpsertShopsFromPicker(profile.Id,
        [
            new PickerShopInput("r1", "Shop A", "login_a"),
            new PickerShopInput("r2", "Shop B", "login_b"),
            new PickerShopInput("r3", "Shop C", "login_c"),
        ], complete: false);
        Assert.Equal(3, total1);

        // Link r1 and sync r2. Leave r3 unsynced and unlinked.
        Assert.True(_db.UpdateShopInfo(profile.Id, "r1", 101, "Shop A Official"));
        _db.RecordSnapshot(profile.Id, "r2", new SyncSnapshotInput(
            ShopId: 202,
            ShopName: "Shop B Official",
            CompleteStatuses: ["live", "draft"],
            Items:
            [
                new SellerShopProductItem(1, "L1", "S1", "live", 100, 100, 1, null, null),
                new SellerShopProductItem(2, "D1", "S2", "draft", 100, 100, 0, null, null),
            ]));

        // Partial scan updates r1 name/login without wiping shop_id or r2 sync counts.
        var total2 = _db.UpsertShopsFromPicker(profile.Id,
        [
            new PickerShopInput("r1", "Shop A Renamed", ""),
        ], complete: false);
        Assert.Equal(3, total2);

        var afterPartial = _db.ListShops(profile.Id);
        var r1Partial = afterPartial.Single(s => s.RowKey == "r1");
        Assert.Equal(101, r1Partial.ShopId);
        Assert.Equal("Shop A Renamed", r1Partial.ShopName);
        Assert.Equal("login_a", r1Partial.ShopLogin);

        var r2Partial = afterPartial.Single(s => s.RowKey == "r2");
        Assert.Equal(202, r2Partial.ShopId);
        Assert.Equal(1, r2Partial.LiveCount);
        Assert.Equal(1, r2Partial.DraftCount);
        Assert.NotNull(r2Partial.LastSyncAt);

        // Complete scan omits r1 (linked), r2 (synced), r3 (stale unsynced).
        // Only r3 should be pruned; r1 and r2 must remain intact.
        var total3 = _db.UpsertShopsFromPicker(profile.Id,
        [
            new PickerShopInput("r4", "Shop D", "login_d"),
        ], complete: true);
        Assert.Equal(3, total3);

        var afterComplete = _db.ListShops(profile.Id);
        Assert.Contains(afterComplete, s => s.RowKey == "r1" && s.ShopId == 101);
        Assert.Contains(afterComplete, s => s.RowKey == "r2" && s.ShopId == 202 && s.LiveCount == 1 && s.DraftCount == 1 && s.LastSyncAt is not null);
        Assert.DoesNotContain(afterComplete, s => s.RowKey == "r3");
        Assert.Contains(afterComplete, s => s.RowKey == "r4" && s.ShopName == "Shop D");
    }

    [Fact]
    public void UpdateShopInfo_InsertsWhenRowKeyOmittedAndShopMissing()
    {
        var profile = _db.SaveProfile(new ProfileSaveInput(null, "Direct P", "xem", "direct"));

        Assert.True(_db.UpdateShopInfo(profile.Id, null, 777888, "Direct Shop"));
        var shops = _db.ListShops(profile.Id);
        Assert.Single(shops);
        Assert.Equal("777888", shops[0].RowKey);
        Assert.Equal(777888, shops[0].ShopId);
        Assert.Equal("Direct Shop", shops[0].ShopName);

        Assert.True(_db.UpdateShopInfo(profile.Id, "", 777888, "Direct Shop v2"));
        Assert.Equal("Direct Shop v2", _db.ListShops(profile.Id)[0].ShopName);

        // Non-existent explicit rowKey returns false.
        Assert.False(_db.UpdateShopInfo(profile.Id, "missing-row", 123, "Nope"));
    }

    [Fact]
    public void SnapshotRecording_ComputesCounts_FallsBackToStats_AndLimitsSampleItems()
    {
        var profile = _db.SaveProfile(new ProfileSaveInput(null, "Sync P", "orders", "direct"));

        var manyItems = Enumerable.Range(1, 60)
            .Select(i => new SellerShopProductItem(
                ItemId: i,
                Name: $"Product {i}",
                ParentSku: $"SKU-{i}",
                Status: i switch
                {
                    <= 40 => "live",
                    <= 50 => "draft",
                    <= 56 => "violation",
                    _ => "reviewing",
                },
                PriceMin: 1000,
                PriceMax: 2000,
                Stock: 10,
                CoverImage: null,
                Variations: null))
            .ToList();

        var snapId = _db.RecordSnapshot(profile.Id, null, new SyncSnapshotInput(
            ShopId: 555,
            ShopName: "Big Shop",
            CompleteStatuses: ["live", "draft", "violation", "reviewing"],
            Items: manyItems,
            StartedAt: "2026-12-23T00:00:00Z",
            FinishedAt: "2026-12-23T00:01:00Z"));

        var latest = _db.GetLatestSnapshot(555);
        Assert.True(latest.Found);
        Assert.NotNull(latest.Summary);
        Assert.NotNull(latest.SampleItems);
        Assert.Equal(snapId, latest.Summary.SnapshotId);
        Assert.Equal(60, latest.Summary.ItemCount);
        Assert.Equal(40, latest.Summary.LiveCount);
        Assert.Equal(10, latest.Summary.DraftCount);
        Assert.Equal(6, latest.Summary.ViolationCount);
        Assert.Equal(4, latest.Summary.ReviewingCount);
        Assert.Equal(50, latest.SampleItems.Count);
        Assert.False(latest.Summary.PushedToHub);

        _db.UpdateSnapshotPushStatus(snapId, pushed: true, hubError: null);
        Assert.True(_db.GetLatestSnapshot(555).Summary!.PushedToHub);

        // Fallback to stats when items array is empty.
        using var statsDoc = JsonDocument.Parse("""{"live": 12, "draft": 3, "violation": 2, "reviewing": 1}""");
        var statsSnapId = _db.RecordSnapshot(profile.Id, null, new SyncSnapshotInput(
            ShopId: 555,
            ShopName: "Big Shop",
            CompleteStatuses: ["live"],
            Stats: statsDoc.RootElement.Clone(),
            Items: []));

        var latestStats = _db.GetLatestSnapshot(555);
        Assert.Equal(statsSnapId, latestStats.Summary!.SnapshotId);
        Assert.Equal(0, latestStats.Summary.ItemCount);
        Assert.Equal(12, latestStats.Summary.LiveCount);
        Assert.Equal(3, latestStats.Summary.DraftCount);
        Assert.Equal(2, latestStats.Summary.ViolationCount);
        Assert.Equal(1, latestStats.Summary.ReviewingCount);
        Assert.Empty(latestStats.SampleItems!);

        var missing = _db.GetLatestSnapshot(999999);
        Assert.False(missing.Found);
        Assert.Null(missing.Summary);
        Assert.Null(missing.SampleItems);
    }

    [Fact]
    public void HubConfig_MasksToken_AndSupportsKeepExistingToken()
    {
        var initial = _db.GetHubConfigView();
        Assert.Equal(string.Empty, initial.BaseUrl);
        Assert.False(initial.HasToken);
        Assert.Equal(string.Empty, initial.TokenMasked);
        Assert.False(initial.AutoPushSync);

        _db.SaveHubConfig(new HubConfigSaveInput(
            BaseUrl: "https://hub.example.com///",
            ApiToken: "super-secret-token-9876",
            KeepExistingToken: false,
            MachineCode: "  PC-01 ",
            AutoPushSync: true));

        var saved = _db.GetHubConfigView();
        Assert.Equal("https://hub.example.com", saved.BaseUrl);
        Assert.True(saved.HasToken);
        Assert.Equal("****9876", saved.TokenMasked);
        Assert.DoesNotContain("super-secret", saved.TokenMasked);
        Assert.Equal("PC-01", saved.MachineCode);
        Assert.True(saved.AutoPushSync);

        // Saving with keepExistingToken=true preserves raw token even if apiToken is empty or different.
        _db.SaveHubConfig(new HubConfigSaveInput(
            BaseUrl: "https://hub2.example.com/",
            ApiToken: "",
            KeepExistingToken: true,
            MachineCode: "PC-02",
            AutoPushSync: false));

        var raw = _db.GetHubConfigRecord();
        Assert.Equal("https://hub2.example.com", raw.BaseUrl);
        Assert.Equal("super-secret-token-9876", raw.ApiToken);
        Assert.Equal("PC-02", raw.MachineCode);
        Assert.False(raw.AutoPushSync);

        // Short token is fully masked.
        _db.SaveHubConfig(new HubConfigSaveInput("https://hub2.example.com", "abc123", false, "PC-02", false));
        Assert.Equal("******", _db.GetHubConfigView().TokenMasked);

        // Empty baseUrl is allowed (unconfigured), invalid scheme is rejected.
        _db.SaveHubConfig(new HubConfigSaveInput("", "", true, "PC-02", false));
        Assert.Equal(string.Empty, _db.GetHubConfigView().BaseUrl);
        Assert.Throws<SidecarValidationException>(() =>
            _db.SaveHubConfig(new HubConfigSaveInput("ftp://bad", "tok", false, "PC-02", false)));
        Assert.Throws<SidecarValidationException>(() =>
            _db.SaveHubConfig(new HubConfigSaveInput("not-a-url", "tok", false, "PC-02", false)));
    }

    [Fact]
    public void SyncSnapshotInput_AcceptsNumericEpochTimestamps_ForStartedAndFinishedAt()
    {
        const string json = """
            {
              "shopId": 4242,
              "shopName": "Epoch Shop",
              "completeStatuses": ["live"],
              "startedAt": 1735689600000,
              "finishedAt": 1735689660,
              "items": []
            }
            """;

        var snapshot = JsonSerializer.Deserialize<SyncSnapshotInput>(json, SidecarJson.Options);
        Assert.NotNull(snapshot);
        Assert.Equal("2025-01-01T00:00:00.0000000+00:00", snapshot.StartedAt);
        Assert.Equal("2025-01-01T00:01:00.0000000+00:00", snapshot.FinishedAt);

        const string invalidJson = """
            {
              "shopId": 4242,
              "startedAt": "not-a-time",
              "finishedAt": "",
              "items": []
            }
            """;

        var invalidSnap = JsonSerializer.Deserialize<SyncSnapshotInput>(invalidJson, SidecarJson.Options);
        Assert.NotNull(invalidSnap);
        Assert.Null(invalidSnap.StartedAt);
        Assert.Null(invalidSnap.FinishedAt);
    }

    [Fact]
    public void NullableDateTimeOffsetConverter_HandlesEdgeCasesGracefully()
    {
        const string json = """
            {
              "itemId": 42,
              "name": "Edge Case Item",
              "parentSku": "SKU-42",
              "status": "live",
              "priceMin": 1000,
              "priceMax": 1000,
              "stock": 5,
              "coverImage": null,
              "variations": [],
              "createdAt": "2026-01-02T03:04:05Z",
              "modifiedAt": "",
              "violationDeadline": "not-a-valid-date"
            }
            """;

        var item = JsonSerializer.Deserialize<SellerShopProductItem>(json, SidecarJson.Options);
        Assert.NotNull(item);
        Assert.Equal(42, item.ItemId);
        Assert.NotNull(item.CreatedAt);
        Assert.Null(item.ModifiedAt);
        Assert.Null(item.ViolationDeadline);
    }

    [Fact]
    public void UpdateShopInfo_And_RecordSnapshot_RejectMismatchedNumericRowKey_WithoutOrphanSnapshot()
    {
        var profile = _db.SaveProfile(new ProfileSaveInput(null, "Guard P", "xem", "subaccount"));
        _db.UpsertShopsFromPicker(profile.Id,
        [
            new PickerShopInput("718429368", "Shop A", "ziijmuoiphan965"),
            new PickerShopInput("876477475", "Jinx Sneakers", "jinx_login"),
        ], complete: false);

        var exUpdate = Assert.Throws<SidecarValidationException>(() =>
            _db.UpdateShopInfo(profile.Id, "718429368", 876477475, "Jinx Sneakers"));
        Assert.Contains("does not match numeric rowKey", exUpdate.Message);

        var exSnap = Assert.Throws<SidecarValidationException>(() =>
            _db.RecordSnapshot(profile.Id, "718429368", new SyncSnapshotInput(
                ShopId: 876477475,
                ShopName: "Jinx Sneakers",
                CompleteStatuses: ["live"],
                Items: [new SellerShopProductItem(1, "Wrong", "SKU-W", "live", 1000, 1000, 1, null, null)])));
        Assert.Contains("does not match numeric rowKey", exSnap.Message);

        // No orphan snapshot left behind and row stays uncorrupted.
        Assert.False(_db.GetLatestSnapshot(876477475).Found);
        var shop = _db.ListShops(profile.Id).Single(s => s.RowKey == "718429368");
        Assert.Null(shop.ShopId);
        Assert.Equal("Shop A", shop.ShopName);
    }

    [Fact]
    public void UpdateShopInfo_And_RecordSnapshot_RejectDuplicateShopIdAcrossRowKeysInSameProfile()
    {
        var profile = _db.SaveProfile(new ProfileSaveInput(null, "Owner P", "xem", "subaccount"));
        _db.UpsertShopsFromPicker(profile.Id,
        [
            new PickerShopInput("row-a", "Shop A", "login_a"),
            new PickerShopInput("row-b", "Shop B", "login_b"),
        ], complete: false);

        Assert.True(_db.UpdateShopInfo(profile.Id, "row-a", 876477475, "Jinx Sneakers"));

        var exUpdate = Assert.Throws<SidecarValidationException>(() =>
            _db.UpdateShopInfo(profile.Id, "row-b", 876477475, "Jinx Sneakers Copy"));
        Assert.Contains("already linked to rowKey 'row-a'", exUpdate.Message);

        var exSnap = Assert.Throws<SidecarValidationException>(() =>
            _db.RecordSnapshot(profile.Id, "row-b", new SyncSnapshotInput(
                ShopId: 876477475,
                ShopName: "Jinx Sneakers Copy",
                CompleteStatuses: ["live"],
                Items: [new SellerShopProductItem(1, "Dup", "SKU-D", "live", 1000, 1000, 1, null, null)])));
        Assert.Contains("already linked to rowKey 'row-a'", exSnap.Message);

        Assert.False(_db.GetLatestSnapshot(876477475).Found);
        var rowB = _db.ListShops(profile.Id).Single(s => s.RowKey == "row-b");
        Assert.Null(rowB.ShopId);
        Assert.Equal("Shop B", rowB.ShopName);
    }

    [Fact]
    public void ReopeningDb_RepairsMismatchedNumericShopRows_FromSnapshotOrLoginFallback()
    {
        var profile = _db.SaveProfile(new ProfileSaveInput(null, "Repair P", "xem", "subaccount"));
        var now = DateTimeOffset.UtcNow.ToString("O");

        // Seed a valid snapshot for 718429368 and two corrupted discovered_shops rows directly in SQLite.
        using (var conn = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = _db.DbPath }.ToString()))
        {
            conn.Open();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = """
                INSERT INTO sync_snapshots (
                    profile_id, shop_id, shop_name, complete_statuses_json, stats_json, items_json,
                    item_count, live_count, draft_count, violation_count, reviewing_count,
                    started_at, finished_at, pushed_to_hub, hub_error, created_at
                )
                VALUES (
                    @profileId, 718429368, 'ziijmuoiphan965', '["live"]', NULL, '[]',
                    0, 0, 0, 0, 0,
                    NULL, NULL, 0, NULL, @now
                );

                INSERT INTO discovered_shops (profile_id, row_key, shop_id, shop_name, shop_login, last_seen_at)
                VALUES
                    (@profileId, '718429368', 876477475, 'Jinx Sneakers', 'ziijmuoiphan965', @now),
                    (@profileId, '555666777', 876477475, 'Wrong Shop', 'fallback_login_555', @now);
                """;
            cmd.Parameters.AddWithValue("@profileId", profile.Id);
            cmd.Parameters.AddWithValue("@now", now);
            cmd.ExecuteNonQuery();
        }

        // Re-opening runs InitializeSchema() -> RepairMismatchedNumericShopRows() (and must be idempotent).
        var reopened = new SidecarDb(_tempDir);
        var shops = reopened.ListShops(profile.Id);

        var repairedWithSnap = shops.Single(s => s.RowKey == "718429368");
        Assert.Equal(718429368, repairedWithSnap.ShopId);
        Assert.Equal("ziijmuoiphan965", repairedWithSnap.ShopName);

        var repairedWithFallback = shops.Single(s => s.RowKey == "555666777");
        Assert.Equal(555666777, repairedWithFallback.ShopId);
        Assert.Equal("fallback_login_555", repairedWithFallback.ShopName);

        // Second reopen remains unchanged and idempotent.
        var reopenedAgain = new SidecarDb(_tempDir);
        var shopsAgain = reopenedAgain.ListShops(profile.Id);
        Assert.Equal(718429368, shopsAgain.Single(s => s.RowKey == "718429368").ShopId);
        Assert.Equal("ziijmuoiphan965", shopsAgain.Single(s => s.RowKey == "718429368").ShopName);
        Assert.Equal(555666777, shopsAgain.Single(s => s.RowKey == "555666777").ShopId);
        Assert.Equal("fallback_login_555", shopsAgain.Single(s => s.RowKey == "555666777").ShopName);
    }

    [Fact]
    public void MigrateUnifiedAccountsV1_DeduplicatesPerLaneProfilesPreservingShopsConfigsAndXemId()
    {
        var rawDir = Path.Combine(_tempDir, "migrate-raw-db");
        Directory.CreateDirectory(rawDir);
        var rawDbPath = Path.Combine(rawDir, "sidecar.db");
        var now = DateTimeOffset.UtcNow.ToString("O");

        using (var conn = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = rawDbPath }.ToString()))
        {
            conn.Open();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = $"""
                PRAGMA foreign_keys=ON;

                CREATE TABLE browser_profiles (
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

                CREATE TABLE discovered_shops (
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

                CREATE TABLE pm_shop_export_configs (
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

                CREATE TABLE app_settings (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE marketing_configs (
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

                INSERT INTO browser_profiles (id, name, lane, login_type, subaccount_user, proxy_url, notes, created_at, updated_at)
                VALUES
                    (2, 'hoangdh200392:muinx4', 'xem', 'subaccount', NULL, NULL, 'keeper-note', '{now}', '{now}'),
                    (4, 'hoangdh200392:muinx4', 'marketing', 'subaccount', NULL, 'http://proxy-from-mkt', 'mkt-note', '{now}', '{now}');

                INSERT INTO discovered_shops (id, profile_id, row_key, shop_id, shop_name, shop_login, last_seen_at, last_sync_at, live_count, draft_count, violation_count, reviewing_count)
                VALUES
                    (10, 2, 'rk-1', 101, 'Shop One', 'shop1', '{now}', NULL, 2, 0, 0, 0),
                    (11, 2, 'rk-2', NULL, '', NULL, '{now}', NULL, 0, 0, 0, 0),
                    (20, 4, 'rk-1', 101, 'Shop One', 'shop1', '{now}', '{now}', 9, 1, 0, 0),
                    (21, 4, 'rk-2', 202, 'Shop Two', 'shop2', '{now}', NULL, 4, 0, 0, 0);

                INSERT INTO pm_shop_export_configs (discovered_shop_id, image_key, stock_per_variation, weight_grams, length_cm, width_cm, height_cm, manual_sheet, is_excel_exported, updated_at)
                VALUES (21, 'img-key-202', 500, 300, 12, 12, 12, 'Sheet2', 1, '{now}');

                INSERT INTO marketing_configs (profile_id, tu_dong, phan_tram, cfg_updated_at, owner_machine)
                VALUES
                    (2, 0, 5, NULL, ''),
                    (4, 1, 15, '2026-12-20T00:00:00Z', 'PC-MKT');

                INSERT INTO app_settings (key, value, updated_at)
                VALUES ('{SidecarDb.SettingKeyOrdersAutoLoop}', @autoLoopJson, '{now}');
                """;
            cmd.Parameters.AddWithValue(
                "@autoLoopJson",
                """{"enabled":true,"intervalMinutes":10,"profileIds":[4],"autoPushDirectory":true,"enableHubCommands":false,"parallelCount":1}""");
            cmd.ExecuteNonQuery();
        }

        var migrated = new SidecarDb(rawDir);

        var profiles = migrated.ListProfiles();
        var single = Assert.Single(profiles);
        Assert.Equal(2, single.Id);
        Assert.Equal("xem", single.Lane);
        Assert.Equal("hoangdh200392:muinx4", single.SubaccountUser);
        Assert.Equal("http://proxy-from-mkt", single.ProxyUrl);
        Assert.Equal("keeper-note", single.Notes);
        Assert.Equal(2, single.ShopCount);

        var shops = migrated.ListShops(2);
        var s1 = shops.Single(s => s.RowKey == "rk-1");
        Assert.Equal(101, s1.ShopId);
        Assert.Equal(9, s1.LiveCount);
        Assert.Equal(1, s1.DraftCount);
        Assert.NotNull(s1.LastSyncAt);

        var s2 = shops.Single(s => s.RowKey == "rk-2");
        Assert.Equal(202, s2.ShopId);
        Assert.Equal("Shop Two", s2.ShopName);
        Assert.Equal("shop2", s2.ShopLogin);
        Assert.Equal(4, s2.LiveCount);

        var exportShop2 = migrated.ListPmExportShops().Single(s => s.DiscoveredShopId == s2.Id);
        Assert.Equal("img-key-202", exportShop2.ImageKey);
        Assert.Equal(500, exportShop2.StockPerVariation);
        Assert.Equal("Sheet2", exportShop2.ManualSheet);

        var autoLoop = migrated.GetOrdersAutoLoopSettings();
        Assert.Equal([2L], autoLoop.ProfileIds);

        var mktProfiles = migrated.ListMarketingProfiles();
        var mktSingle = Assert.Single(mktProfiles);
        Assert.Equal(2, mktSingle.ProfileId);
        Assert.Equal("persist:profile-2-marketing", mktSingle.PartitionKey);
        Assert.True(mktSingle.Config.TuDong);
        Assert.Equal(15, mktSingle.Config.PhanTram);

        Assert.Equal("1", migrated.GetAppSetting(SidecarDb.SettingKeySchemaUnifiedAccountsV1));

        // Reopening is idempotent.
        var reopened = new SidecarDb(rawDir);
        Assert.Single(reopened.ListProfiles());
        Assert.Equal(2, reopened.ListProfiles()[0].Id);
        Assert.Equal(15, reopened.ListMarketingProfiles()[0].Config.PhanTram);
    }

    [Fact]
    public void SaveProfile_WithNullLane_DefaultsToXemAndCreatesMarketingConfig()
    {
        var p = _db.SaveProfile(new ProfileSaveInput(
            Id: null,
            Name: "Unified Null Lane",
            Lane: null,
            LoginType: "subaccount",
            SubaccountUser: "unified@test"));

        Assert.Equal("xem", p.Lane);

        var mkt = Assert.Single(_db.ListMarketingProfiles(), x => x.ProfileId == p.Id);
        Assert.Equal($"persist:profile-{p.Id}-marketing", mkt.PartitionKey);

        // Updating with Lane: null preserves existing lane on an existing row.
        var ordersProf = _db.SaveProfile(new ProfileSaveInput(null, "Keep Lane", "orders", "subaccount", "keep@test"));
        var updated = _db.SaveProfile(new ProfileSaveInput(ordersProf.Id, "Keep Lane Renamed", null, "subaccount", "keep@test"));
        Assert.Equal("orders", updated.Lane);
    }
}
