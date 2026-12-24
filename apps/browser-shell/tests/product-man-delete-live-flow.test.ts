import { describe, expect, it, vi } from 'vitest';
import type { DeletePendingResponseDto } from '@new-shopee-tools/shared-contracts';
import {
  executeDeleteLiveWithDeps,
  executeReconfirmDeleteLiveWithDeps,
  loadVendorDeleteLiveCore,
  validateDeleteLivePostRequest
} from '../src/main/flows/product-man-delete-live-flow';

const SHOP_ID = 123456;
const REQUEST_ID = 99;

function makeShopInfoResponse(shopId = SHOP_ID, name = 'Shop Demo') {
  return {
    code: 0,
    data: {
      shop_id: shopId,
      name
    }
  };
}

function makeProductListResponse(ids: number[], skuPrefix = 'SKU') {
  return {
    code: 0,
    data: {
      page_info: {
        total: ids.length,
        page_number: 1,
        page_size: 48
      },
      products: ids.map((id) => ({
        id,
        name: `SP ${id}`,
        parent_sku: `${skuPrefix}-${id}`,
        status: 1
      }))
    }
  };
}

function makeDraftListResponse(ids: number[]) {
  return {
    code: 0,
    data: {
      page_info: {
        total: ids.length,
        page_number: 1,
        page_size: 48
      },
      products: ids.map((id) => ({
        id,
        name: `Nháp ${id}`
      }))
    }
  };
}

function makePending(
  ids: number[],
  overrides: Partial<DeletePendingResponseDto> = {}
): DeletePendingResponseDto {
  return {
    found: true,
    requestId: REQUEST_ID,
    shopId: SHOP_ID,
    createdAt: '2026-12-23T08:00:00Z',
    days: 30,
    mode: 'manual',
    confirmedCount: ids.length,
    autoDelete: false,
    items: ids.map((itemId) => ({ itemId, sku: `SKU-${itemId}`, name: `SP ${itemId}` })),
    excluded: [],
    ...overrides
  };
}

function makeFetchJson(opts: {
  getShopId?: () => number;
  getLiveIds?: () => number[];
  getDraftIds?: () => number[];
}) {
  return vi.fn(async (url: string) => {
    const parsed = new URL(url);
    if (parsed.pathname.includes('shop_info')) {
      return makeShopInfoResponse(opts.getShopId ? opts.getShopId() : SHOP_ID);
    }
    if (parsed.pathname.includes('search_product_list')) {
      return makeProductListResponse(opts.getLiveIds ? opts.getLiveIds() : []);
    }
    if (parsed.pathname.includes('get_draft_product_list')) {
      return makeDraftListResponse(opts.getDraftIds ? opts.getDraftIds() : []);
    }
    throw new Error(`Unexpected GET ${parsed.pathname}`);
  });
}

describe('validateDeleteLivePostRequest', () => {
  it('accepts exact delete_product endpoint and clean product_id_list payload', () => {
    const res = validateDeleteLivePostRequest(
      'https://banhang.shopee.vn/api/v3/product/delete_product/?version=3.1.0&SPC_CDS=abc&SPC_CDS_VER=2',
      { product_id_list: [101, 102] }
    );
    expect(res).toEqual({ ok: true, productIds: [101, 102] });
  });

  it('rejects wrong origin, wrong path, extra body keys, invalid ids, or oversized batch', () => {
    expect(
      validateDeleteLivePostRequest('https://evil.example/api/v3/product/delete_product/', {
        product_id_list: [1]
      }).ok
    ).toBe(false);
    expect(
      validateDeleteLivePostRequest('https://banhang.shopee.vn/api/tool/mass_product/delete_product/', {
        product_id_list: [1]
      }).ok
    ).toBe(false);
    expect(
      validateDeleteLivePostRequest('https://banhang.shopee.vn/api/v3/product/delete_product/', {
        product_id_list: [1],
        extra: true
      }).ok
    ).toBe(false);
    expect(
      validateDeleteLivePostRequest('https://banhang.shopee.vn/api/v3/product/delete_product/', {
        product_id_list: [0]
      }).ok
    ).toBe(false);
    expect(
      validateDeleteLivePostRequest('https://banhang.shopee.vn/api/v3/product/delete_product/', {
        product_id_list: Array.from({ length: 101 }, (_, i) => i + 1)
      }).ok
    ).toBe(false);
  });
});

