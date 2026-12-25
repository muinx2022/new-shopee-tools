import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserWindow, WebContentsView, type Session, type WebContents } from 'electron';
import type {
  BrowserProfileDto,
  TabAttention,
  TabRole,
  TabStateDto,
  ViewportBounds
} from '@new-shopee-tools/shared-contracts';
import { decidePopupAction, type PopupDecision } from './popup-policy';
import type { SessionManager } from './session-manager';
import { classifyShopeeTabAlert, isBanhangUrl, isShopPickerUrl, isSubaccountUrl } from './shopee-url-classifier';
import { TermsModalWatcher, isShopTermsWatchEligibleUrl } from './flows/terms-modal-dismisser';
import { shouldStopWaitingForNewTab, sleepAbortable } from './tab-wait-helpers';
import { detachTrustedDebugger } from './trusted-input';

export { decidePopupAction, shouldStopWaitingForNewTab, sleepAbortable, type PopupDecision };

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export interface ManagedTab {
  state: TabStateDto;
  profile: BrowserProfileDto;
  view: WebContentsView;
  openerTabId: string | null;
}

export interface TabManagerCallbacks {
  onTabsChanged: (payload: { tabs: TabStateDto[]; activeTabId: string | null }) => void;
  onLog: (level: 'info' | 'warn' | 'error' | 'success', source: string, message: string) => void;
  onAttention: (tab: TabStateDto, attention: Exclude<TabAttention, null>) => void;
  onSubaccountSettled?: (tab: TabStateDto) => void;
}

export class TabManager {
  private tabs = new Map<string, ManagedTab>();
  private activeTabId: string | null = null;
  private attachedTabId: string | null = null;
  private overlayVisible = false;
  private viewportBounds: ViewportBounds = { x: 400, y: 84, width: 1000, height: 760 };
  private readonly browserTabPreloadPath = join(__dirname, '../preload/browser-tab.cjs');
  private readonly termsModalWatcher: TermsModalWatcher;

  constructor(
    private readonly mainWindow: BrowserWindow,
    private readonly sessionManager: SessionManager,
    private readonly callbacks: TabManagerCallbacks
  ) {
    this.termsModalWatcher = new TermsModalWatcher({ onLog: callbacks.onLog });
  }

  private inferRole(url: string, fallback: TabRole = 'general'): TabRole {
    if (isShopPickerUrl(url)) return 'picker';
    if (isBanhangUrl(url)) {
      if (fallback === 'picker' && !/cnsc_shop_id=\d+/i.test(url)) return 'picker';
      return 'shop';
    }
    return fallback === 'picker' ? 'general' : fallback;
  }

  private emitTabsChanged(): void {
    this.callbacks.onTabsChanged(this.listTabs());
  }

  listTabs(): { tabs: TabStateDto[]; activeTabId: string | null } {
    return {
      tabs: [...this.tabs.values()].map((t) => ({ ...t.state })),
      activeTabId: this.activeTabId
    };
  }

  getTab(tabId: string): ManagedTab | undefined {
    return this.tabs.get(tabId);
  }

  getTabIdsForProfile(profileId: number): Set<string> {
    const ids = new Set<string>();
    for (const [id, tab] of this.tabs.entries()) {
      if (tab.profile.id === profileId) ids.add(id);
    }
    return ids;
  }

  getActiveTabIdForProfile(profileId: number): string | null {
    if (this.activeTabId) {
      const active = this.tabs.get(this.activeTabId);
      if (active && active.profile.id === profileId && !active.view.webContents.isDestroyed()) {
        return active.state.id;
      }
    }
    for (const tab of this.tabs.values()) {
      if (tab.profile.id === profileId && !tab.view.webContents.isDestroyed()) {
        return tab.state.id;
      }
    }
    return null;
  }

  findPickerTab(profileId: number): ManagedTab | null {
    for (const tab of this.tabs.values()) {
      if (tab.profile.id === profileId && !tab.view.webContents.isDestroyed() && isShopPickerUrl(tab.state.url)) {
        return tab;
      }
    }
    for (const tab of this.tabs.values()) {
      if (tab.profile.id === profileId && !tab.view.webContents.isDestroyed() && tab.state.role === 'picker') {
        return tab;
      }
    }
    return null;
  }

