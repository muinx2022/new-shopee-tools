import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BrowserProfileDto,
  DiscoveredShopDto,
  PmAttachVideoRunInput,
  PmAttachVideoRunStatusDto,
  PmAttachVideoShopProgressDto,
  PmAttachVideoShopStatus,
  PmExportSettingsDto,
  PmVideoRoundShopDto,
  PmVideoSourceInspectResultDto
} from '@new-shopee-tools/shared-contracts';
import { areExportSettingsEqual } from './export-utils';
import { formatShortDateTime } from './types';

interface AttachVideoSubTabProps {
  selectedProfile: BrowserProfileDto | null;
  profilesVersion?: number;
  sharedSettings: PmExportSettingsDto | null;
  onSettingsUpdated: (next: PmExportSettingsDto) => void;
  onOpenSettings: () => void;
  onError: (msg: string | null) => void;
}

const DEFAULT_SETTINGS: PmExportSettingsDto = {
  sizeChartImagePath: '',
  exportDirectory: '',
  skipMissingHubImages: false,
  sharedWorkbookPath: '',
  sharedSheetMode: 'match',
  sharedSheet: '',
  sharedFromRow: 0,
  sharedToRow: 0,
  sharedTemplatePaths: [],
  dropOutOfStock: false,
  allowDuplicateLinks: false,
  localVideoDirectory: '',
  videoSourcePath: '',
  videoSourceSheet: ''
};

const IDLE_STATUS: PmAttachVideoRunStatusDto = {
  ok: true,
  message: 'Sẵn sàng',
  running: false,
  runId: null,
  profileId: null,
  currentShopIndex: 0,
  totalShops: 0,
  currentProductIndex: 0,
  totalProductsInBatch: 0,
  currentProductSku: '',
  phaseText: 'Sẵn sàng',
  needsHuman: false,
  completedShops: 0,
  rejectedShops: 0,
  failedShops: 0,
  totalAttached: 0,
  totalFailed: 0,
  totalSkipped: 0,
  shops: [],
  errorLines: [],
  skippedLines: [],
  summaryText: ''
};

function shopDisplayName(shop: DiscoveredShopDto): string {
  return shop.shopName?.trim() || shop.shopLogin?.trim() || shop.rowKey;
}

function statusPillLabel(status: PmAttachVideoShopStatus): string {
  switch (status) {
    case 'running':
      return 'Đang chạy';
    case 'done':
      return 'Xong';
    case 'skipped':
      return 'Bỏ qua';
    case 'rejected':
      return '429/403';
    case 'failed':
      return 'Lỗi';
    default:
      return 'Chờ';
  }
}

