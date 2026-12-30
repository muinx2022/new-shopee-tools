import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserProfileDto, FlowActionResult } from '@new-shopee-tools/shared-contracts';

const mockReadShopInfoOnly = vi.hoisted(() => vi.fn());

vi.mock('../src/main/flows/seller-sync-runner', () => ({
  parseExpectedShopId: (rowKey?: string | null) => {
    const trimmed = (rowKey ?? '').trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const num = Number(trimmed);
    return num > 0 && Number.isSafeInteger(num) ? num : null;
  },
  readShopInfoOnly: mockReadShopInfoOnly
}));

import {
  ensureShopListTab,
  getSellerReturnUrl,
  isBanhang404OrPickerUrl,
  openAndOptionallyReadShopList,
  PORTAL_SHOP_URL,
  SELLER_HOME_URL,
  SubaccountAutoSsoCoordinator,
  type ShopListEntryIo,
  type SubaccountAutoSsoDeps
} from '../src/main/flows/subaccount-entry-flow';
import {
  gotoSellerCentreFromSubaccount,
  openShopFromPicker,
  readShopListFromPicker,
  type ShopPickerFlowDeps
} from '../src/main/flows/shop-picker-flow';

function makeProfile(overrides: Partial<BrowserProfileDto> = {}): BrowserProfileDto {
  return {
    id: 1,
    name: 'Profile A',
    lane: 'xem',
    loginType: 'subaccount',
    subaccountUser: 'team_a',
    proxyUrl: null,
    notes: null,
    partitionKey: 'persist:profile-1',
    shopCount: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  };
}

function makeIo(overrides: Partial<ShopListEntryIo> = {}) {
  const events: string[] = [];
  let suppressedDepth = 0;
  const maxSuppressedDepthRef = { value: 0 };

  const io: ShopListEntryIo = {
    findValidPickerTab: vi.fn(() => null),
    findValidBanhangTab: vi.fn(() => null),
    activateTab: vi.fn((tabId) => {
      events.push(`activate:${tabId}`);
    }),
    navigateTab: vi.fn(async (tabId, url) => {
      events.push(`navigate:${tabId}:${url}`);
    }),
    openTab: vi.fn(async (_profile, url, role) => {
      events.push(`open:${role}:${url}`);
      return { id: 'tab-new' };
    }),
    waitForTabFinishLoad: vi.fn(async (tabId) => {
      events.push(`waitLoad:${tabId}`);
    }),
    getTabUrl: vi.fn(() => PORTAL_SHOP_URL),
    closeTab: vi.fn((tabId) => {
      events.push(`close:${tabId}`);
    }),
    cleanupStaleEntryTabs: vi.fn((profileId, keepTabId) => {
      events.push(`cleanup:${profileId}:${keepTabId}`);
    }),
    readShopeeCookie: vi.fn(async () => null),
    runSubaccountSso: vi.fn(async (): Promise<FlowActionResult> => {
      events.push(`sso:suppressed=${suppressedDepth > 0}`);
      return { ok: true, tabId: 'tab-sso-picker', message: 'Đã vào /portal/shop thành công.' };
    }),
    withLoginAttentionSuppressed: vi.fn(async (fn) => {
      suppressedDepth++;
      if (suppressedDepth > maxSuppressedDepthRef.value) {
        maxSuppressedDepthRef.value = suppressedDepth;
      }
      events.push('suppress:enter');
      try {
        return await fn();
      } finally {
        suppressedDepth--;
        events.push('suppress:exit');
      }
    }),
    onLog: vi.fn(),
    sleep: vi.fn(async () => undefined),
    ...overrides
  };

  return {
    io,
    events,
    getSuppressedDepth: () => suppressedDepth,
    getMaxSuppressedDepth: () => maxSuppressedDepthRef.value
  };
}

function makeAutoSsoDeps(overrides: Partial<SubaccountAutoSsoDeps> = {}): SubaccountAutoSsoDeps {
  return {
    isFlowRunning: vi.fn(() => false),
    hasValidPickerTab: vi.fn(() => false),
    isLoginFormVisible: vi.fn(async () => false),
    triggerSsoToShopList: vi.fn(async () => ({
      ok: true,
      tabId: 'tab-picker',
      message: 'Đã vào /portal/shop thành công.'
    })),
    onLog: vi.fn(),
    ...overrides
  };
}

