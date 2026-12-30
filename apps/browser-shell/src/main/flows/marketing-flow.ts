import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type {
  LogLevel,
  MktBuildProgramPlanInput,
  MktFinalizeProgramRunInput,
  MktFinalizeShopItemDto,
  MktGlobalSettingsDto,
  MktLoaiNumber,
  MktProfileSummaryDto,
  MktProgramKind,
  MktProgramPlanDto,
  MktRecordShopResultInput,
  MktRunInput,
  MktRunStatusDto,
  MktShopInputDto,
  MktUpdateFlashSkuProgressInput
} from '@new-shopee-tools/shared-contracts';

import { sleepOrReject } from './flow-common';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const PROGRAM_PRIORITY_ORDER: Record<MktProgramKind, number> = {
  flash: 0,
  km: 1,
  combo: 2
};

export function programKindToLoai(kind: MktProgramKind): MktLoaiNumber {
  if (kind === 'km') return 0;
  if (kind === 'combo') return 1;
  return 2;
}

export function loaiToProgramKind(loai: MktLoaiNumber): MktProgramKind {
  if (loai === 0) return 'km';
  if (loai === 1) return 'combo';
  return 'flash';
}

/**
 * Sắp xếp thứ tự chạy chương trình đúng chuẩn: Flash Sale -> KM của Shop -> Combo Khuyến Mãi.
 */
export function sortProgramsByPriority(programs: readonly MktProgramKind[]): MktProgramKind[] {
  const seen = new Set<MktProgramKind>();
  const valid: MktProgramKind[] = [];
  for (const p of programs) {
    if ((p === 'flash' || p === 'km' || p === 'combo') && !seen.has(p)) {
      seen.add(p);
      valid.push(p);
    }
  }
  return valid.sort((a, b) => PROGRAM_PRIORITY_ORDER[a] - PROGRAM_PRIORITY_ORDER[b]);
}

export function resolveProgramsForProfile(
  input: MktRunInput,
  profileId: number
): MktProgramKind[] {
  if (input.diagnosticMode) return [input.diagnosticMode];
  if (
    input.programsByProfile &&
    Object.prototype.hasOwnProperty.call(input.programsByProfile, profileId)
  ) {
    return sortProgramsByPriority(input.programsByProfile[profileId] ?? []);
  }
  return sortProgramsByPriority(input.programs);
}

export function createIdleMktRunStatus(): MktRunStatusDto {
  return {
    running: false,
    runId: null,
    manual: true,
    currentProfileId: null,
    currentProfileName: null,
    currentProgram: null,
    currentShop: null,
    currentShopIndex: 0,
    totalShops: 0,
    completedShops: 0,
    skippedShops: 0,
    failedShops: 0,
    captcha: false,
    phaseText: 'Sẵn sàng',
    summaryText: '',
    ok: true,
    message: 'Sẵn sàng'
  };
}

export interface MarketingVendorMessage {
  action?: string;
  kind?: string;
  token?: string | number | null;
  message?: string;
  data?: string;
}

export interface MarketingAdapterHooks {
  onMessage: (obj: MarketingVendorMessage) => void;
  getTabInfo: (tabId: number) => Promise<{
    id: number;
    url: string;
    status: string;
    discarded: boolean;
  } | null>;
  execInWebContents: (
    tabId: number,
    func: (...args: unknown[]) => unknown,
    args: unknown[]
  ) => Promise<unknown>;
  ensureDbg: (tabId: number) => Promise<void>;
  trustedClick: (tabId: number, x: number, y: number) => Promise<void>;
  dbgSend: (
    target: { tabId?: number },
    method: string,
    params?: Record<string, unknown>
  ) => Promise<unknown>;
  dbgDetach?: (target: { tabId?: number }) => Promise<void>;
  sleepOverride?: (ms: number) => Promise<void>;
  getCookie?: (tabId: number | null, name: string) => Promise<string | null>;
}

export interface MarketingCtx {
  listTabId: number | null;
  shopTabId: number | null;
  lastTabUrls: string[];
  theHeTabShop: number;
  shopPageMap: Record<string, number>;
  workerShopTabs: Record<string, number>;
  theHeWorkerTabs: number;
}

export interface MarketingVendorModules {
  core: {
    ctx: MarketingCtx;
    configureMarketingAdapter: (hooks: MarketingAdapterHooks) => void;
    resetMarketingAdapter: () => void;
    createDefaultMarketingCtx?: () => MarketingCtx;
    runWithMarketingContext?: <T>(
      store: { ctx: MarketingCtx; hooks: MarketingAdapterHooks },
      fn: () => Promise<T>
    ) => Promise<T>;
  };
  exec: {
    pageInstallHelpers: () => void;
  };
  flowChung: Record<string, unknown>;
  flowKm: {
    doChayKm: (thamSo: Record<string, unknown>, token: string) => Promise<void>;
    doDumpKm: () => Promise<void>;
    [key: string]: unknown;
  };
  flowCombo: {
    doChayCombo: (thamSo: Record<string, unknown>, token: string) => Promise<void>;
    doDumpCombo: () => Promise<void>;
    [key: string]: unknown;
  };
  flowFlash: {
    doChayFlashSale: (thamSo: Record<string, unknown>, token: string) => Promise<void>;
    doDumpFlashSale: (shop?: string) => Promise<void>;
    [key: string]: unknown;
  };
}

