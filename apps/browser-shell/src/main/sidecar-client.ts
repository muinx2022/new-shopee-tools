import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AddManualShopInput,
  BrowserProfileDto,
  CreateDeleteRequestInput,
  DeleteClaimResponseDto,
  DeletePendingResponseDto,
  DeleteRequestInfoDto,
  DeleteResultRequestDto,
  DeleteResultResponseDto,
  DeleteUnconfirmedResponseDto,
  DiscoveredShopDto,
  ExportGridXlsxRequestDto,
  ExportGridXlsxResultDto,
  HarvestAcquireCheckProxyInput,
  HarvestAcquireCheckProxyResultDto,
  HarvestAccountsBundleDto,
  HarvestBulkImportAccountsInput,
  HarvestBulkImportAccountsResultDto,
  HarvestBuyerAccountDto,
  HarvestCheckOkRowDto,
  HarvestCheckSettingsDto,
  HarvestDownloadVideoInput,
  HarvestDownloadVideoResultDto,
  HarvestFlushOutboxResultDto,
  HarvestGetStatsInput,
  HarvestImportLegacyResultDto,
  HarvestMarkAccountStateInput,
  HarvestPlanRunInput,
  HarvestPlanRunResultDto,
  HarvestPromoteCheckOkItemDto,
  HarvestReadLegacyProfileCookiesInput,
  HarvestReadLegacyProfileCookiesResultDto,
  HarvestRecordCheckOkInput,
  HarvestRecordFailureInput,
  HarvestRecordFailureResultDto,
  HarvestRequeueFailedResultDto,
  HarvestResetSheetsInput,
  HarvestResetSheetsResultDto,
  HarvestResolveAccountProxyInput,
  HarvestResolveAccountProxyResultDto,
  HarvestSaveBuyerAccountInput,
  HarvestSaveFetchedMediaInput,
  HarvestSaveFetchedMediaResultDto,
  HarvestSaveItemInput,
  HarvestSaveItemResultDto,
  HarvestSaveProxyPoolInput,
  HarvestSaveProxyPoolResultDto,
  HarvestScanWorkbookInput,
  HarvestScanWorkbookResultDto,
  HarvestSettingsDto,
  HarvestStatsDto,
  HarvestTestProxiesInput,
  HarvestTestProxiesResultDto,
  HubConfigDto,
  HubSellerShopInfoDto,
  HubSellerShopProductDto,
  HubTestResultDto,
  JsonRpcResponse,
  OrdersAckHubCommandInput,
  OrdersAutoLoopSettingsDto,
  OrdersCommitReturnCheckInput,
  OrdersCommitReturnCheckResultDto,
  OrdersDashboardStatsDto,
  OrdersDashboardStatsInput,
  OrdersDecideAddressStepInput,
  OrdersDecideAddressStepResultDto,
  OrdersDismissPickupAlertInput,
  OrdersDismissPickupAlertResultDto,
  OrdersEvalReturnPageInput,
  OrdersEvalReturnPageResultDto,
  OrdersExportCsvInput,
  OrdersExportCsvResultDto,
  OrdersGetReturnCheckStateInput,
  OrdersGetSlipInfoInput,
  OrdersGsheetConfigDto,
  OrdersGsheetPushResultDto,
  OrdersListMissingSlipsInput,
  OrdersListPickupAlertsInput,
  OrdersListPickupAlertsResultDto,
  OrdersListReturnCodesInput,
  OrdersListReturnCodesResultDto,
  OrdersListShopStatesInput,
  OrdersMissingSlipsResultDto,
  OrdersNotifyConfigDto,
  OrdersPersistSyncInput,
  OrdersPersistSyncResultDto,
  OrdersPollHubHeartbeatResultDto,
  OrdersPreparedByDayInput,
  OrdersPreparedByDayResultDto,
  OrdersPrepareFinalsInput,
  OrdersPrepareFinalsResultDto,
  OrdersProfileSettingsDto,
  OrdersPullGsheetConfigResultDto,
  OrdersPushPendingInput,
  OrdersPushPendingResultDto,
  OrdersPushToGsheetInput,
  OrdersQueryInput,
  OrdersQueryResultDto,
  OrdersRecordPickupAlertInput,
  OrdersRecordPickupAlertResultDto,
  OrdersRecordPreparedOrderInput,
  OrdersRecordPreparedResultDto,
  OrdersReportShopVisitInput,
  OrdersReportShopVisitResultDto,
  OrdersResetGsheetFlagsInput,
  OrdersResetGsheetFlagsResultDto,
  OrdersReturnCheckStateDto,
  OrdersSaveGsheetConfigInput,
  OrdersSaveGsheetConfigResultDto,
  OrdersSaveNotifyConfigInput,
  OrdersSaveNotifyConfigResultDto,
  OrdersSaveProfileSettingsInput,
  OrdersSaveProfileSettingsResultDto,
  OrdersSaveSlipPdfInput,
  OrdersSaveSlipResultDto,
  OrdersShopDto,
  OrdersShopStateDto,
  OrdersSlipInfoDto,
  OrdersStatsDto,
  OrdersStatsInput,
  OrdersSyncDirectoryInput,
  OrdersSyncDirectoryResultDto,
  OrdersSyncPickupAlertsResultDto,
  OrdersTestNotifyWebhookInput,
  OrdersTestNotifyWebhookResultDto,
  MktBuildProgramPlanInput,
  MktCheckDueSchedulesInput,
  MktCheckDueSchedulesResponseDto,
  MktClaimAutoAttemptInput,
  MktClaimAutoAttemptResponseDto,
  MktConfigDto,
  MktDueScheduleItemDto,
  MktFinalizeProgramRunInput,
  MktFinalizeProgramRunResponseDto,
  MktGlobalSettingsDto,
  MktImportProfilesResultDto,
  MktListShopResultsByDayInput,
  MktProfileSummaryDto,
  MktProgramPlanDto,
  MktRecordShopResultInput,
  MktRecordShopResultResponseDto,
  MktResetProgressInput,
  MktResetProgressResponseDto,
  MktSaveConfigInput,
  MktSaveConfigResponseDto,
  MktShopDayRowDto,
  MktShopResultsByDayResponseDto,
  MktSyncHubResultDto,
  MktUpdateFlashSkuProgressInput,
  MktUpdateFlashSkuProgressResponseDto,
  PickerShopEntry,
  PmAutoUploadExportShopInput,
  PmAutoUploadExportShopResultDto,
  PmAutoUploadPrepareInput,
  PmAutoUploadPrepareResultDto,
  PmBatchClearResultDto,
  PmExistingPreviewDto,
  PmExportBatchDto,
  PmExportConfigBundleDto,
  PmExportJobStatusDto,
  PmExportSettingsDto,
  PmExportShopDto,
  PmHubStorageStatsDto,
  PmImportLegacyResultDto,
  PmSaveShopExportConfigInput,
  PmStartExportInput,
  PmTemplateInfoDto,
  PmUnblockPreviewDto,
  PmVideoPlanItemInput,
  PmVideoPlanResultDto,
  PmVideoPrepareFileResultDto,
  PmVideoRoundShopDto,
  PmVideoRoundStatus,
  PmVideoSourceInspectResultDto,
  SaveHubConfigInput,
  SaveProfileInput,
  SellerShopSalesEvaluationDto,
  SellerSyncSnapshotPayload,
  SidecarPingResultDto,
  SyncLatestSnapshotResultDto,
  SyncRecordResultDto
} from '@new-shopee-tools/shared-contracts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export interface SidecarLogger {
  info: (source: string, message: string) => void;
  warn: (source: string, message: string) => void;
  error: (source: string, message: string) => void;
}

