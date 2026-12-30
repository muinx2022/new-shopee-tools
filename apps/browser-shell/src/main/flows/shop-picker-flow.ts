import type { BrowserProfileDto, FlowActionResult, PickerShopEntry } from '@new-shopee-tools/shared-contracts';
import type { SessionManager } from '../session-manager';
import type { SidecarClient } from '../sidecar-client';
import type { TabManager } from '../tab-manager';
import { classifyShopeeTabAlert, isBanhangUrl, isShopPickerUrl } from '../shopee-url-classifier';
import { detachTrustedDebugger, ensureTrustedDebugger, trustedClick } from '../trusted-input';
import {
  execPageFn,
  pageDumpClickables,
  pageDumpShopPager,
  pageIsLoginForm,
  pageLocateByText,
  pageLocateDetailRect,
  pageLocateShopPagerNext,
  pageLocateShopPagerPage,
  pageLocateShopPagerPrev,
  pageScanShopList,
  pageScrollDetailIntoView,
  pageShopPickerState,
  pageShopRowCount,
  type PickerShopRow,
  type Point
} from './page-scripts';
import { parseExpectedShopId, readShopInfoOnly } from './seller-sync-runner';
import {
  PORTAL_SHOP_URL,
  SELLER_HOME_URL,
  isBanhang404OrPickerUrl
} from './subaccount-entry-flow';
import {
  classifySellerLoginState,
  createEmptySellerLoginProbe,
  pageProbeSellerLoginState,
  type SellerAutoLoginResult
} from './seller-auto-login';

export interface ShopPickerFlowDeps {
  sidecar: SidecarClient;
  sessionManager: SessionManager;
  tabManager: TabManager;
  onLog: (level: 'info' | 'warn' | 'error' | 'success', source: string, message: string) => void;
  onShopsChanged: (profileId: number) => void;
  autoLoginOnTab?: (
    profile: BrowserProfileDto,
    tabId: string,
    signal?: AbortSignal
  ) => Promise<SellerAutoLoginResult>;
  openHotmailForProfile?: (profile: BrowserProfileDto) => Promise<boolean>;
  watchTabForVerifyCode?: (profile: BrowserProfileDto, tabId: string) => void;
  onNeedsHumanAttention?: (tabId: string, attention: 'verify' | 'login') => void;
}

const MAX_PICKER_PAGES = 50;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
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

function checkAttention(deps: ShopPickerFlowDeps, tabId: string): FlowActionResult | null {
  const wc = deps.tabManager.getWebContents(tabId);
  if (!wc) return { ok: false, message: 'Tab đã đóng' };
  const alert = classifyShopeeTabAlert(wc.getURL());
  if (!alert) return null;
  deps.tabManager.activateTab(tabId);
  return {
    ok: false,
    needsHuman: true,
    tabId,
    message:
      alert === 'verify'
        ? 'Phát hiện trang xác minh (/verify) — đã chuyển tab để bạn hoàn tất trực tiếp.'
        : 'Phát hiện trang đăng nhập — đã chuyển tab để bạn đăng nhập trực tiếp.'
  };
}

async function waitForPickerRows(
  deps: ShopPickerFlowDeps,
  tabId: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
    const attn = checkAttention(deps, tabId);
    if (attn) return false;
    const wc = deps.tabManager.getWebContents(tabId);
    if (!wc) return false;
    try {
      const count = await execPageFn(wc, pageShopRowCount);
      if (count > 0) return true;
    } catch {
      // page navigating
    }
    await sleep(400, signal);
  }
  return false;
}

async function waitForPickerReady(
  deps: ShopPickerFlowDeps,
  tabId: string,
  timeoutMs = 15_000,
  signal?: AbortSignal
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
    const wc = deps.tabManager.getWebContents(tabId);
    if (!wc) return null;
    try {
      const st = await execPageFn(wc, pageShopPickerState);
      if (!st.loading && st.count > 0) return st;
    } catch {
      // navigating
    }
    await sleep(300, signal);
  }
  return null;
}

async function clickPagerAndWaitChange(
  deps: ShopPickerFlowDeps,
  tabId: string,
  getTarget: () => Promise<Point | null>,
  prevSig: string,
  prevActivePage: string,
  signal?: AbortSignal
): Promise<{ moved: boolean; needsHuman?: FlowActionResult }> {
  const wc = deps.tabManager.getWebContents(tabId);
  if (!wc) return { moved: false };

  const attn0 = checkAttention(deps, tabId);
  if (attn0) return { moved: false, needsHuman: attn0 };
  if (!isShopPickerUrl(wc.getURL())) return { moved: false };

  const firstRect = await getTarget();
  if (!firstRect) return { moved: false };
  await sleep(160, signal);
  const attnBefore = checkAttention(deps, tabId);
  if (attnBefore) return { moved: false, needsHuman: attnBefore };
  if (!isShopPickerUrl(wc.getURL())) return { moved: false };
  const target = await getTarget();
  if (!target) return { moved: false };

  await trustedClick(wc, target.x, target.y);

  const deadline = Date.now() + 12_000;
  let retried = false;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
    await sleep(300, signal);
    const attn = checkAttention(deps, tabId);
    if (attn) return { moved: false, needsHuman: attn };
    const wcNow = deps.tabManager.getWebContents(tabId);
    if (!wcNow || !isShopPickerUrl(wcNow.getURL())) {
      return { moved: false };
    }
    const st = await execPageFn(wcNow, pageShopPickerState);
    if (!st.loading && st.count > 0 && st.rowSig !== prevSig) {
      return { moved: true };
    }
    // Nếu activePage đã nhảy thì chỉ chờ thêm, KHÔNG bấm lại kẻo nhảy cóc mất trang
    const pagerJumped = st.activePage !== '' && prevActivePage !== '' && st.activePage !== prevActivePage;
    if (!retried && !pagerJumped && !st.loading && Date.now() > deadline - 8500) {
      retried = true;
      const attnRetry = checkAttention(deps, tabId);
      if (attnRetry) return { moved: false, needsHuman: attnRetry };
      if (!isShopPickerUrl(wcNow.getURL())) return { moved: false };
      const retryTarget = await getTarget();
      if (retryTarget) {
        await trustedClick(wcNow, retryTarget.x, retryTarget.y);
      }
    }
  }
  return { moved: false };
}

