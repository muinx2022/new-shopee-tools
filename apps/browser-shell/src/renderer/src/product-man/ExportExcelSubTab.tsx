import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BrowserProfileDto,
  PmExistingPreviewDto,
  PmExportConfirmKind,
  PmExportJobStatusDto,
  PmExportSettingsDto,
  PmExportShopDto,
  PmStartExportInput,
  PmTemplateInfoDto
} from '@new-shopee-tools/shared-contracts';
import {
  areExportSettingsEqual,
  clearProfileCheckedShopIds,
  computeManualSheetToSave,
  filterExportShopsForProfile,
  mergeImportedSettingsPreservingCurrent,
  resolveEffectiveSheetMatch,
  resolveProfileActiveShopId,
  sanitizeLocalFilePath,
  type EffectiveSheetMatch
} from './export-utils';

interface ExportExcelSubTabProps {
  selectedProfile: BrowserProfileDto | null;
  profilesVersion?: number;
  isTabActive?: boolean;
  sharedSettings: PmExportSettingsDto | null;
  onSettingsUpdated: (next: PmExportSettingsDto) => void;
  onOpenSettings: () => void;
  checkedShopIds?: Set<number>;
  onCheckedShopIdsChange?: React.Dispatch<React.SetStateAction<Set<number>>>;
  onShopsByProfileChange?: (map: Map<number, number[]>) => void;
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

const IDLE_STATUS: PmExportJobStatusDto = {
  jobId: null,
  state: 'idle',
  stepText: '',
  percent: 0,
  statusText: '',
  resultText: '',
  files: [],
  lastExportFolder: null,
  exportedShopIds: [],
  pendingConfirm: null
};

interface ShopDefaultsDraft {
  stockPerVariation: string;
  weightGrams: string;
  lengthCm: string;
  widthCm: string;
  heightCm: string;
}

function toIntOrFallback(raw: string, fallback: number, min = 0): number {
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, parsed);
}

function shortenKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) return '(chưa có)';
  if (trimmed.length <= 20) return trimmed;
  return `${trimmed.slice(0, 10)}…${trimmed.slice(-6)}`;
}

function shopDisplayName(shop: PmExportShopDto): string {
  return shop.shopName?.trim() || shop.shopLogin?.trim() || shop.rowKey;
}

function applyConfirmFlag(input: PmStartExportInput, kind: PmExportConfirmKind): PmStartExportInput {
  switch (kind) {
    case 'templateShopChanged':
      return { ...input, allowTemplateShopChange: true };
    case 'templateShopeeMismatch':
      return { ...input, allowTemplateShopeeShopMismatch: true };
    case 'shopNotReady':
      return { ...input, allowUnsyncedShopee: true };
    case 'hubDuplicateError':
      return { ...input, skipShopeeCheckOnHubError: true };
    case 'ledgerBlocked':
      return { ...input, replaceLedgerBatches: true };
  }
}

