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
  createIdleOrdersCheckStatus,
  dismissBlockingModals,
  parseReturnSummaryCount,
  resolveTargetShopRowKeysForProfile,
  runCheckOrdersForShop,
  runCheckOrdersMultiShop,
  runCheckOrdersParallelProfiles,
  validateOrdersCheckPreRunConfig,
  type OrdersCheckDeps,
  type OrdersCheckSidecarOps,
  type OrdersCheckTabOps,
  type OrdersDetailTabOps
} from '../src/main/flows/orders-check-flow';
import {
  DEFAULT_ORDERS_PREPARE_TIMINGS,
  type OrdersPrepareTabOps
} from '../src/main/flows/orders-prepare-flow';
import {
  pageReadFinalAmount,
  pageReadOrderProducts,
  timNutTrangSau,
  trangThaiTruocBamLai,
  type RawScrapedOrder,
  type RawScrapedReturnRow
} from '../src/main/flows/orders-page-scripts';

const FAST_TIMINGS = {
  ...DEFAULT_ORDERS_CHECK_TIMINGS,
  pageLoadTimeoutMs: 500,
  ordersStableTimeoutMs: 500,
  ordersStablePollMs: 10,
  pagerRetryDelayMs: 5,
  listChangeTimeoutMs: 200,
  listChangePollMs: 10,
  betweenPagesDelayMs: 5,
  finalAmountPollTimeoutMs: 200,
  finalAmountPollMs: 10,
  overlayWaitTimeoutMs: 50,
  overlayPollMs: 5,
  returnTabLocateTimeoutMs: 50,
  returnUrlWaitTimeoutMs: 50,
  returnSummaryTimeoutMs: 200,
  returnCaseTabTimeoutMs: 50,
  returnCaseTabChangeTimeoutMs: 50,
  returnSortTimeoutMs: 300,
  returnSortMenuWaitMs: 60,
  returnSortRetryGapMs: 5,
  returnSortSettleMs: 5,
  returnRowsTimeoutMs: 50,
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

function makeOrder(sn: string, id: string, status = 'Chờ lấy hàng'): RawScrapedOrder {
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
    tracking: ''
  };
}

function makeReturnRow(code: string, orderSn: string, returnId = '9001'): RawScrapedReturnRow {
  return {
    shopeeOrderId: '',
    shopeeReturnId: returnId,
    laTraHang: true,
    headHtml: `<div class="return-row-item-head"><div class="id order-id"><span class="id-content">${orderSn}</span></div><div class="id return-id"><span class="id-content">${code}</span></div></div>`,
    returnCode: code,
    orderSn,
    status: 'Đang xử lý',
    buyerName: 'buyer1',
    reason: 'Hàng lỗi',
    dateText: '20/12/2026'
  };
}

