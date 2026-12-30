import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BrowserProfileDto,
  DiscoveredShopDto,
  PmAttachVideoProfileJobInput,
  PmAttachVideoRunInput,
  PmAttachVideoRunStatusDto,
  PmAttachVideoShopProgressDto,
  PmAttachVideoShopStatus,
  PmExportSettingsDto,
  PmVideoRoundShopDto,
  PmVideoSourceInspectResultDto
} from '@new-shopee-tools/shared-contracts';
import {
  setSingleProfileCheckedShops,
  type PmProfileShopPool
} from '../components/acc-shop-selection';
import { areExportSettingsEqual } from './export-utils';
import { formatShortDateTime } from './types';

interface AttachVideoSubTabProps {
  profiles?: BrowserProfileDto[];
  allShops?: DiscoveredShopDto[];
  selectedProfile: BrowserProfileDto | null;
  profilesVersion?: number;
  sharedSettings: PmExportSettingsDto | null;
  onSettingsUpdated: (next: PmExportSettingsDto) => void;
  onOpenSettings: () => void;
  checkedShopIds?: Set<number>;
  onCheckedShopIdsChange?: React.Dispatch<React.SetStateAction<Set<number>>>;
  onPoolByProfileChange?: (map: Map<number, PmProfileShopPool>) => void;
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
  currentAccountIndex: 0,
  totalAccounts: 0,
  currentProfileName: null,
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
  profiles,
  allShops: allShopsProp,
  selectedProfile,
  profilesVersion,
  sharedSettings,
  onSettingsUpdated,
  onOpenSettings,
  checkedShopIds: checkedShopIdsProp,
  onCheckedShopIdsChange,
  onPoolByProfileChange,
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

  const [allShopsState, setAllShopsState] = useState<DiscoveredShopDto[]>(() => allShopsProp ?? []);
  const [roundsByProfile, setRoundsByProfile] = useState<Map<number, PmVideoRoundShopDto[]>>(
    () => new Map()
  );
  const [roundsHydrated, setRoundsHydrated] = useState(false);
  const [loadingShops, setLoadingShops] = useState(false);
  const [search, setSearch] = useState('');
  const [localCheckedShopIds, setLocalCheckedShopIds] = useState<Set<number>>(() => new Set());
  const effectiveCheckedShopIds = checkedShopIdsProp ?? localCheckedShopIds;
  const updateCheckedShopIds = onCheckedShopIdsChange ?? setLocalCheckedShopIds;
  const [confirmResetRound, setConfirmResetRound] = useState(false);
  const [resettingRound, setResettingRound] = useState(false);

  const [status, setStatus] = useState<PmAttachVideoRunStatusDto>(IDLE_STATUS);
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [notice, setNotice] = useState<{ level: 'ok' | 'warn'; text: string } | null>(null);
  const [copyNotice, setCopyNotice] = useState<{ level: 'ok' | 'warn'; text: string } | null>(null);

  const hydratedSettingsRef = useRef(false);
  const lastSavedSettingsRef = useRef<PmExportSettingsDto | null>(null);
  const didInitialAutoCheckRef = useRef(false);
  const shopsReqRef = useRef(0);
  const roundsReqRef = useRef(0);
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

  const loadRoundsForProfileIds = useCallback(
    async (profileIds: number[]) => {
      const uniqueIds = [...new Set(profileIds)];
      const reqId = ++roundsReqRef.current;
      if (uniqueIds.length === 0) {
        setRoundsByProfile(new Map());
        setRoundsHydrated(true);
        return;
      }
      try {
        const entries = await Promise.all(
          uniqueIds.map(async (pid) => {
            const rows = await api.productMan.getVideoRound(pid).catch(() => [] as PmVideoRoundShopDto[]);
            return [pid, rows] as const;
          })
        );
        if (roundsReqRef.current !== reqId) return;
        const map = new Map<number, PmVideoRoundShopDto[]>();
        for (const [pid, rows] of entries) {
          map.set(pid, rows);
        }
        setRoundsByProfile(map);
        setRoundsHydrated(true);
      } catch {
        if (roundsReqRef.current === reqId) setRoundsHydrated(true);
      }
    },
    [api]
  );

