import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  formatLogTime,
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
  busyProfileIds?: number[];
  dayKey: string;
  dayRows: MktShopDayRowDto[];
  loadingDayRows: boolean;
  logs: FlowLogEntry[];
  onOpenConfig: () => void;
  onChangeDayKey: (dayKey: string) => void;
  onRefreshAll: () => void;
  onSyncHub: () => Promise<void>;
  onSaveSettings: (next: MktGlobalSettingsDto) => Promise<void>;
  onChangeFlashCheDo: (profileId: number, flashCheDo: number) => Promise<void>;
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
  onOpenConfig,
  onChangeDayKey,
  onRefreshAll,
  onSyncHub,
  onSaveSettings,
  onChangeFlashCheDo,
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
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [syncingHub, setSyncingHub] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [changingFlashMode, setChangingFlashMode] = useState(false);

  useEffect(() => {
    if (runStatus.running) {
      setStarting(false);
    } else {
      setStopping(false);
    }
  }, [runStatus.running]);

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
    setSavingSettings(true);
    try {
      await onSaveSettings({
        parallelCount: parallel,
        restMinSeconds: minSec,
        restMaxSeconds: maxSec,
        autoScheduleEnabled: autoSchedDraft
      });
    } finally {
      setSavingSettings(false);
    }
  };

  const handleSync = async () => {
    setSyncingHub(true);
    try {
      await onSyncHub();
    } finally {
      setSyncingHub(false);
    }
  };

  const handleStartRun = async () => {
    if (checkedIdsList.length === 0 || orderedSelectedPrograms.length === 0) return;
    setStarting(true);
    try {
      await onStartRun(checkedIdsList, orderedSelectedPrograms);
    } finally {
      setStarting(false);
    }
  };

  const handleStopRun = async () => {
    setStopping(true);
    try {
      await onStopRun();
    } finally {
      setStopping(false);
    }
  };

  const handleChangeFlashMode = async (mode: 0 | 1) => {
    if (!activeProfile || activeProfile.config.flashCheDo === mode) return;
    setChangingFlashMode(true);
    try {
      await onChangeFlashCheDo(activeProfile.profileId, mode);
    } finally {
      setChangingFlashMode(false);
    }
  };

  const flashModeDisabled = !sidecarConnected || !activeProfile || changingFlashMode;
  const flashModeName = `mkt-main-flashCheDo-${activeProfile?.profileId ?? 'none'}`;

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
              className="btn btn-xs"
              disabled={!sidecarConnected || syncingHub}
              onClick={() => void handleSync()}
            >
              {syncingHub ? 'Đang đồng bộ...' : 'Đồng bộ Hub'}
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
          <span className="muted">{profiles.length} tài khoản</span>
        </div>
        <div className="muted" style={{ fontSize: 11 }}>
          Tick chọn tài khoản ở <strong>cột trái</strong> để chạy hàng loạt — phiên trình duyệt Marketing chạy độc lập.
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
            disabled={!sidecarConnected || savingSettings}
          >
            {savingSettings ? 'Đang lưu...' : 'Lưu cài đặt chung'}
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
            {MKT_PRIORITY_ORDER.map((kind) =>
              kind === 'flash' ? (
                <div key={kind} className="mkt-flash-mode-wrap">
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={selectedPrograms.has(kind)}
                      onChange={() => toggleProgram(kind)}
                    />
                    <span>Flash Sale:</span>
                  </label>
                  <div
                    className={`mkt-flash-mode-group${flashModeDisabled ? ' is-disabled' : ''}`}
                    role="radiogroup"
                    aria-label="Chế độ Flash Sale"
                    title={
                      !activeProfile
                        ? 'Chọn một tài khoản ở cột trái để đổi chế độ Flash Sale'
                        : undefined
                    }
                  >
                    <label
                      className="mkt-flash-mode-radio"
                      title="Mỗi khung tối đa 10 SP không trùng SKU; lần lượt phủ hết SP trong shop trước khi quay vòng mới"
                    >
                      <input
                        type="radio"
                        name={flashModeName}
                        checked={activeProfile?.config.flashCheDo === 1}
                        disabled={flashModeDisabled}
                        onChange={() => void handleChangeFlashMode(1)}
                      />
                      <span>Theo SKU</span>
                    </label>
                    <label
                      className="mkt-flash-mode-radio"
                      title="Chạy theo thứ tự doanh số trong modal sản phẩm của Shopee"
                    >
                      <input
                        type="radio"
                        name={flashModeName}
                        checked={(activeProfile?.config.flashCheDo ?? 0) === 0}
                        disabled={flashModeDisabled}
                        onChange={() => void handleChangeFlashMode(0)}
                      />
                      <span>Theo Doanh số</span>
                    </label>
                  </div>
                </div>
              ) : (
                <label key={kind} className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={selectedPrograms.has(kind)}
                    onChange={() => toggleProgram(kind)}
                  />
                  <span>{MKT_PROGRAM_LABELS[kind]}</span>
                </label>
              )
            )}
          </div>
          <div className="row" style={{ alignItems: 'center' }}>
            <span className="shop-sub">Đã tick {checkedIdsList.length}/{profiles.length} acc ở cột trái</span>
            <button
              type="button"
              className="btn btn-xs btn-shopee"
              disabled={
                !sidecarConnected ||
                runStatus.running ||
                starting ||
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
              disabled={!runStatus.running || stopping}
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

      {/* Date-filtered 4-column shop result table with active account quick actions */}
      <section className="card">
        <div className="mkt-table-toolbar">
          <div className="row-wrap" style={{ alignItems: 'center', gap: 6 }}>
            <span className="card-title">Bảng kết quả theo ngày</span>
            {activeProfile && (
              <span className="badge badge-lane">{activeProfile.name}</span>
            )}
          </div>
          <div className="row-wrap" style={{ alignItems: 'center', gap: 6 }}>
            {activeProfile && (
              <>
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() => onOpenSubaccount(activeProfile.profileId)}
                >
                  {activeProfile.loginType === 'direct' ? 'Mở Kênh NB' : 'Mở Subaccount'}
                </button>
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={onOpenConfig}
                >
                  ⚙ Cấu hình chương trình
                </button>
              </>
            )}
            <input
              type="date"
              className="input mkt-date-input"
              value={dayKey}
              onChange={(e) => onChangeDayKey(e.target.value)}
            />
          </div>
        </div>

        {activeProfile && (
          <div className="mkt-profile-meta">
            <span className={`mkt-sched-pill ${activeProfile.config.tuDong ? 'is-on' : ''}`}>
              KM {activeProfile.config.tuDong ? 'Bật' : 'Tắt'} · {activeProfile.config.autoAttemptsKm}/{MKT_DAILY_CAP.km}
            </span>
            <span className={`mkt-sched-pill ${activeProfile.config.comboBat ? 'is-on' : ''}`}>
              Combo {activeProfile.config.comboBat ? 'Bật' : 'Tắt'} · {activeProfile.config.autoAttemptsCombo}/{MKT_DAILY_CAP.combo}
            </span>
            <span className={`mkt-sched-pill ${activeProfile.config.flashBat ? 'is-on' : ''}`}>
              Flash {activeProfile.config.flashBat ? 'Bật' : 'Tắt'} ({activeProfile.config.flashCheDo === 1 ? 'Theo SKU' : 'Theo doanh số'}) · {activeProfile.config.autoAttemptsFlash}/{MKT_DAILY_CAP.flash}
            </span>
            {activeProfile.config.autoAttemptDay && (
              <span className="muted" title="Ngày đếm lượt thử tự động gần nhất">
                ({activeProfile.config.autoAttemptDay})
              </span>
            )}
          </div>
        )}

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
                    Chọn một hồ sơ ở cột tài khoản bên trái để xem kết quả theo ngày.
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
