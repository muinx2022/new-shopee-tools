import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BrowserProfileDto,
  DiscoveredShopDto,
  FlowLogEntry,
  LogLevel,
  LoginType,
  MktConfigDto,
  MktProgramKind,
  MktShopDayRowDto,
  MktShopProgramCellDto,
  OrdersPreparedByDayResultDto,
  OrdersPickupAlertDto,
  ProfileLane,
  ProfileSessionInfoDto,
  TabStateDto
} from '@new-shopee-tools/shared-contracts';
import { AccountConfigView } from '../components/AccountConfigView';
import {
  computeLocalDayKey,
  decideDayRollover,
  DEFAULT_PICKUP_PROVINCE,
  filterLogsForAccount,
  formatAccountTimestamp,
  formatPinnedShopsText,
  isAllowedPickupProvince,
  PICKUP_PROVINCE_PRESETS,
  previewProxyInput
} from './account-info-utils';

type AccountSubTab = 'info' | 'shops' | 'marketing' | 'logs';

interface AccountInfoPanelProps {
  profiles: BrowserProfileDto[];
  selectedProfile: BrowserProfileDto | null;
  isCreating: boolean;
  focusNonce: number;
  sessionRefreshNonce: number;
  ordersConfigVersion?: number;
  sidecarConnected: boolean;
  isProfileBusy: boolean;
  isLaneBusy: boolean;
  laneBusyMap?: Record<ProfileLane, boolean>;
  isMarketingRunBlocked: boolean;
  tabs: TabStateDto[];
  logs: FlowLogEntry[];
  attentionByProfile: ReadonlyMap<number, 'verify' | 'login'>;
  onClearLogs: () => void;
  onRequestCreate: () => void;
  onCancelCreate: () => void;
  onProfileSaved: (saved: BrowserProfileDto, wasCreate: boolean) => Promise<void> | void;
  onProfileDeleted: (deletedId: number) => Promise<void> | void;
  onProfilesMutated: () => Promise<void> | void;
  onAccountSettingsChanged: (scope?: 'orders' | 'marketing' | 'all') => void;
  onRefreshGlobalShops: (profileId: number) => Promise<void> | void;
  onStartMarketingSingleRun?: (
    profileId: number,
    program: MktProgramKind,
    opts?: {
      diagnosticMode?: MktProgramKind | null;
      customTenKm?: string | null;
      customTenCombo?: string | null;
      customNgayBatDau?: string | null;
    }
  ) => Promise<void>;
  onError: (msg: string | null) => void;
}

const LANE_LABEL: Record<ProfileLane, string> = {
  xem: 'Product Man',
  orders: 'Check đơn',
  marketing: 'Marketing',
  harvest: 'Scrape Data'
};

const LANE_SHORT: Record<ProfileLane, string> = {
  xem: 'SP',
  orders: 'Đơn',
  marketing: 'MKT',
  harvest: 'Scrape'
};

const SUBACCOUNT_NAME_RE = /^[^\s:]+:[^\s:]+$/;

function formatLogTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString('vi-VN', { hour12: false });
  } catch {
    return iso;
  }
}

function summarizeMktCell(label: string, cell: MktShopProgramCellDto | null): {
  text: string;
  tone: 'ok' | 'skip' | 'err' | 'muted';
  title: string;
} | null {
  if (!cell) return null;
  if (cell.loi) {
    return {
      text: `${label}: Lỗi`,
      tone: 'err',
      title: cell.loi
    };
  }
  if (cell.daTao || cell.soKhungDaTao > 0) {
    const suffix = cell.soKhungDaTao > 0 ? ` (${cell.soKhungDaTao})` : '';
    return {
      text: `${label}: Đã tạo${suffix}`,
      tone: 'ok',
      title: `${label} — SP: ${cell.soSanPham}, khung: ${cell.soKhungDaTao}, tái chế: ${cell.soTaiChe}`
    };
  }
  if (cell.boQua) {
    return {
      text: `${label}: Bỏ qua`,
      tone: 'skip',
      title: cell.boQua
    };
  }
  if (cell.status) {
    return {
      text: `${label}: ${cell.status}`,
      tone: 'muted',
      title: cell.status
    };
  }
  return null;
}

