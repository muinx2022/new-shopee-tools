import { describe, expect, it, vi } from 'vitest';
import {
  parseExpectedShopId,
  waitForExpectedShopInfo,
  type ReadShopInfoResult
} from '../src/main/flows/seller-sync-runner';

describe('parseExpectedShopId', () => {
  it('parses valid positive safe integer strings', () => {
    expect(parseExpectedShopId('718429368')).toBe(718429368);
    expect(parseExpectedShopId('  876477475  ')).toBe(876477475);
    expect(parseExpectedShopId('1')).toBe(1);
  });

  it('returns null for non-numeric, empty, zero, negative, or unsafe integer inputs', () => {
    expect(parseExpectedShopId('row-1')).toBeNull();
    expect(parseExpectedShopId('0')).toBeNull();
    expect(parseExpectedShopId('-1')).toBeNull();
    expect(parseExpectedShopId('')).toBeNull();
    expect(parseExpectedShopId('   ')).toBeNull();
    expect(parseExpectedShopId(null)).toBeNull();
    expect(parseExpectedShopId(undefined)).toBeNull();
    expect(parseExpectedShopId('9007199254740993')).toBeNull();
  });
});

describe('waitForExpectedShopInfo', () => {
  it('returns immediately on attempt 0 when shopId matches expectedShopId', async () => {
    const readOnce = vi.fn(async (): Promise<ReadShopInfoResult> => ({
      ok: true,
      shopId: 876477475,
      shopName: 'Jinx Sneakers'
    }));
    const sleep = vi.fn(async () => undefined);
    const onLog = vi.fn();

    const res = await waitForExpectedShopInfo({
      expectedShopId: 876477475,
      readOnce,
      sleep,
      onLog,
      settleWaitsMs: [100, 200]
    });

    expect(res).toEqual({ ok: true, shopId: 876477475, shopName: 'Jinx Sneakers' });
    expect(readOnce).toHaveBeenCalledTimes(1);
    expect(readOnce).toHaveBeenCalledWith(0);
    expect(sleep).not.toHaveBeenCalled();
    expect(onLog).not.toHaveBeenCalled();
  });

  it('retries while tab returns stale shopId and succeeds once target shopId appears', async () => {
    const responses: ReadShopInfoResult[] = [
      { ok: true, shopId: 718429368, shopName: 'Old Shop' },
      { ok: true, shopId: 718429368, shopName: 'Old Shop' },
      { ok: true, shopId: 876477475, shopName: 'Jinx Sneakers' }
    ];
    const readOnce = vi.fn(async (attempt: number) => responses[attempt]);
    const sleep = vi.fn(async () => undefined);
    const onLog = vi.fn();

    const res = await waitForExpectedShopInfo({
      expectedShopId: 876477475,
      readOnce,
      sleep,
      onLog,
      logPrefix: '[Profile A] ',
      settleWaitsMs: [800, 1200, 1500]
    });

    expect(res).toEqual({ ok: true, shopId: 876477475, shopName: 'Jinx Sneakers' });
    expect(readOnce).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenNthCalledWith(1, 800, undefined);
    expect(sleep).toHaveBeenNthCalledWith(2, 1200, undefined);
    expect(onLog).toHaveBeenCalledTimes(2);
    expect(onLog).toHaveBeenNthCalledWith(
      1,
      'info',
      'shop-switch',
      expect.stringContaining('[Profile A] Tab đang hoàn tất chuyển sang shop #876477475 (hiện vẫn là #718429368)')
    );
    expect(onLog).toHaveBeenNthCalledWith(2, 'info', 'shop-switch', expect.stringContaining('(2/3)'));
  });

  it('returns mismatch failure after exhausting settleWaitsMs', async () => {
    const readOnce = vi.fn(async (): Promise<ReadShopInfoResult> => ({
      ok: true,
      shopId: 718429368,
      shopName: 'Stale Shop'
    }));
    const sleep = vi.fn(async () => undefined);
    const onLog = vi.fn();

    const res = await waitForExpectedShopInfo({
      expectedShopId: 876477475,
      readOnce,
      sleep,
      onLog,
      settleWaitsMs: [100, 200]
    });

    expect(res.ok).toBe(false);
    expect(res.mismatch).toBe(true);
    expect(res.shopId).toBe(718429368);
    expect(res.shopName).toBe('Stale Shop');
    expect(res.error).toContain('#876477475');
    expect(res.error).toContain('#718429368');
    expect(readOnce).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('propagates readOnce failure immediately without waiting', async () => {
    const readOnce = vi.fn(async (): Promise<ReadShopInfoResult> => ({
      ok: false,
      error: 'HTTP 401 (cần đăng nhập lại)'
    }));
    const sleep = vi.fn(async () => undefined);
    const onLog = vi.fn();

    const res = await waitForExpectedShopInfo({
      expectedShopId: 876477475,
      readOnce,
      sleep,
      onLog,
      settleWaitsMs: [100, 200]
    });

    expect(res).toEqual({ ok: false, error: 'HTTP 401 (cần đăng nhập lại)' });
    expect(readOnce).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(onLog).not.toHaveBeenCalled();
  });

  it('accepts any valid shopId immediately when expectedShopId is null', async () => {
    const readOnce = vi.fn(async (): Promise<ReadShopInfoResult> => ({
      ok: true,
      shopId: 123456,
      shopName: null
    }));
    const sleep = vi.fn(async () => undefined);

    const res = await waitForExpectedShopInfo({
      expectedShopId: null,
      readOnce,
      sleep,
      settleWaitsMs: [100]
    });

    expect(res).toEqual({ ok: true, shopId: 123456, shopName: null });
    expect(readOnce).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('aborts cleanly when AbortSignal is already aborted before checking', async () => {
    const controller = new AbortController();
    controller.abort();
    const readOnce = vi.fn(async (): Promise<ReadShopInfoResult> => ({
      ok: true,
      shopId: 876477475
    }));

    const res = await waitForExpectedShopInfo({
      expectedShopId: 876477475,
      readOnce,
      signal: controller.signal,
      settleWaitsMs: [100]
    });

    expect(res).toEqual({ ok: false, error: 'Đã dừng bởi người dùng' });
    expect(readOnce).not.toHaveBeenCalled();
  });

  it('aborts cleanly when AbortSignal is triggered during wait', async () => {
    const controller = new AbortController();
    const readOnce = vi.fn(async (): Promise<ReadShopInfoResult> => ({
      ok: true,
      shopId: 718429368,
      shopName: 'Stale Shop'
    }));

    const res = await waitForExpectedShopInfo({
      expectedShopId: 876477475,
      readOnce,
      signal: controller.signal,
      settleWaitsMs: [5000],
      sleep: async (_ms, sig) => {
        controller.abort();
        expect(sig?.aborted).toBe(true);
      }
    });

    expect(res).toEqual({ ok: false, error: 'Đã dừng bởi người dùng' });
    expect(readOnce).toHaveBeenCalledTimes(1);
  });
});
