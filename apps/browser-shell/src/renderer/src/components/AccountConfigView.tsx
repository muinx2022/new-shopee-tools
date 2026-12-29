import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_PICKUP_PROVINCE,
  DEFAULT_UPDATER_GITHUB_REPO,
  isAllowedPickupProvince,
  PICKUP_PROVINCE_PRESETS,
  validateOrdersGsheetWebAppUrl,
  validateOrdersWebhookUrl,
  type AppUpdateConfigDto,
  type AppUpdateStatusDto,
  type BrowserProfileDto,
  type HubConfigDto,
  type HubTestResultDto,
  type LoginType,
  type MktConfigDto,
  type MktProgramKind,
  type MktResetProgressInput,
  type ProfileLane,
  type SaveAppUpdateConfigInput,
  type SidecarPingResultDto
} from '@new-shopee-tools/shared-contracts';
import { previewProxyInput } from '../account-info/account-info-utils';
import { formatOrdersDateTime } from '../orders/types';
import {
  computeTomorrowDayKey,
  configDtoToDraft,
  draftToSaveConfigInput,
  formatComboNamePreview,
  formatDateTimeShort,
  formatKmNamePreview,
  kindToLoai,
  MKT_DAILY_CAP,
  MKT_TEN_COMBO_MAX,
  MKT_TEN_KM_MAX,
  parseDateInputLocal,
  validateMktConfigDraft,
  validateMktProgramDraft,
  type MktConfigFormDraft,
  type MktOptionalRunFields
} from '../marketing/types';

export type AccountConfigSection = 'all' | 'profile' | 'orders' | 'marketing' | 'hub';

export interface AccountConfigHubSectionProps {
  hubConfig: HubConfigDto;
  hubTokenInput: string;
  hubTestResult: HubTestResultDto | null;
  hubBusy: boolean;
  hubNotice?: { level: 'ok' | 'warn'; text: string } | null;
  sidecarInfo: SidecarPingResultDto | null;
  sidecarLastError: string | null;
  onHubConfigChange: (updater: (prev: HubConfigDto) => HubConfigDto) => void;
  onHubTokenInputChange: (val: string) => void;
  onSaveHub: (e: React.FormEvent) => Promise<void> | void;
  onTestHub: () => Promise<void> | void;
  updaterStatus?: AppUpdateStatusDto | null;
  updaterConfig?: AppUpdateConfigDto | null;
  updaterBusy?: boolean;
  updaterNotice?: { level: 'ok' | 'warn'; text: string } | null;
  onCheckUpdates?: () => Promise<void> | void;
  onDownloadUpdate?: () => Promise<void> | void;
  onInstallAndRestart?: () => Promise<void> | void;
  onSaveUpdaterConfig?: (input: SaveAppUpdateConfigInput) => Promise<void> | void;
}

interface AccountConfigViewProps {
  mode: 'create' | 'edit';
  profile: BrowserProfileDto | null;
  initialSection?: AccountConfigSection;
  embeddedSectionOnly?: boolean;
  returnModuleLabel?: string | null;
  onSectionChange?: (section: AccountConfigSection) => void;
  hubSection?: AccountConfigHubSectionProps;
  activeLane: ProfileLane;
  sidecarConnected: boolean;
  isProfileBusyAnyModule: boolean;
  isMarketingRunBlocked?: boolean;
  isLaneBusy: boolean;
  onClose: () => void;
  onProfileSaved: (saved: BrowserProfileDto, wasCreate: boolean) => Promise<void> | void;
  onProfileDeleted: (deletedId: number) => Promise<void> | void;
  ordersConfigVersion?: number;
  onAccountSettingsChanged: (scope?: 'orders' | 'marketing' | 'all') => void;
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
  xem: 'SP',
  orders: 'Đơn',
  marketing: 'MKT',
  harvest: 'Scrape'
};

const EMPTY_MKT_RUN_FIELDS: MktOptionalRunFields = {
  customTenKm: '',
  customTenCombo: '',
  customNgayBatDau: ''
};