describe('ensureShopListTab', () => {
  it('reuses existing valid /portal/shop tab immediately without reading cookies, SSO, or opening tabs', async () => {
    const profile = makeProfile();
    const { io } = makeIo({
      findValidPickerTab: vi.fn(() => ({ id: 'picker-1', url: PORTAL_SHOP_URL }))
    });

    const res = await ensureShopListTab(profile, io);

    expect(res).toEqual({
      ok: true,
      tabId: 'picker-1',
      message: 'Đã mở tab danh sách shop (/portal/shop).'
    });
    expect(io.activateTab).toHaveBeenCalledWith('picker-1');
    expect(io.cleanupStaleEntryTabs).toHaveBeenCalledWith(profile.id, 'picker-1');
    expect(io.readShopeeCookie).not.toHaveBeenCalled();
    expect(io.runSubaccountSso).not.toHaveBeenCalled();
    expect(io.openTab).not.toHaveBeenCalled();
    expect(io.navigateTab).not.toHaveBeenCalled();
  });

  it('reuses existing valid banhang.shopee.vn tab and navigates it to /portal/shop', async () => {
    const profile = makeProfile();
    const { io, events } = makeIo({
      findValidBanhangTab: vi.fn(() => ({
        id: 'shop-1',
        url: 'https://banhang.shopee.vn/portal/product/list/all'
      })),
      getTabUrl: vi.fn(() => PORTAL_SHOP_URL)
    });

    const res = await ensureShopListTab(profile, io);

    expect(res).toEqual({
      ok: true,
      tabId: 'shop-1',
      message: 'Đã chuyển về danh sách shop (/portal/shop).'
    });
    expect(io.activateTab).toHaveBeenCalledWith('shop-1');
    expect(io.navigateTab).toHaveBeenCalledWith('shop-1', PORTAL_SHOP_URL);
    expect(io.waitForTabFinishLoad).toHaveBeenCalledWith('shop-1', 20_000, undefined);
    expect(io.withLoginAttentionSuppressed).toHaveBeenCalledTimes(1);
    expect(io.cleanupStaleEntryTabs).toHaveBeenCalledWith(profile.id, 'shop-1');
    expect(io.readShopeeCookie).not.toHaveBeenCalled();
    expect(io.runSubaccountSso).not.toHaveBeenCalled();
    expect(events).toContain(`navigate:shop-1:${PORTAL_SHOP_URL}`);
  });

  it('closes expired existing banhang tab and falls through straight to Subaccount SSO', async () => {
    const profile = makeProfile({ loginType: 'subaccount' });
    const { io, events } = makeIo({
      findValidBanhangTab: vi.fn(() => ({
        id: 'shop-1',
        url: 'https://banhang.shopee.vn/portal/product/list/all'
      })),
      getTabUrl: vi.fn(() => 'https://banhang.shopee.vn/account/signin')
    });

    const res = await ensureShopListTab(profile, io);

    expect(res).toEqual({
      ok: true,
      tabId: 'tab-sso-picker',
      message: 'Đã vào /portal/shop thành công.'
    });
    expect(io.closeTab).toHaveBeenCalledWith('shop-1');
    expect(events.indexOf('close:shop-1')).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('close:shop-1')).toBeLessThan(events.indexOf('sso:suppressed=true'));
    expect(io.cleanupStaleEntryTabs).toHaveBeenCalledWith(profile.id, 'tab-sso-picker');
    expect(io.readShopeeCookie).not.toHaveBeenCalled();
    expect(io.openTab).not.toHaveBeenCalled();
    expect(io.runSubaccountSso).toHaveBeenCalledTimes(1);
  });

  it('enters /portal/shop directly when subaccount has SPC_CDS or SPC_EC cookie and tab stays valid', async () => {
    const profile = makeProfile({ loginType: 'subaccount' });
    const { io } = makeIo({
      readShopeeCookie: vi.fn(async (_pk, name) => (name === 'SPC_EC' ? 'cookie-ec' : null)),
      getTabUrl: vi.fn(() => PORTAL_SHOP_URL)
    });

    const res = await ensureShopListTab(profile, io, { settleDelayMs: 250 });

    expect(res).toEqual({
      ok: true,
      tabId: 'tab-new',
      message: 'Đã vào thẳng danh sách shop (/portal/shop).'
    });
    expect(io.openTab).toHaveBeenCalledWith(profile, PORTAL_SHOP_URL, 'picker');
    expect(io.sleep).toHaveBeenCalledWith(250, undefined);
    expect(io.runSubaccountSso).not.toHaveBeenCalled();
    expect(io.closeTab).not.toHaveBeenCalled();
    expect(io.cleanupStaleEntryTabs).toHaveBeenCalledWith(profile.id, 'tab-new');
    expect(io.onLog).toHaveBeenCalledWith('success', 'picker', expect.stringContaining('phiên sẵn có'));
  });

  it('suppresses login attention, closes redirected tab, and runs SSO when cookie probe hits /login', async () => {
    const profile = makeProfile({ loginType: 'subaccount' });
    const { io, events, getSuppressedDepth } = makeIo({
      readShopeeCookie: vi.fn(async (_pk, name) => (name === 'SPC_CDS' ? 'stale-cds' : null)),
      getTabUrl: vi.fn(() => 'https://banhang.shopee.vn/account/signin?next=%2Fportal%2Fshop')
    });

    const res = await ensureShopListTab(profile, io);

    expect(res).toEqual({
      ok: true,
      tabId: 'tab-sso-picker',
      message: 'Đã vào /portal/shop thành công.'
    });
    expect(io.closeTab).toHaveBeenCalledWith('tab-new');
    expect(io.runSubaccountSso).toHaveBeenCalledTimes(1);
    expect(events).toContain('suppress:enter');
    expect(events).toContain('close:tab-new');
    expect(events).toContain('sso:suppressed=true');
    expect(io.cleanupStaleEntryTabs).toHaveBeenCalledWith(profile.id, 'tab-sso-picker');
    expect(getSuppressedDepth()).toBe(0);
  });

  it('runs Subaccount SSO directly when no Seller Centre cookies are present', async () => {
    const profile = makeProfile({ loginType: 'subaccount' });
    const { io } = makeIo({
      readShopeeCookie: vi.fn(async () => null)
    });

    const res = await ensureShopListTab(profile, io);

    expect(res).toEqual({
      ok: true,
      tabId: 'tab-sso-picker',
      message: 'Đã vào /portal/shop thành công.'
    });
    expect(io.openTab).not.toHaveBeenCalled();
    expect(io.runSubaccountSso).toHaveBeenCalledWith(profile, undefined);
    expect(io.withLoginAttentionSuppressed).toHaveBeenCalledTimes(1);
    expect(io.cleanupStaleEntryTabs).toHaveBeenCalledWith(profile.id, 'tab-sso-picker');
  });

  it('propagates needsHuman: true and tabId when Subaccount SSO requires login', async () => {
    const profile = makeProfile({ loginType: 'subaccount' });
    const { io } = makeIo({
      runSubaccountSso: vi.fn(async () => ({
        ok: false,
        needsHuman: true,
        tabId: 'sub-login-tab',
        message: 'Tab Subaccount đang ở màn đăng nhập'
      }))
    });

    const res = await ensureShopListTab(profile, io);

    expect(res).toEqual({
      ok: false,
      needsHuman: true,
      tabId: 'sub-login-tab',
      message: 'Tab Subaccount đang ở màn đăng nhập'
    });
    expect(io.cleanupStaleEntryTabs).not.toHaveBeenCalled();
  });

  it('opens SELLER_HOME_URL directly for direct profiles without cookie checks or Subaccount SSO', async () => {
    const profile = makeProfile({ loginType: 'direct' });
    const { io } = makeIo({
      getTabUrl: vi.fn(() => SELLER_HOME_URL)
    });

    const res = await ensureShopListTab(profile, io);

    expect(res).toEqual({
      ok: true,
      tabId: 'tab-new',
      message: 'Đã mở Kênh Người bán (banhang.shopee.vn).'
    });
    expect(io.openTab).toHaveBeenCalledWith(profile, SELLER_HOME_URL, 'general');
    expect(io.waitForTabFinishLoad).toHaveBeenCalledWith('tab-new', 25_000, undefined);
    expect(io.navigateTab).not.toHaveBeenCalled();
    expect(io.cleanupStaleEntryTabs).toHaveBeenCalledWith(profile.id, 'tab-new');
    expect(io.readShopeeCookie).not.toHaveBeenCalled();
    expect(io.runSubaccountSso).not.toHaveBeenCalled();
  });

  it('redirects direct profile from /404 to SELLER_HOME_URL after opening tab', async () => {
    const profile = makeProfile({ loginType: 'direct' });
    const getTabUrl = vi
      .fn<() => string>()
      .mockReturnValueOnce('https://banhang.shopee.vn/404')
      .mockReturnValueOnce(SELLER_HOME_URL);
    const { io } = makeIo({ getTabUrl });

    const res = await ensureShopListTab(profile, io);

    expect(res).toEqual({
      ok: true,
      tabId: 'tab-new',
      message: 'Đã mở Kênh Người bán (banhang.shopee.vn).'
    });
    expect(io.navigateTab).toHaveBeenCalledWith('tab-new', SELLER_HOME_URL);
    expect(io.waitForTabFinishLoad).toHaveBeenCalledWith('tab-new', 20_000, undefined);
    expect(io.cleanupStaleEntryTabs).toHaveBeenCalledWith(profile.id, 'tab-new');
  });

  it('redirects direct profile from /portal/shop to SELLER_HOME_URL after opening tab', async () => {
    const profile = makeProfile({ loginType: 'direct' });
    const getTabUrl = vi
      .fn<() => string>()
      .mockReturnValueOnce(PORTAL_SHOP_URL)
      .mockReturnValueOnce(SELLER_HOME_URL);
    const { io } = makeIo({ getTabUrl });

    const res = await ensureShopListTab(profile, io);

    expect(res).toEqual({
      ok: true,
      tabId: 'tab-new',
      message: 'Đã mở Kênh Người bán (banhang.shopee.vn).'
    });
    expect(io.navigateTab).toHaveBeenCalledWith('tab-new', SELLER_HOME_URL);
    expect(io.waitForTabFinishLoad).toHaveBeenCalledWith('tab-new', 20_000, undefined);
    expect(io.cleanupStaleEntryTabs).toHaveBeenCalledWith(profile.id, 'tab-new');
  });

  it('returns needsHuman: true for direct profile hitting /login after opening tab', async () => {
    const profile = makeProfile({ loginType: 'direct' });
    const { io } = makeIo({
      getTabUrl: vi.fn(() => 'https://banhang.shopee.vn/account/signin')
    });

    const res = await ensureShopListTab(profile, io);

    expect(res).toEqual({
      ok: false,
      needsHuman: true,
      tabId: 'tab-new',
      message: 'Phiên Kênh Người bán yêu cầu đăng nhập — hãy đăng nhập trực tiếp.'
    });
    expect(io.activateTab).toHaveBeenCalledWith('tab-new');
    expect(io.cleanupStaleEntryTabs).not.toHaveBeenCalled();
  });

  it('returns needsHuman: true for direct profile hitting /verify after opening tab', async () => {
    const profile = makeProfile({ loginType: 'direct' });
    const { io } = makeIo({
      getTabUrl: vi.fn(() => 'https://banhang.shopee.vn/verify/captcha?id=1')
    });

    const res = await ensureShopListTab(profile, io);

    expect(res).toEqual({
      ok: false,
      needsHuman: true,
      tabId: 'tab-new',
      message: 'Phát hiện trang xác minh (/verify) — đã chuyển tab để bạn hoàn tất trực tiếp.'
    });
    expect(io.activateTab).toHaveBeenCalledWith('tab-new');
    expect(io.cleanupStaleEntryTabs).not.toHaveBeenCalled();
  });

  it('redirects existing direct banhang tab from /404 to SELLER_HOME_URL', async () => {
    const profile = makeProfile({ loginType: 'direct' });
    const { io } = makeIo({
      findValidBanhangTab: vi.fn(() => ({
        id: 'direct-404',
        url: 'https://banhang.shopee.vn/404'
      })),
      getTabUrl: vi.fn(() => SELLER_HOME_URL)
    });

    const res = await ensureShopListTab(profile, io);

    expect(res).toEqual({
      ok: true,
      tabId: 'direct-404',
      message: 'Đã mở Kênh Người bán (banhang.shopee.vn).'
    });
    expect(io.activateTab).toHaveBeenCalledWith('direct-404');
    expect(io.navigateTab).toHaveBeenCalledWith('direct-404', SELLER_HOME_URL);
    expect(io.waitForTabFinishLoad).toHaveBeenCalledWith('direct-404', 20_000, undefined);
    expect(io.cleanupStaleEntryTabs).toHaveBeenCalledWith(profile.id, 'direct-404');
  });

  it('redirects existing direct banhang tab from /portal/shop to SELLER_HOME_URL', async () => {
    const profile = makeProfile({ loginType: 'direct' });
    const { io } = makeIo({
      findValidBanhangTab: vi.fn(() => ({
        id: 'direct-picker',
        url: PORTAL_SHOP_URL
      })),
      getTabUrl: vi.fn(() => SELLER_HOME_URL)
    });

    const res = await ensureShopListTab(profile, io);

    expect(res).toEqual({
      ok: true,
      tabId: 'direct-picker',
      message: 'Đã mở Kênh Người bán (banhang.shopee.vn).'
    });
    expect(io.activateTab).toHaveBeenCalledWith('direct-picker');
    expect(io.navigateTab).toHaveBeenCalledWith('direct-picker', SELLER_HOME_URL);
    expect(io.waitForTabFinishLoad).toHaveBeenCalledWith('direct-picker', 20_000, undefined);
    expect(io.cleanupStaleEntryTabs).toHaveBeenCalledWith(profile.id, 'direct-picker');
  });

  it('activates existing direct banhang tab on home or product list without navigating to /portal/shop', async () => {
    const profile = makeProfile({ loginType: 'direct' });
    const { io } = makeIo({
      findValidBanhangTab: vi.fn(() => ({
        id: 'direct-prod',
        url: 'https://banhang.shopee.vn/portal/product/list/all'
      })),
      getTabUrl: vi.fn(() => 'https://banhang.shopee.vn/portal/product/list/all')
    });

    const res = await ensureShopListTab(profile, io);

    expect(res).toEqual({
      ok: true,
      tabId: 'direct-prod',
      message: 'Đã mở Kênh Người bán (banhang.shopee.vn).'
    });
    expect(io.activateTab).toHaveBeenCalledWith('direct-prod');
    expect(io.navigateTab).not.toHaveBeenCalled();
    expect(io.openTab).not.toHaveBeenCalled();
    expect(io.cleanupStaleEntryTabs).toHaveBeenCalledWith(profile.id, 'direct-prod');
  });

  it('activates tab and returns needsHuman: true on /verify during cookie probe without closing or running SSO', async () => {
    const profile = makeProfile({ loginType: 'subaccount' });
    const { io } = makeIo({
      readShopeeCookie: vi.fn(async (_pk, name) => (name === 'SPC_CDS' ? 'cds' : null)),
      getTabUrl: vi.fn(() => 'https://banhang.shopee.vn/verify/captcha?anti_bot_tracking_id=1')
    });

    const res = await ensureShopListTab(profile, io);

    expect(res).toEqual({
      ok: false,
      needsHuman: true,
      tabId: 'tab-new',
      message: 'Phát hiện trang xác minh (/verify) — hãy hoàn tất trực tiếp.'
    });
    expect(io.activateTab).toHaveBeenCalledWith('tab-new');
    expect(io.closeTab).not.toHaveBeenCalled();
    expect(io.cleanupStaleEntryTabs).not.toHaveBeenCalled();
    expect(io.runSubaccountSso).not.toHaveBeenCalled();
  });
});

