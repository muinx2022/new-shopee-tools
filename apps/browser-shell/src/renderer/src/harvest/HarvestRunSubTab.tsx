import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  buildSheetRangeKey,
  formatHarvestLogTime,
  parseStrictIntHv,
  type FlowLogEntry,
  type HarvestAccountsBundleDto,
  type HarvestRunStatusDto,
  type HarvestSettingsDto,
  type HarvestSheetProgressDto,
  type HarvestSheetRangeDto,
  type HarvestSheetSummaryDto,
  type HarvestStatsDto
} from './types';

interface HarvestRunSubTabProps {
  sidecarConnected: boolean;
  accountsBundle: HarvestAccountsBundleDto;
  settings: HarvestSettingsDto;
  sheets: HarvestSheetSummaryDto[];
  hubWarning: string | null;
  workbookWarnings: string[];
  scanning: boolean;
  stats: HarvestStatsDto;
  loadingStats: boolean;
  runStatus: HarvestRunStatusDto;
  isSlotBusy?: boolean;
  logs: FlowLogEntry[];
  onPickWorkbook: () => Promise<void>;
  onScanWorkbook: (workbookPathOverride?: string) => Promise<void>;
  onSaveSettings: (
    next: HarvestSettingsDto,
    opts?: { rescan?: boolean; noticeText?: string }
  ) => Promise<HarvestSettingsDto | null>;
  onStartRun: (input: {
    accountIds?: number[] | null;
    sheetKeys: string[];
    workbookPath: string;
    maxAgeDays: number;
    parallelCount?: number;
  }) => Promise<void>;
  onStopRun: () => Promise<void>;
  onSwitchErrorAccount?: (accountId: number, currentUrl?: string | null) => Promise<void>;
  onRetrySkipped: (input: { workbookPath: string; sheetKeys: string[] }) => Promise<void>;
  onResetSheets: (input: { workbookPath: string; sheetKeys: string[] }) => Promise<void>;
  onFlushOutbox: () => Promise<void>;
  onRequeueFailed: () => Promise<void>;
  onRefreshStats: () => Promise<void>;
  onOpenAccountBrowser: (
    accountId: number,
    target?: 'login' | 'captcha' | 'home',
    autoLogin?: boolean
  ) => Promise<void>;
  onNavigateToAccounts: () => void;
  onClearLogs: () => void;
  onError: (msg: string | null) => void;
}

type LogFilter = 'all' | 'info' | 'success' | 'warn' | 'error';

interface RangeDraft {
  fromRow: string;
  toRow: string;
}

