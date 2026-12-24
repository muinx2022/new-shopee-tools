import { describe, expect, it, vi } from 'vitest';
import type { SellerShopProductItem } from '@new-shopee-tools/shared-contracts';
import {
  DRAFT_LIST_URL,
  isDraftListUrl,
  runDraftUiWithReloadLoop,
  type DraftUiLoopIo
} from '../src/main/flows/product-man-draft-flow';
import { analyzeSnapshotProducts } from '../src/renderer/src/product-man-utils';

function makeProduct(overrides: Partial<SellerShopProductItem>): SellerShopProductItem {
  return {
    itemId: 1,
    name: 'SP mẫu',
    parentSku: 'SKU-1',
    status: 'live',
    priceMin: 10000,
    priceMax: 10000,
    stock: 10,
    coverImage: null,
    ...overrides
  };
}

function makeMockIo(overrides: Partial<DraftUiLoopIo> = {}): DraftUiLoopIo {
  return {
    isDestroyed: () => false,
    getUrl: () => DRAFT_LIST_URL,
    navigate: vi.fn(async () => undefined),
    waitForFinishLoad: vi.fn(async () => undefined),
    readPublishQuota: vi.fn(async () => ({
      ok: true,
      limit: 1000,
      used: 500,
      left: 500,
      text: 'Giới hạn shop: 1000 SP, đang dùng 500, còn trống 500 → lượt này hiển thị tối đa 500 SP.'
    })),
    hasPersistedRun: vi.fn(async () => false),
    runPageSegment: vi.fn(async () => ({
      finished: true as const,
      end: { ok: true, reason: 'đã hết bản nháp', stopped: false },
      run: { round: 2, clicks: 2, removed: 20 },
      summaryText: '✓ Xong: đã hết bản nháp.'
    })),
    sleep: vi.fn(async () => undefined),
    ...overrides
  };
}

describe('analyzeSnapshotProducts', () => {
  it('counts statuses and detects duplicate live SKUs case-insensitively while ignoring blanks and non-live items', () => {
    const items: SellerShopProductItem[] = [
      makeProduct({ itemId: 1, parentSku: ' abc-1 ', status: 'live' }),
      makeProduct({ itemId: 2, parentSku: 'ABC-1', status: 'live' }),
      makeProduct({ itemId: 3, parentSku: 'UNIQUE', status: 'live' }),
      makeProduct({ itemId: 4, parentSku: '   ', status: 'live' }),
      makeProduct({ itemId: 5, parentSku: null, status: 'live' }),
      makeProduct({ itemId: 6, parentSku: 'DRAFT-DUP', status: 'draft' }),
      makeProduct({ itemId: 7, parentSku: 'draft-dup', status: 'draft' }),
      makeProduct({ itemId: 8, parentSku: 'UNIQUE', status: 'violation', violationReason: 'Sai ngành' }),
      makeProduct({ itemId: 9, parentSku: 'VP-1', status: 'violation' }),
      makeProduct({ itemId: 10, parentSku: 'REV-1', status: 'reviewing' })
    ];

    const res = analyzeSnapshotProducts(items);
    expect(res.total).toBe(10);
    expect(res.live).toBe(5);
    expect(res.draft).toBe(2);
    expect(res.violation).toBe(2);
    expect(res.reviewing).toBe(1);
    expect([...res.duplicateLiveSkus]).toEqual(['ABC-1']);
    expect([...res.duplicateLiveItemIds].sort((a, b) => a - b)).toEqual([1, 2]);
    expect(res.duplicateLiveCount).toBe(2);
  });
});

describe('isDraftListUrl', () => {
  it('matches draft list URL with or without trailing slash, query, and hash', () => {
    expect(isDraftListUrl(DRAFT_LIST_URL)).toBe(true);
    expect(isDraftListUrl(`${DRAFT_LIST_URL}/`)).toBe(true);
    expect(isDraftListUrl(`${DRAFT_LIST_URL}?page=2#top`)).toBe(true);
    expect(isDraftListUrl(`${DRAFT_LIST_URL}/?foo=bar`)).toBe(true);
  });

  it('rejects live list, shop picker, other origins, and malformed URLs', () => {
    expect(isDraftListUrl('https://banhang.shopee.vn/portal/product/list/live/all')).toBe(false);
    expect(isDraftListUrl('https://banhang.shopee.vn/portal/shop')).toBe(false);
    expect(isDraftListUrl('https://evil.example/portal/product/list/unpublished/draft')).toBe(false);
    expect(isDraftListUrl('not-a-url')).toBe(false);
  });
});