export function AccountConfigView({
  mode,
  profile,
  initialSection = 'all',
  embeddedSectionOnly = false,
  returnModuleLabel = null,
  onSectionChange,
  hubSection,
  activeLane,
  sidecarConnected,
  isProfileBusyAnyModule,
  isMarketingRunBlocked = false,
  isLaneBusy,
  onClose,
  onProfileSaved,
  onProfileDeleted,
  ordersConfigVersion,
  onAccountSettingsChanged,
  onStartMarketingSingleRun,
  onError
}: AccountConfigViewProps): React.ReactElement {
  const api = window.shopeeApp;
  const laneLabel = LANE_LABEL[activeLane];

  const latestModeRef = useRef(mode);
  const latestProfileIdRef = useRef<number | null>(profile?.id ?? null);
  latestModeRef.current = mode;
  latestProfileIdRef.current = profile?.id ?? null;
  const viewEpochRef = useRef(0);
  const saveProfileReqRef = useRef(0);
  const deleteProfileReqRef = useRef(0);
  const justCreatedNoticeRef = useRef<{ id: number; text: string } | null>(null);
  const selfOrdersVersionBumpRef = useRef(false);
  const prevOrdersConfigVersionRef = useRef(ordersConfigVersion ?? 0);

  const notifyOrdersSettingsChanged = useCallback(() => {
    if (!onAccountSettingsChanged) return;
    selfOrdersVersionBumpRef.current = true;
    onAccountSettingsChanged('orders');
  }, [onAccountSettingsChanged]);

  const [section, setSection] = useState<AccountConfigSection>(
    mode === 'create' ? 'profile' : initialSection
  );

  // --- Updater local form draft ---
  const [updRepoInput, setUpdRepoInput] = useState<string>(
    hubSection?.updaterConfig?.githubRepo ?? DEFAULT_UPDATER_GITHUB_REPO
  );
  const [updAutoCheck, setUpdAutoCheck] = useState<boolean>(
    hubSection?.updaterConfig?.autoCheck ?? true
  );
  const [updAutoDownload, setUpdAutoDownload] = useState<boolean>(
    hubSection?.updaterConfig?.autoDownload ?? true
  );

  useEffect(() => {
    if (!hubSection?.updaterConfig) return;
    setUpdRepoInput(hubSection.updaterConfig.githubRepo);
    setUpdAutoCheck(hubSection.updaterConfig.autoCheck);
    setUpdAutoDownload(hubSection.updaterConfig.autoDownload);
  }, [
    hubSection?.updaterConfig?.githubRepo,
    hubSection?.updaterConfig?.autoCheck,
    hubSection?.updaterConfig?.autoDownload
  ]);

  useEffect(() => {
    setSection(mode === 'create' ? 'profile' : initialSection);
  }, [mode, initialSection]);

  // --- Section 1: Profile & Proxy ---
  const [name, setName] = useState('');
  const [loginType, setLoginType] = useState<LoginType>('subaccount');
  const [subaccountUser, setSubaccountUser] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [phone, setPhone] = useState('');
  const [verifyEmail, setVerifyEmail] = useState('');
  const [verifyEmailPassword, setVerifyEmailPassword] = useState('');
  const [showVerifyEmailPassword, setShowVerifyEmailPassword] = useState(false);
  const [proxyUrl, setProxyUrl] = useState('');
  const [notes, setNotes] = useState('');
  const [savingProfile, setSavingProfile] = useState(false);
  const [deletingProfile, setDeletingProfile] = useState(false);
  const [profileNotice, setProfileNotice] = useState<{
    level: 'ok' | 'warn';
    text: string;
  } | null>(null);

  // Invalidate any in-flight async handlers on actual unmount only
  useEffect(() => {
    return () => {
      viewEpochRef.current += 1;
      notifyReqRef.current += 1;
      gsheetReqRef.current += 1;
    };
  }, []);

  // Reset transient notices & in-flight flags only when switching mode or account
  useEffect(() => {
    viewEpochRef.current += 1;
    if (mode === 'edit' && profile && justCreatedNoticeRef.current?.id === profile.id) {
      setProfileNotice({ level: 'ok', text: justCreatedNoticeRef.current.text });
      justCreatedNoticeRef.current = null;
    } else {
      justCreatedNoticeRef.current = null;
      setProfileNotice(null);
    }
    setSavingProfile(false);
    setDeletingProfile(false);
    setShowPassword(false);
    setShowVerifyEmailPassword(false);
    setSavingOrders(false);
    setMktBusyAction(null);
    setMktRunFields(EMPTY_MKT_RUN_FIELDS);
  }, [mode, profile?.id]);

  // Clear profile action busy flags when sidecar disconnects
  useEffect(() => {
    if (!sidecarConnected) {
      viewEpochRef.current += 1;
      setSavingProfile(false);
      setDeletingProfile(false);
    }
  }, [sidecarConnected]);

  // Sync profile form fields when profile changes or is updated
  useEffect(() => {
    if (mode === 'edit' && profile) {
      setName(profile.name);
      setLoginType(profile.loginType);
      setSubaccountUser(profile.subaccountUser ?? '');
      setPassword(profile.password ?? '');
      setPhone(profile.phone ?? '');
      setVerifyEmail(profile.verifyEmail ?? '');
      setVerifyEmailPassword(profile.verifyEmailPassword ?? '');
      setProxyUrl(profile.proxyUrl ?? '');
      setNotes(profile.notes ?? '');
    } else {
      setName('');
      setLoginType('subaccount');
      setSubaccountUser('');
      setPassword('');
      setPhone('');
      setVerifyEmail('');
      setVerifyEmailPassword('');
      setProxyUrl('');
      setNotes('');
    }
  }, [mode, profile?.id, profile?.updatedAt]);

  // --- Section 2: Orders settings ---
  const [pickupProvince, setPickupProvince] = useState<string>(DEFAULT_PICKUP_PROVINCE);
  const [provinceUnconfiguredInDb, setProvinceUnconfiguredInDb] = useState(false);
  const [invoiceDir, setInvoiceDir] = useState('');
  const [autoPrepare, setAutoPrepare] = useState(false);
  const [autoRedownloadMissingSlips, setAutoRedownloadMissingSlips] = useState(false);
  const [loadingOrders, setLoadingOrders] = useState(false);
  const [savingOrders, setSavingOrders] = useState(false);
  const [ordersNotice, setOrdersNotice] = useState<{
    level: 'ok' | 'warn';
    text: string;
  } | null>(null);
  const ordersReqRef = useRef(0);

  useEffect(() => {
    if (mode !== 'edit' || !profile || !sidecarConnected) {
      ordersReqRef.current += 1;
      setLoadingOrders(false);
      setSavingOrders(false);
      setPickupProvince(DEFAULT_PICKUP_PROVINCE);
      setProvinceUnconfiguredInDb(false);
      setInvoiceDir('');
      setAutoPrepare(false);
      setAutoRedownloadMissingSlips(false);
      setOrdersNotice(null);
      return;
    }
    const reqProfileId = profile.id;
    const reqId = ++ordersReqRef.current;
    setLoadingOrders(true);
    setOrdersNotice(null);
    void api.orders
      .getProfileSettings(reqProfileId)
      .then((s) => {
        if (ordersReqRef.current !== reqId || latestProfileIdRef.current !== reqProfileId) return;
        if (isAllowedPickupProvince(s.pickupProvince)) {
          setPickupProvince(s.pickupProvince.trim());
          setProvinceUnconfiguredInDb(false);
        } else {
          setPickupProvince(DEFAULT_PICKUP_PROVINCE);
          setProvinceUnconfiguredInDb(true);
        }
        setInvoiceDir(s.invoiceDir ?? '');
        setAutoPrepare(Boolean(s.autoPrepare));
        setAutoRedownloadMissingSlips(Boolean(s.autoRedownloadMissingSlips));
      })
      .catch((err) => {
        if (ordersReqRef.current !== reqId || latestProfileIdRef.current !== reqProfileId) return;
        setOrdersNotice({
          level: 'warn',
          text: `Không tải được cấu hình Check đơn: ${err instanceof Error ? err.message : String(err)}`
        });
      })
      .finally(() => {
        if (ordersReqRef.current === reqId) setLoadingOrders(false);
      });
  }, [api, mode, profile?.id, sidecarConnected]);

  // --- Section 2 (Global): Slack / Notify Webhook & Google Sheet shared configs ---
  const [notifyLoiApp, setNotifyLoiApp] = useState('');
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
  const notifyReqRef = useRef(0);

  const [gsheetWebAppUrl, setGsheetWebAppUrl] = useState('');
  const [gsheetTabName, setGsheetTabName] = useState('');
  const [gsheetSheet2, setGsheetSheet2] = useState('');
  const [gsheetAutoTab, setGsheetAutoTab] = useState('');
  const [gsheetUpdatedAt, setGsheetUpdatedAt] = useState<string | null>(null);
  const [loadingGsheet, setLoadingGsheet] = useState(false);
  const [savingGsheet, setSavingGsheet] = useState(false);
  const [pullingGsheet, setPullingGsheet] = useState(false);
  const [gsheetNotice, setGsheetNotice] = useState<{
    level: 'ok' | 'warn' | 'info';
    text: string;
  } | null>(null);
  const gsheetReqRef = useRef(0);

  const applyNotifyConfigDto = useCallback(
    (cfg: {
      webhookLoiApp: string;
      webhookDonMoi: string;
      webhookDonTra: string;
      updatedAt: string | null;
    }) => {
      setNotifyLoiApp(cfg.webhookLoiApp ?? '');
      setNotifyDonMoi(cfg.webhookDonMoi ?? '');
      setNotifyDonTra(cfg.webhookDonTra ?? '');
      setNotifyUpdatedAt(cfg.updatedAt ?? null);
    },
    []
  );

  const applyGsheetConfigDto = useCallback(
    (cfg: {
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
    },
    []
  );

  const loadGlobalOrdersConfigs = useCallback(
    async (opts?: { silent?: boolean }) => {
      const nReqId = ++notifyReqRef.current;
      const gReqId = ++gsheetReqRef.current;
      const silent = Boolean(opts?.silent);
      if (!silent) {
        setLoadingNotify(true);
        setLoadingGsheet(true);
      }
      const [notifyRes, gsheetRes] = await Promise.allSettled([
        api.orders.getNotifyConfig(),
        api.orders.getGsheetConfig()
      ]);

      if (notifyReqRef.current === nReqId) {
        if (notifyRes.status === 'fulfilled') {
          applyNotifyConfigDto(notifyRes.value);
        } else if (!silent) {
          const err = notifyRes.reason;
          setNotifyNotice({
            level: 'warn',
            text: `Không tải được cấu hình Slack: ${err instanceof Error ? err.message : String(err)}`
          });
        }
        setLoadingNotify(false);
      }

      if (gsheetReqRef.current === gReqId) {
        if (gsheetRes.status === 'fulfilled') {
          applyGsheetConfigDto(gsheetRes.value);
        } else if (!silent) {
          const err = gsheetRes.reason;
          setGsheetNotice({
            level: 'warn',
            text: `Không tải được cấu hình GSheet: ${err instanceof Error ? err.message : String(err)}`
          });
        }
        setLoadingGsheet(false);
      }
    },
    [api, applyGsheetConfigDto, applyNotifyConfigDto]
  );

  useEffect(() => {
    if (mode !== 'edit' || embeddedSectionOnly || !sidecarConnected) {
      notifyReqRef.current += 1;
      gsheetReqRef.current += 1;
      setLoadingNotify(false);
      setSavingNotify(false);
      setTestingNotify(false);
      setLoadingGsheet(false);
      setSavingGsheet(false);
      setPullingGsheet(false);
      setNotifyNotice(null);
      setGsheetNotice(null);
      if (!sidecarConnected) {
        setNotifyLoiApp('');
        setNotifyDonMoi('');
        setNotifyDonTra('');
        setNotifyUpdatedAt(null);
        setGsheetWebAppUrl('');
        setGsheetTabName('');
        setGsheetSheet2('');
        setGsheetAutoTab('');
        setGsheetUpdatedAt(null);
      }
      return;
    }
    void loadGlobalOrdersConfigs();
  }, [mode, embeddedSectionOnly, sidecarConnected, loadGlobalOrdersConfigs]);

  useEffect(() => {
    const isSelfBump = selfOrdersVersionBumpRef.current;
    selfOrdersVersionBumpRef.current = false;
    const currentVer = ordersConfigVersion ?? 0;
    if (currentVer === prevOrdersConfigVersionRef.current) return;
    prevOrdersConfigVersionRef.current = currentVer;
    if (!sidecarConnected || !currentVer) return;
    if (isSelfBump) return;
    if (mode === 'edit' && !embeddedSectionOnly) {
      void loadGlobalOrdersConfigs({ silent: true });
    }
    if (mode === 'edit' && profile) {
      const reqProfileId = profile.id;
      const reqId = ++ordersReqRef.current;
      void api.orders
        .getProfileSettings(reqProfileId)
        .then((s) => {
          if (ordersReqRef.current !== reqId || latestProfileIdRef.current !== reqProfileId) return;
          if (isAllowedPickupProvince(s.pickupProvince)) {
            setPickupProvince(s.pickupProvince.trim());
            setProvinceUnconfiguredInDb(false);
          } else {
            setPickupProvince(DEFAULT_PICKUP_PROVINCE);
            setProvinceUnconfiguredInDb(true);
          }
          setInvoiceDir(s.invoiceDir ?? '');
          setAutoPrepare(Boolean(s.autoPrepare));
          setAutoRedownloadMissingSlips(Boolean(s.autoRedownloadMissingSlips));
        })
        .catch(() => undefined);
    }
  }, [
    ordersConfigVersion,
    sidecarConnected,
    mode,
    embeddedSectionOnly,
    profile?.id,
    api,
    loadGlobalOrdersConfigs
  ]);

  // --- Section 3: Marketing config ---
  const [mktConfig, setMktConfig] = useState<MktConfigDto | null>(null);
  const [mktDraft, setMktDraft] = useState<MktConfigFormDraft | null>(null);
  const [mktRunFields, setMktRunFields] = useState<MktOptionalRunFields>(EMPTY_MKT_RUN_FIELDS);
  const [mktDirty, setMktDirty] = useState(false);
  const [loadingMkt, setLoadingMkt] = useState(false);
  const [mktBusyAction, setMktBusyAction] = useState<string | null>(null);
  const [mktNotice, setMktNotice] = useState<{ level: 'ok' | 'warn'; text: string } | null>(null);
  const [mktActionErrors, setMktActionErrors] = useState<string[]>([]);
  const mktReqRef = useRef(0);

  useEffect(() => {
    if (mode !== 'edit' || !profile || !sidecarConnected) {
      mktReqRef.current += 1;
      setLoadingMkt(false);
      setMktBusyAction(null);
      setMktConfig(null);
      setMktDraft(null);
      setMktDirty(false);
      setMktNotice(null);
      setMktActionErrors([]);
      return;
    }
    const reqProfileId = profile.id;
    const reqId = ++mktReqRef.current;
    setLoadingMkt(true);
    setMktNotice(null);
    setMktActionErrors([]);
    void api.marketing
      .getConfig(reqProfileId)
      .then((cfg) => {
        if (mktReqRef.current !== reqId || latestProfileIdRef.current !== reqProfileId) return;
        setMktConfig(cfg);
        setMktDraft(configDtoToDraft(cfg));
        setMktDirty(false);
      })
      .catch((err) => {
        if (mktReqRef.current !== reqId || latestProfileIdRef.current !== reqProfileId) return;
        setMktConfig(null);
        setMktDraft(null);
        setMktNotice({
          level: 'warn',
          text: `Không tải được cấu hình Marketing: ${err instanceof Error ? err.message : String(err)}`
        });
      })
      .finally(() => {
        if (mktReqRef.current === reqId) setLoadingMkt(false);
      });
  }, [api, mode, profile?.id, sidecarConnected]);

  const updateMktDraft = <K extends keyof MktConfigFormDraft>(
    key: K,
    value: MktConfigFormDraft[K]
  ) => {
    setMktDraft((prev) => (prev ? { ...prev, [key]: value } : prev));
    setMktDirty(true);
    setMktNotice(null);
    setMktActionErrors([]);
  };

  const mktPersistentValidationErrors = useMemo(() => {
    if (!mktDraft) return [];
    return validateMktConfigDraft(mktDraft);
  }, [mktDraft]);

  const mktRunValidationErrors = useMemo(() => {
    if (!mktDraft) return [];
    return validateMktConfigDraft(mktDraft, mktRunFields);
  }, [mktDraft, mktRunFields]);

  const previewDate = useMemo(() => {
    const custom = parseDateInputLocal(mktRunFields.customNgayBatDau);
    if (custom) return custom;
    return parseDateInputLocal(computeTomorrowDayKey()) ?? new Date();
  }, [mktRunFields.customNgayBatDau]);

  const proxyPreview = useMemo(() => previewProxyInput(proxyUrl), [proxyUrl]);

  const kmPreview = useMemo(
    () => (mktDraft ? formatKmNamePreview(previewDate, mktDraft.gioBatDau) : ''),
    [previewDate, mktDraft?.gioBatDau]
  );
  const comboPreview = useMemo(() => formatComboNamePreview(previewDate), [previewDate]);

  // --- Handlers: Profile ---
  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) return;

    const startEpoch = viewEpochRef.current;
    const submittedMode = mode;
    const submittedProfileId = profile?.id ?? null;
    if (submittedMode === 'edit' && submittedProfileId === null) return;
    if (
      submittedMode === 'edit' &&
      profile &&
      profile.loginType !== loginType &&
      isProfileBusyAnyModule
    ) {
      const busyMsg = 'Dừng tác vụ đang chạy của tài khoản này trước khi đổi kiểu đăng nhập.';
      onError(busyMsg);
      setProfileNotice({ level: 'warn', text: busyMsg });
      return;
    }
    const reqId = ++saveProfileReqRef.current;

    setSavingProfile(true);
    setProfileNotice(null);
    onError(null);
    try {
      const rawSubaccount = subaccountUser.trim();
      const autoSubaccountUser =
        submittedMode === 'create' &&
        loginType === 'subaccount' &&
        !rawSubaccount &&
        /^[^\s:]+:[^\s:]+$/.test(trimmedName)
          ? trimmedName
          : rawSubaccount;

      const saved = await api.profiles.save({
        id: submittedMode === 'edit' ? submittedProfileId : null,
        name: trimmedName,
        lane: submittedMode === 'edit' && profile ? profile.lane : 'xem',
        loginType,
        subaccountUser: autoSubaccountUser || null,
        password,
        phone: phone.trim(),
        verifyEmail: verifyEmail.trim(),
        verifyEmailPassword,
        proxyUrl: proxyUrl.trim() || null,
        notes: notes.trim() || null
      });
      const stillSameView =
        viewEpochRef.current === startEpoch &&
        saveProfileReqRef.current === reqId &&
        latestModeRef.current === submittedMode &&
        latestProfileIdRef.current === submittedProfileId;
      const noticeText =
        submittedMode === 'create'
          ? `Đã tạo tài khoản "${saved.name}".`
          : 'Đã lưu thông tin hồ sơ.';
      if (stillSameView) {
        if (submittedMode === 'create') {
          justCreatedNoticeRef.current = { id: saved.id, text: noticeText };
        }
        setProfileNotice({
          level: 'ok',
          text: noticeText
        });
      }
      if (submittedMode === 'create') {
        await api.orders
          .saveProfileSettings({
            profileId: saved.id,
            pickupProvince: DEFAULT_PICKUP_PROVINCE,
            autoPrepare: false,
            autoRedownloadMissingSlips: true
          })
          .catch(() => undefined);
        notifyOrdersSettingsChanged();
      }
      await onProfileSaved(saved, submittedMode === 'create' && stillSameView);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const stillSameView =
        viewEpochRef.current === startEpoch &&
        saveProfileReqRef.current === reqId &&
        latestModeRef.current === submittedMode &&
        latestProfileIdRef.current === submittedProfileId;
      if (stillSameView) {
        onError(`Lưu hồ sơ thất bại: ${msg}`);
        setProfileNotice({ level: 'warn', text: `Lưu hồ sơ thất bại: ${msg}` });
      }
    } finally {
      if (
        viewEpochRef.current === startEpoch &&
        saveProfileReqRef.current === reqId &&
        latestModeRef.current === submittedMode &&
        latestProfileIdRef.current === submittedProfileId
      ) {
        setSavingProfile(false);
      }
    }
  };

  const handleDeleteProfile = async () => {
    if (!profile || isProfileBusyAnyModule) return;
    if (!window.confirm(`Xoá hồ sơ "${profile.name}" và toàn bộ shop liên quan trong SQLite?`)) {
      return;
    }
    const startEpoch = viewEpochRef.current;
    const reqProfileId = profile.id;
    const reqId = ++deleteProfileReqRef.current;
    setDeletingProfile(true);
    onError(null);
    try {
      await api.profiles.delete(reqProfileId);
      await onProfileDeleted(reqProfileId);
    } catch (err) {
      if (
        viewEpochRef.current === startEpoch &&
        deleteProfileReqRef.current === reqId &&
        latestProfileIdRef.current === reqProfileId
      ) {
        onError(`Xoá hồ sơ thất bại: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      if (
        viewEpochRef.current === startEpoch &&
        deleteProfileReqRef.current === reqId &&
        latestProfileIdRef.current === reqProfileId
      ) {
        setDeletingProfile(false);
      }
    }
  };

  const handleOpenLaneBrowser = () => {
    if (!profile) return;
    const startEpoch = viewEpochRef.current;
    const reqMode = mode;
    const reqProfileId = profile.id;
    onError(null);
    const op =
      profile.loginType === 'subaccount'
        ? api.browser.openSubaccount(reqProfileId, activeLane)
        : api.browser.openPortalShop(reqProfileId, activeLane);
    void op.catch((err) => {
      if (
        viewEpochRef.current === startEpoch &&
        latestModeRef.current === reqMode &&
        latestProfileIdRef.current === reqProfileId
      ) {
        onError(`Mở trình duyệt (${laneLabel}) thất bại: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  };

  // --- Handlers: Orders settings ---
  const handlePickInvoiceDir = async () => {
    if (!profile) return;
    const startEpoch = viewEpochRef.current;
    const reqMode = mode;
    const reqProfileId = profile.id;
    try {
      const res = await api.orders.pickInvoiceDir(invoiceDir.trim() || null);
      if (
        viewEpochRef.current !== startEpoch ||
        latestModeRef.current !== reqMode ||
        latestProfileIdRef.current !== reqProfileId
      ) {
        return;
      }
      if (!res.canceled && res.dirPath) {
        setInvoiceDir(res.dirPath);
        setOrdersNotice(null);
      }
    } catch (err) {
      if (
        viewEpochRef.current !== startEpoch ||
        latestModeRef.current !== reqMode ||
        latestProfileIdRef.current !== reqProfileId
      ) {
        return;
      }
      setOrdersNotice({
        level: 'warn',
        text: `Không chọn được thư mục: ${err instanceof Error ? err.message : String(err)}`
      });
    }
  };

  const handleOpenInvoiceDir = async () => {
    const trimmed = invoiceDir.trim();
    if (!trimmed) return;
    const startEpoch = viewEpochRef.current;
    const reqMode = mode;
    const reqProfileId = profile?.id ?? null;
    try {
      const res = await api.orders.openInvoiceDir(trimmed);
      if (
        viewEpochRef.current !== startEpoch ||
        latestModeRef.current !== reqMode ||
        latestProfileIdRef.current !== reqProfileId
      ) {
        return;
      }
      if (!res.ok) {
        setOrdersNotice({
          level: 'warn',
          text: `Không mở được thư mục phiếu: ${res.error || 'Lỗi không xác định'}`
        });
      }
    } catch (err) {
      if (
        viewEpochRef.current !== startEpoch ||
        latestModeRef.current !== reqMode ||
        latestProfileIdRef.current !== reqProfileId
      ) {
        return;
      }
      setOrdersNotice({
        level: 'warn',
        text: `Không mở được thư mục phiếu: ${err instanceof Error ? err.message : String(err)}`
      });
    }
  };

  const handleSaveOrdersSettings = async () => {
    if (!profile) return;
    const reqProfileId = profile.id;
    const reqId = ++ordersReqRef.current;
    setSavingOrders(true);
    setOrdersNotice(null);
    try {
      const res = await api.orders.saveProfileSettings({
        profileId: reqProfileId,
        pickupProvince: pickupProvince.trim() || null,
        invoiceDir: invoiceDir.trim() || null,
        autoPrepare,
        autoRedownloadMissingSlips
      });
      if (res.saved) {
        if (ordersReqRef.current === reqId && latestProfileIdRef.current === reqProfileId) {
          setPickupProvince(
            isAllowedPickupProvince(res.settings.pickupProvince)
              ? res.settings.pickupProvince.trim()
              : DEFAULT_PICKUP_PROVINCE
          );
          setProvinceUnconfiguredInDb(false);
          setInvoiceDir(res.settings.invoiceDir ?? '');
          setAutoPrepare(Boolean(res.settings.autoPrepare));
          setAutoRedownloadMissingSlips(Boolean(res.settings.autoRedownloadMissingSlips));
          setOrdersNotice({
            level: 'ok',
            text: 'Đã lưu cấu hình Check đơn cho tài khoản này.'
          });
        }
        notifyOrdersSettingsChanged();
      } else if (ordersReqRef.current === reqId && latestProfileIdRef.current === reqProfileId) {
        setOrdersNotice({
          level: 'warn',
          text: 'Không lưu được cấu hình Check đơn.'
        });
      }
    } catch (err) {
      if (ordersReqRef.current === reqId && latestProfileIdRef.current === reqProfileId) {
        setOrdersNotice({
          level: 'warn',
          text: `Lưu cấu hình Check đơn thất bại: ${err instanceof Error ? err.message : String(err)}`
        });
      }
    } finally {
      if (ordersReqRef.current === reqId && latestProfileIdRef.current === reqProfileId) {
        setSavingOrders(false);
      }
    }
  };

  // --- Handlers: Marketing config ---
  const handleSaveMkt = async () => {
    if (!profile || !mktDraft) return;
    const errs = validateMktConfigDraft(mktDraft);
    if (errs.length > 0) {
      setMktActionErrors(errs);
      return;
    }
    const reqProfileId = profile.id;
    const reqProfileName = profile.name;
    const reqId = ++mktReqRef.current;
    setMktBusyAction('save');
    setMktActionErrors([]);
    setMktNotice(null);
    onError(null);
    try {
      const saved = await api.marketing.saveConfig(draftToSaveConfigInput(reqProfileId, mktDraft));
      if (mktReqRef.current === reqId && latestProfileIdRef.current === reqProfileId) {
        setMktConfig(saved);
        setMktDraft(configDtoToDraft(saved));
        setMktDirty(false);
        setMktNotice({ level: 'ok', text: `Đã lưu cấu hình Marketing cho "${reqProfileName}".` });
      }
      onAccountSettingsChanged('marketing');
    } catch (err) {
      if (mktReqRef.current === reqId && latestProfileIdRef.current === reqProfileId) {
        const msg = err instanceof Error ? err.message : String(err);
        onError(`Lưu cấu hình Marketing thất bại: ${msg}`);
        setMktNotice({ level: 'warn', text: `Lưu cấu hình Marketing thất bại: ${msg}` });
      }
    } finally {
      if (mktReqRef.current === reqId && latestProfileIdRef.current === reqProfileId) {
        setMktBusyAction(null);
      }
    }
  };

  const handleResetMkt = async (input: MktResetProgressInput, label: string, confirmMsg: string) => {
    if (!profile) return;
    if (!window.confirm(confirmMsg)) return;
    const reqProfileId = profile.id;
    const reqId = ++mktReqRef.current;
    setMktBusyAction(`reset-${label}`);
    setMktNotice(null);
    onError(null);
    try {
      const res = await api.marketing.resetProgress(input);
      if (mktReqRef.current === reqId && latestProfileIdRef.current === reqProfileId) {
        setMktNotice({
          level: 'ok',
          text: `${label}: đã xoá ${res.deletedRows} dòng tiến độ.`
        });
      }
      const reloaded = await api.marketing.getConfig(reqProfileId).catch(() => null);
      if (reloaded && mktReqRef.current === reqId && latestProfileIdRef.current === reqProfileId) {
        setMktConfig(reloaded);
      }
      onAccountSettingsChanged('marketing');
    } catch (err) {
      if (mktReqRef.current === reqId && latestProfileIdRef.current === reqProfileId) {
        onError(`${label} thất bại: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      if (mktReqRef.current === reqId && latestProfileIdRef.current === reqProfileId) {
        setMktBusyAction(null);
      }
    }
  };

  const handleRunMktProgram = async (
    program: MktProgramKind,
    diagnosticMode: MktProgramKind | null = null
  ) => {
    if (!profile || !mktDraft || !onStartMarketingSingleRun) return;
    if (mktDirty) {
      const proceed = window.confirm(
        'Cấu hình có thay đổi chưa lưu. Vui lòng lưu trước khi chạy để dùng thông số mới — bấm OK để tiếp tục chạy với cấu hình đang lưu, Huỷ để quay lại lưu.'
      );
      if (!proceed) return;
    }
    const errs = validateMktProgramDraft(program, mktDraft, mktRunFields);
    if (errs.length > 0) {
      setMktActionErrors(errs);
      return;
    }
    const startEpoch = viewEpochRef.current;
    const reqMode = mode;
    const reqProfileId = profile.id;
    setMktBusyAction(`run-${program}-${diagnosticMode ?? 'live'}`);
    setMktActionErrors([]);
    try {
      await onStartMarketingSingleRun(reqProfileId, program, {
        diagnosticMode,
        customTenKm: program === 'km' ? mktRunFields.customTenKm.trim() || null : null,
        customTenCombo: program === 'combo' ? mktRunFields.customTenCombo.trim() || null : null,
        customNgayBatDau:
          program === 'km' || program === 'combo'
            ? mktRunFields.customNgayBatDau.trim() || null
            : null
      });
    } finally {
      if (
        viewEpochRef.current === startEpoch &&
        latestModeRef.current === reqMode &&
        latestProfileIdRef.current === reqProfileId
      ) {
        setMktBusyAction(null);
      }
    }
  };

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

    const reqId = ++notifyReqRef.current;
    setSavingNotify(true);
    setNotifyNotice(null);
    try {
      const res = await api.orders.saveNotifyConfig({
        webhookLoiApp: loi,
        webhookDonMoi: moi,
        webhookDonTra: tra
      });
      if (notifyReqRef.current === reqId) {
        applyNotifyConfigDto(res.config);
        setNotifyNotice({
          level: res.saved ? 'ok' : 'warn',
          text: res.saved ? 'Đã lưu cấu hình Slack Webhook.' : 'Không lưu được cấu hình Slack.'
        });
      }
      if (res.saved) {
        notifyOrdersSettingsChanged();
      }
    } catch (err) {
      if (notifyReqRef.current === reqId) {
        setNotifyNotice({
          level: 'warn',
          text: `Lưu cấu hình Slack thất bại: ${err instanceof Error ? err.message : String(err)}`
        });
      }
    } finally {
      if (notifyReqRef.current === reqId) {
        setSavingNotify(false);
      }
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

    const reqId = ++notifyReqRef.current;
    setTestingNotify(true);
    setNotifyNotice(null);
    try {
      const res = await api.orders.testNotifyWebhook({
        webhookUrl: url,
        channelLabel: 'Cảnh báo lỗi địa chỉ'
      });
      if (notifyReqRef.current === reqId) {
        setNotifyNotice({
          level: res.ok ? 'ok' : 'warn',
          text: res.message || (res.ok ? 'Đã gửi tin nhắn thử thành công.' : 'Gửi thử thất bại.')
        });
      }
    } catch (testErr) {
      if (notifyReqRef.current === reqId) {
        setNotifyNotice({
          level: 'warn',
          text: `Gửi thử Slack thất bại: ${testErr instanceof Error ? testErr.message : String(testErr)}`
        });
      }
    } finally {
      if (notifyReqRef.current === reqId) {
        setTestingNotify(false);
      }
    }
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
    const reqId = ++gsheetReqRef.current;
    setSavingGsheet(true);
    setGsheetNotice(null);
    try {
      const res = await api.orders.saveGsheetConfig({
        webAppUrl: url,
        tabName: gsheetTabName.trim(),
        sheet2: gsheetSheet2.trim(),
        pushToHub: true
      });
      if (gsheetReqRef.current === reqId) {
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
      }
      if (res.saved) {
        notifyOrdersSettingsChanged();
      }
    } catch (err) {
      if (gsheetReqRef.current === reqId) {
        setGsheetNotice({
          level: 'warn',
          text: `Lưu GSheet thất bại: ${err instanceof Error ? err.message : String(err)}`
        });
      }
    } finally {
      if (gsheetReqRef.current === reqId) {
        setSavingGsheet(false);
      }
    }
  };

  const handlePullGsheetConfig = async () => {
    const reqId = ++gsheetReqRef.current;
    setPullingGsheet(true);
    setGsheetNotice(null);
    try {
      const res = await api.orders.pullGsheetConfigFromHub();
      if (gsheetReqRef.current === reqId) {
        applyGsheetConfigDto(res.config);
        setGsheetNotice({
          level: res.fetched && res.applied ? 'ok' : res.fetched ? 'info' : 'warn',
          text:
            res.message ||
            (res.applied
              ? 'Đã kéo và áp dụng cấu hình GSheet từ Hub.'
              : 'Không có cấu hình mới từ Hub.')
        });
      }
      if (res.applied) {
        notifyOrdersSettingsChanged();
      }
    } catch (err) {
      if (gsheetReqRef.current === reqId) {
        setGsheetNotice({
          level: 'warn',
          text: `Kéo cấu hình GSheet thất bại: ${err instanceof Error ? err.message : String(err)}`
        });
      }
    } finally {
      if (gsheetReqRef.current === reqId) {
        setPullingGsheet(false);
      }
    }
  };

  const notifyBusy = loadingNotify || savingNotify || testingNotify;
  const gsheetBusy = loadingGsheet || savingGsheet || pullingGsheet;

  const showProfile =
    mode === 'create' || (Boolean(profile) && (section === 'all' || section === 'profile'));
  const showOrders =
    mode === 'edit' && Boolean(profile) && (section === 'all' || section === 'orders');
  const showOrdersGlobal =
    !embeddedSectionOnly && mode === 'edit' && (section === 'all' || section === 'orders');
  const showMarketing =
    mode === 'edit' && Boolean(profile) && (section === 'all' || section === 'marketing');
  const showHub =
    !embeddedSectionOnly &&
    mode === 'edit' &&
    Boolean(hubSection) &&
    (section === 'all' || section === 'hub');

  const sectionPills: ReadonlyArray<{ id: AccountConfigSection; label: string }> = hubSection
    ? [
        { id: 'all', label: 'Tất cả' },
        { id: 'profile', label: 'Hồ sơ & Proxy' },
        { id: 'orders', label: 'Check đơn' },
        { id: 'marketing', label: 'Marketing' },
        { id: 'hub', label: 'Hub' }
      ]
    : [
        { id: 'all', label: 'Tất cả' },
        { id: 'profile', label: 'Hồ sơ & Proxy' },
        { id: 'orders', label: 'Check đơn' },
        { id: 'marketing', label: 'Marketing' }
      ];

  return (
    <div className="acc-cfg-view">
      {!embeddedSectionOnly && (
        <div className="acc-cfg-header">
          <div className="acc-cfg-header-top">
            <div className="row-wrap" style={{ alignItems: 'center', gap: 8, minWidth: 0 }}>
              {returnModuleLabel && (
                <button type="button" className="btn btn-xs" onClick={onClose}>
                  ← Quay lại {returnModuleLabel}
                </button>
              )}
              <strong
                className="acc-cfg-title"
                title={mode === 'edit' && section !== 'hub' ? (profile?.name ?? '') : ''}
              >
                {mode === 'create'
                  ? 'Thêm tài khoản mới'
                  : section === 'hub'
                    ? 'Cài đặt kết nối Hub & Hệ thống'
                    : profile
                      ? `Cấu hình Acc: ${profile.name}`
                      : 'Cài đặt tài khoản & Hub'}
              </strong>
            </div>

            {mode === 'edit' && profile && section !== 'hub' && (
              <button
                type="button"
                className="btn btn-xs btn-danger"
                disabled={!sidecarConnected || deletingProfile || isProfileBusyAnyModule}
                title={
                  isProfileBusyAnyModule
                    ? 'Tài khoản đang chạy tác vụ ở một module khác'
                    : 'Xoá tài khoản này'
                }
                onClick={() => void handleDeleteProfile()}
              >
                {deletingProfile ? 'Đang xoá…' : 'Xoá Acc'}
              </button>
            )}
          </div>

          {mode === 'edit' && (
            <div className="acc-cfg-pills" role="tablist" aria-label="Nhóm cấu hình tài khoản">
              {sectionPills.map((pill) => (
                <button
                  key={pill.id}
                  type="button"
                  role="tab"
                  aria-selected={section === pill.id}
                  className={`filter-pill ${section === pill.id ? 'active' : ''}`}
                  onClick={() => {
                    setSection(pill.id);
                    onSectionChange?.(pill.id);
                  }}
                >
                  {pill.label}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {mode === 'edit' && !profile && section !== 'hub' && (
        <section className="card">
          <div className="muted">
            Chưa có hoặc chưa chọn tài khoản để cấu hình. Bấm <strong>+ Thêm</strong> ở cột trái để
            tạo tài khoản mới
            {showHub ? ', hoặc cấu hình kết nối Hub bên dưới để đồng bộ danh bạ.' : '.'}
          </div>
        </section>
      )}

      {/* Section 1: Hồ sơ & Proxy */}
      {showProfile && (
        <section className="card">
          <div className="card-title-row">
            <span className="card-title">1. Hồ sơ &amp; Proxy</span>
            {mode === 'edit' && profile && (
              <span className="badge badge-lane">{profile.shopCount} shop đã lưu</span>
            )}
          </div>

          <form className="acc-cfg-form" onSubmit={(e) => void handleSaveProfile(e)}>
            <div className="field">
              <label>Tên tài khoản</label>
              <input
                className="input"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Ví dụ: main_acc:sub01 hoặc Subaccount Team A"
              />
            </div>

            <div className="mkt-cfg-grid">
              <div className="field">
                <label>Kiểu đăng nhập</label>
                <select
                  className="select"
                  value={loginType}
                  onChange={(e) => setLoginType(e.target.value as LoginType)}
                >
                  <option value="subaccount">Subaccount</option>
                  <option value="direct">Vào thẳng banhang</option>
                </select>
                {mode === 'edit' && profile && profile.loginType !== loginType && (
                  <span className="shop-sub" style={{ color: 'var(--fg-warn)' }}>
                    {isProfileBusyAnyModule
                      ? '⚠ Dừng tác vụ đang chạy trước khi đổi kiểu đăng nhập.'
                      : '⚠ Đổi kiểu đăng nhập sẽ đóng tab và xoá cookie của tài khoản này.'}
                  </span>
                )}
              </div>
              <div className="field">
                <label>Tài khoản phụ / Subaccount user</label>
                <input
                  className="input mono"
                  value={subaccountUser}
                  onChange={(e) => setSubaccountUser(e.target.value)}
                  placeholder="VD: main_acc:sub01 (trống khi tạo mới sẽ tự lấy Tên)"
                />
              </div>
            </div>

            <div className="mkt-cfg-grid">
              {loginType === 'subaccount' && (
                <div className="field">
                  <label>Mật khẩu Shopee</label>
                  <div className="acc-secret-field">
                    <input
                      type={showPassword ? 'text' : 'password'}
                      className="input mono"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Nhập mật khẩu (tùy chọn)"
                      autoComplete="off"
                    />
                    <button
                      type="button"
                      className="btn btn-xs"
                      onClick={() => setShowPassword((v) => !v)}
                    >
                      {showPassword ? 'Ẩn' : 'Hiện'}
                    </button>
                  </div>
                </div>
              )}
              <div className="field">
                <label>Số điện thoại</label>
                <input
                  className="input mono"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="VD: 09xxxxxxxx"
                />
              </div>
            </div>

            {loginType === 'subaccount' && (
              <div className="mkt-cfg-grid">
                <div className="field">
                  <label>Email xác minh</label>
                  <input
                    className="input mono"
                    value={verifyEmail}
                    onChange={(e) => setVerifyEmail(e.target.value)}
                    placeholder="VD: verify@outlook.com"
                  />
                </div>
                <div className="field">
                  <label>Mật khẩu email xác minh</label>
                  <div className="acc-secret-field">
                    <input
                      type={showVerifyEmailPassword ? 'text' : 'password'}
                      className="input mono"
                      value={verifyEmailPassword}
                      onChange={(e) => setVerifyEmailPassword(e.target.value)}
                      placeholder="Mật khẩu hộp thư xác minh"
                      autoComplete="off"
                    />
                    <button
                      type="button"
                      className="btn btn-xs"
                      onClick={() => setShowVerifyEmailPassword((v) => !v)}
                    >
                      {showVerifyEmailPassword ? 'Ẩn' : 'Hiện'}
                    </button>
                  </div>
                </div>
              </div>
            )}

            <div className="field">
              <label>Proxy URL (tuỳ chọn, vd: http://user:pass@ip:port)</label>
              <input
                className="input mono"
                value={proxyUrl}
                onChange={(e) => setProxyUrl(e.target.value)}
                placeholder="Để trống = đi IP trực tiếp"
              />
              <span
                className={`acc-proxy-preview ${
                  proxyPreview.valid ? 'is-valid' : 'is-invalid'
                }`}
              >
                {proxyPreview.summary}
              </span>
            </div>

            <div className="field">
              <label>Ghi chú</label>
              <textarea
                className="textarea"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
            </div>

            <div className="row-wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <div>
                {profileNotice && (
                  <span
                    className={profileNotice.level === 'ok' ? 'ord-pill-ok' : 'ord-pill-warn'}
                  >
                    {profileNotice.text}
                  </span>
                )}
              </div>
              <div className="row">
                {mode === 'create' && (
                  <button type="button" className="btn btn-xs" onClick={onClose}>
                    Huỷ
                  </button>
                )}
                <button
                  type="submit"
                  className="btn btn-xs btn-primary"
                  disabled={!sidecarConnected || savingProfile}
                >
                  {savingProfile
                    ? 'Đang lưu…'
                    : mode === 'create'
                      ? 'Tạo tài khoản'
                      : 'Lưu thông tin hồ sơ'}
                </button>
              </div>
            </div>
          </form>

          {mode === 'edit' && profile && (
            <div className="acc-cfg-browser-bar">
              <div className="row-wrap" style={{ alignItems: 'center', gap: 6 }}>
                <button
                  type="button"
                  className="btn btn-xs btn-shopee"
                  disabled={!sidecarConnected || isLaneBusy}
                  onClick={handleOpenLaneBrowser}
                >
                  {profile.loginType === 'subaccount'
                    ? `Mở Subaccount (${laneLabel})`
                    : `Mở Kênh NB (${laneLabel})`}
                </button>
                <span className="shop-sub">{profile.shopCount} shop đã lưu</span>
              </div>
            </div>
          )}
        </section>
      )}

      {/* Section 2: Check đơn */}
      {showOrders && profile && (
        <section className="card ord-settings-box">
          <div className="card-title-row">
            <span className="card-title">2. Cấu hình Check đơn (Địa chỉ &amp; Phiếu PDF)</span>
            {loadingOrders && <span className="shop-sub">Đang tải…</span>}
          </div>

          <div className="ord-settings-grid">
            <label className="field">
              <span>Tỉnh lấy hàng</span>
              <select
                className="select"
                disabled={savingOrders || loadingOrders}
                value={pickupProvince}
                onChange={(e) => {
                  setPickupProvince(e.target.value);
                }}
              >
                {PICKUP_PROVINCE_PRESETS.map((prov) => (
                  <option key={prov} value={prov}>
                    {prov}
                  </option>
                ))}
              </select>
              {provinceUnconfiguredInDb && (
                <span className="shop-sub" style={{ color: 'var(--fg-warn)' }}>
                  Chưa lưu tỉnh lấy hàng trong DB — mặc định chọn {DEFAULT_PICKUP_PROVINCE}, bấm Lưu để xác nhận.
                </span>
              )}
            </label>

            <div className="field ord-settings-full">
              <label>Thư mục lưu phiếu PDF</label>
              <div className="ord-settings-dir-row">
                <input
                  className="input mono"
                  disabled={savingOrders || loadingOrders}
                  value={invoiceDir}
                  onChange={(e) => setInvoiceDir(e.target.value)}
                  placeholder="Chọn thư mục lưu file phiếu giao PDF…"
                />
                <button
                  type="button"
                  className="btn btn-xs"
                  disabled={savingOrders || loadingOrders}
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
                disabled={savingOrders || loadingOrders}
                onChange={(e) => setAutoPrepare(e.target.checked)}
              />
              <span>Mặc định bật Chuẩn bị hàng</span>
            </label>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={autoRedownloadMissingSlips}
                disabled={savingOrders || loadingOrders}
                onChange={(e) => setAutoRedownloadMissingSlips(e.target.checked)}
              />
              <span>Mặc định bật Tự tải lại phiếu thiếu</span>
            </label>
          </div>

          <div className="ord-settings-actions">
            <button
              type="button"
              className="btn btn-xs btn-primary"
              disabled={!sidecarConnected || savingOrders || loadingOrders}
              onClick={() => void handleSaveOrdersSettings()}
            >
              {savingOrders ? 'Đang lưu…' : 'Lưu cấu hình Check đơn'}
            </button>
            {ordersNotice && (
              <span className={ordersNotice.level === 'ok' ? 'ord-pill-ok' : 'ord-pill-warn'}>
                {ordersNotice.text}
              </span>
            )}
          </div>
        </section>
      )}

      {/* Section 2 (Global): Slack Webhook & Google Sheet shared configs */}
      {showOrdersGlobal && (
        <>
          <section className="card ord-gsheet-card">
            <div className="card-title-row" style={{ flexWrap: 'wrap' }}>
              <span className="card-title">Cấu hình thông báo Slack (Webhook — dùng chung)</span>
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

          <section className="card ord-gsheet-card">
            <div className="card-title-row" style={{ flexWrap: 'wrap' }}>
              <span className="card-title">Cấu hình Google Sheet dùng chung (Web App)</span>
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
        </>
      )}

      {/* Section 3: Marketing */}
      {showMarketing && profile && (
        <section className="card">
          <div className="card-title-row" style={{ flexWrap: 'wrap' }}>
            <span className="card-title">3. Cấu hình Marketing</span>
            <div className="row-wrap" style={{ alignItems: 'center', gap: 6 }}>
              {loadingMkt && <span className="shop-sub">Đang tải…</span>}
              {mktDirty && <span className="mkt-dirty-badge">● Chưa lưu thay đổi</span>}
            </div>
          </div>

          {!mktConfig || !mktDraft ? (
            <div className="muted">
              {loadingMkt ? 'Đang tải cấu hình Marketing…' : 'Chưa tải được cấu hình Marketing.'}
            </div>
          ) : (
            <div className="mkt-config-wrap">
              <div className="muted">
                Cập nhật cấu hình: {formatDateTimeShort(mktConfig.cfgUpdatedAt)}
              </div>

              {/* Common */}
              <div className="mkt-cfg-subsection">
                <div className="card-title">Thiết lập chung</div>
                <div className="mkt-cfg-grid">
                  <div className="field">
                    <label>Chu kỳ tự động (ngày, ≥ 1)</label>
                    <input
                      type="number"
                      min={1}
                      step={1}
                      className="input"
                      value={mktDraft.soNgay}
                      onChange={(e) => updateMktDraft('soNgay', e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label>Chọn sẵn chương trình (UI)</label>
                    <div className="row-wrap" style={{ paddingTop: 5, gap: 12 }}>
                      <label className="checkbox-row">
                        <input
                          type="checkbox"
                          checked={mktDraft.chonFlash}
                          onChange={(e) => updateMktDraft('chonFlash', e.target.checked)}
                        />
                        <span>Flash Sale</span>
                      </label>
                      <label className="checkbox-row">
                        <input
                          type="checkbox"
                          checked={mktDraft.chonKm}
                          onChange={(e) => updateMktDraft('chonKm', e.target.checked)}
                        />
                        <span>KM</span>
                      </label>
                      <label className="checkbox-row">
                        <input
                          type="checkbox"
                          checked={mktDraft.chonCombo}
                          onChange={(e) => updateMktDraft('chonCombo', e.target.checked)}
                        />
                        <span>Combo</span>
                      </label>
                    </div>
                  </div>
                </div>
              </div>

              {/* 1. Flash Sale */}
              <div className="mkt-cfg-subsection">
                <div className="card-title-row">
                  <span className="card-title">1. Flash Sale Của Shop</span>
                  <span className="muted">
                    Lượt thử hôm nay: {mktConfig.autoAttemptsFlash}/{MKT_DAILY_CAP.flash}
                  </span>
                </div>

                <label className="checkbox-row mkt-toggle-row">
                  <input
                    type="checkbox"
                    checked={mktDraft.flashBat}
                    onChange={(e) => updateMktDraft('flashBat', e.target.checked)}
                  />
                  <span>Tự động cả ngày [0,23) (hạn shop mới 22:15)</span>
                </label>

                <div className="mkt-cfg-grid">
                  <div className="field">
                    <label>% giảm hàng loạt (1–99)</label>
                    <input
                      type="number"
                      min={1}
                      max={99}
                      step={1}
                      className="input"
                      value={mktDraft.flashPhanTramGiam}
                      onChange={(e) => updateMktDraft('flashPhanTramGiam', e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label>SL SP tham gia/SP (1–9999)</label>
                    <input
                      type="number"
                      min={1}
                      max={9999}
                      step={1}
                      className="input"
                      value={mktDraft.flashSoLuongThamGia}
                      onChange={(e) => updateMktDraft('flashSoLuongThamGia', e.target.value)}
                    />
                  </div>
                </div>

                <div className="field">
                  <label>Chế độ chọn SP</label>
                  <div className="mkt-radio-group">
                    <label className="mkt-radio-item">
                      <input
                        type="radio"
                        name={`cfg-flashCheDo-${profile.id}`}
                        checked={mktDraft.flashCheDo === 0}
                        onChange={() => updateMktDraft('flashCheDo', 0)}
                      />
                      <span>Theo doanh số (0)</span>
                    </label>
                    <label className="mkt-radio-item">
                      <input
                        type="radio"
                        name={`cfg-flashCheDo-${profile.id}`}
                        checked={mktDraft.flashCheDo === 1}
                        onChange={() => updateMktDraft('flashCheDo', 1)}
                      />
                      <span>Theo SKU (1 — không trùng SKU, quay vòng)</span>
                    </label>
                  </div>
                </div>

                <div className="mkt-ts-row">
                  <span>Lần chạy cuối: {formatDateTimeShort(mktConfig.flashLanChayCuoi)}</span>
                  <span>Lần thử tự động: {formatDateTimeShort(mktConfig.flashLanThuTuDong)}</span>
                </div>

                <div className="row-wrap">
                  <button
                    type="button"
                    className="btn btn-xs btn-shopee"
                    title={
                      isMarketingRunBlocked
                        ? 'Đang có luồng Marketing hoặc cùng tài khoản phụ ở Product Man đang chạy'
                        : undefined
                    }
                    disabled={
                      !sidecarConnected ||
                      !onStartMarketingSingleRun ||
                      isMarketingRunBlocked ||
                      mktBusyAction !== null
                    }
                    onClick={() => void handleRunMktProgram('flash', null)}
                  >
                    Chạy Flash ngay
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs"
                    title={
                      isMarketingRunBlocked
                        ? 'Đang có luồng Marketing hoặc cùng tài khoản phụ ở Product Man đang chạy'
                        : undefined
                    }
                    disabled={
                      !sidecarConnected ||
                      !onStartMarketingSingleRun ||
                      isMarketingRunBlocked ||
                      mktBusyAction !== null
                    }
                    onClick={() => void handleRunMktProgram('flash', 'flash')}
                  >
                    Dò DOM Flash (Chỉ đọc)
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs btn-danger"
                    disabled={!sidecarConnected || mktBusyAction !== null}
                    onClick={() =>
                      void handleResetMkt(
                        { profileId: profile.id, loai: kindToLoai('flash') },
                        'Xoá tiến độ Flash',
                        `Xoá tiến độ Flash Sale dở dang của "${profile.name}"?`
                      )
                    }
                  >
                    Xoá tiến độ Flash
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs btn-danger"
                    disabled={!sidecarConnected || mktBusyAction !== null}
                    onClick={() =>
                      void handleResetMkt(
                        {
                          profileId: profile.id,
                          loai: kindToLoai('flash'),
                          resetFlashSku: true
                        },
                        'Xoá tiến độ SKU',
                        `Xoá toàn bộ lịch sử quay vòng SKU Flash của "${profile.name}"?`
                      )
                    }
                  >
                    Xoá tiến độ SKU
                  </button>
                </div>
              </div>

              {/* 2. KM của Shop */}
              <div className="mkt-cfg-subsection">
                <div className="card-title-row">
                  <span className="card-title">2. KM của Shop (Chương Trình Của Shop)</span>
                  <span className="muted">
                    Lượt thử hôm nay: {mktConfig.autoAttemptsKm}/{MKT_DAILY_CAP.km}
                  </span>
                </div>

                <label className="checkbox-row mkt-toggle-row">
                  <input
                    type="checkbox"
                    checked={mktDraft.tuDong}
                    onChange={(e) => updateMktDraft('tuDong', e.target.checked)}
                  />
                  <span>Tự động cả ngày [0,24) (D+1 → D+1+180)</span>
                </label>

                <div className="mkt-cfg-grid-3">
                  <div className="field">
                    <label>Giờ bắt đầu (HH:mm)</label>
                    <input
                      type="text"
                      className="input mono"
                      placeholder="09:30"
                      value={mktDraft.gioBatDau}
                      onChange={(e) => updateMktDraft('gioBatDau', e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label>Giờ kết thúc (HH:mm)</label>
                    <input
                      type="text"
                      className="input mono"
                      placeholder="23:59"
                      value={mktDraft.gioKetThuc}
                      onChange={(e) => updateMktDraft('gioKetThuc', e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label>% giảm (1–99)</label>
                    <input
                      type="number"
                      min={1}
                      max={99}
                      step={1}
                      className="input"
                      value={mktDraft.phanTram}
                      onChange={(e) => updateMktDraft('phanTram', e.target.value)}
                    />
                  </div>
                </div>

                <div className="mkt-cfg-grid">
                  <div className="field">
                    <label>
                      Tên KM tuỳ chỉnh (chỉ lần chạy ngay, {mktRunFields.customTenKm.length}/
                      {MKT_TEN_KM_MAX})
                    </label>
                    <input
                      type="text"
                      maxLength={MKT_TEN_KM_MAX}
                      className="input"
                      placeholder={kmPreview}
                      value={mktRunFields.customTenKm}
                      onChange={(e) =>
                        setMktRunFields((prev) => ({ ...prev, customTenKm: e.target.value }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label>Ngày bắt đầu tuỳ chỉnh (tuỳ chọn, dùng chung KM/Combo)</label>
                    <input
                      type="date"
                      className="input"
                      value={mktRunFields.customNgayBatDau}
                      onChange={(e) =>
                        setMktRunFields((prev) => ({ ...prev, customNgayBatDau: e.target.value }))
                      }
                    />
                  </div>
                </div>
                <div className="mkt-preview-line">
                  Xem trước tên mặc định: <strong className="mono">{kmPreview}</strong>
                </div>

                <div className="mkt-ts-row">
                  <span>Lần chạy cuối: {formatDateTimeShort(mktConfig.lanChayCuoi)}</span>
                  <span>Lần thử tự động: {formatDateTimeShort(mktConfig.lanThuTuDong)}</span>
                </div>

                <div className="row-wrap">
                  <button
                    type="button"
                    className="btn btn-xs btn-shopee"
                    title={
                      isMarketingRunBlocked
                        ? 'Đang có luồng Marketing hoặc cùng tài khoản phụ ở Product Man đang chạy'
                        : undefined
                    }
                    disabled={
                      !sidecarConnected ||
                      !onStartMarketingSingleRun ||
                      isMarketingRunBlocked ||
                      mktBusyAction !== null
                    }
                    onClick={() => void handleRunMktProgram('km', null)}
                  >
                    Chạy KM ngay
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs btn-danger"
                    disabled={!sidecarConnected || mktBusyAction !== null}
                    onClick={() =>
                      void handleResetMkt(
                        { profileId: profile.id, loai: kindToLoai('km') },
                        'Xoá tiến độ KM',
                        `Xoá tiến độ KM của Shop dở dang của "${profile.name}"?`
                      )
                    }
                  >
                    Xoá tiến độ KM
                  </button>
                </div>
              </div>

              {/* 3. Combo KM */}
              <div className="mkt-cfg-subsection">
                <div className="card-title-row">
                  <span className="card-title">3. Combo Khuyến Mãi</span>
                  <span className="muted">
                    Lượt thử hôm nay: {mktConfig.autoAttemptsCombo}/{MKT_DAILY_CAP.combo}
                  </span>
                </div>

                <label className="checkbox-row mkt-toggle-row">
                  <input
                    type="checkbox"
                    checked={mktDraft.comboBat}
                    onChange={(e) => updateMktDraft('comboBat', e.target.checked)}
                  />
                  <span>Tự động cả ngày [0,24) (D+1 → D+1+180)</span>
                </label>

                <div className="mkt-cfg-grid">
                  <div className="field">
                    <label>Giờ bắt đầu (HH:mm)</label>
                    <input
                      type="text"
                      className="input mono"
                      placeholder="11:00"
                      value={mktDraft.comboGioBatDau}
                      onChange={(e) => updateMktDraft('comboGioBatDau', e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label>Giờ kết thúc (HH:mm)</label>
                    <input
                      type="text"
                      className="input mono"
                      placeholder="23:59"
                      value={mktDraft.comboGioKetThuc}
                      onChange={(e) => updateMktDraft('comboGioKetThuc', e.target.value)}
                    />
                  </div>
                </div>

                <div className="field">
                  <label>Loại combo (chỉ hỗ trợ 2 &amp; 3; không hỗ trợ loại 1)</label>
                  <div className="mkt-radio-group">
                    <label className="mkt-radio-item">
                      <input
                        type="radio"
                        name={`cfg-comboLoai-${profile.id}`}
                        checked={mktDraft.comboLoai === 3}
                        onChange={() => updateMktDraft('comboLoai', 3)}
                      />
                      <span>Giảm theo số tiền (3)</span>
                    </label>
                    <label className="mkt-radio-item">
                      <input
                        type="radio"
                        name={`cfg-comboLoai-${profile.id}`}
                        checked={mktDraft.comboLoai === 2}
                        onChange={() => updateMktDraft('comboLoai', 2)}
                      />
                      <span>Giảm theo % (2)</span>
                    </label>
                  </div>
                </div>

                <div className="mkt-cfg-grid-3">
                  <div className="field">
                    <label>Mua tối thiểu (SP, ≥ 2)</label>
                    <input
                      type="number"
                      min={2}
                      step={1}
                      className="input"
                      value={mktDraft.comboMuaSl}
                      onChange={(e) => updateMktDraft('comboMuaSl', e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label>Mức giảm ({mktDraft.comboLoai === 2 ? '1–99%' : '≥ 1đ'})</label>
                    <input
                      type="number"
                      min={1}
                      max={mktDraft.comboLoai === 2 ? 99 : undefined}
                      step={1}
                      className="input"
                      value={mktDraft.comboGiam}
                      onChange={(e) => updateMktDraft('comboGiam', e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label>Giới hạn đặt hàng (≥ 1)</label>
                    <input
                      type="number"
                      min={1}
                      step={1}
                      className="input"
                      value={mktDraft.comboGioiHan}
                      onChange={(e) => updateMktDraft('comboGioiHan', e.target.value)}
                    />
                  </div>
                </div>

                <div className="field">
                  <label>
                    Tên Combo tuỳ chỉnh (chỉ lần chạy ngay, tối đa {MKT_TEN_COMBO_MAX} ký tự:{' '}
                    <strong
                      className={
                        mktRunFields.customTenCombo.length > MKT_TEN_COMBO_MAX
                          ? 'mkt-err-text'
                          : ''
                      }
                    >
                      {mktRunFields.customTenCombo.length}/{MKT_TEN_COMBO_MAX}
                    </strong>
                    )
                  </label>
                  <input
                    type="text"
                    maxLength={MKT_TEN_COMBO_MAX}
                    className="input"
                    placeholder={comboPreview}
                    value={mktRunFields.customTenCombo}
                    onChange={(e) =>
                      setMktRunFields((prev) => ({ ...prev, customTenCombo: e.target.value }))
                    }
                  />
                </div>
                <div className="mkt-preview-line">
                  Xem trước tên mặc định:{' '}
                  <strong className="mono">
                    {comboPreview} ({comboPreview.length} ký tự)
                  </strong>
                </div>

                <div className="mkt-ts-row">
                  <span>Lần chạy cuối: {formatDateTimeShort(mktConfig.comboLanChayCuoi)}</span>
                  <span>Lần thử tự động: {formatDateTimeShort(mktConfig.comboLanThuTuDong)}</span>
                </div>

                <div className="row-wrap">
                  <button
                    type="button"
                    className="btn btn-xs btn-shopee"
                    title={
                      isMarketingRunBlocked
                        ? 'Đang có luồng Marketing hoặc cùng tài khoản phụ ở Product Man đang chạy'
                        : undefined
                    }
                    disabled={
                      !sidecarConnected ||
                      !onStartMarketingSingleRun ||
                      isMarketingRunBlocked ||
                      mktBusyAction !== null
                    }
                    onClick={() => void handleRunMktProgram('combo', null)}
                  >
                    Chạy Combo ngay
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs btn-danger"
                    disabled={!sidecarConnected || mktBusyAction !== null}
                    onClick={() =>
                      void handleResetMkt(
                        { profileId: profile.id, loai: kindToLoai('combo') },
                        'Xoá tiến độ Combo',
                        `Xoá tiến độ Combo KM dở dang của "${profile.name}"?`
                      )
                    }
                  >
                    Xoá tiến độ Combo
                  </button>
                </div>
              </div>

              {/* Footer */}
              <div className="mkt-sticky-footer">
                {(mktRunValidationErrors.length > 0 || mktActionErrors.length > 0) && (
                  <div className="mkt-validation-box" role="alert">
                    {Array.from(new Set([...mktRunValidationErrors, ...mktActionErrors])).map(
                      (msg) => (
                        <div key={msg}>• {msg}</div>
                      )
                    )}
                  </div>
                )}
                {mktNotice && (
                  <div
                    className={`mkt-notice ${
                      mktNotice.level === 'ok' ? 'mkt-notice-ok' : 'mkt-notice-warn'
                    }`}
                  >
                    {mktNotice.text}
                  </div>
                )}
                <div className="mkt-footer-actions">
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={
                      !sidecarConnected ||
                      mktBusyAction !== null ||
                      mktPersistentValidationErrors.length > 0
                    }
                    onClick={() => void handleSaveMkt()}
                  >
                    {mktBusyAction === 'save' ? 'Đang lưu…' : 'Lưu cấu hình Marketing'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger"
                    disabled={!sidecarConnected || mktBusyAction !== null}
                    onClick={() =>
                      void handleResetMkt(
                        { profileId: profile.id },
                        'Xoá toàn bộ tiến độ dở',
                        `Xoá TOÀN BỘ tiến độ dở (Flash, KM, Combo) của "${profile.name}"?`
                      )
                    }
                  >
                    Xoá toàn bộ tiến độ dở
                  </button>
                </div>
              </div>
            </div>
          )}
        </section>
      )}

      {/* Section 4: Hub & Sidecar */}
      {showHub && hubSection && (
        <>
          <form className="card" onSubmit={(e) => void hubSection.onSaveHub(e)}>
            <div className="card-title">
              {section === 'all' ? '4. Cấu hình kết nối Hub' : 'Cấu hình kết nối Hub'}
            </div>
            <div className="field">
              <label>Hub Base URL</label>
              <input
                className="input mono"
                value={hubSection.hubConfig.baseUrl}
                onChange={(e) =>
                  hubSection.onHubConfigChange((c) => ({ ...c, baseUrl: e.target.value }))
                }
                placeholder="https://api.schedra.net"
              />
            </div>
            <div className="field">
              <label>
                API Token{' '}
                {hubSection.hubConfig.hasToken
                  ? `(đang lưu: ${hubSection.hubConfig.tokenMasked})`
                  : '(chưa cấu hình)'}
              </label>
              <input
                type="password"
                className="input mono"
                value={hubSection.hubTokenInput}
                onChange={(e) => hubSection.onHubTokenInputChange(e.target.value)}
                placeholder="Để trống để giữ nguyên token hiện tại"
              />
            </div>
            <div className="field">
              <label>Machine Code</label>
              <input
                className="input mono"
                value={hubSection.hubConfig.machineCode}
                onChange={(e) =>
                  hubSection.onHubConfigChange((c) => ({ ...c, machineCode: e.target.value }))
                }
                placeholder="VD: PC-VAN-PHONG-01"
              />
            </div>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={hubSection.hubConfig.autoPushSync}
                onChange={(e) =>
                  hubSection.onHubConfigChange((c) => ({ ...c, autoPushSync: e.target.checked }))
                }
              />
              <span>Tự động đẩy đồng bộ lên Hub (khuyến nghị tắt ở PoC)</span>
            </label>
            <div className="row-wrap" style={{ alignItems: 'center' }}>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={hubSection.hubBusy || !sidecarConnected}
              >
                Lưu cấu hình
              </button>
              <button
                type="button"
                className="btn"
                disabled={hubSection.hubBusy || !sidecarConnected}
                onClick={() => void hubSection.onTestHub()}
              >
                Kiểm tra kết nối Hub
              </button>
            </div>
            {hubSection.hubNotice && (
              <div
                className={`mkt-notice ${
                  hubSection.hubNotice.level === 'ok' ? 'mkt-notice-ok' : 'mkt-notice-warn'
                }`}
              >
                {hubSection.hubNotice.text}
              </div>
            )}
            {hubSection.hubTestResult && (
              <div className={`progress-banner ${hubSection.hubTestResult.ok ? '' : 'human'}`}>
                {hubSection.hubTestResult.ok ? '✓' : '⚠'} {hubSection.hubTestResult.message}
                {hubSection.hubTestResult.status
                  ? ` (HTTP ${hubSection.hubTestResult.status})`
                  : ''}
                {hubSection.hubTestResult.shopCount !== undefined &&
                hubSection.hubTestResult.shopCount !== null
                  ? ` · ${hubSection.hubTestResult.shopCount} shop`
                  : ''}
              </div>
            )}
          </form>

          <section className="card">
            <div className="card-title">Thông tin Sidecar (.NET 8)</div>
            {hubSection.sidecarInfo ? (
              <div className="field mono" style={{ gap: 4, color: 'var(--text-secondary)' }}>
                <div>Version: {hubSection.sidecarInfo.version}</div>
                <div>DataDir: {hubSection.sidecarInfo.dataDir}</div>
                <div>DB: {hubSection.sidecarInfo.dbPath}</div>
              </div>
            ) : (
              <div className="muted">
                {hubSection.sidecarLastError ?? 'Sidecar chưa sẵn sàng.'}
              </div>
            )}
          </section>

          {hubSection.updaterStatus && (
            <section className="card">
              <div className="card-title">Cập nhật tự động (GitHub Releases)</div>
              <div className="field mono" style={{ gap: 4, color: 'var(--text-secondary)' }}>
                <div>Phiên bản hiện tại: v{hubSection.updaterStatus.currentVersion}</div>
                <div>
                  Chế độ chạy:{' '}
                  {hubSection.updaterStatus.isPackaged ? 'Bản cài đặt .exe' : 'Chế độ Dev'}
                </div>
                <div>
                  Lần kiểm tra gần nhất:{' '}
                  {hubSection.updaterStatus.lastCheckedAt
                    ? formatDateTimeShort(hubSection.updaterStatus.lastCheckedAt)
                    : 'Chưa kiểm tra'}
                </div>
                <div>
                  Trạng thái:{' '}
                  {hubSection.updaterStatus.stage === 'idle' && 'Sẵn sàng'}
                  {hubSection.updaterStatus.stage === 'checking' && 'Đang kiểm tra bản mới...'}
                  {hubSection.updaterStatus.stage === 'up-to-date' &&
                    `Đang ở bản mới nhất (v${hubSection.updaterStatus.currentVersion})`}
                  {hubSection.updaterStatus.stage === 'available' &&
                    `Có bản cập nhật mới: v${hubSection.updaterStatus.latestVersion}`}
                  {hubSection.updaterStatus.stage === 'downloading' &&
                    `Đang tải v${hubSection.updaterStatus.latestVersion}: ${hubSection.updaterStatus.downloadPercent ?? 0}% (${(hubSection.updaterStatus.transferredBytes / 1048576).toFixed(1)} MB${hubSection.updaterStatus.totalBytes > 0 ? ` / ${(hubSection.updaterStatus.totalBytes / 1048576).toFixed(1)} MB` : ''})`}
                  {hubSection.updaterStatus.stage === 'downloaded' &&
                    `Đã tải sẵn bản v${hubSection.updaterStatus.latestVersion} — sẵn sàng cài đè`}
                  {hubSection.updaterStatus.stage === 'installing' &&
                    'Đang đóng app, cài đè và tự khởi động lại...'}
                  {hubSection.updaterStatus.stage === 'unsupported' &&
                    'Không hỗ trợ cài đè trong chế độ Dev'}
                  {hubSection.updaterStatus.stage === 'error' && 'Lỗi cập nhật'}
                </div>
              </div>

              {hubSection.updaterStatus.stage === 'downloading' && (
                <div className="updater-progress-track" aria-hidden="true">
                  <div
                    className="updater-progress-bar"
                    style={{ width: `${hubSection.updaterStatus.downloadPercent ?? 0}%` }}
                  />
                </div>
              )}

              {hubSection.updaterStatus.error && (
                <div className="mkt-notice mkt-notice-warn">{hubSection.updaterStatus.error}</div>
              )}

              {hubSection.updaterStatus.releaseNotes && (
                <div className="field">
                  <label>Ghi chú phiên bản v{hubSection.updaterStatus.latestVersion}</label>
                  <pre className="updater-release-notes">{hubSection.updaterStatus.releaseNotes}</pre>
                </div>
              )}

              <form
                className="field"
                style={{ gap: 8 }}
                onSubmit={(e) => {
                  e.preventDefault();
                  void hubSection.onSaveUpdaterConfig?.({
                    githubRepo: updRepoInput.trim(),
                    autoCheck: updAutoCheck,
                    autoDownload: updAutoDownload
                  });
                }}
              >
                <div className="field">
                  <label>GitHub Repository (owner/repo)</label>
                  <input
                    className="input mono"
                    value={updRepoInput}
                    onChange={(e) => setUpdRepoInput(e.target.value)}
                    placeholder={DEFAULT_UPDATER_GITHUB_REPO}
                  />
                </div>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={updAutoCheck}
                    onChange={(e) => setUpdAutoCheck(e.target.checked)}
                  />
                  <span>Tự động kiểm tra bản mới</span>
                </label>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={updAutoDownload}
                    onChange={(e) => setUpdAutoDownload(e.target.checked)}
                  />
                  <span>Tự động tải sẵn bộ cài .exe dưới nền</span>
                </label>

                <div className="row-wrap" style={{ alignItems: 'center', gap: 8 }}>
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={Boolean(hubSection.updaterBusy) || !hubSection.onSaveUpdaterConfig}
                  >
                    Lưu cấu hình cập nhật
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={
                      Boolean(hubSection.updaterBusy) ||
                      hubSection.updaterStatus.stage === 'checking' ||
                      hubSection.updaterStatus.stage === 'downloading' ||
                      hubSection.updaterStatus.stage === 'installing' ||
                      !hubSection.onCheckUpdates
                    }
                    onClick={() => void hubSection.onCheckUpdates?.()}
                  >
                    Kiểm tra cập nhật ngay
                  </button>
                  {hubSection.updaterStatus.stage === 'available' && hubSection.onDownloadUpdate && (
                    <button
                      type="button"
                      className="btn btn-shopee"
                      disabled={Boolean(hubSection.updaterBusy)}
                      onClick={() => void hubSection.onDownloadUpdate?.()}
                    >
                      Tải bản cập nhật
                    </button>
                  )}
                  {hubSection.updaterStatus.stage === 'downloaded' &&
                    hubSection.onInstallAndRestart && (
                      <button
                        type="button"
                        className="updater-btn updater-btn-ready"
                        disabled={Boolean(hubSection.updaterBusy)}
                        onClick={() => void hubSection.onInstallAndRestart?.()}
                      >
                        🔄 Cập nhật &amp; Khởi động lại (v{hubSection.updaterStatus.latestVersion})
                      </button>
                    )}
                </div>
              </form>

              {hubSection.updaterNotice && (
                <div
                  className={`mkt-notice ${
                    hubSection.updaterNotice.level === 'ok' ? 'mkt-notice-ok' : 'mkt-notice-warn'
                  }`}
                >
                  {hubSection.updaterNotice.text}
                </div>
              )}
            </section>
          )}
        </>
      )}
    </div>
  );
}
