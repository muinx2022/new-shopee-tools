import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AppUpdateConfigDto,
  AppUpdateStatusDto,
  BrowserProfileDto,
  BrowserWindowStateDto,
  DiscoveredShopDto,
  FlowLogEntry,
  FlowProgressState,
  HubConfigDto,
  HubTestResultDto,
  LogLevel,
  MktGlobalSettingsDto,
  MktProgramKind,
  ProfileLane,
  SaveAppUpdateConfigInput,
  SidecarPingResultDto,
  SyncLatestSnapshotResultDto,
  TabStateDto
} from '@new-shopee-tools/shared-contracts';
import {
  createInitialOrdersSelectionState,
  getExportProfileCheckMeta,
  getOrdersProfileCheckMeta,
  getPmProfileCheckMeta,
  isPmProfileCheckboxDisabled,
  setOrdersProfilesCheckedBulk,
  setPmProfilesShopsBulk,
  syncOrdersSelectionProfiles,
  toggleExportProfileShops,
  toggleOrdersProfileChecked,
  togglePmProfileShops,
  type OrdersAccShopSelectionState,
  type PmProfileShopPool
} from './components/acc-shop-selection';
import { AccountInfoPanel } from './account-info/AccountInfoPanel';
import type { AccountConfigSection } from './components/AccountConfigView';
import { GlobalAccountSidebar, type SidebarCheckMode } from './components/GlobalAccountSidebar';
import { formatActiveFlowSummary, hasActiveFlows } from './flow-status-utils';
import type { MktExternalRunRequest } from './marketing/MarketingPanel';
import type { ProductManSubTab } from './product-man/types';

const ProductManPanel = React.lazy(() =>
  import('./product-man/ProductManPanel').then((m) => ({ default: m.ProductManPanel }))
);
const OrdersPanel = React.lazy(() =>
  import('./orders/OrdersPanel').then((m) => ({ default: m.OrdersPanel }))
);
const MarketingPanel = React.lazy(() =>
  import('./marketing/MarketingPanel').then((m) => ({ default: m.MarketingPanel }))
);
const HarvestPanel = React.lazy(() =>
  import('./harvest/HarvestPanel').then((m) => ({ default: m.HarvestPanel }))
);
const AccountConfigView = React.lazy(() =>
  import('./components/AccountConfigView').then((m) => ({ default: m.AccountConfigView }))
);
import {
  applyUiThemeToDocument,
  DEFAULT_UI_THEME,
  persistUiTheme,
  readStoredUiTheme,
  type UiTheme
} from './theme';

type ControlTab =
  | 'accountInfo'
  | 'productMan'
  | 'orders'
  | 'marketing'
  | 'harvest'
  | 'settings';

type NonSettingsTab = Exclude<ControlTab, 'settings'>;

const MODULE_META: Record<ControlTab, { label: string; lane: ProfileLane }> = {
  accountInfo: { label: 'Thông tin tài khoản', lane: 'xem' },
  productMan: { label: 'Product Man', lane: 'xem' },
  orders: { label: 'Check đơn', lane: 'orders' },
  marketing: { label: 'Marketing', lane: 'marketing' },
  harvest: { label: 'Scrape Data', lane: 'harvest' },
  settings: { label: 'Cài đặt', lane: 'xem' }
};

function formatTime(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString('vi-VN', { hour12: false });
  } catch {
    return iso;
  }
}

