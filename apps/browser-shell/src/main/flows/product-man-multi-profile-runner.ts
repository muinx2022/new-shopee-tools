import { randomUUID } from 'node:crypto';
import type {
  BrowserProfileDto,
  DraftActionResultDto,
  FlowActionResult,
  FlowProgressState,
  LogLevel,
  PerShopDraftSummaryDto,
  PmAttachVideoProfileJobInput,
  PmAttachVideoRunInput,
  PmAttachVideoRunStatusDto,
  PmAttachVideoShopProgressDto,
  PmAutoUploadProfileJobInput,
  PmAutoUploadRunInput,
  PmAutoUploadRunStatusDto,
  PmAutoUploadShopProgressDto,
  PmLiveVideoProfileJobInput,
  PmLiveVideoShopProgressDto,
  PmLiveVideoUploadRunInput,
  PmLiveVideoUploadRunStatusDto,
  PmProfileRowKeysJobInput,
  ProductManDraftAction
} from '@new-shopee-tools/shared-contracts';

function prefixPhase(
  accIdx: number,
  totalAccounts: number,
  profileName: string,
  text: string
): string {
  const prefix = `[Acc ${accIdx + 1}/${totalAccounts}: ${profileName}] `;
  if (!text) return prefix.trimEnd();
  if (text.startsWith(prefix) || /^\[Acc\s+\d+\/\d+:/.test(text)) {
    return text;
  }
  return `${prefix}${text}`;
}

function dedupeRowKeys(keys: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of keys) {
    const k = String(raw ?? '').trim();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(k);
  }
  return out;
}

export function normalizeLiveVideoJobs(
  input: PmLiveVideoUploadRunInput
): PmLiveVideoProfileJobInput[] {
  const rawJobs: PmLiveVideoProfileJobInput[] =
    Array.isArray(input.profileJobs) && input.profileJobs.length > 0
      ? input.profileJobs
      : [{ profileId: input.profileId, targets: input.targets ?? [] }];

  const seen = new Set<number>();
  const out: PmLiveVideoProfileJobInput[] = [];
  for (const job of rawJobs) {
    if (!Number.isFinite(job.profileId) || seen.has(job.profileId)) continue;
    const targets = Array.isArray(job.targets) ? job.targets : [];
    if (targets.length === 0) continue;
    seen.add(job.profileId);
    out.push({
      profileId: job.profileId,
      profileName: job.profileName,
      targets: targets.map((t) => ({
        ...t,
        profileId: t.profileId ?? job.profileId,
        profileName: t.profileName ?? job.profileName
      }))
    });
  }
  return out;
}

export function normalizeAutoUploadJobs(
  input: PmAutoUploadRunInput
): PmAutoUploadProfileJobInput[] {
  const rawJobs: PmAutoUploadProfileJobInput[] =
    Array.isArray(input.profileJobs) && input.profileJobs.length > 0
      ? input.profileJobs
      : [{ profileId: input.profileId, targets: input.targets ?? [] }];

  const seen = new Set<number>();
  const out: PmAutoUploadProfileJobInput[] = [];
  for (const job of rawJobs) {
    if (!Number.isFinite(job.profileId) || seen.has(job.profileId)) continue;
    const targets = Array.isArray(job.targets) ? job.targets : [];
    if (targets.length === 0) continue;
    seen.add(job.profileId);
    out.push({
      profileId: job.profileId,
      profileName: job.profileName,
      targets: targets.map((t) => ({
        ...t,
        profileId: t.profileId ?? job.profileId,
        profileName: t.profileName ?? job.profileName
      }))
    });
  }
  return out;
}

export function normalizeAttachVideoJobs(
  input: PmAttachVideoRunInput
): PmAttachVideoProfileJobInput[] {
  const rawJobs: PmAttachVideoProfileJobInput[] =
    Array.isArray(input.profileJobs) && input.profileJobs.length > 0
      ? input.profileJobs
      : [{ profileId: input.profileId, targets: input.targets ?? [] }];

  const seen = new Set<number>();
  const out: PmAttachVideoProfileJobInput[] = [];
  for (const job of rawJobs) {
    if (!Number.isFinite(job.profileId) || seen.has(job.profileId)) continue;
    const targets = Array.isArray(job.targets) ? job.targets : [];
    if (targets.length === 0) continue;
    seen.add(job.profileId);
    out.push({
      profileId: job.profileId,
      profileName: job.profileName,
      targets: targets.map((t) => ({
        ...t,
        profileId: t.profileId ?? job.profileId,
        profileName: t.profileName ?? job.profileName
      }))
    });
  }
  return out;
}

export function normalizeRowKeysJobs(
  profileId: number,
  rowKeys: string[],
  profileJobs?: PmProfileRowKeysJobInput[]
): PmProfileRowKeysJobInput[] {
  const rawJobs: PmProfileRowKeysJobInput[] =
    Array.isArray(profileJobs) && profileJobs.length > 0
      ? profileJobs
      : [{ profileId, rowKeys: rowKeys ?? [] }];

  const seen = new Set<number>();
  const out: PmProfileRowKeysJobInput[] = [];
  for (const job of rawJobs) {
    if (!Number.isFinite(job.profileId) || seen.has(job.profileId)) continue;
    const cleanedKeys = dedupeRowKeys(job.rowKeys ?? []);
    if (cleanedKeys.length === 0) continue;
    seen.add(job.profileId);
    out.push({
      profileId: job.profileId,
      profileName: job.profileName,
      rowKeys: cleanedKeys
    });
  }
  return out;
}

export type EnsurePickerResult =
  | { ok: true; tabId: string }
  | { ok: false; needsHuman?: boolean; message: string };

interface BaseMultiProfileDeps {
  getProfile: (profileId: number) => Promise<BrowserProfileDto>;
  ensurePicker: (profile: BrowserProfileDto, signal: AbortSignal) => Promise<EnsurePickerResult>;
  getProfileSignal: (profileId: number) => AbortSignal;
  getProfileAbortReason: (profileId: number) => 'verify' | 'login' | null;
  signal: AbortSignal;
  onLog: (level: LogLevel, source: string, message: string) => void;
  onShopsChanged?: (profileId: number) => void;
  formatHumanAbortMessage?: (reason: 'verify' | 'login') => string;
}

function defaultHumanAbortMsg(reason: 'verify' | 'login'): string {
  return reason === 'verify'
    ? 'Shopee yêu cầu xác minh (Captcha / OTP) — hãy hoàn tất trên trình duyệt rồi chạy lại.'
    : 'Tab đã chuyển về trang đăng nhập Shopee — hãy đăng nhập lại rồi chạy lại.';
}

// ═════════════ 1. Live Video Upload Multi-Profile ═════════════

export interface RunSequentialLiveVideoProfilesDeps extends BaseMultiProfileDeps {
  input: PmLiveVideoUploadRunInput;
  runSingleProfile: (ctx: {
    profile: BrowserProfileDto;
    pickerTabId: string;
    input: PmLiveVideoUploadRunInput;
    signal: AbortSignal;
    onStatusChange: (status: PmLiveVideoUploadRunStatusDto) => void;
  }) => Promise<PmLiveVideoUploadRunStatusDto>;
  onStatusChange: (status: PmLiveVideoUploadRunStatusDto) => void;
  createIdleStatus: () => PmLiveVideoUploadRunStatusDto;
  runId?: string;
}

function cloneLiveVideoShop(s: PmLiveVideoShopProgressDto): PmLiveVideoShopProgressDto {
  return { ...s, items: s.items.map((it) => ({ ...it })), errorLines: [...s.errorLines] };
}

function cloneLiveVideoStatus(s: PmLiveVideoUploadRunStatusDto): PmLiveVideoUploadRunStatusDto {
  return {
    ...s,
    shops: s.shops.map(cloneLiveVideoShop),
    errorLines: [...s.errorLines]
  };
}

