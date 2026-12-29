import { describe, expect, it } from 'vitest';
import { selectNewestCandidate } from '../src/main/sidecar-client';
import type { PmExportSettingsDto } from '@new-shopee-tools/shared-contracts';
import {
  areExportSettingsEqual,
  computeManualSheetToSave,
  formatBytes,
  matchBulkSheetForShop,
  mergeImportedSettingsPreservingCurrent,
  normalizeSheetToken,
  resolveEffectiveSheetMatch,
  sanitizeLocalFilePath
} from '../src/renderer/src/product-man/export-utils';

describe('selectNewestCandidate', () => {
  it('picks the candidate with the newest mtimeMs', () => {
    const mtimes: Record<string, number | null> = {
      '/a/Release/Shopee.Sidecar.exe': 1000,
      '/a/Debug/Shopee.Sidecar.exe': 2000,
      '/b/Release/Shopee.Sidecar.exe': 1500
    };
    const picked = selectNewestCandidate(Object.keys(mtimes), (p) =>
      mtimes[p] !== null ? { mtimeMs: mtimes[p]! } : null
    );
    expect(picked).toBe('/a/Debug/Shopee.Sidecar.exe');
  });

  it('prefers the first candidate (Release) on equal mtimeMs', () => {
    const mtimes: Record<string, number> = {
      '/a/Release/Shopee.Sidecar.exe': 5000,
      '/a/Debug/Shopee.Sidecar.exe': 5000
    };
    expect(
      selectNewestCandidate(Object.keys(mtimes), (p) => ({ mtimeMs: mtimes[p] }))
    ).toBe('/a/Release/Shopee.Sidecar.exe');
  });

  it('ignores missing/null candidates and returns null when none exist', () => {
    expect(
      selectNewestCandidate(['/missing1', '/valid', '/missing2'], (p) =>
        p === '/valid' ? { mtimeMs: 123 } : null
      )
    ).toBe('/valid');
    expect(selectNewestCandidate(['/missing1', '/missing2'], () => null)).toBeNull();
  });
});

describe('normalizeSheetToken & matchBulkSheetForShop', () => {
  const sheets = ['Shop   Alpha', 'abc1', 'Login Name', 'row_key_99', 'Hub Shop'];

  it('trims and collapses whitespace runs', () => {
    expect(normalizeSheetToken('  Shop   Alpha\t\nVN  ')).toBe('Shop Alpha VN');
    expect(normalizeSheetToken('   ')).toBe('');
    expect(normalizeSheetToken(null)).toBe('');
  });

  it('matches normalized case-insensitive exact names and never substrings', () => {
    expect(
      matchBulkSheetForShop(sheets, {
        shopName: 'shop alpha',
        shopLogin: null,
        rowKey: 'rk',
        manualSheet: ''
      })
    ).toEqual({ sheet: 'Shop   Alpha', isManual: false, missingInput: null });

    expect(
      matchBulkSheetForShop(sheets, {
        shopName: 'abc',
        shopLogin: null,
        rowKey: 'rk',
        manualSheet: ''
      })
    ).toEqual({ sheet: null, isManual: false, missingInput: null });
  });

  it('respects manualSheet override and reports missing manual input', () => {
    expect(
      matchBulkSheetForShop(sheets, {
        shopName: 'Shop Alpha',
        shopLogin: 'login name',
        rowKey: 'row_key_99',
        manualSheet: '  hub   shop '
      })
    ).toEqual({ sheet: 'Hub Shop', isManual: true, missingInput: null });

    expect(
      matchBulkSheetForShop(sheets, {
        shopName: 'Shop Alpha',
        shopLogin: 'login name',
        rowKey: 'row_key_99',
        manualSheet: 'Does Not Exist'
      })
    ).toEqual({ sheet: null, isManual: true, missingInput: 'Does Not Exist' });
  });

  it('follows priority order: shopName -> hubShopName -> shopLogin -> rowKey', () => {
    expect(
      matchBulkSheetForShop(
        sheets,
        {
          shopName: 'shop alpha',
          shopLogin: 'login name',
          rowKey: 'row_key_99',
          manualSheet: ''
        },
        'Hub Shop'
      ).sheet
    ).toBe('Shop   Alpha');

    expect(
      matchBulkSheetForShop(
        sheets,
        {
          shopName: 'No Match',
          shopLogin: 'login name',
          rowKey: 'row_key_99',
          manualSheet: ''
        },
        'hub shop'
      ).sheet
    ).toBe('Hub Shop');

    expect(
      matchBulkSheetForShop(
        sheets,
        {
          shopName: 'No Match',
          shopLogin: 'login  name',
          rowKey: 'row_key_99',
          manualSheet: ''
        },
        'Also Missing'
      ).sheet
    ).toBe('Login Name');

    expect(
      matchBulkSheetForShop(
        sheets,
        {
          shopName: 'No Match',
          shopLogin: 'No Match Either',
          rowKey: 'ROW_KEY_99',
          manualSheet: ''
        },
        null
      ).sheet
    ).toBe('row_key_99');
  });
});

