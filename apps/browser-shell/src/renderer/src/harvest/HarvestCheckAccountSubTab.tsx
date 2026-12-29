import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  formatHarvestLogTime,
  HARVEST_PROXY_TYPE_OPTIONS,
  HARVEST_REGION_OPTIONS,
  maskBuyerLoginHv,
  type FlowLogEntry,
  type HarvestCheckOkRowDto,
  type HarvestCheckRunStatusDto,
  type HarvestCheckSettingsDto,
  type HarvestProxyRegion,
  type HarvestProxyType
} from './types';

interface HarvestCheckAccountSubTabProps {
  sidecarConnected: boolean;
  poolRawText: string;
  poolRegion: HarvestProxyRegion;
  poolProxyType: HarvestProxyType;
  checkSettings: HarvestCheckSettingsDto;
  checkOkRows: HarvestCheckOkRowDto[];
  checkStatus: HarvestCheckRunStatusDto;
  isSlotBusy?: boolean;
  checkLogs: FlowLogEntry[];
  onSaveCheckSettings: (next: HarvestCheckSettingsDto) => Promise<void>;
  onReloadCheckOk: () => Promise<void>;
  onReloadAccountsBundle: (refreshSessions?: boolean) => Promise<void>;
  onClearCheckLogs: () => void;
  onError: (msg: string | null) => void;
  onNotice: (level: 'ok' | 'warn' | 'info', text: string) => void;
}

type CheckViewMode = 'run' | 'ok';
type LogFilter = 'all' | 'info' | 'success' | 'warn' | 'error';

