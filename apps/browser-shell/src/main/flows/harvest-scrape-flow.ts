import type { WebContents } from 'electron';
import type {
  BrowserProfileDto,
  HarvestDownloadVideoInput,
  HarvestDownloadVideoResultDto,
  HarvestFlushOutboxResultDto,
  HarvestPlanRunInput,
  HarvestPlanRunResultDto,
  HarvestRecordFailureInput,
  HarvestRecordFailureResultDto,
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
import { ensureTrustedDebugger } from '../trusted-input';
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
}

export interface HarvestScrapeFlowDeps {
  sidecar: HarvestSidecarApi;
  listProfiles: () => Promise<BrowserProfileDto[]>;
  openTabForProfile: (profile: BrowserProfileDto, initialUrl: string) => Promise<{ tabId: string }>;
  navigateTab: (tabId: string, url: string) => Promise<void>;
  reloadTab: (tabId: string) => Promise<void>;
  getTabUrl: (tabId: string) => Promise<string>;
  attachCapture: (tabId: string) => Promise<CdpPdpCaptureHandle>;
  fetchImageInTab: (tabId: string, url: string) => Promise<HarvestTabImageFetchResult>;
  markTabAttention: (tabId: string, attention: 'login' | 'verify') => void;
  onStatusChange?: (status: HarvestRunStatusDto) => void;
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
  await ensureTrustedDebugger(wc);

  const matchedRequests = new Map<string, { url: string; status: number; generation: number }>();
  const captures: CdpPdpCaptureEvent[] = [];
  let generation = 0;
  let disposed = false;

