import type { SellerShopProductItem } from '@new-shopee-tools/shared-contracts';

export interface SnapshotProductAnalysis {
  total: number;
  live: number;
  draft: number;
  violation: number;
  reviewing: number;
  duplicateLiveSkus: Set<string>;
  duplicateLiveItemIds: Set<number>;
  duplicateLiveCount: number;
}

export function analyzeSnapshotProducts(
  items: SellerShopProductItem[] | null | undefined
): SnapshotProductAnalysis {
  const list = items ?? [];
  let live = 0;
  let draft = 0;
  let violation = 0;
  let reviewing = 0;

  const liveSkuBuckets = new Map<string, number[]>();

  for (const item of list) {
    const status = (item.status ?? '').trim().toLowerCase();
    if (status === 'live') {
      live++;
      const normalizedSku = (item.parentSku ?? '').trim().toUpperCase();
      if (normalizedSku) {
        const bucket = liveSkuBuckets.get(normalizedSku);
        if (bucket) {
          bucket.push(item.itemId);
        } else {
          liveSkuBuckets.set(normalizedSku, [item.itemId]);
        }
      }
    } else if (status === 'draft') {
      draft++;
    } else if (status === 'violation') {
      violation++;
    } else if (status === 'reviewing') {
      reviewing++;
    }
  }

  const duplicateLiveSkus = new Set<string>();
  const duplicateLiveItemIds = new Set<number>();

  for (const [sku, itemIds] of liveSkuBuckets.entries()) {
    if (itemIds.length >= 2) {
      duplicateLiveSkus.add(sku);
      for (const id of itemIds) {
        duplicateLiveItemIds.add(id);
      }
    }
  }

  return {
    total: list.length,
    live,
    draft,
    violation,
    reviewing,
    duplicateLiveSkus,
    duplicateLiveItemIds,
    duplicateLiveCount: duplicateLiveItemIds.size
  };
}