export async function runSequentialLiveVideoProfiles(
  deps: RunSequentialLiveVideoProfilesDeps
): Promise<PmLiveVideoUploadRunStatusDto> {
  const jobs = normalizeLiveVideoJobs(deps.input);
  const runId = deps.runId ?? randomUUID();
  const fmtAbort = deps.formatHumanAbortMessage ?? defaultHumanAbortMsg;

  if (jobs.length === 0) {
    const empty: PmLiveVideoUploadRunStatusDto = {
      ...deps.createIdleStatus(),
      ok: false,
      running: false,
      runId,
      phaseText: 'Chưa chọn shop nào để Upload Video (Live & Video).',
      message: 'Chưa chọn shop nào để Upload Video (Live & Video).'
    };
    deps.onStatusChange(cloneLiveVideoStatus(empty));
    return empty;
  }

  // Single profile: preserve 100% existing behavior
  if (jobs.length === 1) {
    const job = jobs[0];
    const singleInput: PmLiveVideoUploadRunInput = {
      ...deps.input,
      profileId: job.profileId,
      targets: job.targets,
      profileJobs: undefined
    };
    const profile = await deps.getProfile(job.profileId);
    const pName = job.profileName || profile.name;
    const bootShops: PmLiveVideoShopProgressDto[] = job.targets.map((t) => ({
      profileId: job.profileId,
      profileName: pName,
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
    }));

    const emitSingle = (sub: PmLiveVideoUploadRunStatusDto) => {
      const wrapped: PmLiveVideoUploadRunStatusDto = {
        ...sub,
        profileId: sub.profileId ?? job.profileId,
        currentAccountIndex: 1,
        totalAccounts: 1,
        currentProfileName: pName,
        shops: sub.shops.map((s) => ({
          ...s,
          profileId: s.profileId ?? job.profileId,
          profileName: s.profileName ?? pName
        }))
      };
      deps.onStatusChange(cloneLiveVideoStatus(wrapped));
      return wrapped;
    };

    const ens = await deps.ensurePicker(profile, deps.signal);
    if (!ens.ok) {
      return emitSingle({
        ...deps.createIdleStatus(),
        ok: false,
        running: false,
        runId,
        profileId: job.profileId,
        totalShops: bootShops.length,
        needsHuman: Boolean(ens.needsHuman),
        phaseText: ens.message,
        message: ens.message,
        shops: bootShops,
        summaryText: ens.message
      });
    }

    try {
      const finalSub = await deps.runSingleProfile({
        profile,
        pickerTabId: ens.tabId,
        input: singleInput,
        signal: deps.signal,
        onStatusChange: (next) => {
          emitSingle(next);
        }
      });
      return emitSingle(finalSub);
    } finally {
      deps.onShopsChanged?.(job.profileId);
    }
  }

  // Multi-profile sequential orchestration
  const allShops: PmLiveVideoShopProgressDto[] = [];
  const offsets: number[] = [];
  for (const job of jobs) {
    offsets.push(allShops.length);
    for (const t of job.targets) {
      allShops.push({
        profileId: job.profileId,
        profileName: job.profileName ?? `#${job.profileId}`,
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
      });
    }
  }

  const totalShops = allShops.length;
  const totalAccounts = jobs.length;
  const agg: PmLiveVideoUploadRunStatusDto = {
    ...deps.createIdleStatus(),
    ok: true,
    running: true,
    runId,
    profileId: jobs[0].profileId,
    currentAccountIndex: 0,
    totalAccounts,
    currentProfileName: jobs[0].profileName ?? null,
    currentShopIndex: 0,
    totalShops,
    phaseText: `Đang khởi chạy tuần tự ${totalAccounts} tài khoản (${totalShops} shop)...`,
    message: `Đang khởi chạy tuần tự ${totalAccounts} tài khoản (${totalShops} shop)...`,
    shops: allShops,
    errorLines: [],
    summaryText: ''
  };

  let accCompleted = 0;
  let accRestricted = 0;
  let accSkippedShops = 0;
  let accFailed = 0;
  let accPublished = 0;
  let accFailedVideos = 0;
  let accSkippedVideos = 0;
  let anyNeedsHuman = false;
  const allErrorLines: string[] = [];
  const sectionSummaries: string[] = [];

  const recalcAndEmit = (
    overrides: Partial<PmLiveVideoUploadRunStatusDto>,
    activeSub?: PmLiveVideoUploadRunStatusDto
  ) => {
    const completedShops = accCompleted + (activeSub?.completedShops ?? 0);
    const restrictedShops = accRestricted + (activeSub?.restrictedShops ?? 0);
    const skippedShops = accSkippedShops + (activeSub?.skippedShops ?? 0);
    const failedShops = accFailed + (activeSub?.failedShops ?? 0);
    const totalPublished = accPublished + (activeSub?.totalPublished ?? 0);
    const totalFailed = accFailedVideos + (activeSub?.totalFailed ?? 0);
    const totalSkipped = accSkippedVideos + (activeSub?.totalSkipped ?? 0);

    Object.assign(agg, overrides, {
      completedShops,
      restrictedShops,
      skippedShops,
      failedShops,
      totalPublished,
      totalFailed,
      totalSkipped,
      totalShops
    });
    deps.onStatusChange(cloneLiveVideoStatus(agg));
  };

  recalcAndEmit({});

  for (let accIdx = 0; accIdx < jobs.length; accIdx++) {
    if (deps.signal.aborted) break;

    const job = jobs[accIdx];
    const startOffset = offsets[accIdx];
    const profileSignal = deps.getProfileSignal(job.profileId);

    let profile: BrowserProfileDto;
    try {
      profile = await deps.getProfile(job.profileId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const pName = job.profileName ?? `#${job.profileId}`;
      for (let j = 0; j < job.targets.length; j++) {
        agg.shops[startOffset + j] = {
          ...agg.shops[startOffset + j],
          profileId: job.profileId,
          profileName: pName,
          status: 'failed',
          stepLabel: 'Lỗi tải acc',
          summary: msg,
          errorLines: [msg]
        };
      }
      accFailed += job.targets.length;
      allErrorLines.push(`[${pName}] ${msg}`);
      sectionSummaries.push(`=== [Acc ${accIdx + 1}/${totalAccounts}] ${pName} ===\n✗ ${msg}`);
      deps.onLog('error', 'live-video', `[Acc ${accIdx + 1}/${totalAccounts}: ${pName}] ${msg}`);
      agg.errorLines = [...allErrorLines];
      recalcAndEmit({
        currentAccountIndex: accIdx + 1,
        currentProfileName: pName,
        currentShopIndex: startOffset + job.targets.length
      });
      continue;
    }

    const pName = job.profileName || profile.name;
    for (let j = 0; j < job.targets.length; j++) {
      agg.shops[startOffset + j].profileName = pName;
    }

    recalcAndEmit({
      profileId: job.profileId,
      currentAccountIndex: accIdx + 1,
      currentProfileName: pName,
      currentShopIndex: startOffset,
      phaseText: prefixPhase(accIdx, totalAccounts, pName, 'Đang mở danh sách shop (/portal/shop)...')
    });

    const ens = await deps.ensurePicker(profile, profileSignal);
    if (deps.signal.aborted) break;

    if (!ens.ok) {
      const abortReason = deps.getProfileAbortReason(job.profileId);
      const errMsg = abortReason ? fmtAbort(abortReason) : ens.message;
      const isHuman = Boolean(ens.needsHuman || abortReason);
      if (isHuman) anyNeedsHuman = true;
      for (let j = 0; j < job.targets.length; j++) {
        agg.shops[startOffset + j] = {
          ...agg.shops[startOffset + j],
          profileId: job.profileId,
          profileName: pName,
          status: 'failed',
          stepLabel: isHuman ? 'Cần thao tác' : 'Lỗi mở acc',
          summary: errMsg,
          errorLines: [errMsg]
        };
      }
      accFailed += job.targets.length;
      allErrorLines.push(`[${pName}] ${errMsg}`);
      sectionSummaries.push(`=== [Acc ${accIdx + 1}/${totalAccounts}] ${pName} ===\n✗ ${errMsg}`);
      deps.onLog(
        isHuman ? 'warn' : 'error',
        'live-video',
        `[Acc ${accIdx + 1}/${totalAccounts}: ${pName}] ${errMsg} — chuyển sang tài khoản tiếp theo.`
      );
      agg.errorLines = [...allErrorLines];
      recalcAndEmit({
        currentShopIndex: startOffset + job.targets.length,
        needsHuman: anyNeedsHuman
      });
      continue;
    }

    let lastSub: PmLiveVideoUploadRunStatusDto | null = null;
    try {
      const singleInput: PmLiveVideoUploadRunInput = {
        ...deps.input,
        profileId: job.profileId,
        targets: job.targets,
        profileJobs: undefined
      };
      const subResult = await deps.runSingleProfile({
        profile,
        pickerTabId: ens.tabId,
        input: singleInput,
        signal: profileSignal,
        onStatusChange: (sub) => {
          lastSub = sub;
          for (let j = 0; j < sub.shops.length && startOffset + j < agg.shops.length; j++) {
            agg.shops[startOffset + j] = {
              ...sub.shops[j],
              profileId: job.profileId,
              profileName: pName
            };
          }
          agg.errorLines = [
            ...allErrorLines,
            ...sub.errorLines.map((line) => `[${pName}] ${line}`)
          ];
          recalcAndEmit(
            {
              profileId: job.profileId,
              currentAccountIndex: accIdx + 1,
              currentProfileName: pName,
              currentShopIndex: startOffset + sub.currentShopIndex,
              currentBatchIndex: sub.currentBatchIndex,
              totalBatches: sub.totalBatches,
              currentVideoIndex: sub.currentVideoIndex,
              totalVideosInBatch: sub.totalVideosInBatch,
              currentFileName: sub.currentFileName,
              phaseText: prefixPhase(accIdx, totalAccounts, pName, sub.phaseText),
              message: prefixPhase(accIdx, totalAccounts, pName, sub.message),
              needsHuman: anyNeedsHuman || Boolean(sub.needsHuman)
            },
            sub
          );
        }
      });
      lastSub = subResult;
    } finally {
      deps.onShopsChanged?.(job.profileId);
    }

    if (lastSub) {
      const finalSub = lastSub as PmLiveVideoUploadRunStatusDto;
      const pAbortReason = deps.getProfileAbortReason(job.profileId);
      const accHuman = Boolean(finalSub.needsHuman || pAbortReason);
      const humanMsg = pAbortReason ? fmtAbort(pAbortReason) : finalSub.message;

      for (let j = 0; j < job.targets.length; j++) {
        const subRow = finalSub.shops[j];
        if (subRow) {
          agg.shops[startOffset + j] = {
            ...subRow,
            profileId: job.profileId,
            profileName: pName
          };
        }
        if (accHuman && agg.shops[startOffset + j].status === 'pending') {
          agg.shops[startOffset + j] = {
            ...agg.shops[startOffset + j],
            status: 'failed',
            stepLabel: 'Cần thao tác',
            summary: humanMsg
          };
        }
      }

      // Recompute this account's settled counts from agg.shops slice so pending->failed is accurate
      let sliceDone = 0;
      let sliceRestricted = 0;
      let sliceSkipped = 0;
      let sliceFailed = 0;
      for (let j = 0; j < job.targets.length; j++) {
        const st = agg.shops[startOffset + j].status;
        if (st === 'done') sliceDone += 1;
        else if (st === 'restricted') sliceRestricted += 1;
        else if (st === 'skipped') sliceSkipped += 1;
        else if (st === 'failed') sliceFailed += 1;
      }
      accCompleted += sliceDone;
      accRestricted += sliceRestricted;
      accSkippedShops += sliceSkipped;
      accFailed += sliceFailed;
      accPublished += finalSub.totalPublished;
      accFailedVideos += finalSub.totalFailed;
      accSkippedVideos += finalSub.totalSkipped ?? 0;
      for (const line of finalSub.errorLines) {
        allErrorLines.push(`[${pName}] ${line}`);
      }
      agg.errorLines = [...allErrorLines];
      sectionSummaries.push(
        `=== [Acc ${accIdx + 1}/${totalAccounts}] ${pName} ===\n${finalSub.summaryText || finalSub.message}`
      );

      if (deps.signal.aborted) break;
      if (accHuman) {
        anyNeedsHuman = true;
        deps.onLog(
          'warn',
          'live-video',
          `[Acc ${accIdx + 1}/${totalAccounts}: ${pName}] Cần thao tác (${humanMsg}) — tiếp tục sang tài khoản sau.`
        );
      }
    }
  }

  const restrictedPart = accRestricted > 0 ? `, ${accRestricted} không upload được` : '';
  const skippedShopsPart = accSkippedShops > 0 ? `, ${accSkippedShops} đã đăng hết` : '';
  const failedPart = accFailed > 0 ? `, ${accFailed} lỗi` : '';
  const skippedVideosPart = accSkippedVideos > 0 ? `, bỏ qua ${accSkippedVideos}` : '';
  const headline = deps.signal.aborted
    ? `Đã dừng Upload Video (${totalAccounts} acc): ${accCompleted}/${totalShops} shop xong${restrictedPart}${skippedShopsPart}${failedPart} (đã đăng ${accPublished}${skippedVideosPart}, lỗi video ${accFailedVideos}).`
    : `Hoàn tất Upload Video ${totalAccounts} tài khoản: ${accCompleted}/${totalShops} shop xong${restrictedPart}${skippedShopsPart}${failedPart} (đã đăng ${accPublished}${skippedVideosPart}, lỗi video ${accFailedVideos}).`;

  const allOk =
    !deps.signal.aborted &&
    !anyNeedsHuman &&
    accFailed === 0 &&
    accRestricted === 0 &&
    accFailedVideos === 0;

  agg.ok = allOk;
  agg.running = false;
  agg.needsHuman = anyNeedsHuman;
  agg.phaseText = headline;
  agg.message = headline;
  agg.completedShops = accCompleted;
  agg.restrictedShops = accRestricted;
  agg.skippedShops = accSkippedShops;
  agg.failedShops = accFailed;
  agg.totalPublished = accPublished;
  agg.totalFailed = accFailedVideos;
  agg.totalSkipped = accSkippedVideos;
  agg.errorLines = [...allErrorLines];
  agg.summaryText = [headline, ...sectionSummaries].join('\n\n');
  deps.onStatusChange(cloneLiveVideoStatus(agg));
  return cloneLiveVideoStatus(agg);
}

// ═════════════ 2. Auto Upload Multi-Profile ═════════════

export interface RunSequentialAutoUploadProfilesDeps extends BaseMultiProfileDeps {
  input: PmAutoUploadRunInput;
  runSingleProfile: (ctx: {
    profile: BrowserProfileDto;
    pickerTabId: string;
    input: PmAutoUploadRunInput;
    signal: AbortSignal;
    onStatusChange: (status: PmAutoUploadRunStatusDto) => void;
  }) => Promise<PmAutoUploadRunStatusDto>;
  onStatusChange: (status: PmAutoUploadRunStatusDto) => void;
  createIdleStatus: () => PmAutoUploadRunStatusDto;
  runId?: string;
}

function cloneAutoUploadStatus(s: PmAutoUploadRunStatusDto): PmAutoUploadRunStatusDto {
  return { ...s, shops: s.shops.map((sh) => ({ ...sh })) };
}

export async function runSequentialAutoUploadProfiles(
  deps: RunSequentialAutoUploadProfilesDeps
): Promise<PmAutoUploadRunStatusDto> {
  const jobs = normalizeAutoUploadJobs(deps.input);
  const runId = deps.runId ?? randomUUID();
  const fmtAbort = deps.formatHumanAbortMessage ?? defaultHumanAbortMsg;

  if (jobs.length === 0) {
    const empty: PmAutoUploadRunStatusDto = {
      ...deps.createIdleStatus(),
      ok: false,
      running: false,
      runId,
      categoryName: deps.input.categoryName ?? '',
      phaseText: 'Chưa chọn shop nào để Auto Upload.',
      message: 'Chưa chọn shop nào để Auto Upload.'
    };
    deps.onStatusChange(cloneAutoUploadStatus(empty));
    return empty;
  }

  if (jobs.length === 1) {
    const job = jobs[0];
    const profile = await deps.getProfile(job.profileId);
    const pName = job.profileName || profile.name;
    const bootShops: PmAutoUploadShopProgressDto[] = job.targets.map((t) => ({
      profileId: job.profileId,
      profileName: pName,
      discoveredShopId: t.discoveredShopId,
      rowKey: t.rowKey,
      label: t.label,
      sheet: t.sheet,
      status: 'pending',
      stepLabel: 'Chờ',
      exportedFiles: 0,
      uploadedFiles: 0,
      summary: ''
    }));
    const emitSingle = (sub: PmAutoUploadRunStatusDto) => {
      const wrapped: PmAutoUploadRunStatusDto = {
        ...sub,
        profileId: sub.profileId ?? job.profileId,
        currentAccountIndex: 1,
        totalAccounts: 1,
        currentProfileName: pName,
        shops: sub.shops.map((s) => ({
          ...s,
          profileId: s.profileId ?? job.profileId,
          profileName: s.profileName ?? pName
        }))
      };
      deps.onStatusChange(cloneAutoUploadStatus(wrapped));
      return wrapped;
    };

    const ens = await deps.ensurePicker(profile, deps.signal);
    if (!ens.ok) {
      return emitSingle({
        ...deps.createIdleStatus(),
        ok: false,
        running: false,
        runId,
        profileId: job.profileId,
        categoryName: deps.input.categoryName ?? '',
        totalShops: bootShops.length,
        needsHuman: Boolean(ens.needsHuman),
        phaseText: ens.message,
        message: ens.message,
        shops: bootShops,
        summaryText: ens.message
      });
    }

    try {
      const finalSub = await deps.runSingleProfile({
        profile,
        pickerTabId: ens.tabId,
        input: { ...deps.input, profileId: job.profileId, targets: job.targets, profileJobs: undefined },
        signal: deps.signal,
        onStatusChange: (next) => {
          emitSingle(next);
        }
      });
      return emitSingle(finalSub);
    } finally {
      deps.onShopsChanged?.(job.profileId);
    }
  }

  const allShops: PmAutoUploadShopProgressDto[] = [];
  const offsets: number[] = [];
  for (const job of jobs) {
    offsets.push(allShops.length);
    for (const t of job.targets) {
      allShops.push({
        profileId: job.profileId,
        profileName: job.profileName ?? `#${job.profileId}`,
        discoveredShopId: t.discoveredShopId,
        rowKey: t.rowKey,
        label: t.label,
        sheet: t.sheet,
        status: 'pending',
        stepLabel: 'Chờ',
        exportedFiles: 0,
        uploadedFiles: 0,
        summary: ''
      });
    }
  }

  const totalShops = allShops.length;
  const totalAccounts = jobs.length;
  const agg: PmAutoUploadRunStatusDto = {
    ...deps.createIdleStatus(),
    ok: true,
    running: true,
    runId,
    profileId: jobs[0].profileId,
    currentAccountIndex: 0,
    totalAccounts,
    currentProfileName: jobs[0].profileName ?? null,
    categoryName: deps.input.categoryName ?? '',
    currentShopIndex: 0,
    totalShops,
    phaseText: `Đang khởi chạy Auto Upload tuần tự ${totalAccounts} tài khoản (${totalShops} shop)...`,
    message: `Đang khởi chạy Auto Upload tuần tự ${totalAccounts} tài khoản (${totalShops} shop)...`,
    shops: allShops,
    summaryText: ''
  };

  let accCompleted = 0;
  let accSkipped = 0;
  let accFailed = 0;
  let anyNeedsHuman = false;
  const sectionSummaries: string[] = [];

  const recalcAndEmit = (
    overrides: Partial<PmAutoUploadRunStatusDto>,
    activeSub?: PmAutoUploadRunStatusDto
  ) => {
    Object.assign(agg, overrides, {
      completedShops: accCompleted + (activeSub?.completedShops ?? 0),
      skippedShops: accSkipped + (activeSub?.skippedShops ?? 0),
      failedShops: accFailed + (activeSub?.failedShops ?? 0),
      totalShops
    });
    deps.onStatusChange(cloneAutoUploadStatus(agg));
  };

  recalcAndEmit({});

  for (let accIdx = 0; accIdx < jobs.length; accIdx++) {
    if (deps.signal.aborted) break;

    const job = jobs[accIdx];
    const startOffset = offsets[accIdx];
    const profileSignal = deps.getProfileSignal(job.profileId);

    let profile: BrowserProfileDto;
    try {
      profile = await deps.getProfile(job.profileId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const pName = job.profileName ?? `#${job.profileId}`;
      for (let j = 0; j < job.targets.length; j++) {
        agg.shops[startOffset + j] = {
          ...agg.shops[startOffset + j],
          profileId: job.profileId,
          profileName: pName,
          status: 'failed',
          stepLabel: 'Lỗi tải acc',
          summary: msg
        };
      }
      accFailed += job.targets.length;
      sectionSummaries.push(`=== [Acc ${accIdx + 1}/${totalAccounts}] ${pName} ===\n✗ ${msg}`);
      deps.onLog('error', 'auto-upload', `[Acc ${accIdx + 1}/${totalAccounts}: ${pName}] ${msg}`);
      recalcAndEmit({
        currentAccountIndex: accIdx + 1,
        currentProfileName: pName,
        currentShopIndex: startOffset + job.targets.length
      });
      continue;
    }

    const pName = job.profileName || profile.name;
    for (let j = 0; j < job.targets.length; j++) {
      agg.shops[startOffset + j].profileName = pName;
    }

    recalcAndEmit({
      profileId: job.profileId,
      currentAccountIndex: accIdx + 1,
      currentProfileName: pName,
      currentShopIndex: startOffset,
      phaseText: prefixPhase(accIdx, totalAccounts, pName, 'Đang mở danh sách shop (/portal/shop)...')
    });

    const ens = await deps.ensurePicker(profile, profileSignal);
    if (deps.signal.aborted) break;

    if (!ens.ok) {
      const abortReason = deps.getProfileAbortReason(job.profileId);
      const errMsg = abortReason ? fmtAbort(abortReason) : ens.message;
      const isHuman = Boolean(ens.needsHuman || abortReason);
      if (isHuman) anyNeedsHuman = true;
      for (let j = 0; j < job.targets.length; j++) {
        agg.shops[startOffset + j] = {
          ...agg.shops[startOffset + j],
          profileId: job.profileId,
          profileName: pName,
          status: 'failed',
          stepLabel: isHuman ? 'Cần thao tác' : 'Lỗi mở acc',
          summary: errMsg
        };
      }
      accFailed += job.targets.length;
      sectionSummaries.push(`=== [Acc ${accIdx + 1}/${totalAccounts}] ${pName} ===\n✗ ${errMsg}`);
      deps.onLog(
        isHuman ? 'warn' : 'error',
        'auto-upload',
        `[Acc ${accIdx + 1}/${totalAccounts}: ${pName}] ${errMsg} — chuyển sang tài khoản tiếp theo.`
      );
      recalcAndEmit({
        currentShopIndex: startOffset + job.targets.length,
        needsHuman: anyNeedsHuman
      });
      continue;
    }

    let lastSub: PmAutoUploadRunStatusDto | null = null;
    try {
      lastSub = await deps.runSingleProfile({
        profile,
        pickerTabId: ens.tabId,
        input: { ...deps.input, profileId: job.profileId, targets: job.targets, profileJobs: undefined },
        signal: profileSignal,
        onStatusChange: (sub) => {
          lastSub = sub;
          for (let j = 0; j < sub.shops.length && startOffset + j < agg.shops.length; j++) {
            agg.shops[startOffset + j] = {
              ...sub.shops[j],
              profileId: job.profileId,
              profileName: pName
            };
          }
          recalcAndEmit(
            {
              profileId: job.profileId,
              currentAccountIndex: accIdx + 1,
              currentProfileName: pName,
              currentShopIndex: startOffset + sub.currentShopIndex,
              phaseText: prefixPhase(accIdx, totalAccounts, pName, sub.phaseText),
              message: prefixPhase(accIdx, totalAccounts, pName, sub.message),
              needsHuman: anyNeedsHuman || Boolean(sub.needsHuman)
            },
            sub
          );
        }
      });
    } finally {
      deps.onShopsChanged?.(job.profileId);
    }

    if (lastSub) {
      const finalSub = lastSub as PmAutoUploadRunStatusDto;
      const pAbortReason = deps.getProfileAbortReason(job.profileId);
      const accHuman = Boolean(finalSub.needsHuman || pAbortReason);
      const humanMsg = pAbortReason ? fmtAbort(pAbortReason) : finalSub.message;

      for (let j = 0; j < job.targets.length; j++) {
        const subRow = finalSub.shops[j];
        if (subRow) {
          agg.shops[startOffset + j] = {
            ...subRow,
            profileId: job.profileId,
            profileName: pName
          };
        }
        if (accHuman && agg.shops[startOffset + j].status === 'pending') {
          agg.shops[startOffset + j] = {
            ...agg.shops[startOffset + j],
            status: 'failed',
            stepLabel: 'Cần thao tác',
            summary: humanMsg
          };
        }
      }

      let sliceDone = 0;
      let sliceSkipped = 0;
      let sliceFailed = 0;
      for (let j = 0; j < job.targets.length; j++) {
        const st = agg.shops[startOffset + j].status;
        if (st === 'done') sliceDone += 1;
        else if (st === 'skipped') sliceSkipped += 1;
        else if (st === 'failed') sliceFailed += 1;
      }
      accCompleted += sliceDone;
      accSkipped += sliceSkipped;
      accFailed += sliceFailed;
      sectionSummaries.push(
        `=== [Acc ${accIdx + 1}/${totalAccounts}] ${pName} ===\n${finalSub.summaryText || finalSub.message}`
      );
      if (deps.signal.aborted) break;
      if (accHuman) {
        anyNeedsHuman = true;
        deps.onLog(
          'warn',
          'auto-upload',
          `[Acc ${accIdx + 1}/${totalAccounts}: ${pName}] Cần thao tác (${humanMsg}) — tiếp tục sang tài khoản sau.`
        );
      }
    }
  }

  const headline = deps.signal.aborted
    ? `Đã dừng Auto Upload (${totalAccounts} acc): ${accCompleted} xong / ${accSkipped} bỏ qua / ${accFailed} lỗi.`
    : `Hoàn tất Auto Upload ${totalAccounts} tài khoản: ${accCompleted}/${totalShops} shop xong (${accSkipped} bỏ qua, ${accFailed} lỗi).`;

  agg.ok = !deps.signal.aborted && !anyNeedsHuman && accFailed === 0;
  agg.running = false;
  agg.needsHuman = anyNeedsHuman;
  agg.completedShops = accCompleted;
  agg.skippedShops = accSkipped;
  agg.failedShops = accFailed;
  agg.phaseText = headline;
  agg.message = headline;
  agg.summaryText = [headline, ...sectionSummaries].join('\n\n');
  deps.onStatusChange(cloneAutoUploadStatus(agg));
  return cloneAutoUploadStatus(agg);
}

// ═════════════ 3. Attach Video Multi-Profile ═════════════

export interface RunSequentialAttachVideoProfilesDeps extends BaseMultiProfileDeps {
  input: PmAttachVideoRunInput;
  runSingleProfile: (ctx: {
    profile: BrowserProfileDto;
    pickerTabId: string;
    input: PmAttachVideoRunInput;
    signal: AbortSignal;
    onStatusChange: (status: PmAttachVideoRunStatusDto) => void;
  }) => Promise<PmAttachVideoRunStatusDto>;
  onStatusChange: (status: PmAttachVideoRunStatusDto) => void;
  createIdleStatus: () => PmAttachVideoRunStatusDto;
  runId?: string;
}

function cloneAttachVideoShop(s: PmAttachVideoShopProgressDto): PmAttachVideoShopProgressDto {
  return { ...s, errorLines: [...s.errorLines], skippedLines: [...s.skippedLines] };
}

function cloneAttachVideoStatus(s: PmAttachVideoRunStatusDto): PmAttachVideoRunStatusDto {
  return {
    ...s,
    shops: s.shops.map(cloneAttachVideoShop),
    errorLines: [...s.errorLines],
    skippedLines: [...s.skippedLines]
  };
}

export async function runSequentialAttachVideoProfiles(
  deps: RunSequentialAttachVideoProfilesDeps
): Promise<PmAttachVideoRunStatusDto> {
  const jobs = normalizeAttachVideoJobs(deps.input);
  const runId = deps.runId ?? randomUUID();
  const fmtAbort = deps.formatHumanAbortMessage ?? defaultHumanAbortMsg;

  if (jobs.length === 0) {
    const empty: PmAttachVideoRunStatusDto = {
      ...deps.createIdleStatus(),
      ok: false,
      running: false,
      runId,
      phaseText: 'Chưa chọn shop nào để Gắn video.',
      message: 'Chưa chọn shop nào để Gắn video.'
    };
    deps.onStatusChange(cloneAttachVideoStatus(empty));
    return empty;
  }

  if (jobs.length === 1) {
    const job = jobs[0];
    const profile = await deps.getProfile(job.profileId);
    const pName = job.profileName || profile.name;
    const bootShops: PmAttachVideoShopProgressDto[] = job.targets.map((t) => ({
      profileId: job.profileId,
      profileName: pName,
      discoveredShopId: t.discoveredShopId,
      rowKey: t.rowKey,
      shopId: t.shopId ?? null,
      label: t.label,
      status: 'pending',
      stepLabel: 'Chờ',
      planned: 0,
      attached: 0,
      failed: 0,
      skipped: 0,
      remaining: 0,
      batchesRun: 0,
      summary: '',
      errorLines: [],
      skippedLines: []
    }));

    const emitSingle = (sub: PmAttachVideoRunStatusDto) => {
      const wrapped: PmAttachVideoRunStatusDto = {
        ...sub,
        profileId: sub.profileId ?? job.profileId,
        currentAccountIndex: 1,
        totalAccounts: 1,
        currentProfileName: pName,
        shops: sub.shops.map((s) => ({
          ...s,
          profileId: s.profileId ?? job.profileId,
          profileName: s.profileName ?? pName
        }))
      };
      deps.onStatusChange(cloneAttachVideoStatus(wrapped));
      return wrapped;
    };

    const ens = await deps.ensurePicker(profile, deps.signal);
    if (!ens.ok) {
      return emitSingle({
        ...deps.createIdleStatus(),
        ok: false,
        running: false,
        runId,
        profileId: job.profileId,
        totalShops: bootShops.length,
        needsHuman: Boolean(ens.needsHuman),
        phaseText: ens.message,
        message: ens.message,
        shops: bootShops,
        summaryText: ens.message
      });
    }

    try {
      const finalSub = await deps.runSingleProfile({
        profile,
        pickerTabId: ens.tabId,
        input: { ...deps.input, profileId: job.profileId, targets: job.targets, profileJobs: undefined },
        signal: deps.signal,
        onStatusChange: (next) => {
          emitSingle(next);
        }
      });
      return emitSingle(finalSub);
    } finally {
      deps.onShopsChanged?.(job.profileId);
    }
  }

  const allShops: PmAttachVideoShopProgressDto[] = [];
  const offsets: number[] = [];
  for (const job of jobs) {
    offsets.push(allShops.length);
    for (const t of job.targets) {
      allShops.push({
        profileId: job.profileId,
        profileName: job.profileName ?? `#${job.profileId}`,
        discoveredShopId: t.discoveredShopId,
        rowKey: t.rowKey,
        shopId: t.shopId ?? null,
        label: t.label,
        status: 'pending',
        stepLabel: 'Chờ',
        planned: 0,
        attached: 0,
        failed: 0,
        skipped: 0,
        remaining: 0,
        batchesRun: 0,
        summary: '',
        errorLines: [],
        skippedLines: []
      });
    }
  }

  const totalShops = allShops.length;
  const totalAccounts = jobs.length;
  const agg: PmAttachVideoRunStatusDto = {
    ...deps.createIdleStatus(),
    ok: true,
    running: true,
    runId,
    profileId: jobs[0].profileId,
    currentAccountIndex: 0,
    totalAccounts,
    currentProfileName: jobs[0].profileName ?? null,
    currentShopIndex: 0,
    totalShops,
    phaseText: `Đang khởi chạy Gắn video tuần tự ${totalAccounts} tài khoản (${totalShops} shop)...`,
    message: `Đang khởi chạy Gắn video tuần tự ${totalAccounts} tài khoản (${totalShops} shop)...`,
    shops: allShops,
    errorLines: [],
    skippedLines: [],
    summaryText: ''
  };

  let accCompleted = 0;
  let accRejected = 0;
  let accFailed = 0;
  let accAttached = 0;
  let accFailedProds = 0;
  let accSkippedProds = 0;
  let anyNeedsHuman = false;
  const allErrorLines: string[] = [];
  const allSkippedLines: string[] = [];
  const sectionSummaries: string[] = [];

  const recalcAndEmit = (
    overrides: Partial<PmAttachVideoRunStatusDto>,
    activeSub?: PmAttachVideoRunStatusDto
  ) => {
    Object.assign(agg, overrides, {
      completedShops: accCompleted + (activeSub?.completedShops ?? 0),
      rejectedShops: accRejected + (activeSub?.rejectedShops ?? 0),
      failedShops: accFailed + (activeSub?.failedShops ?? 0),
      totalAttached: accAttached + (activeSub?.totalAttached ?? 0),
      totalFailed: accFailedProds + (activeSub?.totalFailed ?? 0),
      totalSkipped: accSkippedProds + (activeSub?.totalSkipped ?? 0),
      totalShops
    });
    deps.onStatusChange(cloneAttachVideoStatus(agg));
  };

  recalcAndEmit({});

  for (let accIdx = 0; accIdx < jobs.length; accIdx++) {
    if (deps.signal.aborted) break;

    const job = jobs[accIdx];
    const startOffset = offsets[accIdx];
    const profileSignal = deps.getProfileSignal(job.profileId);

    let profile: BrowserProfileDto;
    try {
      profile = await deps.getProfile(job.profileId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const pName = job.profileName ?? `#${job.profileId}`;
      for (let j = 0; j < job.targets.length; j++) {
        agg.shops[startOffset + j] = {
          ...agg.shops[startOffset + j],
          profileId: job.profileId,
          profileName: pName,
          status: 'failed',
          stepLabel: 'Lỗi tải acc',
          summary: msg,
          errorLines: [msg]
        };
      }
      accFailed += job.targets.length;
      allErrorLines.push(`[${pName}] ${msg}`);
      sectionSummaries.push(`=== [Acc ${accIdx + 1}/${totalAccounts}] ${pName} ===\n✗ ${msg}`);
      deps.onLog('error', 'video', `[Acc ${accIdx + 1}/${totalAccounts}: ${pName}] ${msg}`);
      agg.errorLines = [...allErrorLines];
      recalcAndEmit({
        currentAccountIndex: accIdx + 1,
        currentProfileName: pName,
        currentShopIndex: startOffset + job.targets.length
      });
      continue;
    }

    const pName = job.profileName || profile.name;
    for (let j = 0; j < job.targets.length; j++) {
      agg.shops[startOffset + j].profileName = pName;
    }

    recalcAndEmit({
      profileId: job.profileId,
      currentAccountIndex: accIdx + 1,
      currentProfileName: pName,
      currentShopIndex: startOffset,
      phaseText: prefixPhase(accIdx, totalAccounts, pName, 'Đang mở danh sách shop (/portal/shop)...')
    });

    const ens = await deps.ensurePicker(profile, profileSignal);
    if (deps.signal.aborted) break;

    if (!ens.ok) {
      const abortReason = deps.getProfileAbortReason(job.profileId);
      const errMsg = abortReason ? fmtAbort(abortReason) : ens.message;
      const isHuman = Boolean(ens.needsHuman || abortReason);
      if (isHuman) anyNeedsHuman = true;
      for (let j = 0; j < job.targets.length; j++) {
        agg.shops[startOffset + j] = {
          ...agg.shops[startOffset + j],
          profileId: job.profileId,
          profileName: pName,
          status: 'failed',
          stepLabel: isHuman ? 'Cần thao tác' : 'Lỗi mở acc',
          summary: errMsg,
          errorLines: [errMsg]
        };
      }
      accFailed += job.targets.length;
      allErrorLines.push(`[${pName}] ${errMsg}`);
      sectionSummaries.push(`=== [Acc ${accIdx + 1}/${totalAccounts}] ${pName} ===\n✗ ${errMsg}`);
      deps.onLog(
        isHuman ? 'warn' : 'error',
        'video',
        `[Acc ${accIdx + 1}/${totalAccounts}: ${pName}] ${errMsg} — chuyển sang tài khoản tiếp theo.`
      );
      agg.errorLines = [...allErrorLines];
      recalcAndEmit({
        currentShopIndex: startOffset + job.targets.length,
        needsHuman: anyNeedsHuman
      });
      continue;
    }

    let lastSub: PmAttachVideoRunStatusDto | null = null;
    try {
      lastSub = await deps.runSingleProfile({
        profile,
        pickerTabId: ens.tabId,
        input: { ...deps.input, profileId: job.profileId, targets: job.targets, profileJobs: undefined },
        signal: profileSignal,
        onStatusChange: (sub) => {
          lastSub = sub;
          for (let j = 0; j < sub.shops.length && startOffset + j < agg.shops.length; j++) {
            agg.shops[startOffset + j] = {
              ...sub.shops[j],
              profileId: job.profileId,
              profileName: pName
            };
          }
          agg.errorLines = [
            ...allErrorLines,
            ...sub.errorLines.map((line) => `[${pName}] ${line}`)
          ];
          agg.skippedLines = [
            ...allSkippedLines,
            ...sub.skippedLines.map((line) => `[${pName}] ${line}`)
          ];
          recalcAndEmit(
            {
              profileId: job.profileId,
              currentAccountIndex: accIdx + 1,
              currentProfileName: pName,
              currentShopIndex: startOffset + sub.currentShopIndex,
              currentProductIndex: sub.currentProductIndex,
              totalProductsInBatch: sub.totalProductsInBatch,
              currentProductSku: sub.currentProductSku,
              phaseText: prefixPhase(accIdx, totalAccounts, pName, sub.phaseText),
              message: prefixPhase(accIdx, totalAccounts, pName, sub.message),
              needsHuman: anyNeedsHuman || Boolean(sub.needsHuman)
            },
            sub
          );
        }
      });
    } finally {
      deps.onShopsChanged?.(job.profileId);
    }

    if (lastSub) {
      const finalSub = lastSub as PmAttachVideoRunStatusDto;
      const pAbortReason = deps.getProfileAbortReason(job.profileId);
      const accHuman = Boolean(finalSub.needsHuman || pAbortReason);
      const humanMsg = pAbortReason ? fmtAbort(pAbortReason) : finalSub.message;

      for (let j = 0; j < job.targets.length; j++) {
        const subRow = finalSub.shops[j];
        if (subRow) {
          agg.shops[startOffset + j] = {
            ...subRow,
            profileId: job.profileId,
            profileName: pName
          };
        }
        if (accHuman && agg.shops[startOffset + j].status === 'pending') {
          agg.shops[startOffset + j] = {
            ...agg.shops[startOffset + j],
            status: 'failed',
            stepLabel: 'Cần thao tác',
            summary: humanMsg
          };
        }
      }

      let sliceDone = 0;
      let sliceRejected = 0;
      let sliceFailed = 0;
      for (let j = 0; j < job.targets.length; j++) {
        const st = agg.shops[startOffset + j].status;
        if (st === 'done') sliceDone += 1;
        else if (st === 'rejected') sliceRejected += 1;
        else if (st === 'failed') sliceFailed += 1;
      }
      accCompleted += sliceDone;
      accRejected += sliceRejected;
      accFailed += sliceFailed;
      accAttached += finalSub.totalAttached;
      accFailedProds += finalSub.totalFailed;
      accSkippedProds += finalSub.totalSkipped;
      for (const line of finalSub.errorLines) {
        allErrorLines.push(`[${pName}] ${line}`);
      }
      for (const line of finalSub.skippedLines) {
        allSkippedLines.push(`[${pName}] ${line}`);
      }
      agg.errorLines = [...allErrorLines];
      agg.skippedLines = [...allSkippedLines];
      sectionSummaries.push(
        `=== [Acc ${accIdx + 1}/${totalAccounts}] ${pName} ===\n${finalSub.summaryText || finalSub.message}`
      );
      if (deps.signal.aborted) break;
      if (accHuman) {
        anyNeedsHuman = true;
        deps.onLog(
          'warn',
          'video',
          `[Acc ${accIdx + 1}/${totalAccounts}: ${pName}] Cần thao tác (${humanMsg}) — tiếp tục sang tài khoản sau.`
        );
      }
    }
  }

  const headline = deps.signal.aborted
    ? `Đã dừng Gắn video (${totalAccounts} acc): ${accCompleted} xong / ${accRejected} bị từ chối / ${accFailed} lỗi (gắn ${accAttached}, lỗi ${accFailedProds}, bỏ qua ${accSkippedProds}).`
    : `Hoàn tất Gắn video ${totalAccounts} tài khoản: ${accCompleted}/${totalShops} shop xong (gắn ${accAttached}, lỗi ${accFailedProds}, bỏ qua ${accSkippedProds}${accRejected > 0 ? `, bị từ chối ${accRejected}` : ''}${accFailed > 0 ? `, lỗi shop ${accFailed}` : ''}).`;

  agg.ok =
    !deps.signal.aborted && !anyNeedsHuman && accFailed === 0 && accRejected === 0;
  agg.running = false;
  agg.needsHuman = anyNeedsHuman;
  agg.completedShops = accCompleted;
  agg.rejectedShops = accRejected;
  agg.failedShops = accFailed;
  agg.totalAttached = accAttached;
  agg.totalFailed = accFailedProds;
  agg.totalSkipped = accSkippedProds;
  agg.phaseText = headline;
  agg.message = headline;
  agg.summaryText = [headline, ...sectionSummaries].join('\n\n');
  deps.onStatusChange(cloneAttachVideoStatus(agg));
  return cloneAttachVideoStatus(agg);
}

// ═════════════ 4. Sync Selected Shops Multi-Profile ═════════════

export interface RunSequentialSyncProfilesDeps extends BaseMultiProfileDeps {
  jobs: PmProfileRowKeysJobInput[];
  runSingleProfile: (ctx: {
    profile: BrowserProfileDto;
    pickerTabId: string;
    rowKeys: string[];
    signal: AbortSignal;
    onProgress: (state: FlowProgressState) => void;
  }) => Promise<FlowActionResult>;
  onProgress: (state: FlowProgressState) => void;
}

export async function runSequentialSyncProfiles(
  deps: RunSequentialSyncProfilesDeps
): Promise<FlowActionResult> {
  const jobs = normalizeRowKeysJobs(0, [], deps.jobs);
  if (jobs.length === 0) {
    return { ok: false, message: 'Chưa chọn shop nào để đồng bộ.' };
  }

  if (jobs.length === 1) {
    const job = jobs[0];
    const profile = await deps.getProfile(job.profileId);
    const ens = await deps.ensurePicker(profile, deps.signal);
    if (!ens.ok) {
      return { ok: false, needsHuman: ens.needsHuman, message: ens.message };
    }
    try {
      return await deps.runSingleProfile({
        profile,
        pickerTabId: ens.tabId,
        rowKeys: job.rowKeys,
        signal: deps.signal,
        onProgress: deps.onProgress
      });
    } finally {
      deps.onShopsChanged?.(job.profileId);
    }
  }

  const fmtAbort = deps.formatHumanAbortMessage ?? defaultHumanAbortMsg;
  const totalAccounts = jobs.length;
  const totalShops = jobs.reduce((acc, j) => acc + j.rowKeys.length, 0);
  let shopOffset = 0;
  let totalSynced = 0;
  let totalFailed = 0;
  let anyNeedsHuman = false;
  const summaries: string[] = [];

  for (let accIdx = 0; accIdx < jobs.length; accIdx++) {
    if (deps.signal.aborted) break;
    const job = jobs[accIdx];
    const profileSignal = deps.getProfileSignal(job.profileId);

    let profile: BrowserProfileDto;
    try {
      profile = await deps.getProfile(job.profileId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const pName = job.profileName ?? `#${job.profileId}`;
      totalFailed += job.rowKeys.length;
      summaries.push(`✗ [${pName}]: ${msg}`);
      deps.onLog('error', 'sync', `[Acc ${accIdx + 1}/${totalAccounts}: ${pName}] ${msg}`);
      shopOffset += job.rowKeys.length;
      continue;
    }

    const pName = job.profileName || profile.name;
    deps.onProgress({
      running: true,
      action: 'syncSelectedShops',
      profileId: job.profileId,
      currentIndex: shopOffset,
      total: totalShops,
      message: prefixPhase(accIdx, totalAccounts, pName, 'Đang mở danh sách shop (/portal/shop)...')
    });

    const ens = await deps.ensurePicker(profile, profileSignal);
    if (deps.signal.aborted) break;
    if (!ens.ok) {
      const abortReason = deps.getProfileAbortReason(job.profileId);
      const msg = abortReason ? fmtAbort(abortReason) : ens.message;
      const isHuman = Boolean(ens.needsHuman || abortReason);
      if (isHuman) anyNeedsHuman = true;
      totalFailed += job.rowKeys.length;
      summaries.push(`✗ [${pName}]: ${msg}`);
      deps.onLog(
        isHuman ? 'warn' : 'error',
        'sync',
        `[Acc ${accIdx + 1}/${totalAccounts}: ${pName}] ${msg} — chuyển sang tài khoản tiếp theo.`
      );
      shopOffset += job.rowKeys.length;
      continue;
    }

    let res: FlowActionResult;
    try {
      res = await deps.runSingleProfile({
        profile,
        pickerTabId: ens.tabId,
        rowKeys: job.rowKeys,
        signal: profileSignal,
        onProgress: (p) => {
          deps.onProgress({
            ...p,
            profileId: job.profileId,
            currentIndex: shopOffset + (p.currentIndex ?? 0),
            total: totalShops,
            message: prefixPhase(accIdx, totalAccounts, pName, p.message),
            needsHuman: anyNeedsHuman || p.needsHuman
          });
        }
      });
    } finally {
      deps.onShopsChanged?.(job.profileId);
    }

    const pAbortReason = deps.getProfileAbortReason(job.profileId);
    if (res.needsHuman || pAbortReason) {
      anyNeedsHuman = true;
    }
    const synced = res.syncedCount ?? (res.ok ? job.rowKeys.length : 0);
    const failed = res.failedCount ?? Math.max(0, job.rowKeys.length - synced);
    totalSynced += synced;
    totalFailed += failed;
    summaries.push(`${res.ok ? '✓' : '✗'} [${pName}]: ${res.message}`);
    shopOffset += job.rowKeys.length;
  }

  const headline = deps.signal.aborted
    ? `Đã dừng đồng bộ (${totalAccounts} acc): ${totalSynced}/${totalShops} shop xong, ${totalFailed} lỗi.`
    : `Hoàn tất đồng bộ ${totalAccounts} tài khoản: ${totalSynced}/${totalShops} shop xong, ${totalFailed} lỗi.`;
  return {
    ok: !deps.signal.aborted && !anyNeedsHuman && totalFailed === 0,
    needsHuman: anyNeedsHuman,
    syncedCount: totalSynced,
    failedCount: totalFailed,
    message: [headline, ...summaries].join('\n')
  };
}

// ═════════════ 5. Draft Action Multi-Profile ═════════════

export interface RunSequentialDraftActionProfilesDeps extends BaseMultiProfileDeps {
  action: ProductManDraftAction;
  jobs: PmProfileRowKeysJobInput[];
  runSingleProfile: (ctx: {
    profile: BrowserProfileDto;
    pickerTabId: string;
    rowKeys: string[];
    signal: AbortSignal;
    onProgress: (state: FlowProgressState) => void;
  }) => Promise<DraftActionResultDto>;
  onProgress: (state: FlowProgressState) => void;
}

export async function runSequentialDraftActionProfiles(
  deps: RunSequentialDraftActionProfilesDeps
): Promise<DraftActionResultDto> {
  const jobs = normalizeRowKeysJobs(0, [], deps.jobs);
  const verb = deps.action === 'publish' ? 'hiển thị' : 'xoá';
  if (jobs.length === 0) {
    return {
      ok: false,
      action: deps.action,
      completedShops: 0,
      failedShops: 0,
      perShopSummaries: [],
      message: `Chưa chọn shop nào để ${verb} bản nháp.`
    };
  }

  if (jobs.length === 1) {
    const job = jobs[0];
    const profile = await deps.getProfile(job.profileId);
    const pName = job.profileName || profile.name;
    const ens = await deps.ensurePicker(profile, deps.signal);
    if (!ens.ok) {
      return {
        ok: false,
        action: deps.action,
        needsHuman: ens.needsHuman,
        completedShops: 0,
        failedShops: job.rowKeys.length,
        perShopSummaries: [],
        message: ens.message
      };
    }
    try {
      const res = await deps.runSingleProfile({
        profile,
        pickerTabId: ens.tabId,
        rowKeys: job.rowKeys,
        signal: deps.signal,
        onProgress: deps.onProgress
      });
      return {
        ...res,
        perShopSummaries: (res.perShopSummaries ?? []).map((s) => ({
          ...s,
          profileId: s.profileId ?? job.profileId,
          profileName: s.profileName ?? pName
        }))
      };
    } finally {
      deps.onShopsChanged?.(job.profileId);
    }
  }

  const fmtAbort = deps.formatHumanAbortMessage ?? defaultHumanAbortMsg;
  const totalAccounts = jobs.length;
  const totalShops = jobs.reduce((acc, j) => acc + j.rowKeys.length, 0);
  let shopOffset = 0;
  let totalRounds = 0;
  let totalClicks = 0;
  let totalRemoved = 0;
  let completedShops = 0;
  let failedShops = 0;
  let anyNeedsHuman = false;
  const allSummaries: PerShopDraftSummaryDto[] = [];
  const sectionSummaries: string[] = [];

  for (let accIdx = 0; accIdx < jobs.length; accIdx++) {
    if (deps.signal.aborted) break;
    const job = jobs[accIdx];
    const profileSignal = deps.getProfileSignal(job.profileId);

    let profile: BrowserProfileDto;
    try {
      profile = await deps.getProfile(job.profileId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const pName = job.profileName ?? `#${job.profileId}`;
      failedShops += job.rowKeys.length;
      for (const rk of job.rowKeys) {
        allSummaries.push({
          profileId: job.profileId,
          profileName: pName,
          rowKey: rk,
          ok: false,
          summaryText: msg
        });
      }
      sectionSummaries.push(`=== [Acc ${accIdx + 1}/${totalAccounts}] ${pName} ===\n✗ ${msg}`);
      deps.onLog('error', 'draft', `[Acc ${accIdx + 1}/${totalAccounts}: ${pName}] ${msg}`);
      shopOffset += job.rowKeys.length;
      continue;
    }

    const pName = job.profileName || profile.name;
    deps.onProgress({
      running: true,
      action: `productMan:${deps.action}Drafts`,
      profileId: job.profileId,
      currentIndex: shopOffset,
      total: totalShops,
      message: prefixPhase(accIdx, totalAccounts, pName, 'Đang mở danh sách shop (/portal/shop)...')
    });

    const ens = await deps.ensurePicker(profile, profileSignal);
    if (deps.signal.aborted) break;
    if (!ens.ok) {
      const abortReason = deps.getProfileAbortReason(job.profileId);
      const msg = abortReason ? fmtAbort(abortReason) : ens.message;
      const isHuman = Boolean(ens.needsHuman || abortReason);
      if (isHuman) anyNeedsHuman = true;
      failedShops += job.rowKeys.length;
      for (const rk of job.rowKeys) {
        allSummaries.push({
          profileId: job.profileId,
          profileName: pName,
          rowKey: rk,
          ok: false,
          summaryText: msg
        });
      }
      sectionSummaries.push(`=== [Acc ${accIdx + 1}/${totalAccounts}] ${pName} ===\n✗ ${msg}`);
      deps.onLog(
        isHuman ? 'warn' : 'error',
        'draft',
        `[Acc ${accIdx + 1}/${totalAccounts}: ${pName}] ${msg} — chuyển sang tài khoản tiếp theo.`
      );
      shopOffset += job.rowKeys.length;
      continue;
    }

    let res: DraftActionResultDto;
    try {
      res = await deps.runSingleProfile({
        profile,
        pickerTabId: ens.tabId,
        rowKeys: job.rowKeys,
        signal: profileSignal,
        onProgress: (p) => {
          deps.onProgress({
            ...p,
            profileId: job.profileId,
            currentIndex: shopOffset + (p.currentIndex ?? 0),
            total: totalShops,
            message: prefixPhase(accIdx, totalAccounts, pName, p.message),
            needsHuman: anyNeedsHuman || p.needsHuman
          });
        }
      });
    } finally {
      deps.onShopsChanged?.(job.profileId);
    }

    const pAbortReason = deps.getProfileAbortReason(job.profileId);
    if (res.needsHuman || pAbortReason) anyNeedsHuman = true;

    totalRounds += res.rounds ?? 0;
    totalClicks += res.clicks ?? 0;
    totalRemoved += res.removed ?? 0;
    completedShops += res.completedShops ?? (res.ok ? job.rowKeys.length : 0);
    failedShops += res.failedShops ?? (res.ok ? 0 : Math.max(0, job.rowKeys.length - (res.completedShops ?? 0)));
    for (const s of res.perShopSummaries ?? []) {
      allSummaries.push({
        ...s,
        profileId: s.profileId ?? job.profileId,
        profileName: s.profileName ?? pName
      });
    }
    sectionSummaries.push(
      `=== [Acc ${accIdx + 1}/${totalAccounts}] ${pName} ===\n${res.summaryText || res.message}`
    );
    shopOffset += job.rowKeys.length;
  }

  const verbCap = deps.action === 'publish' ? 'Hiển thị' : 'Xoá';
  const headline = deps.signal.aborted
    ? `Đã dừng ${verbCap} bản nháp (${totalAccounts} acc): ${completedShops}/${totalShops} shop xong (${failedShops} lỗi) · ${totalClicks} lần bấm · ${totalRemoved} SP rời bản nháp.`
    : `Hoàn tất ${verbCap} bản nháp ${totalAccounts} tài khoản: ${completedShops}/${totalShops} shop xong (${failedShops} lỗi) · ${totalClicks} lần bấm · ${totalRemoved} SP rời bản nháp.`;
  const summaryText = [headline, ...sectionSummaries].join('\n\n');

  return {
    ok: !deps.signal.aborted && !anyNeedsHuman && failedShops === 0,
    action: deps.action,
    needsHuman: anyNeedsHuman,
    rounds: totalRounds,
    clicks: totalClicks,
    removed: totalRemoved,
    completedShops,
    failedShops,
    perShopSummaries: allSummaries,
    summaryText,
    message: summaryText
  };
}
