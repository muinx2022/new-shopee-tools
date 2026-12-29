import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockCookieSets: Array<Record<string, unknown>> = [];
const mockFlushStore = vi.fn(async () => {});

vi.mock('electron', () => ({
  session: {
    fromPartition: () => ({
      cookies: {
        set: vi.fn(async (details: Record<string, unknown>) => {
          mockCookieSets.push(details);
        }),
        get: vi.fn(async () => []),
        flushStore: mockFlushStore
      }
    })
  }
}));

import type {
  HarvestBuyerAccountDto,
  HarvestCheckSettingsDto,
  HarvestPlanRunResultDto,
  HarvestResolveAccountProxyResultDto,
  HarvestSettingsDto,
  HarvestTodoRowDto
} from '@new-shopee-tools/shared-contracts';
import {
  classifyLoginPageState,
  ensureBuyerLoggedIn,
  injectLegacyShopeeCookies,
  parseBuyerLoginLine,
  sanitizeCheckPartitionKey,
  toHarvestBuyerRuntimeProfile,
  type EnsureBuyerLoggedInDeps,
  type LoginFormProbeResult
} from '../src/main/flows/harvest-buyer-auth';
import {
  createIdleHarvestCheckStatus,
  runHarvestCheckAccountFlow,
  type HarvestCheckAccountSidecarApi
} from '../src/main/flows/harvest-check-account-flow';
import {
  runHarvestScrapeFlow,
  type CdpPdpCaptureEvent,
  type HarvestSidecarApi
} from '../src/main/flows/harvest-scrape-flow';

function makeBuyerAccount(
  overrides: Partial<HarvestBuyerAccountDto> & { id: number }
): HarvestBuyerAccountDto {
  return {
    label: `Buyer #${overrides.id}`,
    shopeeAccountLogin: `buyer${overrides.id}|pass${overrides.id}|.shopee.vn=SPC_F=spcf-${overrides.id}`,
    username: `buyer${overrides.id}`,
    displayName: `Buyer #${overrides.id}`,
    hasPassword: true,
    hasSpcF: true,
    openWithShopeeAccount: true,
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
    createdAt: '2026-12-27T00:00:00Z',
    updatedAt: '2026-12-27T00:00:00Z',
    ...overrides
  };
}

function makeSettings(overrides: Partial<HarvestSettingsDto> = {}): HarvestSettingsDto {
  return {
    workbookPath: 'C:\\data\\products.xlsx',
    maxAgeDays: 7,
    rowsPerAccount: 10,
    restMinSeconds: 0,
    restMaxSeconds: 0,
    uncheckedSheetKeys: [],
    sheetRanges: {},
    autoSaveMedia: false,
    pushSourceImagesToHub: false,
    localImagesDir: '',
    localVideosDir: '',
    ...overrides
  };
}

function makeRow(itemId: number, rowNumber = 1): HarvestTodoRowDto {
  return {
    sheetKey: 'Sheet1',
    sheet: 'Sheet1',
    rowNumber,
    excelRowNumber: rowNumber + 1,
    link: `https://shopee.vn/sp-i.1001.${itemId}`,
    itemKey: `1001_${itemId}`,
    expectedItemId: itemId,
    expectedShopId: 1001
  };
}

function makePlan(rows: HarvestTodoRowDto[]): HarvestPlanRunResultDto {
  return {
    runId: 'run-buyer-test',
    workbookPath: 'C:\\data\\products.xlsx',
    maxAgeDays: 7,
    hubWarning: null,
    totalTodo: rows.length,
    todoRows: rows,
    sheets: [
      {
        sheetKey: 'Sheet1',
        sheet: 'Sheet1',
        fromRow: 1,
        toRow: Math.max(1, rows.length),
        totalDataRows: rows.length,
        doneRows: 0,
        todoRows: rows.length,
        skippedRows: 0,
        linkColumnName: 'Link',
        warning: null,
        checked: true
      }
    ]
  };
}

function makePdpBody(itemId: number): string {
  return JSON.stringify({
    error: 0,
    data: { item: { item_id: itemId, shop_id: 1001, title: `Item ${itemId}` } }
  });
}

