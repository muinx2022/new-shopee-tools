import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BrowserProfileDto,
  DeleteLiveRunResultDto,
  DeleteRequestInfoDto,
  DiscoveredShopDto,
  DraftActionResultDto,
  ExportGridRowInput,
  FlowProgressState,
  HubSellerShopInfoDto,
  HubSellerShopProductDto,
  OrdersShopDto,
  PmAutoDeleteWorkerStatusDto,
  PmProfileRowKeysJobInput,
  ProductManDraftAction,
  SellerShopSaleItemDto,
  SellerShopSalesEvaluationDto,
  SyncLatestSnapshotResultDto
} from '@new-shopee-tools/shared-contracts';
import { setSingleProfileCheckedShops } from '../components/acc-shop-selection';
import { resolveProfileScopedXemProgress } from '../flow-status-utils';
import { analyzeSnapshotProducts } from '../product-man-utils';
import {
  buildProfileUnifiedShops,
  findUnclaimedHubShops,
  formatPriceRange,
  formatShortDate,
  formatShortDateTime,
  splitViolationReason,
  statusBadgeMeta,
  suggestOrdersShop,
  violationTypeLabel,
  type PmDataSource,
  type PmProductFilter,
  type PmShopFilter,
  type PmViolationSubFilter,
  type UnifiedProductRow,
  type UnifiedShopRow
} from './types';

const PAGE_SIZE = 50;
const MAX_DELETE_ITEMS = 1000;

interface SyncDeleteSubTabProps {
  profiles?: BrowserProfileDto[];
  allLocalShops?: DiscoveredShopDto[];
  selectedProfile: BrowserProfileDto;
  shops: DiscoveredShopDto[];
  shopSearch: string;
  onShopSearchChange: (val: string) => void;
  selectedRowKeys: Set<string>;
  onSelectedRowKeysChange: React.Dispatch<React.SetStateAction<Set<string>>>;
  syncCheckedShopIds?: Set<number>;
  onSyncCheckedShopIdsChange?: React.Dispatch<React.SetStateAction<Set<number>>>;
  pushToHub: boolean;
  onPushToHubChange: (val: boolean) => void;
  inspectedShop: DiscoveredShopDto | null;
  onInspectLocalShop: (shop: DiscoveredShopDto | null) => void;
  inspectedSnapshot: SyncLatestSnapshotResultDto | null;
  progress: FlowProgressState;
  onRefreshShops: (profileId: number) => Promise<void>;
  onSelectProfileId?: (profileId: number | null) => void;
  onProfilesMutated?: () => void | Promise<void>;
  onRunUiAction: (label: string, fn: () => Promise<unknown>) => Promise<void>;
  onError: (msg: string | null) => void;
}

function deleteStatusBadge(status: DeleteRequestInfoDto['status']): {
  label: string;
  className: string;
} {
  switch (status) {
    case 'pending':
      return { label: 'Chờ xoá', className: 'badge badge-stage' };
    case 'done':
      return { label: 'Đã xong', className: 'badge badge-live' };
    case 'unconfirmed':
      return { label: 'Cần xác nhận lại', className: 'badge badge-vp' };
    case 'cancelled':
      return { label: 'Đã huỷ', className: 'badge badge-draft' };
  }
}