  const loadAllShopsAndRounds = useCallback(
    async (opts?: { silent?: boolean }) => {
      const reqId = ++shopsReqRef.current;
      if (!opts?.silent) setLoadingShops(true);
      try {
        const shopList = await api.shops.list();
        if (shopsReqRef.current !== reqId) return;
        setAllShopsState(shopList);
        const profileIds = [...new Set(shopList.map((s) => s.profileId))];
        await loadRoundsForProfileIds(profileIds);
        if (shopsReqRef.current !== reqId) return;
        if (!onCheckedShopIdsChange) {
          const validIds = new Set(shopList.map((s) => s.id));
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
    [api, loadRoundsForProfileIds, onCheckedShopIdsChange, onError]
  );

  // Sync from App's lifted allShops when provided
  useEffect(() => {
    if (allShopsProp) {
      setAllShopsState(allShopsProp);
    }
  }, [allShopsProp]);

  const shopProfileIdsKey = useMemo(() => {
    const ids = [...new Set(allShopsState.map((s) => s.profileId))].sort((a, b) => a - b);
    return ids.join(',');
  }, [allShopsState]);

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

  // Load shops on mount if parent didn't pass allShops
  useEffect(() => {
    if (!allShopsProp) {
      void loadAllShopsAndRounds({ silent: false });
    }
  }, [allShopsProp, loadAllShopsAndRounds]);

  // Load video rounds for all profiles that have shops
  useEffect(() => {
    const ids = shopProfileIdsKey
      ? shopProfileIdsKey.split(',').map((s) => Number(s)).filter((n) => Number.isFinite(n))
      : [];
    void loadRoundsForProfileIds(ids);
  }, [loadRoundsForProfileIds, shopProfileIdsKey]);

  // Reset inline confirm box when switching viewed profile
  useEffect(() => {
    setConfirmResetRound(false);
  }, [selectedProfile?.id]);

  // Refresh when profiles change or shops are discovered/deleted
  useEffect(() => {
    if (!profilesVersion) return;
    void loadAllShopsAndRounds({ silent: true });
  }, [profilesVersion, loadAllShopsAndRounds]);

  useEffect(() => {
    const offShops = api.events.onShopsChanged(() => {
      void loadAllShopsAndRounds({ silent: true });
    });
    return () => {
      offShops();
    };
  }, [api, loadAllShopsAndRounds]);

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
            void loadAllShopsAndRounds({ silent: true });
          } else {
            prevRunningRef.current = next.running;
          }
        })
        .catch(() => undefined);
    }, 700);
    return () => {
      window.clearInterval(timer);
    };
  }, [api, loadAllShopsAndRounds, starting, status.running]);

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
    return allShopsState.filter((s) => s.profileId === selectedProfile.id);
  }, [allShopsState, selectedProfile]);

  const roundRows = useMemo(() => {
    if (!selectedProfile) return [];
    return roundsByProfile.get(selectedProfile.id) ?? [];
  }, [roundsByProfile, selectedProfile]);

  const roundByRowKey = useMemo(() => {
    const map = new Map<string, PmVideoRoundShopDto>();
    for (const row of roundRows) {
      map.set(row.rowKey, row);
    }
    return map;
  }, [roundRows]);

  const poolByProfile = useMemo(() => {
    const map = new Map<number, PmProfileShopPool>();
    const rawByProfile = new Map<number, DiscoveredShopDto[]>();
    for (const s of allShopsState) {
      const list = rawByProfile.get(s.profileId);
      if (list) list.push(s);
      else rawByProfile.set(s.profileId, [s]);
    }
    for (const [pid, list] of rawByProfile.entries()) {
      const rRows = roundsByProfile.get(pid) ?? [];
      const rMap = new Map(rRows.map((r) => [r.rowKey, r]));
      const allIds = list.map((s) => s.id);
      const pendingIds = list
        .filter((s) => {
          const r = rMap.get(s.rowKey);
          return !r || (r.status !== 'done' && r.status !== 'rejected');
        })
        .map((s) => s.id);
      map.set(pid, {
        allIds,
        defaultIds: pendingIds.length > 0 ? pendingIds : allIds
      });
    }
    return map;
  }, [allShopsState, roundsByProfile]);

  useEffect(() => {
    onPoolByProfileChange?.(poolByProfile);
  }, [onPoolByProfileChange, poolByProfile]);

  // Auto-tick default shops of first viewed profile ONLY once on initial hydrate
  useEffect(() => {
    if (!roundsHydrated || !selectedProfile || didInitialAutoCheckRef.current) return;
    didInitialAutoCheckRef.current = true;
    if (effectiveCheckedShopIds.size === 0) {
      const defaults = profileShops
        .filter((s) => {
          const r = roundByRowKey.get(s.rowKey);
          return !r || (r.status !== 'done' && r.status !== 'rejected');
        })
        .map((s) => s.id);
      if (defaults.length > 0) {
        updateCheckedShopIds(new Set(defaults));
      }
    }
  }, [
    effectiveCheckedShopIds.size,
    profileShops,
    roundByRowKey,
    roundsHydrated,
    selectedProfile,
    updateCheckedShopIds
  ]);

  const progressByShopId = useMemo(() => {
    const map = new Map<number, PmAttachVideoShopProgressDto>();
    for (const p of status.shops) {
      map.set(p.discoveredShopId, p);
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

  const selectedProfileJobs = useMemo<PmAttachVideoProfileJobInput[]>(() => {
    const byProfile = new Map<number, DiscoveredShopDto[]>();
    for (const s of allShopsState) {
      if (!effectiveCheckedShopIds.has(s.id)) continue;
      const list = byProfile.get(s.profileId);
      if (list) list.push(s);
      else byProfile.set(s.profileId, [s]);
    }
    const jobs: PmAttachVideoProfileJobInput[] = [];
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
  }, [allShopsState, effectiveCheckedShopIds, profileNameById, sortedProfiles]);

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

  const showGlobalSelectionBadge =
    selectedProfileJobs.length > 1 || selectedTargets.length > profileCheckedCount;

  const isBusy = starting || status.running;
  const effectiveVideoDir = (settings.localVideoDirectory ?? '').trim();
  const shopPercent =
    status.totalShops > 0
      ? Math.max(0, Math.min(100, Math.round((status.currentShopIndex / status.totalShops) * 100)))
      : 0;

  const handleToggleShop = (shopId: number) => {
    updateCheckedShopIds((prev) => {
      const next = new Set(prev);
      if (next.has(shopId)) next.delete(shopId);
      else next.add(shopId);
      return next;
    });
  };

  const handleSelectAll = () => {
    const allProfileIds = profileShops.map((s) => s.id);
    updateCheckedShopIds((prev) =>
      setSingleProfileCheckedShops(
        prev,
        allProfileIds,
        filteredShops.map((s) => s.id)
      )
    );
  };

  const handleSelectNotDone = () => {
    const allProfileIds = profileShops.map((s) => s.id);
    const pendingIds = filteredShops
      .filter((s) => {
        const r = roundByRowKey.get(s.rowKey);
        return !r || (r.status !== 'done' && r.status !== 'rejected');
      })
      .map((s) => s.id);
    updateCheckedShopIds((prev) => setSingleProfileCheckedShops(prev, allProfileIds, pendingIds));
  };

  const handleClearSelection = () => {
    const allProfileIds = profileShops.map((s) => s.id);
    updateCheckedShopIds((prev) => setSingleProfileCheckedShops(prev, allProfileIds, []));
  };

  const handleConfirmResetRound = async () => {
    if (!selectedProfile) return;
    setResettingRound(true);
    try {
      const res = await api.productMan.resetVideoRound(selectedProfile.id);
      setConfirmResetRound(false);
      await loadAllShopsAndRounds({ silent: false });
      const allProfileIds = profileShops.map((s) => s.id);
      updateCheckedShopIds((prev) =>
        setSingleProfileCheckedShops(prev, allProfileIds, allProfileIds)
      );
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
    if (selectedProfileJobs.length === 0 || isBusy) return;

    const trimmedSource = videoSourcePath.trim();
    const payload: PmAttachVideoRunInput = {
      profileId: selectedProfileJobs[0].profileId,
      targets: selectedProfileJobs[0].targets,
      profileJobs: selectedProfileJobs,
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
      profileId: payload.profileId,
      currentAccountIndex: 0,
      totalAccounts: selectedProfileJobs.length,
      currentProfileName: selectedProfileJobs[0].profileName ?? null,
      currentShopIndex: 0,
      totalShops: selectedTargets.length,
      currentProductIndex: 0,
      totalProductsInBatch: 0,
      currentProductSku: '',
      phaseText:
        selectedProfileJobs.length > 1
          ? `Đang khởi chạy Gắn video tuần tự ${selectedProfileJobs.length} tài khoản (${selectedTargets.length} shop)…`
          : 'Đang khởi chạy Gắn video…'
    }));

    try {
      const finalStatus = await api.productMan.startAttachVideo(payload);
      setStatus(finalStatus);
      if (prevRunningRef.current && !finalStatus.running) {
        prevRunningRef.current = false;
        await loadAllShopsAndRounds({ silent: true });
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
            1. Danh sách shop{selectedProfile ? ` — ${selectedProfile.name}` : ''} (
            {profileCheckedCount}/{profileShops.length} đã chọn)
            {showGlobalSelectionBadge
              ? ` · Tổng ${selectedProfileJobs.length} acc: ${selectedTargets.length} shop`
              : ''}
          </span>
        </div>

        {!selectedProfile ? (
          <div className="empty-profile-notice">
            Chọn một tài khoản ở cột bên trái để xem chi tiết vòng (vẫn có thể tick nhiều acc trực
            tiếp ở cột TÀI KHOẢN).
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
                onClick={() => void loadAllShopsAndRounds({ silent: false })}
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
                        {profileShops.length === 0
                          ? 'Acc này chưa có shop nào — hãy đọc danh sách shop ở tab Đồng bộ trước.'
                          : 'Không có shop nào khớp từ khoá tìm kiếm.'}
                      </td>
                    </tr>
                  ) : (
                    filteredShops.map((shop) => {
                      const checked = effectiveCheckedShopIds.has(shop.id);
                      const round = roundByRowKey.get(shop.rowKey);
                      const liveProg = progressByShopId.get(shop.id);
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
                              onChange={() => handleToggleShop(shop.id)}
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
            disabled={isBusy || selectedProfileJobs.length === 0}
            onClick={() => void handleStartAttachVideo()}
          >
            {isBusy
              ? 'Đang gắn video…'
              : selectedProfileJobs.length > 1
                ? `Bắt đầu gắn video (${selectedProfileJobs.length} acc · ${selectedTargets.length} shop)`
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
          {(status.totalAccounts ?? 0) > 1 && (
            <span>
              Acc:{' '}
              <strong>
                {status.currentAccountIndex ?? 0}/{status.totalAccounts}
              </strong>
              {status.currentProfileName ? ` (${status.currentProfileName})` : ''}
            </span>
          )}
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
                  <tr
                    key={`${row.profileId ?? 0}-${row.discoveredShopId}-${row.rowKey}`}
                    className={`av-shop-row is-${row.status}`}
                  >
                    <td>
                      <div className="shop-name" title={row.label}>
                        {row.label}
                      </div>
                      <div className="shop-sub">
                        {(status.totalAccounts ?? 0) > 1 && row.profileName
                          ? `${row.profileName}${row.stepLabel ? ` · ${row.stepLabel}` : ''}`
                          : row.stepLabel || ''}
                      </div>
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
