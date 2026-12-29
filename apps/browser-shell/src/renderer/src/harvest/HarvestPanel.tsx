import React, { useCallback, useEffect, useRef, useState } from 'react';
import { HarvestAccountsSubTab } from './HarvestAccountsSubTab';
import { HarvestCheckAccountSubTab } from './HarvestCheckAccountSubTab';
import { HarvestRunSubTab } from './HarvestRunSubTab';
import { HarvestSettingsSubTab } from './HarvestSettingsSubTab';
import {
  DEFAULT_HARVEST_CHECK_SETTINGS,
  DEFAULT_HARVEST_SETTINGS,
  EMPTY_HARVEST_ACCOUNTS_BUNDLE,
  EMPTY_HARVEST_STATS,
  IDLE_HARVEST_CHECK_STATUS,
  IDLE_HARVEST_RUN_STATUS,
  type FlowLogEntry,
  type HarvestAccountsBundleDto,
  type HarvestAccountSessionStatus,
  type HarvestCheckOkRowDto,
  type HarvestCheckRunStatusDto,
  type HarvestCheckSettingsDto,
  type HarvestRunStatusDto,
  type HarvestSettingsDto,
  type HarvestSheetSummaryDto,
  type HarvestStatsDto,
  type HarvestSubTabKey
} from './types';

interface HarvestPanelProps {
  sidecarConnected: boolean;
  onError: (msg: string | null) => void;
}

const SUB_TABS: Array<{ id: HarvestSubTabKey; label: string }> = [
  { id: 'run', label: 'Chạy cào dữ liệu' },
  { id: 'accounts', label: 'Tài khoản & KiotProxy' },
  { id: 'check', label: 'Check Acc' },
  { id: 'settings', label: 'Cài đặt Harvest' }
];

