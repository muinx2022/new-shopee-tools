import React, { useEffect, useMemo, useState } from 'react';
import {
  countProxyPoolLinesHv,
  formatTtlMinutesHv,
  HARVEST_PROXY_TYPE_OPTIONS,
  HARVEST_REGION_OPTIONS,
  maskBuyerLoginHv,
  parseBuyerLoginPreviewHv,
  type HarvestAccountFilter,
  type HarvestAccountsBundleDto,
  type HarvestAccountSessionStatus,
  type HarvestBuyerAccountDto,
  type HarvestProxyRegion,
  type HarvestProxyTestLineDto,
  type HarvestProxyType,
  type HarvestRunStatusDto
} from './types';

interface HarvestAccountsSubTabProps {
  sidecarConnected: boolean;
  bundle: HarvestAccountsBundleDto;
  sessionStatuses: Record<number, HarvestAccountSessionStatus>;
  runStatus: HarvestRunStatusDto;
  onReloadBundle: (refreshSessions?: boolean) => Promise<void>;
  onRefreshSessions: () => Promise<void>;
  onOpenAccountBrowser: (
    accountId: number,
    target?: 'login' | 'captcha' | 'home',
    autoLogin?: boolean
  ) => Promise<void>;
  onError: (msg: string | null) => void;
  onNotice: (level: 'ok' | 'warn' | 'info', text: string) => void;
}

interface AccountFormDraft {
  id: number | null;
  label: string;
  shopeeAccountLogin: string;
  openWithShopeeAccount: boolean;
  kiotProxyKey: string;
  region: HarvestProxyRegion;
  proxyType: HarvestProxyType;
  manualProxy: string;
  requireProxy: boolean;
  disabled: boolean;
}

const EMPTY_FORM: AccountFormDraft = {
  id: null,
  label: '',
  shopeeAccountLogin: '',
  openWithShopeeAccount: true,
  kiotProxyKey: '',
  region: 'random',
  proxyType: 'http',
  manualProxy: '',
  requireProxy: true,
  disabled: false
};

function toFormDraft(acc: HarvestBuyerAccountDto): AccountFormDraft {
  return {
    id: acc.id,
    label: acc.label,
    shopeeAccountLogin: acc.shopeeAccountLogin,
    openWithShopeeAccount: acc.openWithShopeeAccount,
    kiotProxyKey: acc.kiotProxyKey,
    region: acc.region,
    proxyType: acc.proxyType,
    manualProxy: acc.manualProxy,
    requireProxy: acc.requireProxy,
    disabled: acc.disabled
  };
}

