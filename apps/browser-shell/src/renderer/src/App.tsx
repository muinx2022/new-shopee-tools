import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BrowserProfileDto,
  DiscoveredShopDto,
  FlowLogEntry,
  FlowProgressState,
  HubConfigDto,
  HubTestResultDto,
  LoginType,
  LogLevel,
  ProfileLane,
  SidecarPingResultDto,
  SyncLatestSnapshotResultDto,
  TabStateDto
} from '@new-shopee-tools/shared-contracts';
import { HarvestPanel } from './harvest/HarvestPanel';
import { MarketingPanel } from './marketing/MarketingPanel';
import { OrdersPanel } from './orders/OrdersPanel';
import { ProductManPanel } from './product-man/ProductManPanel';
import {
  applyUiThemeToDocument,
  DEFAULT_UI_THEME,
  persistUiTheme,
  readStoredUiTheme,
  type UiTheme
} from './theme';

type ControlTab = 'profiles' | 'productMan' | 'orders' | 'marketing' | 'harvest' | 'roadmap' | 'hub';
type SplitRatio = 'third' | 'half';

const SPLIT_RATIO_STORAGE_KEY = 'nst.layout.splitRatio.v2';

interface ProfileFormState {
  mode: 'closed' | 'create' | 'edit';
  id?: number;
  name: string;
  lane: ProfileLane;
  loginType: LoginType;
  subaccountUser: string;
  proxyUrl: string;
  notes: string;
}

const EMPTY_FORM: ProfileFormState = {
  mode: 'closed',
  name: '',
  lane: 'xem',
  loginType: 'subaccount',
  subaccountUser: '',
  proxyUrl: '',
  notes: ''
};

const ROADMAP_MODULES: Array<{
  stage: string;
  title: string;
  lane: string;
  status?: string;
  done?: boolean;
  desc: string;
}> = [
  {
    stage: 'Giai đoạn 2',
    title: 'Product Man (Quản lý sản phẩm)',
    lane: 'xem',
    status: 'Hoàn thành (M1–M4)',
    done: true,
    desc: 'Đồng bộ & quản trị vòng đời SP live/draft/vi phạm, xoá theo xác nhận (M1), xuất Excel hàng loạt (M2), auto upload nhiều shop (M3) và gắn video tự động (M4).'
  },
  {
    stage: 'Giai đoạn 3',
    title: 'Check đơn & Xử lý đơn',
    lane: 'orders',
    status: 'Hoàn thành (O1–O4)',
    done: true,
    desc: 'Hoàn tất Check đơn chỉ đọc & đơn trả hàng (O1), đổi địa chỉ & chuẩn bị hàng kèm cảnh báo (O2), lưu/xác thực/tải lại phiếu PDF (O3), đồng bộ Google Sheet, merge cảnh báo Hub & khóa đa máy (O4).'
  },
  {
    stage: 'Giai đoạn 4',
    title: 'Marketing (KM / Combo / Flash Sale)',
    lane: 'marketing',
    status: 'Hoàn thành',
    done: true,
    desc: 'Điều phối lịch chạy Chương trình của Shop, Combo Khuyến Mãi và Flash Sale trên tab Seller Centre cô lập.'
  },
  {
    stage: 'Giai đoạn 5',
    title: 'Scrape Data & Harvest',
    lane: 'harvest',
    status: 'Hoàn thành',
    done: true,
    desc: 'Thu thập dữ liệu sản phẩm/đối thủ theo từng lane proxy riêng biệt, lưu SQLite cục bộ và đẩy báo cáo tập trung.'
  }
];

function formatTime(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString('vi-VN', { hour12: false });
  } catch {
    return iso;
  }
}

function formatMaskedProxy(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return 'IP trực tiếp';
  try {
    const parsed = new URL(trimmed);
    const scheme = parsed.protocol.toLowerCase();
    const hostPort = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
    if (parsed.username) {
      let user = parsed.username;
      try {
        user = decodeURIComponent(user);
      } catch {
        // keep encoded
      }
      return `Proxy: ${scheme}//${user}:***@${hostPort}`;
    }
    if (parsed.password) {
      return `Proxy: ${scheme}//:***@${hostPort}`;
    }
    return `Proxy: ${scheme}//${hostPort}`;
  } catch {
    return 'Proxy: (không hợp lệ)';
  }
}

