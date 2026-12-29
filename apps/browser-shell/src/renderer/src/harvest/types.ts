import type {
  BrowserProfileDto,
  FlowLogEntry,
  HarvestAccountFilter,
  HarvestAccountsBundleDto,
  HarvestBulkImportAccountsInput,
  HarvestBulkImportAccountsResultDto,
  HarvestBuyerAccountDto,
  HarvestCheckOkRowDto,
  HarvestCheckRunInput,
  HarvestCheckRunStatusDto,
  HarvestCheckSettingsDto,
  HarvestFlushOutboxResultDto,
  HarvestGetStatsInput,
  HarvestImportLegacyResultDto,
  HarvestMediaFetchTaskDto,
  HarvestPlanRunInput,
  HarvestPlanRunResultDto,
  HarvestProxyPoolConfigDto,
  HarvestProxyRegion,
  HarvestProxyTestLineDto,
  HarvestProxyType,
  HarvestRecordFailureInput,
  HarvestRecordFailureResultDto,
  HarvestRequeueFailedResultDto,
  HarvestResetSheetsInput,
  HarvestResetSheetsResultDto,
  HarvestRunInput,
  HarvestRunStatusDto,
  HarvestSaveBuyerAccountInput,
  HarvestSaveCheckedOkResultDto,
  HarvestSaveFetchedMediaInput,
  HarvestSaveFetchedMediaResultDto,
  HarvestSaveItemInput,
  HarvestSaveItemResultDto,
  HarvestSaveProxyPoolInput,
  HarvestSaveProxyPoolResultDto,
  HarvestScanWorkbookInput,
  HarvestScanWorkbookResultDto,
  HarvestSettingsDto,
  HarvestSheetProgressDto,
  HarvestSheetRangeDto,
  HarvestSheetSummaryDto,
  HarvestStatsDto,
  HarvestTestProxiesInput,
  HarvestTestProxiesResultDto,
  HarvestTodoRowDto
} from '@new-shopee-tools/shared-contracts';

export type {
  BrowserProfileDto,
  FlowLogEntry,
  HarvestAccountFilter,
  HarvestAccountsBundleDto,
  HarvestBulkImportAccountsInput,
  HarvestBulkImportAccountsResultDto,
  HarvestBuyerAccountDto,
  HarvestCheckOkRowDto,
  HarvestCheckRunInput,
  HarvestCheckRunStatusDto,
  HarvestCheckSettingsDto,
  HarvestFlushOutboxResultDto,
  HarvestGetStatsInput,
  HarvestImportLegacyResultDto,
  HarvestMediaFetchTaskDto,
  HarvestPlanRunInput,
  HarvestPlanRunResultDto,
  HarvestProxyPoolConfigDto,
  HarvestProxyRegion,
  HarvestProxyTestLineDto,
  HarvestProxyType,
  HarvestRecordFailureInput,
  HarvestRecordFailureResultDto,
  HarvestRequeueFailedResultDto,
  HarvestResetSheetsInput,
  HarvestResetSheetsResultDto,
  HarvestRunInput,
  HarvestRunStatusDto,
  HarvestSaveBuyerAccountInput,
  HarvestSaveCheckedOkResultDto,
  HarvestSaveFetchedMediaInput,
  HarvestSaveFetchedMediaResultDto,
  HarvestSaveItemInput,
  HarvestSaveItemResultDto,
  HarvestSaveProxyPoolInput,
  HarvestSaveProxyPoolResultDto,
  HarvestScanWorkbookInput,
  HarvestScanWorkbookResultDto,
  HarvestSettingsDto,
  HarvestSheetProgressDto,
  HarvestSheetRangeDto,
  HarvestSheetSummaryDto,
  HarvestStatsDto,
  HarvestTestProxiesInput,
  HarvestTestProxiesResultDto,
  HarvestTodoRowDto
};

export type HarvestSubTabKey = 'run' | 'accounts' | 'check' | 'settings';

export type HarvestAccountSessionStatus = {
  hasSessionCookie: boolean;
  cookieCount: number;
};