export function resolveMarketingVendorDir(): string {
  const candidates = [
    resolve(__dirname, 'flows/vendor/marketing'),
    resolve(__dirname, 'vendor/marketing'),
    resolve(__dirname, '../flows/vendor/marketing'),
    resolve(process.cwd(), 'out/main/flows/vendor/marketing'),
    resolve(process.cwd(), 'src/main/flows/vendor/marketing')
  ];
  for (const dir of candidates) {
    if (
      existsSync(join(dir, 'core.js')) &&
      existsSync(join(dir, 'flow-chung.js')) &&
      existsSync(join(dir, 'flow-km.js')) &&
      existsSync(join(dir, 'flow-combo.js')) &&
      existsSync(join(dir, 'flow-flashsale.js'))
    ) {
      return dir;
    }
  }
  throw new Error(`Không tìm thấy thư mục vendor/marketing. Đã thử: ${candidates.join(', ')}`);
}

async function importEsmFile<T>(filePath: string): Promise<T> {
  const url = pathToFileURL(filePath).href;
  return (await import(/* @vite-ignore */ url)) as T;
}

let cachedVendorModules: MarketingVendorModules | null = null;

export async function loadMarketingVendorModules(forceReload = false): Promise<MarketingVendorModules> {
  if (cachedVendorModules && !forceReload) {
    return cachedVendorModules;
  }
  const vendorDir = resolveMarketingVendorDir();
  const [core, exec, flowChung, flowKm, flowCombo, flowFlash] = await Promise.all([
    importEsmFile<MarketingVendorModules['core']>(join(vendorDir, 'core.js')),
    importEsmFile<MarketingVendorModules['exec']>(join(vendorDir, 'exec.js')),
    importEsmFile<MarketingVendorModules['flowChung']>(join(vendorDir, 'flow-chung.js')),
    importEsmFile<MarketingVendorModules['flowKm']>(join(vendorDir, 'flow-km.js')),
    importEsmFile<MarketingVendorModules['flowCombo']>(join(vendorDir, 'flow-combo.js')),
    importEsmFile<MarketingVendorModules['flowFlash']>(join(vendorDir, 'flow-flashsale.js'))
  ]);
  cachedVendorModules = { core, exec, flowChung, flowKm, flowCombo, flowFlash };
  return cachedVendorModules;
}

export interface MarketingFlowSidecarApi {
  mktGetSettings: () => Promise<MktGlobalSettingsDto>;
  mktListProfiles: () => Promise<MktProfileSummaryDto[]>;
  mktBuildProgramPlan: (input: MktBuildProgramPlanInput) => Promise<MktProgramPlanDto>;
  mktRecordShopResult: (input: MktRecordShopResultInput) => Promise<unknown>;
  mktUpdateFlashSkuProgress: (input: MktUpdateFlashSkuProgressInput) => Promise<unknown>;
  mktFinalizeProgramRun: (input: MktFinalizeProgramRunInput) => Promise<unknown>;
}

export type MarketingShopEntry = MktShopInputDto & { rowKey: string };

export interface MarketingFlowDeps {
  sidecar: MarketingFlowSidecarApi;
  ensurePickerAndReadShops: (
    profile: MktProfileSummaryDto,
    signal: AbortSignal
  ) => Promise<{
    ok: boolean;
    needsHuman?: boolean;
    message: string;
    shops?: MarketingShopEntry[];
  }>;
  openShopTab: (
    profileId: number,
    rowKey: string,
    signal: AbortSignal
  ) => Promise<{
    ok: boolean;
    tabId?: string;
    sameTab?: boolean;
    needsHuman?: boolean;
    message: string;
  }>;
  closeShopTab: (tabId: string, sameTab: boolean) => Promise<void>;
  getTabUrl: (tabId: string) => string;
  execInWebContents: (
    tabId: string,
    func: (...args: unknown[]) => unknown,
    args: unknown[]
  ) => Promise<unknown>;
  ensureDbg: (tabId: string) => Promise<void>;
  trustedClick: (tabId: string, x: number, y: number) => Promise<void>;
  dbgSend: (
    tabId: string,
    method: string,
    params?: Record<string, unknown>
  ) => Promise<unknown>;
  dbgDetach?: (tabId: string) => Promise<void>;
  getCookie?: (profileId: number, name: string) => Promise<string | null>;
  markTabAttention?: (tabId: string, reason: 'verify' | 'login') => void;
  onProfileNeedsHuman?: (profileId: number, reason: 'login' | 'verify') => void;
  isSubaccountBusyByProductMan?: (subaccountUser: string | null) => boolean;
  onStatusChange?: (status: MktRunStatusDto) => void;
  onLog?: (level: LogLevel, source: string, message: string) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  getProfileSignal?: (profileId: number) => AbortSignal;
  getProfileAbortReason?: (profileId: number) => 'verify' | 'login' | null;
  now?: () => number;
  random?: () => number;
  vendorModules?: MarketingVendorModules;
  signal?: AbortSignal;
}

