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
});