  const onMessage = (
    _event: Electron.Event,
    method: string,
    params: Record<string, unknown>
  ): void => {
    if (disposed || wc.isDestroyed()) return;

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
  try {
    await wc.debugger.sendCommand('Network.enable', {});
  } catch (err) {
    try {
      if (!wc.isDestroyed()) {
        wc.debugger.removeListener('message', onMessage);
      }
    } catch {
      // ignore
    }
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
        }
      } catch {
        // ignore listener cleanup errors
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
  if (status.loginRequiredProfileIds.length > 0) {
    parts.push(`Cần đăng nhập ${status.loginRequiredProfileIds.length} hồ sơ`);
  }
  if (status.blockedByVerify) {
    parts.push('Tạm dừng do /verify');
  }
  return parts.join(' • ');
}

function computeRestMs(
  settings: HarvestSettingsDto,
  random: () => number
): number {
  const rawMin = Number.isFinite(settings.restMinSeconds) ? Math.max(0, settings.restMinSeconds) : 0;
  const rawMax = Number.isFinite(settings.restMaxSeconds) ? Math.max(rawMin, settings.restMaxSeconds) : rawMin;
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
  const emitStatus = (patch?: Partial<HarvestRunStatusDto>): HarvestRunStatusDto => {
    if (patch) Object.assign(status, patch);
    status.summaryText = formatSummary(status);
    deps.onStatusChange?.({
      ...status,
      loginRequiredProfileIds: [...status.loginRequiredProfileIds],
      sheetProgress: status.sheetProgress.map((s) => ({ ...s }))
    });
    return {
      ...status,
      loginRequiredProfileIds: [...status.loginRequiredProfileIds],
      sheetProgress: status.sheetProgress.map((s) => ({ ...s }))
    };
  };

  const allProfiles = await deps.listProfiles();
  const profileMap = new Map(allProfiles.map((p) => [p.id, p]));
  const seenIds = new Set<number>();
  const harvestProfiles: BrowserProfileDto[] = [];
  for (const pid of input.profileIds ?? []) {
    if (seenIds.has(pid)) continue;
    seenIds.add(pid);
    const profile = profileMap.get(pid);
    if (profile && profile.lane === 'harvest') {
      harvestProfiles.push(profile);
    }
  }

  if (harvestProfiles.length === 0) {
    const msg = 'Chưa có hồ sơ lane=harvest hợp lệ để chạy.';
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

  emitStatus({
    running: true,
    ok: true,
    phaseText: `Bắt đầu cào ${plan.todoRows.length} dòng bằng ${harvestProfiles.length} hồ sơ Harvest...`,
    message: `Bắt đầu cào ${plan.todoRows.length} dòng...`
  });

  const healthyProfiles: BrowserProfileDto[] = [...harvestProfiles];
  const loginRequiredSet = new Set<number>();
  const tabByProfile = new Map<number, { tabId: string; capture: CdpPdpCaptureHandle }>();
  const rowsPerAccount = Math.max(1, Number(settings.rowsPerAccount) || 1);

  let activeProfileIdx = 0;
  let rowsOnCurrentProfile = 0;
  let stopReason: string | null = null;
  let finalOk = true;

  const ensureTab = async (
    profile: BrowserProfileDto
  ): Promise<{ tabId: string; capture: CdpPdpCaptureHandle }> => {
    const existing = tabByProfile.get(profile.id);
    if (existing) return existing;
    const opened = await deps.openTabForProfile(profile, 'about:blank');
    const capture = await deps.attachCapture(opened.tabId);
    const entry = { tabId: opened.tabId, capture };
    tabByProfile.set(profile.id, entry);
    return entry;
  };

  try {
    let rowIdx = 0;
    while (rowIdx < plan.todoRows.length) {
      if (deps.signal?.aborted) {
        stopReason = 'Đã dừng theo yêu cầu người dùng.';
        finalOk = false;
        break;
      }

      if (healthyProfiles.length === 0) {
        stopReason = 'Tất cả hồ sơ Harvest đều cần đăng nhập lại.';
        finalOk = false;
        break;
      }

      if (rowsOnCurrentProfile >= rowsPerAccount && healthyProfiles.length > 1) {
        activeProfileIdx = (activeProfileIdx + 1) % healthyProfiles.length;
        rowsOnCurrentProfile = 0;
        log(
          'info',
          `Xoay sang hồ sơ "${healthyProfiles[activeProfileIdx].name}" (đủ ${rowsPerAccount} dòng/tài khoản).`
        );
      }

      const profile = healthyProfiles[activeProfileIdx];
      const row = plan.todoRows[rowIdx];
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

      emitStatus({
        currentProfileId: profile.id,
        currentProfileName: profile.name,
        currentSheet: row.sheet,
        currentRow: row.excelRowNumber || row.rowNumber,
        currentUrl: row.link,
        phaseText: `[${profile.name}] ${row.sheet} dòng ${row.excelRowNumber || row.rowNumber} (${rowIdx + 1}/${plan.todoRows.length})`
      });

      let tabEntry: { tabId: string; capture: CdpPdpCaptureHandle };
      try {
        tabEntry = await ensureTab(profile);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        stopReason = `Không mở/gắn CDP cho tab hồ sơ "${profile.name}": ${msg}`;
        log('error', stopReason);
        finalOk = false;
        break;
      }

      const { tabId, capture } = tabEntry;
      capture.clear();

      try {
        await deps.navigateTab(tabId, row.link);
      } catch (err) {
        if (deps.signal?.aborted) {
          stopReason = 'Đã dừng theo yêu cầu người dùng.';
          finalOk = false;
          break;
        }
        const reason = `navigate-failed: ${err instanceof Error ? err.message : String(err)}`;
        log('warn', `[${profile.name}] Dòng ${row.rowNumber} lỗi điều hướng: ${reason}`);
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
        rowsOnCurrentProfile++;
        rowIdx++;
        continue;
      }

      let attempt = 1;
      let outcome = await waitForPdpResponse({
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
      });

      if (
        outcome.kind === 'timeout' &&
        !deps.signal?.aborted &&
        !isShopeeLoginUrl(outcome.url) &&
        !isVerifyOrTrafficUrl(outcome.url) &&
        isShopeeProductUrl(outcome.url)
      ) {
        attempt = 2;
        log(
          'warn',
          `[${profile.name}] Chưa bắt được get_pc dòng ${row.rowNumber} sau ${Math.round(pdpWaitMs / 1000)}s → tải lại tab 1 lần.`
        );
        emitStatus({
          phaseText: `[${profile.name}] Tải lại tab 1 lần cho ${row.sheet} dòng ${row.excelRowNumber || row.rowNumber}...`
        });
        capture.clear();
        try {
          await deps.reloadTab(tabId);
        } catch {
          // Proceed to wait/timeout cleanly if reload throws
        }
        outcome = await waitForPdpResponse({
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
        });
      }

      if (outcome.kind === 'aborted' || deps.signal?.aborted) {
        stopReason = 'Đã dừng theo yêu cầu người dùng.';
        finalOk = false;
        break;
      }

      if (outcome.kind === 'login') {
        loginRequiredSet.add(profile.id);
        status.loginRequiredProfileIds = [...loginRequiredSet];
        deps.markTabAttention(tabId, 'login');
        log(
          'warn',
          `[${profile.name}] Phiên đăng nhập hết hạn (${outcome.url}) — KHÔNG đánh dấu lỗi dòng ${row.rowNumber}, xoay hồ sơ.`
        );
        healthyProfiles.splice(activeProfileIdx, 1);
        if (healthyProfiles.length > 0) {
          activeProfileIdx = activeProfileIdx % healthyProfiles.length;
        }
        rowsOnCurrentProfile = 0;
        emitStatus({
          phaseText: `[${profile.name}] Cần đăng nhập lại — đang chuyển sang hồ sơ khác...`
        });
        continue;
      }

      if (outcome.kind === 'verify') {
        status.blockedByVerify = true;
        deps.markTabAttention(tabId, 'verify');
        stopReason = `Phát hiện chặn / xác minh (${outcome.reason}) trên "${profile.name}" — tạm dừng để xử lý thủ công.`;
        log('warn', stopReason);
        finalOk = false;
        break;
      }

      if (outcome.kind === 'error' || outcome.kind === 'timeout') {
        log(
          'warn',
          `[${profile.name}] Dòng ${row.rowNumber} không lấy được dữ liệu: ${outcome.reason}`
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
        rowsOnCurrentProfile++;
        rowIdx++;
        emitStatus();
        continue;
      }

      // outcome.kind === 'ok' — fail-closed private data redaction before sending to Sidecar/Hub
      let safeJson: string;
      try {
        safeJson = redactPrivate(outcome.event.body);
      } catch (err) {
        const reason = err instanceof Error ? err.message : 'redact-failed';
        log('error', `[${profile.name}] Dòng ${row.rowNumber} lỗi cắt dữ liệu riêng tư: ${reason}`);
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
        rowsOnCurrentProfile++;
        rowIdx++;
        emitStatus();
        continue;
      }

      const saveRes = await deps.sidecar.harvestSaveItem({
        accountId: String(profile.id),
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
      rowsOnCurrentProfile++;

      if (!saveRes.ok || saveRes.rejected) {
        const reason = saveRes.reason || 'rejected';
        log('warn', `[${profile.name}] Dòng ${row.rowNumber} bị từ chối: ${reason}`);
        await deps.sidecar.harvestRecordFailure({
          link: row.link,
          reason,
          runId: plan.runId,
          itemId: saveRes.itemId || parseIntOrNull(outcome.itemId),
          shopId: saveRes.shopId || parseIntOrNull(outcome.shopId) || expectedShopId
        });
        status.rejected++;
        if (sp) sp.runFailed++;
        rowIdx++;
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
        `[${profile.name}] Đã lưu SP ${saveRes.itemId} (${row.sheet} dòng ${row.excelRowNumber || row.rowNumber})${saveRes.mediaTasks.length > 0 ? ` • ${saveRes.mediaTasks.length} ảnh cần tải` : ''}`
      );

      // Perform CDN image fetches during the abortable rest window
      const hasNextRow = rowIdx < plan.todoRows.length - 1;
      const restMs = hasNextRow ? computeRestMs(settings, randomFn) : 0;
      const restStart = nowFn();

      if (saveRes.mediaTasks.length > 0) {
        emitStatus({
          phaseText: `[${profile.name}] Đang tải ${saveRes.mediaTasks.length} ảnh gốc SP ${saveRes.itemId}...`
        });
        for (const task of saveRes.mediaTasks) {
          if (deps.signal?.aborted) break;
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

      rowIdx++;
      if (hasNextRow && !deps.signal?.aborted) {
        const remainingRestMs = Math.max(0, restMs - (nowFn() - restStart));
        if (remainingRestMs > 0) {
          emitStatus({
            phaseText: `[${profile.name}] Nghỉ ${Math.round(remainingRestMs / 1000)}s trước dòng tiếp theo...`
          });
          await sleepFn(remainingRestMs, deps.signal);
        }
      } else {
        emitStatus();
      }
    }
  } finally {
    for (const entry of tabByProfile.values()) {
      try {
        entry.capture.dispose();
      } catch {
        // ignore dispose errors
      }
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

  const finalMessage =
    stopReason ??
    `Hoàn tất Harvest: ${formatSummary(status)}`;

  return emitStatus({
    running: false,
    ok: finalOk && !status.blockedByVerify && !deps.signal?.aborted,
    phaseText: finalMessage,
    message: finalMessage
  });
}
