import { randomUUID, webcrypto } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import vm from 'node:vm';
import type { WebContents } from 'electron';
import type {
  BrowserProfileDto,
  FlowActionResult,
  LogLevel,
  PmAttachVideoRunInput,
  PmAttachVideoRunStatusDto,
  PmAttachVideoShopProgressDto,
  PmAttachVideoShopTargetInput,
  PmVideoPlanItemInput,
  PmVideoPlanResultDto,
  PmVideoPrepareFileResultDto,
  PmVideoRoundStatus
} from '@new-shopee-tools/shared-contracts';
import type { SessionManager } from '../session-manager';
import type { SidecarClient } from '../sidecar-client';
import type { TabManager } from '../tab-manager';
import { classifyShopeeTabAlert, isBanhangUrl } from '../shopee-url-classifier';
import { ensureTrustedDebugger } from '../trusted-input';
import { closeOrReturnShopTab, loadUrlSafe, sleepOrReject } from './flow-common';
import {
  loadVendorSyncCoreSource,
  readShopInfoOnly,
  syncShopProductsReadOnly
} from './seller-sync-runner';
import { getSellerReturnUrl } from './subaccount-entry-flow';

const SHOPEE_ORIGIN = 'https://banhang.shopee.vn';
const BID_MODAL_MAX_CLICKS = 2;
const BID_MODAL_RETRY_GAP_MS = 5_000;

export const DEFAULT_MAX_BATCHES_PER_SHOP = 20;
export const DEFAULT_PAUSE_BETWEEN_PRODUCTS_MIN_MS = 10_000;
export const DEFAULT_PAUSE_BETWEEN_PRODUCTS_MAX_MS = 20_000;
export const DEFAULT_PAUSE_BETWEEN_BATCHES_MIN_MS = 60_000;
export const DEFAULT_PAUSE_BETWEEN_BATCHES_MAX_MS = 120_000;

export interface VideoTimings {
  inputWaitMs: number;
  modalWaitMs: number;
  confirmWaitMs: number;
  processWaitMs: number;
  saveButtonWaitMs: number;
  resultWaitMs: number;
  pollMs: number;
  problemGraceMs: number;
  stableChecks: number;
  stableGapMs: number;
  verifyTries: number;
  verifyGapMs: number;
  bidModalRetryGapMs: number;
}

export const DEFAULT_VIDEO_TIMINGS: Readonly<VideoTimings> = Object.freeze({
  inputWaitMs: 45_000,
  modalWaitMs: 20_000,
  confirmWaitMs: 30_000,
  processWaitMs: 180_000,
  saveButtonWaitMs: 15_000,
  resultWaitMs: 30_000,
  pollMs: 500,
  problemGraceMs: 3_000,
  stableChecks: 3,
  stableGapMs: 600,
  verifyTries: 6,
  verifyGapMs: 3_000,
  bidModalRetryGapMs: BID_MODAL_RETRY_GAP_MS
});

export interface VideoJobItem {
  productId: number;
  sku: string;
  name?: string;
  kind: 'live' | 'draft';
  itemIdGoc: number;
  bytes: number;
  durationSec?: number | null;
  shopId: number;
}

export interface VideoSaveEvent {
  seq: number;
  path: string;
  status: number | null;
  code: number | null;
  productId: number | null;
}

export interface VideoProcessingState {
  hasDuration: boolean;
  busy: string | null;
  uploadError: string | null;
}

export interface AttachVideoStepResult {
  status: 'attached' | 'skipped' | 'failed';
  reason?: string;
  productId?: number;
  confirmedHasVideo?: boolean;
  shopChanged?: boolean;
  rateLimitedOrForbidden?: boolean;
  needsHuman?: boolean;
  aborted?: boolean;
  clicked?: boolean;
}

interface CoreVideoPlan {
  planId: string;
  shopId: number;
  shopName: string | null;
  items: Array<{
    productId: number;
    sku: string;
    name: string;
    kind: 'live' | 'draft';
    itemIdGoc: number;
    bytes: number;
    durationSec: number | null;
  }>;
  skipped: Array<{
    productId: number | string;
    sku: string | null;
    name: string;
    kind: 'live' | 'draft';
    reason: string;
  }>;
  liveCount: number;
  draftCount: number;
  totalLiveCount: number;
  skipReasons: Array<{ reason: string; count: number }>;
  remaining: number;
}

interface CorePrepareVideoResult {
  ok: boolean;
  cancelled?: boolean;
  empty?: boolean;
  error?: string;
  plan?: CoreVideoPlan;
}

interface CoreVideoReport {
  at: number;
  attached: number;
  failed: number;
  unverified: number;
  skipped: number;
  notDone: number;
  interrupted: string | null;
  stopReason: string | null;
  text: string;
  errors: Array<{ sku: string; kind: string; reason: string }>;
  skippedList: Array<{ productId: number | string | null; sku: string | null; name: string; kind: string; reason: string }>;
  errorLines: string[];
  unverifiedLines: string[];
  skippedLines: string[];
}

export interface SellerSyncVideoCore {
  ORIGIN: string;
  RATE_LIMIT_MSG: string;
  FORBIDDEN_MSG: string;
  VIDEO: {
    maxBytes: number;
    planBatch: number;
    inputWaitMs: number;
    modalWaitMs: number;
    confirmWaitMs: number;
    processWaitMs: number;
    saveButtonWaitMs: number;
    resultWaitMs: number;
    pollMs: number;
    problemGraceMs: number;
    stableChecks: number;
    stableGapMs: number;
    verifyTries: number;
    verifyGapMs: number;
    pauseMinMs: number;
    pauseMaxMs: number;
    maxConsecutiveFails: number;
    batchPauseMinMs: number;
    batchPauseMaxMs: number;
    maxBatches: number;
  };
  VIDEO_UI: {
    input: string;
    block: string;
    duration: string;
    modal: string;
    modalTitle: string;
    modalConfirm: string;
    confirmText: string;
    buttonBar: string;
    bidModalBox: string;
    bidModalContent: string;
    saveOnlyModalText: string;
    processingText: string;
    emptyText: string;
    busySelectors: readonly string[];
    errorSelectors: readonly string[];
  };
  VIDEO_WATCH_PREFIX: string;
  VIDEO_WATCH_SKIP: readonly string[];
  VIDEO_LIVE_SAVE_SUFFIX: string;
  videoEditPath: (job: Pick<VideoJobItem, 'productId' | 'kind'>) => string;
  videoEditUrl: (job: Pick<VideoJobItem, 'productId' | 'kind'>) => string;
  videoUrlMatches: (job: Pick<VideoJobItem, 'productId' | 'kind'>, url: string) => boolean;
  isSaveEventFor: (kind: 'live' | 'draft', event: Pick<VideoSaveEvent, 'path'>) => boolean;
  isOkSaveEvent: (event: Pick<VideoSaveEvent, 'status' | 'code'>) => boolean;
  readShopInfo: (
    fetchJson: (url: string) => Promise<unknown>,
    cds: string
  ) => Promise<{ shopId: number; name: string | null }>;
  readProductInfo: (
    fetchJson: (url: string) => Promise<unknown>,
    cds: string,
    productId: number,
    isDraft: boolean
  ) => Promise<{ sku: string; videoCount: number }>;
  prepareAttachVideo: (deps: {
    fetchJson: (url: string) => Promise<unknown>;
    cds: string;
    sleep: (ms: number) => Promise<void>;
    random?: () => number;
    cancelled?: () => boolean;
    log?: (line: string) => void;
    progress?: (p: { text?: string }) => void;
    excludeIds?: string[];
    videoPlan: (
      shopId: number,
      items: PmVideoPlanItemInput[]
    ) => Promise<{ ok: boolean; items?: unknown[]; reason?: string }>;
    videoKnown?: {
      get: (shopId: number) => Promise<Set<number>>;
      add: (shopId: number, ids: number[]) => Promise<void>;
    };
  }) => Promise<CorePrepareVideoResult>;
  summarizeVideoPlan: (plan: CoreVideoPlan) => {
    planId: string;
    shopName: string | null;
    shopId: number;
    count: number;
    liveCount: number;
    draftCount: number;
    skippedCount: number;
    skipReasons: Array<{ reason: string; count: number }>;
    remaining: number;
    text: string;
  };
  buildVideoReport: (
    run: {
      jobs: Array<{ productId: number; sku: string; kind: 'live' | 'draft' }>;
      results: Array<{
        index: number;
        productId: number;
        sku: string;
        kind: 'live' | 'draft';
        status: 'attached' | 'skipped' | 'failed';
        reason?: string;
      }>;
      skippedPlan: Array<{
        productId: number | string;
        sku: string | null;
        name: string;
        kind: 'live' | 'draft';
        reason: string;
      }>;
      stopReason?: string | null;
      interrupted?: string | null;
      batchCount?: number;
      syncText?: string | null;
    },
    at?: number
  ) => CoreVideoReport;
}

let cachedVideoCore: SellerSyncVideoCore | null = null;

export function loadVendorVideoCore(): SellerSyncVideoCore {
  if (cachedVideoCore) return cachedVideoCore;
  const source = loadVendorSyncCoreSource();
  const sandbox: Record<string, unknown> = {
    URL,
    URLSearchParams,
    Set,
    Map,
    Promise,
    Date,
    Math,
    Number,
    Array,
    Object,
    JSON,
    RegExp,
    Error,
    String,
    Boolean,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout,
    clearTimeout,
    console,
    crypto: {
      randomUUID,
      getRandomValues: (arr: ArrayBufferView) => webcrypto.getRandomValues(arr as Uint8Array)
    }
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox, { filename: 'seller-sync-core.js' });
  const core = (sandbox.globalThis as Record<string, unknown>).__shopeeSellerSyncCore as
    | SellerSyncVideoCore
    | undefined;
  if (
    !core ||
    typeof core.prepareAttachVideo !== 'function' ||
    typeof core.summarizeVideoPlan !== 'function' ||
    typeof core.buildVideoReport !== 'function'
  ) {
    throw new Error('Không khởi tạo được hàm gắn video từ vendor/seller-sync-core.js');
  }
  cachedVideoCore = core;
  return core;
}

export function createIdleAttachVideoStatus(): PmAttachVideoRunStatusDto {
  return {
    ok: true,
    message: 'Sẵn sàng',
    running: false,
    runId: null,
    profileId: null,
    currentShopIndex: 0,
    totalShops: 0,
    currentProductIndex: 0,
    totalProductsInBatch: 0,
    currentProductSku: '',
    phaseText: 'Sẵn sàng',
    needsHuman: false,
    completedShops: 0,
    rejectedShops: 0,
    failedShops: 0,
    totalAttached: 0,
    totalFailed: 0,
    totalSkipped: 0,
    shops: [],
    errorLines: [],
    skippedLines: [],
    summaryText: ''
  };
}