interface ParsedVendorResult {
  soSanPham?: number;
  soKhungDaTao?: number;
  soTaiChe?: number;
  daTao?: boolean;
  boQua?: string | null;
  ngayMaiKhongDo?: boolean;
  captcha?: boolean;
  canhBao?: string[];
  buocHong?: Array<{ ten?: string; loi?: string | null }>;
  itemIdsDaChay?: string[];
  skuDaResetChuKy?: boolean;
  buoc?: Array<{ ten?: string; ok?: boolean; loi?: string | null; captcha?: boolean }>;
  ketQua?: {
    soSanPham?: number;
    daTao?: boolean;
    boQua?: string | null;
    canhBao?: string[];
    captcha?: boolean;
  };
}

function defaultSleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolveSleep) => {
    if (signal?.aborted) {
      resolveSleep();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolveSleep();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolveSleep();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function programLabel(kind: MktProgramKind): string {
  if (kind === 'flash') return 'Flash Sale';
  if (kind === 'km') return 'KM của Shop';
  return 'Combo Khuyến Mãi';
}

function pickRestMs(
  settings: MktGlobalSettingsDto,
  randomFn: () => number
): number {
  const minSec = Math.max(0, Number.isFinite(settings.restMinSeconds) ? settings.restMinSeconds : 0);
  const maxSec = Math.max(minSec, Number.isFinite(settings.restMaxSeconds) ? settings.restMaxSeconds : minSec);
  if (maxSec <= 0) return 0;
  const r = Math.min(0.999999, Math.max(0, randomFn()));
  return Math.round((minSec + r * (maxSec - minSec)) * 1000);
}

function safeJsonParse<T>(raw: string | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function summarizeError(parsed: ParsedVendorResult | null, fallback?: string | null): string | null {
  if (parsed?.buocHong && parsed.buocHong.length > 0) {
    const first = parsed.buocHong[0];
    const name = first.ten ? `${first.ten}: ` : '';
    return `${name}${first.loi || 'lỗi không rõ'}`;
  }
  const failedStep = parsed?.buoc?.find((b) => b && b.ok === false);
  if (failedStep) {
    const name = failedStep.ten ? `${failedStep.ten}: ` : '';
    return `${name}${failedStep.loi || 'lỗi không rõ'}`;
  }
  return fallback || null;
}

export async function runMarketingFlow(
  input: MktRunInput,
  deps: MarketingFlowDeps
): Promise<MktRunStatusDto> {
  const signal = deps.signal ?? new AbortController().signal;
  const sleepFn = deps.sleep ?? defaultSleepAbortable;
  const nowFn = deps.now ?? (() => Date.now());
  const randomFn = deps.random ?? (() => Math.random());
  const log = (level: LogLevel, message: string) => {
    deps.onLog?.(level, 'marketing', message);
  };

  const isDiagnostic = Boolean(input.diagnosticMode);
  const orderedPrograms = isDiagnostic && input.diagnosticMode
    ? [input.diagnosticMode]
    : sortProgramsByPriority(input.programs);

  const runId = `mkt-${randomUUID()}`;
  let status: MktRunStatusDto = {
    ...createIdleMktRunStatus(),
    running: true,
    runId,
    manual: input.manual,
    phaseText: isDiagnostic
      ? `Chuẩn bị dò DOM ${programLabel(input.diagnosticMode!)}...`
      : 'Đang chuẩn bị chạy Marketing...',
    message: 'Đang khởi chạy...'
  };
  const emitStatus = (patch: Partial<MktRunStatusDto>) => {
    status = { ...status, ...patch };
    deps.onStatusChange?.({ ...status });
  };
  emitStatus({});

  const hasAnyProgramToRun =
    Boolean(input.diagnosticMode) ||
    orderedPrograms.length > 0 ||
    input.profileIds.some((pid) => resolveProgramsForProfile(input, pid).length > 0);
  if (!hasAnyProgramToRun) {
    const msg = 'Chưa chọn chương trình nào (Flash Sale / KM / Combo).';
    log('warn', msg);
    emitStatus({ running: false, ok: false, phaseText: msg, summaryText: msg, message: msg });
    return status;
  }

  const vendor = deps.vendorModules ?? (await loadMarketingVendorModules());
  const settings = await deps.sidecar.mktGetSettings();
  const allProfiles = await deps.sidecar.mktListProfiles();
  const profileMap = new Map<number, MktProfileSummaryDto>(allProfiles.map((p) => [p.profileId, p]));

  const targets = input.profileIds
    .map((id) => profileMap.get(id))
    .filter((p): p is MktProfileSummaryDto => Boolean(p));

  if (targets.length === 0) {
    const msg = 'Không tìm thấy hồ sơ Marketing hợp lệ để chạy.';
    log('warn', msg);
    emitStatus({ running: false, ok: false, phaseText: msg, summaryText: msg, message: msg });
    return status;
  }

  // Shared monotonic virtual tabId allocator; each worker keeps its own map & context via AsyncLocalStorage
  let nextVirtualTabId = 1;
  const supportsAls =
    typeof vendor.core.runWithMarketingContext === 'function' &&
    typeof vendor.core.createDefaultMarketingCtx === 'function';
  const concurrency = !supportsAls || isDiagnostic
    ? 1
    : Math.max(1, Math.min(4, Math.floor(Number(settings.parallelCount) || 1), targets.length));

  let totalCreated = 0;
  let totalSkipped = 0;
  let totalFailed = 0;
  let anyProfileCaptcha = false;
  let globalAborted = false;
  let conflictSkippedProfiles = 0;
  let cutoffHit = false;
  let lastActiveProgram: MktProgramKind | null = null;
  let nextTargetIndex = 0;

  const executeProfile = async (profile: MktProfileSummaryDto): Promise<void> => {
    const profileSignal = deps.getProfileSignal?.(profile.profileId) ?? signal;
    const isProfileOrRunAborted = () => profileSignal.aborted || signal.aborted;
    let profileCaptcha = false;
    let profileAborted = false;
    let reportedNeedsHuman = false;
    const notifyNeedsHuman = (reason: 'login' | 'verify') => {
      if (reportedNeedsHuman) return;
      reportedNeedsHuman = true;
      deps.onProfileNeedsHuman?.(profile.profileId, reason);
    };

    const workerCtx = supportsAls
      ? vendor.core.createDefaultMarketingCtx!()
      : vendor.core.ctx;
    const virtualToRealTab = new Map<number, string>();
    const registerVirtualTab = (realTabId: string): number => {
      const vid = nextVirtualTabId++;
      virtualToRealTab.set(vid, realTabId);
      return vid;
    };
    const resolveRealTab = (vid: number | undefined): string | null => {
      if (vid == null) return null;
      return virtualToRealTab.get(vid) ?? null;
    };

    const activeProfileId = profile.profileId;
    let activeRealTabId: string | null = null;
    let activeShopKey = '';
    let activeToken = '';
    let activeCaptcha = false;
    let activeVendorResult: ParsedVendorResult | null = null;
    let pendingSkuCommits: Promise<void>[] = [];

    const workerHooks: MarketingAdapterHooks = {
      onMessage: (obj) => {
        if (!obj || typeof obj !== 'object') return;
        if (obj.action === 'captcha') {
          activeCaptcha = true;
          profileCaptcha = true;
          anyProfileCaptcha = true;
          status = { ...status, captcha: true };
          notifyNeedsHuman('verify');
          log('error', `[${profile.name}] Phát hiện xác minh/captcha (/verify): ${obj.message ?? ''}`);
          if (activeRealTabId) {
            deps.markTabAttention?.(activeRealTabId, 'verify');
          }
          return;
        }
        if (obj.action === 'progress') {
          if (obj.message) {
            const prefix = `[${profile.name}]`;
            const prefixedMsg = obj.message.startsWith(prefix)
              ? obj.message
              : `${prefix} ${obj.message}`;
            log('info', prefixedMsg);
            emitStatus({ phaseText: prefixedMsg });
          }
          return;
        }
        if (obj.action === 'pageData') {
          if (obj.kind === 'flashSkuTienDo') {
            if (obj.token !== undefined && obj.token !== null && String(obj.token) !== activeToken) {
              return;
            }
            const payload = safeJsonParse<{ itemIdsDaChay?: string[]; skuDaResetChuKy?: boolean }>(obj.data);
            if (payload && activeProfileId > 0 && activeShopKey) {
              const p = Promise.resolve(
                deps.sidecar.mktUpdateFlashSkuProgress({
                  profileId: activeProfileId,
                  shopKey: activeShopKey,
                  itemIdsDaChay: payload.itemIdsDaChay ?? [],
                  skuDaResetChuKy: Boolean(payload.skuDaResetChuKy)
                })
              )
                .then(() => undefined)
                .catch((err) => {
                  log(
                    'warn',
                    `[${profile.name}] Không lưu được tiến độ SKU Flash (${activeShopKey}): ${err instanceof Error ? err.message : String(err)}`
                  );
                });
              pendingSkuCommits.push(p);
            }
            return;
          }
          if (
            obj.kind === 'kmKetQua' ||
            obj.kind === 'flashKetQua' ||
            obj.kind === 'kmDump' ||
            obj.kind === 'flashDump'
          ) {
            const isDump = obj.kind === 'kmDump' || obj.kind === 'flashDump';
            if (
              !isDump &&
              obj.token !== undefined &&
              obj.token !== null &&
              String(obj.token) !== activeToken
            ) {
              log('warn', `[${profile.name}] Bỏ qua gói ${obj.kind} sai token (${String(obj.token)} != ${activeToken})`);
              return;
            }
            const parsed = safeJsonParse<ParsedVendorResult>(obj.data);
            if (parsed) {
              activeVendorResult = parsed;
              if (parsed.captcha || parsed.ketQua?.captcha) {
                activeCaptcha = true;
                profileCaptcha = true;
                anyProfileCaptcha = true;
                status = { ...status, captcha: true };
                notifyNeedsHuman('verify');
              }
            }
          }
        }
      },
      getTabInfo: async (vid) => {
        const realId = resolveRealTab(vid);
        if (!realId) return null;
        return {
          id: vid,
          url: deps.getTabUrl(realId),
          status: 'complete',
          discarded: false
        };
      },
      execInWebContents: async (vid, func, args) => {
        if (isProfileOrRunAborted()) throw new Error('Đã dừng bởi người dùng');
        const realId = resolveRealTab(vid);
        if (!realId) {
          throw new Error(`Không tìm thấy tab shop ảo #${vid}`);
        }
        return deps.execInWebContents(realId, func, args);
      },
      ensureDbg: async (vid) => {
        if (isProfileOrRunAborted()) throw new Error('Đã dừng bởi người dùng');
        const realId = resolveRealTab(vid);
        if (!realId) throw new Error(`Không tìm thấy tab shop ảo #${vid} để gắn debugger`);
        await deps.ensureDbg(realId);
      },
      trustedClick: async (vid, x, y) => {
        if (isProfileOrRunAborted()) throw new Error('Đã dừng bởi người dùng');
        const realId = resolveRealTab(vid);
        if (!realId) throw new Error(`Không tìm thấy tab shop ảo #${vid} để trustedClick`);
        await deps.trustedClick(realId, x, y);
      },
      dbgSend: async (target, method, params) => {
        if (isProfileOrRunAborted()) throw new Error('Đã dừng bởi người dùng');
        const realId = resolveRealTab(target?.tabId ?? workerCtx.shopTabId ?? undefined);
        if (!realId) throw new Error('Không tìm thấy tab shop để dbgSend');
        return deps.dbgSend(realId, method, params);
      },
      dbgDetach: async (target) => {
        const realId = resolveRealTab(target?.tabId ?? workerCtx.shopTabId ?? undefined);
        if (!realId || !deps.dbgDetach) return;
        await deps.dbgDetach(realId);
      },
      sleepOverride: (ms) =>
        deps.sleep ? deps.sleep(ms, profileSignal) : sleepOrReject(ms, profileSignal),
      getCookie: async (_vid, name) => {
        if (!deps.getCookie || activeProfileId <= 0) return null;
        return deps.getCookie(activeProfileId, name);
      }
    };

    const runProfileBody = async (): Promise<void> => {
      emitStatus({
        currentProfileId: profile.profileId,
        currentProfileName: profile.name,
        currentProgram: null,
        currentShop: null,
        phaseText: `[${profile.name}] Đang kiểm tra điều kiện chạy...`
      });

      // Product Man conflict guard
      if (
        profile.subaccountUser &&
        deps.isSubaccountBusyByProductMan?.(profile.subaccountUser)
      ) {
        conflictSkippedProfiles++;
        const msg = `[${profile.name}] Bỏ qua: subaccount "${profile.subaccountUser}" đang bận ở Product Man.`;
        log('warn', msg);
        emitStatus({ phaseText: msg });
        return;
      }

      const profilePrograms = resolveProgramsForProfile(input, profile.profileId);
      if (profilePrograms.length === 0) {
        const msg = `[${profile.name}] Bỏ qua: chưa tick chương trình nào (Flash Sale / KM / Combo).`;
        log('warn', msg);
        emitStatus({ phaseText: msg });
        return;
      }

      log('info', `[${profile.name}] Mở danh sách shop (/portal/shop)...`);
      const picker = await deps.ensurePickerAndReadShops(profile, profileSignal);
      if (isProfileOrRunAborted()) {
        profileAborted = true;
        if (signal.aborted) globalAborted = true;
        const abortReason = deps.getProfileAbortReason?.(profile.profileId);
        if (abortReason === 'login' || abortReason === 'verify') {
          notifyNeedsHuman(abortReason);
          if (abortReason === 'verify') {
            profileCaptcha = true;
            anyProfileCaptcha = true;
            emitStatus({ captcha: true });
          }
        }
        return;
      }
      if (!picker.ok) {
        if (picker.needsHuman) {
          const abortReason = deps.getProfileAbortReason?.(profile.profileId);
          notifyNeedsHuman(abortReason ?? 'login');
          profileCaptcha = true;
          anyProfileCaptcha = true;
          emitStatus({ captcha: true });
        }
        log('error', `[${profile.name}] Không mở/đọc được danh sách shop: ${picker.message}`);
        return;
      }

      for (const program of profilePrograms) {
        if (isProfileOrRunAborted()) {
          profileAborted = true;
          if (signal.aborted) globalAborted = true;
          return;
        }
        if (profileCaptcha) return;

        lastActiveProgram = program;
        const loai = programKindToLoai(program);
        const label = programLabel(program);

        emitStatus({
          currentProfileId: profile.profileId,
          currentProfileName: profile.name,
          currentProgram: program,
          currentShop: null,
          currentShopIndex: 0,
          totalShops: 0,
          phaseText: `[${profile.name}][${label}] Đang lập kế hoạch chạy...`
        });

        const plan = await deps.sidecar.mktBuildProgramPlan({
          profileId: profile.profileId,
          loai,
          customTenKm: input.customTenKm ?? null,
          customTenCombo: input.customTenCombo ?? null,
          customNgayBatDau: input.customNgayBatDau ?? null,
          shops: picker.shops
        });

        if (!plan.ok || plan.error) {
          const planErr = plan.error || 'Tham số chương trình không hợp lệ.';
          log('error', `[${profile.name}][${label}] Lỗi tham số: ${planErr}`);
          if (!isDiagnostic) {
            await deps.sidecar.mktFinalizeProgramRun({
              profileId: profile.profileId,
              loai,
              shops: [],
              captcha: false,
              loi: planErr,
              hetKhung: false,
              soShopChuaChay: plan.shops.length,
              ngayDich: plan.ngayDichFlash,
              soShopTungThay: program === 'flash' ? plan.flashSoShopTungThay : null,
              isAutoRun: !input.manual
            });
          }
          continue;
        }

        const pendingShops = isDiagnostic ? plan.shops.slice(0, 1) : plan.shops;
        emitStatus({
          currentShopIndex: 0,
          totalShops: pendingShops.length,
          phaseText: `[${profile.name}][${label}] Cần chạy ${pendingShops.length} shop (đã xong ${plan.skippedDoneCount}).`
        });

        if (pendingShops.length === 0) {
          log('info', `[${profile.name}][${label}] Không còn shop nào cần chạy trong ngày ${plan.dayKey}.`);
          if (!isDiagnostic) {
            await deps.sidecar.mktFinalizeProgramRun({
              profileId: profile.profileId,
              loai,
              shops: [],
              captcha: false,
              loi: null,
              hetKhung: false,
              soShopChuaChay: 0,
              ngayDich: plan.ngayDichFlash,
              soShopTungThay: program === 'flash' ? plan.flashSoShopTungThay : null,
              isAutoRun: !input.manual
            });
          }
          continue;
        }

        const finalizedShops: MktFinalizeShopItemDto[] = [];
        let processedCount = 0;
        let hetKhung = false;
        let programCaptcha = false;
        let programError: string | null = null;
        let sawNgayMaiKhongDo = false;
        let hanChotDaCham: string | null = null;

        for (let i = 0; i < pendingShops.length; i++) {
          if (isProfileOrRunAborted()) {
            profileAborted = true;
            if (signal.aborted) globalAborted = true;
            break;
          }
          if (profileCaptcha) break;

          // Flash Sale auto cutoff (22:15)
          if (!input.manual && program === 'flash' && plan.hanChotIso) {
            const cutoffMs = Date.parse(plan.hanChotIso);
            if (Number.isFinite(cutoffMs) && nowFn() >= cutoffMs) {
              hetKhung = true;
              cutoffHit = true;
              hanChotDaCham = plan.hanChotIso;
              log('warn', `[${profile.name}][${label}] Đã qua giờ chốt ${plan.hanChotIso} — dừng mở shop mới.`);
              break;
            }
          }

          const shop = pendingShops[i];
          const shopDisplay = shop.shopName || shop.shopLogin || shop.shopKey;
          let shopError: string | null = null;
          activeShopKey = shop.shopKey;
          activeToken = `${profile.profileId}-${shop.shopKey}-${program}-${nowFn()}`;
          activeCaptcha = false;
          activeVendorResult = null;
          pendingSkuCommits = [];

          emitStatus({
            currentProfileId: profile.profileId,
            currentProfileName: profile.name,
            currentProgram: program,
            currentShop: shopDisplay,
            currentShopIndex: i + 1,
            totalShops: pendingShops.length,
            phaseText: `[${profile.name}][${label}] (${i + 1}/${pendingShops.length}) Đang mở shop ${shopDisplay}...`
          });

          const openRes = await deps.openShopTab(profile.profileId, shop.rowKey, profileSignal);
          if (isProfileOrRunAborted()) {
            profileAborted = true;
            if (signal.aborted) globalAborted = true;
            const abortReason = deps.getProfileAbortReason?.(profile.profileId);
            if (abortReason === 'login' || abortReason === 'verify') {
              notifyNeedsHuman(abortReason);
            }
            break;
          }
          if (!openRes.ok || !openRes.tabId) {
            processedCount++;
            totalFailed++;
            const msg = openRes.message || 'Không mở được tab shop';
            if (openRes.needsHuman) {
              notifyNeedsHuman('verify');
              programCaptcha = true;
              profileCaptcha = true;
              anyProfileCaptcha = true;
              emitStatus({ captcha: true });
            }
            log('error', `[${profile.name}][${label}] ${shopDisplay}: ${msg}`);
            finalizedShops.push({
              shopKey: shop.shopKey,
              shopName: shop.shopName,
              shopLogin: shop.shopLogin,
              daTao: false,
              soSanPham: 0,
              soKhungDaTao: 0,
              soTaiChe: 0,
              captcha: Boolean(openRes.needsHuman),
              loi: msg,
              canhBao: []
            });
            if (!isDiagnostic) {
              await deps.sidecar.mktRecordShopResult({
                profileId: profile.profileId,
                loai,
                shopKey: shop.shopKey,
                dayKey: plan.dayKey,
                ngayDich: plan.ngayDichFlash,
                shopName: shop.shopName,
                shopLogin: shop.shopLogin,
                soSanPham: 0,
                soKhungDaTao: 0,
                soTaiChe: 0,
                daTao: false,
                captcha: Boolean(openRes.needsHuman),
                loi: msg,
                canhBao: []
              });
            }
            emitStatus({ failedShops: totalFailed });
            if (programCaptcha) break;
            continue;
          }

          activeRealTabId = openRes.tabId;
          const virtualId = registerVirtualTab(openRes.tabId);
          workerCtx.shopTabId = virtualId;

          try {
            if (isDiagnostic) {
              log('info', `[${profile.name}][Dò ${label}] Chạy trên shop ${shopDisplay}...`);
              if (program === 'flash') {
                await vendor.flowFlash.doDumpFlashSale(shopDisplay);
              } else if (program === 'km') {
                await vendor.flowKm.doDumpKm();
              } else {
                await vendor.flowCombo.doDumpCombo();
              }
            } else {
              log('info', `[${profile.name}][${label}] (${i + 1}/${pendingShops.length}) Chạy shop ${shopDisplay}...`);
              if (program === 'flash') {
                await vendor.flowFlash.doChayFlashSale(shop.thamSo, activeToken);
              } else if (program === 'km') {
                await vendor.flowKm.doChayKm(shop.thamSo, activeToken);
              } else {
                await vendor.flowCombo.doChayCombo(shop.thamSo, activeToken);
              }
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            shopError = msg;
            if (!isProfileOrRunAborted()) {
              activeVendorResult = activeVendorResult ?? {
                daTao: false,
                soSanPham: 0,
                buocHong: [{ ten: label, loi: msg }]
              };
              log('error', `[${profile.name}][${label}] ${shopDisplay} ngoại lệ: ${msg}`);
            }
          } finally {
            if (pendingSkuCommits.length > 0) {
              await Promise.allSettled(pendingSkuCommits);
              pendingSkuCommits = [];
            }
            workerCtx.shopTabId = null;
            virtualToRealTab.delete(virtualId);
            const tabToClose = activeRealTabId;
            activeRealTabId = null;
            if (tabToClose && !activeCaptcha) {
              await deps.closeShopTab(tabToClose, Boolean(openRes.sameTab)).catch(() => undefined);
            }
          }

          const parsed = activeVendorResult as ParsedVendorResult | null;
          const shopCaptcha = Boolean(activeCaptcha || parsed?.captcha || parsed?.ketQua?.captcha);
          const daTao = Boolean(parsed?.daTao ?? parsed?.ketQua?.daTao);

          if (isProfileOrRunAborted() && !daTao && !shopCaptcha) {
            profileAborted = true;
            if (signal.aborted) globalAborted = true;
            const abortReason = deps.getProfileAbortReason?.(profile.profileId);
            if (abortReason === 'login' || abortReason === 'verify') {
              notifyNeedsHuman(abortReason);
              if (abortReason === 'verify') {
                programCaptcha = true;
                profileCaptcha = true;
                anyProfileCaptcha = true;
                emitStatus({ captcha: true });
              }
            }
            break;
          }

          processedCount++;
          const boQua = parsed?.boQua ?? parsed?.ketQua?.boQua ?? null;
          const soSanPham = Number(parsed?.soSanPham ?? parsed?.ketQua?.soSanPham ?? 0);
          const soKhungDaTao = Number(parsed?.soKhungDaTao ?? 0);
          const soTaiChe = Number(parsed?.soTaiChe ?? 0);
          const canhBao = parsed?.canhBao ?? parsed?.ketQua?.canhBao ?? [];
          const errText = daTao || boQua ? null : summarizeError(parsed, shopError);

          const ngayMaiKhongDo = Boolean(parsed?.ngayMaiKhongDo);
          if (ngayMaiKhongDo) {
            sawNgayMaiKhongDo = true;
          }

          if (shopCaptcha) {
            notifyNeedsHuman('verify');
            programCaptcha = true;
            profileCaptcha = true;
            anyProfileCaptcha = true;
            emitStatus({ captcha: true });
          }

          finalizedShops.push({
            shopKey: shop.shopKey,
            shopName: shop.shopName,
            shopLogin: shop.shopLogin,
            daTao,
            soSanPham,
            boQua,
            loi: errText,
            canhBao,
            captcha: shopCaptcha,
            ngayMaiKhongDo,
            soKhungDaTao,
            soTaiChe,
            itemIdsDaChay: parsed?.itemIdsDaChay,
            skuDaResetChuKy: parsed?.skuDaResetChuKy
          });

          if (!isDiagnostic) {
            await deps.sidecar.mktRecordShopResult({
              profileId: profile.profileId,
              loai,
              shopKey: shop.shopKey,
              dayKey: plan.dayKey,
              ngayDich: plan.ngayDichFlash,
              shopName: shop.shopName,
              shopLogin: shop.shopLogin,
              soSanPham,
              soKhungDaTao,
              soTaiChe,
              daTao,
              boQua,
              ngayMaiKhongDo,
              captcha: shopCaptcha,
              loi: errText,
              canhBao
            });
          }

          if (isDiagnostic) {
            if (shopError) {
              totalFailed++;
              log('error', `[${profile.name}][Dò ${label}] ${shopDisplay}: Hỏng — ${errText || shopError}`);
            } else {
              totalCreated++;
              log('success', `[${profile.name}][Dò ${label}] ${shopDisplay}: Đã dò DOM xong.`);
            }
          } else if (daTao) {
            totalCreated++;
            log('success', `[${profile.name}][${label}] ${shopDisplay}: Đã tạo (${soSanPham} SP${soKhungDaTao ? `, ${soKhungDaTao} khung` : ''}${soTaiChe ? `, tái chế ${soTaiChe}` : ''}).`);
          } else if (boQua) {
            totalSkipped++;
            log('warn', `[${profile.name}][${label}] ${shopDisplay}: Bỏ qua — ${boQua}`);
          } else {
            totalFailed++;
            log('error', `[${profile.name}][${label}] ${shopDisplay}: Hỏng — ${errText || 'không tạo được chương trình'}`);
          }

          emitStatus({
            completedShops: totalCreated,
            skippedShops: totalSkipped,
            failedShops: totalFailed
          });

          if (shopCaptcha) {
            log('error', `[${profile.name}][${label}] Dừng vòng shop vì phát hiện /verify (captcha).`);
            break;
          }

          if (i < pendingShops.length - 1 && !isProfileOrRunAborted() && !profileCaptcha) {
            const restMs = pickRestMs(settings, randomFn);
            if (restMs > 0) {
              const sec = Math.round(restMs / 1000);
              emitStatus({
                phaseText: `[${profile.name}][${label}] Nghỉ ${sec}s trước khi sang shop kế...`
              });
              log('info', `[${profile.name}][${label}] Nghỉ ${sec}s trước khi sang shop tiếp theo.`);
              await sleepFn(restMs, profileSignal).catch(() => undefined);
            }
          }
        }

        const soShopChuaChay = Math.max(0, pendingShops.length - processedCount);
        if (!isDiagnostic) {
          await deps.sidecar.mktFinalizeProgramRun({
            profileId: profile.profileId,
            loai,
            shops: finalizedShops,
            captcha: programCaptcha,
            loi: programError,
            hetKhung,
            soShopChuaChay,
            ngayMaiKhongDo: sawNgayMaiKhongDo,
            hanChotDaCham,
            ngayDich: plan.ngayDichFlash,
            soShopTungThay: program === 'flash' ? plan.flashSoShopTungThay : null,
            isAutoRun: !input.manual
          });
        }

        if (profileCaptcha || profileAborted || isProfileOrRunAborted()) {
          if (signal.aborted) globalAborted = true;
          return;
        }
      }
    };

    if (supportsAls) {
      await vendor.core.runWithMarketingContext!(
        { ctx: workerCtx, hooks: workerHooks },
        runProfileBody
      );
    } else {
      vendor.core.configureMarketingAdapter(workerHooks);
      await runProfileBody();
    }
  };

  try {
    if (concurrency > 1) {
      log('info', `Chạy song song ${concurrency} hồ sơ Marketing (${targets.length} hồ sơ) qua AsyncLocalStorage.`);
    }
    const workers = Array.from({ length: concurrency }, async () => {
      while (true) {
        if (signal.aborted) {
          globalAborted = true;
          break;
        }
        const idx = nextTargetIndex++;
        if (idx >= targets.length) break;
        await executeProfile(targets[idx]);
      }
    });
    await Promise.all(workers);
  } finally {
    vendor.core.resetMarketingAdapter();
  }

  const parts = [
    `Tạo: ${totalCreated}`,
    `Bỏ qua: ${totalSkipped}`,
    `Hỏng: ${totalFailed}`
  ];
  if (conflictSkippedProfiles > 0) parts.push(`Xung đột PM: ${conflictSkippedProfiles} hồ sơ`);
  if (cutoffHit) parts.push('Chạm giờ chốt Flash 22:15');
  if (anyProfileCaptcha) parts.push('Dừng do /verify');
  if (globalAborted) parts.push('Đã dừng theo yêu cầu');

  const summary = parts.join(' · ');
  const ok = !anyProfileCaptcha && !globalAborted && totalFailed === 0;
  emitStatus({
    running: false,
    currentShop: null,
    currentProgram: lastActiveProgram,
    captcha: anyProfileCaptcha,
    phaseText: summary,
    summaryText: summary,
    ok,
    message: summary
  });
  return status;
}
