import { randomUUID, webcrypto } from 'node:crypto';
import { hostname } from 'node:os';
import vm from 'node:vm';
import type { WebContents } from 'electron';
import type {
  BrowserProfileDto,
  DeleteLiveRunResultDto,
  DeletePendingResponseDto,
  DeleteRequestInfoDto,
  DeleteResultRequestDto,
  DeleteResultResponseDto,
  DeleteUnconfirmedResponseDto,
  FlowActionResult,
  FlowProgressState,
  LogLevel
} from '@new-shopee-tools/shared-contracts';
import type { SessionManager } from '../session-manager';
import type { SidecarClient } from '../sidecar-client';
import type { TabManager } from '../tab-manager';
import { classifyShopeeTabAlert, isBanhangUrl, isShopPickerUrl } from '../shopee-url-classifier';
import {
  loadVendorSyncCoreSource,
  readShopInfoOnly,
  syncShopProductsReadOnly
} from './seller-sync-runner';
import { sleepOrReject } from './flow-common';
import { getSellerReturnUrl } from './subaccount-entry-flow';

const SHOPEE_ORIGIN = 'https://banhang.shopee.vn';
const DELETE_LIVE_PATH = '/api/v3/product/delete_product/';
const MAX_POST_BATCH_IDS = 100;

export interface CoreStopControl {
  readonly stopped: boolean;
  stop: () => void;
}

export interface CoreDeletePlanItem {
  id: number;
  sku: string | null;
  name: string | null;
}

export interface CoreDeletePlan {
  planId: string;
  requestId: number;
  shopId: number;
  shopName: string | null;
  createdAt: string | null;
  days: number | null;
  mode: string;
  items: CoreDeletePlanItem[];
  confirmedCount: number | null;
  autoDelete: boolean;
  hubItemIds: number[];
  oneClick: boolean;
  oneClickWhy: string | null;
  requested: number;
  notLive: number;
  excludedCount: number;
  excludedReasons: Array<{ reason: string; count: number }>;
  preview: string[];
}

export type CorePrepareDeleteLiveResult =
  | { ok: true; none: true; shopId?: number; shopName?: string | null }
  | { ok: true; none?: false; empty: boolean; plan: CoreDeletePlan }
  | { ok: false; error: string };

export interface CoreDeleteReport {
  deletedItemIds: number[];
  notDeletedItemIds: number[];
  attemptedItemIds: number[];
  verified: boolean;
  stopped: boolean;
  message: string;
  shopId?: number;
  requestId?: number;
}

export interface CoreDeleteLiveResult {
  ok: boolean;
  sentAny?: boolean;
  postsIssued?: number;
  sentBatches?: number;
  sentIds?: number;
  totalBatches?: number;
  deleted?: number | null;
  remainingIds?: number[];
  goneIds?: number[];
  remainingTotal?: number | null;
  failedIds?: Array<number | string>;
  attemptedIds?: number[];
  requested?: number;
  stopped?: boolean;
  stopReason?: string;
  error?: string;
  lockedItems?: Array<{ id: number; msg: string }>;
  report: CoreDeleteReport | null;
}

export type CoreReconfirmResult =
  | { ok: true; none: true; shopId?: number; shopName?: string | null }
  | {
      ok: true;
      none?: false;
      requestId: number;
      shopId: number;
      shopName: string | null;
      attempted: number;
      deleted: number;
      notDeleted: number;
      report: CoreDeleteReport;
    }
  | { ok: false; error: string };

export type HubPendingResult =
  | { ok: true; none: true }
  | { ok: true; none?: false; pending: DeletePendingResponseDto }
  | { ok: false; reason: string };

export type HubCurrentResult =
  | { ok: true; none: true }
  | { ok: true; none?: false; current: DeleteRequestInfoDto }
  | { ok: false; reason: string };

export type HubUnconfirmedResult =
  | { ok: true; none: true }
  | { ok: true; none?: false; unconfirmed: DeleteUnconfirmedResponseDto }
  | { ok: false; reason: string };

export type HubClaimResult =
  | { ok: true; executor?: string; claimUntil?: string }
  | { ok: false; reason: string };

