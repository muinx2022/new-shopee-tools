import type { PmExportSettingsDto, PmExportShopDto } from '@new-shopee-tools/shared-contracts';

const KB = 1024;
const MB = 1024 * 1024;
const GB = 1024 * 1024 * 1024;

export interface SheetMatchResult {
  sheet: string | null;
  isManual: boolean;
  missingInput: string | null;
}

/**
 * Trim whitespace and strip a matching pair of wrapping quotes ("..." or '...').
 */
export function sanitizeLocalFilePath(raw?: string | null): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed[0] === '"' && trimmed[trimmed.length - 1] === '"') ||
      (trimmed[0] === "'" && trimmed[trimmed.length - 1] === "'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Trim + normalize Unicode NFC + collapse whitespace runs into a single space,
 * mirroring BulkExportSheetMatcher.Normalize.
 */
export function normalizeSheetToken(value?: string | null): string {
  if (!value) return '';
  const trimmed = value.normalize('NFC').trim();
  return trimmed.length === 0 ? '' : trimmed.replace(/\s+/g, ' ');
}

/**
 * Exact case-insensitive normalized sheet match mirroring BulkExportSheetMatcher.MatchSheet.
 * Never performs substring matching. Respects manualSheet override first, then tries
 * shopName -> hubShopName -> shopLogin -> rowKey.
 */
export function matchBulkSheetForShop(
  sheetNames: string[],
  shop: Pick<PmExportShopDto, 'shopName' | 'shopLogin' | 'rowKey' | 'manualSheet'>,
  hubShopName?: string | null
): SheetMatchResult {
  const byNorm = new Map<string, string>();
  for (const name of sheetNames) {
    const norm = normalizeSheetToken(name).toLowerCase();
    if (norm.length > 0 && !byNorm.has(norm)) {
      byNorm.set(norm, name);
    }
  }

  const manualTrim = (shop.manualSheet ?? '').trim();
  if (manualTrim.length > 0) {
    const manualNorm = normalizeSheetToken(manualTrim).toLowerCase();
    const hit = byNorm.get(manualNorm) ?? null;
    return {
      sheet: hit,
      isManual: true,
      missingInput: hit ? null : manualTrim
    };
  }

  if (byNorm.size === 0) {
    return { sheet: null, isManual: false, missingInput: null };
  }

  const candidates = [shop.shopName, hubShopName, shop.shopLogin, shop.rowKey];
  for (const candidate of candidates) {
    const norm = normalizeSheetToken(candidate).toLowerCase();
    if (norm.length === 0) continue;
    const hit = byNorm.get(norm);
    if (hit) {
      return { sheet: hit, isManual: false, missingInput: null };
    }
  }

  return { sheet: null, isManual: false, missingInput: null };
}

export interface EffectiveSheetMatch {
  effectiveSheet: string | null;
  autoSheet: string | null;
  isManualOverride: boolean;
}

export function resolveEffectiveSheetMatch(
  sheetNames: string[],
  shop: Pick<PmExportShopDto, 'shopName' | 'shopLogin' | 'rowKey' | 'manualSheet'>,
  hubShopName?: string | null
): EffectiveSheetMatch {
  const autoSheet = matchBulkSheetForShop(
    sheetNames,
    { ...shop, manualSheet: '' },
    hubShopName
  ).sheet;
  const raw = matchBulkSheetForShop(sheetNames, shop, hubShopName);
  if (raw.isManual && raw.sheet) {
    const isManualOverride =
      !autoSheet ||
      normalizeSheetToken(raw.sheet).toLowerCase() !== normalizeSheetToken(autoSheet).toLowerCase();
    return { effectiveSheet: raw.sheet, autoSheet, isManualOverride };
  }
  return { effectiveSheet: autoSheet, autoSheet, isManualOverride: false };
}

export function computeManualSheetToSave(
  selectedValue: string,
  autoSheet: string | null
): string {
  const trimmed = selectedValue.trim();
  if (!trimmed) return '';
  if (
    autoSheet &&
    normalizeSheetToken(trimmed).toLowerCase() === normalizeSheetToken(autoSheet).toLowerCase()
  ) {
    return '';
  }
  return trimmed;
}

export function mergeImportedSettingsPreservingCurrent(
  imported: PmExportSettingsDto,
  current: PmExportSettingsDto
): PmExportSettingsDto {
  const importedCategory = (imported.autoUploadCategory ?? '').trim();
  const currentCategory = (current.autoUploadCategory ?? '').trim();
  const currentLocalVideoDir = (current.localVideoDirectory ?? '').trim();
  const currentVideoSourcePath = (current.videoSourcePath ?? '').trim();
  const currentVideoSourceSheet = (current.videoSourceSheet ?? '').trim();
  return {
    ...imported,
    sharedWorkbookPath: imported.sharedWorkbookPath.trim()
      ? imported.sharedWorkbookPath
      : current.sharedWorkbookPath,
    exportDirectory: imported.exportDirectory.trim()
      ? imported.exportDirectory
      : current.exportDirectory,
    sizeChartImagePath: imported.sizeChartImagePath.trim()
      ? imported.sizeChartImagePath
      : current.sizeChartImagePath,
    autoUploadCategory: importedCategory || currentCategory || undefined,
    localVideoDirectory: currentLocalVideoDir
      ? current.localVideoDirectory
      : (imported.localVideoDirectory ?? ''),
    videoSourcePath: currentVideoSourcePath
      ? current.videoSourcePath
      : (imported.videoSourcePath ?? ''),
    videoSourceSheet: currentVideoSourceSheet
      ? current.videoSourceSheet
      : (imported.videoSourceSheet ?? '')
  };
}

export function areExportSettingsEqual(
  a: PmExportSettingsDto,
  b: PmExportSettingsDto
): boolean {
  if (
    a.sizeChartImagePath !== b.sizeChartImagePath ||
    a.exportDirectory !== b.exportDirectory ||
    a.skipMissingHubImages !== b.skipMissingHubImages ||
    a.sharedWorkbookPath !== b.sharedWorkbookPath ||
    a.sharedSheetMode !== b.sharedSheetMode ||
    a.sharedSheet !== b.sharedSheet ||
    a.sharedFromRow !== b.sharedFromRow ||
    a.sharedToRow !== b.sharedToRow ||
    a.dropOutOfStock !== b.dropOutOfStock ||
    a.allowDuplicateLinks !== b.allowDuplicateLinks ||
    (a.autoUploadCategory ?? '') !== (b.autoUploadCategory ?? '') ||
    (a.localVideoDirectory ?? '') !== (b.localVideoDirectory ?? '') ||
    (a.videoSourcePath ?? '') !== (b.videoSourcePath ?? '') ||
    (a.videoSourceSheet ?? '') !== (b.videoSourceSheet ?? '')
  ) {
    return false;
  }
  if (a.sharedTemplatePaths.length !== b.sharedTemplatePaths.length) return false;
  for (let i = 0; i < a.sharedTemplatePaths.length; i++) {
    if (a.sharedTemplatePaths[i] !== b.sharedTemplatePaths[i]) return false;
  }
  return true;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '?';
  if (bytes >= GB) return `${(bytes / GB).toFixed(2)} GB`;
  if (bytes >= MB) return `${(bytes / MB).toFixed(1)} MB`;
  return `${(bytes / KB).toFixed(0)} KB`;
}

export function filterExportShopsForProfile(
  allShops: readonly PmExportShopDto[],
  profileId: number | null | undefined
): PmExportShopDto[] {
  return profileId ? allShops.filter((s) => s.profileId === profileId) : [];
}

export function resolveProfileActiveShopId(
  profileShops: readonly PmExportShopDto[],
  currentActiveShopId: number | null
): number | null {
  if (
    currentActiveShopId !== null &&
    profileShops.some((s) => s.discoveredShopId === currentActiveShopId)
  ) {
    return currentActiveShopId;
  }
  return profileShops[0]?.discoveredShopId ?? null;
}

export function clearProfileCheckedShopIds(
  checkedShopIds: ReadonlySet<number>,
  profileShops: readonly PmExportShopDto[]
): Set<number> {
  if (profileShops.length === 0 || checkedShopIds.size === 0) {
    return new Set(checkedShopIds);
  }
  const removeIds = new Set(profileShops.map((s) => s.discoveredShopId));
  const next = new Set<number>();
  for (const id of checkedShopIds) {
    if (!removeIds.has(id)) next.add(id);
  }
  return next;
}
