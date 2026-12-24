import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  formatLogTime,
  formatMaskedProxyMkt,
  formatMktCell,
  MKT_DAILY_CAP,
  MKT_PRIORITY_ORDER,
  MKT_PROGRAM_LABELS,
  parseStrictInt,
  sortProgramsByPriority,
  type FlowLogEntry,
  type MktFormattedCell,
  type MktGlobalSettingsDto,
  type MktProfileSummaryDto,
  type MktProgramKind,
  type MktRunStatusDto,
  type MktShopDayRowDto
} from './types';

interface MarketingAccountsSubTabProps {
  sidecarConnected: boolean;
  profiles: MktProfileSummaryDto[];
  loadingProfiles: boolean;
  selectedProfileId: number | null;
  checkedProfileIds: Set<number>;
  globalSettings: MktGlobalSettingsDto;
  runStatus: MktRunStatusDto;
  dayKey: string;
  dayRows: MktShopDayRowDto[];
  loadingDayRows: boolean;
  logs: FlowLogEntry[];
  onSelectProfile: (profileId: number) => void;
  onJumpToConfig: (profileId: number) => void;
  onToggleCheckProfile: (profileId: number) => void;
  onToggleCheckAll: () => void;
  onChangeDayKey: (dayKey: string) => void;
  onReloadDayRows: () => void;
  onRefreshAll: () => void;
  onImportProfiles: () => Promise<void>;
  onSyncHub: () => Promise<void>;
  onSaveSettings: (next: MktGlobalSettingsDto) => Promise<void>;
  onStartRun: (profileIds: number[], programs: MktProgramKind[]) => Promise<void>;
  onStopRun: () => Promise<void>;
  onOpenSubaccount: (profileId: number) => void;
  onClearLogs: () => void;
}

type LogFilter = 'all' | 'info' | 'success' | 'warn' | 'error';

function renderProgramCell(formatted: MktFormattedCell): React.ReactElement {
  return (
    <div className="mkt-result-cell" title={formatted.tooltip}>
      <span className={`mkt-cell-badge mkt-tone-${formatted.tone}`}>{formatted.badgeLabel}</span>
      {formatted.metaParts.length > 0 && (
        <div className="mkt-cell-meta">{formatted.metaParts.join(' · ')}</div>
      )}
      {formatted.skipReason && (
        <div className="mkt-cell-skip" title={formatted.skipReason}>
          {formatted.skipReason}
        </div>
      )}
      {formatted.ngayMaiKhongDo && (
        <span className="mkt-cell-flag">Ngày mai không dò</span>
      )}
      {formatted.warnings.length > 0 && (
        <div className="mkt-cell-warn" title={formatted.warnings.join('\n')}>
          ⚠ {formatted.warnings.length} cảnh báo
        </div>
      )}
      {formatted.errorSnippet && (
        <div className="mkt-cell-err" title={formatted.tooltip}>
          {formatted.errorSnippet}
        </div>
      )}
    </div>
  );
}

