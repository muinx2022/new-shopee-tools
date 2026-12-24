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
}