describe('harvest-buyer-auth helpers', () => {
  it('parseBuyerLoginLine supports | inside SPC_F, shorthand SPC_F=, missing cookie, and rejects invalid lines', () => {
    expect(
      parseBuyerLoginLine('user1|pass1|.shopee.vn=SPC_F=abc|def|ghi')
    ).toEqual({
      ok: true,
      username: 'user1',
      password: 'pass1',
      cookieDomain: '.shopee.vn',
      spcF: 'abc|def|ghi',
      error: ''
    });

    expect(parseBuyerLoginLine('user2|pass2|SPC_F=tok123|456')).toEqual({
      ok: true,
      username: 'user2',
      password: 'pass2',
      cookieDomain: '.shopee.vn',
      spcF: 'tok123|456',
      error: ''
    });

    expect(parseBuyerLoginLine('user3|pass3', { cookieOptional: true })).toEqual({
      ok: true,
      username: 'user3',
      password: 'pass3',
      cookieDomain: '',
      spcF: '',
      error: ''
    });

    expect(parseBuyerLoginLine('user3|pass3', { cookieOptional: false }).ok).toBe(false);
    expect(parseBuyerLoginLine('onlyuser').ok).toBe(false);
    expect(parseBuyerLoginLine('user4|').ok).toBe(false);
    expect(parseBuyerLoginLine('|pass4').ok).toBe(false);
  });

  it('toHarvestBuyerRuntimeProfile uses negative ID, harvest lane, and buyer partition', () => {
    const acc = makeBuyerAccount({ id: 42, displayName: 'Buyer 42' });
    const runtime = toHarvestBuyerRuntimeProfile(acc, 'http://1.2.3.4:8080');
    expect(runtime.id).toBe(-42);
    expect(runtime.lane).toBe('harvest');
    expect(runtime.loginType).toBe('direct');
    expect(runtime.partitionKey).toBe('persist:harvest-buyer-42');
    expect(runtime.proxyUrl).toBe('http://1.2.3.4:8080');
    const pk1 = sanitizeCheckPartitionKey('My.User@01!');
    expect(pk1).toMatch(/^persist:harvest-check-my_user_01-[0-9a-f]{10}$/);
    expect(pk1).toBe(sanitizeCheckPartitionKey('  my.user@01!  '));
    // Distinct non-Latin / Vietnamese usernames must not collide
    expect(sanitizeCheckPartitionKey('nguyễn')).not.toBe(sanitizeCheckPartitionKey('trần'));
    expect(sanitizeCheckPartitionKey('用户甲')).not.toBe(sanitizeCheckPartitionKey('用户乙'));
  });

  it('classifyLoginPageState checks chrome-error, /verify/traffic before /verify, wrong creds, locked, and manual', () => {
    expect(classifyLoginPageState('chrome-error://chromewebdata/', '')).toBe('network_error');
    expect(classifyLoginPageState('https://shopee.vn/verify/traffic/error', 'captcha')).toBe(
      'traffic_blocked'
    );
    expect(
      classifyLoginPageState('https://shopee.vn/buyer/login', 'Tài khoản hoặc mật khẩu không đúng')
    ).toBe('wrong_credentials');
    expect(
      classifyLoginPageState('https://shopee.vn/buyer/login', 'Your account has been banned')
    ).toBe('account_locked');
    expect(classifyLoginPageState('https://shopee.vn/buyer/login', 'Nhập mã OTP')).toBe(
      'needs_manual'
    );
    expect(classifyLoginPageState('https://shopee.vn/verify/captcha', '')).toBe('needs_manual');
    expect(classifyLoginPageState('https://shopee.vn/buyer/login', '')).toBe('unknown');
  });
});

