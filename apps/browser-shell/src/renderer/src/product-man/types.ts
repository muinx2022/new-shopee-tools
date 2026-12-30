import type {
  DiscoveredShopDto,
  HubSellerShopInfoDto,
  OrdersShopDto,
  SellerShopProductItem
} from '@new-shopee-tools/shared-contracts';

export type ProductManSubTab =
  | 'syncDelete'
  | 'exportExcel'
  | 'multiUpload'
  | 'attachVideo'
  | 'liveVideoUpload'
  | 'priceAuction'
  | 'settings';

export type PmDataSource = 'local' | 'hub';
export type PmShopFilter = 'all' | 'hasDraft' | 'hasViolation';
export type PmProductFilter = 'all' | 'live' | 'draft' | 'violation' | 'reviewing' | 'gone';
export type PmViolationSubFilter = 'all' | 'banned' | 'deboosted' | 'deleted';

export interface UnifiedShopRow {
  key: string;
  localId: number | null;
  rowKey: string | null;
  shopId: number | null;
  shopName: string | null;
  shopLogin: string | null;
  lastSyncAt: string | null;
  liveCount: number;
  draftCount: number;
  violationCount: number;
  reviewingCount: number;
  goneCount: number;
  duplicateSkuCount: number;
  ordersShopId: number | null;
  hasPendingDelete: boolean;
  source: 'local' | 'hub' | 'both';
}

export interface UnifiedProductRow extends SellerShopProductItem {
  goneAt: string | null;
  firstSeenAt: string | null;
  syncedAt: string | null;
}

export function formatPriceRange(min: number | null, max: number | null): string {
  const fmt = (n: number) => `${Math.round(n).toLocaleString('vi-VN')}₫`;
  if (min === null && max === null) return '-';
  if (min !== null && max !== null && min !== max) return `${fmt(min)}–${fmt(max)}`;
  return fmt((min ?? max)!);
}

export function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric'
  });
}

export function formatShortDateTime(iso: string | null | undefined): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
}

export function statusBadgeMeta(
  status: string | null | undefined,
  goneAt?: string | null
): { label: string; className: string } {
  if (goneAt) {
    return { label: 'Đã mất', className: 'badge badge-gone' };
  }
  switch ((status ?? '').trim().toLowerCase()) {
    case 'live':
      return { label: 'Live', className: 'badge badge-live' };
    case 'draft':
      return { label: 'Nháp', className: 'badge badge-draft' };
    case 'violation':
      return { label: 'Vi phạm', className: 'badge badge-vp' };
    case 'reviewing':
      return { label: 'Chờ duyệt', className: 'badge badge-stage' };
    default:
      return { label: status || '-', className: 'badge badge-draft' };
  }
}

export function violationTypeLabel(type: string | null | undefined): string {
  switch ((type ?? '').trim().toLowerCase()) {
    case 'banned':
      return 'Tạm khoá';
    case 'deboosted':
      return 'Hạn chế hiển thị';
    case 'deleted':
      return 'Đã xoá bởi Shopee';
    default:
      return type || '';
  }
}

export function splitViolationReason(raw: string | null | undefined): {
  short: string;
  full: string;
} {
  const full = (raw ?? '').trim();
  if (!full) return { short: '', full: '' };
  const idx = full.indexOf('\n');
  if (idx < 0) return { short: full, full };
  return {
    short: full.slice(0, idx).trim(),
    full
  };
}

