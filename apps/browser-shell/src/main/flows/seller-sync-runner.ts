import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { WebContents } from 'electron';
import type {
  BrowserProfileDto,
  FlowActionResult,
  FlowProgressState,
  SellerSyncSnapshotPayload
} from '@new-shopee-tools/shared-contracts';
import type { SessionManager } from '../session-manager';
import type { SidecarClient } from '../sidecar-client';
import type { TabManager } from '../tab-manager';
import { classifyShopeeTabAlert, isBanhangUrl } from '../shopee-url-classifier';
import { getSellerReturnUrl } from './subaccount-entry-flow';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

let cachedCoreSource: string | null = null;

export function resolveVendorSyncCorePath(): string {
  const candidates = [
    resolve(__dirname, 'flows/vendor/seller-sync-core.js'),
    resolve(__dirname, 'vendor/seller-sync-core.js'),
    resolve(__dirname, '../flows/vendor/seller-sync-core.js'),
    resolve(process.cwd(), 'src/main/flows/vendor/seller-sync-core.js'),
    resolve(process.cwd(), 'out/main/flows/vendor/seller-sync-core.js')
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error(`Không tìm thấy vendor/seller-sync-core.js. Đã thử: ${candidates.join(', ')}`);
}

export function loadVendorSyncCoreSource(): string {
  if (cachedCoreSource) return cachedCoreSource;
  const path = resolveVendorSyncCorePath();
  cachedCoreSource = readFileSync(path, 'utf8');
  return cachedCoreSource;
}

export async function ensureSyncCoreInjected(wc: WebContents): Promise<void> {
  const already = await wc.executeJavaScript('Boolean(globalThis.__shopeeSellerSyncCore)', true);
  if (!already) {
    const src = loadVendorSyncCoreSource();
    await wc.executeJavaScript(src, true);
  }
}

export function parseExpectedShopId(rowKey?: string | null): number | null {
  const trimmed = (rowKey ?? '').trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const num = Number(trimmed);
  return num > 0 && Number.isSafeInteger(num) ? num : null;
}

export interface ReadShopInfoResult {
  ok: boolean;
  shopId?: number;
  shopName?: string | null;
  mismatch?: boolean;
  error?: string;
}

export const DEFAULT_SHOP_SWITCH_SETTLE_WAITS_MS: readonly number[] = [800, 1200, 1500, 2000, 2500, 3000];

export interface WaitForExpectedShopInfoOptions {
  expectedShopId?: number | null;
  readOnce: (attemptIndex: number) => Promise<ReadShopInfoResult>;
  signal?: AbortSignal;
  onLog?: (level: 'info' | 'warn' | 'error' | 'success', source: string, message: string) => void;
  logPrefix?: string;
  settleWaitsMs?: readonly number[];
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function waitForExpectedShopInfo(
  opts: WaitForExpectedShopInfoOptions
): Promise<ReadShopInfoResult> {
  const {
    expectedShopId = null,
    readOnce,
    signal,
    onLog,
    logPrefix = '',
    settleWaitsMs = DEFAULT_SHOP_SWITCH_SETTLE_WAITS_MS,
    sleep = sleepAbortable
  } = opts;

  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) {
      return { ok: false, error: 'Đã dừng bởi người dùng' };
    }
    const res = await readOnce(attempt);
    if (signal?.aborted) {
      return { ok: false, error: 'Đã dừng bởi người dùng' };
    }
    if (!res.ok) {
      return res;
    }
    if (expectedShopId == null || res.shopId === expectedShopId) {
      return { ok: true, shopId: res.shopId, shopName: res.shopName ?? null };
    }
    if (attempt >= settleWaitsMs.length) {
      return {
        ok: false,
        shopId: res.shopId,
        shopName: res.shopName ?? null,
        mismatch: true,
        error: `Shopee chưa chuyển sang đúng shop #${expectedShopId} (tab hiện vẫn trả #${res.shopId}${res.shopName ? ` - ${res.shopName}` : ''}).`
      };
    }
    const waitMs = settleWaitsMs[attempt];
    onLog?.(
      'info',
      'shop-switch',
      `${logPrefix}Tab đang hoàn tất chuyển sang shop #${expectedShopId} (hiện vẫn là #${res.shopId}) — chờ ${(waitMs / 1000).toFixed(1)}s rồi kiểm tra lại (${attempt + 1}/${settleWaitsMs.length})...`
    );
    await sleep(waitMs, signal);
  }
}