describe('product-man-delete-live-flow with real vendor seller-sync-core.js', () => {
  it('returns none when Hub has no pending delete request', async () => {
    const core = loadVendorDeleteLiveCore();
    const postJson = vi.fn();
    const reportResult = vi.fn();
    const res = await executeDeleteLiveWithDeps({
      core,
      cds: 'cds-token',
      fetchJson: makeFetchJson({ getLiveIds: () => [1, 2] }),
      postJson,
      bridgePing: vi.fn(async () => true),
      getPending: vi.fn(async () => ({ ok: true as const, none: true as const })),
      getCurrent: vi.fn(async () => ({ ok: true as const, none: true as const })),
      reportResult,
      sleep: async () => undefined
    });

    expect(res.ok).toBe(true);
    expect(res.deleted).toBe(0);
    expect(res.reportedToHub).toBe(false);
    expect(postJson).not.toHaveBeenCalled();
    expect(reportResult).not.toHaveBeenCalled();
  });

  it('finalizes empty autoDelete request via buildFinalizeEmptyReport and reports verified:true', async () => {
    const core = loadVendorDeleteLiveCore();
    const postJson = vi.fn();
    const reportResult = vi.fn(async () => ({ removed: 0, ignoredNotInRequest: 0 }));
    const res = await executeDeleteLiveWithDeps({
      core,
      cds: 'cds-token',
      fetchJson: makeFetchJson({ getLiveIds: () => [999] }),
      postJson,
      bridgePing: vi.fn(async () => true),
      getPending: vi.fn(async () => ({
        ok: true as const,
        pending: makePending([101, 102], { autoDelete: true })
      })),
      getCurrent: vi.fn(async () => ({ ok: true as const, none: true as const })),
      reportResult,
      executor: 'nst:TESTPC',
      sleep: async () => undefined
    });

    expect(res.ok).toBe(true);
    expect(res.verified).toBe(true);
    expect(res.reportedToHub).toBe(true);
    expect(res.deleted).toBe(0);
    expect(res.notDeleted).toBe(2);
    expect(postJson).not.toHaveBeenCalled();
    expect(reportResult).toHaveBeenCalledTimes(1);
    expect(reportResult).toHaveBeenCalledWith(
      SHOP_ID,
      REQUEST_ID,
      expect.objectContaining({
        deletedItemIds: [],
        notDeletedItemIds: [101, 102],
        attemptedItemIds: [101, 102],
        verified: true,
        stopped: false,
        executor: 'nst:TESTPC'
      })
    );
  });

  it('happy path claims, checks current, posts exact product_id_list, rereads live+draft, and reports verified:true', async () => {
    const core = loadVendorDeleteLiveCore();
    let liveIds = [101, 102, 500];
    const postJson = vi.fn(async (_url: string, body: unknown) => {
      const ids = (body as { product_id_list: number[] }).product_id_list;
      liveIds = liveIds.filter((id) => !ids.includes(id));
      return { status: 200, json: { code: 0, data: {} } };
    });
    const claim = vi.fn(async () => ({ ok: true as const, executor: 'nst:PC1', claimUntil: '2026-12-23T09:00:00Z' }));
    const getCurrent = vi.fn(async () => ({
      ok: true as const,
      current: {
        requestId: REQUEST_ID,
        shopId: SHOP_ID,
        status: 'pending' as const,
        createdAt: '2026-12-23T08:00:00Z',
        days: 30,
        requestedCount: 2,
        excludedCount: 0,
        finishedAt: null,
        deletedCount: null,
        notDeletedCount: null,
        stopped: null,
        message: null,
        mode: 'manual' as const,
        confirmedCount: 2,
        autoDelete: false
      }
    }));
    const reportResult = vi.fn(async () => ({ removed: 2, ignoredNotInRequest: 0 }));

    const res = await executeDeleteLiveWithDeps({
      core,
      cds: 'cds-token',
      fetchJson: makeFetchJson({ getLiveIds: () => liveIds, getDraftIds: () => [] }),
      postJson,
      bridgePing: vi.fn(async () => true),
      getPending: vi.fn(async () => ({ ok: true as const, pending: makePending([101, 102]) })),
      getCurrent,
      claim,
      reportResult,
      executor: 'nst:PC1',
      sleep: async () => undefined
    });

    expect(res.ok).toBe(true);
    expect(res.verified).toBe(true);
    expect(res.deleted).toBe(2);
    expect(res.notDeleted).toBe(0);
    expect(res.reportedToHub).toBe(true);
    expect(claim).toHaveBeenCalled();
    expect(getCurrent).toHaveBeenCalled();
    expect(postJson).toHaveBeenCalledTimes(1);
    expect(postJson.mock.calls[0]?.[1]).toEqual({ product_id_list: [101, 102] });
    expect(reportResult).toHaveBeenCalledWith(
      SHOP_ID,
      REQUEST_ID,
      expect.objectContaining({
        deletedItemIds: [101, 102],
        notDeletedItemIds: [],
        attemptedItemIds: [101, 102],
        verified: true,
        stopped: false,
        executor: 'nst:PC1'
      })
    );
  });

  it('refuses cleanly when pending request shopId mismatches the open Seller Centre tab shop', async () => {
    const core = loadVendorDeleteLiveCore();
    const postJson = vi.fn();
    const reportResult = vi.fn();

    const res = await executeDeleteLiveWithDeps({
      core,
      cds: 'cds-token',
      fetchJson: makeFetchJson({ getShopId: () => 888888, getLiveIds: () => [101, 102] }),
      postJson,
      bridgePing: vi.fn(async () => true),
      getPending: vi.fn(async () => ({
        ok: true as const,
        pending: makePending([101, 102], { shopId: SHOP_ID })
      })),
      getCurrent: vi.fn(async () => ({ ok: true as const, none: true as const })),
      reportResult,
      sleep: async () => undefined
    });

    expect(res.ok).toBe(false);
    expect(res.message).toContain(String(SHOP_ID));
    expect(res.message).toContain('888888');
    expect(postJson).not.toHaveBeenCalled();
    expect(reportResult).not.toHaveBeenCalled();
  });

  it('stops safely when AbortSignal aborts before deleting next batch', async () => {
    const core = loadVendorDeleteLiveCore();
    const controller = new AbortController();
    const ids = Array.from({ length: 25 }, (_, i) => 1000 + i);
    let liveIds = [...ids];
    const postJson = vi.fn(async (_url: string, body: unknown) => {
      const sent = (body as { product_id_list: number[] }).product_id_list;
      liveIds = liveIds.filter((id) => !sent.includes(id));
      controller.abort();
      return { status: 200, json: { code: 0, data: {} } };
    });
    const reportResult = vi.fn(async () => ({ removed: 20, ignoredNotInRequest: 0 }));

    const res = await executeDeleteLiveWithDeps({
      core,
      cds: 'cds-token',
      fetchJson: makeFetchJson({ getLiveIds: () => liveIds, getDraftIds: () => [] }),
      postJson,
      bridgePing: vi.fn(async () => true),
      getPending: vi.fn(async () => ({ ok: true as const, pending: makePending(ids) })),
      getCurrent: vi.fn(async () => ({
        ok: true as const,
        current: {
          requestId: REQUEST_ID,
          shopId: SHOP_ID,
          status: 'pending' as const,
          createdAt: '2026-12-23T08:00:00Z',
          days: 30,
          requestedCount: ids.length,
          excludedCount: 0,
          finishedAt: null,
          deletedCount: null,
          notDeletedCount: null,
          stopped: null,
          message: null,
          mode: 'manual' as const,
          confirmedCount: ids.length,
          autoDelete: false
        }
      })),
      reportResult,
      signal: controller.signal,
      sleep: async () => undefined
    });

    expect(postJson).toHaveBeenCalledTimes(1);
    expect(res.stopped).toBe(true);
    expect(res.verified).toBe(true);
    expect(res.deleted).toBe(20);
    expect(res.attempted).toBe(20);
    expect(res.reportedToHub).toBe(true);
    expect(reportResult).toHaveBeenCalledWith(
      SHOP_ID,
      REQUEST_ID,
      expect.objectContaining({
        verified: true,
        stopped: true
      })
    );
  });

  it('handles Shopee SHOPEE_LOCK_CODE (1000105005) refusal cleanly and still deletes unlocked item', async () => {
    const core = loadVendorDeleteLiveCore();
    let liveIds = [201, 202];
    let callNum = 0;
    const postJson = vi.fn(async (_url: string, body: unknown) => {
      callNum++;
      const sent = (body as { product_id_list: number[] }).product_id_list;
      if (callNum === 1) {
        return {
          status: 200,
          json: {
            code: core.SHOPEE_LOCK_CODE,
            message: 'lock: {itemID: 201, lockID: 77, msg: MPSKU has promotion}'
          }
        };
      }
      liveIds = liveIds.filter((id) => !sent.includes(id));
      return { status: 200, json: { code: 0, data: {} } };
    });
    const reportResult = vi.fn(async () => ({ removed: 1, ignoredNotInRequest: 0 }));

    const res = await executeDeleteLiveWithDeps({
      core,
      cds: 'cds-token',
      fetchJson: makeFetchJson({ getLiveIds: () => liveIds, getDraftIds: () => [] }),
      postJson,
      bridgePing: vi.fn(async () => true),
      getPending: vi.fn(async () => ({ ok: true as const, pending: makePending([201, 202]) })),
      getCurrent: vi.fn(async () => ({
        ok: true as const,
        current: {
          requestId: REQUEST_ID,
          shopId: SHOP_ID,
          status: 'pending' as const,
          createdAt: '2026-12-23T08:00:00Z',
          days: 30,
          requestedCount: 2,
          excludedCount: 0,
          finishedAt: null,
          deletedCount: null,
          notDeletedCount: null,
          stopped: null,
          message: null,
          mode: 'manual' as const,
          confirmedCount: 2,
          autoDelete: false
        }
      })),
      reportResult,
      sleep: async () => undefined
    });

    expect(res.ok).toBe(true);
    expect(res.verified).toBe(true);
    expect(res.deleted).toBe(1);
    expect(res.notDeleted).toBe(1);
    expect(res.summaryText).toContain('khuyến mãi');
    expect(postJson).toHaveBeenCalledTimes(2);
    expect(postJson.mock.calls[1]?.[1]).toEqual({ product_id_list: [202] });
    expect(reportResult).toHaveBeenCalledWith(
      SHOP_ID,
      REQUEST_ID,
      expect.objectContaining({
        deletedItemIds: [202],
        notDeletedItemIds: [201],
        attemptedItemIds: [201, 202],
        verified: true
      })
    );
  });

  it('reconfirmDeleteLive classifies deleted vs notDeleted from live+draft reread and reports verified:true', async () => {
    const core = loadVendorDeleteLiveCore();
    const reportResult = vi.fn(async () => ({ removed: 1, ignoredNotInRequest: 0 }));

    const res = await executeReconfirmDeleteLiveWithDeps({
      core,
      cds: 'cds-token',
      // 301 is gone from both; 302 is still live; 303 moved to draft (so NOT deleted!)
      fetchJson: makeFetchJson({ getLiveIds: () => [302, 999], getDraftIds: () => [303] }),
      getUnconfirmed: vi.fn(async () => ({
        ok: true as const,
        unconfirmed: {
          found: true,
          requestId: 55,
          shopId: SHOP_ID,
          createdAt: '2026-12-23T07:00:00Z',
          attemptedItemIds: [301, 302, 303]
        }
      })),
      reportResult,
      executor: 'nst:PC1',
      sleep: async () => undefined
    });

    expect(res.ok).toBe(true);
    expect(res.verified).toBe(true);
    expect(res.reportedToHub).toBe(true);
    expect(res.deleted).toBe(1);
    expect(res.notDeleted).toBe(2);
    expect(res.attempted).toBe(3);
    expect(reportResult).toHaveBeenCalledWith(
      SHOP_ID,
      55,
      expect.objectContaining({
        deletedItemIds: [301],
        notDeletedItemIds: [302, 303],
        attemptedItemIds: [301, 302, 303],
        verified: true,
        stopped: false,
        executor: 'nst:PC1'
      })
    );
  });
});
