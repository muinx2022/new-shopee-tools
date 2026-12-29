import type { WebContents } from 'electron';
import type { LogLevel } from '@new-shopee-tools/shared-contracts';
import { classifyShopeeTabAlert } from '../shopee-url-classifier';
import type { TabManager } from '../tab-manager';
import { trustedClick } from '../trusted-input';
import { execPageFn, pageLocateByText, type Point } from './page-scripts';
import {
  MAX_ORDER_PAGES,
  MODAL_GIAO_DON_HANG,
  MODAL_SUA_DIA_CHI,
  MODAL_THONG_TIN_CHI_TIET,
  NGHI_DO_LAI_PAGER_MS,
  ORDERS_URL,
  SHIPPING_SETTINGS_URL,
  SO_LAN_BAM_LAI_PAGER,
  pageAnyModalVisible,
  pageCheckboxCount,
  pageConLopPhuChan,
  pageDumpClickables,
  pageFetchSlipBase64,
  pageFindAddressEdit,
  pageFindNextPage,
  pageFindOtherAddressEdit,
  pageFindPrepareOrder,
  pageFindPrintInCardBySn,
  pageFirstUncheckedBox,
  pageListSignature,
  pageLocateBlockingModalButton,
  pageLocateBlockingModalCheckbox,
  pageLocateInModal,
  pageModalHasTitle,
  pageOrderCount,
  pagePrintButton,
  pageReadModalTracking,
  timNutTrangSau,
  trangThaiTruocBamLai,
  type AddressEditInfo,
  type CheckboxCountResult,
  type ModalActionTarget,
  type ModalElementLocation,
  type OtherAddressEditInfo,
  type PrepareOrderResult,
  type PrintInCardResult
} from './orders-page-scripts';

const TRAN_MODAL_CHAN = 6;
const TRAN_O_TICK_MODAL = 3;
const MAX_CHECKBOX_CLICKS = 8;

export interface OrdersPrepareTimings {
  pageLoadTimeoutMs: number;
  afterShippingLoadMs: number;
  addrTabTimeoutMs: number;
  afterAddrTabClickMs: number;
  addrFindTimeoutMs: number;
  addrPollMs: number;
  modalOpenTimeoutMs: number;
  modalPollMs: number;
  afterModalOpenMs: number;
  checkboxClickDelayMs: number;
  afterSaveClickMs: number;
  afterConfirmClickMs: number;
  verifyTagTimeoutMs: number;
  verifyTagPollMs: number;
  overlayWaitTimeoutMs: number;
  overlayPollMs: number;
  ordersStableTimeoutMs: number;
  ordersStablePollMs: number;
  afterTabClickMs: number;
  preparePollTimeoutMs: number;
  preparePollMs: number;
  shipModalTotalTimeoutMs: number;
  shipModalProbeTimeoutMs: number;
  shipModalProbePollMs: number;
  afterShipModalOpenMs: number;
  afterDropOffClickMs: number;
  detailModalTimeoutMs: number;
  detailModalPollMs: number;
  afterDetailModalOpenMs: number;
  trackingPollTimeoutMs: number;
  trackingPollMs: number;
  printLoopTimeoutMs: number;
  printWaitAfterClickMs: number;
  printWaitPollMs: number;
  printRetryGapMs: number;
  redownloadPopupTimeoutMs: number;
  slipUrlWaitTimeoutMs: number;
  slipUrlPollMs: number;
  slipLoadTimeoutMs: number;
  slipFetchTimeoutMs: number;
  slipFetchPollMs: number;
  pagerRetryDelayMs: number;
  listChangeTimeoutMs: number;
  listChangePollMs: number;
  betweenPagesDelayMs: number;
}

export const DEFAULT_ORDERS_PREPARE_TIMINGS: Readonly<OrdersPrepareTimings> = Object.freeze({
  pageLoadTimeoutMs: 20_000,
  afterShippingLoadMs: 1_000,
  addrTabTimeoutMs: 10_000,
  afterAddrTabClickMs: 1_200,
  addrFindTimeoutMs: 15_000,
  addrPollMs: 500,
  modalOpenTimeoutMs: 10_000,
  modalPollMs: 400,
  afterModalOpenMs: 800,
  checkboxClickDelayMs: 500,
  afterSaveClickMs: 1_200,
  afterConfirmClickMs: 1_000,
  verifyTagTimeoutMs: 20_000,
  verifyTagPollMs: 600,
  overlayWaitTimeoutMs: 3_000,
  overlayPollMs: 200,
  ordersStableTimeoutMs: 15_000,
  ordersStablePollMs: 500,
  afterTabClickMs: 1_200,
  preparePollTimeoutMs: 12_000,
  preparePollMs: 500,
  shipModalTotalTimeoutMs: 18_000,
  shipModalProbeTimeoutMs: 10_000,
  shipModalProbePollMs: 250,
  afterShipModalOpenMs: 800,
  afterDropOffClickMs: 600,
  detailModalTimeoutMs: 15_000,
  detailModalPollMs: 500,
  afterDetailModalOpenMs: 1_000,
  trackingPollTimeoutMs: 90_000,
  trackingPollMs: 1_000,
  printLoopTimeoutMs: 120_000,
  printWaitAfterClickMs: 8_000,
  printWaitPollMs: 400,
  printRetryGapMs: 800,
  redownloadPopupTimeoutMs: 30_000,
  slipUrlWaitTimeoutMs: 10_000,
  slipUrlPollMs: 300,
  slipLoadTimeoutMs: 15_000,
  slipFetchTimeoutMs: 25_000,
  slipFetchPollMs: 800,
  pagerRetryDelayMs: NGHI_DO_LAI_PAGER_MS,
  listChangeTimeoutMs: 10_000,
  listChangePollMs: 300,
  betweenPagesDelayMs: 1_000
});

