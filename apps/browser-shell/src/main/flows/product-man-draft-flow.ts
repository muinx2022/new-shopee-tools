import { randomUUID } from 'node:crypto';
import type { WebContents } from 'electron';
import type {
  BrowserProfileDto,
  DraftActionResultDto,
  FlowActionResult,
  FlowProgressState,
  LogLevel,
  PerShopDraftSummaryDto,
  ProductManDraftAction,
  PublishQuotaDto
} from '@new-shopee-tools/shared-contracts';
import type { SessionManager } from '../session-manager';
import type { SidecarClient } from '../sidecar-client';
import type { TabManager } from '../tab-manager';
import { classifyShopeeTabAlert, isBanhangUrl } from '../shopee-url-classifier';
import {
  ensureSyncCoreInjected,
  parseExpectedShopId,
  readShopInfoOnly,
  syncShopProductsReadOnly
} from './seller-sync-runner';

export const DRAFT_LIST_URL = 'https://banhang.shopee.vn/portal/product/list/unpublished/draft';
export const MAX_RELOAD_RESUMES = 60;
const PORTAL_SHOP_URL = 'https://banhang.shopee.vn/portal/shop';
const DRAFT_LIST_ORIGIN = 'https://banhang.shopee.vn';
const DRAFT_LIST_PATH = '/portal/product/list/unpublished/draft';

export function isDraftListUrl(url: string): boolean {
  try {
    const parsed = new URL(String(url));
    return (
      parsed.origin === DRAFT_LIST_ORIGIN &&
      parsed.pathname.replace(/\/+$/, '') === DRAFT_LIST_PATH
    );
  } catch {
    return false;
  }
}

export interface DraftRunEnd {
  ok: boolean;
  reason: string;
  stopped: boolean;
}

export interface DraftRunCounters {
  round: number;
  clicks: number;
  removed: number;
}

export type DraftPageSegmentResult =
  | { finished: true; lostRun: true }
  | {
      finished: true;
      lostRun?: false;
      end: DraftRunEnd;
      run: DraftRunCounters;
      summaryText: string;
    };