describe('formatBytes', () => {
  it('formats negative, KB, MB, and GB values', () => {
    expect(formatBytes(-1)).toBe('?');
    expect(formatBytes(0)).toBe('0 KB');
    expect(formatBytes(2048)).toBe('2 KB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(formatBytes(2.5 * 1024 * 1024 * 1024)).toBe('2.50 GB');
  });
});

describe('resolveEffectiveSheetMatch & computeManualSheetToSave', () => {
  const sheets = ['Shop   Alpha', 'Sheet B', 'Hub Shop'];

  it('returns auto-matched sheet when no manual override is set', () => {
    expect(
      resolveEffectiveSheetMatch(sheets, {
        shopName: 'shop alpha',
        shopLogin: null,
        rowKey: 'rk',
        manualSheet: ''
      })
    ).toEqual({
      effectiveSheet: 'Shop   Alpha',
      autoSheet: 'Shop   Alpha',
      isManualOverride: false
    });
  });

  it('returns null effectiveSheet when neither auto nor manual matches', () => {
    expect(
      resolveEffectiveSheetMatch(sheets, {
        shopName: 'Unknown Shop',
        shopLogin: null,
        rowKey: 'rk_missing',
        manualSheet: ''
      })
    ).toEqual({
      effectiveSheet: null,
      autoSheet: null,
      isManualOverride: false
    });
  });

  it('flags manual override when valid manualSheet differs from autoSheet', () => {
    expect(
      resolveEffectiveSheetMatch(sheets, {
        shopName: 'Shop Alpha',
        shopLogin: null,
        rowKey: 'rk',
        manualSheet: 'Sheet B'
      })
    ).toEqual({
      effectiveSheet: 'Sheet B',
      autoSheet: 'Shop   Alpha',
      isManualOverride: true
    });
  });

  it('does not flag manual override when manualSheet matches autoSheet after normalization', () => {
    expect(
      resolveEffectiveSheetMatch(sheets, {
        shopName: 'Shop Alpha',
        shopLogin: null,
        rowKey: 'rk',
        manualSheet: '  shop alpha '
      })
    ).toEqual({
      effectiveSheet: 'Shop   Alpha',
      autoSheet: 'Shop   Alpha',
      isManualOverride: false
    });
  });

  it('falls back to autoSheet or null when stale manualSheet is absent from workbook', () => {
    expect(
      resolveEffectiveSheetMatch(sheets, {
        shopName: 'Shop Alpha',
        shopLogin: null,
        rowKey: 'rk',
        manualSheet: 'Removed Sheet'
      })
    ).toEqual({
      effectiveSheet: 'Shop   Alpha',
      autoSheet: 'Shop   Alpha',
      isManualOverride: false
    });

    expect(
      resolveEffectiveSheetMatch(
        sheets,
        {
          shopName: 'Unknown Shop',
          shopLogin: null,
          rowKey: 'rk',
          manualSheet: 'Removed Sheet'
        },
        'Hub Shop'
      )
    ).toEqual({
      effectiveSheet: 'Hub Shop',
      autoSheet: 'Hub Shop',
      isManualOverride: false
    });

    expect(
      resolveEffectiveSheetMatch(sheets, {
        shopName: 'Unknown Shop',
        shopLogin: null,
        rowKey: 'rk',
        manualSheet: 'Removed Sheet'
      })
    ).toEqual({
      effectiveSheet: null,
      autoSheet: null,
      isManualOverride: false
    });
  });

  it('computeManualSheetToSave clears empty or auto-matching selections and trims overrides', () => {
    expect(computeManualSheetToSave('', 'Shop Alpha')).toBe('');
    expect(computeManualSheetToSave('   ', 'Shop Alpha')).toBe('');
    expect(computeManualSheetToSave('  shop   alpha ', 'Shop Alpha')).toBe('');
    expect(computeManualSheetToSave('  Sheet B  ', 'Shop Alpha')).toBe('Sheet B');
    expect(computeManualSheetToSave('  Sheet B  ', null)).toBe('Sheet B');
  });
});

describe('mergeImportedSettingsPreservingCurrent & areExportSettingsEqual', () => {
  const base: PmExportSettingsDto = {
    sizeChartImagePath: 'D:\\size.png',
    exportDirectory: 'D:\\out',
    skipMissingHubImages: false,
    sharedWorkbookPath: 'D:\\src.xlsx',
    sharedSheetMode: 'match',
    sharedSheet: 'Sheet1',
    sharedFromRow: 1,
    sharedToRow: 10,
    sharedTemplatePaths: ['D:\\tpl1.xlsx'],
    dropOutOfStock: true,
    allowDuplicateLinks: false,
    autoUploadCategory: 'Thời Trang Nữ'
  };

  it('preserves current non-empty paths and category when imported values are blank', () => {
    const imported: PmExportSettingsDto = {
      ...base,
      sharedWorkbookPath: '   ',
      exportDirectory: '',
      sizeChartImagePath: '',
      autoUploadCategory: '  ',
      skipMissingHubImages: true
    };
    const merged = mergeImportedSettingsPreservingCurrent(imported, base);
    expect(merged.sharedWorkbookPath).toBe('D:\\src.xlsx');
    expect(merged.exportDirectory).toBe('D:\\out');
    expect(merged.sizeChartImagePath).toBe('D:\\size.png');
    expect(merged.autoUploadCategory).toBe('Thời Trang Nữ');
    expect(merged.skipMissingHubImages).toBe(true);
  });

  it('prefers imported non-empty values and sets autoUploadCategory undefined when both are blank', () => {
    const current: PmExportSettingsDto = {
      ...base,
      autoUploadCategory: ''
    };
    const imported: PmExportSettingsDto = {
      ...base,
      sharedWorkbookPath: 'D:\\new-src.xlsx',
      exportDirectory: 'D:\\new-out',
      sizeChartImagePath: 'D:\\new-size.png',
      autoUploadCategory: undefined
    };
    const merged = mergeImportedSettingsPreservingCurrent(imported, current);
    expect(merged.sharedWorkbookPath).toBe('D:\\new-src.xlsx');
    expect(merged.exportDirectory).toBe('D:\\new-out');
    expect(merged.sizeChartImagePath).toBe('D:\\new-size.png');
    expect(merged.autoUploadCategory).toBeUndefined();
  });

  it('areExportSettingsEqual compares all fields and templatePaths accurately', () => {
    const copy: PmExportSettingsDto = {
      ...base,
      sharedTemplatePaths: [...base.sharedTemplatePaths]
    };
    expect(areExportSettingsEqual(base, copy)).toBe(true);
    expect(
      areExportSettingsEqual(
        { ...base, autoUploadCategory: undefined },
        { ...base, autoUploadCategory: '' }
      )
    ).toBe(true);
    expect(areExportSettingsEqual(base, { ...copy, exportDirectory: 'D:\\other' })).toBe(false);
    expect(areExportSettingsEqual(base, { ...copy, sharedTemplatePaths: ['D:\\tpl2.xlsx'] })).toBe(
      false
    );
    expect(
      areExportSettingsEqual(base, {
        ...copy,
        sharedTemplatePaths: ['D:\\tpl1.xlsx', 'D:\\tpl2.xlsx']
      })
    ).toBe(false);
  });

  it('areExportSettingsEqual compares video fields and treats undefined equal to empty string', () => {
    expect(
      areExportSettingsEqual(
        {
          ...base,
          localVideoDirectory: undefined,
          videoSourcePath: undefined,
          videoSourceSheet: undefined
        },
        {
          ...base,
          localVideoDirectory: '',
          videoSourcePath: '',
          videoSourceSheet: ''
        }
      )
    ).toBe(true);

    expect(
      areExportSettingsEqual(
        { ...base, localVideoDirectory: 'D:\\shopee-videos' },
        { ...base, localVideoDirectory: 'D:\\other-videos' }
      )
    ).toBe(false);

    expect(
      areExportSettingsEqual(
        { ...base, videoSourcePath: 'D:\\sku.xlsx' },
        { ...base, videoSourcePath: '' }
      )
    ).toBe(false);

    expect(
      areExportSettingsEqual(
        { ...base, videoSourceSheet: 'SheetA' },
        { ...base, videoSourceSheet: 'SheetB' }
      )
    ).toBe(false);
  });

  it('mergeImportedSettingsPreservingCurrent preserves non-empty video fields and falls back to imported', () => {
    const current: PmExportSettingsDto = {
      ...base,
      localVideoDirectory: 'D:\\my-videos',
      videoSourcePath: 'D:\\my-sku.xlsx',
      videoSourceSheet: 'VideoSheet'
    };
    const imported: PmExportSettingsDto = {
      ...base,
      localVideoDirectory: 'D:\\legacy-videos',
      videoSourcePath: 'D:\\legacy-sku.xlsx',
      videoSourceSheet: 'LegacySheet'
    };
    const preserved = mergeImportedSettingsPreservingCurrent(imported, current);
    expect(preserved.localVideoDirectory).toBe('D:\\my-videos');
    expect(preserved.videoSourcePath).toBe('D:\\my-sku.xlsx');
    expect(preserved.videoSourceSheet).toBe('VideoSheet');

    const emptyCurrent: PmExportSettingsDto = {
      ...base,
      localVideoDirectory: '   ',
      videoSourcePath: '',
      videoSourceSheet: undefined
    };
    const fallenBack = mergeImportedSettingsPreservingCurrent(imported, emptyCurrent);
    expect(fallenBack.localVideoDirectory).toBe('D:\\legacy-videos');
    expect(fallenBack.videoSourcePath).toBe('D:\\legacy-sku.xlsx');
    expect(fallenBack.videoSourceSheet).toBe('LegacySheet');

    const bothEmpty = mergeImportedSettingsPreservingCurrent(
      {
        ...base,
        localVideoDirectory: undefined,
        videoSourcePath: undefined,
        videoSourceSheet: undefined
      },
      emptyCurrent
    );
    expect(bothEmpty.localVideoDirectory).toBe('');
    expect(bothEmpty.videoSourcePath).toBe('');
    expect(bothEmpty.videoSourceSheet).toBe('');
  });
});

describe('sanitizeLocalFilePath and Unicode NFC/NFD sheet matching', () => {
  it('trims whitespace and strips matching outer quotes only', () => {
    expect(sanitizeLocalFilePath('  D:\\docs\\file.xlsx  ')).toBe('D:\\docs\\file.xlsx');
    expect(sanitizeLocalFilePath('  "D:\\docs\\file có dấu.xlsx"  ')).toBe('D:\\docs\\file có dấu.xlsx');
    expect(sanitizeLocalFilePath("  'D:\\docs\\file.xlsx'  ")).toBe('D:\\docs\\file.xlsx');
    expect(sanitizeLocalFilePath('"D:\\docs\\file.xlsx\'')).toBe('"D:\\docs\\file.xlsx\'');
    expect(sanitizeLocalFilePath("'D:\\docs\\file.xlsx\"")).toBe("'D:\\docs\\file.xlsx\"");
    expect(sanitizeLocalFilePath('"  "')).toBe('');
    expect(sanitizeLocalFilePath(null)).toBe('');
    expect(sanitizeLocalFilePath(undefined)).toBe('');
    expect(sanitizeLocalFilePath('   ')).toBe('');
  });

  it('normalizes NFD and NFC sheet tokens identically in normalizeSheetToken and matchBulkSheetForShop', () => {
    const nfcName = 'Thời Trang Nữ';
    const nfdName = nfcName.normalize('NFD');
    expect(nfdName).not.toBe(nfcName);

    expect(normalizeSheetToken(`  ${nfdName.replace(/ /g, '   ')}  `)).toBe(nfcName);
    expect(normalizeSheetToken(nfdName)).toBe(normalizeSheetToken(nfcName));

    expect(
      matchBulkSheetForShop(
        [nfdName],
        {
          shopName: nfcName,
          shopLogin: null,
          rowKey: 'rk-1',
          manualSheet: ''
        }
      )
    ).toEqual({ sheet: nfdName, isManual: false, missingInput: null });

    expect(
      matchBulkSheetForShop(
        [nfcName],
        {
          shopName: nfdName,
          shopLogin: null,
          rowKey: 'rk-2',
          manualSheet: ''
        }
      )
    ).toEqual({ sheet: nfcName, isManual: false, missingInput: null });
  });
});
