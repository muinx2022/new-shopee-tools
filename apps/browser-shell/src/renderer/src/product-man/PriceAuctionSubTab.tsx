import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BrowserProfileDto,
  DiscoveredShopDto,
  PmPriceAuctionProfileJobInput,
  PmPriceAuctionProfileRunState,
  PmPriceAuctionRunInput,
  PmPriceAuctionRunStatusDto,
  PmPriceAuctionShopProgressDto,
  PmPriceAuctionShopStatus
} from '@new-shopee-tools/shared-contracts';
import {
  setSingleProfileCheckedShops,
  type PmProfileShopPool
} from '../components/acc-shop-selection';

interface PriceAuctionSubTabProps {
  profiles?: BrowserProfileDto[];
  allShops?: DiscoveredShopDto[];
  selectedProfile: BrowserProfileDto | null;
  profilesVersion?: number;
  checkedShopIds?: Set<number>;
  onCheckedShopIdsChange?: React.Dispatch<React.SetStateAction<Set<number>>>;
  onPoolByProfileChange?: (map: Map<number, PmProfileShopPool>) => void;
  onError: (msg: string | null) => void;
}

const STORAGE_KEY = 'nst.pm.priceAuction.v1';

interface PersistedFormState {
  parallelCount: number;
  maxProductsPerShop: number;
  delayAfterNominateMs: number;
}

const DEFAULT_FORM: PersistedFormState = {
  parallelCount: 1,
  maxProductsPerShop: 0,
  delayAfterNominateMs: 800
};

const IDLE_STATUS: PmPriceAuctionRunStatusDto = {
  ok: true,
  message: 'Sẵn sàng',
  running: false,
  runId: null,
  profileId: null,
  currentAccountIndex: 0,
  totalAccounts: 0,
  currentProfileName: null,
  parallelCount: 1,
  completedAccounts: 0,
  activeProfileNames: [],
  profileProgress: [],
  currentShopIndex: 0,
  totalShops: 0,
  currentProductName: '',
  phaseText: 'Sẵn sàng',
  needsHuman: false,
  completedShops: 0,
  skippedShops: 0,
  failedShops: 0,
  totalNominated: 0,
  totalFailed: 0,
  shops: [],
  errorLines: [],
  summaryText: ''
};

function clampParallelCount(raw: unknown): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return 1;
  return Math.max(1, Math.min(10, Math.floor(num)));
}

function clampNonNegativeInt(raw: unknown, fallback = 0, max = 100_000): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.min(max, Math.floor(num));
}

function readPersistedForm(): PersistedFormState {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_FORM;
    const parsed = JSON.parse(raw) as Partial<PersistedFormState>;
    return {
      parallelCount: clampParallelCount(parsed.parallelCount ?? DEFAULT_FORM.parallelCount),
      maxProductsPerShop: clampNonNegativeInt(
        parsed.maxProductsPerShop ?? DEFAULT_FORM.maxProductsPerShop,
        0,
        10_000
      ),
      delayAfterNominateMs: clampNonNegativeInt(
        parsed.delayAfterNominateMs ?? DEFAULT_FORM.delayAfterNominateMs,
        DEFAULT_FORM.delayAfterNominateMs,
        30_000
      )
    };
  } catch {
    return DEFAULT_FORM;
  }
}

function writePersistedForm(state: PersistedFormState): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // ignore storage errors
  }
}

function shopDisplayName(shop: DiscoveredShopDto): string {
  return shop.shopName?.trim() || shop.shopLogin?.trim() || shop.rowKey;
}

function shopStatusLabel(status: PmPriceAuctionShopStatus): string {
  switch (status) {
    case 'running':
      return 'Đang chạy';
    case 'done':
      return 'Xong';
    case 'skipped':
      return 'Bỏ qua';
    case 'failed':
      return 'Lỗi';
    default:
      return 'Chờ';
  }
}