describe('SubaccountAutoSsoCoordinator', () => {
  it('triggers SSO once and clears pending when Subaccount settles on /account without login form', async () => {
    const coord = new SubaccountAutoSsoCoordinator();
    const deps = makeAutoSsoDeps();
    coord.markPending(10);

    const triggered = await coord.handleSubaccountSettled(
      10,
      'sub-tab-1',
      'https://subaccount.shopee.com/account',
      deps
    );

    expect(triggered).toBe(true);
    expect(deps.triggerSsoToShopList).toHaveBeenCalledTimes(1);
    expect(deps.triggerSsoToShopList).toHaveBeenCalledWith(10, 'sub-tab-1');
    expect(coord.isPending(10)).toBe(false);

    const second = await coord.handleSubaccountSettled(
      10,
      'sub-tab-1',
      'https://subaccount.shopee.com/account',
      deps
    );
    expect(second).toBe(false);
    expect(deps.triggerSsoToShopList).toHaveBeenCalledTimes(1);
  });

  it('does not trigger SSO and keeps pending when login form is still visible', async () => {
    const coord = new SubaccountAutoSsoCoordinator();
    const deps = makeAutoSsoDeps({
      isLoginFormVisible: vi.fn(async () => true)
    });
    coord.markPending(10);

    const triggered = await coord.handleSubaccountSettled(
      10,
      'sub-tab-1',
      'https://subaccount.shopee.com/account',
      deps
    );

    expect(triggered).toBe(false);
    expect(deps.triggerSsoToShopList).not.toHaveBeenCalled();
    expect(coord.isPending(10)).toBe(true);
  });

  it('ignores /login, /verify, and non-Subaccount URLs', async () => {
    const coord = new SubaccountAutoSsoCoordinator();
    const deps = makeAutoSsoDeps();
    coord.markPending(10);

    for (const url of [
      'https://subaccount.shopee.com/login/',
      'https://subaccount.shopee.com/verify/captcha',
      'https://banhang.shopee.vn/portal/shop',
      'https://example.com/account'
    ]) {
      const triggered = await coord.handleSubaccountSettled(10, 'tab-1', url, deps);
      expect(triggered).toBe(false);
    }

    expect(deps.isLoginFormVisible).not.toHaveBeenCalled();
    expect(deps.triggerSsoToShopList).not.toHaveBeenCalled();
    expect(coord.isPending(10)).toBe(true);
  });

  it('skips without clearing pending when another flow is running', async () => {
    const coord = new SubaccountAutoSsoCoordinator();
    const deps = makeAutoSsoDeps({
      isFlowRunning: vi.fn(() => true)
    });
    coord.markPending(10);

    const triggered = await coord.handleSubaccountSettled(
      10,
      'sub-tab-1',
      'https://subaccount.shopee.com/account',
      deps
    );

    expect(triggered).toBe(false);
    expect(deps.isLoginFormVisible).not.toHaveBeenCalled();
    expect(deps.triggerSsoToShopList).not.toHaveBeenCalled();
    expect(coord.isPending(10)).toBe(true);
  });

  it('re-arms pending when triggerSsoToShopList returns needsHuman: true', async () => {
    const coord = new SubaccountAutoSsoCoordinator();
    const deps = makeAutoSsoDeps({
      triggerSsoToShopList: vi.fn(async () => ({
        ok: false,
        needsHuman: true,
        tabId: 'sub-tab-1',
        message: 'Cần đăng nhập thủ công'
      }))
    });
    coord.markPending(10);

    const triggered = await coord.handleSubaccountSettled(
      10,
      'sub-tab-1',
      'https://subaccount.shopee.com/account',
      deps
    );

    expect(triggered).toBe(true);
    expect(coord.isPending(10)).toBe(true);
  });

  it('clears pending on clearPending and clearAllPending', async () => {
    const coord = new SubaccountAutoSsoCoordinator();
    const deps = makeAutoSsoDeps();
    coord.markPending(1);
    coord.markPending(2);
    coord.markPending(3);

    coord.clearPending(1);
    expect(coord.isPending(1)).toBe(false);
    expect(coord.isPending(2)).toBe(true);

    coord.clearAllPending();
    expect(coord.isPending(2)).toBe(false);
    expect(coord.isPending(3)).toBe(false);

    const triggered = await coord.handleSubaccountSettled(
      2,
      'sub-tab-2',
      'https://subaccount.shopee.com/account',
      deps
    );
    expect(triggered).toBe(false);
    expect(deps.triggerSsoToShopList).not.toHaveBeenCalled();
  });

  it('deduplicates concurrent handleSubaccountSettled calls for the same profile while in-flight', async () => {
    const coord = new SubaccountAutoSsoCoordinator();
    let resolveLoginCheck!: (val: boolean) => void;
    const deps = makeAutoSsoDeps({
      isLoginFormVisible: vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            resolveLoginCheck = resolve;
          })
      )
    });
    coord.markPending(10);

    const p1 = coord.handleSubaccountSettled(10, 'sub-tab-1', 'https://subaccount.shopee.com/account', deps);
    const p2 = coord.handleSubaccountSettled(10, 'sub-tab-1', 'https://subaccount.shopee.com/account', deps);

    expect(await p2).toBe(false);
    resolveLoginCheck(false);
    expect(await p1).toBe(true);
    expect(deps.isLoginFormVisible).toHaveBeenCalledTimes(1);
    expect(deps.triggerSsoToShopList).toHaveBeenCalledTimes(1);
  });

  it('isolates pending SSO state per module lane', async () => {
    const coord = new SubaccountAutoSsoCoordinator();
    const deps = makeAutoSsoDeps();
    coord.markPending(7, 'orders');

    expect(coord.isPending(7, 'orders')).toBe(true);
    expect(coord.isPending(7, 'marketing')).toBe(false);

    const mktTriggered = await coord.handleSubaccountSettled(
      7,
      'sub-mkt-7',
      'https://subaccount.shopee.com/account',
      deps,
      'marketing'
    );
    expect(mktTriggered).toBe(false);
    expect(deps.triggerSsoToShopList).not.toHaveBeenCalled();
    expect(coord.isPending(7, 'orders')).toBe(true);

    const ordersTriggered = await coord.handleSubaccountSettled(
      7,
      'sub-ord-7',
      'https://subaccount.shopee.com/account',
      deps,
      'orders'
    );
    expect(ordersTriggered).toBe(true);
    expect(deps.triggerSsoToShopList).toHaveBeenCalledTimes(1);
    expect(deps.triggerSsoToShopList).toHaveBeenCalledWith(7, 'sub-ord-7');
    expect(coord.isPending(7, 'orders')).toBe(false);

    // clearPending without lane clears all lanes for that profile
    coord.markPending(7, 'xem');
    coord.markPending(7, 'marketing');
    coord.clearPending(7);
    expect(coord.isPending(7, 'xem')).toBe(false);
    expect(coord.isPending(7, 'marketing')).toBe(false);
  });
});