export interface OrdersPrepareTabOps {
  isDestroyed: () => boolean;
  getUrl: () => string;
  loadUrl: (url: string, timeoutMs: number, signal?: AbortSignal) => Promise<void>;
  waitFinishLoad: (tabId: string, timeoutMs: number, signal?: AbortSignal) => Promise<void>;
  trustedClick: (x: number, y: number) => Promise<void>;
  locateText: (selectors: string[], reSrc: string) => Promise<Point | null>;
  locateBlockingModalCheckbox: (exceptTitleReSrc?: string) => Promise<ModalActionTarget | null>;
  locateBlockingModalButton: (exceptTitleReSrc?: string) => Promise<ModalActionTarget | null>;
  checkOverlay: (x?: number | null, y?: number | null) => Promise<string>;
  // Address
  findAddressEdit: (province: string) => Promise<AddressEditInfo | null>;
  findOtherAddressEdit: () => Promise<OtherAddressEditInfo>;
  modalHasTitle: (reSrc: string) => Promise<boolean>;
  anyModalVisible: () => Promise<boolean>;
  locateInModal: (
    titleReSrc: string,
    selectors: string[],
    textReSrc: string
  ) => Promise<ModalElementLocation | null>;
  firstUncheckedBox: (skipReturn: boolean) => Promise<Point | null>;
  checkboxCount: () => Promise<CheckboxCountResult | null>;
  // Orders / prepare / slip redownload
  readOrderCount: () => Promise<number>;
  readListSignature: () => Promise<string>;
  findNextPage: () => Promise<Point | null>;
  findPrepareOrder: () => Promise<PrepareOrderResult | null>;
  readModalTracking: () => Promise<string>;
  findPrintButton: () => Promise<Point | null>;
  findPrintInCardBySn: (orderSn: string) => Promise<PrintInCardResult>;
  dumpClickables?: () => Promise<string>;
  // Popup slip tab helpers
  getSelfTabId: () => string;
  listTabIds: () => string[];
  getTabUrl: (tabId: string) => string;
  fetchSlipBase64: (tabId: string) => Promise<string>;
  closeTab: (tabId: string) => Promise<void>;
}

export interface OrdersPrepareFlowOptions {
  timings?: Partial<OrdersPrepareTimings>;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onLog?: (level: LogLevel, source: string, message: string) => void;
  logPrefix?: string;
  signal?: AbortSignal;
  maxPages?: number;
}

export interface SetPickupAddressResult {
  ok: boolean;
  reason: string;
  captcha?: boolean;
  authAlert?: 'verify' | 'login';
  daBamLuu?: boolean;
}

export interface SetPickupAddressOtherResult {
  ok: boolean;
  reason: string;
  captcha?: boolean;
  authAlert?: 'verify' | 'login';
}

export type PrepareOneOrderStatus =
  | 'prepared'
  | 'no_order'
  | 'prepare_blocked'
  | 'captcha'
  | 'error';

export interface PrepareOneOrderResult {
  status: PrepareOneOrderStatus;
  orderCode?: string;
  tracking?: string;
  slipTabUrl?: string;
  slipBase64?: string;
  authAlert?: 'verify' | 'login';
  error?: string;
}