export function HarvestRunSubTab({
  sidecarConnected,
  accountsBundle,
  settings,
  sheets,
  hubWarning,
  workbookWarnings,
  scanning,
  stats,
  loadingStats,
  runStatus,
  isSlotBusy = false,
  logs,
  onPickWorkbook,
  onScanWorkbook,
  onSaveSettings,
  onStartRun,
  onStopRun,
  onSwitchErrorAccount,
  onRetrySkipped,
  onResetSheets,
  onFlushOutbox,
  onRequeueFailed,
  onRefreshStats,
  onOpenAccountBrowser,
  onNavigateToAccounts,
  onClearLogs,
  onError
}: HarvestRunSubTabProps): React.ReactElement {
  const [workbookDraft, setWorkbookDraft] = useState(settings.workbookPath);
  const [parallelDraft, setParallelDraft] = useState(String(settings.parallelCount ?? 1));
  const [batchFromDraft, setBatchFromDraft] = useState('1');
  const [batchToDraft, setBatchToDraft] = useState('0');
  const [rowDrafts, setRowDrafts] = useState<Record<string, RangeDraft>>({});
  const [rangeErr, setRangeErr] = useState<string | null>(null);

  const [accountSelectionMode, setAccountSelectionMode] = useState<'all' | 'subset'>('all');
  const [selectedAccountIds, setSelectedAccountIds] = useState<Set<number>>(() => new Set());

  const [starting, setStarting] = useState(false);
  const [busyAction, setBusyAction] = useState<
    | 'pick'
    | 'scan'
    | 'batch'
    | 'row'
    | 'toggle'
    | 'stop'
    | 'switchAcc'
    | 'retry'
    | 'reset'
    | 'flush'
    | 'requeue'
    | null
  >(null);

  useEffect(() => {
    if (runStatus.running) {
      setStarting(false);
    }
  }, [runStatus.running]);

  const [logOpen, setLogOpen] = useState(true);
  const [logFilter, setLogFilter] = useState<LogFilter>('all');
  const logEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setWorkbookDraft(settings.workbookPath);
  }, [settings.workbookPath]);

  useEffect(() => {
    setParallelDraft(String(settings.parallelCount ?? 1));
  }, [settings.parallelCount]);

  const usableAccounts = useMemo(
    () => accountsBundle.accounts.filter((a) => !a.disabled),
    [accountsBundle.accounts]
  );

  useEffect(() => {
    const valid = new Set(usableAccounts.map((a) => a.id));
    setSelectedAccountIds((prev) => {
      let changed = false;
      const next = new Set<number>();
      for (const id of prev) {
        if (valid.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [usableAccounts]);

  useEffect(() => {
    setRowDrafts((prev) => {
      const next: Record<string, RangeDraft> = {};
      for (const s of sheets) {
        const savedRange =
          settings.sheetRanges[s.sheetKey] ??
          settings.sheetRanges[buildSheetRangeKey(settings.workbookPath, s.sheet)];
        const fromVal = savedRange ? savedRange.fromRow : s.fromRow;
        const toVal = savedRange ? savedRange.toRow : s.toRow;
        next[s.sheetKey] = {
          fromRow: String(fromVal || 1),
          toRow: String(toVal ?? 0)
        };
      }
      const prevKeys = Object.keys(prev);
      const nextKeys = Object.keys(next);
      if (
        prevKeys.length === nextKeys.length &&
        nextKeys.every(
          (k) => prev[k] && prev[k].fromRow === next[k].fromRow && prev[k].toRow === next[k].toRow
        )
      ) {
        return prev;
      }
      return next;
    });
  }, [sheets, settings.sheetRanges, settings.workbookPath]);

  const flaggedAccounts = useMemo(() => {
    const byId = new Map(accountsBundle.accounts.map((a) => [a.id, a]));
    const seen = new Set<number>();
    const list: Array<{ id: number; name: string; kind: 'captcha' | 'login' }> = [];
    for (const id of runStatus.quarantinedAccountIds ?? []) {
      if (seen.has(id)) continue;
      seen.add(id);
      const acc = byId.get(id);
      list.push({
        id,
        name: acc?.displayName ?? `Buyer #${id}`,
        kind: acc?.captchaUrl ? 'captcha' : 'login'
      });
    }
    for (const id of runStatus.loginRequiredProfileIds ?? []) {
      if (seen.has(id)) continue;
      seen.add(id);
      const acc = byId.get(id);
      list.push({
        id,
        name: acc?.displayName ?? `Buyer #${id}`,
        kind: acc?.captchaUrl ? 'captcha' : 'login'
      });
    }
    return list;
  }, [accountsBundle.accounts, runStatus.quarantinedAccountIds, runStatus.loginRequiredProfileIds]);

  const uncheckedSet = useMemo(
    () => new Set(settings.uncheckedSheetKeys),
    [settings.uncheckedSheetKeys]
  );

  const checkedSheets = useMemo(
    () => sheets.filter((s) => !uncheckedSet.has(s.sheetKey)),
    [sheets, uncheckedSet]
  );

  const checkedSheetKeys = useMemo(
    () => checkedSheets.map((s) => s.sheetKey),
    [checkedSheets]
  );

  const allSheetsChecked = sheets.length > 0 && checkedSheets.length === sheets.length;

  const sheetProgressMap = useMemo(() => {
    const map = new Map<string, HarvestSheetProgressDto>();
    for (const sp of runStatus.sheetProgress) {
      map.set(sp.sheetKey, sp);
    }
    return map;
  }, [runStatus.sheetProgress]);

  const totalStatsRow = useMemo(() => {
    let total = 0;
    let done = 0;
    let todo = 0;
    let skipped = 0;
    for (const s of checkedSheets) {
      total += s.totalDataRows;
      done += s.doneRows;
      todo += s.todoRows;
      skipped += s.skippedRows;
    }
    return { total, done, todo, skipped };
  }, [checkedSheets]);

  const filteredLogs = useMemo(() => {
    if (logFilter === 'all') return logs;
    return logs.filter((entry) => entry.level === logFilter);
  }, [logs, logFilter]);

  useEffect(() => {
    if (logOpen && filteredLogs.length > 0) {
      logEndRef.current?.scrollIntoView({ block: 'end' });
    }
  }, [filteredLogs.length, logOpen]);

  const effectiveWorkbookPath = workbookDraft.trim() || settings.workbookPath;
  const activeRunAccountIds = useMemo(() => {
    if (accountSelectionMode === 'all') return null;
    return usableAccounts.filter((a) => selectedAccountIds.has(a.id)).map((a) => a.id);
  }, [accountSelectionMode, usableAccounts, selectedAccountIds]);

  const effectiveAccountCount =
    accountSelectionMode === 'all'
      ? usableAccounts.length
      : (activeRunAccountIds?.length ?? 0);

  const toggleAccountChip = (id: number) => {
    setSelectedAccountIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handlePick = async () => {
    setBusyAction('pick');
    try {
      await onPickWorkbook();
    } finally {
      setBusyAction(null);
    }
  };

  const handleScan = async () => {
    const target = workbookDraft.trim();
    if (!target) {
      onError('Vui lòng chọn hoặc nhập đường dẫn file Excel trước khi quét.');
      return;
    }
    setBusyAction('scan');
    setRangeErr(null);
    try {
      if (target !== settings.workbookPath.trim()) {
        await onSaveSettings({ ...settings, workbookPath: target }, { rescan: false });
      }
      await onScanWorkbook(target);
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleSheet = async (sheetKey: string) => {
    const nextUnchecked = new Set(settings.uncheckedSheetKeys);
    if (nextUnchecked.has(sheetKey)) nextUnchecked.delete(sheetKey);
    else nextUnchecked.add(sheetKey);
    setBusyAction('toggle');
    try {
      await onSaveSettings(
        { ...settings, uncheckedSheetKeys: Array.from(nextUnchecked) },
        { rescan: false }
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleAllSheets = async () => {
    if (sheets.length === 0) return;
    const nextUnchecked = allSheetsChecked ? sheets.map((s) => s.sheetKey) : [];
    setBusyAction('toggle');
    try {
      await onSaveSettings(
        { ...settings, uncheckedSheetKeys: nextUnchecked },
        { rescan: false }
      );
    } finally {
      setBusyAction(null);
    }
  };

  const validateRange = (fromStr: string, toStr: string): HarvestSheetRangeDto | string => {
    const fromRow = parseStrictIntHv(fromStr);
    const toRow = parseStrictIntHv(toStr);
    if (fromRow === null || fromRow < 1) {
      return 'Từ dòng phải là số nguyên >= 1.';
    }
    if (toRow === null || toRow < 0) {
      return 'Đến dòng phải là số nguyên >= 0 (0 = tới hết).';
    }
    if (toRow > 0 && toRow < fromRow) {
      return 'Đến dòng phải >= Từ dòng (hoặc nhập 0 để lấy tới hết).';
    }
    return { fromRow, toRow };
  };

  const handleApplyBatchRange = async () => {
    if (checkedSheetKeys.length === 0) {
      setRangeErr('Chưa có sheet nào được chọn để áp dải dòng.');
      return;
    }
    const parsed = validateRange(batchFromDraft, batchToDraft);
    if (typeof parsed === 'string') {
      setRangeErr(parsed);
      return;
    }
    setRangeErr(null);
    const nextRanges = { ...settings.sheetRanges };
    for (const key of checkedSheetKeys) {
      nextRanges[key] = parsed;
    }
    setBusyAction('batch');
    try {
      await onSaveSettings(
        { ...settings, sheetRanges: nextRanges },
        {
          rescan: true,
          noticeText: `Đã áp dải dòng ${parsed.fromRow} → ${parsed.toRow === 0 ? 'hết' : parsed.toRow} cho ${checkedSheetKeys.length} sheet.`
        }
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveRowRange = async (sheet: HarvestSheetSummaryDto) => {
    const draft = rowDrafts[sheet.sheetKey] ?? {
      fromRow: String(sheet.fromRow || 1),
      toRow: String(sheet.toRow ?? 0)
    };
    const parsed = validateRange(draft.fromRow, draft.toRow);
    if (typeof parsed === 'string') {
      setRangeErr(`Sheet "${sheet.sheet}": ${parsed}`);
      return;
    }
    setRangeErr(null);
    const nextRanges = { ...settings.sheetRanges, [sheet.sheetKey]: parsed };
    setBusyAction('row');
    try {
      await onSaveSettings(
        { ...settings, sheetRanges: nextRanges },
        {
          rescan: true,
          noticeText: `Đã lưu dải dòng cho sheet "${sheet.sheet}".`
        }
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleStart = async () => {
    if (!effectiveWorkbookPath) {
      onError('Vui lòng chọn file Excel trước khi bắt đầu cào.');
      return;
    }
    if (checkedSheetKeys.length === 0) {
      onError('Vui lòng chọn ít nhất 1 sheet để cào.');
      return;
    }
    if (effectiveAccountCount === 0) {
      onError('Vui lòng thêm hoặc chọn ít nhất 1 tài khoản Shopee Buyer khả dụng.');
      return;
    }
    const parsedParallel = parseStrictIntHv(parallelDraft);
    const parallelCount = Math.max(1, Math.min(5, parsedParallel ?? settings.parallelCount ?? 1));
    setParallelDraft(String(parallelCount));
    setStarting(true);
    try {
      if (parallelCount !== (settings.parallelCount ?? 1)) {
        await onSaveSettings(
          { ...settings, parallelCount },
          { rescan: false }
        );
      }
      await onStartRun({
        accountIds: activeRunAccountIds,
        sheetKeys: checkedSheetKeys,
        workbookPath: effectiveWorkbookPath,
        maxAgeDays: settings.maxAgeDays,
        parallelCount
      });
    } finally {
      setStarting(false);
    }
  };

  const handleStop = async () => {
    setBusyAction('stop');
    try {
      await onStopRun();
    } finally {
      setBusyAction(null);
    }
  };

  const handleRetrySkipped = async () => {
    if (!effectiveWorkbookPath) {
      onError('Vui lòng chọn file Excel trước khi cào lại dòng đã bỏ.');
      return;
    }
    setBusyAction('retry');
    try {
      await onRetrySkipped({
        workbookPath: effectiveWorkbookPath,
        sheetKeys: checkedSheetKeys
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleResetSheets = async () => {
    if (!effectiveWorkbookPath) {
      onError('Vui lòng chọn file Excel trước khi reset sheet.');
      return;
    }
    if (checkedSheetKeys.length === 0) {
      onError('Vui lòng chọn ít nhất 1 sheet để reset.');
      return;
    }
    const ok = window.confirm(
      `Reset trạng thái đã xong / đã bỏ của ${checkedSheetKeys.length} sheet đã chọn?\nCác dòng này sẽ được cào lại ở lần chạy tiếp theo.`
    );
    if (!ok) return;
    setBusyAction('reset');
    try {
      await onResetSheets({
        workbookPath: effectiveWorkbookPath,
        sheetKeys: checkedSheetKeys
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleFlush = async () => {
    setBusyAction('flush');
    try {
      await onFlushOutbox();
    } finally {
      setBusyAction(null);
    }
  };

  const handleRequeue = async () => {
    setBusyAction('requeue');
    try {
      await onRequeueFailed();
    } finally {
      setBusyAction(null);
    }
  };

  const displayHubWarning = hubWarning || runStatus.hubWarning;
  const activeAccountDisplay = runStatus.currentAccountName || runStatus.currentProfileName;
  const showProgressBanner =
    runStatus.running ||
    runStatus.blockedByVerify ||
    Boolean(runStatus.summaryText) ||
    runStatus.processed > 0 ||
    flaggedAccounts.length > 0;

  return (
    <>
      {/* Excel Workbook Bar */}
      <section className="card">
        <div className="card-title-row">
          <span className="card-title">File Excel nguồn</span>
          <span className="muted">Hạn dữ liệu: {settings.maxAgeDays} ngày</span>
        </div>

        <div className="hv-workbook-bar">
          <input
            className="input mono hv-workbook-input"
            value={workbookDraft}
            onChange={(e) => setWorkbookDraft(e.target.value)}
            placeholder="Đường dẫn file .xlsx chứa cột link Shopee..."
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void handleScan();
              }
            }}
          />
          <button
            type="button"
            className="btn btn-xs"
            disabled={!sidecarConnected || busyAction !== null || scanning}
            onClick={() => void handlePick()}
          >
            Chọn file Excel...
          </button>
          <button
            type="button"
            className="btn btn-xs btn-primary"
            disabled={!sidecarConnected || busyAction !== null || scanning || !workbookDraft.trim()}
            onClick={() => void handleScan()}
          >
            {scanning ? 'Đang quét...' : 'Quét lại'}
          </button>
        </div>

        {displayHubWarning && (
          <div className="hv-warn-banner" role="alert">
            <strong>⚠ Cảnh báo Hub:</strong> {displayHubWarning} — Hệ thống đang chạy chế độ{' '}
            <strong>offline</strong> (chỉ đối chiếu các dòng <code>done</code> cục bộ trong SQLite,{' '}
            <strong>KHÔNG</strong> coi Hub là trống).
          </div>
        )}

        {workbookWarnings.length > 0 && (
          <div className="hv-warnings-list">
            {workbookWarnings.map((w, idx) => (
              <div key={`${idx}-${w}`} className="hv-warning-item">
                ⚠ {w}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Batch Row Range & Sheet Table */}
      <section className="card">
        <div className="card-title-row">
          <span className="card-title">
            Danh sách Sheet ({checkedSheets.length}/{sheets.length} đã chọn)
          </span>
          {sheets.length > 0 && (
            <span className="muted hv-tabular">
              Tổng: {totalStatsRow.total} · Xong: {totalStatsRow.done} · Cần cào: {totalStatsRow.todo} · Đã bỏ:{' '}
              {totalStatsRow.skipped}
            </span>
          )}
        </div>

        <div className="hv-batch-bar">
          <label className="hv-inline-field">
            <span>Từ dòng</span>
            <input
              type="number"
              min={1}
              step={1}
              className="input hv-num-input"
              value={batchFromDraft}
              onChange={(e) => setBatchFromDraft(e.target.value)}
            />
          </label>
          <label className="hv-inline-field">
            <span>Đến dòng (0 = hết)</span>
            <input
              type="number"
              min={0}
              step={1}
              className="input hv-num-input"
              value={batchToDraft}
              onChange={(e) => setBatchToDraft(e.target.value)}
            />
          </label>
          <button
            type="button"
            className="btn btn-xs"
            disabled={!sidecarConnected || busyAction !== null || checkedSheetKeys.length === 0}
            onClick={() => void handleApplyBatchRange()}
          >
            Áp dải cho sheet đã chọn
          </button>
        </div>
        {rangeErr && <div className="hv-inline-error">{rangeErr}</div>}

        <div className="hv-table-wrap">
          <table className="hv-table">
            <thead>
              <tr>
                <th style={{ width: 28 }}>
                  <input
                    type="checkbox"
                    checked={allSheetsChecked}
                    disabled={sheets.length === 0 || busyAction === 'toggle'}
                    onChange={() => void handleToggleAllSheets()}
                    aria-label="Chọn tất cả sheet"
                  />
                </th>
                <th>Sheet</th>
                <th style={{ width: 62 }}>Từ dòng</th>
                <th style={{ width: 68 }}>Đến dòng</th>
                <th className="hv-num-col">Tổng</th>
                <th className="hv-num-col">Đã xong</th>
                <th className="hv-num-col">Cần cào</th>
                <th className="hv-num-col">Đã bỏ</th>
                <th style={{ width: 88 }}>Tiến độ</th>
              </tr>
            </thead>
            <tbody>
              {sheets.length === 0 && (
                <tr>
                  <td colSpan={9} className="hv-empty-cell">
                    {scanning
                      ? 'Đang quét file Excel...'
                      : 'Chưa có dữ liệu sheet. Chọn file Excel và bấm "Quét lại".'}
                  </td>
                </tr>
              )}
              {sheets.map((s) => {
                const isChecked = !uncheckedSet.has(s.sheetKey);
                const draft = rowDrafts[s.sheetKey] ?? {
                  fromRow: String(s.fromRow || 1),
                  toRow: String(s.toRow ?? 0)
                };
                const savedRange =
                  settings.sheetRanges[s.sheetKey] ??
                  settings.sheetRanges[buildSheetRangeKey(settings.workbookPath, s.sheet)];
                const baseFrom = String((savedRange ? savedRange.fromRow : s.fromRow) || 1);
                const baseTo = String((savedRange ? savedRange.toRow : s.toRow) ?? 0);
                const isDirty = draft.fromRow.trim() !== baseFrom || draft.toRow.trim() !== baseTo;
                const sp = sheetProgressMap.get(s.sheetKey);

                return (
                  <tr key={s.sheetKey} className={isChecked ? '' : 'hv-row-unchecked'}>
                    <td>
                      <input
                        type="checkbox"
                        checked={isChecked}
                        disabled={busyAction === 'toggle'}
                        onChange={() => void handleToggleSheet(s.sheetKey)}
                        aria-label={`Chọn sheet ${s.sheet}`}
                      />
                    </td>
                    <td>
                      <div className="hv-sheet-name" title={s.warning ?? `Cột link: ${s.linkColumnName}`}>
                        {s.sheet}
                        {s.warning && (
                          <span className="hv-sheet-warn-dot" title={s.warning}>
                            ⚠
                          </span>
                        )}
                      </div>
                      <div className="hv-sheet-sub">{s.linkColumnName || 'link'}</div>
                    </td>
                    <td>
                      <input
                        type="number"
                        min={1}
                        step={1}
                        className="input hv-cell-num"
                        value={draft.fromRow}
                        onChange={(e) =>
                          setRowDrafts((prev) => ({
                            ...prev,
                            [s.sheetKey]: { ...draft, fromRow: e.target.value }
                          }))
                        }
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            void handleSaveRowRange(s);
                          }
                        }}
                      />
                    </td>
                    <td>
                      <div className="hv-range-cell">
                        <input
                          type="number"
                          min={0}
                          step={1}
                          className="input hv-cell-num"
                          value={draft.toRow}
                          title="0 = tới hết"
                          onChange={(e) =>
                            setRowDrafts((prev) => ({
                              ...prev,
                              [s.sheetKey]: { ...draft, toRow: e.target.value }
                            }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              void handleSaveRowRange(s);
                            }
                          }}
                        />
                        {isDirty && (
                          <button
                            type="button"
                            className="btn btn-xs btn-primary hv-save-mini"
                            title="Lưu dải dòng và quét lại"
                            disabled={busyAction !== null}
                            onClick={() => void handleSaveRowRange(s)}
                          >
                            Lưu
                          </button>
                        )}
                      </div>
                    </td>
                    <td className="hv-num-col">{s.totalDataRows}</td>
                    <td className="hv-num-col hv-tone-ok-text">{s.doneRows}</td>
                    <td className="hv-num-col hv-tone-todo-text">{s.todoRows}</td>
                    <td className="hv-num-col hv-tone-skip-text">{s.skippedRows}</td>
                    <td>
                      {sp ? (
                        <div className="hv-prog-cell">
                          <span className="hv-tabular">
                            {sp.runDone} / {sp.runTotal}
                          </span>
                          {sp.runFailed > 0 && (
                            <span className="hv-pill hv-pill-err">Lỗi {sp.runFailed}</span>
                          )}
                        </div>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* Dedicated Shopee Buyer Accounts & KiotProxy Pool Card */}
      <section className="card hv-buyer-card">
        <div className="card-title-row">
          <span className="card-title">Kho Acc Shopee Buyer &amp; KiotProxy</span>
          <button
            type="button"
            className="btn btn-xs"
            onClick={onNavigateToAccounts}
          >
            Quản lý Acc &amp; KiotProxy
          </button>
        </div>

        <div className="row-wrap" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
          <div style={{ fontSize: 12 }}>
            <strong>{usableAccounts.length}</strong> acc khả dụng (tổng{' '}
            <strong>{accountsBundle.accounts.length}</strong>) ·{' '}
            <span className="muted">
              Kho proxy: {accountsBundle.proxyPool.kiotCount} KiotProxy key ·{' '}
              {accountsBundle.proxyPool.staticCount} tĩnh · xoay mỗi {settings.rowsPerAccount} dòng
            </span>
          </div>
        </div>

        <div className="hv-radio-row">
          <label className="mkt-radio-item">
            <input
              type="radio"
              name="hv-acc-mode"
              checked={accountSelectionMode === 'all'}
              onChange={() => setAccountSelectionMode('all')}
            />
            <span>Dùng toàn bộ acc Buyer khả dụng ({usableAccounts.length} acc — xoay vòng LRU)</span>
          </label>
          <label className="mkt-radio-item">
            <input
              type="radio"
              name="hv-acc-mode"
              checked={accountSelectionMode === 'subset'}
              onChange={() => setAccountSelectionMode('subset')}
            />
            <span>Chọn acc Buyer cụ thể</span>
          </label>
        </div>

        {accountSelectionMode === 'subset' && (
          <div className="hv-chip-list">
            {usableAccounts.length === 0 ? (
              <div className="muted" style={{ fontSize: 11 }}>
                Chưa có acc Buyer khả dụng nào. Bấm &ldquo;Quản lý Acc &amp; KiotProxy&rdquo; để thêm.
              </div>
            ) : (
              usableAccounts.map((acc) => {
                const checked = selectedAccountIds.has(acc.id);
                return (
                  <label
                    key={acc.id}
                    className={`hv-acc-chip ${checked ? 'is-checked' : ''}`}
                    title={acc.effectiveProxySummary}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleAccountChip(acc.id)}
                    />
                    <span>{acc.displayName}</span>
                  </label>
                );
              })
            )}
          </div>
        )}

        {flaggedAccounts.length > 0 && (
          <div className="row-wrap" style={{ alignItems: 'center', gap: 6 }}>
            <span className="hv-pill hv-pill-warn">⚠ Cần xử lý:</span>
            {flaggedAccounts.map((fa) => (
              <button
                key={fa.id}
                type="button"
                className="btn btn-xs"
                onClick={() =>
                  void onOpenAccountBrowser(
                    fa.id,
                    fa.kind === 'captcha' ? 'captcha' : 'login',
                    false
                  )
                }
              >
                {fa.kind === 'captcha' ? `Mở giải Captcha (${fa.name})` : `Đăng nhập (${fa.name})`}
              </button>
            ))}
          </div>
        )}
      </section>

      {/* Run Controls Bar */}
      <section className="card">
        <div className="card-title-row">
          <span className="card-title">Điều khiển cào &amp; Hàng đợi</span>
          <span className="muted">
            {(runStatus.parallelCount ?? settings.parallelCount ?? 1) > 1
              ? `song song ${runStatus.parallelCount ?? settings.parallelCount ?? 1} luồng · `
              : ''}
            Nghỉ: {settings.restMinSeconds}–{settings.restMaxSeconds}s / SP
          </span>
        </div>

        <div className="hv-controls-bar">
          <label className="hv-inline-field" title="Số luồng Buyer chạy song song (1–5)">
            <span>Số luồng (1–5)</span>
            <input
              type="number"
              min={1}
              max={5}
              step={1}
              className="input hv-cell-num"
              disabled={isSlotBusy || runStatus.running || starting}
              value={parallelDraft}
              onChange={(e) => setParallelDraft(e.target.value)}
            />
          </label>
          <button
            type="button"
            className="btn btn-xs btn-shopee"
            disabled={
              !sidecarConnected ||
              isSlotBusy ||
              runStatus.running ||
              starting ||
              busyAction !== null ||
              effectiveAccountCount === 0 ||
              checkedSheetKeys.length === 0 ||
              !effectiveWorkbookPath
            }
            onClick={() => void handleStart()}
          >
            {starting ? 'Đang khởi chạy...' : 'Bắt đầu cào'}
          </button>
          <button
            type="button"
            className="btn btn-xs btn-stop-now"
            disabled={!runStatus.running || busyAction === 'stop'}
            onClick={() => void handleStop()}
          >
            Dừng
          </button>
          <button
            type="button"
            className="btn btn-xs"
            disabled={
              !sidecarConnected ||
              isSlotBusy ||
              runStatus.running ||
              starting ||
              busyAction !== null ||
              !effectiveWorkbookPath
            }
            onClick={() => void handleRetrySkipped()}
          >
            Cào lại dòng đã bỏ
          </button>
          <button
            type="button"
            className="btn btn-xs btn-danger"
            disabled={
              !sidecarConnected ||
              isSlotBusy ||
              runStatus.running ||
              starting ||
              busyAction !== null ||
              checkedSheetKeys.length === 0 ||
              !effectiveWorkbookPath
            }
            onClick={() => void handleResetSheets()}
          >
            Reset sheet đã chọn
          </button>
          <button
            type="button"
            className="btn btn-xs btn-primary"
            disabled={!sidecarConnected || busyAction !== null}
            onClick={() => void handleFlush()}
          >
            Đẩy hàng đợi lên Hub
          </button>
          <button
            type="button"
            className="btn btn-xs"
            disabled={!sidecarConnected || busyAction !== null || stats.failed === 0}
            onClick={() => void handleRequeue()}
          >
            Đẩy lại mục lỗi
          </button>
        </div>

        {/* Live Progress Banner */}
        {showProgressBanner && (
          <div
            className={`hv-progress-banner ${
              runStatus.blockedByVerify
                ? 'is-verify'
                : runStatus.running
                  ? 'is-running'
                  : runStatus.ok
                    ? 'is-ok'
                    : 'is-err'
            }`}
            role="status"
            aria-live="polite"
          >
            <div className="hv-progress-top">
              <div className="row-wrap" style={{ gap: 6, alignItems: 'center' }}>
                {runStatus.running && <span className="hv-pill hv-pill-info">Đang chạy</span>}
                {runStatus.blockedByVerify && (
                  <span className="hv-pill hv-pill-verify">⚠ BỊ CHẶN XÁC MINH / CAPTCHA</span>
                )}
                {activeAccountDisplay && (
                  <span className="hv-progress-item">
                    Acc Buyer: <strong>{activeAccountDisplay}</strong>
                  </span>
                )}
                {runStatus.currentProxyMasked && (
                  <span className="hv-proxy-badge">{runStatus.currentProxyMasked}</span>
                )}
                {runStatus.currentSheet && (
                  <span className="hv-progress-item">
                    Sheet: <strong>{runStatus.currentSheet}</strong>
                    {runStatus.currentRow !== null ? ` · Dòng ${runStatus.currentRow}` : ''}
                  </span>
                )}
              </div>
              <div className="row-wrap hv-tabular" style={{ gap: 4 }}>
                <span className="hv-pill hv-pill-info">
                  {runStatus.processed} / {runStatus.totalTodo}
                </span>
                <span className="hv-pill hv-pill-ok">Lưu: {runStatus.saved}</span>
                <span className="hv-pill hv-pill-warn">Loại: {runStatus.rejected}</span>
                <span className="hv-pill hv-pill-err">Lỗi: {runStatus.failed}</span>
                {runStatus.running && runStatus.currentAccountId && onSwitchErrorAccount && (
                  <button
                    type="button"
                    className="btn btn-xs btn-danger"
                    disabled={busyAction === 'switchAcc'}
                    title="Đánh dấu acc Buyer này bị lỗi và đổi sang acc khác"
                    onClick={async () => {
                      setBusyAction('switchAcc');
                      try {
                        await onSwitchErrorAccount(runStatus.currentAccountId!, runStatus.currentUrl);
                      } finally {
                        setBusyAction(null);
                      }
                    }}
                  >
                    {busyAction === 'switchAcc' ? 'Đang đổi...' : '⚠ Đổi acc khác'}
                  </button>
                )}
              </div>
            </div>
            {(runStatus.phaseText || runStatus.message) && (
              <div className="hv-phase-text">{runStatus.phaseText || runStatus.message}</div>
            )}
            {runStatus.summaryText && (
              <div className="hv-summary-text">{runStatus.summaryText}</div>
            )}
          </div>
        )}
      </section>

      {/* Counters Cards */}
      <section className="card">
        <div className="card-title-row">
          <span className="card-title">Bộ đếm Outbox Hub &amp; Media cục bộ</span>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            disabled={!sidecarConnected || loadingStats}
            onClick={() => void onRefreshStats()}
          >
            {loadingStats ? 'Đang tải...' : 'Cập nhật'}
          </button>
        </div>

        <div className="hv-stats-grid">
          <div className="hv-stat-card">
            <div className="hv-stat-label">Chờ đẩy (Pending)</div>
            <div className={`hv-stat-value ${stats.pending > 0 ? 'hv-tone-todo-text' : ''}`}>
              {stats.pending}
            </div>
            <div className="hv-stat-sub">Hàng đợi outbox</div>
          </div>

          <div
            className="hv-stat-card"
            title={stats.lastError ?? 'Không có lỗi outbox'}
          >
            <div className="hv-stat-label">Lỗi (Failed)</div>
            <div className={`hv-stat-value ${stats.failed > 0 ? 'hv-tone-err-text' : ''}`}>
              {stats.failed}
            </div>
            <div className="hv-stat-sub">
              {stats.lastError ? 'Xem tooltip lỗi' : 'Ổn định'}
            </div>
          </div>

          <div
            className="hv-stat-card"
            title={stats.hubStatsError ?? 'Thống kê từ Hub API'}
          >
            <div className="hv-stat-label">Đã lưu Hub (Pushed / Applied)</div>
            <div className="hv-stat-value hv-tone-ok-text">
              {stats.pushedTotal} / {stats.appliedTotal}
            </div>
            <div className="hv-stat-sub">
              {stats.hubRows !== null || stats.hubProducts !== null
                ? `Hub: ${stats.hubRows ?? '-'} dòng / ${stats.hubProducts ?? '-'} SP`
                : stats.hubStatsError
                  ? 'Lỗi đọc Hub'
                  : 'Chưa có số liệu Hub'}
            </div>
          </div>

          <div className="hv-stat-card">
            <div className="hv-stat-label">Ảnh đã lưu</div>
            <div className="hv-stat-value">{stats.localImagesSaved}</div>
            <div className="hv-stat-sub">Cục bộ</div>
          </div>

          <div className="hv-stat-card">
            <div className="hv-stat-label">Video đã lưu</div>
            <div className="hv-stat-value">{stats.localVideosSaved}</div>
            <div className="hv-stat-sub">Cục bộ</div>
          </div>

          <div className="hv-stat-card">
            <div className="hv-stat-label">Ảnh gốc lên Hub</div>
            <div className="hv-stat-value hv-tone-info-text">{stats.hubImagesUploaded}</div>
            <div className="hv-stat-sub">Source images</div>
          </div>
        </div>

        {(stats.lastError || stats.hubStatsError) && (
          <div className="hv-stat-errors">
            {stats.lastError && <div>Lỗi outbox: {stats.lastError}</div>}
            {stats.hubStatsError && <div>Lỗi thống kê Hub: {stats.hubStatsError}</div>}
          </div>
        )}
      </section>

      {/* Dedicated Harvest Log Box */}
      <section className="hv-log-box">
        <div className="log-header" onClick={() => setLogOpen((o) => !o)}>
          <strong style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.04em' }}>
            Nhật ký Harvest ({filteredLogs.length})
          </strong>
          <div className="row" onClick={(e) => e.stopPropagation()}>
            <select
              className="select"
              style={{ padding: '2px 4px', fontSize: 10, width: 74 }}
              value={logFilter}
              onChange={(e) => setLogFilter(e.target.value as LogFilter)}
            >
              <option value="all">Tất cả</option>
              <option value="info">info</option>
              <option value="success">success</option>
              <option value="warn">warn</option>
              <option value="error">error</option>
            </select>
            <button type="button" className="btn btn-xs btn-ghost" onClick={onClearLogs}>
              Xoá
            </button>
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              onClick={() => setLogOpen((o) => !o)}
            >
              {logOpen ? '▼' : '▲'}
            </button>
          </div>
        </div>
        {logOpen && (
          <div className="hv-log-body">
            {filteredLogs.length === 0 && (
              <div className="muted">Chưa có nhật ký Harvest nào.</div>
            )}
            {filteredLogs.map((entry) => (
              <div key={entry.id} className={`log-line log-${entry.level}`}>
                <span className="log-ts">{formatHarvestLogTime(entry.ts)}</span>
                <span className="log-src">[{entry.source}]</span>
                <span className="log-msg">{entry.message}</span>
              </div>
            ))}
            <div ref={logEndRef} />
          </div>
        )}
      </section>
    </>
  );
}
