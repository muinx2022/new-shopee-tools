import { randomUUID } from 'node:crypto';
import type { WebContents } from 'electron';
import type {
  BrowserProfileDto,
  FlowActionResult,
  LogLevel,
  OrdersCheckRunInput,
  OrdersCheckRunStatusDto,
  OrdersCheckShopResultDto,
  OrdersCommitReturnCheckInput,
  OrdersCommitReturnCheckResultDto,
  OrdersDecideAddressStepInput,
  OrdersDecideAddressStepResultDto,
  OrdersDismissPickupAlertInput,
  OrdersDismissPickupAlertResultDto,
  OrdersEvalReturnPageInput,
  OrdersEvalReturnPageResultDto,
  OrdersGetReturnCheckStateInput,
  OrdersGsheetPushResultDto,
  OrdersLeaseHeartbeatResultDto,
  OrdersLeaseReleaseResultDto,
  OrdersLeaseReserveResultDto,
  OrdersListMissingSlipsInput,
  OrdersMissingSlipsResultDto,
  OrdersPersistSyncInput,
  OrdersPersistSyncResultDto,
  OrdersPrepareFinalsInput,
  OrdersPrepareFinalsResultDto,
  OrdersProfileSettingsDto,
  OrdersPullGsheetConfigResultDto,
  OrdersPushToGsheetInput,
  OrdersRecordPickupAlertInput,
  OrdersRecordPickupAlertResultDto,
  OrdersRecordPreparedOrderInput,
  OrdersRecordPreparedResultDto,
  OrdersReportShopVisitInput,
  OrdersReportShopVisitResultDto,
  OrdersReturnCheckStateDto,
  OrdersReturnRowRawInput,
  OrdersReturnSotLyDo,
  OrdersSaveSlipPdfInput,
  OrdersSaveSlipResultDto,
  OrdersSyncedInput,
  OrdersSyncedItemInput,
  OrdersSyncPickupAlertsResultDto
} from '@new-shopee-tools/shared-contracts';
import type { SessionManager } from '../session-manager';
import type { SidecarClient } from '../sidecar-client';
import { classifyShopeeTabAlert, isBanhangUrl } from '../shopee-url-classifier';
import type { TabManager } from '../tab-manager';
import { trustedClick } from '../trusted-input';
import { execPageFn, pageLocateByText, type Point } from './page-scripts';
import {
  MAX_ORDER_FINALS,
  MAX_ORDER_PAGES,
  MAX_ORDER_PRODUCTS,
  MAX_PREPARE_PER_SHOP,
  MAX_REDOWNLOAD_PER_SHOP,
  MAX_RETURN_HEAD_HTML,
  MAX_RETURN_PAGES,
  MAX_RETURN_ROWS,
  NGHI_DO_LAI_PAGER_MS,
  ORDER_DETAIL_PREFIX,
  ORDERS_URL,
  RETURN_TAB_RE,
  RETURNS_URL,
  SO_LAN_BAM_LAI_PAGER,
  SORT_MENU_MARK_RE,
  SORT_NEWEST_RE,
  pageChanDoanPagerTraHang,
  pageChanDoanSapXep,
  pageChanDoanTabTraHang,
  pageChanDoanTraHang,
  pageChanDoanUocTinh,
  pageConLopPhuChan,
  pageDemMenuHien,
  pageFindNextPage,
  pageListSignature,
  pageLocateBlockingModalButton,
  pageLocateBlockingModalCheckbox,
  pageLocateReturnCaseTab,
  pageLocateReturnTab,
  pageLocateSortButton,
  pageLocateSortOption,
  pageOrderCount,
  pageReadFinalAmount,
  pageReadOrderProducts,
  pageReturnListSignature,
  pageReturnRowCount,
  pageReturnSummaryText,
  pageScanOrders,
  pageScanReturnRows,
  timNutTrangSau,
  trangThaiTruocBamLai,
  type DropdownMenuCounts,
  type FinalAmountDiag,
  type ModalActionTarget,
  type RawScrapedOrder,
  type RawScrapedProduct,
  type RawScrapedReturnRow,
  type ReturnCaseTabResult,
  type SortButtonLocation
} from './orders-page-scripts';
import { readShopInfoOnly } from './seller-sync-runner';
import {
  createWebContentsPrepareTabOps,
  prepareOneOrder,
  redownloadSlipForOrder,
  setPickupAddressForShop,
  setPickupAddressToOther,
  type OrdersPrepareTabOps,
  type OrdersPrepareTimings
} from './orders-prepare-flow';

const PORTAL_SHOP_URL = 'https://banhang.shopee.vn/portal/shop';
const TRAN_MODAL_CHAN = 6;
const TRAN_O_TICK_MODAL = 3;
const SO_LAN_MO_SAP_XEP = 3;

export interface OrdersCheckTimings {
  pageLoadTimeoutMs: number;
  ordersStableTimeoutMs: number;
  ordersStablePollMs: number;
  pagerRetryDelayMs: number;
  listChangeTimeoutMs: number;
  listChangePollMs: number;
  betweenPagesDelayMs: number;
  finalAmountPollTimeoutMs: number;
  finalAmountPollMs: number;
  overlayWaitTimeoutMs: number;
  overlayPollMs: number;
  returnTabLocateTimeoutMs: number;
  returnUrlWaitTimeoutMs: number;
  returnSummaryTimeoutMs: number;
  returnCaseTabTimeoutMs: number;
  returnCaseTabChangeTimeoutMs: number;
  returnSortTimeoutMs: number;
  returnSortMenuWaitMs: number;
  returnSortRetryGapMs: number;
  returnSortSettleMs: number;
  returnRowsTimeoutMs: number;
  betweenShopsDelayMs: number;
  leaseHeartbeatMs?: number;
}

export const DEFAULT_ORDERS_CHECK_TIMINGS: Readonly<OrdersCheckTimings> = Object.freeze({
  pageLoadTimeoutMs: 20_000,
  ordersStableTimeoutMs: 15_000,
  ordersStablePollMs: 500,
  pagerRetryDelayMs: NGHI_DO_LAI_PAGER_MS,
  listChangeTimeoutMs: 10_000,
  listChangePollMs: 300,
  betweenPagesDelayMs: 1_000,
  finalAmountPollTimeoutMs: 15_000,
  finalAmountPollMs: 500,
  overlayWaitTimeoutMs: 3_000,
  overlayPollMs: 200,
  returnTabLocateTimeoutMs: 8_000,
  returnUrlWaitTimeoutMs: 6_000,
  returnSummaryTimeoutMs: 20_000,
  returnCaseTabTimeoutMs: 6_000,
  returnCaseTabChangeTimeoutMs: 8_000,
  returnSortTimeoutMs: 35_000,
  returnSortMenuWaitMs: 4_000,
  returnSortRetryGapMs: 700,
  returnSortSettleMs: 1_500,
  returnRowsTimeoutMs: 8_000,
  betweenShopsDelayMs: 1_500,
  leaseHeartbeatMs: 30_000
});

export interface OrdersCheckTabOps {
  isDestroyed: () => boolean;
  getUrl: () => string;
  loadUrl: (url: string, timeoutMs: number, signal?: AbortSignal) => Promise<void>;
  trustedClick: (x: number, y: number) => Promise<void>;
  readOrderCount: () => Promise<number>;
  readListSignature: () => Promise<string>;
  locateText: (selectors: string[], reSrc: string) => Promise<Point | null>;
  scanOrders: () => Promise<RawScrapedOrder[]>;
  findNextPage: () => Promise<Point | null>;
  locateBlockingModalCheckbox: (exceptTitleReSrc?: string) => Promise<ModalActionTarget | null>;
  locateBlockingModalButton: (exceptTitleReSrc?: string) => Promise<ModalActionTarget | null>;
  checkOverlay: (x?: number | null, y?: number | null) => Promise<string>;
  locateReturnTab: () => Promise<Point | null>;
  locateReturnCaseTab: (reSrc: string) => Promise<ReturnCaseTabResult | null>;
  readReturnSummaryText: () => Promise<string>;
  readReturnRowCount: () => Promise<number>;
  readReturnListSignature: () => Promise<string>;
  countDropdownMenus: (reSrc: string) => Promise<DropdownMenuCounts>;
  locateSortButton: (idx: number) => Promise<SortButtonLocation | null>;
  locateSortOption: (reSrc: string) => Promise<Point | null>;
  scanReturnRows: (maxRows: number, maxHtml: number) => Promise<RawScrapedReturnRow[]>;
  diagnoseReturnTab?: () => Promise<string>;
  diagnoseSort?: () => Promise<string>;
  diagnosePager?: () => Promise<string | null>;
  diagnoseReturnPage?: () => Promise<unknown>;
}

export interface OrdersDetailTabOps {
  getUrl: () => string;
  waitFinishLoad: (timeoutMs: number, signal?: AbortSignal) => Promise<void>;
  loadUrl: (url: string, timeoutMs: number, signal?: AbortSignal) => Promise<void>;
  readFinalAmount: () => Promise<string>;
  diagnoseFinalAmount: () => Promise<FinalAmountDiag>;
  readOrderProducts: (maxItems: number) => Promise<RawScrapedProduct[]>;
  close: () => Promise<void>;
}

export interface OrdersCheckSidecarOps {
  prepareFinals: (input: OrdersPrepareFinalsInput) => Promise<OrdersPrepareFinalsResultDto>;
  persistSync: (input: OrdersPersistSyncInput) => Promise<OrdersPersistSyncResultDto>;
  getReturnCheckState: (input: OrdersGetReturnCheckStateInput) => Promise<OrdersReturnCheckStateDto>;
  evalReturnPage: (input: OrdersEvalReturnPageInput) => Promise<OrdersEvalReturnPageResultDto>;
  commitReturnCheck: (input: OrdersCommitReturnCheckInput) => Promise<OrdersCommitReturnCheckResultDto>;
  reportShopVisit: (input: OrdersReportShopVisitInput) => Promise<OrdersReportShopVisitResultDto>;
  // O2 + O3 optional RPCs (keeping O1 mocks backward-compatible)
  getProfileSettings?: (profileId: number) => Promise<OrdersProfileSettingsDto>;
  decideAddressStep?: (
    input: OrdersDecideAddressStepInput
  ) => Promise<OrdersDecideAddressStepResultDto>;
  recordPickupAlert?: (
    input: OrdersRecordPickupAlertInput
  ) => Promise<OrdersRecordPickupAlertResultDto>;
  dismissPickupAlert?: (
    input: OrdersDismissPickupAlertInput
  ) => Promise<OrdersDismissPickupAlertResultDto>;
  recordPreparedOrder?: (
    input: OrdersRecordPreparedOrderInput
  ) => Promise<OrdersRecordPreparedResultDto>;
  listMissingSlips?: (input: OrdersListMissingSlipsInput) => Promise<OrdersMissingSlipsResultDto>;
  saveSlipPdf?: (input: OrdersSaveSlipPdfInput) => Promise<OrdersSaveSlipResultDto>;
  // O4 optional RPCs (keeping O1-O3 mocks backward-compatible)
  pullGsheetConfigFromHub?: () => Promise<OrdersPullGsheetConfigResultDto>;
  pushToGsheet?: (input: OrdersPushToGsheetInput) => Promise<OrdersGsheetPushResultDto>;
  syncPickupAlerts?: (input: { profileId: number }) => Promise<OrdersSyncPickupAlertsResultDto>;
  leaseReserve?: (input: { profileId: number }) => Promise<OrdersLeaseReserveResultDto>;
  leaseHeartbeat?: (input: { profileId: number }) => Promise<OrdersLeaseHeartbeatResultDto>;
  leaseRelease?: (input: { profileId: number }) => Promise<OrdersLeaseReleaseResultDto>;
}

