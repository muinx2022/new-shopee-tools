import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { WebContents } from 'electron';
import {
  normalizeLiveVideoCodeKey,
  type BrowserProfileDto,
  type FlowActionResult,
  type LogLevel,
  type PmLiveVideoFileEntryDto,
  type PmLiveVideoItemResultDto,
  type PmLiveVideoScanFolderInput,
  type PmLiveVideoScanFolderResultDto,
  type PmLiveVideoSheetSummaryDto,
  type PmLiveVideoShopProgressDto,
  type PmLiveVideoShopTargetInput,
  type PmLiveVideoUploadRunInput,
  type PmLiveVideoUploadRunStatusDto,
  type TabAttention
} from '@new-shopee-tools/shared-contracts';
import type { SessionManager } from '../session-manager';
import type { TabManager } from '../tab-manager';
import { classifyShopeeTabAlert, isBanhangUrl } from '../shopee-url-classifier';
import {
  acquireTrustedDebuggerLease,
  ensureTrustedDebugger,
  trustedClearFocusedInput,
  trustedClick,
  trustedPressKey,
  trustedTypeText
} from '../trusted-input';
import { closeOrReturnShopTab, loadUrlSafe, sleepOrReject } from './flow-common';
import { readShopInfoOnly } from './seller-sync-runner';
import { getSellerReturnUrl } from './subaccount-entry-flow';
import {
  findExcelSheetKey,
  readLiveVideoExcelWorkbook,
  sliceLiveVideoExcelSheetRows,
  validateLiveVideoRowRange,
  type LiveVideoExcelRow
} from './live-video-xlsx-reader';

export const CREATOR_VIDEO_UPLOAD_URL =
  'https://banhang.shopee.vn/creator-center/video-upload/upload';
export const MAX_CREATOR_VIDEO_BATCH = 30;
export const MAX_CREATOR_VIDEO_PRODUCTS = 6;
export const MAX_CREATOR_VIDEO_CAPTION_LEN = 150;
export const MAX_CREATOR_VIDEO_BYTES = 1024 * 1024 * 1024;

export type LiveVideoMode = 'single' | 'multi';

export interface LiveVideoTimings {
  dropzoneWaitMs: number;
  fileChooserWaitMs: number;
  uploadWaitMs: number;
  detailWaitMs: number;
  modalWaitMs: number;
  modalResultsWaitMs: number;
  modalCloseWaitMs: number;
  listReturnWaitMs: number;
  publishButtonWaitMs: number;
  publishWaitMs: number;
  pollMs: number;
  batchPauseMs: number;
  afterActionMs: number;
}

export const DEFAULT_LIVE_VIDEO_TIMINGS: Readonly<LiveVideoTimings> = Object.freeze({
  dropzoneWaitMs: 30_000,
  fileChooserWaitMs: 8_000,
  uploadWaitMs: 180_000,
  detailWaitMs: 15_000,
  modalWaitMs: 15_000,
  modalResultsWaitMs: 15_000,
  modalCloseWaitMs: 10_000,
  listReturnWaitMs: 15_000,
  publishButtonWaitMs: 15_000,
  publishWaitMs: 45_000,
  pollMs: 500,
  batchPauseMs: 1_500,
  afterActionMs: 350
});

const NATURAL_COLLATOR = new Intl.Collator('vi', { numeric: true, sensitivity: 'base' });

function alertMessage(alert: Exclude<TabAttention, null>): string {
  return alert === 'verify'
    ? 'Shopee yêu cầu xác minh (Captcha / OTP) — hãy hoàn tất trên trình duyệt rồi chạy lại.'
    : 'Tab đã chuyển về trang đăng nhập Shopee — hãy đăng nhập lại rồi chạy lại.';
}

function isHumanAuthError(err: unknown): boolean {
  const msg = String((err as { message?: unknown })?.message ?? err ?? '').toLowerCase();
  return (
    msg.includes('opaqueredirect') ||
    msg.includes('chuyển hướng') ||
    msg.includes('cần đăng nhập') ||
    msg.includes('đăng nhập lại') ||
    msg.includes('xác minh') ||
    msg.includes('captcha') ||
    msg.includes('http 401')
  );
}

function trunc(v: unknown, n = 180): string {
  const s = String(v ?? '').trim();
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

function normalizeCodeKey(raw: string): string {
  return normalizeLiveVideoCodeKey(raw);
}

/**
 * Tách danh sách mã file video do người dùng nhập (cách nhau dấu phẩy hoặc xuống dòng),
 * tự bỏ đuôi `.mp4` nếu nhập kèm, giữ thứ tự và loại trùng không phân biệt hoa/thường.
 */
export function parseVideoCodeFilter(raw?: string | null): string[] {
  const text = String(raw ?? '').trim();
  if (!text) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of text.split(/[,\r\n]+/)) {
    const cleaned = part.trim().replace(/\.mp4$/i, '').trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(cleaned);
  }
  return result;
}

export function normalizeLiveVideoBatchSize(raw?: number | null): number {
  if (raw == null || !Number.isFinite(raw)) return MAX_CREATOR_VIDEO_BATCH;
  return Math.max(1, Math.min(MAX_CREATOR_VIDEO_BATCH, Math.floor(raw)));
}

interface DirectoryMp4Inventory {
  ok: boolean;
  videoDirectory: string;
  mp4Names: string[];
  validFiles: PmLiveVideoFileEntryDto[];
  validByCode: Map<string, PmLiveVideoFileEntryDto>;
  allOversized: string[];
  oversizedByCode: Map<string, string>;
  error?: string;
}

function readDirectoryMp4Inventory(videoDirectory: string): DirectoryMp4Inventory {
  const empty: DirectoryMp4Inventory = {
    ok: false,
    videoDirectory,
    mp4Names: [],
    validFiles: [],
    validByCode: new Map(),
    allOversized: [],
    oversizedByCode: new Map()
  };

  if (!videoDirectory) {
    return { ...empty, error: 'Chưa chọn thư mục video (.mp4).' };
  }
  if (!existsSync(videoDirectory)) {
    return { ...empty, error: `Thư mục không tồn tại: ${videoDirectory}` };
  }

  let isDir = false;
  try {
    isDir = statSync(videoDirectory).isDirectory();
  } catch (err) {
    return { ...empty, error: `Không đọc được thư mục: ${trunc(err)}` };
  }
  if (!isDir) {
    return { ...empty, error: `Đường dẫn không phải thư mục: ${videoDirectory}` };
  }

  let entries: Array<{ name: string; isFile: () => boolean }>;
  try {
    entries = readdirSync(videoDirectory, { withFileTypes: true });
  } catch (err) {
    return { ...empty, error: `Không thể liệt kê thư mục: ${trunc(err)}` };
  }

  const mp4Names = entries
    .filter((entry) => entry.isFile() && /\.mp4$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => NATURAL_COLLATOR.compare(a, b));

  const validFiles: PmLiveVideoFileEntryDto[] = [];
  const validByCode = new Map<string, PmLiveVideoFileEntryDto>();
  const allOversized: string[] = [];
  const oversizedByCode = new Map<string, string>();

  for (const fileName of mp4Names) {
    const filePath = join(videoDirectory, fileName);
    let bytes = 0;
    try {
      bytes = statSync(filePath).size;
    } catch {
      continue;
    }
    const code = fileName.replace(/\.mp4$/i, '').trim();
    const codeKey = code.toLowerCase();
    if (bytes > MAX_CREATOR_VIDEO_BYTES) {
      allOversized.push(fileName);
      if (!oversizedByCode.has(codeKey)) {
        oversizedByCode.set(codeKey, fileName);
      }
      continue;
    }
    if (bytes <= 0) {
      continue;
    }
    const entry: PmLiveVideoFileEntryDto = { fileName, filePath, code, bytes };
    validFiles.push(entry);
    if (!validByCode.has(codeKey)) {
      validByCode.set(codeKey, entry);
    }
  }

  return {
    ok: true,
    videoDirectory,
    mp4Names,
    validFiles,
    validByCode,
    allOversized,
    oversizedByCode
  };
}

function formatRowRangeLabel(fromRow: number, toRow: number): string {
  if (fromRow > 0 && toRow > 0) return `${fromRow} → ${toRow}`;
  if (fromRow > 0) return `${fromRow} → hết`;
  if (toRow > 0) return `đầu → ${toRow}`;
  return 'tất cả';
}

function mapExcelRowsToFiles(
  rows: LiveVideoExcelRow[],
  inventory: DirectoryMp4Inventory
): {
  files: PmLiveVideoFileEntryDto[];
  missingCodes: string[];
  oversizedFiles: string[];
} {
  const files: PmLiveVideoFileEntryDto[] = [];
  const missingCodes: string[] = [];
  const oversizedFiles: string[] = [];

  for (const row of rows) {
    const key = normalizeCodeKey(row.sku);
    const hit = inventory.validByCode.get(key);
    if (hit) {
      files.push({
        ...hit,
        excelTitle: row.title,
        excelRow: row.rowNumber
      });
      continue;
    }
    const oversizedName = inventory.oversizedByCode.get(key);
    if (oversizedName) {
      oversizedFiles.push(oversizedName);
      continue;
    }
    missingCodes.push(row.sku);
  }

  return { files, missingCodes, oversizedFiles };
}

/**
 * Quét thư mục `.mp4` cục bộ cho Creator Center (hoặc khớp với từng Sheet trong file Excel `SKU - Tiêu đề`):
 * - Khi có `excelFilePath`: lọc theo dải dòng `[fromRow, toRow]`, khử trùng SKU trong dải, giữ đúng thứ tự dòng Excel, gắn `excelTitle` + `excelRow`.
 * - Khi không có `excelFilePath`: sắp xếp tự nhiên tiếng Việt, lọc theo `videoCodesText` nếu có.
 */
export function scanLiveVideoFolder(
  input: PmLiveVideoScanFolderInput
): PmLiveVideoScanFolderResultDto {
  const videoDirectory = String(input.videoDirectory ?? '').trim();
  const excelFilePath = String(input.excelFilePath ?? '').trim();
  const batchSize = normalizeLiveVideoBatchSize(input.batchSize);
  const range = validateLiveVideoRowRange(input.fromRow, input.toRow);
  const filterCodes = parseVideoCodeFilter(input.videoCodesText);

  if (excelFilePath) {
    const wb = readLiveVideoExcelWorkbook(excelFilePath);
    if (!wb.ok) {
      return {
        ok: false,
        videoDirectory,
        totalMp4InDir: 0,
        matchedCount: 0,
        willUploadCount: 0,
        batchSize,
        totalBatches: 0,
        usingExcel: true,
        fromRow: range.fromRow,
        toRow: range.toRow,
        excelFilePath,
        excelSheets: [],
        excelSheetSummaries: [],
        excelSelectedSheet: null,
        excelRowCount: 0,
        duplicateSkus: [],
        files: [],
        missingCodes: [],
        oversizedFiles: [],
        error: wb.error || 'Không đọc được file Excel.'
      };
    }

    const selectedSheet = findExcelSheetKey(wb.sheets, input.excelSheetName) ?? wb.sheets[0] ?? null;

    if (!range.ok) {
      const fallbackSummaries: PmLiveVideoSheetSummaryDto[] = wb.sheets.map((name) => {
        const data = wb.bySheet.get(name)!;
        return {
          sheetName: name,
          rowCount: data.rows.length,
          totalRowCount: data.allRows.length,
          matchedCount: 0,
          matchedCodes: [],
          missingCodes: [],
          oversizedFiles: [],
          duplicateSkus: data.duplicateSkus,
          previewItems: data.rows.slice(0, 6).map((r) => ({
            fileName: `${r.sku}.mp4`,
            code: r.sku,
            title: r.title
          }))
        };
      });
      const selData = selectedSheet ? wb.bySheet.get(selectedSheet) : undefined;
      return {
        ok: false,
        videoDirectory,
        totalMp4InDir: 0,
        matchedCount: 0,
        willUploadCount: 0,
        batchSize,
        totalBatches: 0,
        usingExcel: true,
        fromRow: range.fromRow,
        toRow: range.toRow,
        excelFilePath,
        excelSheets: wb.sheets,
        excelSheetSummaries: fallbackSummaries,
        excelSelectedSheet: selectedSheet,
        excelRowCount: selData?.rows.length ?? 0,
        duplicateSkus: selData?.duplicateSkus ?? [],
        files: [],
        missingCodes: [],
        oversizedFiles: [],
        error: range.error || 'Dải dòng không hợp lệ.'
      };
    }

    const inv = readDirectoryMp4Inventory(videoDirectory);

    if (!inv.ok) {
      const summaries: PmLiveVideoSheetSummaryDto[] = wb.sheets.map((name) => {
        const data = wb.bySheet.get(name)!;
        const sliced = sliceLiveVideoExcelSheetRows(data, range.fromRow, range.toRow);
        return {
          sheetName: name,
          rowCount: sliced.rows.length,
          totalRowCount: sliced.totalRowCount,
          matchedCount: 0,
          matchedCodes: [],
          missingCodes: [],
          oversizedFiles: [],
          duplicateSkus: sliced.duplicateSkus,
          previewItems: sliced.rows.slice(0, 6).map((r) => ({
            fileName: `${r.sku}.mp4`,
            code: r.sku,
            title: r.title
          }))
        };
      });
      const selSummary = summaries.find((s) => s.sheetName === selectedSheet);
      return {
        ok: false,
        videoDirectory,
        totalMp4InDir: 0,
        matchedCount: 0,
        willUploadCount: 0,
        batchSize,
        totalBatches: 0,
        usingExcel: true,
        fromRow: range.fromRow,
        toRow: range.toRow,
        excelFilePath,
        excelSheets: wb.sheets,
        excelSheetSummaries: summaries,
        excelSelectedSheet: selectedSheet,
        excelRowCount: selSummary?.rowCount ?? 0,
        duplicateSkus: selSummary?.duplicateSkus ?? [],
        files: [],
        missingCodes: [],
        oversizedFiles: [],
        error: inv.error || 'Chưa chọn thư mục video (.mp4).'
      };
    }

    const summaries: PmLiveVideoSheetSummaryDto[] = [];
    let selectedFiles: PmLiveVideoFileEntryDto[] = [];
    let selectedMissing: string[] = [];
    let selectedOversized: string[] = [];
    let selectedDup: string[] = [];
    let selectedRowCount = 0;

    for (const sheetName of wb.sheets) {
      const sheetData = wb.bySheet.get(sheetName)!;
      const sliced = sliceLiveVideoExcelSheetRows(sheetData, range.fromRow, range.toRow);
      const mapped = mapExcelRowsToFiles(sliced.rows, inv);
      summaries.push({
        sheetName,
        rowCount: sliced.rows.length,
        totalRowCount: sliced.totalRowCount,
        matchedCount: mapped.files.length,
        matchedCodes: mapped.files.map((f) => f.code),
        missingCodes: mapped.missingCodes,
        oversizedFiles: mapped.oversizedFiles,
        duplicateSkus: sliced.duplicateSkus,
        previewItems:
          mapped.files.length > 0
            ? mapped.files.slice(0, 6).map((f) => ({
                fileName: f.fileName,
                code: f.code,
                title: f.excelTitle ?? ''
              }))
            : sliced.rows.slice(0, 6).map((r) => ({
                fileName: `${r.sku}.mp4`,
                code: r.sku,
                title: r.title
              }))
      });

      if (sheetName === selectedSheet) {
        selectedFiles = mapped.files;
        selectedMissing = mapped.missingCodes;
        selectedOversized = mapped.oversizedFiles;
        selectedDup = sliced.duplicateSkus;
        selectedRowCount = sliced.rows.length;
      }
    }

    return {
      ok: true,
      videoDirectory,
      totalMp4InDir: inv.mp4Names.length,
      matchedCount: selectedFiles.length,
      willUploadCount: selectedFiles.length,
      batchSize,
      totalBatches: selectedFiles.length > 0 ? Math.ceil(selectedFiles.length / batchSize) : 0,
      usingExcel: true,
      fromRow: range.fromRow,
      toRow: range.toRow,
      excelFilePath,
      excelSheets: wb.sheets,
      excelSheetSummaries: summaries,
      excelSelectedSheet: selectedSheet,
      excelRowCount: selectedRowCount,
      duplicateSkus: selectedDup,
      files: selectedFiles,
      missingCodes: selectedMissing,
      oversizedFiles: selectedOversized,
      error: null
    };
  }

  const inv = readDirectoryMp4Inventory(videoDirectory);
  if (!inv.ok) {
    return {
      ok: false,
      videoDirectory,
      totalMp4InDir: 0,
      matchedCount: 0,
      willUploadCount: 0,
      batchSize,
      totalBatches: 0,
      usingExcel: false,
      files: [],
      missingCodes: filterCodes,
      oversizedFiles: [],
      error: inv.error || 'Không quét được thư mục video.'
    };
  }

  if (filterCodes.length === 0) {
    return {
      ok: true,
      videoDirectory,
      totalMp4InDir: inv.mp4Names.length,
      matchedCount: inv.validFiles.length,
      willUploadCount: Math.min(inv.validFiles.length, batchSize),
      batchSize,
      totalBatches: inv.validFiles.length > 0 ? Math.ceil(inv.validFiles.length / batchSize) : 0,
      usingExcel: false,
      files: inv.validFiles,
      missingCodes: [],
      oversizedFiles: inv.allOversized,
      error: null
    };
  }

  const matchedFiles: PmLiveVideoFileEntryDto[] = [];
  const missingCodes: string[] = [];
  const matchedOversized: string[] = [];

  for (const rawCode of filterCodes) {
    const key = normalizeCodeKey(rawCode);
    const hit = inv.validByCode.get(key);
    if (hit) {
      matchedFiles.push(hit);
      continue;
    }
    const oversizedName = inv.oversizedByCode.get(key);
    if (oversizedName) {
      matchedOversized.push(oversizedName);
      continue;
    }
    missingCodes.push(rawCode);
  }

  return {
    ok: true,
    videoDirectory,
    totalMp4InDir: inv.mp4Names.length,
    matchedCount: matchedFiles.length,
    willUploadCount: Math.min(matchedFiles.length, batchSize),
    batchSize,
    totalBatches: matchedFiles.length > 0 ? Math.ceil(matchedFiles.length / batchSize) : 0,
    usingExcel: false,
    files: matchedFiles,
    missingCodes,
    oversizedFiles: matchedOversized,
    error: null
  };
}

/**
 * Chuẩn hoá hashtag về dạng `#tag1 #tag2`:
 * - Hỗ trợ `#tag1 #tag2`, `tag1, tag2`, `#ao thun, ##dep`, nhiều dòng.
 * - Loại `#` dư, loại khoảng trắng nội bộ từng tag, bỏ trùng không phân biệt hoa/thường.
 */
