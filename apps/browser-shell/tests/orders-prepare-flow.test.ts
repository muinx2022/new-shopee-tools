import { describe, expect, it, vi } from 'vitest';
import type {
  OrdersCommitReturnCheckResultDto,
  OrdersEvalReturnPageResultDto,
  OrdersPersistSyncResultDto,
  OrdersPrepareFinalsResultDto,
  OrdersReturnCheckStateDto
} from '@new-shopee-tools/shared-contracts';
import {
  DEFAULT_ORDERS_CHECK_TIMINGS,
  runCheckOrdersForShop,
  type OrdersCheckSidecarOps,
  type OrdersCheckTabOps,
  type OrdersDetailTabOps
} from '../src/main/flows/orders-check-flow';
import {
  MODAL_SUA_DIA_CHI,
  pageCheckboxCount,
  pageFetchSlipBase64,
  pageFindAddressEdit,
  pageFindOtherAddressEdit,
  pageFindPrepareOrder,
  pageFindPrintInCardBySn,
  pageFirstUncheckedBox,
  pageLocateInModal,
  pageModalHasTitle,
  pagePrintButton,
  pageReadModalTracking,
  type RawScrapedOrder,
  type RawScrapedReturnRow
} from '../src/main/flows/orders-page-scripts';
import {
  DEFAULT_ORDERS_PREPARE_TIMINGS,
  prepareOneOrder,
  redownloadSlipForOrder,
  setPickupAddressForShop,
  setPickupAddressToOther,
  type OrdersPrepareTabOps
} from '../src/main/flows/orders-prepare-flow';

const FAST_PREP_TIMINGS = {
  ...DEFAULT_ORDERS_PREPARE_TIMINGS,
  pageLoadTimeoutMs: 200,
  afterShippingLoadMs: 5,
  addrTabTimeoutMs: 50,
  afterAddrTabClickMs: 5,
  addrFindTimeoutMs: 80,
  addrPollMs: 10,
  modalOpenTimeoutMs: 80,
  modalPollMs: 10,
  afterModalOpenMs: 5,
  checkboxClickDelayMs: 5,
  afterSaveClickMs: 5,
  afterConfirmClickMs: 5,
  verifyTagTimeoutMs: 80,
  verifyTagPollMs: 10,
  overlayWaitTimeoutMs: 30,
  overlayPollMs: 5,
  ordersStableTimeoutMs: 100,
  ordersStablePollMs: 10,
  afterTabClickMs: 5,
  preparePollTimeoutMs: 60,
  preparePollMs: 10,
  shipModalTotalTimeoutMs: 1_200,
  shipModalProbeTimeoutMs: 600,
  shipModalProbePollMs: 10,
  afterShipModalOpenMs: 5,
  afterDropOffClickMs: 5,
  detailModalTimeoutMs: 60,
  detailModalPollMs: 10,
  afterDetailModalOpenMs: 5,
  trackingPollTimeoutMs: 50,
  trackingPollMs: 10,
  printLoopTimeoutMs: 120,
  printWaitAfterClickMs: 30,
  printWaitPollMs: 10,
  printRetryGapMs: 5,
  redownloadPopupTimeoutMs: 60,
  slipUrlWaitTimeoutMs: 40,
  slipUrlPollMs: 10,
  slipLoadTimeoutMs: 40,
  slipFetchTimeoutMs: 50,
  slipFetchPollMs: 10,
  pagerRetryDelayMs: 5,
  listChangeTimeoutMs: 100,
  listChangePollMs: 10,
  betweenPagesDelayMs: 5
};

const FAST_CHECK_TIMINGS = {
  ...DEFAULT_ORDERS_CHECK_TIMINGS,
  pageLoadTimeoutMs: 200,
  ordersStableTimeoutMs: 100,
  ordersStablePollMs: 10,
  pagerRetryDelayMs: 5,
  listChangeTimeoutMs: 100,
  listChangePollMs: 10,
  betweenPagesDelayMs: 5,
  finalAmountPollTimeoutMs: 80,
  finalAmountPollMs: 10,
  overlayWaitTimeoutMs: 30,
  overlayPollMs: 5,
  returnTabLocateTimeoutMs: 30,
  returnUrlWaitTimeoutMs: 30,
  returnSummaryTimeoutMs: 80,
  returnCaseTabTimeoutMs: 30,
  returnCaseTabChangeTimeoutMs: 30,
  returnSortTimeoutMs: 120,
  returnSortMenuWaitMs: 30,
  returnSortRetryGapMs: 5,
  returnSortSettleMs: 5,
  returnRowsTimeoutMs: 30,
  betweenShopsDelayMs: 5
};

function makeClock(start = 10_000) {
  let t = start;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += Math.max(1, ms);
    }
  };
}

