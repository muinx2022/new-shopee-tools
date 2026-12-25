import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BrowserProfileDto,
  DiscoveredShopDto,
  OrdersAutoLoopStatusDto,
  OrdersCheckRunStatusDto,
  OrdersPickupAlertDto,
  OrdersShopStateDto
} from '@new-shopee-tools/shared-contracts';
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
  flowRunning?: boolean;
  busyProfileIds?: number[];
  sidecarConnected: boolean;
  onDataUpdated: () => void;
  onError: (msg: string | null) => void;
}

interface MergedOrderShopRow {
  shop: DiscoveredShopDto;
  state: OrdersShopStateDto | null;
  displayName: string;
}

function getPreferredProfileId(
  profiles: BrowserProfileDto[],
  activeProfile: BrowserProfileDto | null
): number | null {
  if (activeProfile && profiles.some((p) => p.id === activeProfile.id)) {
    return activeProfile.id;
  }
  const ordersLane = profiles.find((p) => p.lane === 'orders');
  if (ordersLane) return ordersLane.id;
  return profiles[0]?.id ?? null;
}

function shopLabel(shop: DiscoveredShopDto): string {
  return shop.shopName?.trim() || shop.shopLogin?.trim() || shop.rowKey;
}

export function OrdersRunSubTab({
  profiles,
  selectedProfile,
  busyProfileIds,
  sidecarConnected,
  onDataUpdated,
  onError
}: OrdersRunSubTabProps): React.ReactElement {
  const api = window.shopeeApp;

  const [profileId, setProfileId] = useState<number | null>(() =>
    getPreferredProfileId(profiles, selectedProfile)
  );
  const manualProfileRef = useRef(false);

  const [shops, setShops] = useState<DiscoveredShopDto[]>([]);
  const [shopStates, setShopStates] = useState<OrdersShopStateDto[]>([]);
  const [loadingShops, setLoadingShops] = useState(false);
  const [shopSearch, setShopSearch] = useState('');
  const [selectedRowKeys, setSelectedRowKeys] = useState<Set<string>>(() => new Set());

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
  const [autoPrepare, setAutoPrepare] = useState(false);
  const [autoRedownloadMissingSlips, setAutoRedownloadMissingSlips] = useState(false);
  const [loadingSettings, setLoadingSettings] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsNotice, setSettingsNotice] = useState<{
    level: 'ok' | 'warn';
    text: string;
  } | null>(null);

  // O2 + O3 per-run toggles (synced from profile settings on profile change)
  const [prepareOrders, setPrepareOrders] = useState(false);
  const [redownloadMissingSlips, setRedownloadMissingSlips] = useState(false);

  // O4 Google Sheet config & sync state
  const [gsheetWebAppUrl, setGsheetWebAppUrl] = useState('');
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

  // O4 per-run toggles
  const [pushToGsheet, setPushToGsheet] = useState(true);
  const [useHubLease, setUseHubLease] = useState(true);

  // Auto-loop & Hub directory sync state
  const [autoLoopEnabled, setAutoLoopEnabled] = useState(false);
  const [autoLoopIntervalMinutes, setAutoLoopIntervalMinutes] = useState(15);
  const [autoLoopProfileIds, setAutoLoopProfileIds] = useState<number[]>([]);
  const [autoPushDirectory, setAutoPushDirectory] = useState(true);
  const [enableHubCommands, setEnableHubCommands] = useState(false);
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
  const autoSelectedProfileRef = useRef<number | null>(null);

  useEffect(() => {
    profileIdRef.current = profileId;
  }, [profileId]);

  // Keep profileId valid & default to active profile / orders lane first
  useEffect(() => {
    setProfileId((prev) => {
      if (prev !== null && profiles.some((p) => p.id === prev)) {
        if (!manualProfileRef.current && selectedProfile && selectedProfile.id !== prev) {
          return selectedProfile.id;
        }
        return prev;
      }
      manualProfileRef.current = false;
      return getPreferredProfileId(profiles, selectedProfile);
    });
  }, [profiles, selectedProfile]);

  const sortedProfiles = useMemo(() => {
    return [...profiles].sort((a, b) => {
      const aOrd = a.lane === 'orders' ? 0 : 1;
      const bOrd = b.lane === 'orders' ? 0 : 1;
      if (aOrd !== bOrd) return aOrd - bOrd;
      return a.name.localeCompare(b.name, 'vi');
    });
  }, [profiles]);

  const activeProfile = useMemo(
    () => (profileId === null ? null : profiles.find((p) => p.id === profileId) ?? null),
    [profileId, profiles]
  );

  const loadShopsAndStates = useCallback(
    async (pid: number, opts?: { silent?: boolean; autoSelectIfEmpty?: boolean }) => {
      const reqId = ++loadReqRef.current;
      if (!opts?.silent) setLoadingShops(true);
      try {
        const [shopList, stateRes] = await Promise.all([
          api.shops.list(pid),
          api.orders.listShopStates(pid)
        ]);
        if (loadReqRef.current !== reqId) return;
        setShops(shopList);
        setShopStates(stateRes.states ?? []);

        const validKeys = new Set(shopList.map((s) => s.rowKey));
        if (opts?.autoSelectIfEmpty && autoSelectedProfileRef.current !== pid) {
          autoSelectedProfileRef.current = pid;
          setSelectedRowKeys(new Set(shopList.map((s) => s.rowKey)));
        } else {
          setSelectedRowKeys((prev) => {
            let changed = false;
            const next = new Set<string>();
            for (const k of prev) {
              if (validKeys.has(k)) next.add(k);
              else changed = true;
            }
            return changed ? next : prev;
          });
        }
      } catch (err) {
        if (loadReqRef.current !== reqId) return;
        onError(`Không tải được danh sách shop Check đơn: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        if (loadReqRef.current === reqId && !opts?.silent) {
          setLoadingShops(false);
        }
      }
    },
    [api, onError]
  );

  const loadPickupAlerts = useCallback(
    async (pid: number) => {
      const reqId = ++alertsReqRef.current;
      try {
        const res = await api.orders.listPickupAlerts({ profileId: pid, activeOnly: true });
        if (alertsReqRef.current !== reqId) return;
        setPickupAlerts(res.alerts ?? []);
      } catch {
        if (alertsReqRef.current !== reqId) return;
        setPickupAlerts([]);
      }
    },
    [api]
  );

  const loadProfileSettings = useCallback(
    async (pid: number) => {
      const reqId = ++settingsReqRef.current;
      setLoadingSettings(true);
      setSettingsNotice(null);
      try {
        const s = await api.orders.getProfileSettings(pid);
        if (settingsReqRef.current !== reqId) return;
        setPickupProvince(s.pickupProvince ?? '');
        setInvoiceDir(s.invoiceDir ?? '');
        setAutoPrepare(Boolean(s.autoPrepare));
        setAutoRedownloadMissingSlips(Boolean(s.autoRedownloadMissingSlips));
        setPrepareOrders(Boolean(s.autoPrepare));
        setRedownloadMissingSlips(Boolean(s.autoRedownloadMissingSlips));
      } catch (err) {
        if (settingsReqRef.current !== reqId) return;
        setSettingsNotice({
          level: 'warn',
          text: `Không tải được cấu hình profile: ${err instanceof Error ? err.message : String(err)}`
        });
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
    void loadAutoLoopState();
  }, [api, loadAutoLoopState, loadGsheetConfig, sidecarConnected]);

  // Subscribe to live auto-loop status broadcasts
  useEffect(() => {
    const off = api.events.onOrdersAutoLoopStatus((st) => {
      setAutoLoopStatus(st);
    });
    return () => {
      off();
    };
  }, [api]);

  // Reload shops, order states, pickup alerts & profile settings when active profile changes
  useEffect(() => {
    if (!sidecarConnected || profileId === null) {
      loadReqRef.current += 1;
      alertsReqRef.current += 1;
      settingsReqRef.current += 1;
      setShops([]);
      setShopStates([]);
      setSelectedRowKeys(new Set());
      setPickupAlerts([]);
      setPickupProvince('');
      setInvoiceDir('');
      setAutoPrepare(false);
      setAutoRedownloadMissingSlips(false);
      setPrepareOrders(false);
      setRedownloadMissingSlips(false);
      setSettingsNotice(null);
      return;
    }
    void loadShopsAndStates(profileId, { autoSelectIfEmpty: true });
    void loadPickupAlerts(profileId);
    void loadProfileSettings(profileId);
  }, [loadPickupAlerts, loadProfileSettings, loadShopsAndStates, profileId, sidecarConnected]);

  // Clear stopping flag once run stops
  useEffect(() => {
    if (!starting && !status.running) {
      setStopping(false);
    }
  }, [starting, status.running]);

  // Poll getCheckStatus every 1s while running or starting
  useEffect(() => {
    if (!starting && !status.running) return;
    let active = true;
    const timer = window.setInterval(() => {
      void refreshStatus().then((next) => {
        if (!active || !next) return;
        if (prevRunningRef.current && !next.running) {
          prevRunningRef.current = false;
          const pid = next.profileId ?? profileIdRef.current;
          if (pid !== null) {
            void loadShopsAndStates(pid, { silent: true });
            void loadPickupAlerts(pid);
          }
          onDataUpdated();
        } else {
          prevRunningRef.current = next.running;
        }
      });
    }, 1000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [loadPickupAlerts, loadShopsAndStates, onDataUpdated, refreshStatus, starting, status.running]);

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

  const prepareMissingConfig =
    prepareOrders && (!pickupProvince.trim() || !invoiceDir.trim());

  const isBusy = starting || status.running;
  const activeProfileBusyElsewhere = Boolean(
    activeProfile && !status.running && (busyProfileIds?.includes(activeProfile.id) ?? false)
  );
  const startDisabled =
    !sidecarConnected ||
    isBusy ||
    activeProfileBusyElsewhere ||
    !activeProfile ||
    selectedRowKeys.size === 0;

  const progressPercent =
    status.totalShops > 0
      ? Math.max(0, Math.min(100, Math.round((status.currentShopIndex / status.totalShops) * 100)))
      : 0;

  const handleToggleShop = (rowKey: string) => {
    setSelectedRowKeys((prev) => {
      const next = new Set(prev);
      if (next.has(rowKey)) next.delete(rowKey);
      else next.add(rowKey);
      return next;
    });
  };

  const handleSelectAllVisible = () => {
    setSelectedRowKeys((prev) => {
      const next = new Set(prev);
      for (const r of filteredRows) next.add(r.shop.rowKey);
      return next;
    });
  };

  const handleClearSelection = () => {
    setSelectedRowKeys(new Set());
  };

  const handleSelectNeedAttention = () => {
    setSelectedRowKeys(
      new Set(
        mergedRows
          .filter(
            ({ state }) => (state?.missingFinalCount ?? 0) > 0 || Boolean(state?.conSot)
          )
          .map(({ shop }) => shop.rowKey)
      )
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
        pushToGsheet,
        useHubLease
      });
      setNotice({
        level: res.ok ? 'ok' : 'warn',
        text: res.message || (res.ok ? 'Đã hoàn tất Check đơn.' : 'Check đơn kết thúc với cảnh báo.')
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onError(`Chạy Check đơn thất bại: ${msg}`);
      setNotice({ level: 'warn', text: `Lỗi Check đơn: ${msg}` });
    } finally {
      startingRef.current = false;
      prevRunningRef.current = false;
      setStarting(false);
      try {
        const finalStatus = await api.orders.getCheckStatus();
        setStatus(finalStatus);
      } catch {
        setStatus((prev) => ({ ...prev, running: false }));
      }
      await loadShopsAndStates(activeProfile.id, { silent: true });
      await loadPickupAlerts(activeProfile.id);
      onDataUpdated();
    }
  };

  const handleStopCheck = async () => {
    setStopping(true);
    try {
      const res = await api.orders.stopCheck();
      setNotice({
        level: res.ok ? 'info' : 'warn',
        text: res.message || 'Đã gửi yêu cầu dừng Check đơn.'
      });
    } catch (err) {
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

  const handlePickInvoiceDir = async () => {
    try {
      const res = await api.orders.pickInvoiceDir(invoiceDir.trim() || null);
      if (!res.canceled && res.dirPath) {
        setInvoiceDir(res.dirPath);
        setSettingsNotice(null);
      }
    } catch (err) {
      setSettingsNotice({
        level: 'warn',
        text: `Không chọn được thư mục: ${err instanceof Error ? err.message : String(err)}`
      });
    }
  };

  const handleOpenInvoiceDir = async () => {
    const trimmed = invoiceDir.trim();
    if (!trimmed) return;
    try {
      const res = await api.orders.openInvoiceDir(trimmed);
      if (!res.ok) {
        setSettingsNotice({
          level: 'warn',
          text: `Không mở được thư mục phiếu: ${res.error || 'Lỗi không xác định'}`
        });
      }
    } catch (err) {
      setSettingsNotice({
        level: 'warn',
        text: `Không mở được thư mục phiếu: ${err instanceof Error ? err.message : String(err)}`
      });
    }
  };

  const handleSaveSettings = async () => {
    if (!activeProfile) return;
    setSavingSettings(true);
    setSettingsNotice(null);
    try {
      const res = await api.orders.saveProfileSettings({
        profileId: activeProfile.id,
        pickupProvince: pickupProvince.trim() || null,
        invoiceDir: invoiceDir.trim() || null,
        autoPrepare,
        autoRedownloadMissingSlips
      });
      if (res.saved) {
        setPickupProvince(res.settings.pickupProvince ?? '');
        setInvoiceDir(res.settings.invoiceDir ?? '');
        setAutoPrepare(Boolean(res.settings.autoPrepare));
        setAutoRedownloadMissingSlips(Boolean(res.settings.autoRedownloadMissingSlips));
        setSettingsNotice({
          level: 'ok',
          text: 'Đã lưu cấu hình Chuẩn bị hàng & Phiếu giao cho hồ sơ này.'
        });
      } else {
        setSettingsNotice({
          level: 'warn',
          text: 'Không lưu được cấu hình profile.'
        });
      }
    } catch (err) {
      setSettingsNotice({
        level: 'warn',
        text: `Lưu cấu hình thất bại: ${err instanceof Error ? err.message : String(err)}`
      });
    } finally {
      setSavingSettings(false);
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
    setGsheetTabName(cfg.tabName ?? '');
    setGsheetSheet2(cfg.sheet2 ?? '');
    setGsheetAutoTab(cfg.effectiveAutoTab ?? '');
    setGsheetUpdatedAt(cfg.updatedAt ?? null);
  };

  const handleSaveGsheetConfig = async () => {
    setSavingGsheet(true);
    setGsheetNotice(null);
    try {
      const res = await api.orders.saveGsheetConfig({
        webAppUrl: gsheetWebAppUrl.trim(),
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

  const autoLoopBusy = loadingAutoLoop || savingAutoLoop || syncingDirectory;

  const autoLoopSelectableProfiles = useMemo(() => {
    const ordersLane = profiles.filter((p) => p.lane === 'orders');
    const selectedSet = new Set(autoLoopProfileIds);
    const extras = profiles.filter((p) => p.lane !== 'orders' && selectedSet.has(p.id));
    return [...ordersLane, ...extras];
  }, [autoLoopProfileIds, profiles]);

  const handleToggleAutoLoopEnabled = (checked: boolean) => {
    setAutoLoopEnabled(checked);
    if (checked && autoLoopProfileIds.length === 0) {
      if (profileId !== null) {
        setAutoLoopProfileIds([profileId]);
      } else {
        const firstOrders = profiles.find((p) => p.lane === 'orders');
        if (firstOrders) setAutoLoopProfileIds([firstOrders.id]);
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
    setAutoLoopIntervalMinutes(clampedInterval);
    setSavingAutoLoop(true);
    setAutoLoopNotice(null);
    try {
      const saved = await api.orders.saveAutoLoopSettings({
        enabled: autoLoopEnabled,
        intervalMinutes: clampedInterval,
        profileIds: autoLoopProfileIds,
        autoPushDirectory,
        enableHubCommands
      });
      setAutoLoopEnabled(Boolean(saved.enabled));
      setAutoLoopIntervalMinutes(clampInt(saved.intervalMinutes, 15, 1, 1440));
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
            1. Hồ sơ &amp; Chọn shop ({selectedRowKeys.size}/{shops.length})
          </span>
          <select
            className="select pm-profile-select"
            aria-label="Chọn hồ sơ Check đơn"
            value={profileId !== null ? String(profileId) : ''}
            disabled={isBusy}
            onChange={(e) => {
              manualProfileRef.current = true;
              const nextId = e.target.value ? Number(e.target.value) : null;
              autoSelectedProfileRef.current = null;
              setProfileId(nextId);
            }}
          >
            <option value="">
              {sortedProfiles.length === 0 ? '(Chưa có hồ sơ)' : '-- Chọn hồ sơ --'}
            </option>
            {sortedProfiles.map((p) => (
              <option key={p.id} value={String(p.id)}>
                {p.name} [{p.lane}] ({p.shopCount} shop)
              </option>
            ))}
          </select>
        </div>

        {!activeProfile ? (
          <div className="empty-profile-notice">
            Chưa chọn hồ sơ. Tạo hoặc chọn hồ sơ (khuyến nghị lane <code>orders</code>) ở tab Hồ sơ &amp; Shop.
          </div>
        ) : (
          <>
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
                          ? 'Hồ sơ này chưa có shop nào — hãy mở Subaccount / đọc DS shop trước.'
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

      {/* Block 2: O2 + O3 Profile Settings */}
      <section className="card ord-settings-box">
        <div className="card-title-row">
          <span className="card-title">
            2. Cấu hình Chuẩn bị hàng &amp; Phiếu giao (theo Profile)
          </span>
          {loadingSettings && <span className="shop-sub">Đang tải…</span>}
        </div>

        {!activeProfile ? (
          <div className="muted">Chọn một hồ sơ để cấu hình tỉnh lấy hàng và thư mục lưu phiếu PDF.</div>
        ) : (
          <>
            <div className="ord-settings-grid">
              <label className="field">
                <span>Tỉnh lấy hàng</span>
                <input
                  className="input"
                  disabled={savingSettings || loadingSettings}
                  value={pickupProvince}
                  onChange={(e) => setPickupProvince(e.target.value)}
                  placeholder="VD: Hà Nội, TP Hồ Chí Minh, Thanh Hóa"
                />
              </label>

              <div className="field ord-settings-full">
                <label>Thư mục lưu phiếu PDF</label>
                <div className="ord-settings-dir-row">
                  <input
                    className="input mono"
                    disabled={savingSettings || loadingSettings}
                    value={invoiceDir}
                    onChange={(e) => setInvoiceDir(e.target.value)}
                    placeholder="Chọn thư mục lưu file phiếu giao PDF…"
                  />
                  <button
                    type="button"
                    className="btn btn-xs"
                    disabled={savingSettings || loadingSettings}
                    onClick={() => void handlePickInvoiceDir()}
                  >
                    Chọn thư mục
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs"
                    disabled={!invoiceDir.trim()}
                    onClick={() => void handleOpenInvoiceDir()}
                  >
                    Mở
                  </button>
                </div>
              </div>
            </div>

            <div className="ord-settings-checks">
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={autoPrepare}
                  disabled={savingSettings || loadingSettings}
                  onChange={(e) => setAutoPrepare(e.target.checked)}
                />
                <span>Mặc định bật Chuẩn bị hàng</span>
              </label>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={autoRedownloadMissingSlips}
                  disabled={savingSettings || loadingSettings}
                  onChange={(e) => setAutoRedownloadMissingSlips(e.target.checked)}
                />
                <span>Mặc định bật Tự tải lại phiếu thiếu</span>
              </label>
            </div>

            <div className="ord-settings-actions">
              <button
                type="button"
                className="btn btn-xs btn-primary"
                disabled={!sidecarConnected || savingSettings || loadingSettings}
                onClick={() => void handleSaveSettings()}
              >
                {savingSettings ? 'Đang lưu…' : 'Lưu cấu hình'}
              </button>
              {settingsNotice && (
                <span
                  className={
                    settingsNotice.level === 'ok' ? 'ord-pill-ok' : 'ord-pill-warn'
                  }
                >
                  {settingsNotice.text}
                </span>
              )}
            </div>
          </>
        )}
      </section>

      {/* Block 3: O4 Google Sheet Shared Config */}
      <section className="card ord-gsheet-card">
        <div className="card-title-row" style={{ flexWrap: 'wrap' }}>
          <span className="card-title">
            3. Cấu hình Google Sheet dùng chung (Web App)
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
            <span>URL Web App Apps Script</span>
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
        </div>

        <div className="ord-autoloop-profiles">
          <span className="ord-autoloop-label">Hồ sơ chạy tự động (lane orders):</span>
          {autoLoopSelectableProfiles.length === 0 ? (
            <span className="shop-sub">Chưa có hồ sơ lane orders.</span>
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
                    <span>
                      {p.name}
                      {p.lane !== 'orders' ? ` [${p.lane}]` : ''}
                    </span>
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

      {/* Block 4: Run Options & Controls */}
      <section className="card">
        <div className="card-title-row">
          <span className="card-title">4. Tuỳ chọn lượt chạy (O1–O4)</span>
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
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={useHubLease}
              disabled={isBusy}
              onChange={(e) => setUseHubLease(e.target.checked)}
            />
            <span>Khóa tài khoản đa máy (Hub Lease)</span>
          </label>
        </div>

        {prepareMissingConfig && (
          <div className="ord-inline-warn" role="status">
            <span className="ord-pill-warn">Thiếu cấu hình</span>
            <span>
              Chuẩn bị hàng cần cả <strong>Tỉnh lấy hàng</strong> và{' '}
              <strong>Thư mục lưu phiếu PDF</strong>. Nếu chưa điền đủ, lượt chạy vẫn kiểm tra/gỡ cảnh báo địa chỉ cũ nhưng sẽ chặn bước Prepare.
            </span>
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

        <div className="row" style={{ gap: 8 }}>
          <button
            type="button"
            className="btn btn-shopee"
            style={{ flex: 1 }}
            disabled={startDisabled}
            onClick={() => void handleStartCheck()}
          >
            {isBusy
              ? 'Đang chạy Check đơn…'
              : `Chạy Check đơn (${selectedRowKeys.size} shop)`}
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

      {/* Block 5: Live Progress & Per-Shop Results */}
      <section className="card">
        <div className="card-title-row">
          <span className="card-title">5. Tiến độ &amp; Kết quả theo shop</span>
          {status.running && <span className="ord-badge ord-badge-info">Đang chạy</span>}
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
                    <tr key={r.rowKey} className={`ord-result-row ${r.ok ? 'is-ok' : 'is-err'}`}>
                      <td>
                        <div className="shop-name" title={r.shopName ?? r.rowKey}>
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