export function HarvestAccountsSubTab({
  sidecarConnected,
  bundle,
  sessionStatuses,
  runStatus,
  onReloadBundle,
  onRefreshSessions,
  onOpenAccountBrowser,
  onError,
  onNotice
}: HarvestAccountsSubTabProps): React.ReactElement {
  const api = window.shopeeApp;

  // Section 1: Proxy Pool state
  const [poolRawText, setPoolRawText] = useState(bundle.proxyPool.rawText);
  const [poolRegion, setPoolRegion] = useState<HarvestProxyRegion>(bundle.proxyPool.region);
  const [poolProxyType, setPoolProxyType] = useState<HarvestProxyType>(bundle.proxyPool.proxyType);
  const [overrideAccountProxy, setOverrideAccountProxy] = useState(
    bundle.proxyPool.overrideAccountProxy
  );
  const [poolErrors, setPoolErrors] = useState<string[]>([]);
  const [testResults, setTestResults] = useState<HarvestProxyTestLineDto[]>([]);
  const [testSummary, setTestSummary] = useState<string>('');
  const [savingPool, setSavingPool] = useState(false);
  const [testingPool, setTestingPool] = useState(false);

  // Section 2: Accounts Table state
  const [filter, setFilter] = useState<HarvestAccountFilter>('usable');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<number>>(() => new Set());
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkLoginsText, setBulkLoginsText] = useState('');
  const [bulkProxiesText, setBulkProxiesText] = useState('');
  const [bulkRegion, setBulkRegion] = useState<HarvestProxyRegion>('random');
  const [bulkProxyType, setBulkProxyType] = useState<HarvestProxyType>('http');
  const [bulkResultText, setBulkResultText] = useState<string | null>(null);
  const [bulkInvalidLines, setBulkInvalidLines] = useState<string[]>([]);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // Section 3: Account detail form state
  const [form, setForm] = useState<AccountFormDraft>(EMPTY_FORM);
  const [revealLogin, setRevealLogin] = useState(false);

  useEffect(() => {
    setPoolRawText(bundle.proxyPool.rawText);
    setPoolRegion(bundle.proxyPool.region);
    setPoolProxyType(bundle.proxyPool.proxyType);
    setOverrideAccountProxy(bundle.proxyPool.overrideAccountProxy);
  }, [
    bundle.proxyPool.rawText,
    bundle.proxyPool.region,
    bundle.proxyPool.proxyType,
    bundle.proxyPool.overrideAccountProxy
  ]);

  useEffect(() => {
    const validIds = new Set(bundle.accounts.map((a) => a.id));
    setSelectedIds((prev) => {
      let changed = false;
      const next = new Set<number>();
      for (const id of prev) {
        if (validIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [bundle.accounts]);

  const livePoolCounts = useMemo(() => countProxyPoolLinesHv(poolRawText), [poolRawText]);
  const loginPreview = useMemo(
    () => parseBuyerLoginPreviewHv(form.shopeeAccountLogin),
    [form.shopeeAccountLogin]
  );

  const quarantinedSet = useMemo(
    () => new Set(runStatus.quarantinedAccountIds ?? []),
    [runStatus.quarantinedAccountIds]
  );
  const failedSet = useMemo(
    () => new Set(runStatus.failedAccountIds ?? []),
    [runStatus.failedAccountIds]
  );

  const isErroredAccount = (acc: HarvestBuyerAccountDto): boolean =>
    acc.disabled || Boolean(acc.lastError?.trim()) || Boolean(acc.captchaUrl?.trim());

  const counts = useMemo(() => {
    let usable = 0;
    let errored = 0;
    for (const acc of bundle.accounts) {
      if (isErroredAccount(acc)) errored++;
      else usable++;
    }
    return { usable, errored, total: bundle.accounts.length };
  }, [bundle.accounts]);

  const filteredAccounts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return bundle.accounts.filter((acc) => {
      const errored = isErroredAccount(acc);
      if (filter === 'usable' && errored) return false;
      if (filter === 'errored' && !errored) return false;
      if (!q) return true;
      return (
        acc.displayName.toLowerCase().includes(q) ||
        acc.username.toLowerCase().includes(q) ||
        acc.effectiveProxySummary.toLowerCase().includes(q) ||
        (acc.lastError ?? '').toLowerCase().includes(q)
      );
    });
  }, [bundle.accounts, filter, searchQuery]);

  const allFilteredChecked =
    filteredAccounts.length > 0 && filteredAccounts.every((a) => selectedIds.has(a.id));

  const toggleSelectAllFiltered = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allFilteredChecked) {
        for (const a of filteredAccounts) next.delete(a.id);
      } else {
        for (const a of filteredAccounts) next.add(a.id);
      }
      return next;
    });
  };

  const toggleRowSelect = (id: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSaveProxyPool = async () => {
    setSavingPool(true);
    setPoolErrors([]);
    onError(null);
    try {
      const res = await api.harvest.saveProxyPool({
        rawText: poolRawText,
        region: poolRegion,
        proxyType: poolProxyType,
        overrideAccountProxy
      });
      if (!res.ok) {
        setPoolErrors(res.errors);
        onNotice('warn', res.message);
        return;
      }
      setPoolErrors([]);
      onNotice('ok', res.message);
      await onReloadBundle(false);
    } catch (err) {
      onError(`Lưu kho proxy thất bại: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingPool(false);
    }
  };

  const handleTestProxies = async () => {
    setTestingPool(true);
    setPoolErrors([]);
    setTestSummary('');
    onError(null);
    try {
      const res = await api.harvest.testProxies({
        rawText: poolRawText,
        region: poolRegion,
        proxyType: poolProxyType
      });
      setTestResults(res.results);
      setPoolErrors(res.errors);
      setTestSummary(res.summaryText);
      onNotice(res.ok ? 'ok' : 'warn', res.summaryText);
    } catch (err) {
      onError(`Kiểm tra proxy thất bại: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTestingPool(false);
    }
  };

  const handleBulkImport = async () => {
    setBusyAction('bulk');
    setBulkResultText(null);
    setBulkInvalidLines([]);
    onError(null);
    try {
      const res = await api.harvest.bulkImportAccounts({
        loginsText: bulkLoginsText,
        proxiesText: bulkProxiesText || null,
        region: bulkRegion,
        proxyType: bulkProxyType
      });
      setBulkResultText(res.message);
      setBulkInvalidLines(res.invalidLines ?? []);
      onNotice(res.invalidLines.length > 0 ? 'warn' : 'ok', res.message);
      await onReloadBundle(true);
    } catch (err) {
      onError(`Import hàng loạt thất bại: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleImportLegacy = async (customFilePath?: string | null) => {
    setBusyAction('legacy');
    onError(null);
    try {
      const res = await api.harvest.importLegacyAccounts(customFilePath ?? null);
      onNotice(res.ok ? 'ok' : 'warn', res.message);
      if (res.ok) await onReloadBundle(true);
    } catch (err) {
      onError(`Nhập dữ liệu cũ thất bại: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyAction(null);
    }
  };

  const handlePickLegacyFile = async () => {
    onError(null);
    try {
      const path = await api.harvest.pickLegacyJsonFile();
      if (path) {
        await handleImportLegacy(path);
      }
    } catch (err) {
      onError(`Chọn file JSON cũ thất bại: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleReenableIds = async (ids: number[]) => {
    if (ids.length === 0) return;
    setBusyAction('reenable');
    onError(null);
    try {
      const res = await api.harvest.reenableAccounts(ids);
      onNotice('ok', `Đã bật lại ${res.updated} tài khoản Buyer.`);
      await onReloadBundle(false);
      if (form.id && ids.includes(form.id)) {
        setForm((prev) => ({ ...prev, disabled: false }));
      }
    } catch (err) {
      onError(`Bật lại tài khoản thất bại: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteIds = async (ids: number[], singleLabel?: string) => {
    if (ids.length === 0) return;
    const msg =
      ids.length === 1 && singleLabel
        ? `Xóa tài khoản Shopee Buyer "${singleLabel}"?`
        : `Xóa ${ids.length} tài khoản Shopee Buyer đã chọn?`;
    const ok = window.confirm(msg);
    if (!ok) return;
    setBusyAction('delete');
    onError(null);
    try {
      const res = await api.harvest.deleteAccounts(ids);
      onNotice('info', `Đã xóa ${res.deleted} tài khoản Buyer.`);
      if (form.id && ids.includes(form.id)) {
        setForm(EMPTY_FORM);
        setRevealLogin(false);
      }
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const id of ids) next.delete(id);
        return next;
      });
      await onReloadBundle(true);
    } catch (err) {
      onError(`Xóa tài khoản thất bại: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteSelected = () => handleDeleteIds([...selectedIds]);

  const handleSaveAccountForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.shopeeAccountLogin.trim()) {
      onError('Vui lòng nhập chuỗi đăng nhập Shopee Buyer (user|pass|...).');
      return;
    }
    setBusyAction('saveAcc');
    onError(null);
    try {
      const saved = await api.harvest.saveAccount({
        id: form.id,
        label: form.label.trim() || null,
        shopeeAccountLogin: form.shopeeAccountLogin.trim(),
        openWithShopeeAccount: form.openWithShopeeAccount,
        kiotProxyKey: form.kiotProxyKey.trim(),
        region: form.region,
        proxyType: form.proxyType,
        manualProxy: form.manualProxy.trim(),
        requireProxy: form.requireProxy,
        disabled: form.disabled
      });
      setForm(toFormDraft(saved));
      onNotice('ok', `Đã lưu tài khoản "${saved.displayName}".`);
      await onReloadBundle(true);
    } catch (err) {
      onError(`Lưu tài khoản thất bại: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleClearCookies = async (accountId: number) => {
    setBusyAction('clearCookies');
    onError(null);
    try {
      const res = await api.harvest.clearAccountCookies(accountId);
      onNotice('info', `Đã xoá ${res.clearedCookies} cookie phiên (đóng ${res.closedTabs} tab).`);
      await onRefreshSessions();
    } catch (err) {
      onError(`Xoá cookie thất bại: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyAction(null);
    }
  };

  const renderStatusBadge = (acc: HarvestBuyerAccountDto) => {
    if (runStatus.running && runStatus.currentAccountId === acc.id) {
      return <span className="hv-pill hv-pill-info">Đang cào</span>;
    }
    if (acc.captchaUrl || quarantinedSet.has(acc.id)) {
      return <span className="hv-pill hv-pill-warn">⚠ Captcha</span>;
    }
    if (acc.disabled || failedSet.has(acc.id) || acc.lastError) {
      return <span className="hv-pill hv-pill-err">Failed</span>;
    }
    return <span className="hv-pill hv-pill-ok">Sẵn sàng</span>;
  };

  return (
    <div className="hv-settings-wrap">
      {/* Section 1: KiotProxy Pool */}
      <section className="card">
        <div className="card-title-row">
          <span className="card-title">1. Kho KiotProxy &amp; Proxy Dùng Chung</span>
          <span className="muted hv-tabular">
            {livePoolCounts.kiotCount} KiotProxy key · {livePoolCounts.staticCount} proxy tĩnh
          </span>
        </div>

        <div className="field">
          <label htmlFor="hv-pool-textarea">
            Mỗi dòng 1 KiotProxy key hoặc proxy tĩnh (http://user:pass@host:port, host:port:user:pass, socks5://...)
          </label>
          <textarea
            id="hv-pool-textarea"
            className="textarea mono hv-mono-area"
            rows={4}
            value={poolRawText}
            onChange={(e) => setPoolRawText(e.target.value)}
            placeholder="Kxxxxxxxxxxxxxxx&#10;http://user:pass@1.2.3.4:8080"
          />
        </div>

        <div className="hv-inline-grid-3">
          <div className="field">
            <label htmlFor="hv-pool-region">Vùng</label>
            <select
              id="hv-pool-region"
              className="select"
              value={poolRegion}
              onChange={(e) => setPoolRegion(e.target.value as HarvestProxyRegion)}
            >
              {HARVEST_REGION_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="hv-pool-type">Loại proxy</label>
            <select
              id="hv-pool-type"
              className="select"
              value={poolProxyType}
              onChange={(e) => setPoolProxyType(e.target.value as HarvestProxyType)}
            >
              {HARVEST_PROXY_TYPE_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </div>
          <div className="hv-pool-actions">
            <button
              type="button"
              className="btn btn-xs btn-primary"
              disabled={!sidecarConnected || savingPool || testingPool}
              onClick={() => void handleSaveProxyPool()}
            >
              {savingPool ? 'Đang lưu...' : 'Lưu kho KiotProxy'}
            </button>
            <button
              type="button"
              className="btn btn-xs"
              disabled={!sidecarConnected || savingPool || testingPool}
              onClick={() => void handleTestProxies()}
            >
              {testingPool ? 'Đang test...' : 'Kiểm tra Proxy (Test IP & TTL)'}
            </button>
          </div>
        </div>

        <label className="checkbox-row hv-toggle-row">
          <input
            type="checkbox"
            checked={overrideAccountProxy}
            onChange={(e) => setOverrideAccountProxy(e.target.checked)}
          />
          <span>Cấp xoay vòng từ kho chung cho mọi tài khoản (tắt = chỉ cấp cho acc chưa gắn proxy riêng)</span>
        </label>

        {bundle.proxyPool.warnings.length > 0 && (
          <div className="hv-warnings-list">
            {bundle.proxyPool.warnings.map((w, idx) => (
              <div key={`${idx}-${w}`} className="hv-warning-item">
                ⚠ {w}
              </div>
            ))}
          </div>
        )}

        {poolErrors.length > 0 && (
          <div className="hv-validation-box" role="alert">
            {poolErrors.map((err, idx) => (
              <div key={`${idx}-${err}`}>• {err}</div>
            ))}
          </div>
        )}

        {(testResults.length > 0 || testSummary) && (
          <div className="hv-sub-section">
            {testSummary && (
              <div className="muted" style={{ fontSize: 11, fontWeight: 600 }}>
                {testSummary}
              </div>
            )}
            {testResults.length > 0 && (
              <div className="hv-table-wrap">
                <table className="hv-table">
                  <thead>
                    <tr>
                      <th style={{ width: 32 }}>#</th>
                      <th>Proxy (đã che)</th>
                      <th style={{ width: 64 }}>Loại</th>
                      <th style={{ width: 70 }}>Trạng thái</th>
                      <th style={{ width: 110 }}>IP thực</th>
                      <th style={{ width: 68 }}>TTL</th>
                      <th>Chi tiết</th>
                    </tr>
                  </thead>
                  <tbody>
                    {testResults.map((r) => (
                      <tr key={`${r.lineNumber}-${r.maskedLabel}`}>
                        <td className="hv-tabular">{r.lineNumber}</td>
                        <td className="mono">{r.maskedLabel}</td>
                        <td>{r.kind === 'kiot' ? 'KiotProxy' : 'Tĩnh'}</td>
                        <td>
                          <span className={`hv-pill ${r.ok ? 'hv-pill-ok' : 'hv-pill-err'}`}>
                            {r.ok ? 'OK' : 'LỖI'}
                          </span>
                        </td>
                        <td className="mono">{r.ip || '—'}</td>
                        <td className="hv-tabular">{formatTtlMinutesHv(r.ttlSeconds)}</td>
                        <td className="muted">{r.message}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Section 2: Buyer Accounts List */}
      <section className="card">
        <div className="card-title-row">
          <span className="card-title">2. Danh sách Tài khoản Shopee Buyer</span>
          <span className="muted hv-tabular">
            Khả dụng: {counts.usable} · Lỗi/Captcha: {counts.errored} · Tổng: {counts.total}
          </span>
        </div>

        {bundle.legacyAvailable && (
          <div className="hv-notice hv-notice-info">
            <span style={{ flex: 1 }}>
              Phát hiện dữ liệu ShopeeBackend cũ ({bundle.legacySourceSummary ?? 'legacy'}). Nhấn để nhập an toàn (chỉ đọc).
            </span>
            <button
              type="button"
              className="btn btn-xs btn-primary"
              disabled={!sidecarConnected || busyAction !== null}
              onClick={() => void handleImportLegacy(null)}
            >
              Nhập từ bản cũ
            </button>
          </div>
        )}

        <div className="hv-filter-row">
          <div className="hv-filter-pills" role="group" aria-label="Lọc tài khoản Buyer">
            <button
              type="button"
              className={`hv-filter-chip ${filter === 'usable' ? 'active' : ''}`}
              onClick={() => setFilter('usable')}
            >
              Còn dùng được ({counts.usable})
            </button>
            <button
              type="button"
              className={`hv-filter-chip ${filter === 'errored' ? 'active' : ''}`}
              onClick={() => setFilter('errored')}
            >
              Bị lỗi / Captcha ({counts.errored})
            </button>
            <button
              type="button"
              className={`hv-filter-chip ${filter === 'all' ? 'active' : ''}`}
              onClick={() => setFilter('all')}
            >
              Tất cả ({counts.total})
            </button>
          </div>
          <input
            className="input hv-search-input"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Tìm username, nhãn, proxy, lỗi..."
          />
        </div>

        <div className="hv-controls-bar">
          <button
            type="button"
            className="btn btn-xs btn-primary"
            onClick={() => {
              setForm(EMPTY_FORM);
              setRevealLogin(false);
            }}
          >
            + Thêm Acc
          </button>
          <button
            type="button"
            className="btn btn-xs"
            onClick={() => setBulkOpen((o) => !o)}
          >
            Import hàng loạt…
          </button>
          <button
            type="button"
            className="btn btn-xs"
            disabled={!sidecarConnected || selectedIds.size === 0 || busyAction !== null}
            onClick={() => void handleReenableIds([...selectedIds])}
          >
            Bật lại đã chọn
          </button>
          <button
            type="button"
            className="btn btn-xs btn-danger"
            disabled={!sidecarConnected || selectedIds.size === 0 || busyAction !== null}
            onClick={() => void handleDeleteSelected()}
          >
            Xóa đã chọn
          </button>
          <button
            type="button"
            className="btn btn-xs"
            disabled={!sidecarConnected}
            onClick={() => void onRefreshSessions()}
          >
            Làm mới phiên
          </button>
          {bundle.legacyAvailable && (
            <button
              type="button"
              className="btn btn-xs"
              disabled={!sidecarConnected || busyAction !== null}
              onClick={() => void handleImportLegacy(null)}
            >
              Nhập từ bản cũ
            </button>
          )}
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            disabled={!sidecarConnected || busyAction !== null}
            onClick={() => void handlePickLegacyFile()}
          >
            Chọn file .json…
          </button>
        </div>

        {bulkOpen && (
          <div className="hv-bulk-panel">
            <div className="card-title-row">
              <strong style={{ fontSize: 12 }}>Import hàng loạt tài khoản &amp; proxy</strong>
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                onClick={() => setBulkOpen(false)}
              >
                Đóng
              </button>
            </div>
            <div className="hv-cfg-grid">
              <div className="field">
                <label htmlFor="hv-bulk-logins">
                  Tài khoản Shopee (mỗi dòng: user|pass hoặc user|pass|.shopee.vn=SPC_F=value)
                </label>
                <textarea
                  id="hv-bulk-logins"
                  className="textarea mono hv-mono-area"
                  rows={5}
                  value={bulkLoginsText}
                  onChange={(e) => setBulkLoginsText(e.target.value)}
                  placeholder="buyer01|pass123|.shopee.vn=SPC_F=abc...&#10;buyer02|pass456"
                />
              </div>
              <div className="field">
                <label htmlFor="hv-bulk-proxies">
                  KiotProxy key hoặc proxy tĩnh (ghép xoay vòng; để trống ô tài khoản sẽ gán xoay vòng vào acc hiện có)
                </label>
                <textarea
                  id="hv-bulk-proxies"
                  className="textarea mono hv-mono-area"
                  rows={5}
                  value={bulkProxiesText}
                  onChange={(e) => setBulkProxiesText(e.target.value)}
                  placeholder="Kxxxxxxxxx&#10;1.2.3.4:8080:user:pass"
                />
              </div>
            </div>
            <div className="row-wrap" style={{ alignItems: 'flex-end', gap: 8 }}>
              <div className="field" style={{ width: 130 }}>
                <label htmlFor="hv-bulk-region">Vùng mặc định</label>
                <select
                  id="hv-bulk-region"
                  className="select"
                  value={bulkRegion}
                  onChange={(e) => setBulkRegion(e.target.value as HarvestProxyRegion)}
                >
                  {HARVEST_REGION_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field" style={{ width: 110 }}>
                <label htmlFor="hv-bulk-type">Loại proxy</label>
                <select
                  id="hv-bulk-type"
                  className="select"
                  value={bulkProxyType}
                  onChange={(e) => setBulkProxyType(e.target.value as HarvestProxyType)}
                >
                  {HARVEST_PROXY_TYPE_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </div>
              <button
                type="button"
                className="btn btn-xs btn-primary"
                disabled={!sidecarConnected || busyAction === 'bulk'}
                onClick={() => void handleBulkImport()}
              >
                {busyAction === 'bulk' ? 'Đang import...' : 'Thực hiện Import'}
              </button>
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => setBulkOpen(false)}
              >
                Đóng
              </button>
            </div>
            {bulkResultText && (
              <div className="hv-notice hv-notice-info">{bulkResultText}</div>
            )}
            {bulkInvalidLines.length > 0 && (
              <div className="hv-validation-box">
                {bulkInvalidLines.map((l, idx) => (
                  <div key={`${idx}-${l}`}>• {l}</div>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="hv-table-wrap">
          <table className="hv-table">
            <thead>
              <tr>
                <th style={{ width: 28 }}>
                  <input
                    type="checkbox"
                    checked={allFilteredChecked}
                    disabled={filteredAccounts.length === 0}
                    onChange={toggleSelectAllFiltered}
                    aria-label="Chọn tất cả tài khoản đang lọc"
                  />
                </th>
                <th>Tên / Username</th>
                <th>Proxy hiệu lực</th>
                <th style={{ width: 92 }}>Tình trạng</th>
                <th>Lỗi / Captcha</th>
                <th style={{ width: 210 }}>Thao tác</th>
              </tr>
            </thead>
            <tbody>
              {filteredAccounts.length === 0 && (
                <tr>
                  <td colSpan={6} className="hv-empty-cell">
                    Không có tài khoản Shopee Buyer phù hợp bộ lọc.
                  </td>
                </tr>
              )}
              {filteredAccounts.map((acc) => {
                const sess = sessionStatuses[acc.id];
                const isEditing = form.id === acc.id;
                return (
                  <tr
                    key={acc.id}
                    className={isEditing ? 'hv-row-editing' : ''}
                  >
                    <td>
                      <input
                        type="checkbox"
                        checked={selectedIds.has(acc.id)}
                        onChange={() => toggleRowSelect(acc.id)}
                        aria-label={`Chọn ${acc.displayName}`}
                      />
                    </td>
                    <td>
                      <div className="hv-acc-name">{acc.displayName}</div>
                      <div className="hv-acc-meta">
                        <span className="mono">{acc.username || '—'}</span>
                        <span
                          className={`hv-mini-badge ${sess?.hasSessionCookie ? 'is-ok' : ''}`}
                          title={sess ? `${sess.cookieCount} cookie Shopee` : 'Chưa đọc phiên'}
                        >
                          {sess?.hasSessionCookie ? 'Phiên OK' : 'Chưa login'}
                        </span>
                        {acc.hasSpcF && <span className="hv-mini-badge">SPC_F</span>}
                        {acc.openWithShopeeAccount && (
                          <span className="hv-mini-badge">Tự login</span>
                        )}
                      </div>
                    </td>
                    <td className="mono" style={{ fontSize: 10 }}>
                      {acc.effectiveProxySummary}
                    </td>
                    <td>{renderStatusBadge(acc)}</td>
                    <td className="hv-err-cell" title={acc.lastError || acc.captchaUrl || ''}>
                      {acc.lastError || acc.captchaUrl || '—'}
                    </td>
                    <td>
                      <div className="hv-row-actions">
                        <button
                          type="button"
                          className="btn btn-xs"
                          disabled={!sidecarConnected}
                          onClick={() => void onOpenAccountBrowser(acc.id, 'login', true)}
                        >
                          Mở / Login
                        </button>
                        {(acc.captchaUrl || quarantinedSet.has(acc.id)) && (
                          <button
                            type="button"
                            className="btn btn-xs btn-shopee"
                            disabled={!sidecarConnected}
                            onClick={() => void onOpenAccountBrowser(acc.id, 'captcha', false)}
                          >
                            Giải Captcha
                          </button>
                        )}
                        {(acc.disabled || acc.lastError || acc.captchaUrl) && (
                          <button
                            type="button"
                            className="btn btn-xs"
                            disabled={!sidecarConnected || busyAction !== null}
                            onClick={() => void handleReenableIds([acc.id])}
                          >
                            Bật lại
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-xs btn-ghost"
                          onClick={() => {
                            setForm(toFormDraft(acc));
                            setRevealLogin(false);
                          }}
                        >
                          Sửa
                        </button>
                        <button
                          type="button"
                          className="btn btn-xs btn-danger"
                          disabled={!sidecarConnected || busyAction !== null}
                          onClick={() => void handleDeleteIds([acc.id], acc.displayName)}
                        >
                          Xoá
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* Section 3: Account Detail / Add-Edit Form */}
      <form className="card" onSubmit={(e) => void handleSaveAccountForm(e)}>
        <div className="card-title-row">
          <span className="card-title">
            {form.id ? `3. Sửa Tài khoản Buyer #${form.id}` : '3. Thêm Tài khoản Buyer mới'}
          </span>
          {form.id && (
            <span className="muted mono" style={{ fontSize: 10 }}>
              persist:harvest-buyer-{form.id}
            </span>
          )}
        </div>

        <div className="hv-cfg-grid">
          <div className="field">
            <label htmlFor="hv-acc-label">Tên hiển thị</label>
            <input
              id="hv-acc-label"
              className="input"
              value={form.label}
              onChange={(e) => setForm((prev) => ({ ...prev, label: e.target.value }))}
              placeholder="Để trống sẽ lấy theo username"
            />
          </div>
          <div className="field">
            <label htmlFor="hv-acc-kiot">KiotProxy Key riêng</label>
            <input
              id="hv-acc-kiot"
              className="input mono"
              value={form.kiotProxyKey}
              onChange={(e) => setForm((prev) => ({ ...prev, kiotProxyKey: e.target.value }))}
              placeholder="Để trống nếu dùng kho chung hoặc proxy thủ công"
            />
          </div>
        </div>

        <div className="field">
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <label htmlFor="hv-acc-login">
              Chuỗi đăng nhập (user|pass|.shopee.vn=SPC_F=...)
            </label>
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              onClick={() => setRevealLogin((r) => !r)}
            >
              {revealLogin ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}
            </button>
          </div>
          <input
            id="hv-acc-login"
            type={revealLogin ? 'text' : 'password'}
            className="input mono"
            value={form.shopeeAccountLogin}
            onChange={(e) => setForm((prev) => ({ ...prev, shopeeAccountLogin: e.target.value }))}
            placeholder="buyer01|matkhau|.shopee.vn=SPC_F=..."
          />
          {form.shopeeAccountLogin.trim() && (
            <div className="hv-parse-preview">
              {loginPreview.ok ? (
                <>
                  <span>
                    Username: <strong className="mono">{loginPreview.username}</strong>
                  </span>
                  <span>
                    Mật khẩu: <strong>{loginPreview.hasPassword ? 'Đã có' : 'Trống'}</strong>
                  </span>
                  <span>
                    SPC_F:{' '}
                    <strong>
                      {loginPreview.hasSpcF ? `Có (${loginPreview.cookieDomain})` : 'Không có'}
                    </strong>
                  </span>
                  {!revealLogin && (
                    <span className="muted mono">
                      ({maskBuyerLoginHv(form.shopeeAccountLogin)})
                    </span>
                  )}
                </>
              ) : (
                <span className="hv-tone-err-text">{loginPreview.error}</span>
              )}
            </div>
          )}
        </div>

        <div className="hv-inline-grid-3">
          <div className="field">
            <label htmlFor="hv-acc-region">Vùng</label>
            <select
              id="hv-acc-region"
              className="select"
              value={form.region}
              onChange={(e) =>
                setForm((prev) => ({ ...prev, region: e.target.value as HarvestProxyRegion }))
              }
            >
              {HARVEST_REGION_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="hv-acc-ptype">Loại proxy</label>
            <select
              id="hv-acc-ptype"
              className="select"
              value={form.proxyType}
              onChange={(e) =>
                setForm((prev) => ({ ...prev, proxyType: e.target.value as HarvestProxyType }))
              }
            >
              {HARVEST_PROXY_TYPE_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="hv-acc-manual">Proxy thủ công</label>
            <input
              id="hv-acc-manual"
              className="input mono"
              value={form.manualProxy}
              onChange={(e) => setForm((prev) => ({ ...prev, manualProxy: e.target.value }))}
              placeholder="http://user:pass@ip:port"
            />
          </div>
        </div>

        <div className="hv-toggle-group">
          <label className="checkbox-row hv-toggle-row">
            <input
              type="checkbox"
              checked={form.openWithShopeeAccount}
              onChange={(e) =>
                setForm((prev) => ({ ...prev, openWithShopeeAccount: e.target.checked }))
              }
            />
            <span>Tự đăng nhập Shopee</span>
          </label>
          <label className="checkbox-row hv-toggle-row">
            <input
              type="checkbox"
              checked={form.requireProxy}
              onChange={(e) => setForm((prev) => ({ ...prev, requireProxy: e.target.checked }))}
            />
            <span>Bắt buộc có proxy mới mở trình duyệt</span>
          </label>
          <label className="checkbox-row hv-toggle-row">
            <input
              type="checkbox"
              checked={form.disabled}
              onChange={(e) => setForm((prev) => ({ ...prev, disabled: e.target.checked }))}
            />
            <span>Tạm tắt tài khoản</span>
          </label>
        </div>

        <div className="hv-controls-bar" style={{ justifyContent: 'space-between' }}>
          <div className="row-wrap" style={{ gap: 6 }}>
            <button
              type="submit"
              className="btn btn-xs btn-primary"
              disabled={!sidecarConnected || busyAction === 'saveAcc'}
            >
              {busyAction === 'saveAcc' ? 'Đang lưu...' : 'Lưu tài khoản'}
            </button>
            {form.id && (
              <>
                <button
                  type="button"
                  className="btn btn-xs"
                  disabled={!sidecarConnected}
                  onClick={() => void onOpenAccountBrowser(form.id!, 'login', true)}
                >
                  Mở trình duyệt &amp; Tự đăng nhập
                </button>
                <button
                  type="button"
                  className="btn btn-xs btn-shopee"
                  disabled={!sidecarConnected || busyAction !== null}
                  onClick={() => void handleReenableIds([form.id!])}
                >
                  Đã giải Captcha &amp; Bật lại
                </button>
                <button
                  type="button"
                  className="btn btn-xs btn-danger"
                  disabled={!sidecarConnected || busyAction !== null}
                  onClick={() => void handleClearCookies(form.id!)}
                >
                  Xoá Cookie phiên
                </button>
                <button
                  type="button"
                  className="btn btn-xs btn-danger"
                  disabled={!sidecarConnected || busyAction !== null}
                  onClick={() => void handleDeleteIds([form.id!], form.label.trim() || `#${form.id}`)}
                >
                  Xoá tài khoản
                </button>
              </>
            )}
          </div>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            onClick={() => {
              setForm(EMPTY_FORM);
              setRevealLogin(false);
            }}
          >
            Huỷ / Tạo mới
          </button>
        </div>
      </form>
    </div>
  );
}
