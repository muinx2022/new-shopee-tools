import { describe, expect, it, vi } from 'vitest';
import type {
  BrowserProfileDto,
  PmPriceAuctionRunInput,
  PmPriceAuctionRunStatusDto
} from '@new-shopee-tools/shared-contracts';
import {
  buildAuctionProductKey,
  createIdlePriceAuctionStatus,
  createWebContentsPriceAuctionPageIo,
  executePriceAuctionMultiShop,
  parseHomeAuctionCount,
  parseVietnamesePrice,
  pickBestVariationForAuction,
  type AuctionScanResult,
  type AuctionVariationCandidate,
  type PriceAuctionPageIo,
  type ScannedAuctionProduct
} from '../src/main/flows/product-man-price-auction-flow';
import {
  normalizePriceAuctionJobs,
  normalizePriceAuctionParallelCount,
  runSequentialPriceAuctionProfiles
} from '../src/main/flows/product-man-multi-profile-runner';

function makeProfile(id: number, overrides: Partial<BrowserProfileDto> = {}): BrowserProfileDto {
  return {
    id,
    name: `Acc ${id}`,
    lane: 'xem',
    loginType: 'subaccount',
    subaccountUser: `sub${id}@shop.vn`,
    proxyUrl: null,
    notes: null,
    partitionKey: `persist:p-${id}`,
    shopCount: 1,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides
  };
}

function makeVar(
  rowTag: string,
  minPrice: number | null,
  opts: Partial<AuctionVariationCandidate> = {}
): AuctionVariationCandidate {
  return {
    rowTag,
    modelId: opts.modelId ?? rowTag,
    label: opts.label ?? rowTag,
    minPrice,
    minPriceRaw: minPrice !== null ? String(minPrice) : '',
    disabled: opts.disabled ?? false,
    order: opts.order ?? 0
  };
}

describe('price auction pure helpers', () => {
  it('parses Vietnamese prices accurately', () => {
    expect(parseVietnamesePrice('76497')).toBe(76497);
    expect(parseVietnamesePrice('₫ 96.976')).toBe(96976);
    expect(parseVietnamesePrice('87,215₫')).toBe(87215);
    expect(parseVietnamesePrice('1.234.567 đ')).toBe(1234567);
    expect(parseVietnamesePrice('10000.00')).toBe(10000);
    expect(parseVietnamesePrice(0)).toBe(0);
    expect(parseVietnamesePrice('')).toBeNull();
    expect(parseVietnamesePrice('—')).toBeNull();
    expect(parseVietnamesePrice(-50)).toBeNull();
  });

  it('parses home auction counters accurately', () => {
    expect(parseHomeAuctionCount('1361')).toBe(1361);
    expect(parseHomeAuctionCount('1.361')).toBe(1361);
    expect(parseHomeAuctionCount('1,361')).toBe(1361);
    expect(parseHomeAuctionCount('999+')).toBe(999);
    expect(parseHomeAuctionCount('0')).toBe(0);
    expect(parseHomeAuctionCount('Tham gia Đấu Giá Rẻ Vô Địch')).toBe(0);
    expect(parseHomeAuctionCount(42)).toBe(42);
  });

  it('builds stable product keys with parentItemId priority', () => {
    expect(
      buildAuctionProductKey({
        parentItemId: '54071065828',
        title: 'Giày Bệt Nữ',
        variations: [{ modelId: '376691656840' }]
      })
    ).toBe('item:54071065828');
    expect(
      buildAuctionProductKey({
        parentItemId: null,
        title: 'Giày Bệt Nữ',
        variations: [{ modelId: '376691656840' }]
      })
    ).toBe('model:376691656840');
    expect(
      buildAuctionProductKey({
        parentItemId: null,
        title: '  Giày   Bệt Nữ  ',
        variations: []
      })
    ).toBe('title:giay bet nu');
  });

  it('picks variation with highest minimum nomination price and skips disabled/null', () => {
    const vars = [
      makeVar('r1', 87215, { order: 0 }),
      makeVar('r2', 96976, { order: 1 }),
      makeVar('r3', 120000, { order: 2, disabled: true }),
      makeVar('r4', null, { order: 3 }),
      makeVar('r5', 96976, { order: 4 })
    ];
    const picked = pickBestVariationForAuction(vars);
    expect(picked?.rowTag).toBe('r2');
    expect(picked?.minPrice).toBe(96976);
  });

  it('returns null when no valid variation exists', () => {
    expect(
      pickBestVariationForAuction([
        makeVar('r1', null, { order: 0 }),
        makeVar('r2', 50000, { order: 1, disabled: true })
      ])
    ).toBeNull();
  });
});