describe('ensureBuyerLoggedIn', () => {
  function makeLoginDeps(overrides: Partial<EnsureBuyerLoggedInDeps> = {}) {
    let clock = 0;
    const formProbe: LoginFormProbeResult = {
      hasForm: true,
      userRect: { x: 10, y: 20, width: 100, height: 30 },
      passRect: { x: 10, y: 60, width: 100, height: 30 },
      submitRect: { x: 10, y: 100, width: 100, height: 36 },
      alertText: ''
    };
    const deps: EnsureBuyerLoggedInDeps = {
      hasSessionCookie: vi.fn(async () => false),
      injectSpcF: vi.fn(async () => undefined),
      navigate: vi.fn(async () => undefined),
      getUrl: vi.fn(async () => 'https://shopee.vn/buyer/login'),
      probePage: vi.fn(async () => formProbe),
      clickAt: vi.fn(async () => undefined),
      clearFocusedInput: vi.fn(async () => undefined),
      typeText: vi.fn(async () => undefined),
      pressEnter: vi.fn(async () => undefined),
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
      ...overrides
    };
    return deps;
  }

  it('skips login form when already logged in and skips when credentials disabled', async () => {
    const depsLogged = makeLoginDeps({ hasSessionCookie: vi.fn(async () => true) });
    const res1 = await ensureBuyerLoggedIn({
      partitionKey: 'persist:harvest-buyer-1',
      displayName: 'B1',
      openWithShopeeAccount: true,
      shopeeAccountLogin: 'u|p',
      deps: depsLogged
    });
    expect(res1).toEqual({ outcome: 'logged_in', alreadyLoggedIn: true });
    expect(depsLogged.navigate).not.toHaveBeenCalled();

    const depsSkip = makeLoginDeps();
    const res2 = await ensureBuyerLoggedIn({
      partitionKey: 'persist:harvest-buyer-2',
      displayName: 'B2',
      openWithShopeeAccount: false,
      shopeeAccountLogin: 'u|p',
      deps: depsSkip
    });
    expect(res2.outcome).toBe('skipped_no_credentials');
    expect(depsSkip.navigate).not.toHaveBeenCalled();
  });

  it('injects SPC_F before login, types credentials via trusted input, and returns logged_in', async () => {
    const calls: string[] = [];
    let cookieChecks = 0;
    const deps = makeLoginDeps({
      injectSpcF: vi.fn(async (_pk, dom, val) => {
        calls.push(`inject:${dom}:${val}`);
      }),
      navigate: vi.fn(async () => {
        calls.push('navigate');
      }),
      typeText: vi.fn(async (txt) => {
        calls.push(`type:${txt}`);
      }),
      hasSessionCookie: vi.fn(async () => {
        cookieChecks++;
        return cookieChecks >= 3;
      })
    });

    const res = await ensureBuyerLoggedIn({
      partitionKey: 'persist:harvest-buyer-1',
      displayName: 'B1',
      openWithShopeeAccount: true,
      shopeeAccountLogin: 'alice|pw99|.shopee.vn=SPC_F=tok|1',
      deps
    });
    expect(res.outcome).toBe('logged_in');
    expect(calls[0]).toBe('inject:.shopee.vn:tok|1');
    expect(calls[1]).toBe('navigate');
    expect(calls).toContain('type:alice');
    expect(calls).toContain('type:pw99');
  });

  it('classifies wrong_credentials and traffic_blocked accurately', async () => {
    let probesWrong = 0;
    const depsWrong = makeLoginDeps({
      probePage: vi.fn(async () => {
        probesWrong++;
        return {
          hasForm: true,
          userRect: { x: 10, y: 20, width: 100, height: 30 },
          passRect: { x: 10, y: 60, width: 100, height: 30 },
          submitRect: { x: 10, y: 100, width: 100, height: 36 },
          alertText: probesWrong >= 2 ? 'Sai mật khẩu' : ''
        };
      })
    });
    const wrongRes = await ensureBuyerLoggedIn({
      partitionKey: 'persist:harvest-buyer-1',
      displayName: 'B1',
      openWithShopeeAccount: true,
      shopeeAccountLogin: 'u|bad',
      deps: depsWrong
    });
    expect(wrongRes.outcome).toBe('wrong_credentials');

    const depsTraffic = makeLoginDeps({
      getUrl: vi.fn(async () => 'https://shopee.vn/verify/traffic/error')
    });
    const trafficRes = await ensureBuyerLoggedIn({
      partitionKey: 'persist:harvest-buyer-1',
      displayName: 'B1',
      openWithShopeeAccount: true,
      shopeeAccountLogin: 'u|p',
      deps: depsTraffic
    });
    expect(trafficRes.outcome).toBe('traffic_blocked');
  });
});