export function normalizeMatchToken(raw: string | null | undefined): string {
  return (raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function suggestOrdersShop(
  shopName: string | null | undefined,
  shopLogin: string | null | undefined,
  ordersShops: OrdersShopDto[]
): OrdersShopDto | null {
  if (ordersShops.length === 0) return null;
  const targetName = normalizeMatchToken(shopName);
  const targetLogin = normalizeMatchToken(shopLogin);
  if (!targetName && !targetLogin) return null;

  let best: { shop: OrdersShopDto; score: number } | null = null;
  for (const cand of ordersShops) {
    const cName = normalizeMatchToken(cand.name);
    const cUser = normalizeMatchToken(cand.username);
    let score = 0;

    if (targetLogin && cUser && targetLogin === cUser) score = Math.max(score, 100);
    if (targetName && cName && targetName === cName) score = Math.max(score, 95);
    if (targetName && cUser && targetName === cUser) score = Math.max(score, 90);
    if (targetLogin && cName && targetLogin === cName) score = Math.max(score, 85);

    if (score === 0 && targetName && cName && targetName.length >= 4 && cName.length >= 4) {
      if (cName.includes(targetName) || targetName.includes(cName)) {
        score = 60;
      }
    }
    if (score === 0 && targetLogin && cUser && targetLogin.length >= 4 && cUser.length >= 4) {
      if (cUser.includes(targetLogin) || targetLogin.includes(cUser)) {
        score = 55;
      }
    }

    if (score > 0 && (!best || score > best.score)) {
      best = { shop: cand, score };
    }
  }
  return best ? best.shop : null;
}

export function buildProfileUnifiedShops(params: {
  dataSource: PmDataSource;
  profileId: number;
  profileShops: readonly DiscoveredShopDto[];
  hubShops: readonly HubSellerShopInfoDto[];
  pendingDeleteShopIds: ReadonlySet<number>;
  allLocalShops?: readonly DiscoveredShopDto[];
}): UnifiedShopRow[] {
  const { dataSource, profileId, profileShops, hubShops, pendingDeleteShopIds, allLocalShops } =
    params;

  const hubByShopId = new Map(hubShops.map((h) => [h.shopId, h]));
  const claimedByOtherProfiles = new Set<number>();
  for (const ls of allLocalShops ?? []) {
    if (ls.profileId !== profileId && ls.shopId !== null) {
      claimedByOtherProfiles.add(ls.shopId);
    }
  }
  const claimedByThisProfile = new Set<number>();
  for (const s of profileShops) {
    if (s.shopId !== null) {
      claimedByThisProfile.add(s.shopId);
    }
  }

  const unclaimedHubByNormName = new Map<string, HubSellerShopInfoDto | null>();
  for (const h of hubShops) {
    if (claimedByOtherProfiles.has(h.shopId) || claimedByThisProfile.has(h.shopId)) continue;
    const token = normalizeMatchToken(h.name);
    if (!token) continue;
    const existing = unclaimedHubByNormName.get(token);
    if (existing !== undefined) {
      if (existing === null || existing.shopId !== h.shopId) {
        unclaimedHubByNormName.set(token, null);
      }
    } else {
      unclaimedHubByNormName.set(token, h);
    }
  }

  const usedHubIds = new Set<number>();
  const rows: UnifiedShopRow[] = [];

  for (const s of profileShops) {
    let h: HubSellerShopInfoDto | undefined;
    if (s.shopId !== null) {
      const matched = hubByShopId.get(s.shopId);
      if (matched) {
        h = matched;
        usedHubIds.add(matched.shopId);
      }
    } else if (/^\d+$/.test(s.rowKey.trim())) {
      const numId = Number(s.rowKey.trim());
      if (
        Number.isSafeInteger(numId) &&
        numId > 0 &&
        !claimedByOtherProfiles.has(numId) &&
        !usedHubIds.has(numId)
      ) {
        const matched = hubByShopId.get(numId);
        if (matched) {
          h = matched;
          usedHubIds.add(matched.shopId);
        }
      }
    } else {
      for (const cand of [s.shopName, s.shopLogin, s.rowKey]) {
        const token = normalizeMatchToken(cand);
        if (!token) continue;
        const matched = unclaimedHubByNormName.get(token);
        if (matched && !usedHubIds.has(matched.shopId)) {
          h = matched;
          usedHubIds.add(matched.shopId);
          break;
        }
      }
    }

    const effectiveShopId = s.shopId ?? h?.shopId ?? null;

    if (dataSource === 'local') {
      rows.push({
        key: `local:${s.id}`,
        localId: s.id,
        rowKey: s.rowKey,
        shopId: effectiveShopId,
        shopName: s.shopName ?? h?.name ?? null,
        shopLogin: s.shopLogin,
        lastSyncAt: s.lastSyncAt,
        liveCount: s.liveCount,
        draftCount: s.draftCount,
        violationCount: s.violationCount,
        reviewingCount: s.reviewingCount,
        goneCount: h?.goneCount ?? 0,
        duplicateSkuCount: h?.duplicateSkuCount ?? 0,
        ordersShopId: h?.ordersShopId ?? null,
        hasPendingDelete: effectiveShopId !== null && pendingDeleteShopIds.has(effectiveShopId),
        source: h ? 'both' : 'local'
      });
    } else if (h) {
      const counts = h.counts ?? {};
      rows.push({
        key: `hub:${h.shopId}:local:${s.id}`,
        localId: s.id,
        rowKey: s.rowKey,
        shopId: effectiveShopId,
        shopName: h.name ?? s.shopName ?? null,
        shopLogin: s.shopLogin,
        lastSyncAt: h.lastSyncAt ?? s.lastSyncAt ?? null,
        liveCount: counts.live ?? 0,
        draftCount: counts.draft ?? 0,
        violationCount: counts.violation ?? 0,
        reviewingCount: counts.reviewing ?? 0,
        goneCount: h.goneCount ?? 0,
        duplicateSkuCount: h.duplicateSkuCount ?? 0,
        ordersShopId: h.ordersShopId ?? null,
        hasPendingDelete: effectiveShopId !== null && pendingDeleteShopIds.has(effectiveShopId),
        source: 'both'
      });
    } else {
      rows.push({
        key: `local:${s.id}`,
        localId: s.id,
        rowKey: s.rowKey,
        shopId: s.shopId,
        shopName: s.shopName,
        shopLogin: s.shopLogin,
        lastSyncAt: s.lastSyncAt,
        liveCount: s.liveCount,
        draftCount: s.draftCount,
        violationCount: s.violationCount,
        reviewingCount: s.reviewingCount,
        goneCount: 0,
        duplicateSkuCount: 0,
        ordersShopId: null,
        hasPendingDelete: s.shopId !== null && pendingDeleteShopIds.has(s.shopId),
        source: 'local'
      });
    }
  }

  return rows;
}

export function findUnclaimedHubShops(
  hubShops: readonly HubSellerShopInfoDto[],
  allLocalShops: readonly DiscoveredShopDto[]
): HubSellerShopInfoDto[] {
  const claimedShopIds = new Set<number>();
  const unlinkedLocalNameTokens = new Set<string>();

  for (const s of allLocalShops) {
    if (s.shopId !== null) {
      claimedShopIds.add(s.shopId);
    } else {
      for (const cand of [s.shopName, s.shopLogin, s.rowKey]) {
        const token = normalizeMatchToken(cand);
        if (token) {
          unlinkedLocalNameTokens.add(token);
        }
      }
    }
  }

  return hubShops.filter((h) => {
    if (claimedShopIds.has(h.shopId)) {
      return false;
    }
    const token = normalizeMatchToken(h.name);
    if (token && unlinkedLocalNameTokens.has(token)) {
      return false;
    }
    return true;
  });
}
