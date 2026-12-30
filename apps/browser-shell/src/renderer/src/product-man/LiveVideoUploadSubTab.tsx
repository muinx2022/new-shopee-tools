import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  buildLiveVideoShopHistoryKeys,
  normalizeLiveVideoCodeKey,
  type BrowserProfileDto,
  type DiscoveredShopDto,
  type PmExportSettingsDto,
  type PmLiveVideoFailedHistorySnapshotDto,
  type PmLiveVideoProfileJobInput,
  type PmLiveVideoProfileRunState,
  type PmLiveVideoScanFolderResultDto,
  type PmLiveVideoSheetSummaryDto,
  type PmLiveVideoShopProgressDto,
  type PmLiveVideoShopStatus,
  type PmLiveVideoUploadHistorySnapshotDto,
  type PmLiveVideoUploadRunInput,
  type PmLiveVideoUploadRunStatusDto
} from '@new-shopee-tools/shared-contracts';
import {
  setSingleProfileCheckedShops,
  type PmProfileShopPool
} from '../components/acc-shop-selection';
import { matchBulkSheetForShop, sanitizeLocalFilePath } from './export-utils';

interface LiveVideoUploadSubTabProps {
  profiles?: BrowserProfileDto[];
  allShops?: DiscoveredShopDto[];
  selectedProfile: BrowserProfileDto | null;
  profilesVersion?: number;
  sharedSettings: PmExportSettingsDto | null;
  onSettingsUpdated: (next: PmExportSettingsDto) => void;
  checkedShopIds?: Set<number>;
  onCheckedShopIdsChange?: React.Dispatch<React.SetStateAction<Set<number>>>;
  onPoolByProfileChange?: (map: Map<number, PmProfileShopPool>) => void;
  onError: (msg: string | null) => void;
}

const STORAGE_KEY = 'nst.pm.liveVideoUpload.v1';

interface RestrictedShopMark {
  reason: string;
  markedAt: string;
}

interface PersistedFormState {
  videoDirectory: string;
  excelFilePath: string;
  batchSize: number;
  parallelCount: number;
  fromRow: number;
  toRow: number;
  manualSheetsByRowKey: Record<string, string>;
  restrictedShopsByKey: Record<string, RestrictedShopMark>;
  checkUploadHistory: boolean;
}

const DEFAULT_FORM: PersistedFormState = {
  videoDirectory: '',
  excelFilePath: '',
  batchSize: 10,
  parallelCount: 1,
  fromRow: 2,
  toRow: 0,
  manualSheetsByRowKey: {},
  restrictedShopsByKey: {},
  checkUploadHistory: true
};

function restrictedShopKey(profileId: number, rowKey: string): string {
  return `${profileId}:${rowKey}`;
}

function sheetOverrideKey(profileId: number, rowKey: string): string {
  return `${profileId}:${rowKey}`;
}

const IDLE_STATUS: PmLiveVideoUploadRunStatusDto = {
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
  currentBatchIndex: 0,
  totalBatches: 0,
  currentVideoIndex: 0,
  totalVideosInBatch: 0,
  currentFileName: '',
  phaseText: 'Sẵn sàng',
  needsHuman: false,
  completedShops: 0,
  restrictedShops: 0,
  skippedShops: 0,
  failedShops: 0,
  totalPublished: 0,
  totalFailed: 0,
  totalSkipped: 0,
  shops: [],
  errorLines: [],
  summaryText: ''
};

function clampBatchSize(raw: unknown): number {
  if (typeof raw === 'string' && raw.trim() === '') return 10;
  const num = Number(raw);
  if (!Number.isFinite(num)) return 10;
  return Math.max(1, Math.min(30, Math.floor(num)));
}

function clampParallelCount(raw: unknown): number {
  if (typeof raw === 'string' && raw.trim() === '') return 1;
  const num = Number(raw);
  if (!Number.isFinite(num)) return 1;
  return Math.max(1, Math.min(4, Math.floor(num)));
}

function normalizeRowBound(raw: unknown): number {
  if (typeof raw === 'string' && raw.trim() === '') return 0;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.floor(num);
}

function formatRowRangeLabel(fromRow: number, toRow: number): string {
  if (fromRow > 0 && toRow > 0) return `${fromRow} → ${toRow}`;
  if (fromRow > 0) return `${fromRow} → hết`;
  if (toRow > 0) return `đầu → ${toRow}`;
  return 'tất cả';
}