function trunc(v: unknown, n = 160): string {
  const s = String(v ?? '');
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

function defaultSleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return sleepOrReject(ms, signal);
}

function randomBetween(minMs: number, maxMs: number, rng: () => number): number {
  const lo = Math.max(0, Math.round(minMs));
  const hi = Math.max(lo, Math.round(maxMs));
  if (hi === lo) return lo;
  return lo + Math.floor(rng() * (hi - lo + 1));
}

function isRateLimitOrForbiddenError(err: unknown): boolean {
  const msg = String((err as { message?: unknown })?.message ?? err ?? '');
  return (
    /http\s*429\b/i.test(msg) ||
    /giới hạn tần suất/i.test(msg) ||
    /http\s*403\b/i.test(msg) ||
    /chặn lệnh\s*\(403\)/i.test(msg)
  );
}

function isHumanAuthError(err: unknown): boolean {
  const msg = String((err as { message?: unknown })?.message ?? err ?? '').toLowerCase();
  return (
    msg.includes('opaqueredirect') ||
    msg.includes('chuyển hướng') ||
    msg.includes('cần đăng nhập') ||
    msg.includes('xác minh') ||
    msg.includes('http 401') ||
    msg.includes('spc_cds') ||
    msg.includes('/verify') ||
    msg.includes('/login') ||
    msg.includes('/signin')
  );
}

function alertMessage(alert: 'verify' | 'login'): string {
  return alert === 'verify'
    ? 'Shopee hiện trang xác minh/captcha (/verify) — đã tạm dừng và giữ nguyên tab shop.'
    : 'Tab shop bị đưa ra trang đăng nhập — hãy đăng nhập trực tiếp rồi chạy lại.';
}

function defaultRemoveStagedFile(filePath: string): Promise<void> {
  try {
    if (filePath && existsSync(filePath)) {
      rmSync(filePath, { force: true });
    }
  } catch {
    // ignore cleanup errors
  }
  return Promise.resolve();
}

export interface AttachVideoPageIo {
  navigateTo: (url: string, signal?: AbortSignal) => Promise<void>;
  getUrl: () => string | null;
  checkAlert?: (url: string) => 'verify' | 'login' | null;
  isDestroyed?: () => boolean;
  readCds: () => Promise<string | null>;
  fetchJson: (url: string) => Promise<unknown>;
  hasFileInput: () => Promise<boolean>;
  hasVideoInDom: () => Promise<boolean>;
  setFileViaCdp: (filePath: string) => Promise<boolean>;
  installSaveWatcher: () => Promise<void>;
  uninstallSaveWatcher: () => Promise<void>;
  markSaveWatcher: () => Promise<number>;
  getSaveEventsSince: (mark: number) => Promise<VideoSaveEvent[]>;
  findEditModal: () => Promise<boolean>;
  clickEditModalConfirm: () => Promise<boolean>;
  readProcessingState: () => Promise<VideoProcessingState>;
  hasUpdateButton: () => Promise<boolean>;
  clickUpdateButton: () => Promise<boolean>;
  clickSaveOnlyModalButton: () => Promise<string | null>;
  readErrorText: () => Promise<string | null>;
  removeStagedFile?: (filePath: string) => Promise<void>;
}

export interface AttachVideoSidecar {
  videoPlan: (params: {
    shopId: number;
    items: PmVideoPlanItemInput[];
    sourcePath?: string | null;
    sourceSheet?: string | null;
  }) => Promise<PmVideoPlanResultDto>;
  videoPrepareFile: (params: {
    shopId: number;
    itemId: number;
    productId?: number | null;
  }) => Promise<PmVideoPrepareFileResultDto>;
  videoKnownGet: (shopId: number) => Promise<number[]>;
  videoKnownAdd: (shopId: number, ids: number[]) => Promise<unknown>;
  videoRoundMark: (params: {
    profileId: number;
    rowKey: string;
    shopId?: number | null;
    shopName?: string | null;
    status: PmVideoRoundStatus;
    summary?: string | null;
  }) => Promise<unknown>;
}

export interface AttachVideoSingleProductDeps {
  core?: SellerSyncVideoCore;
  io: AttachVideoPageIo;
  prepareFile: AttachVideoSidecar['videoPrepareFile'];
  timings?: Partial<VideoTimings>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  signal?: AbortSignal;
  onStep?: (text: string) => void;
  onLog?: (level: LogLevel, source: string, message: string) => void;
}

