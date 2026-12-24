import type {
  BrowserProfileDto,
  FlowLogEntry,
  HarvestFlushOutboxResultDto,
  HarvestGetStatsInput,
  HarvestMediaFetchTaskDto,
  HarvestPlanRunInput,
  HarvestPlanRunResultDto,
  HarvestRecordFailureInput,
  HarvestRecordFailureResultDto,
  HarvestRequeueFailedResultDto,
  HarvestResetSheetsInput,
  HarvestResetSheetsResultDto,
  HarvestRunInput,
  HarvestRunStatusDto,
  HarvestSaveFetchedMediaInput,
  HarvestSaveFetchedMediaResultDto,
  HarvestSaveItemInput,
  HarvestSaveItemResultDto,
  HarvestScanWorkbookInput,
  HarvestScanWorkbookResultDto,
  HarvestSettingsDto,
  HarvestSheetProgressDto,
  HarvestSheetRangeDto,
  HarvestSheetSummaryDto,
  HarvestStatsDto,
  HarvestTodoRowDto
} from '@new-shopee-tools/shared-contracts';

export type {
  BrowserProfileDto,
  FlowLogEntry,
  HarvestFlushOutboxResultDto,
  HarvestGetStatsInput,
  HarvestMediaFetchTaskDto,
  HarvestPlanRunInput,
  HarvestPlanRunResultDto,
  HarvestRecordFailureInput,
  HarvestRecordFailureResultDto,
  HarvestRequeueFailedResultDto,
  HarvestResetSheetsInput,
  HarvestResetSheetsResultDto,
  HarvestRunInput,
  HarvestRunStatusDto,
  HarvestSaveFetchedMediaInput,
  HarvestSaveFetchedMediaResultDto,
  HarvestSaveItemInput,
  HarvestSaveItemResultDto,
  HarvestScanWorkbookInput,
  HarvestScanWorkbookResultDto,
  HarvestSettingsDto,
  HarvestSheetProgressDto,
  HarvestSheetRangeDto,
  HarvestSheetSummaryDto,
  HarvestStatsDto,
  HarvestTodoRowDto
};

export type HarvestSubTabKey = 'run' | 'settings';

export const IDLE_HARVEST_RUN_STATUS: HarvestRunStatusDto = {
  running: false,
  runId: null,
  currentProfileId: null,
  currentProfileName: null,
  currentSheet: null,
  currentRow: null,
  currentUrl: null,
  processed: 0,
  saved: 0,
  rejected: 0,
  failed: 0,
  totalTodo: 0,
  loginRequiredProfileIds: [],
  blockedByVerify: false,
  phaseText: 'Sẵn sàng',
  summaryText: '',
  ok: true,
  message: 'Sẵn sàng',
  hubWarning: null,
  sheetProgress: []
};

export const DEFAULT_HARVEST_SETTINGS: HarvestSettingsDto = {
  workbookPath: '',
  maxAgeDays: 30,
  rowsPerAccount: 30,
  restMinSeconds: 12,
  restMaxSeconds: 25,
  uncheckedSheetKeys: [],
  sheetRanges: {},
  autoSaveMedia: true,
  pushSourceImagesToHub: false,
  localImagesDir: '',
  localVideosDir: ''
};

export const EMPTY_HARVEST_STATS: HarvestStatsDto = {
  pending: 0,
  failed: 0,
  pushedTotal: 0,
  appliedTotal: 0,
  localImagesSaved: 0,
  localVideosSaved: 0,
  hubImagesUploaded: 0,
  lastError: null,
  hubRows: null,
  hubProducts: null,
  hubStatsError: null
};

export function formatMaskedProxyHv(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return 'IP trực tiếp';
  try {
    const parsed = new URL(trimmed);
    const scheme = parsed.protocol.toLowerCase();
    const hostPort = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
    if (parsed.username) {
      let user = parsed.username;
      try {
        user = decodeURIComponent(user);
      } catch {
        // keep encoded
      }
      return `${scheme}//${user}:***@${hostPort}`;
    }
    if (parsed.password) {
      return `${scheme}//:***@${hostPort}`;
    }
    return `${scheme}//${hostPort}`;
  } catch {
    return 'Proxy lỗi';
  }
}

export function formatHarvestLogTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString('vi-VN', { hour12: false });
  } catch {
    return iso;
  }
}

/**
 * Matches sidecar `HarvestSource.SheetKey(filePath, sheet)`:
 * normalized lowercase path with backslashes + `|` + trimmed sheet name.
 */
export function buildSheetRangeKey(workbookPath: string, sheet: string): string {
  const normPath = (workbookPath ?? '').trim().replace(/\//g, '\\').toLowerCase();
  return `${normPath}|${(sheet ?? '').trim()}`;
}

export function parseStrictIntHv(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : null;
}