export function MarketingAccountsSubTab({
  sidecarConnected,
  profiles,
  loadingProfiles,
  selectedProfileId,
  checkedProfileIds,
  globalSettings,
  runStatus,
  dayKey,
  dayRows,
  loadingDayRows,
  logs,
  onSelectProfile,
  onJumpToConfig,
  onToggleCheckProfile,
  onToggleCheckAll,
  onChangeDayKey,
  onReloadDayRows,
  onRefreshAll,
  onImportProfiles,
  onSyncHub,
  onSaveSettings,
  onStartRun,
  onStopRun,
  onOpenSubaccount,
  onClearLogs
}: MarketingAccountsSubTabProps): React.ReactElement {
  const [parallelDraft, setParallelDraft] = useState(String(globalSettings.parallelCount));
  const [restMinDraft, setRestMinDraft] = useState(String(globalSettings.restMinSeconds));
  const [restMaxDraft, setRestMaxDraft] = useState(String(globalSettings.restMaxSeconds));
  const [autoSchedDraft, setAutoSchedDraft] = useState(globalSettings.autoScheduleEnabled);
  const [settingsErr, setSettingsErr] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<'import' | 'sync' | 'settings' | 'run' | 'stop' | null>(null);

  const [selectedPrograms, setSelectedPrograms] = useState<Set<MktProgramKind>>(
    () => new Set<MktProgramKind>(MKT_PRIORITY_ORDER)
  );

  const [logOpen, setLogOpen] = useState(true);
  const [logFilter, setLogFilter] = useState<LogFilter>('all');
  const logEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setParallelDraft(String(globalSettings.parallelCount));
    setRestMinDraft(String(globalSettings.restMinSeconds));
    setRestMaxDraft(String(globalSettings.restMaxSeconds));
    setAutoSchedDraft(globalSettings.autoScheduleEnabled);
  }, [globalSettings]);

  const filteredLogs = useMemo(() => {
    if (logFilter === 'all') return logs;
    return logs.filter((entry) => entry.level === logFilter);
  }, [logs, logFilter]);

  useEffect(() => {
    if (logOpen && filteredLogs.length > 0) {
      logEndRef.current?.scrollIntoView({ block: 'end' });
    }
  }, [filteredLogs.length, logOpen]);

  const activeProfile = useMemo(
    () => profiles.find((p) => p.profileId === selectedProfileId) ?? null,
    [profiles, selectedProfileId]
  );

  const allChecked = profiles.length > 0 && profiles.every((p) => checkedProfileIds.has(p.profileId));
  const orderedSelectedPrograms = useMemo(
    () => sortProgramsByPriority(Array.from(selectedPrograms)),
    [selectedPrograms]
  );
  const checkedIdsList = useMemo(
    () => profiles.filter((p) => checkedProfileIds.has(p.profileId)).map((p) => p.profileId),
    [profiles, checkedProfileIds]
  );

  const toggleProgram = (kind: MktProgramKind) => {
    setSelectedPrograms((prev) => {
      const next = new Set(prev);
      if (next.has(kind)) next.delete(kind);
      else next.add(kind);
      return next;
    });
  };

  const handleSaveGlobalSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    const parallel = parseStrictInt(parallelDraft);
    const minSec = parseStrictInt(restMinDraft);
    const maxSec = parseStrictInt(restMaxDraft);
    if (parallel === null || parallel < 1 || parallel > 4) {
      setSettingsErr('Song song phải là số nguyên từ 1 đến 4.');
      return;
    }
    if (minSec === null || minSec < 0) {
      setSettingsErr('Nghỉ min (giây) phải là số nguyên ≥ 0.');
      return;
    }
    if (maxSec === null || maxSec < minSec) {
      setSettingsErr('Nghỉ max (giây) phải ≥ Nghỉ min.');
      return;
    }
    setSettingsErr(null);
    setBusyAction('settings');
    try {
      await onSaveSettings({
        parallelCount: parallel,
        restMinSeconds: minSec,
        restMaxSeconds: maxSec,
        autoScheduleEnabled: autoSchedDraft
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleImport = async () => {
    setBusyAction('import');
    try {
      await onImportProfiles();
    } finally {
      setBusyAction(null);
    }
  };

  const handleSync = async () => {
    setBusyAction('sync');
    try {
      await onSyncHub();
    } finally {
      setBusyAction(null);
    }
  };

  const handleStartRun = async () => {
    if (checkedIdsList.length === 0 || orderedSelectedPrograms.length === 0) return;
    setBusyAction('run');
    try {
      await onStartRun(checkedIdsList, orderedSelectedPrograms);
    } finally {
      setBusyAction(null);
    }
  };

  const handleStopRun = async () => {
    setBusyAction('stop');
    try {
      await onStopRun();
    } finally {
      setBusyAction(null);
    }
  };

  const showProgressBanner =
    runStatus.running ||
    runStatus.captcha ||
    Boolean(runStatus.summaryText) ||
    runStatus.completedShops + runStatus.skippedShops + runStatus.failedShops > 0;

  return (
    <>
      {/* Top Toolbar & Global Settings */}
      <section className="card">
        <div className="mkt-toolbar">
          <div className="row-wrap">
            <button
              type="button"
              className="btn btn-xs btn-primary"
              disabled={!sidecarConnected || busyAction !== null}
              onClick={() => void handleImport()}
            >
              {busyAction === 'import' ? 'Đang nhập...' : 'Nhập từ Check đơn / Xem'}
            </button>
            <button
              type="button"
              className="btn btn-xs"
              disabled={!sidecarConnected || busyAction !== null}
              onClick={() => void handleSync()}
            >
              {busyAction === 'sync' ? 'Đang đồng bộ...' : 'Đồng bộ Hub'}
            </button>
            <button
              type="button"
              className="btn btn-xs"
              disabled={!sidecarConnected || loadingProfiles}
              onClick={onRefreshAll}
            >
              {loadingProfiles ? 'Đang tải...' : 'Làm mới'}
            </button>
          </div>
          <span className="muted">{profiles.length} hồ sơ Marketing</span>
        </div>

        <form className="mkt-settings-bar" onSubmit={(e) => void handleSaveGlobalSettings(e)}>
          <label className="mkt-inline-field">
            <span>Song song (1–4)</span>
            <input
              type="number"
              min={1}
              max={4}
              step={1}
              className="input mkt-num-input"
              value={parallelDraft}
              onChange={(e) => setParallelDraft(e.target.value)}
            />
          </label>
          <label className="mkt-inline-field">
            <span>Nghỉ min (s)</span>
            <input
              type="number"
              min={0}
              step={1}
              className="input mkt-num-input"
              value={restMinDraft}
              onChange={(e) => setRestMinDraft(e.target.value)}
            />
          </label>
          <label className="mkt-inline-field">
            <span>Nghỉ max (s)</span>
            <input
              type="number"
              min={0}
              step={1}
              className="input mkt-num-input"
              value={restMaxDraft}
              onChange={(e) => setRestMaxDraft(e.target.value)}
            />
          </label>
          <label className="checkbox-row mkt-auto-check">
            <input
              type="checkbox"
              checked={autoSchedDraft}
              onChange={(e) => setAutoSchedDraft(e.target.checked)}
            />
            <span>Tự động theo lịch</span>
          </label>
          <button
            type="submit"
            className="btn btn-xs"
            disabled={!sidecarConnected || busyAction !== null}
          >
            {busyAction === 'settings' ? 'Đang lưu...' : 'Lưu cài đặt chung'}
          </button>
        </form>
        {settingsErr && <div className="mkt-inline-error">{settingsErr}</div>}
      </section>

      {/* Run Controls & Live Progress Banner */}
      <section className="card">
        <div className="mkt-run-header">
          <span className="card-title">Điều phối chạy Marketing</span>
          <span className="mkt-priority-hint">
            Ưu tiên: <strong>Flash Sale → KM của Shop → Combo KM</strong>
          </span>
        </div>

        <div className="mkt-run-bar">
          <div className="row-wrap" style={{ gap: 10 }}>
            {MKT_PRIORITY_ORDER.map((kind) => (
              <label key={kind} className="checkbox-row">
                <input
                  type="checkbox"
                  checked={selectedPrograms.has(kind)}
                  onChange={() => toggleProgram(kind)}
                />
                <span>{MKT_PROGRAM_LABELS[kind]}</span>
              </label>
            ))}
          </div>
          <div className="row">
            <button
              type="button"
              className="btn btn-xs btn-shopee"
              disabled={
                !sidecarConnected ||
                runStatus.running ||
                busyAction !== null ||
                checkedIdsList.length === 0 ||
                orderedSelectedPrograms.length === 0
              }
              onClick={() => void handleStartRun()}
            >
              Chạy đã chọn ({checkedIdsList.length})
            </button>
            <button
              type="button"
              className="btn btn-xs btn-stop-now"
              disabled={!runStatus.running || busyAction === 'stop'}
              onClick={() => void handleStopRun()}
            >
              Dừng
            </button>
          </div>
        </div>

        {showProgressBanner && (
          <div
            className={`mkt-progress-banner ${
              runStatus.captcha ? 'is-captcha' : runStatus.running ? 'is-running' : runStatus.ok ? 'is-ok' : 'is-err'
            }`}
            role="status"
            aria-live="polite"
          >
            <div className="mkt-progress-top">
              <div className="row-wrap" style={{ gap: 6, alignItems: 'center' }}>
                {runStatus.running && <span className="mkt-pill mkt-pill-info">Đang chạy</span>}
                {runStatus.captcha && (
                  <span className="mkt-pill mkt-pill-captcha">⚠ CAPTCHA / XÁC MINH</span>
                )}
                {runStatus.currentProfileName && (
                  <span className="mkt-progress-item">
                    Hồ sơ: <strong>{runStatus.currentProfileName}</strong>
                  </span>
                )}
                {runStatus.currentProgram && (
                  <span className="mkt-progress-item">
                    Chương trình: <strong>{MKT_PROGRAM_LABELS[runStatus.currentProgram]}</strong>
                  </span>
                )}
                {runStatus.currentShop && (
                  <span className="mkt-progress-item">
                    Shop: <strong>{runStatus.currentShop}</strong>
                    {runStatus.totalShops > 0
                      ? ` (${runStatus.currentShopIndex}/${runStatus.totalShops})`
                      : ''}
                  </span>
                )}
              </div>
              <div className="row-wrap" style={{ gap: 4 }}>
                <span className="mkt-pill mkt-pill-ok">Tạo: {runStatus.completedShops}</span>
                <span className="mkt-pill mkt-pill-warn">Bỏ qua: {runStatus.skippedShops}</span>
                <span className="mkt-pill mkt-pill-err">Lỗi: {runStatus.failedShops}</span>
              </div>
            </div>
            <div className="mkt-phase-text">{runStatus.phaseText || runStatus.summaryText || runStatus.message}</div>
          </div>
        )}
      </section>

      {/* Profile Selector List */}
      <section className="card">
        <div className="card-title-row">
          <div className="row" style={{ gap: 8 }}>
            <span className="card-title">Danh sách hồ sơ ({profiles.length})</span>
            {profiles.length > 0 && (
              <label className="checkbox-row muted">
                <input
                  type="checkbox"
                  checked={allChecked}
                  onChange={onToggleCheckAll}
                />
                <span>Chọn tất cả ({checkedIdsList.length}/{profiles.length})</span>
              </label>
            )}
          </div>
          <span className="muted">Bấm hồ sơ để xem bảng 4 cột</span>
        </div>

        {profiles.length === 0 ? (
          <div className="mkt-empty-box">
            Chưa có hồ sơ Marketing nào. Bấm <strong>Nhập từ Check đơn / Xem</strong> hoặc{' '}
            <strong>Đồng bộ Hub</strong> để bắt đầu.
          </div>
        ) : (
          <div className="mkt-profile-list">
            {profiles.map((p) => {
              const isSelected = p.profileId === selectedProfileId;
              const isChecked = checkedProfileIds.has(p.profileId);
              const owner = (p.config.ownerMachine ?? '').trim();
              return (
                <div
                  key={p.profileId}
                  className={`mkt-profile-row ${isSelected ? 'is-selected' : ''}`}
                  onClick={() => onSelectProfile(p.profileId)}
                >
                  <div className="mkt-profile-main">
                    <input
                      type="checkbox"
                      checked={isChecked}
                      onChange={() => onToggleCheckProfile(p.profileId)}
                      onClick={(e) => e.stopPropagation()}
                      aria-label={`Chọn hồ sơ ${p.name}`}
                    />
                    <div className="mkt-profile-info">
                      <div className="mkt-profile-head">
                        <span className="mkt-profile-name">{p.name}</span>
                        {p.subaccountUser && (
                          <span className="mono mkt-profile-sub">({p.subaccountUser})</span>
                        )}
                        <span className="badge badge-lane">{p.shopCount} shop</span>
                        <span
                          className={`mkt-owner-badge ${owner ? 'has-owner' : 'no-owner'}`}
                          title={owner ? `Máy chủ trì: ${owner}` : 'Chưa gán máy chủ trì'}
                        >
                          {owner || 'Chưa có máy chủ trì'}
                        </span>
                      </div>

                      <div className="mkt-profile-meta">
                        <span className="mkt-proxy-badge" title={p.proxyUrl ?? 'IP trực tiếp'}>
                          {formatMaskedProxyMkt(p.proxyUrl)}
                        </span>
                        <span className={`mkt-sched-pill ${p.config.tuDong ? 'is-on' : ''}`}>
                          KM {p.config.tuDong ? 'Bật' : 'Tắt'} · {p.config.autoAttemptsKm}/{MKT_DAILY_CAP.km}
                        </span>
                        <span className={`mkt-sched-pill ${p.config.comboBat ? 'is-on' : ''}`}>
                          Combo {p.config.comboBat ? 'Bật' : 'Tắt'} · {p.config.autoAttemptsCombo}/{MKT_DAILY_CAP.combo}
                        </span>
                        <span className={`mkt-sched-pill ${p.config.flashBat ? 'is-on' : ''}`}>
                          Flash {p.config.flashBat ? 'Bật' : 'Tắt'} · {p.config.autoAttemptsFlash}/{MKT_DAILY_CAP.flash}
                        </span>
                        {p.config.autoAttemptDay && (
                          <span className="muted" title="Ngày đếm lượt thử tự động gần nhất">
                            ({p.config.autoAttemptDay})
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="mkt-profile-actions" onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      className="btn btn-xs"
                      onClick={() => onOpenSubaccount(p.profileId)}
                    >
                      Mở Subaccount
                    </button>
                    <button
                      type="button"
                      className="btn btn-xs"
                      onClick={() => onJumpToConfig(p.profileId)}
                    >
                      Cấu hình
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Date-filtered 4-column shop result table */}
      <section className="card">
        <div className="mkt-table-toolbar">
          <div className="row-wrap" style={{ alignItems: 'center' }}>
            <span className="card-title">Bảng kết quả theo ngày</span>
            {activeProfile && (
              <span className="badge badge-lane">{activeProfile.name}</span>
            )}
          </div>
          <div className="row">
            <input
              type="date"
              className="input mkt-date-input"
              value={dayKey}
              onChange={(e) => onChangeDayKey(e.target.value)}
            />
            <button
              type="button"
              className="btn btn-xs"
              disabled={!sidecarConnected || selectedProfileId === null || loadingDayRows}
              onClick={onReloadDayRows}
            >
              {loadingDayRows ? 'Đang tải...' : 'Tải bảng'}
            </button>
          </div>
        </div>

        <div className="mkt-table-wrap">
          <table className="mkt-table">
            <thead>
              <tr>
                <th>Tên shop</th>
                <th>KM</th>
                <th>Combo</th>
                <th>Flash Sale</th>
              </tr>
            </thead>
            <tbody>
              {selectedProfileId === null && (
                <tr>
                  <td colSpan={4} className="mkt-empty-cell">
                    Chọn một hồ sơ ở trên để xem kết quả theo ngày.
                  </td>
                </tr>
              )}
              {selectedProfileId !== null && !loadingDayRows && dayRows.length === 0 && (
                <tr>
                  <td colSpan={4} className="mkt-empty-cell">
                    Chưa có dữ liệu kết quả cho ngày {dayKey}.
                  </td>
                </tr>
              )}
              {selectedProfileId !== null && loadingDayRows && dayRows.length === 0 && (
                <tr>
                  <td colSpan={4} className="mkt-empty-cell">
                    Đang tải bảng kết quả...
                  </td>
                </tr>
              )}
              {dayRows.map((row) => (
                <tr key={row.shopKey}>
                  <td>
                    <div className="mkt-shop-name" title={row.shopName || row.shopLogin || row.shopKey}>
                      {row.shopName || row.shopLogin || row.shopKey}
                    </div>
                    {(row.shopLogin || row.shopKey) && (
                      <div className="mkt-shop-sub">
                        {row.shopLogin || row.shopKey}
                        {row.shopId ? ` · #${row.shopId}` : ''}
                      </div>
                    )}
                  </td>
                  <td>{renderProgramCell(formatMktCell(row.km))}</td>
                  <td>{renderProgramCell(formatMktCell(row.combo))}</td>
                  <td>{renderProgramCell(formatMktCell(row.flash))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Dedicated Marketing Log Box */}
      <section className="mkt-log-box">
        <div className="log-header" onClick={() => setLogOpen((o) => !o)}>
          <strong style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.04em' }}>
            Nhật ký Marketing ({filteredLogs.length})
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
            <button type="button" className="btn btn-xs btn-ghost" onClick={() => setLogOpen((o) => !o)}>
              {logOpen ? '▼' : '▲'}
            </button>
          </div>
        </div>
        {logOpen && (
          <div className="mkt-log-body">
            {filteredLogs.length === 0 && (
              <div className="muted">Chưa có nhật ký Marketing nào.</div>
            )}
            {filteredLogs.map((entry) => (
              <div key={entry.id} className={`log-line log-${entry.level}`}>
                <span className="log-ts">{formatLogTime(entry.ts)}</span>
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
