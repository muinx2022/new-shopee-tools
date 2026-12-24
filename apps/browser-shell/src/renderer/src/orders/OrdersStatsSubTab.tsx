import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  formatOrdersDateTime,
  formatVnd,
  type OrdersDashboardStatsDto,
  type OrdersStatisticBreakdownDto
} from './types';

interface OrdersStatsSubTabProps {
  sidecarConnected: boolean;
  refreshToken: number;
  onError: (msg: string | null) => void;
}

type StatsPresetKey = 'today' | '7d' | 'month';

const PRESET_OPTIONS: ReadonlyArray<{ id: StatsPresetKey; label: string }> = [
  { id: 'today', label: 'Hôm nay' },
  { id: '7d', label: '7 ngày' },
  { id: 'month', label: 'Tháng này' }
];

function toLocalDateInput(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getPresetRange(preset: StatsPresetKey): { fromDate: string; toDate: string } {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (preset === 'today') {
    const s = toLocalDateInput(today);
    return { fromDate: s, toDate: s };
  }
  if (preset === 'month') {
    const start = new Date(today.getFullYear(), today.getMonth(), 1);
    return { fromDate: toLocalDateInput(start), toDate: toLocalDateInput(today) };
  }
  const start7 = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6);
  return { fromDate: toLocalDateInput(start7), toDate: toLocalDateInput(today) };
}

function formatPercent(val: number): string {
  if (!Number.isFinite(val)) return '0,0%';
  return `${val.toLocaleString('vi-VN', {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1
  })}%`;
}

function sourceBannerClass(sourceKind: string): string {
  switch (sourceKind) {
    case 'hub':
      return 'ord-stats-source ord-stats-source-hub';
    case 'hub_empty_local_fallback':
    case 'local_offline':
      return 'ord-stats-source ord-stats-source-warn';
    case 'invalid':
      return 'ord-stats-source ord-stats-source-error';
    case 'standalone':
    default:
      return 'ord-stats-source ord-stats-source-muted';
  }
}

interface BreakdownTableProps {
  title: string;
  rows: OrdersStatisticBreakdownDto[];
  emptyText: string;
}

