import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  buildLiveVideoShopHistoryKeys,
  normalizeLiveVideoCodeKey,
  type PmLiveVideoClearHistoryInput,
  type PmLiveVideoClearHistoryResultDto,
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

export interface LiveVideoShopHistoryBucket {
  label?: string;
  updatedAt: string;
  videos: Record<string, LiveVideoHistoryEntry>;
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
        shops[key] = {
          ...(typeof bucket.label === 'string' ? { label: bucket.label } : {}),
          updatedAt: String(bucket.updatedAt ?? ''),
          videos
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
    target: PmLiveVideoHistoryShopKeyInput & { label?: string; sheet?: string | null },
    items: Array<{ code: string; fileName: string; sheet?: string | null }>,
    nowIso?: string
  ): number {
    if (!Array.isArray(items) || items.length === 0) return 0;
    const data = this.ensureLoaded();
    const { primaryKey } = buildLiveVideoShopHistoryKeys(target);
    const ts = nowIso ?? new Date().toISOString();
    const existing = data.shops[primaryKey] ?? { updatedAt: ts, videos: {} };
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
      recorded += 1;
    }

    if (recorded === 0) return 0;
    if (target.label) {
      existing.label = target.label;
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

  clear(input?: PmLiveVideoClearHistoryInput): PmLiveVideoClearHistoryResultDto {
    const data = this.ensureLoaded();
    if (!input || input.all === true) {
      let removedShops = 0;
      let removedVideos = 0;
      for (const bucket of Object.values(data.shops)) {
        const count = Object.keys(bucket?.videos ?? {}).length;
        if (count > 0) {
          removedShops += 1;
          removedVideos += count;
        }
      }
      data.shops = {};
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
      }
      delete data.shops[key];
      changed = true;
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
}
