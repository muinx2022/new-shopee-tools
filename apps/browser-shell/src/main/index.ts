import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, ipcMain, Notification, screen, session, shell } from 'electron';
import type {
  AddManualShopInput,
  AppUpdateStatusDto,
  BrowserProfileDto,
  BrowserStopAndCloseResultDto,
  BrowserWindowStateDto,
  ClearProfileCookiesResultDto,
  CreateDeleteRequestInput,
  DeleteLiveRunResultDto,
  ExportGridXlsxRequestDto,
  FlowActionResult,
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
  HarvestSwitchErrorAccountInput,
  HarvestSwitchErrorAccountResultDto,
  HarvestSaveCheckedOkResultDto,
  HarvestSaveProxyPoolInput,
  HarvestScanWorkbookInput,
  HarvestSettingsDto,
  HarvestTestProxiesInput,
  LogLevel,
  MktGlobalSettingsDto,
  MktListShopResultsByDayInput,
  MktResetProgressInput,
  MktRunInput,
  MktRunStatusDto,
  MktSaveConfigInput,
  OrdersAutoLoopSettingsDto,
  OrdersAutoLoopStatusDto,
  OrdersCheckRunInput,
  OrdersCheckRunStatusDto,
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
  OrdersRedownloadSlipResultDto,
  OrdersResetGsheetFlagsInput,
  OrdersSaveGsheetConfigInput,
  OrdersSaveNotifyConfigInput,
  OrdersSaveProfileSettingsInput,
  OrdersStatsInput,
  OrdersSyncDirectoryInput,
  OrdersTestNotifyWebhookInput,
  PmAttachVideoRunInput,
  PmAttachVideoRunStatusDto,
  PmAutoDeleteWorkerStatusDto,
  PmAutoUploadRunInput,
  PmAutoUploadRunStatusDto,
  PmExportSettingsDto,
  PmLiveVideoClearHistoryInput,
  PmLiveVideoScanFolderInput,
  PmLiveVideoUploadRunInput,
  PmLiveVideoUploadRunStatusDto,
  PmPriceAuctionRunInput,
  PmPriceAuctionRunStatusDto,
  PmProfileRowKeysJobInput,
  PmSaveShopExportConfigInput,
  PmStartExportInput,
  ProfileLaneSessionDto,
  ProfileSessionInfoDto,
  SaveAppUpdateConfigInput,
  SaveHubConfigInput,
  SaveProfileInput,
  FlowSlot,
  ProfileLane,
  TabAttention,
  TabStateDto,
  ViewportBounds
} from '@new-shopee-tools/shared-contracts';
import { AppUpdaterService } from './app-updater';
import { applyShopeeChromiumFlags, buildCleanChromeUserAgent } from './chromium-flags';
import { FileLogger } from './file-logger';
import {
  FlowCoordinator,
  normalizeSubaccountUser,
  slotToModuleLane,
  type FlowRunHandle
} from './flow-coordinator';
import { parseProxyUrl } from './proxy-utils';
import { SessionManager, toRuntimeProfile } from './session-manager';
import { LiveVideoUploadHistoryStore } from './live-video-history';
import { SidecarClient } from './sidecar-client';
import { TabManager } from './tab-manager';
import { gotoSellerCentreFromSubaccount, openShopFromPicker, readShopListFromPicker } from './flows/shop-picker-flow';
import { syncMultipleShopsSequential, syncShopProductsReadOnly } from './flows/seller-sync-runner';
import { runProductManDraftActionBatch } from './flows/product-man-draft-flow';
import {
  createIdleAutoUploadStatus,
  runAutoUploadMultiShop
} from './flows/product-man-upload-flow';
import {
  createIdleAttachVideoStatus,
  runAttachVideoMultiShop
} from './flows/product-man-video-flow';
import {
  createIdleLiveVideoUploadStatus,
  runLiveVideoUploadMultiShop,
  scanLiveVideoFolder
} from './flows/product-man-live-video-flow';
import {
  createIdlePriceAuctionStatus,
  runPriceAuctionMultiShop
} from './flows/product-man-price-auction-flow';
import {
  normalizeAttachVideoJobs,
  normalizeAutoUploadJobs,
  normalizeLiveVideoJobs,
  normalizeLiveVideoParallelCount,
  normalizePriceAuctionJobs,
  normalizePriceAuctionParallelCount,
  normalizeRowKeysJobs,
  runSequentialAttachVideoProfiles,
  runSequentialAutoUploadProfiles,
  runSequentialDraftActionProfiles,
  runSequentialLiveVideoProfiles,
  runSequentialPriceAuctionProfiles,
  runSequentialSyncProfiles
} from './flows/product-man-multi-profile-runner';
import {
  createIdleOrdersCheckStatus,
  resolveTargetShopRowKeysForProfile,
  runCheckOrdersParallelProfiles,
  runOrdersCheckElectron,
  validateOrdersCheckPreRunConfig
} from './flows/orders-check-flow';
import {
  createIdleMktRunStatus,
  loaiToProgramKind,
  runMarketingFlow
} from './flows/marketing-flow';
import {
  classifyCdn,
  detectImageType,
  IMAGE_LIMITS
} from './flows/harvest-pdp-core';
import {
  copyShopeeCookiesBetweenPartitions,
  ensureBuyerLoggedIn,
  getBuyerSessionStatus,
  hasBuyerSessionCookie,
  injectBuyerSpcFCookie,
  injectLegacyShopeeCookies,
  pageProbeBuyerLoginForm,
  SHOPEE_BUYER_HOME_URL,
  SHOPEE_BUYER_LOGIN_URL,
  toHarvestBuyerRuntimeProfile,
  type EnsureBuyerLoggedInDeps
} from './flows/harvest-buyer-auth';
import {
  createIdleHarvestCheckStatus,
  runHarvestCheckAccountFlow
} from './flows/harvest-check-account-flow';
import {
  attachCdpPdpCapture,
  createIdleHarvestRunStatus,
  runHarvestScrapeFlow,
  type HarvestTabImageFetchResult
} from './flows/harvest-scrape-flow';
import {
  detachTrustedDebugger,
  ensureTrustedDebugger,
  trustedClearFocusedInput,
  trustedClick,
  trustedPressKey,
  trustedTypeText
} from './trusted-input';
import {
  createWebContentsPrepareTabOps,
  redownloadSlipForOrder
} from './flows/orders-prepare-flow';
import {
  runDeleteLiveForShop,
  runReconfirmDeleteLiveForShop
} from './flows/product-man-delete-live-flow';
import { closeOrReturnShopTab } from './flows/flow-common';
import { execPageFn, pageIsLoginForm } from './flows/page-scripts';
import {
  ensureShopListTab,
  getSellerReturnUrl,
  openAndOptionallyReadShopList,
  SUBACCOUNT_URL,
  SubaccountAutoSsoCoordinator,
  type ShopListEntryIo
} from './flows/subaccount-entry-flow';
import {
  attemptSellerAutoLogin,
  classifySellerLoginState,
  createEmptySellerLoginProbe,
  HOTMAIL_URL,
  isHotmailRelatedUrl,
  pageProbeSellerLoginState,
  VerifyCodeHotmailWatcher,
  type SellerAutoLoginResult
} from './flows/seller-auto-login';
import { readShopInfoOnly } from './flows/seller-sync-runner';
import { classifyShopeeTabAlert, isBanhangUrl, isShopPickerUrl } from './shopee-url-classifier';
import {
  buildRendererLoadTarget,
  MIN_BROWSER_WINDOW_HEIGHT,
  MIN_BROWSER_WINDOW_WIDTH,
  MIN_MAIN_WINDOW_HEIGHT,
  MIN_MAIN_WINDOW_WIDTH,
  resolveInitialBrowserWindowBounds,
  resolveInitialMainWindowBounds,
  shouldAutoRevealBrowserOnAttention,
  shouldInterceptBrowserWindowClose,
  shouldStealBrowserFocusOnAttention,
  type AppWindowKind
} from './window-routing';
import {
  WINDOWS_APP_USER_MODEL_ID,
  applyWindowsTaskbarAppDetails,
  buildWindowsAppDetails,
  syncUnpackedWindowsShortcuts
} from './windows-taskbar';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Bắt buộc áp dụng cờ Chromium an toàn TRƯỚC app.whenReady()
applyShopeeChromiumFlags(app);
if (process.platform === 'win32') {
  app.setAppUserModelId(WINDOWS_APP_USER_MODEL_ID);
}

function resolveAppIconPath(): string | undefined {
  const candidates = [
    ...(process.resourcesPath ? [resolve(process.resourcesPath, 'new-shopee-tools.ico')] : []),
    resolve(__dirname, '../../../../assets/new-shopee-tools.ico'),
    resolve(__dirname, '../../../assets/new-shopee-tools.ico'),
    resolve(process.cwd(), 'assets/new-shopee-tools.ico')
  ];
  return candidates.find((p) => existsSync(p));
}

const isSmokeTest = process.argv.includes('--smoke-test');
let smokeUserDataDir: string | null = null;
if (isSmokeTest) {
  // Cô lập userData trước app.whenReady() để --smoke-test không đụng phiên app đang chạy của người dùng
  smokeUserDataDir = mkdtempSync(join(tmpdir(), 'nst-smoke-userdata-'));
  app.setPath('userData', smokeUserDataDir);
}

const shouldAbortAsSecondInstance = (() => {
  if (isSmokeTest) return false;
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.exit(0);
    return true;
  }
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
    }
  });
  return false;
})();

let mainWindow: BrowserWindow | null = null;
let browserWindow: BrowserWindow | null = null;
let browserWindowDockedOnce = false;
let splashWindow: BrowserWindow | null = null;
let isAppQuitting = false;
let sidecarClient: SidecarClient | null = null;
let appUpdater: AppUpdaterService | null = null;
let sessionManager: SessionManager | null = null;
let tabManager: TabManager | null = null;
let verifyCodeHotmailWatcher: VerifyCodeHotmailWatcher | null = null;
const openingHotmailKeys = new Set<string>();
const flowCoordinator = new FlowCoordinator();
const suppressLoginAttentionCounts = new Map<string, number>();
const autoSsoCoordinator = new SubaccountAutoSsoCoordinator();
let loginHandlerRegistered = false;
const IDLE_XEM_PROGRESS_BASE: Omit<
  FlowProgressState,
  'activeSlots' | 'busyProfileIds' | 'busyModuleProfiles'
> = {
  running: false,
  action: null,
  profileId: null,
  message: 'Sẵn sàng'
};
let activeXemProfileId: number | null = null;
let pendingXemResetAfterStop = false;
let xemProgressBase: Omit<
  FlowProgressState,
  'activeSlots' | 'busyProfileIds' | 'busyModuleProfiles'
> = { ...IDLE_XEM_PROGRESS_BASE };
function buildFullProgress(): FlowProgressState {
  return {
    ...xemProgressBase,
    activeSlots: flowCoordinator.getActiveSlots(),
    busyProfileIds: flowCoordinator.getActiveProfileIds(),
    busyModuleProfiles: flowCoordinator.getBusyProfileIdsByModule()
  };
}
let currentProgress: FlowProgressState = buildFullProgress();
let autoUploadStatus: PmAutoUploadRunStatusDto = createIdleAutoUploadStatus();
let attachVideoStatus: PmAttachVideoRunStatusDto = createIdleAttachVideoStatus();
let liveVideoUploadStatus: PmLiveVideoUploadRunStatusDto = createIdleLiveVideoUploadStatus();
let priceAuctionStatus: PmPriceAuctionRunStatusDto = createIdlePriceAuctionStatus();
let liveVideoHistoryStore: LiveVideoUploadHistoryStore | null = null;
function getLiveVideoHistoryStore(): LiveVideoUploadHistoryStore {
  if (!liveVideoHistoryStore) {
    liveVideoHistoryStore = new LiveVideoUploadHistoryStore(
      join(app.getPath('userData'), 'live-video-upload-history.json')
    );
  }
  return liveVideoHistoryStore;
}
let ordersCheckStatus: OrdersCheckRunStatusDto = createIdleOrdersCheckStatus();
let mktRunStatus: MktRunStatusDto = createIdleMktRunStatus();
let mktSchedulerTimer: NodeJS.Timeout | null = null;
let mktSchedulerTickRunning = false;
let mktSchedulerEpoch = 0;
let mktDeferredForPmLogged = false;
let fileLoggerInstance: FileLogger | null = null;

function getFileLogger(): FileLogger | null {
  if (isSmokeTest) return null;
  if (!fileLoggerInstance) {
    try {
      fileLoggerInstance = new FileLogger(join(app.getPath('userData'), 'logs'));
    } catch {
      return null;
    }
  }
  return fileLoggerInstance;
}

function isForegroundProductManFlowBusy(): boolean {
  return (
    flowCoordinator.isLaneBusy('xem_live_video') ||
    flowCoordinator.isLaneBusy('xem_upload') ||
    flowCoordinator.isLaneBusy('xem_video') ||
    flowCoordinator.isLaneBusy('xem_price_auction')
  );
}

function canStealFocusForAttention(tab: TabStateDto, attention: 'verify' | 'login'): boolean {
  const profileAction = flowCoordinator.getActionForProfile(tab.profileId, tab.lane);
  const suppressKey = loginAttentionSuppressKey(tab.profileId, tab.lane);
  const isLoginAttentionSuppressed = (suppressLoginAttentionCounts.get(suppressKey) ?? 0) > 0;
  return shouldStealBrowserFocusOnAttention({
    attention,
    isLoginAttentionSuppressed,
    profileAction,
    lane: tab.lane,
    isHarvestLaneBusy: flowCoordinator.isLaneBusy('harvest'),
    profileId: tab.profileId,
    foregroundAutomationBusy: isForegroundProductManFlowBusy(),
    foregroundAutomationModuleLane: 'xem'
  });
}
const mktAutoPausedByProfile = new Map<number, { dayKey: string; reason: 'login' | 'verify' }>();

function getLocalDayKey(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function normalizeProfileIds(ids: readonly number[] | undefined | null): number[] {
  if (!ids || ids.length === 0) return [];
  const seen = new Set<number>();
  for (const raw of ids) {
    const n = Math.floor(Number(raw));
    if (Number.isFinite(n) && n > 0) seen.add(n);
  }
  return Array.from(seen).sort((a, b) => a - b);
}
let harvestRunStatus: HarvestRunStatusDto = createIdleHarvestRunStatus();
let activeHarvestEvictAccount: ((accountId: number, reason: string) => boolean) | null = null;
let harvestCheckStatus: HarvestCheckRunStatusDto = createIdleHarvestCheckStatus();
let ordersAutoLoopTimer: NodeJS.Timeout | null = null;
let ordersAutoLoopTickRunning = false;
let ordersAutoLoopEpoch = 0;
let lastOrdersAutoLoopRunMs = 0;
let ordersAutoLoopStatus: OrdersAutoLoopStatusDto = {
  enabled: false,
  running: false,
  lastRunAt: null,
  nextRunAt: null,
  lastCommandText: null,
  lastError: null
};
let pmAutoDeleteTimer: NodeJS.Timeout | null = null;
let pmAutoDeleteTickRunning = false;
let pmAutoDeleteEpoch = 0;
let pmAutoDeleteStatus: PmAutoDeleteWorkerStatusDto = {
  enabled: false,
  running: false,
  lastCheckAt: null,
  lastSummary: null,
  processedCount: 0
};

function isSubaccountBusyByProductMan(subaccountUser: string | null): boolean {
  return flowCoordinator.isSubaccountBusyInSlots(
    ['xem', 'xem_upload', 'xem_video', 'xem_live_video', 'xem_price_auction'],
    subaccountUser
  );
}

function setOrdersAutoLoopStatus(next: OrdersAutoLoopStatusDto): void {
  ordersAutoLoopStatus = next;
  sendToRenderer('event:ordersAutoLoopStatus', next);
}

function setPmAutoDeleteStatus(next: PmAutoDeleteWorkerStatusDto): void {
  pmAutoDeleteStatus = next;
  sendToRenderer('event:pmAutoDeleteStatus', next);
}

async function resolveProfileSubaccounts(profileIds: number[]): Promise<string[]> {
  if (profileIds.length === 0 || !sidecarClient?.getStatus().connected) return [];
  try {
    const idSet = new Set(profileIds);
    const profiles = await sidecarClient.listProfiles();
    return profiles
      .filter((p) => idSet.has(p.id) && p.subaccountUser)
      .map((p) => p.subaccountUser as string);
  } catch {
    return [];
  }
}

async function execMarketingFnInWebContents(
  wc: Electron.WebContents,
  func: (...args: unknown[]) => unknown,
  args: unknown[]
): Promise<unknown> {
  if (wc.isDestroyed()) {
    throw new Error('Tab đã đóng');
  }
  const installHelpersScript = `(() => {
    if (typeof window._na !== "function") {
      window._na = function (s) {
        const nf = (s || "").replace(/\\s+/g, " ").trim().toLowerCase().normalize("NFD");
        let out = "";
        for (const ch of nf) {
          const c = ch.charCodeAt(0);
          if (c >= 0x300 && c <= 0x36f) continue;
          out += ch === "đ" ? "d" : ch;
        }
        return out;
      };
    }
    if (typeof window._provCore !== "function") {
      window._provCore = function (p) {
        let s = window._na(p);
        const prefixes = ["thanh pho ", "tinh ", "tp.", "tp "];
        for (const pre of prefixes) {
          if (s.indexOf(pre) === 0) { s = s.substring(pre.length).trim(); break; }
        }
        return s;
      };
    }
  })();`;
  await wc.executeJavaScript(installHelpersScript, true).catch(() => undefined);
  const serializedArgs = JSON.stringify(args ?? []);
  const script = `(() => {
    const __fn = ${func.toString()};
    return __fn.apply(null, ${serializedArgs});
  })()`;
  return wc.executeJavaScript(script, true);
}

function sendToRenderer(channel: string, payload: unknown): void {
  for (const win of [mainWindow, browserWindow]) {
    if (!win || win.isDestroyed()) continue;
    const wc = win.webContents;
    if (!wc.isDestroyed()) {
      wc.send(channel, payload);
    }
  }
}

function getBrowserWindowState(): BrowserWindowStateDto {
  if (!browserWindow || browserWindow.isDestroyed()) {
    return { visible: false, focused: false, minimized: false };
  }
  return {
    visible: browserWindow.isVisible(),
    focused: browserWindow.isFocused(),
    minimized: browserWindow.isMinimized()
  };
}

function broadcastBrowserWindowState(): BrowserWindowStateDto {
  const state = getBrowserWindowState();
  sendToRenderer('event:browserWindowState', state);
  return state;
}

function revealBrowserWindow(opts?: { focus?: boolean }): BrowserWindowStateDto {
  if (!browserWindow || browserWindow.isDestroyed()) {
    return broadcastBrowserWindowState();
  }
  if (browserWindow.isMinimized()) {
    browserWindow.restore();
  }
  let appliedDockBounds: { x: number; y: number; width: number; height: number } | null = null;
  if (!browserWindowDockedOnce) {
    browserWindowDockedOnce = true;
    if (browserWindow.isMaximized()) {
      browserWindow.unmaximize();
    }
    const targetDisplay =
      mainWindow && !mainWindow.isDestroyed()
        ? screen.getDisplayMatching(mainWindow.getBounds())
        : screen.getPrimaryDisplay();
    const dockBounds = resolveInitialBrowserWindowBounds(targetDisplay?.workArea);
    if (dockBounds.x !== undefined && dockBounds.y !== undefined) {
      appliedDockBounds = {
        x: dockBounds.x,
        y: dockBounds.y,
        width: dockBounds.width,
        height: dockBounds.height
      };
      browserWindow.setMinimumSize(
        Math.min(MIN_BROWSER_WINDOW_WIDTH, appliedDockBounds.width),
        Math.min(MIN_BROWSER_WINDOW_HEIGHT, appliedDockBounds.height)
      );
      browserWindow.setBounds(appliedDockBounds);
    }
  }
  if (opts?.focus === false) {
    if (!browserWindow.isVisible()) {
      browserWindow.showInactive();
    }
  } else {
    if (!browserWindow.isVisible()) {
      browserWindow.show();
    }
    browserWindow.moveTop?.();
    if (!browserWindow.isAlwaysOnTop()) {
      try {
        browserWindow.setAlwaysOnTop(true);
        browserWindow.focus();
        browserWindow.setAlwaysOnTop(false);
      } catch {
        browserWindow.focus();
      }
    } else {
      browserWindow.focus();
    }
  }
  if (appliedDockBounds !== null) {
    const actual = browserWindow.getBounds();
    if (
      Math.abs(actual.x - appliedDockBounds.x) > 4 ||
      Math.abs(actual.y - appliedDockBounds.y) > 4 ||
      Math.abs(actual.width - appliedDockBounds.width) > 4 ||
      Math.abs(actual.height - appliedDockBounds.height) > 4
    ) {
      browserWindow.setBounds(appliedDockBounds);
    }
  }
  return broadcastBrowserWindowState();
}

function hideBrowserWindow(): BrowserWindowStateDto {
  if (browserWindow && !browserWindow.isDestroyed() && browserWindow.isVisible()) {
    browserWindow.hide();
  }
  return broadcastBrowserWindowState();
}

async function loadAppWindowContent(win: BrowserWindow, kind: AppWindowKind): Promise<void> {
  const target = buildRendererLoadTarget(process.env.ELECTRON_RENDERER_URL, kind);
  if (target.mode === 'url') {
    await win.loadURL(target.url);
  } else {
    await win.loadFile(
      join(__dirname, '../renderer/index.html'),
      target.query ? { query: target.query } : undefined
    );
  }
}

function emitLog(level: LogLevel, source: string, message: string): void {
  const entry: FlowLogEntry = {
    id: randomUUID(),
    ts: new Date().toISOString(),
    level,
    source,
    message
  };
  if (isSmokeTest) {
    console.log(`[${level.toUpperCase()}][${source}] ${message}`);
    return;
  }
  getFileLogger()?.write(entry);
  sendToRenderer('event:log', entry);
}

function broadcastCoordinatorSnapshot(): void {
  currentProgress = buildFullProgress();
  sendToRenderer('event:progress', currentProgress);
}

function setProgress(state: FlowProgressState): void {
  const {
    activeSlots: _activeSlots,
    busyProfileIds: _busyProfileIds,
    busyModuleProfiles: _busyModuleProfiles,
    ...base
  } = state;
  xemProgressBase = {
    ...base,
    profileId: base.profileId !== undefined ? base.profileId : activeXemProfileId
  };
  broadcastCoordinatorSnapshot();
}

function resetIdleXemProgress(
  profileId?: number | null,
  opts?: { force?: boolean }
): void {
  if (flowCoordinator.isLaneBusy('xem') || xemProgressBase.running) return;
  if (
    profileId !== undefined &&
    profileId !== null &&
    xemProgressBase.profileId !== undefined &&
    xemProgressBase.profileId !== null &&
    xemProgressBase.profileId !== profileId
  ) {
    return;
  }
  if (opts?.force || xemProgressBase.needsHuman) {
    xemProgressBase = { ...IDLE_XEM_PROGRESS_BASE };
    broadcastCoordinatorSnapshot();
  }
}

function emitMktLog(level: LogLevel, source: string, message: string): void {
  const entry: FlowLogEntry = {
    id: randomUUID(),
    ts: new Date().toISOString(),
    level,
    source,
    message
  };
  if (isSmokeTest) {
    console.log(`[${level.toUpperCase()}][${source}] ${message}`);
    return;
  }
  getFileLogger()?.write(entry);
  sendToRenderer('event:log', entry);
  sendToRenderer('event:mktLog', entry);
}

function setMktRunStatus(next: MktRunStatusDto): void {
  mktRunStatus = next;
  sendToRenderer('event:mktStatusChanged', next);
}

function emitHarvestLog(level: LogLevel, source: string, message: string): void {
  const entry: FlowLogEntry = {
    id: randomUUID(),
    ts: new Date().toISOString(),
    level,
    source,
    message
  };
  if (isSmokeTest) {
    console.log(`[${level.toUpperCase()}][${source}] ${message}`);
    return;
  }
  getFileLogger()?.write(entry);
  sendToRenderer('event:log', entry);
  sendToRenderer('event:harvestLog', entry);
}

function setHarvestRunStatus(next: HarvestRunStatusDto): void {
  harvestRunStatus = next;
  sendToRenderer('event:harvestStatusChanged', next);
}

function emitHarvestCheckLog(level: LogLevel, source: string, message: string): void {
  const entry: FlowLogEntry = {
    id: randomUUID(),
    ts: new Date().toISOString(),
    level,
    source,
    message
  };
  if (isSmokeTest) {
    console.log(`[${level.toUpperCase()}][${source}] ${message}`);
    return;
  }
  getFileLogger()?.write(entry);
  sendToRenderer('event:log', entry);
  sendToRenderer('event:harvestCheckLog', entry);
}

function setHarvestCheckStatus(next: HarvestCheckRunStatusDto): void {
  harvestCheckStatus = next;
  sendToRenderer('event:harvestCheckStatusChanged', next);
}

function createBuyerLoginDeps(tabId: string): EnsureBuyerLoggedInDeps {
  return {
    hasSessionCookie: hasBuyerSessionCookie,
    injectSpcF: injectBuyerSpcFCookie,
    navigate: async (url) => {
      const wc = tabManager!.getWebContents(tabId);
      if (!wc || wc.isDestroyed()) throw new Error('Tab đã đóng');
      try {
        await wc.loadURL(url);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes('ERR_ABORTED')) throw err;
      }
    },
    getUrl: async () =>
      tabManager!.getWebContents(tabId)?.getURL() ?? tabManager!.getTab(tabId)?.state.url ?? '',
    probePage: async () => {
      const wc = tabManager!.getWebContents(tabId);
      if (!wc || wc.isDestroyed()) {
        return { hasForm: false, userRect: null, passRect: null, submitRect: null, alertText: '' };
      }
      return execPageFn(wc, pageProbeBuyerLoginForm).catch(() => ({
        hasForm: false,
        userRect: null,
        passRect: null,
        submitRect: null,
        alertText: ''
      }));
    },
    clickAt: async (x, y) => {
      const wc = tabManager!.getWebContents(tabId);
      if (!wc || wc.isDestroyed()) throw new Error('Tab đã đóng');
      await trustedClick(wc, x, y);
    },
    clearFocusedInput: async () => {
      const wc = tabManager!.getWebContents(tabId);
      if (!wc || wc.isDestroyed()) throw new Error('Tab đã đóng');
      await trustedClearFocusedInput(wc);
    },
    typeText: async (text, sig) => {
      const wc = tabManager!.getWebContents(tabId);
      if (!wc || wc.isDestroyed()) throw new Error('Tab đã đóng');
      await trustedTypeText(wc, text, { signal: sig });
    },
    pressEnter: async () => {
      const wc = tabManager!.getWebContents(tabId);
      if (!wc || wc.isDestroyed()) throw new Error('Tab đã đóng');
      await trustedPressKey(wc, 'Enter');
    },
    onLog: (level, msg) => emitHarvestLog(level, 'harvest-auth', msg)
  };
}

function closeTabsForPartition(partitionKey: string): number {
  if (!tabManager) return 0;
  const targets = tabManager
    .listTabs()
    .tabs.filter((t) => t.partitionKey === partitionKey)
    .map((t) => t.id);
  for (const tid of targets) {
    tabManager.closeTab(tid);
  }
  return targets.length;
}

function closeTabWithFlowAbort(tabId: string): void {
  if (!tabManager) return;
  verifyCodeHotmailWatcher?.cancelTab(tabId);
  const closingTab = tabManager.getTab(tabId);
  const closingProfileId = closingTab?.profile.id ?? null;
  const closingLane = closingTab?.state.lane ?? null;
  tabManager.closeTab(tabId);
  if (
    closingProfileId !== null &&
    closingLane !== null &&
    tabManager.getTabIdsForProfile(closingProfileId, closingLane).size === 0
  ) {
    autoSsoCoordinator.clearPending(closingProfileId, closingLane);
    if (flowCoordinator.abortProfile(closingProfileId, undefined, closingLane)) {
      emitLog(
        'warn',
        'browser',
        `Đã đóng hết tab của tài khoản #${closingProfileId} (${closingLane}) — tự động dừng luồng đang giữ mục này.`
      );
    }
    if (closingLane === 'xem') {
      resetIdleXemProgress(closingProfileId);
    }
  }
}

function closeAllBrowserTabs(): number {
  verifyCodeHotmailWatcher?.cancelAll();
  const ids = tabManager ? tabManager.listTabs().tabs.map((t) => t.id) : [];
  for (const id of ids) {
    closeTabWithFlowAbort(id);
  }
  return ids.length;
}

