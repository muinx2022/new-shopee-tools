import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  FlowProgressState,
  ProfileLane,
  TabStateDto
} from '@new-shopee-tools/shared-contracts';
import { formatActiveFlowSummary, hasActiveFlows } from './flow-status-utils';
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

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? null,
    [tabs, activeTabId]
  );
  const anyFlowRunning = useMemo(() => hasActiveFlows(progress), [progress]);
  const activeFlowSummary = useMemo(() => formatActiveFlowSummary(progress), [progress]);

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
    void api.browser.listTabs().then((res) => {
      setTabs(res.tabs);
      setActiveTabId(res.activeTabId);
    });
    void api.flows.getProgress().then(setProgress);
    const offTabs = api.events.onTabsChanged((payload) => {
      setTabs(payload.tabs);
      setActiveTabId(payload.activeTabId);
    });
    const offProgress = api.events.onProgress(setProgress);
    return () => {
      offTabs();
      offProgress();
    };
  }, [api]);

  useEffect(() => {
    if (activeTab) {
      setUrlInput(activeTab.url);
      document.title = `${activeTab.profileName} [${TAB_LANE_BADGE[activeTab.lane]}] — ${activeTab.title || activeTab.url} — New Shopee Tools`;
    } else {
      setUrlInput('');
      document.title = 'New Shopee Tools — Trình duyệt Đa Hồ Sơ';
    }
  }, [activeTab]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;

    const sendBounds = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        void api.browser.setViewportBounds({
          x: Math.round(r.left),
          y: Math.round(r.top),
          width: Math.round(r.width),
          height: Math.round(r.height)
        });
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
    void api.browser.navigate(activeTabId, urlInput.trim());
  };

  return (
    <div className="browser-window-shell">
      <div className="tab-strip">
        {tabs.length === 0 && <span className="muted">Chưa có tab trình duyệt nào mở</span>}
        {tabs.map((tab) => (
          <div
            key={tab.id}
            className={`browser-tab ${tab.id === activeTabId ? 'active' : ''} ${tab.attentionRequired ? 'attention' : ''}`}
            onClick={() => void api.browser.activateTab(tab.id)}
            title={`${tab.profileName} [${TAB_LANE_BADGE[tab.lane]}] — ${tab.url}`}
          >
            <span className="badge badge-lane">{tab.profileName.slice(0, 8)}</span>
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
                void api.browser.closeTab(tab.id);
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
            onClick={() => void api.browser.closeAllTabs()}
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
          onClick={() => activeTabId && void api.browser.goBack(activeTabId)}
          title="Quay lại"
        >
          ←
        </button>
        <button
          type="button"
          className="btn btn-xs"
          disabled={!activeTab?.canGoForward}
          onClick={() => activeTabId && void api.browser.goForward(activeTabId)}
          title="Tiến tới"
        >
          →
        </button>
        <button
          type="button"
          className="btn btn-xs"
          disabled={!activeTab}
          onClick={() => activeTabId && void api.browser.reload(activeTabId)}
          title="Tải lại"
        >
          ↻
        </button>
        <input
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
          onClick={() => activeTabId && void api.browser.toggleDevTools(activeTabId)}
        >
          DevTools
        </button>
        <button
          type="button"
          className="btn btn-xs"
          title="Chỉ ẩn cửa sổ trình duyệt — các tab và tác vụ vẫn tiếp tục chạy ngầm"
          onClick={() => void api.browser.hideWindow()}
        >
          Ẩn chạy ngầm
        </button>
        <button
          type="button"
          className="btn btn-xs btn-danger"
          title="Dừng toàn bộ việc đang chạy, đóng hết tab và đóng cửa sổ trình duyệt"
          onClick={() => void api.browser.stopAndClose()}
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
              onClick={() => void api.flows.stopActiveFlow('all')}
            >
              ⏹ Dừng việc đang làm
            </button>
            <button
              type="button"
              className="btn btn-xs btn-danger"
              title="Dừng toàn bộ việc đang chạy, đóng hết tab và đóng cửa sổ trình duyệt"
              onClick={() => void api.browser.stopAndClose()}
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