export async function attachVideoSingleProduct(
  deps: AttachVideoSingleProductDeps,
  job: VideoJobItem
): Promise<AttachVideoStepResult> {
  const core = deps.core ?? loadVendorVideoCore();
  const t: VideoTimings = { ...DEFAULT_VIDEO_TIMINGS, ...(deps.timings ?? {}) };
  const sleep = deps.sleep ?? defaultSleepAbortable;
  const now = deps.now ?? Date.now;
  const checkAlert = deps.io.checkAlert ?? classifyShopeeTabAlert;
  const removeFile = deps.io.removeStagedFile ?? defaultRemoveStagedFile;

  const checkGuard = (): AttachVideoStepResult | null => {
    if (deps.signal?.aborted) {
      return { status: 'failed', reason: 'Đã dừng bởi người dùng', aborted: true };
    }
    if (deps.io.isDestroyed?.()) {
      return { status: 'failed', reason: 'Tab shop đã đóng giữa chừng' };
    }
    const currentUrl = deps.io.getUrl();
    if (!currentUrl) {
      return {
        status: 'failed',
        reason: `Không đọc được URL trang (cần ${core.videoEditPath(job)}) — không làm gì thêm`
      };
    }
    const alert = checkAlert(currentUrl);
    if (alert) {
      return {
        status: 'failed',
        reason: alertMessage(alert),
        needsHuman: true
      };
    }
    if (!core.videoUrlMatches(job, currentUrl)) {
      let where = currentUrl;
      try {
        where = new URL(currentUrl).pathname;
      } catch {
        // keep raw string
      }
      return {
        status: 'failed',
        reason: `Trang đã đổi sang SP khác (đang ở ${trunc(where, 100)}, cần ${core.videoEditPath(job)}) — không làm gì thêm`
      };
    }
    return null;
  };

  const waitFor = async <T>(
    probe: () => Promise<T | null | undefined | false>,
    timeoutMs: number
  ): Promise<{ value: T | null; guard: AttachVideoStepResult | null }> => {
    const start = now();
    for (;;) {
      const g = checkGuard();
      if (g) return { value: null, guard: g };
      const v = await probe();
      if (v) return { value: v, guard: null };
      if (now() - start >= timeoutMs) return { value: null, guard: null };
      await sleep(t.pollMs, deps.signal);
    }
  };

  if (deps.signal?.aborted) {
    return { status: 'failed', reason: 'Đã dừng bởi người dùng', aborted: true };
  }

  const editUrl = core.videoEditUrl(job);
  deps.onStep?.(`Đang mở trang sửa SP ${job.sku} (#${job.productId})...`);
  try {
    await deps.io.navigateTo(editUrl, deps.signal);
  } catch (err) {
    if (deps.signal?.aborted) {
      return { status: 'failed', reason: 'Đã dừng bởi người dùng', aborted: true };
    }
    return {
      status: 'failed',
      reason: `Không mở được trang sửa SP #${job.productId}: ${trunc((err as Error)?.message ?? err, 140)}`
    };
  }

  const initialGuard = checkGuard();
  if (initialGuard) return initialGuard;

  const cds = await deps.io.readCds();
  if (!cds) {
    return {
      status: 'failed',
      reason: 'Không đọc được cookie SPC_CDS — đăng nhập lại Seller Centre rồi thử lại',
      needsHuman: true
    };
  }

  // Chốt an toàn 1: đọc shop_info và get_product_info trước khi động vào DOM hay chuẩn bị file video
  deps.onStep?.(`Đang kiểm tra shop & thông tin SP ${job.sku}...`);
  try {
    const shop = await core.readShopInfo(deps.io.fetchJson, cds);
    if (shop.shopId !== job.shopId) {
      return {
        status: 'failed',
        reason: `Shop đã đổi giữa lượt (kế hoạch ${job.shopId}, hiện tại ${shop.shopId})`,
        shopChanged: true
      };
    }
  } catch (err) {
    return {
      status: 'failed',
      reason: `Không kiểm được shop: ${trunc((err as Error)?.message ?? err, 140)}`,
      rateLimitedOrForbidden: isRateLimitOrForbiddenError(err) || undefined,
      needsHuman: isHumanAuthError(err) || undefined
    };
  }

  const postShopGuard = checkGuard();
  if (postShopGuard) return postShopGuard;

  let apiConfirmedNoVideo = false;
  try {
    const info = await core.readProductInfo(
      deps.io.fetchJson,
      cds,
      job.productId,
      job.kind === 'draft'
    );
    if (info.sku !== job.sku) {
      return {
        status: 'skipped',
        reason: `SKU trên Shopee (${info.sku || 'trống'}) khác kế hoạch (${job.sku}) — bỏ SP này`
      };
    }
    if (info.videoCount > 0) {
      return {
        status: 'skipped',
        reason: 'đã có video',
        confirmedHasVideo: true
      };
    }
    apiConfirmedNoVideo = true;
  } catch (err) {
    return {
      status: 'failed',
      reason: `Không đọc được thông tin SP: ${trunc((err as Error)?.message ?? err, 140)}`,
      rateLimitedOrForbidden: isRateLimitOrForbiddenError(err) || undefined,
      needsHuman: isHumanAuthError(err) || undefined
    };
  }

  // Chờ ô input[type=file] video xuất hiện (tối đa 45s), đồng thời kiểm DOM hasVideo()
  deps.onStep?.(`Đang chờ ô video cho SP ${job.sku}...`);
  const inputWait = await waitFor<'ready' | 'dom-has-video'>(async () => {
    const hasInput = await deps.io.hasFileInput();
    if (hasInput) return 'ready';
    if (!apiConfirmedNoVideo && (await deps.io.hasVideoInDom())) {
      return 'dom-has-video';
    }
    return null;
  }, t.inputWaitMs);
  if (inputWait.guard) return inputWait.guard;
  if (!inputWait.value) {
    return {
      status: 'failed',
      reason: `Không thấy ô video sau ${Math.round(t.inputWaitMs / 1000)} giây — nghi giao diện Shopee đổi`
    };
  }
  if (inputWait.value === 'dom-has-video' || (await deps.io.hasVideoInDom())) {
    return { status: 'skipped', reason: 'đã có video' };
  }

  const prePrepareGuard = checkGuard();
  if (prePrepareGuard) return prePrepareGuard;

  // Chuẩn bị file MP4 tạm từ Sidecar
  deps.onStep?.(`Đang chuẩn bị file video cho SP ${job.sku}...`);
  let stagedFilePath: string | null = null;
  let watcherInstalled = false;

  try {
    let prepRes: PmVideoPrepareFileResultDto;
    try {
      prepRes = await deps.prepareFile({
        shopId: job.shopId,
        itemId: job.itemIdGoc,
        productId: job.productId
      });
    } catch (err) {
      if (deps.signal?.aborted) {
        return { status: 'failed', reason: 'Đã dừng bởi người dùng', aborted: true };
      }
      return {
        status: 'failed',
        reason: `Không chuẩn bị được file video: ${trunc((err as Error)?.message ?? err, 160)}`
      };
    }
    if (prepRes.filePath) {
      stagedFilePath = prepRes.filePath;
    }
    const postPrepareGuard = checkGuard();
    if (postPrepareGuard) return postPrepareGuard;

    if (!prepRes.ok || !stagedFilePath) {
      return {
        status: 'failed',
        reason: prepRes.reason || 'Không chuẩn bị được file video từ Sidecar'
      };
    }
    if (typeof prepRes.bytes === 'number' && prepRes.bytes !== job.bytes) {
      return {
        status: 'failed',
        reason: `Kích thước file video (${prepRes.bytes} byte) khác kế hoạch (${job.bytes} byte)`
      };
    }

    // Cài watcher bắt POST lưu trên trang sửa SP (luôn gỡ trong finally)
    await deps.io.installSaveWatcher();
    watcherInstalled = true;

    const preAttachGuard = checkGuard();
    if (preAttachGuard) return preAttachGuard;

    deps.onStep?.(`Đang gán video cho SP ${job.sku}...`);
    let attachedInput = false;
    try {
      attachedInput = await deps.io.setFileViaCdp(stagedFilePath);
    } catch (err) {
      return {
        status: 'failed',
        reason: `Không gán được file video qua CDP: ${trunc((err as Error)?.message ?? err, 140)}`
      };
    }
    if (!attachedInput) {
      return { status: 'failed', reason: 'Không tìm thấy ô input video khi gán file qua CDP' };
    }

    // Chờ hộp "Chỉnh sửa Video"
    deps.onStep?.(`Đang chờ hộp "${core.VIDEO_UI.modalTitle}"...`);
    const modalWait = await waitFor<true>(
      async () => ((await deps.io.findEditModal()) ? true : null),
      t.modalWaitMs
    );
    if (modalWait.guard) return modalWait.guard;
    if (!modalWait.value) {
      return {
        status: 'failed',
        reason: `Không thấy hộp "${core.VIDEO_UI.modalTitle}" sau ${Math.round(t.modalWaitMs / 1000)} giây`
      };
    }

    // Chờ nút "Xác nhận" bật và bấm
    deps.onStep?.(`Đang chờ nút "${core.VIDEO_UI.confirmText}"...`);
    const confirmWait = await waitFor<true>(
      async () => ((await deps.io.clickEditModalConfirm()) ? true : null),
      t.confirmWaitMs
    );
    if (confirmWait.guard) return confirmWait.guard;
    if (!confirmWait.value) {
      return {
        status: 'failed',
        reason: `Không bấm được nút "${core.VIDEO_UI.confirmText}" trong hộp "${core.VIDEO_UI.modalTitle}" sau ${Math.round(t.confirmWaitMs / 1000)} giây`
      };
    }

    // Chờ Shopee xử lý video xong (3 lần liên tiếp cách nhau >= 600ms)
    deps.onStep?.(`Shopee đang xử lý video cho SP ${job.sku}...`);
    let stable = 0;
    let lastCheckAt: number | null = null;
    let uploadProblemAt: number | null = null;
    let lastBusy: string | null = null;

    const processWait = await waitFor<{ ok: true } | { error: string }>(async () => {
      const state = await deps.io.readProcessingState();
      lastBusy = state.busy;
      if (state.hasDuration && !state.busy) {
        const cur = now();
        if (lastCheckAt === null || cur - lastCheckAt >= t.stableGapMs) {
          stable += 1;
          lastCheckAt = cur;
        }
        if (stable >= t.stableChecks) return { ok: true };
        return null;
      }
      stable = 0;
      lastCheckAt = null;
      if (state.uploadError) {
        if (uploadProblemAt === null) uploadProblemAt = now();
        if (now() - uploadProblemAt >= t.problemGraceMs) {
          return { error: state.uploadError };
        }
      } else {
        uploadProblemAt = null;
      }
      return null;
    }, t.processWaitMs);
    if (processWait.guard) return processWait.guard;
    if (!processWait.value) {
      return {
        status: 'failed',
        reason: `Video chưa xử lý xong sau ${Math.round(t.processWaitMs / 1000)} giây${lastBusy ? ` (còn thấy ${lastBusy})` : ''}`
      };
    }
    if ('error' in processWait.value) {
      return {
        status: 'failed',
        reason: `Shopee báo lỗi khi tải video: ${processWait.value.error}`
      };
    }

    // Chờ nút "Cập nhật" bật trong .product-detail-button-container
    deps.onStep?.(`Đang chờ nút "Cập nhật" cho SP ${job.sku}...`);
    let mark = 0;
    let clicked = false;
    const saveBtnWait = await waitFor<true>(async () => {
      const ready = await deps.io.hasUpdateButton();
      if (!ready) return null;
      const beforeClickGuard = checkGuard();
      if (beforeClickGuard) return null;
      mark = await deps.io.markSaveWatcher();
      const didClick = await deps.io.clickUpdateButton();
      if (!didClick) return null;
      clicked = true;
      return true;
    }, t.saveButtonWaitMs);
    if (saveBtnWait.guard) return saveBtnWait.guard;
    if (!saveBtnWait.value || !clicked) {
      return {
        status: 'failed',
        reason: `Không thấy hoặc không bấm được nút "Cập nhật" sau ${Math.round(t.saveButtonWaitMs / 1000)} giây`
      };
    }

    // Chờ phản hồi POST update_product_info (status 200, code 0); tự bỏ qua hộp thoại đấu giá bằng "Chỉ cập nhật giá gốc"
    deps.onStep?.(`Đang chờ lưu SP ${job.sku}...`);
    const loggedSeqs = new Set<number>();
    let problemAt: number | null = null;
    let bidModalClicks = 0;
    let lastBidModalClickAt: number | null = null;

    const saveWait = await waitFor<
      | { ok: true }
      | { error: string; rateLimitedOrForbidden?: boolean }
    >(async () => {
      const evs = await deps.io.getSaveEventsSince(mark);
      for (const e of evs) {
        if (!loggedSeqs.has(e.seq)) {
          loggedSeqs.add(e.seq);
          deps.onLog?.(
            'info',
            'video',
            `[${job.sku}] POST ${e.path} HTTP ${e.status ?? '?'} code=${e.code ?? '?'} product_id=${e.productId ?? '?'}`
          );
        }
      }
      const mine = evs.filter((e) => core.isSaveEventFor(job.kind, e));
      const good = mine.find((e) => core.isOkSaveEvent(e));
      if (good) return { ok: true };

      const bad = mine.find((e) => !core.isOkSaveEvent(e));
      if (!bad) {
        const cur = now();
        const canClickBidModal =
          bidModalClicks < BID_MODAL_MAX_CLICKS &&
          (lastBidModalClickAt === null || cur - lastBidModalClickAt >= t.bidModalRetryGapMs);
        if (canClickBidModal) {
          const g = checkGuard();
          if (g) return null;
          const clickedText = await deps.io.clickSaveOnlyModalButton();
          if (clickedText) {
            bidModalClicks += 1;
            lastBidModalClickAt = cur;
            problemAt = null;
            deps.onLog?.(
              'info',
              'video',
              `[${job.sku}] Gặp hộp thoại đấu giá — đã bấm "${clickedText}" (${bidModalClicks}/${BID_MODAL_MAX_CLICKS})`
            );
            deps.onStep?.(`Đang bấm "${clickedText}" cho SP ${job.sku}...`);
            return null;
          }
        }
      }

      const errText = bad
        ? `Shopee trả HTTP ${bad.status ?? '?'}, code ${bad.code ?? '?'} (${bad.path})`
        : await deps.io.readErrorText();
      if (errText) {
        if (problemAt === null) problemAt = now();
        if (now() - problemAt >= t.problemGraceMs) {
          const rateOrForb = Boolean(bad && (bad.status === 429 || bad.status === 403));
          return { error: errText, rateLimitedOrForbidden: rateOrForb };
        }
      } else {
        problemAt = null;
      }
      return null;
    }, t.resultWaitMs);

    if (saveWait.guard) {
      return { ...saveWait.guard, clicked: true };
    }
    if (!saveWait.value) {
      const hint = await deps.io.readErrorText().catch(() => null);
      return {
        status: 'failed',
        clicked: true,
        reason: `Không thấy response lưu sau ${Math.round(t.resultWaitMs / 1000)} giây${hint ? ` (trang báo: ${hint})` : ''}`
      };
    }
    if ('error' in saveWait.value) {
      return {
        status: 'failed',
        clicked: true,
        rateLimitedOrForbidden: saveWait.value.rateLimitedOrForbidden || undefined,
        reason: `Lưu không thành công: ${saveWait.value.error}`
      };
    }

    // Xác minh lại bằng get_product_info(productId, job.kind === 'draft') tối đa 6 lần cách nhau 3s
    deps.onStep?.(`Đã lưu — đang xác minh video cho SP ${job.sku}...`);
    let lastVerifyReason = 'đã lưu nhưng chưa thấy video';
    let verifyRateOrForb = false;
    for (let attempt = 0; attempt < t.verifyTries; attempt++) {
      if (attempt > 0) {
        await sleep(t.verifyGapMs, deps.signal).catch(() => undefined);
      }
      if (deps.signal?.aborted) {
        return {
          status: 'failed',
          clicked: true,
          aborted: true,
          productId: job.productId,
          reason: 'Đã dừng trong khi xác minh video sau khi lưu'
        };
      }
      try {
        const info = await core.readProductInfo(
          deps.io.fetchJson,
          cds,
          job.productId,
          job.kind === 'draft'
        );
        if (info.videoCount > 0) {
          return {
            status: 'attached',
            productId: job.productId,
            clicked: true
          };
        }
        lastVerifyReason = 'đã lưu nhưng chưa thấy video';
      } catch (err) {
        if (isRateLimitOrForbiddenError(err)) {
          verifyRateOrForb = true;
        }
        lastVerifyReason = `đã lưu nhưng không đọc lại được SP để kiểm video: ${trunc((err as Error)?.message ?? err, 120)}`;
      }
    }

    return {
      status: 'failed',
      productId: job.productId,
      clicked: true,
      rateLimitedOrForbidden: verifyRateOrForb || undefined,
      reason: lastVerifyReason
    };
  } finally {
    if (watcherInstalled) {
      await deps.io.uninstallSaveWatcher().catch(() => undefined);
    }
    if (stagedFilePath) {
      await removeFile(stagedFilePath).catch(() => undefined);
    }
  }
}