function stopAndCloseBrowserProcess(
  source: string,
  logMessage: string
): BrowserStopAndCloseResultDto {
  verifyCodeHotmailWatcher?.cancelAll();
  const stoppedFlows = stopLaneFlowCore('all', source, logMessage);
  const closedTabs = closeAllBrowserTabs();
  if (flowCoordinator.isLaneBusy('xem')) {
    pendingXemResetAfterStop = true;
  } else {
    resetIdleXemProgress(null, { force: true });
  }
  const windowState = hideBrowserWindow();
  if (!stoppedFlows && closedTabs > 0) {
    emitLog('info', source, `Đã đóng tiến trình trình duyệt (đóng ${closedTabs} tab).`);
  }
  return { stoppedFlows, closedTabs, windowState };
}

async function fetchCdnImageInWebContents(
  wc: Electron.WebContents,
  url: string
): Promise<HarvestTabImageFetchResult> {
  if (wc.isDestroyed()) {
    return { ok: false, kind: 'temp', reason: 'Tab đã đóng trước khi tải ảnh' };
  }
  const script = `(async (targetUrl, maxBytes, timeoutMs) => {
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);
    try {
      const res = await fetch(targetUrl, {
        method: 'GET',
        headers: { Accept: 'image/jpeg,image/png' },
        credentials: 'omit',
        signal: ctrl.signal
      });
      if (res.status !== 200) {
        try { await res.body?.cancel?.(); } catch {}
        return { ok: false, status: res.status, reason: 'HTTP ' + res.status };
      }
      const declared = Number(res.headers.get('content-length'));
      const hasDeclared = Number.isFinite(declared) && declared > 0;
      if (hasDeclared && declared > maxBytes) {
        try { await res.body?.cancel?.(); } catch {}
        return { ok: false, kind: 'tooLarge', status: 200, reason: 'Ảnh quá lớn (' + declared + ' byte > ' + maxBytes + ')' };
      }
      const reader = res.body && res.body.getReader ? res.body.getReader() : null;
      let bytes;
      if (!reader) {
        bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.length > maxBytes) {
          return { ok: false, kind: 'tooLarge', status: 200, reason: 'Ảnh quá lớn (' + bytes.length + ' byte > ' + maxBytes + ')' };
        }
      } else {
        const parts = [];
        let total = 0;
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          total += chunk.value.length;
          if (total > maxBytes) {
            try { await reader.cancel(); } catch {}
            return { ok: false, kind: 'tooLarge', status: 200, reason: 'Ảnh quá lớn (' + total + ' byte > ' + maxBytes + ')' };
          }
          parts.push(chunk.value);
        }
        bytes = new Uint8Array(total);
        let offset = 0;
        for (const p of parts) {
          bytes.set(p, offset);
          offset += p.length;
        }
      }
      if (hasDeclared && bytes.length !== declared) {
        return { ok: false, kind: 'temp', status: 200, reason: 'Tải dở ảnh (' + bytes.length + '/' + declared + ' byte)' };
      }
      let bin = '';
      const CHUNK = 0x8000;
      for (let i = 0; i < bytes.length; i += CHUNK) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
      }
      return { ok: true, status: 200, base64: btoa(bin), size: bytes.length };
    } catch (e) {
      if (timedOut || (e && e.name === 'AbortError')) {
        return { ok: false, kind: 'temp', status: 0, reason: 'CDN quá giờ chờ (' + Math.round(timeoutMs / 1000) + 's)' };
      }
      return { ok: false, kind: 'temp', status: 0, reason: String((e && e.message) || e) };
    } finally {
      clearTimeout(timer);
    }
  })(${JSON.stringify(url)}, ${IMAGE_LIMITS.maxBytes}, ${IMAGE_LIMITS.timeoutMs})`;

  let raw: {
    ok?: boolean;
    kind?: 'tooLarge' | 'temp';
    status?: number;
    base64?: string;
    size?: number;
    reason?: string;
  };
  try {
    raw = (await wc.executeJavaScript(script, true)) as typeof raw;
  } catch (err) {
    return {
      ok: false,
      kind: 'temp',
      reason: `Lỗi tải ảnh trong tab: ${err instanceof Error ? err.message : String(err)}`
    };
  }

  if (!raw?.ok) {
    if (raw?.kind === 'tooLarge') {
      return { ok: false, kind: 'tooLarge', reason: raw.reason || 'Ảnh quá lớn' };
    }
    if (typeof raw?.status === 'number' && raw.status > 0 && raw.status !== 200) {
      const cls = classifyCdn(raw.status);
      return {
        ok: false,
        kind: cls.kind === 'bad' ? 'gone' : 'temp',
        reason: cls.kind === 'ok' ? raw.reason || 'Lỗi tải ảnh' : cls.reason
      };
    }
    return { ok: false, kind: 'temp', reason: raw?.reason || 'Không tải được ảnh từ CDN' };
  }

  if (typeof raw.base64 !== 'string' || !raw.base64) {
    return { ok: false, kind: 'temp', reason: 'Dữ liệu ảnh base64 rỗng' };
  }

  const bytes = Buffer.from(raw.base64, 'base64');
  if (bytes.length > IMAGE_LIMITS.maxBytes) {
    return {
      ok: false,
      kind: 'tooLarge',
      reason: `Ảnh quá lớn (${bytes.length} byte > ${IMAGE_LIMITS.maxBytes})`
    };
  }
  const contentType = detectImageType(bytes);
  if (!contentType) {
    return {
      ok: false,
      kind: 'temp',
      reason: `CDN trả dữ liệu không phải ảnh (${bytes.length} byte)`
    };
  }

  return {
    ok: true,
    base64: raw.base64,
    contentType,
    size: bytes.length
  };
}

function stopLaneFlowCore(slot: FlowSlot | 'all', source: string, logMessage: string): boolean {
  if (slot === 'all' || slot === 'marketing') {
    mktSchedulerEpoch += 1;
  }
  if (slot === 'all' || slot === 'orders') {
    ordersAutoLoopEpoch += 1;
  }
  if (slot === 'all' || slot === 'xem') {
    pmAutoDeleteEpoch += 1;
  }
  if (slot === 'all') {
    autoSsoCoordinator.clearAllPending();
  } else if (slot === 'xem' || slot === 'orders' || slot === 'marketing' || slot === 'harvest') {
    autoSsoCoordinator.clearAllPending(slot);
  }
  let stoppedAny = false;
  if (slot === 'all') {
    stoppedAny = flowCoordinator.hasAnyRunning();
    flowCoordinator.abortAll();
  } else {
    stoppedAny = flowCoordinator.abortLane(slot);
  }
  const wasTickRunning =
    ((slot === 'all' || slot === 'marketing') && mktSchedulerTickRunning) ||
    ((slot === 'all' || slot === 'orders') && ordersAutoLoopTickRunning) ||
    ((slot === 'all' || slot === 'xem') && pmAutoDeleteTickRunning);
  stoppedAny = stoppedAny || wasTickRunning;
  if (stoppedAny) {
    emitLog('warn', source, logMessage);
  }
  if (slot === 'all' || slot === 'xem') {
    if (xemProgressBase.running) {
      xemProgressBase = {
        ...xemProgressBase,
        message: 'Đang dừng tác vụ...'
      };
    } else if (xemProgressBase.needsHuman) {
      xemProgressBase = { ...IDLE_XEM_PROGRESS_BASE };
    }
  }
  if ((slot === 'all' || slot === 'xem_upload') && autoUploadStatus.running) {
    autoUploadStatus = {
      ...autoUploadStatus,
      phaseText: 'Đang dừng Auto Upload...',
      message: 'Đang dừng Auto Upload...'
    };
  }
  if ((slot === 'all' || slot === 'xem_video') && attachVideoStatus.running) {
    attachVideoStatus = {
      ...attachVideoStatus,
      phaseText: 'Đang dừng Gắn video...',
      message: 'Đang dừng Gắn video...'
    };
  }
  if ((slot === 'all' || slot === 'xem_live_video') && liveVideoUploadStatus.running) {
    liveVideoUploadStatus = {
      ...liveVideoUploadStatus,
      phaseText: 'Đang dừng Upload Video (Live & Video)...',
      message: 'Đang dừng Upload Video (Live & Video)...'
    };
  }
  if ((slot === 'all' || slot === 'xem_price_auction') && priceAuctionStatus.running) {
    priceAuctionStatus = {
      ...priceAuctionStatus,
      phaseText: 'Đang dừng Tham gia Đấu Giá Rẻ Vô Địch...',
      message: 'Đang dừng Tham gia Đấu Giá Rẻ Vô Địch...'
    };
  }
  if ((slot === 'all' || slot === 'orders') && ordersCheckStatus.running) {
    ordersCheckStatus = {
      ...ordersCheckStatus,
      phaseText: 'Đang dừng kiểm tra đơn hàng...',
      message: 'Đang dừng kiểm tra đơn hàng...'
    };
  }
  if ((slot === 'all' || slot === 'marketing') && mktRunStatus.running) {
    setMktRunStatus({
      ...mktRunStatus,
      phaseText: 'Đang dừng Marketing...',
      message: 'Đang dừng Marketing...'
    });
  }
  if ((slot === 'all' || slot === 'harvest') && harvestRunStatus.running) {
    setHarvestRunStatus({
      ...harvestRunStatus,
      phaseText: 'Đang dừng Harvest...',
      message: 'Đang dừng Harvest...'
    });
  }
  if ((slot === 'all' || slot === 'harvest') && harvestCheckStatus.running) {
    setHarvestCheckStatus({
      ...harvestCheckStatus,
      phaseText: 'Đang dừng Check Acc...',
      message: 'Đang dừng Check Acc...'
    });
  }
  if (slot === 'all' || slot === 'xem_upload') {
    void sidecarClient?.pmCancelAutoUploadSession().catch(() => undefined);
  }
  broadcastCoordinatorSnapshot();
  return stoppedAny;
}

function ensureSidecar(): SidecarClient {
  if (!sidecarClient) {
    throw new Error('Sidecar chưa được khởi tạo');
  }
  return sidecarClient;
}

function ensureAppUpdater(): AppUpdaterService {
  if (!appUpdater) {
    throw new Error('Bộ cập nhật chưa được khởi tạo');
  }
  return appUpdater;
}

const VALID_PROFILE_LANES = new Set<ProfileLane>(['xem', 'orders', 'marketing', 'harvest']);
const ALL_PROFILE_LANES: readonly ProfileLane[] = ['xem', 'orders', 'marketing', 'harvest'];

function normalizeModuleLane(lane?: string | null): ProfileLane {
  return lane && VALID_PROFILE_LANES.has(lane as ProfileLane) ? (lane as ProfileLane) : 'xem';
}

async function getProfileById(profileId: number): Promise<BrowserProfileDto> {
  const profiles = await ensureSidecar().listProfiles();
  const found = profiles.find((p) => p.id === profileId);
  if (!found) {
    throw new Error(`Không tìm thấy hồ sơ id=${profileId}`);
  }
  return found;
}

async function getRuntimeProfileById(
  profileId: number,
  lane: ProfileLane
): Promise<BrowserProfileDto> {
  const profile = await getProfileById(profileId);
  return toRuntimeProfile(profile, lane);
}

function findExistingLoginTabForLane(
  profileId: number,
  moduleLane: ProfileLane
): { id: string; url: string } | null {
  if (!tabManager) return null;
  const found = tabManager.listTabs().tabs.find((t) => {
    if (t.profileId !== profileId || t.lane !== moduleLane || t.attentionRequired !== 'login') {
      return false;
    }
    try {
      const host = new URL(t.url).hostname.toLowerCase();
      return host === 'banhang.shopee.vn' || host === 'accounts.shopee.vn';
    } catch {
      return false;
    }
  });
  return found ? { id: found.id, url: found.url } : null;
}

async function openHotmailTabForProfile(profile: BrowserProfileDto): Promise<boolean> {
  if (!tabManager || profile.id <= 0 || profile.lane === 'harvest') {
    return false;
  }
  const key = `${profile.id}:${profile.lane}`;
  if (openingHotmailKeys.has(key)) {
    return false;
  }
  const alreadyOpen = tabManager
    .listTabs()
    .tabs.some(
      (t) =>
        t.profileId === profile.id &&
        t.lane === profile.lane &&
        isHotmailRelatedUrl(t.url)
    );
  if (alreadyOpen) {
    emitLog(
      'info',
      'auto-login',
      `[${profile.name}] Tab hộp thư Hotmail/Outlook đã mở sẵn — bỏ qua mở trùng.`
    );
    return false;
  }
  openingHotmailKeys.add(key);
  try {
    await tabManager.openTab(profile, HOTMAIL_URL, { activate: false, role: 'general' });
    emitLog(
      'info',
      'auto-login',
      `[${profile.name}] Cần nhập mã xác minh — đã mở sẵn tab hotmail.com để bạn đăng nhập mail và lấy mã.`
    );
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    emitLog('warn', 'auto-login', `[${profile.name}] Không mở được tab hotmail.com: ${msg}`);
    return false;
  } finally {
    openingHotmailKeys.delete(key);
  }
}

async function checkTabVerifyAndMaybeOpenHotmail(
  profile: BrowserProfileDto,
  tabId: string,
  urlOverride?: string
): Promise<void> {
  if (profile.id <= 0 || profile.lane === 'harvest') return;
  const wc = tabManager?.getWebContents(tabId);
  if (!wc || wc.isDestroyed()) return;
  const url = urlOverride ?? wc.getURL();
  if (url.toLowerCase().includes('/verify/traffic')) return;

  const probe = await execPageFn(wc, pageProbeSellerLoginState).catch(() =>
    createEmptySellerLoginProbe()
  );
  const state = classifySellerLoginState(url, probe, profile.loginType);
  if (state === 'needs_verify_code') {
    tabManager?.setTabAttention(tabId, 'verify');
    await openHotmailTabForProfile(profile);
    verifyCodeHotmailWatcher?.cancelTab(tabId);
  } else if (
    state === 'needs_captcha' ||
    state === 'login_form' ||
    classifyShopeeTabAlert(url) !== null
  ) {
    verifyCodeHotmailWatcher?.watchTab(profile, tabId);
  }
}

async function runSellerAutoLoginOnTab(
  profile: BrowserProfileDto,
  tabId: string,
  signal?: AbortSignal
): Promise<SellerAutoLoginResult> {
  const res = await attemptSellerAutoLogin({
    profile,
    signal,
    deps: {
      getUrl: async () =>
        tabManager?.getWebContents(tabId)?.getURL() ?? tabManager?.getTab(tabId)?.state.url ?? '',
      probePage: async () => {
        const wc = tabManager?.getWebContents(tabId);
        if (!wc || wc.isDestroyed()) return createEmptySellerLoginProbe();
        return execPageFn(wc, pageProbeSellerLoginState).catch(() =>
          createEmptySellerLoginProbe()
        );
      },
      clickAt: async (x, y) => {
        const wc = tabManager?.getWebContents(tabId);
        if (!wc || wc.isDestroyed()) throw new Error('Tab đã đóng');
        await trustedClick(wc, x, y);
      },
      clearFocusedInput: async () => {
        const wc = tabManager?.getWebContents(tabId);
        if (!wc || wc.isDestroyed()) throw new Error('Tab đã đóng');
        await trustedClearFocusedInput(wc);
      },
      typeText: async (text, sig) => {
        const wc = tabManager?.getWebContents(tabId);
        if (!wc || wc.isDestroyed()) throw new Error('Tab đã đóng');
        await trustedTypeText(wc, text, { signal: sig });
      },
      pressEnter: async () => {
        const wc = tabManager?.getWebContents(tabId);
        if (!wc || wc.isDestroyed()) throw new Error('Tab đã đóng');
        await trustedPressKey(wc, 'Enter');
      },
      detachDebugger: () => {
        const wc = tabManager?.getWebContents(tabId);
        if (wc) detachTrustedDebugger(wc, { force: true });
      },
      openHotmail: () => openHotmailTabForProfile(profile),
      onLog: emitLog
    }
  });

  if (res.outcome === 'needs_verify_code') {
    tabManager?.setTabAttention(tabId, 'verify');
    tabManager?.activateTab(tabId, { force: true });
    revealBrowserWindow({ focus: true });
  } else if (res.outcome === 'needs_captcha') {
    tabManager?.setTabAttention(tabId, 'verify');
    tabManager?.activateTab(tabId, { force: true });
    revealBrowserWindow({ focus: true });
    verifyCodeHotmailWatcher?.watchTab(profile, tabId);
  } else if (
    res.outcome === 'skipped_no_password' ||
    res.outcome === 'skipped_no_username' ||
    res.outcome === 'wrong_credentials' ||
    res.outcome === 'account_locked' ||
    res.outcome === 'form_not_found' ||
    res.outcome === 'timeout'
  ) {
    tabManager?.setTabAttention(tabId, 'login');
    tabManager?.activateTab(tabId, { force: true });
    verifyCodeHotmailWatcher?.watchTab(profile, tabId);
  }

  return res;
}

function flowDeps() {
  return {
    sidecar: ensureSidecar(),
    sessionManager: sessionManager!,
    tabManager: tabManager!,
    onLog: emitLog,
    onShopsChanged: (profileId: number) => sendToRenderer('event:shopsChanged', profileId),
    autoLoginOnTab: runSellerAutoLoginOnTab,
    openHotmailForProfile: openHotmailTabForProfile,
    watchTabForVerifyCode: (p: BrowserProfileDto, tid: string) =>
      verifyCodeHotmailWatcher?.watchTab(p, tid),
    onNeedsHumanAttention: (_tid: string, attention: 'verify' | 'login') => {
      if (attention === 'verify') {
        revealBrowserWindow({ focus: true });
      }
    }
  };
}

function loginAttentionSuppressKey(profileId: number, lane: ProfileLane): string {
  return `${profileId}:${lane}`;
}

function createScopedLoginAttentionSuppressor(profileId: number, lane: ProfileLane) {
  const key = loginAttentionSuppressKey(profileId, lane);
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    suppressLoginAttentionCounts.set(key, (suppressLoginAttentionCounts.get(key) ?? 0) + 1);
    try {
      return await fn();
    } finally {
      const next = (suppressLoginAttentionCounts.get(key) ?? 1) - 1;
      if (next <= 0) {
        suppressLoginAttentionCounts.delete(key);
      } else {
        suppressLoginAttentionCounts.set(key, next);
      }
    }
  };
}

function formatHumanAbortMessage(reason: 'verify' | 'login'): string {
  return reason === 'verify'
    ? 'Cần xác minh thủ công (/verify) — tự động hoá đã tạm dừng.'
    : 'Cần đăng nhập thủ công — tự động hoá đã tạm dừng.';
}

function buildExportDefaultFilename(shopName: string, filterLabel: string, now = new Date()): string {
  const sanitize = (raw: string, fallback: string): string => {
    const cleaned = (raw ?? '')
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^[._-]+|[._-]+$/g, '');
    return cleaned || fallback;
  };
  const safeShop = sanitize(shopName, 'shop').slice(0, 60);
  const safeFilter = sanitize(filterLabel, 'tat-ca').slice(0, 40);
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  return `${safeShop}-${safeFilter}-${stamp}.xlsx`;
}

async function runExclusiveFlow<T extends FlowActionResult>(
  slot: FlowSlot,
  action: string,
  runner: (
    signal: AbortSignal,
    getAbortReason: () => 'verify' | 'login' | null,
    handle: FlowRunHandle
  ) => Promise<T>,
  profileIds?: number | readonly number[] | null
): Promise<T> {
  const normalizedProfileIds = Array.isArray(profileIds)
    ? profileIds.filter((id): id is number => typeof id === 'number' && Number.isFinite(id))
    : typeof profileIds === 'number' && Number.isFinite(profileIds)
      ? [profileIds]
      : [];
  const subaccountUsers = await resolveProfileSubaccounts(normalizedProfileIds);

  const started = flowCoordinator.tryStart({
    lane: slot,
    action,
    profileIds: normalizedProfileIds,
    subaccountUsers
  });
  if (!started.ok) {
    return {
      ok: false,
      message: started.message
    } as T;
  }

  const primaryProfileId = normalizedProfileIds.length > 1 ? null : (normalizedProfileIds[0] ?? null);
  const handle = started.handle;
  const getAbortReason = () => flowCoordinator.getAbortReason(handle);
  if (slot === 'xem') {
    pendingXemResetAfterStop = false;
    activeXemProfileId = primaryProfileId;
    setProgress({
      running: true,
      action,
      profileId: primaryProfileId,
      message: `Đang chạy ${action}...`
    });
  } else {
    broadcastCoordinatorSnapshot();
  }

  let pendingXemSettle: FlowProgressState | null = null;

  try {
    const result = await runner(handle.signal, getAbortReason, handle);
    const reason = getAbortReason();
    if (reason && !result.needsHuman) {
      const msg = formatHumanAbortMessage(reason);
      if (slot === 'xem') {
        pendingXemSettle = {
          running: false,
          action: null,
          profileId: primaryProfileId,
          needsHuman: true,
          message: msg
        };
      }
      return {
        ...result,
        ok: false,
        needsHuman: true,
        message: msg
      };
    }
    if (slot === 'xem') {
      pendingXemSettle = {
        running: false,
        action: null,
        profileId: primaryProfileId,
        needsHuman: result.needsHuman,
        message: result.message
      };
    }
    return result;
  } catch (err) {
    const reason = getAbortReason();
    if (reason) {
      const msg = formatHumanAbortMessage(reason);
      if (slot === 'xem') {
        pendingXemSettle = {
          running: false,
          action: null,
          profileId: primaryProfileId,
          needsHuman: true,
          message: msg
        };
      }
      return { ok: false, needsHuman: true, message: msg } as T;
    }
    const msg = err instanceof Error ? err.message : String(err);
    emitLog('error', action, msg);
    if (slot === 'xem') {
      pendingXemSettle = {
        running: false,
        action: null,
        profileId: primaryProfileId,
        needsHuman: undefined,
        message: msg
      };
    }
    return { ok: false, message: msg } as T;
  } finally {
    flowCoordinator.finish(handle);
    if (slot === 'xem') {
      activeXemProfileId = null;
      if (pendingXemResetAfterStop) {
        pendingXemResetAfterStop = false;
        setProgress({ ...IDLE_XEM_PROGRESS_BASE });
      } else if (pendingXemSettle) {
        setProgress(pendingXemSettle);
      } else {
        broadcastCoordinatorSnapshot();
      }
    } else {
      broadcastCoordinatorSnapshot();
    }
  }
}