describe('runHarvestScrapeFlow buyer/proxy resilience', () => {
  function buildApi(
    accounts: HarvestBuyerAccountDto[],
    plan: HarvestPlanRunResultDto,
    resolveImpl: (input: {
      accountId: number;
      preferFresh?: boolean;
      avoidProxyUrl?: string | null;
    }) => Promise<HarvestResolveAccountProxyResultDto>
  ) {
    const markedStates: unknown[] = [];
    const failedRows: unknown[] = [];
    const savedItems: unknown[] = [];
    const sidecar: HarvestSidecarApi = {
      harvestGetSettings: vi.fn(async () => makeSettings()),
      harvestPlanRun: vi.fn(async () => plan),
      harvestSaveItem: vi.fn(async (input) => {
        savedItems.push(input);
        return {
          ok: true,
          rejected: false,
          reason: null,
          itemId: 901,
          shopId: 1001,
          name: 'OK',
          mediaTasks: [],
          queuedOutbox: false
        };
      }),
      harvestRecordFailure: vi.fn(async (input) => {
        failedRows.push(input);
        return { recorded: true, keys: [] };
      }),
      harvestSaveFetchedMedia: vi.fn(async () => ({
        ok: true,
        savedLocal: false,
        skippedLocal: false,
        localPath: null,
        uploadedHub: false,
        hubExisted: false,
        error: null
      })),
      harvestDownloadVideo: vi.fn(async () => ({
        ok: true,
        savedLocal: false,
        skippedLocal: false,
        localPath: null,
        bytes: 0,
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
        markedStates.push(input);
        return accounts.find((a) => a.id === input.accountId) ?? accounts[0];
      }),
      harvestResolveAccountProxy: vi.fn(resolveImpl)
    };
    return { sidecar, markedStates, failedRows, savedItems };
  }

  it('stops entire job immediately on fatal KiotProxy key error with no row marked failed', async () => {
    const acc = makeBuyerAccount({ id: 1 });
    const { sidecar, failedRows, savedItems } = buildApi(
      [acc],
      makePlan([makeRow(901)]),
      async () => ({
        ok: false,
        source: 'blocked',
        proxyUrl: null,
        maskedProxy: '',
        realIp: null,
        ttlSeconds: null,
        isKeyFatal: true,
        error: 'KEY_EXPIRED'
      })
    );

    const res = await runHarvestScrapeFlow(
      {},
      {
        sidecar,
        openTabForProfile: vi.fn(async () => ({ tabId: 't1' })),
        navigateTab: vi.fn(async () => undefined),
        reloadTab: vi.fn(async () => undefined),
        getTabUrl: vi.fn(async () => ''),
        attachCapture: vi.fn(async () => ({
          getCaptures: () => [],
          clear: () => undefined,
          dispose: () => undefined
        })),
        fetchImageInTab: vi.fn(async () => ({ ok: false as const, kind: 'temp' as const, reason: '' })),
        markTabAttention: vi.fn(),
        ensureBuyerLoggedIn: vi.fn(async () => ({ outcome: 'logged_in' as const })),
        sleep: async () => undefined
      }
    );

    expect(res.ok).toBe(false);
    expect(res.message).toContain('KEY_EXPIRED');
    expect(failedRows).toHaveLength(0);
    expect(savedItems).toHaveLength(0);
  });

  it('disables Buyer account on wrong password and rotates to next healthy account', async () => {
    const a1 = makeBuyerAccount({ id: 1 });
    const a2 = makeBuyerAccount({ id: 2 });
    const { sidecar, markedStates, savedItems, failedRows } = buildApi(
      [a1, a2],
      makePlan([makeRow(901)]),
      async () => ({
        ok: true,
        source: 'direct',
        proxyUrl: null,
        maskedProxy: 'IP trực tiếp',
        realIp: null,
        ttlSeconds: null,
        isKeyFatal: false,
        error: null
      })
    );

    const buf = new Map<string, CdpPdpCaptureEvent[]>();
    const res = await runHarvestScrapeFlow(
      {},
      {
        sidecar,
        openTabForProfile: vi.fn(async (p) => {
          const tid = `t-${p.id}`;
          buf.set(tid, []);
          return { tabId: tid };
        }),
        closeTab: vi.fn(),
        navigateTab: vi.fn(async (tid, url) => {
          buf.get(tid)?.push({
            url: `${url}?/api/v4/pdp/get_pc`,
            status: 200,
            body: makePdpBody(901),
            receivedAtMs: 1
          });
        }),
        reloadTab: vi.fn(async () => undefined),
        getTabUrl: vi.fn(async () => 'https://shopee.vn/sp-i.1001.901'),
        attachCapture: vi.fn(async (tid) => ({
          getCaptures: () => buf.get(tid) ?? [],
          clear: () => {
            buf.set(tid, []);
          },
          dispose: () => undefined
        })),
        fetchImageInTab: vi.fn(async () => ({ ok: false as const, kind: 'temp' as const, reason: '' })),
        markTabAttention: vi.fn(),
        ensureBuyerLoggedIn: vi.fn(async ({ account }) =>
          account.id === 1
            ? { outcome: 'wrong_credentials' as const, reason: 'Sai mật khẩu' }
            : { outcome: 'logged_in' as const }
        ),
        sleep: async () => undefined
      }
    );

    expect(res.ok).toBe(true);
    expect(res.saved).toBe(1);
    expect(failedRows).toHaveLength(0);
    expect(res.failedAccountIds).toEqual([1]);
    expect(savedItems).toHaveLength(1);
    expect(markedStates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ accountId: 1, disabled: true, lastError: 'Sai mật khẩu' })
      ])
    );
  });

  it('quarantines account on captcha and continues scraping with remaining healthy account', async () => {
    const a1 = makeBuyerAccount({ id: 1, openWithShopeeAccount: false });
    const a2 = makeBuyerAccount({ id: 2, openWithShopeeAccount: false });
    const { sidecar, markedStates, savedItems, failedRows } = buildApi(
      [a1, a2],
      makePlan([makeRow(901)]),
      async () => ({
        ok: true,
        source: 'direct',
        proxyUrl: null,
        maskedProxy: 'IP trực tiếp',
        realIp: null,
        ttlSeconds: null,
        isKeyFatal: false,
        error: null
      })
    );

    const buf = new Map<string, CdpPdpCaptureEvent[]>();
    const markTabAttention = vi.fn();
    const res = await runHarvestScrapeFlow(
      {},
      {
        sidecar,
        openTabForProfile: vi.fn(async (p) => {
          const tid = `t-${p.id}`;
          buf.set(tid, []);
          return { tabId: tid };
        }),
        navigateTab: vi.fn(async (tid, url) => {
          if (tid === 't--2') {
            buf.get(tid)?.push({
              url: `${url}?/api/v4/pdp/get_pc`,
              status: 200,
              body: makePdpBody(901),
              receivedAtMs: 1
            });
          }
        }),
        reloadTab: vi.fn(async () => undefined),
        getTabUrl: vi.fn(async (tid) =>
          tid === 't--1' ? 'https://shopee.vn/verify/captcha' : 'https://shopee.vn/sp-i.1001.901'
        ),
        attachCapture: vi.fn(async (tid) => ({
          getCaptures: () => buf.get(tid) ?? [],
          clear: () => {
            buf.set(tid, []);
          },
          dispose: () => undefined
        })),
        fetchImageInTab: vi.fn(async () => ({ ok: false as const, kind: 'temp' as const, reason: '' })),
        markTabAttention,
        ensureBuyerLoggedIn: vi.fn(async () => ({ outcome: 'logged_in' as const })),
        sleep: async () => undefined
      }
    );

    expect(res.ok).toBe(true);
    expect(res.saved).toBe(1);
    expect(res.blockedByVerify).toBe(false);
    expect(res.quarantinedAccountIds).toEqual([1]);
    expect(failedRows).toHaveLength(0);
    expect(savedItems).toHaveLength(1);
    expect(markTabAttention).toHaveBeenCalledWith('t--1', 'verify');
    expect(markedStates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          accountId: 1,
          captchaUrl: 'https://shopee.vn/verify/captcha'
        })
      ])
    );
  });

  it('rotates proxy with preferFresh=true on /verify/traffic and skips requireProxy-blocked account', async () => {
    const a1 = makeBuyerAccount({ id: 1, openWithShopeeAccount: false, requireProxy: true });
    const a2 = makeBuyerAccount({ id: 2, openWithShopeeAccount: false });
    const resolveCalls: Array<{ accountId: number; preferFresh?: boolean }> = [];
    let a2Attempts = 0;

    const { sidecar, savedItems, failedRows } = buildApi(
      [a1, a2],
      makePlan([makeRow(901)]),
      async (input) => {
        resolveCalls.push({ accountId: input.accountId, preferFresh: input.preferFresh });
        if (input.accountId === 1) {
          return {
            ok: false,
            source: 'blocked',
            proxyUrl: null,
            maskedProxy: '',
            realIp: null,
            ttlSeconds: null,
            isKeyFatal: false,
            error: 'requireProxy blocked'
          };
        }
        a2Attempts++;
        return {
          ok: true,
          source: 'kiot',
          proxyUrl: `http://10.0.0.${a2Attempts}:8080`,
          maskedProxy: `10.0.0.${a2Attempts}:8080`,
          realIp: `10.0.0.${a2Attempts}`,
          ttlSeconds: 300,
          isKeyFatal: false,
          error: null
        };
      }
    );

    const buf = new Map<string, CdpPdpCaptureEvent[]>();
    let navCount = 0;
    const applyProxyForProfile = vi.fn(async () => undefined);

    const res = await runHarvestScrapeFlow(
      {},
      {
        sidecar,
        applyProxyForProfile,
        openTabForProfile: vi.fn(async (p) => {
          const tid = `t-${p.id}`;
          buf.set(tid, []);
          return { tabId: tid };
        }),
        navigateTab: vi.fn(async (tid, url) => {
          navCount++;
          if (navCount >= 2) {
            buf.get(tid)?.push({
              url: `${url}?/api/v4/pdp/get_pc`,
              status: 200,
              body: makePdpBody(901),
              receivedAtMs: 2
            });
          }
        }),
        reloadTab: vi.fn(async () => undefined),
        getTabUrl: vi.fn(async () =>
          navCount === 1
            ? 'https://shopee.vn/verify/traffic/error'
            : 'https://shopee.vn/sp-i.1001.901'
        ),
        attachCapture: vi.fn(async (tid) => ({
          getCaptures: () => buf.get(tid) ?? [],
          clear: () => {
            buf.set(tid, []);
          },
          dispose: () => undefined
        })),
        fetchImageInTab: vi.fn(async () => ({ ok: false as const, kind: 'temp' as const, reason: '' })),
        markTabAttention: vi.fn(),
        ensureBuyerLoggedIn: vi.fn(async () => ({ outcome: 'logged_in' as const })),
        sleep: async () => undefined
      }
    );

    expect(res.ok).toBe(true);
    expect(res.saved).toBe(1);
    expect(failedRows).toHaveLength(0);
    expect(savedItems).toHaveLength(1);
    expect(resolveCalls).toEqual([
      { accountId: 1, preferFresh: false },
      { accountId: 2, preferFresh: false },
      { accountId: 2, preferFresh: true }
    ]);
    expect(applyProxyForProfile).toHaveBeenCalledTimes(1);
  });
});