function createMockPrepareTabOps(
  overrides: Partial<OrdersPrepareTabOps> = {}
): OrdersPrepareTabOps {
  return {
    isDestroyed: () => false,
    getUrl: () => 'https://banhang.shopee.vn/portal/all-settings/shipping',
    loadUrl: vi.fn(async () => undefined),
    waitFinishLoad: vi.fn(async () => undefined),
    trustedClick: vi.fn(async () => undefined),
    locateText: vi.fn(async () => null),
    locateBlockingModalCheckbox: vi.fn(async () => null),
    locateBlockingModalButton: vi.fn(async () => null),
    checkOverlay: vi.fn(async () => ''),
    findAddressEdit: vi.fn(async () => ({
      found: true,
      hasTag: true,
      hasEdit: true,
      x: 100,
      y: 200
    })),
    findOtherAddressEdit: vi.fn(async () => ({
      found: true,
      hasEdit: true,
      x: 150,
      y: 250
    })),
    modalHasTitle: vi.fn(async () => true),
    anyModalVisible: vi.fn(async () => false),
    locateInModal: vi.fn(async (_t, _s, re) => {
      if (re === '^luu$') return { x: 400, y: 500, selected: false };
      if (re === '^xac nhan$') return { x: 420, y: 520, selected: false };
      if (re === 'tu mang hang toi buu cuc') return { x: 300, y: 350, selected: false };
      return null;
    }),
    firstUncheckedBox: vi.fn(async () => null),
    checkboxCount: vi.fn(async () => ({ total: 3, done: 3 })),
    readOrderCount: vi.fn(async () => 1),
    readListSignature: vi.fn(async () => '1|ORD1'),
    findNextPage: vi.fn(async () => null),
    findPrepareOrder: vi.fn(async () => ({ x: 200, y: 300, orderCode: 'ORD1' })),
    readModalTracking: vi.fn(async () => 'SPXVN062621518857'),
    findPrintButton: vi.fn(async () => ({ x: 350, y: 450 })),
    findPrintInCardBySn: vi.fn(async () => ({ found: true, hasPrint: true, x: 500, y: 300 })),
    dumpClickables: vi.fn(async () => '[]'),
    getSelfTabId: () => 'shop-tab-1',
    listTabIds: () => ['shop-tab-1'],
    getTabUrl: () => 'https://banhang.shopee.vn/awbprint?id=1',
    fetchSlipBase64: vi.fn(async () => 'JVBERi0xLjQK'),
    closeTab: vi.fn(async () => undefined),
    ...overrides
  };
}

function makeOrder(sn: string, id: string, status = 'Chờ lấy hàng', tracking = ''): RawScrapedOrder {
  return {
    orderSn: sn,
    shopeeOrderId: id,
    buyer: 'buyer1',
    items: [{ name: `SP ${sn}`, variation: 'Đen', amount: '1', image: 'https://img/1.jpg' }],
    totalText: '₫100.000',
    payment: 'COD',
    status,
    statusDesc: 'Vui lòng giao hàng',
    cancelReason: '',
    channel: 'SPX',
    carrier: 'SPX Express',
    tracking
  };
}

function makeReturnRow(code: string, orderSn: string): RawScrapedReturnRow {
  return {
    shopeeOrderId: '',
    shopeeReturnId: '9001',
    laTraHang: true,
    headHtml: `<div class="return-row-item-head">${orderSn} ${code}</div>`,
    returnCode: code,
    orderSn,
    status: 'Đang xử lý',
    buyerName: 'buyer1',
    reason: 'Hàng lỗi',
    dateText: '20/12/2026'
  };
}

function createMockCheckTabOps(overrides: Partial<OrdersCheckTabOps> = {}): OrdersCheckTabOps {
  return {
    isDestroyed: () => false,
    getUrl: () => 'https://banhang.shopee.vn/portal/sale/order',
    loadUrl: vi.fn(async () => undefined),
    trustedClick: vi.fn(async () => undefined),
    readOrderCount: vi.fn(async () => 1),
    readListSignature: vi.fn(async () => '1|ORD1'),
    locateText: vi.fn(async () => null),
    scanOrders: vi.fn(async () => [makeOrder('ORD1', '1001')]),
    findNextPage: vi.fn(async () => null),
    locateBlockingModalCheckbox: vi.fn(async () => null),
    locateBlockingModalButton: vi.fn(async () => null),
    checkOverlay: vi.fn(async () => ''),
    locateReturnTab: vi.fn(async () => ({ x: 100, y: 50 })),
    locateReturnCaseTab: vi.fn(async () => ({ daDung: true, dangChon: 'don tra hang/hoan tien' })),
    readReturnSummaryText: vi.fn(async () => '1 Yêu cầu'),
    readReturnRowCount: vi.fn(async () => 1),
    readReturnListSignature: vi.fn(async () => '1|/portal/sale/return/9001'),
    countDropdownMenus: vi.fn(async () => ({ sapXep: 0, khac: 0 })),
    locateSortButton: vi.fn(async () => ({ x: 300, y: 120, tong: 1 })),
    locateSortOption: vi.fn(async () => ({ x: 300, y: 180 })),
    scanReturnRows: vi.fn(async () => [makeReturnRow('RET1', 'ORD1')]),
    ...overrides
  };
}

