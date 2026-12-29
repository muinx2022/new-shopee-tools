import type { WebContents } from 'electron';
import type {
  BrowserProfileDto,
  HarvestAccountsBundleDto,
  HarvestBuyerAccountDto,
  HarvestDownloadVideoInput,
  HarvestDownloadVideoResultDto,
  HarvestFlushOutboxResultDto,
  HarvestMarkAccountStateInput,
  HarvestPlanRunInput,
  HarvestPlanRunResultDto,
  HarvestRecordFailureInput,
  HarvestRecordFailureResultDto,
  HarvestResolveAccountProxyInput,
  HarvestResolveAccountProxyResultDto,
  HarvestRunInput,
  HarvestRunStatusDto,
  HarvestSaveFetchedMediaInput,
  HarvestSaveFetchedMediaResultDto,
  HarvestSaveItemInput,
  HarvestSaveItemResultDto,
  HarvestSettingsDto,
  HarvestSheetProgressDto,
  HarvestTodoRowDto,
  LogLevel
} from '@new-shopee-tools/shared-contracts';
import { sleepAbortable } from '../tab-wait-helpers';
import { acquireTrustedDebuggerLease } from '../trusted-input';
import {
  toHarvestBuyerRuntimeProfile,
  type EnsureBuyerLoggedInResult
} from './harvest-buyer-auth';
import {
  CDN_BASE,
  checkPdpBody,
  extractProductIds,
  isShopeeLoginUrl,
  isShopeeProductUrl,
  isValidImageId,
  isVerifyOrTrafficUrl,
  redactPrivate
} from './harvest-pdp-core';

const DEFAULT_PDP_URL_RE = /\/api\/v4\/pdp\/get_pc(?:\?|$)/i;
const DEFAULT_PDP_WAIT_MS = 30_000;
const DEFAULT_PDP_POLL_MS = 500;
const DEFAULT_ERROR_RECHECK_MS = 3_000;
const MAX_PENDING_REQUESTS = 128;

export function createIdleHarvestRunStatus(): HarvestRunStatusDto {
  return {
    running: false,
    runId: null,
    currentProfileId: null,
    currentProfileName: null,
    currentAccountId: null,
    currentAccountName: null,
    currentProxyMasked: null,
    activeAccountCount: 0,
    parallelCount: 1,
    quarantinedAccountIds: [],
    failedAccountIds: [],
    currentSheet: null,
    currentRow: null,
    currentUrl: null,
    processed: 0,
    saved: 0,
    rejected: 0,
    failed: 0,
    totalTodo: 0,
    loginRequiredProfileIds: [],
    blockedByVerify: false,
    phaseText: 'Sẵn sàng',
    summaryText: '',
    ok: true,
    message: 'Sẵn sàng',
    hubWarning: null,
    sheetProgress: []
  };
}

export interface CdpPdpCaptureEvent {
  url: string;
  status: number;
  body: string;
  receivedAtMs: number;
}

export interface CdpPdpCaptureHandle {
  getCaptures: () => CdpPdpCaptureEvent[];
  clear: () => void;
  dispose: () => void;
}

export type HarvestTabImageFetchResult =
  | { ok: true; base64: string; contentType: string; size: number }
  | { ok: false; kind: 'gone' | 'tooLarge' | 'temp'; reason: string };

export interface HarvestSidecarApi {
  harvestGetSettings: () => Promise<HarvestSettingsDto>;
  harvestPlanRun: (input: HarvestPlanRunInput) => Promise<HarvestPlanRunResultDto>;
  harvestSaveItem: (input: HarvestSaveItemInput) => Promise<HarvestSaveItemResultDto>;
  harvestRecordFailure: (input: HarvestRecordFailureInput) => Promise<HarvestRecordFailureResultDto>;
  harvestSaveFetchedMedia: (
    input: HarvestSaveFetchedMediaInput
  ) => Promise<HarvestSaveFetchedMediaResultDto>;
  harvestDownloadVideo: (
    input: HarvestDownloadVideoInput
  ) => Promise<HarvestDownloadVideoResultDto>;
  harvestFlushOutbox: (timeoutMs?: number) => Promise<HarvestFlushOutboxResultDto>;
  harvestGetAccountsBundle: () => Promise<HarvestAccountsBundleDto>;
  harvestMarkAccountState: (input: HarvestMarkAccountStateInput) => Promise<HarvestBuyerAccountDto>;
  harvestResolveAccountProxy: (
    input: HarvestResolveAccountProxyInput
  ) => Promise<HarvestResolveAccountProxyResultDto>;
}

export interface HarvestScrapeFlowDeps {
  sidecar: HarvestSidecarApi;
  openTabForProfile: (
    profile: BrowserProfileDto,
    initialUrl: string,
    opts?: { activate?: boolean }
  ) => Promise<{ tabId: string }>;
  applyProxyForProfile?: (profile: BrowserProfileDto) => Promise<void>;
  closeTab?: (tabId: string) => void;
  forceDetachTab?: (tabId: string) => void;
  navigateTab: (tabId: string, url: string) => Promise<void>;
  reloadTab: (tabId: string) => Promise<void>;
  getTabUrl: (tabId: string) => Promise<string>;
  attachCapture: (tabId: string) => Promise<CdpPdpCaptureHandle>;
  fetchImageInTab: (tabId: string, url: string) => Promise<HarvestTabImageFetchResult>;
  markTabAttention: (tabId: string, attention: 'login' | 'verify') => void;
  ensureBuyerLoggedIn: (opts: {
    account: HarvestBuyerAccountDto;
    profile: BrowserProfileDto;
    tabId: string;
    signal?: AbortSignal;
  }) => Promise<EnsureBuyerLoggedInResult>;
  onStatusChange?: (status: HarvestRunStatusDto) => void;
  registerEvictAccount?: (evictFn: ((accountId: number, reason: string) => boolean) | null) => void;
  onLog?: (level: LogLevel, source: string, message: string) => void;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  now?: () => number;
  pdpWaitMs?: number;
  pdpPollMs?: number;
  errorRecheckMs?: number;
}

/**
 * Attaches passive CDP Network capture on `wc.debugger` for `/api/v4/pdp/get_pc`
 * (or custom matcher). Captures raw UTF-8 response bytes via `Network.getResponseBody`
 * with zero page-world JS tampering.
 */