describe('openAndOptionallyReadShopList', () => {
  it('invokes io.readShopList and returns its result when autoReadShopList is true on subaccount profile', async () => {
    const profile = makeProfile({ loginType: 'subaccount' });
    const signal = new AbortController().signal;
    const readShopList = vi.fn(async (): Promise<FlowActionResult> => ({
      ok: true,
      tabId: 'picker-1',
      message: 'Đã đồng bộ 5 shop.'
    }));
    const { io } = makeIo({
      findValidPickerTab: vi.fn(() => ({ id: 'picker-1', url: PORTAL_SHOP_URL })),
      readShopList
    });

    const res = await openAndOptionallyReadShopList(profile, io, {
      signal,
      autoReadShopList: true
    });

    expect(readShopList).toHaveBeenCalledTimes(1);
    expect(readShopList).toHaveBeenCalledWith(profile, 'picker-1', signal);
    expect(res).toEqual({
      ok: true,
      tabId: 'picker-1',
      needsHuman: undefined,
      message: 'Đã đồng bộ 5 shop.'
    });
  });

  it('does not invoke io.readShopList for direct profiles even when autoReadShopList is true', async () => {
    const profile = makeProfile({ loginType: 'direct' });
    const readShopList = vi.fn(async (): Promise<FlowActionResult> => ({
      ok: true,
      message: 'should not run'
    }));
    const { io } = makeIo({
      readShopList,
      getTabUrl: vi.fn(() => SELLER_HOME_URL)
    });

    const res = await openAndOptionallyReadShopList(profile, io, {
      autoReadShopList: true
    });

    expect(readShopList).not.toHaveBeenCalled();
    expect(res).toEqual({
      ok: true,
      tabId: 'tab-new',
      message: 'Đã mở Kênh Người bán (banhang.shopee.vn).'
    });
  });

  it('invokes io.readDirectShop for direct profiles and returns its message when ok', async () => {
    const profile = makeProfile({ loginType: 'direct' });
    const readDirectShop = vi.fn(async (): Promise<FlowActionResult> => ({
      ok: true,
      tabId: 'tab-new',
      message: 'Đã mở Kênh Người bán & nhận diện shop MyShop (#12345).'
    }));
    const { io } = makeIo({
      readDirectShop,
      getTabUrl: vi.fn(() => SELLER_HOME_URL)
    });

    const res = await openAndOptionallyReadShopList(profile, io);

    expect(readDirectShop).toHaveBeenCalledWith(profile, 'tab-new', undefined);
    expect(res).toEqual({
      ok: true,
      tabId: 'tab-new',
      message: 'Đã mở Kênh Người bán & nhận diện shop MyShop (#12345).'
    });
  });

  it('falls back to entry when io.readDirectShop returns ok: false', async () => {
    const profile = makeProfile({ loginType: 'direct' });
    const readDirectShop = vi.fn(async (): Promise<FlowActionResult> => ({
      ok: false,
      message: 'Chưa đăng nhập Kênh Người bán.'
    }));
    const { io } = makeIo({
      readDirectShop,
      getTabUrl: vi.fn(() => SELLER_HOME_URL)
    });

    const res = await openAndOptionallyReadShopList(profile, io);

    expect(readDirectShop).toHaveBeenCalledWith(profile, 'tab-new', undefined);
    expect(res).toEqual({
      ok: true,
      tabId: 'tab-new',
      message: 'Đã mở Kênh Người bán (banhang.shopee.vn).'
    });
  });

  it('never invokes io.readDirectShop for subaccount profiles', async () => {
    const profile = makeProfile({ loginType: 'subaccount' });
    const readDirectShop = vi.fn(async (): Promise<FlowActionResult> => ({
      ok: true,
      message: 'should not run'
    }));
    const { io } = makeIo({
      findValidPickerTab: vi.fn(() => ({ id: 'picker-1', url: PORTAL_SHOP_URL })),
      readDirectShop
    });

    const res = await openAndOptionallyReadShopList(profile, io, { autoReadShopList: false });

    expect(readDirectShop).not.toHaveBeenCalled();
    expect(res).toEqual({
      ok: true,
      tabId: 'picker-1',
      message: 'Đã mở tab danh sách shop (/portal/shop).'
    });
  });

  it('does not invoke io.readShopList when autoReadShopList is false', async () => {
    const profile = makeProfile({ loginType: 'subaccount' });
    const readShopList = vi.fn(async (): Promise<FlowActionResult> => ({
      ok: true,
      message: 'should not run'
    }));
    const { io } = makeIo({
      findValidPickerTab: vi.fn(() => ({ id: 'picker-1', url: PORTAL_SHOP_URL })),
      readShopList
    });

    const res = await openAndOptionallyReadShopList(profile, io, {
      autoReadShopList: false
    });

    expect(readShopList).not.toHaveBeenCalled();
    expect(res).toEqual({
      ok: true,
      tabId: 'picker-1',
      message: 'Đã mở tab danh sách shop (/portal/shop).'
    });
  });

  it('does not invoke io.readShopList and preserves needsHuman when ensureShopListTab needs human', async () => {
    const profile = makeProfile({ loginType: 'subaccount' });
    const readShopList = vi.fn(async (): Promise<FlowActionResult> => ({
      ok: true,
      message: 'should not run'
    }));
    const { io } = makeIo({
      runSubaccountSso: vi.fn(async () => ({
        ok: false,
        needsHuman: true,
        tabId: 'sub-login-tab',
        message: 'Tab Subaccount đang ở màn đăng nhập'
      })),
      readShopList
    });

    const res = await openAndOptionallyReadShopList(profile, io, {
      autoReadShopList: true
    });

    expect(readShopList).not.toHaveBeenCalled();
    expect(res).toEqual({
      ok: false,
      needsHuman: true,
      tabId: 'sub-login-tab',
      message: 'Tab Subaccount đang ở màn đăng nhập'
    });
  });

  it('propagates needsHuman and tabId when io.readShopList requires human verification', async () => {
    const profile = makeProfile({ loginType: 'subaccount' });
    const readShopList = vi.fn(async (): Promise<FlowActionResult> => ({
      ok: false,
      needsHuman: true,
      message: 'Phát hiện trang xác minh (/verify) khi đọc danh sách shop.'
    }));
    const { io } = makeIo({
      findValidPickerTab: vi.fn(() => ({ id: 'picker-verify', url: PORTAL_SHOP_URL })),
      readShopList
    });

    const res = await openAndOptionallyReadShopList(profile, io, {
      autoReadShopList: true
    });

    expect(readShopList).toHaveBeenCalledWith(profile, 'picker-verify', undefined);
    expect(res).toEqual({
      ok: false,
      needsHuman: true,
      tabId: 'picker-verify',
      message: 'Phát hiện trang xác minh (/verify) khi đọc danh sách shop.'
    });
  });
});

