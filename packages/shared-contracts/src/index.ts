export type ProfileLane = 'xem' | 'orders' | 'marketing' | 'harvest';
export type FlowSlot =
  | ProfileLane
  | 'xem_upload'
  | 'xem_video'
  | 'xem_live_video'
  | 'xem_price_auction';
export type LoginType = 'subaccount' | 'direct';
export type TabAttention = 'verify' | 'login' | null;
export type TabRole = 'general' | 'picker' | 'shop';
export type LogLevel = 'info' | 'warn' | 'error' | 'success';
export type ProductManDraftAction = 'publish' | 'delete';

export interface BrowserProfileDto {
  id: number;
  name: string;
  lane: ProfileLane;
  loginType: LoginType;
  subaccountUser: string | null;
  proxyUrl: string | null;
  notes: string | null;
  partitionKey: string;
  shopCount: number;
  createdAt: string;
  updatedAt: string;
  password?: string | null;
  phone?: string | null;
  verifyEmail?: string | null;
  verifyEmailPassword?: string | null;
}

export interface SaveProfileInput {
  id?: number | null;
  name: string;
  lane?: ProfileLane;
  loginType: LoginType;
  subaccountUser?: string | null;
  proxyUrl?: string | null;
  notes?: string | null;
  password?: string | null;
  phone?: string | null;
  verifyEmail?: string | null;
  verifyEmailPassword?: string | null;
}

export interface ProfileLaneSessionDto {
  lane: ProfileLane;
  partitionKey: string;
  hasSellerCookie: boolean;
  hasSubaccountCookie: boolean;
  hasBuyerCookie: boolean;
  cookieCount: number;
  openTabCount: number;
  attentionRequired: TabAttention;
}

export interface ProfileSessionInfoDto {
  profileId: number;
  hasCookie: boolean;
  totalCookieCount: number;
  lanes: ProfileLaneSessionDto[];
}

export interface ClearProfileCookiesResultDto {
  profileId: number;
  clearedLanes: ProfileLane[];
  clearedCookies: number;
  closedTabs: number;
}

export interface AddManualShopInput {
  profileId: number;
  shopLogin: string;
  shopName?: string | null;
  shopId?: number | null;
}

export interface OrdersShopPreparedDayRowDto {
  discoveredShopId: number | null;
  rowKey: string;
  shopLogin: string;
  shopName: string;
  shopId: number | null;
  liveCount: number;
  draftCount: number;
  violationCount: number;
  reviewingCount: number;
  lastSyncAt: string | null;
  preparedCount: number;
  hasAddressAlert: boolean;
}

export interface OrdersPreparedByDayInput {
  profileId: number;
  dayKey?: string | null;
  preferHub?: boolean | null;
}

export interface OrdersPreparedByDayResultDto {
  profileId: number;
  dayKey: string;
  source: 'hub' | 'local' | string;
  usedHub: boolean;
  totalPrepared: number;
  rows: OrdersShopPreparedDayRowDto[];
}

export interface DiscoveredShopDto {
  id: number;
  profileId: number;
  rowKey: string;
  shopId: number | null;
  shopName: string | null;
  shopLogin: string | null;
  lastSeenAt: string;
  lastSyncAt: string | null;
  liveCount: number;
  draftCount: number;
  violationCount: number;
  reviewingCount: number;
}

export interface PickerShopEntry {
  rowKey: string;
  name?: string | null;
  login?: string | null;
}

export interface HubConfigDto {
  baseUrl: string;
  hasToken: boolean;
  tokenMasked: string;
  machineCode: string;
  autoPushSync: boolean;
}

export interface SaveHubConfigInput {
  baseUrl: string;
  apiToken?: string | null;
  keepExistingToken: boolean;
  machineCode: string;
  autoPushSync: boolean;
}

export interface SellerShopProductItem {
  itemId: number;
  name: string | null;
  parentSku: string | null;
  status: string | null;
  priceMin: number | null;
  priceMax: number | null;
  stock: number | null;
  coverImage: string | null;
  variations?: unknown | null;
  createdAt?: string | null;
  modifiedAt?: string | null;
  violationType?: string | null;
  violationKind?: string | null;
  violationReason?: string | null;
  violationDeadline?: string | null;
}

export interface SellerSyncStats {
  live: number;
  draft: number;
  violation: number;
  reviewing: number;
  unreadable: number;
  noSku: number;
  noSkuKey: number;
  duplicate: number;
  overridden?: number;
  deboostedFlag?: number;
}

export interface SellerExtraListSummary {
  key: string;
  ok: boolean;
  count?: number;
  total?: number | null;
  complete?: boolean;
  unreadable?: number;
  error?: string;
}

export interface SellerSyncSnapshotPayload {
  shopId: number;
  shopName: string | null;
  shopUserId: number | null;
  completeStatuses: string[];
  keepDeboostedFlags?: boolean;
  extraLists?: SellerExtraListSummary[];
  items: SellerShopProductItem[];
  stats: SellerSyncStats;
  startedAt: string | null;
  finishedAt: string | null;
  observedAgeMs?: number | null;
}

export interface SyncSnapshotSummaryDto {
  snapshotId: number;
  shopId: number;
  shopName: string | null;
  completeStatuses: string[];
  stats?: SellerSyncStats | null;
  itemCount: number;
  liveCount: number;
  draftCount: number;
  violationCount: number;
  reviewingCount: number;
  startedAt: string | null;
  finishedAt: string | null;
  pushedToHub: boolean;
  hubError: string | null;
  createdAt: string;
}

export interface SyncLatestSnapshotResultDto {
  found: boolean;
  summary?: SyncSnapshotSummaryDto | null;
  sampleItems?: SellerShopProductItem[] | null;
}

export interface HubPushResultDto {
  upserted: number;
  gone: number;
  finalized: boolean;
}

export interface SyncRecordResultDto {
  snapshotId: number;
  pushed: boolean;
  hubResult?: HubPushResultDto | null;
  hubError?: string | null;
}

export interface HubTestResultDto {
  ok: boolean;
  status: number;
  message: string;
  shopCount?: number | null;
}

export interface SidecarPingResultDto {
  ok: boolean;
  version: string;
  dataDir: string;
  dbPath: string;
}

export interface TabStateDto {
  id: string;
  profileId: number;
  profileName: string;
  loginType?: LoginType;
  subaccountUser?: string | null;
  lane: ProfileLane;
  partitionKey: string;
  url: string;
  title: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  attentionRequired: TabAttention;
  role: TabRole;
}

export interface FlowLogEntry {
  id: string;
  ts: string;
  level: LogLevel;
  source: string;
  message: string;
}

export interface FlowProgressState {
  running: boolean;
  action: string | null;
  message: string;
  profileId?: number | null;
  currentShop?: string;
  currentIndex?: number;
  total?: number;
  needsHuman?: boolean;
  activeSlots?: FlowSlot[];
  busyProfileIds?: number[];
  busyModuleProfiles?: Partial<Record<ProfileLane, number[]>>;
}

export interface ViewportBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserWindowStateDto {
  visible: boolean;
  focused: boolean;
  minimized: boolean;
}

export interface BrowserStopAndCloseResultDto {
  stoppedFlows: boolean;
  closedTabs: number;
  windowState: BrowserWindowStateDto;
}

export interface FlowActionResult {
  ok: boolean;
  message: string;
  needsHuman?: boolean;
  tabId?: string;
  sameTab?: boolean;
  shopId?: number | null;
  shopName?: string | null;
  shopCount?: number;
  complete?: boolean;
  syncedCount?: number;
  failedCount?: number;
  snapshotId?: number;
}

export interface PublishQuotaDto {
  ok: boolean;
  limit?: number;
  used?: number;
  left?: number;
  reason?: string;
  text: string;
}

export interface PerShopDraftSummaryDto {
  profileId?: number;
  profileName?: string;
  rowKey: string;
  shopId?: number | null;
  shopName?: string | null;
  ok: boolean;
  clicks?: number;
  removed?: number;
  summaryText: string;
}

export interface PmProfileRowKeysJobInput {
  profileId: number;
  profileName?: string;
  rowKeys: string[];
}

export interface DraftActionResultDto extends FlowActionResult {
  action: ProductManDraftAction;
  rounds?: number;
  clicks?: number;
  removed?: number;
  summaryText?: string;
  quota?: PublishQuotaDto | null;
  completedShops?: number;
  failedShops?: number;
  perShopSummaries?: PerShopDraftSummaryDto[];
}

export interface CreateDeleteRequestInput {
  shopId: number;
  itemIds: number[];
  days: number;
  mode: DeleteRequestMode;
  confirmedCount: number;
  mergeWithPending?: boolean;
  autoDelete?: boolean;
}

export interface HubSellerShopInfoDto {
  shopId: number;
  name: string | null;
  shopUserId: number | null;
  lastSyncAt: string | null;
  lastCompleteStatuses: string[] | null;
  counts: Record<string, number>;
  goneCount: number;
  duplicateSkuCount: number;
  ordersShopId: number | null;
}

export interface HubSellerShopProductDto extends SellerShopProductItem {
  syncedAt: string;
  goneAt: string | null;
  firstSeenAt: string | null;
}

export interface OrdersShopDto {
  id: number;
  name: string;
  username: string | null;
  productCount?: number | null;
  productLimit?: number | null;
  productCountAt?: string | null;
  lastVisitAt?: string | null;
}

export interface SellerShopSaleItemDto {
  itemId: number;
  lastSoldAt: string | null;
  orderCount: number;
  noSku: boolean;
  nameSkuMismatch: boolean;
}

export interface SellerShopOrderGapDto {
  from: string;
  to: string;
}

export interface SellerShopOrderMatchDto {
  ordersConsidered: number;
  ordersWithSku: number;
  ordersMatched: number;
}

export interface SellerShopSalesWarningDto {
  kind: string;
  text: string;
}

export interface SellerShopSalesEvaluationDto {
  linked: boolean;
  ordersShopId?: number | null;
  ordersFrom?: string | null;
  ordersTo?: string | null;
  lastPushAt?: string | null;
  longestGap?: SellerShopOrderGapDto | null;
  match?: SellerShopOrderMatchDto | null;
  windowDays?: number | null;
  ordersShopUsername?: string | null;
  otherLinkedShops?: Array<{ shopId: number; name: string | null }>;
  items: SellerShopSaleItemDto[];
  unsoldItemIds: number[];
  activeCount: number;
  noSkuCount: number;
  unknownSoldTimeCount: number;
  nameSkuMismatchCount: number;
  warnings: SellerShopSalesWarningDto[];
}

export type DeleteRequestMode = 'unsold' | 'manual';
export type DeleteRequestStatus = 'pending' | 'done' | 'cancelled' | 'unconfirmed';

export interface DeleteRequestInfoDto {
  requestId: number;
  shopId: number;
  status: DeleteRequestStatus;
  createdAt: string;
  days: number;
  requestedCount: number;
  excludedCount: number;
  finishedAt: string | null;
  deletedCount: number | null;
  notDeletedCount: number | null;
  stopped: boolean | null;
  message: string | null;
  attemptedCount?: number | null;
  mode: DeleteRequestMode;
  confirmedCount?: number | null;
  claimedBy?: string | null;
  claimUntil?: string | null;
  doneCount?: number | null;
  remainingCount?: number | null;
  progressAt?: string | null;
  autoDelete: boolean;
}

export interface DeletePendingItemDto {
  itemId: number;
  sku: string | null;
  name: string | null;
}

export interface DeleteExcludedItemDto {
  itemId: number;
  reason: string;
}

export interface DeletePendingResponseDto {
  found: boolean;
  requestId?: number;
  shopId?: number;
  createdAt?: string;
  days?: number;
  items?: DeletePendingItemDto[];
  excluded?: DeleteExcludedItemDto[];
  mode?: DeleteRequestMode;
  confirmedCount?: number | null;
  autoDelete?: boolean;
  errorCode?: string | null;
  errorMessage?: string | null;
  warnings?: SellerShopSalesWarningDto[] | null;
}

export interface DeleteUnconfirmedResponseDto {
  found: boolean;
  requestId?: number;
  shopId?: number;
  createdAt?: string;
  attemptedItemIds?: number[];
}

export interface DeleteClaimResponseDto {
  executor: string;
  claimUntil: string;
}

export interface DeleteResultRequestDto {
  deletedItemIds: number[];
  notDeletedItemIds: number[];
  stopped: boolean;
  message?: string | null;
  attemptedItemIds?: number[];
  verified: boolean;
  executor?: string | null;
}

export interface DeleteResultResponseDto {
  removed: number;
  ignoredNotInRequest: number;
}

export interface ExportGridColumnsDto {
  status: boolean;
  violationCompact: boolean;
  violationDetail: boolean;
  price: boolean;
  stock: boolean;
  sales: boolean;
  created: boolean;
  modified: boolean;
}

export interface ExportGridRowInput {
  itemId: number;
  name: string | null;
  sku: string | null;
  sourceItemId?: string | null;
  duplicateText?: string | null;
  statusText?: string | null;
  violationCompact?: string | null;
  violationTypeText?: string | null;
  violationKindText?: string | null;
  violationReason?: string | null;
  violationDeadline?: string | null;
  priceMin?: number | null;
  priceMax?: number | null;
  stock?: number | null;
  firstSeenAt?: string | null;
  lastSoldAt?: string | null;
  lastSoldText?: string | null;
  orderCount?: number | null;
  createdAt?: string | null;
  modifiedAt?: string | null;
  syncedAt?: string | null;
}

