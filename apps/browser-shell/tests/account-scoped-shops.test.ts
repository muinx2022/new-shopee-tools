import { describe, expect, it } from 'vitest';
import type {
  DiscoveredShopDto,
  HubSellerShopInfoDto,
  PmExportShopDto
} from '@new-shopee-tools/shared-contracts';
import {
  clearProfileCheckedShopIds,
  filterExportShopsForProfile,
  resolveProfileActiveShopId
} from '../src/renderer/src/product-man/export-utils';
import { buildProfileUnifiedShops } from '../src/renderer/src/product-man/types';

function makeLocalShop(overrides: Partial<DiscoveredShopDto> & { id: number; profileId: number; rowKey: string }): DiscoveredShopDto {
  return {
    shopId: null,
    shopName: null,
    shopLogin: null,
    lastSeenAt: '2026-12-28T00:00:00.000Z',
    lastSyncAt: '2026-12-28T00:00:00.000Z',
    liveCount: 10,
    draftCount: 2,
    violationCount: 1,
    reviewingCount: 0,
    ...overrides
  };
}

function makeHubShop(overrides: Partial<HubSellerShopInfoDto> & { shopId: number }): HubSellerShopInfoDto {
  return {
    name: `Hub Shop ${overrides.shopId}`,
    shopUserId: null,
    lastSyncAt: '2026-12-28T01:00:00.000Z',
    lastCompleteStatuses: ['live', 'draft', 'violation', 'reviewing'],
    counts: { live: 20, draft: 3, violation: 0, reviewing: 1 },
    goneCount: 4,
    duplicateSkuCount: 2,
    ordersShopId: 900 + overrides.shopId,
    ...overrides
  };
}

function makeExportShop(overrides: Partial<PmExportShopDto> & { discoveredShopId: number; profileId: number }): PmExportShopDto {
  return {
    profileName: `Acc ${overrides.profileId}`,
    rowKey: `rk-${overrides.discoveredShopId}`,
    shopId: overrides.discoveredShopId * 100,
    shopName: `Shop ${overrides.discoveredShopId}`,
    shopLogin: `login_${overrides.discoveredShopId}`,
    liveCount: 5,
    imageKey: '',
    lastSyncAt: '2026-12-28T00:00:00.000Z',
    stockPerVariation: 10,
    weightGrams: 200,
    lengthCm: 10,
    widthCm: 10,
    heightCm: 5,
    manualSheet: '',
    isExcelExported: false,
    ...overrides
  };
}