export function App(): React.ReactElement {
  const api = window.shopeeApp;

  const [activeControlTab, setActiveControlTab] = useState<ControlTab>('profiles');
  const [ordersVisited, setOrdersVisited] = useState(false);
  const [marketingVisited, setMarketingVisited] = useState(false);
  const [harvestVisited, setHarvestVisited] = useState(false);
  const [splitRatio, setSplitRatio] = useState<SplitRatio>(() => {
    try {
      const saved = window.localStorage.getItem(SPLIT_RATIO_STORAGE_KEY);
      return saved === 'half' || saved === 'third' ? saved : 'half';
    } catch {
      return 'half';
    }
  });
  const [uiTheme, setUiTheme] = useState<UiTheme>(() => {
    try {
      return readStoredUiTheme(window.localStorage);
    } catch {
      return DEFAULT_UI_THEME;
    }
  });
  const [sidecarStatus, setSidecarStatus] = useState<{
    connected: boolean;
    lastError: string | null;
    info: SidecarPingResultDto | null;
  }>({ connected: false, lastError: null, info: null });

  const [profiles, setProfiles] = useState<BrowserProfileDto[]>([]);
  const [selectedProfileId, setSelectedProfileId] = useState<number | null>(null);
  const selectedProfileIdRef = useRef<number | null>(null);
  const [profileForm, setProfileForm] = useState<ProfileFormState>(EMPTY_FORM);
  const [profileBusy, setProfileBusy] = useState(false);
  const [uiError, setUiError] = useState<string | null>(null);

  const [shops, setShops] = useState<DiscoveredShopDto[]>([]);
  const [shopSearch, setShopSearch] = useState('');
  const [selectedRowKeys, setSelectedRowKeys] = useState<Set<string>>(new Set());
  const [pushToHub, setPushToHub] = useState(false);

  const [inspectedShopId, setInspectedShopId] = useState<number | null>(null);
  const inspectedShop = useMemo(
    () => (inspectedShopId === null ? null : shops.find((s) => s.id === inspectedShopId) ?? null),
    [shops, inspectedShopId]
  );
  const [inspectedSnapshot, setInspectedSnapshot] = useState<SyncLatestSnapshotResultDto | null>(null);
  const loadShopsReqRef = useRef(0);
  const inspectReqRef = useRef(0);

  const [tabs, setTabs] = useState<TabStateDto[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [urlInput, setUrlInput] = useState('');

  const [progress, setProgress] = useState<FlowProgressState>({
    running: false,
    action: null,
    message: 'Sẵn sàng'
  });

  const [hubConfig, setHubConfig] = useState<HubConfigDto>({
    baseUrl: 'https://api.schedra.net',
    hasToken: false,
    tokenMasked: '',
    machineCode: '',
    autoPushSync: false
  });
  const [hubTokenInput, setHubTokenInput] = useState('');
  const [hubTestResult, setHubTestResult] = useState<HubTestResultDto | null>(null);
  const [hubBusy, setHubBusy] = useState(false);

  const [logs, setLogs] = useState<FlowLogEntry[]>([]);
  const [logOpen, setLogOpen] = useState(true);
  const [logFilter, setLogFilter] = useState<'all' | LogLevel>('all');
  const logEndRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);

  const activeTab = useMemo(() => tabs.find((t) => t.id === activeTabId) ?? null, [tabs, activeTabId]);
  const selectedProfile = useMemo(
    () => profiles.find((p) => p.id === selectedProfileId) ?? null,
    [profiles, selectedProfileId]
  );
  const busyProfileIdSet = useMemo(
    () => new Set(progress.busyProfileIds ?? []),
    [progress.busyProfileIds]
  );
  const selectedProfileBusy = Boolean(selectedProfile && busyProfileIdSet.has(selectedProfile.id));
  const xemUiBusy = progress.running || selectedProfileBusy;

  const filteredShops = useMemo(() => {
    const q = shopSearch.trim().toLowerCase();
    if (!q) return shops;
    return shops.filter(
      (s) =>
        (s.shopName ?? '').toLowerCase().includes(q) ||
        (s.shopLogin ?? '').toLowerCase().includes(q) ||
        s.rowKey.toLowerCase().includes(q) ||
        String(s.shopId ?? '').includes(q)
    );
  }, [shops, shopSearch]);

  const filteredLogs = useMemo(() => {
    if (logFilter === 'all') return logs;
    return logs.filter((l) => l.level === logFilter);
  }, [logs, logFilter]);

  const loadProfiles = useCallback(async () => {
    try {
      const list = await api.profiles.list();
      setProfiles(list);
      setSelectedProfileId((prev) => {
        if (prev !== null && list.some((p) => p.id === prev)) return prev;
        return null;
      });
    } catch {
      // sidecar may still be booting
    }
  }, [api]);

  const loadShops = useCallback(
    async (profileId: number) => {
      const reqId = ++loadShopsReqRef.current;
      try {
        const list = await api.shops.list(profileId);
        if (loadShopsReqRef.current !== reqId) return;
        setShops(list);
        setSelectedRowKeys((prev) => {
          const validKeys = new Set(list.map((s) => s.rowKey));
          let changed = false;
          const next = new Set<string>();
          for (const k of prev) {
            if (validKeys.has(k)) next.add(k);
            else changed = true;
          }
          return changed ? next : prev;
        });
      } catch (err) {
        if (loadShopsReqRef.current !== reqId) return;
        setShops([]);
        setSelectedRowKeys(new Set());
        setUiError(`Không tải được danh sách shop: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [api]
  );

  const loadHubConfig = useCallback(async () => {
    try {
      const cfg = await api.hub.getConfig();
      setHubConfig(cfg);
    } catch {
      // ignore if sidecar disconnected
    }
  }, [api]);

  // Initial load & subscriptions
  useEffect(() => {
    void api.sidecar.getStatus().then((st) => {
      setSidecarStatus(st);
      if (st.connected) {
        void loadProfiles();
        void loadHubConfig();
      }
    });
    void api.browser.listTabs().then((res) => {
      setTabs(res.tabs);
      setActiveTabId(res.activeTabId);
    });
    void api.flows.getProgress().then(setProgress);

    const offTabs = api.events.onTabsChanged((payload) => {
      setTabs(payload.tabs);
      setActiveTabId(payload.activeTabId);
    });
    const offLog = api.events.onLog((entry) => {
      setLogs((prev) => [...prev.slice(-499), entry]);
    });
    const offProgress = api.events.onProgress(setProgress);
    const offShops = api.events.onShopsChanged((profileId) => {
      if (selectedProfileIdRef.current === profileId) {
        void loadShops(profileId);
      }
      void loadProfiles();
    });
    const offSidecar = api.events.onSidecarStatus((status) => {
      setSidecarStatus(status);
      if (status.connected) {
        void loadProfiles();
        void loadHubConfig();
      }
    });

    return () => {
      offTabs();
      offLog();
      offProgress();
      offShops();
      offSidecar();
    };
  }, [api, loadProfiles, loadShops, loadHubConfig]);

  useEffect(() => {
    selectedProfileIdRef.current = selectedProfileId;
    setSelectedRowKeys(new Set());
    setInspectedShopId(null);
    setInspectedSnapshot(null);
    if (selectedProfileId !== null) {
      void loadShops(selectedProfileId);
    } else {
      loadShopsReqRef.current += 1;
      setShops([]);
    }
  }, [selectedProfileId, loadShops]);

  useEffect(() => {
    const reqId = ++inspectReqRef.current;
    if (!inspectedShop || !inspectedShop.shopId) {
      setInspectedSnapshot(null);
      return;
    }
    setInspectedSnapshot(null);
    const sampleLimit = activeControlTab === 'productMan' ? 2000 : 50;
    void api.shops
      .getLatestSnapshot(inspectedShop.shopId, sampleLimit)
      .then((latest) => {
        if (inspectReqRef.current !== reqId) return;
        setInspectedSnapshot(latest);
      })
      .catch((err) => {
        if (inspectReqRef.current !== reqId) return;
        setInspectedSnapshot(null);
        setUiError(`Không đọc được ảnh chụp shop: ${err instanceof Error ? err.message : String(err)}`);
      });
  }, [api, activeControlTab, inspectedShop?.id, inspectedShop?.shopId, inspectedShop?.lastSyncAt]);

  useEffect(() => {
    if (activeTab) {
      setUrlInput(activeTab.url);
    } else {
      setUrlInput('');
    }
  }, [activeTab?.id, activeTab?.url]);

  useEffect(() => {
    if (logOpen) {
      logEndRef.current?.scrollIntoView({ block: 'end' });
    }
  }, [logs.length, logOpen]);

  useEffect(() => {
    try {
      window.localStorage.setItem(SPLIT_RATIO_STORAGE_KEY, splitRatio);
    } catch {
      // ignore storage errors
    }
  }, [splitRatio]);

  useEffect(() => {
    applyUiThemeToDocument(uiTheme, document);
    try {
      persistUiTheme(uiTheme, window.localStorage);
    } catch {
      // ignore storage errors
    }
  }, [uiTheme]);

  // Track viewport placeholder bounds and sync to Electron Main WebContentsView
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;

    const sendBounds = () => {
      const r = el.getBoundingClientRect();
      void api.browser.setViewportBounds({
        x: Math.round(r.left),
        y: Math.round(r.top),
        width: Math.round(r.width),
        height: Math.round(r.height)
      });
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
  }, [api, activeTabId, splitRatio]);

  const runUiAction = useCallback(async (label: string, fn: () => Promise<unknown>) => {
    setUiError(null);
    try {
      await fn();
    } catch (err) {
      setUiError(`${label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, []);

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = profileForm.name.trim();
    if (!name) return;

    setProfileBusy(true);
    setUiError(null);
    try {
      const saved = await api.profiles.save({
        id: profileForm.mode === 'edit' ? profileForm.id ?? null : null,
        name,
        lane: profileForm.lane,
        loginType: profileForm.loginType,
        subaccountUser: profileForm.subaccountUser.trim() || null,
        proxyUrl: profileForm.proxyUrl.trim() || null,
        notes: profileForm.notes.trim() || null
      });
      await loadProfiles();
      if (profileForm.mode === 'create') {
        setSelectedProfileId(saved.id);
      }
      setProfileForm(EMPTY_FORM);
    } catch (err) {
      setUiError(`Lưu hồ sơ thất bại: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setProfileBusy(false);
    }
  };

  const handleEditSelectedProfile = () => {
    if (!selectedProfile) return;
    setUiError(null);
    setProfileForm({
      mode: 'edit',
      id: selectedProfile.id,
      name: selectedProfile.name,
      lane: selectedProfile.lane,
      loginType: selectedProfile.loginType,
      subaccountUser: selectedProfile.subaccountUser ?? '',
      proxyUrl: selectedProfile.proxyUrl ?? '',
      notes: selectedProfile.notes ?? ''
    });
  };

  const handleDeleteSelectedProfile = async () => {
    if (!selectedProfile) return;
    if (!window.confirm(`Xoá hồ sơ "${selectedProfile.name}" và toàn bộ shop liên quan trong SQLite?`)) {
      return;
    }
    setProfileBusy(true);
    setUiError(null);
    try {
      await api.profiles.delete(selectedProfile.id);
      await loadProfiles();
    } catch (err) {
      setUiError(`Xoá hồ sơ thất bại: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setProfileBusy(false);
    }
  };

  const handleInspectShop = (shop: DiscoveredShopDto) => {
    setInspectedShopId(shop.id);
    if (!shop.shopId) {
      setInspectedSnapshot(null);
    }
  };

  const toggleShopCheck = (rowKey: string) => {
    setSelectedRowKeys((prev) => {
      const next = new Set(prev);
      if (next.has(rowKey)) next.delete(rowKey);
      else next.add(rowKey);
      return next;
    });
  };

  const toggleAllVisibleShops = () => {
    if (filteredShops.length === 0) return;
    const allSelected = filteredShops.every((s) => selectedRowKeys.has(s.rowKey));
    if (allSelected) {
      setSelectedRowKeys(new Set());
    } else {
      setSelectedRowKeys(new Set(filteredShops.map((s) => s.rowKey)));
    }
  };

  const handleNavigateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeTabId || !urlInput.trim()) return;
    void api.browser.navigate(activeTabId, urlInput.trim());
  };

  const handleSaveHub = async (e: React.FormEvent) => {
    e.preventDefault();
    setHubBusy(true);
    setUiError(null);
    try {
      const hasNewToken = hubTokenInput.trim().length > 0;
      const res = await api.hub.saveConfig({
        baseUrl: hubConfig.baseUrl.trim(),
        apiToken: hasNewToken ? hubTokenInput.trim() : null,
        keepExistingToken: !hasNewToken,
        machineCode: hubConfig.machineCode.trim(),
        autoPushSync: hubConfig.autoPushSync
      });
      setHubConfig(res.config);
      setHubTokenInput('');
    } catch (err) {
      setUiError(`Lưu cấu hình Hub thất bại: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setHubBusy(false);
    }
  };

  const handleTestHub = async () => {
    setHubBusy(true);
    setUiError(null);
    try {
      const res = await api.hub.testConnection();
      setHubTestResult(res);
    } catch (err) {
      setUiError(`Kiểm tra kết nối Hub thất bại: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setHubBusy(false);
    }
  };

  const sampleItems = useMemo(() => {
    return inspectedSnapshot?.sampleItems?.slice(0, 15) ?? [];
  }, [inspectedSnapshot]);

  return (
    <div className="app-shell" data-split={splitRatio}>
      {/* Left Control Panel */}
      <aside className="control-panel">
        <header className="panel-header">
          <div className="brand-group">
            <div className="brand-badge">NS</div>
            <div className="brand-text">
              <div className="brand-title">New Shopee Tools</div>
              <div className="brand-sub">Đa hồ sơ · Product Man · Check đơn · Marketing · Scrape Data</div>
            </div>
          </div>
          <div className="header-actions">
            <div className="split-toggle" role="group" aria-label="Tỷ lệ bố cục">
              <button
                type="button"
                className={`split-btn ${splitRatio === 'half' ? 'active' : ''}`}
                title="Chia đôi 1/2 điều khiển · 1/2 trình duyệt"
                aria-pressed={splitRatio === 'half'}
                onClick={() => setSplitRatio('half')}
              >
                1/2
              </button>
              <button
                type="button"
                className={`split-btn ${splitRatio === 'third' ? 'active' : ''}`}
                title="Bố cục 1/3 điều khiển · 2/3 trình duyệt"
                aria-pressed={splitRatio === 'third'}
                onClick={() => setSplitRatio('third')}
              >
                1/3
              </button>
            </div>
            <div className="split-toggle" role="group" aria-label="Giao diện Sáng / Tối">
              <button
                type="button"
                className={`split-btn ${uiTheme === 'light' ? 'active' : ''}`}
                title="Giao diện sáng"
                aria-pressed={uiTheme === 'light'}
                onClick={() => setUiTheme('light')}
              >
                ☀ Sáng
              </button>
              <button
                type="button"
                className={`split-btn ${uiTheme === 'dark' ? 'active' : ''}`}
                title="Giao diện tối"
                aria-pressed={uiTheme === 'dark'}
                onClick={() => setUiTheme('dark')}
              >
                🌙 Tối
              </button>
            </div>
            <div className="status-pill" title={sidecarStatus.lastError ?? sidecarStatus.info?.dbPath ?? ''}>
              <span className={`status-dot ${sidecarStatus.connected ? 'ok' : 'err'}`} />
              <span>{sidecarStatus.connected ? 'Sidecar OK' : 'Mất kết nối'}</span>
            </div>
          </div>
        </header>

        <nav className="panel-tabs">
          <button
            type="button"
            className={`panel-tab ${activeControlTab === 'profiles' ? 'active' : ''}`}
            onClick={() => setActiveControlTab('profiles')}
          >
            Hồ sơ & Shop
          </button>
          <button
            type="button"
            className={`panel-tab ${activeControlTab === 'productMan' ? 'active' : ''}`}
            onClick={() => setActiveControlTab('productMan')}
          >
            Product Man
          </button>
          <button
            type="button"
            className={`panel-tab ${activeControlTab === 'orders' ? 'active' : ''}`}
            onClick={() => {
              setOrdersVisited(true);
              setActiveControlTab('orders');
            }}
          >
            Check đơn
          </button>
          <button
            type="button"
            className={`panel-tab ${activeControlTab === 'marketing' ? 'active' : ''}`}
            onClick={() => {
              setMarketingVisited(true);
              setActiveControlTab('marketing');
            }}
          >
            Marketing
          </button>
          <button
            type="button"
            className={`panel-tab ${activeControlTab === 'harvest' ? 'active' : ''}`}
            onClick={() => {
              setHarvestVisited(true);
              setActiveControlTab('harvest');
            }}
          >
            Scrape Data
          </button>
          <button
            type="button"
            className={`panel-tab ${activeControlTab === 'roadmap' ? 'active' : ''}`}
            onClick={() => setActiveControlTab('roadmap')}
          >
            Lộ trình
          </button>
          <button
            type="button"
            className={`panel-tab ${activeControlTab === 'hub' ? 'active' : ''}`}
            onClick={() => setActiveControlTab('hub')}
          >
            Hub
          </button>
        </nav>

        {progress.running && (
          <div className="global-flow-bar" role="status" aria-live="polite">
            <span className="global-flow-bar-msg" title={progress.message}>
              ⏳ {progress.message}
              {progress.total ? ` (${progress.currentIndex ?? 0}/${progress.total})` : ''}
            </span>
            <button
              type="button"
              className="btn btn-xs btn-stop-now"
              onClick={() => void runUiAction('Dừng ngay', () => api.flows.stopActiveFlow())}
            >
              ⏹ Dừng ngay
            </button>
          </div>
        )}

        <div className="panel-body">
          {uiError && (
            <div className="error-banner" role="alert">
              <span style={{ flex: 1 }}>{uiError}</span>
              <button type="button" className="btn btn-xs btn-ghost" onClick={() => setUiError(null)}>
                ×
              </button>
            </div>
          )}

          {activeControlTab === 'profiles' && (
            <>
              {/* Profile Selector */}
              <section className="card">
                <div className="card-title-row">
                  <span className="card-title">Hồ sơ trình duyệt</span>
                  <div className="row">
                    <button
                      type="button"
                      className="btn btn-xs btn-primary"
                      onClick={() => {
                        setUiError(null);
                        setProfileForm({ ...EMPTY_FORM, mode: 'create' });
                      }}
                      disabled={!sidecarStatus.connected || profileBusy}
                    >
                      + Thêm
                    </button>
                    <button
                      type="button"
                      className="btn btn-xs"
                      onClick={handleEditSelectedProfile}
                      disabled={!selectedProfile || profileBusy}
                    >
                      Sửa
                    </button>
                    <button
                      type="button"
                      className="btn btn-xs btn-danger"
                      onClick={() => void handleDeleteSelectedProfile()}
                      disabled={!selectedProfile || profileBusy}
                    >
                      Xoá
                    </button>
                  </div>
                </div>

                <select
                  className="select"
                  value={selectedProfileId ?? ''}
                  onChange={(e) => setSelectedProfileId(e.target.value ? Number(e.target.value) : null)}
                >
                  <option value="">
                    {profiles.length === 0 ? '(Chưa có hồ sơ)' : '-- Vui lòng chọn acc --'}
                  </option>
                  {profiles.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} [{p.lane}] ({p.shopCount} shop)
                    </option>
                  ))}
                </select>

                {!selectedProfile && (
                  <div className="empty-profile-notice">Vui lòng chọn acc trước.</div>
                )}

                {selectedProfile && (
                  <div className="row-wrap muted">
                    <span className="badge badge-lane">{selectedProfile.lane}</span>
                    <span>{selectedProfile.loginType === 'subaccount' ? 'Subaccount' : 'Đăng nhập thẳng'}</span>
                    <span>•</span>
                    <span>{formatMaskedProxy(selectedProfile.proxyUrl)}</span>
                  </div>
                )}

                {profileForm.mode !== 'closed' && (
                  <form className="card" style={{ marginTop: 4 }} onSubmit={(e) => void handleSaveProfile(e)}>
                    <div className="card-title">{profileForm.mode === 'create' ? 'Tạo hồ sơ mới' : 'Sửa hồ sơ'}</div>
                    <div className="field">
                      <label>Tên hồ sơ</label>
                      <input
                        className="input"
                        required
                        value={profileForm.name}
                        onChange={(e) => setProfileForm((f) => ({ ...f, name: e.target.value }))}
                        placeholder="Ví dụ: Subaccount Team A"
                      />
                    </div>
                    <div className="grid-2">
                      <div className="field">
                        <label>Lane</label>
                        <select
                          className="select"
                          value={profileForm.lane}
                          onChange={(e) => setProfileForm((f) => ({ ...f, lane: e.target.value as ProfileLane }))}
                        >
                          <option value="xem">xem (Product Man)</option>
                          <option value="orders">orders (Check đơn)</option>
                          <option value="marketing">marketing</option>
                          <option value="harvest">harvest</option>
                        </select>
                      </div>
                      <div className="field">
                        <label>Kiểu đăng nhập</label>
                        <select
                          className="select"
                          value={profileForm.loginType}
                          onChange={(e) => setProfileForm((f) => ({ ...f, loginType: e.target.value as LoginType }))}
                        >
                          <option value="subaccount">Subaccount</option>
                          <option value="direct">Vào thẳng banhang</option>
                        </select>
                      </div>
                    </div>
                    <div className="field">
                      <label>Proxy URL (tuỳ chọn, vd: http://user:pass@ip:port)</label>
                      <input
                        className="input mono"
                        value={profileForm.proxyUrl}
                        onChange={(e) => setProfileForm((f) => ({ ...f, proxyUrl: e.target.value }))}
                        placeholder="Để trống = đi IP trực tiếp"
                      />
                    </div>
                    <div className="field">
                      <label>Ghi chú</label>
                      <textarea
                        className="textarea"
                        value={profileForm.notes}
                        onChange={(e) => setProfileForm((f) => ({ ...f, notes: e.target.value }))}
                      />
                    </div>
                    <div className="row" style={{ justifyContent: 'flex-end' }}>
                      <button type="button" className="btn btn-xs" disabled={profileBusy} onClick={() => setProfileForm(EMPTY_FORM)}>
                        Huỷ
                      </button>
                      <button type="submit" className="btn btn-xs btn-primary" disabled={profileBusy}>
                        {profileBusy ? 'Đang lưu...' : 'Lưu hồ sơ'}
                      </button>
                    </div>
                  </form>
                )}

                <div className="grid-2">
                  <button
                    type="button"
                    className="btn btn-shopee"
                    title="Mở Subaccount, vào thẳng danh sách shop (/portal/shop) và tự động đọc danh sách shop"
                    disabled={!selectedProfile || xemUiBusy}
                    onClick={() =>
                      selectedProfile &&
                      void runUiAction('Mở Subaccount', () => api.browser.openSubaccount(selectedProfile.id))
                    }
                  >
                    Mở Subaccount
                  </button>
                  <button
                    type="button"
                    className="btn"
                    title="Mở thẳng danh sách shop (/portal/shop)"
                    disabled={!selectedProfile || xemUiBusy}
                    onClick={() =>
                      selectedProfile &&
                      void runUiAction('Mở Kênh Bán Hàng', () => api.browser.openPortalShop(selectedProfile.id))
                    }
                  >
                    Mở Kênh Bán Hàng
                  </button>
                </div>
              </section>

              {/* Pilot Workflow Bar */}
              <section className="card">
                <div className="card-title">Luồng PoC (chỉ đọc GET)</div>
                <div className="row-wrap">
                  <button
                    type="button"
                    className="btn btn-xs btn-primary"
                    disabled={!selectedProfile || xemUiBusy}
                    onClick={() =>
                      selectedProfile &&
                      void runUiAction('Đọc DS Shop', () => api.flows.readShopList(selectedProfile.id))
                    }
                  >
                    1. Đọc DS Shop
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs btn-shopee"
                    disabled={!selectedProfile || xemUiBusy || selectedRowKeys.size === 0}
                    onClick={() =>
                      selectedProfile &&
                      void runUiAction('Đồng bộ SP chọn', () =>
                        api.flows.syncSelectedShops(selectedProfile.id, [...selectedRowKeys], {
                          pushToHub,
                          includeExtraLists: true
                        })
                      )
                    }
                  >
                    2. Đồng bộ SP chọn ({selectedRowKeys.size})
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs btn-ghost"
                    title="Chạy lại bước SSO từ Subaccount sang Kênh Bán Hàng nếu cần"
                    disabled={!selectedProfile || xemUiBusy}
                    onClick={() =>
                      selectedProfile &&
                      void runUiAction('SSO thủ công', () => api.flows.gotoSellerCentre(selectedProfile.id))
                    }
                  >
                    SSO thủ công
                  </button>
                  {progress.running && (
                    <button
                      type="button"
                      className="btn btn-xs btn-stop-now"
                      onClick={() => void runUiAction('Dừng ngay', () => api.flows.stopActiveFlow())}
                    >
                      ⏹ Dừng ngay
                    </button>
                  )}
                </div>

                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={pushToHub}
                    onChange={(e) => setPushToHub(e.target.checked)}
                  />
                  <span>Đẩy lên Hub sau khi đọc (mặc định TẮT)</span>
                </label>

                <div className={`progress-banner ${progress.needsHuman ? 'human' : ''}`}>
                  {progress.message}
                  {progress.total ? ` (${progress.currentIndex ?? 0}/${progress.total})` : ''}
                </div>
              </section>

              {/* Discovered Shops Table */}
              <section className="card">
                <div className="card-title-row">
                  <span className="card-title">Danh sách Shop ({filteredShops.length})</span>
                  <button
                    type="button"
                    className="btn btn-xs btn-ghost"
                    onClick={() => selectedProfileId !== null && void loadShops(selectedProfileId)}
                  >
                    Làm mới
                  </button>
                </div>

                <input
                  className="input"
                  placeholder="Tìm theo tên shop, login hoặc shopId..."
                  value={shopSearch}
                  onChange={(e) => setShopSearch(e.target.value)}
                />

                <div className="shop-list-wrap">
                  <table className="shop-table">
                    <thead>
                      <tr>
                        <th style={{ width: 24 }}>
                          <input
                            type="checkbox"
                            checked={
                              filteredShops.length > 0 && filteredShops.every((s) => selectedRowKeys.has(s.rowKey))
                            }
                            onChange={toggleAllVisibleShops}
                          />
                        </th>
                        <th>Shop / Login</th>
                        <th>Live / Nháp / VP</th>
                        <th style={{ width: 78 }}>Thao tác</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredShops.length === 0 && (
                        <tr>
                          <td colSpan={4} style={{ textAlign: 'center', color: 'var(--text-dim)', padding: 14 }}>
                            {!selectedProfile
                              ? 'Vui lòng chọn acc trước.'
                              : 'Chưa có shop nào. Bấm "Mở Subaccount" để tự động đồng bộ danh sách shop (hoặc "1. Đọc DS Shop" để làm mới).'}
                          </td>
                        </tr>
                      )}
                      {filteredShops.map((shop) => (
                        <tr
                          key={shop.id}
                          className={`shop-row ${inspectedShop?.id === shop.id ? 'selected' : ''}`}
                          onClick={() => handleInspectShop(shop)}
                        >
                          <td onClick={(e) => e.stopPropagation()}>
                            <input
                              type="checkbox"
                              checked={selectedRowKeys.has(shop.rowKey)}
                              onChange={() => toggleShopCheck(shop.rowKey)}
                            />
                          </td>
                          <td>
                            <div className="shop-name" title={shop.shopName ?? shop.rowKey}>
                              {shop.shopName || shop.rowKey}
                            </div>
                            <div className="shop-sub">
                              {shop.shopLogin || '-'} {shop.shopId ? `· #${shop.shopId}` : ''}
                            </div>
                          </td>
                          <td>
                            <div className="row" style={{ gap: 3, flexWrap: 'wrap' }}>
                              <span className="badge badge-live">{shop.lastSyncAt ? shop.liveCount : '-'}</span>
                              <span className="badge badge-draft">{shop.lastSyncAt ? shop.draftCount : '-'}</span>
                              <span className="badge badge-vp">{shop.lastSyncAt ? shop.violationCount : '-'}</span>
                            </div>
                          </td>
                          <td onClick={(e) => e.stopPropagation()}>
                            <div className="row" style={{ gap: 3 }}>
                              <button
                                type="button"
                                className="btn btn-xs"
                                title="Mở shop"
                                disabled={!selectedProfile || xemUiBusy}
                                onClick={() =>
                                  selectedProfile &&
                                  void runUiAction('Mở shop', () => api.flows.openShop(selectedProfile.id, shop.rowKey))
                                }
                              >
                                Mở
                              </button>
                              <button
                                type="button"
                                className="btn btn-xs btn-primary"
                                title="Đồng bộ SP chỉ-đọc"
                                disabled={!selectedProfile || xemUiBusy}
                                onClick={() =>
                                  selectedProfile &&
                                  void runUiAction('Đồng bộ SP', () =>
                                    api.flows.syncSingleShop(selectedProfile.id, shop.rowKey, {
                                      pushToHub,
                                      includeExtraLists: true
                                    })
                                  )
                                }
                              >
                                SP
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* Snapshot Inspector Drawer */}
                {inspectedShop && (
                  <div className="snapshot-box">
                    <div className="card-title-row">
                      <strong style={{ fontSize: 12 }}>
                        Ảnh chụp mới nhất: {inspectedShop.shopName || inspectedShop.rowKey}
                      </strong>
                      <button
                        type="button"
                        className="btn btn-xs btn-ghost"
                        onClick={() => setInspectedShopId(null)}
                      >
                        Đóng
                      </button>
                    </div>
                    {!inspectedSnapshot?.found || !inspectedSnapshot.summary ? (
                      <div className="muted">Chưa có bản đồng bộ SP nào cho shop này.</div>
                    ) : (
                      <>
                        <div className="row-wrap muted">
                          <span className="badge badge-live">Live: {inspectedSnapshot.summary.liveCount}</span>
                          <span className="badge badge-draft">Nháp: {inspectedSnapshot.summary.draftCount}</span>
                          <span className="badge badge-vp">VP: {inspectedSnapshot.summary.violationCount}</span>
                          <span>Chờ duyệt: {inspectedSnapshot.summary.reviewingCount}</span>
                          <span>• {inspectedSnapshot.summary.pushedToHub ? 'Đã đẩy Hub' : 'Local SQLite'}</span>
                        </div>
                        {sampleItems.length > 0 && (
                          <div style={{ maxHeight: 150, overflowY: 'auto' }}>
                            <table className="sku-mini-table">
                              <thead>
                                <tr>
                                  <th>SKU</th>
                                  <th>Tên SP</th>
                                  <th>TT</th>
                                </tr>
                              </thead>
                              <tbody>
                                {sampleItems.map((it) => (
                                  <tr key={`${it.itemId}-${it.status ?? ''}`}>
                                    <td className="mono">{it.parentSku ?? '-'}</td>
                                    <td className="sku-mini-name" title={it.name ?? ''}>
                                      {it.name ?? `#${it.itemId}`}
                                    </td>
                                    <td>{it.status ?? '-'}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )}
              </section>
            </>
          )}

          <div className={activeControlTab === 'productMan' ? 'pm-tab-pane' : 'pm-tab-pane is-hidden'}>
            <ProductManPanel
              profiles={profiles}
              selectedProfile={selectedProfile}
              onSelectProfileId={setSelectedProfileId}
              shops={shops}
              shopSearch={shopSearch}
              onShopSearchChange={setShopSearch}
              selectedRowKeys={selectedRowKeys}
              onSelectedRowKeysChange={setSelectedRowKeys}
              pushToHub={pushToHub}
              onPushToHubChange={setPushToHub}
              inspectedShop={inspectedShop}
              onInspectLocalShop={(shop) => {
                setInspectedShopId(shop ? shop.id : null);
                if (!shop?.shopId) {
                  setInspectedSnapshot(null);
                }
              }}
              inspectedSnapshot={inspectedSnapshot}
              progress={progress}
              onRefreshShops={loadShops}
              onRunUiAction={runUiAction}
              onError={setUiError}
            />
          </div>

          {ordersVisited && (
            <div className={activeControlTab === 'orders' ? 'pm-tab-pane' : 'pm-tab-pane is-hidden'}>
              <OrdersPanel
                profiles={profiles}
                selectedProfile={selectedProfile}
                flowRunning={progress.running}
                busyProfileIds={progress.busyProfileIds ?? []}
                sidecarConnected={sidecarStatus.connected}
                onError={setUiError}
              />
            </div>
          )}

          {marketingVisited && (
            <div className={activeControlTab === 'marketing' ? 'pm-tab-pane' : 'pm-tab-pane is-hidden'}>
              <MarketingPanel
                sidecarConnected={sidecarStatus.connected}
                onError={setUiError}
                onProfilesMutated={() => void loadProfiles()}
              />
            </div>
          )}

          {harvestVisited && (
            <div className={activeControlTab === 'harvest' ? 'pm-tab-pane' : 'pm-tab-pane is-hidden'}>
              <HarvestPanel
                profiles={profiles}
                sidecarConnected={sidecarStatus.connected}
                onError={setUiError}
              />
            </div>
          )}

          {activeControlTab === 'roadmap' && (
            <>
              <div className="muted">
                Các module tiếp theo tái sử dụng hoàn toàn hạ tầng Đa hồ sơ (`WebContentsView` + `session.fromPartition` + Sidecar SQLite).
              </div>
              {ROADMAP_MODULES.map((m) => (
                <div key={m.stage} className={`card ${m.done ? 'roadmap-card-done' : ''}`}>
                  <div className="card-title-row">
                    <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                      <span className={`badge ${m.done ? 'badge-live' : 'badge-stage'}`}>{m.stage}</span>
                      {m.status && (
                        <span className={`badge ${m.done ? 'badge-live' : 'badge-lane'}`}>{m.status}</span>
                      )}
                    </div>
                    <span className="badge badge-lane">lane: {m.lane}</span>
                  </div>
                  <div style={{ fontWeight: 700, fontSize: 13 }}>{m.title}</div>
                  <div className="muted">{m.desc}</div>
                </div>
              ))}
            </>
          )}

          {activeControlTab === 'hub' && (
            <>
              <form className="card" onSubmit={(e) => void handleSaveHub(e)}>
                <div className="card-title">Cấu hình kết nối Hub</div>
                <div className="field">
                  <label>Hub Base URL</label>
                  <input
                    className="input mono"
                    value={hubConfig.baseUrl}
                    onChange={(e) => setHubConfig((c) => ({ ...c, baseUrl: e.target.value }))}
                    placeholder="https://api.schedra.net"
                  />
                </div>
                <div className="field">
                  <label>
                    API Token {hubConfig.hasToken ? `(đang lưu: ${hubConfig.tokenMasked})` : '(chưa cấu hình)'}
                  </label>
                  <input
                    type="password"
                    className="input mono"
                    value={hubTokenInput}
                    onChange={(e) => setHubTokenInput(e.target.value)}
                    placeholder="Để trống để giữ nguyên token hiện tại"
                  />
                </div>
                <div className="field">
                  <label>Machine Code</label>
                  <input
                    className="input mono"
                    value={hubConfig.machineCode}
                    onChange={(e) => setHubConfig((c) => ({ ...c, machineCode: e.target.value }))}
                    placeholder="VD: PC-VAN-PHONG-01"
                  />
                </div>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={hubConfig.autoPushSync}
                    onChange={(e) => setHubConfig((c) => ({ ...c, autoPushSync: e.target.checked }))}
                  />
                  <span>Tự động đẩy đồng bộ lên Hub (khuyến nghị tắt ở PoC)</span>
                </label>
                <div className="grid-2">
                  <button type="submit" className="btn btn-primary" disabled={hubBusy || !sidecarStatus.connected}>
                    Lưu cấu hình
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={hubBusy || !sidecarStatus.connected}
                    onClick={() => void handleTestHub()}
                  >
                    Kiểm tra kết nối Hub
                  </button>
                </div>
                {hubTestResult && (
                  <div className={`progress-banner ${hubTestResult.ok ? '' : 'human'}`}>
                    {hubTestResult.ok ? '✓' : '⚠'} {hubTestResult.message}
                    {hubTestResult.status ? ` (HTTP ${hubTestResult.status})` : ''}
                    {hubTestResult.shopCount !== undefined && hubTestResult.shopCount !== null
                      ? ` · ${hubTestResult.shopCount} shop`
                      : ''}
                  </div>
                )}
              </form>

              <section className="card">
                <div className="card-title">Thông tin Sidecar (.NET 8)</div>
                {sidecarStatus.info ? (
                  <div className="field mono" style={{ gap: 4, color: 'var(--text-secondary)' }}>
                    <div>Version: {sidecarStatus.info.version}</div>
                    <div>DataDir: {sidecarStatus.info.dataDir}</div>
                    <div>DB: {sidecarStatus.info.dbPath}</div>
                  </div>
                ) : (
                  <div className="muted">
                    {sidecarStatus.lastError ?? 'Sidecar chưa sẵn sàng.'}
                  </div>
                )}
              </section>
            </>
          )}
        </div>

        {/* Real-time Logs Panel */}
        <section className="log-panel">
          <div className="log-header" onClick={() => setLogOpen((o) => !o)}>
            <strong style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.04em' }}>
              Nhật ký thời gian thực ({filteredLogs.length})
            </strong>
            <div className="row" onClick={(e) => e.stopPropagation()}>
              <select
                className="select"
                style={{ padding: '2px 4px', fontSize: 10, width: 70 }}
                value={logFilter}
                onChange={(e) => setLogFilter(e.target.value as 'all' | LogLevel)}
              >
                <option value="all">Tất cả</option>
                <option value="info">info</option>
                <option value="success">success</option>
                <option value="warn">warn</option>
                <option value="error">error</option>
              </select>
              <button type="button" className="btn btn-xs btn-ghost" onClick={() => setLogs([])}>
                Xoá
              </button>
              <button type="button" className="btn btn-xs btn-ghost" onClick={() => setLogOpen((o) => !o)}>
                {logOpen ? '▼' : '▲'}
              </button>
            </div>
          </div>
          {logOpen && (
            <div className="log-body">
              {filteredLogs.length === 0 && <div className="muted">Chưa có nhật ký nào.</div>}
              {filteredLogs.map((l) => (
                <div key={l.id} className={`log-line log-${l.level}`}>
                  <span className="log-ts">{formatTime(l.ts)}</span>
                  <span className="log-src">[{l.source}]</span>
                  <span className="log-msg">{l.message}</span>
                </div>
              ))}
              <div ref={logEndRef} />
            </div>
          )}
        </section>
      </aside>

      {/* Right Browser Pane */}
      <main className="browser-pane">
        {/* Top Tab Strip */}
        <div className="tab-strip">
          {tabs.length === 0 && <span className="muted">Chưa có tab trình duyệt nào mở</span>}
          {tabs.map((tab) => (
            <div
              key={tab.id}
              className={`browser-tab ${tab.id === activeTabId ? 'active' : ''} ${tab.attentionRequired ? 'attention' : ''}`}
              onClick={() => void api.browser.activateTab(tab.id)}
              title={`${tab.profileName} — ${tab.url}`}
            >
              <span className="badge badge-lane">{tab.profileName.slice(0, 8)}</span>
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
        </div>

        {/* Navigation Bar */}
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
            disabled={!activeTabId}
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
          <button
            type="button"
            className="btn btn-xs"
            disabled={!activeTabId}
            onClick={() => activeTabId && void api.browser.toggleDevTools(activeTabId)}
          >
            DevTools
          </button>
        </form>

        {/* WebContentsView Placeholder Slot */}
        <div ref={viewportRef} className="viewport-slot">
          {!activeTab && (
            <div className="empty-state">
              <div className="empty-icon">S</div>
              <div className="empty-title">Trình duyệt Đa Hồ Sơ Sẵn Sàng</div>
              <div className="empty-desc">
                Chọn hoặc tạo một hồ sơ ở bảng điều khiển bên trái, sau đó bấm{' '}
                <strong>Mở Subaccount</strong> hoặc <strong>Mở Kênh Bán Hàng</strong>.
                Mỗi hồ sơ chạy trên một <code>session.fromPartition</code> cô lập cookie, cache và proxy riêng.
              </div>
              {selectedProfile && (
                <div className="row" style={{ marginTop: 6 }}>
                  <button
                    type="button"
                    className="btn btn-shopee"
                    title="Mở Subaccount, vào thẳng danh sách shop (/portal/shop) và tự động đọc danh sách shop"
                    disabled={xemUiBusy}
                    onClick={() =>
                      void runUiAction('Mở Subaccount', () => api.browser.openSubaccount(selectedProfile.id))
                    }
                  >
                    Mở Subaccount
                  </button>
                  <button
                    type="button"
                    className="btn"
                    title="Mở thẳng danh sách shop (/portal/shop)"
                    disabled={xemUiBusy}
                    onClick={() =>
                      void runUiAction('Mở Kênh Bán Hàng', () => api.browser.openPortalShop(selectedProfile.id))
                    }
                  >
                    Mở Kênh Bán Hàng
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
