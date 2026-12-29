import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  isAllowedPickupProvince,
  validateOrdersGsheetWebAppUrl,
  validateOrdersWebhookUrl,
  type BrowserProfileDto,
  type DiscoveredShopDto,
  type OrdersAutoLoopStatusDto,
  type OrdersCheckRunStatusDto,
  type OrdersPickupAlertDto,
  type OrdersProfileRunState,
  type OrdersShopStateDto
} from '@new-shopee-tools/shared-contracts';
import {
  buildOrdersCustomShopPayload,
  getEffectiveSelectedShopKeys,
  registerKnownShopsForProfile,
  setOrdersProfileShopSelection,
  type OrdersAccShopSelectionState
} from '../components/acc-shop-selection';
import {
  clampInt,
  formatOrdersDateTime,
  formatSotLyDo,
  IDLE_ORDERS_CHECK_STATUS,
  pickupAddressStatusMeta
} from './types';

interface OrdersRunSubTabProps {
  profiles: BrowserProfileDto[];
  selectedProfile: BrowserProfileDto | null;
  ordersSelection: OrdersAccShopSelectionState;
  onOrdersSelectionChange: React.Dispatch<React.SetStateAction<OrdersAccShopSelectionState>>;
  accountConfigVersion?: number;
  onOrdersSettingsChanged?: () => void;
  onOpenAccountConfig?: (section: 'profile' | 'orders' | 'marketing') => void;
  flowRunning?: boolean;
  busyProfileIds?: number[];
  sidecarConnected: boolean;
  onDataUpdated: () => void;
  onError: (msg: string | null) => void;
  onProfilesMutated?: () => void | Promise<void>;
}

interface MergedOrderShopRow {
  shop: DiscoveredShopDto;
  state: OrdersShopStateDto | null;
  displayName: string;
}

function shopLabel(shop: DiscoveredShopDto): string {
  return shop.shopName?.trim() || shop.shopLogin?.trim() || shop.rowKey;
}

