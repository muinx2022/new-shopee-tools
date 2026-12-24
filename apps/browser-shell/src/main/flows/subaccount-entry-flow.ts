import type { BrowserProfileDto, FlowActionResult } from '@new-shopee-tools/shared-contracts';
import { classifyShopeeTabAlert, isShopPickerUrl, isSubaccountUrl } from '../shopee-url-classifier';

export const SUBACCOUNT_URL = 'https://subaccount.shopee.com/account';
export const PORTAL_SHOP_URL = 'https://banhang.shopee.vn/portal/shop';

export interface EnsurePickerTabResult {
  ok: boolean;
  tabId?: string;
  needsHuman?: boolean;
  message: string;
}

export interface ShopListEntryIo {
  findValidPickerTab: (profileId: number) => { id: string; url: string } | null;
  findValidBanhangTab: (profileId: number) => { id: string; url: string } | null;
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
  onLog: (level: 'info' | 'warn' | 'error' | 'success', source: string, message: string) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface SubaccountAutoSsoDeps {
  isFlowRunning: () => boolean;
  hasValidPickerTab: (profileId: number) => boolean;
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

  // Bước 1: Ưu tiên tái sử dụng tab /portal/shop hợp lệ đang mở
  const existingPicker = io.findValidPickerTab(profile.id);
  if (existingPicker) {
    io.activateTab(existingPicker.id);
    return finishOk(existingPicker.id, 'Đã mở tab danh sách shop (/portal/shop).');
  }

  // Bước 2: Tái sử dụng tab banhang.shopee.vn hợp lệ nếu có và điều hướng về /portal/shop
  const existingBanhang = io.findValidBanhangTab(profile.id);
  if (existingBanhang) {
    io.activateTab(existingBanhang.id);
    const checkBanhang = async (): Promise<EnsurePickerTabResult | null> => {
      if (!isShopPickerUrl(existingBanhang.url)) {
        await io.navigateTab(existingBanhang.id, PORTAL_SHOP_URL);
        await io.waitForTabFinishLoad(existingBanhang.id, 20_000, signal);
      }
      const curUrl = io.getTabUrl(existingBanhang.id) ?? existingBanhang.url;
      const alert = classifyShopeeTabAlert(curUrl);
      if (alert === 'verify') {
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
      if (profile.loginType !== 'subaccount') {
        return {
          ok: false,
          needsHuman: true,
          tabId: existingBanhang.id,
          message: 'Phiên Kênh Người bán yêu cầu đăng nhập — hãy đăng nhập trực tiếp.'
        };
      }
      io.onLog(
        'info',
        'sso',
        `[${profile.name}] Tab Kênh Bán Hàng yêu cầu đăng nhập — tự động vào qua SSO Subaccount...`
      );
      io.closeTab(existingBanhang.id);
      return null;
    };

    const step2Result =
      profile.loginType === 'subaccount'
        ? await io.withLoginAttentionSuppressed(checkBanhang)
        : await checkBanhang();
    if (step2Result) return step2Result;
  } else {
    // Bước 3: Mở thẳng (direct) hoặc kiểm tra phiên cookie Seller Centre (subaccount)
    if (profile.loginType !== 'subaccount') {
      const opened = await io.openTab(profile, PORTAL_SHOP_URL, 'picker');
      await io.waitForTabFinishLoad(opened.id, 25_000, signal);
      return finishOk(opened.id, 'Đã mở danh sách shop (/portal/shop).');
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
  return entry;
}

export class SubaccountAutoSsoCoordinator {
  private readonly pendingProfiles = new Set<number>();
  private readonly inFlightProfiles = new Set<number>();

  markPending(profileId: number): void {
    this.pendingProfiles.add(profileId);
  }

  clearPending(profileId: number): void {
    this.pendingProfiles.delete(profileId);
  }

  clearAllPending(): void {
    this.pendingProfiles.clear();
  }

  isPending(profileId: number): boolean {
    return this.pendingProfiles.has(profileId);
  }

  async handleSubaccountSettled(
    profileId: number,
    tabId: string,
    url: string,
    deps: SubaccountAutoSsoDeps
  ): Promise<boolean> {
    if (!this.pendingProfiles.has(profileId) || this.inFlightProfiles.has(profileId)) {
      return false;
    }
    if (!isSubaccountUrl(url) || classifyShopeeTabAlert(url) !== null) {
      return false;
    }
    if (deps.isFlowRunning()) {
      return false;
    }
    if (deps.hasValidPickerTab(profileId)) {
      this.pendingProfiles.delete(profileId);
      return false;
    }

    this.inFlightProfiles.add(profileId);
    try {
      const stillLogin = await deps.isLoginFormVisible(tabId).catch(() => true);
      if (stillLogin) {
        return false;
      }
      if (!this.pendingProfiles.has(profileId) || deps.isFlowRunning()) {
        return false;
      }
      this.pendingProfiles.delete(profileId);
      deps.onLog(
        'info',
        'sso',
        'Đã phát hiện đăng nhập Subaccount thành công — tự động chuyển vào danh sách shop (/portal/shop)...'
      );
      const res = await deps.triggerSsoToShopList(profileId, tabId);
      if (res.needsHuman) {
        this.pendingProfiles.add(profileId);
      }
      return true;
    } finally {
      this.inFlightProfiles.delete(profileId);
    }
  }
}
