using System.Globalization;
using System.Reflection;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Shopee.Core.MassUpload.Video;
using Shopee.Sidecar.Data;
using Shopee.Sidecar.Harvest;
using Shopee.Sidecar.Hub;
using Shopee.Sidecar.Marketing;
using Shopee.Sidecar.Orders;
using Shopee.Sidecar.ProductMan;

namespace Shopee.Sidecar.Rpc;

/// <summary>
/// Dispatches newline-delimited JSON-RPC 2.0 requests for the local Shopee sidecar.
/// </summary>
public sealed class SidecarDispatcher : IAsyncDisposable
{
    public static readonly string SidecarVersion = ResolveSidecarVersion();

    private readonly SidecarDb _db;
    private readonly HubSyncClient _hubClient;
    private readonly GoogleSheetSyncService? _gsheetService;
    private readonly object _exportInitLock = new();
    private ProductManExportManager? _exportManager;
    private readonly bool _ownsExportManager;
    private readonly object _videoInitLock = new();
    private ProductManVideoManager? _videoManager;
    private readonly bool _ownsVideoManager;
    private readonly object _ordersInitLock = new();
    private OrdersSidecarManager? _ordersManager;
    private readonly bool _ownsOrdersManager;
    private readonly object _marketingInitLock = new();
    private MarketingSidecarManager? _marketingManager;
    private readonly bool _ownsMarketingManager;
    private readonly object _harvestInitLock = new();
    private HarvestSidecarManager? _harvestManager;
    private readonly bool _ownsHarvestManager;
    private readonly string? _legacyConfigPath;
    private int _disposed;

    public SidecarDispatcher(
        SidecarDb db,
        HubSyncClient hubClient,
        ProductManExportManager? exportManager = null,
        string? legacyConfigPath = null,
        ProductManVideoManager? videoManager = null,
        OrdersSidecarManager? ordersManager = null,
        GoogleSheetSyncService? gsheetService = null,
        MarketingSidecarManager? marketingManager = null,
        HarvestSidecarManager? harvestManager = null)
    {
        _db = db ?? throw new ArgumentNullException(nameof(db));
        _hubClient = hubClient ?? throw new ArgumentNullException(nameof(hubClient));
        _exportManager = exportManager;
        _ownsExportManager = exportManager is null;
        _legacyConfigPath = legacyConfigPath;
        _videoManager = videoManager;
        _ownsVideoManager = videoManager is null;
        _ordersManager = ordersManager;
        _ownsOrdersManager = ordersManager is null;
        _gsheetService = gsheetService;
        _marketingManager = marketingManager;
        _ownsMarketingManager = marketingManager is null;
        _harvestManager = harvestManager;
        _ownsHarvestManager = harvestManager is null;
    }

    private static string ResolveSidecarVersion()
    {
        var asm = typeof(SidecarDispatcher).Assembly;
        var info = asm.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion;
        if (!string.IsNullOrWhiteSpace(info))
        {
            var plusIdx = info.IndexOf('+');
            var clean = (plusIdx >= 0 ? info[..plusIdx] : info).Trim();
            if (clean.Length > 0)
            {
                return clean;
            }
        }

        return asm.GetName().Version?.ToString(3) ?? "1.1.1";
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
        {
            return;
        }

        if (_ownsVideoManager && _videoManager is not null)
        {
            _videoManager.Dispose();
        }

        if (_ownsOrdersManager && _ordersManager is not null)
        {
            _ordersManager.Dispose();
        }

        if (_ownsMarketingManager && _marketingManager is not null)
        {
            _marketingManager.Dispose();
        }

        if (_ownsExportManager && _exportManager is not null)
        {
            await _exportManager.DisposeAsync().ConfigureAwait(false);
        }

        if (_ownsHarvestManager && _harvestManager is not null)
        {
            await _harvestManager.DisposeAsync().ConfigureAwait(false);
        }
    }

    private ProductManExportManager ExportManager
    {
        get
        {
            if (_exportManager is not null) return _exportManager;
            lock (_exportInitLock)
            {
                return _exportManager ??= new ProductManExportManager(_db, _hubClient);
            }
        }
    }

    private ProductManVideoManager VideoManager
    {
        get
        {
            if (_videoManager is not null) return _videoManager;
            lock (_videoInitLock)
            {
                return _videoManager ??= new ProductManVideoManager(_db, _hubClient, ExportManager.Store);
            }
        }
    }

    private OrdersSidecarManager OrdersManager
    {
        get
        {
            if (_ordersManager is not null) return _ordersManager;
            lock (_ordersInitLock)
            {
                return _ordersManager ??= new OrdersSidecarManager(_db, _hubClient, gsheetService: _gsheetService);
            }
        }
    }

    private MarketingSidecarManager MarketingManager
    {
        get
        {
            if (_marketingManager is not null) return _marketingManager;
            lock (_marketingInitLock)
            {
                return _marketingManager ??= new MarketingSidecarManager(_db, _hubClient);
            }
        }
    }

    private HarvestSidecarManager HarvestManager
    {
        get
        {
            if (_harvestManager is not null) return _harvestManager;
            lock (_harvestInitLock)
            {
                return _harvestManager ??= new HarvestSidecarManager(_db, _hubClient);
            }
        }
    }

    public async Task<string> DispatchLineAsync(string rawLine, CancellationToken ct = default)
    {
        var response = await DispatchRawAsync(rawLine, ct).ConfigureAwait(false);
        return JsonSerializer.Serialize(response, SidecarJson.Options);
    }