describe('runHarvestCheckAccountFlow', () => {
  it('records check-OK, removes wrong creds, keeps manual/captcha, waits cooldown, and respects parallel lanes', async () => {
    expect(createIdleHarvestCheckStatus().running).toBe(false);

    const savedSettings: HarvestCheckSettingsDto[] = [];
    const okRecords: Array<{ username: string; partitionKey: string }> = [];
    const clearedPartitions: string[] = [];
    const sleeps: number[] = [];
    let proxyCalls = 0;
    let activeWorkers = 0;
    let maxActiveWorkers = 0;

    const sidecar: HarvestCheckAccountSidecarApi = {
      harvestSaveCheckSettings: vi.fn(async (s) => {
        savedSettings.push(s);
        return s;
      }),
      harvestAcquireFreshCheckProxy: vi.fn(async () => {
        proxyCalls++;
        if (proxyCalls === 1) {
          return {
            ok: false,
            source: 'kiot' as const,
            proxyUrl: null,
            maskedProxy: 'Kiot …abcd',
            ip: null,
            cooldownWaitMs: 1200,
            isKeyFatal: false,
            error: 'cooldown'
          };
        }
        return {
          ok: true,
          source: 'kiot' as const,
          proxyUrl: `http://10.1.0.${proxyCalls}:8080`,
          maskedProxy: `10.1.0.${proxyCalls}:8080`,
          ip: `10.1.0.${proxyCalls}`,
          cooldownWaitMs: 0,
          isKeyFatal: false,
          error: null
        };
      }),
      harvestRecordCheckOk: vi.fn(async (input) => {
        okRecords.push({ username: input.username, partitionKey: input.partitionKey });
        return {
          id: okRecords.length,
          loginLine: input.loginLine,
          username: input.username,
          partitionKey: input.partitionKey,
          checkedAt: '2026-12-27T00:00:00Z',
          statusText: 'OK'
        };
      })
    };

    const res = await runHarvestCheckAccountFlow(
      {
        accountsText: ['acc_ok|pw1', 'acc_bad|pw2', 'acc_cap|pw3'].join('\n'),
        proxyListText: 'Ktest1234',
        lanes: 2,
        holdSeconds: 0,
        region: 'random',
        proxyType: 'http'
      },
      {
        sidecar,
        clearPartitionCookies: vi.fn(async (pk) => {
          clearedPartitions.push(pk);
        }),
        openTabForProfile: vi.fn(async (p) => ({ tabId: `chk-${p.name}` })),
        closeTab: vi.fn(),
        ensureBuyerLoggedIn: vi.fn(async ({ displayName }) => {
          activeWorkers++;
          maxActiveWorkers = Math.max(maxActiveWorkers, activeWorkers);
          await new Promise((r) => setTimeout(r, 15));
          activeWorkers--;
          if (displayName.includes('acc_ok')) return { outcome: 'logged_in' as const };
          if (displayName.includes('acc_bad')) {
            return { outcome: 'wrong_credentials' as const, reason: 'Sai mật khẩu' };
          }
          return { outcome: 'needs_manual' as const, reason: 'Captcha' };
        }),
        sleep: async (ms) => {
          sleeps.push(ms);
        }
      }
    );

    expect(res.ok).toBe(true);
    expect(res.processed).toBe(3);
    expect(res.okCount).toBe(1);
    expect(res.wrongPasswordCount).toBe(1);
    expect(res.needsManualCount).toBe(1);
    expect(res.remainingAccountsText).toBe('acc_cap|pw3');
    const okPk = sanitizeCheckPartitionKey('acc_ok');
    const badPk = sanitizeCheckPartitionKey('acc_bad');
    const capPk = sanitizeCheckPartitionKey('acc_cap');
    expect(okRecords).toEqual([{ username: 'acc_ok', partitionKey: okPk }]);
    expect(sleeps).toContain(1200);
    expect(maxActiveWorkers).toBe(2);
    expect(clearedPartitions).toContain(badPk);
    expect(clearedPartitions).toContain(capPk);
    // acc_ok cleared once BEFORE check, NOT after check (cookie preserved for promotion!)
    expect(clearedPartitions.filter((p) => p === okPk)).toHaveLength(1);
    expect(savedSettings[savedSettings.length - 1].accountsText).toBe('acc_cap|pw3');
  });

  it('injectLegacyShopeeCookies skips expired cookies and detects session cookie', async () => {
    mockCookieSets.length = 0;
    mockFlushStore.mockClear();

    const futureExp = Math.floor(Date.now() / 1000) + 3600;
    const pastExp = Math.floor(Date.now() / 1000) - 3600;

    const result = await injectLegacyShopeeCookies('persist:harvest-buyer-99', [
      {
        name: 'SPC_ST',
        value: 'valid-token-123456',
        domain: '.shopee.vn',
        path: '/',
        secure: true,
        httpOnly: true,
        sameSite: 'lax',
        expirationDate: futureExp
      },
      {
        name: 'language',
        value: 'vi',
        domain: '.shopee.vn',
        path: '/',
        secure: false,
        httpOnly: false,
        sameSite: 'unspecified',
        expirationDate: null
      },
      {
        name: 'EXPIRED_CK',
        value: 'old',
        domain: '.shopee.vn',
        path: '/',
        secure: true,
        httpOnly: false,
        sameSite: 'lax',
        expirationDate: pastExp
      },
      {
        name: 'NON_SHOPEE',
        value: 'skip',
        domain: '.google.com',
        path: '/',
        secure: true,
        httpOnly: false,
        sameSite: 'lax',
        expirationDate: futureExp
      }
    ]);

    expect(result).toEqual({ injected: 2, hasSession: true });
    expect(mockCookieSets).toHaveLength(2);
    expect(mockCookieSets[0]).toMatchObject({
      url: 'https://shopee.vn/',
      name: 'SPC_ST',
      domain: '.shopee.vn',
      secure: true,
      httpOnly: true,
      sameSite: 'lax',
      expirationDate: futureExp
    });
    expect(mockCookieSets[1]).toMatchObject({
      url: 'http://shopee.vn/',
      name: 'language',
      value: 'vi',
      domain: '.shopee.vn'
    });
    expect(mockCookieSets[1].expirationDate).toBeUndefined();
    expect(mockFlushStore).toHaveBeenCalledTimes(1);
  });
});