describe('executePriceAuctionMultiShop', () => {
  const fastTimings = {
    homeWaitMs: 200,
    homeGraceAfterReadyMs: 0,
    auctionPageWaitMs: 200,
    expandWaitMs: 200,
    confirmModalWaitMs: 50,
    reloadWaitMs: 200,
    nextPageWaitMs: 200,
    pollMs: 1,
    afterActionMs: 0
  };

  it('skips shops with missing counter or count = 0 and proceeds to next shop', async () => {
    const closedTabs: string[] = [];
    const ioByTab: Record<string, PriceAuctionPageIo> = {
      'tab-missing': {
        getUrl: () => 'https://banhang.shopee.vn/',
        isDestroyed: () => false,
        navigateHome: async () => ({ ok: true }),
        inspectHomeAuction: async () => ({
          homeReady: true,
          found: false,
          count: 0,
          rawText: '',
          clickRect: null
        }),
        clickHomeAuctionCard: vi.fn(async () => ({ ok: true })),
        inspectAuctionPage: vi.fn(async () => ({
          ready: true,
          loading: false,
          isEmpty: true,
          rowCount: 0,
          signature: '',
          url: ''
        })),
        scanAuctionProducts: vi.fn(async () => ({
          loading: false,
          isEmpty: true,
          signature: '',
          hasNextPage: false,
          nextPageDisabled: true,
          products: []
        })),
        clickExpandProduct: vi.fn(async () => ({ ok: true })),
        clickNominateVariation: vi.fn(async () => ({ ok: true })),
        clickNextPage: vi.fn(async () => ({ ok: false })),
        waitMs: async () => undefined
      },
      'tab-zero': {
        getUrl: () => 'https://banhang.shopee.vn/',
        isDestroyed: () => false,
        navigateHome: async () => ({ ok: true }),
        inspectHomeAuction: async () => ({
          homeReady: true,
          found: true,
          count: 0,
          rawText: '0 Tham gia Đấu Giá Rẻ Vô Địch',
          clickRect: { left: 0, top: 0, width: 100, height: 60 }
        }),
        clickHomeAuctionCard: vi.fn(async () => ({ ok: true })),
        inspectAuctionPage: vi.fn(async () => ({
          ready: true,
          loading: false,
          isEmpty: true,
          rowCount: 0,
          signature: '',
          url: ''
        })),
        scanAuctionProducts: vi.fn(async () => ({
          loading: false,
          isEmpty: true,
          signature: '',
          hasNextPage: false,
          nextPageDisabled: true,
          products: []
        })),
        clickExpandProduct: vi.fn(async () => ({ ok: true })),
        clickNominateVariation: vi.fn(async () => ({ ok: true })),
        clickNextPage: vi.fn(async () => ({ ok: false })),
        waitMs: async () => undefined
      }
    };

    const res = await executePriceAuctionMultiShop({
      input: {
        profileId: 1,
        delayAfterNominateMs: 0,
        targets: [
          { discoveredShopId: 10, rowKey: '100', shopId: 100, label: 'Shop A' },
          { discoveredShopId: 11, rowKey: '101', shopId: 101, label: 'Shop B' }
        ]
      },
      timings: fastTimings,
      signal: new AbortController().signal,
      openShop: async (t) => ({
        ok: true,
        message: 'ok',
        tabId: t.rowKey === '100' ? 'tab-missing' : 'tab-zero',
        sameTab: false
      }),
      verifyShopId: async (_tabId, expected) => ({ ok: true, shopId: expected ?? null }),
      createPageIo: async (tabId) => ({ io: ioByTab[tabId], dispose: () => undefined }),
      closeOrReturnShop: async ({ tabId }) => {
        closedTabs.push(tabId);
      },
      onStatusChange: () => undefined,
      onLog: () => undefined
    });

    expect(res.ok).toBe(true);
    expect(res.skippedShops).toBe(2);
    expect(res.completedShops).toBe(0);
    expect(res.failedShops).toBe(0);
    expect(closedTabs).toEqual(['tab-missing', 'tab-zero']);
    expect(ioByTab['tab-missing'].clickHomeAuctionCard).not.toHaveBeenCalled();
    expect(ioByTab['tab-zero'].clickHomeAuctionCard).not.toHaveBeenCalled();
  });

  it('expands product, nominates highest minPrice variation once per product across reload, and paginates', async () => {
    let page = 1;
    let p1Expanded = false;
    let p1Nominated = false;
    let p2Nominated = false;
    let p3Nominated = false;
    const actions: string[] = [];

    const buildScan = (): AuctionScanResult => {
      if (page === 1) {
        const products: ScannedAuctionProduct[] = [
          {
            productKey: 'item:54071065828',
            parentItemId: '54071065828',
            title: 'Giày Bệt Nữ',
            groupIndex: 0,
            canExpand: !p1Expanded,
            expandLabel: 'Xem tất cả (3)',
            isExpanded: p1Expanded,
            variations: p1Expanded
              ? [
                  makeVar('p1-v1', 87215, { modelId: '376691656841', label: 'Đen,37', order: 0 }),
                  makeVar('p1-v2', 96976, { modelId: '376691656840', label: 'Đen,36', order: 1 }),
                  makeVar('p1-v3', 105000, { modelId: '376691656842', label: 'Đen,38', order: 2 })
                ]
              : [
                  makeVar('p1-v1', 87215, { modelId: '376691656841', label: 'Đen,37', order: 0 }),
                  makeVar('p1-v2', 96976, { modelId: '376691656840', label: 'Đen,36', order: 1 })
                ]
          },
          {
            productKey: 'item:48721059742',
            parentItemId: '48721059742',
            title: 'Giày Búp Bê Kim Sa',
            groupIndex: 1,
            canExpand: false,
            expandLabel: '',
            isExpanded: false,
            variations: [
              makeVar('p2-v1', 88885, { modelId: '293065587838', order: 0 }),
              makeVar('p2-v2', 97720, { modelId: '293065587839', order: 1 })
            ]
          }
        ];
        // Giả lập sau reload, SP1 vẫn còn các phân loại khác trên trang
        return {
          loading: false,
          isEmpty: false,
          signature: `p1-${p1Expanded}-${p1Nominated}-${p2Nominated}`,
          hasNextPage: true,
          nextPageDisabled: false,
          products
        };
      }
      return {
        loading: false,
        isEmpty: p3Nominated,
        signature: `p2-${p3Nominated}`,
        hasNextPage: true,
        nextPageDisabled: true,
        products: p3Nominated
          ? []
          : [
              {
                productKey: 'item:999',
                parentItemId: '999',
                title: 'SP Trang 2',
                groupIndex: 0,
                canExpand: false,
                expandLabel: '',
                isExpanded: false,
                variations: [makeVar('p3-v1', 55000, { modelId: '99901', order: 0 })]
              }
            ]
      };
    };

    const io: PriceAuctionPageIo = {
      getUrl: () => 'https://banhang.shopee.vn/portal/marketing/auction',
      isDestroyed: () => false,
      navigateHome: async () => ({ ok: true }),
      inspectHomeAuction: async () => ({
        homeReady: true,
        found: true,
        count: 1361,
        rawText: '1361 Tham gia Đấu Giá Rẻ Vô Địch',
        clickRect: { left: 10, top: 10, width: 120, height: 80 }
      }),
      clickHomeAuctionCard: async () => ({ ok: true, openedTabId: null }),
      inspectAuctionPage: async () => ({
        ready: true,
        loading: false,
        isEmpty: false,
        rowCount: 2,
        signature: 'init',
        url: 'https://banhang.shopee.vn/portal/marketing/auction'
      }),
      scanAuctionProducts: async () => buildScan(),
      clickExpandProduct: async (groupIndex) => {
        actions.push(`expand:${groupIndex}`);
        p1Expanded = true;
        return { ok: true };
      },
      clickNominateVariation: async (rowTag) => {
        actions.push(`nominate:${rowTag}`);
        if (rowTag.startsWith('p1-')) p1Nominated = true;
        if (rowTag.startsWith('p2-')) p2Nominated = true;
        if (rowTag.startsWith('p3-')) p3Nominated = true;
        return { ok: true, reloaded: true, sawConfirmModal: rowTag === 'p2-v2' };
      },
      clickNextPage: async () => {
        actions.push('next-page');
        page = 2;
        return { ok: true };
      },
      waitMs: async () => undefined
    };

    const res = await executePriceAuctionMultiShop({
      input: {
        profileId: 1,
        delayAfterNominateMs: 0,
        targets: [{ discoveredShopId: 1, rowKey: '100', shopId: 100, label: 'Veigar Sneaker' }]
      },
      timings: fastTimings,
      signal: new AbortController().signal,
      openShop: async () => ({ ok: true, message: 'ok', tabId: 'tab-1', sameTab: false }),
      verifyShopId: async () => ({ ok: true, shopId: 100 }),
      createPageIo: async () => ({ io, dispose: () => undefined }),
      closeOrReturnShop: async () => undefined,
      onStatusChange: () => undefined,
      onLog: () => undefined
    });

    expect(res.ok).toBe(true);
    expect(res.completedShops).toBe(1);
    expect(res.totalNominated).toBe(3);
    expect(res.shops[0].homeAuctionCount).toBe(1361);
    expect(res.shops[0].pagesVisited).toBe(2);
    // Đúng thứ tự: expand SP1 -> nominate p1-v3 (105000, KHÔNG chọn p1-v2 96976 chưa expand) -> nominate p2-v2 (97720) -> next-page -> nominate p3-v1
    expect(actions).toEqual([
      'expand:0',
      'nominate:p1-v3',
      'nominate:p2-v2',
      'next-page',
      'nominate:p3-v1'
    ]);
  });

  it('respects maxProductsPerShop limit and switches to opened popup tab when present', async () => {
    const closeExtraTab = vi.fn();
    const nominated: string[] = [];

    const homeIo: PriceAuctionPageIo = {
      getUrl: () => 'https://banhang.shopee.vn/',
      isDestroyed: () => false,
      navigateHome: async () => ({ ok: true }),
      inspectHomeAuction: async () => ({
        homeReady: true,
        found: true,
        count: 50,
        rawText: '50',
        clickRect: { left: 1, top: 1, width: 10, height: 10 }
      }),
      clickHomeAuctionCard: async () => ({ ok: true, openedTabId: 'popup-tab' }),
      inspectAuctionPage: vi.fn(async () => ({
        ready: false,
        loading: false,
        isEmpty: false,
        rowCount: 0,
        signature: '',
        url: ''
      })),
      scanAuctionProducts: vi.fn(async () => ({
        loading: false,
        isEmpty: true,
        signature: '',
        hasNextPage: false,
        nextPageDisabled: true,
        products: []
      })),
      clickExpandProduct: vi.fn(async () => ({ ok: true })),
      clickNominateVariation: vi.fn(async () => ({ ok: true })),
      clickNextPage: vi.fn(async () => ({ ok: false })),
      waitMs: async () => undefined
    };

    const popupIo: PriceAuctionPageIo = {
      ...homeIo,
      inspectAuctionPage: async () => ({
        ready: true,
        loading: false,
        isEmpty: false,
        rowCount: 2,
        signature: 'popup',
        url: 'https://banhang.shopee.vn/portal/marketing/auction'
      }),
      scanAuctionProducts: async () => ({
        loading: false,
        isEmpty: false,
        signature: `popup-${nominated.length}`,
        hasNextPage: false,
        nextPageDisabled: true,
        products: [
          {
            productKey: 'item:1',
            parentItemId: '1',
            title: 'SP 1',
            groupIndex: 0,
            canExpand: false,
            expandLabel: '',
            isExpanded: false,
            variations: [makeVar('v1', 10000, { order: 0 })]
          },
          {
            productKey: 'item:2',
            parentItemId: '2',
            title: 'SP 2',
            groupIndex: 1,
            canExpand: false,
            expandLabel: '',
            isExpanded: false,
            variations: [makeVar('v2', 20000, { order: 0 })]
          }
        ]
      }),
      clickNominateVariation: async (rowTag) => {
        nominated.push(rowTag);
        return { ok: true };
      }
    };

    const res = await executePriceAuctionMultiShop({
      input: {
        profileId: 1,
        maxProductsPerShop: 1,
        delayAfterNominateMs: 0,
        targets: [{ discoveredShopId: 1, rowKey: '100', shopId: 100, label: 'Shop Popup' }]
      },
      timings: fastTimings,
      signal: new AbortController().signal,
      openShop: async () => ({ ok: true, message: 'ok', tabId: 'home-tab', sameTab: false }),
      verifyShopId: async () => ({ ok: true, shopId: 100 }),
      createPageIo: async (tabId) => ({
        io: tabId === 'popup-tab' ? popupIo : homeIo,
        dispose: () => undefined
      }),
      closeExtraTab,
      closeOrReturnShop: async () => undefined,
      onStatusChange: () => undefined,
      onLog: () => undefined
    });

    expect(res.ok).toBe(true);
    expect(nominated).toEqual(['v1']);
    expect(closeExtraTab).toHaveBeenCalledWith('popup-tab');
  });

  it('stops cleanly when needsHuman is reported', async () => {
    const res = await executePriceAuctionMultiShop({
      input: {
        profileId: 1,
        delayAfterNominateMs: 0,
        targets: [
          { discoveredShopId: 1, rowKey: '100', shopId: 100, label: 'Shop 1' },
          { discoveredShopId: 2, rowKey: '101', shopId: 101, label: 'Shop 2' }
        ]
      },
      timings: fastTimings,
      signal: new AbortController().signal,
      openShop: async () => ({
        ok: false,
        needsHuman: true,
        tabId: 'tab-verify',
        message: 'Cần xác minh Captcha'
      }),
      verifyShopId: async () => ({ ok: true }),
      createPageIo: async () => null,
      closeOrReturnShop: async () => undefined,
      onStatusChange: () => undefined,
      onLog: () => undefined
    });

    expect(res.ok).toBe(false);
    expect(res.needsHuman).toBe(true);
    expect(res.failedShops).toBe(1);
    expect(res.skippedShops).toBe(1);
  });
});