export function HarvestPanel({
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

  const [accountsBundle, setAccountsBundle] = useState<HarvestAccountsBundleDto>(
    EMPTY_HARVEST_ACCOUNTS_BUNDLE
  );
  const [sessionStatuses, setSessionStatuses] = useState<
    Record<number, HarvestAccountSessionStatus>
  >({});

  const [checkSettings, setCheckSettings] = useState<HarvestCheckSettingsDto>(
    DEFAULT_HARVEST_CHECK_SETTINGS
  );
  const [checkOkRows, setCheckOkRows] = useState<HarvestCheckOkRowDto[]>([]);
  const [checkStatus, setCheckStatus] = useState<HarvestCheckRunStatusDto>(
    IDLE_HARVEST_CHECK_STATUS
  );
  const [checkLogs, setCheckLogs] = useState<FlowLogEntry[]>([]);

  const [runStatus, setRunStatus] = useState<HarvestRunStatusDto>(IDLE_HARVEST_RUN_STATUS);
  const [logs, setLogs] = useState<FlowLogEntry[]>([]);
  const [notice, setNotice] = useState<{ level: 'ok' | 'warn' | 'info'; text: string } | null>(null);

  const settingsRef = useRef<HarvestSettingsDto>(settings);
  const prevRunningRef = useRef(false);
  const prevCheckRunningRef = useRef(false);
  const prevCountersRef = useRef('');
  const prevAccountFlagsRef = useRef('');
  const scanReqRef = useRef(0);

  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  const selectSubTab = useCallback((tab: HarvestSubTabKey) => {
    setActiveSubTab(tab);
    if (tab === 'accounts') {
      void reloadAccountsBundle(false);
    }
    setVisitedSubTabs((prev) => {
      if (prev.has(tab)) return prev;
      const next = new Set(prev);
      next.add(tab);
      return next;
    });
  }, []);

  const showNotice = useCallback((level: 'ok' | 'warn' | 'info', text: string) => {
    setNotice({ level, text });
  }, []);

  const refreshSessions = useCallback(
    async (ids?: number[]) => {
      try {
        const statuses = await api.harvest.getAccountSessionStatuses(ids);
        setSessionStatuses(statuses);
      } catch {
        // ignore transient errors
      }
    },
    [api]
  );

  const reloadAccountsBundle = useCallback(
    async (shouldRefreshSessions = true) => {
      try {
        const nextBundle = await api.harvest.getAccountsBundle();
        setAccountsBundle(nextBundle);
        if (shouldRefreshSessions) {
          void refreshSessions(nextBundle.accounts.map((a) => a.id));
        }
      } catch (err) {
        onError(
          `Không tải được kho tài khoản Buyer: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    },
    [api, onError, refreshSessions]
  );

  const reloadCheckOk = useCallback(async () => {
    try {
      const rows = await api.harvest.listCheckOkAccounts();
      setCheckOkRows(rows);
    } catch (err) {
      onError(
        `Không tải được danh sách TK OK: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }, [api, onError]);

  const loadCheckSettings = useCallback(async () => {
    try {
      const cfg = await api.harvest.getCheckSettings();
      setCheckSettings(cfg);
    } catch {
      // ignore startup race
    }
  }, [api]);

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
    void reloadAccountsBundle(true);
    void loadCheckSettings();
    void reloadCheckOk();
    try {
      const st = await api.harvest.getRunStatus();
      setRunStatus(st);
      prevRunningRef.current = st.running;
    } catch {
      // ignore startup race
    }
    try {
      const chkSt = await api.harvest.getCheckAccountsStatus();
      setCheckStatus(chkSt);
      prevCheckRunningRef.current = chkSt.running;
    } catch {
      // ignore startup race
    }
  }, [api, loadCheckSettings, loadStats, onError, reloadAccountsBundle, reloadCheckOk, scanWorkbook]);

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

      const accountFlagToken = [
        ...(status.failedAccountIds ?? []),
        '|',
        ...(status.quarantinedAccountIds ?? []),
        '|',
        ...(status.loginRequiredProfileIds ?? [])
      ].join(',');
      const accountFlagsChanged = prevAccountFlagsRef.current !== accountFlagToken;
      prevAccountFlagsRef.current = accountFlagToken;

      setRunStatus(status);

      if (wasRunning && !status.running) {
        void loadStats();
        void reloadAccountsBundle(true);
        if (settingsRef.current.workbookPath.trim()) {
          void scanWorkbook(settingsRef.current.workbookPath, settingsRef.current.maxAgeDays);
        }
      } else if (status.running) {
        if (countersChanged) void loadStats();
        if (accountFlagsChanged) void reloadAccountsBundle(false);
      } else if (accountFlagsChanged) {
        void reloadAccountsBundle(false);
      }
    });

    const offLog = api.events.onHarvestLog((entry) => {
      setLogs((prev) => [...prev.slice(-499), entry]);
    });

    const offCheckStatus = api.events.onHarvestCheckStatusChanged((status) => {
      const wasRunning = prevCheckRunningRef.current;
      prevCheckRunningRef.current = status.running;
      setCheckStatus(status);
      if (wasRunning && !status.running) {
        void reloadCheckOk();
        void loadCheckSettings();
      }
    });

    const offCheckLog = api.events.onHarvestCheckLog((entry) => {
      setCheckLogs((prev) => [...prev.slice(-499), entry]);
    });

    return () => {
      offStatus();
      offLog();
      offCheckStatus();
      offCheckLog();
    };
  }, [api, loadCheckSettings, loadStats, reloadAccountsBundle, reloadCheckOk, scanWorkbook]);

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

  const handleSwitchErrorAccount = useCallback(
    async (accountId: number, currentUrl?: string | null) => {
      onError(null);
      setNotice(null);
      try {
        const res = await api.harvest.switchErrorAccount({
          accountId,
          currentUrl: currentUrl ?? null
        });
        setNotice({ level: 'info', text: res.message });
        await reloadAccountsBundle(false);
      } catch (err) {
        onError(`Đổi acc thất bại: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [api, onError, reloadAccountsBundle]
  );

  const handleStartRun = useCallback(
    async (input: {
      accountIds?: number[] | null;
      sheetKeys: string[];
      workbookPath: string;
      maxAgeDays: number;
      parallelCount?: number;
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

  const handleOpenAccountBrowser = useCallback(
    async (
      accountId: number,
      target: 'login' | 'captcha' | 'home' = 'login',
      autoLogin = false
    ) => {
      onError(null);
      try {
        const res = await api.harvest.openAccountBrowser({ accountId, target, autoLogin });
        setNotice({ level: res.ok ? 'ok' : 'warn', text: res.message });
        void refreshSessions([accountId]);
      } catch (err) {
        onError(
          `Mở trình duyệt Buyer thất bại: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    },
    [api, onError, refreshSessions]
  );

  const handleSaveCheckSettings = useCallback(
    async (next: HarvestCheckSettingsDto) => {
      const saved = await api.harvest.saveCheckSettings(next);
      setCheckSettings(saved);
    },
    [api]
  );

  const isSlotBusy = runStatus.running || checkStatus.running;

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
            accountsBundle={accountsBundle}
            settings={settings}
            sheets={sheets}
            hubWarning={hubWarning}
            workbookWarnings={workbookWarnings}
            scanning={scanning}
            stats={stats}
            loadingStats={loadingStats}
            runStatus={runStatus}
            isSlotBusy={isSlotBusy}
            logs={logs}
            onPickWorkbook={handlePickWorkbook}
            onScanWorkbook={(override) => scanWorkbook(override)}
            onSaveSettings={handleSaveSettings}
            onStartRun={handleStartRun}
            onStopRun={handleStopRun}
            onSwitchErrorAccount={handleSwitchErrorAccount}
            onRetrySkipped={handleRetrySkipped}
            onResetSheets={handleResetSheets}
            onFlushOutbox={handleFlushOutbox}
            onRequeueFailed={handleRequeueFailed}
            onRefreshStats={loadStats}
            onOpenAccountBrowser={handleOpenAccountBrowser}
            onNavigateToAccounts={() => selectSubTab('accounts')}
            onClearLogs={() => setLogs([])}
            onError={onError}
          />
        </div>
      )}

      {visitedSubTabs.has('accounts') && (
        <div className={activeSubTab === 'accounts' ? 'pm-tab-pane' : 'pm-tab-pane is-hidden'}>
          <HarvestAccountsSubTab
            sidecarConnected={sidecarConnected}
            bundle={accountsBundle}
            sessionStatuses={sessionStatuses}
            runStatus={runStatus}
            onReloadBundle={reloadAccountsBundle}
            onRefreshSessions={() => refreshSessions()}
            onOpenAccountBrowser={handleOpenAccountBrowser}
            onError={onError}
            onNotice={showNotice}
          />
        </div>
      )}

      {visitedSubTabs.has('check') && (
        <div className={activeSubTab === 'check' ? 'pm-tab-pane' : 'pm-tab-pane is-hidden'}>
          <HarvestCheckAccountSubTab
            sidecarConnected={sidecarConnected}
            poolRawText={accountsBundle.proxyPool.rawText}
            poolRegion={accountsBundle.proxyPool.region}
            poolProxyType={accountsBundle.proxyPool.proxyType}
            checkSettings={checkSettings}
            checkOkRows={checkOkRows}
            checkStatus={checkStatus}
            isSlotBusy={isSlotBusy}
            checkLogs={checkLogs}
            onSaveCheckSettings={handleSaveCheckSettings}
            onReloadCheckOk={reloadCheckOk}
            onReloadAccountsBundle={reloadAccountsBundle}
            onClearCheckLogs={() => setCheckLogs([])}
            onError={onError}
            onNotice={showNotice}
          />
        </div>
      )}

      {visitedSubTabs.has('settings') && (
        <div className={activeSubTab === 'settings' ? 'pm-tab-pane' : 'pm-tab-pane is-hidden'}>
          <HarvestSettingsSubTab
            sidecarConnected={sidecarConnected}
            accountsBundle={accountsBundle}
            settings={settings}
            onSaveSettings={handleSaveSettings}
            onPickDirectory={handlePickDirectory}
            onNavigateToAccounts={() => selectSubTab('accounts')}
          />
        </div>
      )}
    </>
  );
}
