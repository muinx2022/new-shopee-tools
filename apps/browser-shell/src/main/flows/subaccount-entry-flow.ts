import type {
  BrowserProfileDto,
  FlowActionResult,
  ProfileLane
} from '@new-shopee-tools/shared-contracts';
import { classifyShopeeTabAlert, isShopPickerUrl, isSubaccountUrl } from '../shopee-url-classifier';
import type { SellerAutoLoginResult } from './seller-auto-login';

export const SUBACCOUNT_URL = 'https://subaccount.shopee.com/account';
export const PORTAL_SHOP_URL = 'https://banhang.shopee.vn/portal/shop';
export const SELLER_HOME_URL = 'https://banhang.shopee.vn/';

export function isBanhang404OrPickerUrl(url: string): boolean {
  if (isShopPickerUrl(url)) return true;
  try {
    const parsed = new URL(url);
    return (
      parsed.hostname.toLowerCase() === 'banhang.shopee.vn' &&
      /^\/(portal\/)?404(\/|$)/i.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

export function getSellerReturnUrl(loginType: BrowserProfileDto['loginType'] | undefined): string {
  return loginType === 'subaccount' ? PORTAL_SHOP_URL : SELLER_HOME_URL;
}

export interface EnsurePickerTabResult {
  ok: boolean;
  tabId?: string;
  needsHuman?: boolean;
  message: string;
}

export interface ShopListEntryIo {
  findValidPickerTab: (profileId: number) => { id: string; url: string } | null;
  findValidBanhangTab: (profileId: number) => { id: string; url: string } | null;
  findExistingLoginTab?: (profileId: number) => { id: string; url: string } | null;
  activateTab: (tabId: string) => void;
  navigateTab: (tabId: string, url: string) => Promise<void>;
  openTab: (profile: BrowserProfileDto, url: string, role: 'picker' | 'general') => Promise<{ id: string }>;
  waitForTabFinishLoad: (tabId: string, timeoutMs: number, signal?: AbortSignal) => Promise<void>;
  getTabUrl: (tabId: string) => string | null;
  closeTab: (tabId: string) => void;
  cleanupStaleEntryTabs?: (profileId: number, keepTabId: string) => void;
  readShopeeCookie: (partitionKey: string, name: string) => Promise<string | null>;
  runSubaccountSso: (profile: BrowserProfileDto, signal?: AbortSignal) => Promise<FlowActionResult>;
  withLoginAttentionSuppressed: <T>(fn: () => Promise<T>) => Promise<T>;
  readShopList?: (profile: BrowserProfileDto, pickerTabId: string, signal?: AbortSignal) => Promise<FlowActionResult>;
  readDirectShop?: (profile: BrowserProfileDto, tabId: string, signal?: AbortSignal) => Promise<FlowActionResult>;
  autoLoginDirect?: (
    profile: BrowserProfileDto,
    tabId: string,
    signal?: AbortSignal
  ) => Promise<SellerAutoLoginResult>;
  handleVerifyTab?: (profile: BrowserProfileDto, tabId: string, url: string) => Promise<void>;
  onLog: (level: 'info' | 'warn' | 'error' | 'success', source: string, message: string) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface SubaccountAutoSsoDeps {
  isFlowRunning: () => boolean;
  hasValidPickerTab: (profileId: number, lane?: ProfileLane) => boolean;
  isLoginFormVisible: (tabId: string) => Promise<boolean>;
  triggerSsoToShopList: (profileId: number, tabId: string) => Promise<FlowActionResult>;
  onLog: (level: 'info' | 'warn' | 'error' | 'success', source: string, message: string) => void;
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

export async function ensureShopListTab(
  profile: BrowserProfileDto,
  io: ShopListEntryIo,
  opts: { signal?: AbortSignal; settleDelayMs?: number } = {}
): Promise<EnsurePickerTabResult> {
  const signal = opts.signal;
  const settleDelayMs = opts.settleDelayMs ?? 600;
  const sleepFn = io.sleep ?? defaultSleep;
  const finishOk = (tabId: string, message: string): EnsurePickerTabResult => {
    io.cleanupStaleEntryTabs?.(profile.id, tabId);
    return { ok: true, tabId, message };
  };
  const shouldSuppressDirectAutoLogin = Boolean(io.autoLoginDirect && profile.password?.trim());

  const tryDirectAutoLogin = async (tabId: string): Promise<EnsurePickerTabResult> => {
    if (!io.autoLoginDirect) {
      io.activateTab(tabId);
      return {
        ok: false,
        needsHuman: true,
        tabId,
        message: 'Phiên Kênh Người bán yêu cầu đăng nhập — hãy đăng nhập trực tiếp.'
      };
    }
    const loginRes = await io.autoLoginDirect(profile, tabId, signal);
    if (loginRes.outcome === 'aborted') {
      throw new Error('Đã dừng bởi người dùng');
    }
    if (loginRes.outcome === 'logged_in') {
      await io.waitForTabFinishLoad(tabId, 20_000, signal);
      let curUrl = io.getTabUrl(tabId) ?? SELLER_HOME_URL;
      if (isBanhang404OrPickerUrl(curUrl)) {
        await io.navigateTab(tabId, SELLER_HOME_URL);
        await io.waitForTabFinishLoad(tabId, 20_000, signal);
        curUrl = io.getTabUrl(tabId) ?? SELLER_HOME_URL;
      }
      const postAlert = classifyShopeeTabAlert(curUrl);
      if (postAlert === 'verify') {
        await io.handleVerifyTab?.(profile, tabId, curUrl);
        io.activateTab(tabId);
        return {
          ok: false,
          needsHuman: true,
          tabId,
          message: 'Phát hiện trang xác minh (/verify) — đã chuyển tab để bạn hoàn tất trực tiếp.'
        };
      }
      if (postAlert === 'login') {
        io.activateTab(tabId);
        return {
          ok: false,
          needsHuman: true,
          tabId,
          message: 'Phiên Kênh Người bán yêu cầu đăng nhập — hãy đăng nhập trực tiếp.'
        };
      }
      return finishOk(tabId, 'Đã tự đăng nhập và mở Kênh Người bán (banhang.shopee.vn).');
    }
    io.activateTab(tabId);
    return {
      ok: false,
      needsHuman: true,
      tabId,
      message: loginRes.message
    };
  };

  // Bước 1: Ưu tiên tái sử dụng tab /portal/shop hợp lệ đang mở (chỉ áp dụng cho subaccount)
  if (profile.loginType === 'subaccount') {
    const existingPicker = io.findValidPickerTab(profile.id);
    if (existingPicker) {
      io.activateTab(existingPicker.id);
      return finishOk(existingPicker.id, 'Đã mở tab danh sách shop (/portal/shop).');
    }
  }

  // Bước 2: Tái sử dụng tab banhang.shopee.vn hợp lệ nếu có
  const existingBanhang = io.findValidBanhangTab(profile.id);
  if (existingBanhang) {
    io.activateTab(existingBanhang.id);
    if (profile.loginType !== 'subaccount') {
      const checkDirectBanhang = async (): Promise<EnsurePickerTabResult> => {
        if (isBanhang404OrPickerUrl(existingBanhang.url)) {
          await io.navigateTab(existingBanhang.id, SELLER_HOME_URL);
          await io.waitForTabFinishLoad(existingBanhang.id, 20_000, signal);
        }
        const curUrl = io.getTabUrl(existingBanhang.id) ?? existingBanhang.url;
        const alert = classifyShopeeTabAlert(curUrl);
        if (alert === 'verify') {
          await io.handleVerifyTab?.(profile, existingBanhang.id, curUrl);
          return {
            ok: false,
            needsHuman: true,
            tabId: existingBanhang.id,
            message: 'Phát hiện trang xác minh (/verify) — đã chuyển tab để bạn hoàn tất trực tiếp.'
          };
        }
        if (alert === 'login') {
          return await tryDirectAutoLogin(existingBanhang.id);
        }
        return finishOk(existingBanhang.id, 'Đã mở Kênh Người bán (banhang.shopee.vn).');
      };
      return shouldSuppressDirectAutoLogin
        ? await io.withLoginAttentionSuppressed(checkDirectBanhang)
        : await checkDirectBanhang();
    }

    const checkBanhang = async (): Promise<EnsurePickerTabResult | null> => {
      if (!isShopPickerUrl(existingBanhang.url)) {
        await io.navigateTab(existingBanhang.id, PORTAL_SHOP_URL);
        await io.waitForTabFinishLoad(existingBanhang.id, 20_000, signal);
      }
      const curUrl = io.getTabUrl(existingBanhang.id) ?? existingBanhang.url;
      const alert = classifyShopeeTabAlert(curUrl);
      if (alert === 'verify') {
        await io.handleVerifyTab?.(profile, existingBanhang.id, curUrl);
        return {
          ok: false,
          needsHuman: true,
          tabId: existingBanhang.id,
          message: 'Phát hiện trang xác minh (/verify) — đã chuyển tab để bạn hoàn tất trực tiếp.'
        };
      }
      if (alert !== 'login') {
        return finishOk(existingBanhang.id, 'Đã chuyển về danh sách shop (/portal/shop).');
      }
      io.onLog(
        'info',
        'sso',
        `[${profile.name}] Tab Kênh Bán Hàng yêu cầu đăng nhập — tự động vào qua SSO Subaccount...`
      );
      io.closeTab(existingBanhang.id);
      return null;
    };

    const step2Result = await io.withLoginAttentionSuppressed(checkBanhang);
    if (step2Result) return step2Result;
  } else {
    // Bước 3: Mở thẳng (direct) hoặc kiểm tra phiên cookie Seller Centre (subaccount)
    if (profile.loginType !== 'subaccount') {
      const existingLogin = io.findExistingLoginTab?.(profile.id) ?? null;
      const openDirect = async (): Promise<EnsurePickerTabResult> => {
        let tabId: string;
        let curUrl: string;
        if (existingLogin) {
          tabId = existingLogin.id;
          io.activateTab(tabId);
          curUrl = io.getTabUrl(tabId) ?? existingLogin.url;
          if (isBanhang404OrPickerUrl(curUrl)) {
            await io.navigateTab(tabId, SELLER_HOME_URL);
            await io.waitForTabFinishLoad(tabId, 20_000, signal);
            curUrl = io.getTabUrl(tabId) ?? SELLER_HOME_URL;
          }
        } else {
          const opened = await io.openTab(profile, SELLER_HOME_URL, 'general');
          tabId = opened.id;
          await io.waitForTabFinishLoad(tabId, 25_000, signal);
          curUrl = io.getTabUrl(tabId) ?? SELLER_HOME_URL;
          if (isBanhang404OrPickerUrl(curUrl)) {
            await io.navigateTab(tabId, SELLER_HOME_URL);
            await io.waitForTabFinishLoad(tabId, 20_000, signal);
            curUrl = io.getTabUrl(tabId) ?? SELLER_HOME_URL;
          }
        }
        const alert = classifyShopeeTabAlert(curUrl);
        if (alert === 'verify') {
          await io.handleVerifyTab?.(profile, tabId, curUrl);
          io.activateTab(tabId);
          return {
            ok: false,
            needsHuman: true,
            tabId,
            message: 'Phát hiện trang xác minh (/verify) — đã chuyển tab để bạn hoàn tất trực tiếp.'
          };
        }
        if (alert === 'login') {
          return await tryDirectAutoLogin(tabId);
        }
        return finishOk(tabId, 'Đã mở Kênh Người bán (banhang.shopee.vn).');
      };
      return shouldSuppressDirectAutoLogin
        ? await io.withLoginAttentionSuppressed(openDirect)
        : await openDirect();
    }

    const cds = await io.readShopeeCookie(profile.partitionKey, 'SPC_CDS');
    const ec = await io.readShopeeCookie(profile.partitionKey, 'SPC_EC');
    if (cds || ec) {
      const probeResult = await io.withLoginAttentionSuppressed<EnsurePickerTabResult | null>(async () => {
        const opened = await io.openTab(profile, PORTAL_SHOP_URL, 'picker');
        await io.waitForTabFinishLoad(opened.id, 15_000, signal);
        await sleepFn(settleDelayMs, signal);
        const curUrl = io.getTabUrl(opened.id) ?? '';
        const alert = classifyShopeeTabAlert(curUrl);
        if (alert === 'verify') {
          await io.handleVerifyTab?.(profile, opened.id, curUrl);
          io.activateTab(opened.id);
          return {
            ok: false,
            needsHuman: true,
            tabId: opened.id,
            message: 'Phát hiện trang xác minh (/verify) — hãy hoàn tất trực tiếp.'
          };
        }
        if (alert !== 'login') {
          io.onLog(
            'success',
            'picker',
            `[${profile.name}] Đã vào thẳng danh sách shop (/portal/shop) bằng phiên sẵn có.`
          );
          return finishOk(opened.id, 'Đã vào thẳng danh sách shop (/portal/shop).');
        }
        io.onLog(
          'info',
          'sso',
          `[${profile.name}] Phiên Seller Centre hết hạn — đóng tab login và tự động vào qua SSO Subaccount...`
        );
        io.closeTab(opened.id);
        return null;
      });
      if (probeResult) return probeResult;
    } else {
      io.onLog(
        'info',
        'sso',
        `[${profile.name}] Chưa có phiên Seller Centre — tự động qua SSO Subaccount để vào danh sách shop...`
      );
    }
  }

  // Bước 4: Đi qua SSO Subaccount để vào /portal/shop
  const ssoRes = await io.withLoginAttentionSuppressed(() => io.runSubaccountSso(profile, signal));
  if (ssoRes.ok && ssoRes.tabId) {
    io.cleanupStaleEntryTabs?.(profile.id, ssoRes.tabId);
  }
  return {
    ok: ssoRes.ok,
    tabId: ssoRes.tabId,
    needsHuman: ssoRes.needsHuman,
    message: ssoRes.message
  };
}

export async function openAndOptionallyReadShopList(
  profile: BrowserProfileDto,
  io: ShopListEntryIo,
  opts: { signal?: AbortSignal; settleDelayMs?: number; autoReadShopList?: boolean } = {}
): Promise<EnsurePickerTabResult> {
  const entry = await ensureShopListTab(profile, io, opts);
  if (!entry.ok || !entry.tabId) {
    return entry;
  }
  if (opts.autoReadShopList && profile.loginType === 'subaccount' && io.readShopList) {
    const readRes = await io.readShopList(profile, entry.tabId, opts.signal);
    return {
      ok: readRes.ok,
      tabId: readRes.tabId ?? entry.tabId,
      needsHuman: readRes.needsHuman,
      message: readRes.message
    };
  }
  if (profile.loginType !== 'subaccount' && io.readDirectShop) {
    const directRes = await io.readDirectShop(profile, entry.tabId, opts.signal);
    if (directRes.ok) {
      return {
        ok: true,
        tabId: directRes.tabId ?? entry.tabId,
        message: directRes.message
      };
    }
  }
  return entry;
}

export class SubaccountAutoSsoCoordinator {
  private readonly pendingKeys = new Set<string>();
  private readonly inFlightKeys = new Set<string>();

  private keyOf(profileId: number, lane: ProfileLane): string {
    return `${profileId}:${lane}`;
  }

  markPending(profileId: number, lane: ProfileLane = 'xem'): void {
    this.pendingKeys.add(this.keyOf(profileId, lane));
  }

  clearPending(profileId: number, lane?: ProfileLane): void {
    if (lane) {
      this.pendingKeys.delete(this.keyOf(profileId, lane));
      return;
    }
    const prefix = `${profileId}:`;
    for (const key of [...this.pendingKeys]) {
      if (key.startsWith(prefix)) {
        this.pendingKeys.delete(key);
      }
    }
  }

  clearAllPending(lane?: ProfileLane): void {
    if (!lane) {
      this.pendingKeys.clear();
      return;
    }
    const suffix = `:${lane}`;
    for (const key of [...this.pendingKeys]) {
      if (key.endsWith(suffix)) {
        this.pendingKeys.delete(key);
      }
    }
  }

  isPending(profileId: number, lane: ProfileLane = 'xem'): boolean {
    return this.pendingKeys.has(this.keyOf(profileId, lane));
  }

  async handleSubaccountSettled(
    profileId: number,
    tabId: string,
    url: string,
    deps: SubaccountAutoSsoDeps,
    lane: ProfileLane = 'xem'
  ): Promise<boolean> {
    const key = this.keyOf(profileId, lane);
    if (!this.pendingKeys.has(key) || this.inFlightKeys.has(key)) {
      return false;
    }
    if (!isSubaccountUrl(url) || classifyShopeeTabAlert(url) !== null) {
      return false;
    }
    if (deps.isFlowRunning()) {
      return false;
    }
    if (deps.hasValidPickerTab(profileId, lane)) {
      this.pendingKeys.delete(key);
      return false;
    }

    this.inFlightKeys.add(key);
    try {
      const stillLogin = await deps.isLoginFormVisible(tabId).catch(() => true);
      if (stillLogin) {
        return false;
      }
      if (!this.pendingKeys.has(key) || deps.isFlowRunning()) {
        return false;
      }
      this.pendingKeys.delete(key);
      deps.onLog(
        'info',
        'sso',
        'Đã phát hiện đăng nhập Subaccount thành công — tự động chuyển vào danh sách shop (/portal/shop)...'
      );
      const res = await deps.triggerSsoToShopList(profileId, tabId);
      if (res.needsHuman) {
        this.pendingKeys.add(key);
      }
      return true;
    } finally {
      this.inFlightKeys.delete(key);
    }
  }
}