export interface ExportGridXlsxRequestDto {
  shopName: string;
  filterLabel: string;
  outputPath?: string;
  columns: ExportGridColumnsDto;
  rows: ExportGridRowInput[];
}

export interface ExportGridXlsxResultDto {
  ok: boolean;
  cancelled?: boolean;
  filePath?: string;
  rowCount?: number;
  message: string;
}

export interface DeleteLiveRunResultDto {
  ok: boolean;
  message: string;
  needsHuman?: boolean;
  shopId?: number | null;
  shopName?: string | null;
  requestId?: number | null;
  deleted?: number;
  notDeleted?: number;
  attempted?: number;
  verified?: boolean;
  stopped?: boolean;
  summaryText?: string;
  reportedToHub?: boolean;
}

export type PmSharedSheetMode = 'match' | 'single';

export const SHOPEE_UPLOAD_CATEGORIES: readonly string[] = [
  'Thời Trang Nữ',
  'Thời Trang Nam',
  'Sắc Đẹp',
  'Sức Khỏe',
  'Phụ Kiện Thời Trang',
  'Thiết Bị Điện Gia Dụng',
  'Giày Dép Nam',
  'Điện Thoại & Phụ Kiện',
  'Du lịch & Hành lý',
  'Túi Ví Nữ',
  'Giày Dép Nữ',
  'Túi Ví Nam',
  'Đồng Hồ',
  'Thiết Bị Âm Thanh',
  'Thực phẩm và đồ uống',
  'Chăm Sóc Thú Cưng',
  'Mẹ & Bé',
  'Thời trang trẻ em & trẻ sơ sinh',
  'Gaming & Console',
  'Cameras & Flycam',
  'Nhà cửa & Đời sống',
  'Thể Thao & Dã Ngoại',
  'Văn Phòng Phẩm',
  'Sở thích & Sưu tầm',
  'Sách & Tạp Chí',
  'Máy tính & Laptop',
  'Phụ tùng & Phụ kiện xe cơ giới'
];

export interface PmExportSettingsDto {
  sizeChartImagePath: string;
  exportDirectory: string;
  skipMissingHubImages: boolean;
  sharedWorkbookPath: string;
  sharedSheetMode: PmSharedSheetMode;
  sharedSheet: string;
  sharedFromRow: number;
  sharedToRow: number;
  sharedTemplatePaths: string[];
  dropOutOfStock: boolean;
  allowDuplicateLinks: boolean;
  autoUploadCategory?: string;
  localVideoDirectory?: string;
  videoSourcePath?: string;
  videoSourceSheet?: string;
}

export interface PmExportShopDto {
  discoveredShopId: number;
  profileId: number;
  profileName: string;
  rowKey: string;
  shopId: number | null;
  shopName: string | null;
  shopLogin: string | null;
  lastSyncAt: string | null;
  liveCount: number;
  imageKey: string;
  stockPerVariation: number;
  weightGrams: number;
  lengthCm: number;
  widthCm: number;
  heightCm: number;
  manualSheet: string;
  isExcelExported: boolean;
}

export interface PmExportConfigBundleDto {
  settings: PmExportSettingsDto;
  shops: PmExportShopDto[];
  legacyConfigAvailable: boolean;
  legacyConfigPath: string;
}

export interface PmSaveShopExportConfigInput {
  discoveredShopId: number;
  stockPerVariation: number;
  weightGrams: number;
  lengthCm: number;
  widthCm: number;
  heightCm: number;
  manualSheet?: string | null;
  isExcelExported?: boolean | null;
}

export interface PmTemplateInfoDto {
  path: string;
  fileName: string;
  info: string;
  ok: boolean;
}

export interface PmExistingPreviewDto {
  count: number;
  sourceItems: number;
  hubError: string | null;
}

export type PmExportConfirmKind =
  | 'templateShopChanged'
  | 'templateShopeeMismatch'
  | 'shopNotReady'
  | 'ledgerBlocked'
  | 'hubDuplicateError';

export interface PmExportConfirmPromptDto {
  kind: PmExportConfirmKind;
  title: string;
  message: string;
  defaultYes: boolean;
  blockedBatchIds?: string[];
}

export interface PmStartExportInput {
  targetShopIds: number[];
  isBulkMode: boolean;
  workbookPath: string;
  sheetMode: PmSharedSheetMode;
  sharedSheet: string;
  fromRow: number;
  toRow: number;
  templatePaths: string[];
  sizeChartImagePath: string;
  exportDirectory: string;
  skipMissingHubImages: boolean;
  dropOutOfStock: boolean;
  allowDuplicateLinks: boolean;
  exportExistingOnShopee?: boolean;
  allowTemplateShopChange?: boolean;
  allowTemplateShopeeShopMismatch?: boolean;
  allowUnsyncedShopee?: boolean;
  replaceLedgerBatches?: boolean;
  unblockLedgerFirst?: boolean;
  skipShopeeCheckOnHubError?: boolean;
  allowStaleInBulk?: boolean;
  allowUnsyncedInBulk?: boolean;
}

export type PmExportJobState =
  | 'idle'
  | 'running'
  | 'needs_confirm'
  | 'done'
  | 'cancelled'
  | 'failed';

export interface PmExportJobStatusDto {
  jobId: string | null;
  state: PmExportJobState;
  stepText: string;
  percent: number;
  statusText: string;
  resultText: string;
  files: string[];
  lastExportFolder: string | null;
  exportedShopIds: number[];
  pendingConfirm?: PmExportConfirmPromptDto | null;
}

export interface PmExportBatchDto {
  batchId: string;
  shopKey: string;
  shopLabel: string;
  createdAt: string;
  whenText: string;
  state: string;
  stateText: string;
  products: number;
  files: number;
  images: number;
  cleared: boolean;
  clearedText: string;
  expiryText: string;
  outputDir: string | null;
  hubImages: number;
  cdnImages: number;
}

export interface PmBatchClearResultDto {
  deleted: number;
  sharedKept: number;
  sizeChartKept: number;
  failed: number;
  message: string;
}

export interface PmUnblockPreviewDto {
  skuCount: number;
  total: number;
  seenOnShopee: number;
  inOtherBatches: number;
  unblocked: number;
  notSyncedSinceExport: boolean;
  hubError: string | null;
  message: string;
}

export interface PmHubStorageStatsDto {
  diskTotalBytes: number;
  diskFreeBytes: number;
  sourceCount: number;
  sourceBytes: number;
  sourceMaxBytes: number;
  mediaCount: number;
  mediaBytes: number;
  mediaMaxBytes: number;
  localBatchesUsingHubSources: number;
}

export interface PmImportLegacyResultDto {
  importedSettings: boolean;
  matchedShops: number;
  legacyAccountCount: number;
  message: string;
}

export interface PmAutoUploadPrepareInput {
  workbookPath: string;
  sheets: string[];
  fromRow: number;
  toRow: number;
  allowDuplicateLinks: boolean;
}

export interface PmAutoUploadPrepareResultDto {
  sessionId: string;
  exportDirectory: string;
  sizeChartImagePath: string;
  skipMissingHubImages: boolean;
  sheetErrors: Record<string, string>;
}

export interface PmAutoUploadExportShopInput {
  sessionId: string;
  discoveredShopId: number;
  sheet: string;
  templatePath: string;
  verifiedShopeeShopId?: number | null;
  stockPerVariation: number;
  dropOutOfStock: boolean;
  allowDuplicateLinks: boolean;
}

export interface PmAutoUploadExportShopResultDto {
  ok: boolean;
  files: string[];
  exportedItems: number;
  nothingToUpload: boolean;
  summary: string;
}

export interface PmAutoUploadShopTargetInput {
  profileId?: number;
  profileName?: string;
  discoveredShopId: number;
  rowKey: string;
  label: string;
  sheet: string;
}

export interface PmAutoUploadProfileJobInput {
  profileId: number;
  profileName?: string;
  targets: PmAutoUploadShopTargetInput[];
}

export interface PmAutoUploadRunInput {
  profileId: number;
  workbookPath: string;
  sheetMode: PmSharedSheetMode;
  sharedSheet: string;
  fromRow: number;
  toRow: number;
  stockPerVariation: number;
  dropOutOfStock: boolean;
  allowDuplicateLinks: boolean;
  categoryName: string;
  publishDraftsAfterUpload: boolean;
  syncAfterPublish: boolean;
  pushToHubAfterSync: boolean;
  restMinSeconds?: number;
  restMaxSeconds?: number;
  targets: PmAutoUploadShopTargetInput[];
  profileJobs?: PmAutoUploadProfileJobInput[];
}

export type PmAutoUploadShopStatus = 'pending' | 'running' | 'done' | 'skipped' | 'failed';

export interface PmAutoUploadShopProgressDto {
  profileId?: number;
  profileName?: string;
  discoveredShopId: number;
  rowKey: string;
  label: string;
  sheet: string;
  status: PmAutoUploadShopStatus;
  stepLabel: string;
  exportedFiles: number;
  uploadedFiles: number;
  publishedDrafts?: number;
  summary: string;
}

export interface PmAutoUploadRunStatusDto extends FlowActionResult {
  running: boolean;
  runId: string | null;
  profileId: number | null;
  currentAccountIndex?: number;
  totalAccounts?: number;
  currentProfileName?: string | null;
  categoryName: string;
  currentShopIndex: number;
  totalShops: number;
  phaseText: string;
  completedShops: number;
  skippedShops: number;
  failedShops: number;
  shops: PmAutoUploadShopProgressDto[];
  summaryText: string;
}

export interface PmVideoSourceInspectResultDto {
  ok: boolean;
  sourcePath: string;
  sheets: string[];
  selectedSheet: string;
  loaded: boolean;
  baseSkuCount: number;
  distinctItemIdCount: number;
  rowCount: number;
  summaryText: string;
  error?: string | null;
}

export interface PmVideoPlanItemInput {
  productId: number;
  sku: string | null;
  kind?: 'live' | 'draft' | string | null;
}

export interface PmVideoPlanRowDto {
  productId: number;
  sku: string;
  status: 'ready' | 'skip';
  reason: string | null;
  itemIdGoc: number | null;
  bytes: number | null;
  durationSec: number | null;
}

export interface PmVideoPlanResultDto {
  ok: boolean;
  items: PmVideoPlanRowDto[];
  error?: string | null;
}

export interface PmVideoPrepareFileResultDto {
  ok: boolean;
  filePath?: string | null;
  bytes?: number | null;
  reason?: string | null;
}

export type PmVideoRoundStatus = 'done' | 'rejected';

export interface PmVideoRoundShopDto {
  profileId: number;
  rowKey: string;
  shopId: number | null;
  shopName: string | null;
  status: PmVideoRoundStatus;
  summary: string;
  updatedAt: string;
}

export interface PmAttachVideoShopTargetInput {
  profileId?: number;
  profileName?: string;
  discoveredShopId: number;
  rowKey: string;
  shopId?: number | null;
  label: string;
}

export interface PmAttachVideoProfileJobInput {
  profileId: number;
  profileName?: string;
  targets: PmAttachVideoShopTargetInput[];
}

export interface PmAttachVideoRunInput {
  profileId: number;
  targets: PmAttachVideoShopTargetInput[];
  profileJobs?: PmAttachVideoProfileJobInput[];
  sourcePath?: string;
  sourceSheet?: string;
  autoChainBatches: boolean;
  maxBatchesPerShop?: number;
  syncAfterShop: boolean;
  pushToHubAfterSync: boolean;
  pauseBetweenProductsMinMs?: number;
  pauseBetweenProductsMaxMs?: number;
  pauseBetweenBatchesMinMs?: number;
  pauseBetweenBatchesMaxMs?: number;
}

export type PmAttachVideoShopStatus = 'pending' | 'running' | 'done' | 'skipped' | 'rejected' | 'failed';

export interface PmAttachVideoShopProgressDto {
  profileId?: number;
  profileName?: string;
  discoveredShopId: number;
  rowKey: string;
  shopId: number | null;
  label: string;
  status: PmAttachVideoShopStatus;
  stepLabel: string;
  planned: number;
  attached: number;
  failed: number;
  skipped: number;
  remaining: number;
  batchesRun: number;
  summary: string;
  errorLines: string[];
  skippedLines: string[];
}

export interface PmAttachVideoRunStatusDto extends FlowActionResult {
  running: boolean;
  runId: string | null;
  profileId: number | null;
  currentAccountIndex?: number;
  totalAccounts?: number;
  currentProfileName?: string | null;
  currentShopIndex: number;
  totalShops: number;
  currentProductIndex: number;
  totalProductsInBatch: number;
  currentProductSku: string;
  phaseText: string;
  completedShops: number;
  rejectedShops: number;
  failedShops: number;
  totalAttached: number;
  totalFailed: number;
  totalSkipped: number;
  shops: PmAttachVideoShopProgressDto[];
  errorLines: string[];
  skippedLines: string[];
  summaryText: string;
}

export interface PmLiveVideoFileEntryDto {
  fileName: string;
  filePath: string;
  code: string;
  bytes: number;
  excelTitle?: string | null;
  excelRow?: number | null;
}

