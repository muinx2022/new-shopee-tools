import React, { useCallback, useEffect, useRef, useState } from 'react';
import { HarvestRunSubTab } from './HarvestRunSubTab';
import { HarvestSettingsSubTab } from './HarvestSettingsSubTab';
import {
  DEFAULT_HARVEST_SETTINGS,
  EMPTY_HARVEST_STATS,
  IDLE_HARVEST_RUN_STATUS,
  type BrowserProfileDto,
  type FlowLogEntry,
  type HarvestRunStatusDto,
  type HarvestSettingsDto,
  type HarvestSheetSummaryDto,
  type HarvestStatsDto,
  type HarvestSubTabKey
} from './types';

interface HarvestPanelProps {
  profiles: BrowserProfileDto[];
  sidecarConnected: boolean;
  onError: (msg: string | null) => void;
}

const SUB_TABS: Array<{ id: HarvestSubTabKey; label: string }> = [
  { id: 'run', label: 'Chạy cào dữ liệu' },
  { id: 'settings', label: 'Cài đặt Harvest' }
];

export function HarvestPanel({
  profiles,
  sidecarConnected,
  onError
}: HarvestPanelProps): React.ReactElement {
  const api = window.shopeeApp;

  const [activeSubTab, setActiveSubTab] = useState<HarvestSubTabKey>('run');
  const [visitedSubTabs, setVisitedSubTabs] = useState<Set<HarvestSubTabKey>>(
    () => new Set<HarvestSubTabKey>(['run'])
  );

  const [settings, setSettings] = useState<HarvestSettingsDto>(DEFAULT_HARVEST_SETTINGS);
  const [sheets, setSheets] = useState<HarvestSheetSummaryDto[]>([]);
  const [hubWarning, setHubWarning] = useState<string | null>(null);
  const [workbookWarnings, setWorkbookWarnings] = useState<string[]>([]);
  const [scanning, setScanning] = useState(false);

  const [stats, setStats] = useState<HarvestStatsDto>(EMPTY_HARVEST_STATS);
  const [loadingStats, setLoadingStats] = useState(false);

  const [runStatus, setRunStatus] = useState<HarvestRunStatusDto>(IDLE_HARVEST_RUN_STATUS);
  const [logs, setLogs] = useState<FlowLogEntry[]>([]);
  const [notice, setNotice] = useState<{ level: 'ok' | 'warn' | 'info'; text: string } | null>(null);

  const settingsRef = useRef<HarvestSettingsDto>(settings);
  const prevRunningRef = useRef(false);
  const prevCountersRef = useRef('');
  const scanReqRef = useRef(0);

  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  const selectSubTab = useCallback((tab: HarvestSubTabKey) => {
    setActiveSubTab(tab);
    setVisitedSubTabs((prev) => {
      if (prev.has(tab)) return prev;
      const next = new Set(prev);
      next.add(tab);
      return next;
    });
  }, []);

  const loadStats = useCallback(async () => {
    setLoadingStats(true);
    try {
      const nextStats = await api.harvest.getStats();
      setStats(nextStats);
    } catch (err) {
      onError(`Không tải được bộ đếm Harvest: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoadingStats(false);
    }
  }, [api, onError]);

  const scanWorkbook = useCallback(
    async (workbookPathOverride?: string, maxAgeDaysOverride?: number) => {
      const targetPath = (workbookPathOverride ?? settingsRef.current.workbookPath).trim();
      if (!targetPath) {
        setSheets([]);
        setHubWarning(null);
        setWorkbookWarnings([]);
        return;
      }
      const reqId = ++scanReqRef.current;
      setScanning(true);
      onError(null);
      try {
        const res = await api.harvest.scanWorkbook({
          workbookPath: targetPath,
          maxAgeDays: maxAgeDaysOverride ?? settingsRef.current.maxAgeDays
        });
        if (scanReqRef.current !== reqId) return;
        setSheets(res.sheets);
        setHubWarning(res.hubWarning);
        setWorkbookWarnings(res.warnings ?? []);
      } catch (err) {
        if (scanReqRef.current !== reqId) return;
        setSheets([]);
        setHubWarning(null);
        setWorkbookWarnings([]);
        onError(`Quét file Excel thất bại: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        if (scanReqRef.current === reqId) {
          setScanning(false);
        }
      }
    },
    [api, onError]
  );

  const loadInitial = useCallback(async () => {
    try {
      const loaded = await api.harvest.getSettings();
      setSettings(loaded);
      settingsRef.current = loaded;
      if (loaded.workbookPath.trim()) {
        void scanWorkbook(loaded.workbookPath, loaded.maxAgeDays);
      }
    } catch (err) {
      onError(`Không tải được cài đặt Harvest: ${err instanceof Error ? err.message : String(err)}`);
    }
    void loadStats();
    try {
      const st = await api.harvest.getRunStatus();
      setRunStatus(st);
      prevRunningRef.current = st.running;
    } catch {
      // ignore startup race
    }
  }, [api, loadStats, onError, scanWorkbook]);

  useEffect(() => {
    if (!sidecarConnected) return;
    void loadInitial();
  }, [sidecarConnected, loadInitial]);

  useEffect(() => {
    const offStatus = api.events.onHarvestStatusChanged((status) => {
      const wasRunning = prevRunningRef.current;
      prevRunningRef.current = status.running;
      const counterToken = `${status.saved}:${status.rejected}:${status.failed}:${status.processed}`;
      const countersChanged = prevCountersRef.current !== counterToken;
      prevCountersRef.current = counterToken;

      setRunStatus(status);

      if (wasRunning && !status.running) {
        void loadStats();
        if (settingsRef.current.workbookPath.trim()) {
          void scanWorkbook(settingsRef.current.workbookPath, settingsRef.current.maxAgeDays);
        }
      } else if (status.running && countersChanged) {
        void loadStats();
      }
    });

    const offLog = api.events.onHarvestLog((entry) => {
      setLogs((prev) => [...prev.slice(-499), entry]);
    });

    return () => {
      offStatus();
      offLog();
    };
  }, [api, loadStats, scanWorkbook]);

  const handleSaveSettings = useCallback(
    async (
      next: HarvestSettingsDto,
      opts?: { rescan?: boolean; noticeText?: string }
    ): Promise<HarvestSettingsDto | null> => {
      onError(null);
      try {
        const saved = await api.harvest.saveSettings(next);
        setSettings(saved);
        settingsRef.current = saved;
        if (opts?.noticeText) {
          setNotice({ level: 'ok', text: opts.noticeText });
        }
        if (opts?.rescan && saved.workbookPath.trim()) {
          await scanWorkbook(saved.workbookPath, saved.maxAgeDays);
        }
        return saved;
      } catch (err) {
        onError(`Lưu cài đặt Harvest thất bại: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      }
    },
    [api, onError, scanWorkbook]
  );

  const handlePickWorkbook = useCallback(async () => {
    onError(null);
    setNotice(null);
    try {
      const picked = await api.harvest.pickWorkbook(settingsRef.current.workbookPath || undefined);
      if (!picked) return;
      const saved = await handleSaveSettings(
        { ...settingsRef.current, workbookPath: picked },
        { rescan: true, noticeText: `Đã chọn file Excel: ${picked}` }
      );
      if (!saved) return;
    } catch (err) {
      onError(`Chọn file Excel thất bại: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [api, handleSaveSettings, onError]);

  const handlePickDirectory = useCallback(
    async (defaultPath?: string, title?: string): Promise<string | null> => {
      onError(null);
      try {
        return await api.harvest.pickDirectory(defaultPath, title);
      } catch (err) {
        onError(`Chọn thư mục thất bại: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      }
    },
    [api, onError]
  );

  const handleStartRun = useCallback(
    async (input: {
      profileIds: number[];
      sheetKeys: string[];
      workbookPath: string;
      maxAgeDays: number;
    }) => {
      onError(null);
      setNotice(null);
      try {
        const status = await api.harvest.startRun(input);
        setRunStatus(status);
        prevRunningRef.current = status.running;
      } catch (err) {
        onError(`Bắt đầu cào thất bại: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [api, onError]
  );

  const handleStopRun = useCallback(async () => {
    onError(null);
    try {
      const res = await api.harvest.stopRun();
      setNotice({ level: res.ok ? 'info' : 'warn', text: res.message || 'Đã gửi yêu cầu dừng.' });
    } catch (err) {
      onError(`Dừng cào thất bại: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [api, onError]);

  const handleRetrySkipped = useCallback(
    async (input: { workbookPath: string; sheetKeys: string[] }) => {
      onError(null);
      setNotice(null);
      try {
        const res = await api.harvest.retrySkipped(input);
        setNotice({
          level: 'ok',
          text: `Đã mở lại ${res.clearedFailed} dòng đã bỏ (trên ${res.totalKeys} khóa).`
        });
        await scanWorkbook(input.workbookPath, settingsRef.current.maxAgeDays);
      } catch (err) {
        onError(`Cào lại dòng đã bỏ thất bại: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [api, onError, scanWorkbook]
  );

  const handleResetSheets = useCallback(
    async (input: { workbookPath: string; sheetKeys: string[] }) => {
      onError(null);
      setNotice(null);
      try {
        const res = await api.harvest.resetSheets(input);
        setNotice({
          level: 'ok',
          text: `Đã reset ${res.clearedDone} dòng xong và ${res.clearedFailed} dòng đã bỏ (trên ${res.totalKeys} khóa).`
        });
        await scanWorkbook(input.workbookPath, settingsRef.current.maxAgeDays);
      } catch (err) {
        onError(`Reset sheet thất bại: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [api, onError, scanWorkbook]
  );

  const handleFlushOutbox = useCallback(async () => {
    onError(null);
    setNotice(null);
    try {
      const res = await api.harvest.flushOutbox();
      setNotice({
        level: res.failed > 0 ? 'warn' : 'ok',
        text: res.drained
          ? `Đã đẩy xong hàng đợi lên Hub (còn chờ: ${res.pending}, lỗi: ${res.failed}).`
          : `Chưa xả hết hàng đợi (còn chờ: ${res.pending}, lỗi: ${res.failed})${res.lastError ? ` · ${res.lastError}` : ''}.`
      });
      await loadStats();
    } catch (err) {
      onError(`Đẩy hàng đợi lên Hub thất bại: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [api, loadStats, onError]);

  const handleRequeueFailed = useCallback(async () => {
    onError(null);
    setNotice(null);
    try {
      const res = await api.harvest.requeueFailed();
      setNotice({
        level: 'info',
        text: `Đã xếp lại ${res.requeued} mục lỗi vào hàng đợi.`
      });
      await loadStats();
    } catch (err) {
      onError(`Đẩy lại mục lỗi thất bại: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [api, loadStats, onError]);

  const handleOpenLogin = useCallback(
    (profileId: number) => {
      onError(null);
      void api.browser.openUrl(profileId, 'https://shopee.vn/buyer/login').catch((err) => {
        onError(`Mở trang đăng nhập thất bại: ${err instanceof Error ? err.message : String(err)}`);
      });
    },
    [api, onError]
  );

  return (
    <>
      <nav className="pm-subtabs" aria-label="Chức năng Scrape Data & Harvest">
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
        <div className={`hv-notice hv-notice-${notice.level}`}>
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

      {visitedSubTabs.has('run') && (
        <div className={activeSubTab === 'run' ? 'pm-tab-pane' : 'pm-tab-pane is-hidden'}>
          <HarvestRunSubTab
            sidecarConnected={sidecarConnected}
            profiles={profiles}
            settings={settings}
            sheets={sheets}
            hubWarning={hubWarning}
            workbookWarnings={workbookWarnings}
            scanning={scanning}
            stats={stats}
            loadingStats={loadingStats}
            runStatus={runStatus}
            logs={logs}
            onPickWorkbook={handlePickWorkbook}
            onScanWorkbook={(override) => scanWorkbook(override)}
            onSaveSettings={handleSaveSettings}
            onStartRun={handleStartRun}
            onStopRun={handleStopRun}
            onRetrySkipped={handleRetrySkipped}
            onResetSheets={handleResetSheets}
            onFlushOutbox={handleFlushOutbox}
            onRequeueFailed={handleRequeueFailed}
            onRefreshStats={loadStats}
            onOpenLogin={handleOpenLogin}
            onClearLogs={() => setLogs([])}
            onError={onError}
          />
        </div>
      )}

      {visitedSubTabs.has('settings') && (
        <div className={activeSubTab === 'settings' ? 'pm-tab-pane' : 'pm-tab-pane is-hidden'}>
          <HarvestSettingsSubTab
            sidecarConnected={sidecarConnected}
            profiles={profiles}
            settings={settings}
            onSaveSettings={handleSaveSettings}
            onPickDirectory={handlePickDirectory}
          />
        </div>
      )}
    </>
  );
}
