import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, ipcMain, session, shell } from 'electron';
import type {
  BrowserProfileDto,
  CreateDeleteRequestInput,
  DeleteLiveRunResultDto,
  ExportGridXlsxRequestDto,
  FlowActionResult,
  FlowLogEntry,
  FlowProgressState,
  HarvestGetStatsInput,
  HarvestResetSheetsInput,
  HarvestRunInput,
  HarvestRunStatusDto,
  HarvestScanWorkbookInput,
  HarvestSettingsDto,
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
  OrdersDashboardStatsInput,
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
  OrdersSaveProfileSettingsInput,
  OrdersStatsInput,
  OrdersSyncDirectoryInput,
  PmAttachVideoRunInput,
  PmAttachVideoRunStatusDto,
  PmAutoDeleteWorkerStatusDto,
  PmAutoUploadRunInput,
  PmAutoUploadRunStatusDto,
  PmExportSettingsDto,
  PmSaveShopExportConfigInput,
  PmStartExportInput,
  SaveHubConfigInput,
  SaveProfileInput,
  ProfileLane,
  ViewportBounds
} from '@new-shopee-tools/shared-contracts';
import { applyShopeeChromiumFlags, buildCleanChromeUserAgent } from './chromium-flags';
import { FlowCoordinator, normalizeSubaccountUser } from './flow-coordinator';
import { parseProxyUrl } from './proxy-utils';
import { SessionManager } from './session-manager';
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
  createIdleOrdersCheckStatus,
  runOrdersCheckElectron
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
  attachCdpPdpCapture,
  createIdleHarvestRunStatus,
  runHarvestScrapeFlow,
  type HarvestTabImageFetchResult
} from './flows/harvest-scrape-flow';
import {
  detachTrustedDebugger,
  ensureTrustedDebugger,
  trustedClick
} from './trusted-input';
import {
  createWebContentsPrepareTabOps,
  redownloadSlipForOrder
} from './flows/orders-prepare-flow';
import {
  runDeleteLiveForShop,
  runReconfirmDeleteLiveForShop
} from './flows/product-man-delete-live-flow';
import { execPageFn, pageIsLoginForm } from './flows/page-scripts';
import {
  ensureShopListTab,
  openAndOptionallyReadShopList,
  PORTAL_SHOP_URL,
  SUBACCOUNT_URL,
  SubaccountAutoSsoCoordinator,
  type ShopListEntryIo
} from './flows/subaccount-entry-flow';
import { isBanhangUrl, isShopPickerUrl } from './shopee-url-classifier';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Bắt buộc áp dụng cờ Chromium an toàn TRƯỚC app.whenReady()
applyShopeeChromiumFlags(app);
if (process.platform === 'win32') {
  app.setAppUserModelId('com.newshopeetools.browser');
}