export function SyncDeleteSubTab({
  profiles,
  allLocalShops: allLocalShopsProp,
  selectedProfile,
  shops,
  shopSearch,
  onShopSearchChange,
  selectedRowKeys: _selectedRowKeys,
  onSelectedRowKeysChange: _onSelectedRowKeysChange,
  syncCheckedShopIds: syncCheckedShopIdsProp,
  onSyncCheckedShopIdsChange,
  pushToHub,
  onPushToHubChange,
  inspectedShop,
  onInspectLocalShop,
  inspectedSnapshot,
  progress,
  onRefreshShops,
  onSelectProfileId,
  onProfilesMutated,
  onRunUiAction,
  onError
}: SyncDeleteSubTabProps): React.ReactElement {
  const api = window.shopeeApp;
  const xemBusyIds = progress.busyModuleProfiles?.xem ?? progress.busyProfileIds ?? [];
  const xemOrProfileBusy = progress.running || xemBusyIds.includes(selectedProfile.id);
  const displayProgress = useMemo(
    () => resolveProfileScopedXemProgress(progress, selectedProfile.id),
    [progress, selectedProfile.id]
  );

  // Data source: Local SQLite snapshot vs Hub
  const [dataSource, setDataSource] = useState<PmDataSource>('local');
  const [hubShops, setHubShops] = useState<HubSellerShopInfoDto[]>([]);
  const [allLocalShops, setAllLocalShops] = useState<DiscoveredShopDto[]>([]);
  const [hubBusy, setHubBusy] = useState(false);
  const [hubError, setHubError] = useState<string | null>(null);
  const [hubLoaded, setHubLoaded] = useState(false);
  const [creatingDirectShopId, setCreatingDirectShopId] = useState<number | null>(null);

  const [ordersShops, setOrdersShops] = useState<OrdersShopDto[]>([]);
  const [ordersLoaded, setOrdersLoaded] = useState(false);
  const [ordersBusy, setOrdersBusy] = useState(false);
  const [ordersPickId, setOrdersPickId] = useState<string>('');
  const [ordersNotice, setOrdersNotice] = useState<string | null>(null);

  const [pendingRequests, setPendingRequests] = useState<DeleteRequestInfoDto[]>([]);

  // Draft batch state (preserves GĐ 2.1)
  const [localSyncCheckedShopIds, setLocalSyncCheckedShopIds] = useState<Set<number>>(
    () => new Set()
  );
  const effectiveSyncCheckedShopIds = syncCheckedShopIdsProp ?? localSyncCheckedShopIds;
  const updateSyncCheckedShopIds = onSyncCheckedShopIdsChange ?? setLocalSyncCheckedShopIds;
  const [syncAfterDraft, setSyncAfterDraft] = useState(true);
  const [pendingDraftConfirm, setPendingDraftConfirm] = useState<{
    action: ProductManDraftAction;
    profileJobs: PmProfileRowKeysJobInput[];
  } | null>(null);
  const [lastDraftResult, setLastDraftResult] = useState<DraftActionResultDto | null>(null);

  // Shop filters
  const [pmShopFilter, setPmShopFilter] = useState<PmShopFilter>('all');

  // Selected shop (supports Hub-only shops too)
  const [selectedHubShopId, setSelectedHubShopId] = useState<number | null>(null);

  // Hub products for selected shop
  const [hubProducts, setHubProducts] = useState<HubSellerShopProductDto[]>([]);
  const [hubProductsBusy, setHubProductsBusy] = useState(false);
  const [hubProductsError, setHubProductsError] = useState<string | null>(null);

  // Sales / Unsold filter
  const [unsoldEnabled, setUnsoldEnabled] = useState(false);
  const [daysPreset, setDaysPreset] = useState<'30' | '60' | '90' | 'custom'>('30');
  const [customDays, setCustomDays] = useState('45');
  const [salesEval, setSalesEval] = useState<SellerShopSalesEvaluationDto | null>(null);
  const [salesBusy, setSalesBusy] = useState(false);
  const [salesError, setSalesError] = useState<string | null>(null);

  // Product filters & pagination
  const [productFilter, setProductFilter] = useState<PmProductFilter>('all');
  const [violationSubFilter, setViolationSubFilter] = useState<PmViolationSubFilter>('all');
  const [dupSkuOnly, setDupSkuOnly] = useState(false);
  const [showSelectedOnly, setShowSelectedOnly] = useState(false);
  const [productSearch, setProductSearch] = useState('');
  const [page, setPage] = useState(1);

  // Delete Live state
  const [selectedItemIds, setSelectedItemIds] = useState<Set<number>>(new Set());
  const [deleteCurrent, setDeleteCurrent] = useState<DeleteRequestInfoDto | null>(null);
  const [deleteCurrentBusy, setDeleteCurrentBusy] = useState(false);
  const [deleteActionShopId, setDeleteActionShopId] = useState<number | null>(null);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [typedDeleteCount, setTypedDeleteCount] = useState('');
  const [mergeWithPending, setMergeWithPending] = useState(false);
  const [lastDeleteResult, setLastDeleteResult] = useState<DeleteLiveRunResultDto | null>(null);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const [exportBusy, setExportBusy] = useState(false);

  // Background auto-delete worker (Hub pending-delete-requests)
  const [autoDeleteStatus, setAutoDeleteStatus] = useState<PmAutoDeleteWorkerStatusDto | null>(null);
  const [autoDeleteToggling, setAutoDeleteToggling] = useState(false);
  const [autoDeleteError, setAutoDeleteError] = useState<string | null>(null);

  const hubProdReqRef = useRef(0);
  const salesReqRef = useRef(0);
  const deleteCurReqRef = useRef(0);
  const selectedProfileIdRef = useRef(selectedProfile.id);
  selectedProfileIdRef.current = selectedProfile.id;
  const activeShopIdRef = useRef<number | null>(null);

  const effectiveDays = useMemo(() => {
    const raw = daysPreset === 'custom' ? Number(customDays) : Number(daysPreset);
    return Number.isFinite(raw) ? Math.floor(raw) : 0;
  }, [daysPreset, customDays]);

  const loadHubOverview = useCallback(async () => {
    setHubBusy(true);
    setHubError(null);
    try {
      const [hShops, oShops, pReqs, allLocal] = await Promise.all([
        api.productMan.listHubShops(),
        api.productMan.listOrdersShops(),
        api.productMan.listPendingDeleteRequests(),
        api.shops.list().catch(() => [] as DiscoveredShopDto[])
      ]);
      setHubShops(hShops);
      setOrdersShops(oShops);
      setPendingRequests(pReqs);
      setAllLocalShops(allLocal);
      setHubLoaded(true);
      setOrdersLoaded(true);
    } catch (err) {
      setHubError(err instanceof Error ? err.message : String(err));
    } finally {
      setHubBusy(false);
    }
  }, [api]);

  const loadOrdersShopsOnly = useCallback(async () => {
    if (ordersLoaded || ordersBusy) return;
    setOrdersBusy(true);
    try {
      const list = await api.productMan.listOrdersShops();
      setOrdersShops(list);
      setOrdersLoaded(true);
      if (!hubLoaded) {
        const [hShops, pReqs, allLocal] = await Promise.all([
          api.productMan.listHubShops().catch(() => [] as HubSellerShopInfoDto[]),
          api.productMan.listPendingDeleteRequests().catch(() => [] as DeleteRequestInfoDto[]),
          api.shops.list().catch(() => [] as DiscoveredShopDto[])
        ]);
        if (hShops.length > 0) {
          setHubShops(hShops);
          setHubLoaded(true);
        }
        setPendingRequests(pReqs);
        setAllLocalShops(allLocal);
      }
    } catch (err) {
      setHubError(err instanceof Error ? err.message : String(err));
    } finally {
      setOrdersBusy(false);
    }
  }, [api, ordersLoaded, ordersBusy, hubLoaded]);

  const loadDeleteCurrent = useCallback(
    async (shopId: number) => {
      const reqId = ++deleteCurReqRef.current;
      setDeleteCurrentBusy(true);
      try {
        const cur = await api.productMan.getDeleteCurrent(shopId);
        if (deleteCurReqRef.current !== reqId || activeShopIdRef.current !== shopId) return;
        setDeleteCurrent(cur);
      } catch {
        if (deleteCurReqRef.current !== reqId || activeShopIdRef.current !== shopId) return;
        setDeleteCurrent(null);
      } finally {
        if (deleteCurReqRef.current === reqId) {
          setDeleteCurrentBusy(false);
        }
      }
    },
    [api]
  );

  const loadHubProductsForShop = useCallback(
    async (shopId: number) => {
      const reqId = ++hubProdReqRef.current;
      setHubProductsBusy(true);
      setHubProductsError(null);
      try {
        const items = await api.productMan.listHubProducts(shopId);
        if (hubProdReqRef.current !== reqId || activeShopIdRef.current !== shopId) return;
        setHubProducts(items);
      } catch (err) {
        if (hubProdReqRef.current !== reqId || activeShopIdRef.current !== shopId) return;
        setHubProducts([]);
        setHubProductsError(err instanceof Error ? err.message : String(err));
      } finally {
        if (hubProdReqRef.current === reqId) {
          setHubProductsBusy(false);
        }
      }
    },
    [api]
  );

  // Reset per-profile draft state on profile change
  useEffect(() => {
    setPendingDraftConfirm(null);
    setLastDraftResult(null);
    setSelectedHubShopId(null);
    setSelectedItemIds(new Set());
    setDeleteConfirmOpen(false);
    setLastDeleteResult(null);
    setExportNotice(null);
  }, [selectedProfile.id]);

  // Load & subscribe to Hub auto-delete background worker status
  useEffect(() => {
    let active = true;
    const loadWorkerStatus = () => {
      void api.productMan
        .getAutoDeleteWorkerStatus()
        .then((st) => {
          if (active) {
            setAutoDeleteStatus(st);
            setAutoDeleteError(null);
          }
        })
        .catch(() => {
          // Sidecar may not be ready yet
        });
    };
    void api.sidecar
      .getStatus()
      .then((s) => {
        if (active && s.connected) loadWorkerStatus();
      })
      .catch(() => undefined);
    const offSidecar = api.events.onSidecarStatus((s) => {
      if (s.connected) loadWorkerStatus();
    });
    const offWorker = api.events.onPmAutoDeleteStatus((st) => {
      if (active) {
        setAutoDeleteStatus(st);
        setAutoDeleteError(null);
      }
    });
    return () => {
      active = false;
      offSidecar();
      offWorker();
    };
  }, [api]);

  const handleToggleAutoDeleteWorker = async (nextEnabled: boolean) => {
    setAutoDeleteToggling(true);
    setAutoDeleteError(null);
    try {
      const st = await api.productMan.setAutoDeleteWorkerEnabled(nextEnabled);
      setAutoDeleteStatus(st);
    } catch (err) {
      setAutoDeleteError(err instanceof Error ? err.message : String(err));
    } finally {
      setAutoDeleteToggling(false);
    }
  };

  // Load Hub data when switching to Hub source
  useEffect(() => {
    if (dataSource === 'hub' && !hubLoaded && !hubBusy) {
      void loadHubOverview();
    }
  }, [dataSource, hubLoaded, hubBusy, loadHubOverview]);

  // Keep cross-profile local shop ownership fresh while Hub data is loaded
  useEffect(() => {
    if (!hubLoaded) return;
    let active = true;
    const offShops = api.events.onShopsChanged(() => {
      void api.shops
        .list()
        .then((list) => {
          if (active) setAllLocalShops(list);
        })
        .catch(() => undefined);
    });
    return () => {
      active = false;
      offShops();
    };
  }, [api, hubLoaded]);

  const unclaimedHubShops = useMemo(
    () => (dataSource === 'hub' && hubLoaded ? findUnclaimedHubShops(hubShops, allLocalShops) : []),
    [dataSource, hubLoaded, hubShops, allLocalShops]
  );

  const handleCreateDirectProfileFromHubShop = async (shop: HubSellerShopInfoDto) => {
    const shopName = (shop.name ?? '').trim() || `shop-${shop.shopId}`;
    setCreatingDirectShopId(shop.shopId);
    onError(null);
    try {
      const saved = await api.profiles.save({
        id: null,
        name: shopName,
        lane: 'xem',
        loginType: 'direct',
        subaccountUser: null,
        notes: 'Tạo từ shop Hub'
      });
      await onProfilesMutated?.();
      onSelectProfileId?.(saved.id);
    } catch (err) {
      onError(
        `Tạo acc Vào thẳng thất bại: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setCreatingDirectShopId(null);
    }
  };

  const hubByShopId = useMemo(
    () => new Map(hubShops.map((h) => [h.shopId, h])),
    [hubShops]
  );
  const pendingByShopId = useMemo(
    () => new Set(pendingRequests.filter((r) => r.status === 'pending').map((r) => r.shopId)),
    [pendingRequests]
  );

  const unifiedShops = useMemo<UnifiedShopRow[]>(
    () =>
      buildProfileUnifiedShops({
        dataSource,
        profileId: selectedProfile.id,
        profileShops: shops,
        hubShops,
        pendingDeleteShopIds: pendingByShopId,
        allLocalShops
      }),
    [dataSource, selectedProfile.id, shops, hubShops, pendingByShopId, allLocalShops]
  );

  const totals = useMemo(() => {
    let live = 0;
    let draft = 0;
    let violation = 0;
    let reviewing = 0;
    for (const s of unifiedShops) {
      if (!s.lastSyncAt) continue;
      live += s.liveCount;
      draft += s.draftCount;
      violation += s.violationCount;
      reviewing += s.reviewingCount;
    }
    return { shopCount: unifiedShops.length, live, draft, violation, reviewing };
  }, [unifiedShops]);

  const filteredShops = useMemo(() => {
    const q = shopSearch.trim().toLowerCase();
    return unifiedShops.filter((s) => {
      if (pmShopFilter === 'hasDraft' && s.draftCount <= 0) return false;
      if (pmShopFilter === 'hasViolation' && s.violationCount <= 0) return false;
      if (!q) return true;
      return (
        (s.shopName ?? '').toLowerCase().includes(q) ||
        (s.shopLogin ?? '').toLowerCase().includes(q) ||
        (s.rowKey ?? '').toLowerCase().includes(q) ||
        String(s.shopId ?? '').includes(q)
      );
    });
  }, [unifiedShops, shopSearch, pmShopFilter]);

  const activeShopRow = useMemo<UnifiedShopRow | null>(() => {
    if (selectedHubShopId !== null) {
      const foundHub = unifiedShops.find((s) => s.shopId === selectedHubShopId);
      if (foundHub) return foundHub;
    }
    if (inspectedShop) {
      return (
        unifiedShops.find((s) => s.localId === inspectedShop.id) ??
        (inspectedShop.shopId !== null
          ? unifiedShops.find((s) => s.shopId === inspectedShop.shopId) ?? null
          : null)
      );
    }
    return null;
  }, [selectedHubShopId, inspectedShop, unifiedShops]);

  const activeShopId = activeShopRow?.shopId ?? null;
  activeShopIdRef.current = activeShopId;
  const deleteActionBusy = deleteActionShopId !== null && deleteActionShopId === activeShopId;
  const activeRowKey = activeShopRow?.rowKey ?? null;
  const activeHubShop = activeShopId !== null ? hubByShopId.get(activeShopId) ?? null : null;
  const linkedOrdersShopId = salesEval?.linked
    ? salesEval.ordersShopId ?? activeHubShop?.ordersShopId ?? null
    : activeHubShop?.ordersShopId ?? null;

  // Reset product selection & sales when switching selected shop
  useEffect(() => {
    setSelectedItemIds(new Set());
    setDeleteConfirmOpen(false);
    setTypedDeleteCount('');
    setMergeWithPending(false);
    setSalesEval(null);
    setSalesError(null);
    setOrdersNotice(null);
    setExportNotice(null);
    setPage(1);
    setShowSelectedOnly(false);
    if (activeShopId !== null) {
      void loadDeleteCurrent(activeShopId);
      void loadOrdersShopsOnly();
      if (dataSource === 'hub') {
        void loadHubProductsForShop(activeShopId);
      }
    } else {
      deleteCurReqRef.current += 1;
      hubProdReqRef.current += 1;
      setDeleteCurrent(null);
      setHubProducts([]);
    }
  }, [activeShopId, dataSource, loadDeleteCurrent, loadOrdersShopsOnly, loadHubProductsForShop]);

  // Keep orders dropdown synced with current link
  useEffect(() => {
    setOrdersPickId(linkedOrdersShopId ? String(linkedOrdersShopId) : '');
  }, [linkedOrdersShopId, activeShopId]);

  const suggestedOrdersShop = useMemo(
    () =>
      suggestOrdersShop(activeShopRow?.shopName, activeShopRow?.shopLogin, ordersShops),
    [activeShopRow?.shopName, activeShopRow?.shopLogin, ordersShops]
  );

  const rawProducts = useMemo<UnifiedProductRow[]>(() => {
    if (dataSource === 'hub') {
      return hubProducts.map((it) => ({
        ...it,
        goneAt: it.goneAt ?? null,
        firstSeenAt: it.firstSeenAt ?? null,
        syncedAt: it.syncedAt ?? null
      }));
    }
    const localItems = inspectedSnapshot?.sampleItems ?? [];
    const syncedAt = inspectedSnapshot?.summary?.finishedAt ?? inspectedSnapshot?.summary?.createdAt ?? null;
    return localItems.map((it) => ({
      ...it,
      goneAt: null,
      firstSeenAt: null,
      syncedAt
    }));
  }, [dataSource, hubProducts, inspectedSnapshot]);

  const salesByItemId = useMemo(() => {
    const map = new Map<number, SellerShopSaleItemDto>();
    for (const item of salesEval?.items ?? []) {
      map.set(item.itemId, item);
    }
    return map;
  }, [salesEval]);

  const unsoldIdSet = useMemo(
    () => new Set(salesEval?.unsoldItemIds ?? []),
    [salesEval]
  );

  const salesReadyForCurrentDays = Boolean(
    salesEval?.linked && salesEval.windowDays === effectiveDays && effectiveDays >= 30 && effectiveDays <= 365
  );

  const activeNonGoneProducts = useMemo(
    () => rawProducts.filter((it) => !it.goneAt),
    [rawProducts]
  );

  const productAnalysis = useMemo(
    () => analyzeSnapshotProducts(activeNonGoneProducts),
    [activeNonGoneProducts]
  );

  const statusCounts = useMemo(() => {
    let gone = 0;
    for (const it of rawProducts) {
      if (it.goneAt) gone++;
    }
    return {
      all: rawProducts.length,
      live: productAnalysis.live,
      draft: productAnalysis.draft,
      violation: productAnalysis.violation,
      reviewing: productAnalysis.reviewing,
      gone,
      dupSku: productAnalysis.duplicateLiveCount
    };
  }, [rawProducts, productAnalysis]);

  const filteredProducts = useMemo(() => {
    const q = productSearch.trim().toLowerCase();
    return rawProducts.filter((it) => {
      const isGone = Boolean(it.goneAt);
      const st = (it.status ?? '').trim().toLowerCase();

      if (showSelectedOnly && !selectedItemIds.has(it.itemId)) return false;

      if (unsoldEnabled) {
        if (isGone || st !== 'live') return false;
        if (!salesReadyForCurrentDays || !unsoldIdSet.has(it.itemId)) return false;
      } else {
        if (productFilter === 'gone') {
          if (!isGone) return false;
        } else if (productFilter !== 'all') {
          if (isGone || st !== productFilter) return false;
          if (productFilter === 'violation' && violationSubFilter !== 'all') {
            if ((it.violationType ?? '').trim().toLowerCase() !== violationSubFilter) {
              return false;
            }
          }
        }
      }

      if (dupSkuOnly && !productAnalysis.duplicateLiveItemIds.has(it.itemId)) {
        return false;
      }

      if (!q) return true;
      return (
        (it.parentSku ?? '').toLowerCase().includes(q) ||
        (it.name ?? '').toLowerCase().includes(q) ||
        String(it.itemId).includes(q) ||
        (it.violationReason ?? '').toLowerCase().includes(q)
      );
    });
  }, [
    rawProducts,
    showSelectedOnly,
    selectedItemIds,
    unsoldEnabled,
    salesReadyForCurrentDays,
    unsoldIdSet,
    productFilter,
    violationSubFilter,
    dupSkuOnly,
    productAnalysis,
    productSearch
  ]);

  const eligibleFilteredIds = useMemo(
    () =>
      filteredProducts
        .filter((it) => !it.goneAt && (it.status ?? '').trim().toLowerCase() === 'live')
        .map((it) => it.itemId),
    [filteredProducts]
  );

  const hiddenSelectedCount = useMemo(() => {
    if (selectedItemIds.size === 0) return 0;
    const visible = new Set(filteredProducts.map((it) => it.itemId));
    let hidden = 0;
    for (const id of selectedItemIds) {
      if (!visible.has(id)) hidden++;
    }
    return hidden;
  }, [selectedItemIds, filteredProducts]);

  // Pagination
  const totalPages = Math.max(1, Math.ceil(filteredProducts.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pagedProducts = useMemo(() => {
    const start = (safePage - 1) * PAGE_SIZE;
    return filteredProducts.slice(start, start + PAGE_SIZE);
  }, [filteredProducts, safePage]);

  useEffect(() => {
    setPage(1);
  }, [productFilter, violationSubFilter, dupSkuOnly, unsoldEnabled, showSelectedOnly, productSearch]);

  const handleSelectShopRow = (row: UnifiedShopRow) => {
    if (row.localId !== null) {
      const localShop = shops.find((s) => s.id === row.localId) ?? null;
      onInspectLocalShop(localShop);
      setSelectedHubShopId(row.shopId);
    } else {
      onInspectLocalShop(null);
      setSelectedHubShopId(row.shopId);
    }
  };

  const effectiveAllLocalShops = useMemo(() => {
    if (allLocalShopsProp && allLocalShopsProp.length > 0) return allLocalShopsProp;
    if (allLocalShops.length > 0) return allLocalShops;
    return shops;
  }, [allLocalShops, allLocalShopsProp, shops]);

  const sortedProfiles = useMemo(() => {
    const list =
      profiles && profiles.length > 0 ? [...profiles] : [selectedProfile];
    list.sort((a, b) => a.name.localeCompare(b.name, 'vi'));
    return list;
  }, [profiles, selectedProfile]);

  const profileNameById = useMemo(
    () => new Map(sortedProfiles.map((p) => [p.id, p.name])),
    [sortedProfiles]
  );

  const selectedProfileJobs = useMemo<PmProfileRowKeysJobInput[]>(() => {
    const byProfile = new Map<number, string[]>();
    for (const s of effectiveAllLocalShops) {
      if (!effectiveSyncCheckedShopIds.has(s.id)) continue;
      const list = byProfile.get(s.profileId);
      if (list) list.push(s.rowKey);
      else byProfile.set(s.profileId, [s.rowKey]);
    }
    const jobs: PmProfileRowKeysJobInput[] = [];
    const seen = new Set<number>();
    const orderedIds = [
      ...sortedProfiles.map((p) => p.id),
      ...[...byProfile.keys()].filter((id) => !sortedProfiles.some((p) => p.id === id))
    ];
    for (const pid of orderedIds) {
      if (seen.has(pid)) continue;
      seen.add(pid);
      const rowKeys = byProfile.get(pid);
      if (!rowKeys || rowKeys.length === 0) continue;
      jobs.push({
        profileId: pid,
        profileName: profileNameById.get(pid) ?? `#${pid}`,
        rowKeys
      });
    }
    return jobs;
  }, [effectiveAllLocalShops, effectiveSyncCheckedShopIds, profileNameById, sortedProfiles]);

  const totalCheckedCount = useMemo(
    () => selectedProfileJobs.reduce((acc, j) => acc + j.rowKeys.length, 0),
    [selectedProfileJobs]
  );

  const profileCheckedCount = useMemo(() => {
    let count = 0;
    for (const s of shops) {
      if (effectiveSyncCheckedShopIds.has(s.id)) count += 1;
    }
    return count;
  }, [effectiveSyncCheckedShopIds, shops]);

  const showGlobalSelectionBadge =
    selectedProfileJobs.length > 1 || totalCheckedCount > profileCheckedCount;

  const toggleShopCheck = (localId: number) => {
    updateSyncCheckedShopIds((prev) => {
      const next = new Set(prev);
      if (next.has(localId)) next.delete(localId);
      else next.add(localId);
      return next;
    });
  };

  const selectableShops = useMemo(
    () => filteredShops.filter((s) => s.rowKey !== null && s.localId !== null),
    [filteredShops]
  );

  const toggleAllVisibleShops = () => {
    if (selectableShops.length === 0) return;
    const allProfileLocalIds = shops.map((s) => s.id);
    const visibleIds = selectableShops.map((s) => s.localId!);
    const allSelected = visibleIds.every((id) => effectiveSyncCheckedShopIds.has(id));
    updateSyncCheckedShopIds((prev) => {
      if (allSelected) {
        const dropSet = new Set(visibleIds);
        const remaining = allProfileLocalIds.filter(
          (id) => prev.has(id) && !dropSet.has(id)
        );
        return setSingleProfileCheckedShops(prev, allProfileLocalIds, remaining);
      }
      const nextProfileIds = new Set(allProfileLocalIds.filter((id) => prev.has(id)));
      for (const id of visibleIds) nextProfileIds.add(id);
      return setSingleProfileCheckedShops(prev, allProfileLocalIds, [...nextProfileIds]);
    });
  };

  const pendingConfirmShops = useMemo(() => {
    if (!pendingDraftConfirm) return [];
    const byProfileAndKey = new Map(
      effectiveAllLocalShops.map((s) => [`${s.profileId}:${s.rowKey}`, s] as const)
    );
    const items: Array<{
      key: string;
      profileName: string;
      shopName: string;
      draftText: string;
    }> = [];
    for (const job of pendingDraftConfirm.profileJobs) {
      const pName = job.profileName ?? profileNameById.get(job.profileId) ?? `#${job.profileId}`;
      for (const rk of job.rowKeys) {
        const found = byProfileAndKey.get(`${job.profileId}:${rk}`);
        items.push({
          key: `${job.profileId}:${rk}`,
          profileName: pName,
          shopName: found?.shopName || rk,
          draftText: found?.lastSyncAt ? `${found.draftCount} nháp` : 'chưa đồng bộ'
        });
      }
    }
    return items;
  }, [effectiveAllLocalShops, pendingDraftConfirm, profileNameById]);

  const handleConfirmDraftAction = async () => {
    if (!pendingDraftConfirm || pendingDraftConfirm.profileJobs.length === 0) return;
    const { action, profileJobs } = pendingDraftConfirm;
    const primaryProfileId = profileJobs[0].profileId;
    const primaryRowKeys = profileJobs[0].rowKeys;
    const reqProfileId = selectedProfile.id;
    setPendingDraftConfirm(null);
    onError(null);
    try {
      const res =
        action === 'publish'
          ? await api.productMan.publishDrafts(primaryProfileId, primaryRowKeys, {
              pushToHub,
              syncAfter: syncAfterDraft,
              profileJobs
            })
          : await api.productMan.deleteDrafts(primaryProfileId, primaryRowKeys, {
              pushToHub,
              syncAfter: syncAfterDraft,
              profileJobs
            });
      if (selectedProfileIdRef.current !== reqProfileId) return;
      setLastDraftResult(res);
      if (!res.ok) {
        onError((res.summaryText || res.message).split('\n')[0] || res.message);
      }
    } catch (err) {
      if (selectedProfileIdRef.current !== reqProfileId) return;
      onError(
        `${action === 'publish' ? 'Hiển thị bản nháp' : 'Xoá bản nháp'}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  };

  const handleRefresh = async () => {
    await onRefreshShops(selectedProfile.id);
    if (dataSource === 'hub' || hubLoaded) {
      await loadHubOverview();
      if (activeShopId !== null && dataSource === 'hub') {
        await loadHubProductsForShop(activeShopId);
      }
    }
    if (activeShopId !== null) {
      await loadDeleteCurrent(activeShopId);
    }
  };

  const handleSetOrdersShop = async (nextOrdersShopId: number | null) => {
    if (activeShopId === null) return;
    setOrdersBusy(true);
    setOrdersNotice(null);
    setHubError(null);
    try {
      await api.productMan.setOrdersShop(activeShopId, nextOrdersShopId);
      setOrdersNotice(
        nextOrdersShopId === null
          ? 'Đã bỏ ghép shop Check Đơn.'
          : `Đã ghép với shop Check Đơn #${nextOrdersShopId}.`
      );
      setSalesEval(null);
      await loadHubOverview();
    } catch (err) {
      setHubError(`Ghép shop Check Đơn lỗi: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setOrdersBusy(false);
    }
  };

  const handleLoadSales = async () => {
    if (activeShopId === null) return;
    const reqId = ++salesReqRef.current;
    setSalesBusy(true);
    setSalesError(null);
    try {
      const daysParam = unsoldEnabled ? effectiveDays : null;
      if (daysParam !== null && (daysParam < 30 || daysParam > 365)) {
        setSalesError('Số ngày phải từ 30 đến 365.');
        setSalesBusy(false);
        return;
      }
      const res = await api.productMan.getSales(
        activeShopId,
        daysParam,
        activeShopRow?.shopName ?? null
      );
      if (salesReqRef.current !== reqId) return;
      setSalesEval(res);
      if (!res.linked) {
        setSalesError('Shop này chưa được ghép với shop Check Đơn.');
      }
    } catch (err) {
      if (salesReqRef.current !== reqId) return;
      setSalesEval(null);
      setSalesError(err instanceof Error ? err.message : String(err));
    } finally {
      if (salesReqRef.current === reqId) {
        setSalesBusy(false);
      }
    }
  };

  const toggleItemSelected = (itemId: number) => {
    setSelectedItemIds((prev) => {
      const next = new Set(prev);
      if (next.has(itemId)) next.delete(itemId);
      else next.add(itemId);
      return next;
    });
  };

  const selectAllFilteredEligible = () => {
    setSelectedItemIds((prev) => {
      const next = new Set(prev);
      for (const id of eligibleFilteredIds) next.add(id);
      return next;
    });
  };

  const clearSelectedItems = () => {
    setSelectedItemIds(new Set());
    setShowSelectedOnly(false);
    setDeleteConfirmOpen(false);
  };

  const deleteRequestBlockedReason = useMemo(() => {
    if (activeShopId === null) return 'Chưa có shopId.';
    if (selectedItemIds.size === 0) return 'Chưa chọn SP nào.';
    if (selectedItemIds.size > MAX_DELETE_ITEMS) return `Vượt trần ${MAX_DELETE_ITEMS} SP một yêu cầu.`;
    if (unsoldEnabled) {
      if (effectiveDays < 30 || effectiveDays > 365) return 'Số ngày phải từ 30 đến 365.';
      if (!salesReadyForCurrentDays) return 'Cần tải số liệu bán đúng số ngày trước khi yêu cầu xoá.';
      if ((salesEval?.warnings?.length ?? 0) > 0) {
        return 'Có cảnh báo dữ liệu đơn — xử lý cảnh báo hoặc tắt bộ lọc không bán được để xoá thủ công.';
      }
    }
    return null;
  }, [activeShopId, selectedItemIds.size, unsoldEnabled, effectiveDays, salesReadyForCurrentDays, salesEval]);

  const parsedTypedCount = useMemo(() => {
    const trimmed = typedDeleteCount.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }, [typedDeleteCount]);

  const typedConfirmValid = useMemo(() => {
    if (parsedTypedCount === null) return false;
    if (deleteCurrent?.status === 'pending' && mergeWithPending) {
      return true;
    }
    return parsedTypedCount === selectedItemIds.size;
  }, [parsedTypedCount, deleteCurrent?.status, mergeWithPending, selectedItemIds.size]);

  const handleSubmitDeleteRequest = async () => {
    if (activeShopId === null || !typedConfirmValid || parsedTypedCount === null) return;
    const reqShopId = activeShopId;
    const reqProfileId = selectedProfile.id;
    setDeleteActionShopId(reqShopId);
    onError(null);
    setLastDeleteResult(null);
    try {
      const isMerging = deleteCurrent?.status === 'pending' && mergeWithPending;
      const created = await api.productMan.createDeleteRequest({
        shopId: reqShopId,
        itemIds: [...selectedItemIds],
        days: unsoldEnabled ? effectiveDays : 0,
        mode: unsoldEnabled ? 'unsold' : 'manual',
        confirmedCount: parsedTypedCount,
        mergeWithPending: isMerging
      });
      if (selectedProfileIdRef.current === reqProfileId && activeShopIdRef.current === reqShopId) {
        setDeleteCurrent(created);
        setDeleteConfirmOpen(false);
        setTypedDeleteCount('');
        setMergeWithPending(false);
        setSelectedItemIds(new Set());
      }
      const pReqs = await api.productMan.listPendingDeleteRequests().catch(() => null);
      if (pReqs) setPendingRequests(pReqs);
    } catch (err) {
      if (selectedProfileIdRef.current === reqProfileId && activeShopIdRef.current === reqShopId) {
        onError(`Tạo yêu cầu xoá thất bại: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      setDeleteActionShopId((cur) => (cur === reqShopId ? null : cur));
    }
  };

  const handleCancelDeleteRequest = async () => {
    if (activeShopId === null || !deleteCurrent) return;
    const reqShopId = activeShopId;
    const reqProfileId = selectedProfile.id;
    setDeleteActionShopId(reqShopId);
    onError(null);
    try {
      const cancelled = await api.productMan.cancelDeleteRequest(reqShopId, deleteCurrent.requestId);
      if (selectedProfileIdRef.current === reqProfileId && activeShopIdRef.current === reqShopId) {
        setDeleteCurrent(cancelled);
      }
      const pReqs = await api.productMan.listPendingDeleteRequests().catch(() => null);
      if (pReqs) setPendingRequests(pReqs);
    } catch (err) {
      if (selectedProfileIdRef.current === reqProfileId && activeShopIdRef.current === reqShopId) {
        onError(`Huỷ yêu cầu xoá thất bại: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      setDeleteActionShopId((cur) => (cur === reqShopId ? null : cur));
    }
  };

  const handleRunDeleteLive = async () => {
    if (activeShopId === null || !activeRowKey) return;
    const reqProfileId = selectedProfile.id;
    const reqShopId = activeShopId;
    const reqRowKey = activeRowKey;
    setDeleteActionShopId(reqShopId);
    onError(null);
    setLastDeleteResult(null);
    try {
      const res = await api.productMan.runDeleteLive(reqProfileId, reqRowKey, reqShopId, {
        syncAfter: true,
        pushToHub
      });
      if (selectedProfileIdRef.current === reqProfileId && activeShopIdRef.current === reqShopId) {
        setLastDeleteResult(res);
        await loadDeleteCurrent(reqShopId);
        if (dataSource === 'hub') {
          await loadHubProductsForShop(reqShopId);
        }
      }
      const pReqs = await api.productMan.listPendingDeleteRequests().catch(() => null);
      if (pReqs) setPendingRequests(pReqs);
    } catch (err) {
      if (selectedProfileIdRef.current === reqProfileId && activeShopIdRef.current === reqShopId) {
        onError(`Chạy xoá SP lỗi: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      setDeleteActionShopId((cur) => (cur === reqShopId ? null : cur));
    }
  };

  const handleReconfirmDeleteLive = async () => {
    if (activeShopId === null || !activeRowKey) return;
    const reqProfileId = selectedProfile.id;
    const reqShopId = activeShopId;
    const reqRowKey = activeRowKey;
    setDeleteActionShopId(reqShopId);
    onError(null);
    setLastDeleteResult(null);
    try {
      const res = await api.productMan.reconfirmDeleteLive(reqProfileId, reqRowKey, reqShopId);
      if (selectedProfileIdRef.current === reqProfileId && activeShopIdRef.current === reqShopId) {
        setLastDeleteResult(res);
        await loadDeleteCurrent(reqShopId);
        if (dataSource === 'hub') {
          await loadHubProductsForShop(reqShopId);
        }
      }
      const pReqs = await api.productMan.listPendingDeleteRequests().catch(() => null);
      if (pReqs) setPendingRequests(pReqs);
    } catch (err) {
      if (selectedProfileIdRef.current === reqProfileId && activeShopIdRef.current === reqShopId) {
        onError(`Xác nhận lại lần xoá lỗi: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      setDeleteActionShopId((cur) => (cur === reqShopId ? null : cur));
    }
  };

  const handleOpenSellerCentreShop = () => {
    if (activeRowKey) {
      void onRunUiAction('Mở shop', () => api.flows.openShop(selectedProfile.id, activeRowKey));
      return;
    }
    void onRunUiAction('Mở Seller Centre', () =>
      api.browser.openUrl(selectedProfile.id, 'https://banhang.shopee.vn/portal/product/list/live/all')
    );
  };

  const handleExportExcel = async () => {
    if (!activeShopRow) return;
    setExportBusy(true);
    setExportNotice(null);
    onError(null);
    try {
      const filterLabel = unsoldEnabled
        ? `khong-ban-${effectiveDays}n`
        : dupSkuOnly
          ? 'trung-sku'
          : productFilter === 'all'
            ? 'tat-ca'
            : productFilter;

      const rows: ExportGridRowInput[] = filteredProducts.map((it) => {
        const sale = salesByItemId.get(it.itemId);
        const viol = splitViolationReason(it.violationReason);
        const isDup = productAnalysis.duplicateLiveItemIds.has(it.itemId);
        const badge = statusBadgeMeta(it.status, it.goneAt);
        const lastSoldText = sale
          ? sale.lastSoldAt
            ? undefined
            : sale.noSku
              ? 'Không có SKU'
              : sale.orderCount > 0
                ? 'Không rõ giờ'
                : 'Chưa bán'
          : undefined;
        return {
          itemId: it.itemId,
          name: it.name ?? null,
          sku: it.parentSku ?? null,
          sourceItemId: null,
          duplicateText: isDup ? 'Trùng SKU' : null,
          statusText: badge.label,
          violationCompact: viol.short || null,
          violationTypeText: violationTypeLabel(it.violationType) || null,
          violationKindText: it.violationKind ?? null,
          violationReason: it.violationReason ?? null,
          violationDeadline: it.violationDeadline ?? null,
          priceMin: typeof it.priceMin === 'number' && Number.isFinite(it.priceMin) ? Math.round(it.priceMin) : null,
          priceMax: typeof it.priceMax === 'number' && Number.isFinite(it.priceMax) ? Math.round(it.priceMax) : null,
          stock: typeof it.stock === 'number' && Number.isFinite(it.stock) ? Math.round(it.stock) : null,
          firstSeenAt: it.firstSeenAt ?? null,
          lastSoldAt: sale?.lastSoldAt ?? null,
          lastSoldText,
          orderCount: sale ? sale.orderCount : null,
          createdAt: it.createdAt ?? null,
          modifiedAt: it.modifiedAt ?? null,
          syncedAt: it.syncedAt ?? null
        };
      });

      const res = await api.productMan.exportGridXlsx({
        shopName: activeShopRow.shopName || activeShopRow.rowKey || `shop-${activeShopRow.shopId ?? ''}`,
        filterLabel,
        columns: {
          status: true,
          violationCompact: true,
          violationDetail: true,
          price: true,
          stock: true,
          sales: Boolean(salesEval?.linked),
          created: true,
          modified: true
        },
        rows
      });
      if (res.cancelled) {
        setExportNotice('Đã huỷ xuất file.');
      } else if (res.ok) {
        setExportNotice(`✓ ${res.message}`);
      } else {
        onError(res.message);
      }
    } catch (err) {
      onError(`Xuất Excel thất bại: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setExportBusy(false);
    }
  };

  return (
    <>
      {/* Header row with source toggle + active account open button */}
      <div className="row-wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <div className="pm-source-toggle" role="group" aria-label="Nguồn dữ liệu Product Man">
          <button
            type="button"
            className={`filter-pill ${dataSource === 'local' ? 'active' : ''}`}
            onClick={() => setDataSource('local')}
          >
            Snapshot máy này
          </button>
          <button
            type="button"
            className={`filter-pill ${dataSource === 'hub' ? 'active' : ''}`}
            onClick={() => setDataSource('hub')}
          >
            Dữ liệu Hub
          </button>
        </div>
        <div className="row-wrap" style={{ alignItems: 'center', gap: 6 }}>
          <span className="badge badge-lane" title={`Tài khoản đang xem: ${selectedProfile.name}`}>
            {selectedProfile.name}
          </span>
          {selectedProfile.loginType === 'direct' ? (
            <button
              type="button"
              className="btn btn-xs btn-shopee"
              title="Mở thẳng Kênh Người Bán (https://banhang.shopee.vn/)"
              disabled={xemOrProfileBusy}
              onClick={() =>
                void onRunUiAction('Mở Kênh Bán Hàng', () =>
                  api.browser.openPortalShop(selectedProfile.id)
                )
              }
            >
              Mở Kênh Bán Hàng
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-xs btn-shopee"
              title="Mở Subaccount, vào thẳng danh sách shop (/portal/shop) và tự động đọc danh sách shop"
              disabled={xemOrProfileBusy}
              onClick={() =>
                void onRunUiAction('Mở Subaccount', () =>
                  api.browser.openSubaccount(selectedProfile.id)
                )
              }
            >
              Mở Subaccount
            </button>
          )}
        </div>
      </div>

      {hubError && (
        <div className="error-banner" role="alert">
          <span style={{ flex: 1 }}>Hub: {hubError}</span>
          <button type="button" className="btn btn-xs btn-ghost" onClick={() => setHubError(null)}>
            ×
          </button>
        </div>
      )}

      {unclaimedHubShops.length > 0 && (
        <div
          className="snapshot-box"
          role="region"
          aria-label="Shop Hub chưa gắn tài khoản trên máy này"
        >
          <div style={{ fontSize: 11, fontWeight: 600, marginBottom: 4 }}>
            Shop Hub chưa gắn tài khoản ({unclaimedHubShops.length})
          </div>
          <div className="row-wrap" style={{ gap: 6 }}>
            {unclaimedHubShops.map((shop) => {
              const label = (shop.name ?? '').trim() || `shop-${shop.shopId}`;
              const isBusy = creatingDirectShopId === shop.shopId;
              return (
                <div
                  key={shop.shopId}
                  className="row"
                  style={{ gap: 4, alignItems: 'center', fontSize: 11 }}
                >
                  <span>{label}</span>
                  <button
                    type="button"
                    className="btn btn-xs btn-primary"
                    disabled={creatingDirectShopId !== null}
                    onClick={() => void handleCreateDirectProfileFromHubShop(shop)}
                  >
                    {isBusy ? 'Đang tạo...' : '+ Tạo acc Vào thẳng'}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* KPI Bar */}
      <div className="kpi-grid">
        <div className="kpi-item">
          <div className="kpi-val">{totals.shopCount}</div>
          <div className="kpi-label">Shop</div>
        </div>
        <div className="kpi-item">
          <div className="kpi-val" style={{ color: 'var(--fg-success)' }}>
            {totals.live}
          </div>
          <div className="kpi-label">Live</div>
        </div>
        <div className="kpi-item">
          <div className="kpi-val" style={{ color: 'var(--text-secondary)' }}>
            {totals.draft}
          </div>
          <div className="kpi-label">Nháp</div>
        </div>
        <div className="kpi-item">
          <div className="kpi-val" style={{ color: 'var(--fg-danger)' }}>
            {totals.violation}
          </div>
          <div className="kpi-label">Vi phạm</div>
        </div>
        <div className="kpi-item">
          <div className="kpi-val" style={{ color: 'var(--fg-orange)' }}>
            {totals.reviewing}
          </div>
          <div className="kpi-label">Chờ duyệt</div>
        </div>
      </div>

      {/* Draft Actions Card (GĐ 2.1 preserved) */}
      <section className="pm-autodelete-bar" aria-label="Tự động xoá ngầm theo yêu cầu Hub">
        <div className="pm-autodelete-head">
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={Boolean(autoDeleteStatus?.enabled)}
              disabled={autoDeleteToggling}
              onChange={(e) => void handleToggleAutoDeleteWorker(e.target.checked)}
            />
            <strong>
              Tự động xoá ngầm theo yêu cầu Hub (<code>pending-delete-requests</code>)
            </strong>
          </label>
          <span
            className={`ord-badge ${
              autoDeleteStatus?.running
                ? 'ord-badge-info'
                : autoDeleteStatus?.enabled
                  ? 'ord-badge-ok'
                  : 'ord-badge-muted'
            }`}
          >
            {autoDeleteStatus?.running
              ? 'Đang chạy'
              : autoDeleteStatus?.enabled
                ? 'Đang bật'
                : 'Đang tắt'}
          </span>
        </div>
        <div className="pm-autodelete-meta">
          <span>
            Kiểm tra gần nhất:{' '}
            <strong>{formatShortDateTime(autoDeleteStatus?.lastCheckAt ?? null)}</strong>
          </span>
          <span>
            Đã xử lý: <strong>{autoDeleteStatus?.processedCount ?? 0}</strong>
          </span>
          {autoDeleteStatus?.lastSummary && (
            <span className="pm-autodelete-summary" title={autoDeleteStatus.lastSummary}>
              {autoDeleteStatus.lastSummary}
            </span>
          )}
        </div>
        {autoDeleteError && (
          <div className="ord-err-text">Lỗi bật/tắt worker: {autoDeleteError}</div>
        )}
      </section>

      <section className="card">
        <div className="card-title-row">
          <span className="card-title">Đồng bộ &amp; Bản nháp</span>
          <span className="muted">
            Đã chọn {profileCheckedCount} shop
            {showGlobalSelectionBadge
              ? ` · Tổng ${selectedProfileJobs.length} acc: ${totalCheckedCount} shop`
              : ''}
          </span>
        </div>

        <div className="row-wrap" style={{ gap: 12 }}>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={syncAfterDraft}
              onChange={(e) => setSyncAfterDraft(e.target.checked)}
            />
            <span>Tự đồng bộ lại SP</span>
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={pushToHub}
              onChange={(e) => onPushToHubChange(e.target.checked)}
            />
            <span>Đẩy lên Hub</span>
          </label>
        </div>

        <div className="row-wrap">
          <button
            type="button"
            className="btn btn-xs btn-primary"
            disabled={xemOrProfileBusy || selectedProfileJobs.length === 0}
            onClick={() =>
              void onRunUiAction('Đồng bộ SP chọn', () =>
                api.flows.syncSelectedShops(
                  selectedProfileJobs[0].profileId,
                  selectedProfileJobs[0].rowKeys,
                  {
                    pushToHub,
                    includeExtraLists: true,
                    profileJobs: selectedProfileJobs
                  }
                )
              )
            }
          >
            {selectedProfileJobs.length > 1
              ? `Đồng bộ SP (${selectedProfileJobs.length} acc · ${totalCheckedCount})`
              : `Đồng bộ SP (${totalCheckedCount})`}
          </button>
          <button
            type="button"
            className="btn btn-xs btn-success"
            disabled={xemOrProfileBusy || selectedProfileJobs.length === 0}
            onClick={() =>
              setPendingDraftConfirm({ action: 'publish', profileJobs: selectedProfileJobs })
            }
          >
            {selectedProfileJobs.length > 1
              ? `Hiển thị bản nháp (${selectedProfileJobs.length} acc · ${totalCheckedCount})`
              : `Hiển thị bản nháp (${totalCheckedCount})`}
          </button>
          <button
            type="button"
            className="btn btn-xs btn-danger"
            disabled={xemOrProfileBusy || selectedProfileJobs.length === 0}
            onClick={() =>
              setPendingDraftConfirm({ action: 'delete', profileJobs: selectedProfileJobs })
            }
          >
            {selectedProfileJobs.length > 1
              ? `Xoá bản nháp (${selectedProfileJobs.length} acc · ${totalCheckedCount})`
              : `Xoá bản nháp (${totalCheckedCount})`}
          </button>
        </div>

        {pendingDraftConfirm && (
          <div
            className={`confirm-box ${pendingDraftConfirm.action === 'delete' ? 'danger' : ''}`}
            role="alertdialog"
            aria-label="Xác nhận thao tác bản nháp"
          >
            <div style={{ fontWeight: 700, fontSize: 12 }}>
              {pendingDraftConfirm.action === 'delete'
                ? '⚠ Xoá thật trên Shopee, KHÔNG hoàn tác được'
                : 'Xác nhận hiển thị bản nháp lên bán'}
            </div>
            <div className="muted">
              Áp dụng cho {pendingConfirmShops.length} shop
              {pendingDraftConfirm.profileJobs.length >= 2
                ? ` (${pendingDraftConfirm.profileJobs.length} tài khoản)`
                : ''}
              :
            </div>
            <ul style={{ margin: 0, paddingLeft: 18, fontSize: 11 }}>
              {pendingConfirmShops.map((item) => (
                <li key={item.key}>
                  {pendingDraftConfirm.profileJobs.length >= 2 ? (
                    <span className="muted">[{item.profileName}] </span>
                  ) : null}
                  <strong>{item.shopName}</strong> — {item.draftText}
                </li>
              ))}
            </ul>
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => setPendingDraftConfirm(null)}
              >
                Huỷ
              </button>
              <button
                type="button"
                className={`btn btn-xs ${
                  pendingDraftConfirm.action === 'delete' ? 'btn-danger' : 'btn-success'
                }`}
                disabled={xemOrProfileBusy}
                onClick={() => void handleConfirmDraftAction()}
              >
                {pendingDraftConfirm.action === 'delete'
                  ? 'Xác nhận Xoá bản nháp'
                  : 'Xác nhận Hiển thị'}
              </button>
            </div>
          </div>
        )}

        <div className={`progress-banner ${displayProgress.needsHuman ? 'human' : ''}`}>
          {displayProgress.message}
          {displayProgress.total ? ` (${displayProgress.currentIndex ?? 0}/${displayProgress.total})` : ''}
        </div>

        {lastDraftResult?.summaryText && (
          <div className="snapshot-box">
            <div className="card-title-row">
              <strong style={{ fontSize: 11 }}>
                Kết quả{' '}
                {lastDraftResult.action === 'publish' ? 'Hiển thị bản nháp' : 'Xoá bản nháp'}
              </strong>
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                onClick={() => setLastDraftResult(null)}
              >
                Đóng
              </button>
            </div>
            <pre className="result-pre">{lastDraftResult.summaryText}</pre>
          </div>
        )}
      </section>

      {/* Shop List Card */}
      <section className="card">
        <div className="card-title-row">
          <span className="card-title">
            Danh sách Shop ({filteredShops.length})
            {dataSource === 'hub' && hubBusy ? ' · đang tải Hub...' : ''}
          </span>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            disabled={hubBusy}
            onClick={() => void handleRefresh()}
          >
            Làm mới
          </button>
        </div>

        <div className="filter-pills">
          <button
            type="button"
            className={`filter-pill ${pmShopFilter === 'all' ? 'active' : ''}`}
            onClick={() => setPmShopFilter('all')}
          >
            Tất cả
          </button>
          <button
            type="button"
            className={`filter-pill ${pmShopFilter === 'hasDraft' ? 'active' : ''}`}
            onClick={() => setPmShopFilter('hasDraft')}
          >
            Có nháp
          </button>
          <button
            type="button"
            className={`filter-pill ${pmShopFilter === 'hasViolation' ? 'active' : ''}`}
            onClick={() => setPmShopFilter('hasViolation')}
          >
            Có vi phạm
          </button>
        </div>

        <input
          className="input"
          placeholder="Tìm theo tên shop, login hoặc shopId..."
          value={shopSearch}
          onChange={(e) => onShopSearchChange(e.target.value)}
        />

        <div className="shop-list-wrap">
          <table className="shop-table">
            <thead>
              <tr>
                <th style={{ width: 24 }}>
                  <input
                    type="checkbox"
                    checked={
                      selectableShops.length > 0 &&
                      selectableShops.every((s) => effectiveSyncCheckedShopIds.has(s.localId!))
                    }
                    onChange={toggleAllVisibleShops}
                  />
                </th>
                <th>Shop / Login</th>
                <th>Live / Nháp / VP</th>
                <th style={{ width: 175 }}>Thao tác</th>
              </tr>
            </thead>
            <tbody>
              {filteredShops.length === 0 && (
                <tr>
                  <td colSpan={4} style={{ textAlign: 'center', color: 'var(--text-dim)', padding: 14 }}>
                    {dataSource === 'hub' && hubBusy
                      ? 'Đang tải danh sách shop từ Hub...'
                      : shops.length === 0
                        ? selectedProfile.loginType === 'direct'
                          ? 'Acc này chưa có shop nào — hãy bấm Mở Kênh Bán Hàng để đăng nhập và tự động nhận diện shop.'
                          : 'Acc này chưa có shop nào — hãy bấm Mở Subaccount để tự động đọc danh sách shop.'
                        : 'Không có shop phù hợp bộ lọc.'}
                  </td>
                </tr>
              )}
              {filteredShops.map((shop) => {
                const isSelected = activeShopRow?.key === shop.key;
                const hasLocal = shop.rowKey !== null;
                return (
                  <tr
                    key={shop.key}
                    className={`shop-row ${isSelected ? 'selected' : ''}`}
                    onClick={() => handleSelectShopRow(shop)}
                  >
                    <td onClick={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        disabled={!hasLocal || shop.localId === null}
                        checked={
                          hasLocal &&
                          shop.localId !== null &&
                          effectiveSyncCheckedShopIds.has(shop.localId)
                        }
                        onChange={() =>
                          hasLocal && shop.localId !== null && toggleShopCheck(shop.localId)
                        }
                        title={!hasLocal ? 'Shop chỉ có trên Hub (chưa đọc DS shop trên acc này)' : ''}
                      />
                    </td>
                    <td>
                      <div className="shop-name" title={shop.shopName ?? shop.rowKey ?? ''}>
                        {shop.shopName || shop.rowKey || `#${shop.shopId}`}
                      </div>
                      <div className="shop-sub">
                        {shop.shopLogin || (shop.source === 'hub' ? 'Chỉ Hub' : '-')}{' '}
                        {shop.shopId ? `· #${shop.shopId}` : ''}
                        {shop.duplicateSkuCount > 0 && (
                          <span className="badge-dup" style={{ marginLeft: 4 }}>
                            {shop.duplicateSkuCount} trùng SKU
                          </span>
                        )}
                        {shop.hasPendingDelete && (
                          <span className="badge badge-stage" style={{ marginLeft: 4 }}>
                            Chờ xoá
                          </span>
                        )}
                      </div>
                    </td>
                    <td>
                      <div className="row" style={{ gap: 3, flexWrap: 'wrap' }}>
                        <span className="badge badge-live">{shop.lastSyncAt ? shop.liveCount : '-'}</span>
                        <span className="badge badge-draft">{shop.lastSyncAt ? shop.draftCount : '-'}</span>
                        <span className="badge badge-vp">{shop.lastSyncAt ? shop.violationCount : '-'}</span>
                      </div>
                    </td>
                    <td onClick={(e) => e.stopPropagation()}>
                      <div className="row" style={{ gap: 3, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="btn btn-xs"
                          disabled={!hasLocal || xemOrProfileBusy}
                          title={!hasLocal ? 'Shop chưa có trên acc này' : 'Mở shop'}
                          onClick={() =>
                            hasLocal &&
                            void onRunUiAction('Mở shop', () =>
                              api.flows.openShop(selectedProfile.id, shop.rowKey!)
                            )
                          }
                        >
                          Mở
                        </button>
                        <button
                          type="button"
                          className="btn btn-xs btn-primary"
                          disabled={!hasLocal || xemOrProfileBusy}
                          title={!hasLocal ? 'Shop chưa có trên acc này' : 'Đồng bộ SP chỉ-đọc'}
                          onClick={() =>
                            hasLocal &&
                            void onRunUiAction('Đồng bộ SP', () =>
                              api.flows.syncSingleShop(selectedProfile.id, shop.rowKey!, {
                                pushToHub,
                                includeExtraLists: true
                              })
                            )
                          }
                        >
                          SP
                        </button>
                        <button
                          type="button"
                          className="btn btn-xs btn-success"
                          disabled={!hasLocal || xemOrProfileBusy}
                          title="Hiển thị bản nháp"
                          onClick={() =>
                            hasLocal &&
                            setPendingDraftConfirm({
                              action: 'publish',
                              profileJobs: [
                                {
                                  profileId: selectedProfile.id,
                                  profileName: selectedProfile.name,
                                  rowKeys: [shop.rowKey!]
                                }
                              ]
                            })
                          }
                        >
                          Nháp
                        </button>
                        <button
                          type="button"
                          className="btn btn-xs btn-danger"
                          disabled={!hasLocal || xemOrProfileBusy}
                          title="Xoá bản nháp"
                          onClick={() =>
                            hasLocal &&
                            setPendingDraftConfirm({
                              action: 'delete',
                              profileJobs: [
                                {
                                  profileId: selectedProfile.id,
                                  profileName: selectedProfile.name,
                                  rowKeys: [shop.rowKey!]
                                }
                              ]
                            })
                          }
                        >
                          Xoá nháp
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

      {/* Selected Shop Detail & Delete Live Card */}
      <section className="card">
        <div className="card-title-row">
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            <span className="card-title">
              Chi tiết SP &amp; Xoá SP đang bán
              {activeShopRow
                ? `: ${activeShopRow.shopName || activeShopRow.rowKey || `#${activeShopRow.shopId}`}`
                : ''}
            </span>
            {activeShopRow?.shopId && <span className="mono muted">#{activeShopRow.shopId}</span>}
            {activeShopRow && (
              <span className={`badge ${dataSource === 'hub' ? 'badge-stage' : 'badge-lane'}`}>
                {dataSource === 'hub' ? 'Hub' : 'Local'}
              </span>
            )}
          </div>
          {activeShopRow && (
            <div className="row" style={{ gap: 4 }}>
              <button
                type="button"
                className="btn btn-xs"
                onClick={handleOpenSellerCentreShop}
                disabled={xemOrProfileBusy}
              >
                Mở trên Seller Centre
              </button>
              <button
                type="button"
                className="btn btn-xs btn-primary"
                disabled={exportBusy || filteredProducts.length === 0}
                onClick={() => void handleExportExcel()}
              >
                {exportBusy ? 'Đang xuất...' : 'Xuất Excel (.xlsx)'}
              </button>
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                onClick={() => {
                  onInspectLocalShop(null);
                  setSelectedHubShopId(null);
                }}
              >
                Đóng
              </button>
            </div>
          )}
        </div>

        {exportNotice && <div className="progress-banner">{exportNotice}</div>}

        {!activeShopRow ? (
          <div className="muted">
            Chọn một shop trong danh sách trên để xem chi tiết SP, lọc SP không bán được, xuất Excel hoặc tạo yêu cầu xoá SP đang bán.
          </div>
        ) : (
          <>
            {/* Orders Shop Linking (Optional) */}
            {activeShopId !== null && (
              <div className="pm-section pm-orders-link">
                <div className="card-title-row">
                  <strong style={{ fontSize: 11 }}>Ghép shop Check Đơn (tuỳ chọn)</strong>
                  {linkedOrdersShopId && (
                    <span className="badge badge-live">Đã ghép #{linkedOrdersShopId}</span>
                  )}
                </div>
                <div className="row-wrap" style={{ alignItems: 'center' }}>
                  <select
                    className="select"
                    style={{ flex: 1, minWidth: 160 }}
                    value={ordersPickId}
                    disabled={ordersBusy}
                    onChange={(e) => setOrdersPickId(e.target.value)}
                  >
                    <option value="">
                      {ordersBusy ? 'Đang tải DS shop Check Đơn...' : '-- Chọn shop Check Đơn --'}
                    </option>
                    {ordersShops.map((os) => (
                      <option key={os.id} value={os.id}>
                        {os.name}
                        {os.username ? ` (@${os.username})` : ''} #{os.id}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="btn btn-xs btn-primary"
                    disabled={ordersBusy || !ordersPickId}
                    onClick={() => void handleSetOrdersShop(Number(ordersPickId))}
                  >
                    Ghép
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs"
                    disabled={ordersBusy || !linkedOrdersShopId}
                    onClick={() => void handleSetOrdersShop(null)}
                  >
                    Bỏ ghép
                  </button>
                </div>
                {suggestedOrdersShop && suggestedOrdersShop.id !== linkedOrdersShopId && (
                  <div className="row-wrap muted" style={{ alignItems: 'center' }}>
                    <span>
                      Gợi ý: <strong>{suggestedOrdersShop.name}</strong>
                      {suggestedOrdersShop.username ? ` (@${suggestedOrdersShop.username})` : ''}
                    </span>
                    <button
                      type="button"
                      className="btn btn-xs btn-ghost"
                      disabled={ordersBusy}
                      onClick={() => setOrdersPickId(String(suggestedOrdersShop.id))}
                    >
                      Dùng gợi ý
                    </button>
                  </div>
                )}
                {ordersNotice && <div className="muted" style={{ color: 'var(--fg-success)' }}>{ordersNotice}</div>}
              </div>
            )}

            {/* Unsold in N days filter */}
            {activeShopId !== null && (
              <div className="pm-section">
                <div className="row-wrap" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={unsoldEnabled}
                      onChange={(e) => setUnsoldEnabled(e.target.checked)}
                    />
                    <strong>Lọc SP không bán được trong N ngày</strong>
                  </label>
                  <div className="row" style={{ gap: 4 }}>
                    <select
                      className="select"
                      style={{ width: 96, padding: '3px 6px', fontSize: 11 }}
                      value={daysPreset}
                      onChange={(e) =>
                        setDaysPreset(e.target.value as '30' | '60' | '90' | 'custom')
                      }
                    >
                      <option value="30">30 ngày</option>
                      <option value="60">60 ngày</option>
                      <option value="90">90 ngày</option>
                      <option value="custom">Tự nhập</option>
                    </select>
                    {daysPreset === 'custom' && (
                      <input
                        type="number"
                        min={30}
                        max={365}
                        className="input mono"
                        style={{ width: 64, padding: '3px 6px', fontSize: 11 }}
                        value={customDays}
                        onChange={(e) => setCustomDays(e.target.value)}
                      />
                    )}
                    <button
                      type="button"
                      className="btn btn-xs btn-primary"
                      disabled={salesBusy}
                      onClick={() => void handleLoadSales()}
                    >
                      {salesBusy ? 'Đang tải...' : 'Tải số liệu bán'}
                    </button>
                  </div>
                </div>

                {salesError && <div className="muted" style={{ color: 'var(--fg-danger)' }}>{salesError}</div>}

                {salesEval?.linked && (
                  <div className="row-wrap muted">
                    <span>Đang bán: <strong>{salesEval.activeCount}</strong></span>
                    <span>• Không bán được: <strong>{salesEval.unsoldItemIds.length}</strong></span>
                    <span>• Không SKU: <strong>{salesEval.noSkuCount}</strong></span>
                    <span>• Không rõ giờ bán: <strong>{salesEval.unknownSoldTimeCount}</strong></span>
                    <span>• Lệch tên/SKU: <strong>{salesEval.nameSkuMismatchCount}</strong></span>
                  </div>
                )}

                {salesEval?.warnings && salesEval.warnings.length > 0 && (
                  <div className="pm-warning-box" role="alert">
                    <div style={{ fontWeight: 700, fontSize: 11 }}>⚠ Cảnh báo dữ liệu đơn</div>
                    <ul>
                      {salesEval.warnings.map((w, idx) => (
                        <li key={`${w.kind}-${idx}`}>{w.text}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}

            {/* Full status filters + violation sub-filter + duplicate SKU + search */}
            <div className="filter-pills">
              <button
                type="button"
                className={`filter-pill ${productFilter === 'all' ? 'active' : ''}`}
                disabled={unsoldEnabled}
                onClick={() => setProductFilter('all')}
              >
                Tất cả ({statusCounts.all})
              </button>
              <button
                type="button"
                className={`filter-pill ${productFilter === 'live' ? 'active' : ''}`}
                disabled={unsoldEnabled}
                onClick={() => setProductFilter('live')}
              >
                Live ({statusCounts.live})
              </button>
              <button
                type="button"
                className={`filter-pill ${productFilter === 'draft' ? 'active' : ''}`}
                disabled={unsoldEnabled}
                onClick={() => setProductFilter('draft')}
              >
                Nháp ({statusCounts.draft})
              </button>
              <button
                type="button"
                className={`filter-pill ${productFilter === 'violation' ? 'active' : ''}`}
                disabled={unsoldEnabled}
                onClick={() => setProductFilter('violation')}
              >
                Vi phạm ({statusCounts.violation})
              </button>
              <button
                type="button"
                className={`filter-pill ${productFilter === 'reviewing' ? 'active' : ''}`}
                disabled={unsoldEnabled}
                onClick={() => setProductFilter('reviewing')}
              >
                Chờ duyệt ({statusCounts.reviewing})
              </button>
              {dataSource === 'hub' && (
                <button
                  type="button"
                  className={`filter-pill ${productFilter === 'gone' ? 'active' : ''}`}
                  disabled={unsoldEnabled}
                  onClick={() => setProductFilter('gone')}
                >
                  Đã mất ({statusCounts.gone})
                </button>
              )}
            </div>

            {!unsoldEnabled && productFilter === 'violation' && (
              <div className="filter-pills">
                <button
                  type="button"
                  className={`filter-pill ${violationSubFilter === 'all' ? 'active' : ''}`}
                  onClick={() => setViolationSubFilter('all')}
                >
                  Tất cả VP
                </button>
                <button
                  type="button"
                  className={`filter-pill ${violationSubFilter === 'banned' ? 'active' : ''}`}
                  onClick={() => setViolationSubFilter('banned')}
                >
                  Tạm khoá
                </button>
                <button
                  type="button"
                  className={`filter-pill ${violationSubFilter === 'deboosted' ? 'active' : ''}`}
                  onClick={() => setViolationSubFilter('deboosted')}
                >
                  Hạn chế hiển thị
                </button>
                <button
                  type="button"
                  className={`filter-pill ${violationSubFilter === 'deleted' ? 'active' : ''}`}
                  onClick={() => setViolationSubFilter('deleted')}
                >
                  Đã xoá bởi Shopee
                </button>
              </div>
            )}

            <div className="row-wrap" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={dupSkuOnly}
                  onChange={(e) => setDupSkuOnly(e.target.checked)}
                />
                <span>Lọc SP trùng SKU ({statusCounts.dupSku})</span>
              </label>
              <input
                className="input"
                style={{ flex: 1, minWidth: 180 }}
                placeholder="Tìm SKU, tên SP, itemId hoặc lý do vi phạm..."
                value={productSearch}
                onChange={(e) => setProductSearch(e.target.value)}
              />
            </div>

            {/* Delete Live Action Bar */}
            {activeShopId !== null && (
              <div className="pm-section">
                <div className="row-wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                  <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                    <span className={`badge ${unsoldEnabled ? 'badge-stage' : 'badge-lane'}`}>
                      {unsoldEnabled ? 'Xoá SP không bán được' : 'Xoá thủ công'}
                    </span>
                    <button
                      type="button"
                      className="btn btn-xs"
                      disabled={eligibleFilteredIds.length === 0}
                      onClick={selectAllFilteredEligible}
                    >
                      Chọn tất cả ({eligibleFilteredIds.length})
                    </button>
                    <button
                      type="button"
                      className="btn btn-xs"
                      disabled={selectedItemIds.size === 0}
                      onClick={clearSelectedItems}
                    >
                      Bỏ chọn
                    </button>
                    <button
                      type="button"
                      className={`btn btn-xs ${showSelectedOnly ? 'btn-primary' : ''}`}
                      disabled={selectedItemIds.size === 0 && !showSelectedOnly}
                      onClick={() => setShowSelectedOnly((v) => !v)}
                    >
                      Xem đã chọn ({selectedItemIds.size})
                    </button>
                  </div>
                  <button
                    type="button"
                    className="btn btn-xs btn-danger"
                    disabled={deleteActionBusy || xemOrProfileBusy || Boolean(deleteRequestBlockedReason)}
                    title={deleteRequestBlockedReason ?? 'Tạo yêu cầu xoá SP đang bán trên Hub'}
                    onClick={() => {
                      setTypedDeleteCount('');
                      setMergeWithPending(false);
                      setDeleteConfirmOpen(true);
                    }}
                  >
                    Yêu cầu xoá {selectedItemIds.size} SP khỏi Shopee
                  </button>
                </div>

                {hiddenSelectedCount > 0 && (
                  <div className="muted">
                    Có {hiddenSelectedCount} SP đã chọn đang ẩn bởi bộ lọc hiện tại.
                  </div>
                )}

                {deleteConfirmOpen && (
                  <div className="pm-typed-confirm" role="alertdialog" aria-label="Xác nhận yêu cầu xoá SP">
                    <div style={{ fontWeight: 700, fontSize: 12 }}>
                      ⚠ Xác nhận tạo yêu cầu xoá {selectedItemIds.size} SP đang bán khỏi Shopee
                    </div>
                    <div className="muted">
                      Chế độ: <strong>{unsoldEnabled ? `Xoá SP không bán được (${effectiveDays} ngày)` : 'Xoá thủ công'}</strong>
                    </div>

                    {deleteCurrent?.status === 'pending' && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11 }}>
                        <label className="checkbox-row">
                          <input
                            type="radio"
                            name="delete-merge-mode"
                            checked={!mergeWithPending}
                            onChange={() => setMergeWithPending(false)}
                          />
                          <span>Tạo mới (huỷ yêu cầu đang chờ #{deleteCurrent.requestId})</span>
                        </label>
                        <label className="checkbox-row">
                          <input
                            type="radio"
                            name="delete-merge-mode"
                            checked={mergeWithPending}
                            onChange={() => setMergeWithPending(true)}
                          />
                          <span>
                            Gộp vào yêu cầu đang chờ #{deleteCurrent.requestId} (hiện có {deleteCurrent.requestedCount} SP)
                          </span>
                        </label>
                        {mergeWithPending && (
                          <div className="pm-warning-box">
                            <div>
                              Khi gộp, Hub kiểm <code>confirmedCount === tổng số SP sau khi gộp</code> (ước tính{' '}
                              {deleteCurrent.requestedCount + selectedItemIds.size} nếu không trùng ID). Hãy gõ đúng tổng số SP sau khi gộp.
                            </div>
                          </div>
                        )}
                      </div>
                    )}

                    <div className="row" style={{ gap: 6, alignItems: 'center' }}>
                      <label className="muted" htmlFor="pm-typed-delete-input">
                        Gõ đúng số lượng để xác nhận (
                        <strong>
                          {deleteCurrent?.status === 'pending' && mergeWithPending
                            ? `tổng sau gộp, vd ${deleteCurrent.requestedCount + selectedItemIds.size}`
                            : selectedItemIds.size}
                        </strong>
                        ):
                      </label>
                      <input
                        id="pm-typed-delete-input"
                        type="text"
                        inputMode="numeric"
                        className="input mono"
                        style={{ width: 90 }}
                        placeholder={String(selectedItemIds.size)}
                        value={typedDeleteCount}
                        onChange={(e) => setTypedDeleteCount(e.target.value)}
                      />
                    </div>
                    <div className="row" style={{ justifyContent: 'flex-end' }}>
                      <button
                        type="button"
                        className="btn btn-xs"
                        onClick={() => setDeleteConfirmOpen(false)}
                      >
                        Huỷ
                      </button>
                      <button
                        type="button"
                        className="btn btn-xs btn-danger"
                        disabled={deleteActionBusy || !typedConfirmValid}
                        onClick={() => void handleSubmitDeleteRequest()}
                      >
                        {deleteActionBusy ? 'Đang gửi...' : 'Xác nhận tạo yêu cầu xoá'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Delete Request Status Block */}
            {activeShopId !== null && (deleteCurrent || deleteCurrentBusy || lastDeleteResult) && (
              <div className="pm-delete-status">
                <div className="card-title-row">
                  <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: 11 }}>
                      Yêu cầu xoá hiện tại{deleteCurrent ? ` #${deleteCurrent.requestId}` : ''}
                    </strong>
                    {deleteCurrent && (
                      <span className={deleteStatusBadge(deleteCurrent.status).className}>
                        {deleteStatusBadge(deleteCurrent.status).label}
                      </span>
                    )}
                    {deleteCurrent && (
                      <span className="muted">
                        mode: {deleteCurrent.mode}
                        {deleteCurrent.claimedBy ? ` · giữ chỗ: ${deleteCurrent.claimedBy}` : ''}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    className="btn btn-xs btn-ghost"
                    disabled={deleteCurrentBusy}
                    onClick={() => void loadDeleteCurrent(activeShopId)}
                  >
                    Tải lại
                  </button>
                </div>

                {deleteCurrent && (
                  <>
                    <div className="row-wrap muted">
                      <span>Yêu cầu: <strong>{deleteCurrent.requestedCount}</strong></span>
                      <span>• Loại bỏ: <strong>{deleteCurrent.excludedCount}</strong></span>
                      {deleteCurrent.deletedCount !== null && (
                        <span>• Đã xoá: <strong>{deleteCurrent.deletedCount}</strong></span>
                      )}
                      {deleteCurrent.notDeletedCount !== null && (
                        <span>• Chưa xoá: <strong>{deleteCurrent.notDeletedCount}</strong></span>
                      )}
                    </div>
                    {deleteCurrent.message && <div className="muted">{deleteCurrent.message}</div>}

                    <div className="row-wrap">
                      {deleteCurrent.status === 'pending' && (
                        <>
                          <button
                            type="button"
                            className="btn btn-xs btn-danger"
                            disabled={deleteActionBusy || xemOrProfileBusy || !activeRowKey}
                            title={
                              !activeRowKey
                                ? 'Shop chưa có trong acc này — hãy đọc DS shop trước.'
                                : 'Chạy xoá thật trực tiếp trên tab Seller Centre'
                            }
                            onClick={() => void handleRunDeleteLive()}
                          >
                            Chạy xoá ngay trên trình duyệt
                          </button>
                          <button
                            type="button"
                            className="btn btn-xs"
                            disabled={deleteActionBusy || xemOrProfileBusy}
                            onClick={() => void handleCancelDeleteRequest()}
                          >
                            Huỷ yêu cầu
                          </button>
                        </>
                      )}
                      {deleteCurrent.status === 'unconfirmed' && (
                        <button
                          type="button"
                          className="btn btn-xs btn-primary"
                          disabled={deleteActionBusy || xemOrProfileBusy || !activeRowKey}
                          title={
                            !activeRowKey
                              ? 'Shop chưa có trong acc này — hãy đọc DS shop trước.'
                              : 'Đọc lại live + bản nháp để xác nhận kết quả xoá trước'
                          }
                          onClick={() => void handleReconfirmDeleteLive()}
                        >
                          Xác nhận lại lần xoá trước
                        </button>
                      )}
                    </div>
                  </>
                )}

                {lastDeleteResult?.summaryText && (
                  <pre className="result-pre">{lastDeleteResult.summaryText}</pre>
                )}
              </div>
            )}

            {/* Product Table */}
            {dataSource === 'hub' && hubProductsBusy ? (
              <div className="muted">Đang tải danh sách SP từ Hub...</div>
            ) : dataSource === 'hub' && hubProductsError ? (
              <div className="muted" style={{ color: 'var(--fg-danger)' }}>
                Không tải được SP từ Hub: {hubProductsError}
              </div>
            ) : dataSource === 'local' && (!inspectedSnapshot?.found || !inspectedSnapshot.summary) ? (
              <div className="muted">Chưa có bản đồng bộ SP nào cho shop này.</div>
            ) : (
              <>
                <div className="pm-product-wrap">
                  <table className="shop-table">
                    <thead>
                      <tr>
                        <th style={{ width: 26 }}></th>
                        <th style={{ width: 112 }}>SKU</th>
                        <th>Tên SP</th>
                        <th style={{ width: 108 }}>TT / Vi phạm</th>
                        <th style={{ width: 104 }}>Giá / Tồn</th>
                        {salesEval?.linked && <th style={{ width: 120 }}>Bán hàng</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {pagedProducts.length === 0 && (
                        <tr>
                          <td
                            colSpan={salesEval?.linked ? 6 : 5}
                            style={{ textAlign: 'center', color: 'var(--text-dim)', padding: 14 }}
                          >
                            Không có sản phẩm khớp bộ lọc.
                          </td>
                        </tr>
                      )}
                      {pagedProducts.map((it) => {
                        const isGone = Boolean(it.goneAt);
                        const isLive = !isGone && (it.status ?? '').trim().toLowerCase() === 'live';
                        const isDup = productAnalysis.duplicateLiveItemIds.has(it.itemId);
                        const badge = statusBadgeMeta(it.status, it.goneAt);
                        const viol = splitViolationReason(it.violationReason);
                        const sale = salesByItemId.get(it.itemId);
                        return (
                          <tr key={`${it.itemId}-${it.status ?? ''}-${it.goneAt ?? ''}`}>
                            <td>
                              <input
                                type="checkbox"
                                disabled={!isLive}
                                checked={selectedItemIds.has(it.itemId)}
                                onChange={() => isLive && toggleItemSelected(it.itemId)}
                                title={!isLive ? 'Chỉ chọn xoá SP đang Live và chưa mất' : ''}
                              />
                            </td>
                            <td className="mono">
                              <div>{it.parentSku || '-'}</div>
                              {isDup && <span className="badge-dup">Trùng SKU</span>}
                            </td>
                            <td>
                              <button
                                type="button"
                                className="pm-product-link"
                                title={`Mở trên Seller Centre: ${it.name ?? it.itemId}`}
                                onClick={() =>
                                  void api.browser
                                    .openUrl(
                                      selectedProfile.id,
                                      `https://banhang.shopee.vn/portal/product/${it.itemId}`
                                    )
                                    .catch((err) =>
                                      onError(
                                        `Mở sản phẩm thất bại: ${err instanceof Error ? err.message : String(err)}`
                                      )
                                    )
                                }
                              >
                                {it.name ?? `#${it.itemId}`}
                              </button>
                              <div className="shop-sub">#{it.itemId}</div>
                            </td>
                            <td>
                              <div>
                                <span className={badge.className}>{badge.label}</span>
                              </div>
                              {it.violationType && (
                                <div className="muted" style={{ fontSize: 10 }}>
                                  {violationTypeLabel(it.violationType)}
                                </div>
                              )}
                              {viol.short && (
                                <div className="violation-reason" title={viol.full}>
                                  {viol.short}
                                </div>
                              )}
                            </td>
                            <td className="mono">
                              <div>{formatPriceRange(it.priceMin, it.priceMax)}</div>
                              <div className="muted">Tồn: {it.stock ?? '-'}</div>
                            </td>
                            {salesEval?.linked && (
                              <td className="mono" style={{ fontSize: 10 }}>
                                <div>Về app: {formatShortDate(it.firstSeenAt)}</div>
                                <div>
                                  Gần nhất:{' '}
                                  {sale?.lastSoldAt
                                    ? formatShortDateTime(sale.lastSoldAt)
                                    : sale?.noSku
                                      ? 'Không SKU'
                                      : sale && sale.orderCount > 0
                                        ? 'Không rõ giờ'
                                        : 'Chưa bán'}
                                </div>
                                <div>Số đơn: {sale?.orderCount ?? 0}</div>
                              </td>
                            )}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                <div className="pm-pagination">
                  <span className="muted">
                    Hiển thị {pagedProducts.length}/{filteredProducts.length} SP (Trang {safePage}/{totalPages})
                  </span>
                  <div className="row" style={{ gap: 4 }}>
                    <button
                      type="button"
                      className="btn btn-xs"
                      disabled={safePage <= 1}
                      onClick={() => setPage((p) => Math.max(1, p - 1))}
                    >
                      ← Trước
                    </button>
                    <button
                      type="button"
                      className="btn btn-xs"
                      disabled={safePage >= totalPages}
                      onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                    >
                      Sau →
                    </button>
                  </div>
                </div>

                {dataSource === 'local' &&
                  inspectedSnapshot?.summary &&
                  inspectedSnapshot.summary.itemCount > (inspectedSnapshot.sampleItems?.length ?? 0) && (
                    <div className="muted">
                      Đang tải {inspectedSnapshot.sampleItems?.length ?? 0}/{inspectedSnapshot.summary.itemCount} SP trong ảnh chụp local (chuyển sang "Dữ liệu Hub" để xem đầy đủ nếu có).
                    </div>
                  )}
              </>
            )}
          </>
        )}
      </section>
    </>
  );
}