export const IDLE_HARVEST_RUN_STATUS: HarvestRunStatusDto = {
  running: false,
  runId: null,
  currentProfileId: null,
  currentProfileName: null,
  currentAccountId: null,
  currentAccountName: null,
  currentProxyMasked: null,
  activeAccountCount: 0,
  quarantinedAccountIds: [],
  failedAccountIds: [],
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

export const EMPTY_HARVEST_ACCOUNTS_BUNDLE: HarvestAccountsBundleDto = {
  accounts: [],
  proxyPool: {
    entries: [],
    rawText: '',
    region: 'random',
    proxyType: 'http',
    overrideAccountProxy: true,
    kiotCount: 0,
    staticCount: 0,
    warnings: []
  },
  legacyAvailable: false,
  legacySourceSummary: null
};

export const DEFAULT_HARVEST_CHECK_SETTINGS: HarvestCheckSettingsDto = {
  accountsText: '',
  proxyListText: '',
  lanes: 2,
  holdSeconds: 5
};

export const IDLE_HARVEST_CHECK_STATUS: HarvestCheckRunStatusDto = {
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

export const HARVEST_REGION_OPTIONS: Array<{ value: HarvestProxyRegion; label: string }> = [
  { value: 'random', label: 'Ngẫu nhiên' },
  { value: 'bac', label: 'Miền Bắc' },
  { value: 'trung', label: 'Miền Trung' },
  { value: 'nam', label: 'Miền Nam' }
];

export const HARVEST_PROXY_TYPE_OPTIONS: Array<{ value: HarvestProxyType; label: string }> = [
  { value: 'http', label: 'HTTP' },
  { value: 'socks5', label: 'SOCKS5' }
];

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

export interface BuyerLoginPreviewHv {
  ok: boolean;
  username: string;
  hasPassword: boolean;
  cookieDomain: string;
  hasSpcF: boolean;
  error: string;
}

export function parseBuyerLoginPreviewHv(raw: string): BuyerLoginPreviewHv {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) {
    return {
      ok: false,
      username: '',
      hasPassword: false,
      cookieDomain: '',
      hasSpcF: false,
      error: ''
    };
  }
  const parts = trimmed.split('|').map((p) => p.trim());
  if (parts.length < 2) {
    return {
      ok: false,
      username: parts[0] || '',
      hasPassword: false,
      cookieDomain: '',
      hasSpcF: false,
      error: 'Cần dạng user|pass hoặc user|pass|.shopee.vn=SPC_F=...'
    };
  }
  const username = parts[0];
  const password = parts[1];
  if (!username || !password) {
    return {
      ok: false,
      username,
      hasPassword: Boolean(password),
      cookieDomain: '',
      hasSpcF: false,
      error: 'Username và password không được để trống.'
    };
  }
  const cookiePart = parts.slice(2).join('|').trim();
  let cookieDomain = '';
  let hasSpcF = false;
  if (cookiePart) {
    if (cookiePart.toUpperCase().startsWith('SPC_F=')) {
      cookieDomain = '.shopee.vn';
      hasSpcF = cookiePart.slice(6).trim().length > 0;
    } else {
      const eq = cookiePart.indexOf('=');
      if (eq > 0) {
        cookieDomain = cookiePart.slice(0, eq).trim();
        const rest = cookiePart.slice(eq + 1).trim();
        hasSpcF = rest.length > 0;
      }
    }
  }
  return {
    ok: true,
    username,
    hasPassword: true,
    cookieDomain,
    hasSpcF,
    error: ''
  };
}

export function maskBuyerLoginHv(line: string): string {
  const parts = (line ?? '').split('|');
  if (parts.length < 2) return (line ?? '').trim();
  const user = parts[0].trim();
  const rest = parts.slice(2).join('|').trim();
  return rest ? `${user}|***|${rest}` : `${user}|***`;
}

export function formatTtlMinutesHv(ttlSeconds: number | null | undefined): string {
  if (ttlSeconds === null || ttlSeconds === undefined || !Number.isFinite(ttlSeconds)) return '—';
  if (ttlSeconds <= 0) return '0s';
  if (ttlSeconds < 60) return `${Math.round(ttlSeconds)}s`;
  const mins = Math.floor(ttlSeconds / 60);
  const secs = Math.round(ttlSeconds % 60);
  return secs > 0 ? `${mins}p ${secs}s` : `${mins}p`;
}

export function countProxyPoolLinesHv(rawText: string): { kiotCount: number; staticCount: number } {
  const lines = (rawText ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  let kiotCount = 0;
  let staticCount = 0;
  for (const line of lines) {
    const lower = line.toLowerCase();
    const isStatic =
      lower.startsWith('http://') ||
      lower.startsWith('https://') ||
      lower.startsWith('socks5://') ||
      lower.startsWith('socks4://') ||
      /^\d{1,3}(?:\.\d{1,3}){3}:\d{2,5}(?::|$)/.test(line) ||
      line.includes(':');
    if (isStatic) staticCount++;
    else kiotCount++;
  }
  return { kiotCount, staticCount };
}