function createMockDetailTab(overrides: Partial<OrdersDetailTabOps> = {}): OrdersDetailTabOps {
  return {
    getUrl: () => 'https://banhang.shopee.vn/portal/sale/order/1001',
    waitFinishLoad: vi.fn(async () => undefined),
    loadUrl: vi.fn(async () => undefined),
    readFinalAmount: vi.fn(async () => '₫88.000'),
    diagnoseFinalAmount: vi.fn(async () => ({ coThe: true, theCoSo: true })),
    readOrderProducts: vi.fn(async () => []),
    close: vi.fn(async () => undefined),
    ...overrides
  };
}

function createMockSidecar(overrides: Partial<OrdersCheckSidecarOps> = {}): OrdersCheckSidecarOps {
  const prepared: OrdersPrepareFinalsResultDto = {
    targets: [],
    primaryCount: 0,
    backfillCount: 0
  };
  const persisted: OrdersPersistSyncResultDto = {
    scannedCount: 1,
    insertedCount: 1,
    updatedCount: 0,
    skippedNewNonPrepareCount: 0,
    newlyDeliveredPendingCount: 0,
    newlyDeliveredGrandfatheredCount: 0,
    hubPushAttempted: false,
    hubPushedCount: 0,
    hubFailedCount: 0,
    soldMarkedCount: 0,
    warnings: []
  };
  const retState: OrdersReturnCheckStateDto = {
    shopKey: 'shop-1',
    lastReturnCount: 0,
    lastReturnCheckAt: null,
    conSot: false,
    sotLyDo: null,
    knownCodesCount: 0,
    maxPages: 10,
    maxRows: 200,
    windowDays: 30
  };
  const evalRes: OrdersEvalReturnPageResultDto = {
    decision: 'process',
    reason: '',
    looksWrongTabByData: false,
    cancelRowCount: 0,
    validRowCount: 1,
    unknownCount: 1,
    parsedRows: [{ returnCode: 'RET1', orderSn: 'ORD1' }],
    shouldContinue: false,
    shouldStopReason: 'all_known'
  };
  const commitRes: OrdersCommitReturnCheckResultDto = {
    committed: true,
    skipped: false,
    skipReason: null,
    insertedReturnCodes: 1,
    updatedReturnCodes: 0,
    matchedOrdersCount: 1,
    conSot: false,
    sotLyDo: null,
    lastReturnCount: 1,
    warnings: []
  };
  return {
    prepareFinals: vi.fn(async () => prepared),
    persistSync: vi.fn(async () => persisted),
    getReturnCheckState: vi.fn(async () => retState),
    evalReturnPage: vi.fn(async () => evalRes),
    commitReturnCheck: vi.fn(async () => commitRes),
    reportShopVisit: vi.fn(async () => ({ reported: true, statusCode: 200, error: null })),
    ...overrides
  };
}