export interface SellerSyncDeleteCore {
  ORIGIN: string;
  SHOPEE_LOCK_CODE: number;
  makeStopControl: () => CoreStopControl;
  prepareDeleteLive: (deps: {
    fetchJson: (url: string) => Promise<unknown>;
    cds: string;
    getPending: (shopId: number) => Promise<HubPendingResult>;
    sleep?: (ms: number) => Promise<void>;
    log?: (line: string) => void;
    progress?: (p: { text?: string; done?: number; total?: number; stopping?: boolean }) => void;
  }) => Promise<CorePrepareDeleteLiveResult>;
  buildFinalizeEmptyReport: (plan: CoreDeletePlan) => CoreDeleteReport | null;
  buildLockNote: (res: CoreDeleteLiveResult) => string | null;
  deleteLive: (
    deps: {
      fetchJson: (url: string) => Promise<unknown>;
      postJson: (url: string, body: unknown) => Promise<{ status: number; json: unknown }>;
      bridgePing: () => Promise<boolean>;
      getPending: (shopId: number) => Promise<HubPendingResult>;
      getCurrent: (shopId: number) => Promise<HubCurrentResult>;
      claim?: (shopId: number, requestId: number) => Promise<HubClaimResult>;
      cds: string;
      sleep: (ms: number) => Promise<void>;
      random?: () => number;
      log?: (line: string) => void;
      progress?: (p: { text?: string; done?: number; total?: number; stopping?: boolean }) => void;
      control?: CoreStopControl;
    },
    plan: CoreDeletePlan,
    typed: string
  ) => Promise<CoreDeleteLiveResult>;
  reconfirmDeleteLive: (deps: {
    fetchJson: (url: string) => Promise<unknown>;
    cds: string;
    getUnconfirmed: (shopId: number) => Promise<HubUnconfirmedResult>;
    sleep?: (ms: number) => Promise<void>;
    log?: (line: string) => void;
    progress?: (p: { text?: string }) => void;
  }) => Promise<CoreReconfirmResult>;
}

let cachedCore: SellerSyncDeleteCore | null = null;

export function loadVendorDeleteLiveCore(): SellerSyncDeleteCore {
  if (cachedCore) return cachedCore;
  const source = loadVendorSyncCoreSource();
  const sandbox: Record<string, unknown> = {
    URL,
    URLSearchParams,
    Set,
    Map,
    Promise,
    Date,
    Math,
    Number,
    Array,
    Object,
    JSON,
    RegExp,
    Error,
    String,
    Boolean,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout,
    clearTimeout,
    console,
    crypto: {
      randomUUID,
      getRandomValues: (arr: ArrayBufferView) => webcrypto.getRandomValues(arr as Uint8Array)
    }
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox, { filename: 'seller-sync-core.js' });
  const core = (sandbox.globalThis as Record<string, unknown>).__shopeeSellerSyncCore as
    | SellerSyncDeleteCore
    | undefined;
  if (!core || typeof core.prepareDeleteLive !== 'function' || typeof core.deleteLive !== 'function') {
    throw new Error('Không khởi tạo được hàm xoá SP từ vendor/seller-sync-core.js');
  }
  cachedCore = core;
  return core;
}

export function buildExecutorId(machineCode?: string | null): string {
  const raw = (machineCode ?? '').trim() || hostname() || 'local';
  return `nst:${raw.slice(0, 12)}`;
}

export function validateDeleteLivePostRequest(
  url: string,
  body: unknown
): { ok: true; productIds: number[] } | { ok: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(String(url));
  } catch {
    return { ok: false, error: 'URL xoá SP không hợp lệ.' };
  }
  if (parsed.origin !== SHOPEE_ORIGIN || parsed.pathname !== DELETE_LIVE_PATH) {
    return {
      ok: false,
      error: `Từ chối POST ngoài endpoint xoá SP: ${parsed.origin}${parsed.pathname}`
    };
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Body xoá SP phải là object.' };
  }
  const keys = Object.keys(body as Record<string, unknown>);
  if (keys.length !== 1 || keys[0] !== 'product_id_list') {
    return { ok: false, error: `Body xoá SP chỉ được chứa khoá product_id_list (nhận: ${keys.join(',')}).` };
  }
  const list = (body as { product_id_list: unknown }).product_id_list;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_POST_BATCH_IDS) {
    return {
      ok: false,
      error: `product_id_list phải có từ 1 đến ${MAX_POST_BATCH_IDS} ID.`
    };
  }
  const productIds: number[] = [];
  for (const item of list) {
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item <= 0) {
      return { ok: false, error: `product_id_list chứa ID không hợp lệ: ${String(item)}` };
    }
    productIds.push(item);
  }
  return { ok: true, productIds };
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

function isHumanAuthErrorMessage(errorText: string): boolean {
  const lower = errorText.toLowerCase();
  return (
    lower.includes('opaqueredirect') ||
    lower.includes('chuyển hướng') ||
    lower.includes('cần đăng nhập') ||
    lower.includes('xác minh') ||
    lower.includes('http 401') ||
    lower.includes('spc_cds') ||
    lower.includes('/verify') ||
    lower.includes('/login') ||
    lower.includes('/signin')
  );
}

function alertMessage(alert: 'verify' | 'login'): string {
  return alert === 'verify'
    ? 'Tab shop đang ở trang xác minh (/verify) — hãy hoàn tất trực tiếp rồi thử lại.'
    : 'Tab shop yêu cầu đăng nhập — hãy đăng nhập trực tiếp rồi thử lại.';
}

