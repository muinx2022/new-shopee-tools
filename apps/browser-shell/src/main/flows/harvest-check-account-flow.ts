import { randomUUID } from 'node:crypto';
import type {
  BrowserProfileDto,
  HarvestAcquireCheckProxyInput,
  HarvestAcquireCheckProxyResultDto,
  HarvestCheckOkRowDto,
  HarvestCheckRunInput,
  HarvestCheckRunStatusDto,
  HarvestCheckSettingsDto,
  HarvestRecordCheckOkInput,
  LogLevel
} from '@new-shopee-tools/shared-contracts';
import { sleepAbortable } from '../tab-wait-helpers';
import {
  maskBuyerLoginLine,
  parseBuyerLoginLine,
  sanitizeCheckPartitionKey,
  type EnsureBuyerLoggedInResult
} from './harvest-buyer-auth';

export function createIdleHarvestCheckStatus(): HarvestCheckRunStatusDto {
  return {
    running: false,
    runId: null,
    lanes: 2,
    processed: 0,
    total: 0,
    okCount: 0,
    wrongPasswordCount: 0,
    needsManualCount: 0,
    errorCount: 0,
    remainingAccountsText: '',
    phaseText: 'Sẵn sàng',
    message: 'Sẵn sàng',
    ok: true
  };
}

export interface HarvestCheckAccountSidecarApi {
  harvestSaveCheckSettings: (input: HarvestCheckSettingsDto) => Promise<HarvestCheckSettingsDto>;
  harvestAcquireFreshCheckProxy: (
    input: HarvestAcquireCheckProxyInput
  ) => Promise<HarvestAcquireCheckProxyResultDto>;
  harvestRecordCheckOk: (input: HarvestRecordCheckOkInput) => Promise<HarvestCheckOkRowDto>;
}

export interface HarvestCheckAccountFlowDeps {
  sidecar: HarvestCheckAccountSidecarApi;
  clearPartitionCookies: (partitionKey: string) => Promise<number | void>;
  applyProxyForProfile?: (profile: BrowserProfileDto) => Promise<void>;
  openTabForProfile: (profile: BrowserProfileDto, initialUrl: string) => Promise<{ tabId: string }>;
  closeTab: (tabId: string) => void;
  ensureBuyerLoggedIn: (opts: {
    partitionKey: string;
    displayName: string;
    loginLine: string;
    profile: BrowserProfileDto;
    tabId: string;
    signal?: AbortSignal;
  }) => Promise<EnsureBuyerLoggedInResult>;
  onStatusChange?: (status: HarvestCheckRunStatusDto) => void;
  onLog?: (level: LogLevel, source: string, message: string) => void;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function defaultAbortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return sleepAbortable(ms, signal).catch(() => undefined);
}