export function normalizeHashtags(raw?: string | null): string {
  const input = String(raw ?? '').trim();
  if (!input) return '';

  const hasDelimiter = /[,;\r\n]/.test(input);
  const segments = hasDelimiter ? input.split(/[,;\r\n]+/) : [input];
  const rawTokens: string[] = [];

  for (const seg of segments) {
    const trimmed = seg.trim();
    if (!trimmed) continue;
    if (trimmed.includes('#')) {
      for (const piece of trimmed.split(/#+/)) {
        const cleaned = piece.replace(/\s+/g, '').trim();
        if (cleaned) rawTokens.push(cleaned);
      }
    } else if (hasDelimiter) {
      const cleaned = trimmed.replace(/\s+/g, '').trim();
      if (cleaned) rawTokens.push(cleaned);
    } else {
      for (const piece of trimmed.split(/\s+/)) {
        const cleaned = piece.trim();
        if (cleaned) rawTokens.push(cleaned);
      }
    }
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of rawTokens) {
    const clean = token.replace(/#/g, '').replace(/\s+/g, '');
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(`#${clean}`);
  }
  return out.join(' ');
}

function truncateAtWordBoundary(text: string, limit: number): string {
  if (limit <= 0) return '';
  if (text.length <= limit) return text;
  const slice = text.slice(0, limit);
  if (/\s/.test(text[limit])) {
    return slice.trimEnd();
  }
  const lastSpace = slice.lastIndexOf(' ');
  if (lastSpace > 0) {
    return slice.slice(0, lastSpace).trimEnd();
  }
  return slice.trimEnd();
}

/**
 * Ghép tiêu đề + hashtag trong giới hạn `maxLen` (mặc định 150 ký tự):
 * luôn giữ nguyên phần `#hashtag` ở cuối khi hashtag vừa `maxLen`, và cắt tiêu đề theo ranh giới từ.
 */
export function composeCreatorVideoCaption(opts: {
  excelTitle?: string | null;
  firstProductName?: string | null;
  defaultTitle?: string | null;
  hashtags?: string | null;
  useFirstProductNameAsTitle: boolean;
  maxLen?: number;
}): string {
  const maxLen = Math.max(0, Math.floor(opts.maxLen ?? MAX_CREATOR_VIDEO_CAPTION_LEN));
  if (maxLen === 0) return '';

  const tags = normalizeHashtags(opts.hashtags);
  const firstProd = String(opts.firstProductName ?? '').replace(/\s+/g, ' ').trim();
  const fallback = String(opts.defaultTitle ?? '').replace(/\s+/g, ' ').trim();
  let title: string;
  if (opts.excelTitle !== undefined && opts.excelTitle !== null) {
    title = String(opts.excelTitle).replace(/\s+/g, ' ').trim();
  } else {
    title = opts.useFirstProductNameAsTitle && firstProd ? firstProd : fallback;
  }

  if (!tags) {
    return truncateAtWordBoundary(title, maxLen);
  }
  if (tags.length >= maxLen) {
    const kept = truncateAtWordBoundary(tags, maxLen);
    return kept || tags.slice(0, maxLen).trimEnd();
  }
  if (!title) {
    return tags;
  }

  const available = maxLen - tags.length - 1;
  if (available <= 0) {
    return tags;
  }
  const fittedTitle = truncateAtWordBoundary(title, available);
  return fittedTitle ? `${fittedTitle} ${tags}` : tags;
}

export function chunkFilesForCreatorUpload(
  files: PmLiveVideoFileEntryDto[],
  autoChainBatches: boolean,
  batchSize = MAX_CREATOR_VIDEO_BATCH
): PmLiveVideoFileEntryDto[][] {
  if (!Array.isArray(files) || files.length === 0) return [];
  const size = Math.max(1, Math.floor(batchSize));
  if (!autoChainBatches) {
    return [files.slice(0, size)];
  }
  const batches: PmLiveVideoFileEntryDto[][] = [];
  for (let i = 0; i < files.length; i += size) {
    batches.push(files.slice(i, i + size));
  }
  return batches;
}

export function createIdleLiveVideoUploadStatus(): PmLiveVideoUploadRunStatusDto {
  return {
    ok: true,
    message: 'Sẵn sàng',
    running: false,
    runId: null,
    profileId: null,
    parallelCount: 1,
    completedAccounts: 0,
    activeProfileNames: [],
    profileProgress: [],
    currentShopIndex: 0,
    totalShops: 0,
    currentBatchIndex: 0,
    totalBatches: 0,
    currentVideoIndex: 0,
    totalVideosInBatch: 0,
    currentFileName: '',
    phaseText: 'Sẵn sàng',
    needsHuman: false,
    completedShops: 0,
    restrictedShops: 0,
    skippedShops: 0,
    failedShops: 0,
    totalPublished: 0,
    totalFailed: 0,
    totalSkipped: 0,
    shops: [],
    errorLines: [],
    summaryText: ''
  };
}

// ═════════════ Page IO Contract ═════════════

export interface LiveVideoUploadReadyResult {
  ok: boolean;
  mode?: LiveVideoMode;
  failedFiles?: Array<{ fileName: string; reason: string }>;
  error?: string;
  needsHuman?: boolean;
}

export interface LiveVideoSelectProductsResult {
  ok: boolean;
  selectedCount: number;
  firstProductName: string | null;
  reason?: string;
}

export interface LiveVideoFillCaptionResult {
  ok: boolean;
  captionApplied: string;
  reason?: string;
}

export interface LiveVideoPublishResult {
  ok: boolean;
  reason?: string;
  needsHuman?: boolean;
}

export interface LiveVideoDropzoneCheckResult {
  found: boolean;
  locked?: boolean;
  redirectedUrl?: string | null;
  reason?: string;
  timedOutOnUploadRoute?: boolean;
}

export interface LiveVideoSelectFilesResult {
  ok: boolean;
  method?: string;
  error?: string;
  locked?: boolean;
  needsHuman?: boolean;
}

export interface LiveVideoPageIo {
  navigateToUploadPage: (signal?: AbortSignal) => Promise<void>;
  getUrl: () => string | null;
  checkAlert?: (url: string) => TabAttention;
  isDestroyed?: () => boolean;
  waitForDropzone: (
    timeoutMs: number,
    signal?: AbortSignal
  ) => Promise<boolean | LiveVideoDropzoneCheckResult>;
  selectVideoFiles: (
    filePaths: string[],
    signal?: AbortSignal
  ) => Promise<LiveVideoSelectFilesResult>;
  waitForUploadViewReady: (
    fileNames: string[],
    timeoutMs: number,
    signal?: AbortSignal
  ) => Promise<LiveVideoUploadReadyResult>;
  removeFailedMultiRows: (
    failedFileNames: string[],
    signal?: AbortSignal
  ) => Promise<{ removed: string[]; remaining: string[] }>;
  openMultiRowDetail: (
    fileName: string,
    signal?: AbortSignal
  ) => Promise<{ ok: boolean; reason?: string; debugHtml?: string }>;
  selectProductsInModal: (
    keyword: string,
    maxProducts: number,
    signal?: AbortSignal
  ) => Promise<LiveVideoSelectProductsResult>;
  fillCaption: (
    caption: string,
    signal?: AbortSignal
  ) => Promise<LiveVideoFillCaptionResult>;
  saveDetailAndReturnToList: (
    signal?: AbortSignal
  ) => Promise<{ ok: boolean; reason?: string }>;
  cancelDetailAndReturn: (
    mode: LiveVideoMode,
    signal?: AbortSignal
  ) => Promise<{ ok: boolean; returnedToList?: boolean; reason?: string }>;
  ensureTermsAccepted: (
    signal?: AbortSignal
  ) => Promise<{ ok: boolean; alreadyChecked: boolean; reason?: string }>;
  clickPublishAndWait: (
    expectedCount: number,
    mode: LiveVideoMode,
    timeoutMs: number,
    signal?: AbortSignal
  ) => Promise<LiveVideoPublishResult>;
}

// ═════════════ Pure Orchestrator ═════════════

function formatRedirectUrlNote(rawUrl: string | null | undefined, fallbackReason?: string): string {
  if (rawUrl) {
    try {
      const u = new URL(rawUrl);
      if (
        u.pathname &&
        u.pathname !== '/' &&
        u.pathname !== '/creator-center/video-upload/upload'
      ) {
        return ` (bị chuyển hướng sang ${u.pathname})`;
      }
      return fallbackReason?.trim() ? ` (${fallbackReason.trim()})` : '';
    } catch {
      return fallbackReason?.trim() ? ` (${fallbackReason.trim()})` : '';
    }
  }
  return fallbackReason?.trim() ? ` (${fallbackReason.trim()})` : '';
}

function formatStoppedHeadline(status: PmLiveVideoUploadRunStatusDto): string {
  const restrictedPart =
    status.restrictedShops > 0 ? ` / ${status.restrictedShops} không upload được` : '';
  const skippedPart =
    (status.skippedShops ?? 0) > 0 ? ` / ${status.skippedShops} đã đăng trước đó` : '';
  const skippedVidPart =
    (status.totalSkipped ?? 0) > 0 ? ` (bỏ qua ${status.totalSkipped} video đã đăng)` : '';
  return `Đã dừng Upload Video sau ${status.completedShops} xong${restrictedPart}${skippedPart} / ${status.failedShops} lỗi${skippedVidPart}.`;
}

function cloneItem(item: PmLiveVideoItemResultDto): PmLiveVideoItemResultDto {
  return { ...item };
}

function cloneShopProgress(p: PmLiveVideoShopProgressDto): PmLiveVideoShopProgressDto {
  return {
    ...p,
    items: p.items.map(cloneItem),
    errorLines: [...p.errorLines]
  };
}

function cloneRunStatus(s: PmLiveVideoUploadRunStatusDto): PmLiveVideoUploadRunStatusDto {
  return {
    ...s,
    shops: s.shops.map(cloneShopProgress),
    errorLines: [...s.errorLines]
  };
}

export interface LiveVideoHistoryAdapter {
  getUploadedCodes: (target: PmLiveVideoShopTargetInput) => ReadonlySet<string>;
  recordPublished: (
    target: PmLiveVideoShopTargetInput,
    items: Array<{ code: string; fileName: string; sheet?: string | null }>
  ) => void;
  recordFailed?: (
    target: PmLiveVideoShopTargetInput,
    items: Array<{
      code: string;
      fileName: string;
      reason: string;
      sheet?: string | null;
    }>
  ) => void;
}

export interface LiveVideoShopDeps {
  target: PmLiveVideoShopTargetInput;
  files: PmLiveVideoFileEntryDto[];
  skippedFiles?: PmLiveVideoFileEntryDto[];
  onBatchPublished?: (items: Array<{ code: string; fileName: string }>) => void;
  onItemsFailed?: (
    items: Array<{ code: string; fileName: string; reason: string }>
  ) => void;
  batchSize?: number;
  usingExcel?: boolean;
  defaultTitle?: string;
  hashtags?: string;
  useFirstProductNameAsTitle: boolean;
  autoChainBatches: boolean;
  io: LiveVideoPageIo;
  timings?: Partial<LiveVideoTimings>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  onProgress?: (update: {
    shopProgress: PmLiveVideoShopProgressDto;
    phaseText: string;
    currentBatchIndex: number;
    totalBatches: number;
    currentVideoIndex: number;
    totalVideosInBatch: number;
    currentFileName: string;
  }) => void;
  onLog?: (level: LogLevel, source: string, message: string) => void;
}

export interface LiveVideoShopResult {
  shopProgress: PmLiveVideoShopProgressDto;
  needsHuman: boolean;
  aborted: boolean;
}

export async function runLiveVideoUploadForShop(
  deps: LiveVideoShopDeps
): Promise<LiveVideoShopResult> {
  const t: LiveVideoTimings = { ...DEFAULT_LIVE_VIDEO_TIMINGS, ...(deps.timings ?? {}) };
  const sleep = deps.sleep ?? sleepOrReject;
  const checkAlert = deps.io.checkAlert ?? classifyShopeeTabAlert;
  const effectiveBatchSize = normalizeLiveVideoBatchSize(deps.batchSize);
  const effectiveAutoChain = deps.usingExcel ? true : Boolean(deps.autoChainBatches);
  const batches = chunkFilesForCreatorUpload(
    deps.files,
    effectiveAutoChain,
    effectiveBatchSize
  );
  const preSkipped = deps.skippedFiles ?? [];
  const newVideosCount = batches.reduce((acc, b) => acc + b.length, 0);
  const totalVideos = newVideosCount + preSkipped.length;

  const shopProgress: PmLiveVideoShopProgressDto = {
    profileId: deps.target.profileId,
    profileName: deps.target.profileName,
    discoveredShopId: deps.target.discoveredShopId,
    rowKey: deps.target.rowKey,
    shopId: deps.target.shopId ?? null,
    label: deps.target.label,
    sheet: deps.target.sheet ?? null,
    status: 'running',
    stepLabel: 'Khởi tạo',
    totalVideos,
    publishedVideos: 0,
    failedVideos: 0,
    skippedVideos: preSkipped.length,
    batchesRun: 0,
    items: preSkipped.map((f) => ({
      fileName: f.fileName,
      code: f.code,
      status: 'skipped' as const,
      selectedProducts: 0,
      captionUsed: '',
      reason: 'Đã đăng trước đó (theo lịch sử upload)'
    })),
    summary: '',
    errorLines: []
  };

  let curBatchIdx = 0;
  let curVideoIdx = 0;
  let curBatchTotal = 0;
  let curFileName = '';
  let needsHuman = false;
  let aborted = false;
  let shopRestricted = false;
  let restrictedReason = '';
  let stopReason: string | null = null;

  const emit = (phaseText: string) => {
    deps.onProgress?.({
      shopProgress: cloneShopProgress(shopProgress),
      phaseText,
      currentBatchIndex: curBatchIdx,
      totalBatches: batches.length,
      currentVideoIndex: curVideoIdx,
      totalVideosInBatch: curBatchTotal,
      currentFileName: curFileName
    });
  };

  const failedBuffer: Array<{ code: string; fileName: string; reason: string }> = [];

  const flushFailedBuffer = () => {
    if (failedBuffer.length === 0) return;
    const batch = failedBuffer.slice();
    failedBuffer.length = 0;
    try {
      deps.onItemsFailed?.(batch);
    } catch {
      // do not abort active upload if failed history persistence fails
    }
  };

  const recordItem = (item: PmLiveVideoItemResultDto) => {
    shopProgress.items.push(item);
    if (item.status === 'published') {
      shopProgress.publishedVideos += 1;
    } else if (item.status === 'failed') {
      shopProgress.failedVideos += 1;
      const reason = item.reason || 'Lỗi không xác định';
      const errLine = `${item.fileName}: ${reason}`;
      shopProgress.errorLines.push(errLine);
      failedBuffer.push({ code: item.code, fileName: item.fileName, reason });
    }
  };

  const checkGuard = (): 'aborted' | 'human' | null => {
    if (deps.signal?.aborted) {
      aborted = true;
      stopReason = stopReason ?? 'Đã dừng bởi người dùng.';
      return 'aborted';
    }
    if (deps.io.isDestroyed?.()) {
      stopReason = 'Tab shop đã đóng giữa chừng.';
      return 'aborted';
    }
    const url = deps.io.getUrl();
    if (url) {
      const alert = checkAlert(url);
      if (alert) {
        needsHuman = true;
        stopReason = alertMessage(alert);
        return 'human';
      }
    }
    return null;
  };

  if (batches.length === 0) {
    shopProgress.status = 'failed';
    shopProgress.stepLabel = 'Không có video';
    shopProgress.summary = 'Không tìm thấy file .mp4 hợp lệ để đăng.';
    emit(`[${deps.target.label}] ${shopProgress.summary}`);
    return {
      shopProgress: cloneShopProgress(shopProgress),
      needsHuman: false,
      aborted: false
    };
  }

  for (let bIdx = 0; bIdx < batches.length; bIdx++) {
    const batch = batches[bIdx];
    curBatchIdx = bIdx + 1;
    curBatchTotal = batch.length;
    curVideoIdx = 0;
    curFileName = '';

    if (checkGuard()) break;

    shopProgress.batchesRun += 1;
    shopProgress.stepLabel = `Đợt ${curBatchIdx}/${batches.length} · Mở trang`;
    emit(`[${deps.target.label}] Đợt ${curBatchIdx}/${batches.length}: đang mở Creator Center…`);

    try {
      await deps.io.navigateToUploadPage(deps.signal);
    } catch (err) {
      if (deps.signal?.aborted) {
        aborted = true;
        stopReason = 'Đã dừng bởi người dùng.';
        break;
      }
      const msg = trunc((err as Error)?.message ?? err);
      if (isHumanAuthError(msg)) {
        needsHuman = true;
        stopReason = msg;
        break;
      }
      for (const f of batch) {
        recordItem({
          fileName: f.fileName,
          code: f.code,
          status: 'failed',
          selectedProducts: 0,
          captionUsed: '',
          reason: `Không mở được trang upload: ${msg}`
        });
      }
      flushFailedBuffer();
      deps.onLog?.('error', 'live-video', `[${deps.target.label}] Lỗi mở trang upload: ${msg}`);
      continue;
    }

    if (checkGuard()) break;

    shopProgress.stepLabel = `Đợt ${curBatchIdx}/${batches.length} · Chờ khung chọn video`;
    emit(`[${deps.target.label}] Đợt ${curBatchIdx}/${batches.length}: chờ dropzone Chọn Video…`);
    const dropzoneRes = await deps.io.waitForDropzone(t.dropzoneWaitMs, deps.signal);
    if (checkGuard()) break;
    let dz: LiveVideoDropzoneCheckResult =
      typeof dropzoneRes === 'boolean'
        ? { found: dropzoneRes, redirectedUrl: deps.io.getUrl() }
        : dropzoneRes;
    if (
      bIdx === 0 &&
      shopProgress.publishedVideos === 0 &&
      !dz.found &&
      !dz.locked &&
      dz.timedOutOnUploadRoute
    ) {
      deps.onLog?.(
        'warn',
        'live-video',
        `[${deps.target.label}] Quá thời gian chờ khung Chọn Video — đang tải lại trang upload thử lại 1 lần…`
      );
      let retryNavFailed = false;
      try {
        await deps.io.navigateToUploadPage(deps.signal);
      } catch (err) {
        if (deps.signal?.aborted) {
          aborted = true;
          stopReason = 'Đã dừng bởi người dùng.';
          break;
        }
        const msg = trunc((err as Error)?.message ?? err);
        if (isHumanAuthError(msg)) {
          needsHuman = true;
          stopReason = msg;
          break;
        }
        retryNavFailed = true;
        const failReason = `Không mở lại được trang upload sau timeout dropzone: ${msg}`;
        for (const f of batch) {
          recordItem({
            fileName: f.fileName,
            code: f.code,
            status: 'failed',
            selectedProducts: 0,
            captionUsed: '',
            reason: failReason
          });
        }
        flushFailedBuffer();
        deps.onLog?.('error', 'live-video', `[${deps.target.label}] ${failReason}`);
      }
      if (retryNavFailed) break;
      if (checkGuard()) break;

      const retryDropzoneRes = await deps.io.waitForDropzone(t.dropzoneWaitMs, deps.signal);
      if (checkGuard()) break;
      dz =
        typeof retryDropzoneRes === 'boolean'
          ? { found: retryDropzoneRes, redirectedUrl: deps.io.getUrl() }
          : retryDropzoneRes;

      if (!dz.found && !dz.locked && dz.timedOutOnUploadRoute) {
        const failReason =
          dz.reason ||
          `Quá thời gian chờ khung Chọn Video sau khi tải lại (đợt ${curBatchIdx}).`;
        for (const f of batch) {
          recordItem({
            fileName: f.fileName,
            code: f.code,
            status: 'failed',
            selectedProducts: 0,
            captionUsed: '',
            reason: failReason
          });
        }
        flushFailedBuffer();
        deps.onLog?.(
          'error',
          'live-video',
          `[${deps.target.label}] ${failReason} (không đánh dấu bị khoá).`
        );
        break;
      }
    }
    if (!dz.found) {
      const redirectUrl = dz.redirectedUrl ?? deps.io.getUrl();
      const urlNote = formatRedirectUrlNote(redirectUrl, dz.reason);
      if (bIdx === 0 && shopProgress.publishedVideos === 0) {
        shopRestricted = true;
        shopProgress.batchesRun = 0;
        if (dz.locked) {
          restrictedReason = `Shop đang bị Shopee khoá (không upload được video — ${dz.reason || 'không bấm được nút "Chọn Video"'}).`;
          deps.onLog?.(
            'warn',
            'live-video',
            `[${deps.target.label}] ${restrictedReason} Bỏ qua shop này và chuyển sang shop tiếp theo.`
          );
        } else {
          restrictedReason = `Shop đang bị hạn chế không upload được video — không thấy ô chọn file${urlNote}.`;
          deps.onLog?.(
            'warn',
            'live-video',
            `[${deps.target.label}] ${restrictedReason} Dừng shop này và chuyển sang shop khác.`
          );
        }
        shopProgress.errorLines.push(restrictedReason);
        break;
      }
      const reason = `Không thấy khung chọn video (Chọn Video / input file) ở đợt ${curBatchIdx}${urlNote}.`;
      for (let rIdx = bIdx; rIdx < batches.length; rIdx++) {
        for (const f of batches[rIdx]) {
          recordItem({
            fileName: f.fileName,
            code: f.code,
            status: 'failed',
            selectedProducts: 0,
            captionUsed: '',
            reason
          });
        }
      }
      flushFailedBuffer();
      deps.onLog?.(
        'error',
        'live-video',
        `[${deps.target.label}] ${reason} Dừng các đợt còn lại của shop.`
      );
      break;
    }

    shopProgress.stepLabel = `Đợt ${curBatchIdx}/${batches.length} · Chọn ${batch.length} video`;
    emit(
      `[${deps.target.label}] Đợt ${curBatchIdx}/${batches.length}: đang chọn ${batch.length} file .mp4…`
    );
    const selRes = await deps.io.selectVideoFiles(
      batch.map((f) => f.filePath),
      deps.signal
    );
    if (selRes.needsHuman) {
      needsHuman = true;
      stopReason = selRes.error || 'Shopee yêu cầu xác minh hoặc đăng nhập lại.';
      break;
    }
    if (checkGuard()) break;
    if (!selRes.ok) {
      if (selRes.locked) {
        if (bIdx === 0 && shopProgress.publishedVideos === 0) {
          shopRestricted = true;
          shopProgress.batchesRun = 0;
          restrictedReason =
            selRes.error ||
            'Shop đang bị Shopee khoá (không upload được video — không bấm được nút "Chọn Video").';
          shopProgress.errorLines.push(restrictedReason);
          deps.onLog?.(
            'warn',
            'live-video',
            `[${deps.target.label}] ${restrictedReason} Bỏ qua shop này và chuyển sang shop tiếp theo.`
          );
          break;
        }
        const reason =
          selRes.error || 'Shop đang bị Shopee khoá — không bấm được nút "Chọn Video".';
        for (let rIdx = bIdx; rIdx < batches.length; rIdx++) {
          for (const f of batches[rIdx]) {
            recordItem({
              fileName: f.fileName,
              code: f.code,
              status: 'failed',
              selectedProducts: 0,
              captionUsed: '',
              reason
            });
          }
        }
        flushFailedBuffer();
        deps.onLog?.(
          'warn',
          'live-video',
          `[${deps.target.label}] ${reason} Dừng các đợt còn lại của shop.`
        );
        break;
      }
      const reason = selRes.error || 'Không đưa được file video vào ô tải lên.';
      for (const f of batch) {
        recordItem({
          fileName: f.fileName,
          code: f.code,
          status: 'failed',
          selectedProducts: 0,
          captionUsed: '',
          reason
        });
      }
      flushFailedBuffer();
      deps.onLog?.('error', 'live-video', `[${deps.target.label}] ${reason}`);
      continue;
    }

    deps.onLog?.(
      'info',
      'live-video',
      `[${deps.target.label}] Đã nạp ${batch.length} video qua ${selRes.method || 'cdp'}.`
    );

    shopProgress.stepLabel = `Đợt ${curBatchIdx}/${batches.length} · Chờ tải lên`;
    emit(
      `[${deps.target.label}] Đợt ${curBatchIdx}/${batches.length}: đang chờ Shopee tải ${batch.length} video…`
    );
    const readyRes = await deps.io.waitForUploadViewReady(
      batch.map((f) => f.fileName),
      t.uploadWaitMs,
      deps.signal
    );
    if (readyRes.needsHuman) {
      needsHuman = true;
      stopReason = readyRes.error || 'Shopee yêu cầu xác minh hoặc đăng nhập lại.';
      break;
    }
    if (checkGuard()) break;

    const mode: LiveVideoMode = readyRes.mode ?? (batch.length === 1 ? 'single' : 'multi');
    const failedUploadMap = new Map<string, string>();
    for (const ff of readyRes.failedFiles ?? []) {
      failedUploadMap.set(ff.fileName.toLowerCase(), ff.reason || 'Tải video lên thất bại');
    }

    if (mode === 'multi' && failedUploadMap.size > 0) {
      const failedNames = batch
        .filter((f) => failedUploadMap.has(f.fileName.toLowerCase()))
        .map((f) => f.fileName);
      if (failedNames.length > 0) {
        deps.onLog?.(
          'warn',
          'live-video',
          `[${deps.target.label}] Phát hiện ${failedNames.length} video lỗi tải lên — đang xoá dòng lỗi: ${failedNames.join(', ')}`
        );
        await deps.io.removeFailedMultiRows(failedNames, deps.signal).catch(() => undefined);
        for (const f of batch) {
          const reason = failedUploadMap.get(f.fileName.toLowerCase());
          if (reason !== undefined) {
            recordItem({
              fileName: f.fileName,
              code: f.code,
              status: 'failed',
              selectedProducts: 0,
              captionUsed: '',
              reason
            });
          }
        }
        flushFailedBuffer();
      }
    }

    const validFiles = batch.filter((f) => !failedUploadMap.has(f.fileName.toLowerCase()));
    if (!readyRes.ok && validFiles.length === batch.length) {
      const reason = readyRes.error || 'Quá thời gian chờ Shopee tải video lên.';
      for (const f of validFiles) {
        recordItem({
          fileName: f.fileName,
          code: f.code,
          status: 'failed',
          selectedProducts: 0,
          captionUsed: '',
          reason
        });
      }
      flushFailedBuffer();
      deps.onLog?.('error', 'live-video', `[${deps.target.label}] ${reason}`);
      continue;
    }

    if (validFiles.length === 0) {
      deps.onLog?.(
        'warn',
        'live-video',
        `[${deps.target.label}] Đợt ${curBatchIdx} không còn video hợp lệ nào sau khi lọc dòng lỗi.`
      );
      continue;
    }

    const preparedForPublish: Array<{
      file: PmLiveVideoFileEntryDto;
      selectedProducts: number;
      captionUsed: string;
      note?: string;
    }> = [];

    curBatchTotal = validFiles.length;
    for (let fIdx = 0; fIdx < validFiles.length; fIdx++) {
      const file = validFiles[fIdx];
      curVideoIdx = fIdx + 1;
      curFileName = file.fileName;

      if (checkGuard()) break;

      if (mode === 'multi') {
        shopProgress.stepLabel = `Đợt ${curBatchIdx}/${batches.length} · Mở ${file.fileName}`;
        emit(
          `[${deps.target.label}] (${curVideoIdx}/${validFiles.length}) Mở "Thêm tiêu đề" cho ${file.fileName}…`
        );
        const openRes = await deps.io.openMultiRowDetail(file.fileName, deps.signal);
        if (checkGuard()) break;
        if (!openRes.ok) {
          recordItem({
            fileName: file.fileName,
            code: file.code,
            status: 'failed',
            selectedProducts: 0,
            captionUsed: '',
            reason: openRes.reason || 'Không mở được form "Thêm tiêu đề".'
          });
          flushFailedBuffer();
          deps.onLog?.(
            'error',
            'live-video',
            `[${deps.target.label}] ${file.fileName}: ${openRes.reason || 'Không mở được form Thêm tiêu đề'}`
          );
          if (openRes.debugHtml) {
            deps.onLog?.(
              'warn',
              'live-video',
              `[${deps.target.label}] [HTML cột Thao tác ${file.fileName}] ${openRes.debugHtml}`
            );
          }
          continue;
        }
      }

      const needsFirstProductForTitle =
        !deps.usingExcel && Boolean(deps.useFirstProductNameAsTitle);
      let selectedProducts = 0;
      let firstProductName: string | null = null;
      let productReason: string | undefined;
      let captionUsed = '';
      let note: string | undefined;

      const runSelectProducts = async (): Promise<boolean> => {
        shopProgress.stepLabel = `Đợt ${curBatchIdx}/${batches.length} · Gắn SP ${file.code}`;
        emit(
          `[${deps.target.label}] (${curVideoIdx}/${validFiles.length}) Tìm & gắn SP mã "${file.code}"…`
        );
        const prodRes = await deps.io.selectProductsInModal(
          file.code,
          MAX_CREATOR_VIDEO_PRODUCTS,
          deps.signal
        );
        if (checkGuard()) return false;

        selectedProducts = prodRes.ok ? Math.max(0, prodRes.selectedCount) : 0;
        firstProductName = prodRes.ok ? prodRes.firstProductName : null;
        productReason = prodRes.reason;
        if (selectedProducts > 0) {
          deps.onLog?.(
            'info',
            'live-video',
            `[${deps.target.label}] ${file.fileName}: đã chọn ${selectedProducts} SP${firstProductName ? ` (đầu tiên: "${trunc(firstProductName, 60)}")` : ''}.`
          );
        }
        return true;
      };

      const runFillCaption = async (): Promise<boolean> => {
        const caption = composeCreatorVideoCaption({
          excelTitle: deps.usingExcel ? (file.excelTitle ?? '') : undefined,
          firstProductName,
          defaultTitle: deps.defaultTitle,
          hashtags: deps.hashtags,
          useFirstProductNameAsTitle: deps.useFirstProductNameAsTitle,
          maxLen: MAX_CREATOR_VIDEO_CAPTION_LEN
        });

        if (caption) {
          shopProgress.stepLabel = `Đợt ${curBatchIdx}/${batches.length} · Điền tiêu đề ${file.code}`;
          emit(
            `[${deps.target.label}] (${curVideoIdx}/${validFiles.length}) Điền tiêu đề (${caption.length}/${MAX_CREATOR_VIDEO_CAPTION_LEN} ký tự)…`
          );
          const capRes = await deps.io.fillCaption(caption, deps.signal);
          if (checkGuard()) return false;
          if (capRes.ok) {
            captionUsed = capRes.captionApplied || caption;
          } else {
            note = capRes.reason || 'Không điền được tiêu đề';
            deps.onLog?.(
              'warn',
              'live-video',
              `[${deps.target.label}] ${file.fileName}: ${note}`
            );
          }
        }
        return true;
      };

      if (needsFirstProductForTitle) {
        if (!(await runSelectProducts())) break;
        if (selectedProducts > 0) {
          if (!(await runFillCaption())) break;
        }
      } else {
        if (!(await runFillCaption())) break;
        if (!(await runSelectProducts())) break;
      }

      if (selectedProducts === 0) {
        const baseReason = productReason || `Không tìm thấy sản phẩm nào khớp "${file.code}".`;
        shopProgress.stepLabel = `Đợt ${curBatchIdx}/${batches.length} · Huỷ ${file.fileName}`;
        emit(
          `[${deps.target.label}] (${curVideoIdx}/${validFiles.length}) Không tìm thấy SP khớp mã "${file.code}" — bấm Hủy…`
        );
        deps.onLog?.(
          'warn',
          'live-video',
          `[${deps.target.label}] ${file.fileName}: không tìm thấy SP khớp mã "${file.code}"${productReason ? ` (${productReason})` : ''} — bấm Hủy và xoá video khỏi danh sách.`
        );
        const cancelRes = await deps.io.cancelDetailAndReturn(mode, deps.signal);
        if (checkGuard()) break;

        let cleanupNote = '';
        if (!cancelRes.ok) {
          cleanupNote = cancelRes.reason || 'Không bấm Hủy & quay lại được danh sách video.';
          deps.onLog?.('error', 'live-video', `[${deps.target.label}] ${file.fileName}: ${cleanupNote}`);
        } else if (mode === 'multi' || cancelRes.returnedToList) {
          shopProgress.stepLabel = `Đợt ${curBatchIdx}/${batches.length} · Xoá ${file.fileName}`;
          emit(
            `[${deps.target.label}] (${curVideoIdx}/${validFiles.length}) Đang xoá ${file.fileName} khỏi danh sách…`
          );
          const delRes = await deps.io
            .removeFailedMultiRows([file.fileName], deps.signal)
            .catch(() => ({ removed: [] as string[], remaining: [file.fileName] }));
          if (checkGuard()) break;

          const targetLower = file.fileName.toLowerCase();
          const wasRemoved = delRes.removed.some((n) => n.toLowerCase() === targetLower);
          if (wasRemoved) {
            deps.onLog?.(
              'info',
              'live-video',
              `[${deps.target.label}] ${file.fileName}: đã xoá video khỏi danh sách.`
            );
          } else {
            cleanupNote = 'Không xoá được dòng video khỏi danh sách.';
            deps.onLog?.('warn', 'live-video', `[${deps.target.label}] ${file.fileName}: ${cleanupNote}`);
          }
        } else {
          deps.onLog?.(
            'info',
            'live-video',
            `[${deps.target.label}] ${file.fileName}: đã huỷ tải lên video đơn.`
          );
        }

        recordItem({
          fileName: file.fileName,
          code: file.code,
          status: 'failed',
          selectedProducts: 0,
          captionUsed: '',
          reason: cleanupNote ? `${baseReason} (${cleanupNote})` : baseReason
        });
        flushFailedBuffer();
        continue;
      }

      // Bước 5c: Nếu multi thì Lưu và quay lại danh sách
      if (mode === 'multi') {
        shopProgress.stepLabel = `Đợt ${curBatchIdx}/${batches.length} · Lưu ${file.fileName}`;
        emit(
          `[${deps.target.label}] (${curVideoIdx}/${validFiles.length}) Lưu và quay lại danh sách…`
        );
        const saveRes = await deps.io.saveDetailAndReturnToList(deps.signal);
        if (checkGuard()) break;
        if (!saveRes.ok) {
          recordItem({
            fileName: file.fileName,
            code: file.code,
            status: 'failed',
            selectedProducts,
            captionUsed,
            reason: saveRes.reason || 'Không lưu & quay lại được danh sách video.'
          });
          flushFailedBuffer();
          deps.onLog?.(
            'error',
            'live-video',
            `[${deps.target.label}] ${file.fileName}: ${saveRes.reason || 'Không lưu được chi tiết video'}`
          );
          continue;
        }
      }

      preparedForPublish.push({ file, selectedProducts, captionUsed, note });
    }

    if (aborted || needsHuman) break;

    if (preparedForPublish.length === 0) {
      const hasNextBatch = bIdx < batches.length - 1;
      deps.onLog?.(
        'info',
        'live-video',
        `[${deps.target.label}] Đợt ${curBatchIdx}/${batches.length}: không còn video nào sau khi lọc/xoá — đóng đợt tải lên này${hasNextBatch ? ` và chuyển sang đợt ${curBatchIdx + 1}/${batches.length}.` : '.'}`
      );
      if (hasNextBatch && t.batchPauseMs > 0 && !deps.signal?.aborted) {
        shopProgress.stepLabel = `Nghỉ trước đợt ${curBatchIdx + 1}`;
        emit(`[${deps.target.label}] Nghỉ trước đợt ${curBatchIdx + 1}/${batches.length}…`);
        await sleep(t.batchPauseMs, deps.signal).catch(() => undefined);
      }
      continue;
    }

    // Bước 6: Tick Điều khoản (CHỈ khi chưa tick) & bấm Đăng / Đăng (N)
    shopProgress.stepLabel = `Đợt ${curBatchIdx}/${batches.length} · Tick điều khoản`;
    emit(`[${deps.target.label}] Đợt ${curBatchIdx}/${batches.length}: kiểm tra Điều khoản dịch vụ…`);
    const termsRes = await deps.io.ensureTermsAccepted(deps.signal);
    if (checkGuard()) break;
    if (!termsRes.ok) {
      const reason = termsRes.reason || 'Không tick được Điều khoản dịch vụ Shopee Video.';
      for (const p of preparedForPublish) {
        recordItem({
          fileName: p.file.fileName,
          code: p.file.code,
          status: 'failed',
          selectedProducts: p.selectedProducts,
          captionUsed: p.captionUsed,
          reason
        });
      }
      flushFailedBuffer();
      deps.onLog?.('error', 'live-video', `[${deps.target.label}] ${reason}`);
      continue;
    }

    if (termsRes.alreadyChecked) {
      deps.onLog?.(
        'info',
        'live-video',
        `[${deps.target.label}] Điều khoản dịch vụ đã được tick sẵn — bỏ qua click.`
      );
    }

    const publishLabel = mode === 'multi' ? `Đăng (${preparedForPublish.length})` : 'Đăng';
    shopProgress.stepLabel = `Đợt ${curBatchIdx}/${batches.length} · ${publishLabel}`;
    emit(`[${deps.target.label}] Đợt ${curBatchIdx}/${batches.length}: bấm "${publishLabel}" và chờ xác nhận…`);
    const pubRes = await deps.io.clickPublishAndWait(
      preparedForPublish.length,
      mode,
      t.publishWaitMs,
      deps.signal
    );
    if (pubRes.needsHuman) {
      needsHuman = true;
      stopReason = pubRes.reason || 'Shopee yêu cầu xác minh hoặc đăng nhập lại.';
      for (const p of preparedForPublish) {
        recordItem({
          fileName: p.file.fileName,
          code: p.file.code,
          status: 'failed',
          selectedProducts: p.selectedProducts,
          captionUsed: p.captionUsed,
          reason: stopReason
        });
      }
      flushFailedBuffer();
      break;
    }
    if (checkGuard()) break;

    if (pubRes.ok) {
      for (const p of preparedForPublish) {
        recordItem({
          fileName: p.file.fileName,
          code: p.file.code,
          status: 'published',
          selectedProducts: p.selectedProducts,
          captionUsed: p.captionUsed,
          reason: p.note ?? null
        });
      }
      try {
        deps.onBatchPublished?.(
          preparedForPublish.map((p) => ({ code: p.file.code, fileName: p.file.fileName }))
        );
      } catch {
        // do not abort active upload if history persistence fails
      }
      deps.onLog?.(
        'success',
        'live-video',
        `[${deps.target.label}] Đợt ${curBatchIdx}/${batches.length}: đã đăng ${preparedForPublish.length} video.`
      );
    } else {
      const reason = pubRes.reason || `Không xác nhận được kết quả sau khi bấm "${publishLabel}".`;
      for (const p of preparedForPublish) {
        recordItem({
          fileName: p.file.fileName,
          code: p.file.code,
          status: 'failed',
          selectedProducts: p.selectedProducts,
          captionUsed: p.captionUsed,
          reason
        });
      }
      flushFailedBuffer();
      deps.onLog?.('error', 'live-video', `[${deps.target.label}] ${reason}`);
    }

    if (bIdx < batches.length - 1 && t.batchPauseMs > 0 && !deps.signal?.aborted) {
      shopProgress.stepLabel = `Nghỉ trước đợt ${curBatchIdx + 1}`;
      emit(`[${deps.target.label}] Hoàn tất đợt ${curBatchIdx}, nghỉ ngắn trước đợt kế…`);
      await sleep(t.batchPauseMs, deps.signal).catch(() => undefined);
    }
  }

  if (needsHuman) {
    shopProgress.status = 'failed';
    shopProgress.stepLabel = 'Cần thao tác';
    shopProgress.summary = stopReason || 'Cần xác minh hoặc đăng nhập lại trên trình duyệt.';
  } else if (aborted) {
    shopProgress.status = 'failed';
    shopProgress.stepLabel = 'Đã dừng';
    shopProgress.summary =
      preSkipped.length > 0
        ? `Đã dừng (${shopProgress.publishedVideos}/${newVideosCount} đã đăng, bỏ qua ${preSkipped.length} đã đăng, ${shopProgress.failedVideos} lỗi).`
        : `Đã dừng (${shopProgress.publishedVideos}/${totalVideos} đã đăng, ${shopProgress.failedVideos} lỗi).`;
  } else if (shopRestricted) {
    shopProgress.status = 'restricted';
    shopProgress.stepLabel = 'Không upload được';
    shopProgress.summary = restrictedReason;
  } else if (shopProgress.publishedVideos === 0 && shopProgress.failedVideos > 0) {
    shopProgress.status = 'failed';
    shopProgress.stepLabel = 'Lỗi';
    shopProgress.summary =
      preSkipped.length > 0
        ? `0/${newVideosCount} đã đăng (bỏ qua ${preSkipped.length} đã đăng), ${shopProgress.failedVideos} lỗi.${shopProgress.errorLines[0] ? ` ${shopProgress.errorLines[0]}` : ''}`
        : `0/${totalVideos} đã đăng, ${shopProgress.failedVideos} lỗi.${shopProgress.errorLines[0] ? ` ${shopProgress.errorLines[0]}` : ''}`;
  } else {
    shopProgress.status = 'done';
    shopProgress.stepLabel = shopProgress.failedVideos > 0 ? 'Xong (có lỗi)' : 'Hoàn tất';
    shopProgress.summary =
      preSkipped.length > 0
        ? `Đã đăng ${shopProgress.publishedVideos}/${newVideosCount} video mới (${shopProgress.batchesRun} đợt, bỏ qua ${preSkipped.length} đã đăng${shopProgress.failedVideos > 0 ? `, ${shopProgress.failedVideos} lỗi` : ''}).`
        : `Đã đăng ${shopProgress.publishedVideos}/${totalVideos} video (${shopProgress.batchesRun} đợt${shopProgress.failedVideos > 0 ? `, ${shopProgress.failedVideos} lỗi` : ''}).`;
  }

  flushFailedBuffer();
  emit(`[${deps.target.label}] ${shopProgress.stepLabel}`);
  return {
    shopProgress: cloneShopProgress(shopProgress),
    needsHuman,
    aborted
  };
}

export interface ExecuteLiveVideoUploadMultiShopDeps {
  input: PmLiveVideoUploadRunInput;
  runId?: string;
  files?: PmLiveVideoFileEntryDto[];
  history?: LiveVideoHistoryAdapter;
  scanFolder?: (input: PmLiveVideoScanFolderInput) => PmLiveVideoScanFolderResultDto;
  openShop: (target: PmLiveVideoShopTargetInput) => Promise<FlowActionResult>;
  verifyShopId?: (
    tabId: string,
    expectedShopId: number
  ) => Promise<{ ok: boolean; shopId?: number; needsHuman?: boolean; error?: string }>;
  createPageIo: (tabId: string, target: PmLiveVideoShopTargetInput) => Promise<{
    io: LiveVideoPageIo;
    dispose?: () => void;
  } | null> | {
    io: LiveVideoPageIo;
    dispose?: () => void;
  } | null;
  closeOrReturnShop: (ctx: {
    target: PmLiveVideoShopTargetInput;
    tabId: string;
    sameTab: boolean;
    keepForHuman: boolean;
    signal?: AbortSignal;
  }) => Promise<void>;
  timings?: Partial<LiveVideoTimings>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  onStatusChange?: (status: PmLiveVideoUploadRunStatusDto) => void;
  onLog?: (level: LogLevel, source: string, message: string) => void;
}

function buildMultiSummary(headline: string, shops: PmLiveVideoShopProgressDto[]): string {
  const lines = [headline];
  for (const s of shops) {
    const icon =
      s.status === 'done'
        ? '✓'
        : s.status === 'restricted'
          ? '⊘'
          : s.status === 'skipped'
            ? '○'
            : s.status === 'failed'
              ? '✗'
              : '·';
    const sheetTag = s.sheet ? ` [${s.sheet}]` : '';
    lines.push(`${icon} ${s.label}${sheetTag}: ${s.summary || s.stepLabel || s.status}`);
  }
  return lines.join('\n');
}

export async function executeLiveVideoUploadMultiShop(
  deps: ExecuteLiveVideoUploadMultiShopDeps
): Promise<PmLiveVideoUploadRunStatusDto> {
  const { input, signal, onStatusChange, onLog } = deps;
  const runId = deps.runId ?? randomUUID();
  const effectiveBatchSize = normalizeLiveVideoBatchSize(input.batchSize);
  const usingExcel = Boolean(input.excelFilePath?.trim());
  const checkUploadHistory = input.checkUploadHistory !== false;

  const status: PmLiveVideoUploadRunStatusDto = {
    ok: false,
    message: 'Đang khởi tạo…',
    running: true,
    runId,
    profileId: input.profileId,
    currentShopIndex: 0,
    totalShops: input.targets.length,
    currentBatchIndex: 0,
    totalBatches: 0,
    currentVideoIndex: 0,
    totalVideosInBatch: 0,
    currentFileName: '',
    phaseText: usingExcel ? 'Đang đọc file Excel & thư mục video…' : 'Đang quét thư mục video…',
    needsHuman: false,
    completedShops: 0,
    restrictedShops: 0,
    skippedShops: 0,
    failedShops: 0,
    totalPublished: 0,
    totalFailed: 0,
    totalSkipped: 0,
    shops: input.targets.map((t) => ({
      profileId: t.profileId,
      profileName: t.profileName,
      discoveredShopId: t.discoveredShopId,
      rowKey: t.rowKey,
      shopId: t.shopId ?? null,
      label: t.label,
      sheet: t.sheet ?? null,
      status: 'pending',
      stepLabel: 'Chờ',
      totalVideos: 0,
      publishedVideos: 0,
      failedVideos: 0,
      skippedVideos: 0,
      batchesRun: 0,
      items: [],
      summary: '',
      errorLines: []
    })),
    errorLines: [],
    summaryText: ''
  };

  const emit = () => onStatusChange?.(cloneRunStatus(status));

  const finish = (
    ok: boolean,
    headline: string,
    extra: { needsHuman?: boolean } = {}
  ): PmLiveVideoUploadRunStatusDto => {
    status.ok = ok;
    status.running = false;
    status.needsHuman = Boolean(extra.needsHuman);
    status.phaseText = headline;
    status.message = headline;
    status.summaryText = buildMultiSummary(headline, status.shops);
    emit();
    return cloneRunStatus(status);
  };

  if (input.targets.length === 0) {
    return finish(false, 'Chưa chọn shop nào để Upload Video (Live & Video).');
  }

  let sharedFiles: PmLiveVideoFileEntryDto[] | null = null;
  let excelWb: ReturnType<typeof readLiveVideoExcelWorkbook> | null = null;
  let mp4Inventory: DirectoryMp4Inventory | null = null;
  const excelRange = validateLiveVideoRowRange(input.fromRow, input.toRow);

  if (deps.files) {
    sharedFiles = deps.files;
    if (sharedFiles.length === 0) {
      return finish(false, 'Không có file .mp4 hợp lệ nào để đăng.');
    }
    const autoChain = usingExcel ? true : Boolean(input.autoChainBatches);
    status.totalBatches = chunkFilesForCreatorUpload(
      sharedFiles,
      autoChain,
      effectiveBatchSize
    ).length;
  } else if (usingExcel) {
    if (!excelRange.ok) {
      return finish(false, excelRange.error || 'Dải dòng không hợp lệ.');
    }
    const excelPath = input.excelFilePath!.trim();
    excelWb = readLiveVideoExcelWorkbook(excelPath);
    if (!excelWb.ok) {
      return finish(false, excelWb.error || 'Không đọc được file Excel (.xlsx).');
    }
    mp4Inventory = readDirectoryMp4Inventory(String(input.videoDirectory ?? '').trim());
    if (!mp4Inventory.ok) {
      return finish(false, mp4Inventory.error || 'Không quét được thư mục video.');
    }
  } else {
    const scanFn = deps.scanFolder ?? scanLiveVideoFolder;
    const scanRes = scanFn({
      videoDirectory: input.videoDirectory,
      videoCodesText: input.videoCodesText,
      batchSize: effectiveBatchSize
    });
    if (!scanRes.ok) {
      return finish(false, scanRes.error || 'Không quét được thư mục video.');
    }
    if (scanRes.oversizedFiles.length > 0) {
      onLog?.(
        'warn',
        'live-video',
        `Bỏ qua ${scanRes.oversizedFiles.length} video vượt quá 1GB: ${scanRes.oversizedFiles.slice(0, 5).join(', ')}`
      );
    }
    if (scanRes.missingCodes.length > 0) {
      onLog?.(
        'warn',
        'live-video',
        `Không tìm thấy ${scanRes.missingCodes.length} mã video: ${scanRes.missingCodes.slice(0, 10).join(', ')}`
      );
    }
    if (scanRes.files.length === 0) {
      return finish(false, 'Không có file .mp4 hợp lệ nào để đăng.');
    }
    sharedFiles = scanRes.files;
    status.totalBatches = chunkFilesForCreatorUpload(
      sharedFiles,
      Boolean(input.autoChainBatches),
      effectiveBatchSize
    ).length;
  }

  emit();

  for (let i = 0; i < input.targets.length; i++) {
    if (signal?.aborted) {
      return finish(false, formatStoppedHeadline(status));
    }

    const target = input.targets[i];
    const shopRow = status.shops[i];
    status.currentShopIndex = i + 1;
    status.currentBatchIndex = 0;
    status.currentVideoIndex = 0;
    status.totalVideosInBatch = 0;
    status.currentFileName = '';

    let shopFiles: PmLiveVideoFileEntryDto[];
    if (usingExcel && !deps.files) {
      const sheetName = (target.sheet ?? '').trim();
      shopRow.sheet = sheetName || null;
      if (!sheetName) {
        shopRow.status = 'failed';
        shopRow.stepLabel = 'Thiếu sheet';
        shopRow.summary = 'Chưa chọn Sheet Excel cho shop này.';
        status.failedShops += 1;
        status.errorLines.push(`[${target.label}] ${shopRow.summary}`);
        onLog?.('error', 'live-video', `[${target.label}] ${shopRow.summary}`);
        emit();
        continue;
      }

      const matchedKey = findExcelSheetKey(excelWb!.sheets, sheetName);
      if (!matchedKey || !excelWb!.bySheet.has(matchedKey)) {
        shopRow.status = 'failed';
        shopRow.stepLabel = 'Sai sheet';
        shopRow.summary = `Không tìm thấy sheet "${sheetName}" trong file Excel.`;
        status.failedShops += 1;
        status.errorLines.push(`[${target.label}] ${shopRow.summary}`);
        onLog?.('error', 'live-video', `[${target.label}] ${shopRow.summary}`);
        emit();
        continue;
      }

      const sheetData = excelWb!.bySheet.get(matchedKey)!;
      const sliced = sliceLiveVideoExcelSheetRows(sheetData, excelRange.fromRow, excelRange.toRow);
      const rangeLabel = formatRowRangeLabel(excelRange.fromRow, excelRange.toRow);
      if (sliced.duplicateSkus.length > 0) {
        onLog?.(
          'warn',
          'live-video',
          `[${target.label}] Sheet "${matchedKey}" (dòng ${rangeLabel}) có ${sliced.duplicateSkus.length} SKU trùng (giữ dòng đầu): ${sliced.duplicateSkus.slice(0, 10).join(', ')}`
        );
      }

      const mapped = mapExcelRowsToFiles(sliced.rows, mp4Inventory!);
      if (mapped.oversizedFiles.length > 0) {
        onLog?.(
          'warn',
          'live-video',
          `[${target.label}] Bỏ qua ${mapped.oversizedFiles.length} video vượt quá 1GB: ${mapped.oversizedFiles.slice(0, 5).join(', ')}`
        );
      }
      if (mapped.missingCodes.length > 0) {
        onLog?.(
          'warn',
          'live-video',
          `[${target.label}] Sheet "${matchedKey}" (dòng ${rangeLabel}) thiếu ${mapped.missingCodes.length} file .mp4: ${mapped.missingCodes.slice(0, 10).join(', ')}`
        );
      }

      if (mapped.files.length === 0) {
        shopRow.status = 'failed';
        shopRow.stepLabel = 'Không có video';
        shopRow.summary = `Sheet "${matchedKey}" (dòng ${rangeLabel}) không có file .mp4 hợp lệ nào khớp trong thư mục video.`;
        status.failedShops += 1;
        status.errorLines.push(`[${target.label}] ${shopRow.summary}`);
        onLog?.('error', 'live-video', `[${target.label}] ${shopRow.summary}`);
        emit();
        continue;
      }

      shopRow.sheet = matchedKey;
      shopFiles = mapped.files;
      status.totalBatches = Math.ceil(shopFiles.length / effectiveBatchSize);
    } else {
      shopFiles = sharedFiles ?? [];
    }

    const targetWithProfile: PmLiveVideoShopTargetInput = {
      ...target,
      profileId: target.profileId ?? input.profileId,
      ...(shopRow.sheet ? { sheet: shopRow.sheet } : {})
    };
    let filesToUpload = shopFiles;
    let skippedHistoryFiles: PmLiveVideoFileEntryDto[] = [];

    if (checkUploadHistory && deps.history) {
      const uploadedSet = deps.history.getUploadedCodes(targetWithProfile);
      const pending: PmLiveVideoFileEntryDto[] = [];
      const skipped: PmLiveVideoFileEntryDto[] = [];
      for (const f of shopFiles) {
        const key = normalizeLiveVideoCodeKey(f.code || f.fileName);
        if (key && uploadedSet.has(key)) {
          skipped.push(f);
        } else {
          pending.push(f);
        }
      }
      filesToUpload = pending;
      skippedHistoryFiles = skipped;

      if (skippedHistoryFiles.length > 0 && filesToUpload.length === 0) {
        shopRow.status = 'skipped';
        shopRow.stepLabel = 'Đã đăng hết';
        shopRow.totalVideos = skippedHistoryFiles.length;
        shopRow.publishedVideos = 0;
        shopRow.failedVideos = 0;
        shopRow.skippedVideos = skippedHistoryFiles.length;
        shopRow.batchesRun = 0;
        shopRow.items = skippedHistoryFiles.map((f) => ({
          fileName: f.fileName,
          code: f.code,
          status: 'skipped' as const,
          selectedProducts: 0,
          captionUsed: '',
          reason: 'Đã đăng trước đó (theo lịch sử upload)'
        }));
        shopRow.summary = `Bỏ qua ${skippedHistoryFiles.length}/${skippedHistoryFiles.length} video đã đăng trước đó (theo lịch sử upload).`;
        status.skippedShops = (status.skippedShops ?? 0) + 1;
        status.totalSkipped = (status.totalSkipped ?? 0) + skippedHistoryFiles.length;
        onLog?.(
          'info',
          'live-video',
          `[${target.label}] Tất cả ${skippedHistoryFiles.length} video đã có trong lịch sử upload — bỏ qua shop này.`
        );
        emit();
        continue;
      }

      if (skippedHistoryFiles.length > 0 && filesToUpload.length > 0) {
        status.totalBatches = Math.ceil(filesToUpload.length / effectiveBatchSize);
        const sample = skippedHistoryFiles
          .slice(0, 6)
          .map((f) => f.fileName)
          .join(', ');
        onLog?.(
          'info',
          'live-video',
          `[${target.label}] Bỏ qua ${skippedHistoryFiles.length} video đã có trong lịch sử upload (${sample}); còn ${filesToUpload.length} video mới sẽ đăng.`
        );
      }
    }

    shopRow.status = 'running';
    shopRow.stepLabel = 'Mở shop';
    status.phaseText = `[${i + 1}/${input.targets.length}] Đang mở shop ${target.label}${shopRow.sheet ? ` [${shopRow.sheet}]` : ''}…`;
    emit();

    const opened = await deps.openShop(target);
    if (signal?.aborted && !opened.needsHuman) {
      shopRow.status = 'failed';
      shopRow.stepLabel = 'Đã dừng';
      shopRow.summary = 'Đã dừng bởi người dùng.';
      return finish(false, formatStoppedHeadline(status));
    }
    if (!opened.ok || !opened.tabId) {
      shopRow.status = 'failed';
      shopRow.stepLabel = opened.needsHuman ? 'Cần thao tác' : 'Lỗi';
      shopRow.summary = opened.message;
      status.failedShops += 1;
      status.errorLines.push(`[${target.label}] ${opened.message}`);
      if (opened.needsHuman) {
        return finish(false, opened.message, { needsHuman: true });
      }
      onLog?.('error', 'live-video', `[${target.label}] Không mở được shop: ${opened.message}`);
      emit();
      continue;
    }

    const tabId = opened.tabId;
    const sameTab = opened.sameTab === true;
    let keepForHuman = false;
    let disposeIo: (() => void) | undefined;

    try {
      if (typeof target.shopId === 'number' && target.shopId > 0 && deps.verifyShopId) {
        shopRow.stepLabel = 'Kiểm tra shop';
        status.phaseText = `[${i + 1}/${input.targets.length}] Đang xác nhận shop #${target.shopId}…`;
        emit();
        const check = await deps.verifyShopId(tabId, target.shopId);
        if (!check.ok) {
          shopRow.status = 'failed';
          shopRow.stepLabel = check.needsHuman ? 'Cần thao tác' : 'Lỗi shop';
          shopRow.summary = check.error || `Không xác nhận được shop #${target.shopId}`;
          status.failedShops += 1;
          status.errorLines.push(`[${target.label}] ${shopRow.summary}`);
          if (check.needsHuman) {
            keepForHuman = true;
            return finish(false, shopRow.summary, { needsHuman: true });
          }
          onLog?.('error', 'live-video', `[${target.label}] ${shopRow.summary}`);
          emit();
          continue;
        }
      }

      const ioBundle = await deps.createPageIo(tabId, target);
      if (!ioBundle) {
        shopRow.status = 'failed';
        shopRow.stepLabel = 'Lỗi tab';
        shopRow.summary = 'Tab shop không tồn tại hoặc đã đóng.';
        status.failedShops += 1;
        status.errorLines.push(`[${target.label}] ${shopRow.summary}`);
        emit();
        continue;
      }
      disposeIo = ioBundle.dispose;

      const shopRes = await runLiveVideoUploadForShop({
        target: targetWithProfile,
        files: filesToUpload,
        skippedFiles: skippedHistoryFiles,
        onBatchPublished: deps.history
          ? (items) => {
              deps.history!.recordPublished(
                {
                  ...targetWithProfile,
                  sheet: shopRow.sheet ?? target.sheet ?? null
                },
                items.map((it) => ({
                  ...it,
                  sheet: shopRow.sheet ?? target.sheet ?? null
                }))
              );
            }
          : undefined,
        onItemsFailed: deps.history?.recordFailed
          ? (items) => {
              deps.history!.recordFailed!(
                {
                  ...targetWithProfile,
                  sheet: shopRow.sheet ?? target.sheet ?? null
                },
                items.map((it) => ({
                  ...it,
                  sheet: shopRow.sheet ?? target.sheet ?? null
                }))
              );
            }
          : undefined,
        batchSize: effectiveBatchSize,
        usingExcel,
        defaultTitle: input.defaultTitle,
        hashtags: input.hashtags,
        useFirstProductNameAsTitle: input.useFirstProductNameAsTitle,
        autoChainBatches: usingExcel ? true : Boolean(input.autoChainBatches),
        io: ioBundle.io,
        timings: deps.timings,
        sleep: deps.sleep,
        signal,
        onLog,
        onProgress: (u) => {
          status.shops[i] = u.shopProgress;
          status.phaseText = u.phaseText;
          status.currentBatchIndex = u.currentBatchIndex;
          status.totalBatches = u.totalBatches;
          status.currentVideoIndex = u.currentVideoIndex;
          status.totalVideosInBatch = u.totalVideosInBatch;
          status.currentFileName = u.currentFileName;
          emit();
        }
      });

      status.shops[i] = shopRes.shopProgress;
      status.totalPublished += shopRes.shopProgress.publishedVideos;
      status.totalFailed += shopRes.shopProgress.failedVideos;
      status.totalSkipped = (status.totalSkipped ?? 0) + (shopRes.shopProgress.skippedVideos ?? 0);
      for (const line of shopRes.shopProgress.errorLines) {
        status.errorLines.push(`[${target.label}] ${line}`);
      }

      if (shopRes.shopProgress.status === 'done') {
        status.completedShops += 1;
      } else if (shopRes.shopProgress.status === 'restricted') {
        status.restrictedShops += 1;
      } else {
        status.failedShops += 1;
      }

      emit();

      if (shopRes.needsHuman) {
        keepForHuman = true;
        return finish(false, shopRes.shopProgress.summary || 'Cần thao tác thủ công.', {
          needsHuman: true
        });
      }
      if (shopRes.aborted || signal?.aborted) {
        return finish(false, formatStoppedHeadline(status));
      }
    } finally {
      try {
        disposeIo?.();
      } catch {
        // ignore dispose errors
      }
      await deps
        .closeOrReturnShop({
          target,
          tabId,
          sameTab,
          keepForHuman,
          signal
        })
        .catch(() => undefined);
    }
  }

  const allOk =
    status.failedShops === 0 && status.restrictedShops === 0 && status.totalFailed === 0;
  const skippedShopsCount = status.skippedShops ?? 0;
  const totalSkippedCount = status.totalSkipped ?? 0;
  const skipShopsPart =
    skippedShopsCount > 0 ? `, ${skippedShopsCount} shop đã đăng hết` : '';
  const skipVideosPart =
    totalSkippedCount > 0 ? `, bỏ qua ${totalSkippedCount}` : '';
  const headline =
    status.restrictedShops > 0
      ? `Hoàn tất Upload Video: ${status.completedShops}/${input.targets.length} shop thành công, ${status.restrictedShops} shop không upload được${skipShopsPart} (đã đăng ${status.totalPublished}${skipVideosPart}, lỗi ${status.totalFailed}).`
      : skippedShopsCount > 0 || totalSkippedCount > 0
        ? `Hoàn tất Upload Video ${status.completedShops}/${input.targets.length} shop${skipShopsPart} (đã đăng ${status.totalPublished}${skipVideosPart}, lỗi ${status.totalFailed}).`
        : `Hoàn tất Upload Video ${status.completedShops}/${input.targets.length} shop (đã đăng ${status.totalPublished}, lỗi ${status.totalFailed}).`;
  return finish(allOk, headline);
}

// ═════════════ Electron WebContents Adapter ═════════════

interface DomRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

const HELPER_NA_SOURCE = `
  const _na = (s) => String(s ?? "")
    .replace(/[\\u200b-\\u200d\\ufeff]/g, "")
    .normalize("NFD")
    .replace(/[\\u0300-\\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "d")
    .toLowerCase()
    .replace(/\\s+/g, " ")
    .trim();
  const _vis = (el) => {
    if (!el || el.getClientRects().length === 0) return false;
    const r = el.getBoundingClientRect();
    if (!r || !(r.width > 0 && r.height > 0)) return false;
    for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
      const st = getComputedStyle(n);
      if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) return false;
    }
    return true;
  };
  const _hasDisCls = (el) => {
    const raw =
      typeof el?.className === "string"
        ? el.className
        : (el?.getAttribute?.("class") || "");
    if (!raw) return false;
    return String(raw).split(/\\s+/).some((rawTok) => {
      if (!rawTok || rawTok.includes(":")) return false;
      if (/^(un|not-|non-)disabled/i.test(rawTok)) return false;
      const c = rawTok.toLowerCase();
      return (
        c === "disabled" ||
        c === "is-disabled" ||
        c === "eds-button--disabled" ||
        /(^|[-_])disabled($|[-_0-9])/i.test(c) ||
        /[a-z0-9]Disabled($|[_0-9A-Z])/.test(rawTok)
      );
    });
  };
  const _hasDisAttr = (el) => {
    const disAttr = el?.getAttribute?.("disabled");
    return disAttr !== null && disAttr !== undefined && String(disAttr).toLowerCase() !== "false";
  };
  const _dis = (el) => {
    if (
      !el ||
      Boolean(el.disabled) ||
      el.getAttribute?.("aria-disabled") === "true" ||
      el.getAttribute?.("data-disabled") === "true" ||
      _hasDisAttr(el) ||
      _hasDisCls(el)
    ) return true;
    try {
      const st = getComputedStyle(el);
      if (st && (st.pointerEvents === "none" || st.cursor === "not-allowed" || st.cursor === "no-drop")) return true;
    } catch {}
    return false;
  };
  const _isInteractiveEl = (el) => {
    const tag = String(el?.tagName || "").toUpperCase();
    return tag === "A" || tag === "BUTTON" || el?.getAttribute?.("role") === "button";
  };
  const _isActionTagOrBtn = (el) => {
    if (_isInteractiveEl(el)) return true;
    const tag = String(el?.tagName || "").toUpperCase();
    if (tag === "DIV" || tag === "SPAN") return true;
    const cls = typeof el?.className === "string"
      ? el.className.toLowerCase()
      : String(el?.getAttribute?.("class") || "").toLowerCase();
    return cls.includes("button") || cls.includes("btn");
  };
  const _isNavLink = (el) => {
    const a = String(el?.tagName || "").toUpperCase() === "A" ? el : el?.closest?.("a");
    if (!a) return false;
    const href = String(a.getAttribute?.("href") || "").trim().toLowerCase();
    return Boolean(href) && href !== "#" && !href.startsWith("javascript:");
  };
  const _isFullPageWrapper = (cur) => {
    try {
      const r = cur.getBoundingClientRect();
      if (!r || !(r.width > 0 && r.height > 0)) return false;
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;
      return r.width > Math.max(400, vw * 0.45) && r.height > Math.max(240, vh * 0.35);
    } catch {
      return false;
    }
  };
  const _matchNavClassKind = (cur) => {
    const raw =
      typeof cur?.className === "string"
        ? cur.className
        : String(cur?.getAttribute?.("class") || "");
    if (!raw) return null;
    const tokens = raw.toLowerCase().split(/\\s+/).filter(Boolean);
    for (const tok of tokens) {
      if (/^(has|with|no|is)[-_]/.test(tok)) continue;
      if (
        /(sidebar|side-bar|sider|navbar)[-_]?(layout|open|closed|collapsed|expanded|visible|hidden|fixed|offset|padding|margin)$/.test(
          tok
        )
      ) {
        continue;
      }
      if (/(^|[-_])(sidebar|side-bar|sider|left-menu|nav-menu)($|[-_])/.test(tok)) {
        return "sidebar";
      }
      if (/(^|[-_])(navbar|breadcrumb)($|[-_])/.test(tok)) {
        return "topbar";
      }
    }
    return null;
  };
  const _isInShellNav = (el) => {
    if (!el) return false;
    for (
      let cur = el, depth = 0;
      cur && cur !== document.body && cur !== document.documentElement && depth < 12;
      cur = cur.parentElement, depth++
    ) {
      if (_isFullPageWrapper(cur)) continue;
      const tag = String(cur.tagName || "").toUpperCase();
      const role = String(cur.getAttribute?.("role") || "").toLowerCase();
      if (
        tag === "ASIDE" ||
        tag === "NAV" ||
        role === "navigation" ||
        role === "menubar" ||
        role === "menu"
      ) {
        return true;
      }
      if (tag === "HEADER") {
        try {
          const r = cur.getBoundingClientRect();
          if (r && r.height > 0 && r.height <= 140 && r.top <= 120) return true;
        } catch {}
      }
      const navCls = _matchNavClassKind(cur);
      if (navCls === "sidebar") {
        try {
          const r = cur.getBoundingClientRect();
          if (r && r.width > 0 && r.width <= 340) return true;
        } catch {}
      } else if (navCls === "topbar") {
        try {
          const r = cur.getBoundingClientRect();
          if (r && r.height > 0 && r.height <= 140) return true;
        } catch {}
      }
      try {
        const r = cur.getBoundingClientRect();
        if (r && r.width > 0 && r.width <= 300 && r.left <= 24) {
          const nt = _na(cur.textContent);
          if (
            (nt.includes("quan ly san pham") && nt.includes("tat ca san pham")) ||
            (nt.includes("quan ly don hang") && nt.includes("kenh marketing"))
          ) {
            return true;
          }
        }
      } catch {}
    }
    return false;
  };
  const _findCaptionEditors = () => {
    const raw = [
      ...document.querySelectorAll(
        'textarea, [contenteditable], [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], [role="textbox"]'
      )
    ];
    const seen = new Set();
    const matches = [];
    for (const el of raw) {
      if (!el || seen.has(el)) continue;
      seen.add(el);
      if (!_vis(el) || _isInShellNav(el)) continue;
      if (el.closest?.('.eds-modal, .eds-modal__box, [role="dialog"]')) continue;
      const tag = String(el.tagName || "").toUpperCase();
      const ce = el.getAttribute?.("contenteditable");
      const role = String(el.getAttribute?.("role") || "").toLowerCase();
      const isCe =
        el.isContentEditable === true ||
        (ce !== null &&
          ce !== undefined &&
          ["", "true", "plaintext-only"].includes(String(ce).toLowerCase()));
      if (tag === "TEXTAREA" || isCe || role === "textbox") {
        matches.push(el);
      }
    }
    if (matches.length <= 1) return matches;
    const innermost = matches.filter(
      (el) => !matches.some((other) => other !== el && el.contains && el.contains(other))
    );
    return innermost.length > 0 ? innermost : matches;
  };
  const _pickInnermostAction = (rootList, matchFn, rankFn) => {
    const seen = new Set();
    const matches = [];
    const _collectFrom = (startNode) => {
      const stack = [startNode];
      while (stack.length > 0) {
        const cur = stack.pop();
        if (!cur || seen.has(cur)) continue;
        seen.add(cur);
        const tag = String(cur.tagName || "").toUpperCase();
        if (tag !== "BODY" && tag !== "HTML" && _vis(cur) && !_dis(cur)) {
          const t = _na(cur.textContent);
          if (matchFn(t, cur)) matches.push(cur);
        }
        if (cur.shadowRoot) {
          const shadowNodes = cur.shadowRoot.querySelectorAll ? cur.shadowRoot.querySelectorAll("*") : [];
          for (const sn of shadowNodes) {
            stack.push(sn);
          }
        }
        if (cur === startNode && cur.querySelectorAll) {
          for (const dn of cur.querySelectorAll("*")) {
            stack.push(dn);
          }
        }
      }
    };
    for (const root of rootList || []) {
      if (!root) continue;
      _collectFrom(root);
    }
    if (matches.length === 0) return null;
    const filtered = matches.filter((el) => {
      const elText = _na(el.textContent);
      const children = matches.filter((other) => {
        if (other === el) return false;
        if (el.contains && el.contains(other)) return true;
        if (el.shadowRoot && el.shadowRoot.contains && el.shadowRoot.contains(other)) return true;
        return false;
      });
      if (children.length === 0) return true;
      if (!_isInteractiveEl(el)) return false;
      return children.every((child) => _na(child.textContent) === elText);
    });
    const pool = filtered.length > 0 ? filtered : matches;
    const areaOf = (el) => {
      const r = el.getBoundingClientRect();
      return r ? Math.max(0, r.width * r.height) : Number.MAX_SAFE_INTEGER;
    };
    const isCompact = (el) => {
      const r = el.getBoundingClientRect();
      return r && r.width >= 14 && r.height >= 10 ? 0 : 1;
    };
    pool.sort((a, b) => {
      const ar = rankFn ? rankFn(_na(a.textContent), a) : 0;
      const br = rankFn ? rankFn(_na(b.textContent), b) : 0;
      if (ar !== br) return ar - br;
      const ai = _isInteractiveEl(a) ? 0 : 1;
      const bi = _isInteractiveEl(b) ? 0 : 1;
      if (ai !== bi) return ai - bi;
      const ac = isCompact(a);
      const bc = isCompact(b);
      if (ac !== bc) return ac - bc;
      return areaOf(a) - areaOf(b);
    });
    return pool[0] || null;
  };
  const _findMultiVideoRowGroups = () => {
    const tbodies = [...document.querySelectorAll("tbody")].filter((tb) => {
      if (!tb || tb.closest?.('.eds-modal, .eds-modal__box, [role="dialog"]')) return false;
      return true;
    });
    const containerMap = new Map();
    for (const tb of tbodies) {
      const table = tb.closest?.("table") || tb.parentElement;
      const container =
        tb.closest?.(".eds-table") ||
        tb.closest?.('[class*="table-container"]') ||
        tb.closest?.('[class*="table-wrap"]') ||
        tb.closest?.('[class*="table"]') ||
        (table && table.parentElement) ||
        tb;
      let list = containerMap.get(container);
      if (!list) {
        list = [];
        containerMap.set(container, list);
      }
      list.push(tb);
    }
    const groups = [];
    for (const [, list] of containerMap) {
      if (list.length > 1) {
        const rowsByBody = list.map((tb) =>
          [...tb.querySelectorAll("tr")].filter((tr) => {
            if (tr.closest?.('.eds-modal, .eds-modal__box, [role="dialog"]')) return false;
            if (tr.querySelector?.("th")) return false;
            return true;
          })
        );
        const maxRows = rowsByBody.reduce((m, arr) => Math.max(m, arr.length), 0);
        for (let idx = 0; idx < maxRows; idx++) {
          const trs = rowsByBody.map((arr) => arr[idx]).filter(Boolean);
          if (trs.length === 0 || !trs.some(_vis)) continue;
          const txt = _na(trs.map((r) => r.textContent || "").join(" "));
          if (!txt || txt.includes("khong co du lieu")) continue;
          groups.push({ trs });
        }
      } else {
        const tb = list[0];
        const rows = [...tb.querySelectorAll("tr")].filter((tr) => {
          if (tr.closest?.('.eds-modal, .eds-modal__box, [role="dialog"]')) return false;
          if (tr.querySelector?.("th")) return false;
          if (!_vis(tr)) return false;
          const txt = _na(tr.textContent);
          return Boolean(txt) && !txt.includes("khong co du lieu");
        });
        for (const tr of rows) groups.push({ trs: [tr] });
      }
    }
    return groups;
  };
  const _findMultiRowGroupByFile = (fileName) => {
    const target = _na(fileName);
    const base = _na(String(fileName || "").replace(/\\.mp4$/i, ""));
    const groups = _findMultiVideoRowGroups();
    return (
      groups.find((g) => {
        const t = _na(g.trs.map((r) => r.textContent || "").join(" "));
        return Boolean(target) && t.includes(target);
      }) ||
      groups.find((g) => {
        const t = _na(g.trs.map((r) => r.textContent || "").join(" "));
        return Boolean(base) && t.includes(base);
      }) ||
      null
    );
  };
  const _findDetailActionInTrs = (trs) => {
    const matchFn = (t) => {
      if (!t || t.length > 36) return false;
      if (/^(\\d+\\s*)?them$/.test(t)) return false;
      if (
        t.includes("them video") ||
        t.includes("them san pham") ||
        t.includes("xoa") ||
        t.includes("dang ngay") ||
        t.includes("thu lai")
      ) return false;
      return (
        t === "them tieu de" ||
        t === "sua tieu de" ||
        t === "chinh sua tieu de" ||
        t === "chinh sua" ||
        t === "sua" ||
        t === "add title" ||
        t === "edit title" ||
        t.includes("them tieu de") ||
        t.includes("sua tieu de")
      );
    };
    const rankFn = (t) => {
      if (t === "them tieu de") return 0;
      if (t === "sua tieu de" || t === "chinh sua tieu de") return 1;
      if (t === "chinh sua" || t === "sua" || t === "add title" || t === "edit title") return 2;
      return 3;
    };
    const lastVisibleTds = [];
    for (const tr of trs || []) {
      if (!tr || !tr.querySelectorAll) continue;
      const tds = [...tr.querySelectorAll("td")].filter(_vis);
      if (tds.length > 0) lastVisibleTds.push(tds[tds.length - 1]);
    }
    if (lastVisibleTds.length > 0) {
      const inLast = _pickInnermostAction(lastVisibleTds, matchFn, rankFn);
      if (inLast) return inLast;
    }
    return _pickInnermostAction(trs || [], matchFn, rankFn);
  };
  const _findProductModals = () => {
    const raw = [...document.querySelectorAll('.eds-modal, .eds-modal__box, [role="dialog"], [class*="modal"], [class*="dialog"]')].filter((m) => {
      if (!m) return false;
      const tag = String(m.tagName || "").toUpperCase();
      if (tag === "BODY" || tag === "HTML") return false;
      if (!_vis(m)) return false;
      const r = m.getBoundingClientRect();
      if (!r || !(r.width >= 200 && r.height >= 120)) return false;
      const t = _na(m.textContent);
      return t.includes("them san pham") && (t.includes("xac nhan") || t.includes("tim kiem"));
    });
    const innermost = raw.filter((m) => !raw.some((other) => other !== m && m.contains && m.contains(other)));
    return innermost.length > 0 ? innermost : raw;
  };
  const _isVideoFileInputDisabled = (inp) => {
    if (!inp) return true;
    const maxW = Math.max(1100, (window.innerWidth || 1280) * 0.92);
    for (let cur = inp, depth = 0; cur && cur !== document.body && cur !== document.documentElement && depth < 5; cur = cur.parentElement, depth++) {
      if (
        Boolean(cur.disabled) ||
        _hasDisAttr(cur) ||
        cur.getAttribute?.("aria-disabled") === "true"
      ) return true;
      if (_hasDisCls(cur)) {
        try {
          const r = cur.getBoundingClientRect();
          if (!r || r.width <= maxW) return true;
        } catch {
          return true;
        }
      }
    }
    return false;
  };
  const _findChooseVideoBtn = () => {
    const isExact = (t) => t === "chon video" || t === "select video";
    const matchesPass1 = (el) => {
      if (!_vis(el) || _isInShellNav(el) || _isNavLink(el)) return false;
      if (el.closest?.('.eds-modal, .eds-modal__box, [role="dialog"]')) return false;
      const t = _na(el.textContent);
      return isExact(t) || ((t.includes("chon video") || t.includes("select video")) && t.length <= 32 && !t.includes("tha video"));
    };
    let cands = [...document.querySelectorAll('button, [role="button"], label, a, [class*="button"], [class*="btn"]')].filter(matchesPass1);
    if (cands.length === 0) {
      const rawMatches = [...document.querySelectorAll('div, span')].filter((el) => {
        if (!_vis(el) || _isInShellNav(el) || _isNavLink(el)) return false;
        if (el.closest?.('.eds-modal, .eds-modal__box, [role="dialog"]')) return false;
        return isExact(_na(el.textContent));
      });
      cands = rawMatches.map((el) => {
        let best = el;
        let cur = el.parentElement;
        for (let depth = 0; depth < 3 && cur && cur !== document.body && cur !== document.documentElement; depth++, cur = cur.parentElement) {
          if (cur.closest?.('.eds-modal, .eds-modal__box, [role="dialog"]')) break;
          if (!isExact(_na(cur.textContent))) break;
          const r = cur.getBoundingClientRect();
          if (!r || !(r.width >= 40 && r.height >= 20 && r.width <= 420 && r.height <= 120)) break;
          best = cur;
        }
        return best;
      });
    }
    if (cands.length === 0) return null;
    const isNativeBtn = (el) =>
      String(el.tagName || "").toUpperCase() === "BUTTON" || el.getAttribute?.("role") === "button";
    const areaOf = (el) => {
      const r = el.getBoundingClientRect();
      return r ? Math.max(0, r.width * r.height) : Number.MAX_SAFE_INTEGER;
    };
    cands.sort((a, b) => {
      const ae = isExact(_na(a.textContent)) ? 0 : 1;
      const be = isExact(_na(b.textContent)) ? 0 : 1;
      if (ae !== be) return ae - be;
      const ab = isNativeBtn(a) ? 0 : 1;
      const bb = isNativeBtn(b) ? 0 : 1;
      if (ab !== bb) return ab - bb;
      return areaOf(a) - areaOf(b);
    });
    return cands[0] || null;
  };
  const _isChooseVideoLocked = (btn) => {
    const maxW = Math.max(1100, (window.innerWidth || 1280) * 0.92);
    for (let cur = btn, depth = 0; cur && cur !== document.body && cur !== document.documentElement && depth < 6; cur = cur.parentElement, depth++) {
      if (
        Boolean(cur.disabled) ||
        _hasDisAttr(cur) ||
        cur.getAttribute?.("aria-disabled") === "true" ||
        cur.getAttribute?.("data-disabled") === "true"
      ) {
        return { locked: true, reason: 'nút "Chọn Video" bị vô hiệu hoá' };
      }
      try {
        const st = getComputedStyle(cur);
        if (st) {
          if (st.pointerEvents === "none" || st.cursor === "not-allowed" || st.cursor === "no-drop") {
            return { locked: true, reason: 'nút "Chọn Video" không cho phép bấm' };
          }
          if (depth <= 3) {
            const op = parseFloat(st.opacity);
            if (!Number.isNaN(op) && op > 0 && op < 0.75) {
              return { locked: true, reason: 'nút "Chọn Video" đang bị làm mờ/khoá' };
            }
          }
        }
      } catch {}
      try {
        const r = cur.getBoundingClientRect();
        if ((!r || r.width <= maxW) && _hasDisCls(cur)) {
          return { locked: true, reason: 'khung "Chọn Video" đang ở trạng thái disabled' };
        }
      } catch {
        if (_hasDisCls(cur)) {
          return { locked: true, reason: 'khung "Chọn Video" đang ở trạng thái disabled' };
        }
      }
    }
    const videoInputs = [...document.querySelectorAll('input[type="file"]')].filter((el) => {
      const acc = String(el.getAttribute?.("accept") || "").toLowerCase();
      return !acc || acc.includes("video") || acc.includes("mp4");
    });
    if (videoInputs.length > 0 && videoInputs.every(_isVideoFileInputDisabled)) {
      return { locked: true, reason: 'ô input chọn file video đang bị khoá' };
    }
    return { locked: false, reason: "" };
  };
  const _rect = (el) => {
    try { el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); } catch {}
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  };
`;

export const SCRIPT_CHECK_DROPZONE = `(() => {
  ${HELPER_NA_SOURCE}
  const pathname = String(window.location.pathname || "");
  const href = String(window.location.href || "");
  const readyState = String(document.readyState || "");
  const onUploadRoute = !href.startsWith("http") || pathname.includes("/video-upload");
  if (!onUploadRoute) {
    return { found: false, locked: false, onUploadRoute: false, readyState, pathname };
  }
  const btn = _findChooseVideoBtn();
  if (btn) {
    const lock = _isChooseVideoLocked(btn);
    if (lock.locked) {
      return { found: false, locked: true, onUploadRoute: true, readyState, pathname, reason: lock.reason };
    }
    return { found: true, locked: false, onUploadRoute: true, readyState, pathname };
  }
  const videoInputs = [...document.querySelectorAll('input[type="file"]')].filter((el) => {
    const acc = String(el.getAttribute?.("accept") || "").toLowerCase();
    return !acc || acc.includes("video") || acc.includes("mp4");
  });
  if (videoInputs.length > 0 && videoInputs.every(_isVideoFileInputDisabled)) {
    return {
      found: false,
      locked: true,
      onUploadRoute: true,
      readyState,
      pathname,
      reason: 'ô input chọn file video đang bị khoá'
    };
  }
  return { found: false, locked: false, onUploadRoute: true, readyState, pathname };
})()`;

export const SCRIPT_INSPECT_CHOOSE_VIDEO_BTN = `(() => {
  ${HELPER_NA_SOURCE}
  const btn = _findChooseVideoBtn();
  if (!btn) return { status: "missing", reason: 'không tìm thấy nút "Chọn Video"' };
  const lock = _isChooseVideoLocked(btn);
  if (lock.locked) return { status: "locked", reason: lock.reason };
  const rect = _rect(btn);
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  let modalCloseRect = null;
  const hit = typeof document.elementFromPoint === "function" ? document.elementFromPoint(cx, cy) : null;
  if (
    hit &&
    String(hit.tagName || "").toUpperCase() === "INPUT" &&
    String(hit.getAttribute?.("type") || "").toLowerCase() === "file" &&
    _isVideoFileInputDisabled(hit)
  ) {
    return { status: "locked", reason: 'ô input chọn file video bị khoá' };
  }
  if (
    hit &&
    hit !== btn &&
    !btn.contains?.(hit) &&
    !hit.contains?.(btn) &&
    !(
      String(hit.tagName || "").toUpperCase() === "INPUT" &&
      String(hit.getAttribute?.("type") || "").toLowerCase() === "file"
    )
  ) {
    const overlay = hit.closest?.('.eds-modal, .eds-modal__box, [role="dialog"], [class*="modal"], [class*="popover"], [class*="guide"]');
    if (overlay) {
      const closeBySel = overlay.querySelector?.('.eds-modal__close, button[aria-label*="close" i], button[aria-label*="đóng" i], button[aria-label*="dong" i]');
      if (closeBySel && _vis(closeBySel) && !_dis(closeBySel)) {
        modalCloseRect = _rect(closeBySel);
      } else {
        const closeByText = [...(overlay.querySelectorAll?.('button, [role="button"]') || [])].find((el) => {
          if (!_vis(el) || _dis(el)) return false;
          const t = _na(el.textContent);
          return t === "da hieu" || t === "dong" || t === "bo qua" || t === "ok";
        });
        if (closeByText) modalCloseRect = _rect(closeByText);
      }
    }
  }
  return { status: "ready", rect, modalCloseRect };
})()`;

const SCRIPT_READ_UPLOAD_LOCK_TOAST = `(() => {
  ${HELPER_NA_SOURCE}
  for (const el of document.querySelectorAll('.toast, [class*="toast"], [class*="notification"], [class*="message"], [role="alert"]')) {
    if (!_vis(el)) continue;
    const raw = String(el.textContent || "").replace(/\\s+/g, " ").trim();
    if (!raw || raw.length > 200) continue;
    const nt = _na(raw);
    if (
      nt.includes("han che") ||
      nt.includes("bi khoa") ||
      nt.includes("tam khoa") ||
      nt.includes("khong the tai") ||
      nt.includes("khong duoc phep") ||
      nt.includes("khong co quyen") ||
      nt.includes("vi pham") ||
      nt.includes("that bai") ||
      nt.includes("loi")
    ) {
      return raw;
    }
  }
  return null;
})()`;

export const buildScriptInspectUploadView = (fileNames: string[]) => `(() => {
  ${HELPER_NA_SOURCE}
  const expected = ${JSON.stringify(fileNames)};
  const expectedNorm = expected.map((f) => ({ raw: f, norm: _na(f), base: _na(f.replace(/\\.mp4$/i, "")) }));
  const bodyText = _na(document.body ? document.body.innerText : "");

  const hasSaveReturnBtn = [...document.querySelectorAll('button, [role="button"]')].some((el) =>
    _vis(el) && _na(el.textContent).includes("luu va quay lai danh sach")
  );
  const hasMultiTableHeader =
    bodyText.includes("thoi gian dang bai") ||
    bodyText.includes("san pham lien quan") ||
    bodyText.includes("tai video len");
  const hasMultiPublishBtn = [...document.querySelectorAll('button, [role="button"]')].some((el) =>
    _vis(el) && /^dang\\s*\\(\\s*\\d+\\s*\\)$/.test(_na(el.textContent))
  );
  const hasCaptionField = _findCaptionEditors().length > 0;
  const hasAddProductBtn = [...document.querySelectorAll('button, [role="button"], a')].some((el) =>
    _vis(el) && !_isInShellNav(el) && !_isNavLink(el) && _na(el.textContent).includes("them san pham")
  );

  const isMulti = !hasSaveReturnBtn && (hasMultiTableHeader || hasMultiPublishBtn || expected.length > 1);
  const isSingle = !isMulti && (hasCaptionField || hasAddProductBtn || bodyText.includes("thoi luong video"));

  if (isSingle && !isMulti) {
    const busy =
      bodyText.includes("dang tai") ||
      bodyText.includes("dang xu ly") ||
      [...document.querySelectorAll('[class*="loading"], [class*="spinner"], [class*="progress"]')].some((el) => {
        if (!_vis(el)) return false;
        const t = _na(el.textContent);
        return t.includes("dang tai") || t.includes("dang xu ly") || /\\d{1,3}%/.test(t);
      });
    const uploadedOk = bodyText.includes("tai thanh cong") || /thoi luong video\\s*:\\s*\\d{1,2}:\\d{2}/.test(bodyText);
    const failedHit =
      bodyText.includes("tai that bai") ||
      bodyText.includes("tai len that bai") ||
      bodyText.includes("dinh dang khong hop le") ||
      bodyText.includes("thoi luong khong hop le");
    let errText = null;
    if (failedHit) {
      for (const el of document.querySelectorAll('[class*="error"], [class*="toast"], [role="alert"]')) {
        if (!_vis(el)) continue;
        const raw = String(el.textContent || "").replace(/\\s+/g, " ").trim();
        const nt = _na(raw);
        if (nt.includes("that bai") || nt.includes("khong hop le") || nt.includes("qua lon") || nt.includes("thu lai")) {
          errText = raw.slice(0, 180);
          break;
        }
      }
      if (!errText) errText = "Shopee báo tải video thất bại.";
    }
    return { view: "single", ready: (uploadedOk && !busy) || Boolean(errText), failedFiles: errText ? [{ fileName: expected[0] || "", reason: errText }] : [], rowCount: 1 };
  }

  if (isMulti) {
    const groups = _findMultiVideoRowGroups();
    const rowInfos = groups.map((group) => {
      const txt = _na(group.trs.map((r) => r.textContent || "").join(" "));
      const rawTxt = group.trs
        .map((r) => String(r.textContent || "").replace(/\\s+/g, " ").trim())
        .filter(Boolean)
        .join(" | ");
      const matched = expectedNorm.find((item) => item.norm && (txt.includes(item.norm) || (item.base && txt.includes(item.base))));
      const hasSpinner = group.trs.some((tr) =>
        [...tr.querySelectorAll('[class*="loading"], [class*="spinner"], [class*="progress"], [class*="uploading"], [role="progressbar"]')].some((el) => _vis(el))
      );
      const uploading = txt.includes("dang tai") || txt.includes("dang xu ly") || /\\b\\d{1,3}%\\b/.test(txt) || hasSpinner;
      const hasRetry = group.trs.some((tr) =>
        [...tr.querySelectorAll("button, a, span, div, p")].some((el) => _vis(el) && _na(el.textContent) === "thu lai")
      );
      const failed =
        txt.includes("tai that bai") ||
        txt.includes("tai len that bai") ||
        txt.includes("dinh dang khong hop le") ||
        txt.includes("thoi luong khong hop le") ||
        txt.includes("khong ho tro") ||
        txt.includes("vuot qua") ||
        hasRetry;
      const hasDetailAction = _findDetailActionInTrs(group.trs) !== null;
      return {
        fileName: matched ? matched.raw : "",
        uploading,
        failed,
        hasDetailAction,
        reason: failed ? (rawTxt.slice(0, 140) || "Tải video lên thất bại") : ""
      };
    });
    const matchedInfos = rowInfos.filter((r) => Boolean(r.fileName));
    const allRowsLoaded = rowInfos.length > 0 && rowInfos.every((r) => !r.uploading && (r.failed || r.hasDetailAction));
    const enoughRows = matchedInfos.length >= expected.length || rowInfos.length >= expected.length;
    const failedFiles = rowInfos
      .filter((r) => r.failed && r.fileName)
      .map((r) => ({ fileName: r.fileName, reason: r.reason }));
    return {
      view: "multi",
      ready: enoughRows && allRowsLoaded,
      failedFiles,
      rowCount: rowInfos.length,
      matchedCount: matchedInfos.length
    };
  }

  return { view: "unknown", ready: false, failedFiles: [], rowCount: 0 };
})()`;

export const buildScriptFindMultiRowDeleteBtn = (fileName: string) => `(() => {
  ${HELPER_NA_SOURCE}
  const group = _findMultiRowGroupByFile(${JSON.stringify(fileName)});
  if (!group) return null;
  const matchFn = (t, el) => {
    if (t !== "xoa" && t !== "delete") return false;
    const tag = String(el.tagName || "").toUpperCase();
    return tag === "DIV" || tag === "P" || tag === "SPAN" || tag === "A" || tag === "BUTTON" || el.getAttribute?.("role") === "button";
  };
  const lastVisibleTds = [];
  for (const tr of group.trs || []) {
    if (!tr || !tr.querySelectorAll) continue;
    const tds = [...tr.querySelectorAll("td")].filter(_vis);
    if (tds.length > 0) lastVisibleTds.push(tds[tds.length - 1]);
  }
  if (lastVisibleTds.length > 0) {
    const inLast = _pickInnermostAction(lastVisibleTds, matchFn);
    if (inLast) return _rect(inLast);
  }
  const btn = _pickInnermostAction(group.trs, matchFn);
  return btn ? _rect(btn) : null;
})()`;

export const SCRIPT_FIND_CONFIRM_DELETE_BTN = `(() => {
  ${HELPER_NA_SOURCE}
  const raw = [...document.querySelectorAll('.eds-modal, .eds-modal__box, [role="dialog"], [class*="modal"], [class*="dialog"]')].filter((m) => {
    if (!m) return false;
    const tag = String(m.tagName || "").toUpperCase();
    if (tag === "BODY" || tag === "HTML" || !_vis(m)) return false;
    const r = m.getBoundingClientRect();
    if (!r || !(r.width >= 200 && r.height >= 100)) return false;
    const t = _na(m.textContent);
    return !t.includes("xac nhan roi khoi") && !t.includes("them san pham");
  });
  const innermost = raw.filter((m) => !raw.some((other) => other !== m && m.contains && m.contains(other)));
  const pool = innermost.length > 0 ? innermost : raw;
  const preferred = pool.filter((m) => {
    const t = _na(m.textContent);
    return t.includes("xac nhan xoa") || t.includes("xoa video") || t.includes("khong the khoi phuc");
  });
  const targetPool = preferred.length > 0 ? preferred : pool;
  for (let i = targetPool.length - 1; i >= 0; i--) {
    const btn = _pickInnermostAction(
      [targetPool[i]],
      (t, el) => _isActionTagOrBtn(el) && (t === "xac nhan" || t === "xoa" || t === "dong y"),
      (t, el) => {
        const cls = String(el.className || el.getAttribute?.("class") || "").toLowerCase();
        const isPrimary = cls.includes("primary") ? 0 : 1;
        const labelRank = t === "xac nhan" ? 0 : 1;
        return labelRank * 2 + isPrimary;
      }
    );
    if (btn) return _rect(btn);
  }
  return null;
})()`;

const buildScriptRowExists = (fileName: string) => `(() => {
  ${HELPER_NA_SOURCE}
  const target = _na(${JSON.stringify(fileName)});
  const base = _na(${JSON.stringify(fileName.replace(/\.mp4$/i, ''))});
  return [...document.querySelectorAll("tbody tr")].some((r) => {
    if (r.closest?.('.eds-modal, .eds-modal__box, [role="dialog"]')) return false;
    if (!_vis(r)) return false;
    const t = _na(r.textContent);
    return (target && t.includes(target)) || (base && t.includes(base));
  });
})()`;

export const buildScriptFindMultiRowDetailLink = (fileName: string) => `(() => {
  ${HELPER_NA_SOURCE}
  const group = _findMultiRowGroupByFile(${JSON.stringify(fileName)});
  if (!group) return { ok: false, reason: "Không tìm thấy dòng video trong bảng." };
  const targetEl = _findDetailActionInTrs(group.trs);
  if (targetEl) return { ok: true, rect: _rect(targetEl) };
  const preview = group.trs
    .map((r) => String(r.innerText || r.textContent || "").replace(/\\s+/g, " ").trim())
    .filter(Boolean)
    .join(" | ")
    .slice(0, 120);
  const _cleanHtml = (s) =>
    String(s || "")
      .replace(/<svg[\\s\\S]*?<\\/svg>/gi, "<svg/>")
      .replace(/\\s+/g, " ")
      .trim();
  let rawHtml = "";
  const lastTds = [];
  for (const r of group.trs) {
    const tds = r && r.querySelectorAll ? [...r.querySelectorAll("td")].filter(_vis) : [];
    if (tds.length > 0) lastTds.push(tds[tds.length - 1]);
  }
  if (lastTds.length > 0) {
    rawHtml = lastTds.map((td) => td.outerHTML || "").join(" | ");
  } else if (group.trs[0]) {
    rawHtml = group.trs[0].outerHTML || "";
  }
  const debugHtml = _cleanHtml(rawHtml).slice(0, 320);
  return {
    ok: false,
    reason: preview
      ? 'Không tìm thấy link "Thêm tiêu đề" ở cột Thao tác (dòng hiện có: "' + preview + '").'
      : 'Không tìm thấy link "Thêm tiêu đề" ở cột Thao tác.',
    debugHtml
  };
})()`;

export const SCRIPT_IS_DETAIL_OPEN = `(() => {
  ${HELPER_NA_SOURCE}
  const hasAction = [...document.querySelectorAll('button, [role="button"], a, [class*="button"], [class*="btn"], div, span')].some((el) => {
    if (!_vis(el) || _isInShellNav(el) || _isNavLink(el)) return false;
    if (el.closest?.('.eds-modal, .eds-modal__box, [role="dialog"]')) return false;
    const t = _na(el.textContent);
    if (!t || t.length > 40) return false;
    return t.includes("luu va quay lai danh sach") || t.includes("luu va quay lai") || t.includes("them san pham");
  });
  if (hasAction) return true;
  return _findCaptionEditors().length > 0;
})()`;

export const SCRIPT_FIND_ADD_PRODUCT_BTN = `(() => {
  ${HELPER_NA_SOURCE}
  const root = document.body || document.documentElement;
  const btn = _pickInnermostAction(
    [root],
    (t, el) => {
      if (_isInShellNav(el) || _isNavLink(el)) return false;
      if (!t || t.length > 40 || !t.includes("them san pham")) return false;
      if (t.includes("tieu chuan") || t.includes("tat ca")) return false;
      if (!_isActionTagOrBtn(el)) return false;
      if (el.closest?.('.eds-modal, .eds-modal__box, [role="dialog"]')) return false;
      return true;
    },
    (t, el) => {
      if (t === "+ them san pham") return 0;
      if (t === "them san pham" && String(el.tagName || "").toUpperCase() !== "A") return 1;
      return 2;
    }
  );
  return btn ? _rect(btn) : null;
})()`;

const SCRIPT_FIND_PRODUCT_MODAL = `(() => {
  ${HELPER_NA_SOURCE}
  const modals = _findProductModals();
  if (modals.length === 0) return { open: false };
  const m = modals[modals.length - 1];
  const inputs = [...m.querySelectorAll('input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"])')].filter(_vis);
  const searchInput = inputs.find((inp) => {
    const ph = _na(inp.getAttribute("placeholder") || "");
    return ph.includes("tim kiem ten san pham") || ph.includes("tim kiem") || ph.includes("ten san pham");
  }) || inputs[0];
  const applyBtn = _pickInnermostAction(
    [m],
    (t, el) => _isActionTagOrBtn(el) && (t === "ap dung" || t === "tim kiem" || t === "tim"),
    (t) => (t === "ap dung" ? 0 : t === "tim kiem" ? 1 : 2)
  );
  return {
    open: true,
    searchRect: searchInput ? _rect(searchInput) : null,
    applyRect: applyBtn ? _rect(applyBtn) : null
  };
})()`;

const SCRIPT_FOCUS_PRODUCT_MODAL_SEARCH = `(() => {
  ${HELPER_NA_SOURCE}
  const modals = _findProductModals();
  if (modals.length === 0) return false;
  const m = modals[modals.length - 1];
  const inputs = [...m.querySelectorAll('input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"])')].filter(_vis);
  const searchInput = inputs.find((inp) => {
    const ph = _na(inp.getAttribute("placeholder") || "");
    return ph.includes("tim kiem ten san pham") || ph.includes("tim kiem") || ph.includes("ten san pham");
  }) || inputs[0];
  if (!searchInput) return false;
  searchInput.focus();
  return true;
})()`;

const SCRIPT_READ_PRODUCT_MODAL_STATE = `(() => {
  ${HELPER_NA_SOURCE}
  const modals = _findProductModals();
  if (modals.length === 0) return { open: false, loading: false, rowCount: 0, sig: "closed", firstProductName: null };
  const m = modals[modals.length - 1];
  const loading = [...m.querySelectorAll('[class*="loading"], [class*="spinner"]')].some((el) => _vis(el));
  const rawRows = [...m.querySelectorAll("tbody tr")].filter((tr) => {
    if (!_vis(tr)) return false;
    if (tr.querySelector("th")) return false;
    const t = _na(tr.textContent);
    if (!t || t.includes("khong co du lieu") || t.includes("khong tim thay") || t.includes("no data")) return false;
    return true;
  });

  const extractName = (row) => {
    if (!row) return null;
    const titled = [...row.querySelectorAll("[title]")].find((el) => {
      const v = String(el.getAttribute("title") || "").replace(/\\s+/g, " ").trim();
      return v.length >= 4 && !/^[\\d.,\\s₫đ-]+$/.test(v);
    });
    if (titled) return String(titled.getAttribute("title") || "").replace(/\\s+/g, " ").trim();
    const cells = [...row.querySelectorAll("td")];
    for (const td of cells) {
      const raw = String(td.innerText || td.textContent || "").trim();
      if (!raw) continue;
      const lines = raw.split(/\\r?\\n/).map((l) => l.replace(/\\s+/g, " ").trim()).filter(Boolean);
      const best = lines.find((line) => {
        const nl = _na(line);
        if (line.length < 3) return false;
        if (/^[\\d.,\\s₫đ-]+$/.test(line)) return false;
        if (/^(sku|id|ma sp|ton kho|kho|gia)\\b/.test(nl)) return false;
        return true;
      });
      if (best) return best;
    }
    return null;
  };

  const firstProductName = rawRows[0] ? extractName(rawRows[0]) : null;
  const sig = rawRows.slice(0, 6).map((r) => _na(r.textContent).slice(0, 40)).join("|");
  return { open: true, loading, rowCount: rawRows.length, sig, firstProductName };
})()`;

const buildScriptFindProductRowCheckbox = (rowIndex: number) => `(() => {
  ${HELPER_NA_SOURCE}
  const modals = _findProductModals();
  if (modals.length === 0) return { found: false };
  const m = modals[modals.length - 1];
  const rawRows = [...m.querySelectorAll("tbody tr")].filter((tr) => {
    if (!_vis(tr) || tr.querySelector("th")) return false;
    const t = _na(tr.textContent);
    return Boolean(t) && !t.includes("khong co du lieu") && !t.includes("khong tim thay") && !t.includes("no data");
  });
  const row = rawRows[${rowIndex}];
  if (!row) return { found: false };
  const input = row.querySelector('input[type="checkbox"]');
  const box = row.querySelector('.eds-checkbox, [role="checkbox"], [class*="checkbox"]');
  const isChecked = (() => {
    if (input && input.checked) return true;
    const target = box || input;
    if (!target) return false;
    if (target.getAttribute("aria-checked") === "true") return true;
    const tokens = String(target.className || "").split(/\\s+/);
    return tokens.some((c) => c === "checked" || c.endsWith("--checked")) && !tokens.some((c) => c.includes("unchecked"));
  })();
  if (isChecked) return { found: true, alreadyChecked: true };
  const indicator = row.querySelector('.eds-checkbox__indicator, .eds-checkbox, [class*="checkbox"]') || input || box;
  if (!indicator) return { found: false };
  return { found: true, alreadyChecked: false, rect: _rect(indicator) };
})()`;

const buildScriptFindModalButton = (labels: string[]) => `(() => {
  ${HELPER_NA_SOURCE}
  const wants = ${JSON.stringify(labels)};
  const modals = _findProductModals();
  if (modals.length === 0) return null;
  const m = modals[modals.length - 1];
  for (const want of wants) {
    if (want === "__close__") {
      const closeBtn = m.querySelector('.eds-modal__close, button[aria-label*="close" i], button[aria-label*="đóng" i], button[aria-label*="dong" i], [role="button"][aria-label*="close" i]');
      if (closeBtn && _vis(closeBtn) && !_dis(closeBtn)) return _rect(closeBtn);
      continue;
    }
    const btn = _pickInnermostAction(
      [m],
      (t, el) => _isActionTagOrBtn(el) && t.length <= 32 && (t === want || t.startsWith(want)),
      (t) => (t === want ? 0 : 1)
    );
    if (btn) return _rect(btn);
  }
  return null;
})()`;

const SCRIPT_READ_ATTACHED_FIRST_PRODUCT_NAME = `(() => {
  ${HELPER_NA_SOURCE}
  const rows = [...document.querySelectorAll("tbody tr")].filter((tr) => {
    if (!_vis(tr) || tr.querySelector("th")) return false;
    if (tr.closest('.eds-modal, .eds-modal__box, [role="dialog"]')) return false;
    const t = _na(tr.textContent);
    return Boolean(t) && !t.includes("khong co du lieu") && !t.includes("them tieu de");
  });
  const row = rows[0];
  if (!row) return null;
  const titled = [...row.querySelectorAll("[title]")].find((el) => {
    const v = String(el.getAttribute("title") || "").replace(/\\s+/g, " ").trim();
    return v.length >= 4 && !/^[\\d.,\\s₫đ-]+$/.test(v);
  });
  if (titled) return String(titled.getAttribute("title") || "").replace(/\\s+/g, " ").trim();
  for (const td of row.querySelectorAll("td")) {
    const lines = String(td.innerText || td.textContent || "").split(/\\r?\\n/).map((l) => l.replace(/\\s+/g, " ").trim()).filter(Boolean);
    const best = lines.find((line) => line.length >= 3 && !/^[\\d.,\\s₫đ-]+$/.test(line) && !/^(sku|id|ton kho|kho|gia)\\b/.test(_na(line)));
    if (best) return best;
  }
  return null;
})()`;

export const SCRIPT_FIND_CAPTION_EDITOR = `(() => {
  ${HELPER_NA_SOURCE}
  const editors = _findCaptionEditors().filter((el) => !_dis(el));
  const preferred = editors.find((el) => {
    const ph = _na((el.getAttribute?.("placeholder") || "") + " " + (el.getAttribute?.("aria-label") || ""));
    return ph.includes("them chu thich") || ph.includes("chu thich") || ph.includes("mo ta") || ph.includes("tieu de");
  }) || editors[0];
  if (!preferred) return null;
  return { editorRect: _rect(preferred) };
})()`;

const SCRIPT_FOCUS_FIRST_CAPTION_EDITOR = `(() => {
  ${HELPER_NA_SOURCE}
  const editors = _findCaptionEditors().filter((el) => !_dis(el));
  const preferred = editors.find((el) => {
    const ph = _na((el.getAttribute?.("placeholder") || "") + " " + (el.getAttribute?.("aria-label") || ""));
    return ph.includes("them chu thich") || ph.includes("chu thich") || ph.includes("mo ta") || ph.includes("tieu de");
  }) || editors[0];
  if (!preferred) return false;
  try { preferred.focus?.(); } catch {}
  return true;
})()`;

const SCRIPT_FIND_SAFE_BLUR_LABEL = `(() => {
  ${HELPER_NA_SOURCE}
  const validTexts = new Set(["anh bia", "tieu de", "* tieu de", "chu thich", "mo ta", "san pham"]);
  const vh = window.innerHeight || 800;
  for (const el of document.querySelectorAll("label, span, div")) {
    if (!_vis(el) || _isInShellNav(el)) continue;
    if (el.closest?.('a, button, [role="button"], input, textarea, [contenteditable], .eds-modal, [role="dialog"]')) continue;
    const t = _na(el.textContent);
    if (!validTexts.has(t)) continue;
    const r = el.getBoundingClientRect();
    if (!r) continue;
    if (r.top >= 68 && r.bottom <= vh - 75 && r.left >= 0 && r.width <= 260) {
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    }
  }
  return null;
})()`;

const SCRIPT_READ_CAPTION_VALUE = `(() => {
  ${HELPER_NA_SOURCE}
  const editors = _findCaptionEditors();
  const el = editors.find((e) => {
    const ph = _na((e.getAttribute?.("placeholder") || "") + " " + (e.getAttribute?.("aria-label") || ""));
    return ph.includes("them chu thich") || ph.includes("chu thich") || ph.includes("mo ta") || ph.includes("tieu de");
  }) || editors[0];
  if (!el) return "";
  if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") return String(el.value || "");
  return String(el.innerText || el.textContent || "");
})()`;

export const SCRIPT_FIND_LEAVE_MODAL_CANCEL_BTN = `(() => {
  ${HELPER_NA_SOURCE}
  const modals = [...document.querySelectorAll('.eds-modal, .eds-modal__box, [role="dialog"], [class*="modal"], [class*="dialog"]')].filter((m) => {
    if (!m) return false;
    const tag = String(m.tagName || "").toUpperCase();
    if (tag === "BODY" || tag === "HTML" || !_vis(m)) return false;
    const t = _na(m.textContent);
    return (
      t.includes("xac nhan roi khoi") ||
      t.includes("huy va quay lai") ||
      t.includes("huy dang video")
    );
  });
  const m = modals[modals.length - 1];
  if (!m) return null;
  const cancelBtn = _pickInnermostAction([m], (t, el) => _isActionTagOrBtn(el) && t === "huy");
  if (cancelBtn) return _rect(cancelBtn);
  const closeBtn = m.querySelector?.('.eds-modal__close, button[aria-label*="close" i], button[aria-label*="đóng" i], button[aria-label*="dong" i]');
  if (closeBtn && _vis(closeBtn) && !_dis(closeBtn)) return _rect(closeBtn);
  return null;
})()`;

export const SCRIPT_FIND_LEAVE_MODAL_CONFIRM_BTN = `(() => {
  ${HELPER_NA_SOURCE}
  const raw = [...document.querySelectorAll('.eds-modal, .eds-modal__box, [role="dialog"], [class*="modal"], [class*="dialog"]')].filter((m) => {
    if (!m) return false;
    const tag = String(m.tagName || "").toUpperCase();
    if (tag === "BODY" || tag === "HTML" || !_vis(m)) return false;
    const r = m.getBoundingClientRect();
    if (!r || !(r.width >= 200 && r.height >= 100)) return false;
    const t = _na(m.textContent);
    if (t.includes("them san pham") || t.includes("xac nhan xoa") || t.includes("khong the khoi phuc")) {
      return false;
    }
    return (
      t.includes("xac nhan roi khoi") ||
      t.includes("huy va quay lai") ||
      t.includes("huy dang video") ||
      t.includes("xac nhan huy") ||
      t.includes("ban co chac chan muon huy") ||
      t.includes("chua duoc luu") ||
      t.includes("roi khoi trang")
    );
  });
  const innermost = raw.filter((m) => !raw.some((other) => other !== m && m.contains && m.contains(other)));
  const pool = innermost.length > 0 ? innermost : raw;
  for (let i = pool.length - 1; i >= 0; i--) {
    const btn = _pickInnermostAction(
      [pool[i]],
      (t, el) => _isActionTagOrBtn(el) && (t === "xac nhan" || t === "dong y" || t === "roi khoi"),
      (t) => (t === "xac nhan" ? 0 : 1)
    );
    if (btn) return _rect(btn);
  }
  return null;
})()`;

const SCRIPT_FIND_GENERIC_CANCEL_CONFIRM_BTN = `(() => {
  ${HELPER_NA_SOURCE}
  const raw = [...document.querySelectorAll('.eds-modal, .eds-modal__box, [role="dialog"], [class*="modal"], [class*="dialog"]')].filter((m) => {
    if (!m) return false;
    const tag = String(m.tagName || "").toUpperCase();
    if (tag === "BODY" || tag === "HTML" || !_vis(m)) return false;
    const r = m.getBoundingClientRect();
    if (!r || !(r.width >= 200 && r.height >= 100)) return false;
    const t = _na(m.textContent);
    if (t.includes("them san pham") || t.includes("xac nhan xoa") || t.includes("khong the khoi phuc")) {
      return false;
    }
    return true;
  });
  const innermost = raw.filter((m) => !raw.some((other) => other !== m && m.contains && m.contains(other)));
  const pool = innermost.length > 0 ? innermost : raw;
  for (let i = pool.length - 1; i >= 0; i--) {
    const m = pool[i];
    const cancelBtn = _pickInnermostAction([m], (t, el) => _isActionTagOrBtn(el) && _vis(el) && !_dis(el) && t === "huy");
    const confirmBtn = _pickInnermostAction(
      [m],
      (t, el) => _isActionTagOrBtn(el) && _vis(el) && !_dis(el) && (t === "xac nhan" || t === "dong y"),
      (t) => (t === "xac nhan" ? 0 : 1)
    );
    if (cancelBtn && confirmBtn) return _rect(confirmBtn);
  }
  return null;
})()`;

export const SCRIPT_FIND_DETAIL_CANCEL_BTN = `(() => {
  ${HELPER_NA_SOURCE}
  const root = document.body || document.documentElement;
  const btn = _pickInnermostAction(
    [root],
    (t, el) => {
      if (_isInShellNav(el) || _isNavLink(el)) return false;
      if (el.closest?.('.eds-modal, .eds-modal__box, [role="dialog"]')) return false;
      return _isActionTagOrBtn(el) && (t === "huy" || t === "huy bo" || t === "cancel");
    },
    (t) => (t === "huy" ? 0 : 1)
  );
  return btn ? _rect(btn) : null;
})()`;

const SCRIPT_READ_DETAIL_ERROR_TOAST = `(() => {
  ${HELPER_NA_SOURCE}
  for (const el of document.querySelectorAll('.toast, [class*="toast"], [class*="notification"], [class*="message"], [role="alert"], [class*="error"]')) {
    if (!_vis(el)) continue;
    const raw = String(el.textContent || "").replace(/\\s+/g, " ").trim();
    if (!raw || raw.length > 200) continue;
    const nt = _na(raw);
    if (nt.includes("thanh cong")) continue;
    const cls = String(el.className || "").toLowerCase();
    const isAlert = el.getAttribute?.("role") === "alert";
    if (
      cls.includes("error") ||
      isAlert ||
      nt.includes("loi") ||
      nt.includes("that bai") ||
      nt.includes("khong the") ||
      nt.includes("khong hop le") ||
      nt.includes("bat buoc") ||
      nt.includes("vui long") ||
      nt.includes("vuot qua") ||
      nt.includes("chua ")
    ) {
      return raw;
    }
  }
  return null;
})()`;

export const SCRIPT_FIND_SAVE_AND_RETURN_BTN = `(() => {
  ${HELPER_NA_SOURCE}
  const root = document.body || document.documentElement;
  const btn = _pickInnermostAction(
    [root],
    (t, el) =>
      !_isInShellNav(el) &&
      !_isNavLink(el) &&
      !el.closest?.('.eds-modal, .eds-modal__box, [role="dialog"]') &&
      _isActionTagOrBtn(el) &&
      t.length <= 45 &&
      !t.includes("huy") &&
      (t.includes("luu va quay lai danh sach") || t.includes("luu va quay lai")),
    (t) =>
      t === "luu va quay lai danh sach"
        ? 0
        : t === "luu va quay lai"
          ? 1
          : 2
  );
  return btn ? _rect(btn) : null;
})()`;

const SCRIPT_IS_MULTI_LIST_VISIBLE = `(() => {
  ${HELPER_NA_SOURCE}
  const hasSaveBtn = [...document.querySelectorAll('button, [role="button"], a, [class*="button"], [class*="btn"], div, span')].some((el) => {
    if (!_vis(el) || el.closest?.('.eds-modal, .eds-modal__box, [role="dialog"]')) return false;
    const t = _na(el.textContent);
    return t.length <= 45 && t.includes("luu va quay lai danh sach");
  });
  if (hasSaveBtn) return false;
  if (_findCaptionEditors().length > 0) return false;
  if (_findChooseVideoBtn() !== null) return false;
  const txt = _na(document.body ? document.body.innerText : "");
  return (
    txt.includes("thoi gian dang bai") ||
    txt.includes("san pham lien quan") ||
    _findMultiVideoRowGroups().length > 0
  );
})()`;

const buildTermsCheckboxLookupSource = (preferDetailFooter: boolean) => `
  const preferDetail = ${preferDetailFooter ? 'true' : 'false'};
  const _hasCheckedCls = (el) => {
    const raw =
      typeof el?.className === "string"
        ? el.className
        : String(el?.getAttribute?.("class") || "");
    if (!raw) return false;
    const tokens = raw
      .toLowerCase()
      .split(/\\s+/)
      .filter((tok) => tok && !tok.includes(":"));
    if (
      tokens.some(
        (tok) =>
          /(^|[-_])(un|not[-_]|non[-_])checked($|[-_])/.test(tok) ||
          tok.includes("unchecked")
      )
    ) {
      return false;
    }
    return tokens.some(
      (tok) =>
        tok === "checked" ||
        tok === "is-checked" ||
        /(^|[-_])checked($|[-_])/.test(tok)
    );
  };
  const _isCheckboxEl = (el) => {
    if (!el) return false;
    try {
      if (typeof el.matches === "function" && el.matches('.eds-checkbox, [role="checkbox"]')) {
        return true;
      }
    } catch {}
    const raw =
      typeof el?.className === "string"
        ? el.className
        : String(el?.getAttribute?.("class") || "");
    return raw.toLowerCase().includes("checkbox");
  };
  const _isCompactBox = (el) => {
    if (!el || !_vis(el)) return false;
    const r = el.getBoundingClientRect();
    return Boolean(r && r.width > 0 && r.height > 0 && r.width <= 40 && r.height <= 40);
  };
  const _buildIndicatorPool = ({ wrap, checkboxEl, inputEl }) => {
    const indicatorSelectors = [
      ".eds-checkbox__indicator",
      '[class*="checkbox__indicator"]',
      '[class*="checkbox-inner"]',
      '[class*="checkbox__inner"]',
      '[class*="checkbox-box"]'
    ];
    const indicatorPool = [];
    for (const sel of indicatorSelectors) {
      const hit = wrap.querySelector?.(sel);
      if (hit) indicatorPool.push(hit);
    }
    if (checkboxEl && _isCompactBox(checkboxEl)) {
      indicatorPool.push(checkboxEl);
    }
    if (checkboxEl?.querySelectorAll) {
      for (const inner of checkboxEl.querySelectorAll("span, i, svg, div")) {
        if (_isCompactBox(inner)) indicatorPool.push(inner);
      }
    }
    if (inputEl) indicatorPool.push(inputEl);
    if (checkboxEl) indicatorPool.push(checkboxEl);
    return indicatorPool;
  };

  let chosen = null;
  let lookupReason = "";
  const nodes = [...document.querySelectorAll("label, div, span, p")].filter((el) => {
    if (!_vis(el) || _isInShellNav(el)) return false;
    if (el.closest?.('.eds-modal, .eds-modal__box, [role="dialog"]')) return false;
    const t = _na(el.textContent);
    return (
      t.includes("dieu khoan dich vu shopee video") ||
      (t.includes("khi dang bai") && t.includes("chap nhan"))
    );
  });
  if (nodes.length === 0) {
    lookupReason = 'Không thấy dòng "Điều khoản dịch vụ Shopee Video".';
  } else {
    nodes.sort((a, b) => (a.textContent || "").length - (b.textContent || "").length);

    const candidates = [];
    const seenKeys = new Set();
    for (const textNode of nodes) {
      let wrap = textNode;
      let checkboxEl = null;
      let inputEl = null;
      for (
        let depth = 0;
        depth < 6 && wrap && wrap !== document.body && wrap !== document.documentElement;
        depth++, wrap = wrap.parentElement
      ) {
        if (wrap.closest?.('.eds-modal, .eds-modal__box, [role="dialog"]')) {
          wrap = null;
          break;
        }
        inputEl = wrap.querySelector?.('input[type="checkbox"]') || null;
        checkboxEl = _isCheckboxEl(wrap)
          ? wrap
          : wrap.querySelector?.('.eds-checkbox, [role="checkbox"], [class*="checkbox"]') || null;
        if (inputEl || checkboxEl) break;
      }
      if (!wrap || (!inputEl && !checkboxEl)) continue;

      const dedupeKey = checkboxEl || inputEl;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);

      const checkNodes = [inputEl, checkboxEl, wrap];
      const checked =
        Boolean(inputEl && inputEl.checked) ||
        checkNodes.some(
          (n) => n && (n.getAttribute?.("aria-checked") === "true" || _hasCheckedCls(n))
        );

      let inDetailFooter = false;
      for (
        let anc = wrap, d = 0;
        anc && anc !== document.body && anc !== document.documentElement && d < 6;
        anc = anc.parentElement, d++
      ) {
        if (_isFullPageWrapper(anc)) break;
        const nt = _na(anc.textContent);
        if (nt.length > 400) break;
        if (nt.includes("luu va quay lai danh sach") || nt.includes("luu va quay lai")) {
          inDetailFooter = true;
          break;
        }
      }

      candidates.push({ wrap, checkboxEl, inputEl, checked, inDetailFooter });
    }

    if (candidates.length === 0) {
      lookupReason = "Không tìm thấy ô checkbox Điều khoản dịch vụ.";
    } else {
      chosen = preferDetail
        ? candidates.find((c) => c.inDetailFooter) || candidates[0]
        : candidates.find((c) => !c.inDetailFooter) || candidates[0];
    }
  }
`;

export const buildScriptInspectTermsCheckbox = (preferDetailFooter = false) => `(() => {
  ${HELPER_NA_SOURCE}
  ${buildTermsCheckboxLookupSource(preferDetailFooter)}
  if (!chosen) {
    return { found: false, reason: lookupReason || "Không tìm thấy ô checkbox Điều khoản dịch vụ." };
  }

  if (chosen.checked) {
    return { found: true, checked: true, rect: null };
  }

  const { wrap } = chosen;
  const indicatorPool = _buildIndicatorPool(chosen);
  const indicator = indicatorPool.find(
    (ind) => ind && _vis(ind) && !ind.closest?.("a")
  );
  if (!indicator) {
    return { found: false, reason: "Không định vị được ô vuông checkbox Điều khoản." };
  }

  const _resetHorizScroll = () => {
    try { window.scrollTo?.(0, window.scrollY || 0); } catch {}
    try {
      if (document.documentElement && document.documentElement.scrollLeft > 0) {
        document.documentElement.scrollLeft = 0;
      }
    } catch {}
    try {
      if (document.body && document.body.scrollLeft > 0) {
        document.body.scrollLeft = 0;
      }
    } catch {}
    try {
      for (
        let anc = wrap;
        anc && anc !== document.body && anc !== document.documentElement;
        anc = anc.parentElement
      ) {
        if (anc.scrollLeft > 0) anc.scrollLeft = 0;
      }
    } catch {}
  };

  _resetHorizScroll();
  try {
    indicator.scrollIntoView?.({ block: "center", inline: "nearest", behavior: "instant" });
  } catch {}
  _resetHorizScroll();

  const r = indicator.getBoundingClientRect();
  if (!r || !(r.width > 0 && r.height > 0)) {
    return { found: false, reason: "Không định vị được ô vuông checkbox Điều khoản." };
  }
  const clickX = Math.round(r.left + Math.min(10, Math.max(4, r.width / 2)));
  const clickY = Math.round(r.top + Math.min(10, Math.max(4, r.height / 2)));
  const hit =
    typeof document.elementFromPoint === "function"
      ? document.elementFromPoint(clickX, clickY)
      : null;
  if (hit && hit.closest && hit.closest("a")) {
    return {
      found: false,
      reason: "Toạ độ checkbox trùng với thẻ link <a> — từ chối click để tránh mở trang điều khoản."
    };
  }
  const vw = typeof window !== "undefined" ? (window.innerWidth || 0) : 0;
  const vh = typeof window !== "undefined" ? (window.innerHeight || 0) : 0;
  const isOffscreen =
    clickX < 0 ||
    clickY < 0 ||
    (vw > 0 && clickX > vw) ||
    (vh > 0 && clickY > vh);
  const isCoveredByNav = Boolean(hit && _isInShellNav(hit));
  const isCoveredByOther = Boolean(
    hit &&
    !(wrap.contains && wrap.contains(hit)) &&
    !(hit.contains && hit.contains(indicator))
  );
  if (isOffscreen || isCoveredByNav || isCoveredByOther) {
    return { found: true, checked: false, rect: null, obscured: true };
  }
  return {
    found: true,
    checked: false,
    rect: { left: clickX - 1, top: clickY - 1, width: 2, height: 2 }
  };
})()`;

export const buildScriptDomClickTermsCheckbox = (preferDetailFooter = false) => `(() => {
  ${HELPER_NA_SOURCE}
  ${buildTermsCheckboxLookupSource(preferDetailFooter)}
  if (!chosen) {
    return { ok: false, alreadyChecked: false };
  }
  if (chosen.checked) {
    return { ok: true, alreadyChecked: true };
  }
  const { checkboxEl, inputEl } = chosen;
  const indicatorPool = _buildIndicatorPool(chosen);
  const indicator = indicatorPool.find(
    (ind) => ind && _vis(ind) && !ind.closest?.("a")
  );
  const safeTargets = [inputEl, indicator, checkboxEl].filter(
    (el) => el && !el.closest?.("a") && typeof el.click === "function"
  );
  const target = safeTargets[0] || null;
  if (!target) {
    return { ok: false, alreadyChecked: false };
  }
  try {
    target.click();
    return { ok: true, alreadyChecked: false };
  } catch {
    return { ok: false, alreadyChecked: false };
  }
})()`;

export const SCRIPT_INSPECT_TERMS_CHECKBOX = buildScriptInspectTermsCheckbox(false);

const buildScriptFindPublishButton = (mode: LiveVideoMode) => `(() => {
  ${HELPER_NA_SOURCE}
  const root = document.body || document.documentElement;
  const btn = _pickInnermostAction(
    [root],
    (t, el) => {
      if (_isInShellNav(el) || _isNavLink(el)) return false;
      if (!_isActionTagOrBtn(el)) return false;
      if (el.closest?.('.eds-modal, .eds-modal__box, [role="dialog"]')) return false;
      if (!t || t.length > 24) return false;
      if (t.includes("luu va quay lai") || t.includes("dang nhap") || t.includes("dang bai")) return false;
      if (${mode === 'multi' ? 'true' : 'false'}) {
        return /^dang\\s*\\(\\s*\\d+\\s*\\)$/.test(t) || t === "dang";
      }
      return t === "dang" || /^dang\\s*\\(\\s*1\\s*\\)$/.test(t);
    },
    (_t, el) => (String(el.className || "").includes("primary") ? 0 : 1)
  );
  return btn ? _rect(btn) : null;
})()`;

const SCRIPT_INSTALL_PUBLISH_WATCHER = `(() => {
  if (globalThis.__nstLiveVideoPubWatcher) return true;
  const state = {
    seq: 0,
    events: [],
    origFetch: window.fetch,
    origOpen: XMLHttpRequest.prototype.open,
    origSend: XMLHttpRequest.prototype.send
  };
  const push = (url, status, code) => {
    state.events.push({ seq: ++state.seq, url: String(url || ""), status, code });
    if (state.events.length > 50) state.events.shift();
  };
  window.fetch = function(input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    const method = String((init && init.method) || (input && input.method) || "GET").toUpperCase();
    const p = state.origFetch.apply(this, arguments);
    if (method !== "POST" || !url.includes("/api/")) return p;
    return p.then((res) => {
      try {
        res.clone().json().then((j) => {
          const code = j && typeof j === "object" ? (typeof j.code === "number" ? j.code : (typeof j.errcode === "number" ? j.errcode : null)) : null;
          push(url, res.status, code);
        }).catch(() => push(url, res.status, null));
      } catch {
        push(url, res.status, null);
      }
      return res;
    });
  };
  const meta = new WeakMap();
  XMLHttpRequest.prototype.open = function(method, url) {
    if (String(method || "").toUpperCase() === "POST" && String(url || "").includes("/api/")) {
      meta.set(this, String(url || ""));
    } else {
      meta.delete(this);
    }
    return state.origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function() {
    const u = meta.get(this);
    if (u) {
      this.addEventListener("loadend", () => {
        let code = null;
        try {
          const j = typeof this.responseText === "string" && this.responseText.trim() ? JSON.parse(this.responseText) : null;
          if (j && typeof j === "object") {
            code = typeof j.code === "number" ? j.code : (typeof j.errcode === "number" ? j.errcode : null);
          }
        } catch {}
        push(u, this.status, code);
      }, { once: true });
    }
    return state.origSend.apply(this, arguments);
  };
  globalThis.__nstLiveVideoPubWatcher = state;
  return true;
})()`;

const SCRIPT_UNINSTALL_PUBLISH_WATCHER = `(() => {
  const s = globalThis.__nstLiveVideoPubWatcher;
  if (!s) return true;
  try { window.fetch = s.origFetch; } catch {}
  try { XMLHttpRequest.prototype.open = s.origOpen; } catch {}
  try { XMLHttpRequest.prototype.send = s.origSend; } catch {}
  delete globalThis.__nstLiveVideoPubWatcher;
  return true;
})()`;

const SCRIPT_READ_PUBLISH_FEEDBACK = `(() => {
  ${HELPER_NA_SOURCE}
  let okToast = null;
  let errToast = null;
  for (const el of document.querySelectorAll('[class*="toast"], [class*="notification"], [class*="message"], [role="alert"]')) {
    if (!_vis(el)) continue;
    const raw = String(el.textContent || "").replace(/\\s+/g, " ").trim();
    if (!raw || raw.length > 220) continue;
    const nt = _na(raw);
    const cls = String(el.className || "").toLowerCase();
    if (
      cls.includes("error") ||
      nt.includes("that bai") ||
      nt.includes("khong the dang") ||
      nt.includes("vui long") ||
      nt.includes("loi he thong")
    ) {
      errToast = raw;
      break;
    }
    if (
      nt.includes("dang video thanh cong") ||
      nt.includes("thanh cong") ||
      nt.includes("da dang")
    ) {
      okToast = raw;
    }
  }
  const hasDropzone = _findChooseVideoBtn() !== null;
  const events = globalThis.__nstLiveVideoPubWatcher ? globalThis.__nstLiveVideoPubWatcher.events.slice(-10) : [];
  return { okToast, errToast, hasDropzone, events };
})()`;

async function clickRectCenter(wc: WebContents, rect: DomRect): Promise<void> {
  await trustedClick(wc, rect.left + rect.width / 2, rect.top + rect.height / 2);
}

type InspectChooseVideoBtnResult =
  | { status: 'missing'; reason?: string }
  | { status: 'locked'; reason?: string }
  | { status: 'ready'; rect: DomRect; modalCloseRect?: DomRect | null };

export async function selectCreatorVideoFilesViaCdp(
  wc: WebContents,
  filePaths: string[],
  timeoutMs: number,
  signal?: AbortSignal
): Promise<LiveVideoSelectFilesResult> {
  if (filePaths.length === 0) {
    return { ok: false, error: 'Danh sách file video trống.' };
  }
  if (wc.isDestroyed()) {
    return { ok: false, error: 'Tab shop đã đóng.' };
  }
  if (signal?.aborted) {
    return { ok: false, error: 'Đã dừng bởi người dùng.' };
  }
  const initialAlert = classifyShopeeTabAlert(wc.getURL());
  if (initialAlert) {
    return { ok: false, needsHuman: true, error: alertMessage(initialAlert) };
  }

  await ensureTrustedDebugger(wc);
  await wc.debugger.sendCommand('DOM.enable').catch(() => undefined);
  await wc.debugger.sendCommand('Page.enable').catch(() => undefined);

  // Tầng 1: Kiểm tra nút "Chọn Video" và dùng Page.setInterceptFileChooserDialog + trustedClick
  let inspect = (await wc
    .executeJavaScript(SCRIPT_INSPECT_CHOOSE_VIDEO_BTN, true)
    .catch(() => null)) as InspectChooseVideoBtnResult | null;

  if (inspect?.status === 'locked') {
    return {
      ok: false,
      locked: true,
      error: `Shop đang bị Shopee khoá (không upload được video — ${inspect.reason || 'không bấm được nút "Chọn Video"'}).`.trim()
    };
  }

  if (inspect?.status === 'ready' && inspect.modalCloseRect) {
    await clickRectCenter(wc, inspect.modalCloseRect).catch(() => undefined);
    await sleepOrReject(300, signal).catch(() => undefined);
    if (signal?.aborted) {
      return { ok: false, error: 'Đã dừng bởi người dùng.' };
    }
    if (wc.isDestroyed()) {
      return { ok: false, error: 'Tab shop đã đóng.' };
    }
    const postModalAlert = classifyShopeeTabAlert(wc.getURL());
    if (postModalAlert) {
      return { ok: false, needsHuman: true, error: alertMessage(postModalAlert) };
    }
    inspect = (await wc
      .executeJavaScript(SCRIPT_INSPECT_CHOOSE_VIDEO_BTN, true)
      .catch(() => null)) as InspectChooseVideoBtnResult | null;
    if (inspect?.status === 'locked') {
      return {
        ok: false,
        locked: true,
        error: `Shop đang bị Shopee khoá (không upload được video — ${inspect.reason || 'không bấm được nút "Chọn Video"'}).`.trim()
      };
    }
  }

  if (!inspect || inspect.status === 'missing') {
    if (wc.isDestroyed()) {
      return { ok: false, error: 'Tab shop đã đóng.' };
    }
    const missingAlert = classifyShopeeTabAlert(wc.getURL());
    if (missingAlert) {
      return { ok: false, needsHuman: true, error: alertMessage(missingAlert) };
    }
    return {
      ok: false,
      locked: true,
      error:
        'Shop đang bị Shopee khoá (không upload được video — không tìm thấy nút "Chọn Video" khả dụng).'
    };
  }

  let interceptOk = false;
  let chooserOpenedWithoutNodeId = false;

  if (inspect.status === 'ready' && inspect.rect) {
    try {
      await wc.debugger.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true });
      interceptOk = true;
    } catch {
      interceptOk = false;
    }

    if (interceptOk) {
      const perAttemptTimeoutMs = Math.max(800, Math.round(timeoutMs / 2));
      let activeRect: DomRect = inspect.rect;
      let timer: NodeJS.Timeout | null = null;
      let onAbort: (() => void) | null = null;
      let resolveEvent: ((params: Record<string, unknown> | null) => void) | null = null;
      let received: Record<string, unknown> | null = null;

      const clearWait = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (onAbort && signal) {
          signal.removeEventListener('abort', onAbort);
          onAbort = null;
        }
        resolveEvent = null;
      };

      const onMessage = (
        _ev: Electron.Event,
        method: string,
        params: Record<string, unknown>
      ) => {
        if (method === 'Page.fileChooserOpened') {
          received = params || {};
          resolveEvent?.(received);
        }
      };

      try {
        wc.debugger.on('message', onMessage);
        for (let attempt = 0; attempt < 2; attempt++) {
          if (signal?.aborted) {
            return { ok: false, error: 'Đã dừng bởi người dùng.' };
          }
          if (wc.isDestroyed()) {
            return { ok: false, error: 'Tab shop đã đóng.' };
          }
          received = null;
          const waitPromise = new Promise<Record<string, unknown> | null>((resolve) => {
            resolveEvent = resolve;
            timer = setTimeout(() => resolve(null), perAttemptTimeoutMs);
            if (signal) {
              onAbort = () => resolve(null);
              if (signal.aborted) {
                resolve(null);
              } else {
                signal.addEventListener('abort', onAbort, { once: true });
              }
            }
          });
          await clickRectCenter(wc, activeRect);
          const ev = received ?? (await waitPromise);
          clearWait();

          if (signal?.aborted) {
            return { ok: false, error: 'Đã dừng bởi người dùng.' };
          }
          if (ev !== null) {
            if (typeof ev.backendNodeId === 'number') {
              await wc.debugger.sendCommand('DOM.setFileInputFiles', {
                backendNodeId: ev.backendNodeId,
                files: filePaths
              });
              return { ok: true, method: 'fileChooser' };
            }
            chooserOpenedWithoutNodeId = true;
            break;
          }

          if (attempt === 0) {
            if (wc.isDestroyed()) {
              return { ok: false, error: 'Tab shop đã đóng.' };
            }
            const midAlert = classifyShopeeTabAlert(wc.getURL());
            if (midAlert) {
              return { ok: false, needsHuman: true, error: alertMessage(midAlert) };
            }
            const recheck = (await wc
              .executeJavaScript(SCRIPT_INSPECT_CHOOSE_VIDEO_BTN, true)
              .catch(() => null)) as InspectChooseVideoBtnResult | null;
            if (recheck?.status === 'locked') {
              return {
                ok: false,
                locked: true,
                error: `Shop đang bị Shopee khoá (không upload được video — ${recheck.reason || 'không bấm được nút "Chọn Video"'}).`.trim()
              };
            }
            if (recheck?.status === 'ready' && recheck.rect) {
              activeRect = recheck.rect;
            }
          }
        }
      } catch (err) {
        if (signal?.aborted) {
          return { ok: false, error: 'Đã dừng bởi người dùng.' };
        }
        const errAlert = wc.isDestroyed() ? null : classifyShopeeTabAlert(wc.getURL());
        if (errAlert) {
          return { ok: false, needsHuman: true, error: alertMessage(errAlert) };
        }
        return {
          ok: false,
          locked: true,
          error: `Shop đang bị Shopee khoá (không upload được video — lỗi thao tác nút "Chọn Video": ${trunc(err)}).`
        };
      } finally {
        clearWait();
        wc.debugger.removeListener('message', onMessage);
        if (!wc.isDestroyed()) {
          await wc.debugger
            .sendCommand('Page.setInterceptFileChooserDialog', { enabled: false })
            .catch(() => undefined);
        }
      }

      if (!chooserOpenedWithoutNodeId) {
        if (signal?.aborted) {
          return { ok: false, error: 'Đã dừng bởi người dùng.' };
        }
        if (wc.isDestroyed()) {
          return { ok: false, error: 'Tab shop đã đóng.' };
        }
        const afterAlert = classifyShopeeTabAlert(wc.getURL());
        if (afterAlert) {
          return { ok: false, needsHuman: true, error: alertMessage(afterAlert) };
        }
        const toast = (await wc
          .executeJavaScript(SCRIPT_READ_UPLOAD_LOCK_TOAST, true)
          .catch(() => null)) as string | null;
        return {
          ok: false,
          locked: true,
          error: toast
            ? `Shop đang bị Shopee khoá (không upload được video — không bấm được nút "Chọn Video": ${toast}).`
            : 'Shop đang bị Shopee khoá (không upload được video — không bấm được nút "Chọn Video").'
        };
      }
    }
  }

  // Tầng 2 & 3 CHỈ chạy khi !interceptOk || chooserOpenedWithoutNodeId
  const preferMulti = filePaths.length > 1;
  const enabledSuffix = ':not([disabled]):not([aria-disabled="true"])';
  const selectors = preferMulti
    ? [
        `input[type="file"][multiple][accept*="video"]${enabledSuffix}`,
        `input[type="file"][multiple]${enabledSuffix}`,
        `input[type="file"][accept*="video"]${enabledSuffix}`,
        `input[type="file"]${enabledSuffix}`
      ]
    : [
        `input[type="file"][accept*="video"]${enabledSuffix}`,
        `input[type="file"]${enabledSuffix}`
      ];
  const pickInputExpr = `(function(){ return ${selectors.map((sel) => `document.querySelector('${sel}')`).join(' || ')}; })()`;

  try {
    const evalRes = (await wc.debugger.sendCommand('Runtime.evaluate', {
      expression: pickInputExpr,
      returnByValue: false
    })) as { result?: { objectId?: string } };
    const objectId = evalRes?.result?.objectId;
    if (objectId) {
      try {
        await wc.debugger.sendCommand('DOM.setFileInputFiles', { objectId, files: filePaths });
        return { ok: true, method: 'objectId' };
      } catch {
        // Fallback to layer 3
      } finally {
        await wc.debugger.sendCommand('Runtime.releaseObject', { objectId }).catch(() => undefined);
      }
    }
  } catch {
    // Fallback to layer 3
  }

  try {
    const doc = (await wc.debugger.sendCommand('DOM.getDocument', {
      depth: -1,
      pierce: true
    })) as { root?: { nodeId?: number } };
    const rootId = doc?.root?.nodeId;
    if (rootId) {
      for (const selector of selectors) {
        const q = (await wc.debugger.sendCommand('DOM.querySelector', {
          nodeId: rootId,
          selector
        })) as { nodeId?: number };
        if (q?.nodeId) {
          await wc.debugger.sendCommand('DOM.setFileInputFiles', {
            nodeId: q.nodeId,
            files: filePaths
          });
          return { ok: true, method: 'nodeId' };
        }
      }
    }
  } catch {
    // fall through to locked error
  }

  return {
    ok: false,
    locked: true,
    error: 'Không tìm thấy ô input[type="file"] khả dụng trên trang Creator Center.'
  };
}