export interface PmLiveVideoSheetSummaryDto {
  sheetName: string;
  rowCount: number;
  totalRowCount?: number;
  matchedCount: number;
  matchedCodes?: string[];
  missingCodes: string[];
  oversizedFiles: string[];
  duplicateSkus: string[];
  previewItems: Array<{
    fileName: string;
    code: string;
    title: string;
  }>;
}

export interface PmLiveVideoScanFolderInput {
  videoDirectory: string;
  videoCodesText?: string | null;
  excelFilePath?: string | null;
  excelSheetName?: string | null;
  batchSize?: number | null;
  fromRow?: number | null;
  toRow?: number | null;
}

export interface PmLiveVideoScanFolderResultDto {
  ok: boolean;
  videoDirectory: string;
  totalMp4InDir: number;
  matchedCount: number;
  willUploadCount: number;
  batchSize: number;
  totalBatches: number;
  usingExcel: boolean;
  fromRow?: number;
  toRow?: number;
  excelFilePath?: string | null;
  excelSheets?: string[];
  excelSheetSummaries?: PmLiveVideoSheetSummaryDto[];
  excelSelectedSheet?: string | null;
  excelRowCount?: number;
  duplicateSkus?: string[];
  files: PmLiveVideoFileEntryDto[];
  missingCodes: string[];
  oversizedFiles: string[];
  error?: string | null;
}

export interface PmLiveVideoShopTargetInput {
  profileId?: number;
  profileName?: string;
  discoveredShopId: number;
  rowKey: string;
  shopId?: number | null;
  label: string;
  sheet?: string | null;
}

export interface PmLiveVideoProfileJobInput {
  profileId: number;
  profileName?: string;
  targets: PmLiveVideoShopTargetInput[];
}

export interface PmLiveVideoUploadRunInput {
  profileId: number;
  targets: PmLiveVideoShopTargetInput[];
  profileJobs?: PmLiveVideoProfileJobInput[];
  videoDirectory: string;
  videoCodesText?: string;
  excelFilePath?: string;
  batchSize?: number;
  fromRow?: number;
  toRow?: number;
  defaultTitle?: string;
  hashtags?: string;
  useFirstProductNameAsTitle: boolean;
  autoChainBatches?: boolean;
  checkUploadHistory?: boolean;
  parallelCount?: number;
}

export interface PmLiveVideoItemResultDto {
  fileName: string;
  code: string;
  status: 'published' | 'failed' | 'skipped';
  selectedProducts: number;
  captionUsed: string;
  reason?: string | null;
}

export type PmLiveVideoShopStatus =
  | 'pending'
  | 'running'
  | 'done'
  | 'skipped'
  | 'restricted'
  | 'failed';

export interface PmLiveVideoShopProgressDto {
  profileId?: number;
  profileName?: string;
  discoveredShopId: number;
  rowKey: string;
  shopId: number | null;
  label: string;
  sheet?: string | null;
  status: PmLiveVideoShopStatus;
  stepLabel: string;
  totalVideos: number;
  publishedVideos: number;
  failedVideos: number;
  skippedVideos?: number;
  batchesRun: number;
  items: PmLiveVideoItemResultDto[];
  summary: string;
  errorLines: string[];
}

export type PmLiveVideoProfileRunState =
  | 'pending'
  | 'running'
  | 'done'
  | 'needs_human'
  | 'failed'
  | 'stopped';

export interface PmLiveVideoProfileProgressDto {
  profileId: number;
  profileName: string;
  status: PmLiveVideoProfileRunState;
  currentShopIndex: number;
  totalShops: number;
  completedShops: number;
  restrictedShops: number;
  skippedShops: number;
  failedShops: number;
  publishedVideos: number;
  failedVideos: number;
  skippedVideos: number;
  currentFileName: string;
  phaseText: string;
  error?: string | null;
}

export interface PmLiveVideoUploadRunStatusDto extends FlowActionResult {
  running: boolean;
  runId: string | null;
  profileId: number | null;
  currentAccountIndex?: number;
  totalAccounts?: number;
  currentProfileName?: string | null;
  parallelCount?: number;
  completedAccounts?: number;
  activeProfileNames?: string[];
  profileProgress?: PmLiveVideoProfileProgressDto[];
  currentShopIndex: number;
  totalShops: number;
  currentBatchIndex: number;
  totalBatches: number;
  currentVideoIndex: number;
  totalVideosInBatch: number;
  currentFileName: string;
  phaseText: string;
  completedShops: number;
  restrictedShops: number;
  skippedShops?: number;
  failedShops: number;
  totalPublished: number;
  totalFailed: number;
  totalSkipped?: number;
  shops: PmLiveVideoShopProgressDto[];
  errorLines: string[];
  summaryText: string;
}

export interface PmLiveVideoHistoryShopKeyInput {
  profileId?: number | null;
  rowKey?: string | null;
  shopId?: number | null;
}

export interface PmLiveVideoUploadHistorySnapshotDto {
  totalShops: number;
  totalVideos: number;
  codesByShopKey: Record<string, string[]>;
}

export interface PmLiveVideoClearHistoryInput {
  all?: boolean;
  targets?: PmLiveVideoHistoryShopKeyInput[];
}

export interface PmLiveVideoClearHistoryResultDto {
  removedShops: number;
  removedVideos: number;
  snapshot: PmLiveVideoUploadHistorySnapshotDto;
}

export interface PmLiveVideoFailedEntryDto {
  shopKey: string;
  shopLabel: string;
  profileName?: string | null;
  code: string;
  fileName: string;
  sheet?: string | null;
  reason: string;
  failedAt: string;
}

export interface PmLiveVideoFailedShopSummaryDto {
  shopKey: string;
  shopLabel: string;
  profileName?: string | null;
  sheet?: string | null;
  failedCount: number;
  updatedAt: string;
  entries: PmLiveVideoFailedEntryDto[];
}

export interface PmLiveVideoFailedHistorySnapshotDto {
  totalShops: number;
  totalVideos: number;
  shops: PmLiveVideoFailedShopSummaryDto[];
}

export interface PmLiveVideoClearFailedResultDto {
  removedShops: number;
  removedVideos: number;
  snapshot: PmLiveVideoFailedHistorySnapshotDto;
}

export interface PmPriceAuctionShopTargetInput {
  profileId?: number;
  profileName?: string;
  discoveredShopId: number;
  rowKey: string;
  shopId?: number | null;
  label: string;
}

export interface PmPriceAuctionProfileJobInput {
  profileId: number;
  profileName?: string;
  targets: PmPriceAuctionShopTargetInput[];
}

export interface PmPriceAuctionRunInput {
  profileId: number;
  targets: PmPriceAuctionShopTargetInput[];
  profileJobs?: PmPriceAuctionProfileJobInput[];
  parallelCount?: number;
  maxProductsPerShop?: number;
  delayAfterNominateMs?: number;
}

export type PmPriceAuctionShopStatus = 'pending' | 'running' | 'done' | 'skipped' | 'failed';

export type PmPriceAuctionProfileRunState =
  | 'pending'
  | 'running'
  | 'done'
  | 'failed'
  | 'needs_human'
  | 'stopped';

export interface PmPriceAuctionProfileProgressDto {
  profileId: number;
  profileName: string;
  status: PmPriceAuctionProfileRunState;
  currentShopIndex: number;
  totalShops: number;
  completedShops: number;
  skippedShops: number;
  failedShops: number;
  nominatedProducts: number;
  failedProducts: number;
  currentProductName: string;
  phaseText: string;
  error: string | null;
}

export interface PmPriceAuctionShopProgressDto {
  profileId?: number;
  profileName?: string;
  discoveredShopId: number;
  rowKey: string;
  shopId: number | null;
  label: string;
  status: PmPriceAuctionShopStatus;
  stepLabel: string;
  homeAuctionCount: number | null;
  nominatedProducts: number;
  failedProducts: number;
  skippedProducts: number;
  pagesVisited: number;
  summary: string;
  errorLines: string[];
}

export interface PmPriceAuctionRunStatusDto extends FlowActionResult {
  running: boolean;
  runId: string | null;
  profileId: number | null;
  currentAccountIndex?: number;
  totalAccounts?: number;
  currentProfileName?: string | null;
  parallelCount?: number;
  completedAccounts?: number;
  activeProfileNames?: string[];
  profileProgress?: PmPriceAuctionProfileProgressDto[];
  currentShopIndex: number;
  totalShops: number;
  currentProductName: string;
  phaseText: string;
  needsHuman: boolean;
  completedShops: number;
  skippedShops: number;
  failedShops: number;
  totalNominated: number;
  totalFailed: number;
  shops: PmPriceAuctionShopProgressDto[];
  errorLines: string[];
  summaryText: string;
}

export function normalizeLiveVideoCodeKey(raw: string): string {
  return String(raw ?? '')
    .trim()
    .replace(/\.mp4$/i, '')
    .trim()
    .toLowerCase();
}

export function buildLiveVideoShopHistoryKeys(target: PmLiveVideoHistoryShopKeyInput): {
  primaryKey: string;
  lookupKeys: string[];
} {
  const rowKeyNorm = String(target.rowKey ?? '').trim().toLowerCase();
  const rowKeyId = rowKeyNorm ? `row:${target.profileId ?? 0}:${rowKeyNorm}` : '';
  if (typeof target.shopId === 'number' && Number.isFinite(target.shopId) && target.shopId > 0) {
    const primaryKey = `shop:${Math.floor(target.shopId)}`;
    const lookupKeys = rowKeyId ? [primaryKey, rowKeyId] : [primaryKey];
    return { primaryKey, lookupKeys };
  }
  const primaryKey = rowKeyId || `row:${target.profileId ?? 0}:unknown`;
  return { primaryKey, lookupKeys: [primaryKey] };
}

// ===== Orders O1 Contracts (v0.5.0, camelCase) =====

export type OrdersStatusFilter =
  | 'all'
  | 'prepare'
  | 'cancelled'
  | 'delivered'
  | 'has_return'
  | 'missing_final';

export type OrdersReturnSotLyDo = 'tran' | 'sap_xep' | 'lat_truot' | 'doc_hong';

export interface OrdersSyncedItemInput {
  name?: string | null;
  sku?: string | null;
  phanLoai?: string | null;
  price?: number | null;
  priceText?: string | null;
  qty?: number | null;
  imageUrl?: string | null;
}

export interface OrdersSyncedInput {
  orderSn: string;
  shopeeOrderId?: string | null;
  status?: string | null;
  statusDescription?: string | null;
  cancelReason?: string | null;
  shippingCarrier?: string | null;
  trackingNumber?: string | null;
  buyerName?: string | null;
  totalAmount?: number | null;
  totalAmountText?: string | null;
  shipByDate?: string | null;
  shipByDateText?: string | null;
  finalAmount?: number | null;
  finalAmountText?: string | null;
  items?: OrdersSyncedItemInput[] | null;
  itemsJson?: string | null;
  rawText?: string | null;
}

export interface OrdersFinalTargetDto {
  orderSn: string;
  shopeeOrderId: string;
  isBackfill: boolean;
}

export interface OrdersPrepareFinalsInput {
  shopId?: number | null;
  shopRowKey?: string | null;
  shopLogin?: string | null;
  maxFinals?: number | null;
  rows: OrdersSyncedInput[];
}

export interface OrdersPrepareFinalsResultDto {
  targets: OrdersFinalTargetDto[];
  primaryCount: number;
  backfillCount: number;
}

export interface OrdersPersistSyncInput {
  profileId?: number | null;
  shopId?: number | null;
  shopRowKey?: string | null;
  shopName?: string | null;
  shopLogin?: string | null;
  onlyNewPrepare?: boolean;
  source?: string | null;
  rows: OrdersSyncedInput[];
}

export interface OrdersPersistSyncResultDto {
  scannedCount: number;
  insertedCount: number;
  updatedCount: number;
  skippedNewNonPrepareCount: number;
  newlyDeliveredPendingCount: number;
  newlyDeliveredGrandfatheredCount: number;
  hubPushAttempted: boolean;
  hubPushedCount: number;
  hubFailedCount: number;
  soldMarkedCount: number;
  warnings: string[];
}

export interface OrdersGetReturnCheckStateInput {
  shopRowKey?: string | null;
  shopId?: number | null;
  profileId?: number | null;
}

export interface OrdersReturnCheckStateDto {
  shopKey: string;
  lastReturnCount: number | null;
  lastReturnCheckAt: string | null;
  conSot: boolean;
  sotLyDo: string | null;
  knownCodesCount: number;
  maxPages: number;
  maxRows: number;
  windowDays: number;
}

export interface OrdersListShopStatesInput {
  profileId?: number | null;
}

export interface OrdersShopStateDto {
  shopKey: string;
  profileId: number | null;
  shopId: number | null;
  shopRowKey: string | null;
  shopName: string | null;
  shopLogin: string | null;
  lastOrderCheckAt: string | null;
  lastReturnCheckAt: string | null;
  lastReturnCount: number | null;
  conSot: boolean;
  sotLyDo: string | null;
  orderCount: number;
  prepareCount: number;
  missingFinalCount: number;
  returnCodeCount: number;
}