export interface OrdersCheckDeps {
  openShop: (rowKey: string, signal?: AbortSignal) => Promise<FlowActionResult>;
  createTabOps: (tabId: string) => OrdersCheckTabOps | null;
  prepareOps?: (tabId: string) => OrdersPrepareTabOps | null;
  openBackgroundDetailTab: (url: string) => Promise<{ tabId: string; ops: OrdersDetailTabOps }>;
  verifyShopInfo?: (
    tabId: string,
    expectedShopId?: number | null
  ) => Promise<{ ok: boolean; shopId?: number | null; shopName?: string | null; needsHuman?: boolean; error?: string }>;
  closeOrReturnShop?: (params: {
    tabId: string;
    sameTab: boolean;
    keepForHuman: boolean;
    signal?: AbortSignal;
  }) => Promise<void>;
  activateTab?: (tabId: string) => void;
  sidecar: OrdersCheckSidecarOps;
  onLog?: (level: LogLevel, source: string, message: string) => void;
  onStatusChange?: (status: OrdersCheckRunStatusDto) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  timings?: Partial<OrdersCheckTimings>;
  prepareTimings?: Partial<OrdersPrepareTimings>;
}

export interface OrdersShopTarget {
  rowKey: string;
  shopId?: number | null;
  shopName?: string | null;
  shopLogin?: string | null;
}

export interface RunCheckOrdersForShopParams {
  profileId: number;
  target: OrdersShopTarget;
  tabId: string;
  onlyNewPrepare?: boolean;
  readFinals?: boolean;
  maxFinals?: number;
  maxPages?: number;
  checkReturns?: boolean;
  reportVisit?: boolean;
  prepareOrders?: boolean;
  pickupProvince?: string | null;
  invoiceDir?: string | null;
  redownloadMissingSlips?: boolean;
  pushToGsheet?: boolean;
  signal?: AbortSignal;
}

export interface RunCheckOrdersForShopOutcome extends OrdersCheckShopResultDto {
  needsHuman?: boolean;
  aborted?: boolean;
}