export interface RedownloadSlipResult {
  found: boolean;
  hasPrint: boolean;
  slipBase64: string;
  slipTabUrl?: string;
  captcha?: boolean;
  authAlert?: 'verify' | 'login';
  error?: string;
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

function resolveTimings(overrides?: Partial<OrdersPrepareTimings>): OrdersPrepareTimings {
  return { ...DEFAULT_ORDERS_PREPARE_TIMINGS, ...(overrides ?? {}) };
}

async function waitOverlayClear(
  ops: OrdersPrepareTabOps,
  timings: OrdersPrepareTimings,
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

async function dismissBlockingModalsExcept(
  ops: OrdersPrepareTabOps,
  timings: OrdersPrepareTimings,
  now: () => number,
  sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>,
  exceptTitleReSrc: string,
  onLog?: (level: LogLevel, source: string, message: string) => void,
  logPrefix = '',
  signal?: AbortSignal
): Promise<number> {
  let closed = 0;
  try {
    for (let i = 0; i < TRAN_MODAL_CHAN; i++) {
      if (signal?.aborted) break;
      let ticked = 0;
      let lastCb: ModalActionTarget | null = null;
      for (let k = 0; k < TRAN_O_TICK_MODAL; k++) {
        const cb = await ops.locateBlockingModalCheckbox(exceptTitleReSrc);
        if (!cb) break;
        lastCb = cb;
        await ops.trustedClick(cb.x, cb.y);
        await sleepFn(400, signal);
        ticked++;
      }
      if (ticked > 0) {
        onLog?.(
          'info',
          'orders',
          `${logPrefix}Modal "${lastCb?.title || '(không tiêu đề)'}": đã tick ${ticked} ô xác nhận.`
        );
      }

      const btn = await ops.locateBlockingModalButton(exceptTitleReSrc);
      if (!btn) break;
      await ops.trustedClick(btn.x, btn.y);
      const overlayLeft = await waitOverlayClear(ops, timings, now, sleepFn, null, null, signal);
      if (overlayLeft) {
        onLog?.('warn', 'orders', `${logPrefix}Sau khi đóng modal vẫn còn lớp phủ: ${overlayLeft}`);
      }
      const stillOpen = await ops.locateBlockingModalButton(exceptTitleReSrc);
      if (stillOpen && stillOpen.title === btn.title) {
        onLog?.(
          'warn',
          'orders',
          `${logPrefix}Modal "${btn.title || '(không tiêu đề)'}" không đóng được bằng "${btn.label}".`
        );
        break;
      }
      closed++;
      onLog?.(
        'info',
        'orders',
        `${logPrefix}Đã đóng modal/tour "${btn.title || '(không tiêu đề)'}" bằng "${btn.label}".`
      );
      if (!stillOpen) break;
    }
  } catch (err) {
    if (signal?.aborted) return closed;
    onLog?.(
      'warn',
      'orders',
      `${logPrefix}Dọn modal chắn lỗi (bỏ qua): ${err instanceof Error ? err.message : String(err)}`
    );
  }
  return closed;
}

async function waitOrdersStable(
  ops: OrdersPrepareTabOps,
  timings: OrdersPrepareTimings,
  now: () => number,
  sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<void> {
  const dl = now() + timeoutMs;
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
  ops: OrdersPrepareTabOps,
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
      sig = (await ops.readListSignature()) || '';
    } catch {
      sig = '';
    }
    if (sig.indexOf('0|') === 0) continue;
    if (sig && sig !== before) return true;
  }
  return false;
}

function findNewPopupTabId(ops: OrdersPrepareTabOps, beforeSet: Set<string>): string | null {
  const selfId = ops.getSelfTabId();
  const ids = ops.listTabIds();
  for (const id of ids) {
    if (id !== selfId && !beforeSet.has(id)) {
      return id;
    }
  }
  return null;
}

async function captureAndFetchSlip(
  ops: OrdersPrepareTabOps,
  slipTabId: string,
  timings: OrdersPrepareTimings,
  now: () => number,
  sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>,
  signal?: AbortSignal
): Promise<{ slipTabUrl: string; slipBase64: string }> {
  let slipUrl = '';
  let slipB64 = '';
  try {
    try {
      slipUrl = ops.getTabUrl(slipTabId) || '';
    } catch {
      slipUrl = '';
    }
    const ud = now() + timings.slipUrlWaitTimeoutMs;
    while (now() < ud) {
      if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
      try {
        slipUrl = ops.getTabUrl(slipTabId) || slipUrl;
        if (slipUrl.indexOf('awbprint') >= 0) break;
      } catch {
        break;
      }
      await sleepFn(timings.slipUrlPollMs, signal);
    }

    await ops.waitFinishLoad(slipTabId, timings.slipLoadTimeoutMs, signal).catch(() => undefined);

    const fd = now() + timings.slipFetchTimeoutMs;
    while (now() < fd) {
      if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
      try {
        slipB64 = (await ops.fetchSlipBase64(slipTabId)) || '';
      } catch {
        slipB64 = '';
      }
      if (slipB64) break;
      await sleepFn(timings.slipFetchPollMs, signal);
    }
  } finally {
    await ops.closeTab(slipTabId).catch(() => undefined);
  }
  return { slipTabUrl: slipUrl, slipBase64: slipB64 };
}

// ===== Port của flow-address.js =====

async function thuDatDiaChi(
  ops: OrdersPrepareTabOps,
  province: string,
  donModalTruoc: boolean,
  timings: OrdersPrepareTimings,
  now: () => number,
  sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>,
  onLog?: (level: LogLevel, source: string, message: string) => void,
  logPrefix = '',
  signal?: AbortSignal
): Promise<SetPickupAddressResult> {
  await ops.loadUrl(SHIPPING_SETTINGS_URL, timings.pageLoadTimeoutMs, signal).catch(() => undefined);
  const url = ops.getUrl() || '';
  const authAlert = classifyShopeeTabAlert(url);
  if (authAlert) {
    return {
      ok: false,
      reason: authAlert === 'verify' ? 'captcha' : 'login',
      captcha: true,
      authAlert
    };
  }

  await sleepFn(timings.afterShippingLoadMs, signal);
  if (donModalTruoc) {
    await dismissBlockingModalsExcept(
      ops,
      timings,
      now,
      sleepFn,
      MODAL_SUA_DIA_CHI,
      onLog,
      logPrefix,
      signal
    );
  }

  // Tab "Địa Chỉ"
  let addrTab: Point | null = null;
  const dl0 = now() + timings.addrTabTimeoutMs;
  while (now() < dl0) {
    if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
    addrTab = await ops
      .locateText([".eds-tabs__nav-tab", "[role='tab']", 'div', 'span', 'a'], 'dia chi')
      .catch(() => null);
    if (addrTab) break;
    await sleepFn(timings.addrPollMs, signal);
  }
  if (addrTab) {
    await ops.trustedClick(addrTab.x, addrTab.y);
    await sleepFn(timings.afterAddrTabClickMs, signal);
  }

  // Địa chỉ khớp tỉnh
  let info: AddressEditInfo | null = null;
  const dl = now() + timings.addrFindTimeoutMs;
  while (now() < dl) {
    if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
    info = await ops.findAddressEdit(province).catch(() => null);
    if (info && info.found) break;
    await sleepFn(timings.addrPollMs, signal);
  }
  if (!info || !info.found) {
    const reason = `không thấy địa chỉ khớp tỉnh ${province}`;
    onLog?.('warn', 'orders', `${logPrefix}${reason} — bỏ đặt địa chỉ lấy hàng.`);
    return { ok: false, reason };
  }
  // KHÔNG return sớm khi đã là pickup: vẫn mở Sửa để đảm bảo đủ 3 dấu tick (mặc định + lấy hàng + trả hàng).
  if (!info.hasEdit) {
    const reason = info.hasTag
      ? `địa chỉ ${province} đã là địa chỉ lấy hàng (không có nút Sửa)`
      : `không thấy nút Sửa của địa chỉ ${province}`;
    onLog?.(info.hasTag ? 'info' : 'warn', 'orders', `${logPrefix}${reason}.`);
    return { ok: info.hasTag, reason: info.hasTag ? '' : reason };
  }

  await ops.trustedClick(info.x, info.y);

  // Modal "Sửa Địa chỉ"
  let hasModal = false;
  const dlm = now() + timings.modalOpenTimeoutMs;
  while (now() < dlm) {
    if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
    hasModal = await ops.modalHasTitle(MODAL_SUA_DIA_CHI).catch(() => false);
    if (hasModal) break;
    await sleepFn(timings.modalPollMs, signal);
  }
  if (!hasModal) {
    const reason = 'không mở được modal Sửa Địa chỉ';
    onLog?.('warn', 'orders', `${logPrefix}${reason}.`);
    return { ok: false, reason };
  }
  await sleepFn(timings.afterModalOpenMs, signal);

  // Tick TẤT CẢ checkbox cần (mặc định + lấy hàng + trả hàng)
  let cbGuard = 0;
  while (cbGuard < MAX_CHECKBOX_CLICKS) {
    if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
    cbGuard++;
    const un = await ops.firstUncheckedBox(false).catch(() => null);
    if (!un) break;
    await ops.trustedClick(un.x, un.y);
    await sleepFn(timings.checkboxClickDelayMs, signal);
  }
  const cnt = await ops.checkboxCount().catch(() => null);
  if (!cnt || cnt.total === 0) {
    const reason = 'không thấy checkbox trong modal Sửa Địa chỉ';
    onLog?.('warn', 'orders', `${logPrefix}${reason}.`);
    return { ok: false, reason };
  }
  onLog?.(
    'info',
    'orders',
    `${logPrefix}Đã đảm bảo ${cnt.done}/${cnt.total} checkbox địa chỉ có dấu tick.`
  );
  // CỔNG THẬT: overlay/tour nuốt cú tick thì done < total — cấm bấm Lưu thiếu dấu.
  if (cnt.done < cnt.total) {
    return {
      ok: false,
      reason: `chỉ tick được ${cnt.done}/${cnt.total} checkbox (cú tick bị nuốt — lớp phủ?)`
    };
  }

  // Lưu
  const save = await ops
    .locateInModal(MODAL_SUA_DIA_CHI, ['.eds-modal__footer button', 'button', "[role='button']"], '^luu$')
    .catch(() => null);
  if (!save) {
    const reason = 'không thấy nút Lưu';
    onLog?.('warn', 'orders', `${logPrefix}${reason}.`);
    return { ok: false, reason };
  }
  await ops.trustedClick(save.x, save.y);
  await sleepFn(timings.afterSaveClickMs, signal);

  // Hộp xác nhận "Đồng ý" (không phải lúc nào cũng hiện)
  const confirm = await ops
    .locateText(['.eds-modal__footer button', 'button', "[role='button']"], '^dong y$')
    .catch(() => null);
  if (confirm) {
    await ops.trustedClick(confirm.x, confirm.y);
    await sleepFn(timings.afterConfirmClickMs, signal);
  }

  // XÁC MINH LẠI sau Lưu: địa chỉ khớp tỉnh PHẢI mang tag "Địa chỉ lấy hàng" trong 20s
  let sau: AddressEditInfo | null = null;
  const vdl = now() + timings.verifyTagTimeoutMs;
  while (now() < vdl) {
    if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
    sau = await ops.findAddressEdit(province).catch(() => null);
    if (sau && sau.found && sau.hasTag) break;
    await sleepFn(timings.verifyTagPollMs, signal);
  }
  if (!sau || !sau.found || !sau.hasTag) {
    return {
      ok: false,
      daBamLuu: true,
      reason: `đã bấm Lưu nhưng địa chỉ ${province} CHƯA mang tag 'Địa chỉ lấy hàng' (lưu không ăn?)`
    };
  }

  onLog?.(
    'success',
    'orders',
    `${logPrefix}Đã đặt địa chỉ lấy hàng = ${province} (đã xác minh tag trên danh sách).`
  );
  return { ok: true, reason: '' };
}

export async function setPickupAddressForShop(
  ops: OrdersPrepareTabOps,
  province: string,
  opts: OrdersPrepareFlowOptions = {}
): Promise<SetPickupAddressResult> {
  const timings = resolveTimings(opts.timings);
  const now = opts.now ?? (() => Date.now());
  const sleepFn = opts.sleep ?? defaultSleep;
  const logPrefix = opts.logPrefix ?? '';

  let kq = await thuDatDiaChi(
    ops,
    province,
    true,
    timings,
    now,
    sleepFn,
    opts.onLog,
    logPrefix,
    opts.signal
  );
  if (kq.captcha) return kq;

  if (!kq.ok) {
    const daDong = await dismissBlockingModalsExcept(
      ops,
      timings,
      now,
      sleepFn,
      MODAL_SUA_DIA_CHI,
      opts.onLog,
      logPrefix,
      opts.signal
    );
    if (daDong > 0 || kq.daBamLuu) {
      opts.onLog?.(
        'info',
        'orders',
        `${logPrefix}${daDong > 0 ? `Đã đóng ${daDong} modal chắn` : 'Lượt 1 đã Lưu mà chưa thấy tag'} — thử đặt địa chỉ lại.`
      );
      kq = await thuDatDiaChi(
        ops,
        province,
        true,
        timings,
        now,
        sleepFn,
        opts.onLog,
        logPrefix,
        opts.signal
      );
      if (kq.captcha) return kq;
    }
  }
  if (!kq.ok) {
    opts.onLog?.('warn', 'orders', `${logPrefix}Đặt địa chỉ vẫn hỏng: ${kq.reason}`);
  }
  return kq;
}

export async function setPickupAddressToOther(
  ops: OrdersPrepareTabOps,
  opts: OrdersPrepareFlowOptions = {}
): Promise<SetPickupAddressOtherResult> {
  const timings = resolveTimings(opts.timings);
  const now = opts.now ?? (() => Date.now());
  const sleepFn = opts.sleep ?? defaultSleep;
  const logPrefix = opts.logPrefix ?? '';

  await ops.loadUrl(SHIPPING_SETTINGS_URL, timings.pageLoadTimeoutMs, opts.signal).catch(() => undefined);
  const url = ops.getUrl() || '';
  const authAlert = classifyShopeeTabAlert(url);
  if (authAlert) {
    return {
      ok: false,
      reason: authAlert === 'verify' ? 'captcha' : 'login',
      captcha: true,
      authAlert
    };
  }

  await sleepFn(timings.afterShippingLoadMs, opts.signal);
  await dismissBlockingModalsExcept(
    ops,
    timings,
    now,
    sleepFn,
    MODAL_SUA_DIA_CHI,
    opts.onLog,
    logPrefix,
    opts.signal
  );

  let addrTab: Point | null = null;
  const dl0 = now() + timings.addrTabTimeoutMs;
  while (now() < dl0) {
    if (opts.signal?.aborted) throw new Error('Đã dừng bởi người dùng');
    addrTab = await ops
      .locateText([".eds-tabs__nav-tab", "[role='tab']", 'div', 'span', 'a'], 'dia chi')
      .catch(() => null);
    if (addrTab) break;
    await sleepFn(timings.addrPollMs, opts.signal);
  }
  if (addrTab) {
    await ops.trustedClick(addrTab.x, addrTab.y);
    await sleepFn(timings.afterAddrTabClickMs, opts.signal);
  }

  let info: OtherAddressEditInfo | null = null;
  const dl = now() + timings.addrFindTimeoutMs;
  while (now() < dl) {
    if (opts.signal?.aborted) throw new Error('Đã dừng bởi người dùng');
    info = await ops.findOtherAddressEdit().catch(() => null);
    if (info && info.found) break;
    await sleepFn(timings.addrPollMs, opts.signal);
  }
  if (!info || !info.found || !info.hasEdit) {
    const reason = 'không thấy địa chỉ khác (không mang tag lấy hàng)';
    opts.onLog?.('info', 'orders', `${logPrefix}${reason} — bỏ qua set về địa chỉ khác.`);
    return { ok: false, reason };
  }

  await ops.trustedClick(info.x, info.y);

  let hasModal = false;
  const dlm = now() + timings.modalOpenTimeoutMs;
  while (now() < dlm) {
    if (opts.signal?.aborted) throw new Error('Đã dừng bởi người dùng');
    hasModal = await ops.modalHasTitle(MODAL_SUA_DIA_CHI).catch(() => false);
    if (hasModal) break;
    await sleepFn(timings.modalPollMs, opts.signal);
  }
  if (!hasModal) {
    const reason = 'không mở được modal Sửa Địa chỉ (set khác)';
    opts.onLog?.('warn', 'orders', `${logPrefix}${reason}.`);
    return { ok: false, reason };
  }
  await sleepFn(timings.afterModalOpenMs, opts.signal);

  // Tick CHỈ 2 (mặc định + lấy hàng) — skipReturn=true: GIỮ "trả hàng" ở địa chỉ mặc định.
  let cbGuard = 0;
  while (cbGuard < MAX_CHECKBOX_CLICKS) {
    if (opts.signal?.aborted) throw new Error('Đã dừng bởi người dùng');
    cbGuard++;
    const un = await ops.firstUncheckedBox(true).catch(() => null);
    if (!un) break;
    await ops.trustedClick(un.x, un.y);
    await sleepFn(timings.checkboxClickDelayMs, opts.signal);
  }

  const save = await ops
    .locateInModal(MODAL_SUA_DIA_CHI, ['.eds-modal__footer button', 'button', "[role='button']"], '^luu$')
    .catch(() => null);
  if (!save) {
    const reason = 'không thấy nút Lưu (set khác)';
    opts.onLog?.('warn', 'orders', `${logPrefix}${reason}.`);
    return { ok: false, reason };
  }
  await ops.trustedClick(save.x, save.y);
  await sleepFn(timings.afterSaveClickMs, opts.signal);

  const confirm = await ops
    .locateText(['.eds-modal__footer button', 'button', "[role='button']"], '^dong y$')
    .catch(() => null);
  if (confirm) {
    await ops.trustedClick(confirm.x, confirm.y);
    await sleepFn(timings.afterConfirmClickMs, opts.signal);
  }

  opts.onLog?.(
    'info',
    'orders',
    `${logPrefix}Đã set địa chỉ lấy hàng VỀ địa chỉ khác (giữ trả hàng ở địa chỉ mặc định).`
  );
  return { ok: true, reason: '' };
}

// ===== Port của flow-orders.js: doPrepareOneOrder & doRedownloadSlip =====

export async function prepareOneOrder(
  ops: OrdersPrepareTabOps,
  opts: OrdersPrepareFlowOptions = {}
): Promise<PrepareOneOrderResult> {
  const timings = resolveTimings(opts.timings);
  const now = opts.now ?? (() => Date.now());
  const sleepFn = opts.sleep ?? defaultSleep;
  const logPrefix = opts.logPrefix ?? '';
  const signal = opts.signal;

  await ops.loadUrl(ORDERS_URL, timings.pageLoadTimeoutMs, signal).catch(() => undefined);
  const url = ops.getUrl() || '';
  const authAlert = classifyShopeeTabAlert(url);
  if (authAlert) {
    return { status: 'captcha', authAlert, error: url };
  }

  await waitOrdersStable(ops, timings, now, sleepFn, timings.ordersStableTimeoutMs, signal);

  // Tab "Chờ lấy hàng"
  const toShipTab = await ops
    .locateText(["[role='tab']", '.eds-tabs__nav-tab', 'a', 'div', 'span'], '^cho lay hang')
    .catch(() => null);
  if (toShipTab) {
    await ops.trustedClick(toShipTab.x, toShipTab.y);
    await sleepFn(timings.afterTabClickMs, signal);
    await waitOrdersStable(ops, timings, now, sleepFn, timings.ordersStableTimeoutMs, signal);
  }

  let prep: PrepareOrderResult | null = null;
  const dl = now() + timings.preparePollTimeoutMs;
  while (now() < dl) {
    if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
    prep = await ops.findPrepareOrder().catch(() => null);
    if (prep && !prep.thieuMa) break;
    await sleepFn(timings.preparePollMs, signal);
  }
  if (!prep) {
    return { status: 'no_order' };
  }
  if (prep.thieuMa || !prep.orderCode) {
    const error =
      "card có nút 'Chuẩn bị hàng' nhưng KHÔNG đọc được mã đơn (.order-sn đổi markup?) — DỪNG bước chuẩn bị hàng của shop này.";
    opts.onLog?.('warn', 'orders', `${logPrefix}⚠ ${error}`);
    return { status: 'prepare_blocked', error };
  }
  const orderCode = prep.orderCode;

  // Modal "Giao Đơn Hàng" — kiểm tra anyModalVisible TRƯỚC mỗi cú click để không click trúng mask
  let hasShip = false;
  let shipAttempts = 0;
  const shipDeadline = now() + timings.shipModalTotalTimeoutMs;
  while (!hasShip && now() < shipDeadline && shipAttempts < 4) {
    if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
    hasShip = await ops.modalHasTitle(MODAL_GIAO_DON_HANG).catch(() => false);
    if (hasShip) break;
    const coModal = await ops.anyModalVisible().catch(() => false);
    if (coModal) {
      await sleepFn(500, signal);
      continue;
    }

    shipAttempts++;
    await ops.trustedClick(prep.x, prep.y);
    const probeDeadline = now() + timings.shipModalProbeTimeoutMs;
    while (now() < probeDeadline) {
      if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
      hasShip = await ops.modalHasTitle(MODAL_GIAO_DON_HANG).catch(() => false);
      if (hasShip) break;
      await sleepFn(timings.shipModalProbePollMs, signal);
    }
    if (!hasShip) await sleepFn(500, signal);
  }

  if (!hasShip) {
    const diag = (await ops.dumpClickables?.().catch(() => '')) || '';
    const error = `không mở được modal Giao Đơn Hàng (đơn ${orderCode})${diag ? ` — clickable: ${diag}` : ''}`;
    opts.onLog?.('error', 'orders', `${logPrefix}${error}`);
    return { status: 'error', orderCode, error };
  }
  await sleepFn(timings.afterShipModalOpenMs, signal);

  // Chọn "tự mang hàng tới Bưu cục" (nếu chưa selected)
  const drop = await ops
    .locateInModal(
      MODAL_GIAO_DON_HANG,
      ['div', 'label', "[role='radio']", 'span'],
      'tu mang hang toi buu cuc'
    )
    .catch(() => null);
  if (drop && !drop.selected) {
    await ops.trustedClick(drop.x, drop.y);
    await sleepFn(timings.afterDropOffClickMs, signal);
  }

  // "Xác nhận"
  const conf = await ops
    .locateInModal(
      MODAL_GIAO_DON_HANG,
      ['.eds-modal__footer button', 'button', "[role='button']"],
      '^xac nhan$'
    )
    .catch(() => null);
  if (!conf) {
    const error = `không thấy nút Xác nhận (đơn ${orderCode})`;
    opts.onLog?.('error', 'orders', `${logPrefix}${error}`);
    return { status: 'error', orderCode, error };
  }
  await ops.trustedClick(conf.x, conf.y);

  // Modal "Thông Tin Chi Tiết"
  let hasDetail = false;
  const dl2 = now() + timings.detailModalTimeoutMs;
  while (now() < dl2) {
    if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
    hasDetail = await ops.modalHasTitle(MODAL_THONG_TIN_CHI_TIET).catch(() => false);
    if (hasDetail) break;
    await sleepFn(timings.detailModalPollMs, signal);
  }
  if (!hasDetail) {
    const error = `không mở được modal Thông Tin Chi Tiết (đơn ${orderCode})`;
    opts.onLog?.('error', 'orders', `${logPrefix}${error}`);
    return { status: 'error', orderCode, error };
  }
  await sleepFn(timings.afterDetailModalOpenMs, signal);

  // Poll mã vận đơn trong modal tối đa 90s
  let tracking = '';
  const trd = now() + timings.trackingPollTimeoutMs;
  while (now() < trd) {
    if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
    try {
      tracking = (await ops.readModalTracking()) || '';
    } catch {
      tracking = '';
    }
    if (tracking) break;
    await sleepFn(timings.trackingPollMs, signal);
  }
  if (tracking) {
    opts.onLog?.('info', 'orders', `${logPrefix}Mã vận đơn (đơn ${orderCode}): ${tracking}`);
  }

  // Bấm "In phiếu giao" lặp tới khi tab popup mới (awbprint) xuất hiện (tối đa 120s)
  opts.onLog?.('info', 'orders', `${logPrefix}Modal Chi Tiết mở — tìm + bấm 'In phiếu giao'...`);
  const beforeTabIds = new Set(ops.listTabIds());
  let slipTabId: string | null = null;
  let printTries = 0;
  const printDeadline = now() + timings.printLoopTimeoutMs;
  while (!slipTabId && now() < printDeadline) {
    if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
    slipTabId = findNewPopupTabId(ops, beforeTabIds);
    if (slipTabId) break;

    const pbtn = await ops.findPrintButton().catch(() => null);
    printTries++;
    if (pbtn) {
      await ops.trustedClick(pbtn.x, pbtn.y);
      if (printTries <= 2) {
        opts.onLog?.(
          'info',
          'orders',
          `${logPrefix}Đã bấm 'In phiếu giao' tại (${pbtn.x},${pbtn.y}) — chờ tab phiếu...`
        );
      }
    } else if (printTries <= 2) {
      opts.onLog?.(
        'info',
        'orders',
        `${logPrefix}CHƯA thấy nút 'In phiếu giao' (data-testid=print-button) — thử lại...`
      );
    }

    const wt = now() + timings.printWaitAfterClickMs;
    while (!slipTabId && now() < wt) {
      if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
      slipTabId = findNewPopupTabId(ops, beforeTabIds);
      if (slipTabId) break;
      await sleepFn(timings.printWaitPollMs, signal);
    }
    if (!slipTabId) await sleepFn(timings.printRetryGapMs, signal);
  }

  if (!slipTabId) {
    const error = `không mở được tab phiếu giao sau ${printTries} lần bấm (đơn ${orderCode})`;
    opts.onLog?.('error', 'orders', `${logPrefix}${error}`);
    return { status: 'error', orderCode, tracking, error };
  }

  opts.onLog?.('info', 'orders', `${logPrefix}Đã bắt được tab phiếu (sau ${printTries} lần bấm).`);
  const { slipTabUrl, slipBase64 } = await captureAndFetchSlip(
    ops,
    slipTabId,
    timings,
    now,
    sleepFn,
    signal
  );

  return {
    status: 'prepared',
    orderCode,
    tracking,
    slipTabUrl,
    slipBase64
  };
}

export async function redownloadSlipForOrder(
  ops: OrdersPrepareTabOps,
  orderSn: string,
  opts: OrdersPrepareFlowOptions = {}
): Promise<RedownloadSlipResult> {
  const cleanSn = (orderSn || '').trim();
  if (!cleanSn) {
    return { found: false, hasPrint: false, slipBase64: '' };
  }

  const timings = resolveTimings(opts.timings);
  const now = opts.now ?? (() => Date.now());
  const sleepFn = opts.sleep ?? defaultSleep;
  const logPrefix = opts.logPrefix ?? '';
  const signal = opts.signal;
  const maxPages = Math.min(Math.max(1, opts.maxPages ?? MAX_ORDER_PAGES), MAX_ORDER_PAGES);

  await ops.loadUrl(ORDERS_URL, timings.pageLoadTimeoutMs, signal).catch(() => undefined);
  const url = ops.getUrl() || '';
  const authAlert = classifyShopeeTabAlert(url);
  if (authAlert) {
    return { found: false, hasPrint: false, slipBase64: '', captcha: true, authAlert, error: url };
  }

  await waitOrdersStable(ops, timings, now, sleepFn, timings.ordersStableTimeoutMs, signal);

  // Sang tab "Tất cả"
  const allTab = await ops
    .locateText(["[role='tab']", '.eds-tabs__nav-tab', 'a', 'div', 'span'], '^tat ca$')
    .catch(() => null);
  if (allTab) {
    await ops.trustedClick(allTab.x, allTab.y);
    await sleepFn(timings.afterTabClickMs, signal);
    await waitOrdersStable(ops, timings, now, sleepFn, timings.ordersStableTimeoutMs, signal);
  }

  let loc: PrintInCardResult = { found: false, hasPrint: false, x: 0, y: 0 };
  let pageNo = 0;

  while (pageNo < maxPages) {
    if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
    pageNo++;
    await waitOrdersStable(ops, timings, now, sleepFn, timings.ordersStableTimeoutMs, signal);
    loc = (await ops.findPrintInCardBySn(cleanSn).catch(() => null)) ?? {
      found: false,
      hasPrint: false,
      x: 0,
      y: 0
    };
    if (loc.found) break;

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
      ops,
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
          ops,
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
        ops,
        sigBefore,
        timings.listChangeTimeoutMs,
        timings.listChangePollMs,
        now,
        sleepFn,
        signal
      );
    }

