import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BrowserProfileDto,
  DiscoveredShopDto,
  OrdersPickupAlertDto,
  OrdersReturnCodeRowDto,
  OrdersRowDto,
  OrdersShopStateDto,
  OrdersStatsDto,
  OrdersStatusFilter
} from '@new-shopee-tools/shared-contracts';
import {
  formatOrdersDate,
  formatOrdersDateTime,
  formatVnd,
  isMissingSlipEligible,
  ORDERS_STATUS_FILTER_OPTIONS,
  orderStatusMeta,
  returnStatusMeta,
  type OrdersListViewMode
} from './types';

interface OrdersListSubTabProps {
  profiles: BrowserProfileDto[];
  selectedProfile: BrowserProfileDto | null;
  sidecarConnected: boolean;
  refreshToken: number;
  onError: (msg: string | null) => void;
}

const PAGE_SIZE = 50;

const EMPTY_STATS: OrdersStatsDto = {
  totalOrders: 0,
  prepareCount: 0,
  cancelledCount: 0,
  deliveredCount: 0,
  missingFinalCount: 0,
  hasReturnCount: 0,
  pendingHubPushCount: 0,
  pendingGsheetCount: 0,
  returnCodesCount: 0
};

export function OrdersListSubTab({
  profiles,
  selectedProfile,
  sidecarConnected,
  refreshToken,
  onError
}: OrdersListSubTabProps): React.ReactElement {
  const api = window.shopeeApp;

  const [viewMode, setViewMode] = useState<OrdersListViewMode>('orders');
  const [profileFilter, setProfileFilter] = useState<number | null>(() => selectedProfile?.id ?? null);
  const [shopsVersion, setShopsVersion] = useState(0);
  const [shopOptions, setShopOptions] = useState<OrdersShopStateDto[]>([]);
  const [shopFilterKey, setShopFilterKey] = useState('');
  const [statusFilter, setStatusFilter] = useState<OrdersStatusFilter>('all');
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [offset, setOffset] = useState(0);

  const [stats, setStats] = useState<OrdersStatsDto>(EMPTY_STATS);
  const [orders, setOrders] = useState<OrdersRowDto[]>([]);
  const [ordersTotal, setOrdersTotal] = useState(0);
  const [returns, setReturns] = useState<OrdersReturnCodeRowDto[]>([]);
  const [returnsTotal, setReturnsTotal] = useState(0);

  const [loading, setLoading] = useState(false);
  const [pushingHub, setPushingHub] = useState(false);
  const [pushingGsheet, setPushingGsheet] = useState(false);
  const [resettingGsheet, setResettingGsheet] = useState(false);
  const [exportingCsv, setExportingCsv] = useState(false);
  const [flowRunning, setFlowRunning] = useState(false);
  const [pickupAlerts, setPickupAlerts] = useState<OrdersPickupAlertDto[]>([]);
  const [dismissingAlertKey, setDismissingAlertKey] = useState<string | null>(null);
  const [profileInvoiceDir, setProfileInvoiceDir] = useState('');
  const [redownloadingSn, setRedownloadingSn] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ level: 'ok' | 'warn' | 'info'; text: string } | null>(null);

  const listReqRef = useRef(0);
  const statsReqRef = useRef(0);
  const shopsReqRef = useRef(0);
  const alertsReqRef = useRef(0);
  const settingsReqRef = useRef(0);
  const prevSelectedProfileIdRef = useRef<number | null>(selectedProfile?.id ?? null);

  // Sync profileFilter when user switches selected account in global sidebar
  useEffect(() => {
    const nextId = selectedProfile?.id ?? null;
    if (nextId !== prevSelectedProfileIdRef.current) {
      prevSelectedProfileIdRef.current = nextId;
      setProfileFilter(nextId);
      setShopFilterKey('');
      setOffset(0);
    }
  }, [selectedProfile?.id]);

  // Fall back if currently filtered profile was deleted
  useEffect(() => {
    if (profileFilter !== null && !profiles.some((p) => p.id === profileFilter)) {
      setProfileFilter(selectedProfile?.id ?? null);
      setShopFilterKey('');
      setOffset(0);
    }
  }, [profiles, profileFilter, selectedProfile?.id]);

  // Track discovered shop updates for active profileFilter (or all profiles)
  useEffect(() => {
    const offShops = api.events.onShopsChanged((changedProfileId) => {
      if (profileFilter === null || changedProfileId === profileFilter) {
        setShopsVersion((v) => v + 1);
      }
    });
    return () => {
      offShops();
    };
  }, [api, profileFilter]);

  const profileNameMap = useMemo(() => {
    const map = new Map<number, string>();
    for (const p of profiles) map.set(p.id, p.name);
    return map;
  }, [profiles]);

  // Track global browser flow running state for disabling redownloadSlip
  useEffect(() => {
    let active = true;
    void api.flows
      .getProgress()
      .then((p) => {
        if (active) setFlowRunning(Boolean(p.running));
      })
      .catch(() => undefined);
    const offProgress = api.events.onProgress((p) => {
      setFlowRunning(Boolean(p.running));
    });
    return () => {
      active = false;
      offProgress();
    };
  }, [api]);

  // Debounce search input
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const trimmed = searchInput.trim();
      setAppliedSearch((prev) => {
        if (prev !== trimmed) setOffset(0);
        return trimmed;
      });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  // Load shop filter options from orders shop states (plus discovered shops when filtered to a profile)
  useEffect(() => {
    if (!sidecarConnected) return;
    const reqId = ++shopsReqRef.current;
    if (profileFilter !== null) {
      void Promise.all([
        api.orders.listShopStates(profileFilter),
        api.shops.list(profileFilter).catch(() => [] as DiscoveredShopDto[])
      ])
        .then(([res, discovered]) => {
          if (shopsReqRef.current !== reqId) return;
          const states = (res.states ?? []).filter(
            (st) => st.profileId === null || st.profileId === profileFilter
          );
          const nextOptions: OrdersShopStateDto[] = [...states];
          for (const s of discovered) {
            const normLogin = (s.shopLogin ?? '').trim().toLowerCase();
            const candidateKey =
              s.rowKey || (s.shopId !== null ? String(s.shopId) : s.shopLogin || `shop:${s.id}`);
            const exists = nextOptions.some(
              (st) =>
                st.shopKey === candidateKey ||
                (st.shopRowKey !== null && st.shopRowKey === s.rowKey) ||
                (s.shopId !== null && st.shopId !== null && st.shopId === s.shopId) ||
                (normLogin.length > 0 && (st.shopLogin ?? '').trim().toLowerCase() === normLogin)
            );
            if (!exists) {
              nextOptions.push({
                shopKey: candidateKey,
                profileId: s.profileId,
                shopId: s.shopId,
                shopRowKey: s.rowKey,
                shopName: s.shopName,
                shopLogin: s.shopLogin,
                lastOrderCheckAt: null,
                lastReturnCheckAt: null,
                lastReturnCount: null,
                conSot: false,
                sotLyDo: null,
                orderCount: 0,
                prepareCount: 0,
                missingFinalCount: 0,
                returnCodeCount: 0
              });
            }
          }
          setShopOptions(nextOptions);
          setShopFilterKey((prev) =>
            prev && nextOptions.some((s) => s.shopKey === prev) ? prev : ''
          );
        })
        .catch(() => {
          if (shopsReqRef.current !== reqId) return;
          setShopOptions([]);
        });
      return;
    }

    void api.orders
      .listShopStates(null)
      .then((res) => {
        if (shopsReqRef.current !== reqId) return;
        const list = res.states ?? [];
        setShopOptions(list);
        setShopFilterKey((prev) => (prev && list.some((s) => s.shopKey === prev) ? prev : ''));
      })
      .catch(() => {
        if (shopsReqRef.current !== reqId) return;
        setShopOptions([]);
      });
  }, [api, profileFilter, refreshToken, shopsVersion, sidecarConnected]);

  const selectedShopFilter = useMemo(
    () => (shopFilterKey ? shopOptions.find((s) => s.shopKey === shopFilterKey) ?? null : null),
    [shopFilterKey, shopOptions]
  );

  const loadStats = useCallback(async () => {
    if (!sidecarConnected) return;
    const reqId = ++statsReqRef.current;
    try {
      const next = await api.orders.getStats({
        profileId: profileFilter,
        shopId: selectedShopFilter?.shopId ?? null,
        shopRowKey: selectedShopFilter?.shopRowKey ?? null
      });
      if (statsReqRef.current !== reqId) return;
      setStats(next);
    } catch {
      if (statsReqRef.current !== reqId) return;
      setStats(EMPTY_STATS);
    }
  }, [api, profileFilter, selectedShopFilter, sidecarConnected]);

  const loadList = useCallback(async () => {
    if (!sidecarConnected) return;
    const reqId = ++listReqRef.current;
    setLoading(true);
    try {
      if (viewMode === 'orders') {
        const res = await api.orders.query({
          profileId: profileFilter,
          shopId: selectedShopFilter?.shopId ?? null,
          shopRowKey: selectedShopFilter?.shopRowKey ?? null,
          statusFilter,
          search: appliedSearch || null,
          limit: PAGE_SIZE,
          offset
        });
        if (listReqRef.current !== reqId) return;
        setOrders(res.orders ?? []);
        setOrdersTotal(res.total ?? 0);
      } else {
        const res = await api.orders.listReturnCodes({
          profileId: profileFilter,
          shopId: selectedShopFilter?.shopId ?? null,
          shopRowKey: selectedShopFilter?.shopRowKey ?? null,
          search: appliedSearch || null,
          limit: PAGE_SIZE,
          offset
        });
        if (listReqRef.current !== reqId) return;
        setReturns(res.items ?? []);
        setReturnsTotal(res.total ?? 0);
      }
      onError(null);
    } catch (err) {
      if (listReqRef.current !== reqId) return;
      onError(
        `Không tải được ${viewMode === 'orders' ? 'danh sách đơn' : 'mã trả hàng'}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    } finally {
      if (listReqRef.current === reqId) {
        setLoading(false);
      }
    }
  }, [
    api,
    appliedSearch,
    offset,
    onError,
    profileFilter,
    selectedShopFilter,
    sidecarConnected,
    statusFilter,
    viewMode
  ]);

  const loadPickupAlerts = useCallback(async () => {
    if (!sidecarConnected) {
      setPickupAlerts([]);
      return;
    }
    const reqId = ++alertsReqRef.current;
    try {
      const res = await api.orders.listPickupAlerts({
        profileId: profileFilter,
        activeOnly: true
      });
      if (alertsReqRef.current !== reqId) return;
      setPickupAlerts(res.alerts ?? []);
    } catch {
      if (alertsReqRef.current !== reqId) return;
      setPickupAlerts([]);
    }
  }, [api, profileFilter, sidecarConnected]);

  const loadProfileInvoiceDir = useCallback(async () => {
    if (!sidecarConnected || profileFilter === null) {
      settingsReqRef.current += 1;
      setProfileInvoiceDir('');
      return;
    }
    const reqId = ++settingsReqRef.current;
    try {
      const s = await api.orders.getProfileSettings(profileFilter);
      if (settingsReqRef.current !== reqId) return;
      setProfileInvoiceDir((s.invoiceDir ?? '').trim());
    } catch {
      if (settingsReqRef.current !== reqId) return;
      setProfileInvoiceDir('');
    }
  }, [api, profileFilter, sidecarConnected]);

  useEffect(() => {
    void loadStats();
  }, [loadStats, refreshToken]);

  useEffect(() => {
    void loadList();
  }, [loadList, refreshToken]);

  useEffect(() => {
    void loadPickupAlerts();
  }, [loadPickupAlerts, refreshToken]);

  useEffect(() => {
    void loadProfileInvoiceDir();
  }, [loadProfileInvoiceDir, refreshToken]);

  const handleRefreshAll = () => {
    void loadStats();
    void loadList();
    void loadPickupAlerts();
    void loadProfileInvoiceDir();
  };

  const handleDismissAlert = async (alert: OrdersPickupAlertDto) => {
    const key = `${alert.profileId}:${alert.shopLogin}`;
    setDismissingAlertKey(key);
    onError(null);
    try {
      const res = await api.orders.dismissPickupAlert(alert.profileId, alert.shopLogin);
      if (res.hubError) {
        setNotice({
          level: 'warn',
          text: `Đã đóng cảnh báo "${alert.shopLogin}" cục bộ, nhưng lỗi đồng bộ Hub: ${res.hubError}`
        });
      } else if (res.dismissed) {
        setNotice({
          level: 'ok',
          text: `Đã đóng cảnh báo lỗi địa chỉ của shop "${alert.shopLogin}".`
        });
      } else {
        setNotice({
          level: 'info',
          text: `Không tìm thấy cảnh báo đang mở cho shop "${alert.shopLogin}".`
        });
      }
      await loadPickupAlerts();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onError(`Đóng cảnh báo lỗi địa chỉ thất bại: ${msg}`);
      setNotice({ level: 'warn', text: `Lỗi đóng cảnh báo: ${msg}` });
    } finally {
      setDismissingAlertKey(null);
    }
  };

  const handleOpenInvoiceDir = async () => {
    if (!profileInvoiceDir) return;
    try {
      const res = await api.orders.openInvoiceDir(profileInvoiceDir);
      if (!res.ok) {
        setNotice({
          level: 'warn',
          text: `Không mở được thư mục phiếu: ${res.error || 'Lỗi không xác định'}`
        });
      }
    } catch (err) {
      setNotice({
        level: 'warn',
        text: `Không mở được thư mục phiếu: ${err instanceof Error ? err.message : String(err)}`
      });
    }
  };

  const handleOpenSlipFile = async (filePath: string) => {
    try {
      const res = await api.orders.openSlipFile(filePath);
      if (!res.ok) {
        setNotice({
          level: 'warn',
          text: `Không mở được file PDF: ${res.error || 'Lỗi không xác định'}`
        });
      }
    } catch (err) {
      setNotice({
        level: 'warn',
        text: `Không mở được file PDF: ${err instanceof Error ? err.message : String(err)}`
      });
    }
  };

  const handleRedownloadSlip = async (order: OrdersRowDto) => {
    if (!order.profileId || flowRunning || redownloadingSn !== null) return;
    setRedownloadingSn(order.orderSn);
    onError(null);
    try {
      const res = await api.orders.redownloadSlip({
        profileId: order.profileId,
        orderSn: order.orderSn,
        shopRowKey: order.shopRowKey,
        shopId: order.shopId
      });
      if (res.ok && res.saved) {
        setNotice({
          level: 'ok',
          text: `Đã tải lại phiếu PDF cho đơn ${order.orderSn}${res.slipPath ? ` (${res.slipPath})` : ''}.`
        });
        handleRefreshAll();
      } else {
        setNotice({
          level: 'warn',
          text: `Tải lại phiếu đơn ${order.orderSn} thất bại: ${res.error || 'Không rõ lỗi'}`
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setNotice({
        level: 'warn',
        text: `Tải lại phiếu đơn ${order.orderSn} thất bại: ${msg}`
      });
    } finally {
      setRedownloadingSn(null);
    }
  };

  const handlePushHub = async () => {
    setPushingHub(true);
    onError(null);
    try {
      const res = await api.orders.pushPendingToHub();
      setNotice({
        level: res.failed > 0 || res.soldFailed > 0 ? 'warn' : 'ok',
        text: res.message || `Đã đẩy ${res.pushed}/${res.attempted} đơn lên Hub (lỗi ${res.failed}).`
      });
      handleRefreshAll();
    } catch (err) {
      onError(`Đẩy Hub thất bại: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setPushingHub(false);
    }
  };

  const handlePushGsheet = async () => {
    setPushingGsheet(true);
    onError(null);
    try {
      const res = await api.orders.pushToGsheet({
        profileId: profileFilter,
        shopId: selectedShopFilter?.shopId ?? null,
        shopRowKey: selectedShopFilter?.shopRowKey ?? null,
        includeReturnCodes: true
      });
      if (res.skipped) {
        setNotice({
          level: 'warn',
          text: `Bỏ qua đẩy GSheet: ${res.skipReason || 'Không rõ lý do'}`
        });
      } else {
        const parts = [
          `GSheet: gửi ${res.ordersSent}/${res.ordersConsidered} đơn`,
          `(+${res.ordersAdded} mới, ${res.ordersUpdated} cập nhật, ${res.ordersErrors} lỗi)`,
          `· trả hàng ${res.returnCodesSent} mã`
        ];
        if (res.warnings.length > 0) {
          parts.push(`— ${res.warnings[0]}`);
        }
        setNotice({
          level: res.ordersErrors > 0 || res.warnings.length > 0 ? 'warn' : 'ok',
          text: parts.join(' ')
        });
        handleRefreshAll();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onError(`Đẩy GSheet thất bại: ${msg}`);
      setNotice({ level: 'warn', text: `Lỗi đẩy GSheet: ${msg}` });
    } finally {
      setPushingGsheet(false);
    }
  };

  const handleResetGsheetFlags = async () => {
    if (!window.confirm('Đặt lại cờ GSheet để đẩy lại (giữ nguyên tab cũ và link PDF)?')) {
      return;
    }
    setResettingGsheet(true);
    onError(null);
    try {
      const res = await api.orders.resetGsheetFlags({
        profileId: profileFilter,
        shopId: selectedShopFilter?.shopId ?? null,
        shopRowKey: selectedShopFilter?.shopRowKey ?? null
      });
      setNotice({
        level: 'ok',
        text: `Đã đặt lại cờ GSheet cho ${res.resetCount} đơn (giữ nguyên tab cũ và link PDF).`
      });
      handleRefreshAll();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onError(`Đặt lại cờ GSheet thất bại: ${msg}`);
      setNotice({ level: 'warn', text: `Lỗi đặt lại cờ GSheet: ${msg}` });
    } finally {
      setResettingGsheet(false);
    }
  };

  const handleExportCsv = async () => {
    setExportingCsv(true);
    onError(null);
    try {
      const res = await api.orders.exportCsv({
        profileId: profileFilter,
        shopId: selectedShopFilter?.shopId ?? null,
        shopRowKey: selectedShopFilter?.shopRowKey ?? null,
        statusFilter,
        search: appliedSearch || null
      });
      if (res.canceled) {
        setNotice({ level: 'info', text: 'Đã huỷ xuất CSV.' });
      } else {
        setNotice({
          level: 'ok',
          text: `Đã xuất ${res.rowCount} đơn ra: ${res.filePath ?? ''}`
        });
      }
    } catch (err) {
      onError(`Xuất CSV thất bại: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setExportingCsv(false);
    }
  };

  const applyStatFilter = (nextView: OrdersListViewMode, nextStatus?: OrdersStatusFilter) => {
    setViewMode(nextView);
    if (nextStatus) setStatusFilter(nextStatus);
    setOffset(0);
  };

  const activeTotal = viewMode === 'orders' ? ordersTotal : returnsTotal;
  const pageStart = activeTotal === 0 ? 0 : offset + 1;
  const pageEnd = Math.min(activeTotal, offset + PAGE_SIZE);
  const canPrev = offset > 0;
  const canNext = offset + PAGE_SIZE < activeTotal;

  return (
    <div className="ord-stack">
      {pickupAlerts.length > 0 && (
        <section className="ord-alert-banner" role="alert">
          <div className="ord-alert-banner-head">
            <strong>
              ⚠ Cảnh báo lỗi địa chỉ lấy hàng ({pickupAlerts.length})
            </strong>
            <span className="shop-sub">
              Kiểm tra/sửa địa chỉ trên Shopee rồi bấm &ldquo;Đã sửa (Đóng)&rdquo;.
            </span>
          </div>
          <div className="ord-alert-list">
            {pickupAlerts.map((alert) => {
              const key = `${alert.profileId}:${alert.shopLogin}`;
              const profileLabel =
                profileFilter === null
                  ? profileNameMap.get(alert.profileId) ?? `Profile #${alert.profileId}`
                  : null;
              return (
                <div key={key} className="ord-alert-item">
                  <div className="ord-alert-meta">
                    {profileLabel && (
                      <span className="ord-badge ord-badge-muted">{profileLabel}</span>
                    )}
                    <strong className="mono">{alert.shopLogin}</strong>
                    <span>· Tỉnh: <strong>{alert.province || '—'}</strong></span>
                    <span className="shop-sub">{formatOrdersDateTime(alert.createdAt)}</span>
                    {alert.choDay && (
                      <span
                        className="ord-pill-warn"
                        title="Cảnh báo đang chờ đẩy lên Hub"
                      >
                        Chờ đẩy Hub
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    className="btn btn-xs btn-danger"
                    disabled={dismissingAlertKey === key}
                    onClick={() => void handleDismissAlert(alert)}
                  >
                    {dismissingAlertKey === key ? 'Đang đóng…' : 'Đã sửa (Đóng)'}
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {notice && (
        <div className={`ord-notice ord-notice-${notice.level}`} role="status">
          <span style={{ flex: 1, wordBreak: 'break-word' }}>{notice.text}</span>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            onClick={() => setNotice(null)}
          >
            ×
          </button>
        </div>
      )}

      {/* Stats Summary Strip */}
      <section className="ord-stats-grid" aria-label="Thống kê đơn hàng">
        <button
          type="button"
          className={`ord-stat-card ${viewMode === 'orders' && statusFilter === 'all' ? 'is-active' : ''}`}
          onClick={() => applyStatFilter('orders', 'all')}
        >
          <span className="ord-stat-val">{stats.totalOrders}</span>
          <span className="ord-stat-label">Tổng đơn</span>
        </button>
        <button
          type="button"
          className={`ord-stat-card is-warn ${viewMode === 'orders' && statusFilter === 'prepare' ? 'is-active' : ''}`}
          onClick={() => applyStatFilter('orders', 'prepare')}
        >
          <span className="ord-stat-val">{stats.prepareCount}</span>
          <span className="ord-stat-label">Chuẩn bị hàng</span>
        </button>
        <button
          type="button"
          className={`ord-stat-card is-danger ${viewMode === 'orders' && statusFilter === 'cancelled' ? 'is-active' : ''}`}
          onClick={() => applyStatFilter('orders', 'cancelled')}
        >
          <span className="ord-stat-val">{stats.cancelledCount}</span>
          <span className="ord-stat-label">Đã hủy</span>
        </button>
        <button
          type="button"
          className={`ord-stat-card is-ok ${viewMode === 'orders' && statusFilter === 'delivered' ? 'is-active' : ''}`}
          onClick={() => applyStatFilter('orders', 'delivered')}
        >
          <span className="ord-stat-val">{stats.deliveredCount}</span>
          <span className="ord-stat-label">Đã giao</span>
        </button>
        <button
          type="button"
          className={`ord-stat-card is-danger ${viewMode === 'orders' && statusFilter === 'missing_final' ? 'is-active' : ''}`}
          onClick={() => applyStatFilter('orders', 'missing_final')}
        >
          <span className="ord-stat-val">{stats.missingFinalCount}</span>
          <span className="ord-stat-label">Thiếu tiền cuối</span>
        </button>
        <button
          type="button"
          className={`ord-stat-card is-warn ${viewMode === 'orders' && statusFilter === 'has_return' ? 'is-active' : ''}`}
          onClick={() => applyStatFilter('orders', 'has_return')}
        >
          <span className="ord-stat-val">{stats.hasReturnCount}</span>
          <span className="ord-stat-label">Có trả hàng</span>
        </button>
        <div className="ord-stat-card is-info">
          <span className="ord-stat-val">{stats.pendingHubPushCount}</span>
          <span className="ord-stat-label">Chờ đẩy Hub</span>
        </div>
        <div className="ord-stat-card is-info">
          <span className="ord-stat-val">{stats.pendingGsheetCount}</span>
          <span className="ord-stat-label">Chờ GSheet</span>
        </div>
        <button
          type="button"
          className={`ord-stat-card is-warn ${viewMode === 'returns' ? 'is-active' : ''}`}
          onClick={() => applyStatFilter('returns')}
        >
          <span className="ord-stat-val">{stats.returnCodesCount}</span>
          <span className="ord-stat-label">Mã trả hàng</span>
        </button>
      </section>

      {/* Main List Card */}
      <section className="card">
        <div className="card-title-row" style={{ flexWrap: 'wrap' }}>
          <div className="ord-view-toggle" role="tablist" aria-label="Chế độ xem danh sách">
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'orders'}
              className={`ord-view-btn ${viewMode === 'orders' ? 'active' : ''}`}
              onClick={() => {
                setViewMode('orders');
                setOffset(0);
              }}
            >
              Đơn hàng ({ordersTotal})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'returns'}
              className={`ord-view-btn ${viewMode === 'returns' ? 'active' : ''}`}
              onClick={() => {
                setViewMode('returns');
                setOffset(0);
              }}
            >
              Mã trả hàng ({returnsTotal})
            </button>
          </div>
          <div className="row-wrap">
            {profileFilter !== null && profileInvoiceDir && (
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => void handleOpenInvoiceDir()}
              >
                Mở thư mục phiếu
              </button>
            )}
            <button
              type="button"
              className="btn btn-xs"
              disabled={!sidecarConnected || loading}
              onClick={handleRefreshAll}
            >
              {loading ? 'Đang tải…' : 'Làm mới'}
            </button>
            <button
              type="button"
              className="btn btn-xs btn-primary"
              disabled={!sidecarConnected || pushingHub}
              onClick={() => void handlePushHub()}
            >
              {pushingHub ? 'Đang đẩy…' : 'Đẩy Hub'}
            </button>
            <button
              type="button"
              className="btn btn-xs"
              disabled={!sidecarConnected || pushingGsheet || resettingGsheet}
              onClick={() => void handlePushGsheet()}
            >
              {pushingGsheet ? 'Đang đẩy GS…' : 'Đẩy GSheet'}
            </button>
            <button
              type="button"
              className="btn btn-xs"
              disabled={!sidecarConnected || pushingGsheet || resettingGsheet}
              onClick={() => void handleResetGsheetFlags()}
            >
              {resettingGsheet ? 'Đang đặt lại…' : 'Đẩy lại GSheet'}
            </button>
            <button
              type="button"
              className="btn btn-xs"
              disabled={!sidecarConnected || exportingCsv}
              onClick={() => void handleExportCsv()}
            >
              {exportingCsv ? 'Đang xuất…' : 'Xuất CSV'}
            </button>
          </div>
        </div>

        {/* Filter Bar */}
        <div className="ord-filter-bar">
          <select
            className="select ord-filter-select"
            aria-label="Lọc theo hồ sơ"
            value={profileFilter !== null ? String(profileFilter) : ''}
            onChange={(e) => {
              setProfileFilter(e.target.value ? Number(e.target.value) : null);
              setShopFilterKey('');
              setOffset(0);
            }}
          >
            <option value="">Tất cả hồ sơ</option>
            {profiles.map((p) => (
              <option key={p.id} value={String(p.id)}>
                {p.name}
              </option>
            ))}
          </select>

          <select
            className="select ord-filter-select"
            aria-label="Lọc theo shop"
            value={shopFilterKey}
            onChange={(e) => {
              setShopFilterKey(e.target.value);
              setOffset(0);
            }}
          >
            <option value="">Tất cả shop</option>
            {shopOptions.map((s) => (
              <option key={s.shopKey} value={s.shopKey}>
                {s.shopName || s.shopLogin || s.shopRowKey || s.shopKey}
                {s.shopId !== null ? ` (#${s.shopId})` : ''}
              </option>
            ))}
          </select>

          {viewMode === 'orders' && (
            <select
              className="select ord-filter-select"
              aria-label="Lọc trạng thái đơn"
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value as OrdersStatusFilter);
                setOffset(0);
              }}
            >
              {ORDERS_STATUS_FILTER_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          )}

          <input
            className="input ord-search-input"
            placeholder="Tìm mã đơn, vận đơn, người mua, SKU/SP, mã trả hàng…"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                setAppliedSearch(searchInput.trim());
                setOffset(0);
              }
            }}
          />
        </div>

        {/* Orders Table */}
        {viewMode === 'orders' ? (
          <div className="ord-table-wrap">
            <table className="ord-table ord-table-wide">
              <thead>
                <tr>
                  <th>Mã đơn</th>
                  <th>Shop</th>
                  <th>Trạng thái</th>
                  <th>Vận chuyển / Mã VĐ</th>
                  <th>Người mua</th>
                  <th className="ord-num-col">Tổng / Tiền cuối</th>
                  <th>SP chi tiết</th>
                  <th>Phiếu giao</th>
                  <th>Hub / GSheet</th>
                  <th>Cập nhật</th>
                </tr>
              </thead>
              <tbody>
                {orders.length === 0 ? (
                  <tr>
                    <td colSpan={10} className="ord-empty-cell">
                      {loading ? 'Đang tải danh sách đơn…' : 'Không có đơn hàng nào khớp bộ lọc.'}
                    </td>
                  </tr>
                ) : (
                  orders.map((row) => {
                    const st = orderStatusMeta(row.status);
                    const missingFinal = row.finalAmount === null;
                    const missingSlipEligible = isMissingSlipEligible(row);
                    const isRedownloading = redownloadingSn === row.orderSn;
                    return (
                      <tr key={row.orderSn}>
                        <td>
                          <div
                            className="mono ord-order-sn"
                            title={row.shopeeOrderId ? `shopeeOrderId: ${row.shopeeOrderId}` : row.orderSn}
                          >
                            {row.orderSn}
                          </div>
                          {row.shopeeOrderId && (
                            <div className="shop-sub">ID: {row.shopeeOrderId}</div>
                          )}
                        </td>
                        <td>
                          <div
                            className="shop-name"
                            style={{ maxWidth: 150 }}
                            title={row.shopName ?? row.shopLogin ?? row.shopRowKey ?? ''}
                          >
                            {row.shopName || row.shopLogin || row.shopRowKey || (row.shopId ? `#${row.shopId}` : '—')}
                          </div>
                          {row.shopLogin && row.shopName && (
                            <div className="shop-sub">{row.shopLogin}</div>
                          )}
                        </td>
                        <td>
                          <div className="ord-status-stack">
                            <span className={st.className} title={row.statusDescription ?? row.status ?? ''}>
                              {st.label}
                            </span>
                            {row.cancelReason && (
                              <span className="ord-sub-warn" title={row.cancelReason}>
                                {row.cancelReason}
                              </span>
                            )}
                            {row.returnRequestCode && (
                              <span className="ord-badge ord-badge-danger" title="Mã yêu cầu trả hàng">
                                TH: {row.returnRequestCode}
                              </span>
                            )}
                          </div>
                        </td>
                        <td>
                          <div className="ord-cell-primary">
                            {row.shippingCarrier || '—'}
                          </div>
                          {row.trackingNumber && (
                            <div className="shop-sub">{row.trackingNumber}</div>
                          )}
                        </td>
                        <td>
                          <div className="ord-cell-primary">{row.buyerName || '—'}</div>
                        </td>
                        <td className="ord-num-col">
                          <div className="ord-money-sub">
                            Tổng: {formatVnd(row.totalAmount, row.totalAmountText)}
                          </div>
                          {missingFinal ? (
                            <div className="ord-missing-final">
                              Cuối: <span className="ord-badge ord-badge-danger">Thiếu</span>
                            </div>
                          ) : (
                            <div className="ord-money-final">
                              Cuối: {formatVnd(row.finalAmount, row.finalAmountText)}
                            </div>
                          )}
                        </td>
                        <td>
                          <div
                            className="ord-items-cell"
                            title={row.itemsSummary ?? ''}
                          >
                            {row.itemsSummary || <span className="muted">—</span>}
                          </div>
                        </td>
                        <td>
                          <div className="ord-slip-cell">
                            {row.hasValidSlip && row.slipPath ? (
                              <div className="ord-slip-row">
                                <span className="ord-pill-ok">Có PDF</span>
                                <button
                                  type="button"
                                  className="btn btn-xs"
                                  title={row.slipPath}
                                  onClick={() => void handleOpenSlipFile(row.slipPath!)}
                                >
                                  Mở PDF
                                </button>
                              </div>
                            ) : missingSlipEligible ? (
                              <div className="ord-slip-row">
                                <span className="ord-pill-warn">Thiếu phiếu</span>
                                <button
                                  type="button"
                                  className="btn btn-xs"
                                  disabled={
                                    flowRunning ||
                                    redownloadingSn !== null ||
                                    !row.profileId
                                  }
                                  title={
                                    !row.profileId
                                      ? 'Đơn chưa gắn profile nên không thể tải lại phiếu'
                                      : flowRunning
                                        ? 'Đang có luồng trình duyệt khác chạy'
                                        : 'Tải lại phiếu PDF từ Shopee'
                                  }
                                  onClick={() => void handleRedownloadSlip(row)}
                                >
                                  {isRedownloading ? 'Đang tải…' : 'Tải phiếu'}
                                </button>
                              </div>
                            ) : (
                              <span className="muted">—</span>
                            )}
                            {row.preparedAt && (
                              <span
                                className="shop-sub"
                                title={`Chuẩn bị hàng lúc ${formatOrdersDateTime(row.preparedAt)}`}
                              >
                                CB: {formatOrdersDateTime(row.preparedAt)}
                              </span>
                            )}
                          </div>
                        </td>
                        <td>
                          <div className="ord-status-stack">
                            {row.hubSyncedAt ? (
                              <span
                                className="ord-badge ord-badge-ok"
                                title={`Đẩy Hub lúc ${formatOrdersDateTime(row.hubSyncedAt)} (gen ${row.hubPushGen})`}
                              >
                                Hub ✓
                              </span>
                            ) : (
                              <span className="ord-badge ord-badge-warn">Chờ đẩy</span>
                            )}
                            {row.soldCountedAt ? (
                              <span
                                className="ord-badge ord-badge-info"
                                title={`Đã đếm bán lúc ${formatOrdersDateTime(row.soldCountedAt)}`}
                              >
                                Đã bán ✓
                              </span>
                            ) : (
                              <span className="shop-sub">Chưa đếm bán</span>
                            )}
                            {row.gsheetSyncedAt ? (
                              <div className="ord-gsheet-row">
                                <span
                                  className="ord-gsheet-badge"
                                  title={`Đã ghi Google Sheet lúc ${formatOrdersDateTime(row.gsheetSyncedAt)}`}
                                >
                                  GS: {row.gsheetTab || 'Đã ghi'}
                                </span>
                                {row.gsheetFileUrl &&
                                  /^https:\/\//i.test(row.gsheetFileUrl.trim()) && (
                                    <a
                                      className="ord-gsheet-link"
                                      href={row.gsheetFileUrl.trim()}
                                      target="_blank"
                                      rel="noreferrer"
                                      title={row.gsheetFileUrl.trim()}
                                    >
                                      PDF Drive
                                    </a>
                                  )}
                              </div>
                            ) : (
                              <span className="ord-gsheet-pending">Chưa GSheet</span>
                            )}
                          </div>
                        </td>
                        <td className="ord-date-cell">
                          {formatOrdersDateTime(row.updatedAt)}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        ) : (
          /* Return Codes Table */
          <div className="ord-table-wrap">
            <table className="ord-table ord-table-wide">
              <thead>
                <tr>
                  <th>Mã trả hàng</th>
                  <th>Mã đơn</th>
                  <th>Shop</th>
                  <th>Trạng thái</th>
                  <th>Lý do</th>
                  <th>Người mua</th>
                  <th>Ngày yêu cầu</th>
                  <th>Lần thấy gần nhất</th>
                </tr>
              </thead>
              <tbody>
                {returns.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="ord-empty-cell">
                      {loading ? 'Đang tải danh sách mã trả hàng…' : 'Không có mã trả hàng nào khớp bộ lọc.'}
                    </td>
                  </tr>
                ) : (
                  returns.map((row) => {
                    const hasOrderSn = Boolean(row.orderSn && row.orderSn.trim());
                    const st = returnStatusMeta(row.status);
                    return (
                      <tr key={`${row.shopKey}-${row.returnCode}`}>
                        <td className="mono ord-order-sn">{row.returnCode}</td>
                        <td>
                          {hasOrderSn ? (
                            <span className="mono">{row.orderSn}</span>
                          ) : (
                            <span className="ord-badge ord-badge-warn">Chưa ghép</span>
                          )}
                        </td>
                        <td>
                          <div
                            className="shop-name"
                            style={{ maxWidth: 150 }}
                            title={row.shopName ?? row.shopLogin ?? row.shopRowKey ?? row.shopKey}
                          >
                            {row.shopName || row.shopLogin || row.shopRowKey || row.shopKey}
                          </div>
                          {row.shopId !== null && <div className="shop-sub">#{row.shopId}</div>}
                        </td>
                        <td>
                          <span className={st.className}>{st.label}</span>
                        </td>
                        <td style={{ maxWidth: 210, wordBreak: 'break-word' }}>
                          {row.reason || <span className="muted">—</span>}
                        </td>
                        <td>{row.buyerName || <span className="muted">—</span>}</td>
                        <td className="ord-date-cell">{formatOrdersDate(row.requestDate)}</td>
                        <td className="ord-date-cell">{formatOrdersDateTime(row.lastSeenAt)}</td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* Pagination */}
        <div className="ord-pagination">
          <span className="muted">
            {activeTotal === 0
              ? '0 dòng'
              : `Hiển thị ${pageStart}–${pageEnd} / ${activeTotal} dòng`}
          </span>
          <div className="row" style={{ gap: 6 }}>
            <button
              type="button"
              className="btn btn-xs"
              disabled={!canPrev || loading}
              onClick={() => setOffset((prev) => Math.max(0, prev - PAGE_SIZE))}
            >
              ← Trước
            </button>
            <button
              type="button"
              className="btn btn-xs"
              disabled={!canNext || loading}
              onClick={() => setOffset((prev) => prev + PAGE_SIZE)}
            >
              Sau →
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