export interface SidecarClientOptions {
  dataDir?: string;
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

export interface SidecarLaunchTarget {
  command: string;
  args: string[];
  resolvedPath: string;
}

export function selectNewestCandidate(
  candidates: string[],
  statFn: (p: string) => { mtimeMs: number } | null = (p) => {
    try {
      return existsSync(p) ? statSync(p) : null;
    } catch {
      return null;
    }
  }
): string | null {
  let bestPath: string | null = null;
  let bestMtime = -Infinity;

  for (const candidate of candidates) {
    const stat = statFn(candidate);
    if (!stat || !Number.isFinite(stat.mtimeMs)) continue;
    if (bestPath === null || stat.mtimeMs > bestMtime) {
      bestPath = candidate;
      bestMtime = stat.mtimeMs;
    }
  }

  return bestPath;
}

export function resolveSidecarLaunchTarget(
  options: { resourcesPath?: string } = {}
): SidecarLaunchTarget {
  const envPath = process.env.SHOPEE_SIDECAR_PATH?.trim();
  if (envPath && existsSync(envPath)) {
    if (envPath.toLowerCase().endsWith('.dll')) {
      return { command: 'dotnet', args: [envPath], resolvedPath: envPath };
    }
    return { command: envPath, args: [], resolvedPath: envPath };
  }

  const resourcesPath =
    options.resourcesPath?.trim() ||
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath?.trim();
  if (resourcesPath) {
    const packagedExe = resolve(resourcesPath, 'sidecar/Shopee.Sidecar.exe');
    if (existsSync(packagedExe)) {
      return { command: packagedExe, args: [], resolvedPath: packagedExe };
    }
    const packagedDll = resolve(resourcesPath, 'sidecar/Shopee.Sidecar.dll');
    if (existsSync(packagedDll)) {
      return { command: 'dotnet', args: [packagedDll], resolvedPath: packagedDll };
    }
  }

  const candidateRoots = [
    resolve(__dirname, '../../../../..'),
    resolve(__dirname, '../../../..'),
    resolve(process.cwd(), '../..'),
    process.cwd()
  ];

  const uniqueRoots = [...new Set(candidateRoots)];
  const relExeCandidates = [
    'sidecar/Shopee.Sidecar/bin/Release/net8.0/Shopee.Sidecar.exe',
    'sidecar/Shopee.Sidecar/bin/Debug/net8.0/Shopee.Sidecar.exe',
    'sidecar/Shopee.Sidecar/bin/Publish/win-x64/Shopee.Sidecar.exe'
  ];
  const relDllCandidates = [
    'sidecar/Shopee.Sidecar/bin/Release/net8.0/Shopee.Sidecar.dll',
    'sidecar/Shopee.Sidecar/bin/Debug/net8.0/Shopee.Sidecar.dll'
  ];

  const exeCandidates = uniqueRoots.flatMap((root) =>
    relExeCandidates.map((rel) => resolve(root, rel))
  );
  const newestExe = selectNewestCandidate(exeCandidates);
  if (newestExe) {
    return { command: newestExe, args: [], resolvedPath: newestExe };
  }

  const dllCandidates = uniqueRoots.flatMap((root) =>
    relDllCandidates.map((rel) => resolve(root, rel))
  );
  const newestDll = selectNewestCandidate(dllCandidates);
  if (newestDll) {
    return { command: 'dotnet', args: [newestDll], resolvedPath: newestDll };
  }

  throw new Error(
    'Không tìm thấy Shopee.Sidecar.exe (hoặc .dll). Hãy chạy: dotnet build sidecar/Shopee.Sidecar/Shopee.Sidecar.csproj -c Release'
  );
}

export class SidecarClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private startPromise: Promise<SidecarPingResultDto> | null = null;
  private stdoutBuffer = '';
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private lastInfo: SidecarPingResultDto | null = null;
  private lastError: string | null = null;
  private stopping = false;
  private statusListener?: (status: { connected: boolean; lastError: string | null; info: SidecarPingResultDto | null }) => void;

  constructor(
    private readonly logger: SidecarLogger,
    private readonly options: SidecarClientOptions = {}
  ) {}

  onStatusChange(listener: (status: { connected: boolean; lastError: string | null; info: SidecarPingResultDto | null }) => void): void {
    this.statusListener = listener;
  }

  getStatus(): { connected: boolean; lastError: string | null; info: SidecarPingResultDto | null } {
    return {
      connected: !this.stopping && this.child !== null && !this.child.killed && this.child.exitCode === null,
      lastError: this.lastError,
      info: this.lastInfo
    };
  }

  private emitStatus(): void {
    this.statusListener?.(this.getStatus());
  }

  start(): Promise<SidecarPingResultDto> {
    if (this.startPromise) {
      return this.startPromise;
    }
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.ping();
    }