describe('runDraftUiWithReloadLoop', () => {
  it('returns early with 0 clicks when publish quota left === 0 without navigating or running page segment', async () => {
    const quota = {
      ok: true,
      limit: 1000,
      used: 1000,
      left: 0,
      text: 'Shop đã hết suất (1000/1000) — không hiển thị được thêm SP nào.'
    };
    const io = makeMockIo({
      getUrl: () => 'https://banhang.shopee.vn/portal/product/list/live/all',
      readPublishQuota: vi.fn(async () => quota)
    });

    const res = await runDraftUiWithReloadLoop({
      action: 'publish',
      shopId: 1001,
      io
    });

    expect(res.ok).toBe(true);
    expect(res.action).toBe('publish');
    expect(res.rounds).toBe(0);
    expect(res.clicks).toBe(0);
    expect(res.removed).toBe(0);
    expect(res.quota).toEqual(quota);
    expect(res.summaryText).toBe(quota.text);
    expect(io.navigate).not.toHaveBeenCalled();
    expect(io.runPageSegment).not.toHaveBeenCalled();
  });

  it('completes normal in-place publish run and returns counters, quota, and summary', async () => {
    const io = makeMockIo();
    const res = await runDraftUiWithReloadLoop({
      action: 'publish',
      shopId: 1001,
      io
    });

    expect(res.ok).toBe(true);
    expect(res.rounds).toBe(2);
    expect(res.clicks).toBe(2);
    expect(res.removed).toBe(20);
    expect(res.quota?.left).toBe(500);
    expect(res.summaryText).toContain('✓ Xong');
    expect(io.runPageSegment).toHaveBeenCalledTimes(1);
    expect(io.runPageSegment).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'publish', shopId: 1001, resuming: false })
    );
  });

  it('resumes seamlessly when a full-page reload throws mid-run and persisted run exists', async () => {
    const onLog = vi.fn();
    const runPageSegment = vi
      .fn()
      .mockRejectedValueOnce(new Error('Script failed to execute, this normally means an error was thrown.'))
      .mockResolvedValueOnce({
        finished: true as const,
        end: { ok: true, reason: 'đã hết bản nháp', stopped: false },
        run: { round: 4, clicks: 4, removed: 45 },
        summaryText: '✓ Xong: đã hết bản nháp (sau tải lại).'
      });
    const io = makeMockIo({
      hasPersistedRun: vi.fn(async () => true),
      runPageSegment
    });

    const res = await runDraftUiWithReloadLoop({
      action: 'publish',
      shopId: 1001,
      io,
      onLog
    });

    expect(res.ok).toBe(true);
    expect(res.rounds).toBe(4);
    expect(res.clicks).toBe(4);
    expect(res.removed).toBe(45);
    expect(runPageSegment).toHaveBeenCalledTimes(2);
    expect(runPageSegment).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ resuming: false })
    );
    expect(runPageSegment).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ resuming: true })
    );
    expect(onLog).toHaveBeenCalledWith(
      'info',
      'product-man',
      expect.stringContaining('tiếp tục chạy lượt')
    );
  });

  it('returns needsHuman immediately when redirected to /verify or /login after reload', async () => {
    let currentUrl = DRAFT_LIST_URL;
    const io = makeMockIo({
      getUrl: () => currentUrl,
      hasPersistedRun: vi.fn(async () => true),
      runPageSegment: vi.fn(async () => {
        currentUrl = 'https://banhang.shopee.vn/verify/captcha';
        throw new Error('navigation');
      })
    });

    const res = await runDraftUiWithReloadLoop({
      action: 'publish',
      shopId: 1001,
      io
    });

    expect(res.ok).toBe(false);
    expect(res.needsHuman).toBe(true);
    expect(res.message).toContain('/verify');
    expect(io.hasPersistedRun).not.toHaveBeenCalled();
  });

  it('stops cleanly on AbortSignal without resuming', async () => {
    const controller = new AbortController();
    const io = makeMockIo({
      hasPersistedRun: vi.fn(async () => true),
      runPageSegment: vi.fn(async () => {
        controller.abort();
        throw new Error('aborted during execution');
      })
    });

    const res = await runDraftUiWithReloadLoop({
      action: 'delete',
      shopId: 1001,
      io,
      signal: controller.signal
    });

    expect(res.ok).toBe(false);
    expect(res.needsHuman).toBeUndefined();
    expect(res.message).toBe('Đã dừng bởi người dùng');
    expect(io.runPageSegment).toHaveBeenCalledTimes(1);
    expect(io.hasPersistedRun).not.toHaveBeenCalled();
  });

  it('skips readPublishQuota for delete mode and returns delete summary', async () => {
    const io = makeMockIo({
      runPageSegment: vi.fn(async () => ({
        finished: true as const,
        end: { ok: true, reason: 'đã hết bản nháp', stopped: false },
        run: { round: 3, clicks: 3, removed: 30 },
        summaryText: '✓ Xong: đã hết bản nháp.\n3 vòng, 3 lần bấm Xóa, 30 SP đã rời bản nháp.'
      }))
    });

    const res = await runDraftUiWithReloadLoop({
      action: 'delete',
      shopId: 1001,
      io
    });

    expect(res.ok).toBe(true);
    expect(res.action).toBe('delete');
    expect(res.rounds).toBe(3);
    expect(res.clicks).toBe(3);
    expect(res.removed).toBe(30);
    expect(res.quota).toBeNull();
    expect(res.summaryText).toContain('3 lần bấm Xóa');
    expect(io.readPublishQuota).not.toHaveBeenCalled();
  });
});