describe('buildProfileUnifiedShops', () => {
  it('excludes Hub shops belonging to other profiles or unassigned in both local and hub modes', () => {
    const p1Shop = makeLocalShop({ id: 1, profileId: 1, rowKey: 'rk-1', shopId: 101, shopName: 'Acc1 Shop' });
    const p2Shop = makeLocalShop({ id: 2, profileId: 2, rowKey: 'rk-2', shopId: 202, shopName: 'Acc2 Shop' });
    const hubShops: HubSellerShopInfoDto[] = [
      makeHubShop({ shopId: 101, name: 'Acc1 Hub', counts: { live: 15, draft: 1, violation: 2, reviewing: 0 } }),
      makeHubShop({ shopId: 202, name: 'Acc2 Hub' }),
      makeHubShop({ shopId: 999, name: 'Unassigned Hub' })
    ];

    const localRows = buildProfileUnifiedShops({
      dataSource: 'local',
      profileId: 1,
      profileShops: [p1Shop],
      hubShops,
      pendingDeleteShopIds: new Set([101, 202, 999]),
      allLocalShops: [p1Shop, p2Shop]
    });
    expect(localRows).toHaveLength(1);
    expect(localRows[0]).toMatchObject({
      key: 'local:1',
      shopId: 101,
      shopName: 'Acc1 Shop',
      liveCount: 10,
      goneCount: 4,
      duplicateSkuCount: 2,
      ordersShopId: 1001,
      hasPendingDelete: true,
      source: 'both'
    });

    const hubRows = buildProfileUnifiedShops({
      dataSource: 'hub',
      profileId: 1,
      profileShops: [p1Shop],
      hubShops,
      pendingDeleteShopIds: new Set([101, 202, 999]),
      allLocalShops: [p1Shop, p2Shop]
    });
    expect(hubRows).toHaveLength(1);
    expect(hubRows[0]).toMatchObject({
      key: 'hub:101:local:1',
      shopId: 101,
      shopName: 'Acc1 Hub',
      liveCount: 15,
      draftCount: 1,
      violationCount: 2,
      reviewingCount: 0,
      goneCount: 4,
      duplicateSkuCount: 2,
      ordersShopId: 1001,
      hasPendingDelete: true,
      source: 'both'
    });
  });

  it('returns empty array when profileShops is empty even when hubShops is non-empty', () => {
    const hubShops = [makeHubShop({ shopId: 101 }), makeHubShop({ shopId: 202 })];
    expect(
      buildProfileUnifiedShops({
        dataSource: 'local',
        profileId: 1,
        profileShops: [],
        hubShops,
        pendingDeleteShopIds: new Set([101])
      })
    ).toEqual([]);
    expect(
      buildProfileUnifiedShops({
        dataSource: 'hub',
        profileId: 1,
        profileShops: [],
        hubShops,
        pendingDeleteShopIds: new Set([101])
      })
    ).toEqual([]);
  });

  it('enriches shops with null shopId by numeric rowKey, shopName, or shopLogin while blocking other-profile claims and ambiguous collisions', () => {
    const otherProfileShop = makeLocalShop({ id: 99, profileId: 2, rowKey: 'rk-other', shopId: 300, shopName: 'Other Claimed' });
    const byNumRowKey = makeLocalShop({ id: 1, profileId: 1, rowKey: '105', shopId: null, shopName: 'Num Shop' });
    const blockedNumRowKey = makeLocalShop({ id: 2, profileId: 1, rowKey: '300', shopId: null, shopName: 'Blocked Num' });
    const byName = makeLocalShop({ id: 3, profileId: 1, rowKey: 'rk-name', shopId: null, shopName: 'Đồ Gia Dụng A' });
    const byLogin = makeLocalShop({ id: 4, profileId: 1, rowKey: 'rk-login', shopId: null, shopName: 'Mismatch', shopLogin: 'shop.alpha' });
    const ambiguous = makeLocalShop({ id: 5, profileId: 1, rowKey: 'rk-amb', shopId: null, shopName: 'Duplicate Name' });
    const claimedByOtherName = makeLocalShop({ id: 6, profileId: 1, rowKey: 'rk-claim', shopId: null, shopName: 'Other Claimed' });

    const hubShops: HubSellerShopInfoDto[] = [
      makeHubShop({ shopId: 105, name: 'Hub 105', counts: { live: 55 } }),
      makeHubShop({ shopId: 300, name: 'Other Claimed', counts: { live: 99 } }),
      makeHubShop({ shopId: 106, name: 'Do Gia Dung A', counts: { live: 66 } }),
      makeHubShop({ shopId: 107, name: 'shop alpha', counts: { live: 77 } }),
      makeHubShop({ shopId: 108, name: 'Duplicate Name', counts: { live: 88 } }),
      makeHubShop({ shopId: 109, name: 'duplicate name', counts: { live: 89 } })
    ];

    const rows = buildProfileUnifiedShops({
      dataSource: 'hub',
      profileId: 1,
      profileShops: [byNumRowKey, blockedNumRowKey, byName, byLogin, ambiguous, claimedByOtherName],
      hubShops,
      pendingDeleteShopIds: new Set([105, 107]),
      allLocalShops: [otherProfileShop, byNumRowKey, blockedNumRowKey, byName, byLogin, ambiguous, claimedByOtherName]
    });

    expect(rows).toHaveLength(6);
    expect(rows[0]).toMatchObject({ localId: 1, shopId: 105, liveCount: 55, source: 'both', hasPendingDelete: true });
    expect(rows[1]).toMatchObject({ localId: 2, shopId: null, liveCount: 10, source: 'local', hasPendingDelete: false });
    expect(rows[2]).toMatchObject({ localId: 3, shopId: 106, liveCount: 66, source: 'both' });
    expect(rows[3]).toMatchObject({ localId: 4, shopId: 107, liveCount: 77, source: 'both', hasPendingDelete: true });
    expect(rows[4]).toMatchObject({ localId: 5, shopId: null, liveCount: 10, source: 'local' });
    expect(rows[5]).toMatchObject({ localId: 6, shopId: null, liveCount: 10, source: 'local' });
  });
});

describe('ExportExcelSubTab profile-scoping helpers', () => {
  const allShops: PmExportShopDto[] = [
    makeExportShop({ discoveredShopId: 1, profileId: 1 }),
    makeExportShop({ discoveredShopId: 2, profileId: 1 }),
    makeExportShop({ discoveredShopId: 3, profileId: 2 })
  ];

  it('filters shops strictly to the selected profile', () => {
    expect(filterExportShopsForProfile(allShops, 1).map((s) => s.discoveredShopId)).toEqual([1, 2]);
    expect(filterExportShopsForProfile(allShops, 2).map((s) => s.discoveredShopId)).toEqual([3]);
    expect(filterExportShopsForProfile(allShops, 99)).toEqual([]);
    expect(filterExportShopsForProfile(allShops, null)).toEqual([]);
    expect(filterExportShopsForProfile(allShops, undefined)).toEqual([]);
  });

  it('resolves activeShopId within the selected profile shops only', () => {
    const p1 = filterExportShopsForProfile(allShops, 1);
    const p2 = filterExportShopsForProfile(allShops, 2);
    const empty = filterExportShopsForProfile(allShops, 99);

    expect(resolveProfileActiveShopId(p1, 2)).toBe(2);
    expect(resolveProfileActiveShopId(p1, 3)).toBe(1);
    expect(resolveProfileActiveShopId(p2, 2)).toBe(3);
    expect(resolveProfileActiveShopId(empty, 3)).toBeNull();
  });

  it('clears only the active profile checked shop IDs while preserving other profiles', () => {
    const p1 = filterExportShopsForProfile(allShops, 1);
    const checked = new Set([1, 2, 3]);
    const next = clearProfileCheckedShopIds(checked, p1);
    expect([...next]).toEqual([3]);
    // original set is not mutated
    expect([...checked]).toEqual([1, 2, 3]);
  });
});