describe('runSequentialPriceAuctionProfiles', () => {
  it('normalizes parallel count and jobs', () => {
    expect(normalizePriceAuctionParallelCount(0)).toBe(1);
    expect(normalizePriceAuctionParallelCount(10)).toBe(10);
    expect(normalizePriceAuctionParallelCount(20)).toBe(10);
    expect(normalizePriceAuctionParallelCount(2.8)).toBe(2);
    const jobs = normalizePriceAuctionJobs({
      profileId: 1,
      targets: [],
      profileJobs: [
        { profileId: 1, targets: [{ discoveredShopId: 1, rowKey: 'a', label: 'A' }] },
        { profileId: 1, targets: [{ discoveredShopId: 2, rowKey: 'b', label: 'B' }] },
        { profileId: 2, targets: [] },
        { profileId: 3, targets: [{ discoveredShopId: 3, rowKey: 'c', label: 'C' }] }
      ]
    });
    expect(jobs.map((j) => j.profileId)).toEqual([1, 3]);
  });

  it('runs 10 accounts with parallelCount=3 worker pool until all 10 finish', async () => {
    let activeNow = 0;
    let peakActive = 0;
    const finishedOrder: number[] = [];

    const profiles = new Map<number, BrowserProfileDto>();
    const profileJobs: PmPriceAuctionRunInput['profileJobs'] = [];
    for (let id = 1; id <= 10; id++) {
      profiles.set(id, makeProfile(id, { subaccountUser: `sub${id}@shop.vn` }));
      profileJobs.push({
        profileId: id,
        profileName: `Acc ${id}`,
        targets: [{ discoveredShopId: id * 10, rowKey: `s${id}`, label: `Shop ${id}` }]
      });
    }

    const res = await runSequentialPriceAuctionProfiles({
      input: {
        profileId: 1,
        targets: [],
        parallelCount: 3,
        profileJobs
      },
      getProfile: async (pid) => profiles.get(pid)!,
      ensurePicker: async () => ({ ok: true, tabId: 'picker' }),
      getProfileSignal: () => new AbortController().signal,
      getProfileAbortReason: () => null,
      signal: new AbortController().signal,
      onLog: () => undefined,
      onStatusChange: () => undefined,
      createIdleStatus: createIdlePriceAuctionStatus,
      runSingleProfile: async ({ profile, input: singleInput, onStatusChange }) => {
        activeNow += 1;
        peakActive = Math.max(peakActive, activeNow);
        await new Promise((r) => setTimeout(r, 15 + (profile.id % 3) * 10));
        activeNow -= 1;
        finishedOrder.push(profile.id);

        const done: PmPriceAuctionRunStatusDto = {
          ...createIdlePriceAuctionStatus(),
          ok: true,
          running: false,
          profileId: profile.id,
          currentShopIndex: 1,
          totalShops: singleInput.targets.length,
          completedShops: 1,
          totalNominated: profile.id,
          phaseText: 'Xong',
          message: 'Xong',
          shops: singleInput.targets.map((t) => ({
            discoveredShopId: t.discoveredShopId,
            rowKey: t.rowKey,
            shopId: t.shopId ?? null,
            label: t.label,
            status: 'done',
            stepLabel: 'Xong',
            homeAuctionCount: profile.id,
            nominatedProducts: profile.id,
            failedProducts: 0,
            skippedProducts: 0,
            pagesVisited: 1,
            summary: 'OK',
            errorLines: []
          }))
        };
        onStatusChange(done);
        return done;
      }
    });

    expect(peakActive).toBe(3);
    expect(finishedOrder).toHaveLength(10);
    expect(res.ok).toBe(true);
    expect(res.completedAccounts).toBe(10);
    expect(res.completedShops).toBe(10);
    expect(res.totalNominated).toBe(55);
    expect(res.parallelCount).toBe(3);
  });

  it('clickHomeAuctionCard ignores popup tabs opened by other profiles running in parallel', async () => {
    const profile1Tabs = new Set<string>(['p1-home']);
    const otherProfileTabs = new Set<string>(['p2-home']);
    let clickIssued = false;

    const fakeWc = {
      isDestroyed: () => false,
      getURL: () => 'https://banhang.shopee.vn/',
      debugger: {
        isAttached: () => true,
        attach: () => undefined,
        on: () => undefined,
        sendCommand: async () => {
          clickIssued = true;
          // Another profile opens a tab first, then our profile opens its own popup tab
          otherProfileTabs.add('p2-popup');
          setTimeout(() => {
            profile1Tabs.add('p1-popup');
          }, 15);
        }
      },
      once: () => undefined,
      executeJavaScript: async () => ({
        homeReady: true,
        found: true,
        count: 10,
        rawText: '10',
        clickRect: { left: 10, top: 10, width: 100, height: 60 }
      })
    };

    const fakeTabManager = {
      getTabIdsForProfile: (pid: number) => {
        if (pid === 1) return new Set(profile1Tabs);
        return new Set(otherProfileTabs);
      },
      getTab: (tid: string) => ({
        profile: { id: tid.startsWith('p1') ? 1 : 2, lane: 'xem' as const },
        openerTabId: tid === 'p1-popup' ? 'p1-home' : null
      }),
      getWebContents: () => ({
        isDestroyed: () => false,
        getURL: () => 'https://banhang.shopee.vn/portal/marketing/auction'
      }),
      activateTab: () => undefined,
      waitForTabFinishLoad: async () => undefined,
      listTabs: () => ({
        tabs: [...profile1Tabs, ...otherProfileTabs].map((id) => ({ id })),
        activeTabId: 'p1-home'
      })
    };

    const io = createWebContentsPriceAuctionPageIo(
      fakeWc as never,
      fakeTabManager as never,
      'p1-home',
      { id: 1, lane: 'xem' }
    );

    const res = await io.clickHomeAuctionCard(new AbortController().signal);
    expect(clickIssued).toBe(true);
    expect(res.ok).toBe(true);
    expect(res.openedTabId).toBe('p1-popup');
  });

  it('prevents concurrent execution of two profiles sharing the same subaccountUser', async () => {
    const activeBySub = new Map<string, number>();
    let maxOverlapShared = 0;

    const profiles = new Map<number, BrowserProfileDto>([
      [1, makeProfile(1, { subaccountUser: 'shared@shop.vn' })],
      [2, makeProfile(2, { subaccountUser: 'SHARED@shop.vn' })],
      [3, makeProfile(3, { subaccountUser: 'other@shop.vn' })]
    ]);

    const input: PmPriceAuctionRunInput = {
      profileId: 1,
      targets: [],
      parallelCount: 3,
      profileJobs: [
        { profileId: 1, profileName: 'Acc 1', targets: [{ discoveredShopId: 1, rowKey: 's1', label: 'S1' }] },
        { profileId: 2, profileName: 'Acc 2', targets: [{ discoveredShopId: 2, rowKey: 's2', label: 'S2' }] },
        { profileId: 3, profileName: 'Acc 3', targets: [{ discoveredShopId: 3, rowKey: 's3', label: 'S3' }] }
      ]
    };

    const res = await runSequentialPriceAuctionProfiles({
      input,
      getProfile: async (pid) => profiles.get(pid)!,
      ensurePicker: async () => ({ ok: true, tabId: 'picker' }),
      getProfileSignal: () => new AbortController().signal,
      getProfileAbortReason: () => null,
      signal: new AbortController().signal,
      onLog: () => undefined,
      onStatusChange: () => undefined,
      createIdleStatus: createIdlePriceAuctionStatus,
      runSingleProfile: async ({ profile, input: singleInput, onStatusChange }) => {
        const key = (profile.subaccountUser || '').toLowerCase();
        const cur = (activeBySub.get(key) ?? 0) + 1;
        activeBySub.set(key, cur);
        if (key === 'shared@shop.vn') {
          maxOverlapShared = Math.max(maxOverlapShared, cur);
        }
        await new Promise((r) => setTimeout(r, 25));
        activeBySub.set(key, Math.max(0, (activeBySub.get(key) ?? 1) - 1));

        const done: PmPriceAuctionRunStatusDto = {
          ...createIdlePriceAuctionStatus(),
          ok: true,
          running: false,
          profileId: profile.id,
          currentShopIndex: 1,
          totalShops: singleInput.targets.length,
          completedShops: 1,
          totalNominated: 2,
          phaseText: 'Xong',
          message: 'Xong',
          shops: singleInput.targets.map((t) => ({
            discoveredShopId: t.discoveredShopId,
            rowKey: t.rowKey,
            shopId: t.shopId ?? null,
            label: t.label,
            status: 'done',
            stepLabel: 'Xong',
            homeAuctionCount: 2,
            nominatedProducts: 2,
            failedProducts: 0,
            skippedProducts: 0,
            pagesVisited: 1,
            summary: 'OK',
            errorLines: []
          }))
        };
        onStatusChange(done);
        return done;
      }
    });

    expect(maxOverlapShared).toBe(1);
    expect(res.ok).toBe(true);
    expect(res.completedShops).toBe(3);
    expect(res.totalNominated).toBe(6);
  });
});