export interface ReadShopInfoOptions {
  expectedShopId?: number | null;
  signal?: AbortSignal;
  onLog?: (level: 'info' | 'warn' | 'error' | 'success', source: string, message: string) => void;
  logPrefix?: string;
  settleWaitsMs?: readonly number[];
}

export async function readShopInfoOnly(
  wc: WebContents,
  sessionManager: SessionManager,
  partitionKey: string,
  opts: ReadShopInfoOptions = {}
): Promise<ReadShopInfoResult> {
  return waitForExpectedShopInfo({
    expectedShopId: opts.expectedShopId,
    signal: opts.signal,
    onLog: opts.onLog,
    logPrefix: opts.logPrefix,
    settleWaitsMs: opts.settleWaitsMs,
    readOnce: async (attempt) => {
      try {
        if (wc.isDestroyed()) {
          return { ok: false, error: 'Tab đã đóng' };
        }
        const url = wc.getURL();
        if (!isBanhangUrl(url)) {
          return { ok: false, error: `Tab không ở banhang.shopee.vn (${url})` };
        }
        // Đọc lại từ Electron cookie jar ở mỗi lần thử để lấy SPC_CDS mới nhất (kể cả HttpOnly).
        const cds = await sessionManager.readShopeeCookie(partitionKey, 'SPC_CDS');
        await ensureSyncCoreInjected(wc);
        const rateLimitRetry = attempt === 0;

        const script = `(async () => {
      const core = globalThis.__shopeeSellerSyncCore;
      if (!core) return { ok: false, error: "Chưa nạp được seller-sync-core.js" };
      let cds = ${JSON.stringify(cds)};
      if (!cds) {
        const m = (document.cookie || "").match(/(?:^|;\\s*)SPC_CDS=([^;]*)/);
        if (m) { try { cds = decodeURIComponent(m[1]); } catch { cds = m[1]; } }
      }
      if (!cds) return { ok: false, error: "Không đọc được cookie SPC_CDS" };
      const fetchJson = async (targetUrl) => {
        if (!targetUrl.startsWith(core.ORIGIN + "/")) throw new Error("URL ngoài Seller Centre");
        const res = await fetch(targetUrl, {
          method: "GET",
          credentials: "include",
          redirect: "manual",
          headers: { accept: "application/json, text/plain, */*", "caller-source": "local_pc", locale: "vi" }
        });
        if (res.type === "opaqueredirect") throw new Error("Shopee chuyển hướng (cần đăng nhập/xác minh)");
        if (res.status === 401) throw core.tagApiPath(new Error("HTTP 401 (cần đăng nhập lại)"), targetUrl);
        if (res.status === 429) throw core.tagApiPath(new Error(core.RATE_LIMIT_MSG), targetUrl);
        if (res.status === 403) throw core.tagApiPath(new Error(core.FORBIDDEN_MSG), targetUrl);
        if (!res.ok) throw core.tagApiPath(new Error("HTTP " + res.status), targetUrl);
        return await res.json();
      };
      try {
        const info = await core.readShopInfoSettled({
          fetchJson,
          cds,
          getCds: () => {
            const m = (document.cookie || "").match(/(?:^|;\\s*)SPC_CDS=([^;]*)/);
            if (!m) return cds;
            try { return decodeURIComponent(m[1]); } catch { return m[1]; }
          },
          sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
          rateLimitRetry: ${JSON.stringify(rateLimitRetry)}
        });
        return { ok: true, shopId: info.shop.shopId, shopName: info.shop.name ?? null };
      } catch (e) {
        return { ok: false, error: core.describeErr(e) };
      }
    })()`;

        return (await wc.executeJavaScript(script, true)) as ReadShopInfoResult;
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  });
}

function isHumanAuthErrorMessage(errorText: string): boolean {
  const lower = errorText.toLowerCase();
  return (
    lower.includes('opaqueredirect') ||
    lower.includes('chuyển hướng') ||
    lower.includes('cần đăng nhập') ||
    lower.includes('xác minh') ||
    lower.includes('http 401') ||
    lower.includes('spc_cds') ||
    lower.includes('/verify') ||
    lower.includes('/login') ||
    lower.includes('/signin')
  );
}

export interface SyncShopProductsOptions {
  sidecar: SidecarClient;
  sessionManager: SessionManager;
  tabManager: TabManager;
  profile: BrowserProfileDto;
  shopTabId: string;
  rowKey?: string;
  pushToHub?: boolean;
  includeExtraLists?: boolean;
  onLog: (level: 'info' | 'warn' | 'error' | 'success', source: string, message: string) => void;
  signal?: AbortSignal;
}

export interface SyncShopReadOnlyResult extends FlowActionResult {
  draftCount?: number;
  liveCount?: number;
  violationCount?: number;
  reviewingCount?: number;
}

export async function syncShopProductsReadOnly(opts: SyncShopProductsOptions): Promise<SyncShopReadOnlyResult> {
  const {
    sidecar,
    sessionManager,
    tabManager,
    profile,
    shopTabId,
    rowKey,
    pushToHub = false,
    includeExtraLists = true,
    onLog,
    signal
  } = opts;

  if (signal?.aborted) {
    return { ok: false, message: 'Đã dừng bởi người dùng' };
  }

  const wc = tabManager.getWebContents(shopTabId);
  if (!wc) {
    return { ok: false, message: 'Tab shop không tồn tại hoặc đã đóng' };
  }

  const url = wc.getURL();
  const alert = classifyShopeeTabAlert(url);
  if (alert) {
    tabManager.activateTab(shopTabId);
    return {
      ok: false,
      needsHuman: true,
      tabId: shopTabId,
      message:
        alert === 'verify'
          ? 'Tab shop đang ở trang xác minh (/verify) — hãy hoàn tất trực tiếp rồi thử lại.'
          : 'Tab shop yêu cầu đăng nhập — hãy đăng nhập trực tiếp rồi thử lại.'
    };
  }
  if (!isBanhangUrl(url)) {
    return { ok: false, message: `Tab hiện không ở banhang.shopee.vn: ${url}` };
  }

  const expectedShopId = parseExpectedShopId(rowKey);
  if (expectedShopId !== null) {
    const preCheck = await readShopInfoOnly(wc, sessionManager, profile.partitionKey, {
      expectedShopId,
      signal,
      onLog,
      logPrefix: `[${profile.name}] `
    });
    if (!preCheck.ok) {
      const errText = preCheck.error || `Không xác nhận được đúng shop #${expectedShopId} trước khi đồng bộ.`;
      const needsHuman = isHumanAuthErrorMessage(errText);
      if (needsHuman) {
        tabManager.activateTab(shopTabId);
      }
      onLog(needsHuman ? 'warn' : 'error', 'sync', `[${profile.name}] ${errText}`);
      return { ok: false, needsHuman: needsHuman || undefined, tabId: shopTabId, message: errText };
    }
  }

  // Đọc từ Electron session cookie jar để hỗ trợ cả cookie HttpOnly (SPC_CDS / SPC_U).
  const cds = await sessionManager.readShopeeCookie(profile.partitionKey, 'SPC_CDS');
  const spcU = await sessionManager.readShopeeCookie(profile.partitionKey, 'SPC_U');

  if (!cds) {
    onLog('warn', 'sync', `[${profile.name}] Không đọc được cookie SPC_CDS từ session — thử đọc document.cookie trong trang.`);
  }

  await ensureSyncCoreInjected(wc);
  onLog('info', 'sync', `[${profile.name}] Bắt đầu đồng bộ chỉ-đọc (GET) cho ${rowKey || url}...`);

  const runId = randomUUID();
  const script = `(async () => {
    const core = globalThis.__shopeeSellerSyncCore;
    if (!core) return { ok: false, error: "Chưa nạp được seller-sync-core.js" };
    const runId = ${JSON.stringify(runId)};
    const runState = { cancelled: false, controller: new AbortController() };
    globalThis.__nstSyncRuns = globalThis.__nstSyncRuns || {};
    globalThis.__nstSyncRuns[runId] = runState;

    const abortableSleep = (ms) => new Promise((resolve) => {
      if (runState.cancelled) { resolve(); return; }
      const timer = setTimeout(() => {
        runState.controller.signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      runState.controller.signal.addEventListener("abort", onAbort, { once: true });
    });

    let cds = ${JSON.stringify(cds)};
    const shopUserId = ${JSON.stringify(spcU)};
    const extraLists = ${JSON.stringify(includeExtraLists)};
    const readCookieCds = () => {
      const m = (document.cookie || "").match(/(?:^|;\\s*)SPC_CDS=([^;]*)/);
      if (!m) return cds;
      try { return decodeURIComponent(m[1]); } catch { return m[1]; }
    };
    if (!cds) cds = readCookieCds();
    const logs = [];
    let needsHuman = false;

    try {
      if (!cds) {
        needsHuman = true;
        return { ok: false, needsHuman: true, error: "Không đọc được cookie SPC_CDS — đăng nhập lại Seller Centre rồi thử lại", logs };
      }

      // CHỈ ĐỌC (GET-only) — tuyệt đối không POST/ghi lên Seller Centre ở PoC Giai đoạn 1.
      const fetchJson = async (targetUrl) => {
        if (runState.cancelled) throw new Error("Đã dừng bởi người dùng");
        if (!targetUrl.startsWith(core.ORIGIN + "/")) throw new Error("URL ngoài Seller Centre");
        const res = await fetch(targetUrl, {
          method: "GET",
          credentials: "include",
          redirect: "manual",
          signal: runState.controller.signal,
          headers: {
            accept: "application/json, text/plain, */*",
            "caller-source": "local_pc",
            locale: "vi"
          }
        });
        if (res.type === "opaqueredirect") {
          needsHuman = true;
          throw new Error("Shopee chuyển hướng (cần đăng nhập hoặc xác minh)");
        }
        if (res.status === 401) {
          needsHuman = true;
          throw core.tagApiPath(new Error("HTTP 401 — cần đăng nhập lại Seller Centre"), targetUrl);
        }
        if (res.status === 429) throw core.tagApiPath(new Error(core.RATE_LIMIT_MSG), targetUrl);
        if (res.status === 403) throw core.tagApiPath(new Error(core.FORBIDDEN_MSG), targetUrl);
        if (!res.ok) throw core.tagApiPath(new Error("HTTP " + res.status), targetUrl);
        return await res.json();
      };

      const r = await core.runSync({
        fetchJson,
        cds,
        getCds: readCookieCds,
        shopUserId,
        sleep: abortableSleep,
        cancelled: () => runState.cancelled,
        random: Math.random,
        extraLists,
        log: (line) => { logs.push(String(line)); }
      });
      return { ...r, needsHuman: needsHuman || false, logs };
    } finally {
      if (globalThis.__nstSyncRuns) {
        delete globalThis.__nstSyncRuns[runId];
      }
    }
  })()`;

  const triggerPageCancel = () => {
    if (wc.isDestroyed()) return;
    void wc
      .executeJavaScript(
        `(() => { const s = globalThis.__nstSyncRuns?.[${JSON.stringify(runId)}]; if (s) { s.cancelled = true; try { s.controller.abort(); } catch {} } })()`,
        true
      )
      .catch(() => undefined);
  };

  let runResult: {
    ok: boolean;
    needsHuman?: boolean;
    error?: string;
    snapshot?: Omit<SellerSyncSnapshotPayload, 'startedAt' | 'finishedAt'> & {
      startedAt: number | string | null;
      finishedAt: number | string | null;
    };
    logs?: string[];
  };

  let abortListener: (() => void) | null = null;
  try {
    const abortPromise = new Promise<never>((_resolve, reject) => {
      if (!signal) return;
      if (signal.aborted) {
        triggerPageCancel();
        reject(new Error('Đã dừng bởi người dùng'));
        return;
      }
      abortListener = () => {
        triggerPageCancel();
        reject(new Error('Đã dừng bởi người dùng'));
      };
      signal.addEventListener('abort', abortListener, { once: true });
    });
    runResult = await Promise.race([
      wc.executeJavaScript(script, true) as Promise<typeof runResult>,
      abortPromise
    ]);
  } catch (err) {
    triggerPageCancel();
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, message: `Lỗi chạy đồng bộ SP: ${msg}` };
  } finally {
    if (signal && abortListener) {
      signal.removeEventListener('abort', abortListener);
    }
  }

  for (const line of runResult.logs ?? []) {
    onLog('info', 'sync-core', line);
  }

  if (!runResult.ok || !runResult.snapshot) {
    const errText = runResult.error || 'Không có dữ liệu snapshot';
    const needsHuman = Boolean(runResult.needsHuman) || isHumanAuthErrorMessage(errText);
    if (needsHuman) {
      tabManager.activateTab(shopTabId);
      onLog('warn', 'human-gate', `[${profile.name}] Dừng đồng bộ để người dùng xử lý xác thực/đăng nhập: ${errText}`);
      return { ok: false, needsHuman: true, tabId: shopTabId, message: errText };
    }
    onLog('error', 'sync', `[${profile.name}] Đồng bộ thất bại: ${errText}`);
    return { ok: false, message: errText };
  }

  const rawSnap = runResult.snapshot;
  const toIso = (val: number | string | null): string | null => {
    if (val === null || val === undefined) return null;
    if (typeof val === 'number' && Number.isFinite(val)) return new Date(val).toISOString();
    if (typeof val === 'string' && val.trim()) return val;
    return null;
  };
  const snap: SellerSyncSnapshotPayload = {
    ...rawSnap,
    startedAt: toIso(rawSnap.startedAt),
    finishedAt: toIso(rawSnap.finishedAt)
  };
  if (expectedShopId !== null && snap.shopId !== expectedShopId) {
    const msg = `Shop trả về (#${snap.shopId}${snap.shopName ? ` - ${snap.shopName}` : ''}) không khớp dòng đã chọn (#${expectedShopId}) — đã huỷ lưu để tránh ghi nhầm shop.`;
    onLog('error', 'sync', `[${profile.name}] ${msg}`);
    return { ok: false, tabId: shopTabId, message: msg };
  }
  onLog(
    'info',
    'sync',
    `[${profile.name}] Đọc xong shop ${snap.shopName ?? ''} (#${snap.shopId}): live=${snap.stats.live}, draft=${snap.stats.draft}, violation=${snap.stats.violation}, reviewing=${snap.stats.reviewing}`
  );

  // Cập nhật thông tin shop & ghi ảnh chụp qua Sidecar (pushToHub mặc định FALSE)
  try {
    await sidecar.updateShopInfo({
      profileId: profile.id,
      rowKey: rowKey ?? null,
      shopId: snap.shopId,
      shopName: snap.shopName
    });
  } catch (err) {
    onLog('warn', 'sidecar', `Không cập nhật được shopInfo: ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    const rec = await sidecar.syncRecordAndOptionallyPush({
      profileId: profile.id,
      rowKey: rowKey ?? null,
      pushToHub,
      snapshot: snap
    });
    const ok = !pushToHub || rec.pushed;
    const pushNote = pushToHub
      ? rec.pushed
        ? ` | Đã đẩy Hub (upserted=${rec.hubResult?.upserted ?? 0}, gone=${rec.hubResult?.gone ?? 0})`
        : ` | Lỗi đẩy Hub: ${rec.hubError ?? 'không rõ'}`
      : ' | Chỉ lưu SQLite local';
    const msg = `Đồng bộ ${snap.shopName ?? ''} (#${snap.shopId}): ${snap.stats.live} live, ${snap.stats.draft} nháp, ${snap.stats.violation} vi phạm, ${snap.stats.reviewing} chờ duyệt${pushNote}`;
    onLog(ok ? 'success' : 'warn', 'sync', msg);
    return {
      ok,
      message: msg,
      shopId: snap.shopId,
      shopName: snap.shopName,
      snapshotId: rec.snapshotId,
      draftCount: snap.stats.draft,
      liveCount: snap.stats.live,
      violationCount: snap.stats.violation,
      reviewingCount: snap.stats.reviewing
    };
  } catch (err) {
    const msg = `Đã đọc ${snap.items.length} SP nhưng lưu Sidecar lỗi: ${err instanceof Error ? err.message : String(err)}`;
    onLog('error', 'sidecar', msg);
    return { ok: false, message: msg, shopId: snap.shopId, shopName: snap.shopName };
  }
}

export interface BatchSyncOptions {
  sidecar: SidecarClient;
  sessionManager: SessionManager;
  tabManager: TabManager;
  profile: BrowserProfileDto;
  rowKeys: string[];
  pushToHub?: boolean;
  includeExtraLists?: boolean;
  delayMs?: number;
  openShopFn: (rowKey: string) => Promise<FlowActionResult>;
  onProgress: (state: FlowProgressState) => void;
  onLog: (level: 'info' | 'warn' | 'error' | 'success', source: string, message: string) => void;
  onShopsChanged: (profileId: number) => void;
  signal: AbortSignal;
}

export async function syncMultipleShopsSequential(opts: BatchSyncOptions): Promise<FlowActionResult> {
  const {
    rowKeys,
    pushToHub = false,
    includeExtraLists = true,
    delayMs = 4000,
    openShopFn,
    onProgress,
    onLog,
    onShopsChanged,
    signal
  } = opts;

  const uniqueKeys = [...new Set(rowKeys.map((k) => k.trim()).filter(Boolean))];
  if (uniqueKeys.length === 0) {
    return { ok: false, message: 'Chưa chọn shop nào để đồng bộ' };
  }

  let syncedCount = 0;
  let failedCount = 0;

  for (let i = 0; i < uniqueKeys.length; i++) {
    if (signal.aborted) {
      return {
        ok: false,
        syncedCount,
        failedCount,
        message: `Đã dừng sau ${syncedCount}/${uniqueKeys.length} shop.`
      };
    }

    const rowKey = uniqueKeys[i];
    onProgress({
      running: true,
      action: 'syncSelectedShops',
      message: `Đang mở shop ${i + 1}/${uniqueKeys.length} (${rowKey})...`,
      currentShop: rowKey,
      currentIndex: i + 1,
      total: uniqueKeys.length
    });

    const opened = await openShopFn(rowKey);
    if (!opened.ok || !opened.tabId) {
      if (opened.needsHuman) {
        onProgress({
          running: false,
          action: 'syncSelectedShops',
          needsHuman: true,
          message: opened.message,
          currentShop: rowKey,
          currentIndex: i + 1,
          total: uniqueKeys.length
        });
        return {
          ok: false,
          needsHuman: true,
          syncedCount,
          failedCount,
          tabId: opened.tabId,
          message: opened.message
        };
      }
      failedCount++;
      onLog('error', 'batch-sync', `Không mở được shop ${rowKey}: ${opened.message}`);
      continue;
    }

    const openedTabId = opened.tabId;
    const isSameTab = opened.sameTab === true;
    onProgress({
      running: true,
      action: 'syncSelectedShops',
      message: `Đang đọc SP shop ${opened.shopName ?? rowKey} (${i + 1}/${uniqueKeys.length})...`,
      currentShop: opened.shopName ?? rowKey,
      currentIndex: i + 1,
      total: uniqueKeys.length
    });

    let keepTabForHuman = false;
    try {
      const synced = await syncShopProductsReadOnly({
        sidecar: opts.sidecar,
        sessionManager: opts.sessionManager,
        tabManager: opts.tabManager,
        profile: opts.profile,
        shopTabId: openedTabId,
        rowKey,
        pushToHub,
        includeExtraLists,
        onLog,
        signal
      });

      if (synced.needsHuman) {
        keepTabForHuman = true;
        return {
          ok: false,
          needsHuman: true,
          syncedCount,
          failedCount,
          tabId: openedTabId,
          message: synced.message
        };
      }

      if (synced.ok) {
        syncedCount++;
      } else {
        failedCount++;
      }
      onShopsChanged(opts.profile.id);
    } finally {
      const tab = opts.tabManager.getTab(openedTabId);
      if (tab && !keepTabForHuman && !tab.state.attentionRequired) {
        if (isSameTab) {
          // Shop mở ngay trên tab picker -> quay về /portal/shop thay vì đóng tab picker
          const wc = opts.tabManager.getWebContents(openedTabId);
          if (wc && !signal.aborted) {
            await wc.loadURL(getSellerReturnUrl(opts.profile.loginType)).catch(() => undefined);
            await opts.tabManager.waitForTabFinishLoad(openedTabId, 20_000, signal).catch(() => undefined);
          }
        } else if (tab.state.role !== 'picker') {
          opts.tabManager.closeTab(openedTabId);
        }
      }
    }

    if (i < uniqueKeys.length - 1 && delayMs > 0) {
      onProgress({
        running: true,
        action: 'syncSelectedShops',
        message: `Nghỉ ${(delayMs / 1000).toFixed(1)}s trước khi sang shop tiếp theo...`,
        currentIndex: i + 1,
        total: uniqueKeys.length
      });
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        }, delayMs);
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }
  }

  return {
    ok: failedCount === 0,
    syncedCount,
    failedCount,
    message: `Hoàn tất đồng bộ ${syncedCount}/${uniqueKeys.length} shop${failedCount > 0 ? ` (${failedCount} lỗi)` : ''}.`
  };
}