export interface AttachVideoShopDeps {
  core?: SellerSyncVideoCore;
  profileId: number;
  target: PmAttachVideoShopTargetInput;
  sourcePath?: string;
  sourceSheet?: string;
  autoChainBatches: boolean;
  maxBatchesPerShop?: number;
  syncAfterShop: boolean;
  pushToHubAfterSync: boolean;
  pauseBetweenProductsMinMs?: number;
  pauseBetweenProductsMaxMs?: number;
  pauseBetweenBatchesMinMs?: number;
  pauseBetweenBatchesMaxMs?: number;
  io: AttachVideoPageIo;
  sidecar: AttachVideoSidecar;
  syncShop?: (ctx: {
    shopId: number | null;
    pushToHub: boolean;
    signal?: AbortSignal;
  }) => Promise<{ ok: boolean; needsHuman?: boolean; message: string }>;
  timings?: Partial<VideoTimings>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  random?: () => number;
  signal?: AbortSignal;
  onProgress?: (update: {
    shopProgress: PmAttachVideoShopProgressDto;
    phaseText: string;
    currentProductIndex: number;
    totalProductsInBatch: number;
    currentProductSku: string;
  }) => void;
  onLog?: (level: LogLevel, source: string, message: string) => void;
}

export interface AttachVideoShopResult {
  shopProgress: PmAttachVideoShopProgressDto;
  needsHuman: boolean;
  aborted: boolean;
  rejected: boolean;
}

function cloneShopProgress(p: PmAttachVideoShopProgressDto): PmAttachVideoShopProgressDto {
  return {
    ...p,
    errorLines: [...p.errorLines],
    skippedLines: [...p.skippedLines]
  };
}

export async function runAttachVideoForShop(
  deps: AttachVideoShopDeps
): Promise<AttachVideoShopResult> {
  const core = deps.core ?? loadVendorVideoCore();
  const sleep = deps.sleep ?? defaultSleepAbortable;
  const now = deps.now ?? Date.now;
  const rng = deps.random ?? Math.random;
  const maxBatches = Math.max(1, Math.min(30, deps.maxBatchesPerShop ?? DEFAULT_MAX_BATCHES_PER_SHOP));
  const prodMin = deps.pauseBetweenProductsMinMs ?? DEFAULT_PAUSE_BETWEEN_PRODUCTS_MIN_MS;
  const prodMax = deps.pauseBetweenProductsMaxMs ?? DEFAULT_PAUSE_BETWEEN_PRODUCTS_MAX_MS;
  const batchMin = deps.pauseBetweenBatchesMinMs ?? DEFAULT_PAUSE_BETWEEN_BATCHES_MIN_MS;
  const batchMax = deps.pauseBetweenBatchesMaxMs ?? DEFAULT_PAUSE_BETWEEN_BATCHES_MAX_MS;
  const checkAlert = deps.io.checkAlert ?? classifyShopeeTabAlert;

  const shopProgress: PmAttachVideoShopProgressDto = {
    profileId: deps.target.profileId,
    profileName: deps.target.profileName,
    discoveredShopId: deps.target.discoveredShopId,
    rowKey: deps.target.rowKey,
    shopId: deps.target.shopId ?? null,
    label: deps.target.label,
    status: 'running',
    stepLabel: 'Lập kế hoạch',
    planned: 0,
    attached: 0,
    failed: 0,
    skipped: 0,
    remaining: 0,
    batchesRun: 0,
    summary: '',
    errorLines: [],
    skippedLines: []
  };

  let curProdIndex = 0;
  let curBatchTotal = 0;
  let curSku = '';

  const emitProgress = (phaseText: string) => {
    deps.onProgress?.({
      shopProgress: cloneShopProgress(shopProgress),
      phaseText,
      currentProductIndex: curProdIndex,
      totalProductsInBatch: curBatchTotal,
      currentProductSku: curSku
    });
  };

  const excludedIds = new Set<string>();
  const allJobs: Array<{ productId: number; sku: string; kind: 'live' | 'draft' }> = [];
  const allResults: Array<{
    index: number;
    productId: number;
    sku: string;
    kind: 'live' | 'draft';
    status: 'attached' | 'skipped' | 'failed';
    reason?: string;
  }> = [];
  const skippedPlanByKey = new Map<
    string,
    { productId: number | string; sku: string | null; name: string; kind: 'live' | 'draft'; reason: string }
  >();

  let resolvedShopId: number | null = deps.target.shopId ?? null;
  let resolvedShopName: string | null = deps.target.label || null;
  let remaining = 0;
  let needsHuman = false;
  let aborted = false;
  let rejected = false;
  let shopChanged = false;
  let planFailed = false;
  let stopReason: string | null = null;
  let consecutiveFails = 0;
  let stoppedByConsecutiveFails = false;

  for (let batchNum = 1; batchNum <= maxBatches; batchNum++) {
    if (deps.signal?.aborted) {
      aborted = true;
      break;
    }

    const currentUrl = deps.io.getUrl();
    if (currentUrl) {
      const alert = checkAlert(currentUrl);
      if (alert) {
        needsHuman = true;
        stopReason = alertMessage(alert);
        break;
      }
    }

    const cds = await deps.io.readCds();
    if (!cds) {
      needsHuman = true;
      stopReason = 'Không đọc được cookie SPC_CDS — đăng nhập lại Seller Centre rồi thử lại.';
      break;
    }

    shopProgress.stepLabel = batchNum > 1 ? `Lập kế hoạch (đợt ${batchNum})` : 'Lập kế hoạch';
    emitProgress(`[${deps.target.label}] ${shopProgress.stepLabel}...`);

    const prep = await core.prepareAttachVideo({
      fetchJson: deps.io.fetchJson,
      cds,
      sleep: (ms) => sleep(ms, deps.signal),
      random: rng,
      cancelled: () => Boolean(deps.signal?.aborted),
      excludeIds: [...excludedIds],
      log: (line) => deps.onLog?.('info', 'video-plan', `[${deps.target.label}] ${line}`),
      progress: (p) => {
        if (p?.text) {
          emitProgress(`[${deps.target.label}] ${p.text}`);
        }
      },
      videoPlan: async (shopId, items) => {
        const res = await deps.sidecar.videoPlan({
          shopId,
          items,
          sourcePath: deps.sourcePath ?? null,
          sourceSheet: deps.sourceSheet ?? null
        });
        return {
          ok: res.ok,
          items: res.items,
          reason: res.error ?? undefined
        };
      },
      videoKnown: {
        get: async (shopId) => new Set(await deps.sidecar.videoKnownGet(shopId)),
        add: async (shopId, ids) => {
          await deps.sidecar.videoKnownAdd(shopId, [...ids]);
        }
      }
    });

    if (prep.cancelled || deps.signal?.aborted) {
      aborted = true;
      stopReason = stopReason ?? 'Đã dừng bởi người dùng';
      break;
    }

    if (!prep.ok || !prep.plan) {
      const errMsg = prep.error || 'Lập kế hoạch gắn video thất bại.';
      if (isHumanAuthError(errMsg)) {
        needsHuman = true;
        stopReason = errMsg;
      } else if (isRateLimitOrForbiddenError(errMsg)) {
        rejected = true;
        stopReason = errMsg;
      } else {
        planFailed = true;
        stopReason = errMsg;
      }
      deps.onLog?.(needsHuman || rejected ? 'warn' : 'error', 'video', `[${deps.target.label}] ${errMsg}`);
      break;
    }

    const plan = prep.plan;
    resolvedShopId = plan.shopId;
    resolvedShopName = plan.shopName || resolvedShopName;
    shopProgress.shopId = resolvedShopId;
    shopProgress.batchesRun += 1;

    const planSummary = core.summarizeVideoPlan(plan);
    remaining = planSummary.remaining;
    shopProgress.remaining = remaining;
    shopProgress.planned += plan.items.length;

    for (const sk of plan.skipped) {
      const k = `${sk.kind}:${sk.productId}`;
      if (!excludedIds.has(k) && !skippedPlanByKey.has(k)) {
        skippedPlanByKey.set(k, sk);
      }
    }
    shopProgress.skipped =
      skippedPlanByKey.size + allResults.filter((r) => r.status === 'skipped').length;

    deps.onLog?.('info', 'video', `[${deps.target.label}] ${planSummary.text}`);
    emitProgress(`[${deps.target.label}] Đợt ${shopProgress.batchesRun}: ${plan.items.length} SP cần gắn, còn ${remaining} SP.`);

    if (plan.items.length === 0) {
      break;
    }

    let batchAttached = 0;
    let batchFailed = 0;
    curBatchTotal = plan.items.length;

    for (let idx = 0; idx < plan.items.length; idx++) {
      if (deps.signal?.aborted) {
        aborted = true;
        stopReason = 'Đã dừng bởi người dùng';
        break;
      }

      const item = plan.items[idx];
      curProdIndex = idx + 1;
      curSku = item.sku;
      shopProgress.stepLabel = `Đợt ${shopProgress.batchesRun} · ${idx + 1}/${plan.items.length}`;

      const job: VideoJobItem = {
        productId: item.productId,
        sku: item.sku,
        name: item.name,
        kind: item.kind,
        itemIdGoc: item.itemIdGoc,
        bytes: item.bytes,
        durationSec: item.durationSec,
        shopId: plan.shopId
      };
      const jobIndex = allJobs.length;
      allJobs.push({ productId: job.productId, sku: job.sku, kind: job.kind });

      const stepRes = await attachVideoSingleProduct(
        {
          core,
          io: deps.io,
          prepareFile: deps.sidecar.videoPrepareFile,
          timings: deps.timings,
          sleep,
          now,
          signal: deps.signal,
          onLog: deps.onLog,
          onStep: (text) => emitProgress(`[${deps.target.label}] (${idx + 1}/${plan.items.length}) ${text}`)
        },
        job
      );

      excludedIds.add(`${job.kind}:${job.productId}`);
      allResults.push({
        index: jobIndex,
        productId: job.productId,
        sku: job.sku,
        kind: job.kind,
        status: stepRes.status,
        reason: stepRes.reason
      });

      if (stepRes.status === 'attached') {
        batchAttached += 1;
        shopProgress.attached += 1;
        consecutiveFails = 0;
        await deps.sidecar.videoKnownAdd(plan.shopId, [job.productId]).catch(() => undefined);
        deps.onLog?.('success', 'video', `[${deps.target.label}] Đã gắn video: ${job.sku} (#${job.productId})`);
      } else if (stepRes.status === 'skipped') {
        shopProgress.skipped =
          skippedPlanByKey.size + allResults.filter((r) => r.status === 'skipped').length;
        if (stepRes.confirmedHasVideo) {
          await deps.sidecar.videoKnownAdd(plan.shopId, [job.productId]).catch(() => undefined);
        }
        deps.onLog?.(
          'info',
          'video',
          `[${deps.target.label}] Bỏ qua ${job.sku}: ${stepRes.reason ?? 'không rõ'}`
        );
      } else {
        batchFailed += 1;
        shopProgress.failed += 1;
        consecutiveFails += 1;
        deps.onLog?.(
          'error',
          'video',
          `[${deps.target.label}] Lỗi ${job.sku}: ${stepRes.reason ?? 'không rõ'}`
        );
      }

      emitProgress(
        `[${deps.target.label}] Đợt ${shopProgress.batchesRun} · ${idx + 1}/${plan.items.length} (gắn ${shopProgress.attached}, lỗi ${shopProgress.failed}, bỏ qua ${shopProgress.skipped})`
      );

      if (stepRes.aborted || deps.signal?.aborted) {
        aborted = true;
        stopReason = stepRes.reason ?? 'Đã dừng bởi người dùng';
        break;
      }
      if (stepRes.needsHuman) {
        needsHuman = true;
        stopReason = stepRes.reason ?? 'Cần thao tác thủ công';
        break;
      }
      if (stepRes.shopChanged) {
        shopChanged = true;
        stopReason = stepRes.reason ?? 'Shop đã đổi giữa lượt';
        break;
      }
      if (stepRes.rateLimitedOrForbidden) {
        rejected = true;
        stopReason = stepRes.reason ?? 'Shopee giới hạn tần suất / từ chối (429/403)';
        break;
      }
      if (consecutiveFails >= core.VIDEO.maxConsecutiveFails) {
        stoppedByConsecutiveFails = true;
        stopReason = `${consecutiveFails} SP lỗi liên tiếp — dừng shop này`;
        break;
      }

      if (idx < plan.items.length - 1 && stepRes.status !== 'skipped') {
        const pauseMs = randomBetween(prodMin, prodMax, rng);
        if (pauseMs > 0) {
          emitProgress(
            `[${deps.target.label}] Nghỉ ${(pauseMs / 1000).toFixed(1)}s trước SP tiếp theo...`
          );
          await sleep(pauseMs, deps.signal);
        }
      }
    }

    const batchFinishedNormally =
      !aborted &&
      !needsHuman &&
      !shopChanged &&
      !rejected &&
      !stoppedByConsecutiveFails;

    const canChain =
      deps.autoChainBatches &&
      batchFinishedNormally &&
      remaining > 0 &&
      !(batchAttached === 0 && batchFailed >= 1) &&
      shopProgress.batchesRun < maxBatches;

    if (!canChain) {
      if (
        deps.autoChainBatches &&
        batchFinishedNormally &&
        remaining > 0 &&
        batchAttached === 0 &&
        batchFailed >= 1
      ) {
        deps.onLog?.(
          'warn',
          'video',
          `[${deps.target.label}] Ngừng nối đợt vì đợt ${shopProgress.batchesRun} gắn 0 SP và có ${batchFailed} lỗi.`
        );
      }
      break;
    }

    const batchPauseMs = randomBetween(batchMin, batchMax, rng);
    if (batchPauseMs > 0) {
      shopProgress.stepLabel = `Nghỉ giữa đợt (${Math.round(batchPauseMs / 1000)}s)`;
      emitProgress(
        `[${deps.target.label}] Nghỉ ${(batchPauseMs / 1000).toFixed(0)}s trước đợt ${shopProgress.batchesRun + 1} (còn ${remaining} SP)...`
      );
      await sleep(batchPauseMs, deps.signal);
      if (deps.signal?.aborted) {
        aborted = true;
        stopReason = 'Đã dừng bởi người dùng';
        break;
      }
    }
  }

  // Sync sau shop (khi không bị dừng / cần người / 429-403 / đổi shop / lỗi lập kế hoạch)
  let syncText: string | null = null;
  if (
    deps.syncAfterShop &&
    deps.syncShop &&
    !aborted &&
    !needsHuman &&
    !rejected &&
    !shopChanged &&
    !planFailed
  ) {
    shopProgress.stepLabel = 'Đồng bộ SP';
    emitProgress(`[${deps.target.label}] Đang đồng bộ lại SP sau gắn video...`);
    try {
      const syncRes = await deps.syncShop({
        shopId: resolvedShopId,
        pushToHub: deps.pushToHubAfterSync,
        signal: deps.signal
      });
      syncText = syncRes.message;
      if (syncRes.needsHuman) {
        needsHuman = true;
        stopReason = syncRes.message;
      }
    } catch (err) {
      syncText = `Lỗi đồng bộ sau gắn video: ${trunc((err as Error)?.message ?? err, 140)}`;
      deps.onLog?.('warn', 'video', `[${deps.target.label}] ${syncText}`);
    }
  }

  const skippedPlan = [...skippedPlanByKey.values()];
  const report = core.buildVideoReport({
    jobs: allJobs,
    results: allResults,
    skippedPlan,
    stopReason,
    interrupted: aborted ? stopReason ?? 'Đã dừng bởi người dùng' : null,
    batchCount: shopProgress.batchesRun,
    syncText
  });

  shopProgress.attached = report.attached;
  shopProgress.failed = report.failed;
  shopProgress.skipped = report.skipped;
  shopProgress.remaining = remaining;
  shopProgress.errorLines = [...report.errorLines];
  shopProgress.skippedLines = [...report.skippedLines];
  shopProgress.summary = report.text;

  if (rejected) {
    shopProgress.status = 'rejected';
    shopProgress.stepLabel = 'Bị từ chối (429/403)';
    await deps.sidecar
      .videoRoundMark({
        profileId: deps.profileId,
        rowKey: deps.target.rowKey,
        shopId: resolvedShopId,
        shopName: resolvedShopName,
        status: 'rejected',
        summary: report.text
      })
      .catch((err) => {
        deps.onLog?.(
          'warn',
          'video',
          `[${deps.target.label}] Không lưu được trạng thái round rejected: ${trunc((err as Error)?.message ?? err, 120)}`
        );
      });
  } else if (needsHuman) {
    shopProgress.status = 'failed';
    shopProgress.stepLabel = 'Cần thao tác';
  } else if (aborted) {
    shopProgress.status = 'failed';
    shopProgress.stepLabel = 'Đã dừng';
  } else if (planFailed || shopChanged || stoppedByConsecutiveFails) {
    shopProgress.status = 'failed';
    shopProgress.stepLabel = shopChanged ? 'Đổi shop' : stoppedByConsecutiveFails ? 'Dừng do 3 lỗi' : 'Lỗi';
  } else {
    shopProgress.status = 'done';
    shopProgress.stepLabel = 'Hoàn tất';
    await deps.sidecar
      .videoRoundMark({
        profileId: deps.profileId,
        rowKey: deps.target.rowKey,
        shopId: resolvedShopId,
        shopName: resolvedShopName,
        status: 'done',
        summary: report.text
      })
      .catch((err) => {
        deps.onLog?.(
          'warn',
          'video',
          `[${deps.target.label}] Không lưu được trạng thái round done: ${trunc((err as Error)?.message ?? err, 120)}`
        );
      });
  }

  emitProgress(`[${deps.target.label}] ${shopProgress.stepLabel}`);
  return {
    shopProgress: cloneShopProgress(shopProgress),
    needsHuman,
    aborted,
    rejected
  };
}

