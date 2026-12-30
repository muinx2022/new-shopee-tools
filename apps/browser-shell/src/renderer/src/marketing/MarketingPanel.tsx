import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { BrowserProfileDto } from '@new-shopee-tools/shared-contracts';
import { MarketingAccountsSubTab } from './MarketingAccountsSubTab';
import {
  computeDefaultDayKey,
  DEFAULT_MKT_GLOBAL_SETTINGS,
  IDLE_MKT_RUN_STATUS,
  sortProgramsByPriority,
  type FlowLogEntry,
  type MktGlobalSettingsDto,
  type MktProfileSummaryDto,
  type MktProgramKind,
  type MktRunStatusDto,
  type MktShopDayRowDto
} from './types';

export interface MktExternalRunRequest {
  nonce: number;
  profileId: number;
  program: MktProgramKind;
  opts?: {
    diagnosticMode?: MktProgramKind | null;
    customTenKm?: string | null;
    customTenCombo?: string | null;
    customNgayBatDau?: string | null;
  };
}

interface MarketingPanelProps {
  selectedProfile: BrowserProfileDto | null;
  checkedProfileIds: Set<number>;
  onCheckedProfileIdsChange: React.Dispatch<React.SetStateAction<Set<number>>>;
  sidecarConnected: boolean;
  profilesVersion?: number;
  accountConfigVersion?: number;
  busyProfileIds?: number[];
  externalRunRequest?: MktExternalRunRequest | null;
  onExternalRunHandled?: () => void;
  onOpenAccountConfig?: (section: 'profile' | 'orders' | 'marketing') => void;
  onError: (msg: string | null) => void;
  onProfilesMutated?: () => void;
}

