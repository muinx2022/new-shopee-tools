import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildLiveVideoShopHistoryKeys,
  normalizeLiveVideoCodeKey,
  type PmLiveVideoFileEntryDto
} from '@new-shopee-tools/shared-contracts';
import { LiveVideoUploadHistoryStore } from '../src/main/live-video-history';

const tempDirs: string[] = [];

function makeTempHistoryFile(name = 'history.json'): string {
  const dir = mkdtempSync(join(tmpdir(), 'nst-lv-hist-'));
  tempDirs.push(dir);
  return join(dir, name);
}

function makeFiles(codes: string[]): PmLiveVideoFileEntryDto[] {
  return codes.map((code) => ({
    code,
    fileName: `${code}.mp4`,
    filePath: `C:\\videos\\${code}.mp4`,
    bytes: 1024
  }));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('live-video-history helpers & store', () => {
  it('normalizeLiveVideoCodeKey trims whitespace, strips .mp4, and lowercases', () => {
    expect(normalizeLiveVideoCodeKey('  N0001.MP4  ')).toBe('n0001');
    expect(normalizeLiveVideoCodeKey('AbC_12.mp4')).toBe('abc_12');
    expect(normalizeLiveVideoCodeKey('  ')).toBe('');
  });

  it('buildLiveVideoShopHistoryKeys handles shopId primary + row fallback and missing shopId', () => {
    expect(
      buildLiveVideoShopHistoryKeys({ profileId: 7, rowKey: 'ShopA', shopId: 12345 })
    ).toEqual({
      primaryKey: 'shop:12345',
      lookupKeys: ['shop:12345', 'row:7:shopa']
    });
    expect(buildLiveVideoShopHistoryKeys({ profileId: 7, rowKey: 'ShopA', shopId: null })).toEqual({
      primaryKey: 'row:7:shopa',
      lookupKeys: ['row:7:shopa']
    });
    expect(buildLiveVideoShopHistoryKeys({ profileId: 3, rowKey: '', shopId: 0 })).toEqual({
      primaryKey: 'row:3:unknown',
      lookupKeys: ['row:3:unknown']
    });
  });

  it('recovers cleanly from missing or corrupted JSON files', () => {
    const missing = makeTempHistoryFile('missing.json');
    const store1 = new LiveVideoUploadHistoryStore(missing);
    expect(store1.getSnapshot()).toEqual({ totalShops: 0, totalVideos: 0, codesByShopKey: {} });

    const corrupt = makeTempHistoryFile('corrupt.json');
    writeFileSync(corrupt, '{not-valid-json', 'utf8');
    const store2 = new LiveVideoUploadHistoryStore(corrupt);
    expect(store2.getSnapshot()).toEqual({ totalShops: 0, totalVideos: 0, codesByShopKey: {} });

    const wrongVersion = makeTempHistoryFile('wrong-version.json');
    writeFileSync(wrongVersion, JSON.stringify({ version: 99, shops: {} }), 'utf8');
    const store3 = new LiveVideoUploadHistoryStore(wrongVersion);
    expect(store3.getSnapshot()).toEqual({ totalShops: 0, totalVideos: 0, codesByShopKey: {} });
  });

  it('persists recordPublished across reloads, preserves order in filterFilesForShop, and matches case-insensitively with .mp4', () => {
    const file = makeTempHistoryFile();
    const store = new LiveVideoUploadHistoryStore(file);
    const shop = { profileId: 1, rowKey: 'rk-1', shopId: 101, label: 'Shop 1', sheet: 'S1' };

    expect(store.recordPublished(shop, [])).toBe(0);
    expect(
      store.recordPublished(
        shop,
        [
          { code: 'N0002', fileName: 'N0002.mp4' },
          { code: 'n0004.MP4', fileName: 'n0004.MP4' }
        ],
        '2026-12-30T00:00:00.000Z'
      )
    ).toBe(2);

    // Confirm raw JSON persisted cleanly
    const persisted = JSON.parse(readFileSync(file, 'utf8'));
    expect(persisted.version).toBe(1);
    expect(Object.keys(persisted.shops['shop:101'].videos).sort()).toEqual(['n0002', 'n0004']);

    // Reload fresh store instance
    const reloaded = new LiveVideoUploadHistoryStore(file);
    const filtered = reloaded.filterFilesForShop(
      { profileId: 1, rowKey: 'rk-1', shopId: 101 },
      makeFiles(['N0005', 'n0002', 'N0001', 'N0004', 'N0003'])
    );
    expect(filtered.pendingFiles.map((f) => f.code)).toEqual(['N0005', 'N0001', 'N0003']);
    expect(filtered.skippedFiles.map((f) => f.code)).toEqual(['n0002', 'N0004']);

    expect(reloaded.getSnapshot()).toEqual({
      totalShops: 1,
      totalVideos: 2,
      codesByShopKey: {
        'shop:101': ['n0002', 'n0004']
      }
    });
  });

  it('merges row: fallback on lookup and clears targeted (including row:) or all buckets', () => {
    const file = makeTempHistoryFile();
    const store = new LiveVideoUploadHistoryStore(file);

    // Legacy bucket recorded without shopId -> row:2:rk-a
    store.recordPublished(
      { profileId: 2, rowKey: 'rk-a', shopId: null, label: 'Shop A legacy' },
      [{ code: 'N0001', fileName: 'N0001.mp4' }]
    );
    // Later recorded with shopId -> shop:201
    store.recordPublished(
      { profileId: 2, rowKey: 'rk-a', shopId: 201, label: 'Shop A' },
      [{ code: 'N0002', fileName: 'N0002.mp4' }]
    );
    // Another shop
    store.recordPublished(
      { profileId: 2, rowKey: 'rk-b', shopId: 202, label: 'Shop B' },
      [{ code: 'N0003', fileName: 'N0003.mp4' }]
    );

    const setA = store.getUploadedCodeSet({ profileId: 2, rowKey: 'rk-a', shopId: 201 });
    expect([...setA].sort()).toEqual(['n0001', 'n0002']);

    // Clear target A (must clear both shop:201 and row:2:rk-a, leaving shop:202 intact)
    const clearedA = store.clear({
      targets: [{ profileId: 2, rowKey: 'rk-a', shopId: 201 }]
    });
    expect(clearedA.removedShops).toBe(2);
    expect(clearedA.removedVideos).toBe(2);
    expect(clearedA.snapshot).toEqual({
      totalShops: 1,
      totalVideos: 1,
      codesByShopKey: { 'shop:202': ['n0003'] }
    });

    // Clear all
    const clearedAll = store.clear({ all: true });
    expect(clearedAll.removedShops).toBe(1);
    expect(clearedAll.removedVideos).toBe(1);
    expect(clearedAll.snapshot).toEqual({
      totalShops: 0,
      totalVideos: 0,
      codesByShopKey: {}
    });
  });

  it('persists recordFailed with details and reloads getFailedSnapshot()', () => {
    const file = makeTempHistoryFile();
    const store = new LiveVideoUploadHistoryStore(file);
    const shop = {
      profileId: 5,
      rowKey: 'rk-err',
      shopId: 505,
      label: 'Shop Lỗi',
      profileName: 'Acc 5',
      sheet: 'SheetErr'
    };

    expect(store.recordFailed(shop, [])).toBe(0);
    expect(
      store.recordFailed(
        shop,
        [
          {
            code: 'N0002',
            fileName: 'N0002.mp4',
            reason: 'Không lưu được chi tiết video'
          },
          {
            code: 'n0001.MP4',
            fileName: 'n0001.MP4',
            sheet: 'SheetCustom',
            reason: '   '
          }
        ],
        '2026-12-30T10:00:00.000Z'
      )
    ).toBe(2);

    const reloaded = new LiveVideoUploadHistoryStore(file);
    expect(reloaded.getSnapshot()).toEqual({ totalShops: 0, totalVideos: 0, codesByShopKey: {} });
    const snap = reloaded.getFailedSnapshot();
    expect(snap.totalShops).toBe(1);
    expect(snap.totalVideos).toBe(2);
    expect(snap.shops[0]).toMatchObject({
      shopKey: 'shop:505',
      shopLabel: 'Shop Lỗi',
      profileName: 'Acc 5',
      failedCount: 2,
      updatedAt: '2026-12-30T10:00:00.000Z'
    });
    expect(snap.shops[0].entries).toEqual([
      {
        shopKey: 'shop:505',
        shopLabel: 'Shop Lỗi',
        profileName: 'Acc 5',
        code: 'n0001.MP4',
        fileName: 'n0001.MP4',
        sheet: 'SheetCustom',
        reason: 'Lỗi không xác định',
        failedAt: '2026-12-30T10:00:00.000Z'
      },
      {
        shopKey: 'shop:505',
        shopLabel: 'Shop Lỗi',
        profileName: 'Acc 5',
        code: 'N0002',
        fileName: 'N0002.mp4',
        sheet: 'SheetErr',
        reason: 'Không lưu được chi tiết video',
        failedAt: '2026-12-30T10:00:00.000Z'
      }
    ]);
  });

  it('automatically removes failed entries (including row: fallback) when recordPublished succeeds', () => {
    const file = makeTempHistoryFile();
    const store = new LiveVideoUploadHistoryStore(file);

    store.recordFailed(
      { profileId: 7, rowKey: 'rk-cross', shopId: null, label: 'Shop Cross', profileName: 'Acc 7' },
      [
        { code: 'N0001', fileName: 'N0001.mp4', reason: 'Lỗi cũ' },
        { code: 'N0002', fileName: 'N0002.mp4', reason: 'Vẫn lỗi' }
      ],
      '2026-12-30T08:00:00.000Z'
    );
    store.recordFailed(
      { profileId: 7, rowKey: 'rk-cross', shopId: 707, label: 'Shop Cross', profileName: 'Acc 7' },
      [{ code: 'N0001', fileName: 'N0001.mp4', reason: 'Lỗi ở shop key' }],
      '2026-12-30T08:30:00.000Z'
    );

    // Publish N0001 -> must remove N0001 from both shop:707 and row:7:rk-cross
    store.recordPublished(
      { profileId: 7, rowKey: 'rk-cross', shopId: 707, label: 'Shop Cross', profileName: 'Acc 7' },
      [{ code: 'n0001.mp4', fileName: 'N0001.mp4' }],
      '2026-12-30T09:00:00.000Z'
    );
    expect(store.getFailedSnapshot().totalVideos).toBe(1);
    expect(store.getFailedSnapshot().shops.map((s) => s.shopKey)).toEqual(['row:7:rk-cross']);
    expect(store.getFailedSnapshot().shops[0].entries.map((e) => e.code)).toEqual(['N0002']);

    // Publish N0002 -> must remove N0002 and delete empty row:7:rk-cross bucket
    store.recordPublished(
      { profileId: 7, rowKey: 'rk-cross', shopId: 707, label: 'Shop Cross', profileName: 'Acc 7' },
      [{ code: 'N0002', fileName: 'N0002.mp4' }],
      '2026-12-30T09:30:00.000Z'
    );
    expect(store.getFailedSnapshot()).toEqual({ totalShops: 0, totalVideos: 0, shops: [] });
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    expect(raw.shops['row:7:rk-cross']).toBeUndefined();
  });

  it('keeps failedVideos on clear() and keeps published videos on clearFailed()', () => {
    const file = makeTempHistoryFile();
    const store = new LiveVideoUploadHistoryStore(file);
    const shopA = { profileId: 3, rowKey: 'rk-a', shopId: 301, label: 'Shop A' };
    const shopB = { profileId: 3, rowKey: 'rk-b', shopId: 302, label: 'Shop B' };

    store.recordPublished(shopA, [{ code: 'P1', fileName: 'P1.mp4' }]);
    store.recordFailed(shopA, [{ code: 'F1', fileName: 'F1.mp4', reason: 'Lỗi A' }]);
    store.recordPublished(shopB, [{ code: 'P2', fileName: 'P2.mp4' }]);
    store.recordFailed(shopB, [{ code: 'F2', fileName: 'F2.mp4', reason: 'Lỗi B' }]);

    // clear() targeted shopA must remove only P1, keeping F1 & shopB
    const clearedA = store.clear({ targets: [shopA] });
    expect(clearedA.removedShops).toBe(1);
    expect(clearedA.removedVideos).toBe(1);
    expect(clearedA.snapshot.codesByShopKey).toEqual({ 'shop:302': ['p2'] });
    expect(store.getFailedSnapshot().totalVideos).toBe(2);

    // clear({ all: true }) must remove P2 while keeping F1 and F2
    const clearedAll = store.clear({ all: true });
    expect(clearedAll.removedShops).toBe(1);
    expect(clearedAll.removedVideos).toBe(1);
    expect(store.getSnapshot()).toEqual({ totalShops: 0, totalVideos: 0, codesByShopKey: {} });
    expect(store.getFailedSnapshot().totalVideos).toBe(2);

    // Re-add published video on shopB, then clearFailed() must keep it
    store.recordPublished(shopB, [{ code: 'P3', fileName: 'P3.mp4' }]);
    const clearedFailA = store.clearFailed({ targets: [shopA] });
    expect(clearedFailA.removedShops).toBe(1);
    expect(clearedFailA.removedVideos).toBe(1);
    expect(clearedFailA.snapshot.totalVideos).toBe(1);
    expect(store.getSnapshot().codesByShopKey).toEqual({ 'shop:302': ['p3'] });

    const clearedFailAll = store.clearFailed({ all: true });
    expect(clearedFailAll.removedShops).toBe(1);
    expect(clearedFailAll.removedVideos).toBe(1);
    expect(clearedFailAll.snapshot).toEqual({ totalShops: 0, totalVideos: 0, shops: [] });
    expect(store.getSnapshot().codesByShopKey).toEqual({ 'shop:302': ['p3'] });
  });
});
