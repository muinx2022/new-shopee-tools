import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  SHOPEE_UPLOAD_CATEGORIES,
  type BrowserProfileDto,
  type HubConfigDto,
  type PmAutoUploadProfileJobInput,
  type PmAutoUploadRunInput,
  type PmAutoUploadRunStatusDto,
  type PmAutoUploadShopProgressDto,
  type PmAutoUploadShopStatus,
  type PmExportSettingsDto,
  type PmExportShopDto,
  type PmSharedSheetMode
} from '@new-shopee-tools/shared-contracts';
import {
  setSingleProfileCheckedShops,
  type PmProfileShopPool
} from '../components/acc-shop-selection';
import {
  areExportSettingsEqual,
  computeManualSheetToSave,
  mergeImportedSettingsPreservingCurrent,
  resolveEffectiveSheetMatch,
  sanitizeLocalFilePath,
  type EffectiveSheetMatch
} from './export-utils';

interface MultiUploadSubTabProps {
  profiles?: BrowserProfileDto[];
  selectedProfile: BrowserProfileDto | null;
  profilesVersion?: number;
  isTabActive?: boolean;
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
  autoUploadCategory: '',
  localVideoDirectory: '',
  videoSourcePath: '',
  videoSourceSheet: ''
};

const IDLE_STATUS: PmAutoUploadRunStatusDto = {
  ok: true,
  message: 'Sẵn sàng',
  running: false,
  runId: null,
  profileId: null,
  currentAccountIndex: 0,
  totalAccounts: 0,
  currentProfileName: null,
  categoryName: '',
  currentShopIndex: 0,
  totalShops: 0,
  phaseText: 'Sẵn sàng',
  needsHuman: false,
  completedShops: 0,
  skippedShops: 0,
  failedShops: 0,
  shops: [],
  summaryText: ''
};

function shopDisplayName(shop: PmExportShopDto): string {
  return shop.shopName?.trim() || shop.shopLogin?.trim() || shop.rowKey;
}

function toIntOrFallback(raw: string, fallback: number, min = 0): number {
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, parsed);
}

