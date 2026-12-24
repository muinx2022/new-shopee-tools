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
  dismissBlockingModals,
  parseReturnSummaryCount,
  runCheckOrdersForShop,
  runCheckOrdersMultiShop,
  type OrdersCheckDeps,
  type OrdersCheckSidecarOps,
  type OrdersCheckTabOps,
  type OrdersDetailTabOps
} from '../src/main/flows/orders-check-flow';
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

describe('O4 lease, pre-sync, and GSheet wiring', () => {
  it('finishes immediately without opening shops or calling leaseRelease when lease is blocked', async () => {
    const clock = makeClock();
    const openShop = vi.fn(async () => ({ ok: true, tabId: 'tab-1', message: 'ok' }));
    const leaseReserve = vi.fn(async () => ({
      granted: false,
      blocked: true,
      accountKey: 'acc-1',
      mode: 'hub' as const,
      error: null
    }));
    const leaseHeartbeat = vi.fn(async () => ({ ok: true, accountKey: 'acc-1', error: null }));
    const leaseRelease = vi.fn(async () => ({ released: true, accountKey: 'acc-1', error: null }));
    const syncPickupAlerts = vi.fn(async () => ({
      pushed: 0,
      pulledApplied: 0,
      keptLocal: 0,
      activeCount: 0,
      error: null
    }));
    const pullGsheetConfigFromHub = vi.fn(async () => ({
      fetched: false,
      applied: false,
      config: { webAppUrl: '', tabName: '', sheet2: '', effectiveAutoTab: 'T12', updatedAt: null },
      message: 'none'
    }));

    const status = await runCheckOrdersMultiShop(
      {
        input: { profileId: 7, shopRowKeys: ['s1', 's2'] },
        targets: [
          { rowKey: 's1', shopId: 1, shopName: 'Shop 1' },
          { rowKey: 's2', shopId: 2, shopName: 'Shop 2' }
        ]
      },
      {
        openShop,
        createTabOps: () => createMockTabOps(),
        openBackgroundDetailTab: async () => ({ tabId: 'bg', ops: createMockDetailTab() }),
        sidecar: createMockSidecar({
          leaseReserve,
          leaseHeartbeat,
          leaseRelease,
          syncPickupAlerts,
          pullGsheetConfigFromHub
        }),
        sleep: clock.sleep,
        now: clock.now,
        timings: FAST_TIMINGS
      }
    );

    expect(status.running).toBe(false);
    expect(status.error).toContain('lease blocked');
    expect(status.results).toHaveLength(0);
    expect(leaseReserve).toHaveBeenCalledWith({ profileId: 7 });
    expect(openShop).not.toHaveBeenCalled();
    expect(leaseHeartbeat).not.toHaveBeenCalled();
    expect(leaseRelease).not.toHaveBeenCalled();
    expect(syncPickupAlerts).not.toHaveBeenCalled();
    expect(pullGsheetConfigFromHub).not.toHaveBeenCalled();
  });

  it('sends leaseHeartbeat and ALWAYS calls leaseRelease in finally when a shop throws', async () => {
    const leaseReserve = vi.fn(async () => ({
      granted: true,
      blocked: false,
      accountKey: 'acc-hub',
      mode: 'hub' as const,
      error: null
    }));
    const leaseHeartbeat = vi.fn(async () => ({ ok: true, accountKey: 'acc-hub', error: null }));
    const leaseRelease = vi.fn(async () => ({ released: true, accountKey: 'acc-hub', error: null }));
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
            leaseReserve,
            leaseHeartbeat,
            leaseRelease,
            syncPickupAlerts,
            pullGsheetConfigFromHub
          }),
          timings: { ...FAST_TIMINGS, leaseHeartbeatMs: 15 }
        }
      )
    ).rejects.toThrow('unexpected shop crash');

    expect(leaseReserve).toHaveBeenCalledWith({ profileId: 9 });
    expect(syncPickupAlerts).toHaveBeenCalledWith({ profileId: 9 });
    expect(pullGsheetConfigFromHub).toHaveBeenCalledTimes(1);
    expect(leaseHeartbeat).toHaveBeenCalled();
    expect(leaseHeartbeat).toHaveBeenCalledWith({ profileId: 9 });
    expect(leaseRelease).toHaveBeenCalledTimes(1);
    expect(leaseRelease).toHaveBeenCalledWith({ profileId: 9 });
  });

  it('calls leaseRelease in finally when aborted mid-run', async () => {
    const controller = new AbortController();
    const leaseReserve = vi.fn(async () => ({
      granted: true,
      blocked: false,
      accountKey: 'acc-abort',
      mode: 'hub' as const,
      error: null
    }));
    const leaseHeartbeat = vi.fn(async () => ({ ok: true, accountKey: 'acc-abort', error: null }));
    const leaseRelease = vi.fn(async () => ({ released: true, accountKey: 'acc-abort', error: null }));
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
        sidecar: createMockSidecar({ leaseReserve, leaseHeartbeat, leaseRelease }),
        timings: { ...FAST_TIMINGS, leaseHeartbeatMs: 15 }
      }
    );

    expect(status.running).toBe(false);
    expect(status.message).toContain('Đã dừng');
    expect(leaseHeartbeat).toHaveBeenCalledWith({ profileId: 11 });
    expect(leaseRelease).toHaveBeenCalledTimes(1);
    expect(leaseRelease).toHaveBeenCalledWith({ profileId: 11 });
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