describe('isBanhang404OrPickerUrl & getSellerReturnUrl', () => {
  it('detects banhang 404 and picker URLs accurately', () => {
    expect(isBanhang404OrPickerUrl('https://banhang.shopee.vn/404')).toBe(true);
    expect(isBanhang404OrPickerUrl('https://banhang.shopee.vn/404/x')).toBe(true);
    expect(isBanhang404OrPickerUrl('https://banhang.shopee.vn/portal/404')).toBe(true);
    expect(isBanhang404OrPickerUrl('https://banhang.shopee.vn/portal/shop')).toBe(true);

    expect(isBanhang404OrPickerUrl('https://banhang.shopee.vn/')).toBe(false);
    expect(isBanhang404OrPickerUrl('https://banhang.shopee.vn/portal/sale/order')).toBe(false);
    expect(isBanhang404OrPickerUrl('https://banhang.shopee.vn/portal/shop?cnsc_shop_id=123')).toBe(false);
  });

  it('returns /portal/shop for subaccount and seller home for direct or undefined', () => {
    expect(getSellerReturnUrl('subaccount')).toBe(PORTAL_SHOP_URL);
    expect(getSellerReturnUrl('direct')).toBe(SELLER_HOME_URL);
    expect(getSellerReturnUrl(undefined)).toBe(SELLER_HOME_URL);
  });
});

