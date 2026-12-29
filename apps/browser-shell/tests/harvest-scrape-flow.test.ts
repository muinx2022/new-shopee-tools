import { describe, expect, it, vi } from 'vitest';
import type {
  HarvestBuyerAccountDto,
  HarvestPlanRunResultDto,
  HarvestResolveAccountProxyResultDto,
  HarvestSaveItemInput,
  HarvestSaveItemResultDto,
  HarvestSettingsDto,
  HarvestTodoRowDto
} from '@new-shopee-tools/shared-contracts';
import {
  bytesToBase64,
  CDN_BASE,
  checkPdpBody,
  classifyCdn,
  detectImageType,
  extractProductIds,
  isShopeeLoginUrl,
  isShopeeProductUrl,
  isValidImageId,
  isVerifyOrTrafficUrl,
  redactPrivate
} from '../src/main/flows/harvest-pdp-core';
import {
  attachCdpPdpCapture,
  createIdleHarvestRunStatus,
  runHarvestScrapeFlow,
  type CdpPdpCaptureEvent,
  type CdpPdpCaptureHandle,
  type HarvestScrapeFlowDeps,
  type HarvestSidecarApi,
  type HarvestTabImageFetchResult
} from '../src/main/flows/harvest-scrape-flow';
import type { WebContents } from 'electron';

function makeBuyerAccount(
  overrides: Partial<HarvestBuyerAccountDto> & { id: number }
): HarvestBuyerAccountDto {
  return {
    label: `Buyer #${overrides.id}`,
    shopeeAccountLogin: `buyer${overrides.id}|secret|.shopee.vn=SPC_F=spcf-${overrides.id}`,
    username: `buyer${overrides.id}`,
    displayName: `Buyer #${overrides.id}`,
    hasPassword: true,
    hasSpcF: true,
    openWithShopeeAccount: false,
    kiotProxyKey: '',
    region: 'random',
    proxyType: 'http',
    manualProxy: '',
    requireProxy: false,
    ownProxySummary: 'IP trực tiếp',
    effectiveProxySummary: 'IP trực tiếp',
    disabled: false,
    lastError: null,
    captchaUrl: null,
    lastUsedTick: 0,
    partitionKey: `persist:harvest-buyer-${overrides.id}`,
    createdAt: '2026-12-24T00:00:00Z',
    updatedAt: '2026-12-24T00:00:00Z',
    ...overrides
  };
}

function makeSettings(overrides: Partial<HarvestSettingsDto> = {}): HarvestSettingsDto {
  return {
    workbookPath: 'C:\\data\\products.xlsx',
    maxAgeDays: 7,
    rowsPerAccount: 2,
    restMinSeconds: 0,
    restMaxSeconds: 0,
    uncheckedSheetKeys: [],
    sheetRanges: {},
    autoSaveMedia: true,
    pushSourceImagesToHub: false,
    localImagesDir: 'C:\\data\\images',
    localVideosDir: 'C:\\data\\videos',
    ...overrides
  };
}

function makeTodoRow(
  itemId: number,
  rowNumber: number,
  shopId = 1001,
  sheet = 'Sheet1'
): HarvestTodoRowDto {
  return {
    sheetKey: sheet,
    sheet,
    rowNumber,
    excelRowNumber: rowNumber + 1,
    link: `https://shopee.vn/san-pham-test-i.${shopId}.${itemId}`,
    itemKey: `${shopId}_${itemId}`,
    expectedItemId: itemId,
    expectedShopId: shopId
  };
}

function makePdpJson(itemId: number, shopId = 1001, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    error: 0,
    data: {
      item: {
        item_id: itemId,
        shop_id: shopId,
        title: `Product ${itemId}`
      },
      account: {
        username: 'secret_buyer',
        phone: '0900123456'
      },
      product_shipping: {
        delivery_address: {
          address: '123 Le Loi',
          lat: 10.77,
          lng: 106.7
        }
      },
      ...extra
    }
  });
}

function makePlan(todoRows: HarvestTodoRowDto[]): HarvestPlanRunResultDto {
  return {
    runId: 'run-test-1',
    workbookPath: 'C:\\data\\products.xlsx',
    maxAgeDays: 7,
    hubWarning: null,
    totalTodo: todoRows.length,
    todoRows,
    sheets: [
      {
        sheetKey: 'Sheet1',
        sheet: 'Sheet1',
        fromRow: 1,
        toRow: Math.max(1, todoRows.length),
        totalDataRows: todoRows.length,
        doneRows: 0,
        todoRows: todoRows.length,
        skippedRows: 0,
        linkColumnName: 'Link',
        warning: null,
        checked: true
      }
    ]
  };
}