export interface ExecuteAttachVideoMultiShopDeps {
  core?: SellerSyncVideoCore;
  input: PmAttachVideoRunInput;
  runId?: string;
  openShop: (target: PmAttachVideoShopTargetInput) => Promise<FlowActionResult>;
  verifyShopId?: (
    tabId: string,
    expectedShopId: number
  ) => Promise<{ ok: boolean; shopId?: number; needsHuman?: boolean; error?: string }>;
  createPageIo: (tabId: string, target: PmAttachVideoShopTargetInput) => AttachVideoPageIo | null;
  sidecar: AttachVideoSidecar;
  syncShop?: (ctx: {
    target: PmAttachVideoShopTargetInput;
    tabId: string;
    shopId: number | null;
    pushToHub: boolean;
    signal?: AbortSignal;
  }) => Promise<{ ok: boolean; needsHuman?: boolean; message: string }>;
  closeOrReturnShop: (ctx: {
    target: PmAttachVideoShopTargetInput;
    tabId: string;
    sameTab: boolean;
    keepForHuman: boolean;
    signal?: AbortSignal;
  }) => Promise<void>;
  timings?: Partial<VideoTimings>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  random?: () => number;
  signal?: AbortSignal;
  onStatusChange?: (status: PmAttachVideoRunStatusDto) => void;
  onLog?: (level: LogLevel, source: string, message: string) => void;
}

function cloneRunStatus(status: PmAttachVideoRunStatusDto): PmAttachVideoRunStatusDto {
  return {
    ...status,
    shops: status.shops.map(cloneShopProgress),
    errorLines: [...status.errorLines],
    skippedLines: [...status.skippedLines]
  };
}

function buildMultiSummary(headline: string, shops: PmAttachVideoShopProgressDto[]): string {
  const lines = [headline];
  for (const s of shops) {
    const icon =
      s.status === 'done'
        ? '✓'
        : s.status === 'rejected'
          ? '⊘'
          : s.status === 'skipped'
            ? '○'
            : s.status === 'failed'
              ? '✗'
              : '·';
    const firstLine = (s.summary || s.stepLabel || s.status).split(/\r?\n/)[0];
    lines.push(`${icon} ${s.label}: ${firstLine}`);
  }
  return lines.join('\n');
}

