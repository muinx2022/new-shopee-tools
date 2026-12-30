import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  FlowProgressState,
  ProfileLane,
  TabStateDto
} from '@new-shopee-tools/shared-contracts';
import { formatActiveFlowSummary, hasActiveFlows } from './flow-status-utils';
import { formatTabProfileBadge } from './tab-badge-utils';
import {
  applyUiThemeToDocument,
  DEFAULT_UI_THEME,
  readStoredUiTheme,
  resolveUiTheme,
  UI_THEME_STORAGE_KEY,
  type UiTheme
} from './theme';

const TAB_LANE_BADGE: Record<ProfileLane, string> = {
  xem: 'SP',
  orders: 'Đơn',
  marketing: 'MKT',
  harvest: 'Scrape'
};

export function BrowserWindowApp(): React.ReactElement {
  const api = window.shopeeApp;

  const [uiTheme, setUiTheme] = useState<UiTheme>(() => {
    try {
      return readStoredUiTheme(window.localStorage);
    } catch {
      return DEFAULT_UI_THEME;
    }
  });
  const [tabs, setTabs] = useState<TabStateDto[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [progress, setProgress] = useState<FlowProgressState>({
    running: false,
    action: null,
    message: 'Sẵn sàng'
  });
  const [urlInput, setUrlInput] = useState('');
  const [switchingHarvestAcc, setSwitchingHarvestAcc] = useState(false);
  const [uiError, setUiError] = useState<string | null>(null);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const prevActiveTabIdRef = useRef<string | null>(null);

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? null,
    [tabs, activeTabId]
  );
  const activeTabSyncId = activeTab?.id ?? null;
  const activeTabSyncUrl = activeTab?.url ?? '';
  const activeTabProfileName = activeTab?.profileName ?? null;
  const activeTabLane = activeTab?.lane ?? null;
  const activeTabTitle = activeTab?.title ?? '';
  const anyFlowRunning = useMemo(() => hasActiveFlows(progress), [progress]);
  const activeFlowSummary = useMemo(() => formatActiveFlowSummary(progress), [progress]);

  const reportError = (label: string, err: unknown) => {
    setUiError(`${label}: ${err instanceof Error ? err.message : String(err)}`);
  };

  useEffect(() => {
    applyUiThemeToDocument(uiTheme, document);
  }, [uiTheme]);

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === UI_THEME_STORAGE_KEY) {
        setUiTheme(resolveUiTheme(e.newValue));
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  useEffect(() => {
    let active = true;
    void api.browser
      .listTabs()
      .then((res) => {
        if (!active) return;
        setTabs(res.tabs);
        setActiveTabId(res.activeTabId);
      })
      .catch((err) => {
        if (active) reportError('Không tải được danh sách tab', err);
      });
    void api.flows
      .getProgress()
      .then((next) => {
        if (active) setProgress(next);
      })
      .catch((err) => {
        if (active) reportError('Không đọc được tiến độ luồng', err);
      });
    const offTabs = api.events.onTabsChanged((payload) => {
      setTabs(payload.tabs);
      setActiveTabId(payload.activeTabId);
    });
    const offProgress = api.events.onProgress(setProgress);
    return () => {
      active = false;
      offTabs();
      offProgress();
    };
  }, [api]);

  useEffect(() => {
    const tabChanged = prevActiveTabIdRef.current !== activeTabSyncId;
    prevActiveTabIdRef.current = activeTabSyncId;
    if (!activeTabSyncId) {
      setUrlInput('');
      return;
    }
    if (!tabChanged && urlInputRef.current === document.activeElement) {
      return;
    }
    setUrlInput(activeTabSyncUrl);
  }, [activeTabSyncId, activeTabSyncUrl]);

  useEffect(() => {
    if (activeTabSyncId && activeTabProfileName && activeTabLane) {
      document.title = `${activeTabProfileName} [${TAB_LANE_BADGE[activeTabLane]}] — ${activeTabTitle || activeTabSyncUrl} — New Shopee Tools`;
    } else {
      document.title = 'New Shopee Tools — Trình duyệt Đa Hồ Sơ';
    }
  }, [
    activeTabSyncId,
    activeTabProfileName,
    activeTabLane,
    activeTabTitle,
    activeTabSyncUrl
  ]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;

    const sendBounds = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        void api.browser
          .setViewportBounds({
            x: Math.round(r.left),
            y: Math.round(r.top),
            width: Math.round(r.width),
            height: Math.round(r.height)
          })
          .catch(() => undefined);
      }
    };

    sendBounds();
    const rafId = window.requestAnimationFrame(sendBounds);
    const ro = new ResizeObserver(sendBounds);
    ro.observe(el);
    window.addEventListener('resize', sendBounds);

    return () => {
      window.cancelAnimationFrame(rafId);
      ro.disconnect();
      window.removeEventListener('resize', sendBounds);
    };
  }, [api, activeTabId, uiError, anyFlowRunning]);

  const handleNavigateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeTabId || !urlInput.trim()) return;
    void api.browser
      .navigate(activeTabId, urlInput.trim())
      .catch((err) => reportError('Không điều hướng được URL', err));
  };

  return (
    <div className="browser-window-shell">
      <div className="tab-strip">
        {tabs.length === 0 && <span className="muted">Chưa có tab trình duyệt nào mở</span>}
        {tabs.map((tab) => (
          <div
            key={tab.id}
            className={`browser-tab ${tab.id === activeTabId ? 'active' : ''} ${tab.attentionRequired ? 'attention' : ''}`}
            onClick={() =>
              void api.browser
                .activateTab(tab.id)
                .catch((err) => reportError('Không chuyển được tab', err))
            }
            title={`${tab.profileName} [${TAB_LANE_BADGE[tab.lane]}] — ${tab.url}`}
          >
            <span className="badge badge-lane tab-profile-badge">{formatTabProfileBadge(tab)}</span>
            <span className="badge badge-lane" title={`Mục: ${tab.lane}`}>
              {TAB_LANE_BADGE[tab.lane]}
            </span>
            {tab.isLoading && <span>⏳</span>}
            <span className="tab-title">{tab.title || tab.url}</span>
            {tab.attentionRequired && (
              <span className="attention-badge">
                ⚠️ {tab.attentionRequired === 'verify' ? 'Xác minh' : 'Đăng nhập'}
              </span>
            )}
            <button
              type="button"
              className="tab-close"
              title="Đóng tab"
              onClick={(e) => {
                e.stopPropagation();
                void api.browser
                  .closeTab(tab.id)
                  .catch((err) => reportError('Không đóng được tab', err));
              }}
            >
              ×
            </button>
          </div>
        ))}
        {tabs.length > 0 && (
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            style={{ marginLeft: 'auto' }}
            title="Đóng toàn bộ tab đang mở"
            onClick={() =>
              void api.browser
                .closeAllTabs()
                .catch((err) => reportError('Không đóng hết được tab', err))
            }
          >
            Đóng hết ({tabs.length})
          </button>
        )}
      </div>

      <form className="nav-bar" onSubmit={handleNavigateSubmit}>
        <button
          type="button"
          className="btn btn-xs"
          disabled={!activeTab?.canGoBack}
          onClick={() =>
            activeTabId &&
            void api.browser
              .goBack(activeTabId)
              .catch((err) => reportError('Không quay lại được', err))
          }
          title="Quay lại"
        >
          ←
        </button>
        <button
          type="button"
          className="btn btn-xs"
          disabled={!activeTab?.canGoForward}
          onClick={() =>
            activeTabId &&
            void api.browser
              .goForward(activeTabId)
              .catch((err) => reportError('Không tiến tới được', err))
          }
          title="Tiến tới"
        >
          →
        </button>
        <button
          type="button"
          className="btn btn-xs"
          disabled={!activeTab}
          onClick={() =>
            activeTabId &&
            void api.browser
              .reload(activeTabId)
              .catch((err) => reportError('Không tải lại được tab', err))
          }
          title="Tải lại"
        >
          ↻
        </button>
        <input
          ref={urlInputRef}
          className="url-input"
          value={urlInput}
          onChange={(e) => setUrlInput(e.target.value)}
          placeholder="Nhập URL và nhấn Enter..."
          disabled={!activeTabId}
        />
        {activeTab &&
          activeTab.lane === 'harvest' &&
          activeTab.profileId < 0 &&
          activeTab.profileId > -1_000_000 && (
            <button
              type="button"
              className="btn btn-xs btn-danger"
              disabled={switchingHarvestAcc}
              title="Đánh dấu acc Buyer hiện tại bị lỗi (403 / Captcha / Verify), đóng tab và đổi sang acc khác"
              onClick={async () => {
                const accountId = -activeTab.profileId;
                setSwitchingHarvestAcc(true);
                try {
                  await api.harvest.switchErrorAccount({
                    accountId,
                    currentUrl: activeTab.url || null
                  });
                } catch (err) {
                  setUiError(
                    `Đổi acc thất bại: ${err instanceof Error ? err.message : String(err)}`
                  );
                } finally {
                  setSwitchingHarvestAcc(false);
                }
              }}
            >
              {switchingHarvestAcc ? 'Đang đổi...' : '⚠ Đổi acc khác'}
            </button>
          )}
        <button
          type="button"
          className="btn btn-xs"
          disabled={!activeTabId}
          onClick={() =>
            activeTabId &&
            void api.browser
              .toggleDevTools(activeTabId)
              .catch((err) => reportError('Không mở/đóng được DevTools', err))
          }
        >
          DevTools
        </button>
        <button
          type="button"
          className="btn btn-xs"
          title="Chỉ ẩn cửa sổ trình duyệt — các tab và tác vụ vẫn tiếp tục chạy ngầm"
          onClick={() =>
            void api.browser
              .hideWindow()
              .catch((err) => reportError('Không ẩn được cửa sổ trình duyệt', err))
          }
        >
          Ẩn chạy ngầm
        </button>
        <button
          type="button"
          className="btn btn-xs btn-danger"
          title="Dừng toàn bộ việc đang chạy, đóng hết tab và đóng cửa sổ trình duyệt"
          onClick={() =>
            void api.browser
              .stopAndClose()
              .catch((err) => reportError('Đóng tiến trình thất bại', err))
          }
        >
          ✕ Đóng tiến trình
        </button>
      </form>

      {anyFlowRunning && (
        <div className="global-flow-bar" role="status" aria-live="polite">
          <span className="global-flow-bar-msg" title={activeFlowSummary}>
            ⏳ {activeFlowSummary}
          </span>
          <div className="row" style={{ gap: 6, flexShrink: 0 }}>
            <button
              type="button"
              className="btn btn-xs btn-stop-now"
              title="Dừng toàn bộ tác vụ tự động đang chạy (giữ nguyên các tab đang mở)"
              onClick={() =>
                void api.flows
                  .stopActiveFlow('all')
                  .catch((err) => reportError('Dừng tác vụ thất bại', err))
              }
            >
              ⏹ Dừng việc đang làm
            </button>
            <button
              type="button"
              className="btn btn-xs btn-danger"
              title="Dừng toàn bộ việc đang chạy, đóng hết tab và đóng cửa sổ trình duyệt"
              onClick={() =>
                void api.browser
                  .stopAndClose()
                  .catch((err) => reportError('Đóng tiến trình thất bại', err))
              }
            >
              ✕ Đóng tiến trình
            </button>
          </div>
        </div>
      )}

      {uiError && (
        <div className="error-banner" role="alert" style={{ margin: '6px 8px 0' }}>
          <span style={{ flex: 1 }}>{uiError}</span>
          <button type="button" className="btn btn-xs btn-ghost" onClick={() => setUiError(null)}>
            ×
          </button>
        </div>
      )}

      <div ref={viewportRef} className="viewport-slot">
        {!activeTab && (
          <div className="empty-state">
            <div className="empty-icon">S</div>
            <div className="empty-title">Trình duyệt Đa Hồ Sơ Độc Lập</div>
            <div className="empty-desc">
              Mở tài khoản hoặc shop từ cửa sổ <strong>Điều khiển chính</strong> để duyệt trên
              mỗi phiên cô lập <code>session.fromPartition</code> riêng.
              <br />
              Bấm <strong>Ẩn chạy ngầm</strong> để giữ các tab và luồng tự động tiếp tục chạy;
              bấm <strong>×</strong> hoặc <strong>✕ Đóng tiến trình</strong> để dừng toàn bộ tác
              vụ và đóng hết tab.
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