function readPersistedForm(): PersistedFormState {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_FORM;
    const parsed = JSON.parse(raw) as Partial<PersistedFormState> & Record<string, unknown>;
    const manualSheets: Record<string, string> = {};
    if (parsed.manualSheetsByRowKey && typeof parsed.manualSheetsByRowKey === 'object') {
      for (const [k, v] of Object.entries(parsed.manualSheetsByRowKey)) {
        if (typeof v === 'string' && v.trim()) {
          manualSheets[k] = v;
        }
      }
    }
    const restrictedShops: Record<string, RestrictedShopMark> = {};
    if (parsed.restrictedShopsByKey && typeof parsed.restrictedShopsByKey === 'object') {
      for (const [k, v] of Object.entries(parsed.restrictedShopsByKey)) {
        if (
          v &&
          typeof v === 'object' &&
          typeof (v as RestrictedShopMark).reason === 'string' &&
          typeof (v as RestrictedShopMark).markedAt === 'string'
        ) {
          restrictedShops[k] = {
            reason: (v as RestrictedShopMark).reason,
            markedAt: (v as RestrictedShopMark).markedAt
          };
        }
      }
    }
    return {
      videoDirectory: typeof parsed.videoDirectory === 'string' ? parsed.videoDirectory : '',
      excelFilePath: typeof parsed.excelFilePath === 'string' ? parsed.excelFilePath : '',
      batchSize: parsed.batchSize !== undefined ? clampBatchSize(parsed.batchSize) : 10,
      parallelCount: parsed.parallelCount !== undefined ? clampParallelCount(parsed.parallelCount) : 1,
      fromRow: parsed.fromRow !== undefined ? normalizeRowBound(parsed.fromRow) : 2,
      toRow: parsed.toRow !== undefined ? normalizeRowBound(parsed.toRow) : 0,
      manualSheetsByRowKey: manualSheets,
      restrictedShopsByKey: restrictedShops,
      checkUploadHistory:
        typeof parsed.checkUploadHistory === 'boolean' ? parsed.checkUploadHistory : true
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

function formatFailedTime(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  return `${hh}:${mm} ${dd}/${mo}`;
}

function statusPillLabel(status: PmLiveVideoShopStatus): string {
  switch (status) {
    case 'running':
      return 'Đang chạy';
    case 'done':
      return 'Xong';
    case 'skipped':
      return 'Bỏ qua';
    case 'restricted':
      return 'Không upload được';
    case 'failed':
      return 'Lỗi';
    default:
      return 'Chờ';
  }
}

export function LiveVideoUploadSubTab({
  profiles,
  allShops,
  selectedProfile,
  profilesVersion,
  sharedSettings,
  onSettingsUpdated,
  checkedShopIds: checkedShopIdsProp,
  onCheckedShopIdsChange,
  onPoolByProfileChange,
  onError
}: LiveVideoUploadSubTabProps): React.ReactElement {
  const api = window.shopeeApp;

  const [form, setForm] = useState<PersistedFormState>(() => readPersistedForm());
  const [batchSizeText, setBatchSizeText] = useState<string>(() => String(form.batchSize));
  const [parallelCountText, setParallelCountText] = useState<string>(() =>
    String(form.parallelCount)
  );
  const [fromRowText, setFromRowText] = useState<string>(() => String(form.fromRow));
  const [toRowText, setToRowText] = useState<string>(() => String(form.toRow));
  const [scanning, setScanning] = useState(false);
  const [scanResult, setScanResult] = useState<PmLiveVideoScanFolderResultDto | null>(null);

  const [shops, setShops] = useState<DiscoveredShopDto[]>(() => allShops ?? []);
  const [loadingShops, setLoadingShops] = useState(false);
  const [search, setSearch] = useState('');
  const [localCheckedShopIds, setLocalCheckedShopIds] = useState<Set<number>>(() => new Set());
  const effectiveCheckedShopIds = checkedShopIdsProp ?? localCheckedShopIds;
  const updateCheckedShopIds = onCheckedShopIdsChange ?? setLocalCheckedShopIds;

  const [status, setStatus] = useState<PmLiveVideoUploadRunStatusDto>(IDLE_STATUS);
  const [historySnapshot, setHistorySnapshot] = useState<PmLiveVideoUploadHistorySnapshotDto>({
    totalShops: 0,
    totalVideos: 0,
    codesByShopKey: {}
  });
  const [failedHistory, setFailedHistory] = useState<PmLiveVideoFailedHistorySnapshotDto>({
    totalShops: 0,
    totalVideos: 0,
    shops: []
  });
  const [showFailedDetails, setShowFailedDetails] = useState(false);
  const [clearingHistory, setClearingHistory] = useState(false);
  const [clearingFailedHistory, setClearingFailedHistory] = useState(false);
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [notice, setNotice] = useState<{ level: 'ok' | 'warn'; text: string } | null>(null);
  const [copyNotice, setCopyNotice] = useState<{ level: 'ok' | 'warn'; text: string } | null>(null);

  const shopsReqRef = useRef(0);
  const scanReqRef = useRef(0);
  const selectedProfileIdRef = useRef<number | null>(selectedProfile?.id ?? null);
  const hydratedSharedDirRef = useRef(false);
  const prevRunningRef = useRef(false);
  const prevTotalFailedRef = useRef(0);
  const startingRef = useRef(false);
  const preStartRunIdRef = useRef<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const sanitizedExcelPath = sanitizeLocalFilePath(form.excelFilePath);
  const hasExcel = sanitizedExcelPath.length > 0;
  const trimmedVideoDir = form.videoDirectory.trim();
  const effectiveBatchSize = clampBatchSize(batchSizeText);
  const effectiveParallelCount = clampParallelCount(parallelCountText);
  const effectiveFromRow = normalizeRowBound(fromRowText);
  const effectiveToRow = normalizeRowBound(toRowText);
  const isRowRangeInvalid =
    effectiveToRow > 0 && effectiveFromRow > 0 && effectiveToRow < effectiveFromRow;
  const rowRangeLabel = formatRowRangeLabel(effectiveFromRow, effectiveToRow);

  useEffect(() => {
    selectedProfileIdRef.current = selectedProfile?.id ?? null;
  }, [selectedProfile?.id]);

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

  // Kế thừa sharedSettings.localVideoDirectory nếu chưa có thư mục riêng
  useEffect(() => {
    if (hydratedSharedDirRef.current) return;
    if (form.videoDirectory.trim()) {
      hydratedSharedDirRef.current = true;
      return;
    }
    const sharedDir = sharedSettings?.localVideoDirectory?.trim() ?? '';
    if (sharedDir) {
      hydratedSharedDirRef.current = true;
      setForm((prev) =>
        prev.videoDirectory.trim() ? prev : { ...prev, videoDirectory: sharedDir }
      );
      return;
    }
    void api.productMan
      .getExportConfig()
      .then((bundle) => {
        onSettingsUpdated(bundle.settings);
        const fallbackDir = bundle.settings.localVideoDirectory?.trim() ?? '';
        if (fallbackDir && !hydratedSharedDirRef.current) {
          hydratedSharedDirRef.current = true;
          setForm((prev) =>
            prev.videoDirectory.trim() ? prev : { ...prev, videoDirectory: fallbackDir }
          );
        }
      })
      .catch(() => undefined);
  }, [api, form.videoDirectory, onSettingsUpdated, sharedSettings?.localVideoDirectory]);

  const loadHistory = useCallback(async () => {
    const [uploadedRes, failedRes] = await Promise.allSettled([
      api.productMan.getLiveVideoUploadHistory(),
      api.productMan.getLiveVideoFailedHistory()
    ]);
    if (uploadedRes.status === 'fulfilled') {
      setHistorySnapshot(uploadedRes.value);
    }
    if (failedRes.status === 'fulfilled') {
      setFailedHistory(failedRes.value);
    }
  }, [api]);

  // Lấy trạng thái live & lịch sử upload khi mount
  useEffect(() => {
    void api.productMan
      .getLiveVideoUploadStatus()
      .then((s) => {
        setStatus(s);
        prevRunningRef.current = s.running;
        prevTotalFailedRef.current = s.totalFailed;
      })
      .catch(() => undefined);
    void loadHistory();
  }, [api, loadHistory]);

  const runScan = useCallback(
    async (
      videoDirectory: string,
      excelFilePath: string,
      batchSizeInput: string | number,
      fromRowInput: string | number,
      toRowInput: string | number
    ) => {
      const trimmedDir = videoDirectory.trim();
      const trimmedExcel = sanitizeLocalFilePath(excelFilePath);
      const bs = clampBatchSize(batchSizeInput);
      const fr = normalizeRowBound(fromRowInput);
      const tr = normalizeRowBound(toRowInput);
      const reqId = ++scanReqRef.current;
      if (!trimmedDir && !trimmedExcel) {
        setScanResult(null);
        return;
      }
      setScanning(true);
      try {
        const res = await api.productMan.scanLiveVideoFolder({
          videoDirectory: trimmedDir,
          videoCodesText: null,
          excelFilePath: trimmedExcel || null,
          batchSize: bs,
          fromRow: fr,
          toRow: tr
        });
        if (scanReqRef.current !== reqId) return;
        setScanResult(res);
      } catch (err) {
        if (scanReqRef.current !== reqId) return;
        setScanResult({
          ok: false,
          videoDirectory: trimmedDir,
          totalMp4InDir: 0,
          matchedCount: 0,
          willUploadCount: 0,
          batchSize: bs,
          totalBatches: 0,
          usingExcel: Boolean(trimmedExcel),
          fromRow: fr,
          toRow: tr,
          excelFilePath: trimmedExcel || null,
          files: [],
          missingCodes: [],
          oversizedFiles: [],
          error: err instanceof Error ? err.message : String(err)
        });
      } finally {
        if (scanReqRef.current === reqId) {
          setScanning(false);
        }
      }
    },
    [api]
  );

  // Tự quét lại khi thay đổi thư mục, file Excel, batchSize hoặc dải dòng
  useEffect(() => {
    if (!trimmedVideoDir && !hasExcel) {
      setScanResult(null);
      return;
    }
    const timer = window.setTimeout(() => {
      void runScan(
        form.videoDirectory,
        form.excelFilePath,
        form.batchSize,
        form.fromRow,
        form.toRow
      );
    }, 350);
    return () => {
      window.clearTimeout(timer);
    };
  }, [
    form.batchSize,
    form.excelFilePath,
    form.fromRow,
    form.toRow,
    form.videoDirectory,
    hasExcel,
    runScan,
    trimmedVideoDir
  ]);

  const loadShops = useCallback(
    async (opts?: { silent?: boolean }) => {
      const reqId = ++shopsReqRef.current;
      if (!opts?.silent) setLoadingShops(true);
      try {
        const shopList = await api.shops.list();
        if (shopsReqRef.current !== reqId) return;
        setShops(shopList);
        const validIds = new Set(shopList.map((s) => s.id));
        if (!onCheckedShopIdsChange) {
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

  // Sync from App's lifted allShops when supplied
  useEffect(() => {
    if (allShops) {
      setShops(allShops);
    }
  }, [allShops]);

  // Initial fetch if parent didn't pass allShops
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
    const offShops = api.events.onShopsChanged(() => {
      void loadShops({ silent: true });
    });
    return () => {
      offShops();
    };
  }, [api, loadShops]);

  useEffect(() => {
    if (!starting && !status.running) {
      setStopping(false);
    }
  }, [starting, status.running]);

  // Poll trạng thái mỗi 700ms khi starting || status.running
  useEffect(() => {
    if (!starting && !status.running) return;
    const timer = window.setInterval(() => {
      void api.productMan
        .getLiveVideoUploadStatus()
        .then((next) => {
          if (startingRef.current && !next.running && next.runId === preStartRunIdRef.current) {
            return;
          }
          setStatus(next);
          if (
            (prevRunningRef.current && !next.running) ||
            next.totalFailed > prevTotalFailedRef.current
          ) {
            void loadHistory();
          }
          prevRunningRef.current = next.running;
          prevTotalFailedRef.current = next.totalFailed;
        })
        .catch(() => undefined);
    }, 700);
    return () => {
      window.clearInterval(timer);
    };
  }, [api, loadHistory, starting, status.running]);

  // Đồng bộ dấu hạn chế upload video vào localStorage & tự bỏ tick shop vừa bị đánh dấu restricted
  useEffect(() => {
    if (status.shops.length === 0) return;
    const uncheckShopIds = new Set<number>();

    setForm((prev) => {
      let changed = false;
      const nextMap = { ...prev.restrictedShopsByKey };
      const nowIso = new Date().toISOString();

      for (const row of status.shops) {
        const pid = row.profileId ?? status.profileId;
        if (pid === null || pid === undefined) continue;
        const key = restrictedShopKey(pid, row.rowKey);
        if (row.status === 'restricted') {
          const reason =
            row.summary ||
            'Shop đang bị hạn chế không upload được video (không thấy ô chọn file).';
          const existing = nextMap[key];
          if (!existing || existing.reason !== reason) {
            nextMap[key] = { reason, markedAt: nowIso };
            changed = true;
          }
          if (row.discoveredShopId > 0) {
            uncheckShopIds.add(row.discoveredShopId);
          }
        } else if (row.status === 'done' || row.publishedVideos > 0) {
          if (key in nextMap) {
            delete nextMap[key];
            changed = true;
          }
        }
      }

      return changed ? { ...prev, restrictedShopsByKey: nextMap } : prev;
    });

    if (uncheckShopIds.size > 0) {
      updateCheckedShopIds((prev) => {
        let changed = false;
        const next = new Set(prev);
        for (const id of uncheckShopIds) {
          if (next.delete(id)) {
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
  }, [status.profileId, status.shops, updateCheckedShopIds]);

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
        pool = { allIds: [], defaultIds: [] };
        map.set(s.profileId, pool);
      }
      pool.allIds.push(s.id);
      if (!form.restrictedShopsByKey[restrictedShopKey(s.profileId, s.rowKey)]) {
        pool.defaultIds!.push(s.id);
      }
    }
    return map;
  }, [form.restrictedShopsByKey, shops]);

  useEffect(() => {
    onPoolByProfileChange?.(poolByProfile);
  }, [onPoolByProfileChange, poolByProfile]);

  const excelSheets = scanResult?.usingExcel ? (scanResult.excelSheets ?? []) : [];

  const summaryBySheet = useMemo(() => {
    const map = new Map<string, PmLiveVideoSheetSummaryDto>();
    for (const s of scanResult?.excelSheetSummaries ?? []) {
      map.set(s.sheetName, s);
    }
    return map;
  }, [scanResult?.excelSheetSummaries]);

  const effectiveSheetByShopId = useMemo(() => {
    const map = new Map<number, string>();
    const validSet = new Set(excelSheets);
    for (const shop of shops) {
      if (!hasExcel || excelSheets.length === 0) {
        map.set(shop.id, '');
        continue;
      }
      const manual =
        form.manualSheetsByRowKey[sheetOverrideKey(shop.profileId, shop.rowKey)] ??
        form.manualSheetsByRowKey[shop.rowKey];
      if (manual && validSet.has(manual)) {
        map.set(shop.id, manual);
        continue;
      }
      const autoMatched = matchBulkSheetForShop(excelSheets, {
        shopName: shop.shopName,
        shopLogin: shop.shopLogin,
        rowKey: shop.rowKey,
        manualSheet: ''
      }).sheet;
      if (autoMatched) {
        map.set(shop.id, autoMatched);
        continue;
      }
      if (excelSheets.length === 1) {
        map.set(shop.id, excelSheets[0]);
        continue;
      }
      map.set(shop.id, '');
    }
    return map;
  }, [excelSheets, form.manualSheetsByRowKey, hasExcel, shops]);

  const progressByShopId = useMemo(() => {
    const map = new Map<number, PmLiveVideoShopProgressDto>();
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

  const selectedProfileJobs = useMemo<PmLiveVideoProfileJobInput[]>(() => {
    const byProfile = new Map<number, DiscoveredShopDto[]>();
    for (const s of shops) {
      if (!effectiveCheckedShopIds.has(s.id)) continue;
      const list = byProfile.get(s.profileId);
      if (list) list.push(s);
      else byProfile.set(s.profileId, [s]);
    }
    const jobs: PmLiveVideoProfileJobInput[] = [];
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
          label: shopDisplayName(s),
          sheet: effectiveSheetByShopId.get(s.id) || ''
        }))
      });
    }
    return jobs;
  }, [effectiveCheckedShopIds, effectiveSheetByShopId, profileNameById, shops, sortedProfiles]);

  const selectedTargets = useMemo(
    () => selectedProfileJobs.flatMap((job) => job.targets),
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

  const uploadedCodesByShopId = useMemo(() => {
    const map = new Map<number, Set<string>>();
    for (const shop of shops) {
      const { lookupKeys } = buildLiveVideoShopHistoryKeys({
        profileId: shop.profileId,
        rowKey: shop.rowKey,
        shopId: shop.shopId
      });
      const set = new Set<string>();
      for (const k of lookupKeys) {
        const list = historySnapshot.codesByShopKey[k];
        if (!list) continue;
        for (const c of list) {
          const norm = normalizeLiveVideoCodeKey(c);
          if (norm) set.add(norm);
        }
      }
      if (set.size > 0) {
        map.set(shop.id, set);
      }
    }
    return map;
  }, [historySnapshot.codesByShopKey, shops]);

  const failedCountByShopId = useMemo(() => {
    const map = new Map<number, number>();
    if (failedHistory.shops.length === 0) return map;
    const summaryByKey = new Map(failedHistory.shops.map((s) => [s.shopKey, s]));
    for (const shop of shops) {
      const { lookupKeys } = buildLiveVideoShopHistoryKeys({
        profileId: shop.profileId,
        rowKey: shop.rowKey,
        shopId: shop.shopId
      });
      const codes = new Set<string>();
      for (const k of lookupKeys) {
        const summary = summaryByKey.get(k);
        if (!summary) continue;
        for (const entry of summary.entries) {
          const norm = normalizeLiveVideoCodeKey(entry.code || entry.fileName);
          if (norm) codes.add(norm);
        }
      }
      if (codes.size > 0) {
        map.set(shop.id, codes.size);
      }
    }
    return map;
  }, [failedHistory.shops, shops]);

  const excelSelectionSummary = useMemo(() => {
    const validSet = new Set(excelSheets);
    let assignedShops = 0;
    let missingSheetShops = 0;
    let totalMatchedVideos = 0;
    let totalAlreadyUploaded = 0;
    let totalNewVideos = 0;
    let totalBatches = 0;
    let skippedAllShops = 0;
    const missingCodes: string[] = [];
    const oversizedFiles: string[] = [];
    const duplicateSkus: string[] = [];
    let previewSheetSummary: PmLiveVideoSheetSummaryDto | null = null;

    for (const t of selectedTargets) {
      const sn = t.sheet ?? '';
      if (!sn || !validSet.has(sn)) {
        missingSheetShops += 1;
        continue;
      }
      assignedShops += 1;
      const sum = summaryBySheet.get(sn);
      if (!sum) continue;
      if (!previewSheetSummary) previewSheetSummary = sum;
      totalMatchedVideos += sum.matchedCount;
      const uploadedSet = uploadedCodesByShopId.get(t.discoveredShopId);
      let alreadyUploaded = 0;
      if (uploadedSet && sum.matchedCodes && sum.matchedCodes.length > 0) {
        for (const code of sum.matchedCodes) {
          if (uploadedSet.has(normalizeLiveVideoCodeKey(code))) {
            alreadyUploaded += 1;
          }
        }
      }
      const newCount = Math.max(0, sum.matchedCount - alreadyUploaded);
      totalAlreadyUploaded += alreadyUploaded;
      totalNewVideos += newCount;
      const countForBatches = form.checkUploadHistory ? newCount : sum.matchedCount;
      if (form.checkUploadHistory && sum.matchedCount > 0 && newCount === 0) {
        skippedAllShops += 1;
      }
      totalBatches += countForBatches > 0 ? Math.ceil(countForBatches / effectiveBatchSize) : 0;
      for (const c of sum.missingCodes) {
        if (!missingCodes.includes(c)) missingCodes.push(c);
      }
      for (const o of sum.oversizedFiles) {
        if (!oversizedFiles.includes(o)) oversizedFiles.push(o);
      }
      for (const d of sum.duplicateSkus) {
        if (!duplicateSkus.includes(d)) duplicateSkus.push(d);
      }
    }

    if (!previewSheetSummary && excelSheets.length > 0) {
      previewSheetSummary = summaryBySheet.get(excelSheets[0]) ?? null;
    }

    return {
      assignedShops,
      missingSheetShops,
      totalMatchedVideos,
      totalAlreadyUploaded,
      totalNewVideos,
      skippedAllShops,
      totalBatches,
      missingCodes,
      oversizedFiles,
      duplicateSkus,
      previewSheetSummary
    };
  }, [
    effectiveBatchSize,
    excelSheets,
    form.checkUploadHistory,
    selectedTargets,
    summaryBySheet,
    uploadedCodesByShopId
  ]);

  const isBusy = starting || status.running;
  const excelReady = hasExcel && excelSheets.length > 0;
  const hasMissingSheetForChecked =
    selectedTargets.length > 0 && excelSelectionSummary.missingSheetShops > 0;
  const restrictedCountInProfile = useMemo(() => {
    if (!selectedProfile) return 0;
    let count = 0;
    for (const s of profileShops) {
      if (form.restrictedShopsByKey[restrictedShopKey(selectedProfile.id, s.rowKey)]) {
        count += 1;
      }
    }
    return count;
  }, [form.restrictedShopsByKey, profileShops, selectedProfile]);

  const handleToggleShop = (shopId: number) => {
    updateCheckedShopIds((prev) => {
      const next = new Set(prev);
      if (next.has(shopId)) next.delete(shopId);
      else next.add(shopId);
      return next;
    });
  };

  const handleSelectAll = () => {
    if (!selectedProfile) return;
    const allProfileIds = profileShops.map((s) => s.id);
    const selectable = filteredShops.filter(
      (s) => !form.restrictedShopsByKey[restrictedShopKey(selectedProfile.id, s.rowKey)]
    );
    if (filteredShops.length > 0 && selectable.length === 0) {
      updateCheckedShopIds((prev) => setSingleProfileCheckedShops(prev, allProfileIds, []));
      setNotice({
        level: 'warn',
        text: 'Tất cả shop đang lọc đều bị đánh dấu không upload được. Hãy bấm "Xoá dấu hạn chế" hoặc tick thủ công nếu muốn thử lại.'
      });
      return;
    }
    updateCheckedShopIds((prev) =>
      setSingleProfileCheckedShops(
        prev,
        allProfileIds,
        selectable.map((s) => s.id)
      )
    );
  };

  const handleClearSelection = () => {
    const allProfileIds = profileShops.map((s) => s.id);
    updateCheckedShopIds((prev) => setSingleProfileCheckedShops(prev, allProfileIds, []));
  };

  const handleClearRestrictedMarks = () => {
    if (!selectedProfile) return;
    const prefix = `${selectedProfile.id}:`;
    let removed = 0;
    setForm((prev) => {
      const nextMap: Record<string, RestrictedShopMark> = {};
      for (const [k, v] of Object.entries(prev.restrictedShopsByKey)) {
        if (k.startsWith(prefix)) {
          removed += 1;
        } else {
          nextMap[k] = v;
        }
      }
      return removed > 0 ? { ...prev, restrictedShopsByKey: nextMap } : prev;
    });
    if (removed > 0) {
      setNotice({ level: 'ok', text: `Đã xoá dấu hạn chế cho ${removed} shop.` });
    }
  };

  const handleSheetOverride = (shop: DiscoveredShopDto, nextSheet: string) => {
    const key = sheetOverrideKey(shop.profileId, shop.rowKey);
    setForm((prev) => {
      const nextMap = { ...prev.manualSheetsByRowKey };
      if (nextSheet) {
        nextMap[key] = nextSheet;
      } else {
        delete nextMap[key];
        delete nextMap[shop.rowKey];
      }
      return { ...prev, manualSheetsByRowKey: nextMap };
    });
  };

  const handleBatchSizeChange = (raw: string) => {
    setBatchSizeText(raw);
    const trimmed = raw.trim();
    if (!trimmed) return;
    const parsed = Number(trimmed);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 30) {
      setForm((prev) => (prev.batchSize === parsed ? prev : { ...prev, batchSize: parsed }));
    }
  };

  const handleBatchSizeBlur = () => {
    const clamped = clampBatchSize(batchSizeText);
    setBatchSizeText(String(clamped));
    setForm((prev) => (prev.batchSize === clamped ? prev : { ...prev, batchSize: clamped }));
  };

  const handleParallelCountChange = (raw: string) => {
    setParallelCountText(raw);
    const trimmed = raw.trim();
    if (!trimmed) return;
    const parsed = Number(trimmed);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 4) {
      setForm((prev) => (prev.parallelCount === parsed ? prev : { ...prev, parallelCount: parsed }));
    }
  };

  const handleParallelCountBlur = () => {
    const clamped = clampParallelCount(parallelCountText);
    setParallelCountText(String(clamped));
    setForm((prev) =>
      prev.parallelCount === clamped ? prev : { ...prev, parallelCount: clamped }
    );
  };

  const handleFromRowChange = (raw: string) => {
    setFromRowText(raw);
    const trimmed = raw.trim();
    if (!trimmed) {
      setForm((prev) => (prev.fromRow === 0 ? prev : { ...prev, fromRow: 0 }));
      return;
    }
    const parsed = Number(trimmed);
    if (Number.isInteger(parsed) && parsed >= 0) {
      setForm((prev) => (prev.fromRow === parsed ? prev : { ...prev, fromRow: parsed }));
    }
  };

  const handleFromRowBlur = () => {
    const norm = normalizeRowBound(fromRowText);
    setFromRowText(String(norm));
    setForm((prev) => (prev.fromRow === norm ? prev : { ...prev, fromRow: norm }));
  };

  const handleToRowChange = (raw: string) => {
    setToRowText(raw);
    const trimmed = raw.trim();
    if (!trimmed) {
      setForm((prev) => (prev.toRow === 0 ? prev : { ...prev, toRow: 0 }));
      return;
    }
    const parsed = Number(trimmed);
    if (Number.isInteger(parsed) && parsed >= 0) {
      setForm((prev) => (prev.toRow === parsed ? prev : { ...prev, toRow: parsed }));
    }
  };

  const handleToRowBlur = () => {
    const norm = normalizeRowBound(toRowText);
    setToRowText(String(norm));
    setForm((prev) => (prev.toRow === norm ? prev : { ...prev, toRow: norm }));
  };

  const handlePickFolder = async () => {
    try {
      const picked = await api.productMan.pickVideoFolder(trimmedVideoDir || undefined);
      if (picked) {
        hydratedSharedDirRef.current = true;
        setForm((prev) => ({ ...prev, videoDirectory: picked }));
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleOpenFolder = async () => {
    if (!trimmedVideoDir) return;
    try {
      const res = await api.productMan.openFolder(trimmedVideoDir);
      if (!res.ok && res.error) {
        onError(res.error);
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePickExcel = async () => {
    try {
      const picked = await api.productMan.pickWorkbook(sanitizedExcelPath || undefined);
      if (picked) {
        setForm((prev) => ({ ...prev, excelFilePath: picked }));
        void runScan(form.videoDirectory, picked, batchSizeText, fromRowText, toRowText);
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleClearExcel = () => {
    setForm((prev) => ({ ...prev, excelFilePath: '' }));
  };

  const handleOpenBrowser = async () => {
    try {
      await api.browser.showWindow();
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleStartUpload = async () => {
    if (selectedProfileJobs.length === 0 || isBusy) return;
    if (!trimmedVideoDir) {
      onError('Vui lòng chọn thư mục video (.mp4) trước khi Upload.');
      return;
    }
    if (!excelReady) {
      onError('Vui lòng chọn file Excel SKU - Tiêu đề (.xlsx) hợp lệ trước khi Upload.');
      return;
    }
    if (isRowRangeInvalid) {
      onError(
        `Dải dòng không hợp lệ: đến dòng (${effectiveToRow}) nhỏ hơn từ dòng (${effectiveFromRow}).`
      );
      return;
    }
    if (hasMissingSheetForChecked) {
      onError('Vui lòng chọn Sheet Excel hợp lệ cho tất cả shop đã tick trước khi Upload.');
      return;
    }

    const clampedBatch = clampBatchSize(batchSizeText);
    const clampedParallel = clampParallelCount(parallelCountText);
    const normFrom = normalizeRowBound(fromRowText);
    const normTo = normalizeRowBound(toRowText);
    setBatchSizeText(String(clampedBatch));
    setParallelCountText(String(clampedParallel));
    setFromRowText(String(normFrom));
    setToRowText(String(normTo));
    setForm((prev) =>
      prev.batchSize === clampedBatch &&
      prev.parallelCount === clampedParallel &&
      prev.fromRow === normFrom &&
      prev.toRow === normTo
        ? prev
        : {
            ...prev,
            batchSize: clampedBatch,
            parallelCount: clampedParallel,
            fromRow: normFrom,
            toRow: normTo
          }
    );

    const effectiveRunParallel = Math.min(clampedParallel, selectedProfileJobs.length);
    const isParallelRun = selectedProfileJobs.length > 1 && effectiveRunParallel > 1;

    const payload: PmLiveVideoUploadRunInput = {
      profileId: selectedProfileJobs[0].profileId,
      targets: selectedProfileJobs[0].targets,
      profileJobs: selectedProfileJobs,
      videoDirectory: trimmedVideoDir,
      videoCodesText: undefined,
      excelFilePath: sanitizedExcelPath,
      batchSize: clampedBatch,
      fromRow: normFrom,
      toRow: normTo,
      defaultTitle: undefined,
      hashtags: undefined,
      useFirstProductNameAsTitle: false,
      autoChainBatches: true,
      checkUploadHistory: form.checkUploadHistory,
      parallelCount: clampedParallel
    };

    preStartRunIdRef.current = status.runId ?? null;
    startingRef.current = true;
    prevRunningRef.current = true;
    prevTotalFailedRef.current = 0;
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
      parallelCount: effectiveRunParallel,
      completedAccounts: 0,
      activeProfileNames: [],
      profileProgress: selectedProfileJobs.map((j) => ({
        profileId: j.profileId,
        profileName: j.profileName ?? `#${j.profileId}`,
        status: 'pending',
        currentShopIndex: 0,
        totalShops: j.targets.length,
        completedShops: 0,
        restrictedShops: 0,
        skippedShops: 0,
        failedShops: 0,
        publishedVideos: 0,
        failedVideos: 0,
        skippedVideos: 0,
        currentFileName: '',
        phaseText: 'Chờ đến lượt...',
        error: null
      })),
      currentShopIndex: 0,
      totalShops: selectedTargets.length,
      currentBatchIndex: 0,
      totalBatches: 0,
      currentVideoIndex: 0,
      totalVideosInBatch: 0,
      currentFileName: '',
      phaseText: isParallelRun
        ? `Đang khởi chạy song song tối đa ${effectiveRunParallel}/${selectedProfileJobs.length} tài khoản (${selectedTargets.length} shop)…`
        : selectedProfileJobs.length > 1
          ? `Đang khởi chạy tuần tự ${selectedProfileJobs.length} tài khoản (${selectedTargets.length} shop)…`
          : 'Đang khởi chạy Upload Video (Live & Video)…'
    }));

    try {
      const finalStatus = await api.productMan.startLiveVideoUpload(payload);
      setStatus(finalStatus);
      prevRunningRef.current = finalStatus.running;
      prevTotalFailedRef.current = finalStatus.totalFailed;
      void loadHistory();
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

  const handleStopUpload = async () => {
    setStopping(true);
    setStatus((prev) => ({
      ...prev,
      phaseText: 'Đang dừng tức thời…',
      message: 'Đang dừng tức thời…'
    }));
    try {
      await api.productMan.stopLiveVideoUpload();
      setNotice({
        level: 'warn',
        text: 'Đã gửi yêu cầu dừng tức thời Upload Video (Live & Video).'
      });
    } catch (err) {
      setStopping(false);
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleClearSelectedHistory = async () => {
    if (isBusy || clearingHistory || selectedTargets.length === 0) return;
    if (
      !window.confirm(
        `Xoá lịch sử upload video của ${selectedTargets.length} shop đã tick? Các video đã đăng trước đó sẽ được phép đăng lại.`
      )
    ) {
      return;
    }
    setClearingHistory(true);
    try {
      const res = await api.productMan.clearLiveVideoUploadHistory({
        targets: selectedTargets.map((t) => ({
          profileId: t.profileId,
          rowKey: t.rowKey,
          shopId: t.shopId
        }))
      });
      setHistorySnapshot(res.snapshot);
      setNotice({
        level: 'ok',
        text: `Đã xoá lịch sử upload (${res.removedVideos} video / ${res.removedShops} shop).`
      });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setClearingHistory(false);
    }
  };

  const handleClearAllHistory = async () => {
    if (isBusy || clearingHistory || historySnapshot.totalVideos === 0) return;
    if (
      !window.confirm(
        `Xoá TOÀN BỘ lịch sử upload video (${historySnapshot.totalVideos} video / ${historySnapshot.totalShops} shop)?`
      )
    ) {
      return;
    }
    setClearingHistory(true);
    try {
      const res = await api.productMan.clearLiveVideoUploadHistory({ all: true });
      setHistorySnapshot(res.snapshot);
      setNotice({
        level: 'ok',
        text: `Đã xoá toàn bộ lịch sử upload (${res.removedVideos} video / ${res.removedShops} shop).`
      });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setClearingHistory(false);
    }
  };

  const handleCopyErrors = async () => {
    if (status.errorLines.length === 0) return;
    try {
      await navigator.clipboard.writeText(status.errorLines.join('\n'));
      showCopyNotice('ok', `Đã chép ${status.errorLines.length} dòng lỗi.`);
    } catch (err) {
      showCopyNotice(
        'warn',
        `Không chép được lỗi: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  };

  const handleCopySavedFailed = async () => {
    const lines: string[] = [];
    for (const shop of failedHistory.shops) {
      for (const entry of shop.entries) {
        lines.push(`[${entry.shopLabel}] ${entry.fileName}: ${entry.reason} (${entry.failedAt})`);
      }
    }
    if (lines.length === 0) return;
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      showCopyNotice('ok', `Đã chép ${lines.length} video lỗi đã lưu.`);
    } catch (err) {
      showCopyNotice(
        'warn',
        `Không chép được lỗi đã lưu: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  };

  const handleClearSelectedFailed = async () => {
    if (isBusy || clearingFailedHistory || selectedTargets.length === 0) return;
    if (
      !window.confirm(
        `Xoá danh sách video lỗi đã lưu của ${selectedTargets.length} shop đã tick?`
      )
    ) {
      return;
    }
    setClearingFailedHistory(true);
    try {
      const res = await api.productMan.clearLiveVideoFailedHistory({
        targets: selectedTargets.map((t) => ({
          profileId: t.profileId,
          rowKey: t.rowKey,
          shopId: t.shopId
        }))
      });
      setFailedHistory(res.snapshot);
      if (res.snapshot.totalVideos === 0) {
        setShowFailedDetails(false);
      }
      setNotice({
        level: 'ok',
        text: `Đã xoá lỗi đã lưu (${res.removedVideos} video / ${res.removedShops} shop).`
      });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setClearingFailedHistory(false);
    }
  };

  const handleClearAllFailed = async () => {
    if (isBusy || clearingFailedHistory || failedHistory.totalVideos === 0) return;
    if (
      !window.confirm(
        `Xoá TOÀN BỘ danh sách video lỗi đã lưu (${failedHistory.totalVideos} video / ${failedHistory.totalShops} shop)?`
      )
    ) {
      return;
    }
    setClearingFailedHistory(true);
    try {
      const res = await api.productMan.clearLiveVideoFailedHistory({ all: true });
      setFailedHistory(res.snapshot);
      setShowFailedDetails(false);
      setNotice({
        level: 'ok',
        text: `Đã xoá toàn bộ lỗi đã lưu (${res.removedVideos} video / ${res.removedShops} shop).`
      });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setClearingFailedHistory(false);
    }
  };

  const shopPercent =
    status.totalShops > 0
      ? Math.max(0, Math.min(100, Math.round((status.currentShopIndex / status.totalShops) * 100)))
      : 0;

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

      {/* Card 1 — Danh sách shop */}
      <section className="card">
        <div className="card-title-row" style={{ flexWrap: 'wrap' }}>
          <span className="card-title">
            1. Danh sách shop{selectedProfile ? ` — ${selectedProfile.name}` : ''} (
            {profileCheckedCount}/{profileShops.length} đã chọn)
            {showGlobalSelectionBadge
              ? ` · Tổng ${selectedProfileJobs.length} acc: ${selectedTargets.length} shop`
              : ''}
          </span>
          {restrictedCountInProfile > 0 && (
            <span className="av-status-pill restricted">
              {restrictedCountInProfile} shop không upload được
            </span>
          )}
        </div>

        {!selectedProfile ? (
          <div className="empty-profile-notice">
            Chọn một tài khoản ở cột bên trái để xem/chỉnh Sheet Excel (vẫn có thể tick nhiều acc
            trực tiếp ở cột TÀI KHOẢN).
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
              <button
                type="button"
                className="btn btn-xs"
                disabled={isBusy}
                onClick={handleSelectAll}
              >
                Chọn tất cả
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
                onClick={() => void loadShops({ silent: false })}
              >
                {loadingShops ? 'Đang tải…' : 'Làm mới'}
              </button>
              {restrictedCountInProfile > 0 && (
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  disabled={isBusy}
                  onClick={handleClearRestrictedMarks}
                >
                  Xoá dấu hạn chế ({restrictedCountInProfile})
                </button>
              )}
            </div>

            <div className="shop-list-wrap" style={{ maxHeight: 260 }}>
              <table className="shop-table">
                <thead>
                  <tr>
                    <th style={{ width: 28 }}></th>
                    <th>Shop</th>
                    <th style={{ width: 195 }}>Sheet Excel</th>
                    <th style={{ width: 136 }}>Trạng thái</th>
                    <th>Tóm tắt</th>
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
                      const checked = effectiveCheckedShopIds.has(shop.id);
                      const liveProg = progressByShopId.get(shop.id);
                      const persistedRestricted = selectedProfile
                        ? form.restrictedShopsByKey[
                            restrictedShopKey(selectedProfile.id, shop.rowKey)
                          ]
                        : undefined;
                      const selectedSheet = effectiveSheetByShopId.get(shop.id) ?? '';
                      const sheetSummary = selectedSheet
                        ? summaryBySheet.get(selectedSheet)
                        : undefined;
                      const failedCount = failedCountByShopId.get(shop.id) ?? 0;
                      const shopUploadedSet = uploadedCodesByShopId.get(shop.id);
                      let shopAlreadyUploaded = 0;
                      if (shopUploadedSet && sheetSummary?.matchedCodes) {
                        for (const code of sheetSummary.matchedCodes) {
                          if (shopUploadedSet.has(normalizeLiveVideoCodeKey(code))) {
                            shopAlreadyUploaded += 1;
                          }
                        }
                      }
                      const shopNewCount = sheetSummary
                        ? Math.max(0, sheetSummary.matchedCount - shopAlreadyUploaded)
                        : 0;
                      const sheetHint =
                        !liveProg && hasExcel && sheetSummary
                          ? trimmedVideoDir && scanResult?.ok
                            ? shopAlreadyUploaded > 0
                              ? form.checkUploadHistory
                                ? shopNewCount === 0
                                  ? `${shopNewCount}/${sheetSummary.matchedCount} video mới (${shopAlreadyUploaded} đã đăng — sẽ bỏ qua)`
                                  : `${shopNewCount}/${sheetSummary.matchedCount} video mới (${shopAlreadyUploaded} đã đăng) · ${Math.ceil(shopNewCount / effectiveBatchSize)} đợt`
                                : `${sheetSummary.matchedCount}/${sheetSummary.rowCount} video khớp (đăng lại cả ${shopAlreadyUploaded} đã đăng) · ${
                                    sheetSummary.matchedCount > 0
                                      ? Math.ceil(sheetSummary.matchedCount / effectiveBatchSize)
                                      : 0
                                  } đợt`
                              : `${sheetSummary.matchedCount}/${sheetSummary.rowCount} video khớp · ${
                                  sheetSummary.matchedCount > 0
                                    ? Math.ceil(sheetSummary.matchedCount / effectiveBatchSize)
                                    : 0
                                } đợt${
                                  sheetSummary.missingCodes.length > 0
                                    ? ` (thiếu ${sheetSummary.missingCodes.length})`
                                    : ''
                                }`
                            : `${sheetSummary.rowCount} dòng trong sheet`
                          : '';

                      return (
                        <tr
                          key={shop.id}
                          className={`av-shop-row ${
                            liveProg
                              ? `is-${liveProg.status}`
                              : persistedRestricted
                                ? 'is-restricted'
                                : ''
                          }`}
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
                            <select
                              className={`select pm-sheet-select ${
                                !excelReady
                                  ? ''
                                  : selectedSheet
                                    ? 'matched'
                                    : 'unmatched'
                              }`}
                              value={excelReady ? selectedSheet : ''}
                              disabled={isBusy || !excelReady}
                              aria-label={`Sheet Excel cho ${shopDisplayName(shop)}`}
                              onChange={(e) => handleSheetOverride(shop, e.target.value)}
                            >
                              {!excelReady ? (
                                <option value="">— Chọn file Excel trước —</option>
                              ) : (
                                <>
                                  <option value="">— Chọn sheet —</option>
                                  {excelSheets.map((sn) => {
                                    const sum = summaryBySheet.get(sn);
                                    const suffix = sum
                                      ? trimmedVideoDir && scanResult?.ok
                                        ? ` (${sum.matchedCount}/${sum.rowCount} video)`
                                        : ` (${sum.rowCount} dòng)`
                                      : '';
                                    return (
                                      <option key={sn} value={sn}>
                                        {sn}
                                        {suffix}
                                      </option>
                                    );
                                  })}
                                </>
                              )}
                            </select>
                          </td>
                          <td>
                            {liveProg ? (
                              <span className={`av-status-pill ${liveProg.status}`}>
                                {statusPillLabel(liveProg.status)}
                              </span>
                            ) : persistedRestricted ? (
                              <span
                                className="av-status-pill restricted"
                                title={persistedRestricted.reason}
                              >
                                Không upload được
                              </span>
                            ) : (
                              <span className="muted">Chờ</span>
                            )}
                            {failedCount > 0 && (
                              <span
                                className="av-status-pill failed"
                                style={{ marginLeft: 4 }}
                                title={`Còn ${failedCount} video lỗi đã lưu chưa đăng lại thành công`}
                              >
                                {failedCount} lỗi cũ
                              </span>
                            )}
                          </td>
                          <td style={{ fontSize: 11, wordBreak: 'break-word' }}>
                            {liveProg?.summary ||
                              liveProg?.stepLabel ||
                              persistedRestricted?.reason ||
                              sheetHint ||
                              '—'}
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

      {/* Card 2 — Cài đặt Upload Video (Live & Video) */}
      <section className="card">
        <div className="card-title-row" style={{ flexWrap: 'wrap' }}>
          <span className="card-title">2. Cài đặt Upload Video (Live &amp; Video)</span>
          <span className="muted" style={{ fontSize: 11 }}>
            Tiêu đề chỉ lấy từ file Excel · tối đa 30 video/đợt · tối đa 6 SP/video
          </span>
        </div>

        <div className="field">
          <label>Thư mục video (.mp4)</label>
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <input
              className="input mono"
              style={{ flex: 1, minWidth: 200 }}
              value={form.videoDirectory}
              disabled={isBusy}
              placeholder="VD: D:\shopee-videos"
              onChange={(e) => setForm((prev) => ({ ...prev, videoDirectory: e.target.value }))}
            />
            <button
              type="button"
              className="btn btn-xs"
              disabled={isBusy}
              onClick={() => void handlePickFolder()}
            >
              Chọn thư mục…
            </button>
            <button
              type="button"
              className="btn btn-xs"
              disabled={!trimmedVideoDir}
              onClick={() => void handleOpenFolder()}
            >
              Mở thư mục
            </button>
            <button
              type="button"
              className="btn btn-xs"
              disabled={(!trimmedVideoDir && !hasExcel) || scanning}
              onClick={() =>
                void runScan(
                  form.videoDirectory,
                  form.excelFilePath,
                  batchSizeText,
                  fromRowText,
                  toRowText
                )
              }
            >
              {scanning ? 'Đang quét…' : 'Quét lại'}
            </button>
          </div>
        </div>

        <div className="field">
          <label>File Excel SKU - Tiêu đề (.xlsx)</label>
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <input
              className="input mono"
              style={{ flex: 1, minWidth: 200 }}
              value={form.excelFilePath}
              disabled={isBusy}
              placeholder="Chọn file .xlsx gồm cột SKU - Tiêu đề (mỗi shop 1 sheet)"
              onChange={(e) => setForm((prev) => ({ ...prev, excelFilePath: e.target.value }))}
            />
            <button
              type="button"
              className="btn btn-xs"
              disabled={isBusy}
              onClick={() => void handlePickExcel()}
            >
              Chọn file Excel…
            </button>
            <button
              type="button"
              className="btn btn-xs"
              disabled={!hasExcel || scanning}
              onClick={() =>
                void runScan(
                  form.videoDirectory,
                  form.excelFilePath,
                  batchSizeText,
                  fromRowText,
                  toRowText
                )
              }
            >
              {scanning ? 'Đang đọc…' : 'Đọc lại Excel'}
            </button>
            {hasExcel && (
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                disabled={isBusy}
                onClick={handleClearExcel}
              >
                Xoá
              </button>
            )}
          </div>
        </div>

        <div className="pm-inline-form">
          <div className="field">
            <label>Từ dòng (0 = từ đầu)</label>
            <input
              type="number"
              min={0}
              className="input mono"
              value={fromRowText}
              disabled={isBusy}
              onChange={(e) => handleFromRowChange(e.target.value)}
              onBlur={handleFromRowBlur}
            />
          </div>
          <div className="field">
            <label>Đến dòng (0 = đến hết)</label>
            <input
              type="number"
              min={0}
              className="input mono"
              value={toRowText}
              disabled={isBusy}
              onChange={(e) => handleToRowChange(e.target.value)}
              onBlur={handleToRowBlur}
            />
          </div>
          <div className="field">
            <label>Số video xử lý 1 lần (1 – 30)</label>
            <input
              type="number"
              min={1}
              max={30}
              className="input mono"
              value={batchSizeText}
              disabled={isBusy}
              onChange={(e) => handleBatchSizeChange(e.target.value)}
              onBlur={handleBatchSizeBlur}
            />
          </div>
          <div className="field">
            <label>Chạy song song (1 – 4 acc)</label>
            <input
              type="number"
              min={1}
              max={4}
              className="input mono"
              value={parallelCountText}
              disabled={isBusy}
              onChange={(e) => handleParallelCountChange(e.target.value)}
              onBlur={handleParallelCountBlur}
            />
          </div>
        </div>
        <div className="muted" style={{ fontSize: 11 }}>
          Mỗi tài khoản vẫn chạy tuần tự từng shop (tách session riêng, không đăng nhầm shop); các
          tài khoản khác nhau chạy song song.
        </div>

        <div className="field">
          <label>Lịch sử upload (chống đăng trùng)</label>
          <div className="row-wrap" style={{ gap: 16, alignItems: 'center' }}>
            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                fontSize: 12,
                cursor: isBusy ? 'default' : 'pointer'
              }}
            >
              <input
                type="radio"
                name="liveVideoCheckHistory"
                checked={form.checkUploadHistory}
                disabled={isBusy}
                onChange={() =>
                  setForm((prev) => ({ ...prev, checkUploadHistory: true }))
                }
              />
              Check lịch sử upload (tự bỏ qua video đã đăng)
            </label>
            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                fontSize: 12,
                cursor: isBusy ? 'default' : 'pointer'
              }}
            >
              <input
                type="radio"
                name="liveVideoCheckHistory"
                checked={!form.checkUploadHistory}
                disabled={isBusy}
                onChange={() =>
                  setForm((prev) => ({ ...prev, checkUploadHistory: false }))
                }
              />
              Bỏ qua lịch sử upload (đăng lại cả video đã đăng)
            </label>
          </div>
          <div className="row-wrap" style={{ marginTop: 6, gap: 8, alignItems: 'center' }}>
            <span className="muted" style={{ fontSize: 11 }}>
              Đã lưu lịch sử: <strong>{historySnapshot.totalVideos}</strong> video /{' '}
              <strong>{historySnapshot.totalShops}</strong> shop
            </span>
            <button
              type="button"
              className="btn btn-xs"
              disabled={isBusy || clearingHistory || selectedTargets.length === 0}
              onClick={() => void handleClearSelectedHistory()}
            >
              Xoá lịch sử shop đã tick ({selectedTargets.length})
            </button>
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              disabled={isBusy || clearingHistory || historySnapshot.totalVideos === 0}
              onClick={() => void handleClearAllHistory()}
            >
              Xoá toàn bộ lịch sử ({historySnapshot.totalVideos})
            </button>
          </div>
        </div>

        {!hasExcel || !trimmedVideoDir ? (
          <div className="av-source-status hint">
            {!hasExcel && !trimmedVideoDir
              ? 'Vui lòng chọn Thư mục video (.mp4) và File Excel SKU - Tiêu đề (.xlsx). Mỗi shop đọc lần lượt từng đợt video cho đến hết sheet.'
              : !hasExcel
                ? 'Vui lòng chọn File Excel SKU - Tiêu đề (.xlsx) để nạp danh sách Sheet cho từng shop.'
                : 'Đã chọn File Excel — vui lòng chọn thêm Thư mục video (.mp4) để đối chiếu file.'}
          </div>
        ) : null}

        {hasExcel && scanResult && (
          <div
            className={`av-source-status ${
              excelSheets.length > 0 && (scanResult.ok || !trimmedVideoDir) ? 'ok' : 'err'
            }`}
          >
            {excelSheets.length === 0 ? (
              <span>⚠ {scanResult.error || 'Không đọc được sheet nào từ file Excel.'}</span>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span>
                  Đã đọc <strong>{excelSheets.length}</strong> sheet · Dải dòng:{' '}
                  <strong>{rowRangeLabel}</strong> · Shop đã tick:{' '}
                  <strong>
                    {excelSelectionSummary.assignedShops}/{selectedTargets.length}
                  </strong>{' '}
                  đã gán sheet
                  {selectedTargets.length > 0 && (
                    <>
                      {' '}
                      · Tổng{' '}
                      {form.checkUploadHistory && excelSelectionSummary.totalAlreadyUploaded > 0 ? (
                        <>
                          <strong>{excelSelectionSummary.totalNewVideos}</strong> video mới /{' '}
                          <strong>{excelSelectionSummary.totalMatchedVideos}</strong> khớp (bỏ qua{' '}
                          <strong>{excelSelectionSummary.totalAlreadyUploaded}</strong> đã đăng
                          {excelSelectionSummary.skippedAllShops > 0
                            ? `, ${excelSelectionSummary.skippedAllShops} shop sẽ bỏ qua`
                            : ''}
                          )
                        </>
                      ) : (
                        <>
                          <strong>{excelSelectionSummary.totalMatchedVideos}</strong> video khớp
                          {!form.checkUploadHistory &&
                          excelSelectionSummary.totalAlreadyUploaded > 0
                            ? ` (đăng lại cả ${excelSelectionSummary.totalAlreadyUploaded} video đã đăng)`
                            : ''}
                        </>
                      )}{' '}
                      · <strong>{excelSelectionSummary.totalBatches}</strong> đợt (tối đa{' '}
                      {effectiveBatchSize} video/lần).
                    </>
                  )}
                </span>
                {!scanResult.ok && scanResult.error && (
                  <span style={{ fontSize: 11 }}>⚠ {scanResult.error}</span>
                )}
                {hasMissingSheetForChecked && (
                  <span style={{ fontSize: 11 }}>
                    ⚠ Còn {excelSelectionSummary.missingSheetShops} shop đã tick chưa chọn Sheet
                    Excel hợp lệ.
                  </span>
                )}
                {excelSelectionSummary.previewSheetSummary &&
                  excelSelectionSummary.previewSheetSummary.previewItems.length > 0 && (
                    <div className="mono" style={{ fontSize: 11 }}>
                      Mẫu ({excelSelectionSummary.previewSheetSummary.sheetName}):{' '}
                      {excelSelectionSummary.previewSheetSummary.previewItems
                        .slice(0, 4)
                        .map((item) => `${item.fileName} → "${item.title || '(trống)'}"`)
                        .join(' | ')}
                    </div>
                  )}
                {excelSelectionSummary.missingCodes.length > 0 && (
                  <span style={{ fontSize: 11 }}>
                    ⚠ Thiếu file .mp4 cho mã:{' '}
                    {excelSelectionSummary.missingCodes.slice(0, 12).join(', ')}
                    {excelSelectionSummary.missingCodes.length > 12
                      ? `, +${excelSelectionSummary.missingCodes.length - 12}`
                      : ''}
                  </span>
                )}
                {excelSelectionSummary.oversizedFiles.length > 0 && (
                  <span style={{ fontSize: 11 }}>
                    ⚠ Vượt quá 1GB (bỏ qua): {excelSelectionSummary.oversizedFiles.join(', ')}
                  </span>
                )}
                {excelSelectionSummary.duplicateSkus.length > 0 && (
                  <span style={{ fontSize: 11 }}>
                    ⚠ SKU trùng trong sheet (giữ dòng đầu):{' '}
                    {excelSelectionSummary.duplicateSkus.slice(0, 12).join(', ')}
                    {excelSelectionSummary.duplicateSkus.length > 12
                      ? `, +${excelSelectionSummary.duplicateSkus.length - 12}`
                      : ''}
                  </span>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Card 3 — Điều khiển & Tiến độ trực tiếp */}
      <section className="card">
        <div className="card-title-row">
          <span className="card-title">3. Điều khiển &amp; Tiến độ trực tiếp</span>
          {status.running && <span className="av-status-pill running">Đang chạy</span>}
        </div>

        <div className="row-wrap" style={{ alignItems: 'center' }}>
          <button
            type="button"
            className="btn btn-primary"
            disabled={
              isBusy ||
              selectedProfileJobs.length === 0 ||
              !trimmedVideoDir ||
              !excelReady ||
              isRowRangeInvalid ||
              hasMissingSheetForChecked
            }
            onClick={() => void handleStartUpload()}
          >
            {isBusy
              ? 'Đang Upload…'
              : selectedProfileJobs.length > 1 && effectiveParallelCount > 1
                ? `Upload song song (${selectedProfileJobs.length} acc · tối đa ${Math.min(effectiveParallelCount, selectedProfileJobs.length)} luồng · ${selectedTargets.length} shop)`
                : selectedProfileJobs.length > 1
                  ? `Upload (${selectedProfileJobs.length} acc · ${selectedTargets.length} shop)`
                  : 'Upload'}
          </button>
          <button
            type="button"
            className="btn btn-stop-now"
            disabled={!isBusy || stopping}
            onClick={() => void handleStopUpload()}
          >
            {stopping ? 'Đang dừng…' : 'Dừng tức thời'}
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => void handleOpenBrowser()}
          >
            Mở Trình duyệt
          </button>
        </div>

        {isRowRangeInvalid && (
          <div className="muted" style={{ fontSize: 11, color: 'var(--fg-danger)' }}>
            Dải dòng không hợp lệ: đến dòng ({effectiveToRow}) nhỏ hơn từ dòng ({effectiveFromRow}).
          </div>
        )}

        {hasMissingSheetForChecked && (
          <div className="muted" style={{ fontSize: 11, color: 'var(--fg-danger)' }}>
            Vui lòng chọn Sheet Excel hợp lệ cho {excelSelectionSummary.missingSheetShops} shop đã
            tick trước khi bấm Upload.
          </div>
        )}

        <div className={`progress-banner ${status.needsHuman ? 'human' : ''}`}>
          {status.needsHuman ? '⚠ ' : ''}
          {status.phaseText || status.message || 'Sẵn sàng'}
        </div>

        <div className="av-progress-meta">
          {(status.totalAccounts ?? 0) > 1 && (status.parallelCount ?? 1) > 1 ? (
            <span>
              Acc:{' '}
              <strong>
                {status.completedAccounts ?? 0}/{status.totalAccounts}
              </strong>{' '}
              xong
              {status.activeProfileNames && status.activeProfileNames.length > 0
                ? ` · Đang chạy: ${status.activeProfileNames.join(', ')}`
                : ''}
            </span>
          ) : (status.totalAccounts ?? 0) > 1 ? (
            <span>
              Acc:{' '}
              <strong>
                {status.currentAccountIndex ?? 0}/{status.totalAccounts}
              </strong>
              {status.currentProfileName ? ` (${status.currentProfileName})` : ''}
            </span>
          ) : null}
          <span>
            Shop: <strong>{status.currentShopIndex}/{status.totalShops}</strong>
          </span>
          <span>
            Đợt: <strong>{status.currentBatchIndex}/{status.totalBatches}</strong>
          </span>
          {(status.running || status.totalVideosInBatch > 0 || status.currentFileName) && (
            <span className="mono">
              Video {status.currentVideoIndex}/{status.totalVideosInBatch}
              {status.currentFileName ? ` — ${status.currentFileName}` : ''}
            </span>
          )}
        </div>

        <div className="pm-progress-track" aria-label="Tiến độ shop Upload Video">
          <div className="pm-progress-fill" style={{ width: `${shopPercent}%` }} />
        </div>

        {status.profileProgress && status.profileProgress.length > 1 && (
          <div className="ord-profile-progress-grid">
            {status.profileProgress.map((pp) => {
              const badgeMeta: Record<
                PmLiveVideoProfileRunState,
                { label: string; className: string }
              > = {
                pending: { label: 'Chờ', className: 'ord-badge ord-badge-muted' },
                running: {
                  label:
                    pp.totalShops > 0
                      ? `Đang chạy ${pp.currentShopIndex}/${pp.totalShops}`
                      : 'Đang chạy',
                  className: 'ord-badge ord-badge-info'
                },
                done: { label: 'Hoàn tất', className: 'ord-badge ord-badge-ok' },
                needs_human: { label: '⚠ Cần xử lý', className: 'ord-badge ord-badge-warn' },
                failed: { label: 'Lỗi', className: 'ord-badge ord-badge-danger' },
                stopped: { label: 'Đã dừng', className: 'ord-badge ord-badge-muted' }
              };
              const meta = badgeMeta[pp.status] ?? badgeMeta.pending;
              const videoStats =
                pp.publishedVideos > 0 || pp.failedVideos > 0
                  ? ` · ${pp.publishedVideos} đăng${pp.failedVideos > 0 ? `, ${pp.failedVideos} lỗi` : ''}`
                  : '';
              return (
                <div
                  key={pp.profileId}
                  className={`ord-profile-progress-card is-${pp.status}`}
                >
                  <div className="ord-profile-progress-head">
                    <span className="ord-profile-progress-name" title={pp.profileName}>
                      {pp.profileName}
                    </span>
                    <span className={meta.className}>{meta.label}</span>
                  </div>
                  <div className="ord-profile-progress-phase">
                    {pp.error || pp.phaseText || '—'}
                    {videoStats}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <div
          className="av-kpi-row"
          style={{ gridTemplateColumns: 'repeat(4, minmax(0, 1fr))' }}
        >
          <div className="av-kpi-card ok">
            <div className="kpi-val">{status.totalPublished}</div>
            <div className="kpi-label">Video đã đăng</div>
          </div>
          <div className="av-kpi-card skip">
            <div className="kpi-val">{status.totalSkipped ?? 0}</div>
            <div className="kpi-label">Bỏ qua (lịch sử)</div>
          </div>
          <div className="av-kpi-card err">
            <div className="kpi-val">{status.totalFailed}</div>
            <div className="kpi-label">Video lỗi</div>
          </div>
          <div className="av-kpi-card skip">
            <div className="kpi-val">{status.restrictedShops}</div>
            <div className="kpi-label">Shop không upload được</div>
          </div>
        </div>

        <div className="shop-list-wrap" style={{ maxHeight: 240 }}>
          <table className="shop-table">
            <thead>
              <tr>
                <th>Shop</th>
                <th>Trạng thái</th>
                <th className="av-num-col">Đã đăng</th>
                <th className="av-num-col">Bỏ qua</th>
                <th className="av-num-col">Lỗi</th>
                <th className="av-num-col">Đợt</th>
                <th>Tóm tắt</th>
              </tr>
            </thead>
            <tbody>
              {status.shops.length === 0 ? (
                <tr>
                  <td colSpan={7} className="muted" style={{ textAlign: 'center', padding: 12 }}>
                    Chưa có lượt Upload Video nào.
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
                        {row.sheet ? ` [${row.sheet}]` : ''}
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
                    <td className="av-num-col">{row.publishedVideos}</td>
                    <td className="av-num-col">{row.skippedVideos ?? 0}</td>
                    <td className="av-num-col">{row.failedVideos}</td>
                    <td className="av-num-col">{row.batchesRun}</td>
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
            onClick={() => void handleCopyErrors()}
          >
            Chép lỗi ({status.errorLines.length})
          </button>
          {copyNotice && (
            <span className={`av-copy-notice ${copyNotice.level}`}>{copyNotice.text}</span>
          )}
        </div>

        <div
          style={{
            marginTop: 10,
            padding: 10,
            borderRadius: 6,
            border: '1px solid var(--border)',
            background: 'var(--bg-section)',
            display: 'flex',
            flexDirection: 'column',
            gap: 8
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <div style={{ fontSize: 12, fontWeight: 600 }}>
              Video lỗi đã lưu: {failedHistory.totalVideos} video / {failedHistory.totalShops} shop
            </div>
            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              Tự động lưu xuống máy (không mất khi tắt app) và tự xoá khi đăng lại thành công.
            </div>
          </div>

          <div className="row-wrap" style={{ gap: 8, alignItems: 'center' }}>
            <button
              type="button"
              className="btn btn-xs"
              disabled={failedHistory.totalVideos === 0}
              onClick={() => setShowFailedDetails((prev) => !prev)}
            >
              {showFailedDetails
                ? 'Ẩn chi tiết'
                : `Xem chi tiết (${failedHistory.totalVideos})`}
            </button>
            <button
              type="button"
              className="btn btn-xs"
              disabled={failedHistory.totalVideos === 0}
              onClick={() => void handleCopySavedFailed()}
            >
              Chép lỗi đã lưu ({failedHistory.totalVideos})
            </button>
            <button
              type="button"
              className="btn btn-xs"
              disabled={isBusy || clearingFailedHistory || selectedTargets.length === 0}
              onClick={() => void handleClearSelectedFailed()}
            >
              Xoá lỗi shop đã tick ({selectedTargets.length})
            </button>
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              disabled={isBusy || clearingFailedHistory || failedHistory.totalVideos === 0}
              onClick={() => void handleClearAllFailed()}
            >
              Xoá toàn bộ lỗi đã lưu
            </button>
          </div>

          {showFailedDetails && failedHistory.shops.length > 0 && (
            <div
              style={{
                maxHeight: 240,
                overflowY: 'auto',
                border: '1px solid var(--border)',
                borderRadius: 4,
                padding: 8,
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
                background: 'var(--bg-card)'
              }}
            >
              {failedHistory.shops.map((shop) => (
                <div
                  key={shop.shopKey}
                  style={{ display: 'flex', flexDirection: 'column', gap: 4 }}
                >
                  <div
                    style={{
                      fontSize: 12,
                      fontWeight: 600,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      flexWrap: 'wrap'
                    }}
                  >
                    <span>{shop.shopLabel}</span>
                    {shop.profileName && (
                      <span style={{ fontSize: 11, fontWeight: 400, color: 'var(--text-muted)' }}>
                        ({shop.profileName})
                      </span>
                    )}
                    <span className="av-status-pill failed">{shop.failedCount} lỗi</span>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2, paddingLeft: 8 }}>
                    {shop.entries.map((entry) => (
                      <div
                        key={`${shop.shopKey}-${entry.code}`}
                        style={{
                          fontSize: 11,
                          display: 'flex',
                          gap: 6,
                          alignItems: 'baseline',
                          flexWrap: 'wrap',
                          borderBottom: '1px solid var(--border-row)',
                          paddingBottom: 2
                        }}
                      >
                        <span className="mono" style={{ fontWeight: 600 }}>
                          {entry.fileName}
                        </span>
                        <span style={{ color: 'var(--fg-danger)', wordBreak: 'break-word' }}>
                          {entry.reason}
                        </span>
                        <span style={{ color: 'var(--text-muted)', marginLeft: 'auto' }}>
                          {formatFailedTime(entry.failedAt)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {status.summaryText && <pre className="pm-result-pre">{status.summaryText}</pre>}
      </section>
    </div>
  );
}