    const promise = this.startInternal().finally(() => {
      if (this.startPromise === promise) {
        this.startPromise = null;
      }
    });
    this.startPromise = promise;
    return promise;
  }

  private async startInternal(): Promise<SidecarPingResultDto> {
    this.stopping = false;
    this.lastError = null;
    const target = resolveSidecarLaunchTarget();
    const spawnArgs = this.options.dataDir
      ? [...target.args, '--data-dir', this.options.dataDir]
      : [...target.args];
    this.logger.info(
      'sidecar',
      `Khởi chạy Sidecar: ${target.resolvedPath}${this.options.dataDir ? ` --data-dir ${this.options.dataDir}` : ''}`
    );

    const child = spawn(target.command, spawnArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    this.child = child;
    this.stdoutBuffer = '';

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stdin.on('error', (err) => {
      this.logger.warn('sidecar:stdin', `Lỗi ghi stdin Sidecar: ${err.message}`);
    });

    child.stdout.on('data', (chunk: string) => {
      this.handleStdoutChunk(chunk);
    });

    child.stderr.on('data', (chunk: string) => {
      const lines = chunk.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      for (const line of lines) {
        this.logger.warn('sidecar:stderr', line);
      }
    });

    child.on('error', (err) => {
      this.lastError = err.message;
      this.logger.error('sidecar', `Lỗi tiến trình Sidecar: ${err.message}`);
      this.rejectAllPending(new Error(`Sidecar process error: ${err.message}`));
      this.emitStatus();
    });

    child.on('exit', (code, signal) => {
      const wasExpected = this.stopping;
      this.child = null;
      const reason = `Sidecar đã thoát (code=${code ?? 'null'}, signal=${signal ?? 'null'})`;
      if (!wasExpected) {
        this.lastError = reason;
        this.logger.error('sidecar', reason);
      } else {
        this.logger.info('sidecar', reason);
      }
      this.rejectAllPending(new Error(reason));
      this.emitStatus();
    });

    try {
      const info = await this.ping();
      this.lastInfo = info;
      this.lastError = null;
      this.emitStatus();
      return info;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      this.emitStatus();
      await this.stop();
      throw err;
    }
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.stopping = true;
    this.rejectAllPending(new Error('Sidecar đang đóng'));

    await new Promise<void>((resolveStop) => {
      let finished = false;
      let killGraceTimer: NodeJS.Timeout | null = null;

      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(killTimer);
        if (killGraceTimer) clearTimeout(killGraceTimer);
        resolveStop();
      };

      const killTimer = setTimeout(() => {
        try {
          if (child.exitCode === null) {
            child.kill();
          }
        } catch {
          // ignore
        }
        killGraceTimer = setTimeout(done, 500);
      }, 10_000);

      child.once('exit', done);

      try {
        child.stdin.end();
      } catch {
        try {
          child.kill();
        } catch {
          // ignore
        }
        killGraceTimer = setTimeout(done, 500);
      }
    });

    this.child = null;
    this.emitStatus();
  }

  private handleStdoutChunk(chunk: string): void {
    this.stdoutBuffer += chunk;
    let nlIndex = this.stdoutBuffer.indexOf('\n');
    while (nlIndex >= 0) {
      const rawLine = this.stdoutBuffer.slice(0, nlIndex).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(nlIndex + 1);
      if (rawLine) {
        this.handleLine(rawLine);
      }
      nlIndex = this.stdoutBuffer.indexOf('\n');
    }
  }

  private handleLine(rawLine: string): void {
    let parsed: JsonRpcResponse;
    try {
      parsed = JSON.parse(rawLine) as JsonRpcResponse;
    } catch {
      this.logger.warn('sidecar:stdout', rawLine);
      return;
    }

    if (parsed.id === null || parsed.id === undefined) {
      return;
    }

    const req = this.pending.get(parsed.id);
    if (!req) return;
    this.pending.delete(parsed.id);
    clearTimeout(req.timer);

    if (parsed.error) {
      const msg = parsed.error.message || `RPC error ${parsed.error.code}`;
      req.reject(new Error(`[${req.method}] ${msg}`));
      return;
    }

    req.resolve(parsed.result);
  }

  private rejectAllPending(err: Error): void {
    for (const [id, req] of this.pending.entries()) {
      clearTimeout(req.timer);
      req.reject(err);
      this.pending.delete(id);
    }
  }

  async call<T>(method: string, params?: unknown, timeoutMs = 30_000): Promise<T> {
    const stdin = this.child?.stdin;
    if (
      this.stopping ||
      !this.child ||
      this.child.exitCode !== null ||
      this.child.killed ||
      !stdin ||
      stdin.destroyed ||
      stdin.writableEnded ||
      stdin.writableFinished ||
      !stdin.writable
    ) {
      throw new Error(
        this.stopping
          ? `Sidecar đang đóng khi gọi ${method}`
          : `Sidecar chưa kết nối khi gọi ${method}`
      );
    }

    const id = this.nextId++;
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      params: params ?? {}
    }) + '\n';

    return new Promise<T>((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectCall(new Error(`Timeout (${timeoutMs}ms) khi gọi Sidecar ${method}`));
      }, timeoutMs);

      this.pending.set(id, {
        method,
        resolve: (value) => resolveCall(value as T),
        reject: rejectCall,
        timer
      });

      try {
        stdin.write(payload, 'utf8', (err) => {
          if (err) {
            const pendingReq = this.pending.get(id);
            if (pendingReq) {
              clearTimeout(pendingReq.timer);
              this.pending.delete(id);
              rejectCall(new Error(`Không ghi được stdin Sidecar (${method}): ${err.message}`));
            }
          }
        });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectCall(
          new Error(
            `Không ghi được stdin Sidecar (${method}): ${err instanceof Error ? err.message : String(err)}`
          )
        );
      }
    });
  }

  // Exact 12 JSON-RPC 2.0 methods implemented by Shopee.Sidecar
  async ping(): Promise<SidecarPingResultDto> {
    const res = await this.call<SidecarPingResultDto>('system.ping', {}, 10_000);
    this.lastInfo = res;
    return res;
  }

  async listProfiles(): Promise<BrowserProfileDto[]> {
    const res = await this.call<{ profiles: BrowserProfileDto[] }>('profiles.list', {});
    return res.profiles ?? [];
  }

  async saveProfile(input: SaveProfileInput): Promise<BrowserProfileDto> {
    const res = await this.call<{ profile: BrowserProfileDto }>('profiles.save', input);
    return res.profile;
  }

  deleteProfile(id: number): Promise<{ deleted: boolean }> {
    return this.call<{ deleted: boolean }>('profiles.delete', { id });
  }

  async listShops(profileId?: number): Promise<DiscoveredShopDto[]> {
    const res = await this.call<{ shops: DiscoveredShopDto[] }>(
      'shops.list',
      profileId !== undefined ? { profileId } : {}
    );
    return res.shops ?? [];
  }

  upsertShopsFromPicker(profileId: number, shops: PickerShopEntry[], complete: boolean): Promise<{ total: number }> {
    return this.call<{ total: number }>('shops.upsertFromPicker', { profileId, shops, complete });
  }

  updateShopInfo(params: {
    profileId: number;
    rowKey?: string | null;
    shopId: number;
    shopName?: string | null;
  }): Promise<{ updated: boolean }> {
    return this.call<{ updated: boolean }>('shops.updateShopInfo', params);
  }

  async addManualShop(input: AddManualShopInput): Promise<DiscoveredShopDto> {
    const res = await this.call<{ shop: DiscoveredShopDto }>('shops.addManual', input);
    return res.shop;
  }

  deleteShop(profileId: number, discoveredShopId: number): Promise<{ deleted: boolean }> {
    return this.call<{ deleted: boolean }>('shops.delete', { profileId, discoveredShopId });
  }

  forgetPinnedShops(profileId: number): Promise<{ deletedCount: number }> {
    return this.call<{ deletedCount: number }>('shops.forgetPinned', { profileId });
  }

  getHubConfig(): Promise<HubConfigDto> {
    return this.call<HubConfigDto>('hub.getConfig', {});
  }

  saveHubConfig(input: SaveHubConfigInput): Promise<{ saved: boolean }> {
    return this.call<{ saved: boolean }>('hub.saveConfig', input);
  }

  testHubConnection(): Promise<HubTestResultDto> {
    return this.call<HubTestResultDto>('hub.testConnection', {}, 25_000);
  }

  syncRecordAndOptionallyPush(params: {
    profileId: number;
    rowKey?: string | null;
    pushToHub: boolean;
    snapshot: SellerSyncSnapshotPayload;
  }): Promise<SyncRecordResultDto> {
    return this.call<SyncRecordResultDto>('sync.recordAndOptionallyPush', params, 330_000);
  }

  getLatestSnapshot(shopId: number, sampleLimit?: number): Promise<SyncLatestSnapshotResultDto> {
    return this.call<SyncLatestSnapshotResultDto>('sync.getLatestSnapshot', {
      shopId,
      ...(sampleLimit !== undefined ? { sampleLimit } : {})
    });
  }

  // Product Man M1 RPC methods
  async pmListHubShops(): Promise<HubSellerShopInfoDto[]> {
    const res = await this.call<{ shops: HubSellerShopInfoDto[] }>('pm.listHubShops', {}, 30_000);
    return res.shops ?? [];
  }

  async pmListHubProducts(shopId: number): Promise<HubSellerShopProductDto[]> {
    const res = await this.call<{ items: HubSellerShopProductDto[] }>('pm.listHubProducts', { shopId }, 60_000);
    return res.items ?? [];
  }

  async pmListOrdersShops(): Promise<OrdersShopDto[]> {
    const res = await this.call<{ shops: OrdersShopDto[] }>('pm.listOrdersShops', {}, 30_000);
    return res.shops ?? [];
  }

  pmSetOrdersShop(
    shopId: number,
    ordersShopId: number | null
  ): Promise<{ shopId: number; ordersShopId: number | null }> {
    return this.call<{ shopId: number; ordersShopId: number | null }>('pm.setOrdersShop', {
      shopId,
      ordersShopId
    });
  }

  pmGetSales(
    shopId: number,
    days?: number | null,
    shopName?: string | null
  ): Promise<SellerShopSalesEvaluationDto> {
    return this.call<SellerShopSalesEvaluationDto>(
      'pm.getSales',
      {
        shopId,
        days: days ?? null,
        shopName: shopName ?? null
      },
      60_000
    );
  }

  pmCreateDeleteRequest(input: CreateDeleteRequestInput): Promise<DeleteRequestInfoDto> {
    return this.call<DeleteRequestInfoDto>('pm.createDeleteRequest', input);
  }

  async pmGetDeleteCurrent(shopId: number): Promise<DeleteRequestInfoDto | null> {
    const res = await this.call<{ found: boolean; request?: DeleteRequestInfoDto | null }>(
      'pm.getDeleteCurrent',
      { shopId }
    );
    return res.found && res.request ? res.request : null;
  }

  pmGetDeletePending(shopId: number): Promise<DeletePendingResponseDto> {
    return this.call<DeletePendingResponseDto>('pm.getDeletePending', { shopId });
  }

  pmGetDeleteUnconfirmed(shopId: number): Promise<DeleteUnconfirmedResponseDto> {
    return this.call<DeleteUnconfirmedResponseDto>('pm.getDeleteUnconfirmed', { shopId });
  }

  pmClaimDeleteRequest(
    shopId: number,
    requestId: number,
    executor: string,
    leaseMinutes?: number
  ): Promise<DeleteClaimResponseDto> {
    return this.call<DeleteClaimResponseDto>('pm.claimDeleteRequest', {
      shopId,
      requestId,
      executor,
      ...(leaseMinutes !== undefined ? { leaseMinutes } : {})
    });
  }

  pmReportDeleteResult(
    shopId: number,
    requestId: number,
    body: DeleteResultRequestDto
  ): Promise<DeleteResultResponseDto> {
    return this.call<DeleteResultResponseDto>('pm.reportDeleteResult', {
      shopId,
      requestId,
      ...body
    });
  }

  pmCancelDeleteRequest(shopId: number, requestId: number): Promise<DeleteRequestInfoDto> {
    return this.call<DeleteRequestInfoDto>('pm.cancelDeleteRequest', { shopId, requestId });
  }

  async pmListPendingDeleteRequests(): Promise<DeleteRequestInfoDto[]> {
    const res = await this.call<{ requests: DeleteRequestInfoDto[] }>('pm.listPendingDeleteRequests', {}, 30_000);
    return res.requests ?? [];
  }

  pmExportGridXlsx(input: ExportGridXlsxRequestDto & { outputPath: string }): Promise<ExportGridXlsxResultDto> {
    return this.call<ExportGridXlsxResultDto>('pm.exportGridXlsx', input, 60_000);
  }

  // Product Man M2 RPC methods
  pmGetExportConfig(): Promise<PmExportConfigBundleDto> {
    return this.call<PmExportConfigBundleDto>('pm.getExportConfig', {});
  }

  pmSaveExportSettings(
    input: PmExportSettingsDto
  ): Promise<{ saved: boolean; settings: PmExportSettingsDto }> {
    return this.call<{ saved: boolean; settings: PmExportSettingsDto }>('pm.saveExportSettings', input);
  }

  pmSaveShopExportConfig(
    input: PmSaveShopExportConfigInput
  ): Promise<{ saved: boolean; shop: PmExportShopDto }> {
    return this.call<{ saved: boolean; shop: PmExportShopDto }>('pm.saveShopExportConfig', input);
  }

  pmResetExcelExported(): Promise<{ reset: boolean }> {
    return this.call<{ reset: boolean }>('pm.resetExcelExported', {});
  }

  pmImportLegacyConfig(): Promise<PmImportLegacyResultDto> {
    return this.call<PmImportLegacyResultDto>('pm.importLegacyConfig', {});
  }

  async pmListWorkbookSheets(workbookPath: string): Promise<string[]> {
    const res = await this.call<{ sheets: string[] }>(
      'pm.listWorkbookSheets',
      { workbookPath },
      60_000
    );
    return res.sheets ?? [];
  }

  async pmDescribeTemplates(paths: string[]): Promise<PmTemplateInfoDto[]> {
    const res = await this.call<{ templates: PmTemplateInfoDto[] }>(
      'pm.describeTemplates',
      { paths },
      60_000
    );
    return res.templates ?? [];
  }

  pmPreviewExistingOnShopee(input: PmStartExportInput): Promise<PmExistingPreviewDto> {
    return this.call<PmExistingPreviewDto>('pm.previewExistingOnShopee', input, 60_000);
  }

  pmStartExport(input: PmStartExportInput): Promise<{ started: boolean; jobId: string }> {
    return this.call<{ started: boolean; jobId: string }>('pm.startExport', input, 30_000);
  }

  pmGetExportStatus(): Promise<PmExportJobStatusDto> {
    return this.call<PmExportJobStatusDto>('pm.getExportStatus', {}, 15_000);
  }

  pmCancelExport(): Promise<{ cancelled: boolean }> {
    return this.call<{ cancelled: boolean }>('pm.cancelExport', {}, 15_000);
  }

  pmRetryFailedImages(discoveredShopId: number): Promise<{ count: number; message: string }> {
    return this.call<{ count: number; message: string }>(
      'pm.retryFailedImages',
      { discoveredShopId },
      120_000
    );
  }

  async pmListBatches(): Promise<PmExportBatchDto[]> {
    const res = await this.call<{ batches: PmExportBatchDto[] }>('pm.listBatches', {}, 60_000);
    return res.batches ?? [];
  }

  pmClearBatch(batchId: string): Promise<PmBatchClearResultDto> {
    return this.call<PmBatchClearResultDto>('pm.clearBatch', { batchId }, 120_000);
  }

  pmClearAllBatches(): Promise<{
    totalBatches: number;
    okBatches: number;
    errorBatches: number;
    deleted: number;
    failed: number;
    message: string;
  }> {
    return this.call('pm.clearAllBatches', {}, 180_000);
  }

  pmPreviewUnblockBatch(batchId: string): Promise<PmUnblockPreviewDto> {
    return this.call<PmUnblockPreviewDto>('pm.previewUnblockBatch', { batchId }, 60_000);
  }

  pmUnblockBatch(batchId: string): Promise<{ deletedSkus: number; message: string }> {
    return this.call<{ deletedSkus: number; message: string }>(
      'pm.unblockBatch',
      { batchId },
      60_000
    );
  }

  pmGetHubStorage(): Promise<PmHubStorageStatsDto> {
    return this.call<PmHubStorageStatsDto>('pm.getHubStorage', {}, 60_000);
  }

  pmDeleteAllSourceImages(confirmWord: string): Promise<{
    deleted: number;
    remaining: number;
    freedBytes: number;
    markedBatches: number;
    message: string;
  }> {
    return this.call('pm.deleteAllSourceImages', { confirmWord }, 180_000);
  }

  // Product Man M3 RPC methods (Auto Upload)
  pmPrepareAutoUpload(input: PmAutoUploadPrepareInput): Promise<PmAutoUploadPrepareResultDto> {
    return this.call<PmAutoUploadPrepareResultDto>('pm.prepareAutoUpload', input, 120_000);
  }

  pmExportAutoUploadShop(
    input: PmAutoUploadExportShopInput
  ): Promise<PmAutoUploadExportShopResultDto> {
    return this.call<PmAutoUploadExportShopResultDto>(
      'pm.exportAutoUploadShop',
      input,
      15 * 60_000
    );
  }

  pmCancelAutoUploadSession(sessionId?: string | null): Promise<{ cancelled: boolean }> {
    return this.call<{ cancelled: boolean }>(
      'pm.cancelAutoUploadSession',
      { sessionId: sessionId ?? null },
      15_000
    );
  }

  pmMarkShopExcelExported(discoveredShopId: number, exported: boolean): Promise<{ saved: boolean }> {
    return this.call<{ saved: boolean }>(
      'pm.markShopExcelExported',
      { discoveredShopId, exported },
      15_000
    );
  }

  // Product Man M4 RPC methods (Video Attach)
  pmVideoInspectSource(
    sourcePath: string,
    sheetName?: string | null
  ): Promise<PmVideoSourceInspectResultDto> {
    return this.call<PmVideoSourceInspectResultDto>(
      'pm.videoInspectSource',
      { sourcePath, sheetName: sheetName ?? null },
      60_000
    );
  }

  pmVideoPlan(params: {
    shopId: number;
    items: PmVideoPlanItemInput[];
    sourcePath?: string | null;
    sourceSheet?: string | null;
  }): Promise<PmVideoPlanResultDto> {
    return this.call<PmVideoPlanResultDto>(
      'pm.videoPlan',
      {
        shopId: params.shopId,
        items: params.items,
        sourcePath: params.sourcePath ?? null,
        sourceSheet: params.sourceSheet ?? null
      },
      120_000
    );
  }

  pmVideoPrepareFile(params: {
    shopId: number;
    itemId: number;
    productId?: number | null;
  }): Promise<PmVideoPrepareFileResultDto> {
    return this.call<PmVideoPrepareFileResultDto>(
      'pm.videoPrepareFile',
      {
        shopId: params.shopId,
        itemId: params.itemId,
        productId: params.productId ?? null
      },
      120_000
    );
  }

  async pmVideoKnownGet(shopId: number): Promise<number[]> {
    const res = await this.call<{ ids?: number[] }>('pm.videoKnownGet', { shopId }, 10_000);
    return res.ids ?? [];
  }

  pmVideoKnownAdd(shopId: number, ids: number[]): Promise<{ saved?: boolean; count?: number }> {
    return this.call<{ saved?: boolean; count?: number }>(
      'pm.videoKnownAdd',
      { shopId, ids },
      10_000
    );
  }

  async pmVideoRoundGet(profileId: number): Promise<PmVideoRoundShopDto[]> {
    const res = await this.call<{ entries?: PmVideoRoundShopDto[] }>(
      'pm.videoRoundGet',
      { profileId },
      10_000
    );
    return res.entries ?? [];
  }

  pmVideoRoundMark(params: {
    profileId: number;
    rowKey: string;
    shopId?: number | null;
    shopName?: string | null;
    status: PmVideoRoundStatus;
    summary?: string | null;
  }): Promise<{ saved?: boolean }> {
    return this.call<{ saved?: boolean }>(
      'pm.videoRoundMark',
      {
        profileId: params.profileId,
        rowKey: params.rowKey,
        shopId: params.shopId ?? null,
        shopName: params.shopName ?? null,
        status: params.status,
        summary: params.summary ?? null
      },
      10_000
    );
  }

  pmVideoRoundReset(profileId: number): Promise<{ cleared: number }> {
    return this.call<{ cleared: number }>('pm.videoRoundReset', { profileId }, 10_000);
  }

  // Orders O1 RPC methods (v0.5.0)
  ordersPrepareFinals(input: OrdersPrepareFinalsInput): Promise<OrdersPrepareFinalsResultDto> {
    return this.call<OrdersPrepareFinalsResultDto>('orders.prepareFinals', input, 30_000);
  }

  ordersPersistSync(input: OrdersPersistSyncInput): Promise<OrdersPersistSyncResultDto> {
    return this.call<OrdersPersistSyncResultDto>('orders.persistSync', input, 120_000);
  }

  ordersGetReturnCheckState(input: OrdersGetReturnCheckStateInput): Promise<OrdersReturnCheckStateDto> {
    return this.call<OrdersReturnCheckStateDto>('orders.getReturnCheckState', input, 15_000);
  }

  ordersListShopStates(
    input: OrdersListShopStatesInput = {}
  ): Promise<{ states: OrdersShopStateDto[] }> {
    return this.call<{ states: OrdersShopStateDto[] }>('orders.listShopStates', input, 15_000);
  }

  ordersEvalReturnPage(input: OrdersEvalReturnPageInput): Promise<OrdersEvalReturnPageResultDto> {
    return this.call<OrdersEvalReturnPageResultDto>('orders.evalReturnPage', input, 30_000);
  }

  ordersCommitReturnCheck(
    input: OrdersCommitReturnCheckInput
  ): Promise<OrdersCommitReturnCheckResultDto> {
    return this.call<OrdersCommitReturnCheckResultDto>('orders.commitReturnCheck', input, 60_000);
  }

  ordersQuery(input: OrdersQueryInput = {}): Promise<OrdersQueryResultDto> {
    return this.call<OrdersQueryResultDto>('orders.query', input, 30_000);
  }

  ordersGetStats(input: OrdersStatsInput = {}): Promise<OrdersStatsDto> {
    return this.call<OrdersStatsDto>('orders.getStats', input, 15_000);
  }

  ordersListReturnCodes(
    input: OrdersListReturnCodesInput = {}
  ): Promise<OrdersListReturnCodesResultDto> {
    return this.call<OrdersListReturnCodesResultDto>('orders.listReturnCodes', input, 30_000);
  }

  ordersPushPendingToHub(input: OrdersPushPendingInput = {}): Promise<OrdersPushPendingResultDto> {
    return this.call<OrdersPushPendingResultDto>('orders.pushPendingToHub', input, 120_000);
  }

  ordersExportCsv(input: OrdersExportCsvInput): Promise<OrdersExportCsvResultDto> {
    return this.call<OrdersExportCsvResultDto>('orders.exportCsv', input, 60_000);
  }

  ordersReportShopVisit(
    input: OrdersReportShopVisitInput
  ): Promise<OrdersReportShopVisitResultDto> {
    return this.call<OrdersReportShopVisitResultDto>('orders.reportShopVisit', input, 30_000);
  }

  // Orders O2 + O3 RPC methods (v0.6.0)
  ordersGetProfileSettings(profileId: number): Promise<OrdersProfileSettingsDto> {
    return this.call<OrdersProfileSettingsDto>('orders.getProfileSettings', { profileId }, 15_000);
  }

  ordersSaveProfileSettings(
    input: OrdersSaveProfileSettingsInput
  ): Promise<OrdersSaveProfileSettingsResultDto> {
    return this.call<OrdersSaveProfileSettingsResultDto>(
      'orders.saveProfileSettings',
      input,
      15_000
    );
  }

  ordersDecideAddressStep(
    input: OrdersDecideAddressStepInput
  ): Promise<OrdersDecideAddressStepResultDto> {
    return this.call<OrdersDecideAddressStepResultDto>('orders.decideAddressStep', input, 15_000);
  }

  ordersRecordPickupAlert(
    input: OrdersRecordPickupAlertInput
  ): Promise<OrdersRecordPickupAlertResultDto> {
    return this.call<OrdersRecordPickupAlertResultDto>('orders.recordPickupAlert', input, 30_000);
  }

  ordersDismissPickupAlert(
    input: OrdersDismissPickupAlertInput
  ): Promise<OrdersDismissPickupAlertResultDto> {
    return this.call<OrdersDismissPickupAlertResultDto>(
      'orders.dismissPickupAlert',
      input,
      30_000
    );
  }

  ordersListPickupAlerts(
    input: OrdersListPickupAlertsInput = {}
  ): Promise<OrdersListPickupAlertsResultDto> {
    return this.call<OrdersListPickupAlertsResultDto>('orders.listPickupAlerts', input, 15_000);
  }

  ordersRecordPreparedOrder(
    input: OrdersRecordPreparedOrderInput
  ): Promise<OrdersRecordPreparedResultDto> {
    return this.call<OrdersRecordPreparedResultDto>(
      'orders.recordPreparedOrder',
      input,
      60_000
    );
  }

  ordersListMissingSlips(
    input: OrdersListMissingSlipsInput
  ): Promise<OrdersMissingSlipsResultDto> {
    return this.call<OrdersMissingSlipsResultDto>('orders.listMissingSlips', input, 30_000);
  }

  ordersSaveSlipPdf(input: OrdersSaveSlipPdfInput): Promise<OrdersSaveSlipResultDto> {
    return this.call<OrdersSaveSlipResultDto>('orders.saveSlipPdf', input, 60_000);
  }

  ordersGetSlipInfo(input: OrdersGetSlipInfoInput): Promise<OrdersSlipInfoDto> {
    return this.call<OrdersSlipInfoDto>('orders.getSlipInfo', input, 15_000);
  }

  // Orders O4 RPC methods (v0.7.0)
  ordersGetGsheetConfig(): Promise<OrdersGsheetConfigDto> {
    return this.call<OrdersGsheetConfigDto>('orders.getGsheetConfig', {}, 15_000);
  }

  ordersSaveGsheetConfig(
    input: OrdersSaveGsheetConfigInput
  ): Promise<OrdersSaveGsheetConfigResultDto> {
    return this.call<OrdersSaveGsheetConfigResultDto>(
      'orders.saveGsheetConfig',
      input,
      30_000
    );
  }

  ordersPullGsheetConfigFromHub(): Promise<OrdersPullGsheetConfigResultDto> {
    return this.call<OrdersPullGsheetConfigResultDto>(
      'orders.pullGsheetConfigFromHub',
      {},
      30_000
    );
  }

  ordersPushToGsheet(input: OrdersPushToGsheetInput = {}): Promise<OrdersGsheetPushResultDto> {
    return this.call<OrdersGsheetPushResultDto>('orders.pushToGsheet', input, 120_000);
  }

  ordersResetGsheetFlags(
    input: OrdersResetGsheetFlagsInput = {}
  ): Promise<OrdersResetGsheetFlagsResultDto> {
    return this.call<OrdersResetGsheetFlagsResultDto>(
      'orders.resetGsheetFlags',
      input,
      15_000
    );
  }

  ordersSyncPickupAlerts(profileId: number): Promise<OrdersSyncPickupAlertsResultDto> {
    return this.call<OrdersSyncPickupAlertsResultDto>(
      'orders.syncPickupAlerts',
      { profileId },
      30_000
    );
  }

  ordersGetNotifyConfig(): Promise<OrdersNotifyConfigDto> {
    return this.call<OrdersNotifyConfigDto>('orders.getNotifyConfig', {}, 15_000);
  }

  ordersSaveNotifyConfig(
    input: OrdersSaveNotifyConfigInput
  ): Promise<OrdersSaveNotifyConfigResultDto> {
    return this.call<OrdersSaveNotifyConfigResultDto>('orders.saveNotifyConfig', input, 15_000);
  }

  ordersTestNotifyWebhook(
    input: OrdersTestNotifyWebhookInput
  ): Promise<OrdersTestNotifyWebhookResultDto> {
    return this.call<OrdersTestNotifyWebhookResultDto>(
      'orders.testNotifyWebhook',
      input,
      35_000
    );
  }

  // Stage 4 Marketing RPC methods (v0.8.0)
  mktGetSettings(): Promise<MktGlobalSettingsDto> {
    return this.call<MktGlobalSettingsDto>('mkt.getSettings', {}, 15_000);
  }

  mktSaveSettings(input: MktGlobalSettingsDto): Promise<MktGlobalSettingsDto> {
    return this.call<MktGlobalSettingsDto>('mkt.saveSettings', input, 15_000);
  }

  async mktListProfiles(): Promise<MktProfileSummaryDto[]> {
    const res = await this.call<{ profiles?: MktProfileSummaryDto[] }>('mkt.listProfiles', {}, 15_000);
    return res.profiles ?? [];
  }

  mktImportProfiles(): Promise<MktImportProfilesResultDto> {
    return this.call<MktImportProfilesResultDto>('mkt.importProfiles', {}, 30_000);
  }

  async mktGetConfig(profileId: number): Promise<MktConfigDto> {
    const res = await this.call<{ config: MktConfigDto }>('mkt.getConfig', { profileId }, 15_000);
    return res.config;
  }

  async mktSaveConfig(input: MktSaveConfigInput): Promise<MktConfigDto> {
    const res = await this.call<MktSaveConfigResponseDto>('mkt.saveConfig', input, 15_000);
    return res.config;
  }

  mktBuildProgramPlan(input: MktBuildProgramPlanInput): Promise<MktProgramPlanDto> {
    return this.call<MktProgramPlanDto>('mkt.buildProgramPlan', input, 30_000);
  }

  mktRecordShopResult(input: MktRecordShopResultInput): Promise<MktRecordShopResultResponseDto> {
    return this.call<MktRecordShopResultResponseDto>('mkt.recordShopResult', input, 15_000);
  }

  mktUpdateFlashSkuProgress(
    input: MktUpdateFlashSkuProgressInput
  ): Promise<MktUpdateFlashSkuProgressResponseDto> {
    return this.call<MktUpdateFlashSkuProgressResponseDto>('mkt.updateFlashSkuProgress', input, 15_000);
  }

  mktFinalizeProgramRun(
    input: MktFinalizeProgramRunInput
  ): Promise<MktFinalizeProgramRunResponseDto> {
    return this.call<MktFinalizeProgramRunResponseDto>('mkt.finalizeProgramRun', input, 15_000);
  }

  async mktListShopResultsByDay(input: MktListShopResultsByDayInput): Promise<MktShopDayRowDto[]> {
    const res = await this.call<MktShopResultsByDayResponseDto>('mkt.listShopResultsByDay', input, 15_000);
    return res.rows ?? [];
  }

  mktResetProgress(input: MktResetProgressInput): Promise<MktResetProgressResponseDto> {
    return this.call<MktResetProgressResponseDto>('mkt.resetProgress', input, 15_000);
  }

  async mktCheckDueSchedules(
    input: MktCheckDueSchedulesInput = {}
  ): Promise<MktDueScheduleItemDto[]> {
    const res = await this.call<MktCheckDueSchedulesResponseDto>(
      'mkt.checkDueSchedules',
      input,
      15_000
    );
    return res.items ?? [];
  }

  mktClaimAutoAttempt(
    input: MktClaimAutoAttemptInput
  ): Promise<MktClaimAutoAttemptResponseDto> {
    return this.call<MktClaimAutoAttemptResponseDto>('mkt.claimAutoAttempt', input, 15_000);
  }

  mktSyncHubProfiles(): Promise<MktSyncHubResultDto> {
    return this.call<MktSyncHubResultDto>('mkt.syncHubProfiles', {}, 60_000);
  }

  // Stage 5 Harvest RPC methods (v1.0.0)
  harvestGetSettings(): Promise<HarvestSettingsDto> {
    return this.call<HarvestSettingsDto>('harvest.getSettings', {}, 15_000);
  }

  harvestSaveSettings(input: HarvestSettingsDto): Promise<HarvestSettingsDto> {
    return this.call<HarvestSettingsDto>('harvest.saveSettings', input, 15_000);
  }

  harvestScanWorkbook(input: HarvestScanWorkbookInput = {}): Promise<HarvestScanWorkbookResultDto> {
    return this.call<HarvestScanWorkbookResultDto>('harvest.scanWorkbook', input, 120_000);
  }

  harvestPlanRun(input: HarvestPlanRunInput = {}): Promise<HarvestPlanRunResultDto> {
    return this.call<HarvestPlanRunResultDto>('harvest.planRun', input, 120_000);
  }

  harvestSaveItem(input: HarvestSaveItemInput): Promise<HarvestSaveItemResultDto> {
    return this.call<HarvestSaveItemResultDto>('harvest.saveItem', input, 60_000);
  }

  harvestRecordFailure(input: HarvestRecordFailureInput): Promise<HarvestRecordFailureResultDto> {
    return this.call<HarvestRecordFailureResultDto>('harvest.recordFailure', input, 15_000);
  }

  harvestSaveFetchedMedia(
    input: HarvestSaveFetchedMediaInput
  ): Promise<HarvestSaveFetchedMediaResultDto> {
    return this.call<HarvestSaveFetchedMediaResultDto>('harvest.saveFetchedMedia', input, 60_000);
  }

  harvestGetStats(input: HarvestGetStatsInput = {}): Promise<HarvestStatsDto> {
    return this.call<HarvestStatsDto>('harvest.getStats', input, 30_000);
  }

  harvestFlushOutbox(timeoutMs?: number): Promise<HarvestFlushOutboxResultDto> {
    const rpcTimeout = Math.max(30_000, (timeoutMs ?? 60_000) + 15_000);
    return this.call<HarvestFlushOutboxResultDto>(
      'harvest.flushOutbox',
      timeoutMs !== undefined ? { timeoutMs } : {},
      rpcTimeout
    );
  }

  harvestRequeueFailed(): Promise<HarvestRequeueFailedResultDto> {
    return this.call<HarvestRequeueFailedResultDto>('harvest.requeueFailed', {}, 15_000);
  }

  harvestResetSheets(input: HarvestResetSheetsInput = {}): Promise<HarvestResetSheetsResultDto> {
    return this.call<HarvestResetSheetsResultDto>('harvest.resetSheets', input, 30_000);
  }

  harvestRetrySkipped(input: HarvestResetSheetsInput = {}): Promise<HarvestResetSheetsResultDto> {
    return this.call<HarvestResetSheetsResultDto>('harvest.retrySkipped', input, 30_000);
  }

  harvestDownloadVideo(input: HarvestDownloadVideoInput): Promise<HarvestDownloadVideoResultDto> {
    return this.call<HarvestDownloadVideoResultDto>('harvest.downloadVideo', input, 180_000);
  }

  // Harvest Buyer Accounts, KiotProxy Pool & Check Account RPC methods
  harvestGetAccountsBundle(): Promise<HarvestAccountsBundleDto> {
    return this.call<HarvestAccountsBundleDto>('harvest.getAccountsBundle', {}, 15_000);
  }

  harvestSaveAccount(input: HarvestSaveBuyerAccountInput): Promise<HarvestBuyerAccountDto> {
    return this.call<HarvestBuyerAccountDto>('harvest.saveAccount', input, 15_000);
  }

  harvestDeleteAccounts(accountIds: number[]): Promise<{ deleted: number }> {
    return this.call<{ deleted: number }>('harvest.deleteAccounts', { accountIds }, 15_000);
  }

  harvestReenableAccounts(accountIds: number[]): Promise<{ updated: number }> {
    return this.call<{ updated: number }>('harvest.reenableAccounts', { accountIds }, 15_000);
  }

  harvestMarkAccountState(input: HarvestMarkAccountStateInput): Promise<HarvestBuyerAccountDto> {
    return this.call<HarvestBuyerAccountDto>('harvest.markAccountState', input, 15_000);
  }

  harvestBulkImportAccounts(
    input: HarvestBulkImportAccountsInput
  ): Promise<HarvestBulkImportAccountsResultDto> {
    return this.call<HarvestBulkImportAccountsResultDto>(
      'harvest.bulkImportAccounts',
      input,
      30_000
    );
  }

  harvestImportLegacyAccounts(
    customFilePath?: string | null
  ): Promise<HarvestImportLegacyResultDto> {
    return this.call<HarvestImportLegacyResultDto>(
      'harvest.importLegacyAccounts',
      { customFilePath: customFilePath ?? null },
      30_000
    );
  }

  harvestReadLegacyProfileCookies(
    input: HarvestReadLegacyProfileCookiesInput = {}
  ): Promise<HarvestReadLegacyProfileCookiesResultDto> {
    return this.call<HarvestReadLegacyProfileCookiesResultDto>(
      'harvest.readLegacyProfileCookies',
      input,
      60_000
    );
  }

  harvestSaveProxyPool(input: HarvestSaveProxyPoolInput): Promise<HarvestSaveProxyPoolResultDto> {
    return this.call<HarvestSaveProxyPoolResultDto>('harvest.saveProxyPool', input, 15_000);
  }

  harvestTestProxies(input: HarvestTestProxiesInput = {}): Promise<HarvestTestProxiesResultDto> {
    return this.call<HarvestTestProxiesResultDto>('harvest.testProxies', input, 60_000);
  }

  harvestResolveAccountProxy(
    input: HarvestResolveAccountProxyInput
  ): Promise<HarvestResolveAccountProxyResultDto> {
    return this.call<HarvestResolveAccountProxyResultDto>(
      'harvest.resolveAccountProxy',
      input,
      35_000
    );
  }

  harvestAcquireFreshCheckProxy(
    input: HarvestAcquireCheckProxyInput
  ): Promise<HarvestAcquireCheckProxyResultDto> {
    return this.call<HarvestAcquireCheckProxyResultDto>(
      'harvest.acquireFreshCheckProxy',
      input,
      35_000
    );
  }

  harvestGetCheckSettings(): Promise<HarvestCheckSettingsDto> {
    return this.call<HarvestCheckSettingsDto>('harvest.getCheckSettings', {}, 15_000);
  }

  harvestSaveCheckSettings(input: HarvestCheckSettingsDto): Promise<HarvestCheckSettingsDto> {
    return this.call<HarvestCheckSettingsDto>('harvest.saveCheckSettings', input, 15_000);
  }

  async harvestListCheckOk(): Promise<HarvestCheckOkRowDto[]> {
    const res = await this.call<{ rows: HarvestCheckOkRowDto[] }>('harvest.listCheckOk', {}, 15_000);
    return res.rows ?? [];
  }

  harvestRecordCheckOk(input: HarvestRecordCheckOkInput): Promise<HarvestCheckOkRowDto> {
    return this.call<HarvestCheckOkRowDto>('harvest.recordCheckOk', input, 15_000);
  }

  harvestDeleteCheckOk(ids: number[]): Promise<{ deleted: number }> {
    return this.call<{ deleted: number }>('harvest.deleteCheckOk', { ids }, 15_000);
  }

  async harvestPromoteCheckOk(ids: number[]): Promise<HarvestPromoteCheckOkItemDto[]> {
    const res = await this.call<{ items: HarvestPromoteCheckOkItemDto[] }>(
      'harvest.promoteCheckOk',
      { ids },
      30_000
    );
    return res.items ?? [];
  }

  // Stage 6 Orders dashboard, auto-loop & Hub command RPC methods
  ordersGetDashboardStats(input: OrdersDashboardStatsInput): Promise<OrdersDashboardStatsDto> {
    return this.call<OrdersDashboardStatsDto>('orders.getDashboardStats', input, 30_000);
  }

  ordersGetPreparedByDay(input: OrdersPreparedByDayInput): Promise<OrdersPreparedByDayResultDto> {
    return this.call<OrdersPreparedByDayResultDto>('orders.getPreparedByDay', input, 30_000);
  }

  ordersGetAutoLoopSettings(): Promise<OrdersAutoLoopSettingsDto> {
    return this.call<OrdersAutoLoopSettingsDto>('orders.getAutoLoopSettings', {}, 15_000);
  }

  ordersSaveAutoLoopSettings(input: OrdersAutoLoopSettingsDto): Promise<OrdersAutoLoopSettingsDto> {
    return this.call<OrdersAutoLoopSettingsDto>('orders.saveAutoLoopSettings', input, 15_000);
  }

  ordersSyncAccountsDirectory(
    input: OrdersSyncDirectoryInput = {}
  ): Promise<OrdersSyncDirectoryResultDto> {
    return this.call<OrdersSyncDirectoryResultDto>('orders.syncAccountsDirectory', input, 60_000);
  }

  ordersPollHubHeartbeat(): Promise<OrdersPollHubHeartbeatResultDto> {
    return this.call<OrdersPollHubHeartbeatResultDto>('orders.pollHubHeartbeat', {}, 30_000);
  }

  ordersAckHubCommand(
    input: OrdersAckHubCommandInput
  ): Promise<{ ok: boolean; error?: string | null }> {
    return this.call<{ ok: boolean; error?: string | null }>('orders.ackHubCommand', input, 15_000);
  }
}
