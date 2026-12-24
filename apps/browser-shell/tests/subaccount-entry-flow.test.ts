import { describe, expect, it, vi } from 'vitest';
import type { BrowserProfileDto, FlowActionResult } from '@new-shopee-tools/shared-contracts';
import {
  ensureShopListTab,
  openAndOptionallyReadShopList,
  PORTAL_SHOP_URL,
  SubaccountAutoSsoCoordinator,
  type ShopListEntryIo,
  type SubaccountAutoSsoDeps
} from '../src/main/flows/subaccount-entry-flow';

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

  it('opens /portal/shop directly for direct profiles without cookie checks or Subaccount SSO', async () => {
    const profile = makeProfile({ loginType: 'direct' });
    const { io } = makeIo();

    const res = await ensureShopListTab(profile, io);

    expect(res).toEqual({
      ok: true,
      tabId: 'tab-new',
      message: 'Đã mở danh sách shop (/portal/shop).'
    });
    expect(io.openTab).toHaveBeenCalledWith(profile, PORTAL_SHOP_URL, 'picker');
    expect(io.waitForTabFinishLoad).toHaveBeenCalledWith('tab-new', 25_000, undefined);
    expect(io.cleanupStaleEntryTabs).toHaveBeenCalledWith(profile.id, 'tab-new');
    expect(io.readShopeeCookie).not.toHaveBeenCalled();
    expect(io.runSubaccountSso).not.toHaveBeenCalled();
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
    const { io } = makeIo({ readShopList });

    const res = await openAndOptionallyReadShopList(profile, io, {
      autoReadShopList: true
    });

    expect(readShopList).not.toHaveBeenCalled();
    expect(res).toEqual({
      ok: true,
      tabId: 'tab-new',
      message: 'Đã mở danh sách shop (/portal/shop).'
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