export interface DraftUiLoopIo {
  isDestroyed: () => boolean;
  getUrl: () => string;
  navigate: (url: string) => Promise<void>;
  waitForFinishLoad: (timeoutMs: number, signal?: AbortSignal) => Promise<void>;
  readPublishQuota: () => Promise<PublishQuotaDto>;
  hasPersistedRun: (action: ProductManDraftAction) => Promise<boolean>;
  runPageSegment: (params: {
    action: ProductManDraftAction;
    shopId: number | null;
    quota: PublishQuotaDto | null;
    resuming: boolean;
    signal?: AbortSignal;
  }) => Promise<DraftPageSegmentResult>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface RunDraftUiLoopOptions {
  action: ProductManDraftAction;
  shopId: number | null;
  io: DraftUiLoopIo;
  signal?: AbortSignal;
  onLog?: (level: LogLevel, source: string, message: string) => void;
  onProgress?: (text: string) => void;
  logPrefix?: string;
  maxReloadResumes?: number;
}

function defaultSleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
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

function alertMessage(alert: 'verify' | 'login'): string {
  return alert === 'verify'
    ? 'Tab shop đang ở trang xác minh (/verify) — hãy hoàn tất trực tiếp rồi thử lại.'
    : 'Tab shop yêu cầu đăng nhập — hãy đăng nhập trực tiếp rồi thử lại.';
}

function actionLabel(action: ProductManDraftAction): string {
  return action === 'publish' ? 'hiển thị' : 'xoá';
}

export async function runDraftUiWithReloadLoop(
  opts: RunDraftUiLoopOptions
): Promise<DraftActionResultDto> {
  const {
    action,
    shopId,
    io,
    signal,
    onLog,
    onProgress,
    logPrefix = '',
    maxReloadResumes = MAX_RELOAD_RESUMES
  } = opts;
  const sleepFn = io.sleep ?? defaultSleepAbortable;
  let quota: PublishQuotaDto | null = null;

  const checkStopOrAlert = (): DraftActionResultDto | null => {
    if (io.isDestroyed() || signal?.aborted) {
      return {
        ok: false,
        action,
        quota,
        message: 'Đã dừng bởi người dùng'
      };
    }
    const alert = classifyShopeeTabAlert(io.getUrl());
    if (alert) {
      return {
        ok: false,
        action,
        quota,
        needsHuman: true,
        message: alertMessage(alert)
      };
    }
    return null;
  };

  const initialGuard = checkStopOrAlert();
  if (initialGuard) return initialGuard;

  if (action === 'publish') {
    quota = await io.readPublishQuota();
    onLog?.('info', 'product-man', `${logPrefix}${quota.text}`);
    if (quota.ok && typeof quota.left === 'number' && quota.left <= 0) {
      return {
        ok: true,
        action,
        rounds: 0,
        clicks: 0,
        removed: 0,
        quota,
        summaryText: quota.text,
        message: quota.text
      };
    }
  }

  if (!isDraftListUrl(io.getUrl())) {
    onProgress?.(`Đang mở trang Bản nháp...`);
    await io.navigate(DRAFT_LIST_URL);
    await io.waitForFinishLoad(25_000, signal);
    const afterNavGuard = checkStopOrAlert();
    if (afterNavGuard) return afterNavGuard;
  }

  for (let reloadCount = 0; reloadCount <= maxReloadResumes; reloadCount++) {
    const guard = checkStopOrAlert();
    if (guard) return guard;

    if (!isDraftListUrl(io.getUrl())) {
      return {
        ok: false,
        action,
        quota,
        message: 'Tab đã rời trang Bản nháp — dừng an toàn.'
      };
    }

    try {
      const seg = await io.runPageSegment({
        action,
        shopId,
        quota,
        resuming: reloadCount > 0,
        signal
      });
      if ('lostRun' in seg && seg.lostRun) {
        return {
          ok: false,
          action,
          quota,
          message: 'Mất trạng thái lượt chạy sau khi trang tải lại.'
        };
      }
      return {
        ok: seg.end.ok && !seg.end.stopped,
        action,
        rounds: seg.run.round,
        clicks: seg.run.clicks,
        removed: seg.run.removed,
        quota,
        summaryText: seg.summaryText,
        message: seg.summaryText
      };
    } catch (err) {
      if (signal?.aborted || io.isDestroyed()) {
        return {
          ok: false,
          action,
          quota,
          message: 'Đã dừng bởi người dùng'
        };
      }

      await io.waitForFinishLoad(25_000, signal).catch(() => undefined);
      await sleepFn(500, signal);

      const postErrGuard = checkStopOrAlert();
      if (postErrGuard) return postErrGuard;

      const canResume =
        isDraftListUrl(io.getUrl()) && (await io.hasPersistedRun(action).catch(() => false));
      if (canResume) {
        if (reloadCount < maxReloadResumes) {
          onLog?.('info', 'product-man', `${logPrefix}Trang Bản nháp đã tải lại — tiếp tục chạy lượt...`);
          continue;
        }
        break;
      }

      return {
        ok: false,
        action,
        quota,
        message: `Lỗi chạy ${actionLabel(action)} bản nháp: ${err instanceof Error ? err.message : String(err)}`
      };
    }
  }

  return {
    ok: false,
    action,
    quota,
    message: `Vượt giới hạn ${maxReloadResumes} lần tải lại trang — dừng an toàn.`
  };
}

function waitForWcFinishLoad(
  wc: WebContents,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<void> {
  return new Promise((resolve) => {
    if (wc.isDestroyed() || signal?.aborted || !wc.isLoading()) {
      resolve();
      return;
    }

    let settled = false;
    const cleanup = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      wc.removeListener('did-finish-load', onDone);
      wc.removeListener('did-stop-loading', onDone);
      wc.removeListener('did-fail-load', onDone);
      wc.removeListener('destroyed', onDone);
      signal?.removeEventListener('abort', onDone);
      resolve();
    };
    const onDone = () => cleanup();
    const timer = setTimeout(cleanup, timeoutMs);

    wc.once('did-finish-load', onDone);
    wc.once('did-stop-loading', onDone);
    wc.once('did-fail-load', onDone);
    wc.once('destroyed', onDone);
    signal?.addEventListener('abort', onDone, { once: true });
  });
}

export function createWebContentsDraftIo(
  wc: WebContents,
  sessionManager: SessionManager,
  partitionKey: string,
  onLog?: (level: LogLevel, source: string, message: string) => void,
  onProgress?: (text: string) => void,
  logPrefix = ''
): DraftUiLoopIo {
  return {
    isDestroyed: () => wc.isDestroyed(),
    getUrl: () => (wc.isDestroyed() ? '' : wc.getURL()),
    navigate: async (url: string) => {
      if (wc.isDestroyed()) return;
      await wc.loadURL(url);
    },
    waitForFinishLoad: (timeoutMs: number, signal?: AbortSignal) =>
      waitForWcFinishLoad(wc, timeoutMs, signal),
    readPublishQuota: async (): Promise<PublishQuotaDto> => {
      if (wc.isDestroyed()) {
        return {
          ok: false,
          reason: 'Tab đã đóng',
          text: '(không đọc được giới hạn shop — tab đã đóng)'
        };
      }
      await ensureSyncCoreInjected(wc);
      const cds = await sessionManager.readShopeeCookie(partitionKey, 'SPC_CDS');
      const script = `(async () => {
        const core = globalThis.__shopeeSellerSyncCore;
        if (!core) return { ok: false, reason: "Chưa nạp được seller-sync-core.js", text: "(không đọc được giới hạn shop — chưa nạp được core)" };
        let cds = ${JSON.stringify(cds)};
        if (!cds) {
          const m = (document.cookie || "").match(/(?:^|;\\s*)SPC_CDS=([^;]*)/);
          if (m) { try { cds = decodeURIComponent(m[1]); } catch { cds = m[1]; } }
        }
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
        const q = await core.readPublishQuota(fetchJson, cds);
        return { ...q, text: core.publishQuotaText(q) };
      })()`;
      return (await wc.executeJavaScript(script, true)) as PublishQuotaDto;
    },
    hasPersistedRun: async (action: ProductManDraftAction): Promise<boolean> => {
      if (wc.isDestroyed()) return false;
      await ensureSyncCoreInjected(wc);
      const script = `(() => {
        const core = globalThis.__shopeeSellerSyncCore;
        if (!core) return false;
        const action = ${JSON.stringify(action)};
        const key = action === "publish" ? core.PUBLISH_RUN_KEY : core.DELETE_RUN_KEY;
        let raw = null;
        try { raw = globalThis.sessionStorage.getItem(key); } catch { raw = null; }
        if (!raw) return false;
        const parsed = action === "publish"
          ? core.parsePublishRun(raw, Date.now())
          : core.parseDeleteRun(raw, Date.now());
        return Boolean(parsed);
      })()`;
      return Boolean(await wc.executeJavaScript(script, true));
    },
    runPageSegment: async ({ action, shopId, quota, resuming, signal }) => {
      if (wc.isDestroyed()) {
        throw new Error('Tab đã đóng');
      }
      await ensureSyncCoreInjected(wc);
      const runId = randomUUID();

      const drainLogs = async () => {
        if (wc.isDestroyed()) return;
        try {
          const drained = (await wc.executeJavaScript(
            `(() => {
              const st = globalThis.__nstDraftRuns?.[${JSON.stringify(runId)}];
              if (!st) return null;
              const logs = st.logs.splice(0, st.logs.length);
              const progress = st.progress;
              st.progress = null;
              return { logs, progress };
            })()`,
            true
          )) as { logs: string[]; progress: string | null } | null;
          if (!drained) return;
          for (const line of drained.logs) {
            onLog?.('info', 'product-man', `${logPrefix}${line}`);
          }
          if (drained.progress) {
            onProgress?.(drained.progress);
          }
        } catch {
          // Ignore transient errors while the page is reloading/navigating
        }
      };

      const drainTimer = setInterval(() => {
        void drainLogs();
      }, 1200);

      const triggerStop = () => {
        if (wc.isDestroyed()) return;
        void wc
          .executeJavaScript(
            `(() => {
              const st = globalThis.__nstDraftRuns?.[${JSON.stringify(runId)}];
              if (!st) return;
              st.stopping = true;
              const waiters = st.stopResolvers.splice(0, st.stopResolvers.length);
              for (const resolve of waiters) {
                try { resolve(); } catch {}
              }
            })()`,
            true
          )
          .catch(() => undefined);
      };

      const onAbort = () => triggerStop();
      if (signal) {
        if (signal.aborted) {
          triggerStop();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      const script = `(async () => {
        const core = globalThis.__shopeeSellerSyncCore;
        if (!core) throw new Error("Chưa nạp được seller-sync-core.js");
        const runId = ${JSON.stringify(runId)};
        const action = ${JSON.stringify(action)};
        const shopId = ${JSON.stringify(shopId)};
        const quota = ${JSON.stringify(quota)};
        const resuming = ${JSON.stringify(resuming)};
        const runKey = action === "publish" ? core.PUBLISH_RUN_KEY : core.DELETE_RUN_KEY;

        globalThis.__nstDraftRuns = globalThis.__nstDraftRuns || {};
        const runState = {
          logs: [],
          progress: null,
          stopping: false,
          stopResolvers: []
        };
        globalThis.__nstDraftRuns[runId] = runState;

        const abortableSleep = (ms) => new Promise((resolve) => {
          if (runState.stopping || !(ms > 0)) {
            resolve();
            return;
          }
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            const idx = runState.stopResolvers.indexOf(finish);
            if (idx >= 0) runState.stopResolvers.splice(idx, 1);
            resolve();
          };
          const timer = setTimeout(finish, ms);
          runState.stopResolvers.push(finish);
        });

        const saveRun = (r) => {
          try {
            globalThis.sessionStorage.setItem(runKey, JSON.stringify(r));
          } catch {}
        };

        try {
          let run = null;
          if (!resuming) {
            if (action === "publish") {
              run = core.newPublishRun(Date.now(), shopId);
              if (
                quota &&
                quota.ok &&
                typeof quota.limit === "number" &&
                typeof quota.used === "number" &&
                typeof quota.left === "number"
              ) {
                run.quota = { limit: quota.limit, used: quota.used, left: quota.left, at: Date.now() };
                run.quotaBase = 0;
              }
            } else {
              run = core.newDeleteRun(Date.now(), shopId);
            }
            saveRun(run);
          } else {
            let raw = null;
            try { raw = globalThis.sessionStorage.getItem(runKey); } catch { raw = null; }
            run = action === "publish"
              ? core.parsePublishRun(raw, Date.now())
              : core.parseDeleteRun(raw, Date.now());
            if (!run) {
              return { finished: true, lostRun: true };
            }
          }

          const ui = core.makeDraftListUi({ document: globalThis.document });
          const deps = {
            ui,
            sleep: abortableSleep,
            now: () => Date.now(),
            random: Math.random,
            aborted: () => runState.stopping,
            save: saveRun,
            log: (line) => { runState.logs.push(String(line)); },
            progress: (text) => { runState.progress = String(text); }
          };

          const end = action === "publish"
            ? await core.runPublishUi(deps, run)
            : await core.runDeleteUi(deps, run);

          try {
            globalThis.sessionStorage.removeItem(runKey);
          } catch {}

          const after = ui.draftCount();
          const summaryText = action === "publish"
            ? core.buildPublishUiSummary(run, end, after)
            : core.buildDeleteUiSummary(run, end, after);

          return {
            finished: true,
            end: { ok: Boolean(end.ok), reason: String(end.reason ?? ""), stopped: Boolean(end.stopped) },
            run: { round: Number(run.round ?? 0), clicks: Number(run.clicks ?? 0), removed: Number(run.removed ?? 0) },
            summaryText
          };
        } finally {
          if (globalThis.__nstDraftRuns) {
            delete globalThis.__nstDraftRuns[runId];
          }
        }
      })()`;

      try {
        return (await wc.executeJavaScript(script, true)) as DraftPageSegmentResult;
      } finally {
        clearInterval(drainTimer);
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
        await drainLogs();
      }
    }
  };
}

export interface RunProductManDraftActionForShopOptions {
  action: ProductManDraftAction;
  sidecar: SidecarClient;
  sessionManager: SessionManager;
  tabManager: TabManager;
  profile: BrowserProfileDto;
  shopTabId: string;
  rowKey?: string;
  pushToHub?: boolean;
  syncAfter?: boolean;
  onLog: (level: LogLevel, source: string, message: string) => void;
  onProgress?: (text: string) => void;
  signal?: AbortSignal;
}

export async function runProductManDraftActionForShop(
  opts: RunProductManDraftActionForShopOptions
): Promise<DraftActionResultDto> {
  const {
    action,
    sidecar,
    sessionManager,
    tabManager,
    profile,
    shopTabId,
    rowKey,
    pushToHub = false,
    syncAfter = true,
    onLog,
    onProgress,
    signal
  } = opts;

  if (signal?.aborted) {
    return { ok: false, action, message: 'Đã dừng bởi người dùng' };
  }

  const wc = tabManager.getWebContents(shopTabId);
  if (!wc) {
    return { ok: false, action, message: 'Tab shop không tồn tại hoặc đã đóng' };
  }

  const url = wc.getURL();
  const alert = classifyShopeeTabAlert(url);
  if (alert) {
    tabManager.activateTab(shopTabId);
    return {
      ok: false,
      action,
      needsHuman: true,
      tabId: shopTabId,
      message: alertMessage(alert)
    };
  }

  if (!isBanhangUrl(url)) {
    return {
      ok: false,
      action,
      tabId: shopTabId,
      message: `Tab hiện không ở banhang.shopee.vn: ${url}`
    };
  }

  const logPrefix = `[${profile.name}${rowKey ? ` · ${rowKey}` : ''}] `;
  const expectedShopId = parseExpectedShopId(rowKey);
  const info = await readShopInfoOnly(wc, sessionManager, profile.partitionKey, {
    expectedShopId,
    signal,
    onLog,
    logPrefix
  });
  if (!info.ok || !info.shopId) {
    const errText = info.error || 'Không đọc được thông tin shop trước khi thao tác bản nháp.';
    const needsHuman = isHumanAuthErrorMessage(errText);
    if (needsHuman) {
      tabManager.activateTab(shopTabId);
    }
    onLog(needsHuman ? 'warn' : 'error', 'product-man', `${logPrefix}${errText}`);
    return {
      ok: false,
      action,
      needsHuman: needsHuman || undefined,
      tabId: shopTabId,
      message: errText
    };
  }

  const shopLabel = info.shopName ? `${info.shopName} (#${info.shopId})` : `#${info.shopId}`;
  onLog(
    'info',
    'product-man',
    `${logPrefix}Bắt đầu ${actionLabel(action)} bản nháp cho ${shopLabel}...`
  );

  const io = createWebContentsDraftIo(
    wc,
    sessionManager,
    profile.partitionKey,
    onLog,
    onProgress,
    logPrefix
  );

  const res = await runDraftUiWithReloadLoop({
    action,
    shopId: info.shopId,
    io,
    signal,
    onLog,
    onProgress,
    logPrefix
  });

  if (res.needsHuman) {
    tabManager.activateTab(shopTabId);
  }

  let finalSummary = res.summaryText ?? res.message;
  let finalOk = res.ok;
  let needsHuman = res.needsHuman;

  if (syncAfter && (res.clicks ?? 0) > 0 && !res.needsHuman && !signal?.aborted) {
    onLog(
      'info',
      'product-man',
      `${logPrefix}Đang đồng bộ lại SP sau khi ${actionLabel(action)} bản nháp...`
    );
    const synced = await syncShopProductsReadOnly({
      sidecar,
      sessionManager,
      tabManager,
      profile,
      shopTabId,
      rowKey,
      pushToHub,
      includeExtraLists: true,
      onLog,
      signal
    });
    finalSummary = `${finalSummary}\nĐồng bộ lại: ${synced.message}`;
    if (synced.needsHuman) {
      needsHuman = true;
      finalOk = false;
    }
  }

  return {
    ...res,
    ok: finalOk,
    needsHuman,
    tabId: shopTabId,
    shopId: info.shopId,
    shopName: info.shopName ?? null,
    summaryText: finalSummary,
    message: finalSummary
  };
}

export interface RunProductManDraftActionBatchOptions {
  action: ProductManDraftAction;
  sidecar: SidecarClient;
  sessionManager: SessionManager;
  tabManager: TabManager;
  profile: BrowserProfileDto;
  rowKeys: string[];
  pushToHub?: boolean;
  syncAfter?: boolean;
  delayMs?: number;
  openShopFn: (rowKey: string) => Promise<FlowActionResult>;
  onProgress: (state: FlowProgressState) => void;
  onLog: (level: LogLevel, source: string, message: string) => void;
  onShopsChanged: (profileId: number) => void;
  signal: AbortSignal;
}

export async function runProductManDraftActionBatch(
  opts: RunProductManDraftActionBatchOptions
): Promise<DraftActionResultDto> {
  const {
    action,
    rowKeys,
    pushToHub = false,
    syncAfter = true,
    delayMs = 3000,
    openShopFn,
    onProgress,
    onLog,
    onShopsChanged,
    signal
  } = opts;
  const flowName = action === 'publish' ? 'productMan:publishDrafts' : 'productMan:deleteDrafts';
  const verbCap = action === 'publish' ? 'Hiển thị' : 'Xoá';

  const uniqueKeys = [...new Set(rowKeys.map((k) => k.trim()).filter(Boolean))];
  if (uniqueKeys.length === 0) {
    return {
      ok: false,
      action,
      completedShops: 0,
      failedShops: 0,
      perShopSummaries: [],
      message: `Chưa chọn shop nào để ${actionLabel(action)} bản nháp.`
    };
  }

  const perShopSummaries: PerShopDraftSummaryDto[] = [];
  let totalRounds = 0;
  let totalClicks = 0;
  let totalRemoved = 0;
  let completedShops = 0;
  let failedShops = 0;

  const buildCombinedSummary = (headline: string): string => {
    const lines = [headline];
    for (const s of perShopSummaries) {
      const label = s.shopName ? `${s.shopName}${s.shopId ? ` (#${s.shopId})` : ''}` : s.rowKey;
      const firstLine = s.summaryText.split('\n')[0] || s.summaryText;
      lines.push(`${s.ok ? '✓' : '✗'} ${label}: ${firstLine}`);
    }
    return lines.join('\n');
  };

  for (let i = 0; i < uniqueKeys.length; i++) {
    if (signal.aborted) {
      const summaryText = buildCombinedSummary(
        `Đã dừng ${actionLabel(action)} bản nháp sau ${completedShops}/${uniqueKeys.length} shop.`
      );
      return {
        ok: false,
        action,
        rounds: totalRounds,
        clicks: totalClicks,
        removed: totalRemoved,
        completedShops,
        failedShops,
        perShopSummaries,
        summaryText,
        message: summaryText
      };
    }

    const rowKey = uniqueKeys[i];
    onProgress({
      running: true,
      action: flowName,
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
          action: flowName,
          needsHuman: true,
          message: opened.message,
          currentShop: rowKey,
          currentIndex: i + 1,
          total: uniqueKeys.length
        });
        perShopSummaries.push({
          rowKey,
          shopId: opened.shopId ?? null,
          shopName: opened.shopName ?? null,
          ok: false,
          summaryText: opened.message
        });
        const summaryText = buildCombinedSummary(opened.message);
        return {
          ok: false,
          action,
          needsHuman: true,
          tabId: opened.tabId,
          rounds: totalRounds,
          clicks: totalClicks,
          removed: totalRemoved,
          completedShops,
          failedShops,
          perShopSummaries,
          summaryText,
          message: summaryText
        };
      }

      failedShops++;
      perShopSummaries.push({
        rowKey,
        shopId: opened.shopId ?? null,
        shopName: opened.shopName ?? null,
        ok: false,
        summaryText: `Không mở được shop: ${opened.message}`
      });
      onLog('error', 'product-man', `Không mở được shop ${rowKey}: ${opened.message}`);
      continue;
    }

    const openedTabId = opened.tabId;
    const isSameTab = opened.sameTab === true;
    const shopLabel = opened.shopName ?? rowKey;

    onProgress({
      running: true,
      action: flowName,
      message: `${verbCap} bản nháp shop ${shopLabel} (${i + 1}/${uniqueKeys.length})...`,
      currentShop: shopLabel,
      currentIndex: i + 1,
      total: uniqueKeys.length
    });

    let keepTabForHuman = false;
    try {
      const shopRes = await runProductManDraftActionForShop({
        action,
        sidecar: opts.sidecar,
        sessionManager: opts.sessionManager,
        tabManager: opts.tabManager,
        profile: opts.profile,
        shopTabId: openedTabId,
        rowKey,
        pushToHub,
        syncAfter,
        onLog,
        onProgress: (text) =>
          onProgress({
            running: true,
            action: flowName,
            message: `[${shopLabel}] ${text}`,
            currentShop: shopLabel,
            currentIndex: i + 1,
            total: uniqueKeys.length
          }),
        signal
      });

      totalRounds += shopRes.rounds ?? 0;
      totalClicks += shopRes.clicks ?? 0;
      totalRemoved += shopRes.removed ?? 0;
      perShopSummaries.push({
        rowKey,
        shopId: shopRes.shopId ?? opened.shopId ?? null,
        shopName: shopRes.shopName ?? opened.shopName ?? null,
        ok: shopRes.ok,
        clicks: shopRes.clicks,
        removed: shopRes.removed,
        summaryText: shopRes.summaryText ?? shopRes.message
      });

      if (shopRes.needsHuman) {
        keepTabForHuman = true;
        failedShops++;
        const summaryText = buildCombinedSummary(shopRes.message);
        return {
          ok: false,
          action,
          needsHuman: true,
          tabId: openedTabId,
          rounds: totalRounds,
          clicks: totalClicks,
          removed: totalRemoved,
          completedShops,
          failedShops,
          perShopSummaries,
          summaryText,
          message: summaryText
        };
      }

      if (shopRes.ok) {
        completedShops++;
      } else {
        failedShops++;
      }

      if (signal.aborted) {
        const summaryText = buildCombinedSummary(
          `Đã dừng ${actionLabel(action)} bản nháp sau ${completedShops}/${uniqueKeys.length} shop.`
        );
        return {
          ok: false,
          action,
          rounds: totalRounds,
          clicks: totalClicks,
          removed: totalRemoved,
          completedShops,
          failedShops,
          perShopSummaries,
          summaryText,
          message: summaryText
        };
      }
    } finally {
      const tab = opts.tabManager.getTab(openedTabId);
      if (tab && !keepTabForHuman && !tab.state.attentionRequired) {
        if (isSameTab) {
          const wc = opts.tabManager.getWebContents(openedTabId);
          if (wc && !wc.isDestroyed() && !signal.aborted) {
            await wc.loadURL(PORTAL_SHOP_URL).catch(() => undefined);
            await opts.tabManager.waitForTabFinishLoad(openedTabId, 20_000, signal).catch(() => undefined);
          }
        } else if (tab.state.role !== 'picker') {
          opts.tabManager.closeTab(openedTabId);
        }
      }
      onShopsChanged(opts.profile.id);
    }

    if (i < uniqueKeys.length - 1 && delayMs > 0) {
      onProgress({
        running: true,
        action: flowName,
        message: `Nghỉ ${(delayMs / 1000).toFixed(1)}s trước khi sang shop tiếp theo...`,
        currentIndex: i + 1,
        total: uniqueKeys.length
      });
      await defaultSleepAbortable(delayMs, signal);
    }
  }

  const headline = `Hoàn tất ${actionLabel(action)} bản nháp: ${completedShops}/${uniqueKeys.length} shop xong${
    failedShops > 0 ? ` (${failedShops} lỗi)` : ''
  } · ${totalClicks} lần bấm · ${totalRemoved} SP rời bản nháp.`;
  const summaryText = buildCombinedSummary(headline);
  return {
    ok: failedShops === 0,
    action,
    rounds: totalRounds,
    clicks: totalClicks,
    removed: totalRemoved,
    completedShops,
    failedShops,
    perShopSummaries,
    summaryText,
    message: summaryText
  };
}