export function createWebContentsLiveVideoPageIo(
  wc: WebContents,
  tabManager: TabManager,
  tabId: string,
  timings: Partial<LiveVideoTimings> = {},
  opts: { background?: boolean } = {}
): LiveVideoPageIo {
  const t: LiveVideoTimings = { ...DEFAULT_LIVE_VIDEO_TIMINGS, ...timings };
  const exec = async <T>(script: string): Promise<T> => {
    if (wc.isDestroyed()) throw new Error('Tab shop đã đóng.');
    return (await wc.executeJavaScript(script, true)) as T;
  };

  const ensureTermsChecked = async (
    signal: AbortSignal | undefined,
    opts: { required: boolean; preferDetailFooter: boolean }
  ): Promise<{ ok: boolean; alreadyChecked: boolean; found: boolean; reason?: string }> => {
    const inspectScript = buildScriptInspectTermsCheckbox(opts.preferDetailFooter);
    const domClickScript = buildScriptDomClickTermsCheckbox(opts.preferDetailFooter);
    const info = await exec<{
      found: boolean;
      checked?: boolean;
      rect?: DomRect | null;
      obscured?: boolean;
      reason?: string;
    }>(inspectScript).catch((err) => ({
      found: false,
      checked: false,
      rect: null,
      obscured: false,
      reason: trunc(err)
    }));

    if (!info.found) {
      if (!opts.required) {
        return { ok: true, alreadyChecked: false, found: false };
      }
      return {
        ok: false,
        alreadyChecked: false,
        found: false,
        reason: info.reason || 'Không tìm thấy checkbox Điều khoản dịch vụ Shopee Video.'
      };
    }
    if (info.checked) {
      return { ok: true, alreadyChecked: true, found: true };
    }

    let obscured = Boolean(info.obscured);
    let clickRect = info.rect ?? null;
    let lastAttemptUnclickable = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal?.aborted) {
        return { ok: false, alreadyChecked: false, found: true, reason: 'Đã dừng.' };
      }
      if (obscured || !clickRect || attempt === 1) {
        const domRes = await exec<{ ok: boolean; alreadyChecked?: boolean }>(domClickScript).catch(
          () => ({ ok: false })
        );
        if (!domRes.ok && (obscured || !clickRect)) {
          lastAttemptUnclickable = true;
          continue;
        }
        lastAttemptUnclickable = false;
      } else {
        lastAttemptUnclickable = false;
        await clickRectCenter(wc, clickRect);
      }
      await sleepOrReject(250, signal).catch(() => undefined);

      const after = await exec<{
        found: boolean;
        checked?: boolean;
        rect?: DomRect | null;
        obscured?: boolean;
      }>(inspectScript).catch(() => ({
        found: false,
        checked: false,
        rect: null,
        obscured: false
      }));
      if (after.checked) {
        return { ok: true, alreadyChecked: false, found: true };
      }
      obscured = Boolean(after.obscured);
      clickRect = after.rect ?? null;
    }

    return {
      ok: false,
      alreadyChecked: false,
      found: true,
      reason: lastAttemptUnclickable
        ? 'Checkbox Điều khoản đang bị che hoặc không có toạ độ hợp lệ để tick.'
        : 'Đã bấm checkbox nhưng chưa thấy trạng thái đã tick.'
    };
  };

  const cancelDetailWithTimeout = async (
    mode: LiveVideoMode,
    maxWaitMs: number,
    signal?: AbortSignal
  ): Promise<{ ok: boolean; returnedToList?: boolean; reason?: string }> => {
    const findConfirmRect = async (): Promise<DomRect | null> => {
      const leaveRect = await exec<DomRect | null>(SCRIPT_FIND_LEAVE_MODAL_CONFIRM_BTN).catch(
        () => null
      );
      if (leaveRect) return leaveRect;
      return exec<DomRect | null>(SCRIPT_FIND_GENERIC_CANCEL_CONFIRM_BTN).catch(() => null);
    };

    const checkExited = async (
      allowDetailClosedCheck: boolean
    ): Promise<{ exited: boolean; returnedToList: boolean }> => {
      const multiBack = await exec<boolean>(SCRIPT_IS_MULTI_LIST_VISIBLE).catch(() => false);
      if (multiBack) return { exited: true, returnedToList: true };
      if (mode === 'single') {
        const curUrl = wc.isDestroyed() ? '' : wc.getURL();
        if (curUrl && !curUrl.includes('/video-upload/upload')) {
          return { exited: true, returnedToList: false };
        }
        const dz = await exec<{ found?: boolean } | null>(SCRIPT_CHECK_DROPZONE).catch(() => null);
        if (dz?.found === true) {
          return { exited: true, returnedToList: false };
        }
        if (allowDetailClosedCheck) {
          const detailOpen = await exec<boolean>(SCRIPT_IS_DETAIL_OPEN).catch(() => true);
          if (detailOpen === false) {
            return { exited: true, returnedToList: false };
          }
        }
      }
      return { exited: false, returnedToList: false };
    };

    let cancelClickedAt = 0;
    let confirmClickedAt = 0;
    let retriedCancel = false;

    const existingConfirm = await findConfirmRect();
    if (!existingConfirm) {
      const findDeadline = Date.now() + Math.min(3_000, maxWaitMs);
      let cancelRect: DomRect | null = null;
      while (Date.now() <= findDeadline) {
        if (signal?.aborted) {
          return { ok: false, returnedToList: false, reason: 'Đã dừng bởi người dùng.' };
        }
        if (wc.isDestroyed()) {
          return { ok: false, returnedToList: false, reason: 'Tab shop đã đóng.' };
        }
        const ex = await checkExited(false);
        if (ex.exited) {
          return { ok: true, returnedToList: ex.returnedToList };
        }
        cancelRect = await exec<DomRect | null>(SCRIPT_FIND_DETAIL_CANCEL_BTN).catch(() => null);
        if (cancelRect) break;
        if (Date.now() >= findDeadline) break;
        await sleepOrReject(200, signal).catch(() => undefined);
      }

      if (!cancelRect) {
        const ex = await checkExited(true);
        if (ex.exited) {
          return { ok: true, returnedToList: ex.returnedToList };
        }
        return {
          ok: false,
          returnedToList: false,
          reason: 'Không tìm thấy nút "Hủy" trên trang chi tiết video.'
        };
      }

      await clickRectCenter(wc, cancelRect).catch(() => undefined);
      cancelClickedAt = Date.now();
    }

    const startMs = Date.now();
    const waitDeadline = startMs + maxWaitMs;
    const retryCancelAt = startMs + Math.round(maxWaitMs / 2);

    while (Date.now() < waitDeadline) {
      if (signal?.aborted) {
        return { ok: false, returnedToList: false, reason: 'Đã dừng bởi người dùng.' };
      }
      if (wc.isDestroyed()) {
        return { ok: false, returnedToList: false, reason: 'Tab shop đã đóng.' };
      }

      const confirmRect = await findConfirmRect();
      if (confirmRect && (confirmClickedAt === 0 || Date.now() - confirmClickedAt >= 1_500)) {
        await clickRectCenter(wc, confirmRect).catch(() => undefined);
        confirmClickedAt = Date.now();
        await sleepOrReject(250, signal).catch(() => undefined);
        continue;
      }

      if (!confirmRect) {
        const allowClosed =
          confirmClickedAt > 0 || (cancelClickedAt > 0 && Date.now() - cancelClickedAt >= 600);
        const ex = await checkExited(allowClosed);
        if (ex.exited) {
          return { ok: true, returnedToList: ex.returnedToList };
        }
      }

      if (!retriedCancel && confirmClickedAt === 0 && Date.now() >= retryCancelAt) {
        retriedCancel = true;
        const retryCancelRect = await exec<DomRect | null>(SCRIPT_FIND_DETAIL_CANCEL_BTN).catch(
          () => null
        );
        if (retryCancelRect) {
          await clickRectCenter(wc, retryCancelRect).catch(() => undefined);
          cancelClickedAt = Date.now();
        }
      }

      await sleepOrReject(200, signal).catch(() => undefined);
    }

    return {
      ok: false,
      returnedToList: false,
      reason: 'Đã bấm "Hủy" nhưng chưa thoát được form chi tiết video.'
    };
  };

  const tryExitDetailToList = async (signal?: AbortSignal): Promise<void> => {
    await cancelDetailWithTimeout('multi', Math.min(3_000, t.listReturnWaitMs), signal).catch(
      () => undefined
    );
  };

  return {
    navigateToUploadPage: async (signal) => {
      if (wc.isDestroyed()) throw new Error('Tab shop đã đóng.');
      await loadUrlSafe(wc, CREATOR_VIDEO_UPLOAD_URL, { timeoutMs: 30_000, signal });
      await tabManager.waitForTabFinishLoad(tabId, 30_000, signal).catch(() => undefined);
      if (!opts.background) {
        tabManager.activateTab?.(tabId, { force: true });
      }
    },
    getUrl: () => (wc.isDestroyed() ? null : wc.getURL()),
    isDestroyed: () => wc.isDestroyed(),
    waitForDropzone: async (timeoutMs, signal) => {
      const deadline = Date.now() + Math.max(1_000, timeoutMs);
      let offRouteSettledTicks = 0;
      let lockedSettledTicks = 0;
      let lastLockReason = '';
      let lastOnUploadRoute = false;
      let lastReadyState = '';
      while (Date.now() < deadline) {
        if (signal?.aborted || wc.isDestroyed()) return { found: false };
        const currentUrl = wc.getURL();
        if (currentUrl && classifyShopeeTabAlert(currentUrl)) {
          return { found: false, redirectedUrl: currentUrl };
        }
        const res = await exec<{
          found: boolean;
          locked?: boolean;
          onUploadRoute: boolean;
          readyState: string;
          pathname: string;
          reason?: string;
        } | null>(SCRIPT_CHECK_DROPZONE).catch(() => null);
        if (res) {
          lastOnUploadRoute = Boolean(res.onUploadRoute);
          lastReadyState = res.readyState || '';
        }
        if (res?.found) return { found: true };
        if (res?.locked) {
          lastLockReason = res.reason || 'không bấm được nút "Chọn Video"';
          offRouteSettledTicks = 0;
          if (!wc.isLoading() && res.readyState === 'complete') {
            lockedSettledTicks += 1;
            if (lockedSettledTicks >= 5) {
              return {
                found: false,
                locked: true,
                redirectedUrl: currentUrl,
                reason: lastLockReason
              };
            }
          }
        } else {
          lockedSettledTicks = 0;
          if (
            !wc.isLoading() &&
            res &&
            res.readyState === 'complete' &&
            currentUrl &&
            /^https?:\/\//i.test(currentUrl) &&
            currentUrl.includes('shopee.vn') &&
            !res.onUploadRoute
          ) {
            offRouteSettledTicks += 1;
            if (offRouteSettledTicks >= 6) {
              return {
                found: false,
                redirectedUrl: currentUrl,
                reason: `Trang bị chuyển hướng sang ${res.pathname || currentUrl}`
              };
            }
          } else if (wc.isLoading() || res?.onUploadRoute) {
            offRouteSettledTicks = 0;
          }
        }
        await sleepOrReject(t.pollMs, signal).catch(() => undefined);
      }
      if (lockedSettledTicks > 0) {
        return {
          found: false,
          locked: true,
          redirectedUrl: wc.isDestroyed() ? null : wc.getURL(),
          reason: lastLockReason
        };
      }
      return {
        found: false,
        redirectedUrl: wc.isDestroyed() ? null : wc.getURL(),
        timedOutOnUploadRoute: lastOnUploadRoute,
        reason: lastOnUploadRoute
          ? `Quá ${Math.round(timeoutMs / 1000)}s chờ khung Chọn Video tải xong (readyState=${lastReadyState || 'unknown'})`
          : undefined
      };
    },
    selectVideoFiles: (filePaths, signal) => {
      if (!opts.background) {
        tabManager.activateTab?.(tabId, { force: true });
      }
      return selectCreatorVideoFilesViaCdp(wc, filePaths, t.fileChooserWaitMs, signal);
    },
    waitForUploadViewReady: async (fileNames, timeoutMs, signal) => {
      const deadline = Date.now() + Math.max(2_000, timeoutMs);
      const script = buildScriptInspectUploadView(fileNames);
      let lastView: 'single' | 'multi' | 'unknown' = 'unknown';

      while (Date.now() < deadline) {
        if (signal?.aborted) {
          return { ok: false, error: 'Đã dừng bởi người dùng.' };
        }
        if (wc.isDestroyed()) {
          return { ok: false, error: 'Tab shop đã đóng.' };
        }
        const alert = classifyShopeeTabAlert(wc.getURL());
        if (alert) {
          return { ok: false, needsHuman: true, error: alertMessage(alert) };
        }

        const state = await exec<{
          view: 'single' | 'multi' | 'unknown';
          ready: boolean;
          failedFiles: Array<{ fileName: string; reason: string }>;
        }>(script).catch(() => null);

        if (state) {
          if (state.view !== 'unknown') lastView = state.view;
          if (state.ready) {
            if (state.view === 'single') {
              return {
                ok: state.failedFiles.length === 0,
                mode: 'single',
                failedFiles: state.failedFiles,
                error: state.failedFiles[0]?.reason
              };
            }
            return {
              ok: true,
              mode: 'multi',
              failedFiles: state.failedFiles
            };
          }
        }
        await sleepOrReject(Math.max(400, t.pollMs), signal).catch(() => undefined);
      }

      return {
        ok: false,
        mode: lastView === 'unknown' ? (fileNames.length === 1 ? 'single' : 'multi') : lastView,
        error: `Quá ${Math.round(timeoutMs / 1000)}s chờ Shopee tải video lên.`
      };
    },
    removeFailedMultiRows: async (failedFileNames, signal) => {
      const removed: string[] = [];
      const remaining: string[] = [];

      for (const fileName of failedFileNames) {
        if (signal?.aborted || wc.isDestroyed()) {
          remaining.push(fileName);
          continue;
        }
        let wasRemoved = false;

        for (let attempt = 0; attempt < 2; attempt++) {
          if (signal?.aborted || wc.isDestroyed()) break;

          const findDeadline = Date.now() + Math.min(3_000, t.listReturnWaitMs);
          let delRect: DomRect | null = null;
          let goneBeforeClick = false;
          for (;;) {
            if (signal?.aborted || wc.isDestroyed()) break;
            const exists = await exec<boolean>(buildScriptRowExists(fileName)).catch(() => true);
            if (!exists) {
              goneBeforeClick = true;
              break;
            }
            delRect = await exec<DomRect | null>(
              buildScriptFindMultiRowDeleteBtn(fileName)
            ).catch(() => null);
            if (delRect || Date.now() >= findDeadline) break;
            await sleepOrReject(200, signal).catch(() => undefined);
          }

          if (goneBeforeClick) {
            wasRemoved = true;
            break;
          }

          if (!delRect) {
            const existsAfter = await exec<boolean>(buildScriptRowExists(fileName)).catch(() => true);
            if (!existsAfter) {
              wasRemoved = true;
              break;
            }
            if (attempt === 0) {
              await sleepOrReject(250, signal).catch(() => undefined);
              continue;
            }
            break;
          }

          await clickRectCenter(wc, delRect).catch(() => undefined);

          const confirmWaitDeadline = Date.now() + Math.min(4_000, t.modalWaitMs);
          let confirmClickedAt = 0;
          let goneWithoutConfirm = false;
          while (Date.now() < confirmWaitDeadline) {
            if (signal?.aborted || wc.isDestroyed()) break;
            const exists = await exec<boolean>(buildScriptRowExists(fileName)).catch(() => true);
            if (!exists) {
              goneWithoutConfirm = true;
              break;
            }
            const confirmRect = await exec<DomRect | null>(SCRIPT_FIND_CONFIRM_DELETE_BTN).catch(
              () => null
            );
            if (confirmRect) {
              await clickRectCenter(wc, confirmRect).catch(() => undefined);
              confirmClickedAt = Date.now();
              break;
            }
            await sleepOrReject(200, signal).catch(() => undefined);
          }

          if (goneWithoutConfirm) {
            wasRemoved = true;
            break;
          }

          if (confirmClickedAt > 0) {
            const closeDeadline = Date.now() + Math.min(5_000, t.modalCloseWaitMs);
            let retriedConfirm = false;
            while (Date.now() < closeDeadline) {
              if (signal?.aborted || wc.isDestroyed()) break;
              const exists = await exec<boolean>(buildScriptRowExists(fileName)).catch(() => true);
              if (!exists) {
                wasRemoved = true;
                break;
              }
              if (!retriedConfirm && Date.now() - confirmClickedAt >= 2_000) {
                retriedConfirm = true;
                const retryConfirm = await exec<DomRect | null>(
                  SCRIPT_FIND_CONFIRM_DELETE_BTN
                ).catch(() => null);
                if (retryConfirm) {
                  await clickRectCenter(wc, retryConfirm).catch(() => undefined);
                }
              }
              await sleepOrReject(200, signal).catch(() => undefined);
            }
          }

          if (wasRemoved) break;
          const stillThere = await exec<boolean>(buildScriptRowExists(fileName)).catch(() => true);
          if (!stillThere) {
            wasRemoved = true;
            break;
          }
          if (attempt === 0) {
            await sleepOrReject(250, signal).catch(() => undefined);
          }
        }

        if (wasRemoved) removed.push(fileName);
        else remaining.push(fileName);
      }
      return { removed, remaining };
    },
    openMultiRowDetail: async (fileName, signal) => {
      const findScript = buildScriptFindMultiRowDetailLink(fileName);
      const findDeadline = Date.now() + Math.min(8_000, Math.max(1_500, t.detailWaitMs));
      let found: { ok: boolean; rect?: DomRect; reason?: string; debugHtml?: string } = {
        ok: false
      };
      let lastReason = '';
      let lastDebugHtml = '';

      while (Date.now() < findDeadline) {
        if (signal?.aborted) return { ok: false, reason: 'Đã dừng bởi người dùng.' };
        if (wc.isDestroyed()) return { ok: false, reason: 'Tab shop đã đóng.' };
        found = await exec<{
          ok: boolean;
          rect?: DomRect;
          reason?: string;
          debugHtml?: string;
        }>(findScript).catch((err) => ({
          ok: false,
          reason: trunc(err)
        }));
        if (found.ok && found.rect) break;
        if (found.reason) lastReason = found.reason;
        if (found.debugHtml) lastDebugHtml = found.debugHtml;
        await sleepOrReject(300, signal).catch(() => undefined);
      }

      if (!found.ok || !found.rect) {
        return {
          ok: false,
          reason: lastReason || 'Không tìm thấy link "Thêm tiêu đề" ở cột Thao tác.',
          ...(lastDebugHtml ? { debugHtml: lastDebugHtml } : {})
        };
      }

      await clickRectCenter(wc, found.rect);
      const startMs = Date.now();
      const deadline = startMs + t.detailWaitMs;
      const retryAt = startMs + Math.round(t.detailWaitMs / 2);
      let retried = false;

      while (Date.now() < deadline) {
        if (signal?.aborted) return { ok: false, reason: 'Đã dừng bởi người dùng.' };
        if (wc.isDestroyed()) return { ok: false, reason: 'Tab shop đã đóng.' };
        const open = await exec<boolean>(SCRIPT_IS_DETAIL_OPEN).catch(() => false);
        if (open) return { ok: true };
        if (!retried && Date.now() >= retryAt) {
          retried = true;
          const refound = await exec<{
            ok: boolean;
            rect?: DomRect;
            reason?: string;
          }>(findScript).catch(() => null);
          if (refound?.ok && refound.rect) {
            await clickRectCenter(wc, refound.rect).catch(() => undefined);
          }
        }
        await sleepOrReject(300, signal).catch(() => undefined);
      }
      return { ok: false, reason: 'Đã bấm "Thêm tiêu đề" nhưng form chi tiết không mở.' };
    },
    selectProductsInModal: async (keyword, maxProducts, signal) => {
      const addRect = await exec<DomRect | null>(SCRIPT_FIND_ADD_PRODUCT_BTN).catch(() => null);
      if (!addRect) {
        return {
          ok: false,
          selectedCount: 0,
          firstProductName: null,
          reason: 'Không tìm thấy nút "+ Thêm sản phẩm".'
        };
      }
      await clickRectCenter(wc, addRect);

      // Chờ popup "Thêm sản phẩm" mở
      let modalInfo: { open: boolean; searchRect?: DomRect | null; applyRect?: DomRect | null } = {
        open: false
      };
      const openDeadline = Date.now() + t.modalWaitMs;
      while (Date.now() < openDeadline) {
        if (signal?.aborted) {
          return { ok: false, selectedCount: 0, firstProductName: null, reason: 'Đã dừng.' };
        }
        const st: { open: boolean; searchRect?: DomRect | null; applyRect?: DomRect | null } =
          await exec<typeof modalInfo>(SCRIPT_FIND_PRODUCT_MODAL).catch(() => ({
            open: false
          }));
        if (st.open && st.searchRect) {
          modalInfo = st;
          break;
        }
        await sleepOrReject(300, signal).catch(() => undefined);
      }
      if (!modalInfo.open || !modalInfo.searchRect) {
        return {
          ok: false,
          selectedCount: 0,
          firstProductName: null,
          reason: 'Popup "Thêm sản phẩm" không mở hoặc không thấy ô tìm kiếm.'
        };
      }

      // Click ô tìm kiếm, xoá cũ, gõ mã file, bấm Áp dụng (fallback Enter)
      await clickRectCenter(wc, modalInfo.searchRect);
      await exec<boolean>(SCRIPT_FOCUS_PRODUCT_MODAL_SEARCH).catch(() => false);
      await trustedClearFocusedInput(wc);
      await trustedTypeText(wc, keyword, { minDelayMs: 20, maxDelayMs: 55, signal });
      await sleepOrReject(150, signal).catch(() => undefined);

      const applyRect =
        modalInfo.applyRect ??
        (await exec<{ applyRect?: DomRect | null }>(SCRIPT_FIND_PRODUCT_MODAL)
          .then((r) => r.applyRect ?? null)
          .catch(() => null));
      if (applyRect) {
        await clickRectCenter(wc, applyRect);
      } else {
        await trustedPressKey(wc, 'Enter');
      }

      // Chờ kết quả hết loading và ổn định qua 2 lần đọc cách nhau >= 300ms
      const resDeadline = Date.now() + t.modalResultsWaitMs;
      let lastSig: string | null = null;
      let stableCount = 0;
      let finalState: {
        open: boolean;
        loading: boolean;
        rowCount: number;
        sig: string;
        firstProductName: string | null;
      } = { open: true, loading: false, rowCount: 0, sig: '', firstProductName: null };

      await sleepOrReject(350, signal).catch(() => undefined);
      while (Date.now() < resDeadline) {
        if (signal?.aborted) {
          return { ok: false, selectedCount: 0, firstProductName: null, reason: 'Đã dừng.' };
        }
        const st = await exec<typeof finalState>(SCRIPT_READ_PRODUCT_MODAL_STATE).catch(() => null);
        if (st && st.open) {
          finalState = st;
          if (!st.loading) {
            if (lastSig === st.sig) {
              stableCount += 1;
              if (stableCount >= 1) break;
            } else {
              lastSig = st.sig;
              stableCount = 0;
            }
          } else {
            lastSig = null;
            stableCount = 0;
          }
        }
        await sleepOrReject(350, signal).catch(() => undefined);
      }

      const waitModalClose = async () => {
        const closeDeadline = Date.now() + t.modalCloseWaitMs;
        while (Date.now() < closeDeadline) {
          if (signal?.aborted) return false;
          const st = await exec<{ open: boolean }>(SCRIPT_FIND_PRODUCT_MODAL).catch(() => ({
            open: false
          }));
          if (!st.open) return true;
          await sleepOrReject(250, signal).catch(() => undefined);
        }
        return false;
      };

      if (finalState.rowCount === 0) {
        const cancelRect = await exec<DomRect | null>(
          buildScriptFindModalButton(['huy', 'dong', '__close__'])
        ).catch(() => null);
        if (cancelRect) {
          await clickRectCenter(wc, cancelRect).catch(() => undefined);
        }
        await waitModalClose();
        return {
          ok: true,
          selectedCount: 0,
          firstProductName: null,
          reason: `Không tìm thấy sản phẩm nào khớp "${keyword}".`
        };
      }

      const limit = Math.min(Math.max(1, maxProducts), finalState.rowCount);
      let firstProductName = finalState.firstProductName;
      let selectedCount = 0;

      for (let idx = 0; idx < limit; idx++) {
        if (signal?.aborted) {
          return { ok: false, selectedCount, firstProductName, reason: 'Đã dừng.' };
        }
        const cb: {
          found: boolean;
          alreadyChecked?: boolean;
          rect?: DomRect;
        } = await exec<{
          found: boolean;
          alreadyChecked?: boolean;
          rect?: DomRect;
        }>(buildScriptFindProductRowCheckbox(idx)).catch(() => ({ found: false }));
        if (!cb.found) continue;
        if (cb.alreadyChecked) {
          selectedCount += 1;
          continue;
        }
        if (cb.rect) {
          await clickRectCenter(wc, cb.rect);
          selectedCount += 1;
          await sleepOrReject(140, signal).catch(() => undefined);
        }
      }

      if (selectedCount === 0) {
        const cancelRect = await exec<DomRect | null>(
          buildScriptFindModalButton(['huy', 'dong', '__close__'])
        ).catch(() => null);
        if (cancelRect) {
          await clickRectCenter(wc, cancelRect).catch(() => undefined);
        }
        await waitModalClose();
        return {
          ok: true,
          selectedCount: 0,
          firstProductName: null,
          reason: `Không tìm thấy sản phẩm nào khớp "${keyword}".`
        };
      }

      const confirmRect = await exec<DomRect | null>(
        buildScriptFindModalButton(['xac nhan'])
      ).catch(() => null);
      if (confirmRect) {
        await clickRectCenter(wc, confirmRect);
      }
      await waitModalClose();

      if (!firstProductName) {
        firstProductName = await exec<string | null>(
          SCRIPT_READ_ATTACHED_FIRST_PRODUCT_NAME
        ).catch(() => null);
      }

      return { ok: true, selectedCount, firstProductName };
    },
    fillCaption: async (caption, signal) => {
      const leaveCancelRect = await exec<DomRect | null>(SCRIPT_FIND_LEAVE_MODAL_CANCEL_BTN).catch(
        () => null
      );
      if (leaveCancelRect) {
        await clickRectCenter(wc, leaveCancelRect).catch(() => undefined);
        await sleepOrReject(250, signal).catch(() => undefined);
      }

      const target = await exec<{ editorRect: DomRect } | null>(
        SCRIPT_FIND_CAPTION_EDITOR
      ).catch(() => null);
      if (!target?.editorRect) {
        return {
          ok: false,
          captionApplied: '',
          reason: 'Không tìm thấy ô nhập tiêu đề video.'
        };
      }
      await clickRectCenter(wc, target.editorRect);
      await exec<boolean>(SCRIPT_FOCUS_FIRST_CAPTION_EDITOR).catch(() => false);
      await trustedClearFocusedInput(wc);
      await trustedTypeText(wc, caption, { minDelayMs: 12, maxDelayMs: 32, signal });
      await sleepOrReject(180, signal).catch(() => undefined);

      let applied = await exec<string>(SCRIPT_READ_CAPTION_VALUE).catch(() => '');
      if (!applied.trim() && caption.trim()) {
        const retryTarget = await exec<{ editorRect: DomRect } | null>(
          SCRIPT_FIND_CAPTION_EDITOR
        ).catch(() => null);
        if (retryTarget?.editorRect) {
          await clickRectCenter(wc, retryTarget.editorRect).catch(() => undefined);
          await exec<boolean>(SCRIPT_FOCUS_FIRST_CAPTION_EDITOR).catch(() => false);
          await trustedClearFocusedInput(wc).catch(() => undefined);
          await trustedTypeText(wc, caption, { minDelayMs: 12, maxDelayMs: 32, signal });
          await sleepOrReject(180, signal).catch(() => undefined);
          applied = await exec<string>(SCRIPT_READ_CAPTION_VALUE).catch(() => '');
        }
      }

      const blurRect = await exec<DomRect | null>(SCRIPT_FIND_SAFE_BLUR_LABEL).catch(() => null);
      if (blurRect) {
        await clickRectCenter(wc, blurRect).catch(() => undefined);
        await sleepOrReject(150, signal).catch(() => undefined);
      }

      return { ok: true, captionApplied: applied.trim() || caption };
    },
    saveDetailAndReturnToList: async (signal) => {
      const leaveCancelRect = await exec<DomRect | null>(SCRIPT_FIND_LEAVE_MODAL_CANCEL_BTN).catch(
        () => null
      );
      if (leaveCancelRect) {
        await clickRectCenter(wc, leaveCancelRect).catch(() => undefined);
        await sleepOrReject(250, signal).catch(() => undefined);
      }

      const termsRes = await ensureTermsChecked(signal, {
        required: false,
        preferDetailFooter: true
      });
      if (!termsRes.ok) {
        await tryExitDetailToList(signal);
        return {
          ok: false,
          reason:
            termsRes.reason ||
            'Không tick được checkbox Điều khoản dịch vụ Shopee Video trước khi lưu.'
        };
      }

      const btnFindDeadline = Date.now() + Math.min(3_000, t.listReturnWaitMs);
      let btnRect: DomRect | null = null;
      for (;;) {
        if (signal?.aborted) return { ok: false, reason: 'Đã dừng.' };
        btnRect = await exec<DomRect | null>(SCRIPT_FIND_SAVE_AND_RETURN_BTN).catch(() => null);
        if (btnRect || Date.now() >= btnFindDeadline) break;
        await sleepOrReject(200, signal).catch(() => undefined);
      }
      if (!btnRect) {
        await tryExitDetailToList(signal);
        return {
          ok: false,
          reason:
            'Không tìm thấy nút "Lưu và quay lại danh sách" khả dụng (nút có thể đang bị khoá).'
        };
      }

      await clickRectCenter(wc, btnRect);
      const startMs = Date.now();
      const deadline = startMs + t.listReturnWaitMs;
      const retryAt = startMs + Math.round(t.listReturnWaitMs / 2);
      let retried = false;

      while (Date.now() < deadline) {
        if (signal?.aborted) return { ok: false, reason: 'Đã dừng.' };
        const back = await exec<boolean>(SCRIPT_IS_MULTI_LIST_VISIBLE).catch(() => false);
        if (back) return { ok: true };
        if (!retried && Date.now() >= retryAt) {
          retried = true;
          const midLeaveCancel = await exec<DomRect | null>(
            SCRIPT_FIND_LEAVE_MODAL_CANCEL_BTN
          ).catch(() => null);
          if (midLeaveCancel) {
            await clickRectCenter(wc, midLeaveCancel).catch(() => undefined);
          } else {
            await ensureTermsChecked(signal, {
              required: false,
              preferDetailFooter: true
            });
            const retryBtn = await exec<DomRect | null>(SCRIPT_FIND_SAVE_AND_RETURN_BTN).catch(
              () => null
            );
            if (retryBtn) {
              await clickRectCenter(wc, retryBtn).catch(() => undefined);
            }
          }
        }
        await sleepOrReject(300, signal).catch(() => undefined);
      }

      const toast = await exec<string | null>(SCRIPT_READ_DETAIL_ERROR_TOAST).catch(() => null);
      await tryExitDetailToList(signal);

      return {
        ok: false,
        reason: toast
          ? `Đã bấm "Lưu và quay lại danh sách" nhưng chưa quay về bảng video (${toast}).`
          : 'Đã bấm "Lưu và quay lại danh sách" nhưng chưa quay về bảng video.'
      };
    },
    cancelDetailAndReturn: async (mode, signal) => {
      return cancelDetailWithTimeout(mode, t.listReturnWaitMs, signal);
    },
    ensureTermsAccepted: async (signal) => {
      const res = await ensureTermsChecked(signal, {
        required: true,
        preferDetailFooter: false
      });
      return {
        ok: res.ok,
        alreadyChecked: res.alreadyChecked,
        ...(res.reason ? { reason: res.reason } : {})
      };
    },
    clickPublishAndWait: async (_expectedCount, mode, timeoutMs, signal) => {
      const btnDeadline = Date.now() + t.publishButtonWaitMs;
      const findBtnScript = buildScriptFindPublishButton(mode);
      let btnRect: DomRect | null = null;
      while (Date.now() < btnDeadline) {
        if (signal?.aborted) return { ok: false, reason: 'Đã dừng.' };
        btnRect = await exec<DomRect | null>(findBtnScript).catch(() => null);
        if (btnRect) break;
        await sleepOrReject(300, signal).catch(() => undefined);
      }
      if (!btnRect) {
        return {
          ok: false,
          reason: mode === 'multi' ? 'Nút "Đăng (N)" chưa sẵn sàng hoặc đang bị khoá.' : 'Nút "Đăng" chưa sẵn sàng hoặc đang bị khoá.'
        };
      }

      const startUrl = wc.isDestroyed() ? '' : wc.getURL();
      await exec<boolean>(SCRIPT_INSTALL_PUBLISH_WATCHER).catch(() => false);
      try {
        await clickRectCenter(wc, btnRect);
        const deadline = Date.now() + Math.max(5_000, timeoutMs);
        while (Date.now() < deadline) {
          if (signal?.aborted) return { ok: false, reason: 'Đã dừng.' };
          if (wc.isDestroyed()) return { ok: false, reason: 'Tab shop đã đóng.' };
          const curUrl = wc.getURL();
          const alert = classifyShopeeTabAlert(curUrl);
          if (alert) {
            return { ok: false, needsHuman: true, reason: alertMessage(alert) };
          }
          if (
            startUrl.includes('/video-upload/upload') &&
            !curUrl.includes('/video-upload/upload')
          ) {
            return { ok: true };
          }
          const fb = await exec<{
            okToast: string | null;
            errToast: string | null;
            hasDropzone: boolean;
            events: Array<{ status: number | null; code: number | null }>;
          }>(SCRIPT_READ_PUBLISH_FEEDBACK).catch(() => null);

          if (fb?.errToast) {
            return { ok: false, reason: fb.errToast };
          }
          if (fb?.okToast) {
            return { ok: true };
          }
          const goodPost = fb?.events?.some(
            (ev) =>
              (ev.status === 200 || ev.status === 201) &&
              (ev.code === 0 || ev.code === null)
          );
          if (fb?.hasDropzone && goodPost) {
            return { ok: true };
          }
          if (fb?.hasDropzone && !fb.errToast) {
            return { ok: true };
          }
          await sleepOrReject(500, signal).catch(() => undefined);
        }
        return {
          ok: false,
          reason: `Quá ${Math.round(timeoutMs / 1000)}s chờ xác nhận sau khi bấm Đăng.`
        };
      } finally {
        await exec<boolean>(SCRIPT_UNINSTALL_PUBLISH_WATCHER).catch(() => undefined);
      }
    }
  };
}