export function OrdersRunSubTab({
  profiles,
  selectedProfile,
  ordersSelection,
  onOrdersSelectionChange,
  accountConfigVersion,
  onOrdersSettingsChanged,
  onOpenAccountConfig,
  busyProfileIds,
  sidecarConnected,
  onDataUpdated,
  onError,
  onProfilesMutated
}: OrdersRunSubTabProps): React.ReactElement {
  const api = window.shopeeApp;

  const profileId = selectedProfile?.id ?? null;

  const [shops, setShops] = useState<DiscoveredShopDto[]>([]);
  const [shopStates, setShopStates] = useState<OrdersShopStateDto[]>([]);
  const [loadingShops, setLoadingShops] = useState(false);
  const [shopSearch, setShopSearch] = useState('');

  // O1 check options
  const [onlyNewPrepare, setOnlyNewPrepare] = useState(true);
  const [readFinals, setReadFinals] = useState(true);
  const [maxFinals, setMaxFinals] = useState(30);
  const [maxPages, setMaxPages] = useState(10);
  const [checkReturns, setCheckReturns] = useState(true);
  const [reportVisit, setReportVisit] = useState(true);

  // O2 + O3 profile settings & alerts
  const [pickupAlerts, setPickupAlerts] = useState<OrdersPickupAlertDto[]>([]);
  const [dismissingAlertKey, setDismissingAlertKey] = useState<string | null>(null);
  const [pickupProvince, setPickupProvince] = useState('');
  const [invoiceDir, setInvoiceDir] = useState('');
  const [loadingSettings, setLoadingSettings] = useState(false);

  // O2 + O3 per-run toggles (synced from profile settings on profile change / config save)
  const [prepareOrders, setPrepareOrders] = useState(false);
  const [redownloadMissingSlips, setRedownloadMissingSlips] = useState(false);

  // O4 Google Sheet config & sync state
  const [gsheetWebAppUrl, setGsheetWebAppUrl] = useState('');
  const [savedGsheetUrl, setSavedGsheetUrl] = useState('');
  const [gsheetTabName, setGsheetTabName] = useState('');
  const [gsheetSheet2, setGsheetSheet2] = useState('');
  const [gsheetAutoTab, setGsheetAutoTab] = useState('');
  const [gsheetUpdatedAt, setGsheetUpdatedAt] = useState<string | null>(null);
  const [loadingGsheet, setLoadingGsheet] = useState(false);
  const [savingGsheet, setSavingGsheet] = useState(false);
  const [pullingGsheet, setPullingGsheet] = useState(false);
  const [pushingGsheet, setPushingGsheet] = useState(false);
  const [syncingAlerts, setSyncingAlerts] = useState(false);
  const [gsheetNotice, setGsheetNotice] = useState<{
    level: 'ok' | 'warn' | 'info';
    text: string;
  } | null>(null);

  // Slack / Notify webhook config state
  const [notifyLoiApp, setNotifyLoiApp] = useState('');
  const [savedNotifyLoiApp, setSavedNotifyLoiApp] = useState('');
  const [notifyDonMoi, setNotifyDonMoi] = useState('');
  const [notifyDonTra, setNotifyDonTra] = useState('');
  const [notifyUpdatedAt, setNotifyUpdatedAt] = useState<string | null>(null);
  const [loadingNotify, setLoadingNotify] = useState(false);
  const [savingNotify, setSavingNotify] = useState(false);
  const [testingNotify, setTestingNotify] = useState(false);
  const [notifyNotice, setNotifyNotice] = useState<{
    level: 'ok' | 'warn' | 'info';
    text: string;
  } | null>(null);

  // O4 per-run toggles
  const [pushToGsheet, setPushToGsheet] = useState(true);

  // Auto-loop & Hub directory sync state
  const [autoLoopEnabled, setAutoLoopEnabled] = useState(false);
  const [autoLoopIntervalMinutes, setAutoLoopIntervalMinutes] = useState(15);
  const [autoLoopProfileIds, setAutoLoopProfileIds] = useState<number[]>([]);
  const [autoPushDirectory, setAutoPushDirectory] = useState(true);
  const [enableHubCommands, setEnableHubCommands] = useState(false);
  const [parallelCount, setParallelCount] = useState(1);
  const [autoLoopStatus, setAutoLoopStatus] = useState<OrdersAutoLoopStatusDto | null>(null);
  const [loadingAutoLoop, setLoadingAutoLoop] = useState(false);
  const [savingAutoLoop, setSavingAutoLoop] = useState(false);
  const [syncingDirectory, setSyncingDirectory] = useState(false);
  const [autoLoopNotice, setAutoLoopNotice] = useState<{
    level: 'ok' | 'warn' | 'info';
    text: string;
  } | null>(null);

  // Run & action state
  const [status, setStatus] = useState<OrdersCheckRunStatusDto>(IDLE_ORDERS_CHECK_STATUS);
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [pushingHub, setPushingHub] = useState(false);
  const [notice, setNotice] = useState<{ level: 'ok' | 'warn' | 'info'; text: string } | null>(null);

  const loadReqRef = useRef(0);
  const alertsReqRef = useRef(0);
  const settingsReqRef = useRef(0);
  const profileIdRef = useRef<number | null>(profileId);
  const startingRef = useRef(false);
  const preStartRunIdRef = useRef<string | null>(null);
  const prevRunningRef = useRef(false);
  const prevAddrFailCountRef = useRef(0);
  const loadedAutoLoopParallelRef = useRef<number>(1);
  const selfOrdersVersionBumpRef = useRef(false);
  const selfGlobalBumpForProfileRef = useRef(false);
  const prevAccountConfigVersionRef = useRef(accountConfigVersion ?? 0);
  const prevProfileReloadKeyRef = useRef<{ profileId: number | null; sidecarConnected: boolean }>({
    profileId: null,
    sidecarConnected: false
  });

  useEffect(() => {
    profileIdRef.current = profileId;
  }, [profileId]);

  const sortedProfiles = useMemo(() => {
    return [...profiles].sort((a, b) => a.name.localeCompare(b.name, 'vi'));
  }, [profiles]);

  const activeProfile = selectedProfile;

  const multiProfileIds = useMemo(() => {
    const validIds = new Set(profiles.map((p) => p.id));
    return ordersSelection.checkedProfileIds.filter((id) => validIds.has(id));
  }, [ordersSelection.checkedProfileIds, profiles]);

  const selectedRowKeys = useMemo(() => {
    if (profileId === null) return new Set<string>();
    return new Set(
      getEffectiveSelectedShopKeys(
        ordersSelection,
        profileId,
        shops.map((s) => s.rowKey)
      )
    );
  }, [ordersSelection, profileId, shops]);

  const loadShopsAndStates = useCallback(
    async (pid: number, opts?: { silent?: boolean }) => {
      const reqId = ++loadReqRef.current;
      if (!opts?.silent) setLoadingShops(true);
      try {
        const [shopList, stateRes] = await Promise.all([
          api.shops.list(pid),
          api.orders.listShopStates(pid)
        ]);
        if (loadReqRef.current !== reqId || profileIdRef.current !== pid) return;
        setShops(shopList);
        setShopStates(stateRes.states ?? []);
        const rowKeys = shopList.map((s) => s.rowKey);
        onOrdersSelectionChange((prev) => registerKnownShopsForProfile(prev, pid, rowKeys));
      } catch (err) {
        if (loadReqRef.current !== reqId || profileIdRef.current !== pid) return;
        onError(`Không tải được danh sách shop Check đơn: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        if (loadReqRef.current === reqId && !opts?.silent) {
          setLoadingShops(false);
        }
      }
    },
    [api, onError, onOrdersSelectionChange]
  );

  const loadPickupAlerts = useCallback(
    async (pid: number) => {
      const reqId = ++alertsReqRef.current;
      try {
        const res = await api.orders.listPickupAlerts({ profileId: pid, activeOnly: true });
        if (alertsReqRef.current !== reqId || profileIdRef.current !== pid) return;
        setPickupAlerts(res.alerts ?? []);
      } catch {
        if (alertsReqRef.current !== reqId || profileIdRef.current !== pid) return;
        setPickupAlerts([]);
      }
    },
    [api]
  );

  const loadProfileSettings = useCallback(
    async (pid: number) => {
      const reqId = ++settingsReqRef.current;
      setLoadingSettings(true);
      try {
        const s = await api.orders.getProfileSettings(pid);
        if (settingsReqRef.current !== reqId || profileIdRef.current !== pid) return;
        setPickupProvince(s.pickupProvince ?? '');
        setInvoiceDir(s.invoiceDir ?? '');
        setPrepareOrders(Boolean(s.autoPrepare));
        setRedownloadMissingSlips(Boolean(s.autoRedownloadMissingSlips));
      } catch {
        if (settingsReqRef.current !== reqId || profileIdRef.current !== pid) return;
      } finally {
        if (settingsReqRef.current === reqId) {
          setLoadingSettings(false);
        }
      }
    },
    [api]
  );

  const refreshStatus = useCallback(async (): Promise<OrdersCheckRunStatusDto | null> => {
    try {
      const next = await api.orders.getCheckStatus();
      if (
        startingRef.current &&
        !next.running &&
        next.runId === preStartRunIdRef.current
      ) {
        return null;
      }
      setStatus(next);
      return next;
    } catch {
      return null;
    }
  }, [api]);

  const loadGsheetConfig = useCallback(async () => {
    setLoadingGsheet(true);
    try {
      const cfg = await api.orders.getGsheetConfig();
      setGsheetWebAppUrl(cfg.webAppUrl ?? '');
      setSavedGsheetUrl(cfg.webAppUrl ?? '');
      setGsheetTabName(cfg.tabName ?? '');
      setGsheetSheet2(cfg.sheet2 ?? '');
      setGsheetAutoTab(cfg.effectiveAutoTab ?? '');
      setGsheetUpdatedAt(cfg.updatedAt ?? null);
    } catch (err) {
      setGsheetNotice({
        level: 'warn',
        text: `Không tải được cấu hình GSheet: ${err instanceof Error ? err.message : String(err)}`
      });
    } finally {
      setLoadingGsheet(false);
    }
  }, [api]);

  const applyNotifyConfigDto = (cfg: {
    webhookLoiApp: string;
    webhookDonMoi: string;
    webhookDonTra: string;
    updatedAt: string | null;
  }) => {
    setNotifyLoiApp(cfg.webhookLoiApp ?? '');
    setSavedNotifyLoiApp(cfg.webhookLoiApp ?? '');
    setNotifyDonMoi(cfg.webhookDonMoi ?? '');
    setNotifyDonTra(cfg.webhookDonTra ?? '');
    setNotifyUpdatedAt(cfg.updatedAt ?? null);
  };

  const loadNotifyConfig = useCallback(async () => {
    setLoadingNotify(true);
    try {
      const cfg = await api.orders.getNotifyConfig();
      applyNotifyConfigDto(cfg);
    } catch (err) {
      setNotifyNotice({
        level: 'warn',
        text: `Không tải được cấu hình Slack: ${err instanceof Error ? err.message : String(err)}`
      });
    } finally {
      setLoadingNotify(false);
    }
  }, [api]);

  const loadAutoLoopState = useCallback(async () => {
    setLoadingAutoLoop(true);
    try {
      const [settings, st] = await Promise.all([
        api.orders.getAutoLoopSettings(),
        api.orders.getAutoLoopStatus()
      ]);
      setAutoLoopEnabled(Boolean(settings.enabled));
      setAutoLoopIntervalMinutes(clampInt(settings.intervalMinutes, 15, 1, 1440));
      setAutoLoopProfileIds(Array.isArray(settings.profileIds) ? settings.profileIds : []);
      setAutoPushDirectory(Boolean(settings.autoPushDirectory));
      setEnableHubCommands(Boolean(settings.enableHubCommands));
      const loadedParallel = clampInt(settings.parallelCount ?? 1, 1, 1, 4);
      loadedAutoLoopParallelRef.current = loadedParallel;
      setParallelCount(loadedParallel);
      setAutoLoopStatus(st);
    } catch (err) {
      setAutoLoopNotice({
        level: 'warn',
        text: `Không tải được lịch tự động: ${err instanceof Error ? err.message : String(err)}`
      });
    } finally {
      setLoadingAutoLoop(false);
    }
  }, [api]);

  // Hydrate check status, GSheet config & auto-loop on mount & whenever sidecar connects
  useEffect(() => {
    if (!sidecarConnected) return;
    void api.orders
      .getCheckStatus()
      .then((s) => {
        setStatus(s);
        prevRunningRef.current = s.running;
      })
      .catch(() => undefined);
    void loadGsheetConfig();
    void loadNotifyConfig();
    void loadAutoLoopState();
  }, [api, loadAutoLoopState, loadGsheetConfig, loadNotifyConfig, sidecarConnected]);

  // Subscribe to live auto-loop status broadcasts & shop updates
  useEffect(() => {
    const offAutoLoop = api.events.onOrdersAutoLoopStatus((st) => {
      setAutoLoopStatus(st);
    });
    const offShops = api.events.onShopsChanged((changedProfileId) => {
      if (changedProfileId === profileIdRef.current) {
        void loadShopsAndStates(changedProfileId, { silent: true });
      }
    });
    return () => {
      offAutoLoop();
      offShops();
    };
  }, [api, loadShopsAndStates]);

  // Reload global notify & gsheet configs on external accountConfigVersion changes
  useEffect(() => {
    const isSelfBump = selfOrdersVersionBumpRef.current;
    selfOrdersVersionBumpRef.current = false;
    const currentVer = accountConfigVersion ?? 0;
    if (currentVer === prevAccountConfigVersionRef.current) return;
    prevAccountConfigVersionRef.current = currentVer;
    if (!sidecarConnected || !currentVer) return;
    if (isSelfBump) return;
    void loadGsheetConfig();
    void loadNotifyConfig();
  }, [accountConfigVersion, loadGsheetConfig, loadNotifyConfig, sidecarConnected]);

  // Reload shops, order states, pickup alerts & profile settings when active profile or saved config changes
  useEffect(() => {
    const isSelfGlobalBump = selfGlobalBumpForProfileRef.current;
    selfGlobalBumpForProfileRef.current = false;
    const prevKey = prevProfileReloadKeyRef.current;
    const profileOrConnChanged =
      prevKey.profileId !== profileId || prevKey.sidecarConnected !== sidecarConnected;
    prevProfileReloadKeyRef.current = { profileId, sidecarConnected };

    if (!sidecarConnected || profileId === null) {
      loadReqRef.current += 1;
      alertsReqRef.current += 1;
      settingsReqRef.current += 1;
      setShops([]);
      setShopStates([]);
      setPickupAlerts([]);
      setPickupProvince('');
      setInvoiceDir('');
      setPrepareOrders(false);
      setRedownloadMissingSlips(false);
      return;
    }
    if (isSelfGlobalBump && !profileOrConnChanged) {
      return;
    }
    void loadShopsAndStates(profileId);
    void loadPickupAlerts(profileId);
    void loadProfileSettings(profileId);
  }, [
    loadPickupAlerts,
    loadProfileSettings,
    loadShopsAndStates,
    profileId,
    sidecarConnected,
    accountConfigVersion
  ]);

  const ordersSlotActive = Boolean(autoLoopStatus?.running) || (busyProfileIds?.length ?? 0) > 0;

  // Clear stopping flag once run stops
  useEffect(() => {
    if (!starting && !status.running && !ordersSlotActive) {
      setStopping(false);
    }
  }, [starting, status.running, ordersSlotActive]);

  // Poll getCheckStatus every 1s while running, starting, or background auto-loop/hub run is active
  useEffect(() => {
    if (!starting && !status.running && !ordersSlotActive) return;
    let active = true;
    const pollOnce = () => {
      void refreshStatus().then((next) => {
        if (!active || !next) return;
        const addrFailCount = next.results.filter(
          (r) =>
            r.pickupAddressStatus === 'failed' || r.pickupAddressStatus === 'retry_failed'
        ).length;
        if (next.running && addrFailCount > prevAddrFailCountRef.current) {
          prevAddrFailCountRef.current = addrFailCount;
          const pid = next.profileId ?? profileIdRef.current;
          if (pid !== null && profileIdRef.current === pid) {
            void loadPickupAlerts(pid);
          }
        }
        if (prevRunningRef.current && !next.running) {
          prevRunningRef.current = false;
          prevAddrFailCountRef.current = 0;
          const pid = profileIdRef.current;
          if (pid !== null) {
            void loadShopsAndStates(pid, { silent: true });
            void loadPickupAlerts(pid);
          }
          onDataUpdated();
        } else {
          prevRunningRef.current = next.running;
        }
      });
    };
    pollOnce();
    const timer = window.setInterval(pollOnce, 1000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [
    loadPickupAlerts,
    loadShopsAndStates,
    onDataUpdated,
    ordersSlotActive,
    refreshStatus,
    starting,
    status.running
  ]);

  const mergedRows = useMemo<MergedOrderShopRow[]>(() => {
    const byRowKey = new Map<string, OrdersShopStateDto>();
    const byShopId = new Map<number, OrdersShopStateDto>();
    for (const st of shopStates) {
      if (st.shopRowKey) byRowKey.set(st.shopRowKey, st);
      if (st.shopId !== null) byShopId.set(st.shopId, st);
    }
    return shops.map((shop) => {
      const matched =
        byRowKey.get(shop.rowKey) ??
        (shop.shopId !== null ? byShopId.get(shop.shopId) ?? null : null);
      return {
        shop,
        state: matched,
        displayName: shopLabel(shop)
      };
    });
  }, [shops, shopStates]);

  const filteredRows = useMemo(() => {
    const q = shopSearch.trim().toLowerCase();
    if (!q) return mergedRows;
    return mergedRows.filter(({ shop, displayName }) => {
      const hay = [
        displayName,
        shop.shopName ?? '',
        shop.shopLogin ?? '',
        shop.rowKey,
        shop.shopId !== null ? String(shop.shopId) : ''
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [mergedRows, shopSearch]);

  const needAttentionCount = useMemo(
    () =>
      mergedRows.filter(
        ({ state }) => (state?.missingFinalCount ?? 0) > 0 || Boolean(state?.conSot)
      ).length,
    [mergedRows]
  );

  const resultTotals = useMemo(() => {
    let ok = 0;
    let err = 0;
    let scanned = 0;
    let inserted = 0;
    let updated = 0;
    let finalsRead = 0;
    let finalsTarget = 0;
    let returnInserted = 0;
    let preparedCount = 0;
    let slipsSavedCount = 0;
    let redownloaded = 0;
    let gsheetSent = 0;
    let gsheetAdded = 0;
    let gsheetErrors = 0;
    for (const r of status.results) {
      if (r.ok) ok += 1;
      else err += 1;
      scanned += r.scannedCount;
      inserted += r.insertedCount;
      updated += r.updatedCount;
      finalsRead += r.finalsRead;
      finalsTarget += r.finalsTarget;
      returnInserted += r.returnInserted ?? 0;
      preparedCount += r.preparedCount ?? 0;
      slipsSavedCount += r.slipsSavedCount ?? 0;
      redownloaded += r.missingSlipsRedownloaded ?? 0;
      gsheetSent += r.gsheetSent ?? 0;
      gsheetAdded += r.gsheetAdded ?? 0;
      gsheetErrors += r.gsheetErrors ?? 0;
    }
    return {
      ok,
      err,
      scanned,
      inserted,
      updated,
      finalsRead,
      finalsTarget,
      returnInserted,
      preparedCount,
      slipsSavedCount,
      redownloaded,
      gsheetSent,
      gsheetAdded,
      gsheetErrors
    };
  }, [status.results]);

  const missingPreRunItems = useMemo(() => {
    const items: string[] = [];
    const persistedGsUrl = savedGsheetUrl.trim();
    const gsUrlErr = validateOrdersGsheetWebAppUrl(persistedGsUrl);
    if (gsUrlErr) {
      items.push(gsUrlErr);
    }
    if (gsheetWebAppUrl.trim() !== persistedGsUrl) {
      items.push('URL Google Sheet có thay đổi chưa bấm "Lưu GSheet (+ đẩy Hub)"');
    }

    const persistedWh = savedNotifyLoiApp.trim();
    if (!persistedWh) {
      items.push('Slack Webhook cảnh báo lỗi địa chỉ');
    } else {
      const invalidMsg = validateOrdersWebhookUrl(persistedWh);
      if (invalidMsg) {
        items.push(`Slack Webhook cảnh báo lỗi: ${invalidMsg}`);
      }
    }
    if (notifyLoiApp.trim() !== persistedWh) {
      items.push('Slack Webhook cảnh báo lỗi có thay đổi chưa bấm "Lưu cấu hình Slack"');
    }

    if (activeProfile) {
      const prov = pickupProvince.trim();
      if (!prov || !isAllowedPickupProvince(prov)) {
        items.push('Tỉnh lấy hàng hợp lệ (Thanh Hóa / Hà Nội / TP Hồ Chí Minh)');
      }
      if (!invoiceDir.trim()) {
        items.push('Thư mục lưu phiếu PDF');
      }
    }

    return items;
  }, [
    activeProfile,
    gsheetWebAppUrl,
    invoiceDir,
    notifyLoiApp,
    pickupProvince,
    savedGsheetUrl,
    savedNotifyLoiApp
  ]);

  const isBusy = starting || status.running || ordersSlotActive;
  const activeProfileBusyElsewhere = Boolean(
    activeProfile && !status.running && !ordersSlotActive && (busyProfileIds?.includes(activeProfile.id) ?? false)
  );
  const startDisabled =
    !sidecarConnected ||
    isBusy ||
    activeProfileBusyElsewhere ||
    !activeProfile ||
    selectedRowKeys.size === 0;
  const multiStartDisabled = !sidecarConnected || isBusy || multiProfileIds.length === 0;
  const isMultiRunView =
    (status.profileProgress?.length ?? 0) > 1 || (status.totalProfiles ?? 0) > 1;

  const progressPercent =
    status.totalShops > 0
      ? Math.max(0, Math.min(100, Math.round((status.currentShopIndex / status.totalShops) * 100)))
      : 0;

  const handleToggleShop = (rowKey: string) => {
    if (profileId === null) return;
    const allKeys = shops.map((s) => s.rowKey);
    const next = new Set(selectedRowKeys);
    if (next.has(rowKey)) next.delete(rowKey);
    else next.add(rowKey);
    onOrdersSelectionChange((prev) =>
      setOrdersProfileShopSelection(prev, profileId, allKeys, [...next])
    );
  };

  const handleSelectAllVisible = () => {
    if (profileId === null) return;
    const allKeys = shops.map((s) => s.rowKey);
    const next = new Set(selectedRowKeys);
    for (const r of filteredRows) next.add(r.shop.rowKey);
    onOrdersSelectionChange((prev) =>
      setOrdersProfileShopSelection(prev, profileId, allKeys, [...next])
    );
  };

  const handleClearSelection = () => {
    if (profileId === null) return;
    const allKeys = shops.map((s) => s.rowKey);
    onOrdersSelectionChange((prev) =>
      setOrdersProfileShopSelection(prev, profileId, allKeys, [])
    );
  };

  const handleSelectNeedAttention = () => {
    if (profileId === null) return;
    const allKeys = shops.map((s) => s.rowKey);
    const attentionKeys = mergedRows
      .filter(
        ({ state }) => (state?.missingFinalCount ?? 0) > 0 || Boolean(state?.conSot)
      )
      .map(({ shop }) => shop.rowKey);
    onOrdersSelectionChange((prev) =>
      setOrdersProfileShopSelection(prev, profileId, allKeys, attentionKeys)
    );
  };

  const handleStartCheck = async () => {
    if (!activeProfile || selectedRowKeys.size === 0 || isBusy || activeProfileBusyElsewhere) return;

    const clampedMaxFinals = clampInt(maxFinals, 30, 1, 100);
    const clampedMaxPages = clampInt(maxPages, 10, 1, 50);
    setMaxFinals(clampedMaxFinals);
    setMaxPages(clampedMaxPages);

    const rowKeys = shops
      .filter((s) => selectedRowKeys.has(s.rowKey))
      .map((s) => s.rowKey);
    if (rowKeys.length === 0) return;

    preStartRunIdRef.current = status.runId ?? null;
    startingRef.current = true;
    prevRunningRef.current = true;
    prevAddrFailCountRef.current = 0;
    setStarting(true);
    setStopping(false);
    setNotice(null);
    onError(null);

    setStatus((prev) => ({
      ...prev,
      running: true,
      profileId: activeProfile.id,
      phaseText: 'Đang khởi chạy Check đơn…',
      message: `Chuẩn bị quét ${rowKeys.length} shop`,
      currentShopIndex: 0,
      totalShops: rowKeys.length,
      currentShopName: null,
      error: null
    }));

    try {
      const res = await api.orders.startCheck({
        profileId: activeProfile.id,
        shopRowKeys: rowKeys,
        onlyNewPrepare,
        readFinals,
        maxFinals: clampedMaxFinals,
        maxPages: clampedMaxPages,
        checkReturns,
        reportVisit,
        prepareOrders,
        pickupProvince: pickupProvince.trim() || null,
        invoiceDir: invoiceDir.trim() || null,
        redownloadMissingSlips,
        pushToGsheet
      });
      setNotice({
        level: res.ok ? 'ok' : 'warn',
        text: res.message || (res.ok ? 'Đã hoàn tất Check đơn.' : 'Check đơn kết thúc với cảnh báo.')
      });
      if (!res.ok) {
        onError(res.message);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onError(`Chạy Check đơn thất bại: ${msg}`);
      setNotice({ level: 'warn', text: `Lỗi Check đơn: ${msg}` });
    } finally {
      startingRef.current = false;
      prevRunningRef.current = false;
      prevAddrFailCountRef.current = 0;
      setStarting(false);
      try {
        const finalStatus = await api.orders.getCheckStatus();
        setStatus(finalStatus);
      } catch {
        setStatus((prev) => ({ ...prev, running: false }));
      }
      const targetPid = profileIdRef.current;
      if (targetPid !== null) {
        await loadShopsAndStates(targetPid, { silent: true });
        await loadPickupAlerts(targetPid);
      }
      onDataUpdated();
    }
  };

  const handleStartMultiCheck = async () => {
    if (multiProfileIds.length === 0 || isBusy) return;

    const clampedMaxFinals = clampInt(maxFinals, 30, 1, 100);
    const clampedMaxPages = clampInt(maxPages, 10, 1, 50);
    const clampedParallel = clampInt(parallelCount, 1, 1, 4);
    setMaxFinals(clampedMaxFinals);
    setMaxPages(clampedMaxPages);
    setParallelCount(clampedParallel);

    if (clampedParallel !== loadedAutoLoopParallelRef.current) {
      try {
        const saved = await api.orders.saveAutoLoopSettings({
          enabled: autoLoopEnabled,
          intervalMinutes: clampInt(autoLoopIntervalMinutes, 15, 1, 1440),
          profileIds: autoLoopProfileIds,
          autoPushDirectory,
          enableHubCommands,
          parallelCount: clampedParallel
        });
        loadedAutoLoopParallelRef.current = clampInt(saved.parallelCount ?? clampedParallel, 1, 1, 4);
      } catch (err) {
        setNotice({
          level: 'warn',
          text: `Không lưu được số luồng song song (vẫn tiếp tục chạy): ${err instanceof Error ? err.message : String(err)}`
        });
      }
    }

    preStartRunIdRef.current = status.runId ?? null;
    startingRef.current = true;
    prevRunningRef.current = true;
    prevAddrFailCountRef.current = 0;
    setStarting(true);
    setStopping(false);
    setNotice(null);
    onError(null);

    setStatus((prev) => ({
      ...prev,
      running: true,
      profileId: null,
      phaseText: `Đang khởi chạy ${multiProfileIds.length} hồ sơ (tối đa ${clampedParallel} luồng)…`,
      message: `Chuẩn bị chạy song song ${multiProfileIds.length} hồ sơ`,
      currentShopIndex: 0,
      totalShops: 0,
      currentShopName: null,
      error: null,
      parallelCount: clampedParallel,
      totalProfiles: multiProfileIds.length,
      completedProfiles: 0,
      activeProfileNames: [],
      profileProgress: multiProfileIds.map((pid) => ({
        profileId: pid,
        profileName: profiles.find((p) => p.id === pid)?.name ?? `Hồ sơ #${pid}`,
        status: 'pending',
        currentShopIndex: 0,
        totalShops: 0,
        currentShopName: null,
        okShops: 0,
        failedShops: 0,
        phaseText: 'Chờ đến lượt...',
        error: null
      }))
    }));

    try {
      const res = await api.orders.startMultiCheck({
        profileIds: multiProfileIds,
        shopRowKeysByProfile: buildOrdersCustomShopPayload(ordersSelection),
        parallelCount: clampedParallel,
        onlyNewPrepare,
        readFinals,
        maxFinals: clampedMaxFinals,
        maxPages: clampedMaxPages,
        checkReturns,
        reportVisit,
        prepareOrders,
        redownloadMissingSlips,
        pushToGsheet
      });
      setNotice({
        level: res.ok ? 'ok' : 'warn',
        text:
          res.message ||
          (res.ok ? 'Đã hoàn tất chạy song song nhiều hồ sơ.' : 'Chạy song song kết thúc với cảnh báo.')
      });
      if (!res.ok) {
        onError(res.message);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onError(`Chạy song song thất bại: ${msg}`);
      setNotice({ level: 'warn', text: `Lỗi chạy song song: ${msg}` });
    } finally {
      startingRef.current = false;
      prevRunningRef.current = false;
      prevAddrFailCountRef.current = 0;
      setStarting(false);
      try {
        const finalStatus = await api.orders.getCheckStatus();
        setStatus(finalStatus);
      } catch {
        setStatus((prev) => ({ ...prev, running: false }));
      }
      if (profileIdRef.current !== null) {
        await loadShopsAndStates(profileIdRef.current, { silent: true });
        await loadPickupAlerts(profileIdRef.current);
      }
      onDataUpdated();
    }
  };

  const handleStopCheck = async () => {
    setStopping(true);
    try {
      const res = await api.orders.stopCheck();
      if (!res.ok) {
        setStopping(false);
      }
      setNotice({
        level: res.ok ? 'info' : 'warn',
        text: res.message || 'Đã gửi yêu cầu dừng Check đơn.'
      });
    } catch (err) {
      setStopping(false);
      onError(`Dừng Check đơn thất bại: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handlePushPendingHub = async () => {
    setPushingHub(true);
    onError(null);
    try {
      const res = await api.orders.pushPendingToHub();
      setNotice({
        level: res.failed > 0 || res.soldFailed > 0 ? 'warn' : 'ok',
        text: res.message || `Đã đẩy ${res.pushed}/${res.attempted} đơn lên Hub (lỗi ${res.failed}, đã đánh dấu bán ${res.soldMarked}).`
      });
      if (profileId !== null) {
        await loadShopsAndStates(profileId, { silent: true });
      }
      onDataUpdated();
    } catch (err) {
      onError(`Đẩy Hub thủ công thất bại: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setPushingHub(false);
    }
  };

  const handleDismissAlert = async (alert: OrdersPickupAlertDto) => {
    const key = `${alert.profileId}:${alert.shopLogin}`;
    setDismissingAlertKey(key);
    onError(null);
    try {
      const res = await api.orders.dismissPickupAlert(alert.profileId, alert.shopLogin);
      if (res.hubError) {
        setNotice({
          level: 'warn',
          text: `Đã đóng cảnh báo "${alert.shopLogin}" cục bộ, nhưng lỗi đồng bộ Hub: ${res.hubError}`
        });
      } else if (res.dismissed) {
        setNotice({
          level: 'ok',
          text: `Đã đóng cảnh báo lỗi địa chỉ của shop "${alert.shopLogin}".`
        });
      } else {
        setNotice({
          level: 'info',
          text: `Không tìm thấy cảnh báo đang mở cho shop "${alert.shopLogin}".`
        });
      }
      if (profileId !== null) {
        await loadPickupAlerts(profileId);
      }
      onDataUpdated();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onError(`Đóng cảnh báo lỗi địa chỉ thất bại: ${msg}`);
      setNotice({ level: 'warn', text: `Lỗi đóng cảnh báo: ${msg}` });
    } finally {
      setDismissingAlertKey(null);
    }
  };

  const applyGsheetConfigDto = (cfg: {
    webAppUrl: string;
    tabName: string;
    sheet2: string;
    effectiveAutoTab: string;
    updatedAt: string | null;
  }) => {
    setGsheetWebAppUrl(cfg.webAppUrl ?? '');
    setSavedGsheetUrl(cfg.webAppUrl ?? '');
    setGsheetTabName(cfg.tabName ?? '');
    setGsheetSheet2(cfg.sheet2 ?? '');
    setGsheetAutoTab(cfg.effectiveAutoTab ?? '');
    setGsheetUpdatedAt(cfg.updatedAt ?? null);
  };

  const handleSaveGsheetConfig = async () => {
    const url = gsheetWebAppUrl.trim();
    if (url) {
      const urlErr = validateOrdersGsheetWebAppUrl(url);
      if (urlErr) {
        setGsheetNotice({ level: 'warn', text: urlErr });
        return;
      }
    }
    setSavingGsheet(true);
    setGsheetNotice(null);
    try {
      const res = await api.orders.saveGsheetConfig({
        webAppUrl: url,
        tabName: gsheetTabName.trim(),
        sheet2: gsheetSheet2.trim(),
        pushToHub: true
      });
      applyGsheetConfigDto(res.config);
      if (!res.saved) {
        setGsheetNotice({ level: 'warn', text: 'Không lưu được cấu hình Google Sheet.' });
      } else if (res.hubError) {
        setGsheetNotice({
          level: 'warn',
          text: `Đã lưu GSheet cục bộ, nhưng lỗi đẩy Hub: ${res.hubError}`
        });
      } else if (res.hubPushed) {
        setGsheetNotice({
          level: 'ok',
          text: 'Đã lưu cấu hình GSheet và đẩy lên Hub thành công.'
        });
      } else {
        setGsheetNotice({
          level: 'ok',
          text: 'Đã lưu cấu hình GSheet cục bộ.'
        });
      }
      if (res.saved && onOrdersSettingsChanged) {
        selfOrdersVersionBumpRef.current = true;
        selfGlobalBumpForProfileRef.current = true;
        onOrdersSettingsChanged?.();
      }
    } catch (err) {
      setGsheetNotice({
        level: 'warn',
        text: `Lưu GSheet thất bại: ${err instanceof Error ? err.message : String(err)}`
      });
    } finally {
      setSavingGsheet(false);
    }
  };

  const handlePullGsheetConfig = async () => {
    setPullingGsheet(true);
    setGsheetNotice(null);
    try {
      const res = await api.orders.pullGsheetConfigFromHub();
      applyGsheetConfigDto(res.config);
      setGsheetNotice({
        level: res.fetched && res.applied ? 'ok' : res.fetched ? 'info' : 'warn',
        text:
          res.message ||
          (res.applied
            ? 'Đã kéo và áp dụng cấu hình GSheet từ Hub.'
            : 'Không có cấu hình mới từ Hub.')
      });
      if (res.applied && onOrdersSettingsChanged) {
        selfOrdersVersionBumpRef.current = true;
        selfGlobalBumpForProfileRef.current = true;
        onOrdersSettingsChanged?.();
      }
    } catch (err) {
      setGsheetNotice({
        level: 'warn',
        text: `Kéo cấu hình GSheet thất bại: ${err instanceof Error ? err.message : String(err)}`
      });
    } finally {
      setPullingGsheet(false);
    }
  };

  const handlePushGsheetNow = async () => {
    setPushingGsheet(true);
    setGsheetNotice(null);
    onError(null);
    try {
      const res = await api.orders.pushToGsheet({
        profileId,
        includeReturnCodes: true
      });
      if (res.skipped) {
        setGsheetNotice({
          level: 'warn',
          text: `Bỏ qua đẩy GSheet: ${res.skipReason || 'Không rõ lý do'}`
        });
      } else {
        const parts = [
          `GSheet: gửi ${res.ordersSent}/${res.ordersConsidered} đơn`,
          `(+${res.ordersAdded} mới, ${res.ordersUpdated} cập nhật, ${res.ordersErrors} lỗi)`,
          `· trả hàng ${res.returnCodesSent} mã`
        ];
        if (res.warnings.length > 0) {
          parts.push(`— ${res.warnings[0]}`);
        }
        setGsheetNotice({
          level: res.ordersErrors > 0 || res.warnings.length > 0 ? 'warn' : 'ok',
          text: parts.join(' ')
        });
        if (profileId !== null) {
          await loadShopsAndStates(profileId, { silent: true });
        }
        onDataUpdated();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setGsheetNotice({ level: 'warn', text: `Đẩy GSheet thất bại: ${msg}` });
      onError(`Đẩy GSheet thất bại: ${msg}`);
    } finally {
      setPushingGsheet(false);
    }
  };

  const handleSyncPickupAlertsHub = async () => {
    if (profileId === null) return;
    setSyncingAlerts(true);
    setGsheetNotice(null);
    onError(null);
    try {
      const res = await api.orders.syncPickupAlerts(profileId);
      await loadPickupAlerts(profileId);
      onDataUpdated();
      if (res.error) {
        setGsheetNotice({
          level: 'warn',
          text: `Đồng bộ CB địa chỉ Hub lỗi: ${res.error}`
        });
      } else {
        setGsheetNotice({
          level: 'ok',
          text: `CB địa chỉ Hub: đẩy ${res.pushed}, kéo áp dụng ${res.pulledApplied}, giữ cục bộ ${res.keptLocal}, đang mở ${res.activeCount}.`
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setGsheetNotice({ level: 'warn', text: `Đồng bộ CB địa chỉ thất bại: ${msg}` });
      onError(`Đồng bộ CB địa chỉ thất bại: ${msg}`);
    } finally {
      setSyncingAlerts(false);
    }
  };

  const gsheetBusy =
    loadingGsheet || savingGsheet || pullingGsheet || pushingGsheet || syncingAlerts;

  const notifyBusy = loadingNotify || savingNotify || testingNotify;

  const handleSaveNotifyConfig = async () => {
    const loi = notifyLoiApp.trim();
    const moi = notifyDonMoi.trim();
    const tra = notifyDonTra.trim();

    for (const [label, val] of [
      ['Cảnh báo lỗi địa chỉ', loi],
      ['Có đơn mới', moi],
      ['Có đơn trả hàng', tra]
    ] as const) {
      if (!val) continue;
      const err = validateOrdersWebhookUrl(val);
      if (err) {
        setNotifyNotice({ level: 'warn', text: `${label}: ${err}` });
        return;
      }
    }

    setSavingNotify(true);
    setNotifyNotice(null);
    try {
      const res = await api.orders.saveNotifyConfig({
        webhookLoiApp: loi,
        webhookDonMoi: moi,
        webhookDonTra: tra
      });
      applyNotifyConfigDto(res.config);
      setNotifyNotice({
        level: res.saved ? 'ok' : 'warn',
        text: res.saved ? 'Đã lưu cấu hình Slack Webhook.' : 'Không lưu được cấu hình Slack.'
      });
      if (res.saved && onOrdersSettingsChanged) {
        selfOrdersVersionBumpRef.current = true;
        selfGlobalBumpForProfileRef.current = true;
        onOrdersSettingsChanged?.();
      }
    } catch (err) {
      setNotifyNotice({
        level: 'warn',
        text: `Lưu cấu hình Slack thất bại: ${err instanceof Error ? err.message : String(err)}`
      });
    } finally {
      setSavingNotify(false);
    }
  };

  const handleTestNotifyWebhook = async () => {
    const url = notifyLoiApp.trim();
    if (!url) {
      setNotifyNotice({
        level: 'warn',
        text: 'Nhập URL Slack Webhook cảnh báo lỗi trước khi gửi thử.'
      });
      return;
    }
    const err = validateOrdersWebhookUrl(url);
    if (err) {
      setNotifyNotice({ level: 'warn', text: err });
      return;
    }

    setTestingNotify(true);
    setNotifyNotice(null);
    try {
      const res = await api.orders.testNotifyWebhook({
        webhookUrl: url,
        channelLabel: 'Cảnh báo lỗi địa chỉ'
      });
      setNotifyNotice({
        level: res.ok ? 'ok' : 'warn',
        text: res.message || (res.ok ? 'Đã gửi tin nhắn thử thành công.' : 'Gửi thử thất bại.')
      });
    } catch (testErr) {
      setNotifyNotice({
        level: 'warn',
        text: `Gửi thử Slack thất bại: ${testErr instanceof Error ? testErr.message : String(testErr)}`
      });
    } finally {
      setTestingNotify(false);
    }
  };

  const autoLoopBusy = loadingAutoLoop || savingAutoLoop || syncingDirectory;

  const autoLoopSelectableProfiles = useMemo(() => {
    return sortedProfiles;
  }, [sortedProfiles]);

  const handleToggleAutoLoopEnabled = (checked: boolean) => {
    setAutoLoopEnabled(checked);
    if (checked && autoLoopProfileIds.length === 0) {
      if (profileId !== null) {
        setAutoLoopProfileIds([profileId]);
      } else if (sortedProfiles[0]) {
        setAutoLoopProfileIds([sortedProfiles[0].id]);
      }
    }
  };

  const handleToggleAutoLoopProfile = (pid: number) => {
    setAutoLoopProfileIds((prev) =>
      prev.includes(pid) ? prev.filter((id) => id !== pid) : [...prev, pid]
    );
  };

  const handleSaveAutoLoop = async () => {
    const clampedInterval = clampInt(autoLoopIntervalMinutes, 15, 1, 1440);
    const clampedParallel = clampInt(parallelCount, 1, 1, 4);
    setAutoLoopIntervalMinutes(clampedInterval);
    setParallelCount(clampedParallel);
    setSavingAutoLoop(true);
    setAutoLoopNotice(null);
    try {
      const saved = await api.orders.saveAutoLoopSettings({
        enabled: autoLoopEnabled,
        intervalMinutes: clampedInterval,
        profileIds: autoLoopProfileIds,
        autoPushDirectory,
        enableHubCommands,
        parallelCount: clampedParallel
      });
      setAutoLoopEnabled(Boolean(saved.enabled));
      setAutoLoopIntervalMinutes(clampInt(saved.intervalMinutes, 15, 1, 1440));
      const savedParallel = clampInt(saved.parallelCount ?? clampedParallel, 1, 1, 4);
      loadedAutoLoopParallelRef.current = savedParallel;
      setParallelCount(savedParallel);
      setAutoLoopProfileIds(Array.isArray(saved.profileIds) ? saved.profileIds : []);
      setAutoPushDirectory(Boolean(saved.autoPushDirectory));
      setEnableHubCommands(Boolean(saved.enableHubCommands));
      try {
        const st = await api.orders.getAutoLoopStatus();
        setAutoLoopStatus(st);
      } catch {
        // Ignore transient status refresh failure
      }
      setAutoLoopNotice({
        level: 'ok',
        text: saved.enabled
          ? `Đã lưu lịch tự động: lặp mỗi ${saved.intervalMinutes} phút (${saved.profileIds.length} hồ sơ).`
          : 'Đã lưu cấu hình lịch tự động (đang tắt).'
      });
    } catch (err) {
      setAutoLoopNotice({
        level: 'warn',
        text: `Lưu lịch tự động thất bại: ${err instanceof Error ? err.message : String(err)}`
      });
    } finally {
      setSavingAutoLoop(false);
    }
  };

  const handleSyncDirectory = async () => {
    setSyncingDirectory(true);
    setAutoLoopNotice(null);
    onError(null);
    try {
      const res = await api.orders.syncAccountsDirectory({
        pullFromHub: true,
        pushToHub: true
      });
      const summary = `Kéo ${res.pulled}, tạo mới ${res.createdProfiles} hồ sơ, cập nhật ${res.upsertedShops} shop, đẩy ${res.pushedAccounts} tài khoản.`;
      if (!res.ok || res.error) {
        setAutoLoopNotice({
          level: 'warn',
          text: `Đồng bộ danh bạ TK lỗi: ${res.error || 'Không rõ lỗi'} (${summary})`
        });
      } else {
        setAutoLoopNotice({
          level: 'ok',
          text: `Đồng bộ danh bạ TK xong: ${summary}`
        });
      }
      if (res.createdProfiles > 0 || res.upsertedShops > 0) {
        await onProfilesMutated?.();
      }
      if (profileId !== null && (res.createdProfiles > 0 || res.upsertedShops > 0)) {
        await loadShopsAndStates(profileId, { silent: true });
      }
      if (res.upsertedShops > 0) {
        onDataUpdated();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setAutoLoopNotice({ level: 'warn', text: `Đồng bộ danh bạ TK thất bại: ${msg}` });
      onError(`Đồng bộ danh bạ TK thất bại: ${msg}`);
    } finally {
      setSyncingDirectory(false);
    }
  };

  const handleOpenOrdersBrowser = (targetProfile: BrowserProfileDto) => {
    onError(null);
    const op =
      targetProfile.loginType === 'subaccount'
        ? api.browser.openSubaccount(targetProfile.id, 'orders')
        : api.browser.openPortalShop(targetProfile.id, 'orders');
    void op.catch((err) => {
      onError(`Mở trình duyệt Check đơn thất bại: ${err instanceof Error ? err.message : String(err)}`);
    });
  };

  return (
    <div className="ord-stack">
      {pickupAlerts.length > 0 && (
        <section className="ord-alert-banner" role="alert">
          <div className="ord-alert-banner-head">
            <strong>
              ⚠ Cảnh báo lỗi địa chỉ lấy hàng ({pickupAlerts.length})
            </strong>
            <span className="shop-sub">
              Kiểm tra/sửa địa chỉ trên Shopee rồi bấm &ldquo;Đã sửa (Đóng)&rdquo;.
            </span>
          </div>
          <div className="ord-alert-list">
            {pickupAlerts.map((alert) => {
              const key = `${alert.profileId}:${alert.shopLogin}`;
              return (
                <div key={key} className="ord-alert-item">
                  <div className="ord-alert-meta">
                    <strong className="mono">{alert.shopLogin}</strong>
                    <span>· Tỉnh: <strong>{alert.province || '—'}</strong></span>
                    <span className="shop-sub">{formatOrdersDateTime(alert.createdAt)}</span>
                    {alert.choDay && (
                      <span
                        className="ord-pill-warn"
                        title="Cảnh báo đang chờ đẩy lên Hub"
                      >
                        Chờ đẩy Hub
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    className="btn btn-xs btn-danger"
                    disabled={dismissingAlertKey === key}
                    onClick={() => void handleDismissAlert(alert)}
                  >
                    {dismissingAlertKey === key ? 'Đang đóng…' : 'Đã sửa (Đóng)'}
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {notice && (
        <div className={`ord-notice ord-notice-${notice.level}`} role="status">
          <span style={{ flex: 1 }}>{notice.text}</span>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            onClick={() => setNotice(null)}
          >
            ×
          </button>
        </div>
      )}

      {/* Block 1: Profile & Shop Selection */}
      <section className="card">
        <div className="card-title-row" style={{ flexWrap: 'wrap' }}>
          <span className="card-title">
            1. Chọn shop — {activeProfile ? activeProfile.name : 'Chưa chọn acc'} ({selectedRowKeys.size}/{shops.length})
          </span>
          {activeProfile && (
            <button
              type="button"
              className="btn btn-xs"
              onClick={() => onOpenAccountConfig?.('orders')}
            >
              ⚙ Cấu hình ĐC &amp; Phiếu
            </button>
          )}
        </div>

        {!activeProfile ? (
          <div className="empty-profile-notice">
            Chưa có tài khoản nào. Hãy bấm <strong>+ Thêm</strong> ở cột trái để tạo tài khoản.
          </div>
        ) : (
          <>
            <div className="row-wrap" style={{ alignItems: 'center', gap: 6 }}>
              <button
                type="button"
                className="btn btn-xs btn-shopee"
                disabled={!sidecarConnected || isBusy || activeProfileBusyElsewhere}
                title="Profile trình duyệt riêng của mục Check đơn (độc lập với SP / Marketing)"
                onClick={() => handleOpenOrdersBrowser(activeProfile)}
              >
                {activeProfile.loginType === 'subaccount'
                  ? 'Mở Subaccount (Đơn)'
                  : 'Mở Kênh NB (Đơn)'}
              </button>
              <span
                className="ord-inline-cfg-summary"
                title={invoiceDir.trim() || 'Chưa cấu hình thư mục phiếu PDF'}
              >
                {loadingSettings ? (
                  'Đang tải cấu hình…'
                ) : (
                  <>
                    Tỉnh lấy: <strong>{pickupProvince.trim() || 'Chưa đặt'}</strong> · PDF:{' '}
                    <strong>
                      {invoiceDir.trim()
                        ? invoiceDir.trim().split(/[\\/]/).pop() || invoiceDir.trim()
                        : 'Chưa đặt'}
                    </strong>
                  </>
                )}
              </span>
            </div>
            <div className="row-wrap" style={{ alignItems: 'center' }}>
              <input
                className="input"
                style={{ flex: 1, minWidth: 140 }}
                placeholder="Tìm tên shop, login, #shopId…"
                value={shopSearch}
                onChange={(e) => setShopSearch(e.target.value)}
              />
              <button
                type="button"
                className="btn btn-xs"
                disabled={isBusy || filteredRows.length === 0}
                onClick={handleSelectAllVisible}
              >
                Chọn tất cả
              </button>
              <button
                type="button"
                className="btn btn-xs"
                disabled={isBusy || selectedRowKeys.size === 0}
                onClick={handleClearSelection}
              >
                Bỏ chọn
              </button>
              <button
                type="button"
                className="btn btn-xs"
                disabled={isBusy || needAttentionCount === 0}
                title="Chọn nhanh các shop còn đơn thiếu số tiền cuối hoặc check trả hàng còn sót"
                onClick={handleSelectNeedAttention}
              >
                Thiếu final / Sót ({needAttentionCount})
              </button>
              <button
                type="button"
                className="btn btn-xs"
                disabled={loadingShops || !sidecarConnected}
                onClick={() => {
                  void loadShopsAndStates(activeProfile.id);
                  void loadPickupAlerts(activeProfile.id);
                }}
              >
                {loadingShops ? 'Đang tải…' : 'Làm mới'}
              </button>
            </div>

            <div className="ord-table-wrap" style={{ maxHeight: 280 }}>
              <table className="ord-table ord-table-wide">
                <thead>
                  <tr>
                    <th style={{ width: 28 }}></th>
                    <th>Shop / Login</th>
                    <th className="ord-num-col">Đơn</th>
                    <th className="ord-num-col">CBH</th>
                    <th className="ord-num-col">Thiếu final</th>
                    <th className="ord-num-col">Mã TH</th>
                    <th>Check đơn gần nhất</th>
                    <th>Trả hàng</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredRows.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="ord-empty-cell">
                        {shops.length === 0
                          ? activeProfile.loginType === 'direct'
                            ? 'Hồ sơ này chưa có shop nào — hãy bấm Mở Kênh NB (Đơn) trước.'
                            : 'Hồ sơ này chưa có shop nào — hãy bấm Mở Subaccount (Đơn) trước.'
                          : 'Không tìm thấy shop khớp từ khoá.'}
                      </td>
                    </tr>
                  ) : (
                    filteredRows.map(({ shop, state, displayName }) => {
                      const checked = selectedRowKeys.has(shop.rowKey);
                      const hasWarn = Boolean(state?.conSot) || (state?.missingFinalCount ?? 0) > 0;
                      return (
                        <tr
                          key={shop.id}
                          className={`ord-shop-row ${checked ? 'is-selected' : ''} ${hasWarn ? 'has-warn' : ''}`}
                          onClick={() => {
                            if (!isBusy) handleToggleShop(shop.rowKey);
                          }}
                        >
                          <td onClick={(e) => e.stopPropagation()}>
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={isBusy}
                              aria-label={`Chọn ${displayName}`}
                              onChange={() => handleToggleShop(shop.rowKey)}
                            />
                          </td>
                          <td>
                            <div className="shop-name" title={displayName}>
                              {displayName}
                            </div>
                            <div className="shop-sub">
                              {shop.shopLogin || '-'}
                              {shop.shopId !== null ? ` · #${shop.shopId}` : ` · ${shop.rowKey}`}
                            </div>
                          </td>
                          <td className="ord-num-col">{state?.orderCount ?? 0}</td>
                          <td className="ord-num-col">
                            {(state?.prepareCount ?? 0) > 0 ? (
                              <span className="ord-badge ord-badge-warn">{state?.prepareCount}</span>
                            ) : (
                              '0'
                            )}
                          </td>
                          <td className="ord-num-col">
                            {(state?.missingFinalCount ?? 0) > 0 ? (
                              <span className="ord-badge ord-badge-danger">{state?.missingFinalCount}</span>
                            ) : (
                              '0'
                            )}
                          </td>
                          <td className="ord-num-col">{state?.returnCodeCount ?? 0}</td>
                          <td className="ord-date-cell">
                            {formatOrdersDateTime(state?.lastOrderCheckAt)}
                          </td>
                          <td>
                            <div className="ord-return-state">
                              <span>
                                {state?.lastReturnCount !== null && state?.lastReturnCount !== undefined
                                  ? `SL: ${state.lastReturnCount}`
                                  : 'Chưa quét'}
                              </span>
                              <span className="shop-sub">
                                {formatOrdersDateTime(state?.lastReturnCheckAt)}
                              </span>
                              {state?.conSot && (
                                <span
                                  className="ord-badge ord-badge-danger"
                                  title={state.sotLyDo ?? 'Còn sót đơn trả hàng'}
                                >
                                  ⚠ Sót: {formatSotLyDo(state.sotLyDo)}
                                </span>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>

      {/* Block 2: O4 Google Sheet Shared Config */}
      <section className="card ord-gsheet-card">
        <div className="card-title-row" style={{ flexWrap: 'wrap' }}>
          <span className="card-title">
            2. Cấu hình Google Sheet dùng chung (Web App)
          </span>
          <span className="shop-sub">
            {loadingGsheet
              ? 'Đang tải…'
              : gsheetUpdatedAt
                ? `Cập nhật: ${formatOrdersDateTime(gsheetUpdatedAt)}`
                : gsheetAutoTab
                  ? `Tab tự động: ${gsheetAutoTab}`
                  : ''}
          </span>
        </div>

        <div className="ord-gsheet-grid">
          <label className="field ord-gsheet-full">
            <span>URL Web App Apps Script (Bắt buộc *)</span>
            <input
              className="input mono"
              disabled={!sidecarConnected || gsheetBusy}
              value={gsheetWebAppUrl}
              onChange={(e) => setGsheetWebAppUrl(e.target.value)}
              placeholder="https://script.google.com/.../exec"
            />
          </label>
          <label className="field">
            <span>Tab override</span>
            <input
              className="input"
              disabled={!sidecarConnected || gsheetBusy}
              value={gsheetTabName}
              onChange={(e) => setGsheetTabName(e.target.value)}
              placeholder={`Để trống = ${gsheetAutoTab || 'tự động theo tháng'}`}
            />
          </label>
          <label className="field">
            <span>Google Sheet 2 (File phụ — Link hoặc ID)</span>
            <input
              className="input mono"
              disabled={!sidecarConnected || gsheetBusy}
              value={gsheetSheet2}
              onChange={(e) => setGsheetSheet2(e.target.value)}
              placeholder="Link hoặc Spreadsheet ID file phụ…"
            />
          </label>
        </div>

        <div className="ord-gsheet-actions">
          <button
            type="button"
            className="btn btn-xs btn-primary"
            disabled={!sidecarConnected || gsheetBusy}
            onClick={() => void handleSaveGsheetConfig()}
          >
            {savingGsheet ? 'Đang lưu…' : 'Lưu GSheet (+ đẩy Hub)'}
          </button>
          <button
            type="button"
            className="btn btn-xs"
            disabled={!sidecarConnected || gsheetBusy}
            onClick={() => void handlePullGsheetConfig()}
          >
            {pullingGsheet ? 'Đang kéo…' : 'Kéo từ Hub'}
          </button>
          <button
            type="button"
            className="btn btn-xs"
            disabled={!sidecarConnected || gsheetBusy}
            onClick={() => void handlePushGsheetNow()}
          >
            {pushingGsheet ? 'Đang đẩy GS…' : 'Đẩy GSheet ngay'}
          </button>
          <button
            type="button"
            className="btn btn-xs"
            disabled={!sidecarConnected || gsheetBusy || profileId === null}
            onClick={() => void handleSyncPickupAlertsHub()}
          >
            {syncingAlerts ? 'Đang đồng bộ…' : 'Đồng bộ CB địa chỉ Hub'}
          </button>
        </div>

        {gsheetNotice && (
          <div className={`ord-notice ord-notice-${gsheetNotice.level}`} role="status">
            <span style={{ flex: 1, wordBreak: 'break-word' }}>{gsheetNotice.text}</span>
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              onClick={() => setGsheetNotice(null)}
            >
              ×
            </button>
          </div>
        )}
      </section>

      {/* Slack / Notify Webhook Config */}
      <section className="card ord-gsheet-card">
        <div className="card-title-row" style={{ flexWrap: 'wrap' }}>
          <span className="card-title">Cấu hình thông báo Slack (Webhook)</span>
          <span className="shop-sub">
            {loadingNotify
              ? 'Đang tải…'
              : notifyUpdatedAt
                ? `Cập nhật: ${formatOrdersDateTime(notifyUpdatedAt)}`
                : ''}
          </span>
        </div>

        <div className="ord-gsheet-grid">
          <label className="field ord-gsheet-full">
            <span>URL Slack Webhook — Cảnh báo lỗi địa chỉ (Bắt buộc *)</span>
            <input
              className="input mono"
              disabled={!sidecarConnected || notifyBusy}
              value={notifyLoiApp}
              onChange={(e) => setNotifyLoiApp(e.target.value)}
              placeholder="https://hooks.slack.com/services/..."
            />
          </label>
          <label className="field">
            <span>URL Slack Webhook — Có đơn mới (tuỳ chọn)</span>
            <input
              className="input mono"
              disabled={!sidecarConnected || notifyBusy}
              value={notifyDonMoi}
              onChange={(e) => setNotifyDonMoi(e.target.value)}
              placeholder="https://hooks.slack.com/services/..."
            />
          </label>
          <label className="field">
            <span>URL Slack Webhook — Có đơn trả hàng (tuỳ chọn)</span>
            <input
              className="input mono"
              disabled={!sidecarConnected || notifyBusy}
              value={notifyDonTra}
              onChange={(e) => setNotifyDonTra(e.target.value)}
              placeholder="https://hooks.slack.com/services/..."
            />
          </label>
        </div>

        <div className="ord-gsheet-actions">
          <button
            type="button"
            className="btn btn-xs btn-primary"
            disabled={!sidecarConnected || notifyBusy}
            onClick={() => void handleSaveNotifyConfig()}
          >
            {savingNotify ? 'Đang lưu…' : 'Lưu cấu hình Slack'}
          </button>
          <button
            type="button"
            className="btn btn-xs"
            disabled={!sidecarConnected || notifyBusy}
            onClick={() => void handleTestNotifyWebhook()}
          >
            {testingNotify ? 'Đang gửi thử…' : 'Gửi thử Slack'}
          </button>
        </div>

        {notifyNotice && (
          <div className={`ord-notice ord-notice-${notifyNotice.level}`} role="status">
            <span style={{ flex: 1, wordBreak: 'break-word' }}>{notifyNotice.text}</span>
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              onClick={() => setNotifyNotice(null)}
            >
              ×
            </button>
          </div>
        )}
      </section>

      {/* Auto-Loop & Hub Directory Sync Card */}
      <section className="card ord-autoloop-card">
        <div className="card-title-row" style={{ flexWrap: 'wrap' }}>
          <span className="card-title">Tự động &amp; Đồng bộ Hub</span>
          <span
            className={`ord-badge ${
              autoLoopStatus?.running
                ? 'ord-badge-info'
                : autoLoopStatus?.enabled
                  ? 'ord-badge-ok'
                  : 'ord-badge-muted'
            }`}
          >
            {loadingAutoLoop
              ? 'Đang tải…'
              : autoLoopStatus?.running
                ? 'Đang chạy'
                : autoLoopStatus?.enabled
                  ? 'Đang bật'
                  : 'Đang tắt'}
          </span>
        </div>

        <div className="ord-autoloop-top">
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={autoLoopEnabled}
              disabled={!sidecarConnected || autoLoopBusy}
              onChange={(e) => handleToggleAutoLoopEnabled(e.target.checked)}
            />
            <strong>Tự động lặp Check đơn</strong>
          </label>
          <div className="row-wrap" style={{ gap: 10 }}>
            <label className="ord-autoloop-interval">
              <span>Chu kỳ (phút)</span>
              <input
                type="number"
                className="input mono"
                min={1}
                max={1440}
                disabled={!sidecarConnected || autoLoopBusy}
                value={autoLoopIntervalMinutes}
                onChange={(e) => setAutoLoopIntervalMinutes(Number(e.target.value))}
                onBlur={() => setAutoLoopIntervalMinutes((v) => clampInt(v, 15, 1, 1440))}
              />
            </label>
            <label className="ord-autoloop-interval">
              <span>Song song (1–4 acc)</span>
              <input
                type="number"
                className="input mono"
                min={1}
                max={4}
                disabled={!sidecarConnected || autoLoopBusy || isBusy}
                value={parallelCount}
                onChange={(e) => setParallelCount(Number(e.target.value))}
                onBlur={() => setParallelCount((v) => clampInt(v, 1, 1, 4))}
              />
            </label>
          </div>
        </div>

        <div className="ord-autoloop-profiles">
          <span className="ord-autoloop-label">Tài khoản chạy tự động:</span>
          {autoLoopSelectableProfiles.length === 0 ? (
            <span className="shop-sub">Chưa có tài khoản nào. Hãy bấm nút + Thêm ở cột trái.</span>
          ) : (
            <div className="ord-autoloop-chip-list">
              {autoLoopSelectableProfiles.map((p) => {
                const checked = autoLoopProfileIds.includes(p.id);
                return (
                  <label
                    key={p.id}
                    className={`ord-autoloop-chip ${checked ? 'is-checked' : ''}`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={!sidecarConnected || autoLoopBusy}
                      onChange={() => handleToggleAutoLoopProfile(p.id)}
                    />
                    <span>{p.name}</span>
                  </label>
                );
              })}
            </div>
          )}
        </div>

        <div className="ord-settings-checks">
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={autoPushDirectory}
              disabled={!sidecarConnected || autoLoopBusy}
              onChange={(e) => setAutoPushDirectory(e.target.checked)}
            />
            <span>Tự đẩy gương tài khoản (/orders/accounts)</span>
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={enableHubCommands}
              disabled={!sidecarConnected || autoLoopBusy}
              onChange={(e) => setEnableHubCommands(e.target.checked)}
            />
            <span>Nhận lệnh từ xa qua Heartbeat Hub</span>
          </label>
        </div>

        <div className="ord-gsheet-actions">
          <button
            type="button"
            className="btn btn-xs btn-primary"
            disabled={!sidecarConnected || autoLoopBusy}
            onClick={() => void handleSaveAutoLoop()}
          >
            {savingAutoLoop ? 'Đang lưu…' : 'Lưu lịch tự động'}
          </button>
          <button
            type="button"
            className="btn btn-xs"
            disabled={!sidecarConnected || autoLoopBusy}
            onClick={() => void handleSyncDirectory()}
          >
            {syncingDirectory ? 'Đang đồng bộ…' : 'Đồng bộ danh bạ TK từ Hub'}
          </button>
        </div>

        {autoLoopStatus && (
          <div className="ord-autoloop-status">
            <span>
              Chạy gần nhất: <strong>{formatOrdersDateTime(autoLoopStatus.lastRunAt)}</strong>
            </span>
            <span>
              Kế tiếp: <strong>{formatOrdersDateTime(autoLoopStatus.nextRunAt)}</strong>
            </span>
            {autoLoopStatus.lastCommandText && (
              <span>
                Lệnh: <strong>{autoLoopStatus.lastCommandText}</strong>
              </span>
            )}
            {autoLoopStatus.lastError && (
              <span className="ord-err-text">Lỗi: {autoLoopStatus.lastError}</span>
            )}
          </div>
        )}

        {autoLoopNotice && (
          <div className={`ord-notice ord-notice-${autoLoopNotice.level}`} role="status">
            <span style={{ flex: 1, wordBreak: 'break-word' }}>{autoLoopNotice.text}</span>
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              onClick={() => setAutoLoopNotice(null)}
            >
              ×
            </button>
          </div>
        )}
      </section>

      {/* Block 3: Run Options & Controls */}
      <section className="card">
        <div className="card-title-row">
          <span className="card-title">3. Tuỳ chọn lượt chạy (O1–O4)</span>
          <button
            type="button"
            className="btn btn-xs"
            disabled={!sidecarConnected || pushingHub || isBusy}
            onClick={() => void handlePushPendingHub()}
          >
            {pushingHub ? 'Đang đẩy Hub…' : 'Đẩy Hub thủ công'}
          </button>
        </div>

        <div className="ord-options-grid">
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={onlyNewPrepare}
              disabled={isBusy}
              onChange={(e) => setOnlyNewPrepare(e.target.checked)}
            />
            <span>Chỉ thêm đơn mới trạng thái Chuẩn bị hàng</span>
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={readFinals}
              disabled={isBusy}
              onChange={(e) => setReadFinals(e.target.checked)}
            />
            <span>Đọc Số tiền cuối cùng &amp; SP chi tiết (tab nền)</span>
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={checkReturns}
              disabled={isBusy}
              onChange={(e) => setCheckReturns(e.target.checked)}
            />
            <span>Check Đơn Trả hàng Hoàn tiền</span>
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={reportVisit}
              disabled={isBusy}
              onChange={(e) => setReportVisit(e.target.checked)}
            />
            <span>Báo lượt thăm shop lên Hub</span>
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={prepareOrders}
              disabled={isBusy}
              onChange={(e) => setPrepareOrders(e.target.checked)}
            />
            <span>Đặt địa chỉ &amp; Chuẩn bị hàng (Prepare)</span>
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={redownloadMissingSlips}
              disabled={isBusy}
              onChange={(e) => setRedownloadMissingSlips(e.target.checked)}
            />
            <span>Tự tải lại phiếu thiếu cuối lượt</span>
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={pushToGsheet}
              disabled={isBusy}
              onChange={(e) => setPushToGsheet(e.target.checked)}
            />
            <span>Đẩy Google Sheet sau mỗi shop</span>
          </label>
        </div>

        {!loadingGsheet && !loadingNotify && !loadingSettings && missingPreRunItems.length > 0 && (
          <div className="ord-inline-warn" role="status">
            <span className="ord-pill-warn">Thiếu cấu hình</span>
            <span style={{ flex: 1 }}>
              Chưa đủ cấu hình bắt buộc để chạy Check đơn ({missingPreRunItems.join('; ')}). Khi bấm <strong>Chạy</strong>, hệ thống sẽ dừng ngay cho tới khi cấu hình đầy đủ.
            </span>
            {onOpenAccountConfig && (
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => onOpenAccountConfig('orders')}
              >
                Cấu hình ngay →
              </button>
            )}
          </div>
        )}

        <div className="ord-num-row">
          <label className="ord-num-field">
            <span>Tối đa final/shop (1–100)</span>
            <input
              type="number"
              className="input mono"
              min={1}
              max={100}
              disabled={isBusy || !readFinals}
              value={maxFinals}
              onChange={(e) => setMaxFinals(Number(e.target.value))}
              onBlur={() => setMaxFinals((v) => clampInt(v, 30, 1, 100))}
            />
          </label>
          <label className="ord-num-field">
            <span>Tối đa trang đơn/shop (1–50)</span>
            <input
              type="number"
              className="input mono"
              min={1}
              max={50}
              disabled={isBusy}
              value={maxPages}
              onChange={(e) => setMaxPages(Number(e.target.value))}
              onBlur={() => setMaxPages((v) => clampInt(v, 10, 1, 50))}
            />
          </label>
        </div>

        {/* Compact multi-profile summary bar (ticked in global left sidebar) */}
        <div className="ord-multi-box">
          <div className="ord-multi-head">
            <strong className="ord-multi-title">
              Đã tick {multiProfileIds.length}/{profiles.length} acc ở cột trái
            </strong>
            <label className="ord-autoloop-interval">
              <span>Song song (1–4 acc)</span>
              <input
                type="number"
                className="input mono"
                min={1}
                max={4}
                disabled={isBusy}
                value={parallelCount}
                onChange={(e) => setParallelCount(Number(e.target.value))}
                onBlur={() => setParallelCount((v) => clampInt(v, 1, 1, 4))}
              />
            </label>
          </div>
        </div>

        <div className="row-wrap" style={{ gap: 8, alignItems: 'center' }}>
          <button
            type="button"
            className="btn btn-primary"
            disabled={startDisabled}
            onClick={() => void handleStartCheck()}
          >
            {isBusy
              ? 'Đang chạy Check đơn…'
              : `Chạy 1 acc đang xem (${selectedRowKeys.size} shop)`}
          </button>
          <button
            type="button"
            className="btn btn-shopee"
            disabled={multiStartDisabled}
            onClick={() => void handleStartMultiCheck()}
          >
            {isBusy
              ? 'Đang chạy…'
              : `Chạy song song ${multiProfileIds.length} acc (tối đa ${parallelCount} luồng)`}
          </button>
          <button
            type="button"
            className="btn btn-stop-now"
            disabled={!isBusy || stopping}
            onClick={() => void handleStopCheck()}
          >
            {stopping ? 'Đang dừng…' : 'Dừng'}
          </button>
        </div>

        {activeProfileBusyElsewhere && !isBusy && (
          <div className="muted">
            Hồ sơ này đang bận ở một luồng khác trên trình duyệt — chờ xong hoặc dừng luồng đó trước khi chạy Check đơn.
          </div>
        )}
      </section>

      {/* Block 4: Live Progress & Per-Shop Results */}
      <section className="card">
        <div className="card-title-row">
          <span className="card-title">4. Tiến độ &amp; Kết quả theo shop</span>
          {(status.running || ordersSlotActive) && (
            <span className="ord-badge ord-badge-info">Đang chạy</span>
          )}
        </div>

        <div className={`progress-banner ${status.error ? 'human' : ''}`}>
          <div>
            <strong>{status.phaseText || 'Sẵn sàng'}</strong>
            {status.message ? ` — ${status.message}` : ''}
          </div>
          {status.error && (
            <div style={{ marginTop: 3, fontSize: 11 }}>Lỗi: {status.error}</div>
          )}
        </div>

        <div className="ord-progress-meta">
          <span>
            Shop: <strong>{status.currentShopIndex}/{status.totalShops}</strong>
            {status.currentShopName ? ` · ${status.currentShopName}` : ''}
          </span>
          <span className="shop-sub">
            {status.startedAt ? `Bắt đầu: ${formatOrdersDateTime(status.startedAt)}` : ''}
            {status.finishedAt ? ` · Xong: ${formatOrdersDateTime(status.finishedAt)}` : ''}
          </span>
        </div>

        <div className="pm-progress-track" aria-label="Tiến độ Check đơn">
          <div className="pm-progress-fill" style={{ width: `${progressPercent}%` }} />
        </div>

        {status.profileProgress && status.profileProgress.length > 1 && (
          <div className="ord-profile-progress-grid">
            {status.profileProgress.map((pp) => {
              const badgeMeta: Record<
                OrdersProfileRunState,
                { label: string; className: string }
              > = {
                pending: { label: 'Chờ', className: 'ord-badge ord-badge-muted' },
                running: {
                  label:
                    pp.totalShops > 0
                      ? `Đang chạy ${pp.currentShopIndex}/${pp.totalShops}`
                      : 'Đang chạy',
                  className: 'ord-badge ord-badge-info'
                },
                done: { label: 'Hoàn tất', className: 'ord-badge ord-badge-ok' },
                needs_human: { label: '⚠ Cần xử lý', className: 'ord-badge ord-badge-warn' },
                failed: { label: 'Lỗi', className: 'ord-badge ord-badge-danger' },
                stopped: { label: 'Đã dừng', className: 'ord-badge ord-badge-muted' }
              };
              const meta = badgeMeta[pp.status] ?? badgeMeta.pending;
              return (
                <div
                  key={pp.profileId}
                  className={`ord-profile-progress-card is-${pp.status}`}
                >
                  <div className="ord-profile-progress-head">
                    <span className="ord-profile-progress-name" title={pp.profileName}>
                      {pp.profileName}
                    </span>
                    <span className={meta.className}>{meta.label}</span>
                  </div>
                  <div className="ord-profile-progress-phase">
                    {pp.error || pp.phaseText || '—'}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {status.results.length > 0 && (
          <div className="ord-summary-chips">
            <span className="ord-badge ord-badge-ok">OK: {resultTotals.ok}</span>
            {resultTotals.err > 0 && (
              <span className="ord-badge ord-badge-danger">Lỗi: {resultTotals.err}</span>
            )}
            <span className="ord-badge ord-badge-muted">Quét: {resultTotals.scanned}</span>
            <span className="ord-badge ord-badge-info">Mới: {resultTotals.inserted}</span>
            <span className="ord-badge ord-badge-muted">Cập nhật: {resultTotals.updated}</span>
            <span className="ord-badge ord-badge-muted">
              Final: {resultTotals.finalsRead}/{resultTotals.finalsTarget}
            </span>
            <span className="ord-badge ord-badge-warn">TH mới: {resultTotals.returnInserted}</span>
            {(resultTotals.preparedCount > 0 || resultTotals.slipsSavedCount > 0) && (
              <span className="ord-badge ord-badge-ok">
                CB/Phiếu: {resultTotals.preparedCount}/{resultTotals.slipsSavedCount}
              </span>
            )}
            {resultTotals.redownloaded > 0 && (
              <span className="ord-badge ord-badge-info">
                Bù phiếu: {resultTotals.redownloaded}
              </span>
            )}
            {(resultTotals.gsheetSent > 0 ||
              resultTotals.gsheetAdded > 0 ||
              resultTotals.gsheetErrors > 0) && (
              <span
                className={`ord-badge ${
                  resultTotals.gsheetErrors > 0 ? 'ord-badge-danger' : 'ord-badge-ok'
                }`}
              >
                GSheet: {resultTotals.gsheetSent}
                {resultTotals.gsheetAdded > 0 ? ` (+${resultTotals.gsheetAdded})` : ''}
                {resultTotals.gsheetErrors > 0 ? ` · ${resultTotals.gsheetErrors} lỗi` : ''}
              </span>
            )}
          </div>
        )}

        <div className="ord-table-wrap" style={{ maxHeight: 280 }}>
          <table className="ord-table ord-table-wide">
            <thead>
              <tr>
                <th>Shop</th>
                <th>KQ</th>
                <th className="ord-num-col">Quét</th>
                <th className="ord-num-col">Mới</th>
                <th className="ord-num-col">CN</th>
                <th className="ord-num-col">Final</th>
                <th>Địa chỉ</th>
                <th className="ord-num-col">CB / Phiếu</th>
                <th>Bù phiếu</th>
                <th>GSheet</th>
                <th>Trả hàng</th>
                <th>Cảnh báo / Lỗi</th>
              </tr>
            </thead>
            <tbody>
              {status.results.length === 0 ? (
                <tr>
                  <td colSpan={12} className="ord-empty-cell">
                    Chưa có kết quả lượt chạy Check đơn nào.
                  </td>
                </tr>
              ) : (
                status.results.map((r) => {
                  const addrMeta = r.pickupAddressStatus
                    ? pickupAddressStatusMeta(r.pickupAddressStatus)
                    : null;
                  const preparedCount = r.preparedCount ?? 0;
                  const slipsSavedCount = r.slipsSavedCount ?? 0;
                  const redownloaded = r.missingSlipsRedownloaded ?? 0;
                  const remaining = r.missingSlipsRemaining ?? 0;
                  const gsheetSent = r.gsheetSent ?? 0;
                  const gsheetAdded = r.gsheetAdded ?? 0;
                  const gsheetErrors = r.gsheetErrors ?? 0;
                  return (
                    <tr
                      key={`${r.profileId ?? 'single'}:${r.rowKey}`}
                      className={`ord-result-row ${r.ok ? 'is-ok' : 'is-err'}`}
                    >
                      <td>
                        <div className="shop-name" title={r.shopName ?? r.rowKey}>
                          {isMultiRunView && r.profileName && (
                            <span className="ord-profile-tag" title={`Hồ sơ: ${r.profileName}`}>
                              {r.profileName}
                            </span>
                          )}
                          {r.shopName || r.shopLogin || r.rowKey}
                        </div>
                        <div className="shop-sub">
                          {r.shopLogin || r.rowKey}
                          {r.shopId !== null ? ` · #${r.shopId}` : ''}
                        </div>
                      </td>
                      <td>
                        <span className={`ord-badge ${r.ok ? 'ord-badge-ok' : 'ord-badge-danger'}`}>
                          {r.ok ? 'OK' : 'Lỗi'}
                        </span>
                      </td>
                      <td className="ord-num-col">{r.scannedCount}</td>
                      <td className="ord-num-col">{r.insertedCount}</td>
                      <td className="ord-num-col">{r.updatedCount}</td>
                      <td className="ord-num-col">
                        {r.finalsRead}/{r.finalsTarget}
                      </td>
                      <td>
                        {addrMeta ? (
                          <span className={addrMeta.className}>{addrMeta.label}</span>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td className="ord-num-col">
                        <div className="ord-status-stack" style={{ alignItems: 'flex-end' }}>
                          <span>
                            {preparedCount} / {slipsSavedCount}
                          </span>
                          {r.prepareBlocked && (
                            <span
                              className="ord-pill-warn"
                              title="Bước Chuẩn bị hàng bị chặn do thiếu cấu hình hoặc lỗi địa chỉ"
                            >
                              Chặn CB
                            </span>
                          )}
                        </div>
                      </td>
                      <td>
                        <div className="ord-status-stack">
                          <span>{redownloaded}</span>
                          {remaining > 0 && (
                            <span className="ord-pill-warn">còn lại {remaining}</span>
                          )}
                        </div>
                      </td>
                      <td>
                        {gsheetSent > 0 || gsheetAdded > 0 || gsheetErrors > 0 ? (
                          <div className="ord-gsheet-cell">
                            <span className="ord-gsheet-count">
                              {gsheetSent}
                              {gsheetAdded > 0 && (
                                <span className="ord-gsheet-added">+{gsheetAdded}</span>
                              )}
                            </span>
                            {gsheetErrors > 0 && (
                              <span className="ord-badge ord-badge-danger">
                                {gsheetErrors} lỗi
                              </span>
                            )}
                          </div>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td>
                        <div className="ord-return-state">
                          <span>{r.returnStatus || '—'}</span>
                          {typeof r.returnInserted === 'number' && r.returnInserted > 0 && (
                            <span className="ord-badge ord-badge-info">+{r.returnInserted} mã</span>
                          )}
                          {r.returnConSot && (
                            <span className="ord-badge ord-badge-danger">⚠ Còn sót</span>
                          )}
                        </div>
                      </td>
                      <td style={{ maxWidth: 220, wordBreak: 'break-word' }}>
                        {r.error && <div className="ord-err-text">{r.error}</div>}
                        {r.warnings.length > 0 && (
                          <ul className="ord-warning-list">
                            {r.warnings.map((w, idx) => (
                              <li key={idx}>{w}</li>
                            ))}
                          </ul>
                        )}
                        {!r.error && r.warnings.length === 0 && <span className="muted">—</span>}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