describe('shop-picker-flow direct account guards', () => {
  beforeEach(() => {
    mockReadShopInfoOnly.mockReset();
  });

  function makePickerDeps(initialUrl: string) {
    let curUrl = initialUrl;
    const wc = {
      getURL: vi.fn(() => curUrl),
      loadURL: vi.fn(async (nextUrl: string) => {
        curUrl = nextUrl;
      }),
      isDestroyed: vi.fn(() => false),
      isLoading: vi.fn(() => false)
    };
    const deps = {
      sidecar: {
        upsertShopsFromPicker: vi.fn(async () => undefined),
        updateShopInfo: vi.fn(async () => undefined)
      },
      sessionManager: {},
      tabManager: {
        getWebContents: vi.fn(() => wc),
        waitForTabFinishLoad: vi.fn(async () => undefined),
        activateTab: vi.fn()
      },
      onLog: vi.fn(),
      onShopsChanged: vi.fn()
    } as unknown as ShopPickerFlowDeps;
    return { deps, wc };
  }

  it('openShopFromPicker redirects direct profile from /404 and /portal/shop to SELLER_HOME_URL', async () => {
    const profile = makeProfile({ loginType: 'direct' });
    for (const badUrl of ['https://banhang.shopee.vn/404', PORTAL_SHOP_URL]) {
      const { deps, wc } = makePickerDeps(badUrl);
      const res = await openShopFromPicker(deps, profile, 'direct-tab', '12345');

      expect(res).toEqual({
        ok: true,
        tabId: 'direct-tab',
        sameTab: true,
        message: 'Đã mở Kênh Người bán (tài khoản trực tiếp).'
      });
      expect(wc.loadURL).toHaveBeenCalledTimes(1);
      expect(wc.loadURL).toHaveBeenCalledWith(SELLER_HOME_URL);
      expect(wc.loadURL).not.toHaveBeenCalledWith(PORTAL_SHOP_URL);
      expect(deps.tabManager.waitForTabFinishLoad).toHaveBeenCalledWith('direct-tab', 25_000, undefined);
      expect(deps.tabManager.activateTab).toHaveBeenCalledWith('direct-tab');
    }
  });

  it('openShopFromPicker keeps direct profile on valid SELLER_HOME_URL without loading /portal/shop', async () => {
    const profile = makeProfile({ loginType: 'direct' });
    const { deps, wc } = makePickerDeps(SELLER_HOME_URL);

    const res = await openShopFromPicker(deps, profile, 'direct-tab', '12345', undefined, {
      background: true
    });

    expect(res).toEqual({
      ok: true,
      tabId: 'direct-tab',
      sameTab: true,
      message: 'Đã mở Kênh Người bán (tài khoản trực tiếp).'
    });
    expect(wc.loadURL).not.toHaveBeenCalled();
    expect(deps.tabManager.activateTab).not.toHaveBeenCalled();
  });

  it('readShopListFromPicker redirects direct profile from /portal/shop or /404 to SELLER_HOME_URL and saves shop info', async () => {
    const profile = makeProfile({ loginType: 'direct', name: 'Direct Profile' });
    mockReadShopInfoOnly.mockResolvedValue({
      ok: true,
      shopId: 998877,
      shopName: 'Shop Truc Tiep'
    });

    for (const badUrl of ['https://banhang.shopee.vn/portal/404', PORTAL_SHOP_URL]) {
      const { deps, wc } = makePickerDeps(badUrl);
      const res = await readShopListFromPicker(deps, profile, 'direct-tab');

      expect(res).toEqual({
        ok: true,
        tabId: 'direct-tab',
        shopCount: 1,
        complete: true,
        message: 'Đã nhận diện shop trực tiếp Shop Truc Tiep (#998877).'
      });
      expect(wc.loadURL).toHaveBeenCalledTimes(1);
      expect(wc.loadURL).toHaveBeenCalledWith(SELLER_HOME_URL);
      expect(wc.loadURL).not.toHaveBeenCalledWith(PORTAL_SHOP_URL);
      expect(deps.sidecar.upsertShopsFromPicker).toHaveBeenCalledWith(
        profile.id,
        [{ rowKey: '998877', name: 'Shop Truc Tiep', login: 'Direct Profile' }],
        true
      );
      expect(deps.sidecar.updateShopInfo).toHaveBeenCalledWith({
        profileId: profile.id,
        rowKey: '998877',
        shopId: 998877,
        shopName: 'Shop Truc Tiep'
      });
      expect(deps.onShopsChanged).toHaveBeenCalledWith(profile.id);
    }
  });

  it('gotoSellerCentreFromSubaccount redirects direct profile from /404 or /portal/shop to SELLER_HOME_URL', async () => {
    const profile = makeProfile({ loginType: 'direct' });
    for (const badUrl of ['https://banhang.shopee.vn/404', PORTAL_SHOP_URL]) {
      const { deps, wc } = makePickerDeps(badUrl);
      const res = await gotoSellerCentreFromSubaccount(deps, profile, 'direct-tab');

      expect(res).toEqual({
        ok: true,
        tabId: 'direct-tab',
        message: 'Đã mở Kênh Người bán (banhang.shopee.vn).'
      });
      expect(wc.loadURL).toHaveBeenCalledTimes(1);
      expect(wc.loadURL).toHaveBeenCalledWith(SELLER_HOME_URL);
      expect(wc.loadURL).not.toHaveBeenCalledWith(PORTAL_SHOP_URL);
      expect(deps.tabManager.activateTab).toHaveBeenCalledWith('direct-tab');
    }
  });
});

