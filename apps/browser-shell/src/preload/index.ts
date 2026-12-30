import { contextBridge, ipcRenderer } from 'electron';
import type {
  AddManualShopInput,
  AppUpdateStatusDto,
  BrowserWindowStateDto,
  CreateDeleteRequestInput,
  ExportGridXlsxRequestDto,
  FlowLogEntry,
  FlowProgressState,
  HarvestBulkImportAccountsInput,
  HarvestCheckRunInput,
  HarvestCheckRunStatusDto,
  HarvestCheckSettingsDto,
  HarvestGetStatsInput,
  HarvestResetSheetsInput,
  HarvestRunInput,
  HarvestRunStatusDto,
  HarvestSaveBuyerAccountInput,
  HarvestSaveProxyPoolInput,
  HarvestScanWorkbookInput,
  HarvestSettingsDto,
  HarvestSwitchErrorAccountInput,
  HarvestTestProxiesInput,
  MktGlobalSettingsDto,
  MktListShopResultsByDayInput,
  MktResetProgressInput,
  MktRunInput,
  MktRunStatusDto,
  MktSaveConfigInput,
  OrdersAutoLoopSettingsDto,
  OrdersAutoLoopStatusDto,
  OrdersCheckRunInput,
  OrdersMultiCheckRunInput,
  OrdersDashboardStatsInput,
  OrdersPreparedByDayInput,
  OrdersExportCsvRequestDto,
  OrdersListPickupAlertsInput,
  OrdersListReturnCodesInput,
  OrdersPushPendingInput,
  OrdersPushToGsheetInput,
  OrdersQueryInput,
  OrdersRedownloadSlipInput,
  OrdersResetGsheetFlagsInput,
  OrdersSaveGsheetConfigInput,
  OrdersSaveNotifyConfigInput,
  OrdersSaveProfileSettingsInput,
  OrdersStatsInput,
  OrdersSyncDirectoryInput,
  OrdersTestNotifyWebhookInput,
  PmAttachVideoRunInput,
  PmAutoDeleteWorkerStatusDto,
  PmAutoUploadRunInput,
  PmExportSettingsDto,
  PmLiveVideoClearHistoryInput,
  PmLiveVideoScanFolderInput,
  PmLiveVideoUploadRunInput,
  PmPriceAuctionRunInput,
  PmProfileRowKeysJobInput,
  PmSaveShopExportConfigInput,
  PmStartExportInput,
  ProfileLane,
  SaveAppUpdateConfigInput,
  SaveHubConfigInput,
  SaveProfileInput,
  ShopeeShellApi,
  SidecarPingResultDto,
  TabStateDto,
  ViewportBounds
} from '@new-shopee-tools/shared-contracts';

type ChannelListenerEntry = {
  listener: (event: Electron.IpcRendererEvent, payload: unknown) => void;
  handlers: Set<(payload: unknown) => void>;
};

const channelListeners = new Map<string, ChannelListenerEntry>();

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const wrapped = (payload: unknown) => cb(payload as T);
  let entry = channelListeners.get(channel);
  if (!entry) {
    const handlers = new Set<(payload: unknown) => void>();
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => {
      for (const handler of [...handlers]) {
        handler(payload);
      }
    };
    entry = { listener, handlers };
    channelListeners.set(channel, entry);
    ipcRenderer.on(channel, listener);
  }
  entry.handlers.add(wrapped);
  return () => {
    const current = channelListeners.get(channel);
    if (!current) return;
    current.handlers.delete(wrapped);
    if (current.handlers.size === 0) {
      ipcRenderer.removeListener(channel, current.listener);
      channelListeners.delete(channel);
    }
  };
}