    public async Task<JsonRpcResponse> DispatchRawAsync(string rawLine, CancellationToken ct = default)
    {
        JsonDocument doc;
        try
        {
            doc = JsonDocument.Parse(rawLine);
        }
        catch (JsonException ex)
        {
            return JsonRpcResponse.Failure(null, JsonRpcErrorCodes.ParseError, $"Malformed JSON: {ex.Message}");
        }

        using (doc)
        {
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                return JsonRpcResponse.Failure(null, JsonRpcErrorCodes.InvalidRequest, "Request must be a JSON object.");
            }

            JsonElement? id = null;
            if (root.TryGetProperty("id", out var idEl) && idEl.ValueKind != JsonValueKind.Null)
            {
                if (idEl.ValueKind is not (JsonValueKind.String or JsonValueKind.Number))
                {
                    return JsonRpcResponse.Failure(null, JsonRpcErrorCodes.InvalidRequest, "Request id must be a string, number, or null.");
                }

                id = idEl.Clone();
            }

            if (!root.TryGetProperty("jsonrpc", out var versionEl)
                || versionEl.ValueKind != JsonValueKind.String
                || !string.Equals(versionEl.GetString(), "2.0", StringComparison.Ordinal))
            {
                return JsonRpcResponse.Failure(id, JsonRpcErrorCodes.InvalidRequest, "jsonrpc must be \"2.0\".");
            }

            if (!root.TryGetProperty("method", out var methodEl)
                || methodEl.ValueKind != JsonValueKind.String
                || string.IsNullOrWhiteSpace(methodEl.GetString()))
            {
                return JsonRpcResponse.Failure(id, JsonRpcErrorCodes.InvalidRequest, "method must be a non-empty string.");
            }

            var method = methodEl.GetString()!;
            JsonElement? paramsEl = null;
            if (root.TryGetProperty("params", out var pEl) && pEl.ValueKind != JsonValueKind.Null)
            {
                if (pEl.ValueKind != JsonValueKind.Object)
                {
                    return JsonRpcResponse.Failure(id, JsonRpcErrorCodes.InvalidParams, "params must be a JSON object.");
                }

                paramsEl = pEl;
            }

            try
            {
                var result = await ExecuteMethodAsync(method, paramsEl, ct).ConfigureAwait(false);
                return JsonRpcResponse.Success(id, result);
            }
            catch (SidecarMethodNotFoundException ex)
            {
                return JsonRpcResponse.Failure(id, JsonRpcErrorCodes.MethodNotFound, ex.Message);
            }
            catch (SidecarValidationException ex)
            {
                return JsonRpcResponse.Failure(id, JsonRpcErrorCodes.InvalidParams, ex.Message);
            }
            catch (JsonException ex)
            {
                return JsonRpcResponse.Failure(id, JsonRpcErrorCodes.InvalidParams, $"Invalid params: {ex.Message}");
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception ex)
            {
                return JsonRpcResponse.Failure(id, JsonRpcErrorCodes.ServerError, ex.Message);
            }
        }
    }

    private async Task<object> ExecuteMethodAsync(string method, JsonElement? paramsEl, CancellationToken ct)
    {
        return method switch
        {
            "system.ping" => new
            {
                ok = true,
                version = SidecarVersion,
                dataDir = _db.DataDir,
                dbPath = _db.DbPath,
            },

            "profiles.list" => new
            {
                profiles = _db.ListProfiles(),
            },

            "profiles.save" => HandleProfilesSave(paramsEl),
            "profiles.delete" => HandleProfilesDelete(paramsEl),
            "shops.list" => HandleShopsList(paramsEl),
            "shops.upsertFromPicker" => HandleShopsUpsertFromPicker(paramsEl),
            "shops.updateShopInfo" => HandleShopsUpdateShopInfo(paramsEl),
            "shops.addManual" => HandleShopsAddManual(paramsEl),
            "shops.delete" => HandleShopsDelete(paramsEl),
            "shops.forgetPinned" => HandleShopsForgetPinned(paramsEl),
            "hub.getConfig" => _db.GetHubConfigView(),
            "hub.saveConfig" => HandleHubSaveConfig(paramsEl),
            "hub.testConnection" => await HandleHubTestConnectionAsync(ct).ConfigureAwait(false),
            "sync.recordAndOptionallyPush" => await HandleSyncRecordAndOptionallyPushAsync(paramsEl, ct).ConfigureAwait(false),
            "sync.getLatestSnapshot" => HandleSyncGetLatestSnapshot(paramsEl),
            "pm.listHubShops" => await HandlePmListHubShopsAsync(ct).ConfigureAwait(false),
            "pm.listHubProducts" => await HandlePmListHubProductsAsync(paramsEl, ct).ConfigureAwait(false),
            "pm.listOrdersShops" => await HandlePmListOrdersShopsAsync(ct).ConfigureAwait(false),
            "pm.setOrdersShop" => await HandlePmSetOrdersShopAsync(paramsEl, ct).ConfigureAwait(false),
            "pm.getSales" => await HandlePmGetSalesAsync(paramsEl, ct).ConfigureAwait(false),
            "pm.createDeleteRequest" => await HandlePmCreateDeleteRequestAsync(paramsEl, ct).ConfigureAwait(false),
            "pm.getDeleteCurrent" => await HandlePmGetDeleteCurrentAsync(paramsEl, ct).ConfigureAwait(false),
            "pm.getDeletePending" => await HandlePmGetDeletePendingAsync(paramsEl, ct).ConfigureAwait(false),
            "pm.getDeleteUnconfirmed" => await HandlePmGetDeleteUnconfirmedAsync(paramsEl, ct).ConfigureAwait(false),
            "pm.claimDeleteRequest" => await HandlePmClaimDeleteRequestAsync(paramsEl, ct).ConfigureAwait(false),
            "pm.reportDeleteResult" => await HandlePmReportDeleteResultAsync(paramsEl, ct).ConfigureAwait(false),
            "pm.cancelDeleteRequest" => await HandlePmCancelDeleteRequestAsync(paramsEl, ct).ConfigureAwait(false),
            "pm.listPendingDeleteRequests" => await HandlePmListPendingDeleteRequestsAsync(ct).ConfigureAwait(false),
            "pm.exportGridXlsx" => HandlePmExportGridXlsx(paramsEl),
            "pm.getExportConfig" => HandlePmGetExportConfig(),
            "pm.saveExportSettings" => HandlePmSaveExportSettings(paramsEl),
            "pm.saveShopExportConfig" => HandlePmSaveShopExportConfig(paramsEl),
            "pm.resetExcelExported" => HandlePmResetExcelExported(),
            "pm.importLegacyConfig" => HandlePmImportLegacyConfig(),
            "pm.listWorkbookSheets" => await HandlePmListWorkbookSheetsAsync(paramsEl, ct).ConfigureAwait(false),
            "pm.describeTemplates" => await HandlePmDescribeTemplatesAsync(paramsEl, ct).ConfigureAwait(false),
            "pm.previewExistingOnShopee" => await HandlePmPreviewExistingOnShopeeAsync(paramsEl, ct).ConfigureAwait(false),
            "pm.startExport" => HandlePmStartExport(paramsEl),
            "pm.getExportStatus" => ExportManager.GetExportStatus(),
            "pm.cancelExport" => new { cancelled = ExportManager.CancelExport() },
            "pm.retryFailedImages" => await HandlePmRetryFailedImagesAsync(paramsEl, ct).ConfigureAwait(false),
            "pm.listBatches" => await HandlePmListBatchesAsync(ct).ConfigureAwait(false),
            "pm.clearBatch" => await HandlePmClearBatchAsync(paramsEl, ct).ConfigureAwait(false),
            "pm.clearAllBatches" => await HandlePmClearAllBatchesAsync(ct).ConfigureAwait(false),
            "pm.previewUnblockBatch" => await HandlePmPreviewUnblockBatchAsync(paramsEl, ct).ConfigureAwait(false),
            "pm.unblockBatch" => await HandlePmUnblockBatchAsync(paramsEl, ct).ConfigureAwait(false),
            "pm.getHubStorage" => await ExportManager.GetHubStorageAsync(ct).ConfigureAwait(false),
            "pm.deleteAllSourceImages" => await HandlePmDeleteAllSourceImagesAsync(paramsEl, ct).ConfigureAwait(false),
            "pm.prepareAutoUpload" => await HandlePmPrepareAutoUploadAsync(paramsEl, ct).ConfigureAwait(false),
            "pm.exportAutoUploadShop" => await HandlePmExportAutoUploadShopAsync(paramsEl, ct).ConfigureAwait(false),
            "pm.cancelAutoUploadSession" => HandlePmCancelAutoUploadSession(paramsEl),
            "pm.markShopExcelExported" => HandlePmMarkShopExcelExported(paramsEl),
            "pm.videoInspectSource" => await HandlePmVideoInspectSourceAsync(paramsEl, ct).ConfigureAwait(false),
            "pm.videoPlan" => await HandlePmVideoPlanAsync(paramsEl, ct).ConfigureAwait(false),
            "pm.videoPrepareFile" => await HandlePmVideoPrepareFileAsync(paramsEl, ct).ConfigureAwait(false),
            "pm.videoKnownGet" => HandlePmVideoKnownGet(paramsEl),
            "pm.videoKnownAdd" => HandlePmVideoKnownAdd(paramsEl),
            "pm.videoRoundGet" => HandlePmVideoRoundGet(paramsEl),
            "pm.videoRoundMark" => HandlePmVideoRoundMark(paramsEl),
            "pm.videoRoundReset" => HandlePmVideoRoundReset(paramsEl),
            "orders.prepareFinals" => HandleOrdersPrepareFinals(paramsEl),
            "orders.persistSync" => await HandleOrdersPersistSyncAsync(paramsEl, ct).ConfigureAwait(false),
            "orders.getReturnCheckState" => HandleOrdersGetReturnCheckState(paramsEl),
            "orders.listShopStates" => HandleOrdersListShopStates(paramsEl),
            "orders.evalReturnPage" => HandleOrdersEvalReturnPage(paramsEl),
            "orders.commitReturnCheck" => await HandleOrdersCommitReturnCheckAsync(paramsEl, ct).ConfigureAwait(false),
            "orders.query" => HandleOrdersQuery(paramsEl),
            "orders.getStats" => HandleOrdersGetStats(paramsEl),
            "orders.listReturnCodes" => HandleOrdersListReturnCodes(paramsEl),
            "orders.pushPendingToHub" => await HandleOrdersPushPendingToHubAsync(paramsEl, ct).ConfigureAwait(false),
            "orders.exportCsv" => HandleOrdersExportCsv(paramsEl),
            "orders.reportShopVisit" => await HandleOrdersReportShopVisitAsync(paramsEl, ct).ConfigureAwait(false),
            "orders.getProfileSettings" => HandleOrdersGetProfileSettings(paramsEl),
            "orders.saveProfileSettings" => HandleOrdersSaveProfileSettings(paramsEl),
            "orders.decideAddressStep" => HandleOrdersDecideAddressStep(paramsEl),
            "orders.recordPickupAlert" => await HandleOrdersRecordPickupAlertAsync(paramsEl, ct).ConfigureAwait(false),
            "orders.dismissPickupAlert" => await HandleOrdersDismissPickupAlertAsync(paramsEl, ct).ConfigureAwait(false),
            "orders.listPickupAlerts" => HandleOrdersListPickupAlerts(paramsEl),
            "orders.recordPreparedOrder" => await HandleOrdersRecordPreparedOrderAsync(paramsEl, ct).ConfigureAwait(false),
            "orders.listMissingSlips" => HandleOrdersListMissingSlips(paramsEl),
            "orders.saveSlipPdf" => await HandleOrdersSaveSlipPdfAsync(paramsEl, ct).ConfigureAwait(false),
            "orders.getSlipInfo" => HandleOrdersGetSlipInfo(paramsEl),
            "orders.getGsheetConfig" => OrdersManager.GetGsheetConfig(),
            "orders.saveGsheetConfig" => await HandleOrdersSaveGsheetConfigAsync(paramsEl, ct).ConfigureAwait(false),
            "orders.pullGsheetConfigFromHub" => await OrdersManager.PullGsheetConfigFromHubAsync(ct).ConfigureAwait(false),
            "orders.getNotifyConfig" => OrdersManager.GetNotifyConfig(),
            "orders.saveNotifyConfig" => HandleOrdersSaveNotifyConfig(paramsEl),
            "orders.testNotifyWebhook" => await HandleOrdersTestNotifyWebhookAsync(paramsEl, ct).ConfigureAwait(false),
            "orders.pushToGsheet" => await HandleOrdersPushToGsheetAsync(paramsEl, ct).ConfigureAwait(false),
            "orders.resetGsheetFlags" => HandleOrdersResetGsheetFlags(paramsEl),
            "orders.syncPickupAlerts" => await HandleOrdersSyncPickupAlertsAsync(paramsEl, ct).ConfigureAwait(false),
            "orders.getDashboardStats" => await HandleOrdersGetDashboardStatsAsync(paramsEl, ct).ConfigureAwait(false),
            "orders.getPreparedByDay" => await HandleOrdersGetPreparedByDayAsync(paramsEl, ct).ConfigureAwait(false),
            "orders.getAutoLoopSettings" => OrdersManager.GetAutoLoopSettings(),
            "orders.saveAutoLoopSettings" => HandleOrdersSaveAutoLoopSettings(paramsEl),
            "orders.syncAccountsDirectory" => await HandleOrdersSyncAccountsDirectoryAsync(paramsEl, ct).ConfigureAwait(false),
            "orders.pollHubHeartbeat" => await OrdersManager.PollHubHeartbeatAsync(ct).ConfigureAwait(false),
            "orders.ackHubCommand" => await HandleOrdersAckHubCommandAsync(paramsEl, ct).ConfigureAwait(false),
            "mkt.getSettings" => MarketingManager.GetSettings(),
            "mkt.saveSettings" => HandleMktSaveSettings(paramsEl),
            "mkt.listProfiles" => new { profiles = MarketingManager.ListProfiles() },
            "mkt.importProfiles" => MarketingManager.ImportProfiles(),
            "mkt.getConfig" => HandleMktGetConfig(paramsEl),
            "mkt.saveConfig" => HandleMktSaveConfig(paramsEl),
            "mkt.buildProgramPlan" => HandleMktBuildProgramPlan(paramsEl),
            "mkt.recordShopResult" => HandleMktRecordShopResult(paramsEl),
            "mkt.updateFlashSkuProgress" => HandleMktUpdateFlashSkuProgress(paramsEl),
            "mkt.finalizeProgramRun" => HandleMktFinalizeProgramRun(paramsEl),
            "mkt.listShopResultsByDay" => HandleMktListShopResultsByDay(paramsEl),
            "mkt.resetProgress" => HandleMktResetProgress(paramsEl),
            "mkt.checkDueSchedules" => HandleMktCheckDueSchedules(paramsEl),
            "mkt.claimAutoAttempt" => HandleMktClaimAutoAttempt(paramsEl),
            "mkt.syncHubProfiles" => await MarketingManager.SyncHubProfilesAsync(ct).ConfigureAwait(false),
            "harvest.getSettings" => HarvestManager.GetSettings(),
            "harvest.saveSettings" => HandleHarvestSaveSettings(paramsEl),
            "harvest.scanWorkbook" => await HandleHarvestScanWorkbookAsync(paramsEl, ct).ConfigureAwait(false),
            "harvest.planRun" => await HandleHarvestPlanRunAsync(paramsEl, ct).ConfigureAwait(false),
            "harvest.saveItem" => await HandleHarvestSaveItemAsync(paramsEl, ct).ConfigureAwait(false),
            "harvest.recordFailure" => HandleHarvestRecordFailure(paramsEl),
            "harvest.saveFetchedMedia" => await HandleHarvestSaveFetchedMediaAsync(paramsEl, ct).ConfigureAwait(false),
            "harvest.downloadVideo" => await HandleHarvestDownloadVideoAsync(paramsEl, ct).ConfigureAwait(false),
            "harvest.getStats" => await HandleHarvestGetStatsAsync(paramsEl, ct).ConfigureAwait(false),
            "harvest.flushOutbox" => await HandleHarvestFlushOutboxAsync(paramsEl, ct).ConfigureAwait(false),
            "harvest.requeueFailed" => HarvestManager.RequeueFailed(),
            "harvest.resetSheets" => await HandleHarvestResetSheetsAsync(paramsEl, ct).ConfigureAwait(false),
            "harvest.retrySkipped" => await HandleHarvestRetrySkippedAsync(paramsEl, ct).ConfigureAwait(false),
            "harvest.getAccountsBundle" => HarvestManager.GetAccountsBundle(),
            "harvest.saveAccount" => HandleHarvestSaveAccount(paramsEl),
            "harvest.deleteAccounts" => HandleHarvestDeleteAccounts(paramsEl),
            "harvest.reenableAccounts" => HandleHarvestReenableAccounts(paramsEl),
            "harvest.markAccountState" => HandleHarvestMarkAccountState(paramsEl),
            "harvest.bulkImportAccounts" => HandleHarvestBulkImportAccounts(paramsEl),
            "harvest.importLegacyAccounts" => HandleHarvestImportLegacyAccounts(paramsEl),
            "harvest.readLegacyProfileCookies" => HandleHarvestReadLegacyProfileCookies(paramsEl),
            "harvest.saveProxyPool" => HandleHarvestSaveProxyPool(paramsEl),
            "harvest.testProxies" => await HandleHarvestTestProxiesAsync(paramsEl, ct).ConfigureAwait(false),
            "harvest.resolveAccountProxy" => await HandleHarvestResolveAccountProxyAsync(paramsEl, ct).ConfigureAwait(false),
            "harvest.acquireFreshCheckProxy" => await HandleHarvestAcquireFreshCheckProxyAsync(paramsEl, ct).ConfigureAwait(false),
            "harvest.getCheckSettings" => _db.GetHarvestCheckSettings(),
            "harvest.saveCheckSettings" => HandleHarvestSaveCheckSettings(paramsEl),
            "harvest.listCheckOk" => new { rows = _db.ListHarvestCheckOkRows() },
            "harvest.recordCheckOk" => HandleHarvestRecordCheckOk(paramsEl),
            "harvest.deleteCheckOk" => HandleHarvestDeleteCheckOk(paramsEl),
            "harvest.promoteCheckOk" => HandleHarvestPromoteCheckOk(paramsEl),

            _ => throw new SidecarMethodNotFoundException($"Unknown method: {method}"),
        };
    }

    private object HandleProfilesSave(JsonElement? paramsEl)
    {
        var input = DeserializeRequiredParams<ProfileSaveInput>(paramsEl, "profiles.save");
        var profile = _db.SaveProfile(input);
        return new { profile };
    }

    private object HandleProfilesDelete(JsonElement? paramsEl)
    {
        var p = RequireObject(paramsEl, "profiles.delete");
        var id = RequireInt64(p, "id");
        var deleted = _db.DeleteProfile(id);
        return new { deleted };
    }

    private object HandleShopsList(JsonElement? paramsEl)
    {
        long? profileId = null;
        if (paramsEl is { } p)
        {
            profileId = ReadOptionalInt64(p, "profileId");
        }

        return new { shops = _db.ListShops(profileId) };
    }

    private object HandleShopsUpsertFromPicker(JsonElement? paramsEl)
    {
        var p = RequireObject(paramsEl, "shops.upsertFromPicker");
        var profileId = RequireInt64(p, "profileId");
        var complete = ReadOptionalBool(p, "complete") ?? false;

        if (!p.TryGetProperty("shops", out var shopsEl) || shopsEl.ValueKind != JsonValueKind.Array)
        {
            throw new SidecarValidationException("shops must be an array.");
        }

        var shops = shopsEl.Deserialize<List<PickerShopInput>>(SidecarJson.Options)
            ?? throw new SidecarValidationException("shops must be an array.");

        var total = _db.UpsertShopsFromPicker(profileId, shops, complete);
        return new { total };
    }

    private object HandleShopsUpdateShopInfo(JsonElement? paramsEl)
    {
        var p = RequireObject(paramsEl, "shops.updateShopInfo");
        var profileId = RequireInt64(p, "profileId");
        var rowKey = ReadOptionalString(p, "rowKey");
        var shopId = RequireInt64(p, "shopId");
        var shopName = ReadOptionalString(p, "shopName");
        var updated = _db.UpdateShopInfo(profileId, rowKey, shopId, shopName);
        return new { updated };
    }

    private object HandleShopsAddManual(JsonElement? paramsEl)
    {
        var input = DeserializeRequiredParams<AddManualShopInput>(paramsEl, "shops.addManual");
        var shop = _db.AddManualShop(input);
        return new { shop };
    }

    private object HandleShopsDelete(JsonElement? paramsEl)
    {
        var p = RequireObject(paramsEl, "shops.delete");
        var profileId = RequireInt64(p, "profileId");
        var discoveredShopId = RequireInt64(p, "discoveredShopId");
        var deleted = _db.DeleteShop(profileId, discoveredShopId);
        return new { deleted };
    }

    private object HandleShopsForgetPinned(JsonElement? paramsEl)
    {
        var p = RequireObject(paramsEl, "shops.forgetPinned");
        var profileId = RequireInt64(p, "profileId");
        var deletedCount = _db.ForgetPinnedShops(profileId);
        return new { deletedCount };
    }

    private async Task<object> HandleOrdersGetPreparedByDayAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var req = DeserializeRequiredParams<OrdersGetPreparedByDayRequest>(paramsEl, "orders.getPreparedByDay");
        return await OrdersManager.GetPreparedByDayAsync(req, ct).ConfigureAwait(false);
    }

    private object HandleHubSaveConfig(JsonElement? paramsEl)
    {
        var input = DeserializeRequiredParams<HubConfigSaveInput>(paramsEl, "hub.saveConfig");
        _db.SaveHubConfig(input);
        return new { saved = true };
    }

    private async Task<object> HandleHubTestConnectionAsync(CancellationToken ct)
    {
        var config = _db.GetHubConfigRecord();
        return await _hubClient.TestConnectionAsync(config.BaseUrl, config.ApiToken, config.MachineCode, ct).ConfigureAwait(false);
    }

    private async Task<object> HandleSyncRecordAndOptionallyPushAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var p = RequireObject(paramsEl, "sync.recordAndOptionallyPush");
        var profileId = RequireInt64(p, "profileId");
        var rowKey = ReadOptionalString(p, "rowKey");
        var pushToHub = ReadOptionalBool(p, "pushToHub") ?? false;

        if (!p.TryGetProperty("snapshot", out var snapEl) || snapEl.ValueKind != JsonValueKind.Object)
        {
            throw new SidecarValidationException("snapshot must be a JSON object.");
        }

        var snapshot = snapEl.Deserialize<SyncSnapshotInput>(SidecarJson.Options)
            ?? throw new SidecarValidationException("snapshot is required.");

        var snapshotId = _db.RecordSnapshot(profileId, rowKey, snapshot);
        if (!pushToHub)
        {
            return new SyncRecordResult(snapshotId, Pushed: false);
        }

        var config = _db.GetHubConfigRecord();
        if (string.IsNullOrWhiteSpace(config.BaseUrl))
        {
            const string err = "Hub Base URL is not configured.";
            _db.UpdateSnapshotPushStatus(snapshotId, pushed: false, err);
            return new SyncRecordResult(snapshotId, Pushed: false, HubError: err);
        }

        try
        {
            var hubResult = await _hubClient.PushSellerShopSnapshotAsync(config.BaseUrl, config.ApiToken, snapshot, config.MachineCode, ct)
                .ConfigureAwait(false);
            _db.UpdateSnapshotPushStatus(snapshotId, pushed: true, null);
            return new SyncRecordResult(snapshotId, Pushed: true, HubResult: hubResult);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            const string err = "Push cancelled due to sidecar shutdown.";
            _db.UpdateSnapshotPushStatus(snapshotId, pushed: false, err);
            throw;
        }
        catch (Exception ex)
        {
            _db.UpdateSnapshotPushStatus(snapshotId, pushed: false, ex.Message);
            return new SyncRecordResult(snapshotId, Pushed: false, HubError: ex.Message);
        }
    }

    private object HandleSyncGetLatestSnapshot(JsonElement? paramsEl)
    {
        var p = RequireObject(paramsEl, "sync.getLatestSnapshot");
        var shopId = RequireInt64(p, "shopId");
        var sampleLimit = ReadOptionalInt32(p, "sampleLimit");
        if (sampleLimit is < 0)
        {
            throw new SidecarValidationException("sampleLimit must be >= 0.");
        }

        return sampleLimit.HasValue
            ? _db.GetLatestSnapshot(shopId, sampleLimit.Value)
            : _db.GetLatestSnapshot(shopId);
    }

    private async Task<object> HandlePmListHubShopsAsync(CancellationToken ct)
    {
        var config = _db.GetHubConfigRecord();
        var shops = await _hubClient.GetSellerShopsAsync(config.BaseUrl, config.ApiToken, config.MachineCode, ct)
            .ConfigureAwait(false);
        return new { shops };
    }

    private async Task<object> HandlePmListHubProductsAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var p = RequireObject(paramsEl, "pm.listHubProducts");
        var shopId = RequirePositiveInt64(p, "shopId");
        var config = _db.GetHubConfigRecord();
        var items = await _hubClient.GetSellerShopProductsAsync(
                config.BaseUrl,
                config.ApiToken,
                shopId,
                config.MachineCode,
                status: null,
                includeGone: true,
                ct)
            .ConfigureAwait(false);
        return new { items };
    }

    private async Task<object> HandlePmListOrdersShopsAsync(CancellationToken ct)
    {
        var config = _db.GetHubConfigRecord();
        var shops = await _hubClient.GetOrdersShopsAsync(config.BaseUrl, config.ApiToken, config.MachineCode, ct)
            .ConfigureAwait(false);
        return new { shops };
    }

    private async Task<object> HandlePmSetOrdersShopAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var p = RequireObject(paramsEl, "pm.setOrdersShop");
        var shopId = RequirePositiveInt64(p, "shopId");
        var ordersShopId = ReadOptionalInt64(p, "ordersShopId");
        var config = _db.GetHubConfigRecord();
        return await _hubClient.SetOrdersShopAsync(config.BaseUrl, config.ApiToken, shopId, ordersShopId, config.MachineCode, ct)
            .ConfigureAwait(false);
    }

    private async Task<object> HandlePmGetSalesAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var p = RequireObject(paramsEl, "pm.getSales");
        var shopId = RequirePositiveInt64(p, "shopId");
        var days = ReadOptionalInt32(p, "days");
        var shopName = ReadOptionalString(p, "shopName");

        if (days is { } d && !LocSpKhongBanDuoc.NgayHopLe(d))
        {
            throw new SidecarValidationException(
                $"days must be between {LocSpKhongBanDuoc.NgayToiThieu} and {LocSpKhongBanDuoc.NgayToiDa}.");
        }

        var config = _db.GetHubConfigRecord();
        var sales = await _hubClient.GetSalesAsync(config.BaseUrl, config.ApiToken, shopId, days, config.MachineCode, ct)
            .ConfigureAwait(false);

        if (sales is null)
        {
            return new SellerShopSalesEvaluationResponse(
                Linked: false,
                OrdersShopId: null,
                OrdersFrom: null,
                OrdersTo: null,
                LastPushAt: null,
                LongestGap: null,
                Match: null,
                WindowDays: null,
                OrdersShopUsername: null,
                OtherLinkedShops: [],
                Items: [],
                UnsoldItemIds: [],
                ActiveCount: 0,
                NoSkuCount: 0,
                UnknownSoldTimeCount: 0,
                NameSkuMismatchCount: 0,
                Warnings: []);
        }

        var items = sales.Items ?? [];
        if (days is { } windowDays)
        {
            var products = await _hubClient.GetSellerShopProductsAsync(
                    config.BaseUrl,
                    config.ApiToken,
                    shopId,
                    config.MachineCode,
                    status: null,
                    includeGone: true,
                    ct)
                .ConfigureAwait(false);

            var salesByItem = new Dictionary<long, SellerShopSaleItem>(items.Count);
            foreach (var s in items)
            {
                salesByItem[s.ItemId] = s;
            }

            var now = DateTimeOffset.UtcNow;
            var filtered = LocSpKhongBanDuoc.Loc(products, salesByItem, windowDays, now);
            var warnings = LocSpKhongBanDuoc.CanhBaoDuLieuCoLoai(sales, windowDays, now, shopName)
                .Select(w => new SellerShopDeleteWarning(LocSpKhongBanDuoc.ToWarningKind(w.Loai), w.Chu))
                .ToList();

            return new SellerShopSalesEvaluationResponse(
                Linked: true,
                OrdersShopId: sales.OrdersShopId,
                OrdersFrom: sales.OrdersFrom,
                OrdersTo: sales.OrdersTo,
                LastPushAt: sales.LastPushAt,
                LongestGap: sales.LongestGap,
                Match: sales.Match,
                WindowDays: sales.WindowDays,
                OrdersShopUsername: sales.OrdersShopUsername,
                OtherLinkedShops: sales.OtherLinkedShops ?? [],
                Items: items,
                UnsoldItemIds: filtered.KhongBanDuoc.Select(x => x.ItemId).ToList(),
                ActiveCount: filtered.DangHoatDong,
                NoSkuCount: filtered.KhongCoSku,
                UnknownSoldTimeCount: filtered.CoDonKhongRoGio,
                NameSkuMismatchCount: filtered.TenKhongChuaDungSku,
                Warnings: warnings);
        }

        return new SellerShopSalesEvaluationResponse(
            Linked: true,
            OrdersShopId: sales.OrdersShopId,
            OrdersFrom: sales.OrdersFrom,
            OrdersTo: sales.OrdersTo,
            LastPushAt: sales.LastPushAt,
            LongestGap: sales.LongestGap,
            Match: sales.Match,
            WindowDays: sales.WindowDays,
            OrdersShopUsername: sales.OrdersShopUsername,
            OtherLinkedShops: sales.OtherLinkedShops ?? [],
            Items: items,
            UnsoldItemIds: [],
            ActiveCount: items.Count,
            NoSkuCount: items.Count(i => i.NoSku),
            UnknownSoldTimeCount: items.Count(LocSpKhongBanDuoc.CoDonKhongRoGio),
            NameSkuMismatchCount: items.Count(i => i.NameSkuMismatch),
            Warnings: []);
    }

    private async Task<object> HandlePmCreateDeleteRequestAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var p = RequireObject(paramsEl, "pm.createDeleteRequest");
        var shopId = RequirePositiveInt64(p, "shopId");
        var itemIds = RequireInt64Array(p, "itemIds");
        var days = ReadOptionalInt32(p, "days") ?? 0;
        var mode = ReadOptionalString(p, "mode") ?? SellerShopDeleteModes.Unsold;
        var confirmedCount = ReadOptionalInt32(p, "confirmedCount");
        var mergeWithPending = ReadOptionalBool(p, "mergeWithPending") ?? false;
        var autoDelete = ReadOptionalBool(p, "autoDelete") ?? false;

        var payload = new SellerShopDeleteCreateRequest(
            ItemIds: itemIds,
            Days: days,
            Mode: mode,
            ConfirmedCount: confirmedCount,
            MergeWithPending: mergeWithPending,
            AutoDelete: autoDelete ? true : null);

        var config = _db.GetHubConfigRecord();
        return await _hubClient.CreateDeleteRequestAsync(config.BaseUrl, config.ApiToken, shopId, payload, config.MachineCode, ct)
            .ConfigureAwait(false);
    }

    private async Task<object> HandlePmGetDeleteCurrentAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var p = RequireObject(paramsEl, "pm.getDeleteCurrent");
        var shopId = RequirePositiveInt64(p, "shopId");
        var config = _db.GetHubConfigRecord();
        var request = await _hubClient.GetDeleteCurrentAsync(config.BaseUrl, config.ApiToken, shopId, config.MachineCode, ct)
            .ConfigureAwait(false);
        return new { found = request is not null, request };
    }

    private async Task<object> HandlePmGetDeletePendingAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var p = RequireObject(paramsEl, "pm.getDeletePending");
        var shopId = RequirePositiveInt64(p, "shopId");
        var config = _db.GetHubConfigRecord();
        var fetched = await _hubClient.GetDeletePendingAsync(config.BaseUrl, config.ApiToken, shopId, config.MachineCode, ct)
            .ConfigureAwait(false);

        if (fetched.Found && fetched.Pending is { } pending)
        {
            return new DeletePendingRpcResponse(
                Found: true,
                RequestId: pending.RequestId,
                ShopId: pending.ShopId,
                CreatedAt: pending.CreatedAt,
                Days: pending.Days,
                Items: pending.Items,
                Excluded: pending.Excluded,
                Mode: pending.Mode,
                ConfirmedCount: pending.ConfirmedCount,
                AutoDelete: pending.AutoDelete);
        }

        return new DeletePendingRpcResponse(
            Found: false,
            ErrorCode: fetched.ErrorCode,
            ErrorMessage: fetched.ErrorMessage,
            Warnings: fetched.Warnings);
    }

    private async Task<object> HandlePmGetDeleteUnconfirmedAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var p = RequireObject(paramsEl, "pm.getDeleteUnconfirmed");
        var shopId = RequirePositiveInt64(p, "shopId");
        var config = _db.GetHubConfigRecord();
        var unconfirmed = await _hubClient.GetDeleteUnconfirmedAsync(config.BaseUrl, config.ApiToken, shopId, config.MachineCode, ct)
            .ConfigureAwait(false);

        if (unconfirmed is null)
        {
            return new DeleteUnconfirmedRpcResponse(Found: false);
        }

        return new DeleteUnconfirmedRpcResponse(
            Found: true,
            RequestId: unconfirmed.RequestId,
            ShopId: unconfirmed.ShopId,
            CreatedAt: unconfirmed.CreatedAt,
            AttemptedItemIds: unconfirmed.AttemptedItemIds);
    }

    private async Task<object> HandlePmClaimDeleteRequestAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var p = RequireObject(paramsEl, "pm.claimDeleteRequest");
        var shopId = RequirePositiveInt64(p, "shopId");
        var requestId = RequirePositiveInt64(p, "requestId");
        var executor = ReadOptionalString(p, "executor")?.Trim();
        if (string.IsNullOrEmpty(executor))
        {
            throw new SidecarValidationException("executor must be a non-empty string.");
        }

        var leaseMinutes = ReadOptionalInt32(p, "leaseMinutes");
        var config = _db.GetHubConfigRecord();
        return await _hubClient.ClaimDeleteRequestAsync(
                config.BaseUrl,
                config.ApiToken,
                shopId,
                requestId,
                executor,
                leaseMinutes,
                config.MachineCode,
                ct)
            .ConfigureAwait(false);
    }

    private async Task<object> HandlePmReportDeleteResultAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var p = RequireObject(paramsEl, "pm.reportDeleteResult");
        var shopId = RequirePositiveInt64(p, "shopId");
        var requestId = RequirePositiveInt64(p, "requestId");
        var deletedItemIds = ReadOptionalInt64Array(p, "deletedItemIds") ?? [];
        var notDeletedItemIds = ReadOptionalInt64Array(p, "notDeletedItemIds") ?? [];
        var stopped = ReadOptionalBool(p, "stopped") ?? false;
        var message = ReadOptionalString(p, "message");
        var attemptedItemIds = ReadOptionalInt64Array(p, "attemptedItemIds");
        var verified = ReadOptionalBool(p, "verified") ?? false;
        var executor = ReadOptionalString(p, "executor");

        var payload = new SellerShopDeleteResultRequest(
            DeletedItemIds: deletedItemIds,
            NotDeletedItemIds: notDeletedItemIds,
            Stopped: stopped,
            Message: message,
            AttemptedItemIds: attemptedItemIds,
            Verified: verified,
            Executor: executor);

        var config = _db.GetHubConfigRecord();
        return await _hubClient.ReportDeleteResultAsync(
                config.BaseUrl,
                config.ApiToken,
                shopId,
                requestId,
                payload,
                config.MachineCode,
                ct)
            .ConfigureAwait(false);
    }

    private async Task<object> HandlePmCancelDeleteRequestAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var p = RequireObject(paramsEl, "pm.cancelDeleteRequest");
        var shopId = RequirePositiveInt64(p, "shopId");
        var requestId = RequirePositiveInt64(p, "requestId");
        var config = _db.GetHubConfigRecord();
        return await _hubClient.CancelDeleteRequestAsync(config.BaseUrl, config.ApiToken, shopId, requestId, config.MachineCode, ct)
            .ConfigureAwait(false);
    }

    private async Task<object> HandlePmListPendingDeleteRequestsAsync(CancellationToken ct)
    {
        var config = _db.GetHubConfigRecord();
        var requests = await _hubClient.GetPendingDeleteRequestsAsync(config.BaseUrl, config.ApiToken, config.MachineCode, ct)
            .ConfigureAwait(false);
        return new { requests };
    }

    private static object HandlePmExportGridXlsx(JsonElement? paramsEl)
    {
        var p = RequireObject(paramsEl, "pm.exportGridXlsx");
        var outputPath = ReadOptionalString(p, "outputPath")?.Trim();
        if (string.IsNullOrEmpty(outputPath))
        {
            throw new SidecarValidationException("outputPath must be a non-empty string.");
        }

        var filterLabel = ReadOptionalString(p, "filterLabel");
        var sheetName = string.IsNullOrWhiteSpace(filterLabel) ? "SP Shopee" : filterLabel;

        if (!p.TryGetProperty("columns", out var colsEl) || colsEl.ValueKind != JsonValueKind.Object)
        {
            throw new SidecarValidationException("columns must be a JSON object.");
        }

        var columns = colsEl.Deserialize<ExportGridColumnsDto>(SidecarJson.Options)
            ?? throw new SidecarValidationException("columns must be a JSON object.");

        if (!p.TryGetProperty("rows", out var rowsEl) || rowsEl.ValueKind != JsonValueKind.Array)
        {
            throw new SidecarValidationException("rows must be an array.");
        }

        var rows = rowsEl.Deserialize<List<ExportGridRowDto>>(SidecarJson.Options)
            ?? throw new SidecarValidationException("rows must be an array.");

        var filePath = LuoiShopeeXlsx.Ghi(outputPath, rows, columns, sheetName);
        return new
        {
            ok = true,
            filePath,
            rowCount = rows.Count,
            message = $"Exported {rows.Count} rows to {Path.GetFileName(filePath)}.",
        };
    }

    private object HandlePmGetExportConfig()
    {
        var legacyPath = string.IsNullOrWhiteSpace(_legacyConfigPath)
            ? SidecarDb.GetLegacySellerAccountsPath()
            : _legacyConfigPath;
        return new PmExportConfigBundleDto(
            Settings: _db.GetPmExportSettings(),
            Shops: _db.ListPmExportShops(),
            LegacyConfigAvailable: File.Exists(legacyPath),
            LegacyConfigPath: legacyPath);
    }

    private object HandlePmSaveExportSettings(JsonElement? paramsEl)
    {
        var p = RequireObject(paramsEl, "pm.saveExportSettings");
        var input = p.Deserialize<PmExportSettingsDto>(SidecarJson.Options)
            ?? throw new SidecarValidationException("Invalid params for pm.saveExportSettings.");
        var hasCategory = false;
        var hasLocalVideoDirectory = false;
        var hasVideoSourcePath = false;
        var hasVideoSourceSheet = false;
        foreach (var prop in p.EnumerateObject())
        {
            if (string.Equals(prop.Name, "autoUploadCategory", StringComparison.OrdinalIgnoreCase))
            {
                hasCategory = prop.Value.ValueKind == JsonValueKind.String
                    && !string.IsNullOrWhiteSpace(prop.Value.GetString());
            }
            else if (string.Equals(prop.Name, "localVideoDirectory", StringComparison.OrdinalIgnoreCase))
            {
                hasLocalVideoDirectory = prop.Value.ValueKind == JsonValueKind.String;
            }
            else if (string.Equals(prop.Name, "videoSourcePath", StringComparison.OrdinalIgnoreCase))
            {
                hasVideoSourcePath = prop.Value.ValueKind == JsonValueKind.String;
            }
            else if (string.Equals(prop.Name, "videoSourceSheet", StringComparison.OrdinalIgnoreCase))
            {
                hasVideoSourceSheet = prop.Value.ValueKind == JsonValueKind.String;
            }
        }

        if (!hasCategory)
        {
            input = input with { AutoUploadCategory = string.Empty };
        }

        var settings = _db.SavePmExportSettings(
            input,
            preserveLocalVideoDirectory: !hasLocalVideoDirectory,
            preserveVideoSourcePath: !hasVideoSourcePath,
            preserveVideoSourceSheet: !hasVideoSourceSheet);
        return new { saved = true, settings };
    }

    private object HandlePmSaveShopExportConfig(JsonElement? paramsEl)
    {
        var input = DeserializeRequiredParams<PmSaveShopExportConfigInput>(paramsEl, "pm.saveShopExportConfig");
        var shop = _db.SavePmShopExportConfig(input);
        return new { saved = true, shop };
    }

    private object HandlePmResetExcelExported()
    {
        _db.ResetAllExcelExported();
        return new { reset = true };
    }

    private object HandlePmImportLegacyConfig()
    {
        return _db.ImportLegacyProductManConfig(_legacyConfigPath);
    }

    private async Task<object> HandlePmListWorkbookSheetsAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var p = RequireObject(paramsEl, "pm.listWorkbookSheets");
        var workbookPath = ReadOptionalString(p, "workbookPath")?.Trim()
            ?? throw new SidecarValidationException("workbookPath must be a non-empty string.");
        var sheets = await ExportManager.ListWorkbookSheetsAsync(workbookPath, ct).ConfigureAwait(false);
        return new { sheets };
    }

    private async Task<object> HandlePmDescribeTemplatesAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var p = RequireObject(paramsEl, "pm.describeTemplates");
        if (!p.TryGetProperty("paths", out var pathsEl) || pathsEl.ValueKind != JsonValueKind.Array)
        {
            throw new SidecarValidationException("paths must be an array of strings.");
        }

        var paths = pathsEl.Deserialize<List<string>>(SidecarJson.Options)
            ?? throw new SidecarValidationException("paths must be an array of strings.");
        var templates = await ExportManager.DescribeTemplatesAsync(paths, ct).ConfigureAwait(false);
        return new { templates };
    }

    private async Task<object> HandlePmPreviewExistingOnShopeeAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var input = DeserializeRequiredParams<PmStartExportInput>(paramsEl, "pm.previewExistingOnShopee");
        return await ExportManager.PreviewExistingOnShopeeAsync(input, ct).ConfigureAwait(false);
    }

    private object HandlePmStartExport(JsonElement? paramsEl)
    {
        var input = DeserializeRequiredParams<PmStartExportInput>(paramsEl, "pm.startExport");
        var (started, jobId) = ExportManager.StartExport(input);
        return new { started, jobId };
    }

    private async Task<object> HandlePmRetryFailedImagesAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var p = RequireObject(paramsEl, "pm.retryFailedImages");
        var discoveredShopId = RequirePositiveInt64(p, "discoveredShopId");
        var (count, message) = await ExportManager.RetryFailedImagesAsync(discoveredShopId, ct).ConfigureAwait(false);
        return new { count, message };
    }

    private async Task<object> HandlePmListBatchesAsync(CancellationToken ct)
    {
        var batches = await ExportManager.ListBatchesAsync(ct).ConfigureAwait(false);
        return new { batches };
    }

    private async Task<object> HandlePmClearBatchAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var p = RequireObject(paramsEl, "pm.clearBatch");
        var batchId = ReadOptionalString(p, "batchId")?.Trim()
            ?? throw new SidecarValidationException("batchId must be a non-empty string.");
        return await ExportManager.ClearBatchAsync(batchId, ct).ConfigureAwait(false);
    }

    private async Task<object> HandlePmClearAllBatchesAsync(CancellationToken ct)
    {
        var (totalBatches, okBatches, errorBatches, deleted, failed, message) =
            await ExportManager.ClearAllBatchesAsync(ct).ConfigureAwait(false);
        return new { totalBatches, okBatches, errorBatches, deleted, failed, message };
    }

    private async Task<object> HandlePmPreviewUnblockBatchAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var p = RequireObject(paramsEl, "pm.previewUnblockBatch");
        var batchId = ReadOptionalString(p, "batchId")?.Trim()
            ?? throw new SidecarValidationException("batchId must be a non-empty string.");
        return await ExportManager.PreviewUnblockBatchAsync(batchId, ct).ConfigureAwait(false);
    }

    private async Task<object> HandlePmUnblockBatchAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var p = RequireObject(paramsEl, "pm.unblockBatch");
        var batchId = ReadOptionalString(p, "batchId")?.Trim()
            ?? throw new SidecarValidationException("batchId must be a non-empty string.");
        var (deletedSkus, message) = await ExportManager.UnblockBatchAsync(batchId, ct).ConfigureAwait(false);
        return new { deletedSkus, message };
    }

    private async Task<object> HandlePmDeleteAllSourceImagesAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var p = RequireObject(paramsEl, "pm.deleteAllSourceImages");
        var confirmWord = ReadOptionalString(p, "confirmWord") ?? string.Empty;
        var (deleted, remaining, freedBytes, markedBatches, message) =
            await ExportManager.DeleteAllSourceImagesAsync(confirmWord, ct).ConfigureAwait(false);
        return new { deleted, remaining, freedBytes, markedBatches, message };
    }

    private async Task<object> HandlePmPrepareAutoUploadAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var input = DeserializeRequiredParams<PmAutoUploadPrepareInput>(paramsEl, "pm.prepareAutoUpload");
        return await ExportManager.PrepareAutoUploadAsync(input, ct).ConfigureAwait(false);
    }

    private async Task<object> HandlePmExportAutoUploadShopAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var input = DeserializeRequiredParams<PmAutoUploadExportShopInput>(paramsEl, "pm.exportAutoUploadShop");
        return await ExportManager.ExportAutoUploadShopAsync(input, ct).ConfigureAwait(false);
    }

    private object HandlePmCancelAutoUploadSession(JsonElement? paramsEl)
    {
        string? sessionId = null;
        if (paramsEl is { } p)
        {
            sessionId = ReadOptionalString(p, "sessionId");
        }

        ExportManager.CancelAutoUploadSession(sessionId);
        return new { cancelled = true };
    }

    private object HandlePmMarkShopExcelExported(JsonElement? paramsEl)
    {
        var p = RequireObject(paramsEl, "pm.markShopExcelExported");
        var discoveredShopId = RequirePositiveInt64(p, "discoveredShopId");
        var exported = ReadOptionalBool(p, "exported")
            ?? throw new SidecarValidationException("exported must be a boolean.");
        _db.SetShopExcelExported(discoveredShopId, exported);
        return new { saved = true };
    }

    private async Task<object> HandlePmVideoInspectSourceAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var p = RequireObject(paramsEl, "pm.videoInspectSource");
        var sourcePath = ReadOptionalString(p, "sourcePath") ?? string.Empty;
        var sheetName = ReadOptionalString(p, "sheetName");
        return await VideoManager.InspectSourceAsync(sourcePath, sheetName, ct).ConfigureAwait(false);
    }

    private async Task<object> HandlePmVideoPlanAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var p = RequireObject(paramsEl, "pm.videoPlan");
        var shopId = RequirePositiveInt64(p, "shopId");
        if (!p.TryGetProperty("items", out var itemsEl) || itemsEl.ValueKind != JsonValueKind.Array)
        {
            throw new SidecarValidationException("items must be an array.");
        }

        var items = new List<VideoPlanInput>(itemsEl.GetArrayLength());
        foreach (var el in itemsEl.EnumerateArray())
        {
            if (el.ValueKind != JsonValueKind.Object)
            {
                throw new SidecarValidationException("Each item in items must be a JSON object.");
            }

            JsonNode? productId = null;
            if (el.TryGetProperty("productId", out var pidEl) && pidEl.ValueKind != JsonValueKind.Null)
            {
                productId = JsonNode.Parse(pidEl.GetRawText());
            }

            var sku = ReadOptionalString(el, "sku");
            var kind = ReadOptionalString(el, "kind");
            items.Add(new VideoPlanInput(productId, sku, kind));
        }

        string? sourcePath = null;
        if (p.TryGetProperty("sourcePath", out var spEl) && spEl.ValueKind != JsonValueKind.Null)
        {
            if (spEl.ValueKind != JsonValueKind.String)
            {
                throw new SidecarValidationException("sourcePath must be a string or null.");
            }

            sourcePath = spEl.GetString() ?? string.Empty;
        }

        var sourceSheet = ReadOptionalString(p, "sourceSheet");
        return await VideoManager.PlanAsync(shopId, items, sourcePath, sourceSheet, ct).ConfigureAwait(false);
    }

    private async Task<object> HandlePmVideoPrepareFileAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var p = RequireObject(paramsEl, "pm.videoPrepareFile");
        var shopId = RequirePositiveInt64(p, "shopId");
        var itemId = RequirePositiveInt64(p, "itemId");
        var productId = ReadOptionalFlexibleInt64(p, "productId");
        return await VideoManager.PrepareFileAsync(shopId, itemId, productId, ct).ConfigureAwait(false);
    }

    private object HandlePmVideoKnownGet(JsonElement? paramsEl)
    {
        var p = RequireObject(paramsEl, "pm.videoKnownGet");
        var shopId = RequirePositiveInt64(p, "shopId");
        var ids = VideoManager.GetKnown(shopId);
        return new { ids };
    }

    private object HandlePmVideoKnownAdd(JsonElement? paramsEl)
    {
        var p = RequireObject(paramsEl, "pm.videoKnownAdd");
        var shopId = RequirePositiveInt64(p, "shopId");
        var ids = RequireInt64Array(p, "ids");
        var count = VideoManager.AddKnown(shopId, ids);
        return new { count };
    }

    private object HandlePmVideoRoundGet(JsonElement? paramsEl)
    {
        var p = RequireObject(paramsEl, "pm.videoRoundGet");
        var profileId = RequirePositiveInt64(p, "profileId");
        var entries = VideoManager.GetRound(profileId);
        return new { entries };
    }

    private object HandlePmVideoRoundMark(JsonElement? paramsEl)
    {
        var p = RequireObject(paramsEl, "pm.videoRoundMark");
        var profileId = RequirePositiveInt64(p, "profileId");
        var rowKey = ReadOptionalString(p, "rowKey")?.Trim()
            ?? throw new SidecarValidationException("rowKey must be a non-empty string.");
        var shopId = ReadOptionalInt64(p, "shopId");
        var shopName = ReadOptionalString(p, "shopName");
        var status = ReadOptionalString(p, "status")?.Trim()
            ?? throw new SidecarValidationException("status must be a non-empty string.");
        var summary = ReadOptionalString(p, "summary") ?? string.Empty;
        VideoManager.MarkRoundShop(profileId, rowKey, shopId, shopName, status, summary);
        return new { ok = true };
    }

    private object HandlePmVideoRoundReset(JsonElement? paramsEl)
    {
        var p = RequireObject(paramsEl, "pm.videoRoundReset");
        var profileId = RequirePositiveInt64(p, "profileId");
        var cleared = VideoManager.ResetRound(profileId);
        return new { cleared };
    }

    private object HandleOrdersPrepareFinals(JsonElement? paramsEl)
    {
        var input = DeserializeRequiredParams<OrdersPrepareFinalsRequest>(paramsEl, "orders.prepareFinals");
        return OrdersManager.PrepareFinals(input);
    }

    private async Task<object> HandleOrdersPersistSyncAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var input = DeserializeRequiredParams<OrdersPersistSyncRequest>(paramsEl, "orders.persistSync");
        return await OrdersManager.PersistSyncAsync(input, ct).ConfigureAwait(false);
    }

    private object HandleOrdersGetReturnCheckState(JsonElement? paramsEl)
    {
        var input = paramsEl is { } p
            ? (p.Deserialize<OrdersGetReturnCheckStateRequest>(SidecarJson.Options) ?? new OrdersGetReturnCheckStateRequest())
            : new OrdersGetReturnCheckStateRequest();
        return OrdersManager.GetReturnCheckState(input);
    }

    private object HandleOrdersListShopStates(JsonElement? paramsEl)
    {
        var input = paramsEl is { } p
            ? (p.Deserialize<OrdersListShopStatesRequest>(SidecarJson.Options) ?? new OrdersListShopStatesRequest())
            : new OrdersListShopStatesRequest();
        return OrdersManager.ListShopStates(input);
    }

    private object HandleOrdersEvalReturnPage(JsonElement? paramsEl)
    {
        var input = DeserializeRequiredParams<OrdersEvalReturnPageRequest>(paramsEl, "orders.evalReturnPage");
        return OrdersManager.EvalReturnPage(input);
    }

    private async Task<object> HandleOrdersCommitReturnCheckAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var input = DeserializeRequiredParams<OrdersCommitReturnCheckRequest>(paramsEl, "orders.commitReturnCheck");
        return await OrdersManager.CommitReturnCheckAndNotifyStandaloneAsync(input, ct).ConfigureAwait(false);
    }

    private object HandleOrdersQuery(JsonElement? paramsEl)
    {
        var input = paramsEl is { } p
            ? (p.Deserialize<OrdersQueryRequest>(SidecarJson.Options) ?? new OrdersQueryRequest())
            : new OrdersQueryRequest();
        return OrdersManager.QueryOrders(input);
    }

    private object HandleOrdersGetStats(JsonElement? paramsEl)
    {
        var input = paramsEl is { } p
            ? (p.Deserialize<OrdersGetStatsRequest>(SidecarJson.Options) ?? new OrdersGetStatsRequest())
            : new OrdersGetStatsRequest();
        return OrdersManager.GetStats(input);
    }

    private object HandleOrdersListReturnCodes(JsonElement? paramsEl)
    {
        var input = paramsEl is { } p
            ? (p.Deserialize<OrdersListReturnCodesRequest>(SidecarJson.Options) ?? new OrdersListReturnCodesRequest())
            : new OrdersListReturnCodesRequest();
        return OrdersManager.ListReturnCodes(input);
    }

    private async Task<object> HandleOrdersPushPendingToHubAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var input = paramsEl is { } p
            ? (p.Deserialize<OrdersPushPendingToHubRequest>(SidecarJson.Options) ?? new OrdersPushPendingToHubRequest())
            : new OrdersPushPendingToHubRequest();
        return await OrdersManager.PushPendingToHubAsync(input, ct).ConfigureAwait(false);
    }

    private object HandleOrdersExportCsv(JsonElement? paramsEl)
    {
        var input = DeserializeRequiredParams<OrdersExportCsvRequest>(paramsEl, "orders.exportCsv");
        return OrdersManager.ExportCsv(input);
    }

    private async Task<object> HandleOrdersReportShopVisitAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var input = DeserializeRequiredParams<OrdersReportShopVisitRequest>(paramsEl, "orders.reportShopVisit");
        return await OrdersManager.ReportShopVisitAsync(input, ct).ConfigureAwait(false);
    }

    private object HandleOrdersGetProfileSettings(JsonElement? paramsEl)
    {
        var input = DeserializeRequiredParams<OrdersGetProfileSettingsRequest>(paramsEl, "orders.getProfileSettings");
        return OrdersManager.GetProfileSettings(input);
    }

    private object HandleOrdersSaveProfileSettings(JsonElement? paramsEl)
    {
        var p = RequireObject(paramsEl, "orders.saveProfileSettings");
        var profileId = RequirePositiveInt64(p, "profileId");

        var hasPickupProvince = false;
        string? pickupProvince = null;
        if (p.TryGetProperty("pickupProvince", out var provEl))
        {
            hasPickupProvince = true;
            if (provEl.ValueKind == JsonValueKind.Null)
            {
                pickupProvince = null;
            }
            else if (provEl.ValueKind == JsonValueKind.String)
            {
                pickupProvince = provEl.GetString();
            }
            else
            {
                throw new SidecarValidationException("pickupProvince must be a string or null.");
            }
        }

        var hasInvoiceDir = false;
        string? invoiceDir = null;
        if (p.TryGetProperty("invoiceDir", out var dirEl) && dirEl.ValueKind != JsonValueKind.Null)
        {
            if (dirEl.ValueKind != JsonValueKind.String)
            {
                throw new SidecarValidationException("invoiceDir must be a string or null.");
            }

            hasInvoiceDir = true;
            invoiceDir = dirEl.GetString();
        }

        var autoPrepare = ReadOptionalBool(p, "autoPrepare");
        var autoRedownload = ReadOptionalBool(p, "autoRedownloadMissingSlips");

        var input = new OrdersSaveProfileSettingsRequest(
            ProfileId: profileId,
            PickupProvince: pickupProvince,
            InvoiceDir: invoiceDir,
            AutoPrepare: autoPrepare,
            AutoRedownloadMissingSlips: autoRedownload,
            HasPickupProvince: hasPickupProvince,
            HasInvoiceDir: hasInvoiceDir);
        return OrdersManager.SaveProfileSettings(input);
    }

    private object HandleOrdersDecideAddressStep(JsonElement? paramsEl)
    {
        var input = DeserializeRequiredParams<OrdersDecideAddressStepRequest>(paramsEl, "orders.decideAddressStep");
        return OrdersManager.DecideAddressStep(input);
    }

    private async Task<object> HandleOrdersRecordPickupAlertAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var input = DeserializeRequiredParams<OrdersRecordPickupAlertRequest>(paramsEl, "orders.recordPickupAlert");
        return await OrdersManager.RecordPickupAlertAsync(input, ct).ConfigureAwait(false);
    }

    private async Task<object> HandleOrdersDismissPickupAlertAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var input = DeserializeRequiredParams<OrdersDismissPickupAlertRequest>(paramsEl, "orders.dismissPickupAlert");
        return await OrdersManager.DismissPickupAlertAsync(input, ct).ConfigureAwait(false);
    }

    private object HandleOrdersListPickupAlerts(JsonElement? paramsEl)
    {
        var input = paramsEl is { } p
            ? (p.Deserialize<OrdersListPickupAlertsRequest>(SidecarJson.Options) ?? new OrdersListPickupAlertsRequest())
            : new OrdersListPickupAlertsRequest();
        return OrdersManager.ListPickupAlerts(input);
    }

    private async Task<object> HandleOrdersRecordPreparedOrderAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var input = DeserializeRequiredParams<OrdersRecordPreparedOrderRequest>(paramsEl, "orders.recordPreparedOrder");
        return await OrdersManager.RecordPreparedOrderAsync(input, ct).ConfigureAwait(false);
    }

    private object HandleOrdersListMissingSlips(JsonElement? paramsEl)
    {
        var input = DeserializeRequiredParams<OrdersListMissingSlipsRequest>(paramsEl, "orders.listMissingSlips");
        return OrdersManager.ListMissingSlips(input);
    }

    private async Task<object> HandleOrdersSaveSlipPdfAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var input = DeserializeRequiredParams<OrdersSaveSlipPdfRequest>(paramsEl, "orders.saveSlipPdf");
        return await OrdersManager.SaveSlipPdfAsync(input, ct).ConfigureAwait(false);
    }

    private object HandleOrdersGetSlipInfo(JsonElement? paramsEl)
    {
        var input = DeserializeRequiredParams<OrdersGetSlipInfoRequest>(paramsEl, "orders.getSlipInfo");
        return OrdersManager.GetSlipInfo(input);
    }

    private async Task<object> HandleOrdersSaveGsheetConfigAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var p = RequireObject(paramsEl, "orders.saveGsheetConfig");

        var hasWebAppUrl = false;
        string? webAppUrl = null;
        if (p.TryGetProperty("webAppUrl", out var urlEl))
        {
            hasWebAppUrl = true;
            if (urlEl.ValueKind == JsonValueKind.Null)
            {
                webAppUrl = string.Empty;
            }
            else if (urlEl.ValueKind == JsonValueKind.String)
            {
                webAppUrl = urlEl.GetString();
            }
            else
            {
                throw new SidecarValidationException("webAppUrl must be a string or null.");
            }
        }

        var hasTabName = false;
        string? tabName = null;
        if (p.TryGetProperty("tabName", out var tabEl))
        {
            hasTabName = true;
            if (tabEl.ValueKind == JsonValueKind.Null)
            {
                tabName = string.Empty;
            }
            else if (tabEl.ValueKind == JsonValueKind.String)
            {
                tabName = tabEl.GetString();
            }
            else
            {
                throw new SidecarValidationException("tabName must be a string or null.");
            }
        }

        var hasSheet2 = false;
        string? sheet2 = null;
        if (p.TryGetProperty("sheet2", out var s2El))
        {
            hasSheet2 = true;
            if (s2El.ValueKind == JsonValueKind.Null)
            {
                sheet2 = string.Empty;
            }
            else if (s2El.ValueKind == JsonValueKind.String)
            {
                sheet2 = s2El.GetString();
            }
            else
            {
                throw new SidecarValidationException("sheet2 must be a string or null.");
            }
        }

        var pushToHub = ReadOptionalBool(p, "pushToHub");
        var input = new OrdersSaveGsheetConfigRequest(
            WebAppUrl: webAppUrl,
            TabName: tabName,
            Sheet2: sheet2,
            PushToHub: pushToHub,
            HasWebAppUrl: hasWebAppUrl,
            HasTabName: hasTabName,
            HasSheet2: hasSheet2);
        return await OrdersManager.SaveGsheetConfigAsync(input, ct).ConfigureAwait(false);
    }

    private object HandleOrdersSaveNotifyConfig(JsonElement? paramsEl)
    {
        var p = RequireObject(paramsEl, "orders.saveNotifyConfig");

        var hasLoiApp = false;
        string? loiApp = null;
        if (p.TryGetProperty("webhookLoiApp", out var loiEl))
        {
            hasLoiApp = true;
            if (loiEl.ValueKind == JsonValueKind.Null)
            {
                loiApp = string.Empty;
            }
            else if (loiEl.ValueKind == JsonValueKind.String)
            {
                loiApp = loiEl.GetString();
            }
            else
            {
                throw new SidecarValidationException("webhookLoiApp must be a string or null.");
            }
        }

        var hasDonMoi = false;
        string? donMoi = null;
        if (p.TryGetProperty("webhookDonMoi", out var dmEl))
        {
            hasDonMoi = true;
            if (dmEl.ValueKind == JsonValueKind.Null)
            {
                donMoi = string.Empty;
            }
            else if (dmEl.ValueKind == JsonValueKind.String)
            {
                donMoi = dmEl.GetString();
            }
            else
            {
                throw new SidecarValidationException("webhookDonMoi must be a string or null.");
            }
        }

        var hasDonTra = false;
        string? donTra = null;
        if (p.TryGetProperty("webhookDonTra", out var dtEl))
        {
            hasDonTra = true;
            if (dtEl.ValueKind == JsonValueKind.Null)
            {
                donTra = string.Empty;
            }
            else if (dtEl.ValueKind == JsonValueKind.String)
            {
                donTra = dtEl.GetString();
            }
            else
            {
                throw new SidecarValidationException("webhookDonTra must be a string or null.");
            }
        }

        var input = new OrdersSaveNotifyConfigRequest(
            WebhookLoiApp: loiApp,
            WebhookDonMoi: donMoi,
            WebhookDonTra: donTra,
            HasWebhookLoiApp: hasLoiApp,
            HasWebhookDonMoi: hasDonMoi,
            HasWebhookDonTra: hasDonTra);
        return OrdersManager.SaveNotifyConfig(input);
    }

    private async Task<object> HandleOrdersTestNotifyWebhookAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var input = DeserializeRequiredParams<OrdersTestNotifyWebhookRequest>(paramsEl, "orders.testNotifyWebhook");
        return await OrdersManager.TestNotifyWebhookAsync(input, ct).ConfigureAwait(false);
    }

    private async Task<object> HandleOrdersPushToGsheetAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var input = paramsEl is { } p
            ? (p.Deserialize<OrdersPushToGsheetRequest>(SidecarJson.Options) ?? new OrdersPushToGsheetRequest())
            : new OrdersPushToGsheetRequest();
        return await OrdersManager.PushToGsheetAsync(input, ct).ConfigureAwait(false);
    }

    private object HandleOrdersResetGsheetFlags(JsonElement? paramsEl)
    {
        var input = paramsEl is { } p
            ? (p.Deserialize<OrdersResetGsheetFlagsRequest>(SidecarJson.Options) ?? new OrdersResetGsheetFlagsRequest())
            : new OrdersResetGsheetFlagsRequest();
        return OrdersManager.ResetGsheetFlags(input);
    }

    private async Task<object> HandleOrdersSyncPickupAlertsAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var input = DeserializeRequiredParams<OrdersSyncPickupAlertsRequest>(paramsEl, "orders.syncPickupAlerts");
        return await OrdersManager.SyncPickupAlertsAsync(input, ct).ConfigureAwait(false);
    }

    private async Task<object> HandleOrdersGetDashboardStatsAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var input = paramsEl is { } p
            ? p.Deserialize<OrdersDashboardStatsRequest>(SidecarJson.Options)
            : null;
        return await OrdersManager.GetDashboardStatsAsync(input, ct).ConfigureAwait(false);
    }

    private object HandleOrdersSaveAutoLoopSettings(JsonElement? paramsEl)
    {
        var input = DeserializeRequiredParams<OrdersAutoLoopSettingsDto>(paramsEl, "orders.saveAutoLoopSettings");
        return OrdersManager.SaveAutoLoopSettings(input);
    }

    private async Task<object> HandleOrdersSyncAccountsDirectoryAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var input = paramsEl is { } p
            ? p.Deserialize<OrdersSyncDirectoryRequest>(SidecarJson.Options)
            : null;
        return await OrdersManager.SyncAccountsDirectoryAsync(input, ct).ConfigureAwait(false);
    }

    private async Task<object> HandleOrdersAckHubCommandAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var input = DeserializeRequiredParams<OrdersCommandAckRequest>(paramsEl, "orders.ackHubCommand");
        return await OrdersManager.AckHubCommandAsync(input, ct).ConfigureAwait(false);
    }

    private object HandleMktSaveSettings(JsonElement? paramsEl)
    {
        var input = DeserializeRequiredParams<MktGlobalSettingsDto>(paramsEl, "mkt.saveSettings");
        return MarketingManager.SaveSettings(input);
    }

    private object HandleMktGetConfig(JsonElement? paramsEl)
    {
        var p = RequireObject(paramsEl, "mkt.getConfig");
        var profileId = RequirePositiveInt64(p, "profileId");
        return new { config = MarketingManager.GetConfig(profileId) };
    }

    private object HandleMktSaveConfig(JsonElement? paramsEl)
    {
        var input = DeserializeRequiredParams<MktSaveConfigRequest>(paramsEl, "mkt.saveConfig");
        return MarketingManager.SaveConfig(input);
    }

    private object HandleMktBuildProgramPlan(JsonElement? paramsEl)
    {
        var input = DeserializeRequiredParams<MktBuildProgramPlanRequest>(paramsEl, "mkt.buildProgramPlan");
        return MarketingManager.BuildProgramPlan(input);
    }

    private object HandleMktRecordShopResult(JsonElement? paramsEl)
    {
        var input = DeserializeRequiredParams<MktRecordShopResultRequest>(paramsEl, "mkt.recordShopResult");
        return MarketingManager.RecordShopResult(input);
    }

    private object HandleMktUpdateFlashSkuProgress(JsonElement? paramsEl)
    {
        var input = DeserializeRequiredParams<MktUpdateFlashSkuProgressRequest>(paramsEl, "mkt.updateFlashSkuProgress");
        return MarketingManager.UpdateFlashSkuProgress(input);
    }

    private object HandleMktFinalizeProgramRun(JsonElement? paramsEl)
    {
        var input = DeserializeRequiredParams<MktFinalizeProgramRunRequest>(paramsEl, "mkt.finalizeProgramRun");
        return MarketingManager.FinalizeProgramRun(input);
    }

    private object HandleMktListShopResultsByDay(JsonElement? paramsEl)
    {
        var p = RequireObject(paramsEl, "mkt.listShopResultsByDay");
        var profileId = RequirePositiveInt64(p, "profileId");
        var dayKey = ReadOptionalString(p, "dayKey");
        return MarketingManager.ListShopResultsByDay(profileId, dayKey);
    }

    private object HandleMktResetProgress(JsonElement? paramsEl)
    {
        var input = DeserializeRequiredParams<MktResetProgressRequest>(paramsEl, "mkt.resetProgress");
        return MarketingManager.ResetProgress(input);
    }

    private object HandleMktCheckDueSchedules(JsonElement? paramsEl)
    {
        var input = paramsEl is { } p
            ? (p.Deserialize<MktCheckDueSchedulesRequest>(SidecarJson.Options) ?? new MktCheckDueSchedulesRequest())
            : new MktCheckDueSchedulesRequest();
        return MarketingManager.CheckDueSchedules(input);
    }

    private object HandleMktClaimAutoAttempt(JsonElement? paramsEl)
    {
        var input = DeserializeRequiredParams<MktClaimAutoAttemptRequest>(paramsEl, "mkt.claimAutoAttempt");
        return MarketingManager.ClaimAutoAttempt(input);
    }

    private object HandleHarvestSaveSettings(JsonElement? paramsEl)
    {
        var input = DeserializeRequiredParams<HarvestSettingsDto>(paramsEl, "harvest.saveSettings");
        return HarvestManager.SaveSettings(input);
    }

    private async Task<object> HandleHarvestScanWorkbookAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var input = paramsEl is { } p
            ? p.Deserialize<HarvestScanWorkbookRequest>(SidecarJson.Options)
            : null;
        return await HarvestManager.ScanWorkbookAsync(input, ct).ConfigureAwait(false);
    }

    private async Task<object> HandleHarvestPlanRunAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var input = paramsEl is { } p
            ? p.Deserialize<HarvestPlanRunRequest>(SidecarJson.Options)
            : null;
        return await HarvestManager.PlanRunAsync(input, ct).ConfigureAwait(false);
    }

    private async Task<object> HandleHarvestSaveItemAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var input = DeserializeRequiredParams<HarvestSaveItemRequest>(paramsEl, "harvest.saveItem");
        return await HarvestManager.SaveItemAsync(input, ct).ConfigureAwait(false);
    }

    private object HandleHarvestRecordFailure(JsonElement? paramsEl)
    {
        var input = DeserializeRequiredParams<HarvestRecordFailureRequest>(paramsEl, "harvest.recordFailure");
        return HarvestManager.RecordFailure(input);
    }

    private async Task<object> HandleHarvestSaveFetchedMediaAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var input = DeserializeRequiredParams<HarvestSaveFetchedMediaRequest>(paramsEl, "harvest.saveFetchedMedia");
        return await HarvestManager.SaveFetchedMediaAsync(input, ct).ConfigureAwait(false);
    }

    private async Task<object> HandleHarvestDownloadVideoAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var input = DeserializeRequiredParams<HarvestDownloadVideoRequest>(paramsEl, "harvest.downloadVideo");
        return await HarvestManager.DownloadVideoAsync(input, ct).ConfigureAwait(false);
    }

    private async Task<object> HandleHarvestGetStatsAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        string? accountId = null;
        string? sheet = null;
        if (paramsEl is { } p)
        {
            accountId = ReadOptionalString(p, "accountId");
            sheet = ReadOptionalString(p, "sheet");
        }
        return await HarvestManager.GetStatsAsync(accountId, sheet, ct).ConfigureAwait(false);
    }

    private async Task<object> HandleHarvestFlushOutboxAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        int? timeoutMs = null;
        if (paramsEl is { } p)
        {
            timeoutMs = ReadOptionalInt32(p, "timeoutMs");
        }
        return await HarvestManager.FlushOutboxAsync(timeoutMs, ct).ConfigureAwait(false);
    }

    private async Task<object> HandleHarvestResetSheetsAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var input = paramsEl is { } p
            ? p.Deserialize<HarvestResetSheetsRequest>(SidecarJson.Options)
            : null;
        return await HarvestManager.ResetSheetsAsync(input, ct).ConfigureAwait(false);
    }

    private async Task<object> HandleHarvestRetrySkippedAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var input = paramsEl is { } p
            ? p.Deserialize<HarvestRetrySkippedRequest>(SidecarJson.Options)
            : null;
        return await HarvestManager.RetrySkippedAsync(input, ct).ConfigureAwait(false);
    }

    private object HandleHarvestSaveAccount(JsonElement? paramsEl)
    {
        var input = DeserializeRequiredParams<HarvestSaveBuyerAccountInput>(paramsEl, "harvest.saveAccount");
        return _db.SaveHarvestBuyerAccount(input);
    }

    private object HandleHarvestDeleteAccounts(JsonElement? paramsEl)
    {
        var p = RequireObject(paramsEl, "harvest.deleteAccounts");
        var ids = ReadOptionalInt64Array(p, "accountIds")
                  ?? ReadOptionalInt64Array(p, "ids")
                  ?? throw new SidecarValidationException("accountIds must be an array of integers.");
        return new { deleted = _db.DeleteHarvestBuyerAccounts(ids) };
    }

    private object HandleHarvestReenableAccounts(JsonElement? paramsEl)
    {
        var p = RequireObject(paramsEl, "harvest.reenableAccounts");
        var ids = ReadOptionalInt64Array(p, "accountIds")
                  ?? ReadOptionalInt64Array(p, "ids")
                  ?? throw new SidecarValidationException("accountIds must be an array of integers.");
        return new { updated = _db.ReenableHarvestBuyerAccounts(ids) };
    }

    private object HandleHarvestMarkAccountState(JsonElement? paramsEl)
    {
        var input = DeserializeRequiredParams<HarvestMarkAccountStateInput>(paramsEl, "harvest.markAccountState");
        return _db.MarkHarvestBuyerAccountState(input);
    }

    private object HandleHarvestBulkImportAccounts(JsonElement? paramsEl)
    {
        var input = DeserializeRequiredParams<HarvestBulkImportAccountsInput>(paramsEl, "harvest.bulkImportAccounts");
        return _db.BulkImportHarvestBuyerAccounts(input);
    }

    private object HandleHarvestImportLegacyAccounts(JsonElement? paramsEl)
    {
        string? customFilePath = null;
        if (paramsEl is { } p)
        {
            customFilePath = ReadOptionalString(p, "customFilePath");
        }
        return _db.ImportLegacyHarvestAccounts(customFilePath);
    }

    private object HandleHarvestReadLegacyProfileCookies(JsonElement? paramsEl)
    {
        var input = paramsEl is { } p
            ? p.Deserialize<HarvestReadLegacyProfileCookiesInput>(SidecarJson.Options)
            : null;
        return _db.ReadLegacyProfileCookies(input?.AccountIds);
    }

    private object HandleHarvestSaveProxyPool(JsonElement? paramsEl)
    {
        var input = DeserializeRequiredParams<HarvestSaveProxyPoolInput>(paramsEl, "harvest.saveProxyPool");
        return _db.SaveHarvestProxyPoolConfig(input);
    }

    private async Task<object> HandleHarvestTestProxiesAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var input = paramsEl is { } p
            ? p.Deserialize<HarvestTestProxiesInput>(SidecarJson.Options)
            : null;
        return await HarvestManager.TestProxiesAsync(input, ct).ConfigureAwait(false);
    }

    private async Task<object> HandleHarvestResolveAccountProxyAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var input = DeserializeRequiredParams<HarvestResolveAccountProxyInput>(paramsEl, "harvest.resolveAccountProxy");
        return await HarvestManager.ResolveAccountProxyAsync(input, ct).ConfigureAwait(false);
    }

    private async Task<object> HandleHarvestAcquireFreshCheckProxyAsync(JsonElement? paramsEl, CancellationToken ct)
    {
        var input = paramsEl is { } p
            ? p.Deserialize<HarvestAcquireCheckProxyInput>(SidecarJson.Options)
            : null;
        return await HarvestManager.AcquireFreshCheckProxyAsync(input, ct).ConfigureAwait(false);
    }

    private object HandleHarvestSaveCheckSettings(JsonElement? paramsEl)
    {
        var input = DeserializeRequiredParams<HarvestCheckSettingsDto>(paramsEl, "harvest.saveCheckSettings");
        return _db.SaveHarvestCheckSettings(input);
    }

    private object HandleHarvestRecordCheckOk(JsonElement? paramsEl)
    {
        var input = DeserializeRequiredParams<HarvestRecordCheckOkInput>(paramsEl, "harvest.recordCheckOk");
        return _db.UpsertHarvestCheckOkRow(input);
    }

    private object HandleHarvestDeleteCheckOk(JsonElement? paramsEl)
    {
        var p = RequireObject(paramsEl, "harvest.deleteCheckOk");
        var ids = RequireInt64Array(p, "ids");
        return new { deleted = _db.DeleteHarvestCheckOkRows(ids) };
    }

    private object HandleHarvestPromoteCheckOk(JsonElement? paramsEl)
    {
        var p = RequireObject(paramsEl, "harvest.promoteCheckOk");
        var ids = RequireInt64Array(p, "ids");
        return new { items = _db.PromoteCheckOkRowsToAccounts(ids) };
    }

    private static long? ReadOptionalFlexibleInt64(JsonElement obj, string name)
    {
        if (!obj.TryGetProperty(name, out var prop) || prop.ValueKind == JsonValueKind.Null)
        {
            return null;
        }

        if (prop.ValueKind == JsonValueKind.Number && prop.TryGetInt64(out var val))
        {
            return val;
        }

        if (prop.ValueKind == JsonValueKind.String
            && long.TryParse(prop.GetString()?.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed))
        {
            return parsed;
        }

        throw new SidecarValidationException($"{name} must be an integer, numeric string, or null.");
    }

    private static long RequirePositiveInt64(JsonElement obj, string name)
    {
        var value = RequireInt64(obj, name);
        if (value <= 0)
        {
            throw new SidecarValidationException($"{name} must be greater than 0.");
        }

        return value;
    }

    private static List<long> RequireInt64Array(JsonElement obj, string name)
    {
        return ReadOptionalInt64Array(obj, name)
            ?? throw new SidecarValidationException($"{name} must be an array of integers.");
    }

    private static List<long>? ReadOptionalInt64Array(JsonElement obj, string name)
    {
        if (!obj.TryGetProperty(name, out var prop) || prop.ValueKind == JsonValueKind.Null)
        {
            return null;
        }

        if (prop.ValueKind != JsonValueKind.Array)
        {
            throw new SidecarValidationException($"{name} must be an array of integers.");
        }

        var list = new List<long>(prop.GetArrayLength());
        foreach (var item in prop.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Number || !item.TryGetInt64(out var val))
            {
                throw new SidecarValidationException($"{name} must contain only integers.");
            }

            list.Add(val);
        }

        return list;
    }

    private sealed record SellerShopSalesEvaluationResponse(
        bool Linked,
        long? OrdersShopId,
        DateTimeOffset? OrdersFrom,
        DateTimeOffset? OrdersTo,
        DateTimeOffset? LastPushAt,
        SellerShopOrderGap? LongestGap,
        SellerShopOrderMatch? Match,
        int? WindowDays,
        string? OrdersShopUsername,
        List<SellerShopRef> OtherLinkedShops,
        List<SellerShopSaleItem> Items,
        List<long> UnsoldItemIds,
        int ActiveCount,
        int NoSkuCount,
        int UnknownSoldTimeCount,
        int NameSkuMismatchCount,
        List<SellerShopDeleteWarning> Warnings);

    private sealed record DeletePendingRpcResponse(
        bool Found,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? RequestId = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? ShopId = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] DateTimeOffset? CreatedAt = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? Days = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<SellerShopDeleteItem>? Items = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<SellerShopDeleteExcluded>? Excluded = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Mode = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? ConfirmedCount = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? AutoDelete = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ErrorCode = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ErrorMessage = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<SellerShopDeleteWarning>? Warnings = null);

    private sealed record DeleteUnconfirmedRpcResponse(
        bool Found,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? RequestId = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? ShopId = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] DateTimeOffset? CreatedAt = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<long>? AttemptedItemIds = null);

    private static T DeserializeRequiredParams<T>(JsonElement? paramsEl, string method)
    {
        var p = RequireObject(paramsEl, method);
        return p.Deserialize<T>(SidecarJson.Options)
            ?? throw new SidecarValidationException($"Invalid params for {method}.");
    }

    private static JsonElement RequireObject(JsonElement? paramsEl, string method)
    {
        return paramsEl ?? throw new SidecarValidationException($"params is required for {method}.");
    }

    private static long RequireInt64(JsonElement obj, string name)
    {
        if (!obj.TryGetProperty(name, out var prop) || prop.ValueKind != JsonValueKind.Number || !prop.TryGetInt64(out var val))
        {
            throw new SidecarValidationException($"{name} must be an integer.");
        }

        return val;
    }

    private static long? ReadOptionalInt64(JsonElement obj, string name)
    {
        if (!obj.TryGetProperty(name, out var prop) || prop.ValueKind == JsonValueKind.Null)
        {
            return null;
        }

        if (prop.ValueKind != JsonValueKind.Number || !prop.TryGetInt64(out var val))
        {
            throw new SidecarValidationException($"{name} must be an integer or null.");
        }

        return val;
    }

    private static int? ReadOptionalInt32(JsonElement obj, string name)
    {
        if (!obj.TryGetProperty(name, out var prop) || prop.ValueKind == JsonValueKind.Null)
        {
            return null;
        }

        if (prop.ValueKind != JsonValueKind.Number || !prop.TryGetInt32(out var val))
        {
            throw new SidecarValidationException($"{name} must be a 32-bit integer or null.");
        }

        return val;
    }

    private static bool? ReadOptionalBool(JsonElement obj, string name)
    {
        if (!obj.TryGetProperty(name, out var prop) || prop.ValueKind == JsonValueKind.Null)
        {
            return null;
        }

        if (prop.ValueKind is JsonValueKind.True or JsonValueKind.False)
        {
            return prop.GetBoolean();
        }

        throw new SidecarValidationException($"{name} must be a boolean or null.");
    }

    private static string? ReadOptionalString(JsonElement obj, string name)
    {
        if (!obj.TryGetProperty(name, out var prop) || prop.ValueKind == JsonValueKind.Null)
        {
            return null;
        }

        if (prop.ValueKind != JsonValueKind.String)
        {
            throw new SidecarValidationException($"{name} must be a string or null.");
        }

        return prop.GetString();
    }

    private sealed class SidecarMethodNotFoundException : Exception
    {
        public SidecarMethodNotFoundException(string message) : base(message) { }
    }
}