async function runSmokeTest(): Promise<void> {
  const smokeDataDir = mkdtempSync(join(tmpdir(), 'nst-smoke-'));
  const smokeSidecar = new SidecarClient(
    {
      info: (s, m) => console.log(`[INFO][${s}] ${m}`),
      warn: (s, m) => console.warn(`[WARN][${s}] ${m}`),
      error: (s, m) => console.error(`[ERROR][${s}] ${m}`)
    },
    { dataDir: smokeDataDir }
  );

  let controlWin: BrowserWindow | null = null;
  let win: BrowserWindow | null = null;
  let smokeTabManager: TabManager | null = null;
  let server: Server | null = null;
  let cleanedUp = false;

  const cleanupSmoke = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    try {
      await smokeSidecar.stop();
    } catch {
      // ignore
    }
    try {
      if (server) {
        server.close();
        server = null;
      }
    } catch {
      // ignore
    }
    try {
      smokeTabManager?.destroyAll();
      if (win && !win.isDestroyed()) win.destroy();
      if (controlWin && !controlWin.isDestroyed()) controlWin.destroy();
    } catch {
      // ignore
    }
    try {
      rmSync(smokeDataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    try {
      if (smokeUserDataDir) {
        rmSync(smokeUserDataDir, { recursive: true, force: true });
        smokeUserDataDir = null;
      }
    } catch {
      // ignore
    }
  };

  const timeoutTimer = setTimeout(() => {
    console.error('SMOKE FAIL: Timeout sau 10s');
    void cleanupSmoke().finally(() => app.exit(1));
  }, 10_000);

  try {
    const ping = await smokeSidecar.start();
    if (!ping.ok) {
      throw new Error(`Sidecar ping trả ok=false: ${JSON.stringify(ping)}`);
    }

    const ses = session.fromPartition('persist:smoke', { cache: true });
    const rawUa = ses.getUserAgent() || app.userAgentFallback || '';
    const cleanUa = buildCleanChromeUserAgent(rawUa, app.getName());
    if (/Electron\//i.test(cleanUa)) {
      throw new Error(`Clean UA vẫn chứa token Electron/: ${cleanUa}`);
    }
    if (!/Chrome\/\d+/i.test(cleanUa)) {
      throw new Error(`Clean UA bị mất token Chrome/: ${cleanUa}`);
    }

    controlWin = new BrowserWindow({
      show: false,
      width: 1360,
      height: 880,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });

    win = new BrowserWindow({
      show: false,
      width: 1200,
      height: 800,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });

    const smokeSessionManager = new SessionManager({
      info: (s, m) => console.log(`[INFO][${s}] ${m}`),
      warn: (s, m) => console.warn(`[WARN][${s}] ${m}`)
    });
    smokeTabManager = new TabManager(win, smokeSessionManager, {
      onTabsChanged: () => undefined,
      onLog: (lvl, src, msg) => console.log(`[${lvl.toUpperCase()}][${src}] ${msg}`),
      onAttention: () => undefined
    });
    smokeTabManager.setViewportBounds({ x: 0, y: 0, width: 800, height: 600 });

    // Kiểm tra thực tế createWindow nhận nuôi popup about:blank -> URL con cùng session
    server = createServer((req, res) => {
      if (req.url === '/child') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><head><title>Smoke Child</title></head><body>child ok</body></html>');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>Smoke Opener</title></head><body>opener ok</body></html>');
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      server!.once('error', rejectListen);
      server!.listen(0, '127.0.0.1', () => resolveListen());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Không lấy được cổng loopback cho smoke test');
    }
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const smokeProfile: BrowserProfileDto = {
      id: 0,
      name: 'Smoke',
      lane: 'xem',
      loginType: 'subaccount',
      subaccountUser: null,
      proxyUrl: null,
      notes: null,
      partitionKey: 'persist:smoke',
      shopCount: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    const opener = await smokeTabManager.openTab(smokeProfile, `${baseUrl}/opener`, { activate: true });
    await smokeTabManager.waitForTabFinishLoad(opener.id, 5_000);

    const openerWc = smokeTabManager.getWebContents(opener.id);
    if (!openerWc) {
      throw new Error('Opener WebContents không sẵn sàng');
    }
    const effectiveUa = openerWc.getUserAgent();
    if (/Electron\//i.test(effectiveUa) || !/Chrome\/\d+/i.test(effectiveUa)) {
      throw new Error(`WebContents UA không hợp lệ: ${effectiveUa}`);
    }

    await openerWc.executeJavaScript(
      `const w = window.open('about:blank', '_blank'); if (w) { w.location.href = ${JSON.stringify(`${baseUrl}/child`)}; }`,
      true
    );

    const adoptDeadline = Date.now() + 5_000;
    let adoptedTabId: string | null = null;
    while (Date.now() < adoptDeadline) {
      const { tabs } = smokeTabManager.listTabs();
      const child = tabs.find((t) => t.id !== opener.id);
      if (child) {
        adoptedTabId = child.id;
        if (child.url.includes('/child') && !child.isLoading) break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    if (!adoptedTabId) {
      throw new Error('createWindow popup adoption thất bại: không có tab con nào được tạo');
    }
    const childWc = smokeTabManager.getWebContents(adoptedTabId);
    const sameSession = Boolean(childWc && childWc.session === openerWc.session);
    if (!sameSession) {
      throw new Error('Tab popup được nhận nuôi KHÔNG cùng session với tab mở');
    }
    const adoptedTabs = smokeTabManager.listTabs().tabs.filter((t) => t.id !== opener.id).length;

    clearTimeout(timeoutTimer);
    await cleanupSmoke();
    console.log(
      JSON.stringify({
        smoke: 'ok',
        sidecarVersion: ping.version,
        chromeToken: effectiveUa.match(/Chrome\/[\d.]+/)?.[0] ?? null,
        cleanUaLength: effectiveUa.length,
        adoptedTabs,
        sameSession
      })
    );
    app.exit(0);
  } catch (err) {
    clearTimeout(timeoutTimer);
    console.error('SMOKE FAIL:', err instanceof Error ? err.message : String(err));
    await cleanupSmoke();
    app.exit(1);
  }
}

function registerIpcHandlers(): void {
  ipcMain.handle('sidecar:ping', () => ensureSidecar().ping());
  ipcMain.handle('sidecar:getStatus', () => ensureSidecar().getStatus());

  ipcMain.handle('updater:getStatus', () => ensureAppUpdater().getStatus());
  ipcMain.handle('updater:getConfig', () => ensureAppUpdater().getConfig());
  ipcMain.handle('updater:saveConfig', (_e, input: SaveAppUpdateConfigInput) =>
    ensureAppUpdater().saveConfig(input)
  );
  ipcMain.handle('updater:checkForUpdates', (_e, opts?: { manual?: boolean }) =>
    ensureAppUpdater().checkForUpdates(opts)
  );
  ipcMain.handle('updater:downloadUpdate', () => ensureAppUpdater().downloadUpdate());
  ipcMain.handle('updater:installAndRestart', () => ensureAppUpdater().installAndRestart());

  ipcMain.handle('profiles:list', () => ensureSidecar().listProfiles());
  ipcMain.handle('profiles:save', async (_e, input: SaveProfileInput) => {
    const proxyCheck = parseProxyUrl(input.proxyUrl);
    if (!proxyCheck.ok) {
      throw new Error(proxyCheck.error);
    }
    const isEdit = Boolean(input.id);
    let oldProfile: BrowserProfileDto | undefined;
    if (isEdit && input.id) {
      const allProfiles = await ensureSidecar().listProfiles();
      oldProfile = allProfiles.find((p) => p.id === input.id);
      if (
        oldProfile &&
        oldProfile.loginType !== input.loginType &&
        flowCoordinator.getActiveProfileIds().includes(input.id)
      ) {
        throw new Error('Dừng tác vụ đang chạy của tài khoản này trước khi đổi kiểu đăng nhập.');
      }
    }

    const saved = await ensureSidecar().saveProfile({
      ...input,
      proxyUrl: input.proxyUrl?.trim() ? input.proxyUrl.trim() : null
    });
    if (sessionManager) {
      await Promise.all(
        ALL_PROFILE_LANES.map((lane) =>
          sessionManager!.applyProxyForProfile(toRuntimeProfile(saved, lane))
        )
      );
    }

    if (isEdit && oldProfile && oldProfile.loginType !== saved.loginType) {
      if (tabManager) {
        for (const tabId of tabManager.getTabIdsForProfile(saved.id)) {
          tabManager.closeTab(tabId);
        }
      }
      autoSsoCoordinator.clearPending(saved.id);
      resetIdleXemProgress(saved.id, { force: true });
      if (sessionManager) {
        await Promise.all(
          ALL_PROFILE_LANES.map((lane) =>
            sessionManager!.clearPartitionCookies(toRuntimeProfile(saved, lane).partitionKey)
          )
        );
      }
      emitLog(
        'info',
        'profile',
        `Đã đổi kiểu đăng nhập tài khoản "${saved.name}" (${oldProfile.loginType} → ${saved.loginType}) và xoá cookie các phiên để tránh lẫn đăng nhập.`
      );
    }

    if (isEdit) {
      tabManager?.updateProfileMetadata(saved);
      emitLog('info', 'profile', `Đã cập nhật tài khoản "${saved.name}".`);
    } else {
      emitLog('success', 'profile', `Đã tạo tài khoản "${saved.name}".`);
    }
    return saved;
  });
  ipcMain.handle('profiles:delete', async (_e, id: number) => {
    if (flowCoordinator.getActiveProfileIds().includes(id)) {
      throw new Error(`Hồ sơ #${id} đang chạy tác vụ tự động — hãy bấm Dừng trước khi xoá.`);
    }
    autoSsoCoordinator.clearPending(id);
    // Đóng mọi tab của hồ sơ trước khi xoá
    if (tabManager) {
      for (const tabId of tabManager.getTabIdsForProfile(id)) {
        tabManager.closeTab(tabId);
      }
    }
    resetIdleXemProgress(id, { force: true });
    const res = await ensureSidecar().deleteProfile(id);
    emitLog('info', 'profile', `Đã xoá hồ sơ #${id}.`);
    return res;
  });
  ipcMain.handle('profiles:getSessionInfo', async (_e, profileId: number): Promise<ProfileSessionInfoDto> => {
    const profile = await getProfileById(profileId);
    const openTabs = tabManager?.listTabs().tabs ?? [];
    const lanes: ProfileLaneSessionDto[] = await Promise.all(
      ALL_PROFILE_LANES.map(async (lane) => {
        const runtime = toRuntimeProfile(profile, lane);
        const info = sessionManager
          ? await sessionManager.inspectPartitionShopeeCookies(runtime.partitionKey)
          : {
              hasSellerCookie: false,
              hasSubaccountCookie: false,
              hasBuyerCookie: false,
              cookieCount: 0
            };
        const laneTabs = openTabs.filter((t) => t.profileId === profileId && t.lane === lane);
        let attentionRequired: TabAttention = null;
        if (laneTabs.some((t) => t.attentionRequired === 'verify')) {
          attentionRequired = 'verify';
        } else if (laneTabs.some((t) => t.attentionRequired === 'login')) {
          attentionRequired = 'login';
        }
        return {
          lane,
          partitionKey: runtime.partitionKey,
          hasSellerCookie: info.hasSellerCookie,
          hasSubaccountCookie: info.hasSubaccountCookie,
          hasBuyerCookie: info.hasBuyerCookie,
          cookieCount: info.cookieCount,
          openTabCount: laneTabs.length,
          attentionRequired
        };
      })
    );
    const hasCookie = lanes.some(
      (l) => l.hasSellerCookie || l.hasSubaccountCookie || l.hasBuyerCookie
    );
    const totalCookieCount = lanes.reduce((sum, l) => sum + l.cookieCount, 0);
    return { profileId, hasCookie, totalCookieCount, lanes };
  });
  ipcMain.handle(
    'profiles:clearCookies',
    async (_e, profileId: number, lane?: ProfileLane): Promise<ClearProfileCookiesResultDto> => {
      if (flowCoordinator.getActiveProfileIds().includes(profileId)) {
        throw new Error('Dừng tác vụ đang chạy của tài khoản này trước khi xoá cookie.');
      }
      const profile = await getProfileById(profileId);
      const targetLane = lane ? normalizeModuleLane(lane) : undefined;
      const clearedLanes: ProfileLane[] = targetLane ? [targetLane] : [...ALL_PROFILE_LANES];
      let closedTabs = 0;
      if (tabManager) {
        const tabIds = tabManager.getTabIdsForProfile(profileId, targetLane);
        for (const tabId of tabIds) {
          tabManager.closeTab(tabId);
          closedTabs += 1;
        }
      }
      autoSsoCoordinator.clearPending(profileId, targetLane);
      if (!targetLane || targetLane === 'xem') {
        resetIdleXemProgress(profileId, { force: true });
      }
      let clearedCookies = 0;
      if (sessionManager) {
        const counts = await Promise.all(
          clearedLanes.map((l) =>
            sessionManager!.clearPartitionCookies(toRuntimeProfile(profile, l).partitionKey)
          )
        );
        clearedCookies = counts.reduce((sum, n) => sum + n, 0);
      }
      emitLog(
        'info',
        'profile',
        `Đã xoá cookie của "${profile.name}" (${targetLane ?? 'tất cả phiên'}): ${clearedCookies} cookie, đóng ${closedTabs} tab.`
      );
      return { profileId, clearedLanes, clearedCookies, closedTabs };
    }
  );

  ipcMain.handle('shops:list', (_e, profileId?: number) => ensureSidecar().listShops(profileId));
  ipcMain.handle('shops:getLatestSnapshot', (_e, shopId: number, sampleLimit?: number) =>
    ensureSidecar().getLatestSnapshot(shopId, sampleLimit)
  );
  ipcMain.handle('shops:addManual', async (_e, input: AddManualShopInput) => {
    const shop = await ensureSidecar().addManualShop(input);
    sendToRenderer('event:shopsChanged', input.profileId);
    emitLog(
      'success',
      'shop',
      `Đã thêm/cập nhật shop thủ công "${shop.shopName || shop.shopLogin || shop.rowKey}" cho hồ sơ #${input.profileId}.`
    );
    return shop;
  });
  ipcMain.handle('shops:delete', async (_e, profileId: number, discoveredShopId: number) => {
    if (flowCoordinator.getActiveProfileIds().includes(profileId)) {
      throw new Error('Dừng tác vụ đang chạy của tài khoản này trước khi gỡ shop.');
    }
    const res = await ensureSidecar().deleteShop(profileId, discoveredShopId);
    sendToRenderer('event:shopsChanged', profileId);
    emitLog('info', 'shop', `Đã gỡ shop #${discoveredShopId} khỏi hồ sơ #${profileId}.`);
    return res;
  });
  ipcMain.handle('shops:forgetPinned', async (_e, profileId: number) => {
    if (flowCoordinator.getActiveProfileIds().includes(profileId)) {
      throw new Error('Dừng tác vụ đang chạy của tài khoản này trước khi quên shop đã ghim.');
    }
    const res = await ensureSidecar().forgetPinnedShops(profileId);
    sendToRenderer('event:shopsChanged', profileId);
    emitLog(
      'info',
      'shop',
      `Đã quên ${res.deletedCount} shop đã ghim của hồ sơ #${profileId}.`
    );
    return res;
  });

  ipcMain.handle('hub:getConfig', () => ensureSidecar().getHubConfig());
  ipcMain.handle('hub:saveConfig', async (_e, input: SaveHubConfigInput) => {
    const res = await ensureSidecar().saveHubConfig(input);
    const config = await ensureSidecar().getHubConfig();
    emitLog('success', 'hub', `Đã lưu cấu hình Hub (${config.baseUrl}).`);
    return { saved: res.saved, config };
  });
  ipcMain.handle('hub:testConnection', async () => {
    const res = await ensureSidecar().testHubConnection();
    emitLog(res.ok ? 'success' : 'warn', 'hub', `Kiểm tra Hub: ${res.message} (HTTP ${res.status})`);
    return res;
  });

  const createShopListEntryIo = (
    moduleLane: ProfileLane = 'xem',
    profileId?: number
  ): ShopListEntryIo => ({
    findValidPickerTab: (profileId) => {
      const picker = tabManager!.findPickerTab(profileId, moduleLane);
      if (!picker || picker.state.attentionRequired) return null;
      return { id: picker.state.id, url: picker.state.url };
    },
    findValidBanhangTab: (profileId) => {
      const found = tabManager!.listTabs().tabs.find(
        (t) =>
          t.profileId === profileId &&
          t.lane === moduleLane &&
          isBanhangUrl(t.url) &&
          !t.attentionRequired
      );
      return found ? { id: found.id, url: found.url } : null;
    },
    findExistingLoginTab: (pid) => findExistingLoginTabForLane(pid, moduleLane),
    autoLoginDirect: runSellerAutoLoginOnTab,
    handleVerifyTab: (p, tid, url) => checkTabVerifyAndMaybeOpenHotmail(p, tid, url),
    activateTab: (tabId) => tabManager!.activateTab(tabId),
    navigateTab: async (tabId, url) => {
      tabManager!.navigate(tabId, url);
    },
    openTab: async (profile, url, role) => {
      const opened = await tabManager!.openTab(profile, url, { activate: true, role });
      return { id: opened.id };
    },
    waitForTabFinishLoad: (tabId, timeoutMs, signal) =>
      tabManager!.waitForTabFinishLoad(tabId, timeoutMs, signal),
    getTabUrl: (tabId) =>
      tabManager!.getWebContents(tabId)?.getURL() ?? tabManager!.getTab(tabId)?.state.url ?? null,
    closeTab: (tabId) => tabManager!.closeTab(tabId),
    cleanupStaleEntryTabs: (profileId, keepTabId) => {
      tabManager!.closeSubaccountAndLoginTabs(profileId, keepTabId, undefined, moduleLane);
    },
    readShopeeCookie: (partitionKey, name) => sessionManager!.readShopeeCookie(partitionKey, name),
    runSubaccountSso: async (profile, signal) => {
      let subTab = tabManager!.findSubaccountTab(profile.id, moduleLane);
      if (!subTab) {
        const opened = await tabManager!.openTab(profile, SUBACCOUNT_URL, { activate: true, role: 'general' });
        await tabManager!.waitForTabFinishLoad(opened.id, 20_000, signal);
        subTab = tabManager!.getTab(opened.id) ?? null;
      }
      if (!subTab) {
        return { ok: false, message: 'Không mở được tab Subaccount.' };
      }
      return gotoSellerCentreFromSubaccount(flowDeps(), profile, subTab.state.id, signal);
    },
    withLoginAttentionSuppressed:
      profileId !== undefined
        ? createScopedLoginAttentionSuppressor(profileId, moduleLane)
        : (fn) => fn(),
    readShopList: (profile, pickerTabId, signal) => {
      if (moduleLane === 'xem' && flowCoordinator.isLaneBusy('xem')) {
        setProgress({
          running: true,
          action: 'openPortalShop',
          message: `[${profile.name}] Đã vào /portal/shop — đang tự động đọc danh sách shop...`
        });
      }
      return readShopListFromPicker(flowDeps(), profile, pickerTabId, signal);
    },
    readDirectShop: async (profile, tabId, signal) => {
      const wc = tabManager!.getWebContents(tabId);
      if (!wc || wc.isDestroyed()) {
        return { ok: false, message: 'Tab đã đóng.' };
      }
      const url = wc.getURL();
      if (!isBanhangUrl(url) || classifyShopeeTabAlert(url) !== null) {
        return { ok: false, message: 'Chưa đăng nhập Kênh Người bán.' };
      }
      const info = await readShopInfoOnly(wc, sessionManager!, profile.partitionKey, {
        signal,
        onLog: emitLog,
        logPrefix: `[${profile.name}] `,
        settleWaitsMs: [0, 800]
      });
      if (!info.ok || !info.shopId) {
        return { ok: false, message: info.error ?? 'Chưa đọc được thông tin shop.' };
      }
      const rowKey = String(info.shopId);
      const shopName = info.shopName?.trim() || profile.name;
      await ensureSidecar().upsertShopsFromPicker(
        profile.id,
        [{ rowKey, name: shopName, login: profile.name }],
        true
      );
      await ensureSidecar().updateShopInfo({
        profileId: profile.id,
        rowKey,
        shopId: info.shopId,
        shopName
      });
      sendToRenderer('event:shopsChanged', profile.id);
      return {
        ok: true,
        tabId,
        message: `Đã mở Kênh Người bán & nhận diện shop ${shopName} (#${info.shopId}).`
      };
    },
    onLog: emitLog
  });

  const ensurePickerTabInFlow = async (
    profile: BrowserProfileDto,
    signal: AbortSignal,
    moduleLane: ProfileLane = profile.lane
  ): Promise<{ ok: true; tabId: string } | { ok: false; failedResult: FlowActionResult }> => {
    const res = await ensureShopListTab(profile, createShopListEntryIo(moduleLane, profile.id), {
      signal
    });
    if (res.ok && res.tabId) {
      autoSsoCoordinator.clearPending(profile.id, moduleLane);
      return { ok: true, tabId: res.tabId };
    }
    if (res.needsHuman && profile.loginType === 'subaccount') {
      autoSsoCoordinator.markPending(profile.id, moduleLane);
    }
    return {
      ok: false,
      failedResult: {
        ok: false,
        tabId: res.tabId,
        needsHuman: res.needsHuman,
        message: res.message
      }
    };
  };

  const openShopListForProfile = async (
    profileId: number,
    moduleLane: 'orders' | 'marketing'
  ): Promise<FlowActionResult> =>
    runExclusiveFlow(
      moduleLane,
      `${moduleLane}:readShopList`,
      async (signal) => {
        const profile = await getRuntimeProfileById(profileId, moduleLane);
        const logFn = moduleLane === 'marketing' ? emitMktLog : emitLog;
        logFn(
          'info',
          moduleLane,
          profile.loginType === 'subaccount'
            ? `[${profile.name}] Đang mở /portal/shop để đọc danh sách shop...`
            : `[${profile.name}] Đang mở Kênh Người bán để nhận diện shop trực tiếp...`
        );
        const ens = await ensurePickerForProfileInCurrentFlow(profile, signal);
        if (!ens.ok) {
          logFn('warn', moduleLane, `[${profile.name}] ${ens.failedResult.message}`);
          return ens.failedResult;
        }
        const res = await readShopListFromPicker(flowDeps(), profile, ens.tabId, signal);
        logFn(res.ok ? 'success' : 'warn', moduleLane, `[${profile.name}] ${res.message}`);
        return res;
      },
      profileId
    );

  const openPortalTabForProfile = async (
    profile: BrowserProfileDto,
    moduleLane: ProfileLane,
    opts: { autoReadShopList?: boolean; allowFastPath?: boolean } = {}
  ) => {
    const allowFastPath = opts.allowFastPath !== false && !opts.autoReadShopList;
    if (allowFastPath && profile.loginType === 'subaccount') {
      const existingPicker = tabManager!.findPickerTab(profile.id, moduleLane);
      if (existingPicker && !existingPicker.state.attentionRequired) {
        tabManager!.activateTab(existingPicker.state.id, { force: true });
        tabManager!.closeSubaccountAndLoginTabs(
          profile.id,
          existingPicker.state.id,
          undefined,
          moduleLane
        );
        autoSsoCoordinator.clearPending(profile.id, moduleLane);
        return { ...existingPicker.state };
      }
    }

    const flowRes = await runExclusiveFlow(
      moduleLane,
      'openPortalShop',
      async (signal) => {
        const res = await openAndOptionallyReadShopList(
          profile,
          createShopListEntryIo(moduleLane, profile.id),
          {
            signal,
            autoReadShopList: opts.autoReadShopList
          }
        );
        if (res.ok && res.tabId) {
          autoSsoCoordinator.clearPending(profile.id, moduleLane);
          return { ok: true, tabId: res.tabId, message: res.message };
        }
        if (res.needsHuman && profile.loginType === 'subaccount') {
          autoSsoCoordinator.markPending(profile.id, moduleLane);
        }
        return {
          ok: false,
          tabId: res.tabId,
          needsHuman: res.needsHuman,
          message: res.message
        };
      },
      profile.id
    );

    if (flowRes.tabId) {
      const tab = tabManager!.getTab(flowRes.tabId);
      if (tab) return { ...tab.state };
    }
    throw new Error(flowRes.message);
  };

  ipcMain.handle('browser:openSubaccount', async (_e, profileId: number, lane?: ProfileLane) => {
    const moduleLane = normalizeModuleLane(lane);
    const runtimeProfile = await getRuntimeProfileById(profileId, moduleLane);
    revealBrowserWindow({ focus: true });
    return openPortalTabForProfile(runtimeProfile, moduleLane, {
      autoReadShopList: runtimeProfile.loginType === 'subaccount',
      allowFastPath: false
    });
  });
  ipcMain.handle('browser:openPortalShop', async (_e, profileId: number, lane?: ProfileLane) => {
    const moduleLane = normalizeModuleLane(lane);
    const runtimeProfile = await getRuntimeProfileById(profileId, moduleLane);
    revealBrowserWindow({ focus: true });
    if (runtimeProfile.loginType === 'subaccount') {
      const existingPicker = tabManager!.findPickerTab(runtimeProfile.id, moduleLane);
      if (existingPicker && !existingPicker.state.attentionRequired) {
        return openPortalTabForProfile(runtimeProfile, moduleLane, {
          allowFastPath: true,
          autoReadShopList: false
        });
      }
    }
    return openPortalTabForProfile(runtimeProfile, moduleLane, {
      autoReadShopList: runtimeProfile.loginType === 'subaccount',
      allowFastPath: false
    });
  });
  ipcMain.handle('browser:openUrl', async (_e, profileId: number, url: string, lane?: ProfileLane) => {
    let parsed: URL;
    try {
      parsed = new URL((url ?? '').trim());
    } catch {
      throw new Error('URL không hợp lệ.');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Giao thức "${parsed.protocol}" không được hỗ trợ (chỉ cho phép http:// hoặc https://).`);
    }
    const moduleLane = normalizeModuleLane(lane);
    const runtimeProfile = await getRuntimeProfileById(profileId, moduleLane);
    revealBrowserWindow({ focus: true });
    return tabManager!.openTab(runtimeProfile, parsed.toString(), { activate: true });
  });
  ipcMain.handle('browser:listTabs', () => tabManager!.listTabs());
  ipcMain.handle('browser:activateTab', (_e, tabId: string) => {
    tabManager!.activateTab(tabId, { force: true });
    revealBrowserWindow({ focus: true });
  });
  ipcMain.handle('browser:closeTab', (_e, tabId: string) => {
    closeTabWithFlowAbort(tabId);
  });
  ipcMain.handle('browser:closeAllTabs', () => closeAllBrowserTabs());
  ipcMain.handle('browser:navigate', (_e, tabId: string, url: string) => tabManager!.navigate(tabId, url));
  ipcMain.handle('browser:goBack', (_e, tabId: string) => tabManager!.goBack(tabId));
  ipcMain.handle('browser:goForward', (_e, tabId: string) => tabManager!.goForward(tabId));
  ipcMain.handle('browser:reload', (_e, tabId: string) => tabManager!.reload(tabId));
  ipcMain.handle('browser:toggleDevTools', (_e, tabId: string) => tabManager!.toggleDevTools(tabId));
  ipcMain.handle('browser:setViewportBounds', (_e, bounds: ViewportBounds) => tabManager!.setViewportBounds(bounds));
  ipcMain.handle('browser:setOverlayVisible', (_e, visible: boolean) => tabManager!.setOverlayVisible(visible));
  ipcMain.handle('browser:getWindowState', () => getBrowserWindowState());
  ipcMain.handle('browser:showWindow', () => revealBrowserWindow({ focus: true }));
  ipcMain.handle('browser:hideWindow', () => hideBrowserWindow());
  ipcMain.handle('browser:stopAndClose', () =>
    stopAndCloseBrowserProcess(
      'browser',
      'Đã yêu cầu đóng tiến trình trình duyệt — dừng toàn bộ tác vụ và đóng hết tab.'
    )
  );

  ipcMain.handle('flows:stopActiveFlow', (_e, slot?: FlowSlot | 'all') => {
    stopLaneFlowCore(slot ?? 'xem', 'flow', 'Đang yêu cầu dừng luồng hiện tại...');
  });
  ipcMain.handle('flows:getProgress', () => currentProgress);

  ipcMain.handle('flows:gotoSellerCentre', async (_e, profileId: number) => {
    revealBrowserWindow({ focus: true });
    return runExclusiveFlow(
      'xem',
      'gotoSellerCentre',
      async (signal) => {
        const profile = await getRuntimeProfileById(profileId, 'xem');
        if (profile.loginType !== 'subaccount') {
          return openAndOptionallyReadShopList(
            profile,
            createShopListEntryIo('xem', profile.id),
            { signal }
          );
        }
        const subTab = tabManager!.findSubaccountTab(profileId, 'xem');
        const pickerTab = tabManager!.findPickerTab(profileId, 'xem');
        const activeId =
          subTab?.state.id ??
          pickerTab?.state.id ??
          tabManager!.getActiveTabIdForProfile(profileId, 'xem');
        if (!activeId) {
          const opened = await tabManager!.openTab(profile, SUBACCOUNT_URL, { activate: true, role: 'general' });
          await tabManager!.waitForTabFinishLoad(opened.id, 20_000, signal);
          return gotoSellerCentreFromSubaccount(flowDeps(), profile, opened.id, signal);
        }
        return gotoSellerCentreFromSubaccount(flowDeps(), profile, activeId, signal);
      },
      profileId
    );
  });

  ipcMain.handle('flows:readShopList', async (_e, profileId: number) => {
    revealBrowserWindow({ focus: true });
    return runExclusiveFlow(
      'xem',
      'readShopList',
      async (signal) => {
        const profile = await getRuntimeProfileById(profileId, 'xem');
        const ens = await ensurePickerTabInFlow(profile, signal, 'xem');
        if (!ens.ok) return ens.failedResult;
        return readShopListFromPicker(flowDeps(), profile, ens.tabId, signal);
      },
      profileId
    );
  });

  ipcMain.handle('flows:openShop', async (_e, profileId: number, rowKey: string) => {
    revealBrowserWindow({ focus: true });
    return runExclusiveFlow(
      'xem',
      'openShop',
      async (signal) => {
        const profile = await getRuntimeProfileById(profileId, 'xem');
        const ens = await ensurePickerTabInFlow(profile, signal, 'xem');
        if (!ens.ok) return ens.failedResult;
        return openShopFromPicker(flowDeps(), profile, ens.tabId, rowKey, signal);
      },
      profileId
    );
  });

  ipcMain.handle(
    'flows:syncSingleShop',
    async (
      _e,
      profileId: number,
      rowKey: string,
      options?: { pushToHub?: boolean; includeExtraLists?: boolean }
    ) => {
      revealBrowserWindow({ focus: true });
      return runExclusiveFlow(
        'xem',
        'syncSingleShop',
        async (signal) => {
          const profile = await getRuntimeProfileById(profileId, 'xem');
          const ens = await ensurePickerTabInFlow(profile, signal, 'xem');
          if (!ens.ok) return ens.failedResult;
          const pickerTabId = ens.tabId;

          const activeId = tabManager!.getActiveTabIdForProfile(profileId, 'xem');
          const activeTab = activeId ? tabManager!.getTab(activeId) : null;
          let targetShopTabId: string;
          let openedTemp = false;
          let openedSameTab = false;

          if (activeTab && isBanhangUrl(activeTab.state.url) && !isShopPickerUrl(activeTab.state.url) && !rowKey) {
            targetShopTabId = activeTab.state.id;
          } else {
            const openRes = await openShopFromPicker(flowDeps(), profile, pickerTabId, rowKey, signal);
            if (!openRes.ok || !openRes.tabId) return openRes;
            targetShopTabId = openRes.tabId;
            openedSameTab = openRes.sameTab === true;
            openedTemp = true;
          }

          let keepForHuman = false;
          try {
            const syncRes = await syncShopProductsReadOnly({
              sidecar: ensureSidecar(),
              sessionManager: sessionManager!,
              tabManager: tabManager!,
              profile,
              shopTabId: targetShopTabId,
              rowKey,
              pushToHub: options?.pushToHub === true,
              includeExtraLists: options?.includeExtraLists !== false,
              onLog: emitLog,
              signal
            });
            if (syncRes.needsHuman) keepForHuman = true;
            sendToRenderer('event:shopsChanged', profileId);
            return syncRes;
          } finally {
            if (openedTemp) {
              await closeOrReturnShopTab({
                tabManager: tabManager!,
                profile,
                tabId: targetShopTabId,
                sameTab: openedSameTab,
                keepForHuman,
                signal,
                returnUrl: getSellerReturnUrl(profile.loginType)
              });
            }
          }
        },
        profileId
      );
    }
  );

  ipcMain.handle(
    'flows:syncSelectedShops',
    async (
      _e,
      profileId: number,
      rowKeys: string[],
      options?: {
        pushToHub?: boolean;
        includeExtraLists?: boolean;
        delayMs?: number;
        profileJobs?: PmProfileRowKeysJobInput[];
      }
    ) => {
      const jobs = normalizeRowKeysJobs(profileId, rowKeys, options?.profileJobs);
      const lockProfileIds = jobs.map((j) => j.profileId);
      revealBrowserWindow({ focus: true });
      return runExclusiveFlow(
        'xem',
        'syncSelectedShops',
        async (signal, _getAbortReason, handle) =>
          runSequentialSyncProfiles({
            jobs,
            getProfile: (pid) => getRuntimeProfileById(pid, 'xem'),
            ensurePicker: async (profile, sig) => {
              const ens = await ensurePickerTabInFlow(profile, sig, 'xem');
              return ens.ok
                ? ens
                : { ok: false, needsHuman: ens.failedResult.needsHuman, message: ens.failedResult.message };
            },
            getProfileSignal: (pid) => handle.getProfileSignal(pid),
            getProfileAbortReason: (pid) => handle.getProfileAbortReason(pid),
            signal,
            onLog: emitLog,
            onShopsChanged: (pid) => sendToRenderer('event:shopsChanged', pid),
            formatHumanAbortMessage,
            onProgress: setProgress,
            runSingleProfile: ({ profile, pickerTabId, rowKeys: pKeys, signal: pSig, onProgress }) =>
              syncMultipleShopsSequential({
                sidecar: ensureSidecar(),
                sessionManager: sessionManager!,
                tabManager: tabManager!,
                profile,
                rowKeys: pKeys,
                pushToHub: options?.pushToHub === true,
                includeExtraLists: options?.includeExtraLists !== false,
                delayMs: options?.delayMs ?? 4000,
                openShopFn: (rk) => openShopFromPicker(flowDeps(), profile, pickerTabId, rk, pSig),
                onProgress,
                onLog: emitLog,
                onShopsChanged: (pid) => sendToRenderer('event:shopsChanged', pid),
                signal: pSig
              })
          }),
        lockProfileIds.length > 0 ? lockProfileIds : profileId
      );
    }
  );

  ipcMain.handle(
    'productMan:publishDrafts',
    async (
      _e,
      profileId: number,
      rowKeys: string[],
      options?: {
        pushToHub?: boolean;
        syncAfter?: boolean;
        delayMs?: number;
        profileJobs?: PmProfileRowKeysJobInput[];
      }
    ) => {
      const jobs = normalizeRowKeysJobs(profileId, rowKeys, options?.profileJobs);
      const lockProfileIds = jobs.map((j) => j.profileId);
      revealBrowserWindow({ focus: true });
      return runExclusiveFlow(
        'xem',
        'productMan:publishDrafts',
        async (signal, _getAbortReason, handle) =>
          runSequentialDraftActionProfiles({
            action: 'publish',
            jobs,
            getProfile: (pid) => getRuntimeProfileById(pid, 'xem'),
            ensurePicker: async (profile, sig) => {
              const ens = await ensurePickerTabInFlow(profile, sig, 'xem');
              return ens.ok
                ? ens
                : { ok: false, needsHuman: ens.failedResult.needsHuman, message: ens.failedResult.message };
            },
            getProfileSignal: (pid) => handle.getProfileSignal(pid),
            getProfileAbortReason: (pid) => handle.getProfileAbortReason(pid),
            signal,
            onLog: emitLog,
            onShopsChanged: (pid) => sendToRenderer('event:shopsChanged', pid),
            formatHumanAbortMessage,
            onProgress: setProgress,
            runSingleProfile: ({ profile, pickerTabId, rowKeys: pKeys, signal: pSig, onProgress }) =>
              runProductManDraftActionBatch({
                action: 'publish',
                sidecar: ensureSidecar(),
                sessionManager: sessionManager!,
                tabManager: tabManager!,
                profile,
                rowKeys: pKeys,
                pushToHub: options?.pushToHub === true,
                syncAfter: options?.syncAfter !== false,
                delayMs: options?.delayMs ?? 3000,
                openShopFn: (rk) => openShopFromPicker(flowDeps(), profile, pickerTabId, rk, pSig),
                onProgress,
                onLog: emitLog,
                onShopsChanged: (pid) => sendToRenderer('event:shopsChanged', pid),
                signal: pSig
              })
          }),
        lockProfileIds.length > 0 ? lockProfileIds : profileId
      );
    }
  );

  ipcMain.handle(
    'productMan:deleteDrafts',
    async (
      _e,
      profileId: number,
      rowKeys: string[],
      options?: {
        pushToHub?: boolean;
        syncAfter?: boolean;
        delayMs?: number;
        profileJobs?: PmProfileRowKeysJobInput[];
      }
    ) => {
      const jobs = normalizeRowKeysJobs(profileId, rowKeys, options?.profileJobs);
      const lockProfileIds = jobs.map((j) => j.profileId);
      revealBrowserWindow({ focus: true });
      return runExclusiveFlow(
        'xem',
        'productMan:deleteDrafts',
        async (signal, _getAbortReason, handle) =>
          runSequentialDraftActionProfiles({
            action: 'delete',
            jobs,
            getProfile: (pid) => getRuntimeProfileById(pid, 'xem'),
            ensurePicker: async (profile, sig) => {
              const ens = await ensurePickerTabInFlow(profile, sig, 'xem');
              return ens.ok
                ? ens
                : { ok: false, needsHuman: ens.failedResult.needsHuman, message: ens.failedResult.message };
            },
            getProfileSignal: (pid) => handle.getProfileSignal(pid),
            getProfileAbortReason: (pid) => handle.getProfileAbortReason(pid),
            signal,
            onLog: emitLog,
            onShopsChanged: (pid) => sendToRenderer('event:shopsChanged', pid),
            formatHumanAbortMessage,
            onProgress: setProgress,
            runSingleProfile: ({ profile, pickerTabId, rowKeys: pKeys, signal: pSig, onProgress }) =>
              runProductManDraftActionBatch({
                action: 'delete',
                sidecar: ensureSidecar(),
                sessionManager: sessionManager!,
                tabManager: tabManager!,
                profile,
                rowKeys: pKeys,
                pushToHub: options?.pushToHub === true,
                syncAfter: options?.syncAfter !== false,
                delayMs: options?.delayMs ?? 3000,
                openShopFn: (rk) => openShopFromPicker(flowDeps(), profile, pickerTabId, rk, pSig),
                onProgress,
                onLog: emitLog,
                onShopsChanged: (pid) => sendToRenderer('event:shopsChanged', pid),
                signal: pSig
              })
          }),
        lockProfileIds.length > 0 ? lockProfileIds : profileId
      );
    }
  );

  // Product Man M1 IPC handlers
  ipcMain.handle('productMan:listHubShops', () => ensureSidecar().pmListHubShops());
  ipcMain.handle('productMan:listHubProducts', (_e, shopId: number) =>
    ensureSidecar().pmListHubProducts(shopId)
  );
  ipcMain.handle('productMan:listOrdersShops', () => ensureSidecar().pmListOrdersShops());
  ipcMain.handle('productMan:setOrdersShop', (_e, shopId: number, ordersShopId: number | null) =>
    ensureSidecar().pmSetOrdersShop(shopId, ordersShopId)
  );
  ipcMain.handle(
    'productMan:getSales',
    (_e, shopId: number, days?: number | null, shopName?: string | null) =>
      ensureSidecar().pmGetSales(shopId, days, shopName)
  );
  ipcMain.handle('productMan:createDeleteRequest', (_e, input: CreateDeleteRequestInput) =>
    ensureSidecar().pmCreateDeleteRequest(input)
  );
  ipcMain.handle('productMan:getDeleteCurrent', (_e, shopId: number) =>
    ensureSidecar().pmGetDeleteCurrent(shopId)
  );
  ipcMain.handle('productMan:cancelDeleteRequest', (_e, shopId: number, requestId: number) =>
    ensureSidecar().pmCancelDeleteRequest(shopId, requestId)
  );
  ipcMain.handle('productMan:listPendingDeleteRequests', () =>
    ensureSidecar().pmListPendingDeleteRequests()
  );

  ipcMain.handle(
    'productMan:runDeleteLive',
    async (
      _e,
      profileId: number,
      rowKey: string,
      shopId: number,
      options?: { typedCount?: string; syncAfter?: boolean; pushToHub?: boolean }
    ): Promise<DeleteLiveRunResultDto> =>
      runExclusiveFlow<DeleteLiveRunResultDto>(
        'xem',
        'productMan:runDeleteLive',
        async (signal) => {
          const profile = await getRuntimeProfileById(profileId, 'xem');
          const ens = await ensurePickerTabInFlow(profile, signal, 'xem');
          if (!ens.ok) {
            return {
              ok: false,
              shopId,
              needsHuman: ens.failedResult.needsHuman,
              message: ens.failedResult.message
            };
          }
          const pickerTabId = ens.tabId;
          return runDeleteLiveForShop({
            sidecar: ensureSidecar(),
            sessionManager: sessionManager!,
            tabManager: tabManager!,
            profile,
            rowKey,
            shopId,
            openShopFn: (rk) => openShopFromPicker(flowDeps(), profile, pickerTabId, rk, signal),
            options,
            onProgress: setProgress,
            onLog: emitLog,
            onShopsChanged: (pid) => sendToRenderer('event:shopsChanged', pid),
            signal
          });
        },
        profileId
      )
  );

  ipcMain.handle(
    'productMan:reconfirmDeleteLive',
    async (
      _e,
      profileId: number,
      rowKey: string,
      shopId: number
    ): Promise<DeleteLiveRunResultDto> =>
      runExclusiveFlow<DeleteLiveRunResultDto>(
        'xem',
        'productMan:reconfirmDeleteLive',
        async (signal) => {
          const profile = await getRuntimeProfileById(profileId, 'xem');
          const ens = await ensurePickerTabInFlow(profile, signal, 'xem');
          if (!ens.ok) {
            return {
              ok: false,
              shopId,
              needsHuman: ens.failedResult.needsHuman,
              message: ens.failedResult.message
            };
          }
          const pickerTabId = ens.tabId;
          return runReconfirmDeleteLiveForShop({
            sidecar: ensureSidecar(),
            sessionManager: sessionManager!,
            tabManager: tabManager!,
            profile,
            rowKey,
            shopId,
            openShopFn: (rk) => openShopFromPicker(flowDeps(), profile, pickerTabId, rk, signal),
            onProgress: setProgress,
            onLog: emitLog,
            onShopsChanged: (pid) => sendToRenderer('event:shopsChanged', pid),
            signal
          });
        },
        profileId
      )
  );

  ipcMain.handle('productMan:exportGridXlsx', async (_e, input: ExportGridXlsxRequestDto) => {
    const defaultPath = buildExportDefaultFilename(input.shopName, input.filterLabel);
    const saveOpts: Electron.SaveDialogOptions = {
      title: 'Xuất danh sách sản phẩm ra Excel',
      defaultPath,
      filters: [{ name: 'Excel Workbook (*.xlsx)', extensions: ['xlsx'] }]
    };
    const dlg =
      mainWindow && !mainWindow.isDestroyed()
        ? await dialog.showSaveDialog(mainWindow, saveOpts)
        : await dialog.showSaveDialog(saveOpts);
    if (dlg.canceled || !dlg.filePath) {
      return { ok: false, cancelled: true, message: 'Đã huỷ xuất file.' };
    }
    const res = await ensureSidecar().pmExportGridXlsx({
      ...input,
      outputPath: dlg.filePath
    });
    if (res.ok) {
      emitLog('success', 'export', res.message);
    }
    return res;
  });

  // Product Man M2 IPC handlers
  const runOpenDialog = (options: Electron.OpenDialogOptions) =>
    mainWindow && !mainWindow.isDestroyed()
      ? dialog.showOpenDialog(mainWindow, options)
      : dialog.showOpenDialog(options);

  ipcMain.handle('productMan:getExportConfig', () => ensureSidecar().pmGetExportConfig());
  ipcMain.handle('productMan:saveExportSettings', (_e, input: PmExportSettingsDto) =>
    ensureSidecar().pmSaveExportSettings(input)
  );
  ipcMain.handle('productMan:saveShopExportConfig', (_e, input: PmSaveShopExportConfigInput) =>
    ensureSidecar().pmSaveShopExportConfig(input)
  );
  ipcMain.handle('productMan:resetExcelExported', () => ensureSidecar().pmResetExcelExported());
  ipcMain.handle('productMan:importLegacyConfig', () => ensureSidecar().pmImportLegacyConfig());
  ipcMain.handle('productMan:listWorkbookSheets', (_e, workbookPath: string) =>
    ensureSidecar().pmListWorkbookSheets(workbookPath)
  );
  ipcMain.handle('productMan:describeTemplates', (_e, paths: string[]) =>
    ensureSidecar().pmDescribeTemplates(paths)
  );
  ipcMain.handle('productMan:previewExistingOnShopee', (_e, input: PmStartExportInput) =>
    ensureSidecar().pmPreviewExistingOnShopee(input)
  );
  ipcMain.handle('productMan:startExport', (_e, input: PmStartExportInput) =>
    ensureSidecar().pmStartExport(input)
  );
  ipcMain.handle('productMan:getExportStatus', () => ensureSidecar().pmGetExportStatus());
  ipcMain.handle('productMan:cancelExport', () => ensureSidecar().pmCancelExport());
  ipcMain.handle('productMan:retryFailedImages', (_e, discoveredShopId: number) =>
    ensureSidecar().pmRetryFailedImages(discoveredShopId)
  );
  ipcMain.handle('productMan:listBatches', () => ensureSidecar().pmListBatches());
  ipcMain.handle('productMan:clearBatch', (_e, batchId: string) =>
    ensureSidecar().pmClearBatch(batchId)
  );
  ipcMain.handle('productMan:clearAllBatches', () => ensureSidecar().pmClearAllBatches());
  ipcMain.handle('productMan:previewUnblockBatch', (_e, batchId: string) =>
    ensureSidecar().pmPreviewUnblockBatch(batchId)
  );
  ipcMain.handle('productMan:unblockBatch', (_e, batchId: string) =>
    ensureSidecar().pmUnblockBatch(batchId)
  );
  ipcMain.handle('productMan:getHubStorage', () => ensureSidecar().pmGetHubStorage());
  ipcMain.handle('productMan:deleteAllSourceImages', (_e, confirmWord: string) =>
    ensureSidecar().pmDeleteAllSourceImages(confirmWord)
  );

  ipcMain.handle('productMan:pickWorkbook', async (_e, defaultPath?: string) => {
    const res = await runOpenDialog({
      title: 'Chọn file Excel gốc (.xlsx)',
      defaultPath: defaultPath?.trim() || undefined,
      properties: ['openFile'],
      filters: [{ name: 'Excel', extensions: ['xlsx'] }]
    });
    return res.canceled ? null : (res.filePaths[0] ?? null);
  });

  ipcMain.handle('productMan:pickTemplates', async (_e, defaultPath?: string) => {
    const res = await runOpenDialog({
      title: 'Chọn file mẫu Mass Upload (.xlsx)',
      defaultPath: defaultPath?.trim() || undefined,
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Excel', extensions: ['xlsx'] }]
    });
    return res.canceled ? [] : res.filePaths;
  });

  ipcMain.handle('productMan:pickSizeChart', async (_e, defaultPath?: string) => {
    const res = await runOpenDialog({
      title: 'Chọn ảnh bảng size dùng chung',
      defaultPath: defaultPath?.trim() || undefined,
      properties: ['openFile'],
      filters: [{ name: 'Image', extensions: ['jpg', 'jpeg', 'png'] }]
    });
    return res.canceled ? null : (res.filePaths[0] ?? null);
  });

  ipcMain.handle('productMan:pickExportFolder', async (_e, defaultPath?: string) => {
    const res = await runOpenDialog({
      title: 'Chọn thư mục ghi file xuất',
      defaultPath: defaultPath?.trim() || undefined,
      properties: ['openDirectory', 'createDirectory']
    });
    return res.canceled ? null : (res.filePaths[0] ?? null);
  });

  ipcMain.handle('productMan:openFolder', async (_e, folderPath: string) => {
    const target = (folderPath ?? '').trim();
    if (!target) {
      return { ok: false, error: 'Đường dẫn thư mục trống.' };
    }
    const err = await shell.openPath(target);
    return err === '' ? { ok: true } : { ok: false, error: err };
  });

  // Product Man M3 IPC handlers (Auto Upload)
  ipcMain.handle(
    'productMan:startAutoUpload',
    async (_e, input: PmAutoUploadRunInput): Promise<PmAutoUploadRunStatusDto> => {
      revealBrowserWindow({ focus: true });
      const jobs = normalizeAutoUploadJobs(input);
      const lockProfileIds = jobs.map((j) => j.profileId);
      const allBootTargets = jobs.flatMap((j) => j.targets);
      const res = await runExclusiveFlow<PmAutoUploadRunStatusDto>(
        'xem_upload',
        'productMan:startAutoUpload',
        async (signal, getAbortReason, handle) => {
          const bootRunId = `boot-${randomUUID()}`;
          const bootStatus: PmAutoUploadRunStatusDto = {
            ...createIdleAutoUploadStatus(),
            ok: true,
            running: true,
            runId: bootRunId,
            profileId: jobs[0]?.profileId ?? input.profileId,
            currentAccountIndex: 0,
            totalAccounts: jobs.length,
            currentProfileName: jobs[0]?.profileName ?? null,
            categoryName: input.categoryName ?? '',
            currentShopIndex: 0,
            totalShops: allBootTargets.length,
            phaseText: 'Đang kiểm tra / mở danh sách shop (/portal/shop)...',
            message: 'Đang kiểm tra / mở danh sách shop (/portal/shop)...',
            needsHuman: false,
            completedShops: 0,
            skippedShops: 0,
            failedShops: 0,
            shops: allBootTargets.map((t) => ({
              profileId: t.profileId,
              profileName: t.profileName,
              discoveredShopId: t.discoveredShopId,
              rowKey: t.rowKey,
              label: t.label,
              sheet: t.sheet,
              status: 'pending',
              stepLabel: 'Chờ',
              exportedFiles: 0,
              uploadedFiles: 0,
              summary: ''
            })),
            summaryText: ''
          };
          autoUploadStatus = bootStatus;
          try {
            const finalStatus = await runSequentialAutoUploadProfiles({
              input,
              runId: bootRunId,
              getProfile: (pid) => getRuntimeProfileById(pid, 'xem'),
              ensurePicker: async (profile, sig) => {
              const ens = await ensurePickerTabInFlow(profile, sig, 'xem');
              return ens.ok
                ? ens
                : { ok: false, needsHuman: ens.failedResult.needsHuman, message: ens.failedResult.message };
            },
              getProfileSignal: (pid) => handle.getProfileSignal(pid),
              getProfileAbortReason: (pid) => handle.getProfileAbortReason(pid),
              signal,
              onLog: emitLog,
              onShopsChanged: (pid) => sendToRenderer('event:shopsChanged', pid),
              formatHumanAbortMessage,
              createIdleStatus: createIdleAutoUploadStatus,
              onStatusChange: (next) => {
                autoUploadStatus = next;
              },
              runSingleProfile: ({ profile, pickerTabId, input: singleInput, signal: pSig, onStatusChange }) =>
                runAutoUploadMultiShop({
                  input: singleInput,
                  sidecar: ensureSidecar(),
                  sessionManager: sessionManager!,
                  tabManager: tabManager!,
                  profile,
                  openShopFn: (rk) => openShopFromPicker(flowDeps(), profile, pickerTabId, rk, pSig),
                  onStatusChange,
                  onLog: emitLog,
                  onShopsChanged: (pid) => sendToRenderer('event:shopsChanged', pid),
                  signal: pSig
                })
            });
            autoUploadStatus = finalStatus;
            return finalStatus;
          } catch (err) {
            const abortReason = getAbortReason();
            const rawMsg = err instanceof Error ? err.message : String(err);
            const finalMsg = abortReason ? formatHumanAbortMessage(abortReason) : rawMsg;
            if (!signal.aborted && !abortReason) {
              emitLog('error', 'productMan:startAutoUpload', rawMsg);
            }
            const failed: PmAutoUploadRunStatusDto = {
              ...autoUploadStatus,
              ok: false,
              running: false,
              needsHuman: Boolean(abortReason),
              phaseText: finalMsg,
              message: finalMsg,
              summaryText: autoUploadStatus.summaryText || finalMsg
            };
            autoUploadStatus = failed;
            return failed;
          }
        },
        lockProfileIds.length > 0 ? lockProfileIds : input.profileId
      );

      // Nếu runExclusiveFlow từ chối vì đang có luồng khác hoặc không trả về snapshot đầy đủ
      if (!Array.isArray((res as Partial<PmAutoUploadRunStatusDto>).shops)) {
        if (!flowCoordinator.isLaneBusy('xem_upload') && String(autoUploadStatus.runId ?? '').startsWith('boot-')) {
          autoUploadStatus = {
            ...autoUploadStatus,
            ok: false,
            running: false,
            needsHuman: res.needsHuman,
            phaseText: res.message,
            message: res.message
          };
        }
        return {
          ...autoUploadStatus,
          ok: false,
          needsHuman: res.needsHuman,
          message: res.message
        };
      }
      return res;
    }
  );

  ipcMain.handle('productMan:getAutoUploadStatus', () => autoUploadStatus);

  ipcMain.handle('productMan:stopAutoUpload', () => {
    stopLaneFlowCore('xem_upload', 'auto-upload', 'Đang yêu cầu dừng luồng Auto Upload...');
  });

  // Product Man M4 IPC handlers (Attach Video)
  ipcMain.handle(
    'productMan:inspectVideoSource',
    (_e, sourcePath: string, sheetName?: string | null) =>
      ensureSidecar().pmVideoInspectSource(sourcePath, sheetName)
  );

  ipcMain.handle('productMan:getVideoRound', (_e, profileId: number) =>
    ensureSidecar().pmVideoRoundGet(profileId)
  );

  ipcMain.handle('productMan:resetVideoRound', (_e, profileId: number) =>
    ensureSidecar().pmVideoRoundReset(profileId)
  );

  ipcMain.handle('productMan:pickVideoFolder', async (_e, defaultPath?: string) => {
    const res = await runOpenDialog({
      title: 'Chọn thư mục chứa video cục bộ (.mp4)',
      defaultPath: defaultPath?.trim() || undefined,
      properties: ['openDirectory']
    });
    return res.canceled ? null : (res.filePaths[0] ?? null);
  });

  ipcMain.handle('productMan:getAttachVideoStatus', () => attachVideoStatus);

  ipcMain.handle('productMan:stopAttachVideo', () => {
    stopLaneFlowCore('xem_video', 'attach-video', 'Đang yêu cầu dừng luồng Gắn video...');
  });

  ipcMain.handle('productMan:getAutoDeleteWorkerStatus', () => pmAutoDeleteStatus);

  ipcMain.handle('productMan:setAutoDeleteWorkerEnabled', (_e, enabled: boolean) => {
    setPmAutoDeleteStatus({
      ...pmAutoDeleteStatus,
      enabled: Boolean(enabled)
    });
    return pmAutoDeleteStatus;
  });

  ipcMain.handle(
    'productMan:startAttachVideo',
    async (_e, input: PmAttachVideoRunInput): Promise<PmAttachVideoRunStatusDto> => {
      revealBrowserWindow({ focus: true });
      const jobs = normalizeAttachVideoJobs(input);
      const lockProfileIds = jobs.map((j) => j.profileId);
      const allBootTargets = jobs.flatMap((j) => j.targets);
      const res = await runExclusiveFlow<PmAttachVideoRunStatusDto>(
        'xem_video',
        'productMan:startAttachVideo',
        async (signal, getAbortReason, handle) => {
          const bootRunId = `boot-${randomUUID()}`;
          const bootStatus: PmAttachVideoRunStatusDto = {
            ...createIdleAttachVideoStatus(),
            ok: true,
            running: true,
            runId: bootRunId,
            profileId: jobs[0]?.profileId ?? input.profileId,
            currentAccountIndex: 0,
            totalAccounts: jobs.length,
            currentProfileName: jobs[0]?.profileName ?? null,
            currentShopIndex: 0,
            totalShops: allBootTargets.length,
            phaseText: 'Đang kiểm tra / mở danh sách shop (/portal/shop)...',
            message: 'Đang kiểm tra / mở danh sách shop (/portal/shop)...',
            needsHuman: false,
            shops: allBootTargets.map((t) => ({
              profileId: t.profileId,
              profileName: t.profileName,
              discoveredShopId: t.discoveredShopId,
              rowKey: t.rowKey,
              shopId: t.shopId ?? null,
              label: t.label,
              status: 'pending',
              stepLabel: 'Chờ',
              planned: 0,
              attached: 0,
              failed: 0,
              skipped: 0,
              remaining: 0,
              batchesRun: 0,
              summary: '',
              errorLines: [],
              skippedLines: []
            })),
            errorLines: [],
            skippedLines: [],
            summaryText: ''
          };
          attachVideoStatus = bootStatus;
          try {
            const finalStatus = await runSequentialAttachVideoProfiles({
              input,
              runId: bootRunId,
              getProfile: (pid) => getRuntimeProfileById(pid, 'xem'),
              ensurePicker: async (profile, sig) => {
              const ens = await ensurePickerTabInFlow(profile, sig, 'xem');
              return ens.ok
                ? ens
                : { ok: false, needsHuman: ens.failedResult.needsHuman, message: ens.failedResult.message };
            },
              getProfileSignal: (pid) => handle.getProfileSignal(pid),
              getProfileAbortReason: (pid) => handle.getProfileAbortReason(pid),
              signal,
              onLog: emitLog,
              onShopsChanged: (pid) => sendToRenderer('event:shopsChanged', pid),
              formatHumanAbortMessage,
              createIdleStatus: createIdleAttachVideoStatus,
              onStatusChange: (next) => {
                attachVideoStatus = next;
              },
              runSingleProfile: ({ profile, pickerTabId, input: singleInput, signal: pSig, onStatusChange }) =>
                runAttachVideoMultiShop({
                  input: singleInput,
                  sidecar: ensureSidecar(),
                  sessionManager: sessionManager!,
                  tabManager: tabManager!,
                  profile,
                  openShopFn: (rk) => openShopFromPicker(flowDeps(), profile, pickerTabId, rk, pSig),
                  onStatusChange,
                  onLog: emitLog,
                  onShopsChanged: (pid) => sendToRenderer('event:shopsChanged', pid),
                  signal: pSig
                })
            });
            attachVideoStatus = finalStatus;
            return finalStatus;
          } catch (err) {
            const abortReason = getAbortReason();
            const rawMsg = err instanceof Error ? err.message : String(err);
            const finalMsg = abortReason ? formatHumanAbortMessage(abortReason) : rawMsg;
            if (!signal.aborted && !abortReason) {
              emitLog('error', 'productMan:startAttachVideo', rawMsg);
            }
            const failed: PmAttachVideoRunStatusDto = {
              ...attachVideoStatus,
              ok: false,
              running: false,
              needsHuman: Boolean(abortReason),
              phaseText: finalMsg,
              message: finalMsg,
              summaryText: attachVideoStatus.summaryText || finalMsg
            };
            attachVideoStatus = failed;
            return failed;
          }
        },
        lockProfileIds.length > 0 ? lockProfileIds : input.profileId
      );

      if (!Array.isArray((res as Partial<PmAttachVideoRunStatusDto>).shops)) {
        if (!flowCoordinator.isLaneBusy('xem_video') && String(attachVideoStatus.runId ?? '').startsWith('boot-')) {
          attachVideoStatus = {
            ...attachVideoStatus,
            ok: false,
            running: false,
            needsHuman: res.needsHuman,
            phaseText: res.message,
            message: res.message
          };
        }
        return {
          ...attachVideoStatus,
          ok: false,
          needsHuman: res.needsHuman,
          message: res.message
        };
      }
      return res;
    }
  );

  // Product Man IPC handlers (Upload Video Live & Video — Creator Center)
  ipcMain.handle('productMan:scanLiveVideoFolder', (_e, input: PmLiveVideoScanFolderInput) =>
    scanLiveVideoFolder(input)
  );

  ipcMain.handle('productMan:getLiveVideoUploadHistory', () =>
    getLiveVideoHistoryStore().getSnapshot()
  );

  ipcMain.handle(
    'productMan:clearLiveVideoUploadHistory',
    (_e, input?: PmLiveVideoClearHistoryInput) => getLiveVideoHistoryStore().clear(input)
  );

  ipcMain.handle('productMan:getLiveVideoFailedHistory', () =>
    getLiveVideoHistoryStore().getFailedSnapshot()
  );

  ipcMain.handle(
    'productMan:clearLiveVideoFailedHistory',
    (_e, input?: PmLiveVideoClearHistoryInput) => getLiveVideoHistoryStore().clearFailed(input)
  );

  ipcMain.handle('productMan:getLiveVideoUploadStatus', () => liveVideoUploadStatus);

  ipcMain.handle('productMan:stopLiveVideoUpload', () => {
    stopLaneFlowCore(
      'xem_live_video',
      'live-video-upload',
      'Đang yêu cầu dừng luồng Upload Video (Live & Video)...'
    );
  });

  ipcMain.handle(
    'productMan:startLiveVideoUpload',
    async (_e, input: PmLiveVideoUploadRunInput): Promise<PmLiveVideoUploadRunStatusDto> => {
      revealBrowserWindow({ focus: true });
      const jobs = normalizeLiveVideoJobs(input);
      const lockProfileIds = jobs.map((j) => j.profileId);
      const allBootTargets = jobs.flatMap((j) => j.targets);
      const res = await runExclusiveFlow<PmLiveVideoUploadRunStatusDto>(
        'xem_live_video',
        'productMan:startLiveVideoUpload',
        async (signal, getAbortReason, handle) => {
          const bootRunId = `boot-${randomUUID()}`;
          const effectiveParallel = Math.min(
            normalizeLiveVideoParallelCount(input.parallelCount),
            Math.max(1, jobs.length)
          );
          const isParallel = jobs.length > 1 && effectiveParallel > 1;
          const bootPhase = isParallel
            ? `Đang khởi chạy song song tối đa ${effectiveParallel}/${jobs.length} tài khoản (${allBootTargets.length} shop)...`
            : jobs.length > 1
              ? `Đang khởi chạy tuần tự ${jobs.length} tài khoản (${allBootTargets.length} shop)...`
              : 'Đang kiểm tra / mở danh sách shop (/portal/shop)...';
          const bootStatus: PmLiveVideoUploadRunStatusDto = {
            ...createIdleLiveVideoUploadStatus(),
            ok: true,
            running: true,
            runId: bootRunId,
            profileId: jobs[0]?.profileId ?? input.profileId,
            currentAccountIndex: 0,
            totalAccounts: jobs.length,
            currentProfileName: jobs[0]?.profileName ?? null,
            parallelCount: effectiveParallel,
            completedAccounts: 0,
            activeProfileNames: [],
            profileProgress: jobs.map((j) => ({
              profileId: j.profileId,
              profileName: j.profileName ?? `#${j.profileId}`,
              status: 'pending',
              currentShopIndex: 0,
              totalShops: j.targets.length,
              completedShops: 0,
              restrictedShops: 0,
              skippedShops: 0,
              failedShops: 0,
              publishedVideos: 0,
              failedVideos: 0,
              skippedVideos: 0,
              currentFileName: '',
              phaseText: 'Chờ đến lượt...',
              error: null
            })),
            currentShopIndex: 0,
            totalShops: allBootTargets.length,
            phaseText: bootPhase,
            message: bootPhase,
            needsHuman: false,
            shops: allBootTargets.map((t) => ({
              profileId: t.profileId,
              profileName: t.profileName,
              discoveredShopId: t.discoveredShopId,
              rowKey: t.rowKey,
              shopId: t.shopId ?? null,
              label: t.label,
              sheet: t.sheet ?? null,
              status: 'pending',
              stepLabel: 'Chờ',
              totalVideos: 0,
              publishedVideos: 0,
              failedVideos: 0,
              skippedVideos: 0,
              batchesRun: 0,
              items: [],
              summary: '',
              errorLines: []
            })),
            errorLines: [],
            summaryText: ''
          };
          liveVideoUploadStatus = bootStatus;
          try {
            const finalStatus = await runSequentialLiveVideoProfiles({
              input,
              runId: bootRunId,
              getProfile: (pid) => getRuntimeProfileById(pid, 'xem'),
              ensurePicker: async (profile, sig, opts) => {
                const ens = await ensurePickerForProfileInCurrentFlow(profile, sig, {
                  background: opts?.background ?? isParallel
                });
                return ens.ok
                  ? ens
                  : {
                      ok: false,
                      needsHuman: ens.failedResult.needsHuman,
                      message: ens.failedResult.message
                    };
              },
              getProfileSignal: (pid) => handle.getProfileSignal(pid),
              getProfileAbortReason: (pid) => handle.getProfileAbortReason(pid),
              signal,
              onLog: emitLog,
              onShopsChanged: (pid) => sendToRenderer('event:shopsChanged', pid),
              formatHumanAbortMessage,
              createIdleStatus: createIdleLiveVideoUploadStatus,
              onStatusChange: (next) => {
                liveVideoUploadStatus = next;
              },
              runSingleProfile: ({
                profile,
                pickerTabId,
                input: singleInput,
                signal: pSig,
                background,
                onStatusChange
              }) =>
                runLiveVideoUploadMultiShop({
                  input: singleInput,
                  sessionManager: sessionManager!,
                  tabManager: tabManager!,
                  profile,
                  background: Boolean(background),
                  openShopFn: (rk) =>
                    openShopFromPicker(flowDeps(), profile, pickerTabId, rk, pSig, {
                      background: Boolean(background)
                    }),
                  history: {
                    getUploadedCodes: (target) =>
                      getLiveVideoHistoryStore().getUploadedCodeSet(target),
                    recordPublished: (target, items) => {
                      getLiveVideoHistoryStore().recordPublished(target, items);
                    },
                    recordFailed: (target, items) => {
                      getLiveVideoHistoryStore().recordFailed(target, items);
                    }
                  },
                  onStatusChange,
                  onLog: emitLog,
                  signal: pSig
                })
            });
            liveVideoUploadStatus = finalStatus;
            return finalStatus;
          } catch (err) {
            const abortReason = getAbortReason();
            const rawMsg = err instanceof Error ? err.message : String(err);
            const finalMsg = abortReason ? formatHumanAbortMessage(abortReason) : rawMsg;
            if (!signal.aborted && !abortReason) {
              emitLog('error', 'productMan:startLiveVideoUpload', rawMsg);
            }
            const failed: PmLiveVideoUploadRunStatusDto = {
              ...liveVideoUploadStatus,
              ok: false,
              running: false,
              needsHuman: Boolean(abortReason),
              phaseText: finalMsg,
              message: finalMsg,
              summaryText: liveVideoUploadStatus.summaryText || finalMsg
            };
            liveVideoUploadStatus = failed;
            return failed;
          }
        },
        lockProfileIds.length > 0 ? lockProfileIds : input.profileId
      );

      if (!Array.isArray((res as Partial<PmLiveVideoUploadRunStatusDto>).shops)) {
        if (
          !flowCoordinator.isLaneBusy('xem_live_video') &&
          String(liveVideoUploadStatus.runId ?? '').startsWith('boot-')
        ) {
          liveVideoUploadStatus = {
            ...liveVideoUploadStatus,
            ok: false,
            running: false,
            needsHuman: res.needsHuman,
            phaseText: res.message,
            message: res.message
          };
        }
        return {
          ...liveVideoUploadStatus,
          ok: false,
          needsHuman: res.needsHuman,
          message: res.message
        };
      }
      return res;
    }
  );

  // Price Auction (Đấu Giá Rẻ Vô Địch) IPC handlers
  ipcMain.handle('productMan:getPriceAuctionStatus', () => priceAuctionStatus);

  ipcMain.handle('productMan:stopPriceAuction', () => {
    stopLaneFlowCore(
      'xem_price_auction',
      'price-auction',
      'Đang yêu cầu dừng luồng Tham gia Đấu Giá Rẻ Vô Địch...'
    );
  });

  ipcMain.handle(
    'productMan:startPriceAuction',
    async (_e, input: PmPriceAuctionRunInput): Promise<PmPriceAuctionRunStatusDto> => {
      revealBrowserWindow({ focus: true });
      const jobs = normalizePriceAuctionJobs(input);
      const lockProfileIds = jobs.map((j) => j.profileId);
      const allBootTargets = jobs.flatMap((j) => j.targets);
      const res = await runExclusiveFlow<PmPriceAuctionRunStatusDto>(
        'xem_price_auction',
        'productMan:startPriceAuction',
        async (signal, getAbortReason, handle) => {
          const bootRunId = `boot-${randomUUID()}`;
          const effectiveParallel = Math.min(
            normalizePriceAuctionParallelCount(input.parallelCount),
            Math.max(1, jobs.length)
          );
          const isParallel = jobs.length > 1 && effectiveParallel > 1;
          const bootPhase = isParallel
            ? `Đang khởi chạy song song tối đa ${effectiveParallel}/${jobs.length} tài khoản (${allBootTargets.length} shop)...`
            : jobs.length > 1
              ? `Đang khởi chạy tuần tự ${jobs.length} tài khoản (${allBootTargets.length} shop)...`
              : 'Đang kiểm tra / mở danh sách shop (/portal/shop)...';
          const bootStatus: PmPriceAuctionRunStatusDto = {
            ...createIdlePriceAuctionStatus(),
            ok: true,
            running: true,
            runId: bootRunId,
            profileId: jobs[0]?.profileId ?? input.profileId,
            currentAccountIndex: 0,
            totalAccounts: jobs.length,
            currentProfileName: jobs[0]?.profileName ?? null,
            parallelCount: effectiveParallel,
            completedAccounts: 0,
            activeProfileNames: [],
            profileProgress: jobs.map((j) => ({
              profileId: j.profileId,
              profileName: j.profileName ?? `#${j.profileId}`,
              status: 'pending',
              currentShopIndex: 0,
              totalShops: j.targets.length,
              completedShops: 0,
              skippedShops: 0,
              failedShops: 0,
              nominatedProducts: 0,
              failedProducts: 0,
              currentProductName: '',
              phaseText: 'Chờ đến lượt...',
              error: null
            })),
            currentShopIndex: 0,
            totalShops: allBootTargets.length,
            phaseText: bootPhase,
            message: bootPhase,
            needsHuman: false,
            shops: allBootTargets.map((t) => ({
              profileId: t.profileId,
              profileName: t.profileName,
              discoveredShopId: t.discoveredShopId,
              rowKey: t.rowKey,
              shopId: t.shopId ?? null,
              label: t.label,
              status: 'pending',
              stepLabel: 'Chờ',
              homeAuctionCount: null,
              nominatedProducts: 0,
              failedProducts: 0,
              skippedProducts: 0,
              pagesVisited: 0,
              summary: '',
              errorLines: []
            })),
            errorLines: [],
            summaryText: ''
          };
          priceAuctionStatus = bootStatus;
          try {
            const finalStatus = await runSequentialPriceAuctionProfiles({
              input,
              runId: bootRunId,
              getProfile: (pid) => getRuntimeProfileById(pid, 'xem'),
              ensurePicker: async (profile, sig, opts) => {
                const ens = await ensurePickerForProfileInCurrentFlow(profile, sig, {
                  background: opts?.background ?? isParallel
                });
                return ens.ok
                  ? ens
                  : {
                      ok: false,
                      needsHuman: ens.failedResult.needsHuman,
                      message: ens.failedResult.message
                    };
              },
              getProfileSignal: (pid) => handle.getProfileSignal(pid),
              getProfileAbortReason: (pid) => handle.getProfileAbortReason(pid),
              signal,
              onLog: emitLog,
              onShopsChanged: (pid) => sendToRenderer('event:shopsChanged', pid),
              formatHumanAbortMessage,
              createIdleStatus: createIdlePriceAuctionStatus,
              onStatusChange: (next) => {
                priceAuctionStatus = next;
              },
              runSingleProfile: ({
                profile,
                pickerTabId,
                input: singleInput,
                signal: pSig,
                background,
                onStatusChange
              }) =>
                runPriceAuctionMultiShop({
                  input: singleInput,
                  sessionManager: sessionManager!,
                  tabManager: tabManager!,
                  profile,
                  openShopFn: (rk) =>
                    openShopFromPicker(flowDeps(), profile, pickerTabId, rk, pSig, {
                      background: Boolean(background)
                    }),
                  onStatusChange,
                  onLog: emitLog,
                  signal: pSig
                })
            });
            priceAuctionStatus = finalStatus;
            return finalStatus;
          } catch (err) {
            const abortReason = getAbortReason();
            const rawMsg = err instanceof Error ? err.message : String(err);
            const finalMsg = abortReason ? formatHumanAbortMessage(abortReason) : rawMsg;
            if (!signal.aborted && !abortReason) {
              emitLog('error', 'productMan:startPriceAuction', rawMsg);
            }
            const failed: PmPriceAuctionRunStatusDto = {
              ...priceAuctionStatus,
              ok: false,
              running: false,
              needsHuman: Boolean(abortReason),
              phaseText: finalMsg,
              message: finalMsg,
              summaryText: priceAuctionStatus.summaryText || finalMsg
            };
            priceAuctionStatus = failed;
            return failed;
          }
        },
        lockProfileIds.length > 0 ? lockProfileIds : input.profileId
      );

      if (!Array.isArray((res as Partial<PmPriceAuctionRunStatusDto>).shops)) {
        if (
          !flowCoordinator.isLaneBusy('xem_price_auction') &&
          String(priceAuctionStatus.runId ?? '').startsWith('boot-')
        ) {
          priceAuctionStatus = {
            ...priceAuctionStatus,
            ok: false,
            running: false,
            needsHuman: Boolean(res.needsHuman),
            phaseText: res.message,
            message: res.message
          };
        }
        return {
          ...priceAuctionStatus,
          ok: false,
          needsHuman: Boolean(res.needsHuman),
          message: res.message
        };
      }
      return res;
    }
  );

  // Orders O1 IPC handlers
  ipcMain.handle('orders:readShopList', (_e, profileId: number): Promise<FlowActionResult> => {
    revealBrowserWindow({ focus: true });
    return openShopListForProfile(profileId, 'orders');
  });

  ipcMain.handle(
    'orders:startCheck',
    async (_e, input: OrdersCheckRunInput): Promise<FlowActionResult> => {
      revealBrowserWindow({ focus: true });
      return startOrdersCheckInternal(input);
    }
  );

  ipcMain.handle(
    'orders:startMultiCheck',
    async (_e, input: OrdersMultiCheckRunInput): Promise<FlowActionResult> => {
      revealBrowserWindow({ focus: true });
      return startOrdersMultiCheckInternal(input);
    }
  );

  ipcMain.handle('orders:getCheckStatus', () => ordersCheckStatus);

  ipcMain.handle('orders:stopCheck', (): FlowActionResult => {
    const wasRunning = stopLaneFlowCore('orders', 'orders', 'Đang yêu cầu dừng luồng kiểm tra đơn hàng...');
    return {
      ok: true,
      message: wasRunning
        ? 'Đã gửi yêu cầu dừng kiểm tra đơn hàng.'
        : 'Không có lượt kiểm tra đơn hàng nào đang chạy.'
    };
  });

  ipcMain.handle('orders:listShopStates', (_e, profileId?: number | null) =>
    ensureSidecar().ordersListShopStates({ profileId: profileId ?? null })
  );

  ipcMain.handle('orders:query', (_e, input?: OrdersQueryInput) =>
    ensureSidecar().ordersQuery(input ?? {})
  );

  ipcMain.handle('orders:getStats', (_e, input?: OrdersStatsInput) =>
    ensureSidecar().ordersGetStats(input ?? {})
  );

  ipcMain.handle('orders:listReturnCodes', (_e, input?: OrdersListReturnCodesInput) =>
    ensureSidecar().ordersListReturnCodes(input ?? {})
  );

  ipcMain.handle('orders:pushPendingToHub', (_e, input?: OrdersPushPendingInput) =>
    ensureSidecar().ordersPushPendingToHub(input ?? {})
  );

  ipcMain.handle('orders:exportCsv', async (_e, input?: OrdersExportCsvRequestDto) => {
    const today = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const defaultPath = `orders-${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}.csv`;
    const saveOpts: Electron.SaveDialogOptions = {
      title: 'Xuất danh sách đơn hàng ra CSV',
      defaultPath,
      filters: [{ name: 'CSV (*.csv)', extensions: ['csv'] }]
    };
    const dlg =
      mainWindow && !mainWindow.isDestroyed()
        ? await dialog.showSaveDialog(mainWindow, saveOpts)
        : await dialog.showSaveDialog(saveOpts);
    if (dlg.canceled || !dlg.filePath) {
      return { canceled: true, filePath: null, rowCount: 0 };
    }
    const res = await ensureSidecar().ordersExportCsv({
      ...(input ?? {}),
      filePath: dlg.filePath
    });
    emitLog('success', 'orders', `Đã xuất ${res.rowCount} đơn hàng ra ${res.filePath}`);
    return {
      canceled: false,
      filePath: res.filePath,
      rowCount: res.rowCount
    };
  });

  // Orders O2 + O3 IPC handlers
  ipcMain.handle('orders:getProfileSettings', (_e, profileId: number) =>
    ensureSidecar().ordersGetProfileSettings(profileId)
  );

  ipcMain.handle('orders:saveProfileSettings', (_e, input: OrdersSaveProfileSettingsInput) =>
    ensureSidecar().ordersSaveProfileSettings(input)
  );

  ipcMain.handle('orders:pickInvoiceDir', async (_e, defaultPath?: string | null) => {
    const res = await runOpenDialog({
      title: 'Chọn thư mục lưu phiếu giao hàng (PDF)',
      defaultPath: defaultPath?.trim() || undefined,
      properties: ['openDirectory', 'createDirectory']
    });
    return {
      canceled: res.canceled,
      dirPath: res.canceled ? null : (res.filePaths[0] ?? null)
    };
  });

  ipcMain.handle('orders:listPickupAlerts', (_e, input?: OrdersListPickupAlertsInput) =>
    ensureSidecar().ordersListPickupAlerts(input ?? {})
  );

  ipcMain.handle('orders:dismissPickupAlert', (_e, profileId: number, shopLogin: string) =>
    ensureSidecar().ordersDismissPickupAlert({ profileId, shopLogin })
  );

  // Orders O4 IPC handlers
  ipcMain.handle('orders:getGsheetConfig', () => ensureSidecar().ordersGetGsheetConfig());
  ipcMain.handle('orders:saveGsheetConfig', (_e, input: OrdersSaveGsheetConfigInput) =>
    ensureSidecar().ordersSaveGsheetConfig(input)
  );
  ipcMain.handle('orders:pullGsheetConfigFromHub', () =>
    ensureSidecar().ordersPullGsheetConfigFromHub()
  );
  ipcMain.handle('orders:getNotifyConfig', () => ensureSidecar().ordersGetNotifyConfig());
  ipcMain.handle('orders:saveNotifyConfig', (_e, input: OrdersSaveNotifyConfigInput) =>
    ensureSidecar().ordersSaveNotifyConfig(input)
  );
  ipcMain.handle('orders:testNotifyWebhook', (_e, input: OrdersTestNotifyWebhookInput) =>
    ensureSidecar().ordersTestNotifyWebhook(input)
  );
  ipcMain.handle('orders:pushToGsheet', (_e, input?: OrdersPushToGsheetInput) =>
    ensureSidecar().ordersPushToGsheet(input ?? {})
  );
  ipcMain.handle('orders:resetGsheetFlags', (_e, input?: OrdersResetGsheetFlagsInput) =>
    ensureSidecar().ordersResetGsheetFlags(input ?? {})
  );
  ipcMain.handle('orders:syncPickupAlerts', (_e, profileId: number) =>
    ensureSidecar().ordersSyncPickupAlerts(profileId)
  );
  ipcMain.handle('orders:getDashboardStats', (_e, input: OrdersDashboardStatsInput) =>
    ensureSidecar().ordersGetDashboardStats(input)
  );
  ipcMain.handle('orders:getPreparedByDay', (_e, input: OrdersPreparedByDayInput) =>
    ensureSidecar().ordersGetPreparedByDay(input)
  );
  ipcMain.handle('orders:getAutoLoopSettings', () =>
    ensureSidecar().ordersGetAutoLoopSettings()
  );
  ipcMain.handle(
    'orders:saveAutoLoopSettings',
    async (_e, input: OrdersAutoLoopSettingsDto) => {
      const saved = await ensureSidecar().ordersSaveAutoLoopSettings(input);
      const intervalMs = Math.max(1, saved.intervalMinutes || 1) * 60_000;
      setOrdersAutoLoopStatus({
        ...ordersAutoLoopStatus,
        enabled: saved.enabled,
        nextRunAt:
          saved.enabled && saved.profileIds.length > 0
            ? new Date((lastOrdersAutoLoopRunMs || Date.now()) + intervalMs).toISOString()
            : null
      });
      return saved;
    }
  );
  ipcMain.handle('orders:getAutoLoopStatus', () => ordersAutoLoopStatus);
  ipcMain.handle('orders:syncAccountsDirectory', (_e, input?: OrdersSyncDirectoryInput) =>
    ensureSidecar().ordersSyncAccountsDirectory(input ?? {})
  );

  ipcMain.handle('orders:openSlipFile', async (_e, filePath: string) => {
    const target = (filePath ?? '').trim();
    if (!target) {
      return { ok: false, error: 'Đường dẫn file phiếu trống.' };
    }
    if (!existsSync(target)) {
      return { ok: false, error: `Không tìm thấy file phiếu: ${target}` };
    }
    const err = await shell.openPath(target);
    return err === '' ? { ok: true, error: null } : { ok: false, error: err };
  });

  ipcMain.handle('orders:openInvoiceDir', async (_e, dirPath: string) => {
    const target = (dirPath ?? '').trim();
    if (!target) {
      return { ok: false, error: 'Đường dẫn thư mục phiếu trống.' };
    }
    if (!existsSync(target)) {
      return { ok: false, error: `Không tìm thấy thư mục phiếu: ${target}` };
    }
    const err = await shell.openPath(target);
    return err === '' ? { ok: true, error: null } : { ok: false, error: err };
  });

  ipcMain.handle(
    'orders:redownloadSlip',
    async (_e, input: OrdersRedownloadSlipInput): Promise<OrdersRedownloadSlipResultDto> => {
      const cleanSn = (input.orderSn ?? '').trim();
      if (!cleanSn) {
        return {
          ok: false,
          orderSn: '',
          saved: false,
          slipPath: null,
          error: 'Thiếu mã đơn hàng (orderSn).'
        };
      }

      const flowRes = await runExclusiveFlow<FlowActionResult & OrdersRedownloadSlipResultDto>(
        'orders',
        'orders:redownloadSlip',
        async (signal) => {
          const profile = await getRuntimeProfileById(input.profileId, 'orders');
          let shopTabId: string | null = null;
          let openedTemp = false;
          let openedSameTab = false;
          let keepForHuman = false;

          try {
            if (input.shopRowKey?.trim()) {
              const ens = await ensurePickerTabInFlow(profile, signal, 'orders');
              if (!ens.ok) {
                return {
                  ok: false,
                  message: ens.failedResult.message,
                  needsHuman: ens.failedResult.needsHuman,
                  orderSn: cleanSn,
                  saved: false,
                  slipPath: null,
                  error: ens.failedResult.message
                };
              }
              const openRes = await openShopFromPicker(
                flowDeps(),
                profile,
                ens.tabId,
                input.shopRowKey.trim(),
                signal
              );
              if (!openRes.ok || !openRes.tabId) {
                return {
                  ok: false,
                  message: openRes.message,
                  needsHuman: openRes.needsHuman,
                  orderSn: cleanSn,
                  saved: false,
                  slipPath: null,
                  error: openRes.message
                };
              }
              shopTabId = openRes.tabId;
              openedSameTab = openRes.sameTab === true;
              openedTemp = true;
            } else {
              const activeId = tabManager!.getActiveTabIdForProfile(input.profileId, 'orders');
              const activeTab = activeId ? tabManager!.getTab(activeId) : null;
              if (
                activeTab &&
                isBanhangUrl(activeTab.state.url) &&
                !isShopPickerUrl(activeTab.state.url)
              ) {
                shopTabId = activeTab.state.id;
              } else {
                const candidate = tabManager!
                  .listTabs()
                  .tabs.find(
                    (t) =>
                      t.profileId === input.profileId &&
                      t.lane === 'orders' &&
                      isBanhangUrl(t.url) &&
                      !isShopPickerUrl(t.url)
                  );
                shopTabId = candidate?.id ?? null;
              }
              if (!shopTabId) {
                const msg =
                  'Chưa có tab shop đang mở cho hồ sơ này (hãy truyền shopRowKey hoặc mở shop trước).';
                return {
                  ok: false,
                  message: msg,
                  orderSn: cleanSn,
                  saved: false,
                  slipPath: null,
                  error: msg
                };
              }
            }

            const wc = tabManager!.getWebContents(shopTabId);
            if (!wc || wc.isDestroyed()) {
              const msg = 'Tab shop đã đóng trước khi tải lại phiếu.';
              return {
                ok: false,
                message: msg,
                orderSn: cleanSn,
                saved: false,
                slipPath: null,
                error: msg
              };
            }

            const prepOps = createWebContentsPrepareTabOps(wc, tabManager!, shopTabId, profile.id);
            const dl = await redownloadSlipForOrder(prepOps, cleanSn, {
              onLog: emitLog,
              logPrefix: `[${profile.name}][${cleanSn}] `,
              signal
            });
            if (dl.captcha) {
              keepForHuman = true;
              tabManager!.activateTab(shopTabId);
              const msg = 'Phát hiện trang xác minh (/verify) khi tải lại phiếu.';
              return {
                ok: false,
                needsHuman: true,
                message: msg,
                orderSn: cleanSn,
                saved: false,
                slipPath: null,
                error: msg
              };
            }
            if (!dl.slipBase64) {
              const msg =
                dl.error ||
                (dl.found
                  ? dl.hasPrint
                    ? 'Không tải được dữ liệu PDF phiếu giao.'
                    : 'Đơn chưa có nút In phiếu giao.'
                  : 'Không tìm thấy đơn trong danh sách 10 trang gần nhất.');
              return {
                ok: false,
                message: msg,
                orderSn: cleanSn,
                saved: false,
                slipPath: null,
                error: msg
              };
            }

            const savedRes = await ensureSidecar().ordersSaveSlipPdf({
              profileId: input.profileId,
              orderSn: cleanSn,
              slipBase64: dl.slipBase64,
              invoiceDir: input.invoiceDir ?? null,
              uploadToHub: true
            });
            const msg = savedRes.saved
              ? `Đã tải lại và lưu phiếu đơn ${cleanSn}.`
              : savedRes.error || `Không lưu được phiếu đơn ${cleanSn}.`;
            return {
              ok: savedRes.saved,
              message: msg,
              orderSn: cleanSn,
              saved: savedRes.saved,
              slipPath: savedRes.slipPath,
              error: savedRes.error
            };
          } finally {
            if (openedTemp && shopTabId) {
              await closeOrReturnShopTab({
                tabManager: tabManager!,
                profile,
                tabId: shopTabId,
                sameTab: openedSameTab,
                keepForHuman,
                signal,
                returnUrl: getSellerReturnUrl(profile.loginType)
              });
            }
          }
        },
        input.profileId
      );

      return {
        ok: Boolean(flowRes.ok),
        orderSn: flowRes.orderSn ?? cleanSn,
        saved: Boolean(flowRes.saved),
        slipPath: flowRes.slipPath ?? null,
        error: flowRes.ok ? null : flowRes.error ?? flowRes.message
      };
    }
  );

  // Stage 4 Marketing IPC handlers
  ipcMain.handle('mkt:getSettings', () => ensureSidecar().mktGetSettings());
  ipcMain.handle('mkt:saveSettings', async (_e, input: MktGlobalSettingsDto) => {
    const saved = await ensureSidecar().mktSaveSettings(input);
    if (!saved.autoScheduleEnabled) {
      mktSchedulerEpoch += 1;
      mktAutoPausedByProfile.clear();
    }
    sendToRenderer('event:mktSettingsChanged', saved);
    return saved;
  });
  ipcMain.handle('mkt:setAutoScheduleProfileIds', async (_e, profileIds: number[]) => {
    const cleanIds = normalizeProfileIds(Array.isArray(profileIds) ? profileIds : []);
    const current = await ensureSidecar().mktGetSettings();
    const prevSet = new Set(normalizeProfileIds(current.autoScheduleProfileIds));
    for (const id of cleanIds) {
      if (!prevSet.has(id)) {
        mktAutoPausedByProfile.delete(id);
      }
    }
    const saved = await ensureSidecar().mktSaveSettings({
      ...current,
      autoScheduleProfileIds: cleanIds
    });
    if (cleanIds.length === 0) {
      mktSchedulerEpoch += 1;
    }
    sendToRenderer('event:mktSettingsChanged', saved);
    return saved;
  });
  ipcMain.handle('mkt:listProfiles', () => ensureSidecar().mktListProfiles());
  ipcMain.handle('mkt:importProfiles', () => ensureSidecar().mktImportProfiles());
  ipcMain.handle(
    'mkt:readShopList',
    (_e, profileId: number): Promise<FlowActionResult> =>
      openShopListForProfile(profileId, 'marketing')
  );
  ipcMain.handle('mkt:getConfig', (_e, profileId: number) =>
    ensureSidecar().mktGetConfig(profileId)
  );
  ipcMain.handle('mkt:saveConfig', (_e, input: MktSaveConfigInput) =>
    ensureSidecar().mktSaveConfig(input)
  );
  ipcMain.handle('mkt:listShopResultsByDay', (_e, input: MktListShopResultsByDayInput) =>
    ensureSidecar().mktListShopResultsByDay(input)
  );
  ipcMain.handle('mkt:resetProgress', (_e, input: MktResetProgressInput) =>
    ensureSidecar().mktResetProgress(input)
  );
  ipcMain.handle('mkt:syncHubProfiles', () => ensureSidecar().mktSyncHubProfiles());
  ipcMain.handle('mkt:getRunStatus', () => mktRunStatus);
  ipcMain.handle('mkt:stopRun', (): FlowActionResult => {
    const wasRunning = stopLaneFlowCore('marketing', 'marketing', 'Đang yêu cầu dừng luồng Marketing...');
    return {
      ok: true,
      message: wasRunning
        ? 'Đã gửi yêu cầu dừng luồng Marketing.'
        : 'Không có lượt Marketing nào đang chạy.'
    };
  });
  ipcMain.handle('mkt:startRun', async (_e, input: MktRunInput): Promise<MktRunStatusDto> => {
    revealBrowserWindow({ focus: true });
    return startMarketingRunInternal(input);
  });

  // Stage 5 Harvest IPC handlers
  ipcMain.handle('harvest:getSettings', () => ensureSidecar().harvestGetSettings());
  ipcMain.handle('harvest:saveSettings', (_e, input: HarvestSettingsDto) =>
    ensureSidecar().harvestSaveSettings(input)
  );
  ipcMain.handle('harvest:pickWorkbook', async (_e, defaultPath?: string) => {
    const res = await runOpenDialog({
      title: 'Chọn file Excel nguồn Harvest (.xlsx)',
      defaultPath: defaultPath?.trim() || undefined,
      properties: ['openFile'],
      filters: [{ name: 'Excel', extensions: ['xlsx', 'xlsm'] }]
    });
    return res.canceled ? null : (res.filePaths[0] ?? null);
  });
  ipcMain.handle('harvest:pickDirectory', async (_e, defaultPath?: string, title?: string) => {
    const res = await runOpenDialog({
      title: title?.trim() || 'Chọn thư mục lưu media Harvest',
      defaultPath: defaultPath?.trim() || undefined,
      properties: ['openDirectory', 'createDirectory']
    });
    return res.canceled ? null : (res.filePaths[0] ?? null);
  });
  ipcMain.handle('harvest:scanWorkbook', (_e, input?: HarvestScanWorkbookInput) =>
    ensureSidecar().harvestScanWorkbook(input ?? {})
  );
  ipcMain.handle('harvest:getStats', (_e, input?: HarvestGetStatsInput) =>
    ensureSidecar().harvestGetStats(input ?? {})
  );
  ipcMain.handle('harvest:flushOutbox', (_e, timeoutMs?: number) =>
    ensureSidecar().harvestFlushOutbox(timeoutMs)
  );
  ipcMain.handle('harvest:requeueFailed', () => ensureSidecar().harvestRequeueFailed());
  ipcMain.handle('harvest:resetSheets', (_e, input?: HarvestResetSheetsInput) =>
    ensureSidecar().harvestResetSheets(input ?? {})
  );
  ipcMain.handle('harvest:retrySkipped', (_e, input?: HarvestResetSheetsInput) =>
    ensureSidecar().harvestRetrySkipped(input ?? {})
  );
  ipcMain.handle('harvest:getRunStatus', () => harvestRunStatus);
  ipcMain.handle(
    'harvest:switchErrorAccount',
    async (_e, input: HarvestSwitchErrorAccountInput): Promise<HarvestSwitchErrorAccountResultDto> => {
      const accountId = Number(input?.accountId);
      if (!Number.isInteger(accountId) || accountId <= 0) {
        throw new Error('accountId không hợp lệ.');
      }

      const reason = input.reason?.trim() || 'Báo lỗi thủ công (403 / Captcha / Verify)';
      await ensureSidecar().harvestMarkAccountState({
        accountId,
        lastError: reason,
        captchaUrl: input.currentUrl?.trim() || null,
        touchLastUsed: true
      });

      const targetProfileId = -accountId;
      const openHarvestTabs = tabManager!
        .listTabs()
        .tabs.filter((t) => t.lane === 'harvest' && t.profileId === targetProfileId);
      for (const t of openHarvestTabs) {
        tabManager!.closeTab(t.id);
      }

      if (activeHarvestEvictAccount) {
        activeHarvestEvictAccount(accountId, reason);
        return {
          ok: true,
          switchedAccountId: accountId,
          message: `Đã chuyển acc #${accountId} vào mục lỗi và đổi sang acc khác.`
        };
      }

      const nextQuarantined = new Set(harvestRunStatus.quarantinedAccountIds ?? []);
      nextQuarantined.add(accountId);
      setHarvestRunStatus({
        ...harvestRunStatus,
        quarantinedAccountIds: [...nextQuarantined]
      });

      const bundle = await ensureSidecar().harvestGetAccountsBundle();
      const nextAcc = bundle.accounts
        .filter((a) => !a.disabled && !a.lastError && !a.captchaUrl && a.id !== accountId)
        .sort((a, b) => a.lastUsedTick - b.lastUsedTick || a.id - b.id)[0];

      if (!nextAcc) {
        return {
          ok: true,
          switchedAccountId: accountId,
          nextAccountId: null,
          message: `Đã chuyển acc #${accountId} vào mục lỗi. Không còn acc khả dụng khác.`
        };
      }

      const proxyRes = await ensureSidecar().harvestResolveAccountProxy({
        accountId: nextAcc.id,
        preferFresh: false
      });
      if (!proxyRes.ok) {
        return {
          ok: true,
          switchedAccountId: accountId,
          nextAccountId: null,
          message: `Đã chuyển acc #${accountId} vào mục lỗi. Không cấp được proxy cho acc ${nextAcc.displayName}.`
        };
      }

      const runtimeProfile = toHarvestBuyerRuntimeProfile(nextAcc, proxyRes.proxyUrl);
      await sessionManager!.applyProxyForProfile(runtimeProfile);
      await ensureSidecar().harvestMarkAccountState({
        accountId: nextAcc.id,
        touchLastUsed: true
      });

      let openUrl = SHOPEE_BUYER_HOME_URL;
      const candUrl = input.currentUrl?.trim() ?? '';
      if (candUrl) {
        try {
          const parsed = new URL(candUrl);
          const host = parsed.hostname.toLowerCase();
          const path = parsed.pathname.toLowerCase();
          if (
            (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
            (host === 'shopee.vn' || host.endsWith('.shopee.vn')) &&
            !path.includes('/verify') &&
            !path.includes('/buyer/login')
          ) {
            openUrl = parsed.toString();
          }
        } catch {
          // fallback to home
        }
      }

      await tabManager!.openTab(runtimeProfile, openUrl, {
        activate: true,
        role: 'general'
      });

      return {
        ok: true,
        switchedAccountId: accountId,
        nextAccountId: nextAcc.id,
        nextAccountName: nextAcc.displayName,
        message: `Đã chuyển acc #${accountId} vào mục lỗi và mở acc ${nextAcc.displayName}.`
      };
    }
  );
  ipcMain.handle('harvest:stopRun', (): FlowActionResult => {
    const activeAction = flowCoordinator.getLaneAction('harvest');
    if (activeAction === 'harvest:checkAccounts') {
      return {
        ok: false,
        message: 'Đang chạy Check Acc (không phải Scrape Data) — hãy bấm Dừng ở mục Check Acc.'
      };
    }
    const wasRunning =
      activeAction === 'harvest:run' &&
      stopLaneFlowCore('harvest', 'harvest', 'Đang yêu cầu dừng luồng Harvest...');
    return {
      ok: true,
      message: wasRunning
        ? 'Đã gửi yêu cầu dừng luồng Harvest.'
        : 'Không có lượt Harvest nào đang chạy.'
    };
  });
  ipcMain.handle(
    'harvest:startRun',
    async (_e, input: HarvestRunInput): Promise<HarvestRunStatusDto> => {
      revealBrowserWindow({ focus: true });
      return startHarvestRunInternal(input);
    }
  );
  ipcMain.handle('harvest:getAccountsBundle', () => ensureSidecar().harvestGetAccountsBundle());
  ipcMain.handle('harvest:saveAccount', (_e, input: HarvestSaveBuyerAccountInput) =>
    ensureSidecar().harvestSaveAccount(input)
  );
  ipcMain.handle('harvest:deleteAccounts', (_e, accountIds: number[]) => {
    if (flowCoordinator.isLaneBusy('harvest')) {
      throw new Error('Luồng Harvest đang chạy — hãy bấm Dừng trước khi xoá tài khoản.');
    }
    return ensureSidecar().harvestDeleteAccounts(accountIds);
  });
  ipcMain.handle('harvest:reenableAccounts', (_e, accountIds: number[]) =>
    ensureSidecar().harvestReenableAccounts(accountIds)
  );
  ipcMain.handle('harvest:bulkImportAccounts', (_e, input: HarvestBulkImportAccountsInput) =>
    ensureSidecar().harvestBulkImportAccounts(input)
  );
  ipcMain.handle('harvest:importLegacyAccounts', async (_e, customFilePath?: string | null) => {
    const sidecar = ensureSidecar();
    const res = await sidecar.harvestImportLegacyAccounts(customFilePath);
    if (!res.ok) return res;

    let cookiesCopied = 0;
    let sessionsOk = 0;
    try {
      const bundle = await sidecar.harvestGetAccountsBundle();
      const allIds = bundle.accounts.map((a) => a.id);
      const batchSize = 25;
      for (let i = 0; i < allIds.length; i += batchSize) {
        const chunk = allIds.slice(i, i + batchSize);
        const cookieRes = await sidecar.harvestReadLegacyProfileCookies({ accountIds: chunk });
        for (const item of cookieRes.accounts) {
          if (!item.cookies.length) continue;
          const injected = await injectLegacyShopeeCookies(
            `persist:harvest-buyer-${item.accountId}`,
            item.cookies
          );
          if (injected.injected > 0) cookiesCopied++;
          if (injected.hasSession) sessionsOk++;
        }
      }
    } catch {
      // Keep account import result even if legacy cookie copy fails partially.
    }

    return {
      ...res,
      importedSessions: sessionsOk,
      message: `${res.message} Đã chép phiên đăng nhập cho ${sessionsOk}/${cookiesCopied} tài khoản.`
    };
  });
  ipcMain.handle('harvest:pickLegacyJsonFile', async () => {
    const res = await runOpenDialog({
      title: 'Chọn file accounts.json cũ để nhập',
      properties: ['openFile'],
      filters: [{ name: 'JSON', extensions: ['json'] }]
    });
    return res.canceled ? null : (res.filePaths[0] ?? null);
  });
  ipcMain.handle('harvest:saveProxyPool', (_e, input: HarvestSaveProxyPoolInput) =>
    ensureSidecar().harvestSaveProxyPool(input)
  );
  ipcMain.handle('harvest:testProxies', (_e, input?: HarvestTestProxiesInput) =>
    ensureSidecar().harvestTestProxies(input ?? {})
  );
  ipcMain.handle(
    'harvest:openAccountBrowser',
    async (
      _e,
      input: { accountId: number; target?: 'login' | 'captcha' | 'home'; autoLogin?: boolean }
    ): Promise<FlowActionResult> => {
      try {
        const bundle = await ensureSidecar().harvestGetAccountsBundle();
        const account = bundle.accounts.find((a) => a.id === input.accountId);
        if (!account) {
          return { ok: false, message: `Không tìm thấy tài khoản Buyer #${input.accountId}.` };
        }

        const proxyRes = await ensureSidecar().harvestResolveAccountProxy({
          accountId: account.id
        });
        if (!proxyRes.ok) {
          return {
            ok: false,
            message: proxyRes.error || 'Không cấp được proxy cho tài khoản Buyer.'
          };
        }

        const runtimeProfile = toHarvestBuyerRuntimeProfile(account, proxyRes.proxyUrl);

        const target = input.target ?? 'login';
        const targetUrl =
          target === 'captcha' && account.captchaUrl?.trim()
            ? account.captchaUrl.trim()
            : target === 'home'
              ? SHOPEE_BUYER_HOME_URL
              : SHOPEE_BUYER_LOGIN_URL;

        const existingTab = tabManager!
          .listTabs()
          .tabs.find((t) => t.partitionKey === runtimeProfile.partitionKey);

        revealBrowserWindow({ focus: true });

        let tabId: string;
        if (existingTab) {
          await sessionManager!.applyProxyForProfile(runtimeProfile);
          tabId = existingTab.id;
          tabManager!.activateTab(tabId, { force: true });
          tabManager!.navigate(tabId, targetUrl);
        } else {
          const opened = await tabManager!.openTab(runtimeProfile, targetUrl, {
            activate: true,
            role: 'general'
          });
          tabId = opened.id;
        }

        emitHarvestLog(
          'info',
          'harvest-buyer',
          `[${account.displayName}] Mở tab Buyer (${proxyRes.maskedProxy}) → ${targetUrl}`
        );

        if (input.autoLogin) {
          const loginRes = await ensureBuyerLoggedIn({
            partitionKey: runtimeProfile.partitionKey,
            displayName: account.displayName,
            openWithShopeeAccount: account.openWithShopeeAccount,
            shopeeAccountLogin: account.shopeeAccountLogin,
            deps: createBuyerLoginDeps(tabId)
          });
          if (loginRes.outcome === 'logged_in') {
            return {
              ok: true,
              tabId,
              message: loginRes.alreadyLoggedIn
                ? `[${account.displayName}] Phiên Buyer đang hoạt động (${proxyRes.maskedProxy}).`
                : `[${account.displayName}] Đăng nhập Buyer thành công (${proxyRes.maskedProxy}).`
            };
          }
          if (loginRes.outcome === 'skipped_no_credentials') {
            return {
              ok: true,
              tabId,
              message: `[${account.displayName}] Đã mở trình duyệt (bỏ qua tự đăng nhập do tắt hoặc thiếu mật khẩu).`
            };
          }
          return {
            ok: false,
            tabId,
            needsHuman: loginRes.outcome === 'needs_manual',
            message: `[${account.displayName}] ${loginRes.reason || loginRes.outcome}`
          };
        }

        return {
          ok: true,
          tabId,
          message: `Đã mở trình duyệt cho "${account.displayName}" (${proxyRes.maskedProxy}).`
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, message: msg };
      }
    }
  );
  ipcMain.handle('harvest:clearAccountCookies', async (_e, accountId: number) => {
    if (flowCoordinator.isLaneBusy('harvest')) {
      throw new Error('Luồng Harvest đang chạy — hãy bấm Dừng trước khi xoá cookie tài khoản.');
    }
    const partitionKey = `persist:harvest-buyer-${accountId}`;
    const closedTabs = closeTabsForPartition(partitionKey);
    const clearedCookies = await sessionManager!.clearPartitionCookies(partitionKey);
    emitHarvestLog(
      'info',
      'harvest-buyer',
      `Đã xoá ${clearedCookies} cookie và đóng ${closedTabs} tab của Buyer #${accountId}.`
    );
    return { clearedCookies, closedTabs };
  });
  ipcMain.handle(
    'harvest:getAccountSessionStatuses',
    async (
      _e,
      accountIds?: number[]
    ): Promise<Record<number, { hasSessionCookie: boolean; cookieCount: number }>> => {
      const targetIds =
        accountIds && accountIds.length > 0
          ? accountIds
          : (await ensureSidecar().harvestGetAccountsBundle()).accounts.map((a) => a.id);
      const result: Record<number, { hasSessionCookie: boolean; cookieCount: number }> = {};
      await Promise.all(
        targetIds.map(async (id) => {
          try {
            result[id] = await getBuyerSessionStatus(`persist:harvest-buyer-${id}`);
          } catch {
            result[id] = { hasSessionCookie: false, cookieCount: 0 };
          }
        })
      );
      return result;
    }
  );
  ipcMain.handle('harvest:getCheckSettings', () => ensureSidecar().harvestGetCheckSettings());
  ipcMain.handle('harvest:saveCheckSettings', (_e, input: HarvestCheckSettingsDto) =>
    ensureSidecar().harvestSaveCheckSettings(input)
  );
  ipcMain.handle('harvest:listCheckOkAccounts', () => ensureSidecar().harvestListCheckOk());
  ipcMain.handle('harvest:deleteCheckOkAccounts', (_e, ids: number[]) =>
    ensureSidecar().harvestDeleteCheckOk(ids)
  );
  ipcMain.handle(
    'harvest:saveCheckedOkToPool',
    async (_e, ids: number[]): Promise<HarvestSaveCheckedOkResultDto> => {
      const beforeBundle = await ensureSidecar().harvestGetAccountsBundle();
      const knownUsernames = new Set(
        beforeBundle.accounts
          .map((a) => a.username.trim().toLowerCase())
          .filter(Boolean)
      );
      const items = await ensureSidecar().harvestPromoteCheckOk(ids);
      let added = 0;
      let updated = 0;
      let copiedCookieAccounts = 0;
      let missingSessionCount = 0;
      const toDeleteCheckIds: number[] = [];

      for (const item of items) {
        const uname = item.buyerAccount.username.trim().toLowerCase();
        if (uname && knownUsernames.has(uname)) {
          updated++;
        } else {
          added++;
          if (uname) knownUsernames.add(uname);
        }

        const hasLive = await hasBuyerSessionCookie(item.partitionKeyFrom).catch(() => false);
        if (hasLive) {
          await copyShopeeCookiesBetweenPartitions(
            item.partitionKeyFrom,
            item.buyerAccount.partitionKey
          );
          await sessionManager!.clearPartitionCookies(item.partitionKeyFrom).catch(() => undefined);
          copiedCookieAccounts++;
          toDeleteCheckIds.push(item.checkOkId);
        } else {
          missingSessionCount++;
        }
      }

      if (toDeleteCheckIds.length > 0) {
        await ensureSidecar().harvestDeleteCheckOk(toDeleteCheckIds);
      }

      const parts = [
        `Thêm ${added}, cập nhật ${updated} tài khoản`,
        `chuyển cookie ${copiedCookieAccounts}`
      ];
      if (missingSessionCount > 0) {
        parts.push(`${missingSessionCount} acc thiếu cookie phiên trong phân vùng check`);
      }
      const message = `${parts.join(', ')}.`;
      emitHarvestCheckLog('success', 'harvest-check', message);
      return {
        added,
        updated,
        copiedCookieAccounts,
        missingSessionCount,
        message
      };
    }
  );
  ipcMain.handle(
    'harvest:startCheckAccounts',
    async (_e, input: HarvestCheckRunInput): Promise<HarvestCheckRunStatusDto> => {
      revealBrowserWindow({ focus: true });
      const res = await runExclusiveFlow<FlowActionResult & HarvestCheckRunStatusDto>(
        'harvest',
        'harvest:checkAccounts',
        async (signal) => {
          const bootStatus: HarvestCheckRunStatusDto = {
            ...createIdleHarvestCheckStatus(),
            running: true,
            runId: `boot-${randomUUID()}`,
            phaseText: 'Đang chuẩn bị chạy Check Acc...',
            message: 'Đang chuẩn bị chạy Check Acc...'
          };
          setHarvestCheckStatus(bootStatus);
          try {
            const finalStatus = await runHarvestCheckAccountFlow(input, {
              sidecar: ensureSidecar(),
              clearPartitionCookies: (partitionKey) =>
                sessionManager!.clearPartitionCookies(partitionKey),
              applyProxyForProfile: (profile) => sessionManager!.applyProxyForProfile(profile),
              openTabForProfile: async (profile, initialUrl) => {
                const opened = await tabManager!.openTab(profile, initialUrl, {
                  activate: false,
                  role: 'general'
                });
                return { tabId: opened.id };
              },
              closeTab: (tabId) => tabManager!.closeTab(tabId),
              ensureBuyerLoggedIn: async ({ partitionKey, displayName, loginLine, tabId, signal: sig }) =>
                ensureBuyerLoggedIn({
                  partitionKey,
                  displayName,
                  openWithShopeeAccount: true,
                  shopeeAccountLogin: loginLine,
                  forceFormCheck: true,
                  signal: sig,
                  deps: createBuyerLoginDeps(tabId)
                }),
              onStatusChange: setHarvestCheckStatus,
              onLog: emitHarvestCheckLog,
              signal
            });
            setHarvestCheckStatus(finalStatus);
            return finalStatus;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const failed: HarvestCheckRunStatusDto = {
              ...harvestCheckStatus,
              running: false,
              ok: false,
              phaseText: msg,
              message: msg
            };
            setHarvestCheckStatus(failed);
            return failed;
          }
        },
        []
      );

      if (typeof (res as Partial<HarvestCheckRunStatusDto>).running !== 'boolean') {
        return {
          ...harvestCheckStatus,
          ok: false,
          message: res.message,
          phaseText: res.message
        };
      }
      return res;
    }
  );
  ipcMain.handle('harvest:stopCheckAccounts', (): FlowActionResult => {
    const activeAction = flowCoordinator.getLaneAction('harvest');
    if (activeAction !== 'harvest:checkAccounts') {
      return {
        ok: true,
        message: 'Không có lượt Check Acc nào đang chạy.'
      };
    }
    flowCoordinator.abortLane('harvest');
    setHarvestCheckStatus({
      ...harvestCheckStatus,
      phaseText: 'Đang dừng Check Acc...',
      message: 'Đang dừng Check Acc...'
    });
    return { ok: true, message: 'Đã gửi yêu cầu dừng Check Acc.' };
  });
  ipcMain.handle('harvest:getCheckAccountsStatus', () => harvestCheckStatus);
}

async function ensurePickerForProfileInCurrentFlow(
  profile: BrowserProfileDto,
  signal: AbortSignal,
  opts?: { background?: boolean }
): Promise<{ ok: true; tabId: string } | { ok: false; failedResult: FlowActionResult }> {
  const isBg = Boolean(opts?.background);
  const moduleLane = profile.lane;
  const res = await ensureShopListTab(
    profile,
    {
      findValidPickerTab: (pid) => {
        const picker = tabManager!.findPickerTab(pid, moduleLane);
        if (!picker || picker.state.attentionRequired) return null;
        return { id: picker.state.id, url: picker.state.url };
      },
      findValidBanhangTab: (pid) => {
        const found = tabManager!.listTabs().tabs.find(
          (t) =>
            t.profileId === pid &&
            t.lane === moduleLane &&
            isBanhangUrl(t.url) &&
            !t.attentionRequired
        );
        return found ? { id: found.id, url: found.url } : null;
      },
      findExistingLoginTab: (pid) => findExistingLoginTabForLane(pid, moduleLane),
      autoLoginDirect: runSellerAutoLoginOnTab,
      handleVerifyTab: (p, tid, url) => checkTabVerifyAndMaybeOpenHotmail(p, tid, url),
      activateTab: (tid) => {
        if (!isBg) tabManager!.activateTab(tid);
      },
      navigateTab: async (tid, url) => {
        tabManager!.navigate(tid, url);
      },
      openTab: async (p, url, role) => {
        const opened = await tabManager!.openTab(p, url, {
          activate: isBg ? !tabManager!.listTabs().activeTabId : true,
          role
        });
        return { id: opened.id };
      },
      waitForTabFinishLoad: (tid, timeoutMs, s) =>
        tabManager!.waitForTabFinishLoad(tid, timeoutMs, s),
      getTabUrl: (tid) =>
        tabManager!.getWebContents(tid)?.getURL() ?? tabManager!.getTab(tid)?.state.url ?? null,
      closeTab: (tid) => tabManager!.closeTab(tid),
      cleanupStaleEntryTabs: (pid, keepTabId) => {
        tabManager!.closeSubaccountAndLoginTabs(pid, keepTabId, { activate: !isBg }, moduleLane);
      },
      readShopeeCookie: (partitionKey, name) =>
        sessionManager!.readShopeeCookie(partitionKey, name),
      runSubaccountSso: async (p, s) => {
        let subTab = tabManager!.findSubaccountTab(p.id, moduleLane);
        if (!subTab) {
          const opened = await tabManager!.openTab(p, SUBACCOUNT_URL, {
            activate: isBg ? !tabManager!.listTabs().activeTabId : true,
            role: 'general'
          });
          await tabManager!.waitForTabFinishLoad(opened.id, 20_000, s);
          subTab = tabManager!.getTab(opened.id) ?? null;
        }
        if (!subTab) {
          return { ok: false, message: 'Không mở được tab Subaccount.' };
        }
        return gotoSellerCentreFromSubaccount(flowDeps(), p, subTab.state.id, s, {
          background: isBg
        });
      },
      withLoginAttentionSuppressed: createScopedLoginAttentionSuppressor(profile.id, moduleLane),
      onLog: emitLog
    },
    { signal }
  );
  if (res.ok && res.tabId) {
    autoSsoCoordinator.clearPending(profile.id, moduleLane);
    return { ok: true, tabId: res.tabId };
  }
  if (res.needsHuman && profile.loginType === 'subaccount') {
    autoSsoCoordinator.markPending(profile.id, moduleLane);
  }
  return {
    ok: false,
    failedResult: {
      ok: false,
      tabId: res.tabId,
      needsHuman: res.needsHuman,
      message: res.message
    }
  };
}

function notifyPickupAddressDesktop(info: {
  profileId: number;
  profileName?: string | null;
  shopName?: string | null;
  shopLogin: string;
  province: string;
  reason: string;
}): void {
  if (isSmokeTest) return;
  try {
    if (!Notification.isSupported()) return;
    const shopLabel = info.shopName?.trim() || info.shopLogin;
    const profilePart = info.profileName?.trim() ? `[${info.profileName.trim()}] ` : '';
    const body = `${profilePart}${shopLabel} (${info.province || 'Chưa cấu hình'}): ${info.reason}`;
    new Notification({
      title: 'Lỗi đặt địa chỉ lấy hàng',
      body
    }).show();
  } catch (err) {
    emitLog(
      'warn',
      'orders',
      `Không hiển thị được thông báo Windows: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

async function validateOrdersPreRunOrFail(
  profiles: Array<{ id: number; name: string }>
): Promise<{ ok: boolean; message: string }> {
  try {
    const sidecar = ensureSidecar();
    const [gsheetConfig, notifyConfig, settingsList] = await Promise.all([
      sidecar.ordersGetGsheetConfig(),
      sidecar.ordersGetNotifyConfig(),
      Promise.all(profiles.map((p) => sidecar.ordersGetProfileSettings(p.id)))
    ]);
    const validation = validateOrdersCheckPreRunConfig({
      gsheetConfig,
      notifyConfig,
      profiles: profiles.map((p, idx) => ({
        profileId: p.id,
        profileName: p.name,
        pickupProvince: settingsList[idx]?.pickupProvince ?? null,
        invoiceDir: settingsList[idx]?.invoiceDir ?? null
      }))
    });
    return { ok: validation.ok, message: validation.message };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      message: `Không kiểm tra được cấu hình Check đơn trước khi chạy: ${msg}`
    };
  }
}

async function startOrdersCheckInternal(
  input: OrdersCheckRunInput,
  opts: { autoDiscoverShopsIfEmpty?: boolean } = {}
): Promise<FlowActionResult> {
  return runExclusiveFlow(
    'orders',
    'orders:startCheck',
    async (signal, getAbortReason) => {
      const bootRunId = `boot-${randomUUID()}`;
      const bootStatus: OrdersCheckRunStatusDto = {
        ...createIdleOrdersCheckStatus(),
        running: true,
        runId: bootRunId,
        profileId: input.profileId,
        phaseText: 'Đang kiểm tra / mở danh sách shop (/portal/shop)...',
        message: 'Đang kiểm tra / mở danh sách shop (/portal/shop)...',
        totalShops: input.shopRowKeys?.length ?? 0,
        startedAt: new Date().toISOString()
      };
      ordersCheckStatus = bootStatus;
      try {
        const profile = await getRuntimeProfileById(input.profileId, 'orders');
        const preValidation = await validateOrdersPreRunOrFail([
          { id: profile.id, name: profile.name }
        ]);
        if (!preValidation.ok) {
          emitLog('error', 'orders', preValidation.message);
          ordersCheckStatus = {
            ...bootStatus,
            running: false,
            phaseText: 'Dừng: Chưa cấu hình đủ Check đơn',
            message: preValidation.message,
            finishedAt: new Date().toISOString(),
            error: preValidation.message
          };
          return { ok: false, message: preValidation.message };
        }
        const ens = await ensurePickerForProfileInCurrentFlow(profile, signal);
        if (!ens.ok) {
          ordersCheckStatus = {
            ...bootStatus,
            running: false,
            phaseText: ens.failedResult.message,
            message: ens.failedResult.message,
            finishedAt: new Date().toISOString(),
            error: ens.failedResult.message
          };
          return ens.failedResult;
        }
        const pickerTabId = ens.tabId;
        let effectiveInput = input;
        if (
          (opts.autoDiscoverShopsIfEmpty || profile.loginType !== 'subaccount') &&
          (!input.shopRowKeys || input.shopRowKeys.length === 0)
        ) {
          const readRes = await readShopListFromPicker(flowDeps(), profile, pickerTabId, signal);
          if (!readRes.ok) {
            ordersCheckStatus = {
              ...bootStatus,
              running: false,
              phaseText: readRes.message,
              message: readRes.message,
              finishedAt: new Date().toISOString(),
              error: readRes.message
            };
            return readRes;
          }
          const discovered = await ensureSidecar().listShops(input.profileId);
          effectiveInput = {
            ...input,
            shopRowKeys: discovered.map((s) => s.rowKey)
          };
        }

        const finalStatus = await runOrdersCheckElectron({
          input: effectiveInput,
          profileName: profile.name,
          sidecar: ensureSidecar(),
          sessionManager: sessionManager!,
          tabManager: tabManager!,
          profile,
          openShopFn: (rk) => openShopFromPicker(flowDeps(), profile, pickerTabId, rk, signal),
          onStatusChange: (next) => {
            ordersCheckStatus = next;
          },
          onLog: emitLog,
          onPickupAddressFailed: notifyPickupAddressDesktop,
          signal
        });
        ordersCheckStatus = finalStatus;
        const okCount = finalStatus.results.filter((r) => r.ok).length;
        const hasHuman = Boolean(
          finalStatus.error && /\/verify|xác minh|đăng nhập/i.test(finalStatus.error)
        );
        return {
          ok: finalStatus.results.length > 0 && okCount === finalStatus.results.length && !finalStatus.error,
          message: finalStatus.message,
          needsHuman: hasHuman || undefined,
          syncedCount: okCount,
          failedCount: finalStatus.results.length - okCount
        };
      } catch (err) {
        const abortReason = getAbortReason();
        const rawMsg = err instanceof Error ? err.message : String(err);
        const finalMsg = abortReason ? formatHumanAbortMessage(abortReason) : rawMsg;
        if (!signal.aborted && !abortReason) {
          emitLog('error', 'orders:startCheck', rawMsg);
        }
        ordersCheckStatus = {
          ...ordersCheckStatus,
          running: false,
          phaseText: finalMsg,
          message: finalMsg,
          finishedAt: new Date().toISOString(),
          error: finalMsg
        };
        return {
          ok: false,
          needsHuman: Boolean(abortReason),
          message: finalMsg
        };
      }
    },
    input.profileId
  );
}

async function startOrdersMultiCheckInternal(
  input: OrdersMultiCheckRunInput
): Promise<FlowActionResult> {
  const uniqueIds: number[] = [];
  const seen = new Set<number>();
  for (const rawId of input.profileIds ?? []) {
    if (typeof rawId === 'number' && Number.isFinite(rawId) && !seen.has(rawId)) {
      seen.add(rawId);
      uniqueIds.push(rawId);
    }
  }
  if (uniqueIds.length === 0) {
    return { ok: false, message: 'Chưa chọn hồ sơ nào để chạy Check đơn.' };
  }

  let allProfiles: BrowserProfileDto[];
  try {
    allProfiles = await ensureSidecar().listProfiles();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, message: `Không đọc được danh sách hồ sơ: ${msg}` };
  }
  const byId = new Map(allProfiles.map((p) => [p.id, p]));

  const jobs: Array<{ profileId: number; profileName: string }> = [];
  for (const pid of uniqueIds) {
    const found = byId.get(pid);
    if (!found) {
      emitLog('warn', 'orders:multi', `Bỏ qua hồ sơ #${pid} vì không tồn tại.`);
      continue;
    }
    if (flowCoordinator.isProfileBusy(pid, 'orders')) {
      emitLog(
        'warn',
        'orders:multi',
        `Bỏ qua hồ sơ "${found.name}" (#${pid}) vì đang bận ở mục Check đơn (${flowCoordinator.getActionForProfile(pid, 'orders') ?? 'unknown'}).`
      );
      continue;
    }
    jobs.push({ profileId: found.id, profileName: found.name });
  }

  if (jobs.length === 0) {
    return {
      ok: false,
      message: 'Không có hồ sơ hợp lệ nào rảnh để chạy Check đơn song song.'
    };
  }

  const effectiveParallel = Math.max(1, Math.min(4, Math.floor(input.parallelCount || 1)));
  const isParallel = jobs.length > 1 && effectiveParallel > 1;
  const lockProfileIds = jobs.map((j) => j.profileId);

  return runExclusiveFlow(
    'orders',
    'orders:startMultiCheck',
    async (signal, _getAbortReason, handle) => {
      const preValidation = await validateOrdersPreRunOrFail(
        jobs.map((j) => ({ id: j.profileId, name: j.profileName }))
      );
      if (!preValidation.ok) {
        emitLog('error', 'orders', preValidation.message);
        ordersCheckStatus = {
          ...createIdleOrdersCheckStatus(),
          running: false,
          runId: `precheck-${randomUUID()}`,
          phaseText: 'Dừng: Chưa cấu hình đủ Check đơn',
          message: preValidation.message,
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          error: preValidation.message
        };
        return { ok: false, message: preValidation.message };
      }

      const makeProfileFailStatus = (
        profileId: number,
        errorMsg: string
      ): OrdersCheckRunStatusDto => ({
        ...createIdleOrdersCheckStatus(),
        running: false,
        runId: `fail-${randomUUID()}`,
        profileId,
        phaseText: errorMsg,
        message: errorMsg,
        finishedAt: new Date().toISOString(),
        error: errorMsg
      });

      const finalStatus = await runCheckOrdersParallelProfiles({
        jobs,
        parallelCount: effectiveParallel,
        signal,
        getProfileSignal: (pid) => handle.getProfileSignal(pid),
        getProfileAbortReason: (pid) => handle.getProfileAbortReason(pid),
        runOneProfile: async (job, profileSignal, onProfileStatus) => {
          const profile = await getRuntimeProfileById(job.profileId, 'orders');
          const profileSettings = await ensureSidecar()
            .ordersGetProfileSettings(job.profileId)
            .catch(() => null);
          const ens = await ensurePickerForProfileInCurrentFlow(profile, profileSignal, {
            background: isParallel
          });
          if (!ens.ok) {
            return makeProfileFailStatus(job.profileId, ens.failedResult.message);
          }
          const pickerTabId = ens.tabId;
          let shops = await ensureSidecar().listShops(profile.id);
          if (shops.length === 0) {
            const readRes = await readShopListFromPicker(
              flowDeps(),
              profile,
              pickerTabId,
              profileSignal,
              { background: isParallel }
            );
            if (!readRes.ok) {
              return makeProfileFailStatus(job.profileId, readRes.message);
            }
            shops = await ensureSidecar().listShops(profile.id);
          }

          const targetRowKeys = resolveTargetShopRowKeysForProfile(
            shops.map((s) => s.rowKey),
            input.shopRowKeysByProfile,
            profile.id
          );

          return runOrdersCheckElectron({
            input: {
              profileId: profile.id,
              shopRowKeys: targetRowKeys,
              onlyNewPrepare: input.onlyNewPrepare,
              readFinals: input.readFinals,
              maxFinals: input.maxFinals,
              maxPages: input.maxPages,
              checkReturns: input.checkReturns,
              reportVisit: input.reportVisit,
              prepareOrders: input.prepareOrders,
              pickupProvince: profileSettings?.pickupProvince ?? null,
              invoiceDir: profileSettings?.invoiceDir ?? null,
              redownloadMissingSlips: input.redownloadMissingSlips,
              pushToGsheet: input.pushToGsheet,
              isAutoLoop: input.isAutoLoop
            },
            profileName: profile.name,
            sidecar: ensureSidecar(),
            sessionManager: sessionManager!,
            tabManager: tabManager!,
            profile,
            openShopFn: (rk) =>
              openShopFromPicker(flowDeps(), profile, pickerTabId, rk, profileSignal, {
                background: isParallel
              }),
            onStatusChange: onProfileStatus,
            onLog: emitLog,
            onPickupAddressFailed: notifyPickupAddressDesktop,
            signal: profileSignal
          });
        },
        onStatusChange: (next) => {
          ordersCheckStatus = next;
        }
      });

      ordersCheckStatus = finalStatus;
      const okCount = finalStatus.results.filter((r) => r.ok).length;
      const hasHuman = Boolean(
        finalStatus.profileProgress?.some((p) => p.status === 'needs_human') ||
          (finalStatus.error && /\/verify|xác minh|đăng nhập/i.test(finalStatus.error))
      );
      return {
        ok:
          !finalStatus.error &&
          !(finalStatus.profileProgress?.some(
            (p) => p.status === 'failed' || p.status === 'needs_human'
          )),
        message: finalStatus.message,
        needsHuman: hasHuman || undefined,
        syncedCount: okCount,
        failedCount: finalStatus.results.length - okCount
      };
    },
    lockProfileIds
  );
}

async function runOrdersCheckForProfile(profileId: number): Promise<FlowActionResult> {
  const shops = await ensureSidecar().listShops(profileId);
  const profileSettings = await ensureSidecar()
    .ordersGetProfileSettings(profileId)
    .catch(() => null);
  return startOrdersCheckInternal(
    {
      profileId,
      shopRowKeys: shops.map((s) => s.rowKey),
      readFinals: true,
      checkReturns: true,
      reportVisit: true,
      prepareOrders: true,
      pickupProvince: profileSettings?.pickupProvince ?? null,
      invoiceDir: profileSettings?.invoiceDir ?? null,
      redownloadMissingSlips: true,
      pushToGsheet: true,
      isAutoLoop: true
    },
    { autoDiscoverShopsIfEmpty: true }
  );
}

async function startHarvestRunInternal(input: HarvestRunInput): Promise<HarvestRunStatusDto> {
  const res = await runExclusiveFlow<FlowActionResult & HarvestRunStatusDto>(
    'harvest',
    'harvest:run',
    async (signal) => {
      const bootStatus: HarvestRunStatusDto = {
        ...createIdleHarvestRunStatus(),
        running: true,
        runId: `boot-${randomUUID()}`,
        phaseText: 'Đang chuẩn bị chạy Harvest...',
        message: 'Đang chuẩn bị chạy Harvest...'
      };
      setHarvestRunStatus(bootStatus);

      try {
        const finalStatus = await runHarvestScrapeFlow(input, {
          sidecar: ensureSidecar(),
          applyProxyForProfile: (profile) => sessionManager!.applyProxyForProfile(profile),
          openTabForProfile: async (profile, initialUrl, opts) => {
            const opened = await tabManager!.openTab(profile, initialUrl, {
              activate: opts?.activate ?? true,
              role: 'general'
            });
            return { tabId: opened.id };
          },
          closeTab: (tabId) => {
            tabManager!.closeTab(tabId);
          },
          forceDetachTab: (tabId) => {
            const wc = tabManager!.getWebContents(tabId);
            if (wc && !wc.isDestroyed()) {
              detachTrustedDebugger(wc, { force: true });
            }
          },
          navigateTab: async (tabId, url) => {
            tabManager!.navigate(tabId, url);
          },
          reloadTab: async (tabId) => {
            tabManager!.reload(tabId);
          },
          getTabUrl: async (tabId) =>
            tabManager!.getWebContents(tabId)?.getURL() ??
            tabManager!.getTab(tabId)?.state.url ??
            '',
          attachCapture: async (tabId) => {
            const wc = tabManager!.getWebContents(tabId);
            if (!wc) throw new Error('Tab Harvest đã đóng trước khi gắn CDP');
            return attachCdpPdpCapture(wc);
          },
          fetchImageInTab: async (tabId, url) => {
            const wc = tabManager!.getWebContents(tabId);
            if (!wc) return { ok: false, kind: 'temp', reason: 'Tab Harvest đã đóng' };
            return fetchCdnImageInWebContents(wc, url);
          },
          markTabAttention: (tabId, attention) => {
            tabManager!.setTabAttention(tabId, attention);
          },
          ensureBuyerLoggedIn: async ({ account, profile, tabId, signal: sig }) =>
            ensureBuyerLoggedIn({
              partitionKey: profile.partitionKey,
              displayName: account.displayName,
              openWithShopeeAccount: account.openWithShopeeAccount,
              shopeeAccountLogin: account.shopeeAccountLogin,
              signal: sig,
              deps: createBuyerLoginDeps(tabId)
            }),
          onStatusChange: (next) => {
            setHarvestRunStatus(next);
          },
          registerEvictAccount: (fn) => {
            activeHarvestEvictAccount = fn;
          },
          onLog: emitHarvestLog,
          signal
        });
        setHarvestRunStatus(finalStatus);
        return {
          ...finalStatus,
          needsHuman:
            finalStatus.blockedByVerify ||
            (finalStatus.quarantinedAccountIds?.length ?? 0) > 0 ||
            finalStatus.loginRequiredProfileIds.length > 0 ||
            undefined
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!signal.aborted) {
          emitHarvestLog('error', 'harvest', msg);
        }
        const failed: HarvestRunStatusDto = {
          ...harvestRunStatus,
          running: false,
          ok: false,
          phaseText: msg,
          summaryText: harvestRunStatus.summaryText || msg,
          message: msg
        };
        setHarvestRunStatus(failed);
        return failed;
      }
    },
    []
  );

  if (typeof (res as Partial<HarvestRunStatusDto>).running !== 'boolean') {
    return {
      ...harvestRunStatus,
      ok: false,
      message: res.message,
      phaseText: res.message
    };
  }
  return res;
}

async function startMarketingRunInternal(input: MktRunInput): Promise<MktRunStatusDto> {
  if (input.manual) {
    for (const pid of input.profileIds) {
      mktAutoPausedByProfile.delete(pid);
    }
  }
  const pickerTabByProfile = new Map<number, string>();
  let lockProfileIds: readonly number[] = input.profileIds;
  if (input.profileIds.length > 1 && sidecarClient?.getStatus().connected) {
    try {
      const profiles = await sidecarClient.listProfiles();
      const byId = new Map(profiles.map((p) => [p.id, p]));
      const eligibleProfileIds = input.profileIds.filter((pid) => {
        if (flowCoordinator.isProfileBusy(pid, 'marketing')) return false;
        const sub = byId.get(pid)?.subaccountUser ?? null;
        if (sub && isSubaccountBusyByProductMan(sub)) return false;
        return true;
      });
      if (eligibleProfileIds.length > 0 && eligibleProfileIds.length < input.profileIds.length) {
        lockProfileIds = eligibleProfileIds;
      }
    } catch {
      // Fallback to full profileIds
    }
  }

  const res = await runExclusiveFlow<FlowActionResult & MktRunStatusDto>(
    'marketing',
    'marketing:run',
    async (signal, getAbortReason, handle) => {
      const bootStatus: MktRunStatusDto = {
        ...createIdleMktRunStatus(),
        running: true,
        runId: `boot-${randomUUID()}`,
        manual: input.manual,
        phaseText: 'Đang chuẩn bị chạy Marketing...',
        message: 'Đang chuẩn bị chạy Marketing...'
      };
      setMktRunStatus(bootStatus);

      try {
        const finalStatus = await runMarketingFlow(
          { ...input, profileIds: [...lockProfileIds] },
          {
          sidecar: ensureSidecar(),
          getProfileSignal: (pid) => handle.getProfileSignal(pid),
          getProfileAbortReason: (pid) => handle.getProfileAbortReason(pid),
          ensurePickerAndReadShops: async (profile, sig) => {
            const profileDto = await getRuntimeProfileById(profile.profileId, 'marketing');
            const isBg = lockProfileIds.length > 1;
            const ens = await ensurePickerForProfileInCurrentFlow(profileDto, sig, {
              background: isBg
            });
            if (!ens.ok) {
              return {
                ok: false,
                needsHuman: ens.failedResult.needsHuman,
                message: ens.failedResult.message
              };
            }
            pickerTabByProfile.set(profile.profileId, ens.tabId);
            const readRes = await readShopListFromPicker(flowDeps(), profileDto, ens.tabId, sig, {
              background: isBg
            });
            if (!readRes.ok) {
              return { ok: false, needsHuman: readRes.needsHuman, message: readRes.message };
            }
            const shops = await ensureSidecar().listShops(profile.profileId);
            return {
              ok: true,
              message: readRes.message,
              shops: shops.map((s) => ({
                rowKey: s.rowKey,
                shopId: s.shopId,
                shopName: s.shopName,
                shopLogin: s.shopLogin
              }))
            };
          },
          openShopTab: async (profileId, rowKey, sig) => {
            const profileDto = await getRuntimeProfileById(profileId, 'marketing');
            let pickerTabId = pickerTabByProfile.get(profileId);
            if (!pickerTabId || !tabManager!.getTab(pickerTabId)) {
              const existing = tabManager!.findPickerTab(profileId, 'marketing');
              pickerTabId = existing?.state.id;
            }
            if (
              (!pickerTabId || !tabManager!.getTab(pickerTabId)) &&
              profileDto.loginType !== 'subaccount'
            ) {
              const directTab = tabManager!.listTabs().tabs.find(
                (t) =>
                  t.profileId === profileId &&
                  t.lane === 'marketing' &&
                  isBanhangUrl(t.url) &&
                  !t.attentionRequired
              );
              pickerTabId = directTab?.id;
            }
            if (!pickerTabId) {
              return {
                ok: false,
                message:
                  profileDto.loginType === 'subaccount'
                    ? 'Mất tab /portal/shop cho hồ sơ Marketing.'
                    : 'Mất tab Kênh Người bán cho hồ sơ Marketing.'
              };
            }
            return openShopFromPicker(flowDeps(), profileDto, pickerTabId, rowKey, sig, {
              background: lockProfileIds.length > 1
            });
          },
          closeShopTab: async (tabId, sameTab) => {
            const tab = tabManager!.getTab(tabId);
            if (!tab) return;
            await closeOrReturnShopTab({
              tabManager: tabManager!,
              profile: tab.profile,
              tabId,
              sameTab,
              signal: handle.getProfileSignal(tab.profile.id),
              returnUrl: getSellerReturnUrl(tab.profile.loginType)
            });
          },
          getTabUrl: (tabId) =>
            tabManager!.getWebContents(tabId)?.getURL() ?? tabManager!.getTab(tabId)?.state.url ?? '',
          execInWebContents: async (tabId, func, args) => {
            const wc = tabManager!.getWebContents(tabId);
            if (!wc) throw new Error('Tab shop đã đóng');
            return execMarketingFnInWebContents(wc, func, args);
          },
          ensureDbg: async (tabId) => {
            const wc = tabManager!.getWebContents(tabId);
            if (!wc) throw new Error('Tab shop đã đóng');
            await ensureTrustedDebugger(wc);
          },
          trustedClick: async (tabId, x, y) => {
            const wc = tabManager!.getWebContents(tabId);
            if (!wc) throw new Error('Tab shop đã đóng');
            await trustedClick(wc, x, y);
          },
          dbgSend: async (tabId, method, params) => {
            const wc = tabManager!.getWebContents(tabId);
            if (!wc || wc.isDestroyed()) throw new Error('Tab shop đã đóng');
            await ensureTrustedDebugger(wc);
            return wc.debugger.sendCommand(method, params ?? {});
          },
          dbgDetach: async (tabId) => {
            const wc = tabManager!.getWebContents(tabId);
            if (wc) detachTrustedDebugger(wc);
          },
          getCookie: async (profileId, name) => {
            const profileDto = await getRuntimeProfileById(profileId, 'marketing');
            const value = await sessionManager!.readShopeeCookie(profileDto.partitionKey, name);
            return value || null;
          },
          markTabAttention: (tabId, reason) => {
            const tab = tabManager?.getTab(tabId)?.state;
            const stealFocus = !tab || canStealFocusForAttention(tab, reason);
            tabManager!.setTabAttention(tabId, reason, { activate: stealFocus });
            if (stealFocus) {
              revealBrowserWindow({ focus: true });
            }
          },
          onProfileNeedsHuman: (pid, reason) => {
            if (input.manual) return;
            mktAutoPausedByProfile.set(pid, { dayKey: getLocalDayKey(), reason });
            emitMktLog(
              'warn',
              'mkt-scheduler',
              `Tạm dừng tự động chạy Marketing trong ngày cho hồ sơ #${pid} vì cần ${reason === 'verify' ? 'xác minh/CAPTCHA' : 'đăng nhập'} thủ công.`
            );
          },
          isSubaccountBusyByProductMan,
          onStatusChange: (next) => {
            setMktRunStatus(next);
          },
          onLog: emitMktLog,
          signal
        });
        setMktRunStatus(finalStatus);
        return {
          ...finalStatus,
          needsHuman: finalStatus.captcha || undefined
        };
      } catch (err) {
        const abortReason = getAbortReason();
        if (!input.manual && (abortReason === 'login' || abortReason === 'verify')) {
          const todayKey = getLocalDayKey();
          for (const pid of lockProfileIds) {
            const existing = mktAutoPausedByProfile.get(pid);
            if (!existing || existing.dayKey !== todayKey) {
              mktAutoPausedByProfile.set(pid, { dayKey: todayKey, reason: abortReason });
              emitMktLog(
                'warn',
                'mkt-scheduler',
                `Tạm dừng tự động chạy Marketing trong ngày cho hồ sơ #${pid} vì cần ${abortReason === 'verify' ? 'xác minh/CAPTCHA' : 'đăng nhập'} thủ công.`
              );
            }
          }
        }
        const msg = abortReason
          ? formatHumanAbortMessage(abortReason)
          : err instanceof Error
            ? err.message
            : String(err);
        if (!signal.aborted && !abortReason) {
          emitMktLog('error', 'marketing', msg);
        }
        const failed: MktRunStatusDto = {
          ...mktRunStatus,
          running: false,
          ok: false,
          captcha: abortReason === 'verify' || mktRunStatus.captcha,
          phaseText: msg,
          summaryText: mktRunStatus.summaryText || msg,
          message: msg
        };
        setMktRunStatus(failed);
        return {
          ...failed,
          needsHuman: Boolean(abortReason) || undefined
        };
      } finally {
        pickerTabByProfile.clear();
      }
    },
    lockProfileIds
  );

  if (typeof (res as Partial<MktRunStatusDto>).running !== 'boolean') {
    const busyStatus: MktRunStatusDto = {
      ...mktRunStatus,
      ok: false,
      message: res.message,
      phaseText: res.message
    };
    return busyStatus;
  }
  return res;
}

function stopMktScheduler(): void {
  if (mktSchedulerTimer) {
    clearInterval(mktSchedulerTimer);
    mktSchedulerTimer = null;
  }
}

async function runMktSchedulerTick(): Promise<void> {
  if (isSmokeTest || mktSchedulerTickRunning || flowCoordinator.isLaneBusy('marketing')) return;
  if (!sidecarClient?.getStatus().connected) return;
  mktSchedulerTickRunning = true;
  const startEpoch = mktSchedulerEpoch;
  try {
    const settings = await sidecarClient.mktGetSettings();
    if (!settings.autoScheduleEnabled || mktSchedulerEpoch !== startEpoch) return;

    if (isForegroundProductManFlowBusy()) {
      if (!mktDeferredForPmLogged) {
        mktDeferredForPmLogged = true;
        emitMktLog(
          'info',
          'mkt-scheduler',
          'Tạm hoãn lịch Marketing tự động vì Product Man (Live & Video / Upload) đang chạy.'
        );
      }
      return;
    }
    mktDeferredForPmLogged = false;

    const allowedProfileIds = normalizeProfileIds(settings.autoScheduleProfileIds);
    if (allowedProfileIds.length === 0) return;

    const todayKey = getLocalDayKey();
    const pausedTodayIds: number[] = [];
    for (const [pid, entry] of mktAutoPausedByProfile.entries()) {
      if (entry.dayKey !== todayKey) {
        mktAutoPausedByProfile.delete(pid);
      } else {
        pausedTodayIds.push(pid);
      }
    }

    const attentionProfileIds =
      tabManager
        ?.listTabs()
        .tabs.filter((t) => t.lane === 'marketing' && Boolean(t.attentionRequired))
        .map((t) => t.profileId) ?? [];

    const allProfiles = await sidecarClient.listProfiles().catch(() => [] as BrowserProfileDto[]);
    const busyProfileIds = allProfiles
      .filter(
        (p) =>
          flowCoordinator.isProfileBusy(p.id, 'marketing') ||
          (Boolean(p.subaccountUser) && isSubaccountBusyByProductMan(p.subaccountUser))
      )
      .map((p) => p.id);

    const excludeSet = new Set<number>([...busyProfileIds, ...pausedTodayIds, ...attentionProfileIds]);
    const excludeProfileIds = Array.from(excludeSet);
    if (!allowedProfileIds.some((id) => !excludeSet.has(id))) return;

    const rawDue = await sidecarClient.mktCheckDueSchedules({
      claimAttempt: false,
      includePlan: true,
      onePerProfile: true,
      includeProfileIds: allowedProfileIds,
      excludeProfileIds
    });
    if (!rawDue.length || mktSchedulerEpoch !== startEpoch) return;

    const validDue = rawDue.filter((item) => item.plan?.ok !== false);
    if (!validDue.length) return;

    const priorityOrder: ReadonlyArray<2 | 0 | 1> = [2, 0, 1];
    let chosenLoai: 2 | 0 | 1 | null = null;
    for (const loai of priorityOrder) {
      if (validDue.some((item) => item.loai === loai)) {
        chosenLoai = loai;
        break;
      }
    }
    if (chosenLoai === null) return;

    const maxParallel = Math.max(1, Math.min(4, Math.floor(Number(settings.parallelCount) || 1)));
    const seenIds = new Set<number>();
    const selectedItems = validDue.filter((item) => {
      if (item.loai !== chosenLoai || seenIds.has(item.profileId)) return false;
      seenIds.add(item.profileId);
      return true;
    }).slice(0, maxParallel);

    const claimedIds: number[] = [];
    try {
      for (const item of selectedItems) {
        if (
          mktSchedulerEpoch !== startEpoch ||
          flowCoordinator.isLaneBusy('marketing') ||
          !sidecarClient?.getStatus().connected
        ) {
          break;
        }
        const claim = await sidecarClient.mktClaimAutoAttempt({
          profileId: item.profileId,
          loai: chosenLoai
        });
        if (claim.claimed) {
          claimedIds.push(item.profileId);
        }
      }
      if (
        claimedIds.length === 0 ||
        mktSchedulerEpoch !== startEpoch ||
        flowCoordinator.isLaneBusy('marketing') ||
        !sidecarClient?.getStatus().connected
      ) {
        return;
      }

      const program = loaiToProgramKind(chosenLoai);
      emitMktLog(
        'info',
        'mkt-scheduler',
        `Tự động chạy song song ${claimedIds.length} hồ sơ (${claimedIds.map((id) => `#${id}`).join(', ')}) cho ${program}.`
      );
      await startMarketingRunInternal({
        profileIds: claimedIds,
        programs: [program],
        manual: false
      });
    } finally {
      if (sidecarClient?.getStatus().connected) {
        await Promise.allSettled(
          claimedIds.map((profileId) =>
            sidecarClient!.mktClaimAutoAttempt({
              profileId,
              loai: chosenLoai!,
              touchCooldownOnly: true
            })
          )
        );
      }
    }
  } catch (err) {
    emitMktLog(
      'warn',
      'mkt-scheduler',
      `Lỗi kiểm tra lịch Marketing tự động: ${err instanceof Error ? err.message : String(err)}`
    );
  } finally {
    mktSchedulerTickRunning = false;
  }
}

function startMktScheduler(): void {
  if (isSmokeTest || mktSchedulerTimer) return;
  mktSchedulerTimer = setInterval(() => {
    void runMktSchedulerTick();
  }, 60_000);
  mktSchedulerTimer.unref?.();
}

function stopOrdersAutoLoop(): void {
  if (ordersAutoLoopTimer) {
    clearInterval(ordersAutoLoopTimer);
    ordersAutoLoopTimer = null;
  }
}

async function handleOrdersHubCommand(cmd: {
  id: string;
  login: string;
  action: string;
  ordersProfileId: number | null;
  marketingProfileId: number | null;
}): Promise<void> {
  if (!sidecarClient) return;
  const action = (cmd.action || '').trim().toLowerCase();
  const cmdText = `Lệnh #${cmd.id}: ${action || '(trống)'}${cmd.login ? ` (${cmd.login})` : ''}`;
  setOrdersAutoLoopStatus({
    ...ordersAutoLoopStatus,
    lastCommandText: cmdText
  });

  const ack = async (status: 'done' | 'failed', error?: string | null) => {
    await sidecarClient
      ?.ordersAckHubCommand({ id: cmd.id, status, error: error ?? null })
      .catch((err) => {
        emitLog(
          'warn',
          'orders-hub',
          `Không ack được lệnh #${cmd.id}: ${err instanceof Error ? err.message : String(err)}`
        );
      });
  };

  try {
    if (action === 'run') {
      if (!cmd.ordersProfileId) {
        await ack('failed', 'Thiếu ordersProfileId cho lệnh run.');
        return;
      }
      if (flowCoordinator.isLaneBusy('orders')) {
        await ack('failed', 'Luồng Orders đang bận.');
        return;
      }
      const targetPid = cmd.ordersProfileId;
      await getProfileById(targetPid);
      emitLog('info', 'orders-hub', `Thực thi lệnh Hub run cho hồ sơ Orders #${targetPid}.`);
      void runOrdersCheckForProfile(targetPid).catch((err) => {
        emitLog(
          'error',
          'orders-hub',
          `Lỗi khi chạy lệnh Hub run (#${targetPid}): ${err instanceof Error ? err.message : String(err)}`
        );
      });
      await ack('done');
      return;
    }

    if (action === 'stop') {
      if (cmd.ordersProfileId != null) {
        flowCoordinator.abortProfile(cmd.ordersProfileId, undefined, 'orders');
      } else {
        flowCoordinator.abortLane('orders');
      }
      await ack('done');
      return;
    }

    if (action === 'stop-all') {
      const targetLogin = normalizeSubaccountUser(cmd.login);
      if (cmd.ordersProfileId == null && cmd.marketingProfileId == null && !targetLogin) {
        flowCoordinator.abortLane('orders');
        flowCoordinator.abortLane('marketing');
      } else {
        if (cmd.ordersProfileId != null) {
          flowCoordinator.abortProfile(cmd.ordersProfileId, undefined, 'orders');
        }
        if (cmd.marketingProfileId != null) {
          flowCoordinator.abortProfile(cmd.marketingProfileId, undefined, 'marketing');
        }
        if (targetLogin) {
          const allProfiles = await sidecarClient
            .listProfiles()
            .catch(() => [] as BrowserProfileDto[]);
          for (const p of allProfiles) {
            if (normalizeSubaccountUser(p.subaccountUser) !== targetLogin) continue;
            flowCoordinator.abortProfile(p.id, undefined, 'orders');
            flowCoordinator.abortProfile(p.id, undefined, 'marketing');
          }
        }
      }
      await ack('done');
      return;
    }

    if (action === 'run-km' || action === 'run-combo' || action === 'run-flash') {
      const program =
        action === 'run-km' ? 'km' : action === 'run-combo' ? 'combo' : 'flash';
      if (!cmd.marketingProfileId) {
        await ack('failed', `Thiếu marketingProfileId cho lệnh ${action}.`);
        return;
      }
      if (flowCoordinator.isLaneBusy('marketing')) {
        await ack('failed', 'Luồng Marketing đang bận.');
        return;
      }
      const mktProfile = await getProfileById(cmd.marketingProfileId);
      const sub = mktProfile.subaccountUser || cmd.login || null;
      if (sub && isSubaccountBusyByProductMan(sub)) {
        await ack('failed', `Subaccount "${sub}" đang bận ở Product Man.`);
        return;
      }
      emitLog(
        'info',
        'orders-hub',
        `Thực thi lệnh Hub ${action} cho hồ sơ Marketing #${mktProfile.id}.`
      );
      void startMarketingRunInternal({
        profileIds: [mktProfile.id],
        programs: [program],
        manual: false
      }).catch((err) => {
        emitMktLog(
          'error',
          'orders-hub',
          `Lỗi khi chạy lệnh Hub ${action} (#${mktProfile.id}): ${err instanceof Error ? err.message : String(err)}`
        );
      });
      await ack('done');
      return;
    }

    await ack('failed', `Lệnh Hub không được hỗ trợ: ${cmd.action}`);
  } catch (err) {
    await ack('failed', err instanceof Error ? err.message : String(err));
  }
}

async function runOrdersAutoLoopTick(): Promise<void> {
  if (isSmokeTest || ordersAutoLoopTickRunning) return;
  if (!sidecarClient?.getStatus().connected) return;
  ordersAutoLoopTickRunning = true;
  const startEpoch = ordersAutoLoopEpoch;
  try {
    const settings = await sidecarClient.ordersGetAutoLoopSettings();
    if (ordersAutoLoopEpoch !== startEpoch) return;
    const intervalMs = Math.max(1, settings.intervalMinutes || 1) * 60_000;
    const nextRunAt =
      settings.enabled && settings.profileIds.length > 0
        ? new Date(
            lastOrdersAutoLoopRunMs > 0 ? lastOrdersAutoLoopRunMs + intervalMs : Date.now()
          ).toISOString()
        : null;

    setOrdersAutoLoopStatus({
      ...ordersAutoLoopStatus,
      enabled: settings.enabled,
      nextRunAt
    });

    if (settings.enableHubCommands) {
      const poll = await sidecarClient.ordersPollHubHeartbeat();
      if (ordersAutoLoopEpoch !== startEpoch) return;
      if (!poll.ok && !poll.skipped && poll.error) {
        setOrdersAutoLoopStatus({
          ...ordersAutoLoopStatus,
          lastError: poll.error
        });
      }
      for (const cmd of poll.commands ?? []) {
        if (ordersAutoLoopEpoch !== startEpoch) break;
        await handleOrdersHubCommand(cmd);
      }
    }

    if (ordersAutoLoopEpoch !== startEpoch) return;

    if (
      settings.enabled &&
      !flowCoordinator.isLaneBusy('orders') &&
      settings.profileIds.length > 0 &&
      Date.now() - lastOrdersAutoLoopRunMs >= intervalMs
    ) {
      lastOrdersAutoLoopRunMs = Date.now();
      setOrdersAutoLoopStatus({
        ...ordersAutoLoopStatus,
        enabled: true,
        running: true,
        lastError: null
      });

      if (settings.autoPushDirectory) {
        await sidecarClient
          .ordersSyncAccountsDirectory({ pullFromHub: false, pushToHub: true })
          .catch((err) => {
            emitLog(
              'warn',
              'orders-loop',
              `Không đẩy được danh bạ tài khoản lên Hub: ${err instanceof Error ? err.message : String(err)}`
            );
          });
      }

      if (ordersAutoLoopEpoch !== startEpoch) {
        setOrdersAutoLoopStatus({
          ...ordersAutoLoopStatus,
          running: false
        });
        return;
      }

      let lastErr: string | null = null;
      if (!isSmokeTest && sidecarClient?.getStatus().connected && mainWindow) {
        try {
          const res = await startOrdersMultiCheckInternal({
            profileIds: settings.profileIds,
            parallelCount: settings.parallelCount ?? 1,
            readFinals: true,
            checkReturns: true,
            reportVisit: true,
            prepareOrders: true,
            redownloadMissingSlips: true,
            pushToGsheet: true,
            isAutoLoop: true
          });
          if (!res.ok) lastErr = res.message;
        } catch (err) {
          lastErr = err instanceof Error ? err.message : String(err);
          emitLog('warn', 'orders-loop', `Lỗi check đơn đa hồ sơ: ${lastErr}`);
        }
      }

      setOrdersAutoLoopStatus({
        ...ordersAutoLoopStatus,
        enabled: settings.enabled,
        running: false,
        lastRunAt: new Date().toISOString(),
        nextRunAt: new Date(Date.now() + intervalMs).toISOString(),
        lastError: lastErr
      });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setOrdersAutoLoopStatus({
      ...ordersAutoLoopStatus,
      running: false,
      lastError: msg
    });
  } finally {
    ordersAutoLoopTickRunning = false;
  }
}

function startOrdersAutoLoop(): void {
  if (isSmokeTest || ordersAutoLoopTimer) return;
  ordersAutoLoopTimer = setInterval(() => {
    void runOrdersAutoLoopTick();
  }, 30_000);
  ordersAutoLoopTimer.unref?.();
}

function stopPmAutoDeleteWorker(): void {
  if (pmAutoDeleteTimer) {
    clearInterval(pmAutoDeleteTimer);
    pmAutoDeleteTimer = null;
  }
}

async function runPmAutoDeleteTick(): Promise<void> {
  if (
    isSmokeTest ||
    pmAutoDeleteTickRunning ||
    !pmAutoDeleteStatus.enabled ||
    flowCoordinator.isLaneBusy('xem')
  ) {
    return;
  }
  if (!sidecarClient?.getStatus().connected) return;
  pmAutoDeleteTickRunning = true;
  const startEpoch = pmAutoDeleteEpoch;
  setPmAutoDeleteStatus({
    ...pmAutoDeleteStatus,
    running: true,
    lastCheckAt: new Date().toISOString()
  });

  try {
    const pending = await sidecarClient.pmListPendingDeleteRequests();
    if (pmAutoDeleteEpoch !== startEpoch) {
      setPmAutoDeleteStatus({
        ...pmAutoDeleteStatus,
        running: false,
        lastSummary: 'Đã dừng theo yêu cầu người dùng.'
      });
      return;
    }
    const candidates = pending.filter(
      (req) => req.status === 'pending' && req.autoDelete && (req.confirmedCount ?? 0) > 0
    );
    if (candidates.length === 0) {
      setPmAutoDeleteStatus({
        ...pmAutoDeleteStatus,
        running: false,
        lastSummary: 'Không có yêu cầu xoá tự động nào chờ xử lý.'
      });
      return;
    }

    const profiles = await sidecarClient.listProfiles();
    if (pmAutoDeleteEpoch !== startEpoch) {
      setPmAutoDeleteStatus({
        ...pmAutoDeleteStatus,
        running: false,
        lastSummary: 'Đã dừng theo yêu cầu người dùng.'
      });
      return;
    }
    const xemProfiles = new Map<number, BrowserProfileDto>(
      profiles.map((p) => [p.id, toRuntimeProfile(p, 'xem')])
    );
    const allShops = await sidecarClient.listShops();
    if (pmAutoDeleteEpoch !== startEpoch) {
      setPmAutoDeleteStatus({
        ...pmAutoDeleteStatus,
        running: false,
        lastSummary: 'Đã dừng theo yêu cầu người dùng.'
      });
      return;
    }

    let processedInTick = 0;
    let lastSummary = 'Chưa khớp được shop cục bộ nào.';

    for (const req of candidates) {
      if (pmAutoDeleteEpoch !== startEpoch) {
        setPmAutoDeleteStatus({
          ...pmAutoDeleteStatus,
          running: false,
          lastSummary: 'Đã dừng theo yêu cầu người dùng.'
        });
        return;
      }
      if (!pmAutoDeleteStatus.enabled || flowCoordinator.isLaneBusy('xem')) break;
      const shopMatch = allShops.find(
        (s) => s.shopId === req.shopId && xemProfiles.has(s.profileId)
      );
      if (!shopMatch) continue;
      const profile = xemProfiles.get(shopMatch.profileId)!;
      if (flowCoordinator.isProfileBusy(profile.id, 'xem')) {
        continue;
      }
      if (
        profile.subaccountUser &&
        flowCoordinator.isSubaccountBusyInSlots(
          ['marketing', 'xem_upload', 'xem_video', 'xem_live_video', 'xem_price_auction'],
          profile.subaccountUser
        )
      ) {
        emitLog(
          'info',
          'pm-autodelete',
          `Tạm hoãn xoá shop #${req.shopId}: subaccount "${profile.subaccountUser}" đang bận ở luồng khác.`
        );
        continue;
      }

      const res = await runExclusiveFlow<DeleteLiveRunResultDto>(
        'xem',
        'productMan:autoDelete',
        async (signal) => {
          const ens = await ensurePickerForProfileInCurrentFlow(profile, signal);
          if (!ens.ok) {
            return {
              ok: false,
              shopId: req.shopId,
              needsHuman: ens.failedResult.needsHuman,
              message: ens.failedResult.message
            };
          }
          const pickerTabId = ens.tabId;
          return runDeleteLiveForShop({
            sidecar: ensureSidecar(),
            sessionManager: sessionManager!,
            tabManager: tabManager!,
            profile,
            rowKey: shopMatch.rowKey,
            shopId: req.shopId,
            openShopFn: (rk) => openShopFromPicker(flowDeps(), profile, pickerTabId, rk, signal),
            options: {
              typedCount: String(req.confirmedCount),
              syncAfter: true,
              pushToHub: true
            },
            onProgress: setProgress,
            onLog: emitLog,
            onShopsChanged: (pid) => sendToRenderer('event:shopsChanged', pid),
            signal
          });
        },
        profile.id
      );

      processedInTick++;
      lastSummary = `Shop #${req.shopId}: ${res.message}`;
      if (res.needsHuman) break;
    }

    setPmAutoDeleteStatus({
      ...pmAutoDeleteStatus,
      running: false,
      processedCount: pmAutoDeleteStatus.processedCount + processedInTick,
      lastSummary:
        pmAutoDeleteEpoch !== startEpoch ? 'Đã dừng theo yêu cầu người dùng.' : lastSummary
    });
  } catch (err) {
    setPmAutoDeleteStatus({
      ...pmAutoDeleteStatus,
      running: false,
      lastSummary: `Lỗi auto-delete: ${err instanceof Error ? err.message : String(err)}`
    });
  } finally {
    pmAutoDeleteTickRunning = false;
  }
}

function startPmAutoDeleteWorker(): void {
  if (isSmokeTest || pmAutoDeleteTimer) return;
  pmAutoDeleteTimer = setInterval(() => {
    void runPmAutoDeleteTick();
  }, 60_000);
  pmAutoDeleteTimer.unref?.();
}

function closeSplashWindow(): void {
  if (splashWindow && !splashWindow.isDestroyed()) {
    splashWindow.close();
  }
  splashWindow = null;
}

function createSplashWindow(iconPath?: string): void {
  if (splashWindow && !splashWindow.isDestroyed()) return;
  splashWindow = new BrowserWindow({
    width: 360,
    height: 200,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    skipTaskbar: true,
    show: true,
    center: true,
    backgroundColor: '#0f172a',
    ...(iconPath ? { icon: iconPath } : {}),
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  splashWindow.on('closed', () => {
    splashWindow = null;
  });
  const html = `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%;
    height: 100%;
    background: #0f172a;
    color: #f8fafc;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    display: flex;
    align-items: center;
    justify-content: center;
    user-select: none;
    overflow: hidden;
  }
  .card {
    width: 100%;
    padding: 28px 32px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
  }
  .badge {
    width: 48px;
    height: 48px;
    border-radius: 12px;
    background: linear-gradient(135deg, #ee4d2d, #f97316);
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 20px;
    font-weight: 800;
    letter-spacing: 0.5px;
    color: #ffffff;
    box-shadow: 0 8px 20px rgba(238, 77, 45, 0.35);
  }
  .title {
    font-size: 18px;
    font-weight: 700;
    letter-spacing: 0.2px;
    color: #f8fafc;
  }
  .subtitle {
    font-size: 12.5px;
    color: #94a3b8;
  }
  .track {
    width: 100%;
    height: 4px;
    margin-top: 6px;
    border-radius: 999px;
    background: #1e293b;
    overflow: hidden;
    position: relative;
  }
  .bar {
    position: absolute;
    top: 0;
    left: 0;
    height: 100%;
    width: 40%;
    border-radius: 999px;
    background: linear-gradient(90deg, #ee4d2d, #fb923c);
    animation: slide 1.2s ease-in-out infinite;
  }
  @keyframes slide {
    0% { transform: translateX(-100%); }
    100% { transform: translateX(350%); }
  }
</style>
</head>
<body>
  <div class="card">
    <div class="badge">NS</div>
    <div class="title">New Shopee Tools</div>
    <div class="subtitle">Đang khởi động ứng dụng...</div>
    <div class="track"><div class="bar"></div></div>
  </div>
</body>
</html>`;
  void splashWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
}

async function createMainWindow(): Promise<void> {
  const iconPath = resolveAppIconPath();
  const browserShellDir = resolve(__dirname, '../..');
  const repoRootDir = resolve(__dirname, '../../../..');
  const winAppDetails = buildWindowsAppDetails({
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    browserShellDir,
    iconPath
  });
  createSplashWindow(iconPath);
  const initialMainBounds = resolveInitialMainWindowBounds(
    screen.getPrimaryDisplay()?.workArea
  );
  mainWindow = new BrowserWindow({
    width: initialMainBounds.width,
    height: initialMainBounds.height,
    ...(initialMainBounds.x !== undefined && initialMainBounds.y !== undefined
      ? { x: initialMainBounds.x, y: initialMainBounds.y }
      : { center: true }),
    minWidth: Math.min(MIN_MAIN_WINDOW_WIDTH, initialMainBounds.width),
    minHeight: Math.min(MIN_MAIN_WINDOW_HEIGHT, initialMainBounds.height),
    show: false,
    title: 'New Shopee Tools',
    backgroundColor: '#f1f5f9',
    autoHideMenuBar: true,
    ...(iconPath ? { icon: iconPath } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  applyWindowsTaskbarAppDetails(mainWindow, winAppDetails);

  const initialBrowserBounds = resolveInitialBrowserWindowBounds(
    screen.getPrimaryDisplay()?.workArea
  );
  browserWindow = new BrowserWindow({
    width: initialBrowserBounds.width,
    height: initialBrowserBounds.height,
    ...(initialBrowserBounds.x !== undefined && initialBrowserBounds.y !== undefined
      ? { x: initialBrowserBounds.x, y: initialBrowserBounds.y }
      : { center: true }),
    minWidth: Math.min(MIN_BROWSER_WINDOW_WIDTH, initialBrowserBounds.width),
    minHeight: Math.min(MIN_BROWSER_WINDOW_HEIGHT, initialBrowserBounds.height),
    show: false,
    title: 'New Shopee Tools — Trình duyệt Đa Hồ Sơ',
    backgroundColor: '#f1f5f9',
    autoHideMenuBar: true,
    ...(iconPath ? { icon: iconPath } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  applyWindowsTaskbarAppDetails(browserWindow, winAppDetails);
  try {
    syncUnpackedWindowsShortcuts({
      isPackaged: app.isPackaged,
      isSmokeTest,
      execPath: process.execPath,
      browserShellDir,
      repoRootDir,
      iconPath,
      appDataDir: app.getPath('appData'),
      desktopDir: app.getPath('desktop'),
      exists: existsSync,
      readShortcut: (p) => shell.readShortcutLink(p),
      writeShortcut: (p, op, details) => shell.writeShortcutLink(p, op, details)
    });
  } catch {
    // ignore taskbar/shortcut sync errors
  }
  browserWindow.on('close', (event) => {
    const hasLiveMainWindow = Boolean(mainWindow && !mainWindow.isDestroyed());
    if (shouldInterceptBrowserWindowClose({ isAppQuitting, hasLiveMainWindow })) {
      event.preventDefault();
      stopAndCloseBrowserProcess(
        'browser',
        'Đã đóng cửa sổ Trình duyệt — tự động dừng các tác vụ đang chạy và đóng toàn bộ tab.'
      );
    }
  });
  browserWindow.on('show', () => {
    broadcastBrowserWindowState();
  });
  browserWindow.on('hide', () => {
    broadcastBrowserWindowState();
  });
  browserWindow.on('focus', () => {
    broadcastBrowserWindowState();
  });
  browserWindow.on('blur', () => {
    broadcastBrowserWindowState();
  });
  browserWindow.on('minimize', () => {
    broadcastBrowserWindowState();
  });
  browserWindow.on('restore', () => {
    broadcastBrowserWindowState();
  });
  browserWindow.on('closed', () => {
    browserWindow = null;
    browserWindowDockedOnce = false;
  });

  let mainWindowShown = false;
  let showFallbackTimer: NodeJS.Timeout | null = null;
  const revealMainWindow = (): void => {
    if (showFallbackTimer) {
      clearTimeout(showFallbackTimer);
      showFallbackTimer = null;
    }
    if (mainWindowShown || !mainWindow || mainWindow.isDestroyed()) return;
    mainWindowShown = true;
    mainWindow.show();
    if (initialMainBounds.x !== undefined && initialMainBounds.y !== undefined) {
      const actual = mainWindow.getBounds();
      if (
        Math.abs(actual.x - initialMainBounds.x) > 4 ||
        Math.abs(actual.y - initialMainBounds.y) > 4 ||
        Math.abs(actual.width - initialMainBounds.width) > 4 ||
        Math.abs(actual.height - initialMainBounds.height) > 4
      ) {
        mainWindow.setBounds({
          x: initialMainBounds.x,
          y: initialMainBounds.y,
          width: initialMainBounds.width,
          height: initialMainBounds.height
        });
      }
    }
    closeSplashWindow();
  };
  mainWindow.once('ready-to-show', revealMainWindow);
  mainWindow.webContents.once('did-fail-load', revealMainWindow);
  showFallbackTimer = setTimeout(revealMainWindow, 5000);
  showFallbackTimer.unref?.();

  sessionManager = new SessionManager({
    info: (s, m) => emitLog('info', s, m),
    warn: (s, m) => emitLog('warn', s, m)
  });

  if (!loginHandlerRegistered) {
    loginHandlerRegistered = true;
    app.on('login', (event, webContents, _request, authInfo, callback) => {
      sessionManager?.handleProxyLogin(event, webContents, authInfo, callback);
    });
  }

  tabManager = new TabManager(browserWindow, sessionManager, {
    onTabsChanged: (payload) => sendToRenderer('event:tabsChanged', payload),
    onLog: emitLog,
    shouldStealFocusOnAttention: (tab, attention) => canStealFocusForAttention(tab, attention),
    onAttention: (tab, attention) => {
      const profileAction = flowCoordinator.getActionForProfile(tab.profileId, tab.lane);
      const suppressKey = loginAttentionSuppressKey(tab.profileId, tab.lane);
      const isLoginAttentionSuppressed = (suppressLoginAttentionCounts.get(suppressKey) ?? 0) > 0;
      if (tab.profileId > 0 && tab.lane !== 'harvest') {
        const tabProfile = tabManager?.getTab(tab.id)?.profile;
        if (tabProfile) {
          if (attention === 'verify') {
            void checkTabVerifyAndMaybeOpenHotmail(tabProfile, tab.id, tab.url);
          } else if (attention === 'login' && !isLoginAttentionSuppressed) {
            verifyCodeHotmailWatcher?.watchTab(tabProfile, tab.id);
          }
        }
      }
      if (
        !shouldAutoRevealBrowserOnAttention({
          attention,
          isLoginAttentionSuppressed,
          profileAction,
          lane: tab.lane,
          isHarvestLaneBusy: flowCoordinator.isLaneBusy('harvest'),
          profileId: tab.profileId
        })
      ) {
        return;
      }
      const stealFocus = canStealFocusForAttention(tab, attention);
      if (stealFocus) {
        revealBrowserWindow({ focus: true });
      }
      const isXemModule = slotToModuleLane(tab.lane) === 'xem';
      const wasXem = isXemModule && flowCoordinator.laneHoldsProfile('xem', tab.profileId);
      const aborted = flowCoordinator.abortProfile(tab.profileId, attention, tab.lane);
      if (wasXem || (isXemModule && !flowCoordinator.hasAnyRunning() && !aborted)) {
        setProgress({
          running: false,
          action: null,
          profileId: tab.profileId >= 0 ? tab.profileId : null,
          needsHuman: true,
          message: formatHumanAbortMessage(attention)
        });
      } else {
        broadcastCoordinatorSnapshot();
      }
    },
    onSubaccountSettled: (tab) => {
      if (tab.lane !== 'xem' && tab.lane !== 'orders' && tab.lane !== 'marketing') {
        return;
      }
      const moduleLane = tab.lane;
      void autoSsoCoordinator
        .handleSubaccountSettled(
          tab.profileId,
          tab.id,
          tab.url,
          {
            isFlowRunning: () =>
              flowCoordinator.isProfileBusy(tab.profileId, moduleLane) ||
              flowCoordinator.isLaneBusy(moduleLane),
            hasValidPickerTab: (pid, lane = moduleLane) => {
              const p = tabManager?.findPickerTab(pid, lane);
              return Boolean(p && !p.state.attentionRequired);
            },
            isLoginFormVisible: async (tid) => {
              const wc = tabManager?.getWebContents(tid);
              if (!wc || wc.isDestroyed()) return true;
              const probe = await execPageFn(wc, pageProbeSellerLoginState).catch(() => null);
              if (!probe) {
                return execPageFn(wc, pageIsLoginForm).catch(() => true);
              }
              if (probe.hasVerifyCodeInput || probe.hasVerifyCodeText) {
                tabManager?.setTabAttention(tid, 'verify');
                const tabProfile = tabManager?.getTab(tid)?.profile;
                if (tabProfile) {
                  void openHotmailTabForProfile(tabProfile);
                }
                return true;
              }
              return probe.hasForm || probe.hasCaptchaWidget;
            },
            triggerSsoToShopList: async (pid, tid) => {
              const profile = await getRuntimeProfileById(pid, moduleLane);
              return runExclusiveFlow(
                moduleLane,
                'openPortalShop',
                async (signal) => {
                  const ssoRes = await createScopedLoginAttentionSuppressor(
                    profile.id,
                    moduleLane
                  )(() => gotoSellerCentreFromSubaccount(flowDeps(), profile, tid, signal));
                  if (ssoRes.ok && ssoRes.tabId && profile.loginType === 'subaccount') {
                    if (moduleLane === 'xem') {
                      setProgress({
                        running: true,
                        action: 'openPortalShop',
                        message: `[${profile.name}] Đã vào /portal/shop — đang tự động đọc danh sách shop...`
                      });
                    } else {
                      emitLog(
                        'info',
                        'sso',
                        `[${profile.name}][${moduleLane}] Đã vào /portal/shop — đang tự động đọc danh sách shop...`
                      );
                    }
                    return readShopListFromPicker(flowDeps(), profile, ssoRes.tabId, signal);
                  }
                  return ssoRes;
                },
                pid
              );
            },
            onLog: emitLog
          },
          moduleLane
        )
        .catch((err) => {
          emitLog('warn', 'sso', `Tự động SSO Subaccount gặp lỗi: ${err instanceof Error ? err.message : String(err)}`);
        });
    }
  });

  verifyCodeHotmailWatcher = new VerifyCodeHotmailWatcher({
    getTabState: (tid) => {
      const wc = tabManager?.getWebContents(tid);
      if (!wc || wc.isDestroyed()) return null;
      return { url: wc.getURL(), destroyed: false };
    },
    probeTab: async (tid) => {
      const wc = tabManager?.getWebContents(tid);
      if (!wc || wc.isDestroyed()) return createEmptySellerLoginProbe();
      return execPageFn(wc, pageProbeSellerLoginState).catch(() => createEmptySellerLoginProbe());
    },
    onVerifyCodeDetected: async (profile, tid) => {
      tabManager?.setTabAttention(tid, 'verify');
      await openHotmailTabForProfile(profile);
    },
    onLog: emitLog
  });

  sidecarClient = new SidecarClient({
    info: (s, m) => emitLog('info', s, m),
    warn: (s, m) => emitLog('warn', s, m),
    error: (s, m) => emitLog('error', s, m)
  });
  sidecarClient.onStatusChange((status) => {
    sendToRenderer('event:sidecarStatus', status);
  });

  appUpdater = new AppUpdaterService({
    isPackaged: app.isPackaged,
    currentVersion: app.getVersion(),
    userDataDir: app.getPath('userData'),
    tempDir: app.getPath('temp'),
    onStatusChange: (st: AppUpdateStatusDto) => sendToRenderer('event:updaterStatus', st),
    onLog: (level, msg) => emitLog(level, 'updater', msg),
    prepareForQuitAndInstall: async () => {
      isAppQuitting = true;
      stopMktScheduler();
      stopOrdersAutoLoop();
      stopPmAutoDeleteWorker();
      flowCoordinator.abortAll();
      verifyCodeHotmailWatcher?.cancelAll();
      tabManager?.destroyAll();
      closeSplashWindow();
      if (sidecarClient) {
        const client = sidecarClient;
        sidecarClient = null;
        await client.stop().catch(() => undefined);
      }
    },
    quitApp: () => {
      app.quit();
      setTimeout(() => app.exit(0), 1500).unref();
    }
  });

  registerIpcHandlers();

  const sidecarStartPromise = sidecarClient.start().then(
    (ping) => ({ ok: true as const, ping }),
    (err) => ({ ok: false as const, err })
  );

  await Promise.all([
    loadAppWindowContent(mainWindow, 'control'),
    loadAppWindowContent(browserWindow, 'browser')
  ]);

  mainWindow.on('closed', () => {
    isAppQuitting = true;
    if (showFallbackTimer) {
      clearTimeout(showFallbackTimer);
      showFallbackTimer = null;
    }
    closeSplashWindow();
    stopMktScheduler();
    stopOrdersAutoLoop();
    stopPmAutoDeleteWorker();
    mainWindow = null;
    const bw = browserWindow;
    browserWindow = null;
    if (bw && !bw.isDestroyed()) {
      bw.close();
    }
  });

  // Chờ Sidecar (đã khởi chạy song song với loadURL/loadFile) và tạo profile mặc định nếu DB trống
  const sidecarBoot = await sidecarStartPromise;
  if (sidecarBoot.ok) {
    try {
      const ping = sidecarBoot.ping;
      emitLog('success', 'sidecar', `Kết nối Sidecar v${ping.version} (${ping.dbPath})`);
      const existing = await sidecarClient.listProfiles();
      if (existing.length === 0) {
        const def = await sidecarClient.saveProfile({
          name: 'Profile Mặc Định (Xem)',
          lane: 'xem',
          loginType: 'subaccount',
          notes: 'Hồ sơ mặc định tạo tự động cho PoC giai đoạn 1'
        });
        emitLog('info', 'profile', `Đã tạo hồ sơ mặc định: ${def.name}`);
      }
      startMktScheduler();
      startOrdersAutoLoop();
      startPmAutoDeleteWorker();
    } catch (err) {
      emitLog('error', 'sidecar', `Chưa khởi động được Sidecar: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else {
    emitLog(
      'error',
      'sidecar',
      `Chưa khởi động được Sidecar: ${sidecarBoot.err instanceof Error ? sidecarBoot.err.message : String(sidecarBoot.err)}`
    );
  }
  // Khởi động kiểm tra cập nhật tự động (chỉ chạy thực tế khi isPackaged && autoCheck)
  appUpdater?.startAutoCheck();
}

app.whenReady().then(async () => {
  if (shouldAbortAsSecondInstance) {
    return;
  }
  if (isSmokeTest) {
    await runSmokeTest();
    return;
  }
  getFileLogger()?.writeBanner(`App started v${app.getVersion()} pid=${process.pid}`);
  await createMainWindow();
});

app.on('before-quit', async (event) => {
  if (isSmokeTest) return;
  isAppQuitting = true;
  appUpdater?.dispose();
  closeSplashWindow();
  stopMktScheduler();
  stopOrdersAutoLoop();
  stopPmAutoDeleteWorker();
  flowCoordinator.abortAll();
  verifyCodeHotmailWatcher?.cancelAll();
  tabManager?.destroyAll();
  if (sidecarClient) {
    event.preventDefault();
    const client = sidecarClient;
    sidecarClient = null;
    await client.stop().catch(() => undefined);
    app.exit(0);
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
