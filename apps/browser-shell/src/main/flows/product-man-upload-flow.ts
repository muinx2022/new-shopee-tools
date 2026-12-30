import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DownloadItem, Event as ElectronEvent, WebContents } from 'electron';
import type {
  BrowserProfileDto,
  FlowActionResult,
  LogLevel,
  PmAutoUploadExportShopInput,
  PmAutoUploadExportShopResultDto,
  PmAutoUploadPrepareInput,
  PmAutoUploadPrepareResultDto,
  PmAutoUploadRunInput,
  PmAutoUploadRunStatusDto,
  PmAutoUploadShopProgressDto,
  PmAutoUploadShopTargetInput
} from '@new-shopee-tools/shared-contracts';
import type { SessionManager } from '../session-manager';
import type { SidecarClient } from '../sidecar-client';
import type { TabManager } from '../tab-manager';
import { classifyShopeeTabAlert } from '../shopee-url-classifier';
import { ensureTrustedDebugger, trustedClick } from '../trusted-input';
import { createWebContentsDraftIo, runDraftUiWithReloadLoop } from './product-man-draft-flow';
import { closeOrReturnShopTab } from './flow-common';
import { readShopInfoOnly, syncShopProductsReadOnly } from './seller-sync-runner';
import { getSellerReturnUrl } from './subaccount-entry-flow';

export const URL_TAI_BAN_MAU = 'https://banhang.shopee.vn/portal/product-mass/import/download';
export const URL_DANG_HANG_LOAT = 'https://banhang.shopee.vn/portal/product-mass/import/upload';
export const MAX_DANG_XU_LY = 5;
export const DEFAULT_REST_MIN_SECONDS = 180;
export const DEFAULT_REST_MAX_SECONDS = 300;

export const HAN_UPLOAD_SP = {
  choTrangTaiMs: 30_000,
  choTabDangLenMs: 15_000,
  choDanhMucMs: 15_000,
  choTaiBanMauMs: 90_000,
  choRetryClickTaiVeMs: 6_000,
  choSauChonMinMs: 15_000,
  choSauChonMaxMs: 20_000,
  nhipKiemBangMs: 5_000,
  choFileChooserMs: 3_000,
  choXuatHienBangMs: 90_000,
  choXuLyMotFileMs: 20 * 60_000,
  choLamMoiBangMs: 90_000,
  choNutUploadMoMs: 60_000,
  nhipHuyMs: 500,
  nhipChoTrangMs: 500
};

export type UploadStatus = 'processing' | 'partial' | 'failed' | 'success' | 'unknown';

export interface UploadTableRow {
  index?: number;
  dateText?: string;
  fileName: string;
  statusText?: string;
  hasSpinner?: boolean;
  sig: string;
}

export interface UploadInFlightItem {
  filePath: string;
  baseName: string;
  uploadedAt: number;
  prevCount: number;
  prevTopSig: string | null;
  seenInTable: boolean;
  matchedSig: string | null;
}

export interface UploadFileOutcome {
  baseName: string;
  status: string;
  reason?: string | null;
}

const cat = (s: unknown, n = 400): string => String(s ?? '').slice(0, n);

/** Chuẩn hoá chữ tiếng Việt (thường, bỏ dấu, gom khoảng trắng) để so khớp nhãn / trạng thái ổn định. */
export function chuanHoaChu(s: string): string {
  return String(s ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Lấy tên file cuối cùng từ đường dẫn Windows / POSIX. */
export function tenFileTuDuongDan(filePath: string): string {
  const s = String(filePath ?? '').trim();
  const idx = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
  return idx >= 0 ? s.slice(idx + 1) : s;
}

/**
 * Phân loại trạng thái 1 dòng trong bảng file đã upload:
 * `'processing'` | `'partial'` | `'failed'` | `'success'` | `'unknown'`.
 * Kiểm tra `processing`, `partial`, `failed` TRƯỚC `success` vì
 * "Thành công một phần" / "Không thành công" đều chứa "Thành công".
 */
export function phanLoaiTrangThaiUpload(statusText: string, hasSpinner = false): UploadStatus {
  const norm = chuanHoaChu(statusText);
  if (
    /dang xu ly|dang tai|dang nhap|dang cho|dang kiem tra|processing|uploading|pending|in progress|validating|queued/.test(
      norm
    )
  ) {
    return 'processing';
  }
  if (/thanh cong mot phan|thanh cong 1 phan|mot phan thanh cong|partially|partial/.test(norm)) {
    return 'partial';
  }
  if (/khong thanh cong|that bai|bi loi|\bloi\b|failed|fail|error/.test(norm)) {
    return 'failed';
  }
  if (/thanh cong|hoan tat|success|completed/.test(norm)) {
    return 'success';
  }
  if (hasSpinner === true) return 'processing';
  return 'unknown';
}

/** Trạng thái đã kết thúc xử lý (nhả slot để upload file tiếp theo). */
export function laTrangThaiXong(status: string): boolean {
  return status === 'success' || status === 'partial' || status === 'failed';
}

/** Toast/cảnh báo của Shopee có phải báo đầy 5 file đang xử lý (tạm chờ, KHÔNG đánh lỗi file) không. */
export function laLoiDaySlot(text: string): boolean {
  const norm = chuanHoaChu(text);
  return /(toi da|qua|vuot).*(5|nam).*(tap tin|file|xu ly)|(5|nam).*(tap tin|file).*(dang xu ly|cung luc)|too many.*(processing|uploading)|max.*5/.test(
    norm
  );
}

/** Nhãn tiếng Việt ngắn cho từng trạng thái kết thúc. */
export function nhanTrangThai(status: string): string {
  switch (status) {
    case 'success':
      return 'Thành công';
    case 'partial':
      return 'Thành công 1 phần';
    case 'failed':
      return 'Thất bại';
    case 'processing':
      return 'Đang xử lý';
    default:
      return 'Chờ cập nhật';
  }
}

/** Câu tóm tắt cuối shop từ danh sách kết quả từng file. */
export function tomTatUploadSp(tongFile: number, ketQua: UploadFileOutcome[]): string {
  const tc = ketQua.filter((x) => x.status === 'success').length;
  const mp = ketQua.filter((x) => x.status === 'partial').length;
  const tb = ketQua.filter((x) => x.status === 'failed');
  const phan: string[] = [];
  if (tc > 0) phan.push(`${tc} thành công`);
  if (mp > 0) phan.push(`${mp} thành công 1 phần`);
  if (tb.length > 0) phan.push(`${tb.length} thất bại`);
  const chiTiet = phan.length > 0 ? ` (${phan.join(', ')})` : '';
  if (tb.length === 0) {
    return cat(`Upload xong ${ketQua.length}/${tongFile} file${chiTiet}.`);
  }
  const loiDau = tb
    .slice(0, 3)
    .map((x) => `${x.baseName}${x.reason ? `: ${x.reason}` : ''}`)
    .join('; ');
  const them = tb.length > 3 ? `; … (+${tb.length - 3})` : '';
  return cat(`Upload ${ketQua.length}/${tongFile} file${chiTiet} — lỗi: ${loiDau}${them}.`);
}

/** Đếm số dòng trùng tên file + chữ ký dòng trên cùng (trước khi upload file đó). */
export function chupMocFileTrongBang(
  rows: UploadTableRow[],
  baseName: string
): { prevCount: number; prevTopSig: string | null } {
  const target = String(baseName || '').toLowerCase();
  const matching = rows.filter((r) => {
    const fn = String(r.fileName || '').trim().toLowerCase();
    return Boolean(fn && (fn === target || fn.includes(target)));
  });
  return {
    prevCount: matching.length,
    prevTopSig: matching.length > 0 ? matching[0].sig : null
  };
}

/**
 * Tìm dòng MỚI nhất trong bảng ứng với `item` vừa upload (so với số dòng & chữ ký dòng đầu tiên trước khi upload).
 */
export function khopDongMoiChoFile(
  rows: UploadTableRow[],
  item: UploadInFlightItem,
  usedIndices: Set<number> = new Set()
): { row: UploadTableRow; index: number } | null {
  const target = item.baseName.toLowerCase();
  const matching: Array<{ row: UploadTableRow; index: number }> = [];
  for (let i = 0; i < rows.length; i++) {
    if (usedIndices.has(i)) continue;
    const fn = String(rows[i].fileName || '').trim().toLowerCase();
    if (!fn) continue;
    if (fn === target || fn.includes(target)) {
      matching.push({ row: rows[i], index: i });
    }
  }
  if (matching.length === 0) return null;
  if (matching.length > item.prevCount) return matching[0];
  if (item.prevTopSig !== null && matching[0].row.sig !== item.prevTopSig) return matching[0];
  if (item.seenInTable) {
    const bySig = item.matchedSig ? matching.find((m) => m.row.sig === item.matchedSig) : null;
    return bySig ?? matching[0];
  }
  return null;
}

export function createIdleAutoUploadStatus(): PmAutoUploadRunStatusDto {
  return {
    ok: true,
    message: 'Sẵn sàng',
    running: false,
    runId: null,
    profileId: null,
    categoryName: '',
    currentShopIndex: 0,
    totalShops: 0,
    phaseText: 'Sẵn sàng',
    needsHuman: false,
    completedShops: 0,
    skippedShops: 0,
    failedShops: 0,
    shops: [],
    summaryText: ''
  };
}

class FlowAbortError extends Error {
  readonly isAbort = true;
  constructor(message = 'Đã dừng bởi người dùng') {
    super(message);
    this.name = 'AbortError';
  }
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: unknown; isAbort?: unknown };
  return e.name === 'AbortError' || e.isAbort === true;
}

export function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onAbort?: () => void
): Promise<T> {
  if (signal?.aborted) {
    onAbort?.();
    void promise.catch(() => undefined);
    return Promise.reject(new FlowAbortError());
  }
  if (!signal) {
    return promise;
  }
  let onAbortListener: (() => void) | null = null;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbortListener = () => {
      onAbort?.();
      reject(new FlowAbortError());
    };
    signal.addEventListener('abort', onAbortListener, { once: true });
  });
  void promise.catch(() => undefined);
  return Promise.race([promise, abortPromise]).finally(() => {
    if (onAbortListener) {
      signal.removeEventListener('abort', onAbortListener);
      onAbortListener = null;
    }
  });
}

function defaultSleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function formatHumanAlertMessage(alert: 'verify' | 'login'): string {
  return alert === 'verify'
    ? 'Shopee hiện trang xác minh/captcha (/verify) — đã tạm dừng và giữ nguyên tab shop.'
    : 'Tab shop bị đưa ra trang đăng nhập — hãy đăng nhập trực tiếp rồi chạy lại.';
}