export function createIdleOrdersCheckStatus(): OrdersCheckRunStatusDto {
  return {
    running: false,
    runId: null,
    profileId: null,
    phaseText: 'Sẵn sàng',
    message: 'Sẵn sàng',
    currentShopIndex: 0,
    totalShops: 0,
    currentShopName: null,
    results: [],
    startedAt: null,
    finishedAt: null,
    error: null
  };
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Đã dừng bởi người dùng'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Đã dừng bởi người dùng'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function safeParseJsonArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export function parseReturnSummaryCount(title: string | null | undefined): number | null {
  if (!title || !title.trim()) return null;
  let i = 0;
  while (i < title.length && (title[i] < '0' || title[i] > '9')) i++;
  if (i >= title.length) return null;
  let digits = '';
  while (i < title.length) {
    const ch = title[i];
    if (ch >= '0' && ch <= '9') {
      digits += ch;
      i++;
      continue;
    }
    if ((ch === '.' || ch === ',') && i + 1 < title.length && title[i + 1] >= '0' && title[i + 1] <= '9') {
      i++;
      continue;
    }
    break;
  }
  if (!digits) return null;
  const n = Number.parseInt(digits, 10);
  return Number.isSafeInteger(n) ? n : null;
}

function parseQty(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const m = raw.replace(/[.,\s]/g, '').match(/\d+/);
  if (!m) return null;
  const n = Number.parseInt(m[0], 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function mapScrapedOrderToInput(
  raw: RawScrapedOrder,
  detailFinalText?: string | null,
  detailProducts?: RawScrapedProduct[] | null
): OrdersSyncedInput {
  let items: OrdersSyncedItemInput[];
  if (detailProducts && detailProducts.length > 0) {
    items = detailProducts.map((p) => ({
      name: p.ten || null,
      sku: p.sku || null,
      phanLoai: p.phanLoai || null,
      price: null,
      priceText: p.donGia || null,
      qty: parseQty(p.soLuong),
      imageUrl: p.anh || null
    }));
  } else {
    items = (raw.items || []).map((it) => ({
      name: it.name || null,
      sku: null,
      phanLoai: it.variation || null,
      price: null,
      priceText: null,
      qty: parseQty(it.amount),
      imageUrl: it.image || null
    }));
  }

  const rawTextParts = [raw.status, raw.statusDesc, raw.payment, raw.channel, raw.carrier].filter(Boolean);
  return {
    orderSn: raw.orderSn,
    shopeeOrderId: raw.shopeeOrderId || null,
    status: raw.status || null,
    statusDescription: raw.statusDesc || null,
    cancelReason: raw.cancelReason || null,
    shippingCarrier: raw.carrier || raw.channel || null,
    trackingNumber: raw.tracking || null,
    buyerName: raw.buyer || null,
    totalAmount: null,
    totalAmountText: raw.totalText || null,
    shipByDate: null,
    shipByDateText: null,
    finalAmount: null,
    finalAmountText: detailFinalText?.trim() ? detailFinalText.trim() : null,
    items,
    itemsJson: JSON.stringify(items),
    rawText: rawTextParts.length > 0 ? rawTextParts.join(' | ') : null
  };
}

export function mapScrapedReturnRowToInput(raw: RawScrapedReturnRow): OrdersReturnRowRawInput {
  return {
    returnCode: raw.returnCode || null,
    orderSn: raw.orderSn || null,
    status: raw.status || null,
    buyerName: raw.buyerName || null,
    reason: raw.reason || null,
    rawText: raw.headHtml || null,
    headHtml: raw.headHtml || null,
    laTraHang: typeof raw.laTraHang === 'boolean' ? raw.laTraHang : null,
    shopeeOrderId: raw.shopeeOrderId || null,
    shopeeReturnId: raw.shopeeReturnId || null,
    dateText: raw.dateText || null
  };
}

function alertMessage(alert: 'verify' | 'login'): string {
  return alert === 'verify'
    ? 'Phát hiện trang xác minh (/verify) — tạm dừng để người dùng xử lý.'
    : 'Phát hiện trang đăng nhập — tạm dừng để người dùng đăng nhập.';
}

function resolveTimings(overrides?: Partial<OrdersCheckTimings>): OrdersCheckTimings {
  return { ...DEFAULT_ORDERS_CHECK_TIMINGS, ...(overrides ?? {}) };
}

async function waitOrdersStable(
  ops: OrdersCheckTabOps,
  timings: OrdersCheckTimings,
  now: () => number,
  sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>,
  signal?: AbortSignal
): Promise<void> {
  const dl = now() + timings.ordersStableTimeoutMs;
  let last = -1;
  let stable = 0;
  while (now() < dl) {
    if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
    let c = 0;
    try {
      c = (await ops.readOrderCount()) || 0;
    } catch {
      c = 0;
    }
    if (c === last) {
      stable++;
      if (stable >= 2 && c > 0) return;
      if (stable >= 3) return;
    } else {
      stable = 0;
      last = c;
    }
    await sleepFn(timings.ordersStablePollMs, signal);
  }
}

async function waitListChanged(
  readSignature: () => Promise<string>,
  before: string,
  timeoutMs: number,
  pollMs: number,
  now: () => number,
  sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>,
  signal?: AbortSignal
): Promise<boolean> {
  const dl = now() + timeoutMs;
  while (now() < dl) {
    if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
    await sleepFn(pollMs, signal);
    let sig = '';
    try {
      sig = (await readSignature()) || '';
    } catch {
      sig = '';
    }
    if (sig.indexOf('0|') === 0) continue;
    if (sig && sig !== before) return true;
  }
  return false;
}

async function waitOverlayClear(
  ops: OrdersCheckTabOps,
  timings: OrdersCheckTimings,
  now: () => number,
  sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>,
  x?: number | null,
  y?: number | null,
  signal?: AbortSignal
): Promise<string> {
  const dl = now() + timings.overlayWaitTimeoutMs;
  let remaining = '';
  while (now() < dl) {
    if (signal?.aborted) break;
    try {
      remaining = (await ops.checkOverlay(x ?? null, y ?? null)) || '';
    } catch {
      remaining = '';
    }
    if (!remaining) return '';
    await sleepFn(timings.overlayPollMs, signal);
  }
  return remaining;
}

export async function dismissBlockingModals(
  ops: OrdersCheckTabOps,
  opts: {
    timings: OrdersCheckTimings;
    now: () => number;
    sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
    onLog?: (level: LogLevel, source: string, message: string) => void;
    logPrefix: string;
    exceptTitleReSrc?: string;
    signal?: AbortSignal;
  }
): Promise<number> {
  const exceptTitleReSrc = opts.exceptTitleReSrc ?? '';
  let closed = 0;
  try {
    for (let i = 0; i < TRAN_MODAL_CHAN; i++) {
      if (opts.signal?.aborted) break;
      let ticked = 0;
      let lastCb: ModalActionTarget | null = null;
      for (let k = 0; k < TRAN_O_TICK_MODAL; k++) {
        const cb = await ops.locateBlockingModalCheckbox(exceptTitleReSrc);
        if (!cb) break;
        lastCb = cb;
        await ops.trustedClick(cb.x, cb.y);
        await opts.sleepFn(400, opts.signal);
        ticked++;
      }
      if (ticked > 0) {
        opts.onLog?.(
          'info',
          'orders',
          `${opts.logPrefix}Modal "${lastCb?.title || '(không tiêu đề)'}": đã tick ${ticked} ô xác nhận.`
        );
      }

      const btn = await ops.locateBlockingModalButton(exceptTitleReSrc);
      if (!btn) break;
      await ops.trustedClick(btn.x, btn.y);
      const overlayLeft = await waitOverlayClear(ops, opts.timings, opts.now, opts.sleepFn, null, null, opts.signal);
      if (overlayLeft) {
        opts.onLog?.('warn', 'orders', `${opts.logPrefix}Sau khi đóng modal vẫn còn lớp phủ: ${overlayLeft}`);
      }
      const stillOpen = await ops.locateBlockingModalButton(exceptTitleReSrc);
      if (stillOpen && stillOpen.title === btn.title) {
        opts.onLog?.(
          'warn',
          'orders',
          `${opts.logPrefix}Modal "${btn.title || '(không tiêu đề)'}" không đóng được bằng "${btn.label}".`
        );
        break;
      }
      closed++;
      opts.onLog?.(
        'info',
        'orders',
        `${opts.logPrefix}Đã đóng modal/tour "${btn.title || '(không tiêu đề)'}" bằng "${btn.label}".`
      );
      if (!stillOpen) break;
    }
  } catch (err) {
    if (opts.signal?.aborted) return closed;
    opts.onLog?.(
      'warn',
      'orders',
      `${opts.logPrefix}Dọn modal chắn lỗi (bỏ qua): ${err instanceof Error ? err.message : String(err)}`
    );
  }
  return closed;
}

async function reportVisitBestEffort(
  deps: OrdersCheckDeps,
  target: OrdersShopTarget,
  ok: boolean,
  message: string,
  now: () => number
): Promise<void> {
  try {
    await deps.sidecar.reportShopVisit({
      shopId: target.shopId ?? null,
      shopRowKey: target.rowKey,
      shopName: target.shopName ?? null,
      shopLogin: target.shopLogin ?? null,
      visitedAt: new Date(now()).toISOString(),
      ok,
      message
    });
  } catch (err) {
    deps.onLog?.(
      'warn',
      'orders',
      `[${target.shopName || target.rowKey}] Không báo được lượt ghé shop: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

function normNoAccent(s: string | null | undefined): string {
  const nf = (s || '').replace(/\s+/g, ' ').trim().toLowerCase().normalize('NFD');
  let out = '';
  for (const ch of nf) {
    const c = ch.charCodeAt(0);
    if (c >= 0x300 && c <= 0x36f) continue;
    out += ch === 'đ' ? 'd' : ch;
  }
  return out;
}

function countToShipOrders(rows: RawScrapedOrder[]): number {
  let count = 0;
  for (const r of rows) {
    const st = normNoAccent(r.status);
    if (
      (st.includes('cho lay hang') || st.includes('chuan bi hang')) &&
      !(r.tracking || '').trim()
    ) {
      count++;
    }
  }
  return count;
}

export async function runCheckOrdersForShop(
  params: RunCheckOrdersForShopParams,
  deps: OrdersCheckDeps
): Promise<RunCheckOrdersForShopOutcome> {
  const timings = resolveTimings(deps.timings);
  const now = deps.now ?? (() => Date.now());
  const sleepFn = deps.sleep ?? defaultSleep;
  const { target, tabId, signal } = params;
  const label = target.shopName || target.shopLogin || target.rowKey;
  const logPrefix = `[${label}] `;
  const onlyNewPrepare = params.onlyNewPrepare !== false;
  const readFinals = params.readFinals !== false;
  const maxPages = Math.min(Math.max(1, params.maxPages ?? MAX_ORDER_PAGES), MAX_ORDER_PAGES);
  const maxFinals = Math.min(Math.max(1, params.maxFinals ?? MAX_ORDER_FINALS), MAX_ORDER_FINALS);
  const checkReturns = params.checkReturns !== false;
  const reportVisit = params.reportVisit !== false;

  const result: RunCheckOrdersForShopOutcome = {
    rowKey: target.rowKey,
    shopId: target.shopId ?? null,
    shopName: target.shopName ?? null,
    shopLogin: target.shopLogin ?? null,
    ok: false,
    error: null,
    scannedCount: 0,
    insertedCount: 0,
    updatedCount: 0,
    finalsRead: 0,
    finalsTarget: 0,
    returnStatus: null,
    returnInserted: 0,
    returnConSot: false,
    pickupAddressStatus: null,
    preparedCount: 0,
    slipsSavedCount: 0,
    prepareBlocked: false,
    missingSlipsRedownloaded: 0,
    missingSlipsRemaining: 0,
    gsheetSent: 0,
    gsheetAdded: 0,
    gsheetErrors: 0,
    warnings: []
  };

  const ops = deps.createTabOps(tabId);
  if (!ops || ops.isDestroyed()) {
    result.error = 'Tab shop không tồn tại hoặc đã đóng.';
    return result;
  }

  try {
    // 1) Điều hướng tới /portal/sale/order và kiểm tra verify/login
    await ops.loadUrl(ORDERS_URL, timings.pageLoadTimeoutMs, signal);
    const alert = classifyShopeeTabAlert(ops.getUrl());
    if (alert) {
      deps.activateTab?.(tabId);
      result.needsHuman = true;
      result.error = alertMessage(alert);
      return result;
    }

    await waitOrdersStable(ops, timings, now, sleepFn, signal);

    // Chuyển sang tab "Tất cả" (best-effort)
    const allTab = await ops.locateText(["[role='tab']", '.eds-tabs__nav-tab', 'a', 'div', 'span'], '^tat ca$');
    if (allTab) {
      await ops.trustedClick(allTab.x, allTab.y);
      await sleepFn(timings.betweenPagesDelayMs, signal);
      await waitOrdersStable(ops, timings, now, sleepFn, signal);
    }

    // 2) Quét danh sách đơn có phân trang an toàn
    const rawOrders: RawScrapedOrder[] = [];
    const seenOrderSns = new Set<string>();
    let pageNo = 0;

    while (pageNo < maxPages) {
      if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
      pageNo++;
      await waitOrdersStable(ops, timings, now, sleepFn, signal);
      const pageRows = await ops.scanOrders().catch(() => [] as RawScrapedOrder[]);
      for (const o of pageRows) {
        const sn = o?.orderSn?.trim() || '';
        if (sn && !seenOrderSns.has(sn)) {
          seenOrderSns.add(sn);
          rawOrders.push(o);
        }
      }

      if (pageNo >= maxPages) break;
      const sigBefore = await ops.readListSignature().catch(() => '');
      const next = await timNutTrangSau(
        () => ops.findNextPage(),
        (ms) => sleepFn(ms, signal),
        timings.pagerRetryDelayMs
      );
      if (!next) break;

      await ops.trustedClick(next.x, next.y);
      let changed = await waitListChanged(
        () => ops.readListSignature(),
        sigBefore,
        timings.listChangeTimeoutMs,
        timings.listChangePollMs,
        now,
        sleepFn,
        signal
      );

      for (let retry = 0; !changed && retry < SO_LAN_BAM_LAI_PAGER; retry++) {
        const tt = await trangThaiTruocBamLai(() => ops.readListSignature(), sigBefore);
        if (tt === 'doi') {
          changed = true;
          break;
        }
        if (tt === 'dangTai') {
          changed = await waitListChanged(
            () => ops.readListSignature(),
            sigBefore,
            timings.listChangeTimeoutMs,
            timings.listChangePollMs,
            now,
            sleepFn,
            signal
          );
          break;
        }
        const retryBtn = await timNutTrangSau(
          () => ops.findNextPage(),
          (ms) => sleepFn(ms, signal),
          timings.pagerRetryDelayMs
        );
        if (!retryBtn) break;
        await ops.trustedClick(retryBtn.x, retryBtn.y);
        changed = await waitListChanged(
          () => ops.readListSignature(),
          sigBefore,
          timings.listChangeTimeoutMs,
          timings.listChangePollMs,
          now,
          sleepFn,
          signal
        );
      }

      if (!changed) {
        const msg = `Lật sang trang đơn ${pageNo + 1} trượt — dừng ở ${pageNo} trang, có thể đọc thiếu đơn.`;
        result.warnings.push(msg);
        deps.onLog?.('warn', 'orders', `${logPrefix}${msg}`);
        break;
      }
      await sleepFn(timings.betweenPagesDelayMs, signal);
    }

    result.scannedCount = rawOrders.length;
    const baseSyncedRows = rawOrders.map((r) => mapScrapedOrderToInput(r));

    // 3) Hỏi Sidecar danh sách đơn cần đọc doanh thu ước tính + sản phẩm chi tiết
    const prepared = await deps.sidecar.prepareFinals({
      shopId: target.shopId ?? null,
      shopRowKey: target.rowKey,
      shopLogin: target.shopLogin ?? null,
      maxFinals,
      rows: baseSyncedRows
    });

    const targets = (prepared.targets || []).slice(0, maxFinals);
    result.finalsTarget = targets.length;

    const finalByOrderSn = new Map<string, string>();
    const productsByOrderSn = new Map<string, RawScrapedProduct[]>();

    // 4) Mở DUY NHẤT 1 tab nền (activate: false) đọc finalAmount + products và LUÔN đóng trong finally
    if (readFinals && targets.length > 0) {
      const firstId = String(targets[0].shopeeOrderId || '').replace(/[^0-9]/g, '');
      const validTargets = targets
        .map((t) => ({ ...t, shopeeOrderId: String(t.shopeeOrderId || '').replace(/[^0-9]/g, '') }))
        .filter((t) => Boolean(t.orderSn && t.shopeeOrderId));

      if (validTargets.length > 0) {
        let detailHandle: { tabId: string; ops: OrdersDetailTabOps } | null = null;
        try {
          detailHandle = await deps.openBackgroundDetailTab(
            ORDER_DETAIL_PREFIX + (firstId || validTargets[0].shopeeOrderId)
          );
          for (let i = 0; i < validTargets.length; i++) {
            if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
            const item = validTargets[i];
            const detailUrl = ORDER_DETAIL_PREFIX + item.shopeeOrderId;
            try {
              if (i === 0) {
                await detailHandle.ops.waitFinishLoad(timings.pageLoadTimeoutMs, signal);
              } else {
                await detailHandle.ops.loadUrl(detailUrl, timings.pageLoadTimeoutMs, signal);
              }

              const detailAlert = classifyShopeeTabAlert(detailHandle.ops.getUrl());
              if (detailAlert) {
                result.needsHuman = true;
                result.error = alertMessage(detailAlert);
                deps.onLog?.('warn', 'orders', `${logPrefix}Tab chi tiết đơn gặp ${detailAlert}: ${detailHandle.ops.getUrl()}`);
                return result;
              }

              let finalText = '';
              const dl = now() + timings.finalAmountPollTimeoutMs;
              while (now() < dl) {
                if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
                try {
                  finalText = (await detailHandle.ops.readFinalAmount()) || '';
                } catch {
                  finalText = '';
                }
                if (finalText) break;
                await sleepFn(timings.finalAmountPollMs, signal);
              }
              if (finalText) {
                finalByOrderSn.set(item.orderSn, finalText);
                result.finalsRead++;
              } else {
                const diag = await detailHandle.ops.diagnoseFinalAmount().catch(() => null);
                deps.onLog?.(
                  'warn',
                  'orders',
                  `${logPrefix}Đơn ${item.orderSn} chưa đọc được doanh thu ước tính (${diag?.coThe ? 'dang-tai' : 'khong-thay'}).`
                );
              }

              try {
                const prods = await detailHandle.ops.readOrderProducts(MAX_ORDER_PRODUCTS);
                if (Array.isArray(prods) && prods.length > 0) {
                  productsByOrderSn.set(item.orderSn, prods);
                }
              } catch (prodErr) {
                deps.onLog?.(
                  'warn',
                  'orders',
                  `${logPrefix}Đọc sản phẩm đơn ${item.orderSn} lỗi (bỏ qua): ${prodErr instanceof Error ? prodErr.message : String(prodErr)}`
                );
              }
            } catch (orderErr) {
              if (signal?.aborted) throw orderErr;
              const msg = `Đọc chi tiết đơn ${item.orderSn} lỗi: ${orderErr instanceof Error ? orderErr.message : String(orderErr)}`;
              result.warnings.push(msg);
              deps.onLog?.('warn', 'orders', `${logPrefix}${msg}`);
            }
          }
        } finally {
          if (detailHandle) {
            await detailHandle.ops.close().catch(() => undefined);
          }
        }
      }
    }

    // 5) Ghi nhận đồng bộ đơn hàng xuống Sidecar
    const finalRows = rawOrders.map((r) =>
      mapScrapedOrderToInput(
        r,
        finalByOrderSn.get(r.orderSn) ?? null,
        productsByOrderSn.get(r.orderSn) ?? null
      )
    );

    const persistRes = await deps.sidecar.persistSync({
      profileId: params.profileId,
      shopId: target.shopId ?? null,
      shopRowKey: target.rowKey,
      shopName: target.shopName ?? null,
      shopLogin: target.shopLogin ?? null,
      onlyNewPrepare,
      source: 'browser-shell-o1',
      rows: finalRows
    });

    result.ok = true;
    result.scannedCount = persistRes.scannedCount;
    result.insertedCount = persistRes.insertedCount;
    result.updatedCount = persistRes.updatedCount;
    if (persistRes.warnings?.length) {
      result.warnings.push(...persistRes.warnings);
    }

    deps.onLog?.(
      'success',
      'orders',
      `${logPrefix}Đã lưu đơn: quét ${persistRes.scannedCount}, mới ${persistRes.insertedCount}, cập nhật ${persistRes.updatedCount}, doanh thu ${result.finalsRead}/${result.finalsTarget}.`
    );

    // 5b) Nạp cấu hình O2+O3 theo profile nếu caller chưa truyền tường minh
    let profileSettings: OrdersProfileSettingsDto | null = null;
    const needSettings =
      (params.prepareOrders === undefined ||
        params.pickupProvince === undefined ||
        params.invoiceDir === undefined ||
        params.redownloadMissingSlips === undefined) &&
      typeof deps.sidecar.getProfileSettings === 'function';
    if (needSettings && !signal?.aborted) {
      try {
        profileSettings = await deps.sidecar.getProfileSettings!(params.profileId);
      } catch (cfgErr) {
        deps.onLog?.(
          'warn',
          'orders',
          `${logPrefix}Không đọc được cấu hình O2+O3 của profile: ${cfgErr instanceof Error ? cfgErr.message : String(cfgErr)}`
        );
      }
    }

    const prepareOrdersEnabled =
      params.prepareOrders !== undefined
        ? params.prepareOrders
        : Boolean(profileSettings?.autoPrepare);
    const redownloadEnabled =
      params.redownloadMissingSlips !== undefined
        ? params.redownloadMissingSlips
        : profileSettings !== null
          ? profileSettings.autoRedownloadMissingSlips
          : false;
    let effectiveInvoiceDir = (
      params.invoiceDir !== undefined ? params.invoiceDir : profileSettings?.invoiceDir ?? ''
    )?.trim() || null;
    let effectiveProvince = (
      params.pickupProvince !== undefined
        ? params.pickupProvince
        : profileSettings?.pickupProvince ?? ''
    )?.trim() || '';

    const alertShopLogin = (
      target.shopLogin ||
      target.shopName ||
      target.rowKey ||
      '(không rõ shop)'
    ).trim();
    const prepOps = deps.prepareOps ? deps.prepareOps(tabId) : null;
    let pickupCaptcha = false;

    // 5c) Bước O2: Quyết định địa chỉ lấy hàng → Chuẩn bị hàng → In phiếu → Trả địa chỉ khác
    if (prepareOrdersEnabled && !signal?.aborted) {
      if (!prepOps) {
        const msg = 'Thiếu adapter prepareOps — bỏ qua bước đặt địa chỉ & chuẩn bị hàng.';
        result.warnings.push(msg);
        deps.onLog?.('warn', 'orders', `${logPrefix}${msg}`);
      } else if (typeof deps.sidecar.decideAddressStep === 'function') {
        try {
          const toShip = countToShipOrders(rawOrders);
          const decision = await deps.sidecar.decideAddressStep({
            profileId: params.profileId,
            shopLogin: target.shopLogin ?? null,
            shopRowKey: target.rowKey,
            toShip,
            invoiceDir: effectiveInvoiceDir
          });
          if (!effectiveProvince && decision.pickupProvince) {
            effectiveProvince = decision.pickupProvince.trim();
          }
          if (!effectiveInvoiceDir && decision.invoiceDir) {
            effectiveInvoiceDir = decision.invoiceDir.trim() || null;
          }

          if (decision.step === 'dat_roi_xu_don') {
            if (!effectiveProvince) {
              result.pickupAddressStatus = 'failed';
              const msg = 'Chưa cấu hình tỉnh lấy hàng — bỏ qua đặt địa chỉ & chuẩn bị hàng.';
              result.warnings.push(msg);
              deps.onLog?.('warn', 'orders', `${logPrefix}${msg}`);
            } else {
              deps.onLog?.(
                'info',
                'orders',
                `${logPrefix}Có ${toShip} đơn Chờ lấy hàng — đặt địa chỉ lấy hàng (${effectiveProvince}) rồi xử từng đơn...`
              );
              const addrRes = await setPickupAddressForShop(prepOps, effectiveProvince, {
                timings: deps.prepareTimings,
                now,
                sleep: sleepFn,
                onLog: deps.onLog,
                logPrefix,
                signal
              });
              if (addrRes.captcha) {
                pickupCaptcha = true;
                result.pickupAddressStatus = 'captcha';
                result.needsHuman = true;
                result.error = 'Phát hiện trang xác minh (/verify) khi đặt địa chỉ lấy hàng.';
                result.warnings.push(result.error);
                deps.activateTab?.(tabId);
              } else if (!addrRes.ok) {
                result.pickupAddressStatus = 'failed';
                const msg = `Không đặt được địa chỉ lấy hàng (${effectiveProvince}): ${addrRes.reason} — không in phiếu, không revert.`;
                result.warnings.push(msg);
                deps.onLog?.('warn', 'orders', `${logPrefix}⛔ ${msg}`);
                if (typeof deps.sidecar.recordPickupAlert === 'function') {
                  await deps.sidecar
                    .recordPickupAlert({
                      profileId: params.profileId,
                      shopLogin: alertShopLogin,
                      province: effectiveProvince
                    })
                    .catch((alErr) => {
                      deps.onLog?.(
                        'warn',
                        'orders',
                        `${logPrefix}Không ghi được cảnh báo địa chỉ: ${alErr instanceof Error ? alErr.message : String(alErr)}`
                      );
                    });
                }
              } else {
                result.pickupAddressStatus = 'ok';
                if (decision.hasActiveAlert && typeof deps.sidecar.dismissPickupAlert === 'function') {
                  await deps.sidecar
                    .dismissPickupAlert({
                      profileId: params.profileId,
                      shopLogin: alertShopLogin
                    })
                    .catch((dmErr) => {
                      deps.onLog?.(
                        'warn',
                        'orders',
                        `${logPrefix}Không gỡ được cảnh báo địa chỉ: ${dmErr instanceof Error ? dmErr.message : String(dmErr)}`
                      );
                    });
                }

                const capturedTracking = new Map<string, string>();
                let guard = 0;
                while (guard < MAX_PREPARE_PER_SHOP) {
                  if (signal?.aborted) break;
                  guard++;
                  const prepRes = await prepareOneOrder(prepOps, {
                    timings: deps.prepareTimings,
                    now,
                    sleep: sleepFn,
                    onLog: deps.onLog,
                    logPrefix,
                    signal
                  });
                  if (prepRes.status === 'no_order') break;
                  if (prepRes.status === 'prepare_blocked') {
                    result.prepareBlocked = true;
                    result.warnings.push(
                      prepRes.error || 'Bị chặn chuẩn bị hàng (không đọc được mã đơn).'
                    );
                    break;
                  }
                  if (prepRes.status === 'captcha') {
                    pickupCaptcha = true;
                    result.needsHuman = true;
                    result.error = 'Phát hiện trang xác minh (/verify) khi chuẩn bị hàng.';
                    result.warnings.push(result.error);
                    deps.activateTab?.(tabId);
                    break;
                  }
                  if (prepRes.status === 'error') {
                    result.warnings.push(prepRes.error || 'Chuẩn bị hàng lỗi.');
                    break;
                  }
                  if (prepRes.status === 'prepared' && prepRes.orderCode) {
                    result.preparedCount = (result.preparedCount ?? 0) + 1;
                    if (prepRes.tracking) {
                      capturedTracking.set(prepRes.orderCode, prepRes.tracking);
                    }
                    if (typeof deps.sidecar.recordPreparedOrder === 'function') {
                      try {
                        const rec = await deps.sidecar.recordPreparedOrder({
                          profileId: params.profileId,
                          shopId: target.shopId ?? null,
                          shopRowKey: target.rowKey,
                          shopName: target.shopName ?? null,
                          shopLogin: target.shopLogin ?? alertShopLogin,
                          orderSn: prepRes.orderCode,
                          trackingNumber: prepRes.tracking || null,
                          slipBase64: prepRes.slipBase64 || null,
                          invoiceDir: effectiveInvoiceDir
                        });
                        if (rec.slipSaved) {
                          result.slipsSavedCount = (result.slipsSavedCount ?? 0) + 1;
                        } else if (rec.slipError) {
                          result.warnings.push(
                            `Đơn ${prepRes.orderCode}: không lưu được phiếu (${rec.slipError}).`
                          );
                        }
                      } catch (recErr) {
                        const msg = `Ghi nhận đơn ${prepRes.orderCode} lỗi: ${recErr instanceof Error ? recErr.message : String(recErr)}`;
                        result.warnings.push(msg);
                        deps.onLog?.('warn', 'orders', `${logPrefix}${msg}`);
                      }
                    }
                  }
                }

                // Cập nhật mã vận đơn vừa bắt được trong cùng chu kỳ (same-cycle)
                if (capturedTracking.size > 0) {
                  const updatedRows = finalRows.map((row) => {
                    const trk = capturedTracking.get(row.orderSn);
                    return trk ? { ...row, trackingNumber: trk } : row;
                  });
                  try {
                    await deps.sidecar.persistSync({
                      profileId: params.profileId,
                      shopId: target.shopId ?? null,
                      shopRowKey: target.rowKey,
                      shopName: target.shopName ?? null,
                      shopLogin: target.shopLogin ?? null,
                      onlyNewPrepare,
                      source: 'browser-shell-o2-tracking',
                      rows: updatedRows
                    });
                  } catch (trkErr) {
                    deps.onLog?.(
                      'warn',
                      'orders',
                      `${logPrefix}Cập nhật mã vận đơn same-cycle lỗi (bỏ qua): ${trkErr instanceof Error ? trkErr.message : String(trkErr)}`
                    );
                  }
                }

                // Trả địa chỉ lấy hàng về địa chỉ khác (best-effort)
                if (!pickupCaptcha && !signal?.aborted) {
                  try {
                    const rev = await setPickupAddressToOther(prepOps, {
                      timings: deps.prepareTimings,
                      now,
                      sleep: sleepFn,
                      onLog: deps.onLog,
                      logPrefix,
                      signal
                    });
                    if (rev.captcha) {
                      pickupCaptcha = true;
                      result.needsHuman = true;
                      result.error = 'Phát hiện trang xác minh (/verify) khi trả địa chỉ lấy hàng.';
                      deps.activateTab?.(tabId);
                    }
                  } catch (revErr) {
                    if (!signal?.aborted) {
                      deps.onLog?.(
                        'warn',
                        'orders',
                        `${logPrefix}Set địa chỉ về mặc định lỗi (bỏ qua): ${revErr instanceof Error ? revErr.message : String(revErr)}`
                      );
                    }
                  }
                }
              }
            }
          } else if (decision.step === 'thu_lai_cho_canh_bao') {
            if (!effectiveProvince) {
              result.pickupAddressStatus = 'retry_failed';
              const msg = 'Không có tỉnh lấy hàng để thử lại cảnh báo địa chỉ.';
              result.warnings.push(msg);
              deps.onLog?.('warn', 'orders', `${logPrefix}${msg}`);
            } else {
              const addrRes = await setPickupAddressForShop(prepOps, effectiveProvince, {
                timings: deps.prepareTimings,
                now,
                sleep: sleepFn,
                onLog: deps.onLog,
                logPrefix,
                signal
              });
              if (addrRes.captcha) {
                pickupCaptcha = true;
                result.pickupAddressStatus = 'captcha';
                result.needsHuman = true;
                result.error = 'Phát hiện trang xác minh (/verify) khi thử lại địa chỉ lấy hàng.';
                result.warnings.push(result.error);
                deps.activateTab?.(tabId);
              } else if (addrRes.ok) {
                result.pickupAddressStatus = 'retry_ok';
                if (typeof deps.sidecar.dismissPickupAlert === 'function') {
                  await deps.sidecar
                    .dismissPickupAlert({
                      profileId: params.profileId,
                      shopLogin: alertShopLogin
                    })
                    .catch((dmErr) => {
                      deps.onLog?.(
                        'warn',
                        'orders',
                        `${logPrefix}Không gỡ được cảnh báo địa chỉ: ${dmErr instanceof Error ? dmErr.message : String(dmErr)}`
                      );
                    });
                }
                if (!signal?.aborted) {
                  try {
                    const rev = await setPickupAddressToOther(prepOps, {
                      timings: deps.prepareTimings,
                      now,
                      sleep: sleepFn,
                      onLog: deps.onLog,
                      logPrefix,
                      signal
                    });
                    if (rev.captcha) {
                      pickupCaptcha = true;
                      result.needsHuman = true;
                      result.error = 'Phát hiện trang xác minh (/verify) khi trả địa chỉ lấy hàng.';
                      deps.activateTab?.(tabId);
                    }
                  } catch (revErr) {
                    if (!signal?.aborted) {
                      deps.onLog?.(
                        'warn',
                        'orders',
                        `${logPrefix}Set địa chỉ về mặc định lỗi (bỏ qua): ${revErr instanceof Error ? revErr.message : String(revErr)}`
                      );
                    }
                  }
                }
              } else {
                // Giữ nguyên cảnh báo (KHÔNG re-alert)
                result.pickupAddressStatus = 'retry_failed';
                const msg = `Thử lại đặt địa chỉ vẫn lỗi: ${addrRes.reason}`;
                result.warnings.push(msg);
                deps.onLog?.('warn', 'orders', `${logPrefix}${msg}`);
              }
            }
          } else {
            result.pickupAddressStatus = 'skipped';
          }
        } catch (prepStepErr) {
          if (signal?.aborted) {
            result.aborted = true;
          } else {
            const msg = `Bước đặt địa chỉ / chuẩn bị hàng lỗi (đơn hàng đã lưu): ${prepStepErr instanceof Error ? prepStepErr.message : String(prepStepErr)}`;
            result.warnings.push(msg);
            deps.onLog?.('warn', 'orders', `${logPrefix}${msg}`);
          }
        }
      }
    }

    // 5d) Bước O3: Tải bù phiếu thiếu (cô lập — lỗi KHÔNG phá phần đơn/chuẩn bị đã xong)
    if (
      effectiveInvoiceDir &&
      redownloadEnabled &&
      !pickupCaptcha &&
      !signal?.aborted &&
      prepOps &&
      typeof deps.sidecar.listMissingSlips === 'function'
    ) {
      try {
        const missing = await deps.sidecar.listMissingSlips({
          profileId: params.profileId,
          shopId: target.shopId ?? null,
          shopRowKey: target.rowKey,
          shopLogin: target.shopLogin ?? null,
          invoiceDir: effectiveInvoiceDir,
          cap: MAX_REDOWNLOAD_PER_SHOP
        });
        const canTai = (missing.canTai || []).slice(0, MAX_REDOWNLOAD_PER_SHOP);
        result.missingSlipsRemaining = missing.conLai ?? 0;
        if (canTai.length > 0) {
          deps.onLog?.(
            'info',
            'orders',
            `${logPrefix}Tải bù ${canTai.length} phiếu thiếu (còn lại sau lượt này: ${missing.conLai}).`
          );
          for (const orderSn of canTai) {
            if (signal?.aborted) break;
            const dl = await redownloadSlipForOrder(prepOps, orderSn, {
              timings: deps.prepareTimings,
              now,
              sleep: sleepFn,
              onLog: deps.onLog,
              logPrefix,
              signal,
              maxPages
            });
            if (dl.captcha) {
              pickupCaptcha = true;
              result.needsHuman = true;
              result.error = 'Phát hiện trang xác minh (/verify) khi tải lại phiếu thiếu.';
              result.warnings.push(result.error);
              deps.activateTab?.(tabId);
              break;
            }
            if (dl.slipBase64 && typeof deps.sidecar.saveSlipPdf === 'function') {
              const saved = await deps.sidecar.saveSlipPdf({
                profileId: params.profileId,
                orderSn,
                slipBase64: dl.slipBase64,
                invoiceDir: missing.invoiceDir ?? effectiveInvoiceDir,
                uploadToHub: true
              });
              if (saved.saved) {
                result.missingSlipsRedownloaded = (result.missingSlipsRedownloaded ?? 0) + 1;
              } else if (saved.error) {
                result.warnings.push(`Lưu lại phiếu ${orderSn} lỗi: ${saved.error}`);
              }
            } else if (dl.error && /không mở được tab phiếu|timeout/i.test(dl.error)) {
              result.warnings.push(`Tải lại phiếu ${orderSn} lỗi (${dl.error}) — dừng bước bù phiếu.`);
              break;
            }
          }
        }
      } catch (missErr) {
        if (!signal?.aborted) {
          const msg = `Bước tải bù phiếu thiếu lỗi (bỏ qua): ${missErr instanceof Error ? missErr.message : String(missErr)}`;
          result.warnings.push(msg);
          deps.onLog?.('warn', 'orders', `${logPrefix}${msg}`);
        }
      }
    }

    // 6) Kiểm tra Trả hàng / Hoàn tiền (bước cô lập — lỗi KHÔNG được làm fail order sync đã lưu, chạy cả khi lỗi địa chỉ)
    if (checkReturns && !signal?.aborted && !pickupCaptcha) {
      try {
        await runReturnCheckIsolated({
          params,
          ops,
          deps,
          timings,
          now,
          sleepFn,
          result,
          logPrefix,
          signal
        });
      } catch (retErr) {
        if (signal?.aborted) {
          result.aborted = true;
          result.returnStatus = 'aborted';
          result.warnings.push('Check trả hàng bị dừng giữa chừng (đơn hàng đã được lưu).');
        } else {
          const msg = `Check trả hàng lỗi (đơn hàng vẫn OK): ${retErr instanceof Error ? retErr.message : String(retErr)}`;
          result.returnStatus = 'error';
          result.warnings.push(msg);
          deps.onLog?.('warn', 'orders', `${logPrefix}${msg}`);
        }
      }
    }

    // 6b) Đẩy đơn hàng + mã trả hàng lên Google Sheet (bước cô lập — lỗi KHÔNG làm fail đơn đã lưu)
    if (
      params.pushToGsheet !== false &&
      typeof deps.sidecar.pushToGsheet === 'function' &&
      !signal?.aborted
    ) {
      try {
        const gs = await deps.sidecar.pushToGsheet({
          profileId: params.profileId,
          shopId: target.shopId ?? null,
          shopRowKey: target.rowKey,
          shopLogin: target.shopLogin ?? null,
          includeReturnCodes: true
        });
        result.gsheetSent = gs.ordersSent;
        result.gsheetAdded = gs.ordersAdded;
        result.gsheetErrors = gs.ordersErrors;
        if (gs.warnings?.length) {
          result.warnings.push(...gs.warnings);
        }
        if (gs.skipped) {
          deps.onLog?.(
            'info',
            'orders',
            `${logPrefix}Bỏ qua đẩy GSheet: ${gs.skipReason || 'chưa cấu hình'}`
          );
        } else {
          deps.onLog?.(
            gs.ordersErrors > 0 ? 'warn' : 'success',
            'orders',
            `${logPrefix}GSheet: gửi ${gs.ordersSent}, thêm ${gs.ordersAdded}, cập nhật ${gs.ordersUpdated}, lỗi ${gs.ordersErrors}, mã trả ${gs.returnCodesSent}.`
          );
        }
      } catch (gsErr) {
        if (!signal?.aborted) {
          const msg = `Đẩy Google Sheet lỗi (đơn hàng vẫn OK): ${gsErr instanceof Error ? gsErr.message : String(gsErr)}`;
          result.warnings.push(msg);
          deps.onLog?.('warn', 'orders', `${logPrefix}${msg}`);
        }
      }
    }

    // 7) Báo lượt ghé shop (best-effort)
    if (reportVisit && !signal?.aborted) {
      await reportVisitBestEffort(deps, target, true, `Đã quét ${result.scannedCount} đơn`, now);
    }

    return result;
  } catch (err) {
    if (signal?.aborted) {
      result.aborted = true;
      result.error = 'Đã dừng bởi người dùng';
      return result;
    }
    const msg = err instanceof Error ? err.message : String(err);
    result.error = msg;
    deps.onLog?.('error', 'orders', `${logPrefix}${msg}`);
    if (reportVisit) {
      await reportVisitBestEffort(deps, target, false, msg, now);
    }
    return result;
  }
}

async function runReturnCheckIsolated(ctx: {
  params: RunCheckOrdersForShopParams;
  ops: OrdersCheckTabOps;
  deps: OrdersCheckDeps;
  timings: OrdersCheckTimings;
  now: () => number;
  sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  result: RunCheckOrdersForShopOutcome;
  logPrefix: string;
  signal?: AbortSignal;
}): Promise<void> {
  const { params, ops, deps, timings, now, sleepFn, result, logPrefix, signal } = ctx;
  const { target, profileId } = params;

  // 6a) Dọn modal / tour chắn trang
  await dismissBlockingModals(ops, {
    timings,
    now,
    sleepFn,
    onLog: deps.onLog,
    logPrefix,
    signal
  });

  // 6b) Mở trang trả hàng (bấm tab L1; trượt thì điều hướng thẳng tới RETURNS_URL)
  let returnTab: Point | null = null;
  const tdl = now() + timings.returnTabLocateTimeoutMs;
  while (now() < tdl) {
    if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
    try {
      returnTab = await ops.locateReturnTab();
    } catch {
      returnTab = null;
    }
    if (returnTab) break;
    await sleepFn(500, signal);
  }

  let needNavigate = false;
  if (returnTab) {
    await ops.trustedClick(returnTab.x, returnTab.y);
    const udl = now() + timings.returnUrlWaitTimeoutMs;
    let navigated = false;
    while (now() < udl) {
      if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
      if (/returnrefundcancel/i.test(ops.getUrl())) {
        navigated = true;
        break;
      }
      await sleepFn(400, signal);
    }
    if (!navigated) needNavigate = true;
  } else {
    needNavigate = true;
  }

  if (needNavigate) {
    await ops.loadUrl(RETURNS_URL, timings.pageLoadTimeoutMs, signal);
    await dismissBlockingModals(ops, {
      timings,
      now,
      sleepFn,
      onLog: deps.onLog,
      logPrefix,
      signal
    });
  }

  // 6c) Chờ ô tổng render
  let summaryText = '';
  const sdl = now() + timings.returnSummaryTimeoutMs;
  while (now() < sdl) {
    if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
    const alert = classifyShopeeTabAlert(ops.getUrl());
    if (alert) {
      result.returnStatus = alert === 'verify' ? 'captcha' : 'login';
      result.needsHuman = true;
      result.warnings.push(`Trang trả hàng gặp ${alert} — bỏ lượt check trả hàng (đơn hàng vẫn OK).`);
      return;
    }
    try {
      summaryText = (await ops.readReturnSummaryText()) || '';
    } catch {
      summaryText = '';
    }
    if (summaryText) break;
    await sleepFn(600, signal);
  }

  if (!summaryText) {
    await ops.diagnoseReturnPage?.().catch(() => null);
    result.returnStatus = 'skip_no_count';
    const msg = 'Trang trả hàng chưa render ô tổng — bỏ lượt check trả hàng (giữ mốc).';
    result.warnings.push(msg);
    deps.onLog?.('warn', 'orders', `${logPrefix}${msg}`);
    return;
  }

  // 6d) Chọn & xác nhận tab "Đơn Trả hàng Hoàn tiền"
  let tabTraHang = false;
  let ct: ReturnCaseTabResult | null = null;
  const ctdl = now() + timings.returnCaseTabTimeoutMs;
  while (now() < ctdl) {
    if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
    try {
      ct = await ops.locateReturnCaseTab(RETURN_TAB_RE);
    } catch {
      ct = null;
    }
    if (ct) break;
    await sleepFn(500, signal);
  }

  if (ct?.daDung) {
    tabTraHang = true;
  } else if (ct && typeof ct.x === 'number' && typeof ct.y === 'number') {
    const beforeSummary = summaryText;
    const beforeRows = await ops.readReturnRowCount().catch(() => 0);
    await waitOverlayClear(ops, timings, now, sleepFn, ct.x, ct.y, signal);
    await ops.trustedClick(ct.x, ct.y);
    const cdl = now() + timings.returnCaseTabChangeTimeoutMs;
    while (now() < cdl) {
      if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
      await sleepFn(500, signal);
      const s2 = await ops.readReturnSummaryText().catch(() => '');
      const n2 = await ops.readReturnRowCount().catch(() => beforeRows);
      if ((s2 && s2 !== beforeSummary) || n2 !== beforeRows) {
        summaryText = s2 || summaryText;
        break;
      }
      const ct2 = await ops.locateReturnCaseTab(RETURN_TAB_RE).catch(() => null);
      if (ct2?.daDung) {
        summaryText = s2 || summaryText;
        break;
      }
    }
    const ctAfter = await ops.locateReturnCaseTab(RETURN_TAB_RE).catch(() => null);
    tabTraHang = Boolean(ctAfter?.daDung);
  }

  if (!tabTraHang) {
    const diag = await ops.diagnoseReturnTab?.().catch(() => '');
    result.returnStatus = 'skip_wrong_tab';
    const msg = `Không xác nhận được tab "Đơn Trả hàng Hoàn tiền" — bỏ lượt check trả hàng (giữ mốc).${diag ? ` ${diag}` : ''}`;
    result.warnings.push(msg);
    deps.onLog?.('warn', 'orders', `${logPrefix}${msg}`);
    return;
  }

  // 6e) Đổi sắp xếp sang "Ngày yêu cầu (Mới - Cũ)" (tối đa 3 lượt / 35s)
  let sortApplied = false;
  try {
    await ops.locateSortButton(0);
    await sleepFn(timings.pagerRetryDelayMs, signal);
    let totalCandidates = 1;
    const sortDeadline = now() + timings.returnSortTimeoutMs;

    for (let attempt = 0; attempt < SO_LAN_MO_SAP_XEP && !sortApplied; attempt++) {
      if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
      if (now() >= sortDeadline) break;
      if (attempt > 0) await sleepFn(timings.returnSortRetryGapMs, signal);

      const menuCounts = await ops.countDropdownMenus(SORT_MENU_MARK_RE).catch(() => null);
      if (!menuCounts || (menuCounts.sapXep || 0) === 0) {
        const idx = Math.min(attempt, Math.max(0, totalCandidates - 1));
        let btn = await ops.locateSortButton(idx);
        if (!btn) break;
        totalCandidates = btn.tong || totalCandidates;

        const overlay = await waitOverlayClear(ops, timings, now, sleepFn, btn.x, btn.y, signal);
        if (overlay) {
          await dismissBlockingModals(ops, {
            timings,
            now,
            sleepFn,
            onLog: deps.onLog,
            logPrefix,
            signal
          });
          const btn2 = await ops.locateSortButton(idx);
          if (btn2) {
            btn = btn2;
            totalCandidates = btn2.tong || totalCandidates;
          }
        }
        await ops.trustedClick(btn.x, btn.y);
      }

      let opt: Point | null = null;
      const odl = now() + timings.returnSortMenuWaitMs;
      let waitStep = 150;
      while (now() < odl) {
        if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
        await sleepFn(waitStep, signal);
        waitStep = Math.min(400, waitStep + 100);
        opt = await ops.locateSortOption(SORT_NEWEST_RE).catch(() => null);
        if (opt) break;
      }
      if (opt) {
        await ops.trustedClick(opt.x, opt.y);
        sortApplied = true;
        await sleepFn(timings.returnSortSettleMs, signal);
      }
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    deps.onLog?.(
      'warn',
      'orders',
      `${logPrefix}Bước sắp xếp trả hàng lỗi: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (!sortApplied) {
    const diagSort = await ops.diagnoseSort?.().catch(() => '');
    const msg = `Không đổi được sắp xếp "Ngày yêu cầu (Mới - Cũ)" — tiếp tục đọc theo thứ tự hiện tại.${diagSort ? ` ${diagSort}` : ''}`;
    result.warnings.push(msg);
    deps.onLog?.('warn', 'orders', `${logPrefix}${msg}`);
  }

  // 6f) Đọc lại ô tổng + chờ dòng render + lấy state từ Sidecar
  summaryText = (await ops.readReturnSummaryText().catch(() => '')) || summaryText;
  const totalCount = parseReturnSummaryCount(summaryText);
  if (totalCount === null) {
    result.returnStatus = 'skip_no_count';
    const msg = `Không parse được số lượng từ ô tổng "${summaryText}" — bỏ lượt check trả hàng.`;
    result.warnings.push(msg);
    deps.onLog?.('warn', 'orders', `${logPrefix}${msg}`);
    return;
  }

  const rdl = now() + timings.returnRowsTimeoutMs;
  while (now() < rdl) {
    if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
    const n = await ops.readReturnRowCount().catch(() => 0);
    if (n > 0) break;
    await sleepFn(500, signal);
  }

  const state = await deps.sidecar.getReturnCheckState({
    shopRowKey: target.rowKey,
    shopId: target.shopId ?? null,
    profileId
  });
  const maxPages = Math.min(state.maxPages > 0 ? state.maxPages : MAX_RETURN_PAGES, MAX_RETURN_PAGES);
  const maxRows = Math.min(state.maxRows > 0 ? state.maxRows : MAX_RETURN_ROWS, MAX_RETURN_ROWS);

  // 6g) Vòng lặp phân trang trả hàng + evalReturnPage từng trang
  const allRows: OrdersReturnRowRawInput[] = [];
  const seenCodes = new Set<string>();
  let pagesRead = 0;
  let shouldCommit = true;
  let wrongTabData = false;
  let hitCap = false;
  let latTruot = false;
  let docHong = false;

  while (pagesRead < maxPages && allRows.length < maxRows) {
    if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
    const remaining = maxRows - allRows.length;
    const rawPageRows = await ops.scanReturnRows(remaining, MAX_RETURN_HEAD_HTML).catch(() => []);
    const pageRows = rawPageRows.map(mapScrapedReturnRowToInput);

    if (pagesRead === 0 && totalCount > 0 && pageRows.length === 0) {
      docHong = true;
      pagesRead = 1;
      const msg = `Ô tổng báo ${totalCount} yêu cầu nhưng quét trang đầu được 0 dòng — đánh dấu sotLyDo='doc_hong'.`;
      result.warnings.push(msg);
      deps.onLog?.('warn', 'orders', `${logPrefix}${msg}`);
      break;
    }

    const evalRes = await deps.sidecar.evalReturnPage({
      shopKey: state.shopKey,
      totalCount,
      tabTraHang: true,
      sortApplied,
      rows: pageRows,
      seenCodes: [...seenCodes]
    });

    if (evalRes.decision === 'skip_no_count' || evalRes.decision === 'skip_wrong_tab') {
      shouldCommit = false;
      result.returnStatus = evalRes.decision;
      const msg = evalRes.reason || `Bỏ lượt check trả hàng (${evalRes.decision}).`;
      result.warnings.push(msg);
      deps.onLog?.('warn', 'orders', `${logPrefix}${msg}`);
      break;
    }

    if (evalRes.decision === 'skip_wrong_tab_data') {
      pagesRead++;
      allRows.push(...pageRows);
      wrongTabData = true;
      const msg =
        evalRes.reason || 'Nghi đọc nhầm tab từ dữ liệu (skip_wrong_tab_data) — dừng lật trang và gửi Sidecar vớt mã thật.';
      result.warnings.push(msg);
      deps.onLog?.('warn', 'orders', `${logPrefix}${msg}`);
      break;
    }

    pagesRead++;
    allRows.push(...pageRows);
    for (const pr of evalRes.parsedRows || []) {
      if (pr?.returnCode) seenCodes.add(pr.returnCode);
    }

    if (!evalRes.shouldContinue) {
      if (
        evalRes.shouldStopReason === 'tran' ||
        evalRes.shouldStopReason === 'max_pages' ||
        evalRes.shouldStopReason === 'max_rows'
      ) {
        hitCap = true;
      } else if (evalRes.shouldStopReason === 'doc_hong') {
        docHong = true;
      } else if (evalRes.shouldStopReason === 'lat_truot') {
        latTruot = true;
      } else if (
        evalRes.shouldStopReason === 'sap_xep' ||
        evalRes.shouldStopReason === 'sort_not_applied'
      ) {
        sortApplied = false;
      }
      break;
    }

    const sigBefore = await ops.readReturnListSignature().catch(() => '');
    const next = await timNutTrangSau(
      () => ops.findNextPage(),
      (ms) => sleepFn(ms, signal),
      timings.pagerRetryDelayMs
    );

    if (pagesRead >= maxPages || allRows.length >= maxRows) {
      if (next) hitCap = true;
      break;
    }

    if (!next) {
      if (pagesRead === 1 && totalCount > pageRows.length) {
        await ops.diagnosePager?.().catch(() => null);
      }
      break;
    }

    await ops.trustedClick(next.x, next.y);
    let changed = await waitListChanged(
      () => ops.readReturnListSignature(),
      sigBefore,
      timings.listChangeTimeoutMs,
      timings.listChangePollMs,
      now,
      sleepFn,
      signal
    );

    for (let retry = 0; !changed && retry < SO_LAN_BAM_LAI_PAGER; retry++) {
      const tt = await trangThaiTruocBamLai(() => ops.readReturnListSignature(), sigBefore);
      if (tt === 'doi') {
        changed = true;
        break;
      }
      if (tt === 'dangTai') {
        changed = await waitListChanged(
          () => ops.readReturnListSignature(),
          sigBefore,
          timings.listChangeTimeoutMs,
          timings.listChangePollMs,
          now,
          sleepFn,
          signal
        );
        break;
      }
      const retryBtn = await timNutTrangSau(
        () => ops.findNextPage(),
        (ms) => sleepFn(ms, signal),
        timings.pagerRetryDelayMs
      );
      if (!retryBtn) break;
      await ops.trustedClick(retryBtn.x, retryBtn.y);
      changed = await waitListChanged(
        () => ops.readReturnListSignature(),
        sigBefore,
        timings.listChangeTimeoutMs,
        timings.listChangePollMs,
        now,
        sleepFn,
        signal
      );
    }

    if (!changed) {
      latTruot = true;
      const msg = `Lật trang trả hàng trượt sau khi thử lại (đã đọc ${pagesRead} trang) — đánh dấu sotLyDo='lat_truot'.`;
      result.warnings.push(msg);
      deps.onLog?.('warn', 'orders', `${logPrefix}${msg}`);
      break;
    }
  }

  if (!shouldCommit) return;

  let sotLyDo: OrdersReturnSotLyDo | null = null;
  if (docHong) sotLyDo = 'doc_hong';
  else if (latTruot) sotLyDo = 'lat_truot';
  else if (hitCap) sotLyDo = 'tran';
  else if (!sortApplied) sotLyDo = 'sap_xep';

  const docDuSau = sotLyDo === null;
  const commitRes = await deps.sidecar.commitReturnCheck({
    shopKey: state.shopKey,
    profileId,
    shopId: target.shopId ?? null,
    shopRowKey: target.rowKey,
    shopName: target.shopName ?? null,
    shopLogin: target.shopLogin ?? null,
    totalCount,
    rows: allRows,
    pagesRead,
    docDuSau,
    sotLyDo
  });

  result.returnStatus = commitRes.skipped
    ? commitRes.skipReason || (wrongTabData ? 'wrong_tab_data' : 'skipped')
    : wrongTabData
      ? 'wrong_tab_data'
      : 'committed';
  result.returnInserted = commitRes.insertedReturnCodes;
  result.returnConSot = commitRes.conSot;
  if (commitRes.warnings?.length) {
    result.warnings.push(...commitRes.warnings);
  }
  deps.onLog?.(
    commitRes.conSot ? 'warn' : 'success',
    'orders',
    `${logPrefix}Check trả hàng xong: ${pagesRead} trang, thêm ${commitRes.insertedReturnCodes} mã, conSot=${commitRes.conSot}${commitRes.sotLyDo ? ` (${commitRes.sotLyDo})` : ''}.`
  );
}

export interface RunCheckOrdersMultiShopParams {
  input: OrdersCheckRunInput;
  targets: OrdersShopTarget[];
  signal?: AbortSignal;
}

function cloneStatus(s: OrdersCheckRunStatusDto): OrdersCheckRunStatusDto {
  return {
    ...s,
    results: s.results.map((r) => ({ ...r, warnings: [...r.warnings] }))
  };
}

export async function runCheckOrdersMultiShop(
  params: RunCheckOrdersMultiShopParams,
  deps: OrdersCheckDeps
): Promise<OrdersCheckRunStatusDto> {
  const { input, targets, signal } = params;
  const timings = resolveTimings(deps.timings);
  const now = deps.now ?? (() => Date.now());
  const sleepFn = deps.sleep ?? defaultSleep;

  const status: OrdersCheckRunStatusDto = {
    running: true,
    runId: randomUUID(),
    profileId: input.profileId,
    phaseText: 'Đang chuẩn bị kiểm tra đơn hàng...',
    message: 'Đang chuẩn bị kiểm tra đơn hàng...',
    currentShopIndex: 0,
    totalShops: targets.length,
    currentShopName: null,
    results: [],
    startedAt: new Date(now()).toISOString(),
    finishedAt: null,
    error: null
  };

  const emit = () => deps.onStatusChange?.(cloneStatus(status));

  const finish = (headline: string, error?: string | null): OrdersCheckRunStatusDto => {
    status.running = false;
    status.phaseText = headline;
    status.message = headline;
    status.finishedAt = new Date(now()).toISOString();
    status.error = error ?? null;
    emit();
    return cloneStatus(status);
  };

  if (targets.length === 0) {
    return finish('Chưa chọn shop nào để kiểm tra đơn hàng.', 'Chưa chọn shop nào.');
  }

  emit();

  if (signal?.aborted) {
    return finish(`Đã dừng kiểm tra đơn hàng (0/${targets.length} shop).`);
  }

  let leaseAcquired = false;
  let leaseMode: 'hub' | 'local' = 'local';
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  if (input.useHubLease !== false && deps.sidecar.leaseReserve) {
    status.phaseText = 'Đang xin khóa tài khoản trên Hub (lease)...';
    status.message = status.phaseText;
    emit();
    let leaseRes: OrdersLeaseReserveResultDto;
    try {
      leaseRes = await deps.sidecar.leaseReserve({ profileId: input.profileId });
    } catch (err) {
      const msg = `Không xin được khóa tài khoản trên Hub: ${err instanceof Error ? err.message : String(err)}`;
      deps.onLog?.('error', 'orders', msg);
      return finish(msg, msg);
    }
    if (leaseRes.blocked || !leaseRes.granted) {
      const msg = leaseRes.error?.trim()
        ? `Tài khoản đang được máy khác giữ khóa trên Hub (lease blocked): ${leaseRes.error}`
        : 'Tài khoản đang được máy khác giữ khóa trên Hub (lease blocked).';
      deps.onLog?.('warn', 'orders', msg);
      return finish(msg, msg);
    }
    leaseAcquired = true;
    leaseMode = leaseRes.mode;
  }

  try {
    if (leaseAcquired && leaseMode === 'hub' && deps.sidecar.leaseHeartbeat) {
      const hbMs = Math.max(1, timings.leaseHeartbeatMs ?? 30_000);
      heartbeatTimer = setInterval(() => {
        void deps.sidecar
          .leaseHeartbeat!({ profileId: input.profileId })
          .then((res) => {
            if (res && !res.ok) {
              deps.onLog?.(
                'warn',
                'orders',
                `Gia hạn lease Hub không thành công (${res.accountKey}): ${res.error || 'không rõ lý do'}`
              );
            }
          })
          .catch((err) => {
            deps.onLog?.(
              'warn',
              'orders',
              `Gia hạn lease Hub lỗi (bỏ qua): ${err instanceof Error ? err.message : String(err)}`
            );
          });
      }, hbMs);
      if (typeof heartbeatTimer.unref === 'function') {
        heartbeatTimer.unref();
      }
    }

    if (deps.sidecar.syncPickupAlerts && !signal?.aborted) {
      try {
        const alertSync = await deps.sidecar.syncPickupAlerts({ profileId: input.profileId });
        if (alertSync.error) {
          deps.onLog?.(
            'warn',
            'orders',
            `Đồng bộ cảnh báo địa chỉ Hub lỗi (bỏ qua): ${alertSync.error}`
          );
        }
      } catch (err) {
        deps.onLog?.(
          'warn',
          'orders',
          `Đồng bộ cảnh báo địa chỉ Hub lỗi (bỏ qua): ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    if (deps.sidecar.pullGsheetConfigFromHub && !signal?.aborted) {
      try {
        const gsPull = await deps.sidecar.pullGsheetConfigFromHub();
        if (gsPull.fetched && gsPull.applied) {
          deps.onLog?.('info', 'orders', `Đã kéo cấu hình GSheet từ Hub: ${gsPull.message}`);
        }
      } catch (err) {
        deps.onLog?.(
          'warn',
          'orders',
          `Kéo cấu hình GSheet từ Hub lỗi (bỏ qua): ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    for (let i = 0; i < targets.length; i++) {
      if (signal?.aborted) {
        const okCount = status.results.filter((r) => r.ok).length;
        return finish(`Đã dừng kiểm tra đơn hàng (${okCount}/${targets.length} shop).`);
      }

      const target = targets[i];
      const label = target.shopName || target.shopLogin || target.rowKey;
      status.currentShopIndex = i + 1;
      status.currentShopName = label;
      status.phaseText = `[${i + 1}/${targets.length}] Đang mở shop ${label}...`;
      status.message = status.phaseText;
      emit();

      const opened = await deps.openShop(target.rowKey, signal);
      if (signal?.aborted && !opened.needsHuman) {
        const okCount = status.results.filter((r) => r.ok).length;
        return finish(`Đã dừng kiểm tra đơn hàng (${okCount}/${targets.length} shop).`);
      }

      if (!opened.ok || !opened.tabId) {
        status.results.push({
          rowKey: target.rowKey,
          shopId: target.shopId ?? null,
          shopName: target.shopName ?? null,
          shopLogin: target.shopLogin ?? null,
          ok: false,
          error: opened.message,
          scannedCount: 0,
          insertedCount: 0,
          updatedCount: 0,
          finalsRead: 0,
          finalsTarget: 0,
          returnStatus: null,
          returnInserted: 0,
          returnConSot: false,
          gsheetSent: 0,
          gsheetAdded: 0,
          gsheetErrors: 0,
          warnings: []
        });
        if (opened.needsHuman) {
          return finish(opened.message, opened.message);
        }
        deps.onLog?.('error', 'orders', `[${label}] Không mở được shop: ${opened.message}`);
        emit();
        continue;
      }

      const tabId = opened.tabId;
      const sameTab = opened.sameTab === true;
      let keepForHuman = false;
      let resolvedTarget: OrdersShopTarget = { ...target };

      try {
        if (deps.verifyShopInfo) {
          const info = await deps.verifyShopInfo(tabId, target.shopId ?? null);
          if (!info.ok) {
            const msg = info.error || 'Không xác minh được shop đang mở.';
            status.results.push({
              rowKey: target.rowKey,
              shopId: info.shopId ?? target.shopId ?? null,
              shopName: info.shopName ?? target.shopName ?? null,
              shopLogin: target.shopLogin ?? null,
              ok: false,
              error: msg,
              scannedCount: 0,
              insertedCount: 0,
              updatedCount: 0,
              finalsRead: 0,
              finalsTarget: 0,
              returnStatus: null,
              returnInserted: 0,
              returnConSot: false,
              gsheetSent: 0,
              gsheetAdded: 0,
              gsheetErrors: 0,
              warnings: []
            });
            if (info.needsHuman) {
              keepForHuman = true;
              return finish(msg, msg);
            }
            emit();
            continue;
          }
          resolvedTarget = {
            ...resolvedTarget,
            shopId: info.shopId ?? resolvedTarget.shopId ?? null,
            shopName: info.shopName ?? resolvedTarget.shopName ?? null
          };
        }

        status.phaseText = `[${i + 1}/${targets.length}] Đang quét đơn hàng ${label}...`;
        status.message = status.phaseText;
        emit();

        const outcome = await runCheckOrdersForShop(
          {
            profileId: input.profileId,
            target: resolvedTarget,
            tabId,
            onlyNewPrepare: input.onlyNewPrepare,
            readFinals: input.readFinals,
            maxFinals: input.maxFinals,
            maxPages: input.maxPages,
            checkReturns: input.checkReturns,
            reportVisit: input.reportVisit,
            prepareOrders: input.prepareOrders,
            pickupProvince: input.pickupProvince,
            invoiceDir: input.invoiceDir,
            redownloadMissingSlips: input.redownloadMissingSlips,
            pushToGsheet: input.pushToGsheet,
            signal
          },
          deps
        );

        const { needsHuman, aborted, ...shopResult } = outcome;
        status.results.push(shopResult);
        if (needsHuman) {
          keepForHuman = true;
          return finish(shopResult.error || 'Cần xử lý thủ công (/verify hoặc đăng nhập).', shopResult.error);
        }
        if (aborted || signal?.aborted) {
          const okCount = status.results.filter((r) => r.ok).length;
          return finish(`Đã dừng kiểm tra đơn hàng (${okCount}/${targets.length} shop).`);
        }
        emit();
      } finally {
        await deps.closeOrReturnShop?.({ tabId, sameTab, keepForHuman, signal });
      }

      if (i < targets.length - 1 && !signal?.aborted && timings.betweenShopsDelayMs > 0) {
        await sleepFn(timings.betweenShopsDelayMs, signal).catch(() => undefined);
      }
    }

    const okCount = status.results.filter((r) => r.ok).length;
    const failCount = status.results.length - okCount;
    const summary = `Hoàn tất kiểm tra đơn: ${okCount}/${targets.length} shop thành công${failCount > 0 ? `, ${failCount} lỗi` : ''}.`;
    return finish(summary, failCount === targets.length ? summary : null);
  } finally {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (leaseAcquired && leaseMode === 'hub' && deps.sidecar.leaseRelease) {
      try {
        const rel = await deps.sidecar.leaseRelease({ profileId: input.profileId });
        if (rel && !rel.released && rel.error) {
          deps.onLog?.(
            'warn',
            'orders',
            `Nhả lease Hub không thành công (${rel.accountKey}): ${rel.error}`
          );
        }
      } catch (err) {
        deps.onLog?.(
          'warn',
          'orders',
          `Nhả lease Hub lỗi (bỏ qua): ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }
}

// ===== Electron WebContents adapters =====

export function createWebContentsOrderTabOps(
  wc: WebContents,
  tabManager: TabManager,
  tabId: string
): OrdersCheckTabOps {
  return {
    isDestroyed: () => wc.isDestroyed(),
    getUrl: () => (wc.isDestroyed() ? '' : wc.getURL()),
    loadUrl: async (url, timeoutMs, signal) => {
      if (wc.isDestroyed()) throw new Error('Tab đã đóng');
      await wc.loadURL(url);
      await tabManager.waitForTabFinishLoad(tabId, timeoutMs, signal).catch(() => undefined);
    },
    trustedClick: (x, y) => trustedClick(wc, x, y),
    readOrderCount: () => execPageFn(wc, pageOrderCount),
    readListSignature: () => execPageFn(wc, pageListSignature),
    locateText: (selectors, reSrc) => execPageFn(wc, pageLocateByText, [selectors, reSrc]),
    scanOrders: async () => safeParseJsonArray<RawScrapedOrder>(await execPageFn(wc, pageScanOrders)),
    findNextPage: () => execPageFn(wc, pageFindNextPage),
    locateBlockingModalCheckbox: (exceptTitleReSrc = '') =>
      execPageFn(wc, pageLocateBlockingModalCheckbox, [exceptTitleReSrc]),
    locateBlockingModalButton: (exceptTitleReSrc = '') =>
      execPageFn(wc, pageLocateBlockingModalButton, [exceptTitleReSrc]),
    checkOverlay: (x, y) => execPageFn(wc, pageConLopPhuChan, [x ?? null, y ?? null]),
    locateReturnTab: () => execPageFn(wc, pageLocateReturnTab),
    locateReturnCaseTab: (reSrc) => execPageFn(wc, pageLocateReturnCaseTab, [reSrc]),
    readReturnSummaryText: () => execPageFn(wc, pageReturnSummaryText),
    readReturnRowCount: () => execPageFn(wc, pageReturnRowCount),
    readReturnListSignature: () => execPageFn(wc, pageReturnListSignature),
    countDropdownMenus: (reSrc) => execPageFn(wc, pageDemMenuHien, [reSrc]),
    locateSortButton: (idx) => execPageFn(wc, pageLocateSortButton, [idx]),
    locateSortOption: (reSrc) => execPageFn(wc, pageLocateSortOption, [reSrc]),
    scanReturnRows: async (maxRows, maxHtml) =>
      safeParseJsonArray<RawScrapedReturnRow>(await execPageFn(wc, pageScanReturnRows, [maxRows, maxHtml])),
    diagnoseReturnTab: () => execPageFn(wc, pageChanDoanTabTraHang, [MAX_RETURN_HEAD_HTML]),
    diagnoseSort: () => execPageFn(wc, pageChanDoanSapXep),
    diagnosePager: () => execPageFn(wc, pageChanDoanPagerTraHang, [MAX_RETURN_HEAD_HTML]),
    diagnoseReturnPage: () => execPageFn(wc, pageChanDoanTraHang)
  };
}

export function createWebContentsOrderDetailTabOps(
  wc: WebContents,
  tabManager: TabManager,
  tabId: string
): OrdersDetailTabOps {
  return {
    getUrl: () => (wc.isDestroyed() ? '' : wc.getURL()),
    waitFinishLoad: (timeoutMs, signal) =>
      tabManager.waitForTabFinishLoad(tabId, timeoutMs, signal).catch(() => undefined),
    loadUrl: async (url, timeoutMs, signal) => {
      if (wc.isDestroyed()) throw new Error('Tab chi tiết đã đóng');
      await wc.loadURL(url);
      await tabManager.waitForTabFinishLoad(tabId, timeoutMs, signal).catch(() => undefined);
    },
    readFinalAmount: () => execPageFn(wc, pageReadFinalAmount),
    diagnoseFinalAmount: () => execPageFn(wc, pageChanDoanUocTinh),
    readOrderProducts: async (maxItems) =>
      safeParseJsonArray<RawScrapedProduct>(await execPageFn(wc, pageReadOrderProducts, [maxItems])),
    close: async () => {
      tabManager.closeTab(tabId);
    }
  };
}

export interface RunOrdersCheckElectronOptions {
  input: OrdersCheckRunInput;
  sidecar: SidecarClient;
  sessionManager: SessionManager;
  tabManager: TabManager;
  profile: BrowserProfileDto;
  openShopFn: (rowKey: string) => Promise<FlowActionResult>;
  onStatusChange: (status: OrdersCheckRunStatusDto) => void;
  onLog: (level: LogLevel, source: string, message: string) => void;
  signal: AbortSignal;
}

export async function runOrdersCheckElectron(
  opts: RunOrdersCheckElectronOptions
): Promise<OrdersCheckRunStatusDto> {
  const { input, sidecar, sessionManager, tabManager, profile, openShopFn, onStatusChange, onLog, signal } = opts;

  const discovered = await sidecar.listShops(profile.id);
  const byRowKey = new Map(discovered.map((s) => [s.rowKey, s]));
  const targets: OrdersShopTarget[] = (input.shopRowKeys || []).map((rk) => {
    const match = byRowKey.get(rk);
    return {
      rowKey: rk,
      shopId: match?.shopId ?? null,
      shopName: match?.shopName ?? null,
      shopLogin: match?.shopLogin ?? null
    };
  });

  return runCheckOrdersMultiShop(
    { input, targets, signal },
    {
      openShop: (rk) => openShopFn(rk),
      createTabOps: (tabId) => {
        const wc = tabManager.getWebContents(tabId);
        if (!wc || wc.isDestroyed()) return null;
        return createWebContentsOrderTabOps(wc, tabManager, tabId);
      },
      prepareOps: (tabId) => {
        const wc = tabManager.getWebContents(tabId);
        if (!wc || wc.isDestroyed()) return null;
        return createWebContentsPrepareTabOps(wc, tabManager, tabId, profile.id);
      },
      openBackgroundDetailTab: async (url) => {
        const tab = await tabManager.openTab(profile, url, { activate: false, role: 'shop' });
        const wc = tabManager.getWebContents(tab.id);
        if (!wc || wc.isDestroyed()) {
          tabManager.closeTab(tab.id);
          throw new Error('Không mở được tab nền chi tiết đơn.');
        }
        return {
          tabId: tab.id,
          ops: createWebContentsOrderDetailTabOps(wc, tabManager, tab.id)
        };
      },
      verifyShopInfo: async (tabId, expectedShopId) => {
        const wc = tabManager.getWebContents(tabId);
        if (!wc || wc.isDestroyed()) {
          return { ok: false, error: 'Tab shop đã đóng.' };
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
          expectedShopId: expectedShopId ?? undefined,
          signal,
          onLog,
          logPrefix: `[${profile.name}] `
        });
        if (!info.ok) {
          const errText = info.error || 'Không đọc được thông tin shop.';
          const needsHuman = /401|đăng nhập|login|verify|xác minh/i.test(errText);
          if (needsHuman) tabManager.activateTab(tabId);
          return { ok: false, shopId: info.shopId, needsHuman: needsHuman || undefined, error: errText };
        }
        return { ok: true, shopId: info.shopId, shopName: info.shopName ?? null };
      },
      activateTab: (tabId) => tabManager.activateTab(tabId),
      closeOrReturnShop: async ({ tabId, sameTab, keepForHuman, signal: s }) => {
        const tab = tabManager.getTab(tabId);
        if (!tab || keepForHuman || tab.state.attentionRequired) return;
        if (sameTab) {
          const wc = tabManager.getWebContents(tabId);
          if (wc && !wc.isDestroyed() && !s?.aborted) {
            await wc.loadURL(PORTAL_SHOP_URL).catch(() => undefined);
            await tabManager.waitForTabFinishLoad(tabId, 20_000, s).catch(() => undefined);
          }
        } else if (tab.state.role !== 'picker') {
          tabManager.closeTab(tabId);
        }
      },
      sidecar: {
        prepareFinals: (p) => sidecar.ordersPrepareFinals(p),
        persistSync: (p) => sidecar.ordersPersistSync(p),
        getReturnCheckState: (p) => sidecar.ordersGetReturnCheckState(p),
        evalReturnPage: (p) => sidecar.ordersEvalReturnPage(p),
        commitReturnCheck: (p) => sidecar.ordersCommitReturnCheck(p),
        reportShopVisit: (p) => sidecar.ordersReportShopVisit(p),
        getProfileSettings: (pid) => sidecar.ordersGetProfileSettings(pid),
        decideAddressStep: (p) => sidecar.ordersDecideAddressStep(p),
        recordPickupAlert: (p) => sidecar.ordersRecordPickupAlert(p),
        dismissPickupAlert: (p) => sidecar.ordersDismissPickupAlert(p),
        recordPreparedOrder: (p) => sidecar.ordersRecordPreparedOrder(p),
        listMissingSlips: (p) => sidecar.ordersListMissingSlips(p),
        saveSlipPdf: (p) => sidecar.ordersSaveSlipPdf(p),
        pullGsheetConfigFromHub: () => sidecar.ordersPullGsheetConfigFromHub(),
        pushToGsheet: (p) => sidecar.ordersPushToGsheet(p),
        syncPickupAlerts: (p) => sidecar.ordersSyncPickupAlerts(p.profileId),
        leaseReserve: (p) => sidecar.ordersLeaseReserve(p.profileId),
        leaseHeartbeat: (p) => sidecar.ordersLeaseHeartbeat(p.profileId),
        leaseRelease: (p) => sidecar.ordersLeaseRelease(p.profileId)
      },
      onLog,
      onStatusChange
    }
  );
}