async function goToFirstPickerPage(
  deps: ShopPickerFlowDeps,
  tabId: string,
  signal?: AbortSignal
): Promise<{ onPage1: boolean; needsHuman?: FlowActionResult }> {
  const wc = deps.tabManager.getWebContents(tabId);
  if (!wc) return { onPage1: false };
  const attn0 = checkAttention(deps, tabId);
  if (attn0) return { onPage1: false, needsHuman: attn0 };

  let st = await execPageFn(wc, pageShopPickerState);
  if (!st.hasPager || st.activePage === '1') return { onPage1: true };
  if (st.activePage === '') {
    // Có pager nhưng không đọc được số trang hiện tại -> thử lùi bằng Prev cho tới khi không còn Prev
    const prevCheck = await execPageFn(wc, pageLocateShopPagerPrev);
    if (!prevCheck) return { onPage1: true };
  } else {
    deps.onLog('info', 'picker', `Đang quay về trang 1 (hiện tại: trang ${st.activePage})...`);
    const page1Res = await execPageFn(wc, pageLocateShopPagerPage, [1]);
    if (page1Res && 'alreadyActive' in page1Res) return { onPage1: true };
    if (page1Res && 'x' in page1Res) {
      const moved = await clickPagerAndWaitChange(
        deps,
        tabId,
        async () => {
          const res = await execPageFn(wc, pageLocateShopPagerPage, [1]);
          return res && 'x' in res ? { x: res.x, y: res.y } : null;
        },
        st.rowSig,
        st.activePage,
        signal
      );
      if (moved.needsHuman) return { onPage1: false, needsHuman: moved.needsHuman };
      if (moved.moved) {
        const after = await execPageFn(wc, pageShopPickerState);
        if (after.activePage === '1') return { onPage1: true };
      }
    }
  }

  for (let step = 0; step < MAX_PICKER_PAGES; step++) {
    const attn = checkAttention(deps, tabId);
    if (attn) return { onPage1: false, needsHuman: attn };
    st = await execPageFn(wc, pageShopPickerState);
    if (st.activePage === '1') return { onPage1: true };
    const prev = await execPageFn(wc, pageLocateShopPagerPrev);
    if (!prev) return { onPage1: st.activePage === '' || st.activePage === '1' };
    const moved = await clickPagerAndWaitChange(
      deps,
      tabId,
      () => execPageFn(wc, pageLocateShopPagerPrev),
      st.rowSig,
      st.activePage,
      signal
    );
    if (moved.needsHuman) return { onPage1: false, needsHuman: moved.needsHuman };
    if (!moved.moved) return { onPage1: false };
  }
  return { onPage1: false };
}

const SUBACCOUNT_ACCOUNT_URL = 'https://subaccount.shopee.com/account';
const SSO_URL_RE = /sso|token|ticket|code|callback|subaccount/i;

export async function readDirectShopFromTab(
  deps: ShopPickerFlowDeps,
  profile: BrowserProfileDto,
  tabId: string,
  signal?: AbortSignal,
  opts?: { background?: boolean }
): Promise<FlowActionResult> {
  const wc = deps.tabManager.getWebContents(tabId);
  if (!wc) return { ok: false, message: 'Không tìm thấy tab Kênh Người bán.' };

  if (!isBanhangUrl(wc.getURL()) || isBanhang404OrPickerUrl(wc.getURL())) {
    deps.onLog(
      'info',
      'picker',
      `[${profile.name}] Điều hướng về trang chủ Kênh Người bán (${SELLER_HOME_URL})...`
    );
    await wc.loadURL(SELLER_HOME_URL).catch(() => undefined);
    await deps.tabManager.waitForTabFinishLoad(tabId, 25_000, signal);
  }

  const attn0 = checkAttention(deps, tabId);
  if (attn0) return attn0;

  if (!opts?.background) {
    deps.tabManager.activateTab(tabId);
  }

  const info = await readShopInfoOnly(wc, deps.sessionManager, profile.partitionKey, {
    signal,
    onLog: deps.onLog,
    logPrefix: `[${profile.name}] `,
    settleWaitsMs: [0, 800]
  });

  if (!info.ok || !info.shopId) {
    const attn = checkAttention(deps, tabId);
    if (attn) return attn;
    return {
      ok: false,
      tabId,
      message: info.error ?? 'Chưa đọc được thông tin shop từ tài khoản trực tiếp.'
    };
  }

  const rowKey = String(info.shopId);
  const shopName = info.shopName?.trim() || profile.name;
  await deps.sidecar.upsertShopsFromPicker(
    profile.id,
    [{ rowKey, name: shopName, login: profile.name }],
    true
  );
  await deps.sidecar.updateShopInfo({
    profileId: profile.id,
    rowKey,
    shopId: info.shopId,
    shopName
  });
  deps.onShopsChanged(profile.id);
  return {
    ok: true,
    tabId,
    shopCount: 1,
    complete: true,
    message: `Đã nhận diện shop trực tiếp ${shopName} (#${info.shopId}).`
  };
}