function profileBadgeMeta(status: PmPriceAuctionProfileRunState): {
  label: string;
  className: string;
} {
  switch (status) {
    case 'running':
      return { label: 'Đang chạy', className: 'ord-badge ord-badge-info' };
    case 'done':
      return { label: 'Hoàn tất', className: 'ord-badge ord-badge-ok' };
    case 'needs_human':
      return { label: '⚠ Cần xử lý', className: 'ord-badge ord-badge-warn' };
    case 'stopped':
      return { label: 'Đã dừng', className: 'ord-badge ord-badge-muted' };
    case 'failed':
      return { label: 'Lỗi', className: 'ord-badge ord-badge-danger' };
    default:
      return { label: 'Chờ', className: 'ord-badge ord-badge-muted' };
  }
}

export function PriceAuctionSubTab({
  profiles,
  allShops,
  selectedProfile,
  profilesVersion,
  checkedShopIds: checkedShopIdsProp,
  onCheckedShopIdsChange,
  onPoolByProfileChange,
  onError
}: PriceAuctionSubTabProps): React.ReactElement {
  const api = window.shopeeApp;

  const [form, setForm] = useState<PersistedFormState>(() => readPersistedForm());
  const [parallelText, setParallelText] = useState<string>(() => String(form.parallelCount));
  const [maxProdText, setMaxProdText] = useState<string>(() => String(form.maxProductsPerShop));
  const [delayText, setDelayText] = useState<string>(() => String(form.delayAfterNominateMs));

  const [shops, setShops] = useState<DiscoveredShopDto[]>(() => allShops ?? []);
  const [loadingShops, setLoadingShops] = useState(false);
  const [search, setSearch] = useState('');
  const [localCheckedShopIds, setLocalCheckedShopIds] = useState<Set<number>>(() => new Set());
  const effectiveCheckedShopIds = checkedShopIdsProp ?? localCheckedShopIds;
  const updateCheckedShopIds = onCheckedShopIdsChange ?? setLocalCheckedShopIds;

  const [status, setStatus] = useState<PmPriceAuctionRunStatusDto>(IDLE_STATUS);
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [notice, setNotice] = useState<{ level: 'ok' | 'warn'; text: string } | null>(null);
  const [copyNotice, setCopyNotice] = useState<string | null>(null);

  const shopsReqRef = useRef(0);
  const startingRef = useRef(false);
  const preStartRunIdRef = useRef<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const isBusy = starting || status.running;

  useEffect(() => {
    writePersistedForm(form);
  }, [form]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    void api.productMan
      .getPriceAuctionStatus()
      .then((s) => {
        setStatus(s);
      })
      .catch(() => undefined);
  }, [api]);

  const loadShops = useCallback(
    async (opts?: { silent?: boolean }) => {
      const reqId = ++shopsReqRef.current;
      if (!opts?.silent) setLoadingShops(true);
      try {
        const list = await api.shops.list();
        if (shopsReqRef.current !== reqId) return;
        setShops(list);
        if (!onCheckedShopIdsChange) {
          const validIds = new Set(list.map((s) => s.id));
          setLocalCheckedShopIds((prev) => {
            let changed = false;
            const next = new Set<number>();
            for (const id of prev) {
              if (validIds.has(id)) next.add(id);
              else changed = true;
            }
            return changed ? next : prev;
          });
        }
        if (!opts?.silent) onError(null);
      } catch (err) {
        if (shopsReqRef.current !== reqId) return;
        onError(err instanceof Error ? err.message : String(err));
      } finally {
        if (shopsReqRef.current === reqId && !opts?.silent) {
          setLoadingShops(false);
        }
      }
    },
    [api, onCheckedShopIdsChange, onError]
  );

  useEffect(() => {
    if (allShops) {
      setShops(allShops);
    }
  }, [allShops]);

  useEffect(() => {
    if (!allShops) {
      void loadShops({ silent: false });
    }
  }, [allShops, loadShops]);

  useEffect(() => {
    if (!profilesVersion) return;
    void loadShops({ silent: true });
  }, [profilesVersion, loadShops]);

  useEffect(() => {
    const off = api.events.onShopsChanged(() => {
      void loadShops({ silent: true });
    });
    return () => {
      off();
    };
  }, [api, loadShops]);

  useEffect(() => {
    if (!starting && !status.running) {
      setStopping(false);
    }
  }, [starting, status.running]);

  useEffect(() => {
    if (!starting && !status.running) return;
    const timer = window.setInterval(() => {
      void api.productMan
        .getPriceAuctionStatus()
        .then((next) => {
          if (startingRef.current && !next.running && next.runId === preStartRunIdRef.current) {
            return;
          }
          setStatus(next);
        })
        .catch(() => undefined);
    }, 700);
    return () => {
      window.clearInterval(timer);
    };
  }, [api, starting, status.running]);

  const sortedProfiles = useMemo(() => {
    const list =
      profiles && profiles.length > 0
        ? [...profiles]
        : selectedProfile
          ? [selectedProfile]
          : [];
    list.sort((a, b) => a.name.localeCompare(b.name, 'vi'));
    return list;
  }, [profiles, selectedProfile]);

  const profileNameById = useMemo(
    () => new Map(sortedProfiles.map((p) => [p.id, p.name])),
    [sortedProfiles]
  );

  const profileShops = useMemo(() => {
    if (!selectedProfile) return [];
    return shops.filter((s) => s.profileId === selectedProfile.id);
  }, [selectedProfile, shops]);

  const poolByProfile = useMemo(() => {
    const map = new Map<number, PmProfileShopPool>();
    for (const s of shops) {
      let pool = map.get(s.profileId);
      if (!pool) {
        pool = { allIds: [] };
        map.set(s.profileId, pool);
      }
      pool.allIds.push(s.id);
    }
    return map;
  }, [shops]);

  useEffect(() => {
    onPoolByProfileChange?.(poolByProfile);
  }, [onPoolByProfileChange, poolByProfile]);

  const progressByShopId = useMemo(() => {
    const map = new Map<number, PmPriceAuctionShopProgressDto>();
    for (const row of status.shops) {
      map.set(row.discoveredShopId, row);
    }
    return map;
  }, [status.shops]);

  const filteredShops = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return profileShops;
    return profileShops.filter((s) => {
      const hay = [
        s.shopName ?? '',
        s.shopLogin ?? '',
        s.rowKey,
        s.shopId !== null ? String(s.shopId) : ''
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [profileShops, search]);

  const selectedProfileJobs = useMemo<PmPriceAuctionProfileJobInput[]>(() => {
    const byProfile = new Map<number, DiscoveredShopDto[]>();
    for (const s of shops) {
      if (!effectiveCheckedShopIds.has(s.id)) continue;
      const list = byProfile.get(s.profileId);
      if (list) list.push(s);
      else byProfile.set(s.profileId, [s]);
    }
    const jobs: PmPriceAuctionProfileJobInput[] = [];
    const seen = new Set<number>();
    const orderedIds = [
      ...sortedProfiles.map((p) => p.id),
      ...[...byProfile.keys()].filter((id) => !sortedProfiles.some((p) => p.id === id))
    ];
    for (const pid of orderedIds) {
      if (seen.has(pid)) continue;
      seen.add(pid);
      const list = byProfile.get(pid);
      if (!list || list.length === 0) continue;
      const pName = profileNameById.get(pid) ?? `#${pid}`;
      jobs.push({
        profileId: pid,
        profileName: pName,
        targets: list.map((s) => ({
          profileId: pid,
          profileName: pName,
          discoveredShopId: s.id,
          rowKey: s.rowKey,
          shopId: s.shopId,
          label: shopDisplayName(s)
        }))
      });
    }
    return jobs;
  }, [effectiveCheckedShopIds, profileNameById, shops, sortedProfiles]);

  const selectedTargets = useMemo(
    () => selectedProfileJobs.flatMap((j) => j.targets),
    [selectedProfileJobs]
  );

  const profileCheckedCount = useMemo(() => {
    let count = 0;
    for (const s of profileShops) {
      if (effectiveCheckedShopIds.has(s.id)) count += 1;
    }
    return count;
  }, [effectiveCheckedShopIds, profileShops]);

  const allShopIds = useMemo(() => shops.map((s) => s.id), [shops]);
  const selectableProfileCount = useMemo(() => {
    const pids = new Set<number>();
    for (const s of shops) pids.add(s.profileId);
    return pids.size;
  }, [shops]);

  const effectiveParallelCount = clampParallelCount(parallelText);

  const toggleShop = (shopId: number) => {
    if (isBusy) return;
    updateCheckedShopIds((prev) => {
      const next = new Set(prev);
      if (next.has(shopId)) next.delete(shopId);
      else next.add(shopId);
      return next;
    });
  };

  const handleCheckAllAccountsAndShops = () => {
    if (isBusy || allShopIds.length === 0) return;
    updateCheckedShopIds(() => new Set(allShopIds));
  };

  const handleClearAllAccountsAndShops = () => {
    if (isBusy || effectiveCheckedShopIds.size === 0) return;
    updateCheckedShopIds(() => new Set());
  };

  const handleCheckAllCurrentProfile = () => {
    if (isBusy || !selectedProfile) return;
    const ids = filteredShops.map((s) => s.id);
    updateCheckedShopIds((prev) => {
      const next = new Set(prev);
      for (const id of ids) next.add(id);
      return next;
    });
  };

  const handleClearCurrentProfile = () => {
    if (isBusy || !selectedProfile) return;
    const allIds = poolByProfile.get(selectedProfile.id)?.allIds ?? [];
    updateCheckedShopIds((prev) => setSingleProfileCheckedShops(prev, allIds, []));
  };

  const handleParallelChange = (raw: string) => {
    setParallelText(raw);
    const trimmed = raw.trim();
    if (!trimmed) return;
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 10) {
      const val = Math.floor(parsed);
      setForm((prev) => (prev.parallelCount === val ? prev : { ...prev, parallelCount: val }));
    }
  };

  const handleParallelBlur = () => {
    const val = clampParallelCount(parallelText);
    setParallelText(String(val));
    setForm((prev) => (prev.parallelCount === val ? prev : { ...prev, parallelCount: val }));
  };

  const handleMaxProdBlur = () => {
    const val = clampNonNegativeInt(maxProdText, 0, 10_000);
    setMaxProdText(String(val));
    setForm((prev) => ({ ...prev, maxProductsPerShop: val }));
  };

  const handleDelayBlur = () => {
    const val = clampNonNegativeInt(delayText, DEFAULT_FORM.delayAfterNominateMs, 30_000);
    setDelayText(String(val));
    setForm((prev) => ({ ...prev, delayAfterNominateMs: val }));
  };

  const handleStart = async () => {
    if (isBusy) return;
    if (selectedProfileJobs.length === 0 || selectedTargets.length === 0) {
      setNotice({ level: 'warn', text: 'Chưa chọn shop nào để tham gia Đấu Giá Rẻ Vô Địch.' });
      return;
    }

    const parallelCount = clampParallelCount(parallelText);
    const maxProductsPerShop = clampNonNegativeInt(maxProdText, 0, 10_000);
    const delayAfterNominateMs = clampNonNegativeInt(
      delayText,
      DEFAULT_FORM.delayAfterNominateMs,
      30_000
    );
    setParallelText(String(parallelCount));
    setMaxProdText(String(maxProductsPerShop));
    setDelayText(String(delayAfterNominateMs));
    setForm({ parallelCount, maxProductsPerShop, delayAfterNominateMs });

    const effectiveRunParallel = Math.min(parallelCount, selectedProfileJobs.length);
    const isParallelRun = selectedProfileJobs.length > 1 && effectiveRunParallel > 1;

    const payload: PmPriceAuctionRunInput = {
      profileId: selectedProfileJobs[0].profileId,
      targets: selectedProfileJobs[0].targets,
      profileJobs: selectedProfileJobs,
      parallelCount,
      maxProductsPerShop,
      delayAfterNominateMs
    };

    preStartRunIdRef.current = status.runId ?? null;
    startingRef.current = true;
    setStarting(true);
    setStopping(false);
    setNotice(null);
    onError(null);

    setStatus({
      ...IDLE_STATUS,
      running: true,
      profileId: payload.profileId,
      totalAccounts: selectedProfileJobs.length,
      parallelCount: effectiveRunParallel,
      totalShops: selectedTargets.length,
      phaseText: isParallelRun
        ? `Đang khởi chạy song song tối đa ${effectiveRunParallel}/${selectedProfileJobs.length} tài khoản (${selectedTargets.length} shop)...`
        : selectedProfileJobs.length > 1
          ? `Đang khởi chạy tuần tự ${selectedProfileJobs.length} tài khoản (${selectedTargets.length} shop)...`
          : 'Đang khởi chạy Tham gia Đấu Giá Rẻ Vô Địch...'
    });

    try {
      const finalStatus = await api.productMan.startPriceAuction(payload);
      setStatus(finalStatus);
      setNotice({
        level: finalStatus.ok ? 'ok' : 'warn',
        text: finalStatus.message
      });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
      setStatus((prev) => ({ ...prev, running: false }));
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  };

  const handleStop = async () => {
    setStopping(true);
    setStatus((prev) => ({
      ...prev,
      phaseText: 'Đang dừng...',
      message: 'Đang dừng...'
    }));
    try {
      await api.productMan.stopPriceAuction();
      setNotice({ level: 'warn', text: 'Đã gửi yêu cầu dừng Tham gia Đấu Giá Rẻ Vô Địch.' });
    } catch (err) {
      setStopping(false);
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleOpenBrowser = async () => {
    try {
      await api.browser.showWindow();
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCopyErrors = async () => {
    if (status.errorLines.length === 0) return;
    try {
      await navigator.clipboard.writeText(status.errorLines.join('\n'));
      setCopyNotice(`Đã chép ${status.errorLines.length} dòng lỗi.`);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopyNotice(null);
        copyTimerRef.current = null;
      }, 2500);
    } catch {
      setCopyNotice('Không chép được lỗi.');
    }
  };

  const progressPct =
    status.totalShops > 0
      ? Math.min(
          100,
          Math.round(
            ((status.completedShops + status.skippedShops + status.failedShops) /
              status.totalShops) *
              100
          )
        )
      : 0;

  return (
    <>
      {/* Card 1: Danh sách shop */}
      <section className="card">
        <div className="card-title-row" style={{ flexWrap: 'wrap', gap: 8 }}>
          <span className="card-title">
            1. Chọn shop Tham gia Đấu Giá Rẻ Vô Địch
            {selectedProfile ? ` — ${selectedProfile.name}` : ''}
          </span>
          <div className="row-wrap" style={{ gap: 6, alignItems: 'center' }}>
            <span className="badge badge-stage">
              Đã chọn: {selectedProfileJobs.length}/{sortedProfiles.length} acc (
              {selectedTargets.length} shop)
            </span>
            <button
              type="button"
              className="btn btn-xs btn-primary"
              disabled={isBusy || allShopIds.length === 0}
              onClick={handleCheckAllAccountsAndShops}
            >
              Chọn tất cả acc ({selectableProfileCount} acc · {allShopIds.length} shop)
            </button>
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              disabled={isBusy || effectiveCheckedShopIds.size === 0}
              onClick={handleClearAllAccountsAndShops}
            >
              Bỏ chọn hết
            </button>
            <button
              type="button"
              className="btn btn-xs"
              disabled={isBusy || !selectedProfile || filteredShops.length === 0}
              onClick={handleCheckAllCurrentProfile}
            >
              Chọn acc này ({filteredShops.length})
            </button>
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              disabled={isBusy || !selectedProfile || profileCheckedCount === 0}
              onClick={handleClearCurrentProfile}
            >
              Bỏ chọn acc này
            </button>
            <button
              type="button"
              className="btn btn-xs"
              disabled={loadingShops}
              onClick={() => void loadShops({ silent: false })}
            >
              {loadingShops ? 'Đang tải…' : 'Tải lại'}
            </button>
          </div>
        </div>

        {!selectedProfile ? (
          <div className="empty-profile-notice">
            Chọn một tài khoản ở cột trái (hoặc tick nhiều tài khoản ở thanh bên để chạy hàng loạt).
          </div>
        ) : (
          <>
            <div className="row" style={{ gap: 8, marginBottom: 8 }}>
              <input
                className="input"
                style={{ flex: 1, minWidth: 180 }}
                value={search}
                placeholder="Tìm tên shop, login hoặc mã shop..."
                onChange={(e) => setSearch(e.target.value)}
              />
              <span className="muted" style={{ fontSize: 11, whiteSpace: 'nowrap' }}>
                Đã tick acc này: <strong>{profileCheckedCount}</strong>/{profileShops.length}
              </span>
            </div>

            <div className="shop-list-wrap" style={{ maxHeight: 300 }}>
              <table className="shop-table">
                <thead>
                  <tr>
                    <th style={{ width: 32 }} />
                    <th>Shop</th>
                    <th style={{ width: 96, textAlign: 'right' }}>SP trang chủ</th>
                    <th style={{ width: 82, textAlign: 'right' }}>Đã đề cử</th>
                    <th style={{ width: 64, textAlign: 'right' }}>Lỗi</th>
                    <th style={{ width: 100 }}>Trạng thái</th>
                    <th>Ghi chú</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredShops.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="muted" style={{ textAlign: 'center', padding: 16 }}>
                        {profileShops.length === 0
                          ? 'Chưa có shop nào trong tài khoản này. Vào tab Đồng bộ & Xoá SP để đọc danh sách shop.'
                          : 'Không có shop khớp từ khoá tìm kiếm.'}
                      </td>
                    </tr>
                  ) : (
                    filteredShops.map((shop) => {
                      const checked = effectiveCheckedShopIds.has(shop.id);
                      const prog = progressByShopId.get(shop.id);
                      return (
                        <tr
                          key={shop.id}
                          className={`shop-row ${checked ? 'selected' : ''}`}
                          onClick={() => toggleShop(shop.id)}
                        >
                          <td>
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={isBusy}
                              aria-label={`Chọn shop ${shopDisplayName(shop)}`}
                              onClick={(e) => e.stopPropagation()}
                              onChange={() => toggleShop(shop.id)}
                            />
                          </td>
                          <td>
                            <div className="shop-name">{shopDisplayName(shop)}</div>
                            <div className="shop-sub mono">
                              {shop.shopLogin || shop.rowKey}
                              {shop.shopId ? ` · #${shop.shopId}` : ''}
                            </div>
                          </td>
                          <td className="mono" style={{ textAlign: 'right' }}>
                            {prog && prog.homeAuctionCount !== null ? prog.homeAuctionCount : '—'}
                          </td>
                          <td className="mono" style={{ textAlign: 'right' }}>
                            {prog ? prog.nominatedProducts : 0}
                          </td>
                          <td className="mono" style={{ textAlign: 'right' }}>
                            {prog ? prog.failedProducts : 0}
                          </td>
                          <td>
                            {prog ? (
                              <span className={`av-status-pill ${prog.status}`}>
                                {shopStatusLabel(prog.status)}
                              </span>
                            ) : (
                              <span className="muted">Chờ</span>
                            )}
                          </td>
                          <td style={{ fontSize: 11, wordBreak: 'break-word' }}>
                            {prog?.summary || prog?.stepLabel || '—'}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>

      {/* Card 2: Cài đặt & Điều khiển */}
      <section className="card">
        <div className="card-title-row" style={{ flexWrap: 'wrap' }}>
          <span className="card-title">2. Cài đặt &amp; Chạy Đấu Giá Rẻ Vô Địch</span>
          <span className="muted" style={{ fontSize: 11 }}>
            Vào trang chủ → nếu SP &gt; 0 → Xem tất cả phân loại → chọn giá đề cử tối thiểu cao nhất → Đề cử → chờ reload → SP tiếp theo
          </span>
        </div>

        <div className="pm-inline-form">
          <div className="field">
            <label>Chạy song song (1 – 10 acc)</label>
            <input
              type="number"
              min={1}
              max={10}
              className="input mono"
              value={parallelText}
              disabled={isBusy}
              onChange={(e) => handleParallelChange(e.target.value)}
              onBlur={handleParallelBlur}
            />
          </div>
          <div className="field">
            <label>Giới hạn SP / shop (0 = tất cả)</label>
            <input
              type="number"
              min={0}
              max={10000}
              className="input mono"
              value={maxProdText}
              disabled={isBusy}
              onChange={(e) => setMaxProdText(e.target.value)}
              onBlur={handleMaxProdBlur}
            />
          </div>
          <div className="field">
            <label>Chờ sau mỗi lần đề cử (ms)</label>
            <input
              type="number"
              min={0}
              max={30000}
              step={100}
              className="input mono"
              value={delayText}
              disabled={isBusy}
              onChange={(e) => setDelayText(e.target.value)}
              onBlur={handleDelayBlur}
            />
          </div>
        </div>

        <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>
          VD: chọn 10 acc và đặt song song = 3 → chạy cùng lúc 3 acc, hết acc nào tự động chạy tiếp
          acc tiếp theo (mỗi acc vẫn chạy tuần tự từng shop; 2 profile trùng tài khoản phụ sẽ tự
          chờ nhau). Nếu trang chủ không có mục <strong>Tham gia Đấu Giá Rẻ Vô Địch</strong> hoặc
          số SP = 0, hệ thống sẽ bỏ qua và chuyển sang shop tiếp theo.
        </div>

        <div className="row-wrap" style={{ gap: 8, marginTop: 12, alignItems: 'center' }}>
          <button
            type="button"
            className="btn btn-primary"
            disabled={isBusy || selectedTargets.length === 0}
            onClick={() => void handleStart()}
          >
            {isBusy
              ? 'Đang chạy…'
              : selectedProfileJobs.length > 1 && effectiveParallelCount > 1
                ? `Chạy song song ${selectedProfileJobs.length} acc (tối đa ${Math.min(effectiveParallelCount, selectedProfileJobs.length)} luồng · ${selectedTargets.length} shop)`
                : selectedProfileJobs.length > 1
                  ? `Chạy tuần tự ${selectedProfileJobs.length} acc (${selectedTargets.length} shop)`
                  : `Bắt đầu Tham gia Đấu Giá Rẻ Vô Địch (${selectedTargets.length} shop)`}
          </button>
          <button
            type="button"
            className="btn btn-stop-now"
            disabled={!isBusy || stopping}
            onClick={() => void handleStop()}
          >
            {stopping ? 'Đang dừng…' : 'Dừng'}
          </button>
          <button type="button" className="btn" onClick={() => void handleOpenBrowser()}>
            Mở Trình duyệt
          </button>
        </div>

        {notice && (
          <div
            className={`progress-banner ${notice.level === 'warn' ? 'human' : ''}`}
            style={{ marginTop: 10 }}
          >
            <span>{notice.text}</span>
          </div>
        )}
      </section>

      {/* Card 3: Tiến trình & Kết quả */}
      {(status.running || status.shops.length > 0 || status.summaryText) && (
        <section className="card">
          <div className="card-title-row" style={{ flexWrap: 'wrap', gap: 8 }}>
            <span className="card-title">3. Tiến trình trực tiếp</span>
            <span className="muted mono" style={{ fontSize: 11 }}>
              Xong: {status.completedShops} · Bỏ qua: {status.skippedShops} · Lỗi:{' '}
              {status.failedShops} · Đã đề cử: {status.totalNominated} SP
            </span>
          </div>

          <div style={{ marginBottom: 8 }}>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>{status.phaseText}</div>
            {(status.totalAccounts ?? 0) > 1 && (
              <div className="muted" style={{ fontSize: 11, marginBottom: 4 }}>
                Acc:{' '}
                <strong>
                  {status.completedAccounts ?? 0}/{status.totalAccounts}
                </strong>{' '}
                xong
                {status.activeProfileNames && status.activeProfileNames.length > 0
                  ? ` · Đang chạy: ${status.activeProfileNames.join(', ')}`
                  : ''}
                {status.profileProgress &&
                  (() => {
                    const pendingCount = status.profileProgress.filter(
                      (p) => p.status === 'pending'
                    ).length;
                    return pendingCount > 0 ? ` · Còn chờ: ${pendingCount} acc` : '';
                  })()}
              </div>
            )}
            {status.currentProductName && status.running && (
              <div className="muted" style={{ fontSize: 11, marginBottom: 6 }}>
                Sản phẩm hiện tại: <strong>{status.currentProductName}</strong>
              </div>
            )}
            <div className="pm-progress-track" aria-label="Tiến độ Đấu Giá Rẻ Vô Địch">
              <div className="pm-progress-fill" style={{ width: `${progressPct}%` }} />
            </div>
          </div>

          {status.profileProgress && status.profileProgress.length > 1 && (
            <div className="ord-profile-progress-grid" style={{ marginBottom: 10 }}>
              {status.profileProgress.map((pp) => {
                const meta = profileBadgeMeta(pp.status);
                const settled = pp.completedShops + pp.skippedShops + pp.failedShops;
                const badgeText =
                  pp.status === 'running' && pp.totalShops > 0
                    ? `Đang chạy ${pp.currentShopIndex}/${pp.totalShops}`
                    : meta.label;
                const statParts: string[] = [`${settled}/${pp.totalShops} shop`];
                if (pp.nominatedProducts > 0) statParts.push(`${pp.nominatedProducts} đề cử`);
                if (pp.failedProducts > 0) statParts.push(`${pp.failedProducts} lỗi`);
                return (
                  <div
                    key={pp.profileId}
                    className={`ord-profile-progress-card is-${pp.status}`}
                  >
                    <div className="ord-profile-progress-head">
                      <span className="ord-profile-progress-name" title={pp.profileName}>
                        {pp.profileName}
                      </span>
                      <span className={meta.className}>{badgeText}</span>
                    </div>
                    <div className="ord-profile-progress-phase">
                      {pp.error || pp.phaseText || '—'} · {statParts.join(', ')}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {status.shops.length > 0 && (status.totalAccounts ?? 0) > 1 && (
            <div className="shop-list-wrap" style={{ maxHeight: 300, marginBottom: 10 }}>
              <table className="shop-table">
                <thead>
                  <tr>
                    <th style={{ width: 130 }}>Tài khoản</th>
                    <th>Shop</th>
                    <th style={{ width: 90, textAlign: 'right' }}>SP trang chủ</th>
                    <th style={{ width: 78, textAlign: 'right' }}>Đã đề cử</th>
                    <th style={{ width: 58, textAlign: 'right' }}>Lỗi</th>
                    <th style={{ width: 92 }}>Trạng thái</th>
                    <th>Ghi chú</th>
                  </tr>
                </thead>
                <tbody>
                  {status.shops.map((row) => (
                    <tr key={`${row.profileId ?? 0}:${row.discoveredShopId}:${row.rowKey}`}>
                      <td style={{ fontWeight: 600 }}>{row.profileName || `#${row.profileId ?? ''}`}</td>
                      <td>{row.label}</td>
                      <td className="mono" style={{ textAlign: 'right' }}>
                        {row.homeAuctionCount !== null ? row.homeAuctionCount : '—'}
                      </td>
                      <td className="mono" style={{ textAlign: 'right' }}>
                        {row.nominatedProducts}
                      </td>
                      <td className="mono" style={{ textAlign: 'right' }}>
                        {row.failedProducts}
                      </td>
                      <td>
                        <span className={`av-status-pill ${row.status}`}>
                          {shopStatusLabel(row.status)}
                        </span>
                      </td>
                      <td style={{ fontSize: 11, wordBreak: 'break-word' }}>
                        {row.summary || row.stepLabel || '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {status.errorLines.length > 0 && (
            <div style={{ marginTop: 8 }}>
              <div className="row-wrap" style={{ gap: 8, marginBottom: 4, alignItems: 'center' }}>
                <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--danger, #c62828)' }}>
                  Danh sách lỗi ({status.errorLines.length})
                </span>
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() => void handleCopyErrors()}
                >
                  Chép lỗi
                </button>
                {copyNotice && (
                  <span className="muted" style={{ fontSize: 11 }}>
                    {copyNotice}
                  </span>
                )}
              </div>
              <pre
                className="mono"
                style={{
                  fontSize: 11,
                  maxHeight: 160,
                  overflow: 'auto',
                  margin: 0,
                  padding: 8,
                  borderRadius: 6,
                  background: 'var(--bg-subtle, rgba(128,128,128,0.08))',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word'
                }}
              >
                {status.errorLines.join('\n')}
              </pre>
            </div>
          )}
        </section>
      )}
    </>
  );
}
