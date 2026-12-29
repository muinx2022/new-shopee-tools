import { describe, expect, it } from 'vitest';
import type {
  DiscoveredShopDto,
  HubSellerShopInfoDto
} from '@new-shopee-tools/shared-contracts';
import { findUnclaimedHubShops } from '../src/renderer/src/product-man/types';

function makeLocalShop(
  overrides: Partial<DiscoveredShopDto> & { id: number; profileId: number; rowKey: string }
): DiscoveredShopDto {
  return {
    shopId: null,
    shopName: null,
    shopLogin: null,
    lastSeenAt: '2026-12-28T00:00:00.000Z',
    lastSyncAt: '2026-12-28T00:00:00.000Z',
    liveCount: 0,
    draftCount: 0,
    violationCount: 0,
    reviewingCount: 0,
    ...overrides
  };
}

function makeHubShop(
  overrides: Partial<HubSellerShopInfoDto> & { shopId: number; name: string }
): HubSellerShopInfoDto {
  return {
    shopUserId: null,
    lastSyncAt: '2026-12-28T01:00:00.000Z',
    lastCompleteStatuses: ['live', 'draft', 'violation', 'reviewing'],
    counts: { live: 5, draft: 0, violation: 0, reviewing: 0 },
    goneCount: 0,
    duplicateSkuCount: 0,
    ordersShopId: null,
    ...overrides
  };
}

describe('findUnclaimedHubShops', () => {
  it('returns only Hub shops not matched by shopId or unlinked local name tokens', () => {
    const hubShops: HubSellerShopInfoDto[] = [
      makeHubShop({ shopId: 101, name: 'Claimed By Id' }),
      makeHubShop({ shopId: 102, name: 'Matched By Name' }),
      makeHubShop({ shopId: 103, name: 'ngxuanmui' })
    ];

    const localShops: DiscoveredShopDto[] = [
      makeLocalShop({
        id: 1,
        profileId: 1,
        rowKey: 'rk_1',
        shopId: 101,
        shopName: 'Different Name'
      }),
      makeLocalShop({
        id: 2,
        profileId: 2,
        rowKey: 'rk_2',
        shopId: null,
        shopName: 'matched by name'
      })
    ];

    const unclaimed = findUnclaimedHubShops(hubShops, localShops);
    expect(unclaimed.map((s) => s.shopId)).toEqual([103]);
    expect(unclaimed[0]?.name).toBe('ngxuanmui');
  });

  it('ignores local name token match when the local shop already has a different shopId', () => {
    const hubShops: HubSellerShopInfoDto[] = [
      makeHubShop({ shopId: 201, name: 'Duplicate Shop Name' }),
      makeHubShop({ shopId: 202, name: 'Duplicate Shop Name' })
    ];

    const localShops: DiscoveredShopDto[] = [
      makeLocalShop({
        id: 1,
        profileId: 1,
        rowKey: 'rk_201',
        shopId: 201,
        shopName: 'Duplicate Shop Name'
      })
    ];

    const unclaimed = findUnclaimedHubShops(hubShops, localShops);
    expect(unclaimed.map((s) => s.shopId)).toEqual([202]);
  });
});