describe('seller auto-login integration', () => {
  function makeSubaccountPickerDeps(opts: {
    initialUrl: string;
    autoLoginOutcome?: 'logged_in' | 'skipped_no_password' | 'needs_verify_code';
    loginFormChecks?: () => boolean;
    execResults?: (fnName: string) => unknown;
  }) {
    let curUrl = opts.initialUrl;
    const wc = {
      id: 99,
      getURL: vi.fn(() => curUrl),
      loadURL: vi.fn(async (nextUrl: string) => {
        curUrl = nextUrl;
      }),
      isDestroyed: vi.fn(() => false),
      isLoading: vi.fn(() => false),
      debugger: {
        isAttached: vi.fn(() => false),
        attach: vi.fn(),
        detach: vi.fn(),
        on: vi.fn(),
        sendCommand: vi.fn(async () => ({}))
      },
      once: vi.fn(),
      executeJavaScript: vi.fn(async (script: string) => {
        if (script.includes('pageProbeSellerLoginState')) {
          const isLogin = opts.loginFormChecks ? opts.loginFormChecks() : curUrl.includes('/login');
          return {
            hasForm: isLogin,
            userRect: isLogin ? { x: 10, y: 10, width: 100, height: 30 } : null,
            passRect: isLogin ? { x: 10, y: 50, width: 100, height: 30 } : null,
            submitRect: isLogin ? { x: 10, y: 90, width: 100, height: 30 } : null,
            submitDisabled: false,
            hasVerifyCodeInput: curUrl.includes('/verify/email'),
            hasVerifyCodeText: false,
            hasCaptchaWidget: false,
            alertText: ''
          };
        }
        if (script.includes('pageIsLoginForm')) {
          return opts.loginFormChecks ? opts.loginFormChecks() : curUrl.includes('/login');
        }
        if (script.includes('pageLocateByText')) {
          return { x: 50, y: 50 };
        }
        if (script.includes('pageShopRowCount')) {
          return curUrl.includes('/portal/shop') ? 2 : 0;
        }
        return opts.execResults ? opts.execResults(script) : null;
      })
    };

    const setTabAttention = vi.fn();
    const watchTabForVerifyCode = vi.fn();
    const onNeedsHumanAttention = vi.fn();
    const autoLoginOnTab = vi.fn(async () => {
      const outcome = opts.autoLoginOutcome ?? 'logged_in';
      if (outcome === 'logged_in') {
        curUrl = 'https://subaccount.shopee.com/account';
        return { outcome: 'logged_in' as const, message: 'OK' };
      }
      if (outcome === 'needs_verify_code') {
        curUrl = 'https://subaccount.shopee.com/verify/email';
        return {
          outcome: 'needs_verify_code' as const,
          openedHotmail: true,
          message: 'Đã tự đăng nhập — Shopee yêu cầu mã xác minh.'
        };
      }
      return {
        outcome: 'skipped_no_password' as const,
        message: 'Không có mật khẩu Shopee trong app — bỏ qua tự động đăng nhập.'
      };
    });

    const newWc = {
      ...wc,
      getURL: vi.fn(() => PORTAL_SHOP_URL),
      executeJavaScript: vi.fn(async (script: string) => {
        if (script.includes('pageShopRowCount')) return 2;
        return null;
      })
    };

    const deps = {
      sidecar: {},
      sessionManager: {},
      tabManager: {
        getWebContents: vi.fn((tid: string) => (tid === 'banhang-sso-tab' ? newWc : wc)),
        getTab: vi.fn((tid: string) => ({ state: { id: tid, url: curUrl } })),
        getTabIdsForProfile: vi.fn(() => new Set(['sub-tab'])),
        waitForNewBanhangTab: vi.fn(async () => ({ tabId: 'banhang-sso-tab' })),
        waitForTabFinishLoad: vi.fn(async () => undefined),
        activateTab: vi.fn(),
        setTabAttention,
        closeTab: vi.fn(),
        closeSubaccountAndLoginTabs: vi.fn()
      },
      autoLoginOnTab,
      openHotmailForProfile: vi.fn(async () => true),
      watchTabForVerifyCode,
      onNeedsHumanAttention,
      onLog: vi.fn(),
      onShopsChanged: vi.fn()
    } as unknown as ShopPickerFlowDeps;

    return {
      deps,
      autoLoginOnTab,
      setTabAttention,
      watchTabForVerifyCode,
      onNeedsHumanAttention,
      setUrl: (u: string) => { curUrl = u; }
    };
  }

  it('gotoSellerCentreFromSubaccount runs autoLoginOnTab and continues SSO to /portal/shop when logged_in', async () => {
    const profile = makeProfile({ loginType: 'subaccount', password: 'secret' });
    const { deps, autoLoginOnTab } = makeSubaccountPickerDeps({
      initialUrl: 'https://subaccount.shopee.com/login',
      autoLoginOutcome: 'logged_in'
    });

    const res = await gotoSellerCentreFromSubaccount(deps, profile, 'sub-tab');

    expect(autoLoginOnTab).toHaveBeenCalledTimes(1);
    expect(res).toEqual({
      ok: true,
      tabId: 'banhang-sso-tab',
      message: 'Đã vào /portal/shop thành công.'
    });
  });

  it('gotoSellerCentreFromSubaccount does not loop autoLoginOnTab if login still persists', async () => {
    const profile = makeProfile({ loginType: 'subaccount', password: 'secret' });
    const { deps, autoLoginOnTab, setTabAttention, watchTabForVerifyCode } = makeSubaccountPickerDeps({
      initialUrl: 'https://subaccount.shopee.com/login',
      autoLoginOutcome: 'logged_in',
      loginFormChecks: () => true
    });

    const res = await gotoSellerCentreFromSubaccount(deps, profile, 'sub-tab');

    expect(autoLoginOnTab).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(false);
    expect(res.needsHuman).toBe(true);
    expect(setTabAttention).toHaveBeenCalledWith('sub-tab', 'login');
    expect(watchTabForVerifyCode).toHaveBeenCalledWith(profile, 'sub-tab');
  });

  it('gotoSellerCentreFromSubaccount stops with needsHuman on skipped_no_password and needs_verify_code', async () => {
    const profileNoPass = makeProfile({ loginType: 'subaccount', password: '' });
    const skipCase = makeSubaccountPickerDeps({
      initialUrl: 'https://subaccount.shopee.com/login',
      autoLoginOutcome: 'skipped_no_password'
    });
    const skipRes = await gotoSellerCentreFromSubaccount(skipCase.deps, profileNoPass, 'sub-tab');
    expect(skipRes).toMatchObject({ ok: false, needsHuman: true, tabId: 'sub-tab' });
    expect(skipCase.setTabAttention).toHaveBeenCalledWith('sub-tab', 'login');

    const profileWithPass = makeProfile({ loginType: 'subaccount', password: 'secret' });
    const verifyCase = makeSubaccountPickerDeps({
      initialUrl: 'https://subaccount.shopee.com/login',
      autoLoginOutcome: 'needs_verify_code'
    });
    const verifyRes = await gotoSellerCentreFromSubaccount(verifyCase.deps, profileWithPass, 'sub-tab');
    expect(verifyRes).toMatchObject({ ok: false, needsHuman: true, tabId: 'sub-tab' });
    expect(verifyCase.setTabAttention).toHaveBeenCalledWith('sub-tab', 'verify');
    expect(verifyCase.onNeedsHumanAttention).toHaveBeenCalledWith('sub-tab', 'verify');
  });

  it('ensureShopListTab runs autoLoginDirect under withLoginAttentionSuppressed for direct profile with password', async () => {
    const profile = makeProfile({ loginType: 'direct', password: 'secret' });
    let curUrl = 'https://banhang.shopee.vn/account/signin';
    const { io, events } = makeIo({
      getTabUrl: vi.fn(() => curUrl),
      autoLoginDirect: vi.fn(async () => {
        events.push('autoLoginDirect');
        curUrl = SELLER_HOME_URL;
        return { outcome: 'logged_in' as const, message: 'OK' };
      })
    });

    const okRes = await ensureShopListTab(profile, io);
    expect(okRes).toEqual({
      ok: true,
      tabId: 'tab-new',
      message: 'Đã tự đăng nhập và mở Kênh Người bán (banhang.shopee.vn).'
    });
    expect(events.indexOf('suppress:enter')).toBeLessThan(events.indexOf('autoLoginDirect'));
    expect(events.indexOf('autoLoginDirect')).toBeLessThan(events.indexOf('suppress:exit'));

    curUrl = 'https://banhang.shopee.vn/account/signin';
    const verifyRes = await ensureShopListTab(
      profile,
      makeIo({
        getTabUrl: vi.fn(() => curUrl),
        autoLoginDirect: vi.fn(async () => ({
          outcome: 'needs_verify_code' as const,
          openedHotmail: true,
          message: 'Cần nhập mã xác minh.'
        }))
      }).io
    );
    expect(verifyRes).toMatchObject({
      ok: false,
      needsHuman: true,
      tabId: 'tab-new',
      message: 'Cần nhập mã xác minh.'
    });

    const skipRes = await ensureShopListTab(
      makeProfile({ loginType: 'direct', password: '' }),
      makeIo({
        getTabUrl: vi.fn(() => curUrl),
        autoLoginDirect: vi.fn(async () => ({
          outcome: 'skipped_no_password' as const,
          message: 'Không có mật khẩu Shopee.'
        }))
      }).io
    );
    expect(skipRes).toMatchObject({
      ok: false,
      needsHuman: true,
      tabId: 'tab-new',
      message: 'Không có mật khẩu Shopee.'
    });
  });

  it('ensureShopListTab reuses findExistingLoginTab for direct profile instead of opening a duplicate tab', async () => {
    const profile = makeProfile({ loginType: 'direct', password: 'secret' });
    let curUrl = 'https://banhang.shopee.vn/account/signin';
    const { io } = makeIo({
      findExistingLoginTab: vi.fn(() => ({
        id: 'existing-login-tab',
        url: 'https://banhang.shopee.vn/account/signin'
      })),
      getTabUrl: vi.fn(() => curUrl),
      autoLoginDirect: vi.fn(async () => {
        curUrl = SELLER_HOME_URL;
        return { outcome: 'logged_in' as const, message: 'OK' };
      })
    });

    const res = await ensureShopListTab(profile, io);

    expect(io.openTab).not.toHaveBeenCalled();
    expect(io.activateTab).toHaveBeenCalledWith('existing-login-tab');
    expect(io.autoLoginDirect).toHaveBeenCalledWith(profile, 'existing-login-tab', undefined);
    expect(res).toEqual({
      ok: true,
      tabId: 'existing-login-tab',
      message: 'Đã tự đăng nhập và mở Kênh Người bán (banhang.shopee.vn).'
    });
  });
});