  findSubaccountTab(profileId: number): ManagedTab | null {
    for (const tab of this.tabs.values()) {
      if (
        tab.profile.id === profileId &&
        !tab.view.webContents.isDestroyed() &&
        tab.state.url.toLowerCase().includes('subaccount.shopee.com')
      ) {
        return tab;
      }
    }
    return null;
  }

  setViewportBounds(bounds: ViewportBounds): void {
    this.viewportBounds = {
      x: Math.max(0, Math.round(bounds.x)),
      y: Math.max(0, Math.round(bounds.y)),
      width: Math.max(0, Math.round(bounds.width)),
      height: Math.max(0, Math.round(bounds.height))
    };
    if (this.viewportBounds.width > 0 && this.viewportBounds.height > 0) {
      for (const t of this.tabs.values()) {
        if (!t.view.webContents.isDestroyed()) {
          t.view.setBounds(this.viewportBounds);
        }
      }
    }
    this.syncActiveViewAttachment();
  }

  private hasActiveHumanAttentionTab(): boolean {
    return (
      this.activeTabId !== null &&
      Boolean(this.tabs.get(this.activeTabId)?.state.attentionRequired)
    );
  }

  setOverlayVisible(visible: boolean): void {
    this.overlayVisible = visible;
    this.syncActiveViewAttachment();
  }

  private syncActiveViewAttachment(): void {
    if (this.mainWindow.isDestroyed()) return;
    const contentView = this.mainWindow.contentView;
    const targetId = this.overlayVisible ? null : this.activeTabId;

    if (this.attachedTabId && this.attachedTabId !== targetId) {
      const prev = this.tabs.get(this.attachedTabId);
      if (prev) {
        try {
          contentView.removeChildView(prev.view);
        } catch {
          // ignore if already detached
        }
      }
      this.attachedTabId = null;
    }

    if (!targetId) return;
    const tab = this.tabs.get(targetId);
    if (!tab || tab.view.webContents.isDestroyed()) return;

    if (this.attachedTabId !== targetId) {
      try {
        contentView.addChildView(tab.view);
        this.attachedTabId = targetId;
      } catch {
        // ignore
      }
    }
    if (this.viewportBounds.width > 0 && this.viewportBounds.height > 0) {
      tab.view.setBounds(this.viewportBounds);
    }
  }