function resolveAppIconPath(): string | undefined {
  const candidates = [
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

let mainWindow: BrowserWindow | null = null;
let sidecarClient: SidecarClient | null = null;
let sessionManager: SessionManager | null = null;
let tabManager: TabManager | null = null;
const flowCoordinator = new FlowCoordinator();
let suppressLoginAttentionCount = 0;
const autoSsoCoordinator = new SubaccountAutoSsoCoordinator();
let loginHandlerRegistered = false;
let currentProgress: FlowProgressState = {
  running: false,
  action: null,
  message: 'Sẵn sàng'
};
let autoUploadStatus: PmAutoUploadRunStatusDto = createIdleAutoUploadStatus();
let attachVideoStatus: PmAttachVideoRunStatusDto = createIdleAttachVideoStatus();
let ordersCheckStatus: OrdersCheckRunStatusDto = createIdleOrdersCheckStatus();
let mktRunStatus: MktRunStatusDto = createIdleMktRunStatus();
let mktSchedulerTimer: NodeJS.Timeout | null = null;
let mktSchedulerTickRunning = false;
let harvestRunStatus: HarvestRunStatusDto = createIdleHarvestRunStatus();
let ordersAutoLoopTimer: NodeJS.Timeout | null = null;
let ordersAutoLoopTickRunning = false;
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
let pmAutoDeleteStatus: PmAutoDeleteWorkerStatusDto = {
  enabled: false,
  running: false,
  lastCheckAt: null,
  lastSummary: null,
  processedCount: 0
};

function isSubaccountBusyByProductMan(subaccountUser: string | null): boolean {
  return flowCoordinator.isSubaccountBusyInLane('xem', subaccountUser);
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
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const wc = mainWindow.webContents;
  if (!wc.isDestroyed()) {
    wc.send(channel, payload);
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
  sendToRenderer('event:log', entry);
}

function setProgress(state: FlowProgressState): void {
  currentProgress = state;
  if (
    state.running &&
    autoUploadStatus.running &&
    String(autoUploadStatus.runId ?? '').startsWith('boot-') &&
    state.message
  ) {
    autoUploadStatus = {
      ...autoUploadStatus,
      phaseText: state.message,
      message: state.message
    };
  }
  if (
    state.running &&
    attachVideoStatus.running &&
    String(attachVideoStatus.runId ?? '').startsWith('boot-') &&
    state.message
  ) {
    attachVideoStatus = {
      ...attachVideoStatus,
      phaseText: state.message,
      message: state.message
    };
  }
  if (
    state.running &&
    ordersCheckStatus.running &&
    String(ordersCheckStatus.runId ?? '').startsWith('boot-') &&
    state.message
  ) {
    ordersCheckStatus = {
      ...ordersCheckStatus,
      phaseText: state.message,
      message: state.message
    };
  }
  sendToRenderer('event:progress', state);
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
  sendToRenderer('event:log', entry);
  sendToRenderer('event:harvestLog', entry);
}

function setHarvestRunStatus(next: HarvestRunStatusDto): void {
  harvestRunStatus = next;
  sendToRenderer('event:harvestStatusChanged', next);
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

function stopLaneFlowCore(lane: ProfileLane | 'all', source: string, logMessage: string): boolean {
  if (lane === 'all' || lane === 'xem') {
    autoSsoCoordinator.clearAllPending();
  }
  let stoppedAny = false;
  if (lane === 'all') {
    stoppedAny = flowCoordinator.hasAnyRunning();
    flowCoordinator.abortAll();
  } else {
    stoppedAny = flowCoordinator.abortLane(lane);
  }
  if (stoppedAny) {
    emitLog('warn', source, logMessage);
  }
  if ((lane === 'all' || lane === 'xem') && autoUploadStatus.running) {
    autoUploadStatus = {
      ...autoUploadStatus,
      phaseText: 'Đang dừng Auto Upload...',
      message: 'Đang dừng Auto Upload...'
    };
  }
  if ((lane === 'all' || lane === 'xem') && attachVideoStatus.running) {
    attachVideoStatus = {
      ...attachVideoStatus,
      phaseText: 'Đang dừng Gắn video...',
      message: 'Đang dừng Gắn video...'
    };
  }
  if ((lane === 'all' || lane === 'orders') && ordersCheckStatus.running) {
    ordersCheckStatus = {
      ...ordersCheckStatus,
      phaseText: 'Đang dừng kiểm tra đơn hàng...',
      message: 'Đang dừng kiểm tra đơn hàng...'
    };
  }
  if ((lane === 'all' || lane === 'marketing') && mktRunStatus.running) {
    setMktRunStatus({
      ...mktRunStatus,
      phaseText: 'Đang dừng Marketing...',
      message: 'Đang dừng Marketing...'
    });
  }
  if ((lane === 'all' || lane === 'harvest') && harvestRunStatus.running) {
    setHarvestRunStatus({
      ...harvestRunStatus,
      phaseText: 'Đang dừng Harvest...',
      message: 'Đang dừng Harvest...'
    });
  }
  if (lane === 'all' || lane === 'xem') {
    void sidecarClient?.pmCancelAutoUploadSession().catch(() => undefined);
  }
  return stoppedAny;
}

function ensureSidecar(): SidecarClient {
  if (!sidecarClient) {
    throw new Error('Sidecar chưa được khởi tạo');
  }
  return sidecarClient;
}

async function getProfileById(profileId: number): Promise<BrowserProfileDto> {
  const profiles = await ensureSidecar().listProfiles();
  const found = profiles.find((p) => p.id === profileId);
  if (!found) {
    throw new Error(`Không tìm thấy hồ sơ id=${profileId}`);
  }
  return found;
}

function flowDeps() {
  return {
    sidecar: ensureSidecar(),
    sessionManager: sessionManager!,
    tabManager: tabManager!,
    onLog: emitLog,
    onShopsChanged: (profileId: number) => sendToRenderer('event:shopsChanged', profileId)
  };
}

async function withLoginAttentionSuppressed<T>(fn: () => Promise<T>): Promise<T> {
  suppressLoginAttentionCount++;
  try {
    return await fn();
  } finally {
    suppressLoginAttentionCount = Math.max(0, suppressLoginAttentionCount - 1);
  }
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
  lane: ProfileLane,
  action: string,
  runner: (signal: AbortSignal, getAbortReason: () => 'verify' | 'login' | null) => Promise<T>,
  profileIds?: number | readonly number[] | null
): Promise<T> {
  const normalizedProfileIds = Array.isArray(profileIds)
    ? profileIds.filter((id): id is number => typeof id === 'number' && Number.isFinite(id))
    : typeof profileIds === 'number' && Number.isFinite(profileIds)
      ? [profileIds]
      : [];
  const subaccountUsers = await resolveProfileSubaccounts(normalizedProfileIds);

  const started = flowCoordinator.tryStart({
    lane,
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

  const handle = started.handle;
  const getAbortReason = () => flowCoordinator.getAbortReason(handle);
  setProgress({ running: true, action, message: `Đang chạy ${action}...` });

  const settleProgress = (needsHuman: boolean | undefined, message: string) => {
    const remaining = flowCoordinator.listActive().filter((entry) => entry.lane !== lane);
    if (remaining.length === 0) {
      setProgress({
        running: false,
        action: null,
        needsHuman,
        message
      });
    } else {
      setProgress({
        running: true,
        action: remaining[0].action,
        needsHuman,
        message
      });
    }
  };

  try {
    const result = await runner(handle.signal, getAbortReason);
    const reason = getAbortReason();
    if (reason && !result.needsHuman) {
      const msg = formatHumanAbortMessage(reason);
      settleProgress(true, msg);
      return {
        ...result,
        ok: false,
        needsHuman: true,
        message: msg
      };
    }
    settleProgress(result.needsHuman, result.message);
    return result;
  } catch (err) {
    const reason = getAbortReason();
    if (reason) {
      const msg = formatHumanAbortMessage(reason);
      settleProgress(true, msg);
      return { ok: false, needsHuman: true, message: msg } as T;
    }
    const msg = err instanceof Error ? err.message : String(err);
    emitLog('error', action, msg);
    settleProgress(undefined, msg);
    return { ok: false, message: msg } as T;
  } finally {
    flowCoordinator.finish(handle);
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

  ipcMain.handle('profiles:list', () => ensureSidecar().listProfiles());
  ipcMain.handle('profiles:save', async (_e, input: SaveProfileInput) => {
    const proxyCheck = parseProxyUrl(input.proxyUrl);
    if (!proxyCheck.ok) {
      throw new Error(proxyCheck.error);
    }
    const isEdit = Boolean(input.id);
    const saved = await ensureSidecar().saveProfile({
      ...input,
      proxyUrl: input.proxyUrl?.trim() ? input.proxyUrl.trim() : null
    });
    if (isEdit) {
      await sessionManager?.applyProxyForProfile(saved);
      tabManager?.updateProfileMetadata(saved);
      emitLog('info', 'profile', `Đã cập nhật hồ sơ "${saved.name}".`);
    } else {
      emitLog('success', 'profile', `Đã tạo hồ sơ "${saved.name}" (${saved.lane}).`);
    }
    return saved;
  });
  ipcMain.handle('profiles:delete', async (_e, id: number) => {
    autoSsoCoordinator.clearPending(id);
    // Đóng mọi tab của hồ sơ trước khi xoá
    if (tabManager) {
      for (const tabId of tabManager.getTabIdsForProfile(id)) {
        tabManager.closeTab(tabId);
      }
    }
    const res = await ensureSidecar().deleteProfile(id);
    emitLog('info', 'profile', `Đã xoá hồ sơ #${id}.`);
    return res;
  });

  ipcMain.handle('shops:list', (_e, profileId?: number) => ensureSidecar().listShops(profileId));
  ipcMain.handle('shops:getLatestSnapshot', (_e, shopId: number, sampleLimit?: number) =>
    ensureSidecar().getLatestSnapshot(shopId, sampleLimit)
  );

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

  const createShopListEntryIo = (): ShopListEntryIo => ({
    findValidPickerTab: (profileId) => {
      const picker = tabManager!.findPickerTab(profileId);
      if (!picker || picker.state.attentionRequired) return null;
      return { id: picker.state.id, url: picker.state.url };
    },
    findValidBanhangTab: (profileId) => {
      const found = tabManager!.listTabs().tabs.find(
        (t) => t.profileId === profileId && isBanhangUrl(t.url) && !t.attentionRequired
      );
      return found ? { id: found.id, url: found.url } : null;
    },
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
      tabManager!.closeSubaccountAndLoginTabs(profileId, keepTabId);
    },
    readShopeeCookie: (partitionKey, name) => sessionManager!.readShopeeCookie(partitionKey, name),
    runSubaccountSso: async (profile, signal) => {
      let subTab = tabManager!.findSubaccountTab(profile.id);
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
    withLoginAttentionSuppressed,
    readShopList: (profile, pickerTabId, signal) => {
      setProgress({
        running: true,
        action: 'openPortalShop',
        message: `[${profile.name}] Đã vào /portal/shop — đang tự động đọc danh sách shop...`
      });
      return readShopListFromPicker(flowDeps(), profile, pickerTabId, signal);
    },
    onLog: emitLog
  });

  const ensurePickerTabInFlow = async (
    profile: BrowserProfileDto,
    signal: AbortSignal
  ): Promise<{ ok: true; tabId: string } | { ok: false; failedResult: FlowActionResult }> => {
    const res = await ensureShopListTab(profile, createShopListEntryIo(), { signal });
    if (res.ok && res.tabId) {
      autoSsoCoordinator.clearPending(profile.id);
      return { ok: true, tabId: res.tabId };
    }
    if (res.needsHuman && profile.loginType === 'subaccount') {
      autoSsoCoordinator.markPending(profile.id);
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
    profile: BrowserProfileDto,
    opts: { autoReadShopList?: boolean; allowFastPath?: boolean } = {}
  ) => {
    const allowFastPath = opts.allowFastPath !== false && !opts.autoReadShopList;
    if (allowFastPath) {
      const existingPicker = tabManager!.findPickerTab(profile.id);
      if (existingPicker && !existingPicker.state.attentionRequired) {
        tabManager!.activateTab(existingPicker.state.id);
        tabManager!.closeSubaccountAndLoginTabs(profile.id, existingPicker.state.id);
        autoSsoCoordinator.clearPending(profile.id);
        return { ...existingPicker.state };
      }
    }

    const flowRes = await runExclusiveFlow(
      profile.lane,
      'openPortalShop',
      async (signal) => {
        const res = await openAndOptionallyReadShopList(profile, createShopListEntryIo(), {
          signal,
          autoReadShopList: opts.autoReadShopList
        });
        if (res.ok && res.tabId) {
          autoSsoCoordinator.clearPending(profile.id);
          return { ok: true, tabId: res.tabId, message: res.message };
        }
        if (res.needsHuman && profile.loginType === 'subaccount') {
          autoSsoCoordinator.markPending(profile.id);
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

  ipcMain.handle('browser:openSubaccount', async (_e, profileId: number) => {
    const profile = await getProfileById(profileId);
    return openShopListForProfile(profile, {
      autoReadShopList: profile.loginType === 'subaccount',
      allowFastPath: false
    });
  });
  ipcMain.handle('browser:openPortalShop', async (_e, profileId: number) => {
    const profile = await getProfileById(profileId);
    const existingPicker = tabManager!.findPickerTab(profile.id);
    if (existingPicker && !existingPicker.state.attentionRequired) {
      return openShopListForProfile(profile, { allowFastPath: true, autoReadShopList: false });
    }
    return openShopListForProfile(profile, {
      autoReadShopList: profile.loginType === 'subaccount',
      allowFastPath: false
    });
  });
  ipcMain.handle('browser:openUrl', async (_e, profileId: number, url: string) => {
    let parsed: URL;
    try {
      parsed = new URL((url ?? '').trim());
    } catch {
      throw new Error('URL không hợp lệ.');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Giao thức "${parsed.protocol}" không được hỗ trợ (chỉ cho phép http:// hoặc https://).`);
    }
    const profile = await getProfileById(profileId);
    return tabManager!.openTab(profile, parsed.toString(), { activate: true });
  });
  ipcMain.handle('browser:listTabs', () => tabManager!.listTabs());
  ipcMain.handle('browser:activateTab', (_e, tabId: string) => tabManager!.activateTab(tabId));
  ipcMain.handle('browser:closeTab', (_e, tabId: string) => {
    const closingTab = tabManager!.getTab(tabId);
    const closingProfileId = closingTab?.profile.id ?? null;
    tabManager!.closeTab(tabId);
    if (closingProfileId !== null && tabManager!.getTabIdsForProfile(closingProfileId).size === 0) {
      if (flowCoordinator.abortProfile(closingProfileId)) {
        emitLog(
          'warn',
          'browser',
          `Đã đóng hết tab của hồ sơ #${closingProfileId} — tự động dừng luồng đang giữ hồ sơ này.`
        );
      }
    }
  });
  ipcMain.handle('browser:navigate', (_e, tabId: string, url: string) => tabManager!.navigate(tabId, url));
  ipcMain.handle('browser:goBack', (_e, tabId: string) => tabManager!.goBack(tabId));
  ipcMain.handle('browser:goForward', (_e, tabId: string) => tabManager!.goForward(tabId));
  ipcMain.handle('browser:reload', (_e, tabId: string) => tabManager!.reload(tabId));
  ipcMain.handle('browser:toggleDevTools', (_e, tabId: string) => tabManager!.toggleDevTools(tabId));
  ipcMain.handle('browser:setViewportBounds', (_e, bounds: ViewportBounds) => tabManager!.setViewportBounds(bounds));
  ipcMain.handle('browser:setOverlayVisible', (_e, visible: boolean) => tabManager!.setOverlayVisible(visible));

  ipcMain.handle('flows:stopActiveFlow', () => {
    const targetLane = flowCoordinator.isLaneBusy('xem') ? 'xem' : 'all';
    stopLaneFlowCore(targetLane, 'flow', 'Đang yêu cầu dừng luồng hiện tại...');
  });
  ipcMain.handle('flows:getProgress', () => currentProgress);

  ipcMain.handle('flows:gotoSellerCentre', async (_e, profileId: number) =>
    runExclusiveFlow(
      'xem',
      'gotoSellerCentre',
      async (signal) => {
        const profile = await getProfileById(profileId);
        const subTab = tabManager!.findSubaccountTab(profileId);
        const pickerTab = tabManager!.findPickerTab(profileId);
        const activeId = subTab?.state.id ?? pickerTab?.state.id ?? tabManager!.getActiveTabIdForProfile(profileId);
        if (!activeId) {
          const opened = await tabManager!.openTab(profile, SUBACCOUNT_URL, { activate: true, role: 'general' });
          await tabManager!.waitForTabFinishLoad(opened.id, 20_000, signal);
          return gotoSellerCentreFromSubaccount(flowDeps(), profile, opened.id, signal);
        }
        return gotoSellerCentreFromSubaccount(flowDeps(), profile, activeId, signal);
      },
      profileId
    )
  );

  ipcMain.handle('flows:readShopList', async (_e, profileId: number) =>
    runExclusiveFlow(
      'xem',
      'readShopList',
      async (signal) => {
        const profile = await getProfileById(profileId);
        const ens = await ensurePickerTabInFlow(profile, signal);
        if (!ens.ok) return ens.failedResult;
        return readShopListFromPicker(flowDeps(), profile, ens.tabId, signal);
      },
      profileId
    )
  );

  ipcMain.handle('flows:openShop', async (_e, profileId: number, rowKey: string) =>
    runExclusiveFlow(
      'xem',
      'openShop',
      async (signal) => {
        const profile = await getProfileById(profileId);
        const ens = await ensurePickerTabInFlow(profile, signal);
        if (!ens.ok) return ens.failedResult;
        return openShopFromPicker(flowDeps(), profile, ens.tabId, rowKey, signal);
      },
      profileId
    )
  );

  ipcMain.handle(
    'flows:syncSingleShop',
    async (
      _e,
      profileId: number,
      rowKey: string,
      options?: { pushToHub?: boolean; includeExtraLists?: boolean }
    ) =>
      runExclusiveFlow(
        'xem',
        'syncSingleShop',
        async (signal) => {
          const profile = await getProfileById(profileId);
          const ens = await ensurePickerTabInFlow(profile, signal);
          if (!ens.ok) return ens.failedResult;
          const pickerTabId = ens.tabId;

          const activeId = tabManager!.getActiveTabIdForProfile(profileId);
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
            if (openedTemp && !keepForHuman) {
              const tab = tabManager!.getTab(targetShopTabId);
              if (tab && !tab.state.attentionRequired) {
                if (openedSameTab) {
                  const wc = tabManager!.getWebContents(targetShopTabId);
                  if (wc && !signal.aborted) {
                    await wc.loadURL(PORTAL_SHOP_URL).catch(() => undefined);
                  }
                } else if (tab.state.role !== 'picker') {
                  tabManager!.closeTab(targetShopTabId);
                }
              }
            }
          }
        },
        profileId
      )
  );

  ipcMain.handle(
    'flows:syncSelectedShops',
    async (
      _e,
      profileId: number,
      rowKeys: string[],
      options?: { pushToHub?: boolean; includeExtraLists?: boolean; delayMs?: number }
    ) =>
      runExclusiveFlow(
        'xem',
        'syncSelectedShops',
        async (signal) => {
          const profile = await getProfileById(profileId);
          const ens = await ensurePickerTabInFlow(profile, signal);
          if (!ens.ok) return ens.failedResult;
          const pickerTabId = ens.tabId;
          return syncMultipleShopsSequential({
            sidecar: ensureSidecar(),
            sessionManager: sessionManager!,
            tabManager: tabManager!,
            profile,
            rowKeys,
            pushToHub: options?.pushToHub === true,
            includeExtraLists: options?.includeExtraLists !== false,
            delayMs: options?.delayMs ?? 4000,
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

  ipcMain.handle(
    'productMan:publishDrafts',
    async (
      _e,
      profileId: number,
      rowKeys: string[],
      options?: { pushToHub?: boolean; syncAfter?: boolean; delayMs?: number }
    ) =>
      runExclusiveFlow(
        'xem',
        'productMan:publishDrafts',
        async (signal) => {
          const profile = await getProfileById(profileId);
          const ens = await ensurePickerTabInFlow(profile, signal);
          if (!ens.ok) return ens.failedResult;
          const pickerTabId = ens.tabId;
          return runProductManDraftActionBatch({
            action: 'publish',
            sidecar: ensureSidecar(),
            sessionManager: sessionManager!,
            tabManager: tabManager!,
            profile,
            rowKeys,
            pushToHub: options?.pushToHub === true,
            syncAfter: options?.syncAfter !== false,
            delayMs: options?.delayMs ?? 3000,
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

  ipcMain.handle(
    'productMan:deleteDrafts',
    async (
      _e,
      profileId: number,
      rowKeys: string[],
      options?: { pushToHub?: boolean; syncAfter?: boolean; delayMs?: number }
    ) =>
      runExclusiveFlow(
        'xem',
        'productMan:deleteDrafts',
        async (signal) => {
          const profile = await getProfileById(profileId);
          const ens = await ensurePickerTabInFlow(profile, signal);
          if (!ens.ok) return ens.failedResult;
          const pickerTabId = ens.tabId;
          return runProductManDraftActionBatch({
            action: 'delete',
            sidecar: ensureSidecar(),
            sessionManager: sessionManager!,
            tabManager: tabManager!,
            profile,
            rowKeys,
            pushToHub: options?.pushToHub === true,
            syncAfter: options?.syncAfter !== false,
            delayMs: options?.delayMs ?? 3000,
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
          const profile = await getProfileById(profileId);
          const ens = await ensurePickerTabInFlow(profile, signal);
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
          const profile = await getProfileById(profileId);
          const ens = await ensurePickerTabInFlow(profile, signal);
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
      const res = await runExclusiveFlow<PmAutoUploadRunStatusDto>(
        'xem',
        'productMan:startAutoUpload',
        async (signal, getAbortReason) => {
          const bootRunId = `boot-${randomUUID()}`;
          const bootStatus: PmAutoUploadRunStatusDto = {
            ...createIdleAutoUploadStatus(),
            ok: true,
            running: true,
            runId: bootRunId,
            profileId: input.profileId,
            categoryName: input.categoryName ?? '',
            currentShopIndex: 0,
            totalShops: input.targets?.length ?? 0,
            phaseText: 'Đang kiểm tra / mở danh sách shop (/portal/shop)...',
            message: 'Đang kiểm tra / mở danh sách shop (/portal/shop)...',
            needsHuman: false,
            completedShops: 0,
            skippedShops: 0,
            failedShops: 0,
            shops: (input.targets ?? []).map((t) => ({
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
            const profile = await getProfileById(input.profileId);
            const ens = await ensurePickerTabInFlow(profile, signal);
            if (!ens.ok) {
              const failed: PmAutoUploadRunStatusDto = {
                ...bootStatus,
                ok: false,
                running: false,
                phaseText: ens.failedResult.message,
                message: ens.failedResult.message,
                needsHuman: Boolean(ens.failedResult.needsHuman),
                summaryText: ens.failedResult.message
              };
              autoUploadStatus = failed;
              return failed;
            }
            const pickerTabId = ens.tabId;
            try {
              const finalStatus = await runAutoUploadMultiShop({
                input,
                sidecar: ensureSidecar(),
                sessionManager: sessionManager!,
                tabManager: tabManager!,
                profile,
                openShopFn: (rk) => openShopFromPicker(flowDeps(), profile, pickerTabId, rk, signal),
                onStatusChange: (next) => {
                  autoUploadStatus = next;
                  setProgress({
                    running: next.running,
                    action: next.running ? 'productMan:startAutoUpload' : null,
                    message: next.phaseText,
                    currentIndex: next.currentShopIndex || undefined,
                    total: next.totalShops || undefined,
                    needsHuman: next.needsHuman
                  });
                },
                onLog: emitLog,
                onShopsChanged: (pid) => sendToRenderer('event:shopsChanged', pid),
                signal
              });
              autoUploadStatus = finalStatus;
              return finalStatus;
            } finally {
              sendToRenderer('event:shopsChanged', input.profileId);
            }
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
        input.profileId
      );

      // Nếu runExclusiveFlow từ chối vì đang có luồng khác hoặc không trả về snapshot đầy đủ
      if (!Array.isArray((res as Partial<PmAutoUploadRunStatusDto>).shops)) {
        if (!flowCoordinator.isLaneBusy('xem') && String(autoUploadStatus.runId ?? '').startsWith('boot-')) {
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
    stopLaneFlowCore('xem', 'auto-upload', 'Đang yêu cầu dừng luồng Auto Upload...');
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
    stopLaneFlowCore('xem', 'attach-video', 'Đang yêu cầu dừng luồng Gắn video...');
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
      const res = await runExclusiveFlow<PmAttachVideoRunStatusDto>(
        'xem',
        'productMan:startAttachVideo',
        async (signal, getAbortReason) => {
          const bootRunId = `boot-${randomUUID()}`;
          const bootStatus: PmAttachVideoRunStatusDto = {
            ...createIdleAttachVideoStatus(),
            ok: true,
            running: true,
            runId: bootRunId,
            profileId: input.profileId,
            currentShopIndex: 0,
            totalShops: input.targets?.length ?? 0,
            phaseText: 'Đang kiểm tra / mở danh sách shop (/portal/shop)...',
            message: 'Đang kiểm tra / mở danh sách shop (/portal/shop)...',
            needsHuman: false,
            shops: (input.targets ?? []).map((t) => ({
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
            const profile = await getProfileById(input.profileId);
            const ens = await ensurePickerTabInFlow(profile, signal);
            if (!ens.ok) {
              const failed: PmAttachVideoRunStatusDto = {
                ...bootStatus,
                ok: false,
                running: false,
                phaseText: ens.failedResult.message,
                message: ens.failedResult.message,
                needsHuman: Boolean(ens.failedResult.needsHuman),
                summaryText: ens.failedResult.message
              };
              attachVideoStatus = failed;
              return failed;
            }
            const pickerTabId = ens.tabId;
            try {
              const finalStatus = await runAttachVideoMultiShop({
                input,
                sidecar: ensureSidecar(),
                sessionManager: sessionManager!,
                tabManager: tabManager!,
                profile,
                openShopFn: (rk) => openShopFromPicker(flowDeps(), profile, pickerTabId, rk, signal),
                onStatusChange: (next) => {
                  attachVideoStatus = next;
                  setProgress({
                    running: next.running,
                    action: next.running ? 'productMan:startAttachVideo' : null,
                    message: next.phaseText,
                    currentIndex: next.currentShopIndex || undefined,
                    total: next.totalShops || undefined,
                    needsHuman: next.needsHuman
                  });
                },
                onLog: emitLog,
                onShopsChanged: (pid) => sendToRenderer('event:shopsChanged', pid),
                signal
              });
              attachVideoStatus = finalStatus;
              return finalStatus;
            } finally {
              sendToRenderer('event:shopsChanged', input.profileId);
            }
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
        input.profileId
      );

      if (!Array.isArray((res as Partial<PmAttachVideoRunStatusDto>).shops)) {
        if (!flowCoordinator.isLaneBusy('xem') && String(attachVideoStatus.runId ?? '').startsWith('boot-')) {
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

  // Orders O1 IPC handlers
  ipcMain.handle(
    'orders:startCheck',
    async (_e, input: OrdersCheckRunInput): Promise<FlowActionResult> =>
      startOrdersCheckInternal(input)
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
          const profile = await getProfileById(input.profileId);
          let shopTabId: string | null = null;
          let openedTemp = false;
          let openedSameTab = false;
          let keepForHuman = false;

          try {
            if (input.shopRowKey?.trim()) {
              const ens = await ensurePickerTabInFlow(profile, signal);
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
              const activeId = tabManager!.getActiveTabIdForProfile(input.profileId);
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
            if (openedTemp && shopTabId && !keepForHuman) {
              const tab = tabManager!.getTab(shopTabId);
              if (tab && !tab.state.attentionRequired) {
                if (openedSameTab) {
                  const tabWc = tabManager!.getWebContents(shopTabId);
                  if (tabWc && !tabWc.isDestroyed() && !signal.aborted) {
                    await tabWc.loadURL(PORTAL_SHOP_URL).catch(() => undefined);
                    await tabManager!.waitForTabFinishLoad(shopTabId, 20_000, signal).catch(() => undefined);
                  }
                } else if (tab.state.role !== 'picker') {
                  tabManager!.closeTab(shopTabId);
                }
              }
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
  ipcMain.handle('mkt:saveSettings', (_e, input: MktGlobalSettingsDto) =>
    ensureSidecar().mktSaveSettings(input)
  );
  ipcMain.handle('mkt:listProfiles', () => ensureSidecar().mktListProfiles());
  ipcMain.handle('mkt:importProfiles', () => ensureSidecar().mktImportProfiles());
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
  ipcMain.handle('mkt:startRun', async (_e, input: MktRunInput): Promise<MktRunStatusDto> =>
    startMarketingRunInternal(input)
  );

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
  ipcMain.handle('harvest:stopRun', (): FlowActionResult => {
    const wasRunning = stopLaneFlowCore('harvest', 'harvest', 'Đang yêu cầu dừng luồng Harvest...');
    return {
      ok: true,
      message: wasRunning
        ? 'Đã gửi yêu cầu dừng luồng Harvest.'
        : 'Không có lượt Harvest nào đang chạy.'
    };
  });
  ipcMain.handle(
    'harvest:startRun',
    async (_e, input: HarvestRunInput): Promise<HarvestRunStatusDto> =>
      startHarvestRunInternal(input)
  );
}

async function ensurePickerForProfileInCurrentFlow(
  profile: BrowserProfileDto,
  signal: AbortSignal
): Promise<{ ok: true; tabId: string } | { ok: false; failedResult: FlowActionResult }> {
  const res = await ensureShopListTab(
    profile,
    {
      findValidPickerTab: (pid) => {
        const picker = tabManager!.findPickerTab(pid);
        if (!picker || picker.state.attentionRequired) return null;
        return { id: picker.state.id, url: picker.state.url };
      },
      findValidBanhangTab: (pid) => {
        const found = tabManager!.listTabs().tabs.find(
          (t) => t.profileId === pid && isBanhangUrl(t.url) && !t.attentionRequired
        );
        return found ? { id: found.id, url: found.url } : null;
      },
      activateTab: (tid) => tabManager!.activateTab(tid),
      navigateTab: async (tid, url) => {
        tabManager!.navigate(tid, url);
      },
      openTab: async (p, url, role) => {
        const opened = await tabManager!.openTab(p, url, { activate: true, role });
        return { id: opened.id };
      },
      waitForTabFinishLoad: (tid, timeoutMs, s) =>
        tabManager!.waitForTabFinishLoad(tid, timeoutMs, s),
      getTabUrl: (tid) =>
        tabManager!.getWebContents(tid)?.getURL() ?? tabManager!.getTab(tid)?.state.url ?? null,
      closeTab: (tid) => tabManager!.closeTab(tid),
      cleanupStaleEntryTabs: (pid, keepTabId) => {
        tabManager!.closeSubaccountAndLoginTabs(pid, keepTabId);
      },
      readShopeeCookie: (partitionKey, name) =>
        sessionManager!.readShopeeCookie(partitionKey, name),
      runSubaccountSso: async (p, s) => {
        let subTab = tabManager!.findSubaccountTab(p.id);
        if (!subTab) {
          const opened = await tabManager!.openTab(p, SUBACCOUNT_URL, {
            activate: true,
            role: 'general'
          });
          await tabManager!.waitForTabFinishLoad(opened.id, 20_000, s);
          subTab = tabManager!.getTab(opened.id) ?? null;
        }
        if (!subTab) {
          return { ok: false, message: 'Không mở được tab Subaccount.' };
        }
        return gotoSellerCentreFromSubaccount(flowDeps(), p, subTab.state.id, s);
      },
      withLoginAttentionSuppressed,
      onLog: emitLog
    },
    { signal }
  );
  if (res.ok && res.tabId) {
    autoSsoCoordinator.clearPending(profile.id);
    return { ok: true, tabId: res.tabId };
  }
  if (res.needsHuman && profile.loginType === 'subaccount') {
    autoSsoCoordinator.markPending(profile.id);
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
        const profile = await getProfileById(input.profileId);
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
        if (opts.autoDiscoverShopsIfEmpty && (!input.shopRowKeys || input.shopRowKeys.length === 0)) {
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
          sidecar: ensureSidecar(),
          sessionManager: sessionManager!,
          tabManager: tabManager!,
          profile,
          openShopFn: (rk) => openShopFromPicker(flowDeps(), profile, pickerTabId, rk, signal),
          onStatusChange: (next) => {
            ordersCheckStatus = next;
            setProgress({
              running: next.running,
              action: next.running ? 'orders:startCheck' : null,
              message: next.phaseText,
              currentShop: next.currentShopName ?? undefined,
              currentIndex: next.currentShopIndex || undefined,
              total: next.totalShops || undefined
            });
          },
          onLog: emitLog,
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
      useHubLease: true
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
          listProfiles: () => ensureSidecar().listProfiles(),
          openTabForProfile: async (profile, initialUrl) => {
            const opened = await tabManager!.openTab(profile, initialUrl, {
              activate: true,
              role: 'general'
            });
            return { tabId: opened.id };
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
          onStatusChange: (next) => {
            setHarvestRunStatus(next);
            setProgress({
              running: next.running,
              action: next.running ? 'harvest:run' : null,
              message: next.phaseText,
              currentIndex: next.processed || undefined,
              total: next.totalTodo || undefined,
              needsHuman: next.blockedByVerify || undefined
            });
          },
          onLog: emitHarvestLog,
          signal
        });
        setHarvestRunStatus(finalStatus);
        return {
          ...finalStatus,
          needsHuman:
            finalStatus.blockedByVerify ||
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
    input.profileIds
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

const pickerTabByProfile = new Map<number, string>();

async function startMarketingRunInternal(input: MktRunInput): Promise<MktRunStatusDto> {
  const res = await runExclusiveFlow<FlowActionResult & MktRunStatusDto>(
    'marketing',
    'marketing:run',
    async (signal, getAbortReason) => {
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
        const finalStatus = await runMarketingFlow(input, {
          sidecar: ensureSidecar(),
          ensurePickerAndReadShops: async (profile, sig) => {
            const profileDto = await getProfileById(profile.profileId);
            const ens = await ensureShopListTab(profileDto, {
              findValidPickerTab: (pid) => {
                const picker = tabManager!.findPickerTab(pid);
                if (!picker || picker.state.attentionRequired) return null;
                return { id: picker.state.id, url: picker.state.url };
              },
              findValidBanhangTab: (pid) => {
                const found = tabManager!.listTabs().tabs.find(
                  (t) => t.profileId === pid && isBanhangUrl(t.url) && !t.attentionRequired
                );
                return found ? { id: found.id, url: found.url } : null;
              },
              activateTab: (tid) => tabManager!.activateTab(tid),
              navigateTab: async (tid, url) => { tabManager!.navigate(tid, url); },
              openTab: async (p, url, role) => {
                const opened = await tabManager!.openTab(p, url, { activate: true, role });
                return { id: opened.id };
              },
              waitForTabFinishLoad: (tid, timeoutMs, s) =>
                tabManager!.waitForTabFinishLoad(tid, timeoutMs, s),
              getTabUrl: (tid) =>
                tabManager!.getWebContents(tid)?.getURL() ?? tabManager!.getTab(tid)?.state.url ?? null,
              closeTab: (tid) => tabManager!.closeTab(tid),
              cleanupStaleEntryTabs: (pid, keepTabId) => {
                tabManager!.closeSubaccountAndLoginTabs(pid, keepTabId);
              },
              readShopeeCookie: (partitionKey, name) =>
                sessionManager!.readShopeeCookie(partitionKey, name),
              runSubaccountSso: async (p, s) => {
                let subTab = tabManager!.findSubaccountTab(p.id);
                if (!subTab) {
                  const opened = await tabManager!.openTab(p, SUBACCOUNT_URL, {
                    activate: true,
                    role: 'general'
                  });
                  await tabManager!.waitForTabFinishLoad(opened.id, 20_000, s);
                  subTab = tabManager!.getTab(opened.id) ?? null;
                }
                if (!subTab) {
                  return { ok: false, message: 'Không mở được tab Subaccount.' };
                }
                return gotoSellerCentreFromSubaccount(flowDeps(), p, subTab.state.id, s);
              },
              withLoginAttentionSuppressed,
              onLog: emitMktLog
            }, { signal: sig });

            if (!ens.ok || !ens.tabId) {
              return { ok: false, needsHuman: ens.needsHuman, message: ens.message };
            }
            pickerTabByProfile.set(profile.profileId, ens.tabId);
            const readRes = await readShopListFromPicker(flowDeps(), profileDto, ens.tabId, sig);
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
            const profileDto = await getProfileById(profileId);
            let pickerTabId = pickerTabByProfile.get(profileId);
            if (!pickerTabId || !tabManager!.getTab(pickerTabId)) {
              const existing = tabManager!.findPickerTab(profileId);
              pickerTabId = existing?.state.id;
            }
            if (!pickerTabId) {
              return { ok: false, message: 'Mất tab /portal/shop cho hồ sơ Marketing.' };
            }
            return openShopFromPicker(flowDeps(), profileDto, pickerTabId, rowKey, sig);
          },
          closeShopTab: async (tabId, sameTab) => {
            const tab = tabManager!.getTab(tabId);
            if (!tab || tab.state.attentionRequired) return;
            if (sameTab) {
              const wc = tabManager!.getWebContents(tabId);
              if (wc && !wc.isDestroyed()) {
                await wc.loadURL(PORTAL_SHOP_URL).catch(() => undefined);
                await tabManager!.waitForTabFinishLoad(tabId, 20_000).catch(() => undefined);
              }
            } else if (tab.state.role !== 'picker') {
              tabManager!.closeTab(tabId);
            }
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
            return wc.debugger.sendCommand(method, params ?? {});
          },
          dbgDetach: async (tabId) => {
            const wc = tabManager!.getWebContents(tabId);
            if (wc) detachTrustedDebugger(wc);
          },
          getCookie: async (profileId, name) => {
            const profileDto = await getProfileById(profileId);
            const value = await sessionManager!.readShopeeCookie(profileDto.partitionKey, name);
            return value || null;
          },
          markTabAttention: (tabId) => {
            tabManager!.activateTab(tabId);
          },
          isSubaccountBusyByProductMan,
          onStatusChange: (next) => {
            setMktRunStatus(next);
            setProgress({
              running: next.running,
              action: next.running ? 'marketing:run' : null,
              message: next.phaseText,
              currentShop: next.currentShop ?? undefined,
              currentIndex: next.currentShopIndex || undefined,
              total: next.totalShops || undefined,
              needsHuman: next.captcha || undefined
            });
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
    input.profileIds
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
  try {
    const due = await sidecarClient.mktCheckDueSchedules({ claimAttempt: true });
    if (!due.length) return;
    for (const item of due) {
      if (flowCoordinator.isLaneBusy('marketing') || !sidecarClient?.getStatus().connected) break;
      const program = loaiToProgramKind(item.loai);
      emitMktLog(
        'info',
        'mkt-scheduler',
        `Tự động chạy hồ sơ #${item.profileId} (${program}): ${item.moTa}`
      );
      await startMarketingRunInternal({
        profileIds: [item.profileId],
        programs: [program],
        manual: false
      });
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
        if (flowCoordinator.laneHoldsProfile('orders', cmd.ordersProfileId)) {
          flowCoordinator.abortLane('orders');
        }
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
        if (cmd.ordersProfileId != null && flowCoordinator.laneHoldsProfile('orders', cmd.ordersProfileId)) {
          flowCoordinator.abortLane('orders');
        }
        if (
          cmd.marketingProfileId != null &&
          flowCoordinator.laneHoldsProfile('marketing', cmd.marketingProfileId)
        ) {
          flowCoordinator.abortLane('marketing');
        }
        if (targetLogin) {
          if (flowCoordinator.isSubaccountBusyInLane('orders', targetLogin)) {
            flowCoordinator.abortLane('orders');
          }
          if (flowCoordinator.isSubaccountBusyInLane('marketing', targetLogin)) {
            flowCoordinator.abortLane('marketing');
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
      if (sub && flowCoordinator.isSubaccountBusyInLane('xem', sub)) {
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
  try {
    const settings = await sidecarClient.ordersGetAutoLoopSettings();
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
      if (!poll.ok && !poll.skipped && poll.error) {
        setOrdersAutoLoopStatus({
          ...ordersAutoLoopStatus,
          lastError: poll.error
        });
      }
      for (const cmd of poll.commands ?? []) {
        await handleOrdersHubCommand(cmd);
      }
    }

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

      let lastErr: string | null = null;
      for (const profileId of settings.profileIds) {
        if (isSmokeTest || !sidecarClient?.getStatus().connected || !mainWindow) break;
        try {
          const res = await runOrdersCheckForProfile(profileId);
          if (!res.ok) {
            lastErr = res.message;
          }
        } catch (err) {
          lastErr = err instanceof Error ? err.message : String(err);
          emitLog('warn', 'orders-loop', `Lỗi check đơn hồ sơ #${profileId}: ${lastErr}`);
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
  setPmAutoDeleteStatus({
    ...pmAutoDeleteStatus,
    running: true,
    lastCheckAt: new Date().toISOString()
  });

  try {
    const pending = await sidecarClient.pmListPendingDeleteRequests();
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
    const xemProfiles = new Map<number, BrowserProfileDto>(
      profiles.filter((p) => p.lane === 'xem').map((p) => [p.id, p])
    );
    const allShops = await sidecarClient.listShops();

    let processedInTick = 0;
    let lastSummary = 'Chưa khớp được shop cục bộ nào.';

    for (const req of candidates) {
      if (!pmAutoDeleteStatus.enabled || flowCoordinator.isLaneBusy('xem')) break;
      const shopMatch = allShops.find(
        (s) => s.shopId === req.shopId && xemProfiles.has(s.profileId)
      );
      if (!shopMatch) continue;
      const profile = xemProfiles.get(shopMatch.profileId)!;
      if (
        profile.subaccountUser &&
        flowCoordinator.isSubaccountBusyInLane('marketing', profile.subaccountUser)
      ) {
        emitLog(
          'info',
          'pm-autodelete',
          `Tạm hoãn xoá shop #${req.shopId}: subaccount "${profile.subaccountUser}" đang bận ở Marketing.`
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
      lastSummary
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

async function createMainWindow(): Promise<void> {
  const iconPath = resolveAppIconPath();
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1120,
    minHeight: 700,
    title: 'New Shopee Tools — Multi-Profile Browser Shell',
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
  mainWindow.maximize();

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

  tabManager = new TabManager(mainWindow, sessionManager, {
    onTabsChanged: (payload) => sendToRenderer('event:tabsChanged', payload),
    onLog: emitLog,
    onAttention: (tab, attention) => {
      const isSsoFlow =
        currentProgress.action === 'gotoSellerCentre' || currentProgress.action === 'openPortalShop';
      if (attention === 'login' && (suppressLoginAttentionCount > 0 || isSsoFlow)) {
        // Để luồng SSO tự chờ trang ổn định và xác nhận xem có bị đẩy về login thật hay không
        return;
      }
      if (flowCoordinator.laneHoldsProfile('harvest', tab.profileId)) {
        // Harvest tự xoay hồ sơ khi mất đăng nhập hoặc tạm dừng có kiểm soát khi gặp /verify
        return;
      }
      const aborted = flowCoordinator.abortProfile(tab.profileId, attention);
      if (aborted || !flowCoordinator.hasAnyRunning()) {
        setProgress({
          running: flowCoordinator.hasAnyRunning(),
          action: flowCoordinator.listActive()[0]?.action ?? null,
          needsHuman: true,
          message: formatHumanAbortMessage(attention)
        });
      }
    },
    onSubaccountSettled: (tab) => {
      void autoSsoCoordinator
        .handleSubaccountSettled(tab.profileId, tab.id, tab.url, {
          isFlowRunning: () => flowCoordinator.isProfileBusy(tab.profileId) || flowCoordinator.isLaneBusy('xem'),
          hasValidPickerTab: (pid) => {
            const p = tabManager?.findPickerTab(pid);
            return Boolean(p && !p.state.attentionRequired);
          },
          isLoginFormVisible: async (tid) => {
            const wc = tabManager?.getWebContents(tid);
            if (!wc) return true;
            return execPageFn(wc, pageIsLoginForm).catch(() => true);
          },
          triggerSsoToShopList: async (pid, tid) => {
            const profile = await getProfileById(pid);
            return runExclusiveFlow(
              profile.lane,
              'openPortalShop',
              async (signal) => {
                const ssoRes = await withLoginAttentionSuppressed(() =>
                  gotoSellerCentreFromSubaccount(flowDeps(), profile, tid, signal)
                );
                if (ssoRes.ok && ssoRes.tabId && profile.loginType === 'subaccount') {
                  setProgress({
                    running: true,
                    action: 'openPortalShop',
                    message: `[${profile.name}] Đã vào /portal/shop — đang tự động đọc danh sách shop...`
                  });
                  return readShopListFromPicker(flowDeps(), profile, ssoRes.tabId, signal);
                }
                return ssoRes;
              },
              pid
            );
          },
          onLog: emitLog
        })
        .catch((err) => {
          emitLog('warn', 'sso', `Tự động SSO Subaccount gặp lỗi: ${err instanceof Error ? err.message : String(err)}`);
        });
    }
  });

  sidecarClient = new SidecarClient({
    info: (s, m) => emitLog('info', s, m),
    warn: (s, m) => emitLog('warn', s, m),
    error: (s, m) => emitLog('error', s, m)
  });
  sidecarClient.onStatusChange((status) => {
    sendToRenderer('event:sidecarStatus', status);
  });

  registerIpcHandlers();

  if (process.env.ELECTRON_RENDERER_URL) {
    await mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    await mainWindow.loadFile(join(__dirname, '../renderer/index.html'));
  }

  mainWindow.on('closed', () => {
    stopMktScheduler();
    stopOrdersAutoLoop();
    stopPmAutoDeleteWorker();
    mainWindow = null;
  });

  // Khởi động Sidecar và tạo profile mặc định nếu DB trống
  try {
    const ping = await sidecarClient.start();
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
}

app.whenReady().then(async () => {
  if (isSmokeTest) {
    await runSmokeTest();
    return;
  }
  await createMainWindow();
});

app.on('before-quit', async (event) => {
  if (isSmokeTest) return;
  stopMktScheduler();
  stopOrdersAutoLoop();
  stopPmAutoDeleteWorker();
  flowCoordinator.abortAll();
  tabManager?.destroyAll();
  if (sidecarClient && sidecarClient.getStatus().connected) {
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