export interface OrdersReturnRowRawInput {
  returnCode?: string | null;
  orderSn?: string | null;
  status?: string | null;
  buyerName?: string | null;
  reason?: string | null;
  rawText?: string | null;
  headHtml?: string | null;
  laTraHang?: boolean | null;
  shopeeOrderId?: string | null;
  shopeeReturnId?: string | null;
  dateText?: string | null;
}

export interface OrdersParsedReturnRowDto {
  returnCode?: string | null;
  orderSn?: string | null;
  shopeeOrderId?: string | null;
  shopeeReturnId?: string | null;
  status?: string | null;
  buyerName?: string | null;
  reason?: string | null;
  dateText?: string | null;
  requestDate?: string | null;
  isCancel?: boolean;
  isKnown?: boolean;
  rawText?: string | null;
}

export interface OrdersEvalReturnPageInput {
  shopKey: string;
  totalCount?: number | null;
  tabTraHang?: boolean | null;
  sortApplied?: boolean | null;
  rows: OrdersReturnRowRawInput[];
  seenCodes?: string[] | null;
}

export interface OrdersEvalReturnPageResultDto {
  decision:
    | 'skip_no_count'
    | 'skip_wrong_tab'
    | 'skip_wrong_tab_data'
    | 'first_run'
    | 'unchanged'
    | 'decreased'
    | 'increased'
    | 'process';
  reason: string;
  looksWrongTabByData: boolean;
  cancelRowCount: number;
  validRowCount: number;
  unknownCount: number;
  parsedRows: OrdersParsedReturnRowDto[];
  shouldContinue: boolean;
  shouldStopReason: string | null;
}

export interface OrdersCommitReturnCheckInput {
  shopKey: string;
  profileId?: number | null;
  shopId?: number | null;
  shopRowKey?: string | null;
  shopName?: string | null;
  shopLogin?: string | null;
  totalCount?: number | null;
  rows: OrdersReturnRowRawInput[];
  pagesRead: number;
  docDuSau: boolean;
  sotLyDo?: string | null;
}

export interface OrdersCommitReturnCheckResultDto {
  committed: boolean;
  skipped: boolean;
  skipReason: string | null;
  insertedReturnCodes: number;
  updatedReturnCodes: number;
  matchedOrdersCount: number;
  conSot: boolean;
  sotLyDo: string | null;
  lastReturnCount: number | null;
  warnings: string[];
}

export interface OrdersQueryInput {
  profileId?: number | null;
  shopId?: number | null;
  shopRowKey?: string | null;
  statusFilter?: OrdersStatusFilter | null;
  search?: string | null;
  limit?: number | null;
  offset?: number | null;
}

export interface OrdersRowDto {
  orderSn: string;
  shopeeOrderId: string | null;
  profileId: number | null;
  shopId: number | null;
  shopRowKey: string | null;
  shopName: string | null;
  shopLogin: string | null;
  status: string | null;
  statusDescription: string | null;
  cancelReason: string | null;
  shippingCarrier: string | null;
  trackingNumber: string | null;
  buyerName: string | null;
  totalAmount: number | null;
  totalAmountText: string | null;
  finalAmount: number | null;
  finalAmountText: string | null;
  shipByDate: string | null;
  shipByDateText: string | null;
  itemsJson: string | null;
  itemsSummary: string | null;
  returnRequestCode: string | null;
  preparedAt: string | null;
  hasValidSlip: boolean;
  slipPath: string | null;
  hubSyncedAt: string | null;
  hubPushGen: number;
  gsheetSyncedAt: string | null;
  gsheetFileUrl: string | null;
  gsheetTab: string | null;
  soldCountedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OrdersQueryResultDto {
  orders: OrdersRowDto[];
  total: number;
}

export interface OrdersStatsInput {
  profileId?: number | null;
  shopId?: number | null;
  shopRowKey?: string | null;
}

export interface OrdersStatsDto {
  totalOrders: number;
  prepareCount: number;
  cancelledCount: number;
  deliveredCount: number;
  missingFinalCount: number;
  hasReturnCount: number;
  pendingHubPushCount: number;
  pendingGsheetCount: number;
  returnCodesCount: number;
}

export interface OrdersListReturnCodesInput {
  shopId?: number | null;
  shopRowKey?: string | null;
  search?: string | null;
  limit?: number | null;
  offset?: number | null;
  profileId?: number | null;
}

export interface OrdersReturnCodeRowDto {
  returnCode: string;
  orderSn: string;
  shopKey: string;
  shopId: number | null;
  shopRowKey: string | null;
  shopName: string | null;
  shopLogin: string | null;
  status: string | null;
  reason: string | null;
  buyerName: string | null;
  requestDate: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface OrdersListReturnCodesResultDto {
  items: OrdersReturnCodeRowDto[];
  total: number;
}

export interface OrdersPushPendingInput {
  limit?: number | null;
  forceShopId?: number | null;
}

export interface OrdersPushPendingResultDto {
  attempted: number;
  pushed: number;
  failed: number;
  soldMarked: number;
  soldFailed: number;
  message: string;
}

export interface OrdersExportCsvInput {
  filePath: string;
  profileId?: number | null;
  shopId?: number | null;
  shopRowKey?: string | null;
  statusFilter?: OrdersStatusFilter | null;
  search?: string | null;
}

export interface OrdersExportCsvResultDto {
  filePath: string;
  rowCount: number;
}

export interface OrdersReportShopVisitInput {
  shopId?: number | null;
  shopRowKey?: string | null;
  shopName?: string | null;
  shopLogin?: string | null;
  visitedAt?: string | null;
  ok: boolean;
  message?: string | null;
}

export interface OrdersReportShopVisitResultDto {
  reported: boolean;
  statusCode: number | null;
  error: string | null;
}

export interface OrdersCheckRunInput {
  profileId: number;
  shopRowKeys: string[];
  onlyNewPrepare?: boolean;
  readFinals?: boolean;
  maxFinals?: number;
  maxPages?: number;
  checkReturns?: boolean;
  reportVisit?: boolean;
  prepareOrders?: boolean;
  pickupProvince?: string | null;
  invoiceDir?: string | null;
  redownloadMissingSlips?: boolean;
  pushToGsheet?: boolean;
  isAutoLoop?: boolean;
}

export type OrdersPickupAddressStatus =
  | 'ok'
  | 'failed'
  | 'retry_ok'
  | 'retry_failed'
  | 'skipped'
  | 'captcha';

export interface OrdersCheckShopResultDto {
  rowKey: string;
  shopId: number | null;
  shopName: string | null;
  shopLogin: string | null;
  profileId?: number | null;
  profileName?: string | null;
  ok: boolean;
  error?: string | null;
  scannedCount: number;
  insertedCount: number;
  updatedCount: number;
  finalsRead: number;
  finalsTarget: number;
  returnStatus?: string | null;
  returnInserted?: number;
  returnConSot?: boolean;
  pickupAddressStatus?: OrdersPickupAddressStatus | null;
  preparedCount?: number;
  slipsSavedCount?: number;
  prepareBlocked?: boolean;
  missingSlipsRedownloaded?: number;
  missingSlipsRemaining?: number;
  gsheetSent?: number;
  gsheetAdded?: number;
  gsheetErrors?: number;
  warnings: string[];
}

export type OrdersProfileRunState =
  | 'pending'
  | 'running'
  | 'done'
  | 'needs_human'
  | 'failed'
  | 'stopped';

export interface OrdersCheckProfileProgressDto {
  profileId: number;
  profileName: string;
  status: OrdersProfileRunState;
  currentShopIndex: number;
  totalShops: number;
  currentShopName: string | null;
  okShops: number;
  failedShops: number;
  phaseText: string;
  error?: string | null;
}

export interface OrdersCheckRunStatusDto {
  running: boolean;
  runId: string | null;
  profileId: number | null;
  phaseText: string;
  message: string;
  currentShopIndex: number;
  totalShops: number;
  currentShopName: string | null;
  results: OrdersCheckShopResultDto[];
  startedAt: string | null;
  finishedAt: string | null;
  error?: string | null;
  parallelCount?: number;
  totalProfiles?: number;
  completedProfiles?: number;
  activeProfileNames?: string[];
  profileProgress?: OrdersCheckProfileProgressDto[];
}

export interface OrdersMultiCheckRunInput {
  profileIds: number[];
  shopRowKeysByProfile?: Record<number, string[]>;
  parallelCount?: number;
  onlyNewPrepare?: boolean;
  readFinals?: boolean;
  maxFinals?: number;
  maxPages?: number;
  checkReturns?: boolean;
  reportVisit?: boolean;
  prepareOrders?: boolean;
  redownloadMissingSlips?: boolean;
  pushToGsheet?: boolean;
  isAutoLoop?: boolean;
}

export interface OrdersExportCsvRequestDto {
  profileId?: number | null;
  shopId?: number | null;
  shopRowKey?: string | null;
  statusFilter?: OrdersStatusFilter | null;
  search?: string | null;
}

export interface OrdersExportCsvUiResultDto {
  canceled: boolean;
  filePath: string | null;
  rowCount: number;
}

// ===== Orders O2 + O3 Contracts (v0.6.0, camelCase) =====

export interface OrdersProfileSettingsDto {
  profileId: number;
  pickupProvince: string | null;
  invoiceDir: string | null;
  autoPrepare: boolean;
  autoRedownloadMissingSlips: boolean;
  updatedAt: string | null;
}

export interface OrdersSaveProfileSettingsInput {
  profileId: number;
  pickupProvince?: string | null;
  invoiceDir?: string | null;
  autoPrepare?: boolean | null;
  autoRedownloadMissingSlips?: boolean | null;
}

export interface OrdersSaveProfileSettingsResultDto {
  saved: boolean;
  settings: OrdersProfileSettingsDto;
}

export type OrdersAddressStep = 'dat_roi_xu_don' | 'thu_lai_cho_canh_bao' | 'bo';

export interface OrdersDecideAddressStepInput {
  profileId: number;
  shopLogin?: string | null;
  shopRowKey?: string | null;
  toShip: number;
  invoiceDir?: string | null;
}

export interface OrdersDecideAddressStepResultDto {
  step: OrdersAddressStep;
  hasActiveAlert: boolean;
  pickupProvince: string | null;
  invoiceDir: string | null;
}

export interface OrdersPickupAlertDto {
  profileId: number;
  shopLogin: string;
  province: string;
  createdAt: string;
  dismissedAt: string | null;
  hubRev: number;
  choDay: boolean;
}

export const PICKUP_PROVINCE_PRESETS = ['Thanh Hóa', 'Hà Nội', 'TP Hồ Chí Minh'] as const;
export type PickupProvinceOption = (typeof PICKUP_PROVINCE_PRESETS)[number];
export const DEFAULT_PICKUP_PROVINCE: PickupProvinceOption = 'Thanh Hóa';

export function isAllowedPickupProvince(value: string | null | undefined): value is PickupProvinceOption {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return (PICKUP_PROVINCE_PRESETS as readonly string[]).includes(trimmed);
}

export function validateOrdersWebhookUrl(url: string | null | undefined): string | null {
  if (!url || !url.trim()) return null;
  const u = url.trim();

  let parsed: URL;
  try {
    parsed = new URL(u);
  } catch {
    return 'URL phải là webhook Slack / Discord / Telegram hợp lệ.';
  }

  if (parsed.protocol !== 'https:') {
    return 'URL webhook phải dùng giao thức https://.';
  }

  const host = parsed.hostname.toLowerCase();
  if (host === 'api.telegram.org') {
    if (!/^\/bot[^/]+\/sendmessage$/i.test(parsed.pathname)) {
      return 'URL Telegram phải đúng dạng https://api.telegram.org/bot<token>/sendMessage?chat_id=<id> (đừng dán URL getUpdates).';
    }
    const chatId = (parsed.searchParams.get('chat_id') ?? '').trim();
    if (!chatId) {
      return 'URL Telegram thiếu ?chat_id=...';
    }
    return null;
  }

  if (host === 'hooks.slack.com') {
    if (!/^\/services\/[^/]+\/[^/]+\/[^/]+/i.test(parsed.pathname)) {
      return 'URL Slack webhook phải đúng dạng https://hooks.slack.com/services/...';
    }
    return null;
  }

  if (host === 'discord.com' || host === 'discordapp.com') {
    if (!/^\/api\/webhooks\/\d+\/[^/]+/i.test(parsed.pathname)) {
      return 'URL Discord webhook phải đúng dạng https://discord.com/api/webhooks/<id>/<token>.';
    }
    return null;
  }

  return 'URL phải là webhook Slack / Discord / Telegram.';
}

export function validateOrdersGsheetWebAppUrl(rawUrl: string | null | undefined): string | null {
  const u = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!u) {
    return 'Chưa cấu hình URL Web App Apps Script.';
  }

  let parsed: URL;
  try {
    parsed = new URL(u);
  } catch {
    return 'URL Web App Apps Script không hợp lệ.';
  }

  const host = parsed.hostname.toLowerCase();
  const pathLower = parsed.pathname.toLowerCase();
  if (host === 'docs.google.com' && pathLower.includes('/spreadsheets/')) {
    return 'Đây là link bảng tính Google Sheets, không phải URL Web App Apps Script. Hãy triển khai Web App và dán URL https://script.google.com/macros/s/.../exec.';
  }