function sanitizeFilename(name: string, fallback = 'template.xlsx'): string {
  const cleaned = String(name ?? '').trim().replace(/[\\/:*?"<>|]+/g, '_') || fallback;
  return /\.xlsx$/i.test(cleaned) ? cleaned : `${cleaned}.xlsx`;
}

// ═════════════ ORCHESTRATOR THUẦN (test được không cần Electron) ═════════════

export interface AutoUploadPipelineIo {
  openShop: (target: PmAutoUploadShopTargetInput) => Promise<FlowActionResult>;
  downloadTemplate: (ctx: {
    target: PmAutoUploadShopTargetInput;
    tabId: string;
    categoryName: string;
    signal?: AbortSignal;
    onStep: (text: string) => void;
  }) => Promise<{ ok: boolean; filePath?: string; needsHuman?: boolean; message: string }>;
  uploadFiles: (ctx: {
    target: PmAutoUploadShopTargetInput;
    tabId: string;
    files: string[];
    signal?: AbortSignal;
    onStep: (text: string) => void;
  }) => Promise<{
    ok: boolean;
    uploadedFiles: number;
    failedFiles?: number;
    partialFiles?: number;
    needsHuman?: boolean;
    message: string;
  }>;
  publishDrafts: (ctx: {
    target: PmAutoUploadShopTargetInput;
    tabId: string;
    shopId: number | null;
    signal?: AbortSignal;
    onStep: (text: string) => void;
  }) => Promise<{
    ok: boolean;
    clicks?: number;
    removed?: number;
    needsHuman?: boolean;
    message: string;
  }>;
  syncShop: (ctx: {
    target: PmAutoUploadShopTargetInput;
    tabId: string;
    pushToHub: boolean;
    signal?: AbortSignal;
    onStep: (text: string) => void;
  }) => Promise<{
    ok: boolean;
    shopId?: number | null;
    shopName?: string | null;
    needsHuman?: boolean;
    message: string;
  }>;
  readShopId?: (ctx: {
    target: PmAutoUploadShopTargetInput;
    tabId: string;
    signal?: AbortSignal;
  }) => Promise<number | null>;
  closeOrReturnShop: (ctx: {
    target: PmAutoUploadShopTargetInput;
    tabId: string;
    sameTab: boolean;
    keepForHuman: boolean;
    signal?: AbortSignal;
  }) => Promise<void>;
}

export interface AutoUploadPipelineSidecar {
  prepare: (input: PmAutoUploadPrepareInput) => Promise<PmAutoUploadPrepareResultDto>;
  exportShop: (input: PmAutoUploadExportShopInput) => Promise<PmAutoUploadExportShopResultDto>;
  cancelSession: (sessionId?: string | null) => Promise<{ cancelled: boolean }>;
  markExported: (discoveredShopId: number, exported: boolean) => Promise<{ saved: boolean }>;
  saveCategory?: (categoryName: string) => Promise<void>;
}

export interface ExecuteAutoUploadPipelineDeps {
  input: PmAutoUploadRunInput;
  io: AutoUploadPipelineIo;
  sidecar: AutoUploadPipelineSidecar;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  signal?: AbortSignal;
  runId?: string;
  onStatusChange?: (status: PmAutoUploadRunStatusDto) => void;
  onLog?: (level: LogLevel, source: string, message: string) => void;
}

function buildPipelineSummary(headline: string, shops: PmAutoUploadShopProgressDto[]): string {
  const lines = [headline];
  for (const s of shops) {
    const icon =
      s.status === 'done'
        ? '✓'
        : s.status === 'skipped'
          ? '○'
          : s.status === 'failed'
            ? '✗'
            : '·';
    lines.push(`${icon} ${s.label} [${s.sheet || '-'}]: ${s.summary || s.stepLabel || s.status}`);
  }
  return lines.join('\n');
}

function cloneStatus(status: PmAutoUploadRunStatusDto): PmAutoUploadRunStatusDto {
  return {
    ...status,
    shops: status.shops.map((s) => ({ ...s }))
  };
}

export async function executeAutoUploadPipeline(
  deps: ExecuteAutoUploadPipelineDeps
): Promise<PmAutoUploadRunStatusDto> {
  const {
    input,
    io,
    sidecar,
    sleep = defaultSleepAbortable,
    random = Math.random,
    signal,
    runId = randomUUID(),
    onStatusChange,
    onLog
  } = deps;

  const categoryName = (input.categoryName ?? '').trim();
  const workbookPath = (input.workbookPath ?? '').trim();
  const resolvedTargets: PmAutoUploadShopTargetInput[] = input.targets.map((t) => ({
    ...t,
    sheet:
      input.sheetMode === 'single'
        ? (input.sharedSheet ?? '').trim() || (t.sheet ?? '').trim()
        : (t.sheet ?? '').trim()
  }));

  const status: PmAutoUploadRunStatusDto = {
    ok: false,
    message: 'Đang khởi tạo...',
    running: true,
    runId,
    profileId: input.profileId,
    categoryName,
    currentShopIndex: 0,
    totalShops: resolvedTargets.length,
    phaseText: 'Đang chuẩn bị phiên Auto Upload...',
    needsHuman: false,
    completedShops: 0,
    skippedShops: 0,
    failedShops: 0,
    shops: resolvedTargets.map((t) => ({
      profileId: t.profileId,
      profileName: t.profileName,
      discoveredShopId: t.discoveredShopId,
      rowKey: t.rowKey,
      label: t.label,
      sheet: t.sheet,
      status: 'pending',
      stepLabel: 'Chờ',
      exportedFiles: 0,
      uploadedFiles: 0,
      summary: ''
    })),
    summaryText: ''
  };

  const emit = () => {
    onStatusChange?.(cloneStatus(status));
  };

  const finish = (
    ok: boolean,
    headline: string,
    extra: { needsHuman?: boolean } = {}
  ): PmAutoUploadRunStatusDto => {
    status.ok = ok;
    status.running = false;
    status.needsHuman = Boolean(extra.needsHuman);
    status.phaseText = headline;
    status.message = headline;
    status.summaryText = buildPipelineSummary(headline, status.shops);
    emit();
    return cloneStatus(status);
  };

  if (resolvedTargets.length === 0) {
    return finish(false, 'Chưa chọn shop nào để Auto Upload.');
  }
  if (!workbookPath) {
    return finish(false, 'Chưa chọn file Excel nguồn (.xlsx).');
  }
  if (!categoryName) {
    return finish(false, 'Chưa chọn danh mục cấp 1 Shopee để tải bản mẫu.');
  }

  const distinctSheets = [...new Set(resolvedTargets.map((t) => t.sheet.trim()).filter(Boolean))];
  if (distinctSheets.length === 0) {
    return finish(false, 'Không có sheet nào hợp lệ cho các shop đã chọn.');
  }

  emit();

  if (sidecar.saveCategory) {
    try {
      await sidecar.saveCategory(categoryName);
    } catch (err) {
      onLog?.(
        'warn',
        'auto-upload',
        `Không lưu được danh mục mặc định "${categoryName}": ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  let sessionId: string | null = null;
  try {
    status.phaseText = `Đang đọc file Excel nguồn (${distinctSheets.length} sheet)...`;
    emit();
    onLog?.(
      'info',
      'auto-upload',
      `Chuẩn bị phiên Auto Upload cho ${resolvedTargets.length} shop (${distinctSheets.length} sheet, danh mục "${categoryName}").`
    );

    let prep: PmAutoUploadPrepareResultDto;
    try {
      prep = await raceWithAbort(
        sidecar.prepare({
          workbookPath,
          sheets: distinctSheets,
          fromRow: input.fromRow,
          toRow: input.toRow,
          allowDuplicateLinks: input.allowDuplicateLinks
        }),
        signal,
        () => {
          void sidecar.cancelSession(sessionId ?? undefined).catch(() => undefined);
        }
      );
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) {
        return finish(false, 'Đã dừng Auto Upload khi đang đọc file Excel nguồn.');
      }
      throw err;
    }
    sessionId = prep.sessionId;
    if (signal?.aborted) {
      return finish(false, 'Đã dừng Auto Upload.');
    }

    const restMin = Math.max(0, Math.round(input.restMinSeconds ?? DEFAULT_REST_MIN_SECONDS));
    const restMax = Math.max(restMin, Math.round(input.restMaxSeconds ?? DEFAULT_REST_MAX_SECONDS));

    for (let i = 0; i < resolvedTargets.length; i++) {
      if (signal?.aborted) {
        return finish(
          false,
          `Đã dừng Auto Upload sau ${status.completedShops} xong / ${status.skippedShops} bỏ qua / ${status.failedShops} lỗi.`
        );
      }

      const target = resolvedTargets[i];
      const shopProg = status.shops[i];
      status.currentShopIndex = i + 1;
      shopProg.status = 'running';
      shopProg.stepLabel = 'Mở shop';
      status.phaseText = `[${i + 1}/${resolvedTargets.length}] Đang mở shop ${target.label}...`;
      emit();
      onLog?.('info', 'auto-upload', status.phaseText);

      if (!target.sheet) {
        shopProg.status = 'failed';
        shopProg.stepLabel = 'Lỗi';
        shopProg.summary = 'Shop chưa khớp sheet nào trong file Excel nguồn.';
        status.failedShops++;
        emit();
        onLog?.('warn', 'auto-upload', `[${target.label}] ${shopProg.summary}`);
        continue;
      }

      const opened = await io.openShop(target);
      if (signal?.aborted && !opened.needsHuman) {
        shopProg.status = 'failed';
        shopProg.stepLabel = 'Đã dừng';
        shopProg.summary = 'Đã dừng bởi người dùng.';
        return finish(
          false,
          `Đã dừng Auto Upload sau ${status.completedShops} xong / ${status.skippedShops} bỏ qua / ${status.failedShops} lỗi.`
        );
      }
      if (!opened.ok || !opened.tabId) {
        shopProg.status = 'failed';
        shopProg.stepLabel = opened.needsHuman ? 'Cần thao tác' : 'Lỗi';
        shopProg.summary = opened.message;
        status.failedShops++;
        if (opened.needsHuman) {
          onLog?.('warn', 'auto-upload', `[${target.label}] ${opened.message}`);
          return finish(false, opened.message, { needsHuman: true });
        }
        onLog?.('error', 'auto-upload', `[${target.label}] Không mở được shop: ${opened.message}`);
        emit();
        continue;
      }

      const tabId = opened.tabId;
      const sameTab = opened.sameTab === true;
      let verifiedShopeeShopId = opened.shopId ?? null;
      let keepForHuman = false;
      let shouldRestAfterShop = false;

      try {
        if (verifiedShopeeShopId === null && io.readShopId) {
          verifiedShopeeShopId = await io.readShopId({ target, tabId, signal }).catch(() => null);
        }
        // Step 1/4: Tải bản mẫu nâng cao
        shopProg.stepLabel = '1/4 Tải bản mẫu';
        status.phaseText = `[${i + 1}/${resolvedTargets.length}] ${target.label}: 1/4 Đang tải bản mẫu "${categoryName}"...`;
        emit();
        const dlRes = await io.downloadTemplate({
          target,
          tabId,
          categoryName,
          signal,
          onStep: (text) => {
            status.phaseText = `[${i + 1}/${resolvedTargets.length}] ${target.label}: ${text}`;
            emit();
          }
        });
        if (signal?.aborted && !dlRes.needsHuman) {
          shopProg.status = 'failed';
          shopProg.stepLabel = 'Đã dừng';
          shopProg.summary = 'Đã dừng bởi người dùng.';
          return finish(
            false,
            `Đã dừng Auto Upload sau ${status.completedShops} xong / ${status.skippedShops} bỏ qua / ${status.failedShops} lỗi.`
          );
        }
        if (dlRes.needsHuman) {
          keepForHuman = true;
          shopProg.status = 'failed';
          shopProg.stepLabel = 'Cần thao tác';
          shopProg.summary = dlRes.message;
          status.failedShops++;
          onLog?.('warn', 'auto-upload', `[${target.label}] ${dlRes.message}`);
          return finish(false, dlRes.message, { needsHuman: true });
        }
        if (!dlRes.ok || !dlRes.filePath) {
          shopProg.status = 'failed';
          shopProg.stepLabel = 'Lỗi (1/4)';
          shopProg.summary = dlRes.message;
          status.failedShops++;
          onLog?.('error', 'auto-upload', `[${target.label}] Tải bản mẫu thất bại: ${dlRes.message}`);
          emit();
          continue;
        }

        // Step 2/4: Sidecar xuất file upload cho shop
        if (signal?.aborted) {
          shopProg.status = 'failed';
          shopProg.stepLabel = 'Đã dừng';
          shopProg.summary = 'Đã dừng bởi người dùng.';
          return finish(
            false,
            `Đã dừng Auto Upload sau ${status.completedShops} xong / ${status.skippedShops} bỏ qua / ${status.failedShops} lỗi.`
          );
        }
        shopProg.stepLabel = '2/4 Xuất Excel';
        status.phaseText = `[${i + 1}/${resolvedTargets.length}] ${target.label}: 2/4 Đang xuất file Excel upload...`;
        emit();

        let expRes: PmAutoUploadExportShopResultDto;
        try {
          expRes = await raceWithAbort(
            sidecar.exportShop({
              sessionId,
              discoveredShopId: target.discoveredShopId,
              sheet: target.sheet,
              templatePath: dlRes.filePath,
              verifiedShopeeShopId,
              stockPerVariation: input.stockPerVariation,
              dropOutOfStock: input.dropOutOfStock,
              allowDuplicateLinks: input.allowDuplicateLinks
            }),
            signal,
            () => {
              void sidecar.cancelSession(sessionId ?? undefined).catch(() => undefined);
            }
          );
        } catch (err) {
          if (isAbortError(err) || signal?.aborted) {
            shopProg.status = 'failed';
            shopProg.stepLabel = 'Đã dừng';
            shopProg.summary = 'Đã dừng bởi người dùng.';
            return finish(
              false,
              `Đã dừng Auto Upload sau ${status.completedShops} xong / ${status.skippedShops} bỏ qua / ${status.failedShops} lỗi.`
            );
          }
          expRes = {
            ok: false,
            files: [],
            exportedItems: 0,
            nothingToUpload: false,
            summary: err instanceof Error ? err.message : String(err)
          };
        }
        if (signal?.aborted) {
          shopProg.status = 'failed';
          shopProg.stepLabel = 'Đã dừng';
          shopProg.summary = 'Đã dừng bởi người dùng.';
          return finish(
            false,
            `Đã dừng Auto Upload sau ${status.completedShops} xong / ${status.skippedShops} bỏ qua / ${status.failedShops} lỗi.`
          );
        }
        if (!expRes.ok) {
          shopProg.status = 'failed';
          shopProg.stepLabel = 'Lỗi (2/4)';
          shopProg.summary = expRes.summary || 'Xuất file upload thất bại.';
          status.failedShops++;
          onLog?.('error', 'auto-upload', `[${target.label}] Xuất file thất bại: ${shopProg.summary}`);
          emit();
          continue;
        }
        if (expRes.nothingToUpload || expRes.files.length === 0) {
          shopProg.status = 'skipped';
          shopProg.stepLabel = 'Bỏ qua';
          shopProg.exportedFiles = 0;
          shopProg.summary = expRes.summary || 'Không có sản phẩm mới cần upload.';
          status.skippedShops++;
          onLog?.('info', 'auto-upload', `[${target.label}] Bỏ qua: ${shopProg.summary}`);
          emit();
          continue;
        }
        shopProg.exportedFiles = expRes.files.length;

        // Step 3/4: Upload file .xlsx lên tab Đăng lên
        shopProg.stepLabel = '3/4 Upload file';
        status.phaseText = `[${i + 1}/${resolvedTargets.length}] ${target.label}: 3/4 Đang upload ${expRes.files.length} file...`;
        emit();
        const upRes = await io.uploadFiles({
          target,
          tabId,
          files: expRes.files,
          signal,
          onStep: (text) => {
            status.phaseText = `[${i + 1}/${resolvedTargets.length}] ${target.label}: ${text}`;
            emit();
          }
        });
        shopProg.uploadedFiles = upRes.uploadedFiles;
        if (signal?.aborted && !upRes.needsHuman) {
          shopProg.status = 'failed';
          shopProg.stepLabel = 'Đã dừng';
          shopProg.summary = 'Đã dừng bởi người dùng.';
          return finish(
            false,
            `Đã dừng Auto Upload sau ${status.completedShops} xong / ${status.skippedShops} bỏ qua / ${status.failedShops} lỗi.`
          );
        }
        if (upRes.needsHuman) {
          keepForHuman = true;
          shopProg.status = 'failed';
          shopProg.stepLabel = 'Cần thao tác';
          shopProg.summary = upRes.message;
          status.failedShops++;
          onLog?.('warn', 'auto-upload', `[${target.label}] ${upRes.message}`);
          return finish(false, upRes.message, { needsHuman: true });
        }
        if (!upRes.ok && upRes.uploadedFiles <= 0) {
          shopProg.status = 'failed';
          shopProg.stepLabel = 'Lỗi (3/4)';
          shopProg.summary = upRes.message;
          status.failedShops++;
          onLog?.('error', 'auto-upload', `[${target.label}] Upload thất bại: ${upRes.message}`);
          emit();
          continue;
        }

        if (upRes.ok) {
          try {
            await sidecar.markExported(target.discoveredShopId, true);
          } catch (err) {
            onLog?.(
              'warn',
              'auto-upload',
              `[${target.label}] Không đánh dấu được "Đã export xlsx": ${err instanceof Error ? err.message : String(err)}`
            );
          }
        } else {
          onLog?.(
            'warn',
            'auto-upload',
            `[${target.label}] Upload lỗi một phần nhưng đã lên ${upRes.uploadedFiles} file: ${upRes.message} — vẫn chạy bước 4 cho phần đã lên.`
          );
        }

        shouldRestAfterShop = true;
        const summaryParts: string[] = [upRes.message];
        let step4Ok = upRes.ok;

        // Step 4/4: Hiển thị bản nháp và/hoặc đồng bộ lại SP
        if (input.publishDraftsAfterUpload) {
          if (signal?.aborted) {
            shopProg.status = 'failed';
            shopProg.stepLabel = 'Đã dừng';
            shopProg.summary = summaryParts.join(' | ');
            return finish(
              false,
              `Đã dừng Auto Upload sau ${status.completedShops} xong / ${status.skippedShops} bỏ qua / ${status.failedShops} lỗi.`
            );
          }
          shopProg.stepLabel = '4/4 Hiển thị nháp';
          status.phaseText = `[${i + 1}/${resolvedTargets.length}] ${target.label}: 4/4 Đang hiển thị bản nháp...`;
          emit();
          const pubRes = await io.publishDrafts({
            target,
            tabId,
            shopId: verifiedShopeeShopId,
            signal,
            onStep: (text) => {
              status.phaseText = `[${i + 1}/${resolvedTargets.length}] ${target.label}: ${text}`;
              emit();
            }
          });
          shopProg.publishedDrafts = pubRes.removed ?? pubRes.clicks ?? 0;
          if (signal?.aborted && !pubRes.needsHuman) {
            shopProg.status = 'failed';
            shopProg.stepLabel = 'Đã dừng';
            shopProg.summary = [...summaryParts, 'Đã dừng khi hiển thị nháp'].join(' | ');
            return finish(
              false,
              `Đã dừng Auto Upload sau ${status.completedShops} xong / ${status.skippedShops} bỏ qua / ${status.failedShops} lỗi.`
            );
          }
          if (pubRes.needsHuman) {
            keepForHuman = true;
            shopProg.status = 'failed';
            shopProg.stepLabel = 'Cần thao tác';
            shopProg.summary = pubRes.message;
            status.failedShops++;
            onLog?.('warn', 'auto-upload', `[${target.label}] ${pubRes.message}`);
            return finish(false, pubRes.message, { needsHuman: true });
          }
          summaryParts.push(pubRes.message);
          if (!pubRes.ok) {
            step4Ok = false;
          }
        }

        if (input.syncAfterPublish) {
          if (signal?.aborted) {
            shopProg.status = 'failed';
            shopProg.stepLabel = 'Đã dừng';
            shopProg.summary = summaryParts.join(' | ');
            return finish(
              false,
              `Đã dừng Auto Upload sau ${status.completedShops} xong / ${status.skippedShops} bỏ qua / ${status.failedShops} lỗi.`
            );
          }
          shopProg.stepLabel = '4/4 Đồng bộ SP';
          status.phaseText = `[${i + 1}/${resolvedTargets.length}] ${target.label}: 4/4 Đang đồng bộ lại sản phẩm...`;
          emit();
          const syncRes = await io.syncShop({
            target,
            tabId,
            pushToHub: input.pushToHubAfterSync,
            signal,
            onStep: (text) => {
              status.phaseText = `[${i + 1}/${resolvedTargets.length}] ${target.label}: ${text}`;
              emit();
            }
          });
          if (signal?.aborted && !syncRes.needsHuman) {
            shopProg.status = 'failed';
            shopProg.stepLabel = 'Đã dừng';
            shopProg.summary = [...summaryParts, 'Đã dừng khi đồng bộ SP'].join(' | ');
            return finish(
              false,
              `Đã dừng Auto Upload sau ${status.completedShops} xong / ${status.skippedShops} bỏ qua / ${status.failedShops} lỗi.`
            );
          }
          if (syncRes.needsHuman) {
            keepForHuman = true;
            shopProg.status = 'failed';
            shopProg.stepLabel = 'Cần thao tác';
            shopProg.summary = syncRes.message;
            status.failedShops++;
            onLog?.('warn', 'auto-upload', `[${target.label}] ${syncRes.message}`);
            return finish(false, syncRes.message, { needsHuman: true });
          }
          summaryParts.push(syncRes.message);
          if (!syncRes.ok) {
            step4Ok = false;
          }
        }

        shopProg.summary = summaryParts.join(' | ');
        if (step4Ok) {
          shopProg.status = 'done';
          shopProg.stepLabel = 'Xong';
          status.completedShops++;
          onLog?.('success', 'auto-upload', `[${target.label}] Hoàn tất: ${shopProg.summary}`);
        } else {
          shopProg.status = 'failed';
          shopProg.stepLabel = !upRes.ok ? 'Lỗi (3/4, một phần)' : 'Lỗi (4/4)';
          status.failedShops++;
          onLog?.(
            'warn',
            'auto-upload',
            !upRes.ok
              ? `[${target.label}] Upload lỗi một phần sau khi chạy bước 4: ${shopProg.summary}`
              : `[${target.label}] Hoàn tất có lỗi bước 4: ${shopProg.summary}`
          );
        }
        emit();
      } finally {
        await io
          .closeOrReturnShop({ target, tabId, sameTab, keepForHuman, signal })
          .catch(() => undefined);
      }

      if (shouldRestAfterShop && i < resolvedTargets.length - 1 && !signal?.aborted) {
        const rawRand = Math.min(1, Math.max(0, Number(random()) || 0));
        const restSeconds = Math.round(restMin + rawRand * (restMax - restMin));
        if (restSeconds > 0) {
          const nextLabel = resolvedTargets[i + 1].label;
          onLog?.(
            'info',
            'auto-upload',
            `Nghỉ ${restSeconds}s trước khi sang shop ${i + 2}/${resolvedTargets.length} (${nextLabel}).`
          );
          for (let remain = restSeconds; remain > 0; remain--) {
            if (signal?.aborted) {
              return finish(
                false,
                `Đã dừng Auto Upload khi đang nghỉ (${status.completedShops} xong / ${status.skippedShops} bỏ qua / ${status.failedShops} lỗi).`
              );
            }
            status.phaseText = `Nghỉ ${remain}s trước khi sang shop ${i + 2}/${resolvedTargets.length} (${nextLabel})...`;
            emit();
            await sleep(1_000, signal);
          }
        }
      }
    }

    if (signal?.aborted) {
      return finish(
        false,
        `Đã dừng Auto Upload (${status.completedShops} xong / ${status.skippedShops} bỏ qua / ${status.failedShops} lỗi).`
      );
    }

    const headline = `Hoàn tất Auto Upload ${resolvedTargets.length} shop: ${status.completedShops} xong, ${status.skippedShops} bỏ qua, ${status.failedShops} lỗi.`;
    return finish(status.failedShops === 0, headline);
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) {
      return finish(
        false,
        `Đã dừng Auto Upload sau ${status.completedShops} xong / ${status.skippedShops} bỏ qua / ${status.failedShops} lỗi.`
      );
    }
    const msg = `Lỗi Auto Upload: ${err instanceof Error ? err.message : String(err)}`;
    onLog?.('error', 'auto-upload', msg);
    return finish(false, msg);
  } finally {
    if (sessionId) {
      await sidecar.cancelSession(sessionId).catch(() => undefined);
    }
  }
}

// ═════════════ KỊCH BẢN DOM TỰ CHỨA (KHÔNG DÙNG fn.toString()) ═════════════

const SCRIPT_CHON_BAN_MAU_NANG_CAO = `(() => {
  const norm = (s) => String(s || "").normalize("NFD").replace(/[\\u0300-\\u036f]/g, "").replace(/đ/g, "d").replace(/Đ/g, "d").toLowerCase().replace(/\\s+/g, " ").trim();
  const root = document.querySelector("#left-box") || document;
  let input = root.querySelector("input.eds-radio__input[value='comprehension']")
    || document.querySelector("input[type='radio'][value='comprehension']");
  let label = input ? input.closest("label.eds-radio, label") : null;
  if (!label) {
    const labels = Array.from(root.querySelectorAll("label.eds-radio, label"));
    label = labels.find((el) => /ban mau nang cao|advanced template/.test(norm(el.textContent))) || null;
    if (label && !input) input = label.querySelector("input[type='radio']");
  }
  const target = label || input;
  if (!target) return { found: false, checked: false, clicked: false, rect: null };
  const isChecked = () => Boolean((input && input.checked) || (label && label.classList && label.classList.contains("checked")));
  let clicked = false;
  if (!isChecked()) {
    try { target.scrollIntoView({ block: "center", inline: "center" }); } catch (_) {}
    try { target.click(); clicked = true; } catch (_) {}
    if (!isChecked() && input && input !== target) {
      try { input.click(); clicked = true; } catch (_) {}
    }
  }
  const r = target.getBoundingClientRect ? target.getBoundingClientRect() : null;
  return {
    found: true,
    checked: isChecked(),
    clicked,
    rect: r && r.width > 0 && r.height > 0 ? { left: r.left, top: r.top, width: r.width, height: r.height } : null
  };
})()`;

function buildScriptChonDanhMucCap1(categoryName: string): string {
  return `(() => {
    const categoryName = ${JSON.stringify(categoryName)};
    const norm = (s) => String(s || "").normalize("NFD").replace(/[\\u0300-\\u036f]/g, "").replace(/đ/g, "d").replace(/Đ/g, "d").toLowerCase().replace(/\\s+/g, " ").trim();
    const targetNorm = norm(categoryName);
    const items = Array.from(document.querySelectorAll(".category-scroll ul li.category-item, .category-scroll li.category-item, .category-scroll li"));
    if (items.length === 0) return { listReady: false, found: false, selected: false, prohibited: false, count: 0, rect: null };

    const samples = [];
    let matchEl = null;
    let matchName = "";
    let prohibited = false;

    for (const li of items) {
      const p = li.querySelector("p.text-overflow") || li.querySelector("p");
      const rawName = (p ? p.textContent : li.textContent || "").replace(/\\s+/g, " ").trim();
      if (samples.length < 8 && rawName) samples.push(rawName);
      const n = norm(rawName);
      if (!n) continue;
      if (n === targetNorm) {
        matchEl = li;
        matchName = rawName;
        prohibited = Boolean(li.querySelector(".prohibited-tag, .invalid")) || /khong ho tro/.test(norm(li.textContent));
        break;
      }
    }

    if (!matchEl) {
      return { listReady: true, found: false, selected: false, prohibited: false, count: items.length, samples, rect: null };
    }
    if (prohibited) {
      return { listReady: true, found: true, selected: false, prohibited: true, matchedText: matchName, count: items.length, rect: null };
    }

    const isSelected = () => Boolean(matchEl.classList && matchEl.classList.contains("selected"));
    let clicked = false;
    if (!isSelected()) {
      try { matchEl.scrollIntoView({ block: "center", inline: "center" }); } catch (_) {}
      try { matchEl.click(); clicked = true; } catch (_) {}
      const p = matchEl.querySelector("p");
      if (!isSelected() && p) {
        try { p.click(); clicked = true; } catch (_) {}
      }
    }
    const r = matchEl.getBoundingClientRect ? matchEl.getBoundingClientRect() : null;
    return {
      listReady: true,
      found: true,
      selected: isSelected(),
      prohibited: false,
      clicked,
      matchedText: matchName,
      count: items.length,
      rect: r && r.width > 0 && r.height > 0 ? { left: r.left, top: r.top, width: r.width, height: r.height } : null
    };
  })()`;
}

const SCRIPT_GAN_BAT_TAI_XLSX = `(() => {
  window.__pmXlsx = null;
  window.__pmXlsxDang = false;
  if (window.__pmBatXlsx) return { installed: true };
  window.__pmGiuBlob = new Set();
  const gocPicker = typeof window.showSaveFilePicker === "function" ? window.showSaveFilePicker.bind(window) : null;
  const laMau = (opts) => {
    const name = String((opts && opts.suggestedName) || "");
    if (/\\.xlsx$/i.test(name)) return true;
    const types = (opts && opts.types) || [];
    return types.some((t) => {
      const accept = (t && t.accept) || {};
      return Object.keys(accept).some((k) => /sheet|excel|spreadsheet/i.test(k)
        || (Array.isArray(accept[k]) && accept[k].some((e) => String(e).toLowerCase() === ".xlsx")));
    });
  };
  const thayPicker = function (opts) {
    if (!laMau(opts)) return gocPicker ? gocPicker(opts) : Promise.reject(new DOMException("aborted", "AbortError"));
    const name = String((opts && opts.suggestedName) || "template.xlsx");
    const pieces = [];
    let pos = 0;
    const nhan = async (data) => {
      let chunk = data;
      let at = pos;
      if (data && typeof data === "object" && typeof data.type === "string" && data.type === "write") {
        chunk = data.data;
        at = data.position != null ? data.position : pos;
      }
      const buf = chunk instanceof ArrayBuffer ? chunk
        : (ArrayBuffer.isView(chunk) ? chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength)
          : (typeof Blob !== "undefined" && chunk instanceof Blob ? await chunk.arrayBuffer() : new ArrayBuffer(0)));
      pieces.push({ at, buf });
      pos = at + buf.byteLength;
    };
    const writable = {
      write: (data) => nhan(data),
      seek: (p) => { pos = p || 0; return Promise.resolve(); },
      truncate: () => Promise.resolve(),
      close: async () => {
        let n = 0;
        for (const p of pieces) n = Math.max(n, p.at + p.buf.byteLength);
        const out = new Uint8Array(n);
        for (const p of pieces) out.set(new Uint8Array(p.buf), p.at);
        let s = "";
        for (let i = 0; i < out.length; i += 0x6000) {
          const slice = out.subarray(i, i + 0x6000);
          const arr = new Array(slice.length);
          for (let j = 0; j < slice.length; j++) arr[j] = slice[j];
          s += String.fromCharCode.apply(null, arr);
        }
        window.__pmXlsx = { name, b64: btoa(s) };
      },
      abort: () => Promise.resolve()
    };
    return Promise.resolve({
      kind: "file",
      name,
      createWritable: () => Promise.resolve(writable)
    });
  };
  try { window.showSaveFilePicker = thayPicker; } catch (_) {}
  try { Window.prototype.showSaveFilePicker = thayPicker; } catch (_) {}
  const gocRevoke = URL.revokeObjectURL.bind(URL);
  URL.revokeObjectURL = function (u) {
    if (window.__pmGiuBlob && window.__pmGiuBlob.has(String(u || ""))) return;
    return gocRevoke(u);
  };
  const raB64 = (buf) => {
    const u8 = new Uint8Array(buf);
    let s = "";
    const buoc = 0x8000;
    for (let i = 0; i < u8.length; i += buoc) {
      s += String.fromCharCode.apply(null, u8.subarray(i, i + buoc));
    }
    return btoa(s);
  };
  const laXlsx = (a) => {
    if (!a || String(a.tagName || "").toUpperCase() !== "A") return false;
    const name = String(a.getAttribute("download") || "");
    const href = String(a.href || "");
    return /\\.xlsx(\\?|$)/i.test(name) || /\\.xlsx(\\?|$)/i.test(href);
  };
  const bat = (a) => {
    const href = String(a.href || "");
    const name = String(a.getAttribute("download") || "template.xlsx").trim() || "template.xlsx";
    if (!href || window.__pmXlsxDang) return;
    window.__pmXlsxDang = true;
    if (href.startsWith("blob:")) window.__pmGiuBlob.add(href);
    fetch(href).then((r) => r.arrayBuffer()).then((buf) => {
      window.__pmXlsx = { name, b64: raB64(buf) };
    }).catch((e) => {
      window.__pmXlsx = { error: String((e && e.message) || e) };
    }).finally(() => {
      window.__pmXlsxDang = false;
      if (href.startsWith("blob:")) {
        window.__pmGiuBlob.delete(href);
        try { gocRevoke(href); } catch (_) {}
      }
    });
  };
  const gocClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (laXlsx(this)) { bat(this); return; }
    return gocClick.apply(this, arguments);
  };
  const gocDispatch = EventTarget.prototype.dispatchEvent;
  EventTarget.prototype.dispatchEvent = function (ev) {
    if (laXlsx(this) && ev && ev.type === "click") {
      try { ev.preventDefault(); } catch (_) {}
      bat(this);
      return true;
    }
    return gocDispatch.apply(this, arguments);
  };
  window.__pmBatXlsx = true;
  return { installed: true };
})()`;

const SCRIPT_LAY_XLSX_DA_BAT = `(() => {
  const x = window.__pmXlsx;
  if (!x) return null;
  if (x.b64 || x.error) window.__pmXlsx = null;
  return { name: x.name || "", b64: x.b64 || "", error: x.error || "" };
})()`;

function buildScriptBamTaiVeBanMau(doClick: boolean): string {
  return `(() => {
    const doClick = ${JSON.stringify(doClick)};
    const norm = (s) => String(s || "").normalize("NFD").replace(/[\\u0300-\\u036f]/g, "").replace(/đ/g, "d").replace(/Đ/g, "d").toLowerCase().replace(/\\s+/g, " ").trim();
    const root = document.querySelector("#left-box") || document;
    let btn = root.querySelector("button.download-btn") || document.querySelector("button.download-btn");
    if (!btn) {
      const btns = Array.from(root.querySelectorAll("button"));
      btn = btns.find((b) => /^tai ve$|download/.test(norm(b.textContent))) || null;
    }
    const toastNodes = Array.from(document.querySelectorAll(".eds-message--error, .eds-alert--error, .eds-toast--error, [class*='message--error'], [class*='alert-error']"));
    const errorToast = toastNodes.map((el) => (el.textContent || "").replace(/\\s+/g, " ").trim()).filter(Boolean).join(" | ") || null;

    if (!btn) return { found: false, disabled: false, loading: false, clicked: false, rect: null, errorToast };
    const loading = Boolean(btn.classList && (btn.classList.contains("eds-button--loading") || btn.querySelector(".eds-loading, [class*='loading'], [class*='spinner']")));
    const disabled = Boolean(btn.disabled || (btn.classList && btn.classList.contains("eds-button--disabled")) || btn.getAttribute("aria-disabled") === "true" || loading);
    let clicked = false;
    if (doClick && !disabled) {
      try { btn.scrollIntoView({ block: "center", inline: "center" }); } catch (_) {}
      try { btn.click(); clicked = true; } catch (_) {}
    }
    const r = btn.getBoundingClientRect ? btn.getBoundingClientRect() : null;
    return {
      found: true,
      disabled,
      loading,
      clicked,
      rect: r && r.width > 0 && r.height > 0 ? { left: r.left, top: r.top, width: r.width, height: r.height } : null,
      errorToast
    };
  })()`;
}

const SCRIPT_BAM_TAB_DANG_LEN = `(() => {
  const norm = (s) => String(s || "").normalize("NFD").replace(/[\\u0300-\\u036f]/g, "").replace(/đ/g, "d").replace(/Đ/g, "d").toLowerCase().replace(/\\s+/g, " ").trim();
  const tabs = Array.from(document.querySelectorAll(".eds-tabs__nav-tab, [role='tab']"));
  const target = tabs.find((el) => {
    const t = norm(el.textContent);
    return t === "dang len" || t === "upload" || t === "tai len";
  });
  if (!target) return { found: false, active: false, clicked: false, rect: null };
  const active = target.classList.contains("active") || target.getAttribute("aria-selected") === "true";
  let clicked = false;
  if (!active) {
    try { target.scrollIntoView({ block: "center", inline: "center" }); } catch (_) {}
    try { target.click(); clicked = true; } catch (_) {}
  }
  const r = target.getBoundingClientRect ? target.getBoundingClientRect() : null;
  return {
    found: true,
    active: active || target.classList.contains("active"),
    clicked,
    rect: r ? { left: r.left, top: r.top, width: r.width, height: r.height } : null
  };
})()`;

const SCRIPT_CHUAN_BI_CHON_FILE = `(() => {
  const norm = (s) => String(s || "").normalize("NFD").replace(/[\\u0300-\\u036f]/g, "").replace(/đ/g, "d").replace(/Đ/g, "d").toLowerCase().replace(/\\s+/g, " ").trim();
  const input = document.querySelector("input.eds-upload__input[type='file']")
    || document.querySelector(".eds-file-uploader input[type='file']")
    || document.querySelector("input[type='file']");
  if (!input) return { hasInput: false, disabled: false, btnRect: null };
  try { if (input.value) input.value = ""; } catch (_) {}

  const root = input.closest(".eds-upload, .eds-file-uploader") || document;
  const buttons = Array.from(root.querySelectorAll("button"));
  const btn = buttons.find((b) => /chon tap tin|select file|chon file/.test(norm(b.textContent))) || buttons[0] || null;
  const disabled = Boolean(
    input.disabled
    || (btn && (btn.disabled || btn.classList.contains("eds-button--disabled") || btn.getAttribute("aria-disabled") === "true"))
    || root.classList?.contains("eds-upload--disabled")
  );
  let btnRect = null;
  if (btn && !disabled) {
    try { btn.scrollIntoView({ block: "center", inline: "center" }); } catch (_) {}
    const r = btn.getBoundingClientRect ? btn.getBoundingClientRect() : null;
    if (r && r.width > 0 && r.height > 0) btnRect = { left: r.left, top: r.top, width: r.width, height: r.height };
  }
  return { hasInput: true, disabled, btnRect };
})()`;

const SCRIPT_DOC_BANG_UPLOAD = `(() => {
  const norm = (s) => String(s || "").normalize("NFD").replace(/[\\u0300-\\u036f]/g, "").replace(/đ/g, "d").replace(/Đ/g, "d").toLowerCase().replace(/\\s+/g, " ").trim();
  const tabs = Array.from(document.querySelectorAll(".eds-tabs__nav-tab, [role='tab']"));
  const uploadTab = tabs.find((el) => {
    const t = norm(el.textContent);
    return t === "dang len" || t === "upload" || t === "tai len";
  });
  const uploadTabActive = Boolean(uploadTab && (uploadTab.classList.contains("active") || uploadTab.getAttribute("aria-selected") === "true"));

  const input = document.querySelector("input.eds-upload__input[type='file']")
    || document.querySelector(".eds-file-uploader input[type='file']")
    || document.querySelector("input[type='file']");
  const uploadRoot = input ? (input.closest(".eds-upload, .eds-file-uploader") || input.parentElement) : null;
  const uploadBtn = uploadRoot ? uploadRoot.querySelector("button") : null;
  const uploadDisabled = Boolean(
    (input && input.disabled)
    || (uploadBtn && (uploadBtn.disabled || uploadBtn.classList.contains("eds-button--disabled") || uploadBtn.getAttribute("aria-disabled") === "true"))
    || (uploadRoot && uploadRoot.classList && uploadRoot.classList.contains("eds-upload--disabled"))
  );
  const uploadingInDragger = Boolean(
    uploadRoot && uploadRoot.querySelector(".eds-progress, [role='progressbar'], [class*='uploading'], [class*='loading']")
  );

  const toastNodes = Array.from(document.querySelectorAll(".eds-message--error, .eds-alert--error, .eds-toast--error, [class*='message--error'], [class*='alert-error']"));
  const errorToast = toastNodes
    .map((el) => (el.textContent || "").replace(/\\s+/g, " ").trim())
    .filter(Boolean)
    .join(" | ") || null;

  const rawRows = Array.from(document.querySelectorAll(
    ".eds-table__body tr, .eds-table tbody tr, table tbody tr, .eds-table__row, [class*='table-row'], [class*='table__row'], [role='row']"
  ));
  const seenEl = new Set();
  const withXlsx = [];
  for (const el of rawRows) {
    if (seenEl.has(el)) continue;
    const txt = (el.textContent || "").trim();
    if (!/\\.xlsx\\b/i.test(txt)) continue;
    seenEl.add(el);
    withXlsx.push(el);
  }
  const rowEls = withXlsx.filter((el) => !withXlsx.some((other) => other !== el && el.contains(other)));

  if (rowEls.length === 0) {
    const all = Array.from(document.querySelectorAll("div, li, tr"));
    for (const el of all) {
      if (el.children && el.children.length > 0) continue;
      const t = (el.textContent || "").trim();
      if (!/\\.xlsx\\b/i.test(t)) continue;
      let cur = el.parentElement;
      for (let d = 0; d < 5 && cur; d++) {
        const ct = (cur.textContent || "").trim();
        if (ct.length > t.length + 4 && ct.length < 600) {
          if (!seenEl.has(cur)) { seenEl.add(cur); rowEls.push(cur); }
          break;
        }
        cur = cur.parentElement;
      }
    }
  }

  const rows = [];
  for (let i = 0; i < rowEls.length; i++) {
    const row = rowEls[i];
    const cells = Array.from(row.querySelectorAll(":scope > td, :scope > [role='cell'], :scope > [class*='cell'], :scope > [class*='col'], :scope > div"))
      .map((c) => (c.textContent || "").replace(/\\s+/g, " ").trim())
      .filter(Boolean);
    let fileName = "";
    const otherCells = [];
    for (const c of cells) {
      if (!fileName && /\\.xlsx\\b/i.test(c)) {
        const m = c.match(/([^\\r\\n/\\\\]+\\.xlsx)\\b/i);
        fileName = m ? m[1].trim() : c;
      } else {
        otherCells.push(c);
      }
    }
    if (!fileName) {
      const full = (row.textContent || "").replace(/\\s+/g, " ").trim();
      const m = full.match(/([^\\s/\\\\]+\\.xlsx)\\b/i);
      fileName = m ? m[1].trim() : "";
      if (fileName) otherCells.push(full.replace(fileName, " ").trim());
    }
    if (!fileName) continue;
    const dateText = cells.length > 0 && cells[0] !== fileName ? cells[0] : "";
    const statusText = otherCells.join(" | ").split(fileName).join(" ").replace(/\\s+/g, " ").trim();
    const hasSpinner = Boolean(row.querySelector(".eds-loading, .eds-progress, [role='progressbar'], [class*='loading'], [class*='spinner']"));
    rows.push({
      index: i,
      dateText,
      fileName,
      statusText,
      hasSpinner,
      sig: dateText + "|" + fileName
    });
  }

  return {
    hasInput: Boolean(input),
    uploadTabActive,
    uploadDisabled,
    uploadingInDragger,
    errorToast,
    reloadMarker: (typeof window !== "undefined" && window.__pmReloadMarker) ? String(window.__pmReloadMarker) : null,
    rows
  };
})()`;

// ═════════════ ELECTRON WEBCONTENTS HELPERS ═════════════

interface DomRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface UploadPageSnapshot {
  hasInput: boolean;
  uploadTabActive: boolean;
  uploadDisabled: boolean;
  uploadingInDragger: boolean;
  errorToast: string | null;
  reloadMarker: string | null;
  rows: UploadTableRow[];
}

async function execWc<T>(wc: WebContents, script: string): Promise<T | null> {
  if (wc.isDestroyed()) return null;
  try {
    return (await wc.executeJavaScript(script, true)) as T;
  } catch {
    return null;
  }
}

function checkWcAlert(wc: WebContents): { needsHuman: true; message: string } | null {
  if (wc.isDestroyed()) {
    return null;
  }
  const alert = classifyShopeeTabAlert(wc.getURL());
  if (!alert) return null;
  return { needsHuman: true, message: formatHumanAlertMessage(alert) };
}

function isValidNonEmptyFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).size > 0;
  } catch {
    return false;
  }
}

export interface TemplateDownloadCandidate {
  targetWcId: number;
  sourceWcId?: number | null;
  isPopupFromTarget?: boolean;
  hasFrameOpenerMatch?: boolean;
  filename?: string | null;
  mimeType?: string | null;
  url?: string | null;
  urlChain?: string[] | null;
}

export function isMatchingTemplateDownloadCandidate(c: TemplateDownloadCandidate): boolean {
  const rawName = (c.filename ?? '').trim();
  const mime = (c.mimeType ?? '').trim();
  const urls = [c.url ?? '', ...(c.urlChain ?? [])].filter(Boolean);

  const isExcelLike =
    /\.xlsx$/i.test(rawName) ||
    /spreadsheet|excel|sheet/i.test(mime) ||
    urls.some((u) => /xlsx|mass|template/i.test(u));
  if (!isExcelLike) return false;

  const isShopeeMassTemplate =
    /^shopee_mass_upload_.*\.xlsx$/i.test(rawName) ||
    urls.some((u) => /\/mass_product\/download_template\b/i.test(u));

  if (c.sourceWcId != null && c.sourceWcId === c.targetWcId) return true;
  if (c.isPopupFromTarget || c.hasFrameOpenerMatch) return true;
  if (isShopeeMassTemplate) return true;
  return false;
}

/**
 * Tải "Bản mẫu nâng cao" theo danh mục cấp 1 Shopee về `destDir` trên tab Electron.
 * Chiến lược kép:
 *  1) Electron `wc.session` `will-download` (prependListener) bắt cả tab chính lẫn popup con được nhận nuôi và gọi `item.setSavePath(...)` (không hiện hộp Save As).
 *  2) Hook MAIN-world `__pmXlsx` (blob / `<a download>` / `showSaveFilePicker`).
 */
export async function downloadAdvancedTemplateOnTab(
  wc: WebContents,
  categoryName: string,
  destDir: string,
  signal?: AbortSignal,
  onStep?: (text: string) => void,
  opts?: {
    isRelatedWebContents?: (candidate: WebContents) => boolean;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  }
): Promise<{ ok: boolean; filePath?: string; needsHuman?: boolean; message: string }> {
  const trimmedCategory = (categoryName ?? '').trim();
  if (!trimmedCategory) {
    return { ok: false, message: 'Thiếu tên danh mục cấp 1 cần tải bản mẫu.' };
  }
  if (wc.isDestroyed()) {
    return { ok: false, message: 'Tab shop đã đóng trước khi tải bản mẫu.' };
  }

  const sleepFn = opts?.sleep ?? defaultSleepAbortable;
  mkdirSync(destDir, { recursive: true });

  let readyForDownload = false;
  let dlStarted = false;
  let dlDonePath: string | null = null;
  let dlError: string | null = null;
  let activeDlItem: DownloadItem | null = null;
  const childWcIds = new Set<number>();

  const onDidCreateWindow = (childWindow: unknown): void => {
    try {
      const childWc = (childWindow as { webContents?: { id?: number } } | null)?.webContents;
      if (childWc && typeof childWc.id === 'number') {
        childWcIds.add(childWc.id);
      }
    } catch {
      // ignore
    }
  };

  const onWillDownload = (
    _event: ElectronEvent,
    item: DownloadItem,
    sourceWc: WebContents | null | undefined
  ): void => {
    if (!readyForDownload || dlDonePath || activeDlItem) return;

    let hasFrameOpenerMatch = false;
    try {
      const srcOpener = (
        sourceWc as unknown as { opener?: { processId?: number; routingId?: number } | null } | null | undefined
      )?.opener;
      const targetMain = (
        wc as unknown as { mainFrame?: { processId?: number; routingId?: number } | null }
      ).mainFrame;
      if (srcOpener && targetMain) {
        hasFrameOpenerMatch =
          srcOpener === targetMain ||
          (srcOpener.processId != null &&
            targetMain.processId != null &&
            srcOpener.routingId != null &&
            targetMain.routingId != null &&
            srcOpener.processId === targetMain.processId &&
            srcOpener.routingId === targetMain.routingId);
      }
    } catch {
      hasFrameOpenerMatch = false;
    }

    const isPopupFromTarget = Boolean(
      sourceWc && (childWcIds.has(sourceWc.id) || opts?.isRelatedWebContents?.(sourceWc))
    );

    const matched = isMatchingTemplateDownloadCandidate({
      targetWcId: wc.id,
      sourceWcId: sourceWc?.id ?? null,
      isPopupFromTarget,
      hasFrameOpenerMatch,
      filename: item.getFilename(),
      mimeType: item.getMimeType(),
      url: item.getURL(),
      urlChain: typeof item.getURLChain === 'function' ? item.getURLChain() : []
    });
    if (!matched) return;

    const rawName = item.getFilename() || 'template.xlsx';
    const savePath = join(destDir, sanitizeFilename(rawName));
    activeDlItem = item;
    dlStarted = true;
    try {
      item.setSavePath(savePath);
    } catch (err) {
      dlError = `Không đặt được đường dẫn lưu bản mẫu: ${err instanceof Error ? err.message : String(err)}`;
      return;
    }
    item.on('updated', (_e, state) => {
      if (state === 'interrupted') {
        dlError = 'Tải bản mẫu bị gián đoạn.';
      }
    });
    item.once('done', (_e, state) => {
      activeDlItem = null;
      if (state === 'completed') {
        dlError = null;
        const actualPath = (typeof item.getSavePath === 'function' && item.getSavePath()) || savePath;
        if (!isValidNonEmptyFile(savePath) && actualPath !== savePath && isValidNonEmptyFile(actualPath)) {
          try {
            copyFileSync(actualPath, savePath);
            dlDonePath = savePath;
          } catch {
            dlDonePath = actualPath;
          }
        } else {
          dlDonePath = isValidNonEmptyFile(savePath) ? savePath : actualPath;
        }
      } else {
        dlError = `Tải bản mẫu không hoàn tất (${state}).`;
      }
    });
  };

  const wcSession = wc.session;
  const sessionEmitter = wcSession as unknown as NodeJS.EventEmitter;
  if (typeof sessionEmitter.prependListener === 'function') {
    sessionEmitter.prependListener('will-download', onWillDownload);
  } else {
    wcSession.on('will-download', onWillDownload);
  }
  const wcEmitter = wc as unknown as Partial<NodeJS.EventEmitter>;
  if (typeof wc.on === 'function') {
    wcEmitter.on?.('did-create-window', onDidCreateWindow);
  }

  try {
    const preAlert = checkWcAlert(wc);
    if (preAlert) return { ok: false, ...preAlert };

    onStep?.('1/4 Đang mở trang Tải về Bản Mẫu...');
    await wc.loadURL(URL_TAI_BAN_MAU).catch(() => undefined);

    // 1. Chọn "Bản mẫu nâng cao"
    const radioDeadline = Date.now() + HAN_UPLOAD_SP.choTrangTaiMs;
    let firstRadioSeenAt: number | null = null;
    let radioTrustedTried = false;
    while (!signal?.aborted) {
      if (wc.isDestroyed()) return { ok: false, message: 'Tab shop đã đóng khi tải bản mẫu.' };
      const alert = checkWcAlert(wc);
      if (alert) return { ok: false, ...alert };

      const r = await execWc<{
        found: boolean;
        checked: boolean;
        rect: DomRect | null;
      }>(wc, SCRIPT_CHON_BAN_MAU_NANG_CAO);
      if (r && r.found) {
        if (r.checked) break;
        if (firstRadioSeenAt === null) firstRadioSeenAt = Date.now();
        if (!radioTrustedTried && Date.now() - firstRadioSeenAt >= 1_500 && r.rect) {
          radioTrustedTried = true;
          await trustedClick(
            wc,
            r.rect.left + r.rect.width / 2,
            r.rect.top + r.rect.height / 2
          ).catch(() => undefined);
        }
      }
      if (Date.now() >= radioDeadline) {
        return {
          ok: false,
          message: 'Không tìm thấy hoặc không chọn được "Bản mẫu nâng cao" trên trang Tải về Bản Mẫu.'
        };
      }
      await sleepFn(HAN_UPLOAD_SP.nhipChoTrangMs, signal);
    }
    if (signal?.aborted) return { ok: false, message: 'Đã dừng bởi người dùng.' };

    // 2. Chọn danh mục cấp 1
    onStep?.(`1/4 Đang chọn danh mục "${trimmedCategory}"...`);
    const catDeadline = Date.now() + HAN_UPLOAD_SP.choDanhMucMs;
    let firstListSeenAt: number | null = null;
    let catTrustedTried = false;
    let lastListReady = false;
    const catScript = buildScriptChonDanhMucCap1(trimmedCategory);

    while (!signal?.aborted) {
      if (wc.isDestroyed()) return { ok: false, message: 'Tab shop đã đóng khi chọn danh mục.' };
      const alert = checkWcAlert(wc);
      if (alert) return { ok: false, ...alert };

      const r = await execWc<{
        listReady: boolean;
        found: boolean;
        selected: boolean;
        prohibited: boolean;
        matchedText?: string;
        count: number;
        rect: DomRect | null;
      }>(wc, catScript);
      if (r && r.listReady) {
        lastListReady = true;
        if (firstListSeenAt === null) firstListSeenAt = Date.now();
        if (r.prohibited) {
          return {
            ok: false,
            message: `Danh mục "${r.matchedText || trimmedCategory}" được Shopee đánh dấu Không hỗ trợ bản mẫu nâng cao.`
          };
        }
        if (r.found && r.selected) break;
        if (r.found && !catTrustedTried && r.rect) {
          catTrustedTried = true;
          await trustedClick(
            wc,
            r.rect.left + r.rect.width / 2,
            r.rect.top + r.rect.height / 2
          ).catch(() => undefined);
        }
        if (!r.found && Date.now() - firstListSeenAt >= 3_000) {
          return {
            ok: false,
            message: `Không tìm thấy danh mục "${trimmedCategory}" trong danh sách ngành hàng Shopee (${r.count} mục).`
          };
        }
      }
      if (Date.now() >= catDeadline) {
        return {
          ok: false,
          message: lastListReady
            ? `Không chọn được danh mục "${trimmedCategory}" trên trang Tải về Bản Mẫu.`
            : 'Không thấy danh sách danh mục cấp 1 sau khi chọn Bản mẫu nâng cao.'
        };
      }
      await sleepFn(HAN_UPLOAD_SP.nhipChoTrangMs, signal);
    }
    if (signal?.aborted) return { ok: false, message: 'Đã dừng bởi người dùng.' };

    await sleepFn(500, signal);
    if (signal?.aborted) return { ok: false, message: 'Đã dừng bởi người dùng.' };

    // 3. Cài hook MAIN-world bắt blob / <a download> / showSaveFilePicker TRƯỚC khi bấm "Tải về"
    readyForDownload = true;
    await execWc(wc, SCRIPT_GAN_BAT_TAI_XLSX);

    // 4. Bấm nút "Tải về"
    onStep?.(`1/4 Đang bấm Tải về bản mẫu (${trimmedCategory})...`);
    const btnDeadline = Date.now() + 10_000;
    let btnClicked = false;
    let btnRect: DomRect | null = null;
    while (!signal?.aborted && !btnClicked) {
      if (wc.isDestroyed()) return { ok: false, message: 'Tab shop đã đóng trước khi bấm Tải về.' };
      const alert = checkWcAlert(wc);
      if (alert) return { ok: false, ...alert };

      const b = await execWc<{
        found: boolean;
        clicked: boolean;
        rect: DomRect | null;
      }>(wc, buildScriptBamTaiVeBanMau(true));
      if (b && b.found && b.clicked) {
        btnClicked = true;
        btnRect = b.rect;
        break;
      }
      if (b && b.rect) btnRect = b.rect;
      if (Date.now() >= btnDeadline) {
        return { ok: false, message: 'Không bấm được nút "Tải về" trên trang Tải về Bản Mẫu.' };
      }
      await sleepFn(HAN_UPLOAD_SP.nhipChoTrangMs, signal);
    }
    if (signal?.aborted) return { ok: false, message: 'Đã dừng bởi người dùng.' };

    // 5. Chờ file .xlsx (từ will-download hoặc __pmXlsx)
    const dlDeadline = Date.now() + HAN_UPLOAD_SP.choTaiBanMauMs;
    const clickedAt = Date.now();
    let trustedBtnRetried = false;

    while (!signal?.aborted) {
      if (wc.isDestroyed()) return { ok: false, message: 'Tab shop đã đóng khi chờ tải bản mẫu.' };
      const alert = checkWcAlert(wc);
      if (alert) return { ok: false, ...alert };

      const captured = await execWc<{ name: string; b64: string; error: string }>(
        wc,
        SCRIPT_LAY_XLSX_DA_BAT
      );
      if (captured?.error) {
        return {
          ok: false,
          message: `Không đọc được file bản mẫu tải về: ${cat(captured.error, 160)}`
        };
      }
      if (captured?.b64) {
        const savePath = join(destDir, sanitizeFilename(captured.name || 'template.xlsx'));
        const buf = Buffer.from(captured.b64, 'base64');
        writeFileSync(savePath, buf);
        if (isValidNonEmptyFile(savePath)) {
          return {
            ok: true,
            filePath: savePath,
            message: `Đã tải bản mẫu nâng cao (${trimmedCategory}).`
          };
        }
        return { ok: false, message: 'File bản mẫu tải về rỗng.' };
      }

      if (dlDonePath) {
        if (isValidNonEmptyFile(dlDonePath)) {
          return {
            ok: true,
            filePath: dlDonePath,
            message: `Đã tải bản mẫu nâng cao (${trimmedCategory}).`
          };
        }
        return { ok: false, message: 'File bản mẫu tải về không tồn tại hoặc rỗng.' };
      }
      if (dlError) {
        return { ok: false, message: dlError };
      }

      if (!dlStarted && !trustedBtnRetried && Date.now() - clickedAt >= HAN_UPLOAD_SP.choRetryClickTaiVeMs) {
        trustedBtnRetried = true;
        const stBtn = await execWc<{
          disabled: boolean;
          loading: boolean;
          rect: DomRect | null;
          errorToast: string | null;
        }>(wc, buildScriptBamTaiVeBanMau(false));
        if (stBtn?.errorToast) {
          return {
            ok: false,
            message: `Shopee báo lỗi khi tải bản mẫu: ${cat(stBtn.errorToast, 180)}`
          };
        }
        const rect = stBtn?.rect || btnRect;
        if (stBtn && !stBtn.disabled && !stBtn.loading && rect) {
          await trustedClick(
            wc,
            rect.left + rect.width / 2,
            rect.top + rect.height / 2
          ).catch(() => undefined);
        }
      }

      if (Date.now() >= dlDeadline) {
        return {
          ok: false,
          message: `Hết thời gian chờ tải bản mẫu nâng cao (${trimmedCategory}) sau ${Math.round(HAN_UPLOAD_SP.choTaiBanMauMs / 1000)} giây.`
        };
      }
      onStep?.(`1/4 Đang chờ Shopee tải bản mẫu (${trimmedCategory})...`);
      await sleepFn(HAN_UPLOAD_SP.nhipChoTrangMs, signal);
    }

    return { ok: false, message: 'Đã dừng bởi người dùng.' };
  } finally {
    wcSession.removeListener('will-download', onWillDownload);
    if (typeof wc.removeListener === 'function') {
      wcEmitter.removeListener?.('did-create-window', onDidCreateWindow);
    }
    if (activeDlItem && !dlDonePath) {
      try {
        (activeDlItem as DownloadItem).cancel();
      } catch {
        // ignore cancel error
      }
    }
  }
}

async function setFileViaDebugger(
  wc: WebContents,
  filePath: string,
  btnRect: DomRect | null,
  signal?: AbortSignal
): Promise<{ ok: boolean; cancelled?: boolean; method?: string }> {
  await ensureTrustedDebugger(wc);
  try {
    await wc.debugger.sendCommand('DOM.enable');
  } catch {
    // ignore
  }
  try {
    await wc.debugger.sendCommand('Page.enable');
  } catch {
    // ignore
  }

  // Đường 1: Page.setInterceptFileChooserDialog + trustedClick "Chọn tập tin"
  if (btnRect) {
    let interceptOk = false;
    try {
      await wc.debugger.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true });
      interceptOk = true;
    } catch {
      interceptOk = false;
    }

    if (interceptOk) {
      let timer: NodeJS.Timeout | null = null;
      let resolveEvent: ((params: Record<string, unknown> | null) => void) | null = null;
      let received: Record<string, unknown> | null = null;
      const onMessage = (
        _event: ElectronEvent,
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
        await trustedClick(wc, btnRect.left + btnRect.width / 2, btnRect.top + btnRect.height / 2);
        const ev =
          received ??
          (await new Promise<Record<string, unknown> | null>((resolve) => {
            resolveEvent = resolve;
            timer = setTimeout(() => resolve(null), HAN_UPLOAD_SP.choFileChooserMs);
          }));
        if (signal?.aborted) return { ok: false, cancelled: true };
        if (ev && typeof ev.backendNodeId === 'number') {
          await wc.debugger.sendCommand('DOM.setFileInputFiles', {
            backendNodeId: ev.backendNodeId,
            files: [filePath]
          });
          return { ok: true, method: 'fileChooser' };
        }
      } finally {
        resolveEvent = null;
        if (timer) clearTimeout(timer);
        if (!wc.isDestroyed()) {
          try {
            wc.debugger.removeListener('message', onMessage);
          } catch {
            // ignore
          }
          await wc.debugger
            .sendCommand('Page.setInterceptFileChooserDialog', { enabled: false })
            .catch(() => undefined);
        }
      }
    }
  }

  if (signal?.aborted) return { ok: false, cancelled: true };

  // Đường 2: Runtime.evaluate -> objectId -> DOM.setFileInputFiles
  const evalRes = (await wc.debugger.sendCommand('Runtime.evaluate', {
    expression: `(function(){ return document.querySelector("input.eds-upload__input[type='file']") || document.querySelector(".eds-file-uploader input[type='file']") || document.querySelector("input[type='file']"); })()`,
    returnByValue: false
  })) as { result?: { objectId?: string } };
  const objectId = evalRes?.result?.objectId;
  if (objectId) {
    try {
      await wc.debugger.sendCommand('DOM.setFileInputFiles', { objectId, files: [filePath] });
      return { ok: true, method: 'objectId' };
    } finally {
      await wc.debugger.sendCommand('Runtime.releaseObject', { objectId }).catch(() => undefined);
    }
  }

  // Đường 3: DOM.getDocument + DOM.querySelector -> nodeId -> DOM.setFileInputFiles
  const doc = (await wc.debugger.sendCommand('DOM.getDocument', {
    depth: -1,
    pierce: true
  })) as { root?: { nodeId?: number } };
  const rootId = doc?.root?.nodeId;
  if (rootId) {
    const q = (await wc.debugger.sendCommand('DOM.querySelector', {
      nodeId: rootId,
      selector:
        "input.eds-upload__input[type='file'], .eds-file-uploader input[type='file'], input[type='file']"
    })) as { nodeId?: number };
    if (q?.nodeId) {
      await wc.debugger.sendCommand('DOM.setFileInputFiles', {
        nodeId: q.nodeId,
        files: [filePath]
      });
      return { ok: true, method: 'nodeId' };
    }
  }

  throw new Error('Không tìm thấy ô input[type="file"] trên tab Đăng lên.');
}

async function enterUploadTab(
  wc: WebContents,
  signal: AbortSignal | undefined,
  onStep: ((text: string) => void) | undefined,
  isReload: boolean
): Promise<{ needsHuman?: boolean; message: string } | null> {
  const preAlert = checkWcAlert(wc);
  if (preAlert) return preAlert;

  let marker: string | null = null;
  let needCertainReload = false;
  let sawLoading = false;
  let reloadStartedAt = 0;
  const minWaitWithoutMarkerMs = Math.min(1_500, Math.max(80, Math.floor(HAN_UPLOAD_SP.choTrangTaiMs / 4)));

  if (isReload) {
    marker = `rl-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const marked = await execWc<boolean>(
      wc,
      `(() => { window.__pmReloadMarker = ${JSON.stringify(marker)}; return true; })()`
    );
    if (marked !== true) {
      marker = null;
      needCertainReload = true;
    }
    if (signal?.aborted) return null;
    onStep?.('3/4 Đang làm mới trang Đăng lên...');
    if (wc.getURL().startsWith(URL_DANG_HANG_LOAT)) {
      wc.reloadIgnoringCache();
    } else {
      await wc.loadURL(URL_DANG_HANG_LOAT).catch(() => undefined);
    }
    if (needCertainReload) reloadStartedAt = Date.now();
  } else {
    onStep?.('3/4 Đang mở trang Đăng lên (Đăng Hàng Loạt)...');
    await wc.loadURL(URL_DANG_HANG_LOAT).catch(() => undefined);
  }

  const pageDeadline = Date.now() + HAN_UPLOAD_SP.choTrangTaiMs;
  while (!signal?.aborted) {
    if (wc.isDestroyed()) return { message: 'Tab shop đã đóng.' };
    const alert = checkWcAlert(wc);
    if (alert) return alert;

    if (wc.isLoading()) {
      sawLoading = true;
      if (Date.now() >= pageDeadline) {
        return {
          message: `Không thấy tab "Đăng lên" trên trang Đăng Hàng Loạt sau ${Math.round(HAN_UPLOAD_SP.choTrangTaiMs / 1000)} giây.`
        };
      }
      await defaultSleepAbortable(HAN_UPLOAD_SP.nhipChoTrangMs, signal);
      continue;
    }

    const snap = await execWc<UploadPageSnapshot>(wc, SCRIPT_DOC_BANG_UPLOAD);
    if (!snap) {
      sawLoading = true;
      if (needCertainReload && Date.now() >= pageDeadline) {
        return {
          message: `Trang Đăng Hàng Loạt không hoàn tất làm mới sau ${Math.round(HAN_UPLOAD_SP.choTrangTaiMs / 1000)} giây.`
        };
      }
      await defaultSleepAbortable(HAN_UPLOAD_SP.nhipChoTrangMs, signal);
      continue;
    }
    if (marker && snap.reloadMarker === marker) {
      if (Date.now() >= pageDeadline) {
        return {
          message: `Trang Đăng Hàng Loạt không hoàn tất làm mới sau ${Math.round(HAN_UPLOAD_SP.choTrangTaiMs / 1000)} giây.`
        };
      }
      await defaultSleepAbortable(HAN_UPLOAD_SP.nhipChoTrangMs, signal);
      continue;
    }
    if (needCertainReload && !sawLoading && Date.now() - reloadStartedAt < minWaitWithoutMarkerMs) {
      await defaultSleepAbortable(HAN_UPLOAD_SP.nhipChoTrangMs, signal);
      continue;
    }
    if (snap.hasInput && snap.uploadTabActive) return null;

    const bam = await execWc<{ found: boolean }>(wc, SCRIPT_BAM_TAB_DANG_LEN);
    if (bam && bam.found) break;

    if (Date.now() >= pageDeadline) {
      return {
        message: `Không thấy tab "Đăng lên" trên trang Đăng Hàng Loạt sau ${Math.round(HAN_UPLOAD_SP.choTrangTaiMs / 1000)} giây.`
      };
    }
    await defaultSleepAbortable(HAN_UPLOAD_SP.nhipChoTrangMs, signal);
  }
  if (signal?.aborted) return null;

  onStep?.('3/4 Đang chuyển sang tab Đăng lên...');
  const tabDeadline = Date.now() + HAN_UPLOAD_SP.choTabDangLenMs;
  const tabStartAt = Date.now();
  let trustedTabTried = false;

  while (!signal?.aborted) {
    if (wc.isDestroyed()) return { message: 'Tab shop đã đóng.' };
    const alert = checkWcAlert(wc);
    if (alert) return alert;

    if (wc.isLoading()) {
      sawLoading = true;
      if (Date.now() >= tabDeadline) {
        return { message: 'Đã bấm "Đăng lên" nhưng không thấy nút "Chọn tập tin" (input file).' };
      }
      await defaultSleepAbortable(HAN_UPLOAD_SP.nhipChoTrangMs, signal);
      continue;
    }

    const snap = await execWc<UploadPageSnapshot>(wc, SCRIPT_DOC_BANG_UPLOAD);
    if (snap && snap.hasInput && snap.uploadTabActive) return null;

    if (!trustedTabTried && Date.now() - tabStartAt >= 2_000) {
      trustedTabTried = true;
      const again = await execWc<{ found: boolean; active: boolean; rect: DomRect | null }>(
        wc,
        SCRIPT_BAM_TAB_DANG_LEN
      );
      if (again && again.found && !again.active && again.rect && again.rect.width > 0 && again.rect.height > 0) {
        await trustedClick(
          wc,
          again.rect.left + again.rect.width / 2,
          again.rect.top + again.rect.height / 2
        ).catch(() => undefined);
      }
    }

    if (Date.now() >= tabDeadline) {
      return { message: 'Đã bấm "Đăng lên" nhưng không thấy nút "Chọn tập tin" (input file).' };
    }
    await defaultSleepAbortable(HAN_UPLOAD_SP.nhipChoTrangMs, signal);
  }
  return null;
}

/** Upload danh sách file `.xlsx` trên tab Đăng lên của Electron (tối đa 5 file xử lý đồng thời, chờ 15–20s mỗi lần chọn). */
export async function uploadXlsxFilesOnTab(
  wc: WebContents,
  files: string[],
  signal?: AbortSignal,
  onStep?: (text: string) => void
): Promise<{
  ok: boolean;
  uploadedFiles: number;
  failedFiles: number;
  partialFiles: number;
  needsHuman?: boolean;
  message: string;
}> {
  const cleanFiles = files.map((f) => String(f ?? '').trim()).filter(Boolean);
  if (cleanFiles.length === 0) {
    return {
      ok: true,
      uploadedFiles: 0,
      failedFiles: 0,
      partialFiles: 0,
      message: 'Shop không có file .xlsx nào để upload.'
    };
  }
  if (wc.isDestroyed()) {
    return {
      ok: false,
      uploadedFiles: 0,
      failedFiles: cleanFiles.length,
      partialFiles: 0,
      message: 'Tab shop đã đóng trước khi upload.'
    };
  }

  const openErr = await enterUploadTab(wc, signal, onStep, false);
  if (signal?.aborted) {
    return { ok: false, uploadedFiles: 0, failedFiles: 0, partialFiles: 0, message: 'Đã dừng bởi người dùng.' };
  }
  if (openErr) {
    return {
      ok: false,
      uploadedFiles: 0,
      failedFiles: cleanFiles.length,
      partialFiles: 0,
      needsHuman: openErr.needsHuman,
      message: openErr.message
    };
  }

  const inFlight: UploadInFlightItem[] = [];
  const finished: UploadFileOutcome[] = [];
  let nextIdx = 0;
  let lastStatusChangeAt = Date.now();
  let buttonLockedSince: number | null = null;

  while (!signal?.aborted && (nextIdx < cleanFiles.length || inFlight.length > 0)) {
    if (wc.isDestroyed()) {
      return {
        ok: false,
        uploadedFiles: finished.filter((x) => x.status === 'success' || x.status === 'partial').length,
        failedFiles: finished.filter((x) => x.status === 'failed').length + 1,
        partialFiles: finished.filter((x) => x.status === 'partial').length,
        message: 'Tab shop đã đóng khi đang upload.'
      };
    }

    const alert = checkWcAlert(wc);
    if (alert) {
      return {
        ok: false,
        uploadedFiles: finished.filter((x) => x.status === 'success' || x.status === 'partial').length,
        failedFiles: finished.filter((x) => x.status === 'failed').length,
        partialFiles: finished.filter((x) => x.status === 'partial').length,
        needsHuman: true,
        message: alert.message
      };
    }

    const snap = await execWc<UploadPageSnapshot>(wc, SCRIPT_DOC_BANG_UPLOAD);
    if (signal?.aborted) break;
    if (!snap) {
      await defaultSleepAbortable(HAN_UPLOAD_SP.nhipKiemBangMs, signal);
      continue;
    }

    const now = Date.now();
    const rows = Array.isArray(snap.rows) ? snap.rows : [];

    // 1. Cập nhật trạng thái các file đang inFlight
    const usedIdx = new Set<number>();
    let changed = false;
    for (let k = inFlight.length - 1; k >= 0; k--) {
      const item = inFlight[k];
      const hit = khopDongMoiChoFile(rows, item, usedIdx);
      if (hit) {
        usedIdx.add(hit.index);
        item.seenInTable = true;
        item.matchedSig = hit.row.sig;
        const st = phanLoaiTrangThaiUpload(hit.row.statusText ?? '', hit.row.hasSpinner);
        if (laTrangThaiXong(st)) {
          inFlight.splice(k, 1);
          finished.push({
            baseName: item.baseName,
            status: st,
            reason: st === 'failed' ? cat(hit.row.statusText, 120) || 'Thất bại' : null
          });
          changed = true;
          onStep?.(
            `3/4 Xong ${finished.length}/${cleanFiles.length} file (${item.baseName}: ${nhanTrangThai(st)})`
          );
        } else if (now - item.uploadedAt > HAN_UPLOAD_SP.choXuLyMotFileMs) {
          inFlight.splice(k, 1);
          finished.push({
            baseName: item.baseName,
            status: 'failed',
            reason: 'quá thời gian chờ Shopee xử lý'
          });
          changed = true;
          onStep?.(`3/4 Quá hạn xử lý file ${item.baseName}`);
        }
      } else if (
        !item.seenInTable &&
        !snap.uploadingInDragger &&
        now - item.uploadedAt > HAN_UPLOAD_SP.choXuatHienBangMs
      ) {
        inFlight.splice(k, 1);
        const reason = snap.errorToast
          ? `Shopee báo lỗi: ${cat(snap.errorToast, 120)}`
          : 'không thấy file xuất hiện trong bảng';
        finished.push({ baseName: item.baseName, status: 'failed', reason });
        changed = true;
        onStep?.(`3/4 File ${item.baseName} lỗi: ${reason}`);
      }
    }

    if (changed) lastStatusChangeAt = now;
    if (nextIdx >= cleanFiles.length && inFlight.length === 0) break;

    // 2. Đếm số slot đang bận
    const tableProcessing = rows.filter(
      (r) => phanLoaiTrangThaiUpload(r.statusText ?? '', r.hasSpinner) === 'processing'
    ).length;
    const busyCount = Math.max(inFlight.length, tableProcessing);

    // 3. Nếu còn file & còn slot (< 5) & uploader sẵn sàng -> chọn file tiếp theo
    if (nextIdx < cleanFiles.length && busyCount < MAX_DANG_XU_LY && !snap.uploadingInDragger) {
      const filePath = cleanFiles[nextIdx];
      const baseName = tenFileTuDuongDan(filePath);
      const prep = await execWc<{ hasInput: boolean; disabled: boolean; btnRect: DomRect | null }>(
        wc,
        SCRIPT_CHUAN_BI_CHON_FILE
      );
      if (signal?.aborted) break;

      if (!prep || !prep.hasInput) {
        const reopenErr = await enterUploadTab(wc, signal, onStep, false);
        if (signal?.aborted) break;
        if (reopenErr) {
          return {
            ok: false,
            uploadedFiles: finished.filter((x) => x.status === 'success' || x.status === 'partial').length,
            failedFiles: finished.filter((x) => x.status === 'failed').length,
            partialFiles: finished.filter((x) => x.status === 'partial').length,
            needsHuman: reopenErr.needsHuman,
            message: reopenErr.message
          };
        }
        continue;
      }

      if (prep.disabled || snap.uploadDisabled) {
        if (buttonLockedSince === null) buttonLockedSince = now;
        if (busyCount === 0 && now - buttonLockedSince > HAN_UPLOAD_SP.choNutUploadMoMs) {
          finished.push({
            baseName,
            status: 'failed',
            reason: 'nút Chọn tập tin bị khoá quá lâu'
          });
          nextIdx++;
          buttonLockedSince = null;
          continue;
        }
        onStep?.(
          `3/4 Chờ nút Chọn tập tin mở khoá (${busyCount}/${MAX_DANG_XU_LY} đang xử lý · xong ${finished.length}/${cleanFiles.length})`
        );
        await defaultSleepAbortable(HAN_UPLOAD_SP.nhipKiemBangMs, signal);
        continue;
      }
      buttonLockedSince = null;

      const moc = chupMocFileTrongBang(rows, baseName);
      onStep?.(
        `3/4 Upload file ${nextIdx + 1}/${cleanFiles.length}: ${baseName} (${busyCount}/${MAX_DANG_XU_LY} đang xử lý)...`
      );

      let chosen = false;
      let chooseErr: string | null = null;
      for (let attempt = 0; attempt < 2 && !signal?.aborted; attempt++) {
        try {
          const res = await setFileViaDebugger(wc, filePath, prep.btnRect, signal);
          if (res.cancelled) break;
          if (res.ok) {
            chosen = true;
            break;
          }
        } catch (err) {
          chooseErr = err instanceof Error ? err.message : String(err);
          if (attempt === 0) {
            await defaultSleepAbortable(1_000, signal);
          }
        }
      }
      if (signal?.aborted) break;

      if (!chosen) {
        finished.push({
          baseName,
          status: 'failed',
          reason: `chọn file lỗi (${cat(chooseErr || 'không rõ', 100)})`
        });
        nextIdx++;
        lastStatusChangeAt = Date.now();
        continue;
      }

      const waitMs = Math.round(
        HAN_UPLOAD_SP.choSauChonMinMs +
          Math.random() * (HAN_UPLOAD_SP.choSauChonMaxMs - HAN_UPLOAD_SP.choSauChonMinMs)
      );
      onStep?.(
        `3/4 Đã chọn ${baseName} (${nextIdx + 1}/${cleanFiles.length}) — chờ ${Math.round(waitMs / 1000)}s cho Shopee tải lên...`
      );
      await defaultSleepAbortable(waitMs, signal);
      if (signal?.aborted) break;

      const afterPick = await execWc<UploadPageSnapshot>(wc, SCRIPT_DOC_BANG_UPLOAD);
      if (signal?.aborted) break;
      if (afterPick?.errorToast && laLoiDaySlot(afterPick.errorToast)) {
        const mocAfter = chupMocFileTrongBang(afterPick.rows || [], baseName);
        if (mocAfter.prevCount <= moc.prevCount && mocAfter.prevTopSig === moc.prevTopSig) {
          onStep?.(
            `3/4 Shopee báo đã đủ ${MAX_DANG_XU_LY} file đang xử lý — chờ trống slot rồi thử lại ${baseName}...`
          );
          await defaultSleepAbortable(HAN_UPLOAD_SP.nhipKiemBangMs, signal);
          continue;
        }
      }

      inFlight.push({
        filePath,
        baseName,
        uploadedAt: Date.now(),
        prevCount: moc.prevCount,
        prevTopSig: moc.prevTopSig,
        seenInTable: false,
        matchedSig: null
      });
      nextIdx++;
      lastStatusChangeAt = Date.now();
      continue;
    }

    // 4. Đang đầy slot hoặc chờ file hoàn tất
    if (nextIdx < cleanFiles.length) {
      onStep?.(
        `3/4 Đang có ${busyCount}/${MAX_DANG_XU_LY} file xử lý — chờ trống slot (${finished.length}/${cleanFiles.length} xong)...`
      );
    } else {
      onStep?.(
        `3/4 Đã chọn hết ${cleanFiles.length}/${cleanFiles.length} file — chờ Shopee xử lý (${inFlight.length} file còn lại)...`
      );
    }

    if (
      inFlight.length > 0 &&
      inFlight.every((x) => x.seenInTable) &&
      now - lastStatusChangeAt >= HAN_UPLOAD_SP.choLamMoiBangMs
    ) {
      const reloadErr = await enterUploadTab(wc, signal, onStep, true);
      lastStatusChangeAt = Date.now();
      if (signal?.aborted) break;
      if (reloadErr) {
        return {
          ok: false,
          uploadedFiles: finished.filter((x) => x.status === 'success' || x.status === 'partial').length,
          failedFiles: finished.filter((x) => x.status === 'failed').length,
          partialFiles: finished.filter((x) => x.status === 'partial').length,
          needsHuman: reloadErr.needsHuman,
          message: reloadErr.message
        };
      }
      continue;
    }

    await defaultSleepAbortable(HAN_UPLOAD_SP.nhipKiemBangMs, signal);
  }

  const partialFiles = finished.filter((x) => x.status === 'partial').length;
  const failedFiles = finished.filter((x) => x.status === 'failed').length;
  const uploadedFiles = finished.filter(
    (x) => x.status === 'success' || x.status === 'partial'
  ).length;

  if (signal?.aborted) {
    return {
      ok: false,
      uploadedFiles,
      failedFiles,
      partialFiles,
      message: 'Đã dừng bởi người dùng.'
    };
  }

  const summary = tomTatUploadSp(cleanFiles.length, finished);
  return {
    ok: failedFiles === 0,
    uploadedFiles,
    failedFiles,
    partialFiles,
    message: summary
  };
}

export interface RunAutoUploadMultiShopOptions {
  input: PmAutoUploadRunInput;
  sidecar: SidecarClient;
  sessionManager: SessionManager;
  tabManager: TabManager;
  profile: BrowserProfileDto;
  openShopFn: (rowKey: string) => Promise<FlowActionResult>;
  onStatusChange: (status: PmAutoUploadRunStatusDto) => void;
  onLog: (level: LogLevel, source: string, message: string) => void;
  onShopsChanged: (profileId: number) => void;
  signal: AbortSignal;
}

export async function runAutoUploadMultiShop(
  opts: RunAutoUploadMultiShopOptions
): Promise<PmAutoUploadRunStatusDto> {
  const {
    input,
    sidecar,
    sessionManager,
    tabManager,
    profile,
    openShopFn,
    onStatusChange,
    onLog,
    onShopsChanged,
    signal
  } = opts;

  const tempRoot = mkdtempSync(join(tmpdir(), 'nst-auto-upload-tpl-'));

  try {
    return await executeAutoUploadPipeline({
      input,
      signal,
      onStatusChange,
      onLog,
      sidecar: {
        prepare: (prepInput) => sidecar.pmPrepareAutoUpload(prepInput),
        exportShop: (expInput) => sidecar.pmExportAutoUploadShop(expInput),
        cancelSession: (sid) => sidecar.pmCancelAutoUploadSession(sid),
        markExported: async (discoveredShopId, exported) => {
          const res = await sidecar.pmMarkShopExcelExported(discoveredShopId, exported);
          onShopsChanged(profile.id);
          return res;
        },
        saveCategory: async (categoryName) => {
          const bundle = await sidecar.pmGetExportConfig();
          await sidecar.pmSaveExportSettings({
            ...bundle.settings,
            autoUploadCategory: categoryName
          });
        }
      },
      io: {
        openShop: (target) => openShopFn(target.rowKey),
        downloadTemplate: async ({ target, tabId, categoryName, signal: s, onStep }) => {
          const wc = tabManager.getWebContents(tabId);
          if (!wc || wc.isDestroyed()) {
            return { ok: false, message: 'Tab shop không tồn tại hoặc đã đóng.' };
          }
          const shopDir = join(tempRoot, `shop-${target.discoveredShopId}-${Date.now()}`);
          const res = await downloadAdvancedTemplateOnTab(wc, categoryName, shopDir, s, onStep, {
            isRelatedWebContents: (candidate) =>
              tabManager.isWebContentsRelatedToTab(tabId, candidate)
          });
          if (res.needsHuman) tabManager.activateTab(tabId);
          return res;
        },
        uploadFiles: async ({ tabId, files, signal: s, onStep }) => {
          const wc = tabManager.getWebContents(tabId);
          if (!wc || wc.isDestroyed()) {
            return { ok: false, uploadedFiles: 0, message: 'Tab shop không tồn tại hoặc đã đóng.' };
          }
          const res = await uploadXlsxFilesOnTab(wc, files, s, onStep);
          if (res.needsHuman) tabManager.activateTab(tabId);
          return res;
        },
        publishDrafts: async ({ target, tabId, shopId, signal: s, onStep }) => {
          const wc = tabManager.getWebContents(tabId);
          if (!wc || wc.isDestroyed()) {
            return { ok: false, message: 'Tab shop không tồn tại hoặc đã đóng.' };
          }
          const draftIo = createWebContentsDraftIo(
            wc,
            sessionManager,
            profile.partitionKey,
            onLog,
            onStep,
            `[${profile.name} · ${target.label}] `
          );
          const res = await runDraftUiWithReloadLoop({
            action: 'publish',
            shopId,
            io: draftIo,
            signal: s,
            onLog,
            onProgress: onStep,
            logPrefix: `[${profile.name} · ${target.label}] `
          });
          if (res.needsHuman) tabManager.activateTab(tabId);
          return {
            ok: res.ok,
            clicks: res.clicks,
            removed: res.removed,
            needsHuman: res.needsHuman,
            message: res.summaryText ?? res.message
          };
        },
        syncShop: async ({ target, tabId, pushToHub, signal: s, onStep }) => {
          onStep('4/4 Đang đồng bộ lại sản phẩm...');
          const res = await syncShopProductsReadOnly({
            sidecar,
            sessionManager,
            tabManager,
            profile,
            shopTabId: tabId,
            rowKey: target.rowKey,
            pushToHub,
            includeExtraLists: true,
            onLog,
            signal: s
          });
          if (res.needsHuman) tabManager.activateTab(tabId);
          onShopsChanged(profile.id);
          return {
            ok: res.ok,
            shopId: res.shopId,
            shopName: res.shopName,
            needsHuman: res.needsHuman,
            message: res.message
          };
        },
        readShopId: async ({ tabId, signal: s }) => {
          const wc = tabManager.getWebContents(tabId);
          if (!wc || wc.isDestroyed()) return null;
          const info = await readShopInfoOnly(wc, sessionManager, profile.partitionKey, {
            signal: s,
            onLog,
            logPrefix: `[${profile.name}] `
          });
          return info.ok && info.shopId ? info.shopId : null;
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
      }
    });
  } finally {
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }
}