export async function ensureShopPickerAfterSso(
  deps: ShopPickerFlowDeps,
  profile: BrowserProfileDto,
  tabId: string,
  signal?: AbortSignal,
  _opts?: { background?: boolean }
): Promise<FlowActionResult> {
  const start = Date.now();
  const deadline = start + 35_000;
  let navigatedToPicker = false;

  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
    const wc = deps.tabManager.getWebContents(tabId);
    if (!wc) return { ok: false, tabId, message: 'Tab Kênh Người bán đã đóng.' };

    const url = wc.getURL();
    const alert = classifyShopeeTabAlert(url);
    if (alert === 'verify') {
      deps.tabManager.activateTab(tabId);
      return {
        ok: false,
        needsHuman: true,
        tabId,
        message: 'Phát hiện trang xác minh (/verify) — đã chuyển tab để bạn hoàn tất trực tiếp.'
      };
    }

    try {
      const count = await execPageFn(wc, pageShopRowCount);
      if (count > 0) {
        deps.onLog('success', 'sso', `[${profile.name}] Đã vào /portal/shop (${count} dòng shop hiển thị).`);
        return { ok: true, tabId, message: 'Đã vào /portal/shop thành công.' };
      }
    } catch {
      // page navigating
    }

    if (alert === 'login' && !wc.isLoading()) {
      await sleep(1500, signal);
      const wcRecheck = deps.tabManager.getWebContents(tabId);
      if (!wcRecheck) return { ok: false, tabId, message: 'Tab Kênh Người bán đã đóng.' };
      const urlRecheck = wcRecheck.getURL();
      if (classifyShopeeTabAlert(urlRecheck) === 'login' && !wcRecheck.isLoading()) {
        deps.tabManager.activateTab(tabId);
        return {
          ok: false,
          needsHuman: true,
          tabId,
          message: 'Phiên Kênh Người bán yêu cầu đăng nhập — hãy kiểm tra hoặc bấm lại SSO từ Subaccount.'
        };
      }
      continue;
    }

    const elapsed = Date.now() - start;
    if (
      !navigatedToPicker &&
      elapsed >= 3_000 &&
      !wc.isLoading() &&
      isBanhangUrl(url) &&
      !isShopPickerUrl(url) &&
      !SSO_URL_RE.test(url)
    ) {
      navigatedToPicker = true;
      deps.onLog('info', 'sso', `[${profile.name}] Phiên SSO đã ổn định, điều hướng tới /portal/shop...`);
      await wc.loadURL(PORTAL_SHOP_URL).catch(() => undefined);
      await deps.tabManager.waitForTabFinishLoad(tabId, 20_000, signal);
      continue;
    }

    await sleep(500, signal);
  }

  const wcFinal = deps.tabManager.getWebContents(tabId);
  if (wcFinal) {
    const finalAlert = classifyShopeeTabAlert(wcFinal.getURL());
    if (finalAlert) {
      deps.tabManager.activateTab(tabId);
      return {
        ok: false,
        needsHuman: true,
        tabId,
        message:
          finalAlert === 'verify'
            ? 'Phát hiện trang xác minh (/verify) — đã chuyển tab để bạn hoàn tất trực tiếp.'
            : 'Phiên Kênh Người bán yêu cầu đăng nhập — hãy kiểm tra hoặc bấm lại SSO từ Subaccount.'
      };
    }
  }

  return {
    ok: false,
    tabId,
    message: 'Đã mở Kênh Bán Hàng nhưng sau 35s chưa thấy bảng chọn shop (/portal/shop).'
  };
}