  async openTab(
    profile: BrowserProfileDto,
    url: string,
    opts: { activate?: boolean; role?: TabRole; openerTabId?: string | null } = {}
  ): Promise<TabStateDto> {
    if (this.mainWindow.isDestroyed()) {
      throw new Error('Cửa sổ chính đã đóng');
    }
    const ses = await this.sessionManager.getOrConfigureSession(profile);
    if (this.mainWindow.isDestroyed()) {
      throw new Error('Cửa sổ chính đã đóng');
    }
    const tabId = randomUUID();
    const view = new WebContentsView({
      webPreferences: {
        session: ses,
        preload: this.browserTabPreloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
        backgroundThrottling: false
      }
    });
    if (this.viewportBounds.width > 0 && this.viewportBounds.height > 0) {
      view.setBounds(this.viewportBounds);
    }

    const cleanUa = this.sessionManager.getCleanUserAgent();
    if (cleanUa) {
      view.webContents.setUserAgent(cleanUa);
    }

    const state: TabStateDto = {
      id: tabId,
      profileId: profile.id,
      profileName: profile.name,
      lane: profile.lane,
      partitionKey: profile.partitionKey,
      url,
      title: url,
      isLoading: true,
      canGoBack: false,
      canGoForward: false,
      attentionRequired: classifyShopeeTabAlert(url),
      role: opts.role ?? this.inferRole(url)
    };

    const managed: ManagedTab = {
      state,
      profile,
      view,
      openerTabId: opts.openerTabId ?? null
    };

    this.tabs.set(tabId, managed);
    this.wireWebContents(managed, ses);

    const shouldActivate = opts.activate !== false;
    if (
      !this.activeTabId ||
      (shouldActivate && (!this.hasActiveHumanAttentionTab() || state.attentionRequired !== null))
    ) {
      this.activeTabId = tabId;
    }
    this.syncActiveViewAttachment();
    this.emitTabsChanged();

    void view.webContents.loadURL(url).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('ERR_ABORTED')) {
        this.callbacks.onLog('warn', 'browser', `[${profile.name}] Không tải được ${url}: ${msg}`);
      }
    });

    return { ...state };
  }

  /**
   * Nhận nuôi WebContents popup gốc do Electron tạo qua windowOpenHandler.createWindow,
   * giữ nguyên Referer, POST body và window.opener (bắt buộc cho luồng SSO Shopee).
   */
  registerAdoptedPopupTab(
    profile: BrowserProfileDto,
    view: WebContentsView,
    ses: Session,
    initialUrl: string,
    openerTabId: string
  ): WebContents {
    const wc = view.webContents;
    const cleanUa = this.sessionManager.getCleanUserAgent();
    if (cleanUa && !wc.isDestroyed()) {
      wc.setUserAgent(cleanUa);
    }

    const tabId = randomUUID();
    const resolvedUrl = (initialUrl || '').trim() || (!wc.isDestroyed() ? wc.getURL() : '') || 'about:blank';
    const state: TabStateDto = {
      id: tabId,
      profileId: profile.id,
      profileName: profile.name,
      lane: profile.lane,
      partitionKey: profile.partitionKey,
      url: resolvedUrl,
      title: resolvedUrl !== 'about:blank' ? resolvedUrl : 'Đang tải...',
      isLoading: true,
      canGoBack: false,
      canGoForward: false,
      attentionRequired: classifyShopeeTabAlert(resolvedUrl),
      role: this.inferRole(resolvedUrl)
    };

    const managed: ManagedTab = {
      state,
      profile,
      view,
      openerTabId
    };

    this.tabs.set(tabId, managed);
    if (this.viewportBounds.width > 0 && this.viewportBounds.height > 0) {
      view.setBounds(this.viewportBounds);
    }
    this.wireWebContents(managed, ses);
    if (!this.activeTabId || !this.hasActiveHumanAttentionTab() || state.attentionRequired !== null) {
      this.activeTabId = tabId;
    }
    this.syncActiveViewAttachment();
    this.emitTabsChanged();
    this.callbacks.onLog('info', 'popup', `[${profile.name}] Nhận nuôi popup gốc vào tab nội bộ: ${resolvedUrl}`);

    return wc;
  }

  private wireWebContents(managed: ManagedTab, ses: Session): void {
    const wc = managed.view.webContents;

    const refreshStateFromWc = (newUrl?: string, alertMode: 'none' | 'verify-only' | 'settled' = 'none') => {
      if (wc.isDestroyed()) return;
      const curUrl = newUrl ?? wc.getURL();
      const prevAttention = managed.state.attentionRequired;
      const attention = classifyShopeeTabAlert(curUrl);

      managed.state.url = curUrl;
      managed.state.canGoBack = wc.navigationHistory?.canGoBack?.() ?? wc.canGoBack();
      managed.state.canGoForward = wc.navigationHistory?.canGoForward?.() ?? wc.canGoForward();
      managed.state.attentionRequired = attention;
      managed.state.role = this.inferRole(curUrl, managed.state.role);

      const shouldNotifyVerify = attention === 'verify' && alertMode !== 'none' && attention !== prevAttention;
      const shouldNotifyLogin =
        attention === 'login' && alertMode === 'settled' && !wc.isLoading() && attention !== prevAttention;

      if (shouldNotifyVerify || shouldNotifyLogin) {
        this.callbacks.onLog(
          'warn',
          'human-gate',
          attention === 'verify'
            ? `[${managed.profile.name}] Phát hiện trang xác minh (/verify) — chuyển tab để người dùng xử lý trực tiếp.`
            : `[${managed.profile.name}] Phát hiện trang đăng nhập — chuyển tab để người dùng đăng nhập.`
        );
        this.activateTab(managed.state.id, { force: true });
        this.callbacks.onAttention({ ...managed.state }, attention);
      }

      this.emitTabsChanged();
    };

    const notifySubaccountIfSettled = (urlOverride?: string) => {
      if (wc.isDestroyed() || wc.isLoading()) return;
      const curUrl = urlOverride ?? wc.getURL();
      if (isSubaccountUrl(curUrl) && classifyShopeeTabAlert(curUrl) === null) {
        this.callbacks.onSubaccountSettled?.({ ...managed.state, url: curUrl });
      }
    };

    wc.on('did-start-loading', () => {
      managed.state.isLoading = true;
      this.termsModalWatcher.cancelTab(managed.state.id);
      this.emitTabsChanged();
    });

    wc.on('did-stop-loading', () => {
      managed.state.isLoading = false;
      refreshStateFromWc(undefined, 'settled');
      notifySubaccountIfSettled();
      if (!wc.isDestroyed()) {
        this.termsModalWatcher.watchTab(managed.state.id, wc, managed.profile.name, 'load');
      }
    });

    wc.on('page-title-updated', (_event, title) => {
      managed.state.title = title || managed.state.url;
      this.emitTabsChanged();
    });

    wc.on('did-navigate', (_event, url) => {
      refreshStateFromWc(url, 'verify-only');
      if (!isShopTermsWatchEligibleUrl(url)) {
        this.termsModalWatcher.cancelTab(managed.state.id);
      }
    });

    wc.on('did-navigate-in-page', (_event, url) => {
      refreshStateFromWc(url, 'verify-only');
      notifySubaccountIfSettled(url);
      if (isShopTermsWatchEligibleUrl(url)) {
        this.termsModalWatcher.watchTab(managed.state.id, wc, managed.profile.name, 'navigate-in-page');
      } else {
        this.termsModalWatcher.cancelTab(managed.state.id);
      }
    });

    wc.on('did-redirect-navigation', (_event, url) => {
      refreshStateFromWc(url, 'verify-only');
    });

    wc.on('did-finish-load', () => {
      managed.state.isLoading = false;
      refreshStateFromWc(undefined, 'settled');
      notifySubaccountIfSettled();
      if (!wc.isDestroyed()) {
        this.termsModalWatcher.watchTab(managed.state.id, wc, managed.profile.name, 'load');
      }
    });

    wc.on('render-process-gone', (_event, details) => {
      this.callbacks.onLog(
        'warn',
        'browser',
        `[${managed.profile.name}] Tiến trình renderer của tab bị dừng (${details.reason}, exitCode=${details.exitCode}).`
      );
    });

    wc.once('destroyed', () => {
      const id = managed.state.id;
      this.termsModalWatcher.cancelTab(id);
      if (!this.tabs.has(id)) return;
      if (this.attachedTabId === id && !this.mainWindow.isDestroyed()) {
        try {
          this.mainWindow.contentView.removeChildView(managed.view);
        } catch {
          // ignore
        }
        this.attachedTabId = null;
      }
      this.tabs.delete(id);
      if (this.activeTabId === id) {
        const remaining = [...this.tabs.keys()];
        this.activeTabId = remaining.length > 0 ? remaining[remaining.length - 1] : null;
      }
      this.syncActiveViewAttachment();
      this.emitTabsChanged();
    });

    wc.setWindowOpenHandler((details) => {
      const decision = decidePopupAction(details.url);
      if (decision.mode !== 'native-tab') {
        this.callbacks.onLog('warn', 'popup', `[${managed.profile.name}] Chặn popup scheme không hỗ trợ: ${details.url}`);
        return { action: 'deny' };
      }

      return {
        action: 'allow',
        outlivesOpener: true,
        overrideBrowserWindowOptions: {
          show: false,
          webPreferences: {
            session: ses,
            preload: this.browserTabPreloadPath,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            spellcheck: false,
            backgroundThrottling: false
          }
        },
        createWindow: (options) => {
          const raw = options as Electron.BrowserWindowConstructorOptions & { webContents?: WebContents };
          const popupView = new WebContentsView({
            webPreferences: raw.webPreferences,
            ...(raw.webContents ? { webContents: raw.webContents } : {})
          });
          return this.registerAdoptedPopupTab(
            managed.profile,
            popupView,
            ses,
            details.url || 'about:blank',
            managed.state.id
          );
        }
      };
    });
  }

  activateTab(tabId: string, opts?: { force?: boolean }): void {
    const target = this.tabs.get(tabId);
    if (!target) return;
    if (
      !opts?.force &&
      this.activeTabId !== tabId &&
      this.hasActiveHumanAttentionTab() &&
      target.state.attentionRequired === null
    ) {
      return;
    }
    this.activeTabId = tabId;
    this.syncActiveViewAttachment();
    this.emitTabsChanged();
    if (!target.view.webContents.isDestroyed() && !target.view.webContents.isLoading()) {
      this.termsModalWatcher.watchTab(tabId, target.view.webContents, target.profile.name, 'activate');
    }
  }

  setTabAttention(tabId: string, attention: TabAttention): void {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    tab.state.attentionRequired = attention;
    if (attention !== null) {
      this.activeTabId = tabId;
      this.syncActiveViewAttachment();
    }
    this.emitTabsChanged();
  }

  closeTab(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab) return;

    this.termsModalWatcher.cancelTab(tabId);
    detachTrustedDebugger(tab.view.webContents);

    if (this.attachedTabId === tabId && !this.mainWindow.isDestroyed()) {
      try {
        this.mainWindow.contentView.removeChildView(tab.view);
      } catch {
        // ignore
      }
      this.attachedTabId = null;
    }

    this.tabs.delete(tabId);

    if (!tab.view.webContents.isDestroyed()) {
      tab.view.webContents.close();
    }

    if (this.activeTabId === tabId) {
      const remaining = [...this.tabs.keys()];
      this.activeTabId = remaining.length > 0 ? remaining[remaining.length - 1] : null;
    }

    this.syncActiveViewAttachment();
    this.emitTabsChanged();
  }

  closeSubaccountAndLoginTabs(profileId: number, keepTabId: string): number {
    const toClose: string[] = [];
    for (const tab of this.tabs.values()) {
      if (tab.profile.id !== profileId || tab.state.id === keepTabId) continue;
      if (
        isSubaccountUrl(tab.state.url) ||
        tab.state.attentionRequired === 'login' ||
        isShopPickerUrl(tab.state.url)
      ) {
        toClose.push(tab.state.id);
      }
    }
    for (const tabId of toClose) {
      this.closeTab(tabId);
    }
    if (this.tabs.has(keepTabId)) {
      this.activateTab(keepTabId);
    }
    return toClose.length;
  }

  navigate(tabId: string, rawUrl: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.view.webContents.isDestroyed()) return;
    let url = rawUrl.trim();
    if (!url) return;
    if (!/^https?:\/\//i.test(url)) {
      url = `https://${url}`;
    }
    void tab.view.webContents.loadURL(url).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('ERR_ABORTED')) {
        this.callbacks.onLog('warn', 'browser', `Điều hướng lỗi: ${msg}`);
      }
    });
  }

  goBack(tabId: string): void {
    const wc = this.tabs.get(tabId)?.view.webContents;
    if (!wc || wc.isDestroyed()) return;
    if (wc.navigationHistory?.canGoBack?.()) {
      wc.navigationHistory.goBack();
    } else if (wc.canGoBack()) {
      wc.goBack();
    }
  }

  goForward(tabId: string): void {
    const wc = this.tabs.get(tabId)?.view.webContents;
    if (!wc || wc.isDestroyed()) return;
    if (wc.navigationHistory?.canGoForward?.()) {
      wc.navigationHistory.goForward();
    } else if (wc.canGoForward()) {
      wc.goForward();
    }
  }

  reload(tabId: string): void {
    const wc = this.tabs.get(tabId)?.view.webContents;
    if (!wc || wc.isDestroyed()) return;
    wc.reload();
  }

  toggleDevTools(tabId: string): void {
    const wc = this.tabs.get(tabId)?.view.webContents;
    if (!wc || wc.isDestroyed()) return;
    if (wc.isDevToolsOpened()) {
      wc.closeDevTools();
    } else {
      wc.openDevTools({ mode: 'detach' });
    }
  }

  updateProfileMetadata(profile: BrowserProfileDto): void {
    let changed = false;
    for (const tab of this.tabs.values()) {
      if (tab.profile.id === profile.id) {
        tab.profile = profile;
        tab.state.profileName = profile.name;
        tab.state.lane = profile.lane;
        changed = true;
      }
    }
    if (changed) this.emitTabsChanged();
  }

  async waitForTabFinishLoad(tabId: string, timeoutMs = 25_000, signal?: AbortSignal): Promise<void> {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.view.webContents.isDestroyed()) return;
    const wc = tab.view.webContents;
    if (!wc.isLoading()) return;

    await new Promise<void>((resolveWait, rejectWait) => {
      let done = false;
      const cleanup = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        wc.removeListener('did-finish-load', onDone);
        wc.removeListener('did-stop-loading', onDone);
        wc.removeListener('destroyed', onDone);
        signal?.removeEventListener('abort', onAbort);
      };
      const onDone = () => {
        cleanup();
        resolveWait();
      };
      const onAbort = () => {
        cleanup();
        rejectWait(new Error('Đã dừng bởi người dùng'));
      };
      const timer = setTimeout(() => {
        cleanup();
        resolveWait();
      }, timeoutMs);

      wc.once('did-finish-load', onDone);
      wc.once('did-stop-loading', onDone);
      wc.once('destroyed', onDone);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async waitForNewBanhangTab(
    profileId: number,
    beforeTabIds: Set<string>,
    openerTabId: string | null,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<{ tabId: string; sameTab: boolean } | null> {
    const deadline = Date.now() + timeoutMs;
    const openerStartUrl = openerTabId ? (this.tabs.get(openerTabId)?.state.url ?? '') : '';

    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');

      let hasLiveNewTab = false;
      let profileTabCount = 0;

      for (const [id, tab] of this.tabs.entries()) {
        if (tab.profile.id !== profileId || tab.view.webContents.isDestroyed()) continue;
        profileTabCount++;
        if (!beforeTabIds.has(id)) {
          hasLiveNewTab = true;
          const url = tab.state.url;
          if (isBanhangUrl(url)) {
            return { tabId: id, sameTab: false };
          }
          if (
            !tab.state.isLoading &&
            url.toLowerCase().includes('accounts.shopee.vn') &&
            classifyShopeeTabAlert(url) === 'login'
          ) {
            return { tabId: id, sameTab: false };
          }
        }
      }

      const opener = openerTabId ? this.tabs.get(openerTabId) : undefined;
      const hasLiveOpener = Boolean(opener && !opener.view.webContents.isDestroyed());

      if (
        opener &&
        hasLiveOpener &&
        opener.state.url !== openerStartUrl &&
        isBanhangUrl(opener.state.url)
      ) {
        if (!isShopPickerUrl(openerStartUrl) || !isShopPickerUrl(opener.state.url)) {
          return { tabId: openerTabId!, sameTab: true };
        }
      }

      if (
        shouldStopWaitingForNewTab({
          openerTabId,
          hasLiveOpener,
          hasLiveNewTab,
          profileTabCount
        })
      ) {
        return null;
      }

      await sleepAbortable(300, signal);
    }

    return null;
  }

  destroyAll(): void {
    this.termsModalWatcher.cancelAll();
    for (const tab of [...this.tabs.values()]) {
      detachTrustedDebugger(tab.view.webContents);
      if (this.attachedTabId === tab.state.id && !this.mainWindow.isDestroyed()) {
        try {
          this.mainWindow.contentView.removeChildView(tab.view);
        } catch {
          // ignore
        }
      }
      if (!tab.view.webContents.isDestroyed()) {
        tab.view.webContents.close();
      }
    }
    this.tabs.clear();
    this.attachedTabId = null;
    this.activeTabId = null;
  }

  getWebContents(tabId: string): WebContents | null {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.view.webContents.isDestroyed()) return null;
    return tab.view.webContents;
  }
}