function BreakdownTable({ title, rows, emptyText }: BreakdownTableProps): React.ReactElement {
  return (
    <section className="card ord-stats-table-card">
      <div className="card-title-row">
        <span className="card-title">{title}</span>
        <span className="shop-sub">{rows.length} mục</span>
      </div>
      <div className="ord-table-wrap ord-stats-table-wrap">
        <table className="ord-table">
          <thead>
            <tr>
              <th>Nhãn</th>
              <th className="ord-num-col">Số đơn</th>
              <th className="ord-num-col">Giá trị</th>
              <th className="ord-num-col">%</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={4} className="ord-empty-cell">
                  {emptyText}
                </td>
              </tr>
            ) : (
              rows.map((row, idx) => (
                <tr key={`${row.label}-${idx}`}>
                  <td title={row.label}>{row.label || '—'}</td>
                  <td className="ord-num-col">{row.orderCount.toLocaleString('vi-VN')}</td>
                  <td className="ord-num-col">{formatVnd(row.value)}</td>
                  <td className="ord-num-col">{formatPercent(row.percentage)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export function OrdersStatsSubTab({
  sidecarConnected,
  refreshToken,
  onError
}: OrdersStatsSubTabProps): React.ReactElement {
  const api = window.shopeeApp;

  const initialRange = useMemo(() => getPresetRange('7d'), []);
  const [activePreset, setActivePreset] = useState<StatsPresetKey | null>('7d');
  const [fromDate, setFromDate] = useState(initialRange.fromDate);
  const [toDate, setToDate] = useState(initialRange.toDate);
  const [shopLogin, setShopLogin] = useState('');

  const [stats, setStats] = useState<OrdersDashboardStatsDto | null>(null);
  const [loading, setLoading] = useState(false);

  const reqIdRef = useRef(0);

  const loadDashboardStats = useCallback(async () => {
    if (!sidecarConnected) return;
    const reqId = ++reqIdRef.current;
    setLoading(true);
    try {
      const next = await api.orders.getDashboardStats({
        fromDate,
        toDate,
        shopLogin: shopLogin.trim() || null,
        preferHub: true
      });
      if (reqIdRef.current !== reqId) return;
      setStats(next);
      onError(null);
    } catch (err) {
      if (reqIdRef.current !== reqId) return;
      onError(
        `Không tải được thống kê Check đơn: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      if (reqIdRef.current === reqId) {
        setLoading(false);
      }
    }
  }, [api, fromDate, onError, shopLogin, sidecarConnected, toDate]);

  useEffect(() => {
    if (!sidecarConnected) return;
    void loadDashboardStats();
  }, [loadDashboardStats, refreshToken, sidecarConnected]);

  const handleSelectPreset = (preset: StatsPresetKey) => {
    const range = getPresetRange(preset);
    setActivePreset(preset);
    setFromDate(range.fromDate);
    setToDate(range.toDate);
  };

  const shopOptions = useMemo(() => {
    const list = stats?.shopOptions ?? [];
    const selected = shopLogin.trim();
    if (selected && !list.includes(selected)) {
      return [selected, ...list];
    }
    return list;
  }, [shopLogin, stats?.shopOptions]);

  const showShopBreakdown = !shopLogin.trim();
  const isLocalOnly = Boolean(stats && stats.sourceKind !== 'hub');

  return (
    <div className="ord-stack">
      <section className="card ord-stats-controls">
        <div className="ord-stats-presets-row">
          <div className="ord-stats-chips" role="group" aria-label="Khoảng ngày nhanh">
            {PRESET_OPTIONS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className={`ord-stats-chip ${activePreset === preset.id ? 'active' : ''}`}
                disabled={loading}
                onClick={() => handleSelectPreset(preset.id)}
              >
                {preset.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="btn btn-xs btn-primary"
            disabled={!sidecarConnected || loading}
            onClick={() => void loadDashboardStats()}
          >
            {loading ? 'Đang tải…' : 'Làm mới'}
          </button>
        </div>

        <div className="ord-stats-filter-grid">
          <label className="field">
            <span>Từ ngày</span>
            <input
              type="date"
              className="input mono"
              value={fromDate}
              onChange={(e) => {
                setActivePreset(null);
                setFromDate(e.target.value);
              }}
            />
          </label>
          <label className="field">
            <span>Đến ngày</span>
            <input
              type="date"
              className="input mono"
              value={toDate}
              onChange={(e) => {
                setActivePreset(null);
                setToDate(e.target.value);
              }}
            />
          </label>
          <label className="field ord-stats-shop-field">
            <span>Shop</span>
            <select
              className="select"
              value={shopLogin}
              onChange={(e) => setShopLogin(e.target.value)}
            >
              <option value="">Tất cả shop</option>
              {shopOptions.map((opt) => (
                <option key={opt} value={opt}>
                  {opt}
                </option>
              ))}
            </select>
          </label>
        </div>
      </section>

      {!sidecarConnected ? (
        <section className="card">
          <div className="ord-stats-empty">Chưa kết nối sidecar.</div>
        </section>
      ) : (
        <>
          {stats?.sourceText && (
            <div
              className={sourceBannerClass(stats.sourceKind)}
              title={stats.sourceTooltip ?? undefined}
              role="status"
            >
              {stats.sourceText}
            </div>
          )}

          {stats?.scopeText && <div className="ord-stats-scope">{stats.scopeText}</div>}

          {!stats && loading ? (
            <section className="card">
              <div className="ord-stats-empty">Đang tải dữ liệu thống kê…</div>
            </section>
          ) : stats && !stats.hasData ? (
            <section className="card">
              <div className="ord-stats-empty">
                {stats.emptyMessage || 'Chưa có dữ liệu đơn hàng trong khoảng ngày đã chọn.'}
              </div>
            </section>
          ) : (
            stats && (
              <>
                <div className="ord-stats-kpi-grid">
                  <div className="ord-stats-kpi-card">
                    <span className="ord-stats-kpi-label">Tổng đơn</span>
                    <span className="ord-stats-kpi-val">
                      {stats.totalOrders.toLocaleString('vi-VN')}
                    </span>
                  </div>
                  <div className="ord-stats-kpi-card">
                    <span className="ord-stats-kpi-label">Tổng SP</span>
                    <span className="ord-stats-kpi-val">
                      {stats.totalItems.toLocaleString('vi-VN')}
                    </span>
                  </div>
                  <div className="ord-stats-kpi-card is-warn">
                    <span className="ord-stats-kpi-label">Cần xử lý</span>
                    <span className="ord-stats-kpi-val">
                      {stats.needsAction.toLocaleString('vi-VN')}
                    </span>
                  </div>
                  <div className="ord-stats-kpi-card is-ok">
                    <span className="ord-stats-kpi-label">Đã giao</span>
                    <span className="ord-stats-kpi-val">
                      {stats.delivered.toLocaleString('vi-VN')}
                    </span>
                    {isLocalOnly && (
                      <span className="ord-stats-local-badge">chỉ đơn còn trên máy</span>
                    )}
                  </div>
                  <div className="ord-stats-kpi-card is-danger">
                    <span className="ord-stats-kpi-label">Đã hủy</span>
                    <span className="ord-stats-kpi-val">
                      {stats.cancelled.toLocaleString('vi-VN')}
                    </span>
                    {isLocalOnly && (
                      <span className="ord-stats-local-badge">chỉ đơn còn trên máy</span>
                    )}
                  </div>
                  <div className="ord-stats-kpi-card is-info">
                    <span className="ord-stats-kpi-label">Doanh thu ước tính</span>
                    <span className="ord-stats-kpi-val">{formatVnd(stats.revenue)}</span>
                    {isLocalOnly && (
                      <span className="ord-stats-local-badge">chỉ đơn còn trên máy</span>
                    )}
                  </div>
                </div>

                <div className="ord-stats-secondary">
                  <div className="ord-stats-sec-item">
                    <span className="ord-stats-sec-label">TB / đơn</span>
                    <strong className="ord-stats-sec-val">{formatVnd(stats.averageOrder)}</strong>
                  </div>
                  <div className="ord-stats-sec-item">
                    <span className="ord-stats-sec-label">Có mã vận đơn</span>
                    <strong className="ord-stats-sec-val">
                      {stats.withTracking.toLocaleString('vi-VN')}/
                      {stats.totalOrders.toLocaleString('vi-VN')} đơn
                    </strong>
                  </div>
                  <div className="ord-stats-sec-item">
                    <span className="ord-stats-sec-label">Độ phủ quyết toán</span>
                    <strong className="ord-stats-sec-val">
                      {stats.withFinalAmount.toLocaleString('vi-VN')}/
                      {stats.activeOrders.toLocaleString('vi-VN')} đơn hiệu lực
                    </strong>
                  </div>
                  <div className="ord-stats-sec-item">
                    <span className="ord-stats-sec-label">Đồng bộ gần nhất</span>
                    <strong className="ord-stats-sec-val">
                      {formatOrdersDateTime(stats.lastSyncedUtc)}
                    </strong>
                  </div>
                </div>

                <div className="ord-stats-tables">
                  <BreakdownTable
                    title="Phân bổ trạng thái"
                    rows={stats.statusRows}
                    emptyText="Chưa có dữ liệu trạng thái."
                  />

                  {showShopBreakdown && (
                    <section className="card ord-stats-table-card">
                      <div className="card-title-row">
                        <span className="card-title">Hiệu quả theo shop</span>
                        <span className="shop-sub">{stats.shopRows.length} shop</span>
                      </div>
                      <div className="ord-table-wrap ord-stats-table-wrap">
                        <table className="ord-table">
                          <thead>
                            <tr>
                              <th>Shop</th>
                              <th className="ord-num-col">Đơn</th>
                              <th className="ord-num-col">SP</th>
                              <th className="ord-num-col">Doanh thu</th>
                              <th className="ord-num-col">TB</th>
                              <th className="ord-num-col">% mã vận đơn</th>
                            </tr>
                          </thead>
                          <tbody>
                            {stats.shopRows.length === 0 ? (
                              <tr>
                                <td colSpan={6} className="ord-empty-cell">
                                  Chưa có dữ liệu theo shop.
                                </td>
                              </tr>
                            ) : (
                              stats.shopRows.map((row, idx) => (
                                <tr key={`${row.shop}-${idx}`}>
                                  <td className="mono" title={row.shop}>
                                    {row.shop || '—'}
                                  </td>
                                  <td className="ord-num-col">
                                    {row.orderCount.toLocaleString('vi-VN')}
                                  </td>
                                  <td className="ord-num-col">
                                    {row.itemCount.toLocaleString('vi-VN')}
                                  </td>
                                  <td className="ord-num-col">{formatVnd(row.revenue)}</td>
                                  <td className="ord-num-col">{formatVnd(row.average)}</td>
                                  <td className="ord-num-col">{formatPercent(row.trackingRate)}</td>
                                </tr>
                              ))
                            )}
                          </tbody>
                        </table>
                      </div>
                    </section>
                  )}

                  <BreakdownTable
                    title="Đơn vị vận chuyển"
                    rows={stats.carrierRows}
                    emptyText="Chưa có dữ liệu đơn vị vận chuyển."
                  />

                  <BreakdownTable
                    title="Phương thức thanh toán"
                    rows={stats.paymentRows}
                    emptyText="Chưa có dữ liệu phương thức thanh toán."
                  />
                </div>
              </>
            )
          )}
        </>
      )}
    </div>
  );
}