export async function gotoSellerCentreFromSubaccount(
  deps: ShopPickerFlowDeps,
  profile: BrowserProfileDto,
  tabId: string,
  signal?: AbortSignal,
  opts?: { background?: boolean }
): Promise<FlowActionResult> {
  const wc = deps.tabManager.getWebContents(tabId);
  if (!wc) return { ok: false, message: 'Không tìm thấy tab Subaccount đang mở.' };

  let attemptedAutoLogin = false;

  const handleVerifyGate = async (curUrl: string): Promise<FlowActionResult> => {
    detachTrustedDebugger(wc);
    deps.tabManager.setTabAttention?.(tabId, 'verify');
    deps.tabManager.activateTab(tabId, { force: true });
    deps.onNeedsHumanAttention?.(tabId, 'verify');
    const probe = await execPageFn(wc, pageProbeSellerLoginState).catch(() =>
      createEmptySellerLoginProbe()
    );
    const state = classifySellerLoginState(curUrl, probe, profile.loginType);
    if (state === 'needs_verify_code') {
      await deps.openHotmailForProfile?.(profile);
      return {
        ok: false,
        needsHuman: true,
        tabId,
        message: 'Phát hiện trang nhập mã xác minh — đã mở sẵn hotmail.com để bạn lấy mã.'
      };
    }
    deps.watchTabForVerifyCode?.(profile, tabId);
    return {
      ok: false,
      needsHuman: true,
      tabId,
      message: 'Phát hiện trang xác minh (/verify) — đã chuyển tab để bạn hoàn tất trực tiếp.'
    };
  };

  const handleLoginGate = async (): Promise<FlowActionResult | null> => {
    if (!deps.autoLoginOnTab) {
      detachTrustedDebugger(wc);
      deps.tabManager.activateTab(tabId);
      return {
        ok: false,
        needsHuman: true,
        tabId,
        message:
          'Tab Subaccount đang ở màn đăng nhập — hãy đăng nhập tài khoản phụ, app sẽ tự động vào danh sách shop (/portal/shop).'
      };
    }
    if (attemptedAutoLogin) {
      detachTrustedDebugger(wc);
      deps.tabManager.setTabAttention?.(tabId, 'login');
      deps.tabManager.activateTab(tabId, { force: true });
      deps.onNeedsHumanAttention?.(tabId, 'login');
      deps.watchTabForVerifyCode?.(profile, tabId);
      return {
        ok: false,
        needsHuman: true,
        tabId,
        message: 'Tab Subaccount vẫn đang ở màn đăng nhập — hãy đăng nhập thủ công.'
      };
    }

    attemptedAutoLogin = true;
    detachTrustedDebugger(wc);
    const res = await deps.autoLoginOnTab(profile, tabId, signal);
    if (res.outcome === 'aborted') {
      throw new Error('Đã dừng bởi người dùng');
    }
    if (res.outcome === 'logged_in') {
      await deps.tabManager.waitForTabFinishLoad(tabId, 15_000, signal);
      return null;
    }
    if (res.outcome === 'needs_verify_code') {
      deps.tabManager.setTabAttention?.(tabId, 'verify');
      deps.tabManager.activateTab(tabId, { force: true });
      deps.onNeedsHumanAttention?.(tabId, 'verify');
      return { ok: false, needsHuman: true, tabId, message: res.message };
    }
    if (res.outcome === 'needs_captcha') {
      deps.tabManager.setTabAttention?.(tabId, 'verify');
      deps.tabManager.activateTab(tabId, { force: true });
      deps.onNeedsHumanAttention?.(tabId, 'verify');
      deps.watchTabForVerifyCode?.(profile, tabId);
      return { ok: false, needsHuman: true, tabId, message: res.message };
    }
    deps.tabManager.setTabAttention?.(tabId, 'login');
    deps.tabManager.activateTab(tabId, { force: true });
    deps.onNeedsHumanAttention?.(tabId, 'login');
    deps.watchTabForVerifyCode?.(profile, tabId);
    return { ok: false, needsHuman: true, tabId, message: res.message };
  };

  if (profile.loginType !== 'subaccount') {
    if (!isBanhangUrl(wc.getURL()) || isBanhang404OrPickerUrl(wc.getURL())) {
      await wc.loadURL(SELLER_HOME_URL).catch(() => undefined);
      await deps.tabManager.waitForTabFinishLoad(tabId, 25_000, signal);
    }
    const curDirectUrl = wc.getURL();
    const directAlert = classifyShopeeTabAlert(curDirectUrl);
    if (directAlert === 'verify') {
      return await handleVerifyGate(curDirectUrl);
    }
    if (directAlert === 'login' && deps.autoLoginOnTab) {
      const res = await deps.autoLoginOnTab(profile, tabId, signal);
      if (res.outcome === 'aborted') {
        throw new Error('Đã dừng bởi người dùng');
      }
      if (res.outcome === 'logged_in') {
        let postUrl = wc.getURL();
        if (!isBanhangUrl(postUrl) || isBanhang404OrPickerUrl(postUrl)) {
          await wc.loadURL(SELLER_HOME_URL).catch(() => undefined);
          await deps.tabManager.waitForTabFinishLoad(tabId, 25_000, signal);
          postUrl = wc.getURL();
        }
        const postAlert = classifyShopeeTabAlert(postUrl);
        if (postAlert === 'verify') {
          return await handleVerifyGate(postUrl);
        }
        if (postAlert === 'login') {
          const attn = checkAttention(deps, tabId);
          if (attn) return attn;
        }
        if (!opts?.background) {
          deps.tabManager.activateTab(tabId);
        }
        return { ok: true, tabId, message: 'Đã mở Kênh Người bán (banhang.shopee.vn).' };
      }
      return { ok: false, needsHuman: true, tabId, message: res.message };
    }
    const attn = checkAttention(deps, tabId);
    if (attn) return attn;
    if (!opts?.background) {
      deps.tabManager.activateTab(tabId);
    }
    return { ok: true, tabId, message: 'Đã mở Kênh Người bán (banhang.shopee.vn).' };
  }

  // Nếu tab hiện tại đã ở banhang.shopee.vn -> chờ ổn định /portal/shop trực tiếp
  if (isBanhangUrl(wc.getURL())) {
    return ensureShopPickerAfterSso(deps, profile, tabId, signal, opts);
  }

  const entryUrl = wc.getURL();
  const entryAlert = classifyShopeeTabAlert(entryUrl);
  if (entryAlert === 'verify') {
    if (deps.autoLoginOnTab || deps.openHotmailForProfile || deps.watchTabForVerifyCode) {
      return await handleVerifyGate(entryUrl);
    }
    deps.tabManager.activateTab(tabId);
    detachTrustedDebugger(wc);
    return {
      ok: false,
      needsHuman: true,
      tabId,
      message: 'Phát hiện trang xác minh (/verify) — đã chuyển tab để bạn hoàn tất trực tiếp.'
    };
  }

  if (deps.autoLoginOnTab) {
    const entryProbe = await execPageFn(wc, pageProbeSellerLoginState).catch(() =>
      createEmptySellerLoginProbe()
    );
    const entryState = classifySellerLoginState(entryUrl, entryProbe, profile.loginType);
    if (entryState === 'needs_verify_code') {
      return await handleVerifyGate(entryUrl);
    }
    if (entryAlert === 'login' || entryProbe.hasForm) {
      const loginRes = await handleLoginGate();
      if (loginRes) return loginRes;
    }
  } else {
    const hasLoginForm = await execPageFn(wc, pageIsLoginForm).catch(() => false);
    if (entryAlert === 'login' || hasLoginForm) {
      const loginRes = await handleLoginGate();
      if (loginRes) return loginRes;
    }
  }

  if (isBanhangUrl(wc.getURL())) {
    return ensureShopPickerAfterSso(deps, profile, tabId, signal, opts);
  }

  let jumpedTabId: string | null = null;
  await ensureTrustedDebugger(wc);
  try {
    const accountSelectors = ['span', 'a', 'li', "[role='menuitem']", "[role='button']", 'div'];
    const ssoSelectors = [
      'span.entry-text',
      '.entry',
      "[class*='entry']",
      "[role='menuitem']",
      "[role='button']",
      'button',
      'a',
      'span',
      'div'
    ];
    const ssoRegex = 'kenh ban hang|kenh nguoi ban|seller\\s*cent(re|er)|seller\\s*channel';

    // Bước A: Đi vào "Tài khoản của tôi" (/account) trước
    let curPath = '';
    try {
      curPath = new URL(wc.getURL()).pathname.toLowerCase();
    } catch {
      curPath = '';
    }

    if (!curPath.includes('/account')) {
      deps.onLog('info', 'sso', `[${profile.name}] Bước A: Tìm mục "Tài khoản của tôi"...`);
      let myAccount: Point | null = null;
      let loggedInDuringStepA = false;
      const acctDeadline = Date.now() + 6_000;
      while (Date.now() < acctDeadline) {
        if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
        if (wc.isDestroyed() || !deps.tabManager.getTab(tabId)) {
          return { ok: false, tabId, message: 'Tab trình duyệt đã đóng.' };
        }
        const curStepAUrl = wc.getURL();
        const alert = classifyShopeeTabAlert(curStepAUrl);
        if (alert === 'verify') {
          return await handleVerifyGate(curStepAUrl);
        }
        if (alert === 'login' || (await execPageFn(wc, pageIsLoginForm).catch(() => false))) {
          const loginRes = await handleLoginGate();
          if (loginRes) return loginRes;
          loggedInDuringStepA = true;
          if (isBanhangUrl(wc.getURL())) {
            return ensureShopPickerAfterSso(deps, profile, tabId, signal, opts);
          }
          await ensureTrustedDebugger(wc);
          if (wc.getURL().toLowerCase().includes('/account')) break;
          continue;
        }
        myAccount = await execPageFn(wc, pageLocateByText, [accountSelectors, 'tai khoan cua toi|my account'], true);
        if (myAccount) break;
        await sleep(400, signal);
      }

      if (!loggedInDuringStepA || !wc.getURL().toLowerCase().includes('/account')) {
        if (myAccount) {
          deps.onLog('info', 'sso', `[${profile.name}] Bấm trustedClick "Tài khoản của tôi" (${myAccount.x}, ${myAccount.y})...`);
          await trustedClick(wc, myAccount.x, myAccount.y);
          await sleep(1200, signal);
        } else {
          deps.onLog('info', 'sso', `[${profile.name}] Chưa thấy mục menu, điều hướng tới ${SUBACCOUNT_ACCOUNT_URL}...`);
          await wc.loadURL(SUBACCOUNT_ACCOUNT_URL).catch(() => undefined);
          await deps.tabManager.waitForTabFinishLoad(tabId, 20_000, signal);
        }

        const afterAcctUrl = wc.getURL();
        const afterAcctAlert = classifyShopeeTabAlert(afterAcctUrl);
        if (afterAcctAlert === 'verify') {
          return await handleVerifyGate(afterAcctUrl);
        }
        const loginAfterAcct = await execPageFn(wc, pageIsLoginForm).catch(() => false);
        if (afterAcctAlert === 'login' || loginAfterAcct) {
          const loginRes = await handleLoginGate();
          if (loginRes) return loginRes;
          if (isBanhangUrl(wc.getURL())) {
            return ensureShopPickerAfterSso(deps, profile, tabId, signal, opts);
          }
          await ensureTrustedDebugger(wc);
        }
      }
    }

    // Bước B: Tìm và bấm thẻ SSO "Kênh bán hàng" / "Kênh Người bán"
    deps.onLog('info', 'sso', `[${profile.name}] Bước B: Đang tìm "Kênh bán hàng" / "Kênh Người bán"...`);
    let target: Point | null = null;
    let triedExpandAccount = false;
    const deadline = Date.now() + 10_000;

    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
      if (wc.isDestroyed() || !deps.tabManager.getTab(tabId)) {
        return { ok: false, tabId, message: 'Tab trình duyệt đã đóng.' };
      }
      const curStepBUrl = wc.getURL();
      const alert = classifyShopeeTabAlert(curStepBUrl);
      if (alert === 'verify') {
        return await handleVerifyGate(curStepBUrl);
      }
      if (alert === 'login' || (await execPageFn(wc, pageIsLoginForm).catch(() => false))) {
        const loginRes = await handleLoginGate();
        if (loginRes) return loginRes;
        if (isBanhangUrl(wc.getURL())) {
          return ensureShopPickerAfterSso(deps, profile, tabId, signal, opts);
        }
        await ensureTrustedDebugger(wc);
        continue;
      }

      target = await execPageFn(wc, pageLocateByText, [ssoSelectors, ssoRegex], true);
      if (target) break;

      if (!triedExpandAccount) {
        triedExpandAccount = true;
        const myAccount = await execPageFn(wc, pageLocateByText, [accountSelectors, 'tai khoan cua toi|my account'], true);
        if (myAccount) {
          deps.onLog('info', 'sso', `[${profile.name}] Bấm mở "Tài khoản của tôi" để hiện thẻ SSO...`);
          await trustedClick(wc, myAccount.x, myAccount.y);
          await sleep(1200, signal);
          continue;
        }
      }

      await sleep(450, signal);
    }

    if (!target) {
      const dump = await execPageFn(wc, pageDumpClickables).catch(() => '[]');
      deps.onLog('warn', 'sso', `[${profile.name}] Không thấy "Kênh bán hàng". Clickables: ${dump}`);
      return {
        ok: false,
        tabId,
        message: 'Không tìm thấy mục "Kênh bán hàng" / "Kênh Người bán" trên trang Subaccount.'
      };
    }

    const beforeTabIds = deps.tabManager.getTabIdsForProfile(profile.id, profile.lane);
    deps.onLog('info', 'sso', `[${profile.name}] Bấm trustedClick vào SSO "Kênh bán hàng" (${target.x}, ${target.y})...`);
    await trustedClick(wc, target.x, target.y);

    // Bước C: Nhả debugger trên tab Subaccount trước khi chờ tab SSO mới
    detachTrustedDebugger(wc);

    const jumped = await deps.tabManager.waitForNewBanhangTab(
      profile.id,
      beforeTabIds,
      tabId,
      90_000,
      signal,
      profile.lane
    );
    if (!jumped) {
      if (wc.isDestroyed() || !deps.tabManager.getTab(tabId)) {
        return { ok: false, tabId, message: 'Tab trình duyệt đã đóng khi đang mở Kênh Bán Hàng.' };
      }
      return { ok: false, tabId, message: 'Hết 90s vẫn chưa thấy tab banhang.shopee.vn mở ra.' };
    }
    jumpedTabId = jumped.tabId;
  } finally {
    detachTrustedDebugger(wc);
  }

  if (!opts?.background) {
    deps.tabManager.activateTab(jumpedTabId);
  }
  await deps.tabManager.waitForTabFinishLoad(jumpedTabId, 25_000, signal);
  const pickerRes = await ensureShopPickerAfterSso(deps, profile, jumpedTabId, signal, opts);
  if (pickerRes.ok) {
    const finalTabId = pickerRes.tabId ?? jumpedTabId;
    if (tabId !== finalTabId && deps.tabManager.getTab(tabId)) {
      deps.tabManager.closeTab(tabId);
    }
    deps.tabManager.closeSubaccountAndLoginTabs(
      profile.id,
      finalTabId,
      {
        activate: !opts?.background
      },
      profile.lane
    );
    if (!opts?.background) {
      deps.tabManager.activateTab(finalTabId);
    }
  }
  return pickerRes;
}