  if (parsed.protocol !== 'https:') {
    return 'URL Web App Apps Script phải dùng giao thức https://.';
  }

  if (host !== 'script.google.com' || !pathLower.includes('/macros/')) {
    return 'URL Web App Apps Script phải có dạng https://script.google.com/macros/s/.../exec.';
  }

  return null;
}

export interface OrdersNotifyConfigDto {
  webhookLoiApp: string;
  webhookDonMoi: string;
  webhookDonTra: string;
  updatedAt: string | null;
}

export interface OrdersSaveNotifyConfigInput {
  webhookLoiApp?: string | null;
  webhookDonMoi?: string | null;
  webhookDonTra?: string | null;
}

export interface OrdersSaveNotifyConfigResultDto {
  saved: boolean;
  config: OrdersNotifyConfigDto;
}

export interface OrdersTestNotifyWebhookInput {
  webhookUrl: string;
  channelLabel?: string | null;
}

export interface OrdersTestNotifyWebhookResultDto {
  ok: boolean;
  channel: string;
  message: string;
}

export interface OrdersRecordPickupAlertInput {
  profileId: number;
  shopLogin: string;
  province?: string | null;
  shopName?: string | null;
  reason?: string | null;
  notifySlack?: boolean;
  throttleRepeat?: boolean;
}

export interface OrdersRecordPickupAlertResultDto {
  alert: OrdersPickupAlertDto;
  hubPushed: boolean;
  hubError: string | null;
  slackSent?: boolean;
  slackThrottled?: boolean;
  slackError?: string | null;
}

export interface OrdersDismissPickupAlertInput {
  profileId: number;
  shopLogin: string;
}

export interface OrdersDismissPickupAlertResultDto {
  dismissed: boolean;
  hubPushed: boolean;
  hubError: string | null;
}

export interface OrdersListPickupAlertsInput {
  profileId?: number | null;
  activeOnly?: boolean;
}

export interface OrdersListPickupAlertsResultDto {
  alerts: OrdersPickupAlertDto[];
}

export interface OrdersRecordPreparedOrderInput {
  profileId: number;
  shopId?: number | null;
  shopRowKey?: string | null;
  shopName?: string | null;
  shopLogin?: string | null;
  orderSn: string;
  trackingNumber?: string | null;
  slipBase64?: string | null;
  invoiceDir?: string | null;
}

export interface OrdersRecordPreparedResultDto {
  orderSn: string;
  markedPrepared: boolean;
  slipSaved: boolean;
  slipPath: string | null;
  slipError: string | null;
  trackingUpdated: boolean;
  hubSlipUploaded: boolean;
  hubSlipError: string | null;
}

export interface OrdersListMissingSlipsInput {
  profileId: number;
  shopId?: number | null;
  shopRowKey?: string | null;
  shopLogin?: string | null;
  invoiceDir?: string | null;
  cap?: number | null;
}

export interface OrdersMissingSlipsResultDto {
  canTai: string[];
  conLai: number;
  totalMissing: number;
  invoiceDir: string | null;
}

export interface OrdersSaveSlipPdfInput {
  profileId: number;
  orderSn: string;
  slipBase64: string;
  invoiceDir?: string | null;
  uploadToHub?: boolean;
}

export interface OrdersSaveSlipResultDto {
  orderSn: string;
  saved: boolean;
  slipPath: string | null;
  error: string | null;
  hubUploaded: boolean;
  hubError: string | null;
}

export interface OrdersGetSlipInfoInput {
  profileId: number;
  orderSn: string;
  invoiceDir?: string | null;
}

export interface OrdersSlipInfoDto {
  orderSn: string;
  exists: boolean;
  validPdf: boolean;
  slipPath: string | null;
}

export interface OrdersRedownloadSlipInput {
  profileId: number;
  orderSn: string;
  shopRowKey?: string | null;
  shopId?: number | null;
  invoiceDir?: string | null;
}

export interface OrdersRedownloadSlipResultDto {
  ok: boolean;
  orderSn: string;
  saved: boolean;
  slipPath: string | null;
  error: string | null;
}

// ===== Orders O4 Contracts (v0.7.0, camelCase) =====

export interface OrdersGsheetConfigDto {
  webAppUrl: string;
  tabName: string;
  sheet2: string;
  effectiveAutoTab: string;
  updatedAt: string | null;
}

export interface OrdersSaveGsheetConfigInput {
  webAppUrl?: string | null;
  tabName?: string | null;
  sheet2?: string | null;
  pushToHub?: boolean;
}

export interface OrdersSaveGsheetConfigResultDto {
  saved: boolean;
  config: OrdersGsheetConfigDto;
  hubPushed: boolean;
  hubError: string | null;
}

export interface OrdersPullGsheetConfigResultDto {
  fetched: boolean;
  applied: boolean;
  config: OrdersGsheetConfigDto;
  message: string;
}

export interface OrdersPushToGsheetInput {
  profileId?: number | null;
  shopId?: number | null;
  shopRowKey?: string | null;
  shopLogin?: string | null;
  includeReturnCodes?: boolean;
}

export interface OrdersGsheetPushResultDto {
  skipped: boolean;
  skipReason: string | null;
  ordersConsidered: number;
  ordersSent: number;
  ordersAdded: number;
  ordersUpdated: number;
  ordersWithFile: number;
  ordersErrors: number;
  ordersGenSkipped: number;
  returnCodesSent: number;
  returnCodesMarked: number;
  returnCodesSkipped: number;
  warnings: string[];
}

export interface OrdersResetGsheetFlagsInput {
  profileId?: number | null;
  shopId?: number | null;
  shopRowKey?: string | null;
  orderSns?: string[] | null;
}

export interface OrdersResetGsheetFlagsResultDto {
  resetCount: number;
}

export interface OrdersSyncPickupAlertsResultDto {
  pushed: number;
  pulledApplied: number;
  keptLocal: number;
  activeCount: number;
  error: string | null;
}

// ===== Stage 4 Marketing Contracts (v0.8.0, camelCase) =====

export type MktProgramKind = 'km' | 'combo' | 'flash';
export type MktLoaiNumber = 0 | 1 | 2; // 0 = km, 1 = combo, 2 = flash

export interface MktGlobalSettingsDto {
  parallelCount: number;
  restMinSeconds: number;
  restMaxSeconds: number;
  autoScheduleEnabled: boolean;
  autoScheduleProfileIds?: number[];
}

export interface MktConfigDto {
  profileId: number;
  tuDong: boolean;
  soNgay: number;
  phanTram: number;
  gioBatDau: string;
  gioKetThuc: string;
  lanChayCuoi: string | null;
  lanThuTuDong: string | null;
  cfgUpdatedAt: string | null;
  comboBat: boolean;
  comboGioBatDau: string;
  comboGioKetThuc: string;
  comboLoai: number;
  comboMuaSl: number;
  comboGiam: number;
  comboGioiHan: number;
  comboLanChayCuoi: string | null;
  comboLanThuTuDong: string | null;
  flashBat: boolean;
  flashLanChayCuoi: string | null;
  flashLanThuTuDong: string | null;
  flashPhanTramGiam: number;
  flashSoLuongThamGia: number;
  flashCheDo: number;
  chonKm: boolean;
  chonCombo: boolean;
  chonFlash: boolean;
  autoAttemptDay: string | null;
  autoAttemptsKm: number;
  autoAttemptsCombo: number;
  autoAttemptsFlash: number;
}

export interface MktSaveConfigInput {
  profileId: number;
  tuDong?: boolean | null;
  soNgay?: number | null;
  phanTram?: number | null;
  gioBatDau?: string | null;
  gioKetThuc?: string | null;
  comboBat?: boolean | null;
  comboGioBatDau?: string | null;
  comboGioKetThuc?: string | null;
  comboLoai?: number | null;
  comboMuaSl?: number | null;
  comboGiam?: number | null;
  comboGioiHan?: number | null;
  flashBat?: boolean | null;
  flashPhanTramGiam?: number | null;
  flashSoLuongThamGia?: number | null;
  flashCheDo?: number | null;
  chonKm?: boolean | null;
  chonCombo?: boolean | null;
  chonFlash?: boolean | null;
  nowLocal?: string | null;
}

export interface MktSaveConfigResponseDto {
  config: MktConfigDto;
  changed: boolean;
  cfgUpdatedAtBumped: boolean;
}

export interface MktProfileSummaryDto {
  profileId: number;
  name: string;
  lane: string;
  loginType: string;
  subaccountUser: string | null;
  proxyUrl: string | null;
  notes: string | null;
  partitionKey: string;
  shopCount: number;
  config: MktConfigDto;
  createdAt: string;
  updatedAt: string;
}

export interface MktImportProfilesResultDto {
  importedCount: number;
  skippedCount: number;
  profiles: MktProfileSummaryDto[];
}

export interface MktShopProgramCellDto {
  status: string;
  soSanPham: number;
  soKhungDaTao: number;
  soTaiChe: number;
  daTao: boolean;
  boQua: string | null;
  ngayMaiKhongDo: boolean;
  loi: string | null;
  canhBao: string[];
  updatedAt: string;
}

export interface MktShopDayRowDto {
  shopKey: string;
  shopName: string;
  shopLogin: string;
  shopId: number | null;
  km: MktShopProgramCellDto | null;
  combo: MktShopProgramCellDto | null;
  flash: MktShopProgramCellDto | null;
}

export interface MktShopResultsByDayResponseDto {
  profileId: number;
  dayKey: string;
  rows: MktShopDayRowDto[];
}

export interface MktShopInputDto {
  rowKey?: string | null;
  shopId?: number | null;
  shopName?: string | null;
  shopLogin?: string | null;
}

export interface MktPlanShopItemDto {
  shopKey: string;
  shopName: string;
  shopLogin: string;
  shopId: number | null;
  rowKey: string;
  thamSo: Record<string, unknown>;
}

export interface MktProgramPlanDto {
  ok: boolean;
  error: string | null;
  profileId: number;
  loai: MktLoaiNumber;
  loaiName: string;
  dayKey: string;
  ngayDichFlash: string | null;
  hanChotIso: string | null;
  moTa: string;
  totalShops: number;
  skippedDoneCount: number;
  skippedDoneShopKeys: string[];
  flashSoShopTungThay: number;
  shops: MktPlanShopItemDto[];
}

export interface MktDueScheduleItemDto {
  profileId: number;
  profileName: string;
  subaccountUser: string | null;
  loai: MktLoaiNumber;
  loaiName: string;
  attemptsToday: number;
  dailyCap: number;
  claimed: boolean;
  hanChotIso: string | null;
  moTa: string;
  plan: MktProgramPlanDto | null;
}

export interface MktCheckDueSchedulesResponseDto {
  autoScheduleEnabled: boolean;
  machineCode: string;
  nowLocal: string;
  items: MktDueScheduleItemDto[];
}

export interface MktSyncHubResultDto {
  ok: boolean;
  skipped: boolean;
  pulled: number;
  created?: number;
  merged: number;
  pushed: number;
  error: string | null;
  warnings: string[];
}

export interface MktRunInput {
  profileIds: number[];
  programs: MktProgramKind[];
  programsByProfile?: Record<number, MktProgramKind[]>;
  manual: boolean;
  diagnosticMode?: MktProgramKind | null;
  customTenKm?: string | null;
  customTenCombo?: string | null;
  customNgayBatDau?: string | null;
}

export interface MktRunStatusDto {
  running: boolean;
  runId: string | null;
  manual: boolean;
  currentProfileId: number | null;
  currentProfileName: string | null;
  currentProgram: MktProgramKind | null;
  currentShop: string | null;
  currentShopIndex: number;
  totalShops: number;
  completedShops: number;
  skippedShops: number;
  failedShops: number;
  captcha: boolean;
  phaseText: string;
  summaryText: string;
  ok: boolean;
  message: string;
}

export interface MktBuildProgramPlanInput {
  profileId: number;
  loai: MktLoaiNumber;
  nowLocal?: string | null;
  shops?: MktShopInputDto[] | null;
  customTenKm?: string | null;
  customTenCombo?: string | null;
  customNgayBatDau?: string | null;
}

export interface MktRecordShopResultInput {
  profileId: number;
  loai: MktLoaiNumber;
  shopKey: string;
  dayKey?: string | null;
  ngayDich?: string | null;
  shopName?: string | null;
  shopLogin?: string | null;
  status?: string | null;
  soSanPham?: number;
  soKhungDaTao?: number;
  soTaiChe?: number;
  daTao?: boolean;
  boQua?: string | null;
  ngayMaiKhongDo?: boolean;
  captcha?: boolean;
  loi?: string | null;
  canhBao?: string[];
}

export interface MktRecordShopResultResponseDto {
  ok: boolean;
  dayKey: string;
  shopKey: string;
  loai: MktLoaiNumber;
  status: string;
  markedDone: boolean;
}

export interface MktUpdateFlashSkuProgressInput {
  profileId: number;
  shopKey: string;
  itemIdsDaChay?: string[];
  skuDaResetChuKy?: boolean;
}

export interface MktUpdateFlashSkuProgressResponseDto {
  ok: boolean;
  profileId: number;
  shopKey: string;
  daChayItemIds: string[];
}

export interface MktFinalizeShopItemDto {
  shopKey: string;
  shopName?: string;
  shopLogin?: string;
  daTao?: boolean;
  soSanPham?: number;
  boQua?: string | null;
  loi?: string | null;
  canhBao?: string[];
  captcha?: boolean;
  ngayMaiKhongDo?: boolean;
  soKhungDaTao?: number;
  soTaiChe?: number;
  itemIdsDaChay?: string[];
  skuDaResetChuKy?: boolean;
}

export interface MktFinalizeProgramRunInput {
  profileId: number;
  loai: MktLoaiNumber;
  shops?: MktFinalizeShopItemDto[];
  captcha?: boolean;
  loi?: string | null;
  hetKhung?: boolean;
  soShopChuaChay?: number;
  tranThuDaCham?: number;
  mocBatDauDaTroiQua?: string | null;
  ngayMaiKhongDo?: boolean;
  hanChotDaCham?: string | null;
  nhuongChoCheckDon?: boolean;
  ngayDich?: string | null;
  soShopTungThay?: number | null;
  nowLocal?: string | null;
  isAutoRun?: boolean;
}

export interface MktFinalizeProgramRunResponseDto {
  ok: boolean;
  milestoneRecorded: boolean;
  progressCleared: boolean;
  doneCount: number;
  seenCount: number;
  ngayDich: string | null;
  lanChayCuoi: string | null;
}

export interface MktResetProgressInput {
  profileId: number;
  loai?: MktLoaiNumber | null;
  ngayDich?: string | null;
  resetFlashSku?: boolean;
  shopKey?: string | null;
}

export interface MktResetProgressResponseDto {
  ok: boolean;
  deletedRows: number;
}

export interface MktCheckDueSchedulesInput {
  nowLocal?: string | null;
  claimAttempt?: boolean | null;
  includePlan?: boolean | null;
  maxItems?: number | null;
  onePerProfile?: boolean;
  includeProfileIds?: number[];
  excludeProfileIds?: number[];
}

export interface MktClaimAutoAttemptInput {
  profileId: number;
  loai: MktLoaiNumber;
  touchCooldownOnly?: boolean;
}

export interface MktClaimAutoAttemptResponseDto {
  claimed: boolean;
  attemptsToday: number;
  cooldownUpdated: boolean;
}

export interface MktListShopResultsByDayInput {
  profileId: number;
  dayKey?: string | null;
}

// Stage 5 Harvest DTOs (v1.0.0)
export interface HarvestSheetRangeDto {
  fromRow: number;
  toRow: number;
}

export interface HarvestSettingsDto {
  workbookPath: string;
  maxAgeDays: number;
  rowsPerAccount: number;
  restMinSeconds: number;
  restMaxSeconds: number;
  uncheckedSheetKeys: string[];
  sheetRanges: Record<string, HarvestSheetRangeDto>;
  autoSaveMedia: boolean;
  pushSourceImagesToHub: boolean;
  localImagesDir: string;
  localVideosDir: string;
  parallelCount?: number;
}

export interface HarvestSheetSummaryDto {
  sheetKey: string;
  sheet: string;
  fromRow: number;
  toRow: number;
  totalDataRows: number;
  doneRows: number;
  todoRows: number;
  skippedRows: number;
  linkColumnName: string;
  warning: string | null;
  checked: boolean;
}

export interface HarvestScanWorkbookInput {
  workbookPath?: string | null;
  maxAgeDays?: number | null;
}

export interface HarvestScanWorkbookResultDto {
  workbookPath: string;
  sheets: HarvestSheetSummaryDto[];
  hubWarning: string | null;
  warnings: string[];
}

export interface HarvestTodoRowDto {
  sheetKey: string;
  sheet: string;
  rowNumber: number;
  excelRowNumber: number;
  link: string;
  itemKey: string | null;
  expectedItemId: number | null;
  expectedShopId: number | null;
}

export interface HarvestPlanRunInput {
  workbookPath?: string | null;
  maxAgeDays?: number | null;
  sheetKeys?: string[] | null;
  runId?: string | null;
}

export interface HarvestPlanRunResultDto {
  runId: string;
  workbookPath: string;
  maxAgeDays: number;
  hubWarning: string | null;
  totalTodo: number;
  todoRows: HarvestTodoRowDto[];
  sheets: HarvestSheetSummaryDto[];
}

export interface HarvestMediaFetchTaskDto {
  itemId: number;
  imageId: string;
  baseName: string;
  kind: string;
  url: string;
  needLocalSave: boolean;
  needHubUpload: boolean;
  durationSec?: number | null;
}

export interface HarvestDownloadVideoInput {
  itemId: number;
  videoUrl: string;
  shopeeVideoId?: string | null;
  durationSec?: number | null;
  force?: boolean | null;
}

export interface HarvestDownloadVideoResultDto {
  ok: boolean;
  savedLocal: boolean;
  skippedLocal: boolean;
  localPath: string | null;
  bytes: number;
  error: string | null;
}

export interface OrdersStatisticBreakdownDto {
  label: string;
  orderCount: number;
  value: number;
  percentage: number;
}

export interface OrdersShopStatisticRowDto {
  shop: string;
  orderCount: number;
  itemCount: number;
  revenue: number;
  average: number;
  trackingRate: number;
}

export interface OrdersDashboardStatsInput {
  fromDate: string;
  toDate: string;
  shopLogin?: string | null;
  preferHub?: boolean | null;
}

export interface OrdersDashboardStatsDto {
  valid: boolean;
  hasData: boolean;
  sourceKind: string;
  sourceText: string;
  sourceTooltip: string | null;
  scopeText: string;
  emptyMessage: string;
  totalOrders: number;
  totalItems: number;
  needsAction: number;
  delivered: number;
  cancelled: number;
  activeOrders: number;
  revenue: number;
  averageOrder: number;
  withTracking: number;
  withFinalAmount: number;
  lastSyncedUtc: string | null;
  statusRows: OrdersStatisticBreakdownDto[];
  shopRows: OrdersShopStatisticRowDto[];
  carrierRows: OrdersStatisticBreakdownDto[];
  paymentRows: OrdersStatisticBreakdownDto[];
  shopOptions: string[];
}

export interface OrdersAutoLoopSettingsDto {
  enabled: boolean;
  intervalMinutes: number;
  profileIds: number[];
  autoPushDirectory: boolean;
  enableHubCommands: boolean;
  parallelCount?: number;
}

export interface OrdersSyncDirectoryInput {
  pullFromHub?: boolean | null;
  pushToHub?: boolean | null;
}

export interface OrdersSyncDirectoryResultDto {
  ok: boolean;
  pulled: number;
  createdProfiles: number;
  upsertedShops: number;
  pushedAccounts: number;
  error: string | null;
}

export interface OrdersAutoLoopStatusDto {
  enabled: boolean;
  running: boolean;
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastCommandText: string | null;
  lastError: string | null;
}

export interface OrdersHubCommandDto {
  id: string;
  login: string;
  action: string;
  ordersProfileId: number | null;
  marketingProfileId: number | null;
}

export interface OrdersPollHubHeartbeatResultDto {
  ok: boolean;
  skipped: boolean;
  updateRequestedAt: string | null;
  commands: OrdersHubCommandDto[];
  error: string | null;
}

export interface OrdersAckHubCommandInput {
  id: string;
  status: 'done' | 'failed';
  error?: string | null;
}

export interface PmAutoDeleteWorkerStatusDto {
  enabled: boolean;
  running: boolean;
  lastCheckAt: string | null;
  lastSummary: string | null;
  processedCount: number;
}

export interface HarvestSaveItemInput {
  accountId?: string | null;
  sheet?: string | null;
  rowNumber: number;
  sourceLink?: string | null;
  url?: string | null;
  rawJson: string;
  harvestedAtMs?: number | null;
  recordDone?: boolean | null;
  source?: string | null;
}

export interface HarvestSaveItemResultDto {
  ok: boolean;
  rejected: boolean;
  reason: string | null;
  itemId: number;
  shopId: number;
  name: string | null;
  mediaTasks: HarvestMediaFetchTaskDto[];
  queuedOutbox: boolean;
}

export interface HarvestRecordFailureInput {
  link?: string | null;
  reason?: string | null;
  runId?: string | null;
  itemId?: number | null;
  shopId?: number | null;
}

export interface HarvestRecordFailureResultDto {
  recorded: boolean;
  keys: string[];
}

export interface HarvestSaveFetchedMediaInput {
  itemId: number;
  imageId?: string | null;
  baseName?: string | null;
  kind?: string | null;
  dataBase64: string;
  saveLocal?: boolean | null;
  uploadHub?: boolean | null;
  force?: boolean | null;
  sourceUrl?: string | null;
  shopeeVideoId?: string | null;
  durationSec?: number | null;
}

export interface HarvestSaveFetchedMediaResultDto {
  ok: boolean;
  savedLocal: boolean;
  skippedLocal: boolean;
  localPath: string | null;
  uploadedHub: boolean;
  hubExisted: boolean;
  error: string | null;
}

export interface HarvestGetStatsInput {
  accountId?: string | null;
  sheet?: string | null;
}

export interface HarvestStatsDto {
  pending: number;
  failed: number;
  pushedTotal: number;
  appliedTotal: number;
  localImagesSaved: number;
  localVideosSaved: number;
  hubImagesUploaded: number;
  lastError: string | null;
  hubRows: number | null;
  hubProducts: number | null;
  hubStatsError: string | null;
}

export interface HarvestFlushOutboxResultDto {
  drained: boolean;
  pending: number;
  failed: number;
  lastError: string | null;
}

export interface HarvestRequeueFailedResultDto {
  requeued: number;
}

export interface HarvestSwitchErrorAccountInput {
  accountId: number;
  reason?: string;
  currentUrl?: string | null;
}

export interface HarvestSwitchErrorAccountResultDto {
  ok: boolean;
  switchedAccountId: number;
  nextAccountId?: number | null;
  nextAccountName?: string | null;
  message: string;
}

export interface HarvestResetSheetsInput {
  workbookPath?: string | null;
  sheetKeys?: string[] | null;
}

export interface HarvestResetSheetsResultDto {
  clearedDone: number;
  clearedFailed: number;
  totalKeys: number;
}

export type HarvestProxyRegion = 'random' | 'bac' | 'trung' | 'nam';
export type HarvestProxyType = 'http' | 'socks5';
export type HarvestAccountFilter = 'usable' | 'errored' | 'all';

export interface HarvestBuyerAccountDto {
  id: number;
  label: string;
  shopeeAccountLogin: string;
  username: string;
  displayName: string;
  hasPassword: boolean;
  hasSpcF: boolean;
  openWithShopeeAccount: boolean;
  kiotProxyKey: string;
  region: HarvestProxyRegion;
  proxyType: HarvestProxyType;
  manualProxy: string;
  requireProxy: boolean;
  ownProxySummary: string;
  effectiveProxySummary: string;
  disabled: boolean;
  lastError: string | null;
  captchaUrl: string | null;
  lastUsedTick: number;
  partitionKey: string;
  createdAt: string;
  updatedAt: string;
}

export interface HarvestSaveBuyerAccountInput {
  id?: number | null;
  label?: string | null;
  shopeeAccountLogin: string;
  openWithShopeeAccount?: boolean;
  kiotProxyKey?: string | null;
  region?: HarvestProxyRegion | null;
  proxyType?: HarvestProxyType | null;
  manualProxy?: string | null;
  requireProxy?: boolean;
  disabled?: boolean;
}

export interface HarvestBulkImportAccountsInput {
  loginsText: string;
  proxiesText?: string | null;
  region?: HarvestProxyRegion | null;
  proxyType?: HarvestProxyType | null;
}

export interface HarvestBulkImportAccountsResultDto {
  addedAccounts: number;
  updatedAccounts: number;
  assignedProxies: number;
  invalidLines: string[];
  message: string;
}

export interface HarvestProxyPoolConfigDto {
  entries: string[];
  rawText: string;
  region: HarvestProxyRegion;
  proxyType: HarvestProxyType;
  overrideAccountProxy: boolean;
  kiotCount: number;
  staticCount: number;
  warnings: string[];
}

export interface HarvestSaveProxyPoolInput {
  rawText: string;
  region: HarvestProxyRegion;
  proxyType: HarvestProxyType;
  overrideAccountProxy: boolean;
}

export interface HarvestSaveProxyPoolResultDto {
  ok: boolean;
  config: HarvestProxyPoolConfigDto;
  errors: string[];
  message: string;
}

export interface HarvestTestProxiesInput {
  rawText?: string | null;
  region?: HarvestProxyRegion | null;
  proxyType?: HarvestProxyType | null;
}

export interface HarvestProxyTestLineDto {
  lineNumber: number;
  kind: 'kiot' | 'static';
  maskedLabel: string;
  ok: boolean;
  ip: string | null;
  ttlSeconds: number | null;
  message: string;
}

export interface HarvestTestProxiesResultDto {
  ok: boolean;
  results: HarvestProxyTestLineDto[];
  errors: string[];
  summaryText: string;
}

export interface HarvestResolveAccountProxyInput {
  accountId: number;
  preferFresh?: boolean;
  avoidProxyUrl?: string | null;
}

export interface HarvestResolveAccountProxyResultDto {
  ok: boolean;
  source: 'kiot' | 'manual' | 'direct' | 'blocked';
  proxyUrl: string | null;
  maskedProxy: string;
  realIp: string | null;
  ttlSeconds: number | null;
  isKeyFatal: boolean;
  error: string | null;
}

export interface HarvestAcquireCheckProxyInput {
  rawLines: string[];
  region?: HarvestProxyRegion | null;
  proxyType?: HarvestProxyType | null;
}

export interface HarvestAcquireCheckProxyResultDto {
  ok: boolean;
  source: 'kiot' | 'static' | 'none' | 'error';
  proxyUrl: string | null;
  maskedProxy: string;
  ip: string | null;
  cooldownWaitMs: number;
  isKeyFatal: boolean;
  error: string | null;
}

export interface HarvestMarkAccountStateInput {
  accountId: number;
  disabled?: boolean | null;
  lastError?: string | null;
  clearLastError?: boolean;
  captchaUrl?: string | null;
  clearCaptchaUrl?: boolean;
  touchLastUsed?: boolean;
}

export interface HarvestAccountsBundleDto {
  accounts: HarvestBuyerAccountDto[];
  proxyPool: HarvestProxyPoolConfigDto;
  legacyAvailable: boolean;
  legacySourceSummary: string | null;
}

export interface HarvestImportLegacyResultDto {
  ok: boolean;
  importedAccounts: number;
  updatedAccounts: number;
  importedPoolProxies: number;
  importedSessions?: number;
  message: string;
}

export interface HarvestLegacyCookieDto {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: string;
  expirationDate: number | null;
}

export interface HarvestLegacyAccountCookiesDto {
  accountId: number;
  legacyId: string;
  cookies: HarvestLegacyCookieDto[];
}

export interface HarvestReadLegacyProfileCookiesInput {
  accountIds?: number[];
}

export interface HarvestReadLegacyProfileCookiesResultDto {
  accounts: HarvestLegacyAccountCookiesDto[];
}

export interface HarvestCheckSettingsDto {
  accountsText: string;
  proxyListText: string;
  lanes: number;
  holdSeconds: number;
}

export interface HarvestCheckOkRowDto {
  id: number;
  loginLine: string;
  username: string;
  partitionKey: string;
  checkedAt: string;
  statusText: string;
}

export interface HarvestRecordCheckOkInput {
  loginLine: string;
  username: string;
  partitionKey: string;
  statusText?: string | null;
}

export interface HarvestPromoteCheckOkItemDto {
  checkOkId: number;
  partitionKeyFrom: string;
  buyerAccount: HarvestBuyerAccountDto;
}

export interface HarvestCheckRunInput {
  accountsText: string;
  proxyListText: string;
  lanes: number;
  holdSeconds?: number;
  region?: HarvestProxyRegion;
  proxyType?: HarvestProxyType;
}

export interface HarvestCheckRunStatusDto {
  running: boolean;
  runId: string | null;
  lanes: number;
  processed: number;
  total: number;
  okCount: number;
  wrongPasswordCount: number;
  needsManualCount: number;
  errorCount: number;
  remainingAccountsText: string;
  phaseText: string;
  message: string;
  ok: boolean;
}

export interface HarvestSaveCheckedOkResultDto {
  added: number;
  updated: number;
  copiedCookieAccounts: number;
  missingSessionCount: number;
  message: string;
}

export interface HarvestRunInput {
  accountIds?: number[] | null;
  profileIds?: number[];
  sheetKeys?: string[];
  workbookPath?: string | null;
  maxAgeDays?: number | null;
  parallelCount?: number;
}

export interface HarvestSheetProgressDto {
  sheetKey: string;
  sheet: string;
  total: number;
  done: number;
  todo: number;
  skipped: number;
  runDone: number;
  runTotal: number;
  runFailed: number;
}

export interface HarvestRunStatusDto {
  running: boolean;
  runId: string | null;
  currentProfileId: number | null;
  currentProfileName: string | null;
  currentAccountId?: number | null;
  currentAccountName?: string | null;
  currentProxyMasked?: string | null;
  activeAccountCount?: number;
  parallelCount?: number;
  quarantinedAccountIds?: number[];
  failedAccountIds?: number[];
  currentSheet: string | null;
  currentRow: number | null;
  currentUrl: string | null;
  processed: number;
  saved: number;
  rejected: number;
  failed: number;
  totalTodo: number;
  loginRequiredProfileIds: number[];
  blockedByVerify: boolean;
  phaseText: string;
  summaryText: string;
  ok: boolean;
  message: string;
  hubWarning: string | null;
  sheetProgress: HarvestSheetProgressDto[];
}

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: unknown;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse<T = unknown> {
  jsonrpc: '2.0';
  id: number | null;
  result?: T;
  error?: JsonRpcErrorObject;
}

export const DEFAULT_UPDATER_GITHUB_REPO = 'muinx2022/new-shopee-tools';

export type AppUpdaterStage =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'installing'
  | 'up-to-date'
  | 'unsupported'
  | 'error';

export interface AppUpdateStatusDto {
  stage: AppUpdaterStage;
  isPackaged: boolean;
  currentVersion: string;
  latestVersion: string | null;
  releaseNotes: string | null;
  releaseDate: string | null;
  downloadPercent: number | null;
  transferredBytes: number;
  totalBytes: number;
  downloadedFilePath: string | null;
  githubRepo: string;
  autoCheck: boolean;
  autoDownload: boolean;
  lastCheckedAt: string | null;
  error: string | null;
}

export interface AppUpdateConfigDto {
  githubRepo: string;
  autoCheck: boolean;
  autoDownload: boolean;
}

export interface SaveAppUpdateConfigInput {
  githubRepo?: string;
  autoCheck?: boolean;
  autoDownload?: boolean;
}

export interface ShopeeShellApi {
  sidecar: {
    ping: () => Promise<SidecarPingResultDto>;
    getStatus: () => Promise<{ connected: boolean; lastError: string | null; info: SidecarPingResultDto | null }>;
  };
  updater: {
    getStatus: () => Promise<AppUpdateStatusDto>;
    getConfig: () => Promise<AppUpdateConfigDto>;
    saveConfig: (input: SaveAppUpdateConfigInput) => Promise<AppUpdateConfigDto>;
    checkForUpdates: (opts?: { manual?: boolean }) => Promise<AppUpdateStatusDto>;
    downloadUpdate: () => Promise<AppUpdateStatusDto>;
    installAndRestart: () => Promise<{ ok: boolean; error: string | null }>;
  };
  profiles: {
    list: () => Promise<BrowserProfileDto[]>;
    save: (input: SaveProfileInput) => Promise<BrowserProfileDto>;
    delete: (id: number) => Promise<{ deleted: boolean }>;
    getSessionInfo: (profileId: number) => Promise<ProfileSessionInfoDto>;
    clearCookies: (profileId: number, lane?: ProfileLane) => Promise<ClearProfileCookiesResultDto>;
  };
  shops: {
    list: (profileId?: number) => Promise<DiscoveredShopDto[]>;
    getLatestSnapshot: (shopId: number, sampleLimit?: number) => Promise<SyncLatestSnapshotResultDto>;
    addManual: (input: AddManualShopInput) => Promise<DiscoveredShopDto>;
    delete: (profileId: number, discoveredShopId: number) => Promise<{ deleted: boolean }>;
    forgetPinned: (profileId: number) => Promise<{ deletedCount: number }>;
  };
  productMan: {
    publishDrafts: (
      profileId: number,
      rowKeys: string[],
      options?: {
        pushToHub?: boolean;
        syncAfter?: boolean;
        delayMs?: number;
        profileJobs?: PmProfileRowKeysJobInput[];
      }
    ) => Promise<DraftActionResultDto>;
    deleteDrafts: (
      profileId: number,
      rowKeys: string[],
      options?: {
        pushToHub?: boolean;
        syncAfter?: boolean;
        delayMs?: number;
        profileJobs?: PmProfileRowKeysJobInput[];
      }
    ) => Promise<DraftActionResultDto>;
    listHubShops: () => Promise<HubSellerShopInfoDto[]>;
    listHubProducts: (shopId: number) => Promise<HubSellerShopProductDto[]>;
    listOrdersShops: () => Promise<OrdersShopDto[]>;
    setOrdersShop: (
      shopId: number,
      ordersShopId: number | null
    ) => Promise<{ shopId: number; ordersShopId: number | null }>;
    getSales: (
      shopId: number,
      days?: number | null,
      shopName?: string | null
    ) => Promise<SellerShopSalesEvaluationDto>;
    createDeleteRequest: (input: CreateDeleteRequestInput) => Promise<DeleteRequestInfoDto>;
    getDeleteCurrent: (shopId: number) => Promise<DeleteRequestInfoDto | null>;
    cancelDeleteRequest: (shopId: number, requestId: number) => Promise<DeleteRequestInfoDto>;
    listPendingDeleteRequests: () => Promise<DeleteRequestInfoDto[]>;
    runDeleteLive: (
      profileId: number,
      rowKey: string,
      shopId: number,
      options?: { typedCount?: string; syncAfter?: boolean; pushToHub?: boolean }
    ) => Promise<DeleteLiveRunResultDto>;
    reconfirmDeleteLive: (
      profileId: number,
      rowKey: string,
      shopId: number
    ) => Promise<DeleteLiveRunResultDto>;
    exportGridXlsx: (input: ExportGridXlsxRequestDto) => Promise<ExportGridXlsxResultDto>;
    getExportConfig: () => Promise<PmExportConfigBundleDto>;
    saveExportSettings: (
      input: PmExportSettingsDto
    ) => Promise<{ saved: boolean; settings: PmExportSettingsDto }>;
    saveShopExportConfig: (
      input: PmSaveShopExportConfigInput
    ) => Promise<{ saved: boolean; shop: PmExportShopDto }>;
    resetExcelExported: () => Promise<{ reset: boolean }>;
    importLegacyConfig: () => Promise<PmImportLegacyResultDto>;
    listWorkbookSheets: (workbookPath: string) => Promise<string[]>;
    describeTemplates: (paths: string[]) => Promise<PmTemplateInfoDto[]>;
    previewExistingOnShopee: (input: PmStartExportInput) => Promise<PmExistingPreviewDto>;
    startExport: (input: PmStartExportInput) => Promise<{ started: boolean; jobId: string }>;
    getExportStatus: () => Promise<PmExportJobStatusDto>;
    cancelExport: () => Promise<{ cancelled: boolean }>;
    retryFailedImages: (discoveredShopId: number) => Promise<{ count: number; message: string }>;
    listBatches: () => Promise<PmExportBatchDto[]>;
    clearBatch: (batchId: string) => Promise<PmBatchClearResultDto>;
    clearAllBatches: () => Promise<{
      totalBatches: number;
      okBatches: number;
      errorBatches: number;
      deleted: number;
      failed: number;
      message: string;
    }>;
    previewUnblockBatch: (batchId: string) => Promise<PmUnblockPreviewDto>;
    unblockBatch: (batchId: string) => Promise<{ deletedSkus: number; message: string }>;
    getHubStorage: () => Promise<PmHubStorageStatsDto>;
    deleteAllSourceImages: (confirmWord: string) => Promise<{
      deleted: number;
      remaining: number;
      freedBytes: number;
      markedBatches: number;
      message: string;
    }>;
    pickWorkbook: (defaultPath?: string) => Promise<string | null>;
    pickTemplates: (defaultPath?: string) => Promise<string[]>;
    pickSizeChart: (defaultPath?: string) => Promise<string | null>;
    pickExportFolder: (defaultPath?: string) => Promise<string | null>;
    openFolder: (folderPath: string) => Promise<{ ok: boolean; error?: string }>;
    startAutoUpload: (input: PmAutoUploadRunInput) => Promise<PmAutoUploadRunStatusDto>;
    getAutoUploadStatus: () => Promise<PmAutoUploadRunStatusDto>;
    stopAutoUpload: () => Promise<void>;
    inspectVideoSource: (sourcePath: string, sheetName?: string | null) => Promise<PmVideoSourceInspectResultDto>;
    getVideoRound: (profileId: number) => Promise<PmVideoRoundShopDto[]>;
    resetVideoRound: (profileId: number) => Promise<{ cleared: number }>;
    startAttachVideo: (input: PmAttachVideoRunInput) => Promise<PmAttachVideoRunStatusDto>;
    getAttachVideoStatus: () => Promise<PmAttachVideoRunStatusDto>;
    stopAttachVideo: () => Promise<void>;
    scanLiveVideoFolder: (input: PmLiveVideoScanFolderInput) => Promise<PmLiveVideoScanFolderResultDto>;
    startLiveVideoUpload: (input: PmLiveVideoUploadRunInput) => Promise<PmLiveVideoUploadRunStatusDto>;
    getLiveVideoUploadStatus: () => Promise<PmLiveVideoUploadRunStatusDto>;
    stopLiveVideoUpload: () => Promise<void>;
    getLiveVideoUploadHistory: () => Promise<PmLiveVideoUploadHistorySnapshotDto>;
    clearLiveVideoUploadHistory: (
      input?: PmLiveVideoClearHistoryInput
    ) => Promise<PmLiveVideoClearHistoryResultDto>;
    getLiveVideoFailedHistory: () => Promise<PmLiveVideoFailedHistorySnapshotDto>;
    clearLiveVideoFailedHistory: (
      input?: PmLiveVideoClearHistoryInput
    ) => Promise<PmLiveVideoClearFailedResultDto>;
    pickVideoFolder: (defaultPath?: string) => Promise<string | null>;
    startPriceAuction: (input: PmPriceAuctionRunInput) => Promise<PmPriceAuctionRunStatusDto>;
    getPriceAuctionStatus: () => Promise<PmPriceAuctionRunStatusDto>;
    stopPriceAuction: () => Promise<void>;
    getAutoDeleteWorkerStatus: () => Promise<PmAutoDeleteWorkerStatusDto>;
    setAutoDeleteWorkerEnabled: (enabled: boolean) => Promise<PmAutoDeleteWorkerStatusDto>;
  };
  hub: {
    getConfig: () => Promise<HubConfigDto>;
    saveConfig: (input: SaveHubConfigInput) => Promise<{ saved: boolean; config: HubConfigDto }>;
    testConnection: () => Promise<HubTestResultDto>;
  };
  browser: {
    openSubaccount: (profileId: number, lane?: ProfileLane) => Promise<TabStateDto>;
    openPortalShop: (profileId: number, lane?: ProfileLane) => Promise<TabStateDto>;
    openUrl: (profileId: number, url: string, lane?: ProfileLane) => Promise<TabStateDto>;
    listTabs: () => Promise<{ tabs: TabStateDto[]; activeTabId: string | null }>;
    activateTab: (tabId: string) => Promise<void>;
    closeTab: (tabId: string) => Promise<void>;
    closeAllTabs: () => Promise<number>;
    navigate: (tabId: string, url: string) => Promise<void>;
    goBack: (tabId: string) => Promise<void>;
    goForward: (tabId: string) => Promise<void>;
    reload: (tabId: string) => Promise<void>;
    toggleDevTools: (tabId: string) => Promise<void>;
    setViewportBounds: (bounds: ViewportBounds) => Promise<void>;
    setOverlayVisible: (visible: boolean) => Promise<void>;
    getWindowState: () => Promise<BrowserWindowStateDto>;
    showWindow: () => Promise<BrowserWindowStateDto>;
    hideWindow: () => Promise<BrowserWindowStateDto>;
    stopAndClose: () => Promise<BrowserStopAndCloseResultDto>;
  };
  flows: {
    gotoSellerCentre: (profileId: number) => Promise<FlowActionResult>;
    readShopList: (profileId: number) => Promise<FlowActionResult>;
    openShop: (profileId: number, rowKey: string) => Promise<FlowActionResult>;
    syncSingleShop: (
      profileId: number,
      rowKey: string,
      options?: { pushToHub?: boolean; includeExtraLists?: boolean }
    ) => Promise<FlowActionResult>;
    syncSelectedShops: (
      profileId: number,
      rowKeys: string[],
      options?: {
        pushToHub?: boolean;
        includeExtraLists?: boolean;
        delayMs?: number;
        profileJobs?: PmProfileRowKeysJobInput[];
      }
    ) => Promise<FlowActionResult>;
    stopActiveFlow: (slot?: FlowSlot | 'all') => Promise<void>;
    getProgress: () => Promise<FlowProgressState>;
  };
  orders: {
    readShopList: (profileId: number) => Promise<FlowActionResult>;
    startCheck: (input: OrdersCheckRunInput) => Promise<FlowActionResult>;
    startMultiCheck: (input: OrdersMultiCheckRunInput) => Promise<FlowActionResult>;
    getCheckStatus: () => Promise<OrdersCheckRunStatusDto>;
    stopCheck: () => Promise<FlowActionResult>;
    listShopStates: (profileId?: number | null) => Promise<{ states: OrdersShopStateDto[] }>;
    query: (input?: OrdersQueryInput) => Promise<OrdersQueryResultDto>;
    getStats: (input?: OrdersStatsInput) => Promise<OrdersStatsDto>;
    listReturnCodes: (input?: OrdersListReturnCodesInput) => Promise<OrdersListReturnCodesResultDto>;
    pushPendingToHub: (input?: OrdersPushPendingInput) => Promise<OrdersPushPendingResultDto>;
    exportCsv: (input?: OrdersExportCsvRequestDto) => Promise<OrdersExportCsvUiResultDto>;
    getProfileSettings: (profileId: number) => Promise<OrdersProfileSettingsDto>;
    saveProfileSettings: (
      input: OrdersSaveProfileSettingsInput
    ) => Promise<OrdersSaveProfileSettingsResultDto>;
    pickInvoiceDir: (
      defaultPath?: string | null
    ) => Promise<{ canceled: boolean; dirPath: string | null }>;
    listPickupAlerts: (input?: OrdersListPickupAlertsInput) => Promise<OrdersListPickupAlertsResultDto>;
    dismissPickupAlert: (
      profileId: number,
      shopLogin: string
    ) => Promise<OrdersDismissPickupAlertResultDto>;
    redownloadSlip: (input: OrdersRedownloadSlipInput) => Promise<OrdersRedownloadSlipResultDto>;
    openSlipFile: (filePath: string) => Promise<{ ok: boolean; error: string | null }>;
    openInvoiceDir: (dirPath: string) => Promise<{ ok: boolean; error: string | null }>;
    getGsheetConfig: () => Promise<OrdersGsheetConfigDto>;
    saveGsheetConfig: (
      input: OrdersSaveGsheetConfigInput
    ) => Promise<OrdersSaveGsheetConfigResultDto>;
    pullGsheetConfigFromHub: () => Promise<OrdersPullGsheetConfigResultDto>;
    getNotifyConfig: () => Promise<OrdersNotifyConfigDto>;
    saveNotifyConfig: (input: OrdersSaveNotifyConfigInput) => Promise<OrdersSaveNotifyConfigResultDto>;
    testNotifyWebhook: (input: OrdersTestNotifyWebhookInput) => Promise<OrdersTestNotifyWebhookResultDto>;
    pushToGsheet: (input?: OrdersPushToGsheetInput) => Promise<OrdersGsheetPushResultDto>;
    resetGsheetFlags: (
      input?: OrdersResetGsheetFlagsInput
    ) => Promise<OrdersResetGsheetFlagsResultDto>;
    syncPickupAlerts: (profileId: number) => Promise<OrdersSyncPickupAlertsResultDto>;
    getDashboardStats: (input: OrdersDashboardStatsInput) => Promise<OrdersDashboardStatsDto>;
    getPreparedByDay: (input: OrdersPreparedByDayInput) => Promise<OrdersPreparedByDayResultDto>;
    getAutoLoopSettings: () => Promise<OrdersAutoLoopSettingsDto>;
    saveAutoLoopSettings: (
      input: OrdersAutoLoopSettingsDto
    ) => Promise<OrdersAutoLoopSettingsDto>;
    getAutoLoopStatus: () => Promise<OrdersAutoLoopStatusDto>;
    syncAccountsDirectory: (
      input?: OrdersSyncDirectoryInput
    ) => Promise<OrdersSyncDirectoryResultDto>;
  };
  marketing: {
    getSettings: () => Promise<MktGlobalSettingsDto>;
    saveSettings: (input: MktGlobalSettingsDto) => Promise<MktGlobalSettingsDto>;
    setAutoScheduleProfileIds: (profileIds: number[]) => Promise<MktGlobalSettingsDto>;
    listProfiles: () => Promise<MktProfileSummaryDto[]>;
    importProfiles: () => Promise<MktImportProfilesResultDto>;
    readShopList: (profileId: number) => Promise<FlowActionResult>;
    getConfig: (profileId: number) => Promise<MktConfigDto>;
    saveConfig: (input: MktSaveConfigInput) => Promise<MktConfigDto>;
    listShopResultsByDay: (input: MktListShopResultsByDayInput) => Promise<MktShopDayRowDto[]>;
    resetProgress: (input: MktResetProgressInput) => Promise<MktResetProgressResponseDto>;
    syncHubProfiles: () => Promise<MktSyncHubResultDto>;
    startRun: (input: MktRunInput) => Promise<MktRunStatusDto>;
    stopRun: () => Promise<FlowActionResult>;
    getRunStatus: () => Promise<MktRunStatusDto>;
  };
  harvest: {
    getSettings: () => Promise<HarvestSettingsDto>;
    saveSettings: (input: HarvestSettingsDto) => Promise<HarvestSettingsDto>;
    pickWorkbook: (defaultPath?: string) => Promise<string | null>;
    pickDirectory: (defaultPath?: string, title?: string) => Promise<string | null>;
    scanWorkbook: (input?: HarvestScanWorkbookInput) => Promise<HarvestScanWorkbookResultDto>;
    getStats: (input?: HarvestGetStatsInput) => Promise<HarvestStatsDto>;
    flushOutbox: (timeoutMs?: number) => Promise<HarvestFlushOutboxResultDto>;
    requeueFailed: () => Promise<HarvestRequeueFailedResultDto>;
    resetSheets: (input?: HarvestResetSheetsInput) => Promise<HarvestResetSheetsResultDto>;
    retrySkipped: (input?: HarvestResetSheetsInput) => Promise<HarvestResetSheetsResultDto>;
    startRun: (input: HarvestRunInput) => Promise<HarvestRunStatusDto>;
    stopRun: () => Promise<FlowActionResult>;
    getRunStatus: () => Promise<HarvestRunStatusDto>;
    switchErrorAccount: (input: HarvestSwitchErrorAccountInput) => Promise<HarvestSwitchErrorAccountResultDto>;
    getAccountsBundle: () => Promise<HarvestAccountsBundleDto>;
    saveAccount: (input: HarvestSaveBuyerAccountInput) => Promise<HarvestBuyerAccountDto>;
    deleteAccounts: (accountIds: number[]) => Promise<{ deleted: number }>;
    reenableAccounts: (accountIds: number[]) => Promise<{ updated: number }>;
    bulkImportAccounts: (input: HarvestBulkImportAccountsInput) => Promise<HarvestBulkImportAccountsResultDto>;
    importLegacyAccounts: (customFilePath?: string | null) => Promise<HarvestImportLegacyResultDto>;
    pickLegacyJsonFile: () => Promise<string | null>;
    saveProxyPool: (input: HarvestSaveProxyPoolInput) => Promise<HarvestSaveProxyPoolResultDto>;
    testProxies: (input?: HarvestTestProxiesInput) => Promise<HarvestTestProxiesResultDto>;
    openAccountBrowser: (input: { accountId: number; target?: 'login' | 'captcha' | 'home'; autoLogin?: boolean }) => Promise<FlowActionResult>;
    clearAccountCookies: (accountId: number) => Promise<{ clearedCookies: number; closedTabs: number }>;
    getAccountSessionStatuses: (accountIds?: number[]) => Promise<Record<number, { hasSessionCookie: boolean; cookieCount: number }>>;
    getCheckSettings: () => Promise<HarvestCheckSettingsDto>;
    saveCheckSettings: (input: HarvestCheckSettingsDto) => Promise<HarvestCheckSettingsDto>;
    listCheckOkAccounts: () => Promise<HarvestCheckOkRowDto[]>;
    deleteCheckOkAccounts: (ids: number[]) => Promise<{ deleted: number }>;
    saveCheckedOkToPool: (ids: number[]) => Promise<HarvestSaveCheckedOkResultDto>;
    startCheckAccounts: (input: HarvestCheckRunInput) => Promise<HarvestCheckRunStatusDto>;
    stopCheckAccounts: () => Promise<FlowActionResult>;
    getCheckAccountsStatus: () => Promise<HarvestCheckRunStatusDto>;
  };
  events: {
    onTabsChanged: (cb: (payload: { tabs: TabStateDto[]; activeTabId: string | null }) => void) => () => void;
    onBrowserWindowState: (cb: (state: BrowserWindowStateDto) => void) => () => void;
    onLog: (cb: (entry: FlowLogEntry) => void) => () => void;
    onProgress: (cb: (state: FlowProgressState) => void) => () => void;
    onShopsChanged: (cb: (profileId: number) => void) => () => void;
    onSidecarStatus: (cb: (status: { connected: boolean; lastError: string | null; info: SidecarPingResultDto | null }) => void) => () => void;
    onMktStatusChanged: (cb: (status: MktRunStatusDto) => void) => () => void;
    onMktSettingsChanged: (cb: (settings: MktGlobalSettingsDto) => void) => () => void;
    onMktLog: (cb: (entry: FlowLogEntry) => void) => () => void;
    onHarvestStatusChanged: (cb: (status: HarvestRunStatusDto) => void) => () => void;
    onHarvestLog: (cb: (entry: FlowLogEntry) => void) => () => void;
    onHarvestCheckStatusChanged: (cb: (status: HarvestCheckRunStatusDto) => void) => () => void;
    onHarvestCheckLog: (cb: (entry: FlowLogEntry) => void) => () => void;
    onOrdersAutoLoopStatus: (cb: (status: OrdersAutoLoopStatusDto) => void) => () => void;
    onPmAutoDeleteStatus: (cb: (status: PmAutoDeleteWorkerStatusDto) => void) => () => void;
    onUpdaterStatus: (cb: (status: AppUpdateStatusDto) => void) => () => void;
  };
}

declare global {
  interface Window {
    shopeeApp: ShopeeShellApi;
  }
}