    if (!changed) {
      opts.onLog?.(
        'warn',
        'orders',
        `${logPrefix}Tải lại phiếu: lật sang trang ${pageNo + 1} trượt — chỉ duyệt được ${pageNo} trang, đơn ${cleanSn} có thể nằm sâu hơn.`
      );
      break;
    }
    await sleepFn(timings.betweenPagesDelayMs, signal);
  }

  if (!loc.found) {
    opts.onLog?.(
      'info',
      'orders',
      `${logPrefix}Tải lại phiếu: không thấy đơn ${cleanSn} trong danh sách (shop khác / quá cũ).`
    );
    return { found: false, hasPrint: false, slipBase64: '' };
  }
  if (!loc.hasPrint) {
    opts.onLog?.(
      'info',
      'orders',
      `${logPrefix}Tải lại phiếu: đơn ${cleanSn} chưa có nút In phiếu (chưa chuẩn bị hàng?).`
    );
    return { found: true, hasPrint: false, slipBase64: '' };
  }

  const beforeTabIds = new Set(ops.listTabIds());
  await ops.trustedClick(loc.x, loc.y);

  let slipTabId: string | null = null;
  const printDeadline = now() + timings.redownloadPopupTimeoutMs;
  while (!slipTabId && now() < printDeadline) {
    if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
    slipTabId = findNewPopupTabId(ops, beforeTabIds);
    if (slipTabId) break;
    await sleepFn(timings.printWaitPollMs, signal);
  }

  if (!slipTabId) {
    opts.onLog?.('warn', 'orders', `${logPrefix}Tải lại phiếu: không mở được tab phiếu (đơn ${cleanSn}).`);
    return { found: true, hasPrint: true, slipBase64: '', error: 'không mở được tab phiếu giao' };
  }

  const { slipTabUrl, slipBase64 } = await captureAndFetchSlip(
    ops,
    slipTabId,
    timings,
    now,
    sleepFn,
    signal
  );
  return { found: true, hasPrint: true, slipBase64, slipTabUrl };
}