export interface RunLiveVideoUploadMultiShopOptions {
  input: PmLiveVideoUploadRunInput;
  sessionManager: SessionManager;
  tabManager: TabManager;
  profile: BrowserProfileDto;
  openShopFn: (rowKey: string) => Promise<FlowActionResult>;
  history?: LiveVideoHistoryAdapter;
  onStatusChange: (status: PmLiveVideoUploadRunStatusDto) => void;
  onLog: (level: LogLevel, source: string, message: string) => void;
  signal: AbortSignal;
  background?: boolean;
}

export async function runLiveVideoUploadMultiShop(
  opts: RunLiveVideoUploadMultiShopOptions
): Promise<PmLiveVideoUploadRunStatusDto> {
  const {
    input,
    sessionManager,
    tabManager,
    profile,
    openShopFn,
    history,
    onStatusChange,
    onLog,
    signal
  } = opts;

  return executeLiveVideoUploadMultiShop({
    input,
    history,
    signal,
    onStatusChange,
    onLog,
    openShop: (target) => openShopFn(target.rowKey),
    verifyShopId: async (tabId, expectedShopId) => {
      const wc = tabManager.getWebContents(tabId);
      if (!wc || wc.isDestroyed()) {
        return { ok: false, error: 'Tab shop không tồn tại hoặc đã đóng.' };
      }
      const url = wc.getURL();
      const alert = classifyShopeeTabAlert(url);
      if (alert) {
        tabManager.activateTab(tabId);
        return { ok: false, needsHuman: true, error: alertMessage(alert) };
      }
      if (!isBanhangUrl(url)) {
        return { ok: false, error: `Tab không ở banhang.shopee.vn: ${url}` };
      }
      const info = await readShopInfoOnly(wc, sessionManager, profile.partitionKey, {
        expectedShopId,
        signal,
        onLog,
        logPrefix: `[${profile.name}] `
      });
      if (!info.ok) {
        const errText = info.error || `Không xác nhận được shop #${expectedShopId}`;
        const needsHuman = isHumanAuthError(errText);
        if (needsHuman) tabManager.activateTab(tabId);
        return {
          ok: false,
          shopId: info.shopId,
          needsHuman: needsHuman || undefined,
          error: errText
        };
      }
      return { ok: true, shopId: info.shopId };
    },
    createPageIo: async (tabId) => {
      const wc = tabManager.getWebContents(tabId);
      if (!wc || wc.isDestroyed()) return null;
      const releaseLease = await acquireTrustedDebuggerLease(wc);
      return {
        io: createWebContentsLiveVideoPageIo(wc, tabManager, tabId, {}, {
          background: opts.background
        }),
        dispose: () => {
          releaseLease();
        }
      };
    },
    closeOrReturnShop: async ({ tabId, sameTab, keepForHuman, signal: s }) => {
      await closeOrReturnShopTab({
        tabManager,
        profile,
        tabId,
        sameTab,
        keepForHuman,
        signal: s,
        returnUrl: getSellerReturnUrl(profile.loginType)
      });
    }
  });
}