export async function readShopListFromPicker(
  deps: ShopPickerFlowDeps,
  profile: BrowserProfileDto,
  pickerTabId: string,
  signal?: AbortSignal,
  opts?: { background?: boolean }
): Promise<FlowActionResult> {
  if (profile.loginType !== 'subaccount') {
    return readDirectShopFromTab(deps, profile, pickerTabId, signal, opts);
  }
  const wc = deps.tabManager.getWebContents(pickerTabId);
  if (!wc) return { ok: false, message: 'Không tìm thấy tab /portal/shop.' };

  if (!isShopPickerUrl(wc.getURL())) {
    deps.onLog('info', 'picker', `[${profile.name}] Điều hướng về /portal/shop...`);
    await wc.loadURL('https://banhang.shopee.vn/portal/shop').catch(() => undefined);
    await deps.tabManager.waitForTabFinishLoad(pickerTabId, 25_000, signal);
  }

  const attn0 = checkAttention(deps, pickerTabId);
  if (attn0) return attn0;

  if (!opts?.background) {
    deps.tabManager.activateTab(pickerTabId);
  }
  const ready = await waitForPickerRows(deps, pickerTabId, 20_000, signal);
  if (!ready) {
    const attn = checkAttention(deps, pickerTabId);
    if (attn) return attn;
    return { ok: false, tabId: pickerTabId, message: 'Không thấy dòng shop (tr[data-row-key]) trên /portal/shop.' };
  }

  const collected = new Map<string, PickerShopEntry>();
  let complete = false;
  let startedOnPage1 = false;

  await ensureTrustedDebugger(wc);
  try {
    const firstPageRes = await goToFirstPickerPage(deps, pickerTabId, signal);
    if (firstPageRes.needsHuman) return firstPageRes.needsHuman;
    startedOnPage1 = firstPageRes.onPage1;
    if (!startedOnPage1) {
      deps.onLog('warn', 'picker', `[${profile.name}] Không chắc chắn đang ở trang 1 — sẽ đánh dấu complete=false.`);
    }

    let lastSig = '';
    for (let page = 1; page <= MAX_PICKER_PAGES; page++) {
      if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
      const attn = checkAttention(deps, pickerTabId);
      if (attn) return attn;

      const st = await waitForPickerReady(deps, pickerTabId, 15_000, signal);
      if (!st) {
        deps.onLog('warn', 'picker', `Trang ${page} chưa tải xong bảng shop.`);
        break;
      }

      if (page > 1 && st.rowSig === lastSig) {
        deps.onLog('warn', 'picker', `Chữ ký bảng lặp lại ở trang ${page} (${st.rowSig}) — dừng phân trang.`);
        break;
      }
      lastSig = st.rowSig;

      const rawJson = await execPageFn(wc, pageScanShopList);
      const rows = JSON.parse(rawJson || '[]') as PickerShopRow[];
      let added = 0;
      for (const r of rows) {
        if (!r.rowKey) continue;
        if (!collected.has(r.rowKey)) added++;
        collected.set(r.rowKey, {
          rowKey: r.rowKey,
          name: r.name || r.rowKey,
          login: r.login || ''
        });
      }
      deps.onLog('info', 'picker', `[${profile.name}] Trang ${st.activePage || page}: ${rows.length} dòng (+${added} mới, tổng ${collected.size}).`);

      if (!st.hasPager) {
        complete = true;
        break;
      }

      const nextBtn = await execPageFn(wc, pageLocateShopPagerNext);
      if (!nextBtn) {
        complete = startedOnPage1 && st.activePage !== '';
        break;
      }

      const changeRes = await clickPagerAndWaitChange(
        deps,
        pickerTabId,
        () => execPageFn(wc, pageLocateShopPagerNext),
        st.rowSig,
        st.activePage,
        signal
      );
      if (changeRes.needsHuman) return changeRes.needsHuman;
      if (!changeRes.moved) {
        const dump = await execPageFn(wc, pageDumpShopPager, [400]).catch(() => '');
        deps.onLog('warn', 'picker', `Không chuyển được sang trang kế sau trang ${page}. Pager: ${dump}`);
        break;
      }
    }

    // Best-effort quay về trang 1
    await goToFirstPickerPage(deps, pickerTabId, signal).catch(() => undefined);
  } finally {
    detachTrustedDebugger(wc);
  }

  const shops = [...collected.values()];
  try {
    await deps.sidecar.upsertShopsFromPicker(profile.id, shops, complete);
    deps.onShopsChanged(profile.id);
    deps.onLog(
      'success',
      'picker',
      `[${profile.name}] Đã lưu ${shops.length} shop vào SQLite (complete=${complete}).`
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    deps.onLog('error', 'sidecar', `Lưu danh sách shop lỗi: ${msg}`);
    return { ok: false, tabId: pickerTabId, shopCount: shops.length, complete, message: `Đọc ${shops.length} shop nhưng lưu SQLite lỗi: ${msg}` };
  }

  return {
    ok: true,
    tabId: pickerTabId,
    shopCount: shops.length,
    complete,
    message: `Đã đọc và lưu ${shops.length} shop${complete ? '' : ' (chưa hoàn tất phân trang)'}.`
  };
}

export async function openShopFromPicker(
  deps: ShopPickerFlowDeps,
  profile: BrowserProfileDto,
  pickerTabId: string,
  rowKey: string,
  signal?: AbortSignal,
  opts?: { background?: boolean }
): Promise<FlowActionResult> {
  if (profile.loginType !== 'subaccount') {
    const wc = deps.tabManager.getWebContents(pickerTabId);
    if (!wc) return { ok: false, message: 'Không tìm thấy tab Kênh Người bán.' };
    if (!isBanhangUrl(wc.getURL()) || isBanhang404OrPickerUrl(wc.getURL())) {
      await wc.loadURL(SELLER_HOME_URL).catch(() => undefined);
      await deps.tabManager.waitForTabFinishLoad(pickerTabId, 25_000, signal);
    }
    const attn = checkAttention(deps, pickerTabId);
    if (attn) return attn;
    if (!opts?.background) {
      deps.tabManager.activateTab(pickerTabId);
    }
    return {
      ok: true,
      tabId: pickerTabId,
      sameTab: true,
      message: 'Đã mở Kênh Người bán (tài khoản trực tiếp).'
    };
  }
  const wc = deps.tabManager.getWebContents(pickerTabId);
  if (!wc) return { ok: false, message: 'Không tìm thấy tab /portal/shop.' };

  if (!isShopPickerUrl(wc.getURL())) {
    await wc.loadURL('https://banhang.shopee.vn/portal/shop').catch(() => undefined);
    await deps.tabManager.waitForTabFinishLoad(pickerTabId, 25_000, signal);
  }

  const attn0 = checkAttention(deps, pickerTabId);
  if (attn0) return attn0;

  if (!opts?.background) {
    deps.tabManager.activateTab(pickerTabId);
  }
  const ready = await waitForPickerRows(deps, pickerTabId, 20_000, signal);
  if (!ready) {
    return { ok: false, tabId: pickerTabId, message: 'Chưa thấy bảng chọn shop trên /portal/shop.' };
  }

  let foundOnCurrent = false;
  let beforeTabIds = new Set<string>();

  await ensureTrustedDebugger(wc);
  try {
    foundOnCurrent = await execPageFn(wc, pageScrollDetailIntoView, [rowKey]);

    if (!foundOnCurrent) {
      const firstPageRes = await goToFirstPickerPage(deps, pickerTabId, signal);
      if (firstPageRes.needsHuman) return firstPageRes.needsHuman;
      for (let page = 1; page <= MAX_PICKER_PAGES; page++) {
        if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
        if (wc.isDestroyed() || !deps.tabManager.getTab(pickerTabId)) {
          return { ok: false, tabId: pickerTabId, message: 'Tab trình duyệt đã đóng.' };
        }
        const attn = checkAttention(deps, pickerTabId);
        if (attn) return attn;
        foundOnCurrent = await execPageFn(wc, pageScrollDetailIntoView, [rowKey]);
        if (foundOnCurrent) break;
        const st = await execPageFn(wc, pageShopPickerState);
        if (!st.hasPager) break;
        const nextBtn = await execPageFn(wc, pageLocateShopPagerNext);
        if (!nextBtn) break;
        const moved = await clickPagerAndWaitChange(
          deps,
          pickerTabId,
          () => execPageFn(wc, pageLocateShopPagerNext),
          st.rowSig,
          st.activePage,
          signal
        );
        if (moved.needsHuman) return moved.needsHuman;
        if (!moved.moved) break;
      }
    }

    if (!foundOnCurrent) {
      return { ok: false, tabId: pickerTabId, message: `Không tìm thấy dòng shop "${rowKey}" trong /portal/shop.` };
    }

    await sleep(200, signal);
    const attnBeforeClick = checkAttention(deps, pickerTabId);
    if (attnBeforeClick) return attnBeforeClick;
    const rect = await execPageFn(wc, pageLocateDetailRect, [rowKey]);
    if (!rect) {
      return { ok: false, tabId: pickerTabId, message: `Không đo được tọa độ nút "Chi tiết" của shop "${rowKey}".` };
    }

    beforeTabIds = deps.tabManager.getTabIdsForProfile(profile.id, profile.lane);
    deps.onLog('info', 'picker', `[${profile.name}] Bấm "Chi tiết" shop ${rowKey} (${rect.x}, ${rect.y})...`);
    await trustedClick(wc, rect.x, rect.y);
  } finally {
    detachTrustedDebugger(wc);
  }

  const jumped = await deps.tabManager.waitForNewBanhangTab(
    profile.id,
    beforeTabIds,
    pickerTabId,
    30_000,
    signal,
    profile.lane
  );
  if (!jumped) {
    if (wc.isDestroyed() || !deps.tabManager.getTab(pickerTabId)) {
      return { ok: false, tabId: pickerTabId, message: 'Tab trình duyệt đã đóng khi đang mở shop.' };
    }
    return { ok: false, tabId: pickerTabId, message: `Hết 30s chưa thấy tab shop "${rowKey}" mở ra.` };
  }

  if (!opts?.background) {
    deps.tabManager.activateTab(jumped.tabId);
  }
  await deps.tabManager.waitForTabFinishLoad(jumped.tabId, 25_000, signal);

  const attnAfter = checkAttention(deps, jumped.tabId);
  if (attnAfter) return { ...attnAfter, sameTab: jumped.sameTab };

  const shopWc = deps.tabManager.getWebContents(jumped.tabId);
  const expectedShopId = parseExpectedShopId(rowKey);
  let shopId: number | null = null;
  let shopName: string | null = null;

  if (shopWc) {
    const closeOrphanIfNeeded = () => {
      if (!jumped.sameTab && deps.tabManager.getTab(jumped.tabId)) {
        deps.tabManager.closeTab(jumped.tabId);
      }
    };
    let info: Awaited<ReturnType<typeof readShopInfoOnly>>;
    try {
      info = await readShopInfoOnly(shopWc, deps.sessionManager, profile.partitionKey, {
        expectedShopId,
        signal,
        onLog: deps.onLog,
        logPrefix: `[${profile.name}] `
      });
    } catch (err) {
      closeOrphanIfNeeded();
      throw err;
    }
    if (signal?.aborted) {
      closeOrphanIfNeeded();
      throw new Error('Đã dừng bởi người dùng');
    }
    if (!info.ok && info.error) {
      const errLower = info.error.toLowerCase();
      const isAuthOrHuman =
        errLower.includes('401') ||
        errLower.includes('403') ||
        errLower.includes('opaqueredirect') ||
        errLower.includes('/verify') ||
        errLower.includes('/login') ||
        errLower.includes('đăng nhập') ||
        errLower.includes('xác minh');
      if (isAuthOrHuman) {
        deps.tabManager.activateTab(jumped.tabId);
        return {
          ok: false,
          needsHuman: true,
          tabId: jumped.tabId,
          sameTab: jumped.sameTab,
          message: info.error
        };
      }
    }
    if (info.mismatch) {
      const msg = info.error ?? `Tab chưa chuyển đúng sang shop #${expectedShopId}.`;
      deps.onLog('warn', 'picker', `[${profile.name}] ${msg}`);
      closeOrphanIfNeeded();
      return {
        ok: false,
        tabId: jumped.tabId,
        sameTab: jumped.sameTab,
        message: msg
      };
    }
    if (info.ok && info.shopId && (expectedShopId === null || info.shopId === expectedShopId)) {
      shopId = info.shopId;
      shopName = info.shopName ?? null;
      try {
        await deps.sidecar.updateShopInfo({
          profileId: profile.id,
          rowKey,
          shopId,
          shopName
        });
        deps.onShopsChanged(profile.id);
      } catch (err) {
        deps.onLog('warn', 'sidecar', `Cập nhật shopId lỗi: ${err instanceof Error ? err.message : String(err)}`);
      }
      deps.onLog('success', 'picker', `[${profile.name}] Đã mở shop ${shopName ?? ''} (#${shopId}).`);
    } else {
      deps.onLog('warn', 'picker', `[${profile.name}] Đã mở tab shop nhưng chưa đọc được shop_info: ${info.error ?? ''}`);
    }
  }

  return {
    ok: true,
    tabId: jumped.tabId,
    sameTab: jumped.sameTab,
    shopId,
    shopName,
    message: shopId ? `Đã mở shop ${shopName ?? ''} (#${shopId}).` : `Đã mở tab shop ${rowKey}.`
  };
}