interface HarnessOptions {
  accounts?: HarvestBuyerAccountDto[];
  settings?: HarvestSettingsDto;
  plan?: HarvestPlanRunResultDto;
  onNavigate?: (
    tabId: string,
    url: string,
    captureEvents: CdpPdpCaptureEvent[],
    navCount: number
  ) => void;
  onReload?: (tabId: string, captureEvents: CdpPdpCaptureEvent[]) => void;
  getTabUrl?: (tabId: string, currentUrl: string) => string;
  fetchImage?: (tabId: string, url: string) => Promise<HarvestTabImageFetchResult>;
  saveItem?: (input: HarvestSaveItemInput) => Promise<HarvestSaveItemResultDto>;
  resolveProxy?: (accountId: number) => Promise<HarvestResolveAccountProxyResultDto>;
  pdpWaitMs?: number;
  pdpPollMs?: number;
  errorRecheckMs?: number;
  signal?: AbortSignal;
}

function createHarness(opts: HarnessOptions) {
  let tabSeq = 0;
  let clock = 1_000_000;
  let navCount = 0;
  const tabUrl = new Map<string, string>();
  const tabCaptures = new Map<string, CdpPdpCaptureEvent[]>();
  const attentionCalls: Array<{ tabId: string; attention: 'login' | 'verify' }> = [];
  const reloadCalls: string[] = [];
  const disposedTabs: string[] = [];
  const closedTabs: string[] = [];
  const sleepCalls: number[] = [];
  const savedItems: HarvestSaveItemInput[] = [];
  const failureCalls: Array<{
    link?: string | null;
    reason?: string | null;
    runId?: string | null;
    itemId?: number | null;
    shopId?: number | null;
  }> = [];
  const savedMedia: unknown[] = [];
  const openedTabs: Array<{ profileId: number; partitionKey: string; tabId: string }> = [];

  const accounts = opts.accounts ?? [makeBuyerAccount({ id: 1 })];
  const sidecar: HarvestSidecarApi = {
    harvestGetSettings: vi.fn(async () => opts.settings ?? makeSettings()),
    harvestPlanRun: vi.fn(async () => opts.plan ?? makePlan([])),
    harvestSaveItem: vi.fn(async (input) => {
      savedItems.push(input);
      if (opts.saveItem) return opts.saveItem(input);
      return {
        ok: true,
        rejected: false,
        reason: null,
        itemId: 123,
        shopId: 1001,
        name: 'Test Item',
        mediaTasks: [],
        queuedOutbox: false
      };
    }),
    harvestRecordFailure: vi.fn(async (input) => {
      failureCalls.push(input);
      return { recorded: true, keys: [input.link ?? ''] };
    }),
    harvestSaveFetchedMedia: vi.fn(async (input) => {
      savedMedia.push(input);
      return {
        ok: true,
        savedLocal: true,
        skippedLocal: false,
        localPath: 'C:\\data\\images\\abc.jpg',
        uploadedHub: false,
        hubExisted: false,
        error: null
      };
    }),
    harvestDownloadVideo: vi.fn(async () => ({
      ok: true,
      savedLocal: true,
      skippedLocal: false,
      localPath: 'C:\\data\\videos\\123.mp4',
      bytes: 1024,
      error: null
    })),
    harvestFlushOutbox: vi.fn(async () => ({
      drained: true,
      pending: 0,
      failed: 0,
      lastError: null
    })),
    harvestGetAccountsBundle: vi.fn(async () => ({
      accounts,
      proxyPool: {
        entries: [],
        rawText: '',
        region: 'random' as const,
        proxyType: 'http' as const,
        overrideAccountProxy: true,
        kiotCount: 0,
        staticCount: 0,
        warnings: []
      },
      legacyAvailable: false,
      legacySourceSummary: null
    })),
    harvestMarkAccountState: vi.fn(async (input) => {
      const found = accounts.find((a) => a.id === input.accountId) ?? accounts[0];
      return found;
    }),
    harvestResolveAccountProxy: vi.fn(async (input) => {
      if (opts.resolveProxy) return opts.resolveProxy(input.accountId);
      return {
        ok: true,
        source: 'direct' as const,
        proxyUrl: null,
        maskedProxy: 'IP trực tiếp',
        realIp: null,
        ttlSeconds: null,
        isKeyFatal: false,
        error: null
      };
    })
  };

  const deps: HarvestScrapeFlowDeps = {
    sidecar,
    openTabForProfile: vi.fn(async (profile, initialUrl) => {
      const tabId = `tab-${++tabSeq}`;
      tabUrl.set(tabId, initialUrl);
      tabCaptures.set(tabId, []);
      openedTabs.push({ profileId: profile.id, partitionKey: profile.partitionKey, tabId });
      return { tabId };
    }),
    closeTab: vi.fn((tabId) => {
      closedTabs.push(tabId);
    }),
    navigateTab: vi.fn(async (tabId, url) => {
      navCount++;
      tabUrl.set(tabId, url);
      const buf = tabCaptures.get(tabId)!;
      opts.onNavigate?.(tabId, url, buf, navCount);
    }),
    reloadTab: vi.fn(async (tabId) => {
      reloadCalls.push(tabId);
      const buf = tabCaptures.get(tabId)!;
      opts.onReload?.(tabId, buf);
    }),
    getTabUrl: vi.fn(async (tabId) => {
      const cur = tabUrl.get(tabId) ?? '';
      return opts.getTabUrl ? opts.getTabUrl(tabId, cur) : cur;
    }),
    attachCapture: vi.fn(async (tabId): Promise<CdpPdpCaptureHandle> => ({
      getCaptures: () => [...(tabCaptures.get(tabId) ?? [])],
      clear: () => {
        tabCaptures.set(tabId, []);
      },
      dispose: () => {
        disposedTabs.push(tabId);
      }
    })),
    fetchImageInTab: vi.fn(
      async (tabId: string, url: string): Promise<HarvestTabImageFetchResult> => {
        if (opts.fetchImage) return opts.fetchImage(tabId, url);
        return { ok: true, base64: 'AA==', contentType: 'image/jpeg', size: 1 };
      }
    ),
    markTabAttention: vi.fn((tabId, attention) => {
      attentionCalls.push({ tabId, attention });
    }),
    ensureBuyerLoggedIn: vi.fn(async () => ({
      outcome: 'logged_in' as const,
      alreadyLoggedIn: true
    })),
    sleep: async (ms) => {
      sleepCalls.push(ms);
      clock += ms;
    },
    random: () => 0.5,
    now: () => clock,
    pdpWaitMs: opts.pdpWaitMs ?? 1000,
    pdpPollMs: opts.pdpPollMs ?? 250,
    errorRecheckMs: opts.errorRecheckMs ?? 250,
    signal: opts.signal
  };

  return {
    deps,
    sidecar,
    attentionCalls,
    reloadCalls,
    disposedTabs,
    closedTabs,
    sleepCalls,
    savedItems,
    failureCalls,
    savedMedia,
    openedTabs
  };
}