function createMockTabOps(overrides: Partial<OrdersCheckTabOps> = {}): OrdersCheckTabOps {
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

function createMockSidecar(overrides: Partial<OrdersCheckSidecarOps> = {}): OrdersCheckSidecarOps {
  const prepared: OrdersPrepareFinalsResultDto = {
    targets: [{ orderSn: 'ORD1', shopeeOrderId: '1001', isBackfill: false }],
    primaryCount: 1,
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

function createMockDetailTab(overrides: Partial<OrdersDetailTabOps> = {}): OrdersDetailTabOps {
  return {
    getUrl: () => 'https://banhang.shopee.vn/portal/sale/order/1001',
    waitFinishLoad: vi.fn(async () => undefined),
    loadUrl: vi.fn(async () => undefined),
    readFinalAmount: vi.fn(async () => '₫88.000'),
    diagnoseFinalAmount: vi.fn(async () => ({ coThe: true, theCoSo: true })),
    readOrderProducts: vi.fn(async () => [
      {
        stt: '1',
        ten: 'Áo thun',
        phanLoai: 'Đen / M',
        sku: 'SKU-AO-01',
        donGia: '₫100.000',
        soLuong: '1',
        thanhTien: '₫100.000',
        anh: 'https://img/ao.jpg',
        metaLa: []
      }
    ]),
    close: vi.fn(async () => undefined),
    ...overrides
  };
}

describe('safe pager helpers', () => {
  it('trangThaiTruocBamLai distinguishes doi / dangTai / chuaDoi', async () => {
    expect(await trangThaiTruocBamLai(async () => '2|ORD2', '2|ORD1')).toBe('doi');
    expect(await trangThaiTruocBamLai(async () => '0|', '2|ORD1')).toBe('dangTai');
    expect(await trangThaiTruocBamLai(async () => '', '2|ORD1')).toBe('dangTai');
    expect(
      await trangThaiTruocBamLai(async () => {
        throw new Error('navigating');
      }, '2|ORD1')
    ).toBe('dangTai');
    expect(await trangThaiTruocBamLai(async () => '2|ORD1', '2|ORD1')).toBe('chuaDoi');
  });

  it('timNutTrangSau measures twice and falls back to first measurement when second returns null', async () => {
    const locateTwo = vi
      .fn()
      .mockResolvedValueOnce({ x: 10, y: 20 })
      .mockResolvedValueOnce({ x: 12, y: 24 });
    const sleep = vi.fn(async () => undefined);
    expect(await timNutTrangSau(locateTwo, sleep, 10)).toEqual({ x: 12, y: 24 });
    expect(sleep).toHaveBeenCalledWith(10);

    const locateFallback = vi.fn().mockResolvedValueOnce({ x: 50, y: 60 }).mockResolvedValueOnce(null);
    expect(await timNutTrangSau(locateFallback, sleep, 10)).toEqual({ x: 50, y: 60 });
    expect(await timNutTrangSau(async () => null, sleep, 10)).toBeNull();
  });
});

describe('orders page script invariants', () => {
  it('pageReadFinalAmount requires both "doanh thu" and "uoc tinh" and strips svg, i, .eds-popover', () => {
    const src = pageReadFinalAmount.toString();
    expect(src).toContain('doanh thu');
    expect(src).toContain('uoc tinh');
    expect(src).toContain('svg, i, .eds-popover');
    expect(src).toContain('highlighted');
    expect(src).toContain("[type='FinalAmount']");
    expect(src).toContain('Số tiền cuối cùng');
  });

  it('pageReadOrderProducts excludes .product-list-head and checks sku before phan loai', () => {
    const src = pageReadOrderProducts.toString();
    expect(src).toContain('.product-list-head');
    const skuIdx = src.search(/nhan\.indexOf\(["']sku["']\)/);
    const plIdx = src.search(/nhan\.indexOf\(["']phân loại["']\)/);
    expect(skuIdx).toBeGreaterThan(-1);
    expect(plIdx).toBeGreaterThan(skuIdx);
    expect(src).toMatch(/getAttribute\(["']title["']\)/);
    expect(src).toContain('backgroundImage');
  });

  it('parseReturnSummaryCount parses Vietnamese thousands separators cleanly', () => {
    expect(parseReturnSummaryCount('7 Yêu cầu')).toBe(7);
    expect(parseReturnSummaryCount('1.234 Yêu cầu')).toBe(1234);
    expect(parseReturnSummaryCount('Không có')).toBeNull();
    expect(parseReturnSummaryCount('')).toBeNull();
  });
});

describe('runCheckOrdersForShop', () => {
  it('paginates order list with retry on chuaDoi, reads finals in one background tab, closes tab, and persists', async () => {
    const clock = makeClock();
    let page = 1;
    let listSig = '1|ORD1';
    let nextClicks = 0;

    const tabOps = createMockTabOps({
      scanOrders: vi.fn(async () =>
        page === 1 ? [makeOrder('ORD1', '1001')] : [makeOrder('ORD2', '1002')]
      ),
      readListSignature: vi.fn(async () => listSig),
      findNextPage: vi.fn(async () => (page === 1 ? { x: 400, y: 800 } : null)),
      trustedClick: vi.fn(async (x, y) => {
        if (x === 400 && y === 800) {
          nextClicks++;
          // Lần bấm đầu trượt (chuaDoi), lần bấm lại thành công sang trang 2
          if (nextClicks === 2) {
            page = 2;
            listSig = '1|ORD2';
          }
        }
      })
    });

    const detailOps = createMockDetailTab();
    const openBackgroundDetailTab = vi.fn(async () => ({ tabId: 'bg-1', ops: detailOps }));
    const sidecar = createMockSidecar({
      prepareFinals: vi.fn(async () => ({
        targets: [
          { orderSn: 'ORD1', shopeeOrderId: '1001', isBackfill: false },
          { orderSn: 'ORD2', shopeeOrderId: '1002', isBackfill: true }
        ],
        primaryCount: 1,
        backfillCount: 1
      })),
      persistSync: vi.fn(async (input) => ({
        scannedCount: input.rows.length,
        insertedCount: 2,
        updatedCount: 0,
        skippedNewNonPrepareCount: 0,
        newlyDeliveredPendingCount: 0,
        newlyDeliveredGrandfatheredCount: 0,
        hubPushAttempted: false,
        hubPushedCount: 0,
        hubFailedCount: 0,
        soldMarkedCount: 0,
        warnings: []
      }))
    });

    const deps: OrdersCheckDeps = {
      openShop: vi.fn(async () => ({ ok: true, tabId: 'shop-tab-1', message: 'ok' })),
      createTabOps: () => tabOps,
      openBackgroundDetailTab,
      sidecar,
      sleep: clock.sleep,
      now: clock.now,
      timings: FAST_TIMINGS
    };

    const res = await runCheckOrdersForShop(
      {
        profileId: 1,
        target: { rowKey: 'rk-1', shopId: 111, shopName: 'Shop A' },
        tabId: 'shop-tab-1'
      },
      deps
    );

    expect(res.ok).toBe(true);
    expect(nextClicks).toBe(2);
    expect(openBackgroundDetailTab).toHaveBeenCalledTimes(1);
    expect(detailOps.loadUrl).toHaveBeenCalledTimes(1);
    expect(detailOps.close).toHaveBeenCalledTimes(1);
    expect(res.finalsRead).toBe(2);
    expect(res.finalsTarget).toBe(2);
    expect(res.returnStatus).toBe('committed');
    expect(sidecar.evalReturnPage).toHaveBeenCalledWith(
      expect.objectContaining({
        tabTraHang: true,
        sortApplied: true,
        rows: [
          expect.objectContaining({
            headHtml: expect.stringContaining('return-row-item-head'),
            laTraHang: true
          })
        ]
      })
    );
    expect(sidecar.persistSync).toHaveBeenCalledWith(
      expect.objectContaining({
        onlyNewPrepare: true,
        rows: expect.arrayContaining([
          expect.objectContaining({
            orderSn: 'ORD1',
            finalAmountText: '₫88.000',
            items: [expect.objectContaining({ sku: 'SKU-AO-01', name: 'Áo thun' })]
          }),
          expect.objectContaining({ orderSn: 'ORD2', finalAmountText: '₫88.000' })
        ])
      })
    );
  });

  it('ALWAYS closes background detail tab even when readFinalAmount and readOrderProducts throw', async () => {
    const clock = makeClock();
    const tabOps = createMockTabOps();
    const detailOps = createMockDetailTab({
      loadUrl: vi.fn(async () => {
        throw new Error('detail crash');
      }),
      readFinalAmount: vi.fn(async () => {
        throw new Error('eval failed');
      }),
      readOrderProducts: vi.fn(async () => {
        throw new Error('products failed');
      })
    });
    const sidecar = createMockSidecar();

    const res = await runCheckOrdersForShop(
      {
        profileId: 1,
        target: { rowKey: 'rk-1', shopId: 111, shopName: 'Shop Err' },
        tabId: 'shop-tab-1',
        checkReturns: false,
        onlyNewPrepare: false
      },
      {
        openShop: async () => ({ ok: true, tabId: 'shop-tab-1', message: 'ok' }),
        createTabOps: () => tabOps,
        openBackgroundDetailTab: async () => ({ tabId: 'bg-err', ops: detailOps }),
        sidecar,
        sleep: clock.sleep,
        now: clock.now,
        timings: FAST_TIMINGS
      }
    );

    expect(res.ok).toBe(true);
    expect(detailOps.close).toHaveBeenCalledTimes(1);
    expect(res.finalsRead).toBe(0);
    expect(sidecar.persistSync).toHaveBeenCalledWith(expect.objectContaining({ onlyNewPrepare: false }));
  });

  it('isolates return check errors so order sync stays ok: true', async () => {
    const clock = makeClock();
    const tabOps = createMockTabOps();
    const sidecar = createMockSidecar({
      getReturnCheckState: vi.fn(async () => {
        throw new Error('sidecar return boom');
      })
    });

    const res = await runCheckOrdersForShop(
      {
        profileId: 1,
        target: { rowKey: 'rk-1', shopId: 111, shopName: 'Shop Isolated' },
        tabId: 'shop-tab-1',
        readFinals: false
      },
      {
        openShop: async () => ({ ok: true, tabId: 'shop-tab-1', message: 'ok' }),
        createTabOps: () => tabOps,
        openBackgroundDetailTab: async () => ({ tabId: 'bg', ops: createMockDetailTab() }),
        sidecar,
        sleep: clock.sleep,
        now: clock.now,
        timings: FAST_TIMINGS
      }
    );

    expect(res.ok).toBe(true);
    expect(res.insertedCount).toBe(1);
    expect(res.returnStatus).toBe('error');
    expect(res.warnings.some((w) => w.includes('sidecar return boom'))).toBe(true);
    expect(sidecar.reportShopVisit).toHaveBeenCalledTimes(1);
  });

  it('skips committing when return tab cannot be confirmed (skip_wrong_tab) or summary missing (skip_no_count)', async () => {
    const clock = makeClock();
    const sidecar = createMockSidecar();

    const wrongTabRes = await runCheckOrdersForShop(
      {
        profileId: 1,
        target: { rowKey: 'rk-1', shopId: 111 },
        tabId: 't1',
        readFinals: false
      },
      {
        openShop: async () => ({ ok: true, tabId: 't1', message: 'ok' }),
        createTabOps: () => createMockTabOps({ locateReturnCaseTab: vi.fn(async () => null) }),
        openBackgroundDetailTab: async () => ({ tabId: 'bg', ops: createMockDetailTab() }),
        sidecar,
        sleep: clock.sleep,
        now: clock.now,
        timings: FAST_TIMINGS
      }
    );
    expect(wrongTabRes.ok).toBe(true);
    expect(wrongTabRes.returnStatus).toBe('skip_wrong_tab');
    expect(sidecar.commitReturnCheck).not.toHaveBeenCalled();

    const noCountRes = await runCheckOrdersForShop(
      {
        profileId: 1,
        target: { rowKey: 'rk-1', shopId: 111 },
        tabId: 't1',
        readFinals: false
      },
      {
        openShop: async () => ({ ok: true, tabId: 't1', message: 'ok' }),
        createTabOps: () => createMockTabOps({ readReturnSummaryText: vi.fn(async () => '') }),
        openBackgroundDetailTab: async () => ({ tabId: 'bg', ops: createMockDetailTab() }),
        sidecar,
        sleep: clock.sleep,
        now: clock.now,
        timings: FAST_TIMINGS
      }
    );
    expect(noCountRes.ok).toBe(true);
    expect(noCountRes.returnStatus).toBe('skip_no_count');
    expect(sidecar.commitReturnCheck).not.toHaveBeenCalled();
  });

  it('reports docDuSau=false with accurate sotLyDo for tran, sap_xep, lat_truot, and doc_hong', async () => {
    const runScenario = async (
      tabOverrides: Partial<OrdersCheckTabOps>,
      stateOverrides: Partial<OrdersReturnCheckStateDto> = {},
      evalOverrides: Partial<OrdersEvalReturnPageResultDto> = {}
    ) => {
      const clock = makeClock();
      const sidecar = createMockSidecar({
        getReturnCheckState: vi.fn(async () => ({
          shopKey: 'shop-1',
          lastReturnCount: 0,
          lastReturnCheckAt: null,
          conSot: false,
          sotLyDo: null,
          knownCodesCount: 0,
          maxPages: 10,
          maxRows: 200,
          windowDays: 30,
          ...stateOverrides
        })),
        evalReturnPage: vi.fn(async () => ({
          decision: 'process' as const,
          reason: '',
          looksWrongTabByData: false,
          cancelRowCount: 0,
          validRowCount: 1,
          unknownCount: 1,
          parsedRows: [{ returnCode: 'RET1', orderSn: 'ORD1' }],
          shouldContinue: true,
          shouldStopReason: null,
          ...evalOverrides
        }))
      });
      await runCheckOrdersForShop(
        {
          profileId: 1,
          target: { rowKey: 'rk-1', shopId: 111 },
          tabId: 't1',
          readFinals: false
        },
        {
          openShop: async () => ({ ok: true, tabId: 't1', message: 'ok' }),
          createTabOps: () => createMockTabOps(tabOverrides),
          openBackgroundDetailTab: async () => ({ tabId: 'bg', ops: createMockDetailTab() }),
          sidecar,
          sleep: clock.sleep,
          now: clock.now,
          timings: FAST_TIMINGS
        }
      );
      return vi.mocked(sidecar.commitReturnCheck).mock.calls[0]?.[0];
    };

    // sap_xep
    const sapXepCall = await runScenario(
      { locateSortOption: vi.fn(async () => null) },
      {},
      { shouldContinue: false, shouldStopReason: 'all_known' }
    );
    expect(sapXepCall?.docDuSau).toBe(false);
    expect(sapXepCall?.sotLyDo).toBe('sap_xep');

    // tran (reached maxPages while next button still exists)
    const tranCall = await runScenario(
      { findNextPage: vi.fn(async () => ({ x: 500, y: 800 })) },
      { maxPages: 1 }
    );
    expect(tranCall?.docDuSau).toBe(false);
    expect(tranCall?.sotLyDo).toBe('tran');

    // lat_truot (next button clicked twice on return list without signature change)
    let returnUrl = 'https://banhang.shopee.vn/portal/sale/returnrefundcancel';
    const latTruotCall = await runScenario({
      getUrl: () => returnUrl,
      locateReturnTab: vi.fn(async () => ({ x: 100, y: 50 })),
      findNextPage: vi.fn(async () => ({ x: 500, y: 800 })),
      readReturnListSignature: vi.fn(async () => '1|/portal/sale/return/9001')
    });
    expect(latTruotCall?.docDuSau).toBe(false);
    expect(latTruotCall?.sotLyDo).toBe('lat_truot');

    // doc_hong (summary > 0 but 0 rows scraped)
    const docHongCall = await runScenario({
      readReturnSummaryText: vi.fn(async () => '5 Yêu cầu'),
      scanReturnRows: vi.fn(async () => [])
    });
    expect(docHongCall?.docDuSau).toBe(false);
    expect(docHongCall?.sotLyDo).toBe('doc_hong');

    // sort_not_applied from evalReturnPage maps to sotLyDo='sap_xep'
    const sortNotAppliedCall = await runScenario(
      {},
      {},
      { shouldContinue: false, shouldStopReason: 'sort_not_applied' }
    );
    expect(sortNotAppliedCall?.docDuSau).toBe(false);
    expect(sortNotAppliedCall?.sotLyDo).toBe('sap_xep');
  });

  it('stops pagination on skip_wrong_tab_data but still calls commitReturnCheck for salvage', async () => {
    const clock = makeClock();
    const findNextPage = vi.fn(async () => ({ x: 500, y: 800 }));
    const sidecar = createMockSidecar({
      evalReturnPage: vi.fn(async () => ({
        decision: 'skip_wrong_tab_data' as const,
        reason: 'Nhiều dòng đơn hủy trong dữ liệu trả hàng',
        looksWrongTabByData: true,
        cancelRowCount: 4,
        validRowCount: 1,
        unknownCount: 1,
        parsedRows: [{ returnCode: 'RET1', orderSn: 'ORD1' }],
        shouldContinue: true,
        shouldStopReason: null
      })),
      commitReturnCheck: vi.fn(async () => ({
        committed: false,
        skipped: true,
        skipReason: 'wrong_tab_data',
        insertedReturnCodes: 1,
        updatedReturnCodes: 0,
        matchedOrdersCount: 1,
        conSot: false,
        sotLyDo: null,
        lastReturnCount: 0,
        warnings: ['Đã vớt 1 mã thật, giữ nguyên mốc.']
      }))
    });

    const trustedClick = vi.fn(async () => undefined);
    const res = await runCheckOrdersForShop(
      {
        profileId: 1,
        target: { rowKey: 'rk-1', shopId: 111, shopName: 'Shop Salvage' },
        tabId: 't1',
        readFinals: false,
        maxPages: 1
      },
      {
        openShop: async () => ({ ok: true, tabId: 't1', message: 'ok' }),
        createTabOps: () => createMockTabOps({ findNextPage, trustedClick }),
        openBackgroundDetailTab: async () => ({ tabId: 'bg', ops: createMockDetailTab() }),
        sidecar,
        sleep: clock.sleep,
        now: clock.now,
        timings: FAST_TIMINGS
      }
    );

    expect(res.ok).toBe(true);
    expect(res.returnStatus).toBe('wrong_tab_data');
    expect(res.returnInserted).toBe(1);
    expect(sidecar.evalReturnPage).toHaveBeenCalledTimes(1);
    expect(sidecar.commitReturnCheck).toHaveBeenCalledTimes(1);
    expect(sidecar.commitReturnCheck).toHaveBeenCalledWith(
      expect.objectContaining({
        pagesRead: 1,
        rows: [
          expect.objectContaining({
            headHtml: expect.stringContaining('return-row-item-head'),
            laTraHang: true
          })
        ]
      })
    );
    expect(findNextPage).not.toHaveBeenCalled();
    expect(trustedClick).not.toHaveBeenCalledWith(500, 800);
  });

  it('respects AbortSignal in multi-shop loop and closes background tab', async () => {
    const clock = makeClock();
    const controller = new AbortController();
    const detailOps = createMockDetailTab({
      waitFinishLoad: vi.fn(async () => {
        controller.abort();
      })
    });
    const openShop = vi.fn(async (rk: string) => ({ ok: true, tabId: `tab-${rk}`, message: 'ok' }));
    const closeOrReturnShop = vi.fn(async () => undefined);

    const status = await runCheckOrdersMultiShop(
      {
        input: { profileId: 1, shopRowKeys: ['s1', 's2'] },
        targets: [
          { rowKey: 's1', shopId: 1, shopName: 'Shop 1' },
          { rowKey: 's2', shopId: 2, shopName: 'Shop 2' }
        ],
        signal: controller.signal
      },
      {
        openShop,
        createTabOps: () => createMockTabOps(),
        openBackgroundDetailTab: async () => ({ tabId: 'bg-abort', ops: detailOps }),
        closeOrReturnShop,
        sidecar: createMockSidecar(),
        sleep: clock.sleep,
        now: clock.now,
        timings: FAST_TIMINGS
      }
    );

    expect(status.running).toBe(false);
    expect(openShop).toHaveBeenCalledTimes(1);
    expect(detailOps.close).toHaveBeenCalledTimes(1);
    expect(closeOrReturnShop).toHaveBeenCalledTimes(1);
    expect(status.message).toContain('Đã dừng');
  });

  it('dismissBlockingModals forwards exceptTitleReSrc to checkbox and button locators', async () => {
    const clock = makeClock();
    const locateBlockingModalCheckbox = vi.fn(async () => null);
    const locateBlockingModalButton = vi.fn(async () => null);
    const tabOps = createMockTabOps({
      locateBlockingModalCheckbox,
      locateBlockingModalButton
    });

    const closed = await dismissBlockingModals(tabOps, {
      timings: FAST_TIMINGS,
      now: clock.now,
      sleepFn: clock.sleep,
      logPrefix: '[test] ',
      exceptTitleReSrc: '^sua dia chi$'
    });

    expect(closed).toBe(0);
    expect(locateBlockingModalCheckbox).toHaveBeenCalledWith('^sua dia chi$');
    expect(locateBlockingModalButton).toHaveBeenCalledWith('^sua dia chi$');
  });
});

describe('O4 pre-sync and GSheet wiring', () => {
  it('ignores transient syncPickupAlerts and pullGsheetConfigFromHub errors before opening shops', async () => {
    const syncPickupAlerts = vi.fn(async () => {
      throw new Error('alert sync transient failure');
    });
    const pullGsheetConfigFromHub = vi.fn(async () => {
      throw new Error('gsheet pull transient failure');
    });
    const openShop = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 45));
      throw new Error('unexpected shop crash');
    });

    await expect(
      runCheckOrdersMultiShop(
        {
          input: { profileId: 9, shopRowKeys: ['s1'] },
          targets: [{ rowKey: 's1', shopId: 1, shopName: 'Shop Boom' }]
        },
        {
          openShop,
          createTabOps: () => createMockTabOps(),
          openBackgroundDetailTab: async () => ({ tabId: 'bg', ops: createMockDetailTab() }),
          sidecar: createMockSidecar({
            syncPickupAlerts,
            pullGsheetConfigFromHub
          }),
          timings: FAST_TIMINGS
        }
      )
    ).rejects.toThrow('unexpected shop crash');

    expect(syncPickupAlerts).toHaveBeenCalledWith({ profileId: 9 });
    expect(pullGsheetConfigFromHub).toHaveBeenCalledTimes(1);
    expect(openShop).toHaveBeenCalledWith('s1', undefined);
  });

  it('stops cleanly when aborted mid-run', async () => {
    const controller = new AbortController();
    const detailOps = createMockDetailTab({
      waitFinishLoad: vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 35));
        controller.abort();
      })
    });

    const status = await runCheckOrdersMultiShop(
      {
        input: { profileId: 11, shopRowKeys: ['s1', 's2'] },
        targets: [
          { rowKey: 's1', shopId: 1, shopName: 'Shop 1' },
          { rowKey: 's2', shopId: 2, shopName: 'Shop 2' }
        ],
        signal: controller.signal
      },
      {
        openShop: async (rk) => ({ ok: true, tabId: `tab-${rk}`, message: 'ok' }),
        createTabOps: () => createMockTabOps(),
        openBackgroundDetailTab: async () => ({ tabId: 'bg', ops: detailOps }),
        sidecar: createMockSidecar(),
        timings: FAST_TIMINGS
      }
    );

    expect(status.running).toBe(false);
    expect(status.message).toContain('Đã dừng');
  });

  it('populates gsheetSent / gsheetAdded / gsheetErrors and warnings on happy path', async () => {
    const clock = makeClock();
    const pushToGsheet = vi.fn(async () => ({
      skipped: false,
      skipReason: null,
      ordersConsidered: 3,
      ordersSent: 3,
      ordersAdded: 2,
      ordersUpdated: 1,
      ordersWithFile: 2,
      ordersErrors: 1,
      ordersGenSkipped: 0,
      returnCodesSent: 1,
      returnCodesMarked: 1,
      returnCodesSkipped: 0,
      warnings: ['Cảnh báo GSheet thử nghiệm']
    }));

    const res = await runCheckOrdersForShop(
      {
        profileId: 5,
        target: { rowKey: 'rk-gs', shopId: 505, shopName: 'Shop GS', shopLogin: 'shopgs' },
        tabId: 'tab-gs',
        readFinals: false,
        checkReturns: false
      },
      {
        openShop: async () => ({ ok: true, tabId: 'tab-gs', message: 'ok' }),
        createTabOps: () => createMockTabOps(),
        openBackgroundDetailTab: async () => ({ tabId: 'bg', ops: createMockDetailTab() }),
        sidecar: createMockSidecar({ pushToGsheet }),
        sleep: clock.sleep,
        now: clock.now,
        timings: FAST_TIMINGS
      }
    );

    expect(res.ok).toBe(true);
    expect(pushToGsheet).toHaveBeenCalledWith({
      profileId: 5,
      shopId: 505,
      shopRowKey: 'rk-gs',
      shopLogin: 'shopgs',
      includeReturnCodes: true
    });
    expect(res.gsheetSent).toBe(3);
    expect(res.gsheetAdded).toBe(2);
    expect(res.gsheetErrors).toBe(1);
    expect(res.warnings).toContain('Cảnh báo GSheet thử nghiệm');
  });

  it('isolates pushToGsheet failure so result.ok remains true', async () => {
    const clock = makeClock();
    const pushToGsheet = vi.fn(async () => {
      throw new Error('GSheet HTTP 500');
    });

    const res = await runCheckOrdersForShop(
      {
        profileId: 5,
        target: { rowKey: 'rk-gs-err', shopId: 506, shopName: 'Shop GS Err' },
        tabId: 'tab-gs-err',
        readFinals: false,
        checkReturns: false
      },
      {
        openShop: async () => ({ ok: true, tabId: 'tab-gs-err', message: 'ok' }),
        createTabOps: () => createMockTabOps(),
        openBackgroundDetailTab: async () => ({ tabId: 'bg', ops: createMockDetailTab() }),
        sidecar: createMockSidecar({ pushToGsheet }),
        sleep: clock.sleep,
        now: clock.now,
        timings: FAST_TIMINGS
      }
    );

    expect(res.ok).toBe(true);
    expect(res.insertedCount).toBe(1);
    expect(res.gsheetSent).toBe(0);
    expect(res.gsheetAdded).toBe(0);
    expect(res.gsheetErrors).toBe(0);
    expect(res.warnings.some((w) => w.includes('GSheet HTTP 500'))).toBe(true);
  });
});

describe('runCheckOrdersParallelProfiles', () => {
  it('runs 3 profiles with parallelCount=2, caps overlap at 2, and merges results in stable job order', async () => {
    let current = 0;
    let maxConcurrent = 0;
    const snapshots: Array<{ phaseText: string; running: boolean }> = [];

    const gates = new Map<number, { entered: () => void; release: () => void }>();
    const waitEntered = (pid: number) =>
      new Promise<void>((res) => {
        const g = gates.get(pid);
        if (g) g.entered = res;
      });
    const makeGate = (pid: number) => {
      let releaseFn!: () => void;
      const promise = new Promise<void>((res) => {
        releaseFn = res;
      });
      const gate = { entered: () => undefined, release: releaseFn };
      gates.set(pid, gate);
      return { gate, promise };
    };

    const g1 = makeGate(1);
    const g2 = makeGate(2);
    const g3 = makeGate(3);
    const gatePromises = new Map([
      [1, g1.promise],
      [2, g2.promise],
      [3, g3.promise]
    ]);
    const p1Entered = waitEntered(1);
    const p2Entered = waitEntered(2);
    const p3Entered = waitEntered(3);

    const runPromise = runCheckOrdersParallelProfiles({
      jobs: [
        { profileId: 1, profileName: 'Acc A' },
        { profileId: 2, profileName: 'Acc B' },
        { profileId: 3, profileName: 'Acc C' }
      ],
      parallelCount: 2,
      onStatusChange: (s) => snapshots.push({ phaseText: s.phaseText, running: s.running }),
      runOneProfile: async (job, _sig, onProfileStatus) => {
        current++;
        maxConcurrent = Math.max(maxConcurrent, current);
        onProfileStatus({
          ...createIdleOrdersCheckStatus(),
          running: true,
          profileId: job.profileId,
          currentShopIndex: 1,
          totalShops: 2,
          currentShopName: `Shop ${job.profileId}-1`,
          phaseText: `Đang quét shop ${job.profileId}-1`,
          message: `Đang quét shop ${job.profileId}-1`
        });
        gates.get(job.profileId)!.entered();
        await gatePromises.get(job.profileId)!;
        current--;
        return {
          ...createIdleOrdersCheckStatus(),
          running: false,
          profileId: job.profileId,
          currentShopIndex: 2,
          totalShops: 2,
          phaseText: 'Hoàn tất',
          message: 'Hoàn tất',
          results: [
            {
              rowKey: `rk-${job.profileId}-1`,
              shopId: job.profileId * 10 + 1,
              shopName: `Shop ${job.profileId}-1`,
              shopLogin: `s${job.profileId}_1`,
              ok: true,
              scannedCount: 5,
              insertedCount: 1,
              updatedCount: 0,
              finalsRead: 1,
              finalsTarget: 1,
              warnings: []
            }
          ]
        };
      }
    });

    await Promise.all([p1Entered, p2Entered]);
    expect(current).toBe(2);
    expect(maxConcurrent).toBe(2);

    // Finish profile 2 BEFORE profile 1 so we verify stable job-order merging (1, 2, 3)
    g2.gate.release();
    await p3Entered;
    expect(maxConcurrent).toBe(2);
    g3.gate.release();
    g1.gate.release();

    const final = await runPromise;
    expect(final.running).toBe(false);
    expect(final.parallelCount).toBe(2);
    expect(final.totalProfiles).toBe(3);
    expect(final.completedProfiles).toBe(3);
    expect(final.error).toBeNull();
    expect(final.profileProgress?.map((p) => p.status)).toEqual(['done', 'done', 'done']);
    expect(final.results.map((r) => [r.profileId, r.profileName, r.rowKey])).toEqual([
      [1, 'Acc A', 'rk-1-1'],
      [2, 'Acc B', 'rk-2-1'],
      [3, 'Acc C', 'rk-3-1']
    ]);
    expect(snapshots.some((s) => s.phaseText.includes('Đang chạy song song 2/3 hồ sơ'))).toBe(true);
  });

  it('isolates needs_human (/verify) and lease-blocked errors while sibling profiles finish cleanly', async () => {
    const final = await runCheckOrdersParallelProfiles({
      jobs: [
        { profileId: 1, profileName: 'Verify Acc' },
        { profileId: 2, profileName: 'Lease Acc' },
        { profileId: 3, profileName: 'Good Acc' }
      ],
      parallelCount: 3,
      getProfileAbortReason: (pid) => (pid === 1 ? 'verify' : null),
      runOneProfile: async (job) => {
        if (job.profileId === 1) {
          return {
            ...createIdleOrdersCheckStatus(),
            running: false,
            profileId: 1,
            phaseText: 'Phát hiện /verify',
            message: 'Phát hiện /verify',
            error: 'Phát hiện trang xác minh (/verify)'
          };
        }
        if (job.profileId === 2) {
          return {
            ...createIdleOrdersCheckStatus(),
            running: false,
            profileId: 2,
            phaseText: 'Không mở được shop',
            message: 'Không mở được shop',
            error: 'Không mở được shop từ danh sách (/portal/shop).'
          };
        }
        return {
          ...createIdleOrdersCheckStatus(),
          running: false,
          profileId: 3,
          currentShopIndex: 2,
          totalShops: 2,
          phaseText: 'Hoàn tất 2/2',
          message: 'Hoàn tất 2/2',
          results: [
            {
              rowKey: 'rk-3-a',
              shopId: 31,
              shopName: 'Good Shop A',
              shopLogin: 'gooda',
              ok: true,
              scannedCount: 3,
              insertedCount: 2,
              updatedCount: 1,
              finalsRead: 2,
              finalsTarget: 2,
              warnings: []
            },
            {
              rowKey: 'rk-3-b',
              shopId: 32,
              shopName: 'Good Shop B',
              shopLogin: 'goodb',
              ok: true,
              scannedCount: 4,
              insertedCount: 0,
              updatedCount: 4,
              finalsRead: 0,
              finalsTarget: 0,
              warnings: []
            }
          ]
        };
      }
    });

    expect(final.running).toBe(false);
    expect(final.completedProfiles).toBe(3);
    expect(final.profileProgress?.map((p) => p.status)).toEqual([
      'needs_human',
      'failed',
      'done'
    ]);
    expect(final.profileProgress?.[0].error).toContain('/verify');
    expect(final.profileProgress?.[1].error).toContain('Không mở được shop từ danh sách (/portal/shop).');
    expect(final.results).toHaveLength(2);
    expect(final.results.every((r) => r.ok && r.profileId === 3 && r.profileName === 'Good Acc')).toBe(
      true
    );
    expect(final.error).toContain('Verify Acc');
    expect(final.error).toContain('Lease Acc');
  });

  it('stops all workers and marks unstarted profiles as stopped on global AbortSignal', async () => {
    const globalController = new AbortController();
    const startedIds: number[] = [];

    const final = await runCheckOrdersParallelProfiles({
      jobs: [
        { profileId: 1, profileName: 'Acc 1' },
        { profileId: 2, profileName: 'Acc 2' },
        { profileId: 3, profileName: 'Acc 3' }
      ],
      parallelCount: 1,
      signal: globalController.signal,
      runOneProfile: async (job) => {
        startedIds.push(job.profileId);
        globalController.abort();
        return {
          ...createIdleOrdersCheckStatus(),
          running: false,
          profileId: job.profileId,
          phaseText: 'Đã dừng',
          message: 'Đã dừng'
        };
      }
    });

    expect(startedIds).toEqual([1]);
    expect(final.running).toBe(false);
    expect(final.profileProgress?.map((p) => p.status)).toEqual([
      'stopped',
      'stopped',
      'stopped'
    ]);
    expect(final.message).toContain('Đã dừng');
  });
});

describe('resolveTargetShopRowKeysForProfile', () => {
  const all = ['row-1', 'row-2', 'row-3'];

  it('returns all row keys when map or profile entry is missing', () => {
    expect(resolveTargetShopRowKeysForProfile(all, undefined, 1)).toEqual(all);
    expect(resolveTargetShopRowKeysForProfile(all, null, 1)).toEqual(all);
    expect(resolveTargetShopRowKeysForProfile(all, { 2: ['row-1'] }, 1)).toEqual(all);
    expect(resolveTargetShopRowKeysForProfile(all, { 1: ['row-2'] }, undefined)).toEqual(all);
  });

  it('filters to custom subset preserving allRowKeys order', () => {
    expect(resolveTargetShopRowKeysForProfile(all, { 1: ['row-3', 'row-1'] }, 1)).toEqual([
      'row-1',
      'row-3'
    ]);
  });

  it('returns empty array instead of falling back when custom subset is non-empty but stale', () => {
    expect(resolveTargetShopRowKeysForProfile(all, { 1: ['removed-a', 'removed-b'] }, 1)).toEqual(
      []
    );
  });

  it('returns empty array when explicit empty array is provided', () => {
    expect(resolveTargetShopRowKeysForProfile(all, { 1: [] }, 1)).toEqual([]);
  });
});

describe('validateOrdersCheckPreRunConfig', () => {
  const validGsheet = { webAppUrl: 'https://script.google.com/macros/s/abc/exec' };
  const validNotify = { webhookLoiApp: 'https://hooks.slack.com/services/T00/B00/XXX' };
  const validProfile = {
    profileId: 1,
    profileName: 'Acc One',
    pickupProvince: 'Thanh Hóa',
    invoiceDir: 'C:\\slips'
  };

  it('rejects missing or invalid Google Sheet Web App URL', () => {
    const missing = validateOrdersCheckPreRunConfig({
      gsheetConfig: { webAppUrl: '' },
      notifyConfig: validNotify,
      profiles: [validProfile]
    });
    expect(missing.ok).toBe(false);
    expect(missing.errors.some((e) => e.includes('Google Sheet'))).toBe(true);

    const invalid = validateOrdersCheckPreRunConfig({
      gsheetConfig: { webAppUrl: 'https://docs.google.com/spreadsheets/d/123' },
      notifyConfig: validNotify,
      profiles: [validProfile]
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.errors.some((e) => e.includes('https://script.google.com/'))).toBe(true);
  });

  it('rejects missing or invalid Slack/Telegram webhook URL', () => {
    const missing = validateOrdersCheckPreRunConfig({
      gsheetConfig: validGsheet,
      notifyConfig: { webhookLoiApp: '   ' },
      profiles: [validProfile]
    });
    expect(missing.ok).toBe(false);
    expect(missing.errors.some((e) => e.includes('Slack Webhook'))).toBe(true);

    const tgGetUpdates = validateOrdersCheckPreRunConfig({
      gsheetConfig: validGsheet,
      notifyConfig: { webhookLoiApp: 'https://api.telegram.org/bot123/getUpdates' },
      profiles: [validProfile]
    });
    expect(tgGetUpdates.ok).toBe(false);
    expect(tgGetUpdates.errors.some((e) => e.includes('getUpdates'))).toBe(true);

    const tgNoChatId = validateOrdersCheckPreRunConfig({
      gsheetConfig: validGsheet,
      notifyConfig: { webhookLoiApp: 'https://api.telegram.org/bot123/sendMessage' },
      profiles: [validProfile]
    });
    expect(tgNoChatId.ok).toBe(false);
    expect(tgNoChatId.errors.some((e) => e.includes('chat_id'))).toBe(true);
  });

  it('rejects missing or disallowed pickupProvince and missing invoiceDir', () => {
    const missingProv = validateOrdersCheckPreRunConfig({
      gsheetConfig: validGsheet,
      notifyConfig: validNotify,
      profiles: [{ ...validProfile, pickupProvince: '' }]
    });
    expect(missingProv.ok).toBe(false);
    expect(missingProv.errors.some((e) => e.includes('chưa chọn Tỉnh lấy hàng'))).toBe(true);

    const badProv = validateOrdersCheckPreRunConfig({
      gsheetConfig: validGsheet,
      notifyConfig: validNotify,
      profiles: [{ ...validProfile, pickupProvince: 'Đà Nẵng' }]
    });
    expect(badProv.ok).toBe(false);
    expect(badProv.errors.some((e) => e.includes('Đà Nẵng'))).toBe(true);

    const missingDir = validateOrdersCheckPreRunConfig({
      gsheetConfig: validGsheet,
      notifyConfig: validNotify,
      profiles: [{ ...validProfile, invoiceDir: '   ' }]
    });
    expect(missingDir.ok).toBe(false);
    expect(missingDir.errors.some((e) => e.includes('Thư mục lưu phiếu PDF'))).toBe(true);
  });

  it('reports the specific profile name when one profile in a multi-profile run is missing config', () => {
    const res = validateOrdersCheckPreRunConfig({
      gsheetConfig: validGsheet,
      notifyConfig: validNotify,
      profiles: [
        validProfile,
        { profileId: 2, profileName: 'Acc Missing PDF', pickupProvince: 'Hà Nội', invoiceDir: '' }
      ]
    });
    expect(res.ok).toBe(false);
    expect(res.errors).toHaveLength(1);
    expect(res.errors[0]).toContain('Acc Missing PDF');
    expect(res.message).toContain('Không thể chạy Check đơn');
  });

  it('accepts all three allowed pickup provinces when all 4 config items are valid', () => {
    for (const province of ['Thanh Hóa', 'Hà Nội', 'TP Hồ Chí Minh']) {
      const res = validateOrdersCheckPreRunConfig({
        gsheetConfig: validGsheet,
        notifyConfig: validNotify,
        profiles: [{ ...validProfile, pickupProvince: province }]
      });
      expect(res.ok).toBe(true);
      expect(res.errors).toEqual([]);
      expect(res.message).toBe('');
    }
  });
});

describe('runCheckOrdersMultiShop pickup address failure continuation', () => {
  it('stops Shop 1 on pickup failure, continues Shop 2 to success, and records pickup error summary', async () => {
    const clock = makeClock();
    const fastPrepTimings = {
      ...DEFAULT_ORDERS_PREPARE_TIMINGS,
      pageLoadTimeoutMs: 100,
      afterShippingLoadMs: 5,
      addrTabTimeoutMs: 20,
      afterAddrTabClickMs: 5,
      addrFindTimeoutMs: 30,
      addrPollMs: 10,
      modalOpenTimeoutMs: 20,
      modalPollMs: 10,
      afterModalOpenMs: 5,
      checkboxClickDelayMs: 5,
      afterSaveClickMs: 5,
      afterConfirmClickMs: 5,
      verifyTagTimeoutMs: 20,
      verifyTagPollMs: 10,
      overlayWaitTimeoutMs: 20,
      overlayPollMs: 5
    };
    const makePrepOps = (findAddressOk: boolean): OrdersPrepareTabOps => ({
      isDestroyed: () => false,
      getUrl: () => 'https://banhang.shopee.vn/portal/all-settings/shipping',
      loadUrl: vi.fn(async () => undefined),
      waitFinishLoad: vi.fn(async () => undefined),
      trustedClick: vi.fn(async () => undefined),
      locateText: vi.fn(async () => null),
      locateBlockingModalCheckbox: vi.fn(async () => null),
      locateBlockingModalButton: vi.fn(async () => null),
      checkOverlay: vi.fn(async () => ''),
      findAddressEdit: vi.fn(async () =>
        findAddressOk ? { found: true, hasTag: true, hasEdit: true, x: 100, y: 200 } : null
      ),
      findOtherAddressEdit: vi.fn(async () => ({ found: true, hasEdit: true, x: 150, y: 250 })),
      modalHasTitle: vi.fn(async () => true),
      anyModalVisible: vi.fn(async () => false),
      locateInModal: vi.fn(async (_t, _s, re) => {
        if (re === '^luu$') return { x: 400, y: 500, selected: false };
        if (re === '^xac nhan$') return { x: 420, y: 520, selected: false };
        return null;
      }),
      firstUncheckedBox: vi.fn(async () => null),
      checkboxCount: vi.fn(async () => ({ total: 1, done: 1 })),
      readOrderCount: vi.fn(async () => 1),
      readListSignature: vi.fn(async () => '1|ORD1'),
      findNextPage: vi.fn(async () => null),
      findPrepareOrder: vi.fn(async () => null),
      readModalTracking: vi.fn(async () => ''),
      findPrintButton: vi.fn(async () => null),
      findPrintInCardBySn: vi.fn(async () => ({ found: false, hasPrint: false, x: 0, y: 0 })),
      dumpClickables: vi.fn(async () => '[]'),
      getSelfTabId: () => 'tab',
      listTabIds: () => ['tab'],
      getTabUrl: () => '',
      fetchSlipBase64: vi.fn(async () => ''),
      closeTab: vi.fn(async () => undefined)
    });

    const prepByTab: Record<string, OrdersPrepareTabOps> = {
      'tab-s1': makePrepOps(false),
      'tab-s2': makePrepOps(true)
    };
    const recordPickupAlert = vi.fn(async () => ({
      alert: {
        profileId: 1,
        shopLogin: 'shop_fail',
        province: 'TP Hồ Chí Minh',
        createdAt: '2026-12-29T00:00:00Z',
        dismissedAt: null,
        hubRev: 1,
        choDay: false
      },
      hubPushed: false,
      hubError: null,
      slackSent: true
    }));

    const finalStatus = await runCheckOrdersMultiShop(
      {
        input: {
          profileId: 1,
          shopRowKeys: ['s1', 's2'],
          readFinals: false,
          checkReturns: false,
          prepareOrders: true,
          pickupProvince: 'TP Hồ Chí Minh',
          invoiceDir: 'C:\\slips'
        },
        targets: [
          { rowKey: 's1', shopId: 1, shopName: 'Shop Fail', shopLogin: 'shop_fail' },
          { rowKey: 's2', shopId: 2, shopName: 'Shop OK', shopLogin: 'shop_ok' }
        ]
      },
      {
        openShop: async (rk) => ({ ok: true, tabId: `tab-${rk}`, message: 'ok' }),
        createTabOps: () => createMockTabOps(),
        prepareOps: (tabId) => prepByTab[tabId] ?? null,
        openBackgroundDetailTab: async () => ({ tabId: 'bg', ops: createMockDetailTab() }),
        sidecar: createMockSidecar({
          decideAddressStep: vi.fn(async () => ({
            step: 'dat_roi_xu_don' as const,
            hasActiveAlert: false,
            pickupProvince: 'TP Hồ Chí Minh',
            invoiceDir: 'C:\\slips'
          })),
          recordPickupAlert
        }),
        sleep: clock.sleep,
        now: clock.now,
        timings: FAST_TIMINGS,
        prepareTimings: fastPrepTimings
      }
    );

    expect(finalStatus.running).toBe(false);
    expect(finalStatus.results).toHaveLength(2);
    expect(finalStatus.results[0].ok).toBe(false);
    expect(finalStatus.results[0].pickupAddressStatus).toBe('failed');
    expect(finalStatus.results[0].error).toContain('Không đặt được địa chỉ lấy hàng');
    expect(finalStatus.results[1].ok).toBe(true);
    expect(finalStatus.results[1].pickupAddressStatus).toBe('ok');
    expect(finalStatus.error).toBe('Lỗi đặt địa chỉ lấy hàng tại 1 shop: Shop Fail');
    expect(recordPickupAlert).toHaveBeenCalledTimes(1);
  });
});