const api: ShopeeShellApi = {
  sidecar: {
    ping: () => ipcRenderer.invoke('sidecar:ping'),
    getStatus: () => ipcRenderer.invoke('sidecar:getStatus')
  },
  updater: {
    getStatus: () => ipcRenderer.invoke('updater:getStatus'),
    getConfig: () => ipcRenderer.invoke('updater:getConfig'),
    saveConfig: (input: SaveAppUpdateConfigInput) => ipcRenderer.invoke('updater:saveConfig', input),
    checkForUpdates: (opts?: { manual?: boolean }) =>
      ipcRenderer.invoke('updater:checkForUpdates', opts),
    downloadUpdate: () => ipcRenderer.invoke('updater:downloadUpdate'),
    installAndRestart: () => ipcRenderer.invoke('updater:installAndRestart')
  },
  profiles: {
    list: () => ipcRenderer.invoke('profiles:list'),
    save: (input: SaveProfileInput) => ipcRenderer.invoke('profiles:save', input),
    delete: (id: number) => ipcRenderer.invoke('profiles:delete', id),
    getSessionInfo: (profileId: number) => ipcRenderer.invoke('profiles:getSessionInfo', profileId),
    clearCookies: (profileId: number, lane?: ProfileLane) =>
      ipcRenderer.invoke('profiles:clearCookies', profileId, lane)
  },
  shops: {
    list: (profileId?: number) => ipcRenderer.invoke('shops:list', profileId),
    getLatestSnapshot: (shopId: number, sampleLimit?: number) =>
      ipcRenderer.invoke('shops:getLatestSnapshot', shopId, sampleLimit),
    addManual: (input: AddManualShopInput) => ipcRenderer.invoke('shops:addManual', input),
    delete: (profileId: number, discoveredShopId: number) =>
      ipcRenderer.invoke('shops:delete', profileId, discoveredShopId),
    forgetPinned: (profileId: number) => ipcRenderer.invoke('shops:forgetPinned', profileId)
  },
  productMan: {
    publishDrafts: (
      profileId: number,
      rowKeys: string[],
      options?: {
        pushToHub?: boolean;
        syncAfter?: boolean;
        delayMs?: number;
        profileJobs?: PmProfileRowKeysJobInput[];
      }
    ) => ipcRenderer.invoke('productMan:publishDrafts', profileId, rowKeys, options),
    deleteDrafts: (
      profileId: number,
      rowKeys: string[],
      options?: {
        pushToHub?: boolean;
        syncAfter?: boolean;
        delayMs?: number;
        profileJobs?: PmProfileRowKeysJobInput[];
      }
    ) => ipcRenderer.invoke('productMan:deleteDrafts', profileId, rowKeys, options),
    listHubShops: () => ipcRenderer.invoke('productMan:listHubShops'),
    listHubProducts: (shopId: number) => ipcRenderer.invoke('productMan:listHubProducts', shopId),
    listOrdersShops: () => ipcRenderer.invoke('productMan:listOrdersShops'),
    setOrdersShop: (shopId: number, ordersShopId: number | null) =>
      ipcRenderer.invoke('productMan:setOrdersShop', shopId, ordersShopId),
    getSales: (shopId: number, days?: number | null, shopName?: string | null) =>
      ipcRenderer.invoke('productMan:getSales', shopId, days, shopName),
    createDeleteRequest: (input: CreateDeleteRequestInput) =>
      ipcRenderer.invoke('productMan:createDeleteRequest', input),
    getDeleteCurrent: (shopId: number) => ipcRenderer.invoke('productMan:getDeleteCurrent', shopId),
    cancelDeleteRequest: (shopId: number, requestId: number) =>
      ipcRenderer.invoke('productMan:cancelDeleteRequest', shopId, requestId),
    listPendingDeleteRequests: () => ipcRenderer.invoke('productMan:listPendingDeleteRequests'),
    runDeleteLive: (
      profileId: number,
      rowKey: string,
      shopId: number,
      options?: { typedCount?: string; syncAfter?: boolean; pushToHub?: boolean }
    ) => ipcRenderer.invoke('productMan:runDeleteLive', profileId, rowKey, shopId, options),
    reconfirmDeleteLive: (profileId: number, rowKey: string, shopId: number) =>
      ipcRenderer.invoke('productMan:reconfirmDeleteLive', profileId, rowKey, shopId),
    exportGridXlsx: (input: ExportGridXlsxRequestDto) =>
      ipcRenderer.invoke('productMan:exportGridXlsx', input),
    getExportConfig: () => ipcRenderer.invoke('productMan:getExportConfig'),
    saveExportSettings: (input: PmExportSettingsDto) =>
      ipcRenderer.invoke('productMan:saveExportSettings', input),
    saveShopExportConfig: (input: PmSaveShopExportConfigInput) =>
      ipcRenderer.invoke('productMan:saveShopExportConfig', input),
    resetExcelExported: () => ipcRenderer.invoke('productMan:resetExcelExported'),
    importLegacyConfig: () => ipcRenderer.invoke('productMan:importLegacyConfig'),
    listWorkbookSheets: (workbookPath: string) =>
      ipcRenderer.invoke('productMan:listWorkbookSheets', workbookPath),
    describeTemplates: (paths: string[]) =>
      ipcRenderer.invoke('productMan:describeTemplates', paths),
    previewExistingOnShopee: (input: PmStartExportInput) =>
      ipcRenderer.invoke('productMan:previewExistingOnShopee', input),
    startExport: (input: PmStartExportInput) =>
      ipcRenderer.invoke('productMan:startExport', input),
    getExportStatus: () => ipcRenderer.invoke('productMan:getExportStatus'),
    cancelExport: () => ipcRenderer.invoke('productMan:cancelExport'),
    retryFailedImages: (discoveredShopId: number) =>
      ipcRenderer.invoke('productMan:retryFailedImages', discoveredShopId),
    listBatches: () => ipcRenderer.invoke('productMan:listBatches'),
    clearBatch: (batchId: string) => ipcRenderer.invoke('productMan:clearBatch', batchId),
    clearAllBatches: () => ipcRenderer.invoke('productMan:clearAllBatches'),
    previewUnblockBatch: (batchId: string) =>
      ipcRenderer.invoke('productMan:previewUnblockBatch', batchId),
    unblockBatch: (batchId: string) => ipcRenderer.invoke('productMan:unblockBatch', batchId),
    getHubStorage: () => ipcRenderer.invoke('productMan:getHubStorage'),
    deleteAllSourceImages: (confirmWord: string) =>
      ipcRenderer.invoke('productMan:deleteAllSourceImages', confirmWord),
    pickWorkbook: (defaultPath?: string) =>
      ipcRenderer.invoke('productMan:pickWorkbook', defaultPath),
    pickTemplates: (defaultPath?: string) =>
      ipcRenderer.invoke('productMan:pickTemplates', defaultPath),
    pickSizeChart: (defaultPath?: string) =>
      ipcRenderer.invoke('productMan:pickSizeChart', defaultPath),
    pickExportFolder: (defaultPath?: string) =>
      ipcRenderer.invoke('productMan:pickExportFolder', defaultPath),
    openFolder: (folderPath: string) => ipcRenderer.invoke('productMan:openFolder', folderPath),
    startAutoUpload: (input: PmAutoUploadRunInput) =>
      ipcRenderer.invoke('productMan:startAutoUpload', input),
    getAutoUploadStatus: () => ipcRenderer.invoke('productMan:getAutoUploadStatus'),
    stopAutoUpload: () => ipcRenderer.invoke('productMan:stopAutoUpload'),
    inspectVideoSource: (sourcePath: string, sheetName?: string | null) =>
      ipcRenderer.invoke('productMan:inspectVideoSource', sourcePath, sheetName),
    getVideoRound: (profileId: number) => ipcRenderer.invoke('productMan:getVideoRound', profileId),
    resetVideoRound: (profileId: number) =>
      ipcRenderer.invoke('productMan:resetVideoRound', profileId),
    startAttachVideo: (input: PmAttachVideoRunInput) =>
      ipcRenderer.invoke('productMan:startAttachVideo', input),
    getAttachVideoStatus: () => ipcRenderer.invoke('productMan:getAttachVideoStatus'),
    stopAttachVideo: () => ipcRenderer.invoke('productMan:stopAttachVideo'),
    scanLiveVideoFolder: (input: PmLiveVideoScanFolderInput) =>
      ipcRenderer.invoke('productMan:scanLiveVideoFolder', input),
    startLiveVideoUpload: (input: PmLiveVideoUploadRunInput) =>
      ipcRenderer.invoke('productMan:startLiveVideoUpload', input),
    getLiveVideoUploadStatus: () => ipcRenderer.invoke('productMan:getLiveVideoUploadStatus'),
    stopLiveVideoUpload: () => ipcRenderer.invoke('productMan:stopLiveVideoUpload'),
    getLiveVideoUploadHistory: () => ipcRenderer.invoke('productMan:getLiveVideoUploadHistory'),
    clearLiveVideoUploadHistory: (input?: PmLiveVideoClearHistoryInput) =>
      ipcRenderer.invoke('productMan:clearLiveVideoUploadHistory', input),
    getLiveVideoFailedHistory: () => ipcRenderer.invoke('productMan:getLiveVideoFailedHistory'),
    clearLiveVideoFailedHistory: (input?: PmLiveVideoClearHistoryInput) =>
      ipcRenderer.invoke('productMan:clearLiveVideoFailedHistory', input),
    pickVideoFolder: (defaultPath?: string) =>
      ipcRenderer.invoke('productMan:pickVideoFolder', defaultPath),
    startPriceAuction: (input: PmPriceAuctionRunInput) =>
      ipcRenderer.invoke('productMan:startPriceAuction', input),
    getPriceAuctionStatus: () => ipcRenderer.invoke('productMan:getPriceAuctionStatus'),
    stopPriceAuction: () => ipcRenderer.invoke('productMan:stopPriceAuction'),
    getAutoDeleteWorkerStatus: () => ipcRenderer.invoke('productMan:getAutoDeleteWorkerStatus'),
    setAutoDeleteWorkerEnabled: (enabled: boolean) =>
      ipcRenderer.invoke('productMan:setAutoDeleteWorkerEnabled', enabled)
  },
  hub: {
    getConfig: () => ipcRenderer.invoke('hub:getConfig'),
    saveConfig: (input: SaveHubConfigInput) => ipcRenderer.invoke('hub:saveConfig', input),
    testConnection: () => ipcRenderer.invoke('hub:testConnection')
  },
  browser: {
    openSubaccount: (profileId: number, lane?: ProfileLane) =>
      ipcRenderer.invoke('browser:openSubaccount', profileId, lane),
    openPortalShop: (profileId: number, lane?: ProfileLane) =>
      ipcRenderer.invoke('browser:openPortalShop', profileId, lane),
    openUrl: (profileId: number, url: string, lane?: ProfileLane) =>
      ipcRenderer.invoke('browser:openUrl', profileId, url, lane),
    listTabs: () => ipcRenderer.invoke('browser:listTabs'),
    activateTab: (tabId: string) => ipcRenderer.invoke('browser:activateTab', tabId),
    closeTab: (tabId: string) => ipcRenderer.invoke('browser:closeTab', tabId),
    closeAllTabs: () => ipcRenderer.invoke('browser:closeAllTabs'),
    navigate: (tabId: string, url: string) => ipcRenderer.invoke('browser:navigate', tabId, url),
    goBack: (tabId: string) => ipcRenderer.invoke('browser:goBack', tabId),
    goForward: (tabId: string) => ipcRenderer.invoke('browser:goForward', tabId),
    reload: (tabId: string) => ipcRenderer.invoke('browser:reload', tabId),
    toggleDevTools: (tabId: string) => ipcRenderer.invoke('browser:toggleDevTools', tabId),
    setViewportBounds: (bounds: ViewportBounds) => ipcRenderer.invoke('browser:setViewportBounds', bounds),
    setOverlayVisible: (visible: boolean) => ipcRenderer.invoke('browser:setOverlayVisible', visible),
    getWindowState: () => ipcRenderer.invoke('browser:getWindowState'),
    showWindow: () => ipcRenderer.invoke('browser:showWindow'),
    hideWindow: () => ipcRenderer.invoke('browser:hideWindow'),
    stopAndClose: () => ipcRenderer.invoke('browser:stopAndClose')
  },
  flows: {
    gotoSellerCentre: (profileId: number) => ipcRenderer.invoke('flows:gotoSellerCentre', profileId),
    readShopList: (profileId: number) => ipcRenderer.invoke('flows:readShopList', profileId),
    openShop: (profileId: number, rowKey: string) => ipcRenderer.invoke('flows:openShop', profileId, rowKey),
    syncSingleShop: (
      profileId: number,
      rowKey: string,
      options?: { pushToHub?: boolean; includeExtraLists?: boolean }
    ) => ipcRenderer.invoke('flows:syncSingleShop', profileId, rowKey, options),
    syncSelectedShops: (
      profileId: number,
      rowKeys: string[],
      options?: {
        pushToHub?: boolean;
        includeExtraLists?: boolean;
        delayMs?: number;
        profileJobs?: PmProfileRowKeysJobInput[];
      }
    ) => ipcRenderer.invoke('flows:syncSelectedShops', profileId, rowKeys, options),
    stopActiveFlow: (slot) => ipcRenderer.invoke('flows:stopActiveFlow', slot),
    getProgress: () => ipcRenderer.invoke('flows:getProgress')
  },
  orders: {
    readShopList: (profileId: number) => ipcRenderer.invoke('orders:readShopList', profileId),
    startCheck: (input: OrdersCheckRunInput) => ipcRenderer.invoke('orders:startCheck', input),
    startMultiCheck: (input: OrdersMultiCheckRunInput) =>
      ipcRenderer.invoke('orders:startMultiCheck', input),
    getCheckStatus: () => ipcRenderer.invoke('orders:getCheckStatus'),
    stopCheck: () => ipcRenderer.invoke('orders:stopCheck'),
    listShopStates: (profileId?: number | null) => ipcRenderer.invoke('orders:listShopStates', profileId),
    query: (input?: OrdersQueryInput) => ipcRenderer.invoke('orders:query', input),
    getStats: (input?: OrdersStatsInput) => ipcRenderer.invoke('orders:getStats', input),
    listReturnCodes: (input?: OrdersListReturnCodesInput) =>
      ipcRenderer.invoke('orders:listReturnCodes', input),
    pushPendingToHub: (input?: OrdersPushPendingInput) =>
      ipcRenderer.invoke('orders:pushPendingToHub', input),
    exportCsv: (input?: OrdersExportCsvRequestDto) => ipcRenderer.invoke('orders:exportCsv', input),
    getProfileSettings: (profileId: number) =>
      ipcRenderer.invoke('orders:getProfileSettings', profileId),
    saveProfileSettings: (input: OrdersSaveProfileSettingsInput) =>
      ipcRenderer.invoke('orders:saveProfileSettings', input),
    pickInvoiceDir: (defaultPath?: string | null) =>
      ipcRenderer.invoke('orders:pickInvoiceDir', defaultPath),
    listPickupAlerts: (input?: OrdersListPickupAlertsInput) =>
      ipcRenderer.invoke('orders:listPickupAlerts', input),
    dismissPickupAlert: (profileId: number, shopLogin: string) =>
      ipcRenderer.invoke('orders:dismissPickupAlert', profileId, shopLogin),
    redownloadSlip: (input: OrdersRedownloadSlipInput) =>
      ipcRenderer.invoke('orders:redownloadSlip', input),
    openSlipFile: (filePath: string) => ipcRenderer.invoke('orders:openSlipFile', filePath),
    openInvoiceDir: (dirPath: string) => ipcRenderer.invoke('orders:openInvoiceDir', dirPath),
    getGsheetConfig: () => ipcRenderer.invoke('orders:getGsheetConfig'),
    saveGsheetConfig: (input: OrdersSaveGsheetConfigInput) =>
      ipcRenderer.invoke('orders:saveGsheetConfig', input),
    pullGsheetConfigFromHub: () => ipcRenderer.invoke('orders:pullGsheetConfigFromHub'),
    getNotifyConfig: () => ipcRenderer.invoke('orders:getNotifyConfig'),
    saveNotifyConfig: (input: OrdersSaveNotifyConfigInput) =>
      ipcRenderer.invoke('orders:saveNotifyConfig', input),
    testNotifyWebhook: (input: OrdersTestNotifyWebhookInput) =>
      ipcRenderer.invoke('orders:testNotifyWebhook', input),
    pushToGsheet: (input?: OrdersPushToGsheetInput) =>
      ipcRenderer.invoke('orders:pushToGsheet', input),
    resetGsheetFlags: (input?: OrdersResetGsheetFlagsInput) =>
      ipcRenderer.invoke('orders:resetGsheetFlags', input),
    syncPickupAlerts: (profileId: number) =>
      ipcRenderer.invoke('orders:syncPickupAlerts', profileId),
    getDashboardStats: (input: OrdersDashboardStatsInput) =>
      ipcRenderer.invoke('orders:getDashboardStats', input),
    getPreparedByDay: (input: OrdersPreparedByDayInput) =>
      ipcRenderer.invoke('orders:getPreparedByDay', input),
    getAutoLoopSettings: () => ipcRenderer.invoke('orders:getAutoLoopSettings'),
    saveAutoLoopSettings: (input: OrdersAutoLoopSettingsDto) =>
      ipcRenderer.invoke('orders:saveAutoLoopSettings', input),
    getAutoLoopStatus: () => ipcRenderer.invoke('orders:getAutoLoopStatus'),
    syncAccountsDirectory: (input?: OrdersSyncDirectoryInput) =>
      ipcRenderer.invoke('orders:syncAccountsDirectory', input)
  },
  marketing: {
    getSettings: () => ipcRenderer.invoke('mkt:getSettings'),
    saveSettings: (input: MktGlobalSettingsDto) => ipcRenderer.invoke('mkt:saveSettings', input),
    setAutoScheduleProfileIds: (profileIds: number[]) =>
      ipcRenderer.invoke('mkt:setAutoScheduleProfileIds', profileIds),
    listProfiles: () => ipcRenderer.invoke('mkt:listProfiles'),
    importProfiles: () => ipcRenderer.invoke('mkt:importProfiles'),
    readShopList: (profileId: number) => ipcRenderer.invoke('mkt:readShopList', profileId),
    getConfig: (profileId: number) => ipcRenderer.invoke('mkt:getConfig', profileId),
    saveConfig: (input: MktSaveConfigInput) => ipcRenderer.invoke('mkt:saveConfig', input),
    listShopResultsByDay: (input: MktListShopResultsByDayInput) =>
      ipcRenderer.invoke('mkt:listShopResultsByDay', input),
    resetProgress: (input: MktResetProgressInput) => ipcRenderer.invoke('mkt:resetProgress', input),
    syncHubProfiles: () => ipcRenderer.invoke('mkt:syncHubProfiles'),
    startRun: (input: MktRunInput) => ipcRenderer.invoke('mkt:startRun', input),
    stopRun: () => ipcRenderer.invoke('mkt:stopRun'),
    getRunStatus: () => ipcRenderer.invoke('mkt:getRunStatus')
  },
  harvest: {
    getSettings: () => ipcRenderer.invoke('harvest:getSettings'),
    saveSettings: (input: HarvestSettingsDto) => ipcRenderer.invoke('harvest:saveSettings', input),
    pickWorkbook: (defaultPath?: string) => ipcRenderer.invoke('harvest:pickWorkbook', defaultPath),
    pickDirectory: (defaultPath?: string, title?: string) =>
      ipcRenderer.invoke('harvest:pickDirectory', defaultPath, title),
    scanWorkbook: (input?: HarvestScanWorkbookInput) =>
      ipcRenderer.invoke('harvest:scanWorkbook', input),
    getStats: (input?: HarvestGetStatsInput) => ipcRenderer.invoke('harvest:getStats', input),
    flushOutbox: (timeoutMs?: number) => ipcRenderer.invoke('harvest:flushOutbox', timeoutMs),
    requeueFailed: () => ipcRenderer.invoke('harvest:requeueFailed'),
    resetSheets: (input?: HarvestResetSheetsInput) =>
      ipcRenderer.invoke('harvest:resetSheets', input),
    retrySkipped: (input?: HarvestResetSheetsInput) =>
      ipcRenderer.invoke('harvest:retrySkipped', input),
    startRun: (input: HarvestRunInput) => ipcRenderer.invoke('harvest:startRun', input),
    stopRun: () => ipcRenderer.invoke('harvest:stopRun'),
    getRunStatus: () => ipcRenderer.invoke('harvest:getRunStatus'),
    switchErrorAccount: (input: HarvestSwitchErrorAccountInput) =>
      ipcRenderer.invoke('harvest:switchErrorAccount', input),
    getAccountsBundle: () => ipcRenderer.invoke('harvest:getAccountsBundle'),
    saveAccount: (input: HarvestSaveBuyerAccountInput) =>
      ipcRenderer.invoke('harvest:saveAccount', input),
    deleteAccounts: (accountIds: number[]) =>
      ipcRenderer.invoke('harvest:deleteAccounts', accountIds),
    reenableAccounts: (accountIds: number[]) =>
      ipcRenderer.invoke('harvest:reenableAccounts', accountIds),
    bulkImportAccounts: (input: HarvestBulkImportAccountsInput) =>
      ipcRenderer.invoke('harvest:bulkImportAccounts', input),
    importLegacyAccounts: (customFilePath?: string | null) =>
      ipcRenderer.invoke('harvest:importLegacyAccounts', customFilePath),
    pickLegacyJsonFile: () => ipcRenderer.invoke('harvest:pickLegacyJsonFile'),
    saveProxyPool: (input: HarvestSaveProxyPoolInput) =>
      ipcRenderer.invoke('harvest:saveProxyPool', input),
    testProxies: (input?: HarvestTestProxiesInput) =>
      ipcRenderer.invoke('harvest:testProxies', input),
    openAccountBrowser: (input: {
      accountId: number;
      target?: 'login' | 'captcha' | 'home';
      autoLogin?: boolean;
    }) => ipcRenderer.invoke('harvest:openAccountBrowser', input),
    clearAccountCookies: (accountId: number) =>
      ipcRenderer.invoke('harvest:clearAccountCookies', accountId),
    getAccountSessionStatuses: (accountIds?: number[]) =>
      ipcRenderer.invoke('harvest:getAccountSessionStatuses', accountIds),
    getCheckSettings: () => ipcRenderer.invoke('harvest:getCheckSettings'),
    saveCheckSettings: (input: HarvestCheckSettingsDto) =>
      ipcRenderer.invoke('harvest:saveCheckSettings', input),
    listCheckOkAccounts: () => ipcRenderer.invoke('harvest:listCheckOkAccounts'),
    deleteCheckOkAccounts: (ids: number[]) =>
      ipcRenderer.invoke('harvest:deleteCheckOkAccounts', ids),
    saveCheckedOkToPool: (ids: number[]) =>
      ipcRenderer.invoke('harvest:saveCheckedOkToPool', ids),
    startCheckAccounts: (input: HarvestCheckRunInput) =>
      ipcRenderer.invoke('harvest:startCheckAccounts', input),
    stopCheckAccounts: () => ipcRenderer.invoke('harvest:stopCheckAccounts'),
    getCheckAccountsStatus: () => ipcRenderer.invoke('harvest:getCheckAccountsStatus')
  },
  events: {
    onTabsChanged: (cb: (payload: { tabs: TabStateDto[]; activeTabId: string | null }) => void) =>
      subscribe('event:tabsChanged', cb),
    onBrowserWindowState: (cb: (state: BrowserWindowStateDto) => void) =>
      subscribe('event:browserWindowState', cb),
    onLog: (cb: (entry: FlowLogEntry) => void) => subscribe('event:log', cb),
    onProgress: (cb: (state: FlowProgressState) => void) => subscribe('event:progress', cb),
    onShopsChanged: (cb: (profileId: number) => void) => subscribe('event:shopsChanged', cb),
    onSidecarStatus: (
      cb: (status: { connected: boolean; lastError: string | null; info: SidecarPingResultDto | null }) => void
    ) => subscribe('event:sidecarStatus', cb),
    onMktStatusChanged: (cb: (status: MktRunStatusDto) => void) =>
      subscribe('event:mktStatusChanged', cb),
    onMktSettingsChanged: (cb: (settings: MktGlobalSettingsDto) => void) =>
      subscribe('event:mktSettingsChanged', cb),
    onMktLog: (cb: (entry: FlowLogEntry) => void) => subscribe('event:mktLog', cb),
    onHarvestStatusChanged: (cb: (status: HarvestRunStatusDto) => void) =>
      subscribe('event:harvestStatusChanged', cb),
    onHarvestLog: (cb: (entry: FlowLogEntry) => void) => subscribe('event:harvestLog', cb),
    onHarvestCheckStatusChanged: (cb: (status: HarvestCheckRunStatusDto) => void) =>
      subscribe('event:harvestCheckStatusChanged', cb),
    onHarvestCheckLog: (cb: (entry: FlowLogEntry) => void) =>
      subscribe('event:harvestCheckLog', cb),
    onOrdersAutoLoopStatus: (cb: (status: OrdersAutoLoopStatusDto) => void) =>
      subscribe('event:ordersAutoLoopStatus', cb),
    onPmAutoDeleteStatus: (cb: (status: PmAutoDeleteWorkerStatusDto) => void) =>
      subscribe('event:pmAutoDeleteStatus', cb),
    onUpdaterStatus: (cb: (status: AppUpdateStatusDto) => void) =>
      subscribe('event:updaterStatus', cb)
  }
};

contextBridge.exposeInMainWorld('shopeeApp', api);