export function HarvestCheckAccountSubTab({
  sidecarConnected,
  poolRawText,
  poolRegion,
  poolProxyType,
  checkSettings,
  checkOkRows,
  checkStatus,
  isSlotBusy = false,
  checkLogs,
  onSaveCheckSettings,
  onReloadCheckOk,
  onReloadAccountsBundle,
  onClearCheckLogs,
  onError,
  onNotice
}: HarvestCheckAccountSubTabProps): React.ReactElement {
  const api = window.shopeeApp;

  const [viewMode, setViewMode] = useState<CheckViewMode>('run');
  const [accountsText, setAccountsText] = useState(checkSettings.accountsText);
  const [proxyListText, setProxyListText] = useState(checkSettings.proxyListText);
  const [lanes, setLanes] = useState(checkSettings.lanes || 2);
  const [holdSeconds, setHoldSeconds] = useState(checkSettings.holdSeconds ?? 5);
  const [region, setRegion] = useState<HarvestProxyRegion>(poolRegion);
  const [proxyType, setProxyType] = useState<HarvestProxyType>(poolProxyType);
  const [logFilter, setLogFilter] = useState<LogFilter>('all');
  const [starting, setStarting] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [selectedOkIds, setSelectedOkIds] = useState<Set<number>>(() => new Set());
  const logEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (checkStatus.running) {
      setStarting(false);
    }
  }, [checkStatus.running]);

  useEffect(() => {
    if (!checkStatus.running) {
      setAccountsText(checkSettings.accountsText);
      setProxyListText(checkSettings.proxyListText);
      setLanes(checkSettings.lanes || 2);
      setHoldSeconds(checkSettings.holdSeconds ?? 5);
    }
  }, [
    checkSettings.accountsText,
    checkSettings.proxyListText,
    checkSettings.lanes,
    checkSettings.holdSeconds,
    checkStatus.running
  ]);

  useEffect(() => {
    if (checkStatus.running && checkStatus.runId && !checkStatus.runId.startsWith('boot-')) {
      setAccountsText(checkStatus.remainingAccountsText);
    }
  }, [checkStatus.running, checkStatus.runId, checkStatus.remainingAccountsText]);

  useEffect(() => {
    const valid = new Set(checkOkRows.map((r) => r.id));
    setSelectedOkIds((prev) => {
      let changed = false;
      const next = new Set<number>();
      for (const id of prev) {
        if (valid.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [checkOkRows]);

  const filteredLogs = useMemo(() => {
    if (logFilter === 'all') return checkLogs;
    return checkLogs.filter((l) => l.level === logFilter);
  }, [checkLogs, logFilter]);

  useEffect(() => {
    if (viewMode === 'run' && filteredLogs.length > 0) {
      logEndRef.current?.scrollIntoView({ block: 'end' });
    }
  }, [filteredLogs.length, viewMode]);

  const allOkSelected =
    checkOkRows.length > 0 && checkOkRows.every((r) => selectedOkIds.has(r.id));

  const toggleAllOk = () => {
    if (allOkSelected) setSelectedOkIds(new Set());
    else setSelectedOkIds(new Set(checkOkRows.map((r) => r.id)));
  };

  const toggleOneOk = (id: number) => {
    setSelectedOkIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSaveDraft = async () => {
    setBusy('save');
    onError(null);
    try {
      await onSaveCheckSettings({
        accountsText,
        proxyListText,
        lanes: Math.max(1, Math.min(5, Number(lanes) || 2)),
        holdSeconds: Math.max(0, Math.min(30, Number(holdSeconds) || 0))
      });
      onNotice('ok', 'Đã lưu nháp Check Acc.');
    } catch (err) {
      onError(`Lưu nháp Check Acc thất bại: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(null);
    }
  };

  const handleStartCheck = async () => {
    const trimmed = accountsText.trim();
    if (!trimmed) {
      onError('Vui lòng nhập danh sách tài khoản Shopee cần kiểm tra.');
      return;
    }
    setStarting(true);
    onError(null);
    try {
      const res = await api.harvest.startCheckAccounts({
        accountsText,
        proxyListText,
        lanes: Math.max(1, Math.min(5, Number(lanes) || 2)),
        holdSeconds: Math.max(0, Math.min(30, Number(holdSeconds) || 0)),
        region,
        proxyType
      });
      if (res.runId && !res.runId.startsWith('boot-')) {
        setAccountsText(res.remainingAccountsText);
      }
      onNotice(res.ok ? 'ok' : 'warn', res.message);
      await onReloadCheckOk();
    } catch (err) {
      onError(`Chạy Check Acc thất bại: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setStarting(false);
    }
  };

  const handleStopCheck = async () => {
    setBusy('stop');
    onError(null);
    try {
      const res = await api.harvest.stopCheckAccounts();
      onNotice('info', res.message);
    } catch (err) {
      onError(`Dừng Check Acc thất bại: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(null);
    }
  };

  const handlePromoteSelected = async () => {
    const ids = [...selectedOkIds];
    if (ids.length === 0) return;
    setBusy('promote');
    onError(null);
    try {
      const res = await api.harvest.saveCheckedOkToPool(ids);
      onNotice(res.missingSessionCount > 0 ? 'warn' : 'ok', res.message);
      setSelectedOkIds(new Set());
      await Promise.all([onReloadCheckOk(), onReloadAccountsBundle(true)]);
    } catch (err) {
      onError(`Lưu TK OK vào kho thất bại: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(null);
    }
  };

  const handleDeleteOkSelected = async () => {
    const ids = [...selectedOkIds];
    if (ids.length === 0) return;
    const ok = window.confirm(`Xóa ${ids.length} dòng TK OK đã chọn?`);
    if (!ok) return;
    setBusy('deleteOk');
    onError(null);
    try {
      const res = await api.harvest.deleteCheckOkAccounts(ids);
      onNotice('info', `Đã xóa ${res.deleted} dòng TK OK.`);
      setSelectedOkIds(new Set());
      await onReloadCheckOk();
    } catch (err) {
      onError(`Xóa TK OK thất bại: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="hv-settings-wrap">
      <div className="hv-filter-pills" role="tablist" aria-label="Chế độ Check Acc">
        <button
          type="button"
          className={`hv-filter-chip ${viewMode === 'run' ? 'active' : ''}`}
          onClick={() => setViewMode('run')}
        >
          1. Check tài khoản
        </button>
        <button
          type="button"
          className={`hv-filter-chip ${viewMode === 'ok' ? 'active' : ''}`}
          onClick={() => setViewMode('ok')}
        >
          2. TK OK ({checkOkRows.length})
        </button>
      </div>

      {viewMode === 'run' ? (
        <>
          <section className="card">
            <div className="card-title-row">
              <span className="card-title">Danh sách tài khoản &amp; proxy kiểm tra</span>
              <span className="muted hv-tabular">
                {checkStatus.running ? `Đang chạy ${checkStatus.lanes} luồng` : 'Sẵn sàng'}
              </span>
            </div>

            <div className="hv-cfg-grid">
              <div className="field">
                <label htmlFor="hv-chk-accounts">
                  Danh sách tài khoản (user|pass hoặc user|pass|.shopee.vn=SPC_F=...)
                </label>
                <textarea
                  id="hv-chk-accounts"
                  className="textarea mono hv-mono-area"
                  rows={7}
                  readOnly={checkStatus.running}
                  value={accountsText}
                  onChange={(e) => setAccountsText(e.target.value)}
                  placeholder="buyer01|pass123|.shopee.vn=SPC_F=..."
                />
              </div>

              <div className="field">
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <label htmlFor="hv-chk-proxies">
                    Danh sách KiotProxy key / proxy tĩnh (mỗi acc 1 IP mới)
                  </label>
                  <button
                    type="button"
                    className="btn btn-xs btn-ghost"
                    disabled={checkStatus.running || !poolRawText.trim()}
                    onClick={() => {
                      setProxyListText(poolRawText);
                      setRegion(poolRegion);
                      setProxyType(poolProxyType);
                      onNotice('info', 'Đã chép danh sách từ kho KiotProxy chung.');
                    }}
                  >
                    Chép từ kho KiotProxy chung
                  </button>
                </div>
                <textarea
                  id="hv-chk-proxies"
                  className="textarea mono hv-mono-area"
                  rows={7}
                  readOnly={checkStatus.running}
                  value={proxyListText}
                  onChange={(e) => setProxyListText(e.target.value)}
                  placeholder="Kxxxxxxxxx&#10;http://user:pass@1.2.3.4:8080"
                />
              </div>
            </div>

            <div className="hv-batch-bar">
              <label className="hv-inline-field">
                <span>Số luồng (1–5)</span>
                <input
                  type="number"
                  min={1}
                  max={5}
                  step={1}
                  className="input hv-num-input"
                  disabled={checkStatus.running}
                  value={lanes}
                  onChange={(e) => setLanes(Math.max(1, Math.min(5, Number(e.target.value) || 1)))}
                />
              </label>
              <label className="hv-inline-field">
                <span>Giữ trình duyệt (0–30 giây)</span>
                <input
                  type="number"
                  min={0}
                  max={30}
                  step={1}
                  className="input hv-num-input"
                  disabled={checkStatus.running}
                  value={holdSeconds}
                  onChange={(e) =>
                    setHoldSeconds(Math.max(0, Math.min(30, Number(e.target.value) || 0)))
                  }
                />
              </label>
              <label className="hv-inline-field">
                <span>Vùng</span>
                <select
                  className="select"
                  style={{ width: 112, padding: '4px 6px', fontSize: 11 }}
                  disabled={checkStatus.running}
                  value={region}
                  onChange={(e) => setRegion(e.target.value as HarvestProxyRegion)}
                >
                  {HARVEST_REGION_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="hv-inline-field">
                <span>Loại proxy</span>
                <select
                  className="select"
                  style={{ width: 92, padding: '4px 6px', fontSize: 11 }}
                  disabled={checkStatus.running}
                  value={proxyType}
                  onChange={(e) => setProxyType(e.target.value as HarvestProxyType)}
                >
                  {HARVEST_PROXY_TYPE_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>

              <button
                type="button"
                className="btn btn-xs btn-shopee"
                disabled={!sidecarConnected || isSlotBusy || checkStatus.running || starting || busy !== null}
                onClick={() => void handleStartCheck()}
              >
                {starting ? 'Đang chạy...' : 'Chạy Check'}
              </button>
              <button
                type="button"
                className="btn btn-xs btn-stop-now"
                disabled={!checkStatus.running || busy === 'stop'}
                onClick={() => void handleStopCheck()}
              >
                Dừng
              </button>
              <button
                type="button"
                className="btn btn-xs"
                disabled={!sidecarConnected || checkStatus.running || starting || busy !== null}
                onClick={() => void handleSaveDraft()}
              >
                Lưu nháp
              </button>
            </div>

            {checkStatus.phaseText && (
              <div
                className={`hv-progress-banner ${
                  checkStatus.running
                    ? 'is-running'
                    : checkStatus.ok
                      ? 'is-ok'
                      : 'is-err'
                }`}
              >
                <div className="hv-phase-text">{checkStatus.phaseText}</div>
              </div>
            )}

            <div className="hv-stats-grid hv-stats-grid-5">
              <div className="hv-stat-card">
                <div className="hv-stat-label">Đã xử lý</div>
                <div className="hv-stat-value">
                  {checkStatus.processed}/{checkStatus.total}
                </div>
              </div>
              <div className="hv-stat-card">
                <div className="hv-stat-label">OK</div>
                <div className="hv-stat-value hv-tone-ok-text">{checkStatus.okCount}</div>
              </div>
              <div className="hv-stat-card">
                <div className="hv-stat-label">Sai MK / Khóa</div>
                <div className="hv-stat-value hv-tone-err-text">
                  {checkStatus.wrongPasswordCount}
                </div>
              </div>
              <div className="hv-stat-card">
                <div className="hv-stat-label">Cần xử lý tay</div>
                <div className="hv-stat-value hv-tone-todo-text">
                  {checkStatus.needsManualCount}
                </div>
              </div>
              <div className="hv-stat-card">
                <div className="hv-stat-label">Lỗi</div>
                <div className="hv-stat-value hv-tone-err-text">{checkStatus.errorCount}</div>
              </div>
            </div>
          </section>

          <section className="hv-log-box">
            <div className="log-header">
              <strong style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                Nhật ký Check Acc ({filteredLogs.length})
              </strong>
              <div className="row">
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
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  onClick={onClearCheckLogs}
                >
                  Xoá
                </button>
              </div>
            </div>
            <div className="hv-log-body">
              {filteredLogs.length === 0 && (
                <div className="muted">Chưa có nhật ký Check Acc nào.</div>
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
          </section>
        </>
      ) : (
        <section className="card">
          <div className="card-title-row">
            <span className="card-title">Danh sách TK OK ({checkOkRows.length})</span>
            <span className="muted">Lưu vào kho sẽ tự chép cookie phiên sang phân vùng Buyer</span>
          </div>

          <div className="hv-controls-bar">
            <button
              type="button"
              className="btn btn-xs"
              disabled={checkOkRows.length === 0}
              onClick={toggleAllOk}
            >
              {allOkSelected ? 'Bỏ chọn tất cả' : 'Chọn tất cả'}
            </button>
            <button
              type="button"
              className="btn btn-xs btn-primary"
              disabled={!sidecarConnected || selectedOkIds.size === 0 || busy !== null}
              onClick={() => void handlePromoteSelected()}
            >
              {busy === 'promote'
                ? 'Đang chuyển...'
                : 'Lưu vào kho Tài khoản & Chuyển Cookie'}
            </button>
            <button
              type="button"
              className="btn btn-xs btn-danger"
              disabled={!sidecarConnected || selectedOkIds.size === 0 || busy !== null}
              onClick={() => void handleDeleteOkSelected()}
            >
              Xóa dòng đã chọn
            </button>
            <button
              type="button"
              className="btn btn-xs"
              disabled={!sidecarConnected}
              onClick={() => void onReloadCheckOk()}
            >
              Tải lại
            </button>
          </div>

          <div className="hv-table-wrap">
            <table className="hv-table">
              <thead>
                <tr>
                  <th style={{ width: 28 }}>
                    <input
                      type="checkbox"
                      checked={allOkSelected}
                      disabled={checkOkRows.length === 0}
                      onChange={toggleAllOk}
                      aria-label="Chọn tất cả TK OK"
                    />
                  </th>
                  <th style={{ width: 140 }}>Username</th>
                  <th>Chuỗi đăng nhập (đã che MK)</th>
                  <th style={{ width: 135 }}>Thời gian</th>
                  <th style={{ width: 70 }}>Trạng thái</th>
                </tr>
              </thead>
              <tbody>
                {checkOkRows.length === 0 && (
                  <tr>
                    <td colSpan={5} className="hv-empty-cell">
                      Chưa có tài khoản OK nào. Chạy Check tài khoản trước.
                    </td>
                  </tr>
                )}
                {checkOkRows.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <input
                        type="checkbox"
                        checked={selectedOkIds.has(row.id)}
                        onChange={() => toggleOneOk(row.id)}
                        aria-label={`Chọn ${row.username}`}
                      />
                    </td>
                    <td style={{ fontWeight: 600 }}>{row.username || '—'}</td>
                    <td className="mono">{maskBuyerLoginHv(row.loginLine)}</td>
                    <td className="hv-tabular muted">
                      {new Date(row.checkedAt).toLocaleString('vi-VN')}
                    </td>
                    <td>
                      <span className="hv-pill hv-pill-ok">{row.statusText || 'OK'}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