export function AttachVideoSubTab({
  selectedProfile,
  profilesVersion,
  sharedSettings,
  onSettingsUpdated,
  onOpenSettings,
  onError
}: AttachVideoSubTabProps): React.ReactElement {
  const api = window.shopeeApp;

  const [settings, setSettings] = useState<PmExportSettingsDto>(DEFAULT_SETTINGS);
  const [videoSourcePath, setVideoSourcePath] = useState('');
  const [videoSourceSheet, setVideoSourceSheet] = useState('');
  const [sourceSheets, setSourceSheets] = useState<string[]>([]);
  const [inspectingSource, setInspectingSource] = useState(false);
  const [inspectResult, setInspectResult] = useState<PmVideoSourceInspectResultDto | null>(null);

  const [autoChainBatches, setAutoChainBatches] = useState(true);
  const [syncAfterShop, setSyncAfterShop] = useState(true);
  const [pushToHubAfterSync, setPushToHubAfterSync] = useState(false);

  const [shops, setShops] = useState<DiscoveredShopDto[]>([]);
  const [roundRows, setRoundRows] = useState<PmVideoRoundShopDto[]>([]);
  const [loadingShops, setLoadingShops] = useState(false);
  const [search, setSearch] = useState('');
  const [checkedRowKeys, setCheckedRowKeys] = useState<Set<string>>(() => new Set());
  const [confirmResetRound, setConfirmResetRound] = useState(false);
  const [resettingRound, setResettingRound] = useState(false);

  const [status, setStatus] = useState<PmAttachVideoRunStatusDto>(IDLE_STATUS);
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [notice, setNotice] = useState<{ level: 'ok' | 'warn'; text: string } | null>(null);
  const [copyNotice, setCopyNotice] = useState<{ level: 'ok' | 'warn'; text: string } | null>(null);

  const hydratedSettingsRef = useRef(false);
  const lastSavedSettingsRef = useRef<PmExportSettingsDto | null>(null);
  const lastAutoCheckedProfileIdRef = useRef<number | null>(null);
  const shopsReqRef = useRef(0);
  const selectedProfileIdRef = useRef<number | null>(selectedProfile?.id ?? null);
  const prevRunningRef = useRef(false);
  const startingRef = useRef(false);
  const preStartRunIdRef = useRef<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    selectedProfileIdRef.current = selectedProfile?.id ?? null;
  }, [selectedProfile?.id]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const showCopyNotice = useCallback((level: 'ok' | 'warn', text: string) => {
    setCopyNotice({ level, text });
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopyNotice(null);
      copyTimerRef.current = null;
    }, 2500);
  }, []);

  const applySettingsToLocalState = useCallback((next: PmExportSettingsDto) => {
    setSettings(next);
    setVideoSourcePath(next.videoSourcePath ?? '');
    setVideoSourceSheet(next.videoSourceSheet ?? '');
  }, []);

  const saveSettingsNow = useCallback(
    async (nextSettings: PmExportSettingsDto): Promise<PmExportSettingsDto | null> => {
      try {
        const res = await api.productMan.saveExportSettings(nextSettings);
        lastSavedSettingsRef.current = res.settings;
        setSettings(res.settings);
        onSettingsUpdated(res.settings);
        return res.settings;
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
        return null;
      }
    },
    [api, onError, onSettingsUpdated]
  );

  const loadConfig = useCallback(async () => {
    try {
      const bundle = await api.productMan.getExportConfig();
      hydratedSettingsRef.current = true;
      lastSavedSettingsRef.current = bundle.settings;
      applySettingsToLocalState(bundle.settings);
      onSettingsUpdated(bundle.settings);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  }, [api, applySettingsToLocalState, onError, onSettingsUpdated]);

  const loadProfileShopsAndRound = useCallback(
    async (profileId: number, opts?: { autoCheck?: boolean; silent?: boolean }) => {
      const reqId = ++shopsReqRef.current;
      if (!opts?.silent) setLoadingShops(true);
      try {
        const [shopList, roundList] = await Promise.all([
          api.shops.list(profileId),
          api.productMan.getVideoRound(profileId)
        ]);
        if (shopsReqRef.current !== reqId || selectedProfileIdRef.current !== profileId) return;
        setShops(shopList);
        setRoundRows(roundList);

        const roundMap = new Map<string, PmVideoRoundShopDto>();
        for (const row of roundList) {
          roundMap.set(row.rowKey, row);
        }

        const shouldAutoCheck =
          opts?.autoCheck === true || lastAutoCheckedProfileIdRef.current !== profileId;
        if (shouldAutoCheck) {
          lastAutoCheckedProfileIdRef.current = profileId;
          setCheckedRowKeys(
            new Set(
              shopList
                .filter((s) => {
                  const r = roundMap.get(s.rowKey);
                  return !r || (r.status !== 'done' && r.status !== 'rejected');
                })
                .map((s) => s.rowKey)
            )
          );
        } else {
          const validKeys = new Set(shopList.map((s) => s.rowKey));
          setCheckedRowKeys((prev) => {
            let changed = false;
            const next = new Set<string>();
            for (const key of prev) {
              if (validKeys.has(key)) next.add(key);
              else changed = true;
            }
            return changed ? next : prev;
          });
        }
        if (!opts?.silent) onError(null);
      } catch (err) {
        if (shopsReqRef.current !== reqId || selectedProfileIdRef.current !== profileId) return;
        onError(err instanceof Error ? err.message : String(err));
      } finally {
        if (shopsReqRef.current === reqId && !opts?.silent) {
          setLoadingShops(false);
        }
      }
    },
    [api, onError]
  );

  // Hydrate settings & pick up live run status once on mount
  useEffect(() => {
    void loadConfig();
    void api.productMan
      .getAttachVideoStatus()
      .then((s) => {
        setStatus(s);
        prevRunningRef.current = s.running;
      })
      .catch(() => undefined);
  }, [api, loadConfig]);

  // Sync from sharedSettings when another subtab updates settings (e.g. localVideoDirectory)
  useEffect(() => {
    if (!sharedSettings || !hydratedSettingsRef.current) return;
    if (
      lastSavedSettingsRef.current &&
      areExportSettingsEqual(sharedSettings, lastSavedSettingsRef.current)
    ) {
      return;
    }
    lastSavedSettingsRef.current = sharedSettings;
    applySettingsToLocalState(sharedSettings);
  }, [applySettingsToLocalState, sharedSettings]);

  // Load shops & round state when selectedProfile changes
  useEffect(() => {
    setConfirmResetRound(false);
    if (!selectedProfile) {
      shopsReqRef.current += 1;
      lastAutoCheckedProfileIdRef.current = null;
      setShops([]);
      setRoundRows([]);
      setCheckedRowKeys(new Set());
      return;
    }
    void loadProfileShopsAndRound(selectedProfile.id, { autoCheck: true });
  }, [loadProfileShopsAndRound, selectedProfile?.id]);

  // Refresh current profile's shop list when profiles change or shops are discovered/deleted
  useEffect(() => {
    if (!profilesVersion || selectedProfileIdRef.current === null) return;
    void loadProfileShopsAndRound(selectedProfileIdRef.current, {
      autoCheck: false,
      silent: true
    });
  }, [profilesVersion, loadProfileShopsAndRound]);

  useEffect(() => {
    const offShops = api.events.onShopsChanged((changedProfileId) => {
      if (changedProfileId === selectedProfileIdRef.current) {
        void loadProfileShopsAndRound(changedProfileId, { autoCheck: false, silent: true });
      }
    });
    return () => {
      offShops();
    };
  }, [api, loadProfileShopsAndRound]);

  // Reset stopping flag when run finishes
  useEffect(() => {
    if (!starting && !status.running) {
      setStopping(false);
    }
  }, [starting, status.running]);

  // Poll attach video status every 700ms while running or starting
  useEffect(() => {
    if (!starting && !status.running) return;
    const timer = window.setInterval(() => {
      void api.productMan
        .getAttachVideoStatus()
        .then((next) => {
          if (
            startingRef.current &&
            !next.running &&
            next.runId === preStartRunIdRef.current
          ) {
            return;
          }
          setStatus(next);
          if (prevRunningRef.current && !next.running) {
            prevRunningRef.current = false;
            const curPid = selectedProfileIdRef.current;
            if (curPid !== null && (!next.profileId || next.profileId === curPid)) {
              void loadProfileShopsAndRound(curPid, { autoCheck: false, silent: true });
            }
          } else {
            prevRunningRef.current = next.running;
          }
        })
        .catch(() => undefined);
    }, 700);
    return () => {
      window.clearInterval(timer);
    };
  }, [api, loadProfileShopsAndRound, starting, status.running]);

  const roundByRowKey = useMemo(() => {
    const map = new Map<string, PmVideoRoundShopDto>();
    for (const row of roundRows) {
      map.set(row.rowKey, row);
    }
    return map;
  }, [roundRows]);

  const progressByRowKey = useMemo(() => {
    const map = new Map<string, PmAttachVideoShopProgressDto>();
    if (selectedProfile && status.profileId === selectedProfile.id) {
      for (const p of status.shops) {
        map.set(p.rowKey, p);
      }
    }
    return map;
  }, [selectedProfile, status.profileId, status.shops]);

  const filteredShops = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return shops;
    return shops.filter((s) => {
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
  }, [search, shops]);

  const selectedTargets = useMemo(() => {
    return shops
      .filter((s) => checkedRowKeys.has(s.rowKey))
      .map((s) => ({
        discoveredShopId: s.id,
        rowKey: s.rowKey,
        shopId: s.shopId,
        label: shopDisplayName(s)
      }));
  }, [checkedRowKeys, shops]);

  const isBusy = starting || status.running;
  const effectiveVideoDir = (settings.localVideoDirectory ?? '').trim();
  const shopPercent =
    status.totalShops > 0
      ? Math.max(0, Math.min(100, Math.round((status.currentShopIndex / status.totalShops) * 100)))
      : 0;

  const handleToggleShop = (rowKey: string) => {
    setCheckedRowKeys((prev) => {
      const next = new Set(prev);
      if (next.has(rowKey)) next.delete(rowKey);
      else next.add(rowKey);
      return next;
    });
  };

  const handleSelectAll = () => {
    setCheckedRowKeys(new Set(filteredShops.map((s) => s.rowKey)));
  };

  const handleSelectNotDone = () => {
    setCheckedRowKeys(
      new Set(
        filteredShops
          .filter((s) => {
            const r = roundByRowKey.get(s.rowKey);
            return !r || (r.status !== 'done' && r.status !== 'rejected');
          })
          .map((s) => s.rowKey)
      )
    );
  };

  const handleClearSelection = () => {
    setCheckedRowKeys(new Set());
  };

  const handleConfirmResetRound = async () => {
    if (!selectedProfile) return;
    setResettingRound(true);
    try {
      const res = await api.productMan.resetVideoRound(selectedProfile.id);
      setConfirmResetRound(false);
      await loadProfileShopsAndRound(selectedProfile.id, { autoCheck: true });
      setNotice({
        level: 'ok',
        text: `Đã reset vòng gắn video (đã xoá ${res.cleared} shop khỏi vòng hiện tại).`
      });
      onError(null);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setResettingRound(false);
    }
  };

  const runInspectSource = async (rawPath: string, sheetOverride?: string | null) => {
    const trimmed = rawPath.trim();
    if (!trimmed) {
      setSourceSheets([]);
      setVideoSourceSheet('');
      setInspectResult(null);
      await saveSettingsNow({
        ...settings,
        videoSourcePath: '',
        videoSourceSheet: ''
      });
      return;
    }

    setInspectingSource(true);
    onError(null);
    try {
      const requestedSheet =
        sheetOverride !== undefined ? sheetOverride : videoSourceSheet.trim() || null;
      const res = await api.productMan.inspectVideoSource(trimmed, requestedSheet);
      setInspectResult(res);
      setSourceSheets(res.sheets ?? []);
      const nextSheet =
        res.selectedSheet ||
        (requestedSheet && res.sheets.includes(requestedSheet) ? requestedSheet : '') ||
        res.sheets[0] ||
        '';
      setVideoSourceSheet(nextSheet);
      await saveSettingsNow({
        ...settings,
        videoSourcePath: trimmed,
        videoSourceSheet: nextSheet
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setInspectResult({
        ok: false,
        sourcePath: trimmed,
        sheets: [],
        selectedSheet: '',
        loaded: false,
        baseSkuCount: 0,
        distinctItemIdCount: 0,
        rowCount: 0,
        summaryText: '',
        error: message
      });
    } finally {
      setInspectingSource(false);
    }
  };

  const handlePickSourceFile = async () => {
    try {
      const picked = await api.productMan.pickWorkbook(videoSourcePath.trim() || undefined);
      if (picked) {
        setVideoSourcePath(picked);
        setVideoSourceSheet('');
        await runInspectSource(picked, '');
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSheetChange = async (nextSheet: string) => {
    setVideoSourceSheet(nextSheet);
    if (videoSourcePath.trim()) {
      await runInspectSource(videoSourcePath, nextSheet);
    }
  };

  const handleStartAttachVideo = async () => {
    if (!selectedProfile || selectedTargets.length === 0 || isBusy) return;

    const trimmedSource = videoSourcePath.trim();
    const payload: PmAttachVideoRunInput = {
      profileId: selectedProfile.id,
      targets: selectedTargets,
      sourcePath: trimmedSource || undefined,
      sourceSheet: trimmedSource ? videoSourceSheet.trim() || undefined : undefined,
      autoChainBatches,
      syncAfterShop,
      pushToHubAfterSync: syncAfterShop && pushToHubAfterSync
    };

    preStartRunIdRef.current = status.runId ?? null;
    startingRef.current = true;
    prevRunningRef.current = true;
    setStarting(true);
    setStopping(false);
    setNotice(null);
    onError(null);

    setStatus((prev) => ({
      ...prev,
      running: true,
      needsHuman: false,
      profileId: selectedProfile.id,
      currentShopIndex: 0,
      totalShops: payload.targets.length,
      currentProductIndex: 0,
      totalProductsInBatch: 0,
      currentProductSku: '',
      phaseText: 'Đang khởi chạy Gắn video…'
    }));

    try {
      const finalStatus = await api.productMan.startAttachVideo(payload);
      setStatus(finalStatus);
      if (prevRunningRef.current && !finalStatus.running) {
        prevRunningRef.current = false;
        const pid = finalStatus.profileId ?? selectedProfile.id;
        if (selectedProfileIdRef.current === pid) {
          await loadProfileShopsAndRound(pid, { autoCheck: false, silent: true });
        }
        setNotice({
          level: finalStatus.ok ? 'ok' : 'warn',
          text: finalStatus.message
        });
      } else {
        prevRunningRef.current = finalStatus.running;
      }
    } catch (err) {
      prevRunningRef.current = false;
      onError(err instanceof Error ? err.message : String(err));
      setStatus((prev) => ({ ...prev, running: false }));
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  };

  const handleStopAttachVideo = async () => {
    setStopping(true);
    setStatus((prev) => ({
      ...prev,
      phaseText: 'Đang dừng tức thời…',
      message: 'Đang dừng tức thời…'
    }));
    try {
      await api.productMan.stopAttachVideo();
      setNotice({ level: 'warn', text: 'Đã gửi yêu cầu dừng tức thời Gắn video.' });
    } catch (err) {
      setStopping(false);
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCopyLines = async (lines: string[], kindLabel: string) => {
    if (lines.length === 0) return;
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      showCopyNotice('ok', `Đã chép ${lines.length} dòng ${kindLabel}.`);
    } catch (err) {
      showCopyNotice(
        'warn',
        `Không chép được ${kindLabel}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  };

  return (
    <div className="pm-export-grid">
      {notice && (
        <div
          className={`progress-banner ${notice.level === 'warn' ? 'human' : ''}`}
          style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}
        >
          <span>{notice.text}</span>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            onClick={() => setNotice(null)}
          >
            Đóng
          </button>
        </div>
      )}

      {/* Block 1 — Tài khoản & Danh sách shop */}
      <section className="card">
        <div className="card-title-row" style={{ flexWrap: 'wrap' }}>
          <span className="card-title">
            1. Danh sách shop{selectedProfile ? ` — ${selectedProfile.name}` : ''} ({checkedRowKeys.size}/{shops.length} đã chọn)
          </span>
        </div>

        {!selectedProfile ? (
          <div className="empty-profile-notice">
            Chọn một tài khoản ở cột bên trái để gắn video.
          </div>
        ) : (
          <>
            <div className="row-wrap" style={{ alignItems: 'center' }}>
              <input
                className="input"
                style={{ flex: 1, minWidth: 150 }}
                placeholder="Tìm shop, login, #shopId…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <button type="button" className="btn btn-xs" disabled={isBusy} onClick={handleSelectAll}>
                Chọn tất cả
              </button>
              <button
                type="button"
                className="btn btn-xs"
                disabled={isBusy}
                onClick={handleSelectNotDone}
              >
                Chọn chưa qua vòng
              </button>
              <button
                type="button"
                className="btn btn-xs"
                disabled={isBusy}
                onClick={handleClearSelection}
              >
                Bỏ chọn
              </button>
              <button
                type="button"
                className="btn btn-xs"
                disabled={isBusy || loadingShops}
                onClick={() => void loadProfileShopsAndRound(selectedProfile.id, { autoCheck: false })}
              >
                {loadingShops ? 'Đang tải…' : 'Làm mới'}
              </button>
              <button
                type="button"
                className="btn btn-xs btn-danger"
                disabled={isBusy || resettingRound}
                onClick={() => setConfirmResetRound((v) => !v)}
              >
                Reset vòng
              </button>
            </div>

            {confirmResetRound && (
              <div className="confirm-box danger">
                <div style={{ fontSize: 12 }}>
                  Xác nhận xoá trạng thái vòng gắn video hiện tại của acc{' '}
                  <strong>{selectedProfile.name}</strong> ({roundRows.length} shop đã ghi nhận)?
                </div>
                <div className="row">
                  <button
                    type="button"
                    className="btn btn-xs btn-danger"
                    disabled={resettingRound}
                    onClick={() => void handleConfirmResetRound()}
                  >
                    {resettingRound ? 'Đang reset…' : 'Xác nhận reset vòng'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs"
                    disabled={resettingRound}
                    onClick={() => setConfirmResetRound(false)}
                  >
                    Huỷ
                  </button>
                </div>
              </div>
            )}

            <div className="shop-list-wrap" style={{ maxHeight: 260 }}>
              <table className="shop-table">
                <thead>
                  <tr>
                    <th style={{ width: 28 }}></th>
                    <th>Shop</th>
                    <th style={{ width: 118 }}>Trạng thái vòng</th>
                    <th>Tóm tắt</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredShops.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="muted" style={{ textAlign: 'center', padding: 12 }}>
                        {shops.length === 0
                          ? 'Acc này chưa có shop nào — hãy đọc danh sách shop ở tab Đồng bộ trước.'
                          : 'Không có shop nào khớp từ khoá tìm kiếm.'}
                      </td>
                    </tr>
                  ) : (
                    filteredShops.map((shop) => {
                      const checked = checkedRowKeys.has(shop.rowKey);
                      const round = roundByRowKey.get(shop.rowKey);
                      const liveProg = progressByRowKey.get(shop.rowKey);
                      const summaryText = liveProg?.summary || round?.summary || '—';

                      return (
                        <tr
                          key={shop.id}
                          className={`av-shop-row ${liveProg ? `is-${liveProg.status}` : ''}`}
                        >
                          <td>
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={isBusy}
                              aria-label={`Chọn ${shopDisplayName(shop)}`}
                              onChange={() => handleToggleShop(shop.rowKey)}
                            />
                          </td>
                          <td>
                            <div className="shop-name" title={shopDisplayName(shop)}>
                              {shopDisplayName(shop)}
                            </div>
                            <div className="shop-sub">
                              {shop.shopLogin || '-'}
                              {shop.shopId !== null ? ` · #${shop.shopId}` : ` · ${shop.rowKey}`}
                            </div>
                          </td>
                          <td>
                            {round?.status === 'done' ? (
                              <span className="av-round-badge done">Đã qua vòng</span>
                            ) : round?.status === 'rejected' ? (
                              <span className="av-round-badge rejected">429/403 vòng này</span>
                            ) : (
                              <span className="muted">Chưa qua vòng</span>
                            )}
                          </td>
                          <td>
                            <div style={{ fontSize: 11, wordBreak: 'break-word' }}>
                              {summaryText}
                            </div>
                            {round?.updatedAt && (
                              <div className="shop-sub">{formatShortDateTime(round.updatedAt)}</div>
                            )}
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

      {/* Block 2 — Nguồn SKU gắn video (tuỳ chọn) & Tuỳ chọn chạy */}
      <section className="card">
        <div className="card-title-row" style={{ flexWrap: 'wrap' }}>
          <span className="card-title">2. Nguồn SKU gắn video (tuỳ chọn) &amp; Tuỳ chọn chạy</span>
          <button type="button" className="btn btn-xs" onClick={onOpenSettings}>
            Cấu hình thư mục video
          </button>
        </div>

        <div className="field">
          <label>File Excel (.xlsx) hoặc link Google Sheet</label>
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <input
              className="input mono"
              style={{ flex: 1, minWidth: 200 }}
              value={videoSourcePath}
              disabled={isBusy}
              placeholder="Đường dẫn .xlsx hoặc link Google Sheet (tuỳ chọn)…"
              onChange={(e) => setVideoSourcePath(e.target.value)}
            />
            <button
              type="button"
              className="btn btn-xs"
              disabled={isBusy || inspectingSource}
              onClick={() => void handlePickSourceFile()}
            >
              Chọn file…
            </button>
            <button
              type="button"
              className="btn btn-xs btn-primary"
              disabled={isBusy || inspectingSource}
              onClick={() => void runInspectSource(videoSourcePath)}
            >
              {inspectingSource ? 'Đang kiểm tra…' : 'Kiểm tra nguồn'}
            </button>
          </div>
        </div>

        {sourceSheets.length > 0 && (
          <div className="field">
            <label>Sheet nguồn SKU</label>
            <select
              className="select"
              value={videoSourceSheet}
              disabled={isBusy || inspectingSource}
              onChange={(e) => void handleSheetChange(e.target.value)}
            >
              {sourceSheets.map((sn) => (
                <option key={sn} value={sn}>
                  {sn}
                </option>
              ))}
            </select>
          </div>
        )}

        {!videoSourcePath.trim() ? (
          <div className="av-source-status hint">
            Đang để trống — Gắn video sẽ tra theo sổ SKU đã xuất cục bộ và Hub.
          </div>
        ) : inspectResult ? (
          <div className={`av-source-status ${inspectResult.ok ? 'ok' : 'err'}`}>
            {inspectResult.ok
              ? `✓ ${inspectResult.summaryText}`
              : `⚠ ${inspectResult.error || inspectResult.summaryText || 'Không kiểm tra được nguồn SKU.'}`}
          </div>
        ) : null}

        <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <span className="av-dir-chip mono" title={effectiveVideoDir || 'D:\\shopee-videos + Hub'}>
            Thư mục video: {effectiveVideoDir || 'Mặc định: D:\\shopee-videos + Hub'}
          </span>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={autoChainBatches}
              disabled={isBusy}
              onChange={(e) => setAutoChainBatches(e.target.checked)}
            />
            <span>Tự chạy tiếp các đợt sau đến hết</span>
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={syncAfterShop}
              disabled={isBusy}
              onChange={(e) => setSyncAfterShop(e.target.checked)}
            />
            <span>Đồng bộ SP sau mỗi shop</span>
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={pushToHubAfterSync}
              disabled={isBusy || !syncAfterShop}
              onChange={(e) => setPushToHubAfterSync(e.target.checked)}
            />
            <span>Đẩy lên Hub sau khi đồng bộ</span>
          </label>
        </div>
      </section>

      {/* Block 3 — Điều khiển & Tiến độ trực tiếp */}
      <section className="card">
        <div className="card-title-row">
          <span className="card-title">3. Điều khiển &amp; Tiến độ trực tiếp</span>
          {status.running && <span className="av-status-pill running">Đang chạy</span>}
        </div>

        <div className="row-wrap" style={{ alignItems: 'center' }}>
          <button
            type="button"
            className="btn btn-primary"
            disabled={isBusy || !selectedProfile || selectedTargets.length === 0}
            onClick={() => void handleStartAttachVideo()}
          >
            {isBusy
              ? 'Đang gắn video…'
              : `Bắt đầu gắn video (${selectedTargets.length} shop)`}
          </button>
          <button
            type="button"
            className="btn btn-stop-now"
            disabled={!isBusy || stopping}
            onClick={() => void handleStopAttachVideo()}
          >
            {stopping ? 'Đang dừng…' : 'Dừng tức thời'}
          </button>
        </div>

        <div className={`progress-banner ${status.needsHuman ? 'human' : ''}`}>
          {status.needsHuman ? '⚠ ' : ''}
          {status.phaseText || status.message || 'Sẵn sàng'}
        </div>

        <div className="av-progress-meta">
          <span>
            Shop: <strong>{status.currentShopIndex}/{status.totalShops}</strong>
          </span>
          {(status.running || status.totalProductsInBatch > 0 || status.currentProductSku) && (
            <span className="mono">
              SP {status.currentProductIndex}/{status.totalProductsInBatch}
              {status.currentProductSku ? ` — ${status.currentProductSku}` : ''}
            </span>
          )}
        </div>

        <div className="pm-progress-track" aria-label="Tiến độ shop gắn video">
          <div className="pm-progress-fill" style={{ width: `${shopPercent}%` }} />
        </div>

        <div className="av-kpi-row">
          <div className="av-kpi-card ok">
            <div className="kpi-val">{status.totalAttached}</div>
            <div className="kpi-label">Đã gắn</div>
          </div>
          <div className="av-kpi-card err">
            <div className="kpi-val">{status.totalFailed}</div>
            <div className="kpi-label">Lỗi</div>
          </div>
          <div className="av-kpi-card skip">
            <div className="kpi-val">{status.totalSkipped}</div>
            <div className="kpi-label">Bỏ qua</div>
          </div>
        </div>

        <div className="shop-list-wrap" style={{ maxHeight: 240 }}>
          <table className="shop-table">
            <thead>
              <tr>
                <th>Shop</th>
                <th>Trạng thái</th>
                <th className="av-num-col">Đã gắn</th>
                <th className="av-num-col">Lỗi</th>
                <th className="av-num-col">Bỏ qua</th>
                <th className="av-num-col">Còn lại</th>
                <th>Tóm tắt</th>
              </tr>
            </thead>
            <tbody>
              {status.shops.length === 0 ? (
                <tr>
                  <td colSpan={7} className="muted" style={{ textAlign: 'center', padding: 12 }}>
                    Chưa có lượt chạy gắn video nào.
                  </td>
                </tr>
              ) : (
                status.shops.map((row) => (
                  <tr key={`${row.discoveredShopId}-${row.rowKey}`} className={`av-shop-row is-${row.status}`}>
                    <td>
                      <div className="shop-name" title={row.label}>
                        {row.label}
                      </div>
                      {row.stepLabel && <div className="shop-sub">{row.stepLabel}</div>}
                    </td>
                    <td>
                      <span className={`av-status-pill ${row.status}`}>
                        {statusPillLabel(row.status)}
                      </span>
                    </td>
                    <td className="av-num-col">{row.attached}</td>
                    <td className="av-num-col">{row.failed}</td>
                    <td className="av-num-col">{row.skipped}</td>
                    <td className="av-num-col">{row.remaining}</td>
                    <td style={{ fontSize: 11, wordBreak: 'break-word' }}>
                      {row.summary || '—'}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        <div className="av-copy-bar">
          <button
            type="button"
            className="btn btn-xs"
            disabled={status.errorLines.length === 0}
            onClick={() => void handleCopyLines(status.errorLines, 'lỗi')}
          >
            Chép lỗi ({status.errorLines.length})
          </button>
          <button
            type="button"
            className="btn btn-xs"
            disabled={status.skippedLines.length === 0}
            onClick={() => void handleCopyLines(status.skippedLines, 'bỏ qua')}
          >
            Chép bỏ qua ({status.skippedLines.length})
          </button>
          {copyNotice && (
            <span className={`av-copy-notice ${copyNotice.level}`}>{copyNotice.text}</span>
          )}
        </div>

        {status.summaryText && <pre className="pm-result-pre">{status.summaryText}</pre>}
      </section>
    </div>
  );
}
