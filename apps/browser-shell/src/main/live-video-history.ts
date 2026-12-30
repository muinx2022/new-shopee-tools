import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  buildLiveVideoShopHistoryKeys,
  normalizeLiveVideoCodeKey,
  type PmLiveVideoClearFailedResultDto,
  type PmLiveVideoClearHistoryInput,
  type PmLiveVideoClearHistoryResultDto,
  type PmLiveVideoFailedEntryDto,
  type PmLiveVideoFailedHistorySnapshotDto,
  type PmLiveVideoFailedShopSummaryDto,
  type PmLiveVideoFileEntryDto,
  type PmLiveVideoHistoryShopKeyInput,
  type PmLiveVideoUploadHistorySnapshotDto
} from '@new-shopee-tools/shared-contracts';

export interface LiveVideoHistoryEntry {
  code: string;
  fileName: string;
  sheet?: string | null;
  uploadedAt: string;
}

export interface LiveVideoFailedEntry {
  code: string;
  fileName: string;
  sheet?: string | null;
  reason: string;
  failedAt: string;
}

export interface LiveVideoShopHistoryBucket {
  label?: string;
  profileName?: string;
  updatedAt: string;
  videos: Record<string, LiveVideoHistoryEntry>;
  failedVideos?: Record<string, LiveVideoFailedEntry>;
}

export interface LiveVideoHistoryFileData {
  version: 1;
  shops: Record<string, LiveVideoShopHistoryBucket>;
}

function emptyHistoryData(): LiveVideoHistoryFileData {
  return { version: 1, shops: {} };
}

export class LiveVideoUploadHistoryStore {
  private data: LiveVideoHistoryFileData | null = null;

  constructor(private readonly filePath: string) {}

