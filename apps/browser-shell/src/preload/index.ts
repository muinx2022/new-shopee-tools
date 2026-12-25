import { contextBridge, ipcRenderer } from 'electron';
import type {
  CreateDeleteRequestInput,
  ExportGridXlsxRequestDto,
  FlowLogEntry,
  FlowProgressState,
  HarvestGetStatsInput,
  HarvestResetSheetsInput,
  HarvestRunInput,
  HarvestRunStatusDto,
  HarvestScanWorkbookInput,
  HarvestSettingsDto,
  MktGlobalSettingsDto,
  MktListShopResultsByDayInput,
  MktResetProgressInput,
  MktRunInput,
  MktRunStatusDto,
  MktSaveConfigInput,
  OrdersAutoLoopSettingsDto,
  OrdersAutoLoopStatusDto,
  OrdersCheckRunInput,
  OrdersDashboardStatsInput,
  OrdersExportCsvRequestDto,
  OrdersListPickupAlertsInput,
  OrdersListReturnCodesInput,
  OrdersPushPendingInput,
  OrdersPushToGsheetInput,
  OrdersQueryInput,
  OrdersRedownloadSlipInput,
  OrdersResetGsheetFlagsInput,
  OrdersSaveGsheetConfigInput,
  OrdersSaveProfileSettingsInput,
  OrdersStatsInput,
  OrdersSyncDirectoryInput,
  PmAttachVideoRunInput,
  PmAutoDeleteWorkerStatusDto,
  PmAutoUploadRunInput,
  PmExportSettingsDto,
  PmSaveShopExportConfigInput,
  PmStartExportInput,
  SaveHubConfigInput,
  SaveProfileInput,
  ShopeeShellApi,
  SidecarPingResultDto,
  TabStateDto,
  ViewportBounds
} from '@new-shopee-tools/shared-contracts';

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const handler = (_event: Electron.IpcRendererEvent, payload: T) => cb(payload);
  ipcRenderer.on(channel, handler);
  return () => {
    ipcRenderer.removeListener(channel, handler);
  };
}