export async function executeAttachVideoMultiShop(
  deps: ExecuteAttachVideoMultiShopDeps
): Promise<PmAttachVideoRunStatusDto> {
  const { input, signal, onStatusChange, onLog } = deps;
  const runId = deps.runId ?? randomUUID();

  const status: PmAttachVideoRunStatusDto = {
    ok: false,
    message: 'Đang khởi tạo...',
    running: true,
    runId,
    profileId: input.profileId,
    currentShopIndex: 0,
    totalShops: input.targets.length,
    currentProductIndex: 0,
    totalProductsInBatch: 0,
    currentProductSku: '',
    phaseText: 'Đang chuẩn bị luồng Gắn video...',
    needsHuman: false,
    completedShops: 0,
    rejectedShops: 0,
    failedShops: 0,
    totalAttached: 0,
    totalFailed: 0,
    totalSkipped: 0,
    shops: input.targets.map((t) => ({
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

  const emit = () => onStatusChange?.(cloneRunStatus(status));

  const finish = (
    ok: boolean,
    headline: string,
    extra: { needsHuman?: boolean } = {}
  ): PmAttachVideoRunStatusDto => {
    status.ok = ok;
    status.running = false;
    status.needsHuman = Boolean(extra.needsHuman);
    status.phaseText = headline;
    status.message = headline;
    status.summaryText = buildMultiSummary(headline, status.shops);
    emit();
    return cloneRunStatus(status);
  };

  if (input.targets.length === 0) {
    return finish(false, 'Chưa chọn shop nào để Gắn video.');
  }

  emit();

  let consecutiveRejectedShops = 0;
  const MAX_CONSECUTIVE_REJECTED_SHOPS = 3;
  const REJECTED_COOLDOWN_MS = 60_000;
  const sleep = deps.sleep ?? defaultSleepAbortable;

  for (let i = 0; i < input.targets.length; i++) {
    if (signal?.aborted) {
      return finish(
        false,
        `Đã dừng Gắn video sau ${status.completedShops} xong / ${status.rejectedShops} bị từ chối / ${status.failedShops} lỗi.`
      );
    }

    const target = input.targets[i];
    const shopRow = status.shops[i];
    status.currentShopIndex = i + 1;
    status.currentProductIndex = 0;
    status.totalProductsInBatch = 0;
    status.currentProductSku = '';
    shopRow.status = 'running';
    shopRow.stepLabel = 'Mở shop';
    status.phaseText = `[${i + 1}/${input.targets.length}] Đang mở shop ${target.label}...`;
    emit();

    const opened = await deps.openShop(target);
    if (signal?.aborted && !opened.needsHuman) {
      shopRow.status = 'failed';
      shopRow.stepLabel = 'Đã dừng';
      shopRow.summary = 'Đã dừng bởi người dùng.';
      return finish(
        false,
        `Đã dừng Gắn video sau ${status.completedShops} xong / ${status.rejectedShops} bị từ chối / ${status.failedShops} lỗi.`
      );
    }
    if (!opened.ok || !opened.tabId) {
      shopRow.status = 'failed';
      shopRow.stepLabel = opened.needsHuman ? 'Cần thao tác' : 'Lỗi';
      shopRow.summary = opened.message;
      status.failedShops += 1;
      if (opened.needsHuman) {
        return finish(false, opened.message, { needsHuman: true });
      }
      onLog?.('error', 'video', `[${target.label}] Không mở được shop: ${opened.message}`);
      emit();
      continue;
    }

    const tabId = opened.tabId;
    const sameTab = opened.sameTab === true;
    let keepForHuman = false;

    try {
      if (typeof target.shopId === 'number' && target.shopId > 0 && deps.verifyShopId) {
        shopRow.stepLabel = 'Kiểm tra shop';
        status.phaseText = `[${i + 1}/${input.targets.length}] Đang xác nhận shop #${target.shopId}...`;
        emit();
        const check = await deps.verifyShopId(tabId, target.shopId);
        if (!check.ok) {
          shopRow.status = 'failed';
          shopRow.stepLabel = check.needsHuman ? 'Cần thao tác' : 'Lỗi shop';
          shopRow.summary = check.error || `Không xác nhận được shop #${target.shopId}`;
          status.failedShops += 1;
          if (check.needsHuman) {
            keepForHuman = true;
            return finish(false, shopRow.summary, { needsHuman: true });
          }
          onLog?.('error', 'video', `[${target.label}] ${shopRow.summary}`);
          emit();
          continue;
        }
      }

      const io = deps.createPageIo(tabId, target);
      if (!io) {
        shopRow.status = 'failed';
        shopRow.stepLabel = 'Lỗi tab';
        shopRow.summary = 'Tab shop không tồn tại hoặc đã đóng.';
        status.failedShops += 1;
        emit();
        continue;
      }

      const shopRes = await runAttachVideoForShop({
        core: deps.core,
        profileId: input.profileId,
        target,
        sourcePath: input.sourcePath,
        sourceSheet: input.sourceSheet,
        autoChainBatches: input.autoChainBatches,
        maxBatchesPerShop: input.maxBatchesPerShop,
        syncAfterShop: input.syncAfterShop,
        pushToHubAfterSync: input.pushToHubAfterSync,
        pauseBetweenProductsMinMs: input.pauseBetweenProductsMinMs,
        pauseBetweenProductsMaxMs: input.pauseBetweenProductsMaxMs,
        pauseBetweenBatchesMinMs: input.pauseBetweenBatchesMinMs,
        pauseBetweenBatchesMaxMs: input.pauseBetweenBatchesMaxMs,
        io,
        sidecar: deps.sidecar,
        syncShop: deps.syncShop
          ? (ctx) =>
              deps.syncShop!({
                target,
                tabId,
                shopId: ctx.shopId,
                pushToHub: ctx.pushToHub,
                signal: ctx.signal
              })
          : undefined,
        timings: deps.timings,
        sleep: deps.sleep,
        now: deps.now,
        random: deps.random,
        signal,
        onLog,
        onProgress: (u) => {
          status.shops[i] = u.shopProgress;
          status.phaseText = u.phaseText;
          status.currentProductIndex = u.currentProductIndex;
          status.totalProductsInBatch = u.totalProductsInBatch;
          status.currentProductSku = u.currentProductSku;
          emit();
        }
      });

      status.shops[i] = shopRes.shopProgress;
      status.totalAttached += shopRes.shopProgress.attached;
      status.totalFailed += shopRes.shopProgress.failed;
      status.totalSkipped += shopRes.shopProgress.skipped;

      for (const line of shopRes.shopProgress.errorLines) {
        status.errorLines.push(`[${target.label}] ${line}`);
      }
      for (const line of shopRes.shopProgress.skippedLines) {
        status.skippedLines.push(`[${target.label}] ${line}`);
      }

      if (shopRes.rejected) {
        status.rejectedShops += 1;
        consecutiveRejectedShops += 1;
      } else {
        consecutiveRejectedShops = 0;
        if (shopRes.shopProgress.status === 'done') {
          status.completedShops += 1;
        } else {
          status.failedShops += 1;
        }
      }

      emit();

      if (shopRes.needsHuman) {
        keepForHuman = true;
        return finish(false, shopRes.shopProgress.summary || 'Cần thao tác thủ công.', {
          needsHuman: true
        });
      }
      if (shopRes.aborted || signal?.aborted) {
        return finish(
          false,
          `Đã dừng Gắn video sau ${status.completedShops} xong / ${status.rejectedShops} bị từ chối / ${status.failedShops} lỗi.`
        );
      }
      if (shopRes.rejected) {
        if (consecutiveRejectedShops >= MAX_CONSECUTIVE_REJECTED_SHOPS) {
          const stopMsg = `Dừng sớm Gắn video sau ${consecutiveRejectedShops} shop liên tiếp bị Shopee từ chối (HTTP 429/403).`;
          onLog?.('warn', 'video', stopMsg);
          return finish(false, stopMsg);
        }
        if (i < input.targets.length - 1) {
          onLog?.(
            'warn',
            'video',
            `[${target.label}] Bị từ chối (${consecutiveRejectedShops}/${MAX_CONSECUTIVE_REJECTED_SHOPS}) — nghỉ ${Math.round(REJECTED_COOLDOWN_MS / 1000)}s trước khi sang shop kế...`
          );
          status.phaseText = `Bị từ chối — nghỉ ${Math.round(REJECTED_COOLDOWN_MS / 1000)}s trước khi sang shop kế...`;
          emit();
          await sleep(REJECTED_COOLDOWN_MS, signal).catch(() => undefined);
          if (signal?.aborted) {
            return finish(
              false,
              `Đã dừng Gắn video sau ${status.completedShops} xong / ${status.rejectedShops} bị từ chối / ${status.failedShops} lỗi.`
            );
          }
        }
      }
    } finally {
      await deps
        .closeOrReturnShop({
          target,
          tabId,
          sameTab,
          keepForHuman,
          signal
        })
        .catch(() => undefined);
    }
  }

  const allOk = status.failedShops === 0 && status.rejectedShops === 0;
  const headline = `Hoàn tất Gắn video ${status.completedShops}/${input.targets.length} shop (gắn ${status.totalAttached}, lỗi ${status.totalFailed}, bỏ qua ${status.totalSkipped}${status.rejectedShops > 0 ? `, bị từ chối ${status.rejectedShops}` : ''}${status.failedShops > 0 ? `, lỗi shop ${status.failedShops}` : ''}).`;
  return finish(allOk, headline);
}

// ═════════════ Electron WebContents Adapter ═════════════

const SCRIPT_INSTALL_SAVE_WATCHER = `(() => {
  if (globalThis.__nstVideoSaveWatcher) return true;
  const PREFIX = "/api/";
  const SKIP = ["/get_", "/search_", "/check_"];
  const shouldWatch = (method, rawUrl) => {
    if (String(method || "GET").toUpperCase() !== "POST") return false;
    let pathname = "";
    try { pathname = new URL(String(rawUrl || ""), location.origin).pathname; } catch { return false; }
    if (!pathname.startsWith(PREFIX)) return false;
    if (SKIP.some((s) => pathname.includes(s))) return false;
    return pathname;
  };
  const extractProductId = (json) => {
    const raw = json && typeof json === "object"
      ? (json.data && typeof json.data === "object"
          ? (json.data.product_id ?? json.data.id ?? json.product_id)
          : json.product_id)
      : null;
    const n = typeof raw === "string" && /^\\d+$/.test(raw) ? Number(raw) : raw;
    return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : null;
  };
  const extractCode = (json) => {
    const c = json && typeof json === "object" ? json.code : null;
    return typeof c === "number" && Number.isInteger(c) ? c : null;
  };
  const state = {
    seq: 0,
    events: [],
    origFetch: window.fetch,
    origOpen: XMLHttpRequest.prototype.open,
    origSend: XMLHttpRequest.prototype.send
  };
  const push = (path, status, json) => {
    state.events.push({
      seq: ++state.seq,
      path,
      status: typeof status === "number" && Number.isInteger(status) ? status : null,
      code: extractCode(json),
      productId: extractProductId(json)
    });
    if (state.events.length > 100) state.events.shift();
  };
  window.fetch = function(input, init) {
    const url = typeof input === "string" ? input : (input instanceof URL ? input.href : (input && input.url) || "");
    const method = (init && init.method) || (input && typeof input === "object" && input.method) || "GET";
    const watchPath = shouldWatch(method, url);
    const p = state.origFetch.apply(this, arguments);
    if (!watchPath) return p;
    return p.then((res) => {
      try {
        res.clone().json().then((json) => push(watchPath, res.status, json)).catch(() => push(watchPath, res.status, null));
      } catch {
        push(watchPath, res.status, null);
      }
      return res;
    });
  };
  const xhrMeta = new WeakMap();
  XMLHttpRequest.prototype.open = function(method, url) {
    const watchPath = shouldWatch(method, url);
    if (watchPath) xhrMeta.set(this, watchPath);
    else xhrMeta.delete(this);
    return state.origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function() {
    const watchPath = xhrMeta.get(this);
    if (watchPath) {
      this.addEventListener("loadend", () => {
        let json = null;
        try {
          if (this.responseType === "json" && this.response && typeof this.response === "object") {
            json = this.response;
          } else if (typeof this.responseText === "string" && this.responseText.trim()) {
            json = JSON.parse(this.responseText);
          }
        } catch {
          json = null;
        }
        push(watchPath, this.status, json);
      }, { once: true });
    }
    return state.origSend.apply(this, arguments);
  };
  globalThis.__nstVideoSaveWatcher = state;
  return true;
})()`;

const SCRIPT_UNINSTALL_SAVE_WATCHER = `(() => {
  const state = globalThis.__nstVideoSaveWatcher;
  if (!state) return true;
  try { window.fetch = state.origFetch; } catch {}
  try { XMLHttpRequest.prototype.open = state.origOpen; } catch {}
  try { XMLHttpRequest.prototype.send = state.origSend; } catch {}
  delete globalThis.__nstVideoSaveWatcher;
  return true;
})()`;

const SCRIPT_CHECK_FILE_INPUT = `(() => {
  return Boolean(
    document.querySelector('.video-manager input[type=file][accept="video/mp4"]') ||
    document.querySelector('.video-manager input[type=file][accept*="video"]')
  );
})()`;

const SCRIPT_HAS_VIDEO = `(() => {
  const b = document.querySelector(".video-manager");
  if (!b) return false;
  if (b.querySelector(".video-duration") || b.querySelector("video")) return true;
  const txt = String(b.textContent || "").replace(/\\s+/g, " ").trim();
  return Boolean(b.querySelector("img")) && !txt.includes("Thêm video");
})()`;

const SCRIPT_FIND_EDIT_MODAL = `(() => {
  const visible = (el) => Boolean(el) && el.getClientRects().length > 0;
  const norm = (v) => String(v ?? "").replace(/\\s+/g, " ").trim();
  return [...document.querySelectorAll(".eds-modal")].some((m) => visible(m) && norm(m.textContent).includes("Chỉnh sửa Video"));
})()`;

const SCRIPT_CLICK_EDIT_MODAL_CONFIRM = `(() => {
  const visible = (el) => {
    if (!el || el.getClientRects().length === 0) return false;
    const r = el.getBoundingClientRect();
    if (!r || !(r.width > 0 && r.height > 0)) return false;
    for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
      const st = getComputedStyle(n);
      if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) return false;
    }
    return true;
  };
  const isDisabled = (b) =>
    !b ||
    Boolean(b.disabled) ||
    b.getAttribute("aria-disabled") === "true" ||
    b.getAttribute("disabled") !== null ||
    String(b.className || "").split(/\\s+/).some((c) => c === "disabled" || c === "eds-button--disabled");
  const norm = (v) => String(v ?? "").replace(/\\s+/g, " ").trim();
  const modal = [...document.querySelectorAll(".eds-modal")].find((m) => m.getClientRects().length > 0 && norm(m.textContent).includes("Chỉnh sửa Video"));
  if (!modal) return false;
  const match = (sel) => [...modal.querySelectorAll(sel)].find((b) => norm(b.textContent) === "Xác nhận" && visible(b) && !isDisabled(b));
  const btn = match("button.eds-button--primary") || match("button");
  if (!btn) return false;
  btn.click();
  return true;
})()`;

const SCRIPT_READ_PROCESSING_STATE = `(() => {
  const norm = (v) => String(v ?? "").replace(/\\s+/g, " ").trim();
  const visible = (el) => Boolean(el) && el.getClientRects().length > 0;
  const shown = (el, root) => {
    if (!visible(el)) return false;
    for (let n = el; n && n !== root; n = n.parentElement) {
      const st = getComputedStyle(n);
      if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) return false;
    }
    return true;
  };
  const block = document.querySelector(".video-manager");
  const durEl = document.querySelector(".video-manager .video-duration");
  const hasDuration = Boolean(durEl && norm(durEl.textContent));
  let busy = null;
  if (block) {
    const bText = norm(block.textContent);
    if (bText.includes("Đang xử lý")) {
      busy = 'chữ "Đang xử lý"';
    } else if (/\\d{1,3}\\s*%/.test(bText)) {
      busy = "chữ phần trăm";
    } else {
      const busySels = ['[class*="progress"]', '[class*="loading"]', '[class*="spinner"]', '[class*="overlay"]', '[class*="uploading"]'];
      for (const sel of busySels) {
        if ([...block.querySelectorAll(sel)].some((el) => shown(el, block))) {
          busy = "phần tử " + sel;
          break;
        }
      }
    }
  }
  const errSels = ['[class*="toast"][class*="error"]', '[class*="notification"][class*="error"]', '.video-manager [class*="error"]:not(.error-unactive)'];
  let uploadError = null;
  for (const sel of errSels) {
    for (const el of document.querySelectorAll(sel)) {
      const t = visible(el) ? norm(el.textContent) : "";
      if (!t || t.includes("Đang xử lý") || /^\\d{1,3}(?:[.,]\\d+)?\\s*%$/.test(t)) continue;
      uploadError = t.length > 200 ? t.slice(0, 200) : t;
      break;
    }
    if (uploadError) break;
  }
  return { hasDuration, busy, uploadError };
})()`;

const buildScriptUpdateButton = (click: boolean) => `(() => {
  const norm = (v) => String(v ?? "").replace(/\\s+/g, " ").trim();
  const visible = (el) => {
    if (!el || el.getClientRects().length === 0) return false;
    const r = el.getBoundingClientRect();
    if (!r || !(r.width > 0 && r.height > 0)) return false;
    for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
      const st = getComputedStyle(n);
      if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) return false;
    }
    return true;
  };
  const isDisabled = (b) =>
    !b ||
    Boolean(b.disabled) ||
    b.getAttribute("aria-disabled") === "true" ||
    b.getAttribute("disabled") !== null ||
    String(b.className || "").split(/\\s+/).some((c) => c === "disabled" || c === "eds-button--disabled");
  const inModal = (b) => Boolean(b && b.closest(".eds-modal, .eds-modal__box"));
  const bar = document.querySelector(".product-detail-button-container");
  if (!bar || !visible(bar)) return false;
  const btn = [...bar.querySelectorAll("button")].find((b) => {
    const txt = norm(b.textContent);
    return txt === "Cập nhật" && !/đấu\\s*giá/i.test(txt) && !inModal(b) && visible(b) && !isDisabled(b);
  });
  if (!btn) return false;
  if (${click ? 'true' : 'false'}) {
    btn.click();
  }
  return true;
})()`;

const SCRIPT_CLICK_SAVE_ONLY_MODAL_BUTTON = `(() => {
  const norm = (v) => String(v ?? "").replace(/\\s+/g, " ").trim();
  const visible = (el) => {
    if (!el || el.getClientRects().length === 0) return false;
    const r = el.getBoundingClientRect();
    if (!r || !(r.width > 0 && r.height > 0)) return false;
    for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
      const st = getComputedStyle(n);
      if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) return false;
    }
    return true;
  };
  const isDisabled = (b) =>
    !b ||
    Boolean(b.disabled) ||
    b.getAttribute("aria-disabled") === "true" ||
    b.getAttribute("disabled") !== null ||
    String(b.className || "").split(/\\s+/).some((c) => c === "disabled" || c === "eds-button--disabled");
  const uniq = [...new Set([...document.querySelectorAll(".eds-modal"), ...document.querySelectorAll(".eds-modal__box")])];
  const boxes = uniq.filter((m) => !uniq.some((c) => c !== m && m.contains(c)));
  for (let i = boxes.length - 1; i >= 0; i--) {
    const m = boxes[i];
    const txt = norm(m.textContent);
    if (txt.includes("Chỉnh sửa Video")) continue;
    const btns = [...m.querySelectorAll("button")];
    if (!visible(m) && !btns.some(visible)) continue;
    const isBidModal =
      Boolean(m.querySelector(".bid-confirm-content")) ||
      /đấu\\s*giá/i.test(txt) ||
      btns.some((b) => /^chỉ\\s+cập\\s+nhật\\b/i.test(norm(b.textContent)));
    if (!isBidModal) continue;
    const safeBtns = btns.filter((b) => {
      if (!visible(b) || isDisabled(b)) return false;
      const cls = String(b.className || "");
      if (cls.includes("eds-modal__close")) return false;
      const bt = norm(b.textContent);
      return Boolean(bt) && !/đấu\\s*giá|xóa|xoá|ẩn|hủy|huỷ|cancel|delete/i.test(bt);
    });
    const exact = safeBtns.find((b) => norm(b.textContent) === "Chỉ cập nhật giá gốc");
    const chosen = exact || safeBtns.find((b) => /^chỉ\\s+cập\\s+nhật\\b/i.test(norm(b.textContent)));
    if (chosen) {
      const label = norm(chosen.textContent) || "Chỉ cập nhật giá gốc";
      chosen.click();
      return label;
    }
  }
  return null;
})()`;

const SCRIPT_READ_ERROR_TEXT = `(() => {
  const norm = (v) => String(v ?? "").replace(/\\s+/g, " ").trim();
  const visible = (el) => Boolean(el) && el.getClientRects().length > 0;
  const errSels = ['[class*="toast"][class*="error"]', '[class*="notification"][class*="error"]', '.video-manager [class*="error"]:not(.error-unactive)'];
  for (const sel of errSels) {
    for (const el of document.querySelectorAll(sel)) {
      const t = visible(el) ? norm(el.textContent) : "";
      if (!t || t.includes("Đang xử lý") || /^\\d{1,3}(?:[.,]\\d+)?\\s*%$/.test(t)) continue;
      return t.length > 200 ? t.slice(0, 200) : t;
    }
  }
  return null;
})()`;

async function setVideoFileViaDebugger(wc: WebContents, filePath: string): Promise<boolean> {
  await ensureTrustedDebugger(wc);
  try {
    await wc.debugger.sendCommand('DOM.enable');
  } catch {
    // ignore
  }
  const selectors = [
    '.video-manager input[type=file][accept="video/mp4"]',
    '.video-manager input[type=file][accept*="video"]'
  ];

  const doc = (await wc.debugger.sendCommand('DOM.getDocument', {
    depth: -1,
    pierce: true
  })) as { root?: { nodeId?: number } };
  const rootId = doc?.root?.nodeId;
  if (rootId) {
    for (const selector of selectors) {
      const q = (await wc.debugger.sendCommand('DOM.querySelector', {
        nodeId: rootId,
        selector
      })) as { nodeId?: number };
      if (q?.nodeId) {
        await wc.debugger.sendCommand('DOM.setFileInputFiles', {
          nodeId: q.nodeId,
          files: [filePath]
        });
        return true;
      }
    }
  }

  // Fallback qua objectId phòng khi DOM tree bị thay đổi trong khung hình vừa rồi
  const evalRes = (await wc.debugger.sendCommand('Runtime.evaluate', {
    expression: `(function(){ return document.querySelector('.video-manager input[type=file][accept="video/mp4"]') || document.querySelector('.video-manager input[type=file][accept*="video"]'); })()`,
    returnByValue: false
  })) as { result?: { objectId?: string } };
  const objectId = evalRes?.result?.objectId;
  if (objectId) {
    try {
      await wc.debugger.sendCommand('DOM.setFileInputFiles', { objectId, files: [filePath] });
      return true;
    } finally {
      await wc.debugger.sendCommand('Runtime.releaseObject', { objectId }).catch(() => undefined);
    }
  }
  return false;
}

export function createWebContentsVideoPageIo(
  wc: WebContents,
  tabManager: TabManager,
  tabId: string,
  sessionManager: SessionManager,
  partitionKey: string
): AttachVideoPageIo {
  const exec = async <T>(script: string): Promise<T> => {
    if (wc.isDestroyed()) throw new Error('Tab đã đóng');
    return (await wc.executeJavaScript(script, true)) as T;
  };

  return {
    navigateTo: async (url, signal) => {
      if (wc.isDestroyed()) throw new Error('Tab đã đóng');
      await loadUrlSafe(wc, url, { timeoutMs: 25_000, signal });
      await tabManager.waitForTabFinishLoad(tabId, 25_000, signal).catch(() => undefined);
    },
    getUrl: () => (wc.isDestroyed() ? null : wc.getURL()),
    isDestroyed: () => wc.isDestroyed(),
    readCds: async () => {
      const fromJar = await sessionManager.readShopeeCookie(partitionKey, 'SPC_CDS');
      if (fromJar) return fromJar;
      if (wc.isDestroyed()) return null;
      return exec<string | null>(`(() => {
        const m = (document.cookie || "").match(/(?:^|;\\s*)SPC_CDS=([^;]*)/);
        if (!m) return null;
        try { return decodeURIComponent(m[1]); } catch { return m[1]; }
      })()`);
    },
    fetchJson: async (targetUrl: string) => {
      if (wc.isDestroyed()) throw new Error('Tab đã đóng');
      let parsed: URL;
      try {
        parsed = new URL(targetUrl);
      } catch {
        throw new Error('URL gọi Shopee không hợp lệ');
      }
      if (parsed.origin !== SHOPEE_ORIGIN) {
        throw new Error(`URL ngoài Seller Centre: ${parsed.origin}`);
      }
      const out = (await wc.executeJavaScript(
        `(async () => {
          try {
            const res = await window.fetch(${JSON.stringify(targetUrl)}, {
              method: "GET",
              credentials: "include",
              redirect: "manual",
              headers: {
                accept: "application/json, text/plain, */*",
                "caller-source": "local_pc",
                locale: "vi"
              }
            });
            if (res.type === "opaqueredirect") {
              return { ok: false, error: "Shopee chuyển hướng (cần đăng nhập hoặc xác minh)" };
            }
            if (res.status === 401) {
              return { ok: false, error: "HTTP 401 — cần đăng nhập lại Seller Centre" };
            }
            if (res.status === 429) {
              return { ok: false, error: "Shopee đang giới hạn tần suất (HTTP 429) — chờ vài phút rồi chạy lại phần còn lại" };
            }
            if (res.status === 403) {
              return { ok: false, error: "Shopee chặn lệnh (403) — thử F5 tab Seller Centre rồi chạy lại" };
            }
            if (!res.ok) {
              return { ok: false, error: "HTTP " + res.status };
            }
            return { ok: true, json: await res.json() };
          } catch (e) {
            return { ok: false, error: String(e && e.message ? e.message : e) };
          }
        })()`,
        true
      )) as { ok: true; json: unknown } | { ok: false; error: string };
      if (!out.ok) {
        throw new Error(out.error);
      }
      return out.json;
    },
    hasFileInput: () => exec<boolean>(SCRIPT_CHECK_FILE_INPUT).catch(() => false),
    hasVideoInDom: () => exec<boolean>(SCRIPT_HAS_VIDEO).catch(() => false),
    setFileViaCdp: (filePath) => setVideoFileViaDebugger(wc, filePath),
    installSaveWatcher: async () => {
      await exec<boolean>(SCRIPT_INSTALL_SAVE_WATCHER);
    },
    uninstallSaveWatcher: async () => {
      await exec<boolean>(SCRIPT_UNINSTALL_SAVE_WATCHER).catch(() => undefined);
    },
    markSaveWatcher: () =>
      exec<number>('globalThis.__nstVideoSaveWatcher ? globalThis.__nstVideoSaveWatcher.seq : 0'),
    getSaveEventsSince: (mark) =>
      exec<VideoSaveEvent[]>(
        `globalThis.__nstVideoSaveWatcher ? globalThis.__nstVideoSaveWatcher.events.filter((e) => e.seq > ${Number(mark) || 0}) : []`
      ).catch(() => []),
    findEditModal: () => exec<boolean>(SCRIPT_FIND_EDIT_MODAL).catch(() => false),
    clickEditModalConfirm: () => exec<boolean>(SCRIPT_CLICK_EDIT_MODAL_CONFIRM).catch(() => false),
    readProcessingState: () =>
      exec<VideoProcessingState>(SCRIPT_READ_PROCESSING_STATE).catch(() => ({
        hasDuration: false,
        busy: null,
        uploadError: null
      })),
    hasUpdateButton: () => exec<boolean>(buildScriptUpdateButton(false)).catch(() => false),
    clickUpdateButton: () => exec<boolean>(buildScriptUpdateButton(true)).catch(() => false),
    clickSaveOnlyModalButton: () =>
      exec<string | null>(SCRIPT_CLICK_SAVE_ONLY_MODAL_BUTTON).catch(() => null),
    readErrorText: () => exec<string | null>(SCRIPT_READ_ERROR_TEXT).catch(() => null),
    removeStagedFile: defaultRemoveStagedFile
  };
}

export interface RunAttachVideoMultiShopOptions {
  input: PmAttachVideoRunInput;
  sidecar: SidecarClient;
  sessionManager: SessionManager;
  tabManager: TabManager;
  profile: BrowserProfileDto;
  openShopFn: (rowKey: string) => Promise<FlowActionResult>;
  onStatusChange: (status: PmAttachVideoRunStatusDto) => void;
  onLog: (level: LogLevel, source: string, message: string) => void;
  onShopsChanged: (profileId: number) => void;
  signal: AbortSignal;
}

export async function runAttachVideoMultiShop(
  opts: RunAttachVideoMultiShopOptions
): Promise<PmAttachVideoRunStatusDto> {
  const {
    input,
    sidecar,
    sessionManager,
    tabManager,
    profile,
    openShopFn,
    onStatusChange,
    onLog,
    onShopsChanged,
    signal
  } = opts;

  return executeAttachVideoMultiShop({
    input,
    signal,
    onStatusChange,
    onLog,
    openShop: (target) => openShopFn(target.rowKey),
    verifyShopId: async (tabId, expectedShopId) => {
      const wc = tabManager.getWebContents(tabId);
      if (!wc || wc.isDestroyed()) {
        return { ok: false, error: 'Tab shop không tồn tại hoặc đã đóng.' };
      }
      const url = wc.getURL();
      const alert = classifyShopeeTabAlert(url);
      if (alert) {
        tabManager.activateTab(tabId);
        return { ok: false, needsHuman: true, error: alertMessage(alert) };
      }
      if (!isBanhangUrl(url)) {
        return { ok: false, error: `Tab không ở banhang.shopee.vn: ${url}` };
      }
      const info = await readShopInfoOnly(wc, sessionManager, profile.partitionKey, {
        expectedShopId,
        signal,
        onLog,
        logPrefix: `[${profile.name}] `
      });
      if (!info.ok) {
        const errText = info.error || `Không xác nhận được shop #${expectedShopId}`;
        const needsHuman = isHumanAuthError(errText);
        if (needsHuman) tabManager.activateTab(tabId);
        return { ok: false, shopId: info.shopId, needsHuman: needsHuman || undefined, error: errText };
      }
      return { ok: true, shopId: info.shopId };
    },
    createPageIo: (tabId) => {
      const wc = tabManager.getWebContents(tabId);
      if (!wc || wc.isDestroyed()) return null;
      return createWebContentsVideoPageIo(wc, tabManager, tabId, sessionManager, profile.partitionKey);
    },
    sidecar: {
      videoPlan: (params) => sidecar.pmVideoPlan(params),
      videoPrepareFile: (params) => sidecar.pmVideoPrepareFile(params),
      videoKnownGet: (shopId) => sidecar.pmVideoKnownGet(shopId),
      videoKnownAdd: (shopId, ids) => sidecar.pmVideoKnownAdd(shopId, ids),
      videoRoundMark: (params) => sidecar.pmVideoRoundMark(params)
    },
    syncShop: async ({ target, tabId, pushToHub, signal: s }) => {
      const res = await syncShopProductsReadOnly({
        sidecar,
        sessionManager,
        tabManager,
        profile,
        shopTabId: tabId,
        rowKey: target.rowKey,
        pushToHub,
        includeExtraLists: true,
        onLog,
        signal: s
      });
      if (res.needsHuman) tabManager.activateTab(tabId);
      onShopsChanged(profile.id);
      return {
        ok: res.ok,
        needsHuman: res.needsHuman,
        message: res.message
      };
    },
    closeOrReturnShop: async ({ tabId, sameTab, keepForHuman, signal: s }) => {
      await closeOrReturnShopTab({
        tabManager,
        profile,
        tabId,
        sameTab,
        keepForHuman,
        signal: s,
        returnUrl: getSellerReturnUrl(profile.loginType)
      });
    }
  });
}