export function MarketingPanel({
  selectedProfile,
  checkedProfileIds,
  onCheckedProfileIdsChange,
  sidecarConnected,
  profilesVersion,
  accountConfigVersion,
  busyProfileIds,
  externalRunRequest,
  onExternalRunHandled,
  onOpenAccountConfig,
  onError,
  onProfilesMutated
}: MarketingPanelProps): React.ReactElement {
  const api = window.shopeeApp;

  const selectedProfileId = selectedProfile?.id ?? null;

  const [profiles, setProfiles] = useState<MktProfileSummaryDto[]>([]);
  const [loadingProfiles, setLoadingProfiles] = useState(false);
  const [globalSettings, setGlobalSettings] = useState<MktGlobalSettingsDto>(
    DEFAULT_MKT_GLOBAL_SETTINGS
  );
  const [runStatus, setRunStatus] = useState<MktRunStatusDto>(IDLE_MKT_RUN_STATUS);
  const [logs, setLogs] = useState<FlowLogEntry[]>([]);

  const [dayKey, setDayKey] = useState<string>(() => computeDefaultDayKey());
  const [dayRows, setDayRows] = useState<MktShopDayRowDto[]>([]);
  const [loadingDayRows, setLoadingDayRows] = useState(false);

  const [notice, setNotice] = useState<{ level: 'ok' | 'warn' | 'info'; text: string } | null>(null);

  const selectedProfileIdRef = useRef<number | null>(null);
  const dayKeyRef = useRef<string>(dayKey);
  const dayReqRef = useRef(0);
  const prevRunningRef = useRef(false);
  const prevShopKeyRef = useRef<string>('');
  const lastHandledRunNonceRef = useRef<number | null>(null);

  useEffect(() => {
    selectedProfileIdRef.current = selectedProfileId;
  }, [selectedProfileId]);

  useEffect(() => {
    dayKeyRef.current = dayKey;
  }, [dayKey]);

  const loadProfiles = useCallback(async () => {
    setLoadingProfiles(true);
    try {
      const list = await api.marketing.listProfiles();
      setProfiles(list);
      if (list.length > 0) {
        onCheckedProfileIdsChange((prev) => {
          const validIds = new Set(list.map((p) => p.profileId));
          let changed = false;
          const next = new Set<number>();
          for (const id of prev) {
            if (validIds.has(id)) next.add(id);
            else changed = true;
          }
          return changed ? next : prev;
        });
      }
    } catch (err) {
      onError(`Không tải được hồ sơ Marketing: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoadingProfiles(false);
    }
  }, [api, onCheckedProfileIdsChange, onError]);

  const loadSettings = useCallback(async () => {
    try {
      const st = await api.marketing.getSettings();
      setGlobalSettings(st);
    } catch (err) {
      onError(`Không tải được cài đặt Marketing: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [api, onError]);

  const loadDayRows = useCallback(
    async (profileId: number | null, targetDayKey: string) => {
      const reqId = ++dayReqRef.current;
      if (profileId === null) {
        setDayRows([]);
        return;
      }
      setLoadingDayRows(true);
      try {
        const rows = await api.marketing.listShopResultsByDay({
          profileId,
          dayKey: targetDayKey || null
        });
        if (dayReqRef.current !== reqId || selectedProfileIdRef.current !== profileId) return;
        setDayRows(rows);
      } catch (err) {
        if (dayReqRef.current !== reqId || selectedProfileIdRef.current !== profileId) return;
        setDayRows([]);
        onError(
          `Không tải được bảng kết quả Marketing: ${err instanceof Error ? err.message : String(err)}`
        );
      } finally {
        if (dayReqRef.current === reqId) {
          setLoadingDayRows(false);
        }
      }
    },
    [api, onError]
  );

  // Initial load when sidecar connects
  useEffect(() => {
    if (!sidecarConnected) return;
    void loadSettings();
    void loadProfiles();
    void api.marketing
      .getRunStatus()
      .then(setRunStatus)
      .catch(() => {
        // ignore startup race
      });
  }, [sidecarConnected, api, loadSettings, loadProfiles]);

  // Reload profiles when parent mutates profiles or account settings
  useEffect(() => {
    if (!sidecarConnected) return;
    if ((profilesVersion === undefined || profilesVersion === 0) && (accountConfigVersion === undefined || accountConfigVersion === 0)) {
      return;
    }
    void loadProfiles();
  }, [sidecarConnected, profilesVersion, accountConfigVersion, loadProfiles]);

  // Reload day table whenever active profile or date changes
  useEffect(() => {
    if (!sidecarConnected) return;
    void loadDayRows(selectedProfileId, dayKey);
  }, [sidecarConnected, selectedProfileId, dayKey, loadDayRows]);

  // Subscribe to Marketing live events & shopsChanged
  useEffect(() => {
    const offShops = api.events.onShopsChanged((changedProfileId) => {
      void loadProfiles();
      if (changedProfileId === selectedProfileIdRef.current) {
        void loadDayRows(changedProfileId, dayKeyRef.current);
      }
    });

    const offStatus = api.events.onMktStatusChanged((status) => {
      const wasRunning = prevRunningRef.current;
      prevRunningRef.current = status.running;
      const shopToken = `${status.currentProfileId ?? ''}:${status.currentProgram ?? ''}:${status.currentShop ?? ''}:${status.completedShops}:${status.skippedShops}:${status.failedShops}`;
      const shopChanged = prevShopKeyRef.current !== shopToken;
      prevShopKeyRef.current = shopToken;

      setRunStatus(status);

      if (wasRunning && !status.running) {
        void loadProfiles();
        const curPid = selectedProfileIdRef.current;
        if (curPid !== null && (!status.currentProfileId || status.currentProfileId === curPid)) {
          void loadDayRows(curPid, dayKeyRef.current);
        }
      } else if (shopChanged && status.running) {
        void loadDayRows(selectedProfileIdRef.current, dayKeyRef.current);
      }
    });

    const offSettings = api.events.onMktSettingsChanged((st) => {
      setGlobalSettings(st);
    });

    const offLog = api.events.onMktLog((entry) => {
      setLogs((prev) => [...prev.slice(-499), entry]);
    });

    return () => {
      offShops();
      offStatus();
      offSettings();
      offLog();
    };
  }, [api, loadProfiles, loadDayRows]);

  const handleRefreshAll = useCallback(() => {
    setNotice(null);
    onError(null);
    void loadSettings();
    void loadProfiles();
    void loadDayRows(selectedProfileId, dayKey);
  }, [loadSettings, loadProfiles, loadDayRows, selectedProfileId, dayKey, onError]);

  const handleSyncHub = useCallback(async () => {
    onError(null);
    setNotice(null);
    try {
      const res = await api.marketing.syncHubProfiles();
      await loadProfiles();
      if (res.skipped) {
        setNotice({
          level: 'warn',
          text: res.error || 'Bỏ qua đồng bộ Hub (kiểm tra cấu hình Hub Token).'
        });
      } else if (!res.ok) {
        onError(`Đồng bộ Hub thất bại: ${res.error || 'lỗi không rõ'}`);
      } else {
        const warnSuffix =
          res.warnings.length > 0 ? ` · Cảnh báo: ${res.warnings.join('; ')}` : '';
        setNotice({
          level: res.warnings.length > 0 ? 'warn' : 'ok',
          text: `Đồng bộ Hub xong — Kéo: ${res.pulled}, Tạo mới: ${res.created ?? 0}, Gộp: ${res.merged}, Đẩy: ${res.pushed}.${warnSuffix}`
        });
      }
      onProfilesMutated?.();
    } catch (err) {
      onError(`Đồng bộ Hub thất bại: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [api, loadProfiles, onError, onProfilesMutated]);

  const handleSaveSettings = useCallback(
    async (next: MktGlobalSettingsDto) => {
      onError(null);
      setNotice(null);
      try {
        const saved = await api.marketing.saveSettings({
          ...next,
          autoScheduleProfileIds: next.autoScheduleProfileIds ?? Array.from(checkedProfileIds)
        });
        setGlobalSettings(saved);
        setNotice({ level: 'ok', text: 'Đã lưu cài đặt chung Marketing.' });
      } catch (err) {
        onError(`Lưu cài đặt chung thất bại: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [api, checkedProfileIds, onError]
  );

  const handleChangeFlashCheDo = useCallback(
    async (profileId: number, flashCheDo: number) => {
      onError(null);
      setNotice(null);
      try {
        const savedCfg = await api.marketing.saveConfig({ profileId, flashCheDo });
        setProfiles((prev) =>
          prev.map((p) => (p.profileId === profileId ? { ...p, config: savedCfg } : p))
        );
        const target = profiles.find((p) => p.profileId === profileId);
        setNotice({
          level: 'ok',
          text: `Đã chuyển Flash Sale (${target?.name ?? `#${profileId}`}) sang chế độ ${
            savedCfg.flashCheDo === 1 ? 'Theo SKU' : 'Theo doanh số'
          }.`
        });
        onProfilesMutated?.();
      } catch (err) {
        onError(
          `Đổi chế độ Flash Sale thất bại: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    },
    [api, onError, onProfilesMutated, profiles]
  );

  const handleToggleProgram = useCallback(
    async (profileId: number, kind: MktProgramKind, checked: boolean) => {
      onError(null);
      const patch =
        kind === 'flash'
          ? { chonFlash: checked }
          : kind === 'km'
            ? { chonKm: checked }
            : { chonCombo: checked };
      try {
        const savedCfg = await api.marketing.saveConfig({ profileId, ...patch });
        setProfiles((prev) =>
          prev.map((p) => (p.profileId === profileId ? { ...p, config: savedCfg } : p))
        );
        onProfilesMutated?.();
      } catch (err) {
        onError(
          `Lưu lựa chọn chương trình thất bại: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    },
    [api, onError, onProfilesMutated]
  );

  const handleStartRun = useCallback(
    async (
      profileIds: number[],
      programs: MktProgramKind[],
      programsByProfile?: Record<number, MktProgramKind[]>
    ) => {
      onError(null);
      setNotice(null);
      const ordered = sortProgramsByPriority(programs);
      try {
        const status = await api.marketing.startRun({
          profileIds,
          programs: ordered,
          ...(programsByProfile !== undefined ? { programsByProfile } : {}),
          manual: true
        });
        setRunStatus(status);
        void loadDayRows(selectedProfileIdRef.current, dayKeyRef.current);
      } catch (err) {
        onError(`Khởi chạy Marketing thất bại: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [api, loadDayRows, onError]
  );

  const handleRunSingleProgram = useCallback(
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
      onError(null);
      setNotice(null);
      try {
        const status = await api.marketing.startRun({
          profileIds: [profileId],
          programs: [program],
          manual: true,
          diagnosticMode: opts?.diagnosticMode ?? null,
          customTenKm: opts?.customTenKm ?? null,
          customTenCombo: opts?.customTenCombo ?? null,
          customNgayBatDau: opts?.customNgayBatDau ?? null
        });
        setRunStatus(status);
        if (selectedProfileIdRef.current === profileId) {
          void loadDayRows(profileId, dayKeyRef.current);
        }
      } catch (err) {
        onError(`Chạy chương trình thất bại: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [api, loadDayRows, onError]
  );

  // Execute single-program run requests triggered from unified AccountConfigView
  useEffect(() => {
    if (!externalRunRequest) return;
    if (lastHandledRunNonceRef.current === externalRunRequest.nonce) return;
    lastHandledRunNonceRef.current = externalRunRequest.nonce;
    const { profileId, program, opts } = externalRunRequest;
    onExternalRunHandled?.();
    void handleRunSingleProgram(profileId, program, opts);
  }, [externalRunRequest, handleRunSingleProgram, onExternalRunHandled]);

  const handleStopRun = useCallback(async () => {
    onError(null);
    try {
      const res = await api.marketing.stopRun();
      setNotice({ level: res.ok ? 'info' : 'warn', text: res.message || 'Đã gửi yêu cầu dừng.' });
    } catch (err) {
      onError(`Dừng Marketing thất bại: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [api, onError]);

  const handleOpenSubaccount = useCallback(
    (profileId: number) => {
      onError(null);
      const target = profiles.find((p) => p.profileId === profileId);
      const loginType = target?.loginType ?? (selectedProfile?.id === profileId ? selectedProfile.loginType : 'subaccount');
      const op =
        loginType === 'direct'
          ? api.browser.openPortalShop(profileId, 'marketing')
          : api.browser.openSubaccount(profileId, 'marketing');
      void op.catch((err) => {
        onError(`Mở trình duyệt thất bại: ${err instanceof Error ? err.message : String(err)}`);
      });
    },
    [api, onError, profiles, selectedProfile]
  );

  return (
    <>
      {notice && (
        <div className={`mkt-notice mkt-notice-${notice.level}`}>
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

      <MarketingAccountsSubTab
        sidecarConnected={sidecarConnected}
        profiles={profiles}
        loadingProfiles={loadingProfiles}
        selectedProfileId={selectedProfileId}
        checkedProfileIds={checkedProfileIds}
        globalSettings={globalSettings}
        runStatus={runStatus}
        busyProfileIds={busyProfileIds}
        dayKey={dayKey}
        dayRows={dayRows}
        loadingDayRows={loadingDayRows}
        logs={logs}
        onOpenConfig={() => onOpenAccountConfig?.('marketing')}
        onChangeDayKey={setDayKey}
        onRefreshAll={handleRefreshAll}
        onSyncHub={handleSyncHub}
        onSaveSettings={handleSaveSettings}
        onChangeFlashCheDo={handleChangeFlashCheDo}
        onToggleProgram={handleToggleProgram}
        onStartRun={handleStartRun}
        onStopRun={handleStopRun}
        onOpenSubaccount={handleOpenSubaccount}
        onClearLogs={() => setLogs([])}
      />
    </>
  );
}