  private ensureLoaded(): LiveVideoHistoryFileData {
    if (this.data) return this.data;
    if (!existsSync(this.filePath)) {
      this.data = emptyHistoryData();
      return this.data;
    }
    try {
      const raw = readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<LiveVideoHistoryFileData>;
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        parsed.version !== 1 ||
        !parsed.shops ||
        typeof parsed.shops !== 'object' ||
        Array.isArray(parsed.shops)
      ) {
        this.data = emptyHistoryData();
        return this.data;
      }
      const shops: Record<string, LiveVideoShopHistoryBucket> = {};
      for (const [key, bucket] of Object.entries(parsed.shops)) {
        if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue;
        const rawVideos = (bucket as Partial<LiveVideoShopHistoryBucket>).videos;
        const videos: Record<string, LiveVideoHistoryEntry> = {};
        if (rawVideos && typeof rawVideos === 'object' && !Array.isArray(rawVideos)) {
          for (const [vKey, entry] of Object.entries(rawVideos)) {
            const normKey = normalizeLiveVideoCodeKey(vKey);
            if (!normKey || !entry || typeof entry !== 'object') continue;
            videos[normKey] = {
              code: String(entry.code ?? vKey),
              fileName: String(entry.fileName ?? `${vKey}.mp4`),
              ...(entry.sheet !== undefined ? { sheet: entry.sheet } : {}),
              uploadedAt: String(entry.uploadedAt ?? '')
            };
          }
        }
        const rawFailed = (bucket as Partial<LiveVideoShopHistoryBucket>).failedVideos;
        const failedVideos: Record<string, LiveVideoFailedEntry> = {};
        if (rawFailed && typeof rawFailed === 'object' && !Array.isArray(rawFailed)) {
          for (const [fKey, entry] of Object.entries(rawFailed)) {
            const normKey = normalizeLiveVideoCodeKey(fKey);
            if (!normKey || !entry || typeof entry !== 'object') continue;
            failedVideos[normKey] = {
              code: String(entry.code ?? fKey),
              fileName: String(entry.fileName ?? `${fKey}.mp4`),
              ...(entry.sheet !== undefined ? { sheet: entry.sheet } : {}),
              reason: String(entry.reason ?? 'Lỗi không xác định').trim() || 'Lỗi không xác định',
              failedAt: String(entry.failedAt ?? '')
            };
          }
        }
        shops[key] = {
          ...(typeof bucket.label === 'string' ? { label: bucket.label } : {}),
          ...(typeof bucket.profileName === 'string' ? { profileName: bucket.profileName } : {}),
          updatedAt: String(bucket.updatedAt ?? ''),
          videos,
          ...(Object.keys(failedVideos).length > 0 ? { failedVideos } : {})
        };
      }
      this.data = { version: 1, shops };
    } catch {
      this.data = emptyHistoryData();
    }
    return this.data;
  }

  private save(): void {
    const data = this.ensureLoaded();
    const json = JSON.stringify(data, null, 2);
    const dir = dirname(this.filePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    const tmpPath = `${this.filePath}.tmp`;
    writeFileSync(tmpPath, json, 'utf8');
    try {
      renameSync(tmpPath, this.filePath);
    } catch {
      try {
        writeFileSync(this.filePath, json, 'utf8');
      } finally {
        try {
          if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
        } catch {
          // ignore tmp cleanup failure
        }
      }
    }
  }

  getUploadedCodeSet(target: PmLiveVideoHistoryShopKeyInput): Set<string> {
    const data = this.ensureLoaded();
    const set = new Set<string>();
    const { lookupKeys } = buildLiveVideoShopHistoryKeys(target);
    for (const key of lookupKeys) {
      const bucket = data.shops[key];
      if (!bucket?.videos) continue;
      for (const codeKey of Object.keys(bucket.videos)) {
        const norm = normalizeLiveVideoCodeKey(codeKey);
        if (norm) set.add(norm);
      }
    }
    return set;
  }

  filterFilesForShop(
    target: PmLiveVideoHistoryShopKeyInput,
    files: PmLiveVideoFileEntryDto[]
  ): {
    pendingFiles: PmLiveVideoFileEntryDto[];
    skippedFiles: PmLiveVideoFileEntryDto[];
  } {
    const uploaded = this.getUploadedCodeSet(target);
    const pendingFiles: PmLiveVideoFileEntryDto[] = [];
    const skippedFiles: PmLiveVideoFileEntryDto[] = [];
    for (const f of files) {
      const key = normalizeLiveVideoCodeKey(f.code || f.fileName);
      if (key && uploaded.has(key)) {
        skippedFiles.push(f);
      } else {
        pendingFiles.push(f);
      }
    }
    return { pendingFiles, skippedFiles };
  }

  recordPublished(
    target: PmLiveVideoHistoryShopKeyInput & {
      label?: string;
      profileName?: string;
      sheet?: string | null;
    },
    items: Array<{ code: string; fileName: string; sheet?: string | null }>,
    nowIso?: string
  ): number {
    if (!Array.isArray(items) || items.length === 0) return 0;
    const data = this.ensureLoaded();
    const { primaryKey, lookupKeys } = buildLiveVideoShopHistoryKeys(target);
    const ts = nowIso ?? new Date().toISOString();
    const existing = data.shops[primaryKey] ?? { updatedAt: ts, videos: {} };
    const recordedKeys: string[] = [];
    let recorded = 0;

    for (const item of items) {
      const normKey = normalizeLiveVideoCodeKey(item.code || item.fileName);
      if (!normKey) continue;
      const sheet = item.sheet !== undefined ? item.sheet : target.sheet;
      existing.videos[normKey] = {
        code: item.code || normKey,
        fileName: item.fileName || `${normKey}.mp4`,
        ...(sheet !== undefined ? { sheet } : {}),
        uploadedAt: ts
      };
      recordedKeys.push(normKey);
      recorded += 1;
    }

    if (recorded === 0) return 0;
    if (target.label) {
      existing.label = target.label;
    }
    if (target.profileName) {
      existing.profileName = target.profileName;
    }
    existing.updatedAt = ts;
    data.shops[primaryKey] = existing;

    for (const key of lookupKeys) {
      const bucket = data.shops[key];
      if (!bucket?.failedVideos) continue;
      for (const normKey of recordedKeys) {
        if (normKey in bucket.failedVideos) {
          delete bucket.failedVideos[normKey];
        }
      }
      if (Object.keys(bucket.failedVideos).length === 0) {
        delete bucket.failedVideos;
      }
      if (
        key !== primaryKey &&
        Object.keys(bucket.videos ?? {}).length === 0 &&
        !bucket.failedVideos
      ) {
        delete data.shops[key];
      }
    }

    this.save();
    return recorded;
  }

  recordFailed(
    target: PmLiveVideoHistoryShopKeyInput & {
      label?: string;
      profileName?: string;
      sheet?: string | null;
    },
    items: Array<{
      code: string;
      fileName: string;
      reason: string;
      sheet?: string | null;
    }>,
    nowIso?: string
  ): number {
    if (!Array.isArray(items) || items.length === 0) return 0;
    const data = this.ensureLoaded();
    const { primaryKey } = buildLiveVideoShopHistoryKeys(target);
    const ts = nowIso ?? new Date().toISOString();
    const existing = data.shops[primaryKey] ?? { updatedAt: ts, videos: {} };
    const failedVideos = existing.failedVideos ?? {};
    let recorded = 0;

    for (const item of items) {
      const normKey = normalizeLiveVideoCodeKey(item.code || item.fileName);
      if (!normKey) continue;
      const sheet = item.sheet !== undefined ? item.sheet : target.sheet;
      failedVideos[normKey] = {
        code: item.code || normKey,
        fileName: item.fileName || `${normKey}.mp4`,
        ...(sheet !== undefined ? { sheet } : {}),
        reason: String(item.reason || 'Lỗi không xác định').trim() || 'Lỗi không xác định',
        failedAt: ts
      };
      recorded += 1;
    }

    if (recorded === 0) return 0;
    existing.failedVideos = failedVideos;
    if (target.label) {
      existing.label = target.label;
    }
    if (target.profileName) {
      existing.profileName = target.profileName;
    }
    existing.updatedAt = ts;
    data.shops[primaryKey] = existing;
    this.save();
    return recorded;
  }

  getSnapshot(): PmLiveVideoUploadHistorySnapshotDto {
    const data = this.ensureLoaded();
    let totalShops = 0;
    let totalVideos = 0;
    const codesByShopKey: Record<string, string[]> = {};

    for (const [key, bucket] of Object.entries(data.shops)) {
      const codes = Object.keys(bucket?.videos ?? {}).sort();
      if (codes.length === 0) continue;
      totalShops += 1;
      totalVideos += codes.length;
      codesByShopKey[key] = codes;
    }

    return { totalShops, totalVideos, codesByShopKey };
  }

  getFailedSnapshot(): PmLiveVideoFailedHistorySnapshotDto {
    const data = this.ensureLoaded();
    const shops: PmLiveVideoFailedShopSummaryDto[] = [];
    let totalVideos = 0;

    for (const [shopKey, bucket] of Object.entries(data.shops)) {
      const failedMap = bucket?.failedVideos;
      if (!failedMap) continue;
      const rawEntries = Object.values(failedMap);
      if (rawEntries.length === 0) continue;

      const shopLabel = bucket.label || shopKey;
      const profileName = bucket.profileName ?? null;
      const entries: PmLiveVideoFailedEntryDto[] = rawEntries
        .map((entry) => ({
          shopKey,
          shopLabel,
          profileName,
          code: entry.code,
          fileName: entry.fileName,
          sheet: entry.sheet ?? null,
          reason: entry.reason,
          failedAt: entry.failedAt
        }))
        .sort((a, b) => {
          const timeCmp = b.failedAt.localeCompare(a.failedAt);
          if (timeCmp !== 0) return timeCmp;
          return a.code.localeCompare(b.code, 'vi', { numeric: true, sensitivity: 'base' });
        });

      totalVideos += entries.length;
      shops.push({
        shopKey,
        shopLabel,
        profileName,
        sheet: entries[0]?.sheet ?? null,
        failedCount: entries.length,
        updatedAt: bucket.updatedAt || entries[0]?.failedAt || '',
        entries
      });
    }

    shops.sort((a, b) => {
      const timeCmp = b.updatedAt.localeCompare(a.updatedAt);
      if (timeCmp !== 0) return timeCmp;
      return a.shopLabel.localeCompare(b.shopLabel, 'vi', { numeric: true, sensitivity: 'base' });
    });

    return {
      totalShops: shops.length,
      totalVideos,
      shops
    };
  }

  clear(input?: PmLiveVideoClearHistoryInput): PmLiveVideoClearHistoryResultDto {
    const data = this.ensureLoaded();
    if (!input || input.all === true) {
      let removedShops = 0;
      let removedVideos = 0;
      for (const [key, bucket] of Object.entries(data.shops)) {
        const count = Object.keys(bucket?.videos ?? {}).length;
        if (count > 0) {
          removedShops += 1;
          removedVideos += count;
          bucket.videos = {};
        }
        if (Object.keys(bucket?.failedVideos ?? {}).length === 0) {
          delete data.shops[key];
        }
      }
      if (removedShops > 0 || removedVideos > 0) {
        this.save();
      }
      return {
        removedShops,
        removedVideos,
        snapshot: this.getSnapshot()
      };
    }

    const keysToDelete = new Set<string>();
    for (const target of input.targets ?? []) {
      for (const key of buildLiveVideoShopHistoryKeys(target).lookupKeys) {
        keysToDelete.add(key);
      }
    }

    let removedShops = 0;
    let removedVideos = 0;
    let changed = false;
    for (const key of keysToDelete) {
      const bucket = data.shops[key];
      if (!bucket) continue;
      const count = Object.keys(bucket.videos ?? {}).length;
      if (count > 0) {
        removedShops += 1;
        removedVideos += count;
        bucket.videos = {};
        changed = true;
      }
      if (Object.keys(bucket.failedVideos ?? {}).length === 0) {
        delete data.shops[key];
        changed = true;
      }
    }

    if (changed) {
      this.save();
    }

    return {
      removedShops,
      removedVideos,
      snapshot: this.getSnapshot()
    };
  }

  clearFailed(input?: PmLiveVideoClearHistoryInput): PmLiveVideoClearFailedResultDto {
    const data = this.ensureLoaded();
    if (!input || input.all === true) {
      let removedShops = 0;
      let removedVideos = 0;
      let changed = false;
      for (const [key, bucket] of Object.entries(data.shops)) {
        const count = Object.keys(bucket?.failedVideos ?? {}).length;
        if (count > 0) {
          removedShops += 1;
          removedVideos += count;
          delete bucket.failedVideos;
          changed = true;
        }
        if (Object.keys(bucket?.videos ?? {}).length === 0 && !bucket?.failedVideos) {
          delete data.shops[key];
          changed = true;
        }
      }
      if (changed) {
        this.save();
      }
      return {
        removedShops,
        removedVideos,
        snapshot: this.getFailedSnapshot()
      };
    }

    const keysToDelete = new Set<string>();
    for (const target of input.targets ?? []) {
      for (const key of buildLiveVideoShopHistoryKeys(target).lookupKeys) {
        keysToDelete.add(key);
      }
    }

    let removedShops = 0;
    let removedVideos = 0;
    let changed = false;
    for (const key of keysToDelete) {
      const bucket = data.shops[key];
      if (!bucket) continue;
      const count = Object.keys(bucket.failedVideos ?? {}).length;
      if (count > 0) {
        removedShops += 1;
        removedVideos += count;
        delete bucket.failedVideos;
        changed = true;
      }
      if (Object.keys(bucket.videos ?? {}).length === 0 && !bucket.failedVideos) {
        delete data.shops[key];
        changed = true;
      }
    }

    if (changed) {
      this.save();
    }

    return {
      removedShops,
      removedVideos,
      snapshot: this.getFailedSnapshot()
    };
  }
}