describe('harvest-pdp-core', () => {
  it('extractProductIds parses all supported Shopee URL formats and ignores wifi i.2.4G', () => {
    expect(
      extractProductIds('https://shopee.vn/Wifi-i.2.4G-Router-i.12345.67890?sp_atk=abc')
    ).toEqual({
      shopId: '12345',
      itemId: '67890'
    });
    expect(extractProductIds('https://shopee.vn/product/111/222')).toEqual({
      shopId: '111',
      itemId: '222'
    });
    expect(extractProductIds('https://shopee.vn/item?shopid=333&itemid=444')).toEqual({
      shopId: '333',
      itemId: '444'
    });
    expect(extractProductIds('https://shopee.vn/pdp/item/555666777')).toEqual({
      shopId: null,
      itemId: '555666777'
    });
    expect(extractProductIds('https://shopee.vn/foo-123456789012')).toEqual({
      shopId: null,
      itemId: '123456789012'
    });
    expect(extractProductIds('https://shopee.vn/buyer/login')).toBeNull();
  });

  it('checkPdpBody handles error 0/null/undefined, bot block 90309999, and item mismatch', () => {
    expect(
      checkPdpBody(JSON.stringify({ error: 0, data: { item: { item_id: 99, shop_id: 10 } } }), '99')
    ).toEqual({
      ok: true,
      itemId: '99',
      shopId: '10'
    });
    expect(
      checkPdpBody(JSON.stringify({ error: null, data: { item: { item_id: '99' } } }), 99)
    ).toEqual({
      ok: true,
      itemId: '99',
      shopId: null
    });
    expect(
      checkPdpBody(JSON.stringify({ data: { item: { item_id: 99, shop_id: 12 } } }))
    ).toEqual({
      ok: true,
      itemId: '99',
      shopId: '12'
    });
    expect(checkPdpBody(JSON.stringify({ error: 90309999, data: {} }))).toEqual({
      ok: false,
      reason: 'error=90309999',
      isBotBlock: true
    });
    expect(checkPdpBody(JSON.stringify({ error: 2, data: {} }))).toEqual({
      ok: false,
      reason: 'error=2'
    });
    expect(
      checkPdpBody(JSON.stringify({ error: 0, data: { item: { item_id: 88 } } }), 99)
    ).toEqual({
      ok: false,
      reason: 'item-mismatch(88)'
    });
    expect(checkPdpBody('not-json')).toEqual({ ok: false, reason: 'not-json' });
  });

  it('redactPrivate preserves >2^53 integers, redacts duplicate & escaped keys, and fails closed', () => {
    const bigInt = '900719925474099312345';
    const raw =
      `{"error":0,"data":{"\\u0061ccount":{"phone":"111"},"product_shipping":{"delivery_address":{"addr":"secret1"}}},` +
      `"data":{"item":{"item_id":${bigInt},"shop_id":7},"account":{"phone":"222"},"product_shipping":{"delivery_address":{"addr":"secret2"}}}}`;
    const redacted = redactPrivate(raw);

    expect(redacted).toContain(bigInt);
    expect(redacted).not.toContain('111');
    expect(redacted).not.toContain('222');
    expect(redacted).not.toContain('secret1');
    expect(redacted).not.toContain('secret2');
    expect(redacted.match(/"delivery_address":null/g)?.length).toBe(2);

    expect(() => redactPrivate('')).toThrow(/redact-failed/);
    expect(() => redactPrivate('{invalid')).toThrow(/redact-failed/);
    expect(() =>
      redactPrivate('{"a":{"b":1}}', [
        { path: ['a'], value: '{}' },
        { path: ['a', 'b'], value: 'null' }
      ])
    ).toThrow(/redact-failed/);
  });

  it('validates image ids, magic bytes, CDN status, base64, and URL classifiers', () => {
    expect(CDN_BASE).toBe('https://cf.shopee.vn/file/');
    expect(isValidImageId('vn-11134207-7r98o-abc123')).toBe(true);
    expect(isValidImageId('../bad')).toBe(false);
    expect(isValidImageId('short')).toBe(false);

    const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
    const html = new Uint8Array([0x3c, 0x68, 0x74, 0x6d, 0x6c, 0x3e]);
    expect(detectImageType(jpg)).toBe('image/jpeg');
    expect(detectImageType(png)).toBe('image/png');
    expect(detectImageType(webp)).toBe('image/webp');
    expect(detectImageType(html)).toBeNull();
    expect(bytesToBase64(jpg)).toBe(Buffer.from(jpg).toString('base64'));

    expect(classifyCdn(200).kind).toBe('ok');
    expect(classifyCdn(404).kind).toBe('bad');
    expect(classifyCdn(410).kind).toBe('bad');
    expect(classifyCdn(403).kind).toBe('temp');
    expect(classifyCdn(429).kind).toBe('temp');

    expect(isShopeeLoginUrl('https://shopee.vn/buyer/login?next=abc')).toBe(true);
    expect(isShopeeLoginUrl('https://shopee.vn/buyer/signup')).toBe(true);
    expect(isShopeeLoginUrl('https://shopee.vn/user/login')).toBe(true);
    expect(isShopeeLoginUrl('https://accounts.shopee.vn/seller/login')).toBe(true);
    expect(isShopeeLoginUrl('https://shopee.vn/san-pham-i.1.2')).toBe(false);

    expect(isVerifyOrTrafficUrl('https://shopee.vn/verify/captcha')).toBe(true);
    expect(isVerifyOrTrafficUrl('https://shopee.vn/verify/traffic/error')).toBe(true);
    expect(isVerifyOrTrafficUrl('https://shopee.vn/buyer/login?next=%2Fverify%2Fcaptcha')).toBe(
      false
    );
    expect(isShopeeProductUrl('https://shopee.vn/ao-thun-i.100.200')).toBe(true);
    expect(isShopeeProductUrl('https://shopee.vn/verify/captcha')).toBe(false);
  });
});