function statusPillLabel(status: PmAutoUploadShopStatus): string {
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

export function MultiUploadSubTab({
  profiles,
  selectedProfile,
  profilesVersion,
  isTabActive,
  sharedSettings,
  onSettingsUpdated,
  onOpenSettings,
  checkedShopIds: checkedShopIdsProp,
  onCheckedShopIdsChange,
  onPoolByProfileChange,
  onError
}: MultiUploadSubTabProps): React.ReactElement {
  const api = window.shopeeApp;

  const [settings, setSettings] = useState<PmExportSettingsDto>(DEFAULT_SETTINGS);
  const [hubConfig, setHubConfig] = useState<HubConfigDto | null>(null);
  const [allShops, setAllShops] = useState<PmExportShopDto[]>([]);
  const [shopsHydrated, setShopsHydrated] = useState(false);
  const [hubShopNames, setHubShopNames] = useState<Map<number, string>>(() => new Map());
  const [loadingConfig, setLoadingConfig] = useState(false);

  const [legacyAvailable, setLegacyAvailable] = useState(false);
  const [legacyPath, setLegacyPath] = useState('');
  const [importingLegacy, setImportingLegacy] = useState(false);

  const [search, setSearch] = useState('');
  const [localCheckedShopIds, setLocalCheckedShopIds] = useState<Set<number>>(() => new Set());
  const effectiveCheckedShopIds = checkedShopIdsProp ?? localCheckedShopIds;
  const updateCheckedShopIds = onCheckedShopIdsChange ?? setLocalCheckedShopIds;

  const [workbookPath, setWorkbookPath] = useState('');
  const [exportDirectory, setExportDirectory] = useState('');
  const [sizeChartImagePath, setSizeChartImagePath] = useState('');
  const [skipMissingHubImages, setSkipMissingHubImages] = useState(false);
  const [sheetMode, setSheetMode] = useState<PmSharedSheetMode>('match');
  const [sharedSheet, setSharedSheet] = useState('');
  const [fromRow, setFromRow] = useState('0');
  const [toRow, setToRow] = useState('0');
  const [stockPerVariation, setStockPerVariation] = useState('3369');
  const [dropOutOfStock, setDropOutOfStock] = useState(false);
  const [allowDuplicateLinks, setAllowDuplicateLinks] = useState(false);

  const [categoryName, setCategoryName] = useState<string>(SHOPEE_UPLOAD_CATEGORIES[0] ?? '');
  const [publishDraftsAfterUpload, setPublishDraftsAfterUpload] = useState(true);
  const [syncAfterPublish, setSyncAfterPublish] = useState(true);
  const [pushToHubAfterSync, setPushToHubAfterSync] = useState(false);
  const [restMinSeconds, setRestMinSeconds] = useState('180');
  const [restMaxSeconds, setRestMaxSeconds] = useState('300');

  const [workbookSheets, setWorkbookSheets] = useState<string[]>([]);
  const [workbookReloadNonce, setWorkbookReloadNonce] = useState(0);
  const [loadingSheets, setLoadingSheets] = useState(false);
  const [sheetsError, setSheetsError] = useState<string | null>(null);

  const [status, setStatus] = useState<PmAutoUploadRunStatusDto>(IDLE_STATUS);
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [savingExportedId, setSavingExportedId] = useState<number | null>(null);
  const [notice, setNotice] = useState<{ level: 'ok' | 'warn'; text: string } | null>(null);

  const hydratedSettingsRef = useRef(false);
  const lastSavedSettingsRef = useRef<PmExportSettingsDto | null>(null);
  const categoryDirtyRef = useRef(false);
  const configSectionRef = useRef<HTMLElement | null>(null);
  const didInitialAutoCheckRef = useRef(false);
  const prevRunningRef = useRef(false);
  const startingRef = useRef(false);
  const preStartRunIdRef = useRef<string | null>(null);
  const sheetsReqRef = useRef(0);
  const lastWorkbookReloadNonceRef = useRef(0);
  const prevTabActiveRef = useRef<boolean>(Boolean(isTabActive));

  const applySettingsToLocalState = useCallback((next: PmExportSettingsDto) => {
    setSettings(next);
    setWorkbookPath(next.sharedWorkbookPath ?? '');
    setExportDirectory(next.exportDirectory ?? '');
    setSizeChartImagePath(next.sizeChartImagePath ?? '');
    setSkipMissingHubImages(Boolean(next.skipMissingHubImages));
    setSheetMode(next.sharedSheetMode ?? 'match');
    setSharedSheet(next.sharedSheet ?? '');
    setFromRow(String(next.sharedFromRow ?? 0));
    setToRow(String(next.sharedToRow ?? 0));
    setDropOutOfStock(Boolean(next.dropOutOfStock));
    setAllowDuplicateLinks(Boolean(next.allowDuplicateLinks));
    if (next.autoUploadCategory?.trim()) {
      setCategoryName(next.autoUploadCategory.trim());
    }
  }, []);

  const buildSettingsSnapshot = useCallback(
    (overrides?: Partial<PmExportSettingsDto>): PmExportSettingsDto => {
      const base: PmExportSettingsDto = {
        ...settings,
        sharedWorkbookPath: sanitizeLocalFilePath(workbookPath),
        exportDirectory: exportDirectory.trim(),
        sizeChartImagePath: sizeChartImagePath.trim(),
        skipMissingHubImages,
        sharedSheetMode: sheetMode,
        sharedSheet: sharedSheet.trim(),
        sharedFromRow: toIntOrFallback(fromRow, 0, 0),
        sharedToRow: toIntOrFallback(toRow, 0, 0),
        dropOutOfStock,
        allowDuplicateLinks,
        autoUploadCategory: categoryName.trim()
      };
      return overrides ? { ...base, ...overrides } : base;
    },
    [
      settings,
      workbookPath,
      exportDirectory,
      sizeChartImagePath,
      skipMissingHubImages,
      sheetMode,
      sharedSheet,
      fromRow,
      toRow,
      dropOutOfStock,
      allowDuplicateLinks,
      categoryName
    ]
  );

  const saveSettingsNow = useCallback(
    async (
      nextSettings: PmExportSettingsDto,
      opts?: { syncInputs?: boolean }
    ): Promise<PmExportSettingsDto | null> => {
      try {
        const res = await api.productMan.saveExportSettings(nextSettings);
        lastSavedSettingsRef.current = res.settings;
        if (opts?.syncInputs) {
          applySettingsToLocalState(res.settings);
        } else {
          setSettings(res.settings);
        }
        onSettingsUpdated(res.settings);
        return res.settings;
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
        return null;
      }
    },
    [api, applySettingsToLocalState, onError, onSettingsUpdated]
  );

  const loadConfig = useCallback(
    async (silent = false) => {
      if (!silent) setLoadingConfig(true);
      try {
        const [bundle, hub] = await Promise.all([
          api.productMan.getExportConfig(),
          api.hub.getConfig().catch(() => null)
        ]);
        setAllShops(bundle.shops);
        setShopsHydrated(true);
        setLegacyAvailable(bundle.legacyConfigAvailable);
        setLegacyPath(bundle.legacyConfigPath);
        if (hub) setHubConfig(hub);

        if (!hydratedSettingsRef.current) {
          hydratedSettingsRef.current = true;
          lastSavedSettingsRef.current = bundle.settings;
          applySettingsToLocalState(bundle.settings);
          onSettingsUpdated(bundle.settings);
        }
        if (!silent) onError(null);
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!silent) setLoadingConfig(false);
      }
    },
    [api, applySettingsToLocalState, onError, onSettingsUpdated]
  );

  // Sync from sharedSettings when another subtab updates settings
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

  // Debounce auto-save (400ms) when user edits text/number/checkbox/category fields
  useEffect(() => {
    if (!hydratedSettingsRef.current) return;
    const fromVal = toIntOrFallback(fromRow, 0, 0);
    const toVal = toIntOrFallback(toRow, 0, 0);
    if (toVal > 0 && fromVal > 0 && toVal < fromVal) return;

    const candidate = buildSettingsSnapshot({
      autoUploadCategory: categoryDirtyRef.current
        ? categoryName.trim()
        : (lastSavedSettingsRef.current?.autoUploadCategory ?? '')
    });
    if (
      lastSavedSettingsRef.current &&
      areExportSettingsEqual(candidate, lastSavedSettingsRef.current)
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      void saveSettingsNow(candidate, { syncInputs: false });
    }, 400);
    return () => {
      window.clearTimeout(timer);
    };
  }, [buildSettingsSnapshot, categoryName, fromRow, saveSettingsNow, toRow]);

  const loadHubShopNames = useCallback(async () => {
    try {
      const list = await api.productMan.listHubShops();
      const map = new Map<number, string>();
      for (const s of list) {
        if (s.shopId > 0 && s.name?.trim()) {
          map.set(s.shopId, s.name.trim());
        }
      }
      setHubShopNames(map);
    } catch {
      // Hub có thể chưa cấu hình
    }
  }, [api]);

  useEffect(() => {
    void loadConfig(false);
    void loadHubShopNames();
    void api.productMan
      .getAutoUploadStatus()
      .then((s) => {
        setStatus(s);
        prevRunningRef.current = s.running;
      })
      .catch(() => undefined);
  }, [api, loadConfig, loadHubShopNames]);

  // Refresh shop list silently when profiles change or shops are discovered/deleted
  useEffect(() => {
    if (!profilesVersion) return;
    void loadConfig(true);
  }, [profilesVersion, loadConfig]);

  useEffect(() => {
    const offShops = api.events.onShopsChanged(() => {
      void loadConfig(true);
    });
    return () => {
      offShops();
    };
  }, [api, loadConfig]);

  // Reset trạng thái stopping khi luồng đã dừng hẳn
  useEffect(() => {
    if (!starting && !status.running) {
      setStopping(false);
    }
  }, [starting, status.running]);

  // Poll trạng thái Auto Upload mỗi 500ms khi đang khởi chạy hoặc đang chạy
  useEffect(() => {
    if (!starting && !status.running) return;
    const timer = window.setInterval(() => {
      void api.productMan
        .getAutoUploadStatus()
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
            void loadConfig(true);
          }
          prevRunningRef.current = next.running;
        })
        .catch(() => undefined);
    }, 500);
    return () => {
      window.clearInterval(timer);
    };
  }, [api, loadConfig, starting, status.running]);

  // Tải danh sách sheet khi đường dẫn file Excel nguồn thay đổi hoặc khi bấm Đọc lại
  useEffect(() => {
    const trimmed = sanitizeLocalFilePath(workbookPath);
    const reqId = ++sheetsReqRef.current;
    const isManualReload = workbookReloadNonce !== lastWorkbookReloadNonceRef.current;
    lastWorkbookReloadNonceRef.current = workbookReloadNonce;
    if (!trimmed) {
      setWorkbookSheets([]);
      setSheetsError(null);
      setLoadingSheets(false);
      return;
    }
    let cancelled = false;
    setLoadingSheets(true);
    setSheetsError(null);
    const run = () => {
      void api.productMan
        .listWorkbookSheets(trimmed)
        .then((list) => {
          if (cancelled || sheetsReqRef.current !== reqId) return;
          setWorkbookSheets(list);
          setSheetsError(null);
          if (list.length > 0) {
            setSharedSheet((prev) => (prev && list.includes(prev) ? prev : list[0]));
          }
        })
        .catch((err) => {
          if (cancelled || sheetsReqRef.current !== reqId) return;
          setWorkbookSheets([]);
          setSheetsError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          if (!cancelled && sheetsReqRef.current === reqId) setLoadingSheets(false);
        });
    };
    if (isManualReload) {
      run();
      return () => {
        cancelled = true;
      };
    }
    const timer = window.setTimeout(run, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [api, workbookPath, workbookReloadNonce]);

  // Tự thử đọc lại khi chuyển tab quay lại Upload nhiều shop nếu lần trước lỗi hoặc chưa có sheet
  useEffect(() => {
    const wasActive = prevTabActiveRef.current;
    const nowActive = Boolean(isTabActive);
    prevTabActiveRef.current = nowActive;
    if (
      !wasActive &&
      nowActive &&
      !loadingSheets &&
      (Boolean(sheetsError) || workbookSheets.length === 0) &&
      Boolean(sanitizeLocalFilePath(workbookPath))
    ) {
      setWorkbookReloadNonce((n) => n + 1);
    }
  }, [isTabActive, loadingSheets, sheetsError, workbookSheets.length, workbookPath]);

  // Tự thử đọc lại khi quay lại cửa sổ nếu lần trước lỗi đọc file Excel nguồn
  useEffect(() => {
    if (!sheetsError || !sanitizeLocalFilePath(workbookPath)) return;
    const handleFocus = () => {
      setWorkbookReloadNonce((n) => n + 1);
    };
    window.addEventListener('focus', handleFocus);
    return () => {
      window.removeEventListener('focus', handleFocus);
    };
  }, [sheetsError, workbookPath]);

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
    return allShops.filter((s) => s.profileId === selectedProfile.id);
  }, [allShops, selectedProfile]);

  // Report per-profile shop pool for global sidebar checkboxes
  const poolByProfile = useMemo(() => {
    const map = new Map<number, PmProfileShopPool>();
    const rawByProfile = new Map<number, PmExportShopDto[]>();
    for (const s of allShops) {
      const list = rawByProfile.get(s.profileId);
      if (list) list.push(s);
      else rawByProfile.set(s.profileId, [s]);
    }
    for (const [pid, list] of rawByProfile.entries()) {
      const allIds = list.map((s) => s.discoveredShopId);
      const notExportedIds = list.filter((s) => !s.isExcelExported).map((s) => s.discoveredShopId);
      map.set(pid, {
        allIds,
        defaultIds: notExportedIds.length > 0 ? notExportedIds : allIds
      });
    }
    return map;
  }, [allShops]);

  useEffect(() => {
    onPoolByProfileChange?.(poolByProfile);
  }, [onPoolByProfileChange, poolByProfile]);

  // Tự tick các shop chưa export của acc đầu tiên CHỈ 1 lần khi hydrate; đổi acc không ghi đè tick đa acc
  useEffect(() => {
    if (!shopsHydrated) return;
    if (!didInitialAutoCheckRef.current && selectedProfile) {
      didInitialAutoCheckRef.current = true;
      if (effectiveCheckedShopIds.size === 0) {
        const defaults = profileShops
          .filter((s) => !s.isExcelExported)
          .map((s) => s.discoveredShopId);
        if (defaults.length > 0) {
          updateCheckedShopIds(new Set(defaults));
        }
      }
      return;
    }
    if (!onCheckedShopIdsChange) {
      const validIds = new Set(allShops.map((s) => s.discoveredShopId));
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
  }, [
    allShops,
    effectiveCheckedShopIds.size,
    onCheckedShopIdsChange,
    profileShops,
    selectedProfile,
    shopsHydrated,
    updateCheckedShopIds
  ]);

  const filteredShops = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return profileShops;
    return profileShops.filter((s) => {
      const hay = [
        s.shopName ?? '',
        s.shopLogin ?? '',
        s.rowKey,
        s.shopId ? String(s.shopId) : '',
        s.manualSheet ?? ''
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [profileShops, search]);

  const effectiveMatchByShopId = useMemo(() => {
    const map = new Map<number, EffectiveSheetMatch>();
    for (const s of allShops) {
      const hubName = s.shopId ? hubShopNames.get(s.shopId) ?? null : null;
      map.set(s.discoveredShopId, resolveEffectiveSheetMatch(workbookSheets, s, hubName));
    }
    return map;
  }, [allShops, hubShopNames, workbookSheets]);

  const progressByShopId = useMemo(() => {
    const map = new Map<number, PmAutoUploadShopProgressDto>();
    for (const p of status.shops) {
      map.set(p.discoveredShopId, p);
    }
    return map;
  }, [status.shops]);

  const missingPrereqs = useMemo(() => {
    const items: string[] = [];
    if (!exportDirectory.trim()) {
      items.push('Thư mục xuất file (.xlsx)');
    }
    if (!sizeChartImagePath.trim()) {
      items.push('Ảnh bảng size dùng chung');
    }
    if (!hubConfig || !hubConfig.baseUrl?.trim() || !hubConfig.hasToken) {
      items.push('Cấu hình Hub (URL & API token)');
    }
    return items;
  }, [exportDirectory, hubConfig, sizeChartImagePath]);

  const selectedProfileJobs = useMemo<PmAutoUploadProfileJobInput[]>(() => {
    const byProfile = new Map<number, PmExportShopDto[]>();
    for (const s of allShops) {
      if (!effectiveCheckedShopIds.has(s.discoveredShopId)) continue;
      const list = byProfile.get(s.profileId);
      if (list) list.push(s);
      else byProfile.set(s.profileId, [s]);
    }
    const jobs: PmAutoUploadProfileJobInput[] = [];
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
        targets: list.map((s) => {
          const matched = effectiveMatchByShopId.get(s.discoveredShopId)?.effectiveSheet ?? '';
          const resolvedSheet = sheetMode === 'single' ? sharedSheet.trim() : matched;
          return {
            profileId: pid,
            profileName: pName,
            discoveredShopId: s.discoveredShopId,
            rowKey: s.rowKey,
            label: shopDisplayName(s),
            sheet: resolvedSheet
          };
        })
      });
    }
    return jobs;
  }, [
    allShops,
    effectiveCheckedShopIds,
    effectiveMatchByShopId,
    profileNameById,
    sharedSheet,
    sheetMode,
    sortedProfiles
  ]);

  const selectedTargets = useMemo(
    () => selectedProfileJobs.flatMap((j) => j.targets),
    [selectedProfileJobs]
  );

  const profileCheckedCount = useMemo(() => {
    let count = 0;
    for (const s of profileShops) {
      if (effectiveCheckedShopIds.has(s.discoveredShopId)) count += 1;
    }
    return count;
  }, [effectiveCheckedShopIds, profileShops]);

  const showGlobalSelectionBadge =
    selectedProfileJobs.length > 1 || selectedTargets.length > profileCheckedCount;

  const missingSheetCount = useMemo(() => {
    if (sheetMode === 'single') {
      return sharedSheet.trim() ? 0 : selectedTargets.length;
    }
    return selectedTargets.filter((t) => !t.sheet.trim()).length;
  }, [selectedTargets, sharedSheet, sheetMode]);

  const isBusy = starting || status.running;
  const singleSheetValid =
    sharedSheet.trim().length > 0 &&
    (workbookSheets.length === 0 || workbookSheets.includes(sharedSheet.trim()));

  const handleToggleShop = (id: number) => {
    updateCheckedShopIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSelectAll = () => {
    const allProfileIds = profileShops.map((s) => s.discoveredShopId);
    updateCheckedShopIds((prev) =>
      setSingleProfileCheckedShops(
        prev,
        allProfileIds,
        filteredShops.map((s) => s.discoveredShopId)
      )
    );
  };

  const handleUncheckExported = () => {
    updateCheckedShopIds((prev) => {
      const next = new Set(prev);
      for (const s of profileShops) {
        if (s.isExcelExported) next.delete(s.discoveredShopId);
      }
      return next;
    });
  };

  const handleClearSelection = () => {
    const allProfileIds = profileShops.map((s) => s.discoveredShopId);
    updateCheckedShopIds((prev) => setSingleProfileCheckedShops(prev, allProfileIds, []));
  };

  const handleToggleExportedPill = async (shop: PmExportShopDto) => {
    setSavingExportedId(shop.discoveredShopId);
    try {
      const nextVal = !shop.isExcelExported;
      const res = await api.productMan.saveShopExportConfig({
        discoveredShopId: shop.discoveredShopId,
        stockPerVariation: shop.stockPerVariation,
        weightGrams: shop.weightGrams,
        lengthCm: shop.lengthCm,
        widthCm: shop.widthCm,
        heightCm: shop.heightCm,
        manualSheet: shop.manualSheet,
        isExcelExported: nextVal
      });
      setAllShops((prev) =>
        prev.map((s) => (s.discoveredShopId === shop.discoveredShopId ? res.shop : s))
      );
      onError(null);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingExportedId(null);
    }
  };

  const handleSaveManualSheet = async (shop: PmExportShopDto, selectedValue: string) => {
    const eff = effectiveMatchByShopId.get(shop.discoveredShopId);
    const nextManual = computeManualSheetToSave(selectedValue, eff?.autoSheet ?? null);
    if (nextManual === (shop.manualSheet ?? '').trim()) return;
    try {
      const res = await api.productMan.saveShopExportConfig({
        discoveredShopId: shop.discoveredShopId,
        stockPerVariation: shop.stockPerVariation,
        weightGrams: shop.weightGrams,
        lengthCm: shop.lengthCm,
        widthCm: shop.widthCm,
        heightCm: shop.heightCm,
        manualSheet: nextManual,
        isExcelExported: shop.isExcelExported
      });
      setAllShops((prev) =>
        prev.map((s) => (s.discoveredShopId === shop.discoveredShopId ? res.shop : s))
      );
      onError(null);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePickWorkbook = async () => {
    try {
      const picked = await api.productMan.pickWorkbook(
        sanitizeLocalFilePath(workbookPath) || undefined
      );
      if (picked) {
        const cleanPicked = sanitizeLocalFilePath(picked);
        setWorkbookPath(cleanPicked);
        setWorkbookReloadNonce((n) => n + 1);
        onError(null);
        await saveSettingsNow(buildSettingsSnapshot({ sharedWorkbookPath: cleanPicked }), {
          syncInputs: false
        });
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePickExportFolder = async () => {
    try {
      const picked = await api.productMan.pickExportFolder(exportDirectory || undefined);
      if (picked) {
        setExportDirectory(picked);
        onError(null);
        await saveSettingsNow(buildSettingsSnapshot({ exportDirectory: picked }), {
          syncInputs: false
        });
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleOpenExportFolder = async () => {
    const dir = exportDirectory.trim();
    if (!dir) return;
    try {
      const res = await api.productMan.openFolder(dir);
      if (!res.ok) onError(res.error || 'Không mở được thư mục xuất.');
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePickSizeChart = async () => {
    try {
      const picked = await api.productMan.pickSizeChart(sizeChartImagePath || undefined);
      if (picked) {
        setSizeChartImagePath(picked);
        onError(null);
        await saveSettingsNow(buildSettingsSnapshot({ sizeChartImagePath: picked }), {
          syncInputs: false
        });
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleImportLegacy = async () => {
    setImportingLegacy(true);
    try {
      const currentSnapshot = buildSettingsSnapshot();
      const res = await api.productMan.importLegacyConfig();
      const bundle = await api.productMan.getExportConfig();
      setAllShops(bundle.shops);
      setShopsHydrated(true);
      setLegacyAvailable(bundle.legacyConfigAvailable);
      setLegacyPath(bundle.legacyConfigPath);
      const merged = mergeImportedSettingsPreservingCurrent(bundle.settings, currentSnapshot);
      if (!areExportSettingsEqual(merged, bundle.settings)) {
        await saveSettingsNow(merged, { syncInputs: true });
      } else {
        lastSavedSettingsRef.current = bundle.settings;
        applySettingsToLocalState(bundle.settings);
        onSettingsUpdated(bundle.settings);
      }
      if (sanitizeLocalFilePath(merged.sharedWorkbookPath)) {
        setWorkbookReloadNonce((n) => n + 1);
      }
      setNotice({ level: 'ok', text: res.message });
      onError(null);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setImportingLegacy(false);
    }
  };

  const handleStartAutoUpload = async () => {
    if (selectedProfileJobs.length === 0) {
      onError('Vui lòng tick ít nhất 1 shop để chạy Auto Upload.');
      return;
    }
    const cleanWorkbookPath = sanitizeLocalFilePath(workbookPath);
    if (!cleanWorkbookPath) {
      onError('Vui lòng chọn file Excel nguồn (.xlsx) trước khi chạy Auto Upload.');
      return;
    }
    if (!exportDirectory.trim()) {
      onError('Vui lòng chọn Thư mục xuất file (.xlsx) trước khi chạy Auto Upload.');
      return;
    }
    if (!sizeChartImagePath.trim()) {
      onError('Vui lòng chọn Ảnh bảng size dùng chung trước khi chạy Auto Upload.');
      return;
    }
    if (!categoryName.trim()) {
      onError('Vui lòng chọn danh mục cấp 1 Shopee để tải bản mẫu.');
      return;
    }
    if (sheetMode === 'single' && !sharedSheet.trim()) {
      onError('Vui lòng chọn 1 sheet dùng chung.');
      return;
    }

    const parsedFrom = toIntOrFallback(fromRow, 0, 0);
    const parsedTo = toIntOrFallback(toRow, 0, 0);
    if (parsedTo > 0 && parsedFrom > 0 && parsedTo < parsedFrom) {
      onError('"Đến dòng" phải lớn hơn hoặc bằng "Từ dòng".');
      return;
    }

    const minSec = toIntOrFallback(restMinSeconds, 180, 0);
    const maxSec = Math.max(minSec, toIntOrFallback(restMaxSeconds, 300, minSec));

    const payload: PmAutoUploadRunInput = {
      profileId: selectedProfileJobs[0].profileId,
      workbookPath: cleanWorkbookPath,
      sheetMode,
      sharedSheet: sharedSheet.trim(),
      fromRow: parsedFrom,
      toRow: parsedTo,
      stockPerVariation: toIntOrFallback(stockPerVariation, 3369, 0),
      dropOutOfStock,
      allowDuplicateLinks,
      categoryName: categoryName.trim(),
      publishDraftsAfterUpload,
      syncAfterPublish,
      pushToHubAfterSync,
      restMinSeconds: minSec,
      restMaxSeconds: maxSec,
      targets: selectedProfileJobs[0].targets,
      profileJobs: selectedProfileJobs
    };

    preStartRunIdRef.current = status.runId ?? null;
    startingRef.current = true;
    setStarting(true);
    setStopping(false);
    setNotice(null);
    onError(null);

    const saved = await saveSettingsNow(
      buildSettingsSnapshot({ autoUploadCategory: payload.categoryName }),
      { syncInputs: false }
    );
    if (!saved) {
      startingRef.current = false;
      setStarting(false);
      return;
    }

    prevRunningRef.current = true;
    setStatus((prev) => ({
      ...prev,
      running: true,
      needsHuman: false,
      profileId: payload.profileId,
      currentAccountIndex: 0,
      totalAccounts: selectedProfileJobs.length,
      currentProfileName: selectedProfileJobs[0].profileName ?? null,
      categoryName: payload.categoryName,
      totalShops: selectedTargets.length,
      currentShopIndex: 0,
      phaseText:
        selectedProfileJobs.length > 1
          ? `Đang khởi chạy Auto Upload tuần tự ${selectedProfileJobs.length} tài khoản (${selectedTargets.length} shop)...`
          : 'Đang khởi chạy Auto Upload...'
    }));

    try {
      const finalStatus = await api.productMan.startAutoUpload(payload);
      setStatus(finalStatus);
      prevRunningRef.current = finalStatus.running;
      await loadConfig(true);
      setNotice({
        level: finalStatus.ok ? 'ok' : 'warn',
        text: finalStatus.message
      });
    } catch (err) {
      prevRunningRef.current = false;
      onError(err instanceof Error ? err.message : String(err));
      setStatus((prev) => ({ ...prev, running: false }));
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  };

  const handleStopAutoUpload = async () => {
    setStopping(true);
    setStatus((prev) => ({
      ...prev,
      phaseText: 'Đang dừng Auto Upload…',
      message: 'Đang dừng Auto Upload…'
    }));
    try {
      await api.productMan.stopAutoUpload();
      setNotice({ level: 'warn', text: 'Đã gửi yêu cầu dừng ngay Auto Upload.' });
    } catch (err) {
      setStopping(false);
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  if (!selectedProfile) {
    return (
      <section className="card empty-profile-card">
        <div className="empty-profile-notice">
          Chọn một tài khoản ở cột bên trái để chạy Upload nhiều shop.
        </div>
      </section>
    );
  }

  return (
    <div className="pm-export-grid">
      {/* Compact header + active account */}
      <section className="card">
        <div className="card-title-row">
          <span className="card-title">Upload nhiều shop (Auto Upload M3)</span>
          <div className="row" style={{ alignItems: 'center' }}>
            <span className="badge badge-lane" title={`Tài khoản đang xem: ${selectedProfile.name}`}>
              {selectedProfile.name}
            </span>
            <button
              type="button"
              className="btn btn-xs"
              disabled={loadingConfig || isBusy}
              onClick={() => {
                void loadConfig(false);
                void loadHubShopNames();
                setWorkbookReloadNonce((n) => n + 1);
              }}
            >
              {loadingConfig ? 'Đang tải…' : 'Làm mới'}
            </button>
          </div>
        </div>

        {isBusy && (
          <div
            className={`progress-banner ${status.needsHuman ? 'human' : ''}`}
            style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}
          >
            <span>
              ⏳ {status.phaseText || status.message || 'Đang chạy Auto Upload…'}
              {status.totalShops > 0 ? ` (${status.currentShopIndex}/${status.totalShops})` : ''}
            </span>
            <button
              type="button"
              className="btn btn-xs btn-stop-now"
              disabled={stopping}
              onClick={() => void handleStopAutoUpload()}
            >
              {stopping ? 'Đang dừng…' : '⏹ Dừng ngay'}
            </button>
          </div>
        )}

        {missingPrereqs.length > 0 && (
          <div className="pm-warning-box">
            <strong>Thiếu cấu hình trước khi chạy Auto Upload:</strong>
            <ul>
              {missingPrereqs.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
            <div className="row-wrap" style={{ marginTop: 4 }}>
              {legacyAvailable && (
                <button
                  type="button"
                  className="btn btn-xs"
                  disabled={isBusy || importingLegacy}
                  title={legacyPath || 'Nhập cấu hình từ Shopee Tools cũ'}
                  onClick={() => void handleImportLegacy()}
                >
                  {importingLegacy ? 'Đang nhập…' : 'Nhập từ Shopee Tools cũ'}
                </button>
              )}
              <button
                type="button"
                className="btn btn-xs btn-primary"
                onClick={() =>
                  configSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                }
              >
                Đi tới mục Cấu hình xuất
              </button>
              <button type="button" className="btn btn-xs" onClick={onOpenSettings}>
                Mở tab Cấu hình
              </button>
            </div>
          </div>
        )}

        {selectedProfile.loginType === 'direct' && (
          <div className="progress-banner" style={{ fontSize: 11 }}>
            Acc <strong>{selectedProfile.name}</strong> đang dùng đăng nhập trực tiếp (`direct`).
            Hãy đảm bảo tab Seller Centre của shop đã mở và đăng nhập sẵn trước khi chạy Auto Upload.
          </div>
        )}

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
      </section>

      {/* 1. Shop checklist card */}
      <section className="card">
        <div className="card-title-row">
          <span className="card-title">
            1. Danh sách shop ({profileCheckedCount}/{profileShops.length} đã tick)
            {showGlobalSelectionBadge
              ? ` · Tổng ${selectedProfileJobs.length} acc: ${selectedTargets.length} shop`
              : ''}
          </span>
          {missingSheetCount > 0 && workbookSheets.length > 0 && (
            <span className="pm-sheet-miss pm-sheet-miss-badge">
              {missingSheetCount} shop thiếu sheet
            </span>
          )}
        </div>

        <div className="row-wrap" style={{ alignItems: 'center' }}>
          <input
            className="input"
            style={{ flex: 1, minWidth: 150 }}
            placeholder="Tìm shop, login, #shopId…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <button type="button" className="btn btn-xs" disabled={isBusy} onClick={handleSelectAll}>
            Chọn hết
          </button>
          <button
            type="button"
            className="btn btn-xs"
            disabled={isBusy}
            onClick={handleUncheckExported}
          >
            Bỏ tick đã export
          </button>
          <button
            type="button"
            className="btn btn-xs"
            disabled={isBusy}
            onClick={handleClearSelection}
          >
            Bỏ chọn hết
          </button>
        </div>

        <div className="shop-list-wrap" style={{ maxHeight: 260 }}>
          <table className="shop-table">
            <thead>
              <tr>
                <th style={{ width: 28 }}></th>
                <th>Shop</th>
                <th>Sheet khớp</th>
                <th>Trạng thái export</th>
                <th>Tiến độ</th>
              </tr>
            </thead>
            <tbody>
              {filteredShops.length === 0 ? (
                <tr>
                  <td colSpan={5} className="muted" style={{ textAlign: 'center', padding: 12 }}>
                    {profileShops.length === 0
                      ? 'Acc này chưa có shop nào — hãy đọc danh sách shop ở tab Đồng bộ trước.'
                      : 'Không có shop nào khớp từ khoá tìm kiếm.'}
                  </td>
                </tr>
              ) : (
                filteredShops.map((shop) => {
                  const checked = effectiveCheckedShopIds.has(shop.discoveredShopId);
                  const eff = effectiveMatchByShopId.get(shop.discoveredShopId);
                  const selectedSheet = eff?.effectiveSheet ?? '';
                  const prog = progressByShopId.get(shop.discoveredShopId);
                  const rowStatus: PmAutoUploadShopStatus = prog?.status ?? 'pending';

                  return (
                    <tr
                      key={shop.discoveredShopId}
                      className={`pm-upload-shop-row ${prog ? `is-${prog.status}` : ''}`}
                    >
                      <td>
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={isBusy}
                          onChange={() => handleToggleShop(shop.discoveredShopId)}
                        />
                      </td>
                      <td>
                        <div style={{ fontWeight: 600 }}>{shopDisplayName(shop)}</div>
                        <div className="muted mono">
                          {shop.shopId ? `#${shop.shopId}` : shop.rowKey}
                        </div>
                      </td>
                      <td>
                        {sheetMode === 'single' ? (
                          <span
                            className={
                              singleSheetValid ? 'pm-sheet-ok' : 'pm-sheet-miss pm-sheet-miss-badge'
                            }
                          >
                            {singleSheetValid ? sharedSheet.trim() : 'Chọn sheet'}
                          </span>
                        ) : (
                          <select
                            className={`select pm-sheet-select ${selectedSheet ? 'matched' : 'unmatched'}`}
                            aria-label={`Chọn sheet cho ${shopDisplayName(shop)}`}
                            value={selectedSheet}
                            disabled={isBusy || loadingSheets || workbookSheets.length === 0}
                            onChange={(e) => void handleSaveManualSheet(shop, e.target.value)}
                          >
                            <option value="" disabled={Boolean(eff?.autoSheet)}>
                              Chọn sheet
                            </option>
                            {workbookSheets.map((sn) => (
                              <option key={sn} value={sn}>
                                {sn}
                              </option>
                            ))}
                          </select>
                        )}
                      </td>
                      <td>
                        <button
                          type="button"
                          className={`pm-exported-pill ${shop.isExcelExported ? 'done' : ''}`}
                          disabled={savingExportedId === shop.discoveredShopId || isBusy}
                          title="Bấm để bật/tắt dấu Đã export xlsx"
                          onClick={() => void handleToggleExportedPill(shop)}
                        >
                          {shop.isExcelExported ? 'Đã export xlsx' : 'Chưa export'}
                        </button>
                      </td>
                      <td>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                          <span className={`pm-upload-status-pill ${rowStatus}`}>
                            {statusPillLabel(rowStatus)}
                          </span>
                          {prog?.stepLabel && (
                            <span className="muted" style={{ fontSize: 10 }}>
                              {prog.stepLabel}
                            </span>
                          )}
                          {prog?.summary && (
                            <span
                              className="muted"
                              style={{ fontSize: 10, maxWidth: 220, wordBreak: 'break-word' }}
                            >
                              {prog.summary}
                            </span>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* 2. Source Excel & Export Config card */}
      <section className="card" ref={configSectionRef}>
        <div className="card-title-row" style={{ flexWrap: 'wrap' }}>
          <span className="card-title">2. File Excel nguồn &amp; Cấu hình xuất file</span>
          <div className="row-wrap" style={{ alignItems: 'center' }}>
            {legacyAvailable && (
              <button
                type="button"
                className="btn btn-xs"
                disabled={isBusy || importingLegacy}
                title={legacyPath || 'Nhập cấu hình từ Shopee Tools cũ'}
                onClick={() => void handleImportLegacy()}
              >
                {importingLegacy ? 'Đang nhập…' : 'Nhập từ Shopee Tools cũ'}
              </button>
            )}
            <button type="button" className="btn btn-xs btn-ghost" onClick={onOpenSettings}>
              Mở tab Cấu hình →
            </button>
          </div>
        </div>

        <div className="field">
          <span className="field-label">File Excel nguồn (.xlsx)</span>
          <div className="row">
            <input
              className="input mono"
              style={{ flex: 1 }}
              value={workbookPath}
              disabled={isBusy}
              placeholder="Chọn file Excel nguồn (.xlsx)..."
              onChange={(e) => setWorkbookPath(e.target.value)}
            />
            <button
              type="button"
              className="btn"
              disabled={isBusy}
              onClick={() => void handlePickWorkbook()}
            >
              Chọn…
            </button>
            <button
              type="button"
              className="btn"
              disabled={isBusy || loadingSheets || !sanitizeLocalFilePath(workbookPath)}
              onClick={() => setWorkbookReloadNonce((n) => n + 1)}
            >
              {loadingSheets ? 'Đang đọc…' : 'Đọc lại'}
            </button>
          </div>
          {loadingSheets && <span className="muted">Đang đọc danh sách sheet…</span>}
          {sheetsError && <span className="pm-sheet-miss">Lỗi đọc sheet: {sheetsError}</span>}
          {!loadingSheets && !sheetsError && workbookSheets.length > 0 && (
            <span className="muted">Tìm thấy {workbookSheets.length} sheet.</span>
          )}
        </div>

        <div className="field">
          <span className="field-label">Thư mục xuất file (.xlsx)</span>
          <div className="row">
            <input
              className="input mono"
              style={{ flex: 1 }}
              value={exportDirectory}
              disabled={isBusy}
              placeholder="Chọn thư mục lưu file xlsx..."
              onChange={(e) => setExportDirectory(e.target.value)}
            />
            <button
              type="button"
              className="btn"
              disabled={isBusy}
              onClick={() => void handlePickExportFolder()}
            >
              Chọn…
            </button>
            {exportDirectory.trim() && (
              <button
                type="button"
                className="btn"
                onClick={() => void handleOpenExportFolder()}
              >
                Mở
              </button>
            )}
          </div>
        </div>

        <div className="field">
          <span className="field-label">Ảnh bảng size dùng chung</span>
          <div className="row">
            <input
              className="input mono"
              style={{ flex: 1 }}
              value={sizeChartImagePath}
              disabled={isBusy}
              placeholder="Đường dẫn ảnh (.jpg / .png)..."
              onChange={(e) => setSizeChartImagePath(e.target.value)}
            />
            <button
              type="button"
              className="btn"
              disabled={isBusy}
              onClick={() => void handlePickSizeChart()}
            >
              Chọn…
            </button>
          </div>
        </div>

        <div className="field">
          <span className="field-label">Ảnh chưa có trên Hub</span>
          <div className="row-wrap" style={{ gap: 14 }}>
            <label className="checkbox-row">
              <input
                type="radio"
                name="pmUploadMissingHubImages"
                checked={!skipMissingHubImages}
                disabled={isBusy}
                onChange={() => {
                  setSkipMissingHubImages(false);
                  void saveSettingsNow(buildSettingsSnapshot({ skipMissingHubImages: false }), {
                    syncInputs: false
                  });
                }}
              />
              <span>Tải từ CDN</span>
            </label>
            <label className="checkbox-row">
              <input
                type="radio"
                name="pmUploadMissingHubImages"
                checked={skipMissingHubImages}
                disabled={isBusy}
                onChange={() => {
                  setSkipMissingHubImages(true);
                  void saveSettingsNow(buildSettingsSnapshot({ skipMissingHubImages: true }), {
                    syncInputs: false
                  });
                }}
              />
              <span>Bỏ SP</span>
            </label>
          </div>
        </div>

        <div className="row-wrap" style={{ alignItems: 'center', gap: 14 }}>
          <label className="checkbox-row">
            <input
              type="radio"
              name="pmUploadSheetMode"
              checked={sheetMode === 'match'}
              disabled={isBusy}
              onChange={() => setSheetMode('match')}
            />
            <span>Tự khớp sheet theo tên shop</span>
          </label>
          <label className="checkbox-row">
            <input
              type="radio"
              name="pmUploadSheetMode"
              checked={sheetMode === 'single'}
              disabled={isBusy}
              onChange={() => setSheetMode('single')}
            />
            <span>Dùng chung 1 sheet</span>
          </label>
        </div>

        <div className="field">
          <span className="field-label">
            {sheetMode === 'single' ? 'Sheet dùng chung' : 'Sheet tham khảo / ghi đè'}
          </span>
          {workbookSheets.length > 0 ? (
            <select
              className={`select ${sheetMode === 'single' && !singleSheetValid ? 'is-unmatched' : ''}`}
              value={sharedSheet}
              disabled={isBusy || sheetMode !== 'single'}
              onChange={(e) => setSharedSheet(e.target.value)}
            >
              {workbookSheets.map((sn) => (
                <option key={sn} value={sn}>
                  {sn}
                </option>
              ))}
            </select>
          ) : (
            <input
              className={`input ${sheetMode === 'single' && !singleSheetValid ? 'is-unmatched' : ''}`}
              value={sharedSheet}
              disabled={isBusy || sheetMode !== 'single'}
              placeholder="Tên sheet dùng chung..."
              onChange={(e) => setSharedSheet(e.target.value)}
            />
          )}
        </div>

        <div className="pm-inline-form">
          <label className="field">
            <span className="field-label">Từ dòng</span>
            <input
              className="input mono"
              type="number"
              min={0}
              value={fromRow}
              disabled={isBusy}
              onChange={(e) => setFromRow(e.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-label">Đến dòng (0 = hết)</span>
            <input
              className="input mono"
              type="number"
              min={0}
              value={toRow}
              disabled={isBusy}
              onChange={(e) => setToRow(e.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-label">Tồn kho mỗi phân loại</span>
            <input
              className="input mono"
              type="number"
              min={0}
              value={stockPerVariation}
              disabled={isBusy}
              onChange={(e) => setStockPerVariation(e.target.value)}
            />
          </label>
        </div>

        <div className="row-wrap" style={{ gap: 14 }}>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={dropOutOfStock}
              disabled={isBusy}
              onChange={(e) => setDropOutOfStock(e.target.checked)}
            />
            <span>Bỏ SP / phân loại hết hàng</span>
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={allowDuplicateLinks}
              disabled={isBusy}
              onChange={(e) => setAllowDuplicateLinks(e.target.checked)}
            />
            <span>Xuất dòng trùng link</span>
          </label>
        </div>
      </section>

      {/* 3. Shopee L1 Category & Flow Options card */}
      <section className="card">
        <div className="card-title-row">
          <span className="card-title">3. Danh mục cấp 1 Shopee & Tuỳ chọn luồng</span>
        </div>

        <label className="field">
          <span className="field-label">Danh mục cấp 1 (tải Bản mẫu nâng cao)</span>
          <select
            className="select"
            value={categoryName}
            disabled={isBusy}
            onChange={(e) => {
              categoryDirtyRef.current = true;
              setCategoryName(e.target.value);
            }}
          >
            {SHOPEE_UPLOAD_CATEGORIES.map((cat) => (
              <option key={cat} value={cat}>
                {cat}
              </option>
            ))}
          </select>
        </label>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={publishDraftsAfterUpload}
              disabled={isBusy}
              onChange={(e) => setPublishDraftsAfterUpload(e.target.checked)}
            />
            <span>Tự động Hiển thị bản nháp sau khi upload</span>
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={syncAfterPublish}
              disabled={isBusy}
              onChange={(e) => setSyncAfterPublish(e.target.checked)}
            />
            <span>Tự đồng bộ lại SP sau khi hiển thị</span>
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={pushToHubAfterSync}
              disabled={isBusy || !syncAfterPublish}
              onChange={(e) => setPushToHubAfterSync(e.target.checked)}
            />
            <span>Đẩy lên Hub</span>
          </label>
        </div>

        <div className="field">
          <span className="field-label">Thời gian nghỉ giữa các shop (giây)</span>
          <div className="pm-rest-inputs">
            <span className="muted">Từ</span>
            <input
              className="input mono"
              type="number"
              min={0}
              aria-label="Nghỉ tối thiểu (giây)"
              value={restMinSeconds}
              disabled={isBusy}
              onChange={(e) => setRestMinSeconds(e.target.value)}
            />
            <span className="muted">đến</span>
            <input
              className="input mono"
              type="number"
              min={0}
              aria-label="Nghỉ tối đa (giây)"
              value={restMaxSeconds}
              disabled={isBusy}
              onChange={(e) => setRestMaxSeconds(e.target.value)}
            />
            <span className="muted">giây</span>
          </div>
        </div>
      </section>

      {/* 4. Action footer & live status */}
      <section className="card">
        <div className="row-wrap" style={{ alignItems: 'center' }}>
          <button
            type="button"
            className="btn btn-primary"
            disabled={
              isBusy ||
              selectedProfileJobs.length === 0 ||
              !workbookPath.trim() ||
              !categoryName.trim()
            }
            onClick={() => void handleStartAutoUpload()}
          >
            {isBusy
              ? 'Đang chạy Auto Upload…'
              : selectedProfileJobs.length > 1
                ? `Auto Upload (${selectedProfileJobs.length} acc · ${selectedTargets.length} shop)`
                : `Auto Upload (${selectedTargets.length} shop)`}
          </button>
          <button
            type="button"
            className="btn btn-stop-now"
            disabled={!isBusy || stopping}
            onClick={() => void handleStopAutoUpload()}
          >
            {stopping ? 'Đang dừng…' : '⏹ Dừng ngay'}
          </button>
        </div>

        <div className={`progress-banner ${status.needsHuman ? 'human' : ''}`}>
          {status.needsHuman ? '⚠ ' : ''}
          {status.phaseText || status.message || 'Sẵn sàng'}
          {(status.totalAccounts ?? 0) > 1
            ? ` · Acc ${status.currentAccountIndex ?? 0}/${status.totalAccounts}${status.currentProfileName ? ` (${status.currentProfileName})` : ''}`
            : ''}
          {status.totalShops > 0 && status.running
            ? ` (${status.currentShopIndex}/${status.totalShops})`
            : ''}
        </div>

        <div className="row-wrap" style={{ gap: 8 }}>
          <span className="pm-upload-status-pill done">Xong: {status.completedShops}</span>
          <span className="pm-upload-status-pill skipped">Bỏ qua: {status.skippedShops}</span>
          <span className="pm-upload-status-pill failed">Lỗi: {status.failedShops}</span>
        </div>

        {(status.totalAccounts ?? 0) > 1 && status.shops.length > 0 && (
          <div className="shop-list-wrap" style={{ maxHeight: 200 }}>
            <table className="shop-table">
              <thead>
                <tr>
                  <th>Tài khoản / Shop</th>
                  <th>Sheet</th>
                  <th>Trạng thái</th>
                  <th>Tóm tắt</th>
                </tr>
              </thead>
              <tbody>
                {status.shops.map((row) => (
                  <tr
                    key={`${row.profileId ?? 0}-${row.discoveredShopId}-${row.rowKey}`}
                    className={`pm-upload-shop-row is-${row.status}`}
                  >
                    <td>
                      <div style={{ fontWeight: 600 }}>{row.label}</div>
                      <div className="muted" style={{ fontSize: 10 }}>
                        {row.profileName || `#${row.profileId ?? ''}`}
                        {row.stepLabel ? ` · ${row.stepLabel}` : ''}
                      </div>
                    </td>
                    <td className="mono" style={{ fontSize: 11 }}>
                      {row.sheet || '—'}
                    </td>
                    <td>
                      <span className={`pm-upload-status-pill ${row.status}`}>
                        {statusPillLabel(row.status)}
                      </span>
                    </td>
                    <td style={{ fontSize: 11, wordBreak: 'break-word' }}>
                      {row.summary || '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {status.summaryText && <pre className="pm-result-pre">{status.summaryText}</pre>}
      </section>
    </div>
  );
}