export interface ExecuteDeleteLiveDepsOptions {
  core?: SellerSyncDeleteCore;
  cds: string;
  fetchJson: (url: string) => Promise<unknown>;
  postJson: (url: string, body: unknown) => Promise<{ status: number; json: unknown }>;
  bridgePing: () => Promise<boolean>;
  getPending: (shopId: number) => Promise<HubPendingResult>;
  getCurrent: (shopId: number) => Promise<HubCurrentResult>;
  claim?: (shopId: number, requestId: number) => Promise<HubClaimResult>;
  reportResult: (
    shopId: number,
    requestId: number,
    body: DeleteResultRequestDto
  ) => Promise<DeleteResultResponseDto>;
  executor?: string | null;
  typedCount?: string;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  log?: (line: string) => void;
  progress?: (text: string) => void;
  signal?: AbortSignal;
}

export async function executeDeleteLiveWithDeps(
  opts: ExecuteDeleteLiveDepsOptions
): Promise<DeleteLiveRunResultDto> {
  const core = opts.core ?? loadVendorDeleteLiveCore();
  const sleepFn = opts.sleep ?? ((ms: number) => sleepOrReject(ms, opts.signal));
  const reportPayloadOf = (report: CoreDeleteReport): DeleteResultRequestDto => ({
    deletedItemIds: report.deletedItemIds,
    notDeletedItemIds: report.notDeletedItemIds,
    attemptedItemIds: report.attemptedItemIds,
    verified: report.verified,
    stopped: report.stopped,
    message: report.message,
    executor: opts.executor ?? null
  });

  if (opts.signal?.aborted) {
    return {
      ok: false,
      stopped: true,
      reportedToHub: false,
      message: 'Đã dừng bởi người dùng'
    };
  }

  opts.progress?.('Đang kiểm tra yêu cầu xoá và đọc danh sách SP đang bán...');
  const prep = await core.prepareDeleteLive({
    fetchJson: opts.fetchJson,
    cds: opts.cds,
    getPending: opts.getPending,
    sleep: sleepFn,
    log: opts.log,
    progress: (p) => {
      if (p?.text) opts.progress?.(p.text);
    }
  });

  if (!prep.ok) {
    const needsHuman = isHumanAuthErrorMessage(prep.error);
    return {
      ok: false,
      needsHuman: needsHuman || undefined,
      reportedToHub: false,
      summaryText: prep.error,
      message: prep.error
    };
  }

  if (prep.none) {
    const msg = 'Không có yêu cầu xoá SP đang chờ trên Hub.';
    return {
      ok: true,
      shopId: prep.shopId ?? null,
      shopName: prep.shopName ?? null,
      deleted: 0,
      notDeleted: 0,
      attempted: 0,
      verified: false,
      stopped: false,
      reportedToHub: false,
      summaryText: msg,
      message: msg
    };
  }

  const plan = prep.plan;
  if (prep.empty) {
    if (plan.autoDelete === true) {
      const emptyReport = core.buildFinalizeEmptyReport(plan);
      if (emptyReport) {
        try {
          await opts.reportResult(plan.shopId, plan.requestId, reportPayloadOf(emptyReport));
          return {
            ok: true,
            shopId: plan.shopId,
            shopName: plan.shopName,
            requestId: plan.requestId,
            deleted: 0,
            notDeleted: emptyReport.notDeletedItemIds.length,
            attempted: emptyReport.attemptedItemIds.length,
            verified: true,
            stopped: false,
            reportedToHub: true,
            summaryText: emptyReport.message,
            message: emptyReport.message
          };
        } catch (err) {
          const errMsg = `Không còn SP nào để xoá nhưng báo chốt Hub thất bại: ${
            err instanceof Error ? err.message : String(err)
          }`;
          return {
            ok: false,
            shopId: plan.shopId,
            shopName: plan.shopName,
            requestId: plan.requestId,
            deleted: 0,
            notDeleted: emptyReport.notDeletedItemIds.length,
            attempted: emptyReport.attemptedItemIds.length,
            verified: true,
            stopped: false,
            reportedToHub: false,
            summaryText: errMsg,
            message: errMsg
          };
        }
      }
    }
    const msg = `Yêu cầu #${plan.requestId}: không còn SP nào đang bán trong danh sách (${plan.notLive} không còn live, ${plan.excludedCount} bị Hub loại).`;
    return {
      ok: true,
      shopId: plan.shopId,
      shopName: plan.shopName,
      requestId: plan.requestId,
      deleted: 0,
      notDeleted: plan.notLive,
      attempted: 0,
      verified: false,
      stopped: false,
      reportedToHub: false,
      summaryText: msg,
      message: msg
    };
  }

  const typed = opts.typedCount ?? String(plan.items.length);
  const control = core.makeStopControl();
  const onAbort = () => control.stop();
  if (opts.signal) {
    if (opts.signal.aborted) {
      control.stop();
    } else {
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  let res: CoreDeleteLiveResult;
  try {
    res = await core.deleteLive(
      {
        fetchJson: opts.fetchJson,
        postJson: opts.postJson,
        bridgePing: opts.bridgePing,
        getPending: opts.getPending,
        getCurrent: opts.getCurrent,
        claim: opts.claim,
        cds: opts.cds,
        sleep: sleepFn,
        random: opts.random,
        log: opts.log,
        progress: (p) => {
          if (p?.text) opts.progress?.(p.text);
        },
        control
      },
      plan,
      typed
    );
  } finally {
    if (opts.signal) {
      opts.signal.removeEventListener('abort', onAbort);
    }
  }

  let reportedToHub = false;
  let reportError: string | null = null;
  if (res.report) {
    try {
      await opts.reportResult(plan.shopId, plan.requestId, reportPayloadOf(res.report));
      reportedToHub = true;
    } catch (err) {
      reportError = err instanceof Error ? err.message : String(err);
      opts.log?.(`Báo kết quả xoá lên Hub thất bại: ${reportError}`);
    }
  }

  const deleted = res.report
    ? res.report.deletedItemIds.length
    : typeof res.deleted === 'number'
      ? res.deleted
      : 0;
  const notDeleted = res.report
    ? res.report.notDeletedItemIds.length
    : Array.isArray(res.remainingIds)
      ? res.remainingIds.length
      : 0;
  const attempted = res.report
    ? res.report.attemptedItemIds.length
    : Array.isArray(res.attemptedIds)
      ? res.attemptedIds.length
      : 0;
  const verified = res.report ? res.report.verified : false;
  const stopped = Boolean(res.stopped || res.report?.stopped);
  const lockNote = core.buildLockNote(res);

  let summaryText: string;
  if (res.report) {
    summaryText = lockNote && !res.report.message.includes('khoá') ? `${res.report.message}\n${lockNote}` : res.report.message;
  } else {
    summaryText = res.error || res.stopReason || (stopped ? 'Đã dừng trước khi gửi lệnh xoá.' : 'Không gửi được lệnh xoá nào.');
  }
  if (reportError) {
    summaryText = `${summaryText}\nLỗi báo Hub: ${reportError}`;
  }

  const ok = Boolean(
    res.ok &&
      (!res.report || (res.report.verified && reportedToHub)) &&
      !stopped
  );
  const needsHuman = !ok && isHumanAuthErrorMessage(summaryText);

  return {
    ok,
    needsHuman: needsHuman || undefined,
    shopId: plan.shopId,
    shopName: plan.shopName,
    requestId: plan.requestId,
    deleted,
    notDeleted,
    attempted,
    verified,
    stopped,
    reportedToHub,
    summaryText,
    message: summaryText
  };
}

export interface ExecuteReconfirmDeleteLiveDepsOptions {
  core?: SellerSyncDeleteCore;
  cds: string;
  fetchJson: (url: string) => Promise<unknown>;
  getUnconfirmed: (shopId: number) => Promise<HubUnconfirmedResult>;
  reportResult: (
    shopId: number,
    requestId: number,
    body: DeleteResultRequestDto
  ) => Promise<DeleteResultResponseDto>;
  executor?: string | null;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  progress?: (text: string) => void;
  signal?: AbortSignal;
}

export async function executeReconfirmDeleteLiveWithDeps(
  opts: ExecuteReconfirmDeleteLiveDepsOptions
): Promise<DeleteLiveRunResultDto> {
  if (opts.signal?.aborted) {
    return {
      ok: false,
      stopped: true,
      reportedToHub: false,
      message: 'Đã dừng bởi người dùng'
    };
  }
  const core = opts.core ?? loadVendorDeleteLiveCore();
  const sleepFn = opts.sleep ?? ((ms: number) => sleepOrReject(ms, opts.signal));

  opts.progress?.('Đang đọc lại danh sách live và bản nháp để xác nhận...');
  let res: CoreReconfirmResult;
  try {
    res = await core.reconfirmDeleteLive({
      fetchJson: opts.fetchJson,
      cds: opts.cds,
      getUnconfirmed: opts.getUnconfirmed,
      sleep: sleepFn,
      log: opts.log,
      progress: (p) => {
        if (p?.text) opts.progress?.(p.text);
      }
    });
  } catch (err) {
    if (opts.signal?.aborted) {
      return {
        ok: false,
        stopped: true,
        reportedToHub: false,
        message: 'Đã dừng bởi người dùng'
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      needsHuman: isHumanAuthErrorMessage(msg) || undefined,
      reportedToHub: false,
      summaryText: msg,
      message: msg
    };
  }

  if (opts.signal?.aborted) {
    return {
      ok: false,
      stopped: true,
      reportedToHub: false,
      message: 'Đã dừng bởi người dùng'
    };
  }

  if (!res.ok) {
    const needsHuman = isHumanAuthErrorMessage(res.error);
    return {
      ok: false,
      needsHuman: needsHuman || undefined,
      reportedToHub: false,
      summaryText: res.error,
      message: res.error
    };
  }

  if (res.none) {
    const msg = 'Không có yêu cầu xoá cần xác nhận lại trên Hub.';
    return {
      ok: true,
      shopId: res.shopId ?? null,
      shopName: res.shopName ?? null,
      deleted: 0,
      notDeleted: 0,
      attempted: 0,
      verified: false,
      stopped: false,
      reportedToHub: false,
      summaryText: msg,
      message: msg
    };
  }

  if (opts.signal?.aborted) {
    return {
      ok: false,
      stopped: true,
      reportedToHub: false,
      message: 'Đã dừng bởi người dùng'
    };
  }

  try {
    await opts.reportResult(res.shopId, res.requestId, {
      deletedItemIds: res.report.deletedItemIds,
      notDeletedItemIds: res.report.notDeletedItemIds,
      attemptedItemIds: res.report.attemptedItemIds,
      verified: res.report.verified,
      stopped: res.report.stopped,
      message: res.report.message,
      executor: opts.executor ?? null
    });
    return {
      ok: true,
      shopId: res.shopId,
      shopName: res.shopName,
      requestId: res.requestId,
      deleted: res.deleted,
      notDeleted: res.notDeleted,
      attempted: res.attempted,
      verified: true,
      stopped: false,
      reportedToHub: true,
      summaryText: res.report.message,
      message: res.report.message
    };
  } catch (err) {
    const errMsg = `${res.report.message}\nLỗi báo Hub: ${err instanceof Error ? err.message : String(err)}`;
    return {
      ok: false,
      shopId: res.shopId,
      shopName: res.shopName,
      requestId: res.requestId,
      deleted: res.deleted,
      notDeleted: res.notDeleted,
      attempted: res.attempted,
      verified: true,
      stopped: false,
      reportedToHub: false,
      summaryText: errMsg,
      message: errMsg
    };
  }
}

export interface WebContentsDeleteLiveTransport {
  readCds: () => Promise<string | null>;
  fetchJson: (url: string) => Promise<unknown>;
  postJson: (url: string, body: unknown) => Promise<{ status: number; json: unknown }>;
  bridgePing: () => Promise<boolean>;
}

export function createWebContentsDeleteLiveTransport(
  wc: WebContents,
  sessionManager: SessionManager,
  partitionKey: string,
  signal?: AbortSignal
): WebContentsDeleteLiveTransport {
  const readCds = async (): Promise<string | null> => {
    const fromJar = await sessionManager.readShopeeCookie(partitionKey, 'SPC_CDS');
    if (fromJar) return fromJar;
    if (wc.isDestroyed()) return null;
    const fromDoc = (await wc.executeJavaScript(
      `(() => {
        const m = (document.cookie || "").match(/(?:^|;\\s*)SPC_CDS=([^;]*)/);
        if (!m) return null;
        try { return decodeURIComponent(m[1]); } catch { return m[1]; }
      })()`,
      true
    )) as string | null;
    return fromDoc || null;
  };

  const bridgePing = async (): Promise<boolean> => {
    if (signal?.aborted) return false;
    if (wc.isDestroyed()) return false;
    if (!isBanhangUrl(wc.getURL())) return false;
    try {
      return Boolean(await wc.executeJavaScript('typeof window.fetch === "function"', true));
    } catch {
      return false;
    }
  };

  const fetchJson = async (targetUrl: string): Promise<unknown> => {
    if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
    if (wc.isDestroyed()) throw new Error('Tab đã đóng');
    let parsed: URL;
    try {
      parsed = new URL(targetUrl);
    } catch {
      throw new Error('URL gọi Shopee không hợp lệ');
    }
    if (parsed.origin !== SHOPEE_ORIGIN) {
      throw new Error(`URL ngoài Seller Centre: ${parsed.origin}`);
    }
    const apiPath = parsed.pathname;
    const out = (await wc.executeJavaScript(
      `(async () => {
        try {
          const res = await window.fetch(${JSON.stringify(targetUrl)}, {
            method: "GET",
            credentials: "include",
            redirect: "manual",
            headers: {
              accept: "application/json, text/plain, */*",
              "caller-source": "local_pc",
              locale: "vi"
            }
          });
          if (res.type === "opaqueredirect") {
            return { ok: false, error: "Shopee chuyển hướng (cần đăng nhập hoặc xác minh)" };
          }
          if (res.status === 401) {
            return { ok: false, error: "HTTP 401 — cần đăng nhập lại Seller Centre" };
          }
          if (res.status === 429) {
            return { ok: false, error: "Shopee đang giới hạn tần suất (HTTP 429) — chờ vài phút rồi chạy lại phần còn lại" };
          }
          if (res.status === 403) {
            return { ok: false, error: "Shopee chặn lệnh (403) — thử F5 tab Seller Centre rồi chạy lại" };
          }
          if (!res.ok) {
            return { ok: false, error: "HTTP " + res.status };
          }
          const json = await res.json();
          return { ok: true, json };
        } catch (e) {
          return { ok: false, error: String(e && e.message ? e.message : e) };
        }
      })()`,
      true
    )) as { ok: true; json: unknown } | { ok: false; error: string };

    if (!out.ok) {
      const err = new Error(out.error) as Error & { apiPath?: string };
      err.apiPath = apiPath;
      throw err;
    }
    return out.json;
  };

  const postJson = async (
    targetUrl: string,
    body: unknown
  ): Promise<{ status: number; json: unknown }> => {
    if (signal?.aborted) throw new Error('Đã dừng bởi người dùng');
    if (wc.isDestroyed()) throw new Error('Tab đã đóng');
    const check = validateDeleteLivePostRequest(targetUrl, body);
    if (!check.ok) {
      throw new Error(check.error);
    }
    const safeBody = { product_id_list: check.productIds };
    const out = (await wc.executeJavaScript(
      `(async () => {
        const url = ${JSON.stringify(targetUrl)};
        const payload = ${JSON.stringify(safeBody)};
        const parsed = new URL(url);
        if (parsed.origin !== ${JSON.stringify(SHOPEE_ORIGIN)} || parsed.pathname !== ${JSON.stringify(DELETE_LIVE_PATH)}) {
          throw new Error("Từ chối POST ngoài endpoint xoá SP");
        }
        const headers = {
          "caller-source": "local_pc",
          locale: "vi",
          "Content-Type": "application/json;charset=UTF-8"
        };
        const readStorageVal = (key) => {
          try {
            const v1 = window.localStorage.getItem(key);
            if (typeof v1 === "string" && v1.trim()) return v1.trim();
          } catch {}
          try {
            const v2 = window.sessionStorage.getItem(key);
            if (typeof v2 === "string" && v2.trim()) return v2.trim();
          } catch {}
          return null;
        };
        const feSession = readStorageVal("sc-fe-session");
        if (feSession) headers["sc-fe-session"] = feSession;
        const feVer = readStorageVal("sc-fe-ver");
        if (feVer) headers["sc-fe-ver"] = feVer;

        const res = await window.fetch(url, {
          method: "POST",
          credentials: "include",
          redirect: "manual",
          headers,
          body: JSON.stringify(payload)
        });
        if (res.type === "opaqueredirect") {
          throw new Error("Shopee chuyển hướng (cần đăng nhập hoặc xác minh)");
        }
        const text = await res.text();
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = null; }
        return { status: res.status, json };
      })()`,
      true
    )) as { status: number; json: unknown };

    return out;
  };

  return { readCds, fetchJson, postJson, bridgePing };
}

function makeSidecarHubBridge(sidecar: SidecarClient, executor: string) {
  return {
    getPending: async (shopId: number): Promise<HubPendingResult> => {
      try {
        const res = await sidecar.pmGetDeletePending(shopId);
        if (!res.found) {
          if (res.errorMessage || res.errorCode) {
            return { ok: false, reason: res.errorMessage || res.errorCode || 'Hub từ chối yêu cầu xoá' };
          }
          return { ok: true, none: true };
        }
        return { ok: true, pending: res };
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
    },
    getCurrent: async (shopId: number): Promise<HubCurrentResult> => {
      try {
        const cur = await sidecar.pmGetDeleteCurrent(shopId);
        if (!cur) return { ok: true, none: true };
        return { ok: true, current: cur };
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
    },
    getUnconfirmed: async (shopId: number): Promise<HubUnconfirmedResult> => {
      try {
        const res = await sidecar.pmGetDeleteUnconfirmed(shopId);
        if (!res.found) return { ok: true, none: true };
        return { ok: true, unconfirmed: res };
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
    },
    claim: async (shopId: number, requestId: number): Promise<HubClaimResult> => {
      try {
        const res = await sidecar.pmClaimDeleteRequest(shopId, requestId, executor);
        return { ok: true, executor: res.executor, claimUntil: res.claimUntil };
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
    },
    reportResult: (shopId: number, requestId: number, body: DeleteResultRequestDto) =>
      sidecar.pmReportDeleteResult(shopId, requestId, body)
  };
}

interface EnsureShopTabDeps {
  tabManager: TabManager;
  profile: BrowserProfileDto;
  rowKey: string;
  openShopFn: (rowKey: string) => Promise<FlowActionResult>;
}

async function resolveShopTab(deps: EnsureShopTabDeps): Promise<{
  ok: true;
  tabId: string;
  openedTemp: boolean;
  sameTab: boolean;
} | { ok: false; needsHuman?: boolean; tabId?: string; message: string }> {
  const rk = deps.rowKey.trim();
  if (rk) {
    const opened = await deps.openShopFn(rk);
    if (!opened.ok || !opened.tabId) {
      return {
        ok: false,
        needsHuman: opened.needsHuman,
        tabId: opened.tabId,
        message: opened.message
      };
    }
    return {
      ok: true,
      tabId: opened.tabId,
      openedTemp: true,
      sameTab: opened.sameTab === true
    };
  }
  const activeId = deps.tabManager.getActiveTabIdForProfile(deps.profile.id, deps.profile.lane);
  const activeTab = activeId ? deps.tabManager.getTab(activeId) : null;
  if (activeTab && isBanhangUrl(activeTab.state.url) && !isShopPickerUrl(activeTab.state.url)) {
    return { ok: true, tabId: activeTab.state.id, openedTemp: false, sameTab: false };
  }
  return { ok: false, message: 'Chưa mở tab shop hợp lệ để chạy thao tác.' };
}

export interface RunDeleteLiveForShopOptions {
  sidecar: SidecarClient;
  sessionManager: SessionManager;
  tabManager: TabManager;
  profile: BrowserProfileDto;
  rowKey: string;
  shopId: number;
  openShopFn: (rowKey: string) => Promise<FlowActionResult>;
  options?: { typedCount?: string; syncAfter?: boolean; pushToHub?: boolean };
  onProgress?: (state: FlowProgressState) => void;
  onLog: (level: LogLevel, source: string, message: string) => void;
  onShopsChanged?: (profileId: number) => void;
  signal: AbortSignal;
}

export async function runDeleteLiveForShop(
  opts: RunDeleteLiveForShopOptions
): Promise<DeleteLiveRunResultDto> {
  const {
    sidecar,
    sessionManager,
    tabManager,
    profile,
    rowKey,
    shopId,
    openShopFn,
    options,
    onProgress,
    onLog,
    onShopsChanged,
    signal
  } = opts;
  const logPrefix = `[${profile.name} · #${shopId}] `;

  onProgress?.({
    running: true,
    action: 'productMan:runDeleteLive',
    message: `${logPrefix}Đang mở/chuyển sang shop #${shopId}...`
  });

  const target = await resolveShopTab({ tabManager, profile, rowKey, openShopFn });
  if (!target.ok) {
    return { ok: false, needsHuman: target.needsHuman, shopId, message: target.message };
  }

  let keepForHuman = false;
  try {
    const wc = tabManager.getWebContents(target.tabId);
    if (!wc) {
      return { ok: false, shopId, message: 'Tab shop không tồn tại hoặc đã đóng.' };
    }
    const alert = classifyShopeeTabAlert(wc.getURL());
    if (alert) {
      keepForHuman = true;
      tabManager.activateTab(target.tabId);
      return { ok: false, shopId, needsHuman: true, message: alertMessage(alert) };
    }

    const info = await readShopInfoOnly(wc, sessionManager, profile.partitionKey, {
      expectedShopId: shopId,
      signal,
      onLog,
      logPrefix
    });
    if (!info.ok || info.shopId !== shopId) {
      const errText = info.error || `Không xác nhận được đúng shop #${shopId}.`;
      const needsHuman = isHumanAuthErrorMessage(errText);
      if (needsHuman) {
        keepForHuman = true;
        tabManager.activateTab(target.tabId);
      }
      return { ok: false, shopId, needsHuman: needsHuman || undefined, message: errText };
    }

    const transport = createWebContentsDeleteLiveTransport(
      wc,
      sessionManager,
      profile.partitionKey,
      signal
    );
    const cds = await transport.readCds();
    if (!cds) {
      keepForHuman = true;
      tabManager.activateTab(target.tabId);
      return {
        ok: false,
        shopId,
        shopName: info.shopName ?? null,
        needsHuman: true,
        message: 'Không đọc được cookie SPC_CDS — đăng nhập lại Seller Centre rồi thử lại.'
      };
    }

    const hubCfg = await sidecar.getHubConfig();
    const executor = buildExecutorId(hubCfg.machineCode);
    const bridge = makeSidecarHubBridge(sidecar, executor);

    const res = await executeDeleteLiveWithDeps({
      cds,
      fetchJson: transport.fetchJson,
      postJson: transport.postJson,
      bridgePing: transport.bridgePing,
      getPending: bridge.getPending,
      getCurrent: bridge.getCurrent,
      claim: bridge.claim,
      reportResult: bridge.reportResult,
      executor,
      typedCount: options?.typedCount,
      log: (line) => onLog('info', 'delete-live', `${logPrefix}${line}`),
      progress: (text) =>
        onProgress?.({
          running: true,
          action: 'productMan:runDeleteLive',
          message: `${logPrefix}${text}`,
          currentShop: info.shopName ?? `#${shopId}`
        }),
      signal
    });

    if (res.needsHuman) {
      keepForHuman = true;
      tabManager.activateTab(target.tabId);
    }

    let summaryText = res.summaryText ?? res.message;
    let finalOk = res.ok;
    let needsHuman = res.needsHuman;

    if (options?.syncAfter && res.verified && (res.deleted ?? 0) > 0 && !res.needsHuman && !signal.aborted) {
      onLog('info', 'delete-live', `${logPrefix}Đang đồng bộ lại SP sau khi xoá...`);
      const synced = await syncShopProductsReadOnly({
        sidecar,
        sessionManager,
        tabManager,
        profile,
        shopTabId: target.tabId,
        rowKey: rowKey || String(shopId),
        pushToHub: options.pushToHub === true,
        includeExtraLists: true,
        onLog,
        signal
      });
      summaryText = `${summaryText}\nĐồng bộ lại: ${synced.message}`;
      if (synced.needsHuman) {
        needsHuman = true;
        finalOk = false;
        keepForHuman = true;
      }
    }

    return {
      ...res,
      ok: finalOk,
      needsHuman,
      summaryText,
      message: summaryText
    };
  } finally {
    if (target.openedTemp && !keepForHuman) {
      const tab = tabManager.getTab(target.tabId);
      if (tab && !tab.state.attentionRequired) {
        if (target.sameTab) {
          const wc = tabManager.getWebContents(target.tabId);
          if (wc && !wc.isDestroyed() && !signal.aborted) {
            await wc.loadURL(getSellerReturnUrl(profile.loginType)).catch(() => undefined);
          }
        } else if (tab.state.role !== 'picker') {
          tabManager.closeTab(target.tabId);
        }
      }
    }
    onShopsChanged?.(profile.id);
  }
}

export interface RunReconfirmDeleteLiveForShopOptions {
  sidecar: SidecarClient;
  sessionManager: SessionManager;
  tabManager: TabManager;
  profile: BrowserProfileDto;
  rowKey: string;
  shopId: number;
  openShopFn: (rowKey: string) => Promise<FlowActionResult>;
  onProgress?: (state: FlowProgressState) => void;
  onLog: (level: LogLevel, source: string, message: string) => void;
  onShopsChanged?: (profileId: number) => void;
  signal: AbortSignal;
}

export async function runReconfirmDeleteLiveForShop(
  opts: RunReconfirmDeleteLiveForShopOptions
): Promise<DeleteLiveRunResultDto> {
  const {
    sidecar,
    sessionManager,
    tabManager,
    profile,
    rowKey,
    shopId,
    openShopFn,
    onProgress,
    onLog,
    onShopsChanged,
    signal
  } = opts;
  const logPrefix = `[${profile.name} · #${shopId}] `;

  onProgress?.({
    running: true,
    action: 'productMan:reconfirmDeleteLive',
    message: `${logPrefix}Đang mở/chuyển sang shop #${shopId} để xác nhận lại...`
  });

  const target = await resolveShopTab({ tabManager, profile, rowKey, openShopFn });
  if (!target.ok) {
    return { ok: false, needsHuman: target.needsHuman, shopId, message: target.message };
  }

  let keepForHuman = false;
  try {
    const wc = tabManager.getWebContents(target.tabId);
    if (!wc) {
      return { ok: false, shopId, message: 'Tab shop không tồn tại hoặc đã đóng.' };
    }
    const alert = classifyShopeeTabAlert(wc.getURL());
    if (alert) {
      keepForHuman = true;
      tabManager.activateTab(target.tabId);
      return { ok: false, shopId, needsHuman: true, message: alertMessage(alert) };
    }

    const info = await readShopInfoOnly(wc, sessionManager, profile.partitionKey, {
      expectedShopId: shopId,
      signal,
      onLog,
      logPrefix
    });
    if (!info.ok || info.shopId !== shopId) {
      const errText = info.error || `Không xác nhận được đúng shop #${shopId}.`;
      const needsHuman = isHumanAuthErrorMessage(errText);
      if (needsHuman) {
        keepForHuman = true;
        tabManager.activateTab(target.tabId);
      }
      return { ok: false, shopId, needsHuman: needsHuman || undefined, message: errText };
    }

    const transport = createWebContentsDeleteLiveTransport(
      wc,
      sessionManager,
      profile.partitionKey,
      signal
    );
    const cds = await transport.readCds();
    if (!cds) {
      keepForHuman = true;
      tabManager.activateTab(target.tabId);
      return {
        ok: false,
        shopId,
        shopName: info.shopName ?? null,
        needsHuman: true,
        message: 'Không đọc được cookie SPC_CDS — đăng nhập lại Seller Centre rồi thử lại.'
      };
    }

    const hubCfg = await sidecar.getHubConfig();
    const executor = buildExecutorId(hubCfg.machineCode);
    const bridge = makeSidecarHubBridge(sidecar, executor);

    const res = await executeReconfirmDeleteLiveWithDeps({
      cds,
      fetchJson: transport.fetchJson,
      getUnconfirmed: bridge.getUnconfirmed,
      reportResult: bridge.reportResult,
      executor,
      log: (line) => onLog('info', 'delete-live', `${logPrefix}${line}`),
      progress: (text) =>
        onProgress?.({
          running: true,
          action: 'productMan:reconfirmDeleteLive',
          message: `${logPrefix}${text}`,
          currentShop: info.shopName ?? `#${shopId}`
        }),
      signal
    });

    if (res.needsHuman) {
      keepForHuman = true;
      tabManager.activateTab(target.tabId);
    }

    return res;
  } finally {
    if (target.openedTemp && !keepForHuman) {
      const tab = tabManager.getTab(target.tabId);
      if (tab && !tab.state.attentionRequired) {
        if (target.sameTab) {
          const wc = tabManager.getWebContents(target.tabId);
          if (wc && !wc.isDestroyed() && !signal.aborted) {
            await wc.loadURL(getSellerReturnUrl(profile.loginType)).catch(() => undefined);
          }
        } else if (tab.state.role !== 'picker') {
          tabManager.closeTab(target.tabId);
        }
      }
    }
    onShopsChanged?.(profile.id);
  }
}