describe('runHarvestScrapeFlow', () => {
  it('happy path: redacts private fields, saves item, fetches media tasks during rest, and flushes outbox', async () => {
    const row1 = makeTodoRow(10001, 1);
    const imgId = 'vn-11134207-img00001';
    const h = createHarness({
      plan: makePlan([row1]),
      settings: makeSettings({ restMinSeconds: 2, restMaxSeconds: 2 }),
      onNavigate: (_tabId, url, buf) => {
        buf.push({
          url: 'https://shopee.vn/api/v4/pdp/get_pc?item_id=10001',
          status: 200,
          body: makePdpJson(10001),
          receivedAtMs: 1
        });
        expect(url).toBe(row1.link);
      },
      saveItem: async () => ({
        ok: true,
        rejected: false,
        reason: null,
        itemId: 10001,
        shopId: 1001,
        name: 'Product 10001',
        queuedOutbox: true,
        mediaTasks: [
          {
            itemId: 10001,
            imageId: imgId,
            baseName: 'cover',
            kind: 'image',
            url: `${CDN_BASE}${imgId}`,
            needLocalSave: true,
            needHubUpload: true
          }
        ]
      })
    });

    const result = await runHarvestScrapeFlow({ accountIds: [1] }, h.deps);

    expect(result.ok).toBe(true);
    expect(result.saved).toBe(1);
    expect(result.failed).toBe(0);
    expect(result.rejected).toBe(0);
    expect(h.savedItems).toHaveLength(1);
    expect(h.savedItems[0].rawJson).not.toContain('secret_buyer');
    expect(h.savedItems[0].rawJson).not.toContain('123 Le Loi');
    expect(h.savedMedia).toHaveLength(1);
    expect(h.sidecar.harvestFlushOutbox).toHaveBeenCalledTimes(1);
    expect(h.disposedTabs).toHaveLength(1);
    expect(h.closedTabs).toHaveLength(1);
    expect(h.openedTabs[0].profileId).toBe(-1);
    expect(h.openedTabs[0].partitionKey).toBe('persist:harvest-buyer-1');
  });

  it('timeout on first wait reloads tab ONCE and recovers when reload captures get_pc', async () => {
    const row1 = makeTodoRow(20001, 1);
    const h = createHarness({
      plan: makePlan([row1]),
      onReload: (_tabId, buf) => {
        buf.push({
          url: 'https://shopee.vn/api/v4/pdp/get_pc?item_id=20001',
          status: 200,
          body: makePdpJson(20001),
          receivedAtMs: 2
        });
      }
    });

    const result = await runHarvestScrapeFlow({ accountIds: [1] }, h.deps);

    expect(result.ok).toBe(true);
    expect(result.saved).toBe(1);
    expect(h.reloadCalls).toHaveLength(1);
    expect(h.savedItems[0].source).toBe('cdp-reload');
    expect(h.failureCalls).toHaveLength(0);
  });

  it('/buyer/login marks account loginRequired/quarantined, rotates to healthy buyer account, and NEVER calls recordFailure', async () => {
    const row1 = makeTodoRow(30001, 1);
    let firstTabId: string | null = null;
    const h = createHarness({
      accounts: [makeBuyerAccount({ id: 1 }), makeBuyerAccount({ id: 2 })],
      plan: makePlan([row1]),
      onNavigate: (tabId, _url, buf) => {
        if (!firstTabId) {
          firstTabId = tabId;
          return;
        }
        buf.push({
          url: 'https://shopee.vn/api/v4/pdp/get_pc?item_id=30001',
          status: 200,
          body: makePdpJson(30001),
          receivedAtMs: 3
        });
      },
      getTabUrl: (tabId, cur) =>
        tabId === firstTabId ? 'https://shopee.vn/buyer/login?next=product' : cur
    });

    const result = await runHarvestScrapeFlow({ accountIds: [1, 2] }, h.deps);

    expect(result.ok).toBe(true);
    expect(result.saved).toBe(1);
    expect(result.failed).toBe(0);
    expect(result.loginRequiredProfileIds).toEqual([1]);
    expect(result.quarantinedAccountIds).toEqual([1]);
    expect(h.attentionCalls).toEqual([{ tabId: 'tab-1', attention: 'login' }]);
    expect(h.failureCalls).toHaveLength(0);
    expect(h.savedItems[0].accountId).toBe('2');
    expect(h.closedTabs).not.toContain('tab-1');
  });

  it('stops cleanly on /verify URL or error=90309999 on last remaining account without calling recordFailure', async () => {
    const row1 = makeTodoRow(40001, 1);
    const hVerify = createHarness({
      plan: makePlan([row1]),
      getTabUrl: () => 'https://shopee.vn/verify/captcha'
    });
    const resVerify = await runHarvestScrapeFlow({ accountIds: [1] }, hVerify.deps);
    expect(resVerify.ok).toBe(false);
    expect(resVerify.blockedByVerify).toBe(true);
    expect(hVerify.attentionCalls).toEqual([{ tabId: 'tab-1', attention: 'verify' }]);
    expect(hVerify.failureCalls).toHaveLength(0);

    const hBot = createHarness({
      plan: makePlan([row1]),
      onNavigate: (_tabId, _url, buf) => {
        buf.push({
          url: 'https://shopee.vn/api/v4/pdp/get_pc?item_id=40001',
          status: 200,
          body: JSON.stringify({ error: 90309999 }),
          receivedAtMs: 4
        });
      }
    });
    const resBot = await runHarvestScrapeFlow({ accountIds: [1] }, hBot.deps);
    expect(resBot.ok).toBe(false);
    expect(resBot.blockedByVerify).toBe(true);
    expect(hBot.attentionCalls).toEqual([{ tabId: 'tab-1', attention: 'verify' }]);
    expect(hBot.failureCalls).toHaveLength(0);
  });

  it('fails closed when redactPrivate throws: never calls saveItem and records failure', async () => {
    const row1 = makeTodoRow(50001, 1);
    const core = await import('../src/main/flows/harvest-pdp-core');
    const spy = vi.spyOn(core, 'redactPrivate').mockImplementationOnce(() => {
      throw new Error('redact-failed: simulated');
    });

    try {
      const h = createHarness({
        plan: makePlan([row1]),
        onNavigate: (_tabId, _url, buf) => {
          buf.push({
            url: 'https://shopee.vn/api/v4/pdp/get_pc?item_id=50001',
            status: 200,
            body: makePdpJson(50001),
            receivedAtMs: 5
          });
        }
      });

      const result = await runHarvestScrapeFlow({ accountIds: [1] }, h.deps);

      expect(result.saved).toBe(0);
      expect(result.failed).toBe(1);
      expect(h.savedItems).toHaveLength(0);
      expect(h.failureCalls).toHaveLength(1);
      expect(h.failureCalls[0].reason).toContain('redact-failed');
    } finally {
      spy.mockRestore();
    }
  });

  it('records failure on non-bot-block Shopee API error and on rejected saveItem', async () => {
    const row1 = makeTodoRow(60001, 1);
    const row2 = makeTodoRow(60002, 2);
    const h = createHarness({
      plan: makePlan([row1, row2]),
      onNavigate: (_tabId, url, buf) => {
        if (url.includes('60001')) {
          buf.push({
            url: 'https://shopee.vn/api/v4/pdp/get_pc?item_id=60001',
            status: 200,
            body: JSON.stringify({ error: 2 }),
            receivedAtMs: 6
          });
        } else {
          buf.push({
            url: 'https://shopee.vn/api/v4/pdp/get_pc?item_id=60002',
            status: 200,
            body: makePdpJson(60002),
            receivedAtMs: 7
          });
        }
      },
      saveItem: async () => ({
        ok: false,
        rejected: true,
        reason: 'permanent-invalid-item',
        itemId: 60002,
        shopId: 1001,
        name: null,
        mediaTasks: [],
        queuedOutbox: false
      })
    });

    const result = await runHarvestScrapeFlow({ accountIds: [1] }, h.deps);

    expect(result.failed).toBe(1);
    expect(result.rejected).toBe(1);
    expect(result.saved).toBe(0);
    expect(h.reloadCalls).toHaveLength(0);
    expect(h.failureCalls).toHaveLength(2);
    expect(h.failureCalls[0].reason).toBe('error=2');
    expect(h.failureCalls[1].reason).toBe('permanent-invalid-item');
  });

  it('rotates across Buyer accounts in LRU order every rowsPerAccount items and skips disabled/missing IDs', async () => {
    const rows = [
      makeTodoRow(70001, 1),
      makeTodoRow(70002, 2),
      makeTodoRow(70003, 3),
      makeTodoRow(70004, 4)
    ];
    const h = createHarness({
      accounts: [
        makeBuyerAccount({ id: 99, lastUsedTick: 10 }),
        makeBuyerAccount({ id: 1, lastUsedTick: 2 }),
        makeBuyerAccount({ id: 2, disabled: true, lastUsedTick: 0 })
      ],
      settings: makeSettings({ rowsPerAccount: 2 }),
      plan: makePlan(rows),
      onNavigate: (_tabId, url, buf) => {
        const ids = extractProductIds(url)!;
        buf.push({
          url: `https://shopee.vn/api/v4/pdp/get_pc?item_id=${ids.itemId}`,
          status: 200,
          body: makePdpJson(Number(ids.itemId)),
          receivedAtMs: 8
        });
      }
    });

    const result = await runHarvestScrapeFlow({ accountIds: [999, 99, 1, 2] }, h.deps);

    expect(result.ok).toBe(true);
    expect(result.saved).toBe(4);
    expect(h.savedItems.map((x) => x.accountId)).toEqual(['1', '1', '99', '99']);
    expect(h.openedTabs.map((t) => ({ id: t.profileId, pk: t.partitionKey }))).toEqual([
      { id: -1, pk: 'persist:harvest-buyer-1' },
      { id: -99, pk: 'persist:harvest-buyer-99' }
    ]);
  });

  it('stops cleanly when AbortSignal is aborted mid-run and returns idle status helper defaults', async () => {
    expect(createIdleHarvestRunStatus().running).toBe(false);
    const ctrl = new AbortController();
    const rows = [makeTodoRow(80001, 1), makeTodoRow(80002, 2)];
    const h = createHarness({
      plan: makePlan(rows),
      signal: ctrl.signal,
      onNavigate: (_tabId, url, buf) => {
        const ids = extractProductIds(url)!;
        buf.push({
          url: `https://shopee.vn/api/v4/pdp/get_pc?item_id=${ids.itemId}`,
          status: 200,
          body: makePdpJson(Number(ids.itemId)),
          receivedAtMs: 9
        });
        ctrl.abort();
      }
    });

    const result = await runHarvestScrapeFlow({ accountIds: [1] }, h.deps);

    expect(result.ok).toBe(false);
    expect(result.running).toBe(false);
    expect(h.savedItems).toHaveLength(0);
    expect(h.disposedTabs).toHaveLength(1);
  });

  it('attachCdpPdpCapture captures raw UTF-8 and base64 bodies, ignores stale responses after clear, and disposes cleanly', async () => {
    type Listener = (event: unknown, method: string, params: Record<string, unknown>) => void;
    const listeners = new Map<string, Listener[]>();
    const sendCommand = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Network.enable') return {};
      if (method === 'Network.getResponseBody') {
        if (params?.requestId === 'req-1') {
          return {
            body: Buffer.from(makePdpJson(90001), 'utf8').toString('base64'),
            base64Encoded: true
          };
        }
        return { body: makePdpJson(90002), base64Encoded: false };
      }
      return {};
    });

    const fakeWc = {
      id: 9999,
      isDestroyed: () => false,
      once: vi.fn(),
      debugger: {
        isAttached: () => true,
        attach: vi.fn(),
        detach: vi.fn(),
        sendCommand,
        on: vi.fn((event: string, fn: Listener) => {
          listeners.set(event, [...(listeners.get(event) ?? []), fn]);
        }),
        removeListener: vi.fn((event: string, fn: Listener) => {
          listeners.set(
            event,
            (listeners.get(event) ?? []).filter((f) => f !== fn)
          );
        })
      }
    } as unknown as WebContents;

    const emitMsg = (method: string, params: Record<string, unknown>) => {
      for (const fn of listeners.get('message') ?? []) {
        fn({}, method, params);
      }
    };

    const handle = await attachCdpPdpCapture(fakeWc);
    expect(sendCommand).toHaveBeenCalledWith('Network.enable', {});

    emitMsg('Network.responseReceived', {
      requestId: 'req-1',
      response: { url: 'https://shopee.vn/api/v4/pdp/get_pc?item_id=90001', status: 200 }
    });
    emitMsg('Network.loadingFinished', { requestId: 'req-1' });
    await Promise.resolve();
    await Promise.resolve();
    expect(handle.getCaptures()).toHaveLength(1);
    expect(handle.getCaptures()[0].body).toContain('90001');

    handle.clear();
    expect(handle.getCaptures()).toHaveLength(0);

    emitMsg('Network.responseReceived', {
      requestId: 'req-2',
      response: { url: 'https://shopee.vn/api/v4/pdp/get_pc?item_id=90002', status: 200 }
    });
    emitMsg('Network.loadingFinished', { requestId: 'req-2' });
    await Promise.resolve();
    await Promise.resolve();
    expect(handle.getCaptures()).toHaveLength(1);
    expect(handle.getCaptures()[0].body).toContain('90002');

    handle.dispose();
    expect(listeners.get('message') ?? []).toHaveLength(0);
    expect(() => handle.dispose()).not.toThrow();
  });

  it('runs 2 accounts concurrently when parallelCount is 2 and saves all rows without duplicates', async () => {
    const accounts = [
      makeBuyerAccount({ id: 10, lastUsedTick: 1 }),
      makeBuyerAccount({ id: 20, lastUsedTick: 2 }),
      makeBuyerAccount({ id: 30, lastUsedTick: 3 })
    ];
    const rows = [
      makeTodoRow(1001, 1),
      makeTodoRow(1002, 2),
      makeTodoRow(1003, 3),
      makeTodoRow(1004, 4)
    ];

    let activeNavs = 0;
    let maxActiveNavs = 0;
    const savedRows: number[] = [];
    const h = createHarness({
      accounts,
      settings: makeSettings({ parallelCount: 2, rowsPerAccount: 10 }),
      plan: makePlan(rows),
      onNavigate: (_tabId, url, events) => {
        activeNavs++;
        if (activeNavs > maxActiveNavs) maxActiveNavs = activeNavs;
        const m = url.match(/\.(\d+)$/);
        const itemId = m ? Number(m[1]) : 1001;
        events.push({
          url: `https://shopee.vn/api/v4/pdp/get_pc?item_id=${itemId}`,
          status: 200,
          body: makePdpJson(itemId),
          receivedAtMs: Date.now()
        });
      }
    });

    const origSave = h.sidecar.harvestSaveItem;
    h.sidecar.harvestSaveItem = vi.fn(async (input: HarvestSaveItemInput) => {
      savedRows.push(input.rowNumber);
      await new Promise((r) => setTimeout(r, 15));
      activeNavs = Math.max(0, activeNavs - 1);
      return origSave(input);
    });

    const origNav = h.deps.navigateTab;
    h.deps.navigateTab = vi.fn(async (tabId, url) => {
      await origNav(tabId, url);
      await new Promise((r) => setTimeout(r, 15));
    });

    const status = await runHarvestScrapeFlow(
      { sheetKeys: ['Sheet1'], parallelCount: 2 },
      h.deps
    );

    expect(status.ok).toBe(true);
    expect(status.parallelCount).toBe(2);
    expect(status.saved).toBe(4);
    expect(maxActiveNavs).toBe(2);
    expect(savedRows.sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
  });

  it('clamps parallelCount to healthyAccounts.length', async () => {
    const accounts = [makeBuyerAccount({ id: 1, lastUsedTick: 1 })];
    const rows = [makeTodoRow(2001, 1), makeTodoRow(2002, 2), makeTodoRow(2003, 3)];

    const h = createHarness({
      accounts,
      settings: makeSettings({ parallelCount: 5 }),
      plan: makePlan(rows),
      onNavigate: (_tabId, url, events) => {
        const m = url.match(/\.(\d+)$/);
        const itemId = m ? Number(m[1]) : 2001;
        events.push({
          url: `https://shopee.vn/api/v4/pdp/get_pc?item_id=${itemId}`,
          status: 200,
          body: makePdpJson(itemId),
          receivedAtMs: Date.now()
        });
      }
    });

    const status = await runHarvestScrapeFlow(
      { sheetKeys: ['Sheet1'], parallelCount: 5 },
      h.deps
    );

    expect(status.ok).toBe(true);
    expect(status.parallelCount).toBe(1);
    expect(status.saved).toBe(3);
  });

  it('persists errored account state and emits updated flags immediately on login expiry and /verify/traffic', async () => {
    const accounts = [
      makeBuyerAccount({ id: 1, lastUsedTick: 1 }),
      makeBuyerAccount({ id: 2, lastUsedTick: 2 })
    ];
    const rows = [makeTodoRow(3001, 1)];

    const emittedFlags: Array<{ failed: number[]; quarantined: number[]; loginReq: number[] }> = [];
    let currentMockUrl = 'https://shopee.vn/buyer/login';
    const h = createHarness({
      accounts,
      settings: makeSettings({ parallelCount: 1 }),
      plan: makePlan(rows),
      getTabUrl: () => currentMockUrl,
      onNavigate: (_tabId, _url, _events, navCount) => {
        if (navCount === 1) {
          currentMockUrl = 'https://shopee.vn/buyer/login';
        } else {
          currentMockUrl = 'https://shopee.vn/verify/traffic?x=1';
        }
      }
    });

    h.deps.onStatusChange = (st) => {
      emittedFlags.push({
        failed: [...(st.failedAccountIds ?? [])],
        quarantined: [...(st.quarantinedAccountIds ?? [])],
        loginReq: [...(st.loginRequiredProfileIds ?? [])]
      });
    };

    const status = await runHarvestScrapeFlow(
      { sheetKeys: ['Sheet1'], parallelCount: 1 },
      h.deps
    );

    expect(status.ok).toBe(false);
    expect(h.sidecar.harvestMarkAccountState).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 1,
        lastError: expect.stringContaining('Phiên đăng nhập hết hạn')
      })
    );
    expect(h.sidecar.harvestMarkAccountState).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 2,
        lastError: expect.stringContaining('verify')
      })
    );
    expect(
      emittedFlags.some((f) => f.loginReq.includes(1) && f.quarantined.includes(1))
    ).toBe(true);
    expect(status.failedAccountIds).toContain(2);
  });

  it('marks checked-out account lastUsed immediately even if aborted mid-row before saving', async () => {
    const controller = new AbortController();
    const accounts = [
      makeBuyerAccount({ id: 101, lastUsedTick: 1 }),
      makeBuyerAccount({ id: 102, lastUsedTick: 2 })
    ];
    const rows = [makeTodoRow(4001, 1)];

    const h = createHarness({
      accounts,
      settings: makeSettings({ parallelCount: 1 }),
      plan: makePlan(rows),
      signal: controller.signal,
      onNavigate: () => {
        controller.abort();
      }
    });

    const status = await runHarvestScrapeFlow(
      { sheetKeys: ['Sheet1'], parallelCount: 1 },
      h.deps
    );

    expect(status.ok).toBe(false);
    expect(status.saved).toBe(0);
    expect(h.sidecar.harvestMarkAccountState).toHaveBeenCalledWith({
      accountId: 101,
      touchLastUsed: true
    });
  });

  it('evicts an active account mid-wait, requeues its row without stopping the run, and completes on next account', async () => {
    const accounts = [
      makeBuyerAccount({ id: 11, lastUsedTick: 1 }),
      makeBuyerAccount({ id: 22, lastUsedTick: 2 })
    ];
    const rows = [makeTodoRow(5001, 1)];
    let evictFn: ((accountId: number, reason: string) => boolean) | null = null;
    let navCount = 0;

    const h = createHarness({
      accounts,
      settings: makeSettings({ parallelCount: 1 }),
      plan: makePlan(rows),
      onNavigate: (_tabId, url, events) => {
        navCount++;
        if (navCount === 1) {
          // Wait for eviction while acc 11 is polling
          setTimeout(() => {
            evictFn?.(11, '403');
          }, 15);
        } else {
          const m = url.match(/\.(\d+)$/);
          const itemId = m ? Number(m[1]) : 5001;
          events.push({
            url: `https://shopee.vn/api/v4/pdp/get_pc?item_id=${itemId}`,
            status: 200,
            body: makePdpJson(itemId),
            receivedAtMs: Date.now()
          });
        }
      }
    });

    h.deps.registerEvictAccount = (fn) => {
      evictFn = fn;
    };
    h.deps.sleep = (ms, signal) =>
      new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error('Đã dừng'));
          return;
        }
        const t = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, Math.min(ms, 20));
        const onAbort = () => {
          clearTimeout(t);
          reject(new Error('Đã dừng'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
      });

    const status = await runHarvestScrapeFlow(
      { sheetKeys: ['Sheet1'], parallelCount: 1 },
      h.deps
    );

    expect(status.ok).toBe(true);
    expect(status.saved).toBe(1);
    expect(status.quarantinedAccountIds).toContain(11);
    expect(h.sidecar.harvestSaveItem).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: '22', rowNumber: 1 })
    );
  });
});