const api: ShopeeShellApi = {
  sidecar: {
    ping: () => ipcRenderer.invoke('sidecar:ping'),
    getStatus: () => ipcRenderer.invoke('sidecar:getStatus')
  },
  profiles: {
    list: () => ipcRenderer.invoke('profiles:list'),
    save: (input: SaveProfileInput) => ipcRenderer.invoke('profiles:save', input),
    delete: (id: number) => ipcRenderer.invoke('profiles:delete', id)
  },
  shops: {
    list: (profileId?: number) => ipcRenderer.invoke('shops:list', profileId),
    getLatestSnapshot: (shopId: number, sampleLimit?: number) =>
      ipcRenderer.invoke('shops:getLatestSnapshot', shopId, sampleLimit)
  },
  productMan: {
    publishDrafts: (
      profileId: number,
      rowKeys: string[],
      options?: { pushToHub?: boolean; syncAfter?: boolean; delayMs?: number }
    ) => ipcRenderer.invoke('productMan:publishDrafts', profileId, rowKeys, options),
    deleteDrafts: (
      profileId: number,
      rowKeys: string[],
      options?: { pushToHub?: boolean; syncAfter?: boolean; delayMs?: number }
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
    pickVideoFolder: (defaultPath?: string) =>
      ipcRenderer.invoke('productMan:pickVideoFolder', defaultPath),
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
    openSubaccount: (profileId: number) => ipcRenderer.invoke('browser:openSubaccount', profileId),
    openPortalShop: (profileId: number) => ipcRenderer.invoke('browser:openPortalShop', profileId),
    openUrl: (profileId: number, url: string) => ipcRenderer.invoke('browser:openUrl', profileId, url),
    listTabs: () => ipcRenderer.invoke('browser:listTabs'),
    activateTab: (tabId: string) => ipcRenderer.invoke('browser:activateTab', tabId),
    closeTab: (tabId: string) => ipcRenderer.invoke('browser:closeTab', tabId),
    navigate: (tabId: string, url: string) => ipcRenderer.invoke('browser:navigate', tabId, url),
    goBack: (tabId: string) => ipcRenderer.invoke('browser:goBack', tabId),
    goForward: (tabId: string) => ipcRenderer.invoke('browser:goForward', tabId),
    reload: (tabId: string) => ipcRenderer.invoke('browser:reload', tabId),
    toggleDevTools: (tabId: string) => ipcRenderer.invoke('browser:toggleDevTools', tabId),
    setViewportBounds: (bounds: ViewportBounds) => ipcRenderer.invoke('browser:setViewportBounds', bounds),
    setOverlayVisible: (visible: boolean) => ipcRenderer.invoke('browser:setOverlayVisible', visible)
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
      options?: { pushToHub?: boolean; includeExtraLists?: boolean; delayMs?: number }
    ) => ipcRenderer.invoke('flows:syncSelectedShops', profileId, rowKeys, options),
    stopActiveFlow: (slot) => ipcRenderer.invoke('flows:stopActiveFlow', slot),
    getProgress: () => ipcRenderer.invoke('flows:getProgress')
  },
  orders: {
    startCheck: (input: OrdersCheckRunInput) => ipcRenderer.invoke('orders:startCheck', input),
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
    pushToGsheet: (input?: OrdersPushToGsheetInput) =>
      ipcRenderer.invoke('orders:pushToGsheet', input),
    resetGsheetFlags: (input?: OrdersResetGsheetFlagsInput) =>
      ipcRenderer.invoke('orders:resetGsheetFlags', input),
    syncPickupAlerts: (profileId: number) =>
      ipcRenderer.invoke('orders:syncPickupAlerts', profileId),
    getDashboardStats: (input: OrdersDashboardStatsInput) =>
      ipcRenderer.invoke('orders:getDashboardStats', input),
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
    listProfiles: () => ipcRenderer.invoke('mkt:listProfiles'),
    importProfiles: () => ipcRenderer.invoke('mkt:importProfiles'),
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
    getRunStatus: () => ipcRenderer.invoke('harvest:getRunStatus')
  },
  events: {
    onTabsChanged: (cb: (payload: { tabs: TabStateDto[]; activeTabId: string | null }) => void) =>
      subscribe('event:tabsChanged', cb),
    onLog: (cb: (entry: FlowLogEntry) => void) => subscribe('event:log', cb),
    onProgress: (cb: (state: FlowProgressState) => void) => subscribe('event:progress', cb),
    onShopsChanged: (cb: (profileId: number) => void) => subscribe('event:shopsChanged', cb),
    onSidecarStatus: (
      cb: (status: { connected: boolean; lastError: string | null; info: SidecarPingResultDto | null }) => void
    ) => subscribe('event:sidecarStatus', cb),
    onMktStatusChanged: (cb: (status: MktRunStatusDto) => void) =>
      subscribe('event:mktStatusChanged', cb),
    onMktLog: (cb: (entry: FlowLogEntry) => void) => subscribe('event:mktLog', cb),
    onHarvestStatusChanged: (cb: (status: HarvestRunStatusDto) => void) =>
      subscribe('event:harvestStatusChanged', cb),
    onHarvestLog: (cb: (entry: FlowLogEntry) => void) => subscribe('event:harvestLog', cb),
    onOrdersAutoLoopStatus: (cb: (status: OrdersAutoLoopStatusDto) => void) =>
      subscribe('event:ordersAutoLoopStatus', cb),
    onPmAutoDeleteStatus: (cb: (status: PmAutoDeleteWorkerStatusDto) => void) =>
      subscribe('event:pmAutoDeleteStatus', cb)
  }
};

contextBridge.exposeInMainWorld('shopeeApp', api);