function splitNonEmptyLines(raw: string): string[] {
  return (raw ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

function buildCheckRuntimeProfile(
  laneId: number,
  displayName: string,
  partitionKey: string,
  proxyUrl: string | null
): BrowserProfileDto {
  const now = new Date().toISOString();
  return {
    id: -1_000_000 - laneId,
    name: displayName,
    lane: 'harvest',
    loginType: 'direct',
    subaccountUser: null,
    proxyUrl: proxyUrl?.trim() || null,
    notes: null,
    partitionKey,
    shopCount: 0,
    createdAt: now,
    updatedAt: now
  };
}

export async function runHarvestCheckAccountFlow(
  input: HarvestCheckRunInput,
  deps: HarvestCheckAccountFlowDeps
): Promise<HarvestCheckRunStatusDto> {
  const log = (level: LogLevel, message: string) => deps.onLog?.(level, 'harvest-check', message);
  const sleepFn = deps.sleep ?? defaultAbortableSleep;

  const lines = splitNonEmptyLines(input.accountsText);
  const proxyLines = splitNonEmptyLines(input.proxyListText);
  const holdSeconds = Math.max(0, Math.min(30, Math.round(input.holdSeconds ?? 5)));
  const lanes = Math.max(1, Math.min(5, Math.round(input.lanes || 2), Math.max(1, lines.length)));

  const status: HarvestCheckRunStatusDto = {
    ...createIdleHarvestCheckStatus(),
    runId: `chk-${randomUUID().slice(0, 8)}`,
    lanes,
    total: lines.length,
    remainingAccountsText: lines.join('\n')
  };

  const emitStatus = (patch?: Partial<HarvestCheckRunStatusDto>): HarvestCheckRunStatusDto => {
    if (patch) Object.assign(status, patch);
    const snap = { ...status };
    deps.onStatusChange?.(snap);
    return snap;
  };

  const persistSettings = async (remainingText: string) => {
    await deps.sidecar
      .harvestSaveCheckSettings({
        accountsText: remainingText,
        proxyListText: proxyLines.join('\n'),
        lanes: Math.max(1, Math.min(5, Math.round(input.lanes || 2))),
        holdSeconds
      })
      .catch(() => undefined);
  };

  if (lines.length === 0) {
    const msg = 'Danh sách tài khoản Check Acc đang trống.';
    await persistSettings('');
    return emitStatus({ running: false, ok: true, phaseText: msg, message: msg });
  }

  await persistSettings(lines.join('\n'));
  emitStatus({
    running: true,
    ok: true,
    phaseText: `Đang kiểm tra ${lines.length} tài khoản trên ${lanes} luồng...`,
    message: `Đang kiểm tra ${lines.length} tài khoản...`
  });

  const removedIndices = new Set<number>();
  const okPartitions = new Set<string>();
  const partitionLocks = new Map<string, Promise<void>>();
  const withPartitionLock = async <T>(partitionKey: string, fn: () => Promise<T>): Promise<T> => {
    const prev = partitionLocks.get(partitionKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(
      () => gate,
      () => gate
    );
    partitionLocks.set(partitionKey, tail);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (partitionLocks.get(partitionKey) === tail) {
        partitionLocks.delete(partitionKey);
      }
    }
  };
  let nextIdx = 0;
  let fatalStopReason: string | null = null;
  let persistChain: Promise<void> = Promise.resolve();

  const buildRemainingText = () =>
    lines.filter((_line, idx) => !removedIndices.has(idx)).join('\n');

  const queuePersistRemaining = () => {
    const text = buildRemainingText();
    status.remainingAccountsText = text;
    persistChain = persistChain.then(() => persistSettings(text));
    return persistChain;
  };

  const acquireProxyForWorker = async (
    laneId: number
  ): Promise<{ ok: true; proxyUrl: string | null; maskedProxy: string } | { ok: false; fatal: boolean; reason: string }> => {
    if (proxyLines.length === 0) {
      return { ok: true, proxyUrl: null, maskedProxy: 'IP trực tiếp' };
    }

    for (;;) {
      if (deps.signal?.aborted) {
        return { ok: false, fatal: false, reason: 'aborted' };
      }
      if (fatalStopReason) {
        return { ok: false, fatal: true, reason: fatalStopReason };
      }

      const res = await deps.sidecar.harvestAcquireFreshCheckProxy({
        rawLines: proxyLines,
        region: input.region ?? 'random',
        proxyType: input.proxyType ?? 'http'
      });

      if (res.isKeyFatal) {
        const msg = `KiotProxy lỗi nghiêm trọng (${res.error || 'KEY_EXPIRED'}) — dừng toàn bộ Check Acc.`;
        fatalStopReason = msg;
        log('error', msg);
        return { ok: false, fatal: true, reason: msg };
      }

      if (res.ok) {
        return {
          ok: true,
          proxyUrl: res.proxyUrl,
          maskedProxy: res.maskedProxy || 'Proxy'
        };
      }

      if (res.cooldownWaitMs > 0) {
        const waitMs = Math.min(res.cooldownWaitMs, 150_000);
        log(
          'info',
          `[Luồng ${laneId}] KiotProxy đang cooldown — chờ ${Math.ceil(waitMs / 1000)}s...`
        );
        emitStatus({
          phaseText: `Chờ KiotProxy cooldown ${Math.ceil(waitMs / 1000)}s...`
        });
        await sleepFn(waitMs, deps.signal);
        continue;
      }

      return {
        ok: false,
        fatal: false,
        reason: res.error || 'Không lấy được proxy kiểm tra.'
      };
    }
  };

  const runWorker = async (laneId: number): Promise<void> => {
    for (;;) {
      if (deps.signal?.aborted || fatalStopReason) break;
      const idx = nextIdx++;
      if (idx >= lines.length) break;

      const line = lines[idx];
      const masked = maskBuyerLoginLine(line);
      const parsed = parseBuyerLoginLine(line, { cookieOptional: true });
      if (!parsed.ok || !parsed.username || !parsed.password) {
        log('warn', `[Luồng ${laneId}] Dòng không hợp lệ (${masked}): ${parsed.error}`);
        removedIndices.add(idx);
        status.processed++;
        status.wrongPasswordCount++;
        await queuePersistRemaining();
        emitStatus();
        continue;
      }

      const proxyRes = await acquireProxyForWorker(laneId);
      if (!proxyRes.ok) {
        if (proxyRes.reason === 'aborted' || deps.signal?.aborted) break;
        if (proxyRes.fatal || fatalStopReason) break;
        log('warn', `[Luồng ${laneId}] [${parsed.username}] Lỗi proxy: ${proxyRes.reason}`);
        status.processed++;
        status.needsManualCount++;
        await queuePersistRemaining();
        emitStatus();
        continue;
      }

      const partitionKey = sanitizeCheckPartitionKey(parsed.username);
      await withPartitionLock(partitionKey, async () => {
        if (deps.signal?.aborted || fatalStopReason) return;
        if (!okPartitions.has(partitionKey)) {
          await Promise.resolve(deps.clearPartitionCookies(partitionKey)).catch(() => undefined);
        }

        const profile = buildCheckRuntimeProfile(
          laneId,
          `Check:${parsed.username}`,
          partitionKey,
          proxyRes.proxyUrl
        );
        let tabId: string | null = null;
        let outcome: EnsureBuyerLoggedInResult = { outcome: 'network_error', reason: 'Chưa chạy' };

        try {
          await deps.applyProxyForProfile?.(profile);
          const opened = await deps.openTabForProfile(profile, 'about:blank');
          tabId = opened.tabId;

          emitStatus({
            phaseText: `[Luồng ${laneId}] Đang check ${parsed.username} (${proxyRes.maskedProxy})...`
          });

          outcome = await deps.ensureBuyerLoggedIn({
            partitionKey,
            displayName: `Check:${parsed.username}`,
            loginLine: line,
            profile,
            tabId,
            signal: deps.signal
          });

          if (holdSeconds > 0 && outcome.outcome !== 'aborted' && !deps.signal?.aborted) {
            await sleepFn(holdSeconds * 1000, deps.signal);
          }
        } catch (err) {
          if (deps.signal?.aborted) {
            outcome = { outcome: 'aborted' };
          } else {
            outcome = {
              outcome: 'network_error',
              reason: err instanceof Error ? err.message : String(err)
            };
          }
        } finally {
          if (tabId) {
            try {
              deps.closeTab(tabId);
            } catch {
              // ignore
            }
          }
        }

        if (outcome.outcome === 'aborted' || deps.signal?.aborted) {
          return;
        }

        status.processed++;
        if (outcome.outcome === 'logged_in') {
          okPartitions.add(partitionKey);
          await deps.sidecar.harvestRecordCheckOk({
            loginLine: line,
            username: parsed.username,
            partitionKey,
            statusText: 'OK'
          });
          removedIndices.add(idx);
          status.okCount++;
          log('success', `[Luồng ${laneId}] OK: ${parsed.username} (giữ cookie trong phiên check).`);
        } else if (
          outcome.outcome === 'wrong_credentials' ||
          outcome.outcome === 'account_locked'
        ) {
          removedIndices.add(idx);
          if (!okPartitions.has(partitionKey)) {
            await Promise.resolve(deps.clearPartitionCookies(partitionKey)).catch(() => undefined);
          }
          status.wrongPasswordCount++;
          log('warn', `[Luồng ${laneId}] Sai MK / khóa: ${parsed.username} — ${outcome.reason ?? outcome.outcome}`);
        } else if (
          outcome.outcome === 'needs_manual' ||
          outcome.outcome === 'traffic_blocked'
        ) {
          if (!okPartitions.has(partitionKey)) {
            await Promise.resolve(deps.clearPartitionCookies(partitionKey)).catch(() => undefined);
          }
          status.needsManualCount++;
          log('warn', `[Luồng ${laneId}] Cần xử lý tay: ${parsed.username} — ${outcome.reason ?? outcome.outcome}`);
        } else {
          if (!okPartitions.has(partitionKey)) {
            await Promise.resolve(deps.clearPartitionCookies(partitionKey)).catch(() => undefined);
          }
          status.errorCount++;
          log('error', `[Luồng ${laneId}] Lỗi: ${parsed.username} — ${outcome.reason ?? outcome.outcome}`);
        }

        await queuePersistRemaining();
        emitStatus();
      });
    }
  };

  await Promise.all(Array.from({ length: lanes }, (_v, i) => runWorker(i + 1)));
  await persistChain;

  const finalRemaining = buildRemainingText();
  const finalOk = !fatalStopReason && !deps.signal?.aborted;
  const finalMsg = fatalStopReason
    ? fatalStopReason
    : deps.signal?.aborted
      ? `Đã dừng Check Acc (${status.processed}/${status.total}).`
      : `Hoàn tất Check Acc: OK ${status.okCount} • Sai/Khóa ${status.wrongPasswordCount} • Thủ công ${status.needsManualCount} • Lỗi ${status.errorCount}.`;

  return emitStatus({
    running: false,
    ok: finalOk,
    remainingAccountsText: finalRemaining,
    phaseText: finalMsg,
    message: finalMsg
  });
}