export function AccountInfoPanel({
  profiles,
  selectedProfile,
  isCreating,
  focusNonce,
  sessionRefreshNonce,
  ordersConfigVersion,
  sidecarConnected,
  isProfileBusy,
  isLaneBusy,
  laneBusyMap,
  isMarketingRunBlocked,
  tabs,
  logs,
  attentionByProfile,
  onClearLogs,
  onRequestCreate,
  onCancelCreate,
  onProfileSaved,
  onProfileDeleted,
  onProfilesMutated,
  onAccountSettingsChanged,
  onRefreshGlobalShops,
  onStartMarketingSingleRun,
  onError
}: AccountInfoPanelProps): React.ReactElement {
  const api = window.shopeeApp;

  const latestProfileIdRef = useRef<number | null>(selectedProfile?.id ?? null);
  latestProfileIdRef.current = selectedProfile?.id ?? null;
  const viewEpochRef = useRef(0);
  const sessionReqRef = useRef(0);
  const ordersSettingsReqRef = useRef(0);
  const shopsReqRef = useRef(0);
  const preparedReqRef = useRef(0);
  const mktDayReqRef = useRef(0);
  const mktCfgReqRef = useRef(0);
  const alertsReqRef = useRef(0);
  const selfOrdersBumpRef = useRef(false);
  const prevOrdersConfigVersionRef = useRef(ordersConfigVersion ?? 0);

  const [subTab, setSubTab] = useState<AccountSubTab>('info');
  const [notice, setNotice] = useState<{ level: 'ok' | 'warn'; text: string } | null>(null);
  const [hubSyncBusy, setHubSyncBusy] = useState<'pull' | 'push' | null>(null);
  const [deletingProfile, setDeletingProfile] = useState(false);

  // --- Profile edit draft ---
  const [editName, setEditName] = useState('');
  const [editLoginType, setEditLoginType] = useState<LoginType>('subaccount');
  const [editSubaccountUser, setEditSubaccountUser] = useState('');
  const [editPassword, setEditPassword] = useState('');
  const [showEditPassword, setShowEditPassword] = useState(false);
  const [editPhone, setEditPhone] = useState('');
  const [editVerifyEmail, setEditVerifyEmail] = useState('');
  const [editVerifyEmailPassword, setEditVerifyEmailPassword] = useState('');
  const [showEditVerifyEmailPassword, setShowEditVerifyEmailPassword] = useState(false);
  const [editProxyUrl, setEditProxyUrl] = useState('');
  const [editNotes, setEditNotes] = useState('');
  const [profileDirty, setProfileDirty] = useState(false);
  const [savingAll, setSavingAll] = useState(false);

  // --- Orders settings edit draft ---
  const [editPickupProvince, setEditPickupProvince] = useState<string>(DEFAULT_PICKUP_PROVINCE);
  const [editProvinceUnconfigured, setEditProvinceUnconfigured] = useState(false);
  const [editInvoiceDir, setEditInvoiceDir] = useState('');
  const [editAutoPrepare, setEditAutoPrepare] = useState(false);
  const [editAutoRedownload, setEditAutoRedownload] = useState(true);
  const [ordersDirty, setOrdersDirty] = useState(false);
  const [loadingOrders, setLoadingOrders] = useState(false);

  // --- Create draft ---
  const [newName, setNewName] = useState('');
  const [newLoginType, setNewLoginType] = useState<LoginType>('subaccount');
  const [newSubaccountUser, setNewSubaccountUser] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [newPhone, setNewPhone] = useState('');
  const [newVerifyEmail, setNewVerifyEmail] = useState('');
  const [newVerifyEmailPassword, setNewVerifyEmailPassword] = useState('');
  const [showNewVerifyEmailPassword, setShowNewVerifyEmailPassword] = useState(false);
  const [newProxyUrl, setNewProxyUrl] = useState('');
  const [newNotes, setNewNotes] = useState('');
  const [newPickupProvince, setNewPickupProvince] = useState<string>(DEFAULT_PICKUP_PROVINCE);
  const [newInvoiceDir, setNewInvoiceDir] = useState('');
  const [creatingSave, setCreatingSave] = useState(false);
  const [createNotice, setCreateNotice] = useState<{ level: 'ok' | 'warn'; text: string } | null>(
    null
  );

  // --- Session & Cookie info ---
  const [sessionInfo, setSessionInfo] = useState<ProfileSessionInfoDto | null>(null);
  const [loadingSession, setLoadingSession] = useState(false);
  const [clearingCookiesKey, setClearingCookiesKey] = useState<string | null>(null);
  const [readingShops, setReadingShops] = useState(false);
  const [forgettingShops, setForgettingShops] = useState(false);

  // --- Shops sub-tab state ---
  const todayRef = useRef<string>(computeLocalDayKey());
  const [viewingDayKey, setViewingDayKey] = useState<string>(() => computeLocalDayKey());
  const [shops, setShops] = useState<DiscoveredShopDto[]>([]);
  const [preparedData, setPreparedData] = useState<OrdersPreparedByDayResultDto | null>(null);
  const [loadingPrepared, setLoadingPrepared] = useState(false);
  const [mktDayRows, setMktDayRows] = useState<MktShopDayRowDto[]>([]);
  const [mktSummary, setMktSummary] = useState<MktConfigDto | null>(null);
  const [pickupAlerts, setPickupAlerts] = useState<OrdersPickupAlertDto[]>([]);
  const [dismissingAlertLogin, setDismissingAlertLogin] = useState<string | null>(null);
  const [manualShopOpen, setManualShopOpen] = useState(false);
  const [manualShopLogin, setManualShopLogin] = useState('');
  const [manualShopName, setManualShopName] = useState('');
  const [manualShopId, setManualShopId] = useState('');
  const [manualShopBusy, setManualShopBusy] = useState(false);
  const [deletingShopId, setDeletingShopId] = useState<number | null>(null);

  // --- Logs sub-tab state ---
  const [onlyThisAccountLogs, setOnlyThisAccountLogs] = useState(true);
  const [logLevelFilter, setLogLevelFilter] = useState<'all' | LogLevel>('all');
  const [clearedAfterByProfile, setClearedAfterByProfile] = useState<Record<number, string>>({});
  const [copiedLogs, setCopiedLogs] = useState(false);
  const [copiedField, setCopiedField] = useState<'email' | 'emailPass' | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const logEndRef = useRef<HTMLDivElement | null>(null);

  const syncedProfileUpdatedAtRef = useRef<{ id: number; updatedAt: string } | null>(null);
  const profileDirtyRef = useRef(false);
  profileDirtyRef.current = profileDirty;
  const ordersDirtyRef = useRef(false);
  ordersDirtyRef.current = ordersDirty;

  useEffect(() => {
    return () => {
      viewEpochRef.current += 1;
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);

  // Jump back to sub-tab 1 when user clicks gear icon on sidebar
  useEffect(() => {
    if (focusNonce > 0) {
      setSubTab('info');
    }
  }, [focusNonce]);

  // Auto-reset create form when entering create mode
  useEffect(() => {
    if (isCreating) {
      setNewName('');
      setNewLoginType('subaccount');
      setNewSubaccountUser('');
      setNewPassword('');
      setShowNewPassword(false);
      setNewPhone('');
      setNewVerifyEmail('');
      setNewVerifyEmailPassword('');
      setShowNewVerifyEmailPassword(false);
      setNewProxyUrl('');
      setNewNotes('');
      setNewPickupProvince(DEFAULT_PICKUP_PROVINCE);
      setNewInvoiceDir('');
      setCreateNotice(null);
      setCreatingSave(false);
    }
  }, [isCreating]);

  // Auto day rollover every 60s
  useEffect(() => {
    const timer = window.setInterval(() => {
      const currentToday = computeLocalDayKey();
      const prevToday = todayRef.current;
      if (currentToday !== prevToday) {
        todayRef.current = currentToday;
        setViewingDayKey((viewing) => {
          const decision = decideDayRollover(viewing, prevToday, currentToday);
          return decision.rollover ? decision.nextDayKey : viewing;
        });
      }
    }, 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const populateProfileDraft = useCallback((profile: BrowserProfileDto) => {
    setEditName(profile.name);
    setEditLoginType(profile.loginType);
    setEditSubaccountUser(profile.subaccountUser ?? '');
    setEditPassword(profile.password ?? '');
    setEditPhone(profile.phone ?? '');
    setEditVerifyEmail(profile.verifyEmail ?? '');
    setEditVerifyEmailPassword(profile.verifyEmailPassword ?? '');
    setEditProxyUrl(profile.proxyUrl ?? '');
    setEditNotes(profile.notes ?? '');
    setProfileDirty(false);
    syncedProfileUpdatedAtRef.current = { id: profile.id, updatedAt: profile.updatedAt };
  }, []);

  // Reset per-account view state when switching selectedProfile
  useEffect(() => {
    viewEpochRef.current += 1;
    sessionReqRef.current += 1;
    ordersSettingsReqRef.current += 1;
    shopsReqRef.current += 1;
    preparedReqRef.current += 1;
    mktDayReqRef.current += 1;
    mktCfgReqRef.current += 1;
    alertsReqRef.current += 1;

    setNotice(null);
    setShowEditPassword(false);
    setShowEditVerifyEmailPassword(false);
    setCopiedField(null);
    if (copiedTimerRef.current !== null) {
      window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = null;
    }
    setManualShopOpen(false);
    setManualShopLogin('');
    setManualShopName('');
    setManualShopId('');
    setClearingCookiesKey(null);
    setSavingAll(false);
    setDeletingProfile(false);
    setReadingShops(false);
    setForgettingShops(false);
    setDismissingAlertLogin(null);
    setDeletingShopId(null);
    setMktSummary(null);
    setOrdersDirty(false);
    setEditProvinceUnconfigured(false);
    setEditPickupProvince(DEFAULT_PICKUP_PROVINCE);
    setEditInvoiceDir('');
    setEditAutoPrepare(false);
    setEditAutoRedownload(true);
    setSessionInfo(null);
    setShops([]);
    setPreparedData(null);
    setMktDayRows([]);
    setPickupAlerts([]);

    if (selectedProfile) {
      populateProfileDraft(selectedProfile);
    } else {
      syncedProfileUpdatedAtRef.current = null;
      setProfileDirty(false);
    }
  }, [selectedProfile?.id, populateProfileDraft]);

  // Background refresh of selectedProfile when clean
  useEffect(() => {
    if (!selectedProfile) return;
    const last = syncedProfileUpdatedAtRef.current;
    if (
      last &&
      last.id === selectedProfile.id &&
      last.updatedAt === selectedProfile.updatedAt
    ) {
      return;
    }
    if (!profileDirtyRef.current) {
      populateProfileDraft(selectedProfile);
    }
  }, [selectedProfile, populateProfileDraft]);

  const loadSessionInfo = useCallback(
    async (profileId: number) => {
      if (!sidecarConnected) return;
      const reqId = ++sessionReqRef.current;
      setLoadingSession(true);
      try {
        const info = await api.profiles.getSessionInfo(profileId);
        if (sessionReqRef.current !== reqId || latestProfileIdRef.current !== profileId) return;
        setSessionInfo(info);
      } catch {
        if (sessionReqRef.current === reqId && latestProfileIdRef.current === profileId) {
          setSessionInfo(null);
        }
      } finally {
        if (sessionReqRef.current === reqId) setLoadingSession(false);
      }
    },
    [api, sidecarConnected]
  );

  const loadOrdersSettings = useCallback(
    async (profileId: number) => {
      if (!sidecarConnected) return;
      const reqId = ++ordersSettingsReqRef.current;
      setLoadingOrders(true);
      try {
        const s = await api.orders.getProfileSettings(profileId);
        if (ordersSettingsReqRef.current !== reqId || latestProfileIdRef.current !== profileId) {
          return;
        }
        if (isAllowedPickupProvince(s.pickupProvince)) {
          setEditPickupProvince(s.pickupProvince.trim());
          setEditProvinceUnconfigured(false);
          setOrdersDirty(false);
        } else {
          setEditPickupProvince(DEFAULT_PICKUP_PROVINCE);
          setEditProvinceUnconfigured(true);
          setOrdersDirty(false);
        }
        setEditInvoiceDir(s.invoiceDir ?? '');
        setEditAutoPrepare(Boolean(s.autoPrepare));
        setEditAutoRedownload(Boolean(s.autoRedownloadMissingSlips));
      } catch (err) {
        if (ordersSettingsReqRef.current === reqId && latestProfileIdRef.current === profileId) {
          setNotice({
            level: 'warn',
            text: `Không tải được cấu hình Check đơn: ${err instanceof Error ? err.message : String(err)}`
          });
        }
      } finally {
        if (ordersSettingsReqRef.current === reqId) setLoadingOrders(false);
      }
    },
    [api, sidecarConnected]
  );

  const loadShopsData = useCallback(
    async (profileId: number, dayKey: string) => {
      if (!sidecarConnected) return;

      const shopReqId = ++shopsReqRef.current;
      const prepReqId = ++preparedReqRef.current;
      const mktReqId = ++mktDayReqRef.current;
      const alertReqId = ++alertsReqRef.current;

      setLoadingPrepared(true);

      const shopsPromise = api.shops
        .list(profileId)
        .then((list) => {
          if (shopsReqRef.current === shopReqId && latestProfileIdRef.current === profileId) {
            setShops(list);
          }
        })
        .catch(() => undefined);

      const prepPromise = api.orders
        .getPreparedByDay({ profileId, dayKey, preferHub: true })
        .then((res) => {
          if (preparedReqRef.current === prepReqId && latestProfileIdRef.current === profileId) {
            setPreparedData(res);
          }
        })
        .catch((err) => {
          if (preparedReqRef.current === prepReqId && latestProfileIdRef.current === profileId) {
            setPreparedData(null);
            setNotice({
              level: 'warn',
              text: `Không tải được số đơn chuẩn bị hàng: ${err instanceof Error ? err.message : String(err)}`
            });
          }
        })
        .finally(() => {
          if (preparedReqRef.current === prepReqId) setLoadingPrepared(false);
        });

      const mktPromise = api.marketing
        .listShopResultsByDay({ profileId, dayKey })
        .then((rows) => {
          if (mktDayReqRef.current === mktReqId && latestProfileIdRef.current === profileId) {
            setMktDayRows(rows);
          }
        })
        .catch(() => {
          if (mktDayReqRef.current === mktReqId && latestProfileIdRef.current === profileId) {
            setMktDayRows([]);
          }
        });

      const alertPromise = api.orders
        .listPickupAlerts({ profileId, activeOnly: true })
        .then((res) => {
          if (alertsReqRef.current === alertReqId && latestProfileIdRef.current === profileId) {
            setPickupAlerts(res.alerts ?? []);
          }
        })
        .catch(() => {
          if (alertsReqRef.current === alertReqId && latestProfileIdRef.current === profileId) {
            setPickupAlerts([]);
          }
        });

      await Promise.all([shopsPromise, prepPromise, mktPromise, alertPromise]);
    },
    [api, sidecarConnected]
  );

  const loadMktSummary = useCallback(
    async (profileId: number) => {
      if (!sidecarConnected) return;
      const reqId = ++mktCfgReqRef.current;
      try {
        const cfg = await api.marketing.getConfig(profileId);
        if (mktCfgReqRef.current !== reqId || latestProfileIdRef.current !== profileId) return;
        setMktSummary(cfg);
      } catch {
        if (mktCfgReqRef.current === reqId && latestProfileIdRef.current === profileId) {
          setMktSummary(null);
        }
      }
    },
    [api, sidecarConnected]
  );

  // Load account data whenever selectedProfile or sidecar connectivity changes
  useEffect(() => {
    if (!selectedProfile || !sidecarConnected) return;
    void loadSessionInfo(selectedProfile.id);
    void loadOrdersSettings(selectedProfile.id);
    void loadMktSummary(selectedProfile.id);
  }, [selectedProfile?.id, sidecarConnected, loadSessionInfo, loadOrdersSettings, loadMktSummary]);

  // Refresh session cookies when tabs change (debounced nonce from App)
  useEffect(() => {
    if (!selectedProfile || !sidecarConnected || sessionRefreshNonce === 0) return;
    void loadSessionInfo(selectedProfile.id);
  }, [sessionRefreshNonce, selectedProfile?.id, sidecarConnected, loadSessionInfo]);

  // Load shops / prepared counts / marketing / alerts on profile or day change
  useEffect(() => {
    if (!selectedProfile || !sidecarConnected) return;
    void loadShopsData(selectedProfile.id, viewingDayKey);
  }, [selectedProfile?.id, viewingDayKey, sidecarConnected, loadShopsData]);

  // Refresh clean orders settings draft when external saves bump ordersConfigVersion
  useEffect(() => {
    const isSelfBump = selfOrdersBumpRef.current;
    selfOrdersBumpRef.current = false;
    const currentVer = ordersConfigVersion ?? 0;
    if (currentVer === prevOrdersConfigVersionRef.current) return;
    prevOrdersConfigVersionRef.current = currentVer;
    if (!sidecarConnected || !selectedProfile || !currentVer) return;
    if (isSelfBump || ordersDirtyRef.current) return;
    void loadOrdersSettings(selectedProfile.id);
  }, [ordersConfigVersion, sidecarConnected, selectedProfile?.id, loadOrdersSettings]);

  // Listen for shopsChanged events to refresh Shops sub-tab & pinned summary
  useEffect(() => {
    if (!sidecarConnected) return;
    const off = api.events.onShopsChanged((profileId) => {
      if (latestProfileIdRef.current === profileId) {
        void loadShopsData(profileId, viewingDayKey);
      }
    });
    return () => off();
  }, [api, sidecarConnected, viewingDayKey, loadShopsData]);

  const editProxyPreview = useMemo(() => previewProxyInput(editProxyUrl), [editProxyUrl]);
  const newProxyPreview = useMemo(() => previewProxyInput(newProxyUrl), [newProxyUrl]);
  const pinnedShopsInfo = useMemo(() => formatPinnedShopsText(shops), [shops]);

  const mktByShopKey = useMemo(() => {
    const map = new Map<string, MktShopDayRowDto>();
    for (const row of mktDayRows) {
      if (row.shopLogin?.trim()) map.set(row.shopLogin.trim().toLowerCase(), row);
      if (row.shopKey?.trim()) map.set(row.shopKey.trim().toLowerCase(), row);
      if (row.shopId) map.set(String(row.shopId), row);
    }
    return map;
  }, [mktDayRows]);

  const shopTotals = useMemo(() => {
    let live = 0;
    let draft = 0;
    let violation = 0;
    for (const s of shops) {
      live += s.liveCount;
      draft += s.draftCount;
      violation += s.violationCount;
    }
    return { live, draft, violation };
  }, [shops]);

  const accountAttention = selectedProfile ? (attentionByProfile.get(selectedProfile.id) ?? null) : null;
  const attentionTab = useMemo(() => {
    if (!selectedProfile || !accountAttention) return null;
    return (
      tabs.find(
        (t) => t.profileId === selectedProfile.id && t.attentionRequired === accountAttention
      ) ??
      tabs.find((t) => t.profileId === selectedProfile.id && t.attentionRequired !== null) ??
      null
    );
  }, [tabs, selectedProfile, accountAttention]);

  const clearedAfterIso = selectedProfile ? (clearedAfterByProfile[selectedProfile.id] ?? null) : null;
  const accountLogs = useMemo(() => {
    const base = onlyThisAccountLogs
      ? filterLogsForAccount(logs, selectedProfile, shops, clearedAfterIso)
      : logs;
    if (logLevelFilter === 'all') return base;
    return base.filter((entry) => entry.level === logLevelFilter);
  }, [logs, onlyThisAccountLogs, selectedProfile, shops, clearedAfterIso, logLevelFilter]);

  const totalAccountLogCount = useMemo(
    () => filterLogsForAccount(logs, selectedProfile, shops, clearedAfterIso).length,
    [logs, selectedProfile, shops, clearedAfterIso]
  );

  useEffect(() => {
    if (subTab === 'logs') {
      logEndRef.current?.scrollIntoView({ block: 'end' });
    }
  }, [accountLogs.length, subTab]);

  // --- Handlers: Hub Directory Pull/Push ---
  const handleHubSync = async (direction: 'pull' | 'push') => {
    setHubSyncBusy(direction);
    setNotice(null);
    onError(null);
    try {
      const res = await api.orders.syncAccountsDirectory({
        pullFromHub: direction === 'pull',
        pushToHub: direction === 'push'
      });
      if (!res.ok) {
        const errText = res.error || 'Đồng bộ Hub thất bại.';
        onError(errText);
        setNotice({ level: 'warn', text: errText });
        return;
      }
      const msg =
        direction === 'pull'
          ? `Đã kéo danh bạ Hub: ${res.pulled} tài khoản (${res.createdProfiles} tạo mới, ${res.upsertedShops} shop cập nhật).`
          : `Đã đẩy ${res.pushedAccounts} tài khoản lên Hub (không gửi cookie).`;
      setNotice({ level: 'ok', text: msg });
      await onProfilesMutated();
      if (selectedProfile) {
        void loadShopsData(selectedProfile.id, viewingDayKey);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onError(`Đồng bộ Hub thất bại: ${msg}`);
      setNotice({ level: 'warn', text: msg });
    } finally {
      setHubSyncBusy(null);
    }
  };

  // --- Handlers: Create account ---
  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = newName.trim();
    if (!trimmedName) return;
    if (!newProxyPreview.valid) {
      setCreateNotice({ level: 'warn', text: newProxyPreview.summary });
      return;
    }

    setCreatingSave(true);
    setCreateNotice(null);
    onError(null);
    try {
      const rawSub = newSubaccountUser.trim();
      const autoSub =
        newLoginType === 'subaccount' && !rawSub && SUBACCOUNT_NAME_RE.test(trimmedName)
          ? trimmedName
          : rawSub;

      const saved = await api.profiles.save({
        id: null,
        name: trimmedName,
        lane: 'xem',
        loginType: newLoginType,
        subaccountUser: autoSub || null,
        password: newPassword,
        phone: newPhone.trim(),
        verifyEmail: newVerifyEmail.trim(),
        verifyEmailPassword: newVerifyEmailPassword,
        proxyUrl: newProxyUrl.trim() || null,
        notes: newNotes.trim() || null
      });

      try {
        await api.orders.saveProfileSettings({
          profileId: saved.id,
          pickupProvince: newPickupProvince.trim() || null,
          invoiceDir: newInvoiceDir.trim() || null,
          autoPrepare: false,
          autoRedownloadMissingSlips: true
        });
        onAccountSettingsChanged('orders');
      } catch (settingsErr) {
        onError(
          `Đã tạo tài khoản "${saved.name}", nhưng chưa lưu được địa chỉ lấy hàng: ${
            settingsErr instanceof Error ? settingsErr.message : String(settingsErr)
          }`
        );
      }

      await onProfileSaved(saved, true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setCreateNotice({ level: 'warn', text: `Tạo tài khoản thất bại: ${msg}` });
      onError(`Tạo tài khoản thất bại: ${msg}`);
    } finally {
      setCreatingSave(false);
    }
  };

  // --- Handlers: Edit account save / cancel / delete ---
  const handleSaveChanges = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!selectedProfile) return;
    const shouldSaveProfile = profileDirty;
    const shouldSaveOrders = ordersDirty;
    if (!shouldSaveProfile && !shouldSaveOrders) return;

    const trimmedName = editName.trim();
    if (shouldSaveProfile) {
      if (!trimmedName) {
        setNotice({ level: 'warn', text: 'Tên tài khoản không được để trống.' });
        return;
      }
      if (!editProxyPreview.valid) {
        setNotice({ level: 'warn', text: editProxyPreview.summary });
        return;
      }
      if (selectedProfile.loginType !== editLoginType && isProfileBusy) {
        const busyMsg = 'Dừng tác vụ đang chạy của tài khoản này trước khi đổi kiểu đăng nhập.';
        setNotice({ level: 'warn', text: busyMsg });
        onError(busyMsg);
        return;
      }
    }

    const startEpoch = viewEpochRef.current;
    const reqProfileId = selectedProfile.id;
    const switchedLoginType = shouldSaveProfile && selectedProfile.loginType !== editLoginType;
    setSavingAll(true);
    setNotice(null);
    onError(null);
    try {
      let saved = selectedProfile;
      if (shouldSaveProfile) {
        saved = await api.profiles.save({
          id: reqProfileId,
          name: trimmedName,
          lane: selectedProfile.lane,
          loginType: editLoginType,
          subaccountUser: editSubaccountUser.trim() || null,
          password: editPassword,
          phone: editPhone.trim(),
          verifyEmail: editVerifyEmail.trim(),
          verifyEmailPassword: editVerifyEmailPassword,
          proxyUrl: editProxyUrl.trim() || null,
          notes: editNotes.trim() || null
        });
      }

      let ordersWarning: string | null = null;
      if (shouldSaveOrders) {
        const ordRes = await api.orders.saveProfileSettings({
          profileId: reqProfileId,
          pickupProvince: editPickupProvince.trim() || null,
          invoiceDir: editInvoiceDir.trim() || null,
          autoPrepare: editAutoPrepare,
          autoRedownloadMissingSlips: editAutoRedownload
        });
        if (!ordRes.saved) {
          ordersWarning = 'Không lưu được cấu hình địa chỉ lấy hàng / phiếu PDF.';
        } else {
          selfOrdersBumpRef.current = true;
          onAccountSettingsChanged('orders');
        }
      }

      if (viewEpochRef.current === startEpoch && latestProfileIdRef.current === reqProfileId) {
        if (shouldSaveProfile) {
          populateProfileDraft(saved);
        }
        if (!ordersWarning) {
          if (shouldSaveOrders) {
            setOrdersDirty(false);
            setEditProvinceUnconfigured(false);
          }
          setNotice({
            level: 'ok',
            text: switchedLoginType
              ? 'Đã lưu thay đổi, đổi kiểu đăng nhập và xoá cookie cũ để tránh lẫn phiên.'
              : shouldSaveProfile
                ? 'Đã lưu thay đổi thông tin tài khoản.'
                : 'Đã lưu cấu hình địa chỉ lấy hàng & phiếu giao PDF.'
          });
        } else {
          setNotice({ level: 'warn', text: ordersWarning });
        }
        if (switchedLoginType) {
          void loadSessionInfo(reqProfileId);
        }
      }

      if (shouldSaveProfile) {
        await onProfileSaved(saved, false);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (viewEpochRef.current === startEpoch && latestProfileIdRef.current === reqProfileId) {
        setNotice({ level: 'warn', text: `Lưu thất bại: ${msg}` });
        onError(`Lưu thông tin tài khoản thất bại: ${msg}`);
      }
    } finally {
      if (viewEpochRef.current === startEpoch && latestProfileIdRef.current === reqProfileId) {
        setSavingAll(false);
      }
    }
  };

  const handleCancelChanges = () => {
    if (!selectedProfile) return;
    populateProfileDraft(selectedProfile);
    void loadOrdersSettings(selectedProfile.id);
    setNotice(null);
  };

  const handleDeleteProfile = async () => {
    if (!selectedProfile || isProfileBusy) return;
    if (
      !window.confirm(
        `Xoá tài khoản "${selectedProfile.name}" và toàn bộ shop liên quan trong SQLite?`
      )
    ) {
      return;
    }
    const reqProfileId = selectedProfile.id;
    setDeletingProfile(true);
    onError(null);
    try {
      await api.profiles.delete(reqProfileId);
      await onProfileDeleted(reqProfileId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onError(`Xoá tài khoản thất bại: ${msg}`);
      setNotice({ level: 'warn', text: `Xoá tài khoản thất bại: ${msg}` });
    } finally {
      setDeletingProfile(false);
    }
  };

  // --- Handlers: Browser & Cookies ---
  const handleOpenBrowser = (lane: ProfileLane = 'xem') => {
    if (!selectedProfile) return;
    onError(null);
    const op =
      selectedProfile.loginType === 'subaccount'
        ? api.browser.openSubaccount(selectedProfile.id, lane)
        : api.browser.openPortalShop(selectedProfile.id, lane);
    void op.catch((err) => {
      onError(`Mở trình duyệt (${LANE_SHORT[lane]}) thất bại: ${err instanceof Error ? err.message : String(err)}`);
    });
  };

  const handleReadShopList = async () => {
    if (!selectedProfile) return;
    const reqProfileId = selectedProfile.id;
    setReadingShops(true);
    setNotice(null);
    onError(null);
    try {
      const res = await api.flows.readShopList(reqProfileId);
      if (latestProfileIdRef.current === reqProfileId) {
        setNotice({
          level: res.ok ? 'ok' : 'warn',
          text: res.message || (res.ok ? 'Đã đọc xong danh sách shop.' : 'Đọc DS shop có cảnh báo.')
        });
        void loadShopsData(reqProfileId, viewingDayKey);
        void loadSessionInfo(reqProfileId);
      }
      await onRefreshGlobalShops(reqProfileId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (latestProfileIdRef.current === reqProfileId) {
        setNotice({ level: 'warn', text: `Đọc DS Shop thất bại: ${msg}` });
      }
      onError(`Đọc DS Shop thất bại: ${msg}`);
    } finally {
      if (latestProfileIdRef.current === reqProfileId) setReadingShops(false);
    }
  };

  const handleClearCookies = async (lane?: ProfileLane) => {
    if (!selectedProfile || isProfileBusy) return;
    const label = lane ? `phiên ${LANE_LABEL[lane]}` : 'TOÀN BỘ 4 phiên trình duyệt';
    if (
      !window.confirm(
        `Đóng tab và xoá cookie ${label} của "${selectedProfile.name}"? Bạn sẽ cần đăng nhập lại.`
      )
    ) {
      return;
    }
    const reqProfileId = selectedProfile.id;
    setClearingCookiesKey(lane ?? 'all');
    setNotice(null);
    onError(null);
    try {
      const res = await api.profiles.clearCookies(reqProfileId, lane);
      if (latestProfileIdRef.current === reqProfileId) {
        setNotice({
          level: 'ok',
          text: `Đã xoá ${res.clearedCookies} cookie và đóng ${res.closedTabs} tab (${label}).`
        });
        void loadSessionInfo(reqProfileId);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (latestProfileIdRef.current === reqProfileId) {
        setNotice({ level: 'warn', text: msg });
      }
      onError(msg);
    } finally {
      if (latestProfileIdRef.current === reqProfileId) setClearingCookiesKey(null);
    }
  };

  const handleForgetPinnedShops = async () => {
    if (!selectedProfile || isProfileBusy) return;
    if (
      !window.confirm(
        `Quên toàn bộ ${shops.length} shop đã ghim của "${selectedProfile.name}"? (Lịch sử đơn hàng vẫn giữ nguyên)`
      )
    ) {
      return;
    }
    const reqProfileId = selectedProfile.id;
    setForgettingShops(true);
    setNotice(null);
    onError(null);
    try {
      const res = await api.shops.forgetPinned(reqProfileId);
      if (latestProfileIdRef.current === reqProfileId) {
        setNotice({ level: 'ok', text: `Đã quên ${res.deletedCount} shop đã ghim.` });
        void loadShopsData(reqProfileId, viewingDayKey);
      }
      await onProfilesMutated();
      await onRefreshGlobalShops(reqProfileId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (latestProfileIdRef.current === reqProfileId) {
        setNotice({ level: 'warn', text: msg });
      }
      onError(msg);
    } finally {
      if (latestProfileIdRef.current === reqProfileId) setForgettingShops(false);
    }
  };

  const handlePickInvoiceDir = async (target: 'create' | 'edit') => {
    const def = target === 'create' ? newInvoiceDir.trim() : editInvoiceDir.trim();
    try {
      const res = await api.orders.pickInvoiceDir(def || null);
      if (!res.canceled && res.dirPath) {
        if (target === 'create') {
          setNewInvoiceDir(res.dirPath);
        } else {
          setEditInvoiceDir(res.dirPath);
          setOrdersDirty(true);
        }
      }
    } catch (err) {
      onError(`Không chọn được thư mục phiếu PDF: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleOpenInvoiceDir = async (dirPath: string) => {
    const trimmed = dirPath.trim();
    if (!trimmed) return;
    try {
      const res = await api.orders.openInvoiceDir(trimmed);
      if (!res.ok) {
        onError(`Không mở được thư mục phiếu PDF: ${res.error || 'Lỗi không xác định'}`);
      }
    } catch (err) {
      onError(`Không mở được thư mục phiếu PDF: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  // --- Handlers: Shops sub-tab ---
  const handleAddManualShop = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProfile) return;
    const login = manualShopLogin.trim();
    if (!login) {
      setNotice({ level: 'warn', text: 'Vui lòng nhập shop login / row key.' });
      return;
    }
    let parsedShopId: number | null = null;
    if (manualShopId.trim()) {
      const num = Number(manualShopId.trim());
      if (!Number.isInteger(num) || num <= 0) {
        setNotice({ level: 'warn', text: 'Shop ID phải là số nguyên dương.' });
        return;
      }
      parsedShopId = num;
    }
    const reqProfileId = selectedProfile.id;
    setManualShopBusy(true);
    setNotice(null);
    onError(null);
    try {
      const added = await api.shops.addManual({
        profileId: reqProfileId,
        shopLogin: login,
        shopName: manualShopName.trim() || null,
        shopId: parsedShopId
      });
      if (latestProfileIdRef.current === reqProfileId) {
        setManualShopLogin('');
        setManualShopName('');
        setManualShopId('');
        setManualShopOpen(false);
        setNotice({
          level: 'ok',
          text: `Đã lưu shop "${added.shopName || added.shopLogin || added.rowKey}".`
        });
        void loadShopsData(reqProfileId, viewingDayKey);
      }
      await onProfilesMutated();
      await onRefreshGlobalShops(reqProfileId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (latestProfileIdRef.current === reqProfileId) {
        setNotice({ level: 'warn', text: msg });
      }
      onError(`Thêm shop thủ công thất bại: ${msg}`);
    } finally {
      if (latestProfileIdRef.current === reqProfileId) setManualShopBusy(false);
    }
  };

  const handleDeleteShop = async (discoveredShopId: number, label: string) => {
    if (!selectedProfile || isProfileBusy) return;
    if (!window.confirm(`Gỡ shop "${label}" khỏi tài khoản "${selectedProfile.name}"?`)) {
      return;
    }
    const reqProfileId = selectedProfile.id;
    setDeletingShopId(discoveredShopId);
    onError(null);
    try {
      await api.shops.delete(reqProfileId, discoveredShopId);
      if (latestProfileIdRef.current === reqProfileId) {
        setNotice({ level: 'ok', text: `Đã gỡ shop "${label}".` });
        void loadShopsData(reqProfileId, viewingDayKey);
      }
      await onProfilesMutated();
      await onRefreshGlobalShops(reqProfileId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onError(`Gỡ shop thất bại: ${msg}`);
      if (latestProfileIdRef.current === reqProfileId) {
        setNotice({ level: 'warn', text: msg });
      }
    } finally {
      if (latestProfileIdRef.current === reqProfileId) setDeletingShopId(null);
    }
  };

  const handleOpenShopInBrowser = (rowKey: string) => {
    if (!selectedProfile) return;
    onError(null);
    void api.flows.openShop(selectedProfile.id, rowKey).catch((err) => {
      onError(`Mở shop thất bại: ${err instanceof Error ? err.message : String(err)}`);
    });
  };

  const handleDismissPickupAlert = async (shopLogin: string) => {
    if (!selectedProfile) return;
    const reqProfileId = selectedProfile.id;
    setDismissingAlertLogin(shopLogin);
    onError(null);
    try {
      await api.orders.dismissPickupAlert(reqProfileId, shopLogin);
      if (latestProfileIdRef.current === reqProfileId) {
        void loadShopsData(reqProfileId, viewingDayKey);
      }
    } catch (err) {
      onError(`Đóng cảnh báo địa chỉ thất bại: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (latestProfileIdRef.current === reqProfileId) setDismissingAlertLogin(null);
    }
  };

  // --- Handlers: Logs & Secret copy ---
  const handleCopySecret = async (field: 'email' | 'emailPass', value: string) => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = window.setTimeout(() => {
        setCopiedField((cur) => (cur === field ? null : cur));
        copiedTimerRef.current = null;
      }, 1500);
    } catch {
      onError('Không copy được vào clipboard.');
    }
  };

  const handleCopyLogs = async () => {
    const text = accountLogs
      .map((l) => `${formatLogTime(l.ts)} [${l.level.toUpperCase()}][${l.source}] ${l.message}`)
      .join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopiedLogs(true);
      window.setTimeout(() => setCopiedLogs(false), 1500);
    } catch {
      onError('Không copy được nhật ký vào clipboard.');
    }
  };

  const handleClearAccountLogs = () => {
    if (onlyThisAccountLogs && selectedProfile) {
      setClearedAfterByProfile((prev) => ({
        ...prev,
        [selectedProfile.id]: new Date().toISOString()
      }));
    } else {
      onClearLogs();
    }
  };

  const isDirty = profileDirty || ordersDirty;

  // === MODE 1: Create new account ===
  if (isCreating) {
    return (
      <div className="acc-info-root">
        <div className="acc-info-header">
          <div className="acc-info-header-top">
            <div className="row-wrap" style={{ alignItems: 'center', gap: 8 }}>
              <strong className="acc-info-title">Thêm tài khoản mới</strong>
              <span className="badge badge-lane">
                {newLoginType === 'subaccount' ? 'Subaccount' : 'Vào thẳng banhang'}
              </span>
            </div>
            <button type="button" className="btn btn-xs" onClick={onCancelCreate}>
              Huỷ
            </button>
          </div>
        </div>

        <form className="acc-info-sections" onSubmit={(e) => void handleCreateSubmit(e)}>
          <section className="card">
            <div className="card-title">THÔNG TIN ĐĂNG NHẬP</div>
            <div className="mkt-cfg-grid">
              <div className="field">
                <label>Tên tài khoản *</label>
                <input
                  className="input"
                  required
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="VD: main_acc:sub01 hoặc Shop Trực Tiếp A"
                />
              </div>
              <div className="field">
                <label>Kiểu đăng nhập</label>
                <select
                  className="select"
                  value={newLoginType}
                  onChange={(e) => setNewLoginType(e.target.value as LoginType)}
                >
                  <option value="subaccount">Subaccount</option>
                  <option value="direct">Vào thẳng banhang</option>
                </select>
              </div>
            </div>

            <div className="mkt-cfg-grid">
              <div className="field">
                <label>
                  {newLoginType === 'subaccount'
                    ? 'Tài khoản phụ (Subaccount user)'
                    : 'Tên đăng nhập Shopee (tuỳ chọn)'}
                </label>
                <input
                  className="input mono"
                  value={newSubaccountUser}
                  onChange={(e) => setNewSubaccountUser(e.target.value)}
                  placeholder={
                    newLoginType === 'subaccount'
                      ? 'Để trống sẽ tự lấy Tên nếu có dạng owner:staff'
                      : 'Để trống sẽ dùng Tên tài khoản hoặc SĐT'
                  }
                />
              </div>
              <div className="field">
                <label>Số điện thoại</label>
                <input
                  className="input mono"
                  value={newPhone}
                  onChange={(e) => setNewPhone(e.target.value)}
                  placeholder="VD: 09xxxxxxxx"
                />
              </div>
            </div>

            <div className="field">
              <label>Mật khẩu Shopee</label>
              <div className="acc-secret-field">
                <input
                  type={showNewPassword ? 'text' : 'password'}
                  className="input mono"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="Để trống sẽ bỏ qua tự động đăng nhập khi cần đăng nhập lại"
                  autoComplete="off"
                />
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() => setShowNewPassword((v) => !v)}
                >
                  {showNewPassword ? 'Ẩn' : 'Hiện'}
                </button>
              </div>
            </div>

            <div className="mkt-cfg-grid">
              <div className="field">
                <label>Email lấy mã xác nhận</label>
                <input
                  className="input mono"
                  value={newVerifyEmail}
                  onChange={(e) => setNewVerifyEmail(e.target.value)}
                  placeholder="VD: verify@hotmail.com / outlook.com"
                />
              </div>
              <div className="field">
                <label>Mật khẩu email lấy mã xác nhận</label>
                <div className="acc-secret-field">
                  <input
                    type={showNewVerifyEmailPassword ? 'text' : 'password'}
                    className="input mono"
                    value={newVerifyEmailPassword}
                    onChange={(e) => setNewVerifyEmailPassword(e.target.value)}
                    placeholder="Mật khẩu hộp thư lấy mã xác nhận"
                    autoComplete="off"
                  />
                  <button
                    type="button"
                    className="btn btn-xs"
                    onClick={() => setShowNewVerifyEmailPassword((v) => !v)}
                  >
                    {showNewVerifyEmailPassword ? 'Ẩn' : 'Hiện'}
                  </button>
                </div>
              </div>
            </div>
          </section>

          <section className="card">
            <div className="card-title">PROXY &amp; GHI CHÚ</div>
            <div className="field">
              <label>Proxy URL (tuỳ chọn)</label>
              <input
                className="input mono"
                value={newProxyUrl}
                onChange={(e) => setNewProxyUrl(e.target.value)}
                placeholder="http://user:pass@ip:port hoặc socks5://ip:port"
              />
              <span
                className={`acc-proxy-preview ${
                  newProxyPreview.valid ? 'is-valid' : 'is-invalid'
                }`}
              >
                {newProxyPreview.summary}
              </span>
            </div>
            <div className="field">
              <label>Ghi chú</label>
              <textarea
                className="textarea"
                value={newNotes}
                onChange={(e) => setNewNotes(e.target.value)}
                placeholder="Ghi chú nội bộ về tài khoản…"
              />
            </div>
          </section>

          <section className="card">
            <div className="card-title">ĐỊA CHỈ LẤY HÀNG MẶC ĐỊNH</div>
            <div className="field">
              <label>Tỉnh lấy hàng</label>
              <select
                className="select"
                value={newPickupProvince}
                onChange={(e) => setNewPickupProvince(e.target.value)}
              >
                {PICKUP_PROVINCE_PRESETS.map((preset) => (
                  <option key={preset} value={preset}>
                    {preset}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>Thư mục lưu phiếu PDF (tuỳ chọn)</label>
              <div className="ord-settings-dir-row">
                <input
                  className="input mono"
                  value={newInvoiceDir}
                  onChange={(e) => setNewInvoiceDir(e.target.value)}
                  placeholder="Chọn thư mục lưu file phiếu giao PDF…"
                />
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() => void handlePickInvoiceDir('create')}
                >
                  Chọn thư mục
                </button>
              </div>
            </div>
          </section>

          <div className="acc-info-savebar">
            <div className="row-wrap" style={{ alignItems: 'center', gap: 8 }}>
              {createNotice && (
                <span className={createNotice.level === 'ok' ? 'ord-pill-ok' : 'ord-pill-warn'}>
                  {createNotice.text}
                </span>
              )}
            </div>
            <div className="row" style={{ gap: 6 }}>
              <button type="button" className="btn btn-xs" onClick={onCancelCreate}>
                Huỷ
              </button>
              <button
                type="submit"
                className="btn btn-xs btn-primary"
                disabled={!sidecarConnected || creatingSave || !newProxyPreview.valid}
              >
                {creatingSave ? 'Đang tạo…' : 'Tạo tài khoản'}
              </button>
            </div>
          </div>
        </form>
      </div>
    );
  }

  // === MODE 2: No selected account ===
  if (!selectedProfile) {
    return (
      <div className="acc-info-root">
        <section className="card acc-info-empty-card">
          <div className="acc-info-empty-title">Chưa chọn tài khoản</div>
          <div className="muted">
            {profiles.length === 0
              ? 'Hiện chưa có tài khoản nào trong SQLite cục bộ. Hãy thêm tài khoản mới hoặc kéo danh bạ từ Hub.'
              : 'Chọn một tài khoản ở cột bên trái để xem và chỉnh sửa thông tin, cookie, shop và nhật ký.'}
          </div>
          {notice && (
            <div className={notice.level === 'ok' ? 'ord-pill-ok' : 'ord-pill-warn'}>
              {notice.text}
            </div>
          )}
          <div className="row-wrap" style={{ gap: 8, justifyContent: 'center' }}>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!sidecarConnected}
              onClick={onRequestCreate}
            >
              + Thêm tài khoản mới
            </button>
            <button
              type="button"
              className="btn"
              disabled={!sidecarConnected || hubSyncBusy !== null}
              onClick={() => void handleHubSync('pull')}
            >
              {hubSyncBusy === 'pull' ? 'Đang kéo Hub…' : '↓ Kéo danh bạ từ Hub'}
            </button>
          </div>
        </section>
      </div>
    );
  }

  // === MODE 3: View / Edit Selected Account ===
  const hasCookie = sessionInfo?.hasCookie ?? false;

  return (
    <div className="acc-info-root">
      <div className="acc-info-header">
        <div className="acc-info-header-top">
          <div className="acc-info-identity">
            <strong className="acc-info-title" title={selectedProfile.name}>
              {selectedProfile.name}
            </strong>
            <span className="acc-info-id mono">#{selectedProfile.id}</span>
            <span
              className={`badge ${
                selectedProfile.loginType === 'direct' ? 'badge-direct' : 'badge-lane'
              }`}
            >
              {selectedProfile.loginType === 'direct' ? 'Vào thẳng banhang' : 'Subaccount'}
            </span>
            <span
              className={`acc-cookie-badge ${
                loadingSession && !sessionInfo
                  ? 'is-loading'
                  : hasCookie
                    ? 'is-ok'
                    : 'is-empty'
              }`}
              title={
                sessionInfo
                  ? `Tổng cộng ${sessionInfo.totalCookieCount} cookie Shopee trên 4 phiên`
                  : 'Đang kiểm tra cookie'
              }
            >
              {loadingSession && !sessionInfo
                ? 'Cookie: đang kiểm…'
                : hasCookie
                  ? `● Có cookie (${sessionInfo?.totalCookieCount ?? 0})`
                  : '○ Chưa có cookie'}
            </span>
            {isProfileBusy && <span className="badge badge-stage">Bận</span>}
          </div>

          <div className="row-wrap" style={{ gap: 5, alignItems: 'center' }}>
            <button
              type="button"
              className="btn btn-xs"
              disabled={!sidecarConnected || hubSyncBusy !== null}
              title="Kéo danh bạ tài khoản từ Hub (chỉ điền vào ô đang trống)"
              onClick={() => void handleHubSync('pull')}
            >
              {hubSyncBusy === 'pull' ? 'Đang kéo…' : '↓ Kéo Hub'}
            </button>
            <button
              type="button"
              className="btn btn-xs"
              disabled={!sidecarConnected || hubSyncBusy !== null}
              title="Đẩy thông tin danh bạ lên Hub (TUYỆT ĐỐI không gửi cookie)"
              onClick={() => void handleHubSync('push')}
            >
              {hubSyncBusy === 'push' ? 'Đang đẩy…' : '↑ Đẩy Hub'}
            </button>
            <button
              type="button"
              className="btn btn-xs btn-danger"
              disabled={!sidecarConnected || deletingProfile || isProfileBusy}
              title={
                isProfileBusy
                  ? 'Dừng tác vụ đang chạy của tài khoản này trước khi xoá'
                  : 'Xoá tài khoản này'
              }
              onClick={() => void handleDeleteProfile()}
            >
              {deletingProfile ? 'Đang xoá…' : 'Xoá tài khoản'}
            </button>
          </div>
        </div>

        {accountAttention && (
          <div className="acc-attention-banner" role="alert">
            <span>
              ⚠{' '}
              {accountAttention === 'verify'
                ? 'Tài khoản đang cần xác minh thủ công (/verify).'
                : 'Tài khoản đang cần đăng nhập lại.'}
            </span>
            <div className="row" style={{ gap: 6 }}>
              {accountAttention === 'verify' && (
                <button
                  type="button"
                  className="btn btn-xs"
                  disabled={!sidecarConnected}
                  onClick={() =>
                    void api.browser.openUrl(
                      selectedProfile.id,
                      'https://hotmail.com',
                      attentionTab?.lane ?? 'xem'
                    )
                  }
                >
                  Mở Hotmail
                </button>
              )}
              {accountAttention === 'login' && Boolean(selectedProfile.password?.trim()) && (
                <button
                  type="button"
                  className="btn btn-xs"
                  disabled={
                    !sidecarConnected ||
                    Boolean(laneBusyMap ? laneBusyMap[attentionTab?.lane ?? 'xem'] : isLaneBusy)
                  }
                  onClick={() => handleOpenBrowser(attentionTab?.lane ?? 'xem')}
                >
                  Tự đăng nhập
                </button>
              )}
              {attentionTab && (
                <button
                  type="button"
                  className="btn btn-xs btn-shopee"
                  onClick={() => void api.browser.activateTab(attentionTab.id)}
                >
                  Mở tab cần xử lý
                </button>
              )}
            </div>
          </div>
        )}

        <div className="acc-info-subtabs" role="tablist" aria-label="Chi tiết tài khoản">
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'info'}
            className={`filter-pill ${subTab === 'info' ? 'active' : ''}`}
            onClick={() => setSubTab('info')}
          >
            Thông tin tài khoản
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'shops'}
            className={`filter-pill ${subTab === 'shops' ? 'active' : ''}`}
            onClick={() => setSubTab('shops')}
          >
            Shops ({shops.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'marketing'}
            className={`filter-pill ${subTab === 'marketing' ? 'active' : ''}`}
            onClick={() => setSubTab('marketing')}
          >
            Cấu hình Marketing
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'logs'}
            className={`filter-pill ${subTab === 'logs' ? 'active' : ''}`}
            onClick={() => setSubTab('logs')}
          >
            Nhật ký ({totalAccountLogCount})
          </button>
        </div>

        {notice && (
          <div className={`acc-info-notice ${notice.level === 'ok' ? 'is-ok' : 'is-warn'}`}>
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
      </div>

      {/* Sub-tab 1: Thông tin tài khoản */}
      {subTab === 'info' && (
        <form className="acc-info-sections" onSubmit={(e) => void handleSaveChanges(e)}>
          {/* Card 1: THÔNG TIN ĐĂNG NHẬP */}
          <section className="card">
            <div className="card-title">THÔNG TIN ĐĂNG NHẬP</div>
            <div className="mkt-cfg-grid">
              <div className="field">
                <label>Tên tài khoản</label>
                <input
                  className="input"
                  required
                  value={editName}
                  onChange={(e) => {
                    setEditName(e.target.value);
                    setProfileDirty(true);
                  }}
                />
              </div>
              <div className="field">
                <label>Kiểu đăng nhập</label>
                <select
                  className="select"
                  value={editLoginType}
                  onChange={(e) => {
                    setEditLoginType(e.target.value as LoginType);
                    setProfileDirty(true);
                  }}
                >
                  <option value="subaccount">Subaccount</option>
                  <option value="direct">Vào thẳng banhang</option>
                </select>
                {selectedProfile.loginType !== editLoginType && (
                  <span className="shop-sub" style={{ color: 'var(--fg-warn)' }}>
                    {isProfileBusy
                      ? '⚠ Dừng tác vụ đang chạy trước khi đổi kiểu đăng nhập.'
                      : '⚠ Khi lưu, hệ thống sẽ đóng tab và xoá cookie các phiên để tránh lẫn đăng nhập.'}
                  </span>
                )}
              </div>
            </div>

            <div className="mkt-cfg-grid">
              <div className="field">
                <label>
                  {editLoginType === 'subaccount'
                    ? 'Tài khoản phụ (Subaccount user)'
                    : 'Tên đăng nhập Shopee (tuỳ chọn)'}
                </label>
                <input
                  className="input mono"
                  value={editSubaccountUser}
                  onChange={(e) => {
                    setEditSubaccountUser(e.target.value);
                    setProfileDirty(true);
                  }}
                  placeholder={
                    editLoginType === 'subaccount'
                      ? 'VD: main_acc:sub01'
                      : 'Để trống sẽ dùng Tên tài khoản hoặc SĐT'
                  }
                />
              </div>
              <div className="field">
                <label>Số điện thoại</label>
                <input
                  className="input mono"
                  value={editPhone}
                  onChange={(e) => {
                    setEditPhone(e.target.value);
                    setProfileDirty(true);
                  }}
                  placeholder="VD: 09xxxxxxxx"
                />
              </div>
            </div>

            <div className="field">
              <label>Mật khẩu Shopee</label>
              <div className="acc-secret-field">
                <input
                  type={showEditPassword ? 'text' : 'password'}
                  className="input mono"
                  value={editPassword}
                  onChange={(e) => {
                    setEditPassword(e.target.value);
                    setProfileDirty(true);
                  }}
                  placeholder="Để trống sẽ bỏ qua tự động đăng nhập khi cần đăng nhập lại"
                  autoComplete="off"
                />
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() => setShowEditPassword((v) => !v)}
                >
                  {showEditPassword ? 'Ẩn' : 'Hiện'}
                </button>
              </div>
            </div>

            <div className="mkt-cfg-grid">
              <div className="field">
                <label>Email lấy mã xác nhận</label>
                <div className="acc-secret-field">
                  <input
                    className="input mono"
                    value={editVerifyEmail}
                    onChange={(e) => {
                      setEditVerifyEmail(e.target.value);
                      setProfileDirty(true);
                    }}
                    placeholder="VD: verify@hotmail.com / outlook.com"
                  />
                  <button
                    type="button"
                    className="btn btn-xs"
                    disabled={!editVerifyEmail.trim()}
                    onClick={() => void handleCopySecret('email', editVerifyEmail.trim())}
                  >
                    {copiedField === 'email' ? 'Đã copy' : 'Copy'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs"
                    disabled={!sidecarConnected}
                    title="Mở https://hotmail.com trong trình duyệt của tài khoản này"
                    onClick={() =>
                      void api.browser.openUrl(selectedProfile.id, 'https://hotmail.com', 'xem')
                    }
                  >
                    Hotmail
                  </button>
                </div>
              </div>
              <div className="field">
                <label>Mật khẩu email lấy mã xác nhận</label>
                <div className="acc-secret-field">
                  <input
                    type={showEditVerifyEmailPassword ? 'text' : 'password'}
                    className="input mono"
                    value={editVerifyEmailPassword}
                    onChange={(e) => {
                      setEditVerifyEmailPassword(e.target.value);
                      setProfileDirty(true);
                    }}
                    placeholder="Mật khẩu hộp thư lấy mã xác nhận"
                    autoComplete="off"
                  />
                  <button
                    type="button"
                    className="btn btn-xs"
                    onClick={() => setShowEditVerifyEmailPassword((v) => !v)}
                  >
                    {showEditVerifyEmailPassword ? 'Ẩn' : 'Hiện'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs"
                    disabled={!editVerifyEmailPassword}
                    onClick={() => void handleCopySecret('emailPass', editVerifyEmailPassword)}
                  >
                    {copiedField === 'emailPass' ? 'Đã copy' : 'Copy'}
                  </button>
                </div>
              </div>
            </div>
          </section>

          {/* Card 2: COOKIE ĐĂNG NHẬP & PHIÊN TRÌNH DUYỆT */}
          <section className="card">
            <div className="card-title-row" style={{ flexWrap: 'wrap', gap: 6 }}>
              <span className="card-title">COOKIE ĐĂNG NHẬP &amp; PHIÊN TRÌNH DUYỆT</span>
              <span className="shop-sub">
                {sessionInfo
                  ? `${sessionInfo.totalCookieCount} cookie Shopee trên 4 phiên`
                  : 'Chưa đọc phiên'}
              </span>
            </div>

            <div className="acc-lane-grid">
              {(['xem', 'orders', 'marketing', 'harvest'] as ProfileLane[]).map((lane) => {
                const laneData = sessionInfo?.lanes.find((l) => l.lane === lane) ?? null;
                const hasAuth = Boolean(
                  laneData &&
                    (laneData.hasSellerCookie ||
                      laneData.hasSubaccountCookie ||
                      laneData.hasBuyerCookie)
                );
                return (
                  <div
                    key={lane}
                    className={`acc-lane-card ${hasAuth ? 'has-cookie' : ''} ${
                      laneData?.attentionRequired ? 'has-attention' : ''
                    }`}
                  >
                    <div className="acc-lane-head">
                      <strong>{LANE_LABEL[lane]}</strong>
                      <span className="badge badge-lane">{LANE_SHORT[lane]}</span>
                    </div>
                    <div className="acc-lane-flags">
                      <span className={`acc-flag ${laneData?.hasSellerCookie ? 'is-on' : ''}`}>
                        Seller {laneData?.hasSellerCookie ? '✓' : '—'}
                      </span>
                      <span className={`acc-flag ${laneData?.hasSubaccountCookie ? 'is-on' : ''}`}>
                        Subacc {laneData?.hasSubaccountCookie ? '✓' : '—'}
                      </span>
                      <span className={`acc-flag ${laneData?.hasBuyerCookie ? 'is-on' : ''}`}>
                        Buyer {laneData?.hasBuyerCookie ? '✓' : '—'}
                      </span>
                    </div>
                    <div className="acc-lane-meta mono">
                      <span>{laneData?.cookieCount ?? 0} cookie</span>
                      <span>{laneData?.openTabCount ?? 0} tab mở</span>
                      {laneData?.attentionRequired && (
                        <span className="acc-lane-warn">
                          ⚠ {laneData.attentionRequired === 'verify' ? 'Xác minh' : 'Login'}
                        </span>
                      )}
                    </div>
                    <div className="acc-lane-actions">
                      <button
                        type="button"
                        className="btn btn-xs btn-shopee"
                        disabled={!sidecarConnected || Boolean(laneBusyMap ? laneBusyMap[lane] : isLaneBusy)}
                        onClick={() => handleOpenBrowser(lane)}
                      >
                        Mở
                      </button>
                      <button
                        type="button"
                        className="btn btn-xs btn-ghost"
                        disabled={
                          !sidecarConnected || isProfileBusy || clearingCookiesKey !== null
                        }
                        onClick={() => void handleClearCookies(lane)}
                      >
                        {clearingCookiesKey === lane ? 'Đang xoá…' : 'Xoá cookie'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="row-wrap" style={{ gap: 6, paddingTop: 4 }}>
              <button
                type="button"
                className="btn btn-xs"
                disabled={!sidecarConnected || loadingSession}
                onClick={() => void loadSessionInfo(selectedProfile.id)}
              >
                {loadingSession ? 'Đang kiểm…' : 'Làm mới Cookie'}
              </button>
              <button
                type="button"
                className="btn btn-xs btn-danger"
                disabled={!sidecarConnected || isProfileBusy || clearingCookiesKey !== null}
                onClick={() => void handleClearCookies(undefined)}
              >
                {clearingCookiesKey === 'all' ? 'Đang xoá…' : 'Xoá toàn bộ cookie'}
              </button>
            </div>
          </section>

          {/* Card 3: PROXY & GHI CHÚ */}
          <section className="card">
            <div className="card-title">PROXY &amp; GHI CHÚ</div>
            <div className="field">
              <label>Proxy URL (tuỳ chọn)</label>
              <input
                className="input mono"
                value={editProxyUrl}
                onChange={(e) => {
                  setEditProxyUrl(e.target.value);
                  setProfileDirty(true);
                }}
                placeholder="Để trống = đi IP trực tiếp"
              />
              <span
                className={`acc-proxy-preview ${
                  editProxyPreview.valid ? 'is-valid' : 'is-invalid'
                }`}
              >
                {editProxyPreview.summary}
              </span>
            </div>
            <div className="field">
              <label>Ghi chú</label>
              <textarea
                className="textarea"
                value={editNotes}
                onChange={(e) => {
                  setEditNotes(e.target.value);
                  setProfileDirty(true);
                }}
              />
            </div>
          </section>

          {/* Card 5: ĐỊA CHỈ LẤY HÀNG & PHIẾU GIAO PDF */}
          <section className="card">
            <div className="card-title-row">
              <span className="card-title">ĐỊA CHỈ LẤY HÀNG &amp; PHIẾU GIAO PDF</span>
              {loadingOrders && <span className="shop-sub">Đang tải…</span>}
            </div>

            <div className="field">
              <label>Tỉnh lấy hàng</label>
              <select
                className="select"
                disabled={loadingOrders}
                value={editPickupProvince}
                onChange={(e) => {
                  setEditPickupProvince(e.target.value);
                  setOrdersDirty(true);
                }}
              >
                {PICKUP_PROVINCE_PRESETS.map((preset) => (
                  <option key={preset} value={preset}>
                    {preset}
                  </option>
                ))}
              </select>
              {editProvinceUnconfigured && (
                <span className="shop-sub" style={{ color: 'var(--fg-warn)' }}>
                  Chưa lưu tỉnh lấy hàng trong DB — mặc định chọn {DEFAULT_PICKUP_PROVINCE}, bấm Lưu thay đổi để xác nhận.
                </span>
              )}
            </div>

            <div className="field">
              <label>Thư mục lưu phiếu PDF</label>
              <div className="ord-settings-dir-row">
                <input
                  className="input mono"
                  disabled={loadingOrders}
                  value={editInvoiceDir}
                  onChange={(e) => {
                    setEditInvoiceDir(e.target.value);
                    setOrdersDirty(true);
                  }}
                  placeholder="Chọn thư mục lưu file phiếu giao PDF…"
                />
                <button
                  type="button"
                  className="btn btn-xs"
                  disabled={loadingOrders}
                  onClick={() => void handlePickInvoiceDir('edit')}
                >
                  Chọn thư mục
                </button>
                <button
                  type="button"
                  className="btn btn-xs"
                  disabled={!editInvoiceDir.trim()}
                  onClick={() => void handleOpenInvoiceDir(editInvoiceDir)}
                >
                  Mở
                </button>
              </div>
            </div>

            <div className="ord-settings-checks">
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={editAutoPrepare}
                  disabled={loadingOrders}
                  onChange={(e) => {
                    setEditAutoPrepare(e.target.checked);
                    setOrdersDirty(true);
                  }}
                />
                <span>Mặc định bật Chuẩn bị hàng</span>
              </label>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={editAutoRedownload}
                  disabled={loadingOrders}
                  onChange={(e) => {
                    setEditAutoRedownload(e.target.checked);
                    setOrdersDirty(true);
                  }}
                />
                <span>Mặc định bật Tự tải lại phiếu thiếu</span>
              </label>
            </div>
          </section>

          {/* Card 6: THÔNG TIN HỆ THỐNG & TỔNG QUAN */}
          <section className="card">
            <div className="card-title">THÔNG TIN HỆ THỐNG &amp; TỔNG QUAN</div>
            <div className="acc-sys-grid">
              <div className="acc-sys-item">
                <span className="acc-sys-label">Ngày tạo</span>
                <span className="mono">{formatAccountTimestamp(selectedProfile.createdAt)}</span>
              </div>
              <div className="acc-sys-item">
                <span className="acc-sys-label">Cập nhật gần nhất</span>
                <span className="mono">{formatAccountTimestamp(selectedProfile.updatedAt)}</span>
              </div>
              <div className="acc-sys-item">
                <span className="acc-sys-label">Partition gốc</span>
                <span className="mono">{selectedProfile.partitionKey}</span>
              </div>
              <div className="acc-sys-item">
                <span className="acc-sys-label">Số shop đã lưu</span>
                <span>{shops.length} shop</span>
              </div>
              <div className="acc-sys-item">
                <span className="acc-sys-label">Lịch tự động Marketing</span>
                <span>
                  {mktSummary
                    ? `Flash ${mktSummary.flashBat ? 'Bật' : 'Tắt'} · KM ${mktSummary.tuDong ? 'Bật' : 'Tắt'} · Combo ${mktSummary.comboBat ? 'Bật' : 'Tắt'}`
                    : '—'}
                </span>
              </div>
            </div>

            <div className="acc-pinned-row">
              <div style={{ flex: 1, minWidth: 0 }}>
                <span className="acc-sys-label">Shop đã ghim: </span>
                <span
                  className={
                    selectedProfile.loginType === 'direct' && pinnedShopsInfo.abnormal
                      ? 'acc-pinned-abnormal'
                      : 'mono'
                  }
                >
                  {selectedProfile.loginType === 'direct'
                    ? pinnedShopsInfo.text
                    : shops.length === 0
                      ? '(chưa có)'
                      : `${shops.length} shop`}
                </span>
              </div>
              <button
                type="button"
                className="btn btn-xs btn-danger"
                disabled={
                  !sidecarConnected || isProfileBusy || forgettingShops || shops.length === 0
                }
                onClick={() => void handleForgetPinnedShops()}
              >
                {forgettingShops ? 'Đang xoá…' : 'Quên shop đã ghim'}
              </button>
            </div>
          </section>

          <div className="acc-info-savebar">
            <div className="row-wrap" style={{ alignItems: 'center', gap: 8 }}>
              {isDirty ? (
                <span className="acc-dirty-pill">● Có thay đổi chưa lưu</span>
              ) : (
                <span className="shop-sub">Đã đồng bộ với dữ liệu đã lưu</span>
              )}
            </div>
            <div className="row" style={{ gap: 6 }}>
              <button
                type="button"
                className="btn btn-xs"
                disabled={!isDirty || savingAll}
                onClick={handleCancelChanges}
              >
                Huỷ
              </button>
              <button
                type="submit"
                className="btn btn-xs btn-primary"
                disabled={
                  !sidecarConnected ||
                  savingAll ||
                  (profileDirty && !editProxyPreview.valid) ||
                  !isDirty
                }
              >
                {savingAll ? 'Đang lưu…' : 'Lưu thay đổi'}
              </button>
            </div>
          </div>
        </form>
      )}

      {/* Sub-tab 2: Shops (N) */}
      {subTab === 'shops' && (
        <div className="acc-info-sections">
          <section className="card">
            <div className="row-wrap" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
              <div className="row-wrap" style={{ alignItems: 'center', gap: 6 }}>
                <label className="acc-inline-date">
                  <span>Ngày:</span>
                  <input
                    type="date"
                    className="input"
                    value={viewingDayKey}
                    onChange={(e) => {
                      if (e.target.value) setViewingDayKey(e.target.value);
                    }}
                  />
                </label>
                {viewingDayKey !== todayRef.current && (
                  <button
                    type="button"
                    className="btn btn-xs"
                    onClick={() => setViewingDayKey(todayRef.current)}
                  >
                    Hôm nay
                  </button>
                )}
                <span
                  className={`acc-source-badge ${
                    preparedData?.usedHub ? 'is-hub' : 'is-local'
                  }`}
                >
                  {loadingPrepared && !preparedData
                    ? 'Đang tải…'
                    : preparedData?.usedHub
                      ? 'Số toàn hệ thống (Hub)'
                      : 'Số cục bộ trên máy này'}
                </span>
              </div>
              <div className="row-wrap" style={{ gap: 5 }}>
                <button
                  type="button"
                  className="btn btn-xs btn-primary"
                  disabled={!sidecarConnected || Boolean(laneBusyMap ? laneBusyMap.xem : isLaneBusy) || readingShops}
                  onClick={() => void handleReadShopList()}
                >
                  {readingShops ? 'Đang đọc…' : 'Đọc DS Shop'}
                </button>
                <button
                  type="button"
                  className="btn btn-xs"
                  disabled={!sidecarConnected}
                  onClick={() => setManualShopOpen((o) => !o)}
                >
                  {manualShopOpen ? 'Đóng form' : '+ Thêm shop thủ công'}
                </button>
                <button
                  type="button"
                  className="btn btn-xs"
                  disabled={!sidecarConnected || loadingPrepared}
                  onClick={() => void loadShopsData(selectedProfile.id, viewingDayKey)}
                >
                  Làm mới
                </button>
              </div>
            </div>

            {manualShopOpen && (
              <form className="acc-manual-shop-form" onSubmit={(e) => void handleAddManualShop(e)}>
                <div className="mkt-cfg-grid-3">
                  <div className="field">
                    <label>Shop login / Row key *</label>
                    <input
                      className="input mono"
                      required
                      value={manualShopLogin}
                      onChange={(e) => setManualShopLogin(e.target.value)}
                      placeholder="VD: myshop_vn"
                    />
                  </div>
                  <div className="field">
                    <label>Tên hiển thị</label>
                    <input
                      className="input"
                      value={manualShopName}
                      onChange={(e) => setManualShopName(e.target.value)}
                      placeholder="VD: Shop Thời Trang"
                    />
                  </div>
                  <div className="field">
                    <label>Shop ID (tuỳ chọn)</label>
                    <input
                      className="input mono"
                      value={manualShopId}
                      onChange={(e) => setManualShopId(e.target.value)}
                      placeholder="VD: 12345678"
                    />
                  </div>
                </div>
                <div className="row" style={{ justifyContent: 'flex-end', gap: 6 }}>
                  <button
                    type="button"
                    className="btn btn-xs"
                    onClick={() => setManualShopOpen(false)}
                  >
                    Đóng
                  </button>
                  <button
                    type="submit"
                    className="btn btn-xs btn-primary"
                    disabled={!sidecarConnected || manualShopBusy}
                  >
                    {manualShopBusy ? 'Đang lưu…' : 'Lưu shop'}
                  </button>
                </div>
              </form>
            )}

            <div className="acc-shops-kpi-bar">
              <div className="acc-kpi-item is-primary">
                <span className="acc-kpi-label">Tổng đã chuẩn bị hàng ({viewingDayKey})</span>
                <strong className="acc-kpi-val">
                  {preparedData?.totalPrepared ?? 0} đơn
                </strong>
              </div>
              <div className="acc-kpi-item">
                <span className="acc-kpi-label">Shop</span>
                <strong className="acc-kpi-val">{shops.length}</strong>
              </div>
              <div className="acc-kpi-item is-ok">
                <span className="acc-kpi-label">Live</span>
                <strong className="acc-kpi-val">{shopTotals.live}</strong>
              </div>
              <div className="acc-kpi-item">
                <span className="acc-kpi-label">Nháp</span>
                <strong className="acc-kpi-val">{shopTotals.draft}</strong>
              </div>
              <div className="acc-kpi-item is-danger">
                <span className="acc-kpi-label">Vi phạm</span>
                <strong className="acc-kpi-val">{shopTotals.violation}</strong>
              </div>
            </div>
          </section>

          {pickupAlerts.length > 0 && (
            <div className="acc-alert-list">
              {pickupAlerts.map((alert) => (
                <div
                  key={`${alert.profileId}-${alert.shopLogin}`}
                  className="acc-alert-banner"
                  role="alert"
                >
                  <div className="acc-alert-text">
                    <strong>✕ Cảnh báo địa chỉ lấy hàng:</strong>{' '}
                    <span className="mono">{alert.shopLogin}</span>
                    {alert.province ? ` — Tỉnh yêu cầu: ${alert.province}` : ''}
                    <span className="shop-sub" style={{ marginLeft: 6 }}>
                      ({formatAccountTimestamp(alert.createdAt)})
                    </span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-xs"
                    disabled={dismissingAlertLogin === alert.shopLogin}
                    onClick={() => void handleDismissPickupAlert(alert.shopLogin)}
                  >
                    {dismissingAlertLogin === alert.shopLogin ? 'Đang đóng…' : 'Đóng'}
                  </button>
                </div>
              ))}
            </div>
          )}

          <section className="card" style={{ padding: 0, overflow: 'hidden' }}>
            <div className="table-wrap" style={{ maxHeight: 440 }}>
              <table className="data-table acc-shops-table">
                <thead>
                  <tr>
                    <th style={{ width: 64, textAlign: 'center' }}>Địa chỉ</th>
                    <th>Tên shop</th>
                    <th>Sản phẩm</th>
                    <th style={{ textAlign: 'right' }}>Chuẩn bị hàng</th>
                    <th>Marketing ({viewingDayKey.slice(5)})</th>
                    <th style={{ width: 132 }}>Thao tác</th>
                  </tr>
                </thead>
                <tbody>
                  {(preparedData?.rows ?? []).length === 0 ? (
                    <tr>
                      <td colSpan={6} style={{ textAlign: 'center', padding: 18 }} className="muted">
                        {loadingPrepared && !preparedData ? (
                          'Đang tải danh sách shop…'
                        ) : (
                          <>
                            Chưa có shop nào. Bấm <strong>Đọc DS Shop</strong> hoặc{' '}
                            <strong>+ Thêm shop thủ công</strong>.
                          </>
                        )}
                      </td>
                    </tr>
                  ) : (
                    (preparedData?.rows ?? []).map((row) => {
                      const mktRow =
                        mktByShopKey.get((row.shopLogin ?? '').trim().toLowerCase()) ??
                        mktByShopKey.get((row.rowKey ?? '').trim().toLowerCase()) ??
                        (row.shopId ? mktByShopKey.get(String(row.shopId)) : undefined) ??
                        null;
                      const mktChips = [
                        summarizeMktCell('FS', mktRow?.flash ?? null),
                        summarizeMktCell('KM', mktRow?.km ?? null),
                        summarizeMktCell('CB', mktRow?.combo ?? null)
                      ].filter((x): x is NonNullable<typeof x> => x !== null);

                      return (
                        <tr key={`${row.discoveredShopId ?? 'local'}-${row.rowKey}`}>
                          <td style={{ textAlign: 'center' }}>
                            {row.hasAddressAlert ? (
                              <span
                                className="acc-addr-err"
                                title="Shop có cảnh báo sai địa chỉ lấy hàng"
                              >
                                ✕
                              </span>
                            ) : (
                              <span className="muted">—</span>
                            )}
                          </td>
                          <td>
                            <div style={{ fontWeight: 600 }}>
                              {row.shopName || row.shopLogin || row.rowKey}
                            </div>
                            <div className="shop-sub mono">
                              {row.shopLogin || row.rowKey}
                              {row.shopId ? ` · id ${row.shopId}` : ''}
                            </div>
                          </td>
                          <td className="mono" style={{ fontSize: 11 }}>
                            <div>
                              <span style={{ color: 'var(--fg-success)' }}>L:{row.liveCount}</span>{' '}
                              <span className="muted">N:{row.draftCount}</span>{' '}
                              <span
                                style={{
                                  color: row.violationCount > 0 ? 'var(--fg-danger)' : undefined
                                }}
                              >
                                VP:{row.violationCount}
                              </span>{' '}
                              <span className="muted">D:{row.reviewingCount}</span>
                            </div>
                            {row.lastSyncAt && (
                              <div className="shop-sub">
                                Sync: {formatAccountTimestamp(row.lastSyncAt)}
                              </div>
                            )}
                          </td>
                          <td style={{ textAlign: 'right' }} className="mono">
                            <strong>{row.preparedCount}</strong> đơn
                          </td>
                          <td>
                            {mktChips.length === 0 ? (
                              <span className="muted">—</span>
                            ) : (
                              <div className="acc-mkt-chips">
                                {mktChips.map((chip) => (
                                  <span
                                    key={chip.text}
                                    className={`acc-mkt-chip is-${chip.tone}`}
                                    title={chip.title}
                                  >
                                    {chip.text}
                                  </span>
                                ))}
                              </div>
                            )}
                          </td>
                          <td>
                            <div className="row" style={{ gap: 4 }}>
                              <button
                                type="button"
                                className="btn btn-xs"
                                disabled={
                                  !sidecarConnected ||
                                  Boolean(laneBusyMap ? laneBusyMap.xem : isLaneBusy) ||
                                  row.discoveredShopId === null
                                }
                                title={
                                  row.discoveredShopId === null
                                    ? 'Shop chưa có trong danh sách đã ghim'
                                    : 'Mở shop trên trình duyệt'
                                }
                                onClick={() => handleOpenShopInBrowser(row.rowKey)}
                              >
                                Mở shop
                              </button>
                              <button
                                type="button"
                                className="btn btn-xs btn-danger"
                                disabled={
                                  !sidecarConnected ||
                                  isProfileBusy ||
                                  row.discoveredShopId === null ||
                                  deletingShopId === row.discoveredShopId
                                }
                                title={
                                  row.discoveredShopId === null
                                    ? 'Chỉ gỡ được shop đã ghim'
                                    : 'Gỡ shop khỏi tài khoản'
                                }
                                onClick={() =>
                                  row.discoveredShopId !== null &&
                                  void handleDeleteShop(
                                    row.discoveredShopId,
                                    row.shopName || row.shopLogin || row.rowKey
                                  )
                                }
                              >
                                Gỡ
                              </button>
                            </div>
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
      )}

      {/* Sub-tab 3: Cấu hình Marketing (embedded) */}
      {subTab === 'marketing' && (
        <div className="acc-info-sections">
          <AccountConfigView
            mode="edit"
            profile={selectedProfile}
            initialSection="marketing"
            embeddedSectionOnly={true}
            returnModuleLabel="Thông tin tài khoản"
            activeLane="marketing"
            sidecarConnected={sidecarConnected}
            isProfileBusyAnyModule={isProfileBusy}
            isMarketingRunBlocked={isMarketingRunBlocked}
            isLaneBusy={Boolean(laneBusyMap ? laneBusyMap.marketing : isLaneBusy)}
            onClose={() => setSubTab('info')}
            onProfileSaved={onProfileSaved}
            onProfileDeleted={onProfileDeleted}
            onAccountSettingsChanged={(scope) => {
              if (!scope || scope === 'marketing' || scope === 'all') {
                void loadMktSummary(selectedProfile.id);
              }
              onAccountSettingsChanged(scope);
            }}
            onStartMarketingSingleRun={onStartMarketingSingleRun}
            onError={onError}
          />
        </div>
      )}

      {/* Sub-tab 4: Nhật ký (N) */}
      {subTab === 'logs' && (
        <div className="acc-dark-log">
          <div className="acc-dark-log-header">
            <strong className="acc-dark-log-title">
              Nhật ký — {selectedProfile.name}
            </strong>
            <div className="row-wrap" style={{ gap: 6, alignItems: 'center' }}>
              <div className="split-toggle" role="group" aria-label="Phạm vi nhật ký">
                <button
                  type="button"
                  className={`split-btn ${onlyThisAccountLogs ? 'active' : ''}`}
                  onClick={() => setOnlyThisAccountLogs(true)}
                >
                  Chỉ tài khoản này
                </button>
                <button
                  type="button"
                  className={`split-btn ${!onlyThisAccountLogs ? 'active' : ''}`}
                  onClick={() => setOnlyThisAccountLogs(false)}
                >
                  Tất cả nhật ký
                </button>
              </div>
              <select
                className="select acc-dark-log-select"
                value={logLevelFilter}
                onChange={(e) => setLogLevelFilter(e.target.value as 'all' | LogLevel)}
              >
                <option value="all">Tất cả mức</option>
                <option value="info">info</option>
                <option value="success">success</option>
                <option value="warn">warn</option>
                <option value="error">error</option>
              </select>
              <button
                type="button"
                className="btn btn-xs acc-dark-log-btn"
                onClick={() => void handleCopyLogs()}
              >
                {copiedLogs ? 'Đã copy ✓' : 'Copy'}
              </button>
              <button
                type="button"
                className="btn btn-xs acc-dark-log-btn"
                onClick={handleClearAccountLogs}
              >
                Xoá
              </button>
            </div>
          </div>
          <div className="acc-dark-log-body">
            {accountLogs.length === 0 ? (
              <div className="acc-dark-log-empty">
                {onlyThisAccountLogs
                  ? `Chưa có nhật ký nào nhắc tới "${selectedProfile.name}" hoặc các shop của tài khoản này.`
                  : 'Chưa có nhật ký nào.'}
              </div>
            ) : (
              accountLogs.map((l) => (
                <div key={l.id} className={`log-line log-${l.level}`}>
                  <span className="log-ts">{formatLogTime(l.ts)}</span>
                  <span className="log-src">[{l.source}]</span>
                  <span className="log-msg">{l.message}</span>
                </div>
              ))
            )}
            <div ref={logEndRef} />
          </div>
        </div>
      )}
    </div>
  );
}