export async function attachCdpPdpCapture(
  wc: WebContents,
  targetUrlMatcher: (url: string) => boolean = (url) => DEFAULT_PDP_URL_RE.test(url)
): Promise<CdpPdpCaptureHandle> {
  const releaseLease = await acquireTrustedDebuggerLease(wc);

  const matchedRequests = new Map<string, { url: string; status: number; generation: number }>();
  const captures: CdpPdpCaptureEvent[] = [];
  let generation = 0;
  let disposed = false;
  let detached = false;

  const onDetach = (): void => {
    detached = true;
    matchedRequests.clear();
  };

  const onMessage = (
    _event: Electron.Event,
    method: string,
    params: Record<string, unknown>
  ): void => {
    if (disposed || detached || wc.isDestroyed()) return;

    if (method === 'Network.responseReceived') {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      const response =
        params.response && typeof params.response === 'object'
          ? (params.response as Record<string, unknown>)
          : null;
      const url = typeof response?.url === 'string' ? response.url : '';
      const status = typeof response?.status === 'number' ? response.status : 0;
      if (!requestId || !url || !targetUrlMatcher(url)) return;

      if (matchedRequests.size >= MAX_PENDING_REQUESTS) {
        const oldestKey = matchedRequests.keys().next().value;
        if (oldestKey !== undefined) matchedRequests.delete(oldestKey);
      }
      matchedRequests.set(requestId, { url, status, generation });
      return;
    }

    if (method === 'Network.loadingFailed') {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      if (requestId) matchedRequests.delete(requestId);
      return;
    }

    if (method === 'Network.loadingFinished') {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      const req = requestId ? matchedRequests.get(requestId) : undefined;
      if (!req) return;
      matchedRequests.delete(requestId);

      const capturedGen = req.generation;
      void wc.debugger
        .sendCommand('Network.getResponseBody', { requestId })
        .then((res: unknown) => {
          if (disposed || capturedGen !== generation) return;
          if (!res || typeof res !== 'object') return;
          const payload = res as { body?: unknown; base64Encoded?: unknown };
          if (typeof payload.body !== 'string') return;
          const rawBody =
            payload.base64Encoded === true
              ? Buffer.from(payload.body, 'base64').toString('utf8')
              : payload.body;
          captures.push({
            url: req.url,
            status: req.status,
            body: rawBody,
            receivedAtMs: Date.now()
          });
        })
        .catch(() => {
          // Response body may be evicted if tab navigated/closed; ignore safely
        });
    }
  };

  wc.debugger.on('message', onMessage);
  wc.debugger.on('detach', onDetach);
  try {
    await wc.debugger.sendCommand('Network.enable', {});
  } catch (err) {
    try {
      if (!wc.isDestroyed()) {
        wc.debugger.removeListener('message', onMessage);
        wc.debugger.removeListener('detach', onDetach);
      }
    } catch {
      // ignore
    }
    releaseLease();
    throw err;
  }

  return {
    getCaptures: () => [...captures],
    clear: () => {
      generation++;
      matchedRequests.clear();
      captures.length = 0;
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      generation++;
      matchedRequests.clear();
      captures.length = 0;
      try {
        if (!wc.isDestroyed()) {
          wc.debugger.removeListener('message', onMessage);
          wc.debugger.removeListener('detach', onDetach);
        }
      } catch {
        // ignore listener cleanup errors
      }
      if (!detached && !wc.isDestroyed() && wc.debugger.isAttached()) {
        void wc.debugger
          .sendCommand('Network.disable', {})
          .catch(() => undefined)
          .finally(() => releaseLease());
      } else {
        releaseLease();
      }
    }
  };
}

function parseIntOrNull(value: string | number | null | undefined): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const num = Number(value.trim());
    return Number.isSafeInteger(num) && num > 0 ? num : null;
  }
  return null;
}

function buildSheetProgress(plan: HarvestPlanRunResultDto): HarvestSheetProgressDto[] {
  const runTotalBySheet = new Map<string, number>();
  for (const row of plan.todoRows) {
    runTotalBySheet.set(row.sheetKey, (runTotalBySheet.get(row.sheetKey) ?? 0) + 1);
  }
  return plan.sheets.map((s) => ({
    sheetKey: s.sheetKey,
    sheet: s.sheet,
    total: s.totalDataRows,
    done: s.doneRows,
    todo: s.todoRows,
    skipped: s.skippedRows,
    runDone: 0,
    runTotal: runTotalBySheet.get(s.sheetKey) ?? 0,
    runFailed: 0
  }));
}

function formatSummary(status: HarvestRunStatusDto): string {
  const parts = [
    `Đã lưu ${status.saved}/${status.totalTodo}`,
    `Từ chối ${status.rejected}`,
    `Lỗi ${status.failed}`
  ];
  const quarantined = status.quarantinedAccountIds?.length ?? 0;
  if (quarantined > 0) {
    parts.push(`Cách ly / Captcha ${quarantined} acc`);
  }
  const failedAcc = status.failedAccountIds?.length ?? 0;
  if (failedAcc > 0) {
    parts.push(`Lỗi acc ${failedAcc}`);
  }
  if (status.blockedByVerify) {
    parts.push('Tạm dừng do /verify');
  }
  return parts.join(' • ');
}

function computeRestMs(settings: HarvestSettingsDto, random: () => number): number {
  const rawMin = Number.isFinite(settings.restMinSeconds) ? Math.max(0, settings.restMinSeconds) : 0;
  const rawMax = Number.isFinite(settings.restMaxSeconds)
    ? Math.max(rawMin, settings.restMaxSeconds)
    : rawMin;
  const r = Math.min(1, Math.max(0, random()));
  return Math.round((rawMin + r * (rawMax - rawMin)) * 1000);
}

type PdpWaitOutcome =
  | { kind: 'ok'; event: CdpPdpCaptureEvent; itemId: string; shopId: string | null; url: string }
  | { kind: 'login'; url: string }
  | { kind: 'verify'; url: string; reason: string }
  | { kind: 'error'; url: string; reason: string }
  | { kind: 'timeout'; url: string; reason: string }
  | { kind: 'aborted' };

async function waitForPdpResponse(opts: {
  tabId: string;
  row: HarvestTodoRowDto;
  expectedItemId: string | null;
  capture: CdpPdpCaptureHandle;
  deps: HarvestScrapeFlowDeps;
  pdpWaitMs: number;
  pdpPollMs: number;
  errorRecheckMs: number;
  sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  nowFn: () => number;
}): Promise<PdpWaitOutcome> {
  const {
    tabId,
    row,
    expectedItemId,
    capture,
    deps,
    pdpWaitMs,
    pdpPollMs,
    errorRecheckMs,
    sleepFn,
    nowFn
  } = opts;

  const deadline = nowFn() + pdpWaitMs;
  let lastUrl = row.link;
  const errorState: { value: { reason: string; firstSeenAtMs: number } | null } = { value: null };
  let lastNonOkReason = 'pdp-timeout';

  const scanOnce = async (): Promise<PdpWaitOutcome | null> => {
    if (deps.signal?.aborted) return { kind: 'aborted' };

    try {
      const current = await deps.getTabUrl(tabId);
      if (current) lastUrl = current;
    } catch {
      // keep previous lastUrl
    }

    if (isVerifyOrTrafficUrl(lastUrl)) {
      return { kind: 'verify', url: lastUrl, reason: `Trang xác minh (${lastUrl})` };
    }
    if (isShopeeLoginUrl(lastUrl)) {
      return { kind: 'login', url: lastUrl };
    }

    const effectiveExpected = expectedItemId ?? extractProductIds(lastUrl)?.itemId ?? null;
    const events = capture.getCaptures();
    for (let i = events.length - 1; i >= 0; i--) {
      const evt = events[i];
      const check = checkPdpBody(evt.body, effectiveExpected);
      if (check.ok) {
        return {
          kind: 'ok',
          event: evt,
          itemId: check.itemId,
          shopId: check.shopId,
          url: lastUrl
        };
      }
      if (check.isBotBlock) {
        return { kind: 'verify', url: lastUrl, reason: check.reason };
      }
      lastNonOkReason = check.reason;
      if (check.reason.startsWith('error=')) {
        if (!errorState.value) {
          errorState.value = { reason: check.reason, firstSeenAtMs: nowFn() };
        }
      }
    }

    if (errorState.value && nowFn() - errorState.value.firstSeenAtMs >= errorRecheckMs) {
      return { kind: 'error', url: lastUrl, reason: errorState.value.reason };
    }

    return null;
  };

  for (;;) {
    const res = await scanOnce();
    if (res) return res;
    if (nowFn() >= deadline) break;
    const waitMs = Math.max(0, Math.min(pdpPollMs, deadline - nowFn()));
    if (waitMs > 0) {
      await sleepFn(waitMs, deps.signal);
    } else {
      break;
    }
  }

  const finalScan = await scanOnce();
  if (finalScan) return finalScan;
  if (errorState.value) {
    return { kind: 'error', url: lastUrl, reason: errorState.value.reason };
  }
  return { kind: 'timeout', url: lastUrl, reason: lastNonOkReason };
}

function defaultAbortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return sleepAbortable(ms, signal).catch(() => undefined);
}

interface AccountTabEntry {
  tabId: string;
  capture: CdpPdpCaptureHandle;
  profile: BrowserProfileDto;
  proxyUrl: string | null;
  maskedProxy: string;
  loginChecked: boolean;
}

export async function runHarvestScrapeFlow(
  input: HarvestRunInput,
  deps: HarvestScrapeFlowDeps
): Promise<HarvestRunStatusDto> {
  const log = (level: LogLevel, message: string) => deps.onLog?.(level, 'harvest', message);
  const sleepFn = deps.sleep ?? defaultAbortableSleep;
  const randomFn = deps.random ?? Math.random;
  const nowFn = deps.now ?? Date.now;
  const pdpWaitMs = deps.pdpWaitMs ?? DEFAULT_PDP_WAIT_MS;
  const pdpPollMs = deps.pdpPollMs ?? DEFAULT_PDP_POLL_MS;
  const errorRecheckMs = deps.errorRecheckMs ?? DEFAULT_ERROR_RECHECK_MS;

  const status: HarvestRunStatusDto = createIdleHarvestRunStatus();
  const snapshotStatus = (): HarvestRunStatusDto => ({
    ...status,
    loginRequiredProfileIds: [...status.loginRequiredProfileIds],
    quarantinedAccountIds: [...(status.quarantinedAccountIds ?? [])],
    failedAccountIds: [...(status.failedAccountIds ?? [])],
    sheetProgress: status.sheetProgress.map((s) => ({ ...s }))
  });
  const emitStatus = (patch?: Partial<HarvestRunStatusDto>): HarvestRunStatusDto => {
    if (patch) Object.assign(status, patch);
    status.summaryText = formatSummary(status);
    const snap = snapshotStatus();
    deps.onStatusChange?.(snap);
    return snap;
  };

  const bundle = await deps.sidecar.harvestGetAccountsBundle();
  const selectedIdSet =
    input.accountIds && input.accountIds.length > 0 ? new Set(input.accountIds) : null;
  const candidateAccounts = bundle.accounts
    .filter((a) => !a.disabled && (!selectedIdSet || selectedIdSet.has(a.id)))
    .sort((a, b) => a.lastUsedTick - b.lastUsedTick || a.id - b.id);

  if (candidateAccounts.length === 0) {
    const msg = selectedIdSet
      ? 'Không có tài khoản Shopee Buyer khả dụng nào trong danh sách đã chọn.'
      : 'Chưa có tài khoản Shopee Buyer khả dụng nào. Hãy thêm ở mục Tài khoản & KiotProxy.';
    log('warn', msg);
    return emitStatus({
      running: false,
      ok: false,
      phaseText: msg,
      message: msg
    });
  }

  const settings = await deps.sidecar.harvestGetSettings();
  const plan = await deps.sidecar.harvestPlanRun({
    workbookPath: input.workbookPath ?? settings.workbookPath,
    maxAgeDays: input.maxAgeDays ?? settings.maxAgeDays,
    sheetKeys: input.sheetKeys
  });

  const sheetProgress = buildSheetProgress(plan);
  const sheetProgressByKey = new Map(sheetProgress.map((s) => [s.sheetKey, s]));

  status.runId = plan.runId;
  status.totalTodo = plan.todoRows.length;
  status.hubWarning = plan.hubWarning ?? null;
  status.sheetProgress = sheetProgress;
  status.activeAccountCount = candidateAccounts.length;

  if (plan.hubWarning) {
    log('warn', `Cảnh báo Hub: ${plan.hubWarning}`);
  }

  if (plan.todoRows.length === 0) {
    const msg = 'Không có dòng nào cần cào.';
    log('info', msg);
    return emitStatus({
      running: false,
      ok: true,
      phaseText: msg,
      message: msg
    });
  }

  const requestedParallel = input.parallelCount ?? settings.parallelCount ?? 1;
  const workerCount = Math.max(
    1,
    Math.min(5, Math.round(requestedParallel), candidateAccounts.length, plan.todoRows.length)
  );
  status.parallelCount = workerCount;

  emitStatus({
    running: true,
    ok: true,
    parallelCount: workerCount,
    phaseText: `Bắt đầu cào ${plan.todoRows.length} dòng bằng ${candidateAccounts.length} acc Shopee Buyer${workerCount > 1 ? ` (song song ${workerCount} luồng)` : ''}...`,
    message: `Bắt đầu cào ${plan.todoRows.length} dòng...`
  });

  const healthyAccounts: HarvestBuyerAccountDto[] = [...candidateAccounts];
  const quarantinedSet = new Set<number>();
  const failedAccSet = new Set<number>();
  const loginRequiredSet = new Set<number>();
  const tabByAccount = new Map<number, AccountTabEntry>();
  const keepTabIds = new Set<string>();
  let sawVerifyQuarantine = false;
  const touchedAccounts = new Set<number>();
  const rowsPerAccount = Math.max(1, Number(settings.rowsPerAccount) || 1);

  const inUseAccountIds = new Set<number>();
  const accountControllers = new Map<number, AbortController>();
  const manuallyEvictedIds = new Set<number>();
  let rrCursor = 0;
  let nextRowIdx = 0;
  const requeueRows: HarvestTodoRowDto[] = [];
  const proxyRotatedRowKeys = new Set<string>();
  const loginRetriedRowKeys = new Set<string>();
  let fatalStop = false;
  let stopReason: string | null = null;
  let finalOk = true;

  const createLinkedSignal = (
    parent?: AbortSignal,
    local?: AbortSignal
  ): { signal: AbortSignal; dispose: () => void } => {
    const ctrl = new AbortController();
    const onParent = () => ctrl.abort();
    const onLocal = () => ctrl.abort();
    if (parent?.aborted || local?.aborted) {
      ctrl.abort();
      return { signal: ctrl.signal, dispose: () => undefined };
    }
    parent?.addEventListener('abort', onParent, { once: true });
    local?.addEventListener('abort', onLocal, { once: true });
    return {
      signal: ctrl.signal,
      dispose: () => {
        parent?.removeEventListener('abort', onParent);
        local?.removeEventListener('abort', onLocal);
      }
    };
  };

  const rowKeyOf = (row: HarvestTodoRowDto): string => `${row.sheetKey}:${row.rowNumber}`;

  const takeNextRow = (): HarvestTodoRowDto | null => {
    if (requeueRows.length > 0) {
      return requeueRows.pop()!;
    }
    if (nextRowIdx < plan.todoRows.length) {
      return plan.todoRows[nextRowIdx++];
    }
    return null;
  };

  const checkoutAccount = (excludeId?: number): HarvestBuyerAccountDto | null => {
    if (healthyAccounts.length === 0) return null;
    const len = healthyAccounts.length;
    const start = rrCursor % len;
    // First pass: prefer not in use and !== excludeId
    for (let i = 0; i < len; i++) {
      const idx = (start + i) % len;
      const cand = healthyAccounts[idx];
      if (!inUseAccountIds.has(cand.id) && cand.id !== excludeId) {
        inUseAccountIds.add(cand.id);
        rrCursor = (idx + 1) % len;
        return cand;
      }
    }
    return null;
  };

  const releaseAccount = (accId: number) => {
    inUseAccountIds.delete(accId);
  };

  const syncAccountListsToStatus = () => {
    status.activeAccountCount = healthyAccounts.length;
    status.quarantinedAccountIds = [...quarantinedSet];
    status.failedAccountIds = [...failedAccSet];
    status.loginRequiredProfileIds = [...loginRequiredSet];
  };

  const markLastUsedSafe = async (accountId: number) => {
    touchedAccounts.add(accountId);
    try {
      await deps.sidecar.harvestMarkAccountState({ accountId, touchLastUsed: true });
    } catch {
      // non-fatal
    }
  };

  const dropAccount = (accId: number) => {
    inUseAccountIds.delete(accId);
    const idx = healthyAccounts.findIndex((a) => a.id === accId);
    if (idx >= 0) {
      healthyAccounts.splice(idx, 1);
      if (healthyAccounts.length > 0) {
        rrCursor = rrCursor % healthyAccounts.length;
      } else {
        rrCursor = 0;
      }
    }
    syncAccountListsToStatus();
  };

  const closeAccountTabIfUnflagged = (accountId: number) => {
    const entry = tabByAccount.get(accountId);
    if (!entry) return;
    try {
      entry.capture.dispose();
    } catch {
      // ignore
    }
    tabByAccount.delete(accountId);
    if (keepTabIds.has(entry.tabId)) {
      try {
        deps.forceDetachTab?.(entry.tabId);
      } catch {
        // ignore
      }
    } else {
      try {
        deps.closeTab?.(entry.tabId);
      } catch {
        // ignore
      }
    }
  };

  const prepareAccountTab = async (
    account: HarvestBuyerAccountDto,
    opts: {
      preferFresh?: boolean;
      avoidProxyUrl?: string | null;
      forceLoginCheck?: boolean;
      signal?: AbortSignal;
    } = {}
  ): Promise<
    | { ok: true; entry: AccountTabEntry }
    | { ok: false; fatalStop: boolean; blockedByVerify: boolean; reason: string }
  > => {
    const activeSignal = opts.signal ?? deps.signal;
    const existing = tabByAccount.get(account.id);
    if (existing && !opts.preferFresh && existing.loginChecked && !opts.forceLoginCheck) {
      return { ok: true, entry: existing };
    }

    let entry = existing;
    if (!entry || opts.preferFresh) {
      const proxyRes = await deps.sidecar.harvestResolveAccountProxy({
        accountId: account.id,
        preferFresh: Boolean(opts.preferFresh),
        avoidProxyUrl: opts.avoidProxyUrl ?? entry?.proxyUrl ?? null
      });
      if (!proxyRes.ok) {
        if (proxyRes.isKeyFatal) {
          return {
            ok: false,
            fatalStop: true,
            blockedByVerify: false,
            reason: `KiotProxy lỗi nghiêm trọng (${proxyRes.error || 'KEY_EXPIRED'}) — dừng toàn bộ job.`
          };
        }
        return {
          ok: false,
          fatalStop: false,
          blockedByVerify: false,
          reason: proxyRes.error || 'Không cấp được proxy cho tài khoản.'
        };
      }

      if (activeSignal?.aborted || manuallyEvictedIds.has(account.id)) {
        return {
          ok: false,
          fatalStop: Boolean(deps.signal?.aborted),
          blockedByVerify: false,
          reason: 'Đã dừng theo yêu cầu người dùng.'
        };
      }
      const runtimeProfile = toHarvestBuyerRuntimeProfile(account, proxyRes.proxyUrl);
      if (entry) {
        entry.profile = runtimeProfile;
        entry.proxyUrl = proxyRes.proxyUrl;
        entry.maskedProxy = proxyRes.maskedProxy;
        await deps.applyProxyForProfile?.(runtimeProfile);
      } else {
        const opened = await deps.openTabForProfile(runtimeProfile, 'about:blank', {
          activate: workerCount <= 1
        });
        if (activeSignal?.aborted || manuallyEvictedIds.has(account.id)) {
          try {
            deps.closeTab?.(opened.tabId);
          } catch {
            // ignore
          }
          return {
            ok: false,
            fatalStop: Boolean(deps.signal?.aborted),
            blockedByVerify: false,
            reason: 'Đã dừng theo yêu cầu người dùng.'
          };
        }
        let capture: CdpPdpCaptureHandle;
        try {
          capture = await deps.attachCapture(opened.tabId);
        } catch (err) {
          try {
            deps.closeTab?.(opened.tabId);
          } catch {
            // ignore
          }
          throw err;
        }
        if (activeSignal?.aborted || manuallyEvictedIds.has(account.id)) {
          try {
            capture.dispose();
          } catch {
            // ignore
          }
          try {
            deps.closeTab?.(opened.tabId);
          } catch {
            // ignore
          }
          return {
            ok: false,
            fatalStop: Boolean(deps.signal?.aborted),
            blockedByVerify: false,
            reason: 'Đã dừng theo yêu cầu người dùng.'
          };
        }
        entry = {
          tabId: opened.tabId,
          capture,
          profile: runtimeProfile,
          proxyUrl: proxyRes.proxyUrl,
          maskedProxy: proxyRes.maskedProxy,
          loginChecked: false
        };
        tabByAccount.set(account.id, entry);
      }
      log('info', `[${account.displayName}] Proxy: ${proxyRes.maskedProxy}`);
    }

    if (!entry.loginChecked || opts.forceLoginCheck) {
      if (account.openWithShopeeAccount) {
        let loginRes = await deps.ensureBuyerLoggedIn({
          account,
          profile: entry.profile,
          tabId: entry.tabId,
          signal: activeSignal
        });

        if (loginRes.outcome === 'aborted' || activeSignal?.aborted) {
          return {
            ok: false,
            fatalStop: true,
            blockedByVerify: false,
            reason: 'Đã dừng theo yêu cầu người dùng.'
          };
        }

        // Retry ONCE with fresh proxy on traffic_blocked or network_error during login
        if (
          (loginRes.outcome === 'traffic_blocked' || loginRes.outcome === 'network_error') &&
          !opts.preferFresh
        ) {
          log(
            'warn',
            `[${account.displayName}] Login gặp ${loginRes.outcome} — thử đổi proxy mới 1 lần...`
          );
          const retryProxy = await deps.sidecar.harvestResolveAccountProxy({
            accountId: account.id,
            preferFresh: true,
            avoidProxyUrl: entry.proxyUrl
          });
          if (!retryProxy.ok) {
            if (retryProxy.isKeyFatal) {
              return {
                ok: false,
                fatalStop: true,
                blockedByVerify: false,
                reason: `KiotProxy lỗi nghiêm trọng (${retryProxy.error || 'KEY_EXPIRED'}) — dừng toàn bộ job.`
              };
            }
            return {
              ok: false,
              fatalStop: false,
              blockedByVerify: false,
              reason: retryProxy.error || loginRes.reason || loginRes.outcome
            };
          }
          entry.proxyUrl = retryProxy.proxyUrl;
          entry.maskedProxy = retryProxy.maskedProxy;
          entry.profile = toHarvestBuyerRuntimeProfile(account, retryProxy.proxyUrl);
          await deps.applyProxyForProfile?.(entry.profile);
          loginRes = await deps.ensureBuyerLoggedIn({
            account,
            profile: entry.profile,
            tabId: entry.tabId,
            signal: activeSignal
          });
          if (loginRes.outcome === 'aborted' || activeSignal?.aborted) {
            return {
              ok: false,
              fatalStop: true,
              blockedByVerify: false,
              reason: 'Đã dừng theo yêu cầu người dùng.'
            };
          }
        }

        if (
          loginRes.outcome === 'wrong_credentials' ||
          loginRes.outcome === 'account_locked'
        ) {
          const reason = loginRes.reason || loginRes.outcome;
          await deps.sidecar
            .harvestMarkAccountState({ accountId: account.id, disabled: true, lastError: reason })
            .catch(() => undefined);
          failedAccSet.add(account.id);
          closeAccountTabIfUnflagged(account.id);
          log('warn', `[${account.displayName}] Tắt acc do ${reason} — xoay acc khác.`);
          return { ok: false, fatalStop: false, blockedByVerify: false, reason };
        }

        if (loginRes.outcome === 'needs_manual') {
          const reason = loginRes.reason || 'Cần giải Captcha / OTP';
          await deps.sidecar
            .harvestMarkAccountState({
              accountId: account.id,
              lastError: reason,
              captchaUrl: loginRes.url || null
            })
            .catch(() => undefined);
          quarantinedSet.add(account.id);
          loginRequiredSet.add(account.id);
          keepTabIds.add(entry.tabId);
          deps.markTabAttention(entry.tabId, 'verify');
          log('warn', `[${account.displayName}] Cần xác minh thủ công (${reason}).`);
          return { ok: false, fatalStop: false, blockedByVerify: true, reason };
        }

        if (
          loginRes.outcome === 'traffic_blocked' ||
          loginRes.outcome === 'network_error' ||
          loginRes.outcome === 'timeout'
        ) {
          const reason = loginRes.reason || loginRes.outcome;
          await deps.sidecar
            .harvestMarkAccountState({ accountId: account.id, lastError: reason })
            .catch(() => undefined);
          quarantinedSet.add(account.id);
          closeAccountTabIfUnflagged(account.id);
          log('warn', `[${account.displayName}] Không đăng nhập được (${reason}) — xoay acc khác.`);
          return { ok: false, fatalStop: false, blockedByVerify: false, reason };
        }
      }
      entry.loginChecked = true;
    }

    return { ok: true, entry };
  };

  const evictAccount = (accountId: number, reason: string): boolean => {
    const wasTracked =
      healthyAccounts.some((a) => a.id === accountId) ||
      inUseAccountIds.has(accountId) ||
      tabByAccount.has(accountId) ||
      accountControllers.has(accountId);
    manuallyEvictedIds.add(accountId);
    quarantinedSet.add(accountId);
    dropAccount(accountId);
    keepTabIds.delete(tabByAccount.get(accountId)?.tabId ?? '');
    closeAccountTabIfUnflagged(accountId);
    accountControllers.get(accountId)?.abort();
    log('warn', `[Acc #${accountId}] Báo lỗi thủ công (${reason}) — chuyển vào mục lỗi và đổi acc khác.`);
    emitStatus();
    return wasTracked;
  };

  deps.registerEvictAccount?.(evictAccount);

  const runWorker = async (_workerId: number) => {
    let acc: HarvestBuyerAccountDto | null = null;
    let rowsOnCurrentAcc = 0;
    let currentAccUsedAny = false;
    let pendingRow: HarvestTodoRowDto | null = null;

    const releaseCurrentIfHeld = async () => {
      if (!acc) return;
      const prev = acc;
      acc = null;
      accountControllers.delete(prev.id);
      if (currentAccUsedAny && !touchedAccounts.has(prev.id)) {
        await markLastUsedSafe(prev.id);
      }
      currentAccUsedAny = false;
      rowsOnCurrentAcc = 0;
      releaseAccount(prev.id);
    };

    try {
      while (!fatalStop) {
        if (deps.signal?.aborted) {
          fatalStop = true;
          stopReason = 'Đã dừng theo yêu cầu người dùng.';
          finalOk = false;
          break;
        }

        if (healthyAccounts.length === 0) {
          if (sawVerifyQuarantine) {
            status.blockedByVerify = true;
          }
          if (!stopReason) {
            stopReason = status.blockedByVerify
              ? 'Tạm dừng do toàn bộ tài khoản khả dụng gặp Captcha / xác minh.'
              : 'Không còn tài khoản Shopee Buyer khả dụng nào để tiếp tục.';
          }
          finalOk = false;
          break;
        }

        const row: HarvestTodoRowDto | null = pendingRow ?? takeNextRow();
        pendingRow = null;
        if (!row) {
          break;
        }

        if (!acc) {
          acc = checkoutAccount();
          rowsOnCurrentAcc = 0;
          currentAccUsedAny = false;
          if (!acc) {
            requeueRows.push(row);
            break;
          }
          await markLastUsedSafe(acc.id);
        } else if (rowsOnCurrentAcc >= rowsPerAccount) {
          const rotated = checkoutAccount(acc.id);
          if (rotated) {
            const prevAcc = acc;
            accountControllers.delete(prevAcc.id);
            if (currentAccUsedAny && !touchedAccounts.has(prevAcc.id)) {
              await markLastUsedSafe(prevAcc.id);
            }
            releaseAccount(prevAcc.id);
            acc = rotated;
            rowsOnCurrentAcc = 0;
            currentAccUsedAny = false;
            await markLastUsedSafe(rotated.id);
            log(
              'info',
              `Xoay sang acc "${acc.displayName}" (đủ ${rowsPerAccount} dòng/acc).`
            );
          }
        }

        const activeAcc = acc;
        let accCtrl = accountControllers.get(activeAcc.id);
        if (!accCtrl || accCtrl.signal.aborted) {
          accCtrl = new AbortController();
          accountControllers.set(activeAcc.id, accCtrl);
        }
        const linked = createLinkedSignal(deps.signal, accCtrl.signal);
        const workerSignal = linked.signal;
        const workerDeps: HarvestScrapeFlowDeps = { ...deps, signal: workerSignal };

        const handleEvictedIfNeeded = (): boolean => {
          if (!manuallyEvictedIds.has(activeAcc.id)) return false;
          accountControllers.delete(activeAcc.id);
          pendingRow = row;
          acc = null;
          rowsOnCurrentAcc = 0;
          currentAccUsedAny = false;
          return true;
        };

        try {
          const rk = rowKeyOf(row);
          const sp = sheetProgressByKey.get(row.sheetKey);
          const idsFromLink = extractProductIds(row.link);
          const expectedItemId =
            row.expectedItemId !== null && row.expectedItemId !== undefined
              ? String(row.expectedItemId)
              : (idsFromLink?.itemId ?? null);
          const expectedShopId =
            row.expectedShopId !== null && row.expectedShopId !== undefined
              ? row.expectedShopId
              : parseIntOrNull(idsFromLink?.shopId);

          const displayDone = Math.min(plan.todoRows.length, status.processed + 1);
          emitStatus({
            currentProfileId: activeAcc.id,
            currentProfileName: activeAcc.displayName,
            currentAccountId: activeAcc.id,
            currentAccountName: activeAcc.displayName,
            currentSheet: row.sheet,
            currentRow: row.excelRowNumber || row.rowNumber,
            currentUrl: row.link,
            activeAccountCount: healthyAccounts.length,
            phaseText: `[${activeAcc.displayName}] ${row.sheet} dòng ${row.excelRowNumber || row.rowNumber} (${displayDone}/${plan.todoRows.length})${workerCount > 1 ? ` · song song ${workerCount} luồng` : ''}`
          });

          let tabEntry: AccountTabEntry;
          try {
            const prep = await prepareAccountTab(activeAcc, { signal: workerSignal });
            if (handleEvictedIfNeeded()) continue;
            if (!prep.ok) {
              if (prep.fatalStop) {
                fatalStop = true;
                stopReason = prep.reason;
                log('error', stopReason);
                finalOk = false;
                break;
              }
              if (prep.blockedByVerify) {
                sawVerifyQuarantine = true;
              } else if (!failedAccSet.has(activeAcc.id)) {
                quarantinedSet.add(activeAcc.id);
              }
              accountControllers.delete(activeAcc.id);
              dropAccount(activeAcc.id);
              acc = null;
              rowsOnCurrentAcc = 0;
              currentAccUsedAny = false;
              requeueRows.push(row);
              if (prep.blockedByVerify && healthyAccounts.length === 0) {
                status.blockedByVerify = true;
                stopReason = `Phát hiện chặn / xác minh (${prep.reason}) trên "${activeAcc.displayName}" — tạm dừng để xử lý thủ công.`;
                finalOk = false;
                break;
              }
              if (!prep.blockedByVerify) {
                log('warn', `[${activeAcc.displayName}] Bỏ qua acc (${prep.reason}) — xoay acc khác.`);
                emitStatus();
              } else {
                emitStatus();
              }
              continue;
            }
            tabEntry = prep.entry;
          } catch (err) {
            if (handleEvictedIfNeeded()) continue;
            if (deps.signal?.aborted) {
              fatalStop = true;
              stopReason = 'Đã dừng theo yêu cầu người dùng.';
              finalOk = false;
              break;
            }
            const msg = err instanceof Error ? err.message : String(err);
            quarantinedSet.add(activeAcc.id);
            accountControllers.delete(activeAcc.id);
            dropAccount(activeAcc.id);
            closeAccountTabIfUnflagged(activeAcc.id);
            acc = null;
            rowsOnCurrentAcc = 0;
            currentAccUsedAny = false;
            requeueRows.push(row);
            log('warn', `[${activeAcc.displayName}] Không mở/gắn CDP cho tab (${msg}) — cách ly acc và xoay acc khác.`);
            emitStatus();
            continue;
          }

          emitStatus({
            currentProxyMasked: tabEntry.maskedProxy
          });

          const { tabId, capture } = tabEntry;
          capture.clear();

          try {
            await deps.navigateTab(tabId, row.link);
            if (handleEvictedIfNeeded()) continue;
          } catch (err) {
            if (handleEvictedIfNeeded()) continue;
            if (deps.signal?.aborted) {
              fatalStop = true;
              stopReason = 'Đã dừng theo yêu cầu người dùng.';
              finalOk = false;
              break;
            }
            const reason = `navigate-failed: ${err instanceof Error ? err.message : String(err)}`;
            log('warn', `[${activeAcc.displayName}] Dòng ${row.rowNumber} lỗi điều hướng: ${reason}`);
            await deps.sidecar.harvestRecordFailure({
              link: row.link,
              reason,
              runId: plan.runId,
              itemId: parseIntOrNull(expectedItemId),
              shopId: expectedShopId
            });
            status.processed++;
            status.failed++;
            if (sp) sp.runFailed++;
            rowsOnCurrentAcc++;
            currentAccUsedAny = true;
            continue;
          }

          let attempt = 1;
          let outcome: Awaited<ReturnType<typeof waitForPdpResponse>>;
          try {
            outcome = await waitForPdpResponse({
              tabId,
              row,
              expectedItemId,
              capture,
              deps: workerDeps,
              pdpWaitMs,
              pdpPollMs,
              errorRecheckMs,
              sleepFn,
              nowFn
            });
          } catch (err) {
            if (handleEvictedIfNeeded()) continue;
            throw err;
          }

          if (handleEvictedIfNeeded()) continue;

          if (
            outcome.kind === 'timeout' &&
            !workerSignal.aborted &&
            !isShopeeLoginUrl(outcome.url) &&
            !isVerifyOrTrafficUrl(outcome.url) &&
            isShopeeProductUrl(outcome.url)
          ) {
            attempt = 2;
            log(
              'warn',
              `[${activeAcc.displayName}] Chưa bắt được get_pc dòng ${row.rowNumber} sau ${Math.round(pdpWaitMs / 1000)}s → tải lại tab 1 lần.`
            );
            emitStatus({
              phaseText: `[${activeAcc.displayName}] Tải lại tab 1 lần cho ${row.sheet} dòng ${row.excelRowNumber || row.rowNumber}...`
            });
            capture.clear();
            try {
              await deps.reloadTab(tabId);
            } catch {
              // Proceed to wait/timeout cleanly if reload throws
            }
            if (handleEvictedIfNeeded()) continue;
            try {
              outcome = await waitForPdpResponse({
                tabId,
                row,
                expectedItemId,
                capture,
                deps: workerDeps,
                pdpWaitMs,
                pdpPollMs,
                errorRecheckMs,
                sleepFn,
                nowFn
              });
            } catch (err) {
              if (handleEvictedIfNeeded()) continue;
              throw err;
            }
            if (handleEvictedIfNeeded()) continue;
          }

          if (outcome.kind === 'aborted' || workerSignal.aborted) {
            if (handleEvictedIfNeeded()) continue;
            fatalStop = true;
            stopReason = 'Đã dừng theo yêu cầu người dùng.';
            finalOk = false;
            break;
          }

          if (outcome.kind === 'login') {
            if (activeAcc.openWithShopeeAccount && !loginRetriedRowKeys.has(rk)) {
              loginRetriedRowKeys.add(rk);
              log(
                'warn',
                `[${activeAcc.displayName}] Bị chuyển về /buyer/login — thử tự đăng nhập lại 1 lần...`
              );
              const reLogin = await prepareAccountTab(activeAcc, {
                forceLoginCheck: true,
                signal: workerSignal
              });
              if (handleEvictedIfNeeded()) continue;
              if (reLogin.ok) {
                pendingRow = row;
                continue;
              }
              if (reLogin.fatalStop) {
                fatalStop = true;
                stopReason = reLogin.reason;
                finalOk = false;
                break;
              }
              accountControllers.delete(activeAcc.id);
              dropAccount(activeAcc.id);
              acc = null;
              rowsOnCurrentAcc = 0;
              currentAccUsedAny = false;
              requeueRows.push(row);
              if (reLogin.blockedByVerify) {
                sawVerifyQuarantine = true;
              }
              if (reLogin.blockedByVerify && healthyAccounts.length === 0) {
                status.blockedByVerify = true;
                stopReason = `Phát hiện chặn / xác minh (${reLogin.reason}) trên "${activeAcc.displayName}" — tạm dừng để xử lý thủ công.`;
                finalOk = false;
                break;
              }
              emitStatus({
                phaseText: `[${activeAcc.displayName}] Đăng nhập lại không thành công — chuyển sang acc khác...`
              });
              continue;
            }

            await deps.sidecar
              .harvestMarkAccountState({
                accountId: activeAcc.id,
                lastError: 'Phiên đăng nhập hết hạn — cần đăng nhập lại'
              })
              .catch(() => undefined);
            loginRequiredSet.add(activeAcc.id);
            quarantinedSet.add(activeAcc.id);
            keepTabIds.add(tabId);
            deps.markTabAttention(tabId, 'login');
            log(
              'warn',
              `[${activeAcc.displayName}] Phiên đăng nhập hết hạn (${outcome.url}) — KHÔNG đánh dấu lỗi dòng ${row.rowNumber}, xoay acc.`
            );
            accountControllers.delete(activeAcc.id);
            dropAccount(activeAcc.id);
            acc = null;
            rowsOnCurrentAcc = 0;
            currentAccUsedAny = false;
            requeueRows.push(row);
            emitStatus({
              phaseText: `[${activeAcc.displayName}] Cần đăng nhập lại — đang chuyển sang acc khác...`
            });
            continue;
          }

          if (outcome.kind === 'verify') {
            const isTraffic = outcome.url.toLowerCase().includes('/verify/traffic');
            if (isTraffic) {
              if (!proxyRotatedRowKeys.has(rk)) {
                proxyRotatedRowKeys.add(rk);
                log(
                  'warn',
                  `[${activeAcc.displayName}] Gặp /verify/traffic — thử đổi proxy mới 1 lần (preferFresh=true)...`
                );
                const retryProxy = await deps.sidecar.harvestResolveAccountProxy({
                  accountId: activeAcc.id,
                  preferFresh: true,
                  avoidProxyUrl: tabEntry.proxyUrl
                });
                if (handleEvictedIfNeeded()) continue;
                if (!retryProxy.ok) {
                  if (retryProxy.isKeyFatal) {
                    fatalStop = true;
                    stopReason = `KiotProxy lỗi nghiêm trọng (${retryProxy.error || 'KEY_EXPIRED'}) — dừng toàn bộ job.`;
                    log('error', stopReason);
                    finalOk = false;
                    break;
                  }
                  await deps.sidecar
                    .harvestMarkAccountState({
                      accountId: activeAcc.id,
                      lastError: outcome.reason || 'Bị chặn /verify/traffic'
                    })
                    .catch(() => undefined);
                  log(
                    'warn',
                    `[${activeAcc.displayName}] Không đổi được proxy mới (${retryProxy.error || 'trống'}) — xoay acc.`
                  );
                  failedAccSet.add(activeAcc.id);
                  accountControllers.delete(activeAcc.id);
                  dropAccount(activeAcc.id);
                  acc = null;
                  rowsOnCurrentAcc = 0;
                  currentAccUsedAny = false;
                  requeueRows.push(row);
                  emitStatus();
                  continue;
                }
                tabEntry.proxyUrl = retryProxy.proxyUrl;
                tabEntry.maskedProxy = retryProxy.maskedProxy;
                tabEntry.profile = toHarvestBuyerRuntimeProfile(activeAcc, retryProxy.proxyUrl);
                await deps.applyProxyForProfile?.(tabEntry.profile);
                emitStatus({ currentProxyMasked: retryProxy.maskedProxy });
                pendingRow = row;
                continue;
              }

              await deps.sidecar
                .harvestMarkAccountState({
                  accountId: activeAcc.id,
                  lastError: outcome.reason || 'Bị chặn /verify/traffic'
                })
                .catch(() => undefined);
              log(
                'warn',
                `[${activeAcc.displayName}] Vẫn gặp /verify/traffic sau khi đổi proxy — xoay acc khác.`
              );
              failedAccSet.add(activeAcc.id);
              accountControllers.delete(activeAcc.id);
              dropAccount(activeAcc.id);
              acc = null;
              rowsOnCurrentAcc = 0;
              currentAccUsedAny = false;
              requeueRows.push(row);
              if (healthyAccounts.length === 0) {
                status.blockedByVerify = true;
                keepTabIds.add(tabId);
                deps.markTabAttention(tabId, 'verify');
                stopReason = `Phát hiện chặn /verify/traffic trên "${activeAcc.displayName}" — tạm dừng để xử lý thủ công.`;
                finalOk = false;
                break;
              }
              emitStatus();
              continue;
            }

            // Captcha / error=90309999: quarantine account & continue if other healthy accounts exist
            await deps.sidecar
              .harvestMarkAccountState({
                accountId: activeAcc.id,
                lastError: outcome.reason,
                captchaUrl: outcome.url
              })
              .catch(() => undefined);
            quarantinedSet.add(activeAcc.id);
            sawVerifyQuarantine = true;
            keepTabIds.add(tabId);
            deps.markTabAttention(tabId, 'verify');
            accountControllers.delete(activeAcc.id);
            dropAccount(activeAcc.id);
            acc = null;
            rowsOnCurrentAcc = 0;
            currentAccUsedAny = false;
            requeueRows.push(row);

            if (healthyAccounts.length > 0) {
              log(
                'warn',
                `[${activeAcc.displayName}] Gặp Captcha / xác minh (${outcome.reason}) — cách ly acc và xoay sang acc khác (còn ${healthyAccounts.length} acc).`
              );
              emitStatus({
                phaseText: `[${activeAcc.displayName}] Cách ly do Captcha — đang chuyển sang acc khác...`
              });
              continue;
            }

            status.blockedByVerify = true;
            stopReason = `Phát hiện chặn / xác minh (${outcome.reason}) trên "${activeAcc.displayName}" — tạm dừng để xử lý thủ công.`;
            log('warn', stopReason);
            finalOk = false;
            break;
          }

          if (outcome.kind === 'error' || outcome.kind === 'timeout') {
            log(
              'warn',
              `[${activeAcc.displayName}] Dòng ${row.rowNumber} không lấy được dữ liệu: ${outcome.reason}`
            );
            await deps.sidecar.harvestRecordFailure({
              link: row.link,
              reason: outcome.reason,
              runId: plan.runId,
              itemId: parseIntOrNull(expectedItemId),
              shopId: expectedShopId
            });
            status.processed++;
            status.failed++;
            if (sp) sp.runFailed++;
            rowsOnCurrentAcc++;
            currentAccUsedAny = true;
            emitStatus();
            continue;
          }

          // outcome.kind === 'ok' — fail-closed private data redaction before sending to Sidecar/Hub
          let safeJson: string;
          try {
            safeJson = redactPrivate(outcome.event.body);
          } catch (err) {
            const reason = err instanceof Error ? err.message : 'redact-failed';
            log('error', `[${activeAcc.displayName}] Dòng ${row.rowNumber} lỗi cắt dữ liệu riêng tư: ${reason}`);
            await deps.sidecar.harvestRecordFailure({
              link: row.link,
              reason,
              runId: plan.runId,
              itemId: parseIntOrNull(outcome.itemId),
              shopId: parseIntOrNull(outcome.shopId) ?? expectedShopId
            });
            status.processed++;
            status.failed++;
            if (sp) sp.runFailed++;
            rowsOnCurrentAcc++;
            currentAccUsedAny = true;
            emitStatus();
            continue;
          }

          const saveRes = await deps.sidecar.harvestSaveItem({
            accountId: String(activeAcc.id),
            sheet: row.sheet,
            rowNumber: row.rowNumber,
            sourceLink: row.link,
            url: outcome.url || row.link,
            rawJson: safeJson,
            harvestedAtMs: nowFn(),
            recordDone: true,
            source: attempt === 1 ? 'cdp' : 'cdp-reload'
          });

          status.processed++;
          rowsOnCurrentAcc++;
          currentAccUsedAny = true;

          if (!saveRes.ok || saveRes.rejected) {
            const reason = saveRes.reason || 'rejected';
            log('warn', `[${activeAcc.displayName}] Dòng ${row.rowNumber} bị từ chối: ${reason}`);
            await deps.sidecar.harvestRecordFailure({
              link: row.link,
              reason,
              runId: plan.runId,
              itemId: saveRes.itemId || parseIntOrNull(outcome.itemId),
              shopId: saveRes.shopId || parseIntOrNull(outcome.shopId) || expectedShopId
            });
            status.rejected++;
            if (sp) sp.runFailed++;
            emitStatus();
            continue;
          }

          status.saved++;
          if (sp) {
            sp.runDone++;
            sp.done++;
            sp.todo = Math.max(0, sp.todo - 1);
          }
          log(
            'success',
            `[${activeAcc.displayName}] Đã lưu SP ${saveRes.itemId} (${row.sheet} dòng ${row.excelRowNumber || row.rowNumber})${saveRes.mediaTasks.length > 0 ? ` • ${saveRes.mediaTasks.length} ảnh cần tải` : ''}`
          );

          // Perform CDN image fetches during the abortable rest window
          const hasNextRow = nextRowIdx < plan.todoRows.length || requeueRows.length > 0;
          const restMs = hasNextRow ? computeRestMs(settings, randomFn) : 0;
          const restStart = nowFn();

          if (saveRes.mediaTasks.length > 0) {
            emitStatus({
              phaseText: `[${activeAcc.displayName}] Đang tải ${saveRes.mediaTasks.length} ảnh gốc SP ${saveRes.itemId}...`
            });
            for (const task of saveRes.mediaTasks) {
              if (workerSignal.aborted || fatalStop) break;
              if (task.kind !== 'video' && !isValidImageId(task.imageId)) {
                log('warn', `Bỏ qua mã ảnh không hợp lệ: ${task.imageId}`);
                continue;
              }
              const targetUrl = task.url?.trim() ? task.url.trim() : `${CDN_BASE}${task.imageId}`;
              if (task.kind === 'video') {
                if (!task.url?.trim()) {
                  log('warn', `Bỏ qua video thiếu URL cho SP ${task.itemId}`);
                  continue;
                }
                try {
                  const videoRes = await deps.sidecar.harvestDownloadVideo({
                    itemId: task.itemId,
                    videoUrl: task.url.trim(),
                    shopeeVideoId: task.imageId || null,
                    durationSec: task.durationSec ?? null
                  });
                  if (!videoRes.ok) {
                    log(
                      'warn',
                      `Không tải được video ${task.imageId || task.itemId}: ${videoRes.error ?? 'không rõ'}`
                    );
                  }
                } catch (err) {
                  log(
                    'warn',
                    `Lỗi tải/lưu video ${task.imageId || task.itemId}: ${err instanceof Error ? err.message : String(err)}`
                  );
                }
                continue;
              }
              try {
                const img = await deps.fetchImageInTab(tabId, targetUrl);
                if (!img.ok) {
                  log('warn', `Không tải được ảnh ${task.imageId}: ${img.reason}`);
                  continue;
                }
                const mediaRes = await deps.sidecar.harvestSaveFetchedMedia({
                  itemId: task.itemId,
                  imageId: task.imageId,
                  baseName: task.baseName,
                  kind: task.kind,
                  dataBase64: img.base64,
                  saveLocal: task.needLocalSave,
                  uploadHub: task.needHubUpload,
                  sourceUrl: targetUrl
                });
                if (!mediaRes.ok) {
                  log('warn', `Lỗi lưu ảnh ${task.imageId}: ${mediaRes.error ?? 'không rõ'}`);
                }
              } catch (err) {
                log(
                  'warn',
                  `Lỗi tải/lưu ảnh ${task.imageId}: ${err instanceof Error ? err.message : String(err)}`
                );
              }
            }
          }

          if (hasNextRow && !workerSignal.aborted && !fatalStop) {
            const remainingRestMs = Math.max(0, restMs - (nowFn() - restStart));
            if (remainingRestMs > 0) {
              emitStatus({
                phaseText: `[${activeAcc.displayName}] Nghỉ ${Math.round(remainingRestMs / 1000)}s trước dòng tiếp theo...`
              });
              try {
                await sleepFn(remainingRestMs, workerSignal);
              } catch (err) {
                if (handleEvictedIfNeeded()) continue;
                throw err;
              }
            }
          } else {
            emitStatus();
          }
        } finally {
          linked.dispose();
        }
      }
    } finally {
      await releaseCurrentIfHeld();
    }
  };

  try {
    await Promise.all(Array.from({ length: workerCount }, (_, i) => runWorker(i + 1)));
  } finally {
    deps.registerEvictAccount?.(null);
    for (const [accId] of [...tabByAccount.entries()]) {
      closeAccountTabIfUnflagged(accId);
    }
  }

  try {
    await deps.sidecar.harvestFlushOutbox();
  } catch (err) {
    log(
      'warn',
      `Không xả được outbox cuối lượt (non-fatal): ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const finalMessage = stopReason ?? `Hoàn tất Harvest: ${formatSummary(status)}`;

  return emitStatus({
    running: false,
    ok: finalOk && !status.blockedByVerify && !deps.signal?.aborted,
    phaseText: finalMessage,
    message: finalMessage
  });
}