export function App(): React.ReactElement {
  const api = window.shopeeApp;

  const [activeControlTab, setActiveControlTab] = useState<ControlTab>('accountInfo');
  const [accountTabCreating, setAccountTabCreating] = useState(false);
  const [accountTabFocusNonce, setAccountTabFocusNonce] = useState(0);
  const [sessionRefreshNonce, setSessionRefreshNonce] = useState(0);
  const [pmActiveSubTab, setPmActiveSubTab] = useState<ProductManSubTab>('syncDelete');
  const [productManVisited, setProductManVisited] = useState(false);
  const [ordersVisited, setOrdersVisited] = useState(false);
  const [marketingVisited, setMarketingVisited] = useState(false);
  const [harvestVisited, setHarvestVisited] = useState(false);
  const [settingsVisited, setSettingsVisited] = useState(false);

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
  const [profilesVersion, setProfilesVersion] = useState(0);
  const [ordersConfigVersion, setOrdersConfigVersion] = useState(0);
  const [marketingConfigVersion, setMarketingConfigVersion] = useState(0);
  const [selectedProfileId, setSelectedProfileId] = useState<number | null>(null);
  const selectedProfileIdRef = useRef<number | null>(null);
  selectedProfileIdRef.current = selectedProfileId;
  const loadProfilesReqRef = useRef(0);
  const userNavEpochRef = useRef(0);
  const [uiError, setUiError] = useState<string | null>(null);

  // Unified Settings / AccountConfigView state
  const [settingsViewState, setSettingsViewState] = useState<{
    mode: 'create' | 'edit';
    section: AccountConfigSection;
    profileId: number | null;
    returnTab: NonSettingsTab | null;
  }>({
    mode: 'edit',
    section: 'all',
    profileId: null,
    returnTab: null
  });

  // Independent per-module multi-account tick states
  const [ordersSelection, setOrdersSelection] = useState<OrdersAccShopSelectionState>(
    createInitialOrdersSelectionState
  );
  const [mktCheckedIds, setMktCheckedIds] = useState<Set<number>>(() => new Set());
  const mktCheckedIdsRef = useRef<Set<number>>(mktCheckedIds);
  mktCheckedIdsRef.current = mktCheckedIds;
  const [mktGlobalSettings, setMktGlobalSettings] = useState<MktGlobalSettingsDto>({
    parallelCount: 1,
    restMinSeconds: 180,
    restMaxSeconds: 300,
    autoScheduleEnabled: false,
    autoScheduleProfileIds: []
  });
  const profilesLoadedRef = useRef(false);
  const mktSettingsHydratedRef = useRef(false);
  const [exportCheckedShopIds, setExportCheckedShopIds] = useState<Set<number>>(() => new Set());
  const [exportShopsByProfile, setExportShopsByProfile] = useState<Map<number, number[]>>(
    () => new Map()
  );
  const exportShopsByProfileRef = useRef<Map<number, number[]>>(exportShopsByProfile);
  exportShopsByProfileRef.current = exportShopsByProfile;

  // Independent multi-account shop selection states for other Product Man sub-tabs
  const [syncCheckedShopIds, setSyncCheckedShopIds] = useState<Set<number>>(() => new Set());
  const [multiUploadCheckedShopIds, setMultiUploadCheckedShopIds] = useState<Set<number>>(
    () => new Set()
  );
  const [multiUploadPoolByProfile, setMultiUploadPoolByProfile] = useState<
    Map<number, PmProfileShopPool>
  >(() => new Map());
  const [attachVideoCheckedShopIds, setAttachVideoCheckedShopIds] = useState<Set<number>>(
    () => new Set()
  );
  const [attachVideoPoolByProfile, setAttachVideoPoolByProfile] = useState<
    Map<number, PmProfileShopPool>
  >(() => new Map());
  const [liveVideoCheckedShopIds, setLiveVideoCheckedShopIds] = useState<Set<number>>(
    () => new Set()
  );
  const [liveVideoPoolByProfile, setLiveVideoPoolByProfile] = useState<
    Map<number, PmProfileShopPool>
  >(() => new Map());
  const [priceAuctionCheckedShopIds, setPriceAuctionCheckedShopIds] = useState<Set<number>>(
    () => new Set()
  );
  const [priceAuctionPoolByProfile, setPriceAuctionPoolByProfile] = useState<
    Map<number, PmProfileShopPool>
  >(() => new Map());

  // Marketing single-run trigger from AccountConfigView
  const [mktExternalRunRequest, setMktExternalRunRequest] = useState<MktExternalRunRequest | null>(
    null
  );
  const mktRunNonceRef = useRef(0);

  // Product Man shared local shop state
  const [shops, setShops] = useState<DiscoveredShopDto[]>([]);
  const selectedProfileShops = useMemo(
    () => (selectedProfileId === null ? [] : shops.filter((s) => s.profileId === selectedProfileId)),
    [shops, selectedProfileId]
  );
  const [shopSearch, setShopSearch] = useState('');
  const [selectedRowKeys, setSelectedRowKeys] = useState<Set<string>>(new Set());
  const [pushToHub, setPushToHub] = useState(false);

  const [inspectedShopId, setInspectedShopId] = useState<number | null>(null);
  const inspectedShop = useMemo(
    () =>
      inspectedShopId === null
        ? null
        : selectedProfileShops.find((s) => s.id === inspectedShopId) ?? null,
    [selectedProfileShops, inspectedShopId]
  );
  const [inspectedSnapshot, setInspectedSnapshot] = useState<SyncLatestSnapshotResultDto | null>(null);
  const loadShopsReqRef = useRef(0);
  const inspectReqRef = useRef(0);

  const [tabs, setTabs] = useState<TabStateDto[]>([]);
  const [browserWindowState, setBrowserWindowState] = useState<BrowserWindowStateDto>({
    visible: false,
    focused: false,
    minimized: false
  });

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
  const [hubNotice, setHubNotice] = useState<{ level: 'ok' | 'warn'; text: string } | null>(null);

  const [updaterStatus, setUpdaterStatus] = useState<AppUpdateStatusDto | null>(null);
  const [updaterConfig, setUpdaterConfig] = useState<AppUpdateConfigDto | null>(null);
  const [updaterBusy, setUpdaterBusy] = useState(false);
  const [updaterNotice, setUpdaterNotice] = useState<{ level: 'ok' | 'warn'; text: string } | null>(
    null
  );

  const [logs, setLogs] = useState<FlowLogEntry[]>([]);
  const [logOpen, setLogOpen] = useState(true);
  const [logFilter, setLogFilter] = useState<'all' | LogLevel>('all');
  const logEndRef = useRef<HTMLDivElement | null>(null);

  const selectedProfile = useMemo(
    () => profiles.find((p) => p.id === selectedProfileId) ?? null,
    [profiles, selectedProfileId]
  );
  const activeConfigProfile = useMemo(() => {
    if (activeControlTab !== 'settings' || settingsViewState.mode !== 'edit') return null;
    if (settingsViewState.profileId !== null) {
      return profiles.find((p) => p.id === settingsViewState.profileId) ?? selectedProfile;
    }
    return selectedProfile;
  }, [
    activeControlTab,
    settingsViewState.mode,
    settingsViewState.profileId,
    profiles,
    selectedProfile
  ]);
  const busyProfileIdSet = useMemo(
    () => new Set(progress.busyProfileIds ?? []),
    [progress.busyProfileIds]
  );
  const xemBusyIds = progress.busyModuleProfiles?.xem ?? progress.busyProfileIds ?? [];
  const ordersBusyIds = progress.busyModuleProfiles?.orders ?? [];
  const marketingBusyIds = progress.busyModuleProfiles?.marketing ?? [];
  const harvestBusyIds = progress.busyModuleProfiles?.harvest ?? [];
  const xemBusyProfileIdSet = useMemo(() => new Set(xemBusyIds), [xemBusyIds]);
  const ordersBusyProfileIdSet = useMemo(() => new Set(ordersBusyIds), [ordersBusyIds]);
  const marketingBusyProfileIdSet = useMemo(() => new Set(marketingBusyIds), [marketingBusyIds]);
  const harvestBusyProfileIdSet = useMemo(() => new Set(harvestBusyIds), [harvestBusyIds]);

  const attentionByProfile = useMemo(() => {
    const map = new Map<number, 'verify' | 'login'>();
    for (const tab of tabs) {
      if (tab.profileId < 0 || !tab.attentionRequired) continue;
      const existing = map.get(tab.profileId);
      if (tab.attentionRequired === 'verify' || !existing) {
        map.set(tab.profileId, tab.attentionRequired);
      }
    }
    return map;
  }, [tabs]);

  const attentionTabCount = useMemo(
    () => tabs.filter((t) => t.attentionRequired !== null).length,
    [tabs]
  );
  const anyFlowRunning = useMemo(() => hasActiveFlows(progress), [progress]);
  const activeFlowSummary = useMemo(() => formatActiveFlowSummary(progress), [progress]);
  const canCloseBrowserProcess =
    anyFlowRunning || tabs.length > 0 || browserWindowState.visible;

  const tabsCookieRefreshSignature = useMemo(
    () =>
      selectedProfileId === null
        ? ''
        : tabs
            .filter((t) => t.profileId === selectedProfileId)
            .map(
              (t) =>
                `${t.id}|${t.url}|${t.isLoading ? 1 : 0}|${t.title}|${t.attentionRequired ?? ''}`
            )
            .join('\n'),
    [tabs, selectedProfileId]
  );
  const lastTabsSigRef = useRef<string>('');
  useEffect(() => {
    if (lastTabsSigRef.current === tabsCookieRefreshSignature) return;
    lastTabsSigRef.current = tabsCookieRefreshSignature;
    const timer = window.setTimeout(() => {
      setSessionRefreshNonce((n) => n + 1);
    }, 600);
    return () => window.clearTimeout(timer);
  }, [tabsCookieRefreshSignature]);

  const selectedProfileBusyAnyModule = Boolean(
    selectedProfile && busyProfileIdSet.has(selectedProfile.id)
  );
  const selectedSub = selectedProfile?.subaccountUser?.trim().toLowerCase() || null;
  const isMarketingRunBlocked =
    Boolean(progress.activeSlots?.includes('marketing')) ||
    marketingBusyProfileIdSet.size > 0 ||
    Boolean(selectedProfile && xemBusyProfileIdSet.has(selectedProfile.id)) ||
    Boolean(
      selectedSub &&
        profiles.some(
          (p) =>
            xemBusyProfileIdSet.has(p.id) &&
            (p.subaccountUser ?? '').trim().toLowerCase() === selectedSub
        )
    );

  const effectiveSettingsLane = useMemo<ProfileLane>(() => {
    if (activeControlTab !== 'settings') return MODULE_META[activeControlTab].lane;
    if (settingsViewState.section === 'orders') return 'orders';
    if (settingsViewState.section === 'marketing') return 'marketing';
    if (settingsViewState.returnTab) return MODULE_META[settingsViewState.returnTab].lane;
    return 'xem';
  }, [activeControlTab, settingsViewState.section, settingsViewState.returnTab]);

  const laneBusyMap = useMemo<Record<ProfileLane, boolean>>(() => {
    if (!selectedProfile) {
      return { xem: false, orders: false, marketing: false, harvest: false };
    }
    return {
      xem: progress.running || xemBusyProfileIdSet.has(selectedProfile.id),
      orders: ordersBusyProfileIdSet.has(selectedProfile.id),
      marketing: marketingBusyProfileIdSet.has(selectedProfile.id),
      harvest: harvestBusyProfileIdSet.has(selectedProfile.id)
    };
  }, [
    selectedProfile,
    progress.running,
    xemBusyProfileIdSet,
    ordersBusyProfileIdSet,
    marketingBusyProfileIdSet,
    harvestBusyProfileIdSet
  ]);

  const activeConfigProfileBusyAnyModule = Boolean(
    activeConfigProfile && busyProfileIdSet.has(activeConfigProfile.id)
  );
  const activeConfigSub = activeConfigProfile?.subaccountUser?.trim().toLowerCase() || null;
  const isMarketingRunBlockedForConfig =
    Boolean(progress.activeSlots?.includes('marketing')) ||
    marketingBusyProfileIdSet.size > 0 ||
    Boolean(activeConfigProfile && xemBusyProfileIdSet.has(activeConfigProfile.id)) ||
    Boolean(
      activeConfigSub &&
        profiles.some(
          (p) =>
            xemBusyProfileIdSet.has(p.id) &&
            (p.subaccountUser ?? '').trim().toLowerCase() === activeConfigSub
        )
    );

  const isLaneBusyForConfig = useMemo(() => {
    if (!activeConfigProfile) return false;
    switch (effectiveSettingsLane) {
      case 'orders':
        return ordersBusyProfileIdSet.has(activeConfigProfile.id);
      case 'marketing':
        return marketingBusyProfileIdSet.has(activeConfigProfile.id);
      case 'harvest':
        return harvestBusyProfileIdSet.has(activeConfigProfile.id);
      case 'xem':
      default:
        return progress.running || xemBusyProfileIdSet.has(activeConfigProfile.id);
    }
  }, [
    activeConfigProfile,
    effectiveSettingsLane,
    ordersBusyProfileIdSet,
    marketingBusyProfileIdSet,
    harvestBusyProfileIdSet,
    progress.running,
    xemBusyProfileIdSet
  ]);

  const filteredLogs = useMemo(() => {
    if (logFilter === 'all') return logs;
    return logs.filter((l) => l.level === logFilter);
  }, [logs, logFilter]);

  const loadProfiles = useCallback(async (): Promise<boolean> => {
    const reqId = ++loadProfilesReqRef.current;
    try {
      const list = await api.profiles.list();
      if (loadProfilesReqRef.current !== reqId) return false;
      setProfiles(list);
      profilesLoadedRef.current = true;
      setSelectedProfileId((prev) => {
        if (prev !== null && list.some((p) => p.id === prev)) return prev;
        if (list.length === 0) return null;
        const firstSorted = [...list].sort((a, b) => a.name.localeCompare(b.name, 'vi'))[0];
        return firstSorted.id;
      });
      return true;
    } catch {
      // sidecar may still be booting
      return false;
    }
  }, [api]);

  const persistMktCheckedIds = useCallback(
    (nextSet: Set<number>) => {
      void api.marketing.setAutoScheduleProfileIds(Array.from(nextSet)).catch(() => undefined);
    },
    [api]
  );

  // Sync per-module tick sets when profiles list changes
  useEffect(() => {
    const profileIds = profiles.map((p) => p.id);
    const validSet = new Set(profileIds);

    setOrdersSelection((prev) => syncOrdersSelectionProfiles(prev, profileIds));

    if (profilesLoadedRef.current) {
      const prevMkt = mktCheckedIdsRef.current;
      let mktChanged = false;
      const nextMkt = new Set<number>();
      for (const id of prevMkt) {
        if (validSet.has(id)) nextMkt.add(id);
        else mktChanged = true;
      }
      if (mktChanged) {
        setMktCheckedIds(nextMkt);
        if (mktSettingsHydratedRef.current) {
          persistMktCheckedIds(nextMkt);
        }
      }
    }

    // Prune deleted profiles and their shop IDs from Export Excel lifted state
    const removedShopIds = new Set<number>();
    let exportMapChanged = false;
    for (const [pid, shopIds] of exportShopsByProfileRef.current.entries()) {
      if (!validSet.has(pid)) {
        exportMapChanged = true;
        for (const sid of shopIds) removedShopIds.add(sid);
      }
    }
    if (exportMapChanged) {
      setExportShopsByProfile((prev) => {
        let changed = false;
        const next = new Map<number, number[]>();
        for (const [pid, shopIds] of prev.entries()) {
          if (validSet.has(pid)) next.set(pid, shopIds);
          else changed = true;
        }
        return changed ? next : prev;
      });
    }
    if (removedShopIds.size > 0) {
      setExportCheckedShopIds((prev) => {
        let changed = false;
        const next = new Set<number>();
        for (const sid of prev) {
          if (removedShopIds.has(sid)) changed = true;
          else next.add(sid);
        }
        return changed ? next : prev;
      });
    }

    const prunePoolMap = (prev: Map<number, PmProfileShopPool>): Map<number, PmProfileShopPool> => {
      let changed = false;
      const next = new Map<number, PmProfileShopPool>();
      for (const [pid, pool] of prev.entries()) {
        if (validSet.has(pid)) next.set(pid, pool);
        else changed = true;
      }
      return changed ? next : prev;
    };
    setMultiUploadPoolByProfile(prunePoolMap);
    setAttachVideoPoolByProfile(prunePoolMap);
    setLiveVideoPoolByProfile(prunePoolMap);
    setPriceAuctionPoolByProfile(prunePoolMap);
  }, [profiles]);

  // Prune deleted shops from multi-account Product Man selection sets
  useEffect(() => {
    const validShopIds = new Set(shops.map((s) => s.id));
    const pruneChecked = (prev: Set<number>): Set<number> => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<number>();
      for (const id of prev) {
        if (validShopIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    };
    setSyncCheckedShopIds(pruneChecked);
    setMultiUploadCheckedShopIds(pruneChecked);
    setAttachVideoCheckedShopIds(pruneChecked);
    setLiveVideoCheckedShopIds(pruneChecked);
    setPriceAuctionCheckedShopIds(pruneChecked);
  }, [shops]);

  const fallbackPmPoolByProfile = useMemo(() => {
    const map = new Map<number, PmProfileShopPool>();
    for (const s of shops) {
      let entry = map.get(s.profileId);
      if (!entry) {
        entry = { allIds: [] };
        map.set(s.profileId, entry);
      }
      entry.allIds.push(s.id);
    }
    return map;
  }, [shops]);

  const effectiveMultiUploadPool = useMemo(() => {
    const map = new Map<number, PmProfileShopPool>(fallbackPmPoolByProfile);
    for (const [pid, pool] of multiUploadPoolByProfile.entries()) {
      map.set(pid, pool);
    }
    return map;
  }, [fallbackPmPoolByProfile, multiUploadPoolByProfile]);

  const effectiveAttachVideoPool = useMemo(() => {
    const map = new Map<number, PmProfileShopPool>(fallbackPmPoolByProfile);
    for (const [pid, pool] of attachVideoPoolByProfile.entries()) {
      map.set(pid, pool);
    }
    return map;
  }, [fallbackPmPoolByProfile, attachVideoPoolByProfile]);

  const effectiveLiveVideoPool = useMemo(() => {
    const map = new Map<number, PmProfileShopPool>(fallbackPmPoolByProfile);
    for (const [pid, pool] of liveVideoPoolByProfile.entries()) {
      map.set(pid, pool);
    }
    return map;
  }, [fallbackPmPoolByProfile, liveVideoPoolByProfile]);

  const effectivePriceAuctionPool = useMemo(() => {
    const map = new Map<number, PmProfileShopPool>(fallbackPmPoolByProfile);
    for (const [pid, pool] of priceAuctionPoolByProfile.entries()) {
      map.set(pid, pool);
    }
    return map;
  }, [fallbackPmPoolByProfile, priceAuctionPoolByProfile]);

  const loadShops = useCallback(
    async (_profileId?: number) => {
      const reqId = ++loadShopsReqRef.current;
      try {
        const list = await api.shops.list();
        if (loadShopsReqRef.current !== reqId) return;
        setShops(list);
        setSelectedRowKeys((prev) => {
          const curPid = selectedProfileIdRef.current;
          if (curPid === null) return prev.size === 0 ? prev : new Set();
          const validKeys = new Set(list.filter((s) => s.profileId === curPid).map((s) => s.rowKey));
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

  const loadMktGlobalSettings = useCallback(async () => {
    try {
      const st = await api.marketing.getSettings();
      setMktGlobalSettings(st);
      setMktCheckedIds(new Set(st.autoScheduleProfileIds ?? []));
      mktSettingsHydratedRef.current = true;
    } catch {
      // ignore if sidecar disconnected
    }
  }, [api]);

  // Initial load & subscriptions
  useEffect(() => {
    void api.sidecar
      .getStatus()
      .then((st) => {
        setSidecarStatus(st);
        if (st.connected) {
          void loadProfiles();
          void loadShops();
          void loadHubConfig();
          void loadMktGlobalSettings();
        }
      })
      .catch(() => undefined);
    void api.browser
      .listTabs()
      .then((res) => {
        setTabs(res.tabs);
      })
      .catch(() => undefined);
    void api.browser.getWindowState().then(setBrowserWindowState).catch(() => undefined);
    void api.flows.getProgress().then(setProgress).catch(() => undefined);
    void api.updater.getStatus().then(setUpdaterStatus).catch(() => undefined);
    void api.updater.getConfig().then(setUpdaterConfig).catch(() => undefined);

    const offTabs = api.events.onTabsChanged((payload) => {
      setTabs(payload.tabs);
    });
    const offBrowserWindow = api.events.onBrowserWindowState(setBrowserWindowState);
    const offLog = api.events.onLog((entry) => {
      setLogs((prev) => [...prev.slice(-499), entry]);
    });
    const offProgress = api.events.onProgress(setProgress);
    const offShops = api.events.onShopsChanged(() => {
      void loadShops();
      void loadProfiles();
    });
    const offSidecar = api.events.onSidecarStatus((status) => {
      setSidecarStatus(status);
      if (status.connected) {
        void loadProfiles();
        void loadShops();
        void loadHubConfig();
        void loadMktGlobalSettings();
      }
    });
    const offMktSettings = api.events.onMktSettingsChanged((st) => {
      setMktGlobalSettings(st);
      setMktCheckedIds(new Set(st.autoScheduleProfileIds ?? []));
      mktSettingsHydratedRef.current = true;
    });
    const offUpdater = api.events.onUpdaterStatus((st) => {
      setUpdaterStatus(st);
      setUpdaterConfig({
        githubRepo: st.githubRepo,
        autoCheck: st.autoCheck,
        autoDownload: st.autoDownload
      });
    });

    return () => {
      offTabs();
      offBrowserWindow();
      offLog();
      offProgress();
      offShops();
      offSidecar();
      offMktSettings();
      offUpdater();
    };
  }, [api, loadProfiles, loadShops, loadHubConfig, loadMktGlobalSettings]);

  useEffect(() => {
    setSelectedRowKeys(new Set());
    setInspectedShopId(null);
    setInspectedSnapshot(null);
  }, [selectedProfileId]);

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
    if (logOpen) {
      logEndRef.current?.scrollIntoView({ block: 'end' });
    }
  }, [logs.length, logOpen]);

  useEffect(() => {
    applyUiThemeToDocument(uiTheme, document);
    try {
      persistUiTheme(uiTheme, window.localStorage);
    } catch {
      // ignore storage errors
    }
  }, [uiTheme]);

  const runUiAction = useCallback(async (label: string, fn: () => Promise<unknown>) => {
    setUiError(null);
    try {
      await fn();
    } catch (err) {
      setUiError(`${label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, []);

  const switchToModuleTab = useCallback((tab: ControlTab) => {
    userNavEpochRef.current += 1;
    if (tab === 'productMan') setProductManVisited(true);
    else if (tab === 'orders') setOrdersVisited(true);
    else if (tab === 'marketing') setMarketingVisited(true);
    else if (tab === 'harvest') setHarvestVisited(true);
    else if (tab === 'settings') setSettingsVisited(true);
    setActiveControlTab(tab);
    setAccountTabCreating(false);
    if (tab === 'settings') {
      setSettingsViewState((prev) => ({
        mode: 'edit',
        section: prev.mode === 'create' ? 'all' : prev.section,
        profileId: selectedProfileIdRef.current,
        returnTab: null
      }));
    } else {
      setSettingsViewState((prev) =>
        prev.mode === 'create' || prev.returnTab !== null
          ? {
              ...prev,
              mode: 'edit',
              section: prev.mode === 'create' ? 'all' : prev.section,
              returnTab: null
            }
          : prev
      );
    }
  }, []);

  const openAccountConfig = useCallback(
    (section: AccountConfigSection = 'all') => {
      if (section !== 'hub' && section !== 'orders' && !selectedProfileId) return;
      userNavEpochRef.current += 1;
      setUiError(null);
      setSettingsVisited(true);
      setSettingsViewState((prev) => ({
        mode: 'edit',
        section,
        profileId: selectedProfileId,
        returnTab: activeControlTab !== 'settings' ? activeControlTab : prev.returnTab
      }));
      setActiveControlTab('settings');
    },
    [selectedProfileId, activeControlTab]
  );

  const handleOpenCreateProfile = useCallback(() => {
    userNavEpochRef.current += 1;
    setUiError(null);
    if (activeControlTab === 'accountInfo') {
      setAccountTabCreating(true);
      return;
    }
    setSettingsVisited(true);
    setSettingsViewState((prev) => ({
      mode: 'create',
      section: 'profile',
      profileId: null,
      returnTab: activeControlTab !== 'settings' ? activeControlTab : prev.returnTab
    }));
    setActiveControlTab('settings');
  }, [activeControlTab]);

  const handleOpenEditProfileFromSidebar = useCallback(
    (profileId: number) => {
      userNavEpochRef.current += 1;
      setUiError(null);
      setSelectedProfileId(profileId);
      setAccountTabCreating(false);
      setSettingsVisited(true);
      setSettingsViewState((prev) => ({
        mode: 'edit',
        section: prev.mode === 'create' || prev.section === 'hub' ? 'all' : prev.section,
        profileId,
        returnTab: activeControlTab !== 'settings' ? activeControlTab : prev.returnTab
      }));
      setActiveControlTab('settings');
    },
    [activeControlTab]
  );

  const handleSelectProfileFromSidebar = useCallback(
    (profileId: number) => {
      userNavEpochRef.current += 1;
      setSelectedProfileId(profileId);
      if (activeControlTab === 'accountInfo') {
        setAccountTabCreating(false);
        return;
      }
      if (activeControlTab === 'settings') {
        setSettingsViewState((prev) => ({
          ...prev,
          mode: 'edit',
          section: prev.mode === 'create' ? 'all' : prev.section,
          profileId
        }));
      }
    },
    [activeControlTab]
  );

  const handleCloseAccountConfig = useCallback(() => {
    userNavEpochRef.current += 1;
    if (settingsViewState.returnTab !== null) {
      const target = settingsViewState.returnTab;
      if (target === 'productMan') setProductManVisited(true);
      else if (target === 'orders') setOrdersVisited(true);
      else if (target === 'marketing') setMarketingVisited(true);
      else if (target === 'harvest') setHarvestVisited(true);
      setSettingsViewState((prev) => ({
        mode: 'edit',
        section: prev.mode === 'create' ? 'all' : prev.section,
        profileId: null,
        returnTab: null
      }));
      setActiveControlTab(target);
      return;
    }
    setSettingsViewState({
      mode: 'edit',
      section: 'all',
      profileId: selectedProfileIdRef.current,
      returnTab: null
    });
  }, [settingsViewState.returnTab]);

  const handleProfileSaved = useCallback(
    async (saved: BrowserProfileDto, wasCreate: boolean) => {
      const startNavEpoch = userNavEpochRef.current;
      const committed = await loadProfiles();
      if (committed) setProfilesVersion((v) => v + 1);
      if (wasCreate && userNavEpochRef.current === startNavEpoch) {
        setSelectedProfileId(saved.id);
        if (activeControlTab === 'accountInfo') {
          setAccountTabCreating(false);
          setAccountTabFocusNonce((n) => n + 1);
        } else {
          setSettingsVisited(true);
          setSettingsViewState((prev) => ({
            ...prev,
            mode: 'edit',
            section: 'all',
            profileId: saved.id
          }));
          setActiveControlTab('settings');
        }
      }
    },
    [loadProfiles, activeControlTab]
  );

  const handleProfileDeleted = useCallback(
    async (deletedId: number) => {
      const committed = await loadProfiles();
      if (committed) setProfilesVersion((v) => v + 1);
      setSettingsViewState((prev) =>
        prev.profileId === deletedId ? { ...prev, profileId: null } : prev
      );
    },
    [loadProfiles]
  );

  const handleAccountSettingsChanged = useCallback(
    (scope: 'orders' | 'marketing' | 'all' = 'all') => {
      if (scope === 'orders' || scope === 'all') {
        setOrdersConfigVersion((v) => v + 1);
      }
      if (scope === 'marketing' || scope === 'all') {
        setMarketingConfigVersion((v) => v + 1);
      }
    },
    []
  );

  const handleStartMarketingSingleRun = useCallback(
    async (
      profileId: number,
      program: MktProgramKind,
      opts?: {
        diagnosticMode?: MktProgramKind | null;
        customTenKm?: string | null;
        customTenCombo?: string | null;
        customNgayBatDau?: string | null;
      }
    ) => {
      userNavEpochRef.current += 1;
      setSelectedProfileId(profileId);
      setMarketingVisited(true);
      setActiveControlTab('marketing');
      setSettingsViewState((prev) => ({
        ...prev,
        mode: 'edit',
        profileId: null,
        returnTab: null
      }));
      mktRunNonceRef.current += 1;
      setMktExternalRunRequest({
        nonce: mktRunNonceRef.current,
        profileId,
        program,
        opts
      });
    },
    []
  );

  const handleExternalMktRunHandled = useCallback(() => {
    setMktExternalRunRequest(null);
  }, []);

  const handleSaveHub = async (e: React.FormEvent) => {
    e.preventDefault();
    setHubBusy(true);
    setHubNotice(null);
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
      setHubNotice({ level: 'ok', text: 'Đã lưu cấu hình kết nối Hub.' });
    } catch (err) {
      setUiError(`Lưu cấu hình Hub thất bại: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setHubBusy(false);
    }
  };

  const handleTestHub = async () => {
    setHubBusy(true);
    setHubNotice(null);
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

  const handleCheckUpdates = useCallback(async () => {
    setUpdaterBusy(true);
    setUpdaterNotice(null);
    setUiError(null);
    try {
      const st = await api.updater.checkForUpdates({ manual: true });
      setUpdaterStatus(st);
      if (st.stage === 'up-to-date') {
        setUpdaterNotice({ level: 'ok', text: `Đang dùng phiên bản mới nhất (v${st.currentVersion}).` });
      } else if (st.stage === 'available' && !st.isPackaged) {
        setUpdaterNotice({
          level: 'warn',
          text: `Có bản mới v${st.latestVersion}, nhưng chế độ Dev không tự tải đè.`
        });
      }
    } catch (err) {
      setUiError(`Kiểm tra cập nhật thất bại: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setUpdaterBusy(false);
    }
  }, [api]);

  const handleDownloadUpdate = useCallback(async () => {
    setUpdaterBusy(true);
    setUpdaterNotice(null);
    setUiError(null);
    try {
      const st = await api.updater.downloadUpdate();
      setUpdaterStatus(st);
      if (st.stage === 'error' && st.error) {
        setUiError(st.error);
      }
    } catch (err) {
      setUiError(`Tải bản cập nhật thất bại: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setUpdaterBusy(false);
    }
  }, [api]);

  const handleInstallAndRestart = useCallback(async () => {
    const targetVer = updaterStatus?.latestVersion ?? '';
    if (anyFlowRunning) {
      const confirmed = window.confirm(
        `Đang có tác vụ tự động chạy (${activeFlowSummary}). Dừng tác vụ để cài đè bản v${targetVer} và tự khởi động lại ngay?`
      );
      if (!confirmed) return;
    }
    setUpdaterBusy(true);
    setUiError(null);
    try {
      const res = await api.updater.installAndRestart();
      if (!res.ok) {
        setUiError(res.error ?? 'Không thể khởi chạy cài đặt bản cập nhật.');
      }
    } catch (err) {
      setUiError(`Cài đặt bản cập nhật thất bại: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setUpdaterBusy(false);
    }
  }, [api, anyFlowRunning, activeFlowSummary, updaterStatus?.latestVersion]);

  const handleSaveUpdaterConfig = useCallback(
    async (input: SaveAppUpdateConfigInput) => {
      setUpdaterBusy(true);
      setUpdaterNotice(null);
      setUiError(null);
      try {
        const saved = await api.updater.saveConfig(input);
        setUpdaterConfig(saved);
        setUpdaterNotice({ level: 'ok', text: 'Đã lưu cấu hình cập nhật tự động.' });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setUpdaterNotice({ level: 'warn', text: msg });
        setUiError(`Lưu cấu hình cập nhật thất bại: ${msg}`);
      } finally {
        setUpdaterBusy(false);
      }
    },
    [api]
  );

  // Compute global sidebar check mode & status pills per active module
  const sidebarCheckMode = useMemo<SidebarCheckMode>(() => {
    if (activeControlTab === 'orders') {
      return {
        enabled: true,
        moduleLabel: 'Check đơn',
        getMeta: (p) => {
          const m = getOrdersProfileCheckMeta(ordersSelection, p.id, p.shopCount);
          const badgeText = m.isCustomSubset
            ? `${m.selectedCount}/${m.totalCount} shop`
            : `${m.totalCount} shop`;
          return {
            checked: m.checked,
            indeterminate: m.indeterminate,
            badgeText,
            isCustomSubset: m.isCustomSubset
          };
        },
        onToggle: (pid) => setOrdersSelection((prev) => toggleOrdersProfileChecked(prev, pid)),
        onBulkSet: (visibleIds, checked) =>
          setOrdersSelection((prev) => setOrdersProfilesCheckedBulk(prev, visibleIds, checked))
      };
    }

    if (activeControlTab === 'marketing') {
      return {
        enabled: true,
        moduleLabel: 'Marketing',
        getMeta: (p) => ({
          checked: mktCheckedIds.has(p.id),
          badgeText: `${p.shopCount} shop`
        }),
        onToggle: (pid) => {
          const next = new Set(mktCheckedIds);
          if (next.has(pid)) next.delete(pid);
          else next.add(pid);
          setMktCheckedIds(next);
          persistMktCheckedIds(next);
        },
        onBulkSet: (visibleIds, checked) => {
          const next = new Set(mktCheckedIds);
          for (const id of visibleIds) {
            if (checked) next.add(id);
            else next.delete(id);
          }
          setMktCheckedIds(next);
          persistMktCheckedIds(next);
        }
      };
    }

    if (activeControlTab === 'productMan' && pmActiveSubTab === 'exportExcel') {
      return {
        enabled: true,
        moduleLabel: 'Xuất Excel',
        getMeta: (p) => {
          const m = getExportProfileCheckMeta(
            p.id,
            exportShopsByProfile,
            exportCheckedShopIds,
            p.shopCount
          );
          const badgeText =
            m.totalCount > 0 && m.selectedCount > 0
              ? `${m.selectedCount}/${m.totalCount} shop`
              : `${m.totalCount} shop`;
          return {
            checked: m.checked,
            indeterminate: m.indeterminate,
            badgeText,
            isCustomSubset: m.indeterminate
          };
        },
        isCheckboxDisabled: (p) => (exportShopsByProfile.get(p.id)?.length ?? 0) === 0,
        onToggle: (pid) =>
          setExportCheckedShopIds((prev) =>
            toggleExportProfileShops(pid, exportShopsByProfile, prev)
          ),
        onBulkSet: (visibleIds, checked) =>
          setExportCheckedShopIds((prev) => {
            const next = new Set(prev);
            for (const pid of visibleIds) {
              const shopIds = exportShopsByProfile.get(pid) ?? [];
              for (const sid of shopIds) {
                if (checked) next.add(sid);
                else next.delete(sid);
              }
            }
            return next;
          })
      };
    }

    if (activeControlTab === 'productMan' && pmActiveSubTab !== 'settings') {
      const cfg =
        pmActiveSubTab === 'syncDelete'
          ? {
              label: 'Đồng bộ & Xoá SP',
              pool: fallbackPmPoolByProfile,
              checked: syncCheckedShopIds,
              setChecked: setSyncCheckedShopIds
            }
          : pmActiveSubTab === 'multiUpload'
            ? {
                label: 'Upload nhiều shop',
                pool: effectiveMultiUploadPool,
                checked: multiUploadCheckedShopIds,
                setChecked: setMultiUploadCheckedShopIds
              }
            : pmActiveSubTab === 'attachVideo'
              ? {
                  label: 'Gắn video',
                  pool: effectiveAttachVideoPool,
                  checked: attachVideoCheckedShopIds,
                  setChecked: setAttachVideoCheckedShopIds
                }
              : pmActiveSubTab === 'priceAuction'
                ? {
                    label: 'Đấu Giá Rẻ Vô Địch',
                    pool: effectivePriceAuctionPool,
                    checked: priceAuctionCheckedShopIds,
                    setChecked: setPriceAuctionCheckedShopIds
                  }
                : {
                    label: 'Upload Video',
                    pool: effectiveLiveVideoPool,
                    checked: liveVideoCheckedShopIds,
                    setChecked: setLiveVideoCheckedShopIds
                  };

      return {
        enabled: true,
        moduleLabel: cfg.label,
        getMeta: (p) => {
          const m = getPmProfileCheckMeta(p.id, cfg.pool, cfg.checked, p.shopCount);
          const badgeText =
            m.totalCount > 0 && m.selectedCount > 0
              ? `${m.selectedCount}/${m.totalCount} shop`
              : `${m.totalCount} shop`;
          return {
            checked: m.checked,
            indeterminate: m.indeterminate,
            badgeText,
            isCustomSubset: m.isCustomSubset
          };
        },
        isCheckboxDisabled: (p) => isPmProfileCheckboxDisabled(p.id, cfg.pool, cfg.checked),
        onToggle: (pid) => cfg.setChecked((prev) => togglePmProfileShops(pid, cfg.pool, prev)),
        onBulkSet: (visibleIds, checked) =>
          cfg.setChecked((prev) => setPmProfilesShopsBulk(visibleIds, checked, cfg.pool, prev))
      };
    }

    return { enabled: false };
  }, [
    activeControlTab,
    pmActiveSubTab,
    ordersSelection,
    mktCheckedIds,
    persistMktCheckedIds,
    exportShopsByProfile,
    exportCheckedShopIds,
    fallbackPmPoolByProfile,
    syncCheckedShopIds,
    effectiveMultiUploadPool,
    multiUploadCheckedShopIds,
    effectiveAttachVideoPool,
    attachVideoCheckedShopIds,
    effectiveLiveVideoPool,
    liveVideoCheckedShopIds,
    effectivePriceAuctionPool,
    priceAuctionCheckedShopIds
  ]);

  const sidebarBusyIds = useMemo<ReadonlySet<number>>(() => {
    if (activeControlTab === 'orders') return ordersBusyProfileIdSet;
    if (activeControlTab === 'marketing') return marketingBusyProfileIdSet;
    if (activeControlTab === 'productMan') return xemBusyProfileIdSet;
    return busyProfileIdSet;
  }, [
    activeControlTab,
    ordersBusyProfileIdSet,
    marketingBusyProfileIdSet,
    xemBusyProfileIdSet,
    busyProfileIdSet
  ]);

  const sidebarDisabled =
    (activeControlTab === 'orders' && ordersBusyProfileIdSet.size > 0) ||
    (activeControlTab === 'productMan' &&
      ((pmActiveSubTab === 'syncDelete' &&
        (progress.running || Boolean(progress.activeSlots?.includes('xem')))) ||
        (pmActiveSubTab === 'multiUpload' && Boolean(progress.activeSlots?.includes('xem_upload'))) ||
        (pmActiveSubTab === 'attachVideo' && Boolean(progress.activeSlots?.includes('xem_video'))) ||
        (pmActiveSubTab === 'liveVideoUpload' &&
          Boolean(progress.activeSlots?.includes('xem_live_video'))) ||
        (pmActiveSubTab === 'priceAuction' &&
          Boolean(progress.activeSlots?.includes('xem_price_auction')))));
  const activeConfigProfileId =
    activeControlTab === 'settings' &&
    settingsViewState.mode === 'edit' &&
    settingsViewState.section !== 'hub'
      ? (activeConfigProfile?.id ?? null)
      : null;

  const mktAutoActiveCount = useMemo(
    () => profiles.filter((p) => mktCheckedIds.has(p.id)).length,
    [profiles, mktCheckedIds]
  );
  const mktAutoScheduleActive = mktGlobalSettings.autoScheduleEnabled && mktAutoActiveCount > 0;

  return (
    <div className="app-shell">
      {/* Control Window Panel (100% width) */}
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
            <div className="split-toggle" role="group" aria-label="Cửa sổ Trình duyệt">
              <button
                type="button"
                className={`split-btn ${browserWindowState.visible && !browserWindowState.minimized ? 'active' : ''}${attentionTabCount > 0 ? ' has-attention' : ''}`}
                title={
                  attentionTabCount > 0
                    ? `Có ${attentionTabCount} tab cần xác minh/đăng nhập — bấm để mở cửa sổ trình duyệt`
                    : 'Mở hoặc đưa cửa sổ Trình duyệt đa hồ sơ lên trước'
                }
                onClick={() =>
                  void runUiAction('Mở cửa sổ trình duyệt', () => api.browser.showWindow())
                }
              >
                {attentionTabCount > 0 ? '⚠️' : '🌐'} Trình duyệt ({tabs.length})
              </button>
              {browserWindowState.visible && (
                <button
                  type="button"
                  className="split-btn"
                  title="Chỉ ẩn cửa sổ trình duyệt (các tab và tác vụ vẫn tiếp tục chạy ngầm)"
                  onClick={() =>
                    void runUiAction('Ẩn cửa sổ trình duyệt', () => api.browser.hideWindow())
                  }
                >
                  Ẩn
                </button>
              )}
              {canCloseBrowserProcess && (
                <button
                  type="button"
                  className="split-btn split-btn-danger"
                  title="Dừng toàn bộ tác vụ đang chạy, đóng hết tab và đóng cửa sổ trình duyệt"
                  onClick={() =>
                    void runUiAction('Đóng tiến trình trình duyệt', () =>
                      api.browser.stopAndClose()
                    )
                  }
                >
                  ✕ Đóng tiến trình
                </button>
              )}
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
            {updaterStatus && updaterStatus.stage === 'downloaded' && (
              <button
                type="button"
                className="updater-btn updater-btn-ready"
                disabled={updaterBusy}
                title={`Đã tải sẵn bản v${updaterStatus.latestVersion}. Bấm để cài đè và tự khởi động lại.`}
                onClick={() => void handleInstallAndRestart()}
              >
                🔄 Cập nhật &amp; Khởi động lại (v{updaterStatus.latestVersion})
              </button>
            )}
            {updaterStatus && updaterStatus.stage === 'installing' && (
              <button
                type="button"
                className="updater-btn updater-btn-ready"
                disabled
              >
                ⏳ Đang cài đè &amp; mở lại...
              </button>
            )}
            {updaterStatus && updaterStatus.stage === 'downloading' && (
              <button
                type="button"
                className="updater-btn updater-btn-downloading"
                style={{ '--dl-pct': `${updaterStatus.downloadPercent ?? 0}%` } as React.CSSProperties}
                title={`Đang tải v${updaterStatus.latestVersion}: ${(updaterStatus.transferredBytes / 1048576).toFixed(1)} MB${updaterStatus.totalBytes > 0 ? ` / ${(updaterStatus.totalBytes / 1048576).toFixed(1)} MB` : ''}`}
                onClick={() => openAccountConfig('hub')}
              >
                <span>
                  ⬇ Đang tải v{updaterStatus.latestVersion} ({updaterStatus.downloadPercent ?? 0}%)
                </span>
              </button>
            )}
            {updaterStatus && updaterStatus.stage === 'available' && (
              <button
                type="button"
                className="updater-btn updater-btn-available"
                disabled={updaterBusy}
                title={
                  updaterStatus.isPackaged
                    ? `Có bản mới v${updaterStatus.latestVersion}. Bấm để tải bộ cài.`
                    : `Có bản mới v${updaterStatus.latestVersion} (đang chạy Dev — không tự tải đè).`
                }
                onClick={() => void handleDownloadUpdate()}
              >
                ⬇ Tải bản mới v{updaterStatus.latestVersion}
              </button>
            )}
            {updaterStatus && updaterStatus.stage === 'checking' && (
              <span className="status-pill" title="Đang kiểm tra bản cập nhật mới từ GitHub...">
                ↻ Đang kiểm tra...
              </span>
            )}
            {updaterStatus &&
              (updaterStatus.stage === 'idle' ||
                updaterStatus.stage === 'up-to-date' ||
                updaterStatus.stage === 'unsupported' ||
                updaterStatus.stage === 'error') && (
                <button
                  type="button"
                  className="updater-btn updater-btn-version"
                  disabled={updaterBusy}
                  title={
                    updaterStatus.stage === 'error'
                      ? updaterStatus.error ?? 'Kiểm tra cập nhật gặp lỗi — bấm để thử lại'
                      : updaterStatus.stage === 'up-to-date'
                        ? `Đang ở phiên bản mới nhất (v${updaterStatus.currentVersion}) — bấm để kiểm tra lại`
                        : updaterStatus.stage === 'unsupported'
                          ? `Chế độ Dev (v${updaterStatus.currentVersion}) — bấm để kiểm tra bản mới trên GitHub`
                          : `Phiên bản v${updaterStatus.currentVersion} — bấm để kiểm tra cập nhật`
                  }
                  onClick={() => void handleCheckUpdates()}
                >
                  {updaterStatus.stage === 'error' && (
                    <span className="updater-dot-err" aria-hidden="true" />
                  )}
                  <span>v{updaterStatus.currentVersion}</span>
                </button>
              )}
          </div>
        </header>

        <div className="control-workspace">
          <GlobalAccountSidebar
            profiles={profiles}
            selectedProfileId={selectedProfileId}
            activeConfigProfileId={activeConfigProfileId}
            isCreatingProfile={
              (activeControlTab === 'settings' && settingsViewState.mode === 'create') ||
              (activeControlTab === 'accountInfo' && accountTabCreating)
            }
            sidecarConnected={sidecarStatus.connected}
            disabled={sidebarDisabled}
            busyProfileIds={sidebarBusyIds}
            attentionByProfile={attentionByProfile}
            checkMode={sidebarCheckMode}
            onSelectProfile={handleSelectProfileFromSidebar}
            onOpenCreateProfile={handleOpenCreateProfile}
            onOpenEditProfile={handleOpenEditProfileFromSidebar}
          />

          <div className="module-workspace">
            <nav className="panel-tabs" aria-label="Module chức năng">
              <button
                type="button"
                className={`panel-tab ${activeControlTab === 'accountInfo' ? 'active' : ''}`}
                aria-current={activeControlTab === 'accountInfo' ? 'page' : undefined}
                onClick={() => switchToModuleTab('accountInfo')}
              >
                <svg className="panel-tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" />
                  <circle cx="12" cy="7" r="4" />
                </svg>
                <span>Thông tin tài khoản</span>
              </button>
              <button
                type="button"
                className={`panel-tab ${activeControlTab === 'productMan' ? 'active' : ''}`}
                aria-current={activeControlTab === 'productMan' ? 'page' : undefined}
                onClick={() => switchToModuleTab('productMan')}
              >
                <svg className="panel-tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M16.5 9.4 7.55 4.24" />
                  <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" />
                  <polyline points="3.29 7 12 12 20.71 7" />
                  <line x1="12" y1="22" x2="12" y2="12" />
                </svg>
                <span>Product Man</span>
              </button>
              <button
                type="button"
                className={`panel-tab ${activeControlTab === 'orders' ? 'active' : ''}`}
                aria-current={activeControlTab === 'orders' ? 'page' : undefined}
                onClick={() => switchToModuleTab('orders')}
              >
                <svg className="panel-tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect x="8" y="2" width="8" height="4" rx="1" ry="1" />
                  <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
                  <path d="m9 14 2 2 4-4" />
                </svg>
                <span>Check đơn</span>
              </button>
              <button
                type="button"
                className={`panel-tab ${activeControlTab === 'marketing' ? 'active' : ''}`}
                aria-current={activeControlTab === 'marketing' ? 'page' : undefined}
                onClick={() => switchToModuleTab('marketing')}
              >
                <svg className="panel-tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="m3 11 18-5v12L3 14v-3z" />
                  <path d="M11.6 16.8a3 3 0 1 1-5.8-1.6" />
                </svg>
                <span>Marketing</span>
                {mktAutoScheduleActive && (
                  <span className="panel-tab-auto-pill" title="Lịch tự động Marketing đang bật">
                    Auto · {mktAutoActiveCount}
                  </span>
                )}
              </button>
              <button
                type="button"
                className={`panel-tab ${activeControlTab === 'harvest' ? 'active' : ''}`}
                aria-current={activeControlTab === 'harvest' ? 'page' : undefined}
                onClick={() => switchToModuleTab('harvest')}
              >
                <svg className="panel-tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <ellipse cx="12" cy="5" rx="9" ry="3" />
                  <path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5" />
                  <path d="M3 12c0 1.66 4 3 9 3s9-1.34 9-3" />
                </svg>
                <span>Scrape Data</span>
              </button>
              <button
                type="button"
                className={`panel-tab ${activeControlTab === 'settings' ? 'active' : ''}`}
                aria-current={activeControlTab === 'settings' ? 'page' : undefined}
                onClick={() => switchToModuleTab('settings')}
              >
                <svg className="panel-tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="12" cy="12" r="3" />
                  <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
                </svg>
                <span>Cài đặt</span>
              </button>
            </nav>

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
                      void runUiAction('Dừng việc đang làm', () => api.flows.stopActiveFlow('all'))
                    }
                  >
                    ⏹ Dừng việc đang làm
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs btn-danger"
                    title="Dừng toàn bộ tác vụ, đóng hết tab và đóng cửa sổ trình duyệt"
                    onClick={() =>
                      void runUiAction('Đóng tiến trình trình duyệt', () =>
                        api.browser.stopAndClose()
                      )
                    }
                  >
                    ✕ Đóng tiến trình
                  </button>
                </div>
              </div>
            )}

            {mktAutoScheduleActive && (
              <div className="mkt-autosched-bar" role="status" aria-live="polite">
                <span className="global-flow-bar-msg">
                  🕒 Lịch tự động Marketing đang bật ({mktAutoActiveCount} TK đã tick)
                </span>
                <div className="row" style={{ gap: 6, flexShrink: 0 }}>
                  {activeControlTab !== 'marketing' && (
                    <button
                      type="button"
                      className="btn btn-xs"
                      onClick={() => switchToModuleTab('marketing')}
                    >
                      Mở Marketing
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-xs btn-stop-now"
                    onClick={() =>
                      void runUiAction('Tắt lịch tự động Marketing', () =>
                        api.marketing.saveSettings({
                          ...mktGlobalSettings,
                          autoScheduleEnabled: false
                        })
                      )
                    }
                  >
                    Tắt lịch MKT
                  </button>
                </div>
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

              <div
                className={
                  activeControlTab === 'accountInfo' ? 'pm-tab-pane' : 'pm-tab-pane is-hidden'
                }
              >
                <AccountInfoPanel
                  profiles={profiles}
                  selectedProfile={selectedProfile}
                  isCreating={accountTabCreating}
                  focusNonce={accountTabFocusNonce}
                  sessionRefreshNonce={sessionRefreshNonce}
                  ordersConfigVersion={ordersConfigVersion}
                  sidecarConnected={sidecarStatus.connected}
                  isProfileBusy={selectedProfileBusyAnyModule}
                  isLaneBusy={isLaneBusyForConfig}
                  laneBusyMap={laneBusyMap}
                  isMarketingRunBlocked={isMarketingRunBlocked}
                  tabs={tabs}
                  logs={logs}
                  attentionByProfile={attentionByProfile}
                  onClearLogs={() => setLogs([])}
                  onRequestCreate={() => setAccountTabCreating(true)}
                  onCancelCreate={() => setAccountTabCreating(false)}
                  onProfileSaved={handleProfileSaved}
                  onProfileDeleted={handleProfileDeleted}
                  onProfilesMutated={async () => {
                    const committed = await loadProfiles();
                    if (committed) setProfilesVersion((v) => v + 1);
                  }}
                  onAccountSettingsChanged={handleAccountSettingsChanged}
                  onRefreshGlobalShops={loadShops}
                  onStartMarketingSingleRun={handleStartMarketingSingleRun}
                  onError={setUiError}
                />
              </div>

              {productManVisited && (
                <div
                  className={
                    activeControlTab === 'productMan' ? 'pm-tab-pane' : 'pm-tab-pane is-hidden'
                  }
                >
                  <React.Suspense
                    fallback={<div className="muted" style={{ padding: 16 }}>Đang tải...</div>}
                  >
                    <ProductManPanel
                      profiles={profiles}
                      profilesVersion={profilesVersion}
                      selectedProfile={selectedProfile}
                      onSelectProfileId={setSelectedProfileId}
                      shops={selectedProfileShops}
                      allShops={shops}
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
                      onProfilesMutated={async () => {
                        const committed = await loadProfiles();
                        if (committed) setProfilesVersion((v) => v + 1);
                      }}
                      onRunUiAction={runUiAction}
                      onError={setUiError}
                      onSubTabChange={setPmActiveSubTab}
                      syncCheckedShopIds={syncCheckedShopIds}
                      onSyncCheckedShopIdsChange={setSyncCheckedShopIds}
                      exportCheckedShopIds={exportCheckedShopIds}
                      onExportCheckedShopIdsChange={setExportCheckedShopIds}
                      onExportShopsByProfileChange={setExportShopsByProfile}
                      multiUploadCheckedShopIds={multiUploadCheckedShopIds}
                      onMultiUploadCheckedShopIdsChange={setMultiUploadCheckedShopIds}
                      onMultiUploadPoolByProfileChange={setMultiUploadPoolByProfile}
                      attachVideoCheckedShopIds={attachVideoCheckedShopIds}
                      onAttachVideoCheckedShopIdsChange={setAttachVideoCheckedShopIds}
                      onAttachVideoPoolByProfileChange={setAttachVideoPoolByProfile}
                      liveVideoCheckedShopIds={liveVideoCheckedShopIds}
                      onLiveVideoCheckedShopIdsChange={setLiveVideoCheckedShopIds}
                      onLiveVideoPoolByProfileChange={setLiveVideoPoolByProfile}
                      priceAuctionCheckedShopIds={priceAuctionCheckedShopIds}
                      onPriceAuctionCheckedShopIdsChange={setPriceAuctionCheckedShopIds}
                      onPriceAuctionPoolByProfileChange={setPriceAuctionPoolByProfile}
                    />
                  </React.Suspense>
                </div>
              )}

              {ordersVisited && (
                <div
                  className={
                    activeControlTab === 'orders' ? 'pm-tab-pane' : 'pm-tab-pane is-hidden'
                  }
                >
                  <React.Suspense
                    fallback={<div className="muted" style={{ padding: 16 }}>Đang tải...</div>}
                  >
                    <OrdersPanel
                      profiles={profiles}
                      selectedProfile={selectedProfile}
                      ordersSelection={ordersSelection}
                      onOrdersSelectionChange={setOrdersSelection}
                      accountConfigVersion={ordersConfigVersion}
                      onOrdersSettingsChanged={() => handleAccountSettingsChanged('orders')}
                      onOpenAccountConfig={openAccountConfig}
                      flowRunning={progress.running}
                      busyProfileIds={ordersBusyIds}
                      sidecarConnected={sidecarStatus.connected}
                      onError={setUiError}
                      onProfilesMutated={async () => {
                        const committed = await loadProfiles();
                        if (committed) setProfilesVersion((v) => v + 1);
                      }}
                    />
                  </React.Suspense>
                </div>
              )}

              {marketingVisited && (
                <div
                  className={
                    activeControlTab === 'marketing' ? 'pm-tab-pane' : 'pm-tab-pane is-hidden'
                  }
                >
                  <React.Suspense
                    fallback={<div className="muted" style={{ padding: 16 }}>Đang tải...</div>}
                  >
                    <MarketingPanel
                      selectedProfile={selectedProfile}
                      checkedProfileIds={mktCheckedIds}
                      onCheckedProfileIdsChange={setMktCheckedIds}
                      sidecarConnected={sidecarStatus.connected}
                      profilesVersion={profilesVersion}
                      accountConfigVersion={marketingConfigVersion}
                      busyProfileIds={marketingBusyIds}
                      externalRunRequest={mktExternalRunRequest}
                      onExternalRunHandled={handleExternalMktRunHandled}
                      onOpenAccountConfig={openAccountConfig}
                      onError={setUiError}
                      onProfilesMutated={() => {
                        void loadProfiles().then((committed) => {
                          if (committed) setProfilesVersion((v) => v + 1);
                        });
                      }}
                    />
                  </React.Suspense>
                </div>
              )}

              {harvestVisited && (
                <div
                  className={
                    activeControlTab === 'harvest' ? 'pm-tab-pane' : 'pm-tab-pane is-hidden'
                  }
                >
                  <React.Suspense
                    fallback={<div className="muted" style={{ padding: 16 }}>Đang tải...</div>}
                  >
                    <HarvestPanel
                      sidecarConnected={sidecarStatus.connected}
                      onError={setUiError}
                    />
                  </React.Suspense>
                </div>
              )}

              {settingsVisited && (
                <div
                  className={
                    activeControlTab === 'settings' ? 'pm-tab-pane' : 'pm-tab-pane is-hidden'
                  }
                >
                  <React.Suspense
                    fallback={<div className="muted" style={{ padding: 16 }}>Đang tải...</div>}
                  >
                    <AccountConfigView
                      mode={settingsViewState.mode}
                      profile={settingsViewState.mode === 'edit' ? activeConfigProfile : null}
                      initialSection={settingsViewState.section}
                      onSectionChange={(sec) =>
                        setSettingsViewState((prev) => ({ ...prev, section: sec }))
                      }
                      returnModuleLabel={
                        settingsViewState.returnTab
                          ? MODULE_META[settingsViewState.returnTab].label
                          : settingsViewState.mode === 'create'
                            ? 'Cài đặt'
                            : null
                      }
                      activeLane={effectiveSettingsLane}
                      sidecarConnected={sidecarStatus.connected}
                      isProfileBusyAnyModule={activeConfigProfileBusyAnyModule}
                      isMarketingRunBlocked={isMarketingRunBlockedForConfig}
                      isLaneBusy={isLaneBusyForConfig}
                      onClose={handleCloseAccountConfig}
                      onProfileSaved={handleProfileSaved}
                      onProfileDeleted={handleProfileDeleted}
                      ordersConfigVersion={ordersConfigVersion}
                      onAccountSettingsChanged={handleAccountSettingsChanged}
                      onStartMarketingSingleRun={handleStartMarketingSingleRun}
                      onError={setUiError}
                      hubSection={{
                        hubConfig,
                        hubTokenInput,
                        hubTestResult,
                        hubBusy,
                        hubNotice,
                        sidecarInfo: sidecarStatus.info,
                        sidecarLastError: sidecarStatus.lastError,
                        onHubConfigChange: (updater) => {
                          setHubNotice(null);
                          setHubConfig(updater);
                        },
                        onHubTokenInputChange: (val) => {
                          setHubNotice(null);
                          setHubTokenInput(val);
                        },
                        onSaveHub: handleSaveHub,
                        onTestHub: handleTestHub,
                        updaterStatus,
                        updaterConfig,
                        updaterBusy,
                        updaterNotice,
                        onCheckUpdates: handleCheckUpdates,
                        onDownloadUpdate: handleDownloadUpdate,
                        onInstallAndRestart: handleInstallAndRestart,
                        onSaveUpdaterConfig: handleSaveUpdaterConfig
                      }}
                    />
                  </React.Suspense>
                </div>
              )}
            </div>
          </div>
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
    </div>
  );
}