describe('O2+O3 page scripts self-containment invariants', () => {
  it('all ported page scripts are self-contained and do not reference bare global _na or _provCore', () => {
    const fns = [
      pageFindAddressEdit,
      pageFindOtherAddressEdit,
      pageModalHasTitle,
      pageLocateInModal,
      pageFirstUncheckedBox,
      pageCheckboxCount,
      pageFindPrepareOrder,
      pageReadModalTracking,
      pagePrintButton,
      pageFindPrintInCardBySn
    ];
    for (const fn of fns) {
      const src = fn.toString();
      expect(src).toContain('_naLocal');
      expect(src).not.toMatch(/\b_na\(/);
      expect(src).not.toMatch(/\b_provCore\(/);
    }
    expect(pageFindAddressEdit.toString()).toContain('_provCoreLocal');
    expect(pageFetchSlipBase64.toString()).toContain('blob:');
    expect(pageReadModalTracking.toString()).toContain('đang được tạo');
    expect(pagePrintButton.toString()).toContain("button[data-testid='print-button']");
  });
});

describe('setPickupAddressForShop & setPickupAddressToOther', () => {
  it('fails when checkboxCount done < total and does NOT click Save', async () => {
    const clock = makeClock();
    const trustedClick = vi.fn(async () => undefined);
    const ops = createMockPrepareTabOps({
      checkboxCount: vi.fn(async () => ({ total: 3, done: 2 })),
      trustedClick
    });

    const res = await setPickupAddressForShop(ops, 'TP Hồ Chí Minh', {
      timings: FAST_PREP_TIMINGS,
      now: clock.now,
      sleep: clock.sleep
    });

    expect(res.ok).toBe(false);
    expect(res.reason).toContain('2/3');
    // Save button at (400, 500) must never be clicked
    expect(trustedClick).not.toHaveBeenCalledWith(400, 500);
    // Blocking modal check must ALWAYS exclude ^sua dia chi$
    expect(ops.locateBlockingModalButton).toHaveBeenCalledWith(MODAL_SUA_DIA_CHI);
    expect(ops.locateBlockingModalCheckbox).toHaveBeenCalledWith(MODAL_SUA_DIA_CHI);
  });

  it('retries once when daBamLuu (missing tag on try 1, tag present on try 2 -> ok)', async () => {
    const clock = makeClock();
    let findCalls = 0;
    const ops = createMockPrepareTabOps({
      findAddressEdit: vi.fn(async () => {
        findCalls++;
        // Try 1: initial find returns found (no tag), post-save polling returns no tag -> daBamLuu
        if (findCalls <= 9) {
          return { found: true, hasTag: false, hasEdit: true, x: 100, y: 200 };
        }
        // Try 2: post-save verification sees tag
        return { found: true, hasTag: true, hasEdit: true, x: 100, y: 200 };
      })
    });

    const res = await setPickupAddressForShop(ops, 'Hà Nội', {
      timings: FAST_PREP_TIMINGS,
      now: clock.now,
      sleep: clock.sleep
    });

    expect(res.ok).toBe(true);
    expect(ops.loadUrl).toHaveBeenCalledTimes(2);
    expect(ops.locateBlockingModalButton).toHaveBeenCalledWith(MODAL_SUA_DIA_CHI);
  });

  it('retries once when closedModals > 0 after try 1 fails', async () => {
    const clock = makeClock();
    let modalCheckCount = 0;
    let tryNo = 0;
    const ops = createMockPrepareTabOps({
      loadUrl: vi.fn(async () => {
        tryNo++;
      }),
      findAddressEdit: vi.fn(async () =>
        tryNo === 1
          ? null
          : { found: true, hasTag: true, hasEdit: true, x: 100, y: 200 }
      ),
      locateBlockingModalButton: vi.fn(async (exceptRe) => {
        expect(exceptRe).toBe(MODAL_SUA_DIA_CHI);
        modalCheckCount++;
        // After try 1 fails, report one dismissible modal, then gone
        if (tryNo === 1 && modalCheckCount === 2) {
          return { x: 50, y: 60, title: 'Thông báo', label: 'dong' };
        }
        return null;
      })
    });

    const res = await setPickupAddressForShop(ops, 'TP Hồ Chí Minh', {
      timings: FAST_PREP_TIMINGS,
      now: clock.now,
      sleep: clock.sleep
    });

    expect(res.ok).toBe(true);
    expect(ops.loadUrl).toHaveBeenCalledTimes(2);
  });

  it('returns captcha: true immediately without retry on /verify', async () => {
    const clock = makeClock();
    const ops = createMockPrepareTabOps({
      getUrl: () => 'https://banhang.shopee.vn/verify/captcha'
    });

    const res = await setPickupAddressForShop(ops, 'TP Hồ Chí Minh', {
      timings: FAST_PREP_TIMINGS,
      now: clock.now,
      sleep: clock.sleep
    });

    expect(res.ok).toBe(false);
    expect(res.captcha).toBe(true);
    expect(ops.loadUrl).toHaveBeenCalledTimes(1);
    expect(ops.locateBlockingModalButton).not.toHaveBeenCalled();
  });

  it('setPickupAddressToOther passes skipReturn=true to firstUncheckedBox', async () => {
    const clock = makeClock();
    const firstUncheckedBox = vi
      .fn()
      .mockResolvedValueOnce({ x: 111, y: 222 })
      .mockResolvedValueOnce(null);
    const ops = createMockPrepareTabOps({
      firstUncheckedBox
    });

    const res = await setPickupAddressToOther(ops, {
      timings: FAST_PREP_TIMINGS,
      now: clock.now,
      sleep: clock.sleep
    });

    expect(res.ok).toBe(true);
    expect(firstUncheckedBox).toHaveBeenCalledWith(true);
    expect(ops.locateBlockingModalButton).toHaveBeenCalledWith(MODAL_SUA_DIA_CHI);
  });
});

describe('prepareOneOrder', () => {
  it('returns prepare_blocked without clicking when thieuMa is true', async () => {
    const clock = makeClock();
    const trustedClick = vi.fn(async () => undefined);
    const ops = createMockPrepareTabOps({
      findPrepareOrder: vi.fn(async () => ({ thieuMa: true as const })),
      trustedClick
    });

    const res = await prepareOneOrder(ops, {
      timings: FAST_PREP_TIMINGS,
      now: clock.now,
      sleep: clock.sleep
    });

    expect(res.status).toBe('prepare_blocked');
    expect(trustedClick).not.toHaveBeenCalled();
  });

  it('waits while anyModalVisible() is true instead of clicking mask', async () => {
    const clock = makeClock();
    let anyModalChecks = 0;
    let shipModalOpen = false;
    let printClicked = false;
    const trustedClick = vi.fn(async (x, y) => {
      if (x === 200 && y === 300) shipModalOpen = true;
      if (x === 350 && y === 450) printClicked = true;
    });
    const ops = createMockPrepareTabOps({
      modalHasTitle: vi.fn(async (re) => {
        if (re === '^giao don hang$') return shipModalOpen;
        return true;
      }),
      anyModalVisible: vi.fn(async () => {
        anyModalChecks++;
        // First call reports modal mounting, second call clear
        return anyModalChecks === 1;
      }),
      listTabIds: vi.fn(() => (printClicked ? ['shop-tab-1', 'slip-tab-1'] : ['shop-tab-1'])),
      trustedClick
    });

    const res = await prepareOneOrder(ops, {
      timings: FAST_PREP_TIMINGS,
      now: clock.now,
      sleep: clock.sleep
    });

    expect(res.status).toBe('prepared');
    expect(anyModalChecks).toBeGreaterThanOrEqual(2);
    // Clicked prep button only once after modal cleared
    const prepClicks = trustedClick.mock.calls.filter(([x, y]) => x === 200 && y === 300);
    expect(prepClicks).toHaveLength(1);
    expect(ops.closeTab).toHaveBeenCalledWith('slip-tab-1');
  });

  it('captures new popup tab and ALWAYS closes popup tab even if fetchSlipBase64 throws', async () => {
    const clock = makeClock();
    let printClicked = false;
    const closeTab = vi.fn(async () => undefined);
    const ops = createMockPrepareTabOps({
      trustedClick: vi.fn(async (x, y) => {
        if (x === 350 && y === 450) printClicked = true;
      }),
      listTabIds: vi.fn(() => (printClicked ? ['shop-tab-1', 'slip-throw'] : ['shop-tab-1'])),
      fetchSlipBase64: vi.fn(async () => {
        throw new Error('popup fetch failed');
      }),
      closeTab
    });

    const res = await prepareOneOrder(ops, {
      timings: FAST_PREP_TIMINGS,
      now: clock.now,
      sleep: clock.sleep
    });

    expect(res.status).toBe('prepared');
    expect(res.orderCode).toBe('ORD1');
    expect(res.tracking).toBe('SPXVN062621518857');
    expect(res.slipBase64).toBe('');
    expect(closeTab).toHaveBeenCalledWith('slip-throw');
    expect(closeTab).toHaveBeenCalledTimes(1);
  });
});

describe('redownloadSlipForOrder', () => {
  it('finds order on page 2 with safe pager retry and closes popup tab in finally', async () => {
    const clock = makeClock();
    let page = 1;
    let sig = '1|ORD1';
    let nextClicks = 0;
    let printClicked = false;
    const closeTab = vi.fn(async () => undefined);

    const ops = createMockPrepareTabOps({
      readListSignature: vi.fn(async () => sig),
      findNextPage: vi.fn(async () => (page === 1 ? { x: 800, y: 700 } : null)),
      findPrintInCardBySn: vi.fn(async (sn) =>
        page === 2 && sn === 'ORD2'
          ? { found: true, hasPrint: true, x: 510, y: 310 }
          : { found: false, hasPrint: false, x: 0, y: 0 }
      ),
      trustedClick: vi.fn(async (x, y) => {
        if (x === 800 && y === 700) {
          nextClicks++;
          if (nextClicks === 2) {
            page = 2;
            sig = '1|ORD2';
          }
        } else if (x === 510 && y === 310) {
          printClicked = true;
        }
      }),
      listTabIds: vi.fn(() => (printClicked ? ['shop-tab-1', 'slip-dl-2'] : ['shop-tab-1'])),
      fetchSlipBase64: vi.fn(async () => 'JVBERi0xLjQK'),
      closeTab
    });

    const res = await redownloadSlipForOrder(ops, 'ORD2', {
      timings: FAST_PREP_TIMINGS,
      now: clock.now,
      sleep: clock.sleep
    });

    expect(nextClicks).toBe(2);
    expect(res.found).toBe(true);
    expect(res.hasPrint).toBe(true);
    expect(res.slipBase64).toBe('JVBERi0xLjQK');
    expect(closeTab).toHaveBeenCalledWith('slip-dl-2');
    expect(closeTab).toHaveBeenCalledTimes(1);
  });

  it('returns empty slipBase64 when card is found with hasPrint=false', async () => {
    const clock = makeClock();
    const ops = createMockPrepareTabOps({
      findPrintInCardBySn: vi.fn(async () => ({ found: true, hasPrint: false, x: 0, y: 0 }))
    });

    const res = await redownloadSlipForOrder(ops, 'ORD-NO-PRINT', {
      timings: FAST_PREP_TIMINGS,
      now: clock.now,
      sleep: clock.sleep
    });

    expect(res).toEqual({ found: true, hasPrint: false, slipBase64: '' });
    expect(ops.closeTab).not.toHaveBeenCalled();
  });

  it('always closes popup tab in finally even when fetchSlipBase64 throws', async () => {
    const clock = makeClock();
    let printClicked = false;
    const closeTab = vi.fn(async () => undefined);
    const ops = createMockPrepareTabOps({
      trustedClick: vi.fn(async (x, y) => {
        if (x === 500 && y === 300) printClicked = true;
      }),
      listTabIds: vi.fn(() => (printClicked ? ['shop-tab-1', 'slip-err'] : ['shop-tab-1'])),
      fetchSlipBase64: vi.fn(async () => {
        throw new Error('boom');
      }),
      closeTab
    });

    const res = await redownloadSlipForOrder(ops, 'ORD1', {
      timings: FAST_PREP_TIMINGS,
      now: clock.now,
      sleep: clock.sleep
    });

    expect(res.found).toBe(true);
    expect(res.hasPrint).toBe(true);
    expect(res.slipBase64).toBe('');
    expect(closeTab).toHaveBeenCalledWith('slip-err');
    expect(closeTab).toHaveBeenCalledTimes(1);
  });
});

describe('runCheckOrdersForShop O2+O3 integration', () => {
  it('pickup failure records alert with notifySlack, notifies desktop callback, and stops the shop immediately', async () => {
    const clock = makeClock();
    const prepOps = createMockPrepareTabOps({
      findAddressEdit: vi.fn(async () => null)
    });
    const recordPickupAlert = vi.fn(async () => ({
      alert: {
        profileId: 1,
        shopLogin: 'shop_a',
        province: 'TP Hồ Chí Minh',
        createdAt: '2026-12-24T00:00:00Z',
        dismissedAt: null,
        hubRev: 1,
        choDay: false
      },
      hubPushed: false,
      hubError: null,
      slackSent: true,
      slackThrottled: false,
      slackError: null
    }));
    const onPickupAddressFailed = vi.fn();
    const recordPreparedOrder = vi.fn();
    const listMissingSlips = vi.fn();
    const commitReturnCheck = vi.fn();
    const pushToGsheet = vi.fn();

    const sidecar = createMockSidecar({
      decideAddressStep: vi.fn(async () => ({
        step: 'dat_roi_xu_don' as const,
        hasActiveAlert: false,
        pickupProvince: 'TP Hồ Chí Minh',
        invoiceDir: 'C:\\slips'
      })),
      recordPickupAlert,
      recordPreparedOrder,
      listMissingSlips,
      commitReturnCheck,
      pushToGsheet
    });

    const res = await runCheckOrdersForShop(
      {
        profileId: 1,
        profileName: 'Acc Test',
        target: { rowKey: 'rk-1', shopId: 111, shopName: 'Shop A', shopLogin: 'shop_a' },
        tabId: 'shop-tab-1',
        prepareOrders: true,
        pickupProvince: 'TP Hồ Chí Minh',
        invoiceDir: 'C:\\slips',
        redownloadMissingSlips: true,
        readFinals: false
      },
      {
        openShop: async () => ({ ok: true, tabId: 'shop-tab-1', message: 'ok' }),
        createTabOps: () => createMockCheckTabOps(),
        prepareOps: () => prepOps,
        openBackgroundDetailTab: async () => ({ tabId: 'bg', ops: createMockDetailTab() }),
        sidecar,
        onPickupAddressFailed,
        sleep: clock.sleep,
        now: clock.now,
        timings: FAST_CHECK_TIMINGS,
        prepareTimings: FAST_PREP_TIMINGS
      }
    );

    expect(res.ok).toBe(false);
    expect(res.pickupAddressStatus).toBe('failed');
    expect(res.prepareBlocked).toBe(true);
    expect(res.error).toContain('Không đặt được địa chỉ lấy hàng');
    expect(recordPickupAlert).toHaveBeenCalledWith({
      profileId: 1,
      shopLogin: 'shop_a',
      shopName: 'Shop A',
      province: 'TP Hồ Chí Minh',
      reason: expect.any(String),
      notifySlack: true,
      throttleRepeat: false
    });
    expect(onPickupAddressFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        profileId: 1,
        profileName: 'Acc Test',
        shopName: 'Shop A',
        shopLogin: 'shop_a',
        province: 'TP Hồ Chí Minh',
        reason: expect.any(String)
      })
    );
    // Must stop this shop completely: no prepare, revert, backfill, return check, or GSheet push
    expect(prepOps.findPrepareOrder).not.toHaveBeenCalled();
    expect(prepOps.findOtherAddressEdit).not.toHaveBeenCalled();
    expect(recordPreparedOrder).not.toHaveBeenCalled();
    expect(listMissingSlips).not.toHaveBeenCalled();
    expect(commitReturnCheck).not.toHaveBeenCalled();
    expect(pushToGsheet).not.toHaveBeenCalled();
  });

  it('thu_lai_cho_canh_bao failure also stops shop immediately with retry_failed, recordPickupAlert (notifySlack), and onPickupAddressFailed', async () => {
    const clock = makeClock();
    const prepOps = createMockPrepareTabOps({
      findAddressEdit: vi.fn(async () => null)
    });
    const recordPickupAlert = vi.fn(async () => ({
      alert: {
        profileId: 2,
        shopLogin: 'shop_retry_fail',
        province: 'Hà Nội',
        createdAt: '2026-12-24T00:00:00Z',
        dismissedAt: null,
        hubRev: 1,
        choDay: false
      },
      hubPushed: false,
      hubError: null,
      slackSent: false,
      slackThrottled: true,
      slackError: null
    }));
    const onPickupAddressFailed = vi.fn();
    const listMissingSlips = vi.fn();
    const commitReturnCheck = vi.fn();
    const pushToGsheet = vi.fn();

    const sidecar = createMockSidecar({
      decideAddressStep: vi.fn(async () => ({
        step: 'thu_lai_cho_canh_bao' as const,
        hasActiveAlert: true,
        pickupProvince: 'Hà Nội',
        invoiceDir: 'C:\\slips'
      })),
      recordPickupAlert,
      listMissingSlips,
      commitReturnCheck,
      pushToGsheet
    });

    const res = await runCheckOrdersForShop(
      {
        profileId: 2,
        profileName: 'Acc Auto',
        target: { rowKey: 'rk-2', shopId: 222, shopName: 'Shop Retry Fail', shopLogin: 'shop_retry_fail' },
        tabId: 'shop-tab-2',
        prepareOrders: true,
        pickupProvince: 'Hà Nội',
        invoiceDir: 'C:\\slips',
        redownloadMissingSlips: true,
        readFinals: false,
        isAutoLoop: true
      },
      {
        openShop: async () => ({ ok: true, tabId: 'shop-tab-2', message: 'ok' }),
        createTabOps: () => createMockCheckTabOps(),
        prepareOps: () => prepOps,
        openBackgroundDetailTab: async () => ({ tabId: 'bg', ops: createMockDetailTab() }),
        sidecar,
        onPickupAddressFailed,
        sleep: clock.sleep,
        now: clock.now,
        timings: FAST_CHECK_TIMINGS,
        prepareTimings: FAST_PREP_TIMINGS
      }
    );

    expect(res.ok).toBe(false);
    expect(res.pickupAddressStatus).toBe('retry_failed');
    expect(res.prepareBlocked).toBe(true);
    expect(res.error).toContain('Không đặt được địa chỉ lấy hàng');
    expect(recordPickupAlert).toHaveBeenCalledWith({
      profileId: 2,
      shopLogin: 'shop_retry_fail',
      shopName: 'Shop Retry Fail',
      province: 'Hà Nội',
      reason: expect.any(String),
      notifySlack: true,
      throttleRepeat: true
    });
    expect(onPickupAddressFailed).toHaveBeenCalledTimes(1);
    expect(prepOps.findPrepareOrder).not.toHaveBeenCalled();
    expect(prepOps.findOtherAddressEdit).not.toHaveBeenCalled();
    expect(listMissingSlips).not.toHaveBeenCalled();
    expect(commitReturnCheck).not.toHaveBeenCalled();
    expect(pushToGsheet).not.toHaveBeenCalled();
  });

  it('thu_lai_cho_canh_bao success dismisses alert and calls setPickupAddressToOther without preparing', async () => {
    const clock = makeClock();
    const prepOps = createMockPrepareTabOps();
    const dismissPickupAlert = vi.fn(async () => ({
      dismissed: true,
      hubPushed: true,
      hubError: null
    }));

    const sidecar = createMockSidecar({
      decideAddressStep: vi.fn(async () => ({
        step: 'thu_lai_cho_canh_bao' as const,
        hasActiveAlert: true,
        pickupProvince: 'TP Hồ Chí Minh',
        invoiceDir: null
      })),
      dismissPickupAlert
    });

    const res = await runCheckOrdersForShop(
      {
        profileId: 1,
        target: { rowKey: 'rk-1', shopId: 111, shopName: 'Shop Retry', shopLogin: 'shop_retry' },
        tabId: 'shop-tab-1',
        prepareOrders: true,
        pickupProvince: 'TP Hồ Chí Minh',
        invoiceDir: null,
        redownloadMissingSlips: false,
        readFinals: false
      },
      {
        openShop: async () => ({ ok: true, tabId: 'shop-tab-1', message: 'ok' }),
        createTabOps: () => createMockCheckTabOps({ scanOrders: vi.fn(async () => []) }),
        prepareOps: () => prepOps,
        openBackgroundDetailTab: async () => ({ tabId: 'bg', ops: createMockDetailTab() }),
        sidecar,
        sleep: clock.sleep,
        now: clock.now,
        timings: FAST_CHECK_TIMINGS,
        prepareTimings: FAST_PREP_TIMINGS
      }
    );

    expect(res.ok).toBe(true);
    expect(res.pickupAddressStatus).toBe('retry_ok');
    expect(dismissPickupAlert).toHaveBeenCalledWith({
      profileId: 1,
      shopLogin: 'shop_retry'
    });
    expect(prepOps.findOtherAddressEdit).toHaveBeenCalledTimes(1);
    expect(prepOps.findPrepareOrder).not.toHaveBeenCalled();
  });

  it('dat_roi_xu_don happy path prepares order, calls recordPreparedOrder, updates tracking same-cycle, and reverts address', async () => {
    const clock = makeClock();
    let prepCalls = 0;
    let printClicked = false;
    const prepOps = createMockPrepareTabOps({
      findPrepareOrder: vi.fn(async () => {
        prepCalls++;
        return prepCalls === 1 ? { x: 200, y: 300, orderCode: 'ORD1' } : null;
      }),
      trustedClick: vi.fn(async (x, y) => {
        if (x === 350 && y === 450) printClicked = true;
      }),
      listTabIds: vi.fn(() => (printClicked ? ['shop-tab-1', 'slip-1'] : ['shop-tab-1']))
    });

    const recordPreparedOrder = vi.fn(async () => ({
      orderSn: 'ORD1',
      markedPrepared: true,
      slipSaved: true,
      slipPath: 'C:\\slips\\ORD1.pdf',
      slipError: null,
      trackingUpdated: true,
      hubSlipUploaded: false,
      hubSlipError: null
    }));
    const persistSync = vi.fn(async (input) => ({
      scannedCount: input.rows.length,
      insertedCount: 1,
      updatedCount: 0,
      skippedNewNonPrepareCount: 0,
      newlyDeliveredPendingCount: 0,
      newlyDeliveredGrandfatheredCount: 0,
      hubPushAttempted: false,
      hubPushedCount: 0,
      hubFailedCount: 0,
      soldMarkedCount: 0,
      warnings: []
    }));

    const sidecar = createMockSidecar({
      persistSync,
      decideAddressStep: vi.fn(async () => ({
        step: 'dat_roi_xu_don' as const,
        hasActiveAlert: false,
        pickupProvince: 'TP Hồ Chí Minh',
        invoiceDir: 'C:\\slips'
      })),
      recordPreparedOrder
    });

    const res = await runCheckOrdersForShop(
      {
        profileId: 1,
        target: { rowKey: 'rk-1', shopId: 111, shopName: 'Shop Happy', shopLogin: 'shop_happy' },
        tabId: 'shop-tab-1',
        prepareOrders: true,
        pickupProvince: 'TP Hồ Chí Minh',
        invoiceDir: 'C:\\slips',
        redownloadMissingSlips: false,
        readFinals: false
      },
      {
        openShop: async () => ({ ok: true, tabId: 'shop-tab-1', message: 'ok' }),
        createTabOps: () => createMockCheckTabOps(),
        prepareOps: () => prepOps,
        openBackgroundDetailTab: async () => ({ tabId: 'bg', ops: createMockDetailTab() }),
        sidecar,
        sleep: clock.sleep,
        now: clock.now,
        timings: FAST_CHECK_TIMINGS,
        prepareTimings: FAST_PREP_TIMINGS
      }
    );

    expect(res.ok).toBe(true);
    expect(res.pickupAddressStatus).toBe('ok');
    expect(res.preparedCount).toBe(1);
    expect(res.slipsSavedCount).toBe(1);
    expect(recordPreparedOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        orderSn: 'ORD1',
        trackingNumber: 'SPXVN062621518857',
        slipBase64: 'JVBERi0xLjQK',
        invoiceDir: 'C:\\slips'
      })
    );
    // Called twice: initial O1 persistSync + same-cycle tracking update
    expect(persistSync).toHaveBeenCalledTimes(2);
    expect(persistSync.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        source: 'browser-shell-o2-tracking',
        rows: [expect.objectContaining({ orderSn: 'ORD1', trackingNumber: 'SPXVN062621518857' })]
      })
    );
    expect(prepOps.findOtherAddressEdit).toHaveBeenCalledTimes(1);
    expect(prepOps.closeTab).toHaveBeenCalledWith('slip-1');
    expect(res.returnStatus).toBe('committed');
  });
});