// ===== Electron WebContents adapter =====

export function createWebContentsPrepareTabOps(
  wc: WebContents,
  tabManager: TabManager,
  tabId: string,
  profileId: number
): OrdersPrepareTabOps {
  return {
    isDestroyed: () => wc.isDestroyed(),
    getUrl: () => (wc.isDestroyed() ? '' : wc.getURL()),
    loadUrl: async (url, timeoutMs, signal) => {
      if (wc.isDestroyed()) throw new Error('Tab đã đóng');
      await wc.loadURL(url);
      await tabManager.waitForTabFinishLoad(tabId, timeoutMs, signal).catch(() => undefined);
    },
    waitFinishLoad: (targetTabId, timeoutMs, signal) =>
      tabManager.waitForTabFinishLoad(targetTabId, timeoutMs, signal).catch(() => undefined),
    trustedClick: (x, y) => trustedClick(wc, x, y),
    locateText: (selectors, reSrc) => execPageFn(wc, pageLocateByText, [selectors, reSrc]),
    locateBlockingModalCheckbox: (exceptTitleReSrc = '') =>
      execPageFn(wc, pageLocateBlockingModalCheckbox, [exceptTitleReSrc]),
    locateBlockingModalButton: (exceptTitleReSrc = '') =>
      execPageFn(wc, pageLocateBlockingModalButton, [exceptTitleReSrc]),
    checkOverlay: (x, y) => execPageFn(wc, pageConLopPhuChan, [x ?? null, y ?? null]),
    findAddressEdit: (province) => execPageFn(wc, pageFindAddressEdit, [province]),
    findOtherAddressEdit: () => execPageFn(wc, pageFindOtherAddressEdit),
    modalHasTitle: (reSrc) => execPageFn(wc, pageModalHasTitle, [reSrc]),
    anyModalVisible: () => execPageFn(wc, pageAnyModalVisible),
    locateInModal: (titleReSrc, selectors, textReSrc) =>
      execPageFn(wc, pageLocateInModal, [titleReSrc, selectors, textReSrc]),
    firstUncheckedBox: (skipReturn) => execPageFn(wc, pageFirstUncheckedBox, [skipReturn]),
    checkboxCount: () => execPageFn(wc, pageCheckboxCount),
    readOrderCount: () => execPageFn(wc, pageOrderCount),
    readListSignature: () => execPageFn(wc, pageListSignature),
    findNextPage: () => execPageFn(wc, pageFindNextPage),
    findPrepareOrder: () => execPageFn(wc, pageFindPrepareOrder),
    readModalTracking: () => execPageFn(wc, pageReadModalTracking),
    findPrintButton: () => execPageFn(wc, pagePrintButton),
    findPrintInCardBySn: (orderSn) => execPageFn(wc, pageFindPrintInCardBySn, [orderSn]),
    dumpClickables: () => execPageFn(wc, pageDumpClickables),
    getSelfTabId: () => tabId,
    listTabIds: () => [...tabManager.getTabIdsForProfile(profileId, 'orders')],
    getTabUrl: (targetTabId) =>
      tabManager.getWebContents(targetTabId)?.getURL() ??
      tabManager.getTab(targetTabId)?.state.url ??
      '',
    fetchSlipBase64: async (targetTabId) => {
      const targetWc = tabManager.getWebContents(targetTabId);
      if (!targetWc || targetWc.isDestroyed()) return '';
      return execPageFn(targetWc, pageFetchSlipBase64);
    },
    closeTab: async (targetTabId) => {
      tabManager.closeTab(targetTabId);
    }
  };
}