export function ExportExcelSubTab({
  selectedProfile,
  profilesVersion,
  isTabActive,
  sharedSettings,
  onSettingsUpdated,
  onOpenSettings,
  checkedShopIds: controlledCheckedShopIds,
  onCheckedShopIdsChange,
  onShopsByProfileChange,
  onError
}: ExportExcelSubTabProps): React.ReactElement {
  const api = window.shopeeApp;

  const [settings, setSettings] = useState<PmExportSettingsDto>(DEFAULT_SETTINGS);
  const [legacyAvailable, setLegacyAvailable] = useState(false);
  const [legacyPath, setLegacyPath] = useState('');
  const [importingLegacy, setImportingLegacy] = useState(false);
  const [shops, setShops] = useState<PmExportShopDto[]>([]);
  const [hubShopNames, setHubShopNames] = useState<Map<number, string>>(() => new Map());
  const [loadingConfig, setLoadingConfig] = useState(false);

  const [search, setSearch] = useState('');
  const [internalCheckedShopIds, setInternalCheckedShopIds] = useState<Set<number>>(() => new Set());
  const checkedShopIds = controlledCheckedShopIds ?? internalCheckedShopIds;
  const setCheckedShopIds = onCheckedShopIdsChange ?? setInternalCheckedShopIds;
  const [activeShopId, setActiveShopId] = useState<number | null>(null);

  const [workbookSheets, setWorkbookSheets] = useState<string[]>([]);
  const [workbookReloadNonce, setWorkbookReloadNonce] = useState(0);
  const [loadingSheets, setLoadingSheets] = useState(false);
  const [sheetsError, setSheetsError] = useState<string | null>(null);

  const [templateInfos, setTemplateInfos] = useState<PmTemplateInfoDto[]>([]);
  const [templatesReloadNonce, setTemplatesReloadNonce] = useState(0);
  const [loadingTemplates, setLoadingTemplates] = useState(false);

  const [shopDraft, setShopDraft] = useState<ShopDefaultsDraft>({
    stockPerVariation: '0',
    weightGrams: '0',
    lengthCm: '0',
    widthCm: '0',
    heightCm: '0'
  });

  const [exportExistingOnShopee, setExportExistingOnShopee] = useState(false);
  const [allowStaleInBulk, setAllowStaleInBulk] = useState(false);
  const [allowUnsyncedInBulk, setAllowUnsyncedInBulk] = useState(false);

  const [status, setStatus] = useState<PmExportJobStatusDto>(IDLE_STATUS);
  const [dismissedConfirmKey, setDismissedConfirmKey] = useState<string | null>(null);
  const [pendingExistingConfirm, setPendingExistingConfirm] = useState<{
    input: PmStartExportInput;
    preview: PmExistingPreviewDto;
  } | null>(null);
  const [confirmResetExported, setConfirmResetExported] = useState(false);

  const [savingSettings, setSavingSettings] = useState(false);
  const [savingShop, setSavingShop] = useState(false);
  const [retryingImages, setRetryingImages] = useState(false);
  const [startingExport, setStartingExport] = useState(false);
  const [notice, setNotice] = useState<{ level: 'ok' | 'warn'; text: string } | null>(null);

  const lastExportInputRef = useRef<PmStartExportInput | null>(null);
  const prevStateRef = useRef<PmExportJobStatusDto['state']>('idle');
  const sheetsReqRef = useRef(0);
  const lastWorkbookReloadNonceRef = useRef(0);
  const prevTabActiveRef = useRef<boolean>(Boolean(isTabActive));
  const templatesReqRef = useRef(0);
  const loadConfigReqRef = useRef(0);
  const nonSilentLoadsRef = useRef(0);
  const hubShopsReqRef = useRef(0);
  const hydratedRef = useRef(false);
  const lastSavedSettingsRef = useRef<PmExportSettingsDto | null>(null);
  const selectedProfileIdRef = useRef<number | null>(selectedProfile?.id ?? null);
  const settingsRef = useRef<PmExportSettingsDto>(settings);
  settingsRef.current = settings;

  useEffect(() => {
    selectedProfileIdRef.current = selectedProfile?.id ?? null;
  }, [selectedProfile?.id]);

  const loadConfig = useCallback(
    async (silent = false) => {
      const reqId = ++loadConfigReqRef.current;
      if (!silent) {
        nonSilentLoadsRef.current += 1;
        setLoadingConfig(true);
      }
      try {
        const bundle = await api.productMan.getExportConfig();
        if (loadConfigReqRef.current !== reqId) return;
        setLegacyAvailable(bundle.legacyConfigAvailable);
        setLegacyPath(bundle.legacyConfigPath);
        const hasUnsaved =
          hydratedRef.current &&
          lastSavedSettingsRef.current !== null &&
          !areExportSettingsEqual(settingsRef.current, lastSavedSettingsRef.current);
        if (!hydratedRef.current || (!silent && !hasUnsaved)) {
          hydratedRef.current = true;
          lastSavedSettingsRef.current = bundle.settings;
          setSettings(bundle.settings);
          onSettingsUpdated(bundle.settings);
        }
        setShops(bundle.shops);
        const preferredProfileId = selectedProfileIdRef.current;
        setActiveShopId((prev) =>
          resolveProfileActiveShopId(
            filterExportShopsForProfile(bundle.shops, preferredProfileId),
            prev
          )
        );
        setCheckedShopIds((prev) => {
          const validIds = new Set(bundle.shops.map((s) => s.discoveredShopId));
          let changed = false;
          const next = new Set<number>();
          for (const id of prev) {
            if (validIds.has(id)) next.add(id);
            else changed = true;
          }
          return changed ? next : prev;
        });
        if (!silent) onError(null);
      } catch (err) {
        if (loadConfigReqRef.current !== reqId) return;
        onError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!silent) {
          nonSilentLoadsRef.current = Math.max(0, nonSilentLoadsRef.current - 1);
          setLoadingConfig(nonSilentLoadsRef.current > 0);
        }
      }
    },
    [api, onError, onSettingsUpdated, setCheckedShopIds]
  );

  // Sync from sharedSettings when another subtab updates settings
  useEffect(() => {
    if (!sharedSettings || !hydratedRef.current) return;
    if (
      lastSavedSettingsRef.current &&
      areExportSettingsEqual(sharedSettings, lastSavedSettingsRef.current)
    ) {
      return;
    }
    lastSavedSettingsRef.current = sharedSettings;
    setSettings(sharedSettings);
  }, [sharedSettings]);

  const persistSettingsSilently = useCallback(
    async (next: PmExportSettingsDto, syncLocal = false) => {
      try {
        const res = await api.productMan.saveExportSettings(next);
        lastSavedSettingsRef.current = res.settings;
        if (syncLocal) {
          setSettings(res.settings);
        }
        onSettingsUpdated(res.settings);
        return res.settings;
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
        return null;
      }
    },
    [api, onError, onSettingsUpdated]
  );

  // Debounce auto-save (400ms) when user edits text/number/checkbox fields
  useEffect(() => {
    if (!hydratedRef.current) return;
    if (
      settings.sharedToRow > 0 &&
      settings.sharedFromRow > 0 &&
      settings.sharedToRow < settings.sharedFromRow
    ) {
      return;
    }
    const candidate: PmExportSettingsDto = {
      ...settings,
      sharedWorkbookPath: sanitizeLocalFilePath(settings.sharedWorkbookPath),
      exportDirectory: settings.exportDirectory.trim(),
      sizeChartImagePath: settings.sizeChartImagePath.trim(),
      sharedSheet: settings.sharedSheet.trim()
    };
    if (
      lastSavedSettingsRef.current &&
      areExportSettingsEqual(candidate, lastSavedSettingsRef.current)
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      void persistSettingsSilently(candidate, false);
    }, 400);
    return () => {
      window.clearTimeout(timer);
    };
  }, [settings, persistSettingsSilently]);

  const loadHubShopNames = useCallback(async () => {
    const reqId = ++hubShopsReqRef.current;
    try {
      const list = await api.productMan.listHubShops();
      if (hubShopsReqRef.current !== reqId) return;
      const map = new Map<number, string>();
      for (const s of list) {
        if (s.shopId > 0 && s.name?.trim()) {
          map.set(s.shopId, s.name.trim());
        }
      }
      setHubShopNames(map);
    } catch {
      // Hub có thể chưa cấu hình — bỏ qua êm để tab Xuất Excel vẫn hoạt động
    }
  }, [api]);

  useEffect(() => {
    void loadConfig(false);
    void loadHubShopNames();
    void api.productMan
      .getExportStatus()
      .then((s) => {
        setStatus(s);
        prevStateRef.current = s.state;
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

  // Tự tải danh sách sheet khi đường dẫn file Excel gốc thay đổi hoặc khi bấm Đọc lại
  useEffect(() => {
    const path = sanitizeLocalFilePath(settings.sharedWorkbookPath);
    const reqId = ++sheetsReqRef.current;
    const isManualReload = workbookReloadNonce !== lastWorkbookReloadNonceRef.current;
    lastWorkbookReloadNonceRef.current = workbookReloadNonce;
    if (!path) {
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
        .listWorkbookSheets(path)
        .then((list) => {
          if (cancelled || sheetsReqRef.current !== reqId) return;
          setWorkbookSheets(list);
          setSheetsError(null);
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
  }, [api, settings.sharedWorkbookPath, workbookReloadNonce]);

  // Tự thử đọc lại khi chuyển tab quay lại Xuất Excel nếu lần trước lỗi hoặc chưa có sheet
  useEffect(() => {
    const wasActive = prevTabActiveRef.current;
    const nowActive = Boolean(isTabActive);
    prevTabActiveRef.current = nowActive;
    if (
      !wasActive &&
      nowActive &&
      !loadingSheets &&
      (Boolean(sheetsError) || workbookSheets.length === 0) &&
      Boolean(sanitizeLocalFilePath(settings.sharedWorkbookPath))
    ) {
      setWorkbookReloadNonce((n) => n + 1);
    }
  }, [isTabActive, loadingSheets, sheetsError, workbookSheets.length, settings.sharedWorkbookPath]);

  // Tự thử đọc lại khi quay lại cửa sổ nếu lần trước lỗi đọc file Excel gốc
  useEffect(() => {
    if (!sheetsError || !sanitizeLocalFilePath(settings.sharedWorkbookPath)) return;
    const handleFocus = () => {
      setWorkbookReloadNonce((n) => n + 1);
    };
    window.addEventListener('focus', handleFocus);
    return () => {
      window.removeEventListener('focus', handleFocus);
    };
  }, [sheetsError, settings.sharedWorkbookPath]);

  // Tự mô tả danh sách file mẫu Mass Upload khi thay đổi
  useEffect(() => {
    const paths = settings.sharedTemplatePaths;
    const reqId = ++templatesReqRef.current;
    if (paths.length === 0) {
      setTemplateInfos([]);
      setLoadingTemplates(false);
      return;
    }
    setLoadingTemplates(true);
    void api.productMan
      .describeTemplates(paths)
      .then((infos) => {
        if (templatesReqRef.current !== reqId) return;
        setTemplateInfos(infos);
      })
      .catch(() => {
        if (templatesReqRef.current !== reqId) return;
        setTemplateInfos(
          paths.map((p) => ({
            path: p,
            fileName: p.split(/[\\/]/).pop() || p,
            info: 'Không đọc được thông tin mẫu.',
            ok: false
          }))
        );
      })
      .finally(() => {
        if (templatesReqRef.current === reqId) setLoadingTemplates(false);
      });
  }, [api, settings.sharedTemplatePaths, templatesReloadNonce]);

  // Poll trạng thái job xuất khi đang chạy (~450ms)
  useEffect(() => {
    if (status.state !== 'running') return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void api.productMan
        .getExportStatus()
        .then((next) => {
          if (cancelled) return;
          const prev = prevStateRef.current;
          prevStateRef.current = next.state;
          setStatus(next);
          if (prev === 'running' && next.state === 'done') {
            void loadConfig(true);
          }
        })
        .catch(() => undefined);
    }, 450);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [api, status.state, loadConfig]);

  const profileShops = useMemo(
    () => filterExportShopsForProfile(shops, selectedProfile?.id),
    [shops, selectedProfile?.id]
  );

  const profileCheckedCount = useMemo(
    () => profileShops.filter((s) => checkedShopIds.has(s.discoveredShopId)).length,
    [profileShops, checkedShopIds]
  );

  useEffect(() => {
    setActiveShopId((prev) => resolveProfileActiveShopId(profileShops, prev));
  }, [profileShops]);

  const activeShop = useMemo(
    () => profileShops.find((s) => s.discoveredShopId === activeShopId) ?? null,
    [profileShops, activeShopId]
  );

  useEffect(() => {
    if (!activeShop) return;
    setShopDraft({
      stockPerVariation: String(activeShop.stockPerVariation),
      weightGrams: String(activeShop.weightGrams),
      lengthCm: String(activeShop.lengthCm),
      widthCm: String(activeShop.widthCm),
      heightCm: String(activeShop.heightCm)
    });
  }, [
    activeShop?.discoveredShopId,
    activeShop?.stockPerVariation,
    activeShop?.weightGrams,
    activeShop?.lengthCm,
    activeShop?.widthCm,
    activeShop?.heightCm
  ]);

  // Report shops grouped by profileId so the global left sidebar can show & toggle Excel shop ticks
  useEffect(() => {
    if (!onShopsByProfileChange) return;
    const map = new Map<number, number[]>();
    for (const s of shops) {
      const list = map.get(s.profileId);
      if (list) list.push(s.discoveredShopId);
      else map.set(s.profileId, [s.discoveredShopId]);
    }
    onShopsByProfileChange(map);
  }, [shops, onShopsByProfileChange]);

  const filteredShops = useMemo(() => {
    const q = search.trim().toLowerCase();
    return profileShops.filter((s) => {
      if (!q) return true;
      return (
        (s.shopName ?? '').toLowerCase().includes(q) ||
        (s.shopLogin ?? '').toLowerCase().includes(q) ||
        s.rowKey.toLowerCase().includes(q) ||
        (s.shopId !== null && String(s.shopId).includes(q))
      );
    });
  }, [profileShops, search]);

  const effectiveMatchByShopId = useMemo(() => {
    const map = new Map<number, EffectiveSheetMatch>();
    for (const s of shops) {
      const hubName = s.shopId ? (hubShopNames.get(s.shopId) ?? null) : null;
      map.set(s.discoveredShopId, resolveEffectiveSheetMatch(workbookSheets, s, hubName));
    }
    return map;
  }, [shops, workbookSheets, hubShopNames]);

  const targetShopIds = useMemo(() => {
    if (checkedShopIds.size > 0) return Array.from(checkedShopIds);
    return activeShop ? [activeShop.discoveredShopId] : [];
  }, [checkedShopIds, activeShop]);

  const isBulkMode = checkedShopIds.size >= 2;
  const isRunning = status.state === 'running';

  const matchedPreviewRows = useMemo(() => {
    const targetSet = new Set(targetShopIds);
    return shops
      .filter((s) => targetSet.has(s.discoveredShopId))
      .map((s) => ({
        shop: s,
        match: effectiveMatchByShopId.get(s.discoveredShopId) ?? {
          effectiveSheet: null,
          autoSheet: null,
          isManualOverride: false
        }
      }));
  }, [shops, targetShopIds, effectiveMatchByShopId]);

  const matchSummary = useMemo(() => {
    if (settings.sharedSheetMode === 'single') {
      const ok =
        settings.sharedSheet.trim().length > 0 &&
        (workbookSheets.length === 0 || workbookSheets.includes(settings.sharedSheet));
      return {
        matched: ok ? targetShopIds.length : 0,
        total: targetShopIds.length
      };
    }
    let matched = 0;
    for (const row of matchedPreviewRows) {
      if (row.match.effectiveSheet) matched++;
    }
    return { matched, total: matchedPreviewRows.length };
  }, [settings.sharedSheetMode, settings.sharedSheet, workbookSheets, targetShopIds.length, matchedPreviewRows]);

  const buildExportInput = useCallback((): PmStartExportInput => {
    return {
      targetShopIds,
      isBulkMode: targetShopIds.length >= 2,
      workbookPath: sanitizeLocalFilePath(settings.sharedWorkbookPath),
      sheetMode: settings.sharedSheetMode,
      sharedSheet: settings.sharedSheet.trim(),
      fromRow: Math.max(0, settings.sharedFromRow),
      toRow: Math.max(0, settings.sharedToRow),
      templatePaths: settings.sharedTemplatePaths,
      sizeChartImagePath: settings.sizeChartImagePath.trim(),
      exportDirectory: settings.exportDirectory.trim(),
      skipMissingHubImages: settings.skipMissingHubImages,
      dropOutOfStock: settings.dropOutOfStock,
      allowDuplicateLinks: settings.allowDuplicateLinks,
      exportExistingOnShopee,
      allowStaleInBulk: targetShopIds.length >= 2 ? allowStaleInBulk : false,
      allowUnsyncedInBulk: targetShopIds.length >= 2 ? allowUnsyncedInBulk : false
    };
  }, [
    targetShopIds,
    settings,
    exportExistingOnShopee,
    allowStaleInBulk,
    allowUnsyncedInBulk
  ]);

  const patchShopInState = (updated: PmExportShopDto) => {
    setShops((prev) =>
      prev.map((s) => (s.discoveredShopId === updated.discoveredShopId ? updated : s))
    );
  };

  const handleToggleCheck = (shopId: number) => {
    setCheckedShopIds((prev) => {
      const next = new Set(prev);
      if (next.has(shopId)) next.delete(shopId);
      else next.add(shopId);
      return next;
    });
  };

  const handleSelectAllFiltered = () => {
    setCheckedShopIds((prev) => {
      const next = new Set(prev);
      for (const s of filteredShops) next.add(s.discoveredShopId);
      return next;
    });
  };

  const handleClearSelection = () => {
    setCheckedShopIds((prev) => clearProfileCheckedShopIds(prev, profileShops));
  };

  const handleToggleExported = async (shop: PmExportShopDto, e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      const res = await api.productMan.saveShopExportConfig({
        discoveredShopId: shop.discoveredShopId,
        stockPerVariation: shop.stockPerVariation,
        weightGrams: shop.weightGrams,
        lengthCm: shop.lengthCm,
        widthCm: shop.widthCm,
        heightCm: shop.heightCm,
        manualSheet: shop.manualSheet,
        isExcelExported: !shop.isExcelExported
      });
      patchShopInState(res.shop);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleResetExported = async () => {
    try {
      await api.productMan.resetExcelExported();
      setConfirmResetExported(false);
      await loadConfig(true);
      setNotice({ level: 'ok', text: 'Đã reset dấu "Đã export xlsx" cho tất cả shop.' });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleManualSheetChange = async (shop: PmExportShopDto, nextSheet: string) => {
    const eff = effectiveMatchByShopId.get(shop.discoveredShopId);
    const manualToSave = computeManualSheetToSave(nextSheet, eff?.autoSheet ?? null);
    if (manualToSave === (shop.manualSheet ?? '').trim()) return;
    try {
      const res = await api.productMan.saveShopExportConfig({
        discoveredShopId: shop.discoveredShopId,
        stockPerVariation: shop.stockPerVariation,
        weightGrams: shop.weightGrams,
        lengthCm: shop.lengthCm,
        widthCm: shop.widthCm,
        heightCm: shop.heightCm,
        manualSheet: manualToSave,
        isExcelExported: shop.isExcelExported
      });
      patchShopInState(res.shop);
      setNotice({
        level: 'ok',
        text: manualToSave
          ? `Đã gán sheet thủ công "${manualToSave}" cho ${shopDisplayName(shop)}.`
          : `Đã đặt lại tự khớp sheet cho ${shopDisplayName(shop)}.`
      });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePickWorkbook = async () => {
    try {
      const picked = await api.productMan.pickWorkbook(
        sanitizeLocalFilePath(settings.sharedWorkbookPath) || undefined
      );
      if (picked) {
        const cleanPicked = sanitizeLocalFilePath(picked);
        const next = { ...settings, sharedWorkbookPath: cleanPicked };
        setSettings(next);
        setWorkbookReloadNonce((n) => n + 1);
        await persistSettingsSilently(next, false);
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePickExportFolder = async () => {
    try {
      const picked = await api.productMan.pickExportFolder(settings.exportDirectory || undefined);
      if (picked) {
        const next = { ...settings, exportDirectory: picked };
        setSettings(next);
        await persistSettingsSilently(next, false);
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleOpenExportFolder = async () => {
    const dir = settings.exportDirectory.trim();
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
      const picked = await api.productMan.pickSizeChart(settings.sizeChartImagePath || undefined);
      if (picked) {
        const next = { ...settings, sizeChartImagePath: picked };
        setSettings(next);
        await persistSettingsSilently(next, false);
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleImportLegacy = async () => {
    setImportingLegacy(true);
    try {
      const currentSnapshot = settings;
      const res = await api.productMan.importLegacyConfig();
      const reqId = ++loadConfigReqRef.current;
      const bundle = await api.productMan.getExportConfig();
      if (loadConfigReqRef.current !== reqId) return;
      setShops(bundle.shops);
      setLegacyAvailable(bundle.legacyConfigAvailable);
      setLegacyPath(bundle.legacyConfigPath);
      const merged = mergeImportedSettingsPreservingCurrent(bundle.settings, currentSnapshot);
      if (!areExportSettingsEqual(merged, bundle.settings)) {
        await persistSettingsSilently(merged, true);
      } else {
        lastSavedSettingsRef.current = bundle.settings;
        setSettings(bundle.settings);
        onSettingsUpdated(bundle.settings);
      }
      if (sanitizeLocalFilePath(merged.sharedWorkbookPath)) {
        setWorkbookReloadNonce((n) => n + 1);
      }
      if (merged.sharedTemplatePaths.length > 0) {
        setTemplatesReloadNonce((n) => n + 1);
      }
      setNotice({ level: 'ok', text: res.message });
      onError(null);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setImportingLegacy(false);
    }
  };

  const handlePickTemplates = async () => {
    try {
      const picked = await api.productMan.pickTemplates(
        settings.sharedTemplatePaths[0] || undefined
      );
      if (picked.length === 0) return;
      const seen = new Set(settings.sharedTemplatePaths.map((p) => p.toLowerCase()));
      const nextPaths = [...settings.sharedTemplatePaths];
      for (const p of picked) {
        if (!seen.has(p.toLowerCase())) {
          seen.add(p.toLowerCase());
          nextPaths.push(p);
        }
      }
      const next = { ...settings, sharedTemplatePaths: nextPaths };
      setSettings(next);
      setTemplatesReloadNonce((n) => n + 1);
      await persistSettingsSilently(next, false);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRemoveTemplate = (pathToRemove: string) => {
    const next = {
      ...settings,
      sharedTemplatePaths: settings.sharedTemplatePaths.filter((p) => p !== pathToRemove)
    };
    setSettings(next);
    void persistSettingsSilently(next, false);
  };

  const handleSaveSettings = async () => {
    setSavingSettings(true);
    try {
      const res = await api.productMan.saveExportSettings(settings);
      lastSavedSettingsRef.current = res.settings;
      setSettings(res.settings);
      onSettingsUpdated(res.settings);
      setNotice({ level: 'ok', text: 'Đã lưu cấu hình nguồn xuất Excel.' });
      onError(null);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingSettings(false);
    }
  };

  const handleSaveActiveShopDefaults = async () => {
    if (!activeShop) return;
    setSavingShop(true);
    try {
      const res = await api.productMan.saveShopExportConfig({
        discoveredShopId: activeShop.discoveredShopId,
        stockPerVariation: toIntOrFallback(shopDraft.stockPerVariation, activeShop.stockPerVariation, 0),
        weightGrams: toIntOrFallback(shopDraft.weightGrams, activeShop.weightGrams, 0),
        lengthCm: toIntOrFallback(shopDraft.lengthCm, activeShop.lengthCm, 0),
        widthCm: toIntOrFallback(shopDraft.widthCm, activeShop.widthCm, 0),
        heightCm: toIntOrFallback(shopDraft.heightCm, activeShop.heightCm, 0),
        manualSheet: activeShop.manualSheet,
        isExcelExported: activeShop.isExcelExported
      });
      patchShopInState(res.shop);
      setNotice({
        level: 'ok',
        text: `Đã lưu thông số mặc định cho ${shopDisplayName(activeShop)}.`
      });
      onError(null);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingShop(false);
    }
  };

  const handleRetryFailedImages = async () => {
    if (!activeShop) return;
    setRetryingImages(true);
    try {
      const res = await api.productMan.retryFailedImages(activeShop.discoveredShopId);
      setNotice({ level: res.count > 0 ? 'ok' : 'warn', text: res.message });
      onError(null);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setRetryingImages(false);
    }
  };

  const startExportNow = async (input: PmStartExportInput) => {
    setStartingExport(true);
    setPendingExistingConfirm(null);
    setDismissedConfirmKey(null);
    lastExportInputRef.current = input;
    try {
      const res = await api.productMan.startExport(input);
      if (!res.started) {
        setNotice({ level: 'warn', text: 'Không khởi chạy được lượt xuất (đang có tác vụ khác).' });
        return;
      }
      prevStateRef.current = 'running';
      setStatus((prev) => ({
        ...prev,
        jobId: res.jobId,
        state: 'running',
        percent: 0,
        stepText: 'Đang khởi chạy…',
        statusText: 'Đang chuẩn bị dữ liệu xuất Excel…',
        pendingConfirm: null
      }));
      onError(null);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setStartingExport(false);
    }
  };

  const handleStartExportClick = async () => {
    if (targetShopIds.length === 0 || isRunning) return;
    const input = buildExportInput();
    if (!input.workbookPath) {
      onError('Vui lòng chọn file Excel gốc (.xlsx) trước khi xuất.');
      return;
    }
    if (input.templatePaths.length === 0) {
      onError('Vui lòng thêm ít nhất 1 file mẫu Mass Upload (.xlsx).');
      return;
    }

    if (input.targetShopIds.length === 1 && input.exportExistingOnShopee) {
      setStartingExport(true);
      try {
        const preview = await api.productMan.previewExistingOnShopee(input);
        setPendingExistingConfirm({ input, preview });
        onError(null);
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      } finally {
        setStartingExport(false);
      }
      return;
    }

    await startExportNow(input);
  };

  const handleCancelExport = async () => {
    try {
      await api.productMan.cancelExport();
      setNotice({ level: 'warn', text: 'Đã gửi yêu cầu huỷ lượt xuất.' });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleOpenLastFolder = async () => {
    if (!status.lastExportFolder) return;
    try {
      const res = await api.productMan.openFolder(status.lastExportFolder);
      if (!res.ok) onError(res.error || 'Không mở được thư mục xuất.');
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const confirmKey =
    status.state === 'needs_confirm' && status.pendingConfirm
      ? `${status.jobId ?? ''}:${status.pendingConfirm.kind}`
      : null;
  const activeConfirm =
    confirmKey && confirmKey !== dismissedConfirmKey ? status.pendingConfirm ?? null : null;

  const handleConfirmResume = async (override?: Partial<PmStartExportInput>) => {
    if (!activeConfirm) return;
    const base = lastExportInputRef.current ?? buildExportInput();
    const nextInput = override
      ? { ...base, ...override }
      : applyConfirmFlag(base, activeConfirm.kind);
    await startExportNow(nextInput);
  };

  const progressPct = Math.max(0, Math.min(100, Math.round(status.percent)));
  const activeEffective = activeShop
    ? (effectiveMatchByShopId.get(activeShop.discoveredShopId) ?? null)
    : null;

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

      {/* 1. Shop Selector Card */}
      <section className="card">
        <div className="card-title-row">
          <span className="card-title">
            1. Chọn shop{selectedProfile ? ` — ${selectedProfile.name}` : ''} ({profileCheckedCount}/
            {profileShops.length} đã tick
            {checkedShopIds.size > profileCheckedCount
              ? ` · Tổng các acc: ${checkedShopIds.size}`
              : ''}
            )
          </span>
          <div className="row">
            <button
              type="button"
              className="btn btn-xs"
              disabled={loadingConfig}
              onClick={() => {
                void loadConfig(false);
                void loadHubShopNames();
                setWorkbookReloadNonce((n) => n + 1);
                setTemplatesReloadNonce((n) => n + 1);
              }}
            >
              {loadingConfig ? 'Đang tải…' : 'Làm mới'}
            </button>
          </div>
        </div>

        {!selectedProfile ? (
          <div className="empty-profile-notice">
            Chọn một tài khoản ở cột bên trái để xuất Excel.
          </div>
        ) : (
          <>
            <div className="row-wrap" style={{ alignItems: 'center' }}>
              <input
                className="input"
                style={{ flex: 1, minWidth: 140 }}
                placeholder="Tìm shop, login, #shopId…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <button type="button" className="btn btn-xs" onClick={handleSelectAllFiltered}>
                Chọn hết
              </button>
              <button type="button" className="btn btn-xs" onClick={handleClearSelection}>
                Bỏ chọn
              </button>
              <button
                type="button"
                className="btn btn-xs btn-danger"
                onClick={() => setConfirmResetExported((v) => !v)}
              >
                Reset dấu Đã export
              </button>
            </div>

            {confirmResetExported && (
              <div className="confirm-box danger">
                <div style={{ fontSize: 12 }}>
                  Reset dấu <strong>Đã export xlsx</strong> cho toàn bộ {shops.length} shop (tất cả
                  tài khoản)?
                </div>
                <div className="row">
                  <button
                    type="button"
                    className="btn btn-xs btn-danger"
                    onClick={() => void handleResetExported()}
                  >
                    Xác nhận reset
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs"
                    onClick={() => setConfirmResetExported(false)}
                  >
                    Huỷ
                  </button>
                </div>
              </div>
            )}

            <div className="shop-list-wrap" style={{ maxHeight: 230 }}>
              <table className="shop-table">
                <thead>
                  <tr>
                    <th style={{ width: 28 }}></th>
                    <th>Shop</th>
                    <th>Sheet khớp</th>
                    <th style={{ width: 108 }}>Trạng thái</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredShops.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="muted" style={{ textAlign: 'center', padding: 12 }}>
                        {profileShops.length === 0
                          ? 'Acc này chưa có shop nào — hãy đọc danh sách shop ở tab Đồng bộ hoặc Thông tin tài khoản trước.'
                          : 'Không có shop nào khớp bộ lọc.'}
                      </td>
                    </tr>
                  ) : (
                    filteredShops.map((shop) => {
                      const checked = checkedShopIds.has(shop.discoveredShopId);
                      const isActive = shop.discoveredShopId === activeShopId;
                      const eff = effectiveMatchByShopId.get(shop.discoveredShopId);
                      const selectedSheet = eff?.effectiveSheet ?? '';
                      const singleOk =
                        settings.sharedSheet.trim().length > 0 &&
                        (workbookSheets.length === 0 ||
                          workbookSheets.includes(settings.sharedSheet.trim()));

                      return (
                        <tr
                          key={shop.discoveredShopId}
                          className={`shop-row ${isActive ? 'selected' : ''}`}
                          onClick={() => setActiveShopId(shop.discoveredShopId)}
                        >
                          <td onClick={(e) => e.stopPropagation()}>
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => handleToggleCheck(shop.discoveredShopId)}
                              aria-label={`Chọn ${shopDisplayName(shop)}`}
                            />
                          </td>
                          <td>
                            <div className="shop-name" title={shopDisplayName(shop)}>
                              {shopDisplayName(shop)}
                            </div>
                            <div className="row-wrap" style={{ gap: 4, marginTop: 2 }}>
                              <span className="shop-sub">
                                {shop.shopLogin || '-'} ·{' '}
                                {shop.shopId ? `#${shop.shopId}` : shop.rowKey} · Live:{' '}
                                {shop.liveCount}
                              </span>
                            </div>
                          </td>
                          <td onClick={(e) => e.stopPropagation()}>
                            {settings.sharedSheetMode === 'single' ? (
                              <span
                                className={
                                  singleOk ? 'pm-sheet-ok' : 'pm-sheet-miss pm-sheet-miss-badge'
                                }
                              >
                                {singleOk ? settings.sharedSheet.trim() : 'Chọn sheet'}
                              </span>
                            ) : (
                              <select
                                className={`select pm-sheet-select ${selectedSheet ? 'matched' : 'unmatched'}`}
                                aria-label={`Chọn sheet cho ${shopDisplayName(shop)}`}
                                value={selectedSheet}
                                disabled={isRunning || loadingSheets || workbookSheets.length === 0}
                                onChange={(e) => void handleManualSheetChange(shop, e.target.value)}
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
                              onClick={(e) => void handleToggleExported(shop, e)}
                              title="Bấm để bật/tắt dấu Đã export xlsx"
                            >
                              {shop.isExcelExported ? 'Đã export xlsx' : 'Chưa export'}
                            </button>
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

      {/* 2. Source Excel & Templates Card */}
      <section className="card">
        <div className="card-title-row" style={{ flexWrap: 'wrap' }}>
          <span className="card-title">2. Excel gốc, Cấu hình xuất &amp; File mẫu Mass Upload</span>
          <div className="row-wrap" style={{ alignItems: 'center' }}>
            <span className="muted">
              Khớp: {matchSummary.matched}/{matchSummary.total} shop đích
            </span>
            {legacyAvailable && (
              <button
                type="button"
                className="btn btn-xs"
                disabled={isRunning || importingLegacy}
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
          <label>File Excel gốc (.xlsx)</label>
          <div className="row">
            <input
              className="input mono"
              value={settings.sharedWorkbookPath}
              onChange={(e) =>
                setSettings((prev) => ({ ...prev, sharedWorkbookPath: e.target.value }))
              }
              placeholder="Đường dẫn tới file Excel gốc…"
            />
            <button type="button" className="btn btn-xs" onClick={() => void handlePickWorkbook()}>
              Chọn…
            </button>
            <button
              type="button"
              className="btn btn-xs"
              disabled={isRunning || loadingSheets || !sanitizeLocalFilePath(settings.sharedWorkbookPath)}
              onClick={() => setWorkbookReloadNonce((n) => n + 1)}
            >
              {loadingSheets ? 'Đang đọc…' : 'Đọc lại'}
            </button>
          </div>
          {sheetsError && <div className="muted" style={{ color: 'var(--fg-danger)' }}>{sheetsError}</div>}
        </div>

        <div className="field">
          <label>Thư mục xuất file (.xlsx)</label>
          <div className="row">
            <input
              className="input mono"
              value={settings.exportDirectory}
              disabled={isRunning}
              onChange={(e) =>
                setSettings((prev) => ({ ...prev, exportDirectory: e.target.value }))
              }
              placeholder="Thư mục lưu file xlsx…"
            />
            <button
              type="button"
              className="btn btn-xs"
              disabled={isRunning}
              onClick={() => void handlePickExportFolder()}
            >
              Chọn…
            </button>
            {settings.exportDirectory.trim() && (
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => void handleOpenExportFolder()}
              >
                Mở
              </button>
            )}
          </div>
        </div>

        <div className="field">
          <label>Ảnh bảng size dùng chung</label>
          <div className="row">
            <input
              className="input mono"
              value={settings.sizeChartImagePath}
              disabled={isRunning}
              onChange={(e) =>
                setSettings((prev) => ({ ...prev, sizeChartImagePath: e.target.value }))
              }
              placeholder="Đường dẫn ảnh (.jpg / .png)…"
            />
            <button
              type="button"
              className="btn btn-xs"
              disabled={isRunning}
              onClick={() => void handlePickSizeChart()}
            >
              Chọn…
            </button>
          </div>
        </div>

        <div className="field">
          <label>Ảnh chưa có trên Hub</label>
          <div className="row-wrap" style={{ gap: 12 }}>
            <label className="checkbox-row">
              <input
                type="radio"
                name="pmExportMissingHubImages"
                checked={!settings.skipMissingHubImages}
                disabled={isRunning}
                onChange={() => {
                  const next = { ...settings, skipMissingHubImages: false };
                  setSettings(next);
                  void persistSettingsSilently(next, false);
                }}
              />
              Tải từ CDN
            </label>
            <label className="checkbox-row">
              <input
                type="radio"
                name="pmExportMissingHubImages"
                checked={settings.skipMissingHubImages}
                disabled={isRunning}
                onChange={() => {
                  const next = { ...settings, skipMissingHubImages: true };
                  setSettings(next);
                  void persistSettingsSilently(next, false);
                }}
              />
              Bỏ SP
            </label>
          </div>
        </div>

        <div className="row-wrap" style={{ gap: 12 }}>
          <label className="checkbox-row">
            <input
              type="radio"
              name="pmExportSheetMode"
              checked={settings.sharedSheetMode === 'match'}
              onChange={() => setSettings((prev) => ({ ...prev, sharedSheetMode: 'match' }))}
            />
            Tự khớp sheet theo tên shop
          </label>
          <label className="checkbox-row">
            <input
              type="radio"
              name="pmExportSheetMode"
              checked={settings.sharedSheetMode === 'single'}
              onChange={() => setSettings((prev) => ({ ...prev, sharedSheetMode: 'single' }))}
            />
            Dùng chung 1 sheet
          </label>
        </div>

        {settings.sharedSheetMode === 'single' ? (() => {
          const singleUnmatched = !(
            settings.sharedSheet.trim().length > 0 &&
            (workbookSheets.length === 0 || workbookSheets.includes(settings.sharedSheet.trim()))
          );
          return (
            <div className="field">
              <label>Sheet dùng chung</label>
              <div className="row">
                {workbookSheets.length > 0 && (
                  <select
                    className={`select ${singleUnmatched ? 'is-unmatched' : ''}`}
                    value={workbookSheets.includes(settings.sharedSheet.trim()) ? settings.sharedSheet.trim() : ''}
                    onChange={(e) =>
                      setSettings((prev) => ({ ...prev, sharedSheet: e.target.value }))
                    }
                  >
                    <option value="">-- Chọn sheet --</option>
                    {workbookSheets.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                )}
                <input
                  className={`input ${singleUnmatched ? 'is-unmatched' : ''}`}
                  value={settings.sharedSheet}
                  onChange={(e) => setSettings((prev) => ({ ...prev, sharedSheet: e.target.value }))}
                  placeholder="Hoặc nhập tên sheet…"
                />
              </div>
            </div>
          );
        })() : (
          <div className="field">
            <label>
              Sheet cho shop đang chọn{' '}
              {activeShop ? `(${shopDisplayName(activeShop)})` : '(chưa chọn shop)'}
            </label>
            {activeShop ? (
              <div className="row">
                <select
                  className={`select pm-sheet-select ${activeEffective?.effectiveSheet ? 'matched' : 'unmatched'}`}
                  value={activeEffective?.effectiveSheet ?? ''}
                  disabled={isRunning || loadingSheets || workbookSheets.length === 0}
                  onChange={(e) => void handleManualSheetChange(activeShop, e.target.value)}
                >
                  <option value="" disabled={Boolean(activeEffective?.autoSheet)}>
                    Chọn sheet
                  </option>
                  {workbookSheets.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
                {activeEffective?.effectiveSheet ? (
                  <span className="pm-sheet-ok">
                    {activeEffective.isManualOverride ? 'tay' : 'tự khớp'}:{' '}
                    {activeEffective.effectiveSheet}
                  </span>
                ) : (
                  <span className="pm-sheet-miss">không thấy sheet khớp</span>
                )}
              </div>
            ) : (
              <div className="muted">Bấm vào 1 dòng shop phía trên để chỉnh sheet thủ công.</div>
            )}
          </div>
        )}

        <div className="grid-2">
          <div className="field">
            <label>Từ dòng (0 = đầu)</label>
            <input
              type="number"
              min={0}
              className="input"
              value={settings.sharedFromRow}
              onChange={(e) =>
                setSettings((prev) => ({
                  ...prev,
                  sharedFromRow: Math.max(0, Number.parseInt(e.target.value || '0', 10) || 0)
                }))
              }
            />
          </div>
          <div className="field">
            <label>Đến dòng (0 = hết)</label>
            <input
              type="number"
              min={0}
              className="input"
              value={settings.sharedToRow}
              onChange={(e) =>
                setSettings((prev) => ({
                  ...prev,
                  sharedToRow: Math.max(0, Number.parseInt(e.target.value || '0', 10) || 0)
                }))
              }
            />
          </div>
        </div>

        {matchedPreviewRows.length > 0 && settings.sharedSheetMode === 'match' && (
          <div className="muted" style={{ maxHeight: 54, overflowY: 'auto' }}>
            {matchedPreviewRows.slice(0, 8).map(({ shop, match }) => (
              <span key={shop.discoveredShopId} style={{ marginRight: 8, display: 'inline-block' }}>
                <strong>{shopDisplayName(shop)}</strong>:{' '}
                <span className={match.effectiveSheet ? 'pm-sheet-ok' : 'pm-sheet-miss'}>
                  {match.effectiveSheet ?? 'thiếu'}
                </span>
              </span>
            ))}
            {matchedPreviewRows.length > 8 && <span>… +{matchedPreviewRows.length - 8} shop</span>}
          </div>
        )}

        <div className="field">
          <div className="card-title-row">
            <label>
              File mẫu Mass Upload ({settings.sharedTemplatePaths.length})
              {loadingTemplates ? ' · đang đọc…' : ''}
            </label>
            <button type="button" className="btn btn-xs" onClick={() => void handlePickTemplates()}>
              Thêm file mẫu…
            </button>
          </div>
          {settings.sharedTemplatePaths.length === 0 ? (
            <div className="muted">Chưa chọn file mẫu Mass Upload nào.</div>
          ) : (
            <div className="pm-template-list">
              {settings.sharedTemplatePaths.map((p) => {
                const info = templateInfos.find((t) => t.path === p);
                const fileName = info?.fileName || p.split(/[\\/]/).pop() || p;
                return (
                  <div key={p} className="pm-template-item">
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={p}>
                        {fileName}
                      </div>
                      <div
                        className="muted"
                        style={{
                          color: info
                            ? info.ok
                              ? 'var(--fg-success)'
                              : 'var(--fg-danger)'
                            : undefined
                        }}
                      >
                        {info?.info ?? 'Đang kiểm tra…'}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-xs btn-danger"
                      onClick={() => handleRemoveTemplate(p)}
                    >
                      Bỏ
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* 3. Per-Shop Defaults Card */}
      <section className="card">
        <div className="card-title-row">
          <span className="card-title">
            3. Mặc định theo shop {activeShop ? `— ${shopDisplayName(activeShop)}` : ''}
          </span>
          {activeShop && (
            <span className="badge badge-draft mono" title={activeShop.imageKey}>
              ImageKey: {shortenKey(activeShop.imageKey)}
            </span>
          )}
        </div>

        {!activeShop ? (
          <div className="muted">Chọn 1 shop trong danh sách ở mục 1 để xem và chỉnh thông số.</div>
        ) : (
          <>
            <div className="pm-inline-form">
              <div className="field">
                <label>Tồn kho / phân loại</label>
                <input
                  type="number"
                  min={0}
                  className="input"
                  value={shopDraft.stockPerVariation}
                  onChange={(e) =>
                    setShopDraft((prev) => ({ ...prev, stockPerVariation: e.target.value }))
                  }
                />
              </div>
              <div className="field">
                <label>Cân nặng (g)</label>
                <input
                  type="number"
                  min={0}
                  className="input"
                  value={shopDraft.weightGrams}
                  onChange={(e) =>
                    setShopDraft((prev) => ({ ...prev, weightGrams: e.target.value }))
                  }
                />
              </div>
              <div className="field">
                <label>Dài (cm)</label>
                <input
                  type="number"
                  min={0}
                  className="input"
                  value={shopDraft.lengthCm}
                  onChange={(e) =>
                    setShopDraft((prev) => ({ ...prev, lengthCm: e.target.value }))
                  }
                />
              </div>
              <div className="field">
                <label>Rộng (cm)</label>
                <input
                  type="number"
                  min={0}
                  className="input"
                  value={shopDraft.widthCm}
                  onChange={(e) =>
                    setShopDraft((prev) => ({ ...prev, widthCm: e.target.value }))
                  }
                />
              </div>
              <div className="field">
                <label>Cao (cm)</label>
                <input
                  type="number"
                  min={0}
                  className="input"
                  value={shopDraft.heightCm}
                  onChange={(e) =>
                    setShopDraft((prev) => ({ ...prev, heightCm: e.target.value }))
                  }
                />
              </div>
            </div>
            <div className="row-wrap">
              <button
                type="button"
                className="btn btn-xs btn-primary"
                disabled={savingShop}
                onClick={() => void handleSaveActiveShopDefaults()}
              >
                {savingShop ? 'Đang lưu…' : 'Lưu mặc định shop'}
              </button>
              <button
                type="button"
                className="btn btn-xs"
                disabled={retryingImages}
                onClick={() => void handleRetryFailedImages()}
              >
                {retryingImages ? 'Đang đưa lại…' : 'Làm lại ảnh lỗi'}
              </button>
            </div>
          </>
        )}
      </section>

      {/* 4. Export Controls, Confirmations & Progress Card */}
      <section className="card">
        <div className="card-title-row">
          <span className="card-title">4. Điều khiển xuất & Tiến độ</span>
          {status.state !== 'idle' && (
            <span
              className={`badge ${
                status.state === 'done'
                  ? 'badge-live'
                  : status.state === 'failed'
                    ? 'badge-vp'
                    : status.state === 'needs_confirm'
                      ? 'badge-stage'
                      : 'badge-lane'
              }`}
            >
              {status.state}
            </span>
          )}
        </div>

        <div className="row-wrap" style={{ gap: 12 }}>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={settings.dropOutOfStock}
              onChange={(e) =>
                setSettings((prev) => ({ ...prev, dropOutOfStock: e.target.checked }))
              }
            />
            Bỏ SP / phân loại hết hàng
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={settings.allowDuplicateLinks}
              onChange={(e) =>
                setSettings((prev) => ({ ...prev, allowDuplicateLinks: e.target.checked }))
              }
            />
            Xuất dòng trùng link
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={exportExistingOnShopee}
              onChange={(e) => setExportExistingOnShopee(e.target.checked)}
            />
            Xuất cả SP đã có trên Shopee
          </label>
        </div>

        {isBulkMode && (
          <div className="pm-section">
            <div className="muted" style={{ fontWeight: 600 }}>
              Tuỳ chọn hàng loạt ({checkedShopIds.size} shop):
            </div>
            <div className="row-wrap" style={{ gap: 12 }}>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={allowStaleInBulk}
                  onChange={(e) => setAllowStaleInBulk(e.target.checked)}
                />
                Cho phép shop đồng bộ &gt;24h
              </label>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={allowUnsyncedInBulk}
                  onChange={(e) => setAllowUnsyncedInBulk(e.target.checked)}
                />
                Cho phép shop chưa đồng bộ Hub
              </label>
            </div>
          </div>
        )}

        <div className="row-wrap">
          <button
            type="button"
            className="btn btn-shopee"
            disabled={isRunning || startingExport || targetShopIds.length === 0}
            onClick={() => void handleStartExportClick()}
          >
            {isRunning
              ? 'Đang xuất…'
              : `Xuất xlsx (${targetShopIds.length} shop)`}
          </button>
          {(isRunning || startingExport) && (
            <button
              type="button"
              className="btn btn-stop-now"
              onClick={() => void handleCancelExport()}
            >
              ⏹ Dừng ngay
            </button>
          )}
          {status.lastExportFolder && (
            <button type="button" className="btn" onClick={() => void handleOpenLastFolder()}>
              Mở thư mục xuất
            </button>
          )}
          <button
            type="button"
            className="btn"
            disabled={savingSettings}
            onClick={() => void handleSaveSettings()}
          >
            {savingSettings ? 'Đang lưu…' : 'Lưu cấu hình nguồn'}
          </button>
        </div>

        {pendingExistingConfirm && (
          <div className="confirm-box">
            <div style={{ fontWeight: 700, fontSize: 12 }}>
              Xác nhận xuất cả SP đã có trên Shopee?
            </div>
            <div style={{ fontSize: 12 }}>
              {pendingExistingConfirm.preview.hubError ? (
                <span style={{ color: 'var(--fg-warn)' }}>
                  Không kiểm tra được trùng từ Hub: {pendingExistingConfirm.preview.hubError}
                </span>
              ) : (
                <>
                  Trong <strong>{pendingExistingConfirm.preview.sourceItems}</strong> SP nguồn có{' '}
                  <strong>{pendingExistingConfirm.preview.count}</strong> SP đã tồn tại trên Shopee.
                  Xuất tiếp có thể tạo SP trùng.
                </>
              )}
            </div>
            <div className="row">
              <button
                type="button"
                className="btn btn-xs btn-primary"
                onClick={() => void startExportNow(pendingExistingConfirm.input)}
              >
                Tiếp tục xuất
              </button>
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => setPendingExistingConfirm(null)}
              >
                Huỷ
              </button>
            </div>
          </div>
        )}

        {activeConfirm && (
          <div className="confirm-box">
            <div style={{ fontWeight: 700, fontSize: 12 }}>{activeConfirm.title}</div>
            <div style={{ fontSize: 12, whiteSpace: 'pre-wrap' }}>{activeConfirm.message}</div>
            {activeConfirm.kind === 'ledgerBlocked' ? (
              <div className="row-wrap">
                <button
                  type="button"
                  className="btn btn-xs btn-danger"
                  onClick={() =>
                    void handleConfirmResume({
                      replaceLedgerBatches: true,
                      unblockLedgerFirst: true
                    })
                  }
                >
                  Xuất lại &amp; xoá file cũ
                </button>
                <button
                  type="button"
                  className="btn btn-xs btn-primary"
                  onClick={() =>
                    void handleConfirmResume({
                      replaceLedgerBatches: true,
                      unblockLedgerFirst: false
                    })
                  }
                >
                  Giữ sổ cũ &amp; xuất phần còn lại
                </button>
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() => confirmKey && setDismissedConfirmKey(confirmKey)}
                >
                  Huỷ
                </button>
              </div>
            ) : (
              <div className="row-wrap">
                <button
                  type="button"
                  className="btn btn-xs btn-primary"
                  onClick={() => void handleConfirmResume()}
                >
                  Tiếp tục xuất
                </button>
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() => confirmKey && setDismissedConfirmKey(confirmKey)}
                >
                  Huỷ
                </button>
              </div>
            )}
          </div>
        )}

        {(isRunning || progressPct > 0 || status.stepText || status.statusText) && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <span style={{ fontSize: 11, fontWeight: 600 }}>
                {status.stepText || (isRunning ? 'Đang xử lý…' : 'Trạng thái')}
              </span>
              <span className="mono">{progressPct}%</span>
            </div>
            <div className="pm-progress-track">
              <div
                className="pm-progress-fill"
                style={{ width: `${progressPct}%` }}
              />
            </div>
            {status.statusText && <div className="muted">{status.statusText}</div>}
          </div>
        )}

        {status.resultText && (
          <pre className="pm-result-pre">{status.resultText}</pre>
        )}
      </section>
    </div>
  );
}
