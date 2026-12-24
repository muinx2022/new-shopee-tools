import React, { useCallback, useEffect, useRef, useState } from 'react';
import { MarketingAccountsSubTab } from './MarketingAccountsSubTab';
import { MarketingConfigSubTab } from './MarketingConfigSubTab';
import {
  computeDefaultDayKey,
  DEFAULT_MKT_GLOBAL_SETTINGS,
  IDLE_MKT_RUN_STATUS,
  sortProgramsByPriority,
  type FlowLogEntry,
  type MktConfigDto,
  type MktGlobalSettingsDto,
  type MktProfileSummaryDto,
  type MktProgramKind,
  type MktResetProgressInput,
  type MktRunStatusDto,
  type MktSaveConfigInput,
  type MktShopDayRowDto,
  type MktSubTabKey
} from './types';

interface MarketingPanelProps {
  sidecarConnected: boolean;
  onError: (msg: string | null) => void;
  onProfilesMutated?: () => void;
}

const SUB_TABS: Array<{ id: MktSubTabKey; label: string }> = [
  { id: 'accounts', label: 'Tài khoản & Tiến độ' },
  { id: 'config', label: 'Cấu hình chương trình' }
];

export function MarketingPanel({
  sidecarConnected,
  onError,
  onProfilesMutated
}: MarketingPanelProps): React.ReactElement {
  const api = window.shopeeApp;

  const [activeSubTab, setActiveSubTab] = useState<MktSubTabKey>('accounts');
  const [visitedSubTabs, setVisitedSubTabs] = useState<Set<MktSubTabKey>>(
    () => new Set<MktSubTabKey>(['accounts'])
  );

  const [profiles, setProfiles] = useState<MktProfileSummaryDto[]>([]);
  const [loadingProfiles, setLoadingProfiles] = useState(false);
  const [selectedProfileId, setSelectedProfileId] = useState<number | null>(null);
  const [checkedProfileIds, setCheckedProfileIds] = useState<Set<number>>(() => new Set());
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

  useEffect(() => {
    selectedProfileIdRef.current = selectedProfileId;
  }, [selectedProfileId]);

  useEffect(() => {
    dayKeyRef.current = dayKey;
  }, [dayKey]);

  const selectSubTab = useCallback((tab: MktSubTabKey) => {
    setActiveSubTab(tab);
    setVisitedSubTabs((prev) => {
      if (prev.has(tab)) return prev;
      const next = new Set(prev);
      next.add(tab);
      return next;
    });
  }, []);

  const loadProfiles = useCallback(async () => {
    setLoadingProfiles(true);
    try {
      const list = await api.marketing.listProfiles();
      setProfiles(list);
      setSelectedProfileId((prev) => {
        if (prev !== null && list.some((p) => p.profileId === prev)) return prev;
        return list[0]?.profileId ?? null;
      });
      setCheckedProfileIds((prev) => {
        const validIds = new Set(list.map((p) => p.profileId));
        let changed = false;
        const next = new Set<number>();
        for (const id of prev) {
          if (validIds.has(id)) next.add(id);
          else changed = true;
        }
        return changed ? next : prev;
      });
    } catch (err) {
      onError(`Không tải được hồ sơ Marketing: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoadingProfiles(false);
    }
  }, [api, onError]);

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
        if (dayReqRef.current !== reqId) return;
        setDayRows(rows);
      } catch (err) {
        if (dayReqRef.current !== reqId) return;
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

  // Reload day table whenever active profile or date changes
  useEffect(() => {
    if (!sidecarConnected) return;
    void loadDayRows(selectedProfileId, dayKey);
  }, [sidecarConnected, selectedProfileId, dayKey, loadDayRows]);

  // Subscribe to Marketing live events
  useEffect(() => {
    const offStatus = api.events.onMktStatusChanged((status) => {
      const wasRunning = prevRunningRef.current;
      prevRunningRef.current = status.running;
      const shopToken = `${status.currentProfileId ?? ''}:${status.currentProgram ?? ''}:${status.currentShop ?? ''}:${status.completedShops}:${status.skippedShops}:${status.failedShops}`;
      const shopChanged = prevShopKeyRef.current !== shopToken;
      prevShopKeyRef.current = shopToken;

      setRunStatus(status);

      if (wasRunning && !status.running) {
        void loadProfiles();
        void loadDayRows(selectedProfileIdRef.current, dayKeyRef.current);
      } else if (shopChanged && status.running) {
        void loadDayRows(selectedProfileIdRef.current, dayKeyRef.current);
      }
    });

    const offLog = api.events.onMktLog((entry) => {
      setLogs((prev) => [...prev.slice(-499), entry]);
    });

    return () => {
      offStatus();
      offLog();
    };
  }, [api, loadProfiles, loadDayRows]);

  const handleToggleCheckProfile = useCallback((profileId: number) => {
    setCheckedProfileIds((prev) => {
      const next = new Set(prev);
      if (next.has(profileId)) next.delete(profileId);
      else next.add(profileId);
      return next;
    });
  }, []);

  const handleToggleCheckAll = useCallback(() => {
    setCheckedProfileIds((prev) => {
      const allSelected =
        profiles.length > 0 && profiles.every((p) => prev.has(p.profileId));
      if (allSelected) return new Set();
      return new Set(profiles.map((p) => p.profileId));
    });
  }, [profiles]);

  const handleJumpToConfig = useCallback(
    (profileId: number) => {
      setSelectedProfileId(profileId);
      selectSubTab('config');
    },
    [selectSubTab]
  );

  const handleRefreshAll = useCallback(() => {
    setNotice(null);
    onError(null);
    void loadSettings();
    void loadProfiles();
    void loadDayRows(selectedProfileId, dayKey);
  }, [loadSettings, loadProfiles, loadDayRows, selectedProfileId, dayKey, onError]);

  const handleImportProfiles = useCallback(async () => {
    onError(null);
    setNotice(null);
    try {
      const res = await api.marketing.importProfiles();
      setProfiles(res.profiles);
      setSelectedProfileId((prev) => {
        if (prev !== null && res.profiles.some((p) => p.profileId === prev)) return prev;
        return res.profiles[0]?.profileId ?? null;
      });
      setNotice({
        level: 'ok',
        text: `Đã nhập ${res.importedCount} hồ sơ mới (bỏ qua ${res.skippedCount} hồ sơ đã có).`
      });
      onProfilesMutated?.();
    } catch (err) {
      onError(`Nhập hồ sơ thất bại: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [api, onError, onProfilesMutated]);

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
          text: `Đồng bộ Hub xong — Kéo: ${res.pulled}, Gộp: ${res.merged}, Đẩy: ${res.pushed}.${warnSuffix}`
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
        const saved = await api.marketing.saveSettings(next);
        setGlobalSettings(saved);
        setNotice({ level: 'ok', text: 'Đã lưu cài đặt chung Marketing.' });
      } catch (err) {
        onError(`Lưu cài đặt chung thất bại: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [api, onError]
  );

  const handleStartRun = useCallback(
    async (profileIds: number[], programs: MktProgramKind[]) => {
      onError(null);
      setNotice(null);
      const ordered = sortProgramsByPriority(programs);
      try {
        const status = await api.marketing.startRun({
          profileIds,
          programs: ordered,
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
        selectSubTab('accounts');
        void loadDayRows(profileId, dayKeyRef.current);
      } catch (err) {
        onError(`Chạy chương trình thất bại: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [api, loadDayRows, onError, selectSubTab]
  );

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
      void api.browser.openSubaccount(profileId).catch((err) => {
        onError(`Mở Subaccount thất bại: ${err instanceof Error ? err.message : String(err)}`);
      });
    },
    [api, onError]
  );

  const handleSaveConfig = useCallback(
    async (input: MktSaveConfigInput): Promise<MktConfigDto | null> => {
      onError(null);
      try {
        const saved = await api.marketing.saveConfig(input);
        setProfiles((prev) =>
          prev.map((p) => (p.profileId === input.profileId ? { ...p, config: saved } : p))
        );
        return saved;
      } catch (err) {
        onError(`Lưu cấu hình Marketing thất bại: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      }
    },
    [api, onError]
  );

  const handleClaimOwner = useCallback(
    async (profileId: number): Promise<MktConfigDto | null> => {
      onError(null);
      try {
        const saved = await api.marketing.saveConfig({ profileId, claimOwner: true });
        setProfiles((prev) =>
          prev.map((p) => (p.profileId === profileId ? { ...p, config: saved } : p))
        );
        return saved;
      } catch (err) {
        onError(`Nhận máy chủ trì thất bại: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      }
    },
    [api, onError]
  );

  const handleResetProgress = useCallback(
    async (input: MktResetProgressInput, label: string): Promise<boolean> => {
      onError(null);
      try {
        const res = await api.marketing.resetProgress(input);
        setNotice({
          level: 'ok',
          text: `${label}: đã xoá ${res.deletedRows} dòng tiến độ.`
        });
        void loadProfiles();
        void loadDayRows(input.profileId, dayKeyRef.current);
        return true;
      } catch (err) {
        onError(`${label} thất bại: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
    },
    [api, loadDayRows, loadProfiles, onError]
  );

  return (
    <>
      <nav className="pm-subtabs" aria-label="Chức năng Marketing">
        {SUB_TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            className={`pm-subtab ${activeSubTab === tab.id ? 'active' : ''}`}
            onClick={() => selectSubTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </nav>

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

      {visitedSubTabs.has('accounts') && (
        <div className={activeSubTab === 'accounts' ? 'pm-tab-pane' : 'pm-tab-pane is-hidden'}>
          <MarketingAccountsSubTab
            sidecarConnected={sidecarConnected}
            profiles={profiles}
            loadingProfiles={loadingProfiles}
            selectedProfileId={selectedProfileId}
            checkedProfileIds={checkedProfileIds}
            globalSettings={globalSettings}
            runStatus={runStatus}
            dayKey={dayKey}
            dayRows={dayRows}
            loadingDayRows={loadingDayRows}
            logs={logs}
            onSelectProfile={setSelectedProfileId}
            onJumpToConfig={handleJumpToConfig}
            onToggleCheckProfile={handleToggleCheckProfile}
            onToggleCheckAll={handleToggleCheckAll}
            onChangeDayKey={setDayKey}
            onReloadDayRows={() => void loadDayRows(selectedProfileId, dayKey)}
            onRefreshAll={handleRefreshAll}
            onImportProfiles={handleImportProfiles}
            onSyncHub={handleSyncHub}
            onSaveSettings={handleSaveSettings}
            onStartRun={handleStartRun}
            onStopRun={handleStopRun}
            onOpenSubaccount={handleOpenSubaccount}
            onClearLogs={() => setLogs([])}
          />
        </div>
      )}

      {visitedSubTabs.has('config') && (
        <div className={activeSubTab === 'config' ? 'pm-tab-pane' : 'pm-tab-pane is-hidden'}>
          <MarketingConfigSubTab
            sidecarConnected={sidecarConnected}
            profiles={profiles}
            selectedProfileId={selectedProfileId}
            runStatus={runStatus}
            onSelectProfile={setSelectedProfileId}
            onSaveConfig={handleSaveConfig}
            onClaimOwner={handleClaimOwner}
            onResetProgress={handleResetProgress}
            onRunSingleProgram={handleRunSingleProgram}
          />
        </div>
      )}
    </>
  );
}
